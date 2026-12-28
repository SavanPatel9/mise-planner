// Lazy day rollover — the only module that advances `User.lastRolloverOn` or
// bumps `Task.deferCount`. Nothing schedules it: the first authenticated
// request of a new local day carries it (see `middleware/rollover.ts`), which
// is what "lazy" means here, and is also why a day the app was never opened
// leaves no trace. A week away costs one increment, not seven.
//
// Every statement carries the user: the zone read and the claim are keyed by
// `id`, the task update by `userId`, same rule as `services/tasks.ts`.
//
// The claim is also where an abandoned session is closed, so it cannot stay
// open into the new day. How a session is closed is `services/sessions.ts`'s
// to know; this module only decides when, and where the day begins.
import { prisma } from "@mise/db";
import type { TaskStatus } from "@mise/shared";

import {
  localDay,
  localDayStart,
  resolvableZoneOrDefault,
} from "../timezone.js";
import {
  closeStaleSessions,
  type StaleSessionTransactionClient,
} from "./sessions.js";

/**
 * The statuses a rollover defers — the unfinished ones. `DONE` and `DROPPED`
 * are settled and keep the `deferCount` they ended with.
 */
const UNFINISHED_STATUSES = ["TODO", "IN_PROGRESS"] satisfies TaskStatus[];

interface FindTimeZoneArgs {
  where: { id: string };
  select: { timezone: true };
}

interface ClaimDayArgs {
  where: {
    id: string;
    AND: [{ OR: [{ lastRolloverOn: null }, { lastRolloverOn: { lt: Date } }] }];
  };
  data: { lastRolloverOn: Date };
}

/**
 * The re-anchor a timezone change issues (`reanchorRolloverToZone`): the same
 * conditional shape as the claim, minus its `null` arm — a user who has never
 * rolled has nothing to re-anchor.
 */
interface ReanchorDayArgs {
  where: { id: string; lastRolloverOn: { lt: Date } };
  data: { lastRolloverOn: Date };
}

/** The one statement `reanchorRolloverToZone` issues. */
export interface RolloverReanchorClient {
  user: {
    updateMany: (args: ReanchorDayArgs) => Promise<{ count: number }>;
  };
}

interface DeferTasksArgs {
  where: { userId: string; status: { in: typeof UNFINISHED_STATUSES } };
  data: { deferCount: { increment: number } };
}

/**
 * The statements the rollover issues, all inside its transaction: its own
 * three, plus the four the stale-session close brings with it (see
 * `StaleSessionTransactionClient`). Narrowed as in `services/tasks.ts` so a
 * test can inject a double — an interactive transaction double is just
 * `$transaction: (run) => run(txDouble)`.
 */
export interface RolloverTransactionClient extends StaleSessionTransactionClient {
  user: {
    findUnique: (
      args: FindTimeZoneArgs,
    ) => Promise<{ timezone: string } | null>;
    updateMany: (args: ClaimDayArgs) => Promise<{ count: number }>;
  };
  task: {
    updateMany: (args: DeferTasksArgs) => Promise<{ count: number }>;
  };
}

export interface RolloverClient {
  $transaction: <T>(
    run: (tx: RolloverTransactionClient) => Promise<T>,
  ) => Promise<T>;
}

/**
 * Rolls this user's unfinished tasks into the current local day, once.
 *
 * "Local" is the user's own `timezone` column, read inside the same transaction
 * as the claim so the day the claim writes is the day that zone was measured
 * in. A user row that is gone claims nothing: there is no zone to measure a day
 * in, and the session it came from is about to be useless anyway.
 *
 * The write order is the point. `updateMany` on the user row is the claim: its
 * `where` only matches while `lastRolloverOn` is still behind today, so under
 * READ COMMITTED a second concurrent request blocks on that row, re-reads the
 * committed value, and matches nothing — a count of 0 means someone else is
 * doing (or already did) today's rollover, and the tasks are left alone. Only
 * the request that moved the date increments, so two requests racing on the
 * first page load cannot double-count.
 *
 * The increment is a fixed 1 regardless of how many days elapsed: `deferCount`
 * answers "how many days did I push this?", and days the app was never opened
 * were never a day I pushed it.
 *
 * The same winning request closes any session abandoned before the day began
 * (`closeStaleSessions`), after the increment and inside the same transaction.
 * A throw from it therefore takes the claim and the increment back with it,
 * and the next request retries all three.
 *
 * Resolves to whether this call won the claim, once the transaction has
 * committed — what lets the caller hang once-a-day housekeeping on it without
 * that work joining the transaction (see `middleware/rollover.ts`).
 */
export async function rolloverIfNeeded(
  userId: string,
  now: Date,
  client: RolloverClient = prisma,
): Promise<boolean> {
  return client.$transaction(async (tx) => {
    const user = await tx.user.findUnique({
      where: { id: userId },
      select: { timezone: true },
    });
    if (user === null) {
      return false;
    }

    // Resolved once, so the claim's day and the day's start are measured in
    // the same zone and an unusable stored one costs a single log line — a day
    // measured in UTC rather than every authenticated request failing (see
    // `resolvableZoneOrDefault`).
    const zone = resolvableZoneOrDefault(user.timezone);
    const today = localDay(now, zone);

    const { count } = await tx.user.updateMany({
      where: {
        id: userId,
        AND: [
          { OR: [{ lastRolloverOn: null }, { lastRolloverOn: { lt: today } }] },
        ],
      },
      data: { lastRolloverOn: today },
    });
    if (count === 0) {
      return false;
    }

    await tx.task.updateMany({
      where: { userId, status: { in: UNFINISHED_STATUSES } },
      data: { deferCount: { increment: 1 } },
    });

    await closeStaleSessions(tx, userId, localDayStart(today, zone), now);

    return true;
  });
}

/**
 * Re-anchors `lastRolloverOn` for a user whose `timezone` is being changed to
 * `timeZone`: the local day `now` falls on in the *new* zone counts as already
 * rolled. Every writer of `User.timezone` calls this in the transaction that
 * writes a different zone (`services/settings.ts`), and only then — a write of
 * the zone already stored must not touch the date.
 *
 * Without it, a move east after today's rollover can put the local day on
 * tomorrow's date within the hour: the claim in `rolloverIfNeeded` would match
 * again and `deferCount` would be incremented twice for one day of not doing
 * the task (and the stale-session close re-run with it).
 *
 * One conditional statement, the claim's own shape: `lt` only ever moves the
 * date forward, so a move west leaves it where it was, and it does not match
 * a `null` — a user who has never rolled still gets their first rollover.
 *
 * The west case is accepted, not fixed. After an east move has anchored the
 * date on (new-zone) tomorrow, moving back west leaves that anchor in place,
 * so the day it names is already claimed when the western clock reaches it:
 * that one day's rollover is skipped, or — seen from the other side — arrives
 * a day late. The cost is one missing `deferCount` increment for a user who
 * crossed zones twice inside a day, which is cheaper than any rule that could
 * move the date backwards and so re-open a day already counted.
 */
export async function reanchorRolloverToZone(
  tx: RolloverReanchorClient,
  userId: string,
  timeZone: string,
  now: Date,
): Promise<void> {
  const today = localDay(now, timeZone);

  await tx.user.updateMany({
    where: { id: userId, lastRolloverOn: { lt: today } },
    data: { lastRolloverOn: today },
  });
}
