import type {
  ActiveSessionDto,
  DayPlanDto,
  PlanBlockDto,
  TaskStatus,
} from "@mise/shared";
import { useEffect, useId, useRef, useState } from "react";

import { ApiRequestError } from "../api/client";
import { getTodayPlan, planToday, updatePlanBlock } from "../api/plan";
import { getActiveSession, startSession } from "../api/sessions";
import { ALERT_CLASSES, NOTICE_CLASSES } from "../components/messageClasses";
import { PlanTimeline } from "../components/PlanTimeline";
import { validateBlockTimes } from "../components/planTimelineGeometry";

interface PlanProps {
  /**
   * The session a block just opened, reported up so the shell's nav dot
   * describes the session this screen started — the same arrangement as
   * `Focus`'s `onSessionChange`.
   */
  onSessionStarted: (session: ActiveSessionDto) => void;
  /**
   * Take the user to the Focus screen: where a start lands, and where the
   * "already running" notice points.
   */
  onGoToFocus: () => void;
}

/** The four states of `GET /api/plan/today`, and nothing else. */
type LoadState =
  | { status: "loading" }
  | { status: "failed" }
  | { status: "empty" }
  | { status: "ready"; plan: DayPlanDto };

const LOAD_FAILED = "Couldn't load your plan. Please reload the page.";
const PLAN_FAILED = "Couldn't plan your day. Please try again.";
const SAVE_FAILED = "Couldn't save that time. Please try again.";
const START_FAILED = "Couldn't start the session. Please try again.";
const RATE_LIMITED =
  "Too many requests right now — give it a moment and try again.";
/**
 * The plan budget is per user and refills in minutes, not seconds
 * (`PLAN_RATE_LIMIT_WINDOW_MS` in `apps/api/src/routes/plan.ts` is five), so
 * it says so rather than borrowing the line above.
 */
const PLAN_RATE_LIMITED =
  "That's as many plans as this stretch allows — give it a few minutes and try again.";
const NOT_PLANNED =
  "Your day isn't planned yet. Mise reads your calendar, finds the gaps between what's already there, and fits your open tasks into them.";
const PLANNING_NOTICE =
  "Reading your calendar and fitting your day — this takes a few seconds.";
const REPLACE_NOTE =
  "Re-planning replaces the blocks below with a fresh fit against your calendar.";
const OVERFLOW_NOTE =
  "There was no room left in today's calendar for these. They stay on your list for another day.";
/** The 409 on start: another session is open, and that one is the truth. */
const SESSION_RUNNING =
  "A session is already running. Finish that one before starting another.";
/** The other 409 on start: the block's task was closed after the plan loaded. */
const TASK_CLOSED = "That task is already closed, so it can't be started.";

const CLOSED_STATUSES: readonly TaskStatus[] = ["DONE", "DROPPED"];

/**
 * The server's own bounds on `plannedMin`, mirrored from
 * `apps/api/src/routes/sessions.schema.ts` so a block shorter or longer than a
 * session can be is clamped here instead of being refused on the round trip.
 */
const PLANNED_MIN_MIN = 1;
const PLANNED_MIN_MAX = 600;

/**
 * A 429 gets its own line because waiting fixes it; a 400's field message is
 * shown as-is because it names what the user can correct; everything else is
 * the action-specific fallback. Same split as `mutationErrorCopy` in
 * `Tasks.tsx`, with the rate-limit line passed in because the plan budget's
 * wait is minutes where the rest of the API's is seconds.
 */
function mutationErrorCopy(
  error: unknown,
  rateLimited: string,
  fallback: string,
): string {
  if (error instanceof ApiRequestError) {
    if (error.status === 429) {
      return rateLimited;
    }
    const field = Object.values(error.body.fields ?? {})[0];
    if (field !== undefined) {
      return field;
    }
  }

  return fallback;
}

/** The two fields a block's time form has an error slot for. */
const BLOCK_TIME_FIELDS = ["scheduledStart", "scheduledEnd"] as const;

/**
 * The per-field messages of a refused time save, when the refusal names the
 * time fields — the server's "outside the plan's day" 400 does. `null` for
 * every other failure, which has no input to be shown against and goes to the
 * screen's error line instead. Only the two fields the form can show are
 * taken: a message keyed to anything else would be set and never rendered.
 */
function blockTimeFieldErrors(error: unknown): Record<string, string> | null {
  if (!(error instanceof ApiRequestError) || error.status !== 400) {
    return null;
  }

  const fields: Record<string, string> = {};
  for (const key of BLOCK_TIME_FIELDS) {
    const message = error.body.fields?.[key];
    if (message !== undefined) {
      fields[key] = message;
    }
  }

  return Object.keys(fields).length === 0 ? null : fields;
}

/**
 * How long a session on this block should be planned for: the block's own
 * length in whole minutes, clamped to what a session may be. A block the
 * clamp has to touch is a hand-edit gone strange (or a zero-length slot), and
 * a one-minute session the user can extend beats a refused start.
 */
function plannedMinFor(block: PlanBlockDto): number {
  const span =
    Date.parse(block.scheduledEnd) - Date.parse(block.scheduledStart);
  if (Number.isNaN(span)) {
    return PLANNED_MIN_MIN;
  }

  return Math.min(
    Math.max(Math.round(span / 60_000), PLANNED_MIN_MIN),
    PLANNED_MIN_MAX,
  );
}

/**
 * Today, time-blocked: the plan as it stands, the tasks that did not fit, and
 * the two ways into the day's work — correct a block's times, or start a
 * session on one.
 */
export function Plan({ onSessionStarted, onGoToFocus }: PlanProps) {
  const [load, setLoad] = useState<LoadState>({ status: "loading" });
  // Whether `POST /plan/today` is out. Held for both entries to it — the empty
  // state's button and the re-plan button — since only one of them is ever on
  // screen.
  const [planning, setPlanning] = useState(false);
  // One message slot for whichever mutation failed last; each new one clears
  // it so the copy always describes the latest attempt.
  const [mutationError, setMutationError] = useState<string | null>(null);
  // Block ids with a request in flight: their cards sit still so a second
  // submit cannot race the first, and a reconcile never lands on a rollback.
  const [pendingBlockIds, setPendingBlockIds] = useState<ReadonlySet<string>>(
    new Set(),
  );
  // Block id → field key → message: what a time edit was refused for, filed
  // against the block whose inputs show it.
  const [blockFieldErrors, setBlockFieldErrors] = useState<
    Record<string, Record<string, string>>
  >({});
  // Set by the 409 on start: a session is already open, so this screen offers
  // the way to it rather than an error the user cannot act on.
  const [sessionRunning, setSessionRunning] = useState(false);
  const headingId = useId();
  // One ref per button rather than one shared between them: the two are
  // mutually exclusive, and the first plan to land swaps which is mounted. A
  // single ref would have the refocus effect depend on React detaching the old
  // button's ref before attaching the new one's, which is ordering the effect
  // has no business knowing.
  const planFirstRef = useRef<HTMLButtonElement>(null);
  const replanRef = useRef<HTMLButtonElement>(null);
  const wasPlanning = useRef(false);

  /**
   * Same settle-and-refocus as the capture screen's buttons: disabling the
   * plan button mid-flight drops focus to `body`, where nothing returns it, so
   * it takes focus back once the request settles — only from `body`/nothing,
   * in case the user moved on while it was in flight.
   *
   * Whichever button is on screen now gets it: a plan that landed replaced the
   * empty state's with the re-plan one, and a plan that failed left the empty
   * state where it was.
   */
  useEffect(() => {
    const settled = wasPlanning.current && !planning;
    wasPlanning.current = planning;
    if (!settled) {
      return;
    }

    const focused = document.activeElement;
    if (focused === null || focused === document.body) {
      (replanRef.current ?? planFirstRef.current)?.focus();
    }
  }, [planning]);

  useEffect(() => {
    let active = true;

    void (async () => {
      try {
        const plan = await getTodayPlan();
        if (active) {
          // `null` is the 204: nothing is wrong, the day simply has not been
          // planned yet.
          setLoad(
            plan === null ? { status: "empty" } : { status: "ready", plan },
          );
        }
      } catch {
        if (active) {
          setLoad({ status: "failed" });
        }
      }
    })();

    return () => {
      active = false;
    };
  }, []);

  const markPending = (id: string) => {
    setPendingBlockIds((current) => new Set(current).add(id));
  };

  const clearPending = (id: string) => {
    setPendingBlockIds((current) => {
      const next = new Set(current);
      next.delete(id);
      return next;
    });
  };

  /**
   * Replaces one block wherever the plan has it, keeping the plan's order: the
   * list order is the reading order, and a saved time must not move a card in
   * the list. A block the plan no longer holds (a re-plan landed meanwhile) is
   * simply not there to replace.
   */
  const replaceBlock = (block: PlanBlockDto) => {
    setLoad((current) =>
      current.status === "ready"
        ? {
            status: "ready",
            plan: {
              ...current.plan,
              blocks: current.plan.blocks.map((existing) =>
                existing.id === block.id ? block : existing,
              ),
            },
          }
        : current,
    );
  };

  const handlePlan = () => {
    if (planning) {
      return;
    }

    // This plan speaks for itself: the last attempt's message and the field
    // errors of blocks that are about to be replaced both go first.
    setMutationError(null);
    setBlockFieldErrors({});
    setSessionRunning(false);
    setPlanning(true);

    void planToday()
      .then((plan) => {
        setLoad({ status: "ready", plan });
      })
      .catch((error: unknown) => {
        setMutationError(
          mutationErrorCopy(error, PLAN_RATE_LIMITED, PLAN_FAILED),
        );
      })
      .finally(() => {
        setPlanning(false);
      });
  };

  const handleSaveTimes = (
    block: PlanBlockDto,
    scheduledStart: string,
    scheduledEnd: string,
  ) => {
    if (pendingBlockIds.has(block.id)) {
      return;
    }

    setMutationError(null);

    // Refused here rather than on the round trip: the route refuses an
    // inverted slot too, but as a schema-level refine with no field for the
    // form to point at.
    const fields = validateBlockTimes(scheduledStart, scheduledEnd);
    if (fields !== null) {
      setBlockFieldErrors((current) => ({ ...current, [block.id]: fields }));
      return;
    }

    setBlockFieldErrors((current) => {
      if (current[block.id] === undefined) {
        return current;
      }
      const next = { ...current };
      delete next[block.id];
      return next;
    });

    markPending(block.id);
    replaceBlock({ ...block, scheduledStart, scheduledEnd });

    // Both times together, as `UpdatePlanBlockInput` documents: the route
    // refuses one without the other.
    void updatePlanBlock(block.id, { scheduledStart, scheduledEnd })
      .then((server) => {
        replaceBlock(server);
      })
      .catch((error: unknown) => {
        // `block` is the card as it stood before the optimistic write: putting
        // it back is the whole rollback.
        replaceBlock(block);

        // A refusal about the times themselves is said against the inputs,
        // in the server's own words, and the card keeps what was typed (it
        // does not re-seed while it has an error to show) so the fix is an
        // edit rather than a retype. Set in the same update as the rollback
        // above, which is what the card relies on. "Try again" would be the
        // wrong advice: the same times would be refused again.
        const fields = blockTimeFieldErrors(error);
        if (fields !== null) {
          setBlockFieldErrors((current) => ({
            ...current,
            [block.id]: fields,
          }));
          return;
        }

        setMutationError(mutationErrorCopy(error, RATE_LIMITED, SAVE_FAILED));
      })
      .finally(() => {
        clearPending(block.id);
      });
  };

  const handleStartSession = (block: PlanBlockDto) => {
    if (pendingBlockIds.has(block.id)) {
      return;
    }

    setMutationError(null);
    setSessionRunning(false);
    markPending(block.id);

    void (async () => {
      try {
        const started = await startSession({
          plannedMin: plannedMinFor(block),
          taskIds: [block.taskId],
        });
        // The start response carries `lastNote: null` for every task — the
        // carry note is read on `/active` — and `Focus` takes what it is
        // handed here as its initial data without reading again. So the
        // re-read happens before the handoff, as `Focus`'s own start does it,
        // falling back to the response: the session did start either way.
        const open = (await getActiveSession().catch(() => null)) ?? started;
        // Reported up before the handoff, so the screen the user lands on
        // already has the session the shell just learned about.
        onSessionStarted(open);
        onGoToFocus();
      } catch (error: unknown) {
        if (!(error instanceof ApiRequestError) || error.status !== 409) {
          setMutationError(
            mutationErrorCopy(error, RATE_LIMITED, START_FAILED),
          );
          return;
        }

        setMutationError(await startConflictCopy(block));
      } finally {
        clearPending(block.id);
      }
    })();
  };

  /**
   * A start is refused with a 409 for two unrelated reasons, and the status
   * alone does not say which: another session is open, or this block's task
   * was closed after the plan loaded. `/active` tells them apart, the way
   * `Focus`'s start does. Answers with the line for the error slot — `null`
   * for a running session, which has a notice of its own.
   */
  const startConflictCopy = async (
    block: PlanBlockDto,
  ): Promise<string | null> => {
    let open: ActiveSessionDto | null;
    try {
      open = await getActiveSession();
    } catch {
      return START_FAILED;
    }
    if (open !== null) {
      setSessionRunning(true);
      return null;
    }

    // No session in the way. The block's status is read back rather than
    // assumed: a task's status is the server's to say, and the read is also
    // what turns the card inert. Only this block is taken from it, so a time
    // edit in flight on another card is not written over.
    const fresh = await getTodayPlan()
      .then((plan) => plan?.blocks.find((found) => found.id === block.id))
      .catch(() => undefined);
    if (fresh !== undefined) {
      replaceBlock(fresh);
      if (!CLOSED_STATUSES.includes(fresh.status)) {
        // Open after all: the session in the way ended between the refusal
        // and the probe, so trying again is the right advice.
        return START_FAILED;
      }
    }

    return TASK_CLOSED;
  };

  return (
    <div className="mx-auto max-w-3xl">
      <h2 className="text-lg font-semibold text-slate-900">Plan</h2>
      <p className="mt-1 text-sm text-slate-600">
        Your day against your calendar, one block at a time.
      </p>

      {load.status === "loading" ? (
        <div role="status" className="mt-6 flex items-center gap-3">
          <span
            aria-hidden="true"
            // `motion-reduce:animate-none` leaves the ring itself visible, so
            // the indicator still reads as "busy" without the rotation.
            className="size-5 animate-spin rounded-full border-2 border-slate-300 border-t-slate-700 motion-reduce:animate-none"
          />
          <span className="sr-only">Loading your plan…</span>
        </div>
      ) : null}

      {load.status === "failed" ? (
        <p role="alert" className={`mt-6 ${ALERT_CLASSES}`}>
          {LOAD_FAILED}
        </p>
      ) : null}

      {load.status === "empty" ? (
        <div className="mt-6 rounded-md border border-slate-200 bg-white p-4">
          <p className="text-sm text-slate-700">{NOT_PLANNED}</p>
          <button
            ref={planFirstRef}
            type="button"
            onClick={handlePlan}
            disabled={planning}
            className="mt-3 rounded-md bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-slate-900"
          >
            {planning ? "Planning…" : "Plan my day"}
          </button>
        </div>
      ) : null}

      {load.status === "ready" ? (
        <>
          <div className="mt-6 rounded-md border border-slate-200 bg-white p-4">
            <PlanTimeline
              date={load.plan.date}
              blocks={load.plan.blocks}
              busy={load.plan.busy}
              pendingBlockIds={pendingBlockIds}
              blockFieldErrors={blockFieldErrors}
              onSaveTimes={handleSaveTimes}
              onStartSession={handleStartSession}
            />
          </div>

          <div className="mt-4">
            <button
              ref={replanRef}
              type="button"
              onClick={handlePlan}
              disabled={planning}
              className="rounded-md border border-slate-400 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-white"
            >
              {planning ? "Re-planning…" : "Re-plan my day"}
            </button>
            <p className="mt-1 text-xs text-slate-600">{REPLACE_NOTE}</p>
          </div>

          {load.plan.overflow.length > 0 ? (
            <section aria-labelledby={`${headingId}-overflow`} className="mt-6">
              <h3
                id={`${headingId}-overflow`}
                className="text-sm font-semibold text-slate-900"
              >
                Didn&rsquo;t fit today{" "}
                <span className="font-normal text-slate-500">
                  ({load.plan.overflow.length})
                </span>
              </h3>
              <p className="mt-1 text-sm text-slate-600">{OVERFLOW_NOTE}</p>
              {/* In the order the planner would have scheduled them, which is
                  the order the response lists them in. */}
              <ul className="mt-2 divide-y divide-slate-100 rounded-md border border-slate-200 bg-white">
                {load.plan.overflow.map((task) => (
                  <li key={task.id} className="px-4 py-3">
                    <p className="truncate text-sm text-slate-900">
                      {task.title}
                    </p>
                    {/* Left out entirely when there is neither a project nor
                        an estimate, rather than an empty line with a margin. */}
                    {task.project !== null || task.estimateMin !== null ? (
                      <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-600">
                        {task.project !== null ? (
                          <span>{task.project}</span>
                        ) : null}
                        {task.estimateMin !== null ? (
                          <span>{task.estimateMin} min</span>
                        ) : null}
                      </p>
                    ) : null}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </>
      ) : null}

      {/* Rendered unconditionally so the live region exists before it has
          anything to announce: the plan request is a calendar round trip and
          takes a few seconds. */}
      <div role="status">
        {planning ? (
          <p className="mt-4 text-sm text-slate-600">{PLANNING_NOTICE}</p>
        ) : null}
      </div>

      {/* The 409 on start, with the way to the session it names. Notice
          colours, since nothing went wrong, but `role="alert"`: it answers the
          click the user just made, and a start that silently did not happen is
          worth interrupting for. */}
      {sessionRunning ? (
        <div role="alert" className={`mt-4 ${NOTICE_CLASSES}`}>
          <p>{SESSION_RUNNING}</p>
          <button
            type="button"
            onClick={onGoToFocus}
            className="mt-2 rounded-md border border-slate-400 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
          >
            Go to Focus
          </button>
        </div>
      ) : null}

      {/* One slot for whichever of the three mutations failed last; each new
          one clears it. */}
      {mutationError !== null ? (
        <p role="alert" className={`mt-4 ${ALERT_CLASSES}`}>
          {mutationError}
        </p>
      ) : null}
    </div>
  );
}
