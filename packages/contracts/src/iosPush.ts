import * as Schema from "effect/Schema";
import { EnvironmentId, RunId, ThreadId } from "./baseSchemas.ts";

export const IosPushInstallationId = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_-]{1,128}$/),
);

export const IosPushTopic = Schema.String.check(
  Schema.isMaxLength(255),
  Schema.isPattern(/^(?!com\.t3tools(?:\.|$))(?:[a-z0-9-]+\.)+[a-z0-9-]+$/i),
);

export const IosPushTriggers = Schema.Struct({
  approval: Schema.Boolean,
  input: Schema.Boolean,
  completion: Schema.Boolean,
  failure: Schema.Boolean,
});

export const IosPushRegistration = Schema.Struct({
  // Apple does not guarantee a fixed device-token length.
  token: Schema.String.check(Schema.isPattern(/^(?:[A-Fa-f0-9]{2}){1,256}$/)),
  topic: IosPushTopic,
  apsEnvironment: Schema.Literals(["sandbox", "production"]),
  triggers: IosPushTriggers,
  deliveryExpiresAt: Schema.optionalKey(Schema.String),
  preview: Schema.Literals(["generic", "title"]),
});
export type IosPushRegistration = typeof IosPushRegistration.Type;

export const IosPushSessionExpiry = Schema.String.check(
  Schema.makeFilter((value) => Number.isFinite(Date.parse(value))),
);

export const IosPushRegistrationResponse = Schema.Struct({
  sessionExpiresAt: IosPushSessionExpiry,
});
export type IosPushRegistrationResponse = typeof IosPushRegistrationResponse.Type;

/** Custom data in APNs `body`, surfaced as notification.content.data by Expo. @public */
export const IosPushAlertData = Schema.Struct({
  v: Schema.Literal(1),
  notificationId: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  environmentId: EnvironmentId,
  threadId: ThreadId,
  runId: Schema.optionalKey(RunId),
});
export type IosPushAlertData = typeof IosPushAlertData.Type;
