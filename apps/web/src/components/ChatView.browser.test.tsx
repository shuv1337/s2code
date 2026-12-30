import { recordServerClock } from "@t3tools/client-runtime/clock";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  BearerConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { projectOrchestratorThreadId } from "@t3tools/contracts/environment";
import {
  summarizeOrchestratorTrials,
  type OrchestratorTrial,
  type OrchestratorWeightsSnapshot,
} from "@t3tools/contracts/orchestratorWeights";
import { ORCHESTRATOR_MEASURE_PROMPT } from "@t3tools/client-runtime/state/orchestrator-weights";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadLaunchInput,
  type OrchestrationV2ThreadStreamItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { DEFAULT_CLIENT_SETTINGS, DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  decodeComposerContextFragment,
} from "@t3tools/shared/composerContextClipboard";
import {
  HTML_RENDER_SELECTION_SCRIPT,
  injectHtmlRenderBootstrap,
} from "@t3tools/shared/htmlRender";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { cdp, commands, page, userEvent } from "vite-plus/test/browser";

// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { deriveTimelineWorking } from "~/components/ChatView.logic";
import { openCommandPalette } from "~/commandPaletteBus";
import { environmentCatalog } from "~/connection/catalog";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { isModelPickerOpen } from "~/modelPickerVisibility";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentSession } from "~/state/session";
import { environmentThreadDetails } from "~/state/threads";
import {
  clearComposerDraftsEnvironment,
  composerFileNeedsReattach,
  DraftId,
  readComposerDraftPrompt,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { useAttachmentUploadStore } from "~/lib/attachmentUploadQueue";
import { buildMessageContext } from "~/lib/composerContextRecords";
import {
  forgetVoiceRecording,
  readVoiceRecording,
  saveVoiceRecording,
} from "~/lib/voiceRecordingStore";
import { useRightPanelStore } from "~/rightPanelStore";
import {
  addPreparingComposerImages,
  removePreparingComposerImages,
} from "~/components/chat/preparingComposerImages";
import { buildAskAboutPullRequestHandoff } from "~/components/pullRequest/pullRequestDetail.logic";
import { writeHandoffToComposer } from "~/components/pullRequest/usePullRequestActions";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { openThreadPopout, threadPopoutWindow } from "~/threadPopoutStore";
import { isThreadRoutePathname } from "~/threadRoutes";
import {
  CLAUDE_PROVIDER,
  CODEX_PROVIDER,
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  dispatchedCommands,
  installFakeEnvironment,
  pushThreadEvent,
  rejectPendingCommand,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { openApp } from "../../test/openApp";
import { trackPendingWorkspaceDefault } from "~/lib/draftWorkspaceDefaults";
import { act, fakeTimers, stubGlobal } from "../../test/render";
import { createMemoryHistory } from "@tanstack/react-router";
import { AppRoot } from "~/AppRoot";
import { getRouter } from "~/router";
import { render } from "../../test/render";

const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  ),
  (char) => char.charCodeAt(0),
);

/** Accepts every attachment upload without sending its bytes, until disposed. */
function acceptAttachmentUploads(failOnce: readonly string[] = []): Disposable {
  let nextId = 1;
  const failures = new Set(failOnce);
  const mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: `upload-${nextId++}`, relativeUrl: "/upload", expiresAt: 0 }),
  );
  // Sending verifies each ready upload still exists on the server.
  const verify = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: "/upload-1", expiresAt: 0 }),
  );
  const status = vi.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(200);
  const send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (
    this: XMLHttpRequest,
    body,
  ) {
    const event = body instanceof File && failures.delete(body.name) ? "error" : "load";
    queueMicrotask(() => this.dispatchEvent(new ProgressEvent(event)));
  });
  return {
    [Symbol.dispose]: () => {
      send.mockRestore();
      status.mockRestore();
      mint[Symbol.dispose]();
      verify[Symbol.dispose]();
    },
  };
}

// One input event, where typing a key at a time takes seconds on a loaded CI runner.
const insertText = (text: string) => cdp().send("Input.insertText", { text });

/** Holds every call to `method` until `release`, then ends it with `end`, until disposed. */
class LaunchRefused extends Schema.TaggedError<LaunchRefused>()("LaunchRefused", {}) {}

function holdRpc<Input>(method: string, end: Effect.Effect<never, Error>) {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls: Input[] = [];
  const answer = answerRpc(method, (input: Input) => {
    calls.push(input);
    return Effect.promise(() => held).pipe(Effect.andThen(end));
  });
  return { calls, release, [Symbol.dispose]: () => answer[Symbol.dispose]() };
}

const fakeEnvironmentCapabilities = vi.hoisted(() => ({
  current: {} as Record<string, boolean>,
}));

function withEnvironmentCapabilities(capabilities: Record<string, boolean>): Disposable {
  fakeEnvironmentCapabilities.current = capabilities;
  return {
    [Symbol.dispose]: () => {
      fakeEnvironmentCapabilities.current = {};
    },
  };
}

// The socket is the only fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer, EffectMod, StreamMod] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
    import("effect/Effect"),
    import("effect/Stream"),
  ]);
  const patchConfig = <T extends { readonly environment: { readonly capabilities: object } }>(
    config: T,
  ): T =>
    Object.keys(fakeEnvironmentCapabilities.current).length === 0
      ? config
      : {
          ...config,
          environment: {
            ...config.environment,
            capabilities: {
              ...config.environment.capabilities,
              ...fakeEnvironmentCapabilities.current,
            },
          },
        };
  return {
    ...actual,
    layer: Layer.succeed(actual.ConnectionDriver, {
      ...fakeDriver,
      connect: (entry) =>
        EffectMod.map(fakeDriver.connect(entry), (lease) => ({
          ...lease,
          session: {
            ...lease.session,
            initialConfig: EffectMod.map(lease.session.initialConfig, patchConfig),
            subscribeServerConfig: () =>
              StreamMod.map(lease.session.subscribeServerConfig(), (event) =>
                event.type === "snapshot" ? { ...event, config: patchConfig(event.config) } : event,
              ),
          },
        })),
    }),
  };
});

// Null runs the real compression; a test sets it to hold an image in preparation.
const compression = vi.hoisted(() => ({ gate: null as Promise<void> | null }));
vi.mock(import("~/lib/imageCompression"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    prepareImageForAttachment: async (...args) => {
      await compression.gate;
      return actual.prepareImageForAttachment(...args);
    },
  };
});

it("shows the resolved model and carries the selected alias on both send paths", async () => {
  const thread = threadWithHistory("model-alias", 1);
  const rationale = "quick kept the current model";
  const routed = {
    ...thread,
    modelRouting: { alias: "quick", rationale, at: DateTime.makeUnsafe("2026-12-11T19:00:00Z") },
  };
  const model = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
  using _environment = installFakeEnvironment([routed], {
    acceptCommands: true,
    settings: { modelAliasesEnabled: true, modelAliases: [{ name: "quick", candidates: [model] }] },
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-model-alias");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("new-model-alias-thread"),
    });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const badge = page.getByText(/^quick → GPT-5\.4$/i);
  await expect.element(badge).toBeVisible();
  await badge.hover();
  await expect.element(page.getByText(rationale, { exact: true })).toBeVisible();

  const selectAlias = async () => {
    await page.getByRole("button", { name: "Model aliases", exact: true }).click();
    await page.getByRole("menuitemradio", { name: "quick" }).click();
    await expect.element(page.getByRole("button", { name: "Model alias: quick" })).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Choose model", exact: true }))
      .toBeVisible();
  };
  const send = async () => {
    await page.getByTestId("composer-editor").click();
    await insertText("Try this alias");
    await userEvent.keyboard("{Enter}");
  };
  await selectAlias();
  await send();
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        threadId: thread.id,
        modelAlias: "quick",
      }),
    ),
  );

  using launch = holdRpc(
    ORCHESTRATION_V2_WS_METHODS.launchThread,
    Effect.fail(new LaunchRefused()),
  );
  await router.navigate({ to: "/draft/$draftId", params: { draftId } });
  await expect.element(badge).not.toBeInTheDocument();
  await selectAlias();
  await send();
  await vi.waitFor(() =>
    expect(launch.calls).toContainEqual(
      expect.objectContaining({ initialMessage: expect.objectContaining({ modelAlias: "quick" }) }),
    ),
  );
  launch.release();
});

it("sends with the concrete model after an alias is renamed and clears the stale choice on success", async () => {
  const thread = threadWithHistory("renamed-model-alias", 1);
  const target = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const model = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    settings: { modelAliasesEnabled: true, modelAliases: [{ name: "fast", candidates: [model] }] },
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const drafts = useComposerDraftStore.getState();
  drafts.setModelAlias(target, "quick");
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect
    .element(page.getByRole("button", { name: "Model aliases", exact: true }))
    .toBeVisible();
  expect(drafts.getComposerDraft(target)?.modelAlias).toBe("quick");

  await page.getByTestId("composer-editor").click();
  await insertText("Send with the concrete model");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => {
    const command = dispatchedCommands().find(({ type }) => type === "message.dispatch");
    expect(command).toMatchObject({ threadId: thread.id, modelSelection: model });
    expect(command).not.toHaveProperty("modelAlias");
    expect(drafts.getComposerDraft(target)?.modelAlias).toBeUndefined();
  });
});

it("a new draft does not load its reserved thread before the server lists it", async () => {
  using _environment = installFakeEnvironment([]);
  using fetchSpy = vi.spyOn(globalThis, "fetch");
  const draftId = DraftId.make("draft-27443");
  const threadId = ThreadId.make("thread-27443");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, { threadId });

  await using _app = await openApp(`/draft/${draftId}`);
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  // The shell snapshot has arrived once the sidebar lists the project, so the connection is up.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  const threadRequests = fetchSpy.mock.calls
    .map(([input]) => String(input instanceof Request ? input.url : input))
    .filter((url) => url.includes(`/api/orchestration/threads/${threadId}/`));
  // A 404 here marks the thread deleted, and the view never loads it once the send creates it.
  expect(threadRequests).toEqual([]);
});

function hostClockAhead(aheadMs: number): Disposable {
  recordServerClock(ENVIRONMENT_ID, {
    serverTimeMs: aheadMs,
    requestedAtMs: 0,
    receivedAtMs: 0,
  });
  return {
    [Symbol.dispose]: () =>
      recordServerClock(ENVIRONMENT_ID, {
        serverTimeMs: undefined,
        requestedAtMs: 0,
        receivedAtMs: 0,
      }),
  };
}

it("a first New worktree send reaches launch while Git status is pending", async () => {
  using _environment = installFakeEnvironment([]);
  using _refs = answerRpc(WS_METHODS.vcsListRefs, () =>
    Effect.succeed({
      refs: [],
      isRepo: true,
      hasPrimaryRemote: false,
      nextCursor: null,
      totalCount: 0,
    }),
  );
  using _layoutCommands = answerRpc(WS_METHODS.workspaceLayoutCommands, () =>
    Effect.succeed({ commands: [] }),
  );
  using launch = holdRpc<OrchestrationV2ThreadLaunchInput>(
    ORCHESTRATION_V2_WS_METHODS.launchThread,
    Effect.fail(new LaunchRefused()),
  );
  const draftId = DraftId.make("draft-git-status-pending");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-git-status-pending"),
      envMode: "worktree",
      workspaceExplicit: true,
    });
  await using _app = await openApp(`/draft/${draftId}`);
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeVisible();
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  using _hostClock = hostClockAhead(120_000);
  await userEvent.click(editor);
  await insertText("Start without waiting for status");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(launch.calls).toHaveLength(1));
  expect(launch.calls[0]?.workspaceStrategy).toEqual({ type: "worktree" });
  const projectCheck = page.getByText("Check project and base branch", { exact: true }).first();
  await expect.element(projectCheck).toBeVisible();
  const setup = page.getByRole("region", { name: "Worktree setup" });
  await expect.element(setup.getByText("Check out files")).toBeVisible();
  await expect.element(setup.getByText("Start agent")).toBeVisible();
  await expect.element(setup.getByText(/^\d\.\ds$/).first()).toBeVisible();
  await userEvent.click(setup.getByRole("button", { name: "Details" }));
  await expect.element(setup.getByText("Project", { exact: true })).toBeVisible();
  launch.release();
  await expect.element(projectCheck).not.toBeInTheDocument();
  await expect.element(editor).toHaveTextContent("Start without waiting for status");
});

it("reports a first send that stopped because the user left, and keeps the draft", async () => {
  using _environment = installFakeEnvironment([]);
  const workspace = Promise.withResolvers<{
    envMode: "local" | "worktree";
    startFromOrigin: boolean;
  }>();
  // A worktree launch waits for the project's layout commands.
  using _layoutCommands = answerRpc(WS_METHODS.workspaceLayoutCommands, () =>
    Effect.succeed({ commands: [] }),
  );
  const draftId = DraftId.make("draft-leave-after-send");
  const projectRef = scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID);
  const other = threadWithHistory("leave-after-send-other", 1);
  useComposerDraftStore.getState().setProjectDraftThreadId(projectRef, draftId, {
    threadId: ThreadId.make("thread-leave-after-send"),
    envMode: "local",
  });
  using _refs = answerRpc(WS_METHODS.vcsListRefs, () =>
    Effect.succeed({
      refs: [],
      isRepo: true,
      hasPrimaryRemote: false,
      nextCursor: null,
      totalCount: 0,
    }),
  );
  const launch = vi.fn(() => Effect.never);
  using _launch = answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, launch);
  await using app = await openApp(`/draft/${draftId}`);
  trackPendingWorkspaceDefault(
    draftId,
    projectRef,
    { envMode: "local", startFromOrigin: false },
    workspace.promise,
  );
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeVisible();
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await userEvent.click(editor);
  await insertText("send after leaving");
  await userEvent.keyboard("{Enter}");
  await app.router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
  await vi.waitFor(() =>
    expect(app.router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${other.id}`),
  );
  workspace.resolve({ envMode: "worktree", startFromOrigin: false });
  await expect.element(page.getByText("Message not sent")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Open draft", exact: true }));
  await expect.element(editor).toHaveTextContent("send after leaving");
  expect(launch).not.toHaveBeenCalled();

  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce());
  await expect.element(page.getByText("Message not sent")).not.toBeInTheDocument();
});

it("a waiting send follows Auto balance to another machine, but not a project switch", async () => {
  const other = EnvironmentId.make("environment-render-other");
  using _environment = installFakeEnvironment([], {
    extraProjects: [{ id: ProjectId.make("project-docs"), title: "docs" }],
    repositoryIdentity: {
      canonicalKey: "github.com/render/render",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://github.com/render/render",
      },
    },
  });
  let busy = other;
  let reading: Promise<unknown> = Promise.resolve();
  using _resources = answerRpc(WS_METHODS.serverGetHostResources, (_input, environmentId) =>
    Effect.promise(() => reading).pipe(
      Effect.as({
        sampledAt: 0,
        cpuUtilization: environmentId === busy ? 0.9 : 0.1,
        cpuCount: 8,
        availableMemoryBytes: 8_000,
        totalMemoryBytes: 16_000,
      }),
    ),
  );
  const launchedOn: EnvironmentId[] = [];
  using _launch = answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, (_input, environmentId) => {
    launchedOn.push(environmentId);
    return Effect.never;
  });
  const draftId = DraftId.make("draft-auto-moves");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-auto-moves"),
      envMode: "local",
      workspaceExplicit: true,
    });
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(async () => {
    await runAtomCommand(appAtomRegistry, environmentCatalog.remove, other);
  });
  await using app = await openApp(`/draft/${draftId}`);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    loadBalancingEnabled: true,
  });
  const connectionId = "bearer:other";
  await runAtomCommand(
    appAtomRegistry,
    environmentCatalog.register,
    new BearerConnectionRegistration({
      target: new BearerConnectionTarget({ environmentId: other, label: "Other", connectionId }),
      profile: new BearerConnectionProfile({
        connectionId,
        environmentId: other,
        label: "Other",
        httpBaseUrl: "http://other.test",
        wsBaseUrl: "ws://other.test",
      }),
      credential: new BearerConnectionCredential({ token: "token" }),
    }),
  );
  const draft = () => useComposerDraftStore.getState().getDraftSession(draftId);
  await vi.waitFor(() => expect(draft()?.loadBalancedEnvironmentId).toBe(ENVIRONMENT_ID));
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await insertText("run where there is room");
  busy = ENVIRONMENT_ID;
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(launchedOn).toEqual([other]));
  expect(page.getByText("Message not sent").query()).toBeNull();

  using _files = answerRpc(WS_METHODS.projectsReadFile, () =>
    Effect.succeed({
      relativePath: "t3.json",
      contents: "",
      byteLength: 0,
      truncated: false,
      exists: false,
    }),
  );
  const projectRef = scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID);
  const store = useComposerDraftStore.getState();
  const changedNotice = page.getByText(/^Draft changed while preparing this message/);
  for (const wait of ["pick", "base"] as const) {
    const switched = DraftId.make(`draft-project-switch-${wait}`);
    const loaded = Promise.withResolvers<void>();
    store.setProjectDraftThreadId(projectRef, switched, {
      threadId: ThreadId.make(`thread-project-switch-${wait}`),
      envMode: "worktree",
      workspaceExplicit: true,
      environmentSelection: "auto",
      loadBalancedEnvironmentId: ENVIRONMENT_ID,
    });
    // A model picked by hand moves along, so the switch itself is no edit.
    store.setModelSelection(
      switched,
      { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
      { explicit: true },
    );
    const listRefs = vi.fn((_input: never, _environmentId: EnvironmentId) =>
      Effect.promise(() => loaded.promise).pipe(Effect.as({ refs: [] })),
    );
    using _refs = answerRpc(WS_METHODS.vcsListRefs, listRefs);
    if (wait === "pick") reading = loaded.promise;
    await app.router.navigate({ to: "/draft/$draftId", params: { draftId: switched } });
    await expect.element(editor).toHaveTextContent("");
    await userEvent.click(editor);
    await insertText("start in the right place");
    await userEvent.keyboard("{Enter}");
    if (wait === "base")
      await vi.waitFor(() => expect(listRefs).toHaveBeenCalledWith(expect.anything(), other));
    await userEvent.click(page.getByRole("combobox", { name: "render" }));
    await userEvent.click(page.getByRole("option", { name: /docs\s*On / }));
    await vi.waitFor(() => expect(store.getDraftSession(switched)?.environmentId).toBe(other));
    loaded.resolve();
    // The message was meant for the first project, so nothing may start in the picked one.
    await expect.element(changedNotice).toBeVisible();
    expect(launchedOn).toEqual([other]);
  }
});

it.each(["image only", "text with an image"] as const)(
  "a failed first send (%s) keeps the new draft and lets the user copy any failed message text",
  async (kind) => {
    using _environment = installFakeEnvironment([]);
    const slug = kind.replaceAll(" ", "-");
    const draftId = DraftId.make(`draft-${slug}-refused`);
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
        threadId: ThreadId.make(`thread-${slug}-refused`),
      });
    // A refusal fails at once; an interrupted launch would wait for a reconnect and be resent.
    using launch = holdRpc(
      ORCHESTRATION_V2_WS_METHODS.launchThread,
      Effect.fail(new LaunchRefused()),
    );
    await using _app = await openApp(`/draft/${draftId}`);
    using _uploads = acceptAttachmentUploads();
    const editor = page.getByTestId("composer-editor");
    await expect.element(editor).toBeVisible();
    // The send needs the project, which arrives with the shell snapshot.
    await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

    // Each case starts blank, so the pasted image sits beside the text rather than inline.
    expect(editor.element().textContent).toBe("");
    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
    if (kind === "text with an image") await insertText("Describe this");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(launch.calls).toHaveLength(1));
    await userEvent.keyboard("next draft");
    await expect.element(editor).toHaveTextContent("next draft");
    launch.release();

    await expect.element(page.getByText("Message not sent")).toBeVisible();
    await expect.element(editor).toHaveTextContent("next draft");
    if (kind === "image only") {
      // With no text there is nothing to copy.
      expect(page.getByText("Copy message", { exact: true }).query()).toBeNull();
      return;
    }

    const copied = new DataTransfer();
    using _copyText = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockImplementation(async (text) => {
        copied.setData("text/plain", text);
      });
    using _copy = vi.spyOn(navigator.clipboard, "write").mockImplementation(async (items) => {
      for (const item of items) {
        for (const type of item.types) {
          const blob = await item.getType(type);
          if (type.startsWith("image/")) copied.items.add(new File([blob], "shot.png", { type }));
          else copied.setData(type, await blob.text());
        }
      }
    });
    await page.getByRole("button", { name: "Copy message", exact: true }).click();
    await vi.waitFor(() => expect(copied.getData("text/plain")).toContain("Describe this"));
    await editor.click();
    await act(() =>
      editor
        .element()
        .dispatchEvent(
          new ClipboardEvent("paste", { clipboardData: copied, bubbles: true, cancelable: true }),
        ),
    );
    expect(editor.element().textContent).toContain("Describe this");
    await vi.waitFor(() =>
      expect(page.getByRole("img", { name: "shot.png" }).elements()).toHaveLength(1),
    );
  },
);

const PASTED_PICTURE = '<img src="https://example.com/shot.png">';
it.each([
  { kind: "beside the picture", html: "thread-and-picture" },
  { kind: "and only the picture in its HTML", html: "picture" },
] as const)(
  "pasting a chat message with a thread link $kind keeps the text, chip and picture",
  async ({ html }) => {
    const thread = threadWithHistory(`paste-${html}-target`, 1);
    const linked = threadWithHistory(`paste-${html}-source`, 1);
    using _environment = installFakeEnvironment([thread, linked]);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    });
    using _uploads = acceptAttachmentUploads();
    await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

    const editor = page.getByTestId("composer-editor");
    await userEvent.click(editor);
    const url = `t3-thread://v2/${ENVIRONMENT_ID}/${linked.id}`;
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", `See <${url}>`);
    clipboardData.setData(
      "text/html",
      html === "picture"
        ? PASTED_PICTURE
        : `<p>See <a href="${url}">${linked.title}</a></p>${PASTED_PICTURE}`,
    );
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );

    await vi.waitFor(() => expect(editor.element().textContent).toMatch(/^See \S/));
    await expect
      .element(editor.getByRole("link"))
      .toHaveAttribute("href", `/${ENVIRONMENT_ID}/${linked.id}`);
    const preview = page.getByRole("button", { name: "Preview shot.png", exact: true });
    await vi.waitFor(() => expect(preview.elements()).toHaveLength(1));
    await expect.element(preview).toBeEnabled();
  },
);

it.each(["new", "existing"] as const)(
  "Enter while an image compresses shows a cancellable banner, cancels on edit or Esc, and still sends after leaving a %s thread",
  async (kind) => {
    const thread = threadWithHistory(`upload-wait-${kind}`, 1);
    const other = threadWithHistory(`upload-wait-other-${kind}`, 1);
    using _environment = installFakeEnvironment(kind === "existing" ? [thread, other] : [other], {
      acceptCommands: true,
    });
    const draftId = DraftId.make(`draft-upload-wait-${kind}`);
    if (kind === "new") {
      useComposerDraftStore
        .getState()
        .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
          threadId: thread.id,
        });
    }
    using launch = holdRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, Effect.interrupt);
    await using app = await openApp(
      kind === "new" ? `/draft/${draftId}` : `/${ENVIRONMENT_ID}/${thread.id}`,
    );
    const compressed = Promise.withResolvers<void>();
    compression.gate = compressed.promise;
    using _compression = { [Symbol.dispose]: () => (compression.gate = null) };
    using _uploads = acceptAttachmentUploads();
    const editor = page.getByTestId("composer-editor");
    await expect.element(editor).toBeVisible();
    await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );

    // Enter arms the send and shows the banner plus a disabled spinner button.
    await userEvent.keyboard("check image{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    const waitingButton = page.getByRole("button", { name: "Sending when ready", exact: true });
    await expect.element(waitingButton).toBeDisabled();
    await expect.element(waitingButton).toHaveAttribute("aria-busy", "true");

    // Typing disarms the queued send and keeps the edit.
    await userEvent.keyboard(" now");
    await expect.element(page.getByText("Sending once image is ready")).not.toBeInTheDocument();
    await expect.element(editor).toHaveTextContent("check image now");

    // Enter arms again; Esc cancels cleanly.
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByText("Sending once image is ready")).not.toBeInTheDocument();

    // Enter arms again; leaving the thread still sends once the image is ready.
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    await app.router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
    await expect.element(page.getByText(`Answer 0 for upload-wait-other-${kind}.`)).toBeVisible();

    compressed.resolve();
    await vi.waitFor(() => {
      if (kind === "new") {
        expect(launch.calls).toHaveLength(1);
      } else {
        expect(dispatchedCommands()).toContainEqual(
          expect.objectContaining({
            type: "message.dispatch",
            threadId: thread.id,
            attachments: [expect.objectContaining({ type: "image", id: "upload-1" })],
          }),
        );
      }
    });
    launch.release();
  },
);

it("a file picked after the phone composer collapses still attaches", async () => {
  const thread = threadWithHistory("thread-40993", 1);
  using _environment = installFakeEnvironment([thread]);
  await page.viewport(390, 844);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  using _uploads = acceptAttachmentUploads();
  const editor = page.getByTestId("composer-editor");
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await userEvent.click(editor);
  await expect.element(page.getByRole("button", { name: "Attach files" })).toBeVisible();
  const input = document.querySelector<HTMLInputElement>(
    'form[data-chat-composer-form] input[type="file"]',
  );
  expect(input).not.toBeNull();

  // Opening the native picker blurs the editor, which collapses the phone composer.
  (editor.element() as HTMLElement).blur();
  await expect.element(page.getByRole("button", { name: "Attach files" })).not.toBeInTheDocument();
  const files = new DataTransfer();
  files.items.add(new File([PNG], "picked.png", { type: "image/png" }));
  input!.files = files.files;
  input!.dispatchEvent(new Event("change", { bubbles: true }));

  await expect.element(page.getByRole("img", { name: "picked.png" })).toBeVisible();
});

it("keeps a picked batch in the draft until the user removes or retries failed files", async () => {
  const thread = threadWithHistory("thread-batch", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  using _uploads = acceptAttachmentUploads(["sales.pdf", "notes.pdf"]);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await insertText("Compare these reports");
  const input = document.querySelector<HTMLInputElement>(
    'form[data-chat-composer-form] input[type="file"]',
  )!;
  expect(input.multiple).toBe(true);
  const files = new DataTransfer();
  for (const name of ["sales.pdf", "forecast.pdf", "notes.pdf"]) {
    files.items.add(new File([name], name, { type: "application/pdf" }));
  }
  input.files = files.files;
  input.dispatchEvent(new Event("change", { bubbles: true }));
  const retry = page.getByRole("button", { name: /^Retry upload for sales\.pdf/ });
  await expect.element(retry).toBeVisible();
  const remove = page.getByRole("button", { name: "Remove notes.pdf", exact: true });
  await expect.element(remove).toBeVisible();
  await userEvent.keyboard("{Enter}");
  const uploadStates = () => Object.values(useAttachmentUploadStore.getState().uploadsByImageId);
  expect(uploadStates().filter((upload) => upload.status === "failed")).toHaveLength(2);
  await userEvent.click(remove);
  // A failed upload that outlives its chip would start again on the next reconnect.
  expect(uploadStates().filter((upload) => upload.status === "failed")).toHaveLength(1);
  const draft = useComposerDraftStore
    .getState()
    .getComposerDraft(scopeThreadRef(ENVIRONMENT_ID, thread.id));
  expect(draft?.prompt).toContain("Compare these reports");
  expect(draft?.files.map((file) => file.name)).toEqual(["sales.pdf", "forecast.pdf"]);
  await expect
    .element(page.getByText("Retry or remove failed uploads before sending."))
    .toBeVisible();
  expect(XMLHttpRequest.prototype.send).toHaveBeenCalledTimes(3);
  const messages = () =>
    dispatchedCommands().filter((command) => command.type === "message.dispatch");
  expect(messages()).toHaveLength(0);
  await userEvent.click(retry);
  await userEvent.click(page.getByRole("button", { name: "Submit message", exact: true }));
  await vi.waitFor(() => expect(messages()).toHaveLength(1));
  expect(XMLHttpRequest.prototype.send).toHaveBeenCalledTimes(4);
  expect(messages()[0]).toMatchObject({
    text: expect.stringContaining("Compare these reports"),
    attachments: [{ name: "sales.pdf" }, { name: "forecast.pdf" }],
  });
});

it("retries, removes and restores annotations whose screenshot failed to upload", async () => {
  const thread = threadWithHistory("thread-annotations", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  using _uploads = acceptAttachmentUploads(["first.png", "second.png"]);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  await act(async () => {
    const store = useComposerDraftStore.getState();
    for (const id of ["first", "second"]) {
      const file = new File([PNG], `${id}.png`, { type: "image/png" });
      store.addImages(threadRef, [
        {
          type: "image",
          id,
          name: file.name,
          mimeType: file.type,
          sizeBytes: file.size,
          previewUrl: URL.createObjectURL(file),
          file,
        },
      ]);
      store.addPreviewAnnotation(threadRef, {
        id,
        pageUrl: `https://${id}.test`,
        pageTitle: id,
        comment: `Fix ${id}`,
        elements: [],
        regions: [],
        strokes: [],
        styleChanges: [],
        screenshot: null,
        createdAt: "2026-01-01T00:00:00.000Z",
      });
    }
  });
  const retries = page.getByRole("button", { name: /^Retry upload for / });
  await vi.waitFor(() => expect(retries.elements()).toHaveLength(2));
  const uploadStatus = (id: string) =>
    useAttachmentUploadStore.getState().uploadsByImageId[id]?.status;

  await userEvent.click(retries.first());
  await vi.waitFor(() => expect(uploadStatus("first")).toBe("ready"));
  await vi.waitFor(() => expect(retries.elements()).toHaveLength(1));

  await userEvent.click(page.getByRole("button", { name: /^Remove / }));
  await vi.waitFor(() => expect(retries.elements()).toHaveLength(0));
  expect(uploadStatus("second")).toBeUndefined();
  expect(
    useComposerDraftStore
      .getState()
      .getComposerDraft(threadRef)
      ?.images.map((image) => image.id),
  ).toEqual(["first"]);

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Control>}z{/Control}");
  await vi.waitFor(() => expect(uploadStatus("second")).toBe("ready"));
  await userEvent.click(page.getByRole("button", { name: "Submit message", exact: true }));
  await vi.waitFor(() =>
    expect(
      dispatchedCommands().filter((command) => command.type === "message.dispatch"),
    ).toMatchObject([{ attachments: [{ name: "first.png" }, { name: "second.png" }] }]),
  );
});

it("a stashed prompt ending in a file chip restores with the chip", async () => {
  using _environment = installFakeEnvironment([]);
  const draftId = DraftId.make("draft-28338");
  const drafts = useComposerDraftStore.getState();
  drafts.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
    threadId: ThreadId.make("thread-28338"),
  });
  drafts.setPrompt(draftId, "Check [package.json](package.json) ");
  await using _app = await openApp(`/draft/${draftId}`);
  const chip = page.getByRole("button", { name: "Preview package.json" });
  await expect.element(chip).toBeVisible();
  // The stash shortcut is a no-op until the shell snapshot lists the project.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");
  await expect.element(chip).not.toBeInTheDocument();
  await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");

  await vi.waitFor(() => expect(editor.element().textContent).toContain("Check"));
  expect(editor.element().textContent).not.toContain("[package.json](package.json)");
  await expect.element(chip).toBeVisible();
});

// regression: #52584 "Ask a question" left the caret before the pull request chip, so `/` opened no menu
it("a draft opened with a pull request chip starts with the caret after the chip", async () => {
  using _environment = installFakeEnvironment([]);
  await using app = await openApp("/");
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  // Mirrors "Ask a question": open a new draft, then write the handoff once navigation resolves.
  const draftId = DraftId.make("draft-52584");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-52584"),
    });
  await act(async () => {
    await app.router.navigate({ to: "/draft/$draftId", params: { draftId } });
    writeHandoffToComposer(
      draftId,
      buildAskAboutPullRequestHandoff({
        number: 7,
        title: "Change README",
        url: "https://github.com/acme/widgets/pull/7",
        headBranch: "feature",
        baseBranch: "main",
        state: "open",
        isDraft: false,
      }),
    );
  });
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor.getByRole("button", { name: /#7/ })).toBeVisible();
  await expect.element(editor).toHaveFocus();

  await insertText("/");
  // Typed text belongs after the chip; before it, `/` touches the chip's link and reads as a path.
  await vi.waitFor(() => expect(editor.element().textContent?.trimEnd().endsWith("/")).toBe(true));
});

it("a message sends in browsers without Promise.withResolvers, such as Safari before 17.4", async () => {
  const thread = threadWithHistory("send-old-safari", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await insertText("Hi?");

  const withResolvers = Object.getOwnPropertyDescriptor(Promise, "withResolvers")!;
  using _oldSafari = {
    [Symbol.dispose]: () => Object.defineProperty(Promise, "withResolvers", withResolvers),
  };
  Reflect.deleteProperty(Promise, "withResolvers");
  await userEvent.keyboard("{Enter}");

  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
  );
  await expect.element(editor).not.toHaveTextContent("Hi?");
});

it("a rejected send leaves the timeline when a new draft was typed meanwhile", async () => {
  const thread = threadWithHistory("rejected-send", 1);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("Failed prompt{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
  );
  await expect.element(page.getByText("Failed prompt")).toBeVisible();
  await userEvent.keyboard("Next draft");

  await rejectPendingCommand("Attachment 'sample.png' cannot be sent.");

  await expect.element(page.getByText("Attachment 'sample.png' cannot be sent.")).toBeVisible();
  await expect.element(page.getByText("Failed prompt")).not.toBeInTheDocument();
  expect(editor.element().textContent).toContain("Next draft");
});

it("a send leaves a queued message alone that was opened for an edit before it ended", async () => {
  const history = threadWithHistory("rejected-send-edit", 1);
  const queuedRun = {
    ...history.runs[0]!,
    id: RunId.make("queued-run"),
    ordinal: 2,
    userMessageId: MessageId.make("queued-user"),
    status: "queued" as const,
    startedAt: null,
    completedAt: null,
  };
  const thread = { ...history, runs: [...history.runs, queuedRun] };
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("Failed prompt");
  // The send waits for this image, so it clears its draft after the edit opened.
  const image = { id: "image", name: "shot.png", file: new File([PNG], "shot.png"), hidden: false };
  const draftKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, thread.id));
  addPreparingComposerImages(draftKey, [image]);
  await userEvent.keyboard("{Enter}");
  await userEvent.click(page.getByLabelText("Edit queued message"));
  // The placeholder of a queued run whose message is not loaded.
  await expect.element(editor).toHaveTextContent("Queued message");
  removePreparingComposerImages(draftKey, new Set([image.id]));
  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
  );

  await rejectPendingCommand("The message was refused.");
  await expect.element(page.getByText("The message was refused.")).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "queued-run.edit", text: "Queued message" }),
    ),
  );
});

it("submits /clear during a running turn even when the alias's concrete model cannot steer", async () => {
  const history = threadWithHistory("clear-with-alias", 1);
  const run = { ...history.runs[0]!, status: "running" as const, completedAt: null };
  const thread = { ...history, runs: [run] };
  const model = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    providers: [],
    settings: {
      modelAliasesEnabled: true,
      modelAliases: [{ name: "quick", candidates: [model] }],
      followUpBehavior: "steer",
    },
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const target = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  useComposerDraftStore.getState().setModelAlias(target, "quick");
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByRole("button", { name: "Model alias: quick" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Stop generation" })).toBeVisible();
  await page.getByTestId("composer-editor").click();
  await insertText("/clear");
  await page.getByRole("button", { name: "Submit message", exact: true }).click();
  await expect.element(page.getByText("Your next message starts a fresh session")).toBeVisible();
  expect(dispatchedCommands().some(({ type }) => type === "message.dispatch")).toBe(false);
});

it("Enter on an empty prompt resumes an interrupted thread", async () => {
  const history = threadWithHistory("interrupted", 1);
  const interruptedRun = { ...history.runs[0]!, status: "interrupted" as const };
  const thread = { ...history, runs: [interruptedRun] };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByRole("button", { name: "Resume thread" })).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Enter}");

  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ manualContinuationOfRunId: interruptedRun.id }),
    ),
  );
});

it("Escape in the empty composer dismisses usage limits before stopping the turn", async () => {
  const history = threadWithHistory("stopping", 1);
  const runningRun = { ...history.runs[0]!, status: "running" as const, completedAt: null };
  const thread = { ...history, runs: [runningRun] };
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    providers: [
      {
        ...CODEX_PROVIDER,
        usageLimits: {
          checkedAt: "2026-01-01T00:00:00.000Z",
          windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 40 }],
        },
      },
    ],
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByRole("button", { name: "Stop generation" })).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await insertText("/usage-limits");
  await userEvent.keyboard("{Enter}");
  const dismissUsage = page.getByRole("button", { name: "Dismiss usage limits" });
  await expect.element(dismissUsage).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(dismissUsage).not.toBeInTheDocument();
  expect(
    dispatchedCommands().some(({ type }) => /^(thread\.stop|run\.interrupt)$/.test(type)),
  ).toBe(false);

  await userEvent.keyboard("{Escape}");

  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: expect.stringMatching(/^(thread\.stop|run\.interrupt)$/) }),
    ),
  );
  // The accepted interrupt's events never arrive, so the run stays active, as it does while
  // the provider is still stopping.
  await expect
    .element(page.getByRole("button", { name: "Stopping" }), { timeout: 2_000 })
    .toBeDisabled();
});

it("a selected alias cannot resume an interrupted thread when the concrete provider is blocked", async () => {
  const history = threadWithHistory("interrupted-alias", 1);
  const interruptedRun = { ...history.runs[0]!, status: "interrupted" as const };
  const thread = { ...history, runs: [interruptedRun] };
  const target = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const model = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    providers: [],
    settings: {
      modelAliasesEnabled: true,
      modelAliases: [{ name: "quick", candidates: [model] }],
    },
  });
  useComposerDraftStore.getState().setModelAlias(target, "quick");
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByRole("button", { name: "Model alias: quick" })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "No provider available", exact: true }))
    .toBeDisabled();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Enter}");

  await expect
    .element(page.getByRole("alert").getByText("No provider available", { exact: true }))
    .toBeVisible();
  expect(dispatchedCommands().some(({ type }) => type === "message.dispatch")).toBe(false);
});

it("/side sends the draft's attachments and context, and keeps them when it does not start", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("side-attachments", 1);
  let holdFork = false;
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => holdFork && command.type === "thread.fork",
    settings: {
      modelAliasesEnabled: true,
      modelAliases: [
        {
          name: "quick",
          candidates: [{ instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" }],
        },
      ],
    },
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  using _uploads = acceptAttachmentUploads();
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await page.getByRole("button", { name: "Model aliases", exact: true }).click();
  await page.getByRole("menuitemradio", { name: "quick" }).click();

  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  const image = page.getByRole("img", { name: "shot.png" });
  const sendImageToSideChat = async () => {
    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    await expect.element(image).toBeVisible();
    await insertText("/side what is this?");
    await userEvent.keyboard("{Enter}");
    await expect.element(image).not.toBeInTheDocument();
  };
  // The tab opens once the start finished; until then `/side` refuses another side chat.
  const sideChatTabs = page.getByRole("button", { name: "Side chat", exact: true });
  const sentMessage = async (fields: Record<string, unknown>, openTabs: number) => {
    await vi.waitFor(() =>
      expect(dispatchedCommands()).toContainEqual(
        expect.objectContaining({ type: "message.dispatch", ...fields }),
      ),
    );
    await expect.element(sideChatTabs).toHaveLength(openTabs);
  };

  await sendImageToSideChat();
  await sentMessage(
    {
      text: "what is this?",
      modelAlias: "quick",
      attachments: [expect.objectContaining({ type: "image", id: "upload-1" })],
      context: {
        version: 1,
        records: [expect.objectContaining({ kind: "image", attachmentId: "upload-1" })],
      },
    },
    1,
  );

  // A reply alone is enough to send.
  await page.getByRole("button", { name: "Reply to this response" }).first().click();
  await userEvent.click(editor);
  await insertText("/side ");
  await userEvent.keyboard("{Enter}");
  await sentMessage(
    {
      context: expect.objectContaining({
        records: [expect.objectContaining({ kind: "response" })],
      }),
    },
    2,
  );

  // A failed start puts the message back after the draft typed meanwhile.
  holdFork = true;
  await sendImageToSideChat();
  await insertText("next draft");
  await vi.waitFor(() =>
    expect(dispatchedCommands().filter((command) => command.type === "thread.fork")).toHaveLength(
      3,
    ),
  );
  await rejectPendingCommand("Side chats are paused.");
  await expect.element(image).toBeVisible();
  await vi.waitFor(() =>
    expect((editor.element() as HTMLElement).innerText.split("\n").filter(Boolean)).toEqual([
      "next draft",
      "/side what is this?",
    ]),
  );
});

it("/fork from the command menu leaves a draft with an image alone, as sending /fork does", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("fork-attachments", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  using _uploads = acceptAttachmentUploads();
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  await userEvent.click(editor);
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
  editor
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
  await insertText("/fork");
  await userEvent.click(page.getByText("/fork", { exact: true }).last());

  await expect
    .poll(() => dispatchedCommands().filter((command) => command.type === "thread.fork"), {
      timeout: 1_000,
    })
    .toHaveLength(0);
  await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
});

it("/side in a thread pop-out starts nothing and keeps the draft", async () => {
  const thread = threadWithHistory("side-popout", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const prompt = "/side what is this?";
  useComposerDraftStore.getState().setPrompt(threadRef, prompt);

  expect(await openThreadPopout(threadRef, () => import("./threadPopoutChat"))).toBe(true);
  const popout = threadPopoutWindow(threadRef)!.document;
  const send = await vi.waitFor(() => {
    const button = popout.querySelector<HTMLButtonElement>('button[type="submit"]');
    expect(button?.disabled).toBe(false);
    return button!;
  });
  send.click();

  // The text once went to the thread as an ordinary message.
  await vi.waitFor(() =>
    expect(`${document.body.textContent}${popout.body.textContent}`).toContain(
      "Side chat not started",
    ),
  );
  expect(dispatchedCommands().map((sent) => sent.type)).not.toContain("message.dispatch");
  expect(readComposerDraftPrompt(threadRef)).toBe(prompt);
});

it("returns focus to the pop-out composer when one of its menus closes", async () => {
  const thread = threadWithHistory("menu-focus-popout", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread]);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  expect(await openThreadPopout(threadRef, () => import("./threadPopoutChat"))).toBe(true);
  const popoutWindow = threadPopoutWindow(threadRef)!;
  const popout = popoutWindow.document;
  const trigger = await vi.waitFor(() => {
    const button = popout.querySelector<HTMLButtonElement>('button[aria-label="GPT-5.4"]');
    expect(button).not.toBeNull();
    return button!;
  });
  // The main window keeps focus on its own field while the user works in the pop-out.
  const mainInput = document.body.appendChild(document.createElement("input"));
  using _mainInput = { [Symbol.dispose]: () => mainInput.remove() };
  mainInput.focus();

  await act(async () => {
    trigger.focus();
    trigger.click();
  });
  await vi.waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("true"));
  const PopoutKeyboardEvent = (popoutWindow as typeof window).KeyboardEvent;
  await act(async () => {
    popout.activeElement?.dispatchEvent(
      new PopoutKeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  });

  await vi.waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("false"));
  await vi.waitFor(() =>
    expect(popout.activeElement?.getAttribute("contenteditable")).toBe("true"),
  );
});

it("copies selected Markdown and user context chips in a thread pop-out", async () => {
  const baseThread = threadWithHistory("copy-popout", 1);
  const messageContext = buildMessageContext({
    terminalContexts: [
      {
        id: "term-popout-1",
        threadId: baseThread.id,
        createdAt: "2026-01-01T00:00:00.000Z",
        terminalId: "default",
        terminalLabel: "Terminal 1",
        lineStart: 1,
        lineEnd: 2,
        text: "echo popout-context-ok",
      },
    ],
    reviewComments: [],
    previewAnnotations: [],
  })!;
  const terminalRecord = messageContext.records[0]!;
  const userMessageText = `Check ${formatComposerContextReference(terminalRecord)} please`;
  const firstUserItem = baseThread.items[0]!;
  const thread = {
    ...baseThread,
    items: [
      firstUserItem.type === "user_message"
        ? { ...firstUserItem, text: userMessageText, context: messageContext }
        : firstUserItem,
      ...baseThread.items.slice(1),
    ],
  };
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread]);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const answer = `Answer 0 for ${thread.id}.`;
  await expect.element(page.getByText(answer)).toBeVisible();

  expect(await openThreadPopout(threadRef, () => import("./threadPopoutChat"))).toBe(true);
  const popout = threadPopoutWindow(threadRef)!.document;
  const paragraph = await vi.waitFor(() => {
    const match = [...popout.querySelectorAll("p")].find((p) => p.textContent === answer);
    expect(match).toBeDefined();
    return match!;
  });
  const range = popout.createRange();
  range.selectNodeContents(paragraph);
  const selection = popout.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  const clipboardData = new DataTransfer();
  paragraph.dispatchEvent(new ClipboardEvent("copy", { bubbles: true, clipboardData }));

  // The handler once read the main window's selection and left the copy to the browser.
  expect(clipboardData.getData("text/plain")).toBe(answer);

  // Context chips were dropped because the handler read the main window's empty selection.
  window.getSelection()?.removeAllRanges();
  const userParagraph = await vi.waitFor(() => {
    const match = [...popout.querySelectorAll("p")].find(
      (p) => p.textContent?.includes("Check") && p.textContent?.includes("please"),
    );
    expect(match).toBeDefined();
    return match!;
  });
  const userRange = popout.createRange();
  userRange.selectNodeContents(userParagraph);
  selection.removeAllRanges();
  selection.addRange(userRange);
  const userClipboardData = new DataTransfer();
  userParagraph.dispatchEvent(
    new ClipboardEvent("copy", {
      bubbles: true,
      cancelable: true,
      clipboardData: userClipboardData,
    }),
  );

  expect(userClipboardData.getData("text/plain")).toBe(userMessageText);
  // Chips are buttons, which the rich text copy drops as controls.
  const pasted = new DOMParser().parseFromString(
    userClipboardData.getData("text/html"),
    "text/html",
  );
  expect(pasted.body.textContent).toBe(`Check ${terminalRecord.label} please`);
  expect(pasted.querySelector("button, svg")).toBeNull();
  expect(
    decodeComposerContextFragment(userClipboardData.getData(COMPOSER_CONTEXT_CLIPBOARD_MIME))
      ?.records,
  ).toEqual([terminalRecord]);
});

it("accepts a suggested prompt when clicking the Tab hint", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  const thread = threadWithHistory("thread-desktop-suggestion", 1);
  using _environment = installFakeEnvironment([thread], {
    settings: { promptSuggestionsEnabled: true },
  });
  using _suggestion = answerRpc(ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion, () =>
    Stream.make({ runId: thread.runs[0]!.id, text: "Run the checks" }).pipe(
      Stream.concat(Stream.never),
    ),
  );
  await page.viewport(1280, 800);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await page.getByRole("button", { name: "Use suggested prompt" }).click();
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveFocus();
  await expect.element(editor).toHaveTextContent("Run the checks");
});

it("shows and accepts a suggested prompt on touch-only iPad and collapsed phone composers", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  const thread = threadWithHistory("thread-touch-suggestion", 1);
  const runId = thread.runs[0]!.id;
  using _environment = installFakeEnvironment([thread], {
    settings: { promptSuggestionsEnabled: true },
  });
  using _suggestion = answerRpc(ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion, () =>
    Stream.make({ runId, text: "Check the touch composer tests" }).pipe(
      Stream.concat(Stream.never),
    ),
  );
  const realMatchMedia = window.matchMedia.bind(window);
  using _touchOnly = vi.spyOn(window, "matchMedia").mockImplementation((query) => {
    if (query === "(any-pointer: fine)" || query === "(pointer: coarse)") {
      return {
        matches: query === "(pointer: coarse)",
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      } as MediaQueryList;
    }
    return realMatchMedia(query);
  });
  await page.viewport(390, 844);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);

  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  // Collapsed phone composer surfaces the suggestion before expanding.
  await expect
    .element(page.getByRole("button", { name: "Expand composer" }))
    .toHaveTextContent("Check the touch composer tests");
  await page.getByRole("button", { name: "Expand composer" }).click();
  await page.getByRole("button", { name: "Use suggested prompt" }).click();
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveTextContent("Check the touch composer tests");
  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}{Backspace}");
  await vi.waitFor(() => expect(editor.element().textContent).toBe(""));

  // At iPad width with no fine pointer, the expanded composer shows and accepts the suggestion.
  await page.viewport(820, 1180);
  await expect.element(page.getByText(/Check the touch composer tests/)).toBeVisible();
  await page.getByRole("button", { name: "Use suggested prompt" }).click();
  await expect.element(editor).toHaveTextContent("Check the touch composer tests");
});

it("pastes oversized local files as path chips in full access and keeps the limit error otherwise", async () => {
  const thread = threadWithHistory("oversized-local-paste", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  await userEvent.click(editor);
  await insertText("extract this OLD please");
  await userEvent.keyboard(
    "{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{Shift>}{ArrowLeft}{ArrowLeft}{ArrowLeft}{/Shift}",
  );

  const archive = new File(["x"], "Fight Night Round 3 (USA).7z", {
    type: "application/x-7z-compressed",
  });
  Object.defineProperty(archive, "size", { value: 51 * 1024 * 1024 });
  const dispatchFilePaste = (files: File[]) => {
    const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: {
        types: ["Files", "text/plain"],
        files,
        items: files.map((file) => ({
          kind: "file",
          type: file.type,
          getAsFile: () => file,
          webkitGetAsEntry: () => ({ isDirectory: false }),
        })),
        getData: (format: string) =>
          format === "text/plain" ? files.map((file) => file.name).join("\n") : "",
      },
    });
    editor.element().dispatchEvent(event);
  };

  {
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([archive]);
    });
  }

  await expect
    .element(page.getByRole("button", { name: "Preview /tmp/Fight Night Round 3 (USA).7z" }))
    .toBeVisible();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        text: "extract this [Fight Night Round 3 (USA).7z](/tmp/Fight%20Night%20Round%203%20%28USA%29.7z) please",
      }),
    ),
  );

  // Mixed ordinary-file + oversized local paste mid-prompt keeps both chips together at the caret.
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  await userEvent.click(editor);
  await insertText("check this please");
  await userEvent.keyboard("{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}");
  const note = new File(["hello"], "note.txt", { type: "text/plain" });
  {
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([note, archive]);
    });
  }
  await vi.waitFor(() =>
    expect(readComposerDraftPrompt(threadRef)).toMatch(
      /^check this \[note\.txt\]\(t3-context:\/\/v1\/file\/[^)]+\) \[Fight Night Round 3 \(USA\)\.7z\]\(\/tmp\/Fight%20Night%20Round%203%20%28USA%29\.7z\) please$/,
    ),
  );
  await act(() => {
    useComposerDraftStore.getState().clearComposerContent(threadRef);
  });

  // On a WSL local backend, Windows paths convert before insertion.
  {
    const toLocalBackendPath = vi.fn(async (_backendId: string, windowsPath: string) =>
      windowsPath.replace(/^C:\\Users\\test\\/, "/mnt/c/Users/test/").replaceAll("\\", "/"),
    );
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [{ id: "primary", runningDistro: "Ubuntu" }],
      getPathForFile: (file: File) => `C:\\Users\\test\\${file.name}`,
      toLocalBackendPath,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([archive]);
    });
    expect(toLocalBackendPath).toHaveBeenCalledWith(
      "primary",
      "C:\\Users\\test\\Fight Night Round 3 (USA).7z",
    );
    await expect
      .element(
        page.getByRole("button", {
          name: "Preview /mnt/c/Users/test/Fight Night Round 3 (USA).7z",
        }),
      )
      .toBeVisible();
  }

  // Outside full access, the same local file still hits the attachment size limit error.
  await act(() => {
    useComposerDraftStore.getState().clearComposerContent(threadRef);
    useComposerDraftStore.getState().setRuntimeMode(threadRef, "approval-required");
  });
  {
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([archive]);
    });
  }
  await expect.element(page.getByText(/exceeds the .* attachment limit\./)).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Preview /tmp/Fight Night Round 3 (USA).7z" }))
    .not.toBeInTheDocument();
});

it("opening the right panel keeps the chat on screen", async () => {
  const thread = threadWithHistory("thread-panel", 1);
  using _environment = installFakeEnvironment([thread]);
  await page.viewport(1400, 900);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();

  act(() => useRightPanelStore.getState().open(scopeThreadRef(ENVIRONMENT_ID, thread.id), "diff"));

  // The chat once rendered forever here, and the app's error screen replaced both.
  await vi.waitFor(() =>
    expect(document.querySelector("[data-active-tab='true']")).toHaveTextContent("Diff"),
  );
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
});

it("leaves a deleted thread's link when the environment has no other threads", async () => {
  const deleted = { ...threadWithHistory("thread-deleted", 1), deleted: true as const };
  using _environment = installFakeEnvironment([deleted]);
  await page.viewport(1400, 900);
  const deletedPath = `/${ENVIRONMENT_ID}/${deleted.id}`;
  const leftDeletedThread = Promise.withResolvers<string>();
  await using _app = await openApp(deletedPath, ({ history }) => {
    const unsubscribe = history.subscribe(() => {
      if (history.location.pathname === deletedPath) return;
      unsubscribe();
      leftDeletedThread.resolve(history.location.pathname);
    });
  });

  expect(await leftDeletedThread.promise).toBe("/");
});

it("a delegated thread names its source by the environment's current name in both places", async () => {
  // The source was renamed after it delegated, and this client is connected to it.
  const delegated = {
    ...threadWithHistory("thread-delegated", 1),
    linkOrigin: { sessionId: "session-source", label: "T3 Code · old-name", access: "full-access" },
    delegatedFrom: {
      environmentId: ENVIRONMENT_ID,
      threadId: ThreadId.make("parent"),
      title: "Parent",
    },
  } as const;
  using _environment = installFakeEnvironment([delegated]);
  await page.viewport(1400, 900);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${delegated.id}`);

  await expect.element(page.getByText("Subagent of")).toBeVisible();
  await expect
    .element(page.getByText(/^From /), { timeout: 5_000 })
    .toHaveTextContent("From Render scenarios");
});

it.each([
  ["its file finishes uploading", true],
  ["the thread's earlier command is answered", false],
])("a sent message keeps its prompt in the saved draft until %s", async (_until, hasFile) => {
  const thread = threadWithHistory(hasFile ? "thread-56383" : "thread-behind-command", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "thread.visit",
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  using _mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "upload-1", relativeUrl: "/upload", expiresAt: 0 }),
  );
  // The upload never finishes, as on a slow link when the page reloads.
  using _send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(() => {});
  const editor = page.getByTestId("composer-editor");
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await userEvent.click(editor);
  if (hasFile) {
    const input = document.querySelector<HTMLInputElement>(
      'form[data-chat-composer-form] input[type="file"]',
    );
    const files = new DataTransfer();
    files.items.add(new File(["step 1 took 9s\n"], "build.log", { type: "text/plain" }));
    input!.files = files.files;
    input!.dispatchEvent(new Event("change", { bubbles: true }));
    await expect.element(page.getByText("build.log").first()).toBeVisible();
    await userEvent.click(editor);
  }
  await insertText("Summarise the slowest steps");
  await userEvent.keyboard("{Enter}");
  // The composer is empty again; a reload must still bring back the unsent prompt.
  await vi.waitFor(() => expect(readComposerDraftPrompt(threadRef)).toBe(""));
  expect(dispatchedCommands().map((sent) => sent.type)).not.toContain("message.dispatch");
  window.dispatchEvent(new Event("beforeunload"));
  await useComposerDraftStore.persist.rehydrate();
  expect(readComposerDraftPrompt(threadRef)).toContain("Summarise the slowest steps");
});

it("recovers a saved voice recording from IndexedDB when reloaded mid-upload", async () => {
  const thread = threadWithHistory("thread-voice-reload", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const recording = new File([new Uint8Array(32_044)], "recording-1700000000000.wav", {
    type: "audio/wav",
  });
  saveVoiceRecording(recording);
  using _cleanup = { [Symbol.dispose]: () => forgetVoiceRecording(recording.name) };
  await vi.waitFor(async () =>
    expect(
      await readVoiceRecording({ name: recording.name, sizeBytes: recording.size }),
    ).not.toBeNull(),
  );

  useComposerDraftStore.getState().addFiles(threadRef, [
    {
      type: "file",
      id: "voice-reload-1",
      name: recording.name,
      mimeType: "audio/wav",
      sizeBytes: recording.size,
      file: recording,
    },
  ]);
  window.dispatchEvent(new Event("beforeunload"));
  await useComposerDraftStore.persist.rehydrate();
  const hydrated = useComposerDraftStore.getState().getComposerDraft(threadRef)?.files[0];
  expect(hydrated && composerFileNeedsReattach(hydrated)).toBe(true);

  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  using _uploads = acceptAttachmentUploads();
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  await vi.waitFor(() => {
    const recovered = useComposerDraftStore.getState().getComposerDraft(threadRef)?.files[0];
    expect(recovered?.file).toBeInstanceOf(File);
    expect(recovered?.uploadedAttachmentId).toBe("upload-1");
  });
  await expect.element(page.getByText("Attach again")).not.toBeInTheDocument();
});

// regression: #57058 clicking the open thread's sidebar row again left focus on the row
it("clicking the open thread's sidebar row again keeps the composer ready to type", async () => {
  await page.viewport(1400, 900);
  const alpha = threadWithHistory("refocus-alpha", 1);
  const beta = threadWithHistory("refocus-beta", 1);
  using _environment = installFakeEnvironment([alpha, beta]);
  await using app = await openApp(`/${ENVIRONMENT_ID}/${alpha.id}`);
  const betaKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, beta.id));
  const betaRow = page.elementLocator(
    await vi.waitFor(() => {
      const row = document.querySelector<HTMLElement>(
        `[role="button"][data-sidebar-row="${betaKey}"]`,
      );
      expect(row).not.toBeNull();
      return row!;
    }),
  );
  await expect.element(betaRow).toBeVisible();

  await userEvent.click(betaRow);
  await vi.waitFor(() => expect(app.router.state.location.pathname).toContain(beta.id));
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveFocus();

  await userEvent.click(betaRow);
  await expect.element(editor).toHaveFocus();
});

it("F2 right after clicking the open thread's sidebar row still starts its rename", async () => {
  await page.viewport(1400, 900);
  const alpha = threadWithHistory("rename-alpha", 1);
  const beta = threadWithHistory("rename-beta", 1);
  using _environment = installFakeEnvironment([alpha, beta]);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${beta.id}`);
  const betaKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, beta.id));
  const betaRow = page.elementLocator(
    await vi.waitFor(() => {
      const row = document.querySelector<HTMLElement>(
        `[role="button"][data-sidebar-row="${betaKey}"]`,
      );
      expect(row).not.toBeNull();
      return row!;
    }),
  );
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveFocus();

  await userEvent.click(betaRow);
  await expect.element(editor).toHaveFocus();
  const focusedKeys: string[] = [];
  const recordKey = (event: Event) => {
    if (event instanceof KeyboardEvent) focusedKeys.push(event.key);
  };
  editor.element().addEventListener("keydown", recordKey);
  await userEvent.keyboard("{F2}");
  editor.element().removeEventListener("keydown", recordKey);
  await vi.waitFor(() =>
    expect(document.querySelector(`[data-sidebar-row="${betaKey}"] input`)).toHaveFocus(),
  );
  // The focused surface (a terminal, when one has focus) must not also receive the F2.
  expect(focusedKeys).toEqual([]);
});

it("a confirmed sidebar rename shows the new title while the server is saving it", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("rename-pending", 1);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "thread.metadata.update",
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const threadKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, thread.id));
  const row = await vi.waitFor(() => {
    const element = document.querySelector<HTMLElement>(
      `[role="button"][data-sidebar-row="${threadKey}"]`,
    );
    expect(element).not.toBeNull();
    return element!;
  });
  await userEvent.click(page.elementLocator(row));
  await userEvent.keyboard("{F2}");
  const input = await vi.waitFor(() => {
    const element = document.querySelector<HTMLInputElement>(
      `[data-sidebar-row="${threadKey}"] input`,
    );
    expect(element).toHaveFocus();
    return element!;
  });
  await userEvent.fill(page.elementLocator(input), "Deployment tasks");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("thread.metadata.update"),
  );

  await vi.waitFor(() =>
    expect(document.querySelector(`[data-sidebar-row="${threadKey}"] input`)).toBeNull(),
  );
  expect(document.querySelector(`[data-sidebar-row="${threadKey}"]`)?.textContent).toContain(
    "Deployment tasks",
  );
  expect(document.querySelector(`[data-sidebar-row="${threadKey}"]`)?.textContent).not.toContain(
    thread.title,
  );
});

it("/fork in an embedded side chat forks from its last completed response", async () => {
  await page.viewport(1400, 900);
  const parent = threadWithHistory("parent-fork", 1);
  const sideChat = { ...threadWithHistory("side-fork", 1), sideChatOf: parent.id };
  const parentRef = scopeThreadRef(ENVIRONMENT_ID, parent.id);
  const sideChatRef = scopeThreadRef(ENVIRONMENT_ID, sideChat.id);
  using _environment = installFakeEnvironment([parent, sideChat], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${parent.id}`);
  await expect.element(page.getByText(`Answer 0 for ${parent.id}.`)).toBeVisible();
  act(() => useRightPanelStore.getState().openThread(parentRef, sideChat.id));
  await expect.element(page.getByText(`Answer 0 for ${sideChat.id}.`)).toBeVisible();

  const sideEditor = page.getByTestId("side-thread-pane").getByTestId("composer-editor");
  await userEvent.click(sideEditor);
  await insertText("/fork");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => {
    expect(
      dispatchedCommands().find((command) => command.type === "thread.fork"),
      "side chat /fork dispatches thread.fork",
    ).toEqual(
      expect.objectContaining({
        sourceThreadId: sideChat.id,
        sourcePoint: { type: "run", runId: sideChat.runs[0]!.id },
      }),
    );
  });
  await expect
    .element(page.getByRole("textbox", { name: `Message ${sideChat.title} fork`, exact: true }))
    .toBeVisible();
  expect(readComposerDraftPrompt(sideChatRef)).toBe("");
});

it("a model picked for an existing thread reaches the server before any message is sent", async () => {
  const stored = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5.4",
    options: [{ id: "reasoningEffort", value: "high" }],
  };
  const thread = { ...threadWithHistory("thread-model-pick", 1), modelSelection: stored };
  const aliasThread = {
    ...threadWithHistory("thread-model-alias", 1),
    modelSelection: { ...stored, model: "gpt-5-codex" },
  };
  using _environment = installFakeEnvironment([thread, aliasThread], { acceptCommands: true });
  await using app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText("Answer 0 for thread-model-pick.")).toBeVisible();

  const modelSets = () =>
    dispatchedCommands().filter((command) => command.type === "thread.model-selection.set");

  await page.getByRole("button", { name: "GPT-5.4", exact: true }).click();
  await page.getByRole("option", { name: /GPT-5\.5/ }).click();
  await vi.waitFor(() =>
    expect(modelSets()).toEqual([
      expect.objectContaining({
        threadId: thread.id,
        modelSelection: { instanceId: "codex", model: "gpt-5.5" },
      }),
    ]),
  );

  // A thread stored under an alias keeps its options when its canonical model is picked.
  await userEvent.keyboard("{Escape}");
  await app.router.navigate({ href: `/${ENVIRONMENT_ID}/${aliasThread.id}` });
  await expect.element(page.getByText("Answer 0 for thread-model-alias.")).toBeVisible();
  await page.getByRole("button", { name: "GPT-5.4", exact: true }).click();
  await page.getByRole("option", { name: /GPT-5\.4/ }).click();
  await vi.waitFor(() =>
    expect(modelSets().at(-1)).toEqual(
      expect.objectContaining({ threadId: aliasThread.id, modelSelection: stored }),
    ),
  );
});

const CLAUDE = ProviderInstanceId.make("claudeAgent");
const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");

/** A Claude thread whose 250k-token context went cold long ago, with its native thread kept for handoff. */
function coldClaudeThread(threadId = "thread-claude") {
  const thread = threadWithHistory(threadId, 3, {
    instanceId: CLAUDE,
    model: "claude-opus-4-6",
  });
  const at = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");
  const providerThread: OrchestrationV2ProviderThread = {
    id: ProviderThreadId.make("provider-thread-claude"),
    driver: CLAUDE_DRIVER,
    providerInstanceId: CLAUDE,
    providerSessionId: null,
    appThreadId: thread.id,
    ownerNodeId: null,
    nativeThreadRef: { driver: CLAUDE_DRIVER, nativeId: "native-claude", strength: "strong" },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: 1,
    lastRunOrdinal: 3,
    handoffIds: [],
    forkedFrom: null,
    pendingBackgroundTasks: [],
    contextUsage: { usedTokens: 250_000, maxTokens: 1_000_000 },
    nativeMetadata: null,
    goal: null,
    createdAt: at,
    updatedAt: at,
  };
  return { ...thread, providerThreads: [providerThread] };
}

it("sends a Codex follow-up on a cold Claude thread without compacting first", async () => {
  const thread = coldClaudeThread();
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    providers: [CLAUDE_PROVIDER, CODEX_PROVIDER],
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 2 for ${thread.id}.`)).toBeVisible();
  const compactAndSend = page.getByRole("button", { name: "Compact and send" });
  await expect.element(compactAndSend).toBeVisible();

  await page.getByRole("button", { name: "Claude Opus 4.6", exact: true }).click();
  // The picker lists only the active provider's models until you search.
  await userEvent.type(page.getByPlaceholder("Search models..."), "GPT-5.4");
  await page.getByRole("option", { name: "GPT-5.4", exact: false }).click();
  await expect.element(page.getByRole("button", { name: "GPT-5.4", exact: true })).toBeVisible();
  await expect.element(compactAndSend).not.toBeInTheDocument();
  // Picking a model leaves the composer's settings menu open.
  await userEvent.keyboard("{Escape}");

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.type(editor, "keep going");
  await userEvent.keyboard("{Enter}");

  const messages = () =>
    dispatchedCommands().flatMap((command) =>
      command.type === "message.dispatch"
        ? [{ text: command.text, instanceId: command.modelSelection?.instanceId }]
        : [],
    );
  const sent = { text: "keep going", instanceId: CODEX_PROVIDER.instanceId };
  await vi.waitFor(() => expect(messages()).toContainEqual(sent));
  expect(messages()).toEqual([sent]);
});

it("the context meter drops Claude's limit when Codex is picked, before any message is sent", async () => {
  const thread = coldClaudeThread("thread-context-meter");
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    providers: [CLAUDE_PROVIDER, CODEX_PROVIDER],
  });
  await page.viewport(1400, 900);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`, () =>
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
      threadDetailsItems: { context: true },
    }),
  );
  const toggleDetails = page.getByRole("button", { name: "Toggle thread details panel" });
  await toggleDetails.click();
  const claudeContext = page.getByText("250k / 1m", { exact: true });
  await expect.element(claudeContext).toBeVisible();

  await page.getByRole("button", { name: "Claude Opus 4.6", exact: true }).click();
  await userEvent.type(page.getByPlaceholder("Search models..."), "GPT-5.4");
  await page.getByRole("option", { name: "GPT-5.4", exact: false }).click();
  await expect.element(page.getByText("Context handoff pending")).toBeVisible();
  // Using the picker dismissed the details popover.
  await userEvent.keyboard("{Escape}");
  await expect.element(toggleDetails).toHaveAttribute("aria-pressed", "false");
  await toggleDetails.click();
  await expect.element(page.getByText("Local checkout", { exact: true })).toBeVisible();
  await expect.element(claudeContext).not.toBeInTheDocument();
});

async function openBootstrapThread(codex: Record<string, unknown>) {
  const thread = { ...threadWithHistory("thread-bootstrap", 0), title: "New thread" };
  await using stack = new AsyncDisposableStack();
  stack.use(
    installFakeEnvironment([thread], { providers: [codex, CLAUDE_PROVIDER], acceptCommands: true }),
  );
  stack.use(await openApp(`/${ENVIRONMENT_ID}/${thread.id}`));
  return stack.move();
}

// `t3` in a folder makes one empty thread there on Codex, whether or not Codex is installed.
it("the empty thread the server made on Codex uses the agent that is set up", async () => {
  await using _app = await openBootstrapThread({
    ...CODEX_PROVIDER,
    installed: false,
    version: null,
    status: "error",
    auth: { status: "unknown" },
    message: "Codex CLI (`codex`) is not installed or not on PATH.",
    setup: { canAuthenticate: true, canInstall: true },
  });

  await expect.element(page.getByRole("button", { name: /Opus 4\.6/ })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "GPT-5.4", exact: true }))
    .not.toBeInTheDocument();
  await expect.element(page.getByText(/Codex is not set up/)).not.toBeInTheDocument();

  // The first message goes to the agent the composer shows.
  const editor = page.getByTestId("composer-editor");
  // The send needs the project, which arrives with the shell snapshot.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await userEvent.click(editor);
  await userEvent.keyboard("hello{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        modelSelection: expect.objectContaining({ instanceId: CLAUDE_PROVIDER.instanceId }),
      }),
    ),
  );
});

it("keeps Codex while it is still being checked", async () => {
  // The first status before a check reads as not installed, but is not known yet.
  await using _app = await openBootstrapThread({
    ...CODEX_PROVIDER,
    installed: false,
    version: null,
    status: "warning",
    auth: { status: "unknown" },
  });

  await expect.element(page.getByRole("button", { name: "GPT-5.4", exact: true })).toBeVisible();
});

it("folds large logs containing thread links in both focused and redirected pastes", async () => {
  const thread = threadWithHistory("paste-thread-link", 1);
  using _environment = installFakeEnvironment([thread]);
  using _uploads = acceptAttachmentUploads();
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  const log = "retrying build job\n".repeat(2_000);
  const pasteLog = (target: Element, environment: string) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData(
      "text/plain",
      `see https://app.t3.codes/threads/${environment}/${thread.id}\n${log}`,
    );
    target.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
    );
  };
  pasteLog(editor.element(), ENVIRONMENT_ID);
  await expect.element(editor.getByText("pasted-text.txt")).toBeVisible();
  (editor.element() as HTMLElement).blur();
  pasteLog(document.body, "unavailable");
  await expect.element(editor.getByText("pasted-text-2.txt")).toBeVisible();
  expect(editor.element().textContent).not.toContain("retrying build job");
});

// ChatView calls this once per render, so its calls count the screen's renders.
vi.mock(import("~/components/ChatView.logic"), async (original) => {
  const logic = await original();
  return { ...logic, deriveTimelineWorking: vi.fn(logic.deriveTimelineWorking) };
});

it("a tool call's start and finish reach the timeline without rendering the chat screen", async () => {
  const history = threadWithHistory("tools", 1);
  const run = { ...history.runs[0]!, status: "running" as const, completedAt: null };
  const thread = {
    ...history,
    runs: [run],
    pendingBackgroundTasks: [
      {
        kind: "monitor" as const,
        taskId: "pull-request-watch:github.com/example/repo#1",
        description: "Watching pull request #1",
      },
    ],
  };
  using _environment = installFakeEnvironment([thread]);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByRole("button", { name: "Stop generation" })).toBeVisible();
  await expect.element(page.getByText(/Watching pull request #1/)).toBeVisible();
  const command = (id: string, ordinal: number, status: "running" | "completed") =>
    pushThreadEvent({
      id: EventId.make(`event-${id}-${status}`),
      type: "turn-item.updated",
      threadId: thread.id,
      occurredAt: thread.items[0]!.updatedAt,
      payload: {
        ...thread.items[0]!,
        id: TurnItemId.make(id),
        ordinal,
        status,
        completedAt: status === "completed" ? thread.items[0]!.updatedAt : null,
        type: "command_execution",
        input: id === "warm-up" ? "pwd" : `ls ${id}`,
        output: "",
        exitCode: status === "completed" ? 0 : null,
      } as never,
    } as never);

  const delivered = () =>
    appAtomRegistry
      .get(
        environmentThreadDetails.quietVisibleTurnItemsAtom(
          scopeThreadRef(ENVIRONMENT_ID, thread.id),
        ),
      )
      .map((row) => [row.item.id, row.item.status]);
  // The first tool row releases what the open thread still holds; the count starts after it.
  command("warm-up", 2, "running");
  command("warm-up", 2, "completed");
  await vi.waitFor(() => expect(delivered()).toContainEqual(["warm-up", "completed"]));
  const renders = vi.mocked(deriveTimelineWorking);
  renders.mockClear();

  for (const [index, id] of ["first", "second"].entries()) {
    command(id, index + 3, "running");
    command(id, index + 3, "completed");
  }
  await vi.waitFor(() => expect(delivered()).toContainEqual(["second", "completed"]));
  await expect.element(page.getByText("Ran ls")).toBeVisible();
  expect(renders, "ChatView rendered for a tool status change").not.toHaveBeenCalled();
});

// regression: #65493
it("opening the sidebar sheet with its shortcut closes the composer model picker", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  const thread = threadWithHistory("thread-65493", 1);
  using _environment = installFakeEnvironment([thread]);
  await page.viewport(700, 800);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const trigger = document.querySelector<HTMLElement>("[data-chat-provider-model-picker]");
  if (!trigger) throw new Error("composer model picker trigger missing");
  const search = page.getByPlaceholder("Search models...");
  const beforeFocus = document.activeElement;
  await userEvent.hover(trigger);
  await expect.element(search).toBeInTheDocument();
  await expect.element(search).not.toBeVisible();
  expect(isModelPickerOpen()).toBe(false);
  expect(document.activeElement).toBe(beforeFocus);
  const preparedInput = search.element();
  await commands.pointerDown();
  try {
    await expect.element(search).toBeVisible();
    expect(search.element()).toBe(preparedInput);
    // In a short window the menu can open under the mouse before release.
    await page.getByRole("option").first().hover({ force: true });
  } finally {
    await commands.pointerUp();
  }
  await expect.element(search).toHaveFocus();

  await userEvent.keyboard("{ControlOrMeta>}b{/ControlOrMeta}");
  await vi.waitFor(() =>
    expect(document.querySelector('[data-mobile="true"][data-open]')).not.toBeNull(),
  );
  await expect.element(search).not.toBeInTheDocument();
});

it("gates Orchestrator on Labs and permissions without changing ordinary chat commands", async () => {
  await page.viewport(1400, 900);
  const providerWithOrchestrate = {
    ...CODEX_PROVIDER,
    slashCommands: [{ name: "orchestrate", description: "Provider orchestrate" }],
  };
  const thread = threadWithHistory("orchestrate-thread", 1);

  {
    using _capabilities = withEnvironmentCapabilities({ projectOrchestration: true });
    using _environment = installFakeEnvironment([thread], {
      acceptCommands: true,
      providers: [providerWithOrchestrate],
    });
    let currentSettings = DEFAULT_SERVER_SETTINGS;
    const savedPatches: Array<unknown> = [];
    using _save = answerRpc(
      WS_METHODS.serverUpdateSettings,
      (input: { readonly patch: Record<string, unknown> }) => {
        savedPatches.push(input.patch);
        currentSettings = { ...currentSettings, ...input.patch };
        return Effect.succeed(currentSettings);
      },
    );
    await using app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
    await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
    await expect.element(page.getByTestId("sidebar-orchestrator-row")).not.toBeInTheDocument();

    act(() => openCommandPalette());
    await expect.element(page.getByTestId("command-palette")).toBeVisible();
    await expect
      .element(page.getByTestId("command-palette").getByText("Open Orchestrator"))
      .not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByTestId("command-palette")).not.toBeInTheDocument();

    const editor = page.getByTestId("composer-editor");
    await userEvent.click(editor);
    await insertText("/orch");
    await expect.element(page.getByText("Provider orchestrate")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    useComposerDraftStore.getState().setPrompt(scopeThreadRef(ENVIRONMENT_ID, thread.id), "");

    await userEvent.click(editor);
    await insertText("/orchestrate API, Web: Rename name to displayName.");
    await page.getByRole("button", { name: "Submit message", exact: true }).click();
    await vi.waitFor(() =>
      expect(dispatchedCommands()).toContainEqual(
        expect.objectContaining({
          type: "message.dispatch",
          text: "/orchestrate API, Web: Rename name to displayName.",
        }),
      ),
    );

    await act(() => app.router.navigate({ to: "/settings/labs" }));
    const toggle = page.getByRole("switch", { name: "Project orchestration" });
    await expect.element(toggle).not.toBeChecked();
    act(() => (toggle.element() as HTMLElement).click());
    await vi.waitFor(() => expect(savedPatches).toEqual([{ projectOrchestrationEnabled: true }]));
    await expect.element(toggle).toBeChecked();
    await expect.element(page.getByTestId("sidebar-orchestrator-row")).toBeInTheDocument();
    act(() => (toggle.element() as HTMLElement).click());
    await vi.waitFor(() =>
      expect(savedPatches).toEqual([
        { projectOrchestrationEnabled: true },
        { projectOrchestrationEnabled: false },
      ]),
    );
    await expect.element(toggle).not.toBeChecked();
    await expect.element(page.getByTestId("sidebar-orchestrator-row")).not.toBeInTheDocument();
  }

  {
    using _capabilities = withEnvironmentCapabilities({ projectOrchestration: true });
    using _environment = installFakeEnvironment([thread], {
      providers: [providerWithOrchestrate],
      settings: { projectOrchestrationEnabled: true },
    });
    const baseFetch = globalThis.fetch;
    let currentScopes: ReadonlyArray<string> = [
      AuthOrchestrationReadScope,
      AuthOrchestrationOperateScope,
    ];
    using _scopedFetch = (() => {
      const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
          window.location.href,
        );
        if (url.pathname === "/api/auth/session") {
          return new Response(
            JSON.stringify({
              authenticated: true,
              auth: {
                policy: "loopback-browser",
                bootstrapMethods: ["one-time-token"],
                sessionMethods: ["browser-session-cookie"],
                sessionCookieName: "t3_session",
              },
              scopes: currentScopes,
              permissions: currentScopes,
              sessionMethod: "browser-session-cookie",
              expiresAt: "2099-01-01T00:00:00.000Z",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return baseFetch(input, init);
      });
      appAtomRegistry.refresh(environmentSession.sessionStateAtom(ENVIRONMENT_ID));
      return {
        [Symbol.dispose]: () => {
          spy.mockRestore();
          appAtomRegistry.refresh(environmentSession.sessionStateAtom(ENVIRONMENT_ID));
        },
      };
    })();
    await using _app = await openApp("/settings/labs");
    const lockedGroup = page.getByRole("group", { name: "Project orchestration" });
    await expect.element(lockedGroup).toHaveAttribute("aria-disabled", "true");
    await expect.element(page.getByTestId("sidebar-orchestrator-row")).toBeInTheDocument();

    currentScopes = [AuthOrchestrationReadScope];
    act(() => appAtomRegistry.refresh(environmentSession.sessionStateAtom(ENVIRONMENT_ID)));
    await expect.element(page.getByTestId("sidebar-orchestrator-row")).not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    act(() => openCommandPalette());
    await expect.element(page.getByTestId("command-palette")).toBeVisible();
    await expect
      .element(page.getByTestId("command-palette").getByText("Open Orchestrator"))
      .not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
  }
});

it("answers Orchestrator status commands itself, and only in the Orchestrator thread", async () => {
  await page.viewport(1400, 900);
  const orchestrator = threadWithHistory(projectOrchestratorThreadId(ENVIRONMENT_ID), 1);
  const ordinary = threadWithHistory("ordinary-weights-thread", 1);
  using _capabilities = withEnvironmentCapabilities({ projectOrchestration: true });
  using _environment = installFakeEnvironment([orchestrator, ordinary], {
    acceptCommands: true,
    settings: { projectOrchestrationEnabled: true },
  });
  const trial = (id: string, model: string): OrchestratorTrial => ({
    id,
    instanceId: ProviderInstanceId.make("codex"),
    model,
    task: `Fix the flaky ${id} test`,
    scores: { correctness: 90 },
    recordedAt: "2026-12-26T10:00:00.000Z",
  });
  let publish: (trials: ReadonlyArray<OrchestratorTrial>) => void = () => {};
  let subscriptions = 0;
  let openSubscriptions = 0;
  using _weights = answerRpc(WS_METHODS.serverSubscribeOrchestratorWeights, () =>
    Stream.callback<OrchestratorWeightsSnapshot>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          subscriptions += 1;
          openSubscriptions += 1;
          publish = (trials) => Queue.offerUnsafe(queue, summarizeOrchestratorTrials(trials));
          publish([]);
        }),
        () => Effect.sync(() => (openSubscriptions -= 1)),
      ),
    ),
  );
  const clears: Array<unknown> = [];
  using _clear = answerRpc(WS_METHODS.serverClearOrchestratorTrials, (input) => {
    clears.push(input);
    publish([]);
    return Effect.succeed(summarizeOrchestratorTrials([]));
  });
  const editor = page.getByTestId("composer-editor");
  const send = async (text: string) => {
    await userEvent.click(editor);
    await insertText(text);
    await page.getByRole("button", { name: "Submit message", exact: true }).click();
  };

  await using app = await openApp(`/${ENVIRONMENT_ID}/${ordinary.id}`);
  await expect.element(page.getByText(`Answer 0 for ${ordinary.id}.`)).toBeVisible();
  await send("/weights");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "message.dispatch", text: "/weights" }),
    ),
  );
  expect(subscriptions).toBe(0);
  const orchestratorRef = scopeThreadRef(ENVIRONMENT_ID, orchestrator.id);
  const orchestratorDraft = () =>
    useComposerDraftStore.getState().getComposerDraft(orchestratorRef)?.prompt ?? "";

  await act(() => app.router.navigate({ to: `/${ENVIRONMENT_ID}/${orchestrator.id}` }));
  await expect.element(page.getByText("Model weights have not been measured yet")).toBeVisible();
  await expect.element(page.getByText(/Project assignments/)).toBeVisible();

  await send("/weights");
  const dialog = page.getByRole("dialog", { name: "Orchestrator status" });
  await expect.element(dialog).toBeVisible();
  await expect.element(dialog.getByText("Default scoring rubric")).toBeVisible();
  expect(orchestratorDraft()).toBe("");
  act(() => publish([trial("login", "gpt-6.3-astra"), trial("sync", "claude-opus-5-6")]));
  await expect.element(dialog.getByRole("cell", { name: "gpt-6.3-astra" })).toBeVisible();

  await dialog.getByRole("button", { name: "Remove trial: Fix the flaky login test" }).click();
  await vi.waitFor(() => expect(clears).toEqual([{ trialIds: ["login"] }]));
  await act(() => useComposerDraftStore.getState().setPrompt(orchestratorRef, "Keep my note"));
  await dialog.getByRole("button", { name: "Draft a comparison" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  await vi.waitFor(() =>
    expect(orchestratorDraft()).toBe(`Keep my note\n\n${ORCHESTRATOR_MEASURE_PROMPT}`),
  );
  expect(dispatchedCommands().filter((command) => command.type === "message.dispatch")).toEqual([
    expect.objectContaining({ threadId: ordinary.id }),
  ]);

  const headline = page.getByText("Model weights have not been measured yet");
  const hideStatus = page.getByRole("button", {
    name: "Hide Orchestrator status for this session",
  });
  const push = (type: string, payload: object) =>
    act(() =>
      pushThreadEvent({
        id: EventId.make(`event-${type}`),
        type,
        threadId: orchestrator.id,
        occurredAt: orchestrator.items[0]!.updatedAt,
        payload,
      } as never),
    );
  await hideStatus.click();
  await expect.element(headline).not.toBeInTheDocument();
  const previousRun = orchestrator.runs[0]!;
  await push("run.created", {
    ...previousRun,
    id: RunId.make("fresh-session-run"),
    ordinal: previousRun.ordinal + 1,
    freshContext: true,
  });
  await expect.element(headline).toBeVisible();

  // Settings keeps the conversation mounted out of sight, where nothing shows the weights.
  await act(() => app.router.navigate({ to: "/settings/general" }));
  await vi.waitFor(() => expect(openSubscriptions).toBe(0));
  await act(() => app.router.navigate({ to: `/${ENVIRONMENT_ID}/${orchestrator.id}` }));
  await expect.element(headline).toBeVisible();

  // A question that arrives mid-word is held back, so the text is still the next message.
  await act(() => useComposerDraftStore.getState().setPrompt(orchestratorRef, ""));
  await userEvent.click(editor);
  await insertText("/weight");
  const requestId = RuntimeRequestId.make("weights-question");
  const nodeId = NodeId.make("weights-question");
  await push("turn-item.updated", {
    ...orchestrator.items[0]!,
    id: TurnItemId.make("weights-question"),
    nodeId,
    ordinal: 10,
    type: "user_input_request",
    requestId,
    questions: [
      {
        id: "command",
        header: "Command",
        question: "Which command should I document?",
        options: [{ label: "/clear", description: "Starts a fresh session" }],
      },
    ],
  });
  await push("runtime-request.updated", {
    id: requestId,
    nodeId,
    providerTurnId: null,
    nativeRequestRef: null,
    kind: "user_input",
    status: "pending",
    responseCapability: { type: "live", providerSessionId: "session" },
    createdAt: orchestrator.items[0]!.updatedAt,
    resolvedAt: null,
  });
  await insertText("s");
  await userEvent.keyboard("{Enter}");
  await expect.element(dialog).toBeVisible();
  expect(orchestratorDraft()).toBe("");
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();

  // Once shown, the question owns the composer's text, so the command is the answer.
  await expect.element(page.getByText("Which command should I document?")).toBeVisible();
  await userEvent.click(editor);
  await insertText("/weights");
  await page.getByRole("button", { name: "Submit answer" }).click();
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ requestId, answers: { command: "/weights" } }),
    ),
  );
  await expect.element(dialog).not.toBeInTheDocument();
  expect(dispatchedCommands().filter((command) => command.type === "message.dispatch")).toEqual([
    expect.objectContaining({ threadId: ordinary.id }),
  ]);
});

it("opens one Orchestrator above projects and pins, keeping work accessible on disable", async () => {
  await page.viewport(1400, 900);
  const orchestratorThreadId = projectOrchestratorThreadId(ENVIRONMENT_ID);
  const scratchProjectId = ProjectId.make("project-scratch");
  const at = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");
  const reconnectPrimaryEnvironment = async () => {
    await runAtomCommand(appAtomRegistry, environmentCatalog.setEnabled, {
      environmentId: ENVIRONMENT_ID,
      enabled: false,
    });
    await runAtomCommand(appAtomRegistry, environmentCatalog.setEnabled, {
      environmentId: ENVIRONMENT_ID,
      enabled: true,
    });
  };

  {
    using _capabilities = withEnvironmentCapabilities({ projectOrchestration: true });
    using _environment = installFakeEnvironment([], {
      settings: { projectOrchestrationEnabled: true },
    });
    let pushShellItems: ((items: ReadonlyArray<OrchestrationV2ShellStreamItem>) => void) | null =
      null;
    using _emptyShell = answerRpc(ORCHESTRATION_V2_WS_METHODS.subscribeShell, () =>
      Stream.callback<OrchestrationV2ShellStreamItem>((queue) =>
        Effect.sync(() => {
          const push = (items: ReadonlyArray<OrchestrationV2ShellStreamItem>) => {
            Queue.offerAllUnsafe(queue, items);
          };
          pushShellItems = push;
          push([
            {
              kind: "snapshot",
              snapshot: {
                schemaVersion: 1,
                snapshotSequence: 100,
                projects: [],
                threads: [],
                archivedThreads: [],
              },
            },
            { kind: "synchronized" },
          ]);
        }),
      ),
    );
    await reconnectPrimaryEnvironment();
    // A fresh install has no persisted drafts. Other tests exercise draft recovery across reloads.
    using cleanup = new DisposableStack();
    const previousDrafts = useComposerDraftStore.getState();
    cleanup.defer(() => useComposerDraftStore.setState(previousDrafts, true));
    clearComposerDraftsEnvironment(ENVIRONMENT_ID);
    let shouldRefuseOpen = true;
    const openCalls: Array<unknown> = [];
    using _openOrchestrator = answerRpc(WS_METHODS.serverOpenProjectOrchestrator, (input) => {
      openCalls.push(input);
      if (shouldRefuseOpen) {
        return Effect.fail(
          new OrchestrationDispatchCommandError({
            message: "Orchestrator host refused open.",
          }),
        );
      }
      return Effect.succeed({ threadId: orchestratorThreadId, projectId: scratchProjectId });
    });
    const orchestratorShell = {
      id: orchestratorThreadId,
      projectId: scratchProjectId,
      title: "Orchestrator",
      providerInstanceId: ProviderInstanceId.make("codex"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: {
        rootThreadId: orchestratorThreadId,
        parentThreadId: null,
        relationshipToParent: null,
      },
      forkedFrom: null,
      createdBy: "user" as const,
      creationSource: "web" as const,
      latestRunId: null,
      activeRunId: null,
      status: "idle" as const,
      pendingRuntimeRequest: null,
      latestVisibleMessage: null,
      latestUserMessageAt: null,
      hasActionableProposedPlan: false,
      itemCount: 0,
      visibleItemCount: 0,
      createdAt: at,
      updatedAt: at,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: at,
      deletedAt: null,
    };
    using _subscribeOrchestratorThread = answerRpc(
      ORCHESTRATION_V2_WS_METHODS.subscribeThread,
      (input: { readonly threadId: ThreadId }) => {
        if (input.threadId !== orchestratorThreadId) return Stream.never;
        return Stream.fromIterable<OrchestrationV2ThreadStreamItem>([
          {
            kind: "snapshot",
            snapshotSequence: 2,
            projection: {
              thread: {
                id: orchestratorShell.id,
                projectId: orchestratorShell.projectId,
                title: orchestratorShell.title,
                providerInstanceId: orchestratorShell.providerInstanceId,
                modelSelection: orchestratorShell.modelSelection,
                runtimeMode: orchestratorShell.runtimeMode,
                interactionMode: orchestratorShell.interactionMode,
                branch: null,
                worktreePath: null,
                activeProviderThreadId: null,
                lineage: orchestratorShell.lineage,
                forkedFrom: null,
                createdBy: "user",
                creationSource: "web",
                createdAt: at,
                updatedAt: at,
                archivedAt: null,
                settledOverride: null,
                settledAt: null,
                lastVisitedAt: at,
                deletedAt: null,
              },
              runs: [],
              attempts: [],
              nodes: [],
              subagents: [],
              providerSessions: [],
              providerThreads: [],
              providerTurns: [],
              runtimeRequests: [],
              messages: [],
              plans: [],
              turnItems: [],
              checkpointScopes: [],
              checkpoints: [],
              contextHandoffs: [],
              contextTransfers: [],
              visibleTurnItems: [],
              updatedAt: at,
            },
          },
          { kind: "synchronized" },
        ]);
      },
    );

    await using app = await openApp("/");
    await expect.element(page.getByText("What should we work on?")).toBeVisible();
    await expect.element(page.getByText("No projects yet")).toBeVisible();
    const orchestratorRow = page.getByTestId("sidebar-orchestrator-row");
    await expect.element(orchestratorRow).toBeVisible();
    expect(app.router.state.location.pathname).toBe("/");
    expect(
      orchestratorRow
        .element()
        .compareDocumentPosition(page.getByText("No projects yet").element()) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    const heroAddProjectButton = page
      .getByRole("main")
      .getByRole("button", { name: "Add project", exact: true })
      .element() as HTMLElement;
    heroAddProjectButton.focus();
    expect(document.activeElement).toBe(heroAddProjectButton);

    await userEvent.click(orchestratorRow);
    await expect.element(page.getByText("Could not open Orchestrator")).toBeVisible();
    await expect.element(page.getByText("Orchestrator host refused open.")).toBeVisible();
    expect(app.router.state.location.pathname).toBe("/");
    expect(document.activeElement).toBe(heroAddProjectButton);

    shouldRefuseOpen = false;
    await userEvent.click(orchestratorRow);
    await vi.waitFor(() =>
      expect(
        isThreadRoutePathname(
          app.router.state.location.pathname,
          scopeThreadRef(ENVIRONMENT_ID, orchestratorThreadId),
        ),
      ).toBe(true),
    );
    expect(openCalls).toEqual([{}, {}]);
    expect(dispatchedCommands()).toEqual([]);
    await expect.element(orchestratorRow).toHaveAttribute("aria-current", "page");
    await expect.element(page.getByTestId("composer-editor")).toBeVisible();

    act(() => {
      if (!pushShellItems) throw new Error("pushShellItems missing");
      pushShellItems([
        {
          kind: "snapshot",
          snapshot: {
            schemaVersion: 1,
            snapshotSequence: 101,
            projects: [
              {
                id: scratchProjectId,
                title: "No project",
                workspaceRoot: "/workspace/.t3/scratch",
                repositoryIdentity: null,
                defaultModelSelection: null,
                scripts: [],
                createdAt: "2026-03-17T19:12:28.000Z",
                updatedAt: "2026-03-17T19:12:28.000Z",
              },
              {
                id: PROJECT_ID,
                title: "render",
                workspaceRoot: "/workspace/render",
                repositoryIdentity: null,
                defaultModelSelection: null,
                scripts: [],
                createdAt: "2026-03-17T19:12:28.000Z",
                updatedAt: "2026-03-17T19:12:28.000Z",
              },
            ],
            threads: [orchestratorShell],
            archivedThreads: [],
          },
        },
        { kind: "synchronized" },
      ]);
    });
    await expect.element(page.getByTestId("sidebar-row-card")).not.toBeInTheDocument();
    await expect.element(page.getByText("No threads yet")).not.toBeInTheDocument();

    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
      boringSidebarEnabled: true,
    });
    await expect.element(orchestratorRow).toBeVisible();
    await expect.element(page.getByText("No threads yet")).not.toBeInTheDocument();

    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    await page.getByRole("combobox", { name: "Projects", exact: true }).click();
    await page.getByRole("option", { name: /render/ }).click();
    await expect.element(page.getByText("No threads in render yet")).toBeVisible();
    await page.getByRole("button", { name: "Show all projects" }).click();
    await expect.element(page.getByText("No threads in render yet")).not.toBeInTheDocument();
  }

  {
    const existingOrchestrator = {
      ...threadWithHistory(orchestratorThreadId, 1),
      id: orchestratorThreadId,
      title: "Orchestrator",
    };
    const sameTitleOrdinary = {
      ...threadWithHistory("user-named-orchestrator", 1),
      title: "Orchestrator",
    };
    const pinnedOrdinary = {
      ...threadWithHistory("pinned-task", 1),
      title: "Pinned task",
    };
    using _capabilities = withEnvironmentCapabilities({ projectOrchestration: true });
    using _environment = installFakeEnvironment(
      [existingOrchestrator, sameTitleOrdinary, pinnedOrdinary],
      {
        acceptCommands: true,
        settings: { projectOrchestrationEnabled: true },
      },
    );
    await reconnectPrimaryEnvironment();
    let currentSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      projectOrchestrationEnabled: true,
    };
    using _save = answerRpc(
      WS_METHODS.serverUpdateSettings,
      (input: { readonly patch: Record<string, unknown> }) => {
        currentSettings = { ...currentSettings, ...input.patch };
        return Effect.succeed(currentSettings);
      },
    );
    const paletteOpenCalls: Array<unknown> = [];
    using _openOrchestrator = answerRpc(WS_METHODS.serverOpenProjectOrchestrator, (input) => {
      paletteOpenCalls.push(input);
      return Effect.succeed({ threadId: orchestratorThreadId, projectId: PROJECT_ID });
    });

    await using app = await openApp("/");
    await vi.waitFor(() => expect(app.router.state.location.pathname).toMatch(/^\/draft\//));
    const draftId = DraftId.make(app.router.state.location.pathname.slice("/draft/".length));
    const draftEditor = page.getByTestId("composer-editor");
    await userEvent.click(draftEditor);
    await insertText("Keep this unsent project draft");
    await vi.waitFor(() =>
      expect(readComposerDraftPrompt(draftId)).toBe("Keep this unsent project draft"),
    );

    const pinnedRowKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, pinnedOrdinary.id));
    const sameTitleRowKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, sameTitleOrdinary.id));
    const orchestratorRowKey = scopedThreadKey(
      scopeThreadRef(ENVIRONMENT_ID, orchestratorThreadId),
    );

    await vi.waitFor(() => {
      expect(
        document.querySelector(`[data-thread-item="${CSS.escape(sameTitleRowKey)}"]`),
      ).not.toBeNull();
      expect(
        document.querySelector(`[data-thread-item="${CSS.escape(pinnedRowKey)}"]`),
      ).not.toBeNull();
    });
    expect(
      document.querySelector(`[data-thread-item="${CSS.escape(orchestratorRowKey)}"]`),
    ).toBeNull();

    const orchestratorRow = page.getByTestId("sidebar-orchestrator-row");
    await expect.element(orchestratorRow).toBeVisible();
    const firstOrdinaryItem = document.querySelector<HTMLElement>("[data-thread-item]")!;
    expect(
      orchestratorRow.element().compareDocumentPosition(firstOrdinaryItem) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    act(() => openCommandPalette());
    await expect.element(page.getByTestId("command-palette")).toBeVisible();
    const paletteItem = page.getByTestId("command-palette").getByText("Open Orchestrator");
    await expect.element(paletteItem).toBeVisible();
    await userEvent.click(paletteItem);

    await vi.waitFor(() =>
      expect(
        isThreadRoutePathname(
          app.router.state.location.pathname,
          scopeThreadRef(ENVIRONMENT_ID, orchestratorThreadId),
        ),
      ).toBe(true),
    );
    await expect.element(page.getByText(`Answer 0 for ${orchestratorThreadId}.`)).toBeVisible();
    expect(paletteOpenCalls).toEqual([{}]);
    expect(readComposerDraftPrompt(draftId)).toBe("Keep this unsent project draft");
    expect(dispatchedCommands().filter((command) => command.type === "message.dispatch")).toEqual(
      [],
    );

    await act(() => app.router.navigate({ to: "/settings/labs" }));
    const toggle = page.getByRole("switch", { name: "Project orchestration" });
    await expect.element(toggle).toBeChecked();
    act(() => (toggle.element() as HTMLElement).click());
    await expect.element(toggle).not.toBeChecked();
    await expect.element(page.getByTestId("sidebar-orchestrator-row")).not.toBeInTheDocument();
    await vi.waitFor(() =>
      expect(
        document.querySelector(`[data-thread-item="${CSS.escape(orchestratorRowKey)}"]`),
      ).not.toBeNull(),
    );
  }
});

it("the Cite shortcut quotes HTML preview text when the last input in the chat was a click", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("cite-preview", 1);
  const reply = thread.items[1]!;
  const html =
    injectHtmlRenderBootstrap(`<!doctype html><html><body style="margin:0;font:20px sans-serif"><span>Revenue</span><script>
    parent.postMessage({ loaded: true }, "*");
    addEventListener("message", ({ data }) => {
      if (data.params?.shortcuts?.some(({ key }) => key === "u")) parent.postMessage({ canCite: true }, "*");
    });
  </script></body></html>`);
  using _asset = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({
      // The open comment swallows the query the app adds to the URL.
      relativeUrl: `data:text/html,${encodeURIComponent(`${html}${HTML_RENDER_SELECTION_SCRIPT}<!--`)}`,
      expiresAt: Number.MAX_SAFE_INTEGER,
    }),
  );
  using _environment = installFakeEnvironment(
    [
      {
        ...thread,
        items: [
          thread.items[0]!,
          {
            id: TurnItemId.make("cite-preview-render"),
            threadId: thread.id,
            runId: reply.runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "completed",
            title: null,
            startedAt: reply.startedAt,
            completedAt: reply.completedAt,
            updatedAt: reply.updatedAt,
            type: "dynamic_tool",
            toolName: "mcp__t3-code__html_render",
            input: { title: "Chart", height: 200 },
            output: {
              structuredContent: {
                htmlRender: { attachmentId: "cite-preview.html", title: "Chart", height: 200 },
              },
              content: [],
            },
          },
          { ...reply, ordinal: 2 },
        ],
      },
    ],
    {
      keybindings: [
        ...DEFAULT_RESOLVED_KEYBINDINGS,
        {
          command: "chat.citeSelection",
          shortcut: {
            key: "u",
            ctrlKey: true,
            shiftKey: true,
            altKey: false,
            metaKey: false,
            modKey: false,
          },
        },
      ],
    },
  );
  let loaded = false;
  let canCite = false;
  const listener = new AbortController();
  using _listener = { [Symbol.dispose]: () => listener.abort() };
  window.addEventListener(
    "message",
    ({ data }) => {
      loaded ||= data?.loaded === true;
      canCite ||= data?.canCite === true;
    },
    { signal: listener.signal },
  );
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const chart = page.getByTitle("Chart");
  await expect.element(chart).toBeInTheDocument();
  // The frame loads lazily, once it is on screen.
  chart.element().scrollIntoView();
  await vi.waitFor(() => expect(loaded).toBe(true));
  await userEvent.click(page.getByText("ran the tests"));
  await userEvent.dblClick(chart, { position: { x: 20, y: 10 } });
  await expect
    .element(page.getByRole("button", { name: "Cite selection in composer" }))
    .toBeVisible();
  await vi.waitFor(() => expect(canCite).toBe(true));

  const windowFocused = new Promise((resolve) =>
    window.addEventListener("focus", resolve, { once: true }),
  );
  const chord = { modifiers: 10, key: "U", code: "KeyU", windowsVirtualKeyCode: 85 };
  {
    using _timers = fakeTimers();
    await cdp().send("Input.dispatchKeyEvent", { ...chord, type: "rawKeyDown" });
    await windowFocused;
    // ChatView refocuses the composer two frames after window focus.
    await act(() => {
      vi.advanceTimersToNextFrame();
      vi.advanceTimersToNextFrame();
    });
    await cdp().send("Input.dispatchKeyEvent", { ...chord, type: "keyUp" });
  }

  await expect.element(page.getByTestId("composer-editor")).toHaveTextContent("Revenue");
  // regression: #67468
  await expect.element(page.getByPlaceholder("Add an optional comment...")).toBeVisible();
});
