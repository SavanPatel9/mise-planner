/**
 * What the end-of-day summary needs before it can be read: minutes as a
 * duration a person would say out loud, an outcome as the word it was recorded
 * with, and the day-key arithmetic the date picker steps through.
 *
 * Its own module rather than `Summary.tsx`: a non-component export from a
 * `.tsx` component breaks fast refresh, the same reason `timerClock.ts` sits
 * beside `Timer.tsx`. Being plain functions is also what lets the formatting be
 * checked without rendering anything.
 */
import type { TaskOutcome } from "@mise/shared";

const MINUTES_PER_HOUR = 60;

/**
 * Minutes as a duration: `"1h 25m"`, `"25m"`, `"0m"`. Hours are only named once
 * there is an hour to name, and a whole number of them drops the minutes —
 * `"2h"`, not `"2h 0m"`.
 *
 * Zero is `"0m"` rather than `""`: a total of nothing is something the summary
 * says. Anything that is not a positive finite number reads as `"0m"` too —
 * `getDaySummary` sends whole, non-negative minutes, so there is no fractional
 * or negative duration to render, and `"0m"` beats `"NaNm"` if one ever lands.
 */
export function formatDuration(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes <= 0) {
    return "0m";
  }

  const whole = Math.round(minutes);
  const hours = Math.floor(whole / MINUTES_PER_HOUR);
  const rest = whole % MINUTES_PER_HOUR;

  if (hours === 0) {
    return `${String(rest)}m`;
  }
  if (rest === 0) {
    return `${String(hours)}h`;
  }
  return `${String(hours)}h ${String(rest)}m`;
}

/**
 * The three outcomes in the words `SessionEndDialog`'s own choices used, so a
 * day read back says what the user actually clicked.
 */
const OUTCOME_LABELS: Record<TaskOutcome, string> = {
  DONE: "Done",
  PARTIAL: "Partial",
  NOT_STARTED: "Not started",
};

/** No outcome recorded on the day: nothing to report, said as an em dash. */
const NO_OUTCOME = "—";

/**
 * A task's outcome as a label. `null` — no session covering the task ended that
 * day — is the em dash, which is not the same statement as "Not started": one
 * is "never came up", the other is an answer the user gave.
 */
export function outcomeLabel(outcome: TaskOutcome | null | undefined): string {
  return outcome === null || outcome === undefined
    ? NO_OUTCOME
    : OUTCOME_LABELS[outcome];
}

/** The zone the API measures a day in when the stored one is unusable. */
const FALLBACK_TIME_ZONE = "UTC";

/** The calendar day `now` falls on in `timeZone`, as a day key. */
function dayKeyIn(now: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const part = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((candidate) => candidate.type === type)?.value ?? "";

  return `${part("year")}-${part("month")}-${part("day")}`;
}

/**
 * Today as the `YYYY-MM-DD` day key the summary endpoint takes.
 *
 * With a `timeZone` — the user's stored one — it is the day the *server*
 * calls today, which is the day its summaries, plans and rollover are cut by.
 * The browser's own day is a different one whenever the browser sits in
 * another zone on the far side of a midnight. A stored zone this browser
 * cannot resolve is measured in UTC, the same fallback the API applies
 * (`resolvableZoneOrDefault`), so the two still agree.
 *
 * Without one it is the browser's own day, built from the local date parts
 * rather than `toISOString().slice(0, 10)`, which is the UTC day and so names
 * tomorrow in the evening east of UTC and yesterday in the morning west of it.
 */
export function todayKey(now: Date = new Date(), timeZone?: string): string {
  if (timeZone !== undefined) {
    try {
      return dayKeyIn(now, timeZone);
    } catch {
      return dayKeyIn(now, FALLBACK_TIME_ZONE);
    }
  }

  const pad = (value: number) => String(value).padStart(2, "0");
  return `${String(now.getFullYear())}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** `YYYY-MM-DD`, the day-key shape `DaySummaryDto.date` is written in. */
const DAY_KEY = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * The day `days` from `date`, as a day key: `-1` is the day before, `1` the day
 * after. The step runs at UTC midnight, where every day is exactly 24 hours, so
 * crossing a DST boundary cannot land on the same day twice or skip one — a day
 * key is a calendar day, and doing this arithmetic on a local `Date` would make
 * the answer depend on the zone reading it.
 *
 * A string that is not a day key comes back unchanged: there is no day to step
 * from, and a throw here would take the screen down over a date input.
 */
export function shiftDayKey(date: string, days: number): string {
  const match = DAY_KEY.exec(date);
  if (match === null) {
    return date;
  }

  // Out-of-range parts roll over, which is the whole point: the last of a month
  // steps into the first of the next, and 31 December into 1 January.
  const shifted = new Date(
    Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + days),
  );
  return shifted.toISOString().slice(0, 10);
}
