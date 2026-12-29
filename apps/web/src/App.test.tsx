import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiRequestError, apiFetch } from "./api/client";
import { App } from "./App";

const USER = { id: "user-cuid-m2t7", email: "chef@example.com", name: "Chef" };

const ME = "/api/me";
const LOGOUT = "/api/auth/logout";
const SETTINGS = "/api/settings";
const TASKS = "/api/tasks";
const TASKS_BULK = "/api/tasks/bulk";
const SESSIONS = "/api/sessions";
const ACTIVE_SESSION = "/api/sessions/active";
const DUMP_PARSE = "/api/dump/parse";
const DUMP_TODAY = "/api/dump/today";
const PLAN_TODAY = "/api/plan/today";
const SUMMARY = "/api/summary";

/** One parsed row, for the capture-screen draft tests; the shape is pinned in `Dump.test.tsx`. */
const PARSED_TASK = {
  title: "Sharpen knives",
  project: null,
  estimateMin: null,
  priority: 2,
  dueAt: null,
};

/** A stored plan, for the plan-view tests; the shape is pinned in `Plan.test.tsx`. */
const DAY_PLAN = {
  id: "p1",
  date: "2026-11-22",
  blocks: [
    {
      id: "b1",
      taskId: "t1",
      title: "Write spec",
      project: null,
      estimateMin: 30,
      priority: 2,
      status: "TODO",
      scheduledStart: "2026-11-22T14:00:00.000Z",
      scheduledEnd: "2026-11-22T14:30:00.000Z",
      sortOrder: 0,
    },
  ],
  busy: [],
  overflow: [],
};

/**
 * One day's summary, for the summary-view test; the shape and its formatting
 * are pinned in `Summary.test.tsx`.
 */
const DAY_SUMMARY = {
  date: "2026-11-22",
  tasks: [
    {
      taskId: "t1",
      title: "Write spec",
      plannedMin: 30,
      actualMin: 25,
      outcome: "DONE",
      note: null,
    },
  ],
  totals: { planned: 30, actual: 25, unplanned: 0 },
  counts: { completed: 1, deferred: 0 },
};

/** What `POST /api/sessions` answers a start from a plan block with. */
const startedSession = () => ({
  id: "s1",
  plannedMin: 30,
  startedAt: new Date().toISOString(),
  tasks: [
    {
      taskId: "t1",
      title: "Write spec",
      project: null,
      estimateMin: 30,
      priority: 2,
      outcome: null,
      note: null,
      lastNote: null,
    },
  ],
  openSegment: {
    id: "seg1",
    taskId: "t1",
    startedAt: new Date().toISOString(),
    endedAt: null,
  },
});

const fetchMock = vi.fn<typeof fetch>();

/** A handler per `/api/...` path; anything unrouted is a test bug, not a 404. */
type Routes = Record<string, () => Promise<Response>>;

function route(routes: Routes): void {
  fetchMock.mockImplementation((input) => {
    const path = new URL(String(input), window.location.origin).pathname;
    const handler = routes[path] ?? DEFAULT_ROUTES[path];
    if (handler === undefined) {
      return Promise.reject(new Error(`unrouted fetch: ${path}`));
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

/**
 * One response, for resolving a request a test is holding in flight; `json`
 * above builds a reusable handler instead.
 */
function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const ok = (body: unknown) => json(200, body);
const noContent = () => Promise.resolve(new Response(null, { status: 204 }));
const unauthorized = json(401, { error: "Unauthorized" });

/**
 * Routed for every test unless it says otherwise: the signed-in shell reads
 * settings on mount to fill in a detected timezone, reads the open session for
 * its nav dot, and its default view is the task list, which reads
 * `/api/tasks` — none of it is what the tests here are about. `EXPLICIT` is
 * the quiet answer — detection leaves an explicit choice alone, so no `PATCH`
 * follows — and an empty task list and no open session are the quiet answers
 * on the other two.
 */
const DEFAULT_ROUTES: Routes = {
  [SETTINGS]: ok({ timezone: "UTC", timezoneSource: "EXPLICIT" }),
  [TASKS]: ok([]),
  [ACTIVE_SESSION]: noContent,
  // A dump already saved today, so the shell opens on the task list as these
  // tests assume; the opening-view tests route it themselves.
  [DUMP_TODAY]: ok({ dumpedToday: true }),
};

/** A request that never reaches the server: what `fetch` itself rejects with. */
const offline = (): Promise<Response> =>
  Promise.reject(new TypeError("Failed to fetch"));

/** Note the typographic apostrophe: `&rsquo;` is what renders in the shell. */
const SIGN_OUT_FAILED = "Couldn’t sign out. Try again in a moment.";

/** Lets a test hold `/api/me` in flight and assert the loading state. */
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

const signInLink = () =>
  screen.findByRole("link", { name: /sign in with google/i });

const signOutButton = () => screen.getByRole("button", { name: /sign out/i });

/**
 * The signed-in shell's own status region, which is the unnamed one outside
 * `main`: the screens inside it keep live regions of their own (the task
 * list's is always present), and the evening review prompt's region sits
 * beside this one under a name of its own, so a lookup by role alone finds
 * more than one. Throws on anything but exactly one, like `getByRole`.
 */
function shellStatus(): HTMLElement {
  const regions = screen
    .getAllByRole("status")
    .filter(
      (region) =>
        region.closest("main") === null && !region.hasAttribute("aria-label"),
    );
  const [only] = regions;
  if (only === undefined || regions.length !== 1) {
    throw new Error(
      `expected one shell status region, found ${String(regions.length)}`,
    );
  }

  return only;
}

/**
 * Stripping `?authError=` happens in a mount effect and changes no DOM, so a
 * query that resolved on the render before React flushed passive effects can
 * still see the flag. Polled rather than read once, or the assertion races.
 */
const expectSearch = (search: string) =>
  waitFor(() => {
    expect(window.location.search).toBe(search);
  });

/** Every `POST /api/auth/logout` this test issued, in order. */
const logoutCalls = () =>
  fetchMock.mock.calls.filter(([input]) => String(input) === LOGOUT);

/** Every request this test issued to `path`, in order. */
const callsTo = (path: string) =>
  fetchMock.mock.calls.filter(([input]) => String(input) === path);

/**
 * The shell is still mounted with the session's user on it and sign-in is
 * nowhere on screen: the session was not claimed destroyed.
 */
function expectStillSignedIn(): void {
  expect(screen.getByText("Chef · chef@example.com")).toBeInTheDocument();
  expect(signOutButton()).toBeInTheDocument();
  expect(
    screen.queryByRole("link", { name: /sign in with google/i }),
  ).not.toBeInTheDocument();
}

/**
 * Where the clock is pinned for every test unless it says otherwise: a
 * morning in UTC, which is the zone `DEFAULT_ROUTES` stores. The shell's
 * evening review prompt is due from 18:00 there, so without this the whole
 * file would render a different shell depending on when it was run.
 */
const MORNING = new Date(Date.UTC(2026, 11, 10, 9, 0));

beforeEach(() => {
  // Only `Date` is faked, so the real timers `waitFor` polls on stay in place.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(MORNING);
  vi.stubGlobal("fetch", fetchMock);
  window.history.replaceState(null, "", "/");
  // The shell remembers a picked view here for the day; jsdom keeps it across
  // tests in a file, so one test's navigation would decide the next's opening.
  window.sessionStorage.clear();
  // Likewise the review prompt's "reviewed" and "dismissed" days.
  window.localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  fetchMock.mockReset();
});

describe("App auth gate", () => {
  it("shows the loading state until /api/me answers, then the app shell", async () => {
    const me = deferred();
    route({ [ME]: () => me.promise });

    render(<App />);

    expect(screen.getByRole("status")).toHaveTextContent(/loading mise/i);
    expect(
      screen.queryByRole("button", { name: /sign out/i }),
    ).not.toBeInTheDocument();

    await act(async () => {
      me.resolve(
        new Response(JSON.stringify(USER), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      await me.promise;
    });

    expect(
      await screen.findByText("Chef · chef@example.com"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /sign out/i }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/loading mise/i)).not.toBeInTheDocument();
  });

  it("shows only the email when the account has no name", async () => {
    route({ [ME]: ok({ ...USER, name: null }) });

    render(<App />);

    expect(await screen.findByText("chef@example.com")).toBeInTheDocument();
    expect(screen.queryByText(/·/)).not.toBeInTheDocument();
  });

  it("renders sign-in when /api/me returns 401", async () => {
    route({ [ME]: unauthorized });

    render(<App />);

    expect(await signInLink()).toHaveAttribute("href", "/api/auth/google");
    // A missing session is the ordinary case: nothing to warn about.
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
  });

  it("explains a rate-limited sign-in when /api/me returns 429", async () => {
    route({ [ME]: json(429, { error: "Too many requests" }) });

    render(<App />);

    expect(
      await screen.findByText(/too many sign-in attempts/i),
    ).toBeInTheDocument();
    expect(await signInLink()).toBeInTheDocument();
  });

  it("falls back to one generic notice when /api/me fails otherwise", async () => {
    route({ [ME]: json(500, { error: "Internal error" }) });

    render(<App />);

    expect(
      await screen.findByText(/something went wrong reaching mise/i),
    ).toBeInTheDocument();
  });

  it("uses the same generic notice when the request never lands", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));

    render(<App />);

    expect(
      await screen.findByText(/something went wrong reaching mise/i),
    ).toBeInTheDocument();
  });
});

describe("App ?authError= handling", () => {
  it("shows the allowlist copy and strips the param (StrictMode)", async () => {
    window.history.replaceState(null, "", "/?authError=not_allowed");
    route({ [ME]: unauthorized });

    render(
      <StrictMode>
        <App />
      </StrictMode>,
    );

    expect(
      await screen.findByText(/isn't on the allowlist/i),
    ).toBeInTheDocument();
    expect(window.location.search).toBe("");
    // The double mount must not blank the message it just read.
    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent(/allowlist/i);
    });
  });

  it("shows the generic failure copy for ?authError=failed", async () => {
    window.history.replaceState(null, "", "/?authError=failed");
    route({ [ME]: unauthorized });

    render(<App />);

    expect(
      await screen.findByText(/sign-in didn't finish/i),
    ).toBeInTheDocument();
  });

  it("renders no error copy for an unrecognised flag value", async () => {
    window.history.replaceState(null, "", "/?authError=totally-made-up");
    route({ [ME]: unauthorized });

    render(<App />);

    expect(await signInLink()).toBeInTheDocument();
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
    await expectSearch("");
  });

  it("prefers the /api/me notice over the redirect flag", async () => {
    window.history.replaceState(null, "", "/?authError=not_allowed");
    route({ [ME]: json(429, { error: "Too many requests" }) });

    render(<App />);

    // An allowlisted user forced to ?authError=not_allowed while /api/me 429s
    // must be told about the rate limit, not falsely denied.
    expect(
      await screen.findByText(/too many sign-in attempts/i),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(/isn't on the allowlist/i),
    ).not.toBeInTheDocument();
    // The flag is still consumed, so it cannot resurface on a later render.
    await expectSearch("");
  });

  it("prefers the generic notice over the redirect flag too", async () => {
    window.history.replaceState(null, "", "/?authError=failed");
    route({ [ME]: json(500, { error: "Internal error" }) });

    render(<App />);

    expect(
      await screen.findByText(/something went wrong reaching mise/i),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(/sign-in didn't finish/i),
    ).not.toBeInTheDocument();
    await expectSearch("");
  });

  it("never shows failure copy to a signed-in user carrying the flag", async () => {
    window.history.replaceState(null, "", "/?authError=not_allowed&view=today");
    route({ [ME]: ok(USER) });

    render(<App />);

    expect(
      await screen.findByText("Chef · chef@example.com"),
    ).toBeInTheDocument();
    expect(screen.queryByText(/allowlist/i)).not.toBeInTheDocument();
    await expectSearch("?view=today");
  });
});

describe("App sign-out", () => {
  it("posts to /api/auth/logout and returns to sign-in", async () => {
    route({ [ME]: ok(USER), [LOGOUT]: noContent });

    render(<App />);
    const button = await screen.findByRole("button", { name: /sign out/i });
    fireEvent.click(button);

    expect(await signInLink()).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      LOGOUT,
      expect.objectContaining({ method: "POST", credentials: "include" }),
    );
  });

  it("stays signed in and offers a retry when logout 500s", async () => {
    route({ [ME]: ok(USER), [LOGOUT]: json(500, { error: "Internal error" }) });

    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: /sign out/i }));

    // A 500 is `req.logout()`'s callback erroring: the session may have
    // survived, so the only honest answer is "that didn't work, try again".
    await waitFor(() => {
      expect(shellStatus()).toHaveTextContent(SIGN_OUT_FAILED);
    });
    expectStillSignedIn();
    // The flag has to be released or the retry it just offered is unclickable.
    expect(signOutButton()).toBeEnabled();
  });

  it("stays signed in when the auth limiter refuses logout with a 429", async () => {
    route({
      [ME]: ok(USER),
      [LOGOUT]: json(429, { error: "Too many requests" }),
    });

    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: /sign out/i }));

    // The limiter answers before the route runs, so nothing touched the
    // session: reading this as a successful sign-out would strand a live
    // session behind a sign-in screen.
    await waitFor(() => {
      expect(shellStatus()).toHaveTextContent(SIGN_OUT_FAILED);
    });
    expectStillSignedIn();
    expect(signOutButton()).toBeEnabled();
  });

  it("lands on sign-in when logout 401s because the session is already gone", async () => {
    route({ [ME]: ok(USER), [LOGOUT]: unauthorized });

    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: /sign out/i }));

    // A 401 proves there is no session left to destroy. The client's global
    // 401 handler also fires on this response; both paths agree on signedOut,
    // so the end state is sign-in with no retry copy and no stray notice.
    expect(await signInLink()).toBeInTheDocument();
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
    expect(screen.queryByText(SIGN_OUT_FAILED)).not.toBeInTheDocument();
    expect(logoutCalls()).toHaveLength(1);
  });

  it("lands on sign-in when logout 403s", async () => {
    route({ [ME]: ok(USER), [LOGOUT]: json(403, { error: "Forbidden" }) });

    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: /sign out/i }));

    // Unlike a 401, nothing in the client's global handling reacts to a 403, so
    // this pins sign-out's own "nothing left to destroy" branch.
    expect(await signInLink()).toBeInTheDocument();
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
  });

  it("disables the button in flight so a second click spends no extra request", async () => {
    const logout = deferred();
    route({ [ME]: ok(USER), [LOGOUT]: () => logout.promise });

    render(<App />);
    const button = await screen.findByRole("button", { name: /sign out/i });
    fireEvent.click(button);

    expect(button).toBeDisabled();
    // An impatient second click must not spend another of the auth rate
    // limiter's tokens on the same sign-out.
    fireEvent.click(button);
    expect(logoutCalls()).toHaveLength(1);

    await act(async () => {
      logout.resolve(new Response(null, { status: 204 }));
      await logout.promise;
    });

    expect(await signInLink()).toBeInTheDocument();
    expect(logoutCalls()).toHaveLength(1);
  });

  it("stays signed in and offers a retry when logout never reaches the server", async () => {
    route({ [ME]: ok(USER), [LOGOUT]: offline });

    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: /sign out/i }));

    // The request was attempted and rejected at the network level, so the
    // cookie and its server session are both still live: showing sign-in here
    // would claim a session was destroyed that a reload would restore.
    await waitFor(() => {
      expect(shellStatus()).toHaveTextContent(SIGN_OUT_FAILED);
    });
    expect(screen.getByText("Chef · chef@example.com")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /sign out/i }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: /sign in with google/i }),
    ).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      LOGOUT,
      expect.objectContaining({ method: "POST", credentials: "include" }),
    );
  });

  it("clears the retry copy on the next attempt and signs out when it lands", async () => {
    route({ [ME]: ok(USER), [LOGOUT]: offline });

    render(<App />);
    const button = await screen.findByRole("button", { name: /sign out/i });
    fireEvent.click(button);
    expect(await screen.findByText(SIGN_OUT_FAILED)).toBeInTheDocument();

    // Held in flight: the stale warning must go the moment the retry starts,
    // not only once it answers, or it reads as a failure of this attempt.
    const retry = deferred();
    route({ [ME]: ok(USER), [LOGOUT]: () => retry.promise });
    fireEvent.click(button);
    expect(shellStatus()).toBeEmptyDOMElement();

    await act(async () => {
      retry.resolve(new Response(null, { status: 204 }));
      await retry.promise;
    });

    expect(await signInLink()).toBeInTheDocument();
    expect(screen.queryByText(SIGN_OUT_FAILED)).not.toBeInTheDocument();
  });
});

describe("App shell navigation", () => {
  const DETECTED = "/api/settings/detected";

  const settingsToggle = () => screen.getByRole("button", { name: "Settings" });
  const todayNav = () => screen.getByRole("button", { name: "Today" });
  const captureNav = () => screen.getByRole("button", { name: "Capture" });
  const planNav = () => screen.getByRole("button", { name: "Plan" });
  const summaryNav = () => screen.getByRole("button", { name: "Summary" });
  /**
   * Matched on the start of the name: with a session open the nav item is
   * called "Focus, session active", and both spellings are this one control.
   */
  const focusNav = () => screen.getByRole("button", { name: /^focus/i });
  const main = () => screen.getByRole("main");

  const dumpBox = () => screen.getByRole("textbox", { name: "Brain dump" });
  const parseButton = () => screen.getByRole("button", { name: "Parse" });
  /** Matches both spellings of the one control: "Save 1 task" and "Saving…". */
  const saveButton = () => screen.getByRole("button", { name: /^sav/i });
  /** Row controls are named by 1-based position, as a screen reader hears them. */
  const titleInput = (n: number) =>
    screen.getByRole("textbox", { name: `Title, task ${String(n)}` });
  const projectInput = (n: number) =>
    screen.getByRole("textbox", { name: `Project, task ${String(n)}` });

  /**
   * Signs in and waits for the shell, which is where the toggle lives — and
   * then for the task list (the default view) to finish loading, so its
   * spinner can't linger as a second `role="status"` region under assertions
   * that expect only the shell's.
   */
  async function renderShell(): Promise<void> {
    render(<App />);
    expect(
      await screen.findByText("Chef · chef@example.com"),
    ).toBeInTheDocument();
    expect(
      await screen.findByRole("heading", { name: /to do/i }),
    ).toBeInTheDocument();
  }

  /**
   * The shell, on the capture screen, with a dump typed and its parse just
   * fired — the starting point for everything that then crosses a view change.
   */
  async function startParse(): Promise<void> {
    await renderShell();
    fireEvent.click(captureNav());
    fireEvent.change(dumpBox(), { target: { value: "sharpen the knives" } });
    fireEvent.click(parseButton());
  }

  it("reaches settings from the header and comes back", async () => {
    route({ [ME]: ok(USER) });
    await renderShell();

    expect(main()).toHaveAccessibleName("Today");
    expect(todayNav()).toHaveAttribute("aria-current", "page");
    fireEvent.click(settingsToggle());

    // The landmark is renamed, not just its contents swapped: that name is
    // what gets read out on arrival.
    expect(main()).toHaveAccessibleName("Settings");
    expect(
      await screen.findByRole("heading", { name: "Settings", level: 2 }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: "Today" }),
    ).not.toBeInTheDocument();
    // Which view you are on, said in the nav rather than by styling alone.
    expect(settingsToggle()).toHaveAttribute("aria-current", "page");
    expect(todayNav()).not.toHaveAttribute("aria-current");

    fireEvent.click(todayNav());

    expect(main()).toHaveAccessibleName("Today");
    expect(
      screen.getByRole("heading", { name: "Today", level: 2 }),
    ).toBeInTheDocument();
    // Every view stays one click away from every other, or a screen is a dead
    // end until the page is reloaded.
    expect(settingsToggle()).toBeInTheDocument();
    expect(focusNav()).toBeInTheDocument();
    expect(todayNav()).toHaveAttribute("aria-current", "page");
  });

  it("reaches the focus screen from the header", async () => {
    route({ [ME]: ok(USER) });
    await renderShell();

    fireEvent.click(focusNav());

    expect(main()).toHaveAccessibleName("Focus");
    expect(
      await screen.findByRole("heading", { name: "Focus", level: 2 }),
    ).toBeInTheDocument();
    expect(focusNav()).toHaveAttribute("aria-current", "page");
  });

  it("reaches the capture screen from the header", async () => {
    route({ [ME]: ok(USER) });
    await renderShell();

    fireEvent.click(captureNav());

    expect(main()).toHaveAccessibleName("Capture");
    expect(
      await screen.findByRole("heading", { name: "Capture", level: 2 }),
    ).toBeInTheDocument();
    expect(captureNav()).toHaveAttribute("aria-current", "page");
  });

  it("lists the views in the day's order, which is also tab order", async () => {
    route({ [ME]: ok(USER) });
    await renderShell();

    // The dump is the morning's first move, the plan is what it turns into,
    // the list is what you come back to all day, and the summary is where the
    // day ends — which puts it after Focus and before Settings, the one item
    // that is not part of the day at all.
    expect(
      within(screen.getByRole("navigation", { name: "Views" }))
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(["Capture", "Plan", "Today", "Focus", "Summary", "Settings"]);
  });

  it("reaches the plan screen from the header", async () => {
    route({ [ME]: ok(USER), [PLAN_TODAY]: ok(DAY_PLAN) });
    await renderShell();

    fireEvent.click(planNav());

    expect(main()).toHaveAccessibleName("Plan");
    expect(
      await screen.findByRole("heading", { name: "Plan", level: 2 }),
    ).toBeInTheDocument();
    expect(planNav()).toHaveAttribute("aria-current", "page");
    // The screen does its own read on arrival, and draws what it got.
    expect(await screen.findByText("Write spec")).toBeInTheDocument();
  });

  it("offers to plan the day when the plan screen finds none stored", async () => {
    route({ [ME]: ok(USER), [PLAN_TODAY]: noContent });
    await renderShell();

    fireEvent.click(planNav());

    expect(
      await screen.findByRole("button", { name: "Plan my day" }),
    ).toBeInTheDocument();
  });

  it("reaches the summary screen from the header", async () => {
    route({ [ME]: ok(USER), [SUMMARY]: ok(DAY_SUMMARY) });
    await renderShell();

    fireEvent.click(summaryNav());

    expect(main()).toHaveAccessibleName("Summary");
    expect(
      await screen.findByRole("heading", { name: "Summary", level: 2 }),
    ).toBeInTheDocument();
    expect(summaryNav()).toHaveAttribute("aria-current", "page");
    expect(
      screen.queryByRole("heading", { name: "Today" }),
    ).not.toBeInTheDocument();
    // The screen does its own read on arrival, for a named day, and draws what
    // it got.
    expect(await screen.findByText("Write spec")).toBeInTheDocument();
    expect(
      fetchMock.mock.calls
        .map(([input]) => String(input))
        .filter((url) => url.startsWith(`${SUMMARY}?date=`)),
    ).toHaveLength(1);

    fireEvent.click(todayNav());

    // Every view stays one click away from every other.
    expect(main()).toHaveAccessibleName("Today");
    expect(summaryNav()).not.toHaveAttribute("aria-current");
  });

  it("marks the focus nav item when a block opens a session", async () => {
    route({
      [ME]: ok(USER),
      [PLAN_TODAY]: ok(DAY_PLAN),
      [SESSIONS]: json(201, startedSession()),
    });
    await renderShell();

    fireEvent.click(planNav());
    fireEvent.click(
      await screen.findByRole("button", { name: /^start session on/i }),
    );

    // Handed over to the screen that runs it…
    expect(
      await screen.findByRole("heading", { name: "Focus", level: 2 }),
    ).toBeInTheDocument();
    expect(main()).toHaveAccessibleName("Focus");
    // …and the shell's own dot describes the session the block opened, which
    // only works because the start is reported up rather than kept there.
    await waitFor(() => {
      expect(focusNav()).toHaveAccessibleName(/session active/i);
    });
  });

  it("shows where you left off on a session a block opened, without a reload", async () => {
    // The start response carries `lastNote: null`; the note is only on
    // `/active`, which answers "none" until the block has opened the session.
    const started = startedSession();
    let opened = false;
    route({
      [ME]: ok(USER),
      [PLAN_TODAY]: ok(DAY_PLAN),
      [SESSIONS]: () => {
        opened = true;
        return json(201, started)();
      },
      [ACTIVE_SESSION]: () =>
        opened
          ? ok({
              ...started,
              tasks: started.tasks.map((task) => ({
                ...task,
                lastNote: "Stopped at the auth section",
              })),
            })()
          : noContent(),
    });
    await renderShell();

    fireEvent.click(planNav());
    fireEvent.click(
      await screen.findByRole("button", { name: /^start session on/i }),
    );

    expect(
      await screen.findByRole("heading", { name: "Focus", level: 2 }),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Where you left off: Stopped at the auth section"),
    ).toBeInTheDocument();
    // The shell's mount read and the one re-read after the start: the focus
    // screen took the session it was handed and did not read a third time.
    expect(callsTo(ACTIVE_SESSION)).toHaveLength(2);
  });

  it("still opens the session a block started when the note re-read fails", async () => {
    let opened = false;
    route({
      [ME]: ok(USER),
      [PLAN_TODAY]: ok(DAY_PLAN),
      [SESSIONS]: () => {
        opened = true;
        return json(201, startedSession())();
      },
      [ACTIVE_SESSION]: () => (opened ? offline() : noContent()),
    });
    await renderShell();

    fireEvent.click(planNav());
    fireEvent.click(
      await screen.findByRole("button", { name: /^start session on/i }),
    );

    expect(
      await screen.findByRole("heading", { name: "Focus", level: 2 }),
    ).toBeInTheDocument();
    // The start response is what it runs on: the session, minus its notes.
    expect(screen.getByText("Time remaining")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /^Write spec, Working on this now/ }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/^where you left off:/i)).not.toBeInTheDocument();
    await waitFor(() => {
      expect(focusNav()).toHaveAccessibleName(/session active/i);
    });
  });

  it("keeps the capture draft while you glance at the task list", async () => {
    route({ [ME]: ok(USER), [DUMP_PARSE]: ok({ tasks: [PARSED_TASK] }) });
    await renderShell();

    fireEvent.click(captureNav());
    const dump = screen.getByRole("textbox", { name: "Brain dump" });
    fireEvent.change(dump, { target: { value: "sharpen the knives" } });
    fireEvent.click(screen.getByRole("button", { name: "Parse" }));
    expect(
      await screen.findByRole("textbox", { name: "Title, task 1" }),
    ).toHaveValue("Sharpen knives");

    fireEvent.click(todayNav());
    expect(
      screen.queryByRole("textbox", { name: "Brain dump" }),
    ).not.toBeInTheDocument();
    fireEvent.click(captureNav());

    // The screen unmounts on every view change, and a parse costs a Claude
    // call: the draft has to outlive the trip, text and rows both.
    expect(screen.getByRole("textbox", { name: "Brain dump" })).toHaveValue(
      "sharpen the knives",
    );
    expect(screen.getByRole("textbox", { name: "Title, task 1" })).toHaveValue(
      "Sharpen knives",
    );
  });

  it("clears the draft and shows the task list once the batch is saved", async () => {
    route({
      [ME]: ok(USER),
      [DUMP_PARSE]: ok({ tasks: [PARSED_TASK] }),
      [TASKS_BULK]: json(201, { tasks: [] }),
    });
    await renderShell();

    fireEvent.click(captureNav());
    fireEvent.change(screen.getByRole("textbox", { name: "Brain dump" }), {
      target: { value: "sharpen the knives" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Parse" }));
    fireEvent.click(await screen.findByRole("button", { name: "Save 1 task" }));

    // The tasks exist now, so the capture screen's work is done: the list is
    // where they are, and it re-reads `/api/tasks` on arrival.
    expect(
      await screen.findByRole("heading", { name: "Today", level: 2 }),
    ).toBeInTheDocument();
    expect(main()).toHaveAccessibleName("Today");
    expect(callsTo(TASKS_BULK)).toHaveLength(1);

    fireEvent.click(captureNav());

    // A spent draft must not come back: re-saving it would double the batch.
    expect(screen.getByRole("textbox", { name: "Brain dump" })).toHaveValue("");
    expect(
      screen.queryByRole("textbox", { name: "Title, task 1" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: /review/i }),
    ).not.toBeInTheDocument();
  });

  it("keeps the save in flight across a view change, and sends one batch", async () => {
    const save = deferred();
    route({
      [ME]: ok(USER),
      [DUMP_PARSE]: ok({ tasks: [PARSED_TASK] }),
      [TASKS_BULK]: () => save.promise,
    });
    await startParse();

    fireEvent.click(await screen.findByRole("button", { name: "Save 1 task" }));
    expect(callsTo(TASKS_BULK)).toHaveLength(1);

    fireEvent.click(todayNav());
    fireEvent.click(captureNav());

    // The flag belongs to the shell, not to this screen's mount: a glance at
    // the task list must not re-enable the button and double the batch.
    expect(saveButton()).toHaveAccessibleName("Saving…");
    expect(saveButton()).toBeDisabled();
    fireEvent.click(saveButton());
    expect(callsTo(TASKS_BULK)).toHaveLength(1);

    await act(async () => {
      save.resolve(jsonResponse(201, { tasks: [] }));
      await save.promise;
    });

    expect(main()).toHaveAccessibleName("Today");
    expect(callsTo(TASKS_BULK)).toHaveLength(1);
  });

  it("finds the draft spent when the save lands while you are elsewhere", async () => {
    const save = deferred();
    route({
      [ME]: ok(USER),
      [DUMP_PARSE]: ok({ tasks: [PARSED_TASK] }),
      [TASKS_BULK]: () => save.promise,
    });
    await startParse();

    fireEvent.click(await screen.findByRole("button", { name: "Save 1 task" }));
    fireEvent.click(todayNav());

    await act(async () => {
      save.resolve(jsonResponse(201, { tasks: [] }));
      await save.promise;
    });

    fireEvent.click(captureNav());

    // The batch is stored, so the draft that made it is gone even though the
    // screen was unmounted when it landed — there is nothing left to re-save.
    expect(dumpBox()).toHaveValue("");
    expect(
      screen.queryByRole("button", { name: /^sav/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: /review/i }),
    ).not.toBeInTheDocument();
    expect(callsTo(TASKS_BULK)).toHaveLength(1);
  });

  it("leaves settings on screen when the save lands there, but still spends the draft", async () => {
    const save = deferred();
    route({
      [ME]: ok(USER),
      [DUMP_PARSE]: ok({ tasks: [PARSED_TASK] }),
      [TASKS_BULK]: () => save.promise,
    });
    await startParse();

    fireEvent.click(await screen.findByRole("button", { name: "Save 1 task" }));
    fireEvent.click(settingsToggle());

    await act(async () => {
      save.resolve(jsonResponse(201, { tasks: [] }));
      await save.promise;
    });

    // Settings is a screen the user navigated to on purpose: a save landing
    // while they are on it must not yank them onto the task list and discard
    // whatever they were doing there.
    expect(main()).toHaveAccessibleName("Settings");
    expect(
      screen.getByRole("heading", { name: "Settings", level: 2 }),
    ).toBeInTheDocument();

    fireEvent.click(captureNav());

    // The batch is stored all the same, so the draft that made it is spent —
    // staying put changes where the save is announced, not whether it happened.
    expect(dumpBox()).toHaveValue("");
    expect(
      screen.queryByRole("heading", { name: /review/i }),
    ).not.toBeInTheDocument();
  });

  it("keeps the parse in flight across a view change, and spends one call", async () => {
    const parse = deferred();
    route({ [ME]: ok(USER), [DUMP_PARSE]: () => parse.promise });
    await startParse();
    expect(callsTo(DUMP_PARSE)).toHaveLength(1);

    fireEvent.click(todayNav());
    fireEvent.click(captureNav());

    // A Claude call takes seconds: the trip to the list must not offer to buy
    // a second one of them.
    const parsing = screen.getByRole("button", { name: "Parsing…" });
    expect(parsing).toBeDisabled();
    fireEvent.click(parsing);
    expect(callsTo(DUMP_PARSE)).toHaveLength(1);

    await act(async () => {
      parse.resolve(jsonResponse(200, { tasks: [PARSED_TASK] }));
      await parse.promise;
    });

    expect(titleInput(1)).toHaveValue("Sharpen knives");
    expect(parseButton()).toBeEnabled();
    expect(callsTo(DUMP_PARSE)).toHaveLength(1);
  });

  it("has a failed parse's answer waiting when it lands while you are away", async () => {
    const parse = deferred();
    route({ [ME]: ok(USER), [DUMP_PARSE]: () => parse.promise });
    await startParse();

    fireEvent.click(todayNav());
    await act(async () => {
      parse.resolve(jsonResponse(429, { error: "Too many requests" }));
      await parse.promise;
    });

    fireEvent.click(captureNav());

    // Announced to a screen that was gone when the request answered: the
    // message has to survive the wait, or the parse looks like it did nothing.
    expect(screen.getByRole("alert")).toHaveTextContent(
      /give it a few minutes/i,
    );
    expect(dumpBox()).toHaveValue("sharpen the knives");
    expect(parseButton()).toBeEnabled();
  });

  it("has a refused save's row messages waiting too", async () => {
    const save = deferred();
    route({
      [ME]: ok(USER),
      [DUMP_PARSE]: ok({ tasks: [PARSED_TASK, PARSED_TASK] }),
      [TASKS_BULK]: () => save.promise,
    });
    await startParse();

    expect(
      await screen.findByRole("button", { name: "Save 2 tasks" }),
    ).toBeInTheDocument();
    fireEvent.change(projectInput(1), { target: { value: "Kitchen" } });
    fireEvent.click(saveButton());
    fireEvent.click(todayNav());

    await act(async () => {
      save.resolve(
        jsonResponse(400, {
          error: "Validation failed",
          fields: { "tasks[1].title": "Title is required" },
        }),
      );
      await save.promise;
    });

    fireEvent.click(captureNav());

    expect(screen.getByText("Title is required")).toBeInTheDocument();
    expect(titleInput(2)).toHaveAttribute("aria-invalid", "true");
    expect(titleInput(1)).toHaveAttribute("aria-invalid", "false");
    // Nothing was written, so the batch is still the user's to correct — and
    // correcting it needs the button released, unmount or no unmount.
    expect(projectInput(1)).toHaveValue("Kitchen");
    expect(saveButton()).toHaveAccessibleName("Save 2 tasks");
    expect(saveButton()).toBeEnabled();
  });

  it("moves focus to the main landmark on every view change", async () => {
    route({ [ME]: ok(USER) });
    await renderShell();

    fireEvent.click(settingsToggle());
    expect(main()).toHaveFocus();

    fireEvent.click(focusNav());
    expect(main()).toHaveFocus();

    fireEvent.click(todayNav());
    expect(main()).toHaveFocus();
  });

  it("marks the focus nav item when a session is running", async () => {
    const open = {
      id: "s1",
      plannedMin: 25,
      startedAt: new Date().toISOString(),
      tasks: [],
      openSegment: null,
    };
    route({ [ME]: ok(USER), [ACTIVE_SESSION]: ok(open) });
    await renderShell();

    // A dot alone would say it in colour only: the words have to be in the
    // control's name.
    await waitFor(() => {
      expect(focusNav()).toHaveAccessibleName(/session active/i);
    });
  });

  it("leaves the focus nav item unmarked when no session is running", async () => {
    route({ [ME]: ok(USER) });
    await renderShell();

    // `/active` answered 204 — nothing is running, so nothing to announce.
    expect(focusNav()).toHaveAccessibleName("Focus");
    await waitFor(() => {
      expect(callsTo(ACTIVE_SESSION)).toHaveLength(1);
    });
    expect(focusNav()).toHaveAccessibleName("Focus");
  });

  it("leaves focus alone on arrival, including StrictMode's second pass", async () => {
    route({ [ME]: ok(USER) });

    render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
    expect(
      await screen.findByText("Chef · chef@example.com"),
    ).toBeInTheDocument();

    // Nothing changed view here, so nothing may yank focus off whatever the
    // user was on — least of all the double mount.
    expect(document.body).toHaveFocus();
    expect(screen.getByRole("main")).not.toHaveFocus();
  });

  it("offers the toggle as a focusable native button, so Enter and Space work", async () => {
    route({ [ME]: ok(USER) });
    await renderShell();
    const toggle = settingsToggle();

    // Keyboard activation itself is the browser's, and `jsdom` does not
    // synthesise it: what this can check is that the control is a real,
    // reachable, non-submitting button rather than a clickable `div`.
    expect(toggle.tagName).toBe("BUTTON");
    expect(toggle).toHaveAttribute("type", "button");
    expect(toggle).toBeEnabled();
    expect(toggle).not.toHaveAttribute("tabindex");

    toggle.focus();
    expect(toggle).toHaveFocus();
  });

  it("keeps sign-out reachable from the settings view", async () => {
    route({ [ME]: ok(USER), [LOGOUT]: noContent });
    await renderShell();
    fireEvent.click(settingsToggle());

    fireEvent.click(signOutButton());

    expect(await signInLink()).toBeInTheDocument();
  });

  it("shows the settings load failure in place, with the shell intact", async () => {
    route({ [ME]: ok(USER), [SETTINGS]: offline });
    await renderShell();

    // Detection failing first must not stop the screen from loading, nor
    // leave its own notice behind on the way in.
    expect(shellStatus()).toBeEmptyDOMElement();
    fireEvent.click(settingsToggle());

    expect(await screen.findByRole("alert")).toHaveTextContent(
      /couldn't load your settings/i,
    );
    expectStillSignedIn();
  });

  it("fills in the detected zone once, for a signed-in user only", async () => {
    const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const storedZone = browserZone === "UTC" ? "Europe/Paris" : "UTC";
    route({
      [ME]: ok(USER),
      [SETTINGS]: ok({ timezone: storedZone, timezoneSource: "DETECTED" }),
      [DETECTED]: noContent,
    });

    render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
    expect(
      await screen.findByText("Chef · chef@example.com"),
    ).toBeInTheDocument();

    // Pins that the hook is mounted in the signed-in subtree at all, and that
    // the shell's own double mount cannot double the write.
    await waitFor(() => {
      expect(callsTo(DETECTED)).toHaveLength(1);
    });
    expect(fetchMock).toHaveBeenCalledWith(
      DETECTED,
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ timezone: browserZone }),
      }),
    );
    // The task list's own spinner is a second status region until it loads,
    // as `renderShell` notes; the one meant below is the shell's.
    expect(
      await screen.findByRole("heading", { name: /to do/i }),
    ).toBeInTheDocument();
    expect(shellStatus()).toBeEmptyDOMElement();
  });

  it("reads no settings at all for a signed-out visitor", async () => {
    route({ [ME]: unauthorized });

    render(<App />);
    expect(await signInLink()).toBeInTheDocument();

    // Settings is signed-in work: a visitor's detection request would only
    // ever come back 401. So is the session read behind the nav dot.
    expect(callsTo(SETTINGS)).toHaveLength(0);
    expect(callsTo(ACTIVE_SESSION)).toHaveLength(0);
  });
});

describe("App mid-session expiry", () => {
  it("returns to sign-in when any later request 401s", async () => {
    route({ [ME]: ok(USER) });

    render(<App />);
    expect(
      await screen.findByText("Chef · chef@example.com"),
    ).toBeInTheDocument();

    // Re-routed only after the shell settled: the task list reads this path
    // on mount, and the point here is a request that expires *mid*-session.
    route({ [ME]: ok(USER), [TASKS]: unauthorized });
    await act(async () => {
      await expect(apiFetch("/tasks")).rejects.toBeInstanceOf(ApiRequestError);
    });

    expect(await signInLink()).toBeInTheDocument();
    // An expired cookie is not a failed sign-in attempt: no warning copy.
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
  });
});

describe("App opening view", () => {
  const main = () => screen.getByRole("main");
  const nav = (name: string) => screen.getByRole("button", { name });
  const dumpBox = () => screen.findByRole("textbox", { name: "Brain dump" });
  const taskList = () => screen.findByRole("heading", { name: /to do/i });
  const queryTaskList = () => screen.queryByRole("heading", { name: /to do/i });

  /** Signs in and waits for the shell only: what `main` then holds is the test. */
  async function renderShell(strict = false): Promise<() => void> {
    const { unmount } = render(
      strict ? (
        <StrictMode>
          <App />
        </StrictMode>
      ) : (
        <App />
      ),
    );
    expect(
      await screen.findByText("Chef · chef@example.com"),
    ).toBeInTheDocument();

    return unmount;
  }

  /**
   * Captures the shell's cap timer instead of waiting it out or faking the
   * clock: every other timer (testing-library's own polling included) runs for
   * real, and the test fires the cap when it means to.
   */
  function holdCap(): { fire: () => void } {
    const realSetTimeout = window.setTimeout.bind(window);
    let capped: (() => void) | null = null;

    vi.spyOn(window, "setTimeout").mockImplementation(((
      handler: () => void,
      ms?: number,
    ) => {
      if (ms === 2000) {
        capped = handler;

        return 0;
      }

      return realSetTimeout(handler, ms);
    }) as typeof window.setTimeout);

    return {
      fire: () => {
        expect(capped, "the shell never started its cap timer").not.toBeNull();
        act(() => {
          capped?.();
        });
      },
    };
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("opens on Capture when no dump is saved today, never showing Today first", async () => {
    const read = deferred();
    route({ [ME]: ok(USER), [DUMP_TODAY]: () => read.promise });
    await renderShell();

    // Undecided: a loading state in `main`, no view marked current, and the
    // task list neither rendered nor read.
    expect(main()).toHaveAccessibleName("Loading");
    expect(within(main()).getByRole("status")).toHaveTextContent("Loading…");
    expect(queryTaskList()).not.toBeInTheDocument();
    for (const name of ["Capture", "Plan", "Today", "Settings"]) {
      expect(nav(name)).not.toHaveAttribute("aria-current");
    }

    await act(async () => {
      read.resolve(jsonResponse(200, { dumpedToday: false }));
      await read.promise;
    });

    expect(await dumpBox()).toBeInTheDocument();
    expect(main()).toHaveAccessibleName("Capture");
    expect(nav("Capture")).toHaveAttribute("aria-current", "page");
    expect(queryTaskList()).not.toBeInTheDocument();
    expect(callsTo(TASKS)).toHaveLength(0);
    // The shell's own decision, not a view change: focus stays where it was.
    expect(main()).not.toHaveFocus();
    expect(document.body).toHaveFocus();
  });

  it("opens on Today when a dump is already saved", async () => {
    route({ [ME]: ok(USER), [DUMP_TODAY]: ok({ dumpedToday: true }) });
    await renderShell();

    expect(await taskList()).toBeInTheDocument();
    expect(main()).toHaveAccessibleName("Today");
    expect(nav("Today")).toHaveAttribute("aria-current", "page");
    expect(main()).not.toHaveFocus();
  });

  it("leaves focus alone on a Capture opening under StrictMode's double mount", async () => {
    route({ [ME]: ok(USER), [DUMP_TODAY]: ok({ dumpedToday: false }) });
    await renderShell(true);

    expect(await dumpBox()).toBeInTheDocument();
    expect(main()).not.toHaveFocus();
    expect(document.body).toHaveFocus();
  });

  it.each([
    ["answers 500", json(500, { error: "Internal Server Error" })],
    ["never reaches the server", offline],
  ])("falls back to Today when the read %s", async (_label, handler) => {
    route({ [ME]: ok(USER), [DUMP_TODAY]: handler });
    await renderShell();

    expect(await taskList()).toBeInTheDocument();
    expect(main()).toHaveAccessibleName("Today");
    // Quiet: the shell's status region has nothing to say about it.
    expect(screen.queryByText(/couldn/i)).not.toBeInTheDocument();
  });

  it("opens on Today when the read hangs past the cap, and ignores a late answer", async () => {
    const cap = holdCap();
    const read = deferred();
    route({ [ME]: ok(USER), [DUMP_TODAY]: () => read.promise });
    await renderShell();

    expect(main()).toHaveAccessibleName("Loading");

    cap.fire();

    expect(main()).toHaveAccessibleName("Today");
    expect(await taskList()).toBeInTheDocument();
    expect(main()).not.toHaveFocus();

    await act(async () => {
      read.resolve(jsonResponse(200, { dumpedToday: false }));
      await read.promise;
    });
    // Give the late answer every chance to land before saying it did nothing.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(main()).toHaveAccessibleName("Today");
    expect(
      screen.queryByRole("textbox", { name: "Brain dump" }),
    ).not.toBeInTheDocument();
  });

  it("keeps the view the user picked before the read answered", async () => {
    const cap = holdCap();
    const read = deferred();
    route({ [ME]: ok(USER), [DUMP_TODAY]: () => read.promise });
    await renderShell();

    fireEvent.click(nav("Settings"));

    expect(main()).toHaveAccessibleName("Settings");
    // A pick is a view change like any other, even as the first view shown.
    expect(main()).toHaveFocus();

    await act(async () => {
      read.resolve(jsonResponse(200, { dumpedToday: false }));
      await read.promise;
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    cap.fire();

    expect(main()).toHaveAccessibleName("Settings");
    expect(nav("Settings")).toHaveAttribute("aria-current", "page");
    expect(
      screen.queryByRole("textbox", { name: "Brain dump" }),
    ).not.toBeInTheDocument();
  });

  it("stops redirecting for the day once the user leaves Capture, and starts again the next day", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 11, 29, 9, 0, 0));
    route({ [ME]: ok(USER), [DUMP_TODAY]: ok({ dumpedToday: false }) });

    const unmountFirst = await renderShell();
    expect(await dumpBox()).toBeInTheDocument();

    fireEvent.click(nav("Plan"));
    expect(main()).toHaveAccessibleName("Plan");
    unmountFirst();

    // A reload the same day: still no dump saved, but the skip stands — and
    // the task list is there at once, with no read to wait on.
    const unmountSecond = await renderShell();
    expect(main()).toHaveAccessibleName("Today");
    expect(await taskList()).toBeInTheDocument();
    expect(callsTo(DUMP_TODAY)).toHaveLength(1);
    unmountSecond();

    vi.setSystemTime(new Date(2026, 11, 30, 9, 0, 0));
    await renderShell();
    expect(await dumpBox()).toBeInTheDocument();
    expect(main()).toHaveAccessibleName("Capture");
    expect(callsTo(DUMP_TODAY)).toHaveLength(2);
  });

  it("remembers the skip with a day-only key and no personal data", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 0, 5, 9, 0, 0));
    route({ [ME]: ok(USER), [DUMP_TODAY]: ok({ dumpedToday: false }) });
    await renderShell();
    expect(await dumpBox()).toBeInTheDocument();
    expect(window.sessionStorage).toHaveLength(0);

    fireEvent.click(nav("Today"));

    expect(window.sessionStorage).toHaveLength(1);
    expect(window.sessionStorage.getItem("mise:view-chosen:2026-01-05")).toBe(
      "1",
    );
  });

  it("still opens per the read, and still navigates, when sessionStorage throws", async () => {
    const blocked = () => {
      throw new DOMException("The operation is insecure.", "SecurityError");
    };
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(blocked);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(blocked);
    route({ [ME]: ok(USER), [DUMP_TODAY]: ok({ dumpedToday: false }) });
    await renderShell();

    expect(await dumpBox()).toBeInTheDocument();

    fireEvent.click(nav("Today"));

    expect(main()).toHaveAccessibleName("Today");
    expect(await taskList()).toBeInTheDocument();
  });

  it("works when the sessionStorage getter itself throws", async () => {
    vi.spyOn(window, "sessionStorage", "get").mockImplementation(() => {
      throw new DOMException("The operation is insecure.", "SecurityError");
    });
    route({ [ME]: ok(USER), [DUMP_TODAY]: ok({ dumpedToday: true }) });
    await renderShell();

    expect(await taskList()).toBeInTheDocument();
    fireEvent.click(nav("Capture"));
    expect(await dumpBox()).toBeInTheDocument();
  });

  it("leaves Capture one click away after opening on Today", async () => {
    route({ [ME]: ok(USER), [DUMP_TODAY]: ok({ dumpedToday: true }) });
    await renderShell();
    expect(await taskList()).toBeInTheDocument();

    fireEvent.click(nav("Capture"));

    expect(await dumpBox()).toBeInTheDocument();
  });
});

describe("App evening review prompt", () => {
  const PROMPT = "Ready to review your day?";
  const REVIEWED_KEY = "mise:review-nudge:reviewed-day";
  const DISMISSED_KEY = "mise:review-nudge:dismissed-day";
  /** The UTC day the clock is pinned to, which is the stored zone's day. */
  const TODAY = "2026-12-10";

  /** An instant on a December 2026 day, by the stored zone's (UTC) clock. */
  const at = (hour: number, minute = 0, day = 10) =>
    new Date(Date.UTC(2026, 11, day, hour, minute));

  const main = () => screen.getByRole("main");
  const nav = (name: string) => screen.getByRole("button", { name });
  const reminder = () =>
    screen.getByRole("status", { name: "Review reminder" });
  const openSummary = () =>
    screen.findByRole("button", { name: "Open Summary" });
  const notNow = () => screen.getByRole("button", { name: "Not now" });
  const queryOpenSummary = () =>
    screen.queryByRole("button", { name: "Open Summary" });

  /** Signs in and waits for the shell and its opening view, the task list. */
  async function renderShell(): Promise<() => void> {
    const { unmount } = render(<App />);
    expect(
      await screen.findByText("Chef · chef@example.com"),
    ).toBeInTheDocument();
    expect(
      await screen.findByRole("heading", { name: /to do/i }),
    ).toBeInTheDocument();

    return unmount;
  }

  /**
   * Lets every request already answered reach the component: a prompt that is
   * absent has nothing to wait for, so "still not there" is only worth
   * asserting once the settings read behind it has had its turn.
   */
  async function settle(): Promise<void> {
    for (let turn = 0; turn < 3; turn += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
  }

  /**
   * Captures the prompt's once-a-minute re-read instead of waiting it out:
   * every other interval (the Focus timer's included) runs for real, and the
   * test fires this one when it means to.
   */
  function holdRecheck(): { fire: () => void; cleared: () => boolean } {
    const realSetInterval = window.setInterval.bind(window);
    const realClearInterval = window.clearInterval.bind(window);
    const HELD = 987_654;
    let recheck: (() => void) | null = null;
    let cleared = false;

    vi.spyOn(window, "setInterval").mockImplementation(((
      handler: () => void,
      ms?: number,
    ) => {
      if (ms === 60_000) {
        recheck = handler;

        return HELD;
      }

      return realSetInterval(handler, ms);
    }) as typeof window.setInterval);
    vi.spyOn(window, "clearInterval").mockImplementation(((id?: number) => {
      if (id === HELD) {
        cleared = true;

        return;
      }

      realClearInterval(id);
    }) as typeof window.clearInterval);

    return {
      fire: () => {
        expect(recheck, "the prompt never started its re-read").not.toBeNull();
        act(() => {
          recheck?.();
        });
      },
      cleared: () => cleared,
    };
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("shows the prompt, with both controls, from 18:00 in the stored zone", async () => {
    vi.setSystemTime(at(18));
    route({ [ME]: ok(USER) });
    await renderShell();

    expect(await openSummary()).toBeInTheDocument();
    expect(reminder()).toHaveTextContent(PROMPT);
    expect(notNow()).toBeInTheDocument();
    // Real buttons, so Enter and Space work without a handler of their own.
    expect(queryOpenSummary()?.tagName).toBe("BUTTON");
    expect(notNow().tagName).toBe("BUTTON");
    // Its own region, above `main` and not inside it.
    expect(main()).not.toContainElement(reminder());
    expect(
      reminder().compareDocumentPosition(main()) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0);
  });

  it("measures 18:00 in the stored zone, not in UTC or the browser's", async () => {
    // 05:00 UTC is 19:00 the same day at UTC+14, and morning nearly
    // everywhere else.
    vi.setSystemTime(at(5));
    route({
      [ME]: ok(USER),
      [SETTINGS]: ok({
        timezone: "Pacific/Kiritimati",
        timezoneSource: "EXPLICIT",
      }),
    });
    await renderShell();

    expect(await openSummary()).toBeInTheDocument();
  });

  it("appears when 18:00 passes with the app open, without a remount or a focus move", async () => {
    const recheck = holdRecheck();
    vi.setSystemTime(at(17, 59));
    route({ [ME]: ok(USER) });
    const unmount = await renderShell();
    await settle();

    // The region is there, named and empty, before it has anything to say.
    expect(reminder()).toBeEmptyDOMElement();
    expect(queryOpenSummary()).not.toBeInTheDocument();

    // A re-read that finds it still 17:59 changes nothing.
    recheck.fire();
    expect(reminder()).toBeEmptyDOMElement();

    const sameRegion = reminder();
    nav("Today").focus();
    vi.setSystemTime(at(18));
    recheck.fire();

    // The same node, now carrying its text: that is what gets announced.
    expect(reminder()).toBe(sameRegion);
    expect(reminder()).toHaveTextContent(PROMPT);
    expect(queryOpenSummary()).toBeInTheDocument();
    expect(nav("Today")).toHaveFocus();

    // The re-read does not outlive the shell.
    expect(recheck.cleared()).toBe(false);
    unmount();
    expect(recheck.cleared()).toBe(true);
  });

  it("reads the clock again when the tab becomes visible", async () => {
    const visibility = vi
      .spyOn(document, "visibilityState", "get")
      .mockReturnValue("hidden");
    const removed = vi.spyOn(document, "removeEventListener");
    vi.setSystemTime(at(17, 59));
    route({ [ME]: ok(USER) });
    const unmount = await renderShell();
    await settle();

    // Going hidden is not a reason to look.
    vi.setSystemTime(at(18, 30));
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(queryOpenSummary()).not.toBeInTheDocument();

    visibility.mockReturnValue("visible");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(queryOpenSummary()).toBeInTheDocument();

    unmount();
    expect(removed).toHaveBeenCalledWith(
      "visibilitychange",
      expect.any(Function),
    );
  });

  it("stays away on Summary, and afterwards once today's Summary has loaded", async () => {
    vi.setSystemTime(at(19));
    route({ [ME]: ok(USER), [SUMMARY]: ok(DAY_SUMMARY) });
    await renderShell();
    expect(await openSummary()).toBeInTheDocument();
    expect(window.localStorage.getItem(REVIEWED_KEY)).toBeNull();

    fireEvent.click(nav("Summary"));

    expect(queryOpenSummary()).not.toBeInTheDocument();
    expect(reminder()).toBeEmptyDOMElement();
    expect(await screen.findByRole("table")).toBeInTheDocument();
    await waitFor(() => {
      expect(window.localStorage.getItem(REVIEWED_KEY)).toBe(TODAY);
    });

    fireEvent.click(nav("Today"));

    expect(main()).toHaveAccessibleName("Today");
    expect(queryOpenSummary()).not.toBeInTheDocument();
    expect(reminder()).toBeEmptyDOMElement();
  });

  it("comes back after a Summary visit whose read never landed", async () => {
    vi.setSystemTime(at(19));
    route({ [ME]: ok(USER), [SUMMARY]: offline });
    await renderShell();
    expect(await openSummary()).toBeInTheDocument();

    fireEvent.click(nav("Summary"));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(queryOpenSummary()).not.toBeInTheDocument();

    fireEvent.click(nav("Today"));

    expect(queryOpenSummary()).toBeInTheDocument();
    expect(window.localStorage.getItem(REVIEWED_KEY)).toBeNull();
  });

  it("goes on Not now, stays gone that day across a reload, and returns the next evening", async () => {
    vi.setSystemTime(at(18, 5));
    route({ [ME]: ok(USER) });
    const unmountFirst = await renderShell();
    expect(await openSummary()).toBeInTheDocument();

    fireEvent.click(notNow());

    expect(queryOpenSummary()).not.toBeInTheDocument();
    expect(reminder()).toBeEmptyDOMElement();
    // Not dropped to `body`, and not left on a button that is gone.
    expect(main()).toHaveFocus();
    // The view did not move: dismissing is not navigating.
    expect(main()).toHaveAccessibleName("Today");
    // One fixed key holding the day and nothing else.
    expect(window.localStorage).toHaveLength(1);
    expect(window.localStorage.getItem(DISMISSED_KEY)).toBe(TODAY);
    unmountFirst();

    // A reload later the same evening.
    vi.setSystemTime(at(22));
    const unmountSecond = await renderShell();
    await settle();
    expect(queryOpenSummary()).not.toBeInTheDocument();
    unmountSecond();

    // The next morning: not yet. The next evening: asked again.
    vi.setSystemTime(at(9, 0, 11));
    const unmountThird = await renderShell();
    await settle();
    expect(queryOpenSummary()).not.toBeInTheDocument();
    unmountThird();

    vi.setSystemTime(at(18, 0, 11));
    await renderShell();
    expect(await openSummary()).toBeInTheDocument();
    // Still one key: the new day is not a new entry.
    expect(window.localStorage.getItem(DISMISSED_KEY)).toBe(TODAY);
    expect(window.localStorage).toHaveLength(1);
  });

  it("opens Summary through the shell's own navigation", async () => {
    vi.setSystemTime(at(18));
    route({ [ME]: ok(USER), [SUMMARY]: ok(DAY_SUMMARY) });
    await renderShell();

    fireEvent.click(await openSummary());

    expect(main()).toHaveAccessibleName("Summary");
    expect(
      await screen.findByRole("heading", { name: "Summary", level: 2 }),
    ).toBeInTheDocument();
    expect(nav("Summary")).toHaveAttribute("aria-current", "page");
    // Focus follows the view, as it does for a nav click.
    expect(main()).toHaveFocus();
    expect(queryOpenSummary()).not.toBeInTheDocument();
    // And it counts as the day's pick, like any other.
    expect(window.sessionStorage).toHaveLength(1);
  });

  it("shows nothing and says nothing when the settings read fails", async () => {
    const recheck = holdRecheck();
    vi.setSystemTime(at(20));
    route({ [ME]: ok(USER), [SETTINGS]: offline });
    await renderShell();
    await settle();
    recheck.fire();

    expect(queryOpenSummary()).not.toBeInTheDocument();
    expect(reminder()).toBeEmptyDOMElement();
    expect(shellStatus()).toBeEmptyDOMElement();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows nothing for a stored zone this browser cannot resolve", async () => {
    vi.setSystemTime(at(20));
    route({
      [ME]: ok(USER),
      [SETTINGS]: ok({
        timezone: "Mars/Olympus_Mons",
        timezoneSource: "EXPLICIT",
      }),
    });
    await renderShell();
    await settle();

    expect(queryOpenSummary()).not.toBeInTheDocument();
    expect(reminder()).toBeEmptyDOMElement();
  });

  it("still shows, and still dismisses for the mount, when localStorage throws", async () => {
    const blocked = () => {
      throw new DOMException("The operation is insecure.", "SecurityError");
    };
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(blocked);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(blocked);
    vi.setSystemTime(at(18));
    route({ [ME]: ok(USER) });
    await renderShell();

    expect(await openSummary()).toBeInTheDocument();

    fireEvent.click(notNow());

    expect(queryOpenSummary()).not.toBeInTheDocument();
    expect(main()).toHaveFocus();
    // And it stays hidden through a view change on the same mount.
    fireEvent.click(nav("Plan"));
    expect(main()).toHaveAccessibleName("Plan");
    expect(queryOpenSummary()).not.toBeInTheDocument();
  });

  it("works when the localStorage getter itself throws", async () => {
    vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
      throw new DOMException("The operation is insecure.", "SecurityError");
    });
    vi.setSystemTime(at(18));
    route({ [ME]: ok(USER) });
    await renderShell();

    expect(await openSummary()).toBeInTheDocument();
    fireEvent.click(notNow());
    expect(queryOpenSummary()).not.toBeInTheDocument();
  });

  it("leaves the shell's own status region the one the sign-out failure uses", async () => {
    vi.setSystemTime(at(18));
    route({ [ME]: ok(USER), [LOGOUT]: json(500, { error: "boom" }) });
    await renderShell();
    expect(await openSummary()).toBeInTheDocument();

    // Two regions outside `main` now; the lookup still finds the unnamed one.
    expect(shellStatus()).toBeEmptyDOMElement();
    expect(shellStatus()).not.toBe(reminder());

    fireEvent.click(signOutButton());

    await waitFor(() => {
      expect(shellStatus()).toHaveTextContent(SIGN_OUT_FAILED);
    });
    expect(reminder()).toHaveTextContent(PROMPT);
    expect(reminder()).not.toHaveTextContent(SIGN_OUT_FAILED);
  });

  it("sits above a running session without taking its controls", async () => {
    vi.setSystemTime(at(18));
    route({ [ME]: ok(USER), [ACTIVE_SESSION]: ok(startedSession()) });
    await renderShell();
    fireEvent.click(screen.getByRole("button", { name: /^focus/i }));

    const running = await screen.findByRole("region", {
      name: "Running session",
    });
    expect(await openSummary()).toBeInTheDocument();

    // Outside the timer card, and before `main` in the document.
    expect(running).not.toContainElement(reminder());
    expect(main()).not.toContainElement(reminder());
    // The session's own controls are all still there to press.
    expect(
      within(running).getByRole("button", { name: "End session" }),
    ).toBeEnabled();
    // Arriving on Focus put focus on `main`; the prompt did not take it.
    expect(main()).toHaveFocus();

    fireEvent.click(notNow());

    expect(
      within(running).getByRole("button", { name: "End session" }),
    ).toBeEnabled();
    expect(main()).toHaveAccessibleName("Focus");
  });

  it("may show while the opening view is undecided, and does not decide it", async () => {
    vi.setSystemTime(at(18));
    const dumped = deferred();
    route({ [ME]: ok(USER), [DUMP_TODAY]: () => dumped.promise });
    render(<App />);
    expect(
      await screen.findByText("Chef · chef@example.com"),
    ).toBeInTheDocument();

    expect(await openSummary()).toBeInTheDocument();
    expect(main()).toHaveAccessibleName("Loading");

    await act(async () => {
      dumped.resolve(jsonResponse(200, { dumpedToday: false }));
      await dumped.promise;
    });

    // No dump saved today, so Capture — exactly as without the prompt.
    expect(
      await screen.findByRole("textbox", { name: "Brain dump" }),
    ).toBeInTheDocument();
    expect(main()).toHaveAccessibleName("Capture");
    expect(queryOpenSummary()).toBeInTheDocument();
    expect(window.sessionStorage).toHaveLength(0);
  });
});
