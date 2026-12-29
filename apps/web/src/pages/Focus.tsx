import type {
  ActiveSessionDto,
  AutoClosedSessionDto,
  EndSessionInput,
  SessionTaskDto,
  Task,
  TaskStatus,
} from "@mise/shared";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";

import { ApiRequestError } from "../api/client";
import {
  endSession,
  extendSession,
  getActiveSession,
  getLastAutoClosedSession,
  startSession,
  switchTask,
} from "../api/sessions";
import { listTasks } from "../api/tasks";
import { ALERT_CLASSES, NOTICE_CLASSES } from "../components/messageClasses";
import { SessionEndDialog } from "../components/SessionEndDialog";
import { SwitchNudge } from "../components/SwitchNudge";
import { Timer } from "../components/Timer";
import { remainingMs } from "../components/timerClock";

interface FocusProps {
  /**
   * The shell's copy of the open session, read once on its mount. Non-null is
   * this screen's initial data — the user clicked through to a session the
   * shell already fetched, so there is nothing to fetch again.
   */
  session: ActiveSessionDto | null;
  /**
   * Every session value this screen learns goes back up, so the shell's nav
   * dot describes the same session the screen is showing.
   */
  onSessionChange: (session: ActiveSessionDto | null) => void;
  /**
   * Called once a session has finished and this screen has settled back onto
   * the picker — after the end request, and after the 409 that means it was
   * already finished somewhere else. The shell ignores it today; it exists so
   * an end-of-day handoff is a wiring change there rather than a new prop.
   */
  onEnd?: () => void;
}

/**
 * The four states of this screen: the `/active` read, its failure, and the two
 * screens the answer picks between — no session to run (`setup`) or one
 * already running (`active`).
 */
type LoadState =
  | { status: "loading" }
  | { status: "failed" }
  | { status: "setup"; tasks: Task[] }
  | { status: "active"; session: ActiveSessionDto };

/** Which of the four session mutations is unanswered — only ever one. */
type Pending = "start" | "switch" | "extend" | "end";

const LOAD_FAILED = "Couldn't load your session. Please reload the page.";
const START_FAILED = "Couldn't start the session. Please try again.";
const SWITCH_FAILED = "Couldn't switch tasks. Please try again.";
const EXTEND_FAILED = "Couldn't add the time. Please try again.";
const END_FAILED = "Couldn't end the session. Please try again.";
const RATE_LIMITED =
  "Too many requests right now — give it a moment and try again.";
const NO_TASKS_PICKED = "Pick at least one task to work through.";
const NOTHING_OPEN = "Nothing open to work on — add a task on Today first.";
/**
 * The 409 on end, and on a switch or an extend once `/active` confirms it: the
 * session is gone, and that is all there is to say.
 */
const ENDED_ELSEWHERE = "That session was already wrapped up somewhere else.";

/**
 * What the picker says, once, about a session the daily rollover closed
 * because it was never ended. A notice and nothing else: there is no control
 * on it but Dismiss.
 */
const AUTO_CLOSED =
  "Your last session was closed automatically because it was left running.";
/** Names the notice's status region apart from the picker's own. */
const AUTO_CLOSED_LABEL = "Last session";

/**
 * Where this device remembers the one auto-closed session it has already been
 * told about. Only the latest id is kept, so nothing accumulates.
 */
const AUTO_CLOSED_ACK_KEY = "mise.focus.autoClosedAck";

/** Browser-locale date and time, the arrangement `DUE_FORMAT` in `TaskRow.tsx` uses. */
const ENDED_AT_FORMAT = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

/** `""` for an unparsable instant, as `formatTimeRange` answers one. */
function formatEndedAt(iso: string): string {
  const instant = Date.parse(iso);
  return Number.isNaN(instant) ? "" : ENDED_AT_FORMAT.format(new Date(instant));
}

/**
 * The acknowledged id, or null — also when storage is unavailable (private
 * mode, a blocked origin), which must cost nothing but the memory.
 */
function readAutoClosedAck(): string | null {
  try {
    return window.localStorage.getItem(AUTO_CLOSED_ACK_KEY);
  } catch {
    return null;
  }
}

function writeAutoClosedAck(sessionId: string): void {
  try {
    window.localStorage.setItem(AUTO_CLOSED_ACK_KEY, sessionId);
  } catch {
    // The caller keeps the id in memory, which covers this mount.
  }
}

/**
 * The picker's read of `/sessions/last-auto-closed`. `pending` until it has
 * answered for this landing on the picker; then the session worth a notice, or
 * null — nothing reported, already acknowledged here, or a failed read, which
 * is silent.
 */
type AutoClosedState =
  | { status: "pending" }
  | { status: "settled"; session: AutoClosedSessionDto | null };

const AUTO_CLOSED_PENDING: AutoClosedState = { status: "pending" };

/**
 * The server's own ceiling on `plannedMin`, mirrored from
 * `apps/api/src/routes/sessions.schema.ts` so a start or an extend that cannot
 * be accepted is refused here instead of making the round trip.
 */
const PLANNED_MIN_MAX = 600;
const PLANNED_MIN_MIN = 1;
const INVALID_MINUTES = `Enter a whole number of minutes between ${String(PLANNED_MIN_MIN)} and ${String(PLANNED_MIN_MAX)}.`;

/**
 * The server's own ceiling on tasks in one session, mirrored from
 * `SESSION_TASKS_MAX` in `apps/api/src/routes/sessions.schema.ts`: the picker
 * stops there rather than letting a start be refused with the schema's own
 * wording.
 */
const SESSION_TASKS_MAX = 20;
const PICK_LIMIT = `That's all ${String(SESSION_TASKS_MAX)} tasks one session can hold.`;

/** The spec's three lengths; the minutes field below is the custom option. */
const DURATION_PRESETS = [25, 50, 90] as const;

/** What the extend buttons add to the session's current total. */
const EXTEND_STEPS = [10, 25] as const;

/** Why every extend step has gone dead: the server's ceiling, not a fault. */
const EXTEND_CAPPED = `No more time can be added — a session tops out at ${String(PLANNED_MIN_MAX)} minutes.`;

/**
 * The statuses worth working through: a done or dropped task is not what a
 * session is for, and the picker filters the one `GET /api/tasks` read rather
 * than making one request per status.
 */
const OPEN_STATUSES: readonly TaskStatus[] = ["TODO", "IN_PROGRESS"];

const PICK_ROW_CLASSES =
  "flex w-full items-start gap-3 px-4 py-3 text-left hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-transparent";
const PRESET_BUTTON_CLASSES =
  "rounded-md border px-3 py-1.5 text-sm font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 disabled:cursor-not-allowed disabled:opacity-60";
/** `aria-pressed` names the chosen length; this is the matching styling. */
const PRESET_CHOSEN_CLASSES = `${PRESET_BUTTON_CLASSES} border-slate-900 bg-slate-900 text-white`;
const PRESET_OTHER_CLASSES = `${PRESET_BUTTON_CLASSES} border-slate-400 bg-white text-slate-700 hover:bg-slate-50 disabled:hover:bg-white`;
const ACTION_BUTTON_CLASSES =
  "rounded-md border border-slate-400 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-white";
const SESSION_ROW_CLASSES =
  "block w-full px-4 py-3 text-left hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900";

/**
 * Both row buttons below carry an explicit label rather than leaning on their
 * content: the accessible name of nested elements is the concatenation of
 * their trimmed text, so "Write spec" beside "Acme" beside "30 min" reads as
 * one run-together word. The label repeats the row's visible facts in the same
 * words and order, so it never diverges from what is on screen (WCAG 2.5.3).
 */
function pickLabel(task: Task, order: number, pickedCount: number): string {
  const parts = [task.title];
  if (task.project !== null) {
    parts.push(task.project);
  }
  if (task.estimateMin !== null) {
    parts.push(`${String(task.estimateMin)} min`);
  }
  if (task.status === "IN_PROGRESS") {
    parts.push("In progress");
  }
  if (order > 0) {
    parts.push(`picked ${String(order)} of ${String(pickedCount)}`);
  }
  return parts.join(", ");
}

/**
 * The last number key that switches: rows past it have no shortcut and show
 * no number.
 */
const SHORTCUT_ROWS_MAX = 9;

/**
 * Where a number key is typing rather than switching. An attribute selector
 * for `contenteditable` rather than `isContentEditable`, which jsdom does not
 * implement.
 */
const TYPING_TARGETS =
  'input, textarea, select, [contenteditable]:not([contenteditable="false"])';

function sessionRowLabel(
  task: SessionTaskDto,
  isActive: boolean,
  shortcut: number | null,
): string {
  const parts = [task.title];
  if (isActive) {
    parts.push("Working on this now");
  }
  if (task.project !== null) {
    parts.push(task.project);
  }
  if (task.estimateMin !== null) {
    parts.push(`${String(task.estimateMin)} min`);
  }
  if (task.lastNote !== null) {
    parts.push(`Where you left off: ${task.lastNote}`);
  }
  // Last, so the row is still named by its title; in words, because the badge
  // that shows the number is hidden from the name.
  if (shortcut !== null) {
    parts.push(`key ${String(shortcut)}`);
  }
  return parts.join(", ");
}

/**
 * The total an extend asks the server for. Before the bell it is simply the
 * current total plus the step. Once the countdown is at zero or past it,
 * "add" means from now: raising the old total would let the overrun eat the
 * extension (or swallow it entirely), so the total becomes the time already
 * spent plus the added minutes — elapsed derived from the server's
 * `startedAt` against the same clock the countdown reads, and ceiled so the
 * clock shows at least the full added time. At the exact moment of expiry
 * both arithmetics agree, and `<= 0` keeps that press on the from-now
 * branch.
 *
 * Pure in `now`, so the extend buttons' disabled state can render from the
 * same arithmetic the press would send: a predicate on the raw `plannedMin`
 * would leave a button enabled in deep overrun whose press the handler then
 * refuses — a button that visibly does nothing, the very bug the from-now
 * total exists to fix.
 */
function extendedTotal(
  current: ActiveSessionDto,
  added: number,
  now: number,
): number {
  return remainingMs(current.startedAt, current.plannedMin, now) <= 0
    ? Math.ceil((now - Date.parse(current.startedAt)) / 60_000) + added
    : current.plannedMin + added;
}

/**
 * The press-time entry to that arithmetic. Module-level because it reads the
 * wall clock, which a component body may not.
 */
function extendedTotalNow(current: ActiveSessionDto, added: number): number {
  return extendedTotal(current, added, Date.now());
}

/**
 * The same split as `mutationErrorCopy` in `Tasks.tsx`: a 429 gets its own
 * line because waiting fixes it, a 400's field message is shown as-is because
 * it names what the user can correct, and everything else is the
 * action-specific fallback.
 */
function mutationErrorCopy(error: unknown, fallback: string): string {
  if (error instanceof ApiRequestError) {
    if (error.status === 429) {
      return RATE_LIMITED;
    }
    const field = Object.values(error.body.fields ?? {})[0];
    if (field !== undefined) {
      return field;
    }
  }

  return fallback;
}

export function Focus({ session, onSessionChange, onEnd }: FocusProps) {
  const [load, setLoad] = useState<LoadState>(() =>
    session === null ? { status: "loading" } : { status: "active", session },
  );
  // The picker's chosen ids, in the order they were tapped: that order is what
  // the start payload carries, and its first entry is the session's first
  // segment.
  const [picked, setPicked] = useState<string[]>([]);
  const [minutes, setMinutes] = useState(String(DURATION_PRESETS[0]));
  const [minutesError, setMinutesError] = useState<string | null>(null);
  // One mutation at a time, across all three: each answers with the whole
  // session, so two in flight means the later response overwrites what the
  // earlier one established — an extend computed from the pre-switch segment
  // snaps the highlight back, and a switch landing after an extend loses the
  // new `plannedMin`, which the next extend is then refused for.
  const [pending, setPending] = useState<Pending | null>(null);
  // The task a switch is in flight for: the optimistic highlight. The guard
  // above is what makes a second tap a no-op while the first is unanswered.
  const [switchingTo, setSwitchingTo] = useState<string | null>(null);
  // One message slot for whichever request failed last; each new one clears it
  // so the copy always describes the latest attempt.
  const [mutationError, setMutationError] = useState<string | null>(null);
  // Whether the finish dialog is showing. It stays mounted either way, so the
  // outcomes and notes typed into it survive a cancel.
  const [endOpen, setEndOpen] = useState(false);
  // An end failure belongs inside the dialog, where the answers still are —
  // not in the slot above, which the screen behind it renders.
  const [endError, setEndError] = useState<string | null>(null);
  // Whether the countdown has run out, as the Timer reports it: what turns the
  // finish button prominent. Nothing opens the dialog but a click.
  const [expired, setExpired] = useState(false);
  // Set by a 409 that found the session already ended, so the picker can say
  // why it vanished. The id of that session, so the auto-closed notice can
  // take the line's place when it is about the same one.
  const [endedElsewhere, setEndedElsewhere] = useState<string | null>(null);
  // Pending whenever the picker is not the screen: reset on the way out of it
  // (a start), so every landing reads afresh.
  const [autoClosed, setAutoClosed] =
    useState<AutoClosedState>(AUTO_CLOSED_PENDING);
  // The acknowledged id again, for a device whose storage refuses the write:
  // enough to keep a dismissed notice from returning within this mount.
  const autoClosedAck = useRef<string | null>(null);
  // Where "now" is for the extend buttons' disabled state. Pre-expiry the
  // prospective totals read only `plannedMin`, so this can sit still — stale,
  // it only errs toward "not expired", which is then true. Once the bell
  // rings the from-now totals grow with the overrun, so the effect below
  // ticks this until one by one they pass the cap and the steps go dead.
  const [now, setNow] = useState(() => Date.now());
  const fieldId = useId();
  // The prop as it stood on the first render, so the mount effect below can
  // skip its fetch without taking a changing prop as a dependency.
  const initialSession = useRef(session);
  const sessionRef = useRef<HTMLElement>(null);
  const pickerRef = useRef<HTMLElement>(null);
  // Raised when a switch or an extend finds the session dead: the control the
  // user pressed is about to unmount with the rest of the running session, so
  // the effect below lands focus on the picker that replaces it.
  const focusPickerNext = useRef(false);
  // Which screen the user was last shown, so focus only follows the
  // setup-to-active handoff below.
  const shownStatus = useRef<LoadState["status"]>(load.status);

  useEffect(() => {
    if (initialSession.current !== null) {
      return;
    }

    let active = true;

    void (async () => {
      try {
        const open = await getActiveSession();
        if (!active) {
          return;
        }
        if (open !== null) {
          setLoad({ status: "active", session: open });
          return;
        }

        // Only reached with no session to resume: the picker is the screen, so
        // its tasks are part of this load rather than a second spinner.
        const tasks = await listTasks();
        if (active) {
          setLoad({
            status: "setup",
            tasks: tasks.filter((task) => OPEN_STATUSES.includes(task.status)),
          });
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

  const onPicker = load.status === "setup";

  /**
   * Every landing on the picker asks whether the last session was closed
   * automatically: the mount with nothing open, and the return from a session
   * that ended. After the picker is on screen, never before — the read only
   * ever adds a notice above it, and a failure adds nothing.
   */
  useEffect(() => {
    if (!onPicker) {
      return;
    }

    let active = true;

    void getLastAutoClosedSession()
      .catch(() => null)
      .then((reported) => {
        if (!active) {
          return;
        }
        const acknowledged =
          reported !== null &&
          (reported.id === readAutoClosedAck() ||
            reported.id === autoClosedAck.current);
        setAutoClosed({
          status: "settled",
          session: acknowledged ? null : reported,
        });
      });

    return () => {
      active = false;
    };
  }, [onPicker]);

  const openSession = load.status === "active" ? load.session : null;
  const starting = pending === "start";
  const autoClosedNotice =
    onPicker && autoClosed.status === "settled" ? autoClosed.session : null;

  /** For good on this device: Dismiss, and the start of the next session. */
  const acknowledgeAutoClosed = (sessionId: string) => {
    autoClosedAck.current = sessionId;
    writeAutoClosedAck(sessionId);
  };

  /**
   * One place that reports upward, rather than a call beside every `setLoad`:
   * a start, a switch, an extend and the mount read all land in `load`, so
   * syncing from it cannot miss one. The shell's setter is `useState`'s, so a
   * repeat of the same value re-renders nothing.
   */
  useEffect(() => {
    onSessionChange(openSession);
  }, [openSession, onSessionChange]);

  useEffect(() => {
    // A start unmounts the form the user was working in, which would drop
    // keyboard and screen-reader focus to `body`: it follows the handoff onto
    // the running session instead, as focus follows a view change in `App`.
    // Only on that transition — a session already open on arrival is the
    // screen the user asked for, not a change to move focus for.
    const previous = shownStatus.current;
    shownStatus.current = load.status;

    if (previous === "setup" && load.status === "active") {
      sessionRef.current?.focus();
    }

    if (load.status === "setup" && focusPickerNext.current) {
      focusPickerNext.current = false;
      // Only from `body`/nothing, in case the user moved on (to the nav, say)
      // while the probe was out.
      const focused = document.activeElement;
      if (focused === null || focused === document.body) {
        pickerRef.current?.focus();
      }
    }
  }, [load.status]);

  useEffect(() => {
    if (!expired || openSession === null) {
      return;
    }

    // No catch-up before the first tick: the render that flipped `expired`
    // read a `now` from before the crossing, but at the crossing the two
    // arithmetics agree, so that render's predicate was right anyway.
    const tick = setInterval(() => {
      setNow(Date.now());
    }, 1000);

    return () => {
      clearInterval(tick);
    };
    // `openSession` by identity: a landed mutation restarts the interval,
    // which only costs one early tick.
  }, [expired, openSession]);

  const togglePick = (taskId: string) => {
    setMutationError(null);
    setPicked((current) => {
      if (current.includes(taskId)) {
        return current.filter((id) => id !== taskId);
      }

      // The unpicked rows are disabled at the ceiling; this is the backstop.
      return current.length >= SESSION_TASKS_MAX
        ? current
        : [...current, taskId];
    });
  };

  const handleStart = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending !== null) {
      return;
    }

    // Every submit speaks for itself: both message slots are cleared before
    // any validation can return early, and so is the line explaining where the
    // last session went — this one is about the session being started.
    setMutationError(null);
    setMinutesError(null);
    setEndedElsewhere(null);

    if (picked.length === 0) {
      setMutationError(NO_TASKS_PICKED);
      return;
    }

    // The field's own `min`/`max`/`step` already stop a browser from
    // submitting most bad values — this is the backstop that catches what they
    // don't (an empty field, a browser falling back to a plain text input), so
    // a refusable `plannedMin` never reaches the route.
    const plannedMin = Number(minutes);
    if (
      !Number.isInteger(plannedMin) ||
      plannedMin < PLANNED_MIN_MIN ||
      plannedMin > PLANNED_MIN_MAX
    ) {
      setMinutesError(INVALID_MINUTES);
      return;
    }

    setPending("start");

    void (async () => {
      try {
        let open: ActiveSessionDto;
        try {
          const started = await startSession({ plannedMin, taskIds: picked });
          // The start response carries `lastNote: null` for every task — the
          // carry note is read on `/active` — so the screen the user lands on
          // is the re-read, not the response. A re-read that fails or finds
          // nothing falls back to the response: the session did start, and
          // dropping it would leave the screen lying about that.
          open = (await getActiveSession().catch(() => null)) ?? started;
        } catch (error) {
          if (!(error instanceof ApiRequestError) || error.status !== 409) {
            throw error;
          }
          // A session is already open (another tab, a screen left behind).
          // That session is the truth, so land on it rather than report a
          // conflict the user cannot act on.
          const existing = await getActiveSession();
          if (existing === null) {
            throw error;
          }
          open = existing;
        }

        // A new session is under way, so the notice about the last one has
        // been seen for the last time — and the next landing on the picker
        // reads afresh.
        if (autoClosedNotice !== null) {
          acknowledgeAutoClosed(autoClosedNotice.id);
        }
        setAutoClosed(AUTO_CLOSED_PENDING);
        setLoad({ status: "active", session: open });
      } catch (error: unknown) {
        setMutationError(mutationErrorCopy(error, START_FAILED));
      } finally {
        setPending(null);
      }
    })();
  };

  /**
   * Lands the screen back on the picker once a session is over — ended here,
   * or found already ended somewhere else, in which case `foundEndedId` is
   * that session's id and what makes the picker say so.
   */
  const settleOnPicker = async (foundEndedId: string | null) => {
    // The session is over either way, so the picker's tasks are read
    // again: their statuses are what the outcomes just changed. A failed
    // read is not worth keeping the dialog open for — an empty picker
    // still tells the truth that no session is running.
    const tasks = await listTasks().catch(() => []);
    setEndedElsewhere(foundEndedId);
    setEndOpen(false);
    // The bell belonged to the session that just ended: left standing, the
    // next session's first render would offer to finish a fresh clock.
    setExpired(false);
    // The picks belonged to it too, and the outcomes just taken may have
    // closed some of those tasks: kept, a task now filtered out of the
    // picker would still be in the next start's `taskIds`, with no row left
    // to unpick it from.
    setPicked([]);
    setLoad({
      status: "setup",
      tasks: tasks.filter((task) => OPEN_STATUSES.includes(task.status)),
    });
    // The session has settled; the effect above has already reported the
    // open session as null.
    onEnd?.();
  };

  /**
   * What a refused switch or extend comes to. A 409 on either means the
   * session was not open to change, which is usually not a race to retry: it
   * ended in another tab, or the daily rollover closed it as abandoned while
   * this screen sat open. `/active` says which. Gone (or replaced by another
   * session) is the end handler's "ended elsewhere" landing; still this
   * session is a genuine lost race, so the probe's copy of it becomes the
   * screen's and the retry line stands. Everything else, a failed probe
   * included, is the retry line alone.
   */
  const resolveMutationFailure = async (
    current: ActiveSessionDto,
    error: unknown,
    fallback: string,
  ) => {
    if (error instanceof ApiRequestError && error.status === 409) {
      const probe = await getActiveSession().then(
        (open) => ({ open }),
        () => null,
      );
      if (probe !== null) {
        if (probe.open === null || probe.open.id !== current.id) {
          focusPickerNext.current = true;
          await settleOnPicker(current.id);
          return;
        }
        setLoad({ status: "active", session: probe.open });
      }
    }

    setMutationError(mutationErrorCopy(error, fallback));
  };

  const handleSwitch = (
    current: ActiveSessionDto,
    taskId: string,
    activeTaskId: string | null,
  ) => {
    // The server treats a switch to the open task as a no-op, so the tap never
    // leaves the client.
    if (pending !== null || taskId === activeTaskId) {
      return;
    }

    setMutationError(null);
    setPending("switch");
    // The highlight moves now; `switchingTo` overrides the DTO's own answer
    // until the response replaces it. Clearing it is the rollback — the
    // session state it covers is untouched until the switch lands.
    setSwitchingTo(taskId);

    void switchTask(current.id, { taskId })
      .then((updated) => {
        setLoad({ status: "active", session: updated });
      })
      // Returned, so the guard below is not released until the probe a 409
      // sets off has answered.
      .catch((error: unknown) =>
        resolveMutationFailure(current, error, SWITCH_FAILED),
      )
      .finally(() => {
        setSwitchingTo(null);
        setPending(null);
      });
  };

  const handleExtend = (current: ActiveSessionDto, added: number) => {
    // The route takes the new total, not the increment, so a retry cannot
    // stack a second extension; once expired, that total is counted from now.
    const plannedMin = extendedTotalNow(current, added);
    // The cap check is a backstop: the button disables itself on the same
    // arithmetic, but off a `now` that ticks once a second — a press can land
    // in the sliver where the overrun has just carried the total past 600.
    if (pending !== null || plannedMin > PLANNED_MIN_MAX) {
      return;
    }

    setMutationError(null);
    setPending("extend");

    void extendSession(current.id, { plannedMin })
      .then((updated) => {
        setLoad({ status: "active", session: updated });
      })
      .catch((error: unknown) =>
        resolveMutationFailure(current, error, EXTEND_FAILED),
      )
      .finally(() => {
        setPending(null);
      });
  };

  /**
   * Answers the dialog with whether the end request was actually started, so a
   * submit this guard turns away is not mistaken there for one in flight.
   */
  const handleEnd = (
    current: ActiveSessionDto,
    input: EndSessionInput,
  ): boolean => {
    if (pending !== null) {
      return false;
    }

    setMutationError(null);
    setEndError(null);
    setPending("end");

    void (async () => {
      try {
        let alreadyEnded = false;
        try {
          await endSession(current.id, input);
        } catch (error) {
          if (!(error instanceof ApiRequestError) || error.status !== 409) {
            throw error;
          }
          // The session was finished somewhere else (another tab, a screen
          // left behind). There is nothing left to record, so this lands on
          // the picker exactly as a successful end does — with a line saying
          // what happened, rather than an error the user cannot act on.
          alreadyEnded = true;
        }

        await settleOnPicker(alreadyEnded ? current.id : null);
      } catch (error: unknown) {
        // Inside the dialog, which stays open with every answer intact: the
        // next submit is the retry.
        setEndError(mutationErrorCopy(error, END_FAILED));
      } finally {
        setPending(null);
      }
    })();

    return true;
  };

  /**
   * Which task the clock is on: the pending tap first, then the server's open
   * segment, and the session's first task as the last resort — `openSegment`
   * is reachable as `null` in the window around an end request, and a session
   * with no highlight at all would be worse than naming its first task.
   */
  const activeTaskId =
    openSession === null
      ? null
      : (switchingTo ??
        openSession.openSegment?.taskId ??
        openSession.tasks[0]?.taskId ??
        null);

  // Switching only means something with a second task to switch to: the
  // nudge, the number keys and the numbers on the rows all hang off this.
  const multiTask = openSession !== null && openSession.tasks.length >= 2;

  // The number-key switch as the latest render would do it. The listener
  // below is added once per running session, so it reaches the current
  // `handleSwitch` (and through it the in-flight guard) by this ref rather
  // than by closing over one render's copy.
  const switchByPosition = useRef<(position: number) => void>(() => undefined);
  useEffect(() => {
    switchByPosition.current = (position) => {
      const target = openSession?.tasks[position - 1];
      if (openSession === null || target === undefined || endOpen) {
        return;
      }
      // The same call a tap on that row makes; the active task's own number
      // is the no-op it is there.
      handleSwitch(openSession, target.taskId, activeTaskId);
    };
  });

  useEffect(() => {
    if (!multiTask) {
      return;
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.repeat ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.shiftKey ||
        !/^[1-9]$/.test(event.key)
      ) {
        return;
      }
      if (
        event.target instanceof Element &&
        event.target.closest(TYPING_TARGETS) !== null
      ) {
        return;
      }

      switchByPosition.current(Number(event.key));
    };

    // On the document, as the end dialog's Escape is: the shortcut is the
    // screen's, wherever focus happens to be. Gone with the running session.
    document.addEventListener("keydown", onKeyDown);

    return () => {
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [multiTask]);

  /**
   * Whether the server will fall back to splitting this session's time evenly,
   * which is what it does when a multi-task session recorded no switch at all.
   * The DTO carries only the open segment, so "no switch yet" is that segment
   * still being the one the session opened with: same `startedAt`.
   */
  const evenSplit =
    openSession !== null &&
    openSession.tasks.length >= 2 &&
    openSession.openSegment !== null &&
    Date.parse(openSession.openSegment.startedAt) ===
      Date.parse(openSession.startedAt);

  const firstPickedTitle =
    load.status === "setup"
      ? load.tasks.find((task) => task.id === picked[0])?.title
      : undefined;
  const atPickLimit = picked.length >= SESSION_TASKS_MAX;

  return (
    <div className="mx-auto max-w-3xl">
      <h2 className="text-lg font-semibold text-slate-900">Focus</h2>
      <p className="mt-1 text-sm text-slate-600">
        One clock, the tasks you picked, and where you left off.
      </p>

      {load.status === "loading" ? (
        <div role="status" className="mt-6 flex items-center gap-3">
          <span
            aria-hidden="true"
            // `motion-reduce:animate-none` leaves the ring itself visible, so
            // the indicator still reads as "busy" without the rotation.
            className="size-5 animate-spin rounded-full border-2 border-slate-300 border-t-slate-700 motion-reduce:animate-none"
          />
          <span className="sr-only">Loading your session…</span>
        </div>
      ) : null}

      {load.status === "failed" ? (
        <p role="alert" className={`mt-6 ${ALERT_CLASSES}`}>
          {LOAD_FAILED}
        </p>
      ) : null}

      {/* Why the session the user was running is not here any more. Announced
          on insertion, since the swap back to the picker leaves focus with
          nothing of the running session to read.

          Held until the auto-closed read has answered, and dropped when that
          read names this same session: "closed automatically" is then the
          accurate account, and saying both — or this one first — would be
          announcing a guess. A read that reports nothing, or fails, leaves
          this line standing. */}
      {onPicker &&
      endedElsewhere !== null &&
      autoClosed.status === "settled" &&
      autoClosed.session?.id !== endedElsewhere ? (
        <p role="alert" className={`mt-6 ${NOTICE_CLASSES}`}>
          {ENDED_ELSEWHERE}
        </p>
      ) : null}

      {/* The auto-closed notice. The status region is on the page with the
          picker, empty, so it exists before the read lands and the text is
          announced politely when it does; named, because the picker holds a
          status region of its own. Dismiss sits outside it so the
          announcement is the notice and not a button's name. */}
      {onPicker ? (
        <div
          className={
            autoClosedNotice !== null ? `mt-6 ${NOTICE_CLASSES}` : undefined
          }
        >
          <div role="status" aria-label={AUTO_CLOSED_LABEL}>
            {autoClosedNotice !== null ? (
              <>
                <p>{AUTO_CLOSED}</p>
                <ul className="mt-2 list-disc pl-5">
                  {autoClosedNotice.tasks.map((task) => (
                    <li key={task.taskId}>{task.title}</li>
                  ))}
                </ul>
                <p className="mt-2 text-xs text-slate-600">
                  Recorded as ending {formatEndedAt(autoClosedNotice.endedAt)}.
                </p>
              </>
            ) : null}
          </div>
          {autoClosedNotice !== null ? (
            <button
              type="button"
              onClick={() => {
                acknowledgeAutoClosed(autoClosedNotice.id);
                setAutoClosed({ status: "settled", session: null });
                // The line this notice stood in for was about the same
                // session: dismissing the one must not bring up the other.
                if (endedElsewhere === autoClosedNotice.id) {
                  setEndedElsewhere(null);
                }
                // The button is about to unmount: focus goes to the picker
                // rather than falling to `body`.
                pickerRef.current?.focus();
              }}
              className={`mt-3 ${ACTION_BUTTON_CLASSES}`}
            >
              Dismiss
            </button>
          ) : null}
        </div>
      ) : null}

      {load.status === "setup" ? (
        <form onSubmit={handleStart} className="mt-6">
          {/* Focusable from script only: where focus lands when a session
              found dead takes the control the user pressed away with it. */}
          <section
            ref={pickerRef}
            tabIndex={-1}
            aria-labelledby={`${fieldId}-tasks`}
            className="rounded-md border border-slate-200 bg-white p-4"
          >
            <h3
              id={`${fieldId}-tasks`}
              className="text-sm font-semibold text-slate-900"
            >
              Tasks for this session
            </h3>
            <p className="mt-1 text-xs text-slate-600">
              Pick them in the order you want to work through them — the first
              one is where the clock starts.
            </p>

            {load.tasks.length === 0 ? (
              <p className="mt-3 text-sm text-slate-500">{NOTHING_OPEN}</p>
            ) : (
              <ul className="mt-3 divide-y divide-slate-100 rounded-md border border-slate-200">
                {load.tasks.map((task) => {
                  const order = picked.indexOf(task.id) + 1;
                  const isPicked = order > 0;
                  return (
                    <li key={task.id}>
                      <button
                        type="button"
                        onClick={() => {
                          togglePick(task.id);
                        }}
                        // Nothing more to pick at the server's ceiling: the
                        // picked rows stay live, so unpicking one is how you
                        // make room.
                        disabled={starting || (atPickLimit && !isPicked)}
                        aria-pressed={isPicked}
                        aria-label={pickLabel(task, order, picked.length)}
                        className={PICK_ROW_CLASSES}
                      >
                        {/* The badge is the pick order for the eye; the words
                            of it are in the label above, which is also what
                            keeps the row's facts from running together into
                            one unreadable name. */}
                        <span
                          aria-hidden="true"
                          className={
                            isPicked
                              ? "mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full bg-slate-900 text-xs font-semibold text-white"
                              : "mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full border border-slate-300 text-xs text-slate-600"
                          }
                        >
                          {isPicked ? order : "+"}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm text-slate-900">
                            {task.title}
                          </span>
                          <span className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-600">
                            {task.project !== null ? (
                              <span>{task.project}</span>
                            ) : null}
                            {task.estimateMin !== null ? (
                              <span>{task.estimateMin} min</span>
                            ) : null}
                            {task.status === "IN_PROGRESS" ? (
                              <span>In progress</span>
                            ) : null}
                          </span>
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}

            {/* Rendered unconditionally so the live region exists before it
                has anything to announce. */}
            <p role="status" className="mt-3 text-xs text-slate-600">
              {picked.length === 0 || firstPickedTitle === undefined
                ? "No tasks picked yet."
                : `${String(picked.length)} picked — starting with “${firstPickedTitle}”.`}
              {/* Why the remaining rows went dead, in the line that is
                  already announcing the count. */}
              {atPickLimit ? ` ${PICK_LIMIT}` : null}
            </p>
          </section>

          <section
            aria-labelledby={`${fieldId}-length`}
            className="mt-4 rounded-md border border-slate-200 bg-white p-4"
          >
            <h3
              id={`${fieldId}-length`}
              className="text-sm font-semibold text-slate-900"
            >
              Session length
            </h3>

            <div className="mt-2 flex flex-wrap gap-2">
              {DURATION_PRESETS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => {
                    setMinutes(String(preset));
                    setMinutesError(null);
                  }}
                  disabled={starting}
                  // The presets fill the field below rather than holding a
                  // value of their own, so there is one planned length on this
                  // form and `aria-pressed` reads off it.
                  aria-pressed={minutes === String(preset)}
                  className={
                    minutes === String(preset)
                      ? PRESET_CHOSEN_CLASSES
                      : PRESET_OTHER_CLASSES
                  }
                >
                  {preset} min
                </button>
              ))}
            </div>

            <label
              htmlFor={`${fieldId}-minutes`}
              className="mt-3 block text-xs font-medium text-slate-700"
            >
              Minutes
            </label>
            <input
              id={`${fieldId}-minutes`}
              type="number"
              min={PLANNED_MIN_MIN}
              max={PLANNED_MIN_MAX}
              step={1}
              value={minutes}
              onChange={(event) => {
                setMinutes(event.target.value);
                // The message described the value being replaced.
                setMinutesError(null);
              }}
              disabled={starting}
              aria-invalid={minutesError !== null}
              aria-describedby={
                minutesError !== null
                  ? `${fieldId}-minutes-error`
                  : `${fieldId}-minutes-hint`
              }
              className="mt-0.5 w-32 rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 disabled:cursor-not-allowed disabled:opacity-60 aria-[invalid=true]:border-amber-600"
            />
            <p
              id={`${fieldId}-minutes-hint`}
              className="mt-1 text-xs text-slate-500"
            >
              A preset fills this in; any length up to {String(PLANNED_MIN_MAX)}{" "}
              minutes works.
            </p>
            {minutesError !== null ? (
              <p
                id={`${fieldId}-minutes-error`}
                role="alert"
                className="mt-1 text-xs text-amber-800"
              >
                {minutesError}
              </p>
            ) : null}
          </section>

          <button
            type="submit"
            disabled={starting}
            className="mt-4 rounded-md bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-slate-900"
          >
            {starting ? "Starting…" : "Start session"}
          </button>
        </form>
      ) : null}

      {openSession !== null ? (
        <>
          {/* Named and focusable so a start can land focus here, the same way
              the shell's `main` takes it on a view change; the outline is
              left to the browser, which keeps that landing point visible. */}
          <section
            ref={sessionRef}
            tabIndex={-1}
            aria-label="Running session"
            className="mt-6 rounded-md border border-slate-200 bg-white p-4"
          >
            {/* The clock is the session's, counted from the server's
                `startedAt`: switching tasks moves the segment, not the
                countdown, and an extend only raises `plannedMin`. */}
            <Timer
              startedAt={openSession.startedAt}
              plannedMin={openSession.plannedMin}
              onExpiredChange={setExpired}
            />
            <p className="mt-2 text-xs text-slate-600">
              Planned: {openSession.plannedMin} minutes.
            </p>

            {/* "Still on this?" once the clock has sat on one task for a
                while. Mounted for the whole multi-task session so its live
                region exists before it speaks; out of the way while the end
                dialog is up or a switch is already being answered. */}
            {multiTask && openSession.openSegment !== null ? (
              <SwitchNudge
                segment={openSession.openSegment}
                activeTitle={
                  openSession.tasks.find((task) => task.taskId === activeTaskId)
                    ?.title ?? ""
                }
                others={openSession.tasks.filter(
                  (task) => task.taskId !== activeTaskId,
                )}
                suppressed={endOpen || pending === "switch"}
                onSwitch={(taskId) => {
                  handleSwitch(openSession, taskId, activeTaskId);
                }}
                focusFallback={sessionRef}
              />
            ) : null}

            {/* The bell's call to action, and only ever a button: nothing on
                this screen opens the finish dialog on its own, so a session
                left running past its time is still the user's to extend. */}
            {expired ? (
              <button
                type="button"
                onClick={() => {
                  setEndOpen(true);
                }}
                disabled={pending !== null}
                className="mt-3 rounded-md bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-slate-900"
              >
                Finish session
              </button>
            ) : null}

            <div className="mt-3 flex flex-wrap items-center gap-2">
              {EXTEND_STEPS.map((step) => (
                <button
                  key={step}
                  type="button"
                  onClick={() => {
                    handleExtend(openSession, step);
                  }}
                  // Never disabled merely for a finished countdown —
                  // extending is exactly what "time's up" offers — only for
                  // a total the server would refuse, computed with the same
                  // from-now arithmetic a press would send, or while any
                  // session mutation is in flight: that total reads the
                  // session, so it is stale until an unanswered switch or
                  // extend has landed.
                  disabled={
                    pending !== null ||
                    extendedTotal(openSession, step, now) > PLANNED_MIN_MAX
                  }
                  className={ACTION_BUTTON_CLASSES}
                >
                  Add {step} min
                </button>
              ))}

              {/* Finishing early, alongside the extends: the same dialog the
                  bell's button opens. Dead only while another session
                  mutation is unanswered, as those buttons are. */}
              <button
                type="button"
                onClick={() => {
                  setEndOpen(true);
                }}
                disabled={pending !== null}
                className={ACTION_BUTTON_CLASSES}
              >
                End session
              </button>
            </div>

            {/* The smallest step refused means every step is: say why the
                buttons went dead rather than leave them mute. */}
            {extendedTotal(openSession, EXTEND_STEPS[0], now) >
            PLANNED_MIN_MAX ? (
              <p className="mt-2 text-xs text-slate-600">{EXTEND_CAPPED}</p>
            ) : null}
          </section>

          <section
            aria-labelledby={`${fieldId}-session-tasks`}
            className="mt-6"
          >
            <h3
              id={`${fieldId}-session-tasks`}
              className="text-sm font-semibold text-slate-900"
            >
              Tasks in this session
            </h3>
            <p className="mt-1 text-xs text-slate-600">
              Pick another one to move the clock onto it
              {multiTask
                ? `, or press its number key (1–${String(Math.min(openSession.tasks.length, SHORTCUT_ROWS_MAX))})`
                : null}
              .
            </p>

            <ul className="mt-2 divide-y divide-slate-100 rounded-md border border-slate-200 bg-white">
              {openSession.tasks.map((task, index) => {
                const isActive = task.taskId === activeTaskId;
                const shortcut =
                  multiTask && index < SHORTCUT_ROWS_MAX ? index + 1 : null;
                return (
                  <li key={task.taskId}>
                    {/* Rows stay enabled while a mutation is in flight: the
                        guard in `handleSwitch` already ignores the tap, where
                        disabling them would drop keyboard focus to `body`
                        mid-request. */}
                    <button
                      type="button"
                      onClick={() => {
                        handleSwitch(openSession, task.taskId, activeTaskId);
                      }}
                      aria-current={isActive ? "true" : undefined}
                      aria-label={sessionRowLabel(task, isActive, shortcut)}
                      className={[
                        SESSION_ROW_CLASSES,
                        isActive ? "bg-slate-50" : "",
                        // Room for the number badge, which is positioned
                        // rather than laid out so the row's content stays as
                        // it was.
                        multiTask ? "relative pl-12" : "",
                      ]
                        .filter(Boolean)
                        .join(" ")}
                    >
                      {/* The row's number key, for the eye; the label above
                          carries it in words. */}
                      {shortcut !== null ? (
                        <span
                          aria-hidden="true"
                          className="absolute left-4 top-3 flex size-5 items-center justify-center rounded border border-slate-300 text-xs font-medium text-slate-600"
                        >
                          {shortcut}
                        </span>
                      ) : null}
                      <span
                        className={
                          isActive
                            ? "block truncate text-sm font-medium text-slate-900"
                            : "block truncate text-sm text-slate-900"
                        }
                      >
                        {task.title}
                      </span>
                      <span className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-600">
                        {/* Said in words, not by the highlight alone. */}
                        {isActive ? (
                          <span className="font-medium text-slate-900">
                            Working on this now
                          </span>
                        ) : null}
                        {task.project !== null ? (
                          <span>{task.project}</span>
                        ) : null}
                        {task.estimateMin !== null ? (
                          <span>{task.estimateMin} min</span>
                        ) : null}
                      </span>
                      {task.lastNote !== null ? (
                        <span className="mt-1 block text-xs text-slate-600">
                          Where you left off: {task.lastNote}
                        </span>
                      ) : null}
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>

          {/* Mounted for as long as the session is, so cancelling hides it
              without throwing away what was typed into it. Keyed by the
              session, so the next one cannot inherit those answers. */}
          <SessionEndDialog
            key={openSession.id}
            open={endOpen}
            tasks={openSession.tasks}
            evenSplit={evenSplit}
            submitting={pending === "end"}
            error={endError}
            onCancel={() => {
              setEndOpen(false);
              // The message described an attempt the user has walked away
              // from; the answers it was about are the dialog's to keep.
              setEndError(null);
            }}
            onSubmit={(input) => handleEnd(openSession, input)}
          />
        </>
      ) : null}

      {/* One slot for both screens: a start, a switch and an extend each clear
          it, so it only ever carries the latest failure. */}
      {mutationError !== null ? (
        <p role="alert" className={`mt-4 ${ALERT_CLASSES}`}>
          {mutationError}
        </p>
      ) : null}
    </div>
  );
}
