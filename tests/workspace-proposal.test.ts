/** The Architect's workspace proposals: the staging tool, the review selector
 * and the learner's one approval in the Path Hub. */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { PluginAgentSnapshot } from "learnharness-plugin-api";
import { reviewableWorkspaceProposal } from "../src/workspace-proposal.ts";
import type { WorkspaceProposal } from "../src/workspace-proposal.ts";
import type { WorkspaceManifest } from "../src/domain.ts";
import { openLearningPathStore } from "../src/store.ts";
import { mountPathHub } from "../src/view/path-hub.ts";
import { AT, makePath, rawPath } from "./fixtures.ts";
import { createHost, startArchitectRun } from "./host.ts";
import type { TestHost } from "./host.ts";
import { createViewFixture, makeConversation } from "./view-host.ts";

interface ToolResult {
  content: { type: string; text: string }[];
  details: any;
  isError?: boolean;
}

type SnapshotMessage = PluginAgentSnapshot["messages"][number];

function user(text: string): SnapshotMessage {
  return { role: "user", content: text, timestamp: 0 } as SnapshotMessage;
}

function proposalResult(
  toolCallId: string,
  proposal: WorkspaceProposal,
  isError = false,
): SnapshotMessage {
  return {
    role: "toolResult",
    toolName: "propose_workspace_items",
    toolCallId,
    isError,
    content: [{ type: "text", text: "Proposed workspace items." }],
    details: proposal,
    timestamp: 0,
  } as unknown as SnapshotMessage;
}

function snapshot(messages: SnapshotMessage[], status: PluginAgentSnapshot["status"] = "idle"): PluginAgentSnapshot {
  return {
    version: 1,
    id: "chat-architect",
    definitionId: "path-architect",
    createdAt: AT,
    updatedAt: AT,
    messages,
    pending: [],
    status,
    acceptedInputs: [],
  };
}

function proposal(items: WorkspaceProposal["items"] = [{ title: "Chapter 1", markdown: "# Chapter 1", nodeIds: ["n-concept"] }]): WorkspaceProposal {
  const path = makePath();
  return { pathId: path.id, pathTitle: path.title, pathUpdatedAt: path.updatedAt, items };
}

/** A conversation that owns a real path, so the propose tool has a target. */
async function conversationWithPath(h: TestHost): Promise<string> {
  const chatId = await startArchitectRun(h);
  const saved = await h.runTool<ToolResult>("save_learning_path", rawPath());
  assert.equal(saved.isError, undefined);
  return chatId;
}

/** Run the tool and commit its result as the conversation's latest history,
 * exactly as the host would. */
async function stage(
  h: TestHost,
  chatId: string,
  toolCallId: string,
  items: unknown = [{ title: "Chapter 1", markdown: "# Chapter 1", nodeIds: ["n-concept"] }],
): Promise<ToolResult> {
  const result = await h.runTool<ToolResult>("propose_workspace_items", { items });
  const record = h.records.get(chatId)!;
  record.messages.push({
    role: "toolResult",
    toolName: "propose_workspace_items",
    toolCallId,
    isError: result.isError === true,
    content: result.content,
    details: result.details,
    timestamp: Date.now(),
  } as SnapshotMessage);
  record.status = "idle";
  return result;
}

test("propose_workspace_items stages one proposal and writes nothing", async (t) => {
  const h = createHost();
  t.after(() => h.close());
  const chatId = await conversationWithPath(h);
  const result = await stage(h, chatId, "proposal-1", [
    { title: "Chapter 1", markdown: "# Chapter 1\n\nRead pages 1-20.", caption: "From the table of contents", nodeIds: ["n-concept", "n-skill"] },
  ]);
  assert.equal(result.isError, undefined);
  assert.equal(result.details.pathId, "path-linear-algebra");
  assert.equal(result.details.pathTitle, "Linear algebra from canon");
  assert.equal(result.details.pathUpdatedAt, openLearningPathStore(h.dataDirectory).path("path-linear-algebra")!.updatedAt);
  assert.deepEqual(result.details.items[0].nodeIds, ["n-concept", "n-skill"]);
  assert.match(result.content[0]!.text, /Nothing was filed/);
  const workspace = await h.call<{ workspace: WorkspaceManifest | null }>("workspace.list", { pathId: "path-linear-algebra" });
  assert.equal(workspace.workspace, null, "the proposal never touches the workspace");
  assert.equal(
    reviewableWorkspaceProposal(h.records.get(chatId)!)?.toolCallId,
    "proposal-1",
    "the committed result is reviewable once the conversation is idle",
  );
});

test("propose_workspace_items rejects unknown node ids and lists the valid ones", async (t) => {
  const h = createHost();
  t.after(() => h.close());
  const chatId = await conversationWithPath(h);
  const result = await stage(h, chatId, "bad-node", [
    { title: "Chapter 1", markdown: "# Chapter 1", nodeIds: ["n-concept", "nope"] },
  ]);
  assert.equal(result.isError, true);
  const text = result.content[0]!.text;
  assert.match(text, /unknown node id\(s\) "nope"/);
  assert.match(text, /n-concept/);
  assert.match(text, /n-skill/);
});

test("propose_workspace_items needs exactly one path owned by the conversation", async (t) => {
  const h = createHost();
  t.after(() => h.close());
  const chatId = await startArchitectRun(h);
  const none = await stage(h, chatId, "no-path");
  assert.equal(none.isError, true);
  assert.match(none.content[0]!.text, /No learning path is owned/);

  assert.equal((await h.runTool<ToolResult>("save_learning_path", rawPath())).isError, undefined);
  assert.equal((await h.runTool<ToolResult>("save_learning_path", { ...rawPath(), id: "path-second", title: "Second path" })).isError, undefined);
  const ambiguous = await stage(h, chatId, "two-paths");
  assert.equal(ambiguous.isError, true);
  assert.match(ambiguous.content[0]!.text, /owns 2 learning paths/);
});

test("propose_workspace_items bounds the batch and every field", async (t) => {
  const h = createHost();
  t.after(() => h.close());
  const chatId = await conversationWithPath(h);
  const item = (overrides: Record<string, unknown> = {}) => ({ title: "Chapter", markdown: "# Chapter", ...overrides });

  const empty = await stage(h, chatId, "empty", []);
  assert.equal(empty.isError, true);
  assert.match(empty.content[0]!.text, /1 to 10/);
  const many = await stage(h, chatId, "many", Array.from({ length: 11 }, () => item()));
  assert.equal(many.isError, true);
  const longTitle = await stage(h, chatId, "long-title", [item({ title: "t".repeat(201) })]);
  assert.equal(longTitle.isError, true);
  assert.match(longTitle.content[0]!.text, /at most 200/);
  const blank = await stage(h, chatId, "blank", [item({ markdown: "   " })]);
  assert.equal(blank.isError, true);
  const longCaption = await stage(h, chatId, "long-caption", [item({ caption: "c".repeat(2001) })]);
  assert.equal(longCaption.isError, true);
  const manyNodes = await stage(h, chatId, "many-nodes", [
    item({ nodeIds: Array.from({ length: 21 }, () => "n-concept") }),
  ]);
  assert.equal(manyNodes.isError, true);
  assert.match(manyNodes.content[0]!.text, /at most 20/);
});

test("reviewableWorkspaceProposal takes only an idle conversation's last proposal after the last user turn", () => {
  const first = proposal([{ title: "First", markdown: "first", nodeIds: [] }]);
  const second = proposal([{ title: "Second", markdown: "second", nodeIds: [] }]);
  assert.equal(reviewableWorkspaceProposal(null), null);
  assert.equal(reviewableWorkspaceProposal(snapshot([user("go"), proposalResult("a", first)], "running")), null, "a running turn is not reviewable");
  assert.equal(reviewableWorkspaceProposal(snapshot([proposalResult("a", first)])), null, "no user turn yet");
  assert.equal(
    reviewableWorkspaceProposal(snapshot([user("go"), proposalResult("a", first), user("again")]))?.toolCallId ?? null,
    null,
    "a proposal before the last user turn is stale",
  );
  assert.equal(
    reviewableWorkspaceProposal(snapshot([user("go"), proposalResult("a", first), proposalResult("b", second)]))?.toolCallId,
    "b",
    "the latest proposal wins",
  );
  assert.equal(
    reviewableWorkspaceProposal(snapshot([user("go"), proposalResult("a", first), proposalResult("b", second, true)]))?.toolCallId,
    "a",
    "an error result is ignored",
  );
  const malformed = { ...proposalResult("c", first), details: { pathId: "x", items: [] } };
  assert.equal(
    reviewableWorkspaceProposal(snapshot([user("go"), malformed]))?.toolCallId ?? null,
    null,
    "malformed details are never reviewable",
  );
});

test("workspace.approveProposal files each item with grounds links and Architect provenance", async (t) => {
  const h = createHost();
  t.after(() => h.close());
  const chatId = await conversationWithPath(h);
  await stage(h, chatId, "proposal-1", [
    { title: "Chapter 1", markdown: "# Chapter 1\n\nDetails.", caption: "Selected", nodeIds: ["n-concept", "n-skill"] },
    { title: "Practice set", markdown: "# Practice\n\nExercises.", nodeIds: [] },
  ]);
  const approved = await h.call<{ filed: number; alreadyFiled: number; workspace: WorkspaceManifest }>(
    "workspace.approveProposal",
    { id: chatId, toolCallId: "proposal-1" },
  );
  assert.equal(approved.filed, 2);
  assert.equal(approved.alreadyFiled, 0);
  const items = approved.workspace.items;
  assert.equal(items.length, 2);
  assert.equal(items[0]!.kind, "source");
  assert.equal(items[0]!.title, "Chapter 1");
  assert.equal(items[0]!.caption, "Selected");
  assert.equal(items[0]!.addedBy, `architect:${chatId}`);
  assert.deepEqual(items[0]!.links, [
    { to: "n-concept", rel: "grounds" },
    { to: "n-skill", rel: "grounds" },
  ]);
  assert.deepEqual(items[1]!.links, []);
  assert.ok(h.events.some((event) => event.topic === "workspace-changed"), "approval announces the workspace change");
  assert.equal(h.events.filter((event) => event.topic === "sources-changed").length, 2);
  const store = openLearningPathStore(h.dataDirectory);
  assert.equal(store.readSource(items[0]!.sourceId!), "# Chapter 1\n\nDetails.");
});

test("approving the same proposal twice reports already filed instead of duplicating", async (t) => {
  const h = createHost();
  t.after(() => h.close());
  const chatId = await conversationWithPath(h);
  await stage(h, chatId, "proposal-1");
  const first = await h.call<{ filed: number; alreadyFiled: number }>("workspace.approveProposal", { id: chatId, toolCallId: "proposal-1" });
  const second = await h.call<{ filed: number; alreadyFiled: number; workspace: WorkspaceManifest }>("workspace.approveProposal", { id: chatId, toolCallId: "proposal-1" });
  assert.deepEqual({ filed: first.filed, alreadyFiled: first.alreadyFiled }, { filed: 1, alreadyFiled: 0 });
  assert.deepEqual({ filed: second.filed, alreadyFiled: second.alreadyFiled }, { filed: 0, alreadyFiled: 1 });
  assert.equal(second.workspace.items.length, 1);
});

test("workspace.approveProposal rejects foreign, mismatched and superseded proposals", async (t) => {
  const h = createHost();
  t.after(() => h.close());
  const chatId = await conversationWithPath(h);
  await stage(h, chatId, "proposal-1");
  await assert.rejects(
    h.call("workspace.approveProposal", { id: chatId, toolCallId: "other" }),
    /No current workspace proposal matches that approval/,
  );
  const foreign = await h.call<{ conversation: { id: string } }>("architect.create");
  await assert.rejects(
    h.call("workspace.approveProposal", { id: foreign.conversation.id, toolCallId: "proposal-1" }),
    /No current workspace proposal matches that approval/,
  );
  await stage(h, chatId, "proposal-2", [{ title: "Newer", markdown: "newer", nodeIds: [] }]);
  await assert.rejects(
    h.call("workspace.approveProposal", { id: chatId, toolCallId: "proposal-1" }),
    /No current workspace proposal matches that approval/,
  );
});

test("workspace.approveProposal re-validates path ownership, freshness and node ids", async (t) => {
  const h = createHost();
  t.after(() => h.close());
  const chatId = await conversationWithPath(h);

  // A proposal the path has outgrown: any path write changes updatedAt.
  await stage(h, chatId, "stale");
  await h.runTool("update_learning_path", { operations: [{ op: "setPathMeta", title: "Renamed" }] });
  await assert.rejects(
    h.call("workspace.approveProposal", { id: chatId, toolCallId: "stale" }),
    /out of date/,
  );

  // A proposal whose links name a node that vanished, with the path stamp intact.
  await stage(h, chatId, "ghost-node");
  const record = h.records.get(chatId)!;
  const message = record.messages.find((entry) => entry.role === "toolResult" && entry.toolCallId === "ghost-node")!;
  const stagedDetails = (message as unknown as { details: WorkspaceProposal }).details;
  (message as unknown as { details: WorkspaceProposal }).details = {
    ...stagedDetails,
    items: [{ title: "Ghost", markdown: "ghost", nodeIds: ["n-gone"] }],
  };
  await assert.rejects(
    h.call("workspace.approveProposal", { id: chatId, toolCallId: "ghost-node" }),
    /no longer exist: n-gone/,
  );

  // A proposal whose path no longer exists (and so is owned by nobody).
  await stage(h, chatId, "deleted-path");
  await h.call("paths.delete", { pathId: "path-linear-algebra" });
  await assert.rejects(
    h.call("workspace.approveProposal", { id: chatId, toolCallId: "deleted-path" }),
    /no longer owned/,
  );
});

test("the Architect pane reviews a workspace proposal, dismisses it without writing and approves a newer one through the RPC", async () => {
  const path = { ...makePath(), architectChatId: "chat-architect" };
  const staged = proposal([
    { title: "Chapter 1", markdown: "# Chapter 1", nodeIds: ["n-concept"] },
    { title: "Practice set", markdown: "# Practice", nodeIds: ["n-skill"] },
  ]);
  const fixture = createViewFixture({
    paths: [path],
    conversations: [
      makeConversation("chat-architect", {
        messages: [user("Design the path."), proposalResult("proposal-ui", staged)],
      }),
    ],
  });
  const originalCall = fixture.context.call.bind(fixture.context);
  const approvals: unknown[] = [];
  fixture.context.call = ((name: string, input?: unknown) => {
    if (name === "workspace.approveProposal") {
      approvals.push(input);
      return Promise.resolve({ workspace: null, filed: 2, alreadyFiled: 0 });
    }
    return originalCall(name, input);
  }) as typeof fixture.context.call;
  try {
    mountPathHub(fixture.context, fixture.root, fixture.context.signal);
    await fixture.flush();
    const text = () => fixture.root.textContent ?? "";
    assert.match(text(), /Review proposed workspace items/);
    assert.match(text(), /Chapter 1/);
    assert.match(text(), /Practice set/);
    assert.match(text(), /grounds Node n-concept/);
    assert.match(text(), /grounds Node n-skill/);

    const dismiss = fixture.findLast("mountButton", (entry) => entry.props.label === "Dismiss");
    await dismiss.props.onClick();
    await fixture.flush();
    assert.doesNotMatch(text(), /Review proposed workspace items/, "dismiss hides the section");
    assert.equal(approvals.length, 0, "dismiss writes nothing");

    const updated = structuredClone(fixture.conversations.get("chat-architect")!);
    updated.messages = [...updated.messages, proposalResult("proposal-ui-2", staged)];
    fixture.conversations.set("chat-architect", updated);
    fixture.emit("architect-changed", { id: "chat-architect", kind: "state", status: "idle" });
    await fixture.flush();
    assert.match(text(), /Review proposed workspace items/, "a newer proposal shows again");

    const file = fixture.findLast("mountButton", (entry) => entry.props.label === "File 2 items in Workspace");
    await file.props.onClick();
    await fixture.flush();
    assert.deepEqual(approvals, [{ id: "chat-architect", toolCallId: "proposal-ui-2" }]);
    assert.match(text(), /Filed 2 item\(s\) in the workspace/);
    assert.equal(
      fixture.all("mountButton").filter((entry) => entry.props.label === "File 2 items in Workspace").length,
      0,
      "an approved proposal offers no second approval",
    );
  } finally {
    fixture.restore();
  }
});
