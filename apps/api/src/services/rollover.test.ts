import { afterEach, describe, expect, it, vi } from "vitest";

// Prisma is mocked at the module boundary so loading the service never builds a
// real client. Every test passes its own double as the `client` argument, so
// this stand-in is only ever the *unused* default — `$transaction` is armed to
// reject precisely so a statement that reached for it fails loudly instead of
// being quietly answered. The spy lives outside the factory (`vi.hoisted`) so
// it survives the `vi.resetModules()` each load does.
const db = vi.hoisted(() => ({
  transaction: vi.fn(() =>
    Promise.reject(new Error("the default client must not be used")),
  ),
}));

vi.mock("@mise/db", () => ({
  prisma: {
    user: { findUnique: db.transaction, updateMany: db.transaction },
    task: { updateMany: db.transaction },
    session: { findMany: db.transaction, updateMany: db.transaction },
    sessionSegment: { findMany: db.transaction, updateMany: db.transaction },
    $transaction: db.transaction,
  },
}));

import type { TaskStatus } from "@mise/shared";

import type { RolloverClient, RolloverTransactionClient } from "./rollover.js";

const USER_ID = "user-cuid-m3t3";
/** A second user, present in the fake task table and never to be touched. */
const OTHER_USER_ID = "user-cuid-m3t3-other";

/** The three statement shapes, read off the service's own narrowed interface. */
type ReadArgs = Parameters<RolloverTransactionClient["user"]["findUnique"]>[0];
type ClaimArgs = Parameters<RolloverTransactionClient["user"]["updateMany"]>[0];
type DeferArgs = Parameters<RolloverTransactionClient["task"]["updateMany"]>[0];
/** And the four the stale-session close adds. */
type FindSessionsArgs = Parameters<
  RolloverTransactionClient["session"]["findMany"]
>[0];
type StampSessionArgs = Parameters<
  RolloverTransactionClient["session"]["updateMany"]
>[0];
type FindSegmentsArgs = Parameters<
  RolloverTransactionClient["sessionSegment"]["findMany"]
>[0];
type CloseSegmentsArgs = Parameters<
  RolloverTransactionClient["sessionSegment"]["updateMany"]
>[0];

/**
 * The UTC midnight that stands for a calendar date, which is how Prisma reads
 * and writes a `@db.Date` column — so it is also what the claim must compare
 * against and write.
 */
function day(date: `${number}-${number}-${number}`): Date {
  return new Date(`${date}T00:00:00.000Z`);
}

interface UserRow {
  id: string;
  /** The stored zone the rollover now reads instead of an env var. */
  timezone: string;
  lastRolloverOn: Date | null;
}

interface TaskRow {
  id: string;
  userId: string;
  status: TaskStatus;
  deferCount: number;
}

/**
 * The fake task table: both unfinished statuses, both settled ones, and one row
 * of another user's. Returned fresh per test because the double mutates it.
 */
function taskTable(): TaskRow[] {
  return [
    { id: "task-todo", userId: USER_ID, status: "TODO", deferCount: 0 },
    {
      id: "task-in-progress",
      userId: USER_ID,
      status: "IN_PROGRESS",
      deferCount: 3,
    },
    { id: "task-done", userId: USER_ID, status: "DONE", deferCount: 1 },
    { id: "task-dropped", userId: USER_ID, status: "DROPPED", deferCount: 2 },
    { id: "task-other", userId: OTHER_USER_ID, status: "TODO", deferCount: 0 },
  ];
}

function taskById(tasks: TaskRow[], id: string): TaskRow {
  const row = tasks.find((task) => task.id === id);
  expect(row, `expected a ${id} row`).toBeDefined();

  return row as TaskRow;
}

/**
 * Evaluates the claim's `where` against a stored row, rather than comparing it
 * to a literal — so what the assertions below rest on is that the condition
 * *selects* the right rows: a null `lastRolloverOn` matches, a date behind today
 * matches, today's own date does not.
 */
function claimMatches(where: ClaimArgs["where"], row: UserRow): boolean {
  if (where.id !== row.id) {
    return false;
  }

  return where.AND.every((and) =>
    and.OR.some((branch) => {
      const condition = branch.lastRolloverOn;
      if (condition === null) {
        return row.lastRolloverOn === null;
      }

      return (
        row.lastRolloverOn !== null &&
        row.lastRolloverOn.getTime() < condition.lt.getTime()
      );
    }),
  );
}

/** Applies a defer statement to the fake table and reports the rows it hit. */
function applyDefer(args: DeferArgs, tasks: TaskRow[]): number {
  const matched = tasks.filter(
    (task) =>
      task.userId === args.where.userId &&
      args.where.status.in.some((status) => status === task.status),
  );

  for (const task of matched) {
    task.deferCount += args.data.deferCount.increment;
  }

  return matched.length;
}

interface SessionRow {
  id: string;
  userId: string;
  plannedMin: number;
  startedAt: Date;
  endedAt: Date | null;
}

interface SegmentRow {
  id: string;
  sessionId: string;
  startedAt: Date;
  endedAt: Date | null;
}

/** The rows a test seeds the session tables with. Both default to empty. */
interface StoredSessions {
  sessions?: SessionRow[];
  segments?: SegmentRow[];
}

/** One statement of the stale-session close, in the order it ran. */
type SessionStatement =
  | { name: "findSessions"; args: FindSessionsArgs }
  | { name: "stampSession"; args: StampSessionArgs }
  | { name: "findSegments"; args: FindSegmentsArgs }
  | { name: "closeSegments"; args: CloseSegmentsArgs };

/**
 * The session half of a transaction double for the tests that are not about
 * sessions: no session is ever open, so the close reads once and writes
 * nothing.
 */
const NO_SESSIONS: Pick<
  RolloverTransactionClient,
  "session" | "sessionSegment"
> = {
  session: {
    findMany: () => Promise.resolve([]),
    updateMany: () => Promise.resolve({ count: 0 }),
  },
  sessionSegment: {
    findMany: () => Promise.resolve([]),
    updateMany: () => Promise.resolve({ count: 0 }),
  },
};

/** One recorded statement: its arguments and the client it ran on. */
interface Recorded<A> {
  args: A;
  tx: RolloverTransactionClient;
}

interface Harness {
  client: RolloverClient;
  user: UserRow;
  tasks: TaskRow[];
  /** The zone read each transaction opens with. */
  reads: Recorded<ReadArgs>[];
  claims: Recorded<ClaimArgs>[];
  defers: Recorded<DeferArgs>[];
  /** Statement names in the order they ran, across all transactions. */
  order: ("claim" | "defer")[];
  /** The same, with the zone read included — `order`'s three-statement form. */
  trace: ("read" | "claim" | "defer")[];
  /** The fake session tables, mutated by the close the way Postgres would. */
  sessions: SessionRow[];
  segments: SegmentRow[];
  /**
   * The stale-session close's statements, in order, each with the client it
   * ran on. Kept out of `order` and `trace`, which stay the rollover's own.
   */
  sessionStatements: (SessionStatement & { tx: RolloverTransactionClient })[];
  transactions: () => number;
}

/**
 * A row-backed client double. `$transaction` is the house shape —
 * `(run) => run(tx)` — and builds a fresh transaction client per call whose two
 * statements record the client they ran on, which is what lets a test prove
 * both halves shared one transaction instead of one escaping to the outer
 * client. The claim writes through to the fake user row, so a second call in the
 * same test is answered the way Postgres would answer it: nothing left to
 * match.
 *
 * `timeZone` is the stored `User.timezone` the rollover reads first; it
 * defaults to UTC, which is also the column default.
 *
 * The session statements are evaluated against `stored` the same way the claim
 * is evaluated against the user row: each `where` is applied to the rows, so a
 * condition that is missing shows up as a row that should not have matched.
 */
function harness(
  lastRolloverOn: Date | null,
  timeZone = "UTC",
  stored: StoredSessions = {},
): Harness {
  const user: UserRow = { id: USER_ID, timezone: timeZone, lastRolloverOn };
  const tasks = taskTable();
  const sessions = stored.sessions ?? [];
  const segments = stored.segments ?? [];
  const sessionStatements: Harness["sessionStatements"] = [];

  /** A segment has no `userId`; it reaches the user through its session. */
  const ownerOf = (segment: SegmentRow): string | undefined =>
    sessions.find((session) => session.id === segment.sessionId)?.userId;
  const reads: Recorded<ReadArgs>[] = [];
  const claims: Recorded<ClaimArgs>[] = [];
  const defers: Recorded<DeferArgs>[] = [];
  const order: ("claim" | "defer")[] = [];
  const trace: ("read" | "claim" | "defer")[] = [];
  let transactions = 0;

  const client: RolloverClient = {
    $transaction: (run) => {
      transactions += 1;

      const tx: RolloverTransactionClient = {
        user: {
          // The zone read the rollover opens with. Recorded in `reads` and in
          // `trace`, but deliberately absent from `order`, which stays the
          // claim-then-defer sequence most tests here assert on.
          findUnique: (args) => {
            reads.push({ args, tx });
            trace.push("read");

            return Promise.resolve({ timezone: user.timezone });
          },
          updateMany: (args) => {
            claims.push({ args, tx });
            order.push("claim");
            trace.push("claim");
            if (!claimMatches(args.where, user)) {
              return Promise.resolve({ count: 0 });
            }

            user.lastRolloverOn = args.data.lastRolloverOn;

            return Promise.resolve({ count: 1 });
          },
        },
        task: {
          updateMany: (args) => {
            defers.push({ args, tx });
            order.push("defer");
            trace.push("defer");

            return Promise.resolve({ count: applyDefer(args, tasks) });
          },
        },
        session: {
          findMany: (args) => {
            sessionStatements.push({ name: "findSessions", args, tx });

            return Promise.resolve(
              sessions
                .filter(
                  (session) =>
                    session.userId === args.where.userId &&
                    session.endedAt === args.where.endedAt &&
                    session.startedAt.getTime() <
                      args.where.startedAt.lt.getTime(),
                )
                .map(({ id, plannedMin, startedAt }) => ({
                  id,
                  plannedMin,
                  startedAt,
                })),
            );
          },
          updateMany: (args) => {
            sessionStatements.push({ name: "stampSession", args, tx });
            const matched = sessions.filter(
              (session) =>
                session.id === args.where.id &&
                session.userId === args.where.userId &&
                session.endedAt === args.where.endedAt,
            );
            for (const session of matched) {
              session.endedAt = args.data.endedAt;
            }

            return Promise.resolve({ count: matched.length });
          },
        },
        sessionSegment: {
          findMany: (args) => {
            sessionStatements.push({ name: "findSegments", args, tx });

            return Promise.resolve(
              segments
                .filter(
                  (segment) =>
                    segment.sessionId === args.where.sessionId &&
                    segment.endedAt === args.where.endedAt &&
                    ownerOf(segment) === args.where.session.userId,
                )
                .map(({ startedAt }) => ({ startedAt })),
            );
          },
          updateMany: (args) => {
            sessionStatements.push({ name: "closeSegments", args, tx });
            const matched = segments.filter(
              (segment) =>
                segment.sessionId === args.where.sessionId &&
                segment.endedAt === args.where.endedAt &&
                segment.startedAt.getTime() <=
                  args.where.startedAt.lte.getTime() &&
                ownerOf(segment) === args.where.session.userId,
            );
            for (const segment of matched) {
              segment.endedAt = args.data.endedAt;
            }

            return Promise.resolve({ count: matched.length });
          },
        },
      };

      return run(tx);
    },
  };

  return {
    client,
    user,
    tasks,
    reads,
    claims,
    defers,
    order,
    trace,
    sessions,
    segments,
    sessionStatements,
    transactions: () => transactions,
  };
}

/**
 * Re-imports the service. The zone now comes from the user's row rather than
 * the environment, so nothing has to be installed before the load — the fresh
 * import stays only so each test gets the module with its mocked `@mise/db`.
 */
async function loadRollover(): Promise<typeof import("./rollover.js")> {
  vi.resetModules();

  return await import("./rollover.js");
}

afterEach(() => {
  vi.resetModules();
  vi.restoreAllMocks();
});

describe("rolloverIfNeeded", () => {
  const NOW = new Date("2026-11-11T14:00:00.000Z");
  const TODAY = day("2026-11-11");

  /** The claim statement, spelled out rather than derived from the service. */
  const CLAIM = {
    where: {
      id: USER_ID,
      AND: [
        { OR: [{ lastRolloverOn: null }, { lastRolloverOn: { lt: TODAY } }] },
      ],
    },
    data: { lastRolloverOn: TODAY },
  };

  /** The defer statement, likewise. */
  const DEFER = {
    where: { userId: USER_ID, status: { in: ["TODO", "IN_PROGRESS"] } },
    data: { deferCount: { increment: 1 } },
  };

  describe("the first request of a new day", () => {
    it("claims the day with exactly the conditional statement", async () => {
      const { rolloverIfNeeded } = await loadRollover();
      const h = harness(day("2026-11-10"));

      await rolloverIfNeeded(USER_ID, NOW, h.client);

      expect(h.claims).toHaveLength(1);
      // Whole-statement equality: an extra condition, a missing one, or a
      // `lastRolloverOn` written as anything but today's UTC midnight fails
      // here. The `lt` bound is the whole concurrency story — `lte` would let
      // a second request re-claim the same day.
      expect(h.claims[0]?.args).toEqual(CLAIM);
      expect(h.user.lastRolloverOn).toEqual(TODAY);
    });

    it("increments deferCount by exactly one, scoped to this user", async () => {
      const { rolloverIfNeeded } = await loadRollover();
      const h = harness(day("2026-11-10"));

      await rolloverIfNeeded(USER_ID, NOW, h.client);

      expect(h.defers).toHaveLength(1);
      expect(h.defers[0]?.args).toEqual(DEFER);
      // And the rows the statement actually moved: the two unfinished ones by
      // one each.
      expect(taskById(h.tasks, "task-todo").deferCount).toBe(1);
      expect(taskById(h.tasks, "task-in-progress").deferCount).toBe(4);
      // The other user's task is untouched, even though it is also TODO.
      expect(taskById(h.tasks, "task-other").deferCount).toBe(0);
    });

    it("claims before it defers, and never touches the default client", async () => {
      const { rolloverIfNeeded } = await loadRollover();
      const h = harness(day("2026-11-10"));

      await rolloverIfNeeded(USER_ID, NOW, h.client);

      // Order is the safety property: deferring first would double-count under
      // a race, because the claim is what serializes the two requests.
      expect(h.order).toEqual(["claim", "defer"]);
      expect(db.transaction).not.toHaveBeenCalled();
    });

    it("issues both statements on one transaction client", async () => {
      const { rolloverIfNeeded } = await loadRollover();
      const h = harness(day("2026-11-10"));

      await rolloverIfNeeded(USER_ID, NOW, h.client);

      expect(h.transactions()).toBe(1);
      // Same `tx` object for both: a defer on the outer client would commit
      // even when the claim rolled back.
      expect(h.defers[0]?.tx).toBe(h.claims[0]?.tx);
    });
  });

  it("rolls a fresh user whose lastRolloverOn is still null", async () => {
    const { rolloverIfNeeded } = await loadRollover();
    const h = harness(null);

    await rolloverIfNeeded(USER_ID, NOW, h.client);

    // The null branch of the `OR` is what makes this match — without it a user
    // who never rolled over would never roll over.
    expect(h.claims[0]?.args).toEqual(CLAIM);
    expect(h.defers).toHaveLength(1);
    expect(h.user.lastRolloverOn).toEqual(TODAY);
    expect(taskById(h.tasks, "task-todo").deferCount).toBe(1);
  });

  it("defers nothing on a second call the same day", async () => {
    const { rolloverIfNeeded } = await loadRollover();
    const h = harness(day("2026-11-10"));

    await rolloverIfNeeded(USER_ID, NOW, h.client);
    await rolloverIfNeeded(
      USER_ID,
      new Date("2026-11-11T19:45:00.000Z"),
      h.client,
    );

    // Two claims, one defer: the second claim matched nothing because the row
    // now reads today, so the second request leaves the counts alone.
    expect(h.claims).toHaveLength(2);
    expect(h.defers).toHaveLength(1);
    expect(h.order).toEqual(["claim", "defer", "claim"]);
    expect(taskById(h.tasks, "task-todo").deferCount).toBe(1);
    expect(taskById(h.tasks, "task-in-progress").deferCount).toBe(4);
  });

  it("does nothing at all when the claim loses the race", async () => {
    const { rolloverIfNeeded } = await loadRollover();
    // The state a concurrent loser re-reads: the winner already committed
    // today's date, so the loser's `where` matches no row.
    const h = harness(TODAY);

    await rolloverIfNeeded(USER_ID, NOW, h.client);

    expect(h.claims).toHaveLength(1);
    expect(h.defers).toHaveLength(0);
    // Still exactly one transaction — the claim is issued either way.
    expect(h.transactions()).toBe(1);
    expect(h.tasks.map((task) => task.deferCount)).toEqual([0, 3, 1, 2, 0]);
  });

  it("never targets a settled status", async () => {
    const { rolloverIfNeeded } = await loadRollover();
    const h = harness(day("2026-11-10"));

    await rolloverIfNeeded(USER_ID, NOW, h.client);

    const statuses = h.defers[0]?.args.where.status.in ?? [];
    expect(statuses).toEqual(["TODO", "IN_PROGRESS"]);
    expect(statuses).not.toContain("DONE");
    expect(statuses).not.toContain("DROPPED");
    // DONE and DROPPED keep the count they ended with.
    expect(taskById(h.tasks, "task-done").deferCount).toBe(1);
    expect(taskById(h.tasks, "task-dropped").deferCount).toBe(2);
  });

  it("charges a multi-day gap one increment, not one per day", async () => {
    const { rolloverIfNeeded } = await loadRollover();
    // Eight days away. A catch-up loop would show up as eight statements, or as
    // one statement with an increment of eight.
    const h = harness(day("2026-11-03"));

    await rolloverIfNeeded(USER_ID, NOW, h.client);

    expect(h.transactions()).toBe(1);
    expect(h.claims).toHaveLength(1);
    expect(h.defers).toHaveLength(1);
    expect(h.defers[0]?.args.data.deferCount.increment).toBe(1);
    expect(taskById(h.tasks, "task-todo").deferCount).toBe(1);
    expect(taskById(h.tasks, "task-in-progress").deferCount).toBe(4);
    // The date jumps straight to today rather than to the next missed day.
    expect(h.user.lastRolloverOn).toEqual(TODAY);
  });

  describe("the zone read", () => {
    /** The read statement, spelled out rather than derived from the service. */
    const READ = { where: { id: USER_ID }, select: { timezone: true } };

    it("reads only this user's timezone column", async () => {
      const { rolloverIfNeeded } = await loadRollover();
      const h = harness(day("2026-11-10"));

      await rolloverIfNeeded(USER_ID, NOW, h.client);

      expect(h.reads).toHaveLength(1);
      // Whole-statement equality: keyed by the id it was handed — on `User`
      // that *is* the user scope — and selecting nothing else. A column added
      // to the `select` would carry data this module has no use for.
      expect(h.reads[0]?.args).toEqual(READ);
    });

    it("reads the zone inside the claim's own transaction, before it", async () => {
      const { rolloverIfNeeded } = await loadRollover();
      const h = harness(day("2026-11-10"));

      await rolloverIfNeeded(USER_ID, NOW, h.client);

      // Read first, and on the same `tx`: a zone read outside the transaction
      // could be answered before another writer changed it, and the claim
      // would then write a day measured in a zone the row no longer holds.
      expect(h.trace).toEqual(["read", "claim", "defer"]);
      expect(h.transactions()).toBe(1);
      expect(h.reads[0]?.tx).toBe(h.claims[0]?.tx);
      expect(h.reads[0]?.tx).toBe(h.defers[0]?.tx);
    });

    it("claims nothing when the user row is gone", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const { rolloverIfNeeded } = await loadRollover();
      const reads: ReadArgs[] = [];
      const claims: ClaimArgs[] = [];
      const defers: DeferArgs[] = [];
      let transactions = 0;
      // Its own double rather than `harness`, which is backed by a row that
      // exists: here `findUnique` answers `null`, the way Postgres answers a
      // session that outlived its user.
      const client: RolloverClient = {
        $transaction: (run) => {
          transactions += 1;

          return run({
            user: {
              findUnique: (args) => {
                reads.push(args);

                return Promise.resolve(null);
              },
              updateMany: (args) => {
                claims.push(args);

                return Promise.resolve({ count: 1 });
              },
            },
            task: {
              updateMany: (args) => {
                defers.push(args);

                return Promise.resolve({ count: 2 });
              },
            },
            ...NO_SESSIONS,
          });
        },
      };

      // Resolves rather than throwing: the caller is a middleware that must
      // not fail the request over bookkeeping, and the session is about to be
      // useless anyway.
      await expect(rolloverIfNeeded(USER_ID, NOW, client)).resolves.toBe(false);

      expect(reads).toHaveLength(1);
      // No zone to measure a day in means no day to claim — and with no claim,
      // no defer. A claim here would advance `lastRolloverOn` on a row the
      // read just failed to find, or (worse) on the wrong row.
      expect(claims).toHaveLength(0);
      expect(defers).toHaveLength(0);
      // Still exactly one transaction, and no second attempt outside it.
      expect(transactions).toBe(1);
      expect(db.transaction).not.toHaveBeenCalled();
      // A missing row is not the unusable-zone fallback: nothing is logged.
      expect(errorSpy).not.toHaveBeenCalled();
    });
  });

  describe("the day boundary", () => {
    // Each case is the same instant read in two zones, which is the whole
    // point: the date is the user's local one, not the server's.
    const CASES: {
      label: string;
      timeZone: string;
      now: string;
      expected: Date;
    }[] = [
      {
        label: "late evening in Chicago is still the local day",
        timeZone: "America/Chicago",
        now: "2026-11-12T03:30:00.000Z",
        expected: day("2026-11-11"),
      },
      {
        label: "the same instant has already turned over in UTC",
        timeZone: "UTC",
        now: "2026-11-12T03:30:00.000Z",
        expected: day("2026-11-12"),
      },
      {
        label: "a minute before local midnight in Chicago",
        timeZone: "America/Chicago",
        now: "2026-11-11T05:59:00.000Z",
        expected: day("2026-11-10"),
      },
      {
        label: "a minute after local midnight in Chicago",
        timeZone: "America/Chicago",
        now: "2026-11-11T06:01:00.000Z",
        expected: day("2026-11-11"),
      },
    ];

    for (const { label, timeZone, now, expected } of CASES) {
      it(label, async () => {
        const { rolloverIfNeeded } = await loadRollover();
        const h = harness(null, timeZone);

        await rolloverIfNeeded(USER_ID, new Date(now), h.client);

        const args = h.claims[0]?.args;
        // Both places the date appears: the bound the claim compares against
        // and the value it writes. A midnight built in local time rather than
        // UTC would be off by the offset and fail here.
        expect(args?.data.lastRolloverOn).toEqual(expected);
        expect(args?.where.AND[0]?.OR[1]?.lastRolloverOn.lt).toEqual(expected);
        expect(args?.data.lastRolloverOn.toISOString()).toBe(
          expected.toISOString(),
        );
      });
    }
  });

  describe("two users at the same instant", () => {
    /** The stored zones, one per row, looked up by the id the service sends. */
    const ZONES: Record<string, string> = {
      [USER_ID]: "America/Chicago",
      [OTHER_USER_ID]: "Asia/Tokyo",
    };

    /**
     * A two-row client double. `findUnique` answers from the id in the `where`
     * rather than from a fixed value, which is the point: a service that read
     * the zone of anything but the user it was handed shows up here as the
     * wrong day.
     */
    function twoUserClient(
      claims: ClaimArgs[],
      defers: DeferArgs[],
    ): RolloverClient {
      return {
        $transaction: (run) =>
          run({
            user: {
              findUnique: ({ where }) => {
                const timezone = ZONES[where.id];

                return Promise.resolve(
                  timezone === undefined ? null : { timezone },
                );
              },
              updateMany: (args) => {
                claims.push(args);

                return Promise.resolve({ count: 1 });
              },
            },
            task: {
              updateMany: (args) => {
                defers.push(args);

                return Promise.resolve({ count: 1 });
              },
            },
            ...NO_SESSIONS,
          }),
      };
    }

    it("claims a different calendar day per stored zone", async () => {
      const { rolloverIfNeeded } = await loadRollover();
      const claims: ClaimArgs[] = [];
      const defers: DeferArgs[] = [];
      const client = twoUserClient(claims, defers);
      // 14:00 on the 11th in Chicago, 05:00 on the *12th* in Tokyo.
      const now = new Date("2026-11-11T20:00:00.000Z");

      await rolloverIfNeeded(USER_ID, now, client);
      await rolloverIfNeeded(OTHER_USER_ID, now, client);

      expect(claims).toHaveLength(2);
      // One instant, two local days: the zone is per user, so a process-wide
      // one (an env var, the server's own) would make these two equal.
      expect(claims[0]?.where.id).toBe(USER_ID);
      expect(claims[0]?.data.lastRolloverOn).toEqual(day("2026-11-11"));
      expect(claims[1]?.where.id).toBe(OTHER_USER_ID);
      expect(claims[1]?.data.lastRolloverOn).toEqual(day("2026-11-12"));
      expect(claims[0]?.data.lastRolloverOn).not.toEqual(
        claims[1]?.data.lastRolloverOn,
      );
      // And each defer stayed with its own user.
      expect(defers.map((defer) => defer.where.userId)).toEqual([
        USER_ID,
        OTHER_USER_ID,
      ]);
    });

    it("measures the same day when both zones agree on it", async () => {
      const { rolloverIfNeeded } = await loadRollover();
      const claims: ClaimArgs[] = [];
      const defers: DeferArgs[] = [];
      const client = twoUserClient(claims, defers);
      // Mid-morning UTC: 04:00 in Chicago, 19:00 in Tokyo, the 11th in both.
      const now = new Date("2026-11-11T10:00:00.000Z");

      await rolloverIfNeeded(USER_ID, now, client);
      await rolloverIfNeeded(OTHER_USER_ID, now, client);

      // The counterpart to the test above: different zones are not *always* a
      // different day, so the one above is about the boundary, not the zones.
      expect(claims[0]?.data.lastRolloverOn).toEqual(day("2026-11-11"));
      expect(claims[1]?.data.lastRolloverOn).toEqual(day("2026-11-11"));
    });
  });

  // Was "an unusable USER_TZ" before the zone moved into the user's row: a
  // typo can no longer reach the column (`routes/settings.schema.ts` validates
  // it), so the bad value is a stored one and must cost a day measured in UTC
  // rather than every request of it.
  describe("an unusable stored zone", () => {
    const BAD_ZONE = "Mars/Olympus_Mons";

    it("falls back to UTC instead of failing the rollover", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const { rolloverIfNeeded } = await loadRollover();
      const h = harness(null, BAD_ZONE);

      await rolloverIfNeeded(
        USER_ID,
        new Date("2026-11-12T03:30:00.000Z"),
        h.client,
      );

      // The UTC day of that instant — the Chicago one would be the 11th.
      expect(h.claims[0]?.args.data.lastRolloverOn).toEqual(day("2026-11-12"));
      expect(h.defers).toHaveLength(1);
    });

    // Replaces the deleted `USER_TZ: "   "` case: a blank value can no longer
    // come from the environment, but the column can still hold one after an
    // out-of-band write, and it must behave like any other unusable zone
    // rather than throw out of the `Intl` constructor.
    it.each(["", "   ", "Etc/Nowhere", "America/Chicago "])(
      "measures the day in UTC for the stored zone %j",
      async (zone) => {
        const errorSpy = vi
          .spyOn(console, "error")
          .mockImplementation(() => {});
        const { rolloverIfNeeded } = await loadRollover();
        const h = harness(null, zone);

        await rolloverIfNeeded(
          USER_ID,
          new Date("2026-11-12T03:30:00.000Z"),
          h.client,
        );

        expect(h.claims[0]?.args.data.lastRolloverOn).toEqual(
          day("2026-11-12"),
        );
        expect(h.defers).toHaveLength(1);
        // One line per rollover, not one per statement.
        expect(errorSpy).toHaveBeenCalledTimes(1);
      },
    );

    it("logs the fallback once per process, not once per request", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const { rolloverIfNeeded } = await loadRollover();
      const first = harness(null, BAD_ZONE);
      const second = harness(day("2026-11-12"), BAD_ZONE);

      await rolloverIfNeeded(
        USER_ID,
        new Date("2026-11-12T03:30:00.000Z"),
        first.client,
      );
      await rolloverIfNeeded(
        USER_ID,
        new Date("2026-11-12T05:30:00.000Z"),
        second.client,
      );

      // The second request still measures its day in UTC but adds no line —
      // the condition persists until the column is rewritten, so repeating
      // the message would only drown the log.
      expect(errorSpy).toHaveBeenCalledTimes(1);
    });

    it("names the column without quoting its value", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const { rolloverIfNeeded } = await loadRollover();
      const h = harness(null, BAD_ZONE);

      await rolloverIfNeeded(USER_ID, NOW, h.client);

      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy.mock.calls[0]?.join(" ")).toContain("User.timezone");
      expect(errorSpy.mock.calls[0]?.join(" ")).not.toContain(BAD_ZONE);
    });
  });

  // F5: a session that is never ended kept its segment open forever. The
  // request that claims a new day now closes it.
  describe("a stale open session", () => {
    /** Local midnight of the day `NOW` falls in, in UTC — the default zone. */
    const DAY_START = new Date("2026-11-11T00:00:00.000Z");

    const at = (iso: string): Date => new Date(iso);

    function openSession(
      id: string,
      startedAt: string,
      plannedMin: number,
      userId: string = USER_ID,
    ): SessionRow {
      return {
        id,
        userId,
        plannedMin,
        startedAt: at(startedAt),
        endedAt: null,
      };
    }

    function openSegment(
      sessionId: string,
      startedAt: string,
      id = `${sessionId}-open`,
    ): SegmentRow {
      return { id, sessionId, startedAt: at(startedAt), endedAt: null };
    }

    function closedSegment(
      sessionId: string,
      startedAt: string,
      endedAt: string,
    ): SegmentRow {
      return {
        id: `${sessionId}-closed-${startedAt}`,
        sessionId,
        startedAt: at(startedAt),
        endedAt: at(endedAt),
      };
    }

    function sessionById(h: Harness, id: string): SessionRow {
      const row = h.sessions.find((session) => session.id === id);
      expect(row, `expected a ${id} session`).toBeDefined();

      return row as SessionRow;
    }

    function segmentById(h: Harness, id: string): SegmentRow {
      const row = h.segments.find((segment) => segment.id === id);
      expect(row, `expected a ${id} segment`).toBeDefined();

      return row as SegmentRow;
    }

    const names = (h: Harness): string[] =>
      h.sessionStatements.map((statement) => statement.name);

    it("closes yesterday's abandoned session at its planned end", async () => {
      const { rolloverIfNeeded } = await loadRollover();
      // 09:00 yesterday, 25 minutes planned, never ended.
      const h = harness(day("2026-11-10"), "UTC", {
        sessions: [openSession("stale", "2026-11-10T09:00:00.000Z", 25)],
        segments: [openSegment("stale", "2026-11-10T09:00:00.000Z")],
      });

      await rolloverIfNeeded(USER_ID, NOW, h.client);

      const plannedEnd = at("2026-11-10T09:25:00.000Z");
      expect(sessionById(h, "stale").endedAt).toEqual(plannedEnd);
      expect(segmentById(h, "stale-open").endedAt).toEqual(plannedEnd);
      // The segment's start is not rewritten: only the two `endedAt`s move.
      expect(segmentById(h, "stale-open").startedAt).toEqual(
        at("2026-11-10T09:00:00.000Z"),
      );
    });

    it("issues exactly the four close statements, in endSession's order", async () => {
      const { rolloverIfNeeded } = await loadRollover();
      const h = harness(day("2026-11-10"), "UTC", {
        sessions: [openSession("stale", "2026-11-10T09:00:00.000Z", 25)],
        segments: [openSegment("stale", "2026-11-10T09:00:00.000Z")],
      });

      await rolloverIfNeeded(USER_ID, NOW, h.client);

      const closeAt = at("2026-11-10T09:25:00.000Z");
      const openOfStale = {
        where: {
          sessionId: "stale",
          endedAt: null,
          session: { userId: USER_ID },
        },
        select: { startedAt: true },
      };
      // Whole-statement equality, statement by statement: the stamp comes
      // before the segment write and is gated on `endedAt: null`; the segment
      // close is gated too and bounded by the closing instant; the last read
      // is the probe that nothing is still open.
      expect(
        h.sessionStatements.map(({ name, args }) => ({ name, args })),
      ).toEqual([
        {
          name: "findSessions",
          args: {
            where: {
              userId: USER_ID,
              endedAt: null,
              startedAt: { lt: DAY_START },
            },
            select: { id: true, plannedMin: true, startedAt: true },
          },
        },
        { name: "findSegments", args: openOfStale },
        {
          name: "stampSession",
          args: {
            where: { id: "stale", userId: USER_ID, endedAt: null },
            data: { endedAt: closeAt },
          },
        },
        {
          name: "closeSegments",
          args: {
            where: {
              sessionId: "stale",
              endedAt: null,
              startedAt: { lte: closeAt },
              session: { userId: USER_ID },
            },
            data: { endedAt: closeAt },
          },
        },
        { name: "findSegments", args: openOfStale },
      ]);
    });

    it("writes no outcome, no note and no task status", async () => {
      const { rolloverIfNeeded } = await loadRollover();
      const h = harness(day("2026-11-10"), "UTC", {
        sessions: [openSession("stale", "2026-11-10T09:00:00.000Z", 25)],
        segments: [openSegment("stale", "2026-11-10T09:00:00.000Z")],
      });

      await rolloverIfNeeded(USER_ID, NOW, h.client);

      // The only `Task` statement is still the defer, and its `data` is the
      // counter alone: a status write would have to appear here.
      expect(h.defers).toHaveLength(1);
      expect(h.defers[0]?.args).toEqual(DEFER);
      expect(h.tasks.map((task) => task.status)).toEqual(
        taskTable().map((task) => task.status),
      );
      // And there is no statement to write an outcome with at all: the
      // transaction client the close ran on has no `sessionTask`.
      const tx = h.sessionStatements[0]?.tx;
      expect(tx).toBeDefined();
      expect(Object.keys(tx ?? {}).sort()).toEqual([
        "session",
        "sessionSegment",
        "task",
        "user",
      ]);
      // Neither session write touched anything but `endedAt`.
      for (const statement of h.sessionStatements) {
        if (
          statement.name === "stampSession" ||
          statement.name === "closeSegments"
        ) {
          expect(Object.keys(statement.args.data)).toEqual(["endedAt"]);
        }
      }
    });

    it("leaves the session's closed segments exactly as they were", async () => {
      const { rolloverIfNeeded } = await loadRollover();
      const worked = closedSegment(
        "stale",
        "2026-11-10T09:00:00.000Z",
        "2026-11-10T09:10:00.000Z",
      );
      const h = harness(day("2026-11-10"), "UTC", {
        sessions: [openSession("stale", "2026-11-10T09:00:00.000Z", 25)],
        segments: [
          { ...worked },
          openSegment("stale", "2026-11-10T09:10:00.000Z"),
        ],
      });

      await rolloverIfNeeded(USER_ID, NOW, h.client);

      // No even split and no rewrite: the measured segment keeps both ends.
      expect(h.segments).toHaveLength(2);
      expect(segmentById(h, worked.id)).toEqual(worked);
      expect(segmentById(h, "stale-open").endedAt).toEqual(
        at("2026-11-10T09:25:00.000Z"),
      );
    });

    it("closes at the day's start when the planned end fell after midnight", async () => {
      const { rolloverIfNeeded } = await loadRollover();
      // 23:30 yesterday, 60 minutes planned: the planned end is 00:30 today,
      // already behind `NOW` (14:00), so the session is stale — but it is
      // closed at midnight, not credited with half an hour of today.
      const h = harness(day("2026-11-10"), "UTC", {
        sessions: [openSession("late", "2026-11-10T23:30:00.000Z", 60)],
        segments: [openSegment("late", "2026-11-10T23:30:00.000Z")],
      });

      await rolloverIfNeeded(USER_ID, NOW, h.client);

      expect(sessionById(h, "late").endedAt).toEqual(DAY_START);
      expect(segmentById(h, "late-open").endedAt).toEqual(DAY_START);
    });

    it("closes a segment opened after the planned end at its own start", async () => {
      const { rolloverIfNeeded } = await loadRollover();
      // Planned to 09:25, but the user switched tasks at 10:00 during an
      // overrun. Closing at the planned end would end that segment 35 minutes
      // before it began.
      const h = harness(day("2026-11-10"), "UTC", {
        sessions: [openSession("overrun", "2026-11-10T09:00:00.000Z", 25)],
        segments: [
          closedSegment(
            "overrun",
            "2026-11-10T09:00:00.000Z",
            "2026-11-10T10:00:00.000Z",
          ),
          openSegment("overrun", "2026-11-10T10:00:00.000Z"),
        ],
      });

      await rolloverIfNeeded(USER_ID, NOW, h.client);

      const switchedAt = at("2026-11-10T10:00:00.000Z");
      const closed = segmentById(h, "overrun-open");
      expect(closed.endedAt).toEqual(switchedAt);
      // Zero length, never negative.
      expect(closed.endedAt?.getTime()).toBe(closed.startedAt.getTime());
      // The session ends with its last segment, not before it.
      expect(sessionById(h, "overrun").endedAt).toEqual(switchedAt);
    });

    it("floors at the latest start when two segments are open", async () => {
      const { rolloverIfNeeded } = await loadRollover();
      // One open segment is the invariant, not a guarantee. Whatever is open,
      // none of it may come out negative and none of it may stay open.
      const h = harness(day("2026-11-10"), "UTC", {
        sessions: [openSession("double", "2026-11-10T09:00:00.000Z", 25)],
        segments: [
          openSegment("double", "2026-11-10T09:00:00.000Z", "double-first"),
          openSegment("double", "2026-11-10T10:00:00.000Z", "double-second"),
        ],
      });

      await rolloverIfNeeded(USER_ID, NOW, h.client);

      const closeAt = at("2026-11-10T10:00:00.000Z");
      expect(segmentById(h, "double-first").endedAt).toEqual(closeAt);
      expect(segmentById(h, "double-second").endedAt).toEqual(closeAt);
      expect(sessionById(h, "double").endedAt).toEqual(closeAt);
    });

    it("closes a session that has no open segment at the planned end", async () => {
      const { rolloverIfNeeded } = await loadRollover();
      const h = harness(day("2026-11-10"), "UTC", {
        sessions: [openSession("bare", "2026-11-10T09:00:00.000Z", 25)],
      });

      await rolloverIfNeeded(USER_ID, NOW, h.client);

      expect(sessionById(h, "bare").endedAt).toEqual(
        at("2026-11-10T09:25:00.000Z"),
      );
    });

    it("leaves a session alone while its planned end is still ahead", async () => {
      const { rolloverIfNeeded } = await loadRollover();
      // 23:45 yesterday, 50 minutes planned, and the first request of the new
      // day arrives at 00:10: a focus session legitimately running across
      // midnight. It is read as a candidate and then not touched.
      const h = harness(day("2026-11-10"), "UTC", {
        sessions: [openSession("running", "2026-11-10T23:45:00.000Z", 50)],
        segments: [openSegment("running", "2026-11-10T23:45:00.000Z")],
      });

      await rolloverIfNeeded(USER_ID, at("2026-11-11T00:10:00.000Z"), h.client);

      expect(sessionById(h, "running").endedAt).toBeNull();
      expect(segmentById(h, "running-open").endedAt).toBeNull();
      expect(names(h)).toEqual(["findSessions"]);
      // The day is claimed and the tasks deferred all the same.
      expect(h.user.lastRolloverOn).toEqual(TODAY);
      expect(h.defers).toHaveLength(1);
    });

    it("leaves an overrun session alone inside the four-hour grace", async () => {
      const { rolloverIfNeeded } = await loadRollover();
      // 23:30 yesterday, 25 minutes planned: the planned end was 23:55, and
      // the first request of the new day arrives at 00:05 with the user still
      // working. Closing it here would refuse the End request they are about
      // to make and lose the outcomes it carries.
      const h = harness(day("2026-11-10"), "UTC", {
        sessions: [openSession("overrun", "2026-11-10T23:30:00.000Z", 25)],
        segments: [openSegment("overrun", "2026-11-10T23:30:00.000Z")],
      });

      await rolloverIfNeeded(USER_ID, at("2026-11-11T00:05:00.000Z"), h.client);

      expect(sessionById(h, "overrun").endedAt).toBeNull();
      expect(segmentById(h, "overrun-open").endedAt).toBeNull();
      // Read as a candidate, and nothing after that.
      expect(names(h)).toEqual(["findSessions"]);
      expect(h.user.lastRolloverOn).toEqual(TODAY);
      expect(h.defers).toHaveLength(1);
    });

    it("closes that overrun session at its planned end once the grace is spent", async () => {
      const { rolloverIfNeeded } = await loadRollover();
      const h = harness(day("2026-11-10"), "UTC", {
        sessions: [openSession("overrun", "2026-11-10T23:30:00.000Z", 25)],
        segments: [openSegment("overrun", "2026-11-10T23:30:00.000Z")],
      });

      await rolloverIfNeeded(USER_ID, at("2026-11-11T04:00:00.000Z"), h.client);

      // 23:55, not 03:55 and not 04:00: the grace decides whether to close,
      // never when the session is said to have ended.
      const plannedEnd = at("2026-11-10T23:55:00.000Z");
      expect(sessionById(h, "overrun").endedAt).toEqual(plannedEnd);
      expect(segmentById(h, "overrun-open").endedAt).toEqual(plannedEnd);
    });

    it("draws the grace's edge at exactly four hours past the planned end", async () => {
      const { rolloverIfNeeded } = await loadRollover();
      const stored = (): StoredSessions => ({
        sessions: [openSession("overrun", "2026-11-10T23:30:00.000Z", 25)],
        segments: [openSegment("overrun", "2026-11-10T23:30:00.000Z")],
      });
      const inside = harness(day("2026-11-10"), "UTC", stored());
      const edge = harness(day("2026-11-10"), "UTC", stored());

      // 03:54:59.999 is still inside; 03:55 itself is not — `>` strictly.
      await rolloverIfNeeded(
        USER_ID,
        at("2026-11-11T03:54:59.999Z"),
        inside.client,
      );
      await rolloverIfNeeded(
        USER_ID,
        at("2026-11-11T03:55:00.000Z"),
        edge.client,
      );

      expect(sessionById(inside, "overrun").endedAt).toBeNull();
      expect(sessionById(edge, "overrun").endedAt).toEqual(
        at("2026-11-10T23:55:00.000Z"),
      );
    });

    it("closes a session abandoned yesterday afternoon on a morning request", async () => {
      const { rolloverIfNeeded } = await loadRollover();
      // 15:00 yesterday, 50 minutes planned, walked away from. The grace ran
      // out at 19:50 the same evening, long before this 08:00 request.
      const h = harness(day("2026-11-10"), "UTC", {
        sessions: [openSession("afternoon", "2026-11-10T15:00:00.000Z", 50)],
        segments: [openSegment("afternoon", "2026-11-10T15:00:00.000Z")],
      });

      await rolloverIfNeeded(USER_ID, at("2026-11-11T08:00:00.000Z"), h.client);

      const plannedEnd = at("2026-11-10T15:50:00.000Z");
      expect(sessionById(h, "afternoon").endedAt).toEqual(plannedEnd);
      expect(segmentById(h, "afternoon-open").endedAt).toEqual(plannedEnd);
    });

    it("closes a session it once exempted at a later day's rollover", async () => {
      const { rolloverIfNeeded } = await loadRollover();
      const h = harness(day("2026-11-10"), "UTC", {
        sessions: [openSession("running", "2026-11-10T23:45:00.000Z", 50)],
        segments: [openSegment("running", "2026-11-10T23:45:00.000Z")],
      });

      await rolloverIfNeeded(USER_ID, at("2026-11-11T00:10:00.000Z"), h.client);
      // Abandoned after all. The next day's first request closes it at its
      // planned end — 00:35 on the 11th, which is before the 12th began.
      await rolloverIfNeeded(USER_ID, at("2026-11-12T09:00:00.000Z"), h.client);

      const plannedEnd = at("2026-11-11T00:35:00.000Z");
      expect(sessionById(h, "running").endedAt).toEqual(plannedEnd);
      expect(segmentById(h, "running-open").endedAt).toEqual(plannedEnd);
    });

    it("leaves a session started today alone", async () => {
      const { rolloverIfNeeded } = await loadRollover();
      // Started at 09:00 today with 25 minutes planned — long overrun by
      // 14:00, but it is today's session and not this rollover's business.
      const h = harness(day("2026-11-10"), "UTC", {
        sessions: [openSession("today", "2026-11-11T09:00:00.000Z", 25)],
        segments: [openSegment("today", "2026-11-11T09:00:00.000Z")],
      });

      await rolloverIfNeeded(USER_ID, NOW, h.client);

      expect(sessionById(h, "today").endedAt).toBeNull();
      expect(segmentById(h, "today-open").endedAt).toBeNull();
      // Not even a candidate: the read's own `startedAt` bound excluded it.
      expect(names(h)).toEqual(["findSessions"]);
    });

    it("leaves a session started exactly at the day's start alone", async () => {
      const { rolloverIfNeeded } = await loadRollover();
      // `lt`, not `lte`: midnight belongs to the day that is beginning.
      const h = harness(day("2026-11-10"), "UTC", {
        sessions: [openSession("midnight", "2026-11-11T00:00:00.000Z", 25)],
        segments: [openSegment("midnight", "2026-11-11T00:00:00.000Z")],
      });

      await rolloverIfNeeded(USER_ID, NOW, h.client);

      expect(sessionById(h, "midnight").endedAt).toBeNull();
    });

    it("closes every stale session, should there be more than one", async () => {
      const { rolloverIfNeeded } = await loadRollover();
      const h = harness(day("2026-11-08"), "UTC", {
        sessions: [
          openSession("older", "2026-11-09T09:00:00.000Z", 25),
          openSession("newer", "2026-11-10T16:00:00.000Z", 50),
        ],
        segments: [
          openSegment("older", "2026-11-09T09:00:00.000Z"),
          openSegment("newer", "2026-11-10T16:00:00.000Z"),
        ],
      });

      await rolloverIfNeeded(USER_ID, NOW, h.client);

      expect(sessionById(h, "older").endedAt).toEqual(
        at("2026-11-09T09:25:00.000Z"),
      );
      expect(sessionById(h, "newer").endedAt).toEqual(
        at("2026-11-10T16:50:00.000Z"),
      );
      expect(h.segments.every((segment) => segment.endedAt !== null)).toBe(
        true,
      );
    });

    it("runs no session statement at all when the claim is lost", async () => {
      const { rolloverIfNeeded } = await loadRollover();
      // The winner already wrote today's date; this request matched nothing.
      const h = harness(TODAY, "UTC", {
        sessions: [openSession("stale", "2026-11-10T09:00:00.000Z", 25)],
        segments: [openSegment("stale", "2026-11-10T09:00:00.000Z")],
      });

      await rolloverIfNeeded(USER_ID, NOW, h.client);

      expect(h.sessionStatements).toHaveLength(0);
      expect(h.defers).toHaveLength(0);
      // Still open: it is the winner's to close, inside the winner's claim.
      expect(sessionById(h, "stale").endedAt).toBeNull();
      expect(segmentById(h, "stale-open").endedAt).toBeNull();
    });

    it("still increments deferCount exactly once alongside the close", async () => {
      const { rolloverIfNeeded } = await loadRollover();
      const h = harness(day("2026-11-10"), "UTC", {
        sessions: [openSession("stale", "2026-11-10T09:00:00.000Z", 25)],
        segments: [openSegment("stale", "2026-11-10T09:00:00.000Z")],
      });

      await rolloverIfNeeded(USER_ID, NOW, h.client);

      expect(h.order).toEqual(["claim", "defer"]);
      expect(h.defers).toHaveLength(1);
      expect(h.defers[0]?.args).toEqual(DEFER);
      expect(taskById(h.tasks, "task-todo").deferCount).toBe(1);
      expect(taskById(h.tasks, "task-in-progress").deferCount).toBe(4);
      // One transaction, and the close ran on the claim's own client: on the
      // outer one it would commit even when the claim rolled back.
      expect(h.transactions()).toBe(1);
      expect(h.sessionStatements.length).toBeGreaterThan(0);
      for (const statement of h.sessionStatements) {
        expect(statement.tx).toBe(h.claims[0]?.tx);
      }
    });

    it("skips the segments of a session the user ended first", async () => {
      const { rolloverIfNeeded } = await loadRollover();
      const h = harness(day("2026-11-10"), "UTC", {
        sessions: [openSession("stale", "2026-11-10T09:00:00.000Z", 25)],
        segments: [openSegment("stale", "2026-11-10T09:00:00.000Z")],
      });
      // The user's own end commits between the candidate read and the stamp:
      // by the time the stamp runs the session is no longer open.
      const endedByUser = at("2026-11-11T13:59:59.000Z");
      const client: RolloverClient = {
        $transaction: (run) =>
          h.client.$transaction((tx) =>
            run({
              ...tx,
              session: {
                findMany: tx.session.findMany,
                updateMany: (args) => {
                  sessionById(h, "stale").endedAt = endedByUser;
                  segmentById(h, "stale-open").endedAt = endedByUser;

                  return tx.session.updateMany(args);
                },
              },
            }),
          ),
      };

      await expect(rolloverIfNeeded(USER_ID, NOW, client)).resolves.toBe(true);

      // The gated stamp matched nothing, so nothing after it ran: the user's
      // end stands, and the rollover itself still went through.
      expect(names(h)).toEqual([
        "findSessions",
        "findSegments",
        "stampSession",
      ]);
      expect(sessionById(h, "stale").endedAt).toEqual(endedByUser);
      expect(segmentById(h, "stale-open").endedAt).toEqual(endedByUser);
      expect(h.user.lastRolloverOn).toEqual(TODAY);
    });

    it("rejects, taking the claim with it, when a segment survives the close", async () => {
      const { rolloverIfNeeded } = await loadRollover();
      const h = harness(day("2026-11-10"), "UTC", {
        sessions: [openSession("stale", "2026-11-10T09:00:00.000Z", 25)],
        segments: [openSegment("stale", "2026-11-10T09:00:00.000Z")],
      });
      // A switch commits after the first segment read: a new segment, opened
      // after the instant the close was computed for.
      const client: RolloverClient = {
        $transaction: (run) =>
          h.client.$transaction((tx) =>
            run({
              ...tx,
              session: {
                findMany: tx.session.findMany,
                updateMany: (args) => {
                  h.segments.push(
                    openSegment(
                      "stale",
                      "2026-11-11T13:59:59.000Z",
                      "stale-switched",
                    ),
                  );

                  return tx.session.updateMany(args);
                },
              },
            }),
          ),
      };

      // The rejection is what rolls the real transaction back — claim, defer
      // and stamp together — so an ended session with a running clock is
      // never committed, and the next request retries the whole rollover.
      await expect(rolloverIfNeeded(USER_ID, NOW, client)).rejects.toThrow(
        "stale-session close left a segment open",
      );
      // The late segment was not force-closed at an instant before it began.
      expect(segmentById(h, "stale-switched").endedAt).toBeNull();
    });

    it("rejects when a close statement throws, and names nobody", async () => {
      const { rolloverIfNeeded } = await loadRollover();
      const h = harness(day("2026-11-10"), "UTC", {
        sessions: [openSession("stale", "2026-11-10T09:00:00.000Z", 25)],
        segments: [openSegment("stale", "2026-11-10T09:00:00.000Z")],
      });
      const failure = new Error("connection reset");
      const client: RolloverClient = {
        $transaction: (run) =>
          h.client.$transaction((tx) =>
            run({
              ...tx,
              sessionSegment: {
                findMany: tx.sessionSegment.findMany,
                updateMany: () => Promise.reject(failure),
              },
            }),
          ),
      };

      // Propagated untouched: `$transaction` rejecting is the rollback, and
      // `middleware/rollover.ts` is what keeps it from failing the request.
      await expect(rolloverIfNeeded(USER_ID, NOW, client)).rejects.toBe(
        failure,
      );
    });

    it("scopes every session and segment statement to the user", async () => {
      const { rolloverIfNeeded } = await loadRollover();
      const h = harness(day("2026-11-10"), "UTC", {
        sessions: [
          openSession("stale", "2026-11-10T09:00:00.000Z", 25),
          // Another user's session, just as stale, and never to be touched.
          openSession("foreign", "2026-11-10T09:00:00.000Z", 25, OTHER_USER_ID),
        ],
        segments: [
          openSegment("stale", "2026-11-10T09:00:00.000Z"),
          openSegment("foreign", "2026-11-10T09:00:00.000Z"),
        ],
      });

      await rolloverIfNeeded(USER_ID, NOW, h.client);

      expect(h.sessionStatements.length).toBeGreaterThan(0);
      for (const statement of h.sessionStatements) {
        // `Session` carries `userId` itself; a segment reaches it through its
        // session, which is the only route it has.
        const scope =
          statement.name === "findSessions" || statement.name === "stampSession"
            ? statement.args.where.userId
            : statement.args.where.session.userId;
        expect(scope, statement.name).toBe(USER_ID);
      }
      expect(JSON.stringify(h.sessionStatements)).not.toContain(OTHER_USER_ID);
      expect(sessionById(h, "foreign").endedAt).toBeNull();
      expect(segmentById(h, "foreign-open").endedAt).toBeNull();
      expect(sessionById(h, "stale").endedAt).not.toBeNull();
    });

    it("measures the day's start as local midnight, not the date's UTC label", async () => {
      const { rolloverIfNeeded } = await loadRollover();
      // 20:00 on the 10th in Chicago is 02:00Z on the 11th — *after* the UTC
      // midnight that labels the 11th, and four hours before the instant the
      // 11th actually begins there (06:00Z). Planned for five hours, so the
      // planned end (07:00Z) is past the day's start, and its grace (11:00Z)
      // is behind `NOW` (14:00Z).
      const h = harness(day("2026-11-10"), "America/Chicago", {
        sessions: [openSession("evening", "2026-11-11T02:00:00.000Z", 300)],
        segments: [openSegment("evening", "2026-11-11T02:00:00.000Z")],
      });

      await rolloverIfNeeded(USER_ID, NOW, h.client);

      const localMidnight = at("2026-11-11T06:00:00.000Z");
      // The claim still writes the label...
      expect(h.claims[0]?.args.data.lastRolloverOn).toEqual(day("2026-11-11"));
      // ...while the candidate bound and the close use the instant. With the
      // label as the bound this session would not be a candidate at all, and
      // closed at the label it would end two hours before it started.
      const find = h.sessionStatements[0];
      expect(
        find?.name === "findSessions" && find.args.where.startedAt,
      ).toEqual({ lt: localMidnight });
      expect(sessionById(h, "evening").endedAt).toEqual(localMidnight);
      expect(segmentById(h, "evening-open").endedAt).toEqual(localMidnight);
    });

    it("measures a spring-forward day's start in the zone's own offset", async () => {
      const { rolloverIfNeeded } = await loadRollover();
      // Midnight on 2026-03-09 in Chicago is 05:00Z — CDT, the day after the
      // clocks moved — not the 06:00Z a fixed winter offset would give.
      const h = harness(day("2026-03-08"), "America/Chicago", {
        sessions: [openSession("spring", "2026-03-09T04:30:00.000Z", 120)],
        segments: [openSegment("spring", "2026-03-09T04:30:00.000Z")],
      });

      await rolloverIfNeeded(USER_ID, at("2026-03-09T15:00:00.000Z"), h.client);

      expect(sessionById(h, "spring").endedAt).toEqual(
        at("2026-03-09T05:00:00.000Z"),
      );
    });

    it("measures the day's start in UTC for an unusable zone, with one log line", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const { rolloverIfNeeded } = await loadRollover();
      const h = harness(day("2026-11-10"), "Mars/Olympus_Mons", {
        sessions: [openSession("late", "2026-11-10T23:30:00.000Z", 60)],
        segments: [openSegment("late", "2026-11-10T23:30:00.000Z")],
      });

      await rolloverIfNeeded(USER_ID, NOW, h.client);

      // The same fallback the claim's own day took, so the two agree — and no
      // second line about a condition the first already reported.
      expect(sessionById(h, "late").endedAt).toEqual(DAY_START);
      expect(errorSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe("what the caller is told", () => {
    it("resolves true for the request that won the claim", async () => {
      const { rolloverIfNeeded } = await loadRollover();
      const h = harness(day("2026-11-10"));

      await expect(rolloverIfNeeded(USER_ID, NOW, h.client)).resolves.toBe(
        true,
      );
    });

    it("resolves false when the day was already claimed", async () => {
      const { rolloverIfNeeded } = await loadRollover();
      const h = harness(TODAY);

      await expect(rolloverIfNeeded(USER_ID, NOW, h.client)).resolves.toBe(
        false,
      );
    });
  });

  // F12: the claim matches whenever `lastRolloverOn` is behind the local day,
  // so a zone change that moved the local day forward re-opened a day already
  // counted. Driven through the real settings writers over the harness's own
  // user row, so the rule is tested where it is applied.
  describe("a timezone change", () => {
    type SettingsModule = typeof import("./settings.js");
    type SettingsClient = NonNullable<
      Parameters<SettingsModule["updateSettings"]>[2]
    >;
    type Source = "DETECTED" | "EXPLICIT";

    interface ReanchorWhere {
      id: string;
      lastRolloverOn: { lt: Date };
    }

    interface ZoneWhere {
      id: string;
      timezone: { not: string };
      timezoneSource?: Source;
    }

    /**
     * A settings client over the harness's user row, so a zone written here
     * is the zone the next `rolloverIfNeeded` reads, and a re-anchor moves the
     * very date its claim compares against. Each `where` is evaluated against
     * the row, as the harness does for the claim.
     */
    function settingsOver(h: Harness, source: Source = "EXPLICIT") {
      const state = { source };
      const reanchors: { where: ReanchorWhere; tx: unknown }[] = [];
      const zoneWrites: { where: ZoneWhere; tx: unknown }[] = [];
      let transactions = 0;

      const settingsRow = () => ({
        timezone: h.user.timezone,
        timezoneSource: state.source,
      });

      const client: SettingsClient = {
        user: {
          findUnique: () => Promise.resolve(settingsRow()),
          update: () => Promise.reject(new Error("write outside transaction")),
        },
        $transaction: (run) => {
          transactions += 1;

          const tx: Parameters<typeof run>[0] = {
            user: {
              update: ({ data }) => {
                if ("timezone" in data) {
                  h.user.timezone = data.timezone;
                }
                state.source = data.timezoneSource;

                return Promise.resolve(settingsRow());
              },
              updateMany: (args: {
                where: ReanchorWhere | ZoneWhere;
                data: { lastRolloverOn?: Date; timezone?: string };
              }) => {
                if (args.where.id !== h.user.id) {
                  return Promise.resolve({ count: 0 });
                }

                if ("lastRolloverOn" in args.where) {
                  reanchors.push({ where: args.where, tx });
                  const stored = h.user.lastRolloverOn;
                  if (
                    stored === null ||
                    stored.getTime() >= args.where.lastRolloverOn.lt.getTime()
                  ) {
                    return Promise.resolve({ count: 0 });
                  }
                  h.user.lastRolloverOn = args.data.lastRolloverOn ?? stored;

                  return Promise.resolve({ count: 1 });
                }

                zoneWrites.push({ where: args.where, tx });
                if (
                  h.user.timezone === args.where.timezone.not ||
                  (args.where.timezoneSource !== undefined &&
                    args.where.timezoneSource !== state.source)
                ) {
                  return Promise.resolve({ count: 0 });
                }
                h.user.timezone = args.data.timezone ?? h.user.timezone;

                return Promise.resolve({ count: 1 });
              },
            },
          };

          return run(tx);
        },
      };

      return {
        client,
        reanchors,
        zoneWrites,
        transactions: () => transactions,
      };
    }

    async function load() {
      const rollover = await loadRollover();
      const settings = await import("./settings.js");

      return { ...rollover, ...settings };
    }

    /** 23:00 on the 11th in Chicago; already 14:00 on the 12th in Tokyo. */
    const LATE_EVENING = new Date("2026-11-12T05:00:00.000Z");
    const A_MINUTE_LATER = new Date("2026-11-12T05:01:00.000Z");
    /** 01:00 on the 13th in Tokyo — the following real day there. */
    const NEXT_TOKYO_DAY = new Date("2026-11-12T16:00:00.000Z");

    const deferCount = (h: Harness): number =>
      taskById(h.tasks, "task-todo").deferCount;

    it("does not increment again when the zone moves east after today's rollover", async () => {
      const { rolloverIfNeeded, updateSettings } = await load();
      const h = harness(day("2026-11-10"), "America/Chicago", {
        // Open, and far enough past its planned end to be closed by any
        // rollover that ran: a re-run of the close would end it.
        sessions: [
          {
            id: "evening",
            userId: USER_ID,
            plannedMin: 30,
            startedAt: new Date("2026-11-12T00:15:00.000Z"),
            endedAt: null,
          },
        ],
        segments: [
          {
            id: "evening-open",
            sessionId: "evening",
            startedAt: new Date("2026-11-12T00:15:00.000Z"),
            endedAt: null,
          },
        ],
      });
      const s = settingsOver(h);

      await rolloverIfNeeded(USER_ID, LATE_EVENING, h.client);
      expect(h.user.lastRolloverOn).toEqual(day("2026-11-11"));
      expect(deferCount(h)).toBe(1);
      const closeStatements = h.sessionStatements.length;

      await updateSettings(
        USER_ID,
        { timezone: "Asia/Tokyo" },
        s.client,
        LATE_EVENING,
      );

      // The new zone's day counts as rolled, in the write's own transaction.
      expect(h.user.lastRolloverOn).toEqual(day("2026-11-12"));
      expect(s.transactions()).toBe(1);
      expect(s.reanchors).toHaveLength(1);
      expect(s.reanchors[0]?.tx).toBe(s.zoneWrites[0]?.tx);
      expect(s.reanchors[0]?.where.id).toBe(USER_ID);

      await expect(
        rolloverIfNeeded(USER_ID, A_MINUTE_LATER, h.client),
      ).resolves.toBe(false);

      expect(deferCount(h)).toBe(1);
      expect(h.defers).toHaveLength(1);
      // No stale-session close re-run either: the session opened this evening
      // is still running.
      expect(h.sessionStatements).toHaveLength(closeStatements);
      expect(h.sessions[0]?.endedAt).toBeNull();
    });

    it("rolls the following real day exactly once", async () => {
      const { rolloverIfNeeded, updateSettings } = await load();
      const h = harness(day("2026-11-10"), "America/Chicago");
      const s = settingsOver(h);

      await rolloverIfNeeded(USER_ID, LATE_EVENING, h.client);
      await updateSettings(
        USER_ID,
        { timezone: "Asia/Tokyo" },
        s.client,
        LATE_EVENING,
      );
      await rolloverIfNeeded(USER_ID, A_MINUTE_LATER, h.client);

      await expect(
        rolloverIfNeeded(USER_ID, NEXT_TOKYO_DAY, h.client),
      ).resolves.toBe(true);
      await expect(
        rolloverIfNeeded(USER_ID, NEXT_TOKYO_DAY, h.client),
      ).resolves.toBe(false);

      expect(h.user.lastRolloverOn).toEqual(day("2026-11-13"));
      expect(deferCount(h)).toBe(2);
    });

    it("re-anchors on a detected zone that moved, the same way", async () => {
      const { rolloverIfNeeded, applyDetectedTimezone } = await load();
      const h = harness(day("2026-11-10"), "America/Chicago");
      const s = settingsOver(h, "DETECTED");

      await rolloverIfNeeded(USER_ID, LATE_EVENING, h.client);
      await applyDetectedTimezone(
        USER_ID,
        { timezone: "Asia/Tokyo" },
        s.client,
        LATE_EVENING,
      );

      expect(h.user.timezone).toBe("Asia/Tokyo");
      expect(h.user.lastRolloverOn).toEqual(day("2026-11-12"));
      expect(s.reanchors[0]?.tx).toBe(s.zoneWrites[0]?.tx);

      await rolloverIfNeeded(USER_ID, A_MINUTE_LATER, h.client);
      expect(deferCount(h)).toBe(1);
    });

    it("leaves the date alone when detection is refused by an explicit choice", async () => {
      const { applyDetectedTimezone } = await load();
      const h = harness(day("2026-11-11"), "America/Chicago");
      const s = settingsOver(h, "EXPLICIT");

      await applyDetectedTimezone(
        USER_ID,
        { timezone: "Asia/Tokyo" },
        s.client,
        LATE_EVENING,
      );

      // The zone was not written, so there is no new zone to anchor to.
      expect(h.user.timezone).toBe("America/Chicago");
      expect(s.reanchors).toHaveLength(0);
      expect(h.user.lastRolloverOn).toEqual(day("2026-11-11"));
    });

    it("never moves the date backwards on a move west", async () => {
      const { rolloverIfNeeded, updateSettings } = await load();
      const h = harness(day("2026-11-11"), "Asia/Tokyo");
      const s = settingsOver(h);

      await rolloverIfNeeded(USER_ID, LATE_EVENING, h.client);
      expect(h.user.lastRolloverOn).toEqual(day("2026-11-12"));

      // Chicago is still on the 11th at this instant.
      await updateSettings(
        USER_ID,
        { timezone: "America/Chicago" },
        s.client,
        LATE_EVENING,
      );

      expect(h.user.timezone).toBe("America/Chicago");
      expect(s.reanchors[0]?.where.lastRolloverOn.lt).toEqual(
        day("2026-11-11"),
      );
      expect(h.user.lastRolloverOn).toEqual(day("2026-11-12"));
    });

    it.each(["updateSettings", "applyDetectedTimezone"] as const)(
      "does not touch the date when %s writes the zone already stored",
      async (writer) => {
        const settings = await load();
        // Behind today on purpose: a re-anchor here would swallow a rollover
        // that has not happened yet.
        const h = harness(day("2026-11-09"), "America/Chicago");
        const s = settingsOver(h, "DETECTED");

        await settings[writer](
          USER_ID,
          { timezone: "America/Chicago" },
          s.client,
          LATE_EVENING,
        );

        expect(s.reanchors).toHaveLength(0);
        expect(h.user.lastRolloverOn).toEqual(day("2026-11-09"));
      },
    );

    it("leaves a user who has never rolled to their first rollover", async () => {
      const { rolloverIfNeeded, updateSettings } = await load();
      const h = harness(null, "America/Chicago");
      const s = settingsOver(h);

      await updateSettings(
        USER_ID,
        { timezone: "Asia/Tokyo" },
        s.client,
        LATE_EVENING,
      );

      expect(h.user.lastRolloverOn).toBeNull();
      await expect(
        rolloverIfNeeded(USER_ID, A_MINUTE_LATER, h.client),
      ).resolves.toBe(true);
      expect(deferCount(h)).toBe(1);
    });
  });
});
