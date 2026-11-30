// Brain-dump parsing — the only module that sends user prose to the Claude API.
// The dump, the prompt built around it, and every task parsed back out are user
// content under the same rule as OAuth tokens, so nothing in this module logs:
// no `console.*`, and no thrown error carries a `cause`, because an SDK error's
// message can quote the response body it failed on. The error handler logs the
// message of any 5xx `AppError`, so a message is only safe if it cannot have
// been built out of the dump: the messages below are fixed constants, and the
// only thing ever interpolated into one is a failing class's name and HTTP
// status (see `upstreamLabel`), never an error's message, body, or headers.
import Anthropic from "@anthropic-ai/sdk";
import type { AutoParseableOutputFormat } from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import type { ParsedTask } from "@mise/shared";
import { z } from "zod";

import { requireEnv } from "../env.js";
import { AppError } from "../errors.js";

/** Thinking is on by default on this model, so no `thinking` param is sent. */
const MODEL = "claude-opus-5";

/**
 * Thinking tokens count toward `max_tokens`, so this budget covers the model's
 * reasoning *and* the output: enough for a medium-effort pass over a long dump
 * plus a full 50-task list. Too low a cap does not error — it truncates, which
 * arrives here as a `max_tokens` stop and a null `parsed_output`.
 */
const MAX_TOKENS = 16384;

/**
 * Upper bound on tasks from one dump — a longer list is a runaway parse, not a
 * morning's work. Enforced by the schema, so an over-long list fails validation
 * rather than arriving truncated.
 */
const MAX_TASKS = 50;

/**
 * Deliberately not `low`: splitting prose into tasks and resolving relative
 * deadlines is the whole job. No `temperature`/`top_p` — this model rejects
 * both with a 400.
 */
const EFFORT = "medium";

/** The one stop reason that means no output was produced on purpose. */
const REFUSAL = "refusal" satisfies Anthropic.Messages.StopReason;

/**
 * Retry-flavoured, because a rate limit clears on its own. Only ever logged by
 * the error handler, never answered with: a 5xx body is the reason phrase.
 */
const BUSY_MESSAGE = "Claude is busy right now — try again in a moment.";

/** Every other failure, including a refusal and a malformed response. */
const FAILED_MESSAGE = "Could not parse your brain dump. Try again.";

/**
 * The generic failure logs a bracketed suffix naming *which* failure it was, so
 * a bad key, a renamed model, and a schema regression are not one indivisible
 * log line. Every suffix is a fixed string or built from `upstreamLabel`.
 */
function failedMessage(upstream: string): string {
  return `${FAILED_MESSAGE} [upstream: ${upstream}]`;
}

/** Used for a throw that is not an `Error`, and for an unrecognizable name. */
const UNKNOWN_UPSTREAM = "unknown";

/** Anything the SDK declares as a class; anything else is not from the SDK. */
const CLASS_NAME = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;

/**
 * The upstream failure's class name, plus its HTTP status when it reports one.
 * Those two and nothing else: a class name is written in the SDK's source and a
 * status is a number, so neither can have been built out of the dump, while the
 * error's `message`, `error` body, and headers all can — `NotFoundError 404`
 * names a renamed model without quoting a syllable of user content.
 */
function upstreamLabel(err: unknown): string {
  if (!(err instanceof Error)) {
    return UNKNOWN_UPSTREAM;
  }

  const name = CLASS_NAME.test(err.constructor.name)
    ? err.constructor.name
    : UNKNOWN_UPSTREAM;

  // `undefined` on an `APIConnectionError`, which never got a response.
  return err instanceof Anthropic.APIError && typeof err.status === "number"
    ? `${name} ${String(err.status)}`
    : name;
}

// Bounds mirror `createTaskSchema` in `routes/tasks.schema.ts` field for field,
// so a row that validates here is a row the bulk-create route will accept —
// `int32` rather than `int` because the column is a Postgres int4, and the
// default `z.iso.datetime()` options accept only the `Z` form `dueAt` leaves
// the API in. Nullable, not optional: the model must answer for every field,
// and `null` is how it says "nothing in the dump" (see `ParsedTask`).
const parsedTaskSchema = z.strictObject({
  title: z.string().trim().min(1).max(500),
  project: z.string().trim().min(1).max(200).nullable(),
  estimateMin: z.int32().positive().nullable(),
  priority: z.int().min(1).max(3),
  dueAt: z.iso.datetime().nullable(),
});

/**
 * An object root rather than a bare array: structured output is a JSON Schema
 * for one value, and the object leaves room for a sibling field later without
 * changing the shape the model answers in.
 */
const parsedDumpSchema = z.strictObject({
  tasks: z.array(parsedTaskSchema).max(MAX_TASKS),
});

type ParsedDump = z.infer<typeof parsedDumpSchema>;

/**
 * Converted to JSON Schema once at import, not per request. The SDK carries the
 * schema to the API *and* re-validates the response against this same Zod
 * object, so `parsed_output` is already checked by the time it is read below.
 * Constraints JSON Schema cannot express for a given type — `maxItems` on the
 * array, the `int32` ceiling — are folded into the schema's `description` by
 * the SDK, where the model still reads them, and enforced for real by that
 * second validation pass.
 */
const OUTPUT_FORMAT: AutoParseableOutputFormat<ParsedDump> =
  zodOutputFormat(parsedDumpSchema);

/** The one request this module issues, spelled out so its type can be checked. */
interface ParseRequest {
  model: typeof MODEL;
  max_tokens: typeof MAX_TOKENS;
  output_config: {
    effort: typeof EFFORT;
    format: AutoParseableOutputFormat<ParsedDump>;
  };
  system: string;
  messages: [{ role: "user"; content: string }];
}

/**
 * Compile-time check that the request above is a legal non-streaming message
 * create — the `satisfies` operator needs a value, and this type erases.
 */
type AssertAssignable<T extends U, U> = T;
export type _ParseRequestGuard = AssertAssignable<
  ParseRequest,
  Anthropic.Messages.MessageCreateParamsNonStreaming
>;

/** The two response fields this module reads. */
interface ParseResponse {
  stop_reason: Anthropic.Messages.StopReason | null;
  parsed_output: ParsedDump | null;
}

/**
 * The slice of the Anthropic client used here, narrowed to the single call this
 * module makes so a test can pass a double instead of reaching the API — the
 * same shape `IntegrationClient` in `services/integrations.ts` takes.
 */
export interface ParserClient {
  messages: {
    parse: (params: ParseRequest) => Promise<ParseResponse>;
  };
}

/**
 * `new Anthropic()` would find `ANTHROPIC_API_KEY` on its own, but reading it
 * through `requireEnv` makes a missing or blank key a boot-time failure that
 * names the var, rather than a 401 on the first brain dump.
 */
const defaultClient: ParserClient = new Anthropic({
  apiKey: requireEnv("ANTHROPIC_API_KEY"),
});

/**
 * The instructions, built per request because they carry the clock the model
 * resolves "by Friday" against. No part of the dump reaches this string — it
 * goes in the user message, where the model can't mistake it for an
 * instruction.
 */
function buildSystemPrompt(now: Date, timezone: string): string {
  return [
    "You turn a morning brain dump into a list of discrete, actionable tasks.",
    "",
    `The current time is ${now.toISOString()} and the user's time zone is ${timezone}.`,
    "Resolve every relative deadline against that clock, in that time zone:",
    '"tomorrow morning" and "by Friday" are deadlines; emit them as `dueAt`.',
    "",
    "Rules:",
    "- One task per thing the user has to do. Split a sentence that names two",
    "  separate pieces of work; keep one that names a single piece together.",
    `- At most ${String(MAX_TASKS)} tasks. If the dump holds more, keep the most important.`,
    "- `title`: short and imperative, under 500 characters. Never empty.",
    "- `project`: the named project or area this belongs to, under 200",
    "  characters, only if the dump names one.",
    "- `estimateMin`: whole minutes of work, only if the dump states or clearly",
    "  implies a duration.",
    "- `priority`: 1 (highest) to 3 (lowest). Use 2 unless the dump signals",
    "  urgency or explicitly deprioritizes the task.",
    "- `dueAt`: ISO 8601 date-time in UTC, ending in Z, only if the dump gives a",
    "  deadline.",
    "",
    "Infer conservatively. Use null for `project`, `estimateMin`, and `dueAt`",
    "whenever the dump does not support a value — a null is always better than",
    "a guess. Do not invent tasks the user did not mention.",
  ].join("\n");
}

/**
 * Parses a brain dump into preview rows. Nothing is saved here: the result is
 * what the user edits and confirms before any task row exists.
 *
 * Throws an `AppError` for every failure mode — a refusal, a rate limit, an API
 * error, a response that doesn't validate — so no caller has to know this talks
 * to Claude at all.
 */
export async function parseBrainDump(
  input: { text: string; now: Date; timezone: string },
  client: ParserClient = defaultClient,
): Promise<ParsedTask[]> {
  // Outside the try: an invalid `now` throws a `RangeError` from
  // `toISOString`, and that is a caller's bug, not a failed parse — it should
  // surface as a 500 rather than be folded into the generic error below.
  const system = buildSystemPrompt(input.now, input.timezone);

  try {
    const message = await client.messages.parse({
      model: MODEL,
      max_tokens: MAX_TOKENS,
      output_config: { effort: EFFORT, format: OUTPUT_FORMAT },
      system,
      messages: [{ role: "user", content: input.text }],
    });

    // Checked before the output: a refusal carries no parsed content, and the
    // reason it refused is not something to hand back or log.
    if (message.stop_reason === REFUSAL) {
      throw new AppError(502, failedMessage(REFUSAL));
    }

    // Null when the response held no text block to parse at all — a
    // `max_tokens` truncation, say. A response that parsed but failed
    // validation never gets here; the SDK throws on it, and the catch below
    // folds that into the same generic error.
    if (message.parsed_output === null) {
      throw new AppError(502, failedMessage("no parsed output"));
    }

    return message.parsed_output.tasks.map((task) => ({
      title: task.title,
      project: task.project,
      estimateMin: task.estimateMin,
      priority: task.priority,
      dueAt: task.dueAt,
    }));
  } catch (err) {
    // Re-thrown as-is: the two above are already the generic error, and
    // rewrapping would lose nothing but say nothing either.
    if (err instanceof AppError) {
      throw err;
    }

    // `RateLimitError` first — it is an `APIError` subclass, and the only one
    // worth telling the user to retry. Matched on the class, never on message
    // text, which belongs to the API and can change under us.
    if (err instanceof Anthropic.RateLimitError) {
      throw new AppError(503, BUSY_MESSAGE);
    }

    // Everything else collapses to one error: an `APIError` of any other
    // status, the `AnthropicError` the SDK throws when the response fails
    // schema validation, a transport failure, a bug. None of them has a
    // message that may leave this module, and the caller's recourse is the
    // same for all of them — only the label says which one it was.
    throw new AppError(502, failedMessage(upstreamLabel(err)));
  }
}
