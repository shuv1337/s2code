import { runDependencyPreflight } from "./lib/dependency-preflight.ts";

if (import.meta.main && runDependencyPreflight()) {
  const { runCheckChanged } = await import("./check-changed-program.ts");
  runCheckChanged();
}
