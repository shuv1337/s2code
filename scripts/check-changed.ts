import { runDependencyPreflight } from "./lib/dependency-preflight.ts";

if (runDependencyPreflight()) {
  const { runCheckChanged } = await import("./check-changed-program.ts");
  runCheckChanged();
}
