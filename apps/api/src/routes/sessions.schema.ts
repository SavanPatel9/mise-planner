// Request validation for the session endpoints. `.strictObject` as everywhere,
// so an unknown field is a 400 rather than a silently-dropped typo; the
// `AssertAssignable` guards at the bottom are the compile-time half of the
// contract, exactly as in `tasks.schema.ts`.
import type {
  EndSessionInput,
  ExtendSessionInput,
  StartSessionInput,
  SwitchTaskInput,
  TaskOutcome,
} from "@mise/shared";
import { z } from "zod";

import { idSchema } from "./id.schema.js";

/** Mirrors `TaskOutcome` in `@mise/shared`; kept as a literal array so `z.enum` can use it. */
const TASK_OUTCOME_VALUES = [
  "DONE",
  "PARTIAL",
  "NOT_STARTED",
] as const satisfies readonly TaskOutcome[];

/**
 * A session is minutes of focus, so one minute is the floor and ten hours the
 * ceiling — longer than any day's sitting, and the presets (25/50/90) and an
 * extended total both sit well inside it. The upper bound is also what keeps
 * the value safely within the Postgres `int4` the column is: same lesson as
 * `estimateMin` in `tasks.schema.ts`, except a session has a real-world
 * ceiling worth stating, where an estimate only needed `z.int32()`.
 */
const PLANNED_MIN_MIN = 1;
const PLANNED_MIN_MAX = 600;

/** A note is free text shown at the start of the next session, not a blob store. */
const SESSION_NOTE_MAX_LENGTH = 2000;

/** The one message a repeated task in a session request answers with. */
const DUPLICATE_TASK_MESSAGE = "Each task may appear only once";

/**
 * A session realistically holds a handful of tasks, so 20 is generous
 * headroom, not a working ceiling. It exists to keep express.json()'s 100kb
 * default from admitting tens of thousands of one-char ids that all pass the
 * charset and dedupe checks above, only to become a giant transaction once
 * the service layer writes them.
 */
const SESSION_TASKS_MAX = 20;

const plannedMinSchema = z.int().min(PLANNED_MIN_MIN).max(PLANNED_MIN_MAX);

// Trims first, then requires a non-empty result, as the task strings do, so a
// whitespace-only note is rejected rather than stored as "" and shown back next
// session as an empty "where I left off".
const noteSchema = z.string().trim().min(1).max(SESSION_NOTE_MAX_LENGTH);

/**
 * A task id repeated in one request is not a preference to tolerate:
 * `SessionTask` is keyed `@@id([sessionId, taskId])`, so the second entry can
 * only collide on insert (a 500) or quietly collapse into the first, depending
 * on how the service writes it. Neither is an answer to a nonsense request, so
 * it dies at the boundary. The issue carries the array's own path, so the
 * validate middleware files the message under `taskIds` / `tasks` rather than
 * `ROOT_FIELD_KEY` — it is one field that is wrong, not the whole body.
 */
function hasUniqueIds(ids: readonly string[]): boolean {
  return new Set(ids).size === ids.length;
}

export const startSessionSchema = z.strictObject({
  plannedMin: plannedMinSchema,
  // At least one task: a session with nothing in it has no first segment to
  // open and nothing for the timer to be about.
  taskIds: z
    .array(idSchema)
    .min(1)
    .max(SESSION_TASKS_MAX)
    .refine(hasUniqueIds, { message: DUPLICATE_TASK_MESSAGE }),
});

export const switchTaskSchema = z.strictObject({
  taskId: idSchema,
});

/**
 * `plannedMin` here is the new *total* length, not an increment — see
 * `ExtendSessionInput` in `@mise/shared`. Bounded exactly as the start value,
 * because it replaces it. That it must *exceed* the current `plannedMin` is not
 * a check this schema can make: it can only see the request, and the current
 * value lives in the row, so the session service owns that rejection.
 */
export const extendSessionSchema = z.strictObject({
  plannedMin: plannedMinSchema,
});

export const endSessionSchema = z.strictObject({
  // Every task in the session is expected to come back with an outcome, so the
  // list is non-empty; `outcome` is required per entry (that is the point of
  // the request) and `note` is the optional half.
  tasks: z
    .array(
      z.strictObject({
        taskId: idSchema,
        outcome: z.enum(TASK_OUTCOME_VALUES),
        note: noteSchema.optional(),
      }),
    )
    .min(1)
    .max(SESSION_TASKS_MAX)
    .refine((tasks) => hasUniqueIds(tasks.map((task) => task.taskId)), {
      message: DUPLICATE_TASK_MESSAGE,
    }),
});

export const sessionIdParamsSchema = z.strictObject({
  id: idSchema,
});

export type StartSessionRequest = z.infer<typeof startSessionSchema>;
export type SwitchTaskRequest = z.infer<typeof switchTaskSchema>;
export type ExtendSessionRequest = z.infer<typeof extendSessionSchema>;
export type EndSessionRequest = z.infer<typeof endSessionSchema>;
export type SessionIdParams = z.infer<typeof sessionIdParamsSchema>;

/** See the note on `AssertAssignable` in `tasks.schema.ts`. */
type AssertAssignable<T extends U, U> = T;

export type _StartSessionDriftGuard = [
  AssertAssignable<StartSessionRequest, StartSessionInput>,
  AssertAssignable<StartSessionInput, StartSessionRequest>,
  AssertAssignable<keyof StartSessionRequest, keyof StartSessionInput>,
  AssertAssignable<keyof StartSessionInput, keyof StartSessionRequest>,
];

export type _SwitchTaskDriftGuard = [
  AssertAssignable<SwitchTaskRequest, SwitchTaskInput>,
  AssertAssignable<SwitchTaskInput, SwitchTaskRequest>,
  AssertAssignable<keyof SwitchTaskRequest, keyof SwitchTaskInput>,
  AssertAssignable<keyof SwitchTaskInput, keyof SwitchTaskRequest>,
];

export type _ExtendSessionDriftGuard = [
  AssertAssignable<ExtendSessionRequest, ExtendSessionInput>,
  AssertAssignable<ExtendSessionInput, ExtendSessionRequest>,
  AssertAssignable<keyof ExtendSessionRequest, keyof ExtendSessionInput>,
  AssertAssignable<keyof ExtendSessionInput, keyof ExtendSessionRequest>,
];

/*
 * The nested guards are the point of the last two pairs: the `keyof` comparison
 * above reaches the body's own keys only (`tasks`), so the per-task shape —
 * where the outcome and the note actually live — is pinned by comparing the
 * array element types the same four ways.
 */
export type _EndSessionDriftGuard = [
  AssertAssignable<EndSessionRequest, EndSessionInput>,
  AssertAssignable<EndSessionInput, EndSessionRequest>,
  AssertAssignable<keyof EndSessionRequest, keyof EndSessionInput>,
  AssertAssignable<keyof EndSessionInput, keyof EndSessionRequest>,
  AssertAssignable<
    keyof EndSessionRequest["tasks"][number],
    keyof EndSessionInput["tasks"][number]
  >,
  AssertAssignable<
    keyof EndSessionInput["tasks"][number],
    keyof EndSessionRequest["tasks"][number]
  >,
];
