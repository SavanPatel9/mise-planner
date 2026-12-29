// Request validation for the summary endpoints. `.strictObject` as everywhere,
// so an unknown field is a 400 rather than a silently-dropped typo.
import type { WriteDayNarrativeInput } from "@mise/shared";
import { z } from "zod";

export const getSummaryQuerySchema = z.strictObject({
  // `YYYY-MM-DD`, the same day-key shape as `DaySummaryDto.date`; omitted
  // means "today" in the user's own zone, resolved inside `getDaySummary`
  // (which reads `User.timezone` anyway) — the route passes it through.
  date: z.iso.date().optional(),
});

export type GetSummaryQuery = z.infer<typeof getSummaryQuerySchema>;

export const writeNarrativeSchema = z.strictObject({
  // Required here, unlike the read: a write-up costs a Claude call, so the
  // client names the day it means rather than getting whichever day "today"
  // turned out to be. Whether that day is in the future is not decidable
  // without the stored zone — `generateDayNarrative` refuses it.
  date: z.iso.date(),
});

export type WriteNarrativeRequest = z.infer<typeof writeNarrativeSchema>;

/** See the note on `AssertAssignable` in `tasks.schema.ts`. */
type AssertAssignable<T extends U, U> = T;

export type _WriteNarrativeDriftGuard = [
  AssertAssignable<WriteNarrativeRequest, WriteDayNarrativeInput>,
  AssertAssignable<WriteDayNarrativeInput, WriteNarrativeRequest>,
  AssertAssignable<keyof WriteNarrativeRequest, keyof WriteDayNarrativeInput>,
  AssertAssignable<keyof WriteDayNarrativeInput, keyof WriteNarrativeRequest>,
];
