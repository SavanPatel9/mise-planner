import session from "express-session";
import passport from "passport";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";

// Prisma is mocked at the module boundary: these tests drive the real app —
// every middleware, the real gate, the real validators — so the only thing
// standing in for a database is the client the task service defaults to. The
// spies live outside the factory (`vi.hoisted`) so the suite can re-arm them
// per test. The two `user` statements are the ones an authenticated request
// makes before reaching a route: `findUnique` for `deserializeUser`, and
// `updateMany` for the day rollover.
const db = vi.hoisted(() => ({
  findUnique: vi.fn(),
  // The day rollover's claim on the user row, which every authenticated request
  // now carries (`middleware/rollover.ts`). Armed below to "already rolled over
  // today", so the rollover opens its transaction and touches no task — the
  // steady state these tests are about.
  userUpdateMany: vi.fn(),
  findMany: vi.fn(),
  create: vi.fn(),
  // The bulk route's one statement. Armed below to echo the rows it was given,
  // so the response is a function of the request rather than a canned list.
  createManyAndReturn: vi.fn(),
  // The outer client's transactional statements: never expected to run, since
  // `updateTask` and `deleteTask` must issue theirs through the transaction
  // client. Kept distinct from the `tx*` spies below precisely so that can be
  // asserted, and deliberately left unarmed — one escaping the transaction then
  // rejects on an undefined result instead of quietly answering like the `tx*`
  // double would.
  updateMany: vi.fn(),
  findFirst: vi.fn(),
  deleteMany: vi.fn(),
  queryRaw: vi.fn(),
  sessionTaskFindFirst: vi.fn(),
  sessionSegmentFindFirst: vi.fn(),
  transaction: vi.fn(),
  txUpdateMany: vi.fn(),
  txFindFirst: vi.fn(),
  txDeleteMany: vi.fn(),
  // `deleteTask`'s row lock and its two history probes.
  txQueryRaw: vi.fn(),
  txSessionTaskFindFirst: vi.fn(),
  txSessionSegmentFindFirst: vi.fn(),
}));

vi.mock("@mise/db", () => ({
  prisma: {
    user: { findUnique: db.findUnique, updateMany: db.userUpdateMany },
    task: {
      findMany: db.findMany,
      create: db.create,
      createManyAndReturn: db.createManyAndReturn,
      updateMany: db.updateMany,
      findFirst: db.findFirst,
      deleteMany: db.deleteMany,
    },
    sessionTask: { findFirst: db.sessionTaskFindFirst },
    sessionSegment: { findFirst: db.sessionSegmentFindFirst },
    $queryRaw: db.queryRaw,
    $transaction: db.transaction,
  },
}));

import type {
  EndSessionInput,
  Task,
  TaskSource,
  TaskStatus,
} from "@mise/shared";

import { createApp } from "../app.js";
import { configurePassport } from "../auth/passport.js";
import { SESSION_COOKIE_NAME } from "../auth/session.js";
import type { SessionTransactionClient } from "../services/sessions.js";
import { endSession } from "../services/sessions.js";
import type { TaskTransactionClient } from "../services/tasks.js";

const USER_ID = "user-cuid-m3t2";
const OTHER_USER_ID = "user-cuid-m3t2-other";
const SESSION_USER = {
  id: USER_ID,
  email: "chef@example.com",
  name: "Mise Chef",
};

const TASK_ID = "task-cuid-m3t2";
/** A real id, but one that belongs to `OTHER_USER_ID`. */
const OTHER_TASK_ID = "task-cuid-m3t2-other";

// Timestamps are written as the ISO strings the wire must carry and the `Date`
// built from each, so the DTO expectations below are literals rather than a
// second copy of the service's own conversion.
const CREATED_ISO = "2026-11-10T08:00:00.000Z";
const UPDATED_ISO = "2026-11-10T09:30:00.000Z";
const DUE_ISO = "2026-11-11T17:00:00.000Z";
const CREATED_AT = new Date(CREATED_ISO);
const UPDATED_AT = new Date(UPDATED_ISO);
const DUE_AT = new Date(DUE_ISO);

/** A row as the service's `select` returns it: the DTO with `Date` timestamps. */
interface TaskRow {
  id: string;
  title: string;
  project: string | null;
  estimateMin: number | null;
  priority: number;
  dueAt: Date | null;
  status: TaskStatus;
  source: TaskSource;
  deferCount: number;
  createdAt: Date;
  updatedAt: Date;
}

function taskRow(overrides: Partial<TaskRow> = {}): TaskRow {
  return {
    id: TASK_ID,
    title: "Prep the mise en place",
    project: "mise",
    estimateMin: 30,
    priority: 2,
    dueAt: DUE_AT,
    status: "TODO",
    source: "MANUAL",
    deferCount: 0,
    createdAt: CREATED_AT,
    updatedAt: UPDATED_AT,
    ...overrides,
  };
}

/** The wire shape of `taskRow()` — spelled out, not derived from the row. */
function taskDto(overrides: Partial<Task> = {}): Task {
  return {
    id: TASK_ID,
    title: "Prep the mise en place",
    project: "mise",
    estimateMin: 30,
    priority: 2,
    dueAt: DUE_ISO,
    status: "TODO",
    source: "MANUAL",
    deferCount: 0,
    createdAt: CREATED_ISO,
    updatedAt: UPDATED_ISO,
    ...overrides,
  };
}

/** The id of the n-th row of a bulk create, so request order is checkable. */
function bulkId(index: number): string {
  return `${TASK_ID}-bulk-${index}`;
}

/**
 * What a `createManyAndReturn` double answers: one row per `data` row, in the
 * same order, carrying that row's own title and source. Derived rather than
 * canned — a service that dropped, duplicated or reordered a row would then
 * show up as a different response body instead of passing on a fixed list.
 */
function bulkCreatedRows({
  data,
}: {
  data: { title: string; source: TaskSource }[];
}): Promise<TaskRow[]> {
  return Promise.resolve(
    data.map((row, index) =>
      taskRow({ id: bulkId(index), title: row.title, source: row.source }),
    ),
  );
}

/** The wire shape of the n-th row `bulkCreatedRows` answers with. */
function bulkDto(index: number, title: string): Task {
  return taskDto({ id: bulkId(index), title, source: "DUMP" });
}

/**
 * What an `updateMany` double answers: 1 when `data` names at least one field,
 * 0 when it names none. Derived rather than hard-coded, because Postgres
 * matches *zero* rows for an `updateMany` with an empty `data` — a fixed
 * `{ count: 1 }` would let a patch that names nothing pass here as a 200 while
 * 404-ing in production. A test that wants a particular count still overrides
 * this with its own `mockResolvedValue`/`mockImplementation`.
 */
function updateManyCount({
  data,
}: {
  data: Record<string, unknown>;
}): Promise<{ count: number }> {
  const names = Object.values(data).some((value) => value !== undefined);

  return Promise.resolve({ count: names ? 1 : 0 });
}

/** Which statement ran on which transaction client, in order. */
interface TxCall {
  method:
    | "updateMany"
    | "findFirst"
    | "deleteMany"
    | "$queryRaw"
    | "sessionTask.findFirst"
    | "sessionSegment.findFirst";
  tx: TaskTransactionClient;
}

const txCalls: TxCall[] = [];

/**
 * The transaction client both callers see: the task service's statements plus
 * the rollover's claim on the user row.
 */
type TxDouble = TaskTransactionClient & {
  user: {
    findUnique: (args: unknown) => Promise<{ timezone: string } | null>;
    updateMany: (args: unknown) => Promise<{ count: number }>;
  };
};

/**
 * The `$transaction` double: builds a fresh transaction client per call whose
 * statements delegate to the `tx*` spies while recording the client they ran
 * on. That record is what lets a test prove every statement of an update or a
 * delete shared one transaction instead of one of them escaping to the outer
 * client.
 */
function runInTransaction<T>(run: (tx: TxDouble) => Promise<T>): Promise<T> {
  const tx: TxDouble = {
    user: {
      // The zone the rollover reads before its claim (`services/rollover.ts`).
      // Armed to the column default, so the day it measures is the UTC one and
      // these tests stay indifferent to the machine's zone.
      findUnique: () => Promise.resolve({ timezone: "UTC" }),
      updateMany: (args) =>
        db.userUpdateMany(args) as Promise<{ count: number }>,
    },
    task: {
      updateMany: (args) => {
        txCalls.push({ method: "updateMany", tx });
        return db.txUpdateMany(args) as Promise<{ count: number }>;
      },
      findFirst: (args) => {
        txCalls.push({ method: "findFirst", tx });
        return db.txFindFirst(args) as Promise<TaskRow | null>;
      },
      deleteMany: (args) => {
        txCalls.push({ method: "deleteMany", tx });
        return db.txDeleteMany(args) as Promise<{ count: number }>;
      },
    },
    sessionTask: {
      findFirst: (args) => {
        txCalls.push({ method: "sessionTask.findFirst", tx });
        return db.txSessionTaskFindFirst(args) as Promise<{
          taskId: string;
        } | null>;
      },
    },
    sessionSegment: {
      findFirst: (args) => {
        txCalls.push({ method: "sessionSegment.findFirst", tx });
        return db.txSessionSegmentFindFirst(args) as Promise<{
          id: string;
        } | null>;
      },
    },
    $queryRaw: (query, ...values) => {
      txCalls.push({ method: "$queryRaw", tx });
      return db.txQueryRaw(query, ...values) as Promise<unknown>;
    },
  };

  return run(tx);
}

/**
 * Every task-table spy, for the "no task statement ran" assertions. `db
 * .transaction` is deliberately not one of them: the rollover above the router
 * opens a transaction on every authenticated request, so an open transaction no
 * longer says anything about the task table.
 */
function taskSpies(): Mock[] {
  return [
    db.findMany,
    db.create,
    db.createManyAndReturn,
    db.updateMany,
    db.findFirst,
    db.deleteMany,
    db.queryRaw,
    db.sessionTaskFindFirst,
    db.sessionSegmentFindFirst,
    db.txUpdateMany,
    db.txFindFirst,
    db.txDeleteMany,
    db.txQueryRaw,
    db.txSessionTaskFindFirst,
    db.txSessionSegmentFindFirst,
  ];
}

function expectNoTaskQuery(): void {
  for (const spy of taskSpies()) {
    expect(spy).not.toHaveBeenCalled();
  }
}

/** The first argument of a spy's most recent call, read back for assertions. */
function lastArg<T>(spy: Mock): T {
  expect(spy).toHaveBeenCalled();

  return spy.mock.calls.at(-1)?.[0] as T;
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

describe("the tasks router", () => {
  beforeEach(async () => {
    vi.stubEnv("SESSION_SECRET", "test-session-secret");
    // `deserializeUser` re-checks the allowlist on every request, so the
    // signed-in fixture has to be on it or every gated route answers 401.
    vi.stubEnv("ALLOWED_EMAILS", "chef@example.com");
    // `createApp` configures Passport, which requires the Google credentials
    // up front. Values are placeholders; nothing here calls Google.
    vi.stubEnv("GOOGLE_CLIENT_ID", "test-client-id");
    vi.stubEnv("GOOGLE_CLIENT_SECRET", "test-client-secret");
    vi.stubEnv(
      "GOOGLE_CALLBACK_URL",
      "http://localhost:3000/api/auth/google/callback",
    );
    vi.stubEnv("WEB_ORIGIN", "http://localhost:5173");

    txCalls.length = 0;
    for (const spy of [
      db.findUnique,
      db.userUpdateMany,
      db.transaction,
      ...taskSpies(),
    ]) {
      spy.mockReset();
    }

    db.findUnique.mockResolvedValue(SESSION_USER);
    // Today's rollover is already done, so it claims nothing and defers
    // nothing. `services/rollover.test.ts` owns the other branch.
    db.userUpdateMany.mockResolvedValue({ count: 0 });
    // Defaults every test can rely on: an empty list, a successful write.
    // A test that cares re-arms the one spy it is about.
    db.findMany.mockResolvedValue([]);
    db.create.mockResolvedValue(taskRow());
    db.createManyAndReturn.mockImplementation(bulkCreatedRows);
    db.transaction.mockImplementation(runInTransaction);
    db.txUpdateMany.mockImplementation(updateManyCount);
    db.txFindFirst.mockResolvedValue(taskRow());
    // A delete's steady state: the lock finds the row, and the task was never
    // in a session, so it is hard-deleted.
    db.txQueryRaw.mockResolvedValue([{ id: TASK_ID }]);
    db.txSessionTaskFindFirst.mockResolvedValue(null);
    db.txSessionSegmentFindFirst.mockResolvedValue(null);
    db.txDeleteMany.mockResolvedValue({ count: 1 });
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

    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("round-trips a created task into the list", async () => {
    const { app, cookie } = await signedInApp();

    const created = await request(app)
      .post("/api/tasks")
      .set("Cookie", cookie)
      .send({
        title: "Prep the mise en place",
        project: "mise",
        estimateMin: 30,
        priority: 2,
        dueAt: DUE_ISO,
      });

    expect(created.status).toBe(201);
    expect(created.headers["content-type"]).toMatch(/application\/json/);
    // Timestamps cross the wire as ISO strings; `dueAt` goes to Prisma as a
    // `Date` and comes back as a string.
    expect(created.body).toEqual(taskDto());
    expect(db.create).toHaveBeenCalledWith({
      data: {
        userId: USER_ID,
        title: "Prep the mise en place",
        project: "mise",
        estimateMin: 30,
        priority: 2,
        dueAt: DUE_AT,
        // Explicit, because the column defaults to `DUMP`.
        source: "MANUAL",
      },
      select: expect.anything(),
    });

    // The stored row is now what the table holds, so the list must show it.
    db.findMany.mockResolvedValue([taskRow()]);
    const listed = await request(app).get("/api/tasks").set("Cookie", cookie);

    expect(listed.status).toBe(200);
    // A bare array, not an envelope.
    expect(listed.body).toEqual([taskDto()]);
  });

  describe("listing", () => {
    it("narrows the query to the status the client asked for", async () => {
      const { app, cookie } = await signedInApp();
      db.findMany.mockResolvedValue([taskRow({ status: "IN_PROGRESS" })]);

      const response = await request(app)
        .get("/api/tasks?status=IN_PROGRESS")
        .set("Cookie", cookie);

      expect(response.status).toBe(200);
      expect(response.body).toEqual([taskDto({ status: "IN_PROGRESS" })]);
      expect(db.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId: USER_ID, status: "IN_PROGRESS" },
        }),
      );
    });

    it("sends no status condition at all when the filter is absent", async () => {
      const { app, cookie } = await signedInApp();

      await request(app).get("/api/tasks").set("Cookie", cookie).expect(200);

      // `toEqual` would accept `status: undefined`, which Prisma reads as
      // "no filter" today but is a different statement on paper — so the keys
      // are checked, not just the values.
      const { where } = lastArg<{ where: Record<string, unknown> }>(
        db.findMany,
      );
      expect(Object.keys(where)).toEqual(["userId"]);
      expect(where.userId).toBe(USER_ID);
    });

    it("orders by priority, then due date with undated last, then creation", async () => {
      const { app, cookie } = await signedInApp();

      await request(app).get("/api/tasks").set("Cookie", cookie).expect(200);

      // The client is a double, so what is asserted is the statement the
      // service issues — the ordering Postgres then performs is out of scope.
      expect(db.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          orderBy: [
            { priority: "asc" },
            { dueAt: { sort: "asc", nulls: "last" } },
            { createdAt: "asc" },
          ],
        }),
      );
    });

    it("answers an empty list with an empty array", async () => {
      const { app, cookie } = await signedInApp();

      const response = await request(app)
        .get("/api/tasks")
        .set("Cookie", cookie);

      expect(response.status).toBe(200);
      expect(response.headers["content-type"]).toMatch(/application\/json/);
      expect(response.body).toEqual([]);
    });

    it("refuses an unknown status value without querying", async () => {
      const { app, cookie } = await signedInApp();

      const response = await request(app)
        .get("/api/tasks?status=ALMOST_DONE")
        .set("Cookie", cookie);

      expect(response.status).toBe(400);
      expect(response.body.error).toBe("Validation failed");
      expect(response.body.fields).toHaveProperty("status");
      expect(db.findMany).not.toHaveBeenCalled();
    });
  });

  describe("creating", () => {
    it("leaves an omitted field to Prisma and still names the source", async () => {
      const { app, cookie } = await signedInApp();
      db.create.mockResolvedValue(
        taskRow({ project: null, estimateMin: null, dueAt: null }),
      );

      const response = await request(app)
        .post("/api/tasks")
        .set("Cookie", cookie)
        .send({ title: "Buy shallots" });

      expect(response.status).toBe(201);
      expect(response.body).toEqual(
        taskDto({ project: null, estimateMin: null, dueAt: null }),
      );
      // No `project`/`estimateMin`/`priority`/`dueAt` value: each must reach
      // Prisma as `undefined` so the column default applies, rather than as a
      // `null` that would overwrite it.
      expect(db.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            userId: USER_ID,
            title: "Buy shallots",
            project: undefined,
            estimateMin: undefined,
            priority: undefined,
            dueAt: undefined,
            source: "MANUAL",
          },
        }),
      );
    });

    it("refuses a bad payload with per-field messages and no write", async () => {
      const { app, cookie } = await signedInApp();

      const response = await request(app)
        .post("/api/tasks")
        .set("Cookie", cookie)
        .send({ title: "   ", priority: 9, nope: true });

      expect(response.status).toBe(400);
      expect(response.body.error).toBe("Validation failed");
      expect(Object.keys(response.body.fields).sort()).toEqual([
        "nope",
        "priority",
        "title",
      ]);
      expect(db.create).not.toHaveBeenCalled();
    });
  });

  describe("bulk creating", () => {
    const BULK_PATH = "/api/tasks/bulk";
    /** The schema's own cap (`BULK_TASKS_MAX`), restated here as the boundary. */
    const BULK_MAX = 50;

    /** A body of `count` distinguishable rows. */
    function batch(count: number): { tasks: { title: string }[] } {
      return {
        tasks: Array.from({ length: count }, (_, index) => ({
          title: `Task ${index + 1}`,
        })),
      };
    }

    /** The `data` array the last bulk statement was given. */
    function lastBulkData(): Record<string, unknown>[] {
      return lastArg<{ data: Record<string, unknown>[] }>(
        db.createManyAndReturn,
      ).data;
    }

    it("stores the batch as one statement, DUMP-sourced, in request order", async () => {
      const { app, cookie } = await signedInApp();

      const response = await request(app)
        .post(BULK_PATH)
        .set("Cookie", cookie)
        .send({
          tasks: [
            { title: "Call the supplier" },
            {
              title: "Write the tasting notes",
              project: "mise",
              estimateMin: 45,
              priority: 1,
              dueAt: DUE_ISO,
            },
            { title: "Order shallots" },
          ],
        });

      expect(response.status).toBe(201);
      expect(response.headers["content-type"]).toMatch(/application\/json/);
      // An object root, not a bare array — `BulkCreateTasksResponse`.
      expect(response.body).toEqual({
        tasks: [
          bulkDto(0, "Call the supplier"),
          bulkDto(1, "Write the tasting notes"),
          bulkDto(2, "Order shallots"),
        ],
      });

      // One multi-row insert, not a loop of single creates: that is what makes
      // the batch atomic, and `MANUAL` is the source `create` would record.
      expect(db.createManyAndReturn).toHaveBeenCalledTimes(1);
      expect(db.create).not.toHaveBeenCalled();
      expect(lastBulkData()).toEqual([
        {
          userId: USER_ID,
          title: "Call the supplier",
          project: undefined,
          estimateMin: undefined,
          priority: undefined,
          dueAt: undefined,
          source: "DUMP",
        },
        {
          userId: USER_ID,
          title: "Write the tasting notes",
          project: "mise",
          estimateMin: 45,
          priority: 1,
          // ISO on the wire, a `Date` in the statement.
          dueAt: DUE_AT,
          source: "DUMP",
        },
        {
          userId: USER_ID,
          title: "Order shallots",
          project: undefined,
          estimateMin: undefined,
          priority: undefined,
          dueAt: undefined,
          source: "DUMP",
        },
      ]);
    });

    it("carries the session's user and the DUMP source on every row of a full batch", async () => {
      const { app, cookie } = await signedInApp();

      const response = await request(app)
        .post(BULK_PATH)
        .set("Cookie", cookie)
        .send(batch(BULK_MAX));

      expect(response.status).toBe(201);
      expect(response.body.tasks).toHaveLength(BULK_MAX);
      const data = lastBulkData();
      expect(data).toHaveLength(BULK_MAX);
      for (const row of data) {
        expect(row.userId).toBe(USER_ID);
        expect(row.source).toBe("DUMP");
      }
    });

    it("accepts the largest legal batch — the cap fits the body-size limit", async () => {
      const { app, cookie } = await signedInApp();

      // Every row at the schema's own maxima: 50 × a 500-char title and a
      // 200-char project, the biggest body the cap permits. It must not meet
      // `express.json()`'s 100kb limit as a 413 — a batch the schema calls
      // valid has to be postable.
      const response = await request(app)
        .post(BULK_PATH)
        .set("Cookie", cookie)
        .send({
          tasks: Array.from({ length: BULK_MAX }, (_, index) => ({
            title: `${index}`.padEnd(500, "x"),
            project: "p".repeat(200),
            estimateMin: 2_147_483_647,
            priority: 3,
            dueAt: DUE_ISO,
          })),
        });

      expect(response.status).toBe(201);
      expect(response.body.tasks).toHaveLength(BULK_MAX);
      expect(lastBulkData()).toHaveLength(BULK_MAX);
    });

    it("refuses the whole batch for one bad row, naming it by index", async () => {
      const { app, cookie } = await signedInApp();
      const body = batch(4);
      body.tasks[2] = { title: "   " };

      const response = await request(app)
        .post(BULK_PATH)
        .set("Cookie", cookie)
        .send(body);

      expect(response.status).toBe(400);
      expect(response.body.error).toBe("Validation failed");
      // The index is the point: the client has to know which row to fix.
      expect(Object.keys(response.body.fields)).toEqual(["tasks[2].title"]);
      // One bad row costs the batch, and costs no write at all — there is no
      // partial save to undo.
      expectNoTaskQuery();
    });

    it("refuses a batch one row over the cap without writing", async () => {
      const { app, cookie } = await signedInApp();

      const response = await request(app)
        .post(BULK_PATH)
        .set("Cookie", cookie)
        .send(batch(BULK_MAX + 1));

      expect(response.status).toBe(400);
      expect(response.body.error).toBe("Validation failed");
      expect(response.body.fields).toHaveProperty("tasks");
      expectNoTaskQuery();
    });

    it("refuses an empty batch without writing", async () => {
      const { app, cookie } = await signedInApp();

      const response = await request(app)
        .post(BULK_PATH)
        .set("Cookie", cookie)
        .send({ tasks: [] });

      expect(response.status).toBe(400);
      expect(response.body.error).toBe("Validation failed");
      expect(response.body.fields).toHaveProperty("tasks");
      expectNoTaskQuery();
    });

    it("refuses a body with no tasks key without writing", async () => {
      const { app, cookie } = await signedInApp();

      const response = await request(app)
        .post(BULK_PATH)
        .set("Cookie", cookie)
        .send({});

      expect(response.status).toBe(400);
      expect(response.body.error).toBe("Validation failed");
      expectNoTaskQuery();
    });

    it("refuses a row that names a user id, and still scopes the batch to the session", async () => {
      const { app, cookie } = await signedInApp();

      const forged = await request(app)
        .post(BULK_PATH)
        .set("Cookie", cookie)
        .send({
          tasks: [
            { title: "Call the supplier" },
            { title: "Mine now", userId: OTHER_USER_ID },
          ],
        });

      // A client has no way to name the user it writes for: `userId` is not a
      // field of the item schema, so a strict parse refuses the batch.
      expect(forged.status).toBe(400);
      expect(Object.keys(forged.body.fields)).toEqual(["tasks[1].userId"]);
      expectNoTaskQuery();

      // And the rows a valid batch does write carry the session's user id —
      // the only place one ever comes from.
      const stored = await request(app)
        .post(BULK_PATH)
        .set("Cookie", cookie)
        .send({ tasks: [{ title: "Call the supplier" }] });

      expect(stored.status).toBe(201);
      expect(lastBulkData()).toEqual([
        expect.objectContaining({ userId: USER_ID }),
      ]);
    });

    it("refuses a row that names its own source", async () => {
      const { app, cookie } = await signedInApp();

      const response = await request(app)
        .post(BULK_PATH)
        .set("Cookie", cookie)
        .send({ tasks: [{ title: "Call the supplier", source: "MANUAL" }] });

      expect(response.status).toBe(400);
      expect(Object.keys(response.body.fields)).toEqual(["tasks[0].source"]);
      expectNoTaskQuery();
    });

    it("answers 500 and no tasks when the insert statement rejects", async () => {
      const { app, cookie } = await signedInApp();
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      db.createManyAndReturn.mockRejectedValue(new Error("insert failed"));

      const response = await request(app)
        .post(BULK_PATH)
        .set("Cookie", cookie)
        .send(batch(3));

      // The batch is one statement, so a rejection is the whole batch failing:
      // nothing stored, nothing reported as stored.
      expect(response.status).toBe(500);
      expect(response.body).toEqual({ error: "Internal Server Error" });
      expect(response.body.tasks).toBeUndefined();
      expect(db.createManyAndReturn).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalled();
    });

    it("is matched as a literal path, not as a task id", async () => {
      const { app, cookie } = await signedInApp();

      const response = await request(app)
        .post(BULK_PATH)
        .set("Cookie", cookie)
        .send({ tasks: [{ title: "Call the supplier" }] });

      // Mount order is what buys this: "bulk" never reaches `:id`, so the
      // route answers 201 rather than a 400 about a malformed id.
      expect(response.status).toBe(201);
      expect(response.body.tasks).toHaveLength(1);
    });
  });

  describe("updating", () => {
    it("applies a status transition inside one transaction", async () => {
      const { app, cookie } = await signedInApp();
      db.txFindFirst.mockResolvedValue(taskRow({ status: "DONE" }));

      const response = await request(app)
        .patch(`/api/tasks/${TASK_ID}`)
        .set("Cookie", cookie)
        .send({ status: "DONE" });

      expect(response.status).toBe(200);
      expect(response.body).toEqual(taskDto({ status: "DONE" }));
      // Addressed by the `[id, userId]` pair, never by the id alone.
      expect(db.txUpdateMany).toHaveBeenCalledWith({
        where: { id: TASK_ID, userId: USER_ID },
        data: { status: "DONE" },
      });

      // Write then read-back, both on the same transaction client: a read on
      // the outer client could report another writer's value. Two
      // transactions in all — the day rollover opens its own above the router.
      expect(db.transaction).toHaveBeenCalledTimes(2);
      expect(txCalls.map((call) => call.method)).toEqual([
        "updateMany",
        "findFirst",
      ]);
      expect(txCalls[0]?.tx).toBe(txCalls[1]?.tx);
      expect(db.updateMany).not.toHaveBeenCalled();
      expect(db.findFirst).not.toHaveBeenCalled();
    });

    it("clears a nullable field when the patch sends null", async () => {
      const { app, cookie } = await signedInApp();
      db.txFindFirst.mockResolvedValue(taskRow({ project: null }));

      const response = await request(app)
        .patch(`/api/tasks/${TASK_ID}`)
        .set("Cookie", cookie)
        .send({ project: null });

      expect(response.status).toBe(200);
      expect(response.body).toEqual(taskDto({ project: null }));
      // `null` must survive as `null` — dropped, the column would keep its
      // old value and the response would contradict the request.
      expect(db.txUpdateMany).toHaveBeenCalledWith({
        where: { id: TASK_ID, userId: USER_ID },
        data: { project: null },
      });
    });

    it("refuses a patch that names no field, before any statement", async () => {
      const { app, cookie } = await signedInApp();

      const response = await request(app)
        .patch(`/api/tasks/${TASK_ID}`)
        .set("Cookie", cookie)
        .send({});

      // Not servable as a no-op: Postgres matches zero rows for an
      // `updateMany` with an empty `data`, which the service reads as "not
      // yours" — so an existing task would 404. The 400 happens at the
      // boundary instead, with the issue filed under the root key because it
      // belongs to the whole object rather than to any one field.
      expect(response.status).toBe(400);
      expect(response.body).toEqual({
        error: "Validation failed",
        fields: { _root: "Provide at least one field to update" },
      });
      // And no statement reached the task table — the refusal costs no query.
      expectNoTaskQuery();
    });

    it("answers 404 when the pair matches no row, and reads nothing back", async () => {
      const { app, cookie } = await signedInApp();
      db.txUpdateMany.mockResolvedValue({ count: 0 });

      const response = await request(app)
        .patch(`/api/tasks/${TASK_ID}`)
        .set("Cookie", cookie)
        .send({ title: "Renamed" });

      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: "Not Found" });
      expect(db.txFindFirst).not.toHaveBeenCalled();
    });
  });

  describe("deleting", () => {
    /** The SQL text of the lock statement, with `?` where a value is bound. */
    function lockSql(): string {
      const strings = lastArg<TemplateStringsArray>(db.txQueryRaw);

      return strings.join("?").replace(/\s+/g, " ").trim();
    }

    /** The values the lock statement bound, in order. */
    function lockValues(): unknown[] {
      return db.txQueryRaw.mock.calls.at(-1)?.slice(1) ?? [];
    }

    /** Nothing a delete issues may escape to the outer client. */
    function expectNothingOutsideTransaction(): void {
      for (const spy of [
        db.queryRaw,
        db.sessionTaskFindFirst,
        db.sessionSegmentFindFirst,
        db.deleteMany,
        db.updateMany,
        db.findFirst,
      ]) {
        expect(spy).not.toHaveBeenCalled();
      }
    }

    /** Every statement of the request ran on one transaction client. */
    function expectOneTransactionClient(): void {
      expect(txCalls.length).toBeGreaterThan(0);
      for (const call of txCalls) {
        expect(call.tx).toBe(txCalls[0]?.tx);
      }
    }

    it("hard-deletes a never-worked task: 204 with an empty body", async () => {
      const { app, cookie } = await signedInApp();

      const response = await request(app)
        .delete(`/api/tasks/${TASK_ID}`)
        .set("Cookie", cookie);

      expect(response.status).toBe(204);
      expect(response.text).toBe("");
      expect(db.txDeleteMany).toHaveBeenCalledTimes(1);
      expect(db.txDeleteMany).toHaveBeenCalledWith({
        where: { id: TASK_ID, userId: USER_ID },
      });
      // Nothing was converted, and the delete ran inside the transaction —
      // the day rollover's and the delete's own are the two opened.
      expect(db.txUpdateMany).not.toHaveBeenCalled();
      expect(db.transaction).toHaveBeenCalledTimes(2);
      expectNothingOutsideTransaction();
    });

    it("locks the row before it reads history, all on one transaction client", async () => {
      const { app, cookie } = await signedInApp();

      await request(app)
        .delete(`/api/tasks/${TASK_ID}`)
        .set("Cookie", cookie)
        .expect(204);

      // The order is the race fix: a history read ahead of the lock could be
      // stale by the time the delete runs, and a concurrent session start's
      // `SessionTask` row would be cascaded away.
      expect(txCalls.map((call) => call.method)).toEqual([
        "$queryRaw",
        "sessionTask.findFirst",
        "sessionSegment.findFirst",
        "deleteMany",
      ]);
      expectOneTransactionClient();
      expectNothingOutsideTransaction();

      // A row lock on this user's task and nothing else, with both values
      // bound rather than written into the text.
      expect(lockSql()).toBe(
        'SELECT id FROM "Task" WHERE id = ? AND "userId" = ? FOR UPDATE',
      );
      expect(lockValues()).toEqual([TASK_ID, USER_ID]);

      // Both probes reach the user through the session relation — neither
      // table has a `userId` column of its own.
      expect(db.txSessionTaskFindFirst).toHaveBeenCalledWith({
        where: { taskId: TASK_ID, session: { userId: USER_ID } },
        select: { taskId: true },
      });
      expect(db.txSessionSegmentFindFirst).toHaveBeenCalledWith({
        where: { taskId: TASK_ID, session: { userId: USER_ID } },
        select: { id: true },
      });
    });

    const HISTORIES: {
      label: string;
      sessionTask: { taskId: string } | null;
      segment: { id: string } | null;
    }[] = [
      {
        label: "a SessionTask row only",
        sessionTask: { taskId: TASK_ID },
        segment: null,
      },
      {
        label: "a SessionSegment row only",
        sessionTask: null,
        segment: { id: "segment-cuid-m8t1" },
      },
      {
        label: "both a SessionTask and a SessionSegment row",
        sessionTask: { taskId: TASK_ID },
        segment: { id: "segment-cuid-m8t1" },
      },
    ];

    for (const { label, sessionTask, segment } of HISTORIES) {
      it(`converts a task with ${label} to DROPPED instead of deleting it`, async () => {
        const { app, cookie } = await signedInApp();
        db.txSessionTaskFindFirst.mockResolvedValue(sessionTask);
        db.txSessionSegmentFindFirst.mockResolvedValue(segment);
        db.txFindFirst.mockResolvedValue(taskRow({ status: "DROPPED" }));

        const response = await request(app)
          .delete(`/api/tasks/${TASK_ID}`)
          .set("Cookie", cookie);

        expect(response.status).toBe(200);
        expect(response.headers["content-type"]).toMatch(/application\/json/);
        expect(response.body).toEqual({ task: taskDto({ status: "DROPPED" }) });

        // No delete statement at all — on either client — so nothing can have
        // cascaded into the session tables.
        expect(db.txDeleteMany).not.toHaveBeenCalled();
        expect(db.deleteMany).not.toHaveBeenCalled();

        expect(db.txUpdateMany).toHaveBeenCalledTimes(1);
        expect(db.txUpdateMany).toHaveBeenCalledWith({
          where: { id: TASK_ID, userId: USER_ID },
          data: { status: "DROPPED" },
        });
        // Lock, probe(s), write, read-back: one transaction client throughout.
        expect(txCalls[0]?.method).toBe("$queryRaw");
        expect(txCalls.slice(-2).map((call) => call.method)).toEqual([
          "updateMany",
          "findFirst",
        ]);
        expectOneTransactionClient();
        expectNothingOutsideTransaction();
      });
    }

    it("answers an already-DROPPED task with history in the same 200 shape", async () => {
      const { app, cookie } = await signedInApp();
      db.txSessionTaskFindFirst.mockResolvedValue({ taskId: TASK_ID });
      db.txFindFirst.mockResolvedValue(taskRow({ status: "DROPPED" }));

      const first = await request(app)
        .delete(`/api/tasks/${TASK_ID}`)
        .set("Cookie", cookie);
      const second = await request(app)
        .delete(`/api/tasks/${TASK_ID}`)
        .set("Cookie", cookie);

      // Idempotent: the second delete finds the task already dropped, takes the
      // same path and says the same thing.
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(second.body).toEqual(first.body);
      expect(second.body).toEqual({ task: taskDto({ status: "DROPPED" }) });
      expect(db.txDeleteMany).not.toHaveBeenCalled();
    });

    it("answers 404 when the pair matches no row, and runs nothing after the lock", async () => {
      const { app, cookie } = await signedInApp();
      db.txQueryRaw.mockResolvedValue([]);

      const response = await request(app)
        .delete(`/api/tasks/${TASK_ID}`)
        .set("Cookie", cookie);

      // Worded exactly like the path-less 404: an empty lock result is no
      // oracle for whether the row exists under another user.
      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: "Not Found" });
      expect(txCalls.map((call) => call.method)).toEqual(["$queryRaw"]);
      expectNothingOutsideTransaction();
    });

    /*
     * The three audit regressions (F1–F3). Each runs the real delete against a
     * small in-memory copy of the four tables it could reach, with the
     * *cascade wired in*: a `task.deleteMany` that matched would take the
     * task's `SessionTask` and `SessionSegment` rows with it, exactly as the
     * schema's `onDelete: Cascade` does. So these fail the way production did
     * if the delete ever goes back to deleting — not merely because a spy was
     * called.
     *
     * What a double cannot show is what Postgres itself does with the lock or
     * the cascade; that is the live check's job.
     */
    describe("with session history (F1–F3)", () => {
      const SESSION_ID = "session-cuid-m8t1";
      const TASK_B_ID = "task-cuid-m8t1-b";
      const STARTED_AT = new Date("2026-12-28T14:00:00.000Z");
      const SWITCHED_AT = new Date("2026-12-28T14:10:00.000Z");
      const ENDED_AT = new Date("2026-12-28T14:50:00.000Z");
      const END_AT = new Date("2026-12-28T15:00:00.000Z");

      type SessionRow = NonNullable<
        Awaited<ReturnType<SessionTransactionClient["session"]["findFirst"]>>
      >;
      type SegmentRow = NonNullable<
        Awaited<
          ReturnType<SessionTransactionClient["sessionSegment"]["findFirst"]>
        >
      >;

      interface StoredSessionTask {
        sessionId: string;
        taskId: string;
        outcome: EndSessionInput["tasks"][number]["outcome"] | null;
        note: string | null;
      }

      /** The rows a delete or an end could read or write, all one user's. */
      interface World {
        tasks: TaskRow[];
        session: SessionRow;
        sessionTasks: StoredSessionTask[];
        segments: SegmentRow[];
      }

      let world: World;

      function segmentRow(
        id: string,
        taskId: string,
        startedAt: Date,
        endedAt: Date | null,
      ): SegmentRow {
        return { id, taskId, startedAt, endedAt };
      }

      /** Points the task service's transaction spies at `world`. */
      function armWorld(initial: World): void {
        world = initial;

        db.txQueryRaw.mockImplementation(
          (_strings: TemplateStringsArray, id: string, userId: string) =>
            Promise.resolve(
              userId === USER_ID
                ? world.tasks
                    .filter((row) => row.id === id)
                    .map((row) => ({ id: row.id }))
                : [],
            ),
        );
        db.txSessionTaskFindFirst.mockImplementation(
          ({
            where,
          }: {
            where: { taskId: string; session: { userId: string } };
          }) => {
            const row =
              where.session.userId === USER_ID
                ? world.sessionTasks.find((st) => st.taskId === where.taskId)
                : undefined;

            return Promise.resolve(
              row === undefined ? null : { taskId: row.taskId },
            );
          },
        );
        db.txSessionSegmentFindFirst.mockImplementation(
          ({
            where,
          }: {
            where: { taskId: string; session: { userId: string } };
          }) => {
            const row =
              where.session.userId === USER_ID
                ? world.segments.find((seg) => seg.taskId === where.taskId)
                : undefined;

            return Promise.resolve(row === undefined ? null : { id: row.id });
          },
        );
        db.txDeleteMany.mockImplementation(
          ({ where }: { where: { id: string; userId: string } }) => {
            const before = world.tasks.length;
            if (where.userId === USER_ID) {
              world.tasks = world.tasks.filter((row) => row.id !== where.id);
              // `onDelete: Cascade` on both relations.
              world.sessionTasks = world.sessionTasks.filter(
                (st) => st.taskId !== where.id,
              );
              world.segments = world.segments.filter(
                (seg) => seg.taskId !== where.id,
              );
            }

            return Promise.resolve({ count: before - world.tasks.length });
          },
        );
        db.txUpdateMany.mockImplementation(
          ({
            where,
            data,
          }: {
            where: { id: string; userId: string };
            data: Partial<TaskRow>;
          }) => {
            const row =
              where.userId === USER_ID
                ? world.tasks.find((candidate) => candidate.id === where.id)
                : undefined;
            if (row === undefined) {
              return Promise.resolve({ count: 0 });
            }
            Object.assign(row, data);

            return Promise.resolve({ count: 1 });
          },
        );
        db.txFindFirst.mockImplementation(
          ({ where }: { where: { id: string; userId: string } }) => {
            const row =
              where.userId === USER_ID
                ? world.tasks.find((candidate) => candidate.id === where.id)
                : undefined;

            return Promise.resolve(row === undefined ? null : { ...row });
          },
        );
      }

      /** A deep copy of the two session tables, to compare before and after. */
      function sessionTables(): Pick<World, "sessionTasks" | "segments"> {
        return structuredClone({
          sessionTasks: world.sessionTasks,
          segments: world.segments,
        });
      }

      function unexpected(name: string) {
        return (): never => {
          throw new Error(`endSession issued an unexpected ${name}`);
        };
      }

      /**
       * A session-service client over the same `world`, implementing the
       * statements an end issues and honouring the gates their `where`s carry.
       * The even split's two statements are left unexpected on purpose: none of
       * these sessions may be split.
       */
      function sessionClient(): {
        $transaction: <T>(
          run: (tx: SessionTransactionClient) => Promise<T>,
        ) => Promise<T>;
      } {
        const tx: SessionTransactionClient = {
          session: {
            findFirst: ({ where }) =>
              Promise.resolve(
                where.userId === USER_ID &&
                  "id" in where &&
                  where.id === world.session.id
                  ? { ...world.session }
                  : null,
              ),
            create: unexpected("session.create"),
            updateMany: ({ where, data }) => {
              if (
                where.userId !== USER_ID ||
                where.id !== world.session.id ||
                world.session.endedAt !== null
              ) {
                return Promise.resolve({ count: 0 });
              }
              Object.assign(world.session, data);

              return Promise.resolve({ count: 1 });
            },
          },
          sessionTask: {
            findFirst: unexpected("sessionTask.findFirst"),
            findMany: ({ where }) =>
              Promise.resolve(
                "sessionId" in where &&
                  typeof where.sessionId === "string" &&
                  where.session.userId === USER_ID
                  ? world.sessionTasks
                      .filter((st) => st.sessionId === where.sessionId)
                      .flatMap((st) => {
                        const task = world.tasks.find(
                          (row) => row.id === st.taskId,
                        );

                        return task === undefined
                          ? []
                          : [
                              {
                                taskId: st.taskId,
                                outcome: st.outcome,
                                note: st.note,
                                task: {
                                  id: task.id,
                                  title: task.title,
                                  project: task.project,
                                  estimateMin: task.estimateMin,
                                  priority: task.priority,
                                },
                              },
                            ];
                      })
                  : [],
              ),
            createMany: unexpected("sessionTask.createMany"),
            updateMany: ({ where, data }) => {
              const row =
                where.session.userId === USER_ID
                  ? world.sessionTasks.find(
                      (st) =>
                        st.sessionId === where.sessionId &&
                        st.taskId === where.taskId,
                    )
                  : undefined;
              if (row === undefined) {
                return Promise.resolve({ count: 0 });
              }
              row.outcome = data.outcome;
              row.note = data.note;

              return Promise.resolve({ count: 1 });
            },
          },
          sessionSegment: {
            findFirst: ({ where }) =>
              Promise.resolve(
                where.session.userId === USER_ID
                  ? (world.segments.find((seg) => seg.endedAt === null) ?? null)
                  : null,
              ),
            findMany: ({ where }) =>
              Promise.resolve(
                where.session.userId === USER_ID
                  ? world.segments.map((seg) => ({ ...seg }))
                  : [],
              ),
            create: unexpected("sessionSegment.create"),
            createMany: unexpected("sessionSegment.createMany"),
            updateMany: ({ where, data }) => {
              const open =
                where.session.userId === USER_ID
                  ? world.segments.filter((seg) => seg.endedAt === null)
                  : [];
              for (const seg of open) {
                seg.endedAt = data.endedAt;
              }

              return Promise.resolve({ count: open.length });
            },
            deleteMany: unexpected("sessionSegment.deleteMany"),
          },
          task: {
            findMany: unexpected("task.findMany"),
            updateMany: ({ where, data }) => {
              const matched =
                where.userId === USER_ID
                  ? world.tasks.filter(
                      (row) =>
                        where.id.in.includes(row.id) &&
                        where.status.in.includes(row.status),
                    )
                  : [];
              for (const row of matched) {
                row.status = data.status;
              }

              return Promise.resolve({ count: matched.length });
            },
          },
        };

        return { $transaction: (run) => run(tx) };
      }

      it("F1: deleting a running session's only task converts it, and the session still ends", async () => {
        const { app, cookie } = await signedInApp();
        armWorld({
          tasks: [taskRow()],
          session: {
            id: SESSION_ID,
            plannedMin: 50,
            startedAt: STARTED_AT,
            endedAt: null,
          },
          sessionTasks: [
            {
              sessionId: SESSION_ID,
              taskId: TASK_ID,
              outcome: null,
              note: null,
            },
          ],
          segments: [segmentRow("segment-1", TASK_ID, STARTED_AT, null)],
        });

        const response = await request(app)
          .delete(`/api/tasks/${TASK_ID}`)
          .set("Cookie", cookie);

        expect(response.status).toBe(200);
        expect(response.body.task.status).toBe("DROPPED");
        expect(db.txDeleteMany).not.toHaveBeenCalled();
        // The session's task set is intact — emptied, every end body would be
        // refused (`min(1)` against set equality) and no session could start.
        expect(world.sessionTasks).toHaveLength(1);

        vi.useFakeTimers({ toFake: ["Date"] });
        try {
          vi.setSystemTime(END_AT);
          const ended = await endSession(
            USER_ID,
            SESSION_ID,
            { tasks: [{ taskId: TASK_ID, outcome: "DONE", note: "Wrapped" }] },
            sessionClient(),
          );

          expect(ended.endedAt).toBe(END_AT.toISOString());
          expect(ended.tasks).toHaveLength(1);
          expect(ended.tasks[0]).toMatchObject({
            taskId: TASK_ID,
            outcome: "DONE",
            note: "Wrapped",
          });
          expect(ended.segments).toEqual([
            {
              id: "segment-1",
              taskId: TASK_ID,
              startedAt: STARTED_AT.toISOString(),
              endedAt: END_AT.toISOString(),
            },
          ]);
        } finally {
          vi.useRealTimers();
        }

        // And the end did not un-drop it: the outcome lives on the session's
        // own row, the task stays closed.
        expect(world.tasks[0]?.status).toBe("DROPPED");
      });

      it("F2: a delete after a switch leaves the segment chain alone, so the end cannot split it", async () => {
        const { app, cookie } = await signedInApp();
        armWorld({
          tasks: [
            taskRow(),
            taskRow({ id: TASK_B_ID, title: "Dice shallots" }),
          ],
          session: {
            id: SESSION_ID,
            plannedMin: 50,
            startedAt: STARTED_AT,
            endedAt: null,
          },
          sessionTasks: [
            {
              sessionId: SESSION_ID,
              taskId: TASK_ID,
              outcome: null,
              note: null,
            },
            {
              sessionId: SESSION_ID,
              taskId: TASK_B_ID,
              outcome: null,
              note: null,
            },
          ],
          // Worked on the first task, then switched to the second.
          segments: [
            segmentRow("segment-1", TASK_ID, STARTED_AT, SWITCHED_AT),
            segmentRow("segment-2", TASK_B_ID, SWITCHED_AT, null),
          ],
        });
        const before = sessionTables();

        const response = await request(app)
          .delete(`/api/tasks/${TASK_ID}`)
          .set("Cookie", cookie);

        expect(response.status).toBe(200);
        expect(response.body.task.status).toBe("DROPPED");
        // The only statements that reached a session table were the two
        // probes' reads — the tasks double has no write on either — and no
        // task delete ran to cascade into them.
        expect(db.txDeleteMany).not.toHaveBeenCalled();
        expect(sessionTables()).toEqual(before);

        // With both segments still there, the end closes the open one and
        // keeps the measured one. Had the first been cascaded away, the lone
        // remaining segment would have been replaced by an even split — which
        // this client refuses to run.
        vi.useFakeTimers({ toFake: ["Date"] });
        try {
          vi.setSystemTime(END_AT);
          const ended = await endSession(
            USER_ID,
            SESSION_ID,
            {
              tasks: [
                { taskId: TASK_ID, outcome: "PARTIAL" },
                { taskId: TASK_B_ID, outcome: "DONE" },
              ],
            },
            sessionClient(),
          );

          expect(ended.segments).toEqual([
            {
              id: "segment-1",
              taskId: TASK_ID,
              startedAt: STARTED_AT.toISOString(),
              endedAt: SWITCHED_AT.toISOString(),
            },
            {
              id: "segment-2",
              taskId: TASK_B_ID,
              startedAt: SWITCHED_AT.toISOString(),
              endedAt: END_AT.toISOString(),
            },
          ]);
        } finally {
          vi.useRealTimers();
        }

        // `PARTIAL` did not move the dropped task to `IN_PROGRESS`; the open
        // one took its outcome as usual.
        expect(world.tasks.map((row) => row.status)).toEqual([
          "DROPPED",
          "DONE",
        ]);
      });

      it("F3: a task with history from an ended session converts, and that history is untouched", async () => {
        const { app, cookie } = await signedInApp();
        armWorld({
          tasks: [taskRow({ status: "DONE" })],
          session: {
            id: SESSION_ID,
            plannedMin: 50,
            startedAt: STARTED_AT,
            endedAt: ENDED_AT,
          },
          sessionTasks: [
            {
              sessionId: SESSION_ID,
              taskId: TASK_ID,
              outcome: "DONE",
              note: "Knives sharpened",
            },
          ],
          segments: [segmentRow("segment-1", TASK_ID, STARTED_AT, ENDED_AT)],
        });
        const before = sessionTables();

        const response = await request(app)
          .delete(`/api/tasks/${TASK_ID}`)
          .set("Cookie", cookie);

        expect(response.status).toBe(200);
        expect(response.body).toEqual({ task: taskDto({ status: "DROPPED" }) });
        expect(db.txDeleteMany).not.toHaveBeenCalled();
        // The rows a past day's summary reads its time and outcomes from are
        // exactly as they were.
        expect(sessionTables()).toEqual(before);
        expect(world.tasks).toHaveLength(1);
      });
    });
  });

  describe("cross-user isolation", () => {
    /** Two users' rows; the double answers only what a `where` actually matches. */
    const TABLE: { row: TaskRow; userId: string }[] = [
      { row: taskRow(), userId: USER_ID },
      {
        row: taskRow({ id: OTHER_TASK_ID, title: "Someone else's task" }),
        userId: OTHER_USER_ID,
      },
    ];

    interface ScopedWhere {
      where: { id?: string; userId: string };
    }

    function matches({ where }: ScopedWhere): typeof TABLE {
      return TABLE.filter(
        (entry) =>
          entry.userId === where.userId &&
          (where.id === undefined || entry.row.id === where.id),
      );
    }

    beforeEach(() => {
      db.findMany.mockImplementation((args: ScopedWhere) =>
        Promise.resolve(matches(args).map((entry) => entry.row)),
      );
      db.txUpdateMany.mockImplementation((args: ScopedWhere) =>
        Promise.resolve({ count: matches(args).length }),
      );
      // The delete's lock is where the pair is matched now: a row comes back
      // only for the user it belongs to.
      db.txQueryRaw.mockImplementation(
        (_strings: TemplateStringsArray, id: string, userId: string) =>
          Promise.resolve(
            matches({ where: { id, userId } }).map((entry) => ({
              id: entry.row.id,
            })),
          ),
      );
      db.txDeleteMany.mockImplementation((args: ScopedWhere) =>
        Promise.resolve({ count: matches(args).length }),
      );
    });

    it("never lists another user's rows", async () => {
      const { app, cookie } = await signedInApp();

      const response = await request(app)
        .get("/api/tasks")
        .set("Cookie", cookie);

      expect(response.status).toBe(200);
      expect(response.body).toEqual([taskDto()]);
      expect(
        lastArg<{ where: { userId: string } }>(db.findMany).where.userId,
      ).toBe(USER_ID);
    });

    it("refuses a PATCH of another user's task id as a 404", async () => {
      const { app, cookie } = await signedInApp();

      const response = await request(app)
        .patch(`/api/tasks/${OTHER_TASK_ID}`)
        .set("Cookie", cookie)
        .send({ title: "Mine now" });

      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: "Not Found" });
      // The session's user id is the one in the `where` — the id in the path
      // cannot widen the scope, and no row was read back.
      expect(db.txUpdateMany).toHaveBeenCalledWith({
        where: { id: OTHER_TASK_ID, userId: USER_ID },
        data: { title: "Mine now" },
      });
      expect(db.txFindFirst).not.toHaveBeenCalled();
    });

    it("refuses a DELETE of another user's task id as a 404", async () => {
      const { app, cookie } = await signedInApp();

      const response = await request(app)
        .delete(`/api/tasks/${OTHER_TASK_ID}`)
        .set("Cookie", cookie);

      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: "Not Found" });
      // The session's user id is the one bound into the lock — the id in the
      // path cannot widen the scope — and the refusal stops there: no history
      // read, no write, so the body is the missing-id one exactly.
      expect(db.txQueryRaw.mock.calls.at(-1)?.slice(1)).toEqual([
        OTHER_TASK_ID,
        USER_ID,
      ]);
      expect(txCalls.map((call) => call.method)).toEqual(["$queryRaw"]);
      expect(db.txDeleteMany).not.toHaveBeenCalled();
      expect(db.txUpdateMany).not.toHaveBeenCalled();
    });
  });

  describe("the :id parameter", () => {
    // Charset and length only — enough that a traversal- or injection-shaped
    // id never reaches the database.
    const GARBAGE_IDS: { label: string; id: string }[] = [
      { label: "a path traversal", id: "..%2F..%2Fetc%2Fpasswd" },
      { label: "a quoted fragment", id: "x'%20OR%20'1'%3D'1" },
      { label: "an over-long value", id: "a".repeat(65) },
    ];

    for (const { label, id } of GARBAGE_IDS) {
      it(`refuses a PATCH with ${label} before any query`, async () => {
        const { app, cookie } = await signedInApp();

        const response = await request(app)
          .patch(`/api/tasks/${id}`)
          .set("Cookie", cookie)
          .send({ title: "Renamed" });

        expect(response.status).toBe(400);
        expect(response.body.error).toBe("Validation failed");
        expect(response.body.fields).toHaveProperty("id");
        expectNoTaskQuery();
      });

      it(`refuses a DELETE with ${label} before any query`, async () => {
        const { app, cookie } = await signedInApp();

        const response = await request(app)
          .delete(`/api/tasks/${id}`)
          .set("Cookie", cookie);

        expect(response.status).toBe(400);
        expect(response.body.error).toBe("Validation failed");
        expect(response.body.fields).toHaveProperty("id");
        expectNoTaskQuery();
      });
    }

    it("validates the id ahead of the body", async () => {
      const { app, cookie } = await signedInApp();

      const response = await request(app)
        .patch("/api/tasks/not a cuid")
        .set("Cookie", cookie)
        .send({ status: "NONSENSE" });

      // Both are invalid; only the id is reported, which is what proves the
      // param validator ran first and short-circuited.
      expect(response.status).toBe(400);
      expect(Object.keys(response.body.fields)).toEqual(["id"]);
      expectNoTaskQuery();
    });
  });

  describe("the day rollover above the router", () => {
    it("claims the day for the session's user before the list query", async () => {
      const { app, cookie } = await signedInApp();

      await request(app).get("/api/tasks").expect(401);
      // Unauthenticated: the rollover sits below the gate, so a refused
      // request costs no claim.
      expect(db.userUpdateMany).not.toHaveBeenCalled();

      await request(app).get("/api/tasks").set("Cookie", cookie).expect(200);

      expect(db.userUpdateMany).toHaveBeenCalledTimes(1);
      const claim = lastArg<{
        where: { id: string };
        data: { lastRolloverOn: Date };
      }>(db.userUpdateMany);
      // Keyed by the session's user, and advancing the date to a real day —
      // `services/rollover.test.ts` pins the statement down in full.
      expect(claim.where.id).toBe(USER_ID);
      expect(claim.data.lastRolloverOn).toBeInstanceOf(Date);

      // Ordering is what the mount position buys: a handler that reads
      // `deferCount` must see the post-rollover value, not yesterday's.
      const claimedAt = db.userUpdateMany.mock.invocationCallOrder[0] ?? 0;
      const listedAt = db.findMany.mock.invocationCallOrder[0] ?? 0;
      expect(claimedAt).toBeLessThan(listedAt);
    });

    it("still serves the list when the rollover fails", async () => {
      const { app, cookie } = await signedInApp();
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      // The rollover transaction is the only one a GET opens, so failing it
      // fails exactly the rollover.
      db.transaction.mockRejectedValueOnce(new Error("rollover tx failed"));
      db.findMany.mockResolvedValue([taskRow()]);

      const response = await request(app)
        .get("/api/tasks")
        .set("Cookie", cookie);

      // Bookkeeping never costs the caller their response: the list is served
      // with whatever `deferCount`s the table still holds.
      expect(response.status).toBe(200);
      expect(response.body).toEqual([taskDto()]);
      expect(errorSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe("the auth gate", () => {
    it("scopes the query to the signed-in session's user", async () => {
      const { app, cookie } = await signedInApp();

      const response = await request(app)
        .get("/api/tasks")
        .set("Cookie", cookie);

      expect(response.status).toBe(200);
      // End to end through the real stack: the session was deserialized, the
      // gate attached its user id, and that id is the one in the statement.
      expect(db.findUnique).toHaveBeenCalled();
      expect(db.findMany).toHaveBeenCalledTimes(1);
      expect(
        lastArg<{ where: { userId: string } }>(db.findMany).where.userId,
      ).toBe(USER_ID);
    });

    it("refuses an unauthenticated list before any service code runs", async () => {
      const response = await request(buildApp()).get("/api/tasks");

      expect(response.status).toBe(401);
      expect(response.headers["content-type"]).toMatch(/application\/json/);
      expect(response.body).toEqual({ error: "Unauthorized" });
      // The gate is above the router, so a refusal costs no query at all.
      expect(db.findUnique).not.toHaveBeenCalled();
      expectNoTaskQuery();
    });

    it("refuses an unauthenticated write before any service code runs", async () => {
      const app = buildApp();

      const created = await request(app)
        .post("/api/tasks")
        .send({ title: "Prep the mise en place" });
      expect(created.status).toBe(401);
      expect(created.body).toEqual({ error: "Unauthorized" });

      const bulk = await request(app)
        .post("/api/tasks/bulk")
        .send({ tasks: [{ title: "Prep the mise en place" }] });
      expect(bulk.status).toBe(401);
      expect(bulk.body).toEqual({ error: "Unauthorized" });

      const patched = await request(app)
        .patch(`/api/tasks/${TASK_ID}`)
        .send({ status: "DONE" });
      expect(patched.status).toBe(401);

      const deleted = await request(app).delete(`/api/tasks/${TASK_ID}`);
      expect(deleted.status).toBe(401);

      expectNoTaskQuery();
    });
  });
});
