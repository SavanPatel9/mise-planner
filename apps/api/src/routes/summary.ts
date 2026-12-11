// The end-of-day summary endpoint: one read of one day. Same three steps as
// `routes/settings.ts` and `routes/plan.ts` — read the validated input through
// the validator that parsed it, call the service with the session's user id,
// shape the response — and nothing else.
//
// No rate limiter of its own, unlike `routes/plan.ts` and `routes/dump.ts`:
// this is a read that writes nothing and calls nothing but the database, so the
// general `/api` budget in `app.ts` is the only one it needs.
//
// Mounted below the `requireAuth` line in `app.ts`, so `userIdOf` always has a
// session user to report and a client has no way to name the day's owner.
import { Router } from "express";

import { userIdOf } from "../auth/requireAuth.js";
import { validate } from "../middleware/validate.js";
import { getDaySummary } from "../services/summary.js";
import { getSummaryQuerySchema } from "./summary.schema.js";

// One validator, built once at module load, owning a private slot on the
// request — as in `routes/tasks.ts`. On the query string, which is the only
// input this route has.
const validateQuery = validate(getSummaryQuerySchema, "query");

/**
 * The `YYYY-MM-DD` the client asked for, as the UTC midnight that stands for
 * that calendar day — the `@db.Date` representation `getDaySummary` takes.
 * Wire-shape translation, the same thing `PATCH /plan/blocks/:id` does with its
 * ISO instants; the day is already known to be a real calendar date, since
 * `getSummaryQuerySchema` rejects the ones that are not.
 */
function toDay(date: string): Date {
  return new Date(`${date}T00:00:00.000Z`);
}

export const summaryRouter = Router();

// Always a 200, never a 404: a day with nothing planned and nothing worked has
// a summary — the empty one `DaySummaryDto` documents — and this route has no
// refusal of its own beyond the 400 the validator raises for a `date` that is
// not a calendar day (or a query key that is not `date`). An omitted `date` is
// resolved by the service as today in the user's own stored zone, the way
// `todayFor` resolves it for `routes/plan.ts`.
summaryRouter.get("/", validateQuery, async (req, res) => {
  const { date } = validateQuery.data(req);

  const summary = await getDaySummary(
    userIdOf(req),
    date === undefined ? undefined : toDay(date),
  );

  res.json(summary);
});
