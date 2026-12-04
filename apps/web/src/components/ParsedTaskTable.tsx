import { useId } from "react";

import {
  ROW_FIELD_ERROR_KEYS,
  type ParsedRow,
  type ParsedRowField,
} from "./parsedTaskRows";

interface ParsedTaskTableProps {
  rows: readonly ParsedRow[];
  /**
   * Row key → field key → message, keyed by row rather than by position: the
   * server numbers the items it refused, and the screen above translates those
   * numbers back into the keys of the rows it submitted.
   */
  rowErrors: Record<string, Record<string, string>>;
  /** True while the save is in flight: every control sits still. */
  busy: boolean;
  onChange: (key: string, field: ParsedRowField, value: string) => void;
  onDelete: (key: string) => void;
  onAdd: () => void;
}

// The same three class strings as `TaskRow`'s editor, so a parsed row and a
// task row read as the same kind of form. `FIELD_INPUT_CLASSES` adds the create
// form's invalid border, which this table needs and that editor — whose only
// field error is the due date — does not.
const FIELD_LABEL_CLASSES = "block text-xs font-medium text-slate-700";
const FIELD_INPUT_CLASSES =
  "mt-0.5 w-full rounded-md border border-slate-300 bg-white px-2 py-1 text-sm text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 disabled:cursor-not-allowed disabled:opacity-60 aria-[invalid=true]:border-amber-600";
const ACTION_BUTTON_CLASSES =
  "rounded-md border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-transparent";

/** The per-field message, in the markup the create form uses for its own. */
function FieldError({ id, message }: { id: string; message: string }) {
  return (
    <p id={id} role="alert" className="mt-1 text-xs text-amber-800">
      {message}
    </p>
  );
}

/**
 * The brain-dump preview: one always-editable row per parsed task, plus a blank
 * one on request. Holds no state and saves nothing — every keystroke and every
 * removal goes up through the callbacks, where the draft lives, so this renders
 * exactly the rows it was handed.
 *
 * Every control carries its row in its accessible name: several rows offer the
 * same five fields and the same Remove button at once, and N inputs all called
 * "Title" are indistinguishable to a screen-reader user. The visible label is
 * still the start of each name, so saying it aloud still names the field.
 */
export function ParsedTaskTable({
  rows,
  rowErrors,
  busy,
  onChange,
  onDelete,
  onAdd,
}: ParsedTaskTableProps) {
  const fieldId = useId();

  return (
    <>
      {rows.length > 0 ? (
        <ul className="mt-4 divide-y divide-slate-100 rounded-md border border-slate-200 bg-white">
          {rows.map((row, index) => {
            const errors = rowErrors[row.key] ?? {};
            const titleError = errors[ROW_FIELD_ERROR_KEYS.title];
            const projectError = errors[ROW_FIELD_ERROR_KEYS.project];
            const estimateError = errors[ROW_FIELD_ERROR_KEYS.estimate];
            const priorityError = errors[ROW_FIELD_ERROR_KEYS.priority];
            const dueError = errors[ROW_FIELD_ERROR_KEYS.due];
            /** "task 3" — the row's name for a screen reader, 1-based. */
            const position = `task ${String(index + 1)}`;
            const idFor = (field: ParsedRowField) =>
              `${fieldId}-${row.key}-${field}`;

            return (
              <li key={row.key} className="flex items-start gap-3 px-4 py-3">
                <div className="min-w-0 flex-1">
                  <label
                    htmlFor={idFor("title")}
                    className={FIELD_LABEL_CLASSES}
                  >
                    Title
                  </label>
                  <input
                    id={idFor("title")}
                    type="text"
                    value={row.title}
                    onChange={(event) => {
                      onChange(row.key, "title", event.target.value);
                    }}
                    disabled={busy}
                    aria-label={`Title, ${position}`}
                    aria-invalid={titleError !== undefined}
                    aria-describedby={
                      titleError !== undefined
                        ? `${idFor("title")}-error`
                        : undefined
                    }
                    className={FIELD_INPUT_CLASSES}
                  />
                  {titleError !== undefined ? (
                    <FieldError
                      id={`${idFor("title")}-error`}
                      message={titleError}
                    />
                  ) : null}

                  <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
                    <div>
                      <label
                        htmlFor={idFor("project")}
                        className={FIELD_LABEL_CLASSES}
                      >
                        Project
                      </label>
                      <input
                        id={idFor("project")}
                        type="text"
                        value={row.project}
                        onChange={(event) => {
                          onChange(row.key, "project", event.target.value);
                        }}
                        disabled={busy}
                        aria-label={`Project, ${position}`}
                        aria-invalid={projectError !== undefined}
                        aria-describedby={
                          projectError !== undefined
                            ? `${idFor("project")}-error`
                            : undefined
                        }
                        className={FIELD_INPUT_CLASSES}
                      />
                      {projectError !== undefined ? (
                        <FieldError
                          id={`${idFor("project")}-error`}
                          message={projectError}
                        />
                      ) : null}
                    </div>
                    <div>
                      <label
                        htmlFor={idFor("estimate")}
                        className={FIELD_LABEL_CLASSES}
                      >
                        Estimate (min)
                      </label>
                      <input
                        id={idFor("estimate")}
                        type="number"
                        min={1}
                        value={row.estimate}
                        onChange={(event) => {
                          onChange(row.key, "estimate", event.target.value);
                        }}
                        disabled={busy}
                        aria-label={`Estimate (min), ${position}`}
                        aria-invalid={estimateError !== undefined}
                        aria-describedby={
                          estimateError !== undefined
                            ? `${idFor("estimate")}-error`
                            : undefined
                        }
                        className={FIELD_INPUT_CLASSES}
                      />
                      {estimateError !== undefined ? (
                        <FieldError
                          id={`${idFor("estimate")}-error`}
                          message={estimateError}
                        />
                      ) : null}
                    </div>
                    <div>
                      <label
                        htmlFor={idFor("priority")}
                        className={FIELD_LABEL_CLASSES}
                      >
                        Priority
                      </label>
                      <select
                        id={idFor("priority")}
                        value={row.priority}
                        onChange={(event) => {
                          onChange(row.key, "priority", event.target.value);
                        }}
                        disabled={busy}
                        aria-label={`Priority, ${position}`}
                        aria-invalid={priorityError !== undefined}
                        aria-describedby={
                          priorityError !== undefined
                            ? `${idFor("priority")}-error`
                            : undefined
                        }
                        className={FIELD_INPUT_CLASSES}
                      >
                        <option value="1">1 — high</option>
                        <option value="2">2 — normal</option>
                        <option value="3">3 — low</option>
                      </select>
                      {priorityError !== undefined ? (
                        <FieldError
                          id={`${idFor("priority")}-error`}
                          message={priorityError}
                        />
                      ) : null}
                    </div>
                    <div>
                      <label
                        htmlFor={idFor("due")}
                        className={FIELD_LABEL_CLASSES}
                      >
                        Due
                      </label>
                      <input
                        id={idFor("due")}
                        type="datetime-local"
                        value={row.due}
                        onChange={(event) => {
                          onChange(row.key, "due", event.target.value);
                        }}
                        disabled={busy}
                        aria-label={`Due, ${position}`}
                        aria-invalid={dueError !== undefined}
                        aria-describedby={
                          dueError !== undefined
                            ? `${idFor("due")}-error`
                            : undefined
                        }
                        className={FIELD_INPUT_CLASSES}
                      />
                      {dueError !== undefined ? (
                        <FieldError
                          id={`${idFor("due")}-error`}
                          message={dueError}
                        />
                      ) : null}
                    </div>
                  </div>
                </div>

                {/* Named by position, not by title: the title is the field
                    being edited here, and an untitled row would leave this
                    button with no name at all. */}
                <button
                  type="button"
                  onClick={() => {
                    onDelete(row.key);
                  }}
                  disabled={busy}
                  aria-label={`Remove ${position}`}
                  className={`mt-5 shrink-0 ${ACTION_BUTTON_CLASSES}`}
                >
                  Remove
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}

      <button
        type="button"
        onClick={onAdd}
        disabled={busy}
        className={`mt-3 ${ACTION_BUTTON_CLASSES}`}
      >
        Add task
      </button>
    </>
  );
}
