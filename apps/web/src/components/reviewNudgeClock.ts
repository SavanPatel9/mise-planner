/**
 * The local hour from which the shell asks whether the day is ready to
 * review. Savan's call (2026-12-29); not a setting.
 */
export const REVIEW_NUDGE_FROM_HOUR = 18;

/**
 * Whether it is evening in `timeZone` at `now`: the local hour there is at or
 * past `REVIEW_NUDGE_FROM_HOUR`. The local day rolls over at midnight, so
 * 00:00–17:59 is "not yet" and the answer needs no memory of yesterday.
 *
 * A predicate on the real clock rather than a timer set for 18:00: a tab left
 * in the background, a laptop that slept or a zone with a DST change cannot
 * make it early, late or twice.
 *
 * A zone this browser cannot resolve is never evening. `todayKey` measures
 * such a zone in UTC because the API does; here there is no server answer to
 * agree with, and a prompt at a guessed hour is worse than none.
 *
 * Its own module rather than `ReviewNudge.tsx` for the reason `timerClock.ts`
 * sits beside `Timer.tsx`: a non-component export there breaks fast refresh.
 */
export function isReviewEvening(now: Date, timeZone: string): boolean {
  let hour: number;
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour: "2-digit",
      // Midnight as 00, never 24, so the comparison below is the whole rule.
      hourCycle: "h23",
    }).formatToParts(now);
    hour = Number(parts.find((part) => part.type === "hour")?.value);
  } catch {
    return false;
  }

  return Number.isInteger(hour) && hour >= REVIEW_NUDGE_FROM_HOUR;
}
