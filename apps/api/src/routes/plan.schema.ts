// Request validation for the plan endpoints. `.strictObject` as everywhere,
// so an unknown field is a 400 rather than a silently-dropped typo.
import { z } from "zod";

import { idSchema } from "./id.schema.js";

// Default `z.iso.datetime()` options accept only the `Z` form, as in
// `tasks.schema.ts` — the same shape `Date#toISOString()` produces, which is
// how `scheduledStart`/`scheduledEnd` leave the API on the way out.
const scheduledTimeSchema = z.iso.datetime();

// `int32`, not `int`: the column is a Postgres int4, same reasoning as
// `estimateMinSchema` in `tasks.schema.ts`. Zero is a valid position (the
// first block of the day), so `nonnegative` rather than `positive`.
const sortOrderSchema = z.int32().nonnegative();

/** The one message a patch naming no known field answers with. */
const UPDATE_EMPTY_MESSAGE = "Provide at least one field to update";

/**
 * A lone time is a client bug, not a half-edit to apply: the two columns
 * together are what makes a block's slot, and writing only one could invert
 * it against whichever value is still on the row (gate-1 decision — both
 * times are required together so a single field can never flip a stored
 * block's start past its own end, or vice versa).
 */
const TIMES_TOGETHER_MESSAGE =
  "scheduledStart and scheduledEnd must be sent together";

const END_AFTER_START_MESSAGE = "scheduledEnd must be after scheduledStart";

export const updatePlanBlockSchema = z
  .strictObject({
    scheduledStart: scheduledTimeSchema.optional(),
    scheduledEnd: scheduledTimeSchema.optional(),
    sortOrder: sortOrderSchema.optional(),
  })
  // An update naming no field is a client bug, exactly as in
  // `updateTaskSchema`: Prisma still issues (and counts) the `UPDATE` for an
  // empty `data` — `@updatedAt` alone gives it a column to touch — so without
  // this refine a no-op patch would read back as a successful 200 that
  // changed nothing, rather than the 400 a client that sent no field should
  // get.
  .refine(
    (update) => Object.values(update).some((value) => value !== undefined),
    { message: UPDATE_EMPTY_MESSAGE },
  )
  .refine(
    (update) =>
      (update.scheduledStart === undefined) ===
      (update.scheduledEnd === undefined),
    { message: TIMES_TOGETHER_MESSAGE },
  )
  // Only reached once both times are present (or both absent, where there is
  // nothing to compare).
  .refine(
    (update) =>
      update.scheduledStart === undefined ||
      update.scheduledEnd === undefined ||
      new Date(update.scheduledEnd).getTime() >
        new Date(update.scheduledStart).getTime(),
    { message: END_AFTER_START_MESSAGE },
  );

export const planBlockIdParamsSchema = z.strictObject({
  id: idSchema,
});

export type UpdatePlanBlockRequest = z.infer<typeof updatePlanBlockSchema>;
export type PlanBlockIdParams = z.infer<typeof planBlockIdParamsSchema>;
