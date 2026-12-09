import { describe, expect, it } from "vitest";

import { updatePlanBlockSchema } from "./plan.schema.js";

describe("updatePlanBlockSchema", () => {
  it("accepts both times together", () => {
    const result = updatePlanBlockSchema.safeParse({
      scheduledStart: "2026-12-08T13:00:00.000Z",
      scheduledEnd: "2026-12-08T14:00:00.000Z",
    });

    expect(result.success).toBe(true);
    expect(result.data).toEqual({
      scheduledStart: "2026-12-08T13:00:00.000Z",
      scheduledEnd: "2026-12-08T14:00:00.000Z",
    });
  });

  it("accepts sortOrder on its own", () => {
    const result = updatePlanBlockSchema.safeParse({ sortOrder: 2 });

    expect(result.success).toBe(true);
    expect(result.data).toEqual({ sortOrder: 2 });
  });

  it("accepts all three fields at once", () => {
    const result = updatePlanBlockSchema.safeParse({
      scheduledStart: "2026-12-08T13:00:00.000Z",
      scheduledEnd: "2026-12-08T14:00:00.000Z",
      sortOrder: 0,
    });

    expect(result.success).toBe(true);
    expect(result.data).toEqual({
      scheduledStart: "2026-12-08T13:00:00.000Z",
      scheduledEnd: "2026-12-08T14:00:00.000Z",
      sortOrder: 0,
    });
  });

  it("rejects an empty object — a patch naming no field cannot be served", () => {
    const result = updatePlanBlockSchema.safeParse({});

    expect(result.success).toBe(false);
    if (!result.success) {
      // Empty path: the check is on the whole object, same convention as
      // `updateTaskSchema`.
      expect(result.error.issues[0]?.path).toEqual([]);
      expect(result.error.issues[0]?.message).toBe(
        "Provide at least one field to update",
      );
    }
  });

  it("rejects an unknown field", () => {
    const result = updatePlanBlockSchema.safeParse({
      sortOrder: 1,
      notAField: "oops",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(
        result.error.issues.some((issue) => issue.code === "unrecognized_keys"),
      ).toBe(true);
    }
  });

  it("rejects a lone scheduledStart", () => {
    const result = updatePlanBlockSchema.safeParse({
      scheduledStart: "2026-12-08T13:00:00.000Z",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.message).toBe(
        "scheduledStart and scheduledEnd must be sent together",
      );
    }
  });

  it("rejects a lone scheduledEnd", () => {
    const result = updatePlanBlockSchema.safeParse({
      scheduledEnd: "2026-12-08T14:00:00.000Z",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.message).toBe(
        "scheduledStart and scheduledEnd must be sent together",
      );
    }
  });

  it("rejects scheduledEnd equal to scheduledStart", () => {
    const result = updatePlanBlockSchema.safeParse({
      scheduledStart: "2026-12-08T13:00:00.000Z",
      scheduledEnd: "2026-12-08T13:00:00.000Z",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.message).toBe(
        "scheduledEnd must be after scheduledStart",
      );
    }
  });

  it("rejects scheduledEnd before scheduledStart", () => {
    const result = updatePlanBlockSchema.safeParse({
      scheduledStart: "2026-12-08T14:00:00.000Z",
      scheduledEnd: "2026-12-08T13:00:00.000Z",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.message).toBe(
        "scheduledEnd must be after scheduledStart",
      );
    }
  });

  it("rejects a negative sortOrder", () => {
    const result = updatePlanBlockSchema.safeParse({ sortOrder: -1 });

    expect(result.success).toBe(false);
  });

  it("rejects a non-integer sortOrder", () => {
    const result = updatePlanBlockSchema.safeParse({ sortOrder: 1.5 });

    expect(result.success).toBe(false);
  });

  it("rejects a non-ISO scheduledStart", () => {
    const result = updatePlanBlockSchema.safeParse({
      scheduledStart: "not-a-date",
      scheduledEnd: "2026-12-08T14:00:00.000Z",
    });

    expect(result.success).toBe(false);
  });

  it("rejects a bare-local scheduledEnd with no offset", () => {
    const result = updatePlanBlockSchema.safeParse({
      scheduledStart: "2026-12-08T13:00:00.000Z",
      scheduledEnd: "2026-12-08T14:00:00",
    });

    expect(result.success).toBe(false);
  });
});
