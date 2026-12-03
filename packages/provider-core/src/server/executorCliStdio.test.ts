import { describe, expect, it } from "vite-plus/test";

import {
  isValidExecutorRegistryOrigin,
  matchesExecutorCliStdioTarget,
  parseExecutorCliStdioTarget,
} from "./executorCliStdio.ts";

const origin = "https://executor.example";
const input = { command: "executor", args: ["mcp", "--host", origin], platform: "linux" } as const;

describe("Executor CLI stdio targets", () => {
  it.each([
    origin,
    `${origin}:8443`,
    "http://127.0.0.1:4400",
    "http://localhost",
    "http://[::1]:4400",
    "http://registry.localhost",
  ])("accepts the exact registry origin %s", (value) => {
    expect(isValidExecutorRegistryOrigin(value)).toBe(true);
  });

  it.each([
    `${origin}/`,
    `${origin}:443`,
    `${origin}/mcp`,
    `${origin}?profile=other`,
    `${origin}#other`,
    ` ${origin}`,
    `${origin}\t`,
    "HTTPS://executor.example",
    "https://EXECUTOR.example",
    "https://user:secret@executor.example",
    "http://localhost:80",
    "http://127.1",
    "http://127.0.0.2",
    "http://localhost.example",
    "http://executor.example",
    "file:///etc",
  ])("rejects non-canonical or unsupported registry origin %s", (value) => {
    expect(isValidExecutorRegistryOrigin(value)).toBe(false);
  });

  it("accepts both host flag forms and matches only an executor executable", () => {
    expect(parseExecutorCliStdioTarget(input)).toEqual({ command: "executor", origin });
    expect(
      parseExecutorCliStdioTarget({
        ...input,
        command: "/opt/tools/executor",
        args: ["mcp", `--host=${origin}`],
        env: {
          EXECUTOR_NO_UPDATE_CHECK: "1",
          NO_COLOR: "1",
          FORCE_COLOR: "0",
          CLICOLOR: "0",
          CLICOLOR_FORCE: "0",
        },
      }),
    ).toEqual({ command: "/opt/tools/executor", origin });
    for (const command of [
      "EXECUTOR",
      "Executor.EXE",
      "C:\\bin\\executor.Cmd",
      "C:/bin/executor.bat",
      "C:\\bin\\executor.ps1",
      "\\\\server\\share\\tools\\executor.exe",
    ]) {
      expect(parseExecutorCliStdioTarget({ ...input, command, platform: "win32" })).toEqual({
        command,
        origin,
      });
    }
    for (const command of [
      "",
      " executor",
      "./executor",
      "bin/executor",
      "bin\\executor",
      "executor.exe",
      "Executor",
      "/bin/executor/",
      "sh",
      "env",
      "npx",
      "bunx",
      "/bin/executor-staging",
    ]) {
      expect(parseExecutorCliStdioTarget({ ...input, command })).toBeNull();
    }
    for (const command of [
      "bin\\executor",
      "\\tools\\executor.exe",
      "/tools/executor.exe",
      "C:executor.exe",
      "\\\\server\\executor.exe",
      "\\\\.\\pipe\\executor.exe",
    ]) {
      expect(parseExecutorCliStdioTarget({ ...input, command, platform: "win32" })).toBeNull();
    }
  });

  it.each(
    [
      [],
      ["mcp"],
      ["--host", origin],
      [`--host=${origin}`, "mcp"],
      ["--host", origin, "mcp"],
      ["mcp", "--host"],
      ["mcp", "--host="],
      ["mcp", "--host", `${origin}/`],
      ["mcp", "--host", origin, `--host=${origin}`],
      ["mcp", `--host=${origin}`, "mcp"],
      ["mcp", `--host=${origin}`, "--"],
      ["mcp", `--host=${origin}`, "--help"],
      ["mcp", `--host=${origin}`, "--profile", "default"],
      ["mcp", `--host=${origin}`, "--org=default"],
      ["mcp", `--host=${origin}`, "--token=secret"],
      ["mcp", `--host=${origin}`, "--standalone"],
      ["mcp", `--host=${origin}`, "--log-level=debug"],
      [`mcp --host ${origin}`],
    ].map((args) => ({ args })),
  )("rejects ambiguous or additional arguments $args", ({ args }) => {
    expect(parseExecutorCliStdioTarget({ ...input, args })).toBeNull();
  });

  it("ignores blank cwd but rejects an explicit directory or any non-allowlisted environment key", () => {
    expect(parseExecutorCliStdioTarget({ ...input, cwd: " " })).not.toBeNull();
    expect(parseExecutorCliStdioTarget({ ...input, cwd: "." })).toBeNull();
    for (const key of [
      "EXECUTOR_HOST",
      "EXECUTOR_TOKEN",
      "EXECUTOR_ACCESS_TOKEN",
      "EXECUTOR_API_KEY",
      "EXECUTOR_PROFILE",
      "HOME",
      "XDG_STATE_HOME",
      "PATH",
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "NODE_EXTRA_CA_CERTS",
      "UNRECOGNIZED",
    ]) {
      expect(parseExecutorCliStdioTarget({ ...input, env: { [key]: "" } })).toBeNull();
    }
  });

  it("compares canonical executables independent of command spelling or the MCP server name", () => {
    const shared = { command: "executor", origin };
    const paths = new Map([
      ["executor", "/lib/executor"],
      ["/symlink/executor", "/lib/executor"],
      ["/wrapper/executor", "/wrapper/executor"],
      ["/other/executor", "/other/executor"],
    ]);
    const resolve = (command: string) => paths.get(command) ?? null;
    expect(
      matchesExecutorCliStdioTarget(
        shared,
        { command: "/symlink/executor", origin },
        resolve,
        "linux",
      ),
    ).toBe(true);
    for (const command of ["/wrapper/executor", "/other/executor", "/missing/executor"]) {
      expect(matchesExecutorCliStdioTarget(shared, { command, origin }, resolve, "linux")).toBe(
        false,
      );
    }
    expect(
      matchesExecutorCliStdioTarget(
        shared,
        { ...shared, origin: `${origin}:8443` },
        resolve,
        "linux",
      ),
    ).toBe(false);
    expect(matchesExecutorCliStdioTarget(shared, shared, () => null, "linux")).toBe(false);
    const windowsResolve = (command: string) =>
      command === "executor" ? "C:\\BIN\\Executor.EXE" : "c:\\bin\\executor.exe";
    expect(
      matchesExecutorCliStdioTarget(
        shared,
        { command: "C:\\bin\\executor.exe", origin },
        windowsResolve,
        "win32",
      ),
    ).toBe(true);
  });
});
