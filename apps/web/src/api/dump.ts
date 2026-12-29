// The brain-dump endpoints, behind the one fetch boundary: callers go through
// these functions rather than naming the paths themselves.
import type {
  DumpTodayResponse,
  ParsedTask,
  ParseDumpInput,
  ParseDumpResponse,
} from "@mise/shared";

import { apiFetch } from "./client";

/**
 * `POST /api/dump/parse` — the morning dump in, candidate tasks out. Nothing is
 * saved: the rows are the preview the user edits, and `bulkCreateTasks` is what
 * writes the ones they keep. Expect seconds, not milliseconds — the server
 * spends a Claude call on this.
 *
 * The envelope is unwrapped here (as in `getActiveSession`) so callers hold the
 * rows rather than a one-field object.
 *
 * Rejects with `ApiRequestError`: an empty or over-long dump is a `400`, and a
 * `429` is the per-user parse budget — stricter than the app-wide limiter, and
 * it refills in minutes.
 */
export async function parseDump(input: ParseDumpInput): Promise<ParsedTask[]> {
  const body = await apiFetch<ParseDumpResponse>("/dump/parse", {
    method: "POST",
    body: JSON.stringify(input),
  });

  return body.tasks;
}

/**
 * `GET /api/dump/today` — whether a brain-dump has been saved in the user's
 * local day, as the server measures it. Unwrapped like `parseDump`.
 */
export async function getDumpedToday(): Promise<boolean> {
  const body = await apiFetch<DumpTodayResponse>("/dump/today");

  return body.dumpedToday;
}
