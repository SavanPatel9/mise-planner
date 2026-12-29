import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GOOGLE_SCOPES } from "../auth/googleVerify.js";
import { decrypt } from "../crypto/tokenCrypto.js";
import { AppError } from "../errors.js";
import {
  CALENDAR_READONLY_SCOPE,
  DEFAULT_MIN_BLOCK_MIN,
  GOOGLE_REAUTH_MESSAGE,
  WORK_DAY_END_HOUR,
  WORK_DAY_START_HOUR,
  computeFreeBlocks,
  getBusyIntervals,
  getFreeBlocksForDay,
  type CalendarDb,
  type CalendarDeps,
  type FetchLike,
  type TimeInterval,
} from "./googleCalendar.js";
import { upsertGoogleIntegration } from "./integrations.js";

// Prisma is mocked at the module boundary so importing the service never builds
// a real client: both this module and `integrations.ts` capture the singleton at
// import, and no test may open a connection. Every test injects its own `deps`,
// so these spies exist only to keep the import harmless — any call on them
// would mean a default dependency leaked into a test.
const defaultDb = vi.hoisted(() => ({
  upsert: vi.fn(),
  findUnique: vi.fn(),
  findUser: vi.fn(),
}));

vi.mock("@mise/db", () => ({
  prisma: {
    integration: { upsert: defaultDb.upsert, findUnique: defaultDb.findUnique },
    user: { findUnique: defaultDb.findUser },
  },
}));

// A spy wrapped *around* the real integration service, not a stand-in for it:
// the stored columns are still encrypted by the one crypto module, and the
// tests below still decrypt them — this only makes the input the calendar
// service hands over observable, since whether `refreshToken` is present as a
// key is the difference between keeping and destroying the stored grant.
const integrations = vi.hoisted(() => ({ upsert: vi.fn() }));

vi.mock("./integrations.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./integrations.js")>();

  return {
    ...actual,
    upsertGoogleIntegration: integrations.upsert.mockImplementation(
      actual.upsertGoogleIntegration,
    ),
  };
});

type UpsertInput = Parameters<typeof upsertGoogleIntegration>[0];

function persistedInput(index = 0): UpsertInput {
  const args = integrations.upsert.mock.calls[index]?.[0] as
    UpsertInput | undefined;
  expect(args, "expected a credential write").toBeDefined();

  return args as UpsertInput;
}

const FREE_BUSY_URL = "https://www.googleapis.com/calendar/v3/freeBusy";
const TOKEN_URL = "https://oauth2.googleapis.com/token";

// Fixture values only. Deliberately distinctive so a leak into an error
// message, a stored column or the console is unambiguous; never compared with
// `toContain`, which would print them on failure (see `mentions`).
const USER_ID = "user-cuid-6201";
const OTHER_USER_ID = "user-cuid-6202";
const EMAIL = "chef@mise.test";
const ACCESS_TOKEN = "ya29.calendar-access-sentinel-4e1a";
const REFRESHED_ACCESS_TOKEN = "ya29.calendar-access-sentinel-9f73";
const REFRESH_TOKEN = "1//calendar-refresh-sentinel-2b8c";
const ROTATED_REFRESH_TOKEN = "1//calendar-refresh-sentinel-6d4f";
const CLIENT_ID = "client-id-sentinel-1122.apps.googleusercontent.com";
const CLIENT_SECRET = "GOCSPX-client-secret-sentinel-5a7e";
/**
 * Stands in for anything Google puts in a response: an error body, and — the
 * reason `freeBusy` is the endpoint this module uses — an event title. Neither
 * may reach an error message, which the error handler logs for every 5xx.
 */
const UPSTREAM_TEXT = "upstream-body-sentinel-3c9d";

/** Everything no thrown error, return value or console line may contain. */
const SECRETS = [
  ACCESS_TOKEN,
  REFRESHED_ACCESS_TOKEN,
  REFRESH_TOKEN,
  ROTATED_REFRESH_TOKEN,
  CLIENT_ID,
  CLIENT_SECRET,
  EMAIL,
  UPSTREAM_TEXT,
];

const CHICAGO = "America/Chicago";
const TOKYO = "Asia/Tokyo";
const SANTIAGO = "America/Santiago";
const SCOPE_STRING = `openid email profile ${CALENDAR_READONLY_SCOPE}`;
/** A grant that signed in but no longer reads a calendar. */
const NARROW_SCOPE_STRING = "openid email profile";
/** Narrower than the seed, and still enough to read a calendar. */
const SUFFICIENT_SCOPE_STRING = `email ${CALENDAR_READONLY_SCOPE}`;

const UNAVAILABLE =
  "Google Calendar is unavailable right now — try again in a moment.";
const FAILED = "Could not read your Google Calendar.";

/**
 * The UTC midnight that stands for one calendar day, as `DailyPlan.date` holds
 * it, plus the working-hours window it names in `America/Chicago` (CDT, UTC-5
 * in June). Spelled out rather than computed, so a change in how the service
 * builds the window fails here; `getFreeBlocksForDay` tests prove the
 * derivation.
 */
const DAY = new Date("2026-06-10T00:00:00.000Z");
const WINDOW_START = new Date("2026-06-10T13:00:00.000Z");
const WINDOW_END = new Date("2026-06-11T03:00:00.000Z");

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** Marks "the promise resolved" without putting a calendar in a diff. */
const NO_REJECTION = Symbol("the calendar call resolved");

function at(iso: string): Date {
  return new Date(iso);
}

/** The contexts the integration service binds each column to, spelled out independently. */
function accessContext(userId: string): string {
  return `${userId}:accessToken`;
}

function refreshContext(userId: string): string {
  return `${userId}:refreshToken`;
}

// Statement shapes derived from the exported client interface rather than
// restated, so a change to either `where` key fails to compile here instead of
// passing against a stale double.
type IntegrationApi = CalendarDb["integration"];
type UpsertArgs = Parameters<IntegrationApi["upsert"]>[0];
type FindUniqueArgs = Parameters<IntegrationApi["findUnique"]>[0];
type StoredRow = NonNullable<Awaited<ReturnType<IntegrationApi["findUnique"]>>>;
type CompositeKey = UpsertArgs["where"]["userId_provider_accountEmail"];
type UserFindArgs = Parameters<CalendarDb["user"]["findUnique"]>[0];
type AccountRow = NonNullable<
  Awaited<ReturnType<CalendarDb["user"]["findUnique"]>>
>;

/**
 * Boolean, not an assertion, so a failing leak check can never make vitest
 * print a token, a ciphertext or a calendar's contents.
 */
function mentions(haystack: string, needle: string): boolean {
  if (needle.length === 0) return false;
  return haystack.includes(needle);
}

function rowKey(key: CompositeKey): string {
  // Separated by a character no id, provider or address can contain, so two
  // distinct keys can never collide into one row - written as an escape,
  // never as a literal control character, which would make git treat this
  // file as binary.
  return [key.userId, key.provider, key.accountEmail].join("\u0000");
}

/**
 * An in-memory `Integration` table plus the one `User` read, keyed exactly as
 * the services key them — so "the refreshed token is stored" and "a response
 * without a refresh token leaves the grant alone" are facts about the store
 * rather than assertions about call arguments. The update is applied by
 * spreading only the keys the statement carries, which is what Prisma does.
 */
function createFakeDb() {
  const rows = new Map<string, StoredRow>();
  const accounts = new Map<string, AccountRow>();

  const upsert = vi.fn(async (args: UpsertArgs) => {
    const key = rowKey(args.where.userId_provider_accountEmail);
    const existing = rows.get(key);

    if (existing === undefined) {
      const { accessTokenEnc, refreshTokenEnc, scopes } = args.create;
      rows.set(key, { accessTokenEnc, refreshTokenEnc, scopes });
    } else {
      rows.set(key, { ...existing, ...args.update });
    }

    return { id: `integration-${String(rows.size)}` };
  });

  const findUnique = vi.fn(
    async (args: FindUniqueArgs) =>
      rows.get(rowKey(args.where.userId_provider_accountEmail)) ?? null,
  );

  // Keyed on the id the service asks about, so a read for another user misses
  // this user's row rather than quietly answering with it.
  const findUser = vi.fn(
    async (args: UserFindArgs) => accounts.get(args.where.id) ?? null,
  );

  return {
    client: {
      integration: { upsert, findUnique },
      user: { findUnique: findUser },
    } satisfies CalendarDb,
    upsert,
    findUnique,
    findUser,
    rows,
    setAccount(userId: string, next: AccountRow) {
      accounts.set(userId, next);
    },
    /** The row as the database holds it, by the key the service should have used. */
    row(userId = USER_ID, accountEmail = EMAIL): StoredRow {
      const stored = rows.get(
        rowKey({ userId, provider: "GOOGLE", accountEmail }),
      );
      expect(stored, "expected a stored integration row").toBeDefined();

      return stored as StoredRow;
    },
    /** Every ciphertext currently stored, for the leak assertions. */
    ciphertexts(): string[] {
      return [...rows.values()].flatMap((row) => [
        row.accessTokenEnc,
        row.refreshTokenEnc ?? "",
      ]);
    },
  };
}

type FakeDb = ReturnType<typeof createFakeDb>;

interface FetchCall {
  url: string;
  init: RequestInit;
}

/** A queued answer: a response, or a thunk so a test can model a thrown fetch. */
type Responder = Response | (() => Promise<Response>);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function freeBusyResponse(
  periods: { start: string; end: string }[],
  extra: Record<string, unknown> = {},
): Response {
  return jsonResponse({
    // Fields Google really sends and this module does not declare: an unknown
    // key is not a reason to fail a read.
    kind: "calendar#freeBusy",
    timeMin: WINDOW_START.toISOString(),
    timeMax: WINDOW_END.toISOString(),
    calendars: { primary: { busy: periods, ...extra } },
  });
}

function tokenResponse(
  overrides: Record<string, unknown> = {},
  status = 200,
): Response {
  return jsonResponse(
    {
      access_token: REFRESHED_ACCESS_TOKEN,
      expires_in: 3599,
      token_type: "Bearer",
      scope: SCOPE_STRING,
      ...overrides,
    },
    status,
  );
}

/**
 * A `fetch` double that routes by URL and answers from a per-endpoint queue, so
 * "refreshed once and retried once" is a count rather than a guess. A request
 * past the end of a queue is recorded as overflow and answered with a status no
 * test expects, so an extra call cannot pass quietly.
 */
function createFakeFetch() {
  const queues = new Map<string, Responder[]>([
    [FREE_BUSY_URL, []],
    [TOKEN_URL, []],
  ]);
  const calls: FetchCall[] = [];
  const overflow: string[] = [];

  const fetch = vi.fn<FetchLike>(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push({ url, init: init ?? {} });

    const next = queues.get(url)?.shift();
    if (next === undefined) {
      overflow.push(url);

      return new Response("", { status: 599 });
    }

    return typeof next === "function" ? next() : next;
  });

  function queue(url: string, responders: Responder[]): void {
    const existing = queues.get(url);
    expect(existing, `no queue for ${url}`).toBeDefined();
    (existing as Responder[]).push(...responders);
  }

  return {
    fetch,
    calls,
    overflow,
    onFreeBusy(...responders: Responder[]) {
      queue(FREE_BUSY_URL, responders);
    },
    onToken(...responders: Responder[]) {
      queue(TOKEN_URL, responders);
    },
    freeBusyCalls(): FetchCall[] {
      return calls.filter((call) => call.url === FREE_BUSY_URL);
    },
    tokenCalls(): FetchCall[] {
      return calls.filter((call) => call.url === TOKEN_URL);
    },
  };
}

type FakeFetch = ReturnType<typeof createFakeFetch>;

interface SetupOptions {
  timezone?: string;
  scopes?: string;
  refreshToken?: string | null;
  /** No `Integration` row at all — a grant that was never stored. */
  withoutIntegration?: boolean;
  /** No `User` row — the 500 path, not the re-auth one. */
  withoutUser?: boolean;
}

interface Harness {
  db: FakeDb;
  http: FakeFetch;
  deps: CalendarDeps;
}

async function setup(options: SetupOptions = {}): Promise<Harness> {
  const db = createFakeDb();
  const http = createFakeFetch();

  if (options.withoutUser !== true) {
    db.setAccount(USER_ID, {
      email: EMAIL,
      timezone: options.timezone ?? CHICAGO,
    });
  }

  if (options.withoutIntegration !== true) {
    await upsertGoogleIntegration(
      {
        userId: USER_ID,
        accountEmail: EMAIL,
        accessToken: ACCESS_TOKEN,
        refreshToken:
          options.refreshToken === undefined
            ? REFRESH_TOKEN
            : options.refreshToken,
        scopes: options.scopes ?? SCOPE_STRING,
      },
      db.client,
    );
    // The seed is not part of what a test observes.
    db.upsert.mockClear();
    db.findUnique.mockClear();
  }
  integrations.upsert.mockClear();

  return {
    db,
    http,
    deps: { fetch: http.fetch, db: db.client } satisfies CalendarDeps,
  };
}

function headerOf(call: FetchCall, name: string): string | null {
  return new Headers(call.init.headers).get(name);
}

function jsonBodyOf(call: FetchCall): unknown {
  return JSON.parse(String(call.init.body));
}

function formBodyOf(call: FetchCall): URLSearchParams {
  return new URLSearchParams(String(call.init.body));
}

function firstCall(calls: FetchCall[], index = 0): FetchCall {
  const call = calls[index];
  expect(call, `expected request ${String(index + 1)}`).toBeDefined();

  return call as FetchCall;
}

function upsertArgs(db: FakeDb, index = 0): UpsertArgs {
  const args = db.upsert.mock.calls[index]?.[0];
  expect(args, "expected an upsert statement").toBeDefined();

  return args as UpsertArgs;
}

function sortedKeys(value: object): string[] {
  return Object.keys(value).sort();
}

/** Intervals as ISO pairs, so a failing diff reads as instants. */
function isoPairs(intervals: readonly TimeInterval[]): [string, string][] {
  return intervals.map((interval) => [
    interval.start.toISOString(),
    interval.end.toISOString(),
  ]);
}

function pair(startIso: string, endIso: string): [string, string] {
  return [startIso, endIso];
}

function durationMs(interval: TimeInterval): number {
  return interval.end.getTime() - interval.start.getTime();
}

function busy(startIso: string, endIso: string): TimeInterval {
  return { start: at(startIso), end: at(endIso) };
}

function period(startIso: string, endIso: string) {
  return { start: startIso, end: endIso };
}

/** Nothing this module throws may carry a token, a ciphertext or response text. */
function expectNoLeak(text: string, ciphertexts: readonly string[] = []): void {
  for (const secret of [...SECRETS, ...ciphertexts]) {
    expect(mentions(text, secret)).toBe(false);
  }
}

/** An error safe to hand the error handler: right status, no leak, no `cause`. */
function expectSafeAppError(
  err: unknown,
  status: number,
  db?: FakeDb,
): AppError {
  expect(err).toBeInstanceOf(AppError);
  const appError = err as AppError;

  expect(appError.status).toBe(status);
  // Not a field error — nothing about a calendar belongs in a 5xx body.
  expect(appError.fields).toBeUndefined();
  // A `cause` would carry the upstream message, and the handler logs what it
  // is given.
  expect("cause" in appError).toBe(false);
  expect(appError.cause).toBeUndefined();

  const ciphertexts = db?.ciphertexts() ?? [];
  expectNoLeak(appError.message, ciphertexts);
  expectNoLeak(appError.stack ?? "", ciphertexts);

  return appError;
}

async function rejectionOf(call: Promise<unknown>): Promise<unknown> {
  const outcome: unknown = await call.then(
    () => NO_REJECTION,
    (err: unknown) => err,
  );
  expect(outcome, "expected the calendar call to reject").not.toBe(
    NO_REJECTION,
  );

  return outcome;
}

const RANGE = { rangeStart: WINDOW_START, rangeEnd: WINDOW_END };

beforeEach(() => {
  defaultDb.upsert.mockReset();
  defaultDb.findUnique.mockReset();
  defaultDb.findUser.mockReset();
  // The refresh path reads these at call time; `vitest.config.ts` sets neither.
  vi.stubEnv("GOOGLE_CLIENT_ID", CLIENT_ID);
  vi.stubEnv("GOOGLE_CLIENT_SECRET", CLIENT_SECRET);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("getBusyIntervals", () => {
  it("asks freeBusy about the primary calendar over exactly the given range", async () => {
    const { deps, http } = await setup();
    http.onFreeBusy(freeBusyResponse([]));

    await getBusyIntervals(USER_ID, RANGE, deps);

    const call = firstCall(http.freeBusyCalls());
    expect(call.init.method).toBe("POST");
    expect(headerOf(call, "content-type")).toBe("application/json");
    // Exact body: an extra `items` entry would read a calendar nobody asked
    // about, and a missing bound would widen the query.
    expect(jsonBodyOf(call)).toEqual({
      timeMin: "2026-06-10T13:00:00.000Z",
      timeMax: "2026-06-11T03:00:00.000Z",
      items: [{ id: "primary" }],
    });
  });

  it("sends the stored access token as a bearer credential", async () => {
    const { deps, http } = await setup();
    http.onFreeBusy(freeBusyResponse([]));

    await getBusyIntervals(USER_ID, RANGE, deps);

    expect(headerOf(firstCall(http.freeBusyCalls()), "authorization")).toBe(
      `Bearer ${ACCESS_TOKEN}`,
    );
  });

  it("returns each busy period as a UTC instant pair", async () => {
    const { deps, http } = await setup();
    http.onFreeBusy(
      freeBusyResponse([
        // Mixed offsets and a sub-minute bound, as Google really answers.
        period("2026-06-10T14:00:00Z", "2026-06-10T15:30:00Z"),
        period("2026-06-10T11:00:00-05:00", "2026-06-10T11:45:00-05:00"),
      ]),
    );

    expect(isoPairs(await getBusyIntervals(USER_ID, RANGE, deps))).toEqual([
      pair("2026-06-10T14:00:00.000Z", "2026-06-10T15:30:00.000Z"),
      pair("2026-06-10T16:00:00.000Z", "2026-06-10T16:45:00.000Z"),
    ]);
  });

  it("returns an empty list for a day with no busy periods", async () => {
    const { deps, http } = await setup();
    http.onFreeBusy(freeBusyResponse([]));

    expect(await getBusyIntervals(USER_ID, RANGE, deps)).toEqual([]);
  });

  it("treats a response with no busy array as a free day", async () => {
    const { deps, http } = await setup();
    // The calendar entry is there and carries neither busy periods nor errors:
    // Google really does omit `busy` for a day with nothing on it. An entry
    // that is missing altogether is the upstream failure below, not this.
    http.onFreeBusy(jsonResponse({ calendars: { primary: {} } }));

    expect(await getBusyIntervals(USER_ID, RANGE, deps)).toEqual([]);
  });

  it("accepts an empty per-calendar errors array as no error", async () => {
    const { deps, http } = await setup();
    http.onFreeBusy(
      freeBusyResponse(
        [period("2026-06-10T14:00:00Z", "2026-06-10T15:00:00Z")],
        {
          errors: [],
        },
      ),
    );

    expect(await getBusyIntervals(USER_ID, RANGE, deps)).toHaveLength(1);
  });

  it("reads the account and the stored tokens under the asking user", async () => {
    const { deps, db, http } = await setup();
    http.onFreeBusy(freeBusyResponse([]));

    await getBusyIntervals(USER_ID, RANGE, deps);

    // The address that keys the integration comes from the user row, not from
    // a caller: nobody can name someone else's account.
    expect(db.findUser.mock.calls[0]?.[0]).toEqual({
      where: { id: USER_ID },
      select: { email: true, timezone: true },
    });
    expect(
      db.findUnique.mock.calls[0]?.[0].where.userId_provider_accountEmail,
    ).toEqual({ userId: USER_ID, provider: "GOOGLE", accountEmail: EMAIL });
  });

  it("finds no grant for another user and never calls Google", async () => {
    const { deps, db, http } = await setup();
    db.setAccount(OTHER_USER_ID, {
      email: "second-kitchen@mise.test",
      timezone: CHICAGO,
    });

    const err = await rejectionOf(getBusyIntervals(OTHER_USER_ID, RANGE, deps));

    // The only stored row belongs to USER_ID; every statement is keyed on the
    // asking user, so this misses it rather than decrypting it.
    expect(expectSafeAppError(err, 503, db).message).toBe(
      GOOGLE_REAUTH_MESSAGE,
    );
    expect(
      db.findUnique.mock.calls[0]?.[0].where.userId_provider_accountEmail
        .userId,
    ).toBe(OTHER_USER_ID);
    expect(http.calls).toHaveLength(0);
  });

  it("issues one request when the stored token still works", async () => {
    const { deps, db, http } = await setup();
    http.onFreeBusy(freeBusyResponse([]));

    await getBusyIntervals(USER_ID, RANGE, deps);

    expect(http.freeBusyCalls()).toHaveLength(1);
    expect(http.tokenCalls()).toHaveLength(0);
    expect(http.overflow).toEqual([]);
    // Nothing is rewritten on the happy path.
    expect(db.upsert).not.toHaveBeenCalled();
  });

  it("never touches the default Prisma client when deps are injected", async () => {
    const { deps, http } = await setup();
    http.onFreeBusy(freeBusyResponse([]));

    await getBusyIntervals(USER_ID, RANGE, deps);

    expect(defaultDb.findUser).not.toHaveBeenCalled();
    expect(defaultDb.findUnique).not.toHaveBeenCalled();
    expect(defaultDb.upsert).not.toHaveBeenCalled();
  });
});

describe("getBusyIntervals refreshing a stale access token", () => {
  it("refreshes once and retries once, with the new token", async () => {
    const { deps, http } = await setup();
    http.onFreeBusy(
      jsonResponse({ error: { message: UPSTREAM_TEXT } }, 401),
      freeBusyResponse([
        period("2026-06-10T16:00:00Z", "2026-06-10T17:00:00Z"),
      ]),
    );
    http.onToken(tokenResponse());

    const intervals = await getBusyIntervals(USER_ID, RANGE, deps);

    expect(http.freeBusyCalls()).toHaveLength(2);
    expect(http.tokenCalls()).toHaveLength(1);
    expect(http.overflow).toEqual([]);
    // Order matters: the refresh sits between the two calendar calls.
    expect(http.calls.map((call) => call.url)).toEqual([
      FREE_BUSY_URL,
      TOKEN_URL,
      FREE_BUSY_URL,
    ]);
    expect(headerOf(firstCall(http.freeBusyCalls(), 0), "authorization")).toBe(
      `Bearer ${ACCESS_TOKEN}`,
    );
    expect(headerOf(firstCall(http.freeBusyCalls(), 1), "authorization")).toBe(
      `Bearer ${REFRESHED_ACCESS_TOKEN}`,
    );
    // The retry's answer is the one that comes back.
    expect(isoPairs(intervals)).toEqual([
      pair("2026-06-10T16:00:00.000Z", "2026-06-10T17:00:00.000Z"),
    ]);
  });

  it("sends the stored refresh token and the configured client credentials", async () => {
    const { deps, http } = await setup();
    http.onFreeBusy(jsonResponse({}, 401), freeBusyResponse([]));
    http.onToken(tokenResponse());

    await getBusyIntervals(USER_ID, RANGE, deps);

    const call = firstCall(http.tokenCalls());
    expect(call.init.method).toBe("POST");
    expect(headerOf(call, "content-type")).toBe(
      "application/x-www-form-urlencoded",
    );
    const body = formBodyOf(call);
    expect(body.get("grant_type")).toBe("refresh_token");
    expect(body.get("refresh_token")).toBe(REFRESH_TOKEN);
    expect(body.get("client_id")).toBe(CLIENT_ID);
    expect(body.get("client_secret")).toBe(CLIENT_SECRET);
  });

  it("persists the refreshed access token encrypted under this user's context", async () => {
    const { deps, db, http } = await setup();
    http.onFreeBusy(jsonResponse({}, 401), freeBusyResponse([]));
    http.onToken(tokenResponse());

    await getBusyIntervals(USER_ID, RANGE, deps);

    const row = db.row();
    expect(db.upsert).toHaveBeenCalledTimes(1);
    // The round trip, under the context the column is bound to: proof the
    // stored ciphertext is this token and not the old one left in place.
    expect(decrypt(row.accessTokenEnc, accessContext(USER_ID))).toBe(
      REFRESHED_ACCESS_TOKEN,
    );
    expect(mentions(row.accessTokenEnc, REFRESHED_ACCESS_TOKEN)).toBe(false);
    // Bound to this user: a row copied between users fails authentication.
    expect(() =>
      decrypt(row.accessTokenEnc, accessContext(OTHER_USER_ID)),
    ).toThrow(/token decryption failed/);
  });

  it("writes the refreshed credential on the one integration row", async () => {
    const { deps, db, http } = await setup();
    http.onFreeBusy(jsonResponse({}, 401), freeBusyResponse([]));
    http.onToken(tokenResponse());

    await getBusyIntervals(USER_ID, RANGE, deps);

    expect(db.rows.size).toBe(1);
    expect(upsertArgs(db).where).toEqual({
      userId_provider_accountEmail: {
        userId: USER_ID,
        provider: "GOOGLE",
        accountEmail: EMAIL,
      },
    });
  });

  it("stores a rotated refresh token under the refresh-token context", async () => {
    const { deps, db, http } = await setup();
    http.onFreeBusy(jsonResponse({}, 401), freeBusyResponse([]));
    http.onToken(tokenResponse({ refresh_token: ROTATED_REFRESH_TOKEN }));

    await getBusyIntervals(USER_ID, RANGE, deps);

    const row = db.row();
    expect(row.refreshTokenEnc).not.toBeNull();
    expect(
      decrypt(row.refreshTokenEnc as string, refreshContext(USER_ID)),
    ).toBe(ROTATED_REFRESH_TOKEN);
    expect(persistedInput().refreshToken).toBe(ROTATED_REFRESH_TOKEN);
    expect("refreshTokenEnc" in upsertArgs(db).update).toBe(true);
  });

  it("omits the refresh token from the write when Google returned none", async () => {
    const { deps, db, http } = await setup();
    http.onFreeBusy(jsonResponse({}, 401), freeBusyResponse([]));
    http.onToken(tokenResponse());

    await getBusyIntervals(USER_ID, RANGE, deps);

    // Absent, not null and not undefined, in both the hand-over to the
    // integration service and the statement it issues: Google returns a
    // refresh token only on the consent that created the grant, so writing
    // over it would destroy the only copy.
    const input = persistedInput();
    expect("refreshToken" in input).toBe(false);
    expect(sortedKeys(input)).toEqual([
      "accessToken",
      "accountEmail",
      "scopes",
      "userId",
    ]);

    const { update } = upsertArgs(db);
    expect("refreshTokenEnc" in update).toBe(false);
    expect(sortedKeys(update)).toEqual(["accessTokenEnc", "scopes"]);
  });

  it("leaves the stored refresh token readable after a refresh without one", async () => {
    const { deps, db, http } = await setup();
    http.onFreeBusy(jsonResponse({}, 401), freeBusyResponse([]));
    http.onToken(tokenResponse());

    await getBusyIntervals(USER_ID, RANGE, deps);

    const row = db.row();
    expect(
      decrypt(row.refreshTokenEnc as string, refreshContext(USER_ID)),
    ).toBe(REFRESH_TOKEN);
  });

  it("records the scopes the token endpoint reported", async () => {
    const { deps, db, http } = await setup();
    http.onFreeBusy(jsonResponse({}, 401), freeBusyResponse([]));
    // Narrower than what was stored but still enough to read a calendar: the
    // row follows the token endpoint, not the seed. (A report that drops the
    // calendar scope is the re-auth case below.)
    http.onToken(tokenResponse({ scope: SUFFICIENT_SCOPE_STRING }));

    await getBusyIntervals(USER_ID, RANGE, deps);

    expect(db.row().scopes).toBe(SUFFICIENT_SCOPE_STRING);
  });

  for (const [label, scope] of [
    ["omits scope", undefined],
    ["sends an empty scope", ""],
    ["sends only whitespace in scope", "   "],
  ] as const) {
    it(`keeps the stored scopes when the token response ${label}`, async () => {
      const { deps, db, http } = await setup();
      http.onFreeBusy(jsonResponse({}, 401), freeBusyResponse([]));
      http.onToken(tokenResponse({ scope }));

      await getBusyIntervals(USER_ID, RANGE, deps);

      expect(db.row().scopes).toBe(SCOPE_STRING);
    });
  }

  it("refreshes at most once: a second 401 asks for re-auth", async () => {
    const { deps, db, http } = await setup();
    http.onFreeBusy(
      jsonResponse({}, 401),
      jsonResponse({ error: { message: UPSTREAM_TEXT } }, 401),
    );
    http.onToken(tokenResponse());

    const err = await rejectionOf(getBusyIntervals(USER_ID, RANGE, deps));

    // A 401 answering a freshly minted token is a lost grant, not a stale
    // token: actionable copy rather than an unexplained upstream status. One
    // refresh and one retry, so the loop cannot run twice.
    expect(expectSafeAppError(err, 503, db).message).toBe(
      GOOGLE_REAUTH_MESSAGE,
    );
    expect(http.tokenCalls()).toHaveLength(1);
    expect(http.freeBusyCalls()).toHaveLength(2);
    expect(http.overflow).toEqual([]);
  });

  it("asks for re-auth when the refresh reports a scope without the calendar one", async () => {
    const { deps, db, http } = await setup();
    http.onFreeBusy(jsonResponse({}, 401));
    http.onToken(tokenResponse({ scope: NARROW_SCOPE_STRING }));

    const err = await rejectionOf(getBusyIntervals(USER_ID, RANGE, deps));

    expect(expectSafeAppError(err, 503, db).message).toBe(
      GOOGLE_REAUTH_MESSAGE,
    );
    // The narrowed grant is still recorded — the next request has to see it
    // that way — but nothing is retried with a token that cannot read a
    // calendar.
    expect(db.row().scopes).toBe(NARROW_SCOPE_STRING);
    expect(http.freeBusyCalls()).toHaveLength(1);
    expect(http.calls).toHaveLength(2);
    expect(http.overflow).toEqual([]);
  });

  it("surfaces a missing client credential as a configuration error, naming only the var", async () => {
    const { deps, db, http } = await setup();
    vi.stubEnv("GOOGLE_CLIENT_SECRET", undefined);
    http.onFreeBusy(jsonResponse({}, 401));

    const err = await rejectionOf(getBusyIntervals(USER_ID, RANGE, deps));

    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(AppError);
    expect((err as Error).message).toBe(
      "Missing required env var: GOOGLE_CLIENT_SECRET",
    );
    expectNoLeak((err as Error).message, db.ciphertexts());
    expect(http.tokenCalls()).toHaveLength(0);
  });
});

describe("getBusyIntervals when the grant no longer works", () => {
  it("asks for re-auth when no integration row exists", async () => {
    const { deps, db, http } = await setup({ withoutIntegration: true });

    const err = await rejectionOf(getBusyIntervals(USER_ID, RANGE, deps));

    expect(expectSafeAppError(err, 503, db).message).toBe(
      GOOGLE_REAUTH_MESSAGE,
    );
    expect(http.calls).toHaveLength(0);
  });

  it("asks for re-auth when the calendar scope was not granted", async () => {
    const { deps, db, http } = await setup({ scopes: NARROW_SCOPE_STRING });

    const err = await rejectionOf(getBusyIntervals(USER_ID, RANGE, deps));

    expect(expectSafeAppError(err, 503, db).message).toBe(
      GOOGLE_REAUTH_MESSAGE,
    );
    // No request is made with a token that cannot read a calendar.
    expect(http.calls).toHaveLength(0);
  });

  it("asks for re-auth when a granted scope only prefixes the calendar one", async () => {
    const { deps, db } = await setup({
      scopes: `openid ${CALENDAR_READONLY_SCOPE}.events`,
    });

    const err = await rejectionOf(getBusyIntervals(USER_ID, RANGE, deps));

    // Membership is tested against the whole URL, never against the joined
    // string, which a prefix would match.
    expect(expectSafeAppError(err, 503, db).message).toBe(
      GOOGLE_REAUTH_MESSAGE,
    );
  });

  it("asks for re-auth when no refresh token is stored", async () => {
    const { deps, db, http } = await setup({ refreshToken: null });
    http.onFreeBusy(jsonResponse({}, 401));

    const err = await rejectionOf(getBusyIntervals(USER_ID, RANGE, deps));

    expect(expectSafeAppError(err, 503, db).message).toBe(
      GOOGLE_REAUTH_MESSAGE,
    );
    // Nothing to send, so the token endpoint is never called.
    expect(http.tokenCalls()).toHaveLength(0);
    expect(db.upsert).not.toHaveBeenCalled();
  });

  for (const status of [400, 401, 403] as const) {
    it(`asks for re-auth when the token endpoint answers ${String(status)}`, async () => {
      const { deps, db, http } = await setup();
      http.onFreeBusy(jsonResponse({}, 401));
      http.onToken(
        jsonResponse(
          { error: "invalid_grant", error_description: UPSTREAM_TEXT },
          status,
        ),
      );

      const err = await rejectionOf(getBusyIntervals(USER_ID, RANGE, deps));

      expect(expectSafeAppError(err, 503, db).message).toBe(
        GOOGLE_REAUTH_MESSAGE,
      );
      // No retry, and nothing written: the grant is gone.
      expect(http.freeBusyCalls()).toHaveLength(1);
      expect(db.upsert).not.toHaveBeenCalled();
    });
  }

  it("asks for re-auth when the token response carries no access token", async () => {
    const { deps, db, http } = await setup();
    http.onFreeBusy(jsonResponse({}, 401));
    http.onToken(jsonResponse({ expires_in: 3599, token_type: "Bearer" }));

    const err = await rejectionOf(getBusyIntervals(USER_ID, RANGE, deps));

    expect(expectSafeAppError(err, 503, db).message).toBe(
      GOOGLE_REAUTH_MESSAGE,
    );
    expect(db.upsert).not.toHaveBeenCalled();
  });

  it("asks for re-auth when the token response is not JSON", async () => {
    const { deps, db, http } = await setup();
    http.onFreeBusy(jsonResponse({}, 401));
    http.onToken(new Response(UPSTREAM_TEXT, { status: 200 }));

    const err = await rejectionOf(getBusyIntervals(USER_ID, RANGE, deps));

    expect(expectSafeAppError(err, 503, db).message).toBe(
      GOOGLE_REAUTH_MESSAGE,
    );
  });

  it("asks for re-auth when the token response sends an empty access token", async () => {
    const { deps, db, http } = await setup();
    http.onFreeBusy(jsonResponse({}, 401));
    http.onToken(tokenResponse({ access_token: "" }));

    const err = await rejectionOf(getBusyIntervals(USER_ID, RANGE, deps));

    expect(expectSafeAppError(err, 503, db).message).toBe(
      GOOGLE_REAUTH_MESSAGE,
    );
    expect(db.upsert).not.toHaveBeenCalled();
  });

  it("asks for re-auth when the calendar itself reports an error", async () => {
    const { deps, db, http } = await setup();
    http.onFreeBusy(
      jsonResponse({
        calendars: {
          primary: { errors: [{ domain: "calendar", reason: "notFound" }] },
        },
      }),
    );

    const err = await rejectionOf(getBusyIntervals(USER_ID, RANGE, deps));

    // The request succeeded and the calendar did not: to the user that is the
    // same lost grant.
    expect(expectSafeAppError(err, 503, db).message).toBe(
      GOOGLE_REAUTH_MESSAGE,
    );
  });
});

describe("getBusyIntervals when Google fails", () => {
  for (const [status, expected] of [
    [429, `${UNAVAILABLE} [upstream: status 429]`],
    [500, `${UNAVAILABLE} [upstream: status 500]`],
    [503, `${UNAVAILABLE} [upstream: status 503]`],
  ] as const) {
    it(`reports ${String(status)} as a transient failure`, async () => {
      const { deps, db, http } = await setup();
      http.onFreeBusy(
        jsonResponse({ error: { message: UPSTREAM_TEXT } }, status),
      );

      const err = await rejectionOf(getBusyIntervals(USER_ID, RANGE, deps));

      expect(expectSafeAppError(err, 503, db).message).toBe(expected);
    });
  }

  for (const status of [400, 403, 404] as const) {
    it(`reports ${String(status)} as a failed read`, async () => {
      const { deps, db, http } = await setup();
      http.onFreeBusy(
        jsonResponse({ error: { message: UPSTREAM_TEXT } }, status),
      );

      const err = await rejectionOf(getBusyIntervals(USER_ID, RANGE, deps));

      expect(expectSafeAppError(err, 502, db).message).toBe(
        `${FAILED} [upstream: status ${String(status)}]`,
      );
    });
  }

  it("reports a thrown fetch as transient, dropping the thrown message", async () => {
    const { deps, db, http } = await setup();
    http.onFreeBusy(() =>
      Promise.reject(new Error(`connect ECONNREFUSED ${UPSTREAM_TEXT}`)),
    );

    const err = await rejectionOf(getBusyIntervals(USER_ID, RANGE, deps));

    expect(expectSafeAppError(err, 503, db).message).toBe(
      `${UNAVAILABLE} [upstream: network]`,
    );
  });

  it("reports a non-JSON body as a malformed response", async () => {
    const { deps, db, http } = await setup();
    http.onFreeBusy(new Response(`<html>${UPSTREAM_TEXT}</html>`));

    const err = await rejectionOf(getBusyIntervals(USER_ID, RANGE, deps));

    expect(expectSafeAppError(err, 502, db).message).toBe(
      `${FAILED} [upstream: malformed response]`,
    );
  });

  for (const [label, body] of [
    ["no calendars object at all", { kind: "calendar#freeBusy" }],
    ["a calendars object without the primary entry", { calendars: {} }],
  ] as const) {
    it(`reports a response with ${label} as a missing calendar`, async () => {
      const { deps, db, http } = await setup();
      http.onFreeBusy(jsonResponse(body));

      const err = await rejectionOf(getBusyIntervals(USER_ID, RANGE, deps));

      // Never a free day: the entry for the calendar this request named is the
      // only thing that can answer, and its absence would also skip the
      // per-calendar error check, which lives inside that entry.
      expect(expectSafeAppError(err, 502, db).message).toBe(
        `${FAILED} [upstream: missing calendar]`,
      );
    });
  }

  it("reports a busy entry missing a bound as a malformed response", async () => {
    const { deps, db, http } = await setup();
    http.onFreeBusy(
      jsonResponse({
        calendars: {
          primary: { busy: [{ start: "2026-06-10T14:00:00Z" }] },
        },
      }),
    );

    const err = await rejectionOf(getBusyIntervals(USER_ID, RANGE, deps));

    expect(expectSafeAppError(err, 502, db).message).toBe(
      `${FAILED} [upstream: malformed response]`,
    );
  });

  it("reports an unparsable instant without quoting it", async () => {
    const { deps, db, http } = await setup();
    http.onFreeBusy(
      freeBusyResponse([period(UPSTREAM_TEXT, "2026-06-10T15:00:00Z")]),
    );

    const err = await rejectionOf(getBusyIntervals(USER_ID, RANGE, deps));

    expect(expectSafeAppError(err, 502, db).message).toBe(
      `${FAILED} [upstream: unparsable period]`,
    );
  });

  it("reports an all-day period at the edge of representable time as unparsable", async () => {
    const { deps, db, http } = await setup({ timezone: CHICAGO });
    http.onFreeBusy(
      // The earliest instant a `Date` can hold, and the midnight a day after
      // it: both parse, so the NaN guard passes them, and both satisfy the
      // all-day rule — but re-anchoring them to a zone runs off the end of the
      // range and ICU throws, which must not escape as a 500.
      freeBusyResponse([
        period("-271821-04-20T00:00:00.000Z", "-271821-04-21T00:00:00.000Z"),
      ]),
    );

    const err = await rejectionOf(getBusyIntervals(USER_ID, RANGE, deps));

    expect(expectSafeAppError(err, 502, db).message).toBe(
      `${FAILED} [upstream: unparsable period]`,
    );
  });

  it("fails loudly when the session's user row is gone", async () => {
    const { deps, db, http } = await setup({ withoutUser: true });

    const err = await rejectionOf(getBusyIntervals(USER_ID, RANGE, deps));

    // A 500 path, not the re-auth one: this runs below `requireAuth`, so a
    // missing row is a bug rather than a lost grant.
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(AppError);
    expectNoLeak((err as Error).message, db.ciphertexts());
    expect(http.calls).toHaveLength(0);
  });
});

describe("getBusyIntervals normalizing all-day events", () => {
  it("re-anchors a one-day all-day event to the user's own midnights", async () => {
    const { deps, http } = await setup({ timezone: CHICAGO });
    http.onFreeBusy(
      freeBusyResponse([
        period("2026-06-10T00:00:00Z", "2026-06-11T00:00:00Z"),
      ]),
    );

    // Taken verbatim this would block 19:00 the previous local day through
    // 19:00 of the event's day — wrong at both ends.
    expect(isoPairs(await getBusyIntervals(USER_ID, RANGE, deps))).toEqual([
      pair("2026-06-10T05:00:00.000Z", "2026-06-11T05:00:00.000Z"),
    ]);
  });

  it("covers every local day of a multi-day all-day span", async () => {
    const { deps, http } = await setup({ timezone: CHICAGO });
    http.onFreeBusy(
      freeBusyResponse([
        period("2026-06-10T00:00:00Z", "2026-06-13T00:00:00Z"),
      ]),
    );

    const intervals = await getBusyIntervals(USER_ID, RANGE, deps);

    expect(isoPairs(intervals)).toEqual([
      pair("2026-06-10T05:00:00.000Z", "2026-06-13T05:00:00.000Z"),
    ]);
    // Three whole local days, not three days minus an offset.
    expect(durationMs(firstInterval(intervals))).toBe(3 * 24 * HOUR_MS);
  });

  it("re-anchors to each user's zone, not to a fixed offset", async () => {
    const { deps, http } = await setup({ timezone: TOKYO });
    http.onFreeBusy(
      freeBusyResponse([
        period("2026-06-10T00:00:00Z", "2026-06-11T00:00:00Z"),
      ]),
    );

    // Tokyo is ahead of UTC, so its midnights are the day before, not after.
    expect(isoPairs(await getBusyIntervals(USER_ID, RANGE, deps))).toEqual([
      pair("2026-06-09T15:00:00.000Z", "2026-06-10T15:00:00.000Z"),
    ]);
  });

  it("leaves an all-day event alone for a user living on UTC", async () => {
    const { deps, http } = await setup({ timezone: "UTC" });
    http.onFreeBusy(
      freeBusyResponse([
        period("2026-06-10T00:00:00Z", "2026-06-11T00:00:00Z"),
      ]),
    );

    expect(isoPairs(await getBusyIntervals(USER_ID, RANGE, deps))).toEqual([
      pair("2026-06-10T00:00:00.000Z", "2026-06-11T00:00:00.000Z"),
    ]);
  });

  // America/Santiago springs forward *at* midnight: on 2026-09-06 the clock
  // goes from 23:59:59 (-04) straight to 01:00 (-03), so local 00:00 does not
  // exist and the day begins at 04:00Z.
  it("starts an all-day event at the first instant of a day whose midnight is skipped", async () => {
    const { deps, http } = await setup({ timezone: SANTIAGO });
    http.onFreeBusy(
      freeBusyResponse([
        period("2026-09-06T00:00:00Z", "2026-09-07T00:00:00Z"),
      ]),
    );

    const intervals = await getBusyIntervals(USER_ID, RANGE, deps);

    // Not 03:00Z, which is 23:00 on the 5th: an hour of the day before.
    expect(isoPairs(intervals)).toEqual([
      pair("2026-09-06T04:00:00.000Z", "2026-09-07T03:00:00.000Z"),
    ]);
    expect(durationMs(firstInterval(intervals))).toBe(23 * HOUR_MS);
  });

  it("covers all 25 hours of a fall-back day", async () => {
    const { deps, http } = await setup({ timezone: SANTIAGO });
    http.onFreeBusy(
      freeBusyResponse([
        // Santiago repeats 23:00–24:00 on 2026-04-04.
        period("2026-04-04T00:00:00Z", "2026-04-05T00:00:00Z"),
      ]),
    );

    const intervals = await getBusyIntervals(USER_ID, RANGE, deps);

    expect(isoPairs(intervals)).toEqual([
      pair("2026-04-04T03:00:00.000Z", "2026-04-05T04:00:00.000Z"),
    ]);
    expect(durationMs(firstInterval(intervals))).toBe(25 * HOUR_MS);
  });

  it("leaves no gap in a multi-day all-day span across a skipped midnight", async () => {
    const { deps, http } = await setup({ timezone: SANTIAGO });
    http.onFreeBusy(
      freeBusyResponse([
        period("2026-09-05T00:00:00Z", "2026-09-08T00:00:00Z"),
        // The same three days as single events, which must tile the span.
        period("2026-09-05T00:00:00Z", "2026-09-06T00:00:00Z"),
        period("2026-09-06T00:00:00Z", "2026-09-07T00:00:00Z"),
        period("2026-09-07T00:00:00Z", "2026-09-08T00:00:00Z"),
      ]),
    );

    const intervals = await getBusyIntervals(USER_ID, RANGE, deps);

    expect(isoPairs(intervals)).toEqual([
      pair("2026-09-05T04:00:00.000Z", "2026-09-08T03:00:00.000Z"),
      pair("2026-09-05T04:00:00.000Z", "2026-09-06T04:00:00.000Z"),
      pair("2026-09-06T04:00:00.000Z", "2026-09-07T03:00:00.000Z"),
      pair("2026-09-07T03:00:00.000Z", "2026-09-08T03:00:00.000Z"),
    ]);
    // Three local days with one hour skipped, not three days minus an offset.
    expect(durationMs(firstInterval(intervals))).toBe(71 * HOUR_MS);
  });

  it("keeps a timed event that crosses UTC midnight verbatim", async () => {
    const { deps, http } = await setup({ timezone: CHICAGO });
    http.onFreeBusy(
      freeBusyResponse([
        period("2026-06-10T23:30:00Z", "2026-06-11T00:30:00Z"),
      ]),
    );

    // Only one end lands on midnight, so this is a late meeting, not a day.
    expect(isoPairs(await getBusyIntervals(USER_ID, RANGE, deps))).toEqual([
      pair("2026-06-10T23:30:00.000Z", "2026-06-11T00:30:00.000Z"),
    ]);
  });

  it("keeps a midnight-to-midnight event shorter than a day verbatim", async () => {
    const { deps, http } = await setup({ timezone: CHICAGO });
    http.onFreeBusy(
      freeBusyResponse([
        period("2026-06-10T00:00:00Z", "2026-06-10T12:00:00Z"),
      ]),
    );

    // Both ends on UTC midnight is not enough: the length must be whole days.
    expect(isoPairs(await getBusyIntervals(USER_ID, RANGE, deps))).toEqual([
      pair("2026-06-10T00:00:00.000Z", "2026-06-10T12:00:00.000Z"),
    ]);
  });

  it("keeps a day-long event that does not start at midnight verbatim", async () => {
    const { deps, http } = await setup({ timezone: CHICAGO });
    http.onFreeBusy(
      freeBusyResponse([
        period("2026-06-10T09:00:00Z", "2026-06-11T09:00:00Z"),
      ]),
    );

    expect(isoPairs(await getBusyIntervals(USER_ID, RANGE, deps))).toEqual([
      pair("2026-06-10T09:00:00.000Z", "2026-06-11T09:00:00.000Z"),
    ]);
  });

  it("normalizes each period independently", async () => {
    const { deps, http } = await setup({ timezone: CHICAGO });
    http.onFreeBusy(
      freeBusyResponse([
        period("2026-06-10T14:00:00Z", "2026-06-10T15:00:00Z"),
        period("2026-06-10T00:00:00Z", "2026-06-11T00:00:00Z"),
      ]),
    );

    // Order is Google's, and only the all-day entry moves.
    expect(isoPairs(await getBusyIntervals(USER_ID, RANGE, deps))).toEqual([
      pair("2026-06-10T14:00:00.000Z", "2026-06-10T15:00:00.000Z"),
      pair("2026-06-10T05:00:00.000Z", "2026-06-11T05:00:00.000Z"),
    ]);
  });

  it("falls back to UTC for an unusable stored zone, naming no value", async () => {
    const { deps, http } = await setup({ timezone: "Mars/Olympus_Mons" });
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    http.onFreeBusy(
      freeBusyResponse([
        period("2026-06-10T00:00:00Z", "2026-06-11T00:00:00Z"),
      ]),
    );

    const intervals = await getBusyIntervals(USER_ID, RANGE, deps);

    // UTC re-anchoring is a no-op, so the request costs the user a day
    // measured in the wrong zone rather than a failed request.
    expect(isoPairs(intervals)).toEqual([
      pair("2026-06-10T00:00:00.000Z", "2026-06-11T00:00:00.000Z"),
    ]);
    // `resolvableZoneOrDefault` logs at most once per process, so this asserts
    // only that nothing sensitive is written when it does.
    for (const call of errorSpy.mock.calls) {
      expectNoLeak(call.map((entry) => String(entry)).join(" "));
    }
  });
});

function firstInterval(intervals: readonly TimeInterval[]): TimeInterval {
  const interval = intervals[0];
  expect(interval, "expected at least one interval").toBeDefined();

  return interval as TimeInterval;
}

describe("computeFreeBlocks", () => {
  const WINDOW = { dayStart: WINDOW_START, dayEnd: WINDOW_END };

  it("returns the whole window when nothing is booked", async () => {
    expect(isoPairs(computeFreeBlocks([], WINDOW))).toEqual([
      pair("2026-06-10T13:00:00.000Z", "2026-06-11T03:00:00.000Z"),
    ]);
  });

  it("leaves the gaps around a single meeting", async () => {
    const free = computeFreeBlocks(
      [busy("2026-06-10T15:00:00Z", "2026-06-10T16:00:00Z")],
      WINDOW,
    );

    expect(isoPairs(free)).toEqual([
      pair("2026-06-10T13:00:00.000Z", "2026-06-10T15:00:00.000Z"),
      pair("2026-06-10T16:00:00.000Z", "2026-06-11T03:00:00.000Z"),
    ]);
  });

  it("merges overlapping meetings into one busy run", async () => {
    const free = computeFreeBlocks(
      [
        busy("2026-06-10T15:00:00Z", "2026-06-10T16:30:00Z"),
        busy("2026-06-10T16:00:00Z", "2026-06-10T17:00:00Z"),
      ],
      WINDOW,
    );

    // Two overlapping meetings leave two gaps, not three.
    expect(isoPairs(free)).toEqual([
      pair("2026-06-10T13:00:00.000Z", "2026-06-10T15:00:00.000Z"),
      pair("2026-06-10T17:00:00.000Z", "2026-06-11T03:00:00.000Z"),
    ]);
  });

  it("merges a meeting swallowed whole by a longer one", async () => {
    const free = computeFreeBlocks(
      [
        busy("2026-06-10T15:00:00Z", "2026-06-10T18:00:00Z"),
        busy("2026-06-10T16:00:00Z", "2026-06-10T17:00:00Z"),
      ],
      WINDOW,
    );

    // The inner meeting must not shorten the run it sits inside.
    expect(isoPairs(free)).toEqual([
      pair("2026-06-10T13:00:00.000Z", "2026-06-10T15:00:00.000Z"),
      pair("2026-06-10T18:00:00.000Z", "2026-06-11T03:00:00.000Z"),
    ]);
  });

  it("leaves no zero-length block between back-to-back meetings", async () => {
    const free = computeFreeBlocks(
      [
        busy("2026-06-10T15:00:00Z", "2026-06-10T16:00:00Z"),
        busy("2026-06-10T16:00:00Z", "2026-06-10T17:00:00Z"),
      ],
      WINDOW,
    );

    expect(isoPairs(free)).toEqual([
      pair("2026-06-10T13:00:00.000Z", "2026-06-10T15:00:00.000Z"),
      pair("2026-06-10T17:00:00.000Z", "2026-06-11T03:00:00.000Z"),
    ]);
    // Adjacency merges, so nothing empty can reach a caller.
    for (const block of free) {
      expect(durationMs(block)).toBeGreaterThan(0);
    }
  });

  it("merges busy periods Google reported out of order", async () => {
    const free = computeFreeBlocks(
      [
        busy("2026-06-10T18:00:00Z", "2026-06-10T19:00:00Z"),
        busy("2026-06-10T15:00:00Z", "2026-06-10T16:00:00Z"),
      ],
      WINDOW,
    );

    expect(isoPairs(free)).toEqual([
      pair("2026-06-10T13:00:00.000Z", "2026-06-10T15:00:00.000Z"),
      pair("2026-06-10T16:00:00.000Z", "2026-06-10T18:00:00.000Z"),
      pair("2026-06-10T19:00:00.000Z", "2026-06-11T03:00:00.000Z"),
    ]);
  });

  it("returns nothing when an all-day event blanks the day", async () => {
    // The re-anchored local day, which contains the whole working window.
    const free = computeFreeBlocks(
      [busy("2026-06-10T05:00:00Z", "2026-06-11T05:00:00Z")],
      WINDOW,
    );

    expect(free).toEqual([]);
  });

  it("returns nothing when meetings fill the window exactly", async () => {
    const free = computeFreeBlocks(
      [
        busy("2026-06-10T13:00:00Z", "2026-06-10T20:00:00Z"),
        busy("2026-06-10T20:00:00Z", "2026-06-11T03:00:00Z"),
      ],
      WINDOW,
    );

    expect(free).toEqual([]);
  });

  it("drops a gap shorter than the minimum block", async () => {
    const free = computeFreeBlocks(
      [
        busy("2026-06-10T13:00:00Z", "2026-06-10T15:00:00Z"),
        busy("2026-06-10T15:10:00Z", "2026-06-10T16:00:00Z"),
      ],
      WINDOW,
    );

    // Ten minutes between meetings is not a planning opportunity.
    expect(isoPairs(free)).toEqual([
      pair("2026-06-10T16:00:00.000Z", "2026-06-11T03:00:00.000Z"),
    ]);
  });

  it("keeps a gap exactly as long as the minimum block", async () => {
    const free = computeFreeBlocks(
      [
        busy("2026-06-10T13:00:00Z", "2026-06-10T15:00:00Z"),
        busy("2026-06-10T15:15:00Z", "2026-06-10T16:00:00Z"),
      ],
      WINDOW,
    );

    // The bound is inclusive: fifteen minutes is plannable.
    expect(isoPairs(free)[0]).toEqual(
      pair("2026-06-10T15:00:00.000Z", "2026-06-10T15:15:00.000Z"),
    );
    expect(DEFAULT_MIN_BLOCK_MIN).toBe(15);
  });

  it("drops a short tail at the end of the window", async () => {
    const free = computeFreeBlocks(
      [busy("2026-06-10T13:00:00Z", "2026-06-11T02:50:00Z")],
      WINDOW,
    );

    // The last ten minutes of the day go the same way as any other short gap.
    expect(free).toEqual([]);
  });

  it("honours a caller's own minimum block", async () => {
    const free = computeFreeBlocks(
      [
        busy("2026-06-10T13:00:00Z", "2026-06-10T15:00:00Z"),
        busy("2026-06-10T15:30:00Z", "2026-06-11T03:00:00Z"),
      ],
      { ...WINDOW, minBlockMin: 60 },
    );

    expect(free).toEqual([]);
    // The same day with the default minimum keeps the half hour.
    expect(
      computeFreeBlocks(
        [
          busy("2026-06-10T13:00:00Z", "2026-06-10T15:00:00Z"),
          busy("2026-06-10T15:30:00Z", "2026-06-11T03:00:00Z"),
        ],
        WINDOW,
      ),
    ).toHaveLength(1);
  });

  it("clamps a meeting that starts before the window", async () => {
    const free = computeFreeBlocks(
      [busy("2026-06-10T09:00:00Z", "2026-06-10T14:00:00Z")],
      WINDOW,
    );

    expect(isoPairs(free)).toEqual([
      pair("2026-06-10T14:00:00.000Z", "2026-06-11T03:00:00.000Z"),
    ]);
  });

  it("clamps a meeting that runs past the end of the window", async () => {
    const free = computeFreeBlocks(
      // 21:00 local through the small hours: the part outside working hours is
      // not free time the planner may use either.
      [busy("2026-06-11T02:00:00Z", "2026-06-11T09:00:00Z")],
      WINDOW,
    );

    expect(isoPairs(free)).toEqual([
      pair("2026-06-10T13:00:00.000Z", "2026-06-11T02:00:00.000Z"),
    ]);
  });

  it("ignores a meeting entirely outside the window", async () => {
    const free = computeFreeBlocks(
      [
        busy("2026-06-10T06:00:00Z", "2026-06-10T07:00:00Z"),
        busy("2026-06-11T05:00:00Z", "2026-06-11T06:00:00Z"),
      ],
      WINDOW,
    );

    expect(isoPairs(free)).toEqual([
      pair("2026-06-10T13:00:00.000Z", "2026-06-11T03:00:00.000Z"),
    ]);
  });

  it("ignores a zero-length busy period", async () => {
    const free = computeFreeBlocks(
      [busy("2026-06-10T15:00:00Z", "2026-06-10T15:00:00Z")],
      WINDOW,
    );

    expect(isoPairs(free)).toEqual([
      pair("2026-06-10T13:00:00.000Z", "2026-06-11T03:00:00.000Z"),
    ]);
  });

  it("ignores a busy period whose ends are the wrong way round", async () => {
    const free = computeFreeBlocks(
      [busy("2026-06-10T17:00:00Z", "2026-06-10T15:00:00Z")],
      WINDOW,
    );

    expect(isoPairs(free)).toEqual([
      pair("2026-06-10T13:00:00.000Z", "2026-06-11T03:00:00.000Z"),
    ]);
  });

  it("ignores a busy period built from an invalid date", async () => {
    const free = computeFreeBlocks(
      [{ start: new Date("not-a-date"), end: new Date("not-a-date") }],
      WINDOW,
    );

    // NaN comparisons are false, so it falls out of the clamp rather than
    // poisoning the arithmetic.
    expect(isoPairs(free)).toEqual([
      pair("2026-06-10T13:00:00.000Z", "2026-06-11T03:00:00.000Z"),
    ]);
  });

  for (const [label, window] of [
    ["ends before it starts", { dayStart: WINDOW_END, dayEnd: WINDOW_START }],
    ["is empty", { dayStart: WINDOW_START, dayEnd: WINDOW_START }],
  ] as const) {
    it(`returns nothing for a window that ${label}`, async () => {
      expect(computeFreeBlocks([], window)).toEqual([]);
    });
  }

  it("does not mutate the busy periods it was given", async () => {
    const periods = [
      busy("2026-06-10T15:00:00Z", "2026-06-10T16:30:00Z"),
      busy("2026-06-10T16:00:00Z", "2026-06-10T17:00:00Z"),
    ];

    computeFreeBlocks(periods, WINDOW);

    // The merge works on copies: the caller's own list is still what Google
    // reported, which `getFreeBlocksForDay` relies on for its `busy` half.
    expect(isoPairs(periods)).toEqual([
      pair("2026-06-10T15:00:00.000Z", "2026-06-10T16:30:00.000Z"),
      pair("2026-06-10T16:00:00.000Z", "2026-06-10T17:00:00.000Z"),
    ]);
  });

  it("keeps fourteen hours of day across a spring-forward window", async () => {
    // 2026-03-08 in America/Chicago: the clocks jump at 02:00, outside working
    // hours, so 08:00-22:00 local is still fourteen wall hours — 13:00Z to
    // 03:00Z, an hour earlier in UTC than the day before.
    const dstWindow = {
      dayStart: at("2026-03-08T13:00:00.000Z"),
      dayEnd: at("2026-03-09T03:00:00.000Z"),
    };
    const free = computeFreeBlocks(
      [busy("2026-03-08T19:00:00Z", "2026-03-08T20:00:00Z")],
      dstWindow,
    );

    expect(dstWindow.dayEnd.getTime() - dstWindow.dayStart.getTime()).toBe(
      14 * HOUR_MS,
    );
    expect(isoPairs(free)).toEqual([
      pair("2026-03-08T13:00:00.000Z", "2026-03-08T19:00:00.000Z"),
      pair("2026-03-08T20:00:00.000Z", "2026-03-09T03:00:00.000Z"),
    ]);
    // Six hours plus seven: the hour the clocks took is not inside the window,
    // so the free time is the window minus the meeting and nothing else.
    expect(free.reduce((total, block) => total + durationMs(block), 0)).toBe(
      13 * HOUR_MS,
    );
  });
});

describe("getFreeBlocksForDay", () => {
  it("asks Google only about the working-hours window of that local day", async () => {
    const { deps, http } = await setup({ timezone: CHICAGO });
    http.onFreeBusy(freeBusyResponse([]));

    await getFreeBlocksForDay(USER_ID, DAY, deps);

    // 08:00-22:00 in Chicago on 2026-06-10 (CDT, UTC-5).
    expect(jsonBodyOf(firstCall(http.freeBusyCalls()))).toEqual({
      timeMin: "2026-06-10T13:00:00.000Z",
      timeMax: "2026-06-11T03:00:00.000Z",
      items: [{ id: "primary" }],
    });
    expect(WORK_DAY_START_HOUR).toBe(8);
    expect(WORK_DAY_END_HOUR).toBe(22);
  });

  it("builds the window in the user's own zone", async () => {
    const { deps, http } = await setup({ timezone: TOKYO });
    http.onFreeBusy(freeBusyResponse([]));

    await getFreeBlocksForDay(USER_ID, DAY, deps);

    // Tokyo is UTC+9, so the local day starts the previous UTC day.
    expect(jsonBodyOf(firstCall(http.freeBusyCalls()))).toEqual({
      timeMin: "2026-06-09T23:00:00.000Z",
      timeMax: "2026-06-10T13:00:00.000Z",
      items: [{ id: "primary" }],
    });
  });

  it("reads only the UTC calendar fields of the date it is given", async () => {
    const { deps, http } = await setup({ timezone: CHICAGO });
    http.onFreeBusy(freeBusyResponse([]));

    // A `@db.Date` column round-trips as UTC midnight, but a caller that built
    // the date another way must not shift the window.
    await getFreeBlocksForDay(USER_ID, at("2026-06-10T18:37:11.123Z"), deps);

    expect(jsonBodyOf(firstCall(http.freeBusyCalls()))).toEqual({
      timeMin: "2026-06-10T13:00:00.000Z",
      timeMax: "2026-06-11T03:00:00.000Z",
      items: [{ id: "primary" }],
    });
  });

  it("builds a fourteen-hour window on a spring-forward day", async () => {
    const { deps, http } = await setup({ timezone: CHICAGO });
    http.onFreeBusy(freeBusyResponse([]));

    await getFreeBlocksForDay(USER_ID, at("2026-03-08T00:00:00.000Z"), deps);

    const body = jsonBodyOf(firstCall(http.freeBusyCalls())) as {
      timeMin: string;
      timeMax: string;
    };
    // The clocks jump at 02:00 local, below the working window, so both ends
    // are already CDT and the day is fourteen wall hours.
    expect(body.timeMin).toBe("2026-03-08T13:00:00.000Z");
    expect(body.timeMax).toBe("2026-03-09T03:00:00.000Z");
    expect(at(body.timeMax).getTime() - at(body.timeMin).getTime()).toBe(
      14 * HOUR_MS,
    );
  });

  it("shifts the same local window by an hour the day before the change", async () => {
    const { deps, http } = await setup({ timezone: CHICAGO });
    http.onFreeBusy(freeBusyResponse([]));

    await getFreeBlocksForDay(USER_ID, at("2026-03-07T00:00:00.000Z"), deps);

    const body = jsonBodyOf(firstCall(http.freeBusyCalls())) as {
      timeMin: string;
      timeMax: string;
    };
    // Still CST (UTC-6) on the 7th: one hour later in UTC than the 8th, which
    // is the whole reason the window is built per day rather than once.
    expect(body.timeMin).toBe("2026-03-07T14:00:00.000Z");
    expect(body.timeMax).toBe("2026-03-08T04:00:00.000Z");
    expect(at(body.timeMax).getTime() - at(body.timeMin).getTime()).toBe(
      14 * HOUR_MS,
    );
  });

  it("returns the free blocks and the busy time they came from", async () => {
    const { deps, http } = await setup({ timezone: CHICAGO });
    http.onFreeBusy(
      freeBusyResponse([
        period("2026-06-10T15:00:00Z", "2026-06-10T16:00:00Z"),
      ]),
    );

    const day = await getFreeBlocksForDay(USER_ID, DAY, deps);

    expect(sortedKeys(day)).toEqual(["busy", "free"]);
    expect(isoPairs(day.free)).toEqual([
      pair("2026-06-10T13:00:00.000Z", "2026-06-10T15:00:00.000Z"),
      pair("2026-06-10T16:00:00.000Z", "2026-06-11T03:00:00.000Z"),
    ]);
    expect(isoPairs(day.busy)).toEqual([
      pair("2026-06-10T15:00:00.000Z", "2026-06-10T16:00:00.000Z"),
    ]);
  });

  it("keeps two touching meetings as two busy entries", async () => {
    const { deps, http } = await setup({ timezone: CHICAGO });
    http.onFreeBusy(
      freeBusyResponse([
        period("2026-06-10T15:00:00Z", "2026-06-10T16:00:00Z"),
        period("2026-06-10T16:00:00Z", "2026-06-10T17:00:00Z"),
      ]),
    );

    const day = await getFreeBlocksForDay(USER_ID, DAY, deps);

    // The busy half is context for the timeline, so it is not merged — while
    // the free half still sees one run and leaves no empty gap.
    expect(isoPairs(day.busy)).toEqual([
      pair("2026-06-10T15:00:00.000Z", "2026-06-10T16:00:00.000Z"),
      pair("2026-06-10T16:00:00.000Z", "2026-06-10T17:00:00.000Z"),
    ]);
    expect(isoPairs(day.free)).toEqual([
      pair("2026-06-10T13:00:00.000Z", "2026-06-10T15:00:00.000Z"),
      pair("2026-06-10T17:00:00.000Z", "2026-06-11T03:00:00.000Z"),
    ]);
  });

  it("sorts busy time by start, whatever order Google used", async () => {
    const { deps, http } = await setup({ timezone: CHICAGO });
    http.onFreeBusy(
      freeBusyResponse([
        period("2026-06-10T18:00:00Z", "2026-06-10T19:00:00Z"),
        period("2026-06-10T15:00:00Z", "2026-06-10T16:00:00Z"),
      ]),
    );

    const day = await getFreeBlocksForDay(USER_ID, DAY, deps);

    expect(isoPairs(day.busy)).toEqual([
      pair("2026-06-10T15:00:00.000Z", "2026-06-10T16:00:00.000Z"),
      pair("2026-06-10T18:00:00.000Z", "2026-06-10T19:00:00.000Z"),
    ]);
  });

  it("clamps busy time to the window in both halves", async () => {
    const { deps, http } = await setup({ timezone: CHICAGO });
    http.onFreeBusy(
      freeBusyResponse([
        // 06:00 local, before the window opens.
        period("2026-06-10T11:00:00Z", "2026-06-10T11:30:00Z"),
        // 21:00 local into the small hours, past the window's close.
        period("2026-06-11T02:00:00Z", "2026-06-11T09:00:00Z"),
      ]),
    );

    const day = await getFreeBlocksForDay(USER_ID, DAY, deps);

    expect(isoPairs(day.busy)).toEqual([
      pair("2026-06-11T02:00:00.000Z", "2026-06-11T03:00:00.000Z"),
    ]);
    expect(isoPairs(day.free)).toEqual([
      pair("2026-06-10T13:00:00.000Z", "2026-06-11T02:00:00.000Z"),
    ]);
  });

  it("blanks the day when an all-day event covers it", async () => {
    const { deps, http } = await setup({ timezone: CHICAGO });
    http.onFreeBusy(
      freeBusyResponse([
        period("2026-06-10T00:00:00Z", "2026-06-11T00:00:00Z"),
      ]),
    );

    const day = await getFreeBlocksForDay(USER_ID, DAY, deps);

    // Re-anchored to local midnights, the event swallows the whole window.
    expect(day.free).toEqual([]);
    expect(isoPairs(day.busy)).toEqual([
      pair("2026-06-10T13:00:00.000Z", "2026-06-11T03:00:00.000Z"),
    ]);
  });

  it("returns a single full-window block for an empty day", async () => {
    const { deps, http } = await setup({ timezone: CHICAGO });
    http.onFreeBusy(freeBusyResponse([]));

    const day = await getFreeBlocksForDay(USER_ID, DAY, deps);

    expect(isoPairs(day.free)).toEqual([
      pair("2026-06-10T13:00:00.000Z", "2026-06-11T03:00:00.000Z"),
    ]);
    expect(day.busy).toEqual([]);
  });

  it("surfaces a lost grant rather than an empty day", async () => {
    const { deps, db, http } = await setup({ scopes: NARROW_SCOPE_STRING });

    const err = await rejectionOf(getFreeBlocksForDay(USER_ID, DAY, deps));

    // A caller must not mistake "we cannot read the calendar" for "the day is
    // free".
    expect(expectSafeAppError(err, 503, db).message).toBe(
      GOOGLE_REAUTH_MESSAGE,
    );
    expect(http.calls).toHaveLength(0);
  });

  it("refreshes a stale token on the day read too", async () => {
    const { deps, db, http } = await setup({ timezone: CHICAGO });
    http.onFreeBusy(jsonResponse({}, 401), freeBusyResponse([]));
    http.onToken(tokenResponse());

    const day = await getFreeBlocksForDay(USER_ID, DAY, deps);

    expect(day.free).toHaveLength(1);
    expect(http.tokenCalls()).toHaveLength(1);
    expect(decrypt(db.row().accessTokenEnc, accessContext(USER_ID))).toBe(
      REFRESHED_ACCESS_TOKEN,
    );
  });
});

describe("the Calendar scope", () => {
  it("is one of the scopes sign-in requests", async () => {
    // Scope drift guard: this module spells the scope out independently, so a
    // renamed or dropped request scope would otherwise only fail in
    // production, after the next consent.
    expect(new Set<string>(GOOGLE_SCOPES).has(CALENDAR_READONLY_SCOPE)).toBe(
      true,
    );
  });

  it("is a whole scope URL, not a prefix", async () => {
    expect(CALENDAR_READONLY_SCOPE).toBe(
      "https://www.googleapis.com/auth/calendar.readonly",
    );
  });
});

describe("calendar service logging", () => {
  it("writes nothing to the console on any path", async () => {
    const spies = {
      log: vi.spyOn(console, "log").mockImplementation(() => undefined),
      info: vi.spyOn(console, "info").mockImplementation(() => undefined),
      warn: vi.spyOn(console, "warn").mockImplementation(() => undefined),
      error: vi.spyOn(console, "error").mockImplementation(() => undefined),
      debug: vi.spyOn(console, "debug").mockImplementation(() => undefined),
    };

    // One pass over every branch that could be tempted to log: the happy read,
    // the refresh, a lost grant, an upstream failure, a dropped connection,
    // and the day read.
    const happy = await setup();
    happy.http.onFreeBusy(
      freeBusyResponse([
        period("2026-06-10T15:00:00Z", "2026-06-10T16:00:00Z"),
      ]),
    );
    await getBusyIntervals(USER_ID, RANGE, happy.deps);

    const refreshed = await setup();
    refreshed.http.onFreeBusy(jsonResponse({}, 401), freeBusyResponse([]));
    refreshed.http.onToken(
      tokenResponse({ refresh_token: ROTATED_REFRESH_TOKEN }),
    );
    await getFreeBlocksForDay(USER_ID, DAY, refreshed.deps);

    const lost = await setup({ refreshToken: null });
    lost.http.onFreeBusy(jsonResponse({}, 401));
    await getBusyIntervals(USER_ID, RANGE, lost.deps).catch(() => undefined);

    const broken = await setup();
    broken.http.onFreeBusy(
      jsonResponse({ error: { message: UPSTREAM_TEXT } }, 500),
    );
    await getBusyIntervals(USER_ID, RANGE, broken.deps).catch(() => undefined);

    const dropped = await setup();
    dropped.http.onFreeBusy(() =>
      Promise.reject(new Error(`socket hang up ${UPSTREAM_TEXT}`)),
    );
    await getBusyIntervals(USER_ID, RANGE, dropped.deps).catch(() => undefined);

    const missing = await setup({ withoutUser: true });
    await getBusyIntervals(USER_ID, RANGE, missing.deps).catch(() => undefined);

    computeFreeBlocks([busy("2026-06-10T15:00:00Z", "2026-06-10T16:00:00Z")], {
      dayStart: WINDOW_START,
      dayEnd: WINDOW_END,
    });

    // Every value this module handles is a token or a calendar, so the bar is
    // silence rather than redaction.
    const calls = Object.values(spies).flatMap((spy) => spy.mock.calls);
    expect(calls).toHaveLength(0);

    const written = calls
      .flat()
      .map((entry) =>
        typeof entry === "string" ? entry : JSON.stringify(entry),
      )
      .join(" ");
    expectNoLeak(written, [
      ...happy.db.ciphertexts(),
      ...refreshed.db.ciphertexts(),
    ]);
  });

  it("returns no token to its callers", async () => {
    const { deps, db, http } = await setup();
    http.onFreeBusy(jsonResponse({}, 401), freeBusyResponse([]));
    http.onToken(tokenResponse({ refresh_token: ROTATED_REFRESH_TOKEN }));

    const day = await getFreeBlocksForDay(USER_ID, DAY, deps);

    // The return value is instants only — no token, no address, no ciphertext
    // rides along on it.
    expectNoLeak(JSON.stringify(day), db.ciphertexts());
    expect(sortedKeys(day)).toEqual(["busy", "free"]);
  });
});
