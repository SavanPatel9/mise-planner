import type { SessionSegmentDto } from "@mise/shared";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";

import { switchNudgeDue } from "./switchNudgeClock";

interface NudgeTask {
  taskId: string;
  title: string;
}

interface SwitchNudgeProps {
  /** The open segment: its `startedAt` is the only origin of the wait. */
  segment: SessionSegmentDto;
  /** The task the clock is on, as the prompt names it. */
  activeTitle: string;
  /** Every other task in the session, in list order: one button each. */
  others: NudgeTask[];
  /**
   * Due or not, show nothing: the end dialog is open, or a switch is already
   * in flight.
   */
  suppressed: boolean;
  /** The parent's own switch path; this component never talks to the API. */
  onSwitch: (taskId: string) => void;
  /**
   * Where focus goes if the prompt disappears while one of its buttons has
   * it, so it never falls to `body`.
   */
  focusFallback: RefObject<HTMLElement | null>;
}

const BUTTON_CLASSES =
  "max-w-full truncate rounded-md border border-slate-400 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900";

interface NudgeActionsProps {
  labelledBy: string;
  others: NudgeTask[];
  onStillOn: () => void;
  onSwitch: (taskId: string) => void;
  focusFallback: RefObject<HTMLElement | null>;
}

/**
 * The prompt's buttons, as a component of their own so that their unmount is
 * an event: a layout effect's cleanup runs while the buttons are still in the
 * document, which is the last moment "was focus in here?" has an answer.
 * Afterwards the browser has already dropped it to `body`.
 */
function NudgeActions({
  labelledBy,
  others,
  onStillOn,
  onSwitch,
  focusFallback,
}: NudgeActionsProps) {
  const groupRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const group = groupRef.current;

    return () => {
      if (group?.contains(document.activeElement) === true) {
        // eslint-disable-next-line react-hooks/exhaustive-deps -- read at cleanup on purpose: the fallback is the parent's node, whose ref is not attached yet when this effect runs on a first mount.
        focusFallback.current?.focus();
      }
    };
  }, [focusFallback]);

  return (
    <div
      ref={groupRef}
      role="group"
      aria-labelledby={labelledBy}
      className="mt-2 flex flex-wrap gap-2"
    >
      <button type="button" onClick={onStillOn} className={BUTTON_CLASSES}>
        Yes, still on it
      </button>
      {others.map((task) => (
        <button
          key={task.taskId}
          type="button"
          onClick={() => {
            onSwitch(task.taskId);
          }}
          className={BUTTON_CLASSES}
        >
          Switch to {task.title}
        </button>
      ))}
    </div>
  );
}

/**
 * The "still on this?" prompt: after `SWITCH_NUDGE_AFTER_MS` on one task it
 * asks, and offers the other tasks. Visual only — no sound, no notification —
 * and never in the way: it takes no focus and disables nothing around it.
 */
export function SwitchNudge({
  segment,
  activeTitle,
  others,
  suppressed,
  onSwitch,
  focusFallback,
}: SwitchNudgeProps) {
  // Where "now" is, ticked like the Timer's: whether the prompt is due is
  // derived from it and the segment at render time, never counted.
  const [now, setNow] = useState(() => Date.now());
  // The last "yes, still on it", tagged with the segment it answered for: a
  // switch or a new session brings a different segment id, which this then
  // simply does not match. Not persisted — after a reload a segment already
  // past the wait asks again, which is the honest answer.
  const [acknowledged, setAcknowledged] = useState<{
    segmentId: string;
    at: number;
  } | null>(null);
  const questionId = useId();

  useEffect(() => {
    const tick = setInterval(() => {
      setNow(Date.now());
    }, 1000);

    return () => {
      clearInterval(tick);
    };
  }, []);

  const due = switchNudgeDue(
    segment.startedAt,
    acknowledged?.segmentId === segment.id ? acknowledged.at : null,
    now,
  );
  const showing = due && !suppressed;

  return (
    <div
      className={
        showing
          ? "mt-3 rounded-md border border-slate-300 bg-slate-50 p-3"
          : undefined
      }
    >
      {/* Mounted whether or not it has anything to say, as the Timer's bell
          is: a live region that appears with its text is announced
          unreliably. Only the question is in it — the buttons are not
          something to read out. */}
      <p
        id={questionId}
        role="status"
        className={showing ? "text-sm font-medium text-slate-900" : undefined}
      >
        {showing ? `Still on “${activeTitle}”?` : ""}
      </p>
      {showing ? (
        <NudgeActions
          labelledBy={questionId}
          others={others}
          onStillOn={() => {
            const at = Date.now();
            setAcknowledged({ segmentId: segment.id, at });
            setNow(at);
          }}
          onSwitch={onSwitch}
          focusFallback={focusFallback}
        />
      ) : null}
    </div>
  );
}
