import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";

import { getSettings } from "../api/settings";
import { isReviewEvening } from "./reviewNudgeClock";
import {
  isDayDismissed,
  isDayReviewed,
  markDayDismissed,
} from "./reviewNudgeStorage";
import { todayKey } from "./summaryFormat";

interface ReviewNudgeProps {
  /** The Summary screen is what is showing: there is nothing to prompt for. */
  onSummary: boolean;
  /** The shell's own navigation, so this is a nav click like any other. */
  onOpenSummary: () => void;
  /**
   * Where focus goes when the prompt goes away from under it, so it never
   * falls to `body`.
   */
  focusFallback: RefObject<HTMLElement | null>;
}

/**
 * How often the clock is read again while the app sits open. Coarse on
 * purpose: the prompt is due "from 18:00", not on the second.
 */
const RECHECK_MS = 60_000;

const BUTTON_CLASSES =
  "rounded-md border border-slate-400 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900";

interface NudgeActionsProps {
  labelledBy: string;
  onOpenSummary: () => void;
  onDismiss: () => void;
  focusFallback: RefObject<HTMLElement | null>;
}

/**
 * The prompt's buttons, a component of their own for the reason
 * `SwitchNudge`'s are: their unmount is then an event, and a layout effect's
 * cleanup is the last moment "was focus in here?" has an answer. That covers
 * the prompt leaving on its own — midnight passing with a button focused.
 */
function NudgeActions({
  labelledBy,
  onOpenSummary,
  onDismiss,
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
      className="flex flex-wrap gap-2"
    >
      <button type="button" onClick={onOpenSummary} className={BUTTON_CLASSES}>
        Open Summary
      </button>
      <button type="button" onClick={onDismiss} className={BUTTON_CLASSES}>
        Not now
      </button>
    </div>
  );
}

/**
 * The evening prompt to look at the day's Summary: from 18:00 in the stored
 * timezone, until today's Summary has been opened or the prompt dismissed.
 * A reminder, never a gate — it takes no focus and disables nothing.
 */
export function ReviewNudge({
  onSummary,
  onOpenSummary,
  focusFallback,
}: ReviewNudgeProps) {
  // The stored zone, which is the one the server cuts its days by. `null`
  // both before the read answers and when it failed: either way there is no
  // hour to measure, so nothing is shown and nothing is said.
  const [zone, setZone] = useState<string | null>(null);
  // Where "now" is. Whether the prompt is due is derived from it at render
  // time, never counted towards.
  const [now, setNow] = useState(() => Date.now());
  // "Not now", held here as well as in storage: where storage throws, this is
  // what still hides the prompt for the rest of the mount.
  const [dismissedDay, setDismissedDay] = useState<string | null>(null);
  const questionId = useId();

  useEffect(() => {
    let active = true;

    void getSettings()
      .then((settings) => {
        if (active) {
          setZone(settings.timezone);
        }
      })
      .catch(() => undefined);

    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    const recheck = () => {
      setNow(Date.now());
    };
    // A background tab's interval is throttled or paused outright, so the
    // clock is read again the moment the tab is looked at.
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        recheck();
      }
    };

    const tick = window.setInterval(recheck, RECHECK_MS);
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      window.clearInterval(tick);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);

  const today = zone === null ? null : todayKey(new Date(now), zone);
  // Storage is read each render rather than mirrored into state: the Summary
  // screen writes the "reviewed" mark while this is hidden behind
  // `onSummary`, and leaving that screen re-renders this with the mark there.
  const showing =
    zone !== null &&
    today !== null &&
    !onSummary &&
    isReviewEvening(new Date(now), zone) &&
    dismissedDay !== today &&
    !isDayDismissed(today) &&
    !isDayReviewed(today);

  const handleDismiss = () => {
    if (zone === null) {
      return;
    }
    // The day as of the click, not the last tick: a dismissal seconds after
    // midnight belongs to the new day.
    const at = Date.now();
    const day = todayKey(new Date(at), zone);
    markDayDismissed(day);
    setDismissedDay(day);
    setNow(at);
    // Said outright as well as left to the buttons' cleanup: a mouse click
    // does not focus a button in every browser, and the landing point should
    // not depend on which one this is.
    focusFallback.current?.focus();
  };

  return (
    <div
      className={
        showing
          ? "flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-slate-200 bg-white px-6 py-3"
          : undefined
      }
    >
      {/* Mounted whether or not it has anything to say: a live region that
          arrives with its text is announced unreliably. Named, because the
          shell has another status region right above it. Only the question
          is in it — the buttons are not something to read out. */}
      <p
        id={questionId}
        role="status"
        aria-label="Review reminder"
        className={showing ? "text-sm font-medium text-slate-900" : undefined}
      >
        {showing ? "Ready to review your day?" : ""}
      </p>
      {showing ? (
        <NudgeActions
          labelledBy={questionId}
          onOpenSummary={onOpenSummary}
          onDismiss={handleDismiss}
          focusFallback={focusFallback}
        />
      ) : null}
    </div>
  );
}
