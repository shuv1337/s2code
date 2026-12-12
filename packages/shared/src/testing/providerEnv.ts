import { testEnvKeysToRemove } from "./testEnvironment.ts";

// Clean the worker before test modules load. Tests can still stub their own values.
for (const key of testEnvKeysToRemove(process.env)) {
  delete process.env[key];
}
