import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { EnvironmentThread } from "@t3tools/client-runtime/state/shell";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";
import { OutboxPairings } from "../connection/storage.ts";
import type { QueuedNewChat } from "./threadOutbox.ts";

const mocks = vi.hoisted(() => ({
  readDocumentFile: vi.fn<() => Promise<string | undefined>>(),
  readCacheFile: vi.fn(async () => undefined),
  writeDocumentFile: vi.fn(async (_name: string, _content: string) => {}),
  removeCacheFiles: vi.fn(async () => {}),
  uploadAttachmentsForSend: vi.fn(),
  setComposerDraftModelAlias: vi.fn(async () => {}),
  startTurn: vi.fn(),
}));

vi.mock("../platform/native.ts", () => ({
  t3Platform: () => mocks,
  randomUUID: () => "follow-up-message",
}));
vi.mock("../platform/deviceSignals.ts", () => ({
  currentAppState: () => "active",
  onAppStateChange: () => () => {},
}));
vi.mock("../ui/uikit.ts", () => ({ alert: vi.fn() }));
vi.mock("./composerAttachments.ts", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    unsentAttachmentsAtom: Atom.make([]),
    uploadAttachmentsForSend: mocks.uploadAttachmentsForSend,
    discardAttachmentFiles: vi.fn(),
  };
});
vi.mock("./composerDrafts.ts", () => ({
  setComposerDraftModelAlias: mocks.setComposerDraftModelAlias,
}));
vi.mock("../connection/runtime.ts", () => ({
  connectionAtomRuntime: Atom.runtime(
    Layer.succeed(OutboxPairings, Effect.succeed(new Map([[EnvironmentId.make("env"), null]]))),
  ),
}));
vi.mock("./registry.ts", () => ({ appAtomRegistry: AtomRegistry.make() }));
vi.mock("./environments.ts", () => ({
  environmentCatalog: { catalogValueAtom: Atom.make({ isReady: true, entries: new Map() }) },
  environmentPresentations: { connectionPhaseAtom: () => Atom.make(undefined) },
  environmentShell: { statusAtom: () => Atom.make("live") },
}));
vi.mock("./server.ts", () => ({
  environmentSession: { sessionStateAtom: () => Atom.make(true) },
  serverEnvironment: {},
  sessionHasScope: () => true,
}));
vi.mock("./threadList.ts", () => ({
  workspaceConnections: {
    environmentsAtom: Atom.make<ReadonlyArray<{ environmentId: string; connectionState: string }>>(
      [],
    ).pipe(Atom.keepAlive),
  },
}));
vi.mock("./preferences.ts", () => ({ readPreferences: () => ({ followUpBehavior: "steer" }) }));
vi.mock("./vcs.ts", () => ({ gitEnvironment: {} }));
vi.mock("@t3tools/client-runtime/state/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/state/runtime")>()),
  runAtomCommand: mocks.startTurn,
}));
vi.mock("../i18n/messages.ts", () => ({ m: String }));

import { appAtomRegistry } from "./registry.ts";
import { workspaceConnections } from "./threadList.ts";
import { retryQueuedChatWithModel, startThreadOutbox, threadOutboxAtom } from "./threadOutbox.ts";
import {
  composerSettingsAtom,
  environmentThreadDetails,
  selectThreadModel,
  selectThreadModelAlias,
  sendMessage,
  setComposerRuntimeMode,
} from "./threads.ts";

it("retries a rejected offline alias launch with a concrete model and its original prompt and files", async () => {
  const environmentId = EnvironmentId.make("env");
  const originalModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
  const replacement = { ...originalModel, model: "gpt-5.2" };
  const secondReplacement = { ...originalModel, model: "gpt-5.4" };
  const uploaded = { type: "file", id: "upload-1" };
  const chat: QueuedNewChat = {
    environmentId,
    threadId: ThreadId.make("thread"),
    messageId: MessageId.make("message"),
    commandId: CommandId.make("command"),
    projectId: ProjectId.make("project"),
    text: "Keep this prompt",
    title: "Keep this prompt",
    modelSelection: originalModel,
    modelAlias: "retired",
    failure: "Model alias is unavailable.",
    runtimeMode: "full-access",
    interactionMode: "default",
    projectTitle: "Project",
    projectCwd: "/repo",
    workspaceMode: "local",
    branch: "main",
    startFromOrigin: false,
    createdAt: "2026-12-11T00:00:00.000Z",
    attachments: [
      {
        id: "attachment",
        kind: "file",
        path: "/local/notes.txt",
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 12,
        width: 0,
        height: 0,
        thumbnailPath: "",
      },
    ],
  };
  const { modelAlias: _alias, ...concrete } = chat;
  const failedConcrete = {
    ...concrete,
    threadId: ThreadId.make("thread-2"),
    messageId: MessageId.make("message-2"),
    commandId: CommandId.make("command-2"),
    modelSelection: replacement,
    failure: "The replacement model is unavailable.",
  };
  mocks.readDocumentFile.mockResolvedValue(JSON.stringify({ chats: [chat, failedConcrete] }));
  mocks.uploadAttachmentsForSend.mockResolvedValue({ _tag: "Ready", references: [uploaded] });
  const delivery = Promise.withResolvers<unknown>();
  const concreteDelivery = Promise.withResolvers<unknown>();
  mocks.startTurn.mockImplementation((_registry, _command, request) => {
    if (request.input.commandId === chat.commandId) delivery.resolve(request.input);
    if (request.input.commandId === failedConcrete.commandId)
      concreteDelivery.resolve(request.input);
    return Promise.resolve({ _tag: "Success", value: {} });
  });
  const ref = { environmentId, threadId: chat.threadId };
  selectThreadModel(ref, originalModel);
  selectThreadModelAlias(ref, "retired");
  setComposerRuntimeMode(ref, "approval-required");
  expect(appAtomRegistry.get(composerSettingsAtom(ref)).modelSelection).toEqual(originalModel);
  await startThreadOutbox();
  expect(appAtomRegistry.get(threadOutboxAtom)).toEqual([chat, failedConcrete]);
  expect(mocks.startTurn).not.toHaveBeenCalled();

  expect(await retryQueuedChatWithModel(chat.messageId, replacement)).toBe(true);
  const saved = JSON.parse(mocks.writeDocumentFile.mock.lastCall![1]).chats[0];
  expect(saved).toMatchObject({
    text: chat.text,
    attachments: chat.attachments,
    modelSelection: replacement,
  });
  expect(saved).not.toHaveProperty("modelAlias");
  expect(saved).not.toHaveProperty("failure");
  expect(mocks.setComposerDraftModelAlias).toHaveBeenCalledWith("env:thread", undefined);
  expect(appAtomRegistry.get(composerSettingsAtom(ref))).toEqual({
    runtimeMode: "approval-required",
  });

  expect(await retryQueuedChatWithModel(failedConcrete.messageId, secondReplacement)).toBe(true);

  const connected = [{ environmentId, connectionState: "connected" as const }];
  appAtomRegistry.set(
    workspaceConnections.environmentsAtom as unknown as Atom.Writable<typeof connected>,
    connected,
  );
  const dispatched = await delivery.promise;
  expect(dispatched).toMatchObject({
    commandId: chat.commandId,
    modelSelection: replacement,
    message: { text: chat.text, attachments: [uploaded] },
  });
  expect(dispatched).not.toHaveProperty("modelAlias");
  expect(await concreteDelivery.promise).toMatchObject({
    commandId: failedConcrete.commandId,
    modelSelection: secondReplacement,
    message: { text: chat.text, attachments: [uploaded] },
  });
  expect(mocks.uploadAttachmentsForSend).toHaveBeenCalledWith(
    environmentId,
    chat.attachments,
    expect.any(AbortSignal),
  );

  using _thread = vi.spyOn(environmentThreadDetails, "threadAtom").mockReturnValue(
    Atom.make({
      environmentId,
      projection: {
        thread: {
          modelSelection: replacement,
          runtimeMode: chat.runtimeMode,
          interactionMode: chat.interactionMode,
        },
        runs: [] as const,
      },
    } as unknown as EnvironmentThread),
  );
  await sendMessage({ ...ref, text: "Follow up" });
  const followUp = mocks.startTurn.mock.lastCall?.[2].input;
  expect(followUp.message.text).toBe("Follow up");
  expect(followUp).not.toHaveProperty("modelSelection");
  expect(followUp).not.toHaveProperty("modelAlias");
});
