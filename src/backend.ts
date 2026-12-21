/** Learning Path — backend activation.
 *
 * Wires these things over one plugin-owned store:
 * - the persistent Path Architect definition, registered from `architect.json`
 *   on activation and re-registered when the learner chooses another model;
 * - `ctx.handle` operations for paths, uploaded sources, Architect conversations
 *   (create/send/abort), child-session links (prepare/link/unlink/status),
 *   Error Ledger entries, advisory pivots, settings and safe path deletion, with
 *   request IDs delegated to the host so a retried send is accepted once;
 * - the native bridge: conditional instructions plus per-turn learning_path_*
 *   tools for linked prober/teacher/practice turns, and `[]` otherwise;
 * - `ctx.events.emit` notifications after every observable write, so any open
 *   window can refetch instead of polling.
 *
 * Everything is scoped to the activation: the abort handler cancels Architect
 * runs, `cleanup` releases handlers, subscriptions, the bridge and the definition,
 * and no tool writes after the signal aborts.
 */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { isRecord } from "./store-format.ts";
import type { ChatPathPreview, PathSummary } from "./session-types.ts";
import { CHAT_PATH_ARCHITECT_ID, reviewableChatPath } from "./chat-to-path.ts";
import { reviewableWorkspaceProposal } from "./workspace-proposal.ts";
import { workspaceProposalRevision } from "./workspace-proposal-revision.ts";
import type {
  ModelCatalogResponse,
  PluginAgentDefinition,
  PluginAgentSnapshot,
  PluginBackendContext,
} from "learnharness-plugin-api";
import {
  ARCHITECT_DEFINITION_ID,
  approveChatPathProposal,
  buildArchitectDefinition,
  registerArchitect,
} from "./architect-agent.ts";
import type { ArchitectRegistration } from "./architect-agent.ts";
import {
  ARTIFACT_TYPES,
  CHILD_SESSION_KINDS,
  DOCUMENT_LINK_REL,
  DomainValidationError,
  PROGRESSION_STATES,
  MAX_PATH_TAGS,
  MAX_WORKSPACE_ITEMS,
  MAX_WORKSPACE_ITEM_TITLE_LENGTH,
  MAX_WORKSPACE_NOTE_BYTES,
  WORKSPACE_LINK_RELS,
  parsePathFolder,
  parsePathTag,
  parsePluginSettings,
} from "./domain.ts";
import type {
  ArchitectPreferences,
  ArtifactConfig,
  ChildSessionKind,
  LearningPath,
  PathNode,
  PluginSettings,
  UploadedSourceReference,
  WorkspaceItem,
  WorkspaceItemLink,
  WorkspaceLinkRel,
} from "./domain.ts";
import { buildChildSessionBrief } from "./framework.ts";
import { exportLearningPath } from "./export.ts";
import { registerNativeBridge } from "./native-bridge.ts";
import { architectAccess, pathSourceIds } from "./source-access.ts";
import {
  addChildLink,
  findChatLink,
  findNode as findNodeById,
  orderedNodes,
  removeChildLink,
  replaceNode,
  resolvePivotSuggestion,
  updateErrorEntry,
} from "./session-links.ts";
import type { PivotAction } from "./session-links.ts";
import {
  MAX_SOURCE_BYTES,
  THINKING_LEVELS,
  assertSourceId,
  openLearningPathStore,
} from "./store.ts";
import type {
  ArchitectModelConfig,
  LearningPathStore,
  ThinkingLevelName,
} from "./store.ts";
import {
  EVENT_ARCHITECT_CHANGED,
  EVENT_PATHS_CHANGED,
  EVENT_SETTINGS_CHANGED,
  EVENT_SOURCES_CHANGED,
  EVENT_WORKSPACE_CHANGED,
} from "./topics.ts";
import type { ArchitectProgress, NotificationPayloads } from "./topics.ts";

/** Live notification topics; consumers refetch authoritative state on receipt. */
export {
  EVENT_ARCHITECT_CHANGED,
  EVENT_PATHS_CHANGED,
  EVENT_SETTINGS_CHANGED,
  EVENT_SOURCES_CHANGED,
  EVENT_WORKSPACE_CHANGED,
};

const MAX_REQUEST_ID = 200;
const MAX_MESSAGE_CHARS = 100_000;
const MAX_ATTACHED_SOURCES = 50;

function readSourceIds(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error("sourceIds must be an array of UUID strings.");
  if (raw.length > MAX_ATTACHED_SOURCES) {
    throw new Error(`sourceIds may include at most ${MAX_ATTACHED_SOURCES} entries.`);
  }
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const entry of raw) {
    const id = assertSourceId(entry);
    if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}
/** Bounded in-memory dedupe for a retried create within one activation. */
const MAX_CREATE_REQUESTS = 50;

export type { PathSummary } from "./session-types.ts";

function object(value: unknown, operation: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error(`${operation} expects an object input.`);
  }
  return value;
}

function readText(
  value: unknown,
  field: string,
  { max = 300, trim = false }: { max?: number; trim?: boolean } = {},
): string {
  if (typeof value !== "string") throw new Error(`${field} must be a string.`);
  const text = trim ? value.trim() : value;
  if (text.length === 0) throw new Error(`${field} must not be blank.`);
  if (text.length > max) throw new Error(`${field} must be at most ${max} characters.`);
  return text;
}

function readRequestId(value: unknown): string {
  const requestId = readText(value, "requestId", { max: MAX_REQUEST_ID });
  if (requestId !== requestId.trim()) throw new Error("requestId must not have surrounding whitespace.");
  if (/[\u0000-\u001f\u007f]/.test(requestId)) throw new Error("requestId must not contain control characters.");
  return requestId;
}

function readArchitectModel(value: unknown): ArchitectModelConfig {
  const record = object(value, "model");
  const provider = readText(record.provider, "model.provider", { max: 200 });
  const id = readText(record.id, "model.id", { max: 200 });
  const level = record.thinkingLevel;
  if (level === undefined) return { provider, id };
  if (typeof level !== "string" || !(THINKING_LEVELS as readonly string[]).includes(level)) {
    throw new Error(`model.thinkingLevel must be one of: ${THINKING_LEVELS.join(", ")}.`);
  }
  return { provider, id, thinkingLevel: level as ThinkingLevelName };
}

function readKind(value: unknown): ChildSessionKind {
  if (typeof value !== "string" || !(CHILD_SESSION_KINDS as readonly string[]).includes(value)) {
    throw new Error(`kind must be one of: ${CHILD_SESSION_KINDS.join(", ")}.`);
  }
  return value as ChildSessionKind;
}

function readBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${field} must be a boolean.`);
  return value;
}

function readPivotAction(value: unknown): PivotAction {
  if (value !== "accept" && value !== "dismiss") {
    throw new Error('action must be "accept" or "dismiss".');
  }
  return value;
}

function readLinkRel(value: unknown): WorkspaceLinkRel {
  if (typeof value !== "string" || !(WORKSPACE_LINK_RELS as readonly string[]).includes(value)) {
    throw new Error(`rel must be one of: ${WORKSPACE_LINK_RELS.join(", ")}.`);
  }
  return value as WorkspaceLinkRel;
}

interface WorkspaceSourceFiling {
  readonly item: WorkspaceItem;
  readonly reference: UploadedSourceReference;
  readonly deduplicated: boolean;
  /** The document was already filed under this path; nothing new was created. */
  readonly alreadyFiled: boolean;
  /** The existing filing gained the requested links. */
  readonly linkAdded: boolean;
}

/** File one converted document as a node-linked source item. Shared by the
 * learner's workspace.saveSource and the approved Architect proposal, so both
 * dedupe by content hash, roll back only their own upload and extend missing
 * links identically. Idempotent: filing the same document and links twice
 * returns the existing item instead of a second manifest entry. */
function fileWorkspaceSource(
  store: LearningPathStore,
  pathId: string,
  input: {
    readonly name: string;
    readonly markdown: string;
    readonly title: string;
    readonly caption?: string;
    readonly links: readonly WorkspaceItemLink[];
  },
  addedBy: string,
): WorkspaceSourceFiling {
  const workspace = store.workspace(pathId);
  const saved = store.saveSource({ name: input.name, markdown: input.markdown });
  const existing = workspace?.items.find(
    (item) => item.kind === "source" && item.sourceId === saved.reference.sourceId,
  );
  if (existing) {
    const missingLinks = input.links.filter(
      (link) => !existing.links.some((current) => current.to === link.to && current.rel === link.rel),
    );
    if (missingLinks.length > 0) {
      const item = store.updateWorkspaceItemMeta(pathId, existing.id, {
        links: [...existing.links, ...missingLinks],
      });
      return { item, reference: saved.reference, deduplicated: true, alreadyFiled: true, linkAdded: true };
    }
    return { item: existing, reference: saved.reference, deduplicated: true, alreadyFiled: true, linkAdded: false };
  }
  let item: WorkspaceItem;
  try {
    item = store.saveWorkspaceItem(pathId, {
      kind: "source",
      title: input.title,
      sourceId: saved.reference.sourceId,
      addedBy,
      ...(input.caption === undefined ? {} : { caption: input.caption }),
      links: input.links,
    });
  } catch (error) {
    // Only roll back this request's upload, never a pre-existing library entry.
    if (!saved.deduplicated) {
      try {
        store.removeSource(saved.reference.sourceId);
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], "Could not file the document or roll back its upload.");
      }
    }
    throw error;
  }
  return { item, reference: saved.reference, deduplicated: saved.deduplicated, alreadyFiled: false, linkAdded: false };
}

/** Learner grouping tags, validated with the domain's own rules so the store
 * and the RPC surface cannot disagree. Empty means "no tags" (the key is
 * dropped from the record), matching absent-on-old-paths. */
function readTagsInput(value: unknown): readonly string[] {
  if (!Array.isArray(value)) throw new Error("tags must be an array.");
  if (value.length > MAX_PATH_TAGS) {
    throw new Error(`tags accepts at most ${MAX_PATH_TAGS} entries.`);
  }
  const seen = new Set<string>();
  return value.map((entry, index) => {
    let tag: string;
    try {
      tag = parsePathTag(entry, `tags[${index}]`);
    } catch (error) {
      if (error instanceof DomainValidationError) {
        throw new Error(error.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; "));
      }
      throw error;
    }
    if (seen.has(tag.toLowerCase())) {
      throw new Error(`tags[${index}]: duplicate tag "${tag}".`);
    }
    seen.add(tag.toLowerCase());
    return tag;
  });
}

/** Learner folder input. `undefined` leaves the current folder alone; `null`
 * or an empty string clears it, mirroring how empty tags drop the key. */
function readFolderInput(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") throw new Error("folder must be a string or null.");
  if (value.trim().length === 0) return null;
  try {
    return parsePathFolder(value, "folder");
  } catch (error) {
    if (error instanceof DomainValidationError) {
      throw new Error(error.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; "));
    }
    throw error;
  }
}

function preferenceModel(preferences: ArchitectPreferences | undefined): ArchitectModelConfig | null {
  if (!preferences || preferences.followHostSlot || !preferences.model) return null;
  return {
    provider: preferences.model.provider,
    id: preferences.model.id,
    ...(preferences.thinkingLevel === undefined
      ? {}
      : { thinkingLevel: preferences.thinkingLevel }),
  };
}

function summarize(path: LearningPath): PathSummary {
  const nodes = orderedNodes(path);
  const nodeStates: Record<PathNode["progression"], number> = {
    unstarted: 0,
    in_progress: 0,
    consolidated: 0,
  };
  let pendingPivotCount = 0;
  let unresolvedErrorCount = 0;
  for (const node of nodes) {
    nodeStates[node.progression] += 1;
    pendingPivotCount += node.pivotSuggestions.filter((pivot) => pivot.status === "pending").length;
    unresolvedErrorCount += node.errors.filter((error) => !error.resolved).length;
  }
  const spine = path.sourceSpine;
  const sourceTitles =
    spine.mode === "canonical"
      ? spine.references.map((reference) => reference.title)
      : spine.sources.map((source) => source.name);
  return {
    id: path.id,
    title: path.title,
    goal: path.goal,
    updatedAt: path.updatedAt,
    moduleCount: path.modules.length,
    nodeCount: nodes.length,
    sourceMode: spine.mode,
    sourceTitles,
    nodeStates,
    pendingPivotCount,
    unresolvedErrorCount,
    tags: path.tags ?? [],
    folder: path.folder ?? null,
    architectChatId: path.architectChatId ?? null,
  };
}

function sameModel(a: ArchitectModelConfig, b: ArchitectModelConfig): boolean {
  return a.provider === b.provider && a.id === b.id && a.thinkingLevel === b.thinkingLevel;
}

/** Native chat kinds are `teach`/`practice`; plugin links say `teaching`/`practice`. */
function nativeKind(record: { readonly kind?: "teach" | "practice" }): ChildSessionKind {
  return record.kind === "practice" ? "practice" : "teaching";
}

/** A deleted native chat reads as `null`; invalid ids are treated as missing. */
function nativeSession(ctx: PluginBackendContext, chatId: string) {
  try {
    return ctx.learning.getSession(chatId);
  } catch {
    return null;
  }
}

/** The OS file-manager command per platform; every other platform falls back
 * to the freedesktop opener. Exported for documentation and tests. */
const PLATFORM_FILE_MANAGERS: Readonly<Partial<Record<NodeJS.Platform, string>>> = {
  darwin: "open",
  win32: "explorer",
};
const FALLBACK_FILE_MANAGER = "xdg-open";

/** Reveal one directory in the host OS's file manager. The child is detached
 * and unref'd so the backend never waits on a GUI window; a missing opener
 * rejects so the frontend can surface the failure. */
export async function revealInFileManager(directory: string): Promise<void> {
  const command = PLATFORM_FILE_MANAGERS[process.platform] ?? FALLBACK_FILE_MANAGER;
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, [directory], { detached: true, stdio: "ignore" });
    child.once("error", (problem) => {
      reject(
        new Error(
          `Could not open the file manager (${command}): ${
            problem instanceof Error ? problem.message : String(problem)
          }`,
        ),
      );
    });
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

/** The OS opener per platform for handing one file to the learner's chosen
 * application. Windows shows its native "How do you want to open this file?"
 * chooser (OpenAs_RunDLL) so the learner always picks the application; macOS
 * and the freedesktop fallback open the registered default and the OS itself
 * prompts for an application wherever none is registered. Exported for
 * documentation and tests. */
const PLATFORM_OPENERS: Readonly<
  Partial<Record<NodeJS.Platform, { readonly command: string; readonly args: readonly string[] }>>
> = {
  darwin: { command: "open", args: [] },
  win32: { command: "rundll32", args: ["shell32.dll,OpenAs_RunDLL"] },
};
const FALLBACK_OPENER = { command: "xdg-open", args: [] } as const;

/** Hand one file to the OS, which opens it in an application of the learner's
 * choosing (prompting for one where no default is registered). The child is
 * detached and unref'd so the backend never waits on a GUI window; a missing
 * opener rejects so the frontend can surface the failure. */
export async function openWithApplicationChooser(file: string): Promise<void> {
  const opener = PLATFORM_OPENERS[process.platform] ?? FALLBACK_OPENER;
  await new Promise<void>((resolve, reject) => {
    const child = spawn(opener.command, [...opener.args, file], { detached: true, stdio: "ignore" });
    child.once("error", (problem) => {
      reject(
        new Error(
          `Could not open the file in an editor (${opener.command}): ${
            problem instanceof Error ? problem.message : String(problem)
          }`,
        ),
      );
    });
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

/** One live Architect run: the conversation identity tools attribute work to,
 * and the token that alone may release it. The host gives managed-agent tools
 * no conversation identity, so this lease is that identity. */
interface ArchitectLease {
  readonly token: number;
  readonly conversationId: string;
  readonly definitionId: string;
  readonly requestId: string;
  phase: "accepting" | "running";
}

/** Single-flight Architect run lease.
 *
 * Exactly one lease is live at a time. A send reserves it synchronously before
 * attaching sources or handing the request to the host, and only the reserving
 * call (by token) may promote or release it. A subscribing snapshot can release
 * an accepted run, but never a lease that is still accepting: the first
 * snapshot of a restored conversation describes the past, not this request.
 */
class ArchitectRunGate {
  private lease: ArchitectLease | null = null;
  private lastToken = 0;

  /** The live lease, or null when no Architect run holds one. */
  current(): ArchitectLease | null {
    return this.lease;
  }

  /** Take the single run slot; null when another lease is already live. */
  reserve(conversationId: string, definitionId: string, requestId: string): ArchitectLease | null {
    if (this.lease !== null) return null;
    this.lastToken += 1;
    const lease: ArchitectLease = {
      token: this.lastToken,
      conversationId,
      definitionId,
      requestId,
      phase: "accepting",
    };
    this.lease = lease;
    return lease;
  }

  /** The host accepted the reserved request; snapshots may now release it. */
  accept(lease: ArchitectLease): void {
    if (this.lease?.token === lease.token) this.lease.phase = "running";
  }

  /** Release only the lease this token owns; stale or foreign tokens are no-ops. */
  release(lease: ArchitectLease | null): void {
    if (lease !== null && this.lease?.token === lease.token) this.lease = null;
  }

  /** The conversation a definition's tools may attribute work to. A merely
   * created, selected or idle conversation is never returned. */
  conversationFor(definitionId: string): string | null {
    return this.lease?.definitionId === definitionId ? this.lease.conversationId : null;
  }
}

/** Optional activation seams, so tests never spawn a real GUI process. */
export interface BackendActivationOptions {
  /** Replace the OS file-manager opener behind workspace.openDirectory. */
  readonly openInFileManager?: (directory: string) => Promise<void>;
  /** Replace the OS application opener behind workspace.openItem. */
  readonly openWithApplicationChooser?: (file: string) => Promise<void>;
}

export function activate(ctx: PluginBackendContext, options: BackendActivationOptions = {}): void {
  const openInFileManager = options.openInFileManager ?? revealInFileManager;
  const openInApplication = options.openWithApplicationChooser ?? openWithApplicationChooser;
  const store: LearningPathStore = openLearningPathStore(ctx.dataDirectory);
  const disposers: (() => void)[] = [];
  const watchers = new Map<string, () => void>();
  const notificationKeys = new Map<string, string>();
  const progressTimers = new Map<string, ReturnType<typeof setTimeout>>();
  // Latest snapshot per watched conversation, so progress reads need no history copy.
  const latestSnapshots = new Map<string, PluginAgentSnapshot>();
  // Opt-in, metadata-only diagnostics; never log prompts, source text or reasoning.
  const debug = (event: string, detail: Record<string, unknown>): void => {
    if (process.env.LEARNING_PATH_DEBUG === "1") console.debug("[learning-path]", event, detail);
  };
  const createRequests = new Map<string, string>();
  let architect: ArchitectRegistration | null = null;
  let unregisterChatArchitect: (() => void) | null = null;
  // A settings model change saved while an Architect conversation was running;
  // applied once no Architect conversation is running.
  let pendingModel: ArchitectModelConfig | null = null;
  // The single Architect run lease: the only source of tool conversation identity.
  const runGate = new ArchitectRunGate();
  let disposed = false;

  const emit = <Topic extends keyof NotificationPayloads>(topic: Topic, data: NotificationPayloads[Topic]): void => {
    if (ctx.signal.aborted || disposed) return;
    ctx.events.emit(topic, data);
  };

  const cleanup = (): void => {
    if (disposed) return;
    disposed = true;
    for (const timer of progressTimers.values()) clearTimeout(timer);
    progressTimers.clear();
    for (const unsubscribe of watchers.values()) unsubscribe();
    watchers.clear();
    latestSnapshots.clear();
    architect?.unregister();
    architect = null;
    unregisterChatArchitect?.();
    unregisterChatArchitect = null;
    for (const dispose of disposers.reverse()) dispose();
  };
  ctx.cleanup(cleanup);

  // Native child-session tools and conditional instructions. Registered for
  // prober/teacher/practice; the per-turn factory returns [] for unlinked chats.
  const nativeBridge = registerNativeBridge(ctx, {
    store,
    onPathChanged: (path, detail) =>
      emit(EVENT_PATHS_CHANGED, { id: path.id, ...detail, updatedAt: path.updatedAt }),
  });
  disposers.push(nativeBridge.dispose);

  const cancelRuns = (): void => {
    const ids = new Set(watchers.keys());
    const lease = runGate.current();
    if (lease !== null) ids.add(lease.conversationId);
    for (const id of ids) {
      try {
        ctx.agents.abort(id);
      } catch {
        // Unknown/removed conversations cannot run; nothing to cancel.
      }
    }
  };
  ctx.signal.addEventListener("abort", cancelRuns, { once: true });
  ctx.cleanup(() => ctx.signal.removeEventListener("abort", cancelRuns));

  const releaseChatArchitect = (): void => {
    unregisterChatArchitect?.();
    unregisterChatArchitect = null;
  };

  const registerChatArchitect = (model: ArchitectModelConfig): void => {
    unregisterChatArchitect ??= ctx.agents.register(buildArchitectDefinition(ctx, model, {
      store, activeChatId: () => runGate.conversationFor(CHAT_PATH_ARCHITECT_ID),
    }, true));
  };

  const registerModel = (model: ArchitectModelConfig): void => {
    pendingModel = null;
    architect?.unregister();
    architect = null;
    releaseChatArchitect();
    const registration = registerArchitect(ctx, model, {
      store,
      activeChatId: () => runGate.conversationFor(ARCHITECT_DEFINITION_ID),
      onPathSaved: (path, created) =>
        emit(EVENT_PATHS_CHANGED, { id: path.id, created, updatedAt: path.updatedAt }),
    });
    try {
      if (ctx.agents.list().some((chat) => chat.definitionId === CHAT_PATH_ARCHITECT_ID)) registerChatArchitect(model);
      const saved = store.architectModel();
      if (!saved || !sameModel(saved, model)) store.saveArchitectModel(model);
    } catch (error) {
      registration.unregister();
      releaseChatArchitect();
      throw error;
    }
    architect = registration;
  };

  // The host binds a model to the definition, not to a conversation, so every
  // Architect conversation shares one model. Re-registering cancels active runs,
  // so a model switch is refused while any Architect conversation is running.
  const runningArchitectConversation = (): string | null => {
    const lease = runGate.current();
    if (lease !== null) return lease.conversationId;
    try {
      return ctx.agents
        .list()
        .find((record) => (record.definitionId === ARCHITECT_DEFINITION_ID || record.definitionId === CHAT_PATH_ARCHITECT_ID) && record.status === "running")
        ?.id ?? null;
    } catch {
      return null;
    }
  };

  const ensureRegistered = (model: ArchitectModelConfig): void => {
    if (architect && sameModel(architect.definition.model, model)) return;
    if (architect && runningArchitectConversation()) {
      throw new Error(
        "An Architect conversation is still running. Stop it or wait for it to finish before " +
          "switching the Architect model; all Architect conversations share one model.",
      );
    }
    registerModel(model);
  };

  // Settings never cancel a run: a model change waits until no Architect
  // conversation is running. Returns whether the change was deferred.
  const applySettingsModel = (model: ArchitectModelConfig): boolean => {
    if (architect && sameModel(architect.definition.model, model)) {
      pendingModel = null;
      return false;
    }
    if (architect && runningArchitectConversation()) {
      pendingModel = model;
      debug("architect.model.deferred", { provider: model.provider, id: model.id });
      return true;
    }
    registerModel(model);
    return false;
  };

  const applyPendingModel = (): void => {
    if (!pendingModel || disposed || ctx.signal.aborted || runningArchitectConversation()) return;
    const model = pendingModel;
    try {
      registerModel(model);
      debug("architect.model.applied", { provider: model.provider, id: model.id });
    } catch (error) {
      // Keep the current registration; the next create re-resolves the preference.
      pendingModel = null;
      debug("architect.model.failed", { message: error instanceof Error ? error.message : String(error) });
    }
  };

  const watch = (id: string): void => {
    if (watchers.has(id)) return;
    const onChange = (snapshot: PluginAgentSnapshot): void => {
      latestSnapshots.set(id, snapshot);
      // A terminal snapshot releases an accepted run, never an accepting one:
      // the first snapshot of a restored conversation can be stale and idle.
      const lease = runGate.current();
      if (lease !== null && lease.conversationId === id && lease.phase === "running" && snapshot.status !== "running") {
        runGate.release(lease);
      }
      // Transition updates are immediate; stream updates are sampled so the view
      // can fetch evolving reasoning/text without a request per token. The view
      // reads those ticks through architect.progress, which omits the history.
      const key = `${snapshot.status}:${snapshot.messages.length}:${snapshot.partial ? "1" : "0"}`;
      const changed = notificationKeys.get(id) !== key;
      notificationKeys.set(id, key);
      const notify = () => {
        progressTimers.delete(id);
        emit(EVENT_ARCHITECT_CHANGED, {
          id: snapshot.id, kind: "state", status: snapshot.status,
          messageCount: snapshot.messages.length, partial: Boolean(snapshot.partial),
          updatedAt: snapshot.updatedAt,
        });
      };
      if (changed) {
        const timer = progressTimers.get(id);
        if (timer) clearTimeout(timer);
        notify();
        if (snapshot.status !== "running") applyPendingModel();
        debug("architect.state", { id, status: snapshot.status, messages: snapshot.messages.length, partial: Boolean(snapshot.partial) });
      } else if (snapshot.partial && !progressTimers.has(id)) {
        progressTimers.set(id, setTimeout(notify, 300));
      }
    };
    watchers.set(id, ctx.agents.subscribe(id, onChange));
  };

  const assertModelAvailable = (catalog: ModelCatalogResponse, choice: ArchitectModelConfig): void => {
    const entry = catalog.models.find(
      (candidate) => candidate.provider === choice.provider && candidate.id === choice.id,
    );
    if (!entry) {
      throw new Error(
        `Model ${choice.provider}:${choice.id} is not available in your configured connections.`,
      );
    }
    if (choice.thinkingLevel && !entry.supportedLevels.includes(choice.thinkingLevel)) {
      throw new Error(
        `Model ${choice.provider}:${choice.id} does not support thinking level ${choice.thinkingLevel}.`,
      );
    }
  };

  const resolveModel = async (input: unknown): Promise<ArchitectModelConfig> => {
    if (ctx.signal.aborted) throw new Error("The Learning Path plugin is shutting down.");
    const catalog: ModelCatalogResponse = await ctx.inference.catalog();
    if (ctx.signal.aborted) throw new Error("The Learning Path plugin is shutting down.");

    const preferences = store.settings().architect;
    let choice: ArchitectModelConfig;
    if (input !== undefined && input !== null) {
      choice = readArchitectModel(input);
    } else if (preferences && !preferences.followHostSlot && preferences.model) {
      // An explicit plugin override wins over a model saved by an older activation.
      choice = preferenceModel(preferences) as ArchitectModelConfig;
    } else if (preferences?.followHostSlot || preferences === undefined) {
      const slot = catalog.slots.strong;
      if (slot) {
        choice = {
          provider: slot.model.provider,
          id: slot.model.id,
          ...(slot.thinkingLevel === undefined ? {} : { thinkingLevel: slot.thinkingLevel }),
        };
      } else if (catalog.defaults) {
        choice = {
          provider: catalog.defaults.model.provider,
          id: catalog.defaults.model.id,
          ...(catalog.defaults.thinkingLevel === undefined
            ? {}
            : { thinkingLevel: catalog.defaults.thinkingLevel }),
        };
      } else {
        const saved = store.architectModel();
        if (!saved) {
          throw new Error(
            "No Architect model is configured. Choose a model from your configured connections.",
          );
        }
        choice = saved;
      }
    } else {
      const saved = store.architectModel();
      if (!saved) {
        throw new Error(
          "No Architect model is configured. Choose a model from your configured connections.",
        );
      }
      choice = saved;
    }

    assertModelAvailable(catalog, choice);
    return choice;
  };

  const handle = (name: string, handler: (input: unknown) => unknown | Promise<unknown>): void => {
    disposers.push(ctx.handle(name, handler));
  };

  handle("paths.status", () => ({
    id: ctx.manifest.id,
    version: ctx.manifest.version,
    active: !ctx.signal.aborted,
  }));

  handle("paths.list", () => ({ paths: store.paths().map(summarize) }));

  handle("paths.get", (input) => {
    const id = readText(object(input, "paths.get").id, "id", { max: 128 });
    return { path: store.path(id) };
  });

  handle("paths.export", (input) => {
    if (ctx.signal.aborted) throw new Error("The Learning Path plugin is shutting down.");
    const value = object(input, "paths.export");
    const rawId = value.pathId ?? value.id;
    const pathId = readText(rawId, "pathId", { max: 128 });
    if (value.format !== "json" && value.format !== "markdown") {
      throw new Error('format must be "json" or "markdown".');
    }
    const path = store.path(pathId);
    if (!path) throw new Error(`Unknown path: ${pathId}`);
    // The Workspace rides along on Markdown exports; notes are carried verbatim.
    const workspace = store.workspace(pathId);
    const workspaceItems = (workspace?.items ?? []).map((item) => ({
      item,
      content: store.readWorkspaceItemContent(pathId, item.id),
    }));
    return exportLearningPath(path, value.format, store.settings(), workspaceItems);
  });

  // ---- Settings -----------------------------------------------------------

  handle("settings.get", () => ({ settings: store.settings() }));

  handle("settings.save", async (input) => {
    if (ctx.signal.aborted) throw new Error("The Learning Path plugin is shutting down.");
    // Validate the whole record before anything is written.
    const requested = parsePluginSettings(input);
    const preference = preferenceModel(requested.architect);
    if (preference) {
      const catalog = await ctx.inference.catalog();
      if (ctx.signal.aborted) throw new Error("The Learning Path plugin is shutting down.");
      assertModelAvailable(catalog, preference);
    }
    const saved = store.saveSettings(requested);
    nativeBridge.refreshGraphInstructions();
    const override = preferenceModel(saved.architect);
    if (override) {
      const modelPending = applySettingsModel(override);
      emit(EVENT_SETTINGS_CHANGED, { settings: saved, modelPending });
      return { settings: saved, modelPending };
    }
    // Following the host slot: the next conversation re-resolves the model.
    pendingModel = null;
    emit(EVENT_SETTINGS_CHANGED, { settings: saved, modelPending: false });
    return { settings: saved, modelPending: false };
  });

  // Manual inspector edits. The Architect remains the only author of new paths;
  // this narrow write lets the learner record progression and an artifact choice.
  handle("paths.updateNode", (input) => {
    if (ctx.signal.aborted) throw new Error("The Learning Path plugin is shutting down.");
    const value = object(input, "paths.updateNode");
    const pathId = readText(value.pathId, "pathId", { max: 128 });
    const nodeId = readText(value.nodeId, "nodeId", { max: 128 });
    const hasProgression = value.progression !== undefined;
    const hasArtifact = Object.prototype.hasOwnProperty.call(value, "artifactType");
    if (!hasProgression && !hasArtifact) {
      throw new Error("paths.updateNode needs progression or artifactType.");
    }

    let progression: PathNode["progression"] | undefined;
    if (hasProgression) {
      if (
        typeof value.progression !== "string" ||
        !(PROGRESSION_STATES as readonly string[]).includes(value.progression)
      ) {
        throw new Error(`progression must be one of: ${PROGRESSION_STATES.join(", ")}.`);
      }
      progression = value.progression as PathNode["progression"];
    }

    const path = store.path(pathId);
    if (!path) throw new Error(`Unknown path: ${pathId}`);

    const existing = findNodeById(path, nodeId);
    if (!existing) throw new Error(`Unknown node: ${nodeId}`);

    let artifactConfig: ArtifactConfig | null | undefined;
    if (hasArtifact) {
      if (value.artifactType === null) {
        artifactConfig = null;
      } else {
        if (
          typeof value.artifactType !== "string" ||
          !(ARTIFACT_TYPES as readonly string[]).includes(value.artifactType)
        ) {
          throw new Error(
            `artifactType must be null or one of: ${ARTIFACT_TYPES.join(", ")}.`,
          );
        }
        artifactConfig =
          existing.artifactConfig?.type === value.artifactType
            ? existing.artifactConfig
            : { type: value.artifactType as ArtifactConfig["type"] };
      }
    }

    const updated = replaceNode(
      path,
      nodeId,
      (node) => ({
        ...node,
        ...(progression === undefined ? {} : { progression }),
        ...(artifactConfig === undefined ? {} : { artifactConfig }),
      }),
      new Date().toISOString(),
    );
    const saved = store.savePath(updated);
    emit(EVENT_PATHS_CHANGED, {
      id: saved.id,
      nodeId,
      updatedAt: saved.updatedAt,
    });
    return { path: saved };
  });

  // ---- Learner grouping metadata ------------------------------------------

  // Tags are learner-owned filing (an exam, a field, a project). The Architect
  // has no tool that writes them, and grouping stays topical, never temporal.
  handle("paths.updateMeta", (input) => {
    if (ctx.signal.aborted) throw new Error("The Learning Path plugin is shutting down.");
    const value = object(input, "paths.updateMeta");
    const pathId = readText(value.pathId, "pathId", { max: 128 });
    const tags = readTagsInput(value.tags);
    const folder = readFolderInput(value.folder);
    const path = store.path(pathId);
    if (!path) throw new Error(`Unknown path: ${pathId}`);
    const nextFolder = folder === undefined ? path.folder : (folder ?? undefined);
    const { tags: _previous, folder: _previousFolder, ...withoutFiling } = path;
    const saved = store.savePath({
      ...withoutFiling,
      updatedAt: new Date().toISOString(),
      ...(tags.length === 0 ? {} : { tags }),
      ...(nextFolder === undefined ? {} : { folder: nextFolder }),
    });
    emit(EVENT_PATHS_CHANGED, {
      id: saved.id,
      updatedAt: saved.updatedAt,
    });
    return { path: saved };
  });

  // ---- Error Ledger and advisory pivots -----------------------------------

  handle("errors.update", (input) => {
    if (ctx.signal.aborted) throw new Error("The Learning Path plugin is shutting down.");
    const value = object(input, "errors.update");
    const pathId = readText(value.pathId, "pathId", { max: 128 });
    const nodeId = readText(value.nodeId, "nodeId", { max: 128 });
    const errorId = readText(value.errorId, "errorId", { max: 128 });
    const hasResolved = value.resolved !== undefined;
    const hasNotes = Object.prototype.hasOwnProperty.call(value, "notes");
    if (!hasResolved && !hasNotes) throw new Error("errors.update needs resolved or notes.");

    const resolved = hasResolved ? readBoolean(value.resolved, "resolved") : undefined;
    let notes: string | null | undefined;
    if (hasNotes) {
      if (value.notes === null) {
        notes = null;
      } else {
        if (typeof value.notes !== "string") throw new Error("notes must be a string or null.");
        const trimmed = value.notes.trim();
        if (trimmed.length === 0) throw new Error("notes must not be blank.");
        if (trimmed.length > 2000) throw new Error("notes must be at most 2000 characters.");
        notes = trimmed;
      }
    }

    const path = store.path(pathId);
    if (!path) throw new Error(`Unknown path: ${pathId}`);
    const now = new Date().toISOString();
    const saved = store.savePath(
      updateErrorEntry(
        path,
        nodeId,
        errorId,
        {
          ...(resolved === undefined ? {} : { resolved }),
          ...(notes === undefined ? {} : { notes }),
        },
        now,
      ),
    );
    const entry = saved.modules
      .flatMap((module) => module.nodes)
      .find((node) => node.id === nodeId)
      ?.errors.find((candidate) => candidate.id === errorId);
    emit(EVENT_PATHS_CHANGED, { id: saved.id, nodeId, errorId, updatedAt: saved.updatedAt });
    return { path: saved, error: entry ?? null };
  });

  handle("pivots.resolve", (input) => {
    if (ctx.signal.aborted) throw new Error("The Learning Path plugin is shutting down.");
    const value = object(input, "pivots.resolve");
    const pathId = readText(value.pathId, "pathId", { max: 128 });
    const nodeId = readText(value.nodeId, "nodeId", { max: 128 });
    const pivotId = readText(value.pivotId, "pivotId", { max: 128 });
    const action = readPivotAction(value.action);
    const path = store.path(pathId);
    if (!path) throw new Error(`Unknown path: ${pathId}`);

    const now = new Date().toISOString();
    const resolution = resolvePivotSuggestion(
      path,
      nodeId,
      pivotId,
      action,
      now,
      randomUUID(),
    );
    if (!resolution.changed) {
      return {
        path,
        pivot: resolution.pivot,
        insertedNode: resolution.insertedNode,
        changed: false,
      };
    }
    const saved = store.savePath(resolution.path);
    emit(EVENT_PATHS_CHANGED, { id: saved.id, nodeId, pivotId, updatedAt: saved.updatedAt });
    return {
      path: saved,
      pivot: resolution.pivot,
      insertedNode: resolution.insertedNode,
      changed: true,
    };
  });

  // Path deletion touches only plugin-owned records and converted uploads no
  // longer referenced. Native chats and Knowledge Graph records stay host-owned.
  // Retention contract: a source is retained while any other path references
  // it or any conversation other than the deleted path's own still attaches it
  // explicitly; deleting a path never strips another conversation's
  // attachment. The one cleanup kept from the pre-scoping behaviour is scoped
  // to the deleted path's own conversation: when nothing else references the
  // source, that conversation's attachment is pruned along with the file.
  handle("paths.delete", (input) => {
    if (ctx.signal.aborted) throw new Error("The Learning Path plugin is shutting down.");
    const pathId = readText(object(input, "paths.delete").pathId, "pathId", { max: 128 });
    const path = store.path(pathId);
    if (!path) {
      return {
        deleted: false,
        pathId,
        removedSources: [] as string[],
        retainedSources: [] as string[],
        preservedChats: 0,
        knowledgeGraphRecordsChanged: 0,
      };
    }

    const sourceIds = pathSourceIds(path, store.workspace(pathId));
    const ownConversation = path.architectChatId ?? null;
    const chatIds = new Set(orderedNodes(path).flatMap((node) => node.childSessions.map((link) => link.chatId)));
    const stillReferenced = new Set<string>();
    const attachedElsewhere = new Set<string>();
    // Read references before deleting anything: an unreadable workspace is
    // not evidence that its sources are unreferenced.
    if (sourceIds.size > 0) {
      for (const other of store.paths()) {
        if (other.id === pathId) continue;
        for (const sourceId of pathSourceIds(other, store.workspace(other.id))) stillReferenced.add(sourceId);
      }
      for (const sourceId of sourceIds) {
        if (stillReferenced.has(sourceId)) continue;
        if (store.sourceConversationReferences(sourceId).some((id) => id !== ownConversation)) {
          attachedElsewhere.add(sourceId);
        }
      }
    }
    const deleted = store.deletePath(pathId);
    const removedSources: string[] = [];
    const retainedSources: string[] = [];
    for (const sourceId of sourceIds) {
      if (stillReferenced.has(sourceId) || attachedElsewhere.has(sourceId)) {
        retainedSources.push(sourceId);
        continue;
      }
      if (ownConversation !== null) store.detachConversationSource(ownConversation, sourceId);
      store.removeSource(sourceId);
      removedSources.push(sourceId);
    }

    if (deleted) emit(EVENT_PATHS_CHANGED, { id: pathId, deleted: true });
    return {
      deleted,
      pathId,
      removedSources,
      retainedSources,
      preservedChats: chatIds.size,
      knowledgeGraphRecordsChanged: 0,
    };
  });

  handle("sources.list", (input) => {
    const value = input === undefined ? {} : object(input, "sources.list");
    if (value.conversationId !== undefined) {
      const conversationId = readText(value.conversationId, "conversationId", { max: 128 });
      return { sources: architectAccess(store, conversationId).listed };
    }
    return { sources: store.sources() };
  });
  handle("sources.save", (input) => {
    if (ctx.signal.aborted) throw new Error("The Learning Path plugin is shutting down.");
    const value = object(input, "sources.save");
    const name = readText(value.name, "name", { max: 300, trim: true });
    const markdown = readText(value.markdown, "markdown", { max: MAX_SOURCE_BYTES });
    const conversationId =
      value.conversationId === undefined
        ? null
        : readText(value.conversationId, "conversationId", { max: 128 });
    if (conversationId) ctx.agents.get(conversationId);
    const saved = store.saveSource({ name, markdown });
    if (conversationId) {
      store.attachConversationSources(conversationId, [saved.reference.sourceId]);
    }
    emit(EVENT_SOURCES_CHANGED, {
      sourceId: saved.reference.sourceId,
      deduplicated: saved.deduplicated,
      ...(conversationId === null ? {} : { conversationId }),
    });
    return {
      ...saved,
      ...(conversationId === null
        ? {}
        : { conversationSources: architectAccess(store, conversationId).listed }),
    };
  });

  // ---- Workspace (learner-owned material) ---------------------------------

  // Learner items are created, edited, linked and deleted only through these
  // frontend RPCs: no agent tool ever writes a learner workspace item. The
  // manifest is the index; files under workspaces/<pathId>/files/ are the truth.
  handle("workspace.list", (input) => {
    const pathId = readText(object(input, "workspace.list").pathId, "pathId", { max: 128 });
    if (!store.path(pathId)) throw new Error(`Unknown path: ${pathId}`);
    return { workspace: store.workspace(pathId) };
  });

  // Bidirectional sync: files are the truth. The manifest re-hydrates from
  // the content files — an external edit to a file's frontmatter or body wins,
  // and a file the learner added outside the harness materializes as an
  // item. The hub calls this on every refresh, so the ledger reflects the
  // learner's editor the next time anyone looks; the change notification lets
  // any other open window refetch too.
  handle("workspace.resync", (input) => {
    if (ctx.signal.aborted) throw new Error("The Learning Path plugin is shutting down.");
    const value = object(input, "workspace.resync");
    const pathId = readText(value.pathId, "pathId", { max: 128 });
    if (!store.path(pathId)) throw new Error(`Unknown path: ${pathId}`);
    const { changed } = store.syncWorkspaceFromFiles(pathId);
    if (changed) emit(EVENT_WORKSPACE_CHANGED, { pathId });
    return { workspace: store.workspace(pathId), changed };
  });

  handle("workspace.saveNote", (input) => {
    if (ctx.signal.aborted) throw new Error("The Learning Path plugin is shutting down.");
    const value = object(input, "workspace.saveNote");
    const pathId = readText(value.pathId, "pathId", { max: 128 });
    if (!store.path(pathId)) throw new Error(`Unknown path: ${pathId}`);
    const title = readText(value.title, "title", {
      max: MAX_WORKSPACE_ITEM_TITLE_LENGTH,
      trim: true,
    });
    // Verbatim: never trimmed, normalized or converted. The learner's editor is
    // the source of truth for their own writing; the workspace stores it as-is.
    // The bound counts characters here; the store enforces the byte cap.
    const markdown = readText(value.markdown, "markdown", { max: MAX_WORKSPACE_NOTE_BYTES });
    if (markdown.trim().length === 0) throw new Error("markdown must not be blank.");
    const caption =
      value.caption === undefined
        ? undefined
        : readText(value.caption, "caption", { max: 2000, trim: true });
    const nodeId = value.nodeId === undefined ? undefined : readText(value.nodeId, "nodeId", { max: 128 });
    const rel = value.rel === undefined ? "informs" : readLinkRel(value.rel);
    // The pop-out pane files a note against several nodes at once: an explicit
    // links array wins when present; nodeId/rel stay the single-node shorthand.
    // The store validates every link against real node ids on write.
    if (value.links !== undefined && !Array.isArray(value.links)) {
      throw new Error("links must be an array.");
    }
    const links = value.links === undefined
      ? nodeId === undefined
        ? []
        : [{ to: nodeId, rel }]
      : value.links;
    const item = store.saveWorkspaceItem(
      pathId,
      {
        kind: "note",
        title,
        addedBy: "learner",
        links,
        ...(caption === undefined ? {} : { caption }),
      },
      markdown,
    );
    emit(EVENT_WORKSPACE_CHANGED, { pathId, itemId: item.id });
    return { item };
  });

  // Generalized uploads (phase 4): one converted document is filed as a
  // node-linked source item in one learner write. sources/ stays the single
  // global store — the manifest entry references the sourceId and never copies
  // content — so hash deduplication and the Architect's chunk tools keep working
  // unchanged. A document already filed under this path returns its item
  // unchanged; link edits go through workspace.updateItemMeta.
  handle("workspace.saveSource", (input) => {
    if (ctx.signal.aborted) throw new Error("The Learning Path plugin is shutting down.");
    const value = object(input, "workspace.saveSource");
    const pathId = readText(value.pathId, "pathId", { max: 128 });
    if (!store.path(pathId)) throw new Error(`Unknown path: ${pathId}`);
    const name = readText(value.name, "name", { max: 300, trim: true });
    const markdown = readText(value.markdown, "markdown", { max: MAX_SOURCE_BYTES });
    // The title defaults to the document name; a manifest title is capped shorter
    // than a source name, so an unsupplied long name is truncated once here.
    const title = value.title === undefined
      ? name.slice(0, MAX_WORKSPACE_ITEM_TITLE_LENGTH)
      : readText(value.title, "title", { max: MAX_WORKSPACE_ITEM_TITLE_LENGTH, trim: true });
    const caption =
      value.caption === undefined
        ? undefined
        : readText(value.caption, "caption", { max: 2000, trim: true });
    if (value.links !== undefined && !Array.isArray(value.links)) {
      throw new Error("links must be an array.");
    }
    const links = (value.links ?? []) as readonly WorkspaceItemLink[];
    const filed = fileWorkspaceSource(store, pathId, {
      name,
      markdown,
      title,
      ...(caption === undefined ? {} : { caption }),
      links,
    }, "learner");
    if (filed.alreadyFiled) {
      if (filed.linkAdded) emit(EVENT_WORKSPACE_CHANGED, { pathId, itemId: filed.item.id });
      return {
        item: filed.item,
        reference: filed.reference,
        deduplicated: true,
        alreadyFiled: true,
        linkAdded: filed.linkAdded,
      };
    }
    if (!filed.deduplicated) {
      emit(EVENT_SOURCES_CHANGED, { sourceId: filed.reference.sourceId, deduplicated: false });
    }
    emit(EVENT_WORKSPACE_CHANGED, { pathId, itemId: filed.item.id });
    return { item: filed.item, reference: filed.reference, deduplicated: filed.deduplicated, alreadyFiled: false };
  });

  // The Architect proposes workspace material but never files it: this approves
  // one exact committed proposal after re-validating it against live state.
  // An approval is remembered per conversation and tool call id, so a
  // re-approval can never undo the learner's later edits. Within one proposal
  // identical Markdown is one source, and a link-only addition is reported as
  // linked rather than filed.
  handle("workspace.approveProposal", (input) => {
    const value = object(input, "workspace.approveProposal");
    const id = readText(value.id, "id", { max: 128 });
    const toolCallId = readText(value.toolCallId, "toolCallId", { max: 256 });
    const review = reviewableWorkspaceProposal(ctx.agents.get(id));
    if (review?.toolCallId !== toolCallId) {
      throw new Error("No current workspace proposal matches that approval.");
    }
    if (store.isProposalApproved(id, toolCallId)) {
      throw new Error("This proposal was already approved.");
    }
    if (ctx.signal.aborted) throw new Error("The Learning Path plugin is shutting down.");
    const proposal = review.proposal;
    // Re-authorize at approval time against persisted state: the staging-time
    // checks are never trusted, exactly like the path approval.
    const path = store.path(proposal.pathId);
    if (
      !path ||
      !architectAccess(store, id).ownedPaths.some((owned) => owned.id === proposal.pathId)
    ) {
      throw new Error(
        "This workspace proposal's learning path is no longer owned by the Architect conversation. Ask the Architect for a new proposal.",
      );
    }
    const proposalIsStale = proposal.pathRevision !== undefined
      ? workspaceProposalRevision(path) !== proposal.pathRevision
      : path.updatedAt !== proposal.pathUpdatedAt;
    if (proposalIsStale) {
      throw new Error(
        "This workspace proposal is out of date: the learning path changed after it was proposed. Ask the Architect for a new proposal.",
      );
    }
    const nodeIds = new Set(path.modules.flatMap((module) => module.nodes.map((node) => node.id)));
    const missingNodes = [...new Set(
      proposal.items.flatMap((item) => item.nodeIds.filter((nodeId) => !nodeIds.has(nodeId))),
    )];
    if (missingNodes.length > 0) {
      throw new Error(
        `This workspace proposal links nodes that no longer exist: ${missingNodes.join(", ")}. Ask the Architect for a new proposal.`,
      );
    }

    // Preflight the whole batch against the manifest cap before any write:
    // count the items that would create a NEW manifest entry, with the same
    // source lookup filing uses (identical Markdown is one source).
    const manifestItems = store.workspace(path.id)?.items ?? [];
    const filedSourceIds = new Set(
      manifestItems
        .filter((item) => item.kind === "source" && item.sourceId !== undefined)
        .map((item) => item.sourceId!),
    );
    const knownSources = store.sources();
    const countedContents = new Set<string>();
    let adding = 0;
    for (const item of proposal.items) {
      const sha256 = createHash("sha256").update(item.markdown, "utf8").digest("hex");
      const byteSize = Buffer.byteLength(item.markdown, "utf8");
      const contentKey = `${sha256}:${byteSize}`;
      if (countedContents.has(contentKey)) continue;
      countedContents.add(contentKey);
      const existingSource = knownSources.find(
        (source) => source.sha256 === sha256 && source.byteSize === byteSize,
      );
      if (existingSource && filedSourceIds.has(existingSource.sourceId)) continue;
      adding++;
    }
    if (manifestItems.length + adding > MAX_WORKSPACE_ITEMS) {
      throw new Error(
        `The workspace holds ${manifestItems.length} of ${MAX_WORKSPACE_ITEMS} items; this batch adds ${adding}. Free space or file fewer items.`,
      );
    }

    let filed = 0;
    let linked = 0;
    let alreadyFiled = 0;
    const skipped: { title: string; reason: string }[] = [];
    const filedByContent = new Map<string, string>();
    let currentTitle = "";
    try {
      for (const item of proposal.items) {
        currentTitle = item.title;
        const contentKey = createHash("sha256").update(item.markdown, "utf8").digest("hex");
        const firstTitle = filedByContent.get(contentKey);
        if (firstTitle !== undefined) {
          skipped.push({
            title: item.title,
            reason: `Same Markdown as "${firstTitle}", which was filed once.`,
          });
          continue;
        }
        filedByContent.set(contentKey, item.title);
        const result = fileWorkspaceSource(store, path.id, {
          name: item.title,
          markdown: item.markdown,
          title: item.title,
          ...(item.caption === undefined ? {} : { caption: item.caption }),
          links: item.nodeIds.map((nodeId) => ({ to: nodeId, rel: DOCUMENT_LINK_REL })),
        }, `architect:${id}`);
        if (result.alreadyFiled && result.linkAdded) linked++;
        else if (result.alreadyFiled) alreadyFiled++;
        else filed++;
        if (!result.deduplicated) {
          emit(EVENT_SOURCES_CHANGED, { sourceId: result.reference.sourceId, deduplicated: false });
        }
      }
    } catch (error) {
      // Never leave the UI stale: announce whatever did land and report the
      // partial counts with the item that stopped the batch.
      if (filed + linked > 0) emit(EVENT_WORKSPACE_CHANGED, { pathId: path.id });
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Approval failed at "${currentTitle}": ${reason} Filed ${filed}, linked ${linked}, already filed ${alreadyFiled}.`,
      );
    }
    // Mark only after every write succeeded: a partial batch stays retryable.
    emit(EVENT_WORKSPACE_CHANGED, { pathId: path.id });
    store.markProposalApproved(id, toolCallId);
    return { workspace: store.workspace(path.id), filed, linked, alreadyFiled, skipped };
  });

  /** Bounded read: content files are capped at MAX_WORKSPACE_NOTE_BYTES on
   * write, source items reference the global sources store and carry no file. */
  handle("workspace.readItem", (input) => {
    const value = object(input, "workspace.readItem");
    const pathId = readText(value.pathId, "pathId", { max: 128 });
    if (!store.path(pathId)) throw new Error(`Unknown path: ${pathId}`);
    const itemId = readText(value.itemId, "itemId", { max: 128 });
    const item = store.workspace(pathId)?.items.find((candidate) => candidate.id === itemId) ?? null;
    if (!item) throw new Error(`Unknown workspace item: ${itemId}`);
    return { item, content: store.readWorkspaceItemContent(pathId, itemId) };
  });

  // Learner filing only: title, caption and link relations. Nothing here ever
  // touches progression, ordering or any scheduling semantics.
  handle("workspace.updateItemMeta", (input) => {
    if (ctx.signal.aborted) throw new Error("The Learning Path plugin is shutting down.");
    const value = object(input, "workspace.updateItemMeta");
    const pathId = readText(value.pathId, "pathId", { max: 128 });
    if (!store.path(pathId)) throw new Error(`Unknown path: ${pathId}`);
    const itemId = readText(value.itemId, "itemId", { max: 128 });
    const changes: { title?: string; caption?: string | null; links?: WorkspaceItem["links"] } = {};
    if (value.title !== undefined) {
      changes.title = readText(value.title, "title", {
        max: MAX_WORKSPACE_ITEM_TITLE_LENGTH,
        trim: true,
      });
    }
    if (value.caption !== undefined) {
      changes.caption =
        value.caption === null
          ? null
          : readText(value.caption, "caption", { max: 2000, trim: true });
    }
    if (value.links !== undefined) {
      if (!Array.isArray(value.links)) throw new Error("links must be an array.");
      changes.links = value.links;
    }
    if (Object.keys(changes).length === 0) {
      throw new Error("workspace.updateItemMeta needs title, caption or links.");
    }
    const item: WorkspaceItem = store.updateWorkspaceItemMeta(pathId, itemId, changes);
    emit(EVENT_WORKSPACE_CHANGED, { pathId, itemId });
    return { item };
  });

  handle("workspace.deleteItem", (input) => {
    if (ctx.signal.aborted) throw new Error("The Learning Path plugin is shutting down.");
    const value = object(input, "workspace.deleteItem");
    const pathId = readText(value.pathId, "pathId", { max: 128 });
    if (!store.path(pathId)) throw new Error(`Unknown path: ${pathId}`);
    const itemId = readText(value.itemId, "itemId", { max: 128 });
    const deleted = store.deleteWorkspaceItem(pathId, itemId);
    if (deleted) emit(EVENT_WORKSPACE_CHANGED, { pathId, itemId, deleted: true });
    return { deleted };
  });

  // Open the path's workspace folder in the host OS file manager. The folder
  // materializes on demand so an empty workspace opens too; the manifest and
  // content files stay learner material, never agent-visible data.
  handle("workspace.openDirectory", async (input) => {
    if (ctx.signal.aborted) throw new Error("The Learning Path plugin is shutting down.");
    const value = object(input, "workspace.openDirectory");
    const pathId = readText(value.pathId, "pathId", { max: 128 });
    if (!store.path(pathId)) throw new Error(`Unknown path: ${pathId}`);
    const directory = store.ensureWorkspaceDirectory(pathId);
    await openInFileManager(directory);
    return { directory };
  });

  // Hand one item's content file to the OS: the learner's chosen application
  // opens it (the OS prompts for one wherever no default is registered), and
  // whatever the editor writes back lands through workspace.resync. The file
  // keeps its frontmatter; sources carry no file of their own and are refused.
  handle("workspace.openItem", async (input) => {
    if (ctx.signal.aborted) throw new Error("The Learning Path plugin is shutting down.");
    const value = object(input, "workspace.openItem");
    const pathId = readText(value.pathId, "pathId", { max: 128 });
    if (!store.path(pathId)) throw new Error(`Unknown path: ${pathId}`);
    const itemId = readText(value.itemId, "itemId", { max: 128 });
    const file = store.workspaceItemFile(pathId, itemId);
    if (!file) {
      throw new Error(`The workspace item carries no content file to open: ${itemId}`);
    }
    await openInApplication(file);
    return { file };
  });

  // ---- Child sessions -----------------------------------------------------

  /** Build the opening prompt and title before a native chat is created. */
  handle("sessions.prepare", (input) => {
    if (ctx.signal.aborted) throw new Error("The Learning Path plugin is shutting down.");
    const value = object(input, "sessions.prepare");
    const pathId = readText(value.pathId, "pathId", { max: 128 });
    const nodeId = readText(value.nodeId, "nodeId", { max: 128 });
    const kind = readKind(value.kind);
    const path = store.path(pathId);
    if (!path) throw new Error(`Unknown path: ${pathId}`);
    const node = findNodeById(path, nodeId);
    if (!node) throw new Error(`Unknown node: ${nodeId}`);
    // This prompt is staged as a visible user message. Never read/pass graph
    // propositions here: private graph context is delivered by get_brief only.
    const brief = buildChildSessionBrief({
      path,
      nodeId,
      kind,
      settings: store.settings(),
      workspace: store.workspace(pathId),
    });
    return {
      pathId: path.id,
      pathTitle: path.title,
      nodeId: node.id,
      nodeTitle: node.title,
      kind,
      title: `${kind === "teaching" ? "Teaching" : "Practice"}: ${node.title}`,
      prompt: brief.text,
      watchpoints: brief.watchpoints.length,
    };
  });

  /** Link an existing native chat to one node; never creates or mutates the chat. */
  handle("sessions.link", (input) => {
    if (ctx.signal.aborted) throw new Error("The Learning Path plugin is shutting down.");
    const value = object(input, "sessions.link");
    const pathId = readText(value.pathId, "pathId", { max: 128 });
    const nodeId = readText(value.nodeId, "nodeId", { max: 128 });
    const chatId = readText(value.chatId, "chatId", { max: 128 });
    const kind = readKind(value.kind);
    const label =
      value.label === undefined
        ? undefined
        : readText(value.label, "label", { max: 200, trim: true });

    const record = nativeSession(ctx, chatId);
    if (!record) {
      throw new Error(
        `Native chat "${chatId}" no longer exists. Open or create a session first, then attach it.`,
      );
    }
    if (nativeKind(record) !== kind) {
      throw new Error(
        `Native chat "${chatId}" is a ${nativeKind(record)} session, not ${kind}.`,
      );
    }

    const existing = findChatLink(store.paths(), chatId);
    if (existing) {
      if (existing.path.id === pathId && existing.node.id === nodeId) {
        return { path: existing.path, link: existing.link, deduplicated: true };
      }
      throw new Error(
        `Native chat "${chatId}" is already linked to "${existing.node.title}" in "${existing.path.title}".`,
      );
    }

    const path = store.path(pathId);
    if (!path) throw new Error(`Unknown path: ${pathId}`);
    const node = findNodeById(path, nodeId);
    if (!node) throw new Error(`Unknown node: ${nodeId}`);

    const now = new Date().toISOString();
    const link = {
      chatId,
      kind,
      createdAt: now,
      label: label ?? (record.title.trim().slice(0, 200) || `${kind} session`),
    };
    const saved = store.savePath(addChildLink(path, nodeId, link, now));
    emit(EVENT_PATHS_CHANGED, { id: saved.id, nodeId, chatId, updatedAt: saved.updatedAt });
    return { path: saved, link, deduplicated: false };
  });

  /** Remove a stale link; the native chat is untouched. */
  handle("sessions.unlink", (input) => {
    if (ctx.signal.aborted) throw new Error("The Learning Path plugin is shutting down.");
    const value = object(input, "sessions.unlink");
    const pathId = readText(value.pathId, "pathId", { max: 128 });
    const nodeId = readText(value.nodeId, "nodeId", { max: 128 });
    const chatId = readText(value.chatId, "chatId", { max: 128 });
    const path = store.path(pathId);
    if (!path) throw new Error(`Unknown path: ${pathId}`);
    const node = findNodeById(path, nodeId);
    if (!node) throw new Error(`Unknown node: ${nodeId}`);
    const linked = node.childSessions.some((candidate) => candidate.chatId === chatId);
    const saved = store.savePath(
      removeChildLink(path, nodeId, chatId, new Date().toISOString()),
    );
    if (linked) {
      emit(EVENT_PATHS_CHANGED, { id: saved.id, nodeId, chatId, updatedAt: saved.updatedAt });
    }
    return { path: saved, removed: linked };
  });

  /** The parent node for a native session's top-bar action, or null. */
  handle("sessions.forChat", (input) => {
    const chatId = readText(object(input, "sessions.forChat").chatId, "chatId", { max: 128 });
    const located = findChatLink(store.paths(), chatId);
    if (!located) return { link: null, exists: nativeSession(ctx, chatId) !== null };
    return {
      exists: nativeSession(ctx, chatId) !== null,
      link: {
        pathId: located.path.id,
        pathTitle: located.path.title,
        nodeId: located.node.id,
        nodeTitle: located.node.title,
        kind: located.link.kind,
        label: located.link.label,
        chatId: located.link.chatId,
        createdAt: located.link.createdAt,
      },
    };
  });

  /** Read a bounded learner-approved handoff preview for creating a new path. */
  handle("sessions.toPathPreview", (input) => {
    const value = object(input, "sessions.toPathPreview");
    const chatId = readText(value.chatId, "chatId", { max: 128 });
    if (store.settings().chatToPathEnabled !== true) {
      throw new Error("Creating a path from a Teaching chat is disabled in Learning Path settings.");
    }
    const record = nativeSession(ctx, chatId);
    if (!record) throw new Error(`Native chat "${chatId}" no longer exists.`);
    if (nativeKind(record) !== "teaching") {
      throw new Error("Only Teaching chats can be used to create a Learning Path.");
    }
    const listed = ctx.learning.listSessions().find((session) => session.id === chatId);
    const nodes = record.tree?.nodes ?? [];
    let outline = "";
    let truncated = nodes.length > 20;
    for (const node of nodes.slice(0, 20)) {
      const label = node.title.trim();
      if (!label) continue;
      const separator = outline ? " · " : "";
      const room = 2_000 - outline.length;
      if (separator.length + label.length > room) {
        if (room > separator.length) outline += separator + label.slice(0, room - separator.length);
        truncated = true;
        break;
      }
      outline += separator + label;
    }
    const title = record.title.length > 200 ? `${record.title.slice(0, 199)}…` : record.title;
    const revision = createHash("sha256").update(JSON.stringify([
      chatId, record.updatedAt, record.tree?.version, title, outline, truncated,
    ])).digest("hex");
    return {
      title, busy: listed?.busy === true || listed?.compacting === true,
      outline: outline || null, truncated, revision,
    } satisfies ChatPathPreview;
  });

  /** Native sessions that can be attached; `linked` makes duplicates obvious. */
  handle("sessions.available", () => {
    const sessions = ctx.learning.listSessions().map((chat) => {
      const located = findChatLink(store.paths(), chat.id);
      return {
        chatId: chat.id,
        title: chat.title,
        kind: nativeKind(chat),
        updatedAt: chat.updatedAt,
        messageCount: chat.messageCount,
        busy: chat.busy,
        linked:
          located === null
            ? null
            : {
                pathId: located.path.id,
                pathTitle: located.path.title,
                nodeId: located.node.id,
                nodeTitle: located.node.title,
                kind: located.link.kind,
              },
      };
    });
    return { sessions };
  });

  /** Existence of every linked chat, for missing/relink UI in the Path Hub. */
  handle("sessions.status", (input) => {
    const pathId = readText(object(input, "sessions.status").pathId, "pathId", { max: 128 });
    const path = store.path(pathId);
    if (!path) throw new Error(`Unknown path: ${pathId}`);
    const seen = new Map<
      string,
      {
        chatId: string;
        kind: ChildSessionKind;
        label: string;
        exists: boolean;
        title: string | null;
        updatedAt: string | null;
      }
    >();
    for (const node of path.modules.flatMap((module) => module.nodes)) {
      for (const link of node.childSessions) {
        if (seen.has(link.chatId)) continue;
        const record = nativeSession(ctx, link.chatId);
        seen.set(link.chatId, {
          chatId: link.chatId,
          kind: link.kind,
          label: link.label,
          exists: record !== null,
          title: record?.title ?? null,
          updatedAt: record?.updatedAt ?? null,
        });
      }
    }
    return { sessions: [...seen.values()] };
  });

  handle("architect.create", async (input) => {
    if (ctx.signal.aborted) throw new Error("The Learning Path plugin is shutting down.");
    const value = input === undefined ? {} : object(input, "architect.create");
    const sourceIds = readSourceIds(value.sourceIds);
    for (const sourceId of sourceIds) {
      if (store.readSource(sourceId) === null) {
        throw new Error(`Unknown uploaded source: ${sourceId}.`);
      }
    }
    const requestId =
      value.requestId === undefined ? null : readRequestId(value.requestId);
    if (requestId) {
      const existing = createRequests.get(requestId);
      if (existing) {
        try {
          const conversation = ctx.agents.get(existing);
          if (sourceIds.length > 0) store.attachConversationSources(conversation.id, sourceIds);
          return {
            conversation,
            deduplicated: true,
            sources: architectAccess(store, conversation.id).listed,
          };
        } catch {
          createRequests.delete(requestId);
        }
      }
    }
    debug("architect.create.request", { requestId });
    const model = await resolveModel(value.model);
    if (ctx.signal.aborted) throw new Error("The Learning Path plugin is shutting down.");
    ensureRegistered(model);
    debug("architect.create.model", { provider: model.provider, id: model.id });
    const chatHandoff = value.origin === "teaching-chat";
    if (chatHandoff) {
      if (store.settings().chatToPathEnabled !== true) throw new Error("Teaching-chat path creation is disabled.");
      registerChatArchitect(model);
    }
    const conversation = ctx.agents.create(chatHandoff ? CHAT_PATH_ARCHITECT_ID : ARCHITECT_DEFINITION_ID);
    if (sourceIds.length > 0) store.attachConversationSources(conversation.id, sourceIds);
    watch(conversation.id);
    if (requestId) {
      createRequests.set(requestId, conversation.id);
      if (createRequests.size > MAX_CREATE_REQUESTS) {
        const oldest = createRequests.keys().next().value;
        if (oldest !== undefined) createRequests.delete(oldest);
      }
    }
    emit(EVENT_ARCHITECT_CHANGED, {
      id: conversation.id,
      kind: "created",
      status: conversation.status,
    });
    return {
      conversation,
      deduplicated: false,
      sources: architectAccess(store, conversation.id).listed,
    };
  });

  handle("architect.list", () => ({ conversations: ctx.agents.list() }));

  handle("architect.get", (input) => {
    const id = readText(object(input, "architect.get").id, "id", { max: 128 });
    const conversation = ctx.agents.get(id);
    watch(id);
    return { conversation, sources: architectAccess(store, id).listed };
  });

  // Stream ticks read live state only; committed history comes from architect.get.
  handle("architect.progress", (input) => {
    const id = readText(object(input, "architect.progress").id, "id", { max: 128 });
    const snapshot = latestSnapshots.get(id) ?? ctx.agents.get(id);
    watch(id);
    const progress: ArchitectProgress = {
      id: snapshot.id,
      status: snapshot.status,
      ...(snapshot.error === undefined ? {} : { error: snapshot.error }),
      pending: snapshot.pending,
      updatedAt: snapshot.updatedAt,
      messageCount: snapshot.messages.length,
      ...(snapshot.partial === undefined ? {} : { partial: snapshot.partial }),
    };
    return { progress };
  });

  handle("architect.send", async (input) => {
    if (ctx.signal.aborted) throw new Error("The Learning Path plugin is shutting down.");
    const value = object(input, "architect.send");
    const id = readText(value.id, "id", { max: 128 });
    const text = readText(value.text, "text", { max: MAX_MESSAGE_CHARS });
    if (text.trim().length === 0) throw new Error("text must not be blank.");
    const requestId = readRequestId(value.requestId);
    const sourceIds = readSourceIds(value.sourceIds);
    const existing = ctx.agents.get(id);
    // Subscribe first: the initial snapshot of a restored conversation is
    // stale, and must arrive before this send can own a lease.
    watch(id);
    const running = runningArchitectConversation();
    const liveLease = runGate.current();
    if (running !== null && running !== id) {
      throw new Error(
        `Architect conversation "${running}" is still running. Wait for it to finish or stop it before sending to another conversation.`,
      );
    }
    // A new send to the leased conversation must fail before it can attach
    // sources. A matching request id is an accepted-request retry, which the
    // host deliberately accepts without starting another run; an idle record
    // is a finished run the learner may continue.
    const retry = liveLease?.requestId === requestId || existing.acceptedInputs.includes(requestId);
    if (running === id && existing.status === "running" && !retry) {
      throw new Error("Conversation is busy.");
    }
    // Reserve before attaching sources or calling the host. The reserving call
    // alone owns the lease; a same-conversation busy send owns nothing and so
    // can never clear the run it collided with.
    const lease = running === null ? runGate.reserve(id, existing.definitionId, requestId) : null;
    debug("architect.send.request", { id, requestId, characters: text.length });
    let conversation: PluginAgentSnapshot;
    try {
      if (sourceIds.length > 0) store.attachConversationSources(id, sourceIds);
      conversation = await ctx.agents.send(id, text, { requestId, purpose: "user" });
    } catch (error) {
      runGate.release(lease);
      throw error;
    }
    if (lease !== null) {
      if (conversation.status === "running") runGate.accept(lease);
      else runGate.release(lease);
    }
    debug("architect.send.accepted", { id, status: conversation.status });
    emit(EVENT_ARCHITECT_CHANGED, {
      id: conversation.id,
      kind: "sent",
      status: conversation.status,
    });
    return { conversation, sources: architectAccess(store, id).listed };
  });

  handle("architect.detachSource", (input) => {
    if (ctx.signal.aborted) throw new Error("The Learning Path plugin is shutting down.");
    const value = object(input, "architect.detachSource");
    const id = readText(value.id, "id", { max: 128 });
    const sourceId = assertSourceId(value.sourceId);
    ctx.agents.get(id);
    store.detachConversationSource(id, sourceId);
    emit(EVENT_SOURCES_CHANGED, { sourceId, conversationId: id, detached: true });
    return { sources: architectAccess(store, id).listed };
  });

  handle("architect.approveChatPath", (input) => {
    const value = object(input, "architect.approveChatPath");
    const id = readText(value.id, "id", { max: 128 });
    const toolCallId = readText(value.toolCallId, "toolCallId", { max: 256 });
    const review = reviewableChatPath(ctx.agents.get(id));
    if (review?.toolCallId !== toolCallId) throw new Error("No current Architect proposal matches that approval.");
    if (ctx.signal.aborted) throw new Error("The Learning Path plugin is shutting down.");
    const path = approveChatPathProposal(store, id, review.proposal);
    emit(EVENT_PATHS_CHANGED, { id: path.id, created: review.proposal.baseRevision === null, updatedAt: path.updatedAt });
    return { path };
  });

  handle("architect.abort", (input) => {
    if (ctx.signal.aborted) throw new Error("The Learning Path plugin is shutting down.");
    const value = object(input, "architect.abort");
    const id = readText(value.id, "id", { max: 128 });
    // Aborting an idle/interrupted run is already a no-op; a retried request ID is accepted.
    if (value.requestId !== undefined) readRequestId(value.requestId);
    ctx.agents.abort(id);
    const conversation = ctx.agents.get(id);
    // An explicit stop is authoritative: release the live lease it belongs to
    // even if the run was still accepting and its snapshots are ignored.
    const lease = runGate.current();
    if (lease !== null && lease.conversationId === id && conversation.status !== "running") {
      runGate.release(lease);
    }
    watch(id);
    emit(EVENT_ARCHITECT_CHANGED, {
      id,
      kind: "aborted",
      status: conversation.status,
    });
    return { conversation };
  });

  // Reconstruct the persistent definition from plugin data. An explicit settings
  // override wins; otherwise the saved model is registered and the first create
  // re-resolves the host slot when the learner follows it.
  const savedModel = store.architectModel();
  const activationModel = preferenceModel(store.settings().architect) ?? savedModel;
  if (activationModel && !ctx.signal.aborted) {
    registerModel(activationModel);
  }
}
