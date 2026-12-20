/** Path Hub state machine.
 *
 * The hub's selection, inspector and Architect-target decisions live here as
 * one pure reducer: `transition(state, event)` returns the next state plus a
 * small list of data-only effects the hub executes (DOM, RPC, rendering and
 * generation tokens stay in path-hub.ts). Keeping the table in one place makes
 * the transitions readable and testable without a browser or a backend.
 *
 * The Architect pane owns its conversation, draft text, attachments and model;
 * `architect.target` is the hub's mirror of what it last asked the pane to
 * show, refreshed from the pane's own facts (`paneObserved`) whenever a
 * decision depends on them. `ArchitectRestoreState` is projected from this
 * state, never the other way around.
 */

export type InspectorTab = "details" | "workspace";

/** What the floating inspector shows: no explicit choice yet, the learner
 * closed it, the workspace ledger without a node, or one node with a tab. */
export type InspectorState =
  | { readonly kind: "auto" }
  | { readonly kind: "closed" }
  | { readonly kind: "workspace"; readonly tab: InspectorTab }
  | { readonly kind: "node"; readonly nodeId: string; readonly tab: InspectorTab };

export type ArchitectDraftOrigin = "new" | "chat";

/** What the Architect pane shows: nothing, an unsent draft (opened by New path
 * or by a chat-draft navigation), or one conversation. */
export type ArchitectTarget =
  | { readonly kind: "empty" }
  | { readonly kind: "draft"; readonly origin: ArchitectDraftOrigin }
  | { readonly kind: "conversation"; readonly id: string };

export interface ArchitectState {
  readonly open: boolean;
  readonly target: ArchitectTarget;
}

export interface HubState {
  readonly selectedPathId: string | null;
  readonly inspector: InspectorState;
  readonly architect: ArchitectState;
  /** Mount restoration has not settled or been superseded by an interaction. */
  readonly restorePending: boolean;
  /** A path-created notification waiting for the next listing to match it. */
  readonly pendingCreatedPathId: string | null;
  /** Path whose Architect conversation was last opened automatically.
   * Background refreshes for the same path never switch away from the
   * conversation in view. */
  readonly autoLoadedPathId: string | null;
}

/** The pane facts a decision may depend on, read from the pane at the call. */
export interface PaneFacts {
  readonly conversationId: string | null;
  readonly isNewDraft: boolean;
}

/** The activation-scoped snapshot a mount restores from. */
export interface HubRestoreSeed {
  readonly hasSnapshot: boolean;
  readonly conversationId: string | null;
  readonly architectOpen: boolean;
  readonly selectedPathId: string | null;
  readonly hasDraft: boolean;
}

export interface PathSummaryLike {
  readonly id: string;
  readonly architectChatId?: string | null;
}

/** Data-only intents the hub executes. */
export type HubEffect =
  | {
      readonly type: "loadConversation";
      readonly id: string;
      /** What to do with pane visibility once the load lands. */
      readonly open: "keep" | "open" | "close" | "whenRunning";
    }
  | { readonly type: "startDraft"; readonly origin: ArchitectDraftOrigin; readonly seed?: string }
  | { readonly type: "restoreDraft" }
  | { readonly type: "listRunningConversations" }
  | { readonly type: "renderArchitect" }
  | { readonly type: "syncRestore" };

export type HubEvent =
  | { readonly type: "mountRestore"; readonly restore: HubRestoreSeed }
  | { readonly type: "interactionStarted" }
  | { readonly type: "paneObserved"; readonly pane: PaneFacts }
  | { readonly type: "draftStarted"; readonly origin: ArchitectDraftOrigin }
  | { readonly type: "draftRefused" }
  | { readonly type: "conversationLoaded"; readonly id: string; readonly open: boolean | null }
  | { readonly type: "newPath" }
  | { readonly type: "editSelected"; readonly pathChatId: string | null }
  | { readonly type: "hideArchitect" }
  | { readonly type: "chatDraftNavigation"; readonly draft: string }
  | { readonly type: "selectPath"; readonly pathId: string }
  | {
      readonly type: "selectedPathLoaded";
      readonly pathId: string;
      readonly pathChatId: string | null;
      readonly paneIsNewDraft: boolean;
    }
  | { readonly type: "nodeNavigation"; readonly pathId: string; readonly nodeId: string }
  | {
      readonly type: "pathsListed";
      readonly summaries: readonly PathSummaryLike[];
      readonly paneConversationId: string | null;
      readonly navigated: boolean;
    }
  | { readonly type: "pathCreatedNotification"; readonly id: string }
  | { readonly type: "pathCleared" }
  | { readonly type: "selectionReconciled"; readonly nodeExists: boolean }
  | {
      readonly type: "refreshSync";
      readonly pathId: string | null;
      readonly pathChatId: string | null;
      readonly claimedChatIds: readonly string[];
      readonly pane: PaneFacts;
    }
  | {
      readonly type: "mountRestoreStep";
      readonly restore: HubRestoreSeed;
      readonly navigated: boolean;
      readonly pane: PaneFacts;
      readonly draftRestored: boolean;
    }
  | {
      readonly type: "coldStartProbe";
      readonly coldStart: boolean;
      readonly navigated: boolean;
      readonly pane: PaneFacts;
    }
  | {
      readonly type: "coldStartCandidates";
      readonly running: readonly { readonly id: string }[];
      readonly claimedChatIds: readonly string[];
      readonly selectedPathChatId: string | null;
      readonly pane: PaneFacts;
    }
  | { readonly type: "mountSettled" }
  | { readonly type: "inspectorNodeSelected"; readonly nodeId: string }
  | { readonly type: "inspectorDeselected" }
  | { readonly type: "inspectorWorkspaceOpened" }
  | {
      readonly type: "inspectorTabSelected";
      readonly tab: InspectorTab;
      readonly nodeId: string | null;
    }
  | { readonly type: "nodeMutated"; readonly previousNodeId: string; readonly insertedNodeId: string }
  | { readonly type: "discussPivot"; readonly pathChatId: string | null };

export interface HubTransition {
  readonly state: HubState;
  readonly effects: readonly HubEffect[];
}

export function initialHubState(): HubState {
  return {
    selectedPathId: null,
    inspector: { kind: "auto" },
    architect: { open: false, target: { kind: "empty" } },
    restorePending: true,
    pendingCreatedPathId: null,
    autoLoadedPathId: null,
  };
}

function done(state: HubState): HubTransition {
  return { state, effects: [] };
}

/** Mirror the pane's own facts into the target: a conversation wins, then an
 * unsent draft (keeping the origin the hub recorded), then an empty pane. */
function observedTarget(target: ArchitectTarget, pane: PaneFacts): ArchitectTarget {
  if (pane.conversationId !== null) return { kind: "conversation", id: pane.conversationId };
  if (pane.isNewDraft) return target.kind === "draft" ? target : { kind: "draft", origin: "new" };
  return { kind: "empty" };
}

export function transition(state: HubState, event: HubEvent): HubTransition {
  switch (event.type) {
    case "mountRestore": {
      const hasSnapshot = event.restore.hasSnapshot;
      return done({
        ...state,
        selectedPathId: hasSnapshot ? event.restore.selectedPathId : null,
        architect: {
          open: hasSnapshot ? event.restore.architectOpen : false,
          target: { kind: "empty" },
        },
        inspector: { kind: "auto" },
        restorePending: true,
      });
    }

    case "interactionStarted":
      return done({ ...state, restorePending: false });

    case "paneObserved":
      return done({
        ...state,
        architect: { ...state.architect, target: observedTarget(state.architect.target, event.pane) },
      });

    case "draftStarted":
      return done({
        ...state,
        architect: { open: true, target: { kind: "draft", origin: event.origin } },
      });

    // A busy pane refuses to start a draft: the target stays as it was.
    case "draftRefused":
      return done(state);

    case "conversationLoaded":
      return done({
        ...state,
        architect: {
          open: event.open === null ? state.architect.open : event.open,
          target: { kind: "conversation", id: event.id },
        },
      });

    case "newPath":
      return { state, effects: [{ type: "startDraft", origin: "new" }] };

    case "chatDraftNavigation":
      return { state, effects: [{ type: "startDraft", origin: "chat", seed: event.draft }] };

    case "hideArchitect":
      // The target is retained: the conversation stays loaded, only hidden.
      return done({ ...state, architect: { ...state.architect, open: false } });

    case "editSelected": {
      const target = state.architect.target;
      const showingSelected =
        state.architect.open &&
        event.pathChatId !== null &&
        target.kind === "conversation" &&
        target.id === event.pathChatId;
      if (showingSelected) return done({ ...state, architect: { open: false, target } });
      const next: HubState = { ...state, architect: { open: true, target } };
      if (event.pathChatId === null) {
        return { state: next, effects: [{ type: "startDraft", origin: "new" }] };
      }
      if (target.kind === "conversation" && target.id === event.pathChatId) return done(next);
      return { state: next, effects: [{ type: "loadConversation", id: event.pathChatId, open: "keep" }] };
    }

    case "selectPath":
      return done({
        ...state,
        selectedPathId: event.pathId,
        inspector: { kind: "auto" },
      });

    case "selectedPathLoaded": {
      if (
        event.pathId !== state.selectedPathId ||
        event.pathChatId === null ||
        !event.paneIsNewDraft
      ) {
        return done(state);
      }
      // An explicit path selection takes precedence over an unsent draft.
      return {
        state: { ...state, autoLoadedPathId: event.pathId },
        effects: [{ type: "loadConversation", id: event.pathChatId, open: "keep" }],
      };
    }

    case "nodeNavigation":
      return done({
        ...state,
        selectedPathId: event.pathId,
        inspector: { kind: "node", nodeId: event.nodeId, tab: "details" },
      });

    case "pathsListed": {
      let next = state;
      if (next.pendingCreatedPathId !== null) {
        const created = event.summaries.find((entry) => entry.id === next.pendingCreatedPathId);
        next = { ...next, pendingCreatedPathId: null };
        // Ownership only counts when the created path carries the conversation
        // the pane currently shows: paths sharing a chat are never guessed.
        if (created?.architectChatId && created.architectChatId === event.paneConversationId) {
          next = { ...next, selectedPathId: created.id, inspector: { kind: "auto" } };
        }
      }
      if (!next.selectedPathId || !event.summaries.some((entry) => entry.id === next.selectedPathId)) {
        next = { ...next, selectedPathId: event.summaries[0]?.id ?? null };
        if (event.navigated && next.inspector.kind === "node") next = { ...next, inspector: { kind: "auto" } };
      }
      return done(next);
    }

    case "pathCreatedNotification":
      return done({ ...state, pendingCreatedPathId: event.id });

    case "pathCleared":
      if (state.inspector.kind === "workspace") return done({ ...state, inspector: { kind: "closed" } });
      if (state.inspector.kind === "node") return done({ ...state, inspector: { kind: "auto" } });
      return done(state);

    case "selectionReconciled":
      if (state.inspector.kind === "node" && !event.nodeExists) {
        return done({ ...state, inspector: { kind: "auto" } });
      }
      return done(state);

    case "refreshSync": {
      const next: HubState = {
        ...state,
        architect: { ...state.architect, target: observedTarget(state.architect.target, event.pane) },
      };
      const paneClaimed =
        event.pane.conversationId === null || event.claimedChatIds.includes(event.pane.conversationId);
      // Background refreshes sync the pane to the selected path's
      // conversation, but never steal one no path claims: a new-path run in
      // progress keeps the screen until it saves or the learner switches.
      if (
        event.pathChatId === null ||
        event.pathId === null ||
        !paneClaimed ||
        event.pane.isNewDraft ||
        event.pathId === state.autoLoadedPathId
      ) {
        return done(next);
      }
      const synced: HubState = { ...next, autoLoadedPathId: event.pathId };
      if (event.pane.conversationId !== event.pathChatId) {
        return {
          state: synced,
          effects: [
            { type: "loadConversation", id: event.pathChatId, open: "whenRunning" },
            { type: "renderArchitect" },
          ],
        };
      }
      return { state: synced, effects: [{ type: "renderArchitect" }] };
    }

    case "mountRestoreStep": {
      if (!state.restorePending) return done(state);
      const effects: HubEffect[] = [];
      if (
        !event.navigated &&
        event.restore.conversationId !== null &&
        event.pane.conversationId === null &&
        !event.pane.isNewDraft
      ) {
        // An activation snapshot wins over backend discovery: it restores even
        // an idle conversation and preserves whether the pane was left open.
        effects.push({
          type: "loadConversation",
          id: event.restore.conversationId,
          open: event.restore.architectOpen ? "open" : "close",
        });
      }
      if (event.restore.hasDraft && !event.draftRestored) effects.push({ type: "restoreDraft" });
      return { state, effects };
    }

    case "coldStartProbe": {
      if (!event.coldStart || event.navigated) return done(state);
      if (event.pane.conversationId !== null || event.pane.isNewDraft) return done(state);
      return { state, effects: [{ type: "listRunningConversations" }] };
    }

    case "coldStartCandidates": {
      if (event.pane.conversationId !== null || event.pane.isNewDraft) return done(state);
      const selected =
        event.selectedPathChatId === null
          ? undefined
          : event.running.find((candidate) => candidate.id === event.selectedPathChatId);
      if (selected) return { state, effects: [{ type: "loadConversation", id: selected.id, open: "open" }] };
      const unclaimed = event.running.filter((candidate) => !event.claimedChatIds.includes(candidate.id));
      // Never guess among several independent unclaimed runs.
      if (unclaimed.length === 1) {
        return { state, effects: [{ type: "loadConversation", id: unclaimed[0]!.id, open: "open" }] };
      }
      return done(state);
    }

    case "mountSettled":
      return { state: { ...state, restorePending: false }, effects: [{ type: "syncRestore" }] };

    case "inspectorNodeSelected":
      return done({ ...state, inspector: { kind: "node", nodeId: event.nodeId, tab: "details" } });

    case "inspectorDeselected":
      return done({ ...state, inspector: { kind: "closed" } });

    case "inspectorWorkspaceOpened":
      return done({ ...state, inspector: { kind: "workspace", tab: "workspace" } });

    case "inspectorTabSelected":
      return done({
        ...state,
        inspector:
          event.nodeId !== null
            ? { kind: "node", nodeId: event.nodeId, tab: event.tab }
            : { kind: "workspace", tab: event.tab },
      });

    case "nodeMutated":
      if (state.inspector.kind !== "node" || state.inspector.nodeId !== event.previousNodeId) {
        return done(state);
      }
      return done({
        ...state,
        inspector: { ...state.inspector, nodeId: event.insertedNodeId },
      });

    case "discussPivot": {
      const target = state.architect.target;
      const next: HubState = { ...state, architect: { open: true, target } };
      if (
        event.pathChatId !== null &&
        !(target.kind === "conversation" && target.id === event.pathChatId)
      ) {
        return { state: next, effects: [{ type: "loadConversation", id: event.pathChatId, open: "keep" }] };
      }
      return done(next);
    }
  }
}

/** The Architect pane shows unless the learner closed it and paths exist to
 * browse: with no path at all, the pane is how one is made. */
export function architectVisible(state: HubState, summaryCount: number): boolean {
  return state.architect.open || summaryCount === 0;
}

/** The toggle reads "on" only while the pane shows the selected path's own
 * conversation, never while it is open on a fresh new-path draft. */
export function isEditingSelectedPath(state: HubState, pathChatId: string | null): boolean {
  return (
    state.architect.open &&
    pathChatId !== null &&
    state.architect.target.kind === "conversation" &&
    state.architect.target.id === pathChatId
  );
}

/** The node the inspector is about: an explicit pick, or the first node while
 * the learner has made no choice yet. */
export function effectiveNodeId(state: HubState, firstNodeId: string | null): string | null {
  switch (state.inspector.kind) {
    case "node":
      return state.inspector.nodeId;
    case "auto":
      return firstNodeId;
    default:
      return null;
  }
}

export function inspectorVisible(state: HubState, firstNodeId: string | null): boolean {
  if (state.inspector.kind === "workspace" || state.inspector.kind === "node") return true;
  return state.inspector.kind === "auto" && firstNodeId !== null;
}

export function inspectorTab(state: HubState): InspectorTab {
  return state.inspector.kind === "node" || state.inspector.kind === "workspace"
    ? state.inspector.tab
    : "details";
}
