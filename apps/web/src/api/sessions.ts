// The session endpoints, behind the one fetch boundary: callers go through
// these functions rather than naming the paths themselves.
import type {
  ActiveSessionDto,
  AutoClosedSessionDto,
  EndedSessionDto,
  EndSessionInput,
  ExtendSessionInput,
  StartSessionInput,
  SwitchTaskInput,
} from "@mise/shared";

import { apiFetch } from "./client";

/**
 * `GET /api/sessions/active` — the running session, or `null` when none is
 * open. The server answers `204` for "none", which `apiFetch` already
 * resolves to `undefined`; this coerces that to `null` so callers get an
 * explicit absent value rather than `undefined`.
 */
export async function getActiveSession(): Promise<ActiveSessionDto | null> {
  const session = await apiFetch<ActiveSessionDto | undefined>(
    "/sessions/active",
  );
  return session ?? null;
}

/**
 * `GET /api/sessions/last-auto-closed` — the most recent ended session when it
 * was closed automatically, or `null` when there is nothing to report (the
 * server's `204`, coerced as above).
 */
export async function getLastAutoClosedSession(): Promise<AutoClosedSessionDto | null> {
  const session = await apiFetch<AutoClosedSessionDto | undefined>(
    "/sessions/last-auto-closed",
  );
  return session ?? null;
}

/**
 * `POST /api/sessions` — `201` with the new session, opened on the first of
 * `taskIds`. Rejects with `ApiRequestError`; a refused payload is a `400`
 * carrying per-field messages in `fields`.
 */
export function startSession(
  input: StartSessionInput,
): Promise<ActiveSessionDto> {
  return apiFetch<ActiveSessionDto>("/sessions", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

/**
 * `POST /api/sessions/:id/switch` — closes the open segment and starts one on
 * `taskId`, which must already be in the session. Responds `200` with the
 * whole session; a no-op switch to the task already open still returns `200`.
 */
export function switchTask(
  sessionId: string,
  input: SwitchTaskInput,
): Promise<ActiveSessionDto> {
  return apiFetch<ActiveSessionDto>(`/sessions/${sessionId}/switch`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

/**
 * `PATCH /api/sessions/:id` — `plannedMin` is the session's new **total**
 * length, not an increment; it must exceed the current value, which the
 * session service checks. Responds `200` with the updated session.
 */
export function extendSession(
  sessionId: string,
  input: ExtendSessionInput,
): Promise<ActiveSessionDto> {
  return apiFetch<ActiveSessionDto>(`/sessions/${sessionId}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

/**
 * `POST /api/sessions/:id/end` — records how each task went, closes the
 * session's clock, and responds `200` with the finished session (its full
 * segment list, not a single open one).
 */
export function endSession(
  sessionId: string,
  input: EndSessionInput,
): Promise<EndedSessionDto> {
  return apiFetch<EndedSessionDto>(`/sessions/${sessionId}/end`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}
