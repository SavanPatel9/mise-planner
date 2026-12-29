import type {
  ActiveSessionDto,
  BusyIntervalDto,
  DayPlanDto,
  PlanBlockDto,
  Task,
} from "@mise/shared";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Plan } from "./Plan";

const PLAN_TODAY = "/api/plan/today";
const BLOCKS = "/api/plan/blocks";
const SESSIONS = "/api/sessions";

/**
 * Keyed by method as well as path, like the tasks harness: this screen reads
 * and writes the same path, and the answers are never the same.
 */
const READ_PLAN = `GET ${PLAN_TODAY}`;
const MAKE_PLAN = `POST ${PLAN_TODAY}`;
const blockKey = (id: string) => `PATCH ${BLOCKS}/${id}`;
const START = `POST ${SESSIONS}`;
const ACTIVE = `GET ${SESSIONS}/active`;

/** The day every fixture sits on, as the API renders `DailyPlan.date`. */
const DAY = "2026-12-09";

/**
 * A local-time instant on `DAY`. Built from the parts rather than written as a
 * `Z` string, because the screen renders and edits times in the browser's own
 * zone: `at(9)` is 09:00 on the clock wherever this runs, which is what the
 * time inputs and the rendered ranges are asserted against.
 *
 * Morning hours throughout, so the digits a range renders ("9:00", "10:30")
 * read the same in a 12- and a 24-hour locale.
 */
const at = (hour: number, minute = 0): string =>
  new Date(2026, 11, 9, hour, minute).toISOString();

/** Note the typographic quotes: `&ldquo;` is what the labels render. */
const startLabel = (title: string) => `Start time for “${title}”`;
const endLabel = (title: string) => `End time for “${title}”`;
const saveLabel = (title: string) => `Save times for “${title}”`;
const startSessionLabel = (title: string) => `Start session on “${title}”`;

/** Note the typographic apostrophe: `&rsquo;` is what the heading renders. */
const overflowHeading = (count: number) =>
  `Didn’t fit today (${String(count)})`;

const NOT_PLANNED = /your day isn't planned yet/i;
const PLANNING_NOTICE =
  "Reading your calendar and fitting your day — this takes a few seconds.";
const REPLACE_NOTE =
  "Re-planning replaces the blocks below with a fresh fit against your calendar.";
const PLAN_RATE_LIMITED =
  "That's as many plans as this stretch allows — give it a few minutes and try again.";
const RATE_LIMITED =
  "Too many requests right now — give it a moment and try again.";
const LOAD_FAILED = "Couldn't load your plan. Please reload the page.";
const PLAN_FAILED = "Couldn't plan your day. Please try again.";
const SAVE_FAILED = "Couldn't save that time. Please try again.";
const START_FAILED = "Couldn't start the session. Please try again.";
const SESSION_RUNNING =
  "A session is already running. Finish that one before starting another.";
const TASK_CLOSED = "That task is already closed, so it can't be started.";
const END_BEFORE_START = "End time must be after the start time.";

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
const noContent = () => Promise.resolve(new Response(null, { status: 204 }));

/** Answers a route's calls in turn, repeating the last answer after that. */
function inTurn(
  ...answers: (() => Promise<Response>)[]
): () => Promise<Response> {
  let call = 0;

  return () => {
    const answer = answers[Math.min(call, answers.length - 1)];
    call += 1;
    if (answer === undefined) {
      throw new Error("no answer given for this route");
    }

    return answer();
  };
}

/** A request that never reaches the server: what `fetch` itself rejects with. */
const offline = (): Promise<Response> =>
  Promise.reject(new TypeError("Failed to fetch"));

/** Lets a test hold a request in flight and assert the optimistic state. */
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

/** One block as the API returns it; override what the test is about. */
function block(overrides: Partial<PlanBlockDto> = {}): PlanBlockDto {
  return {
    id: "b1",
    taskId: "t1",
    title: "Write spec",
    project: "Mise",
    estimateMin: 60,
    priority: 2,
    status: "TODO",
    scheduledStart: at(9),
    scheduledEnd: at(10),
    sortOrder: 0,
    ...overrides,
  };
}

/** An open task row, for the overflow list. */
function task(overrides: Partial<Task> = {}): Task {
  return {
    id: "t9",
    title: "Call the landlord",
    project: null,
    estimateMin: null,
    priority: 2,
    dueAt: null,
    status: "TODO",
    source: "DUMP",
    deferCount: 0,
    createdAt: "2026-12-09T08:00:00.000Z",
    updatedAt: "2026-12-09T08:00:00.000Z",
    ...overrides,
  };
}

/** A day's plan: one block, nothing busy, nothing left over. */
function plan(overrides: Partial<DayPlanDto> = {}): DayPlanDto {
  return {
    id: "p1",
    date: DAY,
    blocks: [block()],
    busy: [],
    overflow: [],
    ...overrides,
  };
}

const busy = (start: string, end: string): BusyIntervalDto => ({ start, end });

/** A running session, as `POST /api/sessions` answers with one. */
function session(overrides: Partial<ActiveSessionDto> = {}): ActiveSessionDto {
  return {
    id: "s1",
    plannedMin: 60,
    startedAt: at(9),
    tasks: [
      {
        taskId: "t1",
        title: "Write spec",
        project: "Mise",
        estimateMin: 60,
        priority: 2,
        outcome: null,
        note: null,
        lastNote: null,
      },
    ],
    openSegment: {
      id: "seg1",
      taskId: "t1",
      startedAt: at(9),
      endedAt: null,
    },
    ...overrides,
  };
}

/** Every request this test issued matching `method` + `path`, in order. */
const callsTo = (method: string, path: string) =>
  fetchMock.mock.calls.filter(
    ([input, init]) =>
      String(input) === path && (init?.method ?? "GET") === method,
  );

/** The JSON body the `index`th matching request sent. */
function sentBody(method: string, path: string, index = 0): unknown {
  const call = callsTo(method, path)[index];
  if (call === undefined) {
    throw new Error(`no ${method} ${path} request #${String(index)}`);
  }

  return JSON.parse(String(call[1]?.body));
}

/** The card a block is drawn in, scoped by the title it carries. */
function card(title: string): ReturnType<typeof within> {
  const item = screen.getByText(title).closest("li");
  if (item === null) {
    throw new Error(`no card around "${title}"`);
  }

  return within(item);
}

const timeInput = (label: string) =>
  screen.getByLabelText<HTMLInputElement>(label);

/**
 * The blocks in DOM order, named by their save buttons — DOM order is the order
 * a screen reader and a keyboard read the day in, and it is meant to be the
 * plan's own.
 */
const blockOrder = () =>
  screen
    .getAllByRole("button", { name: /^Save times for/ })
    .map((button) => button.getAttribute("aria-label") ?? "");

const planButton = () => screen.getByRole("button", { name: /^plan/i });
const replanButton = () => screen.getByRole("button", { name: /^re-plan/i });

/** Renders the screen and waits for the mount read to land. */
function renderPlan(): {
  onSessionStarted: ReturnType<typeof vi.fn>;
  onGoToFocus: ReturnType<typeof vi.fn>;
  calls: string[];
} {
  // Both callbacks record into one list, so a test can pin the order the two
  // happen in as well as that they happened.
  const calls: string[] = [];
  const onSessionStarted = vi.fn(() => {
    calls.push("session");
  });
  const onGoToFocus = vi.fn(() => {
    calls.push("focus");
  });

  render(
    <Plan onSessionStarted={onSessionStarted} onGoToFocus={onGoToFocus} />,
  );

  return { onSessionStarted, onGoToFocus, calls };
}

/** Resolves once a stored plan is on screen. */
const waitForPlan = () => screen.findByRole("button", { name: /^re-plan/i });

/** Resolves once the empty state's entry point is on screen. */
const waitForEmpty = () => screen.findByRole("button", { name: "Plan my day" });

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  fetchMock.mockReset();
});

describe("Plan load", () => {
  it("offers to plan the day when nothing is stored yet", async () => {
    route({ [READ_PLAN]: noContent });

    renderPlan();

    expect(await waitForEmpty()).toBeEnabled();
    expect(screen.getByText(NOT_PLANNED)).toBeInTheDocument();
    // Nothing drawn behind the invitation: no timeline, no re-plan entry.
    expect(
      screen.queryByRole("button", { name: /^re-plan/i }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("listitem")).not.toBeInTheDocument();
  });

  it("says it is busy while the mount read is out", async () => {
    const read = deferred();
    route({ [READ_PLAN]: () => read.promise });

    renderPlan();

    expect(screen.getByText("Loading your plan…")).toBeInTheDocument();
    // Nothing is decided yet: neither the invitation nor a failure.
    expect(
      screen.queryByRole("button", { name: "Plan my day" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(LOAD_FAILED)).not.toBeInTheDocument();

    await act(async () => {
      read.resolve(jsonResponse(200, plan()));
      await read.promise;
    });

    expect(screen.queryByText("Loading your plan…")).not.toBeInTheDocument();
    expect(await waitForPlan()).toBeInTheDocument();
  });

  it("explains a plan read that never reached the server", async () => {
    route({ [READ_PLAN]: offline });

    renderPlan();

    expect(await screen.findByText(LOAD_FAILED)).toBeInTheDocument();
    // No half-screen behind the failure: neither the invitation nor a plan.
    expect(
      screen.queryByRole("button", { name: "Plan my day" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /^re-plan/i }),
    ).not.toBeInTheDocument();
  });

  it("explains a plan read the server refused", async () => {
    route({ [READ_PLAN]: json(500, { error: "Internal Server Error" }) });

    renderPlan();

    expect(await screen.findByText(LOAD_FAILED)).toBeInTheDocument();
  });

  it("draws a stored plan on arrival", async () => {
    route({
      [READ_PLAN]: ok(
        plan({
          blocks: [
            block({ id: "b1", title: "Write spec", estimateMin: 60 }),
            block({
              id: "b2",
              taskId: "t2",
              title: "Call the bank",
              estimateMin: null,
              scheduledStart: at(10, 30),
              scheduledEnd: at(11),
              sortOrder: 1,
            }),
          ],
        }),
      ),
    });

    renderPlan();
    await waitForPlan();

    expect(card("Write spec").getByText(/9:00/)).toBeInTheDocument();
    expect(card("Write spec").getByText("60 min estimate")).toBeInTheDocument();
    expect(card("Call the bank").getByText(/10:30/)).toBeInTheDocument();
    // No estimate on the row means no estimate line, not "null min".
    expect(
      card("Call the bank").queryByText(/min estimate/),
    ).not.toBeInTheDocument();
    // DOM order is the plan's order, which is the reading order and the order
    // the cards are drawn in.
    expect(blockOrder()).toEqual([
      saveLabel("Write spec"),
      saveLabel("Call the bank"),
    ]);
    // A plan exists, so the empty state's entry point is gone.
    expect(
      screen.queryByRole("button", { name: "Plan my day" }),
    ).not.toBeInTheDocument();
    expect(screen.getByText(REPLACE_NOTE)).toBeInTheDocument();
  });

  it("draws every block as a card in the flow, however short its block", async () => {
    // Two calendar events with the same times as well: the bands are drawn
    // from the array, so identical ones must still be two keys.
    const warn = vi.spyOn(console, "error").mockImplementation(() => undefined);
    route({
      [READ_PLAN]: ok(
        plan({
          blocks: [
            block({
              id: "b1",
              title: "Quick call",
              scheduledStart: at(9),
              scheduledEnd: at(9, 5),
            }),
            block({
              id: "b2",
              taskId: "t2",
              title: "Standup",
              scheduledStart: at(9, 5),
              scheduledEnd: at(9, 20),
              sortOrder: 1,
            }),
          ],
          busy: [busy(at(11), at(12)), busy(at(11), at(12))],
        }),
      ),
    });

    renderPlan();
    await waitForPlan();

    // The overlap this screen first shipped with came from cards positioned
    // absolutely at a height proportional to their block: anything under ~45
    // minutes needed more room than its share of the day, so its card painted
    // over the next one's buttons. Nothing about a card's box may be computed
    // from the block's length any more — no inline geometry, no positioning
    // out of the flow — which is what makes the overlap unreachable rather
    // than merely unlikely at this scale.
    for (const title of ["Quick call", "Standup"]) {
      const item = screen.getByText(title).closest("li");
      expect(item).not.toBeNull();
      expect(item?.getAttribute("style")).toBeNull();
      expect(item?.className ?? "").not.toMatch(/\b(absolute|fixed)\b/);
    }
    expect(blockOrder()).toEqual([
      saveLabel("Quick call"),
      saveLabel("Standup"),
    ]);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("names each block's controls after the block, uniquely", async () => {
    route({
      [READ_PLAN]: ok(
        plan({
          blocks: [
            block({ id: "b1", title: "Write spec" }),
            block({
              id: "b2",
              taskId: "t2",
              title: "Call the bank",
              scheduledStart: at(10, 30),
              scheduledEnd: at(11),
            }),
          ],
        }),
      ),
    });

    renderPlan();
    await waitForPlan();

    // N bare "Start"/"End"/"Save" controls are indistinguishable to a screen
    // reader, and a day holds several of them.
    for (const title of ["Write spec", "Call the bank"]) {
      expect(screen.getByLabelText(startLabel(title))).toBeInTheDocument();
      expect(screen.getByLabelText(endLabel(title))).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: saveLabel(title) }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: startSessionLabel(title) }),
      ).toBeInTheDocument();
    }
  });

  it("seeds each block's time inputs from its own scheduled times", async () => {
    route({
      [READ_PLAN]: ok(
        plan({
          blocks: [
            block({ scheduledStart: at(9, 5), scheduledEnd: at(10, 35) }),
          ],
        }),
      ),
    });

    renderPlan();
    await waitForPlan();

    expect(timeInput(startLabel("Write spec"))).toHaveValue("09:05");
    expect(timeInput(endLabel("Write spec"))).toHaveValue("10:35");
  });

  it("says nothing is blocked out when a stored plan has no blocks", async () => {
    route({ [READ_PLAN]: ok(plan({ blocks: [] })) });

    renderPlan();
    await waitForPlan();

    expect(
      screen.getByText("Nothing is blocked out today."),
    ).toBeInTheDocument();
  });

  it("leaves out the calendar summary for a plan read back later", async () => {
    // Only the response that generated a plan carries `busy`; a later read has
    // none, which is a timeline without that line rather than a broken one.
    route({ [READ_PLAN]: ok(plan({ busy: [] })) });

    renderPlan();
    await waitForPlan();

    expect(
      screen.queryByText(/already on your calendar/i),
    ).not.toBeInTheDocument();
  });
});

describe("Plan generation", () => {
  it("draws the plan the POST answers with, overflow and all", async () => {
    route({
      [READ_PLAN]: noContent,
      [MAKE_PLAN]: ok(
        plan({
          blocks: [block({ title: "Write spec" })],
          busy: [busy(at(11), at(11, 30))],
          overflow: [
            task({ id: "t9", title: "Call the landlord", estimateMin: 15 }),
            task({ id: "t8", title: "Order stock", project: "Kitchen" }),
          ],
        }),
      ),
    });

    renderPlan();
    fireEvent.click(await waitForEmpty());
    await waitForPlan();

    expect(screen.getByText("Write spec")).toBeInTheDocument();
    // The bands themselves are decoration; what they say is said in words.
    const summary = screen.getByText(/already on your calendar/i);
    expect(summary).toHaveTextContent(/11:00/);
    expect(summary).toHaveTextContent(/11:30/);

    const overflow = within(
      screen.getByRole("region", { name: overflowHeading(2) }),
    );
    expect(
      screen.getByRole("heading", { name: overflowHeading(2) }),
    ).toBeInTheDocument();
    // In the order the planner would have scheduled them, which is the order
    // the response lists them in.
    expect(
      overflow.getAllByRole("listitem").map((item) => item.textContent),
    ).toEqual(["Call the landlord15 min", "Order stockKitchen"]);
    expect(callsTo("POST", PLAN_TODAY)).toHaveLength(1);
  });

  it("leaves the overflow section out when everything fitted", async () => {
    route({ [READ_PLAN]: ok(plan({ overflow: [] })) });

    renderPlan();
    await waitForPlan();

    expect(screen.queryByText(/didn't fit today/i)).not.toBeInTheDocument();
  });

  it("says what it is doing while the calendar round trip is out", async () => {
    const planned = deferred();
    route({ [READ_PLAN]: noContent, [MAKE_PLAN]: () => planned.promise });

    renderPlan();
    fireEvent.click(await waitForEmpty());

    // The round trip takes seconds, so the wait is announced rather than left
    // to a button label nobody is looking at.
    expect(
      within(screen.getByRole("status")).getByText(PLANNING_NOTICE),
    ).toBeInTheDocument();
    expect(planButton()).toHaveAccessibleName("Planning…");
    expect(planButton()).toBeDisabled();

    // A retry-happy click must not spend a second calendar call.
    fireEvent.click(planButton());
    expect(callsTo("POST", PLAN_TODAY)).toHaveLength(1);

    await act(async () => {
      planned.resolve(jsonResponse(200, plan()));
      await planned.promise;
    });

    expect(screen.queryByText(PLANNING_NOTICE)).not.toBeInTheDocument();
    expect(await waitForPlan()).toBeEnabled();
  });

  it("takes focus back once the plan settles", async () => {
    route({ [READ_PLAN]: noContent, [MAKE_PLAN]: ok(plan()) });

    renderPlan();
    fireEvent.click(await waitForEmpty());
    await waitForPlan();

    // Disabling the button mid-flight drops focus to `body`, where nothing
    // returns it; the settled request hands it to the button that replaced it.
    // Awaited: the refocus runs in the commit after the one that mounted the
    // button `waitForPlan` found, so asserting straight away is a race.
    await waitFor(() => {
      expect(document.activeElement).toBe(replanButton());
    });
  });

  it("replaces the blocks on a re-plan", async () => {
    route({
      [READ_PLAN]: ok(
        plan({ blocks: [block({ id: "b1", title: "Old fit" })] }),
      ),
      [MAKE_PLAN]: ok(
        plan({
          blocks: [block({ id: "b2", taskId: "t2", title: "Fresh fit" })],
        }),
      ),
    });

    renderPlan();
    await waitForPlan();
    expect(screen.getByText("Old fit")).toBeInTheDocument();

    fireEvent.click(replanButton());

    expect(await screen.findByText("Fresh fit")).toBeInTheDocument();
    // "Replaces", not "adds to": the stale block has to go.
    expect(screen.queryByText("Old fit")).not.toBeInTheDocument();
    expect(callsTo("POST", PLAN_TODAY)).toHaveLength(1);
  });

  it("says to wait when the plan budget is spent", async () => {
    route({
      [READ_PLAN]: noContent,
      [MAKE_PLAN]: json(429, { error: "Too many requests" }),
    });

    renderPlan();
    fireEvent.click(await waitForEmpty());

    // The plan budget refills in minutes, not seconds, so it says minutes.
    expect(await screen.findByText(PLAN_RATE_LIMITED)).toBeInTheDocument();
    expect(screen.queryByText(RATE_LIMITED)).not.toBeInTheDocument();
    // The day is still unplanned, and the way to try again is still there.
    expect(planButton()).toBeEnabled();
    expect(screen.getByText(NOT_PLANNED)).toBeInTheDocument();
  });

  it("falls back to one generic line when planning fails otherwise", async () => {
    route({
      [READ_PLAN]: noContent,
      [MAKE_PLAN]: json(500, { error: "Internal Server Error" }),
    });

    renderPlan();
    fireEvent.click(await waitForEmpty());

    expect(await screen.findByText(PLAN_FAILED)).toBeInTheDocument();
  });

  it("clears a stale field error when a re-plan lands", async () => {
    route({
      [READ_PLAN]: ok(plan()),
      // A re-plan writes fresh rows, so the fitted block has a new id — which
      // is also what retires the card the refused edit was typed into.
      [MAKE_PLAN]: ok(
        plan({
          blocks: [
            block({ id: "b2", scheduledStart: at(9), scheduledEnd: at(10) }),
          ],
        }),
      ),
    });

    renderPlan();
    await waitForPlan();

    fireEvent.change(timeInput(endLabel("Write spec")), {
      target: { value: "08:00" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: saveLabel("Write spec") }),
    );
    expect(await screen.findByText(END_BEFORE_START)).toBeInTheDocument();

    fireEvent.click(replanButton());

    // The blocks it was filed against are being replaced, so the message goes
    // with them, and the inputs read the fresh fit rather than the refused
    // edit.
    await waitFor(() => {
      expect(screen.queryByText(END_BEFORE_START)).not.toBeInTheDocument();
    });
    expect(timeInput(endLabel("Write spec"))).toHaveValue("10:00");
    expect(timeInput(endLabel("Write spec"))).toHaveAttribute(
      "aria-invalid",
      "false",
    );
  });
});

describe("Plan block time edits", () => {
  const saveButton = () =>
    screen.getByRole("button", { name: saveLabel("Write spec") });

  it("refuses an end before the start without asking the server", async () => {
    route({ [READ_PLAN]: ok(plan()) });

    renderPlan();
    await waitForPlan();

    fireEvent.change(timeInput(endLabel("Write spec")), {
      target: { value: "08:30" },
    });
    fireEvent.click(saveButton());

    expect(await screen.findByText(END_BEFORE_START)).toBeInTheDocument();
    // The route refuses this too, but as a schema-level refine with no field
    // for the form to point at — so it never goes out.
    expect(callsTo("PATCH", `${BLOCKS}/b1`)).toHaveLength(0);
    expect(timeInput(endLabel("Write spec"))).toHaveAttribute(
      "aria-invalid",
      "true",
    );
    expect(timeInput(startLabel("Write spec"))).toHaveAttribute(
      "aria-invalid",
      "false",
    );
    // The message is tied to the input it belongs to, not floating loose.
    expect(timeInput(endLabel("Write spec"))).toHaveAccessibleDescription(
      END_BEFORE_START,
    );
  });

  it("refuses a zero-length slot too", async () => {
    route({ [READ_PLAN]: ok(plan()) });

    renderPlan();
    await waitForPlan();

    fireEvent.change(timeInput(endLabel("Write spec")), {
      target: { value: "09:00" },
    });
    fireEvent.click(saveButton());

    expect(await screen.findByText(END_BEFORE_START)).toBeInTheDocument();
    expect(callsTo("PATCH", `${BLOCKS}/b1`)).toHaveLength(0);
  });

  it("refuses a time field the user emptied", async () => {
    route({ [READ_PLAN]: ok(plan()) });

    renderPlan();
    await waitForPlan();

    fireEvent.change(timeInput(startLabel("Write spec")), {
      target: { value: "" },
    });
    fireEvent.click(saveButton());

    expect(await screen.findByText("Enter a start time.")).toBeInTheDocument();
    expect(callsTo("PATCH", `${BLOCKS}/b1`)).toHaveLength(0);
  });

  it("sends both times together and reconciles with the answer", async () => {
    route({
      [READ_PLAN]: ok(plan()),
      [blockKey("b1")]: ok(
        block({ scheduledStart: at(13), scheduledEnd: at(14) }),
      ),
    });

    renderPlan();
    await waitForPlan();

    fireEvent.change(timeInput(startLabel("Write spec")), {
      target: { value: "11:00" },
    });
    fireEvent.change(timeInput(endLabel("Write spec")), {
      target: { value: "11:45" },
    });
    fireEvent.click(saveButton());

    await waitFor(() => {
      expect(callsTo("PATCH", `${BLOCKS}/b1`)).toHaveLength(1);
    });
    // Both or neither, as `UpdatePlanBlockInput` documents: the route refuses
    // a request naming one without the other, and nothing else is being sent.
    expect(sentBody("PATCH", `${BLOCKS}/b1`)).toEqual({
      scheduledStart: at(11),
      scheduledEnd: at(11, 45),
    });

    // The server's answer is authoritative — here it moved the block again,
    // and the inputs follow it rather than keeping what was typed.
    await waitFor(() => {
      expect(timeInput(startLabel("Write spec"))).toHaveValue("13:00");
    });
    expect(timeInput(endLabel("Write spec"))).toHaveValue("14:00");
    expect(screen.queryByText(SAVE_FAILED)).not.toBeInTheDocument();
  });

  it("shows the edited slot while the save is still out", async () => {
    const saved = deferred();
    route({
      [READ_PLAN]: ok(plan()),
      [blockKey("b1")]: () => saved.promise,
    });

    renderPlan();
    await waitForPlan();

    fireEvent.change(timeInput(endLabel("Write spec")), {
      target: { value: "11:00" },
    });
    fireEvent.click(saveButton());

    // Optimistic: the card reads the new slot before the server agrees.
    expect(card("Write spec").getByText(/11:00/)).toBeInTheDocument();
    expect(card("Write spec").queryByText(/10:00/)).not.toBeInTheDocument();
    // The block's controls sit still, so a second submit cannot race the first.
    expect(timeInput(startLabel("Write spec"))).toBeDisabled();
    expect(saveButton()).toBeDisabled();
    expect(
      screen.getByRole("button", { name: startSessionLabel("Write spec") }),
    ).toBeDisabled();
    fireEvent.click(saveButton());
    expect(callsTo("PATCH", `${BLOCKS}/b1`)).toHaveLength(1);

    await act(async () => {
      saved.resolve(
        jsonResponse(
          200,
          block({ scheduledStart: at(9), scheduledEnd: at(11) }),
        ),
      );
      await saved.promise;
    });

    expect(saveButton()).toBeEnabled();
    expect(timeInput(endLabel("Write spec"))).toHaveValue("11:00");
  });

  it("rolls the slot back and says so when the save is refused", async () => {
    route({
      [READ_PLAN]: ok(plan()),
      [blockKey("b1")]: json(500, { error: "Internal Server Error" }),
    });

    renderPlan();
    await waitForPlan();

    fireEvent.change(timeInput(endLabel("Write spec")), {
      target: { value: "11:00" },
    });
    fireEvent.click(saveButton());

    expect(await screen.findByText(SAVE_FAILED)).toBeInTheDocument();
    // The card as it stood before the optimistic write, inputs included.
    expect(timeInput(endLabel("Write spec"))).toHaveValue("10:00");
    expect(card("Write spec").getByText(/10:00/)).toBeInTheDocument();
    expect(saveButton()).toBeEnabled();
  });

  // F13: both edited times used to be put on the start's date, so a block
  // crossing midnight came back with its end 23-odd hours before its start.
  it("sends a cross-midnight block's own instants when it is saved unchanged", async () => {
    const overnight = block({
      scheduledStart: at(23, 30),
      // 00:30 the next morning.
      scheduledEnd: at(24, 30),
    });
    route({
      [READ_PLAN]: ok(plan({ blocks: [overnight] })),
      [blockKey("b1")]: ok(overnight),
    });

    renderPlan();
    await waitForPlan();
    expect(timeInput(endLabel("Write spec"))).toHaveValue("00:30");

    fireEvent.click(saveButton());

    await waitFor(() => {
      expect(callsTo("PATCH", `${BLOCKS}/b1`)).toHaveLength(1);
    });
    expect(sentBody("PATCH", `${BLOCKS}/b1`)).toEqual({
      scheduledStart: overnight.scheduledStart,
      scheduledEnd: overnight.scheduledEnd,
    });
    expect(screen.queryByText(END_BEFORE_START)).not.toBeInTheDocument();
  });

  describe("a save the server refuses as outside the plan's day", () => {
    const OUTSIDE_DAY = "Block times must fall on the plan's day";
    const refusal = (fields: Record<string, string>) =>
      json(400, { error: OUTSIDE_DAY, fields });

    it.each([
      ["an open block", block()],
      ["a closed block", block({ status: "DONE" })],
    ])(
      "shows the server's message against the input and keeps what was typed (%s)",
      async (_, target) => {
        route({
          [READ_PLAN]: ok(plan({ blocks: [target] })),
          [blockKey("b1")]: refusal({ scheduledEnd: OUTSIDE_DAY }),
        });

        renderPlan();
        await waitForPlan();

        fireEvent.change(timeInput(startLabel("Write spec")), {
          target: { value: "22:15" },
        });
        fireEvent.change(timeInput(endLabel("Write spec")), {
          target: { value: "23:45" },
        });
        fireEvent.click(saveButton());

        expect(await screen.findByText(OUTSIDE_DAY)).toBeInTheDocument();
        // Against the field the server named, and only that one.
        expect(timeInput(endLabel("Write spec"))).toHaveAttribute(
          "aria-invalid",
          "true",
        );
        expect(timeInput(endLabel("Write spec"))).toHaveAccessibleDescription(
          OUTSIDE_DAY,
        );
        expect(timeInput(startLabel("Write spec"))).toHaveAttribute(
          "aria-invalid",
          "false",
        );
        // What was typed is still there to be corrected…
        expect(timeInput(startLabel("Write spec"))).toHaveValue("22:15");
        expect(timeInput(endLabel("Write spec"))).toHaveValue("23:45");
        // …while the card's own slot is back on the stored times.
        expect(card("Write spec").getByText(/10:00/)).toBeInTheDocument();
        // Not "try again": the same times would be refused again.
        expect(screen.queryByText(SAVE_FAILED)).not.toBeInTheDocument();
        expect(screen.getAllByText(OUTSIDE_DAY)).toHaveLength(1);
        await waitFor(() => {
          expect(saveButton()).toBeEnabled();
        });
      },
    );

    it("names both inputs when the server names both", async () => {
      route({
        [READ_PLAN]: ok(plan()),
        [blockKey("b1")]: refusal({
          scheduledStart: OUTSIDE_DAY,
          scheduledEnd: OUTSIDE_DAY,
        }),
      });

      renderPlan();
      await waitForPlan();

      fireEvent.change(timeInput(endLabel("Write spec")), {
        target: { value: "11:00" },
      });
      fireEvent.click(saveButton());

      expect(await screen.findAllByText(OUTSIDE_DAY)).toHaveLength(2);
      expect(timeInput(startLabel("Write spec"))).toHaveAttribute(
        "aria-invalid",
        "true",
      );
      expect(screen.queryByText(SAVE_FAILED)).not.toBeInTheDocument();
    });

    it("clears the message and takes the server's times once a corrected save lands", async () => {
      let attempts = 0;
      const moved = block({ scheduledStart: at(11), scheduledEnd: at(12) });
      route({
        [READ_PLAN]: ok(plan()),
        [blockKey("b1")]: () => {
          attempts += 1;

          return attempts === 1
            ? refusal({ scheduledEnd: OUTSIDE_DAY })()
            : ok(moved)();
        },
      });

      renderPlan();
      await waitForPlan();

      fireEvent.change(timeInput(endLabel("Write spec")), {
        target: { value: "23:45" },
      });
      fireEvent.click(saveButton());
      expect(await screen.findByText(OUTSIDE_DAY)).toBeInTheDocument();
      await waitFor(() => {
        expect(saveButton()).toBeEnabled();
      });

      fireEvent.change(timeInput(startLabel("Write spec")), {
        target: { value: "11:00" },
      });
      fireEvent.change(timeInput(endLabel("Write spec")), {
        target: { value: "12:00" },
      });
      fireEvent.click(saveButton());

      await waitFor(() => {
        expect(screen.queryByText(OUTSIDE_DAY)).not.toBeInTheDocument();
      });
      expect(sentBody("PATCH", `${BLOCKS}/b1`, 1)).toEqual({
        scheduledStart: at(11),
        scheduledEnd: at(12),
      });
      await waitFor(() => {
        expect(timeInput(endLabel("Write spec"))).toHaveValue("12:00");
      });
    });

    it("still says to try again for a 400 that names no time field", async () => {
      route({
        [READ_PLAN]: ok(plan()),
        [blockKey("b1")]: json(400, { error: "Validation failed" }),
      });

      renderPlan();
      await waitForPlan();

      fireEvent.change(timeInput(endLabel("Write spec")), {
        target: { value: "11:00" },
      });
      fireEvent.click(saveButton());

      expect(await screen.findByText(SAVE_FAILED)).toBeInTheDocument();
      expect(timeInput(endLabel("Write spec"))).toHaveValue("10:00");
    });
  });

  it("names the seconds-long wait when the limiter refuses a save", async () => {
    route({
      [READ_PLAN]: ok(plan()),
      [blockKey("b1")]: json(429, { error: "Too many requests" }),
    });

    renderPlan();
    await waitForPlan();

    fireEvent.change(timeInput(endLabel("Write spec")), {
      target: { value: "11:00" },
    });
    fireEvent.click(saveButton());

    // The general limiter, not the plan budget: this one refills in seconds.
    expect(await screen.findByText(RATE_LIMITED)).toBeInTheDocument();
    expect(screen.queryByText(PLAN_RATE_LIMITED)).not.toBeInTheDocument();
  });

  it("shows the server's own field message when it refuses the slot", async () => {
    route({
      [READ_PLAN]: ok(plan()),
      [blockKey("b1")]: json(400, {
        error: "Invalid request",
        fields: { scheduledEnd: "End must be after start." },
      }),
    });

    renderPlan();
    await waitForPlan();

    fireEvent.change(timeInput(endLabel("Write spec")), {
      target: { value: "11:00" },
    });
    fireEvent.click(saveButton());

    // It names what the user can correct, so it is shown as-is.
    expect(
      await screen.findByText("End must be after start."),
    ).toBeInTheDocument();
    expect(screen.queryByText(SAVE_FAILED)).not.toBeInTheDocument();
  });

  it("clears the field error once a corrected slot is accepted", async () => {
    route({
      [READ_PLAN]: ok(plan()),
      [blockKey("b1")]: ok(
        block({ scheduledStart: at(9), scheduledEnd: at(11) }),
      ),
    });

    renderPlan();
    await waitForPlan();

    fireEvent.change(timeInput(endLabel("Write spec")), {
      target: { value: "08:00" },
    });
    fireEvent.click(saveButton());
    expect(await screen.findByText(END_BEFORE_START)).toBeInTheDocument();

    fireEvent.change(timeInput(endLabel("Write spec")), {
      target: { value: "11:00" },
    });
    fireEvent.click(saveButton());

    await waitFor(() => {
      expect(screen.queryByText(END_BEFORE_START)).not.toBeInTheDocument();
    });
    expect(callsTo("PATCH", `${BLOCKS}/b1`)).toHaveLength(1);
    expect(timeInput(endLabel("Write spec"))).toHaveAttribute(
      "aria-invalid",
      "false",
    );
  });

  it("edits one block without disturbing the other", async () => {
    route({
      [READ_PLAN]: ok(
        plan({
          blocks: [
            block({ id: "b1", title: "Write spec" }),
            block({
              id: "b2",
              taskId: "t2",
              title: "Call the bank",
              scheduledStart: at(10, 30),
              scheduledEnd: at(11),
              sortOrder: 1,
            }),
          ],
        }),
      ),
      [blockKey("b1")]: ok(
        block({ id: "b1", scheduledStart: at(9), scheduledEnd: at(9, 45) }),
      ),
    });

    renderPlan();
    await waitForPlan();

    fireEvent.change(timeInput(endLabel("Write spec")), {
      target: { value: "09:45" },
    });
    fireEvent.click(saveButton());

    await waitFor(() => {
      expect(timeInput(endLabel("Write spec"))).toHaveValue("09:45");
    });
    // The list order is the reading order: a saved time must not move a card.
    expect(blockOrder()).toEqual([
      saveLabel("Write spec"),
      saveLabel("Call the bank"),
    ]);
    expect(timeInput(endLabel("Call the bank"))).toHaveValue("11:00");
    expect(
      screen.getByRole("button", { name: saveLabel("Call the bank") }),
    ).toBeEnabled();
  });
});

describe("Plan start session", () => {
  it("starts a session on the block's own length and hands over", async () => {
    const started = session();
    route({
      [READ_PLAN]: ok(
        plan({
          blocks: [block({ scheduledStart: at(9), scheduledEnd: at(9, 50) })],
        }),
      ),
      [START]: json(201, started),
      [ACTIVE]: offline,
    });

    const { onSessionStarted, calls } = renderPlan();
    await waitForPlan();

    fireEvent.click(
      screen.getByRole("button", { name: startSessionLabel("Write spec") }),
    );

    await waitFor(() => {
      expect(callsTo("POST", SESSIONS)).toHaveLength(1);
    });
    expect(sentBody("POST", SESSIONS)).toEqual({
      plannedMin: 50,
      taskIds: ["t1"],
    });
    await waitFor(() => {
      // Reported up before the handoff, so the screen the user lands on
      // already has the session the shell just learned about.
      expect(calls).toEqual(["session", "focus"]);
    });
    // The `/active` re-read failed, and the session started all the same: the
    // start response is what gets handed over.
    expect(onSessionStarted).toHaveBeenCalledWith(started);
  });

  it("hands over the re-read session, which carries the notes the start response lacks", async () => {
    const started = session();
    const reread = session({
      tasks: started.tasks.map((item) => ({
        ...item,
        lastNote: "Stopped at the auth section",
      })),
    });
    route({
      [READ_PLAN]: ok(plan()),
      [START]: json(201, started),
      [ACTIVE]: ok(reread),
    });

    const { onSessionStarted, calls } = renderPlan();
    await waitForPlan();

    fireEvent.click(
      screen.getByRole("button", { name: startSessionLabel("Write spec") }),
    );

    await waitFor(() => {
      expect(calls).toEqual(["session", "focus"]);
    });
    expect(onSessionStarted).toHaveBeenCalledTimes(1);
    expect(onSessionStarted).toHaveBeenCalledWith(reread);
  });

  it("hands over the start response when the re-read finds no session", async () => {
    const started = session();
    route({
      [READ_PLAN]: ok(plan()),
      [START]: json(201, started),
      [ACTIVE]: noContent,
    });

    const { onSessionStarted, calls } = renderPlan();
    await waitForPlan();

    fireEvent.click(
      screen.getByRole("button", { name: startSessionLabel("Write spec") }),
    );

    await waitFor(() => {
      expect(calls).toEqual(["session", "focus"]);
    });
    expect(onSessionStarted).toHaveBeenCalledWith(started);
  });

  it("keeps the block held until the re-read has answered", async () => {
    const reread = deferred();
    route({
      [READ_PLAN]: ok(plan()),
      [START]: json(201, session()),
      [ACTIVE]: () => reread.promise,
    });

    const { calls } = renderPlan();
    await waitForPlan();

    const start = () =>
      screen.getByRole("button", { name: startSessionLabel("Write spec") });
    fireEvent.click(start());

    await waitFor(() => {
      expect(callsTo("GET", `${SESSIONS}/active`)).toHaveLength(1);
    });
    // Started, but not handed over yet: a second press here would be refused.
    expect(start()).toBeDisabled();
    expect(calls).toEqual([]);

    await act(async () => {
      reread.resolve(jsonResponse(200, session()));
      await reread.promise;
    });

    await waitFor(() => {
      expect(calls).toEqual(["session", "focus"]);
    });
  });

  it("clamps a hand-edited block longer than a session may be", async () => {
    route({
      [READ_PLAN]: ok(
        plan({
          blocks: [block({ scheduledStart: at(8), scheduledEnd: at(23) })],
        }),
      ),
      [START]: json(201, session()),
    });

    renderPlan();
    await waitForPlan();

    fireEvent.click(
      screen.getByRole("button", { name: startSessionLabel("Write spec") }),
    );

    // 15 hours is not a session the route would accept; a 600-minute one the
    // user can end early beats a refused start.
    await waitFor(() => {
      expect(sentBody("POST", SESSIONS)).toEqual({
        plannedMin: 600,
        taskIds: ["t1"],
      });
    });
  });

  it("clamps a block with no length up to a minute", async () => {
    route({
      [READ_PLAN]: ok(
        plan({
          blocks: [block({ scheduledStart: at(9), scheduledEnd: at(9) })],
        }),
      ),
      [START]: json(201, session()),
    });

    renderPlan();
    await waitForPlan();

    fireEvent.click(
      screen.getByRole("button", { name: startSessionLabel("Write spec") }),
    );

    await waitFor(() => {
      expect(sentBody("POST", SESSIONS)).toEqual({
        plannedMin: 1,
        taskIds: ["t1"],
      });
    });
  });

  it("offers the way to the running session on a 409", async () => {
    route({
      [READ_PLAN]: ok(plan()),
      [START]: json(409, { error: "Conflict" }),
      // The probe that tells this 409 from a closed task's.
      [ACTIVE]: ok(session()),
    });

    const { onSessionStarted, onGoToFocus } = renderPlan();
    await waitForPlan();

    fireEvent.click(
      screen.getByRole("button", { name: startSessionLabel("Write spec") }),
    );

    expect(await screen.findByText(SESSION_RUNNING)).toBeInTheDocument();
    // Nothing went wrong, so there is no failure copy and nothing was handed
    // up — the open session is the truth, and this is the way to it.
    expect(screen.queryByText(START_FAILED)).not.toBeInTheDocument();
    expect(onSessionStarted).not.toHaveBeenCalled();
    expect(onGoToFocus).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Go to Focus" }));
    expect(onGoToFocus).toHaveBeenCalledTimes(1);
  });

  it("falls back to one generic line when the start fails otherwise", async () => {
    route({
      [READ_PLAN]: ok(plan()),
      [START]: json(500, { error: "Internal Server Error" }),
    });

    const { onGoToFocus } = renderPlan();
    await waitForPlan();

    fireEvent.click(
      screen.getByRole("button", { name: startSessionLabel("Write spec") }),
    );

    expect(await screen.findByText(START_FAILED)).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Go to Focus" }),
    ).not.toBeInTheDocument();
    expect(onGoToFocus).not.toHaveBeenCalled();
  });

  it("holds the block's controls still while the start is out", async () => {
    const started = deferred();
    route({ [READ_PLAN]: ok(plan()), [START]: () => started.promise });

    renderPlan();
    await waitForPlan();

    const start = () =>
      screen.getByRole("button", { name: startSessionLabel("Write spec") });
    fireEvent.click(start());

    expect(start()).toBeDisabled();
    expect(timeInput(startLabel("Write spec"))).toBeDisabled();
    // A second click would open a second session, which the route then 409s.
    fireEvent.click(start());
    expect(callsTo("POST", SESSIONS)).toHaveLength(1);

    await act(async () => {
      started.resolve(jsonResponse(201, session()));
      await started.promise;
    });

    expect(callsTo("POST", SESSIONS)).toHaveLength(1);
  });

  it("clears the already-running notice on the next attempt", async () => {
    route({
      [READ_PLAN]: ok(plan()),
      [START]: inTurn(json(409, { error: "Conflict" }), json(201, session())),
      [ACTIVE]: ok(session()),
    });

    const { calls } = renderPlan();
    await waitForPlan();

    const startSession = () =>
      screen.getByRole("button", { name: startSessionLabel("Write spec") });
    fireEvent.click(startSession());
    expect(await screen.findByText(SESSION_RUNNING)).toBeInTheDocument();

    fireEvent.click(startSession());

    // The copy describes the latest attempt, and that one landed.
    await waitFor(() => {
      expect(calls).toEqual(["session", "focus"]);
    });
    expect(screen.queryByText(SESSION_RUNNING)).not.toBeInTheDocument();
  });

  it("says the task is closed, and turns the block inert, on a 409 with no session open", async () => {
    route({
      // The plan as it loaded, then as it stands once the task was finished
      // somewhere else.
      [READ_PLAN]: inTurn(
        ok(plan({ blocks: [block(), block({ id: "b2", title: "Other" })] })),
        ok(
          plan({
            blocks: [
              block({ status: "DONE" }),
              block({ id: "b2", title: "Other", scheduledStart: at(11) }),
            ],
          }),
        ),
      ),
      [START]: json(409, { error: "Conflict" }),
      [ACTIVE]: noContent,
    });

    const { onSessionStarted, onGoToFocus } = renderPlan();
    await waitForPlan();

    const start = screen.getByRole("button", {
      name: startSessionLabel("Write spec"),
    });
    start.focus();
    fireEvent.click(start);

    const alert = await screen.findByText(TASK_CLOSED);
    expect(alert).toHaveAttribute("role", "alert");
    // Not the running-session notice: there is no session to go to.
    expect(screen.queryByText(SESSION_RUNNING)).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Go to Focus" }),
    ).not.toBeInTheDocument();
    expect(onSessionStarted).not.toHaveBeenCalled();
    expect(onGoToFocus).not.toHaveBeenCalled();

    // The card says so in words and has nothing left to press to start it.
    expect(card("Write spec").getByText("Done")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: startSessionLabel("Write spec") }),
    ).not.toBeInTheDocument();
    // The button the user pressed is gone; focus is on what replaced it, not
    // dropped to the page. Waited for, not read at once: the card moves focus
    // in a passive effect after the render that closes it, and the alert
    // awaited above can be found between that render and the effect.
    await waitFor(() => {
      expect(card("Write spec").getByText("Done")).toHaveFocus();
    });
    expect(timeInput(startLabel("Write spec"))).toBeEnabled();

    // Only the refused block was taken from the re-read: the other card keeps
    // the times this screen holds for it.
    expect(timeInput(startLabel("Other")).value).toBe("09:00");
    expect(
      screen.getByRole("button", { name: startSessionLabel("Other") }),
    ).toBeEnabled();
  });

  it("says the task is closed even when the block cannot be read back", async () => {
    route({
      [READ_PLAN]: inTurn(ok(plan()), offline),
      [START]: json(409, { error: "Conflict" }),
      [ACTIVE]: noContent,
    });

    renderPlan();
    await waitForPlan();

    fireEvent.click(
      screen.getByRole("button", { name: startSessionLabel("Write spec") }),
    );

    expect(await screen.findByText(TASK_CLOSED)).toBeInTheDocument();
    // Its status was never read, so the card is left as it was rather than
    // guessed closed.
    expect(
      screen.getByRole("button", { name: startSessionLabel("Write spec") }),
    ).toBeEnabled();
  });

  it("asks for a retry when the block reads back open after all", async () => {
    // The session in the way ended between the refusal and the probe.
    route({
      [READ_PLAN]: ok(plan()),
      [START]: json(409, { error: "Conflict" }),
      [ACTIVE]: noContent,
    });

    renderPlan();
    await waitForPlan();

    fireEvent.click(
      screen.getByRole("button", { name: startSessionLabel("Write spec") }),
    );

    expect(await screen.findByText(START_FAILED)).toBeInTheDocument();
    expect(screen.queryByText(TASK_CLOSED)).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: startSessionLabel("Write spec") }),
    ).toBeEnabled();
  });

  it("falls back to the generic line when the 409's probe fails", async () => {
    route({
      [READ_PLAN]: ok(plan()),
      [START]: json(409, { error: "Conflict" }),
      [ACTIVE]: offline,
    });

    renderPlan();
    await waitForPlan();

    fireEvent.click(
      screen.getByRole("button", { name: startSessionLabel("Write spec") }),
    );

    expect(await screen.findByText(START_FAILED)).toBeInTheDocument();
    expect(screen.queryByText(SESSION_RUNNING)).not.toBeInTheDocument();
    expect(screen.queryByText(TASK_CLOSED)).not.toBeInTheDocument();
    // The probe failed, so nothing was learned: the plan is not read again.
    expect(callsTo("GET", PLAN_TODAY)).toHaveLength(1);
  });
});

describe("Plan closed blocks", () => {
  it.each([
    ["DONE", "Done"],
    ["DROPPED", "Dropped"],
  ] as const)(
    "draws a %s task's block with its label and no start button",
    async (status, label) => {
      route({
        [READ_PLAN]: ok(
          plan({
            blocks: [
              block({ status }),
              block({ id: "b2", taskId: "t2", title: "Still open" }),
            ],
          }),
        ),
      });

      renderPlan();
      await waitForPlan();

      // In words, so the state is not the muted card alone.
      expect(card("Write spec").getByText(label)).toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: startSessionLabel("Write spec") }),
      ).not.toBeInTheDocument();
      // Its times can still be corrected.
      expect(timeInput(startLabel("Write spec"))).toBeEnabled();
      expect(timeInput(endLabel("Write spec"))).toBeEnabled();
      expect(
        screen.getByRole("button", { name: saveLabel("Write spec") }),
      ).toBeEnabled();

      // The open block beside it is as it always was.
      expect(
        screen.getByRole("button", { name: startSessionLabel("Still open") }),
      ).toBeEnabled();
      expect(card("Still open").queryByText("Done")).not.toBeInTheDocument();
      expect(card("Still open").queryByText("Dropped")).not.toBeInTheDocument();
    },
  );

  it.each(["TODO", "IN_PROGRESS"] as const)(
    "leaves a %s task's block startable and unlabelled",
    async (status) => {
      route({ [READ_PLAN]: ok(plan({ blocks: [block({ status })] })) });

      renderPlan();
      await waitForPlan();

      expect(
        screen.getByRole("button", { name: startSessionLabel("Write spec") }),
      ).toBeEnabled();
      expect(card("Write spec").queryByText("Done")).not.toBeInTheDocument();
      expect(card("Write spec").queryByText("Dropped")).not.toBeInTheDocument();
    },
  );

  it("keeps a closed block closed across a saved time edit", async () => {
    const closed = block({ status: "DROPPED" });
    route({
      [READ_PLAN]: ok(plan({ blocks: [closed] })),
      [blockKey("b1")]: ok({
        ...closed,
        scheduledStart: at(10),
        scheduledEnd: at(11),
      }),
    });

    renderPlan();
    await waitForPlan();

    fireEvent.change(timeInput(startLabel("Write spec")), {
      target: { value: "10:00" },
    });
    fireEvent.change(timeInput(endLabel("Write spec")), {
      target: { value: "11:00" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: saveLabel("Write spec") }),
    );

    await waitFor(() => {
      expect(callsTo("PATCH", `${BLOCKS}/b1`)).toHaveLength(1);
    });
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: saveLabel("Write spec") }),
      ).toBeEnabled();
    });
    expect(card("Write spec").getByText("Dropped")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: startSessionLabel("Write spec") }),
    ).not.toBeInTheDocument();
  });
});
