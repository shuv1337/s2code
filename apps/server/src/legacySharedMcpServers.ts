// @effect-diagnostics-next-line nodeBuiltinImport:off -- Legacy secret names are sha256 digests computed while reading the file.
import * as NodeCrypto from "node:crypto";

import * as Predicate from "effect/Predicate";

import { mcpServerSecretName } from "./mcpServerSecrets.ts";
import { SECRET_REDACTED } from "./settingsSecrets.ts";

/**
 * S2Code once kept its own "shared" MCP servers under `mcpServers`, as `{ url, bearerToken }` or
 * `{ transport: "stdio", command, args, env }` scoped by `projectIds`, and kept upstream's servers
 * under `agentMcpServers`. Upstream owns `mcpServers` now, so the file is rewritten once into that
 * shape. Secrets are copied to the new names, never moved, so a rolled-back build still finds them.
 */

/** A secret to write under the new name: copied from the old one, or a value the file held inline. */
export type LegacyMcpSecretCopy = {
  readonly server: string;
  readonly to: string;
  /** An HTTP token, sent as `Authorization`; it gains the `Bearer ` the old proxy added. */
  readonly bearer: boolean;
} & ({ readonly from: string } | { readonly value: string });

export interface LegacyMcpServersMigration {
  readonly file: unknown;
  readonly secretCopies: ReadonlyArray<LegacyMcpSecretCopy>;
  /** Legacy entries moved into `mcpServers`; zero leaves the MCP gateway switch alone. */
  readonly migratedServers: ReadonlyArray<string>;
  /** Legacy entries that could not be moved, by id, with why. */
  readonly skippedServers: ReadonlyArray<{ readonly id: string; readonly reason: string }>;
  readonly changed: boolean;
}

const encode = (value: string) => Buffer.from(value, "utf8").toString("base64url");
const digest = (value: string) =>
  NodeCrypto.createHash("sha256").update(value).digest("base64url").slice(0, 16);

/** The name the retired shared servers stored an HTTP token under, keyed by URL. */
export const legacyMcpServerTokenSecretName = (id: string, url: string) =>
  `mcp-server-${encode(id)}-${encode("bearerToken")}-${digest(url)}`;

/** The name the retired shared servers stored a stdio env value under, keyed by command line and audience. */
export const legacyMcpServerEnvSecretName = (
  id: string,
  command: string,
  args: ReadonlyArray<string>,
  variable: string,
  audience: { readonly projectIds?: ReadonlyArray<string>; readonly excludeSubagents?: boolean },
) => {
  const projectIds = [...new Set(audience.projectIds ?? [])].toSorted();
  const excludeSubagents = Boolean(audience.excludeSubagents);
  return `mcp-server-stdio-${encode(id)}-env-${encode(variable)}-${digest(
    JSON.stringify([command, args, projectIds, excludeSubagents]),
  )}`;
};

/** Upstream entries hold `transport` as an object, or are snippets with no shared-only field. */
function isLegacySharedMcpServer(entry: unknown): entry is Record<string, unknown> {
  if (!Predicate.isObject(entry)) return false;
  if ("transport" in entry) return typeof entry.transport === "string";
  return ["bearerToken", "projectIds", "excludeSubagents", "label"].some((key) => key in entry);
}

const strings = (value: unknown): ReadonlyArray<string> =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

const environmentSecret = (server: string, variableKind: "env" | "header", variable: string) =>
  mcpServerSecretName({ owner: { kind: "environment" }, server, variableKind, variable });

/** A variable whose value moves to the secret store: redacted here, written under `to`. */
const storedVariable = (name: string) => ({
  name,
  value: "",
  sensitive: true,
  valueRedacted: true,
});

function convert(
  id: string,
  name: string,
  entry: Record<string, unknown>,
):
  | {
      readonly server: Record<string, unknown>;
      readonly secretCopies: ReadonlyArray<LegacyMcpSecretCopy>;
    }
  | { readonly reason: string } {
  const enabled = entry.enabled !== false;
  const projectIds = strings(entry.projectIds);
  const audience = {
    projectIds,
    ...(entry.excludeSubagents === true ? { excludeSubagents: true } : {}),
  };
  if (entry.transport === "stdio") {
    if (typeof entry.command !== "string" || entry.command.trim() === "") {
      return { reason: "it has no command" };
    }
    const command = entry.command.trim();
    const args = strings(entry.args);
    const secretCopies: Array<LegacyMcpSecretCopy> = [];
    const env = Object.entries(Predicate.isObject(entry.env) ? entry.env : {}).flatMap(
      ([variable, value]) => {
        if (typeof value !== "string") return [];
        if (value === "") return [{ name: variable, value: "" }];
        const to = environmentSecret(name, "env", variable);
        secretCopies.push(
          value === SECRET_REDACTED
            ? {
                server: name,
                to,
                bearer: false,
                from: legacyMcpServerEnvSecretName(id, command, args, variable, audience),
              }
            : { server: name, to, bearer: false, value },
        );
        return [storedVariable(variable)];
      },
    );
    return {
      server: { enabled, transport: { type: "stdio", command, args, env } },
      secretCopies,
    };
  }
  if (entry.transport !== undefined && entry.transport !== "http") {
    return { reason: `its transport "${String(entry.transport)}" is unknown` };
  }
  if (typeof entry.url !== "string" || !/^https?:\/\/./i.test(entry.url.trim())) {
    return { reason: "it has no http(s) URL" };
  }
  const url = entry.url.trim();
  const token = typeof entry.bearerToken === "string" ? entry.bearerToken.trim() : "";
  const to = environmentSecret(name, "header", "Authorization");
  const secretCopies: ReadonlyArray<LegacyMcpSecretCopy> =
    token === ""
      ? []
      : token === SECRET_REDACTED
        ? [{ server: name, to, bearer: true, from: legacyMcpServerTokenSecretName(id, url) }]
        : [{ server: name, to, bearer: true, value: token }];
  return {
    server: {
      enabled,
      transport: {
        type: "http",
        url,
        headers: secretCopies.length === 0 ? [] : [storedVariable("Authorization")],
      },
    },
    secretCopies,
  };
}

/**
 * The settings file with retired shared servers and `agentMcpServers` moved into upstream's
 * `mcpServers`. A file with neither comes back unchanged, so running it again is a no-op. A
 * server scoped to projects stays off for the environment and is switched on in each project.
 */
export function migrateLegacyMcpServers(file: unknown): LegacyMcpServersMigration {
  const unchanged = {
    file,
    secretCopies: [],
    migratedServers: [],
    skippedServers: [],
    changed: false,
  };
  if (!Predicate.isObject(file)) return unchanged;
  const saved = Predicate.isObject(file.mcpServers) ? file.mcpServers : {};
  const agentServers = Predicate.isObject(file.agentMcpServers) ? file.agentMcpServers : undefined;
  const legacy = Object.entries(saved).flatMap(([id, entry]) =>
    isLegacySharedMcpServer(entry) ? [[id, entry] as const] : [],
  );
  if (legacy.length === 0 && agentServers === undefined) return unchanged;

  // `agentMcpServers` held upstream's servers, so they keep their names.
  const mcpServers: Record<string, unknown> = {
    ...Object.fromEntries(
      Object.entries(saved).filter(([, entry]) => !isLegacySharedMcpServer(entry)),
    ),
    ...agentServers,
  };
  const projectSettingsOverrides: Record<string, unknown> = Predicate.isObject(
    file.projectSettingsOverrides,
  )
    ? { ...file.projectSettingsOverrides }
    : {};
  const secretCopies: Array<LegacyMcpSecretCopy> = [];
  const migratedServers: Array<string> = [];
  const skippedServers: Array<{ readonly id: string; readonly reason: string }> = [];
  for (const [id, entry] of legacy) {
    // Agents saw it as `shared-<id>`, so that name is the fallback when `<id>` is taken.
    const name = [id, `shared-${id}`].find((candidate) => !Object.hasOwn(mcpServers, candidate));
    if (name === undefined) {
      skippedServers.push({ id, reason: `"${id}" and "shared-${id}" are already taken` });
      continue;
    }
    const converted = convert(id, name, entry);
    if ("reason" in converted) {
      skippedServers.push({ id, reason: converted.reason });
      continue;
    }
    const projectIds = strings(entry.projectIds);
    const scoped = projectIds.length > 0;
    mcpServers[name] = scoped ? { ...converted.server, enabled: false } : converted.server;
    if (scoped && entry.enabled !== false) {
      for (const projectId of projectIds) {
        const overrides = Predicate.isObject(projectSettingsOverrides[projectId])
          ? projectSettingsOverrides[projectId]
          : {};
        const servers = Predicate.isObject(overrides.mcpServers) ? overrides.mcpServers : {};
        if (Object.hasOwn(servers, name)) continue;
        projectSettingsOverrides[projectId] = {
          ...overrides,
          mcpServers: { ...servers, [name]: { enabled: true } },
        };
      }
    }
    secretCopies.push(...converted.secretCopies);
    migratedServers.push(name);
  }
  const { agentMcpServers: _agentMcpServers, ...rest } = file;
  return {
    file: {
      ...rest,
      mcpServers,
      ...(Object.keys(projectSettingsOverrides).length === 0 &&
      !Predicate.isObject(file.projectSettingsOverrides)
        ? {}
        : { projectSettingsOverrides }),
      ...(migratedServers.length === 0 ? {} : { mcpGatewayEnabled: true }),
    },
    secretCopies,
    migratedServers,
    skippedServers,
    changed: true,
  };
}

/** The value written under the new name: an HTTP token gains `Bearer ` unless it already has it. */
export const migratedSecretValue = (copy: LegacyMcpSecretCopy, value: string) =>
  copy.bearer && !/^bearer\s/i.test(value) ? `Bearer ${value}` : value;
