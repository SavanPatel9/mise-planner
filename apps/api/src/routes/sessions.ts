// Pomodoro sessions: read the one that is running, start one, switch the task
// it is on, make a running one longer, and end it. Same three steps
// per handler as `routes/tasks.ts` and nothing else — read the validated input
// through the validator that parsed it, call the service with the session's user
// id, shape the response. No business logic, no query, no try/catch; Express 5
// forwards a rejected promise to the error handler, which owns every error body.
//
// Mounted below the `requireAuth` line in `app.ts`, so `userIdOf` always has a
// session user to report. A client has no way to name the user it acts as: no
// handler here reads a user id out of the request.
import { Router } from "express";

import { userIdOf } from "../auth/requireAuth.js";
import { validate } from "../middleware/validate.js";
import {
  endSession,
  extendSession,
  getActiveSession,
  getLastAutoClosedSession,
  startSession,
  switchTask,
} from "../services/sessions.js";
import {
  endSessionSchema,
  extendSessionSchema,
  sessionIdParamsSchema,
  startSessionSchema,
  switchTaskSchema,
} from "./sessions.schema.js";

// One validator per schema-and-source, built once at module load. Each owns a
// private slot on the request, so the two mounted together on a route cannot
// read each other's result.
const validateStart = validate(startSessionSchema);
const validateSwitch = validate(switchTaskSchema);
const validateExtend = validate(extendSessionSchema);
const validateEnd = validate(endSessionSchema);
const validateSessionId = validate(sessionIdParamsSchema, "params");

export const sessionsRouter = Router();

// Declared ahead of every `/:id` route so none of them can claim `active` as an
// id — Express matches in registration order, and a later `GET /:id` would
// swallow this path.
//
// No validator: the request has no params, no body and no query. The only input
// is the authenticated user, which the service reads the open session by.
sessionsRouter.get("/active", async (req, res) => {
  const session = await getActiveSession(userIdOf(req));

  // 204 rather than a 200 with a null body or a 404: nothing is wrong with the
  // request, there is simply no session running. The web client maps the 204 to
  // `null` (see `apps/web/src/api/sessions.ts`, M4-T6), and a 404 would be
  // indistinguishable from the route being gone.
  if (session === null) {
    res.status(204).end();
    return;
  }

  res.json(session);
});

// A literal path like `/active`, and declared here for the same reason: ahead
// of every `/:id` route, so no later one can read `last-auto-closed` as an id.
// No validator either — the authenticated user is the only input.
sessionsRouter.get("/last-auto-closed", async (req, res) => {
  const session = await getLastAutoClosedSession(userIdOf(req));

  // 204 for "nothing to report", as above: the last session was ended by the
  // user, or there has never been one.
  if (session === null) {
    res.status(204).end();
    return;
  }

  res.json(session);
});

sessionsRouter.post("/", validateStart, async (req, res) => {
  const session = await startSession(userIdOf(req), validateStart.data(req));

  res.status(201).json(session);
});

// POST and not PATCH: the request does not set a field on the session, it asks
// for an action on it — close the segment that is open, open one on another
// task. `:id` first, as on the PATCH below.
sessionsRouter.post(
  "/:id/switch",
  validateSessionId,
  validateSwitch,
  async (req, res) => {
    const session = await switchTask(
      userIdOf(req),
      validateSessionId.data(req).id,
      validateSwitch.data(req),
    );

    // 200 with the whole session, not a 201 for the segment created: the
    // segment is not a resource the client addresses, and the timer screen
    // re-renders from this shape.
    res.json(session);
  },
);

// `:id` is validated ahead of the body so a malformed id is refused before
// anything reaches the database.
//
// PATCH rather than a `/extend` POST: the body names the field it changes, and
// `plannedMin` is the session's new total — the same field the start request
// set, written again.
sessionsRouter.patch(
  "/:id",
  validateSessionId,
  validateExtend,
  async (req, res) => {
    const session = await extendSession(
      userIdOf(req),
      validateSessionId.data(req).id,
      validateExtend.data(req),
    );

    // The session comes back in full rather than a 204: the timer screen
    // renders from exactly this shape, and the extend is the one write that
    // changes what it counts down to.
    res.json(session);
  },
);

// POST for the reason the switch above is one: ending is an action on the
// session — stamp it, close its clock, record how each task went — and the body
// is what the user filled in, not a field of the session being set. `:id`
// first, as on the two routes above.
sessionsRouter.post(
  "/:id/end",
  validateSessionId,
  validateEnd,
  async (req, res) => {
    const session = await endSession(
      userIdOf(req),
      validateSessionId.data(req).id,
      validateEnd.data(req),
    );

    // 200 and the finished session, not a 201 or a 204: nothing new is created
    // that the client addresses, and the wrap-up screen reads the segments and
    // outcomes straight off this shape.
    res.json(session);
  },
);
