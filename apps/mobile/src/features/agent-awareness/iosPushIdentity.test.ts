import { beforeEach, expect, it, vi } from "vite-plus/test";
import { resolveIosPushIdentity } from "./iosPushIdentity";

const bundleId = "dev.shuv.shuv2code.nightly";
const native = vi.hoisted(() => ({
  applicationId: null as string | null | undefined,
  readProfileEnvironment: vi.fn<() => Promise<unknown>>(),
  readIosPushIdentityConfig:
    vi.fn<() => { hasEmbeddedProfile: boolean; apsEnvironment?: unknown } | null>(),
}));

vi.mock("expo", () => ({
  requireOptionalNativeModule: () => ({
    readIosPushIdentityConfig: native.readIosPushIdentityConfig,
  }),
}));

vi.mock("expo-application", () => ({
  get applicationId() {
    return native.applicationId;
  },
  getIosPushNotificationServiceEnvironmentAsync: native.readProfileEnvironment,
}));

beforeEach(() => {
  native.applicationId = bundleId;
  native.readProfileEnvironment.mockReset();
  native.readIosPushIdentityConfig.mockReset().mockReturnValue({ hasEmbeddedProfile: true });
});

it.each([
  ["development", undefined, "sandbox"],
  ["production", "production", "production"],
])("uses the signed %s provisioning profile", async (profile, marker, apsEnvironment) => {
  native.readProfileEnvironment.mockResolvedValue(profile);
  native.readIosPushIdentityConfig.mockReturnValue({
    hasEmbeddedProfile: true,
    apsEnvironment: marker,
  });

  await expect(resolveIosPushIdentity()).resolves.toEqual({ bundleId, apsEnvironment });
});

it.each([null, ""])("uses the native Store marker when Expo returns %j", async (profile) => {
  native.readProfileEnvironment.mockResolvedValue(profile);
  native.readIosPushIdentityConfig.mockReturnValue({
    hasEmbeddedProfile: false,
    apsEnvironment: "production",
  });

  await expect(resolveIosPushIdentity()).resolves.toEqual({
    bundleId,
    apsEnvironment: "production",
  });
});

it.each([
  { profile: null, config: null },
  { profile: null, config: { hasEmbeddedProfile: false } },
  { profile: null, config: { hasEmbeddedProfile: false, apsEnvironment: "" } },
  { profile: null, config: { hasEmbeddedProfile: false, apsEnvironment: "development" } },
  { profile: "", config: { hasEmbeddedProfile: false, apsEnvironment: "development" } },
  { profile: null, config: { hasEmbeddedProfile: false, apsEnvironment: "sandbox" } },
  { profile: null, config: { hasEmbeddedProfile: true, apsEnvironment: "production" } },
  { profile: "unexpected", config: { hasEmbeddedProfile: true, apsEnvironment: "production" } },
  { profile: "production", config: { hasEmbeddedProfile: true, apsEnvironment: "unexpected" } },
  { profile: "production", config: { hasEmbeddedProfile: true, apsEnvironment: "development" } },
  { profile: "development", config: { hasEmbeddedProfile: true, apsEnvironment: "production" } },
])("refuses unverifiable APNs metadata: %j", async ({ profile, config }) => {
  native.readProfileEnvironment.mockResolvedValue(profile);
  native.readIosPushIdentityConfig.mockReturnValue(config);

  await expect(resolveIosPushIdentity()).resolves.toBeUndefined();
});

it("refuses registration if the profile lookup throws", async () => {
  native.readProfileEnvironment.mockRejectedValue(new Error("Profile lookup failed"));
  native.readIosPushIdentityConfig.mockReturnValue({
    hasEmbeddedProfile: false,
    apsEnvironment: "production",
  });

  await expect(resolveIosPushIdentity()).resolves.toBeUndefined();
});

it.each([undefined, null, "", "  ", "com.t3tools.t3code", "COM.T3TOOLS.T3CODE.dev"])(
  "refuses bundle ID %j",
  async (applicationId) => {
    native.applicationId = applicationId;
    native.readProfileEnvironment.mockResolvedValue("production");

    await expect(resolveIosPushIdentity()).resolves.toBeUndefined();
  },
);
