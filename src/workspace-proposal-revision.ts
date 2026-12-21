/** Learning Path — the structural revision a workspace proposal is pinned to.
 *
 * Backend-only: the frontend reads the staged `pathRevision` string, never
 * computes it, so this module may use Node's crypto.
 */
import { createHash } from "node:crypto";
import type { LearningPath } from "./domain.ts";

/** Stable JSON for hashing: object keys sorted, undefined members dropped,
 * array order kept (module and node order are structure). */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const members = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
    return `{${members.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** The path revision a workspace proposal depends on: path identity, curriculum
 * structure, source anchors and the interleaving links between nodes.
 *
 * Learner state is deliberately absent. Progression, child-session links,
 * errors, pivot suggestions, artifact notes and the path's filing (tags,
 * folder) change while the learner studies, and none of them changes what an
 * approved proposal would file or link. A proposal is stale only when the
 * structure it grounds its documents in changed. */
export function workspaceProposalRevision(path: LearningPath): string {
  const structure = {
    id: path.id,
    title: path.title,
    goal: path.goal,
    sourceSpine: path.sourceSpine,
    artifactDefault: path.artifactDefault ?? null,
    modules: path.modules.map((module) => ({
      id: module.id,
      title: module.title,
      goal: module.goal ?? null,
      nodes: module.nodes.map((node) => ({
        id: node.id,
        type: node.type,
        title: node.title,
        goal: node.goal,
        sourceAnchor: node.sourceAnchor,
        lightPreReading: node.lightPreReading ?? null,
        interleavesNodeIds: node.interleavesNodeIds,
        artifactConfig: node.artifactConfig ?? null,
      })),
    })),
  };
  return createHash("sha256").update(canonicalJson(structure)).digest("hex");
}
