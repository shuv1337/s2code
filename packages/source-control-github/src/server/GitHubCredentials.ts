import { normalizeHost } from "@t3tools/source-control-core/server/pullRequestUtils";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as HostProcess from "@t3tools/shared/HostProcess";

import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import {
  hostAccountsFor,
  readSourceControlHostSettings,
} from "@t3tools/source-control-core/shared/definition";
import type { ServerSettings } from "@t3tools/contracts/settings";
import {
  requireSettingsSecretLiteral,
  type SettingsSecretUnresolvedError,
} from "@t3tools/contracts/settingsSecretValue";

import * as GitHubClient from "../shared/definition.ts";
import { makeGhProcess } from "./gitHubCliProcess.ts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Result from "effect/Result";
import { VcsProcessExitError } from "@t3tools/contracts/vcs";

/**
 * Every gh run on the server shares this. A burst of them (a status poll across many checkouts)
 * otherwise starts enough at once to trip GitHub's secondary rate limit.
 */
export const GH_PROCESS_CONCURRENCY = { key: "gh", limit: 4 } as const;

const CACHE_CAPACITY = 32;
const TOKEN_TTL_MS = Duration.toMillis(Duration.minutes(5));
const MISSING_TTL_MS = Duration.toMillis(Duration.seconds(10));
const CLI_FAILURE_BACKOFF_STEPS_MS = [
  Duration.toMillis(Duration.seconds(30)),
  Duration.toMillis(Duration.seconds(60)),
  Duration.toMillis(Duration.seconds(120)),
  Duration.toMillis(Duration.seconds(300)),
] as const;

const KEYRING_OR_AUTH_LOCK_PATTERN =
  /\b(?:keyring|keychain|seckeychain|secret[\s-]*service|libsecret|kwallet|gnome-keyring|org\.freedesktop\.secrets|dbus|auth[\s-]*lock)\b|cannot unlock|collection\s+(?:is\s+)?locked|user interaction is not allowed/i;

const cliFailureCooldownMs = (attempt: number): number =>
  CLI_FAILURE_BACKOFF_STEPS_MS[
    Math.min(Math.max(0, attempt - 1), CLI_FAILURE_BACKOFF_STEPS_MS.length - 1)
  ]!;

export const GitHubCredentialSource = Schema.Literals(["settings", "app", "env", "gh"]);
export type GitHubCredentialSource = typeof GitHubCredentialSource.Type;

export interface GitHubCredential {
  readonly host: string;
  readonly token: Redacted.Redacted<string>;
  readonly source: GitHubCredentialSource;
  /** The selected or active gh login for display in errors. */
  readonly account?: string;
  readonly fingerprint: string;
  /** An owner or repository rule in Settings picked this login, not the host's own choice. */
  readonly ruled?: boolean;
}

const SETTINGS = "Settings → Source control & issues";
const GIT_ACCESS = "Git remote access can use different credentials from the GitHub API.";

/**
 * Follows the access hint in errors an agent reads. Without it an agent that gets the work done
 * through gh in a shell says nothing, and the repository stays unreachable from T3 Code.
 */
export const ACCESS_HINT_STAKES =
  "Until then T3 Code's own features stay broken for this repository, even if gh in a shell works, so the user needs to know.";

/** A GitHub login, with the underscore enterprise-managed ones carry. Tokens are longer. */
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/;

interface CredentialOrigin {
  readonly host: string;
  readonly source?: GitHubCredentialSource | undefined;
  readonly account?: string | undefined;
}

/**
 * Which credential a refused request carried and how to change it, for errors an agent or user
 * reads. Built from the source and login only, never from the token.
 */
export function credentialAccessHint(input: CredentialOrigin): string {
  const { host, source, account } = input;
  const as = account === undefined ? "" : ` (account ${account})`;
  switch (source) {
    case "gh":
      return `T3 Code used ${account === undefined ? "the active gh account" : `the gh account ${account}`} for ${host}. If another account can see it, pick that account in ${SETTINGS}.`;
    case "settings":
      return `T3 Code used the token saved in Settings for ${host}${as}. If another account can see it, replace the token in ${SETTINGS}.`;
    case "env":
      return `T3 Code used the server's environment token for ${host}${as}, which outranks the account picked in ${SETTINGS}. If another account can see it, change or unset that token.`;
    case "app":
      return `T3 Code used its ${GitHubClient.APP_SIGN_IN.appName} sign-in for ${host}${as}, which reaches only repositories where the app is installed. Change how T3 Code signs in under ${SETTINGS}.`;
    case undefined:
      return `If another GitHub account can see it, pick that account in ${SETTINGS}.`;
  }
}

export function credentialRejectionHint(input: CredentialOrigin): string {
  const { host, source, account } = input;
  switch (source) {
    case "env": {
      const variables = isGitHubDotCom(host)
        ? "GH_TOKEN or GITHUB_TOKEN"
        : "GH_ENTERPRISE_TOKEN or GITHUB_ENTERPRISE_TOKEN";
      return `GitHub rejected the server environment token for ${host}. ${variables} overrides the gh login. Update or unset it where the server starts and restart the server, or save a token in ${SETTINGS}. ${GIT_ACCESS}`;
    }
    case "settings":
      return `GitHub rejected the token saved in Settings for ${host}. Replace or remove it in ${SETTINGS}. ${GIT_ACCESS}`;
    case "app":
      return `GitHub rejected the app sign-in for ${host}. Sign in again under ${SETTINGS}. ${GIT_ACCESS}`;
    case "gh":
      return `GitHub rejected the gh login${account === undefined ? "" : ` for ${account}`} on ${host}. Run \`gh auth login --hostname ${host}\` as the server user or select another account in ${SETTINGS}. ${GIT_ACCESS}`;
    case undefined:
      return `Check the GitHub account and host for ${host} in ${SETTINGS}. ${GIT_ACCESS}`;
  }
}

export class GitHubCliMissingError extends Schema.TaggedError<GitHubCliMissingError>()(
  "GitHubCliMissingError",
  { host: Schema.String },
) {
  override get message(): string {
    return `The server could not find the GitHub CLI for ${this.host}. Connect an account in ${SETTINGS} or set ${isGitHubDotCom(this.host) ? "GH_TOKEN" : "GH_ENTERPRISE_TOKEN and GH_HOST"}, or install gh on the server and run \`gh auth login --hostname ${this.host}\`. ${GIT_ACCESS}`;
  }

  get userFacingDetail(): string {
    return this.message;
  }
}

export class GitHubNotSignedInError extends Schema.TaggedError<GitHubNotSignedInError>()(
  "GitHubNotSignedInError",
  { host: Schema.String, account: Schema.optional(Schema.String) },
) {
  override get message(): string {
    if (!isGitHubHost(this.host)) return `Check the GitHub host in ${SETTINGS}.`;
    const account = this.account === undefined ? "" : ` (account ${this.account})`;
    return `The server's GitHub CLI returned no credential for ${this.host}${account}. Run \`gh auth login --hostname ${this.host}\` as the server user or connect an account in ${SETTINGS}. ${GIT_ACCESS}`;
  }

  get userFacingDetail(): string {
    return this.message;
  }
}

export class GitHubHostDisabledError extends Schema.TaggedError<GitHubHostDisabledError>()(
  "GitHubHostDisabledError",
  { host: Schema.String },
) {
  override get message(): string {
    return `GitHub host ${this.host} is turned off in ${SETTINGS}.`;
  }

  get userFacingDetail(): string {
    return this.message;
  }
}

export class GitHubCliFailedError extends Schema.TaggedError<GitHubCliFailedError>()(
  "GitHubCliFailedError",
  { host: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `The GitHub CLI could not hand over a credential for ${this.host}. Check \`gh auth status\` as the server user or connect an account in ${SETTINGS}. ${GIT_ACCESS}`;
  }
}

export class GitHubCliOutdatedError extends Schema.TaggedError<GitHubCliOutdatedError>()(
  "GitHubCliOutdatedError",
  { host: Schema.String },
) {
  override get message(): string {
    return `The GitHub CLI on the server is too old to retrieve a credential for ${this.host}. Update \`gh\` to 2.40.0 or newer and try again.`;
  }
}

export class GitHubCliTimeoutError extends Schema.TaggedError<GitHubCliTimeoutError>()(
  "GitHubCliTimeoutError",
  { host: Schema.String, timeoutMs: Schema.Number, cause: Schema.Defect() },
) {
  override get message(): string {
    return `The GitHub CLI did not hand over a credential for ${this.host} within ${this.timeoutMs / 1000} seconds. Retry or connect an account in ${SETTINGS}.`;
  }
}

export type GitHubCredentialUnavailableError =
  | GitHubCliMissingError
  | GitHubNotSignedInError
  | GitHubHostDisabledError
  | GitHubCliFailedError
  | GitHubCliOutdatedError
  | GitHubCliTimeoutError
  | SettingsSecretUnresolvedError;

export interface GitHubCredentialGetOptions {
  readonly bypassCooldown?: boolean;
}

export class GitHubCredentials extends Context.Service<
  GitHubCredentials,
  {
    /**
     * The token for a repository on `host`, given as `owner/name` or just its owner. Without one,
     * or for one Settings have no rule for, it is the host's account.
     */
    readonly get: (
      host: string,
      repository?: string | null,
      options?: GitHubCredentialGetOptions,
    ) => Effect.Effect<GitHubCredential, GitHubCredentialUnavailableError>;
    /** The token saved in Settings for `host`, which outranks every other source. */
    readonly saved: (
      host: string,
    ) => Effect.Effect<
      Option.Option<GitHubCredential>,
      GitHubHostDisabledError | GitHubNotSignedInError | SettingsSecretUnresolvedError
    >;
    readonly fingerprint: (host: string, token: string) => Effect.Effect<string>;
    readonly invalidate: (host: string) => Effect.Effect<void>;
  }
>()("@t3tools/source-control-github/server/GitHubCredentials") {}

const HOSTNAME =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::\d{1,5})?$/;

/** API URLs are built from the host text, so anything but a bare hostname could redirect a token. */
export function isGitHubHost(host: string): boolean {
  return HOSTNAME.test(host);
}

/** Hosts gh treats as GitHub.com-like for `GH_TOKEN`: github.com and GHE.com data residency. */
export function isGitHubDotCom(host: string): boolean {
  return host === "github.com" || host.endsWith(".ghe.com");
}

/** Restrict GH_ENTERPRISE_TOKEN to GH_HOST to prevent remote URLs from leaking it. */
export function environmentToken(
  host: string,
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  if (!isGitHubHost(host)) return null;
  const names = isGitHubDotCom(host)
    ? ["GH_TOKEN", "GITHUB_TOKEN"]
    : env.GH_HOST?.trim().toLowerCase() === host
      ? ["GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"]
      : [];
  for (const name of names) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  return null;
}

type GitHubCliBackoffError = GitHubCliTimeoutError | GitHubCliFailedError;

interface CacheEntry {
  readonly exit: Exit.Exit<GitHubCredential, GitHubCredentialUnavailableError>;
  readonly expiresAt: number;
}

interface HostBackoff {
  readonly attempt: number;
  readonly retryAt: number;
  readonly error: GitHubCliBackoffError;
}

interface InFlightHostLookup {
  readonly key: string;
  readonly done: Deferred.Deferred<GitHubCredential, GitHubCredentialUnavailableError>;
  fiber: Fiber.Fiber<void> | undefined;
  waiters: number;
  settled: boolean;
  invalidated: boolean;
}

const isBackoffError = (error: GitHubCredentialUnavailableError): error is GitHubCliBackoffError =>
  error._tag === "GitHubCliTimeoutError" || error._tag === "GitHubCliFailedError";

/** @public */
export const make = Effect.gen(function* () {
  const sourceControlHost = yield* SourceControlHost.SourceControlHost;
  const process = yield* makeGhProcess;
  const crypto = yield* Digest.Digest;
  const environment = yield* HostProcess.Environment;
  const workingDirectory = yield* HostProcess.WorkingDirectory;
  const scope = yield* Effect.scope;

  const entries = new Map<string, CacheEntry>();
  const backoff = new Map<string, HostBackoff>();
  const inFlight = new Map<string, InFlightHostLookup>();

  const setCacheEntry = (key: string, entry: CacheEntry) => {
    entries.delete(key);
    if (entries.size >= CACHE_CAPACITY) {
      const oldest = entries.keys().next().value;
      if (oldest !== undefined) entries.delete(oldest);
    }
    entries.set(key, entry);
  };

  const clearHostCache = (host: string) => {
    for (const key of entries.keys()) {
      if (key === host || key.startsWith(`${host}\u0000`)) {
        entries.delete(key);
      }
    }
  };

  const clearHostFailures = (host: string) => {
    for (const [key, entry] of entries) {
      if ((key === host || key.startsWith(`${host}\u0000`)) && Exit.isFailure(entry.exit)) {
        entries.delete(key);
      }
    }
  };

  const setHostBackoff = (host: string, entry: HostBackoff, now: number) => {
    backoff.delete(host);
    if (backoff.size >= CACHE_CAPACITY) {
      for (const [candidate, existing] of backoff) {
        if (existing.retryAt <= now) {
          backoff.delete(candidate);
        }
      }
    }
    if (backoff.size >= CACHE_CAPACITY) {
      const oldest = backoff.keys().next().value;
      if (oldest !== undefined) backoff.delete(oldest);
    }
    backoff.set(host, entry);
  };

  const fingerprintOf = (host: string, token: string) =>
    crypto.digest(Digest.sha256, new TextEncoder().encode(token)).pipe(
      Effect.map((digest) => `${host}:${Hex.encode(digest)}`),
      Effect.orDie,
    );

  // Runs inside `lookup`/`fromActive`, which own the span.
  const fromGh = Effect.fnUntraced(function* (host: string, account: string | undefined) {
    const output = yield* process
      .run({
        operation: "GitHubCredentials.get",
        command: "gh",
        args: [
          "auth",
          "token",
          "--hostname",
          host,
          ...(account === undefined ? [] : ["--user", account]),
        ],
        cwd: workingDirectory,
        // Never let gh print the token into a debug log. gh answers any host but github.com with
        // the enterprise variables, which would undo the GH_HOST restriction above.
        env: {
          GH_DEBUG: "",
          GH_PROMPT_DISABLED: "1",
          GH_ENTERPRISE_TOKEN: "",
          GITHUB_ENTERPRISE_TOKEN: "",
        },
        allowNonZeroExit: true,
        timeoutMs: 10_000,
        concurrency: GH_PROCESS_CONCURRENCY,
      })
      .pipe(
        Effect.mapError((error) =>
          error._tag === "VcsProcessSpawnError" &&
          error.cause instanceof PlatformError.PlatformError &&
          error.cause.reason._tag === "NotFound"
            ? new GitHubCliMissingError({ host })
            : error._tag === "VcsProcessTimeoutError"
              ? new GitHubCliTimeoutError({ host, timeoutMs: error.timeoutMs, cause: error })
              : new GitHubCliFailedError({ host, cause: error }),
        ),
      );

    if (output.exitCode !== 0) {
      // gh before 2.17 has no `auth token`, and before 2.40 no `--user`; its parser rejects the flag.
      if (output.stderr.includes("unknown flag: --")) {
        return yield* new GitHubCliOutdatedError({ host });
      }
      if (KEYRING_OR_AUTH_LOCK_PATTERN.test(output.stderr)) {
        return yield* new GitHubCliFailedError({
          host,
          cause: VcsProcessExitError.fromProcessExit(
            {
              operation: "GitHubCredentials.get",
              command: "gh",
              cwd: workingDirectory,
            },
            {
              exitCode: output.exitCode,
              stderr: output.stderr,
              stderrTruncated: output.stderrTruncated,
            },
            "command-failed",
          ),
        });
      }
      return yield* new GitHubNotSignedInError({
        host,
        ...(account === undefined ? {} : { account }),
      });
    }

    const token = output.stdout.trim();
    if (token === "") {
      return yield* new GitHubNotSignedInError({
        host,
        ...(account === undefined ? {} : { account }),
      });
    }
    return token;
  });

  /** The login gh uses for `host` when none is asked for, read from its config without a request. */
  const activeAccount = (host: string) =>
    process
      .run({
        operation: "GitHubCredentials.activeAccount",
        command: "gh",
        args: ["config", "get", "user", "--host", host],
        cwd: workingDirectory,
        env: { GH_DEBUG: "", GH_PROMPT_DISABLED: "1" },
        timeoutMs: 3_000,
        concurrency: GH_PROCESS_CONCURRENCY,
      })
      .pipe(
        Effect.map((output) => output.stdout.trim()),
        Effect.orElseSucceed(() => ""),
      );

  // A named lookup can stall on a locked keyring. Let gh check its config first and
  // drop the account label if the active login changes during the lookup.
  const fromActive = Effect.fn("GitHubCredentials.fromActive")(function* (host: string) {
    const login = yield* activeAccount(host);
    const token = yield* fromGh(host, undefined);
    const account =
      LOGIN.test(login) && login !== token && (yield* activeAccount(host)) === login
        ? login
        : undefined;
    return { token, account };
  });

  const readSettings = (settings: ServerSettings) =>
    readSourceControlHostSettings(
      GitHubClient.settings,
      settings.sourceControlHosts[GitHubClient.definition.kind],
    );

  const hostChoice = (host: string) =>
    sourceControlHost.settings.get.pipe(
      Effect.map((settings) => readSettings(settings).hosts[host]),
      Effect.orElseSucceed(() => undefined),
    );

  const savedToken = (host: string) =>
    sourceControlHost.settings.getWithSecrets(GitHubClient.definition.kind).pipe(
      Effect.map((settings) => ({
        token: readSettings(settings).tokens[host],
        secretProviders: settings.secretProviders,
      })),
      Effect.orElseSucceed(() => ({ token: undefined, secretProviders: {} })),
      Effect.flatMap(({ token, secretProviders }) =>
        requireSettingsSecretLiteral(token, secretProviders),
      ),
      Effect.map((token) => token.trim() || null),
    );

  const cacheKey = (host: string, accounts: ReadonlyArray<string>) =>
    [host, ...accounts].join("\u0000");

  const lookup = Effect.fn("GitHubCredentials.lookup")(function* (
    host: string,
    accounts: ReadonlyArray<string>,
  ) {
    let selected: { readonly token: string; readonly account: string | undefined } | null = null;
    for (const choice of accounts) {
      if (selected !== null) break;
      selected = yield* fromGh(host, choice).pipe(
        Effect.map((token) => ({ token, account: choice as string | undefined })),
        Effect.catchTags({
          GitHubNotSignedInError: () => Effect.succeed(null),
          // Older versions of gh can read the active login but cannot select one with --user.
          GitHubCliOutdatedError: () => fromActive(host),
        }),
      );
    }
    const { token, account } = selected ?? (yield* fromActive(host));
    return {
      host,
      token: Redacted.make(token),
      source: "gh",
      ...(account === undefined ? {} : { account }),
      fingerprint: yield* fingerprintOf(host, token),
    } satisfies GitHubCredential;
  });

  // Runs inside `resolveFromGh`, which owns the span; per-host single-flight keeps a cancelled
  // first caller from wedging or aborting sibling waiters while still cancelling abandoned work.
  const startOrJoinFlight = Effect.fnUntraced(function* (
    host: string,
    key: string,
    accounts: ReadonlyArray<string>,
  ): Effect.fn.Return<
    | { readonly _tag: "Settled"; readonly credential: GitHubCredential }
    | { readonly _tag: "Retry" },
    GitHubCredentialUnavailableError
  > {
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        let flight = inFlight.get(host);
        if (flight !== undefined) {
          flight.waiters += 1;
        } else {
          // Synchronous check + insert (no yield before `inFlight.set`) prevents simultaneous
          // callers on the same host from racing and spawning duplicate `gh` subprocesses.
          const done = Deferred.makeUnsafe<GitHubCredential, GitHubCredentialUnavailableError>();
          const created: InFlightHostLookup = {
            key,
            done,
            fiber: undefined,
            waiters: 1,
            settled: false,
            invalidated: false,
          };
          inFlight.set(host, created);
          const runLookup = Effect.interruptible(lookup(host, accounts)).pipe(
            Effect.onExit((exit) =>
              Effect.gen(function* () {
                const now = yield* Clock.currentTimeMillis;
                created.settled = true;
                if (inFlight.get(host) === created) {
                  inFlight.delete(host);
                }
                if (!created.invalidated) {
                  if (Exit.isSuccess(exit)) {
                    backoff.delete(host);
                    setCacheEntry(key, { exit, expiresAt: now + TOKEN_TTL_MS });
                  } else {
                    const failure = Exit.findErrorOption(exit);
                    if (Option.isSome(failure)) {
                      if (isBackoffError(failure.value)) {
                        const attempt = (backoff.get(host)?.attempt ?? 0) + 1;
                        clearHostFailures(host);
                        setHostBackoff(
                          host,
                          {
                            attempt,
                            retryAt: now + cliFailureCooldownMs(attempt),
                            error: failure.value,
                          },
                          now,
                        );
                      } else {
                        setCacheEntry(key, { exit, expiresAt: now + MISSING_TTL_MS });
                      }
                    }
                  }
                }
                yield* Deferred.done(done, exit);
              }),
            ),
            Effect.ignore,
          );
          created.fiber = yield* Effect.forkIn(runLookup, scope, { startImmediately: true });
          flight = created;
        }

        const releaseWaiter = Effect.suspend(() => {
          flight.waiters -= 1;
          if (flight.waiters === 0 && !flight.settled) {
            if (inFlight.get(host) === flight) {
              inFlight.delete(host);
            }
            return flight.fiber === undefined ? Effect.void : Fiber.interrupt(flight.fiber);
          }
          return Effect.void;
        });

        if (flight.key === key) {
          const credential = yield* restore(Deferred.await(flight.done)).pipe(
            Effect.ensuring(releaseWaiter),
          );
          return { _tag: "Settled", credential } as const;
        }

        const outcome = yield* restore(Effect.result(Deferred.await(flight.done))).pipe(
          Effect.ensuring(releaseWaiter),
        );
        if (Result.isFailure(outcome) && isBackoffError(outcome.failure)) {
          return yield* outcome.failure;
        }
        return { _tag: "Retry" } as const;
      }),
    );
  });

  const resolveFromGh = Effect.fn("GitHubCredentials.resolveFromGh")(function* (
    host: string,
    accounts: ReadonlyArray<string>,
    bypassCooldown: boolean,
  ): Effect.fn.Return<GitHubCredential, GitHubCredentialUnavailableError> {
    const key = cacheKey(host, accounts);
    while (true) {
      const now = yield* Clock.currentTimeMillis;
      const cached = entries.get(key);
      if (cached !== undefined) {
        if (cached.expiresAt > now) {
          if (Exit.isSuccess(cached.exit)) return cached.exit.value;
          if (!bypassCooldown) return yield* cached.exit;
        } else {
          entries.delete(key);
        }
      }

      const activeBackoff = backoff.get(host);
      if (activeBackoff !== undefined && activeBackoff.retryAt > now && !bypassCooldown) {
        return yield* activeBackoff.error;
      }

      const outcome = yield* startOrJoinFlight(host, key, accounts);
      if (outcome._tag === "Settled") {
        return outcome.credential;
      }
    }
  });

  const saved = Effect.fn("GitHubCredentials.saved")(function* (rawHost: string) {
    const host = normalizeHost(rawHost);
    if (!isGitHubHost(host)) return yield* new GitHubNotSignedInError({ host });
    if ((yield* hostChoice(host))?.enabled === false) {
      return yield* new GitHubHostDisabledError({ host });
    }
    const token = yield* savedToken(host);
    if (token === null) return Option.none<GitHubCredential>();
    backoff.delete(host);
    return Option.some<GitHubCredential>({
      host,
      token: Redacted.make(token),
      source: "settings",
      fingerprint: yield* fingerprintOf(host, token),
    });
  });

  return GitHubCredentials.of({
    get: Effect.fn("GitHubCredentials.get")(function* (
      rawHost: string,
      repository?: string | null,
      options?: GitHubCredentialGetOptions,
    ) {
      const host = normalizeHost(rawHost);
      const fromSettings = yield* saved(host);
      if (Option.isSome(fromSettings)) return fromSettings.value;
      const token = environmentToken(host, environment);
      if (token !== null) {
        backoff.delete(host);
        return {
          host,
          token: Redacted.make(token),
          source: "env" as const,
          fingerprint: yield* fingerprintOf(host, token),
        };
      }
      const choice = yield* hostChoice(host);
      const credential = yield* resolveFromGh(
        host,
        hostAccountsFor(choice, repository),
        options?.bypassCooldown === true,
      );
      const { account: _hostAccount, ...rules } = choice ?? {};
      return credential.source === "gh" &&
        credential.account !== undefined &&
        hostAccountsFor({ enabled: true, ...rules }, repository).includes(credential.account)
        ? { ...credential, ruled: true }
        : credential;
    }),
    saved,
    fingerprint: fingerprintOf,
    invalidate: Effect.fn("GitHubCredentials.invalidate")(function (rawHost) {
      const host = normalizeHost(rawHost);
      return Effect.sync(() => {
        clearHostCache(host);
        backoff.delete(host);
        const active = inFlight.get(host);
        if (active !== undefined) {
          active.invalidated = true;
          inFlight.delete(host);
        }
      });
    }),
  });
});

export const layer = Layer.effect(GitHubCredentials, make);
