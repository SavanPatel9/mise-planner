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
