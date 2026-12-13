import { expect, it, onTestFinished, vi } from "vite-plus/test";

it.each(["0", "1"])(
  "isolates test credentials with T3CODE_TEST_KEEP_PROVIDER_ENV=%s",
  async (live) => {
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const credentials = [
      "Gh_Token",
      "GITHUB_TOKEN",
      "T3_ACP_MCP_AUTHORIZATION",
      "EXECUTOR_URL",
      "bws_access_token",
      "OTHER_SECRET",
    ];
    for (const key of credentials) vi.stubEnv(key, "synthetic");
    vi.stubEnv("T3CODE_TEST_KEEP_PROVIDER_ENV", live);
    vi.stubEnv("OPENAI_API_KEY", "synthetic");
    vi.stubEnv("T3CODE_TEST_HEADLESS_SHELL", "browser");

    vi.resetModules();
    await import("./providerEnv.ts");

    expect(credentials.filter((key) => key in process.env)).toEqual([]);
    expect(process.env.OPENAI_API_KEY === "synthetic").toBe(live === "1");
    expect(process.env.T3CODE_TEST_HEADLESS_SHELL).toBe("browser");
    vi.stubEnv("GITHUB_TOKEN", "stub");
    expect(process.env.GITHUB_TOKEN).toBe("stub");
  },
);
