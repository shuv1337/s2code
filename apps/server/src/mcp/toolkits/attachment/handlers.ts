import { MessageId } from "@t3tools/contracts/baseSchemas";
import {
  type ChatAttachment,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
} from "@t3tools/contracts/chatAttachment";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { stableStringify } from "@t3tools/shared/relaySigning";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import type * as Tool from "effect/ai/Tool";
import * as AssetSigner from "../../../assets/AssetSigner.ts";
import * as PendingUploadOwners from "../../../assets/PendingUploadOwners.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as Upload from "../../../assets/AttachmentUpload.ts";
import * as Claims from "../../../orchestration-v2/AttachmentClaims.ts";
import * as ThreadMessageIntake from "../../../orchestration-v2/ThreadMessageIntake.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  isThreadManagementError,
  stableCommandId,
  threadManagementFailure,
} from "../../OrchestratorMcpService.ts";
import {
  assertSendableThread,
  dispatchFailure,
  newCommandId,
  readThread,
  unavailable,
} from "../../threadAccess.ts";
import { AttachmentToolkit } from "./tools.ts";

const attachmentSendIds = Effect.fn("mcp.attachmentSendIds")(function* (
  scope: McpInvocationContext.McpInvocationScope,
  threadId: string,
  input: Tool.Parameters<typeof AttachmentToolkit.tools.t3_thread_send_attachments>,
) {
  if (input.clientRequestId === undefined) {
    const commandId = yield* newCommandId();
    return { commandId, messageId: MessageId.make(commandId) };
  }
  const commandId = stableCommandId({
    scope,
    requestKey: input.clientRequestId,
    operation: "thread-send-attachments",
  });
  // A key identifies one command. Hash the request into its message id before claims replace the upload ids.
  const crypto = yield* Digest.Digest;
  const bytes = new TextEncoder().encode(
    stableStringify([commandId, threadId, input.message ?? "", input.attachments]),
  );
  const digest = yield* crypto.digest(Digest.sha256, bytes).pipe(Effect.mapError(unavailable));
  return { commandId, messageId: MessageId.make(`message:mcp:attachments:${Hex.encode(digest)}`) };
});

/**
 * A sent attachment is named by id alone: its stored record replaces what the caller wrote, so
 * an id is usable only where it is stored. One the target lacks is forwarded from the calling
 * thread, the only other thread the caller is known to hold.
 */
export function resolveAttachmentReferences(
  requested: ReadonlyArray<ChatAttachment>,
  target: ReadonlyArray<ChatAttachment>,
  calling: ReadonlyArray<ChatAttachment> = [],
) {
  const inTarget = new Map(target.map((attachment) => [attachment.id, attachment]));
  const inCalling = new Map(calling.map((attachment) => [attachment.id, attachment]));
  const forwardedIds = new Set<string>();
  return Effect.forEach(requested, (attachment) => {
    if (Claims.attachmentIsPendingUpload(attachment)) return Effect.succeed(attachment);
    const owned = inTarget.get(attachment.id);
    if (owned !== undefined) return Effect.succeed(owned);
    const forwarded = inCalling.get(attachment.id);
    if (forwarded === undefined)
      return Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "Attachments must be pending uploads, or already sent in the target thread or the calling thread. Upload any other file with `t3_attachment_prepare_upload`.",
        }),
      );
    // Input validation saw the caller's size; a user's upload in the calling thread can be larger.
    if (forwarded.type === "file" && forwarded.sizeBytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES)
      return Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `Attachment '${forwarded.name}' is larger than the ${PROVIDER_SEND_TURN_MAX_FILE_BYTES / (1024 * 1024)} MiB an agent can send.`,
        }),
      );
    forwardedIds.add(forwarded.id);
    return Effect.succeed(forwarded);
  }).pipe(Effect.map((attachments) => ({ attachments, forwardedIds })));
}

export const layer = McpToolAccess.toLayer(
  AttachmentToolkit,
  Effect.gen(function* () {
    const sendToThread = yield* ThreadMessageIntake.makeAttachmentSender;
    const assetSigner = yield* AssetSigner.AssetSigner;
    const uploadOwners = yield* PendingUploadOwners.PendingUploadOwners;
    return {
      // A pending upload belongs to its caller until a send claims it, so
      // linked callers may stage the uploads their own sends need.
      t3_attachment_prepare_upload: McpToolAccess.writes(
        (input) =>
          Effect.gen(function* () {
            const result = yield* Upload.issueAttachmentUploadUrl(input.upload).pipe(
              Effect.provideService(AssetSigner.AssetSigner, assetSigner),
              Effect.mapError(unavailable),
            );
            const scope = yield* McpInvocationContext.McpInvocationContext;
            yield* uploadOwners.record(
              result.attachmentId,
              McpInvocationContext.pendingUploadOwner(scope),
            );
            const { origin } = scope;
            return origin === undefined
              ? result
              : { ...result, uploadUrl: `${origin}${result.relativeUrl}` };
          }),
        { linkedCallers: "allowed" },
      ),
      t3_attachment_discard: McpToolAccess.writes(
        (input) =>
          Effect.gen(function* () {
            const scope = yield* McpInvocationContext.McpInvocationContext;
            if (
              !uploadOwners.owns(input.attachmentId, McpInvocationContext.pendingUploadOwner(scope))
            ) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "Only the caller that prepared a pending upload can discard it.",
              });
            }
            yield* Upload.deletePendingAttachment(input.attachmentId);
            yield* uploadOwners.forget(input.attachmentId);
            return {};
          }),
        { linkedCallers: "allowed" },
      ),
      t3_thread_send_attachments: McpToolAccess.writesThreads(
        (input) => [input.threadId],
        (input) =>
          Effect.gen(function* () {
            const { caller, projection, scope, threads } = yield* readThread(
              input.threadId,
              ["messages"],
              input.attachments.every(Claims.attachmentIsPendingUpload)
                ? { messageIds: [] }
                : undefined,
            );
            yield* assertSendableThread(projection.thread, caller?.id);
            if (projection.thread.archivedAt !== null)
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "Unarchive the target thread before sending attachments.",
              });
            const target = projection.messages.flatMap((message) => message.attachments);
            const targetIds = new Set<string>(target.map((attachment) => attachment.id));
            // Only a sent attachment the target lacks needs the calling thread's messages.
            const calling =
              caller === undefined ||
              caller.id === projection.thread.id ||
              input.attachments.every(
                (attachment) =>
                  Claims.attachmentIsPendingUpload(attachment) || targetIds.has(attachment.id),
              )
                ? []
                : (yield* threads
                    .getProjectThreadRecords({ projectId: caller.projectId, threadId: caller.id }, [
                      "messages",
                    ])
                    .pipe(Effect.mapError(unavailable))).messages.flatMap(
                    (message) => message.attachments,
                  );
            const { attachments, forwardedIds } = yield* resolveAttachmentReferences(
              input.attachments,
              target,
              calling,
            );
            const { commandId, messageId } = yield* attachmentSendIds(
              scope,
              projection.thread.id,
              input,
            );
            const result = yield* sendToThread({
              retryable: input.clientRequestId !== undefined,
              projectId: projection.thread.projectId,
              threadId: projection.thread.id,
              commandId,
              messageId,
              ...(caller === undefined ? {} : { senderThreadId: caller.id }),
              // A linked environment's agent has no thread here; the link names it.
              ...(caller === undefined && scope.client?.senderThread !== undefined
                ? { linkedSender: scope.client.senderThread }
                : {}),
              text: input.message ?? "",
              attachments,
              forwardedIds,
              mode: "auto",
              createdBy: "agent",
              creationSource: "mcp",
            }).pipe(
              Effect.mapError((error) => {
                switch (error._tag) {
                  case "AttachmentSendConflictError":
                    return new OrchestratorMcpFailure({
                      code: "invalid_request",
                      message: error.message,
                    });
                  case "AttachmentClaimError":
                    return new OrchestratorMcpFailure({
                      code: "orchestration_error",
                      message: error.message,
                    });
                  default:
                    return isThreadManagementError(error)
                      ? threadManagementFailure(error)
                      : dispatchFailure(error);
                }
              }),
            );
            return {
              threadId: projection.thread.id,
              messageId,
              runId: result.run.id,
              status: result.run.status,
            };
          }),
        { restrictProjectHoldToDescendants: true },
      ),
    };
  }),
);
