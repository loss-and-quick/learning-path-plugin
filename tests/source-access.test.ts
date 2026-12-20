import { test } from "node:test";
import assert from "node:assert/strict";
import type { LearningPath, UploadedSourceReference, WorkspaceManifest } from "../src/domain.ts";
import {
  architectAccess,
  assertDraftSources,
  childAccess,
  pathSourceIds,
  uploadedSpineSources,
} from "../src/source-access.ts";
import type { LearningPathStore } from "../src/store.ts";
import { AT, ITEM_ID, ITEM_ID_2, UUID, clone, makeItem, makeManifest, makePath } from "./fixtures.ts";

const SUPPLEMENT_ID = "3f2504e0-4f89-11d3-9a0c-0305e82c3303";
const WORKSPACE_SOURCE_ID = "3f2504e0-4f89-11d3-9a0c-0305e82c3304";
const FOREIGN_ID = "3f2504e0-4f89-11d3-9a0c-0305e82c3305";

const reference = (sourceId: string, name: string): UploadedSourceReference => ({
  sourceId,
  name,
  uploadedAt: AT,
});

function storeFixture(
  paths: readonly LearningPath[],
  sources: readonly UploadedSourceReference[],
  workspaces: Readonly<Record<string, WorkspaceManifest | null>> = {},
  attached: Readonly<Record<string, readonly UploadedSourceReference[]>> = {},
  missing = new Set<string>(),
): LearningPathStore {
  return {
    paths: () => paths,
    sources: () => sources,
    workspace: (pathId: string) => workspaces[pathId] ?? null,
    conversationSources: (id: string) => attached[id] ?? [],
    conversationSourceIds: (id: string) => (attached[id] ?? []).map((source) => source.sourceId.toLowerCase()),
    sourceMetadata: (sourceId: string) => sources.find((source) => source.sourceId.toLowerCase() === sourceId.toLowerCase()) ?? null,
    readSource: (sourceId: string) => (missing.has(sourceId.toLowerCase()) ? null : `content:${sourceId}`),
  } as unknown as LearningPathStore;
}

test("uploadedSpineSources includes corpus uploads and canonical supplements, never canonical references", () => {
  const uploaded = reference(UUID, "corpus.md");
  const supplement = reference(SUPPLEMENT_ID, "supplement.md");
  assert.deepEqual(uploadedSpineSources({ mode: "uploaded", sources: [uploaded] }), [uploaded]);
  assert.deepEqual(
    uploadedSpineSources({
      mode: "canonical",
      references: [{ title: "A canonical book", kind: "textbook" }],
      supplements: [supplement],
    }),
    [supplement],
  );
});

test("architectAccess scopes listing, readability and owned paths, including mixed-case UUIDs", () => {
  const attached = reference(UUID, "attached.md");
  const spine = reference(SUPPLEMENT_ID.toUpperCase(), "owned-spine.md");
  const workspace = reference(WORKSPACE_SOURCE_ID, "workspace.md");
  const foreign = reference(FOREIGN_ID, "foreign.md");
  const owned = { ...clone(makePath()), sourceSpine: { mode: "uploaded" as const, sources: [spine] } };
  const foreignPath = {
    ...clone(makePath()),
    id: "foreign-path",
    architectChatId: "chat-foreign",
    sourceSpine: { mode: "uploaded" as const, sources: [foreign] },
  };
  const workspaceManifest = makeManifest({
    items: [
      makeItem({ id: ITEM_ID, kind: "source", title: "Linked source", sourceId: workspace.sourceId, links: [{ to: "n-concept", rel: "grounds" }] }),
      makeItem({ id: ITEM_ID_2, kind: "source", title: "Space source", sourceId: foreign.sourceId, links: [{ to: "space", rel: "grounds" }] }),
    ],
  });
  const store = storeFixture(
    [owned, foreignPath],
    [attached, spine, workspace, foreign],
    { [owned.id]: workspaceManifest },
    { ["chat-architect"]: [attached] },
  );

  const access = architectAccess(store, "chat-architect");
  assert.deepEqual(access.ownedPaths.map((path) => path.id), [owned.id]);
  assert.deepEqual(access.listed.map((source) => source.name), ["attached.md", "owned-spine.md"]);
  assert.deepEqual([...access.readableById.values()].map((source) => source.name), ["attached.md", "owned-spine.md", "workspace.md"]);
  assert.equal(access.readableById.has(SUPPLEMENT_ID), true);
  assert.equal(access.readableById.has(FOREIGN_ID), false);

  const empty = architectAccess(store, null);
  assert.deepEqual(empty.ownedPaths, []);
  assert.deepEqual(empty.listed, []);
  assert.equal(empty.readableById.size, 0);
});

test("childAccess keeps workspace item ids distinct and exposes only node-linked items plus spine uploads", () => {
  const spine = reference(UUID, "spine.md");
  const linkedSource = reference(SUPPLEMENT_ID, "linked.md");
  const path = { ...clone(makePath()), sourceSpine: { mode: "uploaded" as const, sources: [spine] } };
  const workspace = makeManifest({
    items: [
      makeItem({ id: ITEM_ID, kind: "note", title: "Visible note", links: [{ to: "n-concept", rel: "informs" }] }),
      makeItem({ id: ITEM_ID_2, kind: "source", title: "Visible source", sourceId: linkedSource.sourceId, links: [{ to: "n-concept", rel: "grounds" }] }),
      makeItem({ id: WORKSPACE_SOURCE_ID, kind: "note", title: "Other node", links: [{ to: "n-skill", rel: "informs" }] }),
    ],
  });
  const access = childAccess(path, "n-concept", workspace);
  assert.deepEqual(access.linkedItems.map((item) => item.title), ["Visible note", "Visible source"]);
  assert.equal(access.readableById.has(UUID), true);
  assert.equal(access.readableById.has(SUPPLEMENT_ID), true);
  assert.equal(access.readableById.has(ITEM_ID), false, "workspace item ids never become source ids");
  assert.equal(access.readableById.has(WORKSPACE_SOURCE_ID), false);
});

test("assertDraftSources authorizes persisted access before reads, dedupes UUIDs and reports stored metadata", () => {
  const stored = reference(UUID, "stored-name.md");
  const missing = reference(SUPPLEMENT_ID, "stored-missing.md");
  const store = storeFixture([], [stored, missing], {}, { chat: [stored, missing] }, new Set([SUPPLEMENT_ID]));
  const access = architectAccess(store, "chat");
  const problems = assertDraftSources(store, access, [
    { ...stored, sourceId: UUID.toUpperCase(), name: "model-name.md" },
    { ...stored, sourceId: UUID, name: "duplicate-model-name.md" },
    { ...missing, name: "wrong-model-missing.md" },
    reference(FOREIGN_ID, "unreadable-model-name.md"),
  ]);
  assert.deepEqual(problems, [
    { kind: "unauthorized", sourceId: FOREIGN_ID, name: "unreadable-model-name.md" },
    { kind: "missing", sourceId: SUPPLEMENT_ID, name: "stored-missing.md" },
  ]);
});

test("pathSourceIds is a retention set across spine uploads, supplements and every workspace source filing", () => {
  const uploaded = reference(UUID, "uploaded.md");
  const supplement = reference(SUPPLEMENT_ID, "supplement.md");
  const path = {
    ...clone(makePath()),
    sourceSpine: {
      mode: "canonical" as const,
      references: [{ title: "Canonical", kind: "textbook" as const }],
      supplements: [uploaded, supplement],
    },
  };
  const workspace = makeManifest({
    items: [
      makeItem({ kind: "source", sourceId: WORKSPACE_SOURCE_ID, links: [{ to: "space", rel: "grounds" }] }),
    ],
  });
  assert.deepEqual([...pathSourceIds(path, workspace)].sort(), [UUID, SUPPLEMENT_ID, WORKSPACE_SOURCE_ID].sort());
});
