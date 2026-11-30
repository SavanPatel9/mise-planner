/**
 * The two message boxes the Focus screen and its finish dialog share, so the
 * same line reads the same whether it lands on the page or inside the modal.
 *
 * Its own module rather than either of those files: a non-component export
 * from a `.tsx` component breaks fast refresh, the same reason `timerClock.ts`
 * sits beside `Timer.tsx`.
 */

/** For a line that reports something wrong. */
export const ALERT_CLASSES =
  "rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900";

/** For a line that reports something true rather than something wrong. */
export const NOTICE_CLASSES =
  "rounded-md border border-slate-200 bg-slate-50 p-3 text-sm text-slate-700";
