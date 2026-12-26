import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { attachmentBatchLimitMessage } from "@t3tools/client-runtime/state/attachments";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { AttachmentUploadStatus } from "@t3tools/client-runtime/state/attachment-uploads";
import { mSource, msg } from "gt-react-native";
import type { MessageResolver } from "../i18n/messages";

import { parseLegacyNewTaskDraftKey } from "../state/new-task-draft-key";
import { environmentFileAttachmentUploadBytes } from "./composerAttachmentFiles";
import type { DraftComposerAttachment } from "./composerImages";

export interface ComposerAttachmentUploadRequest {
  readonly environmentId: EnvironmentId;
  readonly attachment: DraftComposerAttachment;
}

export type ComposerAttachmentUploadState = AttachmentUploadStatus;

export function composerAttachmentUploadKey(
  environmentId: EnvironmentId,
  attachmentId: string,
): string {
  return `${environmentId}:${attachmentId}`;
}

/** Environment and thread ids may both contain colons, so a thread draft key resolves to the longest known environment it starts with. */
export function composerDraftEnvironmentId(
  draftKey: string,
  environmentIds: Iterable<EnvironmentId>,
  queuedMessages: ReadonlyArray<{
    readonly messageId: string;
    readonly environmentId: EnvironmentId;
  }>,
  draft?: { readonly project?: { readonly environmentId: EnvironmentId } },
): EnvironmentId | null {
  if (draftKey.startsWith("pending-task:")) {
    return (
      queuedMessages.find((message) => `pending-task:${message.messageId}` === draftKey)
        ?.environmentId ?? null
    );
  }
  if (draftKey.startsWith("new-task:")) {
    if (draft?.project) {
      return draft.project.environmentId;
    }
    const legacy = parseLegacyNewTaskDraftKey(draftKey);
    return legacy === null ? null : EnvironmentId.make(legacy.environmentId);
  }
  let match: EnvironmentId | null = null;
  for (const environmentId of environmentIds) {
    if (
      draftKey.startsWith(`${environmentId}:`) &&
      (match === null || environmentId.length > match.length)
    ) {
      match = environmentId;
    }
  }
  return match;
}

type UploadServerConfig = {
  readonly environment: {
    readonly capabilities: Pick<ServerConfig["environment"]["capabilities"], "fileAttachments">;
  };
};

export function canUploadComposerAttachment(
  attachment: DraftComposerAttachment,
  config: UploadServerConfig | null | undefined,
  connection?: Pick<PreparedConnection, "target" | "httpBaseUrl"> | null,
): boolean {
  const capabilities = config?.environment.capabilities;
  const maxUploadBytes = environmentFileAttachmentUploadBytes(capabilities, connection);
  return (
    capabilities !== undefined &&
    (attachment.type === "image" ||
      (maxUploadBytes !== undefined && attachment.sizeBytes <= maxUploadBytes))
  );
}

/** Render callers pass `useMessages()` so the reason follows a language switch. */
export function composerAttachmentUploadBlockReason(
  input: {
    readonly environmentId: EnvironmentId;
    readonly attachments: ReadonlyArray<DraftComposerAttachment>;
    readonly keptAttachments?: ReadonlyArray<ChatAttachment>;
    readonly connected: boolean;
    readonly serverConfig: UploadServerConfig | null;
    readonly connection?: Pick<PreparedConnection, "target" | "httpBaseUrl"> | null;
    readonly states: Readonly<Record<string, ComposerAttachmentUploadState>>;
  },
  resolve: MessageResolver = mSource,
): string | null {
  const batchError = attachmentBatchLimitMessage(
    input.keptAttachments?.length
      ? [...input.keptAttachments, ...input.attachments]
      : input.attachments,
    resolve,
  );
  if (batchError !== null || !input.connected) return batchError;
  for (const attachment of input.attachments) {
    if (!canUploadComposerAttachment(attachment, input.serverConfig, input.connection)) continue;
    const state = input.states[composerAttachmentUploadKey(input.environmentId, attachment.id)];
    if (state?.status === "failed") return resolve(msg("Retry or remove the failed attachment"));
  }
  return null;
}

export function composerAttachmentsStillUploading(input: {
  readonly environmentId: EnvironmentId;
  readonly attachments: ReadonlyArray<DraftComposerAttachment>;
  readonly serverConfig: UploadServerConfig | null;
  readonly connection?: Pick<PreparedConnection, "target" | "httpBaseUrl"> | null;
  readonly states: Readonly<Record<string, ComposerAttachmentUploadState>>;
}): boolean {
  return input.attachments.some((attachment) => {
    if (!canUploadComposerAttachment(attachment, input.serverConfig, input.connection)) {
      return false;
    }
    const state = input.states[composerAttachmentUploadKey(input.environmentId, attachment.id)];
    return state?.status !== "ready" && state?.status !== "failed";
  });
}
