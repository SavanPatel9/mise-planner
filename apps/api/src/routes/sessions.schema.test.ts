import { describe, expect, it } from "vitest";

import {
  endSessionSchema,
  extendSessionSchema,
  sessionIdParamsSchema,
  startSessionSchema,
  switchTaskSchema,
} from "./sessions.schema.js";

const TASK_ID_A = "task-a1";
const TASK_ID_B = "task-b2";

describe("startSessionSchema", () => {
  it.each([25, 50, 90, 37])(
    "accepts plannedMin %i with a single task",
    (plannedMin) => {
      const result = startSessionSchema.safeParse({
        plannedMin,
        taskIds: [TASK_ID_A],
      });

      expect(result.success).toBe(true);
      expect(result.data).toEqual({ plannedMin, taskIds: [TASK_ID_A] });
    },
  );

  it("accepts multiple distinct task ids", () => {
    const result = startSessionSchema.safeParse({
      plannedMin: 25,
      taskIds: [TASK_ID_A, TASK_ID_B],
    });

    expect(result.success).toBe(true);
    expect(result.data).toEqual({
      plannedMin: 25,
      taskIds: [TASK_ID_A, TASK_ID_B],
    });
  });

  it("rejects plannedMin of 0", () => {
    const result = startSessionSchema.safeParse({
      plannedMin: 0,
      taskIds: [TASK_ID_A],
    });

    expect(result.success).toBe(false);
  });

  it("rejects a negative plannedMin", () => {
    const result = startSessionSchema.safeParse({
      plannedMin: -5,
      taskIds: [TASK_ID_A],
    });

    expect(result.success).toBe(false);
  });

  it("rejects a non-integer plannedMin", () => {
    const result = startSessionSchema.safeParse({
      plannedMin: 25.5,
      taskIds: [TASK_ID_A],
    });

    expect(result.success).toBe(false);
  });

  it("rejects a plannedMin over the 600 cap", () => {
    const result = startSessionSchema.safeParse({
      plannedMin: 601,
      taskIds: [TASK_ID_A],
    });

    expect(result.success).toBe(false);
  });

  it("accepts a plannedMin exactly at the 600 cap", () => {
    const result = startSessionSchema.safeParse({
      plannedMin: 600,
      taskIds: [TASK_ID_A],
    });

    expect(result.success).toBe(true);
  });

  it("rejects an empty taskIds array", () => {
    const result = startSessionSchema.safeParse({
      plannedMin: 25,
      taskIds: [],
    });

    expect(result.success).toBe(false);
  });

  it("accepts a taskIds array at exactly the 20 element max", () => {
    const taskIds = Array.from({ length: 20 }, (_, i) => `task-${i}`);
    const result = startSessionSchema.safeParse({
      plannedMin: 25,
      taskIds,
    });

    expect(result.success).toBe(true);
  });

  it("rejects a taskIds array over the 20 element max", () => {
    const taskIds = Array.from({ length: 21 }, (_, i) => `task-${i}`);
    const result = startSessionSchema.safeParse({
      plannedMin: 25,
      taskIds,
    });

    expect(result.success).toBe(false);
  });

  it("rejects duplicate taskIds, filed under the taskIds field", () => {
    const result = startSessionSchema.safeParse({
      plannedMin: 25,
      taskIds: [TASK_ID_A, TASK_ID_A],
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      const issue = result.error.issues.find(
        (issue) => issue.message === "Each task may appear only once",
      );
      expect(issue).toBeDefined();
      expect(issue?.path).toEqual(["taskIds"]);
    }
  });

  it("rejects a taskIds entry shaped like a path traversal", () => {
    const result = startSessionSchema.safeParse({
      plannedMin: 25,
      taskIds: ["../etc/passwd"],
    });

    expect(result.success).toBe(false);
  });

  it("rejects an empty-string taskIds entry", () => {
    const result = startSessionSchema.safeParse({
      plannedMin: 25,
      taskIds: [""],
    });

    expect(result.success).toBe(false);
  });

  it("rejects a non-string taskIds entry", () => {
    const result = startSessionSchema.safeParse({
      plannedMin: 25,
      taskIds: [42],
    });

    expect(result.success).toBe(false);
  });

  it("rejects an unknown top-level field", () => {
    const result = startSessionSchema.safeParse({
      plannedMin: 25,
      taskIds: [TASK_ID_A],
      notAField: "oops",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(
        result.error.issues.some((issue) => issue.code === "unrecognized_keys"),
      ).toBe(true);
    }
  });
});

describe("switchTaskSchema", () => {
  it("accepts a valid taskId", () => {
    const result = switchTaskSchema.safeParse({ taskId: TASK_ID_A });

    expect(result.success).toBe(true);
    expect(result.data).toEqual({ taskId: TASK_ID_A });
  });

  it("rejects a garbage taskId", () => {
    const result = switchTaskSchema.safeParse({ taskId: "../etc/passwd" });

    expect(result.success).toBe(false);
  });

  it("rejects a missing taskId", () => {
    const result = switchTaskSchema.safeParse({});

    expect(result.success).toBe(false);
  });

  it("rejects an unknown field", () => {
    const result = switchTaskSchema.safeParse({
      taskId: TASK_ID_A,
      notAField: "oops",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(
        result.error.issues.some((issue) => issue.code === "unrecognized_keys"),
      ).toBe(true);
    }
  });
});

describe("extendSessionSchema", () => {
  it("accepts a valid plannedMin", () => {
    const result = extendSessionSchema.safeParse({ plannedMin: 90 });

    expect(result.success).toBe(true);
    expect(result.data).toEqual({ plannedMin: 90 });
  });

  it("rejects plannedMin of 0", () => {
    const result = extendSessionSchema.safeParse({ plannedMin: 0 });

    expect(result.success).toBe(false);
  });

  it("rejects a negative plannedMin", () => {
    const result = extendSessionSchema.safeParse({ plannedMin: -5 });

    expect(result.success).toBe(false);
  });

  it("rejects a plannedMin over the 600 cap", () => {
    const result = extendSessionSchema.safeParse({ plannedMin: 601 });

    expect(result.success).toBe(false);
  });

  it("rejects a non-integer plannedMin", () => {
    const result = extendSessionSchema.safeParse({ plannedMin: 25.5 });

    expect(result.success).toBe(false);
  });

  it("rejects an unknown field", () => {
    const result = extendSessionSchema.safeParse({
      plannedMin: 90,
      notAField: "oops",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(
        result.error.issues.some((issue) => issue.code === "unrecognized_keys"),
      ).toBe(true);
    }
  });
});

describe("endSessionSchema", () => {
  it("accepts a single-task payload without a note", () => {
    const result = endSessionSchema.safeParse({
      tasks: [{ taskId: TASK_ID_A, outcome: "DONE" }],
    });

    expect(result.success).toBe(true);
    expect(result.data).toEqual({
      tasks: [{ taskId: TASK_ID_A, outcome: "DONE" }],
    });
  });

  it("accepts a single-task payload with a note", () => {
    const result = endSessionSchema.safeParse({
      tasks: [
        { taskId: TASK_ID_A, outcome: "PARTIAL", note: "Blocked on review" },
      ],
    });

    expect(result.success).toBe(true);
    expect(result.data).toEqual({
      tasks: [
        { taskId: TASK_ID_A, outcome: "PARTIAL", note: "Blocked on review" },
      ],
    });
  });

  it("trims whitespace from the note", () => {
    const result = endSessionSchema.safeParse({
      tasks: [{ taskId: TASK_ID_A, outcome: "DONE", note: "  all good  " }],
    });

    expect(result.success).toBe(true);
    expect(result.data?.tasks[0]?.note).toBe("all good");
  });

  it("accepts a note at exactly the 2000 character max", () => {
    const result = endSessionSchema.safeParse({
      tasks: [{ taskId: TASK_ID_A, outcome: "DONE", note: "a".repeat(2000) }],
    });

    expect(result.success).toBe(true);
  });

  it("rejects a note over the 2000 character max", () => {
    const result = endSessionSchema.safeParse({
      tasks: [{ taskId: TASK_ID_A, outcome: "DONE", note: "a".repeat(2001) }],
    });

    expect(result.success).toBe(false);
  });

  it("rejects a whitespace-only note rather than storing it as an empty string", () => {
    const result = endSessionSchema.safeParse({
      tasks: [{ taskId: TASK_ID_A, outcome: "DONE", note: "   " }],
    });

    expect(result.success).toBe(false);
  });

  it("rejects an invalid outcome", () => {
    const result = endSessionSchema.safeParse({
      tasks: [{ taskId: TASK_ID_A, outcome: "BOGUS" }],
    });

    expect(result.success).toBe(false);
  });

  it("rejects a missing outcome", () => {
    const result = endSessionSchema.safeParse({
      tasks: [{ taskId: TASK_ID_A }],
    });

    expect(result.success).toBe(false);
  });

  it("rejects duplicate taskIds across tasks, filed under the tasks field", () => {
    const result = endSessionSchema.safeParse({
      tasks: [
        { taskId: TASK_ID_A, outcome: "DONE" },
        { taskId: TASK_ID_A, outcome: "PARTIAL" },
      ],
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      const issue = result.error.issues.find(
        (issue) => issue.message === "Each task may appear only once",
      );
      expect(issue).toBeDefined();
      expect(issue?.path).toEqual(["tasks"]);
    }
  });

  it("rejects an empty tasks array", () => {
    const result = endSessionSchema.safeParse({ tasks: [] });

    expect(result.success).toBe(false);
  });

  it("accepts a tasks array at exactly the 20 element max", () => {
    const tasks = Array.from({ length: 20 }, (_, i) => ({
      taskId: `task-${i}`,
      outcome: "DONE",
    }));
    const result = endSessionSchema.safeParse({ tasks });

    expect(result.success).toBe(true);
  });

  it("rejects a tasks array over the 20 element max", () => {
    const tasks = Array.from({ length: 21 }, (_, i) => ({
      taskId: `task-${i}`,
      outcome: "DONE",
    }));
    const result = endSessionSchema.safeParse({ tasks });

    expect(result.success).toBe(false);
  });

  it("rejects an unknown key nested inside a task entry", () => {
    const result = endSessionSchema.safeParse({
      tasks: [{ taskId: TASK_ID_A, outcome: "DONE", notAField: "oops" }],
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(
        result.error.issues.some((issue) => issue.code === "unrecognized_keys"),
      ).toBe(true);
    }
  });
});

describe("sessionIdParamsSchema", () => {
  it("accepts a valid id", () => {
    const result = sessionIdParamsSchema.safeParse({ id: TASK_ID_A });

    expect(result.success).toBe(true);
    expect(result.data).toEqual({ id: TASK_ID_A });
  });

  it("rejects a garbage id", () => {
    const result = sessionIdParamsSchema.safeParse({ id: "../etc/passwd" });

    expect(result.success).toBe(false);
  });
});
