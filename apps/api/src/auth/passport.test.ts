import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Prisma is mocked at the module boundary so importing the wiring never loads a
// real client or opens a connection. The spies live outside the factory
// (`vi.hoisted`) so they survive the `vi.resetModules()` each test does — the
// factory re-runs, but it hands back these same functions.
const db = vi.hoisted(() => ({
  upsert: vi.fn(),
  findUnique: vi.fn(),
  integrationUpsert: vi.fn(),
  integrationFindUnique: vi.fn(),
}));

vi.mock("@mise/db", () => ({
  prisma: {
    user: { upsert: db.upsert, findUnique: db.findUnique },
    // The integration row is written on the same request, through the real
    // service and the real crypto — only the client is a double.
    integration: {
      upsert: db.integrationUpsert,
      findUnique: db.integrationFindUnique,
    },
  },
}));

// Fixture values only, deliberately distinctive so a leak into an error message
// or the session payload is unambiguous.
const EMAIL = "chef@mise.test";
// The same address as Google may hand it over: padded and mixed case.
const RAW_EMAIL = "  Chef@Mise.TEST ";
const STRANGER_EMAIL = "stranger@elsewhere.test";
const NAME = "Mise Chef";
const GOOGLE_ID = "google-subject-2001";
const USER_ID = "user-cuid-2001";
const ACCESS_TOKEN = "ya29.access-token-sentinel-8d2c";
const REFRESH_TOKEN = "1//refresh-token-sentinel-3e7b";
const CLIENT_ID = "client-id-sentinel-11aa";
const CLIENT_SECRET = "client-secret-sentinel-22bb";
const CALLBACK_URL = "https://mise.test/api/auth/google/callback";
const CALENDAR_SCOPE = "https://www.googleapis.com/auth/calendar.readonly";
const REQUESTED_SCOPES = ["openid", "email", "profile", CALENDAR_SCOPE];
/** A partial consent: Calendar declined, so the recorded grant is narrower. */
const GRANTED_SCOPE = "openid email";

/** Only has to be a valid key; see `loadPassport`. */
const TOKEN_KEY = randomBytes(32).toString("base64");

const GOOGLE_ENV_VARS = [
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "GOOGLE_CALLBACK_URL",
] as const;

const SECRET_VALUES = [CLIENT_ID, CLIENT_SECRET, CALLBACK_URL];

/** How long a `done` callback is given before the test calls it a failure. */
const DONE_TIMEOUT_MS = 1000;

type DoneArgs = {
  err: unknown;
  user: unknown;
  info: unknown;
  /** How many arguments `done` was actually handed. */
  argc: number;
};
type Done = (...args: unknown[]) => void;

/** Only the internals these tests read; the public API exposes no registry. */
interface StrategyInternals {
  name?: string;
  _verify: (...args: unknown[]) => void;
  _scope?: string | string[] | undefined;
  _stateStore?: {
    store: (...args: unknown[]) => void;
    verify: (...args: unknown[]) => void;
    /** Session key — the session-backed stores have one, `NullStore` does not. */
    _key?: string;
  };
  _pkceMethod?: string | false | undefined;
}

interface PassportInternals {
  _strategy: (name: string) => StrategyInternals | undefined;
  _serializers: Array<(user: unknown, done: Done) => void>;
  _deserializers: Array<(id: unknown, done: Done) => void>;
}

interface TestProfile {
  id: string;
  provider: string;
  displayName?: string;
  emails?: Array<{ value: string; verified?: boolean | string }>;
  _json: {
    sub: string;
    email?: string;
    email_verified?: boolean | string;
    name?: string;
  };
}

function buildProfile(overrides: Partial<TestProfile> = {}): TestProfile {
  return {
    id: GOOGLE_ID,
    provider: "google",
    displayName: NAME,
    emails: [{ value: RAW_EMAIL, verified: true }],
    _json: {
      sub: GOOGLE_ID,
      email: RAW_EMAIL,
      email_verified: true,
      name: NAME,
    },
    ...overrides,
  };
}

/**
 * `configurePassport` latches its serializer registration in a module-level
 * flag, so each test takes a fresh copy of the wiring. Note that
 * `vi.resetModules()` only clears
 * inlined source modules — `passport` itself is externalized, so its singleton
 * (and its serializer arrays) persists for the whole file; see
 * `registeredSerializers`.
 */
async function loadPassport(): Promise<{
  configurePassport: () => void;
  authParams: unknown;
  passport: PassportInternals;
}> {
  vi.resetModules();
  // The wiring reaches `crypto/tokenCrypto.ts`, which reads this key at module
  // load and then deletes it from the environment — so every reload needs it
  // put back. The value is irrelevant here; nothing in this file encrypts.
  vi.stubEnv("TOKEN_ENCRYPTION_KEY", TOKEN_KEY);
  const wiring = await import("./passport.js");
  const { default: passport } = await import("passport");

  return {
    configurePassport: wiring.configurePassport,
    authParams: wiring.GOOGLE_AUTH_PARAMS,
    passport: passport as unknown as PassportInternals,
  };
}

/**
 * Runs `configure` and returns only the serializers it appended, so assertions
 * are never satisfied by one an earlier test left on the shared singleton.
 */
function registeredSerializers(
  passport: PassportInternals,
  configure: () => void,
): {
  serialize: (user: unknown, done: Done) => void;
  deserialize: (id: unknown, done: Done) => void;
} {
  const before = {
    serializers: passport._serializers.length,
    deserializers: passport._deserializers.length,
  };

  configure();

  const serializers = passport._serializers.slice(before.serializers);
  const deserializers = passport._deserializers.slice(before.deserializers);
  expect(serializers, "expected one serializer to be registered").toHaveLength(
    1,
  );
  expect(
    deserializers,
    "expected one deserializer to be registered",
  ).toHaveLength(1);

  return {
    serialize: serializers[0] as (user: unknown, done: Done) => void,
    deserialize: deserializers[0] as (id: unknown, done: Done) => void,
  };
}

/** Configures a fresh copy of the wiring and returns what it registered. */
async function loadConfigured(): Promise<{
  passport: PassportInternals;
  strategy: StrategyInternals;
  serialize: (user: unknown, done: Done) => void;
  deserialize: (id: unknown, done: Done) => void;
}> {
  const { configurePassport, passport } = await loadPassport();
  const { serialize, deserialize } = registeredSerializers(
    passport,
    configurePassport,
  );

  const strategy = passport._strategy("google");
  expect(strategy, "expected a strategy registered as 'google'").toBeDefined();

  return {
    passport,
    strategy: strategy as StrategyInternals,
    serialize,
    deserialize,
  };
}

/**
 * Passport's callback protocol is not promise-based; this resolves on the first
 * `done(...)` and fails loudly rather than hanging if it never arrives.
 */
function awaitDone(
  invoke: (done: Done) => void,
  label: string,
): Promise<DoneArgs> {
  return new Promise<DoneArgs>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label}: done was never called`));
    }, DONE_TIMEOUT_MS);

    invoke((...args: unknown[]) => {
      clearTimeout(timer);
      resolve({
        err: args[0],
        user: args[1],
        info: args[2],
        argc: args.length,
      });
    });
  });
}

/**
 * Calls the strategy's verify in the exact positional order passport-oauth2
 * uses for a five-argument verify (`lib/strategy.js`): a swapped `params` and
 * `profile` here is what would make every sign-in fail as `no_email`.
 */
function runVerify(
  strategy: StrategyInternals,
  args: {
    accessToken?: string;
    refreshToken?: string | undefined;
    params?: unknown;
    profile?: unknown;
  } = {},
): Promise<DoneArgs> {
  const {
    accessToken = ACCESS_TOKEN,
    params = { scope: GRANTED_SCOPE },
    profile = buildProfile(),
  } = args;
  // `undefined` is a meaningful value here (Google omits the refresh token on a
  // repeat consent), so a destructuring default would hide the case under test.
  const refreshToken =
    "refreshToken" in args ? args.refreshToken : REFRESH_TOKEN;

  return awaitDone((done) => {
    strategy._verify(accessToken, refreshToken, params, profile, done);
  }, "strategy verify");
}

interface SessionUser {
  id: string;
  email: string;
  name: string | null;
}

function asSessionUser(user: unknown): SessionUser {
  expect(user, "expected done to receive a user").toBeTruthy();

  return user as SessionUser;
}

/** The `Integration` statement the sign-in should have issued, as written. */
interface IntegrationWrite {
  where: {
    userId_provider_accountEmail: {
      userId: string;
      provider: string;
      accountEmail: string;
    };
  };
  create: Record<string, unknown> & {
    accessTokenEnc: string;
    refreshTokenEnc: string | null;
    scopes: string;
  };
  update: Record<string, unknown> & { accessTokenEnc: string; scopes: string };
}

function integrationWrite(index = 0): IntegrationWrite {
  const args = db.integrationUpsert.mock.calls[index]?.[0];
  expect(args, "expected an integration upsert").toBeTruthy();

  return args as IntegrationWrite;
}

/**
 * Boolean, not an assertion, so a failing leak check can never make vitest
 * print a token or a stored ciphertext.
 */
function mentions(haystack: string, needle: string): boolean {
  if (needle.length === 0) return false;
  return haystack.includes(needle);
}

function isCiphertextOf(stored: unknown, plaintext: string): boolean {
  return (
    typeof stored === "string" &&
    stored.split(".").length === 3 &&
    !mentions(stored, plaintext)
  );
}

function scopeList(scope: unknown): string[] {
  if (Array.isArray(scope)) {
    return scope.map(String);
  }

  return typeof scope === "string" ? scope.split(/\s+/).filter(Boolean) : [];
}

function firstCallArg(spy: typeof db.upsert): Record<string, unknown> {
  const arg = spy.mock.calls[0]?.[0];
  expect(arg, "expected the query to be called with an argument").toBeTruthy();

  return arg as Record<string, unknown>;
}

describe("configurePassport", () => {
  beforeEach(() => {
    vi.stubEnv("GOOGLE_CLIENT_ID", CLIENT_ID);
    vi.stubEnv("GOOGLE_CLIENT_SECRET", CLIENT_SECRET);
    vi.stubEnv("GOOGLE_CALLBACK_URL", CALLBACK_URL);
    vi.stubEnv("ALLOWED_EMAILS", EMAIL);

    db.upsert.mockReset();
    db.findUnique.mockReset();
    db.integrationUpsert.mockReset();
    db.integrationFindUnique.mockReset();
    db.upsert.mockResolvedValue({ id: USER_ID, email: EMAIL, name: NAME });
    db.findUnique.mockResolvedValue({ id: USER_ID, email: EMAIL, name: NAME });
    db.integrationUpsert.mockResolvedValue({ id: "integration-cuid-2001" });
    db.integrationFindUnique.mockResolvedValue(null);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  describe("strategy registration", () => {
    it("registers a Google strategy whose verify takes the five-argument form", async () => {
      const { strategy } = await loadConfigured();

      expect(strategy.name).toBe("google");
      // passport-oauth2 branches on arity: a four-argument verify never
      // receives the token response, so the granted scopes would be lost.
      expect(strategy._verify.length).toBe(5);
    });

    it("requests openid, email, profile and calendar.readonly", async () => {
      const { strategy } = await loadConfigured();

      const scopes = scopeList(strategy._scope);
      for (const scope of REQUESTED_SCOPES) {
        expect(scopes).toContain(scope);
      }
    });

    it("asks for offline access with a forced consent prompt", async () => {
      const { authParams } = await loadPassport();

      // Google only returns a refresh token for this combination.
      expect(authParams).toMatchObject({
        accessType: "offline",
        prompt: "consent",
      });
    });

    it("binds the callback to the session with state and PKCE", async () => {
      const { strategy } = await loadConfigured();
      const store = strategy._stateStore;

      // The state store is the observable consequence of the options: with
      // neither, passport-oauth2 installs a `NullStore` whose `verify` calls
      // back `true` unconditionally, so the callback would accept any code
      // from any origin. The session-backed PKCE store is discriminated by its
      // session key and its five-argument `store(req, verifier, state, meta,
      // cb)` — `NullStore.store` takes two and has no key.
      expect(store?.constructor.name).toBe("PKCESessionStore");
      expect(store?._key).toBe("oauth2:accounts.google.com");
      expect(store?.store.length).toBe(5);
      // `pkce: true` resolves to the S256 challenge, not the plain one.
      expect(strategy._pkceMethod).toBe("S256");
    });

    it("registers exactly one serializer and deserializer across repeat calls", async () => {
      const { configurePassport, passport } = await loadPassport();
      const before = {
        serializers: passport._serializers.length,
        deserializers: passport._deserializers.length,
      };

      // Every `createApp()` configures again.
      configurePassport();
      configurePassport();
      configurePassport();

      // Passport only ever appends serializers to a process-wide singleton;
      // stacking duplicates would run the session lookup once per registration.
      expect(passport._serializers.length - before.serializers).toBe(1);
      expect(passport._deserializers.length - before.deserializers).toBe(1);
    });
  });

  describe("environment validation", () => {
    for (const name of GOOGLE_ENV_VARS) {
      it(`throws naming ${name} when it is unset, without quoting any value`, async () => {
        const { configurePassport } = await loadPassport();
        vi.stubEnv(name, undefined);

        expect(configurePassport).toThrow(`Missing required env var: ${name}`);

        let message = "";
        try {
          configurePassport();
        } catch (error) {
          message = error instanceof Error ? error.message : String(error);
        }

        expect(message).toContain(name);
        for (const value of SECRET_VALUES) {
          expect(message).not.toContain(value);
        }
      });
    }

    it("treats a blank credential as missing", async () => {
      const { configurePassport } = await loadPassport();
      vi.stubEnv("GOOGLE_CLIENT_SECRET", "   \t ");

      expect(configurePassport).toThrow(
        "Missing required env var: GOOGLE_CLIENT_SECRET",
      );
    });

    it("keeps throwing on a repeat call after a credential disappears", async () => {
      const { configurePassport } = await loadPassport();

      expect(configurePassport).not.toThrow();

      // Validation runs before any registration, so the second call must still
      // fail loudly rather than succeed on the latched serializer flag.
      vi.stubEnv("GOOGLE_CALLBACK_URL", undefined);
      expect(configurePassport).toThrow(
        "Missing required env var: GOOGLE_CALLBACK_URL",
      );
    });
  });

  describe("verify adapter", () => {
    it("maps (accessToken, refreshToken, params, profile, done) onto the verify core", async () => {
      const { strategy } = await loadConfigured();
      db.upsert.mockImplementation(
        async (args: { where?: { email?: string } }) => ({
          id: USER_ID,
          email: args.where?.email ?? "",
          name: NAME,
        }),
      );

      const { err, user, info } = await runVerify(strategy);

      expect(err).toBeNull();
      expect(info).toBeUndefined();

      const session = asSessionUser(user);
      // The profile arrived as the profile: a `params` object in its place
      // would have yielded no_email instead of a user.
      expect(session.id).toBe(USER_ID);
      expect(session.email).toBe(EMAIL);
      expect(session.name).toBe(NAME);
      // And `params` arrived as params: the granted scope string reaches the
      // integration row verbatim, narrower than the four requested scopes.
      const write = integrationWrite();
      expect(write.create.scopes).toBe(GRANTED_SCOPE);
      expect(scopeList(write.create.scopes)).not.toContain(CALENDAR_SCOPE);
      // The tokens went to the store and not onto the session user.
      expect(isCiphertextOf(write.create.accessTokenEnc, ACCESS_TOKEN)).toBe(
        true,
      );
      expect(isCiphertextOf(write.create.refreshTokenEnc, REFRESH_TOKEN)).toBe(
        true,
      );
      expect(Object.keys(session).sort()).toEqual(["email", "id", "name"]);
    });

    it("stores the tokens encrypted, keyed on the signed-in user and account", async () => {
      const { strategy } = await loadConfigured();
      // The same module instance the wiring encrypted with — a static import
      // would be a different copy with a different key after resetModules.
      const { decrypt } = await import("../crypto/tokenCrypto.js");

      const { err, user } = await runVerify(strategy);

      expect(err).toBeNull();
      expect(db.integrationUpsert).toHaveBeenCalledTimes(1);

      const write = integrationWrite();
      expect(write.where).toEqual({
        userId_provider_accountEmail: {
          userId: USER_ID,
          provider: "GOOGLE",
          accountEmail: EMAIL,
        },
      });
      // Real crypto, real service: the columns open only under this user's
      // per-column context.
      expect(
        decrypt(write.create.accessTokenEnc, `${USER_ID}:accessToken`),
      ).toBe(ACCESS_TOKEN);
      expect(
        decrypt(
          write.create.refreshTokenEnc as string,
          `${USER_ID}:refreshToken`,
        ),
      ).toBe(REFRESH_TOKEN);

      // Nothing in the statement is a plaintext token or the raw address.
      const serialized = JSON.stringify(write);
      for (const secret of [ACCESS_TOKEN, REFRESH_TOKEN, RAW_EMAIL]) {
        expect(mentions(serialized, secret)).toBe(false);
      }
      // And the session user carries no credential at all.
      expect(mentions(JSON.stringify(asSessionUser(user)), ACCESS_TOKEN)).toBe(
        false,
      );
    });

    it("upserts once on the normalized address and sends no token to the database", async () => {
      const { strategy } = await loadConfigured();

      await runVerify(strategy);

      expect(db.upsert).toHaveBeenCalledTimes(1);
      const args = firstCallArg(db.upsert);
      expect(args.where).toEqual({ email: EMAIL });

      // The identity row holds no credentials; M2-T6 owns the encrypted copy.
      const serialized = JSON.stringify(args);
      expect(serialized).not.toContain(ACCESS_TOKEN);
      expect(serialized).not.toContain(REFRESH_TOKEN);
      expect(serialized).not.toContain(RAW_EMAIL);
    });

    it("leaves a stored name untouched when the profile carries none", async () => {
      const { strategy } = await loadConfigured();
      const profile = buildProfile();
      delete profile.displayName;
      profile._json = {
        sub: GOOGLE_ID,
        email: RAW_EMAIL,
        email_verified: true,
      };

      const { err, user } = await runVerify(strategy, { profile });

      expect(err).toBeNull();
      const args = firstCallArg(db.upsert);
      // A re-consent without the `profile` scope reads as no name at all, so
      // the update must omit the column rather than blank the stored value.
      expect(args.update).toEqual({});
      expect(args.create).toEqual({ email: EMAIL, name: null });
      expect(asSessionUser(user).name).toBe(NAME);
    });

    it("falls back to the requested scopes when the token response reports none", async () => {
      const { strategy } = await loadConfigured();

      for (const params of [{}, { scope: "   " }, { scope: 42 }]) {
        db.upsert.mockClear();
        db.integrationUpsert.mockClear();
        const { err, user } = await runVerify(strategy, { params });

        expect(err).toBeNull();
        asSessionUser(user);
        // A blank or missing granted scope must not record an empty grant:
        // the requested set is the fallback.
        const scopes = scopeList(integrationWrite().create.scopes);
        expect(scopes).toEqual(expect.arrayContaining(REQUESTED_SCOPES));
      }
    });

    it("trims a padded granted scope string", async () => {
      const { strategy } = await loadConfigured();

      await runVerify(strategy, {
        params: { scope: `  ${GRANTED_SCOPE}  ` },
      });

      expect(integrationWrite().create.scopes).toBe(GRANTED_SCOPE);
    });

    it("accepts a sign-in that returns no refresh token", async () => {
      const { strategy } = await loadConfigured();

      const { err, user } = await runVerify(strategy, {
        refreshToken: undefined,
      });

      expect(err).toBeNull();
      asSessionUser(user);

      const write = integrationWrite();
      // Google omits the refresh token on a repeat consent: the statement
      // leaves the column out of its update rather than nulling the only copy
      // of the grant.
      expect("refreshTokenEnc" in write.update).toBe(false);
      expect(write.create.refreshTokenEnc).toBeNull();
    });

    it("refuses a disallowed address with a typed reason and no database write", async () => {
      const { strategy } = await loadConfigured();

      const { err, user, info } = await runVerify(strategy, {
        profile: buildProfile({
          emails: [{ value: STRANGER_EMAIL, verified: true }],
          _json: {
            sub: GOOGLE_ID,
            email: STRANGER_EMAIL,
            email_verified: true,
            name: NAME,
          },
        }),
      });

      // A refusal, not an error: `false` plus a fixed token the callback route
      // can redirect on — and never the address itself. The branding matters:
      // the callback route trusts `not_allowed` only from a `VerifyFailure`
      // instance, so a refactor back to a plain object would silently break it.
      // (Import after `loadConfigured` so the class comes from the same module
      // copy `vi.resetModules()` produced — a static import would never match.)
      const { VerifyFailure } = await import("./passport.js");
      expect(err).toBeNull();
      expect(user).toBe(false);
      expect(info).toBeInstanceOf(VerifyFailure);
      expect(info).toEqual({ message: "not_allowed" });
      expect(JSON.stringify(info)).not.toContain(STRANGER_EMAIL);
      expect(db.upsert).not.toHaveBeenCalled();
      // Nor a stored token: a stranger's sign-in leaves no row of either kind.
      expect(db.integrationUpsert).not.toHaveBeenCalled();
    });

    it("refuses a profile with no usable email before any database write", async () => {
      const { strategy } = await loadConfigured();
      const profile = buildProfile();
      delete profile.emails;
      profile._json = { sub: GOOGLE_ID };

      const { err, user, info } = await runVerify(strategy, { profile });

      const { VerifyFailure } = await import("./passport.js");
      expect(err).toBeNull();
      expect(user).toBe(false);
      expect(info).toBeInstanceOf(VerifyFailure);
      expect(info).toEqual({ message: "no_email" });
      expect(db.upsert).not.toHaveBeenCalled();
    });

    it("refuses an unverified email", async () => {
      const { strategy } = await loadConfigured();

      const { err, user, info } = await runVerify(strategy, {
        profile: buildProfile({
          emails: [{ value: RAW_EMAIL, verified: false }],
          _json: { sub: GOOGLE_ID, email: RAW_EMAIL, email_verified: false },
        }),
      });

      const { VerifyFailure } = await import("./passport.js");
      expect(err).toBeNull();
      expect(user).toBe(false);
      expect(info).toBeInstanceOf(VerifyFailure);
      expect(info).toEqual({ message: "email_unverified" });
      expect(db.upsert).not.toHaveBeenCalled();
    });

    it("refuses the sign-in when the token write fails", async () => {
      const { strategy } = await loadConfigured();
      const failure = new Error(
        `insert into "Integration" failed for ${EMAIL}: ${ACCESS_TOKEN}`,
      );
      failure.name = "PrismaClientKnownRequestError";
      db.integrationUpsert.mockRejectedValue(failure);
      const errorSpy = vi
        .spyOn(console, "error")
        .mockImplementation(() => undefined);

      const { err, user, info } = await runVerify(strategy);

      // A session with no stored credentials could not reach Google again, so
      // the write failing is a refusal rather than a signed-in user — and a
      // branded one, like every other refusal the route redirects on.
      const { VerifyFailure } = await import("./passport.js");
      expect(err).toBeNull();
      expect(user).toBe(false);
      expect(info).toBeInstanceOf(VerifyFailure);
      expect(info).toEqual({ message: "token_persist_failed" });
      // The user row stays: it holds no credentials and the next sign-in
      // repairs the integration.
      expect(db.upsert).toHaveBeenCalledTimes(1);

      // Exactly one diagnostic line, carrying the error's class and nothing
      // else — a Prisma message can quote a query, a value, or an address.
      expect(errorSpy).toHaveBeenCalledTimes(1);
      const line = (errorSpy.mock.calls[0] ?? []).map(String).join(" ");
      expect(line).toContain("google token persistence failed");
      expect(line).toContain("PrismaClientKnownRequestError");
      for (const secret of [
        ACCESS_TOKEN,
        REFRESH_TOKEN,
        EMAIL,
        failure.message,
      ]) {
        expect(mentions(line, secret)).toBe(false);
      }
    });

    it("reports a failing upsert as an error, not a refusal", async () => {
      const { strategy } = await loadConfigured();
      const failure = new Error("upsert failed");
      db.upsert.mockRejectedValue(failure);

      const { err, user } = await runVerify(strategy);

      // Passport ignores the promise the adapter returns, so an uncaught
      // rejection here would surface as an unhandled rejection and the request
      // would hang instead of 500ing.
      expect(err).toBe(failure);
      expect(user).toBeUndefined();
    });

    it("wraps a non-Error upsert rejection in an Error", async () => {
      const { strategy } = await loadConfigured();
      db.upsert.mockRejectedValue("database exploded");

      const { err } = await runVerify(strategy);

      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe("sign-in failed");
    });

    it("writes nothing identifying to the console", async () => {
      const { strategy } = await loadConfigured();
      const spies = {
        log: vi.spyOn(console, "log").mockImplementation(() => {}),
        info: vi.spyOn(console, "info").mockImplementation(() => {}),
        warn: vi.spyOn(console, "warn").mockImplementation(() => {}),
        error: vi.spyOn(console, "error").mockImplementation(() => {}),
        debug: vi.spyOn(console, "debug").mockImplementation(() => {}),
      };

      await runVerify(strategy);
      await runVerify(strategy, {
        profile: buildProfile({
          emails: [{ value: STRANGER_EMAIL, verified: true }],
          _json: {
            sub: GOOGLE_ID,
            email: STRANGER_EMAIL,
            email_verified: true,
          },
        }),
      });
      // The one line this module is allowed to write is the failed token
      // write; it must survive this sweep too.
      const storeFailure = new Error(
        `write failed for ${EMAIL}: ${REFRESH_TOKEN}`,
      );
      storeFailure.name = "PrismaClientInitializationError";
      db.integrationUpsert.mockRejectedValue(storeFailure);
      await runVerify(strategy);

      const written = Object.values(spies)
        .flatMap((spy) => spy.mock.calls.flat())
        .map((entry) =>
          typeof entry === "string" ? entry : JSON.stringify(entry),
        )
        .join(" ");

      expect(mentions(written, ACCESS_TOKEN)).toBe(false);
      expect(mentions(written, REFRESH_TOKEN)).toBe(false);
      expect(mentions(written, EMAIL)).toBe(false);
      expect(mentions(written, STRANGER_EMAIL)).toBe(false);
      expect(mentions(written, CLIENT_SECRET)).toBe(false);
      expect(mentions(written, storeFailure.message)).toBe(false);
    });
  });

  describe("session serializers", () => {
    it("serializes a user to its id and nothing else", async () => {
      const { serialize } = await loadConfigured();
      const user = {
        id: USER_ID,
        email: EMAIL,
        name: NAME,
        google: {
          accessToken: ACCESS_TOKEN,
          refreshToken: REFRESH_TOKEN,
          scopes: GRANTED_SCOPE,
        },
      };

      const {
        err,
        user: serialized,
        argc,
      } = await awaitDone((done) => {
        serialize(user, done);
      }, "serializeUser");

      expect(err).toBeNull();
      // Exactly the id: the cookie-backed session must carry no address and no
      // token, so a whole-object serializer is a leak, not a convenience.
      expect(serialized).toBe(USER_ID);
      expect(typeof serialized).toBe("string");
      expect(argc).toBe(2);

      const payload = JSON.stringify(serialized);
      expect(payload).not.toContain(EMAIL);
      expect(payload).not.toContain(NAME);
      expect(payload).not.toContain(ACCESS_TOKEN);
      expect(payload).not.toContain(REFRESH_TOKEN);
    });

    it("round-trips an id back to the stored user", async () => {
      const { serialize, deserialize } = await loadConfigured();

      const serialized = await awaitDone((done) => {
        serialize({ id: USER_ID, email: EMAIL }, done);
      }, "serializeUser");

      const { err, user } = await awaitDone((done) => {
        deserialize(serialized.user, done);
      }, "deserializeUser");

      expect(err).toBeFalsy();
      expect(user).toEqual({ id: USER_ID, email: EMAIL, name: NAME });

      expect(db.findUnique).toHaveBeenCalledTimes(1);
      const args = firstCallArg(db.findUnique);
      // Looked up by the serialized id, not by anything carried in the session.
      expect(args.where).toEqual({ id: USER_ID });
    });

    it("clears the session of a user that no longer exists", async () => {
      const { deserialize } = await loadConfigured();
      db.findUnique.mockResolvedValue(null);

      const { err, user } = await awaitDone((done) => {
        deserialize(USER_ID, done);
      }, "deserializeUser");

      // A session outliving its row is not a crash; the request continues
      // unauthenticated.
      expect(err).toBeNull();
      expect(user).toBe(false);
    });

    it("reports a failing session lookup as an error", async () => {
      const { deserialize } = await loadConfigured();
      const failure = new Error("findUnique failed");
      db.findUnique.mockRejectedValue(failure);

      const { err, user } = await awaitDone((done) => {
        deserialize(USER_ID, done);
      }, "deserializeUser");

      expect(err).toBe(failure);
      expect(user).toBeFalsy();
    });

    it("wraps a non-Error session lookup rejection in an Error", async () => {
      const { deserialize } = await loadConfigured();
      db.findUnique.mockRejectedValue("connection reset");

      const { err } = await awaitDone((done) => {
        deserialize(USER_ID, done);
      }, "deserializeUser");

      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe("session lookup failed");
    });
  });

  // F4: the allowlist used to be consulted at sign-in only, so a cookie issued
  // before an address was removed kept working for its full 30 days.
  describe("the allowlist re-check on every session restore", () => {
    const STORED_USER = { id: USER_ID, email: EMAIL, name: NAME };

    function restore(
      deserialize: (id: unknown, done: Done) => void,
    ): Promise<DoneArgs> {
      return awaitDone((done) => {
        deserialize(USER_ID, done);
      }, "deserializeUser");
    }

    function spyOnConsole() {
      return [
        vi.spyOn(console, "log").mockImplementation(() => {}),
        vi.spyOn(console, "info").mockImplementation(() => {}),
        vi.spyOn(console, "warn").mockImplementation(() => {}),
        vi.spyOn(console, "error").mockImplementation(() => {}),
        vi.spyOn(console, "debug").mockImplementation(() => {}),
      ];
    }

    it("restores a user whose address is still on the list", async () => {
      const { deserialize } = await loadConfigured();

      const { err, user } = await restore(deserialize);

      expect(err).toBeNull();
      expect(user).toEqual(STORED_USER);
    });

    it("refuses a user whose address was removed after sign-in", async () => {
      const { deserialize } = await loadConfigured();
      // Signed in while listed; the list has since been rewritten without it.
      vi.stubEnv("ALLOWED_EMAILS", STRANGER_EMAIL);

      const { err, user, argc } = await restore(deserialize);

      // Exactly the answer a deleted user row gets: not an error, so the
      // request continues unauthenticated and the gate answers its usual 401.
      expect(err).toBeNull();
      expect(user).toBe(false);
      expect(argc).toBe(2);
      // The row was still read by id — the refusal is about the address in it.
      expect(db.findUnique).toHaveBeenCalledTimes(1);
      expect(firstCallArg(db.findUnique).where).toEqual({ id: USER_ID });
    });

    it.each([
      ["empty", ""],
      ["all blank", "   \t "],
      ["only separators", " , ,, "],
      ["unset", undefined],
    ])("refuses everyone when the list is %s", async (_label, value) => {
      const { deserialize } = await loadConfigured();
      vi.stubEnv("ALLOWED_EMAILS", value);

      const { err, user } = await restore(deserialize);

      // Fail closed, per request: a misconfigured deploy signs the owner out
      // rather than leaving every existing cookie working.
      expect(err).toBeNull();
      expect(user).toBe(false);
    });

    it.each([
      ["the list entry is padded and mixed case", EMAIL, RAW_EMAIL],
      ["the stored address is padded and mixed case", RAW_EMAIL, EMAIL],
      [
        "the entry sits among others",
        EMAIL,
        `${STRANGER_EMAIL}, ${RAW_EMAIL} ,`,
      ],
    ])("still allows when %s", async (_label, stored, list) => {
      const { deserialize } = await loadConfigured();
      db.findUnique.mockResolvedValue({ ...STORED_USER, email: stored });
      vi.stubEnv("ALLOWED_EMAILS", list);

      const { err, user } = await restore(deserialize);

      // `isAllowed` normalizes both sides, and this path goes through it
      // rather than comparing strings itself.
      expect(err).toBeNull();
      expect(user).toEqual({ ...STORED_USER, email: stored });
    });

    it("reads the list on each restore, not once", async () => {
      const { deserialize } = await loadConfigured();

      expect((await restore(deserialize)).user).toEqual(STORED_USER);

      vi.stubEnv("ALLOWED_EMAILS", STRANGER_EMAIL);
      expect((await restore(deserialize)).user).toBe(false);

      // Same deserializer, same process: nothing was cached at registration.
      vi.stubEnv("ALLOWED_EMAILS", EMAIL);
      expect((await restore(deserialize)).user).toEqual(STORED_USER);
    });

    it("logs nothing at all when it refuses", async () => {
      const spies = spyOnConsole();
      const { deserialize } = await loadConfigured();
      vi.stubEnv("ALLOWED_EMAILS", STRANGER_EMAIL);

      await restore(deserialize);
      vi.stubEnv("ALLOWED_EMAILS", "");
      await restore(deserialize);

      // No line is the only line that cannot name the address, the list or
      // the user.
      const written = spies
        .flatMap((spy) => spy.mock.calls.flat())
        .map((entry) =>
          typeof entry === "string" ? entry : JSON.stringify(entry),
        )
        .join(" ");
      expect(mentions(written, EMAIL)).toBe(false);
      expect(mentions(written, STRANGER_EMAIL)).toBe(false);
      expect(mentions(written, USER_ID)).toBe(false);
      for (const spy of spies) {
        expect(spy).not.toHaveBeenCalled();
      }
    });

    it("still reports a failing lookup as an error, whatever the list says", async () => {
      const { deserialize } = await loadConfigured();
      const failure = new Error("findUnique failed");
      db.findUnique.mockRejectedValue(failure);
      vi.stubEnv("ALLOWED_EMAILS", "");

      const { err, user } = await restore(deserialize);

      // A database fault is not a revocation: it surfaces as it always did
      // instead of being folded into a quiet 401.
      expect(err).toBe(failure);
      expect(user).toBeFalsy();
    });

    it("still clears the session of a user row that is gone", async () => {
      const { deserialize } = await loadConfigured();
      db.findUnique.mockResolvedValue(null);

      const { err, user } = await restore(deserialize);

      expect(err).toBeNull();
      expect(user).toBe(false);
    });
  });
});
