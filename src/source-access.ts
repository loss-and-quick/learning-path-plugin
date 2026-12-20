/** Learning Path — the one uploaded-source access policy.
 *
 * Every consumer of uploaded sources answers the same two questions through
 * this module, so the Architect tools, the native bridge, the backend RPCs and
 * save authorization cannot drift apart:
 * - what may one Architect conversation list, read and save (architectAccess);
 * - what may one child session read for its node (childAccess).
 *
 * Retention is decided here too: pathSourceIds is the reference set a path
 * holds, and the store's explicit conversation attachments are counted as
 * retention references by `paths.delete` (see backend.ts). Visibility never
 * implies retention: a readable workspace filing is not an explicit
 * attachment, and an explicit attachment is never stripped by deleting
 * another conversation's path.
 *
 * All selectors are pure functions over store/domain values; store imports are
 * type-only. Source ids are UUIDs and are compared case-insensitively: every
 * map key and reported id is the lowercase form.
 */
import type {
  LearningPath,
  SourceSpine,
  UploadedSourceReference,
  WorkspaceItem,
  WorkspaceManifest,
} from "./domain.ts";
import type { LearningPathStore } from "./store.ts";

/** Normalize one source id to the lowercase form used as the map key everywhere. */
export function normalizeSourceId(sourceId: string): string {
  return sourceId.toLowerCase();
}

/** Every uploaded source a spine references, regardless of mode: uploaded-mode
 * corpus sources plus uploaded supplements on either mode. Canonical
 * references are never uploaded sources and never appear here. */
export function uploadedSpineSources(spine: SourceSpine): readonly UploadedSourceReference[] {
  return spine.mode === "uploaded" ? spine.sources : (spine.supplements ?? []);
}

export interface ArchitectAccess {
  /** Paths this conversation owns (`architectChatId === conversationId`). */
  readonly ownedPaths: readonly LearningPath[];
  /** Sources the conversation may see listed: explicit attachments plus the
   * spine uploads of its own paths. Metadata is the persisted library's. */
  readonly listed: readonly UploadedSourceReference[];
  /** Readable sources keyed by normalized source id: the listed set plus
   * workspace source items linked to real nodes on owned paths. */
  readonly readableById: ReadonlyMap<string, UploadedSourceReference>;
}

/** The persisted access scope of one Architect conversation. A null or empty
 * conversation id grants nothing: no listing, no readable sources, no paths. */
export function architectAccess(
  store: LearningPathStore,
  conversationId: string | null,
): ArchitectAccess {
  if (!conversationId) {
    return { ownedPaths: [], listed: [], readableById: new Map() };
  }
  const ownedPaths = store.paths().filter((path) => path.architectChatId === conversationId);
  const byId = new Map(
    store.sources().map((source) => [normalizeSourceId(source.sourceId), source] as const),
  );
  const listed: UploadedSourceReference[] = [];
  const seen = new Set<string>();
  const add = (sourceId: string, fallback?: UploadedSourceReference): void => {
    const key = normalizeSourceId(sourceId);
    if (seen.has(key)) return;
    // Indexed metadata survives a missing content file. Prefer it over the
    // path/model reference so errors never repeat a model-supplied filename.
    const found = byId.get(key) ?? store.sourceMetadata(key) ?? fallback;
    if (!found) return;
    seen.add(key);
    listed.push(found);
  };
  for (const sourceId of store.conversationSourceIds(conversationId)) add(sourceId);
  for (const path of ownedPaths) {
    for (const source of uploadedSpineSources(path.sourceSpine)) add(source.sourceId, source);
  }
  const readableById = new Map(
    listed.map((source) => [normalizeSourceId(source.sourceId), source] as const),
  );
  for (const path of ownedPaths) {
    for (const item of store.workspace(path.id)?.items ?? []) {
      if (item.kind !== "source" || !item.sourceId) continue;
      if (!item.links.some((link) => link.to !== "space")) continue;
      const key = normalizeSourceId(item.sourceId);
      if (readableById.has(key)) continue;
      const found = byId.get(key);
      if (found) readableById.set(key, found);
    }
  }
  return { ownedPaths, listed, readableById };
}

/** One readable uploaded source in a child session's scope. */
export interface ChildSourceEntry {
  /** The persisted source id, normalized lowercase. */
  readonly sourceId: string;
  /** Display title: the spine reference's name, else the filing item's title. */
  readonly title: string;
}

export interface ChildAccess {
  /** Workspace items linked to this node (any relation). Item ids and source
   * ids stay distinct namespaces: an item id never becomes a source key. */
  readonly linkedItems: readonly WorkspaceItem[];
  /** Readable uploaded sources keyed by normalized source id: the path's
   * spine uploads plus source ids referenced by node-linked source items. */
  readonly readableById: ReadonlyMap<string, ChildSourceEntry>;
}

/** What one child session linked to a node may read. The spine uploads and
 * the node's linked items form the whole scope; items linked to other nodes
 * and unrelated library entries are never readable. */
export function childAccess(
  path: LearningPath,
  nodeId: string,
  workspace: WorkspaceManifest | null,
): ChildAccess {
  const linkedItems = (workspace?.items ?? []).filter((item) =>
    item.links.some((link) => link.to === nodeId),
  );
  const readableById = new Map<string, ChildSourceEntry>();
  const add = (sourceId: string, title: string): void => {
    const key = normalizeSourceId(sourceId);
    if (readableById.has(key)) return;
    readableById.set(key, { sourceId: key, title });
  };
  for (const source of uploadedSpineSources(path.sourceSpine)) add(source.sourceId, source.name);
  for (const item of linkedItems) {
    if (item.kind === "source" && item.sourceId) add(item.sourceId, item.title);
  }
  return { linkedItems, readableById };
}

/** One candidate source the draft may not save. */
export type DraftSourceProblem =
  | { readonly kind: "unauthorized"; readonly sourceId: string; readonly name: string }
  | { readonly kind: "missing"; readonly sourceId: string; readonly name: string };

/** Authorize candidate spine sources against the persisted access scope
 * first, then verify the content exists. Candidates are deduplicated by
 * normalized id. The reported name is stored metadata where the scope knows
 * the id (missing content) and the model-supplied name where it does not
 * (unauthorized ids never leak library metadata). */
export function assertDraftSources(
  store: LearningPathStore,
  access: ArchitectAccess,
  candidateSources: readonly UploadedSourceReference[],
): readonly DraftSourceProblem[] {
  const candidates: { readonly sourceId: string; readonly name: string }[] = [];
  const seen = new Set<string>();
  for (const candidate of candidateSources) {
    const key = normalizeSourceId(candidate.sourceId);
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push({ sourceId: key, name: candidate.name });
  }
  const problems: DraftSourceProblem[] = [];
  const authorized: { readonly sourceId: string; readonly name: string }[] = [];
  for (const candidate of candidates) {
    const stored = access.readableById.get(candidate.sourceId);
    if (stored === undefined) {
      problems.push({ kind: "unauthorized", sourceId: candidate.sourceId, name: candidate.name });
    } else {
      authorized.push({ sourceId: candidate.sourceId, name: stored.name });
    }
  }
  for (const candidate of authorized) {
    if (store.readSource(candidate.sourceId) === null) {
      problems.push({ kind: "missing", sourceId: candidate.sourceId, name: candidate.name });
    }
  }
  return problems;
}

/** One node anchor the save may not persist. */
export type AnchorSourceProblem =
  | { readonly kind: "unauthorized"; readonly nodeId: string; readonly sourceId: string; readonly name: string }
  | { readonly kind: "missing"; readonly nodeId: string; readonly sourceId: string; readonly name: string }
  | {
      readonly kind: "outOfBounds";
      readonly nodeId: string;
      readonly sourceId: string;
      readonly name: string;
      readonly offset: number;
      readonly length?: number;
      readonly total: number;
    };

/** Authorize and bound-check every `sourceId` anchor link of a candidate path.
 * Authorization comes from the same persisted access scope as spine sources;
 * each source's Markdown is read at most once per call, however many nodes
 * point into it. `locator` offsets are UTF-16 code units into the converted
 * Markdown (the chunk readers' unit), never PDF page numbers. */
export function assertAnchorSources(
  store: LearningPathStore,
  access: ArchitectAccess,
  path: LearningPath,
): readonly AnchorSourceProblem[] {
  const problems: AnchorSourceProblem[] = [];
  const markdownBySource = new Map<string, string | null>();
  for (const node of path.modules.flatMap((module) => module.nodes)) {
    const anchor = node.sourceAnchor;
    if (anchor.sourceId === undefined) continue;
    const sourceId = normalizeSourceId(anchor.sourceId);
    const stored = access.readableById.get(sourceId);
    if (stored === undefined) {
      // Never repeat library metadata for an id this conversation cannot read.
      problems.push({ kind: "unauthorized", nodeId: node.id, sourceId, name: anchor.reference });
      continue;
    }
    if (!markdownBySource.has(sourceId)) markdownBySource.set(sourceId, store.readSource(sourceId));
    const markdown = markdownBySource.get(sourceId) ?? null;
    if (markdown === null) {
      problems.push({ kind: "missing", nodeId: node.id, sourceId, name: stored.name });
      continue;
    }
    const locator = anchor.locator;
    if (locator === undefined) continue;
    const end = locator.length === undefined ? locator.offset : locator.offset + locator.length;
    if (locator.offset > markdown.length || end > markdown.length) {
      problems.push({
        kind: "outOfBounds",
        nodeId: node.id,
        sourceId,
        name: stored.name,
        offset: locator.offset,
        ...(locator.length === undefined ? {} : { length: locator.length }),
        total: markdown.length,
      });
    }
  }
  return problems;
}

/** Every source id a path holds a reference to: spine uploads (including
 * supplements) plus workspace source filings, whatever their links. This is
 * the retention set for path deletion, not a visibility set. */
export function pathSourceIds(
  path: LearningPath,
  workspace: WorkspaceManifest | null,
): ReadonlySet<string> {
  const ids = new Set(
    uploadedSpineSources(path.sourceSpine).map((source) => normalizeSourceId(source.sourceId)),
  );
  for (const item of workspace?.items ?? []) {
    if (item.kind === "source" && item.sourceId) ids.add(normalizeSourceId(item.sourceId));
  }
  return ids;
}
