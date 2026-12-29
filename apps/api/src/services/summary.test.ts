import { afterEach, describe, expect, it, vi } from "vitest";

// Prisma is mocked at the module boundary so loading the service never builds a
// real client. Every test either calls the pure aggregate or passes its own
// double as the `client` argument, so this stand-in is only ever the *unused*
// default: each of the five statements is armed to reject precisely so one that
// reached for it fails loudly instead of being quietly answered. The spy lives
// outside the factory (`vi.hoisted`) because `vi.mock` is hoisted above the
// imports.
const db = vi.hoisted(() => ({
  reject: vi.fn(() =>
    Promise.reject(new Error("the default client must not be used")),
  ),
}));

vi.mock("@mise/db", () => ({
  prisma: {
    user: { findUnique: db.reject },
    dailyPlan: { findUnique: db.reject },
    sessionSegment: { findMany: db.reject },
    sessionTask: { findMany: db.reject },
    task: { count: db.reject },
    daySummary: { findUnique: db.reject, upsert: db.reject },
  },
}));

import type {
  DaySummaryDto,
  DaySummaryTaskDto,
  TaskOutcome,
} from "@mise/shared";

import { AppError } from "../errors.js";
import { zonedTimeToUtc } from "../timezone.js";
import {
  aggregateDaySummary,
  generateDayNarrative,
  getDaySummary,
  type DaySummaryRows,
  type DayWindow,
  type SummaryBlockRow,
  type SummaryClient,
  type SummaryNarrativeRow,
  type SummarySegmentRow,
  type SummarySessionTaskRow,
} from "./summary.js";

const USER_ID = "user-cuid-m7t1";
/** A second user, present in the row-backed double and never to be reported. */
const OTHER_USER_ID = "user-cuid-m7t1-other";

/**
 * The day nearly every case below is about, and the zone it is measured in.
 * December in Chicago is CST (UTC-6), so the local day runs
 * `2026-12-09T06:00Z` .. `2026-12-10T06:00Z` — six hours offset from the UTC
 * day of the same name, which is what makes the clipping cases bite.
 */
const DAY = "2026-12-09";
const ZONE = "America/Chicago";

/** The UTC midnight that stands for a calendar date, the `@db.Date` reading. */
function day(date: string): Date {
  return new Date(`${date}T00:00:00.000Z`);
}

/**
 * The window a local calendar day occupies, built with the service's own
 * `zonedTimeToUtc` rather than a hand-written `+6h`: the test then asks the
 * same question the route does — "measured in this zone, what fell inside this
 * day?" — instead of restating an offset that is only right half the year.
 */
function windowFor(date: string = DAY, zone: string = ZONE): DayWindow {
  const start = day(date);
  const next = new Date(
    Date.UTC(
      start.getUTCFullYear(),
      start.getUTCMonth(),
      start.getUTCDate() + 1,
    ),
  );

  return {
    date,
    start: zonedTimeToUtc(start, 0, 0, zone),
    end: zonedTimeToUtc(next, 0, 0, zone),
  };
}

function block(taskId: string, start: string, end: string): SummaryBlockRow {
  return {
    taskId,
    scheduledStart: new Date(start),
    scheduledEnd: new Date(end),
    task: { title: `${taskId} title` },
  };
}

/**
 * `endedAt` null is the one open segment of a still-running session.
 *
 * `session` is the segment's session, for its planned end. Left out, it is a
 * session that began with this segment and was planned for 25 minutes — so its
 * planned end falls on the segment's own day, and the cases that are not about
 * the planned end do not have to mention it.
 */
function segment(
  taskId: string,
  startedAt: string,
  endedAt: string | null,
  session: { startedAt: string; plannedMin: number } = {
    startedAt,
    plannedMin: 25,
  },
): SummarySegmentRow {
  return {
    taskId,
    startedAt: new Date(startedAt),
    endedAt: endedAt === null ? null : new Date(endedAt),
    task: { title: `${taskId} title` },
    session: {
      startedAt: new Date(session.startedAt),
      plannedMin: session.plannedMin,
    },
  };
}

/** One `SessionTask`, tagged with the instant its session ended. */
function outcome(
  taskId: string,
  value: TaskOutcome | null,
  note: string | null,
  sessionEndedAt: string | null,
): SummarySessionTaskRow {
  return {
    taskId,
    outcome: value,
    note,
    task: { title: `${taskId} title` },
    session: {
      endedAt: sessionEndedAt === null ? null : new Date(sessionEndedAt),
    },
  };
}

function rows(partial: Partial<DaySummaryRows> = {}): DaySummaryRows {
  return {
    plan: null,
    segments: [],
    sessionTasks: [],
    deferredCount: 0,
    ...partial,
  };
}

function taskRow(
  summary: Pick<DaySummaryDto, "tasks">,
  taskId: string,
): DaySummaryTaskDto {
  const row = summary.tasks.find((task) => task.taskId === taskId);
  expect(row, `expected a ${taskId} row`).toBeDefined();

  return row as DaySummaryTaskDto;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  db.reject.mockClear();
});

describe("aggregateDaySummary", () => {
  describe("a segment across local midnight", () => {
    // 23:40 local to 00:20 the next local day: twenty minutes on each side.
    const CROSSING = segment(
      "task-late",
      "2026-12-10T05:40:00.000Z",
      "2026-12-10T06:20:00.000Z",
    );
    const NOW = new Date("2026-12-11T17:00:00.000Z");

    it("counts only the part that fell inside the queried day", () => {
      const summary = aggregateDaySummary(
        rows({ segments: [CROSSING] }),
        windowFor(DAY),
        NOW,
      );

      // Twenty minutes, not the forty the segment ran for: the clip is what
      // keeps a segment from being charged to a day it only touched.
      expect(taskRow(summary, "task-late").actualMin).toBe(20);
      expect(summary.totals.actual).toBe(20);
    });

    it("gives the rest of it to the next day, and never twice", () => {
      const first = aggregateDaySummary(
        rows({ segments: [CROSSING] }),
        windowFor(DAY),
        NOW,
      );
      const second = aggregateDaySummary(
        rows({ segments: [CROSSING] }),
        windowFor("2026-12-10"),
        NOW,
      );

      expect(taskRow(second, "task-late").actualMin).toBe(20);
      // The two halves add up to the segment, so no minute is lost between the
      // days and none is reported on both.
      expect(first.totals.actual + second.totals.actual).toBe(40);
    });

    it("reports zero for a day the segment never reached", () => {
      const summary = aggregateDaySummary(
        rows({ segments: [CROSSING] }),
        windowFor("2026-12-07"),
        NOW,
      );

      expect(taskRow(summary, "task-late").actualMin).toBe(0);
      expect(summary.totals.actual).toBe(0);
    });
  });

  describe("an open segment", () => {
    it("clamps to now when the queried day is today", () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      // 14:30 local on the queried day, with the session still running.
      vi.setSystemTime(new Date("2026-12-09T20:30:00.000Z"));
      const summary = aggregateDaySummary(
        rows({
          segments: [segment("task-open", "2026-12-09T19:45:00.000Z", null)],
        }),
        windowFor(DAY),
        new Date(),
      );

      // Forty-five minutes so far — the clock, not the day's end and certainly
      // not zero.
      expect(taskRow(summary, "task-open").actualMin).toBe(45);
      expect(summary.totals.actual).toBe(45);
    });

    it("clamps to the day's end on a past day left open", () => {
      // 22:00 local on the queried day; the session was never ended and it is
      // now two days later.
      const summary = aggregateDaySummary(
        rows({
          segments: [segment("task-open", "2026-12-10T04:00:00.000Z", null)],
        }),
        windowFor(DAY),
        new Date("2026-12-12T17:00:00.000Z"),
      );

      // The two hours from 22:00 to local midnight, clipped at the window's
      // end rather than running on to `now`.
      expect(taskRow(summary, "task-open").actualMin).toBe(120);
    });

    it("never reads as zero-length, on today or on a past day", () => {
      const open = segment("task-open", "2026-12-09T19:45:00.000Z", null);
      const today = aggregateDaySummary(
        rows({ segments: [open] }),
        windowFor(DAY),
        new Date("2026-12-09T20:30:00.000Z"),
      );
      const past = aggregateDaySummary(
        rows({ segments: [open] }),
        windowFor(DAY),
        new Date("2026-12-12T17:00:00.000Z"),
      );

      // A null `endedAt` treated as "no end" would subtract to NaN or zero in
      // both of these; the point of the clamp is that neither is zero.
      expect(taskRow(today, "task-open").actualMin).toBeGreaterThan(0);
      expect(taskRow(past, "task-open").actualMin).toBeGreaterThan(0);
    });

    it("stays at zero for a day that has not started yet", () => {
      // A future window with an open segment: both clips cross, and the guard
      // is what keeps the subtraction from going negative. The session is
      // planned across midnight (13:45 local plus twelve hours), so tomorrow
      // begins before its planned end and the segment is still read at all.
      const summary = aggregateDaySummary(
        rows({
          segments: [
            segment("task-open", "2026-12-09T19:45:00.000Z", null, {
              startedAt: "2026-12-09T19:45:00.000Z",
              plannedMin: 720,
            }),
          ],
        }),
        windowFor("2026-12-10"),
        new Date("2026-12-09T20:30:00.000Z"),
      );

      expect(taskRow(summary, "task-open").actualMin).toBe(0);
      expect(summary.totals.actual).toBe(0);
    });
  });

  // F5: a session that is never ended keeps one open segment forever, and the
  // read matches it on every later day. Without a lower bound each of those
  // days was credited in full — 1440 minutes a day, indefinitely.
  describe("an open segment past its session's planned end", () => {
    /** Monday 09:00 in Chicago, planned for 25 minutes, never ended. */
    const ABANDONED = segment(
      "task-abandoned",
      "2026-12-07T15:00:00.000Z",
      null,
    );
    /** Wednesday afternoon: two local midnights after the session began. */
    const LATER = new Date("2026-12-09T23:00:00.000Z");

    it("leaves the day the session started reading as it always did", () => {
      const summary = aggregateDaySummary(
        rows({ segments: [ABANDONED] }),
        windowFor("2026-12-07"),
        LATER,
      );

      // 09:00 to local midnight: the existing clamp to the day's end, which
      // this bound does not touch — Monday begins before the planned end.
      expect(taskRow(summary, "task-abandoned").actualMin).toBe(900);
      expect(summary.totals.actual).toBe(900);
    });

    it.each(["2026-12-08", "2026-12-09"])(
      "contributes nothing to %s, and no row either",
      (date) => {
        const summary = aggregateDaySummary(
          rows({ segments: [ABANDONED] }),
          windowFor(date),
          LATER,
        );

        // Not a zero-minute row: the task was not worked on this day, and the
        // abandoned segment is its only trace here.
        expect(summary.tasks).toEqual([]);
        expect(summary.totals).toEqual({ planned: 0, actual: 0, unplanned: 0 });
      },
    );

    it("still counts on the day after, for a session planned across midnight", () => {
      // 23:50 Monday, planned for 50 minutes: the planned end is 00:40 on
      // Tuesday, so Tuesday begins before it.
      const acrossMidnight = segment(
        "task-late",
        "2026-12-08T05:50:00.000Z",
        null,
      );
      acrossMidnight.session.plannedMin = 50;

      const monday = aggregateDaySummary(
        rows({ segments: [acrossMidnight] }),
        windowFor("2026-12-07"),
        LATER,
      );
      const tuesday = aggregateDaySummary(
        rows({ segments: [acrossMidnight] }),
        windowFor("2026-12-08"),
        LATER,
      );
      const wednesday = aggregateDaySummary(
        rows({ segments: [acrossMidnight] }),
        windowFor("2026-12-09"),
        LATER,
      );

      expect(taskRow(monday, "task-late").actualMin).toBe(10);
      // Exactly as before on the one later day that begins inside the plan:
      // clipped to the window, the open end clamped to the day's end.
      expect(taskRow(tuesday, "task-late").actualMin).toBe(1440);
      // And nothing on the day after that.
      expect(wednesday.tasks).toEqual([]);
      expect(wednesday.totals.actual).toBe(0);
    });

    it("treats a day that begins exactly at the planned end as past it", () => {
      // 23:35 Monday plus 25 minutes is Tuesday's own midnight.
      const summary = aggregateDaySummary(
        rows({
          segments: [segment("task-edge", "2026-12-08T05:35:00.000Z", null)],
        }),
        windowFor("2026-12-08"),
        LATER,
      );

      expect(summary.tasks).toEqual([]);
    });

    it("counts a running session to now, as before", () => {
      // Started twenty minutes ago today; a long way inside its own day.
      const summary = aggregateDaySummary(
        rows({
          segments: [segment("task-running", "2026-12-09T22:40:00.000Z", null)],
        }),
        windowFor(DAY),
        LATER,
      );

      expect(taskRow(summary, "task-running").actualMin).toBe(20);
    });

    it("counts a running session to now after it has overrun its plan", () => {
      // 25 planned, 80 minutes in: an overrun on its own day is still time
      // spent — the bound is about later days, not about the plan's length.
      const summary = aggregateDaySummary(
        rows({
          segments: [segment("task-overrun", "2026-12-09T21:40:00.000Z", null)],
        }),
        windowFor(DAY),
        LATER,
      );

      expect(taskRow(summary, "task-overrun").actualMin).toBe(80);
    });

    it("leaves a closed segment alone, however old its session's plan", () => {
      // The session was planned to end on Monday; this segment was really
      // worked on Tuesday morning and closed. Its own `endedAt` bounds it.
      const summary = aggregateDaySummary(
        rows({
          segments: [
            segment(
              "task-closed",
              "2026-12-08T15:00:00.000Z",
              "2026-12-08T15:30:00.000Z",
              { startedAt: "2026-12-07T15:00:00.000Z", plannedMin: 25 },
            ),
          ],
        }),
        windowFor("2026-12-08"),
        LATER,
      );

      expect(taskRow(summary, "task-closed").actualMin).toBe(30);
    });

    it("keeps a planned task's row when its abandoned segment is dropped", () => {
      const summary = aggregateDaySummary(
        rows({
          plan: {
            blocks: [
              block(
                "task-abandoned",
                "2026-12-09T15:00:00.000Z",
                "2026-12-09T15:30:00.000Z",
              ),
            ],
          },
          segments: [ABANDONED],
        }),
        windowFor(DAY),
        LATER,
      );

      // The block is what puts the task on Wednesday; the segment adds nothing.
      expect(taskRow(summary, "task-abandoned")).toMatchObject({
        plannedMin: 30,
        actualMin: 0,
      });
    });
  });

  describe("minutes and rounding", () => {
    const NOW = new Date("2026-12-10T17:00:00.000Z");

    it("sums one task's segments before rounding, not after", () => {
      // A fifty-minute session split evenly into three 1000-second segments on
      // the same task. Rounded per segment that is 17 + 17 + 17 = 51; summed in
      // milliseconds first it is the 50 the session actually ran.
      const summary = aggregateDaySummary(
        rows({
          segments: [
            segment(
              "task-split",
              "2026-12-09T15:00:00.000Z",
              "2026-12-09T15:16:40.000Z",
            ),
            segment(
              "task-split",
              "2026-12-09T15:16:40.000Z",
              "2026-12-09T15:33:20.000Z",
            ),
            segment(
              "task-split",
              "2026-12-09T15:33:20.000Z",
              "2026-12-09T15:50:00.000Z",
            ),
          ],
        }),
        windowFor(DAY),
        NOW,
      );

      expect(taskRow(summary, "task-split").actualMin).toBe(50);
      expect(summary.totals.actual).toBe(50);
    });

    it("spreads one session's even split across its tasks without drift", () => {
      // Seventy-five minutes, three tasks, twenty-five each — one session's
      // worth of time whichever way it is cut up.
      const summary = aggregateDaySummary(
        rows({
          segments: [
            segment(
              "task-a",
              "2026-12-09T14:00:00.000Z",
              "2026-12-09T14:25:00.000Z",
            ),
            segment(
              "task-b",
              "2026-12-09T14:25:00.000Z",
              "2026-12-09T14:50:00.000Z",
            ),
            segment(
              "task-c",
              "2026-12-09T14:50:00.000Z",
              "2026-12-09T15:15:00.000Z",
            ),
          ],
        }),
        windowFor(DAY),
        NOW,
      );

      expect(summary.tasks.map((task) => task.actualMin)).toEqual([25, 25, 25]);
      expect(summary.totals.actual).toBe(75);
    });

    it("keeps every total equal to the rows printed beside it", () => {
      const summary = aggregateDaySummary(
        rows({
          plan: {
            blocks: [
              block(
                "task-a",
                "2026-12-09T15:00:00.000Z",
                "2026-12-09T15:50:00.000Z",
              ),
            ],
          },
          segments: [
            segment(
              "task-a",
              "2026-12-09T15:02:30.000Z",
              "2026-12-09T15:48:10.000Z",
            ),
            segment(
              "task-b",
              "2026-12-09T16:00:00.000Z",
              "2026-12-09T16:07:20.000Z",
            ),
          ],
        }),
        windowFor(DAY),
        NOW,
      );

      // The response has to add up on its face, whatever the milliseconds
      // underneath were: a total summed from raw ms could differ by a minute
      // from the column of numbers above it.
      const sum = (pick: (task: DaySummaryTaskDto) => number): number =>
        summary.tasks.reduce((total, task) => total + pick(task), 0);
      expect(summary.totals.planned).toBe(sum((task) => task.plannedMin));
      expect(summary.totals.actual).toBe(sum((task) => task.actualMin));
      expect(summary.totals.unplanned).toBe(
        taskRow(summary, "task-b").actualMin,
      );
    });
  });

  describe("planned and unplanned work", () => {
    const NOW = new Date("2026-12-10T17:00:00.000Z");

    it("keeps a planned task that was never worked, at zero actual", () => {
      const summary = aggregateDaySummary(
        rows({
          plan: {
            blocks: [
              block(
                "task-untouched",
                "2026-12-09T15:00:00.000Z",
                "2026-12-09T16:30:00.000Z",
              ),
            ],
          },
        }),
        windowFor(DAY),
        NOW,
      );

      // Present rather than dropped: "planned and never started" is the most
      // useful row in an end-of-day review.
      expect(summary.tasks).toEqual([
        {
          taskId: "task-untouched",
          title: "task-untouched title",
          plannedMin: 90,
          actualMin: 0,
          outcome: null,
          note: null,
        },
      ]);
      expect(summary.totals).toEqual({ planned: 90, actual: 0, unplanned: 0 });
    });

    it("counts a worked but unscheduled task as unplanned time", () => {
      const summary = aggregateDaySummary(
        rows({
          segments: [
            segment(
              "task-walkup",
              "2026-12-09T18:00:00.000Z",
              "2026-12-09T18:40:00.000Z",
            ),
          ],
        }),
        windowFor(DAY),
        NOW,
      );

      const task = taskRow(summary, "task-walkup");
      expect(task.plannedMin).toBe(0);
      expect(task.actualMin).toBe(40);
      // Every minute of a never-planned day is unplanned.
      expect(summary.totals).toEqual({ planned: 0, actual: 40, unplanned: 40 });
    });

    it("tells the two apart in one day, plan order first", () => {
      const summary = aggregateDaySummary(
        rows({
          plan: {
            blocks: [
              block(
                "task-untouched",
                "2026-12-09T15:00:00.000Z",
                "2026-12-09T16:00:00.000Z",
              ),
              block(
                "task-worked",
                "2026-12-09T16:00:00.000Z",
                "2026-12-09T16:30:00.000Z",
              ),
            ],
          },
          segments: [
            segment(
              "task-worked",
              "2026-12-09T16:05:00.000Z",
              "2026-12-09T16:35:00.000Z",
            ),
            segment(
              "task-walkup",
              "2026-12-09T18:00:00.000Z",
              "2026-12-09T18:40:00.000Z",
            ),
          ],
        }),
        windowFor(DAY),
        NOW,
      );

      // Planned tasks in the plan's own order, then the walk-up appended.
      expect(summary.tasks.map((task) => task.taskId)).toEqual([
        "task-untouched",
        "task-worked",
        "task-walkup",
      ]);
      expect(taskRow(summary, "task-untouched").actualMin).toBe(0);
      expect(taskRow(summary, "task-worked").plannedMin).toBe(30);
      expect(taskRow(summary, "task-worked").actualMin).toBe(30);
      expect(taskRow(summary, "task-walkup").plannedMin).toBe(0);
      // 90 planned, 70 worked, and only the walk-up's 40 is unplanned — a
      // planned task that overran is not unplanned time.
      expect(summary.totals).toEqual({
        planned: 90,
        actual: 70,
        unplanned: 40,
      });
    });

    it("adds up a task planned in two blocks of the same day", () => {
      const summary = aggregateDaySummary(
        rows({
          plan: {
            blocks: [
              block(
                "task-twice",
                "2026-12-09T15:00:00.000Z",
                "2026-12-09T15:25:00.000Z",
              ),
              block(
                "task-twice",
                "2026-12-09T19:00:00.000Z",
                "2026-12-09T19:35:00.000Z",
              ),
            ],
          },
        }),
        windowFor(DAY),
        NOW,
      );

      // One row, both blocks: the task is the key, not the block.
      expect(summary.tasks).toHaveLength(1);
      expect(taskRow(summary, "task-twice").plannedMin).toBe(60);
      expect(summary.totals.planned).toBe(60);
    });
  });

  describe("one task in two of the day's sessions", () => {
    const NOW = new Date("2026-12-10T17:00:00.000Z");
    const EARLIER = "2026-12-09T16:00:00.000Z";
    const LATER = "2026-12-09T21:00:00.000Z";
    /** The morning session's row: partial, with where it was left off. */
    const FIRST = outcome(
      "task-resumed",
      "PARTIAL",
      "stuck on the join",
      EARLIER,
    );
    /** The afternoon session's: finished, and nobody typed a note. */
    const SECOND = outcome("task-resumed", "DONE", null, LATER);
    const SEGMENTS = [
      segment("task-resumed", "2026-12-09T15:30:00.000Z", EARLIER),
      segment("task-resumed", "2026-12-09T20:30:00.000Z", LATER),
    ];

    it("sums the minutes and lets the latest session's row win wholesale", () => {
      const summary = aggregateDaySummary(
        rows({ segments: SEGMENTS, sessionTasks: [SECOND, FIRST] }),
        windowFor(DAY),
        NOW,
      );

      expect(summary.tasks).toHaveLength(1);
      expect(taskRow(summary, "task-resumed")).toEqual({
        taskId: "task-resumed",
        title: "task-resumed title",
        plannedMin: 0,
        actualMin: 60,
        outcome: "DONE",
        // The earlier note is *not* carried forward: the note says where the
        // task was left off, and it was last left off finished.
        note: null,
      });
      expect(summary.counts.completed).toBe(1);
    });

    it("comes out the same when the rows arrive in the other order", () => {
      const descending = aggregateDaySummary(
        rows({ segments: SEGMENTS, sessionTasks: [SECOND, FIRST] }),
        windowFor(DAY),
        NOW,
      );
      const ascending = aggregateDaySummary(
        rows({
          segments: [...SEGMENTS].reverse(),
          sessionTasks: [FIRST, SECOND],
        }),
        windowFor(DAY),
        NOW,
      );

      // The winner is decided by `session.endedAt`, not by which row the read
      // happened to hand over last.
      expect(ascending).toEqual(descending);
    });

    it("settles a dead heat by the order the rows came in", () => {
      const tie = outcome("task-resumed", "NOT_STARTED", "tie breaker", LATER);
      const summary = aggregateDaySummary(
        rows({ sessionTasks: [SECOND, tie] }),
        windowFor(DAY),
        NOW,
      );

      // Two sessions stamped at the same millisecond: strictly-later means the
      // first row the read ordered wins, which is what makes a re-read stable.
      expect(taskRow(summary, "task-resumed").outcome).toBe("DONE");
      expect(taskRow(summary, "task-resumed").note).toBeNull();
    });

    it("prefers any dated session over one with no end stamp", () => {
      const undated = outcome(
        "task-resumed",
        "NOT_STARTED",
        "from nowhere",
        null,
      );
      const first = aggregateDaySummary(
        rows({ sessionTasks: [undated, FIRST] }),
        windowFor(DAY),
        NOW,
      );
      const second = aggregateDaySummary(
        rows({ sessionTasks: [FIRST, undated] }),
        windowFor(DAY),
        NOW,
      );

      // A null `endedAt` cannot come back through the read's filter, but it is
      // in the type: it must lose to a real session either way round.
      expect(taskRow(first, "task-resumed").outcome).toBe("PARTIAL");
      expect(taskRow(second, "task-resumed").outcome).toBe("PARTIAL");
    });

    it("reports an outcome for a task with no segment or block at all", () => {
      const summary = aggregateDaySummary(
        rows({
          sessionTasks: [outcome("task-dropped", "NOT_STARTED", null, LATER)],
        }),
        windowFor(DAY),
        NOW,
      );

      // Being reported on is the third way into the summary: the row exists
      // with nothing but its outcome.
      expect(summary.tasks).toEqual([
        {
          taskId: "task-dropped",
          title: "task-dropped title",
          plannedMin: 0,
          actualMin: 0,
          outcome: "NOT_STARTED",
          note: null,
        },
      ]);
      expect(summary.totals).toEqual({ planned: 0, actual: 0, unplanned: 0 });
    });
  });

  // A session the rollover closed on the user's behalf has `SessionTask` rows
  // with no outcome and no note. They are rows, but they are not reports.
  describe("a task also held by a session nobody reported on", () => {
    const NOW = new Date("2026-12-10T17:00:00.000Z");
    const MORNING = "2026-12-09T16:00:00.000Z";
    const AFTERNOON = "2026-12-09T21:00:00.000Z";
    /** Ended by the user in the morning: partial, with where it was left. */
    const REPORTED = outcome(
      "task-shadowed",
      "PARTIAL",
      "stuck on the join",
      MORNING,
    );
    /** Picked up again after lunch, abandoned, closed by the rollover. */
    const AUTO_CLOSED = outcome("task-shadowed", null, null, AFTERNOON);

    it("keeps the recorded outcome and note, though the other session ended later", () => {
      // Both orders: the read returns latest-ended first, but the rule must
      // not depend on which row the loop happens to meet first.
      for (const sessionTasks of [
        [AUTO_CLOSED, REPORTED],
        [REPORTED, AUTO_CLOSED],
      ]) {
        const summary = aggregateDaySummary(
          rows({ sessionTasks }),
          windowFor(DAY),
          NOW,
        );

        expect(taskRow(summary, "task-shadowed")).toMatchObject({
          outcome: "PARTIAL",
          note: "stuck on the join",
        });
      }
    });

    it("still counts a DONE that an unreported session followed", () => {
      const summary = aggregateDaySummary(
        rows({
          sessionTasks: [
            AUTO_CLOSED,
            outcome("task-shadowed", "DONE", null, MORNING),
          ],
        }),
        windowFor(DAY),
        NOW,
      );

      expect(taskRow(summary, "task-shadowed").outcome).toBe("DONE");
      expect(summary.counts.completed).toBe(1);
    });

    it("lets the later of two recorded outcomes win, around an unreported one", () => {
      const evening = outcome(
        "task-shadowed",
        "DONE",
        null,
        "2026-12-09T23:00:00.000Z",
      );

      for (const sessionTasks of [
        [evening, AUTO_CLOSED, REPORTED],
        [REPORTED, AUTO_CLOSED, evening],
      ]) {
        const summary = aggregateDaySummary(
          rows({ sessionTasks }),
          windowFor(DAY),
          NOW,
        );

        // Latest-wins among the recorded rows, wholesale as before: the
        // evening's DONE carries no note, so the morning's is not kept.
        expect(taskRow(summary, "task-shadowed")).toMatchObject({
          outcome: "DONE",
          note: null,
        });
      }
    });

    it("shows null for a task whose only rows are unreported", () => {
      const summary = aggregateDaySummary(
        rows({
          sessionTasks: [
            AUTO_CLOSED,
            outcome("task-shadowed", null, null, MORNING),
          ],
        }),
        windowFor(DAY),
        NOW,
      );

      // Still a row — the task was in a session that ended today — with
      // nothing to say about how it went.
      expect(taskRow(summary, "task-shadowed")).toMatchObject({
        outcome: null,
        note: null,
      });
      expect(summary.counts.completed).toBe(0);
    });
  });

  describe("an empty day", () => {
    it("is the empty shape, not a missing summary", () => {
      const summary = aggregateDaySummary(
        rows(),
        windowFor(DAY),
        new Date("2026-12-09T20:30:00.000Z"),
      );

      // Whole-value equality: a stray key, a null where an array belongs, or a
      // count defaulted to something other than zero fails here.
      expect(summary).toEqual({
        date: DAY,
        tasks: [],
        totals: { planned: 0, actual: 0, unplanned: 0 },
        counts: { completed: 0, deferred: 0 },
      });
    });

    it("is the same for a plan row that has no blocks", () => {
      const summary = aggregateDaySummary(
        rows({ plan: { blocks: [] } }),
        windowFor(DAY),
        new Date("2026-12-09T20:30:00.000Z"),
      );

      // "Planned" is a property of a block, so an empty plan is not a planned
      // day.
      expect(summary).toEqual({
        date: DAY,
        tasks: [],
        totals: { planned: 0, actual: 0, unplanned: 0 },
        counts: { completed: 0, deferred: 0 },
      });
    });
  });

  describe("the day's edges in the user's zone", () => {
    /** 23:00 to 23:30 on the 9th in Chicago — the 10th in UTC. */
    const LATE = segment(
      "task-late",
      "2026-12-10T05:00:00.000Z",
      "2026-12-10T05:30:00.000Z",
    );
    const NOW = new Date("2026-12-11T17:00:00.000Z");

    it("lands eleven-at-night work on the local day it was worked", () => {
      const summary = aggregateDaySummary(
        rows({ segments: [LATE] }),
        windowFor("2026-12-09", ZONE),
        NOW,
      );

      expect(summary.date).toBe("2026-12-09");
      expect(taskRow(summary, "task-late").actualMin).toBe(30);
    });

    it("keeps it off the next local day", () => {
      const summary = aggregateDaySummary(
        rows({ segments: [LATE] }),
        windowFor("2026-12-10", ZONE),
        NOW,
      );

      expect(taskRow(summary, "task-late").actualMin).toBe(0);
      expect(summary.totals.actual).toBe(0);
    });

    it("would have put it on the 10th had the zone been UTC", () => {
      const summary = aggregateDaySummary(
        rows({ segments: [LATE] }),
        windowFor("2026-12-10", "UTC"),
        NOW,
      );

      // The counterpart to the two above: the minutes move with the zone, so
      // the first case is about the boundary rather than about these numbers.
      expect(taskRow(summary, "task-late").actualMin).toBe(30);
    });

    it("measures a spring-forward day as the 23 hours it lasted", () => {
      // 8 March 2026 in Chicago: the clocks jump at 02:00, so the local day is
      // 23 hours long. A segment that runs to local midnight must still clip to
      // the day's real end rather than to a fixed +24h.
      const shortDay = windowFor("2026-03-08", ZONE);
      const summary = aggregateDaySummary(
        rows({
          segments: [
            segment(
              "task-dst",
              "2026-03-09T04:00:00.000Z",
              "2026-03-09T06:00:00.000Z",
            ),
          ],
        }),
        shortDay,
        new Date("2026-03-10T17:00:00.000Z"),
      );

      expect(shortDay.end.getTime() - shortDay.start.getTime()).toBe(
        23 * 60 * 60 * 1000,
      );
      // 22:00 to local midnight (05:00Z), not the two hours the segment ran.
      expect(taskRow(summary, "task-dst").actualMin).toBe(60);
    });
  });

  describe("the counts", () => {
    const NOW = new Date("2026-12-10T17:00:00.000Z");
    const ENDED = "2026-12-09T21:00:00.000Z";

    it("passes the deferred count straight through", () => {
      const summary = aggregateDaySummary(
        rows({ deferredCount: 7 }),
        windowFor(DAY),
        NOW,
      );

      // A live count of carried-over work, computed by the read and not
      // derived from anything in the day's rows.
      expect(summary.counts).toEqual({ completed: 0, deferred: 7 });
    });

    it("counts distinct DONE tasks, once each", () => {
      const summary = aggregateDaySummary(
        rows({
          sessionTasks: [
            outcome("task-a", "DONE", null, ENDED),
            outcome("task-b", "DONE", "shipped", ENDED),
            // The same task reported DONE by two sessions of the day.
            outcome("task-a", "DONE", null, "2026-12-09T16:00:00.000Z"),
            outcome("task-c", "PARTIAL", null, ENDED),
            outcome("task-d", "NOT_STARTED", null, ENDED),
            outcome("task-e", null, null, ENDED),
          ],
          deferredCount: 2,
        }),
        windowFor(DAY),
        NOW,
      );

      expect(summary.counts).toEqual({ completed: 2, deferred: 2 });
    });

    it("does not count a task whose latest outcome is no longer DONE", () => {
      const summary = aggregateDaySummary(
        rows({
          sessionTasks: [
            outcome("task-reopened", "DONE", null, "2026-12-09T16:00:00.000Z"),
            outcome("task-reopened", "PARTIAL", "more to do", ENDED),
          ],
        }),
        windowFor(DAY),
        NOW,
      );

      // The count has to agree with the row beside it: the task reads PARTIAL,
      // so it is not one of the day's completions.
      expect(taskRow(summary, "task-reopened").outcome).toBe("PARTIAL");
      expect(summary.counts.completed).toBe(0);
    });
  });
});

/** The five statement shapes, read off the service's own narrowed interface. */
type FindUserArgs = Parameters<SummaryClient["user"]["findUnique"]>[0];
type FindPlanArgs = Parameters<SummaryClient["dailyPlan"]["findUnique"]>[0];
type FindSegmentsArgs = Parameters<
  SummaryClient["sessionSegment"]["findMany"]
>[0];
type FindSessionTasksArgs = Parameters<
  SummaryClient["sessionTask"]["findMany"]
>[0];
type CountDeferredArgs = Parameters<SummaryClient["task"]["count"]>[0];
type FindNarrativeArgs = Parameters<
  SummaryClient["daySummary"]["findUnique"]
>[0];
type UpsertNarrativeArgs = Parameters<SummaryClient["daySummary"]["upsert"]>[0];

/** The instant the harness's upsert reports, absent an override. */
const UPSERTED_AT = new Date("2026-12-09T23:30:00.000Z");

interface Harness {
  client: SummaryClient;
  users: FindUserArgs[];
  plans: FindPlanArgs[];
  segments: FindSegmentsArgs[];
  sessionTasks: FindSessionTasksArgs[];
  counts: CountDeferredArgs[];
  narratives: FindNarrativeArgs[];
  upserts: UpsertNarrativeArgs[];
  /** Every statement's arguments, for the "nobody else's id" sweep. */
  all: () => unknown[];
}

/**
 * A recording client double. It answers from the rows it was handed without
 * looking at the `where` — the filtering is Postgres's job, and the tests that
 * care about the scope assert the `where` itself. `timezone: null` is the row
 * being gone.
 */
function harness(
  options: {
    timezone?: string | null;
    rows?: Partial<DaySummaryRows>;
    /** The stored narrative row, if the day has one. */
    stored?: SummaryNarrativeRow | null;
    /** `updatedAt` the upsert stamps; defaults to `UPSERTED_AT`. */
    upsertedAt?: Date;
  } = {},
): Harness {
  const { timezone = "UTC", stored = null, upsertedAt = UPSERTED_AT } = options;
  const data = rows(options.rows);
  const users: FindUserArgs[] = [];
  const plans: FindPlanArgs[] = [];
  const segments: FindSegmentsArgs[] = [];
  const sessionTasks: FindSessionTasksArgs[] = [];
  const counts: CountDeferredArgs[] = [];
  const narratives: FindNarrativeArgs[] = [];
  const upserts: UpsertNarrativeArgs[] = [];

  const client: SummaryClient = {
    user: {
      findUnique: (args) => {
        users.push(args);

        return Promise.resolve(timezone === null ? null : { timezone });
      },
    },
    dailyPlan: {
      findUnique: (args) => {
        plans.push(args);

        return Promise.resolve(data.plan);
      },
    },
    sessionSegment: {
      findMany: (args) => {
        segments.push(args);

        return Promise.resolve(data.segments);
      },
    },
    sessionTask: {
      findMany: (args) => {
        sessionTasks.push(args);

        return Promise.resolve(data.sessionTasks);
      },
    },
    task: {
      count: (args) => {
        counts.push(args);

        return Promise.resolve(data.deferredCount);
      },
    },
    daySummary: {
      findUnique: (args) => {
        narratives.push(args);

        return Promise.resolve(stored);
      },
      upsert: (args) => {
        upserts.push(args);

        return Promise.resolve({
          narrative: args.create.narrative,
          updatedAt: upsertedAt,
        });
      },
    },
  };

  return {
    client,
    users,
    plans,
    segments,
    sessionTasks,
    counts,
    narratives,
    upserts,
    all: () => [
      ...users,
      ...plans,
      ...segments,
      ...sessionTasks,
      ...counts,
      ...narratives,
      ...upserts,
    ],
  };
}

describe("getDaySummary", () => {
  describe("the user scope", () => {
    it("carries the user on every one of its six statements", async () => {
      const h = harness();

      await getDaySummary(USER_ID, day(DAY), h.client);

      // One statement each, and the user named in all five. `SessionSegment`
      // and `SessionTask` have no `userId` column, so theirs has to reach the
      // user through the session — a `where` that lost that join would read
      // every user's rows.
      expect(h.users).toHaveLength(1);
      expect(h.users[0]?.where.id).toBe(USER_ID);
      expect(h.plans).toHaveLength(1);
      expect(h.plans[0]?.where.userId_date.userId).toBe(USER_ID);
      expect(h.segments).toHaveLength(1);
      expect(h.segments[0]?.where.session.userId).toBe(USER_ID);
      expect(h.sessionTasks).toHaveLength(1);
      expect(h.sessionTasks[0]?.where.session.userId).toBe(USER_ID);
      expect(h.counts).toHaveLength(1);
      expect(h.counts[0]?.where.userId).toBe(USER_ID);
      expect(h.narratives).toHaveLength(1);
      expect(h.narratives[0]?.where.userId_date.userId).toBe(USER_ID);
      // A read never writes.
      expect(h.upserts).toHaveLength(0);
    });

    it("names no other user anywhere in the five statements", async () => {
      const h = harness();

      await getDaySummary(USER_ID, day(DAY), h.client);

      const issued = JSON.stringify(h.all());
      expect(issued).toContain(USER_ID);
      expect(issued).not.toContain(OTHER_USER_ID);
      expect(db.reject).not.toHaveBeenCalled();
    });

    it("reports only this user's rows against a two-user table", async () => {
      // A row-backed double, so the scope is tested by what comes back rather
      // than only by the `where`: a statement that dropped the user would pick
      // up the other user's segment and outcome here.
      const ours = segment(
        "task-ours",
        "2026-12-09T15:00:00.000Z",
        "2026-12-09T15:30:00.000Z",
      );
      const theirs = segment(
        "task-theirs",
        "2026-12-09T16:00:00.000Z",
        "2026-12-09T17:00:00.000Z",
      );
      const segmentTable: { userId: string; row: SummarySegmentRow }[] = [
        { userId: USER_ID, row: ours },
        { userId: OTHER_USER_ID, row: theirs },
      ];
      const outcomeTable: { userId: string; row: SummarySessionTaskRow }[] = [
        {
          userId: USER_ID,
          row: outcome("task-ours", "DONE", null, "2026-12-09T15:30:00.000Z"),
        },
        {
          userId: OTHER_USER_ID,
          row: outcome(
            "task-theirs",
            "DONE",
            "theirs",
            "2026-12-09T17:00:00.000Z",
          ),
        },
      ];
      const deferredByUser: Record<string, number> = {
        [USER_ID]: 3,
        [OTHER_USER_ID]: 11,
      };
      const client: SummaryClient = {
        user: { findUnique: () => Promise.resolve({ timezone: ZONE }) },
        dailyPlan: {
          findUnique: ({ where }) =>
            Promise.resolve(
              where.userId_date.userId === USER_ID
                ? {
                    blocks: [
                      block(
                        "task-ours",
                        "2026-12-09T15:00:00.000Z",
                        "2026-12-09T15:45:00.000Z",
                      ),
                    ],
                  }
                : { blocks: [] },
            ),
        },
        sessionSegment: {
          findMany: ({ where }) =>
            Promise.resolve(
              segmentTable
                .filter((entry) => entry.userId === where.session.userId)
                .map((entry) => entry.row),
            ),
        },
        sessionTask: {
          findMany: ({ where }) =>
            Promise.resolve(
              outcomeTable
                .filter((entry) => entry.userId === where.session.userId)
                .map((entry) => entry.row),
            ),
        },
        task: {
          count: ({ where }) =>
            Promise.resolve(deferredByUser[where.userId] ?? 0),
        },
        daySummary: {
          findUnique: ({ where }) =>
            Promise.resolve(
              where.userId_date.userId === USER_ID
                ? { narrative: "ours", updatedAt: UPSERTED_AT }
                : { narrative: "theirs", updatedAt: UPSERTED_AT },
            ),
          upsert: () =>
            Promise.reject(new Error("a read must not write a narrative")),
        },
      };

      const summary = await getDaySummary(USER_ID, day(DAY), client);

      expect(summary.tasks.map((task) => task.taskId)).toEqual(["task-ours"]);
      expect(summary.totals).toEqual({ planned: 45, actual: 30, unplanned: 0 });
      expect(summary.counts).toEqual({ completed: 1, deferred: 3 });
      expect(summary.narrative).toBe("ours");
    });
  });

  describe("the statements themselves", () => {
    it("asks for the day's window, half-open and in the stored zone", async () => {
      const h = harness({ timezone: ZONE });

      await getDaySummary(USER_ID, day(DAY), h.client);

      // The two local midnights, from the zone in the user's row.
      const start = new Date("2026-12-09T06:00:00.000Z");
      const end = new Date("2026-12-10T06:00:00.000Z");
      expect(h.plans[0]?.where.userId_date.date).toEqual(day(DAY));
      // Overlap, not "started in the day": a segment running from 23:40 into
      // the small hours belongs to both days, and an open one has no end to
      // compare at all.
      expect(h.segments[0]?.where.startedAt).toEqual({ lt: end });
      expect(h.segments[0]?.where.OR).toEqual([
        { endedAt: null },
        { endedAt: { gt: start } },
      ]);
      // Outcomes come from the sessions that *ended* in the window, `[start,
      // end)` so midnight belongs to the day beginning.
      expect(h.sessionTasks[0]?.where.session.endedAt).toEqual({
        gte: start,
        lt: end,
      });
    });

    it("asks for 23 hours on a spring-forward day, not 24", async () => {
      const h = harness({ timezone: ZONE });

      await getDaySummary(USER_ID, day("2026-03-08"), h.client);

      // The clocks jump at 02:00 local, so this day's second midnight is 23
      // hours after its first. A window built as `start + 24h` would read an
      // hour of the 9th into the 8th.
      const start = new Date("2026-03-08T06:00:00.000Z");
      const end = new Date("2026-03-09T05:00:00.000Z");
      expect(h.segments[0]?.where.startedAt).toEqual({ lt: end });
      expect(h.segments[0]?.where.OR[1]).toEqual({ endedAt: { gt: start } });
      expect(h.sessionTasks[0]?.where.session.endedAt).toEqual({
        gte: start,
        lt: end,
      });
    });

    // F11: Santiago springs forward at midnight, so 2026-09-06 has no 00:00.
    // The day begins at the first instant that exists (04:00Z), not an hour
    // back inside the 5th.
    it("starts a day with no local midnight at its first instant, 23 hours long", async () => {
      const h = harness({ timezone: "America/Santiago" });

      await getDaySummary(USER_ID, day("2026-09-06"), h.client);

      const start = new Date("2026-09-06T04:00:00.000Z");
      const end = new Date("2026-09-07T03:00:00.000Z");
      expect(h.segments[0]?.where.startedAt).toEqual({ lt: end });
      expect(h.segments[0]?.where.OR[1]).toEqual({ endedAt: { gt: start } });
      expect(h.sessionTasks[0]?.where.session.endedAt).toEqual({
        gte: start,
        lt: end,
      });
    });

    it("ends the day before it at that same instant", async () => {
      const h = harness({ timezone: "America/Santiago" });

      await getDaySummary(USER_ID, day("2026-09-05"), h.client);

      // No gap and no overlap: the 5th ends where the 6th begins.
      const start = new Date("2026-09-05T04:00:00.000Z");
      const end = new Date("2026-09-06T04:00:00.000Z");
      expect(h.segments[0]?.where.startedAt).toEqual({ lt: end });
      expect(h.sessionTasks[0]?.where.session.endedAt).toEqual({
        gte: start,
        lt: end,
      });
    });

    it("asks for 25 hours on a fall-back day", async () => {
      const h = harness({ timezone: ZONE });

      await getDaySummary(USER_ID, day("2026-11-01"), h.client);

      const start = new Date("2026-11-01T05:00:00.000Z");
      const end = new Date("2026-11-02T06:00:00.000Z");
      expect(h.sessionTasks[0]?.where.session.endedAt).toEqual({
        gte: start,
        lt: end,
      });
    });

    it("counts carried-over work by status and defer count, not by day", async () => {
      const h = harness({ timezone: ZONE });

      await getDaySummary(USER_ID, day(DAY), h.client);

      // Whole-statement equality: a day bound added here would freeze the
      // count to the day being reviewed instead of reporting it as of now.
      expect(h.counts[0]).toEqual({
        where: {
          userId: USER_ID,
          status: { in: ["TODO", "IN_PROGRESS"] },
          deferCount: { gt: 0 },
        },
      });
    });

    it("joins each title rather than reading tasks per row", async () => {
      const h = harness({ timezone: ZONE });

      await getDaySummary(USER_ID, day(DAY), h.client);

      // One round of six statements — the five the numbers come from and the
      // narrative read — with the title in the select: a summary that fetched
      // titles per row would be an N+1 on the day's tasks.
      expect(h.plans[0]?.select.blocks.select.task).toEqual({
        select: { title: true },
      });
      expect(h.segments[0]?.select.task).toEqual({ select: { title: true } });
      expect(h.sessionTasks[0]?.select.task).toEqual({
        select: { title: true },
      });
      expect(h.all()).toHaveLength(6);
    });

    it("reads each segment's session for its planned end, still scoped by user", async () => {
      const h = harness({ timezone: ZONE });

      await getDaySummary(USER_ID, day(DAY), h.client);

      // Whole-select equality: the two columns the planned end is computed
      // from ride along with the segment, and nothing else of the session does.
      expect(h.segments[0]?.select).toEqual({
        taskId: true,
        startedAt: true,
        endedAt: true,
        task: { select: { title: true } },
        session: { select: { startedAt: true, plannedMin: true } },
      });
      // The bound is applied in the aggregate, not here: the `where` keeps its
      // user scope and gains no condition on the session's plan.
      expect(h.segments[0]?.where.session).toEqual({ userId: USER_ID });
    });

    it("applies the planned-end bound to what the read returns", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-12-09T23:00:00.000Z"));
      const h = harness({
        timezone: ZONE,
        rows: {
          // Monday's abandoned session, matched by Wednesday's read.
          segments: [
            segment("task-abandoned", "2026-12-07T15:00:00.000Z", null),
          ],
        },
      });

      const summary = await getDaySummary(USER_ID, day(DAY), h.client);

      expect(summary.tasks).toEqual([]);
      expect(summary.totals.actual).toBe(0);
    });
  });

  describe("the day it defaults to", () => {
    it("is the user's own local day, with the open segment clamped to now", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      // 23:00 on the 9th in Chicago, already the 10th in UTC.
      vi.setSystemTime(new Date("2026-12-10T05:00:00.000Z"));
      const h = harness({
        timezone: ZONE,
        rows: {
          segments: [segment("task-open", "2026-12-10T04:00:00.000Z", null)],
        },
      });

      const summary = await getDaySummary(USER_ID, undefined, h.client);

      expect(summary.date).toBe(DAY);
      expect(h.plans[0]?.where.userId_date.date).toEqual(day(DAY));
      // The hour from 22:00 local to the faked clock: one clock read picks the
      // day and clamps the segment, so the two cannot disagree.
      expect(taskRow(summary, "task-open").actualMin).toBe(60);
    });

    it("is the UTC day when the server's zone is the stored one", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-12-10T05:00:00.000Z"));
      const h = harness({ timezone: "UTC" });

      const summary = await getDaySummary(USER_ID, undefined, h.client);

      // The same instant, a different stored zone, a different day — the
      // counterpart that makes the case above about the zone.
      expect(summary.date).toBe("2026-12-10");
      expect(h.plans[0]?.where.userId_date.date).toEqual(day("2026-12-10"));
    });

    it("measures the day in UTC when the stored zone is unusable", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-12-10T05:00:00.000Z"));
      const h = harness({ timezone: "Mars/Olympus_Mons" });

      const summary = await getDaySummary(USER_ID, undefined, h.client);

      // A zone the database moved out from under must cost a day measured in
      // the wrong zone, not a failed request — and `Intl` must not throw out
      // of the window builder.
      expect(summary.date).toBe("2026-12-10");
      expect(h.segments[0]?.where.startedAt).toEqual({
        lt: new Date("2026-12-11T00:00:00.000Z"),
      });
      expect(errorSpy).toHaveBeenCalled();
      expect(errorSpy.mock.calls.flat().join(" ")).not.toContain("Olympus");
    });
  });

  describe("the edges of a read", () => {
    it("returns the empty shape for a day with nothing on it", async () => {
      const h = harness({ timezone: ZONE });

      const summary = await getDaySummary(USER_ID, day(DAY), h.client);

      // A quiet day is a summary, not a 404.
      expect(summary).toEqual({
        date: DAY,
        tasks: [],
        totals: { planned: 0, actual: 0, unplanned: 0 },
        counts: { completed: 0, deferred: 0 },
        narrative: null,
        narrativeUpdatedAt: null,
      });
    });

    it("throws without reading anything when the user row is gone", async () => {
      const h = harness({ timezone: null });

      await expect(getDaySummary(USER_ID, day(DAY), h.client)).rejects.toThrow(
        /user row is gone/,
      );

      // No zone means no window, so the other four statements must not run —
      // and the message names no user.
      expect(h.users).toHaveLength(1);
      expect(h.plans).toHaveLength(0);
      expect(h.segments).toHaveLength(0);
      expect(h.sessionTasks).toHaveLength(0);
      expect(h.counts).toHaveLength(0);
      expect(h.narratives).toHaveLength(0);
      const error = await getDaySummary(USER_ID, day(DAY), h.client).catch(
        (reason: unknown) => reason,
      );
      // Nothing in this process logs or reports user data, the id included.
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).not.toContain(USER_ID);
    });

    it("aggregates the rows the four reads came back with", async () => {
      const h = harness({
        timezone: ZONE,
        rows: {
          plan: {
            blocks: [
              block(
                "task-planned",
                "2026-12-09T15:00:00.000Z",
                "2026-12-09T16:00:00.000Z",
              ),
            ],
          },
          segments: [
            segment(
              "task-planned",
              "2026-12-09T15:05:00.000Z",
              "2026-12-09T15:50:00.000Z",
            ),
            segment(
              "task-walkup",
              "2026-12-10T05:40:00.000Z",
              "2026-12-10T06:20:00.000Z",
            ),
          ],
          sessionTasks: [
            outcome(
              "task-planned",
              "DONE",
              "merged",
              "2026-12-09T15:50:00.000Z",
            ),
          ],
          deferredCount: 4,
        },
      });

      const summary = await getDaySummary(USER_ID, day(DAY), h.client);

      // End to end through the real window: the walk-up's midnight-crossing
      // segment is clipped to its twenty in-day minutes.
      expect(summary).toEqual({
        date: DAY,
        tasks: [
          {
            taskId: "task-planned",
            title: "task-planned title",
            plannedMin: 60,
            actualMin: 45,
            outcome: "DONE",
            note: "merged",
          },
          {
            taskId: "task-walkup",
            title: "task-walkup title",
            plannedMin: 0,
            actualMin: 20,
            outcome: null,
            note: null,
          },
        ],
        totals: { planned: 60, actual: 65, unplanned: 20 },
        counts: { completed: 1, deferred: 4 },
        narrative: null,
        narrativeUpdatedAt: null,
      });
    });
  });
});

describe("getDaySummary's stored narrative", () => {
  it("is null, with a null timestamp, for a day nobody wrote up", async () => {
    const h = harness({ timezone: ZONE, stored: null });

    const summary = await getDaySummary(USER_ID, day(DAY), h.client);

    expect(summary.narrative).toBeNull();
    expect(summary.narrativeUpdatedAt).toBeNull();
  });

  it("returns the stored text and the instant it was last written", async () => {
    const h = harness({
      timezone: ZONE,
      stored: {
        narrative: "You planned two things.",
        updatedAt: new Date("2026-12-09T23:10:00.000Z"),
      },
    });

    const summary = await getDaySummary(USER_ID, day(DAY), h.client);

    expect(summary.narrative).toBe("You planned two things.");
    expect(summary.narrativeUpdatedAt).toBe("2026-12-09T23:10:00.000Z");
  });

  it("reads the row for the requested day, by the user-and-day composite", async () => {
    const h = harness({ timezone: ZONE });

    await getDaySummary(USER_ID, day("2026-12-07"), h.client);

    expect(h.narratives).toEqual([
      {
        where: {
          userId_date: { userId: USER_ID, date: day("2026-12-07") },
        },
        select: { narrative: true, updatedAt: true },
      },
    ]);
  });

  it("reads the row for the defaulted day, in the stored zone", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    // 23:00 on the 9th in Chicago, already the 10th in UTC.
    vi.setSystemTime(new Date("2026-12-10T05:00:00.000Z"));
    const h = harness({ timezone: ZONE });

    await getDaySummary(USER_ID, undefined, h.client);

    expect(h.narratives[0]?.where.userId_date.date).toEqual(day(DAY));
  });
});

describe("generateDayNarrative", () => {
  /** A day with one planned, worked, reported-on task. */
  const BUSY_DAY: Partial<DaySummaryRows> = {
    plan: {
      blocks: [
        block(
          "task-planned",
          "2026-12-09T15:00:00.000Z",
          "2026-12-09T16:00:00.000Z",
        ),
      ],
    },
    segments: [
      segment(
        "task-planned",
        "2026-12-09T15:05:00.000Z",
        "2026-12-09T15:50:00.000Z",
      ),
    ],
    sessionTasks: [
      outcome("task-planned", "DONE", "merged", "2026-12-09T15:50:00.000Z"),
    ],
    deferredCount: 2,
  };

  /** Noon on the 9th in Chicago: `DAY` is today. */
  const NOW = new Date("2026-12-09T18:00:00.000Z");

  function narrator(text = "You planned one thing and finished it.") {
    return vi.fn<(summary: unknown) => Promise<string>>(() =>
      Promise.resolve(text),
    );
  }

  function atNow(): void {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  }

  it("narrates the day's own summary, once, and stores what came back", async () => {
    atNow();
    const h = harness({ timezone: ZONE, rows: BUSY_DAY });
    const narrate = narrator();

    const result = await generateDayNarrative(
      USER_ID,
      day(DAY),
      h.client,
      narrate,
    );

    // The narrator's whole input is the summary `getDaySummary` derives from
    // the same rows — nothing else is read for it.
    expect(narrate).toHaveBeenCalledTimes(1);
    expect(narrate).toHaveBeenCalledWith({
      date: DAY,
      tasks: [
        {
          taskId: "task-planned",
          title: "task-planned title",
          plannedMin: 60,
          actualMin: 45,
          outcome: "DONE",
          note: "merged",
        },
      ],
      totals: { planned: 60, actual: 45, unplanned: 0 },
      counts: { completed: 1, deferred: 2 },
    });
    expect(h.upserts).toEqual([
      {
        where: { userId_date: { userId: USER_ID, date: day(DAY) } },
        create: {
          userId: USER_ID,
          date: day(DAY),
          narrative: "You planned one thing and finished it.",
        },
        update: { narrative: "You planned one thing and finished it." },
        select: { narrative: true, updatedAt: true },
      },
    ]);
    expect(result).toEqual({
      narrative: "You planned one thing and finished it.",
      narrativeUpdatedAt: UPSERTED_AT.toISOString(),
    });
  });

  it("does not read the stored narrative to write a new one", async () => {
    atNow();
    const h = harness({
      timezone: ZONE,
      rows: BUSY_DAY,
      stored: { narrative: "the old one", updatedAt: UPSERTED_AT },
    });

    await generateDayNarrative(USER_ID, day(DAY), h.client, narrator());

    expect(h.narratives).toHaveLength(0);
  });

  it("carries the user on every statement and names nobody else", async () => {
    atNow();
    const h = harness({ timezone: ZONE, rows: BUSY_DAY });

    await generateDayNarrative(USER_ID, day(DAY), h.client, narrator());

    expect(h.users[0]?.where.id).toBe(USER_ID);
    expect(h.plans[0]?.where.userId_date.userId).toBe(USER_ID);
    expect(h.segments[0]?.where.session.userId).toBe(USER_ID);
    expect(h.sessionTasks[0]?.where.session.userId).toBe(USER_ID);
    expect(h.counts[0]?.where.userId).toBe(USER_ID);
    expect(h.upserts[0]?.where.userId_date.userId).toBe(USER_ID);
    expect(h.upserts[0]?.create.userId).toBe(USER_ID);
    expect(JSON.stringify(h.all())).not.toContain(OTHER_USER_ID);
  });

  describe("a day after today", () => {
    it("is a 400 in the validator's shape, before any day read or Claude call", async () => {
      atNow();
      const h = harness({ timezone: ZONE, rows: BUSY_DAY });
      const narrate = narrator();

      const error = await generateDayNarrative(
        USER_ID,
        day("2026-12-10"),
        h.client,
        narrate,
      ).catch((reason: unknown) => reason);

      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).status).toBe(400);
      expect((error as AppError).message).toBe("Validation failed");
      expect((error as AppError).fields).toEqual({
        date: "Must be today or a past day",
      });
      expect(h.plans).toHaveLength(0);
      expect(narrate).not.toHaveBeenCalled();
      expect(h.upserts).toHaveLength(0);
    });

    it("is measured in the stored zone, not in UTC", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      // 23:00 on the 9th in Chicago; the 10th has begun in UTC but not here.
      vi.setSystemTime(new Date("2026-12-10T05:00:00.000Z"));
      const h = harness({ timezone: ZONE, rows: BUSY_DAY });
      const narrate = narrator();

      await expect(
        generateDayNarrative(USER_ID, day("2026-12-10"), h.client, narrate),
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        generateDayNarrative(USER_ID, day(DAY), h.client, narrate),
      ).resolves.toBeDefined();
    });

    it("allows a past day", async () => {
      atNow();
      const h = harness({ timezone: ZONE, rows: BUSY_DAY });

      await expect(
        generateDayNarrative(USER_ID, day("2026-12-01"), h.client, narrator()),
      ).resolves.toBeDefined();
      expect(h.upserts[0]?.where.userId_date.date).toEqual(day("2026-12-01"));
    });
  });

  describe("an empty day", () => {
    it("is a 409 with no Claude call and nothing stored", async () => {
      atNow();
      const h = harness({ timezone: ZONE, rows: { deferredCount: 4 } });
      const narrate = narrator();

      const error = await generateDayNarrative(
        USER_ID,
        day(DAY),
        h.client,
        narrate,
      ).catch((reason: unknown) => reason);

      // A carried-over count alone is not a day: nothing was planned or worked.
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).status).toBe(409);
      expect((error as AppError).message).toBe(
        "There's nothing on that day to write up.",
      );
      expect(narrate).not.toHaveBeenCalled();
      expect(h.upserts).toHaveLength(0);
    });

    it("writes up a day that was only planned", async () => {
      atNow();
      const h = harness({ timezone: ZONE, rows: { plan: BUSY_DAY.plan } });

      await expect(
        generateDayNarrative(USER_ID, day(DAY), h.client, narrator()),
      ).resolves.toBeDefined();
    });
  });

  it("stores nothing when the narrator fails, and passes its error through", async () => {
    atNow();
    const h = harness({ timezone: ZONE, rows: BUSY_DAY });
    const failure = new AppError(502, "upstream");
    const narrate = vi.fn(() => Promise.reject(failure));

    await expect(
      generateDayNarrative(USER_ID, day(DAY), h.client, narrate),
    ).rejects.toBe(failure);
    expect(h.upserts).toHaveLength(0);
  });

  it("throws without a Claude call when the user row is gone", async () => {
    const h = harness({ timezone: null });
    const narrate = narrator();

    await expect(
      generateDayNarrative(USER_ID, day(DAY), h.client, narrate),
    ).rejects.toThrow(/user row is gone/);
    expect(narrate).not.toHaveBeenCalled();
  });
});
