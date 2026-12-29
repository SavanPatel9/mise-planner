import { describe, expect, it } from "vitest";

import { REVIEW_NUDGE_FROM_HOUR, isReviewEvening } from "./reviewNudgeClock";

const utc = (iso: string) => new Date(`${iso}:00.000Z`);

describe("isReviewEvening", () => {
  it("starts at six in the evening", () => {
    expect(REVIEW_NUDGE_FROM_HOUR).toBe(18);
  });

  it("is not evening a minute short of the hour, and is on it", () => {
    expect(isReviewEvening(utc("2026-12-10T17:59"), "UTC")).toBe(false);
    expect(isReviewEvening(utc("2026-12-10T18:00"), "UTC")).toBe(true);
  });

  it("stays evening to the last minute of the day, and ends at midnight", () => {
    expect(isReviewEvening(utc("2026-12-10T23:59"), "UTC")).toBe(true);
    expect(isReviewEvening(utc("2026-12-11T00:00"), "UTC")).toBe(false);
  });

  it("is not evening through the morning and afternoon", () => {
    expect(isReviewEvening(utc("2026-12-10T00:30"), "UTC")).toBe(false);
    expect(isReviewEvening(utc("2026-12-10T09:00"), "UTC")).toBe(false);
    expect(isReviewEvening(utc("2026-12-10T12:00"), "UTC")).toBe(false);
  });

  it("measures the hour in the zone given, not in UTC", () => {
    // UTC+14, no DST: 05:00 UTC on the 10th is 19:00 there the same day, and
    // 10:30 UTC is already 00:30 on the 11th.
    expect(isReviewEvening(utc("2026-12-10T05:00"), "Pacific/Kiritimati")).toBe(
      true,
    );
    expect(isReviewEvening(utc("2026-12-10T10:30"), "Pacific/Kiritimati")).toBe(
      false,
    );
    // UTC-12, no DST: 06:00 UTC on the 11th is still 18:00 on the 10th
    // there, and 20:00 UTC — evening by UTC's clock — is 08:00.
    expect(isReviewEvening(utc("2026-12-11T06:00"), "Etc/GMT+12")).toBe(true);
    expect(isReviewEvening(utc("2026-12-11T05:59"), "Etc/GMT+12")).toBe(false);
    expect(isReviewEvening(utc("2026-12-10T20:00"), "Etc/GMT+12")).toBe(false);
  });

  it("follows a zone with a half-hour offset to the minute", () => {
    // UTC+5:30: 18:00 there is 12:30 UTC.
    expect(isReviewEvening(utc("2026-12-10T12:29"), "Asia/Kolkata")).toBe(
      false,
    );
    expect(isReviewEvening(utc("2026-12-10T12:30"), "Asia/Kolkata")).toBe(true);
  });

  it("is never evening in a zone it cannot resolve", () => {
    expect(isReviewEvening(utc("2026-12-10T20:00"), "Mars/Olympus_Mons")).toBe(
      false,
    );
    expect(isReviewEvening(utc("2026-12-10T20:00"), "")).toBe(false);
  });

  it("is never evening at an instant that is not one", () => {
    expect(isReviewEvening(new Date(Number.NaN), "UTC")).toBe(false);
  });
});
