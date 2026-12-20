/** Path Hub state machine tests.
 *
 * The reducer is pure, so every transition in the hub's table is proven here
 * without a DOM or a backend: mount precedence, hide-never-reopens,
 * browse-doesn't-steal-a-running-chat, the once-only chat-draft seed, the
 * created-path ownership match and the inspector's tab/open/close rules.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  architectVisible,
  effectiveNodeId,
  initialHubState,
  inspectorTab,
  inspectorVisible,
  isEditingSelectedPath,
  transition,
} from "../src/view/hub-state.ts";
import type { HubEffect, HubEvent, HubRestoreSeed, HubState } from "../src/view/hub-state.ts";

const emptyPane = { conversationId: null, isNewDraft: false };

function seed(overrides: Partial<HubRestoreSeed> = {}): HubRestoreSeed {
  return {
    hasSnapshot: false,
    conversationId: null,
    architectOpen: false,
    selectedPathId: null,
    hasDraft: false,
    ...overrides,
  };
}

function run(start: HubState, events: readonly HubEvent[]): { state: HubState; effects: HubEffect[] } {
  let state = start;
  const effects: HubEffect[] = [];
  for (const event of events) {
    const result = transition(state, event);
    state = result.state;
    effects.push(...result.effects);
  }
  return { state, effects };
}

const loaded = (id: string): HubEvent => ({ type: "conversationLoaded", id, open: null });

test("mount precedence: explicit navigation wins over the activation snapshot", () => {
  const restore = seed({ hasSnapshot: true, conversationId: "chat-restored", architectOpen: true });

  const navigated = run(initialHubState(), [
    { type: "mountRestore", restore },
    { type: "mountRestoreStep", restore, navigated: true, pane: emptyPane, draftRestored: false },
    { type: "coldStartProbe", coldStart: false, navigated: true, pane: emptyPane },
  ]);
  assert.deepEqual(navigated.effects, [], "a navigation target suppresses restore and discovery");

  const restored = run(initialHubState(), [
    { type: "mountRestore", restore },
    { type: "mountRestoreStep", restore, navigated: false, pane: emptyPane, draftRestored: false },
  ]);
  assert.deepEqual(restored.effects, [{ type: "loadConversation", id: "chat-restored", open: "open" }]);

  const closedBefore = seed({ hasSnapshot: true, conversationId: "chat-restored", architectOpen: false });
  const restoredClosed = run(initialHubState(), [
    { type: "mountRestore", restore: closedBefore },
    { type: "mountRestoreStep", restore: closedBefore, navigated: false, pane: emptyPane, draftRestored: false },
  ]);
  assert.deepEqual(restoredClosed.effects, [
    { type: "loadConversation", id: "chat-restored", open: "close" },
  ]);
});

test("mount precedence: cold start picks the selected path's chat, then a sole unclaimed run, never a guess", () => {
  const base = initialHubState();
  const probe = run(base, [{ type: "coldStartProbe", coldStart: true, navigated: false, pane: emptyPane }]);
  assert.deepEqual(probe.effects, [{ type: "listRunningConversations" }]);

  const picked = (running: string[], claimed: string[], selectedPathChatId: string | null) =>
    run(base, [
      {
        type: "coldStartCandidates",
        running: running.map((id) => ({ id })),
        claimedChatIds: claimed,
        selectedPathChatId,
        pane: emptyPane,
      },
    ]).effects;

  assert.deepEqual(picked(["chat-a", "chat-b"], ["chat-a"], "chat-a"), [
    { type: "loadConversation", id: "chat-a", open: "open" },
  ], "the selected path's running chat wins");
  assert.deepEqual(picked(["chat-x"], [], "chat-a"), [
    { type: "loadConversation", id: "chat-x", open: "open" },
  ], "exactly one unclaimed run is recovered");
  assert.deepEqual(picked(["chat-x", "chat-y"], [], "chat-a"), [], "several unclaimed runs are not guessed");
  assert.deepEqual(
    picked(["chat-x"], ["chat-x"], null),
    [],
    "a claimed run that is not the selected path's is not recovered",
  );

  const draftPane = run(base, [
    { type: "coldStartProbe", coldStart: true, navigated: false, pane: { conversationId: null, isNewDraft: true } },
  ]);
  assert.deepEqual(draftPane.effects, [], "an unsent draft is never replaced by discovery");
});

test("mount restore restores the draft snapshot exactly once", () => {
  const restore = seed({ hasSnapshot: true, conversationId: "chat-restored", hasDraft: true });
  const first = run(initialHubState(), [
    { type: "mountRestore", restore },
    { type: "mountRestoreStep", restore, navigated: false, pane: emptyPane, draftRestored: false },
  ]);
  assert.deepEqual(first.effects, [
    { type: "loadConversation", id: "chat-restored", open: "close" },
    { type: "restoreDraft" },
  ]);
  // The hub dispatches again on a later refresh: the pane already shows the
  // restored conversation, so nothing is loaded a second time.
  const second = run(first.state, [
    {
      type: "mountRestoreStep",
      restore,
      navigated: false,
      pane: { conversationId: "chat-restored", isNewDraft: false },
      draftRestored: true,
    },
  ]);
  assert.deepEqual(second.effects, [], "the composer draft is not restored twice");
});

test("hiding the Architect keeps the target and a background refresh never reopens it", () => {
  const { state } = run(initialHubState(), [
    { type: "paneObserved", pane: { conversationId: "chat-path", isNewDraft: false } },
    { type: "refreshSync", pathId: "path-1", pathChatId: "chat-path", claimedChatIds: ["chat-path"], pane: { conversationId: "chat-path", isNewDraft: false } },
    { type: "hideArchitect" },
  ]);
  assert.equal(state.architect.open, false);
  assert.deepEqual(state.architect.target, { kind: "conversation", id: "chat-path" }, "the target is retained");
  assert.equal(architectVisible(state, 3), false);

  const after = run(state, [
    { type: "refreshSync", pathId: "path-1", pathChatId: "chat-path", claimedChatIds: ["chat-path"], pane: { conversationId: "chat-path", isNewDraft: false } },
  ]);
  assert.equal(after.state.architect.open, false, "a closed pane stays closed");
  assert.deepEqual(after.effects, [], "the already auto-loaded path is not reloaded");
});

test("an empty hub keeps the Architect visible: that is how a path is made", () => {
  const state = initialHubState();
  assert.equal(architectVisible(state, 0), true);
  assert.equal(architectVisible(state, 2), false);
});

test("browsing a path resets the inspector but never steals an unclaimed running conversation", () => {
  const running = { conversationId: "chat-running", isNewDraft: false };
  const { state } = run(initialHubState(), [
    { type: "inspectorNodeSelected", nodeId: "n-1" },
    { type: "selectPath", pathId: "path-2" },
  ]);
  assert.deepEqual(state.inspector, { kind: "auto" }, "a new path opens on auto/details");

  const sync = run(state, [
    { type: "refreshSync", pathId: "path-2", pathChatId: "chat-2", claimedChatIds: ["chat-2"], pane: running },
  ]);
  assert.deepEqual(sync.effects, [], "an unclaimed run keeps the pane");
  assert.deepEqual(sync.state.architect.target, { kind: "conversation", id: "chat-running" });

  const browse = run(sync.state, [
    { type: "selectedPathLoaded", pathId: "path-2", pathChatId: "chat-2", paneIsNewDraft: false },
  ]);
  assert.deepEqual(browse.effects, [], "an explicit browse does not replace a real conversation");

  const draft = run(sync.state, [
    { type: "selectedPathLoaded", pathId: "path-2", pathChatId: "chat-2", paneIsNewDraft: true },
  ]);
  assert.deepEqual(draft.effects, [{ type: "loadConversation", id: "chat-2", open: "keep" }]);
  assert.equal(draft.state.autoLoadedPathId, "path-2");
});

test("refresh sync loads the selected path's conversation once and reopens a running one", () => {
  const start = run(initialHubState(), [
    { type: "pathsListed", summaries: [{ id: "path-1", architectChatId: "chat-1" }], paneConversationId: null, navigated: false },
    { type: "paneObserved", pane: emptyPane },
  ]).state;
  const first = run(start, [
    { type: "refreshSync", pathId: "path-1", pathChatId: "chat-1", claimedChatIds: ["chat-1"], pane: emptyPane },
  ]);
  assert.deepEqual(first.effects, [
    { type: "loadConversation", id: "chat-1", open: "whenRunning" },
    { type: "renderArchitect" },
  ]);
  assert.equal(first.state.autoLoadedPathId, "path-1");

  const second = run(first.state, [
    { type: "refreshSync", pathId: "path-1", pathChatId: "chat-1", claimedChatIds: ["chat-1"], pane: { conversationId: "chat-1", isNewDraft: false } },
  ]);
  assert.deepEqual(second.effects, [], "the same path is not re-loaded on later refreshes");
});

test("a running conversation that reopens the pane is a load outcome, not a refresh side effect", () => {
  const { state } = run(initialHubState(), [
    { type: "refreshSync", pathId: "path-1", pathChatId: "chat-1", claimedChatIds: ["chat-1"], pane: emptyPane },
    { type: "conversationLoaded", id: "chat-1", open: true },
  ]);
  assert.equal(state.architect.open, true);
  assert.deepEqual(state.architect.target, { kind: "conversation", id: "chat-1" });
});

test("the chat-draft navigation seeds a draft exactly once and never sends", () => {
  const first = run(initialHubState(), [{ type: "chatDraftNavigation", draft: "Teach me shaders" }]);
  assert.deepEqual(first.effects, [{ type: "startDraft", origin: "chat", seed: "Teach me shaders" }]);
  const started = run(first.state, [{ type: "draftStarted", origin: "chat" }]);
  assert.deepEqual(started.state.architect, { open: true, target: { kind: "draft", origin: "chat" } });
  assert.deepEqual(started.effects, [], "starting the draft does not seed it again");
  const busy = run(first.state, [{ type: "draftRefused" }]);
  assert.deepEqual(busy.state, first.state, "a busy refusal leaves the target unchanged");
});

test("New path opens a fresh draft only when the pane accepts it", () => {
  const asked = run(initialHubState(), [{ type: "newPath" }]);
  assert.deepEqual(asked.effects, [{ type: "startDraft", origin: "new" }]);
  const accepted = run(asked.state, [{ type: "draftStarted", origin: "new" }]);
  assert.deepEqual(accepted.state.architect, { open: true, target: { kind: "draft", origin: "new" } });
  const refused = run(asked.state, [{ type: "draftRefused" }]);
  assert.deepEqual(refused.state.architect, { open: false, target: { kind: "empty" } });
});

test("Edit selected path loads the path's chat, hides it when already in view, and closes on refusal", () => {
  const mounted = run(initialHubState(), [
    { type: "paneObserved", pane: { conversationId: "chat-draft", isNewDraft: true } },
    { type: "editSelected", pathChatId: "chat-1" },
  ]);
  assert.deepEqual(mounted.effects, [{ type: "loadConversation", id: "chat-1", open: "keep" }]);
  assert.equal(mounted.state.architect.open, true);

  const showing = run(mounted.state, [loaded("chat-1")]).state;
  assert.equal(isEditingSelectedPath(showing, "chat-1"), true);
  const hidden = run(showing, [{ type: "editSelected", pathChatId: "chat-1" }]);
  assert.equal(hidden.state.architect.open, false, "already editing the selected path: the toggle hides it");
  assert.deepEqual(hidden.effects, []);

  const noConversation = run(initialHubState(), [{ type: "editSelected", pathChatId: null }]);
  assert.deepEqual(noConversation.effects, [{ type: "startDraft", origin: "new" }]);
});

test("the created path is selected only when it owns the conversation in view", () => {
  const matching = run(initialHubState(), [
    { type: "pathCreatedNotification", id: "path-new" },
    { type: "pathsListed", summaries: [{ id: "path-old" }, { id: "path-new", architectChatId: "chat-new" }], paneConversationId: "chat-new", navigated: false },
  ]);
  assert.equal(matching.state.selectedPathId, "path-new");
  assert.equal(matching.state.pendingCreatedPathId, null, "the pending id is consumed either way");

  const foreign = run(initialHubState(), [
    { type: "pathCreatedNotification", id: "path-new" },
    { type: "pathsListed", summaries: [{ id: "path-old" }, { id: "path-new", architectChatId: "chat-new" }], paneConversationId: "chat-other", navigated: false },
  ]);
  assert.equal(foreign.state.selectedPathId, "path-old", "another path's conversation never steers selection");
  assert.equal(foreign.state.pendingCreatedPathId, null);
});

test("listing falls back to the first path and keeps a closed inspector closed", () => {
  const closed = run(initialHubState(), [
    { type: "inspectorNodeSelected", nodeId: "n-1" },
    { type: "inspectorDeselected" },
    { type: "pathsListed", summaries: [{ id: "path-1" }], paneConversationId: null, navigated: true },
  ]);
  assert.equal(closed.state.selectedPathId, "path-1");
  assert.deepEqual(closed.state.inspector, { kind: "closed" }, "a background refresh never reselects");

  const navigated = run(initialHubState(), [
    { type: "nodeNavigation", pathId: "path-gone", nodeId: "n-9" },
    { type: "pathsListed", summaries: [{ id: "path-1" }], paneConversationId: null, navigated: true },
  ]);
  assert.equal(navigated.state.selectedPathId, "path-1");
  assert.deepEqual(navigated.state.inspector, { kind: "auto" }, "a missing navigation target falls back cleanly");
});

test("inspector transitions: node, tabs, workspace, close, reconcile", () => {
  const details = run(initialHubState(), [{ type: "inspectorNodeSelected", nodeId: "n-1" }]).state;
  const nodeOnLedger = run(details, [{ type: "inspectorTabSelected", tab: "workspace", nodeId: "n-1" }]).state;
  const nodeBackOnDetails = run(nodeOnLedger, [{ type: "inspectorTabSelected", tab: "details", nodeId: "n-1" }]).state;
  const ledger = run(nodeBackOnDetails, [{ type: "inspectorWorkspaceOpened" }]).state;
  const ledgerDetails = run(ledger, [{ type: "inspectorTabSelected", tab: "details", nodeId: null }]).state;
  const closed = run(ledgerDetails, [{ type: "inspectorDeselected" }]).state;
  const reconciled = run(details, [{ type: "selectionReconciled", nodeExists: false }]).state;

  assert.deepEqual(details.inspector, { kind: "node", nodeId: "n-1", tab: "details" });
  assert.deepEqual(nodeOnLedger.inspector, { kind: "node", nodeId: "n-1", tab: "workspace" });
  assert.deepEqual(nodeBackOnDetails.inspector, { kind: "node", nodeId: "n-1", tab: "details" });
  assert.deepEqual(ledger.inspector, { kind: "workspace", tab: "workspace" });
  assert.deepEqual(ledgerDetails.inspector, { kind: "workspace", tab: "details" });
  assert.deepEqual(closed.inspector, { kind: "closed" });
  assert.deepEqual(reconciled.inspector, { kind: "auto" }, "a vanished node returns to the first-node default");

  assert.equal(inspectorVisible(closed, "n-1"), false);
  assert.equal(inspectorVisible(ledger, null), true, "the ledger window shows without a node");
  assert.equal(effectiveNodeId(details, "n-first"), "n-1");
  assert.equal(effectiveNodeId(initialHubState(), "n-first"), "n-first");
  assert.equal(effectiveNodeId(closed, "n-first"), null);
  assert.equal(inspectorTab(nodeOnLedger), "workspace");
  assert.equal(inspectorTab(initialHubState()), "details");
});

test("clearing the path keeps the inspector from reopening by itself", () => {
  const fromNode = run(initialHubState(), [
    { type: "inspectorNodeSelected", nodeId: "n-1" },
    { type: "pathCleared" },
  ]).state;
  assert.deepEqual(fromNode.inspector, { kind: "auto" });
  const fromWorkspace = run(initialHubState(), [
    { type: "inspectorWorkspaceOpened" },
    { type: "pathCleared" },
  ]).state;
  assert.deepEqual(fromWorkspace.inspector, { kind: "closed" });
});

test("a repair node replaces the selected node only while the learner is still on it", () => {
  const selected = run(initialHubState(), [{ type: "inspectorNodeSelected", nodeId: "n-1" }]).state;
  assert.deepEqual(
    run(selected, [{ type: "nodeMutated", previousNodeId: "n-1", insertedNodeId: "n-repair" }]).state.inspector,
    { kind: "node", nodeId: "n-repair", tab: "details" },
  );
  assert.deepEqual(
    run(selected, [{ type: "nodeMutated", previousNodeId: "n-other", insertedNodeId: "n-repair" }]).state.inspector,
    selected.inspector,
    "a late response never steals a different node",
  );
});

test("mount settles the restore flag once and asks the hub to project the snapshot", () => {
  const settled = run(initialHubState(), [{ type: "mountSettled" }]);
  assert.equal(settled.state.restorePending, false);
  assert.deepEqual(settled.effects, [{ type: "syncRestore" }]);
  const again = run(settled.state, [{ type: "mountSettled" }]);
  assert.deepEqual(again.effects, [{ type: "syncRestore" }], "settling is idempotent for the projection");
  const interacted = run(initialHubState(), [{ type: "interactionStarted" }]);
  assert.equal(interacted.state.restorePending, false, "an interaction ends mount restoration");
});
