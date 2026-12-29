/**
 * What the evening review prompt remembers, shared by the shell (which asks)
 * and the Summary screen (which answers): the day the Summary was last opened
 * on, and the day the prompt was last dismissed on.
 *
 * `localStorage`, one fixed key each, holding only a `YYYY-MM-DD` day key —
 * so nothing accumulates, a new day simply does not match, and there is no
 * personal data in either. Every access is wrapped whole, the
 * `window.localStorage` read included: the getter itself throws where storage
 * is blocked, and a prompt that cannot remember is still a working prompt.
 */
export const REVIEWED_DAY_KEY = "mise:review-nudge:reviewed-day";
export const DISMISSED_DAY_KEY = "mise:review-nudge:dismissed-day";

function holdsDay(key: string, day: string): boolean {
  try {
    return window.localStorage.getItem(key) === day;
  } catch {
    return false;
  }
}

/** Whether the write landed; a caller with a fallback needs to know. */
function writeDay(key: string, day: string): boolean {
  try {
    window.localStorage.setItem(key, day);
    return true;
  } catch {
    return false;
  }
}

/** Whether `day`'s Summary has been opened in this browser. */
export function isDayReviewed(day: string): boolean {
  return holdsDay(REVIEWED_DAY_KEY, day);
}

export function markDayReviewed(day: string): boolean {
  return writeDay(REVIEWED_DAY_KEY, day);
}

/** Whether the prompt was dismissed on `day` in this browser. */
export function isDayDismissed(day: string): boolean {
  return holdsDay(DISMISSED_DAY_KEY, day);
}

export function markDayDismissed(day: string): boolean {
  return writeDay(DISMISSED_DAY_KEY, day);
}
