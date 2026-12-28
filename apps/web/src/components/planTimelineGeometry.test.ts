import type { PlanBlockDto } from "@mise/shared";
import { afterEach, describe, expect, it } from "vitest";

import {
  applyTimeInput,
  blockGeometry,
  busyGeometry,
  deriveTimelineWindow,
  END_BEFORE_START_ERROR,
  FALLBACK_END_HOUR,
  FALLBACK_START_HOUR,
  formatTimeRange,
  intervalGeometry,
  resolveEditedTimes,
  toTimeInputValue,
  validateBlockTimes,
  type TimelineSource,
  type TimelineWindow,
} from "./planTimelineGeometry";

const MS_PER_HOUR = 3_600_000;

/** The day every fixture below sits on, as the API renders `DailyPlan.date`. */
const DAY = "2026-12-09";

/**
 * A local-time instant on `DAY`. Built from the parts rather than written as a
 * `Z` string so every expectation here is the clock time the user would read,
 * whatever zone the test machine is in — which is the zone this module works
 * in.
 */
const at = (hour: number, minute = 0): string =>
  new Date(2026, 11, 9, hour, minute).toISOString();

/** Epoch ms for a local hour on `DAY` — what the window is expected to be. */
const ms = (hour: number, minute = 0): number =>
  new Date(2026, 11, 9, hour, minute).getTime();

/** An interval, as both a block's times and a busy stretch are shaped. */
const span = (start: string, end: string) => ({ start, end });

/** What `deriveTimelineWindow` reads, with nothing on the day by default. */
function source(overrides: Partial<TimelineSource> = {}): TimelineSource {
  return { date: DAY, blocks: [], busy: [], ...overrides };
}

/** Only the two times `blockGeometry` is given, as it is typed to take. */
const scheduled = (
  start: string,
  end: string,
): Pick<PlanBlockDto, "scheduledStart" | "scheduledEnd"> => ({
  scheduledStart: start,
  scheduledEnd: end,
});

/**
 * A block as the API returns it. Only its two times matter here — the rest of
 * the DTO is the page's business — but the window derivation takes whole
 * blocks, so they are filled in.
 */
function block(start: string, end: string, id = "b1"): PlanBlockDto {
  return {
    id,
    taskId: `task-${id}`,
    title: "Write spec",
    project: null,
    estimateMin: null,
    priority: 2,
    status: "TODO",
    scheduledStart: start,
    scheduledEnd: end,
    sortOrder: 0,
  };
}

const window = (startHour: number, endHour: number): TimelineWindow => ({
  startMs: ms(startHour),
  endMs: ms(endHour),
});

describe("deriveTimelineWindow", () => {
  it("falls back to the planner's working hours on the plan's own date", () => {
    const derived = deriveTimelineWindow(source());

    expect(derived).toEqual({
      startMs: ms(FALLBACK_START_HOUR),
      endMs: ms(FALLBACK_END_HOUR),
    });
    // The anchor is the day key read as a local date: `new Date("2026-12-09")`
    // is UTC midnight, which names the 8th in any zone behind UTC.
    const start = new Date(derived.startMs);
    expect([start.getFullYear(), start.getMonth(), start.getDate()]).toEqual([
      2026, 11, 9,
    ]);
    expect(start.getHours()).toBe(8);
    expect(new Date(derived.endMs).getHours()).toBe(22);
  });

  it("floors the earliest start and ceils the latest end to the local hour", () => {
    const derived = deriveTimelineWindow(
      source({
        blocks: [
          block(at(9, 17), at(10, 3), "b1"),
          block(at(13, 40), at(14, 25), "b2"),
        ],
      }),
    );

    expect(derived).toEqual(window(9, 15));
  });

  it("leaves an end already on the hour where it is", () => {
    expect(
      deriveTimelineWindow(source({ blocks: [block(at(9), at(10))] })),
    ).toEqual(window(9, 10));
  });

  it("counts busy time as part of the day being drawn", () => {
    // A 7am meeting is in the day even though nothing is planned into it.
    expect(
      deriveTimelineWindow(
        source({
          blocks: [block(at(9), at(10))],
          busy: [span(at(7, 30), at(8)), span(at(18), at(19, 15))],
        }),
      ),
    ).toEqual(window(7, 20));
  });

  it("skips an unparsable instant rather than widening to the epoch", () => {
    expect(
      deriveTimelineWindow(
        source({
          blocks: [block(at(9), at(10))],
          busy: [span("not an instant", "also not one")],
        }),
      ),
    ).toEqual(window(9, 10));
  });

  it("falls back when nothing on the day carries a readable instant", () => {
    expect(
      deriveTimelineWindow(source({ blocks: [block("", "whenever")] })),
    ).toEqual({
      startMs: ms(FALLBACK_START_HOUR),
      endMs: ms(FALLBACK_END_HOUR),
    });
  });

  it("gives an hour of window to data whose end precedes every start", () => {
    // Bad data would otherwise invert the window, and an inverted window has a
    // negative divisor for every piece of geometry read against it.
    const derived = deriveTimelineWindow(
      source({ blocks: [block(at(10), at(9))] }),
    );

    expect(derived).toEqual({ startMs: ms(10), endMs: ms(11) });
    expect(derived.endMs).toBeGreaterThan(derived.startMs);
  });

  it("still yields a window with length when the day key is unreadable", () => {
    // Nothing to anchor to, but the geometry below it still needs a divisor.
    const derived = deriveTimelineWindow(source({ date: "not-a-day" }));

    expect(derived.startMs).toBe(0);
    expect(derived.endMs - derived.startMs).toBe(
      (FALLBACK_END_HOUR - FALLBACK_START_HOUR) * MS_PER_HOUR,
    );
  });

  it("aligns the window to the clock hour, not to a multiple of an hour", () => {
    const derived = deriveTimelineWindow(
      source({ blocks: [block(at(9, 17), at(10, 3))] }),
    );

    // True in every zone, including the half-hour offsets where an
    // hour-of-epoch alignment would land on :30.
    expect(new Date(derived.startMs).getMinutes()).toBe(0);
    expect(new Date(derived.endMs).getMinutes()).toBe(0);
  });
});

/**
 * Runs `body` with the process in `timezone`, restoring whatever was set
 * before. `Date`'s local zone is read from `TZ` on every call, which is the
 * only way to reach the DST paths this module documents from a test — the
 * machine running it is in one zone, and never a transition.
 */
function inTimeZone(timezone: string, body: () => void): void {
  const previous = process.env.TZ;
  process.env.TZ = timezone;
  try {
    // Fails loudly rather than quietly running the body in the machine's own
    // zone, which would make the two tests below pass without testing
    // anything on a host that is not already in the US Eastern offsets.
    expect(new Date(2026, 6, 1).getTimezoneOffset()).toBe(240);
    expect(new Date(2026, 0, 1).getTimezoneOffset()).toBe(300);
    body();
  } finally {
    if (previous === undefined) {
      delete process.env.TZ;
    } else {
      process.env.TZ = previous;
    }
  }
}

describe("deriveTimelineWindow across a DST boundary", () => {
  // Belt and braces: `inTimeZone` restores on its own, but a throw mid-body
  // must not leave the rest of the file in another zone.
  const original = process.env.TZ;
  afterEach(() => {
    if (original === undefined) {
      delete process.env.TZ;
    } else {
      process.env.TZ = original;
    }
  });

  it("rounds up to the next clock hour through a spring-forward gap", () => {
    inTimeZone("America/New_York", () => {
      // 2026-03-08 is the US spring-forward: 02:00 local does not exist, so the
      // hour after 01:30 EST is 03:00 EDT by the clock and 02:30 by arithmetic.
      const start = new Date(2026, 2, 8, 1).toISOString();
      const end = new Date(2026, 2, 8, 1, 30).toISOString();

      const derived = deriveTimelineWindow({
        date: "2026-03-08",
        blocks: [block(start, end)],
        busy: [],
      });

      const top = new Date(derived.startMs);
      const bottom = new Date(derived.endMs);
      expect([top.getHours(), top.getMinutes()]).toEqual([1, 0]);
      expect([bottom.getHours(), bottom.getMinutes()]).toEqual([3, 0]);
      // The window is one clock hour but only one hour of milliseconds too —
      // the skipped hour is exactly what makes those two disagree elsewhere.
      expect(derived.endMs - derived.startMs).toBe(MS_PER_HOUR);
    });
  });

  it("anchors the fallback window to the local date through a transition", () => {
    inTimeZone("America/New_York", () => {
      const derived = deriveTimelineWindow({
        date: "2026-03-08",
        blocks: [],
        busy: [],
      });

      const start = new Date(derived.startMs);
      expect([start.getMonth(), start.getDate(), start.getHours()]).toEqual([
        2,
        8,
        FALLBACK_START_HOUR,
      ]);
      expect(new Date(derived.endMs).getHours()).toBe(FALLBACK_END_HOUR);
    });
  });
});

describe("intervalGeometry", () => {
  const nine_to_eleven = window(9, 11);

  it("places an interval inside the window as a share of it", () => {
    expect(intervalGeometry(at(9, 30), at(10), nine_to_eleven)).toEqual({
      offsetPct: 25,
      lengthPct: 25,
    });
  });

  it("clamps an interval that starts before the window", () => {
    expect(intervalGeometry(at(8), at(10), nine_to_eleven)).toEqual({
      offsetPct: 0,
      lengthPct: 50,
    });
  });

  it("clamps an interval that runs past the window's end", () => {
    expect(intervalGeometry(at(10), at(12), nine_to_eleven)).toEqual({
      offsetPct: 50,
      lengthPct: 50,
    });
  });

  it("keeps offset plus length within 100 for an interval swallowing the day", () => {
    const geometry = intervalGeometry(at(6), at(23), nine_to_eleven);

    expect(geometry).toEqual({ offsetPct: 0, lengthPct: 100 });
    expect(geometry.offsetPct + geometry.lengthPct).toBeLessThanOrEqual(100);
  });

  it("collapses an interval entirely before the window", () => {
    expect(intervalGeometry(at(7), at(8), nine_to_eleven)).toEqual({
      offsetPct: 0,
      lengthPct: 0,
    });
  });

  it("collapses an interval entirely after the window", () => {
    expect(intervalGeometry(at(12), at(13), nine_to_eleven)).toEqual({
      offsetPct: 0,
      lengthPct: 0,
    });
  });

  it("collapses an interval that only touches the window's edge", () => {
    expect(intervalGeometry(at(11), at(12), nine_to_eleven)).toEqual({
      offsetPct: 0,
      lengthPct: 0,
    });
    expect(intervalGeometry(at(8), at(9), nine_to_eleven)).toEqual({
      offsetPct: 0,
      lengthPct: 0,
    });
  });

  it("collapses rather than dividing by a window with no length", () => {
    expect(
      intervalGeometry(at(9), at(10), { startMs: ms(9), endMs: ms(9) }),
    ).toEqual({ offsetPct: 0, lengthPct: 0 });
  });

  it("collapses against an inverted window", () => {
    expect(
      intervalGeometry(at(9), at(10), { startMs: ms(11), endMs: ms(9) }),
    ).toEqual({ offsetPct: 0, lengthPct: 0 });
  });

  it("collapses a backwards or zero-length interval", () => {
    expect(intervalGeometry(at(10), at(9), nine_to_eleven)).toEqual({
      offsetPct: 0,
      lengthPct: 0,
    });
    expect(intervalGeometry(at(10), at(10), nine_to_eleven)).toEqual({
      offsetPct: 0,
      lengthPct: 0,
    });
  });

  it("collapses an interval with an unparsable instant at either end", () => {
    expect(intervalGeometry("nonsense", at(10), nine_to_eleven)).toEqual({
      offsetPct: 0,
      lengthPct: 0,
    });
    expect(intervalGeometry(at(9), "", nine_to_eleven)).toEqual({
      offsetPct: 0,
      lengthPct: 0,
    });
  });
});

describe("blockGeometry and busyGeometry", () => {
  const nine_to_eleven = window(9, 11);

  it("read a block's scheduled times", () => {
    expect(blockGeometry(scheduled(at(9, 30), at(10)), nine_to_eleven)).toEqual(
      intervalGeometry(at(9, 30), at(10), nine_to_eleven),
    );
  });

  it("read a busy interval's own times", () => {
    expect(busyGeometry(span(at(10), at(10, 30)), nine_to_eleven)).toEqual({
      offsetPct: 50,
      lengthPct: 25,
    });
  });
});

describe("toTimeInputValue", () => {
  it("renders the local clock time, zero-padded and 24-hour", () => {
    expect(toTimeInputValue(at(9, 5))).toBe("09:05");
    expect(toTimeInputValue(at(0, 0))).toBe("00:00");
    expect(toTimeInputValue(at(23, 59))).toBe("23:59");
    expect(toTimeInputValue(at(13, 30))).toBe("13:30");
  });

  it("empties the input rather than rendering an unparsable instant", () => {
    // `NaN:NaN` is a value the browser refuses to show at all.
    expect(toTimeInputValue("not an instant")).toBe("");
    expect(toTimeInputValue("")).toBe("");
  });
});

describe("applyTimeInput", () => {
  it("round-trips a minute-aligned instant exactly", () => {
    const reference = at(9, 5);

    expect(applyTimeInput(reference, toTimeInputValue(reference))).toBe(
      reference,
    );
  });

  it("drops seconds, and is then stable on a second pass", () => {
    const reference = new Date(2026, 11, 9, 9, 5, 42, 123).toISOString();

    const once = applyTimeInput(reference, toTimeInputValue(reference));
    expect(once).toBe(at(9, 5));
    expect(once).not.toBeNull();
    expect(applyTimeInput(once ?? "", toTimeInputValue(once ?? ""))).toBe(once);
  });

  it("moves the time within the reference's own local day", () => {
    const moved = applyTimeInput(at(9), "14:30");

    expect(moved).toBe(at(14, 30));
    const local = new Date(moved ?? "");
    expect([local.getDate(), local.getHours(), local.getMinutes()]).toEqual([
      9, 14, 30,
    ]);
  });

  it("accepts a lone-digit hour, for a browser falling back to text", () => {
    expect(applyTimeInput(at(9), "9:30")).toBe(at(9, 30));
  });

  it("refuses a value that is not a time in range", () => {
    const reference = at(9);

    expect(applyTimeInput(reference, "24:00")).toBeNull();
    expect(applyTimeInput(reference, "9:60")).toBeNull();
    expect(applyTimeInput(reference, "")).toBeNull();
    expect(applyTimeInput(reference, "930")).toBeNull();
    expect(applyTimeInput(reference, "09:30:00")).toBeNull();
    expect(applyTimeInput(reference, "ab:cd")).toBeNull();
  });

  it("refuses a reference that is not an instant", () => {
    expect(applyTimeInput("", "09:30")).toBeNull();
    expect(applyTimeInput("not an instant", "09:30")).toBeNull();
  });

  it("resolves a time the local clock skips forward", () => {
    inTimeZone("America/New_York", () => {
      const reference = new Date(2026, 2, 8, 1).toISOString();

      // 02:30 does not exist on a spring-forward day; `Date` resolves it to
      // 03:30 rather than refusing, and so does this.
      const applied = applyTimeInput(reference, "02:30");
      expect(applied).not.toBeNull();
      const local = new Date(applied ?? "");
      expect([local.getHours(), local.getMinutes()]).toEqual([3, 30]);
    });
  });
});

describe("formatTimeRange", () => {
  it("renders both ends of the range", () => {
    const rendered = formatTimeRange(at(9), at(10, 30));

    // Morning hours, so the digits read the same in a 12- and a 24-hour
    // locale; which locale the test machine defaults to is not this module's
    // business.
    expect(rendered).toContain("9:00");
    expect(rendered).toContain("10:30");
  });

  it("collapses a zero-length range to a single time", () => {
    const single = new Intl.DateTimeFormat(undefined, {
      timeStyle: "short",
    }).format(new Date(at(9)));

    expect(formatTimeRange(at(9), at(9))).toBe(single);
  });

  it("says nothing at all for an unparsable instant", () => {
    // A missing label reads as nothing to say; "Invalid Date" reads as broken.
    expect(formatTimeRange("nonsense", at(10))).toBe("");
    expect(formatTimeRange(at(9), "")).toBe("");
    expect(formatTimeRange("", "")).toBe("");
  });
});

describe("validateBlockTimes", () => {
  it("passes a slot whose end is after its start", () => {
    expect(validateBlockTimes(at(9), at(10))).toBeNull();
    expect(validateBlockTimes(at(9), at(9, 1))).toBeNull();
  });

  it("refuses an inverted slot against the end field", () => {
    expect(validateBlockTimes(at(10), at(9))).toEqual({
      scheduledEnd: END_BEFORE_START_ERROR,
    });
    expect(END_BEFORE_START_ERROR).toBe(
      "End time must be after the start time.",
    );
  });

  it("refuses a zero-length slot too", () => {
    // Equal times are a block with no room in it, not a valid one.
    expect(validateBlockTimes(at(9), at(9))).toEqual({
      scheduledEnd: END_BEFORE_START_ERROR,
    });
  });

  it("files an unreadable time against the field that carries it", () => {
    expect(validateBlockTimes("", at(10))).toEqual({
      scheduledStart: "Enter a start time.",
    });
    expect(validateBlockTimes(at(9), "")).toEqual({
      scheduledEnd: "Enter an end time.",
    });
    expect(validateBlockTimes("", "")).toEqual({
      scheduledStart: "Enter a start time.",
      scheduledEnd: "Enter an end time.",
    });
  });

  it("keys its messages the way the API keys its own", () => {
    const fields = validateBlockTimes("", "");

    // These are what the time inputs' error slots read.
    expect(Object.keys(fields ?? {}).sort()).toEqual([
      "scheduledEnd",
      "scheduledStart",
    ]);
  });
});

describe("resolveEditedTimes", () => {
  /** A local-time instant on any day of December 2026. */
  const on = (day: number, hour: number, minute = 0, second = 0): string =>
    new Date(2026, 11, day, hour, minute, second).toISOString();

  /** The form values a card seeds from a block, untouched. */
  const seeded = (block: { scheduledStart: string; scheduledEnd: string }) =>
    [
      toTimeInputValue(block.scheduledStart),
      toTimeInputValue(block.scheduledEnd),
    ] as const;

  describe("an untouched form", () => {
    it("gives back the very instants it was seeded from", () => {
      const block = { scheduledStart: on(9, 9), scheduledEnd: on(9, 10) };

      expect(resolveEditedTimes(block, ...seeded(block))).toEqual(block);
    });

    it("does not invert a block that crosses midnight", () => {
      // 23:30 on the 9th to 00:30 on the 10th. Rebuilding the end from its
      // `00:30` on the start's date is what used to put it 23 hours early.
      const block = {
        scheduledStart: on(9, 23, 30),
        scheduledEnd: on(10, 0, 30),
      };

      expect(resolveEditedTimes(block, ...seeded(block))).toEqual(block);
    });

    it("keeps seconds a minute-precision input cannot show", () => {
      const block = {
        scheduledStart: on(9, 9, 0, 17),
        scheduledEnd: on(9, 10, 0, 42),
      };

      expect(resolveEditedTimes(block, ...seeded(block))).toEqual(block);
    });

    it("keeps an untouched end exactly when only the start moves", () => {
      const block = {
        scheduledStart: on(9, 23, 30),
        scheduledEnd: on(10, 0, 30),
      };

      expect(resolveEditedTimes(block, "23:00", "00:30")).toEqual({
        scheduledStart: on(9, 23),
        scheduledEnd: block.scheduledEnd,
      });
    });
  });

  describe("an edited end", () => {
    const sameDay = { scheduledStart: on(9, 9), scheduledEnd: on(9, 10) };
    const overnight = {
      scheduledStart: on(9, 23, 30),
      scheduledEnd: on(10, 0, 30),
    };

    it("lands on the start's date when it is later in the day", () => {
      expect(resolveEditedTimes(sameDay, "09:00", "11:15")).toEqual({
        scheduledStart: sameDay.scheduledStart,
        scheduledEnd: on(9, 11, 15),
      });
    });

    it("stays before the start on an ordinary block, for validation to refuse", () => {
      const times = resolveEditedTimes(sameDay, "09:00", "08:30");

      expect(times.scheduledEnd).toBe(on(9, 8, 30));
      expect(
        validateBlockTimes(times.scheduledStart, times.scheduledEnd),
      ).toEqual({ scheduledEnd: END_BEFORE_START_ERROR });
    });

    it("means the next day on a block that already crossed midnight", () => {
      expect(resolveEditedTimes(overnight, "23:30", "00:45")).toEqual({
        scheduledStart: overnight.scheduledStart,
        scheduledEnd: on(10, 0, 45),
      });
    });

    it("comes back to the start's date when an overnight end is pulled in", () => {
      // Not 23:45 on the 10th, a day and a quarter-hour long.
      expect(resolveEditedTimes(overnight, "23:30", "23:45")).toEqual({
        scheduledStart: overnight.scheduledStart,
        scheduledEnd: on(9, 23, 45),
      });
    });

    it("reads 00:00 as the midnight that closes the start's day", () => {
      expect(resolveEditedTimes(sameDay, "09:00", "00:00")).toEqual({
        scheduledStart: sameDay.scheduledStart,
        scheduledEnd: on(10, 0),
      });
    });

    it("follows an edited start onto its date", () => {
      expect(resolveEditedTimes(sameDay, "13:00", "13:30")).toEqual({
        scheduledStart: on(9, 13),
        scheduledEnd: on(9, 13, 30),
      });
    });
  });

  it("hands an unreadable input on as an empty string", () => {
    const block = { scheduledStart: on(9, 9), scheduledEnd: on(9, 10) };

    expect(resolveEditedTimes(block, "", "10:00").scheduledStart).toBe("");
    expect(resolveEditedTimes(block, "09:00", "").scheduledEnd).toBe("");
  });
});
