#!/usr/bin/env node
import { runDependencyPreflight } from "./lib/dependency-preflight.ts";

if (import.meta.main && runDependencyPreflight()) {
  const { runDevRunner } = await import("./dev-runner-program.ts");
  runDevRunner();
}
