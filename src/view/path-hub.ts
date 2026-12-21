/** Path Hub view.
 *
 * One plugin view with four cooperating surfaces:
 * - a header bar with path switcher, New path, Architect editing and progress;
 * - the path pane: the module-lane roadmap (one lane per module, node cards,
 *   no arrows, dates or order pressure);
 * - the Architect chat pane (`mountStandardComposer` + `mountMarkdown`);
 * - the Node Inspector (pre-reading, artifact justification, progression and
 *   child-chat actions).
 *
 * Lifecycle: every widget, listener, timer-free async load and DOM node belongs
 * to the per-mount signal. Stale loads are fenced by a request token, and
 * `onNotification` / `onResync` re-read authoritative state instead of trusting
 * a notification payload as data.
 */
import type {
  PluginAgentSnapshot,
  PluginFrontendContext,
} from "learnharness-plugin-api";
import type { ArtifactType, ChildSessionKind, LearningPath, PathNode, PivotSuggestion, ProgressionState, WorkspaceItem, WorkspaceManifest } from "../domain.ts";
import type { DisposableHandle, PathSummary, SessionStatus } from "../session-types.ts";
import { triggerBrowserDownload } from "../export.ts";
import type { ExportedLearningPath, ExportFormat } from "../export.ts";
import { createSessionLauncher } from "../session-launcher.ts";
import type { NativeSessionHost } from "../native-session-host.ts";
import { consumePathHubTarget, subscribePathHubTarget } from "../session-navigation.ts";
import {
  ARTIFACT_TYPES,
  PROGRESSION_STATES,
  artifactCatalogEntry,
  formatSourceAnchor,
  recommendedArtifactsFor,
} from "../domain.ts";
import { EVENT_ARCHITECT_CHANGED, EVENT_PATHS_CHANGED, EVENT_SETTINGS_CHANGED, EVENT_WORKSPACE_CHANGED } from "../topics.ts";
import type { ArchitectChangedNotification, PathChangedNotification } from "../topics.ts";
import { createArchitectPane } from "./architect-pane.ts";
import type { ArchitectDraft } from "./architect-pane.ts";
import {
  architectVisible,
  effectiveNodeId,
  initialHubState,
  inspectorTab as inspectorTabOf,
  inspectorVisible,
  isEditingSelectedPath,
  transition,
} from "./hub-state.ts";
import type { HubEffect, HubEvent, HubState } from "./hub-state.ts";
import { createPathsOverview } from "./paths-overview.ts";
import { createNodeInspector } from "./node-inspector.ts";
import type { NodeInspectorChange } from "./node-inspector.ts";
import type { ErrorLedgerChange } from "./error-ledger.ts";
import { pivotDiscussionPrompt } from "./pivot-banner.ts";
import type { PivotDecision } from "./pivot-banner.ts";
import { openLinkExistingSessionDialog } from "./session-dialogs.ts";
import { createWorkspacePane } from "./workspace-pane.ts";
import type { AddNoteInput, AddSourceInput, AddSourceResult } from "./workspace-pane.ts";
import type { WorkspaceItemLink } from "../domain.ts";
import {
  NODE_TYPE_COLORS,
  NODE_TYPE_LABELS,
  PROGRESSION_COLORS,
  PROGRESSION_LABELS,
  artifactLabel,
} from "./labels.ts";

function readNotificationData(value: unknown): Partial<PathChangedNotification & ArchitectChangedNotification> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  return {
    ...(typeof record.id === "string" ? { id: record.id } : {}),
    ...(typeof record.created === "boolean" ? { created: record.created } : {}),
    ...(typeof record.messageCount === "number" ? { messageCount: record.messageCount } : {}),
  };
}

export type { PathSummary } from "../session-types.ts";

interface PathsListResult {
  readonly paths: readonly PathSummary[];
}

interface PathResult {
  readonly path: LearningPath | null;
}

function element<K extends keyof HTMLElementTagNameMap>(
  document: Document,
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** Trusted SVG markup for the window bar's icon-only host buttons (24×24
 * lucide-style line art, matching the ledger's kind icons). The label stays
 * the accessible name and the title the hover tooltip, so the bar reads at a
 * glance without hiding anything from hover or a screen reader. */
const windowIcon = (paths: string): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;

/** Expand: arrows pointing to the four corners. */
const EXPAND_ICON = windowIcon(
  '<path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M21 8V5a2 2 0 0 0-2-2h-3"/><path d="M3 16v3a2 2 0 0 0 2 2h3"/><path d="M16 21h3a2 2 0 0 0 2-2v-3"/>',
);
/** Restore: arrows pointing inward to the edges' midpoints. */
const RESTORE_ICON = windowIcon(
  '<path d="M8 3v3a2 2 0 0 1-2 2H3"/><path d="M21 8h-3a2 2 0 0 1-2-2V3"/><path d="M3 16h3a2 2 0 0 1 2 2v3"/><path d="M16 21v-3a2 2 0 0 1 2-2h3"/>',
);
/** Close: an X. */
const CLOSE_ICON = windowIcon('<path d="M18 6 6 18"/><path d="m6 6 12 12"/>');

function nodeById(path: LearningPath, nodeId: string | null): PathNode | null {
  if (!nodeId) return null;
  for (const module of path.modules) {
    const node = module.nodes.find((candidate) => candidate.id === nodeId);
    if (node) return node;
  }
  return null;
}

function countNodes(path: LearningPath): { total: number; consolidated: number; inProgress: number } {
  let total = 0;
  let consolidated = 0;
  let inProgress = 0;
  for (const module of path.modules) {
    for (const node of module.nodes) {
      total += 1;
      if (node.progression === "consolidated") consolidated += 1;
      if (node.progression === "in_progress") inProgress += 1;
    }
  }
  return { total, consolidated, inProgress };
}

/** Mount the Path Hub into a plugin view container and return its cleanup. */
export interface ArchitectRestoreState {
  /** True after a prior Path Hub mount captured its final state. */
  hasSnapshot: boolean;
  conversationId: string | null;
  architectOpen: boolean;
  selectedPathId: string | null;
  draft?: ArchitectDraft;
}

export interface PathHubOptions {
  /** Test seam: inject the native session host so no network/storage is touched. */
  readonly sessionHost?: NativeSessionHost;
  /** Test seam: observe or replace the browser download for an export. */
  readonly onExport?: (exported: ExportedLearningPath) => void;
  /** Activation-scoped state used to restore the pane across view remounts. */
  readonly architectRestore?: ArchitectRestoreState;
}

export function mountPathHub(
  ctx: PluginFrontendContext,
  container: HTMLElement,
  signal: AbortSignal,
  options: PathHubOptions = {},
): () => void {
  const document = container.ownerDocument;
  const restoreState = options.architectRestore ?? {
    hasSnapshot: false,
    conversationId: null,
    architectOpen: false,
    selectedPathId: null,
  };
  const coldStart = !restoreState.hasSnapshot;
  const root = element(document, "div", "lp-hub");
  container.append(root);

  const header = element(document, "header", "lp-header");
  const titleBlock = element(document, "div", "lp-title-block");
  const title = element(document, "h1", "lp-title", "Path Hub");
  const goal = element(document, "p", "lp-goal");
  titleBlock.append(title, goal);
  header.append(titleBlock);

  const headerActions = element(document, "div", "lp-header-actions");

  const createHost = element(document, "span", "lp-button-host");
  const refineHost = element(document, "span", "lp-button-host");
  const workspaceHost = element(document, "span", "lp-button-host");
  const managePathHost = element(document, "span", "lp-button-host");
  const exportHost = element(document, "span", "lp-button-host");
  headerActions.append(createHost, refineHost, workspaceHost, managePathHost, exportHost);
  const summary = element(document, "p", "lp-progress-summary");
  summary.setAttribute("aria-live", "polite");
  headerActions.append(summary);
  header.append(headerActions);
  root.append(header);

  const hubError = element(document, "p", "lp-hub-error");
  hubError.setAttribute("role", "alert");
  hubError.hidden = true;
  root.append(hubError);

  const body = element(document, "div", "lp-hub-body");
  const overviewContainer = element(document, "section", "lp-overview-pane");
  overviewContainer.setAttribute("aria-label", "Paths overview");
  root.append(overviewContainer);
  // The host tree widget is gone: this pane holds the module-lane roadmap, the
  // one lens over the recorded structure.
  const pathPane = element(document, "section", "lp-path-pane");
  pathPane.setAttribute("aria-label", "Path roadmap");
  const paneTitle = element(document, "h2", "lp-pane-title", "Path roadmap");
  pathPane.append(paneTitle);
  const roadmapHost = element(document, "div", "lp-roadmap-host");
  roadmapHost.hidden = true;
  const pathEmpty = element(
    document,
    "p",
    "lp-empty-state",
    "No learning paths yet. Use New path to talk to the Architect.",
  );
  pathPane.append(roadmapHost, pathEmpty);
  const architectContainer = element(document, "div", "lp-architect-pane");
  body.append(pathPane, architectContainer);
  root.append(body);

  // The detailed view floats over the hub's right half, pinned to the top
  // of the learner's viewport: the roadmap and the Architect conversation keep
  // their width, and the inspector opens on node selection and closes on demand.
  // The frame itself never scrolls: an inner scroller owns the overflow (so the
  // title bar stays visible while scrolling through the content
  // on the way up). Dragging the bar moves the whole window (vertically and
  // horizontally) away from its pinned spot; a drag grip on the left edge
  // resizes it; an Expand toggle stretches it across the whole hub.
  // One floating window, two tabs: the node details and the workspace ledger
  // get exactly the same treatment — the window pins under the header, the
  // drag grip resizes it, Expand stretches either tab across the hub, Close
  // dismisses it. The ledger is a tab of the window the learner already
  // works in, never a separate pane stacked underneath the details.
  const inspectorContainer = element(document, "aside", "lp-inspector-pane");
  inspectorContainer.setAttribute("aria-label", "Node details and workspace");
  inspectorContainer.tabIndex = -1;
  inspectorContainer.hidden = true;
  const inspectorGrip = element(document, "div", "lp-inspector-grip");
  inspectorGrip.tabIndex = 0;
  inspectorGrip.setAttribute("aria-label", "Resize inspector; press Enter or Space to reset");
  inspectorGrip.title = "Drag to resize · double-click to reset";
  const inspectorScroll = element(document, "div", "lp-inspector-scroll");
  const inspectorBar = element(document, "div", "lp-inspector-bar");
  const inspectorTabs = element(document, "div", "lp-inspector-tabs");
  const tabButton = (pressed: boolean, onClick: () => void): HTMLButtonElement => {
    const tab = document.createElement("button");
    tab.type = "button";
    tab.className = "lp-tab";
    tab.setAttribute("aria-pressed", pressed ? "true" : "false");
    tab.addEventListener("click", () => {
      if (!signal.aborted && !disposed) onClick();
    });
    return tab;
  };
  const detailsTab = tabButton(true, () => selectInspectorTab("details"));
  detailsTab.textContent = "Node details";
  const workspaceTab = tabButton(false, () => selectInspectorTab("workspace"));
  // renderInspector carries the honest item count in the tab's own label.
  workspaceTab.textContent = "Workspace files";
  inspectorTabs.append(detailsTab, workspaceTab);
  const inspectorBarActions = element(document, "span", "lp-inspector-bar-actions");
  const inspectorExpandHost = element(document, "span", "lp-button-host");
  const inspectorCloseHost = element(document, "span", "lp-button-host");
  inspectorBarActions.append(inspectorExpandHost, inspectorCloseHost);
  inspectorBar.append(inspectorTabs, inspectorBarActions);
  inspectorScroll.append(inspectorBar);
  // Tab contents share the window's scroller; exactly one is visible.
  const inspectorDetails = element(document, "div", "lp-inspector-content");
  const workspaceBody = element(document, "div", "lp-workspace-body");
  workspaceBody.hidden = true;
  inspectorScroll.append(inspectorDetails, workspaceBody);
  inspectorContainer.append(inspectorGrip, inspectorScroll);
  root.append(inspectorContainer);

  let summaries: PathSummary[] = [];
  let path: LearningPath | null = null;
  /** The selected path's workspace manifest, or null before the first item. */
  let workspace: WorkspaceManifest | null = null;
  /** A failed read is distinct from a successfully empty workspace. */
  let workspaceError: string | null = null;
  /** Selection, inspector and Architect target: one reducer owns them all. */
  let state: HubState = initialHubState();
  /** Window shape the learner controls: Expand stretches the window across
   * the whole hub, and a dragged width (null = the measured default half)
   * survives re-renders and background refreshes. */
  let inspectorExpanded = false;
  let inspectorWidth: number | null = null;
  /** The learner dragged the window off its pinned spot (px offsets from the
   * measured default); null until the first bar drag, and a double-click on
   * the bar resets it. The offset survives refreshes and re-pinning. */
  let inspectorOffset: { x: number; y: number } | null = null;
  /** Last inspector node: switching nodes rewinds the window's content to the top. */
  let lastInspectorNodeId: string | null = null;
  let appliedMountState = false;
  let composerDraftRestored = false;
  let loadToken = 0;
  let disposed = false;
  let startingSession = false;
  const mutationSequences = new Map<string, number>();
  /** Badge handles owned by the current roadmap render; cleared per render. */
  let cardHandles: DisposableHandle[] = [];
  const chatStatuses = new Map<string, SessionStatus>();
  const handles: DisposableHandle[] = [];

  const pane = createArchitectPane(ctx, architectContainer, signal, {
    // A workspace upload files into the selected path's workspace, linked to
    // the node in view; without a selection the pane declines with a message.
    uploadTarget: () => (path === null ? null : { path, nodeId: currentNodeId() }),
    // Only the selected path is loaded here; an unknown proposal path shows node ids.
    pathFor: (pathId) => (path !== null && path.id === pathId ? path : null),
  });
  const launcher = createSessionLauncher(ctx, { host: options.sessionHost });
  const inspector = createNodeInspector(ctx, inspectorDetails, signal, {
    openSession(chatId) {
      if (!signal.aborted && !disposed) ctx.app.openSession(chatId);
    },
    startSession(kind) {
      return startChildSession(kind);
    },
    linkExistingSession() {
      openLinkExisting();
    },
    unlinkSession(chatId) {
      return unlinkSession(chatId);
    },
    chatStatus: chatStatuses,
    selectNode(nodeId) {
      selectNode(nodeId);
    },
    updateNode(change) {
      return updateNode(change);
    },
    updateError(errorId, change) {
      return updateError(errorId, change);
    },
    decidePivot(pivotId, decision) {
      return decidePivot(pivotId, decision);
    },
    discussPivot(pivot, node) {
      return discussPivot(pivot, node);
    },
  });

  let companionAttachmentImportEnabled = false;
  const workspacePane = createWorkspacePane(ctx, workspaceBody, signal, {
    companionAttachmentImportEnabled: false,
    retryWorkspace() {
      if (signal.aborted || disposed || !path) return;
      const token = loadToken;
      void refreshWorkspace(token, path.id).then(() => {
        if (live(token)) renderInspector();
      });
    },
    saveNote(input) {
      return saveWorkspaceNote(input);
    },
    saveSource(input) {
      return saveWorkspaceSource(input);
    },
    setItemLinks(itemId, links) {
      return setWorkspaceItemLinks(itemId, links);
    },
    deleteItem(itemId) {
      return deleteWorkspaceItem(itemId);
    },
    readItem(itemId) {
      return readWorkspaceItem(itemId);
    },
    openDirectory() {
      if (!signal.aborted && !disposed && path) void openWorkspaceDirectory(path.id);
    },
    openItem(itemId) {
      if (!signal.aborted && !disposed && path) void openWorkspaceItem(path.id, itemId);
    },
  });

  const overview = createPathsOverview(ctx, overviewContainer, signal, {
    selectPath(pathId) {
      if (pathId !== state.selectedPathId) void selectPath(pathId);
    },
    tagsChanged() {
      void refreshAll();
    },
    pathsChanged() {
      // A deleted path may be the selected one: the ordinary refetch falls
      // back to the first remaining path (or none), exactly like every
      // other paths-changed event.
      void refreshAll();
    },
  });

  const live = (token: number): boolean => !disposed && !signal.aborted && token === loadToken;

  const paneFacts = () => ({
    conversationId: pane.conversationId(),
    isNewDraft: pane.isNewDraft(),
  });

  /** Apply one reducer event and project the restore snapshot. The returned
   * effects are data-only intents the call site executes against the pane. */
  function reduce(event: HubEvent): readonly HubEffect[] {
    const result = transition(state, event);
    state = result.state;
    syncRestoreState();
    return result.effects;
  }

  /** The pane owns its conversation: mirror it before deciding from it. */
  function observePane(): void {
    reduce({ type: "paneObserved", pane: paneFacts() });
  }

  function mountSeed(): {
    hasSnapshot: boolean;
    conversationId: string | null;
    architectOpen: boolean;
    selectedPathId: string | null;
    hasDraft: boolean;
  } {
    return {
      hasSnapshot: restoreState.hasSnapshot,
      conversationId: restoreState.conversationId,
      architectOpen: restoreState.architectOpen,
      selectedPathId: restoreState.selectedPathId,
      hasDraft: restoreState.draft !== undefined,
    };
  }

  /** First node of the current path: the inspector's automatic choice. */
  function firstNodeId(): string | null {
    return path?.modules[0]?.nodes[0]?.id ?? null;
  }

  /** The node in view, explicitly selected or still on the automatic pick. */
  function currentNodeId(): string | null {
    return effectiveNodeId(state, firstNodeId());
  }

  function selectedNode(): PathNode | null {
    return path ? nodeById(path, currentNodeId()) : null;
  }

  function claimedChatIds(): string[] {
    return summaries.flatMap((entry) => (entry.architectChatId ? [entry.architectChatId] : []));
  }

  function syncRestoreState(): void {
    if (!options.architectRestore || state.restorePending || !appliedMountState) return;
    restoreState.conversationId = pane.conversationId();
    restoreState.architectOpen = state.architect.open;
    restoreState.selectedPathId = state.selectedPathId;
    restoreState.draft = pane.snapshotDraft();
    restoreState.hasSnapshot = true;
  }

  function beginInteraction(): void {
    reduce({ type: "interactionStarted" });
  }

  function showError(message: string | null): void {
    if (disposed || signal.aborted) return;
    hubError.textContent = message ?? "";
    hubError.hidden = message === null;
  }

  /** Paint selection on the existing cards instead of rebuilding the view, so
   * a keyboard-triggered selection keeps focus on its card. */
  function applySelection(): void {
    const nodeId = currentNodeId();
    for (const card of root.querySelectorAll<HTMLElement>(".lp-node-card")) {
      const isSelected = nodeId !== null && card.dataset.nodeId === nodeId;
      card.classList.toggle("lp-node-card-selected", isSelected);
      card.classList.toggle("lp-roadmap-card-selected", isSelected);
      card.setAttribute("aria-pressed", isSelected ? "true" : "false");
    }
  }

  function selectNode(nodeId: string | null): void {
    if (disposed || signal.aborted) return;
    if (nodeId === null) {
      // Closing the detailed view is an explicit learner choice: background
      // refreshes must not silently reselect a node and reopen the window.
      reduce({ type: "inspectorDeselected" });
    } else {
      reduce({ type: "inspectorNodeSelected", nodeId });
    }
    applySelection();
    renderInspector();
  }

  /** Dispose every card badge and the roadmap host. Called on each render and
   * on mount teardown, so no badge handle or DOM outlives the data it showed. */
  function disposeCards(): void {
    for (const handle of cardHandles.reverse()) handle.dispose();
    cardHandles = [];
    roadmapHost.replaceChildren();
  }

  /** One card pattern for the lanes: real button, badges, anchor, selection. */
  function nodeCard(node: PathNode): HTMLElement {
    const card = document.createElement("button");
    card.setAttribute("type", "button");
    card.dataset.nodeId = node.id;
    const selected = node.id === currentNodeId();
    const classes = ["lp-node-card", "lp-roadmap-card"];
    if (selected) {
      classes.push("lp-node-card-selected", "lp-roadmap-card-selected");
    }
    card.className = classes.join(" ");
    card.setAttribute("aria-pressed", selected ? "true" : "false");
    card.append(element(document, "span", "lp-node-card-title", node.title));
    const badges = element(document, "span", "lp-badge-row lp-node-card-badges");
    card.append(badges);
    cardHandles.push(
      ctx.ui.mountBadge(
        badges,
        { text: NODE_TYPE_LABELS[node.type], color: NODE_TYPE_COLORS[node.type] },
        { signal },
      ),
    );
    cardHandles.push(
      ctx.ui.mountBadge(
        badges,
        { text: PROGRESSION_LABELS[node.progression], color: PROGRESSION_COLORS[node.progression] },
        { signal },
      ),
    );
    const unresolved = node.errors.filter((entry) => !entry.resolved).length;
    if (unresolved > 0) {
      cardHandles.push(
        ctx.ui.mountBadge(
          badges,
          { text: `${unresolved} unresolved`, color: "var(--chart-6, #ef4444)" },
          { signal },
        ),
      );
    }
    card.append(
      element(document, "span", "lp-node-card-anchor", formatSourceAnchor(node.sourceAnchor)),
    );
    if (node.childSessions.length > 0) {
      const teaching = node.childSessions.filter((chat) => chat.kind === "teaching").length;
      const practice = node.childSessions.length - teaching;
      const parts: string[] = [];
      if (teaching > 0) parts.push(`${teaching} teaching`);
      if (practice > 0) parts.push(`${practice} practice`);
      card.append(element(document, "span", "lp-muted", parts.join(" · ")));
    }
    card.addEventListener("click", () => {
      if (signal.aborted || disposed) return;
      selectNode(node.id);
    });
    return card;
  }

  /** Module lanes with node cards: the one flat lens over the recorded
   * structure. No arrows, no dates, no order pressure. */
  function buildRoadmap(): void {
    if (!path) return;
    const board = element(document, "div", "lp-roadmap");
    for (const module of path.modules) {
      const lane = element(document, "section", "lp-lane");
      lane.setAttribute("aria-label", module.title);
      // Compact header: the module goal belongs in the detailed view, not here.
      const laneHeader = element(document, "div", "lp-lane-header");
      laneHeader.append(element(document, "h3", "lp-lane-title", module.title));
      const consolidated = module.nodes.filter((node) => node.progression === "consolidated").length;
      laneHeader.append(
        element(document, "span", "lp-muted", `${consolidated}/${module.nodes.length} consolidated`),
      );
      lane.append(laneHeader);
      const cards = element(document, "div", "lp-lane-cards");
      for (const node of module.nodes) {
        cards.append(nodeCard(node));
      }
      lane.append(cards);
      board.append(lane);
    }
    roadmapHost.append(board);
  }

  function renderPathView(): void {
    if (disposed || signal.aborted) return;
    paneTitle.textContent = "Path roadmap";
    pathPane.setAttribute("aria-label", "Path roadmap");
    pathEmpty.hidden = path !== null;
    roadmapHost.hidden = path === null;
    disposeCards();
    if (path === null) return;
    buildRoadmap();
  }

  /** Breathing room between the window's top pin and whatever it pins under
   * (our own header, the host's stuck view header, the viewport edge). */
  const INSPECTOR_MARGIN = 12;
  /** One breakpoint for the hub's layout, mirrored by the `max-width: 1100px`
   * media query in styles.css: below it the body stacks and the detailed view
   * docks in normal flow instead of floating over the content. */
  const HUB_STACK_BREAKPOINT = 1100;
  /** The floating window never collapses below these on a small viewport. */
  const INSPECTOR_MIN_WIDTH = 280;
  const INSPECTOR_MIN_HEIGHT = 160;

  /** The host's own view chrome — the header carrying the plugin's name that
   * stays visible while the view scrolls — is not ours to know by selector,
   * and it need not be sticky at all: hosts may keep a static header standing
   * above a scrolling region (LearnHarness's plugin view is one), so the
   * scrolling itself never moves it. Walk up from our root and take the top
   * edge of the nearest scrollable ancestor — the header's standing edge in
   * such hosts, and the viewport top (0) wherever the page itself scrolls.
   * Hosts without layout (the test DOMs) read as 0. */
  function scrollViewportTop(): number {
    const view = document.defaultView;
    if (!view || typeof view.getComputedStyle !== "function") return 0;
    let node: Element | null = root;
    while (node) {
      let overflowY: string;
      try {
        overflowY = view.getComputedStyle(node).overflowY;
      } catch {
        return 0;
      }
      if ((overflowY === "auto" || overflowY === "scroll") && node.scrollHeight > node.clientHeight) {
        return node.getBoundingClientRect().top;
      }
      node = node.parentElement;
    }
    return 0;
  }

  /** The host's *stuck* chrome, for hosts that pin their header over the
   * scrolling content instead of beside it: walk up from our root and take
   * the bottom edge of any fixed or stuck element that spans our width along
   * the viewport's very top row; nothing found reads as 0. */
  function hostStuckChromeBottom(): number {
    const view = document.defaultView;
    if (!view || typeof view.getComputedStyle !== "function") return 0;
    const rootRect = root.getBoundingClientRect();
    let bottom = 0;
    const consider = (candidate: Element): void => {
      let position: string;
      try {
        position = view.getComputedStyle(candidate).position;
      } catch {
        return;
      }
      if (position !== "fixed" && position !== "sticky") return;
      const bounds = candidate.getBoundingClientRect();
      // Only chrome that is actually stuck counts: it hugs the viewport's top
      // row and spans our width. An unstuck sticky element (still in flow,
      // mid-page) is skipped, as is chrome beside us — though a root we could
      // not measure (zero-rect hosts) never excludes a candidate.
      if (bounds.top > 1 || bounds.bottom <= 0 || bounds.width === 0) return;
      if (rootRect.width !== 0 && (bounds.right <= rootRect.left || bounds.left >= rootRect.right)) return;
      if (bounds.bottom > bottom) bottom = bounds.bottom;
    };
    let node: Element | null = root;
    while (node) {
      consider(node);
      for (const sibling of node.parentElement?.children ?? []) {
        if (sibling === node) break;
        consider(sibling);
      }
      node = node.parentElement;
    }
    return bottom;
  }

  /** The viewport-top pin the window never tucks under on a scroll: below
   * our own header while it is on screen, below the host's standing view
   * chrome wherever the scroll has moved ours away, and never above the
   * breathing margin. */
  function pinnedTopUnderHeaders(): number {
    const banner = hubError.hidden ? 0 : hubError.getBoundingClientRect().height;
    return Math.max(
      INSPECTOR_MARGIN,
      header.getBoundingClientRect().bottom + banner + INSPECTOR_MARGIN,
      hostStuckChromeBottom() + INSPECTOR_MARGIN,
      scrollViewportTop() + INSPECTOR_MARGIN,
    );
  }

  /** The content width the CSS media queries resolve against (scrollbar
   * excluded, unlike innerWidth); a layout-less host or one that has not
   * attached the view yet falls back to the hub's own edge. */
  function measuredViewportWidth(view: Window, hubRect: DOMRect): number {
    const documentElement = (view as { document?: { documentElement?: HTMLElement } }).document?.documentElement;
    const width = documentElement?.clientWidth;
    if (typeof width === "number" && width > 0) return width;
    const inner = view.innerWidth;
    if (typeof inner === "number" && inner > 0) return inner;
    return hubRect.right;
  }

  function measuredViewportHeight(view: Window | null): number {
    const height = view?.innerHeight;
    return typeof height === "number" && height > 0 ? height : 0;
  }

  /** The pin the window starts from, clamped so a short viewport still leaves
   * a usable window on screen instead of pushing its bar above the fold. */
  function inspectorBaseTop(): number {
    const pinned = pinnedTopUnderHeaders();
    const height = measuredViewportHeight(document.defaultView);
    if (height === 0) return pinned;
    const maxTop = Math.max(INSPECTOR_MARGIN, height - INSPECTOR_MIN_HEIGHT - INSPECTOR_MARGIN);
    return Math.min(pinned, maxTop);
  }

  function inspectorHorizontalBounds(hubRect: DOMRect, width: number): { min: number; max: number } {
    const view = document.defaultView;
    const availableWidth = Math.max(Math.min(hubRect.width, view ? measuredViewportWidth(view, hubRect) : hubRect.width), 0);
    const left = Math.max(0, hubRect.left);
    const max = Math.max(left, Math.min(view ? measuredViewportWidth(view, hubRect) : hubRect.right, hubRect.right) - width);
    if (!architectContainer.hidden && availableWidth > width + 12) {
      return { min: left, max: Math.max(left, Math.min(left + availableWidth / 2 - width, max)) };
    }
    return { min: left, max };
  }

  /** Default horizontal anchor: over the roadmap, never over the Architect
   * conversation while it is open; the right half only when it is hidden. */
  function inspectorDefaultLeft(hubRect: DOMRect, width: number): number {
    return architectContainer.hidden ? hubRect.right - width : hubRect.left;
  }

  /** Pin the floating window to the top of the learner's viewport, not the top
   * of the page: while the header is on screen the window hangs under it, and
   * once the view scrolls it stays below the host's standing view chrome (its
   * header rides above the plugin's scrolling region) instead of jumping to the
   * viewport top. Left and width come from the hub's measured rect so the
   * window keeps floating over the hub wherever the view is scrolled, on the
   * roadmap half while the Architect is open. Expand fills the whole window
   * too — the bottom edge is pinned while the top edge keeps the same measured
   * pin, so the scroller and the ledger in it grow to the full height and the
   * window's own bar never tucks under any header. Zero rects (jsdom,
   * unattached hosts) leave the CSS fallbacks in charge instead of collapsing
   * the pane. */
  function positionInspector(): void {
    const view = document.defaultView;
    if (!view) return;
    const hubRect = root.getBoundingClientRect();
    const viewportWidth = measuredViewportWidth(view, hubRect);
    const viewportHeight = measuredViewportHeight(view);

    // Narrow hub: the body stacks, so a floating window would cover both the
    // roadmap and the Architect conversation. Dock it in normal flow under
    // them instead, and drop any geometry a wider layout left inline.
    if (viewportWidth > 0 && viewportWidth <= HUB_STACK_BREAKPOINT) {
      inspectorContainer.classList.add("lp-inspector-docked");
      for (const property of ["top", "left", "width", "--lp-inspector-available-height"]) {
        inspectorContainer.style.removeProperty(property);
      }
      return;
    }
    inspectorContainer.classList.remove("lp-inspector-docked");

    const baseTop = inspectorBaseTop();

    // Expanded covers the hub: the class pins the bottom edge, and the top
    // edge keeps the same measured pin (clamped for a short viewport) so the
    // bar never tucks under a header. A dragged offset stands down.
    if (inspectorExpanded) {
      inspectorContainer.style.top = `${baseTop}px`;
      inspectorContainer.style.removeProperty("--lp-inspector-available-height");
      if (hubRect.width === 0) return;
      const left = Math.max(0, hubRect.left);
      const width = Math.max(0, Math.min(hubRect.width, viewportWidth - left));
      inspectorContainer.style.width = `${width}px`;
      inspectorContainer.style.left = `${left}px`;
      return;
    }

    // The remembered vertical offset is re-clamped on every measurement, so
    // a resize or a shorter viewport pulls the window back on screen.
    const maxOffsetY =
      viewportHeight > 0
        ? Math.max(viewportHeight - baseTop - INSPECTOR_MIN_HEIGHT - INSPECTOR_MARGIN, 0)
        : Number.MAX_SAFE_INTEGER;
    const offsetY = Math.max(0, Math.min(inspectorOffset?.y ?? 0, maxOffsetY));
    if (inspectorOffset) inspectorOffset.y = offsetY;
    const top = baseTop + offsetY;
    inspectorContainer.style.top = `${top}px`;
    if (viewportHeight > 0) {
      // Feed the CSS cap instead of replacing it: min(72vh, 44rem, available).
      inspectorContainer.style.setProperty(
        "--lp-inspector-available-height",
        `${Math.max(viewportHeight - top - INSPECTOR_MARGIN, 0)}px`,
      );
    } else {
      inspectorContainer.style.removeProperty("--lp-inspector-available-height");
    }

    if (hubRect.width === 0) return;
    const availableWidth = Math.max(Math.min(hubRect.width, viewportWidth), 0);
    const defaultWidth = Math.max(
      availableWidth / 2 - 10,
      Math.min(INSPECTOR_MIN_WIDTH, availableWidth),
    );
    const requestedWidth = Math.max(
      Math.min(inspectorWidth ?? defaultWidth, availableWidth),
      Math.min(INSPECTOR_MIN_WIDTH, availableWidth),
    );
    // While the Architect is open the window keeps to its half, so it never
    // covers the conversation (Expand is the explicit full-width choice).
    const width = architectContainer.hidden
      ? requestedWidth
      : Math.min(requestedWidth, defaultWidth);
    inspectorContainer.style.width = `${width}px`;
    const defaultLeft = inspectorDefaultLeft(hubRect, width);
    const minLeft = Math.max(0, hubRect.left);
    const viewportMaxLeft = Math.max(minLeft, Math.min(viewportWidth, hubRect.right) - width);
    const roadmapMaxLeft = Math.max(minLeft, hubRect.left + availableWidth / 2 - width);
    const maxLeft = architectContainer.hidden
      ? viewportMaxLeft
      : Math.min(viewportMaxLeft, roadmapMaxLeft);
    const left = Math.max(Math.min(defaultLeft + (inspectorOffset?.x ?? 0), maxLeft), minLeft);
    if (inspectorOffset) inspectorOffset.x = left - defaultLeft;
    inspectorContainer.style.left = `${left}px`;
  }

  function toggleInspectorExpanded(next: boolean): void {
    inspectorExpanded = next;
    inspectorContainer.classList.toggle("lp-inspector-expanded", next);
    inspectorExpandButton.update(
      next
        ? { label: "Restore", title: "Return the window to its half-pane width", icon: RESTORE_ICON }
        : { label: "Expand", title: "Stretch the window across the hub", icon: EXPAND_ICON },
    );
    positionInspector();
  }

  // Drag the bar to move the window — vertically and horizontally — off its
  // pinned spot: the dragged offset survives refreshes and rides along with
  // the ordinary re-pinning, the window never leaves the viewport and never
  // tucks under a header (its top stays at or below the header pin, and at
  // least a bar's worth stays on screen), and a double-click on the bar puts
  // it back where it pins by default. Presses on the bar's own controls (tabs,
  // Expand, Close, the grip) never become a move.
  inspectorBar.addEventListener("pointerdown", (event: PointerEvent) => {
    if (signal.aborted || disposed || inspectorExpanded) return;
    const pressed = event.target as HTMLElement | null;
    if (pressed?.closest(".lp-tab, .lp-button-host, .lp-inspector-grip")) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    event.preventDefault();
    try {
      inspectorBar.setPointerCapture(event.pointerId);
    } catch {
      // Hosts without pointer capture still get the listener-based drag.
    }
    const startX = event.clientX;
    const startY = event.clientY;
    const startOffset = inspectorOffset ?? { x: 0, y: 0 };
    const onMove = (move: PointerEvent): void => {
      if (move.pointerId !== event.pointerId) return;
      const view = document.defaultView;
      const height = measuredViewportHeight(view);
      const pinnedTop = inspectorBaseTop();
      // The header pin is the drag floor: the window may move anywhere below
      // it, but never tuck under a header on the way up.
      const minY = 0;
      const maxY =
        height > 0
          ? Math.max(height - INSPECTOR_MIN_HEIGHT - pinnedTop, minY)
          : Number.MAX_SAFE_INTEGER;
      const hubRect = root.getBoundingClientRect();
      const viewportWidth = view ? measuredViewportWidth(view, hubRect) : hubRect.right;
      const width = inspectorContainer.getBoundingClientRect().width || inspectorContainer.offsetWidth || 0;
      const defaultLeft = inspectorDefaultLeft(hubRect, width);
      const bounds = inspectorHorizontalBounds(hubRect, width);
      const requestedLeft = defaultLeft + startOffset.x + (move.clientX - startX);
      const left = Math.max(Math.min(requestedLeft, bounds.max), bounds.min);
      inspectorOffset = {
        x: left - defaultLeft,
        y: Math.max(Math.min(startOffset.y + (move.clientY - startY), maxY), minY),
      };
      positionInspector();
    };
    const onEnd = (end: PointerEvent): void => {
      if (end.pointerId !== event.pointerId) return;
      inspectorBar.removeEventListener("pointermove", onMove);
      inspectorBar.removeEventListener("pointerup", onEnd);
      inspectorBar.removeEventListener("pointercancel", onEnd);
    };
    inspectorBar.addEventListener("pointermove", onMove);
    inspectorBar.addEventListener("pointerup", onEnd);
    inspectorBar.addEventListener("pointercancel", onEnd);
  });
  inspectorBar.addEventListener("dblclick", (event) => {
    if (signal.aborted || disposed) return;
    const pressed = event.target as HTMLElement | null;
    if (pressed?.closest(".lp-tab, .lp-button-host, .lp-inspector-grip")) return;
    inspectorOffset = null;
    positionInspector();
  });

  // Drag the left grip to widen or narrow the window; the window stays
  // anchored to the hub's right edge. Double-click resets to the default.
  // Expanded mode covers the whole hub already, so there is nothing to drag.
  inspectorGrip.addEventListener("pointerdown", (event) => {
    if (signal.aborted || disposed || inspectorExpanded) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    event.preventDefault();
    try {
      inspectorGrip.setPointerCapture(event.pointerId);
    } catch {
      // Hosts without pointer capture still get the listener-based drag.
    }
    const startX = event.clientX;
    const startWidth = inspectorContainer.getBoundingClientRect().width || inspectorContainer.offsetWidth || 0;
    const onMove = (move: PointerEvent): void => {
      if (move.pointerId !== event.pointerId) return;
      const hubRect = root.getBoundingClientRect();
      const view = document.defaultView;
      const availableWidth = Math.max(
        Math.min(hubRect.width, view ? measuredViewportWidth(view, hubRect) : hubRect.right),
        0,
      );
      inspectorWidth = Math.max(
        availableWidth === 0 ? 0 : Math.min(INSPECTOR_MIN_WIDTH, availableWidth),
        Math.min(startWidth + (startX - move.clientX), availableWidth),
      );
      positionInspector();
    };
    const onEnd = (end: PointerEvent): void => {
      if (end.pointerId !== event.pointerId) return;
      inspectorGrip.removeEventListener("pointermove", onMove);
      inspectorGrip.removeEventListener("pointerup", onEnd);
      inspectorGrip.removeEventListener("pointercancel", onEnd);
    };
    inspectorGrip.addEventListener("pointermove", onMove);
    inspectorGrip.addEventListener("pointerup", onEnd);
    inspectorGrip.addEventListener("pointercancel", onEnd);
  });
  const resetInspectorWidth = (): void => {
    if (signal.aborted || disposed) return;
    inspectorWidth = null;
    positionInspector();
  };
  inspectorGrip.addEventListener("dblclick", resetInspectorWidth);
  inspectorGrip.addEventListener("keydown", (event: KeyboardEvent) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    resetInspectorWidth();
  });

  function renderInspector(): void {
    if (disposed || signal.aborted) return;
    const node = selectedNode();
    const wasHidden = inspectorContainer.hidden;
    const visible = inspectorVisible(state, firstNodeId());
    inspectorContainer.hidden = !visible;
    // A different node is fresh content: rewind to the top. Background refreshes
    // of the same node keep the learner's scroll position.
    const nodeId = node?.id ?? null;
    if (nodeId !== lastInspectorNodeId) {
      lastInspectorNodeId = nodeId;
      inspectorScroll.scrollTop = 0;
    }
    if (visible) {
      positionInspector();
      // A docked window is part of the page flow; stealing focus on load
      // would scroll the learner past the roadmap. Only the floating window
      // takes focus when it opens.
      if (wasHidden && !inspectorContainer.classList.contains("lp-inspector-docked")) {
        try {
          inspectorContainer.focus();
        } catch {
          // Test DOMs may not implement focus.
        }
      }
    }
    // One window, two tabs: the label carries the honest item count (no
    // unread or new state anywhere), and exactly one content div shows.
    const itemCount = workspace?.items.length ?? 0;
    workspaceTab.textContent =
      itemCount === 0 ? "Workspace files" : `Workspace files (${itemCount} item${itemCount === 1 ? "" : "s"})`;
    const showWorkspace = inspectorTabOf(state) === "workspace";
    detailsTab.setAttribute("aria-pressed", showWorkspace ? "false" : "true");
    workspaceTab.setAttribute("aria-pressed", showWorkspace ? "true" : "false");
    inspectorDetails.hidden = showWorkspace;
    workspaceBody.hidden = !showWorkspace;
    inspector.render(path, node);
    // The ledger renders with the window open regardless of the active tab:
    // switching tabs is instant, with no refetch on the way in.
    workspacePane.render(path, node, workspace, workspaceError);
  }

  /** Tab switch: the ledger keeps its place across refreshes and node
   * switches; returning from a workspace-only window selects the path's first
   * node instead of an empty details panel. */
  function selectInspectorTab(next: "details" | "workspace"): void {
    if (disposed || signal.aborted) return;
    const nodeId = next === "details" && state.inspector.kind === "workspace"
      ? firstNodeId()
      : currentNodeId();
    reduce({ type: "inspectorTabSelected", tab: next, nodeId });
    renderInspector();
  }

  function renderHeader(): void {
    if (disposed || signal.aborted) return;
    observePane();
    goal.textContent = path?.goal ?? "Create a path, then follow its modules, nodes and child chats.";

    if (path) {
      const { total, consolidated, inProgress } = countNodes(path);
      summary.textContent = `${consolidated} of ${total} nodes consolidated · ${inProgress} in progress`;
      summary.dataset.total = String(total);
      summary.dataset.consolidated = String(consolidated);
      summary.dataset.inProgress = String(inProgress);
    } else {
      summary.textContent = "No path selected";
      delete summary.dataset.total;
      delete summary.dataset.consolidated;
      delete summary.dataset.inProgress;
    }

    createButton.update({ disabled: false });
    // The toggle reads "on" only while the pane shows the selected path's own
    // conversation — never while it is open on a fresh new-path draft.
    const refineOn = isEditingSelectedPath(state, path?.architectChatId ?? null);
    refineButton.update({
      label: refineOn ? "Hide Architect" : "Edit selected path",
      variant: refineOn ? "secondary" : "outline",
      disabled: path?.architectChatId == null,
    });
    workspaceButton.update({ disabled: path === null });
    exportButton.update({ disabled: path === null });
    // Keep the Architect visible while there is no path yet: that is how one is made.
    architectContainer.hidden = !architectVisible(state, summaries.length);
    // With the Architect pane closed, the path roadmap owns the whole
    // section instead of an empty second grid column.
    body.classList.toggle("lp-hub-body-single", architectContainer.hidden);
    // Opening or closing the Architect changes which half the floating window
    // may cover: re-anchor now instead of on the next content render.
    if (!inspectorContainer.hidden) positionInspector();
  }

  function renderAll(): void {
    if (disposed || signal.aborted) return;
    renderHeader();
    // The overview is the dashboard over existing paths; an empty hub keeps a
    // single empty state (the path pane's) instead of two identical messages.
    overviewContainer.hidden = summaries.length <= 1;
    overview.render(summaries, state.selectedPathId);
    managePathButton.update({ disabled: path === null });
    managePathHost.style.display = summaries.length === 1 ? "" : "none";
    renderPathView();
    renderInspector();
  }

  /** Reconcile the inspector with the freshly loaded path: a node that no
   * longer exists returns to the automatic first-node pick, and a cleared
   * path never reopens a window the learner closed. */
  function reconcileSelection(): void {
    if (!path) {
      reduce({ type: "pathCleared" });
      return;
    }
    reduce({ type: "selectionReconciled", nodeExists: nodeById(path, currentNodeId()) !== null });
  }

  /** The workspace is a refetch-on-change surface like the path itself: the
   * notification is a hint, the manifest read here is authoritative. The
   * read is `workspace.resync`, so external edits to the files (the truth)
   * land in the ledger the moment the hub looks. */
  async function refreshWorkspace(token: number, pathId: string): Promise<void> {
    if (disposed || signal.aborted) return;
    try {
      const result = await ctx.call<{ workspace: WorkspaceManifest | null }>("workspace.resync", {
        pathId,
      });
      if (!live(token)) return;
      workspace = result.workspace;
      workspaceError = null;
    } catch (problem) {
      // Preserve the difference between an empty ledger and a failed read.
      if (live(token)) {
        workspace = null;
        workspaceError = problem instanceof Error ? problem.message : String(problem);
      }
    }
  }

  /** Cold-start discovery input: every conversation still running on the
   * backend. Which one (if any) is recovered is the reducer's decision. */
  async function listRunningConversations(token: number): Promise<{ id: string }[] | null> {
    if (disposed || signal.aborted) return null;
    try {
      const result = await ctx.call<{ conversations: readonly PluginAgentSnapshot[] }>(
        "architect.list",
      );
      if (!live(token)) return null;
      return (result.conversations ?? [])
        .filter((candidate) => candidate.status === "running")
        .map((candidate) => ({ id: candidate.id }));
    } catch {
      return null;
    }
  }

  async function refreshChatStatuses(token: number, pathId: string): Promise<void> {
    if (disposed || signal.aborted) return;
    try {
      const result = await ctx.call<{ sessions: readonly SessionStatus[] }>(
        "sessions.status",
        { pathId },
      );
      if (!live(token)) return;
      chatStatuses.clear();
      for (const session of result.sessions ?? []) chatStatuses.set(session.chatId, session);
    } catch {
      // Missing status is not fatal: links still render, and tools re-check existence.
      if (live(token)) chatStatuses.clear();
    }
  }

  /** Open a draft seeded by a top-bar navigation. The seed reaches the pane
   * exactly once; a busy pane refuses and keeps what it shows. */
  function navigateChatDraft(draft: string): void {
    for (const effect of reduce({ type: "chatDraftNavigation", draft })) {
      if (effect.type !== "startDraft") continue;
      if (pane.startNew(effect.seed)) reduce({ type: "draftStarted", origin: "chat" });
      else reduce({ type: "draftRefused" });
    }
    renderHeader();
  }

  async function refreshAll(): Promise<void> {
    if (disposed || signal.aborted) return;
    const token = ++loadToken;
    // A top-bar navigation may have arrived before this mount finished loading.
    const target = consumePathHubTarget();
    if (target) beginInteraction();
    if (target?.kind === "node") {
      reduce({ type: "nodeNavigation", pathId: target.pathId, nodeId: target.nodeId });
    }
    try {
      const [listed, settingsResult] = await Promise.all([
        ctx.call<PathsListResult>("paths.list"),
        ctx.call<{ settings: { companionAttachmentImportEnabled?: boolean } }>("settings.get"),
      ]);
      if (!live(token)) return;
      companionAttachmentImportEnabled = settingsResult.settings.companionAttachmentImportEnabled === true;
      workspacePane.setCompanionAttachmentImportEnabled(companionAttachmentImportEnabled);
      summaries = [...(listed.paths ?? [])];
      reduce({
        type: "pathsListed",
        summaries,
        paneConversationId: pane.conversationId(),
        navigated: target != null,
      });
      let loaded: LearningPath | null = null;
      if (state.selectedPathId) {
        const result = await ctx.call<PathResult>("paths.get", { id: state.selectedPathId });
        if (!live(token)) return;
        loaded = result.path;
      }
      path = loaded;
      if (path) {
        await refreshChatStatuses(token, path.id);
        await refreshWorkspace(token, path.id);
        if (!live(token)) return;
      } else {
        chatStatuses.clear();
        workspace = null;
        workspaceError = null;
      }
      reconcileSelection();
      showError(null);
      renderAll();

      // A remount starts with an empty pane, so a generation still running
      // on the backend — including a new-path draft no path has claimed yet —
      // is recovered instead of being lost behind the tab switch: the
      // running transcript and its Abort control come back with the pane
      // open. Only an empty pane is refilled this way; a conversation
      // already in the pane (a draft or one the learner closed) is never
      // stolen, and once recovered the pane is no longer empty, so refresh
      // ticks keep it live without re-running the search.
      // An activation-scoped snapshot wins over backend discovery. It restores
      // even an idle or completed conversation, and preserves whether the
      // learner had left the pane open or hidden.
      for (const effect of reduce({
        type: "mountRestoreStep",
        restore: mountSeed(),
        navigated: target != null,
        pane: paneFacts(),
        draftRestored: composerDraftRestored,
      })) {
        if (!live(token)) return;
        if (effect.type === "loadConversation") {
          const restored = await pane.load(effect.id);
          if (live(token) && restored && pane.conversationId() === restored.id) {
            reduce({
              type: "conversationLoaded",
              id: restored.id,
              open: effect.open === "open" ? true : effect.open === "close" ? false : null,
            });
            renderHeader();
          }
        } else if (effect.type === "restoreDraft") {
          if (restoreState.draft) {
            pane.restoreDraft(restoreState.draft);
            composerDraftRestored = true;
          }
        }
      }

      if (target?.kind === "chat-draft") navigateChatDraft(target.draft);

      // Cold-start fallback only: no prior mount state exists, so rediscover a
      // selected path run or exactly one unclaimed run without guessing among
      // several independent new-path drafts.
      const probe = reduce({
        type: "coldStartProbe",
        coldStart,
        navigated: target != null,
        pane: paneFacts(),
      });
      if (probe.some((effect) => effect.type === "listRunningConversations")) {
        const running = await listRunningConversations(token);
        if (running && live(token)) {
          for (const effect of reduce({
            type: "coldStartCandidates",
            running,
            claimedChatIds: claimedChatIds(),
            selectedPathChatId: path?.architectChatId ?? null,
            pane: paneFacts(),
          })) {
            if (effect.type !== "loadConversation") continue;
            const recovered = await pane.load(effect.id);
            if (live(token) && recovered && pane.conversationId() === recovered.id) {
              reduce({ type: "conversationLoaded", id: recovered.id, open: true });
              renderHeader();
            }
          }
        }
      }

      if (live(token)) {
        const settling = reduce({ type: "mountSettled" });
        appliedMountState = true;
        for (const effect of settling) if (effect.type === "syncRestore") syncRestoreState();
      }

      // Background refreshes sync the pane to the selected path's
      // conversation, but never steal a conversation no path claims: a
      // new-path run in progress keeps the screen until it saves (or the
      // learner explicitly switches).
      for (const effect of reduce({
        type: "refreshSync",
        pathId: path?.id ?? null,
        pathChatId: path?.architectChatId ?? null,
        claimedChatIds: claimedChatIds(),
        pane: paneFacts(),
      })) {
        if (effect.type === "loadConversation") {
          const loadedChat = await pane.load(effect.id);
          // A conversation that is still generating reopens the pane: the
          // transcript and the Abort control belong on screen.
          if (live(token) && loadedChat) {
            reduce({
              type: "conversationLoaded",
              id: effect.id,
              open: loadedChat.status === "running" ? true : null,
            });
          }
        } else if (effect.type === "renderArchitect") {
          // The conversation id drives the toggle label; repaint once it is in.
          renderHeader();
        }
      }
    } catch (problem) {
      if (!live(token)) return;
      showError(`Could not load learning paths: ${problem instanceof Error ? problem.message : String(problem)}`);
    }
  }

  async function selectPath(pathId: string): Promise<void> {
    if (disposed || signal.aborted || pathId === state.selectedPathId) return;
    beginInteraction();
    // A new path is a new window: it opens on the details tab, and the new
    // path's ledger is one tab click away.
    reduce({ type: "selectPath", pathId });
    await refreshAll();
    // An explicit path selection takes precedence over an unsent new-path draft.
    for (const effect of reduce({
      type: "selectedPathLoaded",
      pathId,
      pathChatId: path?.id === pathId ? (path.architectChatId ?? null) : null,
      paneIsNewDraft: pane.isNewDraft(),
    })) {
      if (effect.type !== "loadConversation") continue;
      await pane.load(effect.id);
      if (disposed || signal.aborted) return;
      if (pane.conversationId() === effect.id) {
        reduce({ type: "conversationLoaded", id: effect.id, open: null });
      }
      // The conversation id drives the toggle label; repaint once it is in.
      renderHeader();
    }
  }

  async function mutateNode(
    operation: "paths.updateNode" | "errors.update" | "pivots.resolve" | "sessions.unlink",
    input: object,
    actionLabel: string,
  ): Promise<void> {
    const pathId = path?.id;
    const nodeId = currentNodeId();
    if (!pathId || !nodeId || disposed || signal.aborted) return;
    const sequence = (mutationSequences.get(pathId) ?? 0) + 1;
    mutationSequences.set(pathId, sequence);
    const isCurrent = () => !disposed && !signal.aborted && state.selectedPathId === pathId && mutationSequences.get(pathId) === sequence;
    try {
      const result = await ctx.call<{ path: LearningPath; insertedNode?: PathNode | null }>(
        operation, { ...input, pathId, nodeId },
      );
      if (!isCurrent()) return;
      if (operation === "sessions.unlink") {
        const token = loadToken;
        await refreshChatStatuses(token, pathId);
        if (!live(token) || !isCurrent()) return;
      }
      path = result.path;
      if (result.insertedNode) {
        // Focus the repair node only if the learner is still on the original node.
        reduce({ type: "nodeMutated", previousNodeId: nodeId, insertedNodeId: result.insertedNode.id });
      }
      reconcileSelection();
      showError(null);
      renderAll();
    } catch (problem) {
      if (!isCurrent()) return;
      showError(`Could not ${actionLabel}: ${problem instanceof Error ? problem.message : String(problem)}`);
    }
  }

  function updateNode(change: NodeInspectorChange): Promise<void> {
    return mutateNode("paths.updateNode", change, "save the node change");
  }

  function updateError(errorId: string, change: ErrorLedgerChange): Promise<void> {
    return mutateNode("errors.update", { ...change, errorId }, "update the error ledger");
  }

  function decidePivot(pivotId: string, decision: PivotDecision): Promise<void> {
    return mutateNode("pivots.resolve", { pivotId, action: decision }, `${decision} the pivot`);
  }

  async function discussPivot(pivot: PivotSuggestion, node: PathNode): Promise<void> {
    if (disposed || signal.aborted) return;
    beginInteraction();
    // A pivot belongs to this path: discuss it in the path's own Architect
    // conversation, not in an unsent new-path draft or another path's chat.
    for (const effect of reduce({ type: "discussPivot", pathChatId: path?.architectChatId ?? null })) {
      if (effect.type !== "loadConversation") continue;
      await pane.load(effect.id);
      if (disposed || signal.aborted || pane.conversationId() !== effect.id) return;
      reduce({ type: "conversationLoaded", id: effect.id, open: null });
    }
    renderHeader();
    await pane.discuss(pivotDiscussionPrompt(pivot, node));
  }

  async function startChildSession(kind: ChildSessionKind): Promise<void> {
    const nodeId = currentNodeId();
    if (disposed || signal.aborted || startingSession || !path || !nodeId) return;
    startingSession = true;
    try {
      await launcher.start({ pathId: path.id, nodeId, kind });
      if (disposed || signal.aborted) return;
      await refreshAll();
    } catch (problem) {
      if (disposed || signal.aborted) return;
      showError(
        `Could not start the ${kind} chat: ${problem instanceof Error ? problem.message : String(problem)}`,
      );
    } finally {
      startingSession = false;
    }
  }

  function openLinkExisting(): void {
    const nodeId = currentNodeId();
    if (disposed || signal.aborted || !path || !nodeId) return;
    const node = nodeById(path, nodeId);
    if (!node) return;
    openLinkExistingSessionDialog(ctx, {
      launcher,
      pathId: path.id,
      nodeId: node.id,
      nodeTitle: node.title,
      signal,
      onLinked() {
        void refreshAll();
      },
    });
  }

  function unlinkSession(chatId: string): Promise<void> {
    return mutateNode("sessions.unlink", { chatId }, "unlink the chat");
  }

  /** A note may be created unlinked or linked to several nodes at once; the
   * links array is the whole filing decision (workspace.saveNote's optional
   * links — the only backend surface change in this rework). */
  async function saveWorkspaceNote(input: AddNoteInput): Promise<void> {
    if (disposed || signal.aborted || !path) return;
    try {
      await ctx.call<{ item: WorkspaceItem }>("workspace.saveNote", {
        pathId: path.id,
        title: input.title,
        markdown: input.markdown,
        links: [...input.links],
      });
      if (disposed || signal.aborted) return;
      showError(null);
      await refreshAll();
    } catch (problem) {
      if (disposed || signal.aborted) return;
      showError(`Could not save the note: ${problem instanceof Error ? problem.message : String(problem)}`);
    }
  }

  /** A dropped (or Architect-uploaded) document: one learner write stores it
   * in the global source library and files the node-linked manifest entry. */
  async function saveWorkspaceSource(input: AddSourceInput): Promise<AddSourceResult> {
    if (disposed || signal.aborted || !path) return {};
    try {
      const result = await ctx.call<{ alreadyFiled?: boolean; linkAdded?: boolean }>("workspace.saveSource", {
        pathId: path.id,
        name: input.name,
        ...(input.title === undefined ? {} : { title: input.title }),
        markdown: input.markdown,
        ...(input.caption === undefined ? {} : { caption: input.caption }),
        links: [...input.links],
      });
      if (disposed || signal.aborted) return {};
      showError(null);
      await refreshAll();
      return { alreadyFiled: Boolean(result.alreadyFiled), linkAdded: Boolean(result.linkAdded) };
    } catch (problem) {
      if (disposed || signal.aborted) throw problem;
      showError(`Could not file the document: ${problem instanceof Error ? problem.message : String(problem)}`);
      throw problem;
    }
  }

  /** Learner filing from the pane's node picker: the picker sends the item's
   * whole links array (new links rel informs), so one save covers link and
   * unlink across several nodes at once. */
  async function setWorkspaceItemLinks(
    itemId: string,
    links: readonly WorkspaceItemLink[],
  ): Promise<void> {
    if (disposed || signal.aborted || !path) return;
    try {
      await ctx.call<{ item: WorkspaceItem }>("workspace.updateItemMeta", {
        pathId: path.id,
        itemId,
        links: [...links],
      });
      if (disposed || signal.aborted) return;
      showError(null);
      await refreshAll();
    } catch (problem) {
      if (disposed || signal.aborted) return;
      showError(`Could not save the links: ${problem instanceof Error ? problem.message : String(problem)}`);
    }
  }

  /** Lazy content read, used only when the learner opens an item in the pane's
   * viewer: the ledger itself never fetches item content. */
  async function readWorkspaceItem(itemId: string): Promise<string | null> {
    if (disposed || signal.aborted || !path) {
      throw new Error("The path is not available.");
    }
    const result = await ctx.call<{ content: string | null }>("workspace.readItem", {
      pathId: path.id,
      itemId,
    });
    return result.content ?? null;
  }

  /** Reveal the selected path's workspace folder in the host OS file manager
   * (workspace.openDirectory). A failure surfaces in the hub's error line; a
   * success opens the folder and changes nothing. */
  async function openWorkspaceDirectory(pathId: string): Promise<void> {
    if (disposed || signal.aborted) return;
    try {
      await ctx.call<{ directory: string }>("workspace.openDirectory", { pathId });
      if (disposed || signal.aborted) return;
      showError(null);
    } catch (problem) {
      if (disposed || signal.aborted) return;
      showError(
        `Could not open the workspace folder: ${problem instanceof Error ? problem.message : String(problem)
        }`,
      );
    }
  }

  /** Hand one item's content file to the OS (workspace.openItem): the system
   * opens the learner's chosen application, prompting for one wherever no
   * default is registered. A failure surfaces in the hub's error line; a
   * success changes nothing in the store. */
  async function openWorkspaceItem(pathId: string, itemId: string): Promise<void> {
    if (disposed || signal.aborted) return;
    try {
      await ctx.call<{ file: string }>("workspace.openItem", { pathId, itemId });
      if (disposed || signal.aborted) return;
      showError(null);
    } catch (problem) {
      if (disposed || signal.aborted) return;
      showError(
        `Could not open the item in an editor: ${problem instanceof Error ? problem.message : String(problem)
        }`,
      );
    }
  }

  async function deleteWorkspaceItem(itemId: string): Promise<void> {
    if (disposed || signal.aborted || !path) return;
    try {
      await ctx.call<{ deleted: boolean }>("workspace.deleteItem", { pathId: path.id, itemId });
      if (disposed || signal.aborted) return;
      showError(null);
      await refreshAll();
    } catch (problem) {
      if (disposed || signal.aborted) return;
      showError(`Could not delete the item: ${problem instanceof Error ? problem.message : String(problem)}`);
    }
  }

  async function exportCurrentPath(format: ExportFormat): Promise<void> {
    if (disposed || signal.aborted || path === null) return;
    try {
      const exported = await ctx.call<ExportedLearningPath>("paths.export", {
        pathId: path.id,
        format,
      });
      if (disposed || signal.aborted) return;
      (options.onExport ?? ((item) => triggerBrowserDownload(document, item)))(exported);
      showError(null);
    } catch (problem) {
      if (disposed || signal.aborted) return;
      showError(
        `Could not export the learning path: ${problem instanceof Error ? problem.message : String(problem)}`,
      );
    }
  }

  const createButton = ctx.ui.mountButton(
    createHost,
    {
      label: "New path",
      variant: "default",
      size: "sm",
      onClick: () => {
        if (signal.aborted || disposed) return;
        // Opening the pane on a fresh draft is creation, not refinement: the
        // toggle label stays off, and pressing Edit selected path still loads the
        // selected path's conversation. Render only after the draft is open,
        // or the label still reads the conversation startNew cleared.
        beginInteraction();
        for (const effect of reduce({ type: "newPath" })) {
          if (effect.type !== "startDraft") continue;
          if (pane.startNew()) reduce({ type: "draftStarted", origin: "new" });
          else reduce({ type: "draftRefused" });
        }
        renderHeader();
      },
    },
    { signal },
  );
  handles.push(createButton);

  const refineButton = ctx.ui.mountButton(
    refineHost,
    {
      label: "Edit selected path",
      variant: "outline",
      size: "sm",
      onClick: async () => {
        if (signal.aborted || disposed) return;
        beginInteraction();
        for (const effect of reduce({ type: "editSelected", pathChatId: path?.architectChatId ?? null })) {
          if (effect.type === "loadConversation") {
            await pane.load(effect.id);
            if (disposed || signal.aborted || pane.conversationId() !== effect.id) return;
            reduce({ type: "conversationLoaded", id: effect.id, open: null });
          } else if (effect.type === "startDraft") {
            if (pane.startNew()) reduce({ type: "draftStarted", origin: "new" });
            else reduce({ type: "hideArchitect" });
          }
        }
        // The conversation id drives the toggle label; repaint once it is in.
        renderHeader();
      },
    },
    { signal },
  );
  handles.push(refineButton);

  const workspaceButton = ctx.ui.mountButton(
    workspaceHost,
    {
      label: "Notes & files",
      variant: "outline",
      size: "sm",
      disabled: true,
      onClick: () => {
        if (signal.aborted || disposed || !path) return;
        beginInteraction();
        reduce({ type: "inspectorWorkspaceOpened" });
        applySelection();
        renderInspector();
      },
    },
    { signal },
  );
  handles.push(workspaceButton);

  managePathHost.style.display = "none";
  const managePathButton = ctx.ui.mountButton(
    managePathHost,
    {
      label: "Manage path",
      variant: "outline",
      size: "sm",
      onClick: () => {
        if (signal.aborted || disposed || !state.selectedPathId) return;
        overview.editPath(state.selectedPathId);
      },
    },
    { signal },
  );
  handles.push(managePathButton);

  const exportButton = ctx.ui.mountButton(
    exportHost,
    {
      label: "Export Path",
      variant: "outline",
      size: "sm",
      onClick: () => {
        if (signal.aborted || disposed || path === null) return;
        const handle = ctx.ui.openMenu(
          exportHost,
          {
            label: "Export learning path",
            preferredSide: "down",
            items: [
              {
                key: "export-json",
                label: "Export as JSON",
                onSelect: () => void exportCurrentPath("json"),
              },
              {
                key: "export-markdown",
                label: "Export as Markdown",
                onSelect: () => void exportCurrentPath("markdown"),
              },
            ],
          },
          { signal },
        );
        handles.push(handle);
      },
    },
    { signal },
  );
  handles.push(exportButton);

  const inspectorExpandButton = ctx.ui.mountButton(
    inspectorExpandHost,
    {
      label: "Expand",
      title: "Stretch the window across the hub",
      variant: "outline",
      size: "icon-xs",
      icon: EXPAND_ICON,
      iconOnly: true,
      onClick: () => {
        if (signal.aborted || disposed) return;
        toggleInspectorExpanded(!inspectorExpanded);
      },
    },
    { signal },
  );
  handles.push(inspectorExpandButton);

  const inspectorCloseButton = ctx.ui.mountButton(
    inspectorCloseHost,
    {
      label: "Close",
      title: "Close",
      variant: "outline",
      size: "icon-xs",
      icon: CLOSE_ICON,
      iconOnly: true,
      onClick: () => {
        if (signal.aborted || disposed) return;
        selectNode(null);
      },
    },
    { signal },
  );
  handles.push(inspectorCloseButton);

  const offNotification = ctx.onNotification((event) => {
    if (signal.aborted || disposed) return;
    if (event.topic === EVENT_PATHS_CHANGED) {
      const data = readNotificationData(event.data);
      if (data && data.created === true && typeof data.id === "string") {
        reduce({ type: "pathCreatedNotification", id: data.id });
      }
      void refreshAll();
      return;
    }
    if (event.topic === EVENT_WORKSPACE_CHANGED || event.topic === EVENT_SETTINGS_CHANGED) {
      void refreshAll();
      return;
    }
    if (event.topic === EVENT_ARCHITECT_CHANGED) {
      const data = readNotificationData(event.data);
      const id = data && typeof data.id === "string" ? data.id : null;
      const messageCount = data && typeof data.messageCount === "number" ? data.messageCount : undefined;
      if (id && id === pane.conversationId()) void pane.refresh(id, messageCount);
    }
  });

  const offNavigation = subscribePathHubTarget((target) => {
    if (signal.aborted || disposed) return;
    consumePathHubTarget();
    if (target.kind === "chat-draft") {
      beginInteraction();
      navigateChatDraft(target.draft);
      return;
    }
    beginInteraction();
    reduce({ type: "nodeNavigation", pathId: target.pathId, nodeId: target.nodeId });
    if (path?.id === target.pathId) {
      renderAll();
      return;
    }
    void refreshAll();
  });

  const offResync = ctx.onResync(() => {
    if (signal.aborted || disposed) return;
    void refreshAll();
    const id = pane.conversationId();
    if (id) void pane.load(id);
  });

  const onInspectorKeydown = (event: KeyboardEvent): void => {
    if (event.key !== "Escape" || inspectorContainer.hidden || signal.aborted || disposed) return;
    selectNode(null);
  };
  document.addEventListener("keydown", onInspectorKeydown, { signal });

  // A host resize can rewrap the header (its height changes with the goal
  // text), and scrolling the page moves the hub past the viewport top, so the
  // floating window re-pins instead of drifting out of view. Scroll events do
  // not bubble, but the capture listener still sees them from any host
  // scroll container. The workspace pane needs no pinning: it is a grid
  // column, and the page scrolls it like every other pane.
  const onViewChange = (): void => {
    if (!disposed && !signal.aborted && !inspectorContainer.hidden) positionInspector();
  };
  const defaultView = document.defaultView;
  if (defaultView) defaultView.addEventListener("resize", onViewChange);
  document.addEventListener("scroll", onViewChange, { capture: true, passive: true });

  // The geometry follows its container, not only the viewport: a host that
  // resizes the view (a sidebar, a panel split) must re-pin the window too.
  // The observer is optional; without one the resize/scroll listeners above
  // are the fallback, and a host that cannot construct it must never break
  // the mount.
  let containerObserver: ResizeObserver | null = null;
  try {
    const Observer =
      (defaultView as unknown as { ResizeObserver?: typeof ResizeObserver } | null)?.ResizeObserver ??
      (typeof ResizeObserver === "function" ? ResizeObserver : undefined);
    if (Observer) {
      containerObserver = new Observer(() => onViewChange());
      containerObserver.observe(root);
      containerObserver.observe(header);
    }
  } catch {
    containerObserver = null;
  }

  const onAbort = (): void => {
    if (disposed) return;
    syncRestoreState();
    disposed = true;
    loadToken += 1;
    offNotification();
    offNavigation();
    offResync();
    containerObserver?.disconnect();
    containerObserver = null;
    if (defaultView) defaultView.removeEventListener("resize", onViewChange);
    document.removeEventListener("scroll", onViewChange, { capture: true });
    for (const handle of handles.reverse()) handle.dispose();
    handles.length = 0;
    disposeCards();
    inspector.dispose();
    workspacePane.dispose();
    overview.dispose();
    pane.dispose();
    root.remove();
  };
  signal.addEventListener("abort", onAbort, { once: true });

  reduce({ type: "mountRestore", restore: mountSeed() });
  void refreshAll();

  return () => {
    signal.removeEventListener("abort", onAbort);
    onAbort();
  };
}

/** Exported for the inspector and tests: every artifact the UI can persist. */
export const PATH_HUB_ARTIFACTS: readonly ArtifactType[] = ARTIFACT_TYPES;

/** Exported for tests and future slices: the three ungated progression states. */
export const PATH_HUB_PROGRESSIONS: readonly ProgressionState[] = PROGRESSION_STATES;

/** Human-readable artifact label (kept beside the tree so both panes agree). */
export function describeArtifact(type: ArtifactType): string {
  return `${artifactLabel(type)}: ${artifactCatalogEntry(type).justification}`;
}

/** The framework's first recommendation for a node type, for inline hints. */
export function firstRecommendedArtifact(node: PathNode): ArtifactType {
  return recommendedArtifactsFor(node.type)[0] ?? "none";
}
