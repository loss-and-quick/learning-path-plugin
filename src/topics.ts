/** Live notification topics shared by the backend and the Path Hub view.
 *
 * This module is deliberately pure: both bundles import it, so it must never
 * pull in Node built-ins or browser globals. Notifications are live hints only;
 * consumers refetch authoritative state (`paths.get`, `architect.get`) on receipt
 * and after `ctx.onResync`.
 */
import type { PluginAgentSnapshot } from "learnharness-plugin-api";
import type { PluginSettings } from "./domain.ts";

export const EVENT_PATHS_CHANGED = "paths-changed";
export const EVENT_SOURCES_CHANGED = "sources-changed";
export const EVENT_WORKSPACE_CHANGED = "workspace-changed";
export const EVENT_ARCHITECT_CHANGED = "architect-changed";
export const EVENT_SETTINGS_CHANGED = "settings-changed";

export interface PathChangedNotification {
  readonly id: string;
  readonly created?: boolean;
  readonly deleted?: boolean;
  readonly nodeId?: string;
  readonly errorId?: string;
  readonly pivotId?: string;
  readonly chatId?: string;
  readonly change?: string;
  readonly updatedAt?: string;
}

export interface ArchitectChangedNotification {
  readonly id: string;
  readonly kind: "state" | "created" | "sent" | "aborted" | "detached";
  readonly status?: PluginAgentSnapshot["status"];
  readonly messageCount?: number;
  readonly partial?: boolean;
  readonly updatedAt?: string;
  readonly sourceId?: string;
  readonly conversationId?: string;
  readonly detached?: boolean;
}

export interface NotificationPayloads {
  [EVENT_PATHS_CHANGED]: PathChangedNotification;
  [EVENT_SOURCES_CHANGED]: { readonly sourceId: string; readonly deduplicated?: boolean; readonly conversationId?: string; readonly detached?: boolean };
  [EVENT_WORKSPACE_CHANGED]: { readonly pathId: string; readonly itemId?: string; readonly deleted?: boolean };
  [EVENT_ARCHITECT_CHANGED]: ArchitectChangedNotification;
  [EVENT_SETTINGS_CHANGED]: { readonly settings: PluginSettings; readonly modelPending: boolean };
}

export type NotificationTopic = keyof NotificationPayloads;

/** `architect.progress` result: one conversation's live state without its
 * committed history, so stream ticks do not resend the whole conversation.
 * `messageCount` tells the view whether its cached history is still current. */
export interface ArchitectProgress {
  id: string;
  status: PluginAgentSnapshot["status"];
  error?: string;
  pending: PluginAgentSnapshot["pending"];
  updatedAt: string;
  messageCount: number;
  partial?: PluginAgentSnapshot["partial"];
}
