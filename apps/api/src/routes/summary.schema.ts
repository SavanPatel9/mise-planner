// Request validation for the summary endpoint. `.strictObject` as everywhere,
// so an unknown field is a 400 rather than a silently-dropped typo.
import { z } from "zod";

export const getSummaryQuerySchema = z.strictObject({
  // `YYYY-MM-DD`, the same day-key shape as `DaySummaryDto.date`; omitted
  // means "today" in the user's own zone, resolved inside `getDaySummary`
  // (which reads `User.timezone` anyway) — the route passes it through.
  date: z.iso.date().optional(),
});

export type GetSummaryQuery = z.infer<typeof getSummaryQuerySchema>;
