import type {
  EndSessionInput,
  SessionTaskDto,
  TaskOutcome,
} from "@mise/shared";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";

import { ALERT_CLASSES, NOTICE_CLASSES } from "./messageClasses";

interface SessionEndDialogProps {
  /**
   * Whether the dialog is showing. Closed renders nothing, but the component
   * stays mounted: the outcomes and notes typed into it are this component's
   * state, and cancelling is not meant to throw them away.
   */
  open: boolean;
  /** The session's tasks — exactly the rows the submitted payload covers. */
  tasks: SessionTaskDto[];
  /** Whether the server will fall back to splitting the time evenly. */
  evenSplit: boolean;
  /** Whether the parent's end request is unanswered. */
  submitting: boolean;
  /** The last end failure, in the words the user should read, or `null`. */
  error: string | null;
  onCancel: () => void;
  /**
   * Hands the payload up, and answers whether the parent actually started a
   * request for it: `false` means nothing was sent, which is what lets the
   * re-entry guard below tell a second tap apart from a submit the parent was
   * not in a position to take.
   */
  onSubmit: (input: EndSessionInput) => boolean;
}

const HEADING = "How did this session go?";
const INTRO =
  "Mark each task and leave a note if you want one — the note is what the next session shows as where you left off.";
const NOTE_LABEL = "Where did you leave off? (optional)";
const EVEN_SPLIT_NOTICE =
  "No task switches were recorded, so this session's time is split evenly across its tasks.";
const INCOMPLETE_HINT = "Pick an outcome for every task to finish.";
const SUBMIT = "Save and end session";
const SUBMITTING = "Ending session…";
const CANCEL = "Cancel";

/**
 * The server's own ceiling on a note, mirrored from `SESSION_NOTE_MAX_LENGTH`
 * in `apps/api/src/routes/sessions.schema.ts`, so the field stops where the
 * route would start refusing. The same schema trims and then requires a
 * non-empty note, which is why a blank one is left out of the payload below
 * rather than sent as `""`.
 */
const NOTE_MAX_LENGTH = 2000;
/** The counter stays quiet until the cap is close enough to be worth saying. */
const NOTE_COUNTER_FROM = 200;

/** The three outcomes, in the order they read as a scale. */
const OUTCOME_CHOICES: readonly { value: TaskOutcome; label: string }[] = [
  { value: "DONE", label: "Done" },
  { value: "PARTIAL", label: "Partial" },
  { value: "NOT_STARTED", label: "Not started" },
];

const SUBMIT_BUTTON_CLASSES =
  "rounded-md bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-slate-900";
const CANCEL_BUTTON_CLASSES =
  "rounded-md border border-slate-400 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-white";
const TEXTAREA_CLASSES =
  "mt-0.5 block w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 disabled:cursor-not-allowed disabled:opacity-60";

/**
 * Hand-rolled modal, so the focus trap is hand-rolled with it: `<dialog>` and
 * `showModal()` would bring both the trap and the focus restore for free, but
 * jsdom implements neither, which would leave this screen's finish flow
 * untestable.
 */
const FOCUSABLE_SELECTOR =
  'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])';

/**
 * The finish step: every task in the session gets an outcome and an optional
 * note, and the whole lot goes up as one payload. Presentational — the request,
 * its failure copy and what happens afterwards are all the parent's.
 */
export function SessionEndDialog({
  open,
  tasks,
  evenSplit,
  submitting,
  error,
  onCancel,
  onSubmit,
}: SessionEndDialogProps) {
  // Nothing preselected: an outcome is an answer, and a default would put
  // words in the user's mouth for every task they did not look at.
  const [outcomes, setOutcomes] = useState<Record<string, TaskOutcome>>({});
  const [notes, setNotes] = useState<Record<string, string>>({});
  const fieldId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  // Whether this component has already handed a payload up for a request the
  // parent took: the parent's `submitting` only arrives on the next render, so
  // a second submit in the same tick would otherwise send a second request.
  // Only a submit the parent accepted sets it, so a submit it could not take
  // cannot latch it shut on a `submitting` that never arrives.
  const sent = useRef(false);

  useEffect(() => {
    if (!submitting) {
      sent.current = false;
    }
  }, [submitting]);

  useEffect(() => {
    if (!open) {
      return;
    }

    const opener =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    // The container, not the first radio: the heading and the intro are what
    // the dialog has to say before anything is answered.
    dialogRef.current?.focus();

    return () => {
      // Only where it can land: ending the session unmounts the button that
      // opened this, and focusing a detached node just drops focus to `body`.
      if (opener?.isConnected === true) {
        opener.focus();
      }
    };
  }, [open]);

  const chooseOutcome = (taskId: string, outcome: TaskOutcome) => {
    setOutcomes((current) => ({ ...current, [taskId]: outcome }));
  };

  const writeNote = (taskId: string, note: string) => {
    setNotes((current) => ({ ...current, [taskId]: note }));
  };

  // Escape and the focus trap listen on the document rather than on the
  // dialog: a modal's Escape is the whole document's for as long as it is
  // open, and a keyboard handler on the `role="dialog"` element would be a
  // listener on a non-interactive element, which is the exact shape
  // `jsx-a11y/no-noninteractive-element-interactions` exists to stop.
  useEffect(() => {
    if (!open) {
      return;
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        // Ignored mid-request, exactly as Cancel is disabled then: closing on
        // top of an unanswered end would hide the failure it is about to
        // report, and there is no cancelling a request already sent.
        if (!submitting) {
          onCancel();
        }
        return;
      }
      if (event.key !== "Tab") {
        return;
      }

      const dialog = dialogRef.current;
      if (dialog === null) {
        return;
      }
      const focusable = Array.from(
        dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
      );
      const first = focusable[0];
      const last = focusable.at(-1);
      if (first === undefined || last === undefined) {
        // Every control is disabled mid-request, so there is nothing to wrap
        // between: Tab holds on the container rather than walking out of the
        // modal into the screen behind it.
        event.preventDefault();
        dialog.focus();
        return;
      }

      // Tab off the end wraps to the top; Shift+Tab off the top wraps to the
      // bottom, counting the container itself as the top since that is where
      // focus starts. Anything already outside the dialog is pulled back in.
      const active = document.activeElement;
      const inside = active !== null && dialog.contains(active);
      if (
        event.shiftKey &&
        (!inside || active === first || active === dialog)
      ) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (!inside || active === last)) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, submitting, onCancel]);

  const answered = tasks.every((task) => outcomes[task.taskId] !== undefined);

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting || sent.current || !answered) {
      return;
    }

    const payload: EndSessionInput["tasks"] = [];
    for (const task of tasks) {
      const outcome = outcomes[task.taskId];
      if (outcome === undefined) {
        // `answered` already ruled this out; this is what makes that readable
        // to the type checker rather than asserted past it.
        return;
      }
      const note = (notes[task.taskId] ?? "").trim();
      payload.push(
        note === ""
          ? { taskId: task.taskId, outcome }
          : { taskId: task.taskId, outcome, note },
      );
    }

    sent.current = onSubmit({ tasks: payload });
  };

  if (!open) {
    return null;
  }

  return (
    <div className="fixed inset-0 z-10 overflow-y-auto bg-slate-900/50 p-4">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${fieldId}-heading`}
        aria-describedby={`${fieldId}-intro`}
        tabIndex={-1}
        className="mx-auto my-6 w-full max-w-xl rounded-md border border-slate-200 bg-white p-4 shadow-lg"
      >
        <h2
          id={`${fieldId}-heading`}
          className="text-base font-semibold text-slate-900"
        >
          {HEADING}
        </h2>
        <p id={`${fieldId}-intro`} className="mt-1 text-sm text-slate-600">
          {INTRO}
        </p>

        <form onSubmit={handleSubmit}>
          <ul className="mt-4 divide-y divide-slate-100 rounded-md border border-slate-200">
            {tasks.map((task) => {
              const note = notes[task.taskId] ?? "";
              const remaining = NOTE_MAX_LENGTH - note.length;
              return (
                <li key={task.taskId} className="p-4">
                  <fieldset>
                    <legend className="text-sm font-medium text-slate-900">
                      {task.title}
                    </legend>

                    <div className="mt-2 flex flex-wrap gap-x-5 gap-y-2">
                      {OUTCOME_CHOICES.map((choice) => (
                        <label
                          key={choice.value}
                          className="flex items-center gap-2 text-sm text-slate-700"
                        >
                          <input
                            type="radio"
                            name={`${fieldId}-outcome-${task.taskId}`}
                            value={choice.value}
                            checked={outcomes[task.taskId] === choice.value}
                            onChange={() => {
                              chooseOutcome(task.taskId, choice.value);
                            }}
                            disabled={submitting}
                            className="size-4 accent-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 disabled:cursor-not-allowed"
                          />
                          {choice.label}
                        </label>
                      ))}
                    </div>

                    <label
                      htmlFor={`${fieldId}-note-${task.taskId}`}
                      className="mt-3 block text-xs font-medium text-slate-700"
                    >
                      {NOTE_LABEL}
                    </label>
                    <textarea
                      id={`${fieldId}-note-${task.taskId}`}
                      rows={2}
                      maxLength={NOTE_MAX_LENGTH}
                      value={note}
                      onChange={(event) => {
                        writeNote(task.taskId, event.target.value);
                      }}
                      disabled={submitting}
                      aria-describedby={`${fieldId}-left-${task.taskId}`}
                      className={TEXTAREA_CLASSES}
                    />
                    {/* Mounted whether or not it has anything to say, so the
                        field's description does not come and go with it. */}
                    <p
                      id={`${fieldId}-left-${task.taskId}`}
                      className="mt-1 text-xs text-slate-500"
                    >
                      {remaining <= NOTE_COUNTER_FROM
                        ? `${String(remaining)} characters left.`
                        : ""}
                    </p>
                  </fieldset>
                </li>
              );
            })}
          </ul>

          {evenSplit ? (
            <p className={`mt-4 ${NOTICE_CLASSES}`}>{EVEN_SPLIT_NOTICE}</p>
          ) : null}

          {error !== null ? (
            <p role="alert" className={`mt-4 ${ALERT_CLASSES}`}>
              {error}
            </p>
          ) : null}

          <div className="mt-4 flex flex-wrap items-center gap-2">
            <button
              type="submit"
              disabled={submitting || !answered}
              // Says why it is dead rather than leaving the user to guess.
              aria-describedby={answered ? undefined : `${fieldId}-incomplete`}
              className={SUBMIT_BUTTON_CLASSES}
            >
              {submitting ? SUBMITTING : SUBMIT}
            </button>
            <button
              type="button"
              onClick={onCancel}
              disabled={submitting}
              className={CANCEL_BUTTON_CLASSES}
            >
              {CANCEL}
            </button>
          </div>
          {!answered ? (
            <p
              id={`${fieldId}-incomplete`}
              className="mt-2 text-xs text-slate-600"
            >
              {INCOMPLETE_HINT}
            </p>
          ) : null}
        </form>
      </div>
    </div>
  );
}
