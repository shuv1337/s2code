import {
  type ProviderInstanceConfig,
  type ProviderInstanceConfigMap,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import { ClaudeSettings, CodexSettings } from "@t3tools/contracts/settings";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { piHome, resolvePiSessionsDir } from "@t3tools/provider-pi/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { resolveAntigravityInstanceDirectories } from "../provider/antigravityAuthSupport.ts";
import { resolveManagedCodexHomeLayout } from "../provider/CodexManagedHome.ts";
import { resolveClaudeHomePath } from "../provider/Drivers/ClaudeHome.ts";
import { resolveCodexHomeLayout } from "../provider/Drivers/CodexHomeLayout.ts";

const AGENT_HOMES_SCHEMA = "s2code-agent-homes.v1";
const AGENT_HOMES_FILE = "agent-homes.json";
const OWNER_ONLY_FILE = 0o600;

export class AgentHomesManifestWriteError extends Schema.TaggedError<AgentHomesManifestWriteError>()(
  "AgentHomesManifestWriteError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not write the agent homes manifest.";
  }
}

/** One provider instance and the folders its own transcripts live in. */
export interface AgentHomesInstance {
  readonly instanceId: string;
  readonly driver: string;
  readonly roots: ReadonlyArray<string>;
}

const manifestLine = (instances: ReadonlyArray<AgentHomesInstance>): string =>
  `${JSON.stringify({ schema: AGENT_HOMES_SCHEMA, instances })}\n`;

const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);
const decodeCodexSettings = Schema.decodeUnknownOption(CodexSettings);

/**
 * Where a session indexer finds one instance's provider transcripts, resolved the way the
 * instance's driver resolves its home. Drivers whose transcripts sit in a fixed place the indexer
 * already knows (Cursor, OpenCode, Grok) have no roots.
 */
export const resolveAgentHomeRoots = Effect.fn("AgentHomesManifest.resolveRoots")(
  function* (input: {
    readonly stateDir: string;
    readonly instanceId: ProviderInstanceId;
    readonly instance: ProviderInstanceConfig;
  }) {
    const path = yield* Path.Path;
    const { driver } = input.instance;
    const environment = yield* mergeProviderInstanceEnvironment(
      input.instance.environment,
      yield* HostProcess.Environment,
    );

    if (driver === "claudeAgent") {
      const config = decodeClaudeSettings(input.instance.config ?? {});
      if (Option.isNone(config)) return [];
      return [path.join(yield* resolveClaudeHomePath(config.value, environment), "projects")];
    }
    if (driver === "codex") {
      const config = decodeCodexSettings(input.instance.config ?? {});
      if (Option.isNone(config)) return [];
      const inherited = environment.CODEX_HOME?.trim();
      const layout =
        config.value.setupMode === "managed"
          ? yield* resolveManagedCodexHomeLayout(input.stateDir, input.instanceId, config.value)
          : yield* resolveCodexHomeLayout(
              !config.value.homePath.trim() && inherited
                ? { ...config.value, homePath: inherited }
                : config.value,
            );
      // The indexer expands each home into its session folders itself.
      return layout.effectiveHomePath === undefined ||
        layout.effectiveHomePath === layout.sharedHomePath
        ? [layout.sharedHomePath]
        : [layout.sharedHomePath, layout.effectiveHomePath];
    }
    if (driver === "antigravity") {
      const directories = yield* resolveAntigravityInstanceDirectories(
        input.stateDir,
        input.instanceId,
      );
      return [path.join(path.resolve(directories.profile), "antigravity-acp")];
    }
    if (driver === "pi") {
      const home = piHome(
        environment,
        yield* HostProcess.HomeDirectory,
        yield* HostProcess.Platform,
      );
      return [yield* resolvePiSessionsDir(environment, home)];
    }
    return [];
  },
);

/**
 * The manifest's exact bytes: instances by ID, each with sorted, distinct, absolute roots. It
 * holds nothing from settings, the environment or auth beyond those folders.
 */
export const encodeAgentHomesManifest = Effect.fn("AgentHomesManifest.encode")(function* (
  instances: ReadonlyArray<AgentHomesInstance>,
) {
  const path = yield* Path.Path;
  return manifestLine(
    instances
      .toSorted((left, right) =>
        left.instanceId < right.instanceId ? -1 : left.instanceId > right.instanceId ? 1 : 0,
      )
      .map(({ instanceId, driver, roots }) => ({
        instanceId,
        driver,
        roots: [...new Set(roots.filter((root) => path.isAbsolute(root)))].toSorted(),
      })),
  );
});

/**
 * Replaces the manifest only when its bytes differ, so an indexer watching the file sees a change
 * only when the roots changed. Returns whether it wrote.
 */
export const writeAgentHomesManifest = Effect.fn("AgentHomesManifest.write")(function* (input: {
  readonly filePath: string;
  readonly contents: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const posix = (yield* HostProcess.Platform) !== "win32";
  const next = new TextEncoder().encode(input.contents);
  const current = yield* fs.readFile(input.filePath).pipe(Effect.option);
  if (
    Option.isSome(current) &&
    current.value.length === next.length &&
    current.value.every((byte, index) => byte === next[index])
  ) {
    return false;
  }
  // Owner-only from creation, then renamed into place, as thread exports are.
  const directory = path.dirname(input.filePath);
  yield* Effect.scoped(
    Effect.gen(function* () {
      yield* fs.makeDirectory(directory, { recursive: true });
      const tempDirectory = yield* Effect.acquireRelease(
        fs.makeTempDirectory({ directory, prefix: ".agent-homes-" }),
        (temp) =>
          fs
            .remove(temp, { recursive: true })
            .pipe(
              Effect.catch((error) =>
                Effect.logWarning(
                  "Could not remove the agent homes manifest's temporary folder.",
                ).pipe(Effect.annotateLogs({ reason: error.reason._tag })),
              ),
            ),
      );
      const tempPath = path.join(tempDirectory, path.basename(input.filePath));
      yield* Effect.scoped(
        Effect.gen(function* () {
          const file = yield* fs.open(tempPath, { flag: "wx", mode: OWNER_ONLY_FILE });
          if (posix) yield* fs.chmod(tempPath, OWNER_ONLY_FILE);
          yield* file.writeAll(next);
          yield* file.sync;
        }),
      );
      yield* fs.rename(tempPath, input.filePath);
    }),
  ).pipe(Effect.mapError((cause) => new AgentHomesManifestWriteError({ cause })));
  // Persists the rename; the manifest is already in place, so a failure here is not a failed write.
  if (posix) {
    yield* fs.open(directory, { flag: "r" }).pipe(
      Effect.flatMap((handle) => handle.sync),
      Effect.scoped,
      Effect.catch((error) =>
        Effect.logWarning("Could not sync the agent homes manifest's folder.").pipe(
          Effect.annotateLogs({ reason: error.reason._tag }),
        ),
      ),
    );
  }
  return true;
});

/**
 * Publishes `<stateDir>/agent-homes.json` for every provider instance the server runs. Only
 * resolved folders reach the file; an instance whose home cannot be resolved has no roots.
 */
export const syncAgentHomesManifest = Effect.fn("AgentHomesManifest.sync")(function* (input: {
  readonly stateDir: string;
  readonly instances: ProviderInstanceConfigMap;
}) {
  const path = yield* Path.Path;
  const instances = yield* Effect.forEach(
    Object.entries(input.instances),
    ([instanceId, instance]) =>
      resolveAgentHomeRoots({
        stateDir: input.stateDir,
        instanceId: ProviderInstanceId.make(instanceId),
        instance,
      }).pipe(
        Effect.catchCause(() =>
          Effect.logWarning("Could not resolve a provider instance's transcript folders.").pipe(
            Effect.annotateLogs({ driver: instance.driver }),
            Effect.as<ReadonlyArray<string>>([]),
          ),
        ),
        Effect.map((roots) => ({ instanceId, driver: instance.driver, roots })),
      ),
  );
  return yield* writeAgentHomesManifest({
    filePath: path.join(input.stateDir, AGENT_HOMES_FILE),
    contents: yield* encodeAgentHomesManifest(instances),
  });
});
