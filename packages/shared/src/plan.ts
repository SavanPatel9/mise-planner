import type { Task, TaskPriority, TaskStatus } from "./task.js";

/**
 * One time-boxed slot in a day's plan, as the API returns it. `title`,
 * `project`, `estimateMin` and `priority` are read off the task row at read time
 * and carried here so the timeline renders without a second round trip — the
 * same arrangement, and the same caveat, as `SessionTaskDto`: `PlanBlock` stores
 * no snapshot columns, so an edit made elsewhere shows up on the next read.
 *
 * `status` is the task's current status, read the same way. A block outlives
 * its task being closed — finished in a session, or dropped while planned — so
 * the timeline needs it to tell a block that can still be started from one
 * that cannot.
 *
 * `scheduledStart`/`scheduledEnd` are instants (ISO strings, never `Date` — the
 * DTO is JSON), while `sortOrder` is the plan's own ordering: the two agree on a
 * freshly generated plan, and a block whose times were edited by hand keeps the
 * position it was planned in until the next re-plan.
 */
export interface PlanBlockDto {
  id: string;
  taskId: string;
  title: string;
  project: string | null;
  estimateMin: number | null;
  priority: TaskPriority;
  status: TaskStatus;
  scheduledStart: string;
  scheduledEnd: string;
  sortOrder: number;
}

/**
 * A stretch of the day the user's calendar already claims — context the timeline
 * draws the plan against, not something Mise schedules into. Half-open, like the
 * intervals `services/googleCalendar.ts` computes it from: `start` inclusive,
 * `end` exclusive.
 */
export interface BusyIntervalDto {
  start: string;
  end: string;
}

/**
 * One day's plan: the blocks that were scheduled, the calendar time they were
 * fitted around, and the tasks that did not fit.
 *
 * `date` is the day key, rendered `YYYY-MM-DD`. `DailyPlan.date` is a
 * `@db.Date` — no time, no zone — which Prisma reads and writes as the UTC
 * midnight standing for that date, so the string is that date and carries no
 * instant.
 *
 * `overflow` is computed, never persisted: the schema has no column for it by
 * design, because "what did not fit" is a fact about the open tasks and the
 * blocks at read time, and storing it would let the two disagree. `busy` is the
 * same kind of thing — it belongs to Google Calendar, not to Mise — so a plan
 * read back later reports `[]` rather than a stale copy; only the response that
 * generated the plan carries it.
 */
export interface DayPlanDto {
  id: string;
  date: string;
  blocks: PlanBlockDto[];
  busy: BusyIntervalDto[];
  overflow: Task[];
}

/**
 * `PATCH /api/plan/blocks/:id` body: a hand-edit to one stored block, every
 * field optional so a caller sends only what it's changing.
 *
 * `scheduledStart`/`scheduledEnd` are ISO strings, both-or-neither per
 * `updatePlanBlockSchema` (`apps/api/src/routes/plan.schema.ts`) — the API
 * rejects a request naming one without the other, since a lone time could
 * invert a block's slot against whichever value is still on the row.
 */
export interface UpdatePlanBlockInput {
  scheduledStart?: string;
  scheduledEnd?: string;
  sortOrder?: number;
}
