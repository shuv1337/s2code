#!/usr/bin/env node
import { runDependencyPreflight } from "./lib/dependency-preflight.ts";
import { findVpLauncher } from "./lib/dev-vp-launcher.ts";

if (import.meta.main) {
  // Before the preflight and Effect load, so stopping vp during startup is still seen.
  const vpLauncher = findVpLauncher();
  if (runDependencyPreflight()) {
    const { runDevRunner } = await import("./dev-runner-program.ts");
    runDevRunner(vpLauncher);
  }
}
