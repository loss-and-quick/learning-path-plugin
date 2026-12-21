/** Architect Chat surface for the Path Hub.
 *
 * The pane owns conversation state, not persistence: every command goes through
 * the plugin backend (`architect.*`, `sources.save`) and the view feeds
 * authoritative snapshots back in after notifications or `onResync`.
 *
 * Host controls used here:
 * - `ctx.ui.mountStandardComposer` for the model/thinking/composer/dictation set;
 * - `ctx.ui.mountMarkdown` for every assistant turn;
 * - `ctx.ui.mountButton` for dialog actions.
 * The upload triggers are native `<label>`-wrapped file inputs instead of host
 * buttons: the host button bridge loses the transient activation a file
 * picker needs (its click opens nothing in the Electron host), while a label
 * forwards the learner's real click to its own input. One input per flow, so
 * the mode is a property of the control, never of the click that opened it.
 * All handles are scoped to the per-mount `AbortSignal` and disposed on unmount.
 */
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ArchitectProgress } from "../topics.ts";
import { CHAT_PATH_ARCHITECT_ID, CHAT_PATH_FOLLOW_UP, reviewableChatPath } from "../chat-to-path.ts";
import { reviewableWorkspaceProposal } from "../workspace-proposal.ts";
import { DOCUMENT_LINK_REL, formatSourceAnchor } from "../domain.ts";
import type { LearningPath, WorkspaceItem } from "../domain.ts";
import type { DisposableHandle } from "../session-types.ts";
import type {
  PluginAgentSnapshot,
  PluginFrontendContext,
  PluginModelValue,
  PluginStandardComposerProps,
  PluginWidgetHandle,
} from "learnharness-plugin-api";
import { buildNodePicker, UPLOAD_ACCEPT_TYPES } from "./workspace-pane.ts";

/** Review decisions outlive one pane mount: the Path Hub remounts when the
 * learner leaves and returns to it, and an approved or dismissed proposal
 * must not come back as if it were new. Keyed by conversation and tool call,
 * bounded like the backend's own approval log. */
const REVIEW_MEMORY_LIMIT = 200;
const reviewedProposals = new Map<string, "approved" | "dismissed">();

function reviewKey(conversationId: string, toolCallId: string): string {
  return `${conversationId}\u0000${toolCallId}`;
}

function recallReview(conversationId: string, toolCallId: string): "approved" | "dismissed" | null {
  return reviewedProposals.get(reviewKey(conversationId, toolCallId)) ?? null;
}

function rememberReview(conversationId: string, toolCallId: string, state: "approved" | "dismissed"): void {
  const key = reviewKey(conversationId, toolCallId);
  reviewedProposals.delete(key);
  reviewedProposals.set(key, state);
  while (reviewedProposals.size > REVIEW_MEMORY_LIMIT) {
    const oldest = reviewedProposals.keys().next().value;
    if (oldest === undefined) break;
    reviewedProposals.delete(oldest);
  }
}

/** Test/lifecycle reset; the production view never clears review memory. */
export function clearArchitectReviewMemory(): void {
  reviewedProposals.clear();
}

export interface ArchitectDraft {
  text: string;
  sources: readonly AttachedSource[];
  newDraft: boolean;
  chatHandoff: boolean;
}

export interface ArchitectPane {
  readonly element: HTMLElement;
  /** Open a fresh draft so the learner can choose a model before the first send. */
  startNew(initialDraft?: string): boolean;
  /** Load one conversation snapshot; null when the read failed or the pane
   * went away first, so callers can react to the loaded status. */
  load(conversationId: string): Promise<PluginAgentSnapshot | null>;
  /** Apply a change notification: when the committed history is unchanged
   * (`messageCount` matches), read only live progress; otherwise reload. */
  refresh(conversationId: string, messageCount?: number): Promise<void>;
  /** Adopt an already authoritative snapshot (from `architect.create/send/get`). */
  setConversation(snapshot: PluginAgentSnapshot | null): void;
  /** Open a conversation if needed, then send a plugin-authored prompt. */
  discuss(text: string): Promise<void>;
  snapshotDraft(): ArchitectDraft;
  restoreDraft(snapshot: ArchitectDraft): void;
  conversationId(): string | null;
  /** Whether the user has explicitly opened a fresh unsent draft. */
  isNewDraft(): boolean;
  /** Convert and store one uploaded PDF/UTF-8 document (sources flow). */
  uploadFile(file: File): Promise<void>;
  dispose(): void;
}

/** Where a workspace upload files: the hub's selected path and node. */
export interface ArchitectUploadTarget {
  readonly path: LearningPath;
  readonly nodeId: string | null;
}

export interface ArchitectPaneOptions {
  /** The hub's currently selected path and node, or null while none is
   * selected. A workspace upload files into the path's workspace, linked
   * `grounds` to the picked nodes; without a target the option is declined
   * with a status message instead of being silently disabled. */
  readonly uploadTarget?: () => ArchitectUploadTarget | null;
  /** The path a workspace proposal names, when the hub has it loaded; used to
   * show node titles in the review. Unknown paths fall back to node ids. */
  readonly pathFor?: (pathId: string) => LearningPath | null;
}

/** One uploaded source attached to the current draft or Architect conversation. */
export interface AttachedSource {
  readonly sourceId: string;
  readonly name: string;
}

function requestId(): string {
  const crypto = globalThis.crypto;
  if (crypto && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  return typeof error === "string" && error.trim() ? error : "Unexpected error.";
}

function messageText(message: PluginAgentSnapshot["messages"][number] | PluginAgentSnapshot["partial"]): string | null {
  if (!message || (message.role !== "user" && message.role !== "assistant")) return null;
  const content = message.content;
  if (typeof content === "string") return content.trim() || null;
  if (!Array.isArray(content)) return null;
  const text = content
    .flatMap((part) => part !== null && typeof part === "object" && part.type === "text" && typeof part.text === "string" ? [part.text] : [])
    .join("\n")
    .trim();
  return text || null;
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

export function createArchitectPane(
  ctx: PluginFrontendContext,
  container: HTMLElement,
  signal: AbortSignal,
  options: ArchitectPaneOptions = {},
): ArchitectPane {
  const document = container.ownerDocument;
  const root = element(document, "section", "lp-architect");
  root.setAttribute("aria-label", "Path Architect");

  const headingRow = element(document, "div", "lp-pane-heading");
  headingRow.append(element(document, "h2", "lp-pane-title", "Path Architect"));
  const status = element(document, "p", "lp-architect-status");
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  headingRow.append(status);
  root.append(headingRow);

  const log = element(document, "div", "lp-chat-log");
  log.setAttribute("aria-label", "Architect conversation");
  // Committed history is re-rendered only when it changes; the streamed partial
  // lives in its own section so progress ticks never remount the whole log.
  const history = element(document, "div", "lp-chat-history");
  const live = element(document, "div", "lp-chat-live");
  const emptyChat = element(document, "p", "lp-empty-chat",
    "Describe your goal and background. A source is optional; you can also upload a PDF or text. The Architect will propose a path.");
  log.append(history, live, emptyChat);
  root.append(log);
  const reviewSection = element(document, "section", "lp-session-dialog");
  reviewSection.hidden = true;
  root.append(reviewSection);
  const workspaceReviewSection = element(document, "section", "lp-session-dialog");
  workspaceReviewSection.hidden = true;
  root.append(workspaceReviewSection);

  const uploadRow = element(document, "div", "lp-upload-row");
  const uploadStatus = element(document, "p", "lp-upload-status");
  uploadStatus.setAttribute("role", "status");
  uploadStatus.setAttribute("aria-live", "polite");

  /** One native label-wrapped file input per upload flow. The label is the
   * visible button (the shared .lp-btn classes), and clicking it activates
   * its own input with real user activation — no JS `.click()` anywhere. */
  const filePicker = (
    text: string,
    inputLabel: string,
    title?: string,
  ): { label: HTMLLabelElement; input: HTMLInputElement } => {
    const label = element(document, "label", "lp-btn lp-btn-outline lp-btn-sm");
    label.textContent = text;
    if (title) label.title = title;
    const input = element(document, "input", "lp-file-input lp-architect-file-input");
    input.type = "file";
    input.accept = UPLOAD_ACCEPT_TYPES;
    input.setAttribute("aria-label", inputLabel);
    label.append(input);
    uploadRow.append(label);
    return { label, input };
  };

  const sourcesPicker = filePicker(
    "Use as Architect source…",
    "Use a PDF or UTF-8 text file as an Architect source",
    "Convert a PDF or text document and attach it to this Architect conversation, so the Architect can read it while designing or refining the path",
  );
  const workspacePicker = filePicker(
    "File in Workspace…",
    "Add a PDF or text document to the selected path's workspace",
    "Convert a PDF or text document and file it in the selected path's workspace, linked to a node",
  );
  uploadRow.append(uploadStatus);
  root.append(uploadRow);

  const attachedRow = element(document, "div", "lp-attached-sources");
  attachedRow.setAttribute("aria-label", "Sources attached to this conversation");
  attachedRow.hidden = true;
  root.append(attachedRow);

  const modelHint = element(document, "p", "lp-model-hint");
  root.append(modelHint);
  const composerHost = element(document, "div", "lp-composer-host");
  root.append(composerHost);
  container.append(root);

  let conversation: PluginAgentSnapshot | null = null;
  let attachedSources: AttachedSource[] = [];
  let draft = "";
  let model: PluginModelValue | undefined;
  let thinking: ThinkingLevel | undefined;
  let sending = false;
  let creating = false;
  let uploading = false;
  let detaching = false;
  let error: string | null = null;
  let historyHandles: DisposableHandle[] = [];
  let liveHandles: DisposableHandle[] = [];
  let renderedHistoryKey: string | null = null;
  let historyTurns = 0;
  let disposed = false;
  let loadVersion = 0;
  let newDraft = false;
  let chatHandoffDraft = false;
  let approving = false;
  let approvedToolCall: string | null = null;
  let reviewButton: DisposableHandle | null = null;
  let workspaceReviewHandles: DisposableHandle[] = [];
  let approvingWorkspace = false;
  let approvedWorkspaceToolCall: string | null = null;
  let dismissedWorkspaceToolCall: string | null = null;
  let workspaceReviewOutcome: { toolCallId: string; text: string; state: "success" | "error" } | null = null;
  /** Which affordance opened the native file picker: sources (the default
   * corpus flow) or the workspace filing flow. */
  let uploadMode: "sources" | "workspace" = "sources";

  const busy = (): boolean => creating || sending || approving || conversation?.status === "running";

  function clearUploadStatus(): void {
    uploadStatus.textContent = "";
    uploadStatus.className = "lp-upload-status";
    delete uploadStatus.dataset.state;
  }

  /** Dismissing the picker without a file is an outcome, not silence: the
   * status line says so, in the neutral voice of an honest no-op. */
  function reportNoFileChosen(): void {
    uploadStatus.textContent = "No file chosen.";
    uploadStatus.className = "lp-upload-status";
    delete uploadStatus.dataset.state;
  }

  /** Both picker events may describe one selection; clear the input before
   * async work so the duplicate event cannot start a second conversion. */
  function onFilesChosen(input: HTMLInputElement, mode: "sources" | "workspace"): void {
    if (signal.aborted || disposed || uploading) return;
    uploadMode = mode;
    const file = input.files?.item(0) ?? null;
    input.value = "";
    if (!file) {
      reportNoFileChosen();
      return;
    }
    uploadStatus.textContent = `Converting ${file.name}…`;
    uploadStatus.className = "lp-upload-status";
    delete uploadStatus.dataset.state;
    void uploadFile(file);
  }

  /** Both pickers lock while a conversion is in flight: the native inputs
   * disable, and the labels go inert with an honest disabled look. */
  function setUploadControlsDisabled(disabled: boolean): void {
    for (const { label, input } of [sourcesPicker, workspacePicker]) {
      input.disabled = disabled;
      if (disabled) {
        label.setAttribute("aria-disabled", "true");
        label.setAttribute("inert", "");
      } else {
        label.removeAttribute("aria-disabled");
        label.removeAttribute("inert");
      }
    }
  }

  function addAttachedSource(source: AttachedSource): void {
    if (attachedSources.some((existing) => existing.sourceId === source.sourceId)) return;
    attachedSources = [...attachedSources, { sourceId: source.sourceId, name: source.name }];
    renderAttachedSources();
  }

  function setAttachedSources(sources: readonly AttachedSource[]): void {
    const seen = new Set<string>();
    const next: AttachedSource[] = [];
    for (const source of sources) {
      if (seen.has(source.sourceId)) continue;
      seen.add(source.sourceId);
      next.push({ sourceId: source.sourceId, name: source.name });
    }
    attachedSources = next;
    renderAttachedSources();
  }

  async function detachAttachedSource(source: AttachedSource): Promise<void> {
    if (signal.aborted || disposed || busy() || uploading || detaching) return;
    const current = conversation;
    if (!current) {
      attachedSources = attachedSources.filter((candidate) => candidate.sourceId !== source.sourceId);
      renderAttachedSources();
      uploadStatus.textContent = `Removed ${source.name} from this draft.`;
      uploadStatus.className = "lp-upload-status";
      delete uploadStatus.dataset.state;
      return;
    }
    const targetVersion = loadVersion;
    detaching = true;
    renderAttachedSources();
    try {
      const result = await ctx.call<{ sources?: AttachedSource[] }>("architect.detachSource", {
        id: current.id,
        sourceId: source.sourceId,
      });
      if (signal.aborted || disposed || loadVersion !== targetVersion) return;
      let stillAvailable = false;
      if (Array.isArray(result.sources)) {
        setAttachedSources(result.sources);
        // The backend keeps listing a source this conversation can still read
        // through a path it saved: the detach removed the attachment, not the
        // source itself.
        stillAvailable = result.sources.some((entry) => entry.sourceId === source.sourceId);
      } else {
        attachedSources = attachedSources.filter((candidate) => candidate.sourceId !== source.sourceId);
        renderAttachedSources();
      }
      uploadStatus.textContent = stillAvailable
        ? `Removed ${source.name} from this conversation; it stays available through a learning path this conversation saved.`
        : `Removed ${source.name} from this conversation.`;
      uploadStatus.className = "lp-upload-status";
      delete uploadStatus.dataset.state;
    } catch (problem) {
      if (signal.aborted || disposed || loadVersion !== targetVersion) return;
      uploadStatus.textContent = `Could not remove ${source.name}: ${errorMessage(problem)}`;
      uploadStatus.dataset.state = "error";
    } finally {
      detaching = false;
      if (!signal.aborted && !disposed) renderAttachedSources();
    }
  }

  function renderAttachedSources(): void {
    if (disposed || signal.aborted) return;
    attachedRow.replaceChildren();
    attachedRow.hidden = attachedSources.length === 0;
    const locked = busy() || uploading || detaching;
    for (const source of attachedSources) {
      const chip = element(document, "span", "lp-source-chip");
      chip.dataset.sourceId = source.sourceId;
      chip.append(element(document, "span", "lp-source-chip-name", source.name));
      const remove = element(document, "button", "lp-source-chip-remove", "×");
      remove.type = "button";
      remove.disabled = locked;
      remove.setAttribute(
        "aria-label",
        `Remove ${source.name} from this ${conversation ? "conversation" : "draft"}`,
      );
      remove.title = `Remove ${source.name}`;
      remove.addEventListener("click", () => {
        void detachAttachedSource(source);
      }, { signal });
      chip.append(remove);
      attachedRow.append(chip);
    }
  }

  const composerProps = (): PluginStandardComposerProps => ({
    composer: {
      value: draft,
      onChange: (value) => {
        if (signal.aborted || disposed) return;
        draft = value;
        updateComposer();
      },
      onSend: () => {
        void send();
      },
      onStop: () => {
        void stop();
      },
      busy: busy(),
      canSend: draft.trim().length > 0,
      placeholder: conversation
        ? "Refine the path, or ask what to study next…"
        : "Describe your goal and background (source optional)…",
    },
    model: {
      value: model,
      disabled: busy() || conversation !== null,
      onChange: (value) => {
        if (signal.aborted || disposed || conversation) return;
        model = value;
        thinking = undefined; // a different model may not support the previous level
        updateComposer();
      },
    },
    thinking: {
      model,
      value: thinking,
      disabled: busy() || conversation !== null || model === undefined,
      onChange: (value) => {
        if (signal.aborted || disposed || conversation) return;
        thinking = value;
        updateComposer();
      },
    },
    dictation: {
      disabled: busy(),
      onTranscript: (text) => {
        if (signal.aborted || disposed) return;
        draft = draft.length === 0 ? text : `${draft} ${text}`;
        updateComposer();
      },
    },
  });

  let composerHandle: PluginWidgetHandle<PluginStandardComposerProps> | null = null;

  function updateComposer(): void {
    if (disposed || signal.aborted) return;
    modelHint.textContent = conversation
      ? "All Architect conversations share one model. Choosing a different model in New path switches it for every conversation's later messages."
      : model
        ? `New Architect conversation: ${model.provider}:${model.id}${thinking ? ` · ${thinking} thinking` : ""}.`
        : "Choose an Architect model below, or use the configured default (host strong slot or plugin override). The choice applies when you send your first message.";
    composerHandle?.update(composerProps());
    renderAttachedSources();
  }

  function renderStatus(): void {
    if (disposed || signal.aborted) return;
    status.className = "lp-architect-status";
    if (error) {
      status.textContent = error;
      status.classList.add("lp-status-error");
      return;
    }
    if (creating || sending || conversation?.status === "running") {
      status.textContent = creating ? "Starting Architect…" : "Architect is thinking…";
      status.classList.add("lp-status-busy");
      return;
    }
    if (conversation?.status === "error") {
      status.textContent = conversation.error ?? "The Architect stopped with an error.";
      status.classList.add("lp-status-error");
      return;
    }
    if (conversation?.status === "waiting") {
      status.textContent = "The Architect is waiting for your input.";
      return;
    }
    if (conversation?.status === "interrupted") {
      status.textContent = "Stopped. Continue when you are ready.";
      return;
    }
    status.textContent = conversation
      ? "Ready. Ask for a new path or refine the current one."
      : "Start a conversation to create a path.";
  }

  function disposeHandles(handles: DisposableHandle[]): void {
    for (const handle of handles.reverse()) handle.dispose();
  }

  function clearMessages(): void {
    disposeHandles(historyHandles);
    disposeHandles(liveHandles);
    historyHandles = [];
    liveHandles = [];
    history.replaceChildren();
    live.replaceChildren();
    renderedHistoryKey = null;
    historyTurns = 0;
  }

  function appendTurn(
    target: HTMLElement,
    handles: DisposableHandle[],
    role: "user" | "assistant",
    text: string,
    partial = false,
  ): void {
    const article = element(
      document,
      "article",
      `lp-chat-turn lp-chat-${role}${partial ? " lp-chat-partial" : ""}`,
    );
    article.dataset.role = role;
    article.append(
      element(document, "span", "lp-chat-role", role === "user" ? "You" : "Architect"),
    );
    if (role === "assistant") {
      const host = element(document, "div", "lp-chat-markdown");
      article.append(host);
      handles.push(ctx.ui.mountMarkdown(host, { text }, { signal }));
    } else {
      article.append(element(document, "p", "lp-chat-text", text));
    }
    target.append(article);
  }

  /** Reasoning and tool activity. Streaming parts read as in progress; committed
   * ones read as finished, with reasoning collapsed so history stays scannable. */
  function appendProgress(
    target: HTMLElement,
    message: PluginAgentSnapshot["messages"][number] | PluginAgentSnapshot["partial"],
    streaming: boolean,
  ): number {
    if (!message || !Array.isArray(message.content)) return 0;
    let count = 0;
    for (const part of message.content) {
      if (part?.type === "thinking" && typeof part.thinking === "string" && part.thinking.trim()) {
        if (streaming) {
          const block = element(document, "div", "lp-chat-reasoning");
          block.append(element(document, "span", "lp-chat-role", "Architect reasoning"));
          block.append(element(document, "p", "lp-chat-text", part.thinking));
          target.append(block);
        } else {
          const block = element(document, "details", "lp-chat-reasoning");
          block.append(element(document, "summary", "lp-chat-role", "Architect reasoning"));
          block.append(element(document, "p", "lp-chat-text", part.thinking));
          target.append(block);
        }
        count++;
      } else if (part?.type === "toolCall" && typeof part.name === "string") {
        target.append(
          element(document, "p", "lp-chat-activity", streaming ? `Using ${part.name}…` : `Used ${part.name}`),
        );
        count++;
      }
    }
    return count;
  }

  function renderHistory(): number {
    disposeHandles(historyHandles);
    historyHandles = [];
    history.replaceChildren();
    let turns = 0;
    for (const message of conversation?.messages ?? []) {
      if (message.role === "assistant") {
        turns += appendProgress(history, message, false);
      }
      const text = messageText(message);
      if (!text) continue;
      const role = message.role === "user" ? "user" : "assistant";
      appendTurn(history, historyHandles, role, text);
      turns += 1;
    }
    return turns;
  }

  function renderLive(): number {
    disposeHandles(liveHandles);
    liveHandles = [];
    live.replaceChildren();
    if (!conversation?.partial) return 0;
    let turns = appendProgress(live, conversation.partial, true);
    const text = messageText(conversation.partial);
    if (text) {
      appendTurn(live, liveHandles, "assistant", text, true);
      turns += 1;
    }
    return turns;
  }

  function renderMessages(): void {
    if (disposed || signal.aborted) return;
    // Committed messages are append-only, so id + count identifies the history.
    const key = conversation ? `${conversation.id}:${conversation.messages.length}` : "";
    if (key !== renderedHistoryKey) {
      historyTurns = renderHistory();
      renderedHistoryKey = key;
    }
    const liveTurns = renderLive();
    emptyChat.hidden = historyTurns + liveTurns > 0;
  }

  function renderChatPathReview(): void {
    reviewButton?.dispose();
    reviewButton = null;
    reviewSection.replaceChildren();
    reviewSection.hidden = true;
    if (conversation?.definitionId !== CHAT_PATH_ARCHITECT_ID || busy()) return;
    if (conversation.messages.filter((message) => message.role === "user").length === 1) {
      reviewSection.hidden = false;
      reviewSection.append(element(document, "p", "lp-muted", CHAT_PATH_FOLLOW_UP));
      return;
    }
    const review = reviewableChatPath(conversation);
    if (!review || review.toolCallId === approvedToolCall || recallReview(conversation.id, review.toolCallId) === "approved") return;
    const id = conversation.id;
    const { path } = review.proposal;
    reviewSection.hidden = false;
    reviewSection.append(
      element(document, "h3", "lp-settings-subheading", `Review proposed path: ${path.title}`),
      element(document, "p", "lp-muted", path.goal),
    );
    const source = path.sourceSpine;
    const sources = source.mode === "canonical" ? [...source.references.map((entry) => entry.title), ...(source.supplements ?? []).map((entry) => entry.name)] : source.sources.map((entry) => entry.name);
    reviewSection.append(element(document, "p", "lp-muted", `Sources: ${sources.join(", ")}`));
    const list = element(document, "ol");
    for (const module of path.modules) {
      const item = element(document, "li", undefined, module.title);
      if (module.goal) item.append(element(document, "p", "lp-muted", module.goal));
      const nodes = element(document, "ul");
      for (const node of module.nodes) {
        nodes.append(element(document, "li", undefined, `${node.title} (${node.type}): ${node.goal} — ${formatSourceAnchor(node.sourceAnchor)}`));
      }
      item.append(nodes);
      list.append(item);
    }
    reviewSection.append(list, element(document, "p", "lp-muted", "Nothing is saved yet. Send feedback to request changes, or approve this proposal to save it."));
    const host = element(document, "span", "lp-button-host");
    reviewSection.append(host);
    reviewButton = ctx.ui.mountButton(host, {
      label: "Approve and Save Path", variant: "default", size: "sm",
      onClick: async () => {
        if (disposed || signal.aborted || busy() || conversation?.id !== id || reviewableChatPath(conversation)?.toolCallId !== review.toolCallId) return;
        approving = true;
        renderChatPathReview();
        updateComposer();
        try {
          await ctx.call<{ path: LearningPath }>("architect.approveChatPath", { id, toolCallId: review.toolCallId });
          approvedToolCall = review.toolCallId;
          rememberReview(id, review.toolCallId, "approved");
          error = null;
        } catch (problem) {
          error = `Could not save the proposed path: ${errorMessage(problem)}`;
        } finally {
          approving = false;
          if (!signal.aborted && !disposed) {
            renderChatPathReview();
            renderStatus();
            updateComposer();
          }
        }
      },
    }, { signal });
  }

  /** The Architect's workspace proposal, if any: a review list with one
   * approval that files every item, and a dismiss that writes nothing. The
   * section reappears only for a newer proposal (a new toolCallId). */
  function renderWorkspaceProposalReview(): void {
    for (const handle of workspaceReviewHandles) handle.dispose();
    workspaceReviewHandles = [];
    workspaceReviewSection.replaceChildren();
    workspaceReviewSection.hidden = true;
    if (!conversation || conversation.status !== "idle" || busy()) return;
    const review = reviewableWorkspaceProposal(conversation);
    if (!review || review.toolCallId === dismissedWorkspaceToolCall) return;
    const remembered = recallReview(conversation.id, review.toolCallId);
    if (remembered === "dismissed") return;
    const id = conversation.id;
    const { proposal } = review;
    const outcome = workspaceReviewOutcome?.toolCallId === review.toolCallId ? workspaceReviewOutcome : null;
    const approved = review.toolCallId === approvedWorkspaceToolCall || remembered === "approved";
    const nodeTitles = new Map(
      (options.pathFor?.(proposal.pathId)?.modules ?? []).flatMap((module) =>
        module.nodes.map((node) => [node.id, node.title] as const),
      ),
    );
    workspaceReviewSection.hidden = false;
    workspaceReviewSection.append(
      element(document, "h3", "lp-settings-subheading", "Review proposed workspace items"),
      element(
        document,
        "p",
        "lp-muted",
        `The Architect proposed ${proposal.items.length} item(s) for “${proposal.pathTitle}”. Nothing is filed until you approve them.`,
      ),
    );
    const list = element(document, "ol");
    for (const item of proposal.items) {
      const entry = element(document, "li", undefined, item.title);
      const links = item.nodeIds.map((nodeId) => nodeTitles.get(nodeId) ?? nodeId);
      entry.append(
        element(
          document,
          "p",
          "lp-muted",
          `${new TextEncoder().encode(item.markdown).length} bytes · ` +
            (links.length === 0 ? "not linked to a node" : `grounds ${links.join(", ")}`),
        ),
      );
      // The actual content, not just its size: a collapsible read-only preview.
      const preview = element(document, "details", "lp-workspace-proposal-preview");
      preview.append(element(document, "summary", "lp-muted", "Preview content"));
      const previewHost = element(document, "div", "lp-chat-markdown");
      preview.append(previewHost);
      workspaceReviewHandles.push(ctx.ui.mountMarkdown(previewHost, { text: item.markdown }, { signal }));
      entry.append(preview);
      list.append(entry);
    }
    workspaceReviewSection.append(list);
    if (outcome) {
      workspaceReviewSection.append(
        element(document, "p", outcome.state === "error" ? "lp-dialog-error" : "lp-muted", outcome.text),
      );
    } else if (remembered === "approved") {
      workspaceReviewSection.append(
        element(document, "p", "lp-muted", "This proposal was already approved and filed in the workspace."),
      );
    }
    if (approved || outcome?.state === "success") return;
    const approveHost = element(document, "span", "lp-button-host");
    const dismissHost = element(document, "span", "lp-button-host");
    workspaceReviewSection.append(approveHost, dismissHost);
    workspaceReviewHandles.push(ctx.ui.mountButton(approveHost, {
      label: approvingWorkspace
        ? "Filing…"
        : `File ${proposal.items.length} ${proposal.items.length === 1 ? "item" : "items"} in Workspace`,
      variant: "default",
      size: "sm",
      disabled: approvingWorkspace,
      onClick: async () => {
        if (disposed || signal.aborted || busy() || approvingWorkspace) return;
        if (reviewableWorkspaceProposal(conversation)?.toolCallId !== review.toolCallId) return;
        approvingWorkspace = true;
        renderWorkspaceProposalReview();
        try {
          const result = await ctx.call<{
            filed?: number;
            linked?: number;
            alreadyFiled?: number;
            skipped?: { title?: string; reason?: string }[];
          }>(
            "workspace.approveProposal",
            { id, toolCallId: review.toolCallId },
          );
          const filed = typeof result?.filed === "number" ? result.filed : proposal.items.length;
          const linked = typeof result?.linked === "number" ? result.linked : 0;
          const alreadyFiled = typeof result?.alreadyFiled === "number" ? result.alreadyFiled : 0;
          const skipped = Array.isArray(result?.skipped) ? result.skipped : [];
          approvedWorkspaceToolCall = review.toolCallId;
          rememberReview(id, review.toolCallId, "approved");
          const parts: string[] = [];
          if (filed > 0) parts.push(`Filed ${filed} item(s) in the workspace.`);
          if (linked > 0) parts.push(`Linked ${linked} existing item(s).`);
          if (alreadyFiled > 0) parts.push(`${alreadyFiled} item(s) were already filed.`);
          for (const entry of skipped) {
            const reason = entry.reason ?? "duplicate document";
            parts.push(
              `Skipped “${entry.title ?? "item"}”: ${reason}${/[.!?]$/.test(reason) ? "" : "."}`,
            );
          }
          if (parts.length === 0) parts.push("Nothing new was filed in the workspace.");
          workspaceReviewOutcome = {
            toolCallId: review.toolCallId,
            text: parts.join(" "),
            state: "success",
          };
          error = null;
        } catch (problem) {
          const message = errorMessage(problem);
          if (/already approved/i.test(message)) {
            // The backend is the authority: a remount may have lost the local
            // note that this exact tool call was approved already.
            approvedWorkspaceToolCall = review.toolCallId;
            rememberReview(id, review.toolCallId, "approved");
            workspaceReviewOutcome = {
              toolCallId: review.toolCallId,
              text: "This proposal was already approved; nothing was filed again.",
              state: "success",
            };
            error = null;
          } else {
            workspaceReviewOutcome = {
              toolCallId: review.toolCallId,
              text: `Could not file the proposed items: ${message}`,
              state: "error",
            };
          }
        } finally {
          approvingWorkspace = false;
          if (!signal.aborted && !disposed) {
            renderWorkspaceProposalReview();
            renderStatus();
          }
        }
      },
    }, { signal }));
    workspaceReviewHandles.push(ctx.ui.mountButton(dismissHost, {
      label: "Dismiss",
      variant: "ghost",
      size: "sm",
      disabled: approvingWorkspace,
      onClick: () => {
        if (disposed || signal.aborted || approvingWorkspace) return;
        dismissedWorkspaceToolCall = review.toolCallId;
        rememberReview(id, review.toolCallId, "dismissed");
        renderWorkspaceProposalReview();
      },
    }, { signal }));
  }

  function setConversation(snapshot: PluginAgentSnapshot | null): void {
    if (disposed || signal.aborted) return;
    ++loadVersion;
    conversation = snapshot;
    if (snapshot === null) {
      attachedSources = [];
      clearUploadStatus();
    }
    error = null;
    renderMessages();
    renderChatPathReview();
    renderWorkspaceProposalReview();
    renderStatus();
    updateComposer();
  }

  function startNew(initialDraft?: string): boolean {
    if (signal.aborted || disposed) return false;
    if (busy()) {
      error = initialDraft === undefined
        ? "Stop the current Architect run before starting a new path."
        : "The Architect is busy. Stop it or wait, then reopen the Teaching-chat review to start the new draft.";
      renderStatus();
      return false;
    }
    // Do not allocate a conversation until the learner has chosen the model.
    newDraft = true;
    chatHandoffDraft = initialDraft !== undefined;
    draft = initialDraft ?? "";
    if (conversation) {
      model = undefined;
      thinking = undefined;
    }
    attachedSources = [];
    clearUploadStatus();
    setConversation(null);
    return true;
  }

  async function create(): Promise<string | null> {
    if (signal.aborted || disposed || creating) return null;
    creating = true;
    error = null;
    renderStatus();
    updateComposer();
    try {
      const result = await ctx.call<{
        conversation: PluginAgentSnapshot;
        sources?: AttachedSource[];
      }>("architect.create", {
        requestId: requestId(),
        ...(attachedSources.length > 0
          ? { sourceIds: attachedSources.map((source) => source.sourceId) }
          : {}),
        ...(chatHandoffDraft ? { origin: "teaching-chat" } : {}),
        ...(model
          ? {
              model: {
                provider: model.provider,
                id: model.id,
                ...(thinking === undefined ? {} : { thinkingLevel: thinking }),
              },
            }
          : {}),
      });
      if (signal.aborted || disposed) return null;
      newDraft = false;
      if (Array.isArray(result.sources)) setAttachedSources(result.sources);
      chatHandoffDraft = false;
      setConversation(result.conversation);
      return result.conversation.id;
    } catch (problem) {
      if (signal.aborted || disposed) return null;
      error = `Could not start the Architect: ${errorMessage(problem)}`;
      renderStatus();
      return null;
    } finally {
      creating = false;
      renderStatus();
      updateComposer();
    }
  }

  async function load(conversationId: string): Promise<PluginAgentSnapshot | null> {
    if (signal.aborted || disposed) return null;
    const version = ++loadVersion;
    try {
      const result = await ctx.call<{
        conversation: PluginAgentSnapshot;
        sources?: AttachedSource[];
      }>("architect.get", {
        id: conversationId,
      });
      if (signal.aborted || disposed || version !== loadVersion) return null;
      model = undefined;
      thinking = undefined;
      newDraft = false;
      clearUploadStatus();
      setAttachedSources(Array.isArray(result.sources) ? result.sources : []);
      chatHandoffDraft = false;
      setConversation(result.conversation);
      return result.conversation;
    } catch (problem) {
      if (signal.aborted || disposed || version !== loadVersion) return null;
      error = `Could not load the Architect conversation: ${errorMessage(problem)}`;
      renderStatus();
      return null;
    }
  }

  async function refresh(conversationId: string, messageCount?: number): Promise<void> {
    if (signal.aborted || disposed) return;
    const current = conversation;
    if (!current || current.id !== conversationId || messageCount !== current.messages.length) {
      await load(conversationId);
      return;
    }
    const version = ++loadVersion;
    try {
      const result = await ctx.call<{ progress: ArchitectProgress }>("architect.progress", {
        id: conversationId,
      });
      if (signal.aborted || disposed || version !== loadVersion) return;
      const progress = result.progress;
      // History moved on (or the conversation changed) between the hint and the read.
      if (conversation !== current || progress.messageCount !== current.messages.length) {
        await load(conversationId);
        return;
      }
      const { partial: _partial, error: _error, ...committed } = current;
      setConversation({
        ...committed,
        status: progress.status,
        pending: progress.pending,
        updatedAt: progress.updatedAt,
        ...(progress.error === undefined ? {} : { error: progress.error }),
        ...(progress.partial === undefined ? {} : { partial: progress.partial }),
      });
    } catch (problem) {
      if (signal.aborted || disposed || version !== loadVersion) return;
      error = `Could not load the Architect conversation: ${errorMessage(problem)}`;
      renderStatus();
    }
  }

  async function send(): Promise<void> {
    if (signal.aborted || disposed || busy()) return;
    const text = draft.trim();
    if (!text) return;
    if (!conversation) {
      const id = await create();
      if (!id) return;
    }
    if (!conversation || signal.aborted || disposed) return;
    sending = true;
    renderChatPathReview();
    renderWorkspaceProposalReview();
    error = null;
    renderStatus();
    updateComposer();
    try {
      const result = await ctx.call<{
        conversation: PluginAgentSnapshot;
        sources?: AttachedSource[];
      }>("architect.send", {
        id: conversation.id,
        text,
        requestId: requestId(),
      });
      if (signal.aborted || disposed) return;
      draft = "";
      if (Array.isArray(result.sources)) setAttachedSources(result.sources);
      setConversation(result.conversation);
    } catch (problem) {
      if (signal.aborted || disposed) return;
      error = `Could not send the message: ${errorMessage(problem)}`;
      renderStatus();
    } finally {
      sending = false;
      if (!disposed && !signal.aborted) {
        renderChatPathReview();
        renderWorkspaceProposalReview();
      }
      updateComposer();
    }
  }

  async function discuss(text: string): Promise<void> {
    if (signal.aborted || disposed) return;
    if (chatHandoffDraft || (conversation?.definitionId === CHAT_PATH_ARCHITECT_ID &&
      conversation.messages.filter((message) => message.role === "user").length < 2)) {
      error = "Finish the first two messages of this Teaching-chat handoff in the composer first.";
      renderStatus();
      return;
    }
    draft = text;
    updateComposer();
    if (!conversation) {
      const id = await create();
      if (!id || signal.aborted || disposed) return;
    }
    if (busy()) return;
    await send();
  }

  async function stop(): Promise<void> {
    if (signal.aborted || disposed || !conversation) return;
    error = null;
    try {
      const result = await ctx.call<{ conversation: PluginAgentSnapshot }>("architect.abort", {
        id: conversation.id,
        requestId: requestId(),
      });
      if (signal.aborted || disposed) return;
      setConversation(result.conversation);
    } catch (problem) {
      if (signal.aborted || disposed) return;
      error = `Could not stop the Architect: ${errorMessage(problem)}`;
      renderStatus();
    }
  }

  async function uploadFile(file: File): Promise<void> {
    if (signal.aborted || disposed || uploading) return;
    uploading = true;
    setUploadControlsDisabled(true);
    renderAttachedSources();
    uploadStatus.className = "lp-upload-status";
    delete uploadStatus.dataset.state;
    try {
      if (uploadMode === "workspace") {
        await uploadToWorkspace(file);
      } else {
        await uploadToSources(file);
      }
    } finally {
      uploading = false;
      if (!signal.aborted && !disposed) {
        setUploadControlsDisabled(false);
        renderAttachedSources();
      }
    }
  }

  /** The default corpus flow: convert, store once in the hash-deduplicated
   * source library, and attach strictly to the current draft or conversation. */
  async function uploadToSources(file: File): Promise<void> {
    const targetVersion = loadVersion;
    const targetConversationId = conversation?.id ?? null;
    try {
      const converted = await ctx.documents.toMarkdown(file, { signal });
      if (signal.aborted || disposed || loadVersion !== targetVersion) return;
      const saved = await ctx.call<{
        reference: AttachedSource;
        deduplicated: boolean;
        conversationSources?: AttachedSource[];
      }>(
        "sources.save",
        {
          name: converted.name,
          markdown: converted.markdown,
          ...(targetConversationId === null ? {} : { conversationId: targetConversationId }),
        },
      );
      if (signal.aborted || disposed || loadVersion !== targetVersion) return;
      if (Array.isArray(saved.conversationSources)) {
        setAttachedSources(saved.conversationSources);
      } else {
        addAttachedSource(saved.reference);
      }
      const notices = converted.notices.length > 0 ? ` ${converted.notices.join(" ")}` : "";
      uploadStatus.textContent = saved.deduplicated
        ? `Attached ${saved.reference.name} (already in your sources).${notices}`
        : `Added ${saved.reference.name} to your sources.${notices}`;
      uploadStatus.dataset.state = "success";
    } catch (problem) {
      if (signal.aborted || disposed || loadVersion !== targetVersion) return;
      uploadStatus.textContent = `Could not use ${file.name}: ${errorMessage(problem)}`;
      uploadStatus.dataset.state = "error";
    }
  }

  /** The workspace filing flow (phase 4): convert, then the learner picks the
   * nodes the document grounds in a dialog over this pane. One learner write
   * (workspace.saveSource) stores the document in the global source library
   * and files the manifest entry that references its id — no content is ever
   * copied into the workspace. Cancelling writes nothing. */
  async function uploadToWorkspace(file: File): Promise<void> {
    const target = options.uploadTarget?.() ?? null;
    if (!target) {
      uploadStatus.textContent =
        "Select a path first: a workspace upload is filed in the selected path's workspace.";
      uploadStatus.dataset.state = "error";
      return;
    }
    uploadStatus.textContent = `Converting ${file.name}…`;
    try {
      const converted = await ctx.documents.toMarkdown(file, { signal });
      if (signal.aborted || disposed) return;
      const filed = await openFileInWorkspaceDialog(
        converted.name,
        converted.markdown,
        converted.notices,
        target,
      );
      if (signal.aborted || disposed) return;
      if (filed) {
        const suffix = converted.notices.length > 0 ? ` ${converted.notices.join(" ")}` : "";
        uploadStatus.textContent = `Filed ${converted.name} in the workspace.${suffix}`;
        uploadStatus.dataset.state = "success";
      } else {
        uploadStatus.textContent = `Cancelled; ${file.name} was not saved.`;
      }
    } catch (problem) {
      if (signal.aborted || disposed) return;
      uploadStatus.textContent = `Could not use ${file.name}: ${errorMessage(problem)}`;
      uploadStatus.dataset.state = "error";
    }
  }

  /** Filing dialog: the node picker is the one filing surface, shared with the
   * workspace pane. Resolves true when the learner saved, false when the
   * dialog closed any other way; the status line reports either outcome. */
  function openFileInWorkspaceDialog(
    name: string,
    markdown: string,
    notices: readonly string[],
    target: ArchitectUploadTarget,
  ): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let close: () => void = () => {};
      let saved = false;
      const dialog = ctx.ui.openDialog(
        {
          title: `File “${name}” in Workspace`,
          content: (content: HTMLElement, contentSignal: AbortSignal): (() => void) | undefined => {
            const dialogDocument = content.ownerDocument;
            const root = element(dialogDocument, "div", "lp-workspace-source-dialog");
            root.append(
              element(
                dialogDocument,
                "p",
                "lp-muted",
                `Stored once in your source library and filed in this path's workspace. Pick the nodes it grounds (${DOCUMENT_LINK_REL}); leave all unchecked to keep it unlinked.`,
              ),
            );
            if (notices.length > 0) {
              root.append(element(dialogDocument, "p", "lp-muted", notices.join(" ")));
            }
            const pickerLabel = element(dialogDocument, "span", "lp-field-label", "Linked nodes");
            const picker = buildNodePicker(
              dialogDocument,
              target.path,
              new Set(target.nodeId ? [target.nodeId] : []),
            );
            root.append(pickerLabel, picker.root);

            const error = element(dialogDocument, "p", "lp-dialog-error");
            error.setAttribute("role", "alert");
            error.hidden = true;

            const saveHost = element(dialogDocument, "span", "lp-button-host");
            root.append(error, saveHost);
            content.append(root);

            const save = ctx.ui.mountButton(
              saveHost,
              {
                label: "Save to Workspace",
                variant: "default",
                size: "sm",
                onClick: async () => {
                  if (contentSignal.aborted) return;
                  error.hidden = true;
                  save.update({ disabled: true, label: "Saving…" });
                  try {
                    await ctx.call<{ item: WorkspaceItem }>("workspace.saveSource", {
                      pathId: target.path.id,
                      name,
                      markdown,
                      links: picker.checked().map((nodeId) => ({ to: nodeId, rel: DOCUMENT_LINK_REL })),
                    });
                    if (contentSignal.aborted) return;
                    saved = true;
                    close();
                  } catch (problem) {
                    if (contentSignal.aborted) return;
                    error.textContent = `Could not file the document: ${errorMessage(problem)}`;
                    error.hidden = false;
                    save.update({ disabled: false, label: "Save to Workspace" });
                  }
                },
              },
              { signal: contentSignal },
            );
            return () => {
              save.dispose();
              root.remove();
              // The dialog chrome's own close is the cancel path: this fires
              // whether the learner saved or closed, so the status line can
              // report the outcome either way.
              resolve(saved);
            };
          },
        },
        { signal },
      );
      close = (): void => {
        dialog.dispose();
      };
    });
  }

  const onSourcesChange = (): void => onFilesChosen(sourcesPicker.input, "sources");
  const onWorkspaceChange = (): void => onFilesChosen(workspacePicker.input, "workspace");
  const onPickerCancel = (): void => {
    if (signal.aborted || disposed) return;
    reportNoFileChosen();
  };
  sourcesPicker.input.addEventListener("input", onSourcesChange, { signal });
  sourcesPicker.input.addEventListener("change", onSourcesChange, { signal });
  workspacePicker.input.addEventListener("input", onWorkspaceChange, { signal });
  workspacePicker.input.addEventListener("change", onWorkspaceChange, { signal });
  sourcesPicker.input.addEventListener("cancel", onPickerCancel, { signal });
  workspacePicker.input.addEventListener("cancel", onPickerCancel, { signal });

  composerHandle = ctx.ui.mountStandardComposer(composerHost, composerProps(), { signal });
  updateComposer();
  renderMessages();
  renderStatus();

  return {
    element: root,
    startNew,
    load,
    refresh,
    setConversation,
    discuss,
    snapshotDraft: () => ({ text: draft, sources: attachedSources.map((source) => ({ ...source })), newDraft, chatHandoff: chatHandoffDraft }),
    restoreDraft(snapshot) {
      draft = snapshot.text;
      if (!conversation) {
        newDraft = snapshot.newDraft;
        chatHandoffDraft = snapshot.chatHandoff;
        setAttachedSources(snapshot.sources);
      }
      updateComposer();
    },
    conversationId: () => conversation?.id ?? null,
    isNewDraft: () => newDraft,
    uploadFile,
    dispose() {
      if (disposed) return;
      disposed = true;
      sourcesPicker.input.removeEventListener("input", onSourcesChange);
      sourcesPicker.input.removeEventListener("change", onSourcesChange);
      workspacePicker.input.removeEventListener("input", onWorkspaceChange);
      workspacePicker.input.removeEventListener("change", onWorkspaceChange);
      sourcesPicker.input.removeEventListener("cancel", onPickerCancel);
      workspacePicker.input.removeEventListener("cancel", onPickerCancel);
      clearMessages();
      reviewButton?.dispose();
      for (const handle of workspaceReviewHandles) handle.dispose();
      workspaceReviewHandles = [];
      composerHandle?.dispose();
      composerHandle = null;
      root.remove();
    },
  };
}
