import type { TaskOutcome, TimezoneSource } from "@mise/shared";
import session from "express-session";
import passport from "passport";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `@mise/db` is mocked at the module boundary, the same way `plan.test.ts`
// and `settings.test.ts` do it: these tests drive the real app — session,
// Passport, the gate, the rollover, the real validator and the real
// `getDaySummary`/`aggregateDaySummary` — so the database is the only
// stand-in. The business logic (windowing, clipping, per-task aggregation) is
// `services/summary.test.ts`'s own; what these tests own is what the route
// does with the five Prisma statements the service issues, keyed by the
// session's own user id. `user.findUnique` is shared by two callers, dispatched
// on its `select`, exactly as in `plan.test.ts`.
const db = vi.hoisted(() => ({
  findUnique: vi.fn(),
  dailyPlanFindUnique: vi.fn(),
  segmentFindMany: vi.fn(),
  sessionTaskFindMany: vi.fn(),
  taskCount: vi.fn(),
  daySummaryFindUnique: vi.fn(),
  daySummaryUpsert: vi.fn(),
  claimDay: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock("@mise/db", () => ({
  prisma: {
    user: { findUnique: db.findUnique, updateMany: db.claimDay },
    dailyPlan: { findUnique: db.dailyPlanFindUnique },
    sessionSegment: { findMany: db.segmentFindMany },
    sessionTask: { findMany: db.sessionTaskFindMany },
    task: { count: db.taskCount },
    daySummary: {
      findUnique: db.daySummaryFindUnique,
      upsert: db.daySummaryUpsert,
    },
    $transaction: db.transaction,
  },
}));

// The narrator is a double, never the real SDK, as the parser is in
// `routes/dump.test.ts`: this file is about what the route does with the
// service's outcome (`services/dayNarrative.test.ts` owns the Claude call).
const narrator = vi.hoisted(() => ({ writeDayNarrative: vi.fn() }));

vi.mock("../services/dayNarrative.js", () => ({
  writeDayNarrative: narrator.writeDayNarrative,
}));

import { STATUS_CODES } from "node:http";

import { createApp } from "../app.js";
import { configurePassport } from "../auth/passport.js";
import { SESSION_COOKIE_NAME } from "../auth/session.js";
import { AppError } from "../errors.js";
import {
  NARRATIVE_RATE_LIMIT_MAX,
  NARRATIVE_RATE_LIMIT_WINDOW_MS,
} from "./summary.js";

const USER_A_ID = "user-cuid-m7t1-a";
const USER_B_ID = "user-cuid-m7t1-b";

const SESSION_USER_A = {
  id: USER_A_ID,
  email: "chef-a@example.com",
  name: "Chef A",
};
const SESSION_USER_B = {
  id: USER_B_ID,
  email: "chef-b@example.com",
  name: "Chef B",
};

/** A row of the fake `User` table, in the columns either caller selects. */
interface UserRow {
  id: string;
  email: string;
  name: string | null;
  timezone: string;
  timezoneSource: TimezoneSource;
}

function defaultUserTable(): UserRow[] {
  return [
    {
      ...SESSION_USER_A,
      timezone: "America/Chicago",
      timezoneSource: "EXPLICIT",
    },
    {
      ...SESSION_USER_B,
      timezone: "Asia/Tokyo",
      timezoneSource: "EXPLICIT",
    },
  ];
}

let users: UserRow[] = [];

function rowOf(id: string): UserRow | undefined {
  return users.find((user) => user.id === id);
}

interface FindArgs {
  where: { id: string };
  select: Record<string, true>;
}

/** `user.findUnique` for both `deserializeUser` and `getDaySummary`'s zone read. */
function findUniqueDouble(args: FindArgs): Promise<unknown> {
  const row = rowOf(args.where.id);

  if (args.select.timezone === true) {
    return Promise.resolve(
      row === undefined ? null : { timezone: row.timezone },
    );
  }

  return Promise.resolve(
    row === undefined ? null : { id: row.id, email: row.email, name: row.name },
  );
}

/** The rollover's transaction: the house `(run) => run(tx)` shape. */
function runInTransaction<T>(
  run: (tx: {
    user: {
      findUnique: (args: FindArgs) => Promise<{ timezone: string } | null>;
      updateMany: (args: unknown) => Promise<{ count: number }>;
    };
    task: { updateMany: (args: unknown) => Promise<{ count: number }> };
  }) => Promise<T>,
): Promise<T> {
  return run({
    user: {
      findUnique: ({ where }) => {
        const row = rowOf(where.id);

        return Promise.resolve(
          row === undefined ? null : { timezone: row.timezone },
        );
      },
      updateMany: (args) => db.claimDay(args) as Promise<{ count: number }>,
    },
    task: {
      updateMany: () => Promise.resolve({ count: 0 }),
    },
  });
}

/** One seeded block of a user's stored plan, in `getDaySummary`'s join shape. */
interface SeedPlanBlock {
  userId: string;
  date: string; // YYYY-MM-DD
  taskId: string;
  title: string;
  scheduledStart: Date;
  scheduledEnd: Date;
}

/** One seeded session segment, in `getDaySummary`'s join shape. */
interface SeedSegment {
  userId: string;
  taskId: string;
  title: string;
  startedAt: Date;
  endedAt: Date | null;
}

/** One seeded outcome row, in `getDaySummary`'s join shape. */
interface SeedSessionTask {
  userId: string;
  taskId: string;
  title: string;
  outcome: TaskOutcome | null;
  note: string | null;
  sessionEndedAt: Date;
}

let planBlocks: SeedPlanBlock[] = [];
let segments: SeedSegment[] = [];
let sessionTasks: SeedSessionTask[] = [];
let deferredCounts: Record<string, number> = {};

/** Every call `getDaySummary` made to each statement, for scope assertions. */
const calls = {
  dailyPlan: [] as { where: { userId_date: { userId: string; date: Date } } }[],
  segment: [] as { where: { session: { userId: string } } }[],
  sessionTask: [] as { where: { session: { userId: string } } }[],
  taskCount: [] as { where: { userId: string } }[],
};

function toDayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function dailyPlanFindUniqueDouble(args: {
  where: { userId_date: { userId: string; date: Date } };
}): Promise<{ blocks: unknown[] } | null> {
  calls.dailyPlan.push(args);
  const { userId, date } = args.where.userId_date;
  const dateKey = toDayKey(date);
  const blocks = planBlocks
    .filter((block) => block.userId === userId && block.date === dateKey)
    .map((block) => ({
      taskId: block.taskId,
      scheduledStart: block.scheduledStart,
      scheduledEnd: block.scheduledEnd,
      task: { title: block.title },
    }));

  return Promise.resolve(blocks.length === 0 ? null : { blocks });
}

function segmentFindManyDouble(args: {
  where: { session: { userId: string } };
}): Promise<unknown[]> {
  calls.segment.push(args);
  const { userId } = args.where.session;

  return Promise.resolve(
    segments
      .filter((segment) => segment.userId === userId)
      .map((segment) => ({
        taskId: segment.taskId,
        startedAt: segment.startedAt,
        endedAt: segment.endedAt,
        task: { title: segment.title },
      })),
  );
}

function sessionTaskFindManyDouble(args: {
  where: { session: { userId: string } };
}): Promise<unknown[]> {
  calls.sessionTask.push(args);
  const { userId } = args.where.session;

  return Promise.resolve(
    sessionTasks
      .filter((row) => row.userId === userId)
      .map((row) => ({
        taskId: row.taskId,
        outcome: row.outcome,
        note: row.note,
        task: { title: row.title },
        session: { endedAt: row.sessionEndedAt },
      })),
  );
}

function taskCountDouble(args: { where: { userId: string } }): Promise<number> {
  calls.taskCount.push(args);

  return Promise.resolve(deferredCounts[args.where.userId] ?? 0);
}

/** A row of the fake `DaySummary` table. */
interface NarrativeRow {
  userId: string;
  date: string; // YYYY-MM-DD
  narrative: string;
  updatedAt: Date;
}

let narratives: NarrativeRow[] = [];

interface NarrativeKey {
  where: { userId_date: { userId: string; date: Date } };
}

function narrativeRowFor(args: NarrativeKey): NarrativeRow | undefined {
  const { userId, date } = args.where.userId_date;

  return narratives.find(
    (row) => row.userId === userId && row.date === toDayKey(date),
  );
}

/** `daySummary.findUnique`: applies the statement's own composite key. */
function daySummaryFindUniqueDouble(
  args: NarrativeKey,
): Promise<{ narrative: string; updatedAt: Date } | null> {
  const row = narrativeRowFor(args);

  return Promise.resolve(
    row === undefined
      ? null
      : { narrative: row.narrative, updatedAt: row.updatedAt },
  );
}

/**
 * `daySummary.upsert`: creates or replaces by the composite key, stamping
 * `updatedAt` from the clock the way `@updatedAt` does.
 */
function daySummaryUpsertDouble(
  args: NarrativeKey & {
    create: { userId: string; date: Date; narrative: string };
    update: { narrative: string };
  },
): Promise<{ narrative: string; updatedAt: Date }> {
  const existing = narrativeRowFor(args);
  const updatedAt = new Date();

  if (existing === undefined) {
    narratives.push({
      userId: args.create.userId,
      date: toDayKey(args.create.date),
      narrative: args.create.narrative,
      updatedAt,
    });

    return Promise.resolve({ narrative: args.create.narrative, updatedAt });
  }

  existing.narrative = args.update.narrative;
  existing.updatedAt = updatedAt;

  return Promise.resolve({ narrative: existing.narrative, updatedAt });
}

/** Set while a Google strategy double is installed; see `afterEach`. */
let stubInstalled = false;

/**
 * Replaces the Google strategy with a double that succeeds as `user`, so a
 * test can get a signed-in cookie for a chosen identity without talking to
 * Google. Must be called *after* `createApp`, which re-registers the real
 * strategy by the same name.
 */
function useSuccessStrategy(user: Express.User): void {
  const strategy = {
    name: "google",
    authenticate(this: { success(user: Express.User): void }) {
      this.success(user);
    },
  };

  passport.use(strategy as unknown as passport.Strategy);
  stubInstalled = true;
}

function buildApp() {
  return createApp({ sessionStore: new session.MemoryStore() });
}

function setCookieHeaders(response: {
  headers: Record<string, unknown>;
}): string[] {
  const raw = response.headers["set-cookie"];
  if (Array.isArray(raw)) {
    return raw as string[];
  }

  return typeof raw === "string" ? [raw] : [];
}

function sessionCookie(response: { headers: Record<string, unknown> }): string {
  const cookie = setCookieHeaders(response).find((value) =>
    value.startsWith(`${SESSION_COOKIE_NAME}=`),
  );
  expect(
    cookie,
    `expected a ${SESSION_COOKIE_NAME} Set-Cookie header`,
  ).toBeDefined();

  return (cookie as string).split(";")[0] ?? "";
}

/** Both sign-in legs with the success double for `user`; returns the cookie. */
async function signInAs(
  app: ReturnType<typeof createApp>,
  user: Express.User,
): Promise<string> {
  if (stubInstalled) {
    passport.unuse("google");
    configurePassport();
    stubInstalled = false;
  }

  const start = await request(app).get("/api/auth/google");
  expect(start.status).toBe(302);

  useSuccessStrategy(user);
  const callback = await request(app)
    .get("/api/auth/google/callback?code=fake-auth-code")
    .set("Cookie", sessionCookie(start));
  expect(callback.status).toBe(302);

  return sessionCookie(callback);
}

async function signedInApp(
  user: Express.User = SESSION_USER_A,
): Promise<{ app: ReturnType<typeof createApp>; cookie: string }> {
  const app = buildApp();

  return { app, cookie: await signInAs(app, user) };
}

/** No summary statement reached the columns — any of the four. */
function expectNoSummaryStatement(): void {
  expect(calls.dailyPlan).toHaveLength(0);
  expect(calls.segment).toHaveLength(0);
  expect(calls.sessionTask).toHaveLength(0);
  expect(calls.taskCount).toHaveLength(0);
}

// Distinctive, so a leak into a log line is unambiguous.
const NARRATIVE_TEXT = "You planned one thing. narrative-sentinel-2c8e";
const TITLE_SENTINEL = "Chop onions title-sentinel-5a1d";
const NOTE_SENTINEL = "diced note-sentinel-7f3b";

/** Noon in Chicago on the 8th: "today" for user A is `TODAY`. */
const TODAY = "2026-12-08";
const NOON_CHICAGO = new Date("2026-12-08T18:00:00.000Z");

/** Gives user A a planned, worked, reported-on task on `date`. */
function seedBusyDay(date = TODAY, userId = USER_A_ID): void {
  planBlocks.push({
    userId,
    date,
    taskId: "task-a-planned",
    title: TITLE_SENTINEL,
    scheduledStart: new Date(`${date}T15:00:00.000Z`),
    scheduledEnd: new Date(`${date}T15:30:00.000Z`),
  });
  segments.push({
    userId,
    taskId: "task-a-planned",
    title: TITLE_SENTINEL,
    startedAt: new Date(`${date}T15:00:00.000Z`),
    endedAt: new Date(`${date}T15:30:00.000Z`),
  });
  sessionTasks.push({
    userId,
    taskId: "task-a-planned",
    title: TITLE_SENTINEL,
    outcome: "DONE",
    note: NOTE_SENTINEL,
    sessionEndedAt: new Date(`${date}T15:30:00.000Z`),
  });
}

function atNoonChicago(): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOON_CHICAGO);
}

describe("the summary router", () => {
  beforeEach(() => {
    vi.stubEnv("SESSION_SECRET", "test-session-secret");
    // `deserializeUser` re-checks the allowlist on every request, so the
    // signed-in fixture has to be on it or every gated route answers 401.
    vi.stubEnv("ALLOWED_EMAILS", "chef-a@example.com,chef-b@example.com");
    vi.stubEnv("GOOGLE_CLIENT_ID", "test-client-id");
    vi.stubEnv("GOOGLE_CLIENT_SECRET", "test-client-secret");
    vi.stubEnv(
      "GOOGLE_CALLBACK_URL",
      "http://localhost:3000/api/auth/google/callback",
    );
    vi.stubEnv("WEB_ORIGIN", "http://localhost:5173");

    users = defaultUserTable();
    planBlocks = [];
    segments = [];
    sessionTasks = [];
    deferredCounts = {};
    narratives = [];
    calls.dailyPlan.length = 0;
    calls.segment.length = 0;
    calls.sessionTask.length = 0;
    calls.taskCount.length = 0;

    for (const spy of [
      db.findUnique,
      db.dailyPlanFindUnique,
      db.segmentFindMany,
      db.sessionTaskFindMany,
      db.taskCount,
      db.daySummaryFindUnique,
      db.daySummaryUpsert,
      db.claimDay,
      db.transaction,
      narrator.writeDayNarrative,
    ]) {
      spy.mockReset();
    }

    db.findUnique.mockImplementation(findUniqueDouble);
    db.dailyPlanFindUnique.mockImplementation(dailyPlanFindUniqueDouble);
    db.segmentFindMany.mockImplementation(segmentFindManyDouble);
    db.sessionTaskFindMany.mockImplementation(sessionTaskFindManyDouble);
    db.taskCount.mockImplementation(taskCountDouble);
    db.daySummaryFindUnique.mockImplementation(daySummaryFindUniqueDouble);
    db.daySummaryUpsert.mockImplementation(daySummaryUpsertDouble);
    narrator.writeDayNarrative.mockResolvedValue(NARRATIVE_TEXT);
    // Today's rollover is already done, so it claims nothing and defers
    // nothing — the state every test here is set up for.
    db.claimDay.mockResolvedValue({ count: 0 });
    db.transaction.mockImplementation(runInTransaction);
  });

  afterEach(() => {
    if (stubInstalled) {
      passport.unuse("google");
      configurePassport();
      stubInstalled = false;
    }

    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe("an empty day", () => {
    it("answers 200 with the documented empty shape, never a 404", async () => {
      // Noon in Chicago: nowhere near a local-day boundary, so "today" is
      // unambiguous and the fixed clock is only here to make the date key
      // deterministic.
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-12-08T18:00:00.000Z"));
      const { app, cookie } = await signedInApp(SESSION_USER_A);

      const response = await request(app)
        .get("/api/summary")
        .set("Cookie", cookie);

      expect(response.status).toBe(200);
      expect(response.headers["content-type"]).toMatch(/application\/json/);
      expect(response.body).toEqual({
        date: "2026-12-08",
        tasks: [],
        totals: { planned: 0, actual: 0, unplanned: 0 },
        counts: { completed: 0, deferred: 0 },
        narrative: null,
        narrativeUpdatedAt: null,
      });
    });

    it("answers 200 with the empty shape for an explicit past date too", async () => {
      const { app, cookie } = await signedInApp(SESSION_USER_A);

      const response = await request(app)
        .get("/api/summary?date=2026-01-15")
        .set("Cookie", cookie);

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        date: "2026-01-15",
        tasks: [],
        totals: { planned: 0, actual: 0, unplanned: 0 },
        counts: { completed: 0, deferred: 0 },
        narrative: null,
        narrativeUpdatedAt: null,
      });
    });
  });

  describe("validation", () => {
    it.each([
      { label: "a non-ISO word", date: "yesterday" },
      { label: "an impossible calendar date", date: "2026-13-40" },
      {
        label: "a full timestamp, not a date",
        date: "2026-12-08T00:00:00.000Z",
      },
      { label: "a slash-separated date", date: "2026/12/08" },
    ])("refuses $label with a 400 and no statement", async ({ date }) => {
      const { app, cookie } = await signedInApp(SESSION_USER_A);

      const response = await request(app)
        .get(`/api/summary?date=${encodeURIComponent(date)}`)
        .set("Cookie", cookie);

      expect(response.status).toBe(400);
      expect(response.body.error).toBe("Validation failed");
      expect(response.body.fields).toHaveProperty("date");
      expectNoSummaryStatement();
    });

    it("refuses an unknown query key with a 400 and no statement", async () => {
      const { app, cookie } = await signedInApp(SESSION_USER_A);

      const response = await request(app)
        .get("/api/summary?foo=bar")
        .set("Cookie", cookie);

      expect(response.status).toBe(400);
      expect(response.body.error).toBe("Validation failed");
      expectNoSummaryStatement();
    });
  });

  describe("the timezone boundary", () => {
    it("resolves the local day, not the UTC one, for work done late at night", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      // 23:00 CST (America/Chicago is UTC-6 in December, no DST) on the 8th is
      // 05:00 UTC on the 9th — a UTC-day truncation of "now" would answer the
      // 9th, a day that, in the user's own clock, has not started yet.
      vi.setSystemTime(new Date("2026-12-09T05:00:00.000Z"));
      const { app, cookie } = await signedInApp(SESSION_USER_A);

      const response = await request(app)
        .get("/api/summary")
        .set("Cookie", cookie);

      expect(response.status).toBe(200);
      expect(response.body.date).toBe("2026-12-08");
      // The window the service actually queried against, not just the
      // response's own label: the `@db.Date` representation of the correct
      // local day, UTC midnight of the 8th — not the 9th.
      expect(calls.dailyPlan).toHaveLength(1);
      expect(calls.dailyPlan[0]?.where.userId_date).toEqual({
        userId: USER_A_ID,
        date: new Date("2026-12-08T00:00:00.000Z"),
      });
    });

    it("resolves a day ahead of UTC for a zone that sits ahead of it", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      // 05:00 UTC on the 9th is already 14:00 on the 9th in Tokyo (UTC+9) — the
      // opposite skew from the Chicago case above.
      vi.setSystemTime(new Date("2026-12-09T05:00:00.000Z"));
      const { app, cookie } = await signedInApp(SESSION_USER_B);

      const response = await request(app)
        .get("/api/summary")
        .set("Cookie", cookie);

      expect(response.status).toBe(200);
      expect(response.body.date).toBe("2026-12-09");
      expect(calls.dailyPlan[0]?.where.userId_date).toEqual({
        userId: USER_B_ID,
        date: new Date("2026-12-09T00:00:00.000Z"),
      });
    });
  });

  describe("cross-user isolation", () => {
    beforeEach(() => {
      const date = "2026-12-08";

      planBlocks = [
        {
          userId: USER_A_ID,
          date,
          taskId: "task-a-planned",
          title: "Chop onions",
          scheduledStart: new Date("2026-12-08T15:00:00.000Z"),
          scheduledEnd: new Date("2026-12-08T15:30:00.000Z"),
        },
      ];
      segments = [
        {
          userId: USER_A_ID,
          taskId: "task-a-planned",
          title: "Chop onions",
          startedAt: new Date("2026-12-08T15:00:00.000Z"),
          endedAt: new Date("2026-12-08T15:30:00.000Z"),
        },
      ];
      sessionTasks = [
        {
          userId: USER_A_ID,
          taskId: "task-a-planned",
          title: "Chop onions",
          outcome: "DONE",
          note: "diced",
          sessionEndedAt: new Date("2026-12-08T15:30:00.000Z"),
        },
      ];
      deferredCounts = { [USER_A_ID]: 3 };
    });

    it("never surfaces another user's seeded tasks, totals or deferred count", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      // Noon UTC is the 8th in both Chicago (06:00) and Tokyo (21:00), so
      // "today" names the same calendar day for whichever user signs in.
      vi.setSystemTime(new Date("2026-12-08T12:00:00.000Z"));
      const { app, cookie } = await signedInApp(SESSION_USER_B);

      const response = await request(app)
        .get("/api/summary")
        .set("Cookie", cookie);

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        date: "2026-12-08",
        tasks: [],
        totals: { planned: 0, actual: 0, unplanned: 0 },
        counts: { completed: 0, deferred: 0 },
        narrative: null,
        narrativeUpdatedAt: null,
      });
      // Every statement the request issued carried user B's id alone.
      expect(
        calls.dailyPlan.map((call) => call.where.userId_date.userId),
      ).toEqual([USER_B_ID]);
      expect(calls.segment.map((call) => call.where.session.userId)).toEqual([
        USER_B_ID,
      ]);
      expect(
        calls.sessionTask.map((call) => call.where.session.userId),
      ).toEqual([USER_B_ID]);
      expect(calls.taskCount.map((call) => call.where.userId)).toEqual([
        USER_B_ID,
      ]);
    });

    it("answers the owning user's own data when signed in as that user", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-12-08T12:00:00.000Z"));
      const { app, cookie } = await signedInApp(SESSION_USER_A);

      const response = await request(app)
        .get("/api/summary")
        .set("Cookie", cookie);

      expect(response.status).toBe(200);
      expect(response.body.tasks).toEqual([
        {
          taskId: "task-a-planned",
          title: "Chop onions",
          plannedMin: 30,
          actualMin: 30,
          outcome: "DONE",
          note: "diced",
        },
      ]);
      expect(response.body.counts).toEqual({ completed: 1, deferred: 3 });
    });
  });

  describe("the auth gate", () => {
    it("refuses an unauthenticated request before any statement", async () => {
      const response = await request(buildApp()).get("/api/summary");

      expect(response.status).toBe(401);
      expect(response.body).toEqual({ error: "Unauthorized" });
      expect(db.findUnique).not.toHaveBeenCalled();
      expectNoSummaryStatement();
    });

    it("refuses an unauthenticated request even with a valid date", async () => {
      const response = await request(buildApp()).get(
        "/api/summary?date=2026-12-08",
      );

      expect(response.status).toBe(401);
      expect(response.body).toEqual({ error: "Unauthorized" });
      expectNoSummaryStatement();
    });
  });

  describe("the stored narrative on GET", () => {
    it("is null, with a null timestamp, when the day has no row", async () => {
      const { app, cookie } = await signedInApp(SESSION_USER_A);

      const response = await request(app)
        .get(`/api/summary?date=${TODAY}`)
        .set("Cookie", cookie);

      expect(response.status).toBe(200);
      expect(response.body.narrative).toBeNull();
      expect(response.body.narrativeUpdatedAt).toBeNull();
    });

    it("returns the stored text and when it was written", async () => {
      narratives = [
        {
          userId: USER_A_ID,
          date: TODAY,
          narrative: "You planned one thing.",
          updatedAt: new Date("2026-12-08T23:10:00.000Z"),
        },
      ];
      const { app, cookie } = await signedInApp(SESSION_USER_A);

      const response = await request(app)
        .get(`/api/summary?date=${TODAY}`)
        .set("Cookie", cookie);

      expect(response.body.narrative).toBe("You planned one thing.");
      expect(response.body.narrativeUpdatedAt).toBe("2026-12-08T23:10:00.000Z");
    });

    it("does not return another day's narrative", async () => {
      narratives = [
        {
          userId: USER_A_ID,
          date: "2026-12-07",
          narrative: "Yesterday's account.",
          updatedAt: new Date("2026-12-07T23:10:00.000Z"),
        },
      ];
      const { app, cookie } = await signedInApp(SESSION_USER_A);

      const response = await request(app)
        .get(`/api/summary?date=${TODAY}`)
        .set("Cookie", cookie);

      expect(response.body.narrative).toBeNull();
    });

    it("never returns another user's row, and reads by the session's own id", async () => {
      narratives = [
        {
          userId: USER_A_ID,
          date: TODAY,
          narrative: "User A's account.",
          updatedAt: new Date("2026-12-08T23:10:00.000Z"),
        },
      ];
      const { app, cookie } = await signedInApp(SESSION_USER_B);

      const response = await request(app)
        .get(`/api/summary?date=${TODAY}`)
        .set("Cookie", cookie);

      expect(response.status).toBe(200);
      expect(response.body.narrative).toBeNull();
      expect(response.body.narrativeUpdatedAt).toBeNull();
      expect(db.daySummaryFindUnique).toHaveBeenCalledTimes(1);
      expect(db.daySummaryFindUnique.mock.calls[0]?.[0]).toMatchObject({
        where: { userId_date: { userId: USER_B_ID } },
      });
    });

    it("writes nothing and calls no narrator", async () => {
      seedBusyDay();
      const { app, cookie } = await signedInApp(SESSION_USER_A);

      await request(app)
        .get(`/api/summary?date=${TODAY}`)
        .set("Cookie", cookie)
        .expect(200);

      expect(db.daySummaryUpsert).not.toHaveBeenCalled();
      expect(narrator.writeDayNarrative).not.toHaveBeenCalled();
    });
  });

  describe("POST /narrative", () => {
    describe("the happy path", () => {
      it("narrates the day's summary once, stores the text and returns it", async () => {
        atNoonChicago();
        seedBusyDay();
        deferredCounts = { [USER_A_ID]: 2 };
        const { app, cookie } = await signedInApp(SESSION_USER_A);

        const response = await request(app)
          .post("/api/summary/narrative")
          .set("Cookie", cookie)
          .send({ date: TODAY });

        expect(response.status).toBe(200);
        expect(response.headers["content-type"]).toMatch(/application\/json/);
        expect(response.body).toEqual({
          narrative: NARRATIVE_TEXT,
          narrativeUpdatedAt: NOON_CHICAGO.toISOString(),
        });

        // One call, and its only input is the existing summary data.
        expect(narrator.writeDayNarrative).toHaveBeenCalledTimes(1);
        expect(narrator.writeDayNarrative.mock.calls[0]).toEqual([
          {
            date: TODAY,
            tasks: [
              {
                taskId: "task-a-planned",
                title: TITLE_SENTINEL,
                plannedMin: 30,
                actualMin: 30,
                outcome: "DONE",
                note: NOTE_SENTINEL,
              },
            ],
            totals: { planned: 30, actual: 30, unplanned: 0 },
            counts: { completed: 1, deferred: 2 },
          },
        ]);

        expect(narratives).toEqual([
          {
            userId: USER_A_ID,
            date: TODAY,
            narrative: NARRATIVE_TEXT,
            updatedAt: NOON_CHICAGO,
          },
        ]);
      });

      it("is what the next GET for that day returns", async () => {
        atNoonChicago();
        seedBusyDay();
        const { app, cookie } = await signedInApp(SESSION_USER_A);

        const written = await request(app)
          .post("/api/summary/narrative")
          .set("Cookie", cookie)
          .send({ date: TODAY });
        const read = await request(app)
          .get(`/api/summary?date=${TODAY}`)
          .set("Cookie", cookie);

        expect(read.body.narrative).toBe(written.body.narrative);
        expect(read.body.narrativeUpdatedAt).toBe(
          written.body.narrativeUpdatedAt,
        );
      });

      it("replaces the text and moves the timestamp when asked again", async () => {
        atNoonChicago();
        seedBusyDay();
        const { app, cookie } = await signedInApp(SESSION_USER_A);

        const first = await request(app)
          .post("/api/summary/narrative")
          .set("Cookie", cookie)
          .send({ date: TODAY });

        vi.setSystemTime(new Date(NOON_CHICAGO.getTime() + 60_000));
        narrator.writeDayNarrative.mockResolvedValue("A second account.");
        const second = await request(app)
          .post("/api/summary/narrative")
          .set("Cookie", cookie)
          .send({ date: TODAY });

        expect(second.status).toBe(200);
        expect(second.body.narrative).toBe("A second account.");
        expect(
          Date.parse(second.body.narrativeUpdatedAt as string),
        ).toBeGreaterThan(Date.parse(first.body.narrativeUpdatedAt as string));
        // Replaced in place: still one row for the day.
        expect(narratives).toHaveLength(1);
        expect(narratives[0]?.narrative).toBe("A second account.");
      });

      it("writes up a past day", async () => {
        atNoonChicago();
        seedBusyDay("2026-12-01");
        const { app, cookie } = await signedInApp(SESSION_USER_A);

        const response = await request(app)
          .post("/api/summary/narrative")
          .set("Cookie", cookie)
          .send({ date: "2026-12-01" });

        expect(response.status).toBe(200);
        expect(narratives[0]?.date).toBe("2026-12-01");
      });

      it("carries the session's user on every statement, the upsert included", async () => {
        atNoonChicago();
        seedBusyDay();
        const { app, cookie } = await signedInApp(SESSION_USER_A);

        await request(app)
          .post("/api/summary/narrative")
          .set("Cookie", cookie)
          .send({ date: TODAY })
          .expect(200);

        expect(calls.dailyPlan[0]?.where.userId_date.userId).toBe(USER_A_ID);
        expect(calls.segment[0]?.where.session.userId).toBe(USER_A_ID);
        expect(calls.sessionTask[0]?.where.session.userId).toBe(USER_A_ID);
        expect(calls.taskCount[0]?.where.userId).toBe(USER_A_ID);
        expect(db.daySummaryUpsert).toHaveBeenCalledTimes(1);
        expect(db.daySummaryUpsert.mock.calls[0]?.[0]).toMatchObject({
          where: { userId_date: { userId: USER_A_ID } },
          create: { userId: USER_A_ID },
        });
        expect(JSON.stringify(db.daySummaryUpsert.mock.calls)).not.toContain(
          USER_B_ID,
        );
      });

      it("keeps one user's write-up out of another user's day", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        // Noon UTC is the 8th in both Chicago and Tokyo.
        vi.setSystemTime(new Date("2026-12-08T12:00:00.000Z"));
        seedBusyDay();
        const app = buildApp();
        const cookieA = await signInAs(app, SESSION_USER_A);
        const cookieB = await signInAs(app, SESSION_USER_B);

        await request(app)
          .post("/api/summary/narrative")
          .set("Cookie", cookieA)
          .send({ date: TODAY })
          .expect(200);

        const read = await request(app)
          .get(`/api/summary?date=${TODAY}`)
          .set("Cookie", cookieB);
        expect(read.body.narrative).toBeNull();

        // And B's own day is empty, so B cannot write one from A's tasks.
        await request(app)
          .post("/api/summary/narrative")
          .set("Cookie", cookieB)
          .send({ date: TODAY })
          .expect(409);
      });
    });

    describe("a day after today", () => {
      it("is a 400 in the validator's shape, with no Claude call and nothing stored", async () => {
        atNoonChicago();
        seedBusyDay("2026-12-09");
        const { app, cookie } = await signedInApp(SESSION_USER_A);

        const response = await request(app)
          .post("/api/summary/narrative")
          .set("Cookie", cookie)
          .send({ date: "2026-12-09" });

        expect(response.status).toBe(400);
        expect(response.body).toEqual({
          error: "Validation failed",
          fields: { date: "Must be today or a past day" },
        });
        expect(narrator.writeDayNarrative).not.toHaveBeenCalled();
        expect(db.daySummaryUpsert).not.toHaveBeenCalled();
        expectNoSummaryStatement();
      });

      it("is measured in the stored zone, not in UTC", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        // 23:00 on the 8th in Chicago; already the 9th in UTC.
        vi.setSystemTime(new Date("2026-12-09T05:00:00.000Z"));
        seedBusyDay("2026-12-09");
        seedBusyDay(TODAY);
        const { app, cookie } = await signedInApp(SESSION_USER_A);

        await request(app)
          .post("/api/summary/narrative")
          .set("Cookie", cookie)
          .send({ date: "2026-12-09" })
          .expect(400);
        await request(app)
          .post("/api/summary/narrative")
          .set("Cookie", cookie)
          .send({ date: TODAY })
          .expect(200);
      });
    });

    describe("an empty day", () => {
      it("is a 409 with no Claude call and nothing stored", async () => {
        atNoonChicago();
        deferredCounts = { [USER_A_ID]: 4 };
        const { app, cookie } = await signedInApp(SESSION_USER_A);

        const response = await request(app)
          .post("/api/summary/narrative")
          .set("Cookie", cookie)
          .send({ date: TODAY });

        expect(response.status).toBe(409);
        expect(response.body).toEqual({
          error: "There's nothing on that day to write up.",
        });
        expect(narrator.writeDayNarrative).not.toHaveBeenCalled();
        expect(db.daySummaryUpsert).not.toHaveBeenCalled();
      });
    });

    describe("validation", () => {
      it.each([
        { label: "no body at all", body: undefined },
        { label: "an empty object", body: {} },
        { label: "a non-ISO word", body: { date: "today" } },
        { label: "an impossible calendar date", body: { date: "2026-13-40" } },
        {
          label: "a full timestamp",
          body: { date: "2026-12-08T00:00:00.000Z" },
        },
        { label: "a number", body: { date: 20261208 } },
        { label: "a null date", body: { date: null } },
      ])("refuses $label with a 400 and no statement", async ({ body }) => {
        const { app, cookie } = await signedInApp(SESSION_USER_A);

        const pending = request(app)
          .post("/api/summary/narrative")
          .set("Cookie", cookie);
        const response = await (body === undefined
          ? pending
          : pending.send(body));

        expect(response.status).toBe(400);
        expect(response.body.error).toBe("Validation failed");
        expectNoSummaryStatement();
        expect(narrator.writeDayNarrative).not.toHaveBeenCalled();
        expect(db.daySummaryUpsert).not.toHaveBeenCalled();
      });

      it("refuses an unknown key, naming it, even beside a valid date", async () => {
        const { app, cookie } = await signedInApp(SESSION_USER_A);

        const response = await request(app)
          .post("/api/summary/narrative")
          .set("Cookie", cookie)
          .send({ date: TODAY, userId: USER_B_ID });

        expect(response.status).toBe(400);
        expect(response.body.error).toBe("Validation failed");
        expect(response.body.fields).toHaveProperty("userId");
        expectNoSummaryStatement();
        expect(narrator.writeDayNarrative).not.toHaveBeenCalled();
      });
    });

    describe("a Claude failure", () => {
      it.each([
        { label: "a rate limit", status: 503 },
        { label: "any other upstream failure", status: 502 },
      ])(
        "answers $label as the parse route does and stores nothing",
        async ({ status }) => {
          const errorSpy = vi
            .spyOn(console, "error")
            .mockImplementation(() => {});
          atNoonChicago();
          seedBusyDay();
          narrator.writeDayNarrative.mockRejectedValue(
            new AppError(status, "Could not write up the day. Try again."),
          );
          const { app, cookie } = await signedInApp(SESSION_USER_A);

          const response = await request(app)
            .post("/api/summary/narrative")
            .set("Cookie", cookie)
            .send({ date: TODAY });

          expect(response.status).toBe(status);
          // The house envelope for a 5xx `AppError`: the reason phrase.
          expect(response.body).toEqual({ error: STATUS_CODES[status] });
          expect(errorSpy).toHaveBeenCalled();
          expect(db.daySummaryUpsert).not.toHaveBeenCalled();
          expect(narratives).toHaveLength(0);
        },
      );

      it("leaves a previously stored narrative untouched", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        atNoonChicago();
        seedBusyDay();
        const before = new Date("2026-12-08T16:00:00.000Z");
        narratives = [
          {
            userId: USER_A_ID,
            date: TODAY,
            narrative: "The earlier account.",
            updatedAt: before,
          },
        ];
        narrator.writeDayNarrative.mockRejectedValue(
          new AppError(502, "Could not write up the day. Try again."),
        );
        const { app, cookie } = await signedInApp(SESSION_USER_A);

        await request(app)
          .post("/api/summary/narrative")
          .set("Cookie", cookie)
          .send({ date: TODAY })
          .expect(502);

        const read = await request(app)
          .get(`/api/summary?date=${TODAY}`)
          .set("Cookie", cookie);
        expect(read.body.narrative).toBe("The earlier account.");
        expect(read.body.narrativeUpdatedAt).toBe(before.toISOString());
      });
    });

    describe("logging", () => {
      it("logs no title, note or narrative on success or on failure", async () => {
        const spies = [
          vi.spyOn(console, "log").mockImplementation(() => {}),
          vi.spyOn(console, "info").mockImplementation(() => {}),
          vi.spyOn(console, "warn").mockImplementation(() => {}),
          vi.spyOn(console, "error").mockImplementation(() => {}),
          vi.spyOn(console, "debug").mockImplementation(() => {}),
        ];
        atNoonChicago();
        seedBusyDay();
        const { app, cookie } = await signedInApp(SESSION_USER_A);

        await request(app)
          .post("/api/summary/narrative")
          .set("Cookie", cookie)
          .send({ date: TODAY })
          .expect(200);
        narrator.writeDayNarrative.mockRejectedValue(
          new AppError(
            502,
            "Could not write up the day. Try again. [upstream: refusal]",
          ),
        );
        await request(app)
          .post("/api/summary/narrative")
          .set("Cookie", cookie)
          .send({ date: TODAY })
          .expect(502);

        const written = spies
          .flatMap((spy) => spy.mock.calls)
          .flat()
          .map((entry) =>
            typeof entry === "string" ? entry : JSON.stringify(entry),
          )
          .join(" ");
        // Booleans, so a failure cannot print what was captured.
        for (const sentinel of [
          "title-sentinel-5a1d",
          "note-sentinel-7f3b",
          "narrative-sentinel-2c8e",
        ]) {
          expect(written.includes(sentinel)).toBe(false);
        }
        // The failure itself is still logged: kind and label, nothing else.
        expect(written.includes("[upstream: refusal]")).toBe(true);
      });
    });

    describe("the per-user rate limit", () => {
      it(`refuses the ${String(NARRATIVE_RATE_LIMIT_MAX + 1)}th write-up in the window with a 429 and Retry-After`, async () => {
        atNoonChicago();
        seedBusyDay();
        const { app, cookie } = await signedInApp(SESSION_USER_A);

        for (let i = 0; i < NARRATIVE_RATE_LIMIT_MAX; i += 1) {
          await request(app)
            .post("/api/summary/narrative")
            .set("Cookie", cookie)
            .send({ date: TODAY })
            .expect(200);
        }

        const refused = await request(app)
          .post("/api/summary/narrative")
          .set("Cookie", cookie)
          .send({ date: TODAY });

        expect(refused.status).toBe(429);
        expect(refused.body).toEqual({ error: "Too Many Requests" });
        const retryAfter = Number(refused.headers["retry-after"]);
        expect(retryAfter).toBeGreaterThan(0);
        expect(retryAfter).toBeLessThanOrEqual(
          NARRATIVE_RATE_LIMIT_WINDOW_MS / 1000,
        );
        expect(narrator.writeDayNarrative).toHaveBeenCalledTimes(
          NARRATIVE_RATE_LIMIT_MAX,
        );
      });

      it("is five per ten minutes", () => {
        expect(NARRATIVE_RATE_LIMIT_MAX).toBe(5);
        expect(NARRATIVE_RATE_LIMIT_WINDOW_MS).toBe(10 * 60 * 1000);
      });

      it("does not meter the GET, before or after the budget is spent", async () => {
        atNoonChicago();
        seedBusyDay();
        const { app, cookie } = await signedInApp(SESSION_USER_A);

        // Far more reads than the write-up budget allows: none is refused,
        // and none is counted.
        for (let i = 0; i < NARRATIVE_RATE_LIMIT_MAX * 2; i += 1) {
          await request(app)
            .get(`/api/summary?date=${TODAY}`)
            .set("Cookie", cookie)
            .expect(200);
        }
        for (let i = 0; i < NARRATIVE_RATE_LIMIT_MAX; i += 1) {
          await request(app)
            .post("/api/summary/narrative")
            .set("Cookie", cookie)
            .send({ date: TODAY })
            .expect(200);
        }
        await request(app)
          .post("/api/summary/narrative")
          .set("Cookie", cookie)
          .send({ date: TODAY })
          .expect(429);

        await request(app)
          .get(`/api/summary?date=${TODAY}`)
          .set("Cookie", cookie)
          .expect(200);
      });

      it("does not spend the budget on a body the validator refuses", async () => {
        atNoonChicago();
        seedBusyDay();
        const { app, cookie } = await signedInApp(SESSION_USER_A);

        for (let i = 0; i < NARRATIVE_RATE_LIMIT_MAX + 3; i += 1) {
          await request(app)
            .post("/api/summary/narrative")
            .set("Cookie", cookie)
            .send({ date: "not a date" })
            .expect(400);
        }

        await request(app)
          .post("/api/summary/narrative")
          .set("Cookie", cookie)
          .send({ date: TODAY })
          .expect(200);
      });

      it("does not let one user's exhausted budget 429 another user", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date("2026-12-08T12:00:00.000Z"));
        seedBusyDay(TODAY, USER_A_ID);
        seedBusyDay(TODAY, USER_B_ID);
        const app = buildApp();
        const cookieA = await signInAs(app, SESSION_USER_A);
        const cookieB = await signInAs(app, SESSION_USER_B);

        for (let i = 0; i < NARRATIVE_RATE_LIMIT_MAX; i += 1) {
          await request(app)
            .post("/api/summary/narrative")
            .set("Cookie", cookieA)
            .send({ date: TODAY })
            .expect(200);
        }
        await request(app)
          .post("/api/summary/narrative")
          .set("Cookie", cookieA)
          .send({ date: TODAY })
          .expect(429);

        await request(app)
          .post("/api/summary/narrative")
          .set("Cookie", cookieB)
          .send({ date: TODAY })
          .expect(200);
      });
    });

    describe("the auth gate", () => {
      it("refuses an unauthenticated request before any statement or Claude call", async () => {
        seedBusyDay();

        const response = await request(buildApp())
          .post("/api/summary/narrative")
          .send({ date: TODAY });

        expect(response.status).toBe(401);
        expectNoSummaryStatement();
        expect(narrator.writeDayNarrative).not.toHaveBeenCalled();
        expect(db.daySummaryUpsert).not.toHaveBeenCalled();
      });

      it("refuses an unauthenticated request with an invalid body as a 401, not a 400", async () => {
        const response = await request(buildApp())
          .post("/api/summary/narrative")
          .send({ date: "nope" });

        expect(response.status).toBe(401);
      });
    });
  });
});
