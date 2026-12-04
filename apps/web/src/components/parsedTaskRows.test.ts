import type { ParsedTask } from "@mise/shared";
import { describe, expect, it } from "vitest";

import {
  BULK_TOO_MANY_ERROR,
  BULK_UNMAPPED_ERROR,
  emptyRow,
  parseBulkFieldErrors,
  rowFromParsed,
  toCreateInput,
  type ParsedRow,
} from "./parsedTaskRows";

/** A parsed task as the dump route returns it; override what the test is about. */
function parsed(overrides: Partial<ParsedTask> = {}): ParsedTask {
  return {
    title: "Sharpen knives",
    project: null,
    estimateMin: null,
    priority: 2,
    dueAt: null,
    ...overrides,
  };
}

/** A row as the table holds it; override what the test is about. */
function row(overrides: Partial<ParsedRow> = {}): ParsedRow {
  return { ...emptyRow(), title: "Sharpen knives", ...overrides };
}

/** What a `datetime-local` input takes: minute precision, no zone. */
const LOCAL_INPUT_SHAPE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;

describe("rowFromParsed", () => {
  it("maps every field to the string its input binds to", () => {
    expect(
      rowFromParsed(
        parsed({
          title: "Sharpen knives",
          project: "Kitchen",
          estimateMin: 25,
          priority: 1,
        }),
      ),
    ).toMatchObject({
      title: "Sharpen knives",
      project: "Kitchen",
      estimate: "25",
      priority: "1",
      due: "",
    });
  });

  it("turns every absent field into an empty string, never a null", () => {
    const mapped = rowFromParsed(parsed());

    // An input bound to `null` is React's "uncontrolled" warning and a field
    // the user cannot clear; every slot has to be a string.
    expect(mapped).toMatchObject({ project: "", estimate: "", due: "" });
    expect(
      Object.values(mapped).every((value) => typeof value === "string"),
    ).toBe(true);
  });

  it("keeps a zero estimate rather than reading it as absent", () => {
    expect(rowFromParsed(parsed({ estimateMin: 0 })).estimate).toBe("0");
  });

  it("renders dueAt as the local instant, not the UTC wall clock", () => {
    const dueAt = "2026-12-05T14:30:00.000Z";

    const { due } = rowFromParsed(parsed({ dueAt }));

    // Asserted as a round trip rather than against a fixed string: the local
    // zone is the test runner's, and what matters is that the input shows the
    // same instant the server sent, to the minute the field can hold.
    expect(due).toMatch(LOCAL_INPUT_SHAPE);
    expect(new Date(due).getTime()).toBe(Date.parse(dueAt));
  });

  it("gives every row its own key", () => {
    const keys = [
      rowFromParsed(parsed()).key,
      rowFromParsed(parsed()).key,
      emptyRow().key,
    ];

    // Two parsed rows can be identical in every field; the key is what React
    // and the error mapping tell them apart by.
    expect(new Set(keys).size).toBe(3);
  });
});

describe("emptyRow", () => {
  it("starts blank at the schema's default priority", () => {
    expect(emptyRow()).toMatchObject({
      title: "",
      project: "",
      estimate: "",
      priority: "2",
      due: "",
    });
  });

  it("gives every added row its own key", () => {
    expect(emptyRow().key).not.toBe(emptyRow().key);
  });
});

describe("toCreateInput", () => {
  it("drops an empty optional field rather than sending null", () => {
    const input = toCreateInput(row());

    // `project`, `estimateMin` and `dueAt` are optional on `CreateTaskInput`,
    // not nullable: a `null` would be refused by the bulk route's validator.
    expect(input).toEqual({ title: "Sharpen knives", priority: 2 });
    expect(input).not.toHaveProperty("project");
    expect(input).not.toHaveProperty("estimateMin");
    expect(input).not.toHaveProperty("dueAt");
  });

  it("sends every field the row has, as the payload's own types", () => {
    const input = toCreateInput(
      row({ project: "Kitchen", estimate: "25", priority: "1" }),
    );

    expect(input).toEqual({
      title: "Sharpen knives",
      project: "Kitchen",
      estimateMin: 25,
      priority: 1,
    });
  });

  it("trims the title and the project", () => {
    expect(
      toCreateInput(
        row({ title: "  Sharpen knives  ", project: "  Kitchen  " }),
      ),
    ).toEqual({ title: "Sharpen knives", project: "Kitchen", priority: 2 });
  });

  it("drops a project that is only whitespace", () => {
    expect(toCreateInput(row({ project: "   " }))).toEqual({
      title: "Sharpen knives",
      priority: 2,
    });
  });

  it("sends an empty title through for the server to refuse", () => {
    // What a blank title is worth is the bulk route's call: refusing it here
    // would be a second, quieter rule the server never agreed to.
    expect(toCreateInput(row({ title: "   " }))).toEqual({
      title: "",
      priority: 2,
    });
  });

  it("converts a valid due value to the ISO instant it stands for", () => {
    const input = toCreateInput(row({ due: "2026-12-05T14:30" }));

    expect(input?.dueAt).toBe(new Date("2026-12-05T14:30").toISOString());
    // The field is local time; the payload is always UTC.
    expect(input?.dueAt).toMatch(/Z$/);
  });

  it("round-trips an instant through the row and back unchanged", () => {
    const dueAt = "2026-12-05T14:30:00.000Z";

    expect(toCreateInput(rowFromParsed(parsed({ dueAt })))?.dueAt).toBe(dueAt);
  });

  it("refuses the row when its due value is not a real date", () => {
    // `toISOString` throws on an out-of-range value a `datetime-local` input
    // can still hand over, which would lose the whole batch.
    expect(toCreateInput(row({ due: "9999999-01-01T00:00" }))).toBeNull();
    expect(toCreateInput(row({ due: "not a date" }))).toBeNull();
    expect(toCreateInput(row({ due: "2026-13-45T99:99" }))).toBeNull();
  });
});

describe("parseBulkFieldErrors", () => {
  it("files an item's field error under its index, with no banner", () => {
    expect(
      parseBulkFieldErrors({ "tasks[2].title": "Title is required" }),
    ).toEqual({ byIndex: { 2: { title: "Title is required" } } });
  });

  it("keeps every message for one row", () => {
    expect(
      parseBulkFieldErrors({
        "tasks[0].title": "Title is required",
        "tasks[0].estimateMin": "Must be a positive whole number",
      }),
    ).toEqual({
      byIndex: {
        0: {
          title: "Title is required",
          estimateMin: "Must be a positive whole number",
        },
      },
    });
  });

  it("files errors for different rows separately", () => {
    const { byIndex, banner } = parseBulkFieldErrors({
      "tasks[0].title": "Title is required",
      "tasks[3].dueAt": "Must be an ISO date-time",
    });

    expect(byIndex).toEqual({
      0: { title: "Title is required" },
      3: { dueAt: "Must be an ISO date-time" },
    });
    expect(banner).toBeUndefined();
  });

  it("reads a double-digit index, not just the first ten rows", () => {
    expect(
      parseBulkFieldErrors({ "tasks[12].estimateMin": "Too long" }).byIndex,
    ).toEqual({ 12: { estimateMin: "Too long" } });
  });

  it("banners a message about the array itself in its own words", () => {
    // The list's length is the problem, not anything in the rows: telling the
    // user to check them for something incomplete would send them hunting.
    expect(parseBulkFieldErrors({ tasks: "At most 50 tasks" })).toEqual({
      byIndex: {},
      banner: BULK_TOO_MANY_ERROR,
    });
  });

  it("banners the validator's root key", () => {
    expect(
      parseBulkFieldErrors({ _root: "Something about the whole payload" }),
    ).toEqual({ byIndex: {}, banner: BULK_UNMAPPED_ERROR });
  });

  it("banners an item field no input renders", () => {
    // An unknown key the item schema rejected: filing it would hide it, since
    // no row has a slot to show it in.
    expect(
      parseBulkFieldErrors({ "tasks[1].status": "Unrecognized key" }),
    ).toEqual({ byIndex: {}, banner: BULK_UNMAPPED_ERROR });
  });

  it("banners a path it cannot read", () => {
    for (const path of [
      "tasks[x].title",
      "tasks.0.title",
      "tasks[].title",
      "tasks[0]",
      "title",
      "",
    ]) {
      expect(parseBulkFieldErrors({ [path]: "Nope" })).toEqual({
        byIndex: {},
        banner: BULK_UNMAPPED_ERROR,
      });
    }
  });

  it("does both when one response mixes the two", () => {
    // The mappable error still reaches its row, and the one that cannot be
    // pointed at still gets said out loud.
    expect(
      parseBulkFieldErrors({
        "tasks[1].title": "Title is required",
        tasks: "At most 50 tasks",
      }),
    ).toEqual({
      byIndex: { 1: { title: "Title is required" } },
      banner: BULK_TOO_MANY_ERROR,
    });
  });

  it("has nothing to say about an empty record", () => {
    expect(parseBulkFieldErrors({})).toEqual({ byIndex: {} });
  });
});
