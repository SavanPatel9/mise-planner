import { describe, expect, it } from "vitest";

import { SWITCH_NUDGE_AFTER_MS, switchNudgeDue } from "./switchNudgeClock";

const NOW = Date.parse("2026-11-22T09:30:00.000Z");
const SECOND = 1000;
const MINUTE = 60_000;

const iso = (ms: number) => new Date(ms).toISOString();

describe("switchNudgeDue", () => {
  it("waits fifteen minutes", () => {
    expect(SWITCH_NUDGE_AFTER_MS).toBe(15 * MINUTE);
  });

  it("is not due a second short of the wait, and is due on it", () => {
    const startedAt = iso(NOW);

    expect(switchNudgeDue(startedAt, null, NOW + 15 * MINUTE - SECOND)).toBe(
      false,
    );
    expect(switchNudgeDue(startedAt, null, NOW + 15 * MINUTE)).toBe(true);
  });

  it("is due at once for a segment already past the wait", () => {
    expect(switchNudgeDue(iso(NOW - 20 * MINUTE), null, NOW)).toBe(true);
  });

  it("counts the wait again from an acknowledgement", () => {
    const startedAt = iso(NOW - 20 * MINUTE);

    expect(switchNudgeDue(startedAt, NOW, NOW)).toBe(false);
    expect(switchNudgeDue(startedAt, NOW, NOW + 15 * MINUTE - SECOND)).toBe(
      false,
    );
    expect(switchNudgeDue(startedAt, NOW, NOW + 15 * MINUTE)).toBe(true);
  });

  it("ignores an acknowledgement older than the segment", () => {
    // Belt and braces: the caller already drops one that belongs to another
    // segment, but an earlier moment can never shorten this segment's wait.
    const startedAt = iso(NOW);

    expect(
      switchNudgeDue(startedAt, NOW - 10 * MINUTE, NOW + 14 * MINUTE),
    ).toBe(false);
    expect(
      switchNudgeDue(startedAt, NOW - 10 * MINUTE, NOW + 15 * MINUTE),
    ).toBe(true);
  });

  it("is never due for a startedAt that does not parse", () => {
    expect(switchNudgeDue("not a date", null, NOW)).toBe(false);
    expect(switchNudgeDue("not a date", NOW - 60 * MINUTE, NOW)).toBe(false);
  });
});
