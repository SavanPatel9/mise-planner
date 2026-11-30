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
