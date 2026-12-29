import { describe, expect, it, vi } from "vitest";

// The default client is the shared singleton; every call here passes a double,
// so the module only has to import without a database.
vi.mock("@mise/db", () => ({ prisma: {} }));

import { hasDumpedToday, type DumpTodayClient } from "./tasks.js";

const USER_ID = "user-cuid-m9t2";

function clientFor(
  timezone: string | null,
  found: { id: string } | null,
): {
  client: DumpTodayClient;
  findUnique: ReturnType<typeof vi.fn<DumpTodayClient["user"]["findUnique"]>>;
  findFirst: ReturnType<typeof vi.fn<DumpTodayClient["task"]["findFirst"]>>;
} {
  const findUnique = vi
    .fn<DumpTodayClient["user"]["findUnique"]>()
    .mockResolvedValue(timezone === null ? null : { timezone });
  const findFirst = vi
    .fn<DumpTodayClient["task"]["findFirst"]>()
    .mockResolvedValue(found);

  return {
    client: { user: { findUnique }, task: { findFirst } },
    findUnique,
    findFirst,
  };
}

describe("hasDumpedToday", () => {
  it("reports whether the probe found a row", async () => {
    const now = new Date("2026-12-29T15:00:00.000Z");

    const hit = clientFor("UTC", { id: "t1" });
    expect(await hasDumpedToday(USER_ID, now, hit.client)).toBe(true);

    const miss = clientFor("UTC", null);
    expect(await hasDumpedToday(USER_ID, now, miss.client)).toBe(false);
  });

  it("issues one existence probe: this user's DUMP tasks since their local day began", async () => {
    const { client, findUnique, findFirst } = clientFor("Asia/Tokyo", null);

    // 16:00 UTC on the 29th is 01:00 on the 30th in Tokyo (UTC+9): the local
    // day is the 30th, which began at 15:00 UTC on the 29th.
    await hasDumpedToday(USER_ID, new Date("2026-12-29T16:00:00.000Z"), client);

    expect(findUnique).toHaveBeenCalledWith({
      where: { id: USER_ID },
      select: { timezone: true },
    });
    expect(findFirst).toHaveBeenCalledTimes(1);
    expect(findFirst).toHaveBeenCalledWith({
      where: {
        userId: USER_ID,
        source: "DUMP",
        createdAt: { gte: new Date("2026-12-29T15:00:00.000Z") },
      },
      select: { id: true },
    });
  });

  it("starts the day at the shifted instant when local midnight does not exist", async () => {
    const { client, findFirst } = clientFor("America/Santiago", null);

    // Santiago sprang forward at midnight on 2026-09-06: 00:00 does not exist
    // and the day begins at 01:00 -03, which is 04:00 UTC — `localDayStart`'s
    // shift-forward rule, not an hour of the day before.
    await hasDumpedToday(USER_ID, new Date("2026-09-06T15:00:00.000Z"), client);

    expect(findFirst.mock.calls[0]?.[0].where.createdAt.gte).toEqual(
      new Date("2026-09-06T04:00:00.000Z"),
    );
  });

  it("measures the day in UTC when the stored zone is unresolvable", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { client, findFirst } = clientFor("Not/AZone", null);

    await hasDumpedToday(USER_ID, new Date("2026-12-29T15:00:00.000Z"), client);

    expect(findFirst.mock.calls[0]?.[0].where.createdAt.gte).toEqual(
      new Date("2026-12-29T00:00:00.000Z"),
    );
    vi.restoreAllMocks();
  });

  it("throws, probing nothing, when the session's user row is gone", async () => {
    const { client, findFirst } = clientFor(null, null);

    await expect(
      hasDumpedToday(USER_ID, new Date("2026-12-29T15:00:00.000Z"), client),
    ).rejects.toThrow("tasks: the session's user row is gone");
    expect(findFirst).not.toHaveBeenCalled();
  });
});
