// Zone names, for everything that has to hand one to ICU: the predicate that
// says whether this process can resolve a name at all, and the fallback a
// *stored* zone gets when it can't. Neither belongs to one endpoint — the
// predicate gates what `routes/settings.schema.ts` lets into the column, the
// fallback decides what the readers below do with a column that has gone bad —
// so they live here rather than in either. (`services/rollover.ts` keeps its own
// copy of the fallback, folded into the day formatter it needs anyway.)

/** Zone used when the stored one is unusable. */
export const DEFAULT_TIME_ZONE = "UTC";

/**
 * Whether ICU accepts `timeZone`. The check is the runtime itself rather than a
 * hand-kept list: ICU owns the zone database, so asking `Intl.DateTimeFormat`
 * to accept the name is the only test that agrees with what the readers will
 * later do with it. A `RangeError` is how ICU reports an unknown zone.
 */
export function isResolvableTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone });

    return true;
  } catch {
    return false;
  }
}

let warnedUnusableZone = false;

/**
 * A stored zone, or UTC if this process cannot resolve it.
 *
 * The fallback rather than a throw, for the same reason as in
 * `services/rollover.ts`: the column is validated on the way in
 * (`routes/settings.schema.ts`), so a value ICU rejects here means the zone
 * database moved under a row that was valid when written — which must cost the
 * user a request measured in the wrong zone, not a failed request. The log
 * follows the same rule: once per process, since the condition persists until
 * the column is rewritten and a line per request would only bury it. The line
 * names the column, never its value — a zone is not secret, but it is the
 * user's location, and nothing in this process logs user data.
 */
export function resolvableZoneOrDefault(zone: string): string {
  if (isResolvableTimeZone(zone)) {
    return zone;
  }

  if (!warnedUnusableZone) {
    warnedUnusableZone = true;
    console.error("[api] unusable User.timezone, falling back to UTC");
  }

  return DEFAULT_TIME_ZONE;
}

/**
 * The wall clock `timeZone` shows at `instant`, expressed as the UTC timestamp
 * of those same clock fields. The difference between the two is the zone's
 * offset at that instant, which is the only thing ICU will tell us — there is
 * no date library here, and `Intl` is the zone database.
 */
function wallClockMs(instant: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    // h23 rather than `hour12: false`, which can format midnight as hour 24.
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(instant);

  const field = (type: Intl.DateTimeFormatPartTypes): number => {
    const part = parts.find((candidate) => candidate.type === type);

    return part === undefined ? 0 : Number(part.value);
  };

  return Date.UTC(
    field("year"),
    field("month") - 1,
    field("day"),
    field("hour"),
    field("minute"),
    field("second"),
  );
}

/**
 * The UTC instant at which `timeZone`'s wall clock reads `hour`:`minute` on the
 * calendar day `day` names — the inverse of formatting an instant into a zone,
 * which is what a day plan needs: working hours are local ("08:00 here"), while
 * everything stored and everything Google is asked about is an instant.
 *
 * `day` is read through its UTC fields, so it is the UTC midnight that stands
 * for a calendar date — the same representation `DailyPlan.date` (`@db.Date`)
 * and `services/rollover.ts` use. Its own time of day is ignored.
 *
 * Two passes, because the offset to subtract depends on the instant being
 * resolved: the first pass reads the offset in force at the wall-clock fields
 * taken as UTC, the second re-reads it at the candidate instant. That second
 * read is what makes the day after a DST transition come out right, since the
 * candidate now falls on the correct side of the change.
 *
 * The two degenerate cases are neither checked nor thrown on, because no caller
 * asks about them — working hours are 08:00 and 22:00, and DST moves at 2–3am.
 * A wall-clock time that does not exist (inside the spring-forward gap) lands
 * one step *before* the gap: 02:30 on a US spring-forward day resolves to
 * 01:30. A time that happens twice (the fall-back hour) resolves to its first,
 * still-daylight occurrence.
 *
 * `timeZone` must be one ICU resolves — pass it through
 * `resolvableZoneOrDefault` first, or ICU throws `RangeError`.
 */
export function zonedTimeToUtc(
  day: Date,
  hour: number,
  minute: number,
  timeZone: string,
): Date {
  const wall = Date.UTC(
    day.getUTCFullYear(),
    day.getUTCMonth(),
    day.getUTCDate(),
    hour,
    minute,
  );

  const firstPass = wall - (wallClockMs(new Date(wall), timeZone) - wall);
  const offset = wallClockMs(new Date(firstPass), timeZone) - firstPass;

  return new Date(wall - offset);
}

/**
 * The local calendar day of `now` in `timeZone`, as the UTC midnight that
 * stands for it — the same representation `DailyPlan.date` (`@db.Date`)
 * expects, since Prisma reads and writes that column as the UTC midnight of
 * the date rather than an instant.
 *
 * Reuses `wallClockMs`, the same formatter `zonedTimeToUtc` is built from,
 * for the Y/M/D fields: its wall-clock reading already carries the calendar
 * day `timeZone` shows at `now`, which is all a day boundary needs — the
 * hour/minute/second it also returns are dropped.
 *
 * Unlike `zonedTimeToUtc`, `timeZone` does not have to already be resolvable:
 * it is run through `resolvableZoneOrDefault` here, so an unusable zone
 * degrades to `DEFAULT_TIME_ZONE` (logged once, by that function's own latch)
 * rather than letting `wallClockMs` throw `RangeError`. This is the same
 * fallback the private `localDay` in `services/rollover.ts` (~line 35)
 * applies through its own copy — see that file's comment for why the copy
 * exists instead of a shared import.
 */
export function localDay(now: Date, timeZone: string): Date {
  const wall = new Date(wallClockMs(now, resolvableZoneOrDefault(timeZone)));

  return new Date(
    Date.UTC(wall.getUTCFullYear(), wall.getUTCMonth(), wall.getUTCDate()),
  );
}
