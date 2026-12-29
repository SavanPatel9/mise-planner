// End-of-day summary — the module that reads a day's plan, its segments and its
// outcomes together and answers "how did that day actually go?". No number is
// stored: every one here is derived at read time from rows
// `services/planner.ts` and `services/sessions.ts` own, which is also why
// re-reading a past day can return different numbers than it did yesterday (see
// `counts.deferred` in `DaySummaryDto`).
//
// The one thing this module does store is the day's narrative — the written
// account `generateDayNarrative` asks `services/dayNarrative.ts` for and keeps
// in `DaySummary`, one row per user per day, replaced when asked for again.
//
// Every statement carries the user. The plan and the narrative are addressed by
// their `[userId, date]` composites; `SessionSegment` and `SessionTask` have no
// `userId` column and reach the user through `session: { userId }`, exactly as
// in `services/sessions.ts`; the deferred count is keyed by `userId` and the
// zone read by `id`.
//
// The reads are one round, never a loop: each select joins the task title it
// needs rather than fetching it per row, and all of the arithmetic happens
// afterwards in `aggregateDaySummary` — a pure function with no clock and no
// client, so the day's awkward cases (a segment across midnight, a session
// still running, a task picked up by two of the day's sessions) are testable
// without a database.
import { prisma } from "@mise/db";
import type {
  DayNarrativeResponse,
  DaySummaryDto,
  DaySummaryTaskDto,
  TaskOutcome,
} from "@mise/shared";
import type { TaskStatus } from "@mise/shared";

import { AppError } from "../errors.js";
import { VALIDATION_FAILED } from "../middleware/validate.js";
import { writeDayNarrative, type NarratableDay } from "./dayNarrative.js";
import {
  localDay,
  localDayStart,
  resolvableZoneOrDefault,
} from "../timezone.js";

const MINUTE_MS = 60_000;

/**
 * The outcome that completes a task — the only one `counts.completed` counts,
 * and the only one that moves a `Task` to `DONE` anywhere in this app (see
 * `endSession`). Checked against the shared union rather than the generated
 * Prisma enum, as in `services/settings.ts`.
 */
const DONE = "DONE" satisfies TaskOutcome;

/**
 * The statuses `counts.deferred` counts in — the open ones, the same pair
 * `OPEN_STATUSES` in `services/planner.ts` and `UNFINISHED_STATUSES` in
 * `services/rollover.ts` name. A deferred task that has since been finished or
 * dropped is no longer carried-over work.
 */
const OPEN_STATUSES = ["TODO", "IN_PROGRESS"] satisfies TaskStatus[];

/** The task fields every row below carries from the `Task` row: the title. */
type SummaryTaskRow = Pick<DaySummaryTaskDto, "title">;

const SUMMARY_TASK_SELECT = {
  title: true,
} satisfies Record<keyof SummaryTaskRow, true>;

type SummaryTaskSelect = typeof SUMMARY_TASK_SELECT;

/**
 * One block of the day's plan, as the plan read returns it: the task it is for,
 * its length — the two instants, not a stored duration — and the title the
 * summary row carries. The join is in the select on purpose, as in
 * `PLAN_BLOCK_SELECT` (`services/planner.ts`): a planned-but-never-worked task
 * reaches the response through this row alone, so its title has to come back
 * with it rather than from a second query.
 */
export interface SummaryBlockRow {
  taskId: string;
  scheduledStart: Date;
  scheduledEnd: Date;
  task: SummaryTaskRow;
}

const SUMMARY_BLOCK_SELECT = {
  taskId: true,
  scheduledStart: true,
  scheduledEnd: true,
  task: { select: SUMMARY_TASK_SELECT },
} satisfies Record<keyof SummaryBlockRow, true | { select: SummaryTaskSelect }>;

/**
 * One stretch of time spent on a task, as the segment read returns it.
 * `endedAt` is nullable because a session that is still running has one open
 * segment — `aggregateDaySummary` clamps it rather than treating it as
 * zero-length.
 *
 * `session` carries the two columns that say when the session was *planned* to
 * end, which is what bounds how far an open segment may be clamped forward —
 * see `pastPlannedEnd`.
 */
export interface SummarySegmentRow {
  taskId: string;
  startedAt: Date;
  endedAt: Date | null;
  task: SummaryTaskRow;
  session: SummarySegmentSessionRow;
}

/** The segment's session, for its planned end: start plus planned length. */
interface SummarySegmentSessionRow {
  startedAt: Date;
  plannedMin: number;
}

const SUMMARY_SEGMENT_SESSION_SELECT = {
  startedAt: true,
  plannedMin: true,
} satisfies Record<keyof SummarySegmentSessionRow, true>;

const SUMMARY_SEGMENT_SELECT = {
  taskId: true,
  startedAt: true,
  endedAt: true,
  task: { select: SUMMARY_TASK_SELECT },
  session: { select: SUMMARY_SEGMENT_SESSION_SELECT },
} satisfies Record<
  keyof SummarySegmentRow,
  | true
  | { select: SummaryTaskSelect }
  | { select: typeof SUMMARY_SEGMENT_SESSION_SELECT }
>;

/**
 * How one of a session's tasks finished, as the outcome read returns it.
 *
 * `session.endedAt` rides along because the question "what is this task's
 * outcome for the day?" is answered by the *latest* session that ended that
 * day, and a `SessionTask` row carries no timestamp that orders it against
 * another session's — the same reason `PRIOR_NOTE_ORDER_BY`
 * (`services/sessions.ts`) orders on the session rather than the row. It is
 * nullable only because the column is: the read filters `endedAt` into the
 * day's window, so a null cannot actually come back.
 */
export interface SummarySessionTaskRow {
  taskId: string;
  outcome: TaskOutcome | null;
  note: string | null;
  task: SummaryTaskRow;
  session: { endedAt: Date | null };
}

const SUMMARY_SESSION_TASK_SELECT = {
  taskId: true,
  outcome: true,
  note: true,
  task: { select: SUMMARY_TASK_SELECT },
  session: { select: { endedAt: true } },
} satisfies Record<
  keyof SummarySessionTaskRow,
  true | { select: SummaryTaskSelect } | { select: { endedAt: true } }
>;

type SortDirection = "asc";

/**
 * The order the day's blocks come back in: the order they were planned, the
 * same key and for the same reason as `PLAN_BLOCK_ORDER_BY`
 * (`services/planner.ts`). It decides the order of the response's planned
 * tasks, since `aggregateDaySummary` walks the blocks first.
 */
const SUMMARY_BLOCK_ORDER_BY: { sortOrder: SortDirection } = {
  sortOrder: "asc",
};

/**
 * The order the day's segments come back in — oldest first, `id` as the
 * tiebreak that makes a re-read stable, as in `SEGMENT_ORDER_BY`
 * (`services/sessions.ts`). It decides where an *unplanned* task sits in the
 * response: after every planned one, in the order its time was first spent.
 */
const SUMMARY_SEGMENT_ORDER_BY: {
  startedAt?: SortDirection;
  id?: SortDirection;
}[] = [{ startedAt: "asc" }, { id: "asc" }];

/**
 * The order the day's outcomes come back in: latest-ended session first, so a
 * task picked up twice in one day is first seen in the row that wins. The
 * aggregate does not depend on it — it compares `session.endedAt` itself — but
 * two sessions can be stamped ended at the same millisecond, and this is what
 * decides that tie the same way on every re-read. Same shape and tiebreaks as
 * `PRIOR_NOTE_ORDER_BY` (`services/sessions.ts`).
 */
const SUMMARY_SESSION_TASK_ORDER_BY: {
  session?: { endedAt: "desc" };
  createdAt?: "desc";
  sessionId?: "desc";
}[] = [
  { session: { endedAt: "desc" } },
  { createdAt: "desc" },
  { sessionId: "desc" },
];

/*
 * The per-statement argument shapes. Every one is a `type` alias and not an
 * `interface`, for the reason `services/sessions.ts` sets out at length:
 * Prisma's methods are generic over their arguments, and TypeScript recovers
 * that type argument only from an anonymous object type — declared as an
 * `interface`, the inference falls back to the model's default payload and the
 * joined task would vanish from the row type.
 */

/** The zone the day is measured in, read the way `services/rollover.ts` reads it. */
type FindTimeZoneArgs = {
  where: { id: string };
  select: { timezone: true };
};

/**
 * The day's plan, by the `[userId, date]` composite `services/planner.ts`
 * writes it under. Only the blocks are selected: the plan row's own columns say
 * nothing the summary reports.
 */
type FindSummaryPlanArgs = {
  where: { userId_date: { userId: string; date: Date } };
  select: {
    blocks: {
      select: typeof SUMMARY_BLOCK_SELECT;
      orderBy: typeof SUMMARY_BLOCK_ORDER_BY;
    };
  };
};

/**
 * Every segment of this user's that *overlaps* the day — not every segment that
 * started in it. A segment running from 23:40 into the small hours belongs to
 * both days, for the part of it that falls in each, and the clipping that
 * splits it happens in `aggregateDaySummary`. `endedAt: null` is the other half
 * of the same filter: an open segment has no end to compare, and excluding it
 * would report a running session as no time at all.
 */
type FindSummarySegmentsArgs = {
  where: {
    session: { userId: string };
    startedAt: { lt: Date };
    OR: [{ endedAt: null }, { endedAt: { gt: Date } }];
  };
  select: typeof SUMMARY_SEGMENT_SELECT;
  orderBy: typeof SUMMARY_SEGMENT_ORDER_BY;
};

/**
 * Every outcome this user recorded on the day, which means every `SessionTask`
 * of a session that *ended* inside the window: outcomes are written when a
 * session ends (`endSession`), so a session spanning midnight reports on the
 * day it finished. Half-open, `[start, end)`, so a session stamped exactly at
 * midnight belongs to the day that is beginning.
 */
type FindSummarySessionTasksArgs = {
  where: { session: { userId: string; endedAt: { gte: Date; lt: Date } } };
  select: typeof SUMMARY_SESSION_TASK_SELECT;
  orderBy: typeof SUMMARY_SESSION_TASK_ORDER_BY;
};

/**
 * The carried-over count: this user's still-open tasks that have been deferred
 * at least once. Deliberately not scoped to the day — see `counts.deferred` in
 * `DaySummaryDto` for why it is a live count rather than one frozen to the day
 * being reviewed. A `count`, not a `findMany`: nothing but the number reaches
 * the response.
 */
type CountDeferredArgs = {
  where: {
    userId: string;
    status: { in: typeof OPEN_STATUSES };
    deferCount: { gt: number };
  };
};

/**
 * The stored narrative as both statements below return it: the text and the
 * instant it was last written. `updatedAt`, not `createdAt` — a rewrite
 * replaces the text in place, and the DTO reports when the text shown was
 * written.
 */
export interface SummaryNarrativeRow {
  narrative: string;
  updatedAt: Date;
}

const SUMMARY_NARRATIVE_SELECT = {
  narrative: true,
  updatedAt: true,
} satisfies Record<keyof SummaryNarrativeRow, true>;

/** The day's narrative, by the `[userId, date]` composite it is stored under. */
type FindNarrativeArgs = {
  where: { userId_date: { userId: string; date: Date } };
  select: typeof SUMMARY_NARRATIVE_SELECT;
};

/**
 * Writes the day's narrative: created the first time, replaced after. One
 * statement, so the "asking again replaces it" rule needs no transaction and
 * two requests racing on a first write cannot both insert.
 */
type UpsertNarrativeArgs = {
  where: { userId_date: { userId: string; date: Date } };
  create: { userId: string; date: Date; narrative: string };
  update: { narrative: string };
  select: typeof SUMMARY_NARRATIVE_SELECT;
};

/**
 * The slice of the Prisma client used here, narrowed to the seven statements
 * this module issues so a test can pass a double instead of a database. The
 * shared singleton is the default argument; nothing here constructs a client.
 *
 * The zone read is one of the five rather than a `getSettings` call, following
 * `services/rollover.ts`: a service that measures a day needs the column, and
 * reading it here keeps the whole summary inside one injectable client.
 */
export interface SummaryClient {
  user: {
    findUnique: (
      args: FindTimeZoneArgs,
    ) => Promise<{ timezone: string } | null>;
  };
  dailyPlan: {
    findUnique: (
      args: FindSummaryPlanArgs,
    ) => Promise<{ blocks: SummaryBlockRow[] } | null>;
  };
  sessionSegment: {
    findMany: (args: FindSummarySegmentsArgs) => Promise<SummarySegmentRow[]>;
  };
  sessionTask: {
    findMany: (
      args: FindSummarySessionTasksArgs,
    ) => Promise<SummarySessionTaskRow[]>;
  };
  task: {
    count: (args: CountDeferredArgs) => Promise<number>;
  };
  daySummary: {
    findUnique: (
      args: FindNarrativeArgs,
    ) => Promise<SummaryNarrativeRow | null>;
    upsert: (args: UpsertNarrativeArgs) => Promise<SummaryNarrativeRow>;
  };
}

/**
 * The day a summary is about, as instants: the UTC window its local calendar
 * day occupies, plus the `YYYY-MM-DD` key that names it.
 *
 * `start`/`end` are the two local midnights, so the window is as long as the
 * day actually was — 23 or 25 hours across a DST transition, not a fixed 24.
 * It is half-open, `[start, end)`: the instant of the next midnight belongs to
 * the next day.
 */
export interface DayWindow {
  date: string;
  start: Date;
  end: Date;
}

/**
 * Everything the summary is computed from — the four reads' results, exactly as
 * they come back. `plan` is `null` for a day that was never planned; a plan row
 * with no blocks aggregates identically, since "planned" is a property of a
 * block and not of the plan.
 */
export interface DaySummaryRows {
  plan: { blocks: SummaryBlockRow[] } | null;
  segments: SummarySegmentRow[];
  sessionTasks: SummarySessionTaskRow[];
  deferredCount: number;
}

/**
 * One task's row while it is still being built: the DTO's fields, with the two
 * durations in milliseconds until the end, plus the two facts that do not reach
 * the wire — whether the day's plan had a block for this task, and when the
 * outcome now held was recorded.
 */
interface TaskTally {
  taskId: string;
  title: string;
  plannedMs: number;
  actualMs: number;
  /** Has a block in the day's plan — what `totals.unplanned` excludes. */
  planned: boolean;
  outcome: TaskOutcome | null;
  note: string | null;
  /**
   * `session.endedAt` of the row `outcome`/`note` came from, as a timestamp.
   * `null` means no outcome row has been seen yet, which is why it is not
   * folded into `outcome === null`: a row may carry a null outcome — a
   * session the rollover closed on the user's behalf records none — and it
   * is still a row. Such a row only stands until one with a recorded outcome
   * is seen, and never replaces one, however late its session ended. A row
   * whose session has no `endedAt` (impossible through the read above,
   * possible through the type) stands in as `-Infinity`, so any dated row
   * beats it.
   */
  recordedAt: number | null;
}

/** Whole minutes, rounded to the nearest, as both durations reach the wire. */
function toMinutes(ms: number): number {
  return Math.round(ms / MINUTE_MS);
}

/**
 * How much of `startedAt`..`endedAt` falls inside the day — the whole of
 * "actual minutes" in one function.
 *
 * Both ends are clipped to the window, so a segment that crosses midnight
 * contributes only its in-day part to each day and is never double-counted. An
 * open segment (`endedAt` null, the session still running) ends at `now` or at
 * the day's end, whichever comes first: on today that is the clock, and on a
 * past day left open by a session that was never ended it is the day's end,
 * rather than the zero a null would otherwise read as. (The days such a
 * segment is not counted on at all are `pastPlannedEnd`'s, decided before this
 * is called.) `Math.max(0, …)` covers
 * the cases where the two clips cross — a future day, or a clock that has
 * stepped behind rows already written.
 */
function clippedMs(
  startedAt: Date,
  endedAt: Date | null,
  window: DayWindow,
  now: Date,
): number {
  const openEnd = Math.min(now.getTime(), window.end.getTime());
  const from = Math.max(startedAt.getTime(), window.start.getTime());
  const to = Math.min(
    endedAt === null ? openEnd : endedAt.getTime(),
    window.end.getTime(),
  );

  return Math.max(0, to - from);
}

/**
 * Whether an *open* segment has nothing to say about this day: the day begins
 * at or after the instant its session was planned to end.
 *
 * Without this bound a session that was never ended is credited with every
 * later day in full — its open segment matches each day's read and `clippedMs`
 * clamps it to that day's whole window. The rollover closes such a session
 * (`closeStaleSessions`), so this is the second line and not the first: it
 * holds when the rollover failed, and for the session the rollover
 * deliberately leaves open because its planned end is still ahead.
 *
 * Only the day's *start* is compared, so any day that begins before the planned
 * end is untouched — the day the session started, and the next one when it was
 * planned across midnight — and a running session's live summary reads exactly
 * as it did. Closed segments never reach here: their own `endedAt` bounds them.
 */
function pastPlannedEnd(
  session: SummarySegmentSessionRow,
  window: DayWindow,
): boolean {
  const plannedEnd =
    session.startedAt.getTime() + session.plannedMin * MINUTE_MS;

  return window.start.getTime() >= plannedEnd;
}

/**
 * Turns the day's rows into the summary. Pure: no clock, no client, no
 * database — `now` is passed in, which is what makes an open segment's clamp
 * and a "today vs a past day" window testable at any instant.
 *
 * The tasks are accumulated into one insertion-ordered map, walked in the order
 * the response reads best: the day's blocks first, so every planned task
 * appears in plan order, then the segments and the outcomes, which append the
 * tasks that were worked or reported on without ever being scheduled. The three
 * passes are also the three ways a task gets into the summary at all — planned,
 * worked, or reported on — and a task in two of them is one row carrying both
 * halves.
 *
 * Minutes are rounded per task and the totals are sums of those rounded values,
 * not of the underlying milliseconds: the numbers in the response add up to the
 * ones beside them, which matters more here than a total that is right to the
 * millisecond about a day nobody measured in milliseconds.
 *
 * It returns the derived part of the DTO only (`NarratableDay`): the stored
 * narrative is not arithmetic, and `getDaySummary` adds it.
 */
export function aggregateDaySummary(
  rows: DaySummaryRows,
  window: DayWindow,
  now: Date,
): NarratableDay {
  const tallies = new Map<string, TaskTally>();

  // The title comes from whichever row introduced the task; all three reads
  // name the same `Task` row, so they agree unless it was renamed mid-request.
  const tallyFor = (taskId: string, title: string): TaskTally => {
    const existing = tallies.get(taskId);
    if (existing !== undefined) {
      return existing;
    }

    const created: TaskTally = {
      taskId,
      title,
      plannedMs: 0,
      actualMs: 0,
      planned: false,
      outcome: null,
      note: null,
      recordedAt: null,
    };
    tallies.set(taskId, created);

    return created;
  };

  for (const block of rows.plan?.blocks ?? []) {
    const tally = tallyFor(block.taskId, block.task.title);

    tally.planned = true;
    // The block as stored, not clipped to the window: a hand-edit cannot move a
    // block off its own plan's day (`updatePlanBlock`), so there is nothing
    // outside the day to clip. `Math.max` only keeps a reversed pair — which
    // that same guard refuses — from subtracting from the day's plan.
    tally.plannedMs += Math.max(
      0,
      block.scheduledEnd.getTime() - block.scheduledStart.getTime(),
    );
  }

  for (const segment of rows.segments) {
    // Skipped before the tally, not added as zero: a task whose only trace on
    // this day is a segment abandoned on an earlier one was not worked today,
    // and must not appear as a row that says it was.
    if (segment.endedAt === null && pastPlannedEnd(segment.session, window)) {
      continue;
    }

    const tally = tallyFor(segment.taskId, segment.task.title);

    tally.actualMs += clippedMs(
      segment.startedAt,
      segment.endedAt,
      window,
      now,
    );
  }

  for (const row of rows.sessionTasks) {
    const tally = tallyFor(row.taskId, row.task.title);
    const recordedAt =
      row.session.endedAt?.getTime() ?? Number.NEGATIVE_INFINITY;

    // Latest-wins, and wholesale: both fields come from the one row, so a
    // second session that recorded an outcome without a note leaves `note`
    // null instead of carrying the earlier session's note forward — the note
    // says where this task was left off, and the latest session is where it was
    // left off. Strictly-later, so a tie is settled by the read's order
    // (`SUMMARY_SESSION_TASK_ORDER_BY`) rather than by which row came last.
    //
    // "Latest" is among rows of the same kind. A row with no outcome is a
    // session nobody reported on — the rollover's stale-session close writes
    // those — and what the user did say about the task that day must not be
    // erased by a session they walked away from afterwards. So a recorded
    // outcome always displaces an unrecorded one, and is never displaced by
    // one.
    const recorded = row.outcome !== null;
    const heldRecorded = tally.outcome !== null;
    if (
      tally.recordedAt === null ||
      (recorded && !heldRecorded) ||
      (recorded === heldRecorded && recordedAt > tally.recordedAt)
    ) {
      tally.outcome = row.outcome;
      tally.note = row.note;
      tally.recordedAt = recordedAt;
    }
  }

  const tasks: DaySummaryTaskDto[] = [];
  const totals = { planned: 0, actual: 0, unplanned: 0 };
  let completed = 0;

  for (const tally of tallies.values()) {
    const task: DaySummaryTaskDto = {
      taskId: tally.taskId,
      title: tally.title,
      plannedMin: toMinutes(tally.plannedMs),
      actualMin: toMinutes(tally.actualMs),
      outcome: tally.outcome,
      note: tally.note,
    };
    tasks.push(task);

    totals.planned += task.plannedMin;
    totals.actual += task.actualMin;
    if (!tally.planned) {
      totals.unplanned += task.actualMin;
    }
    // The outcome the row reports, not every outcome recorded that day: a task
    // whose rendered outcome is not `DONE` must not be counted as completed,
    // or the count would contradict the rows beside it.
    if (task.outcome === DONE) {
      completed += 1;
    }
  }

  return {
    date: window.date,
    tasks,
    totals,
    counts: { completed, deferred: rows.deferredCount },
  };
}

/**
 * The stored `@db.Date` day as the DTO renders it, `YYYY-MM-DD`. Prisma reads
 * and writes that column as the UTC midnight standing for the date, so the date
 * part of the ISO string *is* the day — the same conversion `toDayKey` in
 * `services/planner.ts` makes, spelled again here rather than shared across two
 * services that only happen to render the same column.
 */
function toDayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * The UTC window a local calendar day occupies, built the way `fieldsOutsidePlanDay`
 * (`services/planner.ts`) builds the day it checks against: `date` stands for
 * the day through its UTC fields — the `@db.Date` representation — the next day
 * is one UTC calendar day later, and `localDayStart` turns each into the
 * instant that day begins. Never a fixed `+24h`: a DST day is 23 or 25 hours
 * long, and adding a day to the *fields* is what keeps both ends on their own
 * day's start. Both ends go through the one function, so this day's end is the
 * next day's start even where local midnight does not exist (see
 * `localDayStart`'s shift-forward rule) — no gap, no overlap.
 *
 * `zone` must already be resolvable (`resolvableZoneOrDefault`), the contract
 * `localDayStart` documents.
 */
function dayWindow(date: Date, zone: string): DayWindow {
  const nextDay = new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1),
  );

  return {
    date: toDayKey(date),
    start: localDayStart(date, zone),
    end: localDayStart(nextDay, zone),
  };
}

/**
 * Runs below `requireAuth`, so Passport's `deserializeUser` has already found
 * this user's row in the same request: its absence here is a bug or an
 * out-of-band deletion, not a client error, and surfaces as a 500 rather than a
 * 404 nobody could act on — the same call `services/settings.ts` makes, worded
 * the same way and naming no user.
 */
function missingUserRow(): Error {
  return new Error("summary: the session's user row is gone");
}

/**
 * The zone this user's days are measured in, already resolvable — the first
 * read of every entry point here, since neither "today" nor a day's edges are
 * known without it.
 */
async function zoneOf(userId: string, client: SummaryClient): Promise<string> {
  const user = await client.user.findUnique({
    where: { id: userId },
    select: { timezone: true },
  });
  if (user === null) {
    throw missingUserRow();
  }

  return resolvableZoneOrDefault(user.timezone);
}

/**
 * The derived summary of one day: the four reads and the aggregate. The four
 * are issued together — they are independent, and four sequential round trips
 * to the database is three more than a request needs — and deliberately not in
 * a transaction: the only skew they can see is a session that ends
 * mid-request, which costs an outcome alongside a segment still clamped to
 * now, and that is a summary of the day one instant earlier rather than a
 * wrong one.
 */
async function summarizeDay(
  userId: string,
  day: Date,
  zone: string,
  now: Date,
  client: SummaryClient,
): Promise<NarratableDay> {
  const window = dayWindow(day, zone);

  const [plan, segments, sessionTasks, deferredCount] = await Promise.all([
    client.dailyPlan.findUnique({
      where: { userId_date: { userId, date: day } },
      select: {
        blocks: {
          select: SUMMARY_BLOCK_SELECT,
          orderBy: SUMMARY_BLOCK_ORDER_BY,
        },
      },
    }),
    client.sessionSegment.findMany({
      where: {
        session: { userId },
        startedAt: { lt: window.end },
        OR: [{ endedAt: null }, { endedAt: { gt: window.start } }],
      },
      select: SUMMARY_SEGMENT_SELECT,
      orderBy: SUMMARY_SEGMENT_ORDER_BY,
    }),
    client.sessionTask.findMany({
      where: {
        session: { userId, endedAt: { gte: window.start, lt: window.end } },
      },
      select: SUMMARY_SESSION_TASK_SELECT,
      orderBy: SUMMARY_SESSION_TASK_ORDER_BY,
    }),
    client.task.count({
      where: { userId, status: { in: OPEN_STATUSES }, deferCount: { gt: 0 } },
    }),
  ]);

  return aggregateDaySummary(
    { plan, segments, sessionTasks, deferredCount },
    window,
    now,
  );
}

/**
 * The end-of-day summary for one local calendar day. `date` is the UTC midnight
 * standing for that day (the `@db.Date` representation `getPlan` also takes);
 * omitted, it is today in this user's own stored zone — "today" the way
 * `todayFor` in `routes/plan.ts` resolves it, resolved here because this
 * function has to read the zone anyway to know where the day's edges are.
 *
 * A day with nothing planned and nothing worked is a summary, not a 404: the
 * four reads come back empty and the aggregate returns the empty shape
 * `DaySummaryDto` documents. A day nobody asked a narrative for carries `null`
 * for both narrative fields.
 *
 * One clock read for the whole request, taken before the queries: it picks the
 * default day and clamps every open segment, so the two cannot disagree about
 * when "now" was. The narrative read rides alongside the four in
 * `summarizeDay`, for the same reason they ride alongside each other.
 */
export async function getDaySummary(
  userId: string,
  date?: Date,
  client: SummaryClient = prisma,
): Promise<DaySummaryDto> {
  const now = new Date();

  const zone = await zoneOf(userId, client);
  const day = date ?? localDay(now, zone);

  const [summary, stored] = await Promise.all([
    summarizeDay(userId, day, zone, now, client),
    client.daySummary.findUnique({
      where: { userId_date: { userId, date: day } },
      select: SUMMARY_NARRATIVE_SELECT,
    }),
  ]);

  return {
    ...summary,
    narrative: stored?.narrative ?? null,
    narrativeUpdatedAt: stored?.updatedAt.toISOString() ?? null,
  };
}

/** The 409 for a day with nothing on it. Answered with, so it names no data. */
const NOTHING_TO_WRITE_UP = "There's nothing on that day to write up.";

/** The per-field message for a day that has not happened yet. */
const FUTURE_DAY = "Must be today or a past day";

/** How `generateDayNarrative` gets its text; a parameter so a test can stand in for Claude. */
type Narrate = (day: NarratableDay) => Promise<string>;

/**
 * Writes the narrative for one local calendar day and stores it, replacing any
 * the day already had. `date` is the UTC midnight standing for the day, as for
 * `getDaySummary`.
 *
 * Two refusals come before the Claude call, so neither costs one:
 * - a day after today in the stored zone is a 400 in the validator's own
 *   shape — "today" is only known here, once the zone is read, which is why
 *   the schema cannot refuse it;
 * - a day with nothing planned and nothing worked is a 409. `tasks` is empty
 *   exactly then: every block, counted segment and outcome puts a row in it.
 *
 * The prompt is built from the summary this module already derives and from
 * nothing else — no extra read. A failed call throws before the upsert, so it
 * stores nothing and leaves a narrative already there untouched.
 */
export async function generateDayNarrative(
  userId: string,
  date: Date,
  client: SummaryClient = prisma,
  narrate: Narrate = writeDayNarrative,
): Promise<DayNarrativeResponse> {
  const now = new Date();

  const zone = await zoneOf(userId, client);
  if (date.getTime() > localDay(now, zone).getTime()) {
    throw new AppError(400, VALIDATION_FAILED, { date: FUTURE_DAY });
  }

  const summary = await summarizeDay(userId, date, zone, now, client);
  if (summary.tasks.length === 0) {
    throw new AppError(409, NOTHING_TO_WRITE_UP);
  }

  const narrative = await narrate(summary);

  const stored = await client.daySummary.upsert({
    where: { userId_date: { userId, date } },
    create: { userId, date, narrative },
    update: { narrative },
    select: SUMMARY_NARRATIVE_SELECT,
  });

  return {
    narrative: stored.narrative,
    narrativeUpdatedAt: stored.updatedAt.toISOString(),
  };
}
