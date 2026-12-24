import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { DEFAULT_SERVER_SETTINGS, SecretProviderKind } from "@t3tools/contracts/settings";
import { VcsProcessTimeoutError } from "@t3tools/contracts/vcs";
import type * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as GitHubRest from "./GitHubRest.ts";
import * as GitHubSourceControlProvider from "./GitHubSourceControlProvider.ts";

const TOKEN_VARIABLES = [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
] as const;

const ENTERPRISE_TOKEN_VARIABLES = ["GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"] as const;

type HostChoice = {
  readonly account?: string;
  readonly enabled?: boolean;
  readonly owners?: Record<string, string>;
  readonly repositories?: Record<string, string>;
};

const hostSettings = (hosts: Record<string, HostChoice>) =>
  Object.fromEntries(
    Object.entries(hosts).map(([host, choice]) => [host, { enabled: true, ...choice }]),
  );

function harness(
  hosts: Record<string, HostChoice> = {},
  signedOut: ReadonlyArray<string> = [],
  tokens: Record<string, string> = {},
  activeLogin: string | null = "personal",
  tokenFailure?: "timeout" | "--hostname" | "--user",
  loginAtDefaultLookup = activeLogin,
) {
  const calls: Array<ReadonlyArray<string>> = [];
  const answer: SourceControlHost.SourceControlHost["Service"]["process"]["run"] = (input) =>
    Effect.sync(() => {
      calls.push(input.args);
      if (input.args[0] === "config") {
        return {
          exitCode: ChildProcessSpawner.ExitCode(0),
          stdout: activeLogin === null ? "" : `${activeLogin}\n`,
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
        };
      }
      if (tokenFailure && input.args.includes(tokenFailure)) {
        expect(input.allowNonZeroExit).toBe(true);
        return {
          exitCode: ChildProcessSpawner.ExitCode(1),
          stdout: "",
          stderr: `unknown flag: ${tokenFailure}\n\nUsage:  gh auth <command> [flags]\n`,
          stdoutTruncated: false,
          stderrTruncated: false,
        };
      }
      const hasUser = input.args.includes("--user");
      if (!hasUser) activeLogin = loginAtDefaultLookup;
      const userIndex = input.args.indexOf("--user");
      const user = hasUser ? input.args[userIndex + 1] : undefined;
      if (user !== undefined && signedOut.includes(user)) {
        return {
          exitCode: ChildProcessSpawner.ExitCode(1),
          stdout: "",
          stderr: "no oauth token found",
          stdoutTruncated: false,
          stderrTruncated: false,
        };
      }
      // gh hands the enterprise variables to every host but github.com.
      const fromEnterpriseEnv = input.args.includes("github.com")
        ? undefined
        : ENTERPRISE_TOKEN_VARIABLES.map(
            (name) =>
              (input.env !== undefined && name in input.env ? input.env : process.env)[name],
          ).find(Boolean);
      if (fromEnterpriseEnv !== undefined) {
        return {
          exitCode: ChildProcessSpawner.ExitCode(0),
          stdout: `${fromEnterpriseEnv}\n`,
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
        };
      }
      return {
        exitCode: ChildProcessSpawner.ExitCode(0),
        stdout: user === undefined ? "active-token\n" : `token-for-${user}\n`,
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
      };
    });
  const run: typeof answer = (input) =>
    tokenFailure === "timeout" && input.args[0] === "auth"
      ? Effect.sync(() => calls.push(input.args)).pipe(
          Effect.andThen(
            new VcsProcessTimeoutError({
              operation: input.operation,
              command: "gh",
              cwd: "/",
              timeoutMs: 10_000,
            }),
          ),
        )
      : answer(input);
  const layer = GitHubCredentials.layer.pipe(
    Layer.provideMerge(
      TestSourceControlHost.layer({
        settings: applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
          sourceControlHosts: { github: { hosts: hostSettings(hosts), tokens } },
        }),
        process: { run },
      }),
    ),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(FileSystem.layerNoop({})),
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => Effect.die(`Unexpected request to ${request.url}`)),
      ),
    ),
  );
  return { layer, calls };
}

describe("GitHubCredentials", () => {
  beforeEach(() => {
    for (const name of TOKEN_VARIABLES) vi.stubEnv(name, "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.effect("lets an environment token win over a pinned account, as gh does", () => {
    vi.stubEnv("GH_TOKEN", "from-env");
    const { layer, calls } = harness({ "github.com": { account: "work" } });
    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      const credential = yield* credentials.get("github.com");
      expect(Redacted.value(credential.token)).toBe("from-env");
      expect(credential.source).toBe("env");
      expect(calls).toEqual([]);

      vi.stubEnv("GH_TOKEN", "rotated");
      expect(Redacted.value((yield* credentials.get("github.com")).token)).toBe("rotated");
      vi.stubEnv("GH_TOKEN", "");
      expect((yield* credentials.get("github.com")).account).toBe("work");
      vi.stubEnv("GH_TOKEN", "restored");
      expect(Redacted.value((yield* credentials.get("github.com")).token)).toBe("restored");
    }).pipe(Effect.provide(layer));
  });

  it.effect("distinguishes the active gh token from a pin for the same login", () => {
    const { layer, calls } = harness();
    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      const settings = yield* TestSourceControlHost.TestSourceControlHostSettings;
      const active = yield* credentials.get("github.com");
      expect(Redacted.value(active.token)).toBe("active-token");
      expect(calls.filter((args) => args[0] === "auth")).toEqual([
        ["auth", "token", "--hostname", "github.com"],
      ]);
      // gh names its active login, so an error can say whose token was refused.
      expect(active.account).toBe("personal");
      expect(GitHubCredentials.credentialAccessHint(active)).toContain(
        "the gh account personal for github.com",
      );

      yield* settings.update({
        sourceControlHosts: {
          github: { hosts: { "github.com": { account: "personal", enabled: true } } },
        },
      });
      const pinned = yield* credentials.get("github.com");
      expect(Redacted.value(pinned.token)).toBe("token-for-personal");
      expect(pinned.account).toBe("personal");
      expect(calls).toEqual([
        ["config", "get", "user", "--host", "github.com"],
        ["auth", "token", "--hostname", "github.com"],
        ["config", "get", "user", "--host", "github.com"],
        ["auth", "token", "--hostname", "github.com", "--user", "personal"],
      ]);

      yield* settings.update({
        sourceControlHosts: {
          github: { hosts: { "github.com": { account: "work", enabled: true } } },
        },
      });
      const picked = yield* credentials.get("github.com");
      expect(Redacted.value(picked.token)).toBe("token-for-work");
      expect(picked.account).toBe("work");
      const hint = GitHubCredentials.credentialAccessHint(picked);
      expect(hint).toContain("the gh account work for github.com");
      expect(hint).not.toContain(Redacted.value(picked.token));

      yield* settings.update({
        sourceControlHosts: { github: { hosts: { "github.com": { enabled: false } } } },
      });
      expect((yield* Effect.flip(credentials.get("github.com")))._tag).toBe(
        "GitHubHostDisabledError",
      );

      yield* settings.update({ sourceControlHosts: { github: { hosts: {} } } });
      expect(Redacted.value((yield* credentials.get("github.com")).token)).toBe("active-token");
      expect(calls).toHaveLength(5);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "resolves repository, owner, host and active credentials in order, skipping stale rules",
    () => {
      const { layer } = harness(
        {
          "github.com": {
            account: "personal",
            owners: { acme: "work", departed: "gone", same: "personal" },
            repositories: { "acme/handbook": "docs", "acme/legacy": "gone" },
          },
          "ghe.example.test": { account: "gone", owners: { acme: "gone" } },
        },
        ["gone"],
        {},
        "me",
      );
      return Effect.gen(function* () {
        const credentials = yield* GitHubCredentials.GitHubCredentials;
        const tokenFor = (host: string, repository: string) =>
          credentials
            .get(host, repository)
            .pipe(Effect.map((credential) => Redacted.value(credential.token)));
        expect(yield* tokenFor("GitHub.com", "Acme/Handbook")).toBe("token-for-docs");
        expect(yield* tokenFor("github.com", "acme/web")).toBe("token-for-work");
        expect(yield* tokenFor("github.com", "acme/legacy")).toBe("token-for-work");
        expect(yield* tokenFor("github.com", "departed/web")).toBe("token-for-personal");
        expect(yield* tokenFor("github.com", "other/web")).toBe("token-for-personal");
        expect(yield* tokenFor("github.com", "constructor/repo")).toBe("token-for-personal");
        expect(yield* tokenFor("ghe.example.test", "acme/web")).toBe("active-token");
        // A rule is the reason a login acts, even one naming the host's own login.
        const ruledFor = (repository: string) =>
          credentials.get("github.com", repository).pipe(Effect.map((held) => held.ruled === true));
        expect(yield* ruledFor("acme/web")).toBe(true);
        expect(yield* ruledFor("departed/web")).toBe(false);
        expect(yield* ruledFor("other/web")).toBe(false);
        expect(yield* ruledFor("same/web")).toBe(true);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("recommends updating gh when auth token rejects --hostname", () => {
    const { layer } = harness({}, [], {}, "personal", "--hostname");
    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      const error = yield* Effect.flip(credentials.get("github.com"));
      expect(error._tag).toBe("GitHubCliOutdatedError");
      expect(error.message).toMatch(/update|upgrade/i);
    }).pipe(Effect.provide(layer));
  });

  it.effect("uses the active login when gh rejects --user for a repository rule", () => {
    const { layer } = harness(
      { "github.com": { repositories: { "acme/web": "work" } } },
      [],
      {},
      "personal",
      "--user",
    );
    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      const credential = yield* credentials.get("github.com", "acme/web");
      expect(Redacted.value(credential.token)).toBe("active-token");
      expect(credential.account).toBe("personal");
      expect(credential.ruled).toBeUndefined();
    }).pipe(Effect.provide(layer));
  });

  it.effect("falls back to the active login when the pinned one is no longer signed in", () => {
    const { layer, calls } = harness({ "github.com": { account: "gone" } }, ["gone"]);
    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      const credential = yield* credentials.get("github.com");
      expect(Redacted.value(credential.token)).toBe("active-token");
      // The active login served the token, so the pinned one must not be reported as used.
      expect(credential.account).toBe("personal");
      expect(calls).toEqual([
        ["auth", "token", "--hostname", "github.com", "--user", "gone"],
        ["config", "get", "user", "--host", "github.com"],
        ["auth", "token", "--hostname", "github.com"],
        ["config", "get", "user", "--host", "github.com"],
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("does not attribute a fallback token to a rule if gh switches accounts", () => {
    const { layer } = harness(
      { "github.com": { owners: { acme: "work" } } },
      ["work"],
      {},
      "work",
      undefined,
      "personal",
    );
    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      const credential = yield* credentials.get("github.com", "acme/web");
      expect(Redacted.value(credential.token)).toBe("active-token");
      expect(credential.account).toBeUndefined();
      expect(credential.ruled).toBeUndefined();
    }).pipe(Effect.provide(layer));
  });

  it.effect.each(["active-token", "ghp_0123456789abcdefghijklmnopqrstuvwxyz", "bad login", null])(
    "hands over the token without a name when gh answers %s for its active login",
    (answer) => {
      const { layer } = harness({}, [], {}, answer);
      return Effect.gen(function* () {
        const credentials = yield* GitHubCredentials.GitHubCredentials;
        const credential = yield* credentials.get("github.com");
        expect(Redacted.value(credential.token)).toBe("active-token");
        expect(credential.account).toBeUndefined();
        expect(GitHubCredentials.credentialAccessHint(credential)).toContain(
          "the active gh account for github.com",
        );
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("remembers a gh that timed out, so the next readers do not each wait on it", () => {
    const { layer, calls } = harness({}, [], {}, "personal", "timeout");
    const tokenRuns = () => calls.filter((args) => args[0] === "auth").length;
    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      for (let i = 0; i < 3; i++) {
        const error = yield* Effect.flip(credentials.get("github.com"));
        expect(error._tag).toBe("GitHubCliTimeoutError");
      }
      expect(tokenRuns()).toBe(1);

      yield* TestClock.adjust("29 seconds");
      expect((yield* Effect.flip(credentials.get("github.com")))._tag).toBe(
        "GitHubCliTimeoutError",
      );
      expect(tokenRuns()).toBe(1);

      yield* TestClock.adjust("1 second");
      yield* Effect.flip(credentials.get("github.com"));
      expect(tokenRuns()).toBe(2);
    }).pipe(Effect.provide(layer));
  });

  it.effect("backs off timed-out gh lookups 30s -> 60s -> 120s -> 300s (capped) per host", () => {
    const { layer, calls } = harness({}, [], {}, "personal", "timeout");
    const tokenRuns = () => calls.filter((args) => args[0] === "auth").length;
    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;

      expect((yield* Effect.flip(credentials.get("github.com")))._tag).toBe(
        "GitHubCliTimeoutError",
      );
      expect(tokenRuns()).toBe(1);

      const expectedCooldownsSeconds = [30, 60, 120, 300, 300] as const;
      for (const [index, cooldownSeconds] of expectedCooldownsSeconds.entries()) {
        const expectedRuns = index + 1;
        yield* TestClock.adjust(`${cooldownSeconds - 1} seconds`);
        expect((yield* Effect.flip(credentials.get("github.com")))._tag).toBe(
          "GitHubCliTimeoutError",
        );
        expect(tokenRuns()).toBe(expectedRuns);

        yield* TestClock.adjust("1 second");
        expect((yield* Effect.flip(credentials.get("github.com")))._tag).toBe(
          "GitHubCliTimeoutError",
        );
        expect(tokenRuns()).toBe(expectedRuns + 1);
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("backs off keyring/auth-lock exit errors without breaking signed-out errors", () => {
    const calls: Array<ReadonlyArray<string>> = [];
    let mode: "keyring-locked" | "signed-out" = "keyring-locked";
    const layer = GitHubCredentials.layer.pipe(
      Layer.provideMerge(
        TestSourceControlHost.layer({
          process: {
            run: (input) =>
              Effect.sync(() => {
                calls.push(input.args);
                return {
                  exitCode: ChildProcessSpawner.ExitCode(1),
                  stdout: "",
                  stderr:
                    mode === "keyring-locked"
                      ? "failed to get auth token: keyring is locked\n"
                      : "no oauth token found for github.com\n",
                  stdoutTruncated: false,
                  stderrTruncated: false,
                };
              }),
          },
        }),
      ),
      Layer.provide(NodeCrypto.layer),
      Layer.provide(FileSystem.layerNoop({})),
      Layer.provide(
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) => Effect.die(`Unexpected request to ${request.url}`)),
        ),
      ),
    );
    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      const authCalls = () => calls.filter((args) => args[0] === "auth").length;
      expect((yield* Effect.flip(credentials.get("github.com")))._tag).toBe("GitHubCliFailedError");
      expect(authCalls()).toBe(1);

      yield* TestClock.adjust("29 seconds");
      expect((yield* Effect.flip(credentials.get("github.com")))._tag).toBe("GitHubCliFailedError");
      expect(authCalls()).toBe(1);

      mode = "signed-out";
      yield* TestClock.adjust("1 second");
      expect((yield* Effect.flip(credentials.get("github.com")))._tag).toBe(
        "GitHubNotSignedInError",
      );
      expect(authCalls()).toBe(2);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "deduplicates concurrent lookups per host and survives waiter interruption without wedging",
    () => {
      const calls: Array<ReadonlyArray<string>> = [];
      let releaseToken = Deferred.makeUnsafe<string>();
      let firstStarted = Deferred.makeUnsafe<void>();
      let interrupted = Deferred.makeUnsafe<void>();
      let authRuns = 0;

      const layer = GitHubCredentials.layer.pipe(
        Layer.provideMerge(
          TestSourceControlHost.layer({
            settings: applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
              sourceControlHosts: {
                github: {
                  hosts: hostSettings({
                    "github.com": {
                      account: "personal",
                      owners: { acme: "work" },
                    },
                  }),
                },
              },
            }),
            process: {
              run: (input) => {
                calls.push(input.args);
                if (input.args[0] === "config") {
                  return Effect.succeed({
                    exitCode: ChildProcessSpawner.ExitCode(0),
                    stdout: "personal\n",
                    stderr: "",
                    stdoutTruncated: false,
                    stderrTruncated: false,
                  });
                }
                authRuns += 1;
                const runNumber = authRuns;
                if (runNumber === 1) {
                  return Deferred.succeed(firstStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseToken)),
                    Effect.map((stdout) => ({
                      exitCode: ChildProcessSpawner.ExitCode(0),
                      stdout,
                      stderr: "",
                      stdoutTruncated: false,
                      stderrTruncated: false,
                    })),
                  );
                }
                if (runNumber === 2) {
                  return Deferred.succeed(firstStarted, undefined).pipe(
                    Effect.andThen(Effect.never),
                    Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
                  );
                }
                return Effect.succeed({
                  exitCode: ChildProcessSpawner.ExitCode(0),
                  stdout: "recovered-token\n",
                  stderr: "",
                  stdoutTruncated: false,
                  stderrTruncated: false,
                });
              },
            },
          }),
        ),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(FileSystem.layerNoop({})),
        Layer.provide(
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) => Effect.die(`Unexpected request to ${request.url}`)),
          ),
        ),
      );

      return Effect.gen(function* () {
        const credentials = yield* GitHubCredentials.GitHubCredentials;

        // First caller starts the single-flight lookup; siblings join the same host+key.
        const first = yield* Effect.forkChild(credentials.get("github.com"), {
          startImmediately: true,
        });
        yield* Deferred.await(firstStarted);
        const second = yield* Effect.forkChild(credentials.get("github.com"), {
          startImmediately: true,
        });
        const third = yield* Effect.forkChild(credentials.get("github.com"), {
          startImmediately: true,
        });
        expect(authRuns).toBe(1);

        // Interrupting the first caller must not cancel or wedge the remaining waiters.
        yield* Fiber.interrupt(first);
        yield* Deferred.succeed(releaseToken, "shared-token\n");
        const [secondResult, thirdResult] = yield* Effect.all([
          Fiber.join(second),
          Fiber.join(third),
        ]);
        expect(Redacted.value(secondResult.token)).toBe("shared-token");
        expect(Redacted.value(thirdResult.token)).toBe("shared-token");
        expect(authRuns).toBe(1);

        // Interrupting the sole waiter cancels the in-flight gh process and does not leak the slot.
        yield* credentials.invalidate("github.com");
        firstStarted = Deferred.makeUnsafe<void>();
        interrupted = Deferred.makeUnsafe<void>();
        releaseToken = Deferred.makeUnsafe<string>();
        const sole = yield* Effect.forkChild(credentials.get("github.com"));
        yield* Deferred.await(firstStarted);
        expect(authRuns).toBe(2);
        yield* Fiber.interrupt(sole);
        yield* Deferred.await(interrupted);

        const fresh = yield* credentials.get("github.com");
        expect(Redacted.value(fresh.token)).toBe("recovered-token");
        expect(authRuns).toBe(3);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "shares host timeout across concurrent callers with different repository rules without spawning twice",
    () => {
      const started = Deferred.makeUnsafe<void>();
      const release = Deferred.makeUnsafe<void>();
      let authRuns = 0;
      const layer = GitHubCredentials.layer.pipe(
        Layer.provideMerge(
          TestSourceControlHost.layer({
            settings: applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
              sourceControlHosts: {
                github: {
                  hosts: hostSettings({
                    "github.com": {
                      account: "personal",
                      owners: { acme: "work" },
                    },
                  }),
                },
              },
            }),
            process: {
              run: (input) => {
                authRuns += 1;
                return Deferred.succeed(started, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.andThen(
                    new VcsProcessTimeoutError({
                      operation: input.operation,
                      command: "gh",
                      cwd: "/",
                      timeoutMs: 10_000,
                    }),
                  ),
                );
              },
            },
          }),
        ),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(FileSystem.layerNoop({})),
        Layer.provide(
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) => Effect.die(`Unexpected request to ${request.url}`)),
          ),
        ),
      );

      return Effect.gen(function* () {
        const credentials = yield* GitHubCredentials.GitHubCredentials;
        const first = yield* Effect.forkChild(credentials.get("github.com", "acme/repo"));
        yield* Deferred.await(started);
        const second = yield* Effect.forkChild(credentials.get("github.com", "other/repo"));
        yield* Effect.yieldNow;
        expect(authRuns).toBe(1);

        yield* Deferred.succeed(release, undefined);
        const [firstError, secondError] = yield* Effect.all([
          Effect.flip(Fiber.join(first)),
          Effect.flip(Fiber.join(second)),
        ]);
        expect(firstError._tag).toBe("GitHubCliTimeoutError");
        expect(secondError._tag).toBe("GitHubCliTimeoutError");
        expect(authRuns).toBe(1);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "deduplicates simultaneous same-host lookups under the default scheduler into one gh spawn",
    () => {
      const started = Deferred.makeUnsafe<void>();
      const release = Deferred.makeUnsafe<void>();
      let authRuns = 0;
      const layer = GitHubCredentials.layer.pipe(
        Layer.provideMerge(
          TestSourceControlHost.layer({
            process: {
              run: (input) => {
                if (input.args[0] === "config") {
                  return Effect.succeed(TestSourceControlHost.processOutput("personal\n"));
                }
                authRuns += 1;
                return Deferred.succeed(started, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.as(TestSourceControlHost.processOutput("single-flight-token\n")),
                );
              },
            },
          }),
        ),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(FileSystem.layerNoop({})),
        Layer.provide(
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) => Effect.die(`Unexpected request to ${request.url}`)),
          ),
        ),
      );

      return Effect.gen(function* () {
        const credentials = yield* GitHubCredentials.GitHubCredentials;
        const concurrent = yield* Effect.forkChild(
          Effect.all(
            [
              credentials.get("github.com"),
              credentials.get("github.com"),
              credentials.get("github.com"),
              credentials.get("github.com"),
            ],
            { concurrency: "unbounded" },
          ),
        );
        yield* Deferred.await(started);
        yield* Effect.yieldNow;
        expect(authRuns).toBe(1);

        yield* Deferred.succeed(release, undefined);
        const results = yield* Fiber.join(concurrent);
        expect(results.map((credential) => Redacted.value(credential.token))).toEqual([
          "single-flight-token",
          "single-flight-token",
          "single-flight-token",
          "single-flight-token",
        ]);
        expect(authRuns).toBe(1);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "interrupts an invalidated in-flight gh subprocess once its waiter is cancelled",
    () => {
      const firstStarted = Deferred.makeUnsafe<void>();
      const firstInterrupted = Deferred.makeUnsafe<void>();
      let authRuns = 0;
      const layer = GitHubCredentials.layer.pipe(
        Layer.provideMerge(
          TestSourceControlHost.layer({
            process: {
              run: (input) => {
                if (input.args[0] === "config") {
                  return Effect.succeed(TestSourceControlHost.processOutput("personal\n"));
                }
                authRuns += 1;
                if (authRuns === 1) {
                  return Deferred.succeed(firstStarted, undefined).pipe(
                    Effect.andThen(Effect.never),
                    Effect.onInterrupt(() => Deferred.succeed(firstInterrupted, undefined)),
                  );
                }
                return Effect.succeed(TestSourceControlHost.processOutput("post-invalidate\n"));
              },
            },
          }),
        ),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(FileSystem.layerNoop({})),
        Layer.provide(
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) => Effect.die(`Unexpected request to ${request.url}`)),
          ),
        ),
      );

      return Effect.gen(function* () {
        const credentials = yield* GitHubCredentials.GitHubCredentials;
        const first = yield* Effect.forkChild(credentials.get("github.com"), {
          startImmediately: true,
        });
        yield* Deferred.await(firstStarted);
        expect(authRuns).toBe(1);

        // Invalidate while the first lookup is still running, then cancel its waiter.
        yield* credentials.invalidate("github.com");
        const replacement = yield* credentials.get("github.com");
        expect(Redacted.value(replacement.token)).toBe("post-invalidate");
        expect(authRuns).toBe(2);

        yield* Fiber.interrupt(first);
        yield* Deferred.await(firstInterrupted);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "clears cooldown on success, GH_TOKEN, invalidate, or explicit bypass, while preserving/escalating on interrupted or failed bypass",
    () => {
      let mode: "timeout" | "hang" | "ok" = "timeout";
      let hangStarted = Deferred.makeUnsafe<void>();
      let authRuns = 0;
      const layer = GitHubCredentials.layer.pipe(
        Layer.provideMerge(
          TestSourceControlHost.layer({
            process: {
              run: (input) => {
                if (input.args[0] === "config") {
                  return Effect.succeed(TestSourceControlHost.processOutput("personal\n"));
                }
                authRuns += 1;
                if (mode === "hang") {
                  return Deferred.succeed(hangStarted, undefined).pipe(
                    Effect.andThen(Effect.never),
                  );
                }
                return mode === "timeout"
                  ? Effect.fail(
                      new VcsProcessTimeoutError({
                        operation: input.operation,
                        command: "gh",
                        cwd: "/",
                        timeoutMs: 10_000,
                      }),
                    )
                  : Effect.succeed(TestSourceControlHost.processOutput("unlocked-token\n"));
              },
            },
          }),
        ),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(FileSystem.layerNoop({})),
        Layer.provide(
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) => Effect.die(`Unexpected request to ${request.url}`)),
          ),
        ),
      );

      return Effect.gen(function* () {
        const credentials = yield* GitHubCredentials.GitHubCredentials;

        // Escalate backoff past 30s into the 60s window.
        expect((yield* Effect.flip(credentials.get("github.com")))._tag).toBe(
          "GitHubCliTimeoutError",
        );
        yield* TestClock.adjust("30 seconds");
        expect((yield* Effect.flip(credentials.get("github.com")))._tag).toBe(
          "GitHubCliTimeoutError",
        );
        expect(authRuns).toBe(2);

        // Broad Interactive does NOT bypass cooldown (fails fast without spawning gh).
        expect(
          (yield* Effect.flip(
            credentials
              .get("github.com")
              .pipe(Effect.provideService(SourceControlRateLimit.Interactive, true)),
          ))._tag,
        ).toBe("GitHubCliTimeoutError");
        expect(authRuns).toBe(2);

        // Interrupting an explicit bypass must NOT erase the active 60s cooldown.
        mode = "hang";
        hangStarted = Deferred.makeUnsafe<void>();
        const cancelledBypass = yield* Effect.forkChild(
          credentials.get("github.com", null, { bypassCooldown: true }),
          { startImmediately: true },
        );
        yield* Deferred.await(hangStarted);
        expect(authRuns).toBe(3);
        yield* Fiber.interrupt(cancelledBypass);

        yield* TestClock.adjust("59 seconds");
        expect((yield* Effect.flip(credentials.get("github.com")))._tag).toBe(
          "GitHubCliTimeoutError",
        );
        expect(authRuns).toBe(3);

        // A failed explicit bypass must continue escalating (attempt 2 -> 3 = 120s, not reset to 30s).
        mode = "timeout";
        expect(
          (yield* Effect.flip(credentials.get("github.com", null, { bypassCooldown: true })))._tag,
        ).toBe("GitHubCliTimeoutError");
        expect(authRuns).toBe(4);
        yield* TestClock.adjust("119 seconds");
        expect((yield* Effect.flip(credentials.get("github.com")))._tag).toBe(
          "GitHubCliTimeoutError",
        );
        expect(authRuns).toBe(4);

        // A succeeding explicit bypass immediately clears cooldown and resets backoff to 30s.
        mode = "ok";
        const bypassed = yield* credentials.get("github.com", null, { bypassCooldown: true });
        expect(Redacted.value(bypassed.token)).toBe("unlocked-token");
        expect(authRuns).toBe(5);

        // Next timeout after cache invalidation starts back at 30s, not 300s.
        yield* credentials.invalidate("github.com");
        mode = "timeout";
        expect((yield* Effect.flip(credentials.get("github.com")))._tag).toBe(
          "GitHubCliTimeoutError",
        );
        expect(authRuns).toBe(6);
        yield* TestClock.adjust("29 seconds");
        expect((yield* Effect.flip(credentials.get("github.com")))._tag).toBe(
          "GitHubCliTimeoutError",
        );
        expect(authRuns).toBe(6);
        yield* TestClock.adjust("1 second");
        expect((yield* Effect.flip(credentials.get("github.com")))._tag).toBe(
          "GitHubCliTimeoutError",
        );
        expect(authRuns).toBe(7);

        // GH_TOKEN success immediately clears the 60s cooldown and resets backoff to 30s.
        vi.stubEnv("GH_TOKEN", "env-token");
        expect(Redacted.value((yield* credentials.get("github.com")).token)).toBe("env-token");
        vi.stubEnv("GH_TOKEN", "");
        expect((yield* Effect.flip(credentials.get("github.com")))._tag).toBe(
          "GitHubCliTimeoutError",
        );
        expect(authRuns).toBe(8);

        // Explicit invalidate clears an active cooldown without waiting.
        yield* credentials.invalidate("github.com");
        mode = "ok";
        expect(Redacted.value((yield* credentials.get("github.com")).token)).toBe("unlocked-token");
        expect(authRuns).toBe(9);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("evicts stale cached failures for a host when a new backoff error is recorded", () => {
    let authRuns = 0;
    const layer = GitHubCredentials.layer.pipe(
      Layer.provideMerge(
        TestSourceControlHost.layer({
          settings: applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
            sourceControlHosts: {
              github: {
                hosts: hostSettings({
                  "github.com": {
                    owners: { acme: "work" },
                  },
                }),
              },
            },
          }),
          process: {
            run: (input) => {
              if (input.args[0] === "config") {
                return Effect.succeed(TestSourceControlHost.processOutput("personal\n"));
              }
              authRuns += 1;
              if (authRuns <= 2) {
                return Effect.succeed({
                  exitCode: ChildProcessSpawner.ExitCode(1),
                  stdout: "",
                  stderr: "no oauth token\n",
                  stdoutTruncated: false,
                  stderrTruncated: false,
                });
              }
              return Effect.fail(
                new VcsProcessTimeoutError({
                  operation: input.operation,
                  command: "gh",
                  cwd: "/",
                  timeoutMs: 10_000,
                }),
              );
            },
          },
        }),
      ),
      Layer.provide(NodeCrypto.layer),
      Layer.provide(FileSystem.layerNoop({})),
      Layer.provide(
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) => Effect.die(`Unexpected request to ${request.url}`)),
        ),
      ),
    );

    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      // Cache a GitHubNotSignedInError for acme/repo (pinned "work" -> fallback active).
      expect((yield* Effect.flip(credentials.get("github.com", "acme/repo")))._tag).toBe(
        "GitHubNotSignedInError",
      );
      expect(authRuns).toBe(2);

      // Another lookup on github.com hits a timeout and records host backoff.
      expect((yield* Effect.flip(credentials.get("github.com")))._tag).toBe(
        "GitHubCliTimeoutError",
      );
      expect(authRuns).toBe(3);

      // acme/repo must immediately receive the new backoff error instead of stale NotSignedIn.
      expect((yield* Effect.flip(credentials.get("github.com", "acme/repo")))._tag).toBe(
        "GitHubCliTimeoutError",
      );
      expect(authRuns).toBe(3);
    }).pipe(Effect.provide(layer));
  });

  it.effect("bounds host backoff tracking across many distinct hosts", () => {
    let authRuns = 0;
    const layer = GitHubCredentials.layer.pipe(
      Layer.provideMerge(
        TestSourceControlHost.layer({
          process: {
            run: (input) => {
              if (input.args[0] === "config") {
                return Effect.succeed(TestSourceControlHost.processOutput("personal\n"));
              }
              authRuns += 1;
              return Effect.fail(
                new VcsProcessTimeoutError({
                  operation: input.operation,
                  command: "gh",
                  cwd: "/",
                  timeoutMs: 10_000,
                }),
              );
            },
          },
        }),
      ),
      Layer.provide(NodeCrypto.layer),
      Layer.provide(FileSystem.layerNoop({})),
      Layer.provide(
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) => Effect.die(`Unexpected request to ${request.url}`)),
        ),
      ),
    );

    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      for (let i = 0; i < 40; i++) {
        expect((yield* Effect.flip(credentials.get(`ghe-${i}.example.test`)))._tag).toBe(
          "GitHubCliTimeoutError",
        );
      }
      expect(authRuns).toBe(40);

      // The most recent host remains in cooldown, while the evicted oldest host retries immediately.
      expect((yield* Effect.flip(credentials.get("ghe-39.example.test")))._tag).toBe(
        "GitHubCliTimeoutError",
      );
      expect(authRuns).toBe(40);
      expect((yield* Effect.flip(credentials.get("ghe-0.example.test")))._tag).toBe(
        "GitHubCliTimeoutError",
      );
      expect(authRuns).toBe(41);
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps single-flight and backoff buckets independent across hosts", () => {
    const githubStarted = Deferred.makeUnsafe<void>();
    const releaseGithub = Deferred.makeUnsafe<void>();
    const runsByHost = new Map<string, number>();

    const layer = GitHubCredentials.layer.pipe(
      Layer.provideMerge(
        TestSourceControlHost.layer({
          process: {
            run: (input) => {
              if (input.args[0] === "config") {
                return Effect.succeed({
                  exitCode: ChildProcessSpawner.ExitCode(0),
                  stdout: "personal\n",
                  stderr: "",
                  stdoutTruncated: false,
                  stderrTruncated: false,
                });
              }
              const hostIndex = input.args.indexOf("--hostname");
              const host = hostIndex === -1 ? "unknown" : (input.args[hostIndex + 1] ?? "unknown");
              runsByHost.set(host, (runsByHost.get(host) ?? 0) + 1);
              if (host === "github.com") {
                return Deferred.succeed(githubStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseGithub)),
                  Effect.andThen(
                    new VcsProcessTimeoutError({
                      operation: input.operation,
                      command: "gh",
                      cwd: "/",
                      timeoutMs: 10_000,
                    }),
                  ),
                );
              }
              return Effect.succeed({
                exitCode: ChildProcessSpawner.ExitCode(0),
                stdout: `token-for-${host}\n`,
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              });
            },
          },
        }),
      ),
      Layer.provide(NodeCrypto.layer),
      Layer.provide(FileSystem.layerNoop({})),
      Layer.provide(
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) => Effect.die(`Unexpected request to ${request.url}`)),
        ),
      ),
    );

    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;

      // While github.com is in-flight, ghe.example.test resolves immediately without blocking.
      const hungGithub = yield* Effect.forkChild(credentials.get("github.com"));
      yield* Deferred.await(githubStarted);
      const enterprise = yield* credentials.get("ghe.example.test");
      expect(Redacted.value(enterprise.token)).toBe("token-for-ghe.example.test");

      // After github.com times out and enters cooldown, another host still resolves independently.
      yield* Deferred.succeed(releaseGithub, undefined);
      expect((yield* Effect.flip(Fiber.join(hungGithub)))._tag).toBe("GitHubCliTimeoutError");
      expect((yield* Effect.flip(credentials.get("github.com")))._tag).toBe(
        "GitHubCliTimeoutError",
      );
      expect(runsByHost.get("github.com")).toBe(1);

      const secondEnterprise = yield* credentials.get("ghe.second.test");
      expect(Redacted.value(secondEnterprise.token)).toBe("token-for-ghe.second.test");
      expect(runsByHost.get("ghe.second.test")).toBe(1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("resets host backoff when Settings discovery sees an authenticated gh host", () => {
    let tokenTimesOut = true;
    let authTokenRuns = 0;
    const hostLayer = TestSourceControlHost.layer({
      process: {
        run: (input) => {
          if (input.args[0] === "--version") {
            return Effect.succeed(TestSourceControlHost.processOutput("gh version 2.82.0\n"));
          }
          if (input.args[0] === "auth" && input.args[1] === "status") {
            return Effect.succeed(
              TestSourceControlHost.processOutput(
                JSON.stringify({
                  hosts: {
                    "github.com": [
                      {
                        state: "success",
                        active: true,
                        host: "github.com",
                        login: "octocat",
                        tokenSource: "keyring",
                      },
                    ],
                  },
                }),
              ),
            );
          }
          if (input.args[0] === "config") {
            return Effect.succeed(TestSourceControlHost.processOutput("octocat\n"));
          }
          authTokenRuns += 1;
          return tokenTimesOut
            ? Effect.fail(
                new VcsProcessTimeoutError({
                  operation: input.operation,
                  command: "gh",
                  cwd: "/",
                  timeoutMs: 10_000,
                }),
              )
            : Effect.succeed(TestSourceControlHost.processOutput("fresh-gh-token\n"));
        },
      },
    });
    const layer = GitHubRest.layerWithDependencies.pipe(
      Layer.provideMerge(hostLayer),
      Layer.provideMerge(FileSystem.layerNoop({})),
      Layer.provide(NodeCrypto.layer),
      Layer.provide(FeatureFlags.layerTest()),
      Layer.provide(SourceControlRateLimit.layer),
      Layer.provide(
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) => Effect.die(`Unexpected request to ${request.url}`)),
        ),
      ),
    );

    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      const discovery = yield* GitHubSourceControlProvider.makeDiscovery;
      expect((yield* Effect.flip(credentials.get("github.com")))._tag).toBe(
        "GitHubCliTimeoutError",
      );
      expect(authTokenRuns).toBe(1);

      // Rescanning in Settings after unlocking the keyring clears the host cooldown immediately.
      tokenTimesOut = false;
      const probed = yield* discovery.probe("/repo");
      expect(probed.auth.status).toBe("authenticated");
      const token = yield* credentials.get("github.com");
      expect(Redacted.value(token.token)).toBe("fresh-gh-token");
      expect(authTokenRuns).toBe(2);
    }).pipe(Effect.provide(layer));
  });

  it.effect("uses a token saved in Settings before GH_TOKEN and gh", () => {
    vi.stubEnv("GH_TOKEN", "env-token");
    const { layer, calls } = harness({}, [], { "github.com": "saved-token" });
    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      const settings = yield* TestSourceControlHost.TestSourceControlHostSettings;
      const credential = yield* credentials.get("github.com");
      expect(Redacted.value(credential.token)).toBe("saved-token");
      expect(credential.source).toBe("settings");

      // A reference left in place by getWithSecrets is one its secret provider could not read.
      yield* settings.update({
        secretProviders: {
          [SecretProviderId.make("vault")]: {
            kind: SecretProviderKind.make("one_password"),
            label: "Work vault",
            config: {},
          },
        },
        sourceControlHosts: {
          github: {
            tokens: {
              "github.com": { provider: SecretProviderId.make("vault"), reference: "gh#token" },
            },
          },
        },
      });
      const error = yield* Effect.flip(credentials.get("github.com"));
      expect(error._tag).toBe("SettingsSecretUnresolvedError");
      expect(error.message).toContain('"Work vault"');
      expect(calls).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect.each(ENTERPRISE_TOKEN_VARIABLES)(
    "keeps %s away from a host other than GH_HOST",
    (name) => {
      vi.stubEnv("GH_HOST", "ghe.corp.example");
      vi.stubEnv(name, "enterprise-secret");
      const { layer } = harness();
      return Effect.gen(function* () {
        const credentials = yield* GitHubCredentials.GitHubCredentials;
        const other = yield* credentials.get("git.other.example");
        expect(Redacted.value(other.token)).toBe("active-token");
        const own = yield* credentials.get("ghe.corp.example");
        expect(Redacted.value(own.token)).toBe("enterprise-secret");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("never hands a token to a host that is not a plain hostname", () => {
    vi.stubEnv("GH_TOKEN", "env-token");
    const { layer, calls } = harness();
    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      for (const host of ["evil.com#.ghe.com", "evil.com/.ghe.com", "user@x.ghe.com"]) {
        expect(GitHubCredentials.environmentToken(host, { GH_TOKEN: "env-token" })).toBeNull();
        expect((yield* Effect.flip(credentials.get(host)))._tag).toBe("GitHubNotSignedInError");
      }
      expect(calls).toEqual([]);
    }).pipe(Effect.provide(layer));
  });
});
