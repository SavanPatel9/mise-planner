// What the two modules that call the Claude API share — `services/claudeParser.ts`
// (the brain dump) and `services/dayNarrative.ts` (the day's write-up): the one
// client, the one model, and the one classification of a failed call. Lifted
// out of the parser unchanged so the second caller reuses it rather than
// restating it.
//
// Everything either caller sends or gets back is user content, so nothing here
// logs, and the only things ever interpolated into an error message are a
// failing class's name and HTTP status (see `upstreamLabel`) — never an
// error's message, body, or headers.
import Anthropic from "@anthropic-ai/sdk";

import { requireEnv } from "../env.js";
import { AppError } from "../errors.js";

/**
 * Thinking is on by default on this model, so no `thinking` param is sent.
 * One constant for both callers, so they cannot drift onto different models.
 */
export const MODEL = "claude-opus-5";

/** The one stop reason that means no output was produced on purpose. */
export const REFUSAL = "refusal" satisfies Anthropic.Messages.StopReason;

/**
 * Retry-flavoured, because a rate limit clears on its own. Only ever logged by
 * the error handler, never answered with: a 5xx body is the reason phrase.
 */
const BUSY_MESSAGE = "Claude is busy right now — try again in a moment.";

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

/**
 * `new Anthropic()` would find `ANTHROPIC_API_KEY` on its own, but reading it
 * through `requireEnv` makes a missing or blank key a boot-time failure that
 * names the var, rather than a 401 on the first brain dump. Constructed once,
 * here, for both callers.
 */
export const anthropic = new Anthropic({
  apiKey: requireEnv("ANTHROPIC_API_KEY"),
});

/**
 * The `AppError` a failed Claude call becomes — the whole of the failure
 * classification, in one place so both callers answer an upstream failure with
 * the same statuses. `failed` builds the caller's own generic message around
 * the label; it is handed nothing but that label.
 */
export function upstreamFailure(
  err: unknown,
  failed: (upstream: string) => string,
): AppError {
  // Returned as-is: an `AppError` raised inside the caller's own `try` is
  // already the generic error, and rewrapping would lose nothing but say
  // nothing either.
  if (err instanceof AppError) {
    return err;
  }

  // `RateLimitError` first — it is an `APIError` subclass, and the only one
  // worth telling the user to retry. Matched on the class, never on message
  // text, which belongs to the API and can change under us.
  if (err instanceof Anthropic.RateLimitError) {
    return new AppError(503, BUSY_MESSAGE);
  }

  // Everything else collapses to one error: an `APIError` of any other
  // status, the `AnthropicError` the SDK throws when the response fails
  // schema validation, a transport failure, a bug. None of them has a
  // message that may leave this module, and the caller's recourse is the
  // same for all of them — only the label says which one it was.
  return new AppError(502, failed(upstreamLabel(err)));
}
