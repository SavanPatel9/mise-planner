import type { DayPlanDto, PlanBlockDto, TimezoneSource } from "@mise/shared";
import express, { type Express } from "express";
import session from "express-session";
import passport from "passport";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `@mise/db` is mocked at the module boundary, the same way `dump.test.ts`
// does it: these tests drive the real app — session, Passport, the gate, the
// rollover, the real validators and the real per-user limiter — so the
// database is the only stand-in. `user.findUnique` is shared by two callers,
// dispatched on its `select`: `deserializeUser` asks for the identity columns,
// the route's own `getSettings` call for the timezone ones. The rest of the
// module (`Prisma`, the namespace `plan.ts` reads `PrismaClientKnownRequestError`
// off of) is passed through from the real package, so the P2002-retry tests
// below can throw the real error class.
const db = vi.hoisted(() => ({
  findUnique: vi.fn(),
  claimDay: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock("@mise/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@mise/db")>();

  return {
    ...actual,
    prisma: {
      user: { findUnique: db.findUnique, updateMany: db.claimDay },
      $transaction: db.transaction,
    },
  };
});

// `planner.ts` owns the one business logic this router leans on
// (`getPlan`/`planDay`/`updatePlanBlock`); these tests are about what the
// route does with the service's outcome, not about the service itself
// (`services/planner.test.ts` owns that), so the service is a double.
const planner = vi.hoisted(() => ({
  getPlan: vi.fn(),
  planDay: vi.fn(),
  updatePlanBlock: vi.fn(),
}));

vi.mock("../services/planner.js", () => ({
  getPlan: planner.getPlan,
  planDay: planner.planDay,
  updatePlanBlock: planner.updatePlanBlock,
}));

import { Prisma } from "@mise/db";

import { createApp } from "../app.js";
import { configurePassport } from "../auth/passport.js";
import { SESSION_COOKIE_NAME } from "../auth/session.js";
import { AppError } from "../errors.js";
import { errorHandler } from "../middleware/errorHandler.js";
import type { RateLimitOptions } from "../middleware/rateLimit.js";
import { localDay, resolvableZoneOrDefault } from "../timezone.js";
import { createPlanRouter } from "./plan.js";

const USER_A_ID = "user-cuid-m6t4-a";
const USER_B_ID = "user-cuid-m6t4-b";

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

const PLAN_BLOCK_ID = "block-cuid-m6t4";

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

/** A distinctive `PlanBlockDto`, as `planner.ts`'s mappers would shape one. */
function fixtureBlock(overrides: Partial<PlanBlockDto> = {}): PlanBlockDto {
  return {
    id: PLAN_BLOCK_ID,
    taskId: "task-cuid-m6t4-a",
    title: "Sharpen the knives",
    project: "mise",
    estimateMin: 30,
    priority: 2,
    status: "IN_PROGRESS",
    scheduledStart: "2026-12-08T14:00:00.000Z",
    scheduledEnd: "2026-12-08T14:30:00.000Z",
    sortOrder: 0,
    ...overrides,
  };
}

/** A distinctive stored `DayPlanDto`, with a busy interval and an overflow task. */
function fixtureDayPlan(overrides: Partial<DayPlanDto> = {}): DayPlanDto {
  return {
    id: "plan-cuid-m6t4",
    date: "2026-12-08",
    blocks: [fixtureBlock()],
    busy: [
      { start: "2026-12-08T09:00:00.000Z", end: "2026-12-08T09:30:00.000Z" },
    ],
    overflow: [
      {
        id: "task-cuid-m6t4-overflow",
        title: "Write the tasting notes",
        project: null,
        estimateMin: null,
        priority: 3,
        dueAt: null,
        status: "TODO",
        source: "MANUAL",
        deferCount: 0,
        createdAt: "2026-12-01T10:00:00.000Z",
        updatedAt: "2026-12-01T10:00:00.000Z",
      },
    ],
    ...overrides,
  };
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
 * Mounts `createPlanRouter`'s own router directly — no session, no Passport,
 * the same shape as `routes/dump.test.ts`'s `buildDirectDumpApp` — so the
 * rate-limit tests below can lower `max` instead of firing
 * `PLAN_RATE_LIMIT_MAX` real requests through the full session/cookie flow.
 * The user id comes from a header rather than a closed-over constant: the
 * per-user-isolation test needs two identities on the one app instance (and
 * so the one limiter's counters), which a fixed `req.auth` could not give it.
 */
function buildDirectPlanApp(overrides: RateLimitOptions): Express {
  const app = express();
  app.use(express.json());

  app.use((req, _res, next) => {
    const userId =
      (req.headers["x-test-user-id"] as string | undefined) ?? USER_A_ID;
    req.auth = { userId };
    next();
  });

  app.use("/api/plan", createPlanRouter(overrides));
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

/** The exact `Date` `todayFor` resolves for `userId`'s stored zone, right now. */
function expectedToday(userId: string): Date {
  const row = rowOf(userId);
  if (row === undefined) {
    throw new Error(`no fixture user row for ${userId}`);
  }

  return localDay(new Date(), resolvableZoneOrDefault(row.timezone));
}

describe("the plan router", () => {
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

    for (const spy of [
      db.findUnique,
      db.claimDay,
      db.transaction,
      planner.getPlan,
      planner.planDay,
      planner.updatePlanBlock,
    ]) {
      spy.mockReset();
    }

    db.findUnique.mockImplementation(findUniqueDouble);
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

  describe("GET /today", () => {
    it("answers 204 with an empty body when the day was never planned", async () => {
      planner.getPlan.mockResolvedValue(null);
      const { app, cookie } = await signedInApp(SESSION_USER_A);

      const response = await request(app)
        .get("/api/plan/today")
        .set("Cookie", cookie);

      expect(response.status).toBe(204);
      expect(response.body).toEqual({});
      expect(response.text).toBe("");
    });

    it("answers 200 with the stored plan passed through verbatim", async () => {
      const plan = fixtureDayPlan();
      planner.getPlan.mockResolvedValue(plan);
      const { app, cookie } = await signedInApp(SESSION_USER_A);

      const response = await request(app)
        .get("/api/plan/today")
        .set("Cookie", cookie);

      expect(response.status).toBe(200);
      expect(response.headers["content-type"]).toMatch(/application\/json/);
      expect(response.body).toEqual(plan);
    });

    it("resolves the user's own local day and asks the service for it", async () => {
      planner.getPlan.mockResolvedValue(null);
      const { app, cookie } = await signedInApp(SESSION_USER_A);

      await request(app).get("/api/plan/today").set("Cookie", cookie);

      expect(planner.getPlan).toHaveBeenCalledTimes(1);
      expect(planner.getPlan).toHaveBeenCalledWith(
        USER_A_ID,
        expectedToday(USER_A_ID),
      );
    });

    it("resolves a day behind UTC when the stored zone sits ahead of it", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      // 23:00 UTC 8 Dec; Auckland is UTC+13 in December (NZDT), so the user's
      // own clock already reads 12:00 on the 9th — a different calendar day
      // than the UTC one this instant falls on.
      vi.setSystemTime(new Date("2026-12-08T23:00:00.000Z"));
      users = [
        {
          ...SESSION_USER_A,
          timezone: "Pacific/Auckland",
          timezoneSource: "EXPLICIT",
        },
      ];
      planner.getPlan.mockResolvedValue(null);
      const { app, cookie } = await signedInApp(SESSION_USER_A);

      await request(app).get("/api/plan/today").set("Cookie", cookie);

      expect(planner.getPlan).toHaveBeenCalledWith(
        USER_A_ID,
        new Date("2026-12-09T00:00:00.000Z"),
      );
    });

    it("refuses an unauthenticated request before the service is called", async () => {
      const response = await request(buildApp()).get("/api/plan/today");

      expect(response.status).toBe(401);
      expect(response.body).toEqual({ error: "Unauthorized" });
      expect(planner.getPlan).not.toHaveBeenCalled();
    });
  });

  describe("POST /today", () => {
    it("answers 200 with the full DTO, overflow and busy intervals included", async () => {
      const plan = fixtureDayPlan();
      planner.planDay.mockResolvedValue(plan);
      const { app, cookie } = await signedInApp(SESSION_USER_A);

      const response = await request(app)
        .post("/api/plan/today")
        .set("Cookie", cookie);

      expect(response.status).toBe(200);
      expect(response.body).toEqual(plan);
      expect(response.body.overflow).toEqual(plan.overflow);
      expect(response.body.busy).toEqual(plan.busy);
    });

    it("resolves the user's own local day and asks the service for it", async () => {
      planner.planDay.mockResolvedValue(fixtureDayPlan());
      const { app, cookie } = await signedInApp(SESSION_USER_A);

      await request(app).post("/api/plan/today").set("Cookie", cookie);

      expect(planner.planDay).toHaveBeenCalledTimes(1);
      expect(planner.planDay).toHaveBeenCalledWith(
        USER_A_ID,
        expectedToday(USER_A_ID),
      );
    });

    it("resolves a day behind UTC when the stored zone sits ahead of it", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-12-08T23:00:00.000Z"));
      users = [
        {
          ...SESSION_USER_A,
          timezone: "Pacific/Auckland",
          timezoneSource: "EXPLICIT",
        },
      ];
      planner.planDay.mockResolvedValue(fixtureDayPlan());
      const { app, cookie } = await signedInApp(SESSION_USER_A);

      await request(app).post("/api/plan/today").set("Cookie", cookie);

      expect(planner.planDay).toHaveBeenCalledWith(
        USER_A_ID,
        new Date("2026-12-09T00:00:00.000Z"),
      );
    });

    it("refuses an unauthenticated request before the service is called", async () => {
      const response = await request(buildApp()).post("/api/plan/today");

      expect(response.status).toBe(401);
      expect(response.body).toEqual({ error: "Unauthorized" });
      expect(planner.planDay).not.toHaveBeenCalled();
    });

    describe("the documented P2002 retry", () => {
      function uniqueConstraintViolation(): Prisma.PrismaClientKnownRequestError {
        return new Prisma.PrismaClientKnownRequestError(
          "Unique constraint failed on the fields: (`userId`,`date`)",
          { code: "P2002", clientVersion: "test" },
        );
      }

      it("retries exactly once and serves the retry's plan", async () => {
        const plan = fixtureDayPlan();
        planner.planDay
          .mockRejectedValueOnce(uniqueConstraintViolation())
          .mockResolvedValueOnce(plan);
        const { app, cookie } = await signedInApp(SESSION_USER_A);

        const response = await request(app)
          .post("/api/plan/today")
          .set("Cookie", cookie);

        expect(response.status).toBe(200);
        expect(response.body).toEqual(plan);
        expect(planner.planDay).toHaveBeenCalledTimes(2);
      });

      it("propagates a second P2002 without a third attempt", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        planner.planDay.mockRejectedValue(uniqueConstraintViolation());
        const { app, cookie } = await signedInApp(SESSION_USER_A);

        const response = await request(app)
          .post("/api/plan/today")
          .set("Cookie", cookie);

        expect(response.status).toBe(500);
        expect(planner.planDay).toHaveBeenCalledTimes(2);
      });

      it("propagates a non-P2002 failure without retrying", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        planner.planDay.mockRejectedValue(new Error("calendar lookup failed"));
        const { app, cookie } = await signedInApp(SESSION_USER_A);

        const response = await request(app)
          .post("/api/plan/today")
          .set("Cookie", cookie);

        expect(response.status).toBe(500);
        expect(planner.planDay).toHaveBeenCalledTimes(1);
      });

      // F14: a task hard-deleted between `planDay`'s task read and its block
      // insert fails the insert's foreign key.
      function foreignKeyViolation(): Prisma.PrismaClientKnownRequestError {
        return new Prisma.PrismaClientKnownRequestError(
          "Foreign key constraint violated on the constraint: `PlanBlock_taskId_fkey`",
          { code: "P2003", clientVersion: "test" },
        );
      }

      it("retries a P2003 once, against a fresh read, and serves that plan", async () => {
        const plan = fixtureDayPlan();
        planner.planDay
          .mockRejectedValueOnce(foreignKeyViolation())
          .mockResolvedValueOnce(plan);
        const { app, cookie } = await signedInApp(SESSION_USER_A);

        const response = await request(app)
          .post("/api/plan/today")
          .set("Cookie", cookie);

        expect(response.status).toBe(200);
        expect(response.body).toEqual(plan);
        // A whole second call, which is what re-reads the tasks.
        expect(planner.planDay).toHaveBeenCalledTimes(2);
      });

      it("answers a second P2003 with a 409, never a 500, and stops there", async () => {
        const errorSpy = vi
          .spyOn(console, "error")
          .mockImplementation(() => {});
        planner.planDay.mockRejectedValue(foreignKeyViolation());
        const { app, cookie } = await signedInApp(SESSION_USER_A);

        const response = await request(app)
          .post("/api/plan/today")
          .set("Cookie", cookie);

        expect(response.status).toBe(409);
        expect(response.body).toEqual({
          error:
            "Your tasks changed while the day was being planned. Try again.",
        });
        expect(planner.planDay).toHaveBeenCalledTimes(2);
        // An anticipated outcome, so nothing is logged as a fault — and the
        // constraint's name stays off the wire.
        expect(errorSpy).not.toHaveBeenCalled();
        expect(JSON.stringify(response.body)).not.toContain("fkey");
      });

      it("answers a P2003 on the retry of a P2002 with the same 409", async () => {
        planner.planDay
          .mockRejectedValueOnce(uniqueConstraintViolation())
          .mockRejectedValueOnce(foreignKeyViolation());
        const { app, cookie } = await signedInApp(SESSION_USER_A);

        const response = await request(app)
          .post("/api/plan/today")
          .set("Cookie", cookie);

        expect(response.status).toBe(409);
        expect(planner.planDay).toHaveBeenCalledTimes(2);
      });

      it("does not retry a Prisma error of a different code", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        planner.planDay.mockRejectedValue(
          new Prisma.PrismaClientKnownRequestError("Record not found", {
            code: "P2025",
            clientVersion: "test",
          }),
        );
        const { app, cookie } = await signedInApp(SESSION_USER_A);

        const response = await request(app)
          .post("/api/plan/today")
          .set("Cookie", cookie);

        expect(response.status).toBe(500);
        expect(planner.planDay).toHaveBeenCalledTimes(1);
      });
    });

    describe("the per-user rate limit", () => {
      // Both tests below mount the router directly with a lowered `max`
      // (`buildDirectPlanApp`), rather than firing `PLAN_RATE_LIMIT_MAX` real
      // requests through the full session/cookie flow: the budget's *size* is
      // `createRateLimit`'s own concern (`middleware/rateLimit.test.ts`), and
      // what these tests own is that `createPlanRouter` wires `POST /today`
      // to a limiter keyed by the session's user id at all.
      it("refuses the (max + 1)th re-plan in the window with a 429, and does not spend a call on it", async () => {
        const max = 3;
        planner.planDay.mockResolvedValue(fixtureDayPlan());
        const app = buildDirectPlanApp({ max });

        for (let i = 0; i < max; i += 1) {
          const allowed = await request(app).post("/api/plan/today");
          expect(allowed.status).toBe(200);
        }

        const refused = await request(app).post("/api/plan/today");

        expect(refused.status).toBe(429);
        expect(refused.body).toEqual({ error: "Too Many Requests" });
        const retryAfter = Number(refused.headers["retry-after"]);
        expect(retryAfter).toBeGreaterThan(0);

        expect(planner.planDay).toHaveBeenCalledTimes(max);
      });

      it("does not let one user's exhausted budget 429 another user", async () => {
        const max = 2;
        planner.planDay.mockResolvedValue(fixtureDayPlan());
        const app = buildDirectPlanApp({ max });

        for (let i = 0; i < max; i += 1) {
          await request(app)
            .post("/api/plan/today")
            .set("x-test-user-id", USER_A_ID)
            .expect(200);
        }
        await request(app)
          .post("/api/plan/today")
          .set("x-test-user-id", USER_A_ID)
          .expect(429);

        // Same app instance (and so the same limiter counters), a different
        // user id.
        const forB = await request(app)
          .post("/api/plan/today")
          .set("x-test-user-id", USER_B_ID);

        expect(forB.status).toBe(200);
        expect(planner.planDay).toHaveBeenLastCalledWith(
          USER_B_ID,
          expectedToday(USER_B_ID),
        );
      });
    });
  });

  describe("PATCH /blocks/:id", () => {
    it("applies a times-only edit, converting the wire strings to Dates", async () => {
      const block = fixtureBlock();
      planner.updatePlanBlock.mockResolvedValue(block);
      const { app, cookie } = await signedInApp(SESSION_USER_A);

      const response = await request(app)
        .patch(`/api/plan/blocks/${PLAN_BLOCK_ID}`)
        .set("Cookie", cookie)
        .send({
          scheduledStart: "2026-12-08T15:00:00.000Z",
          scheduledEnd: "2026-12-08T15:30:00.000Z",
        });

      expect(response.status).toBe(200);
      expect(response.body).toEqual(block);
      expect(planner.updatePlanBlock).toHaveBeenCalledTimes(1);
      expect(planner.updatePlanBlock).toHaveBeenCalledWith(
        USER_A_ID,
        PLAN_BLOCK_ID,
        {
          scheduledStart: new Date("2026-12-08T15:00:00.000Z"),
          scheduledEnd: new Date("2026-12-08T15:30:00.000Z"),
          sortOrder: undefined,
        },
        "America/Chicago",
      );
      const call = planner.updatePlanBlock.mock.calls[0] as unknown[];
      expect(call[2]).toMatchObject({
        scheduledStart: expect.any(Date),
        scheduledEnd: expect.any(Date),
      });
    });

    it("applies a sortOrder-only edit, naming no time key", async () => {
      const block = fixtureBlock({ sortOrder: 4 });
      planner.updatePlanBlock.mockResolvedValue(block);
      const { app, cookie } = await signedInApp(SESSION_USER_A);

      const response = await request(app)
        .patch(`/api/plan/blocks/${PLAN_BLOCK_ID}`)
        .set("Cookie", cookie)
        .send({ sortOrder: 4 });

      expect(response.status).toBe(200);
      expect(response.body).toEqual(block);
      expect(planner.updatePlanBlock).toHaveBeenCalledWith(
        USER_A_ID,
        PLAN_BLOCK_ID,
        {
          scheduledStart: undefined,
          scheduledEnd: undefined,
          sortOrder: 4,
        },
        "America/Chicago",
      );
    });

    it("applies both times and sortOrder together", async () => {
      const block = fixtureBlock({ sortOrder: 1 });
      planner.updatePlanBlock.mockResolvedValue(block);
      const { app, cookie } = await signedInApp(SESSION_USER_A);

      const response = await request(app)
        .patch(`/api/plan/blocks/${PLAN_BLOCK_ID}`)
        .set("Cookie", cookie)
        .send({
          scheduledStart: "2026-12-08T15:00:00.000Z",
          scheduledEnd: "2026-12-08T15:30:00.000Z",
          sortOrder: 1,
        });

      expect(response.status).toBe(200);
      expect(planner.updatePlanBlock).toHaveBeenCalledWith(
        USER_A_ID,
        PLAN_BLOCK_ID,
        {
          scheduledStart: new Date("2026-12-08T15:00:00.000Z"),
          scheduledEnd: new Date("2026-12-08T15:30:00.000Z"),
          sortOrder: 1,
        },
        "America/Chicago",
      );
    });

    describe("validation", () => {
      it.each([
        { label: "an empty body", body: {} },
        {
          label: "an unknown key",
          body: { sortOrder: 1, notAField: "oops" },
        },
        {
          label: "a lone scheduledStart",
          body: { scheduledStart: "2026-12-08T15:00:00.000Z" },
        },
        {
          label: "a lone scheduledEnd",
          body: { scheduledEnd: "2026-12-08T15:30:00.000Z" },
        },
        {
          label: "an end equal to the start",
          body: {
            scheduledStart: "2026-12-08T15:00:00.000Z",
            scheduledEnd: "2026-12-08T15:00:00.000Z",
          },
        },
        {
          label: "an end before the start",
          body: {
            scheduledStart: "2026-12-08T15:30:00.000Z",
            scheduledEnd: "2026-12-08T15:00:00.000Z",
          },
        },
        { label: "a negative sortOrder", body: { sortOrder: -1 } },
      ])("refuses $label with a 400 and no service call", async ({ body }) => {
        const { app, cookie } = await signedInApp(SESSION_USER_A);

        const response = await request(app)
          .patch(`/api/plan/blocks/${PLAN_BLOCK_ID}`)
          .set("Cookie", cookie)
          .send(body);

        expect(response.status).toBe(400);
        expect(response.body.error).toBe("Validation failed");
        expect(planner.updatePlanBlock).not.toHaveBeenCalled();
      });

      it("refuses a malformed :id param ahead of the body", async () => {
        const { app, cookie } = await signedInApp(SESSION_USER_A);

        const response = await request(app)
          .patch("/api/plan/blocks/not an id!")
          .set("Cookie", cookie)
          .send({ sortOrder: 1 });

        expect(response.status).toBe(400);
        expect(planner.updatePlanBlock).not.toHaveBeenCalled();
      });
    });

    it("answers 404 in the house shape when the service reports no such block", async () => {
      planner.updatePlanBlock.mockRejectedValue(new AppError(404, "Not Found"));
      const { app, cookie } = await signedInApp(SESSION_USER_A);

      const response = await request(app)
        .patch(`/api/plan/blocks/${PLAN_BLOCK_ID}`)
        .set("Cookie", cookie)
        .send({ sortOrder: 2 });

      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: "Not Found" });
    });

    it("refuses an unauthenticated request before the service is called", async () => {
      const response = await request(buildApp())
        .patch(`/api/plan/blocks/${PLAN_BLOCK_ID}`)
        .send({ sortOrder: 1 });

      expect(response.status).toBe(401);
      expect(response.body).toEqual({ error: "Unauthorized" });
      expect(planner.updatePlanBlock).not.toHaveBeenCalled();
    });
  });

  describe("cross-user isolation", () => {
    it("carries the signed-in session's own user id on every call, not another's", async () => {
      planner.getPlan.mockResolvedValue(null);
      planner.planDay.mockResolvedValue(fixtureDayPlan());
      planner.updatePlanBlock.mockResolvedValue(fixtureBlock());

      const { app, cookie } = await signedInApp(SESSION_USER_B);

      await request(app).get("/api/plan/today").set("Cookie", cookie);
      await request(app).post("/api/plan/today").set("Cookie", cookie);
      await request(app)
        .patch(`/api/plan/blocks/${PLAN_BLOCK_ID}`)
        .set("Cookie", cookie)
        .send({ sortOrder: 2 });

      expect(planner.getPlan).toHaveBeenCalledWith(
        USER_B_ID,
        expectedToday(USER_B_ID),
      );
      expect(planner.planDay).toHaveBeenCalledWith(
        USER_B_ID,
        expectedToday(USER_B_ID),
      );
      // The id in the URL is the block's own; the user comes from the session,
      // not from anything the client named.
      expect(planner.updatePlanBlock).toHaveBeenCalledWith(
        USER_B_ID,
        PLAN_BLOCK_ID,
        expect.objectContaining({ sortOrder: 2 }),
        "Asia/Tokyo",
      );
    });
  });
});
