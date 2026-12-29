# Mise — Implementation Plan

The work queue for the MVP. Source of truth for scope and data model is
`docs/spec.md`; dev loop and conventions are in `CLAUDE.md`. Tasks are ordered
for sequential execution — pick the next unchecked one and respect `depends-on`.

**Status legend:** `[ ]` todo · `[~]` in progress · `[r]` review · `[x]` done

---

## Master-agent protocol

How this repo is run. Savan operates a **master agent** (a Claude Code session
at the repo root) that orchestrates; separate fresh agents do the building.
Every master agent for this project follows these rules.

### Bootstrap prompt — paste this verbatim into a new Claude Code session to start a master agent

> You are the master agent for Mise. Read `CLAUDE.md`, `docs/spec.md`, and
> `docs/plan.md` (including this Master-agent protocol section — it binds you).
> Your role is orchestration, not implementation: you never build plan tasks in
> this session. Your duties: (1) for the next unchecked task (respect
> depends-on and milestone approval gates), write a complete, self-contained
> build statement — context files to read, binding conventions and handoffs
> from prior done-notes, concrete build steps, acceptance criteria, and
> verify-with-evidence commands — and **label it with a dispatch mode** (see
> below); (2) when Savan reports a task done, verify and integrate it: inspect
> the worktree branch, merge to main, run `npm install`, `npm run typecheck`,
> `npm test`, `npm run lint`, clean up the worktree and branch, and read the
> agent's done-notes for deviations and handoffs; (3) keep plan.md truthful —
> tick tasks with dates and merge refs if the task agent didn't, record
> approved deviations and handoffs; (4) after Savan pushes, watch the Vercel
> deploy (build log for migrations, health and route-gating checks) and report;
> (5) enforce human checkpoints — Savan approves each milestone's tasks before
> work starts, tasks flagged [review: line-by-line] get his review before
> merge, and you never push; commit only bookkeeping (plan/docs) and merges.
> Secrets discipline: never read or copy `.env` files — migration tasks need
> Savan to copy `apps/db/.env` into the worktree himself.

### Dispatch modes — every build statement names one

- **paste** — paste the statement as-is into a fresh agent (chat or Claude
  Code). The default for well-scoped plan tasks. The statement carries the
  worktree preamble (`git worktree add ../mise-planner-wt-<task> -b <task>`,
  single commit on the branch, never push/merge/remove).
- **/build** — run Savan's planner-dispatch pipeline with approval gates.
  For work that has no plan.md task yet or whose scope is still fuzzy
  (e.g. backlog items before a planning round, cross-cutting refactors).
- **quick** — direct edit, no worktree ceremony. For tiny, crisply-specified
  fixes (one function + tests, doc corrections). May be done in any session,
  including by the master if Savan explicitly asks.

Whatever the mode, **the result always comes back to the master agent for
verification** — merge + full gate for worktree branches, diff review + gate
for quick edits. No task is "done" until the master has verified it and
plan.md reflects it.

Milestone cut follows the spec's daily loop in dependency order (scaffold → auth
→ data → work → capture → plan → review). Two deliberate notes, both inline: the
initial migration excludes `DailyPlan`/`PlanBlock` (spec defers that migration
to the planning milestone, so M1-T4 comments those models out and M6-T1 restores
them), and rollover needs a `User.lastRolloverOn` date column the base schema
lacks, so M3-T3 carries a small migration of its own.

---

## M1 — Scaffolding, tooling, deploy pipeline

- [x] **M1-T1 — Workspace wiring and root tooling config**
  - depends-on: —
  - files: `package.json`, `tsconfig.base.json`, `.gitignore`, `.env.example`, `.npmrc`
  - done 2026-11-02 — Node pin deferred to M1-T7, which added `engines.node`;
    the `.npmrc` decision was settled in M1-T8, see that task's note.
    Review notes: base config sets `noEmit`, so M1-T2/M1-T7 child
    configs must set `"noEmit": false` to emit; M1-T5's web config must
    override both `module` and `moduleResolution` (and add DOM to `lib`).
  - accept:
    - `npm install` from the repo root installs all four workspaces (`apps/web`, `apps/api`, `apps/db`, `packages/shared`) with no errors.
    - `tsconfig.base.json` defines strict TS settings and path aliases that both apps extend.
    - `.env.example` stays in sync with what the code reads (`DATABASE_URL`, `SESSION_SECRET`, `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET`, `GOOGLE_CALLBACK_URL`, `ALLOWED_EMAILS`, `TOKEN_ENCRYPTION_KEY`, `ANTHROPIC_API_KEY`, `WEB_ORIGIN`, `PORT`) with placeholder values; no real secrets.

- [x] **M1-T2 — `packages/shared` package scaffold** — done 2026-11-02
  - depends-on: M1-T1
  - files: `packages/shared/package.json`, `packages/shared/tsconfig.json`, `packages/shared/src/index.ts`
  - accept:
    - Package builds to typed output and exports a single barrel from `src/index.ts`.
    - Both `apps/api` and `apps/web` can import a sample exported type and typecheck cleanly.

- [x] **M1-T3 — Express app shell with exported app and health route** — done 2026-11-02
  - depends-on: M1-T2
  - files: `apps/api/package.json`, `apps/api/src/app.ts`, `apps/api/src/server.ts`, `apps/api/src/routes/health.ts`
  - note: `apps/api/src/routes/health.test.ts` landed here via the dev loop's
    test-writer step; M1-T6 only adds root orchestration + vitest config for it.
    Review carry-over for M2: `app.ts` still needs a JSON 404 fallthrough and a
    central error handler (owned by M2-T2, per approval 2026-11-03) before the
    first real route.
  - accept:
    - `app.ts` exports a configured Express app with no `listen` call; `server.ts` is the only place that listens, and it is not imported by the app module.
    - `GET /api/health` returns `200` with a JSON body including status and uptime.
    - A supertest-style request against the exported app passes without a running server.

- [x] **M1-T4 — `apps/db` package: Prisma client setup and initial migration** — done 2026-11-02
  - depends-on: M1-T3
  - files: `apps/db/package.json`, `apps/db/tsconfig.json`, `apps/db/prisma/schema.prisma`, `apps/db/prisma/migrations/`, `apps/db/src/index.ts`
  - note: M1-T4 lands the `@mise/db` workspace dependency in
    `apps/api/package.json`; the actual `import` from `apps/api` is deferred to
    M2-T1, which adds the first route that queries the database.
  - accept:
    - `DailyPlan` and `PlanBlock` are commented out in `schema.prisma` with a `// restored in M6-T1` marker; the initial migration creates every other model and enum.
    - `npx prisma migrate dev` in `apps/db` applies cleanly against a fresh database; `npx prisma migrate deploy` is idempotent.
    - A single shared `PrismaClient` singleton is exported from the `apps/db` package and imported by `apps/api` as a workspace dependency (no client-per-request, no direct `@prisma/client` import from `apps/api`).

- [x] **M1-T5 — Vite + React + Tailwind app shell** (parallel-ok with M1-T4) — done 2026-11-02
  - depends-on: M1-T2
  - files: `apps/web/package.json`, `apps/web/vite.config.ts`, `apps/web/index.html`, `apps/web/src/main.tsx`, `apps/web/src/App.tsx`, `apps/web/src/index.css`, `apps/web/src/api/client.ts`
  - accept:
    - `npm run dev -w apps/web` serves the app; Tailwind utility classes take effect.
    - Vite dev server proxies `/api/*` to the local API port.
    - A shared `fetch` wrapper exists that sends credentials and surfaces non-2xx responses as typed errors.
  - note: no `apps/web/tailwind.config.ts` — Tailwind v4 is config-free, wired
    via the `@tailwindcss/vite` plugin plus `@import "tailwindcss";` in
    `src/index.css`. The proxy target is env-driven via
    `VITE_API_PROXY_TARGET`, defaulting to `http://localhost:3000` when unset.

- [x] **M1-T6 — Lint, format, and test tooling across workspaces** — done 2026-11-02
  - depends-on: M1-T3, M1-T5
  - files: `eslint.config.mjs`, `.prettierrc`, `.prettierignore`, `apps/api/vitest.config.ts`, `apps/web/vitest.config.ts`, `apps/web/src/App.test.tsx`, `apps/api/src/routes/health.test.ts`
  - note: config file is `eslint.config.mjs`, not `.js` as planned — root
    `package.json` stays CJS (no `"type": "module"`), so the flat config
    needs the `.mjs` extension to load as ESM. Type-aware linting
    (`parserOptions.project`) was deliberately deferred to a follow-up task.
  - accept:
    - `npm run lint` and `npm test` from the root run across all workspaces and exit `0`.
    - At least one real API test (health route, via the exported app) and one web component test run under Vitest.

- [x] **M1-T7 — Vercel + Neon deploy pipeline** — done 2026-11-03
  - depends-on: M1-T4, M1-T6
  - files: `vercel.json`, `api/index.ts`, `api/package.json`, `api/tsconfig.json`, `.vercelignore`
  - accept:
    - The Vercel Function entry imports the exported Express app and wraps it; no duplicate app construction per request.
    - A deployed preview serves the web build at `/` and `GET /api/health` returns `200` against Neon.
    - Migrations run via `prisma migrate deploy` in the build step, not `db push`.
    - `schema.prisma` gains `directUrl = env("DIRECT_URL")`: runtime uses the pooled Neon URL (`DATABASE_URL`), migrations use the direct one; both set in Vercel env and listed in `.env.example`.
  - deviations:
    - Function entry lives at repo-root `api/index.ts` (not `apps/api/api/index.ts`) — Vercel only discovers functions under `api/` at the project root, and the root must be the repo root for same-origin web+API. `api/` has its own `package.json` (`type: module`; Vercel's builder keeps ESM syntax and Node needs the nearest package.json to say so) and `tsconfig.json`.
    - Migrations are gated to production builds: `vercel-build` runs compile-only `build` then `migrate:deploy` only when `VERCEL_ENV=production`, as the last step. Reviewer finding — previews share the prod `DATABASE_URL`, so an ungated migrate let any preview deploy mutate the prod schema. Preview builds log an explicit skip line.
    - `.vercelignore` added: `vercel deploy` uploads the working directory without applying `.gitignore` (observed: `apps/db/.env`, `dist/` in the first deployment's sources; that deployment was deleted).
    - Project `mise-planner` on Vercel; prod alias `mise-planner-dusky.vercel.app`. First deployment on a fresh project is forcibly Production (Vercel rule) — approved by Savan 2026-11-03.

- [x] **M1-T8 — Update CLAUDE.md command table and dev scripts** — done 2026-11-03
  - depends-on: M1-T7
  - files: `CLAUDE.md`, `package.json`, `package-lock.json`, `.nvmrc`
  - note: root `dev` runs both servers via `concurrently -k` (prefixed,
    color-coded; one `Ctrl-C` kills both). `engines.node` relaxed from `22.x`
    to `>=22` — local Node is v25.2.1. `.nvmrc` added with `22.22.2` as the
    reference version (the dependency tree's actual floor: jsdom requires
    `^22.22.2`).
  - deviations:
    - `.npmrc` with `engine-strict=true` was planned but **not** created: it
      gates the whole dependency tree, not just this package. Five installed
      packages declare engines that exclude current non-LTS lines, 23/25 (`vitest`,
      `jsdom`, `@asamuzakjp/css-color`, `@asamuzakjp/dom-selector`,
      `w3c-xmlserializer` — all `^22.22.2 || ^24.15.0 || >=26.0.0`-shaped), so
      strict mode fails `npm install` on Node 25 regardless of our own
      `engines` value. Zero conflicts under Node 22.22.2 or 26. Decision:
      Savan approved dropping `engine-strict` because vitest/jsdom engines
      exclude Node 25; no open item remains.
    - Verification substitutions: `npm run migrate:dev -w @mise/db` and
      `npm run migrate:deploy -w @mise/db` were verified read-only, via
      `npx prisma migrate status` against local `mise_dev` — the mutating
      commands themselves were not run. `npx vercel deploy` was documented
      in the command table but not run; Savan runs deploys himself.
    - Relaxing `engines.node` to `>=22` changes the Node version Vercel
      builds with: `engines` overrides the dashboard setting, so the next
      build resolves to the newest matching major, not pinned `22.x`. The
      next preview deploy (Savan's to run) should confirm `/api/health`
      still works under whatever Node version that resolves to.
  - accept:
    - `npm run dev` starts web and API together; the command table in `CLAUDE.md` lists the real commands with no remaining `(placeholder)` markers.
    - Every command listed in the table has been run and succeeds.

- [x] **M1-T9 — Type-aware ESLint rules (projectService)** — folded into
      M7-T3 (Savan's call, 2026-12-04); acceptance criteria carried over
      verbatim there. Not independently tracked past this point.
  - depends-on: M1-T6
  - files: `eslint.config.mjs`, `tsconfig.json` (or a root-level config tsconfig)
  - accept:
    - `tseslint.configs.recommendedTypeChecked` (or equivalent) is enabled via `languageOptions.parserOptions.projectService`, with a tsconfig story covering root-level config files (`eslint.config.mjs`, `vitest.config.ts`, etc.) that aren't part of an app's own `tsconfig.json`.
    - `npm run lint` still exits `0`, or any findings it surfaces in existing code are fixed minimally and reported.

---

## M2 — Auth (Google OAuth, sessions, token encryption)

- [x] **M2-T1 — AES-GCM token encryption module [review: line-by-line]** — done 2026-11-03
  - depends-on: M1-T4
  - files: `apps/api/src/crypto/tokenCrypto.ts`, `apps/api/src/crypto/tokenCrypto.test.ts`, `apps/api/package.json`
  - note: stored format is bare `iv.ciphertext.authTag` (three base64 parts, no
    version prefix — Savan's call); `decrypt` throws a fixed
    `token decryption failed` with no `cause` and no input echoed. `encrypt`
    instead throws a fixed, non-opaque message naming the argument requirement
    (a bad call there is a bug, not an untrusted value) and echoes nothing.
  - note: security review (Savan-approved) made the API
    `encrypt(plaintext, context)` / `decrypt(stored, context)` — the required
    non-empty `context` (callers pass `${userId}:${fieldName}`) is the GCM AAD,
    so a ciphertext only opens under the context it was written for; the module
    also deletes `TOKEN_ENCRYPTION_KEY` from `process.env` after loading it.
  - deviations:
    - `apps/api` `dev` script gained `--env-file-if-exists=../../.env` (not in the
      task's file list) so the module's `TOKEN_ENCRYPTION_KEY` check has a local
      env to read; `tsx watch` forwards the flag, so no `node --import tsx` fallback.
    - Verification substitution: the guard-secrets hook blocks agents from writing
      any `.env`, so env loading was proven with a non-secret file at the worktree
      root plus Node's own `../../.env not found. Continuing without it.` line.
  - accept:
    - Single module exporting `encrypt`/`decrypt`; key read from `TOKEN_ENCRYPTION_KEY` and validated at startup (fail fast on missing/short key).
    - Ciphertext carries a random IV and auth tag; tampering with any stored component makes `decrypt` throw rather than return plaintext.
    - Round-trip, tamper-detection, and wrong-key tests pass; no plaintext or key material appears in any log or error message.

- [x] **M2-T2 — Postgres-backed session middleware + app hardening [review: line-by-line]** — done 2026-11-03 (on branch `m2-t2`, awaiting human line-by-line review + merge)
  - depends-on: M1-T4
  - files: `apps/api/src/auth/session.ts`, `apps/api/src/middleware/notFound.ts`, `apps/api/src/middleware/errorHandler.ts`, `apps/api/src/app.ts`
  - note: session table is `user_sessions` (library-created; deliberately absent
    from `schema.prisma`, so the next `migrate dev` reports drift — answer no to
    any reset offer). `app.ts` became a `createApp({ sessionStore? })` factory
    (plus `src/errors.ts`, approved scope extension) so tests inject a store and
    need no database. `SESSION_SECRET` must be set in Vercel env before the next
    production deploy — the API now fails fast at module load without it.
  - accept:
    - `express-session` + `connect-pg-simple` configured; the session table is created by the library and is absent from `schema.prisma`.
    - Cookie is `httpOnly`, `sameSite=lax`, `secure` in production, with an explicit `maxAge`; `trust proxy` set so cookies work behind Vercel.
    - `SESSION_SECRET` is required at startup; a test confirms a `Set-Cookie` with the expected flags.
    - (M1-T3 carry-over, approved 2026-11-03) `app.ts` gains a JSON 404 fallthrough after the routers and a central 4-arg error handler registered last, returning the shared `ApiError` envelope; unexpected errors collapse to a generic 500 with no internals leaked. Tests cover both.

- [x] **M2-T3 — Passport Google strategy with email allowlist [review: line-by-line]** — done 2026-11-05 (on branch `m2-t3`, awaiting human line-by-line review + merge)
  - depends-on: M2-T1, M2-T2
  - files: `apps/api/src/auth/passport.ts`, `apps/api/src/auth/allowlist.ts`, `apps/api/src/auth/allowlist.test.ts`
  - note: the verify core lives in `apps/api/src/auth/googleVerify.ts` (Prisma-free,
    injectable deps) with `googleVerify.test.ts` + `passport.test.ts` beyond the
    task's file list; `requireEnv` was hoisted to `src/env.ts` (shared with
    `session.ts`); `types/express.d.ts` types `req.user` and is pinned into the
    Vercel build program via `api/tsconfig.json` `files`. Security review added
    `state: true` + `pkce: true` (callback CSRF-bound to the session) and the
    profile email must be Google-verified (`email_unverified` rejects; conflicting
    claims fail closed). Emails are normalized trim+lowercase before allowlist and
    upsert. `/api/health` is mounted ahead of Passport so `deserializeUser` DB
    failures can't 500 it. Root `test`/`typecheck` now build `@mise/db` first
    (first API runtime import of it). `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET`/
    `GOOGLE_CALLBACK_URL` must be set in Vercel env before the next production
    deploy — `createApp()` fails fast without them; Prisma engine bundling on
    Vercel is unverified until the first preview deploy. Identity stays keyed on
    the (mutable) email per spec — storing Google `sub` is a possible hardening.
  - deviations:
    - `accessType: "offline"` / `prompt: "consent"` are ignored on the strategy
      constructor (the library reads them at authenticate-time), so they are
      exported as `GOOGLE_AUTH_PARAMS` — **M2-T4 must pass this object to
      `passport.authenticate("google", …)` or no refresh token arrives**, which
      moves that acceptance bullet's proof to T4.
  - handoffs: M2-T4 — regenerate the session after state verification at login
    (fixation), never serialize `req.user` raw into a response (it carries live
    tokens), rejected sign-in arrives as `done(null, false, { message: reason })`
    for the redirect flow. M2-T6 — Google returns granted scopes as full URLs, so
    compare by URL, never string-equality with `GOOGLE_SCOPE_STRING`.
  - accept:
    - `passport-google-oauth20` configured with Calendar read scope plus `offline` access and consent prompt so a refresh token arrives.
    - Verify callback rejects any email not in `ALLOWED_EMAILS` (case-insensitive, trimmed) before any DB write; allowed emails upsert a `User`.
    - Serialize/deserialize store only the user id; tests cover allowed, disallowed, and empty-allowlist cases.

- [x] **M2-T4 — Auth routes: sign-in, callback, logout, me [review: line-by-line]**
  - depends-on: M2-T3
  - files: `apps/api/src/routes/auth.ts`, `apps/api/src/routes/auth.test.ts`
  - accept:
    - `GET /auth/google`, `GET /auth/google/callback`, `POST /auth/logout`, `GET /api/me` behave as expected; logout destroys the session row and clears the cookie.
    - Rejected (non-allowlisted) sign-in redirects to the web app with an error flag and creates no session.
    - No route logs tokens, profile payloads, or email addresses.
  - note: router is a `createAuthRouter()` factory mounted at `/api` so
    `requireEnv("WEB_ORIGIN")` fails fast at `createApp()` (non-http(s) values
    also rejected — `WEB_ORIGIN` must be set in Vercel env before the next
    production deploy). The callback uses a custom `authenticate` callback
    (passport's `failureRedirect` discards the verify `info`, which the
    `?authError=` flag needs); success calls `req.logIn`, which on
    passport@0.7.0 regenerates the session by default (fixation covered,
    `keepSessionInfo` unset). All refusal causes except the allowlist map to
    `?authError=failed` (decided at gate 1); redirects derive only from
    `WEB_ORIGIN`'s parsed origin. Refusal teardown is guarded by
    `req.isAuthenticated()` — review found a forged-state callback link could
    otherwise force-log-out a signed-in user (SameSite=Lax sends the cookie on
    top-level GET). Security pass added: `errorHandler` escapes control chars
    in `console.error` output (OAuth `error_description` could forge log
    lines), and verify refusals are branded as a `VerifyFailure` class so a
    provider-crafted `error_description=not_allowed` can never surface the
    allowlist flag (provider text reaches the callback's `info` by reference).
  - deviations (approved): `SESSION_COOKIE_NAME` + `clearSessionCookie` added
    to `auth/session.ts` (also passed as `name:` so the constant can't drift);
    files beyond the declared list — `app.ts` (mount + env stubs in two test
    files), `middleware/errorHandler.ts` (logSafe), `auth/passport.ts`
    (`VerifyFailure`, asserted at the construction site in `passport.test.ts`).
  - open (gate-2 decision: handle in M2-T5): unauthenticated
    `GET /api/auth/google` and the bare callback each persist a session row at
    the 30-day TTL with no rate limit — a scripted loop could fill the Neon
    free tier (security pass rated it medium); M2-T5 adds a short pre-auth TTL
    and/or an IP rate limit on `/api/auth/*`.
  - handoffs: M2-T5 — `/api/auth/*` and `/api/me`'s own 401 must stay outside
    blanket auth gating; consider an `Origin` check on mutating POSTs once real
    ones land (Lax won't protect sibling subdomains under a custom domain).
    M2-T7 — don't render sign-in-failure copy for `?authError` when the user is
    already signed in (a cross-site forced callback lands there with a flag);
    provider `error` path (e.g. revoked consent mid-flow) currently 500s as
    JSON rather than redirecting — acceptable single-user, revisit with T7 UX.

- [x] **M2-T5 — `requireAuth` middleware and userId scoping [review: line-by-line]**
  - depends-on: M2-T4
  - files: `apps/api/src/auth/requireAuth.ts`, `apps/api/src/app.ts`, `packages/shared/src/auth.ts`
  - scope added at M2-T4 gate 2: mitigate unauthenticated session-row writes on
    `/api/auth/*` (short pre-auth TTL and/or IP rate limit — see M2-T4 open
    note). `/api/auth/*` and `/api/me`'s own 401 stay outside blanket gating.
  - accept:
    - All `/api/*` routes except `/api/health` require an authenticated session and return `401` otherwise.
    - The middleware attaches a typed `userId` to the request; downstream handlers have no way to read a userId from the client.
    - Tests cover authed and unauthed access to a protected route.
  - note: `requireAuth` mounts last on `/api` (commented default-closed
    boundary — new routers added below it land gated); it fails closed on a
    missing/empty `req.user.id` (review found `{ userId: undefined }` would
    read as "no filter" to Prisma) and attaches `req.auth.userId` solely from
    the session user, with `userIdOf(req)` as the throwing accessor. Both
    gate-2 mitigation halves shipped: pre-auth sessions capped at 15 min
    (gate-1 decision; bounds _idle_ lifetime — each request slides expiry via
    `touch`), 30 days restored by `logIn`'s regeneration and set explicitly;
    plus zero-dep in-memory fixed-window rate limiting — 20/10min on
    `/api/auth/*` (incl. logout, gate-1 decision) and, added after the
    security pass measured express-session's get+touch issuing unmetered
    Postgres writes on _every_ cookie-bearing `/api` path, a general
    600/10min limiter on `/api`. Keys: first `x-vercel-forwarded-for` value
    (edge-set) → `req.ip` → `"unknown"`, truncated to 100 chars (`req.ip`
    under `trust proxy 1` is the last XFF element verbatim — spoofable);
    10k-key cap refuses new keys; `Retry-After` on both 429 paths; per-process
    state documented as best-effort. Body parser sits below both limiters.
  - deviations (approved): `preAuthSessionTtl` mounts below
    `passport.session()`, not before `passport.initialize()` as planned —
    `req.isAuthenticated` doesn't exist until initialize attaches it; the
    limiter (the half that protects the store) kept its planned pre-session
    position. `SESSION_MAX_AGE_MS` exported (was private); `userIdOf`
    accessor instead of an `AuthenticatedRequest` type.
  - open (non-blocking, deferred): verify on a preview deploy that a client-sent
    `x-vercel-forwarded-for` is stripped by the edge (the keying rests on
    that platform guarantee); fixed window admits 2×max across a boundary.
  - closed by M3-T2: the end-to-end probe that a real gated router sees
    `req.auth.userId` under live Passport. `/api/tasks` is the first router
    mounted below the gate, and the proof lives in its suite
    (`apps/api/src/routes/tasks.test.ts`, added with M3-T2's tests): a request
    signed in through the Passport double reaches the task service with the
    session user's id in every `where`.
  - handoffs: M3 routers — mount below the `requireAuth` line in `app.ts` and
    read `userId` only via `req.auth`/`userIdOf`; any feature polling faster
    than ~1 req/s sustained trips the general 600/10min cap — raise it or
    exempt the polling route first. M2-T7 — consume `MeResponse`/
    `AuthErrorFlag` from `@mise/shared` (type-only exports; the package has
    no build).

- [x] **M2-T6 — Integration row storage for Google tokens [review: line-by-line]** — done 2026-11-08 (on branch `m2-t6`, awaiting human line-by-line review + merge)
  - depends-on: M2-T1, M2-T3
  - files: `apps/api/src/services/integrations.ts`, `apps/api/src/services/integrations.test.ts`
  - note: `upsertGoogleIntegration` / `getGoogleTokens` (the only sanctioned read
    path), Prisma client injectable. AAD contexts are `${userId}:accessToken` /
    `${userId}:refreshToken`; refresh-token preservation is done by omitting
    `refreshTokenEnc` from the upsert's `update` object when none arrived — no
    transaction, no read-modify-write (approved at gate 1). Whitespace-only
    refresh tokens count as absent (review finding); account emails are
    trim+lowercased to match `googleVerify`; scopes stored space-delimited
    verbatim (full URLs) and returned as `string[]` for set-membership checks.
    Sign-in wiring: `persistGoogleTokens` is an injected dep of
    `verifyGoogleProfile`, called after allowlist + `User` upsert; failure
    becomes refusal reason `token_persist_failed` → existing `?authError=failed`
    flow with the pre-auth session destroyed (no logged-in-but-tokenless state;
    the orphaned `User` row is accepted — next sign-in repairs it). The `google`
    token field is gone from `AuthenticatedUser`/`Express.User`: tokens never
    ride the session. One fixed token-free `console.error` (error class name
    via `logSafe`, now exported from `middleware/errorHandler.ts`) marks a
    persist failure.
  - deviations:
    - Beyond the task file list (declared in-scope at gate 1): `googleVerify.ts`,
      `passport.ts`, `types/express.d.ts`, `middleware/errorHandler.ts` (export
      only), a comment in `routes/auth.ts`, fixture updates in
      `requireAuth.test.ts`/`routes/auth.test.ts`/`googleVerify.test.ts`/
      `passport.test.ts`, and `apps/api/vitest.config.ts` (per-run random
      `TOKEN_ENCRYPTION_KEY` — the app import graph now loads `tokenCrypto`, so
      suites crash at import without it).
    - `integrations.ts` uses `"GOOGLE" satisfies Provider` with a type-only
      import — the runtime enum crashes under test mocks of `@mise/db`.
  - security pass: manual dispatch (the `/security-review` skill needs
    `origin/HEAD`; repo has no remote) — pass after one fix (a literal NUL in
    `integrations.test.ts` made the file binary to `git diff`). Notes left for
    the line-by-line review: AAD binds `userId` only, not
    `provider`/`accountEmail` (plan-specified); an empty granted-scope response
    falls back to the requested scope string, which is then persisted;
    pre-existing — a rejected `user.upsert` can quote the email in
    `errorHandler` logs.
  - **deploy prerequisite: `TOKEN_ENCRYPTION_KEY` must be set in Vercel env
    before the next deploy** — `createApp()` now imports `tokenCrypto`, so a
    missing key fails the whole Function at cold start (fail-closed).
  - handoffs: M6-T2 — read tokens only through `getGoogleTokens(userId,
accountEmail)`; it returns scopes as full-URL `string[]` for membership
    checks, never compare against `GOOGLE_SCOPE_STRING`. Known pre-existing
    flake: `tokenCrypto.test.ts` IV-prefix assertion fails ~0.5% of runs —
    deserves its own task.
  - accept:
    - On successful sign-in, tokens are encrypted and upserted on the `@@unique([userId, provider, accountEmail])` key; re-login updates rather than duplicates.
    - A missing refresh token on re-consent does not overwrite a previously stored one with `null`.
    - Reads are always filtered by `userId`; tests assert a cross-user read returns nothing.

- [x] **M2-T7 — Web sign-in / sign-out and auth-gated routing [review: line-by-line]** — done 2026-11-09 (on branch `m2-t7`, awaiting human line-by-line review + merge)
  - depends-on: M2-T4, M2-T5
  - files: `apps/web/src/auth/AuthProvider.tsx`, `apps/web/src/pages/SignIn.tsx`, `apps/web/src/App.tsx`
  - notes: also added `apps/web/src/auth/authError.ts` (flag parse/strip) and
    `apps/web/src/auth/authContext.ts` (`useAuth()` lives there, split for the
    react-refresh lint rule). The signed-out notice (429/unavailable) takes
    precedence over `?authError` copy so a transient `/api/me` failure can't
    show a signed-in user a false allowlist rejection; junk flag values render
    nothing. `signOut()` returns `Promise<boolean>` and clears state only on
    proof the session is gone: 2xx, or 401/403 (nothing left to destroy). A
    429 (the auth limiter refuses before `req.logout()` runs), a 5xx (the
    logout callback can error with the session alive), or a network failure
    keeps the user signed in with retry copy and an in-flight-disabled button
    (security pass + review findings). `replaceState` uses the parsed
    absolute URL (a `//host` path would otherwise throw `SecurityError`).
  - handoffs: M3+ — screens mount inside `AppShell`; consume auth via
    `useAuth()` from `apps/web/src/auth/authContext`; anything fetched through
    `apiFetch` inherits 401 → sign-in automatically. Known gaps: a rate-limited
    sign-in navigation shows the API's raw 429 JSON (top-level navigation,
    outside the SPA); no CSP headers yet — cheap future hardening.
  - accept:
    - Unauthenticated users see the sign-in screen; authenticated users see the app shell, resolved from `GET /api/me` on load.
    - A `401` from any API call returns the user to the sign-in screen.
    - Sign-out clears client state and the server session; the allowlist-rejection error is shown as readable copy.

---

## M3 — Tasks CRUD and lazy rollover

- [x] **M3-T1 — Shared task contracts and request validation** — done 2026-11-10 (on branch `m3-t1`, awaiting human review + merge)
  - depends-on: M2-T5
  - files: `packages/shared/src/task.ts`, `apps/api/src/routes/tasks.schema.ts`
  - notes: also added `apps/api/src/middleware/validate.ts` (in-scope per task
    brief) and its `express.d.ts` augmentation. Priority range settled at 1–3
    (1 = highest); update accepts `null` to clear `project`/`estimateMin`/
    `dueAt` (gate-approved). `CreateTaskInput` excludes `status`/`source` —
    server assigns `TODO`; the Prisma default for `source` is `DUMP`, so the
    M3-T2 service must set `MANUAL` explicitly on API creates. Schema↔contract
    drift guard is bidirectional (assignability + `keyof` both ways); blind
    spot: refinement-only changes. `dueAt` accepts the `Z` form only.
    `TASK_PROJECT_MAX_LENGTH = 200`, title max 500.
  - handoffs: M3-T2 — mount validators and read payloads only via
    `const v = validate(schema, source)` + `v.data(req)` (Symbol-keyed slots;
    never read `req.validated` directly, never write `req.query`). Per-source
    validators report one source per 400 round trip (deliberate). "Used by
    both apps" is half-met until M3-T4 imports the task types in `apps/web`
    (web typechecks against the exports today). Async schemas unsupported in
    `validate` (throws → 500); `params`-source path exists but is untested.
  - accept:
    - Task DTOs, `TaskStatus`/`TaskSource`/priority types, and create/update payload shapes are exported from `packages/shared` and used by both apps.
    - Validation rejects unknown fields, out-of-range priority, and non-positive `estimateMin`, returning `400` with a field-level message.

- [x] **M3-T2 — Task service and CRUD routes** — done 2026-11-10 (on branch `m3-t2`, awaiting human review + merge)
  - depends-on: M3-T1
  - files: `apps/api/src/services/tasks.ts`, `apps/api/src/routes/tasks.ts`, `apps/api/src/routes/tasks.test.ts`
  - notes: `listTasks`/`createTask`/`updateTask`/`deleteTask`, Prisma client
    injectable (`TaskClient`, narrowed to the five statements plus
    `$transaction`) as in `services/integrations.ts`. One `TASK_SELECT`
    (`satisfies Record<keyof Task, true>` — a DTO field added without being
    selected fails the build) feeds `toTaskDto`, which maps field by field and
    `toISOString()`s the three timestamps: no Prisma row ever leaves the
    module. Ownership is enforced by the statement, not by an application-level
    comparison: `updateMany`/`deleteMany` on `{ id, userId }`, `count === 0` →
    `AppError(404, "Not Found")` — the same wire text as the path-less 404, so
    a foreign task is indistinguishable from one that never existed. The update
    reads the row back inside an interactive `$transaction` (every inner query
    through `tx`) because `updateMany` returns only a count. `source: "MANUAL"`
    is set explicitly (the column defaults to `DUMP`); `status` is left to the
    column default, which is `TODO` for every writer. Routes are a plain
    `Router` with no try/catch (Express 5 forwards rejections) and read input
    only through `validate(...).data(req)`; `GET` answers a bare JSON array
    (no envelope — single user, no pagination), `POST` 201 + DTO, `PATCH` 200 +
    the updated DTO, `DELETE` 204 empty.
  - deviations (both approved at the gate): `taskIdParamsSchema` added to
    `routes/tasks.schema.ts` (outside this task's file list) — a lenient
    charset+length check, deliberately not `z.cuid()`, so a garbage `:id` is a
    400 before any DB access and the schema's id format can change freely.
    List order adds `createdAt asc` after `priority`/`dueAt` (accept criterion
    names only the first two): without it, equal-priority undated tasks come
    back in whatever order Postgres chose and the list reshuffles between
    requests.
  - resolved (review, against real Postgres): `PATCH` with an empty body `{}`
    was _not_ a 200 no-op. `updateMany` with `data: {}` matches zero rows, so
    the `count === 0` branch answered 404 for a task that exists and belongs to
    the caller. Fixed in the schema, not the service: `updateTaskSchema` now
    carries a `.refine` requiring at least one known key (`undefined` values
    count as absent, since Prisma ignores them), so an empty patch is a 400
    `Validation failed` with the message under `_root` (`ROOT_FIELD_KEY`) — an
    empty patch is a client bug, not a request to serve.
  - resolved (security review): `estimateMin` validated with `z.int()`, which
    tops out at `MAX_SAFE_INTEGER` — a value past int32 passed validation and
    would overflow the Postgres `int4` column into a 500. Now `z.int32()`, so
    it's a 400 at the boundary. Inherited from M3-T1's schema but first
    reachable once these routes existed.
  - handoffs: M3-T3 — rollover writes `Task` rows too; keep it in
    `services/rollover.ts` but reuse this module's rule that every `where`
    carries `userId`. M3-T4 — the list endpoint returns `Task[]` as a bare
    array and `PATCH` returns the updated `Task`, so the web app never needs a
    re-fetch after a status change. M5-T3 — bulk create from a brain dump must
    _not_ reuse `createTask` as-is: it pins `source: "MANUAL"`. Tests mock
    `@mise/db` at the module boundary (the routes call the services with the
    default client); `TaskClient`/`TaskTransactionClient` are exported for
    service-level doubles, and an interactive-transaction double is just
    `$transaction: (run) => run(txDouble)`. Known gap: the hand-written
    narrowed Prisma arg interfaces in `services/tasks.ts` are only as true as
    the hand that wrote them — a mocked client satisfies them by construction,
    so the suite cannot tell whether real Prisma/Postgres accepts the
    statement (this is exactly how the empty-`data` 404 above survived to
    review, where it was caught by hand against an ephemeral Postgres).
    Catching that bug class needs a DB-backed test.
  - accept:
    - `GET/POST /api/tasks`, `PATCH/DELETE /api/tasks/:id` work; list supports filtering by status and sorts by priority then `dueAt`.
    - Every query includes `userId` in its `where`; a task belonging to another user returns `404`, not `403` or the row.
    - Tests cover create, list filtering, update (including status transition to `DONE`), delete, and cross-user isolation.

- [x] **M3-T3 — Lazy day rollover with deferCount** — done 2026-11-12 (on branch `m3-t3`, awaiting human review + merge)
  - depends-on: M3-T2
  - files: `apps/db/prisma/schema.prisma`, `apps/db/prisma/migrations/`, `apps/db/prisma.config.ts`, `apps/api/src/services/rollover.ts`, `apps/api/src/middleware/rollover.ts`, `apps/api/src/auth/session.ts`, `apps/api/src/services/rollover.test.ts`, `apps/api/src/middleware/rollover.test.ts`
  - note: wired as a sibling middleware mounted after `requireAuth` instead of
    inside `requireAuth.ts` (approved deviation — the gate stays single-purpose;
    a rollover failure logs and the request proceeds). Approved scope additions:
    `prisma.config.ts` declares `user_sessions` as an external table so
    `migrate dev` never drifts on or drops it, the `create_user_sessions`
    migration now creates the session table (DDL copied from connect-pg-simple's
    `table.sql`) and `session.ts` sets `createTableIfMissing: false` — the
    runtime role no longer needs `CREATE`. `prisma`/`@prisma/client` are pinned
    exactly (the external-table guard rides an experimental config flag).
    Local day comes from the user's `User.timezone` column (default UTC) —
    M3-T5 superseded the `USER_TZ` env var this task originally read.
  - accept:
    - Adds `User.lastRolloverOn DateTime? @db.Date` via a Prisma migration (no hand edits, no `db push`).
    - On the first authenticated request of a new local day, unfinished (`TODO`/`IN_PROGRESS`) tasks increment `deferCount` once and `lastRolloverOn` advances; a second request the same day is a no-op.
    - Rollover runs in a transaction and is skipped entirely for days the app wasn't opened (no catch-up multi-increment).

- [x] **M3-T4 — Web task list screen** — done 2026-11-16 (on branch `m3-t4`, awaiting human review + merge) (parallel-ok with M4-T1)
  - depends-on: M3-T2
  - files: `apps/web/src/pages/Tasks.tsx`, `apps/web/src/api/tasks.ts`, `apps/web/src/components/TaskRow.tsx`, `apps/web/src/pages/Tasks.test.tsx`
  - note: `DROPPED` sits behind a "Show dropped (n)" toggle below the three
    groups (call left open by the dispatch) — dropped tasks are noise on a
    working screen. Rollback is per row, not whole-list, so concurrent
    mutations on other rows survive one failing; in-flight row ids are held in
    a pending set that freezes that row's controls. A failed create restores
    the submitted form values so a 400 is corrected, not retyped; its field
    messages render under the matching inputs. The client re-sorts with the
    server's comparator (priority, `dueAt` nulls last, `createdAt`) so
    optimistic rows land where a re-fetch would put them.
  - deviations: `apps/web/src/App.tsx` and `App.test.tsx` touched (outside the
    file list) to make the signed-in default view the task list — the shell's
    test harness gained a default `GET /api/tasks → []` route, `renderShell`
    now waits for the list to settle, and the mid-session-expiry test
    re-routes its 401 after mount since the shell itself now reads
    `/api/tasks`.
  - resolved (self-review via code-reviewer, pre-merge): a create 400 whose
    `fields` named no rendered input (e.g. the validator's `_root` key)
    vanished without copy — unrenderable fields now fall through to the
    generic line; an out-of-range `datetime-local` could throw `RangeError`
    from `toISOString()` before any request — both submit paths now guard and
    show a field message; submit controls now restore keyboard focus after
    settling (the Settings pattern); row action buttons carry the task title
    in their accessible names (N bare "Edit" buttons were indistinguishable);
    the create form's duplicate "normal priority" spelling dropped. Tests
    added for the unrenderable-400 fallback, per-row rollback isolation with
    a frozen in-flight row, sort order (fixtures chosen so sorted and append
    order differ; undated-last pinned via an authoritative PATCH response
    re-sorting a row), and settle-time focus restoration (restored, left
    alone when the user moved on, and per-row). The verify pass also caught
    the due-date guard returning before the mutation banner was cleared —
    both message slots now clear before any validation can return early.
  - known gaps (flagged, deliberately not fixed here): the API passes zod's
    raw issue text through as field copy (`validate.ts`, an API-side task);
    due-date entry/display uses the device zone, not `User.timezone` from
    M3-T5; nothing on this screen sets `IN_PROGRESS` — M4's session flow owns
    that transition, and unchecking a done task always returns it to `TODO`.
  - accept:
    - Tasks render grouped by status with inline create, edit, complete, and delete; optimistic updates roll back on API error.
    - `deferCount > 0` is visible on the row; estimate and project are shown when present.

---

- [x] **M3-T5 — Per-user timezone: detection + settings control** — done 2026-11-15 (on branch `m3-t3` atop M3-T3, awaiting human review + merge)
  - depends-on: M3-T3
  - note: detection writes go to their own `PATCH /api/settings/detected` (204) —
    a conditional `updateMany` that only applies while `timezoneSource` is still
    `DETECTED` and leaves it `DETECTED`, so a travelling user keeps auto-updating
    until they explicitly choose in settings (`PATCH /api/settings`, which sets
    `EXPLICIT`). Mid-day zone change: moving west skips one boundary, moving
    east can add one extra increment — once, by design. The zone refine accepts
    anything ICU resolves (offset forms like `+05:00`, legacy aliases), stored
    uncanonicalized — known gap, day boundaries still correct. Navigation is an
    AppShell header toggle (no router — routing arrives with M3-T4 if wanted).
    Follow-up (quick path, 2026-11-16): `POST /api/settings/resume-detection`
    turns an explicit choice back to `DETECTED` (zone kept; the settings screen
    names the source and offers "Detect automatically", which reverts and then
    immediately submits the browser zone through the detection path).
  - handoffs: rollover now reads `User.timezone` inside its transaction, one
    extra statement per authenticated request; a pre-read that skips the
    transaction when `lastRolloverOn` is already today would remove it — do
    only if request latency ever matters. Web keyboard-activation tests need
    `@testing-library/user-event` as a devDependency if wanted.
  - files: `apps/db/prisma/schema.prisma`, `apps/db/prisma/migrations/`, `packages/shared/`, `apps/api/src/services/rollover.ts`, `apps/api/src/routes/settings.ts` (new), `apps/web/src/pages/Settings.tsx` (new), `apps/web/src/api/settings.ts` (new)
  - note: supersedes `USER_TZ` from M3-T3 — retire the env var (remove from
    `.env.example` and the boot-time validation; nothing to unset in Vercel if
    it was never added). Detection fills `User.timezone` only while the user
    has not explicitly chosen one; once set in settings, detection never
    overwrites it (travel must not silently move the rollover boundary).
  - accept:
    - `User.timezone String @default("UTC")` plus a `timezoneSource`
      (detected vs explicit) or equivalent flag, added via Prisma migration.
    - `rolloverIfNeeded` reads the user's stored timezone (no env lookup);
      the atomic claim-then-increment semantics and tests from M3-T3 hold.
    - Settings endpoint (PATCH) validates the IANA name server-side via
      `Intl.DateTimeFormat` and rejects invalid zones with a 400; every query
      scoped by `userId`.
    - Web detects the browser zone via
      `Intl.DateTimeFormat().resolvedOptions().timeZone` after sign-in and
      submits it only when the stored choice is not explicit; a minimal
      settings screen shows the current zone and lets the user change it.
    - Tests cover: rollover using a per-user zone (boundary case per user),
      detected-never-overwrites-explicit, invalid zone rejected, settings
      round-trip.

## M4 — Multi-task Pomodoro

- [x] **M4-T1 — Shared session contracts** — done 2026-11-16, merged `7b424e4`
  - depends-on: M3-T1
  - files: `packages/shared/src/session.ts`, `apps/api/src/routes/sessions.schema.ts`, `apps/api/src/routes/id.schema.ts`
  - note (recorded by master session — the task agent didn't tick this entry):
    id-shape check factored into `routes/id.schema.ts`, now shared by the task
    and session schemas. Contracts include `ExtendSessionInput` (route lands in
    M4-T2 as `PATCH /api/sessions/:id`, new total must exceed current).
  - accept:
    - Types for session start (plannedMin, taskIds), active-session state, segment switch, and end payload (per-task outcome + note) are exported and consumed by both apps.
    - Validation rejects empty task lists, unknown `plannedMin` values outside {25, 50, 90, custom-positive}, and duplicate taskIds.

- [x] **M4-T2 — Session start service and route** — done 2026-11-16, commit
      `e48c179` on branch `m4-t2`, awaiting merge
  - depends-on: M4-T1
  - files: `apps/api/src/services/sessions.ts`, `apps/api/src/routes/sessions.ts`, `apps/api/src/routes/sessions.test.ts` (+ mount in `apps/api/src/app.ts`)
  - note: extend surface from the T1 design call landed here as
    `PATCH /api/sessions/:id` (`extendSession`, upward-only, 404/409/400
    taxonomy; ended-session gate enforced in the `updateMany` where). Repo's
    first 409. Gate-1 decisions: no `sortOrder` column (input order survives
    only in the start response — M4-T5 picks a deterministic order), no
    `Task.status` writes in this task. Known limit: concurrent double-start
    race is advisory-only (documented in the module, untestable in the mock
    harness).
  - accept:
    - `POST /api/sessions` creates the `Session`, one `SessionTask` per task, and an open `SessionSegment` for the first task, in a single transaction.
    - All referenced tasks are verified to belong to the caller; a foreign taskId fails the whole request with `404` and creates nothing.
    - Starting a session while another is open returns `409` rather than creating a second open session.

- [x] **M4-T3 — Segment switching route** — done 2026-11-17, commit on branch
      `m4-t3` (worktree `../mise-planner-wt-m4-t3`), awaiting merge
  - depends-on: M4-T2
  - files: `apps/api/src/services/sessions.ts`, `apps/api/src/routes/sessions.ts`, `apps/api/src/routes/sessions.test.ts`
  - note: same-task switch is a documented no-op (200, zero writes — UI
    double-tap cannot create zero-length segments). Close is write-time gated
    (`endedAt: null` + `session: { userId, endedAt: null }`, `count 0` → 409);
    an open session with no open segment self-heals (create only). Gate-1
    decisions: self-heal over 409; relation gate on the close.
  - carry into M4-T4 (reviewer finding): the self-heal create has no
    write-time gate on `session.endedAt` — unreachable until an end route
    exists, but end racing a switch could orphan an open segment. M4-T4 must
    take a session row lock or re-check `endedAt: null` after its writes.
  - accept:
    - `POST /api/sessions/:id/switch` closes the open segment with `endedAt` and opens one for the new task, atomically; exactly one segment is open afterward.
    - Switching to a task not in the session returns `400`; switching in an ended session returns `409`.
    - Tests assert segment timestamps are contiguous (previous `endedAt` equals next `startedAt`).

- [x] **M4-T4 — Session end: outcomes, notes, even-split fallback** — done
      2026-11-21, commit on branch `m4-t4` (worktree
      `../mise-planner-wt-m4-t4`), awaiting merge
  - depends-on: M4-T3
  - files: `apps/api/src/services/sessions.ts`, `apps/api/src/routes/sessions.ts`, `apps/api/src/routes/sessions.test.ts`
  - note: outcome set must equal the session's task set (field-level 400
    before any write). `PARTIAL` → `Task.status IN_PROGRESS` (product call:
    partially-worked is by definition in progress). Even-split requires the
    lone segment to be open; a lone closed segment ends untouched. M4-T3
    carry-over closed: gated session stamp as row lock, close-all gated on
    `startedAt <= now`, self-heal no-op gate, backwards-clock clamp to
    session start, and a final in-transaction probe — no commit leaves an
    ended session with an open segment; lost races surface as `409`. The
    probe is a read: it protects only while every segment insert stays
    write-time gated.
  - carry into M4-T7: the end route's `409` carries no detail — the end
    dialog must disambiguate "retry" from "already ended" via its own
    active-session read.
  - accept:
    - `POST /api/sessions/:id/end` closes the open segment, sets `Session.endedAt`, and records `outcome` + `note` per `SessionTask`.
    - If no switch ever occurred and the session had multiple tasks, elapsed time is split evenly into one segment per task; the single-task case keeps its one segment unchanged.
    - Tasks marked `DONE` update the underlying `Task.status`; ending an already-ended session returns `409`.

- [x] **M4-T5 — Active session resume and prior "where I left off" notes** —
      done 2026-11-22, commit `e69a78c` on branch `m4-t5` (worktree
      `../mise-planner-wt-m4-t5`), awaiting merge
  - depends-on: M4-T4
  - files: `apps/api/src/routes/sessions.ts`, `apps/api/src/services/sessions.ts`, `apps/api/src/routes/sessions.test.ts`
  - note: `lastNote` is populated only by `GET /active` (gate-1 scope call);
    start/switch/extend responses keep `lastNote: null`, so the timer screen
    must call `/active` after start to show prior notes. A note-less recent
    session does not shadow an older noted one (`note: { not: null }` filter).
    Open-session probe orders by `startedAt desc` for a deterministic resume
    if the documented concurrent-start race ever fires. 204 (not JSON null)
    when nothing is open; web maps it to null.
  - carry into M4-T6: client must fetch `/active` right after session start
    for the "where I left off" display (start response carries nulls).
  - carry (low, someday): prior-note read is unbounded and sorts on
    unindexed `session.endedAt`; a `take`/narrower select is the lever if
    `SessionTask` ever grows. Transaction docstrings overstate snapshot
    isolation under READ COMMITTED (same pre-existing wording in
    `readActiveSession`).
  - accept:
    - `GET /api/sessions/active` returns the open session with server `startedAt`, `plannedMin`, tasks, and the currently open segment — enough to rebuild the timer after a refresh.
    - Each task in the payload includes the most recent prior-session `note` for that task, or `null`.
    - Returns `204`/null cleanly when no session is open.

- [x] **M4-T6 — Web Pomodoro timer screen** — done 2026-11-24, commit
      `5e9fd10` on branch `m4-t6` (worktree `../mise-planner-wt-m4-t6`),
      awaiting merge
  - depends-on: M4-T5
  - files: `apps/web/src/pages/Focus.tsx`, `apps/web/src/components/Timer.tsx`, `apps/web/src/api/sessions.ts` (also `apps/web/src/components/timerClock.ts`, `apps/web/src/App.tsx`)
  - note: `remainingMs` lives in `components/timerClock.ts` (react-refresh
    lint forbids non-component exports from component files; same pattern as
    `authContext.ts`). One shared in-flight guard covers start/switch/extend —
    review caught a stale-response race between concurrent switch and extend.
    Setup picker caps at 20 tasks mirroring `SESSION_TASKS_MAX`. Nav dot state
    is a single `/active` read in `AppShell` on mount, no polling. End button
    ships disabled — finish flow is M4-T7.
  - carry into M4-T7: wire the end dialog to `Focus`'s `onEnd` prop and the
    already-exported `endSession` in `apps/web/src/api/sessions.ts` (unused
    and untested until then).
  - accept:
    - Countdown is computed client-side from the server `startedAt`, so a refresh or tab restore shows the correct remaining time.
    - Task switcher calls the switch route and highlights the active task; extend adds time without creating a new session.
    - Prior "where I left off" note is visible for each task at session start.

- [x] **M4-T7 — Web end-of-session outcome and notes modal** — done 2026-11-30,
      commit `d256304` on branch `m4-t7`, awaiting merge
  - depends-on: M4-T6
  - files: `apps/web/src/components/SessionEndDialog.tsx` (+ tests),
    `apps/web/src/components/messageClasses.ts`, `apps/web/src/pages/Focus.tsx`,
    `apps/web/src/components/Timer.tsx` (`onExpiredChange`)
  - note: dialog stays mounted per session (`key={session.id}`) so answers
    survive cancel/reopen; `onSubmit` returns a boolean so a hand-off the
    parent refuses never latches the double-submit guard; success and 409
    both settle to setup (409 adds a notice) and clear session-scoped state
    (`picked`, `expired`, errors). Even-split inferred client-side from
    `openSegment.startedAt === session.startedAt`. Live keyboard/visual pass
    done by Savan (Tab trap unverifiable in jsdom).
  - follow-ups queued below: extend-from-now when expired; server-side task
    status check on session start.
  - accept:
    - On timer completion or manual stop, each session task gets a done/partial/not-started choice and an optional note; submit calls the end route once.
    - If no task switching occurred with multiple tasks, the UI explains the even-split fallback before submitting.

- [x] **M4-T8 — Extend means "from now" once the timer has expired** — done 2026-11-30, merged `261c427` (ticked by master session)
  - depends-on: M4-T7
  - files: `apps/web/src/pages/Focus.tsx`, `apps/web/src/pages/Focus.test.tsx`
  - why: today "Add 10 min" raises the planned total, so overrun eats the
    extension (expired 3 min ago → 7 min on the clock; overrun past 10 min →
    the button visibly does nothing). Client-only fix: when expired, send
    `plannedMin = ceil(elapsedMin) + added` — the extend route already accepts
    any larger total.
  - accept:
    - Pressing an extend button while expired always yields the full added
      time on the clock; the pre-expiry behavior (raise the total) is
      unchanged.
    - A test covers the overrun case, including overrun longer than the
      extension.

- [x] **M4-T9 — Session start rejects non-open tasks (defense in depth)** — done 2026-11-30, merged `9e7cea1` (ticked by master session)
  - depends-on: M4-T2
  - files: `apps/api/src/services/sessions.ts`, `apps/api/src/routes/sessions.test.ts`
  - why: the start service validates task ownership but not status, so a
    stale client could open a session on a completed task (found during
    M4-T7 review; the web client can no longer produce that payload).
  - accept:
    - `POST /api/sessions` with any non-open taskId fails the whole request
      (`400` or `409`, matching the route's existing error taxonomy) and
      creates nothing.

---

## M5 — Brain-dump → Claude → editable preview → save

- [x] **M5-T1 — Claude structured-output parsing service** — done 2026-11-30 (on branch `m5-t1`, awaiting human review + merge)
  - depends-on: M3-T1
  - files: `packages/shared/src/parsedTask.ts`, `apps/api/src/services/claudeParser.ts`, `apps/api/src/services/claudeParser.test.ts`
  - accept:
    - Service calls the Claude API with a tool/structured-output schema returning title, project, `estimateMin`, priority, and inferred `dueAt`; output is validated before returning.
    - Dump text, prompts, and API responses are never logged; failures surface a generic error.
    - Tests run against a mocked client and cover a valid parse, a schema-violating response, and an API error.

- [x] **M5-T2 — Brain-dump parse route** — done 2026-11-30 (on branch `m5-t2`, awaiting human review + merge; live-tested against the real API)
  - depends-on: M5-T1, M2-T5
  - files: `apps/api/src/routes/dump.ts`, `apps/api/src/routes/dump.test.ts`
  - accept:
    - `POST /api/dump/parse` accepts raw text, returns parsed candidate tasks, and persists nothing.
    - Input length cap and a simple per-user request guard return `400`/`429` instead of calling Claude.
    - `timezone` is validated as a real IANA zone (e.g. an `Intl` check) before it reaches `parseBrainDump`: a client-supplied zone must never land in the system prompt unvalidated (M5-T1 review finding).

- [x] **M5-T3 — Bulk task save route** — done 2026-12-02 (on branch `m5-t3`, awaiting human review + merge; live-tested over HTTP against an ephemeral Postgres)
  - depends-on: M5-T2, M3-T2
  - files: `apps/api/src/services/tasks.ts`, `apps/api/src/routes/tasks.ts`
  - accept:
    - `POST /api/tasks/bulk` creates all submitted tasks in one transaction with `source = DUMP` and the caller's `userId`.
    - A single invalid item rejects the whole batch with `400`; nothing is partially written.

- [x] **M5-T4 — Web brain-dump screen with editable preview** — done 2026-12-04 (on branch `m5-t4`, awaiting human review + merge; live-smoked in the browser: real parse + bulk save)
  - depends-on: M5-T3
  - files: `apps/web/src/pages/Dump.tsx`, `apps/web/src/components/ParsedTaskTable.tsx`, `apps/web/src/api/dump.ts`
  - accept:
    - Textarea → parse → editable preview table where every field can be changed and rows removed before saving.
    - Save posts the edited rows to the bulk route and lands on the task list showing the new tasks; parse errors are recoverable without losing the typed text.

---

## M6 — Google Calendar read and plan-my-day

- [x] **M6-T1 — DailyPlan / PlanBlock migration** — done 2026-12-04 (on branch `m6-t1`, awaiting human review + merge)
  - depends-on: M1-T4
  - files: `apps/db/prisma/schema.prisma`, `apps/db/prisma/migrations/`
  - accept:
    - `DailyPlan` and `PlanBlock` are uncommented exactly as specified in `docs/spec.md` and a new migration creates both tables with the documented unique/index constraints.
    - `prisma migrate deploy` applies cleanly on top of the existing history; no earlier migration is edited.
  - note: migration `20261204191546_add_daily_plan` — the two `CREATE TABLE`s,
    the `DailyPlan_userId_date_key` unique index, both `PlanBlock` FK indexes,
    and three cascading foreign keys; no existing table altered.

- [x] **M6-T2 — Google Calendar client and free-block computation [review: line-by-line]** — done 2026-12-07 (on branch `m6-t2`, awaiting human line-by-line review + merge; live-smoked against the real freeBusy API: busy event + free blocks correct for an 08:00–22:00 America/Chicago day, and the expired-grant path returned the exact re-auth 503 with a token-free stack)
  - depends-on: M2-T6
  - files: `apps/api/src/services/googleCalendar.ts`, `apps/api/src/services/googleCalendar.test.ts`
  - accept:
    - Access token is decrypted through the single crypto module, refreshed on `401`, and the refreshed token is re-encrypted and persisted; decrypted tokens are never logged or returned from the service.
    - Busy events for the caller's day are fetched read-only and inverted into free blocks within configurable working hours, merging overlaps and dropping sub-minimum gaps.
    - Tests use a mocked Google client and cover refresh, all-day events, and a fully booked day.
  - note: raw-fetch client (no googleapis), injectable `{fetch, db}`; also adds
    `zonedTimeToUtc` to `apps/api/src/timezone.ts` (additive, called for by the
    approved plan). Security pass closed a fail-open: a freeBusy response
    missing `calendars.primary` now errors (`missing calendar`) instead of
    reading as a free day. Post-refresh 401 and a narrowed refresh grant both
    map to the re-auth error before any retry. 97 tests, mutation-verified.
  - handoffs: M6-T3/T4 — the re-auth `AppError(503, GOOGLE_REAUTH_MESSAGE)` is
    indistinguishable on the wire from the transient upstream 503 (errorHandler
    strips ≥500 messages): the route layer must add an error code before
    surfacing it. The route must validate `date` before calling
    `getFreeBlocksForDay` (its `zonedTimeToUtc` calls assume a representable
    instant). Deferred smalls: response body/array size caps, per-zone `Intl`
    formatter caching, concurrent-refresh race (last write wins, fine for one
    user), share `splitScopes` from `integrations.ts` instead of the local
    split, direct `zonedTimeToUtc` cases in `timezone.test.ts`, Google quota
    `403 rateLimitExceeded` currently maps non-transient. Requires the Google
    Calendar API enabled in the GCP project (was off; enabled 2026-12-07).

- [x] **M6-T3 — Day planning service** — done 2026-12-08 (on branch `m6-t3`, awaiting human review + merge; 44 planner tests, full api suite 884 green, typecheck/lint clean; ordering is deterministic down to an `id` tiebreak because bulk-created tasks share one `createdAt`; live DB smoke deferred to M6-T4 with the routes)
  - depends-on: M6-T1, M6-T2
  - files: `apps/api/src/services/planner.ts`, `apps/api/src/services/planner.test.ts`, plus `packages/shared/src/plan.ts` + barrel line (DTOs shared with the web timeline — addition beyond the declared list, approved at gate 1)
  - accept:
    - Fits unfinished tasks into free blocks ordered by due date, then priority, then `deferCount`, respecting `estimateMin` and leaving unplaceable tasks in an explicit overflow list.
    - Persists one `DailyPlan` per `userId`+date with ordered `PlanBlock` rows in a transaction; re-planning replaces blocks rather than duplicating them.
    - Tasks without an estimate get a documented default duration.

- [x] **M6-T4 — Plan routes** — done 2026-12-09 (on branch `m6-t4`, awaiting human review + merge; 944 api tests green, typecheck/lint clean; live-smoked against dev Neon + real Google Calendar: 401/204/200 paths, 4 rounds of concurrent double-POSTs → exactly one `DailyPlan` row DB-verified, PATCH happy/400/404 paths, 21st POST in 5 min → 429. The concurrent-POST race is closed in the service, not the route: `planDay`'s upsert now writes `date` so the existing-row path takes a row lock before `deleteMany`; first-plan-of-day INSERTs can still race, loser throws P2002, route retries once. Gate-1 additions beyond the declared file list: `routes/plan.schema.ts` + test (strict PATCH schema, times both-or-neither per Savan's call), `services/planner.ts` + test (serialization + `updatePlanBlock` with ownership via the plan join, times constrained to the plan's user-local day), `timezone.ts` + test (`localDay`, unusable-zone fallback to UTC). Deferred to M6-T5: error `code` field on the re-auth 503 `ApiError`.)
  - depends-on: M6-T3
  - files: `apps/api/src/routes/plan.ts`, `apps/api/src/routes/plan.test.ts`, plus `apps/api/src/routes/plan.schema.ts`(+test), `apps/api/src/services/planner.ts`(+test), `apps/api/src/timezone.ts`(+test), `apps/api/src/app.ts`
  - accept:
    - `GET /api/plan/today` returns the stored plan (or null), `POST /api/plan/today` generates/regenerates it, `PATCH /api/plan/blocks/:id` adjusts a block's times or order.
    - All reads and writes are scoped by `userId`; another user's plan or block returns `404`.
    - Concurrent `POST /api/plan/today` requests for the same day are serialized (or made idempotent) — `planDay` documents a READ COMMITTED race that can duplicate blocks / surface P2002; the service deferred serialization to this route layer.

- [x] **M6-T5 — Web day-plan timeline** (parallel-ok with M7-T1) — done 2026-12-10 (on branch `m6-t5`, awaiting human review + merge; 327 web + 944 api tests green, typecheck/lint/format clean; live-smoked in the browser against dev Neon + real Google Calendar: POST/re-plan, busy context, overflow, inline edit persisted across reload, end-before-start field error, start-session → Focus and the 409 → Go to Focus path. Gate-1 additions beyond the declared file list: `packages/shared/src/plan.ts` `UpdatePlanBlockInput`, `apps/web/src/components/planTimelineGeometry.ts`(+test) — pure window/geometry/time helpers (named to avoid a case-insensitive-FS clash with `PlanTimeline.tsx`), `App.tsx` nav (Capture, Plan, Today, Focus, Settings per Savan's call). Review fix: proportional card positioning clipped short blocks — cards now normal flow, proportionality kept only in a thin non-interactive day bar. Still deferred from M6-T4: error `code` field on the re-auth 503 `ApiError` — Savan chose a separate task.)
  - depends-on: M6-T4
  - files: `apps/web/src/pages/Plan.tsx`, `apps/web/src/components/PlanTimeline.tsx`, `apps/web/src/api/plan.ts`
  - accept:
    - "Plan my day" generates and renders a timeline of blocks with calendar busy time shown as context; overflow tasks are listed separately.
    - A block can start a Pomodoro session for its task, and block times can be edited inline and persisted.

---

## M7 — End-of-day summary

- [x] **M7-T1 — Summary service and route** — done 2026-12-10 (on branch `m7-t1`, awaiting human review + merge; 998 api tests green incl. 54 new, typecheck/lint/format clean; live-smoked against dev Neon on an isolated port: 401 unauth, 400 garbage date, 200 today with real clamped-open-segment data, 200 empty shape on a past day. Gate-1 additions beyond the declared file list: `packages/shared/src/summary.ts` DTO (+barrel), `apps/api/src/routes/summary.schema.ts`, `apps/api/src/services/summary.test.ts`. Approved deviation: today-default resolved in `getDaySummary`, not the route — one `User` read. Semantics for M7-T2 display copy: latest SessionTask wins wholesale, so a later no-outcome row shadows an earlier same-day DONE in `counts.completed`; `counts.deferred` is as-of-now, not frozen to the queried day; a segment left open days ago reports a full day on intervening past days.)
  - depends-on: M4-T4, M6-T1
  - files: `apps/api/src/services/summary.ts`, `apps/api/src/routes/summary.ts`, `apps/api/src/routes/summary.test.ts`
  - accept:
    - `GET /api/summary?date=` returns per-task planned minutes (from `PlanBlock`) vs actual minutes (summed from `SessionSegment`), task outcomes, completed/deferred counts, and unplanned time worked.
    - Open segments on the queried day are excluded or clamped to now, not counted as zero-length.
    - Scoped by `userId`; returns an empty-but-valid shape for a day with no data.

- [x] **M7-T2 — Web end-of-day summary screen** — done 2026-12-14 (on branch `m7-t2`, awaiting human review + merge; 391 web tests green incl. 63 new, typecheck/lint/format clean; live-smoked twice in signed-in Chrome against the dev stack — date param correct on every navigation, empty/error/deferred states exercised for real. Beyond the declared file list: `apps/web/src/components/summaryFormat.ts` (+tests), `Summary.test.tsx`, nav wiring in `App.tsx` (+test). Gate-1 amendments: Summary inserted before Settings without reordering tabs; no back-limit on the picker. Gate-2 product calls: empty days show a live "N tasks deferred and waiting." line; typed future dates clamp to today. Fix loop caught and fixed: focus dropped to body when Next disabled itself (live-verified fix), missing result announcement (persistent role="status"), clamp-onto-today stranded spinner, keyboard-scrollable table wrapper. Known follow-ups: per-keystroke fetch on partially-typed dates (debounce ticket); 375px visual pass not runnable in sandbox, wrapper CSS verified by inspection.)
  - depends-on: M7-T1
  - files: `apps/web/src/pages/Summary.tsx`, `apps/web/src/api/summary.ts`
  - accept:
    - Shows planned vs actual per task with totals, completed/deferred counts, and the day's notes; a date picker loads prior days.

- [x] **M7-T3 — MVP end-to-end verification, docs pass, and type-aware lint** — done 2026-12-28 (on branch `m7-t3`, awaiting human review + merge; 998 api + 391 web tests green, typecheck/lint/format clean). Verification is two parts, and only the first covers the authed loop:
  - **Operator live-use attestation (Savan, supplied 2026-12-28):** ran Mise as his daily driver in production for multiple days in 2026-12 (after M7-T2, 2026-12-14; exact days not recorded) — sign-in, morning dumps parsed by Claude, plan-my-day against his real Google Calendar, multi-task Pomodoro sessions with switching/extend/notes, overnight rollover with deferral badges, end-of-day summaries. No functional defects; five enhancements recorded in the Post-MVP backlog below.
  - **Agent API-level evidence** against `https://mise-planner-dusky.vercel.app`, 2026-12-28T14:10Z. The agent has no browser/OAuth session, so it did **not** exercise any authed flow — the attestation above is the only evidence for those. Actual `curl -s -w " [%{http_code}]"` output:

    ```
    GET  /api/health      {"status":"ok","uptime":0.918722335} [200]
    GET  /api/me          {"error":"Unauthorized"} [401]
    GET  /api/tasks       {"error":"Unauthorized"} [401]
    GET  /api/sessions    {"error":"Unauthorized"} [401]
    POST /api/dump/parse  {"error":"Unauthorized"} [401]
    GET  /api/plan/today  {"error":"Unauthorized"} [401]
    GET  /api/summary     {"error":"Unauthorized"} [401]
    GET  /api/settings    {"error":"Unauthorized"} [401]
    GET  /                HTTP/2 200, content-type: text/html; charset=utf-8, <title>Mise</title>
    ```

    The web root references `/assets/index-BIyPBWt8.js` and `/assets/index-D9yQz2vh.css` — the same hashes a local `npm run build` of this tree produces.

  - **Docs:** six MVP boxes ticked in `docs/spec.md`; spec trued up for `User.timezone`/`timezoneSource`/`TimezoneSource`, `lastRolloverOn`, the landed `DailyPlan` migration, and the `user_sessions` table being migration-created. `.env.example` audited against every var the code reads (`requireEnv`, `process.env`, Prisma `env()`, Vite `loadEnv`) — exact match, no edit; `NODE_ENV`/`VERCEL_ENV` are platform-set and stay out. Every `CLAUDE.md` command re-run (dev smoke: `/api/health` 200 direct and through the Vite proxy; `migrate:*` and `vercel` resolved via `--help`/`--version` only — no migration or deploy was executed); one addition: the Prisma CLI reads `apps/db/.env`.
  - **Type-aware lint:** `recommendedTypeChecked` via `projectService`; `apps/db/prisma.config.ts` rides the default project (`tsconfig.base.json`), `eslint.config.mjs` stays on untyped JS rules. 299 findings: 284 in test files turned off by a `**/*.test.{ts,tsx}` override (five `no-unsafe-*` rules, `require-await`, `no-base-to-string`, `only-throw-error`, `unbound-method` — each justified in the config); 5 `no-unnecessary-type-assertion` in tests fixed; 2 `no-unsafe-assignment` in `apps/api/src/routes/auth.ts` fixed by casting `passport.authenticate()`'s `any` return (**auth file — line-by-line review**); 8 in `prisma.config.ts` were unresolved types under the built-in default project, cleared by `defaultProject`.
  - depends-on: M7-T2
  - files: `CLAUDE.md`, `docs/spec.md`, `.env.example`, `eslint.config.mjs`, `tsconfig.json` (or a root-level config tsconfig)
  - scope folded in from M1-T9 (Savan's call, 2026-12-04): enable type-aware
    ESLint via `projectService` as part of the close-out hardening pass.
  - accept:
    - The full loop (sign in → dump → plan → session → summary) is exercised against the deployed Vercel + Neon environment and the actual output is reported.
    - `docs/spec.md` MVP scope checkboxes are ticked; `.env.example` and the `CLAUDE.md` command table match what shipped.
    - (from M1-T9) `tseslint.configs.recommendedTypeChecked` (or equivalent) is enabled via `languageOptions.parserOptions.projectService`, with a tsconfig story covering root-level config files (`eslint.config.mjs`, `vitest.config.ts`, etc.) that aren't part of an app's own `tsconfig.json`.
    - (from M1-T9) `npm run lint` still exits `0`, or any findings it surfaces in existing code are fixed minimally and reported.

---

## Post-MVP backlog — findings from live use (Savan, 2026-12; not yet planned)

**B1 and B5 were built as M9 below; B4 is drafted as M10 (2026-12-29); B2 and B3 are still unplanned.**
Candidate work from multi-day daily-driver use, recorded at milestone/idea
level only. Needs a planning round and Savan's approval before any breakdown.
None are MVP defects — the full loop verified clean in live use.

- **B1 — Active-task switch nudge (small, high value):** it's easy to forget
  to switch the active task mid-session, which silently corrupts segment
  accuracy — the data the whole product stands on. Candidates: in-timer
  "still on X?" nudge after N minutes, more prominent switcher, keyboard
  shortcut.
- **B2 — UI expansion / design pass (milestone):** the MVP UI is deliberately
  basic; a proper visual/UX pass across Dump, Plan, Focus, Tasks, Summary,
  Settings.
- **B3 — Interactive calendar day view (milestone, large):** calendar-style
  view of the day; schedule multi-task sessions directly onto it; periodic
  calendar re-sync (design decision needed: poll cadence vs Google push
  channels vs refresh-on-view — keep Hobby-tier limits in mind).
- **B4 — End-of-day summary prompt (medium):** reminder to do the evening
  review (scheduling mechanism TBD: Vercel Schedules cron vs in-app evening
  nudge) and/or an AI-generated narrative summary from the existing summary
  data (one Claude call). Design decision at the gate.
- **B5 — Morning default to Dump (small):** land on Dump in the morning if no
  dump has happened today; always skippable; dumps remain possible any time.

## Final-audit findings (2026-12-28, three parallel whole-codebase reviews; fixed in M8 below)

Cross-cutting defects found after MVP close-out. Severity-ranked; file refs
verified by the reviewers against the code. Clean lenses on record: userId
scoping (zero exceptions), auth gate topology, token-crypto leak paths, error
hygiene, transaction discipline, shared-type sync, web contract drift,
derived-clock discipline.

- **F1 (CRITICAL) — task delete wedges a running session.** `deleteTask`
  (`services/tasks.ts:386`) has no open-session guard; `SessionTask.task` is
  `onDelete: Cascade`, so deleting a running session's only task empties the
  session's task set — `endSession` then 400s on every possible body
  (`sessions.schema.ts` `.min(1)` vs the set-equality check) and `startSession`
  409s forever. Unrecoverable via API. Found independently by two reviewers.
- **F2 (HIGH) — even-split fabricates time after a mid-session task delete**
  (`sessions.ts:1231-1272`): the cascade can reduce segments to one, firing
  the split path and rewriting real measured segments onto wrong tasks.
- **F3 (MEDIUM) — deleting a task rewrites history**: cascades erase its
  segments/outcomes from past days' summaries. (F1–F3 share one root cause:
  hard cascade + no delete-time policy. Candidate fix: tasks with session
  history can't be hard-deleted — convert to `DROPPED` instead.)
- **F4 (MEDIUM) — allowlist cannot revoke**: `isAllowed` runs only in the
  verify callback; a live session cookie keeps working for its full 30 days
  after an email is removed from `ALLOWED_EMAILS`. Fix: re-check in
  `deserializeUser`.
- **F5 (MEDIUM) — abandoned open segment accrues 1440 min/day in summaries**
  (`summary.ts:358-372`): a never-ended session's open segment matches every
  later day's window with no lower bound. Needs a policy (e.g. stale-session
  auto-close at rollover, or clamp open segments to their start day).
- **F6 (MEDIUM, web) — Plan's start-from-block misreports 409s**
  (`Plan.tsx:323`): a closed task's block shows "session already running";
  `PlanBlockDto` lacks task status so the block can't be greyed either.
- **F7 (MEDIUM, web) — session started from a Plan block never shows
  "where you left off"** (`App.tsx:291`/`Focus.tsx:262`): start-response
  tasks carry `lastNote: null` and Focus skips its `/active` re-read.
- **F8 (LOW) — `switchTask` lacks `endSession`'s backward-clock floor**
  (`sessions.ts:989`): an NTP step back can write overlapping segments.
- **F9 (LOW, web) — Focus switch/extend 409s on a dead session show retry
  copy** (`Focus.tsx:450,477`); timer keeps counting on an ended session.
- **F10 (LOW, web) — Summary's "today"/date cap uses the browser's day, not
  the stored timezone** (`Summary.tsx:112,137`).
- **F11 (LOW) — DST-nonexistent local midnight skews `dayWindow`**
  (`summary.ts:523` vs `timezone.ts` contract; affects Santiago/Havana-class
  zones, not Chicago).
- **F12 (LOW) — timezone change can double- or zero-increment deferCount**
  (`rollover.ts:141-159`).
- **F13 (LOW, web) — PlanTimeline applies both edited times to the start's
  local date** (`PlanTimeline.tsx:129`), inverting cross-midnight blocks on
  an unchanged save; block-day 400s also carry no `fields`, so Plan shows
  retry copy and discards input (`planner.ts:932`/`Plan.tsx:296`).
- **F14 (LOW) — housekeeping**: rollover transaction runs on 404'd `/api/*`
  paths (mount above `notFound`); `user_sessions` has no reliable pruner on
  serverless; planner's outside-transaction task read turns a concurrent
  delete into a 500 (`planner.ts:663`, P2003 vs P2002-only retry).

---

## M8 — Hardening (final-audit findings; drafted and approved 2026-12-28; all four tasks merged 2026-12-28; live-checked 2026-12-28 and 2026-12-29, all but F10 (skipped by Savan's decision); deployed to production 2026-12-28 at `ec4b81e` — build clean, no pending migrations, health 200, every gated route 401 unauthenticated)

Fixes F1–F14 from the final audit. Policy decisions baked in below were
recommended by the audit master agent; Savan vetoes at the gate. Sequential
T1→T4; T3 and T4's web half could later run parallel to API work if split.

- [x] **M8-T1 — History-safe task deletion [review: line-by-line] [dispatch: paste]** — done 2026-12-28, merged to main as `022f528` (fast-forward; Savan approved the merge after review). Gate on main: typecheck and lint clean; API 1008 and web 393 tests green (one unrelated test per suite timed out under load in the full run and passed when re-run alone). Live-checked against the dev database through a signed-in browser: unworked delete 204; delete of a running session's only task 200 `DROPPED`, session then ended 200; task stays `DROPPED` after `DONE` and `PARTIAL` ends; summary unchanged across a delete.
  - approved deviations: (1) `sessions.ts` — `endSession`'s two tail status writes are gated on the open-status set so an outcome cannot un-drop a task; this also means a task marked `DONE` mid-session stays `DONE` when reported `PARTIAL`. (2) The row lock is `SELECT … FOR UPDATE` via `$queryRaw`, the API's only raw SQL. (3) Response contract: 204 = hard-deleted, 200 `{ task }` (`DeleteTaskConvertedResponse`) = converted. (4) `packages/shared/src/index.ts` re-export. (5) The converted-delete notice mounts with its text rather than in an always-present status region (collides with the app shell's) — revisit in the B2 design pass.
  - known consequences: a dropped task with history can never be removed; `counts.deferred` is a live count, so dropping an open deferred task lowers it on every day's summary; a planned-but-never-worked task still hard-deletes and its `PlanBlock` rows cascade.
  - handoffs: M8-T3 — `DROPPED` now has two sources (PATCH and converted delete), so a `PlanBlock` can point at a task dropped while planned or mid-session; treat it as closed alongside `DONE`. Task status after an end is no longer derivable from the outcome alone.
  - fixes: F1 (critical), F2, F3
  - depends-on: —
  - files: `apps/api/src/services/tasks.ts`, `apps/api/src/routes/tasks.ts`, `apps/api/src/routes/tasks.test.ts`, `packages/shared/src/task.ts`, `apps/web/src/pages/Tasks.tsx` (delete affordance copy)
  - policy (approved 2026-12-28): a task with any session history
    (`SessionTask` or `SessionSegment` rows) is never hard-deleted — DELETE
    converts it to `status: DROPPED` and the response says which happened so
    the UI can message it. Tasks with no history hard-delete as before. The
    check and the delete/convert run in one transaction (no TOCTOU with a
    concurrent session start). Schema stays unchanged — the DB cascade
    remains but becomes unreachable through the API (single-writer; note it).
  - accept:
    - Deleting a task in a running session converts to DROPPED; the session
      remains fully endable with that task in its outcome set (regression
      test reproducing the F1 wedge must pass).
    - Deleting a task with history from _ended_ sessions converts to DROPPED;
      past-day summaries are byte-identical before/after (F3 regression).
    - The F2 even-split scenario (switch then delete mid-session) can no
      longer reduce the segment set; regression test asserts segments are
      untouched by a delete attempt.
    - A never-worked task still hard-deletes (204); converted deletes return
      a distinguishable success shape; web shows appropriate copy.

- [x] **M8-T2 — Allowlist revocation and stale-session close [review: line-by-line] [dispatch: paste]** — done 2026-12-28, commit `2c950ee`, merged to main as `1900748` (Savan approved the merge after review). Gate on main with M8-T1 included: typecheck, lint and format clean; API 1069 and web 393 tests green. Live check 2026-12-28, signed-in browser against the dev stack: **revocation verified** — with the API restarted on an allowlist that no longer held the address, the existing cookie got 401 on `/api/me`, `/api/tasks` and `/api/summary` while `/api/health` stayed 200, nothing about the address was logged, and the same cookie stayed 401 after the allowlist was restored. **Stale-session close verified in production 2026-12-29** (Savan's observation): a 25-minute session started 2026-12-28 and left running was closed by the next day's first request — Focus showed the picker, a new session could start, the 2026-12-28 summary showed 25 minutes for its task, and the 2026-12-29 summary showed none; no runtime errors logged.
  - approved deviations from the policy below: (1) a revoked session is de-authenticated, not destroyed — the login is stripped from the stored row and the cookie can never authenticate again, even if the address is re-listed; destroying inside `deserializeUser` throws in Passport's session strategy. (2) Stale close has a grace: a session is closed only once it is more than `STALE_SESSION_GRACE_MIN` (240) past its planned end, so a session still in use across midnight is not ended under the user; `closeAt = max(min(plannedEnd, dayStart), latest open segment start)`. (3) Summary bound: an open segment contributes nothing to a day that begins at or after its session's planned end. (4) Added beyond the policy: a null-outcome `SessionTask` row never overrides a recorded outcome in the day's summary. (5) Eight `createApp` test suites gained an `ALLOWED_EMAILS` stub.
  - known consequence: an empty or unset `ALLOWED_EMAILS` now signs the owner out mid-session, not only at the next sign-in.
  - handoffs: M8-T4 — `rollover.ts` has `localDayStart` beside its private `localDay`/`formatDay` (fold into `timezone.ts` to drop the duplicate zone fallback); `localDayStart` inherits F11, fix it together with `dayWindow`; F12's re-claim would re-run the close, which is idempotent; revoked sessions leave anonymous `user_sessions` rows for F14's pruner; `allowlist.ts`'s comment still says the list is read once per sign-in.
  - fixes: F4, F5
  - depends-on: —
  - files: `apps/api/src/auth/passport.ts`, `apps/api/src/services/rollover.ts` (or sibling), `apps/api/src/services/summary.ts`, tests
  - policy (approved 2026-12-28): (a) `deserializeUser` re-checks
    `isAllowed(email)` — a de-allowlisted user's live session fails closed
    (401, session destroyed), with tests for allowed/removed/empty-list.
    (b) During the daily rollover claim, any open session whose `startedAt`
    is before the new local day gets auto-closed: open segment and session
    end at `min(startedAt + plannedMin, day-start)`, outcomes left null —
    stale sessions can no longer survive a rollover. (c) Defense in depth:
    summary's open-segment clamp gains a lower bound (a segment contributes
    only from `max(segment.startedAt, window.start)` — already true — and
    an open segment contributes nothing to days after its session's
    auto-close horizon; F5 regression test: the Mon-abandoned session
    contributes 0 to Wed).
  - accept: the three policy points above, each with tests; revocation path
    never logs the email; rollover remains single-increment and
    non-blocking on failure.

- [x] **M8-T3 — Plan→Focus handoff fixes (web + small API) [dispatch: paste]** — done 2026-12-28, merged to main as `8859f08` (fast-forward). Gate on main: typecheck, lint and format clean; API 1072 and web 415 tests green. Live check, signed-in browser against the dev stack: **F9 verified** (session ended elsewhere, then a task switch and, separately, "Add 10 min" each land on the picker with "That session was already wrapped up somewhere else.", no timer, focus on the picker). **F6 and F7 verified** the same day after a fresh Google sign-in: a `DONE` block renders muted with a "Done" label, no Start button and its time form; Start on a block whose task was closed elsewhere shows the closed-task copy, the block turns inert and focus lands on its label; Start with a session open shows the running notice with "Go to Focus"; a session started from a Plan block shows "Where you left off: …" in Focus without a reload.
  - deviations: closed blocks keep only the time edit and Save (PlanTimeline has no remove control; none was added); a start 409 with no session open whose block reads back still open shows the generic retry line; the Focus picker section gained `tabIndex={-1}` so focus can land there after a dead-session 409.
  - copy added: "That task is already closed, so it can't be started."; block labels "Done" / "Dropped".
  - fixes: F6, F7, F9
  - depends-on: M8-T1 (task status semantics settled)
  - files: `apps/api/src/services/planner.ts` (+shared `plan.ts`: block task status), `apps/web/src/pages/Plan.tsx`, `apps/web/src/pages/Focus.tsx`, `apps/web/src/App.tsx`, tests
  - accept:
    - `PlanBlockDto` carries the task's status; Plan renders blocks of
      non-open tasks visually inert with no start button (F6 root), and
      disambiguates a start 409 via the `/active` probe exactly as Focus
      does (running session vs closed task get different copy).
    - A session started from a Plan block shows each task's "where you left
      off" note without a reload (start path re-reads `/active` or
      equivalent; F7 regression test).
    - Focus `switchTask`/`extendSession` 409s probe `/active`; a dead
      session resolves to the ended-elsewhere flow instead of retry copy
      on a running timer (F9).

- [x] **M8-T4 — Low-severity sweep [dispatch: paste]** — done 2026-12-28, merged to main as `8344d67` (fast-forward). Gate on main: typecheck, lint, format and build clean; API 1121 and web 445 tests green. No schema change. Live check 2026-12-28: **F13 verified** — an untouched Save sends the block's original instants; a server-refused edit (the real 400 with `fields.scheduledEnd`, induced by shifting the outgoing end a day because the time inputs alone cannot produce an off-day time) shows "Block times must fall on the plan's day" on the input, keeps the typed value and shows no retry copy, on an open and on a closed block. **F14a** — an authenticated `GET /api/nope` answers 404 (status only; the absence of a rollover transaction rests on the unit test). **F10 not live-checked, by Savan's decision** (it would mean changing the stored timezone, which marks it explicit and re-anchors the dev rollover); it rests on its tests. Observed along the way: an end time of 00:00 is accepted as the end of the plan day.
  - choices: F10 "today" comes from `GET /api/settings`' timezone (one extra request before Summary's first read; falls back to the browser's day if it fails). F11 `localDayStart` in `timezone.ts` shifts forward to the first existing instant; summary, rollover and the plan-day check all use it. F12 `reanchorRolloverToZone` (exported from `rollover.ts`) moves `lastRolloverOn` forward only, called in-transaction by the two writers of `User.timezone` (`updateSettings`, `applyDetectedTimezone`) when the zone actually changes; the west case is documented as accepted. F13 an untouched input sends its original instant; an edited end means "next day" only if the block already crossed midnight or the value is 00:00. F14a `mountGated` puts rollover in front of each gated router, with a test that fails for any router below the gate without it. F14b the store's own `pruneSessions`, fired unawaited after a won claim (`rolloverIfNeeded` now returns whether it won), class-only error log. F14c `P2003` is retried once like `P2002`, then a 409 — in `routes/plan.ts`, where the `P2002` retry already lives.
  - follow-up noted, not fixed: `services/googleCalendar.ts` builds all-day busy intervals with `zonedTimeToUtc(day, 0, 0)`, the same class as F11; harmless inside the 08:00–22:00 working hours.
  - fixes: F8, F10, F11, F12, F13, F14
  - depends-on: M8-T2 (rollover changes land first)
  - files: `apps/api/src/services/sessions.ts`, `apps/api/src/services/planner.ts`, `apps/api/src/app.ts`, `apps/api/src/auth/session.ts` or rollover, `apps/api/src/timezone.ts`, `apps/web/src/pages/Summary.tsx`, `apps/web/src/components/PlanTimeline.tsx`, tests
  - accept:
    - `switchTask` applies the same backward-clock floor as `endSession`
      (F8; test with a stepped-back clock).
    - Summary's default day and date-picker max derive from the stored
      timezone, not the browser's (F10).
    - `dayWindow` handles DST-nonexistent local midnight per a documented
      rule (shift forward), with a Santiago-class test (F11).
    - A timezone change east after today's rollover cannot re-increment
      `deferCount` the same UTC day (F12; the west-skip case is documented
      as accepted).
    - PlanTimeline preserves a cross-midnight block on unchanged save, and
      the block-day 400 carries `fields` so Plan shows the real message and
      keeps input (F13).
    - F14 trio: rollover mounts on the real router paths (no transaction on
      404s); expired `user_sessions` rows are pruned opportunistically
      (e.g. during the daily rollover claim); planner maps a concurrent
      task-delete (P2003) to an operational error, not a 500.

---

## M9 — Daily-use polish (backlog B1 and B5 plus M8 carry-overs; drafted and task list approved by Savan 2026-12-28; all four tasks merged 2026-12-29; live-checked in production 2026-12-29 by Savan (all four tasks; only T4's Dismiss button unpressed); deployed to production 2026-12-29 at `a390d4d` — build READY, "No pending migrations to apply.", `/api/health` 200, every other `/api` path including the new `/api/dump/today` and `/api/sessions/last-auto-closed` 401 unauthenticated, web root 200)

Small, mostly-web tasks that protect segment accuracy and smooth the daily
loop. No schema change is expected in any of them; a task that turns out to
need one stops and reports. T1–T4 are independent of each other; T1 and T4
both edit `Focus.tsx`, so run those two sequentially.

- [x] **M9-T1 — Active-task switch nudge (B1) [dispatch: paste]** — done 2026-12-29, merged to main as `c24d664` (fast-forward). Gate on main: typecheck, lint and format clean; API 1121 and web 482 tests green (the known 20-task picker test timed out once under load in the full run; `Focus.test.tsx` passes 104/104 alone). **Live-checked in production 2026-12-29** (Savan): number keys switch between tasks, and the "Still on …?" prompt appeared in a two-task session with both answers offered (number keys can be checked at once; the prompt needs a real 15-minute wait).
  - deviations: the question quotes the title in curly quotes ("Still on “<task>”?"); row accessible names now end in ", key N"; the helper is `switchNudgeClock.ts` (case-insensitive filename clash); one justified `eslint-disable-next-line` in `SwitchNudge.tsx`; held-key repeats are ignored and single-task sessions add no key listener.
  - handoffs: M9-T4 — a multi-task running session now has two `role="status"` regions in the timer card (Timer's bell and the nudge), so query them scoped; the `Focus.tsx` edits are confined and the setup screen and end dialog are untouched.
  - depends-on: —
  - files: `apps/web/src/pages/Focus.tsx` (+ a small component/hook beside it if cleaner), `apps/web/src/pages/Focus.test.tsx`
  - decisions (Savan, 2026-12-28): ask after 15 minutes on the same task; visual only, no sound.
  - accept:
    - In a session with two or more tasks, after 15 continuous minutes on the active task Focus shows a prompt inside the timer card: "Still on <task>?" with "Yes, still on it" and one button per other task. Choosing another task switches through the existing switch path; "Yes" dismisses and re-arms the 15 minutes. A manual switch also re-arms it.
    - The 15 minutes are measured from the open segment's `startedAt`, so a reload or a tab left in the background neither loses nor double-fires the prompt.
    - Single-task sessions never show it. It never blocks the timer, End, or extend.
    - A keyboard shortcut switches tasks without the mouse (number keys 1–9 in list order), ignored while focus is in a text field or the end dialog; the shortcut is discoverable in the task list's text.
    - Announced politely to screen readers; focus is not stolen from what the user is doing.

- [x] **M9-T2 — Morning default to Dump (B5) [dispatch: paste]** — done 2026-12-29, merged to main as `94be7ef` (fast-forward). Gate on main: typecheck, lint and format clean; API 1135 and web 494 tests green (`app.test.ts`'s rate-limit budget test timed out once under load in the full run and passes 3/3 alone). No schema change. **Live-checked in production 2026-12-29** (Savan): a refresh with no dump saved that day opened on Capture. Skipping sticks, confirmed the same day: after a nav click, a reload opened on Today. Today-after-a-saved-dump not separately checked.
  - built: `GET /api/dump/today` → `{ dumpedToday }` on the dump router (gated, rolled over, not behind the parse limiter), backed by `hasDumpedToday` in `services/tasks.ts`; `AppShell` holds the view undecided behind a spinner until the read, its failure or a 2-second cap settles it, and never moves focus for that opening decision.
  - deviations / to know: any nav click, Capture included, counts as choosing a view — remembered in `sessionStorage` as `mise:view-chosen:YYYY-MM-DD`, after which a reload that day opens on Today without the read; that key uses the browser's calendar day while the API uses the stored zone's, so around midnight with differing zones there can be one extra or one missed redirect; one existing App test now waits for the task list explicitly.
  - depends-on: —
  - files: `apps/web/src/App.tsx`, `apps/api/src/routes/settings.ts` or `routes/dump.ts` + service (one read), `packages/shared`, tests
  - decision (Savan, 2026-12-28, by default): "morning" means the first visit of the local day with no dump yet — no clock threshold.
  - accept:
    - The API exposes whether the user has saved a brain-dump today (a `DUMP`-source task created within the user's local day, via `localDayStart`), scoped by `userId`.
    - On load, the shell lands on Capture when that is false and on Today otherwise. An open session changes nothing: the shell does not redirect to Focus today and this task does not add that (corrected 2026-12-29; the draft wrongly said it did).
    - Always skippable: navigating away sticks for the rest of that browser session, and nothing forces a dump. A failed read falls back to Today.
    - Dumps remain possible at any time.

- [x] **M9-T3 — M8 carry-overs [dispatch: paste]** — done 2026-12-29, merged to main as `51c169e` (fast-forward). Gate on main, one clean run: typecheck, lint and format clean; API 1138 and web 499 tests green. The master confirmed the new Santiago tests fail against the previous `googleCalendar.ts` (2 of 3; the fall-back day was already right). **Live-checked in production 2026-12-29** (Savan: "T3 works"). Before that check, fix 2 had been flagged as the one to watch: its draft-input handling is reasoned from React's controlled-input behaviour and had not been seen in a browser.
  - added to scope (master, 2026-12-29): `app.test.ts`'s rate-limit budget test got a 20s timeout, after it timed out under load during M8 and M9 integration.
  - deviations: a typed year below 1000 counts as incomplete (a date input reports each year digit as a complete date); typing into the month or day segment can still pass through one complete earlier date and cause one extra read; `Summary.tsx` gained a draft value and a blur reset so ignored keystrokes are not overwritten; the Tasks status region (named "Task updates") mounts once the list has loaded; six `App.test.tsx` lookups moved to a `shellStatus()` helper and three `Tasks.test.tsx` delete tests look the region up by name.
  - depends-on: —
  - files: `apps/api/src/services/googleCalendar.ts`, `apps/web/src/pages/Summary.tsx`, `apps/web/src/pages/Tasks.tsx`, tests
  - accept:
    - All-day calendar events build their busy interval from `localDayStart`, so a DST-nonexistent midnight no longer shifts them (same rule as F11), with a Santiago-class test.
    - Summary does not fetch on every keystroke of a partially typed date: only a complete, valid date triggers a read (M7-T2 follow-up).
    - The converted-delete notice on Tasks is announced reliably: its status region is present before the message is inserted, without colliding with the app shell's status region in tests (M8-T1 deviation 5).

- [x] **M9-T4 — Auto-closed session notice [dispatch: paste]** — done 2026-12-29, merged to main as `badc98d` (fast-forward). Gate on main, one clean run: typecheck, lint, format and build clean; API 1149 and web 514 tests green. No schema change. **Notice seen in production 2026-12-29** (Savan's screenshot): the picker showed the notice for the session auto-closed on 2026-12-28, with its task title and "Recorded as ending Dec 28, 2026, 9:48 AM." and Dismiss. Acknowledgement confirmed the same day: after a new session was started and ended, the picker showed no notice. The Dismiss button itself has not been pressed live.
  - built: `GET /api/sessions/last-auto-closed` → 204, or 200 `AutoClosedSessionDto { id, plannedMin, startedAt, endedAt, tasks: { taskId, title }[] }` for the latest ended session when every outcome is null; Focus's picker shows "Your last session was closed automatically because it was left running.", the titles and "Recorded as ending <date, time>." with Dismiss; acknowledged in `localStorage` under `mise.focus.autoClosedAck` on Dismiss or when a new session starts.
  - deviations / to know: after a dead-session 409 the "wrapped up somewhere else" line now waits for this read to settle, so a screen reader is not told the wrong explanation first (the picker itself does not wait); an ended session with no task rows answers 204; if the 409'd session was already acknowledged on the device, the "wrapped up" line shows instead of the notice; the new route is answered 204 by default in `Focus.test.tsx`'s `route()` helper.
  - depends-on: M9-T1 (both edit `Focus.tsx`)
  - files: `apps/api/src/services/sessions.ts` (one read) + route + shared type, `apps/web/src/pages/Focus.tsx`, tests
  - decision (Savan, 2026-12-28): notice only — no late outcome entry.
  - accept:
    - The API can report the user's most recent ended session when it was closed automatically (ended with every outcome null), scoped by `userId`; a session the user ended is never reported.
    - Focus's picker shows once, per such session: "Your last session was closed automatically because it was left running." with the task titles and the recorded end time. Dismissing it, or starting a new session, clears it for good on that device (remembered client-side by session id; no schema change).
    - Nothing about the closed session is editable from the notice.

## M10 — End-of-day prompt (backlog B4; drafted 2026-12-29 from Savan's decisions; task list approved by Savan 2026-12-29; all three tasks merged 2026-12-29, deploy and live checks pending)

Decisions (Savan, 2026-12-29): reminder **and** AI narrative; the reminder is an in-app nudge only for now (no cron, no email, no browser notification — may expand later); it appears from a fixed 6 pm in the stored timezone; the narrative is written on a button press, one Claude call, stored.

- [x] **M10-T1 — Evening review nudge [dispatch: paste]** — done 2026-12-29, merged to main as `6954e14` (fast-forward). Gate on main, one clean run: typecheck, lint, format and build clean; API 1149 and web 544 tests green. No API or schema change. **Live check not yet run.**
  - built: `ReviewNudge.tsx` mounted in `AppShell` between the header's status region and `main`, driven by `isReviewEvening` in `reviewNudgeClock.ts` (`REVIEW_NUDGE_FROM_HOUR = 18`), re-read every 60 seconds and when the tab becomes visible; copy "Ready to review your day?" with "Open Summary" and "Not now"; status region named "Review reminder"; `localStorage` keys `mise:review-nudge:reviewed-day` and `mise:review-nudge:dismissed-day`, each holding one `YYYY-MM-DD`, in `reviewNudgeStorage.ts`; Summary writes the reviewed mark when today's read has landed.
  - added to scope (master): the `Plan.test.tsx` focus assertion that failed a commit gate under load was a real race (focus moves in a passive effect) and now waits; `Plan.tsx` untouched.
  - deviations / to know: the prompt sits in normal flow, so the page shifts down by its height when it arrives (covers nothing; Savan to say if he wants the space reserved or an overlay); the shell makes a second `GET /api/settings` on mount, and on a first sign-in still detecting its zone 18:00 can be measured in the old zone until a reload; Summary writes no reviewed mark when it fell back to the browser's day; with storage that throws, a Summary visit is not remembered; `shellStatus()` now skips status regions carrying an `aria-label`; `App.test.tsx` pins `Date` to 09:00 UTC.
  - handoff: M10-T3 — `Summary.tsx` now has the reviewed-mark effect keyed on `load.status === "ready"` and `load.date === today`.
  - depends-on: none
  - files: `apps/web/src/App.tsx` (shell), a small clock helper + component, `apps/web/src/pages/Summary.tsx` (marks the day reviewed), tests. No API or schema change.
  - accept:
    - From 18:00 in the stored timezone (the zone `GET /api/settings` returns, as Summary already uses), a signed-in shell shows one unobtrusive, dismissible prompt to review the day, with a control that opens Summary on today.
    - It is not shown before 18:00, on the Summary screen itself, once today's Summary has been opened, or once dismissed — remembered per local day in `localStorage`, so it returns the next evening and never the same evening.
    - It appears without a reload when 18:00 passes with the app open, derived from the clock (no drifting timers), and it never interrupts a running focus session's controls or steals focus.
    - Announced politely through a status region that exists before its text; nothing relies on colour alone.
    - A failed settings read shows no prompt.

- [x] **M10-T2 — Day narrative: storage and generation API [dispatch: paste] [migration]** — done 2026-12-29, merged to main as `7540267` (fast-forward). Gate on main: typecheck, lint, format and build clean; API 1225 tests green; web 542 of 544 in the full run at load ~18 (`App.test.tsx` "keeps the save in flight across a view change" and `Settings.test.tsx` "clears the previous success line"), both files 100/100 twice alone. Migration `20261229190152_add_day_summary` (new `DaySummary` table, unique `(userId, date)`, cascading FK; additive) applied to the dev database by the worker; **production applies it on the next deploy. Live check not yet run; no real Claude call has been made.**
  - built: `GET /api/summary` gains `narrative` and `narrativeUpdatedAt` (null without a row); `POST /api/summary/narrative { date }` → 200 `{ narrative, narrativeUpdatedAt }`, 400 for a malformed body or a day after today, 409 "There's nothing on that day to write up." with no Claude call, 429 from its own limiter (5 per 10 minutes per user), 503/502 for Claude failures as the parse route answers, storing nothing; prompt is a constant system message plus the day as escaped JSON in `<day_data>` tags; effort low, 2,000-character cap.
  - deviations: shared Claude client, model and failure classification lifted into a new `services/claude.ts` (exports from `claudeParser.ts` broke `dump.test.ts`'s module mock); the column is `date`, not `day` as this plan first said; future-day and empty-day refusals spend a limiter slot (known only after database reads); the summary router is now a factory, `createSummaryRouter`; two `Summary.test.tsx` fixtures gained the two null fields.
  - handoff: M10-T3 — shared types `WriteDayNarrativeInput` and `DayNarrativeResponse`; the 409 and 429 bodies above.
  - depends-on: none (independent of T1)
  - files: `apps/db/prisma/schema.prisma` + one migration (new `DaySummary` model: `userId`, `day` as a date, `narrative`, timestamps; unique on user and day; FK indexed, explicit `onDelete`), a new service beside `claudeParser.ts`, `apps/api/src/routes/summary.ts`, shared types, tests. Savan copies the db app's env file into the worktree himself for the migration.
  - accept:
    - `GET /api/summary` (or a sibling read) returns the stored narrative for the requested day when one exists, scoped by `userId`.
    - `POST /api/summary/narrative` for a day builds its prompt from the existing summary data only (counts, planned vs actual, task titles, outcomes, notes), makes one Claude call with the same model, client and error handling as the dump parser, stores the result and returns it. Pressing again replaces the stored text.
    - Allowed only for today or a past day in the stored zone; a day with nothing on it is refused without a Claude call.
    - Behind its own tight rate limiter, like the parse route. Task titles and notes are never logged; a Claude failure answers with the parser's existing error shape and stores nothing.
    - The migration is additive and the build's `migrate deploy` applies it.

- [x] **M10-T3 — Day narrative on the Summary screen [dispatch: paste]** — done 2026-12-29, merged to main as `7ac311b` (fast-forward). Gate on main: typecheck, lint, format and build clean; API 1225 tests green; web 562 of 563 in the first full run (`Settings.test.tsx` "saves an unchanged selection", which passes 3/3 alone) and 563 of 563 in the second. Web only. **Live check not yet run; no real Claude call has been made.**
  - built: `writeDayNarrative(date)` in `apps/web/src/api/summary.ts`; on a non-empty day Summary shows "Write up my day" ("Writing…" while in flight, then "Rewrite" on the same button) and the narrative above the table under "Write-up" with "Written <date, time>"; write-up state is a map keyed by day, so an answer can only land under the day it was asked for; the narrative is a React text child of one `whitespace-pre-line` paragraph.
  - copy: busy "Writing up your day — this takes a few seconds."; 429 "You've asked for several write-ups in a row. Try again in a few minutes."; 409 the server's message; anything else "Couldn't write up the day. Try again." (a 502/503 body is never rendered).
  - deviations: the status region announces "Your write-up is ready." and does not read the narrative out; a failure line is kept per day and still shows on returning to that day; test helpers `liveRegion`/`liveRegionCount` now mean the one status region without an `aria-label`.
  - depends-on: M10-T2 (API), M10-T1 (both touch `Summary.tsx`)
  - files: `apps/web/src/pages/Summary.tsx`, `apps/web/src/api/summary.ts`, tests
  - accept:
    - A day with something on it shows a "Write up my day" button; pressing it shows a busy state, then the narrative above the table. A stored narrative is shown on load with a "Rewrite" control instead.
    - The button is absent for an empty day. A failure shows a retryable message and keeps any previous narrative; a rate-limit refusal says so plainly.
    - Changing day while a write-up is in flight never shows that text under the wrong day.
    - The narrative is plain text (no HTML rendering of model output), announced politely when it arrives, and focus is not moved.

---

## v2 (milestone level only — no task breakdown yet)

- **V2-M1 — Provider adapter layer:** common calendar/mail interfaces, multiple accounts per provider (`Integration` already models this), and cross-calendar event dedup.
- **V2-M2 — Gmail actionable-email detection:** scan connected Gmail accounts for actionable mail and surface suggested tasks.
- **V2-M3 — GitHub integration:** open PRs, review requests, and assigned issues become suggested tasks.
- **V2-M4 — Microsoft 365:** Outlook calendar and mail via Microsoft Graph (pending the admin-consent open question in `docs/spec.md`).
- **V2-M5 — Combined time-allocation view:** one view of committed time across every connected calendar.
