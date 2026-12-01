// Request validation for the brain-dump endpoint. `.strictObject` as
// everywhere, so an unknown field is a 400 rather than a silently-dropped typo
// — and here that also keeps a client from naming the `timezone` or the clock
// the prompt is built from; both are server-side. The `AssertAssignable` guard
// at the bottom is the compile-time half of the contract, exactly as in
// `settings.schema.ts`.
import type { ParseDumpInput } from "@mise/shared";
import { z } from "zod";

/**
 * Characters of dump accepted in one request. Generous for a morning's prose
 * (roughly 1,500 words) and well inside the parser's token budget, so the cap
 * that refuses a pasted document is this 400 rather than a `max_tokens`
 * truncation that costs a Claude call to discover.
 */
const DUMP_MAX_LENGTH = 10_000;

/**
 * Trimmed first, then required non-empty, as in `tasks.schema.ts`: a
 * whitespace-only dump is nothing to parse, and sending it to Claude would buy
 * an empty task list at the price of a request.
 */
export const parseDumpSchema = z.strictObject({
  text: z.string().trim().min(1).max(DUMP_MAX_LENGTH),
});

export type ParseDumpRequest = z.infer<typeof parseDumpSchema>;

/** See the note on `AssertAssignable` in `tasks.schema.ts`. */
type AssertAssignable<T extends U, U> = T;

export type _ParseDumpDriftGuard = [
  AssertAssignable<ParseDumpRequest, ParseDumpInput>,
  AssertAssignable<ParseDumpInput, ParseDumpRequest>,
  AssertAssignable<keyof ParseDumpRequest, keyof ParseDumpInput>,
  AssertAssignable<keyof ParseDumpInput, keyof ParseDumpRequest>,
];
