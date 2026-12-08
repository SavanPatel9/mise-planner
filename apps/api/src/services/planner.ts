// Day planning — the only module that reads or writes a `DailyPlan` or
// `PlanBlock` row. It answers "what should today look like?" by fitting this
// user's open tasks into the free blocks `services/googleCalendar.ts` computes,
// then storing the result as one plan per user per day.
//
// Every statement carries the user. `DailyPlan` is keyed by the `[userId, date]`
// composite, and `PlanBlock` has no `userId` column of its own — it reaches the
// user through the `planId` of a plan row this module only ever addresses by
// that composite, the same way `services/sessions.ts` reaches a user through
// `session: { userId }`.
//
// Nothing leaves this module as a Prisma row: the mappers below turn the two
// selects into the shared plan DTOs, so a column added to the schema does not
// silently join the wire shape.
import { prisma } from "@mise/db";
import type {
  BusyIntervalDto,
  DayPlanDto,
  PlanBlockDto,
  Task,
  TaskStatus,
} from "@mise/shared";

import {
  getFreeBlocksForDay,
  type DayFreeBusy,
  type TimeInterval,
} from "./googleCalendar.js";

/**
 * How long a task with no `estimateMin` is planned for. Thirty minutes is the
 * guess, not a setting: it is long enough to be worth a block and short enough
 * that a day full of unestimated tasks still gets planned rather than filling on
 * the first two. A task that deserves a different length gets an estimate.
 */
export const DEFAULT_ESTIMATE_MIN = 30;

const MINUTE_MS = 60_000;

/**
 * The statuses a plan schedules — the open ones, matching
 * `UNFINISHED_STATUSES` in `services/rollover.ts`. `DONE` and `DROPPED` are
 * settled and have no claim on the day ahead.
 */
const OPEN_STATUSES = ["TODO", "IN_PROGRESS"] satisfies TaskStatus[];

/**
 * A task as `PLANNABLE_TASK_SELECT` returns it — the shared `Task` DTO with its
 * three timestamps still `Date`s, derived from the DTO so the two cannot drift.
 * Exported because `fitTasksIntoBlocks` takes these rows rather than DTOs: the
 * fit is arithmetic on instants, not on ISO strings.
 *
 * The same row shape `services/tasks.ts` derives, spelled again here rather than
 * shared: that module owns `Task` writes and this one only reads, and a planner
 * that imported its internals would make either module's select the other's
 * business.
 */
export type PlannableTask = Omit<Task, "dueAt" | "createdAt" | "updatedAt"> & {
  dueAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

/**
 * Every column of the shared `Task` DTO, because the tasks that do not fit ride
 * the response whole (`DayPlanDto.overflow`). Guarded the way `TASK_SELECT` in
 * `services/tasks.ts` is: a field added to the DTO fails to compile here until
 * it is selected, and a key that is not a DTO field is rejected as an excess
 * property.
 */
const PLANNABLE_TASK_SELECT = {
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

type PlannableTaskSelect = typeof PLANNABLE_TASK_SELECT;

/** The task fields a `PlanBlockDto` carries from the task row. */
type BlockTaskRow = Pick<
  PlanBlockDto,
  "title" | "project" | "estimateMin" | "priority"
>;

const BLOCK_TASK_SELECT = {
  title: true,
  project: true,
  estimateMin: true,
  priority: true,
} satisfies Record<keyof BlockTaskRow, true>;

type BlockTaskSelect = typeof BLOCK_TASK_SELECT;

/**
 * A `PlanBlock`'s own columns as the two reads return them: the DTO's fields
 * minus the four it borrows from the task, with the scheduled instants still
 * `Date`s.
 */
type BlockRow = Omit<
  PlanBlockDto,
  keyof BlockTaskRow | "scheduledStart" | "scheduledEnd"
> & {
  scheduledStart: Date;
  scheduledEnd: Date;
};

/** What a stored block read returns: its own columns plus the joined task. */
type PlanBlockRow = BlockRow & { task: BlockTaskRow };

/**
 * The join is in the select on purpose, as in `SESSION_TASK_SELECT`
 * (`services/sessions.ts`): the task fields the DTO carries come back with the
 * block row instead of one task query per block.
 */
const PLAN_BLOCK_SELECT = {
  id: true,
  taskId: true,
  scheduledStart: true,
  scheduledEnd: true,
  sortOrder: true,
  task: { select: BLOCK_TASK_SELECT },
} satisfies Record<keyof PlanBlockRow, true | { select: BlockTaskSelect }>;

type PlanBlockSelect = typeof PLAN_BLOCK_SELECT;

/**
 * What the write reads back: the block's own columns and no join. The rows are
 * written from placements this module is still holding, so the task fields are
 * already in memory — and `createManyAndReturn` is a single
 * `INSERT ... RETURNING`, which is not the statement to hang a relation read on.
 */
const CREATED_BLOCK_SELECT = {
  id: true,
  taskId: true,
  scheduledStart: true,
  scheduledEnd: true,
  sortOrder: true,
} satisfies Record<keyof BlockRow, true>;

type CreatedBlockSelect = typeof CREATED_BLOCK_SELECT;

type SortDirection = "asc";

/**
 * The order a stored plan's blocks come back in: the order they were planned.
 * `sortOrder` alone is enough of a key for a plan written by one `planDay` at a
 * time — the write below numbers the rows of one plan consecutively from zero,
 * so no two share a value. Two `planDay` calls racing on the same day can leave
 * duplicated `sortOrder`s (see `planDay`); serializing them is the route layer's
 * job (M6-T4), not this `orderBy`'s.
 */
const PLAN_BLOCK_ORDER_BY: { sortOrder: SortDirection } = { sortOrder: "asc" };

/** The plan columns the DTO carries, as both the upsert and the read select. */
type PlanRow = Pick<DayPlanDto, "id"> & { date: Date };

const PLAN_SELECT = {
  id: true,
  date: true,
} satisfies Record<keyof PlanRow, true>;

/*
 * The per-statement argument shapes. Every one is a `type` alias and not an
 * `interface`, for the reason `services/sessions.ts` sets out: Prisma's methods
 * are generic over their arguments, and TypeScript recovers that type argument
 * only from an anonymous object type — declared as an `interface`, the inference
 * falls back to the model's default payload, and the task joined into
 * `PLAN_BLOCK_SELECT` would vanish from the row type.
 */

/** The day one plan belongs to: this user, and the `@db.Date` day key. */
type PlanScope = { userId_date: { userId: string; date: Date } };

/**
 * The plan row for a day, created if this is the day's first plan. `update` is
 * empty because a re-plan changes nothing *about* the plan row — the blocks it
 * owns are the whole change — and the upsert is here to return the row's id
 * either way.
 */
type UpsertPlanArgs = {
  where: PlanScope;
  create: { userId: string; date: Date };
  update: Record<string, never>;
  select: typeof PLAN_SELECT;
};

/**
 * One day's stored plan with its blocks, as a single statement: the blocks are a
 * nested select rather than a second query keyed by `planId`, so a plan read is
 * one round trip however many blocks it holds.
 */
type FindPlanArgs = {
  where: PlanScope;
  select: typeof PLAN_SELECT & {
    blocks: { select: PlanBlockSelect; orderBy: typeof PLAN_BLOCK_ORDER_BY };
  };
};

/**
 * Clearing a plan's blocks. Keyed by `planId` alone, which is the one statement
 * here that does not name the user — it cannot: `PlanBlock` has no `userId`
 * column. The id it is given came out of the upsert above, which *is* keyed by
 * the user, so a block of someone else's plan is unreachable through this
 * module.
 */
type DeleteBlocksArgs = {
  where: { planId: string };
};

type CreateBlocksArgs = {
  data: {
    planId: string;
    taskId: string;
    scheduledStart: Date;
    scheduledEnd: Date;
    sortOrder: number;
  }[];
  select: CreatedBlockSelect;
};

type FindOpenTasksArgs = {
  where: { userId: string; status: { in: typeof OPEN_STATUSES } };
  select: PlannableTaskSelect;
};

/**
 * The statements the plan write issues *inside* its transaction. Narrowed to
 * those three so the transaction callback cannot reach for a client that is not
 * the transactional one.
 */
export interface PlannerTransactionClient {
  dailyPlan: {
    upsert: (args: UpsertPlanArgs) => Promise<PlanRow>;
  };
  planBlock: {
    deleteMany: (args: DeleteBlocksArgs) => Promise<{ count: number }>;
    createManyAndReturn: (args: CreateBlocksArgs) => Promise<BlockRow[]>;
  };
}

/**
 * The slice of the Prisma client used here, narrowed to the statements this
 * module issues so a test can pass a double instead of a database. The shared
 * singleton is the default argument; nothing here constructs a client.
 */
export interface PlannerClient {
  dailyPlan: {
    findUnique: (args: FindPlanArgs) => Promise<
      | (PlanRow & {
          blocks: PlanBlockRow[];
        })
      | null
    >;
  };
  task: {
    findMany: (args: FindOpenTasksArgs) => Promise<PlannableTask[]>;
  };
  $transaction: <T>(
    run: (tx: PlannerTransactionClient) => Promise<T>,
  ) => Promise<T>;
}

/**
 * The calendar lookup `planDay` fits tasks around — `getFreeBlocksForDay` by
 * default, injectable so the planner's arithmetic can be exercised without a
 * Google account. Its own `deps` parameter is deliberately not part of this
 * type: this module passes a user and a day and nothing else.
 */
export type FreeBusyLookup = (
  userId: string,
  date: Date,
) => Promise<DayFreeBusy>;

/** Options for `fitTasksIntoBlocks`. */
export interface FitOptions {
  /** Minutes a task with no `estimateMin` is planned for. */
  defaultEstimateMin?: number;
}

/** One task placed in time, before anything is stored. */
export interface Placement {
  task: PlannableTask;
  scheduledStart: Date;
  scheduledEnd: Date;
}

/**
 * What the fit decided: the tasks it placed, in schedule order, and the ones it
 * could not, in the order it tried them.
 */
export interface FitResult {
  placements: Placement[];
  overflow: PlannableTask[];
}

/** Field by field, never a spread: the DTO is the contract, not the row. */
function toTaskDto(row: PlannableTask): Task {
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
 * A block row and the task it points at, joined into one DTO. The task comes in
 * as an argument rather than off the row, because the two callers get it from
 * different places: the read joins it, and the write already holds it.
 */
function toPlanBlockDto(row: BlockRow, task: BlockTaskRow): PlanBlockDto {
  return {
    id: row.id,
    taskId: row.taskId,
    title: task.title,
    project: task.project,
    estimateMin: task.estimateMin,
    priority: task.priority,
    scheduledStart: row.scheduledStart.toISOString(),
    scheduledEnd: row.scheduledEnd.toISOString(),
    sortOrder: row.sortOrder,
  };
}

function toBusyIntervalDto(interval: TimeInterval): BusyIntervalDto {
  return {
    start: interval.start.toISOString(),
    end: interval.end.toISOString(),
  };
}

/**
 * The stored `@db.Date` day as the DTO renders it, `YYYY-MM-DD`. Prisma reads
 * that column as the UTC midnight standing for the date (the same fact
 * `services/rollover.ts` builds its day key on), so the date part of the ISO
 * string *is* the day, with no zone arithmetic to get wrong.
 */
function toDayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * `dueAt` ascending with undated tasks last. Undated is not "due at the end of
 * time" — it is "no deadline said anything about this task" — so the pair of
 * nulls is a tie and sorts on the keys below instead.
 */
function compareDueAt(left: Date | null, right: Date | null): number {
  if (left === null) {
    return right === null ? 0 : 1;
  }
  if (right === null) {
    return -1;
  }

  return left.getTime() - right.getTime();
}

/**
 * The order tasks are offered to the day's free blocks in. Five keys, in this
 * order and for these reasons:
 *
 * - `dueAt` ascending, nulls last: a deadline is the one thing in a task that
 *   is not negotiable, so it outranks everything else here.
 * - `priority` ascending (1 = highest): what I said matters, among tasks the
 *   calendar is equally indifferent to.
 * - `deferCount` **descending**: the task pushed to tomorrow five times goes in
 *   today's plan ahead of the one first seen this morning. This is the key the
 *   planner exists for — a plan that kept re-deriving the same order would keep
 *   starving the same tasks.
 * - `createdAt` ascending as the tiebreak, so a re-plan of an unchanged day
 *   produces the same schedule rather than reshuffling.
 * - `id` ascending last, because `createdAt` is not the tiebreak it looks like:
 *   every task of one brain-dump is written by a single multi-row `INSERT`, and
 *   a transaction's `now()` does not advance, so they all carry a byte-identical
 *   `createdAt`. Without this key those tasks tie on all four above and fall
 *   through to the order the unordered read happened to return — Postgres heap
 *   order, which moves when a row is rewritten (a status change) or the plan
 *   switches to an index scan. The id is the total order that makes "a re-plan
 *   of an unchanged day is the same plan" true rather than usually true.
 *
 * Because this comparator is total, the reads that feed it are left unordered:
 * an `ORDER BY` could only agree with it or mislead about what decides the
 * schedule.
 *
 * Deliberately *not* `TASK_ORDER_BY` from `services/tasks.ts`, which leads with
 * `priority` and never looks at `deferCount`. That one orders a list for reading
 * — "what matters most" — and this one orders a queue for scheduling, where a
 * near deadline beats a high priority and age is a claim on the day. Changing
 * either does not imply changing the other.
 */
function compareForPlanning(left: PlannableTask, right: PlannableTask): number {
  const byDueAt = compareDueAt(left.dueAt, right.dueAt);
  if (byDueAt !== 0) {
    return byDueAt;
  }
  if (left.priority !== right.priority) {
    return left.priority - right.priority;
  }
  if (left.deferCount !== right.deferCount) {
    return right.deferCount - left.deferCount;
  }
  const byCreatedAt = left.createdAt.getTime() - right.createdAt.getTime();
  if (byCreatedAt !== 0) {
    return byCreatedAt;
  }

  // Code-unit order, not `localeCompare`: this is an identity tiebreak, and the
  // order only has to be the same one every time.
  if (left.id === right.id) {
    return 0;
  }

  return left.id < right.id ? -1 : 1;
}

/** A free block mid-fit: where the next task in it would start, and its end. */
interface BlockCursor {
  cursor: number;
  end: number;
}

/**
 * Fits tasks into the day's free blocks — pure, with no clock and no
 * dependencies, so the schedule is testable without a calendar or a database.
 *
 * Greedy first fit, in the order `compareForPlanning` sets: each task takes the
 * earliest block with enough room left, and the block's cursor moves on, so one
 * block hosts as many tasks back to back as it holds. Earliest-fit rather than
 * best-fit because the order is the point — a task that matters more should
 * start sooner, not pack more neatly.
 *
 * A task is never split across blocks. A 90-minute task with two 60-minute gaps
 * overflows rather than being halved, which is the honest answer at this
 * granularity: the halves would be two context switches the estimate never
 * accounted for, and splitting is a decision for the user (by splitting the
 * task) rather than for the planner. It does mean a long task can overflow while
 * the day has time left in it.
 *
 * A task with no estimate is planned for `defaultEstimateMin`. Everything that
 * does not fit comes back in `overflow`, still in the order it was tried, so the
 * caller can show "what's left" as the queue the next plan would start from.
 */
export function fitTasksIntoBlocks(
  tasks: readonly PlannableTask[],
  freeBlocks: readonly TimeInterval[],
  { defaultEstimateMin = DEFAULT_ESTIMATE_MIN }: FitOptions = {},
): FitResult {
  const blocks: BlockCursor[] = freeBlocks.map((block) => ({
    cursor: block.start.getTime(),
    end: block.end.getTime(),
  }));

  const placements: Placement[] = [];
  const overflow: PlannableTask[] = [];

  // `toSorted`, not `sort`: the caller's array is its own, and the read that
  // produced it is not this function's to reorder.
  for (const task of tasks.toSorted(compareForPlanning)) {
    const lengthMs = (task.estimateMin ?? defaultEstimateMin) * MINUTE_MS;
    const block = blocks.find((candidate) => {
      return candidate.cursor + lengthMs <= candidate.end;
    });
    if (block === undefined) {
      overflow.push(task);
      continue;
    }

    const scheduledStart = block.cursor;
    block.cursor += lengthMs;
    placements.push({
      task,
      scheduledStart: new Date(scheduledStart),
      scheduledEnd: new Date(block.cursor),
    });
  }

  return { placements, overflow };
}

function toDayPlanDto(
  plan: PlanRow,
  blocks: PlanBlockDto[],
  busy: BusyIntervalDto[],
  overflow: PlannableTask[],
): DayPlanDto {
  return {
    id: plan.id,
    date: toDayKey(plan.date),
    blocks,
    busy,
    overflow: overflow.map(toTaskDto),
  };
}

/**
 * Plans one day for this user and stores it, replacing whatever was planned for
 * that day before.
 *
 * `date` is the UTC midnight standing for a local calendar day, as
 * `DailyPlan.date` (`@db.Date`) holds it — the caller resolves "today" in the
 * user's zone, because this module has no clock.
 *
 * The order of the three steps is deliberate. The tasks are read and the
 * calendar is called *before* the transaction opens: a `freeBusy` call is one or
 * two HTTPS round trips to Google, and holding a Postgres connection — a scarce
 * thing on the free tier — open across them would be paying for Google's
 * latency in database connections. The fit then runs in memory, so the
 * transaction contains only the three writes it needs.
 *
 * Re-planning replaces: the blocks of the day's plan are deleted and rewritten
 * in one transaction, numbered from zero in schedule order, so a second plan of
 * the same day cannot leave the first one's blocks behind or duplicate them. The
 * plan row itself survives — same id, same `[userId, date]` key.
 *
 * That guarantee is about *sequential* re-plans, which is what a single user
 * clicking "re-plan" does. Two `planDay` calls for one `[userId, date]`
 * overlapping in time are not covered: under Postgres' default READ COMMITTED
 * the later transaction's `deleteMany` cannot see rows the earlier one inserted
 * after its snapshot, so the day can end up with both plans' blocks and
 * repeated `sortOrder`s, and the upsert's find-then-create path can lose the
 * race on the `[userId, date]` unique index and surface a bare `P2002`. Neither
 * is fixed here — raising the isolation level would make every re-plan pay for
 * a race a single-user app only hits by double-click, and the fix belongs where
 * the requests arrive: M6-T4 serializes concurrent plan requests at the route.
 */
export async function planDay(
  userId: string,
  date: Date,
  client: PlannerClient = prisma,
  freeBusy: FreeBusyLookup = getFreeBlocksForDay,
): Promise<DayPlanDto> {
  const tasks = await client.task.findMany({
    where: { userId, status: { in: OPEN_STATUSES } },
    select: PLANNABLE_TASK_SELECT,
  });

  const { free, busy } = await freeBusy(userId, date);

  const { placements, overflow } = fitTasksIntoBlocks(tasks, free);

  return client.$transaction(async (tx) => {
    const plan = await tx.dailyPlan.upsert({
      where: { userId_date: { userId, date } },
      create: { userId, date },
      update: {},
      select: PLAN_SELECT,
    });

    // The replace. Scoped by the `planId` the upsert just returned, which is
    // this user's by construction — see `DeleteBlocksArgs`.
    await tx.planBlock.deleteMany({ where: { planId: plan.id } });

    // Skipped rather than asked to insert nothing: a day with no plannable task
    // (or no free time) has an empty plan, not an empty `INSERT`.
    const rows =
      placements.length === 0
        ? []
        : await tx.planBlock.createManyAndReturn({
            data: placements.map((placement, index) => ({
              planId: plan.id,
              taskId: placement.task.id,
              scheduledStart: placement.scheduledStart,
              scheduledEnd: placement.scheduledEnd,
              // Schedule order, not the block's start time: it is what a later
              // hand-edit of the times is read against, and what
              // `PLAN_BLOCK_ORDER_BY` reads a stored plan back by.
              sortOrder: index,
            })),
            select: CREATED_BLOCK_SELECT,
          });

    const placedByTaskId = new Map(
      placements.map((placement) => [placement.task.id, placement.task]),
    );

    // Sorted, not taken as returned: `INSERT ... RETURNING` happens to come back
    // in the order the rows were given, but nothing promises that. `getPlan`
    // returns blocks in `sortOrder`, so this path says so too rather than
    // agreeing by accident.
    const blocks = rows
      .toSorted((left, right) => left.sortOrder - right.sortOrder)
      .map((row) => {
        const task = placedByTaskId.get(row.taskId);
        if (task === undefined) {
          // Unreachable: every row written above came from a placement, and no
          // task is placed twice. Thrown rather than asserted away, so a surprise
          // is a 500 and not a block with someone else's title on it.
          throw new Error(
            "planner: a stored block names a task not in the fit",
          );
        }

        return toPlanBlockDto(row, task);
      });

    return toDayPlanDto(plan, blocks, busy.map(toBusyIntervalDto), overflow);
  });
}

/**
 * The plan stored for this user's day, or `null` when that day was never
 * planned. Keyed by the `[userId, date]` composite, so another user's plan reads
 * as absent rather than as a plan.
 *
 * Two statements, both scoped by the user and neither touching the network. The
 * first brings back the plan and its blocks together (`FindPlanArgs`). The
 * second recomputes `overflow` — the open tasks this plan did not schedule —
 * because it is not a stored column: a task created, finished or deleted since
 * the plan was made changes what is left over, and a persisted list would answer
 * with yesterday's leftovers. It is ordered by `compareForPlanning`, so the
 * leftovers read back as the queue a re-plan would try next.
 *
 * `busy` is empty here, with no second thought: it belongs to Google Calendar,
 * which this read does not call. Only the `planDay` response carries the
 * calendar context the plan was fitted around.
 */
export async function getPlan(
  userId: string,
  date: Date,
  client: PlannerClient = prisma,
): Promise<DayPlanDto | null> {
  const plan = await client.dailyPlan.findUnique({
    where: { userId_date: { userId, date } },
    select: {
      ...PLAN_SELECT,
      blocks: { select: PLAN_BLOCK_SELECT, orderBy: PLAN_BLOCK_ORDER_BY },
    },
  });
  if (plan === null) {
    return null;
  }

  const planned = new Set(plan.blocks.map((block) => block.taskId));
  const open = await client.task.findMany({
    where: { userId, status: { in: OPEN_STATUSES } },
    select: PLANNABLE_TASK_SELECT,
  });

  return toDayPlanDto(
    plan,
    plan.blocks.map((block) => toPlanBlockDto(block, block.task)),
    [],
    open.filter((task) => !planned.has(task.id)).toSorted(compareForPlanning),
  );
}
