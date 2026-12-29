// Task persistence — the only module that reads or writes a `Task` row. Every
// statement here carries `userId` in its `where`, including the ones already
// keyed by `id`: a task is addressed by the pair, never by the id alone, which
// is what makes a foreign row indistinguishable from a missing one (404, never
// 403, and never the row).
//
// Nothing leaves this module as a Prisma row: `toTaskDto` maps the one `select`
// below onto the shared `Task` DTO, so a column added to the schema does not
// silently join the wire shape.
import { prisma } from "@mise/db";
import type {
  CreateTaskInput,
  Task,
  TaskSource,
  TaskStatus,
  UpdateTaskInput,
} from "@mise/shared";

import { AppError } from "../errors.js";
import {
  localDay,
  localDayStart,
  resolvableZoneOrDefault,
} from "../timezone.js";

/**
 * The source an API create records. Set explicitly because the Prisma column
 * defaults to `DUMP` — the brain-dump parser is the high-volume writer — so a
 * manual create that leaned on the default would be mislabelled. The literal is
 * checked against the shared union rather than the generated Prisma enum, which
 * keeps this module free of a runtime value from `@mise/db`.
 */
const MANUAL = "MANUAL" satisfies TaskSource;

/**
 * The source a bulk create records — the rows a brain-dump preview saved. Spelled
 * out for the same reason as `MANUAL` above rather than left to the column
 * default: which writer a batch came from is the fact, not which default the
 * schema happened to carry when it was written.
 */
const DUMP = "DUMP" satisfies TaskSource;

/**
 * The columns every statement selects: exactly the fields of the shared `Task`
 * DTO, no more. `satisfies Record<keyof Task, true>` is the guard — a field
 * added to the DTO fails to compile here until it is selected, and a key that
 * is not a DTO field is rejected as an excess property.
 */
const TASK_SELECT = {
  id: true,
  title: true,
  project: true,
  estimateMin: true,
  priority: true,
  dueAt: true,
  status: true,
  source: true,
  deferCount: true,
  createdAt: true,
  updatedAt: true,
} satisfies Record<keyof Task, true>;

type TaskSelect = typeof TASK_SELECT;

/**
 * A row as `TASK_SELECT` returns it — the DTO with its three timestamps still
 * `Date`s. Derived from `Task` so the two cannot drift.
 */
type TaskRow = Omit<Task, "dueAt" | "createdAt" | "updatedAt"> & {
  dueAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

/** `userId` spelled as required, so no `where` in this module can omit it. */
interface UserScope {
  userId: string;
}

/** One task, addressed by the `[id, userId]` pair rather than by id. */
interface TaskScope extends UserScope {
  id: string;
}

type SortDirection = "asc";

/**
 * The list order: priority first (1 = highest), then the nearest `dueAt` with
 * undated tasks last, then `createdAt` as the tiebreak — without it two tasks
 * of equal priority and no due date would come back in whatever order Postgres
 * chose, so the list could reshuffle between requests.
 */
const TASK_ORDER_BY: {
  priority?: SortDirection;
  dueAt?: { sort: SortDirection; nulls: "last" };
  createdAt?: SortDirection;
}[] = [
  { priority: "asc" },
  { dueAt: { sort: "asc", nulls: "last" } },
  { createdAt: "asc" },
];

interface FindManyArgs {
  where: UserScope & { status?: TaskStatus };
  orderBy: typeof TASK_ORDER_BY;
  select: TaskSelect;
}

interface CreateArgs {
  data: UserScope & {
    title: string;
    project?: string | undefined;
    estimateMin?: number | undefined;
    priority?: number | undefined;
    dueAt?: Date | undefined;
    source: typeof MANUAL;
  };
  select: TaskSelect;
}

/**
 * The rows one bulk create writes. The per-row shape is derived from
 * `CreateArgs` with `source` swapped, so the two create paths cannot drift apart
 * on the fields they write — only on which source they record.
 */
interface CreateManyTasksArgs {
  data: (Omit<CreateArgs["data"], "source"> & { source: typeof DUMP })[];
  select: TaskSelect;
}

/**
 * An update's `data`, built by `toUpdateData`: a key is present only when the
 * request named the field, and `null` on one of the three nullable columns is
 * the request asking to clear it.
 */
interface TaskUpdateData {
  title?: string;
  project?: string | null;
  estimateMin?: number | null;
  priority?: number;
  dueAt?: Date | null;
  status?: TaskStatus;
}

interface UpdateManyArgs {
  where: TaskScope;
  data: TaskUpdateData;
}

interface FindFirstArgs {
  where: TaskScope;
  select: TaskSelect;
}

interface DeleteManyArgs {
  where: TaskScope;
}

/**
 * `deleteTask`'s history probes: is there any `SessionTask` / `SessionSegment`
 * row for this task? Neither table has a `userId` column, so the session
 * relation is their only route to the user — the same scoping
 * `services/sessions.ts` gives every child read. Only the answer is wanted, so
 * each `select` is a key column alone.
 */
interface TaskHistoryWhere {
  taskId: string;
  session: UserScope;
}

interface ProbeSessionTaskArgs {
  where: TaskHistoryWhere;
  select: { taskId: true };
}

interface ProbeSessionSegmentArgs {
  where: TaskHistoryWhere;
  select: { id: true };
}

/**
 * The statements `updateTask` and `deleteTask` issue *inside* their
 * transactions. Narrowed to those so a transaction callback cannot reach for a
 * client that is not the transactional one.
 *
 * `$queryRaw` is here for exactly one statement — the row lock at the top of
 * `deleteTask` — and is typed as the tagged-template form only, so a
 * string-built query does not typecheck.
 */
export interface TaskTransactionClient {
  task: {
    updateMany: (args: UpdateManyArgs) => Promise<{ count: number }>;
    findFirst: (args: FindFirstArgs) => Promise<TaskRow | null>;
    deleteMany: (args: DeleteManyArgs) => Promise<{ count: number }>;
  };
  sessionTask: {
    findFirst: (
      args: ProbeSessionTaskArgs,
    ) => Promise<{ taskId: string } | null>;
  };
  sessionSegment: {
    findFirst: (
      args: ProbeSessionSegmentArgs,
    ) => Promise<{ id: string } | null>;
  };
  $queryRaw: (
    query: TemplateStringsArray,
    ...values: string[]
  ) => Promise<unknown>;
}

/**
 * The slice of the Prisma client used here, narrowed to the statements this
 * module issues so a test can pass a double instead of a database. The shared
 * singleton is the default argument; nothing here constructs a client.
 */
export interface TaskClient {
  task: TaskTransactionClient["task"] & {
    findMany: (args: FindManyArgs) => Promise<TaskRow[]>;
    create: (args: CreateArgs) => Promise<TaskRow>;
    createManyAndReturn: (args: CreateManyTasksArgs) => Promise<TaskRow[]>;
  };
  $transaction: <T>(
    run: (tx: TaskTransactionClient) => Promise<T>,
  ) => Promise<T>;
}

/** The zone the day is measured in, read the way `services/summary.ts` reads it. */
interface FindTimeZoneArgs {
  where: { id: string };
  select: { timezone: true };
}

/** The existence probe behind `hasDumpedToday`: a key column, of one row. */
interface ProbeDumpArgs {
  where: UserScope & { source: typeof DUMP; createdAt: { gte: Date } };
  select: { id: true };
}

/**
 * The two statements `hasDumpedToday` issues, narrowed like `TaskClient` so a
 * test can pass a double. Its own interface rather than two more members of
 * `TaskClient`: this `findFirst` takes a different `where` from the one the
 * transactions use, and the zone read belongs to no other function here.
 */
export interface DumpTodayClient {
  user: {
    findUnique: (
      args: FindTimeZoneArgs,
    ) => Promise<{ timezone: string } | null>;
  };
  task: {
    findFirst: (args: ProbeDumpArgs) => Promise<{ id: string } | null>;
  };
}

export interface ListTasksFilter {
  status?: TaskStatus | undefined;
}

/**
 * What an id that matched no row of this user's gets. Worded exactly like the
 * path-less 404 (`middleware/notFound.ts`), so a task belonging to someone else
 * reads the same as one that never existed — the response is no existence
 * oracle.
 */
function taskNotFound(): AppError {
  return new AppError(404, "Not Found");
}

/** Field by field, never a spread: the DTO is the contract, not the row. */
function toTaskDto(row: TaskRow): Task {
  return {
    id: row.id,
    title: row.title,
    project: row.project,
    estimateMin: row.estimateMin,
    priority: row.priority,
    dueAt: row.dueAt === null ? null : row.dueAt.toISOString(),
    status: row.status,
    source: row.source,
    deferCount: row.deferCount,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * ISO string → `Date`. Safe without a validity check: the only callers are
 * below, and both take a value `dueAtSchema` has already parsed.
 */
function toDueAt(dueAt: string): Date {
  return new Date(dueAt);
}

/**
 * Translates a validated patch into Prisma's `data`. An absent key is left out
 * entirely — Prisma leaves the column alone — while an explicit `null` is
 * passed through, which is how `project`, `estimateMin` and `dueAt` get
 * cleared. `=== undefined` is the test for absence rather than `in`, because
 * JSON cannot carry an explicit `undefined` in the first place.
 */
function toUpdateData(input: UpdateTaskInput): TaskUpdateData {
  const data: TaskUpdateData = {};

  if (input.title !== undefined) {
    data.title = input.title;
  }
  if (input.project !== undefined) {
    data.project = input.project;
  }
  if (input.estimateMin !== undefined) {
    data.estimateMin = input.estimateMin;
  }
  if (input.priority !== undefined) {
    data.priority = input.priority;
  }
  if (input.status !== undefined) {
    data.status = input.status;
  }
  if (input.dueAt !== undefined) {
    data.dueAt = input.dueAt === null ? null : toDueAt(input.dueAt);
  }

  return data;
}

/** This user's tasks, optionally narrowed to one status. */
export async function listTasks(
  userId: string,
  filter: ListTasksFilter,
  client: TaskClient = prisma,
): Promise<Task[]> {
  const rows = await client.task.findMany({
    where: {
      userId,
      // Omitted rather than passed as `undefined`, so an absent filter is
      // visibly "no condition" in the statement this builds.
      ...(filter.status === undefined ? {} : { status: filter.status }),
    },
    orderBy: TASK_ORDER_BY,
    select: TASK_SELECT,
  });

  return rows.map(toTaskDto);
}

/**
 * Creates a task for this user. `status` is left to the column default, which
 * is `TODO` for every writer; `source` is not — see `MANUAL` above.
 */
export async function createTask(
  userId: string,
  input: CreateTaskInput,
  client: TaskClient = prisma,
): Promise<Task> {
  const row = await client.task.create({
    data: {
      userId,
      title: input.title,
      // `undefined` is Prisma's "not provided", so an omitted optional field
      // takes the column default (`priority` 2, the rest null).
      project: input.project,
      estimateMin: input.estimateMin,
      priority: input.priority,
      dueAt: input.dueAt === undefined ? undefined : toDueAt(input.dueAt),
      source: MANUAL,
    },
    select: TASK_SELECT,
  });

  return toTaskDto(row);
}

/**
 * Creates a batch of tasks for this user — the rows kept from a brain-dump
 * preview — and returns them in request order. `status` is left to the column
 * default as in `createTask`; `source` is `DUMP` on every row, which is why this
 * is not a loop over `createTask` (that one pins `MANUAL`).
 *
 * One `createManyAndReturn`, not an interactive transaction: it compiles to a
 * single multi-row `INSERT ... RETURNING` (Prisma wraps it in its own
 * `BEGIN`/`COMMIT`), so a row Postgres rejects takes the whole batch with it and
 * nothing is partially written — atomic by construction, with no connection held
 * open across application round trips. `RETURNING` follows the `VALUES` list, so
 * the rows come back in the order of `inputs`.
 */
export async function bulkCreateTasks(
  userId: string,
  inputs: CreateTaskInput[],
  client: TaskClient = prisma,
): Promise<Task[]> {
  const rows = await client.task.createManyAndReturn({
    // Field by field, exactly as `createTask` builds its one row: an omitted
    // optional stays `undefined`, which Prisma reads as "not provided", so the
    // stored row takes the default (`priority` 2, the rest null).
    data: inputs.map((input) => ({
      userId,
      title: input.title,
      project: input.project,
      estimateMin: input.estimateMin,
      priority: input.priority,
      dueAt: input.dueAt === undefined ? undefined : toDueAt(input.dueAt),
      source: DUMP,
    })),
    select: TASK_SELECT,
  });

  return rows.map(toTaskDto);
}

/**
 * Whether this user has saved a brain-dump today: at least one `DUMP`-source
 * task created at or after the start of their local day. The day is the stored
 * zone's, built the way `getDaySummary` builds its own — `localDay` for which
 * day `now` falls on, `localDayStart` for the instant it began — so this
 * agrees with every other day boundary in the API.
 *
 * An existence probe (`findFirst` selecting the key alone), not a list or a
 * count: one row answers the question.
 *
 * Known and accepted: the tasks are the only record that a dump was saved, so
 * if the user hard-deletes every task from today's dump the answer goes back
 * to `false`.
 */
export async function hasDumpedToday(
  userId: string,
  now: Date = new Date(),
  client: DumpTodayClient = prisma,
): Promise<boolean> {
  const user = await client.user.findUnique({
    where: { id: userId },
    select: { timezone: true },
  });
  if (user === null) {
    // Below `requireAuth`, so `deserializeUser` found this row in the same
    // request: its absence is a bug, not a client error — a 500, naming no
    // user, as in `services/summary.ts`.
    throw new Error("tasks: the session's user row is gone");
  }

  const zone = resolvableZoneOrDefault(user.timezone);
  const dayStart = localDayStart(localDay(now, zone), zone);

  const row = await client.task.findFirst({
    where: { userId, source: DUMP, createdAt: { gte: dayStart } },
    select: { id: true },
  });

  return row !== null;
}

/**
 * Applies a partial update and returns the stored task. Throws a 404 when the
 * pair matches nothing.
 *
 * `updateMany` rather than `update`, because `update` takes a unique `where`
 * and `id` alone is the only unique this model has — scoping it would mean
 * reading the row first and comparing `userId` in application code, which is a
 * check that can be forgotten. The cost is that `updateMany` returns a count
 * instead of the row, so the read back happens in the same transaction: no
 * window in which another writer's value is the one reported, and nothing
 * written at all when the pair matched no row.
 */
export async function updateTask(
  userId: string,
  id: string,
  input: UpdateTaskInput,
  client: TaskClient = prisma,
): Promise<Task> {
  const data = toUpdateData(input);

  return client.$transaction(async (tx) => {
    const { count } = await tx.task.updateMany({ where: { id, userId }, data });
    if (count === 0) {
      throw taskNotFound();
    }

    const row = await tx.task.findFirst({
      where: { id, userId },
      select: TASK_SELECT,
    });
    if (row === null) {
      // Unreachable while the transaction holds the row it just wrote; treated
      // as "gone" rather than asserted, so a surprise is a 404 and not a 500.
      throw taskNotFound();
    }

    return toTaskDto(row);
  });
}

/**
 * The status a delete converts a task with session history to. Checked against
 * the shared union, like `MANUAL` above.
 */
const DROPPED = "DROPPED" satisfies TaskStatus;

/**
 * Deletes a task — or, when it has focus-session history, moves it to
 * `DROPPED` instead. Returns `null` for the hard delete and the stored task
 * for the conversion; throws a 404 when the pair matches nothing.
 *
 * The policy: a task with at least one `SessionTask` or `SessionSegment` row is
 * never hard-deleted. Both tables cascade from `Task`, so deleting such a task
 * would empty a running session's task set (an end is then refused on every
 * possible body, and no new session can start), cut a switched session's
 * segment chain, and erase the task's time and outcomes from past days'
 * summaries. A task that was never worked has nothing to lose and is deleted
 * exactly as before — its `PlanBlock` rows cascade with it.
 *
 * The schema is deliberately unchanged: the cascade on those two relations
 * stays in the database and becomes unreachable instead. That holds because
 * this API is the single writer of `Task` rows and this function is its only
 * `Task` delete; a delete issued by any other route — or by hand — would still
 * cascade. (Deleting a `User` cascades through everything, which is the point
 * of that one.)
 *
 * A converted task is already-`DROPPED` on a second delete, takes the same
 * path and returns the same shape, so the call is idempotent — and a dropped
 * task with history can therefore never be removed.
 */
export async function deleteTask(
  userId: string,
  id: string,
  client: TaskClient = prisma,
): Promise<Task | null> {
  return client.$transaction(async (tx) => {
    // The lock comes first, and it is what makes check-then-delete safe. At
    // Postgres's default READ COMMITTED, a `startSession` that commits its
    // `SessionTask` insert after the history check below and before the delete
    // would have that row cascaded away — the very defect this function
    // exists to close. `FOR UPDATE` on the task row conflicts with the
    // `FOR KEY SHARE` lock a child-row insert takes on its parent through the
    // foreign key, so a session start already past its insert finishes before
    // this statement returns (and the probes below, each a fresh snapshot, see
    // what it wrote), while one that inserts later waits for this transaction
    // and then finds the row either gone (a foreign-key error, nothing
    // written) or dropped.
    //
    // Raw SQL — the only raw statement in the API — because Prisma's query
    // builder has no row-lock clause. A tagged template, so both values are
    // bound parameters; nothing here is concatenated. Scoped by the
    // `[id, userId]` pair like every other statement in this module, so
    // someone else's task is not even locked.
    const locked =
      await tx.$queryRaw`SELECT id FROM "Task" WHERE id = ${id} AND "userId" = ${userId} FOR UPDATE`;
    if (!Array.isArray(locked) || locked.length === 0) {
      throw taskNotFound();
    }

    const inSession = await tx.sessionTask.findFirst({
      where: { taskId: id, session: { userId } },
      select: { taskId: true },
    });
    // A segment without a `SessionTask` is not a state this API writes, but the
    // schema allows it, and it is measured time all the same — so it is asked
    // about rather than assumed away. Skipped when the first probe has already
    // answered.
    const hasHistory =
      inSession !== null ||
      (await tx.sessionSegment.findFirst({
        where: { taskId: id, session: { userId } },
        select: { id: true },
      })) !== null;

    if (!hasHistory) {
      // `deleteMany`, not `delete`: same reason as `updateTask`'s `updateMany`,
      // and it reports a count instead of throwing Prisma's own not-found
      // error.
      const { count } = await tx.task.deleteMany({ where: { id, userId } });
      if (count === 0) {
        // Unreachable while the transaction holds the row's lock; a 404 rather
        // than an assertion, as in `updateTask`.
        throw taskNotFound();
      }

      return null;
    }

    const { count } = await tx.task.updateMany({
      where: { id, userId },
      data: { status: DROPPED },
    });
    if (count === 0) {
      throw taskNotFound();
    }

    const row = await tx.task.findFirst({
      where: { id, userId },
      select: TASK_SELECT,
    });
    if (row === null) {
      throw taskNotFound();
    }

    return toTaskDto(row);
  });
}
