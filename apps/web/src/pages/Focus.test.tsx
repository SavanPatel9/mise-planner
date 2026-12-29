import type {
  ActiveSessionDto,
  AutoClosedSessionDto,
  EndedSessionDto,
  SessionTaskDto,
  Task,
} from "@mise/shared";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Focus } from "./Focus";

const SESSIONS = "/api/sessions";
const ACTIVE = `${SESSIONS}/active`;
const TASKS = "/api/tasks";

/**
 * Keyed by method as well as path, like the tasks harness: this screen reads
 * and writes the same paths, and the answers are never the same.
 */
const GET_ACTIVE = `GET ${ACTIVE}`;
const LIST_TASKS = `GET ${TASKS}`;
const START = `POST ${SESSIONS}`;
const switchKey = (id: string) => `POST ${SESSIONS}/${id}/switch`;
const extendKey = (id: string) => `PATCH ${SESSIONS}/${id}`;
const endKey = (id: string) => `POST ${SESSIONS}/${id}/end`;
const LAST_AUTO_CLOSED_PATH = `${SESSIONS}/last-auto-closed`;
const LAST_AUTO_CLOSED = `GET ${LAST_AUTO_CLOSED_PATH}`;

/** Fixed "now"; every `startedAt` fixture is an offset from it. */
const NOW = Date.parse("2026-11-22T09:30:00.000Z");
const MINUTE = 60_000;

const startedMinutesAgo = (minutes: number) =>
  new Date(NOW - minutes * MINUTE).toISOString();

const fetchMock = vi.fn<typeof fetch>();

/** A handler per `METHOD /api/...`; anything unrouted is a test bug, not a 404. */
type Routes = Record<string, () => Promise<Response>>;

function route(given: Routes): void {
  // Every landing on the picker reads whether the last session was closed
  // automatically. "Nothing to report" is the answer in every test that is
  // not about that notice, so it is routed here once; a test that is about
  // it names the route itself.
  const routes: Routes = { [LAST_AUTO_CLOSED]: noContent, ...given };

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

/** A request that never reaches the server: what `fetch` itself rejects with. */
const offline = (): Promise<Response> =>
  Promise.reject(new TypeError("Failed to fetch"));

/**
 * Answers differently per call, for the one path this screen reads twice: the
 * mount read and the re-read a start does. The last handler keeps answering.
 */
function sequence(
  ...handlers: Array<() => Promise<Response>>
): () => Promise<Response> {
  let call = 0;
  return () => {
    const handler = handlers[Math.min(call, handlers.length - 1)];
    call += 1;
    // `handlers` is never empty at any call site, and an empty one is a test
    // bug worth throwing over rather than answering.
    if (handler === undefined) {
      throw new Error("sequence() needs at least one handler");
    }

    return handler();
  };
}

/** Lets a test hold a request in flight and assert the optimistic state. */
function deferred(): {
  promise: Promise<Response>;
  resolve: (value: Response) => void;
  reject: (reason: unknown) => void;
} {
  let resolve!: (value: Response) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<Response>((res, rej) => {
    resolve = res;
    reject = rej;
  });

  return { promise, resolve, reject };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** An open task row as `GET /api/tasks` returns it. */
function task(overrides: Partial<Task>): Task {
  return {
    id: "t1",
    title: "Prep mise",
    project: null,
    estimateMin: null,
    priority: 2,
    dueAt: null,
    status: "TODO",
    source: "MANUAL",
    deferCount: 0,
    createdAt: "2026-11-16T08:00:00.000Z",
    updatedAt: "2026-11-16T08:00:00.000Z",
    ...overrides,
  };
}

function sessionTask(overrides: Partial<SessionTaskDto>): SessionTaskDto {
  return {
    taskId: "t1",
    title: "Prep mise",
    project: null,
    estimateMin: null,
    priority: 2,
    outcome: null,
    note: null,
    lastNote: null,
    ...overrides,
  };
}

/** A running session: 25 minutes, started now, open on its first task. */
function session(overrides: Partial<ActiveSessionDto> = {}): ActiveSessionDto {
  const tasks = overrides.tasks ?? [sessionTask({})];
  const firstTaskId = tasks[0]?.taskId ?? "t1";

  return {
    id: "s1",
    plannedMin: 25,
    startedAt: new Date(NOW).toISOString(),
    openSegment: {
      id: "seg1",
      taskId: firstTaskId,
      startedAt: new Date(NOW).toISOString(),
      endedAt: null,
    },
    ...overrides,
    tasks,
  };
}

/**
 * Flushes whatever the screen is waiting on: `findBy*` and `waitFor` poll on
 * faked timers that nothing here advances, so every await is an explicit
 * drain of the microtask queue instead. Several passes, because the mount read
 * chains `/sessions/active` into `/tasks` and a start chains the POST into a
 * re-read.
 */
async function settle(): Promise<void> {
  for (let pass = 0; pass < 6; pass += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

const clock = () => {
  const paragraph = screen.getByText("Time remaining").parentElement;
  if (paragraph === null) {
    throw new Error("the time-remaining label has no paragraph around it");
  }

  return paragraph;
};

/** Just the `m:ss` the user reads, with the sr-only label stripped off. */
const digits = () =>
  (clock().textContent ?? "")
    .replace(/\s+/g, " ")
    .replace("Time remaining", "")
    .trim();

const startButton = () =>
  screen.getByRole("button", { name: /start session/i });
const minutesField = () => screen.getByRole("spinbutton", { name: "Minutes" });

/** The picker's own section — also where focus lands when a control above it goes. */
const pickerSection = () =>
  screen.getByRole("region", { name: /tasks for this session/i });

/**
 * The picker's count line. Scoped to its section: the setup screen has a
 * second status region, for the auto-closed notice.
 */
const pickCount = () => within(pickerSection()).getByRole("status");

/** The row the clock is on, by `aria-current` — the highlight's own signal. */
const currentRowName = () => {
  const current = screen
    .getAllByRole("button")
    .filter((button) => button.getAttribute("aria-current") === "true");
  expect(current).toHaveLength(1);

  return current[0]?.getAttribute("aria-label") ?? "";
};

/** Every request this test issued matching `method` + `path`, in order. */
const callsTo = (method: string, path: string) =>
  fetchMock.mock.calls.filter(
    ([input, init]) =>
      String(input) === path && (init?.method ?? "GET") === method,
  );

/** Renders the screen with no session handed down, so it reads `/active`. */
async function renderFocus(
  props: Partial<Parameters<typeof Focus>[0]> = {},
): Promise<{ onSessionChange: ReturnType<typeof vi.fn> }> {
  const onSessionChange = vi.fn();
  render(
    <Focus
      session={props.session ?? null}
      onSessionChange={props.onSessionChange ?? onSessionChange}
      onEnd={props.onEnd}
    />,
  );
  await settle();

  return { onSessionChange };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  fetchMock.mockReset();
  vi.useRealTimers();
  // The auto-closed notice remembers what it has been dismissed for.
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe("Focus load", () => {
  it("offers the picker when no session is open", async () => {
    route({
      [GET_ACTIVE]: noContent,
      [LIST_TASKS]: ok([
        task({
          id: "t1",
          title: "Write spec",
          project: "Acme",
          estimateMin: 30,
        }),
        task({ id: "t2", title: "Sharpen knives", status: "IN_PROGRESS" }),
      ]),
    });

    await renderFocus();

    expect(
      screen.getByRole("heading", { name: /tasks for this session/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Write spec, Acme, 30 min" }),
    ).toBeInTheDocument();
    // "In progress" is part of the row's name, not colour alone.
    expect(
      screen.getByRole("button", { name: "Sharpen knives, In progress" }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Time remaining")).not.toBeInTheDocument();
  });

  it("leaves done and dropped tasks out of the picker", async () => {
    route({
      [GET_ACTIVE]: noContent,
      [LIST_TASKS]: ok([
        task({ id: "t1", title: "Write spec" }),
        task({ id: "t2", title: "Finished thing", status: "DONE" }),
        task({ id: "t3", title: "Abandoned thing", status: "DROPPED" }),
      ]),
    });

    await renderFocus();

    expect(screen.getByText("Write spec")).toBeInTheDocument();
    expect(screen.queryByText("Finished thing")).not.toBeInTheDocument();
    expect(screen.queryByText("Abandoned thing")).not.toBeInTheDocument();
  });

  it("says so when there is nothing open to work on", async () => {
    route({ [GET_ACTIVE]: noContent, [LIST_TASKS]: ok([]) });

    await renderFocus();

    expect(screen.getByText(/nothing open to work on/i)).toBeInTheDocument();
  });

  it("explains a session read that failed", async () => {
    route({ [GET_ACTIVE]: offline });

    await renderFocus();

    expect(screen.getByRole("alert")).toHaveTextContent(
      /couldn't load your session/i,
    );
    // No half-screen behind the failure: neither the picker nor a clock.
    expect(
      screen.queryByRole("heading", { name: /tasks for this session/i }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Time remaining")).not.toBeInTheDocument();
  });

  it("explains it when the task list is what failed", async () => {
    route({ [GET_ACTIVE]: noContent, [LIST_TASKS]: offline });

    await renderFocus();

    expect(screen.getByRole("alert")).toHaveTextContent(
      /couldn't load your session/i,
    );
  });

  it("shows a busy indicator until /active answers", async () => {
    const active = deferred();
    route({ [GET_ACTIVE]: () => active.promise, [LIST_TASKS]: ok([]) });

    render(<Focus session={null} onSessionChange={vi.fn()} />);

    expect(screen.getByRole("status")).toHaveTextContent(
      /loading your session/i,
    );

    await act(async () => {
      active.resolve(new Response(null, { status: 204 }));
      await active.promise;
    });
    await settle();

    expect(screen.queryByText(/loading your session/i)).not.toBeInTheDocument();
  });

  it("resumes the open session, counted from the server's startedAt", async () => {
    route({
      [GET_ACTIVE]: ok(
        session({
          startedAt: startedMinutesAgo(10),
          plannedMin: 25,
          tasks: [sessionTask({ taskId: "t1", title: "Write spec" })],
        }),
      ),
    });

    await renderFocus();

    // The refresh case: 15 minutes left on first paint, not a fresh 25:00.
    expect(digits()).toBe("15:00");
    expect(screen.getByText("Planned: 25 minutes.")).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: /tasks in this session/i }),
    ).toBeInTheDocument();
  });

  it("leaves focus alone when a session is already running on arrival", async () => {
    route({
      [GET_ACTIVE]: ok(
        session({
          tasks: [sessionTask({ taskId: "t1", title: "Write spec" })],
        }),
      ),
    });

    await renderFocus();

    // Loaded straight into "active" — no setup screen was ever shown to hand
    // focus off from, so the body keeps it.
    expect(document.body).toHaveFocus();
    expect(
      screen.getByRole("region", { name: "Running session" }),
    ).not.toHaveFocus();
  });

  it("takes a session handed down by the shell without reading /active again", async () => {
    route({ [GET_ACTIVE]: offline });

    await renderFocus({
      session: session({
        startedAt: startedMinutesAgo(5),
        tasks: [sessionTask({ taskId: "t1", title: "Write spec" })],
      }),
    });

    expect(digits()).toBe("20:00");
    expect(callsTo("GET", ACTIVE)).toHaveLength(0);
  });

  it("reports the session it loaded up to the shell", async () => {
    const open = session({ tasks: [sessionTask({ taskId: "t1" })] });
    route({ [GET_ACTIVE]: ok(open) });

    const { onSessionChange } = await renderFocus();

    expect(onSessionChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "s1" }),
    );
  });

  it("reports no session to the shell when there is none", async () => {
    route({ [GET_ACTIVE]: noContent, [LIST_TASKS]: ok([]) });

    const { onSessionChange } = await renderFocus();

    expect(onSessionChange).toHaveBeenLastCalledWith(null);
  });
});

describe("Focus start", () => {
  const OPEN_TASKS = [
    task({ id: "t1", title: "Write spec" }),
    task({ id: "t2", title: "Sharpen knives" }),
  ];

  const pick = (name: RegExp) => {
    fireEvent.click(screen.getByRole("button", { name }));
  };

  it("starts on the first task picked, then renders the re-read's notes", async () => {
    const started = session({
      plannedMin: 50,
      tasks: [
        sessionTask({ taskId: "t2", title: "Sharpen knives" }),
        sessionTask({ taskId: "t1", title: "Write spec" }),
      ],
      openSegment: {
        id: "seg1",
        taskId: "t2",
        startedAt: new Date(NOW).toISOString(),
        endedAt: null,
      },
    });
    route({
      // 204 on mount, then the session with its carry notes on the re-read.
      [GET_ACTIVE]: sequence(
        noContent,
        ok({
          ...started,
          tasks: [
            sessionTask({
              taskId: "t2",
              title: "Sharpen knives",
              lastNote: "stopped at the boning knife",
            }),
            sessionTask({ taskId: "t1", title: "Write spec" }),
          ],
        }),
      ),
      [LIST_TASKS]: ok(OPEN_TASKS),
      // The start response carries `lastNote: null` for every task, which is
      // exactly why the screen must land on the re-read instead.
      [START]: json(201, started),
    });

    await renderFocus();

    // Picked second-then-first: the order of taps is the order sent, and its
    // first entry is where the clock starts.
    pick(/^Sharpen knives/);
    pick(/^Write spec/);
    fireEvent.click(screen.getByRole("button", { name: "50 min" }));
    fireEvent.click(startButton());
    await settle();

    expect(fetchMock).toHaveBeenCalledWith(
      SESSIONS,
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ plannedMin: 50, taskIds: ["t2", "t1"] }),
      }),
    );
    // The mount read plus the re-read the start does.
    expect(callsTo("GET", ACTIVE)).toHaveLength(2);
    expect(digits()).toBe("50:00");
    expect(
      screen.getByText("Where you left off: stopped at the boning knife"),
    ).toBeInTheDocument();
    expect(currentRowName()).toContain("Sharpen knives, Working on this now");
  });

  it("falls back to the start response when the re-read fails", async () => {
    const started = session({
      tasks: [sessionTask({ taskId: "t1", title: "Write spec" })],
    });
    route({
      [GET_ACTIVE]: sequence(noContent, offline),
      [LIST_TASKS]: ok(OPEN_TASKS),
      [START]: json(201, started),
    });

    await renderFocus();

    pick(/^Write spec/);
    fireEvent.click(startButton());
    await settle();

    // The session did start: dropping it would leave the screen lying.
    expect(digits()).toBe("25:00");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("lands on the session already open when the start 409s", async () => {
    const existing = session({
      startedAt: startedMinutesAgo(12),
      tasks: [sessionTask({ taskId: "t9", title: "Left running elsewhere" })],
      openSegment: {
        id: "seg9",
        taskId: "t9",
        startedAt: startedMinutesAgo(12),
        endedAt: null,
      },
    });
    route({
      [GET_ACTIVE]: sequence(noContent, ok(existing)),
      [LIST_TASKS]: ok(OPEN_TASKS),
      [START]: json(409, { error: "A session is already open" }),
    });

    await renderFocus();

    pick(/^Write spec/);
    fireEvent.click(startButton());
    await settle();

    // A conflict the user cannot act on: show them the running session.
    expect(digits()).toBe("13:00");
    expect(screen.getByText("Left running elsewhere")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("refuses to start with nothing picked, without spending a request", async () => {
    route({ [GET_ACTIVE]: noContent, [LIST_TASKS]: ok(OPEN_TASKS) });

    await renderFocus();
    fireEvent.click(startButton());
    await settle();

    expect(screen.getByRole("alert")).toHaveTextContent(
      /pick at least one task/i,
    );
    expect(callsTo("POST", SESSIONS)).toHaveLength(0);
  });

  it("refuses an empty minutes field on the form rather than at the server", async () => {
    route({ [GET_ACTIVE]: noContent, [LIST_TASKS]: ok(OPEN_TASKS) });

    await renderFocus();
    pick(/^Write spec/);
    fireEvent.change(minutesField(), { target: { value: "" } });
    fireEvent.click(startButton());
    await settle();

    expect(screen.getByRole("alert")).toHaveTextContent(
      "Enter a whole number of minutes between 1 and 600.",
    );
    expect(minutesField()).toHaveAttribute("aria-invalid", "true");
    expect(callsTo("POST", SESSIONS)).toHaveLength(0);
  });

  it("fills the minutes field from a preset and says which one is chosen", async () => {
    route({ [GET_ACTIVE]: noContent, [LIST_TASKS]: ok(OPEN_TASKS) });

    await renderFocus();

    expect(screen.getByRole("button", { name: "25 min" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    fireEvent.click(screen.getByRole("button", { name: "90 min" }));

    expect(minutesField()).toHaveValue(90);
    expect(screen.getByRole("button", { name: "90 min" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByRole("button", { name: "25 min" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
  });

  it("names the pick order on each row and counts them in one live line", async () => {
    route({ [GET_ACTIVE]: noContent, [LIST_TASKS]: ok(OPEN_TASKS) });

    await renderFocus();
    pick(/^Sharpen knives/);
    pick(/^Write spec/);

    expect(
      screen.getByRole("button", { name: "Sharpen knives, picked 1 of 2" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Write spec, picked 2 of 2" }),
    ).toBeInTheDocument();
    expect(pickCount()).toHaveTextContent(
      /2 picked — starting with “Sharpen knives”/,
    );
  });

  it("stops the picker at the server's ceiling of 20 tasks", async () => {
    const many = Array.from({ length: 21 }, (_, i) =>
      task({ id: `t${i + 1}`, title: `Task ${i + 1}` }),
    );
    route({ [GET_ACTIVE]: noContent, [LIST_TASKS]: ok(many) });

    await renderFocus();

    for (let i = 1; i <= 20; i += 1) {
      pick(new RegExp(`^Task ${i}$`));
    }

    const unpicked = screen.getByRole("button", { name: /^Task 21$/ });
    expect(unpicked).toBeDisabled();

    fireEvent.click(unpicked);

    // Still unpicked: the ceiling is a backstop, not just a disabled look.
    expect(
      screen.queryByRole("button", { name: /^Task 21,/ }),
    ).not.toBeInTheDocument();
    expect(pickCount()).toHaveTextContent(
      "That's all 20 tasks one session can hold.",
    );

    // Unpicking one frees a slot for the 21st.
    fireEvent.click(screen.getByRole("button", { name: /^Task 1,/ }));

    expect(screen.getByRole("button", { name: /^Task 21$/ })).toBeEnabled();
    // Twenty role queries over a 21-row list is this file's slowest test by
    // far: it runs in about a second alone and past the default 5s when the
    // machine is loaded, which is a property of the machine, not of the picker.
  }, 20_000);

  it("moves focus onto the running session once the start lands", async () => {
    const started = session({
      tasks: [sessionTask({ taskId: "t1", title: "Write spec" })],
    });
    route({
      [GET_ACTIVE]: sequence(noContent, ok(started)),
      [LIST_TASKS]: ok(OPEN_TASKS),
      [START]: json(201, started),
    });

    await renderFocus();
    pick(/^Write spec/);
    fireEvent.click(startButton());
    await settle();

    expect(
      screen.getByRole("region", { name: "Running session" }),
    ).toHaveFocus();
  });

  it("moves focus onto the running session when a start 409s onto one already open", async () => {
    const existing = session({
      tasks: [sessionTask({ taskId: "t9", title: "Left running elsewhere" })],
      openSegment: {
        id: "seg9",
        taskId: "t9",
        startedAt: startedMinutesAgo(12),
        endedAt: null,
      },
    });
    route({
      [GET_ACTIVE]: sequence(noContent, ok(existing)),
      [LIST_TASKS]: ok(OPEN_TASKS),
      [START]: json(409, { error: "A session is already open" }),
    });

    await renderFocus();
    pick(/^Write spec/);
    fireEvent.click(startButton());
    await settle();

    expect(
      screen.getByRole("region", { name: "Running session" }),
    ).toHaveFocus();
  });

  it("holds the form while the start is in flight and reports a failure", async () => {
    const start = deferred();
    route({
      [GET_ACTIVE]: sequence(noContent),
      [LIST_TASKS]: ok(OPEN_TASKS),
      [START]: () => start.promise,
    });

    await renderFocus();
    pick(/^Write spec/);
    fireEvent.click(startButton());

    expect(screen.getByRole("button", { name: /starting…/i })).toBeDisabled();
    // A second submit while the first is unanswered must not open two
    // sessions.
    fireEvent.click(screen.getByRole("button", { name: /starting…/i }));
    expect(callsTo("POST", SESSIONS)).toHaveLength(1);

    await act(async () => {
      start.resolve(jsonResponse(500, { error: "Internal error" }));
      await start.promise;
    });
    await settle();

    expect(screen.getByRole("alert")).toHaveTextContent(
      /couldn't start the session/i,
    );
    // Still the form, with the pick kept, so a retry is one click.
    expect(startButton()).toBeEnabled();
    expect(
      screen.getByRole("button", { name: "Write spec, picked 1 of 1" }),
    ).toBeInTheDocument();
  });

  it("passes a 429 on as its own line rather than the generic failure", async () => {
    route({
      [GET_ACTIVE]: sequence(noContent),
      [LIST_TASKS]: ok(OPEN_TASKS),
      [START]: json(429, { error: "Too many requests" }),
    });

    await renderFocus();
    pick(/^Write spec/);
    fireEvent.click(startButton());
    await settle();

    expect(screen.getByRole("alert")).toHaveTextContent(/give it a moment/i);
  });
});

describe("Focus switch", () => {
  const TWO_TASK_SESSION = session({
    tasks: [
      sessionTask({ taskId: "t1", title: "Write spec" }),
      sessionTask({
        taskId: "t2",
        title: "Sharpen knives",
        project: "Kitchen",
        estimateMin: 15,
        lastNote: "stopped at the boning knife",
      }),
    ],
  });

  const row = (name: RegExp) => screen.getByRole("button", { name });

  it("moves the highlight on tap, posts the switch, and reconciles", async () => {
    const switched = deferred();
    route({
      [GET_ACTIVE]: ok(TWO_TASK_SESSION),
      [switchKey("s1")]: () => switched.promise,
    });

    await renderFocus();
    expect(currentRowName()).toContain("Write spec, Working on this now");

    fireEvent.click(row(/^Sharpen knives/));

    // Optimistic: the highlight is on the tapped row before the server has
    // said anything.
    expect(currentRowName()).toContain("Sharpen knives, Working on this now");
    expect(fetchMock).toHaveBeenCalledWith(
      `${SESSIONS}/s1/switch`,
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ taskId: "t2" }),
      }),
    );

    await act(async () => {
      switched.resolve(
        jsonResponse(200, {
          ...TWO_TASK_SESSION,
          openSegment: {
            id: "seg2",
            taskId: "t2",
            startedAt: new Date(NOW).toISOString(),
            endedAt: null,
          },
        }),
      );
      await switched.promise;
    });
    await settle();

    expect(currentRowName()).toContain("Sharpen knives, Working on this now");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("rolls the highlight back and says so when the switch is refused", async () => {
    route({
      [GET_ACTIVE]: ok(TWO_TASK_SESSION),
      [switchKey("s1")]: json(500, { error: "Internal error" }),
    });

    await renderFocus();
    fireEvent.click(row(/^Sharpen knives/));
    await settle();

    // The clock is still on the task the server has open.
    expect(currentRowName()).toContain("Write spec, Working on this now");
    expect(screen.getByRole("alert")).toHaveTextContent(
      /couldn't switch tasks/i,
    );
  });

  const ENDED_ELSEWHERE = "That session was already wrapped up somewhere else.";
  const pickerRegion = () =>
    screen.getByRole("region", { name: /tasks for this session/i });

  it("lands on the picker, not on retry copy, when a switch 409s on a session that has ended", async () => {
    const onEnd = vi.fn();
    route({
      // The mount read, then the probe the 409 sets off: nothing is open.
      [GET_ACTIVE]: sequence(ok(TWO_TASK_SESSION), noContent),
      [LIST_TASKS]: ok([task({ id: "t1", title: "Write spec" })]),
      [switchKey("s1")]: json(409, { error: "Conflict" }),
    });

    const { onSessionChange } = await renderFocus({ onEnd });
    const tapped = row(/^Sharpen knives/);
    tapped.focus();
    fireEvent.click(tapped);
    await settle();
    await settle();

    expect(callsTo("GET", ACTIVE)).toHaveLength(2);
    expect(screen.getByRole("alert")).toHaveTextContent(ENDED_ELSEWHERE);
    expect(
      screen.queryByText(/couldn't switch tasks/i),
    ).not.toBeInTheDocument();
    // The clock went with the session it was counting.
    expect(screen.queryByText("Time remaining")).not.toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: /tasks for this session/i }),
    ).toBeInTheDocument();
    // The row that was tapped is gone; focus is on the picker, not the page.
    expect(pickerRegion()).toHaveFocus();
    expect(onSessionChange).toHaveBeenLastCalledWith(null);
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it("treats a different session being open as this one having ended", async () => {
    route({
      [GET_ACTIVE]: sequence(
        ok(TWO_TASK_SESSION),
        ok(session({ id: "s2", tasks: [sessionTask({ title: "Elsewhere" })] })),
      ),
      [LIST_TASKS]: ok([]),
      [switchKey("s1")]: json(409, { error: "Conflict" }),
    });

    const { onSessionChange } = await renderFocus();
    fireEvent.click(row(/^Sharpen knives/));
    await settle();
    await settle();

    expect(screen.getByRole("alert")).toHaveTextContent(ENDED_ELSEWHERE);
    expect(screen.queryByText("Time remaining")).not.toBeInTheDocument();
    expect(onSessionChange).toHaveBeenLastCalledWith(null);
  });

  it("adopts the probed session and asks for a retry when a switch 409s on a session still open", async () => {
    // A genuine lost race: the session is still this one, but it moved on
    // underneath this screen — another tab extended it and switched tasks.
    const moved = {
      ...TWO_TASK_SESSION,
      plannedMin: 40,
      openSegment: {
        id: "seg2",
        taskId: "t2",
        startedAt: new Date(NOW).toISOString(),
        endedAt: null,
      },
    };
    route({
      [GET_ACTIVE]: sequence(ok(TWO_TASK_SESSION), ok(moved)),
      [switchKey("s1")]: json(409, { error: "Conflict" }),
    });

    const { onSessionChange } = await renderFocus();
    expect(screen.getByText("Planned: 25 minutes.")).toBeInTheDocument();

    fireEvent.click(row(/^Sharpen knives/));
    await settle();
    await settle();

    expect(screen.getByRole("alert")).toHaveTextContent(
      /couldn't switch tasks/i,
    );
    expect(screen.queryByText(ENDED_ELSEWHERE)).not.toBeInTheDocument();
    // Still running, on the probe's copy of it.
    expect(screen.getByText("Time remaining")).toBeInTheDocument();
    expect(screen.getByText("Planned: 40 minutes.")).toBeInTheDocument();
    expect(currentRowName()).toContain("Sharpen knives, Working on this now");
    expect(onSessionChange).toHaveBeenLastCalledWith(moved);
  });

  it("asks for a retry, session untouched, when the probe after a switch 409 fails", async () => {
    route({
      [GET_ACTIVE]: sequence(ok(TWO_TASK_SESSION), offline),
      [switchKey("s1")]: json(409, { error: "Conflict" }),
    });

    await renderFocus();
    fireEvent.click(row(/^Sharpen knives/));
    await settle();
    await settle();

    expect(screen.getByRole("alert")).toHaveTextContent(
      /couldn't switch tasks/i,
    );
    expect(screen.getByText("Time remaining")).toBeInTheDocument();
    expect(currentRowName()).toContain("Write spec, Working on this now");
  });

  it("holds every session mutation until the probe after a 409 has answered", async () => {
    const probe = deferred();
    route({
      [GET_ACTIVE]: sequence(ok(TWO_TASK_SESSION), () => probe.promise),
      [LIST_TASKS]: ok([]),
      [switchKey("s1")]: json(409, { error: "Conflict" }),
    });

    await renderFocus();
    fireEvent.click(row(/^Sharpen knives/));
    await settle();

    // Refused, but not yet known why: nothing else may be sent at a session
    // that may no longer exist.
    expect(screen.getByRole("button", { name: "Add 10 min" })).toBeDisabled();
    fireEvent.click(row(/^Write spec/));
    expect(callsTo("POST", `${SESSIONS}/s1/switch`)).toHaveLength(1);

    await act(async () => {
      probe.resolve(new Response(null, { status: 204 }));
      await probe.promise;
    });
    await settle();

    expect(screen.getByRole("alert")).toHaveTextContent(ENDED_ELSEWHERE);
  });

  it("ignores a second tap while a switch is unanswered", async () => {
    const switched = deferred();
    route({
      [GET_ACTIVE]: ok(TWO_TASK_SESSION),
      [switchKey("s1")]: () => switched.promise,
    });

    await renderFocus();
    fireEvent.click(row(/^Sharpen knives/));
    fireEvent.click(row(/^Write spec/));

    expect(callsTo("POST", `${SESSIONS}/s1/switch`)).toHaveLength(1);
    expect(currentRowName()).toContain("Sharpen knives, Working on this now");

    await act(async () => {
      switched.resolve(
        jsonResponse(200, {
          ...TWO_TASK_SESSION,
          openSegment: {
            id: "seg2",
            taskId: "t2",
            startedAt: new Date(NOW).toISOString(),
            endedAt: null,
          },
        }),
      );
      await switched.promise;
    });
    await settle();

    expect(callsTo("POST", `${SESSIONS}/s1/switch`)).toHaveLength(1);
  });

  it("spends no request on a tap on the task already open", async () => {
    route({ [GET_ACTIVE]: ok(TWO_TASK_SESSION) });

    await renderFocus();
    fireEvent.click(row(/^Write spec, Working on this now/));
    await settle();

    expect(callsTo("POST", `${SESSIONS}/s1/switch`)).toHaveLength(0);
    expect(currentRowName()).toContain("Write spec, Working on this now");
  });

  it("leaves the countdown alone when the clock moves to another task", async () => {
    route({
      [GET_ACTIVE]: ok({
        ...TWO_TASK_SESSION,
        startedAt: startedMinutesAgo(10),
      }),
      [switchKey("s1")]: ok({
        ...TWO_TASK_SESSION,
        startedAt: startedMinutesAgo(10),
        // The new segment starts now; the session's own clock does not.
        openSegment: {
          id: "seg2",
          taskId: "t2",
          startedAt: new Date(NOW).toISOString(),
          endedAt: null,
        },
      }),
    });

    await renderFocus();
    expect(digits()).toBe("15:00");

    fireEvent.click(row(/^Sharpen knives/));
    await settle();

    expect(digits()).toBe("15:00");
  });

  it("carries each task's own prior note onto its row", async () => {
    route({ [GET_ACTIVE]: ok(TWO_TASK_SESSION) });

    await renderFocus();

    expect(
      within(row(/^Sharpen knives/)).getByText(
        "Where you left off: stopped at the boning knife",
      ),
    ).toBeInTheDocument();
    // Said in the row's name too, not left to the small print.
    expect(
      row(/^Sharpen knives, Kitchen, 15 min, Where you left off:/),
    ).toBeInTheDocument();
    // The other task has never been in an ended session: no stray line, and
    // nothing about it in the row's name either.
    expect(
      within(row(/^Write spec/)).queryByText(/where you left off/i),
    ).not.toBeInTheDocument();
    expect(row(/^Write spec/)).toHaveAccessibleName(
      "Write spec, Working on this now, key 1",
    );
  });

  it("highlights the session's first task when the server reports no open segment", async () => {
    route({
      [GET_ACTIVE]: ok({ ...TWO_TASK_SESSION, openSegment: null }),
    });

    await renderFocus();

    // Reachable in the window around an end request: no highlight at all
    // would be worse than naming the first task.
    expect(currentRowName()).toContain("Write spec, Working on this now");
  });
});

describe("Focus extend", () => {
  const ONE_TASK = [sessionTask({ taskId: "t1", title: "Write spec" })];

  it("sends the new total and shows it on the clock", async () => {
    route({
      [GET_ACTIVE]: ok(
        session({
          startedAt: startedMinutesAgo(10),
          plannedMin: 25,
          tasks: ONE_TASK,
        }),
      ),
      [extendKey("s1")]: ok(
        session({
          startedAt: startedMinutesAgo(10),
          plannedMin: 35,
          tasks: ONE_TASK,
        }),
      ),
    });

    await renderFocus();
    expect(digits()).toBe("15:00");

    fireEvent.click(screen.getByRole("button", { name: "Add 10 min" }));
    await settle();

    // The total, not the increment: a retry cannot stack a second extension.
    expect(fetchMock).toHaveBeenCalledWith(
      `${SESSIONS}/s1`,
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ plannedMin: 35 }),
      }),
    );
    expect(digits()).toBe("25:00");
    expect(screen.getByText("Planned: 35 minutes.")).toBeInTheDocument();
  });

  it("sends 25 as a total too, from the second step", async () => {
    route({
      [GET_ACTIVE]: ok(session({ plannedMin: 50, tasks: ONE_TASK })),
      [extendKey("s1")]: ok(session({ plannedMin: 75, tasks: ONE_TASK })),
    });

    await renderFocus();
    fireEvent.click(screen.getByRole("button", { name: "Add 25 min" }));
    await settle();

    expect(fetchMock).toHaveBeenCalledWith(
      `${SESSIONS}/s1`,
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ plannedMin: 75 }),
      }),
    );
    expect(digits()).toBe("1:15:00");
  });

  it("reports a refused extend and leaves the planned length alone", async () => {
    route({
      [GET_ACTIVE]: ok(session({ plannedMin: 25, tasks: ONE_TASK })),
      [extendKey("s1")]: json(500, { error: "Internal error" }),
    });

    await renderFocus();
    fireEvent.click(screen.getByRole("button", { name: "Add 10 min" }));
    await settle();

    expect(screen.getByRole("alert")).toHaveTextContent(
      /couldn't add the time/i,
    );
    expect(screen.getByText("Planned: 25 minutes.")).toBeInTheDocument();
    expect(digits()).toBe("25:00");
    // Released for the retry it just invited.
    expect(screen.getByRole("button", { name: "Add 10 min" })).toBeEnabled();
  });

  it("lands on the picker, not on retry copy, when an extend 409s on a session that has ended", async () => {
    const onEnd = vi.fn();
    route({
      // The mount read, then the probe the 409 sets off: nothing is open.
      [GET_ACTIVE]: sequence(
        ok(session({ plannedMin: 25, tasks: ONE_TASK })),
        noContent,
      ),
      [LIST_TASKS]: ok([task({ id: "t1", title: "Write spec" })]),
      [extendKey("s1")]: json(409, { error: "Conflict" }),
    });

    const { onSessionChange } = await renderFocus({ onEnd });
    const add = screen.getByRole("button", { name: "Add 10 min" });
    add.focus();
    fireEvent.click(add);
    await settle();
    await settle();

    expect(callsTo("GET", ACTIVE)).toHaveLength(2);
    expect(screen.getByRole("alert")).toHaveTextContent(
      "That session was already wrapped up somewhere else.",
    );
    expect(
      screen.queryByText(/couldn't add the time/i),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Time remaining")).not.toBeInTheDocument();
    expect(
      screen.getByRole("region", { name: /tasks for this session/i }),
    ).toHaveFocus();
    expect(onSessionChange).toHaveBeenLastCalledWith(null);
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it("adopts the probed session and asks for a retry when an extend 409s on a session still open", async () => {
    // A genuine lost race: another tab already extended this same session.
    const extendedElsewhere = session({ plannedMin: 50, tasks: ONE_TASK });
    route({
      [GET_ACTIVE]: sequence(
        ok(session({ plannedMin: 25, tasks: ONE_TASK })),
        ok(extendedElsewhere),
      ),
      [extendKey("s1")]: json(409, { error: "Conflict" }),
    });

    const { onSessionChange } = await renderFocus();
    fireEvent.click(screen.getByRole("button", { name: "Add 10 min" }));
    await settle();
    await settle();

    expect(screen.getByRole("alert")).toHaveTextContent(
      /couldn't add the time/i,
    );
    expect(screen.getByText("Planned: 50 minutes.")).toBeInTheDocument();
    expect(digits()).toBe("50:00");
    expect(onSessionChange).toHaveBeenLastCalledWith(extendedElsewhere);
    // Released for the retry it just invited.
    expect(screen.getByRole("button", { name: "Add 10 min" })).toBeEnabled();
  });

  it("asks for a retry, session untouched, when the probe after an extend 409 fails", async () => {
    route({
      [GET_ACTIVE]: sequence(
        ok(session({ plannedMin: 25, tasks: ONE_TASK })),
        offline,
      ),
      [extendKey("s1")]: json(409, { error: "Conflict" }),
    });

    await renderFocus();
    fireEvent.click(screen.getByRole("button", { name: "Add 10 min" }));
    await settle();
    await settle();

    expect(screen.getByRole("alert")).toHaveTextContent(
      /couldn't add the time/i,
    );
    expect(screen.getByText("Planned: 25 minutes.")).toBeInTheDocument();
  });

  it("only disables the step that would pass the 600-minute ceiling", async () => {
    route({ [GET_ACTIVE]: ok(session({ plannedMin: 580, tasks: ONE_TASK })) });

    await renderFocus();

    // 590 is fine; 605 is a total the server would refuse.
    expect(screen.getByRole("button", { name: "Add 10 min" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Add 25 min" })).toBeDisabled();
  });

  it("allows the step that lands exactly on 600", async () => {
    route({ [GET_ACTIVE]: ok(session({ plannedMin: 575, tasks: ONE_TASK })) });

    await renderFocus();

    expect(screen.getByRole("button", { name: "Add 25 min" })).toBeEnabled();
  });

  it("disables both steps once no extend could be accepted", async () => {
    route({ [GET_ACTIVE]: ok(session({ plannedMin: 600, tasks: ONE_TASK })) });

    await renderFocus();

    expect(screen.getByRole("button", { name: "Add 10 min" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Add 25 min" })).toBeDisabled();
  });

  it("holds both steps while one extend is in flight", async () => {
    const extend = deferred();
    route({
      [GET_ACTIVE]: ok(session({ plannedMin: 25, tasks: ONE_TASK })),
      [extendKey("s1")]: () => extend.promise,
    });

    await renderFocus();
    fireEvent.click(screen.getByRole("button", { name: "Add 10 min" }));

    expect(screen.getByRole("button", { name: "Add 10 min" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Add 25 min" })).toBeDisabled();

    await act(async () => {
      extend.resolve(
        jsonResponse(200, session({ plannedMin: 35, tasks: ONE_TASK })),
      );
      await extend.promise;
    });
    await settle();

    expect(screen.getByRole("button", { name: "Add 10 min" })).toBeEnabled();
  });

  it("reports the extended session up to the shell", async () => {
    route({
      [GET_ACTIVE]: ok(session({ plannedMin: 25, tasks: ONE_TASK })),
      [extendKey("s1")]: ok(session({ plannedMin: 35, tasks: ONE_TASK })),
    });

    const { onSessionChange } = await renderFocus();
    fireEvent.click(screen.getByRole("button", { name: "Add 10 min" }));
    await settle();

    expect(onSessionChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ plannedMin: 35 }),
    );
  });
});

describe("Focus mutation guard", () => {
  const TWO_TASK_SESSION = session({
    tasks: [
      sessionTask({ taskId: "t1", title: "Write spec" }),
      sessionTask({ taskId: "t2", title: "Sharpen knives" }),
    ],
  });

  const row = (name: RegExp) => screen.getByRole("button", { name });

  it("disables both extend steps while a switch is unanswered, then releases them", async () => {
    const switched = deferred();
    route({
      [GET_ACTIVE]: ok(TWO_TASK_SESSION),
      [switchKey("s1")]: () => switched.promise,
    });

    await renderFocus();
    fireEvent.click(row(/^Sharpen knives/));

    const addTen = screen.getByRole("button", { name: "Add 10 min" });
    const addTwentyFive = screen.getByRole("button", { name: "Add 25 min" });
    expect(addTen).toBeDisabled();
    expect(addTwentyFive).toBeDisabled();

    // Disabled is not merely cosmetic: the tap must not reach the server.
    fireEvent.click(addTen);
    expect(callsTo("PATCH", `${SESSIONS}/s1`)).toHaveLength(0);

    await act(async () => {
      switched.resolve(
        jsonResponse(200, {
          ...TWO_TASK_SESSION,
          openSegment: {
            id: "seg2",
            taskId: "t2",
            startedAt: new Date(NOW).toISOString(),
            endedAt: null,
          },
        }),
      );
      await switched.promise;
    });
    await settle();

    expect(screen.getByRole("button", { name: "Add 10 min" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Add 25 min" })).toBeEnabled();
  });

  it("blocks a switch while an extend is unanswered, then allows one once it lands", async () => {
    const extend = deferred();
    route({
      [GET_ACTIVE]: ok(TWO_TASK_SESSION),
      [extendKey("s1")]: () => extend.promise,
      [switchKey("s1")]: ok({
        ...TWO_TASK_SESSION,
        plannedMin: 35,
        openSegment: {
          id: "seg2",
          taskId: "t2",
          startedAt: new Date(NOW).toISOString(),
          endedAt: null,
        },
      }),
    });

    await renderFocus();
    fireEvent.click(screen.getByRole("button", { name: "Add 10 min" }));

    fireEvent.click(row(/^Sharpen knives/));

    // No request, and the highlight never left the task the server has open.
    expect(callsTo("POST", `${SESSIONS}/s1/switch`)).toHaveLength(0);
    expect(currentRowName()).toContain("Write spec, Working on this now");

    await act(async () => {
      extend.resolve(
        jsonResponse(200, { ...TWO_TASK_SESSION, plannedMin: 35 }),
      );
      await extend.promise;
    });
    await settle();

    fireEvent.click(row(/^Sharpen knives/));
    await settle();

    expect(callsTo("POST", `${SESSIONS}/s1/switch`)).toHaveLength(1);
    expect(currentRowName()).toContain("Sharpen knives, Working on this now");
  });
});

describe("Focus time's up", () => {
  const ONE_TASK = [sessionTask({ taskId: "t1", title: "Write spec" })];

  it("announces the bell and still offers an extend", async () => {
    route({
      [GET_ACTIVE]: ok(
        session({
          startedAt: startedMinutesAgo(25),
          plannedMin: 25,
          tasks: ONE_TASK,
        }),
      ),
      [extendKey("s1")]: ok(
        session({
          startedAt: startedMinutesAgo(25),
          plannedMin: 35,
          tasks: ONE_TASK,
        }),
      ),
    });

    await renderFocus();

    expect(digits()).toBe("0:00");
    expect(
      screen.getByText(/time's up — wrap up or extend/i),
    ).toBeInTheDocument();
    // Extending is exactly what "time's up" offers.
    const addTen = screen.getByRole("button", { name: "Add 10 min" });
    expect(addTen).toBeEnabled();

    fireEvent.click(addTen);
    await settle();

    expect(digits()).toBe("10:00");
    expect(screen.queryByText(/time's up/i)).not.toBeInTheDocument();
  });

  it("extends from now once expired, so the full added time is on the clock", async () => {
    route({
      [GET_ACTIVE]: ok(
        session({
          startedAt: startedMinutesAgo(28),
          plannedMin: 25,
          tasks: ONE_TASK,
        }),
      ),
      [extendKey("s1")]: ok(
        session({
          startedAt: startedMinutesAgo(28),
          plannedMin: 38,
          tasks: ONE_TASK,
        }),
      ),
    });

    await renderFocus();
    expect(digits()).toBe("0:00");

    fireEvent.click(screen.getByRole("button", { name: "Add 10 min" }));
    await settle();

    // ceil(28 elapsed) + 10, not 25 + 10: raising the old total would let
    // the 3-minute overrun eat the extension down to 7:00.
    expect(fetchMock).toHaveBeenCalledWith(
      `${SESSIONS}/s1`,
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ plannedMin: 38 }),
      }),
    );
    expect(digits()).toBe("10:00");
  });

  it("still yields the full added time when the overrun outruns it", async () => {
    route({
      [GET_ACTIVE]: ok(
        session({
          startedAt: startedMinutesAgo(40),
          plannedMin: 25,
          tasks: ONE_TASK,
        }),
      ),
      [extendKey("s1")]: ok(
        session({
          startedAt: startedMinutesAgo(40),
          plannedMin: 50,
          tasks: ONE_TASK,
        }),
      ),
    });

    await renderFocus();
    expect(digits()).toBe("0:00");

    fireEvent.click(screen.getByRole("button", { name: "Add 10 min" }));
    await settle();

    // 15 minutes over on a 25-minute session: the old arithmetic would ask
    // for 35 total — already behind the clock, a button that does nothing.
    expect(fetchMock).toHaveBeenCalledWith(
      `${SESSIONS}/s1`,
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ plannedMin: 50 }),
      }),
    );
    expect(digits()).toBe("10:00");
  });

  it("is deterministic at exactly zero remaining", async () => {
    route({
      [GET_ACTIVE]: ok(
        session({
          startedAt: startedMinutesAgo(25),
          plannedMin: 25,
          tasks: ONE_TASK,
        }),
      ),
      [extendKey("s1")]: ok(
        session({
          startedAt: startedMinutesAgo(25),
          plannedMin: 35,
          tasks: ONE_TASK,
        }),
      ),
    });

    await renderFocus();
    expect(digits()).toBe("0:00");

    fireEvent.click(screen.getByRole("button", { name: "Add 10 min" }));
    await settle();

    // Zero remaining takes the from-now branch (`<= 0`), where the two
    // arithmetics agree: ceil(25 elapsed) + 10 and 25 + 10 are both 35 — the
    // boundary press cannot land anywhere but 10:00.
    expect(fetchMock).toHaveBeenCalledWith(
      `${SESSIONS}/s1`,
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ plannedMin: 35 }),
      }),
    );
    expect(digits()).toBe("10:00");
  });

  it("disables both extends once the overrun is past the cap", async () => {
    route({
      [GET_ACTIVE]: ok(
        session({
          startedAt: startedMinutesAgo(601),
          plannedMin: 25,
          tasks: ONE_TASK,
        }),
      ),
    });

    await renderFocus();
    expect(digits()).toBe("0:00");

    // ceil(601 elapsed) + 10 is already past 600: an enabled button here
    // would be one whose press the handler silently refuses.
    const addTen = screen.getByRole("button", { name: "Add 10 min" });
    expect(addTen).toBeDisabled();
    expect(screen.getByRole("button", { name: "Add 25 min" })).toBeDisabled();
    expect(screen.getByText(/tops out at 600 minutes/i)).toBeInTheDocument();

    // Disabled is not merely cosmetic: the tap must not reach the server.
    fireEvent.click(addTen);
    expect(callsTo("PATCH", `${SESSIONS}/s1`)).toHaveLength(0);
  });

  it("keeps extend alive just under the cap, on the from-now total", async () => {
    route({
      [GET_ACTIVE]: ok(
        session({
          startedAt: startedMinutesAgo(580),
          plannedMin: 25,
          tasks: ONE_TASK,
        }),
      ),
      [extendKey("s1")]: ok(
        session({
          startedAt: startedMinutesAgo(580),
          plannedMin: 590,
          tasks: ONE_TASK,
        }),
      ),
    });

    await renderFocus();

    // 580 + 10 fits; 580 + 25 is a total the server would refuse — the same
    // branch split the press itself uses.
    const addTen = screen.getByRole("button", { name: "Add 10 min" });
    expect(addTen).toBeEnabled();
    expect(screen.getByRole("button", { name: "Add 25 min" })).toBeDisabled();

    fireEvent.click(addTen);
    await settle();

    expect(fetchMock).toHaveBeenCalledWith(
      `${SESSIONS}/s1`,
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ plannedMin: 590 }),
      }),
    );
    expect(digits()).toBe("10:00");
  });

  it("retires a step as the overrun grows past what the cap can hold", async () => {
    route({
      [GET_ACTIVE]: ok(
        session({
          startedAt: startedMinutesAgo(589),
          plannedMin: 25,
          tasks: ONE_TASK,
        }),
      ),
    });

    await renderFocus();
    expect(screen.getByRole("button", { name: "Add 10 min" })).toBeEnabled();

    // Two minutes later the from-now total has crossed 600: the expired
    // screen's own tick is what carries the button over to disabled.
    act(() => {
      vi.advanceTimersByTime(2 * MINUTE);
    });

    expect(screen.getByRole("button", { name: "Add 10 min" })).toBeDisabled();
  });

  it("crosses zero on its own while the screen is open", async () => {
    route({
      [GET_ACTIVE]: ok(
        session({
          startedAt: startedMinutesAgo(24),
          plannedMin: 25,
          tasks: ONE_TASK,
        }),
      ),
    });

    await renderFocus();
    expect(digits()).toBe("1:00");
    expect(screen.queryByText(/time's up/i)).not.toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(60_000);
    });

    expect(digits()).toBe("0:00");
    expect(screen.getByText(/time's up/i)).toBeInTheDocument();
  });
});

describe("Focus end", () => {
  const ONE_TASK = [sessionTask({ taskId: "t1", title: "Write spec" })];
  const TWO_TASKS = [
    sessionTask({ taskId: "t1", title: "Write spec" }),
    sessionTask({ taskId: "t2", title: "Sharpen knives" }),
  ];
  const OPEN_TASKS = [
    task({ id: "t1", title: "Write spec" }),
    task({ id: "t2", title: "Sharpen knives" }),
  ];

  /** The end route's answer; nothing on this screen reads its body. */
  const ended = (tasks: SessionTaskDto[]): EndedSessionDto => ({
    id: "s1",
    plannedMin: 25,
    startedAt: new Date(NOW).toISOString(),
    endedAt: new Date(NOW).toISOString(),
    tasks,
    segments: tasks.map((entry, index) => ({
      id: `seg${String(index + 1)}`,
      taskId: entry.taskId,
      startedAt: new Date(NOW).toISOString(),
      endedAt: new Date(NOW).toISOString(),
    })),
  });

  const open = () => {
    fireEvent.click(screen.getByRole("button", { name: "End session" }));
  };

  /** One task's block in the dialog: a fieldset whose legend is its title. */
  const taskGroup = (title: string) =>
    screen.getByRole("group", { name: title });

  const choose = (title: string, outcome: string) => {
    fireEvent.click(
      within(taskGroup(title)).getByRole("radio", { name: outcome }),
    );
  };

  const outcomeRadio = (title: string, outcome: string) =>
    within(taskGroup(title)).getByRole("radio", { name: outcome });

  const noteField = (title: string) =>
    within(taskGroup(title)).getByRole("textbox", {
      name: "Where did you leave off? (optional)",
    });

  const writeNote = (title: string, text: string) => {
    fireEvent.change(noteField(title), { target: { value: text } });
  };

  const submitButton = () =>
    screen.getByRole("button", {
      name: /save and end session|ending session/i,
    });

  /** The body of the one end request, parsed — the payload under test. */
  const endPayload = (): unknown => {
    const calls = callsTo("POST", `${SESSIONS}/s1/end`);
    expect(calls).toHaveLength(1);

    return JSON.parse(String(calls[0]?.[1]?.body ?? "null"));
  };

  it("keeps the submit dead until every task has an outcome", async () => {
    route({ [GET_ACTIVE]: ok(session({ tasks: TWO_TASKS })) });

    await renderFocus();
    open();

    expect(
      screen.getByRole("heading", { name: "How did this session go?" }),
    ).toBeInTheDocument();
    expect(submitButton()).toBeDisabled();

    choose("Write spec", "Done");

    // One of two answered is still not an answer for the session.
    expect(submitButton()).toBeDisabled();
    expect(submitButton()).toHaveAccessibleDescription(
      "Pick an outcome for every task to finish.",
    );

    choose("Sharpen knives", "Not started");

    expect(submitButton()).toBeEnabled();
    expect(
      screen.queryByText("Pick an outcome for every task to finish."),
    ).not.toBeInTheDocument();
  });

  it("sends an outcome for every task in the session and leaves a blank note out", async () => {
    const onEnd = vi.fn();
    route({
      [GET_ACTIVE]: ok(session({ tasks: TWO_TASKS })),
      [LIST_TASKS]: ok([]),
      [endKey("s1")]: ok(ended(TWO_TASKS)),
    });

    await renderFocus({ onEnd });
    open();

    choose("Write spec", "Partial");
    writeNote("Write spec", "  stopped at the appendix  ");
    choose("Sharpen knives", "Done");
    // Whitespace is not a note: the route trims and then refuses an empty one,
    // so this task's entry must carry no `note` key at all.
    writeNote("Sharpen knives", "   ");
    fireEvent.click(submitButton());
    await settle();

    expect(endPayload()).toEqual({
      tasks: [
        { taskId: "t1", outcome: "PARTIAL", note: "stopped at the appendix" },
        { taskId: "t2", outcome: "DONE" },
      ],
    });
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it("stops the note at the server's 2000-character ceiling and counts down to it", async () => {
    route({ [GET_ACTIVE]: ok(session({ tasks: ONE_TASK })) });

    await renderFocus();
    open();

    expect(noteField("Write spec")).toHaveAttribute("maxlength", "2000");
    // Quiet while the cap is far away, rather than counting from the first
    // keystroke.
    expect(
      within(taskGroup("Write spec")).queryByText(/characters left\./),
    ).not.toBeInTheDocument();

    writeNote("Write spec", "x".repeat(1900));

    expect(
      within(taskGroup("Write spec")).getByText("100 characters left."),
    ).toBeInTheDocument();
    expect(noteField("Write spec")).toHaveAccessibleDescription(
      "100 characters left.",
    );
  });

  it("warns that the time will be split evenly when no switch was recorded", async () => {
    route({ [GET_ACTIVE]: ok(session({ tasks: TWO_TASKS })) });

    await renderFocus();
    open();

    expect(
      screen.getByText(
        "No task switches were recorded, so this session's time is split evenly across its tasks.",
      ),
    ).toBeInTheDocument();
  });

  it("says nothing about an even split for a single-task session", async () => {
    route({ [GET_ACTIVE]: ok(session({ tasks: ONE_TASK })) });

    await renderFocus();
    open();

    // Nothing to split: one task gets the session's whole time either way.
    expect(screen.queryByText(/split evenly/i)).not.toBeInTheDocument();
  });

  it("says nothing about an even split once a switch has moved the segment", async () => {
    route({
      [GET_ACTIVE]: ok(
        session({
          startedAt: startedMinutesAgo(10),
          tasks: TWO_TASKS,
          // A segment that opened after the session did: a switch happened, so
          // the server has real per-task time to divide.
          openSegment: {
            id: "seg2",
            taskId: "t2",
            startedAt: startedMinutesAgo(4),
            endedAt: null,
          },
        }),
      ),
    });

    await renderFocus();
    open();

    expect(screen.queryByText(/split evenly/i)).not.toBeInTheDocument();
  });

  it("ends the session once however many times the submit is clicked", async () => {
    const end = deferred();
    route({
      [GET_ACTIVE]: ok(session({ tasks: ONE_TASK })),
      [LIST_TASKS]: ok([]),
      [endKey("s1")]: () => end.promise,
    });

    await renderFocus();
    open();
    choose("Write spec", "Done");

    // Both taps in one act, so the second lands before React has had a chance
    // to re-render the button as disabled — the impatient double tap, which the
    // disabled attribute alone does not catch.
    const button = submitButton();
    act(() => {
      fireEvent.click(button);
      fireEvent.click(button);
    });

    // A double tap must not record the session twice; the in-flight label is
    // what explains the second one away.
    expect(callsTo("POST", `${SESSIONS}/s1/end`)).toHaveLength(1);
    expect(
      screen.getByRole("button", { name: "Ending session…" }),
    ).toBeDisabled();

    await act(async () => {
      end.resolve(jsonResponse(200, ended(ONE_TASK)));
      await end.promise;
    });
    await settle();

    expect(callsTo("POST", `${SESSIONS}/s1/end`)).toHaveLength(1);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("keeps the answers in the dialog when the end fails, and lets the retry through", async () => {
    route({
      [GET_ACTIVE]: ok(session({ tasks: TWO_TASKS })),
      [LIST_TASKS]: ok([]),
      [endKey("s1")]: sequence(
        json(500, { error: "Internal error" }),
        ok(ended(TWO_TASKS)),
      ),
    });

    await renderFocus();
    open();
    choose("Write spec", "Done");
    writeNote("Write spec", "spec is filed");
    choose("Sharpen knives", "Partial");
    fireEvent.click(submitButton());
    await settle();

    expect(
      within(screen.getByRole("dialog")).getByRole("alert"),
    ).toHaveTextContent("Couldn't end the session. Please try again.");
    // Nothing retyped for the retry: the outcomes and the note are still there.
    expect(outcomeRadio("Write spec", "Done")).toBeChecked();
    expect(outcomeRadio("Sharpen knives", "Partial")).toBeChecked();
    expect(noteField("Write spec")).toHaveValue("spec is filed");

    fireEvent.click(submitButton());
    await settle();

    expect(callsTo("POST", `${SESSIONS}/s1/end`)).toHaveLength(2);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: /tasks for this session/i }),
    ).toBeInTheDocument();
  });

  it("ignores Escape while the end is in flight, so the failure lands in the dialog", async () => {
    const end = deferred();
    route({
      [GET_ACTIVE]: ok(session({ tasks: ONE_TASK })),
      [LIST_TASKS]: ok([]),
      [endKey("s1")]: () => end.promise,
    });

    await renderFocus();
    open();
    choose("Write spec", "Done");
    fireEvent.click(submitButton());
    fireEvent.keyDown(document, { key: "Escape" });

    // There is no cancelling a request already sent, and closing on top of one
    // would leave its failure with nowhere to be read.
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    await act(async () => {
      end.resolve(jsonResponse(500, { error: "Internal error" }));
      await end.promise;
    });
    await settle();

    expect(
      within(screen.getByRole("dialog")).getByRole("alert"),
    ).toHaveTextContent("Couldn't end the session. Please try again.");
  });

  it("drops the end failure when the dialog is closed, keeping the answers", async () => {
    route({
      [GET_ACTIVE]: ok(session({ tasks: ONE_TASK })),
      [LIST_TASKS]: ok([]),
      [endKey("s1")]: json(500, { error: "Internal error" }),
    });

    await renderFocus();
    open();
    choose("Write spec", "Partial");
    writeNote("Write spec", "stopped at the appendix");
    fireEvent.click(submitButton());
    await settle();

    expect(
      within(screen.getByRole("dialog")).getByRole("alert"),
    ).toHaveTextContent("Couldn't end the session. Please try again.");

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    open();

    // The message was about an attempt the user walked away from; the answers
    // it was about are still what the retry would send.
    expect(
      within(screen.getByRole("dialog")).queryByRole("alert"),
    ).not.toBeInTheDocument();
    expect(outcomeRadio("Write spec", "Partial")).toBeChecked();
    expect(noteField("Write spec")).toHaveValue("stopped at the appendix");
  });

  it("lands on the picker with a line of explanation when the end 409s", async () => {
    const onEnd = vi.fn();
    route({
      [GET_ACTIVE]: ok(session({ tasks: ONE_TASK })),
      [LIST_TASKS]: ok(OPEN_TASKS),
      [endKey("s1")]: json(409, { error: "No open session" }),
    });

    const { onSessionChange } = await renderFocus({ onEnd });
    open();
    choose("Write spec", "Done");
    fireEvent.click(submitButton());
    await settle();

    // Already wrapped up elsewhere is not a failure the user can act on: it
    // settles exactly where a successful end does.
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "That session was already wrapped up somewhere else.",
    );
    expect(
      screen.getByRole("heading", { name: /tasks for this session/i }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Time remaining")).not.toBeInTheDocument();
    expect(onSessionChange).toHaveBeenLastCalledWith(null);
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it("leaves the 409's explanation behind once the next start is attempted", async () => {
    route({
      [GET_ACTIVE]: ok(session({ tasks: ONE_TASK })),
      [LIST_TASKS]: ok(OPEN_TASKS),
      [endKey("s1")]: json(409, { error: "No open session" }),
      [START]: json(500, { error: "Internal error" }),
    });

    await renderFocus();
    open();
    choose("Write spec", "Done");
    fireEvent.click(submitButton());
    await settle();

    expect(
      screen.getByText("That session was already wrapped up somewhere else."),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Write spec" }));
    fireEvent.click(startButton());
    await settle();

    // Whatever the new attempt has to report is the only line about it: the
    // session that vanished is two sessions ago by now.
    expect(
      screen.getByText("Couldn't start the session. Please try again."),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("That session was already wrapped up somewhere else."),
    ).not.toBeInTheDocument();
  });

  it("clears the picks when a session ends, so a finished task cannot start the next one", async () => {
    const first = session({ tasks: ONE_TASK });
    const second = session({
      id: "s2",
      tasks: [sessionTask({ taskId: "t2", title: "Sharpen knives" })],
    });
    route({
      [GET_ACTIVE]: sequence(noContent, ok(first), ok(second)),
      // The picker's tasks on mount, then what the outcomes left open: "Write
      // spec" was marked Done, so the re-read no longer carries it.
      [LIST_TASKS]: sequence(
        ok(OPEN_TASKS),
        ok([task({ id: "t2", title: "Sharpen knives" })]),
      ),
      [START]: sequence(json(201, first), json(201, second)),
      [endKey("s1")]: ok(ended(ONE_TASK)),
    });

    await renderFocus();
    fireEvent.click(screen.getByRole("button", { name: "Write spec" }));
    fireEvent.click(startButton());
    await settle();

    open();
    choose("Write spec", "Done");
    fireEvent.click(submitButton());
    await settle();

    // Back on the picker with nothing held over from the session that ended.
    expect(pickCount()).toHaveTextContent("No tasks picked yet.");

    fireEvent.click(screen.getByRole("button", { name: "Sharpen knives" }));
    fireEvent.click(startButton());
    await settle();

    // The finished task has no row left to unpick it from, so it must not be
    // in the payload either: the next session is only what was picked for it.
    const starts = callsTo("POST", SESSIONS);
    expect(starts).toHaveLength(2);
    expect(JSON.parse(String(starts[1]?.[1]?.body ?? "null"))).toEqual({
      plannedMin: 25,
      taskIds: ["t2"],
    });
  });

  it("leaves the session running on cancel, with what was typed still there", async () => {
    route({
      [GET_ACTIVE]: ok(session({ tasks: TWO_TASKS })),
      [LIST_TASKS]: ok([]),
    });

    await renderFocus();
    open();
    choose("Write spec", "Partial");
    writeNote("Write spec", "halfway through the appendix");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(callsTo("POST", `${SESSIONS}/s1/end`)).toHaveLength(0);

    // The clock never stopped: cancelling is "not yet", not "ended".
    expect(digits()).toBe("25:00");
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(digits()).toBe("24:00");

    open();

    expect(outcomeRadio("Write spec", "Partial")).toBeChecked();
    expect(noteField("Write spec")).toHaveValue("halfway through the appendix");
  });

  it("closes on Escape without ending the session or losing the answers", async () => {
    route({
      [GET_ACTIVE]: ok(session({ tasks: ONE_TASK })),
      [LIST_TASKS]: ok([]),
    });

    await renderFocus();
    open();
    choose("Write spec", "Done");
    fireEvent.keyDown(document, { key: "Escape" });

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(callsTo("POST", `${SESSIONS}/s1/end`)).toHaveLength(0);
    expect(screen.getByText("Time remaining")).toBeInTheDocument();

    open();

    expect(outcomeRadio("Write spec", "Done")).toBeChecked();
  });

  it("offers the finish button at the bell without opening anything by itself", async () => {
    route({
      [GET_ACTIVE]: ok(
        session({
          startedAt: startedMinutesAgo(25),
          plannedMin: 25,
          tasks: ONE_TASK,
        }),
      ),
    });

    await renderFocus();

    expect(digits()).toBe("0:00");
    expect(
      screen.getByRole("button", { name: "Finish session" }),
    ).toBeEnabled();
    // Nothing on this screen ends a session on its own, and a session past its
    // time is still the user's to extend.
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add 10 min" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Add 25 min" })).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "Finish session" }));

    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("only offers the finish button once the countdown has run out", async () => {
    route({
      [GET_ACTIVE]: ok(
        session({ startedAt: startedMinutesAgo(24), tasks: ONE_TASK }),
      ),
    });

    await renderFocus();

    // Ending early is always on offer; the prominent one belongs to the bell.
    expect(screen.getByRole("button", { name: "End session" })).toBeEnabled();
    expect(
      screen.queryByRole("button", { name: "Finish session" }),
    ).not.toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(60_000);
    });

    expect(
      screen.getByRole("button", { name: "Finish session" }),
    ).toBeInTheDocument();
  });
});

describe("Focus switch nudge", () => {
  const TWO_TASKS = [
    sessionTask({ taskId: "t1", title: "Write spec" }),
    sessionTask({ taskId: "t2", title: "Sharpen knives" }),
  ];
  const SECOND = 1000;

  /** Moves the faked clock, and every interval on it, forward. */
  const advance = (ms: number) => {
    act(() => {
      vi.advanceTimersByTime(ms);
    });
  };

  /**
   * A switch answered as the server would: a new segment on `taskId`, opened
   * at whatever the faked clock reads when the request lands.
   */
  const switchedTo = (taskId: string) => () =>
    Promise.resolve(
      jsonResponse(200, {
        ...session({ tasks: TWO_TASKS }),
        openSegment: {
          id: `seg-${taskId}-${String(Date.now())}`,
          taskId,
          startedAt: new Date(Date.now()).toISOString(),
          endedAt: null,
        },
      }),
    );

  const question = () => screen.queryByText(/^Still on /);
  const stillOn = () =>
    screen.getByRole("button", { name: "Yes, still on it" });
  const switchTo = (title: string) =>
    screen.getByRole("button", { name: `Switch to ${title}` });
  const listRow = (name: RegExp) => screen.getByRole("button", { name });
  const timerCard = () =>
    screen.getByRole("region", { name: "Running session" });

  it("asks at fifteen minutes on one task, not a second before", async () => {
    route({ [GET_ACTIVE]: ok(session({ tasks: TWO_TASKS })) });

    await renderFocus();
    advance(15 * MINUTE - SECOND);

    expect(question()).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Yes, still on it" }),
    ).not.toBeInTheDocument();

    advance(SECOND);

    // Inside the timer card, naming the task the clock is on.
    const prompt = within(timerCard()).getByText("Still on “Write spec”?");
    expect(prompt).toBeInTheDocument();
    expect(
      within(timerCard()).getByRole("button", { name: "Yes, still on it" }),
    ).toBeInTheDocument();
    expect(
      within(timerCard()).getByRole("button", {
        name: "Switch to Sharpen knives",
      }),
    ).toBeInTheDocument();
    // One button per *other* task: none for the one it is asking about.
    expect(
      screen.queryByRole("button", { name: "Switch to Write spec" }),
    ).not.toBeInTheDocument();
  });

  it("offers every other task, in list order", async () => {
    route({
      [GET_ACTIVE]: ok(
        session({
          tasks: [
            sessionTask({ taskId: "t1", title: "Write spec" }),
            sessionTask({ taskId: "t2", title: "Sharpen knives" }),
            sessionTask({ taskId: "t3", title: "Order fish" }),
          ],
          openSegment: {
            id: "seg1",
            taskId: "t2",
            startedAt: startedMinutesAgo(15),
            endedAt: null,
          },
        }),
      ),
    });

    await renderFocus();

    expect(screen.getByText("Still on “Sharpen knives”?")).toBeInTheDocument();
    const group = screen.getByRole("group", {
      name: "Still on “Sharpen knives”?",
    });
    expect(
      within(group)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual([
      "Yes, still on it",
      "Switch to Write spec",
      "Switch to Order fish",
    ]);
  });

  it("is already asking, once, when the session loads on a segment 20 minutes old", async () => {
    route({
      [GET_ACTIVE]: ok(
        session({
          plannedMin: 50,
          startedAt: startedMinutesAgo(20),
          tasks: TWO_TASKS,
          openSegment: {
            id: "seg1",
            taskId: "t1",
            startedAt: startedMinutesAgo(20),
            endedAt: null,
          },
        }),
      ),
    });

    await renderFocus();

    expect(screen.getAllByText(/^Still on /)).toHaveLength(1);
    expect(
      screen.getAllByRole("button", { name: "Yes, still on it" }),
    ).toHaveLength(1);

    // Still once, however long it is left standing.
    advance(5 * MINUTE);
    expect(screen.getAllByText(/^Still on /)).toHaveLength(1);
  });

  it("measures from the segment, not from the session", async () => {
    route({
      [GET_ACTIVE]: ok(
        session({
          plannedMin: 50,
          startedAt: startedMinutesAgo(30),
          tasks: TWO_TASKS,
          openSegment: {
            id: "seg2",
            taskId: "t2",
            startedAt: startedMinutesAgo(5),
            endedAt: null,
          },
        }),
      ),
    });

    await renderFocus();
    expect(question()).not.toBeInTheDocument();

    advance(10 * MINUTE);
    expect(screen.getByText("Still on “Sharpen knives”?")).toBeInTheDocument();
  });

  it("goes away on yes and asks again fifteen minutes after that", async () => {
    route({ [GET_ACTIVE]: ok(session({ plannedMin: 90, tasks: TWO_TASKS })) });

    await renderFocus();
    // Answered a little late, so the next wait visibly runs from the answer
    // and not from a multiple of the segment's start.
    advance(17 * MINUTE);
    fireEvent.click(stillOn());

    expect(question()).not.toBeInTheDocument();
    // Nothing left the client: "yes" is not a request.
    expect(fetchMock).toHaveBeenCalledTimes(1);

    advance(15 * MINUTE - SECOND);
    expect(question()).not.toBeInTheDocument();

    advance(SECOND);
    expect(screen.getByText("Still on “Write spec”?")).toBeInTheDocument();
  });

  it("switches from the prompt and starts the new segment's wait fresh", async () => {
    route({
      [GET_ACTIVE]: ok(session({ plannedMin: 90, tasks: TWO_TASKS })),
      [switchKey("s1")]: switchedTo("t2"),
    });

    await renderFocus();
    advance(15 * MINUTE);
    fireEvent.click(switchTo("Sharpen knives"));

    expect(fetchMock).toHaveBeenCalledWith(
      `${SESSIONS}/s1/switch`,
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ taskId: "t2" }),
      }),
    );
    await settle();

    expect(question()).not.toBeInTheDocument();
    expect(currentRowName()).toContain("Sharpen knives, Working on this now");

    advance(15 * MINUTE - SECOND);
    expect(question()).not.toBeInTheDocument();

    advance(SECOND);
    expect(screen.getByText("Still on “Sharpen knives”?")).toBeInTheDocument();
    expect(switchTo("Write spec")).toBeInTheDocument();
  });

  it("starts the wait fresh after a switch made from the list", async () => {
    route({
      [GET_ACTIVE]: ok(session({ plannedMin: 90, tasks: TWO_TASKS })),
      [switchKey("s1")]: switchedTo("t2"),
    });

    await renderFocus();
    advance(10 * MINUTE);
    fireEvent.click(listRow(/^Sharpen knives/));
    await settle();

    // Fifteen minutes into the session, five into the new segment.
    advance(5 * MINUTE);
    expect(question()).not.toBeInTheDocument();

    advance(10 * MINUTE - SECOND);
    expect(question()).not.toBeInTheDocument();

    advance(SECOND);
    expect(screen.getByText("Still on “Sharpen knives”?")).toBeInTheDocument();
  });

  it("does not carry a yes over onto the next segment", async () => {
    route({
      [GET_ACTIVE]: ok(session({ plannedMin: 90, tasks: TWO_TASKS })),
      // A server whose clock runs three minutes behind this one: the new
      // segment's `startedAt` is earlier than the yes below, which is the one
      // arrangement where a yes kept by time alone would still apply to it.
      [switchKey("s1")]: () =>
        Promise.resolve(
          jsonResponse(200, {
            ...session({ tasks: TWO_TASKS }),
            openSegment: {
              id: "seg2",
              taskId: "t2",
              startedAt: new Date(Date.now() - 3 * MINUTE).toISOString(),
              endedAt: null,
            },
          }),
        ),
    });

    await renderFocus();
    advance(15 * MINUTE);
    fireEvent.click(stillOn());
    advance(MINUTE);
    fireEvent.click(listRow(/^Sharpen knives/));
    await settle();

    // Fifteen minutes from the segment's own start, not from the yes that
    // answered for the segment before it.
    advance(12 * MINUTE - SECOND);
    expect(question()).not.toBeInTheDocument();

    advance(SECOND);
    expect(screen.getByText("Still on “Sharpen knives”?")).toBeInTheDocument();
  });

  it("never asks in a single-task session, even at sixty minutes", async () => {
    route({
      [GET_ACTIVE]: ok(
        session({
          plannedMin: 90,
          tasks: [sessionTask({ taskId: "t1", title: "Write spec" })],
        }),
      ),
    });

    await renderFocus();
    advance(60 * MINUTE);

    expect(question()).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Yes, still on it" }),
    ).not.toBeInTheDocument();
  });

  it("hides behind the end dialog and returns when it is cancelled", async () => {
    route({ [GET_ACTIVE]: ok(session({ plannedMin: 90, tasks: TWO_TASKS })) });

    await renderFocus();
    advance(15 * MINUTE);
    expect(question()).toBeInTheDocument();

    // End is live while the prompt is showing.
    fireEvent.click(screen.getByRole("button", { name: "End session" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(question()).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Yes, still on it" }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByText("Still on “Write spec”?")).toBeInTheDocument();
  });

  it("stays hidden when the wait runs out with the end dialog already open", async () => {
    route({ [GET_ACTIVE]: ok(session({ plannedMin: 90, tasks: TWO_TASKS })) });

    await renderFocus();
    advance(14 * MINUTE);
    fireEvent.click(screen.getByRole("button", { name: "End session" }));
    advance(2 * MINUTE);

    expect(question()).not.toBeInTheDocument();
  });

  it("leaves extend and the task list working while it is showing", async () => {
    route({
      [GET_ACTIVE]: ok(session({ tasks: TWO_TASKS })),
      [extendKey("s1")]: ok(session({ plannedMin: 35, tasks: TWO_TASKS })),
      [switchKey("s1")]: switchedTo("t2"),
    });

    await renderFocus();
    advance(15 * MINUTE);
    expect(question()).toBeInTheDocument();
    // The countdown kept running underneath it.
    expect(digits()).toBe("10:00");

    const addTen = screen.getByRole("button", { name: "Add 10 min" });
    expect(addTen).toBeEnabled();
    fireEvent.click(addTen);
    await settle();

    expect(callsTo("PATCH", `${SESSIONS}/s1`)).toHaveLength(1);
    expect(digits()).toBe("20:00");
    // An extend opens no segment, so the question is still standing.
    expect(screen.getByText("Still on “Write spec”?")).toBeInTheDocument();

    fireEvent.click(listRow(/^Sharpen knives/));
    await settle();

    expect(callsTo("POST", `${SESSIONS}/s1/switch`)).toHaveLength(1);
    expect(currentRowName()).toContain("Sharpen knives, Working on this now");
    expect(question()).not.toBeInTheDocument();
  });

  it("is out of the way while a switch is in flight, and back if it is refused", async () => {
    const switched = deferred();
    route({
      [GET_ACTIVE]: ok(session({ tasks: TWO_TASKS })),
      [switchKey("s1")]: () => switched.promise,
    });

    await renderFocus();
    advance(15 * MINUTE);
    fireEvent.click(switchTo("Sharpen knives"));

    expect(question()).not.toBeInTheDocument();

    await act(async () => {
      switched.resolve(jsonResponse(500, { error: "Internal error" }));
      await switched.promise;
    });
    await settle();

    // The clock never left the first task, and it has still been on it for
    // fifteen minutes.
    expect(screen.getByRole("alert")).toHaveTextContent(
      /couldn't switch tasks/i,
    );
    expect(screen.getByText("Still on “Write spec”?")).toBeInTheDocument();
  });

  it("lands on the ended-elsewhere picker when a switch from the prompt finds the session dead", async () => {
    const onEnd = vi.fn();
    route({
      [GET_ACTIVE]: sequence(ok(session({ tasks: TWO_TASKS })), noContent),
      [LIST_TASKS]: ok([task({ id: "t1", title: "Write spec" })]),
      [switchKey("s1")]: json(409, { error: "Conflict" }),
    });

    const { onSessionChange } = await renderFocus({ onEnd });
    advance(15 * MINUTE);
    const pressed = switchTo("Sharpen knives");
    pressed.focus();
    fireEvent.click(pressed);
    await settle();
    await settle();

    expect(callsTo("GET", ACTIVE)).toHaveLength(2);
    expect(screen.getByRole("alert")).toHaveTextContent(
      "That session was already wrapped up somewhere else.",
    );
    expect(screen.queryByText("Time remaining")).not.toBeInTheDocument();
    expect(question()).not.toBeInTheDocument();
    // The button that was pressed went with the session; focus is on the
    // picker, not the page.
    expect(
      screen.getByRole("region", { name: /tasks for this session/i }),
    ).toHaveFocus();
    expect(onSessionChange).toHaveBeenLastCalledWith(null);
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it("asks in a polite live region that exists before it has anything to say", async () => {
    route({ [GET_ACTIVE]: ok(session({ tasks: TWO_TASKS })) });

    await renderFocus();

    // Two in the timer card: the Timer's bell and this one, both empty.
    const regions = within(timerCard()).getAllByRole("status");
    expect(regions).toHaveLength(2);
    const region = regions[1];
    expect(region).toBeEmptyDOMElement();

    advance(15 * MINUTE);

    // The same node, now carrying the question — and only the question: the
    // buttons sit beside it, not inside what is read out.
    expect(within(timerCard()).getAllByRole("status")[1]).toBe(region);
    expect(region).toHaveTextContent("Still on “Write spec”?");
    expect(region).not.toContainElement(stillOn());
  });

  it("does not take focus when it appears", async () => {
    route({ [GET_ACTIVE]: ok(session({ tasks: TWO_TASKS })) });

    await renderFocus();
    const working = listRow(/^Write spec/);
    working.focus();
    advance(15 * MINUTE);

    expect(question()).toBeInTheDocument();
    expect(working).toHaveFocus();
  });

  it("leaves focus on the page alone when nothing had it", async () => {
    route({ [GET_ACTIVE]: ok(session({ tasks: TWO_TASKS })) });

    await renderFocus();
    advance(15 * MINUTE);

    expect(question()).toBeInTheDocument();
    expect(document.body).toHaveFocus();
  });

  it("hands focus to the running session when yes takes the focused button away", async () => {
    route({ [GET_ACTIVE]: ok(session({ tasks: TWO_TASKS })) });

    await renderFocus();
    advance(15 * MINUTE);
    const yes = stillOn();
    yes.focus();
    fireEvent.click(yes);

    expect(question()).not.toBeInTheDocument();
    expect(document.body).not.toHaveFocus();
    expect(timerCard()).toHaveFocus();
  });

  it("hands focus to the running session when a switch takes the focused button away", async () => {
    route({
      [GET_ACTIVE]: ok(session({ tasks: TWO_TASKS })),
      [switchKey("s1")]: switchedTo("t2"),
    });

    await renderFocus();
    advance(15 * MINUTE);
    const pressed = switchTo("Sharpen knives");
    pressed.focus();
    fireEvent.click(pressed);
    await settle();

    expect(document.body).not.toHaveFocus();
    expect(timerCard()).toHaveFocus();
  });

  it("does not move focus that was somewhere else when the prompt goes", async () => {
    route({
      [GET_ACTIVE]: ok(session({ tasks: TWO_TASKS })),
      [switchKey("s1")]: switchedTo("t2"),
    });

    await renderFocus();
    advance(15 * MINUTE);
    const tapped = listRow(/^Sharpen knives/);
    tapped.focus();
    fireEvent.click(tapped);
    await settle();

    expect(question()).not.toBeInTheDocument();
    expect(tapped).toHaveFocus();
  });
});

describe("Focus number keys", () => {
  const TWO_TASKS = [
    sessionTask({ taskId: "t1", title: "Write spec" }),
    sessionTask({ taskId: "t2", title: "Sharpen knives" }),
  ];
  const SWITCHED = {
    ...session({ tasks: TWO_TASKS }),
    openSegment: {
      id: "seg2",
      taskId: "t2",
      startedAt: new Date(NOW).toISOString(),
      endedAt: null,
    },
  };

  const press = (key: string, init: KeyboardEventInit = {}) => {
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key,
      ...init,
    });
  };

  const switches = () => callsTo("POST", `${SESSIONS}/s1/switch`);

  it("switches to the task at that position in the list", async () => {
    route({
      [GET_ACTIVE]: ok(session({ tasks: TWO_TASKS })),
      [switchKey("s1")]: ok(SWITCHED),
    });

    await renderFocus();
    press("2");

    expect(fetchMock).toHaveBeenCalledWith(
      `${SESSIONS}/s1/switch`,
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ taskId: "t2" }),
      }),
    );
    await settle();

    expect(currentRowName()).toContain("Sharpen knives, Working on this now");

    // And back: the listener follows the session as it changes.
    press("1");
    expect(switches()).toHaveLength(2);
    expect(String(switches()[1]?.[1]?.body)).toBe(
      JSON.stringify({ taskId: "t1" }),
    );
  });

  it("does nothing for the active task's own number, or a number with no row", async () => {
    route({ [GET_ACTIVE]: ok(session({ tasks: TWO_TASKS })) });

    await renderFocus();
    press("1");
    press("3");
    press("9");
    press("0");

    expect(switches()).toHaveLength(0);
    expect(currentRowName()).toContain("Write spec, Working on this now");
  });

  it("goes through the same in-flight guard as a tap", async () => {
    const switched = deferred();
    route({
      [GET_ACTIVE]: ok(session({ tasks: TWO_TASKS })),
      [switchKey("s1")]: () => switched.promise,
    });

    await renderFocus();
    press("2");
    press("1");
    press("2");

    expect(switches()).toHaveLength(1);

    await act(async () => {
      switched.resolve(jsonResponse(200, SWITCHED));
      await switched.promise;
    });
    await settle();
  });

  it("is ignored while typing in a field", async () => {
    route({ [GET_ACTIVE]: ok(session({ tasks: TWO_TASKS })) });

    await renderFocus();
    const typed = [
      document.createElement("input"),
      document.createElement("textarea"),
      document.createElement("select"),
      Object.assign(document.createElement("div"), { tabIndex: 0 }),
    ];
    typed[3]?.setAttribute("contenteditable", "true");

    try {
      for (const element of typed) {
        document.body.append(element);
        element.focus();
        expect(element).toHaveFocus();
        press("2");
      }
    } finally {
      for (const element of typed) {
        element.remove();
      }
    }

    expect(switches()).toHaveLength(0);
  });

  it("is ignored with a modifier held", async () => {
    route({ [GET_ACTIVE]: ok(session({ tasks: TWO_TASKS })) });

    await renderFocus();
    press("2", { ctrlKey: true });
    press("2", { metaKey: true });
    press("2", { altKey: true });
    press("2", { shiftKey: true });

    expect(switches()).toHaveLength(0);
  });

  it("is ignored while the end dialog is open, and works again once it closes", async () => {
    route({
      [GET_ACTIVE]: ok(session({ tasks: TWO_TASKS })),
      [switchKey("s1")]: ok(SWITCHED),
    });

    await renderFocus();
    fireEvent.click(screen.getByRole("button", { name: "End session" }));
    press("2");
    // From the page as well as from inside the dialog.
    fireEvent.keyDown(document.body, { key: "2" });

    expect(switches()).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.keyDown(document.body, { key: "2" });

    expect(switches()).toHaveLength(1);
    await settle();
  });

  it("is ignored in a single-task session", async () => {
    route({
      [GET_ACTIVE]: ok(
        session({
          tasks: [sessionTask({ taskId: "t1", title: "Write spec" })],
        }),
      ),
    });

    await renderFocus();
    press("1");
    press("2");

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("listens only for as long as a session is running", async () => {
    const live = new Set<unknown>();
    const add = vi.spyOn(document, "addEventListener");
    const remove = vi.spyOn(document, "removeEventListener");
    add.mockImplementation((type: string, listener: unknown) => {
      if (type === "keydown") {
        live.add(listener);
      }
    });
    remove.mockImplementation((type: string, listener: unknown) => {
      if (type === "keydown") {
        live.delete(listener);
      }
    });

    try {
      route({
        // Nothing open; then the session a start lands on; then, for the
        // probe a 409 sets off, nothing again.
        [GET_ACTIVE]: sequence(
          noContent,
          ok(session({ tasks: TWO_TASKS })),
          noContent,
        ),
        [LIST_TASKS]: ok([
          task({ id: "t1", title: "Write spec" }),
          task({ id: "t2", title: "Sharpen knives" }),
        ]),
        [START]: json(201, session({ tasks: TWO_TASKS })),
        [switchKey("s1")]: json(409, { error: "Conflict" }),
      });

      await renderFocus();
      // The setup screen: no shortcut to listen for.
      expect(live.size).toBe(0);

      fireEvent.click(screen.getByRole("button", { name: /^Write spec/ }));
      fireEvent.click(screen.getByRole("button", { name: /^Sharpen knives/ }));
      fireEvent.click(startButton());
      await settle();

      expect(screen.getByText("Time remaining")).toBeInTheDocument();
      expect(live.size).toBe(1);

      // The session turns out to be dead: back to the picker.
      fireEvent.click(screen.getByRole("button", { name: /^Sharpen knives/ }));
      await settle();
      await settle();

      expect(screen.queryByText("Time remaining")).not.toBeInTheDocument();
      expect(live.size).toBe(0);
    } finally {
      add.mockRestore();
      remove.mockRestore();
    }
  });

  it("shows each row's number and says the keys work, without the number taking over the name", async () => {
    route({ [GET_ACTIVE]: ok(session({ tasks: TWO_TASKS })) });

    await renderFocus();

    expect(
      screen.getByText(
        "Pick another one to move the clock onto it, or press its number key (1–2).",
      ),
    ).toBeInTheDocument();

    const first = screen.getByRole("button", { name: /^Write spec/ });
    const second = screen.getByRole("button", { name: /^Sharpen knives/ });
    expect(within(first).getByText("1")).toBeVisible();
    expect(within(second).getByText("2")).toBeVisible();
    expect(first).toHaveAccessibleName(
      "Write spec, Working on this now, key 1",
    );
    expect(second).toHaveAccessibleName("Sharpen knives, key 2");
  });

  it("numbers only the first nine rows", async () => {
    const tasks = Array.from({ length: 11 }, (_, index) =>
      sessionTask({
        taskId: `t${String(index + 1)}`,
        title: `Task ${String.fromCharCode(65 + index)}`,
      }),
    );
    route({ [GET_ACTIVE]: ok(session({ tasks })) });

    await renderFocus();

    expect(
      screen.getByText(/press its number key \(1–9\)\.$/),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /^Task I/ }),
    ).toHaveAccessibleName("Task I, key 9");
    expect(
      screen.getByRole("button", { name: /^Task J/ }),
    ).toHaveAccessibleName("Task J");
  });

  it("offers no numbers and no shortcut wording for a single task", async () => {
    route({
      [GET_ACTIVE]: ok(
        session({
          tasks: [sessionTask({ taskId: "t1", title: "Write spec" })],
        }),
      ),
    });

    await renderFocus();

    expect(
      screen.getByText("Pick another one to move the clock onto it."),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /^Write spec/ }),
    ).toHaveAccessibleName("Write spec, Working on this now");
  });
});

describe("Focus auto-closed notice", () => {
  const COPY =
    "Your last session was closed automatically because it was left running.";
  const ENDED_ELSEWHERE = "That session was already wrapped up somewhere else.";
  const ACK_KEY = "mise.focus.autoClosedAck";
  const ENDED_AT = "2026-11-21T17:25:00.000Z";
  /**
   * Built the way the screen builds it rather than spelled out, so the
   * assertion holds in whatever locale and zone the suite runs in.
   */
  const ENDED_AT_LABEL = new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(ENDED_AT));

  const OPEN_TASKS = [
    task({ id: "t1", title: "Write spec" }),
    task({ id: "t2", title: "Sharpen knives" }),
  ];

  /** Yesterday's session, as the endpoint reports one the rollover closed. */
  const autoClosed = (
    overrides: Partial<AutoClosedSessionDto> = {},
  ): AutoClosedSessionDto => ({
    id: "s0",
    plannedMin: 25,
    startedAt: "2026-11-21T17:00:00.000Z",
    endedAt: ENDED_AT,
    tasks: [
      { taskId: "t8", title: "Order shallots" },
      { taskId: "t9", title: "Label the walk-in" },
    ],
    ...overrides,
  });

  /** By name: the picker's count line is a status region too. */
  const noticeRegion = () =>
    screen.getByRole("status", { name: "Last session" });
  const dismissButton = () => screen.queryByRole("button", { name: "Dismiss" });

  const TWO_TASK_SESSION = session({
    tasks: [
      sessionTask({ taskId: "t1", title: "Write spec" }),
      sessionTask({ taskId: "t2", title: "Sharpen knives" }),
    ],
  });

  it("tells the user, with the tasks and the recorded end, and nothing to edit", async () => {
    route({
      [GET_ACTIVE]: noContent,
      [LIST_TASKS]: ok(OPEN_TASKS),
      [LAST_AUTO_CLOSED]: ok(autoClosed()),
    });

    await renderFocus();

    const region = noticeRegion();
    expect(region).toHaveTextContent(COPY);
    expect(
      within(region)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["Order shallots", "Label the walk-in"]);
    expect(region).toHaveTextContent(`Recorded as ending ${ENDED_AT_LABEL}.`);
    // Polite: a status region, not an alert.
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    // A notice only. Nothing inside it can be operated, and the one control
    // beside it is Dismiss.
    expect(within(region).queryByRole("button")).not.toBeInTheDocument();
    expect(within(region).queryByRole("textbox")).not.toBeInTheDocument();
    expect(within(region).queryByRole("radio")).not.toBeInTheDocument();
    expect(within(region).queryByRole("link")).not.toBeInTheDocument();
    expect(dismissButton()).toBeInTheDocument();
    expect(callsTo("GET", LAST_AUTO_CLOSED_PATH)).toHaveLength(1);
  });

  it("goes for good on Dismiss, leaving focus on the picker", async () => {
    route({
      [GET_ACTIVE]: noContent,
      [LIST_TASKS]: ok(OPEN_TASKS),
      [LAST_AUTO_CLOSED]: ok(autoClosed()),
    });

    const first = render(<Focus session={null} onSessionChange={vi.fn()} />);
    await settle();
    const dismiss = dismissButton();
    expect(dismiss).not.toBeNull();
    dismiss?.focus();
    fireEvent.click(dismiss as HTMLElement);

    expect(noticeRegion()).toBeEmptyDOMElement();
    expect(screen.queryByText(COPY)).not.toBeInTheDocument();
    expect(dismissButton()).not.toBeInTheDocument();
    // Not `body`: the button took its own focus with it.
    expect(pickerSection()).toHaveFocus();
    // Only the id is kept, under the one key.
    expect(window.localStorage.getItem(ACK_KEY)).toBe("s0");
    expect(window.localStorage).toHaveLength(1);

    // Another visit on this device: the endpoint still reports the session,
    // and the screen still says nothing about it.
    first.unmount();
    await renderFocus();

    expect(callsTo("GET", LAST_AUTO_CLOSED_PATH)).toHaveLength(2);
    expect(noticeRegion()).toBeEmptyDOMElement();
    expect(screen.queryByText(COPY)).not.toBeInTheDocument();
  });

  it("shows a later auto-closed session even after an earlier one was dismissed", async () => {
    window.localStorage.setItem(ACK_KEY, "s0");
    route({
      [GET_ACTIVE]: noContent,
      [LIST_TASKS]: ok(OPEN_TASKS),
      [LAST_AUTO_CLOSED]: ok(autoClosed({ id: "s5" })),
    });

    await renderFocus();

    expect(noticeRegion()).toHaveTextContent(COPY);
  });

  it("is acknowledged by starting a new session, so that session's end brings no notice back", async () => {
    const started = session({
      tasks: [sessionTask({ taskId: "t1", title: "Write spec" })],
    });
    route({
      [GET_ACTIVE]: sequence(noContent, ok(started)),
      [LIST_TASKS]: ok(OPEN_TASKS),
      // The endpoint goes on reporting the old session: only this device's
      // memory of it stands between the user and a second telling.
      [LAST_AUTO_CLOSED]: ok(autoClosed()),
      [START]: json(201, started),
      [endKey("s1")]: ok({}),
    });

    await renderFocus();
    expect(noticeRegion()).toHaveTextContent(COPY);

    fireEvent.click(screen.getByRole("button", { name: "Write spec" }));
    fireEvent.click(startButton());
    await settle();

    expect(screen.getByText("Time remaining")).toBeInTheDocument();
    expect(window.localStorage.getItem(ACK_KEY)).toBe("s0");

    fireEvent.click(screen.getByRole("button", { name: "End session" }));
    fireEvent.click(
      within(screen.getByRole("group", { name: "Write spec" })).getByRole(
        "radio",
        { name: "Done" },
      ),
    );
    fireEvent.click(
      screen.getByRole("button", { name: /save and end session/i }),
    );
    await settle();
    await settle();

    // Back on the picker, which asked again and was told the same thing.
    expect(
      screen.getByRole("heading", { name: /tasks for this session/i }),
    ).toBeInTheDocument();
    expect(callsTo("GET", LAST_AUTO_CLOSED_PATH)).toHaveLength(2);
    expect(noticeRegion()).toBeEmptyDOMElement();
    expect(screen.queryByText(COPY)).not.toBeInTheDocument();
  });

  it("says nothing when there is nothing to report", async () => {
    route({
      [GET_ACTIVE]: noContent,
      [LIST_TASKS]: ok(OPEN_TASKS),
      [LAST_AUTO_CLOSED]: noContent,
    });

    await renderFocus();

    expect(callsTo("GET", LAST_AUTO_CLOSED_PATH)).toHaveLength(1);
    expect(noticeRegion()).toBeEmptyDOMElement();
    expect(dismissButton()).not.toBeInTheDocument();
  });

  it.each([
    ["the request never lands", offline],
    ["the server errors", json(500, { error: "Internal error" })],
  ])(
    "says nothing, and leaves the picker usable, when %s",
    async (_name, failure) => {
      const started = session({
        tasks: [sessionTask({ taskId: "t1", title: "Write spec" })],
      });
      route({
        [GET_ACTIVE]: sequence(noContent, ok(started)),
        [LIST_TASKS]: ok(OPEN_TASKS),
        [LAST_AUTO_CLOSED]: failure,
        [START]: json(201, started),
      });

      await renderFocus();

      expect(callsTo("GET", LAST_AUTO_CLOSED_PATH)).toHaveLength(1);
      expect(noticeRegion()).toBeEmptyDOMElement();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Write spec" }));
      fireEvent.click(startButton());
      await settle();

      expect(screen.getByText("Time remaining")).toBeInTheDocument();
    },
  );

  it("has its named region, and the picker, on screen before the read answers", async () => {
    const read = deferred();
    route({
      [GET_ACTIVE]: noContent,
      [LIST_TASKS]: ok(OPEN_TASKS),
      [LAST_AUTO_CLOSED]: () => read.promise,
    });

    await renderFocus();

    // The picker did not wait: it is whole and usable with the read still out.
    expect(
      screen.getByRole("button", { name: "Write spec" }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Write spec" }));
    expect(pickCount()).toHaveTextContent("1 picked");
    // And the region the notice will be announced through is already there,
    // empty, and told apart from the picker's count line by its name.
    const region = noticeRegion();
    expect(region).toBeEmptyDOMElement();
    expect(region).not.toBe(pickCount());

    await act(async () => {
      read.resolve(jsonResponse(200, autoClosed()));
      await read.promise;
    });
    await settle();

    // The same element, now with its text: an insertion into a live region.
    expect(noticeRegion()).toBe(region);
    expect(region).toHaveTextContent(COPY);
    // The pick made meanwhile is untouched.
    expect(pickCount()).toHaveTextContent("1 picked");
  });

  it("does not ask while a session is running", async () => {
    route({ [GET_ACTIVE]: ok(TWO_TASK_SESSION) });

    await renderFocus();

    expect(callsTo("GET", LAST_AUTO_CLOSED_PATH)).toHaveLength(0);
    expect(
      screen.queryByRole("status", { name: "Last session" }),
    ).not.toBeInTheDocument();
  });

  it("replaces the ended-elsewhere line when the dead session is the one closed automatically", async () => {
    const read = deferred();
    route({
      [GET_ACTIVE]: sequence(ok(TWO_TASK_SESSION), noContent),
      [LIST_TASKS]: ok(OPEN_TASKS),
      [switchKey("s1")]: json(409, { error: "Conflict" }),
      [LAST_AUTO_CLOSED]: () => read.promise,
    });

    await renderFocus();
    const tapped = screen.getByRole("button", { name: /^Sharpen knives/ });
    tapped.focus();
    fireEvent.click(tapped);
    await settle();
    await settle();

    // On the picker, focus kept, and no explanation ventured until the read
    // says which one is true.
    expect(pickerSection()).toHaveFocus();
    expect(screen.queryByText(ENDED_ELSEWHERE)).not.toBeInTheDocument();
    expect(noticeRegion()).toBeEmptyDOMElement();

    await act(async () => {
      read.resolve(
        jsonResponse(
          200,
          autoClosed({
            id: "s1",
            tasks: [
              { taskId: "t1", title: "Write spec" },
              { taskId: "t2", title: "Sharpen knives" },
            ],
          }),
        ),
      );
      await read.promise;
    });
    await settle();

    expect(noticeRegion()).toHaveTextContent(COPY);
    expect(screen.queryByText(ENDED_ELSEWHERE)).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(pickerSection()).toHaveFocus();

    // Dismissing the notice does not hand the screen back to the line it
    // replaced: that session has been explained.
    fireEvent.click(dismissButton() as HTMLElement);

    expect(noticeRegion()).toBeEmptyDOMElement();
    expect(screen.queryByText(ENDED_ELSEWHERE)).not.toBeInTheDocument();
    expect(pickerSection()).toHaveFocus();
  });

  it("replaces the ended-elsewhere line the same way when it is the end that 409s", async () => {
    route({
      [GET_ACTIVE]: ok(
        session({
          tasks: [sessionTask({ taskId: "t1", title: "Write spec" })],
        }),
      ),
      [LIST_TASKS]: ok(OPEN_TASKS),
      [endKey("s1")]: json(409, { error: "Conflict" }),
      [LAST_AUTO_CLOSED]: ok(
        autoClosed({
          id: "s1",
          tasks: [{ taskId: "t1", title: "Write spec" }],
        }),
      ),
    });

    await renderFocus();
    fireEvent.click(screen.getByRole("button", { name: "End session" }));
    fireEvent.click(
      within(screen.getByRole("group", { name: "Write spec" })).getByRole(
        "radio",
        { name: "Done" },
      ),
    );
    fireEvent.click(
      screen.getByRole("button", { name: /save and end session/i }),
    );
    await settle();
    await settle();

    expect(noticeRegion()).toHaveTextContent(COPY);
    expect(screen.queryByText(ENDED_ELSEWHERE)).not.toBeInTheDocument();
  });

  it.each([
    ["reports nothing", noContent],
    ["fails", offline],
  ])(
    "keeps the ended-elsewhere line when the read %s",
    async (_name, answer) => {
      route({
        [GET_ACTIVE]: sequence(ok(TWO_TASK_SESSION), noContent),
        [LIST_TASKS]: ok(OPEN_TASKS),
        [switchKey("s1")]: json(409, { error: "Conflict" }),
        [LAST_AUTO_CLOSED]: answer,
      });

      await renderFocus();
      fireEvent.click(screen.getByRole("button", { name: /^Sharpen knives/ }));
      await settle();
      await settle();

      expect(screen.getByRole("alert")).toHaveTextContent(ENDED_ELSEWHERE);
      expect(noticeRegion()).toBeEmptyDOMElement();
    },
  );

  it("keeps the ended-elsewhere line beside a notice about a different session", async () => {
    route({
      [GET_ACTIVE]: sequence(ok(TWO_TASK_SESSION), noContent),
      [LIST_TASKS]: ok(OPEN_TASKS),
      [switchKey("s1")]: json(409, { error: "Conflict" }),
      // Not the session this screen was running: that one ended some other
      // way, and the line about it is still the truth.
      [LAST_AUTO_CLOSED]: ok(autoClosed({ id: "s0" })),
    });

    await renderFocus();
    fireEvent.click(screen.getByRole("button", { name: /^Sharpen knives/ }));
    await settle();
    await settle();

    expect(screen.getByRole("alert")).toHaveTextContent(ENDED_ELSEWHERE);
    expect(noticeRegion()).toHaveTextContent(COPY);
  });

  it("still shows, and still dismisses for this visit, when storage is unavailable", async () => {
    const refuse = () => {
      throw new DOMException("The operation is insecure.", "SecurityError");
    };
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(refuse);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(refuse);
    const started = session({
      tasks: [sessionTask({ taskId: "t1", title: "Write spec" })],
    });
    route({
      [GET_ACTIVE]: sequence(noContent, ok(started)),
      [LIST_TASKS]: ok(OPEN_TASKS),
      [LAST_AUTO_CLOSED]: ok(autoClosed()),
      [START]: json(201, started),
      [endKey("s1")]: ok({}),
    });

    await renderFocus();
    expect(noticeRegion()).toHaveTextContent(COPY);

    fireEvent.click(dismissButton() as HTMLElement);

    expect(noticeRegion()).toBeEmptyDOMElement();
    expect(pickerSection()).toHaveFocus();

    // Hidden for the rest of this visit, a return to the picker included.
    fireEvent.click(screen.getByRole("button", { name: "Write spec" }));
    fireEvent.click(startButton());
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "End session" }));
    fireEvent.click(
      within(screen.getByRole("group", { name: "Write spec" })).getByRole(
        "radio",
        { name: "Done" },
      ),
    );
    fireEvent.click(
      screen.getByRole("button", { name: /save and end session/i }),
    );
    await settle();
    await settle();

    expect(callsTo("GET", LAST_AUTO_CLOSED_PATH)).toHaveLength(2);
    expect(noticeRegion()).toBeEmptyDOMElement();
  });
});
