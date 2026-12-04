/**
 * The row model behind the brain-dump preview, and the pure conversions at its
 * two edges: a parsed task in, a bulk-create item out, and the bulk route's
 * per-item `400` split into something the table can point at.
 *
 * Its own module rather than `ParsedTaskTable.tsx`: a non-component export from
 * a `.tsx` component breaks fast refresh, the same reason `timerClock.ts` sits
 * beside `Timer.tsx`. Being plain functions is also what lets the mapping be
 * checked without rendering anything.
 */
import type { CreateTaskInput, ParsedTask } from "@mise/shared";

/**
 * One editable line of the preview. Every field is a string because every field
 * is bound to an input, and `key` is the row's identity: a parsed row has no id
 * yet, and its position is not identity once rows can be added and removed.
 */
export interface ParsedRow {
  key: string;
  title: string;
  project: string;
  estimate: string;
  priority: string;
  due: string;
}

/** The editable fields, which is also what `onChange` can name. */
export type ParsedRowField = Exclude<keyof ParsedRow, "key">;

/**
 * Row field → the key the bulk route's `400` uses for it. Identical except for
 * the two whose input names differ from the payload's, as in `Tasks.tsx`.
 */
export const ROW_FIELD_ERROR_KEYS: Record<ParsedRowField, string> = {
  title: "title",
  project: "project",
  estimate: "estimateMin",
  priority: "priority",
  due: "dueAt",
};

/** The item fields the table has an error slot for; see `parseBulkFieldErrors`. */
const ROW_ERROR_KEYS: readonly string[] = Object.values(ROW_FIELD_ERROR_KEYS);

/**
 * The banner for a refusal the table cannot point at — one naming the
 * validator's root, a row that is not on screen, or a field no input renders.
 * Written here rather than taken from the response: the server's own message is
 * the generic "Validation failed", which tells the user nothing they could act
 * on.
 */
export const BULK_UNMAPPED_ERROR =
  "Couldn't save these tasks. Check the list for anything incomplete and try again.";

/**
 * The server's own ceiling on one batch, mirrored from `BULK_TASKS_MAX` in
 * `apps/api/src/routes/tasks.schema.ts` so this line can name the number.
 */
const BULK_TASKS_MAX = 50;

/**
 * The banner for a refusal naming the `tasks` array itself rather than anything
 * in it: in practice a batch past the cap above, which is the one array rule a
 * full preview can break. It gets its own line because the generic one tells
 * the user to go looking through rows that are all perfectly fine — the list's
 * length is the problem, and shortening it is the fix.
 */
export const BULK_TOO_MANY_ERROR =
  `Couldn't save these tasks: that's more than one batch can hold. ` +
  `Remove rows until there are ${String(BULK_TASKS_MAX)} or fewer, then try again.`;

/** Priority 2, the schema's default, so a hand-added row starts where a parse would. */
const DEFAULT_PRIORITY = "2";

let keySeq = 0;

/** A key no other row holds, for as long as this tab lives. */
function nextKey(): string {
  keySeq += 1;
  return `row-${String(keySeq)}`;
}

/**
 * ISO (UTC) → the local `YYYY-MM-DDTHH:mm` a `datetime-local` input takes.
 * Built by hand because `toISOString` is the wrong zone and there is no native
 * local-ISO formatter. Mirrors `toLocalInputValue` in `TaskRow.tsx`, which
 * cannot export it without breaking that file's fast refresh.
 */
function toLocalInputValue(iso: string): string {
  const date = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}`
  );
}

/** A parsed task as the table's editable strings: a `null` field becomes `""`. */
export function rowFromParsed(parsed: ParsedTask): ParsedRow {
  return {
    key: nextKey(),
    title: parsed.title,
    project: parsed.project ?? "",
    estimate: parsed.estimateMin === null ? "" : String(parsed.estimateMin),
    priority: String(parsed.priority),
    due: parsed.dueAt === null ? "" : toLocalInputValue(parsed.dueAt),
  };
}

/** A blank row, for the table's own "Add task" button. */
export function emptyRow(): ParsedRow {
  return {
    key: nextKey(),
    title: "",
    project: "",
    estimate: "",
    priority: DEFAULT_PRIORITY,
    due: "",
  };
}

/**
 * A row as one item of the bulk payload, or `null` when its `due` is not a real
 * date — the only refusal this side makes, because `toISOString` throws on an
 * out-of-range value a `datetime-local` input can still hand over (or any
 * browser falling back to a plain text field).
 *
 * An empty field is dropped rather than sent as `null`: `project`,
 * `estimateMin`, and `dueAt` are optional on `CreateTaskInput`, not nullable
 * (see the note on `ParsedTask`), so an absent key is the only way to say
 * "nothing here". `title` is always sent, trimmed — it is required there, and
 * what an empty one is worth is the server's call, not this function's.
 */
export function toCreateInput(row: ParsedRow): CreateTaskInput | null {
  const input: CreateTaskInput = { title: row.title.trim() };

  const project = row.project.trim();
  if (project !== "") {
    input.project = project;
  }
  if (row.estimate !== "") {
    input.estimateMin = Number(row.estimate);
  }
  if (row.priority !== "") {
    input.priority = Number(row.priority);
  }
  if (row.due !== "") {
    const parsed = new Date(row.due);
    if (Number.isNaN(parsed.getTime())) {
      return null;
    }
    input.dueAt = parsed.toISOString();
  }

  return input;
}

/** What a bulk `400`'s `fields` record means to the preview table. */
export interface BulkFieldErrors {
  /** Submitted item index → field key → message, for the rows the table can mark. */
  byIndex: Record<number, Record<string, string>>;
  /** Set when anything in the record belongs to no row's input. */
  banner?: string;
}

/**
 * `tasks[12].estimateMin` — zod's own notation for an item's field, dotted by
 * the validate middleware and passed through untouched.
 */
const ITEM_FIELD_PATH = /^tasks\[(\d+)\]\.(\w+)$/;

/**
 * Splits a bulk `400`'s `fields` into per-row messages and, when something in
 * it belongs to no row, one banner line.
 *
 * Only the fields the table renders are filed by row. A message keyed to the
 * validator's root (`_root`), to a path this cannot read, or to an item field
 * with no input — an unknown key the item schema rejected, say — would be
 * invisible if it were filed anyway, so it becomes the banner instead. Same
 * reasoning as `RENDERED_FIELD_KEYS` on the create form. A message keyed to the
 * array itself (`tasks`) gets the banner too, but its own copy: it is about how
 * many rows there are, not about what is in them, and it wins the one slot
 * because it is the only one of the two the user can act on directly.
 */
export function parseBulkFieldErrors(
  fields: Record<string, string>,
): BulkFieldErrors {
  const byIndex: Record<number, Record<string, string>> = {};
  let unmapped = false;
  let arrayLevel = false;

  for (const [path, message] of Object.entries(fields)) {
    const match = ITEM_FIELD_PATH.exec(path);
    const index = match?.[1];
    const field = match?.[2];
    if (
      index === undefined ||
      field === undefined ||
      !ROW_ERROR_KEYS.includes(field)
    ) {
      if (path === "tasks") {
        arrayLevel = true;
      } else {
        unmapped = true;
      }
      continue;
    }

    byIndex[Number(index)] = { ...byIndex[Number(index)], [field]: message };
  }

  if (arrayLevel) {
    return { byIndex, banner: BULK_TOO_MANY_ERROR };
  }

  return unmapped ? { byIndex, banner: BULK_UNMAPPED_ERROR } : { byIndex };
}
