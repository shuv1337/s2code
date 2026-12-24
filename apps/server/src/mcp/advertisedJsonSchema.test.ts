import { expect, it } from "@effect/vitest";
import { OrchestratorMcpDelegateTaskInput } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";

import { advertisedJsonSchema } from "./advertisedJsonSchema.ts";
import { AttachmentToolkit } from "./toolkits/attachment/tools.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";
import { ThemeToolkit } from "./toolkits/theme/tools.ts";

it("drops JSON noise, merges tagged unions, and keeps null where it is required", () => {
  const Every = Schema.Struct({ ms: Schema.Int });
  const tool = Tool.make("example", {
    parameters: Schema.Struct({
      threadId: Schema.optional(Schema.NullOr(Schema.String)),
      beforeRunId: Schema.NullOr(Schema.String),
      limit: Schema.optional(Schema.Int),
      every: Schema.Union([Every, Schema.fromJsonString(Every)]),
      optionalJson: Schema.optional(Schema.NullOr(Schema.fromJsonString(Every))),
      target: Schema.optional(
        Schema.NullOr(
          Schema.Union([
            Schema.Struct({ kind: Schema.Literal("url"), url: Schema.String }),
            Schema.Struct({ kind: Schema.Literal("number"), number: Schema.Int }),
          ]),
        ),
      ),
    }),
  });

  expect(advertisedJsonSchema(tool)).toEqual({
    type: "object",
    properties: {
      threadId: { type: "string" },
      beforeRunId: { anyOf: [{ type: "string" }, { type: "null" }] },
      limit: { type: "integer" },
      every: { type: "object", properties: { ms: { type: "integer" } }, required: ["ms"] },
      optionalJson: {},
      target: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["url", "number"] },
          url: { type: "string" },
          number: { type: "integer" },
        },
        required: ["kind"],
      },
    },
    required: ["beforeRunId", "every"],
  });
});

it("merges scalar types without narrowing their advertised values", () => {
  const tool = Tool.make("example", {
    parameters: Schema.Struct({
      choice: Schema.Union([Schema.Literals(["a", "b"]), Schema.Literals(["b", "c"])]),
      measurement: Schema.Union([
        Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 })),
        Schema.Finite.check(Schema.isBetween({ minimum: -0.5, maximum: 2.5 })),
      ]),
      lowerBounded: Schema.Union([
        Schema.Finite.check(Schema.isBetween({ minimum: 10, maximum: 20 })),
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(5)),
      ]),
    }),
  });

  expect(advertisedJsonSchema(tool).properties).toEqual({
    choice: { type: "string", enum: ["a", "b", "c"] },
    measurement: { type: "number", minimum: -0.5, maximum: 10 },
    lowerBounded: { type: "number", minimum: 5 },
  });
});

it.each([
  {
    tool: AttachmentToolkit.tools.t3_attachment_prepare_upload,
    path: "upload.properties",
    minimum: 1,
  },
  {
    tool: AttachmentToolkit.tools.t3_thread_send_attachments,
    path: "attachments.items.properties",
    minimum: 0,
  },
])("advertises compact attachment fields for $tool.name", ({ tool, path, minimum }) => {
  const schema = advertisedJsonSchema(tool);
  expect(JSON.stringify(schema)).not.toContain('"anyOf":');
  expect(schema.properties).toHaveProperty(`${path}.mimeType`, { type: "string" });
  expect(schema.properties).toHaveProperty(`${path}.sizeBytes`, {
    type: "integer",
    minimum,
    maximum: 52_428_800,
  });
});

it("merges webhook filters with disjoint operators but keeps both value types", () => {
  expect(advertisedJsonSchema(OrchestratorToolkit.tools.schedule_task).properties).toHaveProperty(
    "schedule.properties.filters.items",
    expect.objectContaining({
      type: "object",
      properties: {
        op: { type: "string", enum: ["equals", "notEquals", "startsWith", "in", "exists"] },
        path: { type: "string" },
        value: {
          anyOf: [
            { type: "string" },
            expect.objectContaining({
              type: "array",
              items: expect.objectContaining({ type: "string" }),
              minItems: 1,
            }),
          ],
        },
      },
      required: ["op", "path"],
    }),
  );
});

it("does not mistake overlapping enums for a discriminator", () => {
  const tool = Tool.make("example", {
    parameters: Schema.Struct({
      value: Schema.Union([
        Schema.Struct({ kind: Schema.Literals(["a", "b"]), left: Schema.String }),
        Schema.Struct({ kind: Schema.Literals(["b", "c"]), right: Schema.Boolean }),
      ]),
    }),
  });
  expect(advertisedJsonSchema(tool).properties).toHaveProperty("value.anyOf", [
    expect.objectContaining({
      type: "object",
      properties: { kind: { type: "string", enum: ["a", "b"] }, left: { type: "string" } },
    }),
    expect.objectContaining({
      type: "object",
      properties: { kind: { type: "string", enum: ["b", "c"] }, right: { type: "boolean" } },
    }),
  ]);
});

it("continues accepting both delegated option shapes on the wire", () => {
  const decode = Schema.decodeUnknownSync(OrchestratorMcpDelegateTaskInput);
  const selections = [{ id: "effort", value: "high" }];
  for (const options of [selections, { effort: "high" }]) {
    expect(decode({ task: "Check the work", target: { options } }).target?.options).toEqual(
      selections,
    );
  }
});

it("advertises only string enum values, which Gemini requires", () => {
  const enumValues: Array<unknown> = [];
  const collect = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(collect);
    if (typeof node !== "object" || node === null) return;
    for (const [key, value] of Object.entries(node)) {
      if (key === "enum" && Array.isArray(value)) enumValues.push(...value);
      else collect(value);
    }
  };
  collect(advertisedJsonSchema(ThemeToolkit.tools.t3_theme_set));

  expect(enumValues.filter((value) => typeof value !== "string")).toEqual([]);
});

const advertisedOptions = (
  tool: Parameters<typeof advertisedJsonSchema>[0],
  path: ReadonlyArray<string>,
) => {
  let node: unknown = advertisedJsonSchema(tool);
  for (const key of path) {
    node =
      typeof node === "object" && node !== null && "properties" in node
        ? (node as { properties?: Record<string, unknown> }).properties?.[key]
        : undefined;
  }
  return node;
};

const optionObjectMap = {
  type: "object",
  additionalProperties: { anyOf: [{ type: "string" }, { type: "boolean" }] },
};

it("advertises target.options and modelSelection.options as an object map, not an array-or-object union", () => {
  const delegate = advertisedOptions(OrchestratorToolkit.tools.delegate_task, [
    "target",
    "options",
  ]);
  expect(delegate).toEqual({
    description:
      "Ids vary by provider; see `orchestrator_capabilities`. Given values override inherited. [] or {} clears.",
    ...optionObjectMap,
  });
  expect(delegate).not.toHaveProperty("anyOf");

  for (const tool of [
    ProjectToolkit.tools.t3_thread_launch,
    ThreadToolkit.tools.t3_thread_configure,
  ]) {
    const options = advertisedOptions(tool, ["modelSelection", "options"]);
    expect(options, tool.name).toMatchObject({ type: "object" });
    expect(options, tool.name).not.toHaveProperty("anyOf");
    expect(options, tool.name).not.toHaveProperty("items");
  }
});

it("advertises instanceId as a required string wherever an agent picks a model", () => {
  for (const [tool, key] of [
    [ProjectToolkit.tools.t3_thread_launch, "modelSelection"],
    [ThreadToolkit.tools.t3_thread_configure, "modelSelection"],
    [ProjectToolkit.tools.t3_project_create, "defaultModelSelection"],
    [ProjectToolkit.tools.t3_project_update, "defaultModelSelection"],
  ] as const) {
    const selection = advertisedOptions(tool, [key]);
    expect(selection, tool.name).toMatchObject({
      properties: { instanceId: { type: "string" }, model: { type: "string" } },
      required: ["instanceId", "model"],
    });
    expect(selection, tool.name).not.toHaveProperty("properties.provider");

    const fields: Record<string, Schema.Codec<unknown, unknown>> = tool.parametersSchema.fields;
    const decode = Schema.decodeUnknownSync(Schema.toCodecJson(fields[key]!));
    expect(decode({ provider: "codex", model: "gpt-6-astra" }), tool.name).toEqual({
      instanceId: "codex",
      model: "gpt-6-astra",
    });
  }
});

it("advertises null for t3_queue beforeRunId, which moves a queued message to the end", () => {
  const schema = advertisedJsonSchema(ThreadToolkit.tools.t3_queue) as {
    properties: Record<string, unknown>;
  };
  expect(schema.properties.beforeRunId).toEqual({
    anyOf: [{ type: "string" }, { type: "null" }],
  });
});

it("advertises null for the nested model selection ids t3_thread_import accepts as null", () => {
  expect(
    advertisedOptions(ProjectToolkit.tools.t3_thread_import, ["modelSelection"]),
  ).toMatchObject({
    properties: {
      provider: { anyOf: [{ type: "string" }, { type: "null" }] },
      instanceId: { anyOf: [{ type: "string" }, { type: "null" }] },
      model: { type: "string" },
    },
    required: ["model"],
  });
});
