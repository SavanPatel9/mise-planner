// The end-of-day summary endpoints: the read of one day, and the write-up of
// one day. Same three steps per handler as `routes/settings.ts` and
// `routes/plan.ts` — read the validated input through the validator that
// parsed it, call the service with the session's user id, shape the response —
// and nothing else: no query of its own, no try/catch. Every refusal
// `generateDayNarrative` raises is an operational `AppError` already, so the
// central handler answers it.
//
// The read has no rate limiter of its own: it writes nothing and calls nothing
// but the database, so the general `/api` budget in `app.ts` is the only one
// it needs. The write-up does — it is the second route, after `POST
// /api/dump/parse`, that spends a Claude call per request (see
// `NARRATIVE_RATE_LIMIT_MAX`).
//
// Nothing here logs. A narrative is built from task titles and session notes
// and is user content under the same rule as the brain dump (see the header of
// `services/dayNarrative.ts`).
//
// Mounted below the `requireAuth` line in `app.ts`, so `userIdOf` always has a
// session user to report and a client has no way to name the day's owner.
import type { DayNarrativeResponse } from "@mise/shared";
import { Router } from "express";

import { userIdOf } from "../auth/requireAuth.js";
import {
  createRateLimit,
  type RateLimitOptions,
} from "../middleware/rateLimit.js";
import { validate } from "../middleware/validate.js";
import { generateDayNarrative, getDaySummary } from "../services/summary.js";
import {
  getSummaryQuerySchema,
  writeNarrativeSchema,
} from "./summary.schema.js";

/**
 * Write-ups allowed per user per window. Tighter than the parse budget
 * (`DUMP_RATE_LIMIT_MAX`): a day is written up once, perhaps rewritten once or
 * twice, and every request past that is a Claude call nobody is reading.
 */
export const NARRATIVE_RATE_LIMIT_MAX = 5;

/** Window length for the write-up budget: 10 minutes. */
export const NARRATIVE_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;

// One validator per schema, built once at module load, each owning a private
// slot on the request — as in `routes/tasks.ts`. The read's input is its query
// string; the write-up's is its body.
const validateQuery = validate(getSummaryQuerySchema, "query");
const validateNarrative = validate(writeNarrativeSchema);

/**
 * The `YYYY-MM-DD` the client asked for, as the UTC midnight that stands for
 * that calendar day — the `@db.Date` representation `getDaySummary` takes.
 * Wire-shape translation, the same thing `PATCH /plan/blocks/:id` does with its
 * ISO instants; the day is already known to be a real calendar date, since
 * both schemas reject the ones that are not.
 */
function toDay(date: string): Date {
  return new Date(`${date}T00:00:00.000Z`);
}

/**
 * Builds the summary router. A factory, like `createDumpRouter` and for the
 * same reason: the limiter below holds counters, so every `createApp` gets its
 * own budget and a test can inject a clock or a lower `max`.
 */
export function createSummaryRouter(overrides: RateLimitOptions = {}): Router {
  // Keyed by the session's user id, not by address — see `createDumpRouter`.
  const limitNarratives = createRateLimit({
    max: NARRATIVE_RATE_LIMIT_MAX,
    windowMs: NARRATIVE_RATE_LIMIT_WINDOW_MS,
    keyFor: userIdOf,
    ...overrides,
  });

  const router = Router();

  // Always a 200, never a 404: a day with nothing planned and nothing worked
  // has a summary — the empty one `DaySummaryDto` documents — and this route
  // has no refusal of its own beyond the 400 the validator raises for a `date`
  // that is not a calendar day (or a query key that is not `date`). An omitted
  // `date` is resolved by the service as today in the user's own stored zone,
  // the way `todayFor` resolves it for `routes/plan.ts`. No `limitNarratives`
  // here, on purpose: the screen issues this on every load and day change.
  router.get("/", validateQuery, async (req, res) => {
    const { date } = validateQuery.data(req);

    const summary = await getDaySummary(
      userIdOf(req),
      date === undefined ? undefined : toDay(date),
    );

    res.json(summary);
  });

  // Validation ahead of the limiter, as on `POST /dump/parse`: a malformed
  // body costs no budget. The two refusals the service makes before calling
  // Claude — a future day, an empty day — do cost one: they are only knowable
  // after database reads, and a client that keeps asking for them is exactly
  // what this limiter is for.
  router.post(
    "/narrative",
    validateNarrative,
    limitNarratives,
    async (req, res) => {
      const { date } = validateNarrative.data(req);

      const body: DayNarrativeResponse = await generateDayNarrative(
        userIdOf(req),
        toDay(date),
      );

      res.json(body);
    },
  );

  return router;
}
