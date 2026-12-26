import { wholeUploadPercent } from "@t3tools/client-runtime/upload-progress";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { mSource, msg, type Msg } from "gt-react";

import type { MessageResolver } from "../i18n/messages";

export type ReadyAttachmentUpload = {
  readonly status: "ready";
  readonly environmentId: EnvironmentId;
  readonly attachmentId: string;
};

export type AttachmentUploadState =
  | {
      readonly status: "uploading";
      readonly environmentId: EnvironmentId;
      readonly progress: number;
      readonly previous?: ReadyAttachmentUpload;
    }
  | ReadyAttachmentUpload
  | {
      readonly status: "failed";
      readonly environmentId: EnvironmentId;
      readonly reason: string;
      /** `reason` as a `msg()`, so the composer shows it in the current language. */
      readonly reasonMessage?: string | Msg;
      /** Retry/release deletes this id; never use a persisted draft attachment id. */
      readonly attachmentId?: string;
      readonly previous?: ReadyAttachmentUpload;
    };

export function attachmentUploadFailureText(
  upload: Extract<AttachmentUploadState, { status: "failed" }>,
  resolve: MessageResolver,
): string {
  return upload.reasonMessage === undefined ? upload.reason : resolve(upload.reasonMessage);
}

export function attachmentUploadBlocker(
  input: {
    readonly attachments: ReadonlyArray<{ readonly id: string }>;
    readonly readUpload: (id: string) => AttachmentUploadState | undefined;
    /** Plain messages may wait for uploads after dispatch. Answers and redirects cannot. */
    readonly requireReady: boolean;
    readonly environmentId: EnvironmentId;
  },
  resolve: MessageResolver = mSource,
): { readonly status: "failed" | "uploading"; readonly message: string } | null {
  let pending = 0;

  for (const { id } of input.attachments) {
    const upload = input.readUpload(id);
    if (upload?.status === "failed" && upload.environmentId === input.environmentId) {
      return {
        status: "failed",
        message: resolve(msg("Retry or remove failed uploads before sending.")),
      };
    }
    if (upload?.status !== "ready" || upload.environmentId !== input.environmentId) {
      pending += 1;
    }
  }

  if (input.requireReady && pending > 0) {
    return {
      status: "uploading",
      message:
        pending === 1
          ? resolve(msg("Attachment still uploading"))
          : resolve(msg("Attachments still uploading")),
    };
  }
  return null;
}

export function formatAttachmentUploadProgress(progress: number): string {
  return `${wholeUploadPercent(progress)}%`;
}
