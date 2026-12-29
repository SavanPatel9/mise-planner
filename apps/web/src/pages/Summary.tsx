import type {
  DayNarrativeResponse,
  DaySummaryDto,
  DaySummaryTaskDto,
} from "@mise/shared";
import { useEffect, useId, useRef, useState } from "react";

import { ApiRequestError } from "../api/client";
import { getSettings } from "../api/settings";
import { getDaySummary, writeDayNarrative } from "../api/summary";
import { ALERT_CLASSES, NOTICE_CLASSES } from "../components/messageClasses";
import { markDayReviewed } from "../components/reviewNudgeStorage";
import {
  formatDuration,
  outcomeLabel,
  shiftDayKey,
  todayKey,
} from "../components/summaryFormat";

/**
 * The three states of `GET /api/summary`, and nothing else. The settled two
 * carry the day they describe, because the picker can move on before a read
 * lands: a result for another day leaves the screen loading rather than
 * standing in for the day now on it.
 */
type LoadState =
  | { status: "loading" }
  | { status: "failed"; date: string }
  | { status: "ready"; date: string; summary: DaySummaryDto };

/**
 * One day's write-up request, as this visit has seen it. Kept per day, never
 * as one screen-wide flag, because the picker can move while a request is
 * out: an answer is filed under the day that asked for it, so it cannot be
 * drawn under another, and one day being busy leaves every other day's button
 * alone.
 */
interface WriteUp {
  busy: boolean;
  /** The line for the last attempt, when it failed. */
  error: string | null;
  /** What the last successful request answered with. */
  result: DayNarrativeResponse | null;
}

const NO_WRITE_UP: WriteUp = { busy: false, error: null, result: null };

const INTRO =
  "What you planned, what you actually worked, and how each task landed.";
/**
 * Names the way out as well as the reload: the picker stays usable through a
 * failure, so another day is the first thing to try.
 */
const LOAD_FAILED =
  "Couldn't load that day's summary. Try another day, or reload the page.";
const NOTHING_HERE = "No plan and no sessions on this day.";
const LOADING_NOTICE = "Loading your summary…";
/**
 * What the live region says when a typed or pasted future date is clamped
 * back to a day already on screen — the one clamp outcome `goToDay` cannot
 * itself announce, since landing on the day already there is a no-op with
 * nothing else downstream to say so.
 */
const FUTURE_DATE_NOTICE = "Future dates aren't available — showing today.";
const DEFERRED_NOTE =
  "Deferred counts tasks still open with at least one deferral, as of now — not only the ones deferred on this day.";

const WRITE_UP_HEADING = "Write-up";
const WRITE_UP_BUTTON = "Write up my day";
const REWRITE_BUTTON = "Rewrite";
const WRITING_BUTTON = "Writing…";
const WRITING_NOTICE = "Writing up your day — this takes a few seconds.";
const WRITE_UP_READY = "Your write-up is ready.";
const WRITE_FAILED = "Couldn't write up the day. Try again.";
/** The write-up budget is per user and refills in minutes, not seconds. */
const WRITE_RATE_LIMITED =
  "You've asked for several write-ups in a row. Try again in a few minutes.";

const DATE_INPUT_CLASSES =
  "mt-1 rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900";
const STEP_BUTTON_CLASSES =
  "rounded-md border border-slate-400 bg-white px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-white";
const WRITE_BUTTON_CLASSES =
  "rounded-md bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-slate-900";
const HEAD_CELL_CLASSES =
  "py-2 pr-4 text-xs font-semibold tracking-wide text-slate-700 uppercase";

/** `YYYY-MM-DD`, the shape a date input hands over. */
const DAY_KEY = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Whether the picker holds a whole day rather than one still being typed: a
 * `YYYY-MM-DD` that names a real calendar date, with a year of four digits.
 *
 * The year rule is what stops a read per keystroke. A date input reports every
 * digit typed into its year segment as a finished value, padded with zeros —
 * `0002-`, `0020-`, `0202-`, then `2026-` — and each of those is a real date
 * as far as the calendar goes. A year below 1000 is a year not yet typed.
 */
function isCompleteDay(value: string): boolean {
  const match = DAY_KEY.exec(value);
  if (match === null || Number(match[1]) < 1000) {
    return false;
  }

  // Out-of-range parts roll over, so a day that survives the round trip is one
  // the calendar has: 30 February comes back as 2 March.
  const parsed = new Date(
    Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])),
  );
  return parsed.toISOString().slice(0, 10) === value;
}

/**
 * What the live region says once a day's read lands. Names the day in the same
 * key the picker holds, so an announcement that arrives after the user has
 * moved on still says which day it was about.
 */
function loadedNotice(date: string): string {
  return `Summary for ${date} loaded.`;
}

/**
 * The one number an otherwise empty day still has to report. Counted as of now
 * rather than on the day being read, which is how a day with nothing planned
 * and nothing worked can still have work waiting behind it.
 */
function deferredWaitingNotice(count: number): string {
  return `${String(count)} ${count === 1 ? "task" : "tasks"} deferred and waiting.`;
}

/**
 * Nothing planned, nothing worked: the empty summary `DaySummaryDto` documents.
 * The totals are read as well as the task list because a day worked entirely
 * off-plan has no planned minutes but plenty to show, and a day whose only
 * record is an unplanned session must not be called empty.
 */
function isEmptyDay(summary: DaySummaryDto): boolean {
  return (
    summary.tasks.length === 0 &&
    summary.totals.planned === 0 &&
    summary.totals.actual === 0 &&
    summary.totals.unplanned === 0
  );
}

/**
 * The line for a write-up that did not arrive. A 429 gets its own because
 * waiting fixes it, and the 409 is the server's own sentence about this day.
 * Everything else is one fixed line: the API's 502 text can carry a detail
 * from upstream, which is not for the screen.
 */
function writeFailureCopy(error: unknown): string {
  if (error instanceof ApiRequestError) {
    if (error.status === 429) {
      return WRITE_RATE_LIMITED;
    }
    if (error.status === 409) {
      return error.body.error;
    }
  }

  return WRITE_FAILED;
}

/**
 * The day's write-up: the one the read carried or the one a request on this
 * visit answered with, whichever was stored later. Both can be present — a
 * re-read of a day can leave before its write-up is stored and land after —
 * and ISO instants from the one server order as strings.
 */
function currentNarrative(
  summary: DaySummaryDto,
  result: DayNarrativeResponse | null,
): DayNarrativeResponse | null {
  const stored =
    summary.narrative !== null && summary.narrativeUpdatedAt !== null
      ? {
          narrative: summary.narrative,
          narrativeUpdatedAt: summary.narrativeUpdatedAt,
        }
      : null;
  if (stored === null || result === null) {
    return result ?? stored;
  }

  return stored.narrativeUpdatedAt > result.narrativeUpdatedAt
    ? stored
    : result;
}

/** Browser-locale date and time, the arrangement `DUE_FORMAT` in `TaskRow.tsx` uses. */
const WRITTEN_AT_FORMAT = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

/** `""` for an unparsable instant, as `formatTimeRange` answers one. */
function formatWrittenAt(iso: string): string {
  const instant = new Date(iso);
  return Number.isNaN(instant.getTime())
    ? ""
    : WRITTEN_AT_FORMAT.format(instant);
}

/**
 * The minutes a full-width bar stands for: the longest of either duration on
 * any row, so the bars compare across rows as well as within one. Never zero —
 * it is a divisor, and a table where nothing has any minutes draws no bars
 * anyway.
 */
function barScale(tasks: readonly DaySummaryTaskDto[]): number {
  let longest = 0;
  for (const task of tasks) {
    longest = Math.max(longest, task.plannedMin, task.actualMin);
  }
  return longest > 0 ? longest : 1;
}

/** One duration's share of `scale`, as an inline-style width. */
function barWidth(minutes: number, scale: number): string {
  const share = Math.min(Math.max(minutes, 0) / scale, 1);
  return `${(share * 100).toFixed(4)}%`;
}

/**
 * The day in review: the per-task table of planned against actual time, the
 * day's totals, and the way back through earlier days. The one thing it asks
 * the server to write is the day's write-up, on a button press; opening today
 * is remembered in this browser, which is what quiets the shell's evening
 * prompt.
 */
export function Summary() {
  // The zone "today" is measured in: the user's stored one, which is the zone
  // the server cuts its days by — not the browser's, which names a different
  // day whenever the two sit either side of a midnight. `undefined` until the
  // settings read answers; `null` when it failed, which falls back to the
  // browser's own day rather than leaving the screen with no day at all.
  const [zone, setZone] = useState<string | null | undefined>(undefined);
  // The day on screen. `null` only until the zone is known: it then starts on
  // today, which is also the latest day there is anything to review.
  const [date, setDate] = useState<string | null>(null);
  const [read, setRead] = useState<LoadState>({ status: "loading" });
  // What the picker shows while it holds a day still being typed, which is not
  // the day on screen. Held apart from `date` because the input is controlled:
  // with nowhere to keep a half-typed value, React would write the day on
  // screen back over it after every keystroke and the year could never be
  // finished. `null` whenever the picker and the screen agree.
  const [draft, setDraft] = useState<string | null>(null);
  // A future-date clamp that lands back on the day already on screen — never
  // derived from `load`, which has nothing to say about a day that never
  // changed. Cleared the next time the day actually moves, or when the read
  // for the day already on screen settles behind it and has its own, newer
  // thing to say. Carries a nonce beside the text because `role="status"`
  // announces a change inside the region: a second refusal writes the very
  // same words, so the nonce keys the rendered node and makes each refusal an
  // insertion rather than a silent no-op.
  const [notice, setNotice] = useState<{
    text: string;
    nonce: number;
  } | null>(null);
  // Only ever increments, including across clears: a refusal repeated after an
  // earlier one has been cleared still has to key a node the region is not
  // already carrying.
  const noticeNonce = useRef(0);
  const dateId = useId();
  const headingId = useId();
  const tableCaptionId = useId();
  const writeUpHeadingId = useId();
  const dateRef = useRef<HTMLInputElement>(null);
  const [writeUps, setWriteUps] = useState<
    Readonly<Record<string, WriteUp | undefined>>
  >({});
  // The days with a request out, beside the state that draws them: two presses
  // in one tick both see the same render, and only a ref can refuse the second.
  const writingDays = useRef(new Set<string>());
  const writeRef = useRef<HTMLButtonElement>(null);
  // The day whose request was out as of the last render, for the refocus below.
  const lastBusyDay = useRef<string | null>(null);

  // Read each render rather than held in state: a tab left open past midnight
  // should let the user onto the day that has just become today. Only the zone
  // is held — the clock is read fresh.
  const today = todayKey(new Date(), zone ?? undefined);
  // String comparison, which is what a zero-padded day key is for: the ordering
  // is the calendar's. No day yet is no day to step forward from.
  const atToday = date === null || date >= today;
  // What the screen shows: the settled read, but only while it still describes
  // the day on screen. Derived rather than reset to "loading" inside the fetch
  // effect, so a day change costs one render instead of a cascading two.
  const load: LoadState =
    read.status !== "loading" && read.date === date
      ? read
      : { status: "loading" };

  // The stored zone, once. Both outcomes put a day on screen, in the request's
  // own continuation rather than synchronously in the effect body
  // (react-hooks/set-state-in-effect).
  useEffect(() => {
    let active = true;

    void (async () => {
      let stored: string | null;
      try {
        stored = (await getSettings()).timezone;
      } catch {
        stored = null;
      }
      if (active) {
        setZone(stored);
        setDate(todayKey(new Date(), stored ?? undefined));
      }
    })();

    return () => {
      active = false;
    };
  }, []);

  /**
   * Move the picker onto `next`, and drop any settled read that already
   * describes it — which means a failed one, since a read that succeeded would
   * still be the one on screen. Coming back to a day whose read failed would
   * otherwise show the line about that attempt while this move's own request
   * is still in flight. Both updates are one render: they are in the same
   * handler, and the usual case returns `current` unchanged.
   */
  const goToDay = (next: string) => {
    // Any move settles what the picker shows, including one that lands on the
    // day already on screen.
    setDraft(null);
    // Already the day on screen: nothing to move to and nothing to refetch.
    // Falling through would still reset a settled read to "loading" even
    // though `setDate` is a no-op, leaving a spinner the fetch effect (keyed
    // on `date`) never clears.
    if (next === date) {
      return;
    }
    // Whatever the picker was saying about a day that refused to move is
    // stale the moment a day actually does.
    setNotice(null);
    setDate(next);
    setRead((current) =>
      current.status !== "loading" && current.date === next
        ? { status: "loading" }
        : current,
    );
  };

  useEffect(() => {
    // No day until the zone has answered; the screen is loading meanwhile.
    if (date === null) {
      return;
    }

    let active = true;

    void (async () => {
      try {
        const summary = await getDaySummary(date);
        if (active) {
          setRead({ status: "ready", date, summary });
          // A refusal is the newest news only until this read answers: once a
          // day settles, the region has to say so rather than hold a clamp
          // that happened while the request was still out. `active` is what
          // makes this the day on screen — it goes false the moment `date`
          // moves on. Written here, in the request's own continuation, rather
          // than in an effect body: this runs after the awaited read, not
          // synchronously on render (react-hooks/set-state-in-effect).
          setNotice(null);
        }
      } catch {
        if (active) {
          setRead({ status: "failed", date });
          // The same for a day that failed: the refusal is spent, and what
          // happened to this read is the `role="alert"` below's to say.
          setNotice(null);
        }
      }
    })();

    return () => {
      active = false;
    };
  }, [date]);

  // The day this visit counts as reviewing, for the shell's evening prompt:
  // today, once its read has landed, and only when "today" was measured in
  // the stored zone — the prompt keys its own day by that zone, so a day
  // guessed from the browser after a failed settings read is not the same
  // claim. A past day on screen, a read still out and a failed one are all
  // `null`.
  const reviewedDay =
    typeof zone === "string" && load.status === "ready" && load.date === today
      ? today
      : null;

  useEffect(() => {
    if (reviewedDay !== null) {
      markDayReviewed(reviewedDay);
    }
  }, [reviewedDay]);

  /**
   * Ask for `day`'s write-up. `day` is closed over for the whole request, so
   * whatever comes back is filed under the day that asked, wherever the picker
   * is by then.
   */
  const requestWriteUp = (day: string) => {
    if (writingDays.current.has(day)) {
      return;
    }
    writingDays.current.add(day);

    const file = (change: Partial<WriteUp>) => {
      setWriteUps((current) => ({
        ...current,
        [day]: { ...(current[day] ?? NO_WRITE_UP), ...change },
      }));
    };

    file({ busy: true, error: null });
    void (async () => {
      try {
        const result = await writeDayNarrative(day);
        writingDays.current.delete(day);
        file({ busy: false, result });
      } catch (caught) {
        writingDays.current.delete(day);
        // `result` is left alone: a failed rewrite keeps the text it had.
        file({ busy: false, error: writeFailureCopy(caught) });
      }
    })();
  };

  const writeUp = (date === null ? undefined : writeUps[date]) ?? NO_WRITE_UP;
  const busyDay = date !== null && writeUp.busy ? date : null;

  // Disabling the button mid-flight can drop focus to `body`, where nothing
  // returns it, so it takes focus back once its request settles — only from
  // `body`/nothing, and only when the request settled on the day still on
  // screen: a day change also ends "busy here", and is not a reason to pull
  // focus anywhere.
  useEffect(() => {
    const settledHere =
      lastBusyDay.current !== null &&
      busyDay === null &&
      lastBusyDay.current === date;
    lastBusyDay.current = busyDay;
    if (!settledHere) {
      return;
    }

    const focused = document.activeElement;
    if (focused === null || focused === document.body) {
      writeRef.current?.focus();
    }
  }, [busyDay, date]);

  const summary = load.status === "ready" ? load.summary : null;
  const narrative =
    summary === null ? null : currentNarrative(summary, writeUp.result);
  const writtenAt =
    narrative === null ? "" : formatWrittenAt(narrative.narrativeUpdatedAt);
  const scale = summary === null ? 1 : barScale(summary.tasks);

  return (
    <div className="mx-auto max-w-3xl">
      <h2 className="text-lg font-semibold text-slate-900">Summary</h2>
      <p className="mt-1 text-sm text-slate-600">{INTRO}</p>

      {/* Outside every load branch on purpose: a day whose read failed must
          still be a day the user can navigate off. */}
      <div className="mt-6 flex flex-wrap items-end gap-2">
        <button
          type="button"
          onClick={() => {
            if (date !== null) {
              goToDay(shiftDayKey(date, -1));
            }
          }}
          // Nothing to step from until the first day is known.
          disabled={date === null}
          className={STEP_BUTTON_CLASSES}
        >
          {/* The glyph is for the eye; the name is the words beside it. */}
          <span aria-hidden="true">&larr;</span>
          <span className="sr-only">Previous day</span>
        </button>
        <div>
          <label
            htmlFor={dateId}
            className="block text-sm font-medium text-slate-700"
          >
            Day
          </label>
          <input
            ref={dateRef}
            id={dateId}
            type="date"
            value={draft ?? date ?? ""}
            disabled={date === null}
            // No lower bound: how far back the records go is not this screen's
            // to guess, and a day before them is simply an empty one.
            max={today}
            onChange={(event) => {
              const entered = event.target.value;
              // A cleared input names no day: the picker keeps the one it was
              // on rather than asking the API for nothing.
              if (entered === "") {
                setDraft(null);
                return;
              }
              // A day still being typed is shown, not read: the day on screen
              // stays until the picker holds a whole one.
              if (!isCompleteDay(entered)) {
                setDraft(entered);
                return;
              }
              // `max` only binds the calendar's own cells and the stepper; a
              // typed or pasted day can still sit past it. Tomorrow has nothing
              // to review, so it snaps back to today rather than reading a day
              // that has not happened — and the step button stays disabled only
              // where it should be, on today itself.
              if (entered > today) {
                // When today is already the day on screen, `goToDay` below is
                // a no-op and nothing else tells a screen-reader user their
                // keystroke was refused rather than simply ignored. Said again
                // on every refusal, with a fresh nonce: the second keystroke
                // past today is as much news as the first, and writing the
                // same string over itself changes nothing the region could
                // announce.
                if (today === date) {
                  noticeNonce.current += 1;
                  setNotice({
                    text: FUTURE_DATE_NOTICE,
                    nonce: noticeNonce.current,
                  });
                }
                goToDay(today);
                return;
              }
              goToDay(entered);
            }}
            // A day abandoned half-typed goes back to the one on screen.
            onBlur={() => {
              setDraft(null);
            }}
            className={DATE_INPUT_CLASSES}
          />
        </div>
        <button
          type="button"
          onClick={(event) => {
            if (date === null) {
              return;
            }
            const next = shiftDayKey(date, 1);
            // Landing on today disables this very button, and the browser
            // answers a focused element going disabled by resetting focus to
            // `body`, where nothing returns it. Hand focus to the picker first
            // — the control that can still move the day — so the disable lands
            // on a button nobody is standing on. Done here rather than in an
            // effect watching `activeElement`, which cannot know whether the
            // browser has reset focus yet when it runs.
            //
            // Only when this button is actually what is focused, though: a
            // mouse click does not focus a button on macOS Safari or Firefox,
            // so without the guard a mouse user who never had focus here gets
            // yanked into the date field, where arrow keys then change the
            // day. The event is synchronous, so `activeElement` is still
            // whatever it was the instant before this handler ran.
            if (
              next >= today &&
              document.activeElement === event.currentTarget
            ) {
              dateRef.current?.focus();
            }
            goToDay(next);
          }}
          // Today is the last day there is: tomorrow has nothing to review.
          disabled={atToday}
          className={STEP_BUTTON_CLASSES}
        >
          <span aria-hidden="true">&rarr;</span>
          <span className="sr-only">Next day</span>
        </button>
      </div>

      {/* One live region for the whole screen, rendered unconditionally so it
          is in the DOM before it has anything to say: a screen reader
          announces a change inside a live region, not the arrival of a region
          already carrying its text. The day is named, because the picker can
          move while a read is in flight and the table that replaces this line
          says nothing on its own. A failed read is left to the `role="alert"`
          below rather than said twice. `notice` takes priority: it covers the
          one clamp outcome — a future entry landing back on the day already
          on screen — that leaves `load` itself unchanged and so has nothing
          else to announce it — but only until this day's read settles and has
          its own answer to give. */}
      <div role="status" className="sr-only">
        {notice !== null ? (
          // Keyed on the nonce, so a refusal repeated while the same text is
          // already on screen takes this node out and puts a new one in. A
          // region announces what is added to it (`aria-relevant` defaults to
          // "additions text"), and identical text written over identical text
          // is not an addition at all.
          <span key={notice.nonce}>{notice.text}</span>
        ) : load.status === "loading" ? (
          LOADING_NOTICE
        ) : load.status === "ready" ? (
          loadedNotice(load.date)
        ) : null}
      </div>

      {load.status === "loading" ? (
        <div aria-hidden="true" className="mt-6 flex items-center gap-3">
          <span
            // `motion-reduce:animate-none` leaves the ring itself visible, so
            // the indicator still reads as "busy" without the rotation.
            className="size-5 animate-spin rounded-full border-2 border-slate-300 border-t-slate-700 motion-reduce:animate-none"
          />
        </div>
      ) : null}

      {load.status === "failed" ? (
        <p role="alert" className={`mt-6 ${ALERT_CLASSES}`}>
          {LOAD_FAILED}
        </p>
      ) : null}

      {summary !== null && isEmptyDay(summary) ? (
        <div className={`mt-6 ${NOTICE_CLASSES}`}>
          <p>{NOTHING_HERE}</p>
          {/* Still no table and no strip of zeroes — but carried-over work is
              worth naming on a day that has nothing else on it, and it is the
              one figure here that is not about this day at all. */}
          {summary.counts.deferred > 0 ? (
            <p className="mt-2">
              {deferredWaitingNotice(summary.counts.deferred)}
            </p>
          ) : null}
        </div>
      ) : null}

      {summary !== null && !isEmptyDay(summary) ? (
        <>
          <div className="mt-6">
            {narrative !== null ? (
              <section aria-labelledby={writeUpHeadingId} className="mb-3">
                <h3
                  id={writeUpHeadingId}
                  className="text-sm font-semibold text-slate-900"
                >
                  {WRITE_UP_HEADING}
                </h3>
                {writtenAt !== "" ? (
                  <p className="mt-1 text-xs text-slate-600">
                    Written {writtenAt}
                  </p>
                ) : null}
                {/* Model output, so a text node and nothing more: React
                    escapes it, and the paragraph breaks are kept by CSS
                    rather than by turning any of it into markup. */}
                <p className="mt-2 text-sm whitespace-pre-line text-slate-800">
                  {narrative.narrative}
                </p>
              </section>
            ) : null}
            {/* One button for both labels, always at this place in the tree:
                "Write up my day" turning into "Rewrite" must not replace the
                element the user is standing on. */}
            <button
              ref={writeRef}
              type="button"
              onClick={() => {
                if (date !== null) {
                  requestWriteUp(date);
                }
              }}
              disabled={writeUp.busy}
              className={WRITE_BUTTON_CLASSES}
            >
              {writeUp.busy
                ? WRITING_BUTTON
                : narrative !== null
                  ? REWRITE_BUTTON
                  : WRITE_UP_BUTTON}
            </button>
            {/* Named, because the screen has a live region of its own above;
                here with the day's content and empty until a press, so what
                it comes to say is a change inside a region already there. */}
            <div role="status" aria-label={WRITE_UP_HEADING}>
              {writeUp.busy ? (
                <p className="mt-2 text-sm text-slate-600">{WRITING_NOTICE}</p>
              ) : writeUp.error !== null ? (
                <p className={`mt-3 ${ALERT_CLASSES}`}>{writeUp.error}</p>
              ) : writeUp.result !== null ? (
                // The text itself is on screen above; reading all of it out
                // unasked would be the opposite of polite.
                <p className="sr-only">{WRITE_UP_READY}</p>
              ) : null}
            </div>
          </div>

          {/* Four columns of durations and a title do not fit a phone: the
              table scrolls sideways inside this box rather than pushing the
              rest of the page out with it. `tabIndex={0}` puts the scroller
              itself on the keyboard's tab order (WCAG 2.1.1) — otherwise a
              keyboard user at a narrow width has no way to reach the part of
              the table past the viewport's edge. A focusable region needs its
              own accessible name, which `aria-labelledby` borrows from the
              table's own caption rather than repeating it in an `aria-label`.
              `jsx-a11y/no-noninteractive-tabindex`'s default `roles` allowlist
              doesn't include `region`, but this is the pattern axe's own
              `scrollable-region-focusable` check asks for — there is no
              native interactive element that scrolls sideways and nothing
              else here to put the tab stop on. */}
          <div
            // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- region is the correct role for a focusable scroll container; see comment above.
            tabIndex={0}
            role="region"
            aria-labelledby={tableCaptionId}
            className="mt-6 overflow-x-auto"
          >
            <table className="w-full border-collapse text-left text-sm">
              <caption
                id={tableCaptionId}
                className="caption-top pb-2 text-left text-sm text-slate-600"
              >
                Planned against actual time, task by task.
              </caption>
              <thead>
                <tr className="border-b border-slate-200">
                  <th scope="col" className={HEAD_CELL_CLASSES}>
                    Task
                  </th>
                  <th scope="col" className={HEAD_CELL_CLASSES}>
                    Planned
                  </th>
                  <th scope="col" className={HEAD_CELL_CLASSES}>
                    Actual
                  </th>
                  <th scope="col" className={HEAD_CELL_CLASSES}>
                    Outcome
                  </th>
                </tr>
              </thead>
              <tbody>
                {summary.tasks.map((task) => (
                  <tr
                    key={task.taskId}
                    className="border-b border-slate-100 align-top"
                  >
                    {/* The title names its row, so it is the row's header. */}
                    <th
                      scope="row"
                      className="py-3 pr-4 font-normal text-slate-900"
                    >
                      {task.title}
                      {/* Only when there is one: the latest session that ended
                        this day left it, and most tasks have none. */}
                      {task.note !== null ? (
                        <span className="mt-1 block text-xs text-slate-600">
                          Left off: {task.note}
                        </span>
                      ) : null}
                    </th>
                    {/* The bars are decoration — `aria-hidden`, nothing to do to
                      them — so the comparison they draw is said in the
                      durations beside them. */}
                    <td className="py-3 pr-4 whitespace-nowrap text-slate-700">
                      {formatDuration(task.plannedMin)}
                      <span
                        aria-hidden="true"
                        className="mt-1 block h-1.5 w-20 overflow-hidden rounded-full bg-slate-100"
                      >
                        <span
                          className="block h-full rounded-full bg-slate-400"
                          style={{ width: barWidth(task.plannedMin, scale) }}
                        />
                      </span>
                    </td>
                    <td className="py-3 pr-4 whitespace-nowrap text-slate-700">
                      {formatDuration(task.actualMin)}
                      <span
                        aria-hidden="true"
                        className="mt-1 block h-1.5 w-20 overflow-hidden rounded-full bg-slate-100"
                      >
                        <span
                          className="block h-full rounded-full bg-slate-700"
                          style={{ width: barWidth(task.actualMin, scale) }}
                        />
                      </span>
                    </td>
                    {/* A word, not a colour: the badge's border and tint are the
                      second way of saying it, never the only one. */}
                    <td className="py-3 whitespace-nowrap">
                      <span className="rounded-full border border-slate-300 bg-slate-50 px-2 py-0.5 text-xs font-medium text-slate-700">
                        {outcomeLabel(task.outcome)}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <section
            aria-labelledby={headingId}
            className="mt-6 rounded-md border border-slate-200 bg-white p-4"
          >
            <h3 id={headingId} className="text-sm font-semibold text-slate-900">
              The day in totals
            </h3>
            <dl className="mt-3 grid grid-cols-2 gap-4 sm:grid-cols-5">
              <div>
                <dt className="text-xs text-slate-600">Planned</dt>
                <dd className="text-sm font-medium text-slate-900">
                  {formatDuration(summary.totals.planned)}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-slate-600">Actual</dt>
                <dd className="text-sm font-medium text-slate-900">
                  {formatDuration(summary.totals.actual)}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-slate-600">Unplanned</dt>
                <dd className="text-sm font-medium text-slate-900">
                  {formatDuration(summary.totals.unplanned)}
                </dd>
              </div>
              {/* Counts of tasks, so they are plain numbers — the term names
                  what is being counted. */}
              <div>
                <dt className="text-xs text-slate-600">Completed tasks</dt>
                <dd className="text-sm font-medium text-slate-900">
                  {summary.counts.completed}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-slate-600">Deferred tasks</dt>
                <dd className="text-sm font-medium text-slate-900">
                  {summary.counts.deferred}
                </dd>
              </div>
            </dl>
            <p className="mt-3 text-xs text-slate-600">{DEFERRED_NOTE}</p>
          </section>
        </>
      ) : null}
    </div>
  );
}
