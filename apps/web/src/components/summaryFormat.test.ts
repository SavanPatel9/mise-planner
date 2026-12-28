import { afterEach, describe, expect, it, vi } from "vitest";

import {
  formatDuration,
  outcomeLabel,
  shiftDayKey,
  todayKey,
} from "./summaryFormat";

/**
 * The day keys `walk` steps through, one `shiftDayKey` at a time — the trip the
 * summary's arrows take, which is what makes a single off-by-one or a zone
 * slipping in visible as a repeated or skipped day rather than as a one-off.
 */
function walk(start: string, steps: number, step: number): string[] {
  const keys: string[] = [];
  let cursor = start;
  for (let i = 0; i < steps; i += 1) {
    cursor = shiftDayKey(cursor, step);
    keys.push(cursor);
  }

  return keys;
}

describe("formatDuration", () => {
  it("says minutes alone under an hour", () => {
    expect(formatDuration(25)).toBe("25m");
    expect(formatDuration(1)).toBe("1m");
    expect(formatDuration(59)).toBe("59m");
  });

  it("drops the minutes on a whole number of hours", () => {
    // "2h 0m" is not how anyone says it.
    expect(formatDuration(60)).toBe("1h");
    expect(formatDuration(120)).toBe("2h");
    expect(formatDuration(1440)).toBe("24h");
  });

  it("names both parts of a mixed duration", () => {
    expect(formatDuration(85)).toBe("1h 25m");
    expect(formatDuration(61)).toBe("1h 1m");
    expect(formatDuration(125)).toBe("2h 5m");
  });

  it("says a total of nothing as a duration, not as a blank", () => {
    // The totals strip has a slot for every figure, so zero has to read as
    // zero rather than leave the slot empty.
    expect(formatDuration(0)).toBe("0m");
  });

  it("reads anything that is not a real duration as zero", () => {
    // The service sends whole, non-negative minutes, so none of these should
    // ever land — but "0m" beats "NaNm" or "-5m" on the day one does.
    expect(formatDuration(-5)).toBe("0m");
    expect(formatDuration(Number.NaN)).toBe("0m");
    expect(formatDuration(Number.POSITIVE_INFINITY)).toBe("0m");
  });

  it("rounds a fractional minute to the nearest whole one", () => {
    expect(formatDuration(25.4)).toBe("25m");
    expect(formatDuration(59.6)).toBe("1h");
    expect(formatDuration(0.4)).toBe("0m");
  });
});

describe("outcomeLabel", () => {
  it("uses the words the finish dialog recorded", () => {
    expect(outcomeLabel("DONE")).toBe("Done");
    expect(outcomeLabel("PARTIAL")).toBe("Partial");
    expect(outcomeLabel("NOT_STARTED")).toBe("Not started");
  });

  it("says nothing recorded as an em dash, not as 'Not started'", () => {
    // Two different statements: "never came up today" against an answer the
    // user gave.
    expect(outcomeLabel(null)).toBe("—");
    expect(outcomeLabel(undefined)).toBe("—");
    expect(outcomeLabel(null)).not.toBe(outcomeLabel("NOT_STARTED"));
  });
});

describe("todayKey", () => {
  it("names the local calendar day, zero-padded", () => {
    expect(todayKey(new Date(2026, 11, 10, 9, 0))).toBe("2026-12-10");
    expect(todayKey(new Date(2026, 0, 5, 12, 0))).toBe("2026-01-05");
    expect(todayKey(new Date(2026, 8, 30, 12, 0))).toBe("2026-09-30");
  });

  it("stays on the local day at both ends of it", () => {
    // `toISOString().slice(0, 10)` names the UTC day, which is tomorrow late
    // in the evening east of UTC and yesterday early in the morning west of
    // it: both edges of one local day have to answer with that same day. (A
    // machine running UTC cannot tell the two apart — the shift it would catch
    // is zero there — so this discriminates everywhere else.)
    expect(todayKey(new Date(2026, 11, 10, 0, 1))).toBe("2026-12-10");
    expect(todayKey(new Date(2026, 11, 10, 23, 59))).toBe("2026-12-10");
  });

  it("handles a local day whose own year rolls over", () => {
    expect(todayKey(new Date(2026, 11, 31, 23, 30))).toBe("2026-12-31");
    expect(todayKey(new Date(2027, 0, 1, 0, 30))).toBe("2027-01-01");
  });

  it("names a leap day as itself", () => {
    expect(todayKey(new Date(2024, 1, 29, 12, 0))).toBe("2024-02-29");
  });

  describe("in a named zone", () => {
    // 03:30Z on the 10th: still the 9th in Chicago, already the 10th in Tokyo.
    const NIGHT = new Date("2026-12-10T03:30:00.000Z");

    it("names the day the zone is on, whatever the browser's own", () => {
      expect(todayKey(NIGHT, "America/Chicago")).toBe("2026-12-09");
      expect(todayKey(NIGHT, "Asia/Tokyo")).toBe("2026-12-10");
      expect(todayKey(NIGHT, "UTC")).toBe("2026-12-10");
    });

    it("measures a zone it cannot resolve in UTC, as the API does", () => {
      expect(todayKey(NIGHT, "Mars/Olympus_Mons")).toBe("2026-12-10");
      expect(todayKey(new Date("2026-12-09T23:30:00.000Z"), "")).toBe(
        "2026-12-09",
      );
    });
  });

  describe("with no clock given", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("reads the system clock", () => {
      // Only `Date` is faked: the real timers stay in place, since this module
      // has nothing to do with them.
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(2026, 4, 7, 12, 0));

      expect(todayKey()).toBe("2026-05-07");
    });
  });
});

describe("shiftDayKey", () => {
  it("steps one day either way", () => {
    expect(shiftDayKey("2026-12-10", -1)).toBe("2026-12-09");
    expect(shiftDayKey("2026-12-10", 1)).toBe("2026-12-11");
  });

  it("stands still on a step of zero", () => {
    expect(shiftDayKey("2026-12-10", 0)).toBe("2026-12-10");
  });

  it("crosses a month boundary", () => {
    expect(shiftDayKey("2026-03-01", -1)).toBe("2026-02-28");
    expect(shiftDayKey("2026-01-31", 1)).toBe("2026-02-01");
    expect(shiftDayKey("2026-04-30", 1)).toBe("2026-05-01");
    expect(shiftDayKey("2026-05-01", -1)).toBe("2026-04-30");
  });

  it("crosses a year boundary", () => {
    expect(shiftDayKey("2027-01-01", -1)).toBe("2026-12-31");
    expect(shiftDayKey("2026-12-31", 1)).toBe("2027-01-01");
  });

  it("knows a leap February from a common one", () => {
    expect(shiftDayKey("2024-03-01", -1)).toBe("2024-02-29");
    expect(shiftDayKey("2024-02-29", 1)).toBe("2024-03-01");
    expect(shiftDayKey("2024-02-28", 1)).toBe("2024-02-29");
    // 2100 is not a leap year, 2000 was: the rule is the calendar's, not "% 4".
    expect(shiftDayKey("2100-03-01", -1)).toBe("2100-02-28");
    expect(shiftDayKey("2000-03-01", -1)).toBe("2000-02-29");
  });

  it("takes a step of more than one day", () => {
    expect(shiftDayKey("2026-12-10", -7)).toBe("2026-12-03");
    expect(shiftDayKey("2026-12-10", 30)).toBe("2027-01-09");
    expect(shiftDayKey("2026-01-05", -10)).toBe("2025-12-26");
  });

  it("walks consecutive days across a spring-forward boundary", () => {
    // A local-`Date` step through a 23-hour day lands on the same calendar day
    // twice or skips one, depending on the zone reading it; these keys are the
    // calendar's, so every walk is the same walk everywhere.
    expect(walk("2026-03-07", 5, 1)).toEqual([
      "2026-03-08",
      "2026-03-09",
      "2026-03-10",
      "2026-03-11",
      "2026-03-12",
    ]);
    // The EU's own changeover, a different weekend from the US one.
    expect(walk("2026-03-28", 3, 1)).toEqual([
      "2026-03-29",
      "2026-03-30",
      "2026-03-31",
    ]);
  });

  it("walks consecutive days across a fall-back boundary, backwards", () => {
    expect(walk("2026-11-03", 5, -1)).toEqual([
      "2026-11-02",
      "2026-11-01",
      "2026-10-31",
      "2026-10-30",
      "2026-10-29",
    ]);
  });

  it("comes back to where it started on a step and its reverse", () => {
    for (const date of [
      "2026-03-08",
      "2026-03-29",
      "2026-10-25",
      "2026-11-01",
      "2024-02-29",
      "2026-12-31",
    ]) {
      expect(shiftDayKey(shiftDayKey(date, -1), 1)).toBe(date);
      expect(shiftDayKey(shiftDayKey(date, 1), -1)).toBe(date);
    }
  });

  it("hands back anything that is not a day key, unchanged", () => {
    // A half-typed date input is not worth taking the screen down over.
    expect(shiftDayKey("", -1)).toBe("");
    expect(shiftDayKey("not a date", -1)).toBe("not a date");
    expect(shiftDayKey("2026-3-1", -1)).toBe("2026-3-1");
    expect(shiftDayKey("2026-12", -1)).toBe("2026-12");
    expect(shiftDayKey("2026-12-10T00:00:00.000Z", -1)).toBe(
      "2026-12-10T00:00:00.000Z",
    );
  });
});
