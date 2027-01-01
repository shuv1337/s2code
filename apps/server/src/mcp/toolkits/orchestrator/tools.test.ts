import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { OrchestratorToolkit } from "./tools.ts";

it("refuses a t3_thread_update whose fields do not fit its action", () => {
  const decode = Schema.decodeUnknownExit(
    OrchestratorToolkit.tools.t3_thread_update.parametersSchema,
  );
  expect(Exit.isFailure(decode({ action: "rename" }))).toBe(true);
  expect(Exit.isFailure(decode({ action: "regenerate_title", title: "New" }))).toBe(true);
  expect(Exit.isSuccess(decode({ action: "rename", title: "New", environmentId: undefined }))).toBe(
    true,
  );
});

it("keeps t3_lead_supervision hidden from threads", () => {
  expect(
    Context.getOrUndefined(
      OrchestratorToolkit.tools.t3_lead_supervision.annotations,
      McpSchema.EnabledWhen,
    ),
  ).toBe(McpInvocationContext.hiddenFromThreads);
});
