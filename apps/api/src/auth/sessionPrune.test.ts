import session from "express-session";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Only `pg` is doubled: the store is the real connect-pg-simple, so what these
// tests see is the statement the library actually sends — which is the claim
// `pruneExpiredSessions` makes about it (expired rows, nothing else).
const pool = vi.hoisted(() => ({ query: vi.fn() }));

vi.mock("pg", () => ({
  Pool: class {
    on(): void {}
    query(text: string, params: unknown[]): Promise<unknown> {
      return pool.query(text, params) as Promise<unknown>;
    }
  },
}));

// A distinctive string so its absence from a log line is unambiguous. Shaped
// like what a pg failure can carry.
const SECRET_SENTINEL = "postgres://owner:hunter2@db.example/mise";

/**
 * A fresh copy of the module, so the store reference it keeps never leaks
 * from one test into the next.
 */
async function freshSession(): Promise<typeof import("./session.js")> {
  vi.resetModules();

  return import("./session.js");
}

/** Lets the store's promise-to-callback hop run. */
async function settle(): Promise<void> {
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
}

describe("pruneExpiredSessions", () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.stubEnv("SESSION_SECRET", "test-session-secret");
    vi.stubEnv("DATABASE_URL", "postgres://test.invalid/mise");
    pool.query.mockReset();
    pool.query.mockResolvedValue({ rows: [] });
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("deletes expired rows, and only those, through the store", async () => {
    const before = Math.ceil(Date.now() / 1000);
    const { createSessionMiddleware, pruneExpiredSessions } =
      await freshSession();
    createSessionMiddleware();

    pruneExpiredSessions();
    await settle();

    expect(pool.query).toHaveBeenCalledTimes(1);
    const [text, params] = pool.query.mock.calls[0] as [string, number[]];
    // The one statement in the API with no user in it: the table has no user
    // column. What bounds it instead is the expiry — strictly in the past.
    expect(text).toBe(
      'DELETE FROM "user_sessions" WHERE expire < to_timestamp($1)',
    );
    expect(params).toHaveLength(1);
    expect(params[0]).toBeGreaterThanOrEqual(before);
    expect(params[0]).toBeLessThanOrEqual(Math.ceil(Date.now() / 1000));
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("returns before the delete has finished", async () => {
    let finish: (value: { rows: [] }) => void = () => {};
    pool.query.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const { createSessionMiddleware, pruneExpiredSessions } =
      await freshSession();
    createSessionMiddleware();

    // Nothing to await: the caller is a request that must not wait on it.
    expect(pruneExpiredSessions()).toBeUndefined();

    finish({ rows: [] });
    await settle();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("logs a failed delete as the error's class and nothing else", async () => {
    class DatabaseError extends Error {}
    pool.query.mockRejectedValue(new DatabaseError(SECRET_SENTINEL));
    const { createSessionMiddleware, pruneExpiredSessions } =
      await freshSession();
    createSessionMiddleware();

    expect(() => {
      pruneExpiredSessions();
    }).not.toThrow();
    await settle();

    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls[0]).toEqual([
      "[api] session prune failed:",
      "DatabaseError",
    ]);
  });

  it("does not throw when the store itself throws", async () => {
    class PoolGone extends Error {}
    pool.query.mockImplementation(() => {
      throw new PoolGone(SECRET_SENTINEL);
    });
    const { createSessionMiddleware, pruneExpiredSessions } =
      await freshSession();
    createSessionMiddleware();

    expect(() => {
      pruneExpiredSessions();
    }).not.toThrow();
    await settle();

    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls.flat().join(" ")).not.toContain(SECRET_SENTINEL);
    expect(errorSpy.mock.calls[0]?.[1]).toBe("PoolGone");
  });

  it("does nothing when no Postgres store was built", async () => {
    const { createSessionMiddleware, pruneExpiredSessions } =
      await freshSession();
    // An injected store — a test's, say — has nothing of ours to sweep.
    createSessionMiddleware({ store: new session.MemoryStore() });

    pruneExpiredSessions();
    await settle();

    expect(pool.query).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });
});
