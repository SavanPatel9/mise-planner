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
