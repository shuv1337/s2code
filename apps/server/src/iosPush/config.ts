// oxlint-disable-next-line effecttsgo/node-builtin-import -- Node imports and validates Apple's PKCS#8 signing key.
import * as NodeCrypto from "node:crypto";
import { IosPushTopic } from "@t3tools/contracts/iosPush";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

interface Credentials {
  readonly key: NodeCrypto.KeyObject;
  readonly keyId: string;
  readonly teamId: string;
  readonly topics: ReadonlySet<string>;
}

export class IosPushConfig extends Context.Reference<Credentials | null>(
  "t3/iosPush/config/IosPushConfig",
  {
    defaultValue: () => null,
  },
) {}

const isTopic = Schema.is(IosPushTopic);
const appleId = /^[A-Z0-9]{10}$/;

export const load = Effect.fn("IosPushConfig.load")(function* (env: NodeJS.ProcessEnv) {
  const path = env.S2CODE_IOS_APNS_KEY_PATH?.trim();
  const keyId = env.S2CODE_IOS_APNS_KEY_ID?.trim() ?? "";
  const teamId = env.S2CODE_IOS_APNS_TEAM_ID?.trim() ?? "";
  const topics = env.S2CODE_IOS_APNS_TOPICS?.split(",").map((topic) => topic.trim()) ?? [];
  if (
    !path ||
    !appleId.test(keyId) ||
    !appleId.test(teamId) ||
    topics.length === 0 ||
    !topics.every(isTopic)
  ) {
    return null;
  }

  const fs = yield* FileSystem.FileSystem;
  const key = yield* fs.readFileString(path).pipe(
    Effect.map((pem) => {
      try {
        return NodeCrypto.createPrivateKey(pem);
      } catch {
        return null;
      }
    }),
    Effect.orElseSucceed(() => null),
  );
  if (key?.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
    yield* Effect.logWarning("iOS push disabled: could not load the configured APNs P-256 key.");
    return null;
  }
  return { key, keyId, teamId, topics: new Set(topics) };
});

export const layer = Layer.effect(
  IosPushConfig,
  Effect.suspend(() => load(process.env)),
);
