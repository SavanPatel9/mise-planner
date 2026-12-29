import type { TaskPriority } from "./task.js";

/**
 * The preview shape: what the web UI shows and lets the user edit after a
 * brain-dump parse, before anything is saved. Rows map 1:1 to
 * `CreateTaskInput` (M5-T4) once the user confirms, but a null field here
 * means "omit this field" there — `project`, `estimateMin`, and `dueAt` are
 * optional on `CreateTaskInput`, not nullable, so a parse that found nothing
 * for one of them must drop the key rather than send `null`. The explicit
 * `null` is deliberate on this side: the preview UI needs something to bind
 * an empty field to, which an absent key can't give it.
 */
export interface ParsedTask {
  title: string;
  project: string | null;
  estimateMin: number | null;
  /**
   * 1–3, 1 = highest. The parser emits `2` when it cannot infer a priority
   * from the dump — a default, not a null — so this field is never nullable.
   */
  priority: TaskPriority;
  /**
   * `Z`-form ISO 8601 date-time string, the same shape `createTaskSchema`
   * accepts for `dueAt` (see `apps/api/src/routes/tasks.schema.ts`). `null`
   * when the dump gives no deadline.
   */
  dueAt: string | null;
}

/**
 * Payload for `POST /api/dump/parse`: the morning dump as typed, and nothing
 * else. The clock and the time zone the parser resolves "by Friday" against are
 * the server's own and the user's stored `timezone` — deliberately not fields
 * here, so a client cannot talk the prompt into a different day.
 */
export interface ParseDumpInput {
  text: string;
}

/**
 * Body of a successful `POST /api/dump/parse`. Nothing is persisted by that
 * request: these rows are the preview the user edits, and only the bulk-create
 * route (M5-T3) writes anything. An object root rather than a bare array, to
 * leave room for a sibling field later without changing the response shape.
 */
export interface ParseDumpResponse {
  tasks: ParsedTask[];
}

/**
 * Body of `GET /api/dump/today`: whether this user has saved a brain-dump in
 * their own local day (the stored zone's, not the browser's). It is what the
 * shell opens on — Capture when `false`. An object root for the same reason as
 * `ParseDumpResponse`.
 */
export interface DumpTodayResponse {
  dumpedToday: boolean;
}
