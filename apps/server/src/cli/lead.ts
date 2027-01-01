import {
  CommandId,
  EnvironmentId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  LeadId,
  LeadRole,
  LeadSupervisionSnapshot,
  LeadSupervisionStatus,
  SupervisionCommandResult,
  SupervisionOwnership,
  supervisedSubjectKey,
  type LeadBinding,
  type LeadRef,
  type SupervisedSubject,
  type SupervisionCommand,
} from "@t3tools/contracts/leadSupervision";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { projectLocationFlags } from "./config.ts";
import {
  jsonFlag,
  printJson,
  reportThreadErrors,
  type ThreadTools,
  ThreadUsageError,
  withThreadTools,
} from "./thread.ts";

const SnapshotResult = Schema.Struct({ snapshot: LeadSupervisionSnapshot });
const StatusResult = Schema.Struct({ status: LeadSupervisionStatus });
const CommandResult = Schema.Struct({ result: SupervisionCommandResult });

const readStatus = (tools: ThreadTools) =>
  tools
    .call("t3_lead_supervision", { status: true }, StatusResult)
    .pipe(Effect.map(({ status }) => status));

const readSnapshot = (tools: ThreadTools) =>
  tools
    .call("t3_lead_supervision", {}, SnapshotResult)
    .pipe(Effect.map(({ snapshot }) => snapshot));

type LeadCommandInput =
  | Omit<Extract<SupervisionCommand, { readonly type: "lead.bind" }>, "commandId">
  | Omit<Extract<SupervisionCommand, { readonly type: "supervision.reparent" }>, "commandId">
  | Omit<Extract<SupervisionCommand, { readonly type: "lead.retire" }>, "commandId">;

const dispatch = Effect.fn("cli.lead.dispatch")(function* (
  tools: ThreadTools,
  command: LeadCommandInput,
) {
  const random = yield* SecureRandom.SecureRandom;
  const commandId = CommandId.make(`command:lead-cli:${yield* random.uuidV4().pipe(Effect.orDie)}`);
  const { result } = yield* tools.call(
    "t3_lead_supervision",
    { command: { ...command, commandId } },
    CommandResult,
  );
  return result;
});

const formatLeadRef = (lead: LeadRef) => `${lead.leadId} (${lead.homeEnvironmentId})`;

const formatSubject = (subject: SupervisedSubject) =>
  subject.kind === "lead"
    ? `lead ${formatLeadRef(subject.lead)}`
    : `worker thread ${subject.threadId} (${subject.projectId}, ${subject.environmentId})`;

const formatBinding = (binding: LeadBinding) =>
  `${binding.lead.leadId} (${binding.lead.homeEnvironmentId}) ${binding.role} generation ${binding.generation} ${binding.state} -> thread ${binding.target.threadId} (${binding.target.projectId}, ${binding.target.environmentId})${binding.retiredAt === undefined ? "" : ` retired ${binding.retiredAt}`}`;

const printSnapshot = Effect.fn("cli.lead.printSnapshot")(function* (
  snapshot: LeadSupervisionSnapshot,
) {
  yield* Console.log(`Bindings (${snapshot.bindings.length}):`);
  if (snapshot.bindings.length === 0) yield* Console.log("  (none)");
  for (const binding of snapshot.bindings) yield* Console.log(`  ${formatBinding(binding)}`);
  yield* Console.log(`Edges (${snapshot.edges.length}):`);
  if (snapshot.edges.length === 0) yield* Console.log("  (none)");
  for (const edge of snapshot.edges) {
    yield* Console.log(
      `  ${formatSubject(edge.child)} <- ${edge.parent === null ? "(detached)" : formatLeadRef(edge.parent)} revision ${edge.revision} ${edge.ownership}${edge.revalidationPending === true ? " (revalidation pending)" : ""}`,
    );
  }
});

const printResult = Effect.fn("cli.lead.printResult")(function* (
  result: SupervisionCommandResult,
  json: boolean,
) {
  if (json) return yield* printJson(result);
  if (result.binding !== undefined) {
    const label =
      result.binding.state === "retired"
        ? "Retired"
        : result.previousBinding?.state === "active"
          ? "Rotated"
          : result.previousBinding != null || result.binding.generation > 1
            ? "Rebound"
            : "Bound";
    const detached =
      result.detachedChildren === undefined
        ? ""
        : `; detached ${result.detachedChildren.length} child edge(s)`;
    yield* Console.log(
      `${result.replayed ? "Replayed" : label} ${formatBinding(result.binding)}${detached}`,
    );
    return;
  }
  if (result.edge !== undefined) {
    const label =
      result.edge.parent === null
        ? "Detached"
        : result.previousEdge?.parent == null
          ? "Adopted"
          : "Reparented";
    yield* Console.log(
      `${result.replayed ? "Replayed" : label} ${formatSubject(result.edge.child)} <- ${result.edge.parent === null ? "(none)" : formatLeadRef(result.edge.parent)} revision ${result.edge.revision} ${result.edge.ownership}`,
    );
    return;
  }
  yield* printJson(result);
});

const homeFlag = Flag.String("home").pipe(
  Flag.withSchema(EnvironmentId),
  Flag.withDescription("Environment that owns the logical lead id. Defaults to this environment."),
  Flag.optional,
);
const environmentFlag = Flag.String("environment").pipe(
  Flag.withSchema(EnvironmentId),
  Flag.withDescription("Target or worker environment id. Defaults to this environment."),
  Flag.optional,
);
const leadFlag = Flag.String("lead").pipe(
  Flag.withSchema(LeadId),
  Flag.withDescription("Logical lead id, for example lead:pm."),
);
const requiredRoleFlag = Flag.String("role").pipe(
  Flag.withDescription("Logical role of the lead: pm or lead."),
);
const optionalRoleFlag = Flag.String("role").pipe(
  Flag.withDescription("Logical role of the lead. Defaults to the active binding's role."),
  Flag.optional,
);
const decodeRole = Schema.decodeUnknownEffect(LeadRole);
const decodeOwnership = Schema.decodeUnknownEffect(SupervisionOwnership);
const requiredThreadFlag = Flag.String("thread").pipe(
  Flag.withSchema(ThreadId),
  Flag.withDescription("Target thread id for the lead binding."),
);
const requiredProjectFlag = Flag.String("project").pipe(
  Flag.withSchema(ProjectId),
  Flag.withDescription("Project id of the target thread."),
);
const optionalThreadFlag = Flag.String("thread").pipe(
  Flag.withSchema(ThreadId),
  Flag.withDescription("Worker thread id."),
  Flag.optional,
);
const optionalProjectFlag = Flag.String("project").pipe(
  Flag.withSchema(ProjectId),
  Flag.withDescription("Project id of the worker thread."),
  Flag.optional,
);
const optionalChildLeadFlag = Flag.String("child-lead").pipe(
  Flag.withSchema(LeadId),
  Flag.withDescription("Supervised child logical lead id."),
  Flag.optional,
);
const expectedGenerationFlag = (positive: boolean) =>
  Flag.Int("expected-generation").pipe(
    Flag.withSchema(positive ? PositiveInt : NonNegativeInt),
    Flag.withDescription(
      positive
        ? "CAS: generation that must still be active. Defaults to the current active generation."
        : "CAS: latest generation that must match. Defaults to the current binding generation.",
    ),
    Flag.optional,
  );
const expectedRevisionFlag = Flag.Int("expected-revision").pipe(
  Flag.withSchema(NonNegativeInt),
  Flag.withDescription(
    "CAS: edge revision that must still match. Defaults to the current edge revision (0 when adopting a new edge).",
  ),
  Flag.optional,
);

const findLatestBinding = (status: LeadSupervisionStatus, lead: LeadRef) =>
  status.bindings
    .filter(
      (binding) =>
        binding.lead.homeEnvironmentId === lead.homeEnvironmentId &&
        binding.lead.leadId === lead.leadId,
    )
    .toSorted((left, right) => right.generation - left.generation)[0];

const findActiveBinding = (status: LeadSupervisionStatus, lead: LeadRef) =>
  status.bindings.find(
    (binding) =>
      binding.state === "active" &&
      binding.lead.homeEnvironmentId === lead.homeEnvironmentId &&
      binding.lead.leadId === lead.leadId,
  );

const statusCommand = Command.make("status", {
  ...projectLocationFlags,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Show lead supervision bindings, edges, and delivery counts grouped by state.",
  ),
  Command.withHandler((flags) =>
    withThreadTools(
      { ...flags, clientLabel: "s2code lead status" },
      Effect.fn("cli.lead.status")(function* (tools) {
        const status = yield* readStatus(tools);
        if (flags.json) return yield* printJson(status);
        yield* Console.log(`Environment: ${status.environmentId}`);
        yield* printSnapshot(status);
        const counts = status.deliveryCounts.byState
          .map((entry) => `${entry.state}=${entry.count}`)
          .join(", ");
        yield* Console.log(
          `Deliveries: ${status.deliveryCounts.total}${counts.length === 0 ? "" : ` (${counts})`}`,
        );
      }),
    ).pipe(reportThreadErrors),
  ),
);

const listCommand = Command.make("list", {
  ...projectLocationFlags,
  json: jsonFlag,
}).pipe(
  Command.withDescription("List lead supervision bindings and edges."),
  Command.withHandler((flags) =>
    withThreadTools(
      { ...flags, clientLabel: "s2code lead list" },
      Effect.fn("cli.lead.list")(function* (tools) {
        const snapshot = yield* readSnapshot(tools);
        if (flags.json) return yield* printJson(snapshot);
        yield* printSnapshot(snapshot);
      }),
    ).pipe(reportThreadErrors),
  ),
);

const bindCommand = Command.make("bind", {
  ...projectLocationFlags,
  lead: leadFlag,
  home: homeFlag,
  role: requiredRoleFlag,
  thread: requiredThreadFlag,
  project: requiredProjectFlag,
  environment: environmentFlag,
  expectedGeneration: expectedGenerationFlag(false),
  json: jsonFlag,
}).pipe(
  Command.withDescription("Bind a logical lead id to a thread for the first time."),
  Command.withHandler((flags) =>
    withThreadTools(
      { ...flags, clientLabel: "s2code lead bind" },
      Effect.fn("cli.lead.bind")(function* (tools) {
        const role = yield* decodeRole(flags.role).pipe(
          Effect.mapError(
            (cause) => new ThreadUsageError({ detail: "--role must be pm or lead.", cause }),
          ),
        );
        const status = yield* readStatus(tools);
        const lead: LeadRef = {
          homeEnvironmentId: Option.getOrElse(flags.home, () => status.environmentId),
          leadId: flags.lead,
        };
        const active = findActiveBinding(status, lead);
        if (active !== undefined) {
          return yield* new ThreadUsageError({
            detail: `Lead ${lead.leadId} already has active generation ${active.generation}; use \`lead rotate\` to replace it.`,
          });
        }
        const latest = findLatestBinding(status, lead);
        const expectedGeneration = Option.isSome(flags.expectedGeneration)
          ? flags.expectedGeneration.value
          : (latest?.generation ?? null);
        const result = yield* dispatch(tools, {
          type: "lead.bind",
          lead,
          role,
          expectedGeneration,
          expectedThread: null,
          target: {
            environmentId: Option.getOrElse(flags.environment, () => status.environmentId),
            projectId: flags.project,
            threadId: flags.thread,
          },
        });
        yield* printResult(result, flags.json);
      }),
    ).pipe(reportThreadErrors),
  ),
);

const rotateCommand = Command.make("rotate", {
  ...projectLocationFlags,
  lead: leadFlag,
  home: homeFlag,
  role: optionalRoleFlag,
  thread: requiredThreadFlag,
  project: requiredProjectFlag,
  environment: environmentFlag,
  expectedGeneration: expectedGenerationFlag(true),
  json: jsonFlag,
}).pipe(
  Command.withDescription("Rotate an active lead binding onto a new thread generation."),
  Command.withHandler((flags) =>
    withThreadTools(
      { ...flags, clientLabel: "s2code lead rotate" },
      Effect.fn("cli.lead.rotate")(function* (tools) {
        const role = Option.isSome(flags.role)
          ? yield* decodeRole(flags.role.value).pipe(
              Effect.mapError(
                (cause) => new ThreadUsageError({ detail: "--role must be pm or lead.", cause }),
              ),
            )
          : undefined;
        const status = yield* readStatus(tools);
        const lead: LeadRef = {
          homeEnvironmentId: Option.getOrElse(flags.home, () => status.environmentId),
          leadId: flags.lead,
        };
        const active = findActiveBinding(status, lead);
        if (active === undefined) {
          return yield* new ThreadUsageError({
            detail: `Lead ${lead.leadId} has no active binding; use \`lead bind\` to create one.`,
          });
        }
        const result = yield* dispatch(tools, {
          type: "lead.bind",
          lead,
          role: role ?? active.role,
          expectedGeneration: Option.getOrElse(flags.expectedGeneration, () => active.generation),
          expectedThread: {
            environmentId: active.target.environmentId,
            threadId: active.target.threadId,
          },
          target: {
            environmentId: Option.getOrElse(flags.environment, () => status.environmentId),
            projectId: flags.project,
            threadId: flags.thread,
          },
        });
        yield* printResult(result, flags.json);
      }),
    ).pipe(reportThreadErrors),
  ),
);

const retireCommand = Command.make("retire", {
  ...projectLocationFlags,
  lead: leadFlag,
  home: homeFlag,
  expectedGeneration: expectedGenerationFlag(true),
  json: jsonFlag,
}).pipe(
  Command.withDescription("Retire an active lead binding and detach its direct children."),
  Command.withHandler((flags) =>
    withThreadTools(
      { ...flags, clientLabel: "s2code lead retire" },
      Effect.fn("cli.lead.retire")(function* (tools) {
        const status = yield* readStatus(tools);
        const lead: LeadRef = {
          homeEnvironmentId: Option.getOrElse(flags.home, () => status.environmentId),
          leadId: flags.lead,
        };
        const active = findActiveBinding(status, lead);
        if (active === undefined) {
          return yield* new ThreadUsageError({
            detail: `Lead ${lead.leadId} has no active binding to retire.`,
          });
        }
        const result = yield* dispatch(tools, {
          type: "lead.retire",
          lead,
          expectedGeneration: Option.getOrElse(flags.expectedGeneration, () => active.generation),
        });
        yield* printResult(result, flags.json);
      }),
    ).pipe(reportThreadErrors),
  ),
);

type ChildFlags = {
  readonly childLead: Option.Option<LeadId>;
  readonly thread: Option.Option<ThreadId>;
  readonly project: Option.Option<ProjectId>;
  readonly environment: Option.Option<EnvironmentId>;
  readonly home: Option.Option<EnvironmentId>;
};

const resolveChild = Effect.fn("cli.lead.resolveChild")(function* (
  flags: ChildFlags,
  status: LeadSupervisionStatus,
) {
  if (Option.isSome(flags.childLead)) {
    if (Option.isSome(flags.thread) || Option.isSome(flags.project)) {
      return yield* new ThreadUsageError({
        detail: "Pass either --child-lead or --thread/--project for a worker, not both.",
      });
    }
    if (Option.isSome(flags.environment)) {
      return yield* new ThreadUsageError({
        detail: "--environment applies to worker threads, not --child-lead.",
      });
    }
    return {
      kind: "lead" as const,
      lead: {
        homeEnvironmentId: Option.getOrElse(flags.home, () => status.environmentId),
        leadId: flags.childLead.value,
      },
    };
  }
  if (Option.isSome(flags.thread)) {
    if (Option.isNone(flags.project)) {
      return yield* new ThreadUsageError({
        detail: "--thread for a worker requires --project <projectId>.",
      });
    }
    return {
      kind: "worker" as const,
      environmentId: Option.getOrElse(flags.environment, () => status.environmentId),
      projectId: flags.project.value,
      threadId: flags.thread.value,
    };
  }
  return yield* new ThreadUsageError({
    detail: "Pass --child-lead <leadId> or --thread <threadId> with --project <projectId>.",
  });
});

const validateChildFlags = (flags: ChildFlags): ThreadUsageError | undefined => {
  if (Option.isSome(flags.childLead)) {
    if (Option.isSome(flags.thread) || Option.isSome(flags.project)) {
      return new ThreadUsageError({
        detail: "Pass either --child-lead or --thread/--project for a worker, not both.",
      });
    }
    return Option.isSome(flags.environment)
      ? new ThreadUsageError({
          detail: "--environment applies to worker threads, not --child-lead.",
        })
      : undefined;
  }
  if (Option.isNone(flags.thread)) {
    return new ThreadUsageError({
      detail: "Pass --child-lead <leadId> or --thread <threadId> with --project <projectId>.",
    });
  }
  return Option.isNone(flags.project)
    ? new ThreadUsageError({ detail: "--thread for a worker requires --project <projectId>." })
    : undefined;
};

const adoptionFlags = () => ({
  childLead: optionalChildLeadFlag,
  thread: optionalThreadFlag,
  project: optionalProjectFlag,
  environment: environmentFlag,
  home: homeFlag,
});

const adoptCommand = Command.make("adopt", {
  ...projectLocationFlags,
  parent: Flag.String("parent").pipe(
    Flag.withSchema(LeadId),
    Flag.withDescription("Active parent logical lead id."),
  ),
  ...adoptionFlags(),
  ownership: Flag.String("ownership").pipe(
    Flag.withDescription(
      "Edge ownership: adopted or spawned. Defaults per the supervision contract.",
    ),
    Flag.optional,
  ),
  expectedRevision: expectedRevisionFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Adopt a lead or worker under an active parent supervisor lead."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const invalid = validateChildFlags(flags);
      if (invalid !== undefined) return yield* invalid;
      yield* withThreadTools(
        { ...flags, clientLabel: "s2code lead adopt" },
        Effect.fn("cli.lead.adopt")(function* (tools) {
          const ownership = Option.isSome(flags.ownership)
            ? yield* decodeOwnership(flags.ownership.value).pipe(
                Effect.mapError(
                  (cause) =>
                    new ThreadUsageError({
                      detail: "--ownership must be adopted or spawned.",
                      cause,
                    }),
                ),
              )
            : undefined;
          const status = yield* readStatus(tools);
          const child = yield* resolveChild(flags, status);
          const parent: LeadRef = {
            homeEnvironmentId: Option.getOrElse(flags.home, () => status.environmentId),
            leadId: flags.parent,
          };
          const existing = status.edges.find(
            (edge) => supervisedSubjectKey(edge.child) === supervisedSubjectKey(child),
          );
          const result = yield* dispatch(tools, {
            type: "supervision.reparent",
            child,
            expectedParent: existing?.parent ?? null,
            expectedRevision: Option.getOrElse(
              flags.expectedRevision,
              () => existing?.revision ?? NonNegativeInt.make(0),
            ),
            parent,
            ...(ownership === undefined ? {} : { ownership }),
          });
          yield* printResult(result, flags.json);
        }),
      );
    }).pipe(reportThreadErrors),
  ),
);

const detachCommand = Command.make("detach", {
  ...projectLocationFlags,
  ...adoptionFlags(),
  expectedRevision: expectedRevisionFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Detach a lead or worker edge from its current supervisor."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const invalid = validateChildFlags(flags);
      if (invalid !== undefined) return yield* invalid;
      yield* withThreadTools(
        { ...flags, clientLabel: "s2code lead detach" },
        Effect.fn("cli.lead.detach")(function* (tools) {
          const status = yield* readStatus(tools);
          const child = yield* resolveChild(flags, status);
          const existing = status.edges.find(
            (edge) => supervisedSubjectKey(edge.child) === supervisedSubjectKey(child),
          );
          if (existing === undefined) {
            return yield* new ThreadUsageError({
              detail: `No supervision edge exists for ${formatSubject(child)}.`,
            });
          }
          if (existing.parent === null) {
            return yield* new ThreadUsageError({
              detail: `${formatSubject(child)} is already detached.`,
            });
          }
          if (
            child.kind === "worker" &&
            (existing.child.kind !== "worker" || existing.child.projectId !== child.projectId)
          ) {
            return yield* new ThreadUsageError({
              detail: `Worker thread ${child.threadId} is in project ${existing.child.kind === "worker" ? existing.child.projectId : "(unknown)"}, not ${child.projectId}.`,
            });
          }
          const result = yield* dispatch(tools, {
            type: "supervision.reparent",
            child,
            expectedParent: existing.parent,
            expectedRevision: Option.getOrElse(flags.expectedRevision, () => existing.revision),
            parent: null,
          });
          yield* printResult(result, flags.json);
        }),
      );
    }).pipe(reportThreadErrors),
  ),
);

export const leadCommand = Command.make("lead").pipe(
  Command.withDescription("Read and manage logical lead supervision bindings and edges."),
  Command.withSubcommands([
    statusCommand,
    listCommand,
    bindCommand,
    rotateCommand,
    adoptCommand,
    detachCommand,
    retireCommand,
  ]),
);
