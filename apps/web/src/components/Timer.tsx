import { useEffect, useState } from "react";

import { remainingMs } from "./timerClock";

interface TimerProps {
  /** The running segment's server `startedAt`, ISO — the clock's only origin. */
  startedAt: string;
  /** Planned minutes for that segment; an extend simply raises this. */
  plannedMin: number;
  /**
   * Called with the countdown's state on mount and on every change to it: the
   * crossing into "time's up", and the crossing back out when an extend raises
   * `plannedMin`. Nothing here acts on it — the bell below is this component's
   * whole response, and ending stays the parent's.
   */
  onExpiredChange?: (expired: boolean) => void;
}

/** One second, as both the tick period and the display's unit. */
const TICK_MS = 1000;

/**
 * `m:ss`, or `h:mm:ss` once an extended segment runs past the hour. Seconds
 * round up so a segment that just started reads its full planned time rather
 * than a second less, and the final second reads `0:01`.
 */
function formatRemaining(ms: number): string {
  // Clamped at zero: the display stops at 0:00 and the bell state below says
  // the rest. Non-finite only if `startedAt` failed to parse, where 0:00 is a
  // better answer than `NaN:NaN`.
  const seconds = Number.isFinite(ms)
    ? Math.max(0, Math.ceil(ms / TICK_MS))
    : 0;
  const minutes = Math.floor(seconds / 60);
  const pad = (n: number) => String(n).padStart(2, "0");

  if (minutes >= 60) {
    return (
      `${String(Math.floor(minutes / 60))}:${pad(minutes % 60)}` +
      `:${pad(seconds % 60)}`
    );
  }
  return `${String(minutes)}:${pad(seconds % 60)}`;
}

const TIMES_UP = "Time's up — wrap up or extend.";

/**
 * The countdown for the active segment: props down, and nothing else. No
 * fetching, no auto-end, no sound — the parent owns ending and extending, and
 * an extend needs no handling here, since a larger `plannedMin` just makes the
 * derived remaining larger on the next render, bell already rung or not.
 */
export function Timer({ startedAt, plannedMin, onExpiredChange }: TimerProps) {
  // The only state in this component: where "now" is. Everything shown is
  // derived from it and the props at render time.
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const tick = setInterval(() => {
      setNow(Date.now());
    }, TICK_MS);

    return () => {
      clearInterval(tick);
    };
    // No deps: the interval only reads the clock, so it survives prop changes
    // untouched and the next tick picks up the new `plannedMin` on its own.
  }, []);

  const remaining = remainingMs(startedAt, plannedMin, now);
  const expired = remaining <= 0;

  useEffect(() => {
    // Derived, so it is reported from an effect rather than from the tick: an
    // extend changes it without a tick, and the parent wants the crossing
    // either way. Repeats are free — the parent's setter is `useState`'s.
    onExpiredChange?.(expired);
  }, [expired, onExpiredChange]);

  return (
    <div>
      {/* Deliberately not a live region: announcing the digits once a second
          would make the screen unusable with a screen reader. The label reads
          with the number on arrival, and the bell below is what speaks. */}
      <p
        className={
          expired
            ? "text-5xl font-semibold tabular-nums tracking-tight text-amber-800"
            : "text-5xl font-semibold tabular-nums tracking-tight text-slate-900"
        }
      >
        <span className="sr-only">Time remaining</span>{" "}
        {formatRemaining(remaining)}
      </p>

      {/* Mounted whether or not it has anything to say: a live region that
          appears at the same moment as its text is announced unreliably. */}
      <p
        role="status"
        className={expired ? "mt-2 text-sm font-medium text-amber-900" : ""}
      >
        {expired ? TIMES_UP : ""}
      </p>
    </div>
  );
}
