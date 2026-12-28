/**
 * How long the clock may sit on one task before the screen asks whether it is
 * still the right one. Savan's call (2026-12-28); not a setting.
 */
export const SWITCH_NUDGE_AFTER_MS = 15 * 60_000;

/**
 * Whether the "still on this?" prompt is due, as of `now`.
 *
 * Derived the way `remainingMs` derives the countdown: from the open segment's
 * server `startedAt`, never from a counter. A reload or a tab left in the
 * background therefore cannot lose the prompt, and since this is a predicate
 * rather than an event, it cannot fire twice either.
 *
 * `acknowledgedAt` is the moment the user last said "yes, still on it" for
 * this same segment, or `null`: the wait then runs from whichever is later.
 * An unparseable `startedAt` is never due.
 *
 * Its own module rather than `SwitchNudge.tsx` for the reason `timerClock.ts`
 * sits beside `Timer.tsx`: a non-component export there breaks fast refresh.
 */
export function switchNudgeDue(
  segmentStartedAt: string,
  acknowledgedAt: number | null,
  now: number,
): boolean {
  const started = Date.parse(segmentStartedAt);
  const since =
    acknowledgedAt === null ? started : Math.max(started, acknowledgedAt);

  return now - since >= SWITCH_NUDGE_AFTER_MS;
}
