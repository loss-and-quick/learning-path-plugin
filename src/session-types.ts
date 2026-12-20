/** Shared child-session shapes across the launcher, dialogs and Path Hub.
 *
 * Types only: every value here crosses the JSON `ctx.call` bridge from the
 * backend, which validates it and owns the authoritative path record.
 */
import type { ChildSessionKind, ChildSessionLink, LearningPath, ProgressionState } from "./domain.ts";

export interface DisposableHandle {
  dispose(): void;
}

export interface LinkedParent {
  readonly chatId: string;
  readonly pathId: string;
  readonly pathTitle: string;
  readonly nodeId: string;
  readonly nodeTitle: string;
  readonly kind: ChildSessionKind;
  readonly label: string;
  readonly createdAt: string;
}

export interface SessionStatus {
  readonly chatId: string;
  readonly kind: ChildSessionKind;
  readonly label: string;
  /** False when the native chat was deleted or otherwise cannot be read. */
  readonly exists: boolean;
  readonly title: string | null;
  readonly updatedAt: string | null;
}

export interface AvailableSession {
  readonly chatId: string;
  readonly title: string;
  readonly kind: ChildSessionKind;
  readonly updatedAt: string;
  readonly messageCount: number;
  readonly busy: boolean;
  readonly linked: {
    readonly pathId: string;
    readonly pathTitle: string;
    readonly nodeId: string;
    readonly nodeTitle: string;
    readonly kind: ChildSessionKind;
  } | null;
}

export interface PreparedLaunch {
  readonly pathId: string;
  readonly pathTitle: string;
  readonly nodeId: string;
  readonly nodeTitle: string;
  readonly kind: ChildSessionKind;
  readonly title: string;
  readonly prompt: string;
  readonly watchpoints: number;
}

export interface SessionLinkResult {
  readonly path: LearningPath;
  readonly link: ChildSessionLink;
  readonly deduplicated?: boolean;
}

export interface SessionParentResult {
  readonly link: LinkedParent | null;
  readonly exists: boolean;
}

/** The backend's compact paths.list projection used by the Path Hub cards. */
export interface PathSummary {
  readonly id: string;
  readonly title: string;
  readonly goal: string;
  readonly updatedAt: string;
  readonly moduleCount: number;
  readonly nodeCount: number;
  readonly sourceMode: LearningPath["sourceSpine"]["mode"];
  readonly sourceTitles: readonly string[];
  readonly nodeStates: Readonly<Record<ProgressionState, number>>;
  readonly pendingPivotCount: number;
  readonly unresolvedErrorCount: number;
  readonly tags: readonly string[];
  readonly folder: string | null;
  readonly architectChatId?: string | null;
}

/** Only the reviewed background and the opaque revision leave the saved chat. */
export interface ChatPathPreview {
  readonly title: string;
  readonly busy: boolean;
  readonly outline: string | null;
  readonly truncated: boolean;
  readonly revision: string;
}

export const CHAT_PATH_SUMMARY_MAX = 1_000;
