import type { EditQueuedRunInput } from "@t3tools/client-runtime/operations";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  MessageId,
  RunId,
  EnvironmentId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  ChatAttachmentId,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_UPLOAD_FILE_BYTES,
} from "@t3tools/contracts/chatAttachment";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  formatComposerContextReference,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";

import {
  addPastedImages,
  addPastedTextAttachment,
  clearDraftAttachments,
  draftImportsPending,
  moveDraftAttachments,
  readDraftAttachments,
  restoreDraftAttachments,
  takeDraftAttachments,
  uploadAttachmentsForSend,
} from "./composerAttachments.ts";
import {
  composerDraftContext,
  readComposerDraft,
  setComposerDraftText,
  setNewChatTarget,
} from "./composerDrafts.ts";
import { ATTACHMENT_UPLOAD_CHUNK_BYTES } from "@t3tools/contracts/assets";
import { addSharedAttachmentFiles, uploadStatusesAtom } from "./composerAttachments.ts";

const {
  registry,
  phaseAtoms,
  configAtoms,
  connectionAtoms,
  importAttachmentFiles,
  runAttachmentUploadCycle,
  uploadCacheFile,
  uploadCacheFileSlice,
  cacheFilesSize,
  cachedSizes,
  runAtomCommand,
} = vi.hoisted(() => ({
  registry: { current: undefined as unknown },
  phaseAtoms: new Map<string, unknown>(),
  configAtoms: new Map<string, unknown>(),
  connectionAtoms: new Map<string, unknown>(),
  importAttachmentFiles: vi.fn(),
  runAttachmentUploadCycle: vi.fn(),
  uploadCacheFile: vi.fn(),
  uploadCacheFileSlice: vi.fn(),
  cacheFilesSize: vi.fn(),
  cachedSizes: new Map<string, number>(),
  runAtomCommand: vi.fn(),
}));
cacheFilesSize.mockImplementation(async (path: string) => cachedSizes.get(path) ?? 0);

vi.mock("app-t3uikit", () => ({
  T3UIKit: class {
    importAttachmentFiles = importAttachmentFiles;
  },
}));
vi.mock("nitro-ui-core", () => ({ Platform: { OS: "ios" } }));
vi.mock("./preferences.ts", () => ({
  readPreferences: () => ({ resizeImageAttachments: true }),
}));
vi.mock("../platform/native.ts", () => ({
  randomUUID: () => "id",
  t3Platform: () => ({
    readDocumentFile: async () => undefined,
    readCacheFile: async () => undefined,
    writeDocumentFile: async () => {},
    writeCacheFile: async () => {},
    uploadCacheFile,
    uploadCacheFileSlice,
    cacheFilesSize,
    cancelUpload: () => {},
    removeCacheFiles: async () => {},
  }),
}));
vi.mock("../ui/uikit.ts", () => ({ showAlert: async () => {} }));
vi.mock("../i18n/messages.ts", async () => ({ m: (await import("gt-i18n")).mSource }));
vi.mock("../connection/runtime.ts", () => ({ connectionAtomRuntime: {} }));
vi.mock("./assets.ts", () => ({ assetEnvironment: {} }));
vi.mock("./registry.ts", () => ({
  get appAtomRegistry() {
    return registry.current;
  },
}));
vi.mock("./environments.ts", () => ({
  environmentPresentations: { connectionPhaseAtom: (id: string) => phaseAtoms.get(id) },
}));
vi.mock("./server.ts", () => ({
  environmentSession: {
    sessionStateAtom: () => Atom.make({ scopes: [AuthOrchestrationOperateScope] }),
    preparedConnectionValueAtom: (id: string) =>
      connectionAtoms.get(id) ??
      Atom.make(
        Option.some({
          target: { _tag: "PrimaryConnectionTarget" as const },
          httpBaseUrl: "http://host",
        }),
      ),
  },
  readEnvironmentScope: () => true,
  serverEnvironment: { configValueAtom: (id: string) => configAtoms.get(id) },
  sessionHasScope: () => true,
}));
vi.mock("@t3tools/client-runtime/state/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/state/runtime")>()),
  runAtomCommand,
}));
vi.mock("@t3tools/client-runtime/state/attachments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/state/attachments")>()),
  createAttachmentEnvironmentAtoms: () => ({}),
  runAttachmentUploadCycle,
  verifyPersistedAttachmentUpload: () => Effect.succeed({ status: "verified" }),
}));

// One module instance for the file: re-importing it per test re-evaluates the workspace packages
// it pulls in, which under a loaded CI runner outlasted the test timeout. Each test gets its own
// environment and draft key instead, since the module keys all of its state by those.
const atoms = AtomRegistry.make();
registry.current = atoms;

function environment<Phase extends string, Config>(
  name: string,
  phase: Phase,
  config: Config,
  connection = {
    target: { _tag: "PrimaryConnectionTarget" as const },
    httpBaseUrl: "http://host",
  },
) {
  const environmentId = EnvironmentId.make(name);
  const phaseAtom = Atom.make<Phase>(phase).pipe(Atom.keepAlive);
  const configAtom = Atom.make<Config | null>(config).pipe(Atom.keepAlive);
  const connectionAtom = Atom.make(Option.some(connection)).pipe(Atom.keepAlive);
  phaseAtoms.set(environmentId, phaseAtom);
  configAtoms.set(environmentId, configAtom);
  connectionAtoms.set(environmentId, connectionAtom);
  return { environmentId, phaseAtom, configAtom, connectionAtom };
}

it("uploads a picked attachment once, after its environment has reconnected", () => {
  const serverConfig = { environment: { capabilities: {} } };
  const {
    environmentId,
    phaseAtom: phase,
    configAtom: config,
  } = environment<"reconnecting" | "connected", typeof serverConfig>(
    "reconnect",
    "reconnecting",
    serverConfig,
  );
  runAttachmentUploadCycle.mockClear();
  runAttachmentUploadCycle.mockReturnValue(
    Effect.succeed({ status: "uploaded", attachmentId: "uploaded" }),
  );

  // Android drops the socket while a system picker covers the app; the pick lands before it is back.
  restoreDraftAttachments("reconnect-draft", environmentId, [
    {
      id: "attachment",
      kind: "image",
      path: "composer-attachments/photo.png",
      name: "photo.png",
      mimeType: "image/png",
      sizeBytes: 1,
      width: 1,
      height: 1,
      thumbnailPath: "",
    },
  ]);
  expect(runAttachmentUploadCycle).not.toHaveBeenCalled();

  atoms.set(phase, "connected");
  expect(runAttachmentUploadCycle).toHaveBeenCalledTimes(1);

  atoms.set(phase, "reconnecting");
  atoms.set(config, null);
  atoms.set(phase, "connected");
  atoms.set(config, serverConfig);
  expect(runAttachmentUploadCycle).toHaveBeenCalledTimes(1);
});

it("sends a folded paste as pasted text, and a picked file without a source", async () => {
  const { environmentId } = environment("paste", "reconnecting", {
    environment: { capabilities: { fileAttachments: { maxUploadBytes: 1_000_000 } } },
  });
  runAttachmentUploadCycle.mockReturnValue(
    Effect.succeed({ status: "uploaded", attachmentId: "uploaded" }),
  );

  await addPastedTextAttachment({ key: "paste-draft", environmentId, text: "a long paste" });
  const result = await uploadAttachmentsForSend(environmentId, [
    ...readDraftAttachments("paste-draft"),
    {
      id: "picked",
      kind: "file",
      path: "composer-attachments/notes.txt",
      name: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 1,
      width: 0,
      height: 0,
      thumbnailPath: "",
    },
  ]);

  expect(result._tag === "Ready" && result.references).toEqual([
    expect.objectContaining({ type: "file", source: { _tag: "pasted-text" } }),
    expect.not.objectContaining({ source: expect.anything() }),
  ]);

  // Reopening the same queued edit reuses its key while the canceled paste is still writing.
  const canceled = addPastedTextAttachment({ key: "queued-edit", environmentId, text: "old" });
  clearDraftAttachments("queued-edit", environmentId);
  expect(draftImportsPending("queued-edit")).toBe(false);
  const reopened = addPastedTextAttachment({
    key: "queued-edit",
    environmentId,
    text: "a long paste",
    existingAttachmentNames: ["pasted-text.txt"],
  });
  await Promise.all([canceled, reopened]);
  expect(readDraftAttachments("queued-edit").map(({ name }) => name)).toEqual([
    "pasted-text-2.txt",
  ]);
});

it("keeps a pasted picture ahead of a text pasted while the picture was copied", async () => {
  const { environmentId } = environment("added-order", "reconnecting", {
    environment: { capabilities: { fileAttachments: { maxUploadBytes: 1_000_000 } } },
  });
  const key = "added-order-draft";
  const copied = Promise.withResolvers<unknown>();
  importAttachmentFiles.mockReturnValueOnce(copied.promise);
  const picture = addPastedImages({
    key,
    environmentId,
    existingCount: 0,
    fileURLs: ["file:///tmp/picture.png"],
    providerFailed: false,
    onFailure: () => {},
  });
  await addPastedTextAttachment({ key, environmentId, text: "a long paste" });
  copied.resolve({
    attachments: [
      {
        path: "attachments/picture.png",
        name: "picture.png",
        mimeType: "image/png",
        sizeBytes: 12,
        width: 1,
        height: 1,
        thumbnailPath: "",
      },
    ],
    failedNames: [],
  });
  await picture;

  expect(readDraftAttachments(key).map(({ name }) => name)).toEqual([
    "picture.png",
    "pasted-text.txt",
  ]);
});

it("keeps a moved draft's text ahead of a picture still being copied when it moved", async () => {
  const { environmentId } = environment("moved-order", "reconnecting", {
    environment: { capabilities: { fileAttachments: { maxUploadBytes: 1_000_000 } } },
  });
  await addPastedTextAttachment({ key: "moved-order-edit", environmentId, text: "a long paste" });
  const copied = Promise.withResolvers<unknown>();
  importAttachmentFiles.mockReturnValueOnce(copied.promise);
  const picture = addPastedImages({
    key: "moved-order-edit",
    environmentId,
    existingCount: 0,
    fileURLs: ["file:///tmp/picture.png"],
    providerFailed: false,
    onFailure: () => {},
  });
  moveDraftAttachments("moved-order-edit", "moved-order-thread", environmentId);
  copied.resolve({
    attachments: [
      {
        path: "attachments/picture.png",
        name: "picture.png",
        mimeType: "image/png",
        sizeBytes: 12,
        width: 1,
        height: 1,
        thumbnailPath: "",
      },
    ],
    failedNames: [],
  });
  await picture;

  expect(readDraftAttachments("moved-order-thread").map(({ name }) => name)).toEqual([
    "pasted-text.txt",
    "picture.png",
  ]);
});

it("lands a paste still being written in the draft its queued edit moved to", async () => {
  const { environmentId } = environment("paste-moved", "reconnecting", {
    environment: { capabilities: { fileAttachments: { maxUploadBytes: 1_000_000 } } },
  });
  const paste = addPastedTextAttachment({ key: "moved-edit", environmentId, text: "a long paste" });

  moveDraftAttachments("moved-edit", "moved-thread", environmentId);
  expect(draftImportsPending("moved-edit")).toBe(false);
  expect(draftImportsPending("moved-thread")).toBe(true);
  await paste;

  expect(readDraftAttachments("moved-edit")).toEqual([]);
  expect(readDraftAttachments("moved-thread")).toHaveLength(1);
  expect(draftImportsPending("moved-thread")).toBe(false);
});

it("keeps a new chat queued when its upload hits a temporary server error", async () => {
  const { environmentId } = environment("temporary-error", "reconnecting", {
    environment: { capabilities: { fileAttachments: { maxUploadBytes: 1_000_000 } } },
  });
  runAttachmentUploadCycle.mockImplementation(
    (input: { transport: (url: string) => Effect.Effect<void, Error> }) =>
      input.transport("http://host/upload").pipe(
        Effect.match({
          onSuccess: () => ({ status: "uploaded", attachmentId: "uploaded" }),
          onFailure: (error) => ({ status: "failed", attachmentId: null, error }),
        }),
      ),
  );
  const send = () =>
    uploadAttachmentsForSend(environmentId, [
      {
        id: "picked",
        kind: "file",
        path: "composer-attachments/RpcClientError.log",
        name: "RpcClientError.log",
        mimeType: "text/plain",
        sizeBytes: 1,
        width: 0,
        height: 0,
        thumbnailPath: "",
      },
    ]);

  cachedSizes.set("composer-attachments/RpcClientError.log", 1);
  uploadCacheFile.mockResolvedValueOnce(503);
  expect(await send()).toMatchObject({ _tag: "Failed", temporary: true });

  uploadCacheFile.mockResolvedValueOnce(413);
  expect(await send()).toMatchObject({ _tag: "Failed", temporary: false });

  // A native rejection fails the same way on every attempt, whatever its name says.
  runAtomCommand.mockClear();
  uploadCacheFile.mockRejectedValueOnce(new Error("file not found"));
  expect(await send()).toMatchObject({
    _tag: "Failed",
    temporary: false,
    message: "Could not upload 'RpcClientError.log'. Check the connection and retry.",
  });

  // Only a rejection with the cached file intact blames the connection.
  expect(runAtomCommand).toHaveBeenCalledTimes(1);
  runAtomCommand.mockClear();
  cacheFilesSize.mockResolvedValueOnce(2);
  uploadCacheFile.mockRejectedValueOnce(new Error("file not found"));
  expect(await send()).toMatchObject({
    _tag: "Failed",
    temporary: false,
    message: "'RpcClientError.log' is incomplete or could not be read.",
  });
  expect(runAtomCommand).not.toHaveBeenCalled();
});

it("keeps a refused send's finished upload when its attachments go back in the draft", async () => {
  const { environmentId } = environment("refused-send", "connected", {
    environment: { capabilities: {} },
  });
  runAttachmentUploadCycle.mockClear();
  runAttachmentUploadCycle.mockReturnValue(
    Effect.succeed({ status: "uploaded", attachmentId: "uploaded" }),
  );
  const photo = {
    id: "attachment",
    kind: "image",
    path: "composer-attachments/photo.png",
    name: "photo.png",
    mimeType: "image/png",
    sizeBytes: 1,
    width: 1,
    height: 1,
    thumbnailPath: "",
  } as const;
  restoreDraftAttachments("refused-draft", environmentId, [photo]);
  await uploadAttachmentsForSend(environmentId, [photo]);

  // Composer releases a refused send's hold before it puts the attachments back.
  takeDraftAttachments("refused-draft", environmentId, [photo])();
  restoreDraftAttachments("refused-draft", environmentId, [photo]);

  expect(await uploadAttachmentsForSend(environmentId, [photo])).toMatchObject({ _tag: "Ready" });
  expect(runAttachmentUploadCycle).toHaveBeenCalledTimes(1);
});

it("keeps a late paste saved with the draft while the outbox takes it", async () => {
  const { environmentId } = environment("new-chat", "reconnecting", {
    environment: { capabilities: { fileAttachments: { maxUploadBytes: 1_000_000 } } },
  });
  const target = {
    environmentId,
    threadId: ThreadId.make("draft"),
    projectId: ProjectId.make("project"),
    workspaceMode: null,
    baseBranch: null,
    startFromOrigin: null,
    repositories: null,
  };
  setNewChatTarget(target, { runtimeMode: "approval-required", attachments: [] });
  const key = `${environmentId}:draft`;

  await addPastedTextAttachment({ key, environmentId, text: "a long paste" });

  const attachments = readDraftAttachments(key);
  expect(attachments).toHaveLength(1);
  const release = takeDraftAttachments(key, environmentId, attachments);
  expect(readDraftAttachments(key)).toHaveLength(0);
  release();
  expect(readComposerDraft(key).newChatPicks).toEqual({
    runtimeMode: "approval-required",
    attachments,
  });
});

it("stages >50 MiB attachments up to 2 GiB on chunked servers and streams 32 MiB slices with cumulative progress", async () => {
  const { environmentId } = environment("chunked-upload", "reconnecting", {
    environment: {
      capabilities: {
        fileAttachments: {
          maxUploadBytes: PROVIDER_SEND_TURN_MAX_UPLOAD_FILE_BYTES,
          chunkedUploads: true as const,
        },
      },
    },
  });
  const totalBytes = ATTACHMENT_UPLOAD_CHUNK_BYTES * 2 + 16 * 1024 * 1024;
  cachedSizes.set("composer-attachments/demo.mp4", totalBytes);
  importAttachmentFiles.mockReset();
  importAttachmentFiles.mockResolvedValueOnce({
    attachments: [
      {
        kind: "video",
        path: "composer-attachments/demo.mp4",
        name: "demo.mp4",
        mimeType: "video/mp4",
        sizeBytes: totalBytes,
        width: 1920,
        height: 1080,
        thumbnailPath: "",
      },
    ],
    failedNames: [],
  });

  const shared = await addSharedAttachmentFiles({
    key: "chunked-draft",
    environmentId,
    fileURLs: ["file:///tmp/demo.mp4"],
  });
  expect(shared).toEqual({ addedCount: 1, warnings: [] });
  expect(importAttachmentFiles).toHaveBeenCalledWith(
    ["file:///tmp/demo.mp4"],
    expect.objectContaining({ maxVideoBytes: PROVIDER_SEND_TURN_MAX_UPLOAD_FILE_BYTES }),
  );

  runAttachmentUploadCycle.mockImplementation(
    (input: { transport: (url: string) => Effect.Effect<void, Error> }) =>
      input.transport("http://host/upload").pipe(
        Effect.match({
          onSuccess: () => ({ status: "uploaded", attachmentId: "chunked-id" }),
          onFailure: (error) => ({ status: "failed", attachmentId: null, error }),
        }),
      ),
  );
  uploadCacheFile.mockClear();
  uploadCacheFileSlice.mockReset();
  const observedProgress: number[] = [];
  const draft = readDraftAttachments("chunked-draft");
  const statusKey = `${environmentId}:${draft[0]!.id}`;

  uploadCacheFileSlice
    .mockImplementationOnce(
      async (
        _id: string,
        _url: string,
        _path: string,
        _offset: number,
        _length: number,
        _contentType: string,
        onProgress: (fraction: number) => void,
      ) => {
        onProgress(0.5);
        const status = atoms.get(uploadStatusesAtom)[statusKey];
        if (status?.status === "uploading") observedProgress.push(status.progress);
        return { status: 202, uploadOffset: ATTACHMENT_UPLOAD_CHUNK_BYTES };
      },
    )
    .mockImplementationOnce(
      async (
        _id: string,
        _url: string,
        _path: string,
        _offset: number,
        _length: number,
        _contentType: string,
        onProgress: (fraction: number) => void,
      ) => {
        onProgress(0.5);
        const status = atoms.get(uploadStatusesAtom)[statusKey];
        if (status?.status === "uploading") observedProgress.push(status.progress);
        return { status: 202, uploadOffset: ATTACHMENT_UPLOAD_CHUNK_BYTES * 2 };
      },
    )
    .mockImplementationOnce(
      async (
        _id: string,
        _url: string,
        _path: string,
        _offset: number,
        _length: number,
        _contentType: string,
        onProgress: (fraction: number) => void,
      ) => {
        onProgress(0.5);
        const mid = atoms.get(uploadStatusesAtom)[statusKey];
        if (mid?.status === "uploading") observedProgress.push(mid.progress);
        onProgress(1);
        const done = atoms.get(uploadStatusesAtom)[statusKey];
        if (done?.status === "uploading") observedProgress.push(done.progress);
        return { status: 204, uploadOffset: -1 };
      },
    );

  const result = await uploadAttachmentsForSend(environmentId, draft);
  expect(result).toEqual({
    _tag: "Ready",
    references: [
      {
        type: "file",
        id: "chunked-id",
        name: "demo.mp4",
        mimeType: "video/mp4",
        sizeBytes: totalBytes,
      },
    ],
  });
  expect(uploadCacheFile).not.toHaveBeenCalled();
  expect(uploadCacheFileSlice).toHaveBeenCalledTimes(3);
  expect(uploadCacheFileSlice.mock.calls.map((call) => [call[1], call[3], call[4]])).toEqual([
    ["http://host/upload?offset=0", 0, ATTACHMENT_UPLOAD_CHUNK_BYTES],
    [
      `http://host/upload?offset=${ATTACHMENT_UPLOAD_CHUNK_BYTES}`,
      ATTACHMENT_UPLOAD_CHUNK_BYTES,
      ATTACHMENT_UPLOAD_CHUNK_BYTES,
    ],
    [
      `http://host/upload?offset=${ATTACHMENT_UPLOAD_CHUNK_BYTES * 2}`,
      ATTACHMENT_UPLOAD_CHUNK_BYTES * 2,
      16 * 1024 * 1024,
    ],
  ]);
  expect(observedProgress).toEqual([0.2, 0.6, 0.9, 1]);
});

it("keeps a cold-start share above 50 MiB until the server's limit can judge it at send", async () => {
  type Config = { environment: { capabilities: { fileAttachments: { maxUploadBytes: number } } } };
  const { environmentId, configAtom } = environment<"connecting", Config>(
    "cold-share",
    "connecting",
    null as unknown as Config,
  );
  const sizeBytes = 80 * 1024 * 1024;
  importAttachmentFiles.mockReset();
  importAttachmentFiles.mockResolvedValueOnce({
    attachments: [
      {
        kind: "file",
        path: "composer-attachments/big.zip",
        name: "big.zip",
        mimeType: "application/zip",
        sizeBytes,
        width: 0,
        height: 0,
        thumbnailPath: "",
      },
    ],
    failedNames: [],
  });

  expect(
    await addSharedAttachmentFiles({
      key: "cold-share-draft",
      environmentId,
      fileURLs: ["file:///tmp/big.zip"],
    }),
  ).toEqual({ addedCount: 1, warnings: [] });
  expect(importAttachmentFiles).toHaveBeenCalledWith(
    ["file:///tmp/big.zip"],
    expect.objectContaining({ maxVideoBytes: PROVIDER_SEND_TURN_MAX_UPLOAD_FILE_BYTES }),
  );

  // A server without chunked uploads still refuses it, by size, when the send runs.
  atoms.set(configAtom, {
    environment: { capabilities: { fileAttachments: { maxUploadBytes: 50 * 1024 * 1024 } } },
  });
  expect(
    await uploadAttachmentsForSend(environmentId, readDraftAttachments("cold-share-draft")),
  ).toMatchObject({
    _tag: "Failed",
    temporary: false,
    message: expect.stringContaining("big.zip"),
  });
});

it("resynchronizes chunked upload offset on 409 and fails past the 3-resync cap", async () => {
  const { environmentId } = environment("chunked-resync", "reconnecting", {
    environment: {
      capabilities: {
        fileAttachments: {
          maxUploadBytes: PROVIDER_SEND_TURN_MAX_UPLOAD_FILE_BYTES,
          chunkedUploads: true as const,
        },
      },
    },
  });
  runAttachmentUploadCycle.mockImplementation(
    (input: { transport: (url: string) => Effect.Effect<void, Error> }) =>
      input.transport("http://host/upload?token=1").pipe(
        Effect.match({
          onSuccess: () => ({ status: "uploaded", attachmentId: "resynced-id" }),
          onFailure: (error) => ({ status: "failed", attachmentId: null, error }),
        }),
      ),
  );
  const totalBytes = ATTACHMENT_UPLOAD_CHUNK_BYTES + 4096;
  cachedSizes.set("composer-attachments/archive.tar", totalBytes);
  const makeAttachment = (id: string) => ({
    id,
    kind: "file" as const,
    path: "composer-attachments/archive.tar",
    name: "archive.tar",
    mimeType: "application/x-tar",
    sizeBytes: totalBytes,
    width: 0,
    height: 0,
    thumbnailPath: "",
  });

  uploadCacheFileSlice.mockReset();
  uploadCacheFileSlice
    .mockResolvedValueOnce({ status: 409, uploadOffset: 1024 })
    .mockResolvedValueOnce({ status: 202, uploadOffset: 1024 + ATTACHMENT_UPLOAD_CHUNK_BYTES })
    .mockResolvedValueOnce({ status: 204, uploadOffset: -1 });

  expect(
    await uploadAttachmentsForSend(environmentId, [makeAttachment("ok-resync")]),
  ).toMatchObject({ _tag: "Ready" });
  expect(uploadCacheFileSlice.mock.calls.map((call) => [call[1], call[3], call[4]])).toEqual([
    ["http://host/upload?token=1&offset=0", 0, ATTACHMENT_UPLOAD_CHUNK_BYTES],
    ["http://host/upload?token=1&offset=1024", 1024, ATTACHMENT_UPLOAD_CHUNK_BYTES],
    [
      `http://host/upload?token=1&offset=${1024 + ATTACHMENT_UPLOAD_CHUNK_BYTES}`,
      1024 + ATTACHMENT_UPLOAD_CHUNK_BYTES,
      3072,
    ],
  ]);

  uploadCacheFileSlice.mockReset();
  uploadCacheFileSlice.mockResolvedValue({ status: 409, uploadOffset: 0 });

  expect(
    await uploadAttachmentsForSend(environmentId, [makeAttachment("too-many-resyncs")]),
  ).toMatchObject({
    _tag: "Failed",
    temporary: false,
    message: "Upload failed for 'archive.tar' (409).",
  });
  expect(uploadCacheFileSlice).toHaveBeenCalledTimes(4);
});

it.each([
  { label: "a 202 reaching EOF", status: 202, uploadOffset: "EOF", calls: 2 },
  { label: "a 409 resync to EOF", status: 409, uploadOffset: "EOF", calls: 2 },
  { label: "a 200", status: 200, uploadOffset: -1, calls: 2 },
  { label: "a 202 without Upload-Offset", status: 202, uploadOffset: -1, calls: 1 },
] as const)(
  "fails a chunked upload that ends with $label instead of an explicit 204",
  async ({ label, status, uploadOffset, calls }) => {
    const { environmentId } = environment(`chunked-final-${label}`, "reconnecting", {
      environment: {
        capabilities: {
          fileAttachments: {
            maxUploadBytes: PROVIDER_SEND_TURN_MAX_UPLOAD_FILE_BYTES,
            chunkedUploads: true as const,
          },
        },
      },
    });
    runAttachmentUploadCycle.mockImplementation(
      (input: { transport: (url: string) => Effect.Effect<void, Error> }) =>
        input.transport("http://host/upload").pipe(
          Effect.match({
            onSuccess: () => ({ status: "uploaded", attachmentId: "unconfirmed" }),
            onFailure: (error) => ({ status: "failed", attachmentId: null, error }),
          }),
        ),
    );
    const totalBytes = ATTACHMENT_UPLOAD_CHUNK_BYTES + 8;
    cachedSizes.set("composer-attachments/final.bin", totalBytes);
    uploadCacheFileSlice.mockReset();
    if (calls === 2) {
      uploadCacheFileSlice.mockResolvedValueOnce({
        status: 202,
        uploadOffset: ATTACHMENT_UPLOAD_CHUNK_BYTES,
      });
    }
    uploadCacheFileSlice.mockResolvedValueOnce({
      status,
      uploadOffset: uploadOffset === "EOF" ? totalBytes : uploadOffset,
    });

    expect(
      await uploadAttachmentsForSend(environmentId, [
        {
          id: `final-${label}`,
          kind: "file",
          path: "composer-attachments/final.bin",
          name: "final.bin",
          mimeType: "application/octet-stream",
          sizeBytes: totalBytes,
          width: 0,
          height: 0,
          thumbnailPath: "",
        },
      ]),
    ).toMatchObject({
      _tag: "Failed",
      temporary: false,
      message: `Upload failed for 'final.bin' (${status}).`,
    });
    expect(uploadCacheFileSlice).toHaveBeenCalledTimes(calls);
  },
);

it("falls back to single-request uploadCacheFile when chunkedUploads is absent", async () => {
  const { environmentId: indirectEnv } = environment(
    "legacy-indirect",
    "reconnecting",
    {
      environment: {
        capabilities: {
          fileAttachments: { maxUploadBytes: PROVIDER_SEND_TURN_MAX_UPLOAD_FILE_BYTES },
        },
      },
    },
    {
      target: { _tag: "PrimaryConnectionTarget" as const },
      httpBaseUrl: "http://example.com",
    },
  );
  const { environmentId: directEnv } = environment(
    "legacy-direct",
    "reconnecting",
    {
      environment: {
        capabilities: {
          fileAttachments: { maxUploadBytes: PROVIDER_SEND_TURN_MAX_UPLOAD_FILE_BYTES },
        },
      },
    },
    {
      target: { _tag: "PrimaryConnectionTarget" as const },
      httpBaseUrl: "http://127.0.0.1:3773",
    },
  );
  const largeFile = {
    id: "large-legacy",
    kind: "file" as const,
    path: "composer-attachments/bundle.bin",
    name: "bundle.bin",
    mimeType: "application/octet-stream",
    sizeBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES + 1024,
    width: 0,
    height: 0,
    thumbnailPath: "",
  };

  // Non-direct connection without chunkedUploads clamps at 50 MiB.
  expect(await uploadAttachmentsForSend(indirectEnv, [largeFile])).toMatchObject({
    _tag: "Failed",
    temporary: false,
  });

  // Direct loopback connection without chunkedUploads allows >50 MiB via single-request uploadCacheFile.
  runAttachmentUploadCycle.mockImplementation(
    (input: { transport: (url: string) => Effect.Effect<void, Error> }) =>
      input.transport("http://127.0.0.1:3773/upload").pipe(
        Effect.match({
          onSuccess: () => ({ status: "uploaded", attachmentId: "legacy-direct-id" }),
          onFailure: (error) => ({ status: "failed", attachmentId: null, error }),
        }),
      ),
  );
  uploadCacheFile.mockClear();
  uploadCacheFileSlice.mockReset();
  uploadCacheFile.mockResolvedValueOnce(204);

  expect(await uploadAttachmentsForSend(directEnv, [largeFile])).toMatchObject({
    _tag: "Ready",
  });
  expect(uploadCacheFile).toHaveBeenCalledTimes(1);
  expect(uploadCacheFileSlice).not.toHaveBeenCalled();
});

it("attaches a document pasted on iOS under its original name, within the server's file cap", async () => {
  const { environmentId } = environment("paste-file", "reconnecting", {
    environment: { capabilities: { fileAttachments: { maxUploadBytes: 10 } } },
  });
  const staged = "0F4C2A52-9A31-4F0E-8C55-1B2D3E4F5A6B";
  const file = (name: string, sizeBytes: number) => ({
    path: `composer-attachments/${name}`,
    name: `${staged}-${name}`,
    mimeType: "application/pdf",
    sizeBytes,
    kind: "file",
    width: 0,
    height: 0,
    thumbnailPath: "",
  });
  importAttachmentFiles.mockResolvedValue({
    attachments: [file("Q3 report 100%.pdf", 5), file("scan.pdf", 11)],
    failedNames: [],
  });
  const onFailure = vi.fn();

  await addPastedImages({
    key: "paste-file-draft",
    environmentId,
    existingCount: 0,
    fileURLs: [
      `file:///tmp/t3-composer-paste/${staged}-Q3%20report%20100%25.pdf`,
      `file:///tmp/t3-composer-paste/${staged}-scan.pdf`,
    ],
    providerFailed: false,
    onFailure,
  });

  expect(readDraftAttachments("paste-file-draft")).toMatchObject([
    { kind: "file", name: "Q3 report 100%.pdf", sizeBytes: 5 },
  ]);
  expect(onFailure).toHaveBeenCalledTimes(1);
});

vi.mock("../features/notifications/pushRegistration.ts", () => ({}));
vi.mock("../features/voice/voiceSession.ts", () => ({ globalVoiceSession: { cancel: vi.fn() } }));
vi.mock("./threads.ts", () => ({
  threadEnvironment: {
    snapshotAtom: () => Atom.make(null),
    editQueuedRun: {
      run: (_: unknown, { input }: { input: EditQueuedRunInput }) =>
        Effect.sync(() => {
          saved = input;
        }),
    },
  },
  environmentThreadDetails: {
    statusAtom: () => Atom.make("live"),
    quietThreadAtom: () => Atom.make({ projection: { runs: [{ id: runId, status: "queued" }] } }),
  },
}));

const runId = RunId.make("queued");
let saved: EditQueuedRunInput | undefined;

it("saves without the queued file and mention whose chips were deleted", async () => {
  const { beginQueuedRunEdit, composerDraftKey, saveQueuedRunEdit } =
    await import("./threadRun.ts");
  const { environmentId } = environment("backspace", "connected", {
    environment: { capabilities: { fileAttachments: { maxUploadBytes: 1_000_000 } } },
  });
  const ref = { environmentId, threadId: ThreadId.make("thread") };
  const file = {
    type: "file",
    id: ChatAttachmentId.make("notes"),
    name: "notes.txt",
    mimeType: "text/plain",
    sizeBytes: 12,
  } as const;
  const record = {
    version: 1,
    kind: "file",
    contextId: ComposerContextId.make("ctx-notes"),
    attachmentId: file.id,
    label: file.name,
    name: file.name,
    mimeType: file.mimeType,
    sizeBytes: file.sizeBytes,
  } as const;
  const mention = threadContextRecord({ ...ref, threadId: ThreadId.make("other") }, "Other");
  const originalText = `Summarize ${[record, mention].map(formatComposerContextReference).join(" ")}`;
  beginQueuedRunEdit(ref, {
    runId,
    messageId: MessageId.make("message"),
    originalText,
    existingAttachments: [file],
    context: { version: 1, records: [record, mention] },
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    followsThreadSelection: true,
  });
  const key = composerDraftKey(ref);
  expect(readComposerDraft(key).text).toBe(originalText);
  setComposerDraftText(key, "Summarize ");
  const text = readComposerDraft(key).text.trim();
  expect(text).toBe("Summarize");
  runAtomCommand.mockImplementationOnce((_registry, _command, request) => {
    saved = request.input;
    return Promise.resolve({ _tag: "Success", value: undefined });
  });
  expect(await saveQueuedRunEdit(ref, text, [], composerDraftContext(key, text))).toBeNull();
  expect(saved?.edit?.attachments).toEqual([]);
  expect(saved?.edit?.context?.records).toEqual([]);
});
