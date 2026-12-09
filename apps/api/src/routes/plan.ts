// Day plan endpoints: read today's stored plan, (re)plan today against the
// calendar, and hand-edit one stored block. Same three steps per handler as
// `routes/sessions.ts` and `routes/tasks.ts` — read the validated input
// through the validator that parsed it, call the service with the session's
// user id, shape the response — and nothing else: no query of its own, no
// business logic beyond the one documented retry below.
//
// Mounted below the `requireAuth` line in `app.ts`, so `userIdOf` always has a
// session user to report — both for the settings read that resolves "today"
// and for the rate-limit bucket on `POST /today`.
import { Prisma } from "@mise/db";
import type { DayPlanDto } from "@mise/shared";
import { Router } from "express";

import { userIdOf } from "../auth/requireAuth.js";
import {
  createRateLimit,
  type RateLimitOptions,
} from "../middleware/rateLimit.js";
import { validate } from "../middleware/validate.js";
import { getPlan, planDay, updatePlanBlock } from "../services/planner.js";
import { getSettings } from "../services/settings.js";
import { localDay, resolvableZoneOrDefault } from "../timezone.js";
import {
  planBlockIdParamsSchema,
  updatePlanBlockSchema,
} from "./plan.schema.js";

/**
 * `POST /today` allowed per user per window. A double-click budget, not a
 * usage cap — re-planning is cheap, but it is still a calendar round trip plus
 * a write, so it gets the same shape of guard `routes/dump.ts` puts on a
 * parse rather than the general `/api` limit alone.
 */
export const PLAN_RATE_LIMIT_MAX = 20;

/** Window length for the plan budget: 5 minutes. */
export const PLAN_RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;

/** Prisma's unique-violation code, raised on the race `planDay` documents. */
const UNIQUE_CONSTRAINT_VIOLATION = "P2002";

// One validator per schema-and-source, built once at module load, as in
// `routes/sessions.ts`.
const validateBlockId = validate(planBlockIdParamsSchema, "params");
const validateUpdateBlock = validate(updatePlanBlockSchema);

/**
 * This user's stored zone, falling back the way every other reader of it does
 * (`resolvableZoneOrDefault`). Shared by every handler below that needs the
 * user's own day rather than UTC's: `todayFor` resolves "today" with it, and
 * `PATCH /blocks/:id` passes it straight through to `updatePlanBlock`, which
 * needs it to bound a times-patch to the block's plan's day.
 */
async function zoneFor(userId: string): Promise<string> {
  const { timezone } = await getSettings(userId);

  return resolvableZoneOrDefault(timezone);
}

/**
 * "Today" as `getPlan`/`planDay` need it: this user's own zone, applied to the
 * current instant. Shared by `GET` and `POST` so the two agree on which day
 * they mean.
 */
async function todayFor(userId: string): Promise<Date> {
  return localDay(new Date(), await zoneFor(userId));
}

/**
 * Whether `err` is the unique-constraint violation `planDay`'s doc comment
 * names: two concurrent first-plans-of-the-day racing the `[userId, date]`
 * index. `instanceof` and not a duck-typed `.code` read, so a Prisma error of
 * a different shape (or a non-Prisma error) is never mistaken for this one.
 */
function isUniqueConstraintViolation(err: unknown): boolean {
  return (
    err instanceof Prisma.PrismaClientKnownRequestError &&
    err.code === UNIQUE_CONSTRAINT_VIOLATION
  );
}

/**
 * Builds the plan router. A factory, like `createDumpRouter`, because `POST
 * /today` carries a rate limiter of its own: every `createApp` gets its own
 * budget rather than sharing one across the app instances a test file
 * creates, and a test can inject a lower `max` instead of issuing twenty real
 * plans.
 */
export function createPlanRouter(overrides: RateLimitOptions = {}): Router {
  // Keyed by the session's user id, as `routes/dump.ts`'s is: the general
  // `/api` limiter already meters per client, and this budget is per-user and
  // must survive a move between networks.
  const limitPlans = createRateLimit({
    max: PLAN_RATE_LIMIT_MAX,
    windowMs: PLAN_RATE_LIMIT_WINDOW_MS,
    keyFor: userIdOf,
    ...overrides,
  });

  const router = Router();

  // No validator: the request has no params, no body and no query. The only
  // input is the authenticated user, resolved against their stored zone.
  router.get("/today", async (req, res) => {
    const userId = userIdOf(req);
    const plan = await getPlan(userId, await todayFor(userId));

    // 204 rather than a 200 with a null body or a 404, matching `GET
    // /sessions/active`: nothing is wrong with the request, the day simply
    // has not been planned yet.
    if (plan === null) {
      res.status(204).end();
      return;
    }

    res.json(plan);
  });

  router.post("/today", limitPlans, async (req, res) => {
    const userId = userIdOf(req);
    const today = await todayFor(userId);

    let plan: DayPlanDto;
    try {
      plan = await planDay(userId, today);
    } catch (err) {
      if (!isUniqueConstraintViolation(err)) {
        throw err;
      }

      // The documented first-plan-of-the-day race (`planDay`): the loser of
      // the insert retries exactly once, by when the plan row exists and its
      // own upsert takes the lock instead of racing the insert again. A
      // second failure is not this race and propagates to the error handler.
      plan = await planDay(userId, today);
    }

    res.json(plan);
  });

  router.patch(
    "/blocks/:id",
    validateBlockId,
    validateUpdateBlock,
    async (req, res) => {
      const userId = userIdOf(req);
      const { scheduledStart, scheduledEnd, sortOrder } =
        validateUpdateBlock.data(req);

      const block = await updatePlanBlock(
        userId,
        validateBlockId.data(req).id,
        {
          scheduledStart:
            scheduledStart === undefined ? undefined : new Date(scheduledStart),
          scheduledEnd:
            scheduledEnd === undefined ? undefined : new Date(scheduledEnd),
          sortOrder,
        },
        await zoneFor(userId),
      );

      // 200 with the updated block, not a 204: the caller edited the block to
      // get back what it now holds, same as `PATCH /sessions/:id`.
      res.json(block);
    },
  );

  return router;
}
