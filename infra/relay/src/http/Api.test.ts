import * as HttpServer from "effect/http/HttpServer";
import {
  RelayClientAuth,
  RelayClientPrincipal,
  type RelayClientDeviceRecord,
} from "@t3tools/contracts/relay";
import * as EnvironmentLinker from "../environments/EnvironmentLinker.ts";
import * as RelayTokens from "../auth/RelayTokens.ts";
import * as Devices from "../agentActivity/Devices.ts";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto has no generateKeyPairSync.
import * as NodeCrypto from "node:crypto";
import { describe, expect, it } from "@effect/vitest";
import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { CONNECT_OAUTH_SCOPES } from "@t3tools/shared/connectAuth";
import {
  RelayEnvironmentAuth,
  RelayEnvironmentPrincipal,
  RelayApi,
  type RelayDpopAccessTokenScope,
  RelayEnvironmentConnectScope,
  RelayEnvironmentStatusScope,
  RelayMobileRegistrationScope,
} from "@t3tools/contracts/relay";
import {
  RELAY_ACTIVITY_PUBLISH_TYP,
  RELAY_MANAGED_TUNNEL_RECOVERY_TYP,
  signRelayJwt,
} from "@t3tools/shared/relayJwt";

import {
  recoverEnvironmentTunnelRecord,
  registerEnvironmentTunnelRecovery,
  unlinkEnvironmentRecord,
  verifyRelayClientBearerToken,
  verifyEnvironmentTunnelRecoveryProof,
} from "./Api.ts";
import * as RelayHttpApi from "./Api.ts";
import * as RelayConfiguration from "../Config.ts";
import * as RelayDb from "../db.ts";
import * as DpopProofs from "../auth/DpopProofs.ts";
import * as ClerkHttpClient from "../auth/ClerkHttpClient.ts";
import * as IdentityProvider from "../auth/IdentityProvider.ts";
import * as EnvironmentCredentials from "../environments/EnvironmentCredentials.ts";
import * as HookInbox from "../hooks/HookInbox.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import * as ManagedEndpointAllocations from "../environments/ManagedEndpointAllocations.ts";
import * as ManagedEndpointProvider from "../environments/ManagedEndpointProvider.ts";
import * as HostRequests from "../environments/HostRequests.ts";
import * as ManagedTunnelLimits from "../environments/ManagedTunnelLimits.ts";
import * as T3ChatAccounts from "../t3chat/T3ChatAccounts.ts";
import * as Tracer from "effect/Tracer";
import { withoutCapturedParentSpan } from "./Api.ts";
import * as Context from "effect/Context";
import { traceRelayHttpRequestWith } from "./Api.ts";
import * as Option from "effect/Option";
import * as AgentActivityPublisher from "../agentActivity/AgentActivityPublisher.ts";
import * as EnvironmentPublishSignatures from "../environments/EnvironmentPublishSignatures.ts";
import * as HeldHooks from "../hooks/HeldHooks.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as Etag from "effect/http/Etag";
import { RELAY_HTTP_ROUTER_CONFIG } from "./Api.ts";
import * as Schema from "effect/Schema";
import * as Deferred from "effect/Deferred";
import * as HttpEffect from "effect/http/HttpEffect";

const relaySettings: RelayConfiguration.RelayConfiguration["Service"] = {
  relayIssuer: "https://relay.example.test",
  apns: {
    teamId: "apns-team",
    keyId: "apns-key",
    privateKey: Redacted.make("apns-private-key"),
    bundleId: "com.example.t3",
    environment: "sandbox",
  },
  clerkSecretKey: Redacted.make("clerk-secret-key"),
  clerkPublishableKey: "pk_test_test",
  clerkJwtAudience: "t3-code-relay",
  clerkCliOAuthClientId: "oauth_client_test",
  apnsDeliveryJobSigningSecret: Redacted.make("apns-delivery-secret"),
  managedEndpointConnectorTokenKey: Redacted.make("managed-endpoint-connector-token-key"),
  cloudMintPrivateKey: Redacted.make("cloud-mint-private-key"),
  cloudMintPublicKey: "cloud-mint-public-key",
  managedEndpointBaseDomain: undefined,
  managedEndpointNamespace: undefined,
};

// What Clerk says about the next bearer token. IdentityProvider.test.ts covers how it decides.
const clerkTokens: {
  session?: { readonly sub?: string; readonly aud?: unknown };
  oauthUserId?: string;
} = {};
const resetClerkTokens = Effect.sync(() => {
  delete clerkTokens.session;
  delete clerkTokens.oauthUserId;
});
const layerClerk = Layer.succeed(
  IdentityProvider.IdentityProvider,
  IdentityProvider.IdentityProvider.of({
    verifySessionToken: () =>
      clerkTokens.session === undefined
        ? Effect.fail(
            new IdentityProvider.IdentityProviderError({
              operation: "verify_session_token",
              cause: "not a session JWT",
            }),
          )
        : Effect.succeed(clerkTokens.session),
    verifyOAuthToken: () =>
      clerkTokens.oauthUserId === undefined
        ? Effect.fail(
            new IdentityProvider.IdentityProviderError({
              operation: "verify_oauth_token",
              cause: "not an OAuth token",
            }),
          )
        : Effect.succeed({ sub: clerkTokens.oauthUserId }),
    getUserEmails: () => Effect.die("unused getUserEmails"),
  }),
);

const CONNECT_OAUTH_TOKEN = {
  subject: "user_oauth",
  client_id: relaySettings.clerkCliOAuthClientId,
  scopes: [...CONNECT_OAUTH_SCOPES],
  revoked: false,
  expired: false,
};
/** The real identity provider over a Clerk that answers one opaque OAuth token, or knows none. */
const layerClerkOAuth = (
  settings: RelayConfiguration.RelayConfiguration["Service"],
  verified: object | undefined,
) =>
  IdentityProvider.layerClerk.pipe(
    Layer.provide(ClerkHttpClient.layer),
    Layer.provide(RelayConfiguration.layer(settings)),
    Layer.provide(Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto))),
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json(verified ?? {}, { status: verified === undefined ? 404 : 200 }),
            ),
          ),
        ),
      ),
    ),
  );

describe("device listing compatibility", () => {
  it.effect("keeps v1 iOS-only while v2 returns every platform for the same account", () => {
    const iphone: RelayClientDeviceRecord = {
      deviceId: "iphone",
      label: "iPhone",
      platform: "ios",
      iosMajorVersion: 18,
      appVersion: "1.0.0",
      notifications: {
        enabled: true,
        notifyOnApproval: true,
        notifyOnInput: true,
        notifyOnCompletion: true,
        notifyOnFailure: true,
      },
      liveActivities: { enabled: true },
      updatedAt: "2026-09-09T00:00:00.000Z",
    };
    const android: RelayClientDeviceRecord = {
      ...iphone,
      deviceId: "android",
      label: "Android",
      platform: "android",
      iosMajorVersion: null,
      androidApiLevel: 36,
    };
    const layerHandlers = RelayHttpApi.layerClientApi.pipe(
      HttpRouter.provideRequest(
        Layer.mergeAll(
          Layer.mock(EnvironmentCredentials.EnvironmentCredentials, {}),
          Layer.mock(EnvironmentLinks.EnvironmentLinks, {}),
          Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {}),
          Layer.mock(RelayDb.RelayTransactions, {}),
          Layer.mock(HookInbox.HookInbox, {}),
        ),
      ),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(RelayConfiguration.RelayConfiguration, relaySettings),
          NodeCryptoLayer.layer,
          Layer.mock(RelayTokens.RelayTokens, { resolveDpopAccessTokenScopes: () => null }),
          Layer.mock(EnvironmentLinker.EnvironmentLinker, {}),
          Layer.mock(EnvironmentLinks.EnvironmentLinks, {}),
          Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {}),
          Layer.mock(Devices.Devices, {
            listForUser: ({ userId }) => {
              expect(userId).toBe("user-1");
              return Effect.succeed([iphone, android]);
            },
          }),
          Layer.mock(T3ChatAccounts.T3ChatAccounts, { available: false }),
          Layer.mock(ManagedTunnelLimits.ManagedTunnelLimits, { isUnlimited: () => false }),
          Layer.mock(HostRequests.HostRequests, {}),
        ),
      ),
      Layer.provideMerge(
        Layer.succeed(RelayClientAuth, {
          clientBearer: (effect) =>
            Effect.provideService(effect, RelayClientPrincipal, {
              userId: "user-1",
              token: "test-token",
            }),
        }),
      ),
    );
    return Effect.gen(function* () {
      const app = yield* Effect.acquireRelease(
        Effect.sync(() =>
          HttpRouter.toWebHandler(
            HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.client)).pipe(
              Layer.provide(layerHandlers),
              Layer.provide(HttpServer.layerServices),
            ),
            { disableLogger: true },
          ),
        ),
        (app) => Effect.promise(() => app.dispose()),
      );
      for (const [version, devices] of [
        ["v1", [iphone]],
        ["v2", [iphone, android]],
      ] as const) {
        const response = yield* Effect.promise(() =>
          app.handler(
            new Request(`https://relay.example.test/${version}/client/devices`, {
              headers: { authorization: "Bearer test-token" },
            }),
          ),
        );
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(yield* Effect.promise(() => response.json())).toEqual({ devices });
      }
    }).pipe(Effect.scoped);
  });
});

describe("T3 Chat link tunnel capability", () => {
  const userId = "user_2OwnerABC123";
  const responseFor = (unlimited: boolean) => {
    const layerHandlers = RelayHttpApi.layerClientApi.pipe(
      HttpRouter.provideRequest(
        Layer.mergeAll(
          Layer.mock(EnvironmentCredentials.EnvironmentCredentials, {}),
          Layer.mock(EnvironmentLinks.EnvironmentLinks, {}),
          Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {}),
          Layer.mock(RelayDb.RelayTransactions, {}),
          Layer.mock(HookInbox.HookInbox, {}),
        ),
      ),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(RelayConfiguration.RelayConfiguration, relaySettings),
          NodeCryptoLayer.layer,
          Layer.mock(RelayTokens.RelayTokens, { resolveDpopAccessTokenScopes: () => null }),
          Layer.mock(EnvironmentLinker.EnvironmentLinker, {}),
          Layer.mock(EnvironmentLinks.EnvironmentLinks, {}),
          Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {}),
          Layer.mock(Devices.Devices, {}),
          Layer.mock(T3ChatAccounts.T3ChatAccounts, { available: false }),
          Layer.mock(ManagedTunnelLimits.ManagedTunnelLimits, {
            getOverride: ({ userId: requestedUserId }) => {
              expect(requestedUserId).toBe(userId);
              return Effect.succeed(null);
            },
            isUnlimited: ({ userId: requestedUserId }) => {
              expect(requestedUserId).toBe(userId);
              return unlimited;
            },
          }),
          Layer.mock(HostRequests.HostRequests, {}),
        ),
      ),
      Layer.provideMerge(
        Layer.succeed(RelayClientAuth, {
          clientBearer: (effect) =>
            Effect.provideService(effect, RelayClientPrincipal, {
              userId,
              token: "test-token",
            }),
        }),
      ),
    );
    return Effect.gen(function* () {
      const app = yield* Effect.acquireRelease(
        Effect.sync(() =>
          HttpRouter.toWebHandler(
            HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.client)).pipe(
              Layer.provide(layerHandlers),
              Layer.provide(HttpServer.layerServices),
            ),
            { disableLogger: true },
          ),
        ),
        (app) => Effect.promise(() => app.dispose()),
      );
      const response = yield* Effect.promise(() =>
        app.handler(
          new Request("https://relay.example.test/v1/client/t3chat-link", {
            headers: { authorization: "Bearer test-token" },
          }),
        ),
      );
      expect(response.status).toBe(200);
      return (yield* Effect.promise(() => response.json())) as Record<string, unknown>;
    }).pipe(Effect.scoped);
  };

  it.effect("emits unlimitedTunnels only for an allowlisted authenticated user", () =>
    Effect.gen(function* () {
      expect(yield* responseFor(true)).toMatchObject({ unlimitedTunnels: true });
      expect(yield* responseFor(false)).not.toHaveProperty("unlimitedTunnels");
    }),
  );
});

describe("Cloudflare rate-limit retry hint", () => {
  const provisioningFailed = (cause?: unknown) =>
    new ManagedEndpointProvider.ManagedEndpointProvisioningFailed({
      userId: "user-1",
      environmentId: "env-1",
      stage: "ensure-tunnel",
      ...(cause === undefined
        ? {}
        : {
            cause: new ManagedEndpointProvider.ManagedEndpointTunnelClientError({
              operation: "list",
              cause,
            }),
          }),
    });

  const linkResponse = (failure: ManagedEndpointProvider.ManagedEndpointProvisioningFailed) => {
    const layerHandlers = RelayHttpApi.layerClientApi.pipe(
      HttpRouter.provideRequest(
        Layer.mergeAll(
          Layer.mock(EnvironmentCredentials.EnvironmentCredentials, {}),
          Layer.mock(EnvironmentLinks.EnvironmentLinks, {}),
          Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {}),
          Layer.mock(RelayDb.RelayTransactions, {}),
          Layer.mock(HookInbox.HookInbox, {}),
        ),
      ),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(RelayConfiguration.RelayConfiguration, relaySettings),
          NodeCryptoLayer.layer,
          Layer.mock(RelayTokens.RelayTokens, { resolveDpopAccessTokenScopes: () => null }),
          Layer.mock(EnvironmentLinker.EnvironmentLinker, { link: () => Effect.fail(failure) }),
          Layer.mock(EnvironmentLinks.EnvironmentLinks, {}),
          Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {}),
          Layer.mock(Devices.Devices, {}),
          Layer.mock(T3ChatAccounts.T3ChatAccounts, { available: false }),
          Layer.mock(ManagedTunnelLimits.ManagedTunnelLimits, { isUnlimited: () => false }),
          Layer.mock(HostRequests.HostRequests, {}),
        ),
      ),
      Layer.provideMerge(
        Layer.succeed(RelayClientAuth, {
          clientBearer: (effect) =>
            Effect.provideService(effect, RelayClientPrincipal, {
              userId: "user-1",
              token: "test-token",
            }),
        }),
      ),
    );
    return Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(
          HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.client)).pipe(
            Layer.provide(layerHandlers),
            Layer.provide(HttpServer.layerServices),
          ),
          { disableLogger: true },
        ),
      ),
      (app) => Effect.promise(() => app.dispose()),
    ).pipe(
      Effect.flatMap((app) =>
        Effect.promise(() =>
          app.handler(
            new Request("https://relay.example.test/v1/client/environment-links", {
              method: "POST",
              headers: { authorization: "Bearer test-token", "content-type": "application/json" },
              body: JSON.stringify({
                proof: "signed-proof",
                notificationsEnabled: true,
                liveActivitiesEnabled: true,
                managedTunnelsEnabled: true,
              }),
            }),
          ),
        ),
      ),
    );
  };

  it.effect("tells a link refused during a Cloudflare pause when to retry", () =>
    Effect.gen(function* () {
      const paused = yield* linkResponse(
        provisioningFailed(
          new ManagedEndpointProvider.CloudflareApiPaused({ retryAfterMillis: 24_100 }),
        ),
      );
      expect(paused.status).toBe(503);
      expect(paused.headers.get("retry-after")).toBe("25");

      const other = yield* linkResponse(provisioningFailed());
      expect(other.status).toBe(503);
      expect(other.headers.get("retry-after")).toBeNull();
    }).pipe(Effect.scoped),
  );
});

describe("relay client authentication", () => {
  it.effect("preserves the existing Clerk session JWT path", () =>
    Effect.gen(function* () {
      clerkTokens.session = { sub: "user_session", aud: relaySettings.clerkJwtAudience };
      const identity = yield* IdentityProvider.IdentityProvider;
      expect(yield* verifyRelayClientBearerToken(relaySettings, identity, "session-token")).toEqual(
        {
          sub: "user_session",
          mode: "clerk_session_bearer",
        },
      );
    }).pipe(Effect.provide(layerClerk), Effect.ensuring(resetClerkTokens)),
  );

  it.effect("falls back to Clerk OAuth token verification for the headless CLI", () =>
    Effect.gen(function* () {
      clerkTokens.oauthUserId = "user_oauth";
      const identity = yield* IdentityProvider.IdentityProvider;
      expect(yield* verifyRelayClientBearerToken(relaySettings, identity, "oauth-token")).toEqual({
        sub: "user_oauth",
        mode: "clerk_oauth_bearer",
      });
    }).pipe(Effect.provide(layerClerk), Effect.ensuring(resetClerkTokens)),
  );
});

describe("relay DPoP token exchange", () => {
  const requestedScope = `${RelayEnvironmentConnectScope} ${RelayEnvironmentStatusScope}`;

  const exchange = (input?: {
    readonly subjectToken?: string;
    readonly resource?: string;
    readonly scope?: string;
    readonly clientId?: "t3-mobile" | "t3-web";
    readonly proof?: string;
    readonly identity?: Layer.Layer<IdentityProvider.IdentityProvider>;
  }) => {
    const issued: Array<Parameters<RelayTokens.RelayTokens["Service"]["issueDpopAccessToken"]>[0]> =
      [];
    const replay = Layer.mock(DpopProofs.DpopProofReplay, {
      verify: () => Effect.die("unused DPoP verify"),
      spend: () => Effect.void,
      verifyAndConsume: ({ proof }) => {
        if (proof === "bad-proof") {
          return Effect.fail(new DpopProofs.DpopProofRejected({ code: "invalid_proof" }));
        }
        if (proof === "replayed-proof") {
          return Effect.fail(new DpopProofs.DpopProofRejected({ code: "replayed" }));
        }
        return Effect.succeed("proof-key-thumbprint");
      },
    });
    const tokens = Layer.mock(RelayTokens.RelayTokens, {
      resolveDpopAccessTokenScopes: ({ clientId, scope }) => {
        const scopes = scope.split(" ");
        const allowedScopes =
          clientId === "t3-mobile"
            ? new Set<RelayDpopAccessTokenScope>([
                RelayEnvironmentConnectScope,
                RelayEnvironmentStatusScope,
                RelayMobileRegistrationScope,
              ])
            : clientId === "t3-web"
              ? new Set<RelayDpopAccessTokenScope>([
                  RelayEnvironmentConnectScope,
                  RelayEnvironmentStatusScope,
                ])
              : null;
        if (
          allowedScopes === null ||
          scopes.some((entry) => !allowedScopes.has(entry as RelayDpopAccessTokenScope))
        ) {
          return null;
        }
        return scopes as ReadonlyArray<RelayDpopAccessTokenScope>;
      },
      issueDpopAccessToken: (request) =>
        Effect.sync(() => {
          issued.push(request);
          return "issued-dpop-token";
        }),
    });

    return Effect.gen(function* () {
      const app = yield* Effect.acquireRelease(
        Effect.sync(() =>
          HttpRouter.toWebHandler(
            HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.token)).pipe(
              Layer.provide(RelayHttpApi.layerTokenApi),
              Layer.provide([
                RelayConfiguration.layer(relaySettings),
                input?.identity ?? layerClerk,
                replay,
                tokens,
                NodeCryptoLayer.layer,
              ]),
              Layer.provide(HttpServer.layerServices),
            ),
            { disableLogger: true },
          ),
        ),
        (app) => Effect.promise(() => app.dispose()),
      );
      const response = yield* Effect.promise(() =>
        app.handler(
          new Request(`${relaySettings.relayIssuer}/v1/client/dpop-token`, {
            method: "POST",
            headers: {
              "content-type": "application/x-www-form-urlencoded",
              dpop: input?.proof ?? "valid-proof",
            },
            body: new URLSearchParams({
              grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
              subject_token: input?.subjectToken ?? "subject-token",
              subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
              requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
              resource: input?.resource ?? relaySettings.relayIssuer,
              scope: input?.scope ?? requestedScope,
              client_id: input?.clientId ?? "t3-web",
            }),
          }),
        ),
      );
      return { response, issued };
    }).pipe(Effect.scoped);
  };

  it.effect("accepts a Clerk session JWT and binds the issued token to its DPoP key", () =>
    Effect.gen(function* () {
      clerkTokens.session = { sub: "user_session", aud: relaySettings.clerkJwtAudience };

      const { response, issued } = yield* exchange();
      expect(response.status).toBe(200);
      expect(yield* Effect.promise(() => response.json())).toMatchObject({
        access_token: "issued-dpop-token",
        token_type: "DPoP",
        scope: requestedScope,
      });
      expect(issued).toHaveLength(1);
      expect(issued[0]).toMatchObject({
        userId: "user_session",
        proofKeyThumbprint: "proof-key-thumbprint",
        clientId: "t3-web",
        scopes: [RelayEnvironmentConnectScope, RelayEnvironmentStatusScope],
      });
    }).pipe(Effect.ensuring(resetClerkTokens)),
  );

  it.effect("rejects a Clerk session JWT without the relay audience", () =>
    Effect.gen(function* () {
      clerkTokens.session = { sub: "user_session", aud: "another-audience" };

      const { response, issued } = yield* exchange();
      expect(response.status).toBe(401);
      expect(issued).toHaveLength(0);
    }).pipe(Effect.ensuring(resetClerkTokens)),
  );

  it.effect("accepts the configured Clerk OAuth client and preserves its verified user", () =>
    Effect.gen(function* () {
      const { response, issued } = yield* exchange({
        subjectToken: "oat_connect",
        identity: layerClerkOAuth(relaySettings, CONNECT_OAUTH_TOKEN),
      });
      expect(response.status).toBe(200);
      expect(issued).toHaveLength(1);
      expect(issued[0]).toMatchObject({
        userId: "user_oauth",
        proofKeyThumbprint: "proof-key-thumbprint",
        clientId: "t3-web",
        scopes: [RelayEnvironmentConnectScope, RelayEnvironmentStatusScope],
      });
    }),
  );

  it.effect("rejects Clerk OAuth exchange when the configured OAuth client is missing", () =>
    Effect.gen(function* () {
      const { clerkCliOAuthClientId: _, ...settingsWithoutOAuthClientId } = relaySettings;
      for (const clerkCliOAuthClientId of [undefined, ""]) {
        const settings =
          clerkCliOAuthClientId === undefined
            ? settingsWithoutOAuthClientId
            : { ...relaySettings, clerkCliOAuthClientId };
        for (const verified of [
          CONNECT_OAUTH_TOKEN,
          { ...CONNECT_OAUTH_TOKEN, client_id: clerkCliOAuthClientId },
        ]) {
          const { response, issued } = yield* exchange({
            subjectToken: "oat_connect",
            identity: layerClerkOAuth(settings, verified),
          });
          expect(response.status).toBe(401);
          expect(issued).toHaveLength(0);
        }
      }
    }),
  );

  it.effect("does not let Clerk OAuth tokens select mobile client scopes", () =>
    Effect.gen(function* () {
      clerkTokens.oauthUserId = "user_oauth";
      const { response, issued } = yield* exchange({
        subjectToken: "oauth-token",
        clientId: "t3-mobile",
        scope: RelayMobileRegistrationScope,
      });
      expect(response.status).toBe(401);
      expect(issued).toHaveLength(0);
    }).pipe(Effect.ensuring(resetClerkTokens)),
  );

  it.effect("rejects invalid, wrong-client, and under-scoped OAuth tokens", () =>
    Effect.gen(function* () {
      for (const verified of [
        undefined,
        { ...CONNECT_OAUTH_TOKEN, client_id: "oauth_client_unrelated" },
        {
          ...CONNECT_OAUTH_TOKEN,
          scopes: CONNECT_OAUTH_SCOPES.filter((scope) => scope !== "email"),
        },
      ]) {
        const { response, issued } = yield* exchange({
          subjectToken: "oat_connect",
          identity: layerClerkOAuth(relaySettings, verified),
        });
        expect(response.status).toBe(401);
        expect(issued).toHaveLength(0);
      }
    }),
  );

  it.effect("rejects a token Clerk verifies as neither a session nor an OAuth token", () =>
    Effect.gen(function* () {
      const { response, issued } = yield* exchange();
      expect(response.status).toBe(401);
      expect(issued).toHaveLength(0);
    }),
  );

  it.effect("rejects a mismatched resource, disallowed scope, and bad or replayed DPoP proof", () =>
    Effect.gen(function* () {
      for (const rejected of [
        { resource: "https://other.example.test" },
        { scope: "mobile:registration" },
        { proof: "bad-proof" },
        { proof: "replayed-proof" },
      ]) {
        clerkTokens.session = { sub: "user_session", aud: relaySettings.clerkJwtAudience };
        const { response, issued } = yield* exchange(rejected);
        expect(response.status).toBe(401);
        expect(issued).toHaveLength(0);
      }
    }).pipe(Effect.ensuring(resetClerkTokens)),
  );
});

describe("relay environment authentication", () => {
  it.effect("preserves credential lookup persistence failures as internal errors", () => {
    const failure = new EnvironmentCredentials.EnvironmentCredentialAuthenticatePersistenceError({
      stage: "lookup-credential",
      cause: "database unavailable",
    });
    const credentials: EnvironmentCredentials.EnvironmentCredentials["Service"] = {
      create: () => Effect.die("unused create"),
      authenticate: () => Effect.fail(failure),
      revokeForEnvironmentPublicKey: () => Effect.die("unused revoke"),
      pruneRevoked: Effect.die("unused pruneRevoked"),
    };

    return Effect.gen(function* () {
      const auth = yield* RelayEnvironmentAuth;
      const error = yield* Effect.flip(
        auth.environmentBearer(Effect.succeed(HttpServerResponse.empty()), {
          credential: Redacted.make("environment-credential"),
          endpoint: {} as never,
          group: {} as never,
        }),
      );

      expect(Predicate.isTagged(error, "RelayInternalError")).toBe(true);
      if (Predicate.isTagged(error, "RelayInternalError")) {
        expect(error.reason).toBe("persistence_failed");
      }
    }).pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(new Request("https://relay.test/v1/server/link")),
      ),
      Effect.provideService(HttpServerRequest.ParsedSearchParams, {}),
      Effect.provideService(HttpRouter.RouteContext, {
        params: {},
        route: {} as never,
      }),
      Effect.provide(
        RelayHttpApi.layerEnvironmentAuth.pipe(
          Layer.provide(Layer.succeed(EnvironmentCredentials.EnvironmentCredentials, credentials)),
        ),
      ),
      Effect.scoped,
    );
  });
});

function layerRelayUnlinkTest(input?: {
  readonly withTransaction?: RelayDb.RelayTransactions["Service"]["withTransaction"];
  readonly getForUser?: EnvironmentLinks.EnvironmentLinks["Service"]["getForUser"];
  readonly revokeForUser?: EnvironmentLinks.EnvironmentLinks["Service"]["revokeForUser"];
  readonly revokeCredential?: EnvironmentCredentials.EnvironmentCredentials["Service"]["revokeForEnvironmentPublicKey"];
  readonly prepareDeprovision?: ManagedEndpointProvider.ManagedEndpointProvider["Service"]["prepareDeprovision"];
  readonly deprovision?: ManagedEndpointProvider.ManagedEndpointProvider["Service"]["deprovision"];
  readonly provision?: ManagedEndpointProvider.ManagedEndpointProvider["Service"]["provision"];
  readonly reconcileOrigin?: ManagedEndpointProvider.ManagedEndpointProvider["Service"]["reconcileOrigin"];
  readonly release?: ManagedEndpointProvider.ManagedEndpointProvider["Service"]["release"];
  readonly releaseWithOutcome?: ManagedEndpointProvider.ManagedEndpointProvider["Service"]["releaseWithOutcome"];
  readonly clearInbox?: HookInbox.HookInbox["Service"]["clear"];
}) {
  return Layer.mergeAll(
    Layer.mock(HookInbox.HookInbox, {
      clear: input?.clearInbox ?? (() => Effect.void),
    }),
    Layer.succeed(
      RelayDb.RelayTransactions,
      RelayDb.RelayTransactions.of({
        withTransaction: input?.withTransaction ?? ((effect) => effect),
      }),
    ),
    Layer.succeed(
      EnvironmentLinks.EnvironmentLinks,
      EnvironmentLinks.EnvironmentLinks.of({
        upsert: () => Effect.die("unused upsert"),
        listDeliveryPreferences: () => Effect.die("unused listDeliveryPreferences"),
        listForUser: () => Effect.die("unused listForUser"),
        getForUser: input?.getForUser ?? (() => Effect.succeed(null)),
        getWithAllocationForUser: () => Effect.die("unused getWithAllocationForUser"),
        findActiveManagedForEnvironment: () => Effect.die("unused findActiveManagedForEnvironment"),
        updateLiveActivityPreference: () =>
          Effect.die("unexpected Live Activity preference update"),
        setHoldWebhooksWhileOffline: () => Effect.die("unused setHoldWebhooksWhileOffline"),
        revokeForUser: input?.revokeForUser ?? (() => Effect.succeed(false)),
        pruneRevoked: Effect.die("unused pruneRevoked"),
      }),
    ),
    Layer.succeed(
      EnvironmentCredentials.EnvironmentCredentials,
      EnvironmentCredentials.EnvironmentCredentials.of({
        create: () => Effect.die("unused create"),
        authenticate: () => Effect.die("unused authenticate"),
        revokeForEnvironmentPublicKey: input?.revokeCredential ?? (() => Effect.succeed(false)),
        pruneRevoked: Effect.die("unused pruneRevoked"),
      }),
    ),
    Layer.succeed(
      ManagedEndpointProvider.ManagedEndpointProvider,
      ManagedEndpointProvider.ManagedEndpointProvider.of({
        provision: input?.provision ?? (() => Effect.die("unused provision")),
        reconcileOrigin: input?.reconcileOrigin ?? (() => Effect.succeed("ready")),
        prepareDeprovision: input?.prepareDeprovision ?? (() => Effect.succeed(null)),
        deprovision: input?.deprovision ?? (() => Effect.succeed(true)),
        release: input?.release ?? (() => Effect.die("unused release")),
        releaseWithOutcome:
          input?.releaseWithOutcome ?? (() => Effect.die("unused releaseWithOutcome")),
      }),
    ),
  );
}

const linkedEnvironmentRecord = {
  environmentId: EnvironmentId.make("environment-1"),
  label: "Environment 1",
  endpoint: {
    httpBaseUrl: "https://environment-1.example.test/",
    wsBaseUrl: "wss://environment-1.example.test/ws",
    providerKind: "cloudflare_tunnel",
  },
  environmentPublicKey: "public-key",
  linkedAt: "2026-07-28T00:00:00.000Z",
} as const;

describe("relay managed tunnel recovery", () => {
  it.effect("binds recovery requests to the host, cloud user, and T3 service origin", () =>
    Effect.gen(function* () {
      const keyPair = NodeCrypto.generateKeyPairSync("ed25519", {
        privateKeyEncoding: { format: "pem", type: "pkcs8" },
        publicKeyEncoding: { format: "pem", type: "spki" },
      });
      const now = yield* DateTime.now;
      const issuedAt = Math.floor(now.epochMilliseconds / 1_000);
      const proof = yield* signRelayJwt({
        privateKey: keyPair.privateKey,
        typ: RELAY_MANAGED_TUNNEL_RECOVERY_TYP,
        payload: {
          iss: "t3-env:environment-1",
          aud: "https://relay.example.test",
          sub: "environment-1",
          jti: "recovery-proof",
          iat: issuedAt,
          exp: issuedAt + 60,
          action: "recover",
          environmentId: "environment-1",
          cloudUserId: "user-1",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        },
      });
      const request = {
        action: "recover" as const,
        proof,
        userId: "user-1",
        environmentId: "environment-1",
        environmentPublicKey: keyPair.publicKey,
        origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
      };

      yield* verifyEnvironmentTunnelRecoveryProof(request);

      const wrongOwner = yield* Effect.flip(
        verifyEnvironmentTunnelRecoveryProof({ ...request, userId: "user-2" }),
      );
      expect(wrongOwner).toMatchObject({ _tag: "Unauthorized" });

      const wrongOrigin = yield* Effect.flip(
        verifyEnvironmentTunnelRecoveryProof({
          ...request,
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 5432 },
        }),
      );
      expect(wrongOrigin).toMatchObject({ _tag: "Unauthorized" });

      const wrongAction = yield* Effect.flip(
        verifyEnvironmentTunnelRecoveryProof({
          action: "register",
          proof,
          userId: "user-1",
          environmentId: "environment-1",
          environmentPublicKey: keyPair.publicKey,
          tunnelId: "existing-tunnel",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        }),
      );
      expect(wrongAction).toMatchObject({ _tag: "Unauthorized" });
    }).pipe(
      Effect.provideService(RelayConfiguration.RelayConfiguration, relaySettings),
      Effect.provide(NodeCryptoLayer.layerSignature),
    ),
  );

  it.effect("rejects a signed registration proof for a different origin", () =>
    Effect.gen(function* () {
      const keyPair = NodeCrypto.generateKeyPairSync("ed25519", {
        privateKeyEncoding: { format: "pem", type: "pkcs8" },
        publicKeyEncoding: { format: "pem", type: "spki" },
      });
      const now = yield* DateTime.now;
      const issuedAt = Math.floor(now.epochMilliseconds / 1_000);
      const proof = yield* signRelayJwt({
        privateKey: keyPair.privateKey,
        typ: RELAY_MANAGED_TUNNEL_RECOVERY_TYP,
        payload: {
          iss: "t3-env:environment-1",
          aud: "https://relay.example.test",
          sub: "environment-1",
          jti: "registration-origin-proof",
          iat: issuedAt,
          exp: issuedAt + 60,
          action: "register",
          environmentId: "environment-1",
          cloudUserId: "user-1",
          tunnelId: "existing-tunnel",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        },
      });

      const error = yield* Effect.flip(
        verifyEnvironmentTunnelRecoveryProof({
          action: "register",
          proof,
          userId: "user-1",
          environmentId: "environment-1",
          environmentPublicKey: keyPair.publicKey,
          tunnelId: "existing-tunnel",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 5432 },
        }),
      );

      expect(error).toMatchObject({ _tag: "Unauthorized" });
    }).pipe(
      Effect.provideService(RelayConfiguration.RelayConfiguration, relaySettings),
      Effect.provide(NodeCryptoLayer.layerSignature),
    ),
  );

  it.effect("registers recovery for an existing tunnel without provisioning it", () => {
    let recoveryEnabledFor: {
      readonly userId: string;
      readonly environmentId: string;
      readonly tunnelId: string;
      readonly environmentPublicKey: string;
      readonly origin: { readonly localHttpHost: string; readonly localHttpPort: number };
    } | null = null;

    return Effect.gen(function* () {
      expect(
        yield* registerEnvironmentTunnelRecovery({
          userId: "user-1",
          environmentId: "environment-1",
          environmentPublicKey: "public-key",
          tunnelId: "existing-tunnel",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        }),
      ).toEqual({ status: "ready" });
      expect(recoveryEnabledFor).toEqual({
        userId: "user-1",
        environmentId: "environment-1",
        tunnelId: "existing-tunnel",
        environmentPublicKey: "public-key",
        origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
      });
    }).pipe(
      Effect.provide(
        Layer.merge(
          layerRelayUnlinkTest({
            getForUser: () => Effect.succeed(linkedEnvironmentRecord),
            provision: () => Effect.die("registration must not provision a tunnel"),
          }),
          Layer.mock(ManagedEndpointAllocations.ManagedEndpointAllocations)({
            enableRecovery: (input) =>
              Effect.sync(() => {
                recoveryEnabledFor = input;
                return true;
              }),
          }),
        ),
      ),
    );
  });

  it.effect("requests recovery without enabling a stale tunnel", () => {
    let recoveryEnabled = false;

    return Effect.gen(function* () {
      expect(
        yield* registerEnvironmentTunnelRecovery({
          userId: "user-1",
          environmentId: "environment-1",
          environmentPublicKey: "public-key",
          tunnelId: "deleted-tunnel",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        }),
      ).toEqual({ status: "recovery_required" });
      expect(recoveryEnabled).toBe(false);
    }).pipe(
      Effect.provide(
        Layer.merge(
          layerRelayUnlinkTest({
            getForUser: () => Effect.succeed(linkedEnvironmentRecord),
            reconcileOrigin: () => Effect.succeed("recovery_required"),
          }),
          Layer.mock(ManagedEndpointAllocations.ManagedEndpointAllocations)({
            enableRecovery: () =>
              Effect.sync(() => {
                recoveryEnabled = true;
                return true;
              }),
          }),
        ),
      ),
    );
  });

  it.effect("rejects recovery registration for a different environment key", () => {
    let recoveryEnabled = false;

    return Effect.gen(function* () {
      const error = yield* Effect.flip(
        registerEnvironmentTunnelRecovery({
          userId: "user-1",
          environmentId: "environment-1",
          environmentPublicKey: "different-public-key",
          tunnelId: "existing-tunnel",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        }),
      );

      expect(error).toMatchObject({ _tag: "Unauthorized" });
      expect(recoveryEnabled).toBe(false);
    }).pipe(
      Effect.provide(
        Layer.merge(
          layerRelayUnlinkTest({
            getForUser: () => Effect.succeed(linkedEnvironmentRecord),
          }),
          Layer.mock(ManagedEndpointAllocations.ManagedEndpointAllocations)({
            enableRecovery: () =>
              Effect.sync(() => {
                recoveryEnabled = true;
                return true;
              }),
          }),
        ),
      ),
    );
  });

  it.effect("recovers a linked environment and marks its tunnel as recoverable", () => {
    let recoveryEnabledFor: {
      readonly userId: string;
      readonly environmentId: string;
      readonly tunnelId: string;
      readonly environmentPublicKey: string;
    } | null = null;
    const runtime = {
      providerKind: "cloudflare_tunnel" as const,
      connectorToken: "replacement-token",
      tunnelId: "replacement-tunnel",
    };

    return Effect.gen(function* () {
      expect(
        yield* recoverEnvironmentTunnelRecord({
          dnsMissing: false,
          userId: "user-1",
          environmentId: "environment-1",
          environmentPublicKey: "public-key",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        }),
      ).toEqual({
        endpoint: linkedEnvironmentRecord.endpoint,
        endpointRuntime: runtime,
      });
      expect(recoveryEnabledFor).toEqual({
        userId: "user-1",
        environmentId: "environment-1",
        tunnelId: "replacement-tunnel",
        environmentPublicKey: "public-key",
        origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
      });
    }).pipe(
      Effect.provide(
        Layer.merge(
          layerRelayUnlinkTest({
            getForUser: () => Effect.succeed(linkedEnvironmentRecord),
            provision: () =>
              Effect.succeed({
                endpoint: linkedEnvironmentRecord.endpoint,
                runtime,
              }),
          }),
          Layer.mock(ManagedEndpointAllocations.ManagedEndpointAllocations)({
            enableRecovery: (input) =>
              Effect.sync(() => {
                recoveryEnabledFor = input;
                return true;
              }),
          }),
        ),
      ),
    );
  });

  it.effect("rejects a credential from a different environment owner", () => {
    let provisioned = false;

    return Effect.gen(function* () {
      const error = yield* Effect.flip(
        recoverEnvironmentTunnelRecord({
          dnsMissing: false,
          userId: "user-1",
          environmentId: "environment-1",
          environmentPublicKey: "different-public-key",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        }),
      );
      expect(error).toMatchObject({ _tag: "Unauthorized" });
      expect(provisioned).toBe(false);
    }).pipe(
      Effect.provide(
        Layer.merge(
          layerRelayUnlinkTest({
            getForUser: () => Effect.succeed(linkedEnvironmentRecord),
            provision: () =>
              Effect.sync(() => {
                provisioned = true;
                return {
                  endpoint: linkedEnvironmentRecord.endpoint,
                  runtime: { providerKind: "cloudflare_tunnel", connectorToken: "token" },
                };
              }),
          }),
          Layer.mock(ManagedEndpointAllocations.ManagedEndpointAllocations)({
            enableRecovery: () => Effect.die("unused"),
          }),
        ),
      ),
    );
  });
});

describe("relay environment unlink", () => {
  it.effect(
    "drops the unlinked endpoint's held webhooks, even if clearing or teardown fails",
    () => {
      const cleared: Array<string> = [];
      const endpointKey = "0123456789abcdef";
      const unlink = (clearFails: boolean, teardownFails = false) =>
        unlinkEnvironmentRecord({
          userId: "user-1",
          environmentId: "environment-1",
          managedEndpointNamespace: "dev",
        }).pipe(
          Effect.provide(
            layerRelayUnlinkTest({
              getForUser: () => Effect.succeed(linkedEnvironmentRecord),
              revokeForUser: () => Effect.succeed(true),
              prepareDeprovision: () =>
                Effect.succeed({
                  userId: "user-1",
                  environmentId: "environment-1",
                  hostname: "dev-0123456789abcdef.example.test",
                  tunnelId: "tunnel-1",
                  tunnelName: `t3coderelay-managedendpoint-dev-${endpointKey}`,
                  dnsRecordId: "dns-1",
                  readyAt: "2026-07-28T00:00:00.000Z",
                  tunnelReleasedAt: null,
                  connectorToken: null,
                  origin: null,
                  updatedAt: "2026-07-28T00:00:00.000Z",
                  generation: 1,
                }),
              clearInbox: (input) =>
                clearFails
                  ? Effect.fail(
                      new HookInbox.HookInboxError({
                        operation: "clear",
                        endpointKey: input.endpointKey,
                        cause: new Error("unavailable"),
                      }),
                    )
                  : Effect.sync(() => void cleared.push(input.endpointKey)),
              ...(teardownFails
                ? {
                    deprovision: (input) =>
                      Effect.fail(
                        new ManagedEndpointProvider.ManagedEndpointDeprovisioningFailed({
                          userId: input.userId,
                          environmentId: input.environmentId,
                          stage: "delete-tunnel",
                          cause: new Error("unavailable"),
                        }),
                      ),
                  }
                : {}),
            }),
          ),
        );
      return Effect.gen(function* () {
        expect(yield* unlink(false)).toBe(true);
        expect(cleared).toEqual([endpointKey]);
        expect(yield* unlink(true)).toBe(true);
        // A later link under another key shares the inbox, so it is emptied before teardown can fail.
        yield* unlink(false, true).pipe(Effect.flip);
        expect(cleared).toEqual([endpointKey, endpointKey]);
      });
    },
  );

  it.effect("commits database revocation before deprovisioning the managed endpoint", () => {
    const calls: Array<string> = [];
    const deprovisionTarget = {
      userId: "user-1",
      environmentId: "environment-1",
      hostname: "environment-1.example.test",
      tunnelId: "tunnel-1",
      tunnelName: "environment-1-tunnel",
      dnsRecordId: "dns-1",
      readyAt: "2026-07-28T00:00:00.000Z",
      origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
      updatedAt: "generation-before-unlink",
      generation: 1,
      tunnelReleasedAt: null,
      connectorToken: null,
    } satisfies ManagedEndpointProvider.ManagedEndpointDeprovisionTarget;

    return Effect.gen(function* () {
      expect(
        yield* unlinkEnvironmentRecord({
          userId: "user-1",
          environmentId: "environment-1",
        }),
      ).toBe(true);
      expect(calls).toEqual([
        "prepare",
        "lookup",
        "transaction",
        "link",
        "credential",
        "prepare",
        "deprovision",
      ]);
    }).pipe(
      Effect.provide(
        layerRelayUnlinkTest({
          withTransaction: (effect) => {
            calls.push("transaction");
            return effect;
          },
          getForUser: () =>
            Effect.sync(() => {
              calls.push("lookup");
              return linkedEnvironmentRecord;
            }),
          revokeForUser: () =>
            Effect.sync(() => {
              calls.push("link");
              return true;
            }),
          revokeCredential: () =>
            Effect.sync(() => {
              calls.push("credential");
              return true;
            }),
          prepareDeprovision: () =>
            Effect.sync(() => {
              calls.push("prepare");
              return deprovisionTarget;
            }),
          deprovision: (request) =>
            Effect.sync(() => {
              expect(request.target).toBe(deprovisionTarget);
              calls.push("deprovision");
              return true;
            }),
        }),
      ),
    );
  });

  it.effect("does not deprovision when database revocation fails", () => {
    const calls: Array<string> = [];
    const failure = new EnvironmentCredentials.EnvironmentCredentialRevokePersistenceError({
      environmentId: "environment-1",
      cause: "database unavailable",
    });

    return Effect.gen(function* () {
      expect(
        yield* Effect.flip(
          unlinkEnvironmentRecord({
            userId: "user-1",
            environmentId: "environment-1",
          }),
        ),
      ).toBe(failure);
      expect(calls).toEqual(["prepare", "transaction", "link", "credential"]);
    }).pipe(
      Effect.provide(
        layerRelayUnlinkTest({
          withTransaction: (effect) => {
            calls.push("transaction");
            return effect;
          },
          getForUser: () => Effect.succeed(linkedEnvironmentRecord),
          revokeForUser: () =>
            Effect.sync(() => {
              calls.push("link");
              return true;
            }),
          revokeCredential: () =>
            Effect.sync(() => {
              calls.push("credential");
            }).pipe(Effect.andThen(Effect.fail(failure))),
          prepareDeprovision: () =>
            Effect.sync(() => {
              calls.push("prepare");
              return null;
            }),
          deprovision: () =>
            Effect.sync(() => {
              calls.push("deprovision");
              return true;
            }),
        }),
      ),
    );
  });

  it.effect("retries deprovisioning after the link is already revoked", () => {
    const calls: Array<string> = [];
    return Effect.gen(function* () {
      expect(
        yield* unlinkEnvironmentRecord({
          userId: "user-1",
          environmentId: "environment-1",
        }),
      ).toBe(false);
      expect(calls).toEqual(["prepare", "deprovision"]);
    }).pipe(
      Effect.provide(
        layerRelayUnlinkTest({
          prepareDeprovision: () =>
            Effect.sync(() => {
              calls.push("prepare");
              return null;
            }),
          deprovision: () =>
            Effect.sync(() => {
              calls.push("deprovision");
              return true;
            }),
        }),
      ),
    );
  });

  it.effect("retries unlink cleanup when a concurrent tunnel release wins the first claim", () => {
    let lookups = 0;
    const targets: Array<ManagedEndpointProvider.ManagedEndpointDeprovisionTarget | undefined> = [];
    const target = {
      userId: "user-1",
      environmentId: "environment-1",
      hostname: "environment-1.example.test",
      tunnelId: "tunnel-1",
      tunnelName: "environment-1-tunnel",
      dnsRecordId: "dns-1",
      readyAt: "2026-07-28T00:00:00.000Z",
      origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
      updatedAt: "original-generation",
      generation: 1,
      tunnelReleasedAt: null,
      connectorToken: null,
    } satisfies ManagedEndpointProvider.ManagedEndpointDeprovisionTarget;

    return Effect.gen(function* () {
      expect(
        yield* unlinkEnvironmentRecord({
          userId: "user-1",
          environmentId: "environment-1",
        }),
      ).toBe(true);
      expect(targets).toEqual([target, target]);
    }).pipe(
      Effect.provide(
        layerRelayUnlinkTest({
          getForUser: () => Effect.sync(() => (++lookups === 1 ? linkedEnvironmentRecord : null)),
          revokeForUser: () => Effect.succeed(true),
          prepareDeprovision: () => Effect.succeed(target),
          deprovision: ({ target: captured }) =>
            Effect.sync(() => {
              targets.push(captured ?? undefined);
              return targets.length > 1;
            }),
        }),
      ),
    );
  });
});

describe("relay request tracing", () => {
  it.effect(
    "does not parent endpoint spans to an ambient parent captured while building handlers",
    () =>
      Effect.gen(function* () {
        const spans: Array<Tracer.NativeSpan> = [];
        const tracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            spans.push(span);
            return span;
          },
        });
        const ambientParent = Tracer.externalSpan({
          traceId: "00000000000000000000000000000001",
          spanId: "0000000000000001",
          sampled: true,
        });
        const endpoint = yield* withoutCapturedParentSpan(
          Effect.context<never>().pipe(
            Effect.map((capturedContext: Context.Context<never>) =>
              Effect.succeed(HttpServerResponse.empty({ status: 204 })).pipe(
                Effect.withSpan("relay.test.endpoint"),
                Effect.provideContext(capturedContext),
              ),
            ),
          ),
        ).pipe(Effect.provideService(Tracer.ParentSpan, ambientParent));
        const request = HttpServerRequest.fromWeb(
          new Request("https://relay.test/v1/mobile/devices?client=mobile", {
            method: "POST",
            headers: {
              authorization: "Bearer secret",
              dpop: "signed-proof",
            },
          }),
        );

        yield* traceRelayHttpRequestWith(endpoint, Layer.succeed(Tracer.Tracer, tracer)).pipe(
          Effect.provideService(HttpServerRequest.HttpServerRequest, request),
        );

        expect(spans.map((span) => span.name)).toEqual(["POST", "relay.test.endpoint"]);
        expect(spans[0]?.kind).toBe("server");
        expect(spans[0]?.attributes.get("url.path")).toBe("/v1/mobile/devices");
        expect(spans[0]?.attributes.get("http.response.status_code")).toBe(204);
        expect(spans[0]?.attributes.get("http.request.header.authorization")).toBeUndefined();
        expect(spans[0]?.attributes.get("http.request.header.dpop")).toBeUndefined();
        expect(Option.isNone(spans[0]!.parent)).toBe(true);
        expect(Option.getOrUndefined(spans[1]!.parent)?.spanId).toBe(spans[0]?.spanId);
      }),
  );

  it.effect("keeps the caller's address and user agent out of spans but not the route", () =>
    Effect.gen(function* () {
      const spans: Array<Tracer.NativeSpan> = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      const seen: Array<{ remoteAddress: string | undefined; userAgent: string | undefined }> = [];
      const endpoint = Effect.gen(function* () {
        const routed = yield* HttpServerRequest.HttpServerRequest;
        seen.push({
          remoteAddress: Option.getOrUndefined(routed.remoteAddress),
          userAgent: routed.headers["user-agent"],
        });
        return HttpServerResponse.empty({ status: 204 });
      });
      const request = HttpServerRequest.fromWeb(
        new Request("https://relay.test/v1/mobile/devices", {
          method: "POST",
          headers: { "user-agent": "T3Code/2.3.0 iPhone" },
        }),
      ).modify({ remoteAddress: Option.some("203.0.113.9") });

      yield* traceRelayHttpRequestWith(endpoint, Layer.succeed(Tracer.Tracer, tracer)).pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, request),
      );

      expect(spans[0]?.attributes.get("client.address")).toBeUndefined();
      expect(spans[0]?.attributes.get("user_agent.original")).toBeUndefined();
      expect(seen).toEqual([{ remoteAddress: "203.0.113.9", userAgent: "T3Code/2.3.0 iPhone" }]);
    }),
  );
});

describe("relay routing fallback", () => {
  it.effect("publishes activity for escaped thread IDs and forwards only verified claims", () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("environment-1");
      const keys = NodeCrypto.generateKeyPairSync("ed25519", {
        privateKeyEncoding: { format: "pem", type: "pkcs8" },
        publicKeyEncoding: { format: "pem", type: "spki" },
      });
      const environmentPublicKey = keys.publicKey;
      const verifiedHash = "a".repeat(64);
      const forgedHash = "b".repeat(64);
      const published: Array<
        Parameters<AgentActivityPublisher.AgentActivityPublisher["Service"]["publish"]>[0]
      > = [];
      const layerPublisher = Layer.succeed(AgentActivityPublisher.AgentActivityPublisher, {
        publish: (input) =>
          Effect.sync(() => {
            published.push(input);
            return { ok: true as const, deliveries: [] };
          }),
        replayForLiveActivityRegistration: () => Effect.succeed(null),
        endIdleLiveActivities: Effect.void,
      });
      const layerSignatures = EnvironmentPublishSignatures.layer.pipe(
        Layer.provide([
          RelayConfiguration.layer(relaySettings),
          Layer.mock(DpopProofs.DpopProofReplay)({ consume: () => Effect.succeed(true) }),
          NodeCryptoLayer.layer,
        ]),
      );
      const layerAuth = Layer.succeed(RelayEnvironmentAuth, {
        environmentBearer: (effect) =>
          effect.pipe(
            Effect.provideService(RelayEnvironmentPrincipal, {
              environmentId,
              environmentPublicKey,
            }),
          ),
      });
      const layerRoutes = HttpApiBuilder.layer(
        HttpApi.make("RelayApi").add(RelayApi.groups.server),
      ).pipe(
        Layer.provide(
          RelayHttpApi.layerServerApi.pipe(
            HttpRouter.provideRequest(
              Layer.mergeAll(
                Layer.succeed(RelayConfiguration.RelayConfiguration, relaySettings),
                Layer.mock(EnvironmentLinks.EnvironmentLinks, {}),
                Layer.mock(ManagedEndpointAllocations.ManagedEndpointAllocations, {}),
                Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {}),
              ),
            ),
            Layer.provide([
              layerPublisher,
              layerSignatures,
              Layer.mock(HeldHooks.HeldHooks, {}),
              Layer.succeed(AgentActivityPublisher.AgentActivityPublishRateLimiter, {
                allow: () => Effect.succeed(true),
              }),
            ]),
          ),
        ),
        Layer.provide(layerAuth),
        Layer.provide([NodeServices.layer, NodeHttpPlatform.layer, Etag.layerWeak]),
      );
      const httpEffect = yield* HttpRouter.toHttpEffect(
        Layer.mergeAll(layerRoutes, RelayHttpApi.layerNotFoundRoute, RelayHttpApi.layerCors),
      ).pipe(Effect.provideService(HttpRouter.RouterConfig, RELAY_HTTP_ROUTER_CONFIG));
      const threadIds = [
        "b7c8c522-d244-43dc-875f-7224fce79912",
        "t".repeat(512),
        "thread:delegated-task:command%3Amcp%3Ab7c8c522-d244-43dc-875f-7224fce79912%3Adelegate-task%3Agreet-subagent-20260813",
      ];
      const iat = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
      for (const [index, threadId] of threadIds.entries()) {
        const proof = yield* signRelayJwt({
          privateKey: keys.privateKey,
          typ: RELAY_ACTIVITY_PUBLISH_TYP,
          payload: {
            iss: `t3-env:${environmentId}`,
            sub: environmentId,
            aud: relaySettings.relayIssuer,
            jti: `thread-${index}`,
            iat,
            exp: iat + 300,
            environmentId,
            threadId: ThreadId.make(threadId),
            state: null,
            ...(index === 0 ? { directIosPush: [verifiedHash] } : {}),
          },
        });
        const request = HttpServerRequest.fromWeb(
          new Request(
            `https://relay.test/v1/environments/${environmentId}/threads/${encodeURIComponent(threadId)}/agent-activity`,
            {
              method: "POST",
              headers: {
                authorization: "Bearer environment-credential",
                "content-type": "application/json",
              },
              body: JSON.stringify({
                state: null,
                proof,
                directIosPush: [forgedHash],
              }),
            },
          ),
        );
        const response = yield* httpEffect.pipe(
          Effect.provideService(HttpServerRequest.HttpServerRequest, request),
        );
        expect(response.status).toBe(200);
      }
      expect(published).toEqual(
        threadIds.map((threadId, index) => ({
          environmentId,
          environmentPublicKey,
          threadId,
          state: null,
          directIosPush: index === 0 ? [verifiedHash] : null,
        })),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeCryptoLayer.layerSignature)),
  );
});

describe("relay CORS", () => {
  const origin = "https://app.t3.codes";

  class HandlerFailed extends Schema.TaggedError<HandlerFailed>()("HandlerFailed", {}) {}

  it.effect("adds CORS headers to handler failures and defects", () =>
    Effect.gen(function* () {
      const httpEffect = yield* HttpRouter.toHttpEffect(
        Layer.mergeAll(
          HttpRouter.add("GET", "/v1/fail", Effect.fail(new HandlerFailed())),
          HttpRouter.add("GET", "/v1/die", Effect.die(new Error("handler defect"))),
          RelayHttpApi.layerNotFoundRoute,
          RelayHttpApi.layerCors,
        ),
      );
      for (const path of ["/v1/fail", "/v1/die"]) {
        const response = yield* sendRelayRequest(
          httpEffect,
          new Request(`https://relay.test${path}`, { headers: { origin } }),
        );

        expect(response.status).toBe(500);
        expect(response.headers["access-control-allow-origin"]).toBe("*");
        expect(response.headers["access-control-expose-headers"]).toBe(
          "traceparent,www-authenticate",
        );
      }
    }).pipe(Effect.scoped),
  );
});

// Use the Workers request path so pre-response handlers apply.
const sendRelayRequest = Effect.fnUntraced(function* <E, R>(
  httpEffect: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
  request: Request,
) {
  const sent = yield* Deferred.make<HttpServerResponse.HttpServerResponse>();
  yield* HttpEffect.toHandled(httpEffect, (_request, response) =>
    Deferred.succeed(sent, response),
  ).pipe(
    Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(request)),
    Effect.exit,
  );
  return yield* Deferred.await(sent);
});

describe("host request creation rate limiting", () => {
  it.effect("rejects rate-limited client IPs before invoking host request creation", () => {
    let createCalls = 0;
    const seenKeys: Array<string> = [];
    const layerHandlers = RelayHttpApi.layerHostEnrollmentApi.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(RelayConfiguration.RelayConfiguration, relaySettings),
          Layer.mock(HostRequests.HostRequests, {
            create: () =>
              Effect.sync(() => {
                createCalls += 1;
                throw new Error("should not reach hostRequests.create");
              }),
          }),
          Layer.succeed(HostRequests.HostRequestRateLimiter, {
            allowCreate: (key) =>
              Effect.sync(() => {
                seenKeys.push(key);
                return false;
              }),
          }),
        ),
      ),
    );
    return Effect.gen(function* () {
      const app = yield* Effect.acquireRelease(
        Effect.sync(() =>
          HttpRouter.toWebHandler(
            HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.hostEnrollment)).pipe(
              Layer.provide(layerHandlers),
              Layer.provide(HttpServer.layerServices),
            ),
            { disableLogger: true },
          ),
        ),
        (app) => Effect.promise(() => app.dispose()),
      );
      const response = yield* Effect.promise(() =>
        app.handler(
          new Request("https://relay.example.test/v1/host-requests", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "cf-connecting-ip": "203.0.113.10",
            },
            body: JSON.stringify({ proof: "unverified-proof" }),
          }),
        ),
      );
      expect(response.status).toBe(429);
      expect(response.headers.get("retry-after")).toBe(
        String(HostRequests.HOST_REQUEST_CREATE_RATE_LIMIT.periodSeconds),
      );
      expect(seenKeys).toEqual(["203.0.113.10"]);
      expect(createCalls).toBe(0);
    }).pipe(Effect.scoped);
  });
});
