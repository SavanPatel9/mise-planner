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
  sessionTaskUpdateMany: vi.fn(),
  sessionSegmentFindFirst: vi.fn(),
  sessionSegmentFindMany: vi.fn(),
  sessionSegmentCreate: vi.fn(),
  sessionSegmentCreateMany: vi.fn(),
  sessionSegmentUpdateMany: vi.fn(),
  sessionSegmentDeleteMany: vi.fn(),
  taskFindMany: vi.fn(),
  taskUpdateMany: vi.fn(),

  txSessionFindFirst: vi.fn(),
  txSessionCreate: vi.fn(),
  txSessionUpdateMany: vi.fn(),
  txSessionTaskFindFirst: vi.fn(),
  txSessionTaskFindMany: vi.fn(),
  txSessionTaskCreateMany: vi.fn(),
  txSessionTaskUpdateMany: vi.fn(),
  txSessionSegmentFindFirst: vi.fn(),
  txSessionSegmentFindMany: vi.fn(),
  txSessionSegmentCreate: vi.fn(),
  txSessionSegmentCreateMany: vi.fn(),
  txSessionSegmentUpdateMany: vi.fn(),
  txSessionSegmentDeleteMany: vi.fn(),
  txTaskFindMany: vi.fn(),
  txTaskUpdateMany: vi.fn(),
}));

vi.mock("@mise/db", () => ({
  prisma: {
    user: { findUnique: db.findUnique, updateMany: db.userUpdateMany },
    task: { findMany: db.taskFindMany, updateMany: db.taskUpdateMany },
    session: {
      findFirst: db.sessionFindFirst,
      create: db.sessionCreate,
      updateMany: db.sessionUpdateMany,
    },
    sessionTask: {
      findFirst: db.sessionTaskFindFirst,
      findMany: db.sessionTaskFindMany,
      createMany: db.sessionTaskCreateMany,
      updateMany: db.sessionTaskUpdateMany,
    },
    sessionSegment: {
      findFirst: db.sessionSegmentFindFirst,
      findMany: db.sessionSegmentFindMany,
      create: db.sessionSegmentCreate,
      createMany: db.sessionSegmentCreateMany,
      updateMany: db.sessionSegmentUpdateMany,
      deleteMany: db.sessionSegmentDeleteMany,
    },
    $transaction: db.transaction,
  },
}));

import type {
  ActiveSessionDto,
  AutoClosedSessionDto,
  EndedSessionDto,
  EndSessionInput,
  SessionSegmentDto,
  SessionTaskDto,
  TaskOutcome,
  TaskPriority,
  TaskStatus,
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
/**
 * The ids the segment store hands out to the rows an even split writes, in the
 * order they are written. Ascending, so the `id` tiebreak of `SEGMENT_ORDER_BY`
 * agrees with the order they were created in — which is the only thing that
 * orders a split whose shares are shorter than a millisecond.
 */
const SPLIT_SEGMENT_IDS = [
  "segment-cuid-m4t4-split-1",
  "segment-cuid-m4t4-split-2",
  "segment-cuid-m4t4-split-3",
];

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

/**
 * The instant the end tests stamp — fifty minutes and *one millisecond* after
 * the session started. The odd millisecond is the point: 3_000_001 ms divides
 * evenly by neither two nor three, so an even split has a rounding remainder
 * that has to land somewhere, and a test can say where.
 */
const END_ISO = "2026-11-16T14:50:00.001Z";
const END_AT = new Date(END_ISO);
const END_ELAPSED_MS = END_AT.getTime() - STARTED_AT.getTime();

/**
 * An instant *after* the one an end stamps, for the open segment a switch whose
 * clock ran ahead leaves behind: closing it at `END_AT` would give it a
 * negative length, so the end refuses to touch it.
 */
const AHEAD_OF_END_AT = new Date("2026-11-16T15:10:00.000Z");

/** A clock that has stepped back behind the session's own start. */
const BEFORE_STARTED_AT = new Date("2026-11-16T13:50:00.000Z");

/** The notes the end tests send; the second arrives padded, to be trimmed. */
const NOTE_A = "Only got through the paring knives";
const UNTRIMMED_NOTE_B = "  Shallots done, chives to go  ";
const TRIMMED_NOTE_B = "Shallots done, chives to go";

/**
 * Two already-ended sessions of this user's, for the "where I left off" lookup
 * the resume read makes: `LATER_SESSION_ID` ended a day after the other, so its
 * note is the one a task worked in both must come back with.
 */
const EARLIER_SESSION_ID = "session-cuid-m4t5-earlier";
const LATER_SESSION_ID = "session-cuid-m4t5-later";
const EARLIER_ENDED_AT = new Date("2026-11-14T10:00:00.000Z");
const LATER_ENDED_AT = new Date("2026-11-15T10:00:00.000Z");

/** The notes those two sessions left behind, and one of another user's. */
const EARLIER_NOTE = "Left off at the ten-inch chef's knife";
const LATER_NOTE = "Chef's knife done, boning knife next";
const EARLIER_NOTE_B = "Shallot skins everywhere";
const FOREIGN_NOTE = "Another user's private note";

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

/**
 * A `Task` row as the session service selects it. `status` rides the start
 * read only (the open-task gate) and never reaches the wire; the joined
 * read-backs select the other five columns, with no status.
 */
interface TaskRow {
  id: string;
  title: string;
  project: string | null;
  estimateMin: number | null;
  priority: TaskPriority;
  status: TaskStatus;
}

// `TASK_B` carries nulls in both nullable columns, so the mapper's handling of
// an absent project and estimate is exercised by the happy path itself — and
// its status is `IN_PROGRESS` where the others are `TODO`, so the happy path
// also proves both open statuses start a session.
const TASK_ROWS: TaskRow[] = [
  {
    id: TASK_A,
    title: "Sharpen the knives",
    project: "mise",
    estimateMin: 30,
    priority: 2,
    status: "TODO",
  },
  {
    id: TASK_B,
    title: "Dice the shallots",
    project: null,
    estimateMin: null,
    priority: 1,
    status: "IN_PROGRESS",
  },
  {
    id: TASK_C,
    title: "Write the prep list",
    project: "mise",
    estimateMin: 15,
    priority: 3,
    status: "TODO",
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
 * `outcome` and `note` are null for the life of a running session, and
 * `lastNote` is null in every response but the resume read's — it is the only
 * one that looks a prior session's note up (see `resumedSessionTaskDto`).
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

/**
 * The same task once its session has ended: the running shape with the outcome
 * and the note the end recorded on it.
 */
function recordedSessionTaskDto(
  id: string,
  outcome: TaskOutcome,
  note: string | null = null,
): SessionTaskDto {
  return { ...sessionTaskDto(id), outcome, note };
}

/**
 * The same task as the resume read reports it: still running — so `outcome` and
 * `note` are null — with the note a *prior* ended session left on it.
 */
function resumedSessionTaskDto(
  id: string,
  lastNote: string | null,
): SessionTaskDto {
  return { ...sessionTaskDto(id), lastNote };
}

/** Which statement ran on which transaction client, with its arguments. */
type TxMethod =
  | "task.findMany"
  | "task.updateMany"
  | "session.findFirst"
  | "session.create"
  | "session.updateMany"
  | "sessionTask.findFirst"
  | "sessionTask.findMany"
  | "sessionTask.createMany"
  | "sessionTask.updateMany"
  | "sessionSegment.findFirst"
  | "sessionSegment.findMany"
  | "sessionSegment.create"
  | "sessionSegment.createMany"
  | "sessionSegment.updateMany"
  | "sessionSegment.deleteMany";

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

/** The transaction client both callers see: the service's fifteen statements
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
    txCalls.push({ method, tx, args });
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
      updateMany: (args) => {
        record("sessionTask.updateMany", args);
        return db.txSessionTaskUpdateMany(args) as Promise<{ count: number }>;
      },
    },
    sessionSegment: {
      findFirst: (args) => {
        record("sessionSegment.findFirst", args);
        return db.txSessionSegmentFindFirst(args) as Promise<SegmentRow | null>;
      },
      findMany: (args) => {
        record("sessionSegment.findMany", args);
        return db.txSessionSegmentFindMany(args) as Promise<SegmentRow[]>;
      },
      create: (args) => {
        record("sessionSegment.create", args);
        return db.txSessionSegmentCreate(args) as Promise<SegmentRow>;
      },
      createMany: (args) => {
        record("sessionSegment.createMany", args);
        return db.txSessionSegmentCreateMany(args) as Promise<{
          count: number;
        }>;
      },
      updateMany: (args) => {
        record("sessionSegment.updateMany", args);
        return db.txSessionSegmentUpdateMany(args) as Promise<{
          count: number;
        }>;
      },
      deleteMany: (args) => {
        record("sessionSegment.deleteMany", args);
        return db.txSessionSegmentDeleteMany(args) as Promise<{
          count: number;
        }>;
      },
    },
    task: {
      findMany: (args) => {
        record("task.findMany", args);
        return db.txTaskFindMany(args) as Promise<TaskRow[]>;
      },
      updateMany: (args) => {
        record("task.updateMany", args);
        return db.txTaskUpdateMany(args) as Promise<{ count: number }>;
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
    db.taskUpdateMany,
    db.sessionFindFirst,
    db.sessionCreate,
    db.sessionUpdateMany,
    db.sessionTaskFindFirst,
    db.sessionTaskFindMany,
    db.sessionTaskCreateMany,
    db.sessionTaskUpdateMany,
    db.sessionSegmentFindFirst,
    db.sessionSegmentFindMany,
    db.sessionSegmentCreate,
    db.sessionSegmentCreateMany,
    db.sessionSegmentUpdateMany,
    db.sessionSegmentDeleteMany,
    db.txTaskFindMany,
    db.txTaskUpdateMany,
    db.txSessionFindFirst,
    db.txSessionCreate,
    db.txSessionUpdateMany,
    db.txSessionTaskFindFirst,
    db.txSessionTaskFindMany,
    db.txSessionTaskCreateMany,
    db.txSessionTaskUpdateMany,
    db.txSessionSegmentFindFirst,
    db.txSessionSegmentFindMany,
    db.txSessionSegmentCreate,
    db.txSessionSegmentCreateMany,
    db.txSessionSegmentUpdateMany,
    db.txSessionSegmentDeleteMany,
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
    db.sessionTaskUpdateMany,
    db.sessionSegmentCreate,
    db.sessionSegmentCreateMany,
    db.sessionSegmentUpdateMany,
    db.sessionSegmentDeleteMany,
    db.taskUpdateMany,
    db.txSessionCreate,
    db.txSessionUpdateMany,
    db.txSessionTaskCreateMany,
    db.txSessionTaskUpdateMany,
    db.txSessionSegmentCreate,
    db.txSessionSegmentCreateMany,
    db.txSessionSegmentUpdateMany,
    db.txSessionSegmentDeleteMany,
    db.txTaskUpdateMany,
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
    db.taskUpdateMany,
    db.sessionFindFirst,
    db.sessionCreate,
    db.sessionUpdateMany,
    db.sessionTaskFindFirst,
    db.sessionTaskFindMany,
    db.sessionTaskCreateMany,
    db.sessionTaskUpdateMany,
    db.sessionSegmentFindFirst,
    db.sessionSegmentFindMany,
    db.sessionSegmentCreate,
    db.sessionSegmentCreateMany,
    db.sessionSegmentUpdateMany,
    db.sessionSegmentDeleteMany,
  ]) {
    expect(spy).not.toHaveBeenCalled();
  }
}

/**
 * Whether a `sessionTask.findMany` is the resume read's prior-note lookup
 * rather than a session's own task read. Both go through the one mocked method,
 * and this is the only thing that tells them apart: the prior-note read names
 * the set of task ids it is looking notes up for, while the session's own read
 * names a single `sessionId` and no task at all.
 */
function isPriorNoteWhere(where: Record<string, unknown> | undefined): boolean {
  return (where?.taskId as { in?: unknown } | undefined)?.in !== undefined;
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
  // `endedAt` rides on the relation of exactly one statement — the prior-note
  // lookup, which reads only sessions that are over.
  const relation = where?.session as
    { userId?: unknown; endedAt?: unknown } | undefined;

  switch (call.method) {
    case "task.findMany":
    case "session.findFirst":
    case "session.updateMany":
      expect(where?.userId, call.method).toBe(USER_ID);
      break;
    // The end's status write is the one statement here that touches a `Task`
    // row, and the ids it names came out of a session — so `userId` rides in
    // the `where` beside them rather than being trusted from the path.
    case "task.updateMany":
      expect(where?.userId, call.method).toBe(USER_ID);
      expect((where?.id as { in?: unknown }).in, call.method).toEqual(
        expect.any(Array),
      );
      break;
    case "session.create":
      expect((data as { userId?: unknown }).userId, call.method).toBe(USER_ID);
      break;
    // The switch's membership probe and its close are scoped the same way, and
    // the close is a *write* reached through the relation — which is the whole
    // reason it is an `updateMany` and not an `update` on a segment id. The
    // end's three child writes (the outcome, the close, the split's delete) are
    // reached the same way and for the same reason.
    // The resume read's prior-note lookup is the one statement in the module
    // scoped *away* from a session id rather than to one: it reads this user's
    // *other* sessions, so `sessionId` is a `not` and the relation is its only
    // tie to the user — which is what keeps another user's notes out, since the
    // task ids in the `in` came from a session and the rows matched against
    // them did not.
    case "sessionTask.findMany":
      expect(relation?.userId, call.method).toBe(USER_ID);
      if (isPriorNoteWhere(where)) {
        expect((where?.sessionId as { not?: unknown }).not, call.method).toBe(
          sessionId,
        );
        expect(relation?.endedAt, call.method).toEqual({ not: null });
      } else {
        expect(where?.sessionId, call.method).toBe(sessionId);
      }
      break;
    case "sessionTask.findFirst":
    case "sessionTask.updateMany":
    case "sessionSegment.findFirst":
    case "sessionSegment.findMany":
    case "sessionSegment.updateMany":
    case "sessionSegment.deleteMany":
      expect(relation?.userId, call.method).toBe(USER_ID);
      expect(where?.sessionId, call.method).toBe(sessionId);
      break;
    // Neither `createMany` has a `where` to scope: the rows themselves name the
    // session they belong to, which is the session the caller was already
    // allowed to read.
    case "sessionTask.createMany":
    case "sessionSegment.createMany":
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

/*
 * The three stores below are what the end tests are armed with, and they are
 * stateful on purpose — the same reason `armSegments` in the switch block is.
 * An end reads back everything it reports *after* writing it, so a store that
 * answers from rows the service actually wrote is the difference between
 * asserting the response and asserting the arming: a service that stamped the
 * wrong instant, wrote the wrong outcome or dropped the wrong segment shows up
 * in the body here, not just in a spy's arguments.
 *
 * Each double honours the gates its `where` carries — the user behind the
 * session, and `endedAt: null` on the row being stamped, closed or dropped — so
 * a statement that lost one answers differently rather than only failing the
 * scoping assertions.
 */

/**
 * The session row an end stamps. `session.updateMany` writes through the gate
 * it carries, so a second end of the same session is refused by the store the
 * way Postgres would refuse it, and the read-back sees the `endedAt` the first
 * one wrote.
 */
function armStoredSession(initial: SessionRow = sessionRow()): SessionRow {
  const stored: SessionRow = { ...initial };

  db.txSessionFindFirst.mockImplementation(
    ({ where }: { where: { id?: string; userId: string; endedAt?: null } }) => {
      if (where.userId !== USER_ID) {
        return Promise.resolve(null);
      }
      if (where.id !== undefined && where.id !== stored.id) {
        return Promise.resolve(null);
      }
      if (where.endedAt === null && stored.endedAt !== null) {
        return Promise.resolve(null);
      }

      return Promise.resolve({ ...stored });
    },
  );
  db.txSessionUpdateMany.mockImplementation(
    ({
      where,
      data,
    }: {
      where: { id: string; userId: string; endedAt: null };
      data: { endedAt?: Date; plannedMin?: number };
    }) => {
      if (
        where.userId !== USER_ID ||
        where.id !== stored.id ||
        stored.endedAt !== null
      ) {
        return Promise.resolve({ count: 0 });
      }

      Object.assign(stored, data);

      return Promise.resolve({ count: 1 });
    },
  );

  return stored;
}

/**
 * The session's `SessionTask` rows: read in `SESSION_TASK_ORDER_BY` order (the
 * ids are handed in in that order) and updated one at a time by the end. The
 * outcome and note the response carries are therefore the ones the service
 * wrote, not values the arming spelled out.
 */
function armStoredSessionTasks(ids: string[]): SessionTaskRow[] {
  const stored = ids.map(sessionTaskRow);

  db.txSessionTaskFindMany.mockImplementation(
    ({
      where,
    }: {
      where: { sessionId: string; session: { userId: string } };
    }) =>
      where.session.userId === USER_ID && where.sessionId === SESSION_ID
        ? Promise.resolve(stored.map((row) => ({ ...row })))
        : Promise.resolve([]),
  );
  db.txSessionTaskUpdateMany.mockImplementation(
    ({
      where,
      data,
    }: {
      where: { sessionId: string; taskId: string; session: { userId: string } };
      data: { outcome: TaskOutcome; note: string | null };
    }) => {
      const match =
        where.session.userId === USER_ID && where.sessionId === SESSION_ID
          ? stored.find((row) => row.taskId === where.taskId)
          : undefined;
      if (match === undefined) {
        return Promise.resolve({ count: 0 });
      }

      match.outcome = data.outcome;
      match.note = data.note;

      return Promise.resolve({ count: 1 });
    },
  );

  return stored;
}

/**
 * The session's segment chain, as the five statements an end issues against it
 * see and leave it. `findMany` sorts the way `SEGMENT_ORDER_BY` asks Postgres
 * to — `startedAt`, then `id` — so a split whose shares are shorter than a
 * millisecond still comes back in a defined order.
 *
 * `findFirst` is the end's closing invariant probe, and it answers from the
 * rows as the close (or the split) left them — which is the only way a test can
 * tell "every segment was closed" from "the close matched the row it named":
 * the probe is what refuses an ended session with a running clock, so a double
 * that answered from the arming instead of from the writes would make it
 * untestable.
 */
function armStoredSegments(initial: SegmentRow[]): SegmentRow[] {
  // Copied row by row, not just the array: the doubles below close and drop
  // these in place, and a shared row would carry one test's end into the next.
  const stored = initial.map((row) => ({ ...row }));
  const freshIds = [...SPLIT_SEGMENT_IDS];

  db.txSessionSegmentFindMany.mockImplementation(
    ({
      where,
    }: {
      where: { sessionId: string; session: { userId: string } };
    }) => {
      if (where.session.userId !== USER_ID || where.sessionId !== SESSION_ID) {
        return Promise.resolve([]);
      }

      return Promise.resolve(
        [...stored]
          .sort(
            (left, right) =>
              left.startedAt.getTime() - right.startedAt.getTime() ||
              left.id.localeCompare(right.id),
          )
          .map((row) => ({ ...row })),
      );
    },
  );
  // Both closes go through here, and the `where` is what tells them apart: the
  // end's close names no id and carries a `startedAt` ceiling, so it closes
  // *every* open segment that began at or before the instant it is closing at.
  // A segment that began after it is left open on purpose — the probe below is
  // what that becomes.
  db.txSessionSegmentUpdateMany.mockImplementation(
    ({
      where,
      data,
    }: {
      where: {
        id?: string;
        sessionId: string;
        endedAt: null;
        startedAt?: { lte: Date };
        session: { userId: string };
      };
      data: { endedAt: Date };
    }) => {
      if (where.session.userId !== USER_ID || where.sessionId !== SESSION_ID) {
        return Promise.resolve({ count: 0 });
      }

      const ceiling = where.startedAt?.lte;
      const matched = stored.filter(
        (row) =>
          row.endedAt === null &&
          (where.id === undefined || row.id === where.id) &&
          (ceiling === undefined ||
            row.startedAt.getTime() <= ceiling.getTime()),
      );
      for (const row of matched) {
        row.endedAt = data.endedAt;
      }

      return Promise.resolve({ count: matched.length });
    },
  );
  db.txSessionSegmentFindFirst.mockImplementation(
    ({
      where,
    }: {
      where: { sessionId: string; endedAt: null; session: { userId: string } };
    }) => {
      if (where.session.userId !== USER_ID || where.sessionId !== SESSION_ID) {
        return Promise.resolve(null);
      }

      const open = stored.find((row) => row.endedAt === null);

      return Promise.resolve(open === undefined ? null : { ...open });
    },
  );
  db.txSessionSegmentDeleteMany.mockImplementation(
    ({
      where,
    }: {
      where: {
        id: string;
        sessionId: string;
        endedAt: null;
        session: { userId: string };
      };
    }) => {
      const index =
        where.session.userId === USER_ID && where.sessionId === SESSION_ID
          ? stored.findIndex(
              (row) => row.id === where.id && row.endedAt === null,
            )
          : -1;
      if (index === -1) {
        return Promise.resolve({ count: 0 });
      }

      stored.splice(index, 1);

      return Promise.resolve({ count: 1 });
    },
  );
  db.txSessionSegmentCreateMany.mockImplementation(
    ({
      data,
    }: {
      data: {
        sessionId: string;
        taskId: string;
        startedAt: Date;
        endedAt: Date;
      }[];
    }) => {
      for (const row of data) {
        stored.push({
          id: freshIds.shift() ?? `segment-cuid-m4t4-split-${stored.length}`,
          taskId: row.taskId,
          startedAt: row.startedAt,
          endedAt: row.endedAt,
        });
      }

      return Promise.resolve({ count: data.length });
    },
  );

  return stored;
}

/**
 * A candidate "where I left off" note, with the facts about the session holding
 * it that the prior-note `where` gates on. None of them reach the row the read
 * returns — `SESSION_TASK_SELECT` has no `sessionId` and joins no session — so
 * the fixture keeps them beside the note and the double below applies them the
 * way Postgres would.
 */
interface PriorNoteFixture {
  taskId: string;
  note: string | null;
  sessionId: string;
  sessionUserId: string;
  sessionEndedAt: Date | null;
}

/** A note left on `taskId` by `EARLIER_SESSION_ID`, unless overridden. */
function priorNote(
  taskId: string,
  note: string | null,
  overrides: Partial<PriorNoteFixture> = {},
): PriorNoteFixture {
  return {
    taskId,
    note,
    sessionId: EARLIER_SESSION_ID,
    sessionUserId: USER_ID,
    sessionEndedAt: EARLIER_ENDED_AT,
    ...overrides,
  };
}

/** The `where` of the prior-note read, as the service spells it. */
interface PriorNotesWhere {
  taskId?: { in: string[] };
  note?: { not: null };
  sessionId?: { not: string };
  session: { userId: string; endedAt?: { not: null } };
}

/** The `where` of a session's own task read. */
interface SessionTasksWhere {
  sessionId: string;
  session: { userId: string };
}

/**
 * Arms the four statements a resume read issues, from one fixture: the open
 * session, the `SessionTask` rows it holds (in `SESSION_TASK_ORDER_BY` order,
 * which is the order the ids are handed in), its open segment, and the pool of
 * notes the "where I left off" lookup may draw from.
 *
 * Both `sessionTask.findMany` reads land on the one mocked method, told apart by
 * `isPriorNoteWhere` — so a service that issued the prior-note read with the
 * wrong `where`, or one per task, answers differently here rather than only
 * failing an argument assertion.
 *
 * The prior-note double honours every gate the `where` carries (a note being
 * present, the session being another one, ended, and this user's) and returns
 * what survives newest-ended-session first — `NULLS FIRST`, as Postgres orders
 * a `DESC` with no override. That is the order `PRIOR_NOTE_ORDER_BY` asks for,
 * so the service's first-seen-per-task reduce is fed the order it will really
 * see: a dropped gate puts the wrong row at the front instead of nowhere.
 */
function armActiveRead(options: {
  taskIds?: string[];
  priorNotes?: PriorNoteFixture[];
  openSegment?: SegmentRow | null;
}): void {
  const taskIds = options.taskIds ?? SESSION_TASK_IDS;
  const pool = options.priorNotes ?? [];
  const openSegment =
    options.openSegment === undefined
      ? { id: SEGMENT_ID, taskId: TASK_A, startedAt: STARTED_AT, endedAt: null }
      : options.openSegment;

  db.txSessionFindFirst.mockImplementation(
    ({ where }: { where: { userId: string; endedAt?: null } }) =>
      Promise.resolve(where.userId === USER_ID ? sessionRow() : null),
  );
  db.txSessionTaskFindMany.mockImplementation(
    ({ where }: { where: Record<string, unknown> }) => {
      if (!isPriorNoteWhere(where)) {
        const own = where as unknown as SessionTasksWhere;

        return Promise.resolve(
          own.session.userId === USER_ID && own.sessionId === SESSION_ID
            ? taskIds.map(sessionTaskRow)
            : [],
        );
      }

      const prior = where as unknown as PriorNotesWhere;
      const matched = pool.filter(
        (entry) =>
          (prior.taskId?.in ?? []).includes(entry.taskId) &&
          entry.sessionUserId === prior.session.userId &&
          (prior.note === undefined || entry.note !== null) &&
          (prior.sessionId?.not === undefined ||
            entry.sessionId !== prior.sessionId.not) &&
          (prior.session.endedAt === undefined ||
            entry.sessionEndedAt !== null),
      );

      return Promise.resolve(
        [...matched]
          .sort(
            (left, right) =>
              (right.sessionEndedAt?.getTime() ?? Number.POSITIVE_INFINITY) -
              (left.sessionEndedAt?.getTime() ?? Number.POSITIVE_INFINITY),
          )
          // The outcome is deliberately not null: it belongs to the *prior*
          // session, and only the note may cross into this response — a mapper
          // reading `outcome` off this row would show up as a `PARTIAL` on a
          // running task.
          .map((entry) => ({
            taskId: entry.taskId,
            outcome: "PARTIAL",
            note: entry.note,
            task: taskRowOf(entry.taskId),
          })),
      );
    },
  );
  db.txSessionSegmentFindFirst.mockImplementation(
    ({
      where,
    }: {
      where: { sessionId: string; endedAt: null; session: { userId: string } };
    }) =>
      Promise.resolve(
        where.session.userId === USER_ID && where.sessionId === SESSION_ID
          ? openSegment
          : null,
      ),
  );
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
    // The chain read an end makes, armed to the same one running segment the
    // open-segment probe above answers with, so the two cannot disagree about
    // what the fixture session has on the clock. The end tests re-arm all five
    // of these statements through the stores above.
    db.txSessionSegmentFindMany.mockResolvedValue([
      { id: SEGMENT_ID, taskId: TASK_A, startedAt: STARTED_AT, endedAt: null },
    ]);
    db.txSessionSegmentDeleteMany.mockResolvedValue({ count: 1 });
    db.txSessionSegmentCreateMany.mockImplementation(
      ({ data }: { data: unknown[] }) =>
        Promise.resolve({ count: data.length }),
    );
    db.txSessionTaskUpdateMany.mockResolvedValue({ count: 1 });
    db.txTaskUpdateMany.mockImplementation(
      ({ where }: { where: { id: { in: string[] } } }) =>
        Promise.resolve({ count: where.id.in.length }),
    );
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

  describe("reading the active session", () => {
    /** The route under test: no id, because "the open one" is the address. */
    const ACTIVE_PATH = "/api/sessions/active";

    /** The statements of one resume read, in the order the service issues them. */
    const RESUME_STATEMENTS: TxMethod[] = [
      "session.findFirst",
      "sessionTask.findMany",
      "sessionSegment.findFirst",
      "sessionTask.findMany",
    ];

    /** The recorded `sessionTask.findMany` calls — at most two, ever. */
    function taskReads(): TxCall[] {
      return txCalls.filter((call) => call.method === "sessionTask.findMany");
    }

    it("answers the open session with everything the timer rebuilds from", async () => {
      const { app, cookie } = await signedInApp();
      armActiveRead({
        taskIds: [TASK_A, TASK_B],
        priorNotes: [
          priorNote(TASK_A, LATER_NOTE, {
            sessionId: LATER_SESSION_ID,
            sessionEndedAt: LATER_ENDED_AT,
          }),
          priorNote(TASK_B, EARLIER_NOTE_B),
        ],
      });

      const response = await request(app)
        .get(ACTIVE_PATH)
        .set("Cookie", cookie);

      expect(response.status).toBe(200);
      expect(response.headers["content-type"]).toMatch(/application\/json/);
      // Spelled out rather than built from the DTO helpers: this is the wire
      // contract a refreshed timer rebuilds itself from — the server's
      // `startedAt` and `plannedMin` for the countdown, the tasks for the
      // switcher, the running segment for the clock, and each task's prior note.
      expect(response.body).toEqual({
        id: SESSION_ID,
        plannedMin: PLANNED_MIN,
        startedAt: STARTED_ISO,
        tasks: [
          {
            taskId: TASK_A,
            title: "Sharpen the knives",
            project: "mise",
            estimateMin: 30,
            priority: 2,
            outcome: null,
            note: null,
            lastNote: LATER_NOTE,
          },
          {
            taskId: TASK_B,
            title: "Dice the shallots",
            project: null,
            estimateMin: null,
            priority: 1,
            outcome: null,
            note: null,
            lastNote: EARLIER_NOTE_B,
          },
        ],
        openSegment: {
          id: SEGMENT_ID,
          taskId: TASK_A,
          startedAt: STARTED_ISO,
          endedAt: null,
        },
      } satisfies ActiveSessionDto);

      // The session probe addresses the open session by the user and the gate,
      // never by an id the client kept.
      expect(
        nthArg<{ where: Record<string, unknown> }>(db.txSessionFindFirst, 0)
          .where,
      ).toEqual({ userId: USER_ID, endedAt: null });

      // Four statements on one transaction client, so the tasks, the running
      // segment and the notes all describe the session as its row was read.
      expect(txCalls.map((call) => call.method)).toEqual(RESUME_STATEMENTS);
      expect(new Set(txCalls.map((call) => call.tx)).size).toBe(1);
      // Two transactions in all — the day rollover opens its own above the
      // router.
      expect(db.transaction).toHaveBeenCalledTimes(2);
      expectNothingOutsideTransaction();
      // A read is a read: resuming a session writes nothing at all.
      expectNoWrite();

      const prior = nthArg<{
        where: Record<string, unknown>;
        orderBy: unknown;
        select: Record<string, unknown>;
      }>(db.txSessionTaskFindMany, 1);
      // Every clause of the lookup, spelled out: the task ids of this session,
      // only rows that actually hold a note, never this session's own row, and
      // only ended sessions of this user's.
      expect(prior.where).toEqual({
        taskId: { in: [TASK_A, TASK_B] },
        note: { not: null },
        sessionId: { not: SESSION_ID },
        session: { userId: USER_ID, endedAt: { not: null } },
      });
      // Newest ended session first — which is what makes "first row seen per
      // task" mean "most recent note" — with the two tiebreaks that keep a
      // re-read of sessions stamped in the same millisecond stable.
      expect(prior.orderBy).toEqual([
        { session: { endedAt: "desc" } },
        { createdAt: "desc" },
        { sessionId: "desc" },
      ]);
      expect(Object.keys(prior.select).sort()).toEqual([
        "note",
        "outcome",
        "task",
        "taskId",
      ]);
    });

    it("answers 204 with an empty body when no session is open", async () => {
      const { app, cookie } = await signedInApp();
      // The suite's default: the open-session probe finds nothing.

      const response = await request(app)
        .get(ACTIVE_PATH)
        .set("Cookie", cookie);

      // Not a 404 and not a 200 with a null body: nothing is wrong with the
      // request, there is simply no session running — and the body is empty, so
      // a client cannot mistake a literal `null` for a session.
      expect(response.status).toBe(204);
      expect(response.text).toBe("");
      expect(response.body).toEqual({});

      // And the probe is the whole read: no tasks, no segment, no notes.
      expect(txCalls.map((call) => call.method)).toEqual(["session.findFirst"]);
      expect(db.txSessionTaskFindMany).not.toHaveBeenCalled();
      expect(db.txSessionSegmentFindFirst).not.toHaveBeenCalled();
      expectNoWrite();
    });

    it("answers 204 when every session of this user's has already ended", async () => {
      const { app, cookie } = await signedInApp();
      // A real session of this user's, but a finished one. The store honours
      // the `endedAt: null` gate the probe carries, so "has a history" and "has
      // something running" cannot be confused.
      armStoredSession(sessionRow({ endedAt: ENDED_AT }));

      const response = await request(app)
        .get(ACTIVE_PATH)
        .set("Cookie", cookie);

      expect(response.status).toBe(204);
      expect(response.text).toBe("");
      expect(
        nthArg<{ where: Record<string, unknown> }>(db.txSessionFindFirst, 0)
          .where,
      ).toEqual({ userId: USER_ID, endedAt: null });
      expect(txCalls.map((call) => call.method)).toEqual(["session.findFirst"]);
      expectNoWrite();
    });

    it("quotes the note of the most recent prior ended session", async () => {
      const { app, cookie } = await signedInApp();
      // The same task was worked in two earlier sessions and noted in both.
      armActiveRead({
        taskIds: [TASK_A],
        priorNotes: [
          priorNote(TASK_A, EARLIER_NOTE),
          priorNote(TASK_A, LATER_NOTE, {
            sessionId: LATER_SESSION_ID,
            sessionEndedAt: LATER_ENDED_AT,
          }),
        ],
      });

      const response = await request(app)
        .get(ACTIVE_PATH)
        .set("Cookie", cookie);

      expect(response.status).toBe(200);
      const body = response.body as ActiveSessionDto;
      expect(body.tasks).toEqual([resumedSessionTaskDto(TASK_A, LATER_NOTE)]);
      // Not merely "a note": the older one is nowhere in the response, so a
      // reduce that kept the last row seen instead of the first would fail here
      // rather than quietly showing yesterday's line.
      expect(response.text).not.toContain(EARLIER_NOTE);
    });

    it("reports lastNote null for a task no prior session noted", async () => {
      const { app, cookie } = await signedInApp();
      // `TASK_A` has a note behind it, `TASK_B` has never been in an ended
      // session — so one task with a note cannot stand in for the other.
      armActiveRead({
        taskIds: [TASK_A, TASK_B],
        priorNotes: [priorNote(TASK_A, EARLIER_NOTE)],
      });

      const response = await request(app)
        .get(ACTIVE_PATH)
        .set("Cookie", cookie);

      expect(response.status).toBe(200);
      expect((response.body as ActiveSessionDto).tasks).toEqual([
        resumedSessionTaskDto(TASK_A, EARLIER_NOTE),
        resumedSessionTaskDto(TASK_B, null),
      ]);
      // The lookup still asked about both ids: a task with no note is absent
      // from the answer, not left out of the question.
      expect(
        nthArg<{ where: { taskId: { in: string[] } } }>(
          db.txSessionTaskFindMany,
          1,
        ).where.taskId.in,
      ).toEqual([TASK_A, TASK_B]);
    });

    it("ignores a note held by a session that has not ended", async () => {
      const { app, cookie } = await signedInApp();
      // A second session of this user's that is still open would sort *first*
      // under `endedAt desc` (Postgres puts nulls first), so the `endedAt: {
      // not: null }` gate is the only thing keeping its note out of the answer.
      armActiveRead({
        taskIds: [TASK_A],
        priorNotes: [
          priorNote(TASK_A, "Half-written, session still running", {
            sessionId: LATER_SESSION_ID,
            sessionEndedAt: null,
          }),
          priorNote(TASK_A, EARLIER_NOTE),
        ],
      });

      const response = await request(app)
        .get(ACTIVE_PATH)
        .set("Cookie", cookie);

      expect(response.status).toBe(200);
      expect((response.body as ActiveSessionDto).tasks).toEqual([
        resumedSessionTaskDto(TASK_A, EARLIER_NOTE),
      ]);
      expect(response.text).not.toContain("session still running");
    });

    it("does not quote a note recorded against the session being read", async () => {
      const { app, cookie } = await signedInApp();
      // `sessionId: { not: … }` is what keeps a session from quoting itself —
      // otherwise a session read after its own end would show its own note as
      // the place the user left off.
      armActiveRead({
        taskIds: [TASK_A],
        priorNotes: [
          priorNote(TASK_A, "This very session's note", {
            sessionId: SESSION_ID,
            sessionEndedAt: ENDED_AT,
          }),
          priorNote(TASK_A, EARLIER_NOTE),
        ],
      });

      const response = await request(app)
        .get(ACTIVE_PATH)
        .set("Cookie", cookie);

      expect(response.status).toBe(200);
      expect((response.body as ActiveSessionDto).tasks).toEqual([
        resumedSessionTaskDto(TASK_A, EARLIER_NOTE),
      ]);
      expect(response.text).not.toContain("This very session's note");
    });

    it("keeps an older note when the latest session recorded none", async () => {
      const { app, cookie } = await signedInApp();
      // The question is "what did I last write down about this task", not "what
      // happened in my last session": a later session that ended with no note
      // leaves the older note standing.
      armActiveRead({
        taskIds: [TASK_B],
        priorNotes: [
          priorNote(TASK_B, null, {
            sessionId: LATER_SESSION_ID,
            sessionEndedAt: LATER_ENDED_AT,
          }),
          priorNote(TASK_B, EARLIER_NOTE_B),
        ],
      });

      const response = await request(app)
        .get(ACTIVE_PATH)
        .set("Cookie", cookie);

      expect(response.status).toBe(200);
      expect((response.body as ActiveSessionDto).tasks).toEqual([
        resumedSessionTaskDto(TASK_B, EARLIER_NOTE_B),
      ]);
    });

    it("reads every task's prior note in one statement, not one per task", async () => {
      const { app, cookie } = await signedInApp();
      // Three tasks, two of them with notes: a service that looked notes up
      // per task would issue three statements instead of one and still produce
      // this body, so the call count is asserted beside it.
      armActiveRead({
        taskIds: [TASK_A, TASK_B, TASK_C],
        priorNotes: [
          priorNote(TASK_A, LATER_NOTE, {
            sessionId: LATER_SESSION_ID,
            sessionEndedAt: LATER_ENDED_AT,
          }),
          priorNote(TASK_C, EARLIER_NOTE),
        ],
      });

      const response = await request(app)
        .get(ACTIVE_PATH)
        .set("Cookie", cookie);

      expect(response.status).toBe(200);
      expect((response.body as ActiveSessionDto).tasks).toEqual([
        resumedSessionTaskDto(TASK_A, LATER_NOTE),
        resumedSessionTaskDto(TASK_B, null),
        resumedSessionTaskDto(TASK_C, EARLIER_NOTE),
      ]);

      // Two task reads in the whole transaction — the session's own rows, then
      // the one batched note lookup over all three ids — and four statements in
      // all however many tasks the session holds.
      expect(taskReads()).toHaveLength(2);
      expect(db.txSessionTaskFindMany).toHaveBeenCalledTimes(2);
      expect(txCalls.map((call) => call.method)).toEqual(RESUME_STATEMENTS);
      expect(
        nthArg<{ where: { taskId: { in: string[] } } }>(
          db.txSessionTaskFindMany,
          1,
        ).where.taskId.in,
      ).toEqual([TASK_A, TASK_B, TASK_C]);
    });

    it("skips the note lookup for a session that holds no tasks", async () => {
      const { app, cookie } = await signedInApp();
      // Not a state this module writes, but `taskId: { in: [] }` would be a
      // statement that cannot match a row — so it is not issued at all.
      armActiveRead({ taskIds: [] });

      const response = await request(app)
        .get(ACTIVE_PATH)
        .set("Cookie", cookie);

      expect(response.status).toBe(200);
      expect((response.body as ActiveSessionDto).tasks).toEqual([]);
      expect(txCalls.map((call) => call.method)).toEqual([
        "session.findFirst",
        "sessionTask.findMany",
        "sessionSegment.findFirst",
      ]);
      expect(taskReads()).toHaveLength(1);
      expect(isPriorNoteWhere(taskReads()[0]?.args.where)).toBe(false);
    });

    it("reports a null openSegment when nothing is on the clock", async () => {
      const { app, cookie } = await signedInApp();
      // The window between an end closing the last segment and the session
      // leaving "active": the session is still readable, with no clock running.
      armActiveRead({
        taskIds: [TASK_A],
        priorNotes: [priorNote(TASK_A, EARLIER_NOTE)],
        openSegment: null,
      });

      const response = await request(app)
        .get(ACTIVE_PATH)
        .set("Cookie", cookie);

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        id: SESSION_ID,
        plannedMin: PLANNED_MIN,
        startedAt: STARTED_ISO,
        tasks: [resumedSessionTaskDto(TASK_A, EARLIER_NOTE)],
        openSegment: null,
      } satisfies ActiveSessionDto);
      // The missing segment does not cost the notes: all four statements ran.
      expect(txCalls.map((call) => call.method)).toEqual(RESUME_STATEMENTS);
      expect(
        nthArg<{ where: Record<string, unknown> }>(
          db.txSessionSegmentFindFirst,
          0,
        ).where,
      ).toEqual({
        sessionId: SESSION_ID,
        endedAt: null,
        session: { userId: USER_ID },
      });
    });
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

    // Each closed status rides in next to an open task, so a pass that skipped
    // the closed entry instead of failing the whole request could not survive.
    const CLOSED_STATUSES: TaskStatus[] = ["DONE", "DROPPED"];

    for (const status of CLOSED_STATUSES) {
      it(`refuses a start naming a ${status} task, before any write`, async () => {
        const { app, cookie } = await signedInApp();
        // Both rows are this user's — the count matches — so the refusal can
        // only be the status gate.
        db.txTaskFindMany.mockResolvedValue([
          taskRowOf(TASK_A),
          { ...taskRowOf(TASK_B), status },
        ]);

        const response = await request(app)
          .post("/api/sessions")
          .set("Cookie", cookie)
          .send({ plannedMin: PLANNED_MIN, taskIds: [TASK_A, TASK_B] });

        // A 409 and not the foreign id's 404: the task is this user's, so
        // there is nothing to keep secret — the request is simply wrong for
        // the stored state, like a start while a session is open. The body
        // names no task.
        expect(response.status).toBe(409);
        expect(response.body).toEqual({ error: "Conflict" });
        expectNoWrite();
        // And it died at the status gate, not the open-session conflict: the
        // session probe never ran.
        expect(db.txSessionFindFirst).not.toHaveBeenCalled();
        // The status came back on the ownership read itself — one query, the
        // gate's column in its select.
        expect(
          lastArg<{ select: Record<string, true> }>(db.txTaskFindMany).select
            .status,
        ).toBe(true);
      });
    }

    it("answers 404, not 409, when a foreign id and a closed task are both named", async () => {
      const { app, cookie } = await signedInApp();
      // Two rows for three ids: the foreign one is missing, and one of the
      // user's own is closed. Ownership is settled first, so the missing row
      // wins and the response says nothing about the closed one.
      db.txTaskFindMany.mockResolvedValue([
        taskRowOf(TASK_A),
        { ...taskRowOf(TASK_B), status: "DONE" },
      ]);

      const response = await request(app)
        .post("/api/sessions")
        .set("Cookie", cookie)
        .send({
          plannedMin: PLANNED_MIN,
          taskIds: [TASK_A, TASK_B, OTHER_TASK_ID],
        });

      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: "Not Found" });
      expectNoWrite();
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

    it("floors a backwards clock at the open segment's start, closing and opening on that instant", async () => {
      const { app, cookie } = await signedInApp();
      // The clock has stepped back behind the open segment's start: switching
      // at it literally would close that segment before it began and open the
      // next one overlapping it.
      vi.setSystemTime(BEFORE_STARTED_AT);

      const response = await request(app)
        .post(SWITCH_PATH)
        .set("Cookie", cookie)
        .send({ taskId: TASK_B });

      expect(response.status).toBe(200);

      const closed = lastArg<{ data: { endedAt: Date } }>(
        db.txSessionSegmentUpdateMany,
      );
      const opened = lastArg<{ data: { startedAt: Date } }>(
        db.txSessionSegmentCreate,
      );

      // Zero length, never negative: both writes land on the segment's own
      // start, and on the same instance of it.
      expect(closed.data.endedAt).toEqual(STARTED_AT);
      expect(opened.data.startedAt).toBe(closed.data.endedAt);
      expect(closed.data.endedAt.getTime()).toBeGreaterThanOrEqual(
        STARTED_AT.getTime(),
      );
      expect((response.body as ActiveSessionDto).openSegment).toMatchObject({
        taskId: TASK_B,
        startedAt: STARTED_ISO,
      });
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

      // With no close to carry it, the session's own `endedAt: null` gate is
      // re-asserted by a write that changes nothing — `plannedMin` set to the
      // value just read — and it runs *before* the create, so an end that
      // committed in between cannot be handed a segment that never closes.
      expect(db.txSessionUpdateMany).toHaveBeenCalledWith({
        where: { id: SESSION_ID, userId: USER_ID, endedAt: null },
        data: { plannedMin: PLANNED_MIN },
      });
      expect(txCalls.map((call) => call.method)).toEqual([
        "session.findFirst",
        "sessionTask.findFirst",
        "sessionSegment.findFirst",
        "session.updateMany",
        "sessionSegment.create",
        "session.findFirst",
        "sessionTask.findMany",
        "sessionSegment.findFirst",
      ]);
    });

    it("answers 409 when an end wins the race against a switch that has nothing to close", async () => {
      const { app, cookie } = await signedInApp();
      // No open segment, so the switch takes the self-heal path — and its
      // gated no-op write matches nothing, which is exactly what an `endSession`
      // committing between this transaction's first read and here looks like:
      // the session row it would have re-asserted the gate on is no longer open.
      segments = armSegments([]);
      db.txSessionUpdateMany.mockResolvedValue({ count: 0 });
      vi.setSystemTime(SWITCHED_AT);

      const response = await request(app)
        .post(SWITCH_PATH)
        .set("Cookie", cookie)
        .send({ taskId: TASK_B });

      // The same 409 a switch into an already-ended session gets, and — the
      // point of the no-op write — no segment opened on a finished session,
      // which nothing would ever have closed.
      expect(response.status).toBe(409);
      expect(response.body).toEqual({ error: "Conflict" });
      expect(db.txSessionSegmentCreate).not.toHaveBeenCalled();
      expect(segments).toEqual([]);
      expect(txCalls.map((call) => call.method)).toEqual([
        "session.findFirst",
        "sessionTask.findFirst",
        "sessionSegment.findFirst",
        "session.updateMany",
      ]);
      expectNothingOutsideTransaction();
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

  describe("ending a session", () => {
    /** The route under test, for the fixture session. */
    const END_PATH = `/api/sessions/${SESSION_ID}/end`;

    /** The segment store of the session under test, after the request. */
    let segments: SegmentRow[];

    /** A session that was never switched: one segment, running on `TASK_A`. */
    function runningOnA(): SegmentRow[] {
      return [
        {
          id: SEGMENT_ID,
          taskId: TASK_A,
          startedAt: STARTED_AT,
          endedAt: null,
        },
      ];
    }

    /**
     * The chain two switches leave behind: `TASK_A`, then `TASK_B`, then back to
     * `TASK_A` and still running. Three real measurements, which an end must
     * keep rather than replace with a split.
     */
    function switchedChain(): SegmentRow[] {
      return [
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
      ];
    }

    /**
     * Arms a running session of this user's over `taskIds` with `chain` as its
     * segments, and moves the clock to the instant the end will stamp. The
     * three stores are the stateful ones — see the comment above
     * `armStoredSession` — so everything asserted on the response below is
     * something the service wrote during the request.
     */
    function armEndableSession(taskIds: string[], chain: SegmentRow[]): void {
      armStoredSession();
      armStoredSessionTasks(taskIds);
      segments = armStoredSegments(chain);
      vi.setSystemTime(END_AT);
    }

    /** `{ tasks }`, as the route's body: one entry per task, no notes. */
    function reportAll(
      taskIds: string[],
      outcome: TaskOutcome,
    ): EndSessionInput {
      return { tasks: taskIds.map((taskId) => ({ taskId, outcome })) };
    }

    /** How long a reported segment ran, in milliseconds. */
    function durationOf(segment: SessionSegmentDto): number {
      expect(segment.endedAt, `segment ${segment.id} is still open`).not.toBe(
        null,
      );

      return Date.parse(segment.endedAt ?? "") - Date.parse(segment.startedAt);
    }

    /**
     * The gate both status writes carry: only a task that is still open takes
     * a status from its outcome, so one closed while the session ran stays
     * closed.
     */
    const OPEN_ONLY = { in: ["TODO", "IN_PROGRESS"] };

    /** Every segment statement of an end that writes. */
    const SEGMENT_WRITES: TxMethod[] = [
      "sessionSegment.updateMany",
      "sessionSegment.createMany",
      "sessionSegment.deleteMany",
    ];

    /**
     * The two ordering constraints the whole design rests on.
     *
     * The gated `endedAt` stamp runs before *every* segment statement: it is
     * the row a concurrent `switchTask` contends on (see the self-heal path
     * there), so once it has succeeded a switch can only be blocked or refused,
     * and the segment work is reading a settled chain. A service that read or
     * wrote segments first would pass every other assertion here and still lose
     * that race.
     *
     * And the closing invariant probe runs after every segment write and before
     * the first outcome write: it is the proof that no segment survived this
     * transaction open, so asking it earlier would prove nothing, and asking it
     * after the outcomes would mean a 409 that had already written them (inside
     * a rolled-back transaction, but the ordering is the thing being designed).
     */
    function expectStampBeforeSegments(): void {
      const methods = txCalls.map((call) => call.method);
      const stamp = methods.indexOf("session.updateMany");
      expect(stamp, "the end never stamped the session").toBeGreaterThan(-1);

      const segmentStatements = methods
        .map((method, index) => ({ method, index }))
        .filter((entry) => entry.method.startsWith("sessionSegment."));
      expect(
        segmentStatements.length,
        "no segment statement ran at all",
      ).toBeGreaterThan(0);
      for (const entry of segmentStatements) {
        expect(entry.index, entry.method).toBeGreaterThan(stamp);
      }

      // The probe is `findFirst` on the segments — the first one of those after
      // the stamp, since nothing else in an end issues it.
      const probe = methods.indexOf("sessionSegment.findFirst");
      expect(probe, "the end never checked the invariant").toBeGreaterThan(
        stamp,
      );
      for (const entry of segmentStatements) {
        if (SEGMENT_WRITES.includes(entry.method)) {
          expect(entry.index, entry.method).toBeLessThan(probe);
        }
      }

      const firstOutcome = methods.indexOf("sessionTask.updateMany");
      if (firstOutcome !== -1) {
        expect(probe).toBeLessThan(firstOutcome);
      }
    }

    /**
     * No segment of a finished session may end before it began: a clock that
     * stepped backwards must not invert a row written when it was ahead.
     */
    function expectNoInvertedInterval(body: EndedSessionDto): void {
      for (const segment of body.segments) {
        expect(durationOf(segment), `segment ${segment.id}`).toBeGreaterThan(
          -1,
        );
      }
      expect(
        Date.parse(body.endedAt) - Date.parse(body.startedAt),
      ).toBeGreaterThan(-1);
    }

    it("stamps the session, closes its running segment and records every outcome", async () => {
      const { app, cookie } = await signedInApp();
      armEndableSession(SESSION_TASK_IDS, switchedChain());

      const response = await request(app)
        .post(END_PATH)
        .set("Cookie", cookie)
        .send({
          tasks: [
            { taskId: TASK_A, outcome: "DONE", note: NOTE_A },
            { taskId: TASK_B, outcome: "PARTIAL", note: UNTRIMMED_NOTE_B },
          ],
        } satisfies EndSessionInput);

      expect(response.status).toBe(200);
      expect(response.headers["content-type"]).toMatch(/application\/json/);
      // Spelled out rather than built from the service's mappers: this is the
      // wire contract of a finished session, `endedAt` and the whole segment
      // chain included. The two notes come back as stored — the second trimmed
      // by the boundary schema — and the outcomes are the ones just written,
      // since the store the read-back answers from is the store the writes went
      // to.
      expect(response.body).toEqual({
        id: SESSION_ID,
        plannedMin: PLANNED_MIN,
        startedAt: STARTED_ISO,
        endedAt: END_ISO,
        tasks: [
          recordedSessionTaskDto(TASK_A, "DONE", NOTE_A),
          recordedSessionTaskDto(TASK_B, "PARTIAL", TRIMMED_NOTE_B),
        ],
        segments: [
          {
            id: SEGMENT_ID,
            taskId: TASK_A,
            startedAt: STARTED_ISO,
            endedAt: SWITCHED_ISO,
          },
          {
            id: SECOND_SEGMENT_ID,
            taskId: TASK_B,
            startedAt: SWITCHED_ISO,
            endedAt: SWITCHED_AGAIN_ISO,
          },
          {
            id: THIRD_SEGMENT_ID,
            taskId: TASK_A,
            startedAt: SWITCHED_AGAIN_ISO,
            endedAt: END_ISO,
          },
        ],
      } satisfies EndedSessionDto);

      // The measured segments are left exactly as the switches wrote them: a
      // session that was switched has earned its chain, so there is nothing to
      // delete and nothing to split.
      expect(db.txSessionSegmentDeleteMany).not.toHaveBeenCalled();
      expect(db.txSessionSegmentCreateMany).not.toHaveBeenCalled();

      // One close for whatever is open, named by no id at all: one open segment
      // is the invariant and not a guarantee, and a close addressed to the row
      // it had just read would commit a finished session with a second clock
      // still running. The session's own `endedAt: null` gate is deliberately
      // absent — the stamp above already set it inside this transaction, so the
      // relation gate would match nothing — and `startedAt: { lte: now }` keeps
      // the close off a segment that began after the instant it closes at.
      expect(db.txSessionSegmentUpdateMany).toHaveBeenCalledTimes(1);
      expect(lastArg(db.txSessionSegmentUpdateMany)).toEqual({
        where: {
          sessionId: SESSION_ID,
          endedAt: null,
          startedAt: { lte: END_AT },
          session: { userId: USER_ID },
        },
        data: { endedAt: END_AT },
      });
      // And it closed the one that was open, leaving the two measured ones be.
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
          endedAt: END_AT,
        },
      ]);

      expect(db.txSessionUpdateMany).toHaveBeenCalledWith({
        where: { id: SESSION_ID, userId: USER_ID, endedAt: null },
        data: { endedAt: END_AT },
      });
      // One `Date`, not two clock reads: the session ends on the very instance
      // its last segment closes on, so the chain sums to the elapsed exactly.
      expect(
        lastArg<{ data: { endedAt: Date } }>(db.txSessionSegmentUpdateMany).data
          .endedAt,
      ).toBe(
        lastArg<{ data: { endedAt: Date } }>(db.txSessionUpdateMany).data
          .endedAt,
      );

      // One outcome write per reported task, in request order, each scoped
      // through the session relation rather than by the `[sessionId, taskId]`
      // key alone.
      expect(db.txSessionTaskUpdateMany).toHaveBeenCalledTimes(2);
      expect(nthArg(db.txSessionTaskUpdateMany, 0)).toEqual({
        where: {
          sessionId: SESSION_ID,
          taskId: TASK_A,
          session: { userId: USER_ID },
        },
        data: { outcome: "DONE", note: NOTE_A },
      });
      expect(nthArg(db.txSessionTaskUpdateMany, 1)).toEqual({
        where: {
          sessionId: SESSION_ID,
          taskId: TASK_B,
          session: { userId: USER_ID },
        },
        data: { outcome: "PARTIAL", note: TRIMMED_NOTE_B },
      });

      // And the statuses propagate: `DONE` completes the task, `PARTIAL` moves
      // it to `IN_PROGRESS` — the product call this milestone makes — each as
      // one grouped write scoped by `userId`.
      expect(db.txTaskUpdateMany).toHaveBeenCalledTimes(2);
      expect(nthArg(db.txTaskUpdateMany, 0)).toEqual({
        where: { id: { in: [TASK_A] }, userId: USER_ID, status: OPEN_ONLY },
        data: { status: "DONE" },
      });
      expect(nthArg(db.txTaskUpdateMany, 1)).toEqual({
        where: { id: { in: [TASK_B] }, userId: USER_ID, status: OPEN_ONLY },
        data: { status: "IN_PROGRESS" },
      });

      // Read, check, stamp, segments, the invariant probe, outcomes, statuses,
      // then the three-statement read-back — all on one transaction client, so
      // a refused end leaves the session running.
      expect(txCalls.map((call) => call.method)).toEqual([
        "session.findFirst",
        "sessionTask.findMany",
        "session.updateMany",
        "sessionSegment.findMany",
        "sessionSegment.updateMany",
        "sessionSegment.findFirst",
        "sessionTask.updateMany",
        "sessionTask.updateMany",
        "task.updateMany",
        "task.updateMany",
        "session.findFirst",
        "sessionTask.findMany",
        "sessionSegment.findMany",
      ]);
      expect(new Set(txCalls.map((call) => call.tx)).size).toBe(1);
      // Two transactions in all — the day rollover opens its own above the
      // router.
      expect(db.transaction).toHaveBeenCalledTimes(2);
      expectNothingOutsideTransaction();
      expectStampBeforeSegments();

      // Nothing is left running: an ended session with an open segment would
      // count time forever.
      expect(segments.filter((row) => row.endedAt === null)).toEqual([]);
    });

    const SPLIT_CASES: { label: string; taskIds: string[] }[] = [
      { label: "two", taskIds: [TASK_A, TASK_B] },
      { label: "three", taskIds: [TASK_A, TASK_B, TASK_C] },
    ];

    for (const { label, taskIds } of SPLIT_CASES) {
      it(`splits the session evenly across its ${label} tasks when it was never switched`, async () => {
        const { app, cookie } = await signedInApp();
        // One segment, more than one task: the lone segment holds the whole
        // session on the task it opened on, which is not an answer.
        armEndableSession(taskIds, runningOnA());
        // The fixture earns its keep only if the division has a remainder.
        expect(END_ELAPSED_MS % taskIds.length).toBeGreaterThan(0);

        const response = await request(app)
          .post(END_PATH)
          .set("Cookie", cookie)
          .send(reportAll(taskIds, "DONE"));

        expect(response.status).toBe(200);

        // The lone segment goes rather than being kept as the first share, and
        // the delete names it by id with the gate the read relied on repeated.
        expect(lastArg(db.txSessionSegmentDeleteMany)).toEqual({
          where: {
            id: SEGMENT_ID,
            sessionId: SESSION_ID,
            endedAt: null,
            session: { userId: USER_ID },
          },
        });
        // Replaced in one statement, not closed and extended: the split is
        // written whole.
        expect(db.txSessionSegmentUpdateMany).not.toHaveBeenCalled();
        expect(db.txSessionSegmentCreateMany).toHaveBeenCalledTimes(1);

        const written = lastArg<{
          data: {
            sessionId: string;
            taskId: string;
            startedAt: Date;
            endedAt: Date;
          }[];
        }>(db.txSessionSegmentCreateMany);
        // One row per task, in the session's own task order — not the order the
        // request happened to report them in.
        expect(written.data.map((row) => row.taskId)).toEqual(taskIds);
        // Closed on arrival: `endedAt` is part of the row rather than a later
        // update, so the split never leaves an open segment behind.
        for (const row of written.data) {
          expect(Object.keys(row).sort()).toEqual([
            "endedAt",
            "sessionId",
            "startedAt",
            "taskId",
          ]);
        }
        // The last share ends on the very `Date` the session was stamped with.
        expect(written.data.at(-1)?.endedAt).toBe(
          lastArg<{ data: { endedAt: Date } }>(db.txSessionUpdateMany).data
            .endedAt,
        );

        const body = response.body as EndedSessionDto;
        expect(body.endedAt).toBe(END_ISO);
        expect(body.segments).toHaveLength(taskIds.length);
        expect(body.segments.map((segment) => segment.taskId)).toEqual(taskIds);
        expect(body.segments.map((segment) => segment.id)).not.toContain(
          SEGMENT_ID,
        );

        // Anchored on the session's own start, ending exactly at the instant it
        // ended, with no gap or overlap at any seam: time per task is a
        // partition of the session's elapsed, which is what the end-of-day
        // summary reads off it.
        expect(body.segments[0]?.startedAt).toBe(STARTED_ISO);
        expect(body.segments.at(-1)?.endedAt).toBe(END_ISO);
        for (const [index, segment] of body.segments.slice(1).entries()) {
          expect(segment.startedAt, `segment ${index + 1}`).toBe(
            body.segments[index]?.endedAt,
          );
        }

        const durations = body.segments.map(durationOf);
        expect(durations.reduce((total, span) => total + span, 0)).toBe(
          END_ELAPSED_MS,
        );
        // Every share but the last is the floor of the division; the remainder
        // lands in the *last* one, so nothing is lost to rounding.
        const base = Math.floor(END_ELAPSED_MS / taskIds.length);
        expect(durations.slice(0, -1)).toEqual(
          durations.slice(0, -1).map(() => base),
        );
        expect(durations.at(-1)).toBe(base + (END_ELAPSED_MS % taskIds.length));

        expectStampBeforeSegments();
        expectNothingOutsideTransaction();
      });
    }

    it("writes zero-length shares when the session ends in the millisecond it started", async () => {
      const { app, cookie } = await signedInApp();
      armEndableSession(SESSION_TASK_IDS, runningOnA());
      // No time passed at all, so the split has nothing to divide: a blind
      // `floor(elapsed / n)` is fine here, but a service that divided *by* the
      // elapsed, or extrapolated from it, is not.
      vi.setSystemTime(STARTED_AT);

      const response = await request(app)
        .post(END_PATH)
        .set("Cookie", cookie)
        .send(reportAll(SESSION_TASK_IDS, "NOT_STARTED"));

      expect(response.status).toBe(200);
      // A row per task all the same, so the summary still has something to read
      // for each of them — and the order comes from the `id` tiebreak of
      // `SEGMENT_ORDER_BY`, since every timestamp here is identical.
      expect((response.body as EndedSessionDto).segments).toEqual([
        {
          id: SPLIT_SEGMENT_IDS[0],
          taskId: TASK_A,
          startedAt: STARTED_ISO,
          endedAt: STARTED_ISO,
        },
        {
          id: SPLIT_SEGMENT_IDS[1],
          taskId: TASK_B,
          startedAt: STARTED_ISO,
          endedAt: STARTED_ISO,
        },
      ]);
      expect((response.body as EndedSessionDto).endedAt).toBe(STARTED_ISO);
    });

    it("closes the one segment of a single-task session without rewriting it", async () => {
      const { app, cookie } = await signedInApp();
      // One segment, one task: the segment *is* the right answer, so there is
      // nothing to split — the whole session belongs to that task.
      armEndableSession([TASK_A], runningOnA());

      const response = await request(app)
        .post(END_PATH)
        .set("Cookie", cookie)
        .send(reportAll([TASK_A], "DONE"));

      expect(response.status).toBe(200);
      expect(db.txSessionSegmentDeleteMany).not.toHaveBeenCalled();
      expect(db.txSessionSegmentCreateMany).not.toHaveBeenCalled();

      const body = response.body as EndedSessionDto;
      expect(body.segments).toEqual([
        {
          id: SEGMENT_ID,
          taskId: TASK_A,
          startedAt: STARTED_ISO,
          endedAt: END_ISO,
        },
      ]);
      expect(body.segments.map(durationOf)).toEqual([END_ELAPSED_MS]);
      expectStampBeforeSegments();
    });

    it("leaves a switched session's segments alone when none of them is open", async () => {
      const { app, cookie } = await signedInApp();
      // Two closed segments and nothing running — the state a half-finished end
      // leaves behind. The close is still issued and matches nothing, which is
      // the ordinary answer here and *not* a lost race: a zero count is the one
      // the service deliberately does not check, because it cannot tell the two
      // apart. The invariant probe is what can, and it finds nothing open.
      armEndableSession(SESSION_TASK_IDS, switchedChain().slice(0, 2));

      const response = await request(app)
        .post(END_PATH)
        .set("Cookie", cookie)
        .send(reportAll(SESSION_TASK_IDS, "PARTIAL"));

      expect(response.status).toBe(200);
      expect(db.txSessionSegmentUpdateMany).toHaveBeenCalledTimes(1);
      expect(db.txSessionSegmentDeleteMany).not.toHaveBeenCalled();
      expect(db.txSessionSegmentCreateMany).not.toHaveBeenCalled();
      expect((response.body as EndedSessionDto).segments).toEqual([
        {
          id: SEGMENT_ID,
          taskId: TASK_A,
          startedAt: STARTED_ISO,
          endedAt: SWITCHED_ISO,
        },
        {
          id: SECOND_SEGMENT_ID,
          taskId: TASK_B,
          startedAt: SWITCHED_ISO,
          endedAt: SWITCHED_AGAIN_ISO,
        },
      ]);
      // The outcomes are still recorded, and the session is still stamped.
      expect((response.body as EndedSessionDto).endedAt).toBe(END_ISO);
      expect(db.txSessionTaskUpdateMany).toHaveBeenCalledTimes(2);
    });

    it("ends a multi-task session whose lone segment is already closed", async () => {
      const { app, cookie } = await signedInApp();
      // One segment and two tasks, as the even split requires — except this
      // segment is *closed*. That is not an unswitched session, it is a session
      // whose clock was already stopped, and splitting it would delete a real
      // measurement. The split's delete would in fact refuse (its gate names
      // `endedAt: null`), which would strand such a session in a 409 that no
      // retry could ever clear: hence the extra condition on the branch.
      armEndableSession(SESSION_TASK_IDS, [
        {
          id: SEGMENT_ID,
          taskId: TASK_A,
          startedAt: STARTED_AT,
          endedAt: SWITCHED_AT,
        },
      ]);

      const response = await request(app)
        .post(END_PATH)
        .set("Cookie", cookie)
        .send(reportAll(SESSION_TASK_IDS, "PARTIAL"));

      expect(response.status).toBe(200);
      expect(db.txSessionSegmentDeleteMany).not.toHaveBeenCalled();
      expect(db.txSessionSegmentCreateMany).not.toHaveBeenCalled();
      // The measurement survives exactly as it was, and the session still ends.
      expect((response.body as EndedSessionDto).segments).toEqual([
        {
          id: SEGMENT_ID,
          taskId: TASK_A,
          startedAt: STARTED_ISO,
          endedAt: SWITCHED_ISO,
        },
      ]);
      expect((response.body as EndedSessionDto).endedAt).toBe(END_ISO);
      expect(segments).toEqual([
        {
          id: SEGMENT_ID,
          taskId: TASK_A,
          startedAt: STARTED_AT,
          endedAt: SWITCHED_AT,
        },
      ]);
      expect(db.txSessionTaskUpdateMany).toHaveBeenCalledTimes(2);
    });

    it("closes every open segment of a session whose invariant was already broken", async () => {
      const { app, cookie } = await signedInApp();
      // Two segments running at once — what two switches racing through their
      // self-heal path can leave behind. A close addressed to the single id it
      // had read would commit a finished session with the other still running.
      armEndableSession(SESSION_TASK_IDS, [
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
          endedAt: null,
        },
        {
          id: THIRD_SEGMENT_ID,
          taskId: TASK_A,
          startedAt: SWITCHED_AGAIN_AT,
          endedAt: null,
        },
      ]);

      const response = await request(app)
        .post(END_PATH)
        .set("Cookie", cookie)
        .send(reportAll(SESSION_TASK_IDS, "DONE"));

      expect(response.status).toBe(200);
      // One statement, both rows — and the invariant probe that follows it
      // therefore finds nothing.
      expect(db.txSessionSegmentUpdateMany).toHaveBeenCalledTimes(1);
      expect(segments.filter((row) => row.endedAt === null)).toEqual([]);
      expect(
        (response.body as EndedSessionDto).segments.map(
          (segment) => segment.endedAt,
        ),
      ).toEqual([SWITCHED_ISO, END_ISO, END_ISO]);
      expect(db.txSessionSegmentDeleteMany).not.toHaveBeenCalled();
      expect(db.txSessionSegmentCreateMany).not.toHaveBeenCalled();
      expectStampBeforeSegments();
    });

    it("refuses an end when a segment began after the instant it closes at", async () => {
      const { app, cookie } = await signedInApp();
      // A segment that started *after* this end's instant: a switch whose clock
      // ran ahead, committing in the window between the stamp and the segment
      // read. Closing it at `now` would give it a negative length, and it is
      // not this transaction's row to re-time — so the close leaves it, and the
      // invariant probe turns its survival into a refusal the client can retry.
      armEndableSession(SESSION_TASK_IDS, [
        {
          id: SEGMENT_ID,
          taskId: TASK_A,
          startedAt: STARTED_AT,
          endedAt: SWITCHED_AT,
        },
        {
          id: SECOND_SEGMENT_ID,
          taskId: TASK_B,
          startedAt: AHEAD_OF_END_AT,
          endedAt: null,
        },
      ]);

      const response = await request(app)
        .post(END_PATH)
        .set("Cookie", cookie)
        .send(reportAll(SESSION_TASK_IDS, "DONE"));

      expect(response.status).toBe(409);
      expect(response.body).toEqual({ error: "Conflict" });
      // The ceiling is what kept the close off that row: no back-dated
      // `endedAt`, so the chain holds no inverted interval.
      expect(
        lastArg<{ where: { startedAt: { lte: Date } } }>(
          db.txSessionSegmentUpdateMany,
        ).where.startedAt,
      ).toEqual({ lte: END_AT });
      expect(
        segments.find((row) => row.id === SECOND_SEGMENT_ID)?.endedAt,
      ).toBeNull();
      // And it stopped at the probe: no outcome and no task status was written
      // for a session that is not, in the end, finished.
      expect(txCalls.map((call) => call.method)).toEqual([
        "session.findFirst",
        "sessionTask.findMany",
        "session.updateMany",
        "sessionSegment.findMany",
        "sessionSegment.updateMany",
        "sessionSegment.findFirst",
      ]);
      expect(db.txSessionTaskUpdateMany).not.toHaveBeenCalled();
      expect(db.txTaskUpdateMany).not.toHaveBeenCalled();
      expectNothingOutsideTransaction();
    });

    const BACKWARDS_CASES: { label: string; taskIds: string[] }[] = [
      { label: "the one segment of a single-task session", taskIds: [TASK_A] },
      { label: "the shares of an even split", taskIds: SESSION_TASK_IDS },
    ];

    for (const { label, taskIds } of BACKWARDS_CASES) {
      it(`floors a backwards clock at the session's own start when closing ${label}`, async () => {
        const { app, cookie } = await signedInApp();
        armEndableSession(taskIds, runningOnA());
        // The clock has stepped back behind the session's start: ending at it
        // literally would give the session a negative length and — through the
        // split's division — segments that end before they begin.
        vi.setSystemTime(BEFORE_STARTED_AT);

        const response = await request(app)
          .post(END_PATH)
          .set("Cookie", cookie)
          .send(reportAll(taskIds, "DONE"));

        expect(response.status).toBe(200);

        const body = response.body as EndedSessionDto;
        // Floored once, before every write, so the stamp and every segment
        // still share one instant — the session's own start, not the clock's.
        expect(body.endedAt).toBe(STARTED_ISO);
        expect(body.segments).toHaveLength(taskIds.length);
        expect(body.segments.map((segment) => segment.endedAt)).toEqual(
          taskIds.map(() => STARTED_ISO),
        );
        expect(body.segments.map(durationOf)).toEqual(taskIds.map(() => 0));
        expectNoInvertedInterval(body);
        expect(
          lastArg<{ data: { endedAt: Date } }>(db.txSessionUpdateMany).data
            .endedAt,
        ).toEqual(STARTED_AT);
      });
    }

    const MISMATCHES: { label: string; tasks: EndSessionInput["tasks"] }[] = [
      {
        label: "leaves one of the session's tasks unreported",
        tasks: [{ taskId: TASK_A, outcome: "DONE" }],
      },
      {
        label: "reports a task the session does not hold",
        tasks: [
          { taskId: TASK_A, outcome: "DONE" },
          { taskId: TASK_B, outcome: "DONE" },
          { taskId: TASK_C, outcome: "DONE" },
        ],
      },
      {
        // Same count, different members: the check is set equality and not a
        // length comparison, which this is the only case to prove.
        label: "swaps one of the session's tasks for another of this user's",
        tasks: [
          { taskId: TASK_A, outcome: "DONE" },
          { taskId: TASK_C, outcome: "DONE" },
        ],
      },
    ];

    for (const { label, tasks } of MISMATCHES) {
      it(`refuses an end that ${label}, before any write`, async () => {
        const { app, cookie } = await signedInApp();
        armEndableSession(SESSION_TASK_IDS, switchedChain());

        const response = await request(app)
          .post(END_PATH)
          .set("Cookie", cookie)
          .send({ tasks });

        // A 400 and not a 404: ending says how every task in the session
        // finished, so a list that is not that set is a client bug — the tasks
        // named may well all be this user's. Raised in the shape the validate
        // middleware would have, since only the stored rows know the set.
        expect(response.status).toBe(400);
        expect(response.body.error).toBe("Bad Request");
        expect(Object.keys(response.body.fields)).toEqual(["tasks"]);
        expect(response.body.fields.tasks).toBe(
          "Report an outcome for each of this session's tasks, and no others",
        );
        expectNoWrite();
        // And it stopped at the two reads: the session is still running, with
        // its segments as they were.
        expect(txCalls.map((call) => call.method)).toEqual([
          "session.findFirst",
          "sessionTask.findMany",
        ]);
        expect(segments).toEqual(switchedChain());
      });
    }

    it("refuses a repeated task id at the boundary, before any statement", async () => {
      const { app, cookie } = await signedInApp();
      armEndableSession(SESSION_TASK_IDS, switchedChain());

      const response = await request(app)
        .post(END_PATH)
        .set("Cookie", cookie)
        .send({
          tasks: [
            { taskId: TASK_A, outcome: "DONE" },
            { taskId: TASK_A, outcome: "PARTIAL" },
          ],
        } satisfies EndSessionInput);

      // Two outcomes for one task is not a request to resolve by picking one:
      // it dies at the validator, which is why the service's set check never
      // has to consider a duplicate.
      expect(response.status).toBe(400);
      expect(response.body.error).toBe("Validation failed");
      expect(Object.keys(response.body.fields)).toEqual(["tasks"]);
      expectNoWrite();
      expectNoSessionQuery();
    });

    it("refuses an outcome that is not one of the three", async () => {
      const { app, cookie } = await signedInApp();
      armEndableSession(SESSION_TASK_IDS, switchedChain());

      const response = await request(app)
        .post(END_PATH)
        .set("Cookie", cookie)
        .send({ tasks: [{ taskId: TASK_A, outcome: "SKIPPED" }] });

      expect(response.status).toBe(400);
      // Filed under the entry that is wrong, not the whole list.
      expect(Object.keys(response.body.fields)).toEqual(["tasks[0].outcome"]);
      expectNoSessionQuery();
    });

    it("refuses a body that reports on no tasks, before any statement", async () => {
      const { app, cookie } = await signedInApp();
      armEndableSession(SESSION_TASK_IDS, switchedChain());

      const response = await request(app)
        .post(END_PATH)
        .set("Cookie", cookie)
        .send({ tasks: [] });

      expect(response.status).toBe(400);
      expect(response.body.error).toBe("Validation failed");
      expect(Object.keys(response.body.fields)).toEqual(["tasks"]);
      expectNoSessionQuery();
    });

    it("refuses an end on a session that has already ended", async () => {
      const { app, cookie } = await signedInApp();
      armStoredSessionTasks(SESSION_TASK_IDS);
      segments = armStoredSegments(switchedChain());
      armStoredSession(sessionRow({ endedAt: ENDED_AT }));
      vi.setSystemTime(END_AT);

      const response = await request(app)
        .post(END_PATH)
        .set("Cookie", cookie)
        .send(reportAll(SESSION_TASK_IDS, "DONE"));

      expect(response.status).toBe(409);
      expect(response.body).toEqual({ error: "Conflict" });
      // The ended check runs ahead of everything else, so a finished session's
      // outcomes cannot be rewritten and its `endedAt` cannot be moved.
      expect(txCalls.map((call) => call.method)).toEqual(["session.findFirst"]);
      expectNoWrite();
    });

    it("refuses a second end of the same session", async () => {
      const { app, cookie } = await signedInApp();
      armEndableSession(SESSION_TASK_IDS, switchedChain());

      await request(app)
        .post(END_PATH)
        .set("Cookie", cookie)
        .send(reportAll(SESSION_TASK_IDS, "DONE"))
        .expect(200);

      // The stores keep what the first end wrote, so the second request is the
      // real thing a double-tapped "end session" button sends — not an arming
      // that says the session was already over.
      txCalls.length = 0;
      for (const spy of writeSpies()) {
        spy.mockClear();
      }

      const again = await request(app)
        .post(END_PATH)
        .set("Cookie", cookie)
        .send(reportAll(SESSION_TASK_IDS, "PARTIAL"));

      expect(again.status).toBe(409);
      expect(again.body).toEqual({ error: "Conflict" });
      expect(txCalls.map((call) => call.method)).toEqual(["session.findFirst"]);
      expectNoWrite();
      // And the first end's record stands: the retry did not overwrite the
      // outcomes with its own.
      expect(segments.filter((row) => row.endedAt === null)).toEqual([]);
    });

    it("answers 409 when the session ends between the read and the stamp", async () => {
      const { app, cookie } = await signedInApp();
      armEndableSession(SESSION_TASK_IDS, switchedChain());
      // The read saw a running session, and then the stamp matched nothing —
      // what another end committing in between looks like: the `where` carries
      // `endedAt: null` and Postgres re-evaluates it at the write.
      db.txSessionUpdateMany.mockResolvedValue({ count: 0 });

      const response = await request(app)
        .post(END_PATH)
        .set("Cookie", cookie)
        .send(reportAll(SESSION_TASK_IDS, "DONE"));

      expect(response.status).toBe(409);
      expect(response.body).toEqual({ error: "Conflict" });
      // The lost race stops at the stamp: the segments are never read, let
      // alone rewritten, and no outcome or status is written.
      expect(txCalls.map((call) => call.method)).toEqual([
        "session.findFirst",
        "sessionTask.findMany",
        "session.updateMany",
      ]);
      expect(db.txSessionSegmentFindMany).not.toHaveBeenCalled();
      expect(db.txSessionTaskUpdateMany).not.toHaveBeenCalled();
      expect(db.txTaskUpdateMany).not.toHaveBeenCalled();
      expect(segments).toEqual(switchedChain());
      expectNothingOutsideTransaction();
    });

    it("answers 409 when a switch beats the even split to the lone segment", async () => {
      const { app, cookie } = await signedInApp();
      armEndableSession(SESSION_TASK_IDS, runningOnA());
      // The delete matched nothing: a `switchTask` committing between the
      // segment read and here has closed that segment and opened a replacement
      // this split knows nothing about. Dropping it anyway would leave the
      // replacement open on a session that has ended.
      db.txSessionSegmentDeleteMany.mockResolvedValue({ count: 0 });

      const response = await request(app)
        .post(END_PATH)
        .set("Cookie", cookie)
        .send(reportAll(SESSION_TASK_IDS, "DONE"));

      expect(response.status).toBe(409);
      expect(response.body).toEqual({ error: "Conflict" });
      // The transaction stops at the delete, so the split is never written and
      // no outcome or status is either — and the `endedAt` the stamp wrote
      // rolls back with it, which is why the client's retry can end the session
      // for real.
      expect(txCalls.map((call) => call.method)).toEqual([
        "session.findFirst",
        "sessionTask.findMany",
        "session.updateMany",
        "sessionSegment.findMany",
        "sessionSegment.deleteMany",
      ]);
      expect(db.txSessionSegmentCreateMany).not.toHaveBeenCalled();
      expect(db.txSessionTaskUpdateMany).not.toHaveBeenCalled();
      expect(db.txTaskUpdateMany).not.toHaveBeenCalled();
      expectNothingOutsideTransaction();
    });

    it("answers 409 when a segment is still running after the close", async () => {
      const { app, cookie } = await signedInApp();
      armEndableSession([TASK_A], runningOnA());
      // The close matched nothing *and* the chain is still open — a row the
      // close was not addressed to, which is what a switch committing inside
      // this transaction's window leaves behind. The close's own count cannot
      // tell this from an already-closed chain, so it does not try: the
      // invariant probe is what refuses.
      db.txSessionSegmentUpdateMany.mockResolvedValue({ count: 0 });

      const response = await request(app)
        .post(END_PATH)
        .set("Cookie", cookie)
        .send(reportAll([TASK_A], "DONE"));

      // Same answer as the split's lost race: an ended session with a segment
      // nothing will ever close is the one outcome worth refusing for.
      expect(response.status).toBe(409);
      expect(response.body).toEqual({ error: "Conflict" });
      expect(txCalls.map((call) => call.method)).toEqual([
        "session.findFirst",
        "sessionTask.findMany",
        "session.updateMany",
        "sessionSegment.findMany",
        "sessionSegment.updateMany",
        "sessionSegment.findFirst",
      ]);
      expect(db.txSessionTaskUpdateMany).not.toHaveBeenCalled();
      expect(db.txTaskUpdateMany).not.toHaveBeenCalled();
    });

    it("answers 404 for a session id that matches no row of this user's", async () => {
      const { app, cookie } = await signedInApp();
      armEndableSession(SESSION_TASK_IDS, switchedChain());

      const response = await request(app)
        .post(`/api/sessions/${OTHER_SESSION_ID}/end`)
        .set("Cookie", cookie)
        .send(reportAll(SESSION_TASK_IDS, "DONE"));

      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: "Not Found" });
      expect(
        lastArg<{ where: Record<string, unknown> }>(db.txSessionFindFirst)
          .where,
      ).toEqual({ id: OTHER_SESSION_ID, userId: USER_ID });
      expect(txCalls.map((call) => call.method)).toEqual(["session.findFirst"]);
      expectNoWrite();
    });

    it("records an absent note as null rather than leaving it unset", async () => {
      const { app, cookie } = await signedInApp();
      armEndableSession(SESSION_TASK_IDS, switchedChain());

      const response = await request(app)
        .post(END_PATH)
        .set("Cookie", cookie)
        .send({
          tasks: [
            { taskId: TASK_A, outcome: "DONE" },
            { taskId: TASK_B, outcome: "PARTIAL", note: NOTE_A },
          ],
        } satisfies EndSessionInput);

      expect(response.status).toBe(200);
      // Written as `null`, not skipped: ending a session says what it says
      // about every task in it, including that there is no note this time — so
      // a note from an earlier end cannot survive as this session's.
      expect(
        nthArg<{ data: unknown }>(db.txSessionTaskUpdateMany, 0).data,
      ).toEqual({ outcome: "DONE", note: null });
      expect(
        nthArg<{ data: unknown }>(db.txSessionTaskUpdateMany, 1).data,
      ).toEqual({ outcome: "PARTIAL", note: NOTE_A });
      expect((response.body as EndedSessionDto).tasks).toEqual([
        recordedSessionTaskDto(TASK_A, "DONE"),
        recordedSessionTaskDto(TASK_B, "PARTIAL", NOTE_A),
      ]);
    });

    it("writes no task status at all when nothing in the session was started", async () => {
      const { app, cookie } = await signedInApp();
      armEndableSession(SESSION_TASK_IDS, switchedChain());

      const response = await request(app)
        .post(END_PATH)
        .set("Cookie", cookie)
        .send(reportAll(SESSION_TASK_IDS, "NOT_STARTED"));

      expect(response.status).toBe(200);
      // `NOT_STARTED` says nothing about the task that its own status does not
      // already say, so the task row is left exactly as it was — not written
      // back to `NOT_STARTED`, which would undo an earlier `IN_PROGRESS`.
      expect(db.txTaskUpdateMany).not.toHaveBeenCalled();
      // The session's own record is still written, though: that is where
      // "didn't get to it" lives.
      expect(db.txSessionTaskUpdateMany).toHaveBeenCalledTimes(2);
      expect((response.body as EndedSessionDto).tasks).toEqual([
        recordedSessionTaskDto(TASK_A, "NOT_STARTED"),
        recordedSessionTaskDto(TASK_B, "NOT_STARTED"),
      ]);
    });

    it("leaves the task of a NOT_STARTED outcome out of the status writes", async () => {
      const { app, cookie } = await signedInApp();
      armEndableSession([TASK_A, TASK_B, TASK_C], runningOnA());

      const response = await request(app)
        .post(END_PATH)
        .set("Cookie", cookie)
        .send({
          tasks: [
            { taskId: TASK_A, outcome: "DONE" },
            { taskId: TASK_B, outcome: "NOT_STARTED" },
            { taskId: TASK_C, outcome: "NOT_STARTED" },
          ],
        } satisfies EndSessionInput);

      expect(response.status).toBe(200);
      expect(db.txTaskUpdateMany).toHaveBeenCalledTimes(1);
      expect(lastArg(db.txTaskUpdateMany)).toEqual({
        where: { id: { in: [TASK_A] }, userId: USER_ID, status: OPEN_ONLY },
        data: { status: "DONE" },
      });
    });

    it("groups the ids by the status they take, one statement per group", async () => {
      const { app, cookie } = await signedInApp();
      armEndableSession([TASK_A, TASK_B, TASK_C], runningOnA());

      const response = await request(app)
        .post(END_PATH)
        .set("Cookie", cookie)
        .send({
          tasks: [
            { taskId: TASK_A, outcome: "DONE" },
            { taskId: TASK_C, outcome: "PARTIAL" },
            { taskId: TASK_B, outcome: "DONE" },
          ],
        } satisfies EndSessionInput);

      expect(response.status).toBe(200);
      // Two statements for three tasks: one `in` list per status, in request
      // order inside each group.
      expect(db.txTaskUpdateMany).toHaveBeenCalledTimes(2);
      expect(nthArg(db.txTaskUpdateMany, 0)).toEqual({
        where: {
          id: { in: [TASK_A, TASK_B] },
          userId: USER_ID,
          status: OPEN_ONLY,
        },
        data: { status: "DONE" },
      });
      expect(nthArg(db.txTaskUpdateMany, 1)).toEqual({
        where: { id: { in: [TASK_C] }, userId: USER_ID, status: OPEN_ONLY },
        data: { status: "IN_PROGRESS" },
      });
    });

    for (const outcome of ["DONE", "PARTIAL"] as const) {
      it(`leaves a task dropped mid-session DROPPED when its outcome is ${outcome}`, async () => {
        const { app, cookie } = await signedInApp();
        armEndableSession(SESSION_TASK_IDS, switchedChain());
        // `TASK_A` was dropped while the session ran — what a delete does to a
        // task with session history. The store applies the write the way
        // Postgres would: only to rows the `where` matches, status included.
        const statuses = new Map<string, TaskStatus>([
          [TASK_A, "DROPPED"],
          [TASK_B, "IN_PROGRESS"],
        ]);
        db.txTaskUpdateMany.mockImplementation(
          ({
            where,
            data,
          }: {
            where: {
              id: { in: string[] };
              userId: string;
              status?: { in: TaskStatus[] };
            };
            data: { status: TaskStatus };
          }) => {
            const matched =
              where.userId === USER_ID
                ? where.id.in.filter((id) => {
                    const status = statuses.get(id);

                    return (
                      status !== undefined &&
                      (where.status === undefined ||
                        where.status.in.includes(status))
                    );
                  })
                : [];
            for (const id of matched) {
              statuses.set(id, data.status);
            }

            return Promise.resolve({ count: matched.length });
          },
        );

        const response = await request(app)
          .post(END_PATH)
          .set("Cookie", cookie)
          .send({
            tasks: [
              { taskId: TASK_A, outcome, note: NOTE_A },
              { taskId: TASK_B, outcome },
            ],
          } satisfies EndSessionInput);

        // The session ends normally with the dropped task in its outcome set,
        // and what was said about it is recorded on the session's own row.
        expect(response.status).toBe(200);
        expect((response.body as EndedSessionDto).tasks).toEqual([
          recordedSessionTaskDto(TASK_A, outcome, NOTE_A),
          recordedSessionTaskDto(TASK_B, outcome),
        ]);
        expect(nthArg(db.txSessionTaskUpdateMany, 0)).toEqual({
          where: {
            sessionId: SESSION_ID,
            taskId: TASK_A,
            session: { userId: USER_ID },
          },
          data: { outcome, note: NOTE_A },
        });

        // But the outcome does not re-open it: the status write is gated on
        // the task still being open, so the dropped one is skipped while the
        // open one beside it in the same statement is settled.
        expect(lastArg(db.txTaskUpdateMany)).toEqual({
          where: {
            id: { in: [TASK_A, TASK_B] },
            userId: USER_ID,
            status: OPEN_ONLY,
          },
          data: { status: outcome === "DONE" ? "DONE" : "IN_PROGRESS" },
        });
        expect(statuses.get(TASK_A)).toBe("DROPPED");
        expect(statuses.get(TASK_B)).toBe(
          outcome === "DONE" ? "DONE" : "IN_PROGRESS",
        );
      });
    }

    it("validates the id ahead of the body", async () => {
      const { app, cookie } = await signedInApp();

      const response = await request(app)
        .post("/api/sessions/not a cuid/end")
        .set("Cookie", cookie)
        .send({ tasks: [] });

      // Both are invalid; only the id is reported, which is what proves the
      // param validator ran first and short-circuited.
      expect(response.status).toBe(400);
      expect(Object.keys(response.body.fields)).toEqual(["id"]);
      expectNoSessionQuery();
    });
  });

  describe("reading the last auto-closed session", () => {
    const LAST_AUTO_CLOSED_PATH = "/api/sessions/last-auto-closed";

    /** The session the rollover closed: every task of it without an outcome. */
    const AUTO_CLOSED_ID = "session-cuid-m9t4-auto";
    /** One the user ended, so each of its tasks carries an outcome. */
    const USER_ENDED_ID = "session-cuid-m9t4-ended";
    const OPEN_ID = "session-cuid-m9t4-open";

    const AUTO_STARTED_ISO = "2026-11-14T22:00:00.000Z";
    const AUTO_ENDED_ISO = "2026-11-14T22:50:00.000Z";
    const USER_ENDED_ISO = "2026-11-15T10:00:00.000Z";

    /** A stored session with what the rows the service selects do not carry. */
    interface StoredSession {
      row: SessionRow;
      userId: string;
      tasks: SessionTaskRow[];
    }

    function stored(
      id: string,
      endedAt: string | null,
      tasks: SessionTaskRow[],
      overrides: Partial<SessionRow> & { userId?: string } = {},
    ): StoredSession {
      const { userId = USER_ID, ...row } = overrides;

      return {
        row: sessionRow({
          id,
          startedAt: new Date(AUTO_STARTED_ISO),
          endedAt: endedAt === null ? null : new Date(endedAt),
          ...row,
        }),
        userId,
        tasks,
      };
    }

    const unrecorded = (id: string): SessionTaskRow => sessionTaskRow(id);
    const recorded = (id: string, outcome: TaskOutcome): SessionTaskRow => ({
      ...sessionTaskRow(id),
      outcome,
    });

    /**
     * Arms the two statements the read issues against a set of stored
     * sessions. Both doubles answer the `where` they are handed the way
     * Postgres would — the user, the `endedAt` filter, the order — so a read
     * that dropped its scope, forgot the "ended" filter or sorted on the wrong
     * column answers with a different session rather than only failing an
     * argument assertion.
     */
    function armSessions(sessions: StoredSession[]): void {
      db.txSessionFindFirst.mockImplementation(
        ({
          where,
          orderBy,
        }: {
          where: { userId?: string; id?: string; endedAt?: unknown };
          orderBy?: unknown;
        }) => {
          const wantsEnded =
            typeof where.endedAt === "object" && where.endedAt !== null;
          const matched = sessions.filter(
            (entry) =>
              entry.userId === where.userId &&
              (where.id === undefined || entry.row.id === where.id) &&
              (where.endedAt === undefined ||
                (wantsEnded
                  ? entry.row.endedAt !== null
                  : entry.row.endedAt === null)),
          );
          const byEndedAt = (JSON.stringify(orderBy) ?? "").includes(
            '"endedAt":"desc"',
          );
          const ordered = byEndedAt
            ? [...matched].sort(
                (left, right) =>
                  (right.row.endedAt?.getTime() ?? 0) -
                    (left.row.endedAt?.getTime() ?? 0) ||
                  right.row.id.localeCompare(left.row.id),
              )
            : matched;

          return Promise.resolve(ordered[0]?.row ?? null);
        },
      );
      db.txSessionTaskFindMany.mockImplementation(
        ({
          where,
        }: {
          where: { sessionId: string; session: { userId: string } };
        }) => {
          const match = sessions.find(
            (entry) =>
              entry.row.id === where.sessionId &&
              entry.userId === where.session.userId,
          );

          return Promise.resolve(match?.tasks ?? []);
        },
      );
    }

    it("answers the latest ended session when none of its tasks has an outcome", async () => {
      const { app, cookie } = await signedInApp();
      armSessions([
        stored(AUTO_CLOSED_ID, AUTO_ENDED_ISO, [
          unrecorded(TASK_B),
          unrecorded(TASK_A),
        ]),
      ]);

      const response = await request(app)
        .get(LAST_AUTO_CLOSED_PATH)
        .set("Cookie", cookie);

      expect(response.status).toBe(200);
      expect(response.headers["content-type"]).toMatch(/application\/json/);
      // Spelled out: the whole of the wire shape, and nothing an edit would
      // need — no outcome, note, project, estimate or segment. The tasks come
      // in the order the store returned them, which is the session's own.
      expect(response.body).toEqual({
        id: AUTO_CLOSED_ID,
        plannedMin: PLANNED_MIN,
        startedAt: AUTO_STARTED_ISO,
        endedAt: AUTO_ENDED_ISO,
        tasks: [
          { taskId: TASK_B, title: "Dice the shallots" },
          { taskId: TASK_A, title: "Sharpen the knives" },
        ],
      } satisfies AutoClosedSessionDto);

      // Two statements on one transaction client, and nothing written.
      expect(txCalls.map((call) => call.method)).toEqual([
        "session.findFirst",
        "sessionTask.findMany",
      ]);
      expect(new Set(txCalls.map((call) => call.tx)).size).toBe(1);
      expectNothingOutsideTransaction();
      expectNoWrite();

      // "The most recent ended session of this user's", in full.
      const probe = nthArg<{ where: unknown; orderBy: unknown }>(
        db.txSessionFindFirst,
        0,
      );
      expect(probe.where).toEqual({
        userId: USER_ID,
        endedAt: { not: null },
      });
      expect(probe.orderBy).toEqual([{ endedAt: "desc" }, { id: "desc" }]);

      const tasks = nthArg<{ where: unknown; orderBy: unknown }>(
        db.txSessionTaskFindMany,
        0,
      );
      expect(tasks.where).toEqual({
        sessionId: AUTO_CLOSED_ID,
        session: { userId: USER_ID },
      });
      expect(tasks.orderBy).toEqual([{ createdAt: "asc" }, { taskId: "asc" }]);
    });

    it("still names a task that has been dropped since", async () => {
      const { app, cookie } = await signedInApp();
      const dropped: SessionTaskRow = {
        ...unrecorded(TASK_A),
        task: { ...taskRowOf(TASK_A), status: "DROPPED" },
      };
      armSessions([stored(AUTO_CLOSED_ID, AUTO_ENDED_ISO, [dropped])]);

      const response = await request(app)
        .get(LAST_AUTO_CLOSED_PATH)
        .set("Cookie", cookie)
        .expect(200);

      expect((response.body as AutoClosedSessionDto).tasks).toEqual([
        { taskId: TASK_A, title: "Sharpen the knives" },
      ]);
    });

    it("answers 204 when the latest ended session was ended by the user, even behind an older auto-closed one", async () => {
      const { app, cookie } = await signedInApp();
      armSessions([
        stored(AUTO_CLOSED_ID, AUTO_ENDED_ISO, [unrecorded(TASK_A)]),
        stored(USER_ENDED_ID, USER_ENDED_ISO, [
          recorded(TASK_A, "DONE"),
          recorded(TASK_B, "NOT_STARTED"),
        ]),
      ]);

      const response = await request(app)
        .get(LAST_AUTO_CLOSED_PATH)
        .set("Cookie", cookie);

      expect(response.status).toBe(204);
      expect(response.text).toBe("");
      // The older session was never read: only the latest one's tasks were.
      expect(
        nthArg<{ where: { sessionId: string } }>(db.txSessionTaskFindMany, 0)
          .where.sessionId,
      ).toBe(USER_ENDED_ID);
      expect(db.txSessionTaskFindMany).toHaveBeenCalledTimes(1);
    });

    it("answers 204 when only some of the latest session's tasks are without an outcome", async () => {
      const { app, cookie } = await signedInApp();
      armSessions([
        stored(USER_ENDED_ID, USER_ENDED_ISO, [
          unrecorded(TASK_A),
          recorded(TASK_B, "PARTIAL"),
        ]),
      ]);

      await request(app)
        .get(LAST_AUTO_CLOSED_PATH)
        .set("Cookie", cookie)
        .expect(204);
    });

    it("answers 204 when no session has ever ended", async () => {
      const { app, cookie } = await signedInApp();
      armSessions([]);

      const response = await request(app)
        .get(LAST_AUTO_CLOSED_PATH)
        .set("Cookie", cookie);

      expect(response.status).toBe(204);
      // Nothing to read the tasks of.
      expect(db.txSessionTaskFindMany).not.toHaveBeenCalled();
      expectNoWrite();
    });

    it("answers 204 for an ended session that holds no tasks at all", async () => {
      const { app, cookie } = await signedInApp();
      armSessions([stored(AUTO_CLOSED_ID, AUTO_ENDED_ISO, [])]);

      await request(app)
        .get(LAST_AUTO_CLOSED_PATH)
        .set("Cookie", cookie)
        .expect(204);
    });

    it("ignores a session that is still open and reports the auto-closed one behind it", async () => {
      const { app, cookie } = await signedInApp();
      armSessions([
        // Open, started after the other ended, tasks without outcomes — as a
        // running session's always are. It is not "ended", so it is not what
        // this read is about.
        stored(OPEN_ID, null, [unrecorded(TASK_C)], {
          startedAt: new Date(USER_ENDED_ISO),
        }),
        stored(AUTO_CLOSED_ID, AUTO_ENDED_ISO, [unrecorded(TASK_A)]),
      ]);

      const response = await request(app)
        .get(LAST_AUTO_CLOSED_PATH)
        .set("Cookie", cookie)
        .expect(200);

      expect((response.body as AutoClosedSessionDto).id).toBe(AUTO_CLOSED_ID);
      expect((response.body as AutoClosedSessionDto).tasks).toEqual([
        { taskId: TASK_A, title: "Sharpen the knives" },
      ]);
    });

    it("never reports another user's auto-closed session", async () => {
      const { app, cookie } = await signedInApp();
      armSessions([
        stored(OTHER_SESSION_ID, USER_ENDED_ISO, [unrecorded(TASK_A)], {
          userId: OTHER_USER_ID,
        }),
      ]);

      const response = await request(app)
        .get(LAST_AUTO_CLOSED_PATH)
        .set("Cookie", cookie);

      // A real, auto-closed row, later than anything of this user's: it is the
      // `userId` in the `where` that makes it unreachable.
      expect(response.status).toBe(204);
      expect(response.text).not.toContain(OTHER_SESSION_ID);
    });

    it("scopes every statement of the read to the signed-in user", async () => {
      const { app, cookie } = await signedInApp();
      armSessions([
        stored(OTHER_SESSION_ID, USER_ENDED_ISO, [unrecorded(TASK_B)], {
          userId: OTHER_USER_ID,
        }),
        stored(AUTO_CLOSED_ID, AUTO_ENDED_ISO, [unrecorded(TASK_A)]),
      ]);

      const response = await request(app)
        .get(LAST_AUTO_CLOSED_PATH)
        .set("Cookie", cookie)
        .expect(200);

      expect((response.body as AutoClosedSessionDto).id).toBe(AUTO_CLOSED_ID);
      expect(txCalls).toHaveLength(2);
      for (const call of txCalls) {
        expectScopedToUser(call, AUTO_CLOSED_ID);
      }
    });

    it("is its own route, never a session id", async () => {
      const { app, cookie } = await signedInApp();
      armSessions([
        stored(AUTO_CLOSED_ID, AUTO_ENDED_ISO, [unrecorded(TASK_A)]),
      ]);

      await request(app)
        .get(LAST_AUTO_CLOSED_PATH)
        .set("Cookie", cookie)
        .expect(200);

      // No statement was handed the path segment as an id — on a session or
      // on a child row.
      for (const call of txCalls) {
        expect(call.args.where?.id, call.method).toBeUndefined();
        expect(call.args.where?.sessionId, call.method).not.toBe(
          "last-auto-closed",
        );
      }

      // And the `/:id` routes are still themselves: the literal segment under
      // their methods is an id like any other, matching no session.
      txCalls.length = 0;
      const patched = await request(app)
        .patch(LAST_AUTO_CLOSED_PATH)
        .set("Cookie", cookie)
        .send({ plannedMin: EXTENDED_MIN });
      expect(patched.status).toBe(404);
      expectNoWrite();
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
          // Open on purpose: the 404 these tests expect can then only come
          // from ownership, never from the status gate.
          status: "TODO",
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

    it("refuses an end on another user's session id as a 404", async () => {
      const { app, cookie } = await signedInApp();

      const response = await request(app)
        .post(`/api/sessions/${OTHER_SESSION_ID}/end`)
        .set("Cookie", cookie)
        .send({ tasks: [{ taskId: TASK_A, outcome: "DONE" }] });

      // The other user's session is a real, running row — it is the `userId` in
      // the `where` that makes it unreachable, and unreachable reads as absent.
      // Nothing of theirs is stamped, closed or settled.
      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: "Not Found" });
      expect(lastArg<SessionWhere>(db.txSessionFindFirst).where).toEqual({
        id: OTHER_SESSION_ID,
        userId: USER_ID,
      });
      expectNoWrite();
    });

    it("refuses an end reporting another user's task id without writing", async () => {
      const { app, cookie } = await signedInApp();
      armStoredSessionTasks(SESSION_TASK_IDS);
      armStoredSegments([]);
      armStoredSession();

      const response = await request(app)
        .post(`/api/sessions/${SESSION_ID}/end`)
        .set("Cookie", cookie)
        .send({
          tasks: [
            { taskId: TASK_A, outcome: "DONE" },
            { taskId: OTHER_TASK_ID, outcome: "DONE" },
          ],
        });

      // A foreign task id is just a task this session does not hold: the same
      // 400 as one of this user's own, and refused before the first write —
      // so it never reaches the grouped `Task` status update.
      expect(response.status).toBe(400);
      expect(Object.keys(response.body.fields)).toEqual(["tasks"]);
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

    it("never quotes another user's note as where this user left off", async () => {
      const { app, cookie } = await signedInApp();
      // A note another user wrote against the same task id, in a session of
      // theirs that is properly ended — the one row the lookup's relation scope
      // is the only thing standing between. The double answers the `where` it is
      // given, so a lookup scoped by `taskId` alone would leak it here.
      armActiveRead({
        taskIds: [TASK_A],
        priorNotes: [
          priorNote(TASK_A, FOREIGN_NOTE, {
            sessionId: OTHER_SESSION_ID,
            sessionUserId: OTHER_USER_ID,
            sessionEndedAt: LATER_ENDED_AT,
          }),
        ],
      });

      const response = await request(app)
        .get("/api/sessions/active")
        .set("Cookie", cookie)
        .expect(200);

      expect((response.body as ActiveSessionDto).tasks).toEqual([
        resumedSessionTaskDto(TASK_A, null),
      ]);
      expect(response.text).not.toContain(FOREIGN_NOTE);
      // And the scope is on the relation, which is this model's only route to a
      // user: `SessionTask` has no `userId` column of its own.
      expect(
        nthArg<{ where: { session: unknown } }>(db.txSessionTaskFindMany, 1)
          .where.session,
      ).toEqual({ userId: USER_ID, endedAt: { not: null } });
    });

    it("scopes every statement of an active-session read to the signed-in user", async () => {
      const { app, cookie } = await signedInApp();
      armActiveRead({
        taskIds: [TASK_A, TASK_B],
        priorNotes: [priorNote(TASK_A, EARLIER_NOTE)],
      });

      await request(app)
        .get("/api/sessions/active")
        .set("Cookie", cookie)
        .expect(200);

      // Four statements, including the prior-note lookup — the one statement
      // scoped away from the session id rather than to it, which the sweep
      // covers through `isPriorNoteWhere`.
      expect(txCalls).toHaveLength(4);
      for (const call of txCalls) {
        expectScopedToUser(call, SESSION_ID);
      }
      expect(
        txCalls.filter(
          (call) =>
            call.method === "sessionTask.findMany" &&
            isPriorNoteWhere(call.args.where),
        ),
      ).toHaveLength(1);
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

    it("scopes every statement of an end to the signed-in user", async () => {
      const { app, cookie } = await signedInApp();
      // The stateful stores, so the end gets as far as the read-back: the
      // block's own doubles answer a running session forever, and
      // `readEndedSession` would (rightly) 409 on one.
      armStoredSession();
      armStoredSessionTasks(SESSION_TASK_IDS);
      armStoredSegments([
        {
          id: SEGMENT_ID,
          taskId: TASK_A,
          startedAt: STARTED_AT,
          endedAt: null,
        },
      ]);
      vi.setSystemTime(END_AT);

      await request(app)
        .post(`/api/sessions/${SESSION_ID}/end`)
        .set("Cookie", cookie)
        .send({
          tasks: [
            { taskId: TASK_A, outcome: "DONE" },
            { taskId: TASK_B, outcome: "DONE" },
          ],
        })
        .expect(200);

      // Thirteen statements, including all five writes an end can make — the
      // stamp, the split's delete and create, the outcome writes and the task
      // status update — and the invariant probe. The child tables are reached
      // through `session: { userId }` because they have no `userId` column of
      // their own; the `Task` write has one, and names it beside the ids.
      expect(txCalls).toHaveLength(13);
      for (const call of txCalls) {
        expectScopedToUser(call, SESSION_ID);
      }
      expect(
        lastArg<{ where: { userId: string } }>(db.txTaskUpdateMany).where
          .userId,
      ).toBe(USER_ID);
      expect(
        lastArg<{ where: { session: { userId: string } } }>(
          db.txSessionSegmentDeleteMany,
        ).where.session.userId,
      ).toBe(USER_ID);
    });
  });

  describe("the auth gate", () => {
    it("refuses an unauthenticated active-session read before any service code runs", async () => {
      const response = await request(buildApp()).get("/api/sessions/active");

      // A 401 and not the 204 of "nothing running": the signed-out answer must
      // not read like an empty day.
      expect(response.status).toBe(401);
      expect(response.headers["content-type"]).toMatch(/application\/json/);
      expect(response.body).toEqual({ error: "Unauthorized" });
      expect(db.findUnique).not.toHaveBeenCalled();
      expectNoSessionQuery();
    });

    it("refuses an unauthenticated last-auto-closed read before any service code runs", async () => {
      const response = await request(buildApp()).get(
        "/api/sessions/last-auto-closed",
      );

      // A 401 and not the 204 of "nothing to report".
      expect(response.status).toBe(401);
      expect(response.headers["content-type"]).toMatch(/application\/json/);
      expect(response.body).toEqual({ error: "Unauthorized" });
      expect(db.findUnique).not.toHaveBeenCalled();
      expectNoSessionQuery();
    });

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

    it("refuses an unauthenticated end before any service code runs", async () => {
      const response = await request(buildApp())
        .post(`/api/sessions/${SESSION_ID}/end`)
        .send({ tasks: [{ taskId: TASK_A, outcome: "DONE" }] });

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
