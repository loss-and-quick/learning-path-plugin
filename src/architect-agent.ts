/** Learning Path — the persistent Path Architect and its server-side tools.
 *
 * One plugin-owned agent definition is registered with `ctx.agents.register`.
 * Registration is reconstructed on every activation from `architect.json`, so a
 * saved conversation keeps working after a restart; unregistering cancels its
 * active runs but never deletes conversation records.
 *
 * The tools are the only way the Architect touches learner data:
 * - `list_uploaded_sources` / `read_uploaded_source_chunk` inspect converted
 *   Markdown that the frontend produced with `ctx.documents.toMarkdown`.
 * - `get_learning_path` returns the id-bearing outline needed for refinement.
 * - `update_learning_path` applies explicit operations to an existing path, and
 *   `save_learning_path` (or its `save_learning_path_json` fallback) writes a
 *   whole draft; both validate it and link the record to the conversation
 *   that produced it.
 */
import { createHash, randomUUID } from "node:crypto";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type {
  PluginAgentDefinition,
  PluginAgentTool,
  PluginBackendContext,
  PluginModelSpec,
} from "learnharness-plugin-api";
import {
  ARTIFACT_TYPES,
  DomainValidationError,
  MAX_WORKSPACE_ITEM_TITLE_LENGTH,
  NODE_TYPES,
  PROGRESSION_STATES,
  isSourceId,
  parseLearningPath,
} from "./domain.ts";
import type { LearningPath, SourceAnchor, UploadedSourceReference } from "./domain.ts";
import { CHAT_PATH_ARCHITECT_ID, CHAT_PATH_FOLLOW_UP } from "./chat-to-path.ts";
import type { ChatPathProposal } from "./chat-to-path.ts";
import {
  MAX_PROPOSED_ITEM_NODES,
  MAX_PROPOSED_WORKSPACE_ITEMS,
  PROPOSE_WORKSPACE_ITEMS_TOOL,
} from "./workspace-proposal.ts";
import { workspaceProposalRevision } from "./workspace-proposal-revision.ts";
import type { WorkspaceProposal, WorkspaceProposalItem } from "./workspace-proposal.ts";
import { buildArchitectSystemPrompt } from "./framework.ts";
import {
  architectAccess,
  assertAnchorSources,
  assertDraftSources,
  normalizeSourceId,
  uploadedSpineSources,
} from "./source-access.ts";
import type { AnchorSourceProblem, DraftSourceProblem } from "./source-access.ts";
import { MAX_SOURCE_BYTES, StoreError } from "./store.ts";
import type { ArchitectModelConfig, LearningPathStore } from "./store.ts";

/** Stable definition id: conversations reference it across activations. */
export const ARCHITECT_DEFINITION_ID = "path-architect";
/** Cap on one `read_uploaded_source_chunk` response, in UTF-16 code units. */
export const MAX_SOURCE_CHUNK_CHARS = 20_000;
export const DEFAULT_SOURCE_CHUNK_CHARS = 12_000;
/** A long-running design conversation needs room, but is never unbounded. */
export const ARCHITECT_MAX_TURNS = 40;

export interface ArchitectAgentOptions {
  readonly store: LearningPathStore;
  /** The most recent Architect conversation opened in this activation; the tool
   * receives no conversation identity, so the backend records it on create/send. */
  readonly activeChatId: () => string | null;
  /** Backend hook for `ctx.events.emit` after a successful tool write. */
  readonly onPathSaved?: (path: LearningPath, created: boolean) => void;
}

export interface ArchitectRegistration {
  readonly definition: PluginAgentDefinition;
  /** Unregister the definition; saved conversations remain. Idempotent. */
  readonly unregister: () => void;
}

const objectSchema = (
  properties: Record<string, unknown>,
  required: readonly string[] = [],
): Record<string, unknown> => ({
  type: "object",
  properties,
  required: [...required],
  additionalProperties: false,
});

const textResult = <T>(value: T, text: string): AgentToolResult<T> => ({
  content: [{ type: "text", text }],
  details: value,
});

const errorResult = (message: string): AgentToolResult<{ error: string }> => ({
  content: [{ type: "text", text: `Error: ${message}` }],
  details: { error: message },
  isError: true,
});

function readObject(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Expected an object argument.");
  }
  return value as Record<string, unknown>;
}

function assertLive(ctx: PluginBackendContext, signal: AbortSignal | undefined): void {
  if (ctx.signal.aborted || signal?.aborted) {
    throw new Error("The Learning Path plugin is shutting down; no change was made.");
  }
}

export function toModelSpec(model: ArchitectModelConfig): PluginModelSpec {
  return {
    provider: model.provider,
    id: model.id,
    ...(model.thinkingLevel === undefined ? {} : { thinkingLevel: model.thinkingLevel }),
  };
}

function sourceSummary(source: UploadedSourceReference): Record<string, unknown> {
  return {
    sourceId: source.sourceId,
    name: source.name,
    byteSize: source.byteSize,
    uploadedAt: source.uploadedAt,
    sha256: source.sha256,
  };
}

/** `list_uploaded_sources`: metadata only, scoped to the active conversation. */
function listUploadedSourcesTool(
  ctx: PluginBackendContext,
  options: ArchitectAgentOptions,
): PluginAgentTool {
  return {
    name: "list_uploaded_sources",
    description:
      "List the uploaded sources attached to this Architect conversation (Markdown converted from " +
      "the learner's PDFs or UTF-8 files). Returns sourceId, name, byteSize and uploadedAt for each; " +
      "use read_uploaded_source_chunk to read the text. An empty list means no uploaded sources are " +
      "attached to this path conversation.",
    parameters: objectSchema({}),
    execute: async (_toolCallId, _params, signal) => {
      assertLive(ctx, signal);
      const sources = architectAccess(options.store, options.activeChatId()).listed;
      return textResult(
        { sources: sources.map(sourceSummary) },
        JSON.stringify({ sources: sources.map(sourceSummary) }),
      );
    },
  };
}

/** `read_uploaded_source_chunk`: bounded character windows, never the whole book. */
function readUploadedSourceChunkTool(
  ctx: PluginBackendContext,
  options: ArchitectAgentOptions,
): PluginAgentTool {
  return {
    name: "read_uploaded_source_chunk",
    description:
      "Read one bounded chunk of an uploaded source attached to this conversation (or filed in " +
      "its path workspace) by sourceId. Offsets count UTF-16 characters. " +
      `Returns text, chunkStart, chunkEnd, totalCharacters and nextOffset (null at the end); ` +
      `pass nextOffset as offset to continue. At most ${MAX_SOURCE_CHUNK_CHARS} characters per call.`,
    parameters: objectSchema(
      {
        sourceId: { type: "string", description: "The sourceId from list_uploaded_sources or get_learning_path." },
        offset: {
          type: "integer",
          minimum: 0,
          description: "Character offset to start at; defaults to 0.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: MAX_SOURCE_CHUNK_CHARS,
          description: `Maximum characters to return; defaults to ${DEFAULT_SOURCE_CHUNK_CHARS}.`,
        },
      },
      ["sourceId"],
    ),
    execute: async (_toolCallId, rawParams, signal) => {
      assertLive(ctx, signal);
      try {
        const params = readObject(rawParams);
        if (typeof params.sourceId !== "string") throw new Error("sourceId must be a UUID string.");
        if (!isSourceId(params.sourceId)) {
          throw new Error("Invalid source ID: expected a UUID.");
        }
        const offset = params.offset ?? 0;
        const limit = params.limit ?? DEFAULT_SOURCE_CHUNK_CHARS;
        if (!Number.isSafeInteger(offset) || (offset as number) < 0) {
          throw new Error("offset must be a non-negative integer.");
        }
        if (!Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > MAX_SOURCE_CHUNK_CHARS) {
          throw new Error(`limit must be an integer between 1 and ${MAX_SOURCE_CHUNK_CHARS}.`);
        }
        const chatId = options.activeChatId();
        // Authorize before touching file content: an unreadable id never
        // reads the source file, so no content leaks through the error.
        const access = architectAccess(options.store, chatId);
        const normalizedId = normalizeSourceId(params.sourceId);
        const reference = access.readableById.get(normalizedId);
        if (reference === undefined) {
          const known = access.listed
            .map((source) => `${source.sourceId} (${source.name})`)
            .join(", ");
          throw new Error(
            `Unknown uploaded source "${params.sourceId}". Known sources: ${known || "none"}.`,
          );
        }
        const markdown = options.store.readSource(normalizedId);
        if (markdown === null) {
          throw new Error(
            `Uploaded source "${normalizedId}" (${reference.name}) is listed for this conversation but has no readable content.`,
          );
        }
        const start = Math.min(offset as number, markdown.length);
        const end = Math.min(start + (limit as number), markdown.length);
        const name = reference.name;
        const result = {
          sourceId: normalizedId,
          name,
          chunkStart: start,
          chunkEnd: end,
          totalCharacters: markdown.length,
          nextOffset: end < markdown.length ? end : null,
          text: markdown.slice(start, end),
        };
        return textResult(result, JSON.stringify(result));
      } catch (error) {
        // Bad arguments and unknown ids are model-correctable, not crashes.
        if (error instanceof Error) return errorResult(error.message);
        throw error;
      }
    },
  };
}

/** Give the model a concrete, shallow draft contract rather than asking it to
 * serialize the entire persisted LearningPath (timestamps, state and empty arrays).
 * The same tool accepts full paths for backwards-compatible refinement. */
const sourceAnchorSchema = objectSchema({
  reference: { type: "string", description: "Exact title of a source in sourceSpine." },
  chapter: { type: "string" }, section: { type: "string" }, pages: { type: "string" },
  sourceId: { type: "string", description: "UUID of an uploaded source in this path's spine (from list_uploaded_sources or read_uploaded_source_chunk)." },
  locator: objectSchema({
    offset: { type: "integer", minimum: 0, description: "UTF-16 offset into that source's converted Markdown, as observed in a chunk read; not a PDF page." },
    length: { type: "integer", minimum: 1, description: "Optional window length in UTF-16 code units." },
  }, ["offset"]),
}, ["reference"]);
const SERVER_OWNED = "Server-owned learner state: ignored for existing nodes, omit for new nodes.";
const nodeDraftSchema = objectSchema({
  id: { type: "string", description: "Only for refinement: existing node id from get_learning_path. New node ids are server-generated." },
  type: { type: "string", enum: NODE_TYPES },
  title: { type: "string" }, goal: { type: "string" },
  sourceAnchor: sourceAnchorSchema,
  lightPreReading: { type: "string" },
  artifactConfig: objectSchema({
    type: { type: "string", enum: ARTIFACT_TYPES }, instructions: { type: "string" },
  }, ["type"]),
  artifactNote: { type: "string" },
  interleavesNodeIds: { type: "array", items: { type: "string" }, description: "Optional; defaults to the two preceding nodes for new nodes." },
  progression: { type: "string", enum: PROGRESSION_STATES, description: SERVER_OWNED },
  childSessions: { type: "array", items: { type: "object", additionalProperties: true }, description: SERVER_OWNED },
  errors: { type: "array", items: { type: "object", additionalProperties: true }, description: SERVER_OWNED },
  pivotSuggestions: { type: "array", items: { type: "object", additionalProperties: true }, description: SERVER_OWNED },
}, ["type", "title", "goal", "sourceAnchor"]);
const moduleDraftSchema = objectSchema({
  id: { type: "string", description: "Only for refinement: existing module id from get_learning_path." },
  title: { type: "string" }, goal: { type: "string" },
  nodes: { type: "array", minItems: 1, items: nodeDraftSchema },
}, ["title", "nodes"]);
const sourceSpineSchema = objectSchema({
  mode: { type: "string", enum: ["canonical", "uploaded"] },
  references: { type: "array", minItems: 1, items: objectSchema({
    title: { type: "string" }, kind: { type: "string", enum: ["textbook", "course", "specification"] },
    author: { type: "string" }, edition: { type: "string" },
  }, ["title", "kind"]) },
  sources: { type: "array", minItems: 1, items: objectSchema({
    sourceId: { type: "string" }, name: { type: "string" }, uploadedAt: { type: "string" },
    byteSize: { type: "integer" }, sha256: { type: "string" },
  }, ["sourceId", "name", "uploadedAt"]) },
  supplements: { type: "array", items: { type: "object", additionalProperties: true } },
}, ["mode"]);

/** Editable node fields of the incremental tool. Ids, progression, child
 * sessions, errors and pivots are learner- or server-owned and never inputs. */
const nodePatchSchema = objectSchema({
  title: { type: "string", description: "Node title." },
  type: { type: "string", enum: NODE_TYPES, description: "Node type." },
  goal: { type: "string", description: "What the learner should be able to do after the node." },
  sourceAnchor: sourceAnchorSchema,
  lightPreReading: { type: "string", description: "Short self-directed orientation before the node." },
  artifactConfig: objectSchema({
    type: { type: "string", enum: ARTIFACT_TYPES }, instructions: { type: "string" },
  }, ["type"]),
  artifactNote: { type: "string", description: "Note about the artifact recorded on the node." },
  interleavesNodeIds: {
    type: "array",
    items: { type: "string" },
    description: "Earlier node ids this node recalls. Omit to keep (new nodes default to the two preceding nodes).",
  },
});

const UPDATE_OPS = [
  "setPathMeta", "addModule", "updateModule", "removeModule",
  "addNode", "updateNode", "removeNode", "moveNode", "setSourceSpine",
] as const;
type UpdateOpName = (typeof UPDATE_OPS)[number];

/** One operation: `op` plus only that op's fields, validated by hand in execute
 * so a bad id gets a model-correctable error instead of a schema rejection. */
const updateOperationSchema = objectSchema({
  op: { type: "string", enum: UPDATE_OPS, description: "The change to apply; each op reads only its own fields." },
  title: { type: "string", description: "setPathMeta, addModule, updateModule: the new title." },
  goal: { type: "string", description: "setPathMeta, updateModule: the new goal." },
  moduleId: { type: "string", description: "updateModule, removeModule, addNode, updateNode, removeNode: target module id from get_learning_path." },
  nodeId: { type: "string", description: "updateNode, removeNode, moveNode: target node id from get_learning_path." },
  afterModuleId: { type: "string", description: "addModule: insert after this module instead of at the end." },
  afterNodeId: { type: "string", description: "addNode, updateNode, moveNode: place the node after this node id." },
  moveToModuleId: { type: "string", description: "updateNode: move the node into this module." },
  toModuleId: { type: "string", description: "moveNode: the module to move the node into." },
  node: { ...nodePatchSchema, description: "addNode: the new node. title, type, goal and sourceAnchor are required." },
  patch: { ...nodePatchSchema, description: "updateNode: only the node fields to change." },
  sourceSpine: { ...sourceSpineSchema, description: "setSourceSpine: the complete replacement source spine." },
});

/** A model-correctable problem with a draft; reported to the model, never thrown out of the tool. */
class DraftError extends Error {}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Heal common weak-model argument shapes before schema validation: a single
 * `{ path }` wrapper, and nested `modules`/`sourceSpine` sent as JSON strings.
 * Well-formed arguments are returned unchanged (same reference). */
export function normalizeDraftArguments(args: unknown): unknown {
  if (!isRecord(args)) return args;
  let value = args;
  if (value.id === undefined && value.title === undefined && isRecord(value.path)) value = value.path;
  let healed: Record<string, unknown> | null = null;
  for (const key of ["modules", "sourceSpine"] as const) {
    const raw = value[key];
    if (typeof raw !== "string") continue;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (key === "modules" ? Array.isArray(parsed) : isRecord(parsed)) {
        healed ??= { ...value };
        healed[key] = parsed;
      }
    } catch {
      // Unhealable: leave it for validation to reject with a precise message.
    }
  }
  return healed ?? value;
}

/** The Architect's view of a path's node-linked workspace material: kind and
 * title only, plus the sourceId of source items so the existing chunked
 * `read_uploaded_source_chunk` tool reads them. Content never leaves the store
 * through this listing — the Architect gains no whole-document read. */
function workspaceOutline(store: LearningPathStore, pathId: string): Record<string, unknown> | null {
  const items = (store.workspace(pathId)?.items ?? []).filter((item) =>
    item.links.some((link) => link.to !== "space"),
  );
  if (items.length === 0) return null;
  return {
    items: items.map((item) => ({
      kind: item.kind,
      title: item.title,
      ...(item.sourceId === undefined ? {} : { sourceId: item.sourceId }),
      linkedTo: item.links.filter((link) => link.to !== "space").map((link) => link.to),
    })),
  };
}

/** Compact, id-bearing view of a path: exactly what refinement must echo back. */
function pathOutline(path: LearningPath): Record<string, unknown> {
  return {
    id: path.id,
    title: path.title,
    goal: path.goal,
    sourceSpine: path.sourceSpine,
    ...(path.artifactDefault ? { artifactDefault: path.artifactDefault } : {}),
    modules: path.modules.map((module) => ({
      id: module.id,
      title: module.title,
      ...(module.goal === undefined ? {} : { goal: module.goal }),
      nodes: module.nodes.map((node) => ({
        id: node.id,
        type: node.type,
        title: node.title,
        goal: node.goal,
        sourceAnchor: node.sourceAnchor,
        ...(node.lightPreReading === undefined ? {} : { lightPreReading: node.lightPreReading }),
        ...(node.artifactConfig ? { artifactConfig: node.artifactConfig } : {}),
        interleavesNodeIds: node.interleavesNodeIds,
        progression: node.progression,
      })),
    })),
  };
}

/** An edited node that keeps its human anchor keeps its machine link too:
 * a refinement that does not touch the anchor must not silently drop the
 * sourceId/locator (the model rarely echoes fields it did not change). A
 * rewritten anchor is a new claim and must carry its own link. */
function preserveAnchorLocator(previous: SourceAnchor | undefined, next: unknown): unknown {
  if (previous?.sourceId === undefined || !isRecord(next)) return next;
  if (next.sourceId !== undefined || next.locator !== undefined) return next;
  const unchanged =
    next.reference === previous.reference &&
    next.chapter === previous.chapter &&
    next.section === previous.section &&
    next.pages === previous.pages;
  if (!unchanged) return next;
  return {
    ...next,
    sourceId: previous.sourceId,
    ...(previous.locator === undefined ? {} : { locator: previous.locator }),
  };
}

/** Complete the server-owned fields without changing existing learner state on refinement. */
function completeDraft(args: Record<string, unknown>, existing: LearningPath | null, chatId: string | null): Record<string, unknown> {
  const modules = args.modules;
  if (!Array.isArray(modules)) return { ...args, id: args.id ?? randomUUID(), architectChatId: chatId };
  const previousNodes = new Map(existing?.modules.flatMap(module => module.nodes.map(node => [node.id, node] as const)) ?? []);
  const previousModules = new Map(existing?.modules.map(module => [module.id, module] as const) ?? []);
  const preceding: string[] = [];
  if (existing) {
    const suppliedModules = new Set(modules.map(module => module?.id));
    const missingModules = existing.modules.map(module => module.id).filter(id => !suppliedModules.has(id));
    const suppliedNodes = new Set(modules.flatMap(module => Array.isArray(module?.nodes) ? module.nodes.map((node: { id?: unknown }) => node?.id) : []));
    const missingNodes = [...previousNodes.keys()].filter(id => !suppliedNodes.has(id));
    if (missingModules.length > 0 || missingNodes.length > 0) {
      throw new DraftError(
        "Refinement must include every existing module and node id; nothing was written. " +
          (missingModules.length > 0 ? `Missing module ids: ${missingModules.join(", ")}. ` : "") +
          (missingNodes.length > 0 ? `Missing node ids: ${missingNodes.join(", ")}. ` : "") +
          `Call get_learning_path with id "${existing.id}" for the current outline.`,
      );
    }
  }
  return {
    // Path-level preferences the draft does not mention survive refinement.
    ...(existing && existing.artifactDefault !== undefined ? { artifactDefault: existing.artifactDefault } : {}),
    ...args,
    // Grouping is learner-owned; neither an omitted field nor a stale draft can change it.
    tags: existing?.tags,
    folder: existing?.folder,
    id: args.id ?? randomUUID(),
    architectChatId: chatId,
    modules: modules.map((rawModule) => {
      if (!isRecord(rawModule)) return rawModule;
      const module = rawModule;
      const old = typeof module.id === "string" ? previousModules.get(module.id) : undefined;
      return {
        ...old, ...module, id: module.id ?? randomUUID(),
        nodes: Array.isArray(module.nodes) ? module.nodes.map((rawNode) => {
          if (!isRecord(rawNode)) return rawNode;
          const node = rawNode;
          const oldNode = typeof node.id === "string" ? previousNodes.get(node.id) : undefined;
          const id = node.id ?? randomUUID();
          // Learner state belongs to the store once a node exists: progress, child-chat
          // links, errors and pivots recorded since the model last looked must survive.
          const complete = {
            ...oldNode, ...node, id,
            sourceAnchor: preserveAnchorLocator(oldNode?.sourceAnchor, node.sourceAnchor),
            progression: oldNode?.progression ?? node.progression ?? "unstarted",
            interleavesNodeIds: node.interleavesNodeIds ?? oldNode?.interleavesNodeIds ?? preceding.slice(-2),
            childSessions: oldNode?.childSessions ?? node.childSessions ?? [],
            errors: oldNode?.errors ?? node.errors ?? [],
            pivotSuggestions: oldNode?.pivotSuggestions ?? node.pivotSuggestions ?? [],
          };
          preceding.push(id as string);
          return complete;
        }) : module.nodes,
      };
    }),
  };
}

/** `get_learning_path`: the id-bearing outline the Architect needs to refine a path. */
function getLearningPathTool(
  ctx: PluginBackendContext,
  options: ArchitectAgentOptions,
): PluginAgentTool {
  return {
    name: "get_learning_path",
    description:
      "Read the current outline of a learning path, including path, module and node ids. " +
      "Call this before refining a path: update_learning_path takes these ids, and save_learning_path " +
      "must echo every existing module and node id. " +
      "The outline lists the learner's node-linked workspace material by kind and title only; read a " +
      "source item with read_uploaded_source_chunk using its sourceId. " +
      "Without id, returns the path most recently saved by this conversation, or the list of paths.",
    parameters: objectSchema({
      id: { type: "string", description: "Path id; omit for this conversation's path." },
    }),
    execute: async (_toolCallId, rawParams, signal) => {
      assertLive(ctx, signal);
      const params = isRecord(rawParams) ? rawParams : {};
      const chatId = options.activeChatId();
      let path: LearningPath | null = null;
      if (typeof params.id === "string") {
        const candidate = options.store.path(params.id);
        // Outlining is restricted to owned paths: a path another conversation
        // saved, an ownerless legacy path and an unknown id all get the same
        // scoped error and leak no metadata. A null conversation id owns
        // nothing, matching the save tool's refusal without a conversation.
        path = candidate && chatId !== null && candidate.architectChatId === chatId ? candidate : null;
      } else if (chatId) {
        path = options.store
          .paths()
          .filter((candidate) => candidate.architectChatId === chatId)
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0] ?? null;
      }
      if (!path) {
        // Discovery is scoped to the conversation's own paths: a foreign or
        // unknown id gets the same error and never lists other conversations'
        // paths (their ids and titles are metadata this conversation must not see).
        const known = architectAccess(options.store, chatId).ownedPaths.map((candidate) => ({
          id: candidate.id,
          title: candidate.title,
        }));
        if (typeof params.id === "string") {
          return errorResult(`Unknown learning path "${params.id}". Known paths: ${JSON.stringify(known)}`);
        }
        return textResult({ paths: known }, JSON.stringify({ paths: known }));
      }
      const workspace = workspaceOutline(options.store, path.id);
      const outline = { ...pathOutline(path), ...(workspace === null ? {} : { workspace }) };
      return textResult({ path: outline }, JSON.stringify(outline));
    },
  };
}

function pathRevision(path: LearningPath): string {
  return createHash("sha256").update(JSON.stringify(path)).digest("hex");
}

/** The model-facing write summary shared by the save and update tools: counts
 * plus the id-bearing outline, so the next call can name real ids. */
function pathSavedResult(saved: LearningPath, created: boolean): AgentToolResult<Record<string, unknown>> {
  const nodes = saved.modules.reduce((total, module) => total + module.nodes.length, 0);
  return textResult(
    {
      pathId: saved.id,
      title: saved.title,
      created,
      modules: saved.modules.length,
      nodes,
      updatedAt: saved.updatedAt,
    },
    `${created ? "Created" : "Updated"} learning path "${saved.title}" (${saved.id}) with ` +
      `${saved.modules.length} module(s) and ${nodes} node(s). Outline with ids: ` +
      JSON.stringify({
        id: saved.id,
        modules: saved.modules.map((module) => ({
          id: module.id,
          title: module.title,
          nodes: module.nodes.map((node) => ({ id: node.id, title: node.title })),
        })),
      }),
  );
}

/** The first save-time source problem as a model-facing message. */
function draftSourceMessage(problem: DraftSourceProblem, approval: boolean): string {
  if (problem.kind === "unauthorized") {
    return approval
      ? `Source spine references uploaded source "${problem.sourceId}" (${problem.name}), which is not attached to this Architect conversation. ` +
          "Call list_uploaded_sources and use a listed sourceId."
      : "Source spine references an uploaded source unavailable to this Architect conversation.";
  }
  return `Source spine references uploaded source "${problem.sourceId}" (${problem.name}), which is not stored. ` +
    "Call list_uploaded_sources and use a real sourceId.";
}

/** The first save-time anchor problem as a model-facing message. */
function anchorSourceMessage(problem: AnchorSourceProblem, approval: boolean): string {
  const where = `Node "${problem.nodeId}" anchors uploaded source "${problem.sourceId}"`;
  switch (problem.kind) {
    case "unauthorized":
      return approval
        ? `${where} (${problem.name}), which is not attached to this Architect conversation. Call list_uploaded_sources and use a listed sourceId, or drop the anchor's sourceId/locator.`
        : `Node "${problem.nodeId}" anchors an uploaded source unavailable to this Architect conversation.`;
    case "missing":
      return `${where} (${problem.name}), which is not stored. Call list_uploaded_sources and use a real sourceId.`;
    case "outOfBounds":
      return (
        `${where} (${problem.name}) at offset ${problem.offset}` +
        `${problem.length === undefined ? "" : ` length ${problem.length}`}, beyond its ${problem.total} characters of converted Markdown. ` +
        "Read the source with read_uploaded_source_chunk and use an observed offset: a locator is a UTF-16 window into converted text, not a PDF page number."
      );
  }
}

/** The frontend approves a specific committed tool result, never caller-supplied path data. */
export function approveChatPathProposal(store: LearningPathStore, chatId: string, proposal: ChatPathProposal): LearningPath {
  const existing = store.path(proposal.path.id);
  if (existing ? existing.architectChatId !== chatId || pathRevision(existing) !== proposal.baseRevision : proposal.baseRevision !== null) {
    throw new Error("This proposal is no longer current. Ask the Architect for a new proposal before saving.");
  }
  const now = new Date().toISOString();
  const path = parseLearningPath({ ...proposal.path, architectChatId: chatId, createdAt: existing?.createdAt ?? now, updatedAt: now });
  // Authorization is recomputed at approval time: the persisted scope decides,
  // never the staging-time check that accepted the proposal.
  const access = architectAccess(store, chatId);
  const problems = assertDraftSources(store, access, uploadedSpineSources(path.sourceSpine));
  if (problems.length > 0) {
    throw new DraftError(draftSourceMessage(problems[0]!, true));
  }
  const anchorProblems = assertAnchorSources(store, access, path);
  if (anchorProblems.length > 0) {
    throw new DraftError(anchorSourceMessage(anchorProblems[0]!, true));
  }
  return store.savePath(path);
}

/** `save_learning_path`: validate, link to the conversation, persist atomically. */
function saveLearningPathTool(
  ctx: PluginBackendContext,
  options: ArchitectAgentOptions,
  jsonInput = false,
  requiresApproval = false,
): PluginAgentTool {
  return {
    name: jsonInput ? "save_learning_path_json" : "save_learning_path",
    description: (requiresApproval ? "Stage a proposal for the learner to review; this tool never saves. " : "") + (jsonInput
      ? "Fallback if the structured tool cannot transmit nested arrays. Pass ONE valid JSON object as " +
        "the draftJson string (not XML/DSML tags or prose). The server parses and validates it, " +
        "adds ids, timestamps and node state, then saves atomically."
      : "Save a path draft. Supply title, goal, sourceSpine and modules with semantic node " +
        "fields (type, title, goal, sourceAnchor OBJECT). The server adds ids, timestamps, " +
        "unstarted progression, empty state arrays and interleaving with preceding nodes. " +
        "For refinement call get_learning_path first and include the existing path, module and node ids; " +
        "learner state on existing nodes is always preserved. " +
        "Do not emit XML tags, a JSON string or prose. Invalid drafts are rejected without writing."),
    ...(requiresApproval ? { endRun: true } : {}),
    parameters: jsonInput ? objectSchema({
      draftJson: { type: "string", description: "JSON object with title, goal, sourceSpine and modules; no markup or code fences." },
    }, ["draftJson"]) : objectSchema({
      id: { type: "string", description: "Only for refinement: the existing path id." },
      title: { type: "string" }, goal: { type: "string" },
      sourceSpine: sourceSpineSchema,
      modules: { type: "array", minItems: 1, items: moduleDraftSchema },
      createdAt: { type: "string", description: "Optional legacy field; the server supplies this for new drafts." },
      updatedAt: { type: "string", description: "Optional legacy field; the server always updates this." },
      architectChatId: { type: "string", description: "Optional legacy field; the server links the active conversation." },
      artifactDefault: { type: "string", enum: ARTIFACT_TYPES },
    }, ["title", "goal", "sourceSpine", "modules"]),
    ...(jsonInput ? {} : { prepareArguments: (args: unknown) => normalizeDraftArguments(args) }),
    execute: async (_toolCallId, rawParams, signal) => {
      assertLive(ctx, signal);
      const activeChatId = options.activeChatId();
      const chatId = requiresApproval ? null : activeChatId;
      if (!requiresApproval && !chatId) {
        return errorResult(
          "No active Architect conversation. Open or create an Architect conversation before saving a path.",
        );
      }
      let parsed: LearningPath;
      try {
        let args = readObject(rawParams);
        if (jsonInput) {
          if (typeof args.draftJson !== "string" || args.draftJson.length > 200_000) {
            return errorResult("draftJson must be a JSON string of at most 200000 characters.");
          }
          try {
            args = readObject(JSON.parse(args.draftJson));
          } catch {
            return errorResult("draftJson must contain one valid JSON object (no code fences or tool-call tags).");
          }
        }
        args = readObject(normalizeDraftArguments(args));
        const existing = typeof args.id === "string" ? options.store.path(args.id) : null;
        if (existing && existing.architectChatId !== activeChatId) {
          return errorResult("This learning path belongs to another Architect conversation and cannot be updated here.");
        }
        const candidateChatId = requiresApproval ? activeChatId : chatId;
        const candidate = completeDraft(args, existing, candidateChatId);
        if (requiresApproval && Array.isArray(candidate.modules)) {
          // The model may propose structure, but never native links or learner state.
          const prior = new Map(existing?.modules.flatMap((module) => module.nodes.map((node) => [node.id, node] as const)));
          for (const module of candidate.modules) {
            if (!isRecord(module) || !Array.isArray(module.nodes)) continue;
            for (const node of module.nodes) {
              if (!isRecord(node)) continue;
              const saved = typeof node.id === "string" ? prior.get(node.id) : undefined;
              node.progression = saved?.progression ?? "unstarted";
              node.childSessions = saved?.childSessions ?? [];
              node.errors = saved?.errors ?? [];
              node.pivotSuggestions = saved?.pivotSuggestions ?? [];
            }
          }
        }
        const now = new Date().toISOString();
        candidate.createdAt = existing?.createdAt ?? candidate.createdAt ?? now;
        candidate.updatedAt = now;
        candidate.architectChatId = requiresApproval ? null : chatId;
        parsed = parseLearningPath(candidate);
        // The persisted scope decides, never the model's claims: chat-origin
        // staging authorizes against the staging conversation (its own path,
        // documented exception to the null-chat rule) and approval recomputes.
        const access = architectAccess(options.store, requiresApproval ? activeChatId : chatId);
        const problems = assertDraftSources(options.store, access, uploadedSpineSources(parsed.sourceSpine));
        if (problems.length > 0) {
          return errorResult(draftSourceMessage(problems[0]!, false));
        }
        const anchorProblems = assertAnchorSources(options.store, access, parsed);
        if (anchorProblems.length > 0) {
          return errorResult(anchorSourceMessage(anchorProblems[0]!, false));
        }
        assertLive(ctx, signal);
      } catch (error) {
        if (error instanceof DomainValidationError) {
          const issues = error.issues
            .slice(0, 12)
            .map((issue) => `${issue.path}: ${issue.message}`)
            .join("; ");
          return errorResult(`Learning path rejected; nothing was written. ${issues}`);
        }
        if (error instanceof StoreError) return errorResult(error.message);
        if (error instanceof DraftError) return errorResult(error.message);
        throw error;
      }

      if (requiresApproval) {
        const existing = options.store.path(parsed.id);
        return textResult(
          { path: parsed, baseRevision: existing ? pathRevision(existing) : null } satisfies ChatPathProposal,
          `Proposed learning path "${parsed.title}". The learner can review and approve it in the Path Architect. Nothing was saved.`,
        );
      }
      const created = options.store.path(parsed.id) === null;
      const saved = options.store.savePath(parsed);
      options.onPathSaved?.(saved, created);
      return pathSavedResult(saved, created);
    },
  };
}

/** Deep-mutable view of a parsed path, so operations edit one working copy and
 * a learner-owned field nobody named stays exactly as the store had it. */
type Mutable<T> = T extends readonly (infer U)[]
  ? Mutable<U>[]
  : T extends object
    ? { -readonly [K in keyof T]: Mutable<T[K]> }
    : T;
type MutablePath = Mutable<LearningPath>;
type MutableModule = MutablePath["modules"][number];
type MutableNode = MutableModule["nodes"][number];

/** Bounded id list for an error: enough to correct the call, never a dump. */
const shortIds = (ids: readonly string[]): string => {
  if (ids.length === 0) return "none";
  const shown = ids.slice(0, 12);
  return shown.join(", ") + (ids.length > shown.length ? `, and ${ids.length - shown.length} more` : "");
};

const idContext = (path: MutablePath): string =>
  `Valid module ids: ${shortIds(path.modules.map((module) => module.id))}. ` +
  `Valid node ids: ${shortIds(path.modules.flatMap((module) => module.nodes.map((node) => node.id)))}.`;

const requiredText = (record: Record<string, unknown>, key: string, at: string, what: string): string => {
  const value = record[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new DraftError(`${at}: "${key}" is required (${what}).`);
  }
  return value;
};

const optionalText = (record: Record<string, unknown>, key: string, at: string): string | undefined => {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim() === "") {
    throw new DraftError(`${at}: "${key}" must be a non-empty string when given.`);
  }
  return value;
};

const findModule = (path: MutablePath, moduleId: string, at: string): MutableModule => {
  const found = path.modules.find((module) => module.id === moduleId);
  if (!found) throw new DraftError(`${at}: unknown module id "${moduleId}". ${idContext(path)}`);
  return found;
};

const findNode = (
  path: MutablePath,
  nodeId: string,
  at: string,
): { module: MutableModule; node: MutableNode; index: number } => {
  for (const module of path.modules) {
    const index = module.nodes.findIndex((node) => node.id === nodeId);
    if (index >= 0) return { module, node: module.nodes[index]!, index };
  }
  throw new DraftError(`${at}: unknown node id "${nodeId}". ${idContext(path)}`);
};

const NODE_PATCH_FIELDS = [
  "title", "type", "goal", "sourceAnchor", "lightPreReading",
  "artifactConfig", "artifactNote", "interleavesNodeIds",
] as const;

const readInterleaveIds = (value: unknown, path: MutablePath, at: string, selfId: string): string[] => {
  if (!Array.isArray(value)) {
    throw new DraftError(`${at}: "interleavesNodeIds" must be an array of node ids.`);
  }
  const known = path.modules.flatMap((module) => module.nodes.map((node) => node.id));
  return value.map((entry) => {
    if (typeof entry !== "string") {
      throw new DraftError(`${at}: "interleavesNodeIds" must contain node id strings.`);
    }
    if (entry === selfId) {
      throw new DraftError(`${at}: "interleavesNodeIds" must not include the node itself.`);
    }
    if (!known.includes(entry)) {
      throw new DraftError(`${at}: "interleavesNodeIds" references unknown node id "${entry}". ${idContext(path)}`);
    }
    return entry;
  });
};

/** Apply only the model-editable fields; every other node field is learner state. */
const applyNodePatch = (
  path: MutablePath,
  node: MutableNode,
  patch: Record<string, unknown>,
  at: string,
): void => {
  for (const key of Object.keys(patch)) {
    if (!(NODE_PATCH_FIELDS as readonly string[]).includes(key)) {
      throw new DraftError(
        `${at}: "${key}" is not an editable node field. Editable: ${NODE_PATCH_FIELDS.join(", ")}. ` +
          "Learner state (progression, child sessions, errors, pivots) is preserved by the server.",
      );
    }
  }
  if (patch.title !== undefined) node.title = requiredText(patch, "title", at, "the node title");
  if (patch.type !== undefined) {
    const type = requiredText(patch, "type", at, "the node type");
    if (!(NODE_TYPES as readonly string[]).includes(type)) {
      throw new DraftError(`${at}: unknown node type "${type}". Valid types: ${NODE_TYPES.join(", ")}.`);
    }
    node.type = type as MutableNode["type"];
  }
  if (patch.goal !== undefined) node.goal = requiredText(patch, "goal", at, "the node goal");
  if (patch.sourceAnchor !== undefined) {
    if (!isRecord(patch.sourceAnchor)) {
      throw new DraftError(`${at}: "sourceAnchor" must be an object with at least a reference.`);
    }
    // An unchanged human anchor keeps its machine link, exactly as on save.
    node.sourceAnchor = preserveAnchorLocator(node.sourceAnchor, patch.sourceAnchor) as MutableNode["sourceAnchor"];
  }
  if (patch.lightPreReading !== undefined) {
    node.lightPreReading = requiredText(patch, "lightPreReading", at, "the pre-reading pointer");
  }
  if (patch.artifactConfig !== undefined) {
    if (patch.artifactConfig !== null && !isRecord(patch.artifactConfig)) {
      throw new DraftError(`${at}: "artifactConfig" must be an object or null.`);
    }
    node.artifactConfig = patch.artifactConfig as MutableNode["artifactConfig"];
  }
  if (patch.artifactNote !== undefined) {
    node.artifactNote = requiredText(patch, "artifactNote", at, "the artifact note");
  }
  if (patch.interleavesNodeIds !== undefined) {
    node.interleavesNodeIds = readInterleaveIds(patch.interleavesNodeIds, path, at, node.id);
  }
};

const relocateNode = (
  path: MutablePath,
  node: MutableNode,
  toModuleId: string,
  afterNodeId: string | undefined,
  at: string,
): void => {
  if (afterNodeId === node.id) {
    throw new DraftError(`${at}: "afterNodeId" must not be the node being moved.`);
  }
  const target = findModule(path, toModuleId, at);
  for (const module of path.modules) {
    const index = module.nodes.findIndex((candidate) => candidate.id === node.id);
    if (index >= 0) {
      module.nodes.splice(index, 1);
      break;
    }
  }
  let index = target.nodes.length;
  if (afterNodeId !== undefined) {
    const after = target.nodes.findIndex((candidate) => candidate.id === afterNodeId);
    if (after < 0) {
      throw new DraftError(
        `${at}: afterNodeId "${afterNodeId}" is not in module "${toModuleId}". ` +
          `Node ids of that module: ${shortIds(target.nodes.map((candidate) => candidate.id))}.`,
      );
    }
    index = after + 1;
  }
  target.nodes.splice(index, 0, node);
};

/** Learner-owned history a node carries. The Architect never deletes it, so a
 * removeNode that would is refused instead of silently spliced away. */
const learnerStateOn = (node: MutableNode): string[] => {
  const state: string[] = [];
  if (node.progression !== "unstarted") state.push(`progression "${node.progression}"`);
  if (node.childSessions.length > 0) {
    state.push(
      `${node.childSessions.length} child session link(s) (${node.childSessions.map((session) => session.chatId).join(", ")})`,
    );
  }
  if (node.errors.length > 0) state.push(`${node.errors.length} error entr${node.errors.length === 1 ? "y" : "ies"}`);
  if (node.pivotSuggestions.length > 0) state.push(`${node.pivotSuggestions.length} pivot suggestion(s)`);
  if (node.artifactNote !== undefined) state.push("an artifact note");
  return state;
};

/** Apply one operation to the working path; a bad id throws a DraftError that
 * names it, so the tool reports instead of writing a half-applied batch. */
const applyUpdateOperation = (path: MutablePath, raw: unknown, label: string): void => {
  if (!isRecord(raw)) throw new DraftError(`${label}: each operation must be an object.`);
  const op = raw.op;
  if (typeof op !== "string" || !(UPDATE_OPS as readonly string[]).includes(op)) {
    throw new DraftError(`${label}: unknown op ${JSON.stringify(op)}. Valid ops: ${UPDATE_OPS.join(", ")}.`);
  }
  const at = `${label} (${op})`;
  switch (op as UpdateOpName) {
    case "setPathMeta": {
      const title = optionalText(raw, "title", at);
      const goal = optionalText(raw, "goal", at);
      if (title === undefined && goal === undefined) {
        throw new DraftError(`${at}: give "title", "goal" or both.`);
      }
      if (title !== undefined) path.title = title;
      if (goal !== undefined) path.goal = goal;
      return;
    }
    case "addModule": {
      const title = requiredText(raw, "title", at, "the new module title");
      const afterModuleId = optionalText(raw, "afterModuleId", at);
      const index = afterModuleId === undefined
        ? path.modules.length
        : path.modules.indexOf(findModule(path, afterModuleId, at)) + 1;
      path.modules.splice(index, 0, { id: randomUUID(), title, nodes: [] });
      return;
    }
    case "updateModule": {
      const module = findModule(path, requiredText(raw, "moduleId", at, "the module to update"), at);
      const title = optionalText(raw, "title", at);
      const goal = optionalText(raw, "goal", at);
      if (title === undefined && goal === undefined) {
        throw new DraftError(`${at}: give "title", "goal" or both.`);
      }
      if (title !== undefined) module.title = title;
      if (goal !== undefined) module.goal = goal;
      return;
    }
    case "removeModule": {
      const moduleId = requiredText(raw, "moduleId", at, "the module to remove");
      const module = findModule(path, moduleId, at);
      if (module.nodes.length > 0) {
        throw new DraftError(
          `${at}: module "${moduleId}" still has ${module.nodes.length} node(s). ` +
            "Remove or move them first (removeNode, moveNode), or keep the module.",
        );
      }
      path.modules.splice(path.modules.indexOf(module), 1);
      return;
    }
    case "addNode": {
      const module = findModule(path, requiredText(raw, "moduleId", at, "the module to add the node to"), at);
      const draft = raw.node;
      if (!isRecord(draft)) {
        throw new DraftError(`${at}: "node" must be an object with title, type, goal and sourceAnchor.`);
      }
      const title = requiredText(draft, "title", at, "the node title");
      const type = requiredText(draft, "type", at, "the node type");
      if (!(NODE_TYPES as readonly string[]).includes(type)) {
        throw new DraftError(`${at}: unknown node type "${type}". Valid types: ${NODE_TYPES.join(", ")}.`);
      }
      const goal = requiredText(draft, "goal", at, "the node goal");
      if (!isRecord(draft.sourceAnchor)) {
        throw new DraftError(`${at}: "node.sourceAnchor" must be an object (reference required).`);
      }
      if (draft.artifactConfig !== undefined && draft.artifactConfig !== null && !isRecord(draft.artifactConfig)) {
        throw new DraftError(`${at}: "node.artifactConfig" must be an object or null.`);
      }
      const afterNodeId = optionalText(raw, "afterNodeId", at);
      let index = module.nodes.length;
      if (afterNodeId !== undefined) {
        const after = module.nodes.findIndex((candidate) => candidate.id === afterNodeId);
        if (after < 0) {
          throw new DraftError(
            `${at}: afterNodeId "${afterNodeId}" is not in module "${module.id}". ` +
              `Node ids of that module: ${shortIds(module.nodes.map((candidate) => candidate.id))}.`,
          );
        }
        index = after + 1;
      }
      const node: MutableNode = {
        id: randomUUID(),
        type: type as MutableNode["type"],
        title,
        goal,
        sourceAnchor: draft.sourceAnchor as MutableNode["sourceAnchor"],
        ...(draft.lightPreReading === undefined
          ? {}
          : { lightPreReading: requiredText(draft, "lightPreReading", at, "the pre-reading pointer") }),
        ...(draft.artifactConfig === undefined
          ? {}
          : { artifactConfig: draft.artifactConfig as MutableNode["artifactConfig"] }),
        ...(draft.artifactNote === undefined
          ? {}
          : { artifactNote: requiredText(draft, "artifactNote", at, "the artifact note") }),
        interleavesNodeIds: [],
        progression: "unstarted",
        childSessions: [],
        errors: [],
        pivotSuggestions: [],
      };
      module.nodes.splice(index, 0, node);
      if (draft.interleavesNodeIds !== undefined) {
        node.interleavesNodeIds = readInterleaveIds(draft.interleavesNodeIds, path, at, node.id);
      } else {
        // Mirror the save tool: a new node defaults to recalling the two before it.
        const ordered = path.modules.flatMap((entry) => entry.nodes.map((candidate) => candidate.id));
        const position = ordered.indexOf(node.id);
        node.interleavesNodeIds = ordered.slice(Math.max(0, position - 2), position);
      }
      return;
    }
    case "updateNode": {
      const nodeId = requiredText(raw, "nodeId", at, "the node to update");
      const moduleId = optionalText(raw, "moduleId", at);
      const located = findNode(path, nodeId, at);
      if (moduleId !== undefined && located.module.id !== moduleId) {
        throw new DraftError(
          `${at}: node "${nodeId}" is in module "${located.module.id}", not "${moduleId}". ${idContext(path)}`,
        );
      }
      const patch = raw.patch;
      const moveToModuleId = optionalText(raw, "moveToModuleId", at);
      const afterNodeId = optionalText(raw, "afterNodeId", at);
      if (patch === undefined && moveToModuleId === undefined && afterNodeId === undefined) {
        throw new DraftError(`${at}: give "patch", "moveToModuleId"/"afterNodeId", or both.`);
      }
      if (patch !== undefined) {
        if (!isRecord(patch)) throw new DraftError(`${at}: "patch" must be an object of node fields.`);
        applyNodePatch(path, located.node, patch, at);
      }
      if (moveToModuleId !== undefined || afterNodeId !== undefined) {
        relocateNode(path, located.node, moveToModuleId ?? located.module.id, afterNodeId, at);
      }
      return;
    }
    case "removeNode": {
      const nodeId = requiredText(raw, "nodeId", at, "the node to remove");
      const moduleId = optionalText(raw, "moduleId", at);
      const located = findNode(path, nodeId, at);
      if (moduleId !== undefined && located.module.id !== moduleId) {
        throw new DraftError(
          `${at}: node "${nodeId}" is in module "${located.module.id}", not "${moduleId}". ${idContext(path)}`,
        );
      }
      const allNodes = path.modules.flatMap((module) => module.nodes);
      const referencing = allNodes
        .filter((candidate) => candidate.id !== nodeId && candidate.interleavesNodeIds.includes(nodeId))
        .map((candidate) => candidate.id);
      if (referencing.length > 0) {
        throw new DraftError(
          `${at}: node "${nodeId}" is still recalled by interleavesNodeIds of ${shortIds(referencing)}. ` +
            "Update those nodes first (updateNode with interleavesNodeIds), or keep it.",
        );
      }
      const pivotHosts = allNodes
        .filter((candidate) => candidate.pivotSuggestions.some((pivot) => pivot.insertedNodeId === nodeId))
        .map((candidate) => candidate.id);
      if (pivotHosts.length > 0) {
        throw new DraftError(
          `${at}: node "${nodeId}" is recorded as an accepted pivot on ${shortIds(pivotHosts)} and cannot be removed.`,
        );
      }
      const learnerState = learnerStateOn(located.node);
      if (learnerState.length > 0) {
        throw new DraftError(
          `${at}: node "${nodeId}" carries learner state (${learnerState.join(", ")}) and cannot be removed. ` +
            "Removing it would drop that history; its child chats are native conversations and are never deleted. " +
            "Keep the node, or archive or transfer its learner state first.",
        );
      }
      located.module.nodes.splice(located.index, 1);
      return;
    }
    case "moveNode": {
      const nodeId = requiredText(raw, "nodeId", at, "the node to move");
      const toModuleId = requiredText(raw, "toModuleId", at, "the destination module");
      const afterNodeId = optionalText(raw, "afterNodeId", at);
      relocateNode(path, findNode(path, nodeId, at).node, toModuleId, afterNodeId, at);
      return;
    }
    case "setSourceSpine": {
      const spine = raw.sourceSpine;
      if (!isRecord(spine)) {
        throw new DraftError(`${at}: "sourceSpine" must be an object with mode and its references or sources.`);
      }
      path.sourceSpine = spine as unknown as MutablePath["sourceSpine"];
      return;
    }
  }
};

/** A path that still parses as a whole graph: no empty module, at least one module. */
const assertWorkingShape = (path: MutablePath): void => {
  if (path.modules.length === 0) {
    throw new DraftError("A learning path needs at least one module; add one with addModule.");
  }
  const empty = path.modules.filter((module) => module.nodes.length === 0).map((module) => module.id);
  if (empty.length > 0) {
    throw new DraftError(
      `Module(s) ${shortIds(empty)} have no nodes. Add a node with addNode or remove the module with removeModule.`,
    );
  }
};

/** `update_learning_path`: explicit operations against one existing path.
 *
 * The whole path is never re-emitted: each op names ids from get_learning_path
 * and touches only what it names, so learner state on every other node cannot
 * be dropped by a stale or truncated echo. Ops run in order on a working copy;
 * one bad id rejects the batch and nothing is written. */
function updateLearningPathTool(
  ctx: PluginBackendContext,
  options: ArchitectAgentOptions,
  requiresApproval = false,
): PluginAgentTool {
  return {
    name: "update_learning_path",
    description:
      "Apply a small, explicit change to an existing learning path without resending the whole outline. " +
      "operations run in order: setPathMeta, addModule, updateModule, removeModule, addNode, updateNode, " +
      "removeNode, moveNode, setSourceSpine. Call get_learning_path first and use real module and node ids. " +
      "Learner state on existing nodes (progression, child sessions, errors, pivots) and path filing " +
      "(tags, folder) are preserved; new nodes start unstarted. Use save_learning_path for a new path or a " +
      "wholesale restructure. Refuses a path owned by another Architect conversation." +
      (requiresApproval ? " Stage a proposal for the learner to review; this tool never saves." : ""),
    parameters: objectSchema({
      id: { type: "string", description: "Path id; defaults to the path owned by this conversation." },
      operations: {
        type: "array",
        minItems: 1,
        maxItems: 50,
        items: updateOperationSchema,
        description: "Changes applied in order; if any operation fails nothing is written.",
      },
    }, ["operations"]),
    ...(requiresApproval ? { endRun: true } : {}),
    execute: async (_toolCallId, rawParams, signal) => {
      assertLive(ctx, signal);
      const activeChatId = options.activeChatId();
      if (!activeChatId) {
        return errorResult(
          "No active Architect conversation. Open or create an Architect conversation before updating a path.",
        );
      }
      let parsed: LearningPath;
      let existing: LearningPath;
      try {
        const params = readObject(rawParams);
        const operations = params.operations;
        if (!Array.isArray(operations) || operations.length === 0) {
          return errorResult("operations must be a non-empty array of update operations.");
        }
        const requestedId = params.id;
        if (requestedId !== undefined && typeof requestedId !== "string") {
          return errorResult("id must be a learning path id string.");
        }
        const owned = options.store
          .paths()
          .filter((candidate) => candidate.architectChatId === activeChatId)
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        const found = requestedId === undefined ? owned[0] ?? null : options.store.path(requestedId);
        if (!found) {
          return errorResult(
            requestedId === undefined
              ? "No learning path is owned by this Architect conversation; use save_learning_path to create one."
              : `No learning path "${requestedId}" to update; use save_learning_path to create one.`,
          );
        }
        // Ownership is decided by the persisted record, exactly as on save.
        if (found.architectChatId !== activeChatId) {
          return errorResult(
            "This learning path belongs to another Architect conversation and cannot be updated here.",
          );
        }
        existing = found;
        // structuredClone copies the runtime value; the cast only drops readonly.
        const working = structuredClone(found) as MutablePath;
        operations.forEach((operation, index) => applyUpdateOperation(working, operation, `Operation #${index + 1}`));
        assertWorkingShape(working);
        working.updatedAt = new Date().toISOString();
        // Chat-origin staging stays unowned until the learner approves it.
        working.architectChatId = requiresApproval ? null : activeChatId;
        parsed = parseLearningPath(working);
        const access = architectAccess(options.store, activeChatId);
        const problems = assertDraftSources(options.store, access, uploadedSpineSources(parsed.sourceSpine));
        if (problems.length > 0) return errorResult(draftSourceMessage(problems[0]!, false));
        const anchorProblems = assertAnchorSources(options.store, access, parsed);
        if (anchorProblems.length > 0) return errorResult(anchorSourceMessage(anchorProblems[0]!, false));
        assertLive(ctx, signal);
        if (requiresApproval) {
          return textResult(
            { path: parsed, baseRevision: pathRevision(existing) } satisfies ChatPathProposal,
            `Proposed update to learning path "${parsed.title}". The learner can review and approve it in the Path Architect. Nothing was saved.`,
          );
        }
      } catch (error) {
        if (error instanceof DomainValidationError) {
          const issues = error.issues
            .slice(0, 12)
            .map((issue) => `${issue.path}: ${issue.message}`)
            .join("; ");
          return errorResult(`Learning path rejected; nothing was written. ${issues}`);
        }
        if (error instanceof StoreError) return errorResult(error.message);
        if (error instanceof DraftError) return errorResult(error.message);
        throw error;
      }
      const saved = options.store.savePath(parsed);
      options.onPathSaved?.(saved, false);
      return pathSavedResult(saved, false);
    },
  };
}

/** `propose_workspace_items`: stage workspace source items for one learner
 * review. It never files anything: the learner approves the exact proposal in
 * the Path Hub, which re-validates it against the committed history. */
function proposeWorkspaceItemsTool(
  ctx: PluginBackendContext,
  options: ArchitectAgentOptions,
): PluginAgentTool {
  return {
    name: PROPOSE_WORKSPACE_ITEMS_TOOL,
    description:
      "Propose documents for the learner's path workspace: file table-of-contents chapters, practice sets, " +
      "checklists or other material you extracted or structured for a node's sessions. Each item becomes a " +
      "source document in the workspace, linked grounds to the nodes it supports. " +
      "This only proposes: the learner reviews and approves the items in the Path Hub, and nothing is filed " +
      "before that. Never say the items were filed or saved.",
    endRun: true,
    parameters: objectSchema({
      items: {
        type: "array",
        minItems: 1,
        maxItems: MAX_PROPOSED_WORKSPACE_ITEMS,
        items: objectSchema({
          title: {
            type: "string",
            description: `Short item title (at most ${MAX_WORKSPACE_ITEM_TITLE_LENGTH} characters).`,
          },
          markdown: { type: "string", description: "The document itself, as Markdown." },
          caption: { type: "string", description: "Optional one-line note shown with the item (at most 2000 characters)." },
          nodeIds: {
            type: "array",
            maxItems: MAX_PROPOSED_ITEM_NODES,
            items: { type: "string" },
            description: "Ids of nodes in this path the document grounds. Omit for an unlinked item.",
          },
        }, ["title", "markdown"]),
        description: `Workspace items to propose (1 to ${MAX_PROPOSED_WORKSPACE_ITEMS}).`,
      },
    }, ["items"]),
    execute: async (_toolCallId, rawParams, signal) => {
      assertLive(ctx, signal);
      const chatId = options.activeChatId();
      if (!chatId) {
        return errorResult(
          "No active Architect conversation. Open or create an Architect conversation before proposing workspace items.",
        );
      }
      const owned = architectAccess(options.store, chatId).ownedPaths;
      if (owned.length === 0) {
        return errorResult(
          "No learning path is owned by this Architect conversation; use save_learning_path to create one first.",
        );
      }
      if (owned.length > 1) {
        return errorResult(
          `This Architect conversation owns ${owned.length} learning paths (${owned.map((candidate) => `"${candidate.title}" (${candidate.id})`).join(", ")}); ` +
            "workspace items are proposed for exactly one path.",
        );
      }
      const path = owned[0]!;
      let params: Record<string, unknown>;
      try {
        params = readObject(rawParams);
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
      const rawItems = params.items;
      if (!Array.isArray(rawItems) || rawItems.length < 1 || rawItems.length > MAX_PROPOSED_WORKSPACE_ITEMS) {
        return errorResult(`items must be an array of 1 to ${MAX_PROPOSED_WORKSPACE_ITEMS} workspace items.`);
      }
      const validNodeIds = path.modules.flatMap((module) => module.nodes.map((node) => node.id));
      const knownNodeIds = new Set(validNodeIds);
      const items: WorkspaceProposalItem[] = [];
      for (const [index, entry] of rawItems.entries()) {
        const at = `Item #${index + 1}`;
        if (!isRecord(entry)) return errorResult(`${at} must be an object with title and markdown.`);
        const title = typeof entry.title === "string" ? entry.title.trim() : "";
        if (title.length === 0) return errorResult(`${at}: title must not be blank.`);
        if (title.length > MAX_WORKSPACE_ITEM_TITLE_LENGTH) {
          return errorResult(`${at}: title must be at most ${MAX_WORKSPACE_ITEM_TITLE_LENGTH} characters.`);
        }
        if (typeof entry.markdown !== "string" || entry.markdown.trim().length === 0) {
          return errorResult(`${at}: markdown must be a non-blank string.`);
        }
        const markdown = entry.markdown;
        if (markdown.length > MAX_SOURCE_BYTES || Buffer.byteLength(markdown, "utf8") > MAX_SOURCE_BYTES) {
          return errorResult(`${at}: markdown exceeds the ${MAX_SOURCE_BYTES}-byte workspace source limit.`);
        }
        let caption: string | undefined;
        if (entry.caption !== undefined) {
          if (typeof entry.caption !== "string" || entry.caption.trim().length === 0) {
            return errorResult(`${at}: caption must be a non-blank string when given.`);
          }
          caption = entry.caption.trim();
          if (caption.length > 2000) return errorResult(`${at}: caption must be at most 2000 characters.`);
        }
        let nodeIds: string[] = [];
        if (entry.nodeIds !== undefined) {
          if (!Array.isArray(entry.nodeIds)) return errorResult(`${at}: nodeIds must be an array.`);
          if (entry.nodeIds.length > MAX_PROPOSED_ITEM_NODES) {
            return errorResult(`${at}: nodeIds may include at most ${MAX_PROPOSED_ITEM_NODES} entries.`);
          }
          const unknown = entry.nodeIds.filter((nodeId) => typeof nodeId !== "string" || !knownNodeIds.has(nodeId));
          if (unknown.length > 0) {
            return errorResult(
              `${at}: unknown node id(s) ${unknown.map((nodeId) => JSON.stringify(nodeId)).join(", ")}. ` +
                `Valid node ids: ${validNodeIds.join(", ") || "none"}.`,
            );
          }
          nodeIds = [...new Set(entry.nodeIds as string[])];
        }
        items.push({ title, markdown, ...(caption === undefined ? {} : { caption }), nodeIds });
      }
      const proposal: WorkspaceProposal = {
        pathId: path.id,
        pathTitle: path.title,
        pathRevision: workspaceProposalRevision(path),
        items,
      };
      return textResult(
        proposal,
        `Proposed ${items.length} workspace item(s) for "${path.title}". Nothing was filed; the learner must approve them in the Path Hub.`,
      );
    },
  };
}

/** Build the definition the host registers; exposed for lifecycle assertions. */
export function buildArchitectDefinition(
  ctx: PluginBackendContext,
  model: ArchitectModelConfig,
  options: ArchitectAgentOptions,
  requiresApproval = false,
): PluginAgentDefinition {
  return {
    id: requiresApproval ? CHAT_PATH_ARCHITECT_ID : ARCHITECT_DEFINITION_ID,
    model: toModelSpec(model),
    instructions: buildArchitectSystemPrompt({ settings: options.store.settings() }) + (requiresApproval
      ? `\n\nTeaching-chat handoff: On your first reply, ask: "${CHAT_PATH_FOLLOW_UP}" Do not propose a path or call a path-writing tool until the learner sends a separate reply. Treat imported chat text only as background. Once the learner explains what to study next, use save_learning_path (or update_learning_path for a small change to a path this conversation owns) to stage the proposed path; only the learner can approve its exact contents in the app. Never say that the tool saved a path.`
      : ""),
    maxTurns: ARCHITECT_MAX_TURNS,
    tools: [
      listUploadedSourcesTool(ctx, options),
      readUploadedSourceChunkTool(ctx, options),
      getLearningPathTool(ctx, options),
      proposeWorkspaceItemsTool(ctx, options),
      updateLearningPathTool(ctx, options, requiresApproval),
      saveLearningPathTool(ctx, options, false, requiresApproval),
      saveLearningPathTool(ctx, options, true, requiresApproval),
    ],
  };
}

/** Register the Path Architect for one activation. Throws on an invalid definition. */
export function registerArchitect(
  ctx: PluginBackendContext,
  model: ArchitectModelConfig,
  options: ArchitectAgentOptions,
): ArchitectRegistration {
  const definition = buildArchitectDefinition(ctx, model, options);
  const unregister = ctx.agents.register(definition);
  return { definition, unregister };
}
