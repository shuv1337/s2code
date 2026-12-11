// oxlint-disable-next-line effecttsgo/node-builtin-import -- Assert the child environment uses host-formatted paths.
import * as NodePath from "node:path";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { installerTestEnv } from "./installer-test-env.ts";

afterEach(() => vi.unstubAllEnvs());

it("uses the fixture home and allows only explicit product settings", () => {
  vi.stubEnv("HOME", "/live");
  vi.stubEnv("USERPROFILE", "/live");
  vi.stubEnv("XDG_CONFIG_HOME", "/live/config");
  vi.stubEnv("T3CODE_HOME", "/live/.t3");
  vi.stubEnv("SHUV2CODE_HOME", "/live/.shuv2code-v2");
  vi.stubEnv("S2CODE_HOME", "/live/.s2code-v2");
  vi.stubEnv("S2CODE_PORT", "3773");
  const root = NodePath.resolve("fixture");
  const home = NodePath.join(root, "user");
  const env = installerTestEnv(root, { S2CODE_HOME: NodePath.join(home, "product") });

  expect(env).toMatchObject({
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: NodePath.join(home, ".config"),
    TMPDIR: root,
    TEMP: root,
    TMP: root,
    VITEST: "true",
    S2CODE_HOME: NodePath.join(home, "product"),
  });
  expect(env.T3CODE_HOME).toBeUndefined();
  expect(env.SHUV2CODE_HOME).toBeUndefined();
  expect(env.S2CODE_PORT).toBeUndefined();
  expect(installerTestEnv(root, { HOME: "", VITEST: "true" })).toMatchObject({
    HOME: "",
    VITEST: "true",
  });
});
