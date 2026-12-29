import type { ActiveSessionDto, MeResponse } from "@mise/shared";
import { useEffect, useRef, useState } from "react";

import { getDumpedToday } from "./api/dump";
import { getActiveSession } from "./api/sessions";
import { AuthProvider } from "./auth/AuthProvider";
import { useAuth } from "./auth/authContext";
import { stripAuthErrorParam } from "./auth/authError";
import { ReviewNudge } from "./components/ReviewNudge";
import { Dump, type DumpState } from "./pages/Dump";
import { Focus } from "./pages/Focus";
import { Plan } from "./pages/Plan";
import { Settings } from "./pages/Settings";
import { SignIn } from "./pages/SignIn";
import { Summary } from "./pages/Summary";
import { Tasks } from "./pages/Tasks";
import { useDetectedTimezone } from "./settings/useDetectedTimezone";

export function App() {
  return (
    <AuthProvider>
      <AuthGate />
    </AuthProvider>
  );
}

/** The three states of `GET /api/me`, and nothing else. */
function AuthGate() {
  const { state, signOut } = useAuth();

  if (state.status === "loading") {
    return (
      <main className="flex min-h-screen items-center justify-center bg-slate-50">
        <div role="status" className="flex items-center gap-3">
          <span
            aria-hidden="true"
            // `motion-reduce:animate-none` leaves the ring itself visible, so
            // the indicator still reads as "busy" without the rotation.
            className="size-6 animate-spin rounded-full border-2 border-slate-300 border-t-slate-700 motion-reduce:animate-none"
          />
          <span className="sr-only">Loading Mise…</span>
        </div>
      </main>
    );
  }

  if (state.status === "signedOut") {
    return <SignIn />;
  }

  return <AppShell user={state.user} onSignOut={signOut} />;
}

/** Which screen the shell is showing. No router: there are six of them. */
type View = "capture" | "plan" | "today" | "focus" | "summary" | "settings";

const VIEW_LABELS: Record<View, string> = {
  capture: "Capture",
  plan: "Plan",
  today: "Today",
  focus: "Focus",
  summary: "Summary",
  settings: "Settings",
};

/**
 * Nav order, which is also tab order: the day's order, so capture comes first
 * and planning second even though the shell opens on the task list — the dump
 * is the morning's first move, the plan is what it turns into, and the list is
 * what you come back to all day.
 */
const VIEWS: readonly View[] = [
  "capture",
  "plan",
  "today",
  "focus",
  "summary",
  "settings",
];

/**
 * A capture screen with nothing in it and nothing in flight: the shell's
 * starting point, and what a save that landed leaves behind.
 */
const EMPTY_DUMP_STATE: DumpState = {
  text: "",
  rows: [],
  parsing: false,
  saving: false,
  error: null,
  nothingParsed: false,
  parsed: false,
  rowErrors: {},
};

/**
 * How long the shell waits for the dumped-today read before opening on the
 * task list anyway: long enough for an ordinary round trip, short enough that
 * a hung request never reads as a blank app.
 */
const OPENING_READ_CAP_MS = 2000;

/**
 * Where "the user already picked a view today" is remembered, so a reload does
 * not send them back to Capture after they skipped it. `sessionStorage`, keyed
 * by the browser's own calendar day, and nothing else: the key is
 * `mise:view-chosen:YYYY-MM-DD` and the value is `"1"`.
 */
function viewChosenKey(): string {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");

  return `mise:view-chosen:${String(now.getFullYear())}-${month}-${day}`;
}

// Both wrapped whole, the `window.sessionStorage` read included: the getter
// itself throws where storage is blocked, and a shell that cannot remember a
// skip is still a working shell.
function hasChosenViewToday(): boolean {
  try {
    return window.sessionStorage.getItem(viewChosenKey()) !== null;
  } catch {
    return false;
  }
}

function rememberViewChosenToday(): void {
  try {
    window.sessionStorage.setItem(viewChosenKey(), "1");
  } catch {
    // Nothing to do: the cost is one more redirect to Capture on a reload.
  }
}

const NAV_BUTTON_CLASSES =
  "rounded-md border px-3 py-1.5 text-sm font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900";
/** The current view is named by `aria-current`; this is the matching styling. */
const NAV_CURRENT_CLASSES = `${NAV_BUTTON_CLASSES} border-slate-900 bg-slate-900 text-white`;
const NAV_OTHER_CLASSES = `${NAV_BUTTON_CLASSES} border-slate-300 text-slate-700 hover:bg-slate-100`;

function AppShell({
  user,
  onSignOut,
}: {
  user: MeResponse;
  onSignOut: () => Promise<boolean>;
}) {
  const [signOutFailed, setSignOutFailed] = useState(false);
  const [signOutPending, setSignOutPending] = useState(false);
  // `null` until the shell knows where to open: Capture on a day with no dump
  // saved yet, the task list otherwise. Held as "no view" rather than started
  // on one, so the list is never rendered and then swapped out. A user who
  // already picked a view today (see `viewChosenKey`) skips the question.
  const [view, setView] = useState<View | null>(() =>
    hasChosenViewToday() ? "today" : null,
  );
  // Whether the user has picked a view on this mount, for the focus effect
  // below: the shell's own opening decision must not move focus, a pick must.
  const userChoseView = useRef(false);
  // The open session lives here rather than in `Focus`: the nav dot needs it
  // while that screen is unmounted, and `Focus` takes it as its initial data
  // so arriving there costs no second read. Kept in step by `Focus` itself —
  // nothing polls, so it changes on this mount and on the user's own actions.
  const [session, setSession] = useState<ActiveSessionDto | null>(null);
  // The capture screen's whole working state lives here for the same reason as
  // the session above: `Dump` unmounts on every view change, and a parse costs
  // a Claude call and several seconds, so a glance at the task list must not
  // throw it away. Nothing clears it but a save that landed. The in-flight
  // flags are part of it so a request outlives that unmount too — otherwise a
  // batch already being saved could be saved again on the way back, and a
  // failure landing meanwhile would be announced to a screen that is gone.
  const [dumpState, setDumpState] = useState<DumpState>(EMPTY_DUMP_STATE);
  const mainRef = useRef<HTMLElement>(null);
  const shownView = useRef<View | null>(null);

  // Runs here rather than in `AuthProvider`: it is signed-in work, and the
  // provider also renders the sign-in screen.
  useDetectedTimezone();

  useEffect(() => {
    // Focus follows the view so the change is perceivable without sight — the
    // landmark's name is read on arrival. Skipped unless the view actually
    // changed, which also keeps StrictMode's second mount pass from pulling
    // focus out of the page on load.
    const previous = shownView.current;
    shownView.current = view;

    // The first view shown is the shell's own opening decision and leaves
    // focus where it was — unless the user picked it themselves before that
    // decision arrived, which is a view change like any other.
    if (previous !== view && (previous !== null || userChoseView.current)) {
      mainRef.current?.focus();
    }
  }, [view]);

  useEffect(() => {
    if (hasChosenViewToday()) {
      return;
    }

    let active = true;
    // Only ever fills in a view that is still undecided, which is the whole
    // precedence rule: a pick made while the read was in flight stands, and
    // of the answer, the failure and the cap, the first to arrive wins — a
    // late answer finds the view set and changes nothing.
    const open = (opening: View) => {
      if (active) {
        setView((current) => current ?? opening);
      }
    };

    const cap = window.setTimeout(() => {
      open("today");
    }, OPENING_READ_CAP_MS);

    void getDumpedToday()
      .then((dumpedToday) => {
        open(dumpedToday ? "today" : "capture");
      })
      // Quiet on purpose: the task list is where the shell always used to
      // open, and the screens report their own failures.
      .catch(() => {
        open("today");
      })
      .finally(() => {
        window.clearTimeout(cap);
      });

    return () => {
      active = false;
      window.clearTimeout(cap);
    };
  }, []);

  useEffect(() => {
    // A forced callback can land a signed-in user here with `?authError=`
    // still attached; drop it so a later render can never show that user
    // sign-in-failure copy.
    stripAuthErrorParam();
  }, []);

  useEffect(() => {
    let active = true;

    void getActiveSession()
      .then((open) => {
        if (active) {
          setSession(open);
        }
      })
      // A failed read costs the nav dot and nothing else: the Focus screen
      // does its own read and reports its own failure, so there is nothing
      // for the shell to say here.
      .catch(() => undefined);

    return () => {
      active = false;
    };
  }, []);

  const handleSignOut = () => {
    setSignOutFailed(false);
    // Held for the whole request so a retry-happy click can't spend several of
    // the auth rate limiter's tokens on one sign-out.
    setSignOutPending(true);
    // Only the failing branch sets state — including releasing the flag: a
    // sign-out that lands unmounts this component, so there is nothing left
    // here to report success to.
    void onSignOut().then((signedOut) => {
      if (!signedOut) {
        setSignOutPending(false);
        setSignOutFailed(true);
      }
    });
  };

  const handleNavigate = (next: View) => {
    userChoseView.current = true;
    // Any pick counts as skipping the morning redirect for the day, Capture
    // included: after it, a reload opens on the task list as it always did.
    rememberViewChosenToday();
    setView(next);
  };

  const handleDumpSaved = () => {
    // The draft is spent either way: a save that lands is the one thing besides
    // the user's own editing that clears it, on or off the capture screen.
    setDumpState(EMPTY_DUMP_STATE);
    // Only navigates when the user is still on capture to see it land — a save
    // resolving while they are on Settings or Focus must not yank them off an
    // unrelated screen and discard whatever they were doing there. Read from
    // the updater's own argument, not the `view` closed over at save time, so a
    // trip taken while the request was in flight is never missed.
    setView((current) => (current === "capture" ? "today" : current));
  };

  return (
    <div className="min-h-screen bg-slate-50">
      {/* Wraps rather than overflows: seven controls plus the identity block
          do not fit a 375px viewport, so they drop onto a second line there
          instead of pushing past the edge. Padding is left matching `main`'s
          at every width. */}
      <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3 border-b border-slate-200 bg-white px-6 py-4">
        {/* `min-w-0` lets this flex child shrink below its content width so a
            long name or email truncates instead of squeezing the button. */}
        <div className="min-w-0">
          <h1 className="text-lg font-semibold text-slate-900">Mise</h1>
          <p className="truncate text-sm text-slate-600">
            {user.name !== null ? `${user.name} · ` : null}
            {user.email}
          </p>
        </div>
        {/* `shrink-0` still holds, so the buttons stack whole rather than
            being squeezed narrower than their labels. */}
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {/* One button per view rather than a toggle: there are six of them
              now, and `aria-current` says which one you are on. */}
          <nav aria-label="Views" className="flex flex-wrap items-center gap-2">
            {VIEWS.map((item) => (
              <button
                key={item}
                type="button"
                onClick={() => {
                  handleNavigate(item);
                }}
                aria-current={view === item ? "page" : undefined}
                className={
                  view === item ? NAV_CURRENT_CLASSES : NAV_OTHER_CLASSES
                }
              >
                {VIEW_LABELS[item]}
                {/* A running session, said twice: a dot for the eye and words
                    for a screen reader, so the state is never colour alone. */}
                {item === "focus" && session !== null ? (
                  <>
                    <span
                      aria-hidden="true"
                      className="ml-1.5 inline-block size-2 rounded-full bg-emerald-600 align-middle"
                    />
                    {/* Starts with a comma, not a space: the name
                        computation trims each node, so a leading space
                        would run the two words together. */}
                    <span className="sr-only">, session active</span>
                  </>
                ) : null}
              </button>
            ))}
          </nav>
          <button
            type="button"
            onClick={handleSignOut}
            disabled={signOutPending}
            className="rounded-md border border-slate-300 px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-transparent"
          >
            Sign out
          </button>
        </div>
      </header>

      {/* Rendered unconditionally so the live region exists before it has
          anything to announce. Sits under the header, within sight of the
          button that failed. */}
      <div role="status">
        {signOutFailed ? (
          <p className="border-b border-amber-300 bg-amber-50 px-6 py-3 text-sm text-amber-900">
            Couldn&rsquo;t sign out. Try again in a moment.
          </p>
        ) : null}
      </div>

      {/* The evening prompt, in a region of its own between the header and
          `main`: on every screen, and never inside one — so it sits outside
          the Focus timer card and takes nothing from a running session. */}
      <ReviewNudge
        onSummary={view === "summary"}
        onOpenSummary={() => {
          handleNavigate("summary");
        }}
        focusFallback={mainRef}
      />

      {/* Named after the current view and focusable so switching screens can
          move focus here; the outline is left to the browser rather than
          suppressed, which keeps the landing point visible. */}
      <main
        ref={mainRef}
        tabIndex={-1}
        aria-label={view === null ? "Loading" : VIEW_LABELS[view]}
        className="px-6 py-10"
      >
        {/* Only while the opening view is undecided, which the cap above
            bounds; the nav is live throughout and any pick ends it. */}
        {view === null ? (
          <div role="status" className="flex items-center gap-3">
            <span
              aria-hidden="true"
              className="size-5 animate-spin rounded-full border-2 border-slate-300 border-t-slate-700 motion-reduce:animate-none"
            />
            <span className="sr-only">Loading…</span>
          </div>
        ) : null}
        {view === "capture" ? (
          <Dump
            state={dumpState}
            onStateChange={setDumpState}
            onSaved={handleDumpSaved}
          />
        ) : null}
        {view === "plan" ? (
          // A block that starts a session reports it here, so the nav dot
          // describes it and `Focus` takes it as its initial data, and then
          // hands the user over to the screen that runs it.
          <Plan
            onSessionStarted={setSession}
            onGoToFocus={() => {
              setView("focus");
            }}
          />
        ) : null}
        {view === "today" ? <Tasks /> : null}
        {view === "focus" ? (
          <Focus session={session} onSessionChange={setSession} />
        ) : null}
        {view === "summary" ? <Summary /> : null}
        {view === "settings" ? <Settings /> : null}
      </main>
    </div>
  );
}
