import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Timer } from "./Timer";
import { remainingMs } from "./timerClock";

/** Fixed "now" for every test here; `startedAt` fixtures are offsets from it. */
const NOW = Date.parse("2026-11-22T09:30:00.000Z");
const MINUTE = 60_000;

/** An ISO `startedAt` `minutes` before `NOW`, as the server would send it. */
const startedMinutesAgo = (minutes: number) =>
  new Date(NOW - minutes * MINUTE).toISOString();

/**
 * The digits paragraph, found through its own sr-only label rather than by the
 * numbers it holds — the numbers are what the tests are asserting about, so
 * they can't also be the handle.
 */
const clock = () => {
  const paragraph = screen.getByText("Time remaining").parentElement;
  if (paragraph === null) {
    throw new Error("the time-remaining label has no paragraph around it");
  }

  return paragraph;
};

/** Just the `m:ss` the user reads, with the sr-only label stripped off. */
const digits = () =>
  (clock().textContent ?? "")
    .replace(/\s+/g, " ")
    .replace("Time remaining", "")
    .trim();

/** The bell's live region; empty until the countdown crosses zero. */
const bell = () => screen.getByRole("status");

/** Runs the faked clock forward with React flushing in between. */
const tick = (ms: number) => {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("remainingMs", () => {
  it("counts down from the server's startedAt, not from when it was called", () => {
    const startedAt = "2026-11-22T09:20:00.000Z";

    // The whole point of the helper: the same inputs a minute later answer a
    // minute less, with nothing kept between the two calls.
    expect(remainingMs(startedAt, 25, NOW)).toBe(15 * MINUTE);
    expect(remainingMs(startedAt, 25, NOW + MINUTE)).toBe(14 * MINUTE);
  });

  it("goes negative past the bell, by exactly how far past it is", () => {
    const startedAt = startedMinutesAgo(30);

    expect(remainingMs(startedAt, 25, NOW)).toBe(-5 * MINUTE);
  });

  it("is zero at the bell itself", () => {
    expect(remainingMs(startedMinutesAgo(25), 25, NOW)).toBe(0);
  });

  it("answers a larger remaining for a larger plannedMin (an extend)", () => {
    const startedAt = startedMinutesAgo(30);

    // An extend changes nothing but this argument: the same segment, 10 more
    // minutes on it, is 5 minutes left rather than 5 minutes over.
    expect(remainingMs(startedAt, 25, NOW)).toBe(-5 * MINUTE);
    expect(remainingMs(startedAt, 40, NOW)).toBe(10 * MINUTE);
  });

  it("reports NaN for an unparseable startedAt rather than a plausible number", () => {
    // The caller clamps this; what matters here is that it is not silently 0.
    expect(remainingMs("not a date", 25, NOW)).toBeNaN();
  });
});

describe("Timer first render", () => {
  it("shows the time left for a session started ten minutes ago", () => {
    // The refresh case: nothing has ticked yet, so this value can only come
    // from `startedAt` — a counted-down clock would read the full 25:00.
    render(<Timer startedAt={startedMinutesAgo(10)} plannedMin={25} />);

    expect(digits()).toBe("15:00");
    expect(bell().textContent).toBe("");
  });

  it("reads the full planned length for a session starting now", () => {
    render(<Timer startedAt={new Date(NOW).toISOString()} plannedMin={25} />);

    // Seconds round up, so a segment one millisecond old is not 24:59.
    expect(digits()).toBe("25:00");
  });

  it("uses h:mm:ss once the remaining time passes an hour", () => {
    render(<Timer startedAt={startedMinutesAgo(10)} plannedMin={90} />);

    expect(digits()).toBe("1:20:00");
  });

  it("falls back to 0:00 instead of NaN for an unparseable startedAt", () => {
    render(<Timer startedAt="not a date" plannedMin={25} />);

    expect(digits()).toBe("0:00");
    expect(digits()).not.toMatch(/nan/i);
  });
});

describe("Timer ticking", () => {
  it("counts down a second at a time", () => {
    render(<Timer startedAt={new Date(NOW).toISOString()} plannedMin={25} />);
    expect(digits()).toBe("25:00");

    tick(1000);
    expect(digits()).toBe("24:59");

    tick(1000);
    expect(digits()).toBe("24:58");
  });

  it("resolves a long jump straight to the right value, not one tick of it", () => {
    render(<Timer startedAt={new Date(NOW).toISOString()} plannedMin={25} />);

    // A throttled or sleeping tab: whatever the interval did or didn't fire
    // while it was away, the display is recomputed from the clock.
    tick(20 * MINUTE);

    expect(digits()).toBe("5:00");
  });

  it("reads 0:01 for the final second and 0:00 at the bell", () => {
    render(<Timer startedAt={new Date(NOW).toISOString()} plannedMin={1} />);

    tick(59_000);
    expect(digits()).toBe("0:01");
    expect(bell().textContent).toBe("");

    tick(1000);
    expect(digits()).toBe("0:00");
  });

  it("stops ticking once unmounted", () => {
    const { unmount } = render(
      <Timer startedAt={new Date(NOW).toISOString()} plannedMin={25} />,
    );

    // One interval while it is on screen, none left behind: a leaked interval
    // keeps setting state for the rest of the page's life.
    expect(vi.getTimerCount()).toBe(1);

    unmount();

    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("Timer time's up", () => {
  it("announces the bell in a live region once the countdown crosses zero", () => {
    render(<Timer startedAt={new Date(NOW).toISOString()} plannedMin={1} />);

    // The region has to exist before it has anything to say, or its text is
    // announced unreliably.
    expect(bell()).toBeInTheDocument();
    expect(bell().textContent).toBe("");

    tick(61_000);

    expect(bell()).toHaveTextContent(/time's up/i);
    expect(digits()).toBe("0:00");
  });

  it("clamps at 0:00 rather than counting up past the bell", () => {
    render(<Timer startedAt={startedMinutesAgo(40)} plannedMin={25} />);

    expect(digits()).toBe("0:00");
    expect(bell()).toHaveTextContent(/time's up/i);

    tick(60_000);
    expect(digits()).toBe("0:00");
  });

  it("tells the parent when the countdown crosses zero, and not before", () => {
    const onExpiredChange = vi.fn();
    render(
      <Timer
        startedAt={new Date(NOW).toISOString()}
        plannedMin={1}
        onExpiredChange={onExpiredChange}
      />,
    );

    // Reported on mount too, so the parent starts out agreeing with the clock
    // rather than waiting for a crossing that may already have happened.
    expect(onExpiredChange).toHaveBeenCalledWith(false);
    expect(onExpiredChange).not.toHaveBeenCalledWith(true);

    tick(59_000);
    expect(onExpiredChange).not.toHaveBeenCalledWith(true);

    tick(1000);

    expect(onExpiredChange).toHaveBeenLastCalledWith(true);
  });

  it("keeps the digits out of the live region so they aren't read every second", () => {
    render(<Timer startedAt={new Date(NOW).toISOString()} plannedMin={25} />);

    expect(clock()).not.toHaveAttribute("aria-live");
    expect(clock()).not.toHaveAttribute("role");
    // The label reads with the number on arrival instead.
    expect(clock()).toHaveTextContent(/time remaining/i);
  });
});

describe("Timer extend", () => {
  it("picks up a larger plannedMin on rerender, with no tick needed", () => {
    const startedAt = startedMinutesAgo(10);
    const { rerender } = render(
      <Timer startedAt={startedAt} plannedMin={25} />,
    );
    expect(digits()).toBe("15:00");

    rerender(<Timer startedAt={startedAt} plannedMin={50} />);

    // Derived at render time: the extend shows immediately rather than at the
    // next second.
    expect(digits()).toBe("40:00");
  });

  it("clears the bell when an extend puts time back on a finished segment", () => {
    const startedAt = startedMinutesAgo(25);
    const { rerender } = render(
      <Timer startedAt={startedAt} plannedMin={25} />,
    );
    expect(bell()).toHaveTextContent(/time's up/i);

    rerender(<Timer startedAt={startedAt} plannedMin={35} />);

    expect(digits()).toBe("10:00");
    expect(bell().textContent).toBe("");
  });

  it("reports the crossing back out of the bell to the parent", () => {
    const startedAt = startedMinutesAgo(25);
    const onExpiredChange = vi.fn();
    const { rerender } = render(
      <Timer
        startedAt={startedAt}
        plannedMin={25}
        onExpiredChange={onExpiredChange}
      />,
    );
    expect(onExpiredChange).toHaveBeenLastCalledWith(true);

    rerender(
      <Timer
        startedAt={startedAt}
        plannedMin={35}
        onExpiredChange={onExpiredChange}
      />,
    );

    // No tick is involved: the extend alone has to put the finish button away,
    // or the parent keeps offering it for a session that is running again.
    expect(onExpiredChange).toHaveBeenLastCalledWith(false);
  });

  it("keeps ticking after an extend", () => {
    const startedAt = startedMinutesAgo(10);
    const { rerender } = render(
      <Timer startedAt={startedAt} plannedMin={25} />,
    );

    rerender(<Timer startedAt={startedAt} plannedMin={50} />);
    tick(1000);

    // The interval has no deps, so this is the check that it survived the
    // prop change rather than being torn down with it.
    expect(digits()).toBe("39:59");
  });
});
