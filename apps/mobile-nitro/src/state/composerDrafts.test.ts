import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  formatComposerContextReference,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

const storage = vi.hoisted(() => ({
  readCacheFile: vi.fn(async () =>
    JSON.stringify({
      version: 1,
      drafts: { "env:thread": { text: "", modelAlias: "fast" } },
    }),
  ),
  writeCacheFile: vi.fn(async (_name: string, _value: string) => {}),
}));
vi.mock("../platform/native.ts", () => ({ t3Platform: () => storage }));
vi.mock("./registry.ts", () => ({ appAtomRegistry: AtomRegistry.make() }));

const {
  addComposerDraftRecord,
  clearComposerDraft,
  composerDraftContext,
  readComposerDraft,
  restoreComposerDraft,
  setComposerDraftModelAlias,
  setComposerDraftText,
  waitForComposerDraftsLoaded,
} = await import("./composerDrafts.ts");

const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };

it("restores an alias-only draft and durably clears that alias after a concrete pick", async () => {
  const key = "env:thread";
  await waitForComposerDraftsLoaded();
  expect(readComposerDraft(key).modelAlias).toBe("fast");
  await setComposerDraftModelAlias(key, "deep");
  expect(JSON.parse(storage.writeCacheFile.mock.lastCall![1]).drafts[key]).toEqual({
    text: "",
    modelAlias: "deep",
  });
  await setComposerDraftModelAlias(key, undefined);
  expect(readComposerDraft(key).modelAlias).toBeUndefined();
  expect(JSON.parse(storage.writeCacheFile.mock.lastCall![1]).drafts[key]).toBeUndefined();
});

it("sends the renamed thread's record for a chip written before the rename", () => {
  const before = threadContextRecord(ref, "Old title");
  addComposerDraftRecord("renamed", before);
  const text = `see ${formatComposerContextReference(before)}`;

  const after = threadContextRecord(ref, "New title");
  addComposerDraftRecord("renamed", after);

  expect(composerDraftContext("renamed", text)).toEqual([after]);
});

it("does not send a record whose chip sits inside a fenced code block", () => {
  const record = threadContextRecord(ref, "Title");
  addComposerDraftRecord("fenced", record);
  const text = `\`\`\`\n${formatComposerContextReference(record)}\n\`\`\``;

  expect(composerDraftContext("fenced", text)).toEqual([]);
});

it("keeps the follow-up typed while a failed send was pending", () => {
  setComposerDraftText("pending", "Check the build");
  clearComposerDraft("pending");
  setComposerDraftText("pending", "Also check the logs");

  restoreComposerDraft("pending", "Check the build", []);

  expect(readComposerDraft("pending").text).toBe("Check the build\n\nAlso check the logs");
});
