import session from "express-session";
import passport from "passport";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";

// Prisma is mocked at the module boundary, the same way `tasks.test.ts` does
// it: these tests drive the real app — every middleware, the real gate, the
// real validators — so the only thing standing in for a database is the client
// the session service defaults to. The spies live outside the factory
// (`vi.hoisted`) so the suite can re-arm them per test.
//
// The `tx*` spies are the statements the session service issues on its
// transaction client; the un-prefixed ones are the same statements on the
// *outer* client, which nothing here expects to run. They are deliberately
// left unarmed, so a statement escaping the transaction rejects on an
// undefined result instead of quietly answering like the `tx*` double would.
//
// `findUnique` and `userUpdateMany` are the two `user` statements an
// authenticated request makes before reaching a route: the first for
// `deserializeUser`, the second for the day rollover.
const db = vi.hoisted(() => ({
  findUnique: vi.fn(),
  userUpdateMany: vi.fn(),
  transaction: vi.fn(),

  sessionFindFirst: vi.fn(),
  sessionCreate: vi.fn(),
  sessionUpdateMany: vi.fn(),
  sessionTaskFindFirst: vi.fn(),
  sessionTaskFindMany: vi.fn(),
  sessionTaskCreateMany: vi.fn(),
  sessionSegmentFindFirst: vi.fn(),
  sessionSegmentCreate: vi.fn(),
  sessionSegmentUpdateMany: vi.fn(),
  taskFindMany: vi.fn(),

  txSessionFindFirst: vi.fn(),
  txSessionCreate: vi.fn(),
  txSessionUpdateMany: vi.fn(),
  txSessionTaskFindFirst: vi.fn(),
  txSessionTaskFindMany: vi.fn(),
  txSessionTaskCreateMany: vi.fn(),
  txSessionSegmentFindFirst: vi.fn(),
  txSessionSegmentCreate: vi.fn(),
  txSessionSegmentUpdateMany: vi.fn(),
  txTaskFindMany: vi.fn(),
}));

vi.mock("@mise/db", () => ({
  prisma: {
    user: { findUnique: db.findUnique, updateMany: db.userUpdateMany },
    task: { findMany: db.taskFindMany },
    session: {
      findFirst: db.sessionFindFirst,
      create: db.sessionCreate,
      updateMany: db.sessionUpdateMany,
    },
    sessionTask: {
      findFirst: db.sessionTaskFindFirst,
      findMany: db.sessionTaskFindMany,
      createMany: db.sessionTaskCreateMany,
    },
    sessionSegment: {
      findFirst: db.sessionSegmentFindFirst,
      create: db.sessionSegmentCreate,
      updateMany: db.sessionSegmentUpdateMany,
    },
    $transaction: db.transaction,
  },
}));

import type {
  ActiveSessionDto,
  SessionTaskDto,
  TaskOutcome,
  TaskPriority,
} from "@mise/shared";

import { createApp } from "../app.js";
import { configurePassport } from "../auth/passport.js";
import { SESSION_COOKIE_NAME } from "../auth/session.js";
import type { SessionTransactionClient } from "../services/sessions.js";
import { startSession } from "../services/sessions.js";

const USER_ID = "user-cuid-m4t2";
const OTHER_USER_ID = "user-cuid-m4t2-other";
const SESSION_USER = {
  id: USER_ID,
  email: "chef@example.com",
  name: "Mise Chef",
};

const SESSION_ID = "session-cuid-m4t2";
/** A real session id, but one that belongs to `OTHER_USER_ID`. */
const OTHER_SESSION_ID = "session-cuid-m4t2-other";
const SEGMENT_ID = "segment-cuid-m4t2";
/** The ids the segment store hands out, in order, to the segments a switch opens. */
const SECOND_SEGMENT_ID = "segment-cuid-m4t2-2";
const THIRD_SEGMENT_ID = "segment-cuid-m4t2-3";

const TASK_A = "task-cuid-m4t2-a";
const TASK_B = "task-cuid-m4t2-b";
const TASK_C = "task-cuid-m4t2-c";
/** A real task id, but one that belongs to `OTHER_USER_ID`. */
const OTHER_TASK_ID = "task-cuid-m4t2-other";

/**
 * The tasks the fixture session holds — `TASK_C` is deliberately not one of
 * them, so a switch to it is a task this user owns that this session does not
 * hold. Both the task read-back and the membership probe answer from this list,
 * so the two cannot disagree about what is in the session.
 */
const SESSION_TASK_IDS = [TASK_A, TASK_B];

// The clock is frozen for the whole suite (`Date` only — see `beforeEach`), so
// the `startedAt` the service stamps itself is a value the expectations below
// can spell out rather than read back off the spy.
const STARTED_ISO = "2026-11-16T14:00:00.000Z";
const STARTED_AT = new Date(STARTED_ISO);
const ENDED_AT = new Date("2026-11-16T14:50:00.000Z");

// The switch tests move the clock on before the request, so the instant a
// switch stamps is never the session's `startedAt` — a service that reused the
// session's own timestamp instead of reading the clock could not produce these.
const SWITCHED_ISO = "2026-11-16T14:10:00.000Z";
const SWITCHED_AT = new Date(SWITCHED_ISO);
const SWITCHED_AGAIN_ISO = "2026-11-16T14:25:00.000Z";
const SWITCHED_AGAIN_AT = new Date(SWITCHED_AGAIN_ISO);

const PLANNED_MIN = 50;
const EXTENDED_MIN = 75;
/**
 * What the extend read-back reports — deliberately neither the stored value
 * nor the requested one, so a service that echoed its input back instead of
 * re-reading the row could not produce it.
 */
const READ_BACK_MIN = 80;

/** A `Session` row as the service's `select` returns it. */
interface SessionRow {
  id: string;
  plannedMin: number;
  startedAt: Date;
  endedAt: Date | null;
}

function sessionRow(overrides: Partial<SessionRow> = {}): SessionRow {
  return {
    id: SESSION_ID,
    plannedMin: PLANNED_MIN,
    startedAt: STARTED_AT,
    endedAt: null,
    ...overrides,
  };
}

/** A `Task` row as the session service selects it: five columns, no more. */
interface TaskRow {
  id: string;
  title: string;
  project: string | null;
  estimateMin: number | null;
  priority: TaskPriority;
}

// `TASK_B` carries nulls in both nullable columns, so the mapper's handling of
// an absent project and estimate is exercised by the happy path itself.
const TASK_ROWS: TaskRow[] = [
  {
    id: TASK_A,
    title: "Sharpen the knives",
    project: "mise",
    estimateMin: 30,
    priority: 2,
  },
  {
    id: TASK_B,
    title: "Dice the shallots",
    project: null,
    estimateMin: null,
    priority: 1,
  },
  {
    id: TASK_C,
    title: "Write the prep list",
    project: "mise",
    estimateMin: 15,
    priority: 3,
  },
];

function taskRowOf(id: string): TaskRow {
  const row = TASK_ROWS.find((candidate) => candidate.id === id);
  expect(row, `no fixture task ${id}`).toBeDefined();

  return row as TaskRow;
}

/** A `SessionTask` row with its task, as the joined read-back returns it. */
interface SessionTaskRow {
  taskId: string;
  outcome: TaskOutcome | null;
  note: string | null;
  task: TaskRow;
}

function sessionTaskRow(id: string): SessionTaskRow {
  return { taskId: id, outcome: null, note: null, task: taskRowOf(id) };
}

/**
 * What the membership probe of a switch reads back. Only its presence matters —
 * the probe answers "is this task in this session", nothing more — so the row
 * carries the id it was asked about and no other column.
 */
interface SessionTaskMemberRow {
  taskId: string;
}

/** A `SessionSegment` row: the DTO with `Date` timestamps. */
interface SegmentRow {
  id: string;
  taskId: string;
  startedAt: Date;
  endedAt: Date | null;
}

/**
 * The wire shape of one of the fixture tasks inside a running session —
 * spelled out from the fixture rather than derived from the service's mapper.
 * `outcome` and `note` are null for the life of a running session and
 * `lastNote` until M4-T5 fills it.
 */
function sessionTaskDto(id: string): SessionTaskDto {
  const task = taskRowOf(id);

  return {
    taskId: task.id,
    title: task.title,
    project: task.project,
    estimateMin: task.estimateMin,
    priority: task.priority,
    outcome: null,
    note: null,
    lastNote: null,
  };
}

/** Which statement ran on which transaction client, with its arguments. */
type TxMethod =
  | "task.findMany"
  | "session.findFirst"
  | "session.create"
  | "session.updateMany"
  | "sessionTask.findFirst"
  | "sessionTask.findMany"
  | "sessionTask.createMany"
  | "sessionSegment.findFirst"
  | "sessionSegment.create"
  | "sessionSegment.updateMany";

/**
 * The `where`/`data` of a recorded statement. Kept alongside the client it ran
 * on — unlike `tasks.test.ts`, which records the client only — so the scoping
 * assertions can walk whatever the request actually issued instead of naming
 * each statement by hand.
 */
interface TxArgs {
  where?: Record<string, unknown>;
  data?: unknown;
}

interface TxCall {
  method: TxMethod;
  tx: SessionTransactionClient;
  args: TxArgs;
}

const txCalls: TxCall[] = [];

/** The transaction client both callers see: the service's ten statements
 * plus the rollover's two on the user row. */
type TxDouble = SessionTransactionClient & {
  user: {
    findUnique: (args: unknown) => Promise<{ timezone: string } | null>;
    updateMany: (args: unknown) => Promise<{ count: number }>;
  };
};

/**
 * The `$transaction` double: builds a fresh transaction client per call whose
 * statements delegate to the `tx*` spies while recording the client they ran
 * on. That record is what lets a test prove a request's statements shared one
 * transaction instead of one of them escaping to the outer client.
 */
function runInTransaction<T>(run: (tx: TxDouble) => Promise<T>): Promise<T> {
  const record = (method: TxMethod, args: object): void => {
    txCalls.push({ method, tx, args: args as TxArgs });
  };

  const tx: TxDouble = {
    user: {
      // The zone the rollover reads before its claim (`services/rollover.ts`),
      // armed to the column default so the day it measures is the UTC one.
      findUnique: () => Promise.resolve({ timezone: "UTC" }),
      updateMany: (args) =>
        db.userUpdateMany(args) as Promise<{ count: number }>,
    },
    session: {
      findFirst: (args) => {
        record("session.findFirst", args);
        return db.txSessionFindFirst(args) as Promise<SessionRow | null>;
      },
      create: (args) => {
        record("session.create", args);
        return db.txSessionCreate(args) as Promise<SessionRow>;
      },
      updateMany: (args) => {
        record("session.updateMany", args);
        return db.txSessionUpdateMany(args) as Promise<{ count: number }>;
      },
    },
    sessionTask: {
      findFirst: (args) => {
        record("sessionTask.findFirst", args);
        return db.txSessionTaskFindFirst(
          args,
        ) as Promise<SessionTaskMemberRow | null>;
      },
      findMany: (args) => {
        record("sessionTask.findMany", args);
        return db.txSessionTaskFindMany(args) as Promise<SessionTaskRow[]>;
      },
      createMany: (args) => {
        record("sessionTask.createMany", args);
        return db.txSessionTaskCreateMany(args) as Promise<{ count: number }>;
      },
    },
    sessionSegment: {
      findFirst: (args) => {
        record("sessionSegment.findFirst", args);
        return db.txSessionSegmentFindFirst(args) as Promise<SegmentRow | null>;
      },
      create: (args) => {
        record("sessionSegment.create", args);
        return db.txSessionSegmentCreate(args) as Promise<SegmentRow>;
      },
      updateMany: (args) => {
        record("sessionSegment.updateMany", args);
        return db.txSessionSegmentUpdateMany(args) as Promise<{
          count: number;
        }>;
      },
    },
    task: {
      findMany: (args) => {
        record("task.findMany", args);
        return db.txTaskFindMany(args) as Promise<TaskRow[]>;
      },
    },
  };

  return run(tx);
}

/**
 * Every spy the session service could reach, for the "no statement ran"
 * assertions — both the transactional ones and their outer-client twins.
 * `db.transaction` is deliberately not one of them: the rollover above the
 * router opens a transaction on every authenticated request, so an open
 * transaction says nothing about the session tables.
 */
function sessionSpies(): Mock[] {
  return [
    db.taskFindMany,
    db.sessionFindFirst,
    db.sessionCreate,
    db.sessionUpdateMany,
    db.sessionTaskFindFirst,
    db.sessionTaskFindMany,
    db.sessionTaskCreateMany,
    db.sessionSegmentFindFirst,
    db.sessionSegmentCreate,
    db.sessionSegmentUpdateMany,
    db.txTaskFindMany,
    db.txSessionFindFirst,
    db.txSessionCreate,
    db.txSessionUpdateMany,
    db.txSessionTaskFindFirst,
    db.txSessionTaskFindMany,
    db.txSessionTaskCreateMany,
    db.txSessionSegmentFindFirst,
    db.txSessionSegmentCreate,
    db.txSessionSegmentUpdateMany,
  ];
}

function expectNoSessionQuery(): void {
  for (const spy of sessionSpies()) {
    expect(spy).not.toHaveBeenCalled();
  }
}

/** Every statement that writes, on either client. */
function writeSpies(): Mock[] {
  return [
    db.sessionCreate,
    db.sessionUpdateMany,
    db.sessionTaskCreateMany,
    db.sessionSegmentCreate,
    db.sessionSegmentUpdateMany,
    db.txSessionCreate,
    db.txSessionUpdateMany,
    db.txSessionTaskCreateMany,
    db.txSessionSegmentCreate,
    db.txSessionSegmentUpdateMany,
  ];
}

function expectNoWrite(): void {
  for (const spy of writeSpies()) {
    expect(spy).not.toHaveBeenCalled();
  }
}

/** The outer client's statements, none of which may run: every one of the
 * service's belongs to a transaction. */
function expectNothingOutsideTransaction(): void {
  for (const spy of [
    db.taskFindMany,
    db.sessionFindFirst,
    db.sessionCreate,
    db.sessionUpdateMany,
    db.sessionTaskFindFirst,
    db.sessionTaskFindMany,
    db.sessionTaskCreateMany,
    db.sessionSegmentFindFirst,
    db.sessionSegmentCreate,
    db.sessionSegmentUpdateMany,
  ]) {
    expect(spy).not.toHaveBeenCalled();
  }
}

/**
 * The user scope a recorded statement must carry. `Session` statements name
 * `userId` outright; the child tables have no such column, so theirs is the
 * `session: { userId }` relation plus the session id they were told to read.
 * A statement added to the service without a scope fails here, because the
 * caller walks `txCalls` rather than a hand-written list.
 */
function expectScopedToUser(call: TxCall, sessionId: string): void {
  const { where, data } = call.args;
  const relation = where?.session as { userId?: unknown } | undefined;

  switch (call.method) {
    case "task.findMany":
    case "session.findFirst":
    case "session.updateMany":
      expect(where?.userId, call.method).toBe(USER_ID);
      break;
    case "session.create":
      expect((data as { userId?: unknown }).userId, call.method).toBe(USER_ID);
      break;
    // The switch's membership probe and its close are scoped the same way, and
    // the close is a *write* reached through the relation — which is the whole
    // reason it is an `updateMany` and not an `update` on a segment id.
    case "sessionTask.findFirst":
    case "sessionTask.findMany":
    case "sessionSegment.findFirst":
    case "sessionSegment.updateMany":
      expect(relation?.userId, call.method).toBe(USER_ID);
      expect(where?.sessionId, call.method).toBe(sessionId);
      break;
    case "sessionTask.createMany":
      for (const entry of data as { sessionId: string }[]) {
        expect(entry.sessionId, call.method).toBe(sessionId);
      }
      break;
    case "sessionSegment.create":
      expect((data as { sessionId?: unknown }).sessionId, call.method).toBe(
        sessionId,
      );
      break;
    default:
      // A statement added to the service and to `TxMethod` but not given a
      // scope here would otherwise fall through and pass silently, which is
      // the one thing this helper exists to prevent.
      expect.unreachable(`unscoped statement ${call.method as string}`);
  }
}

/** The first argument of a spy's most recent call, read back for assertions. */
function lastArg<T>(spy: Mock): T {
  expect(spy).toHaveBeenCalled();

  return spy.mock.calls.at(-1)?.[0] as T;
}

/** The first argument of a spy's nth call (0-based). */
function nthArg<T>(spy: Mock, index: number): T {
  expect(spy.mock.calls.length).toBeGreaterThan(index);

  return spy.mock.calls[index]?.[0] as T;
}

/** Set while the Google strategy double is installed; see `afterEach`. */
let stubInstalled = false;

/**
 * Replaces the Google strategy with a double that succeeds immediately, so a
 * test can get a signed-in cookie without talking to Google. Must be called
 * *after* `createApp`, which re-registers the real strategy by the same name.
 */
function useSuccessStrategy(): void {
  const strategy = {
    name: "google",
    authenticate(this: { success(user: Express.User): void }) {
      this.success(SESSION_USER);
    },
  };

  passport.use(strategy as unknown as passport.Strategy);
  stubInstalled = true;
}

function buildApp() {
  return createApp({ sessionStore: new session.MemoryStore() });
}

function setCookieHeaders(response: {
  headers: Record<string, unknown>;
}): string[] {
  const raw = response.headers["set-cookie"];
  if (Array.isArray(raw)) {
    return raw as string[];
  }

  return typeof raw === "string" ? [raw] : [];
}

/** The `name=value` pair of the session cookie, ready to be sent back. */
function sessionCookie(response: { headers: Record<string, unknown> }): string {
  const cookie = setCookieHeaders(response).find((value) =>
    value.startsWith(`${SESSION_COOKIE_NAME}=`),
  );
  expect(
    cookie,
    `expected a ${SESSION_COOKIE_NAME} Set-Cookie header`,
  ).toBeDefined();

  return (cookie as string).split(";")[0] ?? "";
}

/**
 * Runs both sign-in legs with the success double and returns the cookie a
 * signed-in client is left holding. Costs two requests against the auth rate
 * limit, which is why every test builds its own app.
 */
async function signIn(app: ReturnType<typeof createApp>): Promise<string> {
  const start = await request(app).get("/api/auth/google");
  expect(start.status).toBe(302);

  useSuccessStrategy();
  const callback = await request(app)
    .get("/api/auth/google/callback?code=fake-auth-code")
    .set("Cookie", sessionCookie(start));
  expect(callback.status).toBe(302);

  return sessionCookie(callback);
}

/** An app plus the cookie of a signed-in client, which is most tests' setup. */
async function signedInApp(): Promise<{
  app: ReturnType<typeof createApp>;
  cookie: string;
}> {
  const app = buildApp();

  return { app, cookie: await signIn(app) };
}

describe("the sessions router", () => {
  beforeEach(async () => {
    vi.stubEnv("SESSION_SECRET", "test-session-secret");
    // `createApp` configures Passport, which requires the Google credentials
    // up front. Values are placeholders; nothing here calls Google.
    vi.stubEnv("GOOGLE_CLIENT_ID", "test-client-id");
    vi.stubEnv("GOOGLE_CLIENT_SECRET", "test-client-secret");
    vi.stubEnv(
      "GOOGLE_CALLBACK_URL",
      "http://localhost:3000/api/auth/google/callback",
    );
    vi.stubEnv("WEB_ORIGIN", "http://localhost:5173");

    // `startSession` stamps `startedAt` off the clock, so the clock is pinned
    // and the expectations below can be literals. `Date` only: faking the
    // timers too would stall supertest's sockets and the session store.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(STARTED_AT);

    txCalls.length = 0;
    for (const spy of [
      db.findUnique,
      db.userUpdateMany,
      db.transaction,
      ...sessionSpies(),
    ]) {
      spy.mockReset();
    }

    db.findUnique.mockResolvedValue(SESSION_USER);
    // Today's rollover is already done, so it claims nothing and defers
    // nothing. `services/rollover.test.ts` owns the other branch.
    db.userUpdateMany.mockResolvedValue({ count: 0 });
    db.transaction.mockImplementation(runInTransaction);

    // Defaults for a request that is expected to succeed: every fixture task
    // belongs to this user, no session is open, and the writes report back the
    // row they were handed. A test that cares re-arms the one spy it is about.
    //
    // The task read answers the `where` it was given rather than a fixed list,
    // because the service counts the rows against the ids requested — a double
    // that over-answers would turn every short start into a 404.
    db.txTaskFindMany.mockImplementation(
      ({ where }: { where: { id: { in: string[] } } }) =>
        Promise.resolve(
          TASK_ROWS.filter((row) => where.id.in.includes(row.id)),
        ),
    );
    db.txSessionFindFirst.mockResolvedValue(null);
    db.txSessionCreate.mockImplementation(
      ({ data }: { data: { plannedMin: number; startedAt: Date } }) =>
        Promise.resolve(
          sessionRow({
            plannedMin: data.plannedMin,
            startedAt: data.startedAt,
          }),
        ),
    );
    db.txSessionTaskCreateMany.mockImplementation(
      ({ data }: { data: unknown[] }) =>
        Promise.resolve({ count: data.length }),
    );
    db.txSessionSegmentCreate.mockImplementation(
      ({ data }: { data: { taskId: string; startedAt: Date } }) =>
        Promise.resolve({
          id: SEGMENT_ID,
          taskId: data.taskId,
          startedAt: data.startedAt,
          endedAt: null,
        }),
    );
    db.txSessionUpdateMany.mockResolvedValue({ count: 1 });
    db.txSessionSegmentUpdateMany.mockResolvedValue({ count: 1 });
    db.txSessionTaskFindMany.mockResolvedValue(
      SESSION_TASK_IDS.map(sessionTaskRow),
    );
    // The membership probe answers from the same list the read-back reports,
    // and only through the session's own user — so a task of another user's can
    // never come back as a member of this session.
    db.txSessionTaskFindFirst.mockImplementation(
      ({ where }: { where: { taskId: string; session: { userId: string } } }) =>
        Promise.resolve(
          where.session.userId === USER_ID &&
            SESSION_TASK_IDS.includes(where.taskId)
            ? { taskId: where.taskId }
            : null,
        ),
    );
    db.txSessionSegmentFindFirst.mockResolvedValue({
      id: SEGMENT_ID,
      taskId: TASK_A,
      startedAt: STARTED_AT,
      endedAt: null,
    });
  });

  afterEach(() => {
    // The Passport singleton is shared, so the real strategy goes back before
    // the env stubs come off — a leaked double would silently authenticate
    // another suite's requests.
    if (stubInstalled) {
      passport.unuse("google");
      configurePassport();
      stubInstalled = false;
    }

    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  describe("starting a session", () => {
    it("writes the session, its tasks and its first segment in one transaction", async () => {
      const { app, cookie } = await signedInApp();

      // Deliberately not the fixture order: the task read answers in table
      // order (`TASK_ROWS`), so a response in request order can only come from
      // the service reordering it.
      const response = await request(app)
        .post("/api/sessions")
        .set("Cookie", cookie)
        .send({ plannedMin: PLANNED_MIN, taskIds: [TASK_B, TASK_C, TASK_A] });

      expect(response.status).toBe(201);
      expect(response.headers["content-type"]).toMatch(/application\/json/);
      // Spelled out rather than built from the DTO helpers: this is the wire
      // contract for a freshly started session, keys and nulls included.
      expect(response.body).toEqual({
        id: SESSION_ID,
        plannedMin: PLANNED_MIN,
        startedAt: STARTED_ISO,
        tasks: [
          {
            taskId: TASK_B,
            title: "Dice the shallots",
            project: null,
            estimateMin: null,
            priority: 1,
            outcome: null,
            note: null,
            lastNote: null,
          },
          {
            taskId: TASK_C,
            title: "Write the prep list",
            project: "mise",
            estimateMin: 15,
            priority: 3,
            outcome: null,
            note: null,
            lastNote: null,
          },
          {
            taskId: TASK_A,
            title: "Sharpen the knives",
            project: "mise",
            estimateMin: 30,
            priority: 2,
            outcome: null,
            note: null,
            lastNote: null,
          },
        ],
        openSegment: {
          id: SEGMENT_ID,
          taskId: TASK_B,
          startedAt: STARTED_ISO,
          endedAt: null,
        },
      });
      // The countdown and the running clock are the same instant, so the
      // client cannot render a segment that started before its session.
      const body = response.body as ActiveSessionDto;
      expect(body.openSegment?.startedAt).toBe(body.startedAt);

      const created = lastArg<{ data: { startedAt: Date } }>(
        db.txSessionCreate,
      );
      expect(created).toEqual({
        data: {
          userId: USER_ID,
          plannedMin: PLANNED_MIN,
          startedAt: STARTED_AT,
        },
        select: expect.anything(),
      });

      // One row per requested task, in request order.
      expect(db.txSessionTaskCreateMany).toHaveBeenCalledWith({
        data: [
          { sessionId: SESSION_ID, taskId: TASK_B },
          { sessionId: SESSION_ID, taskId: TASK_C },
          { sessionId: SESSION_ID, taskId: TASK_A },
        ],
      });

      // The first requested task is where the clock starts, and it starts on
      // the very `Date` instance the session was stamped with — not a second
      // clock read that could differ by a millisecond.
      const segment = lastArg<{ data: Record<string, unknown> }>(
        db.txSessionSegmentCreate,
      );
      expect(segment.data.sessionId).toBe(SESSION_ID);
      expect(segment.data.taskId).toBe(TASK_B);
      expect(segment.data.startedAt).toBe(created.data.startedAt);
      // `endedAt` is absent rather than null: the open segment is defined by
      // the column's default, and naming it would be a value to keep in step.
      expect(Object.keys(segment.data).sort()).toEqual([
        "sessionId",
        "startedAt",
        "taskId",
      ]);

      // Ownership read, then the open-session check, then the three writes —
      // all five on one transaction client, so a refused start writes nothing.
      expect(txCalls.map((call) => call.method)).toEqual([
        "task.findMany",
        "session.findFirst",
        "session.create",
        "sessionTask.createMany",
        "sessionSegment.create",
      ]);
      expect(new Set(txCalls.map((call) => call.tx)).size).toBe(1);
      // Two transactions in all — the day rollover opens its own above the
      // router.
      expect(db.transaction).toHaveBeenCalledTimes(2);
      expectNothingOutsideTransaction();
    });

    it("refuses a start naming a task that is not this user's, before any write", async () => {
      const { app, cookie } = await signedInApp();
      // Two rows for three requested ids: the third is someone else's, or
      // gone. The read cannot tell which, and does not need to.
      db.txTaskFindMany.mockResolvedValue([
        taskRowOf(TASK_A),
        taskRowOf(TASK_B),
      ]);

      const response = await request(app)
        .post("/api/sessions")
        .set("Cookie", cookie)
        .send({
          plannedMin: PLANNED_MIN,
          taskIds: [TASK_A, TASK_B, OTHER_TASK_ID],
        });

      // Worded exactly like the path-less 404: a foreign id reads the same as
      // one that never existed.
      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: "Not Found" });
      expectNoWrite();
      // And the ownership read came first: the open-session probe never ran.
      expect(db.txSessionFindFirst).not.toHaveBeenCalled();
      expect(
        lastArg<{ where: { id: { in: string[] }; userId: string } }>(
          db.txTaskFindMany,
        ).where,
      ).toEqual({
        id: { in: [TASK_A, TASK_B, OTHER_TASK_ID] },
        userId: USER_ID,
      });
    });

    it("refuses a second session while one is still open", async () => {
      const { app, cookie } = await signedInApp();
      db.txSessionFindFirst.mockResolvedValue(sessionRow());

      const response = await request(app)
        .post("/api/sessions")
        .set("Cookie", cookie)
        .send({ plannedMin: PLANNED_MIN, taskIds: [TASK_A] });

      // No detail: the client's next read of the active session is what tells
      // it which session is in the way.
      expect(response.status).toBe(409);
      expect(response.body).toEqual({ error: "Conflict" });
      expectNoWrite();

      const probe = lastArg<{
        where: Record<string, unknown>;
        select: Record<string, true>;
      }>(db.txSessionFindFirst);
      expect(probe.where).toEqual({ userId: USER_ID, endedAt: null });
      // The probe shares the module's one `select`, which is four columns and
      // not a bare `id` — see the note on `FindSessionArgs`.
      expect(Object.keys(probe.select).sort()).toEqual([
        "endedAt",
        "id",
        "plannedMin",
        "startedAt",
      ]);
    });

    it("refuses a repeated task id at the boundary, before any statement", async () => {
      const { app, cookie } = await signedInApp();

      const response = await request(app)
        .post("/api/sessions")
        .set("Cookie", cookie)
        .send({ plannedMin: PLANNED_MIN, taskIds: [TASK_A, TASK_A] });

      // `SessionTask` is keyed `[sessionId, taskId]`, so the second entry
      // could only collide on insert or collapse into the first. It dies at
      // the validator instead, and costs no query at all.
      expect(response.status).toBe(400);
      expect(response.body.error).toBe("Validation failed");
      expect(Object.keys(response.body.fields)).toEqual(["taskIds"]);
      expectNoSessionQuery();
    });
  });

  describe("extending a session", () => {
    /**
     * Arms the two reads an extend makes: the pre-write value, then the
     * read-back the response is built from.
     */
    function storedThenExtended(): void {
      db.txSessionFindFirst
        .mockResolvedValueOnce(sessionRow())
        .mockResolvedValueOnce(sessionRow({ plannedMin: READ_BACK_MIN }));
    }

    it("writes the new total and answers with the stored session", async () => {
      const { app, cookie } = await signedInApp();
      storedThenExtended();

      const response = await request(app)
        .patch(`/api/sessions/${SESSION_ID}`)
        .set("Cookie", cookie)
        .send({ plannedMin: EXTENDED_MIN });

      expect(response.status).toBe(200);
      // The read-back is what reaches the wire, not the request echoed: the
      // `plannedMin` is the one the second read answered and not the requested
      // total, and the tasks and the open segment come from the two reads after
      // it.
      expect(response.body).toEqual({
        id: SESSION_ID,
        plannedMin: READ_BACK_MIN,
        startedAt: STARTED_ISO,
        tasks: [sessionTaskDto(TASK_A), sessionTaskDto(TASK_B)],
        openSegment: {
          id: SEGMENT_ID,
          taskId: TASK_A,
          startedAt: STARTED_ISO,
          endedAt: null,
        },
      } satisfies ActiveSessionDto);

      // `plannedMin` is the new total, written over the old one, and addressed
      // by the `[id, userId]` pair rather than by the id alone. `endedAt: null`
      // rides along so the write re-checks the gate the read above checked.
      expect(db.txSessionUpdateMany).toHaveBeenCalledWith({
        where: { id: SESSION_ID, userId: USER_ID, endedAt: null },
        data: { plannedMin: EXTENDED_MIN },
      });

      // Read, write, then the three-statement read-back — one transaction, so
      // the value compared against is the value written over.
      expect(txCalls.map((call) => call.method)).toEqual([
        "session.findFirst",
        "session.updateMany",
        "session.findFirst",
        "sessionTask.findMany",
        "sessionSegment.findFirst",
      ]);
      expect(new Set(txCalls.map((call) => call.tx)).size).toBe(1);
      expect(db.transaction).toHaveBeenCalledTimes(2);
      expectNothingOutsideTransaction();

      // `SessionTask` has no order column and one `createMany` gives every row
      // the same timestamp, so `taskId` is the tiebreak that keeps a re-read
      // from reshuffling.
      const tasks = lastArg<{
        where: Record<string, unknown>;
        orderBy: unknown;
        select: { task: { select: Record<string, true> } };
      }>(db.txSessionTaskFindMany);
      expect(tasks.orderBy).toEqual([{ createdAt: "asc" }, { taskId: "asc" }]);
      // The task fields the DTO carries ride along on the same read instead of
      // one task query per entry.
      expect(Object.keys(tasks.select.task.select).sort()).toEqual([
        "estimateMin",
        "id",
        "priority",
        "project",
        "title",
      ]);

      expect(
        lastArg<{ where: Record<string, unknown> }>(
          db.txSessionSegmentFindFirst,
        ).where,
      ).toEqual({
        sessionId: SESSION_ID,
        endedAt: null,
        session: { userId: USER_ID },
      });
    });

    const NOT_LONGER: { label: string; plannedMin: number }[] = [
      { label: "the same length", plannedMin: PLANNED_MIN },
      { label: "a shorter length", plannedMin: PLANNED_MIN - 25 },
    ];

    for (const { label, plannedMin } of NOT_LONGER) {
      it(`refuses an extend to ${label} without writing`, async () => {
        const { app, cookie } = await signedInApp();
        db.txSessionFindFirst.mockResolvedValue(sessionRow());

        const response = await request(app)
          .patch(`/api/sessions/${SESSION_ID}`)
          .set("Cookie", cookie)
          .send({ plannedMin });

        // The schema cannot make this call — only the stored row knows the
        // current length — so the service raises the 400 in the shape the
        // validate middleware would have.
        expect(response.status).toBe(400);
        expect(response.body.error).toBe("Bad Request");
        expect(Object.keys(response.body.fields)).toEqual(["plannedMin"]);
        expectNoWrite();
      });
    }

    it("refuses an extend on a session that has already ended", async () => {
      const { app, cookie } = await signedInApp();
      db.txSessionFindFirst.mockResolvedValue(
        sessionRow({ endedAt: ENDED_AT }),
      );

      const response = await request(app)
        .patch(`/api/sessions/${SESSION_ID}`)
        .set("Cookie", cookie)
        .send({ plannedMin: EXTENDED_MIN });

      expect(response.status).toBe(409);
      expect(response.body).toEqual({ error: "Conflict" });

      // And the ended check runs ahead of the length check: a request that is
      // wrong both ways is still answered "that session is over".
      const alsoTooShort = await request(app)
        .patch(`/api/sessions/${SESSION_ID}`)
        .set("Cookie", cookie)
        .send({ plannedMin: PLANNED_MIN });

      expect(alsoTooShort.status).toBe(409);
      expectNoWrite();
    });

    it("answers 409 when the session ends between the read and the write", async () => {
      const { app, cookie } = await signedInApp();
      // The read saw an open session, so all three checks pass — and then the
      // write matches nothing, which is what a session ended in between looks
      // like: the `where` carries `endedAt: null` and Postgres re-evaluates it
      // against the row as it stands at the write.
      db.txSessionFindFirst.mockResolvedValue(sessionRow());
      db.txSessionUpdateMany.mockResolvedValue({ count: 0 });

      const response = await request(app)
        .patch(`/api/sessions/${SESSION_ID}`)
        .set("Cookie", cookie)
        .send({ plannedMin: EXTENDED_MIN });

      // Same answer as an extend that lost the race by a wider margin, and the
      // same answer as one on a session already ended when it was read.
      expect(response.status).toBe(409);
      expect(response.body).toEqual({ error: "Conflict" });

      // The read-back never ran: the lost race stops at the write rather than
      // reporting a session the client was refused.
      expect(txCalls.map((call) => call.method)).toEqual([
        "session.findFirst",
        "session.updateMany",
      ]);
      expect(db.txSessionTaskFindMany).not.toHaveBeenCalled();
      expect(db.txSessionSegmentFindFirst).not.toHaveBeenCalled();
      expectNothingOutsideTransaction();
    });

    it("answers 404 for a session id that matches no row of this user's", async () => {
      const { app, cookie } = await signedInApp();
      db.txSessionFindFirst.mockResolvedValue(null);

      const response = await request(app)
        .patch(`/api/sessions/${SESSION_ID}`)
        .set("Cookie", cookie)
        .send({ plannedMin: EXTENDED_MIN });

      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: "Not Found" });
      expectNoWrite();
      expect(
        lastArg<{ where: Record<string, unknown> }>(db.txSessionFindFirst)
          .where,
      ).toEqual({ id: SESSION_ID, userId: USER_ID });
    });

    it("validates the id ahead of the body", async () => {
      const { app, cookie } = await signedInApp();

      const response = await request(app)
        .patch("/api/sessions/not a cuid")
        .set("Cookie", cookie)
        .send({ plannedMin: 0 });

      // Both are invalid; only the id is reported, which is what proves the
      // param validator ran first and short-circuited.
      expect(response.status).toBe(400);
      expect(Object.keys(response.body.fields)).toEqual(["id"]);
      expectNoSessionQuery();
    });
  });

  describe("switching tasks", () => {
    /**
     * The segment rows of the fixture session, as the three statements a switch
     * issues against them see and leave them: one array the doubles read, close
     * and append to, instead of a chain of `mockResolvedValueOnce`s. That is
     * what makes a *second* switch mean anything — the chain the contiguity
     * test walks is the one the service actually wrote, and the read-back
     * reports the segment the create just appended rather than one the arming
     * spelled out in advance.
     *
     * The doubles honour the two gates their `where` carries — the user behind
     * the session and `endedAt: null` — so a statement that dropped either
     * answers differently here, not just in the scoping assertions.
     */
    let segments: SegmentRow[];

    function armSegments(initial: SegmentRow[]): SegmentRow[] {
      const stored = [...initial];
      const freshIds = [SECOND_SEGMENT_ID, THIRD_SEGMENT_ID];

      db.txSessionSegmentFindFirst.mockImplementation(
        ({
          where,
        }: {
          where: { endedAt: null; session: { userId: string } };
        }) => {
          if (where.session.userId !== USER_ID) {
            return Promise.resolve(null);
          }

          return Promise.resolve(
            stored.find((row) => row.endedAt === null) ?? null,
          );
        },
      );
      db.txSessionSegmentUpdateMany.mockImplementation(
        ({
          where,
          data,
        }: {
          where: { endedAt: null; session: { userId: string } };
          data: { endedAt: Date };
        }) => {
          if (where.session.userId !== USER_ID) {
            return Promise.resolve({ count: 0 });
          }

          const open = stored.filter((row) => row.endedAt === null);
          for (const row of open) {
            row.endedAt = data.endedAt;
          }

          return Promise.resolve({ count: open.length });
        },
      );
      db.txSessionSegmentCreate.mockImplementation(
        ({ data }: { data: { taskId: string; startedAt: Date } }) => {
          const row: SegmentRow = {
            id: freshIds.shift() ?? `segment-cuid-m4t2-${stored.length + 1}`,
            taskId: data.taskId,
            startedAt: data.startedAt,
            endedAt: null,
          };
          stored.push(row);

          return Promise.resolve(row);
        },
      );

      return stored;
    }

    beforeEach(() => {
      // A running session of this user's, with the clock on its first task.
      db.txSessionFindFirst.mockResolvedValue(sessionRow());
      segments = armSegments([
        {
          id: SEGMENT_ID,
          taskId: TASK_A,
          startedAt: STARTED_AT,
          endedAt: null,
        },
      ]);
    });

    /** The route under test, for the fixture session. */
    const SWITCH_PATH = `/api/sessions/${SESSION_ID}/switch`;

    it("closes the open segment and opens the new one at the same instant", async () => {
      const { app, cookie } = await signedInApp();
      vi.setSystemTime(SWITCHED_AT);

      const response = await request(app)
        .post(SWITCH_PATH)
        .set("Cookie", cookie)
        .send({ taskId: TASK_B });

      expect(response.status).toBe(200);
      expect(response.headers["content-type"]).toMatch(/application\/json/);
      // The response is the session as it now stands: a different segment id,
      // on the requested task, started at the instant of the switch — so the
      // client's clock moves without a second read.
      expect(response.body).toEqual({
        id: SESSION_ID,
        plannedMin: PLANNED_MIN,
        startedAt: STARTED_ISO,
        tasks: [sessionTaskDto(TASK_A), sessionTaskDto(TASK_B)],
        openSegment: {
          id: SECOND_SEGMENT_ID,
          taskId: TASK_B,
          startedAt: SWITCHED_ISO,
          endedAt: null,
        },
      } satisfies ActiveSessionDto);

      const closed = lastArg<{
        where: Record<string, unknown>;
        data: { endedAt: Date };
      }>(db.txSessionSegmentUpdateMany);
      const opened = lastArg<{ data: Record<string, unknown> }>(
        db.txSessionSegmentCreate,
      );

      // One `Date`, not two clock reads: the instant the old segment closes is
      // the very instance the new one opens on, so the seam cannot gain or lose
      // a millisecond and time per task sums to the session's elapsed exactly.
      expect(closed.data.endedAt).toBe(opened.data.startedAt);
      expect(closed.data).toEqual({ endedAt: SWITCHED_AT });

      // The close names the segment it just read, scoped by the session and its
      // user, and repeats `endedAt: null` on both the segment and the session —
      // the gate the reads above checked, re-evaluated at the write. Naming the
      // id is what keeps a broken invariant (two open segments) from being
      // closed wholesale by a switch.
      expect(closed.where).toEqual({
        id: SEGMENT_ID,
        sessionId: SESSION_ID,
        endedAt: null,
        session: { userId: USER_ID, endedAt: null },
      });

      expect(opened.data.sessionId).toBe(SESSION_ID);
      expect(opened.data.taskId).toBe(TASK_B);
      // `endedAt` is absent rather than null, exactly as at start: the open
      // segment is defined by the column's default.
      expect(Object.keys(opened.data).sort()).toEqual([
        "sessionId",
        "startedAt",
        "taskId",
      ]);

      // Session, membership, the open segment, the close, the open, then the
      // three-statement read-back — all on one transaction client, so a refused
      // switch leaves the old segment running.
      expect(txCalls.map((call) => call.method)).toEqual([
        "session.findFirst",
        "sessionTask.findFirst",
        "sessionSegment.findFirst",
        "sessionSegment.updateMany",
        "sessionSegment.create",
        "session.findFirst",
        "sessionTask.findMany",
        "sessionSegment.findFirst",
      ]);
      expect(new Set(txCalls.map((call) => call.tx)).size).toBe(1);
      // Two in all — the day rollover opens its own above the router.
      expect(db.transaction).toHaveBeenCalledTimes(2);
      expectNothingOutsideTransaction();

      // And the segment table is left with one open row, on the new task.
      expect(segments.filter((row) => row.endedAt === null)).toEqual([
        {
          id: SECOND_SEGMENT_ID,
          taskId: TASK_B,
          startedAt: SWITCHED_AT,
          endedAt: null,
        },
      ]);
    });

    it("refuses a switch to a task the session does not hold, before any write", async () => {
      const { app, cookie } = await signedInApp();
      vi.setSystemTime(SWITCHED_AT);

      // `TASK_C` is this user's own task — it is simply not one of the two in
      // this session. A 400 and not a 404: switching moves between the
      // session's tasks, it is not a way to add one mid-session.
      const response = await request(app)
        .post(SWITCH_PATH)
        .set("Cookie", cookie)
        .send({ taskId: TASK_C });

      expect(response.status).toBe(400);
      expect(response.body.error).toBe("Bad Request");
      expect(Object.keys(response.body.fields)).toEqual(["taskId"]);
      expectNoWrite();

      // The probe reaches the user through the session relation, so a `taskId`
      // from the body cannot be checked against a `sessionId` alone.
      expect(
        lastArg<{ where: Record<string, unknown> }>(db.txSessionTaskFindFirst)
          .where,
      ).toEqual({
        sessionId: SESSION_ID,
        taskId: TASK_C,
        session: { userId: USER_ID },
      });
      // And it stopped there: the running segment was never even read.
      expect(txCalls.map((call) => call.method)).toEqual([
        "session.findFirst",
        "sessionTask.findFirst",
      ]);
      expect(segments).toEqual([
        {
          id: SEGMENT_ID,
          taskId: TASK_A,
          startedAt: STARTED_AT,
          endedAt: null,
        },
      ]);
    });

    it("refuses a switch in a session that has already ended", async () => {
      const { app, cookie } = await signedInApp();
      db.txSessionFindFirst.mockResolvedValue(
        sessionRow({ endedAt: ENDED_AT }),
      );
      vi.setSystemTime(SWITCHED_AT);

      const response = await request(app)
        .post(SWITCH_PATH)
        .set("Cookie", cookie)
        .send({ taskId: TASK_B });

      expect(response.status).toBe(409);
      expect(response.body).toEqual({ error: "Conflict" });
      // The ended check runs ahead of the membership probe, so a request that
      // is wrong both ways is still answered "that session is over" — and an
      // ended session's closed segments are never touched.
      expect(txCalls.map((call) => call.method)).toEqual(["session.findFirst"]);
      expect(db.txSessionTaskFindFirst).not.toHaveBeenCalled();

      const alsoNotAMember = await request(app)
        .post(SWITCH_PATH)
        .set("Cookie", cookie)
        .send({ taskId: TASK_C });

      expect(alsoNotAMember.status).toBe(409);
      expectNoWrite();
    });

    it("answers 404 for a session id that matches no row of this user's", async () => {
      const { app, cookie } = await signedInApp();
      db.txSessionFindFirst.mockResolvedValue(null);

      const response = await request(app)
        .post(SWITCH_PATH)
        .set("Cookie", cookie)
        .send({ taskId: TASK_B });

      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: "Not Found" });
      expect(
        lastArg<{ where: Record<string, unknown> }>(db.txSessionFindFirst)
          .where,
      ).toEqual({ id: SESSION_ID, userId: USER_ID });
      expectNoWrite();
      expect(db.txSessionTaskFindFirst).not.toHaveBeenCalled();
    });

    it("leaves the running segment alone when the clock is already on that task", async () => {
      const { app, cookie } = await signedInApp();
      vi.setSystemTime(SWITCHED_AT);

      const response = await request(app)
        .post(SWITCH_PATH)
        .set("Cookie", cookie)
        .send({ taskId: TASK_A });

      expect(response.status).toBe(200);
      // The segment that was already open, with its original `startedAt`: a
      // no-op that closed and re-opened the same task would report
      // `SWITCHED_ISO` here and reset the elapsed time the user had on it.
      expect(response.body).toEqual({
        id: SESSION_ID,
        plannedMin: PLANNED_MIN,
        startedAt: STARTED_ISO,
        tasks: [sessionTaskDto(TASK_A), sessionTaskDto(TASK_B)],
        openSegment: {
          id: SEGMENT_ID,
          taskId: TASK_A,
          startedAt: STARTED_ISO,
          endedAt: null,
        },
      } satisfies ActiveSessionDto);

      // Not one write, not even the close-and-reopen pair that would net out to
      // the same task: a double-tap on the active task costs no row at all.
      expectNoWrite();
      expect(segments).toEqual([
        {
          id: SEGMENT_ID,
          taskId: TASK_A,
          startedAt: STARTED_AT,
          endedAt: null,
        },
      ]);
    });

    it("opens a segment without a close when the session has none open", async () => {
      const { app, cookie } = await signedInApp();
      // No open segment — the state a half-finished end would leave behind, and
      // the one case where the close has nothing to match.
      segments = armSegments([]);
      vi.setSystemTime(SWITCHED_AT);

      const response = await request(app)
        .post(SWITCH_PATH)
        .set("Cookie", cookie)
        .send({ taskId: TASK_B });

      expect(response.status).toBe(200);
      // The close is skipped rather than run and found to have matched nothing:
      // a 409 here would leave a session with no open segment permanently
      // unswitchable.
      expect(db.txSessionSegmentUpdateMany).not.toHaveBeenCalled();
      expect(db.txSessionSegmentCreate).toHaveBeenCalledTimes(1);
      expect(response.body.openSegment).toEqual({
        id: SECOND_SEGMENT_ID,
        taskId: TASK_B,
        startedAt: SWITCHED_ISO,
        endedAt: null,
      });
      expect(segments).toEqual([
        {
          id: SECOND_SEGMENT_ID,
          taskId: TASK_B,
          startedAt: SWITCHED_AT,
          endedAt: null,
        },
      ]);
    });

    it("answers 409 when the open segment is closed between the read and the write", async () => {
      const { app, cookie } = await signedInApp();
      // The read saw a segment running, and then the close matched nothing —
      // what another request closing that segment (or ending the session) in
      // between looks like: the `where` carries `endedAt: null` on the segment
      // and on its session, and Postgres re-evaluates it at the write.
      db.txSessionSegmentUpdateMany.mockResolvedValue({ count: 0 });
      vi.setSystemTime(SWITCHED_AT);

      const response = await request(app)
        .post(SWITCH_PATH)
        .set("Cookie", cookie)
        .send({ taskId: TASK_B });

      // Same answer as a switch into a session that had already ended when it
      // was read.
      expect(response.status).toBe(409);
      expect(response.body).toEqual({ error: "Conflict" });

      // The lost race stops at the close: no second segment is opened, so the
      // session cannot end up with two of them.
      expect(db.txSessionSegmentCreate).not.toHaveBeenCalled();
      expect(txCalls.map((call) => call.method)).toEqual([
        "session.findFirst",
        "sessionTask.findFirst",
        "sessionSegment.findFirst",
        "sessionSegment.updateMany",
      ]);
      expectNothingOutsideTransaction();
    });

    it("leaves a contiguous chain and one open segment after two switches", async () => {
      const { app, cookie } = await signedInApp();

      vi.setSystemTime(SWITCHED_AT);
      await request(app)
        .post(SWITCH_PATH)
        .set("Cookie", cookie)
        .send({ taskId: TASK_B })
        .expect(200);

      vi.setSystemTime(SWITCHED_AGAIN_AT);
      const back = await request(app)
        .post(SWITCH_PATH)
        .set("Cookie", cookie)
        .send({ taskId: TASK_A });

      expect(back.status).toBe(200);
      expect(back.body.openSegment).toEqual({
        id: THIRD_SEGMENT_ID,
        taskId: TASK_A,
        startedAt: SWITCHED_AGAIN_ISO,
        endedAt: null,
      });

      // Three segments in the order they were opened, and a task returned to
      // keeps its earlier segment rather than reopening it.
      expect(segments).toEqual([
        {
          id: SEGMENT_ID,
          taskId: TASK_A,
          startedAt: STARTED_AT,
          endedAt: SWITCHED_AT,
        },
        {
          id: SECOND_SEGMENT_ID,
          taskId: TASK_B,
          startedAt: SWITCHED_AT,
          endedAt: SWITCHED_AGAIN_AT,
        },
        {
          id: THIRD_SEGMENT_ID,
          taskId: TASK_A,
          startedAt: SWITCHED_AGAIN_AT,
          endedAt: null,
        },
      ]);

      // Contiguous: no gap and no overlap at either seam, which is what makes
      // the end-of-day "time per task" a partition of the session's elapsed.
      for (const [index, segment] of segments.slice(0, -1).entries()) {
        expect(segment.endedAt, `segment ${index}`).toEqual(
          segments[index + 1]?.startedAt,
        );
      }
      expect(segments.filter((row) => row.endedAt === null)).toHaveLength(1);
    });

    it("validates the id ahead of the body", async () => {
      const { app, cookie } = await signedInApp();

      const response = await request(app)
        .post("/api/sessions/not a cuid/switch")
        .set("Cookie", cookie)
        .send({ taskId: "" });

      // Both are invalid; only the id is reported, which is what proves the
      // param validator ran first and short-circuited.
      expect(response.status).toBe(400);
      expect(Object.keys(response.body.fields)).toEqual(["id"]);
      expectNoSessionQuery();
    });

    it("refuses a body that names no task, before any statement", async () => {
      const { app, cookie } = await signedInApp();

      const response = await request(app)
        .post(SWITCH_PATH)
        .set("Cookie", cookie)
        .send({});

      expect(response.status).toBe(400);
      expect(response.body.error).toBe("Validation failed");
      expect(Object.keys(response.body.fields)).toEqual(["taskId"]);
      expectNoSessionQuery();
    });
  });

  describe("cross-user isolation", () => {
    /** Two users' rows; the doubles answer only what a `where` matches. */
    const SESSIONS: { row: SessionRow; userId: string }[] = [
      { row: sessionRow(), userId: USER_ID },
      { row: sessionRow({ id: OTHER_SESSION_ID }), userId: OTHER_USER_ID },
    ];

    const TASKS: { row: TaskRow; userId: string }[] = [
      ...TASK_ROWS.map((row) => ({ row, userId: USER_ID })),
      {
        row: {
          id: OTHER_TASK_ID,
          title: "Someone else's task",
          project: null,
          estimateMin: null,
          priority: 2,
        },
        userId: OTHER_USER_ID,
      },
    ];

    interface SessionWhere {
      where: { id?: string; userId: string; endedAt?: null };
    }

    interface TasksWhere {
      where: { id: { in: string[] }; userId: string };
    }

    beforeEach(() => {
      db.txSessionFindFirst.mockImplementation(({ where }: SessionWhere) => {
        const match = SESSIONS.find(
          (entry) =>
            entry.userId === where.userId &&
            (where.id === undefined || entry.row.id === where.id),
        );

        return Promise.resolve(match?.row ?? null);
      });
      db.txTaskFindMany.mockImplementation(({ where }: TasksWhere) =>
        Promise.resolve(
          TASKS.filter(
            (entry) =>
              entry.userId === where.userId &&
              where.id.in.includes(entry.row.id),
          ).map((entry) => entry.row),
        ),
      );
    });

    it("refuses a start naming another user's task id as a 404", async () => {
      const { app, cookie } = await signedInApp();

      const response = await request(app)
        .post("/api/sessions")
        .set("Cookie", cookie)
        .send({ plannedMin: PLANNED_MIN, taskIds: [TASK_A, OTHER_TASK_ID] });

      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: "Not Found" });
      expectNoWrite();
      // The session's user id is the one in the `where` — an id in the body
      // cannot widen the scope.
      expect(lastArg<TasksWhere>(db.txTaskFindMany).where.userId).toBe(USER_ID);
    });

    it("refuses a PATCH of another user's session id as a 404", async () => {
      const { app, cookie } = await signedInApp();

      const response = await request(app)
        .patch(`/api/sessions/${OTHER_SESSION_ID}`)
        .set("Cookie", cookie)
        .send({ plannedMin: EXTENDED_MIN });

      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: "Not Found" });
      expect(lastArg<SessionWhere>(db.txSessionFindFirst).where).toEqual({
        id: OTHER_SESSION_ID,
        userId: USER_ID,
      });
      expectNoWrite();
    });

    it("refuses a switch on another user's session id as a 404", async () => {
      const { app, cookie } = await signedInApp();

      const response = await request(app)
        .post(`/api/sessions/${OTHER_SESSION_ID}/switch`)
        .set("Cookie", cookie)
        .send({ taskId: TASK_A });

      // The other user's session is a real, running row — it is the `userId` in
      // the `where` that makes it unreachable, and unreachable reads as absent.
      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: "Not Found" });
      expect(lastArg<SessionWhere>(db.txSessionFindFirst).where).toEqual({
        id: OTHER_SESSION_ID,
        userId: USER_ID,
      });
      expectNoWrite();
    });

    it("refuses a switch to another user's task id without writing", async () => {
      const { app, cookie } = await signedInApp();

      const response = await request(app)
        .post(`/api/sessions/${SESSION_ID}/switch`)
        .set("Cookie", cookie)
        .send({ taskId: OTHER_TASK_ID });

      // The membership probe reaches the user through the session relation, so
      // a foreign task id is just a task this session does not hold: the same
      // 400 as one of this user's own tasks that is not in it.
      expect(response.status).toBe(400);
      expect(Object.keys(response.body.fields)).toEqual(["taskId"]);
      expectNoWrite();
    });

    it("scopes every statement of a start to the signed-in user", async () => {
      const { app, cookie } = await signedInApp();
      // This user's fixture session is still running, which would (rightly)
      // 409 the start; the point here is the scope of the five statements a
      // start issues, so the open-session probe answers "none".
      db.txSessionFindFirst.mockResolvedValue(null);

      await request(app)
        .post("/api/sessions")
        .set("Cookie", cookie)
        .send({ plannedMin: PLANNED_MIN, taskIds: [TASK_A, TASK_B] })
        .expect(201);

      expect(txCalls).toHaveLength(5);
      for (const call of txCalls) {
        expectScopedToUser(call, SESSION_ID);
      }
    });

    it("scopes every statement of an extend to the signed-in user", async () => {
      const { app, cookie } = await signedInApp();

      await request(app)
        .patch(`/api/sessions/${SESSION_ID}`)
        .set("Cookie", cookie)
        .send({ plannedMin: EXTENDED_MIN })
        .expect(200);

      // Including the write: `updateMany` rather than `update` is what lets the
      // `where` name the user at all.
      expect(txCalls).toHaveLength(5);
      for (const call of txCalls) {
        expectScopedToUser(call, SESSION_ID);
      }
      expect(
        nthArg<{ where: unknown }>(db.txSessionUpdateMany, 0).where,
      ).toEqual({ id: SESSION_ID, userId: USER_ID, endedAt: null });
    });

    it("scopes every statement of a switch to the signed-in user", async () => {
      const { app, cookie } = await signedInApp();
      vi.setSystemTime(SWITCHED_AT);

      await request(app)
        .post(`/api/sessions/${SESSION_ID}/switch`)
        .set("Cookie", cookie)
        .send({ taskId: TASK_B })
        .expect(200);

      // Eight statements, including both writes: the close is reached through
      // `session: { userId }` because `SessionSegment` has no `userId` column of
      // its own, which is the whole reason it is an `updateMany`.
      expect(txCalls).toHaveLength(8);
      for (const call of txCalls) {
        expectScopedToUser(call, SESSION_ID);
      }
      expect(
        lastArg<{ where: { session: { userId: string } } }>(
          db.txSessionSegmentUpdateMany,
        ).where.session.userId,
      ).toBe(USER_ID);
    });
  });

  describe("the auth gate", () => {
    it("refuses an unauthenticated start before any service code runs", async () => {
      const response = await request(buildApp())
        .post("/api/sessions")
        .send({ plannedMin: PLANNED_MIN, taskIds: [TASK_A] });

      expect(response.status).toBe(401);
      expect(response.headers["content-type"]).toMatch(/application\/json/);
      expect(response.body).toEqual({ error: "Unauthorized" });
      // The router is mounted below the gate, so a refusal costs no query —
      // not even the session lookup that would deserialize a user.
      expect(db.findUnique).not.toHaveBeenCalled();
      expectNoSessionQuery();
    });

    it("refuses an unauthenticated switch before any service code runs", async () => {
      const response = await request(buildApp())
        .post(`/api/sessions/${SESSION_ID}/switch`)
        .send({ taskId: TASK_A });

      expect(response.status).toBe(401);
      expect(response.body).toEqual({ error: "Unauthorized" });
      expect(db.findUnique).not.toHaveBeenCalled();
      expectNoSessionQuery();
    });

    it("refuses an unauthenticated extend before any service code runs", async () => {
      const response = await request(buildApp())
        .patch(`/api/sessions/${SESSION_ID}`)
        .send({ plannedMin: EXTENDED_MIN });

      expect(response.status).toBe(401);
      expect(response.body).toEqual({ error: "Unauthorized" });
      expect(db.findUnique).not.toHaveBeenCalled();
      expectNoSessionQuery();
    });
  });

  describe("the service's own floor on taskIds", () => {
    it("refuses an empty task list without opening a transaction", async () => {
      // Unreachable through the router — `startSessionSchema` requires one id —
      // so this is the guard for a caller that bypassed it: a 400 with the
      // field named, not a 500 from an assertion.
      const transaction = vi.fn();

      await expect(
        startSession(
          USER_ID,
          { plannedMin: PLANNED_MIN, taskIds: [] },
          { $transaction: transaction },
        ),
      ).rejects.toMatchObject({
        status: 400,
        message: "Bad Request",
        fields: { taskIds: expect.any(String) },
      });
      expect(transaction).not.toHaveBeenCalled();
    });
  });
});
