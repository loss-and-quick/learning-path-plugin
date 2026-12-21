/** Learning Path — the Architect's reviewable workspace proposals.
 *
 * `propose_workspace_items` never writes learner material: it stages one
 * plain-JSON proposal in a committed tool result, and the learner approves the
 * exact displayed proposal in the Path Hub. Approval re-reads that committed
 * history, so a proposal the conversation superseded, an error result or a
 * caller-supplied payload can never be approved.
 *
 * Mirrors chat-to-path.ts for path drafts: only the last matching tool result
 * after the last user turn counts, and only an idle conversation is reviewable.
 */
import type { PluginAgentSnapshot } from "learnharness-plugin-api";

export const PROPOSE_WORKSPACE_ITEMS_TOOL = "propose_workspace_items";
export const MAX_PROPOSED_WORKSPACE_ITEMS = 10;
export const MAX_PROPOSED_ITEM_NODES = 20;

/** One workspace source item the Architect proposed: a document filed into
 * the path's workspace and linked to the nodes it grounds. */
export interface WorkspaceProposalItem {
  readonly title: string;
  readonly markdown: string;
  readonly caption?: string;
  readonly nodeIds: readonly string[];
}

/** The staged payload carried in the tool result's details. `pathRevision`
 * fingerprints the path structure the proposal was made against, so approval
 * can reject a proposal the path has outgrown without rejecting one that only
 * saw ordinary learner progress. */
export interface WorkspaceProposal {
  readonly pathId: string;
  readonly pathTitle: string;
  /** Current proposals pin to structure; optional only for pre-upgrade pending
   * proposals, which retain the previous updatedAt freshness contract. */
  readonly pathRevision?: string;
  readonly pathUpdatedAt?: string;
  readonly items: readonly WorkspaceProposalItem[];
}

export interface WorkspaceProposalReview {
  readonly toolCallId: string;
  readonly proposal: WorkspaceProposal;
}

function isProposal(value: unknown): value is WorkspaceProposal {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.pathId === "string" &&
    typeof record.pathTitle === "string" &&
    (typeof record.pathRevision === "string" || typeof record.pathUpdatedAt === "string") &&
    Array.isArray(record.items) &&
    record.items.length > 0 &&
    record.items.every((item) => {
      if (item === null || typeof item !== "object" || Array.isArray(item)) return false;
      const entry = item as Record<string, unknown>;
      return (
        typeof entry.title === "string" &&
        typeof entry.markdown === "string" &&
        Array.isArray(entry.nodeIds) &&
        entry.nodeIds.every((nodeId) => typeof nodeId === "string")
      );
    })
  );
}

/** The one proposal the learner may approve, or null. A newer proposal wins;
 * anything before the last user turn is stale by construction. */
export function reviewableWorkspaceProposal(
  snapshot: PluginAgentSnapshot | null,
): WorkspaceProposalReview | null {
  if (snapshot?.status !== "idle") return null;
  let afterUserTurn = false;
  let review: WorkspaceProposalReview | null = null;
  for (const message of snapshot.messages) {
    if (message.role === "user") {
      afterUserTurn = true;
      review = null;
    } else if (
      afterUserTurn &&
      message.role === "toolResult" &&
      message.toolName === PROPOSE_WORKSPACE_ITEMS_TOOL
    ) {
      const staged = message.details;
      if (!message.isError && isProposal(staged)) {
        review = { toolCallId: message.toolCallId, proposal: staged };
      }
    }
  }
  return review;
}
