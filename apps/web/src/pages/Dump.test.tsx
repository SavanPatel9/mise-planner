import type { ParsedTask, Task } from "@mise/shared";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Dump, type DumpState } from "./Dump";

const PARSE_PATH = "/api/dump/parse";
const BULK_PATH = "/api/tasks/bulk";

/** Keyed by method as well as path, like the tasks harness. */
const PARSE = `POST ${PARSE_PATH}`;
const BULK = `POST ${BULK_PATH}`;

const fetchMock = vi.fn<typeof fetch>();

/** A handler per `METHOD /api/...`; anything unrouted is a test bug, not a 404. */
type Routes = Record<string, () => Promise<Response>>;

function route(routes: Routes): void {
  fetchMock.mockImplementation((input, init) => {
    const path = new URL(String(input), window.location.origin).pathname;
    const key = `${init?.method ?? "GET"} ${path}`;
    const handler = routes[key];
    if (handler === undefined) {
      return Promise.reject(new Error(`unrouted fetch: ${key}`));
    }

    return handler();
  });
}

function json(status: number, body: unknown): () => Promise<Response> {
  return () =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      }),
    );
}

const ok = (body: unknown) => json(200, body);

/** A request that never reaches the server: what `fetch` itself rejects with. */
const offline = (): Promise<Response> =>
  Promise.reject(new TypeError("Failed to fetch"));

/** Lets a test hold a request in flight and assert the in-flight state. */
function deferred(): {
  promise: Promise<Response>;
  resolve: (value: Response) => void;
} {
  let resolve!: (value: Response) => void;
  const promise = new Promise<Response>((r) => {
    resolve = r;
  });

  return { promise, resolve };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** A parsed task as `POST /api/dump/parse` returns it. */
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

/** A stored row as `POST /api/tasks/bulk` returns it. */
function task(overrides: Partial<Task>): Task {
  return {
    id: "t1",
    title: "Sharpen knives",
    project: null,
    estimateMin: null,
    priority: 2,
    dueAt: null,
    status: "TODO",
    source: "DUMP",
    deferCount: 0,
    createdAt: "2026-12-02T08:00:00.000Z",
    updatedAt: "2026-12-02T08:00:00.000Z",
    ...overrides,
  };
}

const dumpBox = () => screen.getByRole("textbox", { name: "Brain dump" });
const parseButton = () => screen.getByRole("button", { name: "Parse" });
/** Matches both spellings of the one control: "Save 2 tasks" and "Saving…". */
const saveButton = () => screen.getByRole("button", { name: /^sav/i });
const addButton = () => screen.getByRole("button", { name: "Add task" });

/** Row controls are named by 1-based position, as a screen reader hears them. */
const titleInput = (n: number) =>
  screen.getByRole("textbox", { name: `Title, task ${String(n)}` });
const projectInput = (n: number) =>
  screen.getByRole("textbox", { name: `Project, task ${String(n)}` });
const estimateInput = (n: number) =>
  screen.getByRole("spinbutton", { name: `Estimate (min), task ${String(n)}` });
const prioritySelect = (n: number) =>
  screen.getByRole("combobox", { name: `Priority, task ${String(n)}` });
/** `datetime-local` has no ARIA role, so this one is found by its label. */
const dueInput = (n: number) =>
  screen.getByLabelText(`Due, task ${String(n)}`) as HTMLInputElement;
const removeButton = (n: number) =>
  screen.getByRole("button", { name: `Remove task ${String(n)}` });

/** Titles of the rows on screen, in document order. */
const rowTitles = () =>
  screen
    .getAllByRole("textbox")
    .filter((box) => box.getAttribute("aria-label")?.startsWith("Title,"))
    .map((box) => (box as HTMLInputElement).value);

/** Every request this test issued matching `method` + `path`, in order. */
const callsTo = (method: string, path: string) =>
  fetchMock.mock.calls.filter(
    ([input, init]) =>
      String(input) === path && (init?.method ?? "GET") === method,
  );

/** The body of the one bulk request this test issued, parsed. */
function bulkBody(): unknown {
  const calls = callsTo("POST", BULK_PATH);
  expect(calls).toHaveLength(1);
  return JSON.parse(String(calls[0]?.[1]?.body));
}

/**
 * The shell's own state, so edits, parses and in-flight flags actually stick:
 * this screen holds none of its own (`AppShell` holds all of it), and a static
 * prop would quietly make every edit test pass by never re-rendering.
 */
function DumpHost({ onSaved }: { onSaved: () => void }) {
  const [state, setState] = useState<DumpState>({
    text: "",
    rows: [],
    parsing: false,
    saving: false,
    error: null,
    nothingParsed: false,
    parsed: false,
    rowErrors: {},
  });

  return <Dump state={state} onStateChange={setState} onSaved={onSaved} />;
}

function renderDump(): { onSaved: ReturnType<typeof vi.fn> } {
  const onSaved = vi.fn();
  render(<DumpHost onSaved={onSaved} />);

  return { onSaved };
}

/** Types a dump, parses it with whatever `PARSE` is routed to, waits for rows. */
async function parseRows(text = "sharpen the knives") {
  const handles = renderDump();
  fireEvent.change(dumpBox(), { target: { value: text } });
  fireEvent.click(parseButton());
  await screen.findByRole("heading", { name: /review/i });

  return handles;
}

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  fetchMock.mockReset();
});

describe("Dump capture box", () => {
  it("counts the trimmed dump and spends no request on an empty one", () => {
    route({});
    renderDump();

    expect(screen.getByText("0 / 10,000 characters")).toBeInTheDocument();
    expect(parseButton()).toBeDisabled();

    // Whitespace is not a dump: the count the server measures is the trimmed
    // one, so a box full of newlines stays unparseable.
    fireEvent.change(dumpBox(), { target: { value: "   \n  " } });
    expect(screen.getByText("0 / 10,000 characters")).toBeInTheDocument();
    expect(parseButton()).toBeDisabled();

    fireEvent.click(parseButton());
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses a dump past the cap in place, without a round trip", () => {
    route({});
    renderDump();

    fireEvent.change(dumpBox(), { target: { value: "a".repeat(10_001) } });

    expect(screen.getByText("10,001 / 10,000 characters")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(
      /trim it to 10,000 characters/i,
    );
    expect(dumpBox()).toHaveAttribute("aria-invalid", "true");
    expect(parseButton()).toBeDisabled();

    fireEvent.click(parseButton());
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("accepts a dump exactly at the cap", () => {
    route({});
    renderDump();

    fireEvent.change(dumpBox(), { target: { value: "a".repeat(10_000) } });

    // The ceiling is inclusive on the server; an off-by-one here would refuse
    // a dump it would have accepted.
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(parseButton()).toBeEnabled();
  });
});

describe("Dump parse", () => {
  it("renders an editable row per parsed task, dates included", async () => {
    const dueAt = "2026-12-05T14:30:00.000Z";
    route({
      [PARSE]: ok({
        tasks: [
          parsed({
            title: "Sharpen knives",
            project: "Kitchen",
            estimateMin: 25,
            priority: 1,
            dueAt,
          }),
          parsed({ title: "Call the landlord" }),
        ],
      }),
    });
    await parseRows();

    expect(titleInput(1)).toHaveValue("Sharpen knives");
    expect(projectInput(1)).toHaveValue("Kitchen");
    expect(estimateInput(1)).toHaveValue(25);
    expect(prioritySelect(1)).toHaveValue("1");
    // The ISO instant, shown as the local wall clock the field holds — asserted
    // as a round trip because the runner's zone is not fixed.
    expect(new Date(dueInput(1).value).getTime()).toBe(Date.parse(dueAt));

    expect(titleInput(2)).toHaveValue("Call the landlord");
    expect(projectInput(2)).toHaveValue("");
    expect(dueInput(2)).toHaveValue("");
    expect(
      screen.getByRole("heading", { name: /review \(2\)/i }),
    ).toBeInTheDocument();

    expect(fetchMock).toHaveBeenCalledWith(
      PARSE_PATH,
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ text: "sharpen the knives" }),
      }),
    );
  });

  it("sends the trimmed dump, not the box's whitespace", async () => {
    route({ [PARSE]: ok({ tasks: [parsed()] }) });
    await parseRows("  sharpen the knives\n ");

    expect(fetchMock).toHaveBeenCalledWith(
      PARSE_PATH,
      expect.objectContaining({
        body: JSON.stringify({ text: "sharpen the knives" }),
      }),
    );
  });

  it("keeps the dump and offers a retry when the parse fails", async () => {
    route({ [PARSE]: json(500, { error: "Internal error" }) });
    renderDump();

    fireEvent.change(dumpBox(), { target: { value: "sharpen the knives" } });
    fireEvent.click(parseButton());

    expect(await screen.findByRole("alert")).toHaveTextContent(
      /couldn't read that dump/i,
    );
    // Re-typing a morning is not a retry anyone should be asked for.
    expect(dumpBox()).toHaveValue("sharpen the knives");
    expect(parseButton()).toBeEnabled();
  });

  it("uses the same line when the parse never reaches the server", async () => {
    route({ [PARSE]: offline });
    renderDump();

    fireEvent.change(dumpBox(), { target: { value: "sharpen the knives" } });
    fireEvent.click(parseButton());

    expect(await screen.findByRole("alert")).toHaveTextContent(
      /couldn't read that dump/i,
    );
    expect(dumpBox()).toHaveValue("sharpen the knives");
  });

  it("explains a rate-limited parse as something waiting fixes", async () => {
    route({ [PARSE]: json(429, { error: "Too many requests" }) });
    renderDump();

    fireEvent.change(dumpBox(), { target: { value: "sharpen the knives" } });
    fireEvent.click(parseButton());

    // The parse budget refills in minutes, and the copy has to say so rather
    // than blame the dump.
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/give it a few minutes/i);
    expect(alert).not.toHaveTextContent(/too many requests/i);
    expect(dumpBox()).toHaveValue("sharpen the knives");
  });

  it("says so when the parse found nothing, and offers a row by hand", async () => {
    route({ [PARSE]: ok({ tasks: [] }) });
    renderDump();

    fireEvent.change(dumpBox(), { target: { value: "mmm" } });
    fireEvent.click(parseButton());

    // An empty answer is easy to miss: it is a notice, not an alert, and the
    // review section still appears so "Add task" is reachable.
    expect(
      await screen.findByText(/no tasks came out of that dump/i),
    ).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(addButton()).toBeEnabled();
  });

  it("holds everything still while the parse is out, and spends one request", async () => {
    const parse = deferred();
    route({ [PARSE]: () => parse.promise });
    renderDump();

    fireEvent.change(dumpBox(), { target: { value: "sharpen the knives" } });
    fireEvent.click(parseButton());

    const parsing = screen.getByRole("button", { name: "Parsing…" });
    expect(parsing).toBeDisabled();
    expect(dumpBox()).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent(/reading your dump/i);

    // A Claude call takes seconds; an impatient second click must not buy a
    // second one of them.
    fireEvent.click(parsing);
    expect(callsTo("POST", PARSE_PATH)).toHaveLength(1);

    await act(async () => {
      parse.resolve(jsonResponse(200, { tasks: [parsed()] }));
      await parse.promise;
    });

    expect(titleInput(1)).toHaveValue("Sharpen knives");
    expect(parseButton()).toBeEnabled();
    expect(callsTo("POST", PARSE_PATH)).toHaveLength(1);
  });
});

describe("Dump review and save", () => {
  it("saves the rows as edited, with removals applied and empty fields dropped", async () => {
    route({
      [PARSE]: ok({
        tasks: [
          parsed({ title: "Sharpen knives", project: "Kitchen" }),
          parsed({ title: "Call landlord", estimateMin: 15 }),
          parsed({ title: "Not a task at all" }),
        ],
      }),
      [BULK]: json(201, { tasks: [task({ id: "t1" }), task({ id: "t2" })] }),
    });
    await parseRows();

    fireEvent.change(titleInput(1), {
      target: { value: "Sharpen all knives" },
    });
    // Clearing a field means "nothing here", which is an absent key, not null.
    fireEvent.change(projectInput(1), { target: { value: "" } });
    fireEvent.change(estimateInput(2), { target: { value: "" } });
    fireEvent.change(prioritySelect(2), { target: { value: "3" } });
    fireEvent.click(removeButton(3));

    expect(rowTitles()).toEqual(["Sharpen all knives", "Call landlord"]);
    fireEvent.click(saveButton());

    await act(async () => {
      await Promise.resolve();
    });

    expect(bulkBody()).toEqual({
      tasks: [
        { title: "Sharpen all knives", priority: 2 },
        { title: "Call landlord", priority: 3 },
      ],
    });
  });

  it("includes a row added by hand", async () => {
    route({
      [PARSE]: ok({ tasks: [parsed({ title: "Sharpen knives" })] }),
      [BULK]: json(201, { tasks: [task({})] }),
    });
    await parseRows();

    fireEvent.click(addButton());
    fireEvent.change(titleInput(2), { target: { value: "Call landlord" } });
    fireEvent.change(estimateInput(2), { target: { value: "15" } });

    expect(saveButton()).toHaveAccessibleName("Save 2 tasks");
    fireEvent.click(saveButton());

    await act(async () => {
      await Promise.resolve();
    });

    expect(bulkBody()).toEqual({
      tasks: [
        { title: "Sharpen knives", priority: 2 },
        { title: "Call landlord", estimateMin: 15, priority: 2 },
      ],
    });
  });

  it("keeps the review section after the last row is removed", async () => {
    route({ [PARSE]: ok({ tasks: [parsed()] }) });
    await parseRows();

    fireEvent.click(removeButton(1));

    // One Remove too many must not take "Add task" off the screen with it: a
    // second Claude call is the only other way back to a row.
    expect(
      screen.getByRole("heading", { name: /review \(0\)/i }),
    ).toBeInTheDocument();
    expect(saveButton()).toBeDisabled();
    expect(addButton()).toBeEnabled();

    fireEvent.click(addButton());

    expect(titleInput(1)).toHaveValue("");
    expect(saveButton()).toHaveAccessibleName("Save 1 task");
    expect(callsTo("POST", PARSE_PATH)).toHaveLength(1);
  });

  it("hands the morning over once the batch is stored", async () => {
    route({
      [PARSE]: ok({ tasks: [parsed()] }),
      [BULK]: json(201, { tasks: [task({})] }),
    });
    const { onSaved } = await parseRows();

    fireEvent.click(saveButton());

    await act(async () => {
      await Promise.resolve();
    });

    // Clearing the draft and leaving for the task list is the shell's job;
    // this screen's part is saying the batch landed.
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it("marks only the row the server refused, and keeps every edit", async () => {
    route({
      [PARSE]: ok({
        tasks: [
          parsed({ title: "Sharpen knives" }),
          parsed({ title: "Call landlord" }),
        ],
      }),
      [BULK]: json(400, {
        error: "Validation failed",
        fields: { "tasks[1].title": "Title is required" },
      }),
    });
    const { onSaved } = await parseRows();

    fireEvent.change(projectInput(1), { target: { value: "Kitchen" } });
    fireEvent.change(titleInput(2), { target: { value: "  " } });
    fireEvent.click(saveButton());

    expect(await screen.findByText("Title is required")).toBeInTheDocument();
    expect(titleInput(2)).toHaveAttribute("aria-invalid", "true");
    expect(titleInput(1)).toHaveAttribute("aria-invalid", "false");
    // Nothing was written, so nothing may be dropped: the batch is still the
    // user's to correct, edits and all.
    expect(projectInput(1)).toHaveValue("Kitchen");
    expect(titleInput(2)).toHaveValue("  ");
    expect(rowTitles()).toHaveLength(2);
    expect(onSaved).not.toHaveBeenCalled();
    // The server's own message says nothing a user could act on.
    expect(screen.queryByText(/validation failed/i)).not.toBeInTheDocument();
  });

  it("clears a row's message once that field is edited", async () => {
    route({
      [PARSE]: ok({ tasks: [parsed({ title: "Sharpen knives" })] }),
      [BULK]: json(400, {
        error: "Validation failed",
        fields: { "tasks[0].estimateMin": "Must be a positive whole number" },
      }),
    });
    await parseRows();

    fireEvent.change(estimateInput(1), { target: { value: "0" } });
    fireEvent.click(saveButton());
    expect(
      await screen.findByText("Must be a positive whole number"),
    ).toBeInTheDocument();

    fireEvent.change(estimateInput(1), { target: { value: "25" } });

    // The message described the value that is no longer there.
    expect(
      screen.queryByText("Must be a positive whole number"),
    ).not.toBeInTheDocument();
    expect(estimateInput(1)).toHaveAttribute("aria-invalid", "false");
  });

  it("banners a refusal naming a row that was never submitted", async () => {
    route({
      [PARSE]: ok({ tasks: [parsed(), parsed({ title: "Call landlord" })] }),
      [BULK]: json(400, {
        error: "Validation failed",
        fields: { "tasks[7].title": "Title is required" },
      }),
    });
    await parseRows();

    fireEvent.click(saveButton());

    // There is no seventh row to mark, and a save that looked like it did
    // nothing would be the worst possible answer.
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /check the list for anything incomplete/i,
    );
    expect(titleInput(1)).toHaveAttribute("aria-invalid", "false");
    expect(titleInput(2)).toHaveAttribute("aria-invalid", "false");
    expect(screen.queryByText("Title is required")).not.toBeInTheDocument();
    expect(screen.queryByText(/validation failed/i)).not.toBeInTheDocument();
  });

  it("says the list is too long when the refusal names the array itself", async () => {
    route({
      [PARSE]: ok({ tasks: [parsed()] }),
      [BULK]: json(400, {
        error: "Validation failed",
        fields: { tasks: "Too big: expected array to have <=50 items" },
      }),
    });
    await parseRows();

    fireEvent.click(saveButton());

    // The rows are all fine — there are too many of them. The generic line
    // would send the user hunting through them for nothing.
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/more than one batch can hold/i);
    expect(alert).toHaveTextContent(/50 or fewer/i);
    expect(alert).not.toHaveTextContent(/anything incomplete/i);
    expect(titleInput(1)).toHaveAttribute("aria-invalid", "false");
  });

  it("keeps the batch and explains a save that failed outright", async () => {
    route({
      [PARSE]: ok({ tasks: [parsed({ title: "Sharpen knives" })] }),
      [BULK]: json(500, { error: "Internal error" }),
    });
    const { onSaved } = await parseRows();

    fireEvent.click(saveButton());

    expect(await screen.findByRole("alert")).toHaveTextContent(
      /couldn't save these tasks\. please try again/i,
    );
    expect(titleInput(1)).toHaveValue("Sharpen knives");
    expect(saveButton()).toBeEnabled();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("explains a rate-limited save in its own words", async () => {
    route({
      [PARSE]: ok({ tasks: [parsed()] }),
      [BULK]: json(429, { error: "Too many requests" }),
    });
    await parseRows();

    fireEvent.click(saveButton());

    // The app-wide limiter refills in seconds, unlike the parse budget.
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /give it a moment/i,
    );
  });

  it("freezes the table while the save is out, and spends one request", async () => {
    const save = deferred();
    route({
      [PARSE]: ok({ tasks: [parsed()] }),
      [BULK]: () => save.promise,
    });
    const { onSaved } = await parseRows();

    fireEvent.click(saveButton());

    // Every control sits still: the index the server refuses by is the order
    // the rows were sent in, which an edit mid-flight would invalidate.
    const saving = saveButton();
    expect(saving).toHaveAccessibleName("Saving…");
    expect(saving).toBeDisabled();
    expect(titleInput(1)).toBeDisabled();
    expect(prioritySelect(1)).toBeDisabled();
    expect(removeButton(1)).toBeDisabled();
    expect(addButton()).toBeDisabled();
    expect(dumpBox()).toBeDisabled();
    expect(parseButton()).toBeDisabled();

    fireEvent.click(saving);
    expect(callsTo("POST", BULK_PATH)).toHaveLength(1);

    await act(async () => {
      save.resolve(jsonResponse(201, { tasks: [task({})] }));
      await save.promise;
    });

    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(callsTo("POST", BULK_PATH)).toHaveLength(1);
  });

  it("refuses to send the batch while a row's due date is unreal", async () => {
    route({
      [PARSE]: ok({ tasks: [parsed(), parsed({ title: "Call landlord" })] }),
      [BULK]: json(201, { tasks: [task({})] }),
    });
    await parseRows();

    fireEvent.change(dueInput(2), { target: { value: "9999999-01-01T00:00" } });
    fireEvent.click(saveButton());

    // All-or-nothing on the server too: sending the batch without the bad row
    // would silently save the rest.
    expect(
      await screen.findByText(/enter a valid date and time/i),
    ).toBeInTheDocument();
    expect(dueInput(2)).toHaveAttribute("aria-invalid", "true");
    expect(dueInput(1)).toHaveAttribute("aria-invalid", "false");
    expect(callsTo("POST", BULK_PATH)).toHaveLength(0);
  });
});
