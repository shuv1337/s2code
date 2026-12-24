import { McpServerName } from "@t3tools/contracts/agentTools";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import { makeManagedSettings } from "./managedSettings.ts";

describe("makeManagedSettings", () => {
  const docs = {
    enabled: true,
    transport: { type: "http", url: "https://docs.example.test/mcp", headers: [] },
  };

  it("reads a policy written for agentMcpServers as mcpServers, locks included", () => {
    const managed = makeManagedSettings({
      agentMcpServers: { value: { docs }, locked: true },
    });
    if (managed._tag !== "Valid") throw new Error(managed.reason);
    expect(managed.settings.lockedPaths).toEqual(["mcpServers"]);
    const locked = managed.settings.applyLocks({ ...DEFAULT_SERVER_SETTINGS, mcpServers: {} });
    expect(locked.mcpServers[McpServerName.make("docs")]?.transport).toMatchObject({
      url: "https://docs.example.test/mcp",
    });

    const nested = makeManagedSettings({ "agentMcpServers.docs": { value: docs, locked: true } });
    if (nested._tag !== "Valid") throw new Error(nested.reason);
    expect(nested.settings.lockedPaths).toEqual(["mcpServers.docs"]);
  });

  it("refuses a policy that names one setting under both names", () => {
    expect(
      makeManagedSettings({
        "agentMcpServers.docs": { value: docs, locked: true },
        "mcpServers.docs": { value: docs, locked: true },
      }),
    ).toMatchObject({ _tag: "Invalid" });
  });
});
