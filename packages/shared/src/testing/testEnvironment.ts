const PROVIDER_ENV = /^(?:ANTHROPIC|CLAUDE|CODEX|OPENAI)_/;
const CREDENTIAL =
  /(?:^|_)(?:TOKEN|KEY|APIKEY|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIALS?|AUTHORIZATION)$/;

const KEPT_ENV = new Set([
  // CI sets these so the transfer budget and wire benchmark tests write reports for the job summary.
  "T3CODE_TRANSFER_BUDGET_REPORT_PATH",
  "T3CODE_TRANSFER_BUDGET_RESULT_PATH",
  "T3CODE_TRANSFER_BUDGET_SCENARIOS_PATH",
  "T3CODE_WIRE_BENCHMARK_REPORT_PATH",
  "T3CODE_WIRE_BENCHMARK_RESULT_PATH",
  "T3CODE_CLIENT_WIRE_BENCHMARK_REPORT_PATH",
  "T3CODE_CLIENT_WIRE_BENCHMARK_RESULT_PATH",
  // Opt-in: points the HtmlRender tests at a headless browser, which they skip without.
  "T3CODE_TEST_HEADLESS_SHELL",
]);

// Live provider tests may use ambient CLI credentials. That opt-in doesn't apply to
// GitHub, secret managers, or unrelated credentials inherited from an agent shell.
export function testEnvKeysToRemove(env: NodeJS.ProcessEnv) {
  const live = env.T3CODE_TEST_KEEP_PROVIDER_ENV === "1";
  return Object.keys(env).filter((key) => {
    const name = key.toUpperCase();
    if (KEPT_ENV.has(name)) return false;
    if (PROVIDER_ENV.test(name)) return !live;
    return (
      name.startsWith("EXECUTOR_") ||
      name.startsWith("BWS_") ||
      CREDENTIAL.test(name) ||
      (!live && name.startsWith("T3CODE_"))
    );
  });
}
