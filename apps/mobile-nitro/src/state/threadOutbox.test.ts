import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import type { QueuedNewChat } from "./threadOutbox.ts";

const mocks = vi.hoisted(() => ({
  readCacheFile: vi.fn<() => Promise<string | undefined>>(),
  writeCacheFile: vi.fn(async (_name: string, _content: string) => {}),
  uploadAttachmentsForSend: vi.fn(),
  setComposerDraftModelAlias: vi.fn(async () => {}),
  startTurn: vi.fn(),
}));

vi.mock("../platform/native.ts", () => ({ t3Platform: () => mocks }));
vi.mock("./composerAttachments.ts", () => ({
  uploadAttachmentsForSend: mocks.uploadAttachmentsForSend,
  discardAttachmentFiles: vi.fn(),
}));
vi.mock("./composerDrafts.ts", () => ({
  setComposerDraftModelAlias: mocks.setComposerDraftModelAlias,
}));
vi.mock("./registry.ts", () => ({ appAtomRegistry: AtomRegistry.make() }));
vi.mock("./environments.ts", () => ({ environmentShell: { statusAtom: () => Atom.make("live") } }));
vi.mock("./server.ts", () => ({
  environmentSession: { sessionStateAtom: () => Atom.make(true) },
  sessionHasScope: () => true,
}));
vi.mock("./threadList.ts", () => ({
  workspaceConnections: {
    environmentsAtom: Atom.make<ReadonlyArray<{ environmentId: string; connectionState: string }>>(
      [],
    ).pipe(Atom.keepAlive),
  },
}));
vi.mock("./threads.ts", () => ({
  environmentThreadShells: { threadShellsAtom: Atom.make([]) },
  threadEnvironment: { startTurn: "startTurn" },
}));
vi.mock("./vcs.ts", () => ({ gitEnvironment: {} }));
vi.mock("@t3tools/client-runtime/state/runtime", () => ({ runAtomCommand: mocks.startTurn }));
vi.mock("../i18n/messages.ts", () => ({ m: String }));

import { appAtomRegistry } from "./registry.ts";
import { workspaceConnections } from "./threadList.ts";
import { retryQueuedChatWithModel, startThreadOutbox, threadOutboxAtom } from "./threadOutbox.ts";

it("retries a rejected offline alias launch with a concrete model and its original prompt and files", async () => {
  const environmentId = EnvironmentId.make("env");
  const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
  const uploaded = { type: "file", id: "upload-1" };
  const chat: QueuedNewChat = {
    environmentId,
    threadId: ThreadId.make("thread"),
    messageId: MessageId.make("message"),
    commandId: CommandId.make("command"),
    projectId: ProjectId.make("project"),
    text: "Keep this prompt",
    title: "Keep this prompt",
    modelSelection,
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
  mocks.readCacheFile.mockResolvedValue(JSON.stringify({ chats: [chat] }));
  mocks.uploadAttachmentsForSend.mockResolvedValue({ _tag: "Ready", references: [uploaded] });
  const delivery = Promise.withResolvers<unknown>();
  mocks.startTurn.mockImplementationOnce((_registry, _command, request) => {
    delivery.resolve(request.input);
    return Promise.resolve({ _tag: "Success", value: {} });
  });
  await startThreadOutbox();
  expect(appAtomRegistry.get(threadOutboxAtom)).toEqual([chat]);
  expect(mocks.startTurn).not.toHaveBeenCalled();

  // Picking even the previously shown concrete model clears the retired alias.
  expect(await retryQueuedChatWithModel(chat.messageId, modelSelection)).toBe(true);
  const saved = JSON.parse(mocks.writeCacheFile.mock.lastCall![1]).chats[0];
  expect(saved).toMatchObject({ text: chat.text, attachments: chat.attachments });
  expect(saved).not.toHaveProperty("modelAlias");
  expect(saved).not.toHaveProperty("failure");
  expect(mocks.setComposerDraftModelAlias).toHaveBeenCalledWith("env:thread", undefined);

  const connected = [{ environmentId, connectionState: "connected" as const }];
  appAtomRegistry.set(
    workspaceConnections.environmentsAtom as unknown as Atom.Writable<typeof connected>,
    connected,
  );
  const dispatched = await delivery.promise;
  expect(dispatched).toMatchObject({
    commandId: chat.commandId,
    modelSelection,
    message: { text: chat.text, attachments: [uploaded] },
  });
  expect(dispatched).not.toHaveProperty("modelAlias");
  expect(mocks.uploadAttachmentsForSend).toHaveBeenCalledWith(environmentId, chat.attachments);
});
