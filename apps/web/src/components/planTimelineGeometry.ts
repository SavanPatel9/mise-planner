/**
 * The arithmetic behind the day-plan timeline: the window the day is drawn
 * inside, an interval's position within it, and the conversions at the edges of
 * a block's time edit.
 *
 * Its own module rather than `PlanTimeline.tsx`: a non-component export from a
 * `.tsx` component breaks fast refresh, the same reason `timerClock.ts` sits
 * beside `Timer.tsx`. Being plain functions is also what lets the geometry be
 * checked without rendering anything.
 *
 * Everything here works in the browser's local zone, because that is the zone
 * the user reads the day in; the wire format is ISO instants throughout.
 */
import type { BusyIntervalDto, DayPlanDto, PlanBlockDto } from "@mise/shared";

/**
 * The window a plan with nothing in it is drawn inside, mirrored from
 * `WORK_DAY_START_HOUR`/`WORK_DAY_END_HOUR` in
 * `apps/api/src/services/googleCalendar.ts` — the hours the planner fits blocks
 * into, so an empty day shows the same stretch the next plan will land in.
 * Mirrored rather than imported: the web app has no path to `apps/api`, and
 * only `@mise/shared` crosses between them.
 */
export const FALLBACK_START_HOUR = 8;
export const FALLBACK_END_HOUR = 22;

const MS_PER_HOUR = 3_600_000;

/**
 * The stretch of the day the timeline spans, as epoch milliseconds: `startMs`
 * where it opens, `endMs` where it closes. Hour-aligned in local time, so the
 * window reads as whole clock hours whatever the plan's own edges are.
 */
export interface TimelineWindow {
  startMs: number;
  endMs: number;
}

/** What `deriveTimelineWindow` needs of a plan: its day key and what is on it. */
export type TimelineSource = Pick<DayPlanDto, "date" | "blocks" | "busy">;

/** `YYYY-MM-DD`, the shape `DailyPlan.date` is rendered as. */
const DAY_KEY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Start of the local hour `ms` falls in. */
function floorToHour(ms: number): number {
  const date = new Date(ms);
  date.setMinutes(0, 0, 0);
  return date.getTime();
}

/**
 * Start of the next local hour, unless `ms` is already on the hour. Steps by
 * local hour rather than adding an hour of milliseconds so a DST boundary
 * inside the window still lands on the clock hour.
 */
function ceilToHour(ms: number): number {
  const date = new Date(ms);
  date.setMinutes(0, 0, 0);
  if (date.getTime() < ms) {
    date.setHours(date.getHours() + 1);
  }
  return date.getTime();
}

/**
 * The local-time window on `date`, `startHour` to `endHour`. Built from the day
 * key's parts rather than `new Date(date)`, which reads `YYYY-MM-DD` as UTC
 * midnight and so names the day before in any zone behind UTC.
 */
function windowOnDate(
  date: string,
  startHour: number,
  endHour: number,
): TimelineWindow {
  const match = DAY_KEY.exec(date);
  if (match === null) {
    // A day key this cannot read leaves nothing to anchor the window to; the
    // window is still well-formed so the geometry below has a divisor.
    return { startMs: 0, endMs: (endHour - startHour) * MS_PER_HOUR };
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  return {
    startMs: new Date(year, month - 1, day, startHour).getTime(),
    endMs: new Date(year, month - 1, day, endHour).getTime(),
  };
}

/** Epoch ms for an ISO instant, or `null` when it is not one. */
function instant(iso: string): number | null {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * The window the plan's own contents ask for: the local hour the earliest start
 * falls in, down to the hour the latest end rounds up to. Busy intervals count
 * as much as blocks — a meeting at 7am is part of the day being drawn, even
 * though nothing is planned into it.
 *
 * A plan with no blocks and no busy time falls back to the planner's working
 * hours on the plan's own date (see `FALLBACK_START_HOUR`). Unparsable instants
 * are skipped rather than widening the window to the epoch.
 */
export function deriveTimelineWindow(plan: TimelineSource): TimelineWindow {
  const starts: number[] = [];
  const ends: number[] = [];

  const add = (interval: { start: string; end: string }) => {
    const start = instant(interval.start);
    const end = instant(interval.end);
    if (start !== null) {
      starts.push(start);
    }
    if (end !== null) {
      ends.push(end);
    }
  };

  for (const block of plan.blocks) {
    add({ start: block.scheduledStart, end: block.scheduledEnd });
  }
  for (const busy of plan.busy) {
    add(busy);
  }

  if (starts.length === 0 || ends.length === 0) {
    return windowOnDate(plan.date, FALLBACK_START_HOUR, FALLBACK_END_HOUR);
  }

  const startMs = floorToHour(Math.min(...starts));
  const endMs = ceilToHour(Math.max(...ends));
  // An interval whose end precedes every start (bad data, or a lone end with
  // no start of its own) would otherwise invert the window.
  return endMs > startMs
    ? { startMs, endMs }
    : { startMs, endMs: startMs + MS_PER_HOUR };
}

/**
 * Where an interval sits in the window, as percentages of it: `offsetPct` in
 * from the window's start, `lengthPct` long. Percentages rather than pixels so
 * the drawing scales with whatever room the layout gives it, and named for the
 * window rather than for an axis because the caller decides which axis the day
 * runs along.
 */
export interface IntervalGeometry {
  offsetPct: number;
  lengthPct: number;
}

/** Neither here nor anywhere: what an interval the window cannot place gets. */
const NO_GEOMETRY: IntervalGeometry = { offsetPct: 0, lengthPct: 0 };

/**
 * An interval's position inside `timeline`, clamped to it: the part of a block
 * that runs past the window's end is simply not drawn, and one entirely outside
 * it collapses to nothing rather than being pushed off-screen. Both values stay
 * within 0–100, and `offsetPct + lengthPct` never exceeds 100, so the result is
 * always a usable inline style.
 *
 * Returns zeroes for an unparsable instant, a backwards interval, or a window
 * with no length — the last of which would otherwise divide by zero.
 */
export function intervalGeometry(
  startIso: string,
  endIso: string,
  timeline: TimelineWindow,
): IntervalGeometry {
  const span = timeline.endMs - timeline.startMs;
  const start = instant(startIso);
  const end = instant(endIso);
  if (span <= 0 || start === null || end === null || end <= start) {
    return NO_GEOMETRY;
  }

  const clampedStart = Math.min(
    Math.max(start, timeline.startMs),
    timeline.endMs,
  );
  const clampedEnd = Math.min(Math.max(end, timeline.startMs), timeline.endMs);
  if (clampedEnd <= clampedStart) {
    return NO_GEOMETRY;
  }

  return {
    offsetPct: ((clampedStart - timeline.startMs) / span) * 100,
    lengthPct: ((clampedEnd - clampedStart) / span) * 100,
  };
}

/** A block's position in the window, read off its scheduled times. */
export function blockGeometry(
  block: Pick<PlanBlockDto, "scheduledStart" | "scheduledEnd">,
  timeline: TimelineWindow,
): IntervalGeometry {
  return intervalGeometry(block.scheduledStart, block.scheduledEnd, timeline);
}

/** A busy interval's position in the window. */
export function busyGeometry(
  busy: BusyIntervalDto,
  timeline: TimelineWindow,
): IntervalGeometry {
  return intervalGeometry(busy.start, busy.end, timeline);
}

/**
 * ISO instant → the local `HH:mm` an `<input type="time">` takes, 24-hour and
 * zero-padded whatever the locale reads like. Built by hand because
 * `toISOString` is the wrong zone and there is no native local formatter for
 * this, the same reason `toLocalInputValue` exists in `TaskRow.tsx`.
 *
 * An unparsable instant gives `""`, which is an empty time input rather than a
 * `NaN:NaN` the browser would refuse to display.
 */
export function toTimeInputValue(iso: string): string {
  const ms = instant(iso);
  if (ms === null) {
    return "";
  }
  const date = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** `HH:mm`, with a lone-digit hour allowed for a browser falling back to text. */
const TIME_INPUT = /^(\d{1,2}):(\d{2})$/;

/**
 * An `HH:mm` input value put back on the local calendar date of `referenceIso`
 * — the block's current `scheduledStart` — as a new ISO instant. Editing a time
 * moves it within its own day: the plan is one day's worth of blocks, and a
 * time input carries no date to move it to another.
 *
 * `null` when the value is not a time in range or the reference is not an
 * instant, so the caller can tell "nothing to apply" from a real new time.
 *
 * Seconds and milliseconds are zeroed, which makes the round trip through
 * `toTimeInputValue` exact for the minute-aligned instants the planner writes
 * and idempotent for anything else. A time that does not exist locally (the
 * hour a spring-forward skips) resolves forward, as `Date` does everywhere
 * else.
 */
export function applyTimeInput(
  referenceIso: string,
  value: string,
): string | null {
  const reference = instant(referenceIso);
  const match = TIME_INPUT.exec(value);
  if (reference === null || match === null) {
    return null;
  }

  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) {
    return null;
  }

  const date = new Date(reference);
  date.setHours(hours, minutes, 0, 0);
  return date.toISOString();
}

/** Midnight, as a time input reads it. */
const MIDNIGHT_INPUT = "00:00";

/** Whether two instants fall on different local calendar dates. */
function onDifferentLocalDates(a: number, b: number): boolean {
  return new Date(a).toDateString() !== new Date(b).toDateString();
}

/**
 * The two instants a block's time form stands for when it is saved: the
 * block's own times, with whichever input the user changed applied.
 *
 * - **An input left as it was seeded is not a new time.** Its instant goes back
 *   exactly as it came — seconds, date and all — so saving a block untouched
 *   sends precisely the instants it was given. Rebuilding an untouched end from
 *   its `HH:mm` on the start's date is what used to invert a block that crosses
 *   midnight.
 * - **An edited start** lands on the start's own local date.
 * - **An edited end** is read as the first time that clock reading comes
 *   round *on the start's date*. When that is not after the start, it means
 *   the next day in exactly two cases: the block already crossed midnight (the
 *   user is moving an end that was already tomorrow), or the time is `00:00`
 *   (the midnight that closes the start's day — the one next-day instant a
 *   plan's day can hold, since the server bounds a block to `[00:00, 24:00]`).
 *   In every other case it is left where it is — earlier than the start — for
 *   `validateBlockTimes` to refuse, because "ends before it starts" on an
 *   ordinary block is far more likely a slip than a wish to run overnight.
 *
 * A value `applyTimeInput` cannot read becomes `""`, which
 * `validateBlockTimes` files against its field.
 */
export function resolveEditedTimes(
  block: { scheduledStart: string; scheduledEnd: string },
  startValue: string,
  endValue: string,
): { scheduledStart: string; scheduledEnd: string } {
  const scheduledStart =
    startValue === toTimeInputValue(block.scheduledStart)
      ? block.scheduledStart
      : (applyTimeInput(block.scheduledStart, startValue) ?? "");

  if (endValue === toTimeInputValue(block.scheduledEnd)) {
    return { scheduledStart, scheduledEnd: block.scheduledEnd };
  }

  const start = instant(scheduledStart);
  const sameDay = applyTimeInput(
    start === null ? block.scheduledStart : scheduledStart,
    endValue,
  );
  const end = sameDay === null ? null : instant(sameDay);
  if (sameDay === null || end === null || start === null || end > start) {
    return { scheduledStart, scheduledEnd: sameDay ?? "" };
  }

  const originalStart = instant(block.scheduledStart);
  const originalEnd = instant(block.scheduledEnd);
  const crossedMidnight =
    originalStart !== null &&
    originalEnd !== null &&
    originalEnd > originalStart &&
    onDifferentLocalDates(originalStart, originalEnd);
  if (!crossedMidnight && endValue !== MIDNIGHT_INPUT) {
    return { scheduledStart, scheduledEnd: sameDay };
  }

  // The same clock reading a calendar day on. `setDate`, not `+24h`, so a DST
  // change overnight still lands on the time that was typed.
  const nextDay = new Date(end);
  nextDay.setDate(nextDay.getDate() + 1);
  return { scheduledStart, scheduledEnd: nextDay.toISOString() };
}

/**
 * Browser-locale rendering of a block's slot; the wire format is ISO, not for
 * eyes. `formatRange` rather than two `format` calls so the shared half says
 * itself once — "9:00 – 10:30 AM", not "9:00 AM – 10:30 AM". Same arrangement
 * as `DUE_FORMAT` in `TaskRow.tsx`.
 */
const TIME_RANGE_FORMAT = new Intl.DateTimeFormat(undefined, {
  timeStyle: "short",
});

/**
 * A block's slot as one line. An unparsable instant gives `""` rather than
 * "Invalid Date": a missing label reads as nothing to say, which is closer to
 * true than a label that reads as broken.
 *
 * A zero-length range collapses to a single time, which is `formatRange`'s own
 * behaviour and only reachable on data `validateBlockTimes` would refuse.
 */
export function formatTimeRange(startIso: string, endIso: string): string {
  const start = instant(startIso);
  const end = instant(endIso);
  if (start === null || end === null) {
    return "";
  }
  return TIME_RANGE_FORMAT.formatRange(new Date(start), new Date(end));
}

/**
 * The message the end-time input answers an inverted edit with. Written here
 * rather than taken from the response: the route's own refusal
 * (`END_AFTER_START_MESSAGE` in `apps/api/src/routes/plan.schema.ts`) is a
 * schema-level refine, so it arrives keyed to the validator's root with no
 * field for the form to point at — and it names wire fields the user never
 * sees.
 */
export const END_BEFORE_START_ERROR = "End time must be after the start time.";

/**
 * What a block's edited times are worth before anything is sent: `null` when
 * they are fine, otherwise a `fields` record keyed the way the API keys its
 * own, which is what the form's error slots read (as `createFieldErrors` does
 * in `Tasks.tsx`).
 *
 * End strictly after start, matching the route; equal times are a zero-length
 * block, not a valid one. An instant this cannot parse is filed against the
 * field that carries it — `applyTimeInput` returning `null` is the usual way
 * one gets here.
 */
export function validateBlockTimes(
  startIso: string,
  endIso: string,
): Record<string, string> | null {
  const start = instant(startIso);
  const end = instant(endIso);

  const fields: Record<string, string> = {};
  if (start === null) {
    fields.scheduledStart = "Enter a start time.";
  }
  if (end === null) {
    fields.scheduledEnd = "Enter an end time.";
  }
  if (start !== null && end !== null && end <= start) {
    fields.scheduledEnd = END_BEFORE_START_ERROR;
  }

  return Object.keys(fields).length === 0 ? null : fields;
}
