// Passport wiring for Google sign-in: the strategy, its credentials, and the
// session (de)serializers. The decision logic lives in `googleVerify.ts`; this
// module only supplies the real dependencies and translates results into
// Passport's callback protocol.
//
// `req.user` is typed by the Express augmentation in `src/types/express.d.ts`.
// Nothing imports that file (it is pure declaration), so every tsconfig whose
// program reaches this module has to pull it in itself — `apps/api` by its
// `include`, the Vercel entry by its `files`.
//
// The one thing this module logs is a failed token write, as the class name of
// the error and nothing else — never the profile, the address, or a token.
import { prisma } from "@mise/db";
import passport from "passport";
import {
  Strategy as GoogleStrategy,
  type GoogleCallbackParameters,
  type Profile as GoogleProfile,
  type VerifyCallback,
} from "passport-google-oauth20";

import { requireEnv } from "../env.js";
import { logSafe } from "../middleware/errorHandler.js";
import { upsertGoogleIntegration } from "../services/integrations.js";
import { isAllowed } from "./allowlist.js";
import {
  GOOGLE_SCOPES,
  verifyGoogleProfile,
  type PersistGoogleTokensInput,
  type UpsertUserInput,
  type VerifyFailureReason,
} from "./googleVerify.js";

/**
 * The `info` a refused sign-in carries into Passport's callback. A class rather
 * than a plain object because the provider can forge the latter: on
 * `?error=access_denied`, passport-oauth2 fails the request with
 * `{ message: error_description }` (`lib/strategy.js`), which reaches the
 * callback's `info` argument verbatim. A crafted link could then claim any
 * reason it liked — `not_allowed` for an account the allowlist never saw. Only
 * this module constructs one of these, so `instanceof` is what proves the
 * reason came from the verify callback rather than from a query string.
 */
export class VerifyFailure {
  /** `message` because that is the key Passport's own failure handling reads. */
  readonly message: VerifyFailureReason;

  constructor(reason: VerifyFailureReason) {
    this.message = reason;
  }
}

/**
 * Google wants these on the authorization request — `access_type=offline` plus
 * `prompt=consent` is what makes it return a refresh token. They are
 * `authenticate()` options, not strategy options: `authorizationParams` is
 * called with the options of the current authenticate call (passport-oauth2
 * `lib/strategy.js`, which falls back to the strategy only for `scope`), so
 * passing them to the constructor would be silently ignored. Exported here so
 * the sign-in route (M2-T4) uses the same values.
 */
export const GOOGLE_AUTH_PARAMS = {
  accessType: "offline",
  prompt: "consent",
} as const;

/**
 * The scopes Google actually granted, from the token response. They differ
 * from the requested set when consent is partial, so the granted string is
 * what gets recorded. Typed as always present, but a missing or blank value
 * must not overwrite the requested set with nothing — hence the fallback to
 * `undefined`, which `verifyGoogleProfile` resolves to the default.
 */
function grantedScopes(params: GoogleCallbackParameters): string | undefined {
  const scope: string | undefined = params.scope;
  if (typeof scope !== "string" || scope.trim() === "") {
    return undefined;
  }

  return scope.trim();
}

/** The identity upsert, keyed on Google's email. */
function upsertUser({ email, name }: UpsertUserInput) {
  return prisma.user.upsert({
    where: { email },
    create: { email, name },
    // A profile without the `profile` scope reads as no name at all, which is
    // not the same as "the account has no name": leave the stored one alone
    // rather than blanking it on a narrower re-consent.
    update: name === null ? {} : { name },
    // Only what a session user needs; future columns stay out of `req.user`.
    select: { id: true, email: true, name: true },
  });
}

/**
 * The token write, encrypted and keyed by the integration service. Verify
 * supplies the already-normalized account email and the scopes Google actually
 * granted — full scope URLs, passed through verbatim — so the row records this
 * consent rather than the set that was requested.
 */
async function persistGoogleTokens(
  input: PersistGoogleTokensInput,
): Promise<void> {
  try {
    await upsertGoogleIntegration(input);
  } catch (error) {
    // Rethrown, so verify turns this into a refusal; the route then redirects
    // with the generic `?authError=failed`, which makes this line the only
    // trace that the write — rather than the account — was the problem. The
    // error's class and nothing more: a Prisma or crypto message can quote a
    // query or a value, and what failed here was a write of tokens keyed by an
    // address.
    console.error(
      "[api] sign-in aborted, google token persistence failed:",
      logSafe(error instanceof Error ? error.name : typeof error),
    );
    throw error;
  }
}

/** Set once the session serializers are on the singleton; see `configurePassport`. */
let serializersRegistered = false;

/**
 * Registers the Google strategy and the session serializers on the shared
 * Passport singleton. Throws if the Google credentials are missing, so a
 * misconfigured deploy fails at startup rather than at the callback.
 *
 * Safe to call again (each `createApp()` does): the env is re-validated every
 * time and the strategy rebuilt from it, since `passport.use` replaces by name
 * — latching the first build would pin stale credentials. Only the serializers
 * are registered once: `serializeUser`/`deserializeUser` append, so repeat
 * calls would stack duplicates on a process-wide singleton.
 */
export function configurePassport(): void {
  const clientID = requireEnv("GOOGLE_CLIENT_ID");
  const clientSecret = requireEnv("GOOGLE_CLIENT_SECRET");
  const callbackURL = requireEnv("GOOGLE_CALLBACK_URL");

  passport.use(
    new GoogleStrategy(
      {
        clientID,
        clientSecret,
        callbackURL,
        scope: [...GOOGLE_SCOPES],
        // Unlike `GOOGLE_AUTH_PARAMS` these two *are* strategy options, and
        // both are load-bearing. Without `state`, passport-oauth2 installs its
        // `NullStore`, whose `verify` calls back `true` unconditionally — the
        // callback route would then accept any authorization code delivered to
        // it, from any origin (login CSRF, code replay). `state: true` swaps in
        // the session-backed store, binding the callback to the session that
        // started the sign-in; `pkce` additionally binds the code to a verifier
        // only that session holds, and requires `state` (passport-oauth2
        // `lib/strategy.js` throws otherwise).
        state: true,
        pkce: true,
      },
      // Five parameters, not four: passport-oauth2 branches on the verify
      // function's arity and only passes the token response `params` — which
      // carry the granted scope string — to the five-argument form. The
      // annotations are explicit because the constructor is overloaded, and TS
      // does not contextually type a callback against overloads.
      //
      // Passport ignores the promise this returns, so every rejection has to be
      // caught here or it would surface as an unhandled rejection.
      (
        accessToken: string,
        // @types says `string`, but Google omits it unless the request asked
        // for offline access — or on a repeat consent that reuses the grant.
        refreshToken: string | undefined,
        params: GoogleCallbackParameters,
        profile: GoogleProfile,
        done: VerifyCallback,
      ) => {
        void (async () => {
          try {
            const result = await verifyGoogleProfile(
              { upsertUser, isAllowed, persistGoogleTokens },
              {
                profile,
                accessToken,
                refreshToken,
                scopes: grantedScopes(params),
              },
            );

            if (!result.ok) {
              // A refused sign-in, not an error: the callback route redirects
              // on it (M2-T4). The reason is a fixed token, never an address.
              done(null, false, new VerifyFailure(result.reason));
              return;
            }

            done(null, result.user);
          } catch (error) {
            // Only genuine faults reach here (the upsert failing, say).
            done(error instanceof Error ? error : new Error("sign-in failed"));
          }
        })();
      },
    ),
  );

  if (serializersRegistered) {
    return;
  }
  serializersRegistered = true;

  // The session holds the user id and nothing else — no email, no tokens.
  passport.serializeUser<string>((user, done) => {
    done(null, user.id);
  });

  passport.deserializeUser<string>((id, done) => {
    void (async () => {
      try {
        const user = await prisma.user.findUnique({
          where: { id },
          select: { id: true, email: true, name: true },
        });

        // A session outliving its user is not a crash: `false` clears
        // `req.user` and the request continues unauthenticated.
        //
        // A session outliving its place on the allowlist gets the same answer.
        // The verify callback only guards sign-in, so without this re-check a
        // cookie issued before an address was removed from `ALLOWED_EMAILS`
        // would keep working for its full 30 days. `isAllowed` re-reads the
        // env on every call, so this is evaluated per request, and it fails
        // safe: an unset, empty or all-blank list allows nobody — which now
        // signs the owner out of a misconfigured deploy instead of only
        // blocking the next sign-in. That is intended; closed is the safe
        // side to fail on.
        //
        // On `false`, Passport's session strategy deletes the login from the
        // session, which makes express-session rewrite the row without it at
        // the end of the response: the cookie stays, as an anonymous session,
        // and cannot authenticate again even if the address is re-listed. The
        // session is not destroyed here because that strategy dereferences
        // `req.session.passport` right after this callback answers, and
        // `req.session.destroy()` removes `req.session` — a TypeError, not a
        // 401.
        //
        // Nothing is logged: any line worth writing here would name the
        // address, the list, or the user.
        done(null, user !== null && isAllowed(user.email) ? user : false);
      } catch (error) {
        done(
          error instanceof Error ? error : new Error("session lookup failed"),
        );
      }
    })();
  });
}
