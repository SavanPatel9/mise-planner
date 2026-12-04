import type { CreateTaskInput } from "@mise/shared";
import {
  useEffect,
  useId,
  useRef,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";

import { ApiRequestError } from "../api/client";
import { parseDump } from "../api/dump";
import { bulkCreateTasks } from "../api/tasks";
import { ALERT_CLASSES, NOTICE_CLASSES } from "../components/messageClasses";
import { ParsedTaskTable } from "../components/ParsedTaskTable";
import {
  BULK_UNMAPPED_ERROR,
  emptyRow,
  parseBulkFieldErrors,
  rowFromParsed,
  ROW_FIELD_ERROR_KEYS,
  toCreateInput,
  type ParsedRow,
  type ParsedRowField,
} from "../components/parsedTaskRows";

/**
 * The morning's work in progress: the dump as typed, the rows parsed out of it,
 * which request is out, and whatever the last one had to say. Held by the shell
 * rather than here, so leaving for the task list and coming back finds the
 * screen as it was — a parse costs a Claude call and several seconds, and this
 * screen unmounts on every view change. A browser reload is still a fresh
 * start; nothing is persisted.
 *
 * The in-flight flags live up there for a sharper reason than the draft does: a
 * flag held here dies with the unmount, so a batch already on its way to the
 * server could be sent a second time by stepping to another view and back,
 * while the messages a request answers with would be announced to an instance
 * that no longer exists.
 */
export interface DumpState {
  text: string;
  rows: ParsedRow[];
  /**
   * Whether the parse / the save is out. Only ever one of them: each disables
   * both buttons, which is what keeps this screen to one request at a time.
   */
  parsing: boolean;
  saving: boolean;
  /** One message slot for whichever request failed last, as on the task list. */
  error: string | null;
  /**
   * A parse that found nothing is a fact, not a fault: it gets the notice box
   * rather than the alert, and stays until the next parse or the next row.
   */
  nothingParsed: boolean;
  /**
   * Set by the first parse that lands. Keeps the review section — and with it
   * the "Add task" button — on screen after the last row is removed, so
   * recovering from one Remove too many costs no second Claude call.
   */
  parsed: boolean;
  /**
   * Row key → field key → message: what the server refused, filed against the
   * rows that are still on screen.
   */
  rowErrors: Record<string, Record<string, string>>;
}

interface DumpProps {
  state: DumpState;
  /**
   * The shell's own setter, in updater form at every call site here: a request
   * landing while the user has typed on — or walked away — writes only its own
   * part of the state, never the whole of what it was sent with.
   */
  onStateChange: Dispatch<SetStateAction<DumpState>>;
  /**
   * Called once the batch is stored. The shell clears this state and shows the
   * task list — the only thing that empties this screen besides the user's own
   * editing, and what makes a stored batch unsaveable a second time.
   */
  onSaved: () => void;
}

/**
 * The server's own ceiling on one dump, mirrored from `DUMP_MAX_LENGTH` in
 * `apps/api/src/routes/dump.schema.ts` so a pasted document is refused here
 * instead of spending the round trip. Measured on the trimmed text, which is
 * what that schema measures.
 */
const DUMP_MAX_LENGTH = 10_000;

const PARSE_FAILED = "Couldn't read that dump. Please try again.";
/** The parse budget is per user and refills in minutes, not seconds. */
const PARSE_RATE_LIMITED =
  "That's as many parses as this stretch allows — give it a few minutes and try again.";
const SAVE_FAILED = "Couldn't save these tasks. Please try again.";
const SAVE_RATE_LIMITED =
  "Too many requests right now — give it a moment and try again.";
const OVER_CAP = `That's more than one dump can hold. Trim it to ${DUMP_MAX_LENGTH.toLocaleString()} characters and try again.`;
const NOTHING_PARSED =
  "No tasks came out of that dump. Try naming them more plainly, or add one by hand below.";
const PARSING_NOTICE = "Reading your dump — this takes a few seconds.";
const INVALID_DUE = "Enter a valid date and time.";

/**
 * A 429 gets its own line because waiting fixes it; everything else is the
 * action's own fallback. Unlike the create form there is no field message to
 * pass through — the bulk route's 400 is a per-item record, which goes to the
 * rows instead, and the parse route's 400 is a length the counter already
 * refuses.
 */
function requestErrorCopy(
  error: unknown,
  rateLimited: string,
  fallback: string,
): string {
  if (error instanceof ApiRequestError && error.status === 429) {
    return rateLimited;
  }

  return fallback;
}

/**
 * Same settle-and-refocus as the create form and the settings save button:
 * disabling a button mid-flight drops focus to `body`, where nothing returns
 * it, so the button takes focus back once its request settles — only from
 * `body`/nothing, in case the user moved on while it was in flight.
 */
function useRefocusOnSettle(
  busy: boolean,
  ref: RefObject<HTMLButtonElement | null>,
): void {
  const wasBusy = useRef(false);

  useEffect(() => {
    const settled = wasBusy.current && !busy;
    wasBusy.current = busy;
    if (!settled) {
      return;
    }

    const focused = document.activeElement;
    if (focused === null || focused === document.body) {
      ref.current?.focus();
    }
  }, [busy, ref]);
}

/**
 * `rowErrors` without one row's message for one field: the field whose value
 * the message described is being replaced, so the message is spent.
 */
function withoutFieldError(
  rowErrors: Record<string, Record<string, string>>,
  key: string,
  errorKey: string,
): Record<string, Record<string, string>> {
  const forRow = rowErrors[key];
  if (forRow?.[errorKey] === undefined) {
    return rowErrors;
  }

  const nextRow = { ...forRow };
  delete nextRow[errorKey];
  const next = { ...rowErrors };
  if (Object.keys(nextRow).length === 0) {
    delete next[key];
  } else {
    next[key] = nextRow;
  }
  return next;
}

/** `rowErrors` without a row that is no longer on screen to mark. */
function withoutRowErrors(
  rowErrors: Record<string, Record<string, string>>,
  key: string,
): Record<string, Record<string, string>> {
  if (rowErrors[key] === undefined) {
    return rowErrors;
  }

  const next = { ...rowErrors };
  delete next[key];
  return next;
}

/**
 * The capture screen: type the morning's dump, let Claude turn it into rows,
 * correct them, save the batch.
 *
 * The draft is sacred. A failed parse, a refused save, a rate limit, or a trip
 * to another view all leave the text and the rows exactly as they were — only
 * the user's own editing and a save that landed ever change them, because
 * re-typing a morning is not a retry anyone should be asked for.
 *
 * Holds no state of its own: everything above comes in as a prop and every
 * change goes back out through `onStateChange`, so a request that lands while
 * this screen is unmounted still settles its flag and still has its answer
 * waiting when the user returns.
 */
export function Dump({ state, onStateChange, onSaved }: DumpProps) {
  const fieldId = useId();
  const parseRef = useRef<HTMLButtonElement>(null);
  const saveRef = useRef<HTMLButtonElement>(null);

  // `parsed` is taken locally for the tasks a parse returns, so it comes out
  // under a name that cannot be mistaken for them.
  const {
    text,
    rows,
    parsing,
    saving,
    error,
    nothingParsed,
    parsed: hasParsed,
    rowErrors,
  } = state;

  useRefocusOnSettle(parsing, parseRef);
  useRefocusOnSettle(saving, saveRef);

  const length = text.trim().length;
  const overCap = length > DUMP_MAX_LENGTH;
  const busy = parsing || saving;

  const handleParse = () => {
    const trimmed = text.trim();
    if (trimmed === "" || trimmed.length > DUMP_MAX_LENGTH || busy) {
      return;
    }

    // Every parse speaks for itself: last attempt's message and last save's row
    // errors both go before this one starts.
    onStateChange((current) => ({
      ...current,
      parsing: true,
      error: null,
      nothingParsed: false,
      rowErrors: {},
    }));

    // Each branch settles `parsing` itself rather than a shared `finally`: the
    // flag and what the request produced belong to one update, so the state the
    // user comes back to can never show a result with the flag still raised.
    void parseDump({ text: trimmed })
      .then((parsed) => {
        // Computed before the updater: `rowFromParsed` mints a key from a
        // module-level counter, which an updater must not do — React may
        // re-invoke it, and a second mint would hand out a key never used.
        const rows = parsed.map(rowFromParsed);
        // The rows are replaced, the dump is not: re-parsing an edited dump is
        // the point of leaving the text alone, and what it produces supersedes
        // the last parse's rows rather than piling up beside them.
        onStateChange((current) => ({
          ...current,
          rows,
          parsing: false,
          nothingParsed: parsed.length === 0,
          parsed: true,
        }));
      })
      .catch((caught: unknown) => {
        onStateChange((current) => ({
          ...current,
          parsing: false,
          error: requestErrorCopy(caught, PARSE_RATE_LIMITED, PARSE_FAILED),
        }));
      });
  };

  const handleSave = () => {
    if (busy || rows.length === 0) {
      return;
    }

    const inputs: CreateTaskInput[] = [];
    const unsendable: Record<string, Record<string, string>> = {};
    for (const row of rows) {
      const input = toCreateInput(row);
      if (input === null) {
        unsendable[row.key] = { [ROW_FIELD_ERROR_KEYS.due]: INVALID_DUE };
      } else {
        inputs.push(input);
      }
    }

    // Nothing is sent while a row can't be: the batch is all-or-nothing on the
    // server too, and dropping the bad row would silently save the rest.
    if (Object.keys(unsendable).length > 0) {
      onStateChange((current) => ({
        ...current,
        error: null,
        rowErrors: unsendable,
      }));
      return;
    }

    // Snapshotted before the request, in submission order: the server names the
    // items it refused by index, and this is what turns those indexes back into
    // rows. Every control is disabled meanwhile, so the two cannot drift.
    const submittedKeys = rows.map((row) => row.key);

    onStateChange((current) => ({
      ...current,
      saving: true,
      error: null,
      rowErrors: {},
    }));

    void bulkCreateTasks({ tasks: inputs })
      .then(() => {
        // Released here as well as by the shell's own clearing, which is what
        // actually empties this screen: nothing is in flight any more either
        // way, and a parent that kept the rows must not keep them frozen.
        onStateChange((current) => ({ ...current, saving: false }));
        onSaved();
      })
      .catch((caught: unknown) => {
        const fields =
          caught instanceof ApiRequestError ? caught.body.fields : undefined;
        if (fields === undefined) {
          onStateChange((current) => ({
            ...current,
            saving: false,
            error: requestErrorCopy(caught, SAVE_RATE_LIMITED, SAVE_FAILED),
          }));
          return;
        }

        const { byIndex, banner } = parseBulkFieldErrors(fields);
        const marked: Record<string, Record<string, string>> = {};
        let unmapped = banner;
        for (const [index, messages] of Object.entries(byIndex)) {
          const key = submittedKeys[Number(index)];
          if (key === undefined) {
            // An index past the batch that was sent: nothing on screen to mark.
            unmapped ??= BULK_UNMAPPED_ERROR;
            continue;
          }
          marked[key] = messages;
        }

        onStateChange((current) => ({
          ...current,
          saving: false,
          rowErrors: marked,
          // A 400 that marked no row still has to say something, or the save
          // would look like it simply did nothing.
          error:
            Object.keys(marked).length === 0
              ? (unmapped ?? SAVE_FAILED)
              : (unmapped ?? null),
        }));
      });
  };

  const handleRowChange = (
    key: string,
    field: ParsedRowField,
    value: string,
  ) => {
    const errorKey = ROW_FIELD_ERROR_KEYS[field];
    onStateChange((current) => ({
      ...current,
      rows: current.rows.map((row) =>
        row.key === key ? { ...row, [field]: value } : row,
      ),
      // The message described the value the user is now replacing.
      rowErrors: withoutFieldError(current.rowErrors, key, errorKey),
    }));
  };

  const handleRowDelete = (key: string) => {
    onStateChange((current) => ({
      ...current,
      rows: current.rows.filter((row) => row.key !== key),
      rowErrors: withoutRowErrors(current.rowErrors, key),
    }));
  };

  const handleRowAdd = () => {
    // Computed before the updater for the same reason as the parse above:
    // `emptyRow` mints a key too, and the updater must stay pure.
    const row = emptyRow();
    onStateChange((current) => ({
      ...current,
      rows: [...current.rows, row],
      // The notice described a parse, and the user is past it now.
      nothingParsed: false,
    }));
  };

  return (
    <div className="mx-auto max-w-3xl">
      <h2 className="text-lg font-semibold text-slate-900">Capture</h2>
      <p className="mt-1 text-sm text-slate-600">
        Everything on your mind, in one go — tidy it up after.
      </p>

      <div className="mt-6 rounded-md border border-slate-200 bg-white p-4">
        <label
          htmlFor={`${fieldId}-text`}
          className="block text-sm font-medium text-slate-700"
        >
          Brain dump
        </label>
        {/* No `maxLength`: a pasted morning should land in full and be trimmed
            on purpose, rather than being silently cut off at the cap. */}
        <textarea
          id={`${fieldId}-text`}
          rows={8}
          value={text}
          onChange={(event) => {
            onStateChange((current) => ({
              ...current,
              text: event.target.value,
            }));
          }}
          placeholder="Ship the invoice by Friday, call the landlord, 30 min on the deck…"
          disabled={busy}
          aria-invalid={overCap}
          aria-describedby={
            overCap ? `${fieldId}-count ${fieldId}-cap` : `${fieldId}-count`
          }
          className="mt-1 w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 disabled:cursor-not-allowed disabled:opacity-60 aria-[invalid=true]:border-amber-600"
        />
        {/* Not a live region: announcing a running count on every keystroke
            would drown out the typing. The cap itself does get announced, by
            the alert below. */}
        <p
          id={`${fieldId}-count`}
          className={
            overCap
              ? "mt-1 text-xs text-amber-800"
              : "mt-1 text-xs text-slate-500"
          }
        >
          {`${length.toLocaleString()} / ${DUMP_MAX_LENGTH.toLocaleString()} characters`}
        </p>
        {overCap ? (
          <p
            id={`${fieldId}-cap`}
            role="alert"
            className={`mt-2 ${ALERT_CLASSES}`}
          >
            {OVER_CAP}
          </p>
        ) : null}

        <button
          ref={parseRef}
          type="button"
          onClick={handleParse}
          disabled={length === 0 || overCap || busy}
          className="mt-3 rounded-md bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-slate-900"
        >
          {parsing ? "Parsing…" : "Parse"}
        </button>

        {/* Rendered unconditionally so the live region exists before it has
            anything to announce: the wait is seconds long and the empty answer
            is easy to miss. */}
        <div role="status">
          {parsing ? (
            <p className="mt-2 text-sm text-slate-600">{PARSING_NOTICE}</p>
          ) : null}
          {!parsing && nothingParsed ? (
            <p className={`mt-3 ${NOTICE_CLASSES}`}>{NOTHING_PARSED}</p>
          ) : null}
        </div>
      </div>

      {error !== null ? (
        <p role="alert" className={`mt-4 ${ALERT_CLASSES}`}>
          {error}
        </p>
      ) : null}

      {/* Stays once a parse has landed, rows or no rows: removing the last one
          would otherwise take "Add task" with it, and putting a row back would
          cost another Claude call. */}
      {rows.length > 0 || hasParsed ? (
        <section aria-labelledby={`${fieldId}-review`} className="mt-6">
          <h3
            id={`${fieldId}-review`}
            className="text-sm font-semibold text-slate-900"
          >
            Review{" "}
            <span className="font-normal text-slate-500">({rows.length})</span>
          </h3>
          <p className="mt-1 text-sm text-slate-600">
            Fix anything the parse got wrong, then save them all at once.
          </p>

          <ParsedTaskTable
            rows={rows}
            rowErrors={rowErrors}
            busy={busy}
            onChange={handleRowChange}
            onDelete={handleRowDelete}
            onAdd={handleRowAdd}
          />

          <button
            ref={saveRef}
            type="button"
            onClick={handleSave}
            disabled={busy || rows.length === 0}
            className="mt-4 block rounded-md bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-slate-900"
          >
            {saving
              ? "Saving…"
              : rows.length === 1
                ? "Save 1 task"
                : `Save ${String(rows.length)} tasks`}
          </button>
        </section>
      ) : null}
    </div>
  );
}
