import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { ConfigPlugin, ExportedConfig } from "expo/config-plugins";
import { afterEach, expect, it, vi } from "vite-plus/test";

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => ({
    APP_VARIANT: process.env.APP_VARIANT,
    MOBILE_RELEASE_PLATFORM: process.env.MOBILE_RELEASE_PLATFORM,
    MOBILE_PUSH_ENABLED: process.env.MOBILE_PUSH_ENABLED,
    MOBILE_WIDGET_PUSH_ENABLED: process.env.MOBILE_WIDGET_PUSH_ENABLED,
    MOBILE_IOS_APS_ENVIRONMENT: process.env.MOBILE_IOS_APS_ENVIRONMENT,
    T3CODE_IOS_PERSONAL_TEAM: process.env.T3CODE_IOS_PERSONAL_TEAM,
    T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID: process.env.T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID,
  }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(variant: string | undefined, overrides?: Record<string, string>) {
  vi.resetModules();
  const env = {
    APP_VARIANT: variant,
    MOBILE_RELEASE_PLATFORM: "ios",
    MOBILE_PUSH_ENABLED: "0",
    MOBILE_WIDGET_PUSH_ENABLED: undefined,
    MOBILE_IOS_APS_ENVIRONMENT: undefined,
    T3CODE_IOS_PERSONAL_TEAM: "0",
    T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID: undefined,
    ...overrides,
  };
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  vi.stubEnv("EXPO_NO_TYPESCRIPT_SETUP", "1");
  return (await import("./app.config.ts")).default;
}

function pluginOptions(config: Awaited<ReturnType<typeof loadConfig>>, name: string) {
  const plugin = config.plugins?.find((entry) => Array.isArray(entry) && entry[0] === name);
  return Array.isArray(plugin) ? plugin[1] : undefined;
}

it.each(["prod", ""])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

it.each([
  [undefined, "dev.shuv.shuv2code", "S2Code", "s2code"],
  ["development", "dev.shuv.shuv2code.dev", "S2Code Dev", "s2code Dev"],
  ["preview", "dev.shuv.shuv2code.nightly", "S2Code Nightly", "s2code Nightly"],
  ["production", "dev.shuv.shuv2code", "S2Code", "s2code"],
])(
  "keeps the iOS and Android identifiers for APP_VARIANT=%j",
  async (value, identifier, appName, displayName) => {
    const config = await loadConfig(value);
    expect(config.name).toBe(appName);
    expect(config.extra?.displayName).toBe(displayName);
    expect(config.ios?.infoPlist?.CFBundleDisplayName).toBe(displayName);
    expect(pluginOptions(config, "./plugins/withT3Watch.cjs")).toMatchObject({
      displayName,
    });
    expect(config.ios?.bundleIdentifier).toBe(identifier);
    expect(config.android?.package).toBe(identifier);
    expect(config.ios?.infoPlist).not.toHaveProperty("S2CodeApsEnvironment");
    expect(pluginOptions(config, "expo-notifications")).toBeUndefined();
    expect(pluginOptions(config, "expo-widgets")).toMatchObject({ enablePushNotifications: false });
  },
);

it("generates a Watch target without the phone's App Group entitlement", async () => {
  using ios = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "t3-watch-"));
  const require = NodeModule.createRequire(import.meta.url);
  const withT3Watch = require("./plugins/withT3Watch.cjs") as ConfigPlugin<{
    groupIdentifier: string;
  }>;
  const bundleIdentifier = "dev.shuv.shuv2code";
  const groupIdentifier = `group.${bundleIdentifier}`;
  const appGroups = "com.apple.security.application-groups";
  const config = {
    name: "S2Code",
    slug: "shuv2code",
    ios: { bundleIdentifier, entitlements: { [appGroups]: [groupIdentifier] } },
  };
  const applied: ExportedConfig = withT3Watch(config, { groupIdentifier });
  await applied.mods!.ios!.dangerous!({
    ...applied,
    modRawConfig: config,
    modResults: {},
    modRequest: {
      platform: "ios",
      modName: "dangerous",
      introspect: false,
      projectRoot: import.meta.dirname,
      platformProjectRoot: ios.path,
    },
  });

  expect(NodeFS.readdirSync(NodePath.join(ios.path, "T3Watch"))).toEqual(["Info.plist"]);
  expect(applied.extra?.eas?.build?.experimental?.ios?.appExtensions).toEqual([
    { targetName: "T3Watch", bundleIdentifier: `${bundleIdentifier}.watchkitapp` },
  ]);
  expect(applied.ios?.entitlements?.[appGroups]).toEqual([groupIdentifier]);
});

it.each(["development", "production"])(
  "configures %s APNs for Nightly alerts without opting into widget push",
  async (mode) => {
    const config = await loadConfig("preview", {
      MOBILE_PUSH_ENABLED: "1",
      MOBILE_IOS_APS_ENVIRONMENT: mode,
    });
    expect(pluginOptions(config, "expo-notifications")).toMatchObject({ mode });
    expect(config.ios?.entitlements?.["aps-environment"]).toBe(mode);
    expect(config.ios?.infoPlist).toHaveProperty("S2CodeApsEnvironment", mode);
    expect(pluginOptions(config, "expo-widgets")).toMatchObject({ enablePushNotifications: false });
    expect(config.extra?.widgetPushEnabled).toBe(false);
    expect(config.android?.googleServicesFile).toBeUndefined();
  },
);

it.each([
  ["development", "development"],
  ["preview", "production"],
  ["production", "production"],
])("keeps the default APNs mode for APP_VARIANT=%s", async (variant, mode) => {
  const config = await loadConfig(variant, {
    MOBILE_PUSH_ENABLED: "1",
    MOBILE_WIDGET_PUSH_ENABLED: "1",
  });
  expect(pluginOptions(config, "expo-notifications")).toMatchObject({ mode });
  expect(config.ios?.entitlements?.["aps-environment"]).toBe(mode);
  expect(config.ios?.infoPlist).toHaveProperty("S2CodeApsEnvironment", mode);
  expect(pluginOptions(config, "expo-widgets")).toMatchObject({
    enablePushNotifications: true,
    frequentUpdates: true,
  });
  expect(config.extra?.widgetPushEnabled).toBe(true);
});

it("keeps Personal Team iOS capabilities off even when push is requested", async () => {
  const config = await loadConfig("preview", {
    T3CODE_IOS_PERSONAL_TEAM: "1",
    T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID: "dev.example.personal",
    MOBILE_PUSH_ENABLED: "1",
    MOBILE_WIDGET_PUSH_ENABLED: "1",
  });
  expect(config.ios?.infoPlist).not.toHaveProperty("S2CodeApsEnvironment");
  expect(config.ios?.entitlements).not.toHaveProperty("aps-environment");
  expect(pluginOptions(config, "expo-notifications")).toMatchObject({
    enableRemoteNotifications: false,
  });
  expect(pluginOptions(config, "expo-widgets")).toBeUndefined();
  expect(config.plugins).toContain("./plugins/withoutIosPersonalTeamCapabilities.cjs");
});

it("treats empty MOBILE_IOS_APS_ENVIRONMENT as unset", async () => {
  const config = await loadConfig("preview", {
    MOBILE_PUSH_ENABLED: "1",
    MOBILE_IOS_APS_ENVIRONMENT: "  ",
  });
  expect(config.ios?.entitlements?.["aps-environment"]).toBe("production");
  expect(config.ios?.infoPlist?.S2CodeApsEnvironment).toBe("production");
});

it.each(["sandbox", "staging"])("rejects MOBILE_IOS_APS_ENVIRONMENT=%j", async (mode) => {
  await expect(
    loadConfig("preview", { MOBILE_PUSH_ENABLED: "1", MOBILE_IOS_APS_ENVIRONMENT: mode }),
  ).rejects.toThrow("MOBILE_IOS_APS_ENVIRONMENT must be development or production.");
});
