// The end-of-day summary endpoint, behind the one fetch boundary: callers go
// through this function rather than naming the path themselves.
import type { DaySummaryDto } from "@mise/shared";

import { apiFetch } from "./client";

/**
 * `GET /api/summary?date=YYYY-MM-DD` — one day's summary, as of now. Always a
 * `200`, so there is no absent value to coerce the way `getTodayPlan` does with
 * its `204`: a day with nothing planned and nothing worked answers with the
 * empty-but-valid summary `DaySummaryDto` documents.
 *
 * The day is always named rather than left to the route's "today in the user's
 * own zone" default, because the screen's picker is what decides which day is
 * being read.
 */
export function getDaySummary(date: string): Promise<DaySummaryDto> {
  return apiFetch<DaySummaryDto>(`/summary?date=${encodeURIComponent(date)}`);
}
