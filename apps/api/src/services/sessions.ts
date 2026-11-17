// Session persistence — the only module that reads or writes a `Session`,
// `SessionTask` or `SessionSegment` row. Every statement carries the user, the
// same way `services/tasks.ts` does: the two `Session` statements keyed by `id`
// also name `userId`, so a foreign session is indistinguishable from a missing
// one (404, never 403), and the child tables — which have no `userId` column of
// their own — reach it through `session: { userId }` rather than trusting a
// `sessionId` the request supplied.
//
// Nothing leaves this module as a Prisma row: the mappers below turn the three
// selects into the shared session DTOs, so a column added to the schema does not
// silently join the wire shape.
import { prisma } from "@mise/db";
import type {
  ActiveSessionDto,
  ExtendSessionInput,
  SessionSegmentDto,
  SessionTaskDto,
  StartSessionInput,
  SwitchTaskInput,
} from "@mise/shared";

import { AppError } from "../errors.js";

/**
 * The `Session` columns this module reads: the three `ActiveSessionDto` carries,
 * plus `endedAt` — the gate every write checks and the only one of the four that
 * never reaches the wire, since an active session's is null by definition.
 * Derived from the DTO so the two cannot drift.
 */
type SessionRow = Omit<
  ActiveSessionDto,
  "startedAt" | "tasks" | "openSegment"
> & {
  startedAt: Date;
  endedAt: Date | null;
};

/**
 * Guarded the way `TASK_SELECT` in `services/tasks.ts` is: a field added to
 * `SessionRow` fails to compile here until it is selected, and a key that is not
 * one of its fields is rejected as an excess property.
 */
const SESSION_SELECT = {
  id: true,
  plannedMin: true,
  startedAt: true,
  endedAt: true,
} satisfies Record<keyof SessionRow, true>;

type SessionSelect = typeof SESSION_SELECT;

/**
 * The task row behind a `SessionTaskDto`: the four fields the DTO carries from
 * the task, plus the `id` it is keyed by (`taskId` on the wire). The task is
 * read at every session read rather than snapshotted at start — see
 * `SessionTaskDto` in `@mise/shared`.
 */
type TaskRow = { id: string } & Pick<
  SessionTaskDto,
  "title" | "project" | "estimateMin" | "priority"
>;

const TASK_SELECT = {
  id: true,
  title: true,
  project: true,
  estimateMin: true,
  priority: true,
} satisfies Record<keyof TaskRow, true>;

type TaskSelect = typeof TASK_SELECT;

/** The two `SessionTask` columns the DTO carries, both written only at end. */
type StoredSessionTask = Pick<SessionTaskDto, "outcome" | "note">;

/**
 * A just-created `SessionTask`. Both columns are recorded when the session ends,
 * so a running session's are null by construction — which is why `startSession`
 * does not read back the rows it just wrote to report them.
 */
const UNRECORDED: StoredSessionTask = { outcome: null, note: null };

/** A `SessionTask` with the task it points at, as one joined read returns it. */
type SessionTaskRow = StoredSessionTask & { taskId: string; task: TaskRow };

/**
 * The join is in the select on purpose: the task fields the DTO carries come
 * back with the `SessionTask` row instead of one task query per entry.
 */
const SESSION_TASK_SELECT = {
  taskId: true,
  outcome: true,
  note: true,
  task: { select: TASK_SELECT },
} satisfies Record<keyof SessionTaskRow, true | { select: TaskSelect }>;

type SessionTaskSelect = typeof SESSION_TASK_SELECT;

/** A segment as `SEGMENT_SELECT` returns it — the DTO with `Date` timestamps. */
type SegmentRow = Omit<SessionSegmentDto, "startedAt" | "endedAt"> & {
  startedAt: Date;
  endedAt: Date | null;
};

const SEGMENT_SELECT = {
  id: true,
  taskId: true,
  startedAt: true,
  endedAt: true,
} satisfies Record<keyof SessionSegmentDto, true>;

type SegmentSelect = typeof SEGMENT_SELECT;

type SortDirection = "asc";

/**
 * The order a session's tasks come back in. `SessionTask` has no order column,
 * and the rows are written by one `createMany` — so every row takes the same
 * transaction timestamp and `createdAt` alone would leave the whole list to
 * whatever order Postgres chose, reshuffling between requests. `taskId` is the
 * tiebreak that makes a re-read stable. The order the user picked the tasks in
 * survives only in the response `startSession` builds in memory; recovering it
 * later would need a column, which M4-T2 deliberately did not add.
 */
const SESSION_TASK_ORDER_BY: {
  createdAt?: SortDirection;
  taskId?: SortDirection;
}[] = [{ createdAt: "asc" }, { taskId: "asc" }];

/** `userId` spelled as required, so no `where` in this module can omit it. */
interface UserScope {
  userId: string;
}

/** One session, addressed by the `[id, userId]` pair rather than by id. */
interface SessionScope extends UserScope {
  id: string;
}

/**
 * A child row's scope: its session, and — through the relation — the user that
 * session belongs to. `SessionTask` and `SessionSegment` carry no `userId`
 * column, so this is what keeps them from being addressable by `sessionId`
 * alone.
 */
interface SessionChildScope {
  sessionId: string;
  session: UserScope;
}

/*
 * The per-statement argument shapes. Every one is a `type` alias and not an
 * `interface` — unlike `services/tasks.ts`, and deliberately: Prisma's methods
 * are generic over their arguments, and TypeScript recovers that type argument
 * only from an anonymous object type (a `type` alias or an inline literal).
 * Declared as an `interface`, the inference silently falls back to the model's
 * default payload — every scalar column, no relation — which `findSessionTasks`
 * cannot live with, since the task it joins would vanish from the row type, and
 * which quietly loosens the rest (a default payload is a superset of these
 * selects, so it satisfies the row types without ever being checked against
 * them).
 */

/**
 * A session read: either one session by the `[id, userId]` pair, or this user's
 * open session. The union is what keeps a bare `{ userId }` read out — every
 * read names which session it means — while leaving `findFirst` a single
 * signature, which it has to be: a generic method is not assignable to an
 * overloaded (or union-argument) one, so a second signature for the
 * open-session probe does not typecheck. The probe therefore shares this
 * `select` and ignores three of the four columns; a `select: { id: true }`
 * would cost that second signature.
 */
type FindSessionArgs = {
  where: UserScope & ({ id: string } | { endedAt: null });
  select: SessionSelect;
};

type CreateSessionArgs = {
  data: UserScope & { plannedMin: number; startedAt: Date };
  select: SessionSelect;
};

type UpdateSessionArgs = {
  where: SessionScope & { endedAt: null };
  data: { plannedMin: number };
};

type FindTasksArgs = {
  where: UserScope & { id: { in: string[] } };
  select: TaskSelect;
};

type FindSessionTasksArgs = {
  where: SessionChildScope;
  orderBy: typeof SESSION_TASK_ORDER_BY;
  select: SessionTaskSelect;
};

type CreateSessionTasksArgs = {
  data: { sessionId: string; taskId: string }[];
};

/**
 * "Is this task one of that session's?" — the membership probe `switchTask`
 * runs. Only the answer is wanted, so the `select` is the key column alone: the
 * task's own fields reach the response through the full read at the end, and a
 * probe that selected them would be a second shape for the same question.
 */
type ProbeSessionTaskArgs = {
  where: SessionChildScope & { taskId: string };
  select: { taskId: true };
};

type FindOpenSegmentArgs = {
  where: SessionChildScope & { endedAt: null };
  select: SegmentSelect;
};

type CreateSegmentArgs = {
  data: { sessionId: string; taskId: string; startedAt: Date };
  select: SegmentSelect;
};

/**
 * Closing one segment, addressed by its id *and* re-stating every condition the
 * read that found it relied on: the session it belongs to, that session's user
 * and that the segment — and the session — is still open. See `switchTask` for
 * why the gates are repeated here rather than trusted from the read.
 */
type CloseSegmentArgs = {
  where: SessionChildScope & {
    id: string;
    endedAt: null;
    session: UserScope & { endedAt: null };
  };
  data: { endedAt: Date };
};

/**
 * The statements this module issues inside its transactions. Narrowed to those
 * ten so a transaction callback cannot reach for a client that is not the
 * transactional one.
 */
export interface SessionTransactionClient {
  session: {
    findFirst: (args: FindSessionArgs) => Promise<SessionRow | null>;
    create: (args: CreateSessionArgs) => Promise<SessionRow>;
    updateMany: (args: UpdateSessionArgs) => Promise<{ count: number }>;
  };
  sessionTask: {
    findFirst: (
      args: ProbeSessionTaskArgs,
    ) => Promise<{ taskId: string } | null>;
    findMany: (args: FindSessionTasksArgs) => Promise<SessionTaskRow[]>;
    createMany: (args: CreateSessionTasksArgs) => Promise<{ count: number }>;
  };
  sessionSegment: {
    findFirst: (args: FindOpenSegmentArgs) => Promise<SegmentRow | null>;
    create: (args: CreateSegmentArgs) => Promise<SegmentRow>;
    updateMany: (args: CloseSegmentArgs) => Promise<{ count: number }>;
  };
  task: {
    findMany: (args: FindTasksArgs) => Promise<TaskRow[]>;
  };
}

/**
 * The slice of the Prisma client used here, narrowed to the statements this
 * module issues so a test can pass a double instead of a database. The shared
 * singleton is the default argument; nothing here constructs a client. Every
 * write below is a transaction, so the statements live on the transactional
 * client only.
 */
export interface SessionClient {
  $transaction: <T>(
    run: (tx: SessionTransactionClient) => Promise<T>,
  ) => Promise<T>;
}

/**
 * What an id that matched no row of this user's gets — a session id, or a task
 * id named in a start request. Worded exactly like the path-less 404
 * (`middleware/notFound.ts`), as in `services/tasks.ts`, so someone else's row
 * reads the same as one that never existed.
 */
function notFound(): AppError {
  return new AppError(404, "Not Found");
}

/**
 * What a request that is fine in itself but wrong for the state it arrived in
 * gets: a second session while one is open, or an extend on a session that has
 * already ended. No detail — the client's next read of the active session is
 * what tells it which of the two happened.
 */
function conflict(): AppError {
  return new AppError(409, "Conflict");
}

/**
 * A 400 raised here rather than at the boundary, because the reason is in the
 * stored row and not in the request. `fields` is filled so the body matches the
 * shape `middleware/validate.ts` produces, and the client can put the message
 * next to the input that caused it.
 */
function badRequest(field: string, message: string): AppError {
  return new AppError(400, "Bad Request", { [field]: message });
}

/** Field by field, never a spread: the DTO is the contract, not the row. */
function toSessionTaskDto(
  task: TaskRow,
  stored: StoredSessionTask,
): SessionTaskDto {
  return {
    taskId: task.id,
    title: task.title,
    project: task.project,
    estimateMin: task.estimateMin,
    priority: task.priority,
    outcome: stored.outcome,
    note: stored.note,
    // The most recent *prior* session's note for this task. Always null here:
    // the lookup that fills it lands in M4-T5.
    lastNote: null,
  };
}

function toSegmentDto(row: SegmentRow): SessionSegmentDto {
  return {
    id: row.id,
    taskId: row.taskId,
    startedAt: row.startedAt.toISOString(),
    endedAt: row.endedAt === null ? null : row.endedAt.toISOString(),
  };
}

function toActiveSessionDto(
  session: SessionRow,
  tasks: SessionTaskDto[],
  openSegment: SegmentRow | null,
): ActiveSessionDto {
  return {
    id: session.id,
    plannedMin: session.plannedMin,
    startedAt: session.startedAt.toISOString(),
    tasks,
    openSegment: openSegment === null ? null : toSegmentDto(openSegment),
  };
}

/**
 * Reads a stored session and everything `ActiveSessionDto` carries. Three
 * statements, all inside the caller's transaction, so the tasks and the segment
 * are the ones that session had at the instant the session row was read.
 */
async function readActiveSession(
  tx: SessionTransactionClient,
  userId: string,
  sessionId: string,
): Promise<ActiveSessionDto> {
  const session = await tx.session.findFirst({
    where: { id: sessionId, userId },
    select: SESSION_SELECT,
  });
  if (session === null) {
    throw notFound();
  }

  const taskRows = await tx.sessionTask.findMany({
    where: { sessionId, session: { userId } },
    orderBy: SESSION_TASK_ORDER_BY,
    select: SESSION_TASK_SELECT,
  });

  const openSegment = await tx.sessionSegment.findFirst({
    where: { sessionId, endedAt: null, session: { userId } },
    select: SEGMENT_SELECT,
  });

  return toActiveSessionDto(
    session,
    taskRows.map((row) => toSessionTaskDto(row.task, row)),
    openSegment,
  );
}

/**
 * Starts a session over the given tasks and opens its first segment on the first
 * of them. One transaction, so a request that is refused writes nothing at all.
 *
 * The order inside it is the point. The tasks are read and counted first: a
 * `taskId` that is not this user's fails the whole request before any row is
 * created, and that same read is what supplies the title, project, estimate and
 * priority of the response — no second query for the tasks it already has.
 *
 * Then the open-session check, which is *not* airtight, unlike the claim in
 * `services/rollover.ts`: there is no session row yet to lock, so under READ
 * COMMITTED two concurrent starts can each read "none open" and both insert.
 * Locking what does not exist would mean a lock on the user row or a partial
 * unique index on `(userId) where endedAt is null` — neither is worth it for a
 * single-user app whose client opens a session from one screen, one click at a
 * time. The check stays inside the transaction, as late as it can be, so the
 * window is the width of the three writes that follow and nothing more.
 *
 * One more window of the same kind: a task deleted between the ownership read
 * and `createMany` surfaces as a foreign key violation — a 500 where a 404
 * would read better — but the transaction rolls back, so nothing is written and
 * the miswording is the whole of the damage.
 *
 * `Task.status` is deliberately untouched: being in a session is not a status
 * transition.
 */
export async function startSession(
  userId: string,
  input: StartSessionInput,
  client: SessionClient = prisma,
): Promise<ActiveSessionDto> {
  // The service's own copy of the schema's `min(1)` (`sessions.schema.ts`): a
  // session with no tasks has no first segment to open, and the first id is
  // what that segment is for. Raised here rather than asserted, so a caller
  // that bypassed the route gets a 400 and not a 500.
  const [firstTaskId] = input.taskIds;
  if (firstTaskId === undefined) {
    throw badRequest("taskIds", "A session needs at least one task");
  }

  // One `Date`, created once and passed to both writes below, so the session's
  // `startedAt` and its first segment's are the same instant by construction
  // rather than by two clock reads that can differ by a millisecond.
  const startedAt = new Date();

  return client.$transaction(async (tx) => {
    const taskRows = await tx.task.findMany({
      where: { id: { in: input.taskIds }, userId },
      select: TASK_SELECT,
    });
    if (taskRows.length !== input.taskIds.length) {
      // A foreign id, a deleted one, or a duplicate (the schema rejects those
      // first, but this module does not depend on it): all of them are "one of
      // these tasks is not yours", and all of them stop here.
      throw notFound();
    }

    const open = await tx.session.findFirst({
      where: { userId, endedAt: null },
      select: SESSION_SELECT,
    });
    if (open !== null) {
      throw conflict();
    }

    const session = await tx.session.create({
      data: { userId, plannedMin: input.plannedMin, startedAt },
      select: SESSION_SELECT,
    });

    await tx.sessionTask.createMany({
      data: input.taskIds.map((taskId) => ({ sessionId: session.id, taskId })),
    });

    const segment = await tx.sessionSegment.create({
      data: { sessionId: session.id, taskId: firstTaskId, startedAt },
      select: SEGMENT_SELECT,
    });

    // Tasks in the order they were requested, reordered out of the read above
    // rather than queried again — `findMany` returns rows in no promised order.
    const byId = new Map(taskRows.map((row) => [row.id, row]));
    const tasks = input.taskIds.map((taskId) => {
      const task = byId.get(taskId);
      if (task === undefined) {
        // Unreachable: the count above matched every requested id against a row
        // of this user's. Treated as "gone" rather than asserted, so a surprise
        // is a 404 and not a 500.
        throw notFound();
      }

      return toSessionTaskDto(task, UNRECORDED);
    });

    return toActiveSessionDto(session, tasks, segment);
  });
}

/**
 * Makes a running session longer and returns it as stored. `input.plannedMin` is
 * the new *total* (see `ExtendSessionInput` in `@mise/shared`), so a retried
 * request cannot stack a second extension — and it must exceed the stored value,
 * which is the one check only this module can make.
 *
 * The read, the three checks and the write are one transaction: the value
 * compared against is the value written over, and a refused extend writes
 * nothing. `updateMany` rather than `update` for the reason `services/tasks.ts`
 * gives — `id` alone is this model's only unique, and scoping an `update` would
 * mean comparing `userId` in application code. The session is then re-read in
 * full, so the response is the stored row and not the request echoed back.
 */
export async function extendSession(
  userId: string,
  sessionId: string,
  input: ExtendSessionInput,
  client: SessionClient = prisma,
): Promise<ActiveSessionDto> {
  return client.$transaction(async (tx) => {
    const session = await tx.session.findFirst({
      where: { id: sessionId, userId },
      select: SESSION_SELECT,
    });
    if (session === null) {
      throw notFound();
    }
    if (session.endedAt !== null) {
      throw conflict();
    }
    if (input.plannedMin <= session.plannedMin) {
      throw badRequest(
        "plannedMin",
        "Must be longer than the session's current length",
      );
    }

    // `endedAt: null` in the `where` as well as in the check above, which is
    // what closes the read-then-write race the start path cannot close: under
    // READ COMMITTED the update re-evaluates its `where` against the row as it
    // stands now, so a session ended between the read and here matches nothing
    // and the lost race is a 409 rather than a 200 on a finished session. The
    // row exists to be re-matched, which is exactly what the open-session check
    // in `startSession` has nothing of.
    const { count } = await tx.session.updateMany({
      where: { id: sessionId, userId, endedAt: null },
      data: { plannedMin: input.plannedMin },
    });
    if (count === 0) {
      throw conflict();
    }

    return readActiveSession(tx, userId, sessionId);
  });
}

/**
 * Moves a running session's clock onto another of its own tasks: the open
 * segment is closed and the next one opened in one transaction, so no request
 * can leave the session with two open segments or none. After it commits, an
 * open session has exactly one open segment — the invariant every read here and
 * every later report of time-per-task depends on.
 *
 * The three refusals in order, each the narrowest answer to what went wrong: a
 * session id that is not this user's is a 404, a session that has already ended
 * is a 409, and a task the session does not hold is a 400 — the task may well
 * be this user's, it is simply not one of the ones this session is about, which
 * makes it a client bug and not a missing row.
 */
export async function switchTask(
  userId: string,
  sessionId: string,
  input: SwitchTaskInput,
  client: SessionClient = prisma,
): Promise<ActiveSessionDto> {
  // One `Date` for both writes, as in `startSession`: the segment that closes
  // and the one that opens take the same instant, so the pair is contiguous by
  // construction — `previous.endedAt === next.startedAt` — rather than leaving
  // a millisecond between them that no task can be charged for.
  const now = new Date();

  return client.$transaction(async (tx) => {
    const session = await tx.session.findFirst({
      where: { id: sessionId, userId },
      select: SESSION_SELECT,
    });
    if (session === null) {
      throw notFound();
    }
    if (session.endedAt !== null) {
      throw conflict();
    }

    const member = await tx.sessionTask.findFirst({
      where: { sessionId, taskId: input.taskId, session: { userId } },
      select: { taskId: true },
    });
    if (member === null) {
      throw badRequest("taskId", "Not one of this session's tasks");
    }

    const open = await tx.sessionSegment.findFirst({
      where: { sessionId, endedAt: null, session: { userId } },
      select: SEGMENT_SELECT,
    });

    // Already on that task: the session comes back as it stands and nothing is
    // written. A second tap on the task the timer is already showing would
    // otherwise close the open segment and open its replacement at the same
    // instant, leaving a zero-length segment in the history per stray click.
    if (open !== null && open.taskId === input.taskId) {
      return readActiveSession(tx, userId, sessionId);
    }

    if (open !== null) {
      // `endedAt: null` repeated in the `where`, and the session's own gate
      // reached through the relation, for the reason `extendSession` gives
      // above: the update re-evaluates its `where` against the rows as they
      // stand now, so a segment closed — or a session ended — between the read
      // and here matches nothing, and the lost race is a 409 rather than a
      // second close or a switch inside a finished session.
      const { count } = await tx.sessionSegment.updateMany({
        where: {
          id: open.id,
          sessionId,
          endedAt: null,
          session: { userId, endedAt: null },
        },
        data: { endedAt: now },
      });
      if (count === 0) {
        throw conflict();
      }
    }
    // An open session with no open segment is the invariant already broken —
    // nothing this module writes can produce it. There is then nothing to
    // close, and opening the new segment anyway restores exactly-one-open,
    // where refusing would strand the session with a running timer and no
    // segment to attribute it to.

    await tx.sessionSegment.create({
      data: { sessionId, taskId: input.taskId, startedAt: now },
      select: SEGMENT_SELECT,
    });

    // Re-read rather than assembled from the two writes, as `extendSession`
    // does: the response is the stored session, including the tasks and the
    // segment that is now open.
    return readActiveSession(tx, userId, sessionId);
  });
}
