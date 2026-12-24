import {
  suggestMcpServerName,
  type AgentMcpServer,
  type McpServerConfig,
} from "@t3tools/contracts/agentTools";
import { describe, expect, it } from "vite-plus/test";

import { isAgentMcpServerInT3 } from "./toolsSettings.ts";

const transport = { type: "http", url: "https://tracker.example/mcp", headers: [] } as const;
const agentServer = (
  name: string,
  serverTransport: AgentMcpServer["transport"] = transport,
): AgentMcpServer => ({
  name,
  transport: serverTransport,
  valuesToEnter: [],
  withheld: [],
  dropped: [],
  sources: [],
});
const saved: McpServerConfig = { enabled: true, transport };

describe("isAgentMcpServerInT3", () => {
  it("recognizes the numbered name an import picks for a long or reserved name", () => {
    for (const [name, taken] of [
      ["a".repeat(60), new Set(["a".repeat(48)])],
      ["t3-code", new Set(["t3-code-2"])],
    ] as const) {
      const server = agentServer(name);
      const imported = suggestMcpServerName(name, taken);
      expect(isAgentMcpServerInT3(server, { [imported]: saved })).toBe(true);
      expect(
        isAgentMcpServerInT3(server, {
          [imported]: { ...saved, transport: { ...transport, url: "https://other.example/mcp" } },
        }),
      ).toBe(false);
    }
  });

  it("pairs each variable once, ignoring case only in HTTP header names", () => {
    type Variable = { name: string; value: string; sensitive: boolean };
    const http = (headers: ReadonlyArray<Variable>) => ({
      type: "http" as const,
      url: transport.url,
      headers,
    });
    const stdio = (env: ReadonlyArray<Variable>) => ({
      type: "stdio" as const,
      command: "node",
      args: [],
      env,
    });
    const v = (name: string, value: string, sensitive = false) => ({ name, value, sensitive });
    const cases = [
      [
        http([v("Authorization", "", true), v("X-Key", "${KEY}")]),
        http([v("authorization", "", true), v("x-key", "${KEY}")]),
        true,
      ],
      [http([v("X-Key", "${KEY}")]), http([v("x-key", "${OTHER}")]), false],
      [http([v("X", "one"), v("x", "one")]), http([v("x", "one"), v("X", "two")]), false],
      [http([v("X", "", true), v("x", "two")]), http([v("X", "one"), v("x", "two")]), true],
      [stdio([v("API_KEY", "${API_KEY}")]), stdio([v("api_key", "${API_KEY}")]), false],
    ] as const;
    for (const [found, own, expected] of cases) {
      expect(
        isAgentMcpServerInT3(agentServer("s", found), { s: { enabled: true, transport: own } }),
      ).toBe(expected);
    }
  });

  it("offers a server again when its sign-in client is another one", () => {
    const registered = (clientId: string) => ({ ...transport, oauth: { clientId } });
    const configs = { tracker: { enabled: true, transport: registered("team-client") } };
    const found = (clientId: string) => agentServer("tracker", registered(clientId));
    expect(isAgentMcpServerInT3(found("team-client"), configs)).toBe(true);
    expect(isAgentMcpServerInT3(found("own-client"), configs)).toBe(false);
  });

  it("matches a saved server without comparing credentials withheld from its address", () => {
    const command: AgentMcpServer = {
      ...agentServer("notes"),
      transport: {
        type: "stdio",
        command: "notes-mcp",
        args: ["--token", "redacted", "--stdio"],
        env: [],
      },
      valuesToEnter: ["argument 2"],
      withheld: [{ kind: "argument", index: 1 }],
    };
    expect(
      isAgentMcpServerInT3(command, {
        notes: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "notes-mcp",
            args: ["--token", "obviously-fake-saved-credential", "--stdio"],
            env: [],
          },
        },
      }),
    ).toBe(true);

    const remote: AgentMcpServer = {
      ...agentServer("tracker"),
      transport: {
        type: "http",
        url: "https://redacted@tracker.example/mcp?key=redacted",
        headers: [],
      },
      valuesToEnter: ["URL"],
      withheld: [{ kind: "url" }],
    };
    expect(
      isAgentMcpServerInT3(remote, {
        tracker: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://user:obviously-fake-saved-credential@tracker.example/mcp?key=changed",
            headers: [],
          },
        },
      }),
    ).toBe(true);
    expect(
      isAgentMcpServerInT3(remote, {
        tracker: {
          enabled: true,
          transport: { type: "http", url: "https://other.example/mcp?key=changed", headers: [] },
        },
      }),
    ).toBe(false);
    expect(
      isAgentMcpServerInT3(remote, {
        tracker: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://user:changed@tracker.example/mcp?key=${TRACKER_KEY}",
            headers: [],
          },
        },
      }),
    ).toBe(true);
    expect(
      isAgentMcpServerInT3(
        {
          ...remote,
          transport: { type: "http", url: "https://redacted.invalid/", headers: [] },
        },
        {
          tracker: {
            enabled: true,
            transport: { type: "http", url: "https://tracker.example/mcp", headers: [] },
          },
        },
      ),
    ).toBe(true);
    expect(
      isAgentMcpServerInT3(
        {
          ...remote,
          transport: {
            type: "http",
            url: "https://redacted@tracker.example/mcp?team=${TRACKER_TEAM}",
            headers: [],
          },
        },
        {
          tracker: {
            enabled: true,
            transport: {
              type: "http",
              url: "https://user:changed@tracker.example/mcp?team=production",
              headers: [],
            },
          },
        },
      ),
    ).toBe(true);
  });
});
