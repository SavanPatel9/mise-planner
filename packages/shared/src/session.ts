import type { TaskPriority } from "./task.js";

/**
 * Mirrors `TaskOutcome` in `apps/db/prisma/schema.prisma` exactly. Same
 * hand-sync caveat as `TaskStatus` in `task.ts`: the web app has no path to the
 * Prisma client, so this union is kept in step with the enum by hand.
 */
export type TaskOutcome = "DONE" | "PARTIAL" | "NOT_STARTED";

/**
 * One task inside a session, as the API returns it. `title`, `project`,
 * `estimateMin` and `priority` are read from the task row and carried here so
 * the timer screen renders a session without a second round trip for the tasks
 * in it — they are the task's values at read time, not a copy frozen at session
 * start (`SessionTask` stores no snapshot columns), so an edit made elsewhere
 * shows up on the next read.
 *
 * `outcome` and `note` are `null` for the whole life of a running session: both
 * are recorded once, at end. `lastNote` is the other direction — the most
 * recent *prior* session's note for this task ("where I left off"), or `null`
 * when the task has never been in an ended session.
 */
export interface SessionTaskDto {
  taskId: string;
  title: string;
  project: string | null;
  estimateMin: number | null;
  priority: TaskPriority;
  outcome: TaskOutcome | null;
  note: string | null;
  lastNote: string | null;
}

/**
 * A stretch of time actually spent on one task. `endedAt` is `null` for the one
 * open segment of a running session — the clock the client counts up from — and
 * set for every segment of an ended one.
 */
export interface SessionSegmentDto {
  id: string;
  taskId: string;
  startedAt: string;
  endedAt: string | null;
}

/**
 * The open session, as `GET /api/sessions/active` returns it: enough to rebuild
 * the timer from scratch after a refresh. `startedAt` and `plannedMin` are the
 * server's, never the client's — the countdown is computed from them rather
 * than kept ticking in memory, so a reload or a slept tab cannot drift.
 *
 * `openSegment` is `null` only in the window between an end request closing the
 * last segment and the session leaving "active" at all; a running session
 * always has exactly one.
 */
export interface ActiveSessionDto {
  id: string;
  plannedMin: number;
  startedAt: string;
  tasks: SessionTaskDto[];
  openSegment: SessionSegmentDto | null;
}

/**
 * A finished session, as the end route returns it. `endedAt` is non-null — that
 * is what distinguishes it from `ActiveSessionDto` — and `segments` is the full
 * list rather than a single open one, because the end-of-day summary reads time
 * per task off it.
 */
export interface EndedSessionDto {
  id: string;
  plannedMin: number;
  startedAt: string;
  endedAt: string;
  tasks: SessionTaskDto[];
  segments: SessionSegmentDto[];
}

/**
 * The user's most recent ended session, as `GET /api/sessions/last-auto-closed`
 * returns it — and only when the daily rollover closed it rather than the user
 * (every one of its tasks is without an outcome). It is a notice and nothing
 * more: enough to say which session it was and when it was recorded as ending,
 * with none of the fields an edit would need.
 *
 * `title` is the task's value at read time, as in `SessionTaskDto`, and a task
 * dropped since is still named.
 */
export interface AutoClosedSessionDto {
  id: string;
  plannedMin: number;
  startedAt: string;
  endedAt: string;
  tasks: Array<{ taskId: string; title: string }>;
}

/**
 * Payload for `POST /api/sessions`. `plannedMin` is the length the user picked
 * (25/50/90 are the presets, any positive value is allowed); `taskIds` is the
 * tasks to work through, in the order they were chosen, and the first of them
 * is where the session's first segment opens.
 */
export interface StartSessionInput {
  plannedMin: number;
  taskIds: string[];
}

/**
 * Payload for `POST /api/sessions/:id/switch` — the task the clock moves to.
 * Which session it belongs to comes from the path, and the task must already be
 * one of the session's: switching is a move between its tasks, not a way to add
 * one mid-session.
 */
export interface SwitchTaskInput {
  taskId: string;
}

/**
 * Payload for the extend route. `plannedMin` is the new **total** length of the
 * session, not an increment to add — the client sends what the timer should read
 * in full, so a retried request cannot stack a second extension.
 *
 * It must exceed the session's current `plannedMin`; that check lives in the
 * session service, which is the only place that can see the current value.
 */
export interface ExtendSessionInput {
  plannedMin: number;
}

/**
 * Payload for `POST /api/sessions/:id/end`: how each task in the session
 * finished, plus an optional "where I left off" note that the next session
 * showing that task reads back as `lastNote`.
 */
export interface EndSessionInput {
  tasks: Array<{ taskId: string; outcome: TaskOutcome; note?: string }>;
}
