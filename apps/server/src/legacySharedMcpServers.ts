// oxlint-disable-next-line effecttsgo/node-builtin-import -- Legacy secret names are sha256 digests computed while reading the file.
import * as NodeCrypto from "node:crypto";

import { suggestMcpServerName } from "@t3tools/contracts";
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
  /** Where each moved server landed: the environment, or each project it was scoped to. */
  readonly placements: ReadonlyArray<{ readonly name: string; readonly projectId?: string }>;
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

/**
 * Upstream entries hold `transport` as an object, or are snippets (`{ command }`, `{ url }`).
 * Only fields upstream never had mark a legacy entry.
 */
function isLegacySharedMcpServer(entry: unknown): entry is Record<string, unknown> {
  if (!Predicate.isObject(entry)) return false;
  if ("transport" in entry) return typeof entry.transport === "string";
  return ["bearerToken", "projectIds", "excludeSubagents"].some((key) => key in entry);
}

const strings = (value: unknown): ReadonlyArray<string> =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

type Owner = { readonly kind: "environment" } | { readonly kind: "project"; readonly id: string };

/** A variable whose value moves to the secret store: redacted here, written under `to`. */
const storedVariable = (name: string) => ({
  name,
  value: "",
  sensitive: true,
  valueRedacted: true,
});

/** The upstream transport for a legacy entry, and the secrets its owner needs. */
function convert(
  id: string,
  entry: Record<string, unknown>,
):
  | {
      readonly transport: Record<string, unknown>;
      readonly secrets: (owner: Owner, name: string) => ReadonlyArray<LegacyMcpSecretCopy>;
    }
  | { readonly reason: string } {
  const audience = {
    projectIds: strings(entry.projectIds),
    ...(entry.excludeSubagents === true ? { excludeSubagents: true } : {}),
  };
  const secretName = (
    owner: Owner,
    server: string,
    variableKind: "env" | "header",
    variable: string,
  ) => mcpServerSecretName({ owner, server, variableKind, variable });
  if (entry.transport === "stdio") {
    if (typeof entry.command !== "string" || entry.command.trim() === "") {
      return { reason: "it has no command" };
    }
    const command = entry.command.trim();
    const args = strings(entry.args);
    const env = Object.entries(Predicate.isObject(entry.env) ? entry.env : {}).flatMap(
      ([variable, value]) => (typeof value === "string" ? [[variable, value] as const] : []),
    );
    return {
      transport: {
        type: "stdio",
        command,
        args,
        env: env.map(([variable, value]) =>
          value === "" ? { name: variable, value: "" } : storedVariable(variable),
        ),
      },
      secrets: (owner, name) =>
        env.flatMap(([variable, value]) => {
          if (value === "") return [];
          const to = secretName(owner, name, "env", variable);
          return [
            value === SECRET_REDACTED
              ? {
                  server: name,
                  to,
                  bearer: false,
                  from: legacyMcpServerEnvSecretName(id, command, args, variable, audience),
                }
              : { server: name, to, bearer: false, value },
          ];
        }),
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
  return {
    transport: {
      type: "http",
      url,
      headers: token === "" ? [] : [storedVariable("Authorization")],
    },
    secrets: (owner, name) => {
      if (token === "") return [];
      const to = secretName(owner, name, "header", "Authorization");
      return [
        token === SECRET_REDACTED
          ? { server: name, to, bearer: true, from: legacyMcpServerTokenSecretName(id, url) }
          : { server: name, to, bearer: true, value: token },
      ];
    },
  };
}

const serverNames = (servers: unknown): ReadonlyArray<string> =>
  Predicate.isObject(servers) ? Object.keys(servers) : [];

/**
 * The settings file with retired shared servers and `agentMcpServers` moved into upstream's
 * `mcpServers`. A file with neither comes back unchanged, so running it again is a no-op. A
 * server scoped to projects becomes each project's own server, so it never reaches another one.
 * A name already taken gets a free one, so no server is lost.
 */
export function migrateLegacyMcpServers(file: unknown): LegacyMcpServersMigration {
  const unchanged = {
    file,
    secretCopies: [],
    migratedServers: [],
    skippedServers: [],
    placements: [],
    changed: false,
  };
  if (!Predicate.isObject(file)) return unchanged;
  const saved = Predicate.isObject(file.mcpServers) ? file.mcpServers : {};
  const agentServers = Predicate.isObject(file.agentMcpServers) ? file.agentMcpServers : undefined;
  const legacy = Object.entries(saved).flatMap(([id, entry]) =>
    isLegacySharedMcpServer(entry) ? [[id, entry] as const] : [],
  );
  if (legacy.length === 0 && agentServers === undefined) return unchanged;

  const projectSettingsOverrides: Record<string, unknown> = Predicate.isObject(
    file.projectSettingsOverrides,
  )
    ? { ...file.projectSettingsOverrides }
    : {};
  // Upstream's servers keep their names, with their secrets and project switches;
  // `agentMcpServers` held them, so another entry only moves aside for one of those.
  // Every name that stays is placed as written before any clash takes a free one.
  const mcpServers: Record<string, unknown> = { ...agentServers };
  const upstream = Object.entries(saved).filter(([, entry]) => !isLegacySharedMcpServer(entry));
  const clashing = upstream.filter(([id]) => Object.hasOwn(mcpServers, id));
  for (const [id, entry] of upstream) {
    if (!Object.hasOwn(mcpServers, id)) mcpServers[id] = entry;
  }
  for (const [id, entry] of clashing) {
    mcpServers[suggestMcpServerName(id, new Set(Object.keys(mcpServers)))] = entry;
  }
  // A moved server takes a name no project uses either: a project's own server replaces an
  // environment one of its name, and its switch would turn the moved one on or off.
  const projectNames = Object.values(projectSettingsOverrides).flatMap((overrides) =>
    Predicate.isObject(overrides) ? serverNames(overrides.mcpServers) : [],
  );
  const claimed = new Set<string>();
  const claim = (id: string) => {
    const name = suggestMcpServerName(
      id,
      new Set([...Object.keys(mcpServers), ...projectNames, ...claimed]),
    );
    claimed.add(name);
    return name;
  };

  const secretCopies: Array<LegacyMcpSecretCopy> = [];
  const migratedServers: Array<string> = [];
  const skippedServers: Array<{ readonly id: string; readonly reason: string }> = [];
  const placements: Array<{ readonly name: string; readonly projectId?: string }> = [];
  for (const [id, entry] of legacy) {
    const converted = convert(id, entry);
    if ("reason" in converted) {
      skippedServers.push({ id, reason: converted.reason });
      continue;
    }
    const name = claim(id);
    const enabled = entry.enabled !== false;
    const projectIds = [...new Set(strings(entry.projectIds))];
    if (projectIds.length === 0) {
      mcpServers[name] = { enabled, transport: converted.transport };
      secretCopies.push(...converted.secrets({ kind: "environment" }, name));
      placements.push({ name });
    } else {
      for (const projectId of projectIds) {
        const overrides = Predicate.isObject(projectSettingsOverrides[projectId])
          ? projectSettingsOverrides[projectId]
          : {};
        const servers = Predicate.isObject(overrides.mcpServers) ? overrides.mcpServers : {};
        projectSettingsOverrides[projectId] = {
          ...overrides,
          mcpServers: { ...servers, [name]: { enabled, transport: converted.transport } },
        };
        secretCopies.push(...converted.secrets({ kind: "project", id: projectId }, name));
        placements.push({ name, projectId });
      }
    }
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
    placements,
    changed: true,
  };
}

/** The value written under the new name: an HTTP token gains `Bearer ` unless it already has it. */
export const migratedSecretValue = (copy: LegacyMcpSecretCopy, value: string) =>
  copy.bearer && !/^bearer\s/i.test(value) ? `Bearer ${value}` : value;
