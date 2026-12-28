import { afterEach, describe, expect, it, vi } from "vitest";

// Prisma is mocked at the module boundary so loading the service never builds a
// real client — and `planner.ts` pulls in `googleCalendar.ts` (for its default
// `freeBusy`), which captures the same singleton at import. Every test passes
// its own `client` and `freeBusy`, so this stand-in is only ever the *unused*
// default: each statement is armed to reject precisely so anything that reached
// for it fails loudly instead of being quietly answered. The spy lives outside
// the factory (`vi.hoisted`) because `vi.mock` is hoisted above the imports.
//
// The service is imported once, statically, rather than re-imported per test
// the way `rollover.test.ts` does it: nothing here depends on module state, and
// a `vi.resetModules()` would make the second load throw — `crypto/tokenCrypto`
// (reached through `googleCalendar.ts` -> `integrations.ts`) deletes
// `TOKEN_ENCRYPTION_KEY` from the environment as it reads it, so only the first
// import of a worker finds a key.
const db = vi.hoisted(() => ({
  reject: vi.fn(() =>
    Promise.reject(new Error("the default client must not be used")),
  ),
}));

vi.mock("@mise/db", () => ({
  prisma: {
    dailyPlan: { findUnique: db.reject, upsert: db.reject },
    planBlock: { deleteMany: db.reject, createManyAndReturn: db.reject },
    task: { findMany: db.reject },
    // Reached only through the default `getFreeBlocksForDay`.
    integration: { upsert: db.reject, findUnique: db.reject },
    user: { findUnique: db.reject },
    $transaction: db.reject,
  },
}));

import { AppError } from "../errors.js";
import type { TimeInterval } from "./googleCalendar.js";
import {
  DEFAULT_ESTIMATE_MIN,
  fitTasksIntoBlocks,
  getPlan,
  planDay,
  updatePlanBlock,
  type FreeBusyLookup,
  type PlanBlockClient,
  type PlanBlockTransactionClient,
  type PlannableTask,
  type PlannerClient,
  type PlannerTransactionClient,
} from "./planner.js";

const USER_ID = "user-cuid-m6t3";
/** A second user, present in every fake table and never to be touched. */
const OTHER_USER_ID = "user-cuid-m6t3-other";

/**
 * The statement shapes, read off the service's own narrowed interfaces rather
 * than restated — a changed argument type fails to compile here.
 */
type FindTasksArgs = Parameters<PlannerClient["task"]["findMany"]>[0];
type FindPlanArgs = Parameters<PlannerClient["dailyPlan"]["findUnique"]>[0];
type UpsertArgs = Parameters<
  PlannerTransactionClient["dailyPlan"]["upsert"]
>[0];
type DeleteArgs = Parameters<
  PlannerTransactionClient["planBlock"]["deleteMany"]
>[0];
type CreateArgs = Parameters<
  PlannerTransactionClient["planBlock"]["createManyAndReturn"]
>[0];

/** What the write reads back, and what a stored read returns. */
type CreatedBlock = Awaited<
  ReturnType<PlannerTransactionClient["planBlock"]["createManyAndReturn"]>
>[number];
type StoredPlan = NonNullable<
  Awaited<ReturnType<PlannerClient["dailyPlan"]["findUnique"]>>
>;
type StoredBlock = StoredPlan["blocks"][number];

/**
 * The UTC midnight that stands for a calendar date, which is how Prisma reads
 * and writes the `@db.Date` column `DailyPlan.date` is — so it is also the key
 * the plan is addressed by and the day the DTO renders.
 */
const DAY = new Date("2026-12-07T00:00:00.000Z");
const DAY_KEY = "2026-12-07";

/** An instant on `DAY`, in UTC, so the arithmetic is readable. */
function at(time: `${number}:${number}`): Date {
  return new Date(`${DAY_KEY}T${time}:00.000Z`);
}

function gap(
  start: `${number}:${number}`,
  end: `${number}:${number}`,
): TimeInterval {
  return { start: at(start), end: at(end) };
}

function iso(time: `${number}:${number}`): string {
  return at(time).toISOString();
}

const CREATED_AT = new Date("2026-12-01T08:00:00.000Z");

/** A task row as `PLANNABLE_TASK_SELECT` returns it, plus its owner. */
interface TaskRow extends PlannableTask {
  userId: string;
}

function task(id: string, overrides: Partial<TaskRow> = {}): TaskRow {
  return {
    id,
    userId: USER_ID,
    title: `title of ${id}`,
    project: null,
    estimateMin: null,
    priority: 2,
    dueAt: null,
    status: "TODO",
    source: "DUMP",
    deferCount: 0,
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    ...overrides,
  };
}

/**
 * The row as `PLANNABLE_TASK_SELECT` returns it: field by field, never a
 * spread, so the double hands back exactly the selected columns and the
 * `userId` it filtered on cannot ride along.
 */
function plannable(row: TaskRow): PlannableTask {
  return {
    id: row.id,
    title: row.title,
    project: row.project,
    estimateMin: row.estimateMin,
    priority: row.priority,
    dueAt: row.dueAt,
    status: row.status,
    source: row.source,
    deferCount: row.deferCount,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function ids(tasks: readonly { id: string }[]): string[] {
  return tasks.map((row) => row.id);
}

/** Asserts a single recorded statement and hands it back, typed. */
function only<T>(rows: readonly T[], label: string): T {
  expect(rows, `expected exactly one ${label}`).toHaveLength(1);

  return rows[0] as T;
}

interface PlanStoreRow {
  id: string;
  userId: string;
  date: Date;
}

interface BlockStoreRow {
  id: string;
  planId: string;
  taskId: string;
  scheduledStart: Date;
  scheduledEnd: Date;
  sortOrder: number;
}

/** One recorded statement: its arguments and the client it ran on. */
interface Recorded<A> {
  args: A;
  tx: PlannerTransactionClient;
}

/** A recorded calendar lookup, and whether a transaction was open for it. */
interface FreeBusyCall {
  userId: string;
  date: Date;
  openTransactions: number;
}

interface HarnessOptions {
  tasks?: TaskRow[];
  plans?: PlanStoreRow[];
  blocks?: BlockStoreRow[];
  free?: TimeInterval[];
  busy?: TimeInterval[];
  /** Fails the insert the way a constraint violation or a dropped connection would. */
  createRejects?: Error;
  /**
   * Rewrites what the insert reads back: reorders the rows, to show the
   * response does not inherit `RETURNING`'s order, or corrupts them, to reach
   * the write's own guard.
   */
  mangleCreated?: (rows: CreatedBlock[]) => CreatedBlock[];
}

interface Harness {
  client: PlannerClient;
  freeBusy: FreeBusyLookup;
  freeBusyCalls: FreeBusyCall[];
  /** The fake tables, mutated in place by the doubles. */
  plans: PlanStoreRow[];
  blocks: BlockStoreRow[];
  tasks: TaskRow[];
  taskReads: FindTasksArgs[];
  planReads: FindPlanArgs[];
  upserts: Recorded<UpsertArgs>[];
  deletes: Recorded<DeleteArgs>[];
  creates: Recorded<CreateArgs>[];
  /** Statement names in the order they ran, transaction boundaries included. */
  trace: string[];
  transactions: () => number;
}

/**
 * A row-backed client double over three fake tables. `$transaction` is the
 * house shape — `(run) => run(tx)` — with two additions the planner's own
 * properties need:
 *
 * - it snapshots the plan and block tables and restores them when the callback
 *   rejects, which is what Prisma's interactive transaction does and what makes
 *   "nothing was written" an observable fact rather than an unasserted hope;
 * - it builds a fresh transaction client per call whose statements record the
 *   client they ran on, so a test can prove all three writes shared one
 *   transaction instead of one escaping to the outer client.
 *
 * The reads honour their arguments rather than answering a fixed value: the
 * task read filters by the `userId` and statuses in the `where`, and the plan
 * read keys on the `[userId, date]` composite and sorts the nested blocks by
 * the `orderBy` it was given. That is the point of the double — a statement
 * scoped to the wrong user, or a read that dropped its `orderBy`, shows up as
 * the wrong rows instead of passing on a recorded argument.
 */
function harness(options: HarnessOptions = {}): Harness {
  const tasks = options.tasks ?? [];
  const plans = (options.plans ?? []).map((plan) => ({ ...plan }));
  const blocks = (options.blocks ?? []).map((block) => ({ ...block }));
  const free = options.free ?? [];
  const busy = options.busy ?? [];

  const taskReads: FindTasksArgs[] = [];
  const planReads: FindPlanArgs[] = [];
  const upserts: Recorded<UpsertArgs>[] = [];
  const deletes: Recorded<DeleteArgs>[] = [];
  const creates: Recorded<CreateArgs>[] = [];
  const freeBusyCalls: FreeBusyCall[] = [];
  const trace: string[] = [];
  let transactions = 0;
  let open = 0;
  let planSeq = 0;
  let blockSeq = 0;

  function taskRow(taskId: string): TaskRow {
    const row = tasks.find((candidate) => candidate.id === taskId);
    expect(row, `expected a ${taskId} row behind the block`).toBeDefined();

    return row as TaskRow;
  }

  function storedBlock(row: BlockStoreRow): StoredBlock {
    const owner = taskRow(row.taskId);

    return {
      id: row.id,
      taskId: row.taskId,
      scheduledStart: row.scheduledStart,
      scheduledEnd: row.scheduledEnd,
      sortOrder: row.sortOrder,
      task: {
        title: owner.title,
        project: owner.project,
        estimateMin: owner.estimateMin,
        priority: owner.priority,
        status: owner.status,
      },
    };
  }

  const runTransaction = async <T>(
    run: (tx: PlannerTransactionClient) => Promise<T>,
  ): Promise<T> => {
    transactions += 1;
    open += 1;
    trace.push("begin");
    const planSnapshot = plans.map((plan) => ({ ...plan }));
    const blockSnapshot = blocks.map((block) => ({ ...block }));

    const tx: PlannerTransactionClient = {
      dailyPlan: {
        upsert: (args) => {
          upserts.push({ args, tx });
          trace.push("upsert");
          const { userId, date } = args.where.userId_date;
          const existing = plans.find(
            (plan) =>
              plan.userId === userId && plan.date.getTime() === date.getTime(),
          );
          if (existing !== undefined) {
            return Promise.resolve({ id: existing.id, date: existing.date });
          }

          planSeq += 1;
          const created: PlanStoreRow = {
            id: `plan-new-${planSeq}`,
            userId: args.create.userId,
            date: args.create.date,
          };
          plans.push(created);

          return Promise.resolve({ id: created.id, date: created.date });
        },
      },
      planBlock: {
        deleteMany: (args) => {
          deletes.push({ args, tx });
          trace.push("deleteBlocks");
          const doomed = blocks.filter(
            (block) => block.planId === args.where.planId,
          );
          for (const block of doomed) {
            blocks.splice(blocks.indexOf(block), 1);
          }

          return Promise.resolve({ count: doomed.length });
        },
        createManyAndReturn: (args) => {
          creates.push({ args, tx });
          trace.push("createBlocks");
          if (options.createRejects !== undefined) {
            return Promise.reject(options.createRejects);
          }

          const written = args.data.map((row) => {
            blockSeq += 1;

            return { id: `block-new-${blockSeq}`, ...row };
          });
          blocks.push(...written);
          const rows: CreatedBlock[] = written.map((row) => ({
            id: row.id,
            taskId: row.taskId,
            scheduledStart: row.scheduledStart,
            scheduledEnd: row.scheduledEnd,
            sortOrder: row.sortOrder,
          }));

          return Promise.resolve(
            options.mangleCreated === undefined
              ? rows
              : options.mangleCreated(rows),
          );
        },
      },
    };

    try {
      const result = await run(tx);
      trace.push("commit");

      return result;
    } catch (error) {
      plans.splice(0, plans.length, ...planSnapshot);
      blocks.splice(0, blocks.length, ...blockSnapshot);
      trace.push("rollback");

      throw error;
    } finally {
      open -= 1;
    }
  };

  const client: PlannerClient = {
    dailyPlan: {
      findUnique: (args) => {
        planReads.push(args);
        trace.push("findPlan");
        const { userId, date } = args.where.userId_date;
        const plan = plans.find(
          (candidate) =>
            candidate.userId === userId &&
            candidate.date.getTime() === date.getTime(),
        );
        if (plan === undefined) {
          return Promise.resolve(null);
        }

        const direction = args.select.blocks.orderBy.sortOrder;
        const rows = blocks
          .filter((block) => block.planId === plan.id)
          .toSorted((left, right) =>
            direction === "asc"
              ? left.sortOrder - right.sortOrder
              : right.sortOrder - left.sortOrder,
          )
          .map(storedBlock);

        return Promise.resolve({ id: plan.id, date: plan.date, blocks: rows });
      },
    },
    task: {
      findMany: (args) => {
        taskReads.push(args);
        trace.push("findTasks");

        return Promise.resolve(
          tasks
            .filter(
              (row) =>
                row.userId === args.where.userId &&
                args.where.status.in.some((status) => status === row.status),
            )
            .map(plannable),
        );
      },
    },
    $transaction: runTransaction,
  };

  const freeBusy: FreeBusyLookup = (userId, date) => {
    freeBusyCalls.push({ userId, date, openTransactions: open });
    trace.push("freeBusy");

    return Promise.resolve({ free, busy });
  };

  return {
    client,
    freeBusy,
    freeBusyCalls,
    plans,
    blocks,
    tasks,
    taskReads,
    planReads,
    upserts,
    deletes,
    creates,
    trace,
    transactions: () => transactions,
  };
}

afterEach(() => {
  // Only the default-client spy's call log; nothing here stubs or spies.
  vi.clearAllMocks();
});

describe("fitTasksIntoBlocks", () => {
  describe("the planning order", () => {
    it("puts a deadline ahead of a higher priority", () => {
      const dated = task("dated", {
        priority: 3,
        dueAt: new Date("2026-12-08T17:00:00.000Z"),
      });
      const urgentLooking = task("undated-p1", { priority: 1 });

      const { placements } = fitTasksIntoBlocks(
        [urgentLooking, dated],
        [gap("09:00", "11:00")],
      );

      // `dueAt` is the first key: priority 3 with a deadline outranks priority
      // 1 without one. Leading with priority (as `TASK_ORDER_BY` does) fails.
      expect(ids(placements.map((placement) => placement.task))).toEqual([
        "dated",
        "undated-p1",
      ]);
    });

    it("sorts dated tasks by deadline, earliest first", () => {
      const later = task("due-friday", {
        dueAt: new Date("2026-12-11T09:00:00.000Z"),
      });
      const sooner = task("due-today", {
        dueAt: new Date("2026-12-07T23:00:00.000Z"),
      });

      const { placements } = fitTasksIntoBlocks(
        [later, sooner],
        [gap("09:00", "11:00")],
      );

      expect(ids(placements.map((placement) => placement.task))).toEqual([
        "due-today",
        "due-friday",
      ]);
    });

    it("puts undated tasks last, and ties them with each other", () => {
      // Two undated tasks either side of the dated one in input order, so the
      // result cannot be the input order by accident. A null read as "due at
      // the end of time" would still place them last — but it would also make
      // the pair of nulls a tie, which is what the next key is asked to settle.
      const tasks = [
        task("undated-p3", { priority: 3 }),
        task("dated", {
          priority: 3,
          dueAt: new Date("2026-12-20T09:00:00.000Z"),
        }),
        task("undated-p1", { priority: 1 }),
      ];

      const { placements } = fitTasksIntoBlocks(tasks, [gap("09:00", "12:00")]);

      expect(ids(placements.map((placement) => placement.task))).toEqual([
        "dated",
        "undated-p1",
        "undated-p3",
      ]);
    });

    it("puts priority ahead of deferCount", () => {
      const stale = task("p3-deferred-9", { priority: 3, deferCount: 9 });
      const important = task("p1-fresh", { priority: 1, deferCount: 0 });

      const { placements } = fitTasksIntoBlocks(
        [stale, important],
        [gap("09:00", "11:00")],
      );

      expect(ids(placements.map((placement) => placement.task))).toEqual([
        "p1-fresh",
        "p3-deferred-9",
      ]);
    });

    it("puts the most-deferred task first when priority ties", () => {
      // The key the planner exists for, and the one whose direction is easy to
      // get backwards: descending, so a task pushed to tomorrow five times
      // stops being starved.
      const tasks = [
        task("deferred-0", { createdAt: new Date("2026-11-01T08:00:00.000Z") }),
        task("deferred-5", { deferCount: 5 }),
        task("deferred-2", { deferCount: 2 }),
      ];

      const { placements } = fitTasksIntoBlocks(tasks, [gap("09:00", "12:00")]);

      expect(ids(placements.map((placement) => placement.task))).toEqual([
        "deferred-5",
        "deferred-2",
        "deferred-0",
      ]);
    });

    it("breaks the last tie on createdAt, oldest first", () => {
      const due = new Date("2026-12-09T12:00:00.000Z");
      const tasks = [
        task("made-third", {
          dueAt: due,
          createdAt: new Date("2026-12-03T08:00:00.000Z"),
        }),
        task("made-first", {
          dueAt: due,
          createdAt: new Date("2026-12-01T08:00:00.000Z"),
        }),
        task("made-second", {
          dueAt: due,
          createdAt: new Date("2026-12-02T08:00:00.000Z"),
        }),
      ];

      const { placements } = fitTasksIntoBlocks(tasks, [gap("09:00", "12:00")]);

      expect(ids(placements.map((placement) => placement.task))).toEqual([
        "made-first",
        "made-second",
        "made-third",
      ]);
    });

    it("breaks a tie on id, ascending, when even createdAt ties", () => {
      // The brain-dump case, and the reason `createdAt` is not the tiebreak it
      // looks like: every task of one dump is written by a single multi-row
      // INSERT, and a transaction's `now()` does not advance, so they all carry
      // a byte-identical `createdAt` — the fixture default — and tie on all
      // four keys above. Given in descending-id order, so the input order (what
      // the deliberately unordered read happened to return) cannot pass for the
      // answer.
      const tasks = [task("dump-c"), task("dump-b"), task("dump-a")];
      expect(new Set(tasks.map((row) => row.createdAt.getTime())).size).toBe(1);

      const { placements } = fitTasksIntoBlocks(tasks, [gap("09:00", "12:00")]);

      expect(ids(placements.map((placement) => placement.task))).toEqual([
        "dump-a",
        "dump-b",
        "dump-c",
      ]);
    });

    it("schedules a brain-dump's tied tasks the same way whatever order the read returned them in", () => {
      // Why that key is not decoration: the read feeding the fit has no
      // `ORDER BY`, so Postgres may return these four in heap order — which
      // moves when a row is rewritten (a status change) or the plan switches to
      // an index scan. Both the schedule and the overflow queue have to survive
      // that, or "a re-plan of an unchanged day is the same plan" is only
      // usually true.
      const a = task("dump-a");
      const b = task("dump-b");
      const c = task("dump-c");
      const d = task("dump-d");
      // 60 minutes: two 30-minute defaults fit and two are left over, so the
      // permutation could change *which* tasks get planned, not just their
      // order.
      const blocks = [gap("09:00", "10:00")];

      const first = fitTasksIntoBlocks([a, b, c, d], blocks);
      const permuted = fitTasksIntoBlocks([c, a, d, b], blocks);

      expect(permuted).toEqual(first);
      expect(ids(first.placements.map((placement) => placement.task))).toEqual([
        "dump-a",
        "dump-b",
      ]);
      expect(ids(first.overflow)).toEqual(["dump-c", "dump-d"]);
    });

    it("is stable: re-planning the same day produces the same schedule", () => {
      const tasks = [
        task("a", { createdAt: new Date("2026-12-01T08:00:00.000Z") }),
        task("b", { createdAt: new Date("2026-12-02T08:00:00.000Z") }),
        task("c", { createdAt: new Date("2026-12-03T08:00:00.000Z") }),
      ];
      const blocks = [gap("09:00", "10:30")];

      const first = fitTasksIntoBlocks(tasks, blocks);
      const second = fitTasksIntoBlocks(tasks, blocks);

      expect(second).toEqual(first);
      // And the caller's arrays are untouched — `toSorted`, not `sort`: the
      // read that produced the list is not this function's to reorder, and a
      // mutated `freeBlocks` would make the second fit start from the first's
      // cursors.
      expect(ids(tasks)).toEqual(["a", "b", "c"]);
      expect(blocks[0]).toEqual(gap("09:00", "10:30"));
    });
  });

  describe("durations", () => {
    it("plans a task with no estimate for DEFAULT_ESTIMATE_MIN", () => {
      expect(DEFAULT_ESTIMATE_MIN).toBe(30);

      const { placements, overflow } = fitTasksIntoBlocks(
        [task("no-estimate", { estimateMin: null })],
        [gap("09:00", "17:00")],
      );

      const placement = only(placements, "placement");
      expect(placement.scheduledStart.toISOString()).toBe(iso("09:00"));
      expect(placement.scheduledEnd.toISOString()).toBe(iso("09:30"));
      expect(overflow).toEqual([]);
    });

    it("honours a custom defaultEstimateMin", () => {
      const tasks = [
        task("first", { createdAt: new Date("2026-12-01T08:00:00.000Z") }),
        task("second", { createdAt: new Date("2026-12-02T08:00:00.000Z") }),
        task("third", { createdAt: new Date("2026-12-03T08:00:00.000Z") }),
      ];

      const { placements, overflow } = fitTasksIntoBlocks(
        tasks,
        [gap("09:00", "10:30")],
        { defaultEstimateMin: 45 },
      );

      // Two 45s fill the 90-minute gap exactly; the third has nowhere to go.
      // At the 30-minute default all three would fit, so the option is doing
      // the work here and not being quietly ignored.
      expect(
        placements.map((placement) => [
          placement.task.id,
          placement.scheduledStart.toISOString(),
          placement.scheduledEnd.toISOString(),
        ]),
      ).toEqual([
        ["first", iso("09:00"), iso("09:45")],
        ["second", iso("09:45"), iso("10:30")],
      ]);
      expect(ids(overflow)).toEqual(["third"]);
    });

    it("uses each task's own estimate when it has one", () => {
      const tasks = [
        task("ninety", {
          estimateMin: 90,
          createdAt: new Date("2026-12-01T08:00:00.000Z"),
        }),
        task("default", {
          estimateMin: null,
          createdAt: new Date("2026-12-02T08:00:00.000Z"),
        }),
        task("fifteen", {
          estimateMin: 15,
          createdAt: new Date("2026-12-03T08:00:00.000Z"),
        }),
      ];

      const { placements } = fitTasksIntoBlocks(tasks, [gap("09:00", "12:00")]);

      expect(
        placements.map((placement) => [
          placement.task.id,
          placement.scheduledEnd.getTime() - placement.scheduledStart.getTime(),
        ]),
      ).toEqual([
        ["ninety", 90 * 60_000],
        ["default", 30 * 60_000],
        ["fifteen", 15 * 60_000],
      ]);
    });
  });

  describe("the greedy first fit", () => {
    it("packs several tasks into one block back to back, inside its bounds", () => {
      const tasks = [
        task("a", {
          estimateMin: 25,
          createdAt: new Date("2026-12-01T08:00:00.000Z"),
        }),
        task("b", {
          estimateMin: 20,
          createdAt: new Date("2026-12-02T08:00:00.000Z"),
        }),
        task("c", {
          estimateMin: 15,
          createdAt: new Date("2026-12-03T08:00:00.000Z"),
        }),
      ];
      const block = gap("09:00", "10:00");

      const { placements, overflow } = fitTasksIntoBlocks(tasks, [block]);

      expect(placements).toHaveLength(3);
      expect(overflow).toEqual([]);
      // Contiguous: each task starts where the previous one ended, with no gap
      // and no overlap.
      expect(placements[0]?.scheduledStart.toISOString()).toBe(iso("09:00"));
      for (const [index, placement] of placements.entries()) {
        if (index > 0) {
          expect(placement.scheduledStart.getTime()).toBe(
            placements[index - 1]?.scheduledEnd.getTime(),
          );
        }
        // And inside the block, both ends.
        expect(placement.scheduledStart.getTime()).toBeGreaterThanOrEqual(
          block.start.getTime(),
        );
        expect(placement.scheduledEnd.getTime()).toBeLessThanOrEqual(
          block.end.getTime(),
        );
      }
      expect(placements.at(-1)?.scheduledEnd.toISOString()).toBe(iso("10:00"));
    });

    it("fits a task that exactly fills the remaining gap, and overflows one a minute longer", () => {
      const exact = fitTasksIntoBlocks(
        [task("exact", { estimateMin: 60 })],
        [gap("09:00", "10:00")],
      );
      const oneOver = fitTasksIntoBlocks(
        [task("one-over", { estimateMin: 61 })],
        [gap("09:00", "10:00")],
      );

      // The boundary of `cursor + length <= end`: a `<` here would waste the
      // last block of every day.
      expect(exact.placements).toHaveLength(1);
      expect(exact.placements[0]?.scheduledEnd.toISOString()).toBe(
        iso("10:00"),
      );
      expect(exact.overflow).toEqual([]);
      expect(oneOver.placements).toEqual([]);
      expect(ids(oneOver.overflow)).toEqual(["one-over"]);
    });

    it("never splits a task: one too long for every gap overflows while smaller later tasks still fit", () => {
      // 90 minutes of work and 120 minutes of free time, in two 60-minute
      // halves: splitting would place it, and must not.
      const tasks = [
        task("too-long", {
          estimateMin: 90,
          dueAt: new Date("2026-12-07T12:00:00.000Z"),
        }),
        task("small-a", { estimateMin: 30, priority: 1 }),
        task("small-b", { estimateMin: 45, priority: 2 }),
      ];

      const { placements, overflow } = fitTasksIntoBlocks(tasks, [
        gap("09:00", "10:00"),
        gap("11:00", "12:00"),
      ]);

      expect(ids(overflow)).toEqual(["too-long"]);
      // The overflow of the first task does not stop the queue: the two that
      // fit are still placed, and in planning order.
      expect(
        placements.map((placement) => [
          placement.task.id,
          placement.scheduledStart.toISOString(),
          placement.scheduledEnd.toISOString(),
        ]),
      ).toEqual([
        ["small-a", iso("09:00"), iso("09:30")],
        ["small-b", iso("11:00"), iso("11:45")],
      ]);
    });

    it("fills an earlier block's remainder with a later task, so placements are planning order and not clock order", () => {
      const tasks = [
        task("fifty", { estimateMin: 50, priority: 1 }),
        task("sixty", { estimateMin: 60, priority: 2 }),
        task("ten", { estimateMin: 10, priority: 3 }),
      ];

      const { placements, overflow } = fitTasksIntoBlocks(tasks, [
        gap("09:00", "10:00"),
        gap("11:00", "12:00"),
      ]);

      // `ten` goes back into the first block's last ten minutes — earliest
      // fit, not best fit — so the placement list is *not* sorted by start
      // time. That is the contract `planDay` numbers `sortOrder` from.
      expect(
        placements.map((placement) => [
          placement.task.id,
          placement.scheduledStart.toISOString(),
        ]),
      ).toEqual([
        ["fifty", iso("09:00")],
        ["sixty", iso("11:00")],
        ["ten", iso("09:50")],
      ]);
      expect(overflow).toEqual([]);
    });

    it("overflows everything when the day has no free time, in planning order", () => {
      const tasks = [
        task("undated", { priority: 1 }),
        task("dated", {
          priority: 3,
          dueAt: new Date("2026-12-07T16:00:00.000Z"),
        }),
      ];

      const { placements, overflow } = fitTasksIntoBlocks(tasks, []);

      expect(placements).toEqual([]);
      // Still sorted — the overflow is the queue the next plan starts from, so
      // the order has to survive a day with nothing to fit into.
      expect(ids(overflow)).toEqual(["dated", "undated"]);
    });

    it("returns two empty lists for no tasks", () => {
      expect(fitTasksIntoBlocks([], [gap("09:00", "17:00")])).toEqual({
        placements: [],
        overflow: [],
      });
      expect(fitTasksIntoBlocks([], [])).toEqual({
        placements: [],
        overflow: [],
      });
    });

    it("ignores a zero-length free block instead of placing a task in it", () => {
      const { placements, overflow } = fitTasksIntoBlocks(
        [task("thirty", { estimateMin: 30 })],
        [gap("09:00", "09:00"), gap("10:00", "10:30")],
      );

      expect(only(placements, "placement").scheduledStart.toISOString()).toBe(
        iso("10:00"),
      );
      expect(overflow).toEqual([]);
    });
  });
});

describe("planDay", () => {
  /** The open-task read, spelled out rather than derived from the service. */
  const OPEN_TASK_READ = {
    where: { userId: USER_ID, status: { in: ["TODO", "IN_PROGRESS"] } },
    select: {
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
    },
  };

  /** The plan upsert, likewise. */
  const UPSERT = {
    where: { userId_date: { userId: USER_ID, date: DAY } },
    create: { userId: USER_ID, date: DAY },
    // The row-lock serialization mechanism (see `UpsertPlanArgs`): writes the
    // same `date` the row already holds, to take its write lock rather than
    // to change it.
    update: { date: DAY },
    select: { id: true, date: true },
  };

  it("reads only this user's open tasks, with the whole plannable select", async () => {
    const h = harness({
      tasks: [
        task("open-todo"),
        task("open-running", { status: "IN_PROGRESS" }),
        task("settled-done", { status: "DONE" }),
        task("settled-dropped", { status: "DROPPED" }),
        task("other-user", { userId: OTHER_USER_ID }),
      ],
      free: [gap("09:00", "17:00")],
    });

    const plan = await planDay(USER_ID, DAY, h.client, h.freeBusy);

    // Whole-statement equality: a status added to the `in`, a missing `userId`,
    // or a column dropped from the select fails here.
    expect(only(h.taskReads, "task read")).toEqual(OPEN_TASK_READ);
    // And the rows the statement actually reached: the two open ones of this
    // user, neither settled status, and nothing of the other user's. Compared
    // as a set, because these fixtures tie on all four of the planner's other
    // sort keys and it is the id tiebreak that decides their order — *which*
    // rows came back is the whole claim here, and the order they come back in
    // is pinned by the tie tests above instead.
    expect(plan.blocks.map((block) => block.taskId).toSorted()).toEqual(
      ["open-todo", "open-running"].toSorted(),
    );
    expect(plan.blocks).toHaveLength(2);
    expect(db.reject).not.toHaveBeenCalled();
  });

  it("calls the calendar with this user and this day, before the transaction opens", async () => {
    const h = harness({
      tasks: [task("a", { estimateMin: 30 })],
      free: [gap("09:00", "10:00")],
    });

    await planDay(USER_ID, DAY, h.client, h.freeBusy);

    const call = only(h.freeBusyCalls, "calendar lookup");
    expect(call.userId).toBe(USER_ID);
    expect(call.date).toEqual(DAY);
    // The reason the order matters: a Google round trip inside the transaction
    // would hold a Postgres connection open across it.
    expect(call.openTransactions).toBe(0);
    expect(h.trace).toEqual([
      "findTasks",
      "freeBusy",
      "begin",
      "upsert",
      "deleteBlocks",
      "createBlocks",
      "commit",
    ]);
    expect(h.transactions()).toBe(1);
  });

  it("writes the fit as blocks numbered from zero, all on one transaction", async () => {
    const h = harness({
      tasks: [
        task("first", {
          estimateMin: 25,
          project: "mise",
          priority: 1,
          createdAt: new Date("2026-12-01T08:00:00.000Z"),
        }),
        task("second", {
          estimateMin: 20,
          priority: 1,
          createdAt: new Date("2026-12-02T08:00:00.000Z"),
        }),
      ],
      free: [gap("09:00", "10:00")],
      busy: [gap("12:00", "13:00")],
    });

    const plan = await planDay(USER_ID, DAY, h.client, h.freeBusy);

    expect(only(h.upserts, "upsert").args).toEqual(UPSERT);
    const create = only(h.creates, "insert").args;
    expect(create.data).toEqual([
      {
        planId: "plan-new-1",
        taskId: "first",
        scheduledStart: at("09:00"),
        scheduledEnd: at("09:25"),
        sortOrder: 0,
      },
      {
        planId: "plan-new-1",
        taskId: "second",
        scheduledStart: at("09:25"),
        scheduledEnd: at("09:45"),
        sortOrder: 1,
      },
    ]);
    expect(create.select).toEqual({
      id: true,
      taskId: true,
      scheduledStart: true,
      scheduledEnd: true,
      sortOrder: true,
    });
    // All three writes on the same `tx` object: an insert on the outer client
    // would commit even when the delete rolled back.
    expect(h.deletes[0]?.tx).toBe(h.upserts[0]?.tx);
    expect(h.creates[0]?.tx).toBe(h.upserts[0]?.tx);
    // The response: block DTOs carrying the task fields the write already held,
    // ISO instants, and the day key.
    expect(plan).toEqual({
      id: "plan-new-1",
      date: DAY_KEY,
      blocks: [
        {
          id: "block-new-1",
          taskId: "first",
          title: "title of first",
          project: "mise",
          estimateMin: 25,
          priority: 1,
          status: "TODO",
          scheduledStart: iso("09:00"),
          scheduledEnd: iso("09:25"),
          sortOrder: 0,
        },
        {
          id: "block-new-2",
          taskId: "second",
          title: "title of second",
          project: null,
          estimateMin: 20,
          priority: 1,
          status: "TODO",
          scheduledStart: iso("09:25"),
          scheduledEnd: iso("09:45"),
          sortOrder: 1,
        },
      ],
      busy: [{ start: iso("12:00"), end: iso("13:00") }],
      overflow: [],
    });
  });

  it("numbers blocks in planning order even when a later task fills an earlier gap", async () => {
    const h = harness({
      tasks: [
        task("fifty", { estimateMin: 50, priority: 1 }),
        task("sixty", { estimateMin: 60, priority: 2 }),
        task("ten", { estimateMin: 10, priority: 3 }),
      ],
      free: [gap("09:00", "10:00"), gap("11:00", "12:00")],
    });

    const plan = await planDay(USER_ID, DAY, h.client, h.freeBusy);

    // `sortOrder` is the plan's order, not the clock's — block 2 starts before
    // block 1. Sorting the placements by start time before numbering them
    // would quietly change what a stored plan reads back as.
    expect(
      plan.blocks.map((block) => [
        block.sortOrder,
        block.taskId,
        block.scheduledStart,
      ]),
    ).toEqual([
      [0, "fifty", iso("09:00")],
      [1, "sixty", iso("11:00")],
      [2, "ten", iso("09:50")],
    ]);
  });

  it("numbers a brain-dump's tied tasks by id, whatever order the read returned them in", async () => {
    const h = harness({
      // One dump: identical `createdAt`, no deadline, same priority and
      // deferCount. Fixtured in descending-id order, which is the order the
      // double's unordered read hands them to the fit in, so the ids in the
      // response are the comparator's work and not the read's.
      tasks: [
        task("dump-c", { estimateMin: 20 }),
        task("dump-b", { estimateMin: 20 }),
        task("dump-a", { estimateMin: 20 }),
      ],
      free: [gap("09:00", "10:00")],
    });

    const plan = await planDay(USER_ID, DAY, h.client, h.freeBusy);

    expect(
      plan.blocks.map((block) => [
        block.sortOrder,
        block.taskId,
        block.scheduledStart,
      ]),
    ).toEqual([
      [0, "dump-a", iso("09:00")],
      [1, "dump-b", iso("09:20")],
      [2, "dump-c", iso("09:40")],
    ]);
  });

  it("carries each placed task's status onto its block", async () => {
    const h = harness({
      tasks: [
        task("started", {
          estimateMin: 30,
          priority: 1,
          status: "IN_PROGRESS",
        }),
        task("untouched", { estimateMin: 30, priority: 2 }),
      ],
      free: [gap("09:00", "12:00")],
    });

    const plan = await planDay(USER_ID, DAY, h.client, h.freeBusy);

    expect(plan.blocks.map((block) => [block.taskId, block.status])).toEqual([
      ["started", "IN_PROGRESS"],
      ["untouched", "TODO"],
    ]);
  });

  it("returns blocks sorted by sortOrder, whatever order the insert read them back in", async () => {
    // `INSERT ... RETURNING` happens to come back in the order the rows were
    // given, but nothing promises that. Rotated here to sortOrder 1, 2, 0 —
    // neither the order they were written nor start-time order — so a response
    // built from the rows as returned, or sorted by the clock, fails. `getPlan`
    // reads a stored plan back by `sortOrder`; this path has to say the same.
    const scrambled = [1, 2, 0];
    const readBack: number[][] = [];
    const h = harness({
      tasks: [
        task("fifty", { estimateMin: 50, priority: 1 }),
        task("sixty", { estimateMin: 60, priority: 2 }),
        task("ten", { estimateMin: 10, priority: 3 }),
      ],
      free: [gap("09:00", "10:00"), gap("11:00", "12:00")],
      mangleCreated: (rows) => {
        const out = rows.toSorted(
          (left, right) =>
            scrambled.indexOf(left.sortOrder) -
            scrambled.indexOf(right.sortOrder),
        );
        readBack.push(out.map((row) => row.sortOrder));

        return out;
      },
    });

    const plan = await planDay(USER_ID, DAY, h.client, h.freeBusy);

    // The scramble is doing work — without this the assertion below could pass
    // on rows that were already in order.
    expect(readBack).toEqual([scrambled]);
    expect(
      plan.blocks.map((block) => [
        block.sortOrder,
        block.id,
        block.taskId,
        block.scheduledStart,
      ]),
    ).toEqual([
      [0, "block-new-1", "fifty", iso("09:00")],
      [1, "block-new-2", "sixty", iso("11:00")],
      [2, "block-new-3", "ten", iso("09:50")],
    ]);
    // And each block still wears its own task's fields: the join is by the
    // row's `taskId`, not by its position in the returned array.
    expect(
      plan.blocks.map((block) => [block.title, block.estimateMin]),
    ).toEqual([
      ["title of fifty", 50],
      ["title of sixty", 60],
      ["title of ten", 10],
    ]);
  });

  it("persists an empty plan when the day has no free time", async () => {
    const h = harness({
      tasks: [
        task("undated", { priority: 1 }),
        task("dated", {
          priority: 3,
          dueAt: new Date("2026-12-07T16:00:00.000Z"),
        }),
      ],
      free: [],
      busy: [gap("09:00", "17:00")],
    });

    const plan = await planDay(USER_ID, DAY, h.client, h.freeBusy);

    // The plan row is still written — a fully booked day has an empty plan,
    // not no plan — and the insert is skipped rather than asked for nothing.
    expect(h.plans).toEqual([{ id: "plan-new-1", userId: USER_ID, date: DAY }]);
    expect(h.upserts).toHaveLength(1);
    expect(h.deletes).toHaveLength(1);
    expect(h.creates).toHaveLength(0);
    expect(h.blocks).toEqual([]);
    expect(plan.id).toBe("plan-new-1");
    expect(plan.blocks).toEqual([]);
    expect(plan.busy).toEqual([{ start: iso("09:00"), end: iso("17:00") }]);
    expect(ids(plan.overflow)).toEqual(["dated", "undated"]);
    expect(h.trace).toEqual([
      "findTasks",
      "freeBusy",
      "begin",
      "upsert",
      "deleteBlocks",
      "commit",
    ]);
  });

  it("persists an empty plan for a user with no open tasks", async () => {
    const h = harness({
      tasks: [
        task("settled", { status: "DONE" }),
        task("other-user", { userId: OTHER_USER_ID }),
      ],
      free: [gap("09:00", "17:00")],
    });

    const plan = await planDay(USER_ID, DAY, h.client, h.freeBusy);

    expect(h.creates).toHaveLength(0);
    expect(h.blocks).toEqual([]);
    expect(plan).toEqual({
      id: "plan-new-1",
      date: DAY_KEY,
      blocks: [],
      busy: [],
      overflow: [],
    });
    expect(h.plans).toHaveLength(1);
  });

  it("renders the day key from the stored plan's own date column", async () => {
    const h = harness({
      plans: [{ id: "plan-stored", userId: USER_ID, date: DAY }],
      free: [],
    });

    const plan = await planDay(USER_ID, DAY, h.client, h.freeBusy);

    expect(plan.date).toBe(DAY_KEY);
    expect(plan.id).toBe("plan-stored");
  });

  describe("re-planning the same day", () => {
    const OLD_BLOCKS: BlockStoreRow[] = [
      {
        id: "block-old-1",
        planId: "plan-stored",
        taskId: "kept",
        scheduledStart: at("09:00"),
        scheduledEnd: at("09:30"),
        sortOrder: 0,
      },
      {
        id: "block-old-2",
        planId: "plan-stored",
        taskId: "finished",
        scheduledStart: at("09:30"),
        scheduledEnd: at("10:00"),
        sortOrder: 1,
      },
    ];

    function replanHarness(): Harness {
      return harness({
        tasks: [
          task("kept", { estimateMin: 30, priority: 1 }),
          // Settled since the first plan, so the re-plan must not schedule it.
          task("finished", { estimateMin: 30, status: "DONE" }),
          task("new", { estimateMin: 30, priority: 2 }),
        ],
        plans: [{ id: "plan-stored", userId: USER_ID, date: DAY }],
        blocks: OLD_BLOCKS,
        free: [gap("13:00", "14:00")],
      });
    }

    it("deletes the old blocks before writing the new ones", async () => {
      const h = replanHarness();

      await planDay(USER_ID, DAY, h.client, h.freeBusy);

      // Order is the property: inserting first and deleting after would wipe
      // the plan it had just written.
      expect(h.trace).toEqual([
        "findTasks",
        "freeBusy",
        "begin",
        "upsert",
        "deleteBlocks",
        "createBlocks",
        "commit",
      ]);
      expect(only(h.deletes, "delete").args).toEqual({
        where: { planId: "plan-stored" },
      });
    });

    it("leaves no duplicate and no orphan of the previous plan", async () => {
      const h = replanHarness();

      const plan = await planDay(USER_ID, DAY, h.client, h.freeBusy);

      // Two blocks stored, both new: the old ids are gone, no taskId appears
      // twice, and the day did not end up with four blocks.
      expect(h.blocks).toHaveLength(2);
      expect(h.blocks.map((block) => block.id)).toEqual([
        "block-new-1",
        "block-new-2",
      ]);
      expect(h.blocks.map((block) => block.taskId)).toEqual(["kept", "new"]);
      expect(h.blocks.map((block) => block.sortOrder)).toEqual([0, 1]);
      expect(h.blocks.every((block) => block.planId === "plan-stored")).toBe(
        true,
      );
      // The replaced times, not the ones the old rows held.
      expect(plan.blocks.map((block) => block.scheduledStart)).toEqual([
        iso("13:00"),
        iso("13:30"),
      ]);
      // And the plan row survived: same id, one row, no second plan for the
      // same `[userId, date]`.
      expect(h.plans).toEqual([
        { id: "plan-stored", userId: USER_ID, date: DAY },
      ]);
      expect(plan.id).toBe("plan-stored");
    });

    it("is idempotent across two runs in a row", async () => {
      const h = replanHarness();

      const first = await planDay(USER_ID, DAY, h.client, h.freeBusy);
      const second = await planDay(USER_ID, DAY, h.client, h.freeBusy);

      expect(h.blocks).toHaveLength(2);
      expect(h.plans).toHaveLength(1);
      expect(second.blocks.map((block) => block.taskId)).toEqual(
        first.blocks.map((block) => block.taskId),
      );
      expect(second.blocks.map((block) => block.scheduledStart)).toEqual(
        first.blocks.map((block) => block.scheduledStart),
      );
      // Fresh rows each time (the delete-and-rewrite), but no accumulation.
      expect(h.blocks.map((block) => block.id)).toEqual([
        "block-new-3",
        "block-new-4",
      ]);
    });
  });

  describe("atomicity", () => {
    const FAILURE = new Error("insert lost the connection");

    it("writes nothing when a statement inside the transaction fails", async () => {
      const h = harness({
        tasks: [task("a", { estimateMin: 30 })],
        plans: [{ id: "plan-stored", userId: USER_ID, date: DAY }],
        blocks: [
          {
            id: "block-old-1",
            planId: "plan-stored",
            taskId: "a",
            scheduledStart: at("09:00"),
            scheduledEnd: at("09:30"),
            sortOrder: 0,
          },
        ],
        free: [gap("13:00", "14:00")],
        createRejects: FAILURE,
      });

      await expect(planDay(USER_ID, DAY, h.client, h.freeBusy)).rejects.toBe(
        FAILURE,
      );

      // The delete *was* issued — so what preserved yesterday's block is the
      // rollback, not a skipped statement. A delete committed outside the
      // insert's transaction would leave the day with no plan at all.
      expect(h.deletes).toHaveLength(1);
      expect(h.trace).toEqual([
        "findTasks",
        "freeBusy",
        "begin",
        "upsert",
        "deleteBlocks",
        "createBlocks",
        "rollback",
      ]);
      expect(h.blocks).toEqual([
        {
          id: "block-old-1",
          planId: "plan-stored",
          taskId: "a",
          scheduledStart: at("09:00"),
          scheduledEnd: at("09:30"),
          sortOrder: 0,
        },
      ]);
      expect(h.plans).toEqual([
        { id: "plan-stored", userId: USER_ID, date: DAY },
      ]);
    });

    it("creates no plan row when the failing day had none", async () => {
      const h = harness({
        tasks: [task("a", { estimateMin: 30 })],
        free: [gap("13:00", "14:00")],
        createRejects: FAILURE,
      });

      await expect(
        planDay(USER_ID, DAY, h.client, h.freeBusy),
      ).rejects.toThrow();

      // The upsert ran and its row went back with the rollback: a plan created
      // in its own transaction would survive here as an empty plan.
      expect(h.upserts).toHaveLength(1);
      expect(h.plans).toEqual([]);
      expect(h.blocks).toEqual([]);
    });

    it("rolls back rather than returning a block that names an unplaced task", async () => {
      const h = harness({
        tasks: [task("a", { estimateMin: 30 })],
        free: [gap("13:00", "14:00")],
        mangleCreated: (rows) =>
          rows.map((row) => ({ ...row, taskId: "task-ghost" })),
      });

      // The write's own guard: a stored block whose taskId is not in the fit is
      // a 500, never a block wearing another task's title.
      await expect(planDay(USER_ID, DAY, h.client, h.freeBusy)).rejects.toThrow(
        /names a task not in the fit/,
      );

      expect(h.plans).toEqual([]);
      expect(h.blocks).toEqual([]);
      expect(h.trace.at(-1)).toBe("rollback");
    });
  });

  it("carries this user on every statement and never touches another user's plan", async () => {
    const otherBlock: BlockStoreRow = {
      id: "block-other",
      planId: "plan-other",
      taskId: "other-open",
      scheduledStart: at("09:00"),
      scheduledEnd: at("09:30"),
      sortOrder: 0,
    };
    const h = harness({
      tasks: [
        task("mine", { estimateMin: 30 }),
        task("other-open", { userId: OTHER_USER_ID, estimateMin: 30 }),
      ],
      // The other user's plan is for the *same* day, which is the dangerous
      // case: only the `userId` half of the composite tells them apart.
      plans: [{ id: "plan-other", userId: OTHER_USER_ID, date: DAY }],
      blocks: [otherBlock],
      free: [gap("09:00", "10:00")],
    });

    const plan = await planDay(USER_ID, DAY, h.client, h.freeBusy);

    expect(h.taskReads.every((args) => args.where.userId === USER_ID)).toBe(
      true,
    );
    const upsert = only(h.upserts, "upsert").args;
    expect(upsert.where.userId_date.userId).toBe(USER_ID);
    expect(upsert.create.userId).toBe(USER_ID);
    // `PlanBlock` has no `userId`, so the delete's only scope is a `planId` —
    // and it has to be the one the user-keyed upsert just returned.
    const newPlanId = "plan-new-1";
    expect(plan.id).toBe(newPlanId);
    expect(only(h.deletes, "delete").args.where.planId).toBe(newPlanId);
    expect(
      only(h.creates, "insert").args.data.every(
        (row) => row.planId === newPlanId,
      ),
    ).toBe(true);
    // The other user's rows, byte for byte as they were.
    expect(h.plans).toEqual([
      { id: "plan-other", userId: OTHER_USER_ID, date: DAY },
      { id: newPlanId, userId: USER_ID, date: DAY },
    ]);
    expect(h.blocks.filter((block) => block.planId === "plan-other")).toEqual([
      otherBlock,
    ]);
    // And nothing of theirs leaked into the response.
    expect(plan.blocks.map((block) => block.taskId)).toEqual(["mine"]);
    expect(plan.overflow).toEqual([]);
    expect(db.reject).not.toHaveBeenCalled();
  });

  it("returns overflow as task DTOs, with ISO timestamps", async () => {
    const dueAt = new Date("2026-12-09T17:30:00.000Z");
    const h = harness({
      tasks: [
        task("left-over", {
          estimateMin: 120,
          project: "mise",
          priority: 1,
          dueAt,
          status: "IN_PROGRESS",
          source: "MANUAL",
          deferCount: 2,
        }),
      ],
      free: [gap("09:00", "09:30")],
    });

    const plan = await planDay(USER_ID, DAY, h.client, h.freeBusy);

    expect(plan.blocks).toEqual([]);
    expect(plan.overflow).toEqual([
      {
        id: "left-over",
        title: "title of left-over",
        project: "mise",
        estimateMin: 120,
        priority: 1,
        dueAt: dueAt.toISOString(),
        status: "IN_PROGRESS",
        source: "MANUAL",
        deferCount: 2,
        createdAt: CREATED_AT.toISOString(),
        updatedAt: CREATED_AT.toISOString(),
      },
    ]);
  });
});

describe("getPlan", () => {
  /** The single read, spelled out rather than derived from the service. */
  const FIND_PLAN = {
    where: { userId_date: { userId: USER_ID, date: DAY } },
    select: {
      id: true,
      date: true,
      blocks: {
        select: {
          id: true,
          taskId: true,
          scheduledStart: true,
          scheduledEnd: true,
          sortOrder: true,
          task: {
            select: {
              title: true,
              project: true,
              estimateMin: true,
              priority: true,
              status: true,
            },
          },
        },
        orderBy: { sortOrder: "asc" },
      },
    },
  };

  /**
   * One stored plan whose block rows are deliberately out of `sortOrder`, and
   * whose second block is not chronologically second — so a read that leaned on
   * insertion order, or on the start time, comes back differently.
   */
  function storedHarness(options: Partial<HarnessOptions> = {}): Harness {
    return harness({
      plans: [
        { id: "plan-stored", userId: USER_ID, date: DAY },
        { id: "plan-other", userId: OTHER_USER_ID, date: DAY },
      ],
      blocks: [
        {
          id: "block-c",
          planId: "plan-stored",
          taskId: "ten",
          scheduledStart: at("09:50"),
          scheduledEnd: at("10:00"),
          sortOrder: 2,
        },
        {
          id: "block-a",
          planId: "plan-stored",
          taskId: "fifty",
          scheduledStart: at("09:00"),
          scheduledEnd: at("09:50"),
          sortOrder: 0,
        },
        {
          id: "block-b",
          planId: "plan-stored",
          taskId: "sixty",
          scheduledStart: at("11:00"),
          scheduledEnd: at("12:00"),
          sortOrder: 1,
        },
        {
          id: "block-other",
          planId: "plan-other",
          taskId: "other-open",
          scheduledStart: at("09:00"),
          scheduledEnd: at("09:30"),
          sortOrder: 0,
        },
      ],
      tasks: [
        task("fifty", { estimateMin: 50, project: "mise", priority: 1 }),
        task("sixty", { estimateMin: 60, priority: 2 }),
        task("ten", { estimateMin: 10, priority: 3 }),
        task("other-open", { userId: OTHER_USER_ID }),
      ],
      ...options,
    });
  }

  it("returns null for a day that was never planned, without a second read", async () => {
    const h = harness({ tasks: [task("open")] });

    await expect(getPlan(USER_ID, DAY, h.client)).resolves.toBeNull();

    expect(only(h.planReads, "plan read")).toEqual(FIND_PLAN);
    // No plan, no overflow to compute: the task read is skipped entirely.
    expect(h.taskReads).toEqual([]);
    expect(h.trace).toEqual(["findPlan"]);
    expect(db.reject).not.toHaveBeenCalled();
  });

  it("reads another user's planned day as absent", async () => {
    const h = harness({
      plans: [{ id: "plan-other", userId: OTHER_USER_ID, date: DAY }],
      blocks: [
        {
          id: "block-other",
          planId: "plan-other",
          taskId: "other-open",
          scheduledStart: at("09:00"),
          scheduledEnd: at("09:30"),
          sortOrder: 0,
        },
      ],
      tasks: [task("other-open", { userId: OTHER_USER_ID })],
    });

    // A plan exists for that date — it is just not this user's, and the
    // composite key is the only thing keeping it out of the response.
    await expect(getPlan(USER_ID, DAY, h.client)).resolves.toBeNull();
    expect(h.plans).toHaveLength(1);
    expect(h.blocks).toHaveLength(1);
  });

  it("reads the plan and its blocks in one statement, ordered by sortOrder", async () => {
    const h = storedHarness();

    const plan = await getPlan(USER_ID, DAY, h.client);

    // One plan statement, carrying the nested block select and its `orderBy`.
    expect(only(h.planReads, "plan read")).toEqual(FIND_PLAN);
    expect(h.trace).toEqual(["findPlan", "findTasks"]);
    expect(plan?.blocks.map((block) => block.id)).toEqual([
      "block-a",
      "block-b",
      "block-c",
    ]);
    expect(plan?.blocks.map((block) => block.sortOrder)).toEqual([0, 1, 2]);
    // Stored order, not clock order: block-c starts before block-b.
    expect(plan?.blocks.map((block) => block.scheduledStart)).toEqual([
      iso("09:00"),
      iso("11:00"),
      iso("09:50"),
    ]);
  });

  it("joins each block's task fields into the DTO", async () => {
    const h = storedHarness();

    const plan = await getPlan(USER_ID, DAY, h.client);

    expect(plan?.id).toBe("plan-stored");
    expect(plan?.date).toBe(DAY_KEY);
    expect(plan?.blocks[0]).toEqual({
      id: "block-a",
      taskId: "fifty",
      title: "title of fifty",
      project: "mise",
      estimateMin: 50,
      priority: 1,
      status: "TODO",
      scheduledStart: iso("09:00"),
      scheduledEnd: iso("09:50"),
      sortOrder: 0,
    });
    // `busy` belongs to Google Calendar, which this read does not call.
    expect(plan?.busy).toEqual([]);
  });

  it("reports each block's task status as it stands now, closed ones included", async () => {
    // A block outlives its task being closed: finished in a session, or
    // dropped (by a PATCH or a converted delete) while it was planned.
    const h = storedHarness({
      tasks: [
        task("fifty", { status: "DONE" }),
        task("sixty", { status: "DROPPED" }),
        task("ten", { status: "IN_PROGRESS" }),
        task("other-open", { userId: OTHER_USER_ID }),
      ],
    });

    const plan = await getPlan(USER_ID, DAY, h.client);

    expect(plan?.blocks.map((block) => [block.taskId, block.status])).toEqual([
      ["fifty", "DONE"],
      ["sixty", "DROPPED"],
      ["ten", "IN_PROGRESS"],
    ]);
  });

  it("recomputes overflow as the open tasks this plan did not schedule", async () => {
    const h = storedHarness();
    // Stored in the reverse of planning order, so the read cannot pass by
    // handing back the order the rows came in.
    h.tasks.push(
      task("unplanned-fresh", { priority: 3, deferCount: 0 }),
      task("unplanned-deferred", { priority: 3, deferCount: 4 }),
      // Created after the plan was made: nothing stored could know about it.
      task("unplanned-dated", {
        priority: 3,
        dueAt: new Date("2026-12-08T09:00:00.000Z"),
      }),
      // Planned, then finished: no longer open, so no longer overflow.
      task("settled", { status: "DONE" }),
      // Another user's leftover.
      task("other-left", { userId: OTHER_USER_ID }),
    );

    const plan = await getPlan(USER_ID, DAY, h.client);

    expect(only(h.taskReads, "task read").where.userId).toBe(USER_ID);
    // The three planned tasks are excluded, the settled one and the other
    // user's are not open to this read, and what is left comes back in
    // planning order — dated first, then the more-deferred of the undated.
    expect(ids(plan?.overflow ?? [])).toEqual([
      "unplanned-dated",
      "unplanned-deferred",
      "unplanned-fresh",
    ]);
  });

  it("reports an empty overflow when the plan scheduled everything open", async () => {
    const h = storedHarness();

    const plan = await getPlan(USER_ID, DAY, h.client);

    expect(plan?.overflow).toEqual([]);
    expect(plan?.blocks).toHaveLength(3);
  });

  it("returns a stored plan with no blocks as an empty plan, not as absent", async () => {
    const h = harness({
      plans: [{ id: "plan-empty", userId: USER_ID, date: DAY }],
      tasks: [task("open", { priority: 1 }), task("open-2", { priority: 2 })],
    });

    const plan = await getPlan(USER_ID, DAY, h.client);

    expect(plan).toEqual({
      id: "plan-empty",
      date: DAY_KEY,
      blocks: [],
      busy: [],
      overflow: [
        expect.objectContaining({ id: "open" }),
        expect.objectContaining({ id: "open-2" }),
      ],
    });
  });

  it("reads the plan a planDay run just wrote", async () => {
    const h = harness({
      tasks: [
        task("placed", { estimateMin: 30, priority: 1 }),
        task("left-over", { estimateMin: 90, priority: 2 }),
      ],
      free: [gap("09:00", "09:30")],
      busy: [gap("10:00", "11:00")],
    });

    const written = await planDay(USER_ID, DAY, h.client, h.freeBusy);
    const read = await getPlan(USER_ID, DAY, h.client);

    expect(read?.id).toBe(written.id);
    expect(read?.blocks).toEqual(written.blocks);
    expect(ids(read?.overflow ?? [])).toEqual(["left-over"]);
    // The one documented difference between the two responses.
    expect(written.busy).toEqual([{ start: iso("10:00"), end: iso("11:00") }]);
    expect(read?.busy).toEqual([]);
    expect(db.reject).not.toHaveBeenCalled();
  });
});

describe("updatePlanBlock", () => {
  type UpdateManyArgs = Parameters<
    PlanBlockTransactionClient["planBlock"]["updateMany"]
  >[0];
  type FindBlockArgs = Parameters<
    PlanBlockTransactionClient["planBlock"]["findFirst"]
  >[0];
  type FoundBlock = Awaited<
    ReturnType<PlanBlockTransactionClient["planBlock"]["findFirst"]>
  >;

  /** One recorded statement: its arguments and the transaction client it ran on. */
  interface BlockRecorded<A> {
    args: A;
    tx: PlanBlockTransactionClient;
  }

  interface BlockHarnessOptions {
    plans?: PlanStoreRow[];
    blocks?: BlockStoreRow[];
    tasks?: TaskRow[];
    /** Rewrites the read-back row, to show the response is read rather than echoed. */
    mangleFound?: (row: NonNullable<FoundBlock>) => NonNullable<FoundBlock>;
  }

  interface BlockHarness {
    client: PlanBlockClient;
    plans: PlanStoreRow[];
    blocks: BlockStoreRow[];
    updateManys: BlockRecorded<UpdateManyArgs>[];
    finds: BlockRecorded<FindBlockArgs>[];
    trace: string[];
    transactions: () => number;
  }

  /**
   * A row-backed `PlanBlockClient` double, the same shape as `harness` above
   * but over the narrower `PlanBlockTransactionClient`: `updateMany` and
   * `findFirst` honour the ownership scope (`plan: { userId }`) a real
   * `PlanBlock` row would enforce through the relation join, and both record
   * the transaction client they ran on so a test can prove they share one.
   */
  function blockHarness(options: BlockHarnessOptions = {}): BlockHarness {
    const plans = (options.plans ?? []).map((plan) => ({ ...plan }));
    const blocks = (options.blocks ?? []).map((block) => ({ ...block }));
    const tasks = options.tasks ?? [];

    const updateManys: BlockRecorded<UpdateManyArgs>[] = [];
    const finds: BlockRecorded<FindBlockArgs>[] = [];
    const trace: string[] = [];
    let transactions = 0;

    function taskRow(taskId: string): TaskRow {
      const row = tasks.find((candidate) => candidate.id === taskId);
      expect(row, `expected a ${taskId} row behind the block`).toBeDefined();

      return row as TaskRow;
    }

    function owns(block: BlockStoreRow, userId: string): boolean {
      const plan = plans.find((candidate) => candidate.id === block.planId);

      return plan !== undefined && plan.userId === userId;
    }

    function storedBlock(row: BlockStoreRow): NonNullable<FoundBlock> {
      const owner = taskRow(row.taskId);
      const plan = plans.find((candidate) => candidate.id === row.planId);
      expect(plan, `expected a plan row behind ${row.planId}`).toBeDefined();

      return {
        id: row.id,
        taskId: row.taskId,
        scheduledStart: row.scheduledStart,
        scheduledEnd: row.scheduledEnd,
        sortOrder: row.sortOrder,
        task: {
          title: owner.title,
          project: owner.project,
          estimateMin: owner.estimateMin,
          priority: owner.priority,
          status: owner.status,
        },
        plan: { date: (plan as PlanStoreRow).date },
      };
    }

    const runTransaction = async <T>(
      run: (tx: PlanBlockTransactionClient) => Promise<T>,
    ): Promise<T> => {
      transactions += 1;
      trace.push("begin");

      const tx: PlanBlockTransactionClient = {
        planBlock: {
          updateMany: (args) => {
            updateManys.push({ args, tx });
            trace.push("updateMany");
            const matches = blocks.filter(
              (block) =>
                block.id === args.where.id &&
                owns(block, args.where.plan.userId),
            );
            for (const block of matches) {
              Object.assign(block, args.data);
            }

            return Promise.resolve({ count: matches.length });
          },
          findFirst: (args) => {
            finds.push({ args, tx });
            trace.push("findFirst");
            const row = blocks.find(
              (block) =>
                block.id === args.where.id &&
                owns(block, args.where.plan.userId),
            );
            if (row === undefined) {
              return Promise.resolve(null);
            }

            const found = storedBlock(row);

            return Promise.resolve(
              options.mangleFound === undefined
                ? found
                : options.mangleFound(found),
            );
          },
        },
      };

      try {
        const result = await run(tx);
        trace.push("commit");

        return result;
      } catch (error) {
        trace.push("rollback");
        throw error;
      }
    };

    const client: PlanBlockClient = { $transaction: runTransaction };

    return {
      client,
      plans,
      blocks,
      updateManys,
      finds,
      trace,
      transactions: () => transactions,
    };
  }

  const BLOCK: BlockStoreRow = {
    id: "block-1",
    planId: "plan-1",
    taskId: "task-1",
    scheduledStart: at("09:00"),
    scheduledEnd: at("09:30"),
    sortOrder: 0,
  };

  /** One plan, one block, one task behind it — this user's, unless overridden. */
  function baseHarness(
    overrides: Partial<BlockHarnessOptions> = {},
  ): BlockHarness {
    return blockHarness({
      plans: [{ id: "plan-1", userId: USER_ID, date: DAY }],
      blocks: [BLOCK],
      tasks: [task("task-1")],
      ...overrides,
    });
  }

  it("writes only the times when only times are given, scoped to this user's plan", async () => {
    const h = baseHarness();
    const newStart = at("10:00");
    const newEnd = at("10:30");

    const block = await updatePlanBlock(
      USER_ID,
      "block-1",
      { scheduledStart: newStart, scheduledEnd: newEnd },
      "UTC",
      h.client,
    );

    const call = only(h.updateManys, "updateMany").args;
    expect(call).toEqual({
      where: { id: "block-1", plan: { userId: USER_ID } },
      data: { scheduledStart: newStart, scheduledEnd: newEnd },
    });
    // Absent, not present-and-undefined: `toEqual` alone would miss a
    // `sortOrder: undefined` sneaking into the statement.
    expect("sortOrder" in call.data).toBe(false);
    expect(block.scheduledStart).toBe(newStart.toISOString());
    expect(block.scheduledEnd).toBe(newEnd.toISOString());
  });

  it("writes only sortOrder when only sortOrder is given", async () => {
    const h = baseHarness();

    const block = await updatePlanBlock(
      USER_ID,
      "block-1",
      { sortOrder: 7 },
      "UTC",
      h.client,
    );

    const call = only(h.updateManys, "updateMany").args;
    expect(call).toEqual({
      where: { id: "block-1", plan: { userId: USER_ID } },
      data: { sortOrder: 7 },
    });
    expect("scheduledStart" in call.data).toBe(false);
    expect("scheduledEnd" in call.data).toBe(false);
    expect(block.sortOrder).toBe(7);
  });

  it("writes all three fields when all three are given", async () => {
    const h = baseHarness();
    const newStart = at("11:00");
    const newEnd = at("11:45");

    const block = await updatePlanBlock(
      USER_ID,
      "block-1",
      { scheduledStart: newStart, scheduledEnd: newEnd, sortOrder: 3 },
      "UTC",
      h.client,
    );

    expect(only(h.updateManys, "updateMany").args).toEqual({
      where: { id: "block-1", plan: { userId: USER_ID } },
      data: { scheduledStart: newStart, scheduledEnd: newEnd, sortOrder: 3 },
    });
    expect(block.scheduledStart).toBe(newStart.toISOString());
    expect(block.scheduledEnd).toBe(newEnd.toISOString());
    expect(block.sortOrder).toBe(3);
  });

  it("throws the house 404 when the id names another user's block", async () => {
    const h = baseHarness();

    const rejection = updatePlanBlock(
      OTHER_USER_ID,
      "block-1",
      { sortOrder: 1 },
      "UTC",
      h.client,
    );

    await expect(rejection).rejects.toBeInstanceOf(AppError);
    await expect(rejection).rejects.toMatchObject({
      status: 404,
      message: "Not Found",
    });
    // The ownership-scoped pre-check found nothing of this user's, so the
    // write and the read-back never ran — and the stored row is untouched.
    expect(h.finds).toHaveLength(1);
    expect(h.updateManys).toHaveLength(0);
    expect(h.blocks).toEqual([BLOCK]);
  });

  it("throws the house 404 for an id that names no block at all", async () => {
    const h = baseHarness();

    await expect(
      updatePlanBlock(
        USER_ID,
        "no-such-block",
        { sortOrder: 1 },
        "UTC",
        h.client,
      ),
    ).rejects.toMatchObject({ status: 404, message: "Not Found" });
    expect(h.finds).toHaveLength(1);
    expect(h.updateManys).toHaveLength(0);
  });

  it("reads the block back on the same transaction client the write ran on", async () => {
    const h = baseHarness();

    await updatePlanBlock(
      USER_ID,
      "block-1",
      { sortOrder: 2 },
      "UTC",
      h.client,
    );

    expect(h.trace).toEqual([
      "begin",
      "findFirst",
      "updateMany",
      "findFirst",
      "commit",
    ]);
    expect(h.finds[0]?.tx).toBe(h.updateManys[0]?.tx);
    expect(h.finds[1]?.tx).toBe(h.updateManys[0]?.tx);
    expect(h.transactions()).toBe(1);
  });

  it("selects the task's status on both reads and returns it on the block", async () => {
    // A time edit is still allowed on a closed task's block, and its answer
    // replaces the card: without the status it would turn startable again.
    const h = baseHarness({ tasks: [task("task-1", { status: "DROPPED" })] });

    const block = await updatePlanBlock(
      USER_ID,
      "block-1",
      { sortOrder: 2 },
      "UTC",
      h.client,
    );

    expect(block.status).toBe("DROPPED");
    expect(h.finds).toHaveLength(2);
    for (const find of h.finds) {
      expect(find.args.select.task.select).toEqual({
        title: true,
        project: true,
        estimateMin: true,
        priority: true,
        status: true,
      });
    }
  });

  it("returns the block as the transaction's read-back states it, not as echoed input", async () => {
    // The write asks for `sortOrder: 5`; the read-back is rigged to answer
    // something else, so a response built by merging the input into the old
    // row — instead of actually reading the row back — would show 5 here.
    const h = baseHarness({
      mangleFound: (row) => ({ ...row, sortOrder: 99 }),
    });

    const block = await updatePlanBlock(
      USER_ID,
      "block-1",
      { sortOrder: 5 },
      "UTC",
      h.client,
    );

    expect(block.sortOrder).toBe(99);
  });

  describe("the plan-day window on a times-patch", () => {
    it("accepts times that fall inside the plan's day in a zone ahead of UTC", async () => {
      // Tokyo is UTC+9 year-round, so the plan's day there runs from the
      // previous UTC afternoon to this UTC afternoon — a window a naive
      // same-UTC-day check would get wrong in both directions.
      const h = baseHarness();
      const newStart = new Date("2026-12-06T20:00:00.000Z");
      const newEnd = new Date("2026-12-06T20:30:00.000Z");

      const block = await updatePlanBlock(
        USER_ID,
        "block-1",
        { scheduledStart: newStart, scheduledEnd: newEnd },
        "Asia/Tokyo",
        h.client,
      );

      expect(block.scheduledStart).toBe(newStart.toISOString());
      expect(h.updateManys).toHaveLength(1);
    });

    it("rejects times inside the plan's own UTC calendar day but outside its day in the given zone", async () => {
      // Still 2026-12-07 in UTC, but 04:00 UTC is only 2026-12-06T22:00 in
      // America/Chicago (UTC-6 in December) — before that zone's midnight,
      // so outside the window even though the raw UTC date matches `DAY`.
      const h = baseHarness();

      const rejection = updatePlanBlock(
        USER_ID,
        "block-1",
        { scheduledStart: at("04:00"), scheduledEnd: at("04:30") },
        "America/Chicago",
        h.client,
      );

      await expect(rejection).rejects.toBeInstanceOf(AppError);
      await expect(rejection).rejects.toMatchObject({
        status: 400,
        message: "Block times must fall on the plan's day",
        // Keyed by the wire field, as a failed parse is: the start is the end
        // that fell before the day began, so it is the one named.
        fields: { scheduledStart: "Block times must fall on the plan's day" },
      });
      // Caught before the write: nothing changed.
      expect(h.updateManys).toHaveLength(0);
      expect(h.blocks).toEqual([BLOCK]);
    });

    it("names the end when it is the end that runs past the plan's day", async () => {
      const h = baseHarness();

      // 23:30 → 00:30 the next morning in Chicago (UTC-6 in December).
      const rejection = updatePlanBlock(
        USER_ID,
        "block-1",
        {
          scheduledStart: new Date("2026-12-08T05:30:00.000Z"),
          scheduledEnd: new Date("2026-12-08T06:30:00.000Z"),
        },
        "America/Chicago",
        h.client,
      );

      await expect(rejection).rejects.toMatchObject({
        status: 400,
        fields: { scheduledEnd: "Block times must fall on the plan's day" },
      });
      expect(h.updateManys).toHaveLength(0);
    });

    // F11: the plan day's edges come from the same shift-forward rule as the
    // summary's. Santiago's 2026-09-06 begins at 04:00Z; an hour earlier is
    // 23:00 on the 5th.
    it("bounds a day with no local midnight at its first existing instant", async () => {
      const onTheSixth = {
        plans: [
          {
            id: "plan-1",
            userId: USER_ID,
            date: new Date("2026-09-06T00:00:00.000Z"),
          },
        ],
      };
      const inside = baseHarness(onTheSixth);
      const outside = baseHarness(onTheSixth);

      await expect(
        updatePlanBlock(
          USER_ID,
          "block-1",
          {
            scheduledStart: new Date("2026-09-06T04:00:00.000Z"),
            scheduledEnd: new Date("2026-09-06T04:30:00.000Z"),
          },
          "America/Santiago",
          inside.client,
        ),
      ).resolves.toBeDefined();

      await expect(
        updatePlanBlock(
          USER_ID,
          "block-1",
          {
            scheduledStart: new Date("2026-09-06T03:30:00.000Z"),
            scheduledEnd: new Date("2026-09-06T04:30:00.000Z"),
          },
          "America/Santiago",
          outside.client,
        ),
      ).rejects.toMatchObject({
        status: 400,
        fields: { scheduledStart: "Block times must fall on the plan's day" },
      });
    });

    it("still answers 404, not 400, for a foreign block even with out-of-day times", async () => {
      const h = baseHarness();

      const rejection = updatePlanBlock(
        OTHER_USER_ID,
        "block-1",
        { scheduledStart: at("04:00"), scheduledEnd: at("04:30") },
        "America/Chicago",
        h.client,
      );

      await expect(rejection).rejects.toMatchObject({
        status: 404,
        message: "Not Found",
      });
      // The ownership-scoped pre-check found nothing, so the window was never
      // even checked.
      expect(h.updateManys).toHaveLength(0);
    });

    it("skips the window check for a sortOrder-only patch", async () => {
      // `BLOCK`'s own times (09:00-09:30 on `DAY`) are themselves inside any
      // zone's version of that day, so this does not by itself prove the
      // check was skipped — `h.updateManys` succeeding at all, with no times
      // in the patch to validate, is the point: a sortOrder-only edit never
      // reads or needs the plan's date for a window.
      const h = baseHarness();

      const block = await updatePlanBlock(
        USER_ID,
        "block-1",
        { sortOrder: 9 },
        "Pacific/Kiritimati",
        h.client,
      );

      expect(block.sortOrder).toBe(9);
      expect(h.updateManys).toHaveLength(1);
    });

    it("accepts a block spanning the whole day — both boundaries inclusive", async () => {
      // America/Chicago is UTC-6 in December, so the plan's day runs exactly
      // [2026-12-07T06:00Z, 2026-12-08T06:00Z]. Start at the first instant,
      // end at the last: tightening either comparison to strict fails here,
      // which is what pins the inclusivity decision (a block may end exactly
      // at local midnight).
      const h = baseHarness();
      const dayStart = new Date("2026-12-07T06:00:00.000Z");
      const dayEnd = new Date("2026-12-08T06:00:00.000Z");

      const block = await updatePlanBlock(
        USER_ID,
        "block-1",
        { scheduledStart: dayStart, scheduledEnd: dayEnd },
        "America/Chicago",
        h.client,
      );

      expect(block.scheduledStart).toBe(dayStart.toISOString());
      expect(block.scheduledEnd).toBe(dayEnd.toISOString());
    });

    it("measures a DST-shortened day by its real midnights, not 24 hours", async () => {
      // US DST starts 2026-03-08, so that day in America/Chicago runs 23
      // hours: 2026-03-08T06:00Z (00:00 CST) to 2026-03-09T05:00Z (00:00
      // CDT). A `dayStart + 24h` shortcut would run an hour past the real
      // midnight and accept a block there; this pins that it is rejected.
      const h = baseHarness({
        plans: [
          {
            id: "plan-1",
            userId: USER_ID,
            date: new Date("2026-03-08T00:00:00.000Z"),
          },
        ],
      });

      const rejection = updatePlanBlock(
        USER_ID,
        "block-1",
        {
          // 23:45 CDT on the plan's day...
          scheduledStart: new Date("2026-03-09T04:45:00.000Z"),
          // ...but ending 00:30 CDT on the next local day, inside the hour a
          // fixed 24-hour window would wrongly still cover.
          scheduledEnd: new Date("2026-03-09T05:30:00.000Z"),
        },
        "America/Chicago",
        h.client,
      );
      await expect(rejection).rejects.toMatchObject({ status: 400 });

      // A block ending exactly at the real (23-hour) midnight is accepted.
      const block = await updatePlanBlock(
        USER_ID,
        "block-1",
        {
          scheduledStart: new Date("2026-03-09T04:30:00.000Z"),
          scheduledEnd: new Date("2026-03-09T05:00:00.000Z"),
        },
        "America/Chicago",
        h.client,
      );
      expect(block.scheduledEnd).toBe("2026-03-09T05:00:00.000Z");
    });
  });
});
