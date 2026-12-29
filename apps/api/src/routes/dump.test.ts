import type { ParsedTask, TimezoneSource } from "@mise/shared";
import { STATUS_CODES } from "node:http";
import express, { type Express } from "express";
import session from "express-session";
import passport from "passport";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Prisma is mocked at the module boundary, as in `routes/settings.test.ts`:
// these tests drive the real app — session, Passport, the gate, the rollover,
// the real validator and the real limiter — so the database and the Claude
// call are the only stand-ins. `user.findUnique` is shared by two callers and
// is dispatched on its `select`, exactly as in `routes/settings.test.ts`:
// `deserializeUser` asks for the identity columns, `getSettings` for the
// timezone ones. `task.create`/`task.createMany` are included purely so "the
// parse route writes nothing" is an assertion against a real spy rather than
// a statement about a method that was never wired up.
const db = vi.hoisted(() => ({
  findUnique: vi.fn(),
  update: vi.fn(),
  updateMany: vi.fn(),
  claimDay: vi.fn(),
  transaction: vi.fn(),
  taskCreate: vi.fn(),
  taskCreateMany: vi.fn(),
  taskCreateManyAndReturn: vi.fn(),
  taskFindFirst: vi.fn(),
}));

vi.mock("@mise/db", () => ({
  prisma: {
    user: {
      findUnique: db.findUnique,
      update: db.update,
      updateMany: db.updateMany,
    },
    task: {
      create: db.taskCreate,
      createMany: db.taskCreateMany,
      createManyAndReturn: db.taskCreateManyAndReturn,
      findFirst: db.taskFindFirst,
    },
    $transaction: db.transaction,
  },
}));

// The parser is a double, never the real SDK: as in `middleware/rollover.test.ts`,
// this file is about what the route does with the service's outcome, not about
// the service itself (`services/claudeParser.test.ts` owns that).
const parser = vi.hoisted(() => ({ parseBrainDump: vi.fn() }));

vi.mock("../services/claudeParser.js", () => ({
  parseBrainDump: parser.parseBrainDump,
}));

import { createApp } from "../app.js";
import { configurePassport } from "../auth/passport.js";
import { SESSION_COOKIE_NAME } from "../auth/session.js";
import { errorHandler } from "../middleware/errorHandler.js";
import type { RateLimitOptions } from "../middleware/rateLimit.js";
import {
  createDumpRouter,
  DUMP_RATE_LIMIT_MAX,
  DUMP_RATE_LIMIT_WINDOW_MS,
} from "./dump.js";

const USER_A_ID = "user-cuid-m5t2-a";
const USER_B_ID = "user-cuid-m5t2-b";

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

/** `user.findUnique` for both `deserializeUser` and `getSettings`. */
function findUniqueDouble(args: FindArgs): Promise<unknown> {
  const row = rowOf(args.where.id);

  if (args.select.timezone === true) {
    return Promise.resolve(
      row === undefined
        ? null
        : { timezone: row.timezone, timezoneSource: row.timezoneSource },
    );
  }

  return Promise.resolve(
    row === undefined ? null : { id: row.id, email: row.email, name: row.name },
  );
}

/** A row of the fake `Task` table, in the columns the dumped-today probe filters on. */
interface TaskRow {
  id: string;
  userId: string;
  source: "DUMP" | "MANUAL";
  createdAt: Date;
}

let tasks: TaskRow[] = [];

interface ProbeArgs {
  where: { userId: string; source: string; createdAt: { gte: Date } };
  select: { id: true };
}

/**
 * `task.findFirst` for `hasDumpedToday`: applies the statement's own `where`
 * to the fake table, so scoping and the day boundary are what the route is
 * seen to do rather than what a canned answer says.
 */
function findFirstDouble(args: ProbeArgs): Promise<{ id: string } | null> {
  const row = tasks.find(
    (task) =>
      task.userId === args.where.userId &&
      task.source === args.where.source &&
      task.createdAt.getTime() >= args.where.createdAt.gte.getTime(),
  );

  return Promise.resolve(row === undefined ? null : { id: row.id });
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

/** A distinctive, structurally valid parsed task the double answers with. */
function fixtureTasks(): ParsedTask[] {
  return [
    {
      title: "Call the supplier",
      project: "Kitchen",
      estimateMin: 15,
      priority: 1,
      dueAt: "2026-12-01T17:00:00.000Z",
    },
  ];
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

/**
 * Mounts `createDumpRouter`'s own router directly — no session, no Passport,
 * no general limiter — the same shape as `middleware/rollover.test.ts`'s
 * `buildApp`. `createApp` builds the dump router with no overrides, so the
 * one case that needs a controllable `now` (proving the limiter's window
 * actually expires rather than only proving `max` is enforced, which the
 * `now`-less tests above already cover) has to bypass it and inject the
 * clock here instead.
 */
function buildDirectDumpApp(overrides: RateLimitOptions): Express {
  const app = express();
  app.use(express.json());

  app.use((req, _res, next) => {
    req.auth = { userId: SESSION_USER_A.id };
    next();
  });

  app.use("/api/dump", createDumpRouter(overrides));
  app.use(errorHandler);

  return app;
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
  // The start leg must hit the real Google strategy — it is what redirects to
  // `accounts.google.com` — so a strategy double left over from a previous
  // sign-in in the same test (the cross-user tests sign in twice) is swapped
  // back out before this leg, exactly as `afterEach` does between tests.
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

describe("the dump router", () => {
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
    tasks = [];

    for (const spy of [
      db.findUnique,
      db.update,
      db.updateMany,
      db.claimDay,
      db.transaction,
      db.taskCreate,
      db.taskCreateMany,
      db.taskCreateManyAndReturn,
      db.taskFindFirst,
      parser.parseBrainDump,
    ]) {
      spy.mockReset();
    }

    db.findUnique.mockImplementation(findUniqueDouble);
    // Today's rollover is already done, so it claims nothing and defers
    // nothing — the state every test here is set up for.
    db.claimDay.mockResolvedValue({ count: 0 });
    db.transaction.mockImplementation(runInTransaction);
    db.taskFindFirst.mockImplementation(findFirstDouble);
    parser.parseBrainDump.mockResolvedValue(fixtureTasks());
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

  describe("the happy path", () => {
    it("returns the parsed tasks and forwards the exact text, zone and clock", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const NOW_ISO = "2026-11-30T14:00:00.000Z";
      vi.setSystemTime(new Date(NOW_ISO));

      const { app, cookie } = await signedInApp(SESSION_USER_A);

      const text = "Call the supplier about the delivery, then write up notes.";
      const response = await request(app)
        .post("/api/dump/parse")
        .set("Cookie", cookie)
        .send({ text });

      expect(response.status).toBe(200);
      expect(response.headers["content-type"]).toMatch(/application\/json/);
      expect(response.body).toEqual({ tasks: fixtureTasks() });

      expect(parser.parseBrainDump).toHaveBeenCalledTimes(1);
      const call = parser.parseBrainDump.mock.calls[0]?.[0] as {
        text: string;
        now: Date;
        timezone: string;
      };
      // The schema already trimmed `text` (`dump.schema.ts`); the handler
      // forwards exactly that validated value on to the parser, with no
      // further trimming or truncation of its own.
      expect(call.text).toBe(text);
      // User A's own stored zone, not a guess and not another user's.
      expect(call.timezone).toBe("America/Chicago");
      // With `Date` faked, `new Date()` inside the handler is this instant.
      expect(call.now).toEqual(new Date(NOW_ISO));
    });

    it("writes nothing to the database beyond the session lookup and rollover", async () => {
      const { app, cookie } = await signedInApp(SESSION_USER_A);

      const response = await request(app)
        .post("/api/dump/parse")
        .set("Cookie", cookie)
        .send({ text: "Write the tasting notes by Friday." });

      expect(response.status).toBe(200);
      // `user.findUnique` (session + settings) and the rollover's
      // `user.updateMany` (via `$transaction`) are expected; nothing else is.
      expect(db.update).not.toHaveBeenCalled();
      expect(db.updateMany).not.toHaveBeenCalled();
      expect(db.taskCreate).not.toHaveBeenCalled();
      expect(db.taskCreateMany).not.toHaveBeenCalled();
      // The bulk save route's statement (`POST /api/tasks/bulk`): parsing is a
      // preview, so the user's own keep/drop decision is what writes rows.
      expect(db.taskCreateManyAndReturn).not.toHaveBeenCalled();
    });
  });

  describe("the stored time zone", () => {
    it("falls back to UTC when the stored zone is unresolvable", async () => {
      // `timezone.ts` logs this fallback once per process; spied so the
      // suite's output stays about failures, not about this expected line.
      vi.spyOn(console, "error").mockImplementation(() => {});

      users = [
        {
          ...SESSION_USER_A,
          // A zone the column could have held when it was written but that
          // this process's ICU can no longer resolve — the drift scenario
          // `timezone.ts` documents.
          timezone: "Nonexistent/Zone",
          timezoneSource: "EXPLICIT",
        },
      ];
      const { app, cookie } = await signedInApp(SESSION_USER_A);

      const response = await request(app)
        .post("/api/dump/parse")
        .set("Cookie", cookie)
        .send({ text: "Pick up the dry cleaning." });

      expect(response.status).toBe(200);
      const call = parser.parseBrainDump.mock.calls[0]?.[0] as {
        timezone: string;
      };
      expect(call.timezone).toBe("UTC");
    });
  });

  describe("validation", () => {
    it("refuses text over the 10,000-character cap with a per-field message", async () => {
      const { app, cookie } = await signedInApp();

      const response = await request(app)
        .post("/api/dump/parse")
        .set("Cookie", cookie)
        .send({ text: "a".repeat(10_001) });

      expect(response.status).toBe(400);
      expect(response.body.error).toBe("Validation failed");
      expect(Object.keys(response.body.fields)).toEqual(["text"]);
      expect(parser.parseBrainDump).not.toHaveBeenCalled();
    });

    it("accepts text at exactly the cap", async () => {
      const { app, cookie } = await signedInApp();

      const response = await request(app)
        .post("/api/dump/parse")
        .set("Cookie", cookie)
        .send({ text: "a".repeat(10_000) });

      expect(response.status).toBe(200);
      expect(parser.parseBrainDump).toHaveBeenCalledTimes(1);
    });

    it.each([
      { label: "an empty string", body: { text: "" } },
      { label: "a whitespace-only string", body: { text: "   \n\t  " } },
      { label: "a missing text field", body: {} },
      { label: "an unknown extra key", body: { text: "valid text", extra: 1 } },
      { label: "a non-string text field", body: { text: 42 } },
    ])("refuses $label with a 400 and no parser call", async ({ body }) => {
      const { app, cookie } = await signedInApp();

      const response = await request(app)
        .post("/api/dump/parse")
        .set("Cookie", cookie)
        .send(body);

      expect(response.status).toBe(400);
      expect(response.body.error).toBe("Validation failed");
      expect(parser.parseBrainDump).not.toHaveBeenCalled();
    });

    it("refuses a request with no body at all", async () => {
      const { app, cookie } = await signedInApp();

      const response = await request(app)
        .post("/api/dump/parse")
        .set("Cookie", cookie);

      expect(response.status).toBe(400);
      expect(response.body.error).toBe("Validation failed");
      expect(parser.parseBrainDump).not.toHaveBeenCalled();
    });
  });

  describe("the auth gate", () => {
    it("refuses an unauthenticated request before any statement or parser call", async () => {
      const response = await request(buildApp())
        .post("/api/dump/parse")
        .send({ text: "Call the supplier." });

      expect(response.status).toBe(401);
      expect(response.body).toEqual({ error: "Unauthorized" });
      expect(db.findUnique).not.toHaveBeenCalled();
      expect(parser.parseBrainDump).not.toHaveBeenCalled();
    });

    it("refuses an unauthenticated request with an invalid body as a 401, not a 400", async () => {
      const response = await request(buildApp())
        .post("/api/dump/parse")
        .send({ text: "" });

      // Who is asking is settled before what they sent, as in
      // `routes/settings.test.ts`'s auth-gate tests.
      expect(response.status).toBe(401);
      expect(parser.parseBrainDump).not.toHaveBeenCalled();
    });
  });

  describe("the per-user rate limit", () => {
    it(`refuses the ${DUMP_RATE_LIMIT_MAX + 1}th parse in the window with a 429 and Retry-After`, async () => {
      const { app, cookie } = await signedInApp(SESSION_USER_A);

      for (let i = 0; i < DUMP_RATE_LIMIT_MAX; i += 1) {
        const allowed = await request(app)
          .post("/api/dump/parse")
          .set("Cookie", cookie)
          .send({ text: `dump number ${String(i)}` });
        expect(allowed.status).toBe(200);
      }

      const refused = await request(app)
        .post("/api/dump/parse")
        .set("Cookie", cookie)
        .send({ text: "one too many" });

      expect(refused.status).toBe(429);
      expect(refused.headers["content-type"]).toMatch(/application\/json/);
      expect(refused.body).toEqual({ error: "Too Many Requests" });
      const retryAfter = Number(refused.headers["retry-after"]);
      expect(retryAfter).toBeGreaterThan(0);
      expect(retryAfter).toBeLessThanOrEqual(DUMP_RATE_LIMIT_WINDOW_MS / 1000);

      // The budget was spent on real parses, not on the refusal.
      expect(parser.parseBrainDump).toHaveBeenCalledTimes(DUMP_RATE_LIMIT_MAX);
    });

    it("does not spend the budget on a request the validator refuses", async () => {
      const { app, cookie } = await signedInApp(SESSION_USER_A);

      // One more than the budget, all invalid: validation sits ahead of the
      // limiter in `routes/dump.ts` specifically so a client fixing its
      // request is never then locked out of the parses it never spent.
      for (let i = 0; i < DUMP_RATE_LIMIT_MAX + 1; i += 1) {
        const refused = await request(app)
          .post("/api/dump/parse")
          .set("Cookie", cookie)
          .send({ text: "" });
        expect(refused.status).toBe(400);
      }

      const valid = await request(app)
        .post("/api/dump/parse")
        .set("Cookie", cookie)
        .send({ text: "a real dump at last" });

      expect(valid.status).toBe(200);
      expect(parser.parseBrainDump).toHaveBeenCalledTimes(1);
    });

    it("does not let one user's exhausted budget 429 another user", async () => {
      const a = await signedInApp(SESSION_USER_A);

      for (let i = 0; i < DUMP_RATE_LIMIT_MAX; i += 1) {
        await request(a.app)
          .post("/api/dump/parse")
          .set("Cookie", a.cookie)
          .send({ text: `user A dump ${String(i)}` })
          .expect(200);
      }
      await request(a.app)
        .post("/api/dump/parse")
        .set("Cookie", a.cookie)
        .send({ text: "user A, over budget" })
        .expect(429);

      // Same app instance (and so the same limiter counters), a different
      // signed-in user.
      const cookieB = await signInAs(a.app, SESSION_USER_B);
      const forB = await request(a.app)
        .post("/api/dump/parse")
        .set("Cookie", cookieB)
        .send({ text: "user B's first dump" });

      expect(forB.status).toBe(200);
      // And user B's own call carried user B's own stored zone, confirming
      // this really is a distinct request rather than a replay of A's.
      const lastCall = parser.parseBrainDump.mock.calls.at(-1)?.[0] as {
        timezone: string;
      };
      expect(lastCall.timezone).toBe("Asia/Tokyo");
    });

    it("opens a fresh window, with a full budget, once the old one expires", async () => {
      // `createApp` builds `createDumpRouter()` with no overrides, so proving
      // the window itself expires — not just that `max` is enforced — needs a
      // clock the limiter reads instead of `Date.now`, which only
      // `createDumpRouter`'s own `overrides` parameter accepts.
      let at = 1_700_000_000_000;
      const app = buildDirectDumpApp({ now: () => at });

      for (let i = 0; i < DUMP_RATE_LIMIT_MAX; i += 1) {
        await request(app)
          .post("/api/dump/parse")
          .send({ text: `dump number ${String(i)}` })
          .expect(200);
      }

      await request(app)
        .post("/api/dump/parse")
        .send({ text: "one too many" })
        .expect(429);

      // Just short of the window boundary, still refused.
      at += DUMP_RATE_LIMIT_WINDOW_MS - 1;
      await request(app)
        .post("/api/dump/parse")
        .send({ text: "still within the old window" })
        .expect(429);

      // Past the boundary: a fresh window, with the full budget back.
      at += 1;
      const afterWindow = await request(app)
        .post("/api/dump/parse")
        .send({ text: "fresh window" });

      expect(afterWindow.status).toBe(200);
      expect(parser.parseBrainDump).toHaveBeenCalledTimes(
        DUMP_RATE_LIMIT_MAX + 1,
      );
    });
  });

  describe("GET /today", () => {
    // 15:00 UTC on 2026-12-29 is 09:00 that day in America/Chicago (user A,
    // UTC-6), whose local day began at 06:00 UTC.
    const NOW = new Date("2026-12-29T15:00:00.000Z");

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(NOW);
    });

    async function dumpedToday(
      user: Express.User = SESSION_USER_A,
    ): Promise<unknown> {
      const { app, cookie } = await signedInApp(user);
      const response = await request(app)
        .get("/api/dump/today")
        .set("Cookie", cookie);

      expect(response.status).toBe(200);

      return response.body;
    }

    it("is true when a DUMP task was created today", async () => {
      tasks = [
        {
          id: "t1",
          userId: USER_A_ID,
          source: "DUMP",
          createdAt: new Date("2026-12-29T14:00:00.000Z"),
        },
      ];

      expect(await dumpedToday()).toEqual({ dumpedToday: true });
    });

    it("is false when today's only tasks are MANUAL", async () => {
      tasks = [
        {
          id: "t1",
          userId: USER_A_ID,
          source: "MANUAL",
          createdAt: new Date("2026-12-29T14:00:00.000Z"),
        },
      ];

      expect(await dumpedToday()).toEqual({ dumpedToday: false });
    });

    it("is false when the only DUMP task was created yesterday", async () => {
      tasks = [
        {
          id: "t1",
          userId: USER_A_ID,
          source: "DUMP",
          createdAt: new Date("2026-12-28T20:00:00.000Z"),
        },
      ];

      expect(await dumpedToday()).toEqual({ dumpedToday: false });
    });

    it("draws the day boundary in the stored zone, not in UTC", async () => {
      // 05:30 UTC on the 29th is the same UTC day as `NOW`, but 23:30 on the
      // 28th in Chicago: yesterday for user A.
      tasks = [
        {
          id: "t1",
          userId: USER_A_ID,
          source: "DUMP",
          createdAt: new Date("2026-12-29T05:30:00.000Z"),
        },
      ];
      expect(await dumpedToday()).toEqual({ dumpedToday: false });

      // And the other way round: 02:00 UTC on the 30th is still 20:00 on the
      // 29th in Chicago, so a dump saved at 22:00 UTC on the 29th — a
      // different UTC day from "now" — is today's.
      vi.setSystemTime(new Date("2026-12-30T02:00:00.000Z"));
      tasks = [
        {
          id: "t2",
          userId: USER_A_ID,
          source: "DUMP",
          createdAt: new Date("2026-12-29T22:00:00.000Z"),
        },
      ];
      expect(await dumpedToday()).toEqual({ dumpedToday: true });
    });

    it("counts a task created exactly at the start of the local day", async () => {
      tasks = [
        {
          id: "t1",
          userId: USER_A_ID,
          source: "DUMP",
          createdAt: new Date("2026-12-29T06:00:00.000Z"),
        },
      ];

      expect(await dumpedToday()).toEqual({ dumpedToday: true });
    });

    it("scopes the probe by the session's user, so another user's dump does not count", async () => {
      tasks = [
        {
          id: "t1",
          userId: USER_B_ID,
          source: "DUMP",
          createdAt: new Date("2026-12-29T14:00:00.000Z"),
        },
      ];

      expect(await dumpedToday(SESSION_USER_A)).toEqual({ dumpedToday: false });
      expect(db.taskFindFirst).toHaveBeenCalledTimes(1);
      expect(db.taskFindFirst).toHaveBeenCalledWith({
        where: {
          userId: USER_A_ID,
          source: "DUMP",
          createdAt: { gte: new Date("2026-12-29T06:00:00.000Z") },
        },
        select: { id: true },
      });
    });

    it("refuses an unauthenticated request before any statement", async () => {
      const response = await request(buildApp()).get("/api/dump/today");

      expect(response.status).toBe(401);
      expect(response.body).toEqual({ error: "Unauthorized" });
      expect(db.findUnique).not.toHaveBeenCalled();
      expect(db.taskFindFirst).not.toHaveBeenCalled();
    });

    it("neither spends nor answers to the parse limiter", async () => {
      const { app, cookie } = await signedInApp(SESSION_USER_A);

      // More reads than the whole parse budget, none of them refused...
      for (let i = 0; i < DUMP_RATE_LIMIT_MAX + 1; i += 1) {
        await request(app)
          .get("/api/dump/today")
          .set("Cookie", cookie)
          .expect(200);
      }

      // ...and the budget is still whole: every parse it allows goes through.
      for (let i = 0; i < DUMP_RATE_LIMIT_MAX; i += 1) {
        await request(app)
          .post("/api/dump/parse")
          .set("Cookie", cookie)
          .send({ text: `dump number ${String(i)}` })
          .expect(200);
      }
      await request(app)
        .post("/api/dump/parse")
        .set("Cookie", cookie)
        .send({ text: "one too many" })
        .expect(429);

      // Nor does an exhausted parse budget refuse the read.
      await request(app)
        .get("/api/dump/today")
        .set("Cookie", cookie)
        .expect(200);
    });

    it("calls no parser and writes nothing", async () => {
      await dumpedToday();

      expect(parser.parseBrainDump).not.toHaveBeenCalled();
      expect(db.taskCreate).not.toHaveBeenCalled();
      expect(db.taskCreateMany).not.toHaveBeenCalled();
      expect(db.taskCreateManyAndReturn).not.toHaveBeenCalled();
    });
  });

  describe("an operational failure from the parser", () => {
    it("propagates the AppError's status through the central handler and writes nothing", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const { AppError } = await import("../errors.js");
      parser.parseBrainDump.mockRejectedValue(
        new AppError(502, "Could not parse your brain dump. Try again."),
      );
      const { app, cookie } = await signedInApp(SESSION_USER_A);

      const response = await request(app)
        .post("/api/dump/parse")
        .set("Cookie", cookie)
        .send({ text: "Call the supplier." });

      expect(response.status).toBe(502);
      // The house envelope for a 5xx `AppError`: the fixed reason phrase, not
      // the service's own message.
      expect(response.body).toEqual({ error: STATUS_CODES[502] });
      expect(errorSpy).toHaveBeenCalled();
      expect(db.update).not.toHaveBeenCalled();
      expect(db.updateMany).not.toHaveBeenCalled();
      expect(db.taskCreate).not.toHaveBeenCalled();
      expect(db.taskCreateMany).not.toHaveBeenCalled();
      expect(db.taskCreateManyAndReturn).not.toHaveBeenCalled();
    });

    it("still counts the failed call against the user's budget", async () => {
      const { AppError } = await import("../errors.js");
      parser.parseBrainDump.mockRejectedValue(new AppError(502, "failed"));
      const { app, cookie } = await signedInApp(SESSION_USER_A);
      vi.spyOn(console, "error").mockImplementation(() => {});

      await request(app)
        .post("/api/dump/parse")
        .set("Cookie", cookie)
        .send({ text: "Call the supplier." })
        .expect(502);

      parser.parseBrainDump.mockResolvedValue(fixtureTasks());
      for (let i = 0; i < DUMP_RATE_LIMIT_MAX - 1; i += 1) {
        await request(app)
          .post("/api/dump/parse")
          .set("Cookie", cookie)
          .send({ text: `dump ${String(i)}` })
          .expect(200);
      }

      await request(app)
        .post("/api/dump/parse")
        .set("Cookie", cookie)
        .send({ text: "over budget now" })
        .expect(429);
    });
  });
});
