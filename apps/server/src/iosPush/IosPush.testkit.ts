// oxlint-disable-next-line effecttsgo/node-builtin-import -- Generate a P-256 key for the real APNs signer.
import * as NodeCrypto from "node:crypto";
import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { IosPushRegistration } from "@t3tools/contracts/iosPush";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ApnsClient from "./ApnsClient.ts";
import * as IosPush from "./IosPush.ts";
import * as IosPushConfig from "./config.ts";

export const topic = "dev.s2code.mobile";
export const environmentId = EnvironmentId.make("push-test-owner");
export const devToken = "test-reusable-dev-token-for-ios-push";
export const registration: IosPushRegistration = {
  token: "a1".repeat(32),
  topic,
  apsEnvironment: "sandbox",
  triggers: { approval: true, input: true, completion: true, failure: true },
  preview: "generic",
};
export const node = Layer.merge(NodeServices.layer, NodePlatformCrypto.layer);
const serverConfig = Layer.effect(
  ServerConfig.ServerConfig,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    return {
      ...config,
      mode: "web" as const,
      devUrl: new URL("http://127.0.0.1:5173"),
      devAuthToken: Redacted.make(devToken),
    };
  }),
).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "s2-ios-push-test-" })));

export const baseDeps = () => {
  const auth = EnvironmentAuth.layer.pipe(
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(environmentId),
      }),
    ),
  );
  return EventSink.layer.pipe(
    Layer.provideMerge(Layer.merge(EventStore.layer, ProjectionStore.layer)),
    Layer.provideMerge(auth),
    Layer.provideMerge(Sqlite.layerMemory),
    Layer.provideMerge(serverConfig),
    Layer.provideMerge(node),
  );
};

export const fixture = (
  transport: ApnsClient.ApnsTransport["Service"],
  options?: { readonly enabled?: boolean; readonly topics?: ReadonlySet<string> },
) => {
  const apnsConfig =
    options?.enabled !== false
      ? {
          key: NodeCrypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey,
          keyId: "TESTKEY123",
          teamId: "TESTTEAM12",
          topics: options?.topics ?? new Set([topic]),
        }
      : null;
  return IosPush.layer.pipe(
    Layer.provideMerge(ApnsClient.layerWithTransport(transport)),
    Layer.provide(Layer.succeed(IosPushConfig.IosPushConfig, apnsConfig)),
    Layer.provide(
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(environmentId),
      }),
    ),
    Layer.provideMerge(baseDeps()),
  );
};

export const issuePhone = Effect.fnUntraced(function* (ttl = Duration.days(1)) {
  const sessions = yield* SessionStore.SessionStore;
  const session = yield* sessions.issue({
    method: "bearer-access-token",
    scopes: [AuthOrchestrationReadScope],
    ttl,
    client: { deviceType: "mobile", os: "iOS" },
  });
  return {
    session,
    principal: { ...session, subject: "browser", scopes: new Set(session.scopes) },
  };
});
