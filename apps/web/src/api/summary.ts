// The end-of-day summary endpoints, behind the one fetch boundary: callers go
// through these functions rather than naming the paths themselves.
import type {
  DayNarrativeResponse,
  DaySummaryDto,
  WriteDayNarrativeInput,
} from "@mise/shared";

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

/**
 * `POST /api/summary/narrative` — has the day written up and stored, and
 * answers with the text and the instant it was stored. Slow: one Claude call,
 * several seconds. Refusals arrive as `ApiRequestError`: `409` for a day with
 * nothing on it, `429` from the route's own budget, `503`/`502` when Claude
 * could not answer.
 */
export function writeDayNarrative(date: string): Promise<DayNarrativeResponse> {
  const body: WriteDayNarrativeInput = { date };
  return apiFetch<DayNarrativeResponse>("/summary/narrative", {
    method: "POST",
    body: JSON.stringify(body),
  });
}
