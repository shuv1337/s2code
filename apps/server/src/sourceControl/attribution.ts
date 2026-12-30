import { withProductAttribution } from "@t3tools/source-control-core/server/mergeMessage";
import * as Effect from "effect/Effect";

import * as ServerSettings from "../serverSettings.ts";

export const makeBodyAttribution = Effect.gen(function* () {
  const { getSettings } = yield* ServerSettings.ServerSettingsService;
  return <Input extends { readonly body?: string | undefined }>(input: Input) => {
    const { body } = input;
    if (body === undefined) return Effect.succeed(input);
    return getSettings.pipe(
      Effect.map(({ s2codeAttributionEnabled }) =>
        s2codeAttributionEnabled
          ? { ...input, body: withProductAttribution(body, "markdown") }
          : input,
      ),
    );
  };
});
