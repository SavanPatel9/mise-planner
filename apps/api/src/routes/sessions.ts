// Pomodoro sessions: start one, switch the task it is on, and make a running
// one longer. Same three steps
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
  extendSession,
  startSession,
  switchTask,
} from "../services/sessions.js";
import {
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
const validateSessionId = validate(sessionIdParamsSchema, "params");

export const sessionsRouter = Router();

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
