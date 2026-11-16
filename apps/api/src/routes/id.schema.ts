// The id check every route schema shares: `:id` params and the task ids inside
// a request body are the same question, asked in two places, and this is the one
// answer. Its own module rather than a re-export from `tasks.schema.ts` so
// nothing has to import a task schema to validate an id.
import { z } from "zod";

// Deliberately not `z.cuid()`: all a route needs before it queries is that the
// value *could* be an id, so this checks charset and length only. That is
// enough to keep a path-traversal- or injection-shaped `:id` from reaching the
// database, while staying indifferent to which id format the schema generates
// (cuid today; a later migration to cuid2 or uuid must not have to touch this).
// The bound is generous for the same reason — 25 characters today.
export const idSchema = z.string().regex(/^[a-z0-9-]{1,64}$/i);
