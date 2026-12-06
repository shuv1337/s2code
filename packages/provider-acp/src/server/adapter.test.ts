import { describe, expect, it } from "vite-plus/test";

import { EnvironmentId, McpServerName, ProviderInstanceId, ThreadId } from "@t3tools/contracts";

import { acpMcpContext, acpUnnamedTextEndsInsideCode } from "./adapter.ts";

describe("acpMcpContext", () => {
  it("reaches gateway-routed servers over the stdio bridge when the agent takes no HTTP", () => {
    const endpoint = "http://127.0.0.1:3773/mcp";
    const context = acpMcpContext(
      {
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make("thread"),
        providerSessionId: "session",
        providerInstanceId: ProviderInstanceId.make("fx"),
        endpoint,
        authorizationHeader: "Bearer session",
        browserToolsAvailable: false,
        tools: {
          servers: [
            {
              name: McpServerName.make("notes"),
              transport: {
                type: "http",
                url: `${endpoint}/up/notes`,
                headers: [{ name: "Authorization", value: "Bearer session", sensitive: true }],
              },
            },
          ],
          disabledSkills: [],
          fingerprint: "",
        },
      },
      { command: "/usr/bin/t3", entrypoint: undefined },
      true,
      undefined,
      undefined,
    );
    const bridged = context.servers.find((server) => server.name === "notes");
    expect(bridged).toMatchObject({
      command: "/usr/bin/t3",
      env: expect.arrayContaining([
        { name: "T3_ACP_MCP_ENDPOINT", value: `${endpoint}/up/notes` },
        { name: "T3_ACP_MCP_AUTHORIZATION", value: "Bearer session" },
      ]),
    });
    // An agent that takes HTTP gets the gateway address directly.
    expect(context.httpServers.find((server) => server.name === "notes")).toMatchObject({
      type: "http",
      url: `${endpoint}/up/notes`,
    });
  });
});

describe("acpMcpContext HTTP fallbacks", () => {
  it("bridges a server with only an Authorization header, never one that signs in with OAuth", () => {
    const http = (name: string, headers: ReadonlyArray<string>, oauth = false) => ({
      name: McpServerName.make(name),
      transport: {
        type: "http" as const,
        url: `https://${name}.example.test/mcp`,
        headers: headers.map((header) => ({ name: header, value: "Bearer key", sensitive: true })),
        ...(oauth ? { oauth: { clientId: "client" } } : {}),
      },
    });
    const context = acpMcpContext(
      {
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make("thread"),
        providerSessionId: "session",
        providerInstanceId: ProviderInstanceId.make("grok"),
        endpoint: "http://127.0.0.1:3773/mcp",
        authorizationHeader: "Bearer session",
        browserToolsAvailable: false,
        tools: {
          servers: [
            http("executor", ["authorization"]),
            http("open", []),
            http("keyed", ["Authorization", "X-Api-Key"]),
            http("google", ["Authorization"], true),
          ],
          disabledSkills: [],
          fingerprint: "",
        },
      },
      { command: "/usr/bin/t3", entrypoint: undefined },
      false,
      undefined,
      undefined,
    );
    expect([...context.httpFallbacks.keys()]).toEqual(["executor"]);
    // Their approval requests can't be told from T3's, so only full access skips the prompt.
    expect(context.hasExternalMcpServers).toBe(true);
    expect(context.httpFallbacks.get("executor")).toMatchObject({
      command: "/usr/bin/t3",
      env: expect.arrayContaining([
        { name: "T3_ACP_MCP_ENDPOINT", value: "https://executor.example.test/mcp" },
        { name: "T3_ACP_MCP_AUTHORIZATION", value: "Bearer key" },
      ]),
    });
    // The listed entry stays HTTP, for agents that take it natively.
    expect(context.servers.find((server) => server.name === "executor")).toMatchObject({
      type: "http",
    });
  });
});

describe("acpUnnamedTextEndsInsideCode", () => {
  it("treats closed code and plain text as safe to split", () => {
    expect(acpUnnamedTextEndsInsideCode("Let me check `config.json`.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Use \\`escaped\\` ticks.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Here is the script:\n```bash\necho ok\n```\n")).toBe(
      false,
    );
    expect(acpUnnamedTextEndsInsideCode("I'll search **/*.ts for usages.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Checking")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("")).toBe(false);
  });
});
