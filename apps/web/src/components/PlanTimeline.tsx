import type { BusyIntervalDto, PlanBlockDto, TaskStatus } from "@mise/shared";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";

import {
  blockGeometry,
  busyGeometry,
  deriveTimelineWindow,
  formatTimeRange,
  resolveEditedTimes,
  toTimeInputValue,
  type IntervalGeometry,
} from "./planTimelineGeometry";

interface PlanTimelineProps {
  /** The plan's day key, `YYYY-MM-DD`: what the window is anchored to. */
  date: string;
  /** The day's blocks, in the order they are to be read. */
  blocks: PlanBlockDto[];
  /**
   * The calendar time the plan was fitted around. Routinely `[]` — only the
   * response that generated a plan carries it, so a plan read back on a later
   * visit has none to draw.
   */
  busy: BusyIntervalDto[];
  /** Block ids with a request in flight: their controls sit still. */
  pendingBlockIds: ReadonlySet<string>;
  /**
   * Block id → field key → message, keyed the way `validateBlockTimes` keys
   * its own (`scheduledStart`/`scheduledEnd`), which is what the time inputs'
   * error slots read.
   */
  blockFieldErrors: Record<string, Record<string, string>>;
  /**
   * A block's edited times, already back in the wire format: `""` for a value
   * that is not a time, so the page's validation has something to refuse
   * rather than a missing argument.
   */
  onSaveTimes: (
    block: PlanBlockDto,
    scheduledStart: string,
    scheduledEnd: string,
  ) => void;
  onStartSession: (block: PlanBlockDto) => void;
}

const CARD_CLASSES =
  "rounded-md border border-slate-200 bg-white p-3 shadow-sm";
/** A closed task's block: still there to re-time, no longer a call to action. */
const CLOSED_CARD_CLASSES =
  "rounded-md border border-slate-200 bg-slate-50 p-3";

/**
 * What a closed task's block says in place of its start button — the two
 * statuses no session can be started on (`DROPPED` covers a task deleted with
 * session history, which the API converts). Absent for an open task.
 */
const CLOSED_LABELS: Partial<Record<TaskStatus, string>> = {
  DONE: "Done",
  DROPPED: "Dropped",
};
const TIME_INPUT_CLASSES =
  "mt-0.5 rounded-md border border-slate-300 bg-white px-2 py-1 text-sm text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 disabled:cursor-not-allowed disabled:opacity-60 aria-[invalid=true]:border-amber-600";
const FIELD_LABEL_CLASSES = "block text-xs font-medium text-slate-700";
const ACTION_BUTTON_CLASSES =
  "rounded-md border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-transparent";

/** A percentage the geometry handed over, as an inline-style length. */
function pct(value: number): string {
  return `${value.toFixed(4)}%`;
}

/**
 * One interval's share of the day, as the horizontal span it is drawn as on the
 * day bar. The geometry's pair is an offset and a length within the window —
 * the bar reads them along its own axis, where an interval too short to see
 * shrinks to a hairline instead of clipping anything.
 */
function spanStyle(geometry: IntervalGeometry): {
  left: string;
  width: string;
} {
  return { left: pct(geometry.offsetPct), width: pct(geometry.lengthPct) };
}

/**
 * One block: what it is, when it is, and the two things that can be done to it
 * from here — correct its times, or start a session on it. Holds the two time
 * inputs as view state only; every write goes up through the callbacks, where
 * the validation and the optimistic bookkeeping live.
 *
 * A block whose task is closed keeps its times form and loses its start
 * button: the server refuses a session on a closed task, so the card says
 * which it is instead of offering a press that cannot work.
 */
function PlanBlockCard({
  block,
  pending,
  fieldErrors,
  onSaveTimes,
  onStartSession,
}: {
  block: PlanBlockDto;
  pending: boolean;
  fieldErrors: Record<string, string> | undefined;
  onSaveTimes: PlanTimelineProps["onSaveTimes"];
  onStartSession: PlanTimelineProps["onStartSession"];
}) {
  const [start, setStart] = useState(() =>
    toTimeInputValue(block.scheduledStart),
  );
  const [end, setEnd] = useState(() => toTimeInputValue(block.scheduledEnd));
  const fieldId = useId();
  // The times these inputs were last seeded from, so a change made elsewhere —
  // the server's own answer to a save, or the page rolling a failed one back —
  // re-seeds them. Held in state and compared during render, which is how
  // state is adjusted to a changed prop: an effect would show the stale value
  // for a frame first, and a `key` on the card would re-seed by remounting it,
  // dropping keyboard focus every time a save landed.
  const [seeded, setSeeded] = useState({
    start: block.scheduledStart,
    end: block.scheduledEnd,
  });
  if (
    seeded.start !== block.scheduledStart ||
    seeded.end !== block.scheduledEnd
  ) {
    setSeeded({ start: block.scheduledStart, end: block.scheduledEnd });
    // Not while the card is showing an error against these inputs: a refused
    // save rolls the block back to its stored times in the same update that
    // sets the error, and re-seeding then would throw away the very values
    // the message is about — the user would have to type them again to fix
    // them.
    if (fieldErrors === undefined) {
      setStart(toTimeInputValue(block.scheduledStart));
      setEnd(toTimeInputValue(block.scheduledEnd));
    }
  }

  const closedLabel = CLOSED_LABELS[block.status];
  const closed = closedLabel !== undefined;
  const closedLabelRef = useRef<HTMLSpanElement>(null);
  const wasClosed = useRef(closed);

  /**
   * A block that closes while it is on screen takes its start button with it —
   * and that button is what the user had just pressed, so focus would drop to
   * `body`. It lands on the label that replaced the button instead. Only from
   * `body`/nothing, in case the user moved on while the refresh was in flight.
   */
  useEffect(() => {
    const justClosed = closed && !wasClosed.current;
    wasClosed.current = closed;
    if (!justClosed) {
      return;
    }

    const focused = document.activeElement;
    if (focused === null || focused === document.body) {
      closedLabelRef.current?.focus();
    }
  }, [closed]);

  const startError = fieldErrors?.["scheduledStart"];
  const endError = fieldErrors?.["scheduledEnd"];

  const handleSave = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) {
      return;
    }

    // A time input carries no date, so each value is put back against the
    // block's own instants — `resolveEditedTimes` holds the rule, including
    // what an untouched input and an end past midnight mean. An input it
    // cannot read becomes `""`, which the page's validation names.
    const times = resolveEditedTimes(block, start, end);
    onSaveTimes(block, times.scheduledStart, times.scheduledEnd);
  };

  return (
    // In the flow, at whatever height its own content needs: a 25-minute block
    // and a three-hour one get the same card, and the card says which it is in
    // words. Nothing here is positioned against the day's scale, so no card can
    // paint over the one before it however short its block or narrow the
    // viewport — the proportional drawing is the day bar above, which holds no
    // content to clip.
    <li>
      <div className={closed ? CLOSED_CARD_CLASSES : CARD_CLASSES}>
        <p
          className={
            closed
              ? "truncate text-sm font-medium text-slate-600"
              : "truncate text-sm font-medium text-slate-900"
          }
        >
          {block.title}
        </p>
        <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-600">
          {/* Said in words, not by the muted card alone. Focusable only from
              script: it is where focus lands when the start button it
              replaced goes away. */}
          {closed ? (
            <span
              ref={closedLabelRef}
              tabIndex={-1}
              className="rounded border border-slate-300 px-1.5 py-0.5 font-medium text-slate-700"
            >
              {closedLabel}
            </span>
          ) : null}
          <span>
            {formatTimeRange(block.scheduledStart, block.scheduledEnd)}
          </span>
          {block.estimateMin !== null ? (
            <span>{block.estimateMin} min estimate</span>
          ) : null}
        </p>

        <div className="mt-2 flex flex-wrap items-end gap-2">
          <form
            onSubmit={handleSave}
            className="flex flex-wrap items-end gap-2"
          >
            <div>
              {/* Short visible label, full accessible name: a day holds
                  several of these, and N bare "Start"/"End" fields are
                  indistinguishable to a screen-reader user. The visible word
                  opens the name, so the two never diverge (WCAG 2.5.3). */}
              <label
                htmlFor={`${fieldId}-start`}
                className={FIELD_LABEL_CLASSES}
              >
                Start
                <span className="sr-only"> time for “{block.title}”</span>
              </label>
              <input
                id={`${fieldId}-start`}
                type="time"
                value={start}
                onChange={(event) => {
                  setStart(event.target.value);
                }}
                disabled={pending}
                aria-invalid={startError !== undefined}
                aria-describedby={
                  startError !== undefined
                    ? `${fieldId}-start-error`
                    : undefined
                }
                className={TIME_INPUT_CLASSES}
              />
            </div>
            <div>
              <label htmlFor={`${fieldId}-end`} className={FIELD_LABEL_CLASSES}>
                End
                <span className="sr-only"> time for “{block.title}”</span>
              </label>
              <input
                id={`${fieldId}-end`}
                type="time"
                value={end}
                onChange={(event) => {
                  setEnd(event.target.value);
                }}
                disabled={pending}
                aria-invalid={endError !== undefined}
                aria-describedby={
                  endError !== undefined ? `${fieldId}-end-error` : undefined
                }
                className={TIME_INPUT_CLASSES}
              />
            </div>
            <button
              type="submit"
              disabled={pending}
              aria-label={`Save times for “${block.title}”`}
              className={ACTION_BUTTON_CLASSES}
            >
              Save
            </button>
          </form>

          {closed ? null : (
            <button
              type="button"
              onClick={() => {
                onStartSession(block);
              }}
              disabled={pending}
              aria-label={`Start session on “${block.title}”`}
              className="rounded-md bg-slate-900 px-2.5 py-1 text-xs font-medium text-white hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-slate-900"
            >
              Start session
            </button>
          )}
        </div>

        {/* One slot per field, tied to the input it belongs to. */}
        {startError !== undefined ? (
          <p
            id={`${fieldId}-start-error`}
            role="alert"
            className="mt-1 text-xs text-amber-800"
          >
            {startError}
          </p>
        ) : null}
        {endError !== undefined ? (
          <p
            id={`${fieldId}-end-error`}
            role="alert"
            className="mt-1 text-xs text-amber-800"
          >
            {endError}
          </p>
        ) : null}
      </div>
    </li>
  );
}

/**
 * The day: how full it is at a glance, then a card per block in the order they
 * are to be worked.
 *
 * The proportional drawing is the day bar — one thin strip across the window,
 * busy time muted behind the planned blocks. It sits above the cards rather
 * than behind them because the cards are in the flow now: a vertical rail
 * beside a list of natural-height cards would promise an alignment between
 * band and card that the flow does not keep. Nothing is drawn inside the bar,
 * so an interval worth half a pixel is a thin band rather than clipped
 * content, and the whole bar can be absent (a plan with neither blocks nor
 * busy time) without taking anything with it.
 *
 * Presentational — it owns the two time inputs per block and nothing else. The
 * bands are decoration (`aria-hidden`, not interactive, nothing to do to
 * them), so what they say is said in words above the bar instead; a plan read
 * back later has no busy time at all, which is a bar without those bands
 * rather than a broken one.
 */
export function PlanTimeline({
  date,
  blocks,
  busy,
  pendingBlockIds,
  blockFieldErrors,
  onSaveTimes,
  onStartSession,
}: PlanTimelineProps) {
  const timeline = deriveTimelineWindow({ date, blocks, busy });

  return (
    <div>
      {/* The bands' content, for anyone who cannot see them. The shape of the
          day is decoration; which stretches are already taken is not. */}
      {busy.length > 0 ? (
        <p className="text-xs text-slate-600">
          Already on your calendar:{" "}
          {busy
            .map((interval) => formatTimeRange(interval.start, interval.end))
            .join(", ")}
          .
        </p>
      ) : null}

      {/* `pointer-events-none` on the strip as well as a fixed height: it is
          drawn over nothing and takes no clicks, whatever the percentages
          inside it come to. Busy time first, so the planned blocks read on top
          of the calendar they were fitted around. Keyed by index — two
          identical calendar events are two bands, and the order within a
          render is the array's. */}
      {blocks.length > 0 || busy.length > 0 ? (
        <div
          aria-hidden="true"
          className="pointer-events-none relative mt-2 h-2 overflow-hidden rounded-full bg-slate-100"
        >
          {busy.map((interval, index) => (
            <div
              key={index}
              className="absolute inset-y-0 bg-slate-300"
              style={spanStyle(busyGeometry(interval, timeline))}
            />
          ))}
          {blocks.map((block) => (
            <div
              key={block.id}
              className="absolute inset-y-0 rounded-full bg-slate-500"
              style={spanStyle(blockGeometry(block, timeline))}
            />
          ))}
        </div>
      ) : null}

      {blocks.length === 0 ? (
        <p className="mt-2 text-sm text-slate-500">
          Nothing is blocked out today.
        </p>
      ) : (
        // DOM order is the plan's order, which is the reading order and now the
        // painted order too.
        <ul className="mt-3 space-y-2">
          {blocks.map((block) => (
            <PlanBlockCard
              key={block.id}
              block={block}
              pending={pendingBlockIds.has(block.id)}
              fieldErrors={blockFieldErrors[block.id]}
              onSaveTimes={onSaveTimes}
              onStartSession={onStartSession}
            />
          ))}
        </ul>
      )}
    </div>
  );
}
