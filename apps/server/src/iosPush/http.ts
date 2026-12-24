import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  EnvironmentHttpBadRequestError,
  EnvironmentHttpForbiddenError,
  EnvironmentHttpInternalServerError,
} from "@t3tools/contracts/environmentConnectHttp";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import { IosPushRegistration } from "@t3tools/contracts/iosPush";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiError from "effect/http-api/HttpApiError";
import { requireEnvironmentScope } from "../auth/http.ts";
import { IosPush } from "./IosPush.ts";

const decodeRegistration = Schema.decodeUnknownEffect(IosPushRegistration);
const requireRead = requireEnvironmentScope(AuthOrchestrationReadScope);

const errors = {
  IosPushForbidden: () =>
    Effect.fail(
      new EnvironmentHttpForbiddenError({
        message: "This iOS push registration is not allowed.",
      }),
    ),
  IosPushUnavailable: () => Effect.fail(new HttpApiError.ServiceUnavailable({})),
  IosPushStorageError: () =>
    Effect.fail(
      new EnvironmentHttpInternalServerError({
        message: "Could not update the iOS push registration.",
      }),
    ),
};

export const layer = HttpApiBuilder.group(EnvironmentHttpApi, "iosPush", (handlers) =>
  Effect.gen(function* () {
    const service = yield* IosPush;
    return (
      handlers
        // Do not expose a rejected token in the generic schema failure diagnostics.
        .handleRaw("register", ({ request, params }) =>
          Effect.gen(function* () {
            const principal = yield* requireRead;
            const payload = yield* request.json.pipe(
              Effect.flatMap(decodeRegistration),
              Effect.mapError(
                () =>
                  // oxlint-disable-next-line t3code/require-error-cause -- Parse failures can include the push token.
                  new EnvironmentHttpBadRequestError({
                    message: "Invalid iOS push registration.",
                  }),
              ),
            );
            yield* service
              .register(principal, params.installationId, payload)
              .pipe(Effect.catchTags(errors));
          }),
        )
        .handle("remove", ({ params }) =>
          Effect.gen(function* () {
            const principal = yield* requireRead;
            yield* service.remove(principal, params.installationId).pipe(Effect.catchTags(errors));
          }),
        )
    );
  }),
);
