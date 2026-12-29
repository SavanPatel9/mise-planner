// Google Calendar reads — the only module that talks to the Calendar API, and
// the only caller of `services/integrations.ts` outside the sign-in path. It
// answers one question ("when is this user free today?") in two halves: the
// busy periods Google reports, and the pure inversion of those into free
// blocks, which `services/planner.ts` (M6-T3) fits tasks into.
//
// Tokens are the whole reason this module is written the way it is. A decrypted
// access or refresh token lives in a local, is put in one `Authorization`
// header or one form body, and goes no further: nothing here logs — not one
// line — no thrown error carries a `cause` or any upstream response text, and
// no return value or error message contains a token, an address, or a
// calendar's contents. Error messages are fixed constants; the only thing ever
// interpolated into one is an upstream HTTP status or a fixed label, as in
// `services/claudeParser.ts`, because the error handler logs the message of
// every 5xx `AppError`.
//
// No `googleapis` dependency: two HTTP calls do not earn an SDK (and its
// transitive weight on a Hobby function), and a `fetch` injected as a
// dependency is testable without a network stub library.
import { prisma } from "@mise/db";
import { z } from "zod";

import { requireEnv } from "../env.js";
import { AppError } from "../errors.js";
import {
  localDayStart,
  resolvableZoneOrDefault,
  zonedTimeToUtc,
} from "../timezone.js";
import {
  getGoogleTokens,
  upsertGoogleIntegration,
  type GoogleTokens,
  type IntegrationClient,
} from "./integrations.js";

/**
 * The read-only Calendar scope, as Google names it. Spelled out here rather
 * than imported from `auth/googleVerify.ts`: that list is what sign-in
 * *requests*, and this is the one scope this module cannot work without, so the
 * check below answers "was it granted?" rather than "did the request change?".
 * Membership is tested against this whole URL — never against the joined scope
 * string, which would match a prefix or a differently ordered grant.
 */
export const CALENDAR_READONLY_SCOPE =
  "https://www.googleapis.com/auth/calendar.readonly";

const FREE_BUSY_URL = "https://www.googleapis.com/calendar/v3/freeBusy";
const TOKEN_URL = "https://oauth2.googleapis.com/token";

/** The calendar this module asks about: whichever one is the user's primary. */
const PRIMARY = "primary";

/** The status that means the access token is stale and worth refreshing once. */
const UNAUTHORIZED = 401;

/** The statuses worth telling the user to try again after. */
const TOO_MANY_REQUESTS = 429;
const SERVER_ERROR_FLOOR = 500;

/**
 * Working hours the day is planned inside, and the shortest gap worth planning
 * into. Constants rather than columns: making them user-configurable beyond the
 * `minBlockMin` parameter below is later scope (no settings column exists yet),
 * and a caller that needs a different window passes its own `dayStart`/`dayEnd`
 * to `computeFreeBlocks`.
 */
export const WORK_DAY_START_HOUR = 8;
export const WORK_DAY_END_HOUR = 22;
export const DEFAULT_MIN_BLOCK_MIN = 15;

/**
 * The one message that asks the user to act. 503 rather than 401: the web
 * client treats any 401 as "the session is gone" and signs out globally
 * (`apps/web/src/api/client.ts`), which would drop the user on the sign-in
 * screen with no idea why. Losing calendar access is a failure of one
 * integration, not of the session.
 *
 * This copy does not reach the browser as written: `middleware/errorHandler.ts`
 * answers every 5xx `AppError` with the status reason phrase instead, so this
 * string is logged and the client reads "Service Unavailable". It is exported
 * for the route layer (M6-T3/T4), which has to tell this re-auth 503 apart from
 * the transient upstream one — an error code on the response, say — before
 * either can be surfaced as something the user can act on.
 */
export const GOOGLE_REAUTH_MESSAGE =
  "Mise lost access to your Google Calendar — sign out and sign in again.";

/** Retry-flavoured: a rate limit or a Google outage clears on its own. */
const CALENDAR_UNAVAILABLE_MESSAGE =
  "Google Calendar is unavailable right now — try again in a moment.";

/** Every other upstream failure. */
const CALENDAR_FAILED_MESSAGE = "Could not read your Google Calendar.";

/** A half-open instant range: `start` inclusive, `end` exclusive. */
export interface TimeInterval {
  start: Date;
  end: Date;
}

/** The range `getBusyIntervals` asks Google about. */
export interface BusyRange {
  rangeStart: Date;
  rangeEnd: Date;
}

/** The window `computeFreeBlocks` inverts busy time inside. */
export interface FreeBlockWindow {
  dayStart: Date;
  dayEnd: Date;
  /** Shortest free block worth returning, in minutes. */
  minBlockMin?: number;
}

/** One day's answer: the plannable gaps, and the busy time they came from. */
export interface DayFreeBusy {
  free: TimeInterval[];
  busy: TimeInterval[];
}

interface FindAccountArgs {
  where: { id: string };
  select: { email: true; timezone: true };
}

/** The two columns this module reads off `User`, as selected above. */
interface AccountRow {
  email: string;
  timezone: string;
}

/**
 * The slice of the Prisma client used here: the `Integration` statements
 * `services/integrations.ts` issues on this module's behalf, plus the one
 * `User` read that resolves whose calendar this is. Narrowed as in
 * `services/settings.ts` so a test can pass a double instead of a database; the
 * shared singleton is the default, and nothing here constructs a client.
 */
export interface CalendarDb extends IntegrationClient {
  user: {
    findUnique: (args: FindAccountArgs) => Promise<AccountRow | null>;
  };
}

/** The global `fetch`, as a type a test double can satisfy. */
export type FetchLike = typeof globalThis.fetch;

export interface CalendarDeps {
  fetch: FetchLike;
  db: CalendarDb;
}

/**
 * `fetch` goes through a wrapper rather than being captured here, so the global
 * is read at call time: a test that replaces `globalThis.fetch` is honoured
 * even though this object was built at import, and the function is never
 * detached from its receiver.
 */
const DEFAULT_DEPS: CalendarDeps = {
  fetch: (...args: Parameters<FetchLike>) => globalThis.fetch(...args),
  db: prisma,
};

// Non-strict on purpose: Google adds response fields, and an unknown key is not
// a reason to fail a read. Only the fields this module uses are declared.
//
// `calendars` and `primary` stay optional here and are required below instead,
// so their absence gets its own label rather than the generic malformed one —
// but absent they must never be: a response that does not carry the calendar
// this request named cannot be read as an empty day (see `getBusyIntervals`).
// `busy` is genuinely optional *within* `primary`: Google omits it for a day
// with nothing on it.
const freeBusyResponseSchema = z.object({
  calendars: z
    .object({
      primary: z
        .object({
          busy: z
            .array(z.object({ start: z.string(), end: z.string() }))
            .optional(),
          errors: z.array(z.object({})).optional(),
        })
        .optional(),
    })
    .optional(),
});

const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  /** Returned only when Google rotates the grant; usually absent. */
  refresh_token: z.string().min(1).optional(),
  scope: z.string().optional(),
});

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

function reauthError(): AppError {
  return new AppError(503, GOOGLE_REAUTH_MESSAGE);
}

/**
 * An upstream failure, labelled by HTTP status or by a fixed word. Never by
 * response text: a Google error body can quote a calendar's contents, and the
 * error handler logs the message of a 5xx.
 */
function upstreamError(label: string, transient: boolean): AppError {
  return transient
    ? new AppError(503, `${CALENDAR_UNAVAILABLE_MESSAGE} [upstream: ${label}]`)
    : new AppError(502, `${CALENDAR_FAILED_MESSAGE} [upstream: ${label}]`);
}

function statusError(status: number): AppError {
  const transient =
    status === TOO_MANY_REQUESTS || status >= SERVER_ERROR_FLOOR;

  return upstreamError(`status ${String(status)}`, transient);
}

/**
 * Whose calendar this is. Every statement in this module is keyed by `userId`,
 * and the address that keys the integration row comes from this read rather
 * than from a caller — a caller cannot name someone else's account.
 *
 * A missing row is a bug, not a client error, and surfaces as a 500: this runs
 * below `requireAuth`, so Passport already found the row in this request. Same
 * rule, and the same message shape, as `services/settings.ts`.
 */
async function loadAccount(
  userId: string,
  deps: CalendarDeps,
): Promise<AccountRow> {
  const row = await deps.db.user.findUnique({
    where: { id: userId },
    select: { email: true, timezone: true },
  });
  if (row === null) {
    throw new Error("googleCalendar: the session's user row is gone");
  }

  return row;
}

/**
 * One HTTP call, with a thrown `fetch` — DNS, TLS, a dropped socket — turned
 * into a transient failure rather than an unhandled 500. The thrown error is
 * dropped entirely: its message can name hosts and, on some runtimes, quote the
 * request body, which here holds a token.
 */
async function send(
  url: string,
  init: RequestInit,
  deps: CalendarDeps,
): Promise<Response> {
  try {
    return await deps.fetch(url, init);
  } catch {
    throw upstreamError("network", true);
  }
}

/** A JSON body, or `undefined` when it did not parse. */
async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return undefined;
  }
}

async function postFreeBusy(
  accessToken: string,
  range: BusyRange,
  deps: CalendarDeps,
): Promise<Response> {
  return send(
    FREE_BUSY_URL,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        timeMin: range.rangeStart.toISOString(),
        timeMax: range.rangeEnd.toISOString(),
        items: [{ id: PRIMARY }],
      }),
    },
    deps,
  );
}

/**
 * Trades the stored refresh token for a fresh access token and persists it,
 * returning the new token for the single retry the caller makes.
 *
 * The write goes through `upsertGoogleIntegration`, the same path sign-in uses,
 * so the new access token is encrypted by the one crypto module and keyed on
 * the `[userId, provider, accountEmail]` composite. `refreshToken` is passed
 * only when Google returned one: the field is omitted otherwise, which is how
 * that function leaves the stored grant — the only copy — untouched, and a
 * returned one replaces it.
 *
 * Every failure here is the same operational failure from the user's side: the
 * grant is gone (revoked, expired, or never carried a refresh token), and no
 * retry fixes it. Nothing about the response reaches the error.
 */
async function refreshAccessToken(
  userId: string,
  accountEmail: string,
  tokens: GoogleTokens,
  deps: CalendarDeps,
): Promise<string> {
  if (tokens.refreshToken === null) {
    throw reauthError();
  }

  // Read here rather than at import: this module is loaded by every request
  // that touches a plan, and a missing var should fail the refresh (naming the
  // var, per `requireEnv`) rather than the process — `auth/passport.ts` already
  // fails startup when these two are absent.
  const body = new URLSearchParams({
    client_id: requireEnv("GOOGLE_CLIENT_ID"),
    client_secret: requireEnv("GOOGLE_CLIENT_SECRET"),
    grant_type: "refresh_token",
    refresh_token: tokens.refreshToken,
  });

  const response = await send(
    TOKEN_URL,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    },
    deps,
  );
  if (!response.ok) {
    throw reauthError();
  }

  const parsed = tokenResponseSchema.safeParse(await readJson(response));
  if (!parsed.success) {
    throw reauthError();
  }

  // The granted set as the token endpoint now reports it, falling back to what
  // was stored: a refresh that answers with a narrower grant has to be recorded
  // as such, or the scope check above would keep passing on a scope the user
  // has taken away.
  const granted = parsed.data.scope?.trim();
  const scopes =
    granted === undefined || granted === "" ? tokens.scopes.join(" ") : granted;

  await upsertGoogleIntegration(
    {
      userId,
      accountEmail,
      accessToken: parsed.data.access_token,
      ...(parsed.data.refresh_token === undefined
        ? {}
        : { refreshToken: parsed.data.refresh_token }),
      scopes,
    },
    deps.db,
  );

  // Checked again, on the set just recorded: a token minted against a grant the
  // user has narrowed cannot read a calendar, and retrying with it would answer
  // a lost grant with a 403. Membership is tested per scope, as above, never
  // against the joined string.
  if (!scopes.split(/\s+/).includes(CALENDAR_READONLY_SCOPE)) {
    throw reauthError();
  }

  return parsed.data.access_token;
}

function isUtcMidnight(instant: Date): boolean {
  return (
    instant.getUTCHours() === 0 &&
    instant.getUTCMinutes() === 0 &&
    instant.getUTCSeconds() === 0 &&
    instant.getUTCMilliseconds() === 0
  );
}

/**
 * Whether a busy period is an all-day event rather than a timed one. Google
 * reports both as instants, and an all-day event's are the UTC midnights
 * bounding its whole local days — so the signature is both ends on exact UTC
 * midnight with a positive whole number of days between them. A timed event can
 * only collide with that by running from midnight to midnight UTC, which for
 * any user not living on UTC is not a plannable time anyway.
 */
function isAllDay(start: Date, end: Date): boolean {
  const length = end.getTime() - start.getTime();

  return (
    length > 0 &&
    length % DAY_MS === 0 &&
    isUtcMidnight(start) &&
    isUtcMidnight(end)
  );
}

/**
 * One all-day period moved onto the user's own days, or the same fixed error an
 * unparsable period gets.
 *
 * Both ends are `localDayStart`, the boundary every other day window is built
 * from, rather than a bare local midnight: where the zone springs forward *at*
 * midnight that instant does not exist, and resolving it anyway lands an hour
 * into the previous day.
 *
 * The throw is why this is a function. `localDayStart` asks ICU for a zone's
 * offset at an instant, and an instant within a day of the far ends of the
 * representable range — `-271821-04-20`, `+275760-09-13`, both of which parse
 * as valid `Date`s and so pass the `NaN` guard below — pushes that arithmetic
 * off the end, which ICU reports by throwing. Nothing is plannable out there,
 * so it is the same answer as an instant that did not parse at all, rather than
 * an unhandled 500. Caught as a class, not matched on: what ICU throws is its
 * business, and the message (which could quote an instant) is dropped.
 */
function reanchorAllDay(
  start: Date,
  end: Date,
  timeZone: string,
): TimeInterval {
  try {
    return {
      start: localDayStart(start, timeZone),
      end: localDayStart(end, timeZone),
    };
  } catch {
    throw upstreamError("unparsable period", false);
  }
}

/**
 * Busy periods as UTC instant pairs, with all-day events re-anchored to the
 * user's own midnights: a one-day event in `America/Los_Angeles` arrives as
 * 00:00–00:00 UTC, which would otherwise block 16:00 the previous local day
 * through 16:00 of the event's day — wrong at both ends. Re-anchoring covers
 * the event's full local day(s) instead. Every other period is taken verbatim.
 */
function normalizeBusy(
  periods: readonly { start: string; end: string }[],
  timezone: string,
): TimeInterval[] {
  const timeZone = resolvableZoneOrDefault(timezone);

  return periods.map((period) => {
    const start = new Date(period.start);
    const end = new Date(period.end);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
      throw upstreamError("unparsable period", false);
    }

    return isAllDay(start, end)
      ? reanchorAllDay(start, end, timeZone)
      : { start, end };
  });
}

/**
 * The user's busy periods between `rangeStart` and `rangeEnd`, as UTC instants.
 *
 * Read-only by construction: `freeBusy` is the narrowest thing the Calendar API
 * offers — it answers with intervals and nothing else, so no event title,
 * attendee, or description ever enters this process.
 *
 * A stale access token is refreshed once and the call retried once; everything
 * that means "the grant is gone" — no integration row, the calendar scope not
 * granted (before the refresh or in what the refresh reported), a refresh that
 * failed, a 401 on the retry, or a per-calendar error in the response — throws
 * the re-auth `AppError`. No decrypted token is returned or thrown.
 */
export async function getBusyIntervals(
  userId: string,
  range: BusyRange,
  deps: CalendarDeps = DEFAULT_DEPS,
): Promise<TimeInterval[]> {
  const account = await loadAccount(userId, deps);

  // The sanctioned read path, and the only decryption of these columns.
  const tokens = await getGoogleTokens(userId, account.email, deps.db);
  if (tokens === null || !tokens.scopes.includes(CALENDAR_READONLY_SCOPE)) {
    throw reauthError();
  }

  let response = await postFreeBusy(tokens.accessToken, range, deps);
  if (response.status === UNAUTHORIZED) {
    const accessToken = await refreshAccessToken(
      userId,
      account.email,
      tokens,
      deps,
    );
    response = await postFreeBusy(accessToken, range, deps);
    // A 401 answering a token minted a moment ago is not a stale token — the
    // grant behind it is gone — and there is no second refresh to make. Mapped
    // here rather than falling through to `statusError`, which would report it
    // as an unexplained 502.
    if (response.status === UNAUTHORIZED) {
      throw reauthError();
    }
  }
  if (!response.ok) {
    throw statusError(response.status);
  }

  const parsed = freeBusyResponseSchema.safeParse(await readJson(response));
  if (!parsed.success) {
    throw upstreamError("malformed response", false);
  }

  const calendar = parsed.data.calendars?.primary;
  // The entry for the one calendar this request asked about has to be there:
  // without it there is nothing to read, and treating that as a free day would
  // turn "Mise cannot see your calendar" into "your day is clear" — and skip
  // the per-calendar error check below, which lives inside this entry.
  if (calendar === undefined) {
    throw upstreamError("missing calendar", false);
  }

  // A per-calendar error — `notFound`, `authError` — rather than an HTTP one:
  // the request succeeded and the calendar did not. Both reasons Google gives
  // here are the same thing to the user, a grant that no longer reads.
  if (calendar.errors !== undefined && calendar.errors.length > 0) {
    throw reauthError();
  }

  // An absent `busy` inside a present entry is a day with nothing on it.
  return normalizeBusy(calendar.busy ?? [], account.timezone);
}

/** `{ start, end }` as numbers, for the arithmetic below. */
interface Span {
  start: number;
  end: number;
}

function clampToWindow(
  intervals: readonly TimeInterval[],
  window: Span,
): Span[] {
  return (
    intervals
      .map((interval) => ({
        start: Math.max(interval.start.getTime(), window.start),
        end: Math.min(interval.end.getTime(), window.end),
      }))
      // Drops everything outside the window, anything zero-length after
      // clamping, and anything built from an unordered pair — `NaN` comparisons
      // are false, so a bad date falls out here too.
      .filter((span) => span.end > span.start)
      .sort((left, right) => left.start - right.start)
  );
}

function toInterval(span: Span): TimeInterval {
  return { start: new Date(span.start), end: new Date(span.end) };
}

/**
 * The gaps left in `[dayStart, dayEnd)` once `busy` is taken out — pure, with
 * no clock and no dependencies, so the planner's arithmetic is testable without
 * a calendar.
 *
 * Overlapping *and* abutting busy periods are merged: two back-to-back meetings
 * leave no gap between them, and a zero-length "free block" is not a planning
 * opportunity. Blocks shorter than `minBlockMin` are dropped for the same
 * reason — nothing useful fits in them.
 */
export function computeFreeBlocks(
  busy: readonly TimeInterval[],
  { dayStart, dayEnd, minBlockMin = DEFAULT_MIN_BLOCK_MIN }: FreeBlockWindow,
): TimeInterval[] {
  const window: Span = { start: dayStart.getTime(), end: dayEnd.getTime() };
  if (!(window.end > window.start)) {
    return [];
  }

  const merged: Span[] = [];
  for (const span of clampToWindow(busy, window)) {
    const last = merged.at(-1);
    // `<=`, not `<`: adjacency merges, so the inversion below sees one run.
    if (last !== undefined && span.start <= last.end) {
      last.end = Math.max(last.end, span.end);
    } else {
      merged.push({ ...span });
    }
  }

  const minMs = minBlockMin * MINUTE_MS;
  const free: TimeInterval[] = [];
  let cursor = window.start;
  for (const span of merged) {
    const gap = span.start - cursor;
    if (gap > 0 && gap >= minMs) {
      free.push(toInterval({ start: cursor, end: span.start }));
    }
    cursor = Math.max(cursor, span.end);
  }

  const tail = window.end - cursor;
  if (tail > 0 && tail >= minMs) {
    free.push(toInterval({ start: cursor, end: window.end }));
  }

  return free;
}

/**
 * This user's free blocks for one local day, inside working hours, plus the
 * busy time that shaped them (clamped to the same window, for the timeline to
 * draw as context — unmerged, so two meetings stay two meetings).
 *
 * `date` is the UTC midnight that stands for a calendar day, as
 * `DailyPlan.date` (`@db.Date`) stores it and `services/rollover.ts` computes
 * it. The window is 08:00–22:00 on that day in the user's own zone, so a plan
 * made at either end of a DST change still covers fourteen wall-clock hours.
 */
export async function getFreeBlocksForDay(
  userId: string,
  date: Date,
  deps: CalendarDeps = DEFAULT_DEPS,
): Promise<DayFreeBusy> {
  const { timezone } = await loadAccount(userId, deps);
  const timeZone = resolvableZoneOrDefault(timezone);

  const dayStart = zonedTimeToUtc(date, WORK_DAY_START_HOUR, 0, timeZone);
  const dayEnd = zonedTimeToUtc(date, WORK_DAY_END_HOUR, 0, timeZone);

  const busy = await getBusyIntervals(
    userId,
    { rangeStart: dayStart, rangeEnd: dayEnd },
    deps,
  );

  return {
    free: computeFreeBlocks(busy, { dayStart, dayEnd }),
    busy: clampToWindow(busy, {
      start: dayStart.getTime(),
      end: dayEnd.getTime(),
    }).map(toInterval),
  };
}
