// Shared with the client settings form; keep schema code browser-safe.
import { TrimmedString } from "@t3tools/contracts/baseSchemas";
import { CustomModelSetting } from "@t3tools/contracts/model";
import {
  makeBinaryPathSetting,
  makeProviderSettingsSchema,
  secretSetting,
  INSTANCE_IDLE_COMPACTION_MODES,
  InstanceIdleCompaction,
} from "@t3tools/contracts/settings";
import { SettingsSecretValue } from "@t3tools/contracts/settingsSecretValue";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

// Auto trusts only a lifetime OpenCode reports, which it does not yet, so it never guesses.
const ANTHROPIC_PROMPT_CACHE_TTLS = [
  { value: "auto", label: "Auto (protocol only)" },
  { value: "5m", label: "5 minutes" },
  { value: "1h", label: "1 hour" },
] as const;

export const OpenCodeSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("opencode").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the OpenCode binary.",
        providerSettingsForm: {
          placeholder: "opencode",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    serverUrl: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Server URL",
        description: "Leave blank to let S2Code spawn the server when needed.",
        providerSettingsForm: {
          placeholder: "http://127.0.0.1:4096",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    serverPassword: SettingsSecretValue.pipe(
      secretSetting,
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Server password",
        description: "Stored separately on the host.",
        providerSettingsForm: {
          control: "password",
          placeholder: "Optional",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    idleCompaction: InstanceIdleCompaction.pipe(
      Schema.withDecodingDefault(Effect.succeed("default" as const)),
      Schema.annotateKey({
        title: "Compact idle threads",
        description:
          "When to compact an idle thread on a Claude model over 200,000 tokens: after you return, just before its prompt cache expires, or never. Overrides the default in Providers > Advanced.",
        providerSettingsForm: {
          control: "select",
          options: INSTANCE_IDLE_COMPACTION_MODES,
          clearWhenEmpty: "omit",
        },
      }),
    ),
    anthropicPromptCacheTtl: Schema.Literals(
      ANTHROPIC_PROMPT_CACHE_TTLS.map((ttl) => ttl.value),
    ).pipe(
      Schema.withDecodingDefault(Effect.succeed("auto" as const)),
      Schema.annotateKey({
        title: "Claude prompt cache lifetime",
        description:
          "Lets idle threads compact just before the cache expires. Choose 1 hour only if your OpenCode server uses 1-hour Anthropic prompt caching; otherwise leave Auto.",
        providerSettingsForm: {
          control: "select",
          options: ANTHROPIC_PROMPT_CACHE_TTLS,
          clearWhenEmpty: "omit",
        },
      }),
    ),
  },
  {
    order: [
      "binaryPath",
      "serverUrl",
      "serverPassword",
      "idleCompaction",
      "anthropicPromptCacheTtl",
    ],
  },
);
export type OpenCodeSettings = typeof OpenCodeSettings.Type;
