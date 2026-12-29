import type { TaskOutcome } from "./session.js";

/**
 * One task's row in the end-of-day summary. `plannedMin` is the task's share
 * of that day's plan (zero for a task worked on but never scheduled);
 * `actualMin` is segment time actually spent on it that day, computed, never
 * stored. `outcome`/`note` are the latest values recorded for this task by a
 * session that ended that day — `null` when no session covering this task
 * ended on the day, not when an outcome was recorded but came back empty.
 */
export interface DaySummaryTaskDto {
  taskId: string;
  title: string;
  plannedMin: number;
  actualMin: number;
  outcome: TaskOutcome | null;
  note: string | null;
}

/**
 * The end-of-day summary for one user-local calendar day: what was planned,
 * what was actually worked, and how the day's tasks landed.
 *
 * `date` is the day key, `YYYY-MM-DD`, same convention as `DayPlanDto.date` —
 * the user-local calendar day, not a UTC one, so it agrees with the plan and
 * session rows it was computed from.
 *
 * Every per-task `actualMin` (and so every total built from it) is segment
 * time clipped to that day's window: a segment that crosses midnight in the
 * user's zone only counts the part inside the day, and a still-open segment
 * (the session has not ended) is clamped to now if the summary's day is
 * today, or to the day's end if it is a past day being re-viewed.
 *
 * `outcome`/`note` on each task, and the `tasks` list itself, are read from
 * the `SessionTask` rows of sessions that *ended* that day — a session
 * spanning midnight reports on the day it ended, not the day it started.
 * When a task appears in more than one such session (worked, then resumed
 * later the same day), the later session's row wins wholesale: both fields
 * come from that latest `SessionTask`, so a later outcome recorded without a
 * fresh note leaves `note` null rather than carrying the earlier one forward.
 *
 * `totals.planned` is the sum of every block's minutes in that day's plan
 * (zero when the day has no stored plan). `totals.actual` is the sum of
 * every task's `actualMin`, planned or not. `totals.unplanned` is the actual
 * minutes spent on tasks that have no block in that day's plan — all of
 * `totals.actual` when the day was never planned at all.
 *
 * `counts.completed` is the number of distinct tasks with a `DONE` outcome
 * recorded that day. `counts.deferred` is the number of still-open tasks
 * whose `deferCount` is greater than zero *as of now* — a live count of
 * carried-over work, not a fact frozen to the day being reviewed, so a task
 * deferred again after the queried day raises this count on every later
 * summary that re-renders the same date.
 *
 * An empty day — nothing planned, nothing worked — is a valid summary, not a
 * missing one: `tasks` is `[]`, every total and count is `0`. Callers never
 * see a 404 for a day with no activity.
 *
 * `narrative` is the written account of the day, when one has been asked for
 * (`POST /api/summary/narrative`): plain text, never markup, stored rather
 * than derived, so it describes the day as the numbers stood when it was
 * written and does not move when they do. `narrativeUpdatedAt` is the ISO
 * instant it was last written. Both are `null` together until the first one.
 */
export interface DaySummaryDto {
  date: string;
  tasks: DaySummaryTaskDto[];
  totals: {
    planned: number;
    actual: number;
    unplanned: number;
  };
  counts: {
    completed: number;
    deferred: number;
  };
  narrative: string | null;
  narrativeUpdatedAt: string | null;
}

/** Body of `POST /api/summary/narrative`: the day to write up, `YYYY-MM-DD`. */
export interface WriteDayNarrativeInput {
  date: string;
}

/**
 * What `POST /api/summary/narrative` answers with: the text just stored for
 * the day and the instant it was stored — the same two values the next
 * `GET /api/summary` for that day carries.
 */
export interface DayNarrativeResponse {
  narrative: string;
  narrativeUpdatedAt: string;
}
