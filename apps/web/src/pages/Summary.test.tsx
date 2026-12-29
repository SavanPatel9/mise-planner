import type { DaySummaryDto, DaySummaryTaskDto } from "@mise/shared";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Summary } from "./Summary";

const SUMMARY = "/api/summary";
/** Keyed by method as well as path, like the plan harness. */
const READ = `GET ${SUMMARY}`;
/** Where the screen reads the stored zone its "today" is measured in. */
const SETTINGS = "GET /api/settings";

/**
 * The day the clock is pinned to for every test below, so "today" is a fact
 * the assertions can name: the picker's upper bound, the day the mount read
 * asks for, and the day the forward arrow refuses to pass.
 */
const TODAY = "2026-12-10";
const YESTERDAY = "2026-12-09";
/** Mid-morning local, so the pinned day is the same day key in every zone. */
const NOW = new Date(2026, 11, 10, 9, 0);

/** Note the ASCII apostrophes: these are the strings the screen renders. */
const LOAD_FAILED =
  "Couldn't load that day's summary. Try another day, or reload the page.";
const NOTHING_HERE = "No plan and no sessions on this day.";
const DEFERRED_NOTE =
  "Deferred counts tasks still open with at least one deferral, as of now — not only the ones deferred on this day.";
const LOADING = "Loading your summary…";
const FUTURE_DATE_NOTICE = "Future dates aren't available — showing today.";
/** The table's own caption, which doubles as the scroll region's accessible name. */
const TABLE_CAPTION = "Planned against actual time, task by task.";

/** What the live region says once a day's read lands, naming the raw day key. */
const loaded = (date: string) => `Summary for ${date} loaded.`;
/** The carried-over-work line an otherwise empty day still reports. */
const deferredWaiting = (count: number, plural = count !== 1) =>
  `${String(count)} ${plural ? "tasks" : "task"} deferred and waiting.`;
/** Matches the deferred line whatever number and plural it carries. */
const ANY_DEFERRED_LINE = /deferred and waiting\./;
/** Past `max`: a day only a typed or pasted value can reach. */
const FUTURE = "2027-01-05";

const fetchMock = vi.fn<typeof fetch>();

/**
 * A handler per `METHOD /api/...`, as in `Plan.test.tsx` — but handed the
 * parsed URL, because every request this screen makes names a day in its query
 * string and which day it asked for is the point of half these tests.
 */
type Handler = (url: URL) => Promise<Response>;
type Routes = Record<string, Handler>;

function route(routes: Routes): void {
  // Unless a test says otherwise, the stored zone is the browser's own, so
  // the two agree on the day and `TODAY` is today for both.
  const all: Routes = {
    [SETTINGS]: storedZone(Intl.DateTimeFormat().resolvedOptions().timeZone),
    ...routes,
  };

  fetchMock.mockImplementation((input, init) => {
    const url = new URL(String(input), window.location.origin);
    const key = `${init?.method ?? "GET"} ${url.pathname}`;
    const handler = all[key];
    if (handler === undefined) {
      return Promise.reject(new Error(`unrouted fetch: ${key}`));
    }

    return handler(url);
  });
}

function json(status: number, body: unknown): Handler {
  return () =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      }),
    );
}

const ok = (body: unknown) => json(200, body);

/** `GET /api/settings` answering with `timezone` as the stored zone. */
function storedZone(timezone: string): Handler {
  return json(200, { timezone, timezoneSource: "EXPLICIT" });
}

/** A request that never reaches the server: what `fetch` itself rejects with. */
const offline: Handler = () => Promise.reject(new TypeError("Failed to fetch"));

/** A different answer per `?date=`; an unlisted day is a test bug, not a 404. */
function byDate(answers: Record<string, Handler>): Handler {
  return (url) => {
    const date = url.searchParams.get("date") ?? "";
    const handler = answers[date];
    if (handler === undefined) {
      return Promise.reject(new Error(`unrouted summary date: ${date}`));
    }

    return handler(url);
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** Lets a test hold a day's read in flight and assert what is on screen. */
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

/** One task's row as the API returns it; override what the test is about. */
function task(overrides: Partial<DaySummaryTaskDto> = {}): DaySummaryTaskDto {
  return {
    taskId: "t1",
    title: "Write spec",
    plannedMin: 60,
    actualMin: 45,
    outcome: "PARTIAL",
    note: null,
    ...overrides,
  };
}

/** A day's summary: one task, planned and partly worked. */
function summary(overrides: Partial<DaySummaryDto> = {}): DaySummaryDto {
  return {
    date: TODAY,
    tasks: [task()],
    totals: { planned: 60, actual: 45, unplanned: 0 },
    counts: { completed: 0, deferred: 0 },
    narrative: null,
    narrativeUpdatedAt: null,
    ...overrides,
  };
}

/** The empty-but-valid summary a day with no plan and no sessions answers with. */
const emptyDay = (date = TODAY): DaySummaryDto => ({
  date,
  tasks: [],
  totals: { planned: 0, actual: 0, unplanned: 0 },
  counts: { completed: 0, deferred: 0 },
  narrative: null,
  narrativeUpdatedAt: null,
});

/** The `?date=` of every summary request this test issued, in order. */
const requestedDates = (): string[] =>
  fetchMock.mock.calls
    .map(([input]) => new URL(String(input), window.location.origin))
    .filter((url) => url.pathname === SUMMARY)
    .map((url) => url.searchParams.get("date") ?? "");

/** Every summary request's URL exactly as it went out. */
const requestedUrls = (): string[] =>
  fetchMock.mock.calls
    .map(([input]) => String(input))
    .filter((url) => url.startsWith(SUMMARY));

/**
 * The row a task is drawn in, scoped by the title that names it. Matched on
 * the start of the row header's name rather than the whole of it: a task with
 * a note carries its "Left off" line inside that same header.
 */
function row(title: string): ReturnType<typeof within> {
  const header = screen.getByRole("rowheader", {
    name: new RegExp(`^${title}`),
  });
  const line = header.closest("tr");
  if (line === null) {
    throw new Error(`no row around "${title}"`);
  }

  return within(line);
}

/** The tasks in DOM order, which is the order a screen reader reads them in. */
const rowOrder = () =>
  screen
    .getAllByRole("rowheader")
    .map((header) => header.textContent?.split("Left off")[0] ?? "");

/**
 * One figure from the totals strip, read through its own term — `dt`-scoped
 * because "Planned" and "Actual" also name columns in the table above.
 */
function total(label: string): string {
  const term = screen.getByText(label, { selector: "dt" });
  const value = term.nextElementSibling;
  if (value === null) {
    throw new Error(`no value beside "${label}"`);
  }

  return value.textContent ?? "";
}

/**
 * The screen's one live region. `getByRole` rather than `getAllByRole()[0]` on
 * purpose: a second region would be a second thing announcing, and this throws
 * instead of quietly reading the first one.
 */
const liveRegion = () => screen.getByRole("status");
const liveRegionCount = () => screen.queryAllByRole("status").length;

const dayInput = () => screen.getByLabelText<HTMLInputElement>("Day");
const previousDay = () => screen.getByRole("button", { name: "Previous day" });
const nextDay = () => screen.getByRole("button", { name: "Next day" });

/**
 * Resolves once the screen knows which day is today — the stored zone has
 * answered — which is when the picker comes alive and the first read goes out.
 */
const dayReady = () =>
  waitFor(() => {
    expect(dayInput()).toBeEnabled();
  });

/** Resolves once a day with something on it is drawn. */
const waitForTable = () => screen.findByRole("table");

beforeEach(() => {
  // Only `Date` is faked, so the real timers `waitFor` polls on stay in place.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.stubGlobal("fetch", fetchMock);
  // The "reviewed" day the screen leaves for the shell's evening prompt.
  window.localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  fetchMock.mockReset();
});

describe("Summary load", () => {
  it("asks for today and says it is busy until the read lands", async () => {
    const read = deferred();
    route({ [READ]: () => read.promise });

    render(<Summary />);

    expect(
      within(screen.getByRole("status")).getByText(LOADING),
    ).toBeInTheDocument();
    // Nothing is decided yet: no day drawn, no failure claimed, and no empty
    // day asserted about a day nobody has heard back about.
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText(NOTHING_HERE)).not.toBeInTheDocument();
    // The screen opens on today, named rather than left to the route's default.
    await dayReady();
    // Waited for, not read at once: the day's input is enabled by the render
    // that learns the day, and the read goes out in the effect after it — under
    // load `dayReady` can return between the two.
    await waitFor(() => {
      expect(requestedUrls()).toEqual([`${SUMMARY}?date=${TODAY}`]);
    });
    expect(
      within(screen.getByRole("status")).getByText(LOADING),
    ).toBeInTheDocument();

    await act(async () => {
      read.resolve(jsonResponse(200, summary()));
      await read.promise;
    });

    expect(screen.queryByText(LOADING)).not.toBeInTheDocument();
    expect(await waitForTable()).toBeInTheDocument();
  });

  it("reads the day on screen once", async () => {
    route({ [READ]: ok(summary()) });

    render(<Summary />);
    await waitForTable();

    // A read per render would be a Claude-free but still pointless loop, and
    // the effect's dependency list is all that stands between here and one.
    await waitFor(() => {
      expect(requestedDates()).toEqual([TODAY]);
    });
    expect(requestedDates()).toEqual([TODAY]);
  });

  it("explains a summary the server refused, and leaves the picker usable", async () => {
    route({ [READ]: json(500, { error: "Internal Server Error" }) });

    render(<Summary />);

    expect(await screen.findByRole("alert")).toHaveTextContent(LOAD_FAILED);
    // No half-day behind the failure: no table, and no empty-day claim either.
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(screen.queryByText(NOTHING_HERE)).not.toBeInTheDocument();
    expect(screen.queryByText(LOADING)).not.toBeInTheDocument();
    // The way out of a failed day is another day, so the picker has to work.
    expect(dayInput()).toBeEnabled();
    expect(dayInput()).toHaveValue(TODAY);
    expect(previousDay()).toBeEnabled();
  });

  it("explains a summary read that never reached the server", async () => {
    route({ [READ]: offline });

    render(<Summary />);

    expect(await screen.findByRole("alert")).toHaveTextContent(LOAD_FAILED);
  });

  it("recovers when the user steps off the day that failed", async () => {
    route({
      [READ]: byDate({
        [TODAY]: json(500, { error: "Internal Server Error" }),
        [YESTERDAY]: ok(
          summary({
            date: YESTERDAY,
            tasks: [task({ title: "Prep service" })],
          }),
        ),
      }),
    });

    render(<Summary />);
    expect(await screen.findByRole("alert")).toHaveTextContent(LOAD_FAILED);

    fireEvent.click(previousDay());

    expect(await screen.findByText("Prep service")).toBeInTheDocument();
    // The failure belonged to the day that failed, not to the screen.
    await waitFor(() => {
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });
    expect(requestedDates()).toEqual([TODAY, YESTERDAY]);
  });
});

describe("Summary table", () => {
  const DAY = summary({
    tasks: [
      task({
        taskId: "t1",
        title: "Write spec",
        plannedMin: 60,
        actualMin: 85,
        outcome: "PARTIAL",
        note: "Stopped halfway through the data model",
      }),
      task({
        taskId: "t2",
        title: "Call the bank",
        plannedMin: 30,
        actualMin: 25,
        outcome: "DONE",
        note: null,
      }),
      task({
        taskId: "t3",
        title: "Order stock",
        plannedMin: 45,
        actualMin: 0,
        outcome: "NOT_STARTED",
        note: null,
      }),
    ],
    totals: { planned: 135, actual: 110, unplanned: 0 },
    counts: { completed: 1, deferred: 2 },
  });

  it("draws a row per task, with its durations, outcome, and note", async () => {
    route({ [READ]: ok(DAY) });

    render(<Summary />);
    await waitForTable();

    // Durations as a person would say them, not as raw minutes.
    expect(row("Write spec").getByText("1h")).toBeInTheDocument();
    expect(row("Write spec").getByText("1h 25m")).toBeInTheDocument();
    expect(row("Write spec").getByText("Partial")).toBeInTheDocument();
    // Where the session was left: the one thing on this screen that is the
    // user's own words.
    expect(
      row("Write spec").getByText(/Stopped halfway through the data model/),
    ).toBeInTheDocument();

    expect(row("Call the bank").getByText("30m")).toBeInTheDocument();
    expect(row("Call the bank").getByText("25m")).toBeInTheDocument();
    expect(row("Call the bank").getByText("Done")).toBeInTheDocument();
  });

  it("leaves the left-off line out of a task with no note", async () => {
    route({ [READ]: ok(DAY) });

    render(<Summary />);
    await waitForTable();

    expect(
      row("Call the bank").queryByText(/Left off/),
    ).not.toBeInTheDocument();
    // …and there is exactly the one note the day carried, not one per row.
    expect(screen.getAllByText(/^Left off:/)).toHaveLength(1);
  });

  it("keeps the rows in the order the API sent them", async () => {
    route({ [READ]: ok(DAY) });

    render(<Summary />);
    await waitForTable();

    expect(rowOrder()).toEqual(["Write spec", "Call the bank", "Order stock"]);
  });

  it("names every outcome in words, including the one never recorded", async () => {
    route({
      [READ]: ok(
        summary({
          tasks: [
            task({ taskId: "t1", title: "Finished it", outcome: "DONE" }),
            task({ taskId: "t2", title: "Got partway", outcome: "PARTIAL" }),
            task({
              taskId: "t3",
              title: "Never opened it",
              outcome: "NOT_STARTED",
            }),
            task({ taskId: "t4", title: "Never came up", outcome: null }),
          ],
        }),
      ),
    });

    render(<Summary />);
    await waitForTable();

    // A colour would say none of this to a screen reader, and "never came up"
    // is not the same statement as the user answering "not started".
    expect(row("Finished it").getByText("Done")).toBeInTheDocument();
    expect(row("Got partway").getByText("Partial")).toBeInTheDocument();
    expect(row("Never opened it").getByText("Not started")).toBeInTheDocument();
    expect(row("Never came up").getByText("—")).toBeInTheDocument();
    expect(
      row("Never came up").queryByText("Not started"),
    ).not.toBeInTheDocument();
  });

  it("wraps the table in a focusable region named by its own caption", async () => {
    route({ [READ]: ok(DAY) });

    render(<Summary />);
    await waitForTable();

    // `getByRole` with `name` only finds it if `aria-labelledby` actually
    // resolves to the caption's text — a dangling id would leave this
    // unnamed and the query would throw.
    const scroller = screen.getByRole("region", { name: TABLE_CAPTION });
    expect(scroller).toHaveAttribute("tabindex", "0");
    expect(within(scroller).getByRole("table")).toBeInTheDocument();
  });

  it("shows a planned task nothing was spent on beside unplanned work", async () => {
    route({
      [READ]: ok(
        summary({
          tasks: [
            task({
              taskId: "t1",
              title: "Order stock",
              plannedMin: 45,
              actualMin: 0,
              outcome: null,
            }),
            task({
              taskId: "t2",
              title: "Fix the walk-in",
              plannedMin: 0,
              actualMin: 35,
              outcome: "DONE",
            }),
          ],
          totals: { planned: 45, actual: 35, unplanned: 35 },
          counts: { completed: 1, deferred: 0 },
        }),
      ),
    });

    render(<Summary />);
    await waitForTable();

    // Planned, untouched: the plan is still reported, and the zero is said.
    const planned = row("Order stock");
    expect(planned.getByText("45m")).toBeInTheDocument();
    expect(planned.getByText("0m")).toBeInTheDocument();
    expect(planned.getByText("—")).toBeInTheDocument();
    // Worked, never planned: a row with no plan behind it is still a row.
    const unplanned = row("Fix the walk-in");
    expect(unplanned.getByText("0m")).toBeInTheDocument();
    expect(unplanned.getByText("35m")).toBeInTheDocument();
    expect(unplanned.getByText("Done")).toBeInTheDocument();
  });
});

describe("Summary totals", () => {
  const DAY = summary({
    tasks: [task({ plannedMin: 120, actualMin: 85 })],
    totals: { planned: 195, actual: 145, unplanned: 60 },
    counts: { completed: 3, deferred: 2 },
  });

  it("reads back the day's own totals and counts", async () => {
    route({ [READ]: ok(DAY) });

    render(<Summary />);
    await waitForTable();

    expect(total("Planned")).toBe("3h 15m");
    expect(total("Actual")).toBe("2h 25m");
    expect(total("Unplanned")).toBe("1h");
    // Counts of tasks, so they are plain numbers rather than durations.
    expect(total("Completed tasks")).toBe("3");
    expect(total("Deferred tasks")).toBe("2");
  });

  it("says zero counts as zero rather than hiding them", async () => {
    route({
      [READ]: ok(summary({ totals: { planned: 60, actual: 0, unplanned: 0 } })),
    });

    render(<Summary />);
    await waitForTable();

    // A day that was planned and then never worked is a fact about the day.
    expect(total("Actual")).toBe("0m");
    expect(total("Completed tasks")).toBe("0");
  });

  it("warns that the deferred count is live, not frozen to the day", async () => {
    route({ [READ]: ok(DAY) });

    render(<Summary />);
    await waitForTable();

    // The service counts still-open deferrals as of now, so re-reading an old
    // day can show a number that has moved since. Said, not left to surprise.
    expect(screen.getByText(DEFERRED_NOTE)).toBeInTheDocument();
  });
});

describe("Summary empty day", () => {
  it("says a day with no plan and no sessions is empty, and shows no figures", async () => {
    route({ [READ]: ok(emptyDay()) });

    render(<Summary />);

    expect(await screen.findByText(NOTHING_HERE)).toBeInTheDocument();
    // No table of nothing, and no strip of zeroes: a row of "0m" against
    // "0 tasks" reads as a day that went badly rather than one with no record.
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: "The day in totals" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("0m")).not.toBeInTheDocument();
    expect(screen.queryByText(DEFERRED_NOTE)).not.toBeInTheDocument();
    // Nothing waiting behind the day either: the carried-over line is only
    // drawn when there is a count to draw, never as "0 tasks deferred".
    expect(screen.queryByText(ANY_DEFERRED_LINE)).not.toBeInTheDocument();
    // The picker is still the way off an empty day.
    expect(dayInput()).toBeEnabled();
  });

  it("names the work waiting behind an empty day", async () => {
    route({
      [READ]: ok({ ...emptyDay(), counts: { completed: 0, deferred: 3 } }),
    });

    render(<Summary />);

    expect(await screen.findByText(NOTHING_HERE)).toBeInTheDocument();
    // Counted as of now, not on this day: a day with nothing planned and
    // nothing worked can still have work queued up behind it.
    expect(screen.getByText(deferredWaiting(3))).toBeInTheDocument();
    // Still an empty day, though: the line is not a reason to draw the table
    // or the strip of zeroes the empty state exists to suppress.
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: "The day in totals" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Deferred tasks")).not.toBeInTheDocument();
    expect(screen.queryByText("0m")).not.toBeInTheDocument();
  });

  it("says one deferred task in the singular", async () => {
    route({
      [READ]: ok({ ...emptyDay(), counts: { completed: 0, deferred: 1 } }),
    });

    render(<Summary />);

    expect(await screen.findByText(NOTHING_HERE)).toBeInTheDocument();
    expect(
      screen.getByText("1 task deferred and waiting."),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("1 tasks deferred and waiting."),
    ).not.toBeInTheDocument();
  });

  it("leaves the waiting line off an empty day with nothing deferred", async () => {
    route({
      [READ]: ok({ ...emptyDay(), counts: { completed: 2, deferred: 0 } }),
    });

    render(<Summary />);

    expect(await screen.findByText(NOTHING_HERE)).toBeInTheDocument();
    // Zero is the common case; a line saying so would be noise on every day
    // that simply has nothing behind it.
    expect(screen.queryByText(ANY_DEFERRED_LINE)).not.toBeInTheDocument();
    expect(screen.queryByText(deferredWaiting(0))).not.toBeInTheDocument();
  });

  it("does not call a day empty when it was worked entirely off-plan", async () => {
    route({
      [READ]: ok(
        summary({
          tasks: [
            task({
              title: "Fix the walk-in",
              plannedMin: 0,
              actualMin: 35,
              outcome: "DONE",
            }),
          ],
          totals: { planned: 0, actual: 35, unplanned: 35 },
          counts: { completed: 1, deferred: 0 },
        }),
      ),
    });

    render(<Summary />);
    await waitForTable();

    expect(screen.queryByText(NOTHING_HERE)).not.toBeInTheDocument();
    expect(total("Planned")).toBe("0m");
    expect(total("Unplanned")).toBe("35m");
  });
});

describe("Summary live region", () => {
  const DAYS = {
    [TODAY]: ok(summary({ tasks: [task({ title: "Write spec" })] })),
    [YESTERDAY]: ok(
      summary({
        date: YESTERDAY,
        tasks: [task({ taskId: "t2", title: "Prep service" })],
      }),
    ),
  };

  it("keeps one region in the DOM across the load and what follows it", async () => {
    const read = deferred();
    route({ [READ]: () => read.promise });

    render(<Summary />);

    // A region mounted alongside its own text is a region a screen reader
    // never hears: it has to be there first, and change afterwards.
    expect(liveRegionCount()).toBe(1);
    expect(liveRegion()).toHaveTextContent(LOADING);

    await act(async () => {
      read.resolve(jsonResponse(200, summary()));
      await read.promise;
    });

    await waitForTable();
    // The same single region, now saying the day landed rather than a second
    // one appearing beside the first.
    expect(liveRegionCount()).toBe(1);
    expect(liveRegion()).toHaveTextContent(loaded(TODAY));
    expect(liveRegion()).not.toHaveTextContent(LOADING);
  });

  it("announces the day it loaded, by the key the picker holds", async () => {
    route({ [READ]: byDate(DAYS) });

    render(<Summary />);
    await screen.findByText("Write spec");

    fireEvent.click(previousDay());
    await screen.findByText("Prep service");

    // The raw day key, not a prettified date: the announcement has to name the
    // day the picker is on, and arriving late it is all the user has to go on.
    expect(liveRegion()).toHaveTextContent(loaded(YESTERDAY));
    expect(liveRegionCount()).toBe(1);
  });

  it("announces an empty day as loaded too", async () => {
    route({ [READ]: ok(emptyDay()) });

    render(<Summary />);
    await screen.findByText(NOTHING_HERE);

    // Nothing to show is still a finished read: silence here reads as a screen
    // that never answered.
    expect(liveRegionCount()).toBe(1);
    expect(liveRegion()).toHaveTextContent(loaded(TODAY));
  });

  it("leaves a failed read to the alert, and says nothing in the region", async () => {
    route({ [READ]: json(500, { error: "Internal Server Error" }) });

    render(<Summary />);
    expect(await screen.findByRole("alert")).toHaveTextContent(LOAD_FAILED);

    // The region stays in the DOM — the next day's read has to have somewhere
    // to be announced — but a failure said twice is a failure read twice.
    expect(liveRegionCount()).toBe(1);
    expect(liveRegion().textContent).toBe("");
    expect(liveRegion()).not.toHaveTextContent(LOAD_FAILED);
    expect(liveRegion()).not.toHaveTextContent(LOADING);
  });
});

describe("Summary date picker", () => {
  const DAYS = {
    [TODAY]: ok(summary({ tasks: [task({ title: "Write spec" })] })),
    [YESTERDAY]: ok(
      summary({
        date: YESTERDAY,
        tasks: [task({ taskId: "t2", title: "Prep service" })],
      }),
    ),
    "2026-12-01": ok(
      summary({
        date: "2026-12-01",
        tasks: [task({ taskId: "t3", title: "Stocktake" })],
      }),
    ),
  };

  it("refetches the day typed into the picker", async () => {
    route({ [READ]: byDate(DAYS) });

    render(<Summary />);
    expect(await screen.findByText("Write spec")).toBeInTheDocument();

    fireEvent.change(dayInput(), { target: { value: "2026-12-01" } });

    expect(await screen.findByText("Stocktake")).toBeInTheDocument();
    // The day asked for is the day picked, in the query string the route reads.
    expect(requestedUrls()).toEqual([
      `${SUMMARY}?date=${TODAY}`,
      `${SUMMARY}?date=2026-12-01`,
    ]);
    // "Loads that day", not "adds it": the day before must be gone.
    expect(screen.queryByText("Write spec")).not.toBeInTheDocument();
    expect(dayInput()).toHaveValue("2026-12-01");
  });

  it("reads once for a typed date, not once per keystroke", async () => {
    route({ [READ]: byDate(DAYS) });

    render(<Summary />);
    await screen.findByText("Write spec");

    // What a date input reports as "2026" is typed into its year segment over
    // a picker already on 1 December: each digit arrives as a finished value.
    fireEvent.change(dayInput(), { target: { value: "2026-12-01" } });
    expect(await screen.findByText("Stocktake")).toBeInTheDocument();
    fetchMock.mockClear();

    for (const partial of ["0002-12-09", "0020-12-09", "0202-12-09"]) {
      fireEvent.change(dayInput(), { target: { value: partial } });

      // The picker shows what was typed; the day on screen has not moved.
      expect(dayInput()).toHaveValue(partial);
      expect(screen.getByText("Stocktake")).toBeInTheDocument();
      expect(liveRegion()).toHaveTextContent(loaded("2026-12-01"));
    }
    expect(requestedDates()).toEqual([]);

    fireEvent.change(dayInput(), { target: { value: YESTERDAY } });

    expect(await screen.findByText("Prep service")).toBeInTheDocument();
    expect(requestedDates()).toEqual([YESTERDAY]);
    expect(dayInput()).toHaveValue(YESTERDAY);
  });

  it("asks for nothing when the date typed is not one the calendar has", async () => {
    route({ [READ]: byDate(DAYS) });

    render(<Summary />);
    await screen.findByText("Write spec");

    // jsdom, like a browser, sanitizes an impossible date to the empty string
    // before the change handler sees it; either way it must not be read.
    fireEvent.change(dayInput(), { target: { value: "2026-02-30" } });

    expect(requestedDates()).toEqual([TODAY]);
    expect(dayInput()).toHaveValue(TODAY);
    expect(screen.getByText("Write spec")).toBeInTheDocument();
  });

  it("puts the day on screen back in a picker left half-typed", async () => {
    route({ [READ]: byDate(DAYS) });

    render(<Summary />);
    await screen.findByText("Write spec");

    fireEvent.change(dayInput(), { target: { value: "0002-12-10" } });
    expect(dayInput()).toHaveValue("0002-12-10");

    fireEvent.blur(dayInput());

    expect(dayInput()).toHaveValue(TODAY);
    expect(requestedDates()).toEqual([TODAY]);
  });

  it("steps from the day on screen when an arrow follows a half-typed date", async () => {
    route({ [READ]: byDate(DAYS) });

    render(<Summary />);
    await screen.findByText("Write spec");

    fireEvent.change(dayInput(), { target: { value: "0002-12-10" } });
    fireEvent.click(previousDay());

    expect(await screen.findByText("Prep service")).toBeInTheDocument();
    expect(dayInput()).toHaveValue(YESTERDAY);
    expect(requestedDates()).toEqual([TODAY, YESTERDAY]);
  });

  it("clamps a future year once it is fully typed, not on the way there", async () => {
    route({ [READ]: byDate(DAYS) });

    render(<Summary />);
    await screen.findByText("Write spec");

    for (const partial of ["0002-12-10", "0020-12-10", "0202-12-10"]) {
      fireEvent.change(dayInput(), { target: { value: partial } });
    }
    expect(liveRegion()).not.toHaveTextContent(FUTURE_DATE_NOTICE);

    fireEvent.change(dayInput(), { target: { value: "2027-12-10" } });

    expect(dayInput()).toHaveValue(TODAY);
    expect(liveRegion()).toHaveTextContent(FUTURE_DATE_NOTICE);
    expect(requestedDates()).toEqual([TODAY]);
  });

  it("steps a day back and forward again with the arrows", async () => {
    route({ [READ]: byDate(DAYS) });

    render(<Summary />);
    await screen.findByText("Write spec");

    fireEvent.click(previousDay());

    expect(await screen.findByText("Prep service")).toBeInTheDocument();
    expect(dayInput()).toHaveValue(YESTERDAY);

    fireEvent.click(nextDay());

    expect(await screen.findByText("Write spec")).toBeInTheDocument();
    expect(dayInput()).toHaveValue(TODAY);
    expect(requestedDates()).toEqual([TODAY, YESTERDAY, TODAY]);
  });

  it("offers no day after today", async () => {
    route({ [READ]: byDate(DAYS) });

    render(<Summary />);
    await screen.findByText("Write spec");

    // Tomorrow has nothing to review, said twice: the picker's own bound, and
    // the arrow that would walk past it.
    expect(dayInput()).toHaveAttribute("max", TODAY);
    expect(nextDay()).toBeDisabled();
    expect(previousDay()).toBeEnabled();

    fireEvent.click(previousDay());
    await screen.findByText("Prep service");

    expect(nextDay()).toBeEnabled();
    // Only today's bound moves with the clock; the lower end is unbounded.
    expect(dayInput()).toHaveAttribute("max", TODAY);
    expect(dayInput()).not.toHaveAttribute("min");
  });

  it("snaps a day typed past today back to today", async () => {
    route({ [READ]: byDate(DAYS) });

    render(<Summary />);
    await screen.findByText("Write spec");

    fireEvent.click(previousDay());
    await screen.findByText("Prep service");

    // `max` binds the calendar cells and the stepper, not a typed or pasted
    // value: tomorrow arrives through the keyboard or nowhere.
    fireEvent.change(dayInput(), { target: { value: FUTURE } });

    expect(await screen.findByText("Write spec")).toBeInTheDocument();
    expect(dayInput()).toHaveValue(TODAY);
    // The future day is never asked for — `byDate` has no answer for it, so a
    // request that went out would surface as a failed read as well as here.
    expect(requestedDates()).toEqual([TODAY, YESTERDAY, TODAY]);
    expect(requestedDates()).not.toContain(FUTURE);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    // Landing back on today is landing on the last day there is.
    expect(nextDay()).toBeDisabled();
  });

  it("asks for nothing when the day typed past today is the day on screen", async () => {
    route({ [READ]: byDate(DAYS) });

    render(<Summary />);
    await screen.findByText("Write spec");

    fireEvent.change(dayInput(), { target: { value: FUTURE } });

    // Clamped to the day already on screen: the picker holds today, and there
    // is nothing new to read.
    expect(dayInput()).toHaveValue(TODAY);
    expect(requestedDates()).toEqual([TODAY]);
    expect(nextDay()).toBeDisabled();
    // `goToDay` early-returns when handed the day already on screen, so this
    // no-op clamp must not reset the settled read to "loading": the table
    // that was already showing stays up, rather than a spinner the fetch
    // effect (keyed on a `date` that never changes) would never clear.
    expect(screen.getByText("Write spec")).toBeInTheDocument();
    expect(screen.getByRole("table")).toBeInTheDocument();
    expect(screen.queryByText(LOADING)).not.toBeInTheDocument();
  });

  it("announces the refusal when a future date is clamped back onto today, then clears it on a real day change", async () => {
    route({ [READ]: byDate(DAYS) });

    render(<Summary />);
    await screen.findByText("Write spec");

    fireEvent.change(dayInput(), { target: { value: FUTURE } });

    expect(dayInput()).toHaveValue(TODAY);
    // Still exactly one status node, now carrying the refusal rather than
    // the load notice `goToDay`'s own no-op has nothing else to say.
    expect(liveRegionCount()).toBe(1);
    expect(liveRegion()).toHaveTextContent(FUTURE_DATE_NOTICE);

    fireEvent.click(previousDay());
    await screen.findByText("Prep service");

    // A day that actually moves drops the stale refusal and announces the
    // day that landed, the same as any other navigation.
    expect(liveRegionCount()).toBe(1);
    expect(liveRegion()).toHaveTextContent(loaded(YESTERDAY));
    expect(liveRegion()).not.toHaveTextContent(FUTURE_DATE_NOTICE);
  });

  it("re-announces a second refusal typed while the first one is still on screen", async () => {
    route({ [READ]: byDate(DAYS) });

    render(<Summary />);
    await screen.findByText("Write spec");

    fireEvent.change(dayInput(), { target: { value: "2026-12-20" } });

    expect(liveRegionCount()).toBe(1);
    expect(liveRegion()).toHaveTextContent(FUTURE_DATE_NOTICE);
    // The node the first refusal rendered, keyed on its own nonce — a second
    // refusal has to put a new one in rather than rewrite this one's text,
    // which is the one way `role="status"` has of announcing it at all.
    const firstRefusal = liveRegion().firstChild;

    fireEvent.change(dayInput(), { target: { value: "2026-12-25" } });

    expect(dayInput()).toHaveValue(TODAY);
    expect(liveRegionCount()).toBe(1);
    expect(liveRegion()).toHaveTextContent(FUTURE_DATE_NOTICE);
    expect(liveRegion().firstChild).not.toBeNull();
    expect(liveRegion().firstChild).not.toBe(firstRefusal);
  });

  it("drops the refusal once the day's own read settles, and announces it loaded", async () => {
    const read = deferred();
    route({ [READ]: () => read.promise });

    render(<Summary />);
    await dayReady();
    // The mount's own read for today is still out, so the refusal is the only
    // thing the region has to say — nothing from the fetch effect has landed
    // yet to say otherwise.
    fireEvent.change(dayInput(), { target: { value: "2026-12-20" } });

    expect(liveRegionCount()).toBe(1);
    expect(liveRegion()).toHaveTextContent(FUTURE_DATE_NOTICE);

    await act(async () => {
      read.resolve(jsonResponse(200, summary()));
      await read.promise;
    });

    await waitForTable();
    // The day on screen settling is news of its own, newer than a refusal
    // typed while that same read was still in flight.
    expect(liveRegionCount()).toBe(1);
    expect(liveRegion()).toHaveTextContent(loaded(TODAY));
    expect(liveRegion()).not.toHaveTextContent(FUTURE_DATE_NOTICE);
  });

  it("empties the region instead when that same held read fails", async () => {
    const read = deferred();
    route({ [READ]: () => read.promise });

    render(<Summary />);
    await dayReady();
    fireEvent.change(dayInput(), { target: { value: "2026-12-20" } });
    expect(liveRegion()).toHaveTextContent(FUTURE_DATE_NOTICE);

    await act(async () => {
      read.reject(new Error("offline"));
      await read.promise.catch(() => {
        // Expected: the point of this attempt is the rejection itself.
      });
    });

    expect(await screen.findByRole("alert")).toHaveTextContent(LOAD_FAILED);
    // The failure is the alert's to say; the refusal it displaced is spent,
    // and nothing in the region stands in for it.
    expect(liveRegionCount()).toBe(1);
    expect(liveRegion().textContent).toBe("");
    expect(liveRegion()).not.toHaveTextContent(FUTURE_DATE_NOTICE);
  });

  it("keeps the day it was on when the picker is cleared", async () => {
    route({ [READ]: byDate(DAYS) });

    render(<Summary />);
    await screen.findByText("Write spec");

    fireEvent.change(dayInput(), { target: { value: "" } });

    // A cleared input names no day: there is nothing to ask the API for, and
    // `?date=` with an empty value is a 400.
    expect(requestedDates()).toEqual([TODAY]);
    expect(dayInput()).toHaveValue(TODAY);
    expect(screen.getByText("Write spec")).toBeInTheDocument();
  });

  it("leaves the previous day's figures off screen while the next one loads", async () => {
    const read = deferred();
    route({
      [READ]: byDate({
        [TODAY]: DAYS[TODAY],
        [YESTERDAY]: () => read.promise,
      }),
    });

    render(<Summary />);
    await screen.findByText("Write spec");

    fireEvent.click(previousDay());

    // The settled read describes a day the picker has moved off: standing it in
    // for the day now on screen would put today's hours under yesterday's date.
    expect(screen.getByText(LOADING)).toBeInTheDocument();
    expect(screen.queryByText("Write spec")).not.toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();

    await act(async () => {
      read.resolve(
        jsonResponse(
          200,
          summary({
            date: YESTERDAY,
            tasks: [task({ title: "Prep service" })],
          }),
        ),
      );
      await read.promise;
    });

    expect(await screen.findByText("Prep service")).toBeInTheDocument();
  });

  it("ignores a read that lands after the picker has moved on", async () => {
    const slow = deferred();
    route({
      [READ]: byDate({
        [TODAY]: () => slow.promise,
        "2026-12-01": DAYS["2026-12-01"],
      }),
    });

    render(<Summary />);
    await dayReady();
    fireEvent.change(dayInput(), { target: { value: "2026-12-01" } });
    expect(await screen.findByText("Stocktake")).toBeInTheDocument();

    await act(async () => {
      slow.resolve(
        jsonResponse(200, summary({ tasks: [task({ title: "Write spec" })] })),
      );
      await slow.promise;
    });

    // Today's answer arriving late must not overwrite the day the user chose.
    expect(screen.getByText("Stocktake")).toBeInTheDocument();
    expect(screen.queryByText("Write spec")).not.toBeInTheDocument();
    expect(dayInput()).toHaveValue("2026-12-01");
  });

  it("shows the day loading, not its old failure, when the picker comes back to it", async () => {
    const refetch = deferred();
    let todayReads = 0;
    route({
      [READ]: byDate({
        [TODAY]: (url) => {
          todayReads += 1;
          return todayReads === 1
            ? json(500, { error: "Internal Server Error" })(url)
            : refetch.promise;
        },
        [YESTERDAY]: DAYS[YESTERDAY],
      }),
    });

    render(<Summary />);
    expect(await screen.findByRole("alert")).toHaveTextContent(LOAD_FAILED);

    fireEvent.click(previousDay());
    await screen.findByText("Prep service");

    fireEvent.click(nextDay());

    // The failure belonged to one attempt at this day, not to the day: coming
    // back to it is a fresh read, and the old line would be a claim about a
    // request that is still in flight.
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByText(LOADING)).toBeInTheDocument();

    await act(async () => {
      refetch.resolve(
        jsonResponse(200, summary({ tasks: [task({ title: "Write spec" })] })),
      );
      await refetch.promise;
    });

    expect(await screen.findByText("Write spec")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("drops the failure of a day the picker leaves and returns to unresolved", async () => {
    const slow = deferred();
    const refetch = deferred();
    let todayReads = 0;
    route({
      [READ]: byDate({
        [TODAY]: (url) => {
          todayReads += 1;
          return todayReads === 1
            ? json(500, { error: "Internal Server Error" })(url)
            : refetch.promise;
        },
        // Held in flight, so the failed read for today is still the only one
        // that has settled when the picker steps back onto it.
        [YESTERDAY]: () => slow.promise,
      }),
    });

    render(<Summary />);
    expect(await screen.findByRole("alert")).toHaveTextContent(LOAD_FAILED);

    fireEvent.click(previousDay());
    expect(screen.getByText(LOADING)).toBeInTheDocument();

    fireEvent.click(nextDay());

    // Nothing has settled for the day now on screen except the attempt that
    // failed, and that attempt has been superseded: loading, not the alert.
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByText(LOADING)).toBeInTheDocument();
    expect(requestedDates()).toEqual([TODAY, YESTERDAY, TODAY]);

    await act(async () => {
      refetch.resolve(
        jsonResponse(200, summary({ tasks: [task({ title: "Write spec" })] })),
      );
      await refetch.promise;
    });

    expect(await waitForTable()).toBeInTheDocument();
    expect(screen.getByText("Write spec")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("hands focus to the picker when the forward arrow disables itself", async () => {
    route({ [READ]: byDate(DAYS) });

    render(<Summary />);
    await screen.findByText("Write spec");

    fireEvent.click(previousDay());
    await screen.findByText("Prep service");

    // The real sequence, which a bare `fireEvent.click` does not reproduce:
    // the button is what the user is standing on when they press it.
    nextDay().focus();
    expect(nextDay()).toHaveFocus();

    fireEvent.click(nextDay());

    // Stepping onto today disables the button that was just clicked, which
    // drops focus to `body`: the control that can still move the day takes it
    // first, so nothing is standing on the button when it goes disabled.
    await waitFor(() => {
      expect(dayInput()).toHaveFocus();
    });
    expect(nextDay()).toBeDisabled();
    expect(nextDay()).not.toHaveFocus();
    expect(document.body).not.toHaveFocus();
  });

  it("leaves focus alone when next day is clicked without first holding it", async () => {
    route({ [READ]: byDate(DAYS) });

    render(<Summary />);
    await screen.findByText("Write spec");

    fireEvent.click(previousDay());
    await screen.findByText("Prep service");

    // No `.focus()` beforehand, so `activeElement` is wherever it already was
    // rather than this button — the mouse-click case the guard exists for.
    expect(nextDay()).not.toHaveFocus();

    fireEvent.click(nextDay());

    await screen.findByText("Write spec");
    expect(nextDay()).toBeDisabled();
    // The guard's whole point: nobody was standing on the button, so nobody
    // gets yanked into the date field either.
    expect(dayInput()).not.toHaveFocus();
  });

  it("leaves focus alone on arrival, where it opens on today already", async () => {
    route({ [READ]: byDate(DAYS) });

    render(<Summary />);
    await screen.findByText("Write spec");

    // The shell moves focus to the main landmark on a view change; the screen
    // opening on today must not pull it into the picker on top of that.
    expect(dayInput()).not.toHaveFocus();
    expect(document.body).toHaveFocus();
  });
});

// F10: the server cuts its days by the user's stored zone. A browser sitting
// in another zone, on the far side of a midnight, names a different day — and
// the screen used to open on that one.
describe("Summary's today", () => {
  const HOUR_MS = 60 * 60 * 1000;
  /** The UTC date of an instant, which is a fixed-offset zone's local date. */
  const utcDay = (ms: number): string =>
    new Date(ms).toISOString().slice(0, 10);
  const dayAfter = (day: string): string =>
    utcDay(Date.parse(`${day}T00:00:00.000Z`) + 24 * HOUR_MS);

  /**
   * Two zones 26 hours apart, so at any instant they are on different
   * calendar days from each other — and whatever zone this test runs in, at
   * least one of them is on a different day from the browser's. Neither has
   * DST, so its local day is plain arithmetic on the instant.
   */
  const AHEAD = {
    zone: "Pacific/Kiritimati",
    today: utcDay(NOW.getTime() + 14 * HOUR_MS),
  };
  const BEHIND = {
    zone: "Etc/GMT+12",
    today: utcDay(NOW.getTime() - 12 * HOUR_MS),
  };
  const ZONES = [AHEAD, BEHIND];

  const anyDay: Handler = (url) =>
    Promise.resolve(
      jsonResponse(200, emptyDay(url.searchParams.get("date") ?? "")),
    );

  it("is a case the browser's own day gets wrong", () => {
    expect(ZONES.some(({ today }) => today !== TODAY)).toBe(true);
  });

  it.each(ZONES)(
    "opens on the stored zone's day ($zone), not the browser's",
    async ({ zone, today }) => {
      route({ [SETTINGS]: storedZone(zone), [READ]: anyDay });

      render(<Summary />);
      await dayReady();

      expect(dayInput()).toHaveValue(today);
      await waitFor(() => {
        expect(liveRegion()).toHaveTextContent(loaded(today));
      });
      expect(requestedDates()).toEqual([today]);
    },
  );

  it.each(ZONES)(
    "caps the picker at the stored zone's day ($zone)",
    async ({ zone, today }) => {
      route({ [SETTINGS]: storedZone(zone), [READ]: anyDay });

      render(<Summary />);
      await dayReady();

      expect(dayInput()).toHaveAttribute("max", today);
      // Today there is the last day there is, whatever the browser thinks.
      expect(nextDay()).toBeDisabled();
    },
  );

  it.each(ZONES)(
    "clamps a day typed past the stored zone's today ($zone)",
    async ({ zone, today }) => {
      route({ [SETTINGS]: storedZone(zone), [READ]: anyDay });

      render(<Summary />);
      await dayReady();
      await waitFor(() => {
        expect(liveRegion()).toHaveTextContent(loaded(today));
      });

      fireEvent.change(dayInput(), { target: { value: dayAfter(today) } });

      expect(dayInput()).toHaveValue(today);
      expect(liveRegion()).toHaveTextContent(FUTURE_DATE_NOTICE);
      expect(requestedDates()).toEqual([today]);
    },
  );

  it("reaches the new day in a tab left open past the stored zone's midnight", async () => {
    const { zone, today } = AHEAD;
    const tomorrow = dayAfter(today);
    route({ [SETTINGS]: storedZone(zone), [READ]: anyDay });

    render(<Summary />);
    await dayReady();
    expect(nextDay()).toBeDisabled();

    // A day goes by with the tab open. The zone is held; the clock is not.
    vi.setSystemTime(NOW.getTime() + 24 * HOUR_MS);
    fireEvent.click(previousDay());
    fireEvent.click(nextDay());
    expect(dayInput()).toHaveValue(today);

    expect(nextDay()).toBeEnabled();
    fireEvent.click(nextDay());

    expect(dayInput()).toHaveValue(tomorrow);
    expect(dayInput()).toHaveAttribute("max", tomorrow);
    await waitFor(() => {
      expect(requestedDates()).toContain(tomorrow);
    });
  });

  it("asks for the zone once, and waits for it before reading a day", async () => {
    const settings = deferred();
    route({ [SETTINGS]: () => settings.promise, [READ]: anyDay });

    render(<Summary />);

    // No day is guessed at while the zone is out: the screen is loading, in
    // its one region, and no summary has been asked for.
    expect(liveRegionCount()).toBe(1);
    expect(liveRegion()).toHaveTextContent(LOADING);
    expect(dayInput()).toBeDisabled();
    expect(requestedDates()).toEqual([]);

    await act(async () => {
      settings.resolve(
        jsonResponse(200, { timezone: "UTC", timezoneSource: "EXPLICIT" }),
      );
      await settings.promise;
    });
    await dayReady();

    const utcToday = utcDay(NOW.getTime());
    await waitFor(() => {
      expect(liveRegion()).toHaveTextContent(loaded(utcToday));
    });
    expect(requestedDates()).toEqual([utcToday]);
    expect(liveRegionCount()).toBe(1);
    expect(
      fetchMock.mock.calls.filter(([input]) =>
        String(input).startsWith("/api/settings"),
      ),
    ).toHaveLength(1);
  });

  it("measures a stored zone this browser cannot resolve in UTC, as the API does", async () => {
    route({ [SETTINGS]: storedZone("Mars/Olympus_Mons"), [READ]: anyDay });

    render(<Summary />);
    await dayReady();

    expect(dayInput()).toHaveValue(utcDay(NOW.getTime()));
  });

  it("falls back to the browser's day when the zone cannot be read", async () => {
    route({ [SETTINGS]: offline, [READ]: ok(summary()) });

    render(<Summary />);

    // The screen still opens, on the only day it can name, picker usable.
    expect(await waitForTable()).toBeInTheDocument();
    expect(dayInput()).toHaveValue(TODAY);
    expect(dayInput()).toBeEnabled();
    expect(requestedDates()).toEqual([TODAY]);
  });
});

describe("Summary marks the day reviewed", () => {
  /** The key and value are pinned here on purpose: the shell reads them. */
  const REVIEWED_KEY = "mise:review-nudge:reviewed-day";
  const reviewedDay = () => window.localStorage.getItem(REVIEWED_KEY);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("writes today once today's read has landed, and not before", async () => {
    const read = deferred();
    route({ [READ]: () => read.promise });

    render(<Summary />);
    await dayReady();
    await waitFor(() => {
      expect(requestedDates()).toEqual([TODAY]);
    });

    // On screen but not yet read: opening a spinner is not reviewing a day.
    expect(reviewedDay()).toBeNull();

    await act(async () => {
      read.resolve(jsonResponse(200, summary()));
      await read.promise;
    });
    await waitForTable();

    await waitFor(() => {
      expect(reviewedDay()).toBe(TODAY);
    });
    // The day and nothing else, under the one key.
    expect(window.localStorage).toHaveLength(1);
  });

  it("counts an empty today as reviewed too", async () => {
    route({ [READ]: ok(emptyDay(TODAY)) });

    render(<Summary />);

    expect(await screen.findByText(NOTHING_HERE)).toBeInTheDocument();
    await waitFor(() => {
      expect(reviewedDay()).toBe(TODAY);
    });
  });

  it("writes nothing for a past day", async () => {
    const todayRead = deferred();
    route({
      [READ]: byDate({
        [TODAY]: () => todayRead.promise,
        [YESTERDAY]: ok(summary({ date: YESTERDAY })),
      }),
    });

    render(<Summary />);
    await dayReady();
    // Off today before its read answers, so yesterday is the only day this
    // visit ever sees loaded.
    fireEvent.click(previousDay());

    await waitForTable();
    expect(dayInput()).toHaveValue(YESTERDAY);
    expect(
      within(screen.getByRole("status")).getByText(loaded(YESTERDAY)),
    ).toBeInTheDocument();
    expect(reviewedDay()).toBeNull();

    // Today's read landing behind a picker that has moved on is not a look
    // at today either.
    await act(async () => {
      todayRead.resolve(jsonResponse(200, summary()));
      await todayRead.promise;
    });
    expect(reviewedDay()).toBeNull();
    expect(window.localStorage).toHaveLength(0);
  });

  it("writes nothing when today's read fails", async () => {
    route({ [READ]: json(500, { error: "Internal Server Error" }) });

    render(<Summary />);

    expect(await screen.findByRole("alert")).toHaveTextContent(LOAD_FAILED);
    expect(reviewedDay()).toBeNull();
  });

  it("writes nothing when the stored zone could not be read", async () => {
    route({ [SETTINGS]: offline, [READ]: ok(summary()) });

    render(<Summary />);

    // The screen falls back to the browser's day, which is not a day the
    // shell's prompt — keyed by the stored zone — would recognise as its own.
    expect(await waitForTable()).toBeInTheDocument();
    expect(dayInput()).toHaveValue(TODAY);
    expect(reviewedDay()).toBeNull();
  });

  it("writes the stored zone's today, not the browser's", async () => {
    // UTC+14: a different calendar day from the browser's for most zones this
    // can run in, and the day the shell's prompt will ask about either way.
    const zone = "Pacific/Kiritimati";
    const zoneToday = new Date(NOW.getTime() + 14 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);
    route({
      [SETTINGS]: storedZone(zone),
      [READ]: (url) =>
        Promise.resolve(
          jsonResponse(200, emptyDay(url.searchParams.get("date") ?? "")),
        ),
    });

    render(<Summary />);
    await dayReady();

    expect(dayInput()).toHaveValue(zoneToday);
    await waitFor(() => {
      expect(reviewedDay()).toBe(zoneToday);
    });
  });

  it("still draws the day when localStorage throws", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("The operation is insecure.", "SecurityError");
    });
    route({ [READ]: ok(summary()) });

    render(<Summary />);

    expect(await waitForTable()).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
