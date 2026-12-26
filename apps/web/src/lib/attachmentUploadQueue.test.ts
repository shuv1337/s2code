import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { appAtomRegistry } from "../rpc/atomRegistry";

import {
  composerFileNeedsReattach,
  DraftId,
  useComposerDraftStore,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
} from "../composerDraftStore";
import {
  ATTACHMENT_UPLOAD_CHUNK_BYTES,
  ATTACHMENT_UPLOAD_OFFSET_HEADER,
} from "@t3tools/contracts/assets";
import { PROVIDER_SEND_TURN_MAX_UPLOAD_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import type { ServerConfig } from "@t3tools/contracts/server";

const mocks = await vi.hoisted(async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    checkHttpOrigin: Symbol("check-http-origin"),
    connectionStateAtom: vi.fn(),
    createAssetUrl: vi.fn(),
    createUploadUrl: Symbol("create-upload-url"),
    executeAtomQuery: vi.fn(),
    removeUpload: Symbol("remove-upload"),
    runAtomCommand: vi.fn(),
    readEnvironmentScope: vi.fn(),
    readPreparedConnection: vi.fn(),
    readVoiceRecording: vi.fn(),
    serverConfigsAtom: Atom.make(new Map<EnvironmentId, Pick<ServerConfig, "environment">>()).pipe(
      Atom.keepAlive,
    ),
    // Verification and minting run as Effects; tests steer them with the settled results above.
    settledEffect: (
      Effect: typeof import("effect/Effect"),
      settle: () => Promise<{
        readonly _tag: string;
        readonly value?: unknown;
        readonly error?: object;
      }>,
    ) =>
      Effect.promise(settle).pipe(
        Effect.flatMap((result) =>
          result._tag === "Success" ? Effect.succeed(result.value) : Effect.fail(result.error),
        ),
      ),
  };
});

vi.mock("@t3tools/client-runtime/state/runtime", async () => {
  const Effect = await import("effect/Effect");
  return {
    awaitAtomResult: (...args: ReadonlyArray<unknown>) =>
      mocks.settledEffect(Effect, () => mocks.executeAtomQuery(...args)),
    runAtomCommand: mocks.runAtomCommand,
    squashAtomCommandFailure: (result: { readonly error: unknown }) => result.error,
  };
});

vi.mock("../rpc/atomRegistry", async () => {
  const { AtomRegistry } = await import("effect/reactivity");
  return { appAtomRegistry: AtomRegistry.make() };
});

vi.mock("../connection/catalog", () => ({
  environmentCatalog: {
    stateAtom: mocks.connectionStateAtom,
    checkHttpOrigin: mocks.checkHttpOrigin,
  },
}));

vi.mock("../state/assets", () => ({
  assetEnvironment: { createUrl: mocks.createAssetUrl },
}));

vi.mock("../state/attachments", async () => {
  const Effect = await import("effect/Effect");
  return {
    attachmentEnvironment: {
      createUploadUrl: {
        run: (registry: unknown, input: unknown) =>
          mocks.settledEffect(Effect, () =>
            mocks.runAtomCommand(registry, mocks.createUploadUrl, input),
          ),
      },
      remove: mocks.removeUpload,
    },
  };
});

vi.mock("../state/server", () => ({
  environmentServerConfigsAtom: mocks.serverConfigsAtom,
}));

vi.mock("../state/session", () => ({
  readEnvironmentScope: mocks.readEnvironmentScope,
  readPreparedConnection: mocks.readPreparedConnection,
}));

vi.mock("./voiceRecordingStore", () => ({
  forgetVoiceRecording: vi.fn(),
  readVoiceRecording: mocks.readVoiceRecording,
}));

import {
  awaitAttachmentUploads,
  getUploadedAttachments,
  readAttachmentUpload,
  refreshExpiredAttachmentUploads,
  releaseAttachmentUpload,
  releaseDraftAttachments,
  retryAttachmentUpload,
  startAttachmentUpload,
  stopRemovedAttachmentUpload,
  useAttachmentUploadStore,
} from "./attachmentUploadQueue";
import { attachmentUploadBlocker } from "./attachmentUploadState";

type ProgressListener = (event: {
  readonly lengthComputable: boolean;
  readonly loaded: number;
  readonly total: number;
}) => void;

class TestXmlHttpRequest {
  static requests: TestXmlHttpRequest[] = [];

  status = 0;
  timeout = 0;
  method: string | null = null;
  url: string | null = null;
  body: Blob | null = null;
  readonly headers = new Map<string, string>();
  readonly responseHeaders = new Map<string, string>();
  readonly listeners = new Map<string, () => void>();
  progressListener: ProgressListener | null = null;

  readonly upload = {
    addEventListener: (_event: string, listener: ProgressListener) => {
      this.progressListener = listener;
    },
  };

  constructor() {
    TestXmlHttpRequest.requests.push(this);
  }

  open(method: string, url: string): void {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(name: string, value: string): void {
    this.headers.set(name, value);
  }

  getResponseHeader(name: string): string | null {
    return this.responseHeaders.get(name.toLowerCase()) ?? null;
  }

  addEventListener(event: string, listener: () => void): void {
    this.listeners.set(event, listener);
  }

  send(body: Blob | null = null): void {
    this.body = body;
  }

  abort(): void {
    this.listeners.get("abort")?.();
  }

  progress(loaded: number, total: number): void {
    this.progressListener?.({ lengthComputable: true, loaded, total });
  }

  complete(status = 204, responseHeaders?: Readonly<Record<string, string>>): void {
    this.status = status;
    this.responseHeaders.clear();
    if (responseHeaders) {
      for (const [name, value] of Object.entries(responseHeaders)) {
        this.responseHeaders.set(name.toLowerCase(), value);
      }
    }
    this.listeners.get("load")?.();
  }

  fail(): void {
    this.listeners.get("error")?.();
  }
}

const firstEnvironment = EnvironmentId.make("environment-1");
const secondEnvironment = EnvironmentId.make("environment-2");

function makeImage(id: string): ComposerImageAttachment {
  const file = new File([new Uint8Array([1, 2, 3])], `${id}.png`, { type: "image/png" });
  return {
    type: "image",
    id,
    name: file.name,
    mimeType: file.type,
    sizeBytes: file.size,
    previewUrl: `blob:${id}`,
    file,
  };
}

function makeFile(id: string): ComposerFileAttachment {
  const file = new File([new Uint8Array([1, 2, 3])], `${id}.pdf`, {
    type: "application/pdf",
  });
  return {
    type: "file",
    id,
    name: file.name,
    mimeType: file.type,
    sizeBytes: file.size,
    file,
  };
}

const connectionStates = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make(AsyncResult.success({ phase: "connected" })),
);

function setConnected(environmentId: EnvironmentId, connected: boolean) {
  appAtomRegistry.set(
    connectionStates(environmentId),
    AsyncResult.success({ phase: connected ? "connected" : "backoff" }),
  );
}

const fullChunkBytes = new Uint8Array(ATTACHMENT_UPLOAD_CHUNK_BYTES);

function makeLargeFile(
  id: string,
  parts: ReadonlyArray<BlobPart> = [
    fullChunkBytes,
    fullChunkBytes,
    new Uint8Array([1, 2, 3, 4, 5]),
  ],
): ComposerFileAttachment {
  const file = new File([...parts], `${id}.bin`, {
    type: "application/octet-stream",
  });
  return {
    type: "file",
    id,
    name: file.name,
    mimeType: file.type,
    sizeBytes: file.size,
    file,
  };
}

function setServerChunkedUploads(environmentId: EnvironmentId, chunkedUploads: boolean): void {
  const next = new Map(appAtomRegistry.get(mocks.serverConfigsAtom));
  next.set(environmentId, {
    environment: {
      environmentId,
      label: "Desk",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.1.0",
      capabilities: {
        repositoryIdentity: true,
        fileAttachments: {
          maxUploadBytes: PROVIDER_SEND_TURN_MAX_UPLOAD_FILE_BYTES,
          ...(chunkedUploads ? { chunkedUploads: true as const } : {}),
        },
      },
    },
  });
  appAtomRegistry.set(mocks.serverConfigsAtom, next);
}

describe("attachmentUploadQueue", () => {
  beforeEach(() => {
    mocks.connectionStateAtom.mockImplementation(connectionStates);
    appAtomRegistry.set(mocks.serverConfigsAtom, new Map());
    setConnected(firstEnvironment, true);
    setConnected(secondEnvironment, true);
    TestXmlHttpRequest.requests = [];
    mocks.createAssetUrl.mockReset();
    mocks.createAssetUrl.mockImplementation((target: unknown) => target);
    mocks.executeAtomQuery.mockReset();
    mocks.executeAtomQuery.mockResolvedValue({ _tag: "Success", value: {} });
    mocks.runAtomCommand.mockReset();
    mocks.readEnvironmentScope.mockReset().mockReturnValue(true);
    mocks.readPreparedConnection.mockReset();
    mocks.readVoiceRecording.mockReset().mockResolvedValue(null);
    mocks.readPreparedConnection.mockReturnValue({ httpBaseUrl: "https://environment.test/" });
    mocks.runAtomCommand.mockImplementation(
      async (
        _registry: unknown,
        command: unknown,
        target: {
          readonly environmentId: EnvironmentId;
          readonly input: { readonly name?: string };
        },
      ) => {
        if (command === mocks.createUploadUrl) {
          const attachmentId = `pending-${target.environmentId}-${target.input.name}`;
          return {
            _tag: "Success",
            value: {
              attachmentId,
              relativeUrl: `/api/attachments/upload/${attachmentId}`,
              expiresAt: 1,
            },
          };
        }
        return { _tag: "Success", value: undefined };
      },
    );
    vi.stubGlobal("XMLHttpRequest", TestXmlHttpRequest);
  });

  afterEach(() => {
    for (const imageId of Object.keys(useAttachmentUploadStore.getState().uploadsByImageId)) {
      releaseAttachmentUpload(imageId);
    }
    vi.unstubAllGlobals();
  });

  it("reuploads an expired image while retaining other ready images", async () => {
    const images = [makeImage("first"), makeImage("second")].map((image) => ({
      ...image,
      name: "image.png",
    }));
    let minted = 0;
    mocks.runAtomCommand.mockImplementation(async (_registry, command) => {
      if (command !== mocks.createUploadUrl) return { _tag: "Success", value: undefined };
      const attachmentId = `pending-test-${++minted}`;
      return {
        _tag: "Success",
        value: {
          attachmentId,
          relativeUrl: `/api/attachments/upload/${attachmentId}`,
          expiresAt: 1,
        },
      };
    });
    for (const image of images) startAttachmentUpload({ environmentId: firstEnvironment, image });
    await Promise.resolve();
    const initial = awaitAttachmentUploads(images.map((image) => image.id));
    TestXmlHttpRequest.requests.forEach((request) => request.complete());
    await initial;
    mocks.executeAtomQuery.mockImplementation(
      async (_registry, target: { input: { resource: { attachmentId: string } } }) =>
        target.input.resource.attachmentId === "pending-test-1"
          ? { _tag: "Failure", error: { _tag: "AssetAttachmentNotFoundError" } }
          : { _tag: "Success", value: {} },
    );
    const refreshing = refreshExpiredAttachmentUploads({ environmentId: firstEnvironment, images });
    await vi.waitFor(() => expect(TestXmlHttpRequest.requests).toHaveLength(3));
    TestXmlHttpRequest.requests[2]!.complete();
    await refreshing;
    expect(
      getUploadedAttachments({ environmentId: firstEnvironment, images })?.map((image) => image.id),
    ).toEqual(["pending-test-3", "pending-test-2"]);
    expect(TestXmlHttpRequest.requests).toHaveLength(3);
  });

  it("uploads images immediately and sends attachment references", async () => {
    const image = {
      ...makeImage("image-1"),
      source: {
        kind: "snap-shot" as const,
        capturedAt: "2026-08-24T11:00:00.000Z",
        appName: "Terminal",
        windowTitle: "Tests",
      },
    };
    startAttachmentUpload({ environmentId: firstEnvironment, image });
    await Promise.resolve();

    const request = TestXmlHttpRequest.requests[0]!;
    expect(request.method).toBe("POST");
    expect(request.url).toBe(
      "https://environment.test/api/attachments/upload/pending-environment-1-image-1.png",
    );
    request.progress(1, 3);
    expect(readAttachmentUpload(image.id)).toMatchObject({ status: "uploading", progress: 1 / 3 });

    const settled = awaitAttachmentUploads([image.id]);
    request.complete();
    await settled;

    expect(getUploadedAttachments({ environmentId: firstEnvironment, images: [image] })).toEqual([
      {
        type: "image",
        id: "pending-environment-1-image-1.png",
        name: "image-1.png",
        mimeType: "image/png",
        sizeBytes: 3,
        source: {
          kind: "snap-shot",
          capturedAt: "2026-08-24T11:00:00.000Z",
          appName: "Terminal",
          windowTitle: "Tests",
        },
      },
    ]);

    releaseDraftAttachments([image]);
    expect(readAttachmentUpload(image.id)).toBeUndefined();
    expect(mocks.runAtomCommand).toHaveBeenCalledWith(
      expect.anything(),
      mocks.removeUpload,
      {
        environmentId: firstEnvironment,
        input: { attachmentId: "pending-environment-1-image-1.png" },
      },
      expect.anything(),
    );
  });

  it("persists a background completion's ids to the draft with no composer mounted", async () => {
    const draftId = DraftId.make("draft-background-upload");
    const file = makeFile("background");
    const draftStore = useComposerDraftStore.getState();
    draftStore.addFiles(draftId, [file]);
    try {
      startAttachmentUpload({
        environmentId: firstEnvironment,
        image: file,
        draftTarget: draftId,
      });
      await Promise.resolve();

      const settled = awaitAttachmentUploads([file.id]);
      TestXmlHttpRequest.requests[0]!.complete();
      await settled;

      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.files).toMatchObject([
        {
          id: file.id,
          uploadedAttachmentId: "pending-environment-1-background.pdf",
          uploadEnvironmentId: firstEnvironment,
        },
      ]);
    } finally {
      useComposerDraftStore.getState().clearComposerContent(draftId);
    }
  });

  it("turns an expired persisted file into a marker that a re-pick can replace", async () => {
    const draftId = DraftId.make("draft-expired-upload");
    const file: ComposerFileAttachment = {
      ...makeFile("expired"),
      file: null,
      uploadedAttachmentId: "pending-expired-pdf",
      uploadEnvironmentId: firstEnvironment,
    };
    mocks.executeAtomQuery.mockResolvedValueOnce({
      _tag: "Failure",
      error: { _tag: "AssetAttachmentNotFoundError" },
    });
    useComposerDraftStore.getState().addFiles(draftId, [file]);

    try {
      startAttachmentUpload({
        environmentId: firstEnvironment,
        image: file,
        draftTarget: draftId,
      });
      await awaitAttachmentUploads([file.id]);

      const marker = useComposerDraftStore.getState().getComposerDraft(draftId)?.files[0];
      expect(readAttachmentUpload(file.id)).toBeUndefined();
      expect(marker?.uploadedAttachmentId).toBeUndefined();
      expect(marker?.uploadEnvironmentId).toBeUndefined();
      expect(marker && composerFileNeedsReattach(marker)).toBe(true);

      const replacementBytes = new File([new Uint8Array([1, 2, 3])], file.name, {
        type: file.mimeType,
      });
      const replacement: ComposerFileAttachment = {
        type: "file",
        id: "expired-repicked",
        name: file.name,
        mimeType: file.mimeType,
        sizeBytes: file.sizeBytes,
        file: replacementBytes,
      };
      useComposerDraftStore.getState().addFiles(draftId, [replacement]);
      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.files).toMatchObject([
        { id: replacement.id, file: replacementBytes },
      ]);

      startAttachmentUpload({
        environmentId: firstEnvironment,
        image: replacement,
        draftTarget: draftId,
      });
      await Promise.resolve();
      const settled = awaitAttachmentUploads([replacement.id]);
      TestXmlHttpRequest.requests[0]!.complete();
      await settled;

      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.files).toMatchObject([
        {
          id: replacement.id,
          uploadedAttachmentId: "pending-environment-1-expired.pdf",
          uploadEnvironmentId: firstEnvironment,
        },
      ]);
      const removeCalls = mocks.runAtomCommand.mock.calls.filter(
        ([, command]) => command === mocks.removeUpload,
      );
      expect(removeCalls).toEqual([]);
    } finally {
      useComposerDraftStore.getState().clearComposerContent(draftId);
    }
  });

  it("re-uploads an expired voice recording from its saved bytes after a reload", async () => {
    const draftId = DraftId.make("draft-expired-recording");
    const bytes = new File([new Uint8Array([1, 2, 3])], "recording-1.wav", { type: "audio/wav" });
    const file: ComposerFileAttachment = {
      type: "file",
      id: "recording",
      name: bytes.name,
      mimeType: bytes.type,
      sizeBytes: bytes.size,
      file: null,
      uploadedAttachmentId: "pending-expired-wav",
      uploadEnvironmentId: firstEnvironment,
    };
    mocks.readVoiceRecording.mockResolvedValue(bytes);
    mocks.executeAtomQuery.mockResolvedValueOnce({
      _tag: "Failure",
      error: { _tag: "AssetAttachmentNotFoundError" },
    });
    useComposerDraftStore.getState().addFiles(draftId, [file]);

    try {
      startAttachmentUpload({ environmentId: firstEnvironment, image: file, draftTarget: draftId });
      await vi.waitFor(() => expect(TestXmlHttpRequest.requests).toHaveLength(1));
      const settled = awaitAttachmentUploads([file.id]);
      TestXmlHttpRequest.requests[0]!.complete();
      await settled;

      expect(readAttachmentUpload(file.id)).toMatchObject({
        status: "ready",
        attachmentId: "pending-environment-1-recording-1.wav",
      });
      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.files).toMatchObject([
        {
          id: file.id,
          uploadedAttachmentId: "pending-environment-1-recording-1.wav",
          uploadEnvironmentId: firstEnvironment,
        },
      ]);
    } finally {
      useComposerDraftStore.getState().clearComposerContent(draftId);
    }
  });

  it("keeps the persisted upload when retrying after a transient verification failure", async () => {
    const draftId = DraftId.make("draft-transient-verification");
    const file: ComposerFileAttachment = {
      ...makeFile("flaky"),
      file: null,
      uploadedAttachmentId: "pending-flaky-pdf",
      uploadEnvironmentId: firstEnvironment,
    };
    mocks.executeAtomQuery.mockResolvedValueOnce({
      _tag: "Failure",
      error: new Error("socket closed"),
    });
    useComposerDraftStore.getState().addFiles(draftId, [file]);

    try {
      startAttachmentUpload({
        environmentId: firstEnvironment,
        image: file,
        draftTarget: draftId,
      });
      await awaitAttachmentUploads([file.id]);
      expect(readAttachmentUpload(file.id)).toMatchObject({
        status: "failed",
        reason: "Uploaded file could not be verified. Retry when the server reconnects.",
      });
      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.files).toMatchObject([
        {
          uploadedAttachmentId: "pending-flaky-pdf",
          uploadEnvironmentId: firstEnvironment,
        },
      ]);

      retryAttachmentUpload({
        environmentId: firstEnvironment,
        image: file,
        draftTarget: draftId,
      });
      await awaitAttachmentUploads([file.id]);

      expect(readAttachmentUpload(file.id)).toEqual({
        status: "ready",
        environmentId: firstEnvironment,
        attachmentId: "pending-flaky-pdf",
      });
      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.files).toMatchObject([
        {
          uploadedAttachmentId: "pending-flaky-pdf",
          uploadEnvironmentId: firstEnvironment,
        },
      ]);
      const removeCalls = mocks.runAtomCommand.mock.calls.filter(
        ([, command]) => command === mocks.removeUpload,
      );
      expect(removeCalls).toEqual([]);
    } finally {
      useComposerDraftStore.getState().clearComposerContent(draftId);
    }
  });

  it("shows a failed upload before pending uploads for both messages and answers", async () => {
    const pending = makeImage("pending");
    const rejected = makeImage("rejected");
    const batch = {
      attachments: [pending, rejected],
      environmentId: firstEnvironment,
      readUpload: readAttachmentUpload,
    };
    for (const image of batch.attachments)
      startAttachmentUpload({ environmentId: firstEnvironment, image });
    await Promise.resolve();
    expect(attachmentUploadBlocker({ ...batch, requireReady: false })).toBeNull();
    expect(attachmentUploadBlocker({ ...batch, requireReady: true })?.status).toBe("uploading");
    const settled = awaitAttachmentUploads([rejected.id]);
    TestXmlHttpRequest.requests[1]!.complete(500);
    await settled;
    for (const requireReady of [false, true]) {
      expect(attachmentUploadBlocker({ ...batch, requireReady })).toEqual({
        status: "failed",
        message: "Retry or remove failed uploads before sending.",
      });
    }
  });

  it("does not let stalled uploads block another environment", async () => {
    const images = ["image-a", "image-b", "image-c", "image-d"].map(makeImage);
    for (const image of images) {
      startAttachmentUpload({ environmentId: firstEnvironment, image });
    }
    const otherEnvironmentImage = makeImage("image-other");
    startAttachmentUpload({ environmentId: secondEnvironment, image: otherEnvironmentImage });
    await Promise.resolve();

    expect(TestXmlHttpRequest.requests).toHaveLength(4);
    const otherRequest = TestXmlHttpRequest.requests.find((request) =>
      request.url?.includes("environment-2"),
    );
    expect(otherRequest).toBeDefined();

    for (const request of TestXmlHttpRequest.requests) {
      request.complete();
    }
    await Promise.all([
      ...images.slice(0, 3).map((image) => awaitAttachmentUploads([image.id])),
      awaitAttachmentUploads([otherEnvironmentImage.id]),
    ]);
    await Promise.resolve();
    TestXmlHttpRequest.requests[4]!.complete();
    await awaitAttachmentUploads([images[3]!.id]);
  });

  it("checks the HTTP origin on transport error and auto-retries after route failover, not on HTTP status rejection", async () => {
    const image = makeImage("image-stale-dns");
    const statusImage = makeImage("image-http-500");

    startAttachmentUpload({ environmentId: firstEnvironment, image: statusImage });
    await Promise.resolve();
    const statusSettled = awaitAttachmentUploads([statusImage.id]);
    TestXmlHttpRequest.requests[0]!.complete(500);
    await statusSettled;
    expect(mocks.runAtomCommand).not.toHaveBeenCalledWith(
      expect.anything(),
      mocks.checkHttpOrigin,
      expect.anything(),
      expect.anything(),
    );
    releaseAttachmentUpload(statusImage.id);

    startAttachmentUpload({ environmentId: firstEnvironment, image });
    await Promise.resolve();
    const failedSettled = awaitAttachmentUploads([image.id]);
    TestXmlHttpRequest.requests[1]!.fail();
    await failedSettled;

    expect(readAttachmentUpload(image.id)).toMatchObject({
      status: "failed",
      environmentId: firstEnvironment,
    });
    expect(mocks.runAtomCommand).toHaveBeenCalledWith(
      expect.anything(),
      mocks.checkHttpOrigin,
      firstEnvironment,
      { reportFailure: false, reportDefect: false },
    );

    // Simulates supervisor switching to a working route (connected -> connecting -> connected).
    mocks.readPreparedConnection.mockReturnValue({ httpBaseUrl: "https://renamed.test/" });
    setConnected(firstEnvironment, false);
    setConnected(firstEnvironment, true);
    await vi.waitFor(() => expect(TestXmlHttpRequest.requests).toHaveLength(3));
    expect(TestXmlHttpRequest.requests[2]!.url).toContain("https://renamed.test/");
    const retriedSettled = awaitAttachmentUploads([image.id]);
    TestXmlHttpRequest.requests[2]!.complete();
    await retriedSettled;
    expect(readAttachmentUpload(image.id)).toMatchObject({
      status: "ready",
      environmentId: firstEnvironment,
    });
  });

  it("never uploads a removed file again on reconnect, and uploads it once undo restores it", async () => {
    const file = makeFile("removed-after-failure");
    const input = { environmentId: firstEnvironment, image: file };
    startAttachmentUpload(input);
    await Promise.resolve();
    const failed = awaitAttachmentUploads([file.id]);
    TestXmlHttpRequest.requests[0]!.fail();
    await failed;
    expect(readAttachmentUpload(file.id)?.status).toBe("failed");

    stopRemovedAttachmentUpload(file.id);
    const bystander = makeFile("bystander");
    startAttachmentUpload({ environmentId: firstEnvironment, image: bystander });
    await Promise.resolve();
    const bystanderFailed = awaitAttachmentUploads([bystander.id]);
    TestXmlHttpRequest.requests[1]!.fail();
    await bystanderFailed;
    setConnected(firstEnvironment, false);
    setConnected(firstEnvironment, true);
    // The file still in the draft retries, which shows the reconnect was handled.
    await vi.waitFor(() => expect(TestXmlHttpRequest.requests).toHaveLength(3));
    expect(TestXmlHttpRequest.requests[2]!.body).toBe(bystander.file);
    expect(readAttachmentUpload(file.id)).toBeUndefined();

    startAttachmentUpload(input);
    await vi.waitFor(() => expect(TestXmlHttpRequest.requests).toHaveLength(4));
    const restored = awaitAttachmentUploads([file.id]);
    TestXmlHttpRequest.requests[3]!.complete();
    await restored;
    expect(readAttachmentUpload(file.id)?.status).toBe("ready");

    // Undo also needs the finished upload of a removed file.
    stopRemovedAttachmentUpload(file.id);
    expect(readAttachmentUpload(file.id)?.status).toBe("ready");
  });

  it("uses a single POST for files over 32 MiB when chunkedUploads is absent", async () => {
    const file = makeLargeFile("legacy-large");
    startAttachmentUpload({ environmentId: firstEnvironment, image: file });
    await Promise.resolve();

    expect(TestXmlHttpRequest.requests).toHaveLength(1);
    const request = TestXmlHttpRequest.requests[0]!;
    expect(request.url).toBe(
      "https://environment.test/api/attachments/upload/pending-environment-1-legacy-large.bin",
    );
    expect(request.body).toBe(file.file);

    const settled = awaitAttachmentUploads([file.id]);
    request.complete(204);
    await settled;

    expect(TestXmlHttpRequest.requests).toHaveLength(1);
    expect(readAttachmentUpload(file.id)).toEqual({
      status: "ready",
      environmentId: firstEnvironment,
      attachmentId: "pending-environment-1-legacy-large.bin",
    });
  });

  it("uploads files over 32 MiB in sequential 32 MiB offset slices with cumulative progress", async () => {
    setServerChunkedUploads(firstEnvironment, true);
    const file = makeLargeFile("chunked-large");
    const totalBytes = file.sizeBytes;
    const baseUrl =
      "https://environment.test/api/attachments/upload/pending-environment-1-chunked-large.bin";

    startAttachmentUpload({ environmentId: firstEnvironment, image: file });
    await Promise.resolve();

    expect(TestXmlHttpRequest.requests).toHaveLength(1);
    const firstChunk = TestXmlHttpRequest.requests[0]!;
    expect(firstChunk.url).toBe(`${baseUrl}?offset=0`);
    expect(firstChunk.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(firstChunk.body?.size).toBe(ATTACHMENT_UPLOAD_CHUNK_BYTES);

    const halfChunk = ATTACHMENT_UPLOAD_CHUNK_BYTES / 2;
    firstChunk.progress(halfChunk, ATTACHMENT_UPLOAD_CHUNK_BYTES);
    expect(readAttachmentUpload(file.id)).toMatchObject({
      status: "uploading",
      progress: halfChunk / totalBytes,
    });
    firstChunk.complete(202, {
      [ATTACHMENT_UPLOAD_OFFSET_HEADER]: String(ATTACHMENT_UPLOAD_CHUNK_BYTES),
    });
    await Promise.resolve();

    expect(TestXmlHttpRequest.requests).toHaveLength(2);
    const secondChunk = TestXmlHttpRequest.requests[1]!;
    expect(secondChunk.url).toBe(`${baseUrl}?offset=${ATTACHMENT_UPLOAD_CHUNK_BYTES}`);
    expect(secondChunk.body?.size).toBe(ATTACHMENT_UPLOAD_CHUNK_BYTES);

    secondChunk.progress(halfChunk, ATTACHMENT_UPLOAD_CHUNK_BYTES);
    expect(readAttachmentUpload(file.id)).toMatchObject({
      status: "uploading",
      progress: (ATTACHMENT_UPLOAD_CHUNK_BYTES + halfChunk) / totalBytes,
    });
    secondChunk.complete(202, {
      [ATTACHMENT_UPLOAD_OFFSET_HEADER]: String(ATTACHMENT_UPLOAD_CHUNK_BYTES * 2),
    });
    await Promise.resolve();

    expect(TestXmlHttpRequest.requests).toHaveLength(3);
    const thirdChunk = TestXmlHttpRequest.requests[2]!;
    expect(thirdChunk.url).toBe(`${baseUrl}?offset=${ATTACHMENT_UPLOAD_CHUNK_BYTES * 2}`);
    expect(thirdChunk.body?.size).toBe(5);
    expect(new Uint8Array(await thirdChunk.body!.arrayBuffer())).toEqual(
      new Uint8Array([1, 2, 3, 4, 5]),
    );

    thirdChunk.progress(5, 5);
    expect(readAttachmentUpload(file.id)).toMatchObject({
      status: "uploading",
      progress: 1,
    });
    const settled = awaitAttachmentUploads([file.id]);
    thirdChunk.complete(204);
    await settled;

    expect(readAttachmentUpload(file.id)).toEqual({
      status: "ready",
      environmentId: firstEnvironment,
      attachmentId: "pending-environment-1-chunked-large.bin",
    });
  });

  it("resynchronizes chunked uploads on 409 Upload-Offset and stops after the retry cap", async () => {
    setServerChunkedUploads(firstEnvironment, true);
    const prefix = new Uint8Array(1024);
    const markerAndRest = new Uint8Array(ATTACHMENT_UPLOAD_CHUNK_BYTES);
    markerAndRest.set([9, 8, 7, 6], 0);
    const file = makeLargeFile("resync-large", [prefix, markerAndRest, new Uint8Array([42])]);
    const baseUrl =
      "https://environment.test/api/attachments/upload/pending-environment-1-resync-large.bin";

    startAttachmentUpload({ environmentId: firstEnvironment, image: file });
    await Promise.resolve();

    TestXmlHttpRequest.requests[0]!.complete(202, {
      [ATTACHMENT_UPLOAD_OFFSET_HEADER]: String(ATTACHMENT_UPLOAD_CHUNK_BYTES),
    });
    await Promise.resolve();

    expect(TestXmlHttpRequest.requests[1]!.url).toBe(
      `${baseUrl}?offset=${ATTACHMENT_UPLOAD_CHUNK_BYTES}`,
    );
    TestXmlHttpRequest.requests[1]!.complete(409, {
      "Upload-Offset": "1024",
    });
    await Promise.resolve();

    const resyncedChunk = TestXmlHttpRequest.requests[2]!;
    expect(resyncedChunk.url).toBe(`${baseUrl}?offset=1024`);
    expect(resyncedChunk.body?.size).toBe(ATTACHMENT_UPLOAD_CHUNK_BYTES);
    expect(new Uint8Array(await resyncedChunk.body!.slice(0, 4).arrayBuffer())).toEqual(
      new Uint8Array([9, 8, 7, 6]),
    );

    resyncedChunk.complete(202, {
      [ATTACHMENT_UPLOAD_OFFSET_HEADER]: String(1024 + ATTACHMENT_UPLOAD_CHUNK_BYTES),
    });
    await Promise.resolve();

    expect(TestXmlHttpRequest.requests[3]!.url).toBe(
      `${baseUrl}?offset=${1024 + ATTACHMENT_UPLOAD_CHUNK_BYTES}`,
    );
    expect(TestXmlHttpRequest.requests[3]!.body?.size).toBe(1);
    const settled = awaitAttachmentUploads([file.id]);
    TestXmlHttpRequest.requests[3]!.complete(204);
    await settled;

    expect(readAttachmentUpload(file.id)).toEqual({
      status: "ready",
      environmentId: firstEnvironment,
      attachmentId: "pending-environment-1-resync-large.bin",
    });

    const stuck = makeLargeFile("stuck-409");
    startAttachmentUpload({ environmentId: firstEnvironment, image: stuck });
    await Promise.resolve();

    const stuckStart = TestXmlHttpRequest.requests.length - 1;
    const stuckSettled = awaitAttachmentUploads([stuck.id]);
    for (let attempt = 0; attempt < 3; attempt++) {
      TestXmlHttpRequest.requests[stuckStart + attempt]!.complete(409, {
        [ATTACHMENT_UPLOAD_OFFSET_HEADER]: "0",
      });
      await Promise.resolve();
    }
    expect(TestXmlHttpRequest.requests).toHaveLength(stuckStart + 4);
    TestXmlHttpRequest.requests[stuckStart + 3]!.complete(409, {
      [ATTACHMENT_UPLOAD_OFFSET_HEADER]: "0",
    });
    await stuckSettled;

    expect(readAttachmentUpload(stuck.id)).toMatchObject({
      status: "failed",
      environmentId: firstEnvironment,
      reason: "Upload rejected (409)",
    });
  });

  it.each([
    { label: "a 200 without Upload-Offset", status: 200, offset: null },
    { label: "a 202 that reaches the file size", status: 202, offset: "end" },
    { label: "a 409 at end of file", status: 409, offset: "end" },
  ] as const)("fails a chunked upload that ends with $label instead of a 204", async (scenario) => {
    setServerChunkedUploads(firstEnvironment, true);
    const file = makeLargeFile(`unfinalized-${scenario.status}`);
    startAttachmentUpload({ environmentId: firstEnvironment, image: file });
    await Promise.resolve();

    const settled = awaitAttachmentUploads([file.id]);
    TestXmlHttpRequest.requests[0]!.complete(
      scenario.status,
      scenario.offset === null
        ? undefined
        : { [ATTACHMENT_UPLOAD_OFFSET_HEADER]: String(file.sizeBytes) },
    );
    await settled;

    expect(TestXmlHttpRequest.requests).toHaveLength(1);
    expect(readAttachmentUpload(file.id)).toMatchObject({
      status: "failed",
      reason: `Upload rejected (${scenario.status})`,
    });
  });
});
