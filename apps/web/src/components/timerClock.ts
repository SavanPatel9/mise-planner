/**
 * Milliseconds left on a segment that began at `startedAt` and runs
 * `plannedMin` minutes, as of `now`; negative once the bell has passed.
 *
 * The single source of countdown truth. Nothing anywhere stores or decrements
 * a remaining value, so a reload, a throttled tab, or a closed lid cannot
 * drift the clock — the next render recomputes it from the server's timestamp.
 *
 * Its own module rather than `Timer.tsx`: a non-component export there breaks
 * fast refresh, the same reason `authContext.ts` sits beside `AuthProvider`.
 */
export function remainingMs(
  startedAt: string,
  plannedMin: number,
  now: number,
): number {
  return Date.parse(startedAt) + plannedMin * 60_000 - now;
}
