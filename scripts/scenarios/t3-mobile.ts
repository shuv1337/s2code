// `test` for iOS scenarios: e2e's mobile test plus `t3`, which seeds state like the web one and
// opens the dev client paired with the scenario's server.
import { test as base } from "@e2e-dev/mobile";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { APP_DIR, MOBILE, MOBILE_T3_HOME } from "../e2e.config.ts";
import {
  MOBILE_DEV_IOS_TARGET,
  MOBILE_VARIANTS,
  mobileDevClientAppId,
  mobileDevClientUrl,
} from "../lib/mobile-release-identity.ts";
import { loadRepoEnv } from "../lib/public-config.ts";
import { run, ScenarioError } from "./shell.ts";
import { makeState, runPromise, type T3State } from "./t3.ts";

export interface MobileT3 extends T3State {
  /** Installs the dev client if the device lacks it, loads it from Metro, and pairs it. */
  readonly open: () => Promise<void>;
  readonly openLink: (url: string) => Promise<void>;
}

const decodePrepared = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ fingerprint: Schema.String })),
);

/** The dev client built for this checkout's native code, from the shared cache. */
const devClientPath = Effect.gen(function* () {
  const path = yield* Path.Path;
  const prepared = yield* run(
    yield* HostProcess.ExecutablePath,
    ["scripts/mobile-native-client.ts", "ensure", "ios", "--prepare"],
    { cwd: APP_DIR },
  );
  const { fingerprint } = yield* decodePrepared(prepared.stdout.trim().split("\n").at(-1) ?? "");
  return path.join(
    yield* HostProcess.HomeDirectory,
    ".cache/t3code/native-clients/artifacts/ios/development",
    fingerprint,
    `${MOBILE_DEV_IOS_TARGET}.app`,
  );
});

// A leased device is wiped when it returns to the pool, so one install and pairing last the run.
let installed = false;
let paired = false;

export const test = base.extend<{ t3: MobileT3 }>({
  t3: async ({ device, screen }, use) => {
    const appId = mobileDevClientAppId("ios", loadRepoEnv({ repoRoot: APP_DIR }));
    const openLink = async (url: string) => {
      await device.openLink(url, { app: appId });
      // iOS asks before a link opens another app.
      await device.alert("accept").catch(() => {});
    };
    const { state, cli, cleanup } = makeState(MOBILE_T3_HOME, {
      T3CODE_PORT: String(MOBILE.serverPort),
    });
    const pairingUrl = Effect.gen(function* () {
      const origin = `http://${MOBILE.host}:${MOBILE.serverPort}`;
      const pairing = ["auth", "pairing", "create", "--ttl", "15m", "--label", "scenario"];
      const created = yield* cli([...pairing, "--base-url", origin]);
      const url = /Pair URL:\s*(\S+)/.exec(`${created.stdout}\n${created.stderr}`)?.[1];
      return url ?? (yield* new ScenarioError({ message: "The server printed no pairing URL." }));
    });
    await use({
      ...state,
      openLink,
      open: async () => {
        if (!installed) {
          await device.installApp(await runPromise(devClientPath));
          installed = true;
        }
        await openLink(mobileDevClientUrl(`http://${MOBILE.host}:${MOBILE.metroPort}`));
        // The first load bundles the app; the pairing link only works once it is on screen.
        if (paired) return;
        await expect(screen.getByRole("button", "Add environment")).toBeVisible({
          timeout: 240_000,
        });
        const query = new URLSearchParams({
          pairingUrl: await runPromise(pairingUrl),
          autoConnect: "1",
        });
        await openLink(`${MOBILE_VARIANTS.development.scheme}://connections/new?${query}`);
        paired = true;
      },
    });
    await runPromise(cleanup);
  },
});

/** Test option for an iOS scenario: the web target skips it, and no device is leased for it. */
export const IOS = { platforms: ["ios"] } as const;
