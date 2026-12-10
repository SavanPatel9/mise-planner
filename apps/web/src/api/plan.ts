// The day-plan endpoints, behind the one fetch boundary: callers go through
// these functions rather than naming the paths themselves.
import type {
  DayPlanDto,
  PlanBlockDto,
  UpdatePlanBlockInput,
} from "@mise/shared";

import { apiFetch } from "./client";

/**
 * `GET /api/plan/today` — today's stored plan, or `null` when the day has
 * not been planned yet. The server answers `204` for "not planned", which
 * `apiFetch` already resolves to `undefined`; this coerces that to `null` so
 * callers get an explicit absent value rather than `undefined`.
 */
export async function getTodayPlan(): Promise<DayPlanDto | null> {
  const plan = await apiFetch<DayPlanDto | undefined>("/plan/today");
  return plan ?? null;
}

/**
 * `POST /api/plan/today` — (re)plans today against the calendar and
 * responds `200` with the resulting plan, not `201`: planning the same day
 * twice replaces the stored plan rather than creating a second one.
 */
export function planToday(): Promise<DayPlanDto> {
  return apiFetch<DayPlanDto>("/plan/today", { method: "POST" });
}

/**
 * `PATCH /api/plan/blocks/:id` — a hand-edit to one stored block. Responds
 * `200` with the updated block. `scheduledStart`/`scheduledEnd` must be sent
 * together or not at all, as `UpdatePlanBlockInput` documents.
 */
export function updatePlanBlock(
  id: string,
  input: UpdatePlanBlockInput,
): Promise<PlanBlockDto> {
  return apiFetch<PlanBlockDto>(`/plan/blocks/${id}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
}
