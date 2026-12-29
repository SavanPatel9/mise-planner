// The brain-dump endpoints: the parse (text in, candidate tasks out, nothing
// saved) and one read, whether a dump has been saved today.
// Same three steps per handler as `routes/settings.ts` — read the validated
// input through the validator that parsed it, call the service with the
// session's user id, shape the response — and nothing else: no query of its
// own, no business logic, no try/catch. Every failure `parseBrainDump` raises
// is an operational `AppError` already, so the central handler answers it.
//
// Nothing here logs. The dump is user prose under the same rule as an OAuth
// token (see the header of `services/claudeParser.ts`), so neither the text nor
// a parsed title ever reaches a `console.*`, an error message, or a thrown
// `cause`.
//
// Mounted below the `requireAuth` line in `app.ts`, so `userIdOf` always has a
// session user to report — which is also the only place the user id comes from,
// both for the settings read and for the rate-limit bucket.
import type { DumpTodayResponse, ParseDumpResponse } from "@mise/shared";
import { Router } from "express";

import { userIdOf } from "../auth/requireAuth.js";
import {
  createRateLimit,
  type RateLimitOptions,
} from "../middleware/rateLimit.js";
import { validate } from "../middleware/validate.js";
import { parseBrainDump } from "../services/claudeParser.js";
import { getSettings } from "../services/settings.js";
import { hasDumpedToday } from "../services/tasks.js";
import { resolvableZoneOrDefault } from "../timezone.js";
import { parseDumpSchema } from "./dump.schema.js";

/**
 * Parses allowed per user per window. Far stricter than the limits in `app.ts`,
 * for a different reason: this is the one route that spends money and a
 * multi-second upstream call per request, so the budget is what a person
 * re-dumping and re-parsing a morning could plausibly need, not what the
 * session store can take.
 */
export const DUMP_RATE_LIMIT_MAX = 10;

/** Window length for the parse budget: 5 minutes. */
export const DUMP_RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;

// One validator for the one schema, built once at module load and owning a
// private slot on the request — as in `routes/settings.ts`.
const validateParse = validate(parseDumpSchema);

/**
 * Builds the dump router. A factory, like `createAuthRouter`, because the
 * limiter below holds counters: every `createApp` gets its own budget rather
 * than sharing one across the app instances a test file creates, and a test can
 * inject a clock or a lower `max` instead of issuing ten real parses.
 */
export function createDumpRouter(overrides: RateLimitOptions = {}): Router {
  // Keyed by the session's user id, not by address: the general `/api` limiter
  // already meters per client, and what this one protects is a per-user budget
  // that moving between networks must not reset. `userIdOf` throws if the
  // router is ever mounted above `requireAuth`, which surfaces as a 500 rather
  // than one shared bucket for everyone.
  const limitParses = createRateLimit({
    max: DUMP_RATE_LIMIT_MAX,
    windowMs: DUMP_RATE_LIMIT_WINDOW_MS,
    keyFor: userIdOf,
    ...overrides,
  });

  const router = Router();

  // Validation ahead of the limiter on purpose: an over-long or empty body is a
  // 400 that costs no budget, so a client fixing its request is not then locked
  // out of the parses it never got. The reverse — spending a parse on a body
  // that was never going to reach Claude — is the worse trade, and a loop of
  // rejected bodies is still capped by the general `/api` limit.
  router.post("/parse", validateParse, limitParses, async (req, res) => {
    const { text } = validateParse.data(req);

    // The stored zone, not a client-supplied one: the dump's relative deadlines
    // are resolved against the user's own day, and a zone in the body would be
    // a client writing part of the system prompt. Unresolvable falls back to
    // UTC rather than failing the parse — see `timezone.ts`.
    const { timezone } = await getSettings(userIdOf(req));

    const tasks = await parseBrainDump({
      text,
      now: new Date(),
      timezone: resolvableZoneOrDefault(timezone),
    });

    // Nothing is written here: these rows are the preview the user edits, and
    // the bulk-create route is what persists the ones they keep.
    const body: ParseDumpResponse = { tasks };
    res.json(body);
  });

  // No `limitParses` here, on purpose: this is a cheap read the shell issues
  // on every load, and spending the parse budget on it would lock the user out
  // of parsing by reloading. The general `/api` limiter in `app.ts` meters it.
  router.get("/today", async (req, res) => {
    const body: DumpTodayResponse = {
      dumpedToday: await hasDumpedToday(userIdOf(req)),
    };
    res.json(body);
  });

  return router;
}
