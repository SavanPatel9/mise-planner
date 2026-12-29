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
  AutoClosedSessionDto,
  EndedSessionDto,
  EndSessionInput,
  ExtendSessionInput,
  SessionSegmentDto,
  SessionTaskDto,
  StartSessionInput,
  SwitchTaskInput,
  TaskOutcome,
  TaskStatus,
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

/**
 * The start read's row: everything `TaskRow` carries plus `status`, which only
 * `startSession`'s open-task gate reads — it never reaches the wire. A column
 * on the one read the start already makes, not a second query.
 */
type StartableTaskRow = TaskRow & { status: TaskStatus };

const STARTABLE_TASK_SELECT = {
  ...TASK_SELECT,
  status: true,
} satisfies Record<keyof StartableTaskRow, true>;

type StartableTaskSelect = typeof STARTABLE_TASK_SELECT;

/**
 * The statuses a task can be worked on in. A session is time spent on tasks
 * that are still open; `DONE` and `DROPPED` are both closed, and a start naming
 * one is a stale client, not a plan.
 */
const OPEN_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set([
  "TODO",
  "IN_PROGRESS",
]);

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

/**
 * The order a session's segments come back in: the chain as it was worked,
 * oldest first. `id` is there only to make a re-read stable, the way `taskId`
 * is above — an even split over a session shorter than one millisecond per
 * task writes segments that share `startedAt` exactly, and `startedAt` alone
 * would leave those to whatever order Postgres chose.
 */
const SEGMENT_ORDER_BY: {
  startedAt?: SortDirection;
  id?: SortDirection;
}[] = [{ startedAt: "asc" }, { id: "asc" }];

/**
 * The order the "where I left off" lookup reads candidate notes in: newest
 * ended session first, so the first row seen per task is the note shown. The
 * direction is spelled literally rather than through `SortDirection`, which
 * stays the single direction the two orders above sort in.
 *
 * `endedAt` is the session's and not the row's, because "most recent prior
 * session" is a fact about the session — a note edited later does not make it
 * the one the user left off at. `createdAt` and `sessionId` are tiebreaks of
 * the kind `SESSION_TASK_ORDER_BY` describes: two sessions can be stamped
 * ended at the same millisecond, and `sessionId` is what makes a re-read of
 * that pair return the same note twice.
 */
const PRIOR_NOTE_ORDER_BY: {
  session?: { endedAt: "desc" };
  createdAt?: "desc";
  sessionId?: "desc";
}[] = [
  { session: { endedAt: "desc" } },
  { createdAt: "desc" },
  { sessionId: "desc" },
];

/**
 * The order the last-ended read takes its one row in: the session stamped
 * ended most recently. `id` is the tiebreak that makes a re-read of two
 * sessions stamped in the same millisecond return the same one twice.
 */
const LAST_ENDED_ORDER_BY: { endedAt?: "desc"; id?: "desc" }[] = [
  { endedAt: "desc" },
  { id: "desc" },
];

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
 * A session read: one session by the `[id, userId]` pair, this user's open
 * session, or this user's ended ones (of which `getLastAutoClosedSession` takes
 * the latest). The union is what keeps a bare `{ userId }` read out — every
 * read names which session it means — while leaving `findFirst` a single
 * signature, which it has to be: a generic method is not assignable to an
 * overloaded (or union-argument) one, so a second signature for the
 * open-session probe does not typecheck. The probe therefore shares this
 * `select` and ignores three of the four columns; a `select: { id: true }`
 * would cost that second signature.
 */
type FindSessionArgs = {
  where: UserScope &
    ({ id: string } | { endedAt: null } | { endedAt: { not: null } });
  select: SessionSelect;
  orderBy?: { startedAt: "desc" } | typeof LAST_ENDED_ORDER_BY;
};

type CreateSessionArgs = {
  data: UserScope & { plannedMin: number; startedAt: Date };
  select: SessionSelect;
};

/**
 * A write to one open session, by the `[id, userId]` pair *and* the gate that
 * it is still open — the one statement in this module that both `extendSession`
 * and `endSession` lean on for their lost-race 409 (see `extendSession`).
 *
 * The `data` union is the two things that can be written through it: a new
 * total length, or the end timestamp. Writing `plannedMin` back unchanged is
 * also how `switchTask`'s self-heal path re-asserts the gate without changing
 * anything.
 */
type UpdateSessionArgs = {
  where: SessionScope & { endedAt: null };
  data: { plannedMin: number } | { endedAt: Date };
};

type FindTasksArgs = {
  where: UserScope & { id: { in: string[] } };
  select: StartableTaskSelect;
};

/** Every `SessionTask` of one session — what both full session reads start from. */
type FindSessionTasksWhere = SessionChildScope;

/**
 * The "where I left off" lookup: the stored notes a set of tasks picked up in
 * *other*, already-ended sessions of this user's.
 *
 * Each clause carries its weight. `note: { not: null }` is why a task's last
 * session without a note does not shadow an older one that has one — the
 * question is "what did I last write down about this task", not "what happened
 * in the most recent session". `sessionId: { not: … }` excludes the session
 * being read, so a session re-read after its own end does not quote itself.
 * `session: { endedAt: { not: null } }` keeps a note out until the session that
 * holds it is finished, and `session: { userId }` is this model's only route to
 * the user, exactly as in the reads above — the `taskId`s come from the user's
 * own session, but the rows matched against them do not.
 */
type FindPriorNotesWhere = {
  taskId: { in: string[] };
  note: { not: null };
  sessionId: { not: string };
  session: UserScope & { endedAt: { not: null } };
};

/**
 * The two `sessionTask.findMany` reads, sharing an argument type the way the
 * two segment closes share `CloseSegmentArgs`: the union sits in the `where`
 * (and the matching `orderBy`) rather than in a second signature, for the
 * inference reason the note above gives.
 *
 * Both share `SESSION_TASK_SELECT`, so the method keeps one return type. The
 * prior-note read therefore joins a task it has no use for — the price of not
 * giving this method a second row shape, which is what the `select` would cost.
 */
type FindSessionTasksArgs = {
  where: FindSessionTasksWhere | FindPriorNotesWhere;
  orderBy: typeof SESSION_TASK_ORDER_BY | typeof PRIOR_NOTE_ORDER_BY;
  select: SessionTaskSelect;
};

type CreateSessionTasksArgs = {
  data: { sessionId: string; taskId: string }[];
};

/**
 * Recording how one of a session's tasks finished. `updateMany` and not
 * `update` even though `@@id([sessionId, taskId])` is unique: the pair alone
 * would not name the user, and the scope is what keeps the row reachable only
 * through its own session. A `note` the request left out is written as `null`
 * rather than skipped — ending a session says what it says about every task
 * in it, including that there is no note this time.
 */
type UpdateSessionTaskArgs = {
  where: SessionChildScope & { taskId: string };
  data: { outcome: TaskOutcome; note: string | null };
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

/** Every segment of one session, open or closed — what an ended session reports. */
type FindSegmentsArgs = {
  where: SessionChildScope;
  orderBy: typeof SEGMENT_ORDER_BY;
  select: SegmentSelect;
};

/**
 * Dropping one segment, scoped like every child write here: its id, its
 * session, and that session's user. Only `endSession`'s even split issues it,
 * and only for the single segment it is about to replace with the split.
 *
 * `endedAt: null` is a gate and not a description: the segment the split
 * replaces is the open one by construction, so the delete re-asserts that at
 * write time the way the close beside it does, and `count === 0` is the lost
 * race rather than a no-op.
 */
type DeleteSegmentArgs = {
  where: SessionChildScope & { id: string; endedAt: null };
};

/**
 * The segments an even split writes. Closed on arrival — `endedAt` is part of
 * the row, not a later update — because the split is computed in one go from a
 * session that has already ended.
 */
type CreateSegmentsArgs = {
  data: {
    sessionId: string;
    taskId: string;
    startedAt: Date;
    endedAt: Date;
  }[];
};

/**
 * `switchTask`'s close: one segment, addressed by its id *and* re-stating every
 * condition the read that found it relied on — the session it belongs to, that
 * session's user, and that both the segment and the session are still open. See
 * `switchTask` for why the gates are repeated here rather than trusted from the
 * read.
 */
type CloseSegmentWhere = SessionChildScope & {
  id: string;
  endedAt: null;
  session: UserScope & { endedAt: null };
};

/**
 * `endSession`'s close: *every* open segment of the session at once. Three
 * things it does not share with the single close above:
 *
 * - No `id`. One open segment is the invariant, not a guarantee: two switches
 *   racing through their self-heal path can each open one, and an end that
 *   closed only the first would commit a finished session with a running
 *   clock.
 * - No `session: { endedAt: null }`. `endSession` stamps the session before it
 *   touches a segment, so inside that transaction the session is already ended
 *   and the relation gate would match nothing. The stamp is what the gate was
 *   for, and it is gated itself.
 * - `startedAt: { lte: … }`, which the single close has no need of: a segment
 *   that began *after* the instant this end is closing at would come out with a
 *   negative length (a switch whose clock ran ahead, committing in the window
 *   between the stamp and the segment read). It is left open instead, and the
 *   invariant check at the end of `endSession` turns it into a 409 — a refused
 *   end the client can retry, rather than a committed lie about where the time
 *   went.
 */
type CloseOpenSegmentsWhere = SessionChildScope & {
  endedAt: null;
  startedAt: { lte: Date };
};

/**
 * The two closes share a method, so they share an argument type, and the choice
 * between them lives in the `where` — the same reason `FindSessionArgs` puts its
 * union there rather than in a second signature. It is a union and not a merged
 * shape with optional keys so that each call site still has to satisfy one of
 * them whole: a single close that dropped its session gate is short of
 * `CloseSegmentWhere`, and short of `CloseOpenSegmentsWhere`'s `startedAt` too,
 * so it fails to compile rather than quietly closing an ungated segment.
 */
type CloseSegmentArgs = {
  where: CloseSegmentWhere | CloseOpenSegmentsWhere;
  data: { endedAt: Date };
};

/**
 * Settling the status of the tasks an ended session reported on — the only
 * `Task` write this module makes, and the only statement in it that is not
 * about a session row. Grouped (`id: { in: … }`) rather than one update per
 * task, since every id in a group takes the same status; `userId` is in the
 * `where` beside the ids, so a task that is somehow not this user's is not
 * written even though it reached here through their own session.
 *
 * `status` is the gate that keeps an end from re-opening a closed task: a task
 * can be dropped while its session runs (`deleteTask` in `services/tasks.ts`
 * converts a task with session history to `DROPPED`), and the outcome an end
 * reports for it must not write it back to `DONE` or `IN_PROGRESS`.
 */
type UpdateTaskStatusArgs = {
  where: UserScope & { id: { in: string[] }; status: { in: TaskStatus[] } };
  data: { status: TaskStatus };
};

/**
 * The statements this module issues inside its transactions. Narrowed to those
 * fifteen so a transaction callback cannot reach for a client that is not the
 * transactional one.
 *
 * `sessionSegment.updateMany` carries both closes, and `sessionTask.findMany`
 * both the session's own tasks and the prior-note lookup, which is why each of
 * their `where`s is a union — see `CloseSegmentArgs` and
 * `FindSessionTasksArgs`. The union has to sit inside the argument type rather
 * than being two argument types on the method: a generic Prisma method is not
 * assignable to one whose parameter is a union of object types, the same
 * inference limit the note above describes.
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
    updateMany: (args: UpdateSessionTaskArgs) => Promise<{ count: number }>;
  };
  sessionSegment: {
    findFirst: (args: FindOpenSegmentArgs) => Promise<SegmentRow | null>;
    findMany: (args: FindSegmentsArgs) => Promise<SegmentRow[]>;
    create: (args: CreateSegmentArgs) => Promise<SegmentRow>;
    createMany: (args: CreateSegmentsArgs) => Promise<{ count: number }>;
    updateMany: (args: CloseSegmentArgs) => Promise<{ count: number }>;
    deleteMany: (args: DeleteSegmentArgs) => Promise<{ count: number }>;
  };
  task: {
    findMany: (args: FindTasksArgs) => Promise<StartableTaskRow[]>;
    updateMany: (args: UpdateTaskStatusArgs) => Promise<{ count: number }>;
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

/**
 * Field by field, never a spread: the DTO is the contract, not the row.
 *
 * `lastNote` is passed in rather than read off `stored`: it comes from a
 * *different* `SessionTask` row — the newest ended session that wrote a note
 * for this task — and only `getActiveSession` looks it up. Every other caller
 * passes null, which is what the start, switch, extend and end responses carry.
 */
function toSessionTaskDto(
  task: TaskRow,
  stored: StoredSessionTask,
  lastNote: string | null,
): SessionTaskDto {
  return {
    taskId: task.id,
    title: task.title,
    project: task.project,
    estimateMin: task.estimateMin,
    priority: task.priority,
    outcome: stored.outcome,
    note: stored.note,
    lastNote,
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
    taskRows.map((row) => toSessionTaskDto(row.task, row, null)),
    openSegment,
  );
}

/**
 * The most recent note each of these tasks was left with, from a prior ended
 * session — the "where I left off" line the timer screen shows. Tasks with no
 * such note are simply absent from the map; the caller reads that as null.
 *
 * One statement for the whole set, never one per task: the rows come back
 * newest-ended-session first (`PRIOR_NOTE_ORDER_BY`) and the first one seen for
 * a `taskId` wins, so the reduce below is what turns a single ordered read into
 * a per-task answer. It is unbounded by design — a task's history is as long as
 * it is — which is affordable because `SessionTask` is indexed on `taskId` and
 * the filter is a handful of ids from one session.
 *
 * The notes are the user's own words. They ride the response and are never
 * logged, here or anywhere this map is passed.
 */
async function readPriorNotes(
  tx: SessionTransactionClient,
  userId: string,
  sessionId: string,
  taskIds: string[],
): Promise<Map<string, string>> {
  // Nothing to look up, and `taskId: { in: [] }` would be a statement that
  // cannot match a row — a session with no tasks is not a state this module
  // writes, but the read does not depend on that.
  if (taskIds.length === 0) {
    return new Map();
  }

  const rows = await tx.sessionTask.findMany({
    where: {
      taskId: { in: taskIds },
      note: { not: null },
      sessionId: { not: sessionId },
      session: { userId, endedAt: { not: null } },
    },
    orderBy: PRIOR_NOTE_ORDER_BY,
    select: SESSION_TASK_SELECT,
  });

  const notes = new Map<string, string>();
  for (const row of rows) {
    // `note` is non-null by the `where`, so the guard is the type's and not the
    // query's: a null would be dropped rather than stored as a note.
    if (row.note !== null && !notes.has(row.taskId)) {
      notes.set(row.taskId, row.note);
    }
  }

  return notes;
}

function toEndedSessionDto(
  session: SessionRow,
  endedAt: Date,
  tasks: SessionTaskDto[],
  segments: SegmentRow[],
): EndedSessionDto {
  return {
    id: session.id,
    plannedMin: session.plannedMin,
    startedAt: session.startedAt.toISOString(),
    endedAt: endedAt.toISOString(),
    tasks,
    segments: segments.map(toSegmentDto),
  };
}

/**
 * The ended counterpart of `readActiveSession`: the same three statements in
 * the caller's transaction, except the segment read is the whole chain rather
 * than the one that is open, because that is what `EndedSessionDto` carries and
 * what the end-of-day summary reads time per task off.
 *
 * A session whose `endedAt` is still null is a 409 for the same reason an
 * extend on a finished one is: the request does not fit the state it arrived
 * in. Unreachable from `endSession`, which stamps the session before it reads
 * it back — but `endedAt` is what makes this DTO the ended one, so it is
 * checked rather than asserted.
 */
async function readEndedSession(
  tx: SessionTransactionClient,
  userId: string,
  sessionId: string,
): Promise<EndedSessionDto> {
  const session = await tx.session.findFirst({
    where: { id: sessionId, userId },
    select: SESSION_SELECT,
  });
  if (session === null) {
    throw notFound();
  }
  if (session.endedAt === null) {
    throw conflict();
  }

  const taskRows = await tx.sessionTask.findMany({
    where: { sessionId, session: { userId } },
    orderBy: SESSION_TASK_ORDER_BY,
    select: SESSION_TASK_SELECT,
  });

  const segments = await tx.sessionSegment.findMany({
    where: { sessionId, session: { userId } },
    orderBy: SEGMENT_ORDER_BY,
    select: SEGMENT_SELECT,
  });

  return toEndedSessionDto(
    session,
    session.endedAt,
    taskRows.map((row) => toSessionTaskDto(row.task, row, null)),
    segments,
  );
}

/**
 * This user's open session, or null when there is none — the read the timer
 * screen rebuilds itself from after a refresh. The only read in this module
 * that is not reached through a session id: "the open one" is the whole of the
 * address, which is what makes a client able to resume without having kept the
 * id anywhere.
 *
 * Four statements in one transaction, so the tasks, the running segment and the
 * prior notes all belong to the session as it stood when its row was read.
 * `readActiveSession` is deliberately not reused: it is the shape the start,
 * switch and extend responses are built from, and those carry no `lastNote` —
 * the lookup is this read's alone. The session row the probe needs is also
 * already in hand here, where `readActiveSession` would re-read it by id.
 *
 * The notes come last: they are keyed by the task ids the second statement
 * returned, so there is nothing to look up before it.
 */
export async function getActiveSession(
  userId: string,
  client: SessionClient = prisma,
): Promise<ActiveSessionDto | null> {
  return client.$transaction(async (tx) => {
    const session = await tx.session.findFirst({
      where: { userId, endedAt: null },
      select: SESSION_SELECT,
      // The documented concurrent-start race can leave two open sessions; this
      // is the one read where "which one resumes" would otherwise be
      // whatever order Postgres chose. Newest wins.
      orderBy: { startedAt: "desc" },
    });
    // No open session is an answer and not a failure: the route turns it into a
    // 204, and the client into "nothing is running".
    if (session === null) {
      return null;
    }

    const taskRows = await tx.sessionTask.findMany({
      where: { sessionId: session.id, session: { userId } },
      orderBy: SESSION_TASK_ORDER_BY,
      select: SESSION_TASK_SELECT,
    });

    const openSegment = await tx.sessionSegment.findFirst({
      where: { sessionId: session.id, endedAt: null, session: { userId } },
      select: SEGMENT_SELECT,
    });

    const lastNotes = await readPriorNotes(
      tx,
      userId,
      session.id,
      taskRows.map((row) => row.taskId),
    );

    return toActiveSessionDto(
      session,
      taskRows.map((row) =>
        toSessionTaskDto(row.task, row, lastNotes.get(row.taskId) ?? null),
      ),
      openSegment,
    );
  });
}

/**
 * This user's most recent ended session, when the stale-session close below is
 * what ended it — or null when there is nothing of the kind to report.
 *
 * "Closed automatically" is read off the rows rather than stored: `endSession`
 * writes an outcome on every task of the session it ends (the request is
 * refused unless it names each one), and `closeStaleSessions` writes none. So
 * an ended session whose tasks are all without an outcome is one no End
 * request finished.
 *
 * Only the latest ended session is looked at. If the user ended that one
 * themselves, an older automatic close behind it is old news and stays
 * unreported; a session still open is not ended and is not this read's
 * concern. A session with no task rows at all — a state this module never
 * writes — reports nothing, since there would be nothing to name.
 *
 * Two statements in one transaction, both read-only. The titles ride the join
 * `SESSION_TASK_SELECT` already makes, so a task dropped since is still named.
 */
export async function getLastAutoClosedSession(
  userId: string,
  client: SessionClient = prisma,
): Promise<AutoClosedSessionDto | null> {
  return client.$transaction(async (tx) => {
    const session = await tx.session.findFirst({
      where: { userId, endedAt: { not: null } },
      select: SESSION_SELECT,
      orderBy: LAST_ENDED_ORDER_BY,
    });
    // `endedAt` is non-null by the `where`; the guard is the type's.
    if (session === null || session.endedAt === null) {
      return null;
    }

    const taskRows = await tx.sessionTask.findMany({
      where: { sessionId: session.id, session: { userId } },
      orderBy: SESSION_TASK_ORDER_BY,
      select: SESSION_TASK_SELECT,
    });
    if (taskRows.length === 0 || taskRows.some((row) => row.outcome !== null)) {
      return null;
    }

    // Field by field, as every mapper here: notes, projects and estimates are
    // not part of a notice.
    return {
      id: session.id,
      plannedMin: session.plannedMin,
      startedAt: session.startedAt.toISOString(),
      endedAt: session.endedAt.toISOString(),
      tasks: taskRows.map((row) => ({
        taskId: row.task.id,
        title: row.task.title,
      })),
    };
  });
}

/*
 * The stale-session close — the one write to a session that no request asks
 * for. `services/rollover.ts` calls it inside the transaction that claims a new
 * local day; it lives here because this is the module that knows how a session
 * is ended, and it carries its own narrowed client because that transaction is
 * the rollover's, not one of this module's.
 */

const MINUTE_MS = 60_000;

/**
 * How long past its planned end a session is still presumed to be in use.
 * Without it, a session that overran its plan across midnight would be closed
 * by the first request after 00:00 — the user's own End request included,
 * which would then be refused and lose the outcomes it carried. Four hours
 * because nobody overruns a focus session by that much, and an abandoned one
 * is still closed by the next morning's claim.
 *
 * It decides *whether* a session is closed, never *when* it is said to have
 * ended: the closing instant is computed without it.
 */
const STALE_SESSION_GRACE_MIN = 240;

/** The three columns the close decides from; nothing here reaches the wire. */
type StaleSessionRow = { id: string; plannedMin: number; startedAt: Date };

const STALE_SESSION_SELECT = {
  id: true,
  plannedMin: true,
  startedAt: true,
} satisfies Record<keyof StaleSessionRow, true>;

/**
 * This user's open sessions that began before the day being claimed. `findMany`
 * and not the `findFirst` `getActiveSession` uses: one open session is the
 * invariant, not a guarantee (see `startSession`), and every one that
 * qualifies is closed.
 */
type FindStaleSessionsArgs = {
  where: UserScope & { endedAt: null; startedAt: { lt: Date } };
  select: typeof STALE_SESSION_SELECT;
};

/** The `endedAt` stamp, behind the same lost-race gate `endSession`'s is. */
type StampStaleSessionArgs = {
  where: SessionScope & { endedAt: null };
  data: { endedAt: Date };
};

/**
 * A session's open segments, for their starts alone. Issued twice per session:
 * before the close, to floor the instant it closes at, and after it, as the
 * same invariant probe `endSession` ends on.
 */
type FindOpenSegmentStartsArgs = {
  where: SessionChildScope & { endedAt: null };
  select: { startedAt: true };
};

/** `endSession`'s close, shape and all — see `CloseOpenSegmentsWhere`. */
type CloseStaleSegmentsArgs = {
  where: CloseOpenSegmentsWhere;
  data: { endedAt: Date };
};

/** The four statements the stale-session close issues, and nothing else. */
export interface StaleSessionTransactionClient {
  session: {
    findMany: (args: FindStaleSessionsArgs) => Promise<StaleSessionRow[]>;
    updateMany: (args: StampStaleSessionArgs) => Promise<{ count: number }>;
  };
  sessionSegment: {
    findMany: (
      args: FindOpenSegmentStartsArgs,
    ) => Promise<{ startedAt: Date }[]>;
    updateMany: (args: CloseStaleSegmentsArgs) => Promise<{ count: number }>;
  };
}

/**
 * Closes this user's abandoned sessions, so one that was never ended cannot
 * stay open into later days — where its open segment would be credited with
 * every one of them, whole.
 *
 * `dayStart` is the *instant* of local midnight of the day being claimed, not
 * the `@db.Date` label for it. A session is a candidate when it is still open
 * and began before that instant.
 *
 * A candidate whose planned end, plus `STALE_SESSION_GRACE_MIN`, is still
 * ahead of `now` is left alone: a focus session that legitimately runs across
 * midnight — planned to, or overrunning its plan — must not be ended by the
 * first request after it. If it is then abandoned, a later claim closes it.
 *
 * Every other candidate closes at its planned end or at `dayStart`, whichever
 * came first — the last instant the session can be said to have been worked —
 * floored at the start of its open segment, so that a switch made after the
 * planned end cannot produce a segment that ends before it began.
 *
 * Only two things are written: `endedAt` on the open segment and on the
 * session. Outcomes and notes stay null, task statuses are not touched, and no
 * other segment is rewritten — in particular there is no even split, which is
 * `endSession`'s reading of a session the user finished, not of one they
 * walked away from.
 *
 * The statements are `endSession`'s, in `endSession`'s order and behind its
 * gates: the stamp first, gated on `endedAt: null`, so a session the user ends
 * at the same moment matches nothing and is skipped; then every open segment
 * that began by the closing instant; then the probe that nothing is still
 * open. A segment that survives the close — a switch that committed after the
 * first read — throws, which rolls back the caller's transaction, day claim
 * included, and the next request retries with the rows as they then stand. An
 * ended session with a running clock is never committed.
 */
export async function closeStaleSessions(
  tx: StaleSessionTransactionClient,
  userId: string,
  dayStart: Date,
  now: Date,
): Promise<void> {
  const candidates = await tx.session.findMany({
    where: { userId, endedAt: null, startedAt: { lt: dayStart } },
    select: STALE_SESSION_SELECT,
  });

  for (const session of candidates) {
    const plannedEnd =
      session.startedAt.getTime() + session.plannedMin * MINUTE_MS;
    if (plannedEnd + STALE_SESSION_GRACE_MIN * MINUTE_MS > now.getTime()) {
      continue;
    }

    const sessionId = session.id;
    const openSegments = await tx.sessionSegment.findMany({
      where: { sessionId, endedAt: null, session: { userId } },
      select: { startedAt: true },
    });

    // The latest start, should there be more than one open segment: none of
    // them may come out negative.
    const closeAt = new Date(
      Math.max(
        Math.min(plannedEnd, dayStart.getTime()),
        ...openSegments.map((segment) => segment.startedAt.getTime()),
      ),
    );

    const { count } = await tx.session.updateMany({
      where: { id: sessionId, userId, endedAt: null },
      data: { endedAt: closeAt },
    });
    if (count === 0) {
      continue;
    }

    await tx.sessionSegment.updateMany({
      where: {
        sessionId,
        endedAt: null,
        startedAt: { lte: closeAt },
        session: { userId },
      },
      data: { endedAt: closeAt },
    });

    const stillOpen = await tx.sessionSegment.findMany({
      where: { sessionId, endedAt: null, session: { userId } },
      select: { startedAt: true },
    });
    if (stillOpen.length > 0) {
      // Names no session and no user: the rollover middleware logs this.
      throw new Error("stale-session close left a segment open");
    }
  }
}

/**
 * Starts a session over the given tasks and opens its first segment on the first
 * of them. One transaction, so a request that is refused writes nothing at all.
 *
 * The order inside it is the point. The tasks are read and counted first: a
 * `taskId` that is not this user's fails the whole request before any row is
 * created, and that same read is what supplies the title, project, estimate and
 * priority of the response — no second query for the tasks it already has. The
 * same read carries each task's `status`, and a task that is no longer open
 * (`DONE` or `DROPPED`) fails the whole request too — a 409, where the foreign
 * id is a 404; see the gate below for the taxonomy. The web client cannot
 * build such a request (the picker lists open tasks only), so this is defense
 * in depth against a stale client replaying yesterday's ids.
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
      select: STARTABLE_TASK_SELECT,
    });
    if (taskRows.length !== input.taskIds.length) {
      // A foreign id, a deleted one, or a duplicate (the schema rejects those
      // first, but this module does not depend on it): all of them are "one of
      // these tasks is not yours", and all of them stop here.
      throw notFound();
    }

    // Ownership settled, then status: a `DONE` or `DROPPED` task of this
    // user's is a real row the request may know about, so it is not the 404
    // above — existence stays secret only for rows that are not yours. It is
    // the taxonomy's 409 instead, the same family as "a session is already
    // open": the request is well-formed but the stored state refuses it, and
    // the client's own task list is what tells it which task has closed. No
    // task content in the body — `conflict()` carries none. The ownership read
    // is also the status read (`STARTABLE_TASK_SELECT`), so this gate costs no
    // second query, and it sits inside the transaction ahead of every write:
    // a refused start still creates nothing.
    if (taskRows.some((row) => !OPEN_TASK_STATUSES.has(row.status))) {
      throw conflict();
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

      return toSessionTaskDto(task, UNRECORDED, null);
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
  // a millisecond between them that no task can be charged for. `let` because
  // the instant is floored below, once the open segment's start is known.
  let now = new Date();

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
      // The same floor `endSession` applies, here against the segment being
      // closed: a clock that stepped backwards (an NTP correction) could put
      // `now` before the open segment began, which would close it before it
      // started and open its successor overlapping it. Floored once, before
      // either write, so the pair still shares one instant — the closed
      // segment is then zero-length, never negative.
      now = new Date(Math.max(now.getTime(), open.startedAt.getTime()));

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
    } else {
      // An open session with no open segment is the invariant already broken —
      // nothing this module writes can produce it. There is then nothing to
      // close, and opening the new segment anyway restores exactly-one-open,
      // where refusing would strand the session with a running timer and no
      // segment to attribute it to.
      //
      // The close above carries the session's `endedAt: null` gate through the
      // relation; this path has no close, so it re-asserts the same gate on its
      // own with a write that changes nothing — `plannedMin` set to the value
      // just read. Without it, an `endSession` committing between the read at
      // the top of this transaction and the `create` below would leave the
      // finished session with a segment that never closes, since the end has
      // already walked past the segments. The no-op update makes the lost race
      // a 409: `updateMany` re-evaluates its `where` against the row as it
      // stands, so a session no longer open matches nothing — and it is the row
      // `endSession` writes first, so the two contend on it rather than on a
      // segment this path has none of.
      const { count } = await tx.session.updateMany({
        where: { id: sessionId, userId, endedAt: null },
        data: { plannedMin: session.plannedMin },
      });
      if (count === 0) {
        throw conflict();
      }
    }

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

/**
 * One closed segment per task, dividing the session's whole length equally
 * between them in the order the tasks come back in. What `endSession` writes
 * for a session that was never switched, where the single segment on the first
 * task is the only record of time and crediting all of it to that task would
 * be plainly wrong.
 *
 * The chain is contiguous by construction — each segment starts exactly where
 * the previous one ended — and the last one ends at the session's end rather
 * than at its own share, so the remainder of the integer division lands there
 * and the segments sum to exactly the session's length instead of losing up to
 * `n - 1` milliseconds to rounding.
 */
function evenSplitSegments(
  sessionId: string,
  taskIds: string[],
  startedAt: Date,
  endedAt: Date,
): CreateSegmentsArgs["data"] {
  const start = startedAt.getTime();
  const elapsed = endedAt.getTime() - start;
  // Zero when the session ended in the millisecond it started, which writes `n`
  // zero-length segments all sitting at `startedAt`: no time was spent, and the
  // summary still gets the row per task it reads from. `> 0` rather than `!== 0`
  // only so a negative `elapsed` cannot produce a negative base — `endSession`
  // floors `endedAt` at `startedAt` before calling, so it does not arise here.
  const base = elapsed > 0 ? Math.floor(elapsed / taskIds.length) : 0;
  const last = taskIds.length - 1;

  return taskIds.map((taskId, index) => ({
    sessionId,
    taskId,
    startedAt: new Date(start + index * base),
    endedAt: index === last ? endedAt : new Date(start + (index + 1) * base),
  }));
}

/**
 * Ends a running session: stamps `endedAt`, closes the time it was counting,
 * records how each of its tasks finished, and settles those tasks' statuses.
 * One transaction, so a refused end writes nothing and the session is still
 * running afterwards.
 *
 * The order of the statements in it is the design, not a preference:
 *
 * 1. The session is read for the two refusals only this module can make — a
 *    session id that is not this user's is a 404, one that has already ended is
 *    a 409.
 * 2. Its tasks are read, and the request's `taskId`s compared against them as
 *    *sets*: an end says how every task in the session finished, so a missing
 *    id and an extra one are both 400s, raised before the first write. (Which
 *    it is, is not spelled out in the message — the client's own session read
 *    is what tells it.) A duplicate cannot reach here; `endSessionSchema`
 *    refuses that at the boundary.
 * 3. The `endedAt` stamp, as an `updateMany` gated on `endedAt: null` — the
 *    lost-race 409 `extendSession` describes. It comes *before* every segment
 *    statement on purpose: it is the write a concurrent `switchTask` contends
 *    on (see the self-heal path there), so once it has succeeded a switch can
 *    only be blocked on a row this transaction has taken or refused outright.
 * 4. The segments. A session that was switched at least once already has the
 *    chain it earned, and all it needs is its open segments closed. A session
 *    that was never switched has one open segment on its first task, which for
 *    a multi-task session is not an answer — so that lone segment is replaced
 *    by an even split across the tasks (`evenSplitSegments`).
 * 5. The invariant check: *no* open segment may survive this transaction. The
 *    per-statement gates above are cheap fast-fails and none of them can tell
 *    "nothing was open" from "what was open is no longer the row I read", so
 *    the question is asked once more, directly, before anything is returned.
 *    An ended session with a running clock is the one state this module must
 *    never commit, whatever the interleaving.
 * 6. The outcomes, then the task statuses, grouped by the status they take.
 *
 * `PARTIAL` moving a task to `IN_PROGRESS` is the product call: a task that was
 * worked on but not finished is, by definition, in progress. `NOT_STARTED`
 * leaves the task row alone — the session says nothing about it that its own
 * status does not already say — and `DONE` is the only one that completes a
 * task anywhere in this app.
 */
export async function endSession(
  userId: string,
  sessionId: string,
  input: EndSessionInput,
  client: SessionClient = prisma,
): Promise<EndedSessionDto> {
  // One `Date` for the session's `endedAt` and for every segment written below,
  // as in `startSession` and `switchTask`: the session ends at the same instant
  // its last segment does, by construction rather than by two clock reads that
  // can differ by a millisecond. Reassigned exactly once, below, and only
  // before the first write.
  let now = new Date();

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

    // A clock that has stepped backwards since the session started would end it
    // before it began: a negative session length, and — since
    // `evenSplitSegments` divides `endedAt - startedAt` — segments that end
    // before they begin. A clock running behind rows written earlier must not
    // invert them, so the end is floored at the session's own start. Once,
    // here, ahead of every write, so all of them still share one instant.
    //
    // A segment that *started* after this instant is the other half of the same
    // problem and cannot be fixed by moving `now`: the row is already written
    // and is not this transaction's to re-time. The close below refuses to
    // touch it (`startedAt: { lte: now }`) and the invariant check at the
    // bottom turns its survival into a 409.
    now = new Date(Math.max(now.getTime(), session.startedAt.getTime()));

    const taskRows = await tx.sessionTask.findMany({
      where: { sessionId, session: { userId } },
      orderBy: SESSION_TASK_ORDER_BY,
      select: SESSION_TASK_SELECT,
    });

    const held = new Set(taskRows.map((row) => row.taskId));
    const reported = new Set(input.tasks.map((task) => task.taskId));
    if (
      reported.size !== held.size ||
      input.tasks.some((task) => !held.has(task.taskId))
    ) {
      throw badRequest(
        "tasks",
        "Report an outcome for each of this session's tasks, and no others",
      );
    }

    const { count } = await tx.session.updateMany({
      where: { id: sessionId, userId, endedAt: null },
      data: { endedAt: now },
    });
    if (count === 0) {
      throw conflict();
    }

    const segments = await tx.sessionSegment.findMany({
      where: { sessionId, session: { userId } },
      orderBy: SEGMENT_ORDER_BY,
      select: SEGMENT_SELECT,
    });

    const [only] = segments;
    if (
      segments.length === 1 &&
      taskRows.length > 1 &&
      only !== undefined &&
      // The lone segment has to be the *open* one. A single closed segment is
      // not an unswitched session, it is history — a session whose clock was
      // already stopped — and feeding it to the split would delete a real
      // measurement, or, once the delete's gate refuses, strand the session in
      // a 409 it could never be ended out of. It falls through to the close
      // below instead, which finds nothing open and lets the end succeed with
      // that segment untouched.
      only.endedAt === null
    ) {
      // Never switched, more than one task: the lone segment holds the whole
      // session on the task it opened on. It goes, and the split replaces it —
      // rather than being kept as the first share — so the chain is written in
      // one shape by one statement, with no segment carrying both a real
      // `startedAt` and a share-sized end.
      //
      // Gated on the segment's own `endedAt: null`, like the close in the other
      // branch and for the same reason: a `switchTask` committing between the
      // read above and here has closed this segment and opened its replacement,
      // which the split knows nothing about — deleting the old one regardless
      // would leave that replacement open on a session that has ended. The
      // gate makes it a 409 instead, and the client's retry ends a session
      // whose segments are real.
      const dropped = await tx.sessionSegment.deleteMany({
        where: { id: only.id, sessionId, endedAt: null, session: { userId } },
      });
      if (dropped.count === 0) {
        throw conflict();
      }

      await tx.sessionSegment.createMany({
        data: evenSplitSegments(
          sessionId,
          taskRows.map((row) => row.taskId),
          session.startedAt,
          now,
        ),
      });
    } else {
      // Either a single-task session, whose one segment *is* the right answer,
      // or a switched one, whose closed segments are real measurements and are
      // left exactly as they are. What is open gets closed at the instant the
      // session ended; see `CloseOpenSegmentsWhere` for why the `where` names no
      // id, carries no gate on the session, and skips anything that began after
      // that instant.
      //
      // The count is not checked, unlike every other gated write here: zero is
      // the ordinary answer for a session whose chain was already closed, and
      // this statement cannot tell that apart from a lost race. The invariant
      // check below is what does.
      await tx.sessionSegment.updateMany({
        where: {
          sessionId,
          endedAt: null,
          startedAt: { lte: now },
          session: { userId },
        },
        data: { endedAt: now },
      });
    }

    // Every segment write for this session is now done, and the one state this
    // module may not commit is an ended session with a segment still running:
    // every later report of time per task reads the chain as finished. The
    // per-statement gates above are fast-fails, not a proof — a switch that
    // committed inside this transaction's window can leave behind a segment
    // none of them was addressed to. So the question is asked once more, of
    // the rows as they now stand, and anything still open rolls the whole end
    // back into a 409 the client can retry.
    //
    // `findFirst` rather than a `findMany` or a count: the question is whether
    // *any* survives, and the shape for exactly that probe already exists.
    const stillOpen = await tx.sessionSegment.findFirst({
      where: { sessionId, endedAt: null, session: { userId } },
      select: SEGMENT_SELECT,
    });
    if (stillOpen !== null) {
      throw conflict();
    }

    for (const task of input.tasks) {
      await tx.sessionTask.updateMany({
        where: { sessionId, taskId: task.taskId, session: { userId } },
        data: { outcome: task.outcome, note: task.note ?? null },
      });
    }

    const byOutcome = (outcome: TaskOutcome): string[] =>
      input.tasks
        .filter((task) => task.outcome === outcome)
        .map((task) => task.taskId);

    // Only a task that is still open takes a status from its outcome. One
    // that was closed while the session ran — dropped by a delete, which keeps
    // a task with session history as `DROPPED` — stays closed: its outcome and
    // note are on the `SessionTask` row above either way, and the end succeeds
    // with it in the set.
    const open = [...OPEN_TASK_STATUSES];

    const done = byOutcome("DONE");
    if (done.length > 0) {
      await tx.task.updateMany({
        where: { id: { in: done }, userId, status: { in: open } },
        data: { status: "DONE" },
      });
    }

    const partial = byOutcome("PARTIAL");
    if (partial.length > 0) {
      await tx.task.updateMany({
        where: { id: { in: partial }, userId, status: { in: open } },
        data: { status: "IN_PROGRESS" },
      });
    }

    // Re-read rather than assembled from the writes above, as the other three
    // do: the response is the stored session — the final segment chain and the
    // outcomes as they were written, not as they were requested.
    return readEndedSession(tx, userId, sessionId);
  });
}
