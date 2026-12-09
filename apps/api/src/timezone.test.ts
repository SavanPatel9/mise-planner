import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * A fresh copy of the module, so a test exercising the `warnedUnusableZone`
 * latch never inherits whatever an earlier test — in this file or, if vitest
 * ever runs files un-isolated, another one — already tripped it to.
 * `vi.resetModules` clears the import cache; the dynamic `import` that follows
 * is what actually re-evaluates `timezone.ts` and so re-initializes the
 * module-level `let`.
 */
async function freshTimezoneModule() {
  vi.resetModules();

  return import("./timezone.js");
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("isResolvableTimeZone", () => {
  it("accepts a valid IANA zone", async () => {
    const { isResolvableTimeZone } = await freshTimezoneModule();

    expect(isResolvableTimeZone("America/Chicago")).toBe(true);
  });

  it("rejects a zone ICU cannot resolve", async () => {
    const { isResolvableTimeZone } = await freshTimezoneModule();

    expect(isResolvableTimeZone("Nonexistent/Zone")).toBe(false);
  });
});

describe("resolvableZoneOrDefault", () => {
  it("passes a valid IANA zone through unchanged", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { resolvableZoneOrDefault } = await freshTimezoneModule();

    expect(resolvableZoneOrDefault("America/Chicago")).toBe("America/Chicago");
  });

  it("falls back to UTC when the zone is unresolvable", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { resolvableZoneOrDefault, DEFAULT_TIME_ZONE } =
      await freshTimezoneModule();

    expect(DEFAULT_TIME_ZONE).toBe("UTC");
    expect(resolvableZoneOrDefault("Nonexistent/Zone")).toBe(DEFAULT_TIME_ZONE);
  });

  it("logs the fallback at most once per process, however many unresolvable calls follow", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    // Reset *before* spying would also work, but the order here matters less
    // than that both unresolvable calls below share the one module instance —
    // which is the whole point: the latch is a `let` closed over by this
    // import, not a per-call flag.
    const { resolvableZoneOrDefault } = await freshTimezoneModule();

    expect(resolvableZoneOrDefault("Nonexistent/Zone")).toBe("UTC");
    expect(resolvableZoneOrDefault("Another/Bad-Zone")).toBe("UTC");

    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it("logs a line naming neither the rejected zone nor any user id", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { resolvableZoneOrDefault } = await freshTimezoneModule();

    // A zone value shaped to be unmistakable if it ever leaked into the log,
    // and a user id in the same style as the fixtures in `routes/dump.test.ts`
    // — even though this function never receives one, the point is that the
    // logged text is static and carries no caller-supplied data at all.
    const SENTINEL_ZONE = "Nonexistent/Zone-9f3-secret";
    const SENTINEL_USER_ID = "user-cuid-m5t2-secret";

    resolvableZoneOrDefault(SENTINEL_ZONE);

    expect(errorSpy).toHaveBeenCalledTimes(1);
    const [line] = errorSpy.mock.calls[0] as [string];
    expect(line).not.toContain(SENTINEL_ZONE);
    expect(line).not.toContain(SENTINEL_USER_ID);
    // The one line this module ever logs — names the column, not the value.
    expect(line).toBe("[api] unusable User.timezone, falling back to UTC");
  });
});

describe("localDay", () => {
  it("returns the UTC midnight of the instant's own day, for UTC itself", async () => {
    const { localDay } = await freshTimezoneModule();

    expect(localDay(new Date("2026-06-15T12:00:00.000Z"), "UTC")).toEqual(
      new Date("2026-06-15T00:00:00.000Z"),
    );
  });

  it("reads tomorrow's local day for a zone ahead of UTC", async () => {
    const { localDay } = await freshTimezoneModule();

    // Pacific/Auckland is UTC+13 (NZDT) in December, so 23:00 UTC on the 8th
    // already reads noon on the 9th there.
    expect(
      localDay(new Date("2026-12-08T23:00:00.000Z"), "Pacific/Auckland"),
    ).toEqual(new Date("2026-12-09T00:00:00.000Z"));
  });

  it("reads yesterday's local day for a zone behind UTC", async () => {
    const { localDay } = await freshTimezoneModule();

    // America/Los_Angeles is UTC-8 (PST) in December, so 03:00 UTC on the 9th
    // still reads 19:00 on the 8th there.
    expect(
      localDay(new Date("2026-12-09T03:00:00.000Z"), "America/Los_Angeles"),
    ).toEqual(new Date("2026-12-08T00:00:00.000Z"));
  });

  it("reads the correct calendar day at a DST-transition instant", async () => {
    const { localDay } = await freshTimezoneModule();

    // America/Chicago springs forward 2026-03-08 02:00 -> 03:00 local; 07:30
    // UTC that day is still 01:30 local (CST, pre-transition), on the same
    // calendar day the UTC instant falls on.
    expect(
      localDay(new Date("2026-03-08T07:30:00.000Z"), "America/Chicago"),
    ).toEqual(new Date("2026-03-08T00:00:00.000Z"));
  });

  it("falls back to UTC for an unusable zone rather than throwing", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { localDay } = await freshTimezoneModule();

    expect(
      localDay(new Date("2026-12-08T23:30:00.000Z"), "Nonexistent/Zone"),
    ).toEqual(new Date("2026-12-08T00:00:00.000Z"));
  });
});
