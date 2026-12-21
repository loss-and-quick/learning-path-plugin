/** Path Hub frontend tests.
 *
 * Public-API test double only: the real view is mounted against a recorded host
 * UI and an in-memory JSON backend. These tests prove disposal, roadmap
 * rendering and navigation, Architect chat state, document-conversion failures and
 * `onResync` recovery without a browser or a model request.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { PluginAgentSnapshot } from "learnharness-plugin-api";
import { mountPathHub } from "../src/view/path-hub.ts";
import { effectiveArtifact } from "../src/view/node-inspector.ts";
import { ARTIFACT_CATALOG } from "../src/domain.ts";
import type { LearningPath } from "../src/domain.ts";
import { makePath } from "./fixtures.ts";
import { createViewFixture, fire, makeConversation, roadmapCard, selectOverviewCard, selectRoadmapCard, setSelect } from "./view-host.ts";
import type { MountRecord, ViewFixture } from "./view-host.ts";

function assistant(text: string): PluginAgentSnapshot["messages"][number] {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    timestamp: Date.now(),
    api: "openai-completions",
    provider: "test",
    model: "test",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop",
  };
}

function user(text: string): PluginAgentSnapshot["messages"][number] {
  return { role: "user", content: text, timestamp: Date.now() };
}

function snapshot(id: string, overrides: Partial<PluginAgentSnapshot> = {}): PluginAgentSnapshot {
  return makeConversation(id, overrides);
}

function liveButtons(fixture: ViewFixture): MountRecord[] {
  return fixture.all("mountButton");
}

/** The Architect pane's two native upload controls: one label-wrapped file
 * input per flow, in DOM order (sources first, workspace second). */
function uploadControls(root: HTMLElement): {
  sourcesLabel: HTMLLabelElement;
  sourcesInput: HTMLInputElement;
  workspaceLabel: HTMLLabelElement;
  workspaceInput: HTMLInputElement;
} {
  const labels = [...root.querySelectorAll<HTMLLabelElement>(".lp-upload-row label")];
  assert.equal(labels.length, 2, "the pane carries one label per upload flow");
  const [sourcesLabel, workspaceLabel] = labels as [HTMLLabelElement, HTMLLabelElement];
  const sourcesInput = sourcesLabel.querySelector<HTMLInputElement>('input[type="file"]');
  const workspaceInput = workspaceLabel.querySelector<HTMLInputElement>('input[type="file"]');
  assert.ok(sourcesInput, "the sources label wraps its own file input");
  assert.ok(workspaceInput, "the workspace label wraps its own file input");
  return { sourcesLabel, sourcesInput, workspaceLabel, workspaceInput };
}

/** Deliver a picked file through one of the native file-input events. */
function pickFile(input: HTMLInputElement, file: File | null, event = "change"): void {
  Object.defineProperty(input, "files", { configurable: true, value: { item: () => file } });
  fire(input, event);
}

/** A pointer event carrying the fields the bar's drag handler reads; the
 * test double's generic Event carries none of them by default. */
function pointerEvent(
  document: Document,
  type: string,
  fields: { pointerId?: number; clientX?: number; clientY?: number; button?: number } = {},
): Event {
  const event = document.createEvent("Event");
  event.initEvent(type, true, true);
  for (const [key, value] of Object.entries(fields)) {
    Object.defineProperty(event, key, { configurable: true, value });
  }
  return event;
}

/** A DOMRect literal for geometry stubs: the test host has no layout engine. */
function rect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON() {},
  } as DOMRect;
}

/** The test host has no real viewport: stub its measured size like a browser. */
function setViewport(view: Window, width: number, height: number): void {
  Object.defineProperty(view, "innerWidth", { configurable: true, value: width });
  Object.defineProperty(view, "innerHeight", { configurable: true, value: height });
  const documentElement = view.document.createElement("html");
  Object.defineProperty(documentElement, "clientWidth", { configurable: true, value: width });
  Object.defineProperty(view.document, "documentElement", { configurable: true, value: documentElement });
}

function fireWindow(view: Window, type: string): void {
  const event = view.document.createEvent("Event");
  event.initEvent(type, false, false);
  view.dispatchEvent(event);
}

async function mounted(fixture: ViewFixture): Promise<HTMLElement> {
  const container = fixture.root;
  fixture.context.signal.addEventListener("abort", () => container.replaceChildren());
  mountPathHub(fixture.context, container, fixture.context.signal);
  await fixture.flush();
  return container;
}

test("Path Hub mounts every surface and disposes widgets, roadmap cards and listeners on unmount", async () => {
  const path = makePath();
  const fixture = createViewFixture({
    paths: [path],
    conversations: [snapshot("chat-architect", { messages: [assistant("Here is a plan.")] })],
  });
  try {
    const container = await mounted(fixture);

    assert.equal(fixture.all("mountTree").length, 0, "the host tree widget is gone from the Path Hub");
    assert.equal(
      container.querySelector<HTMLElement>(".lp-path-pane .lp-pane-title")!.textContent,
      "Path roadmap",
      "the roadmap is the path pane's lens, not a tree",
    );
    const lanes = container.querySelectorAll<HTMLElement>(".lp-lane");
    assert.equal(lanes.length, 2, "makePath()'s two modules are lanes");
    const cards = container.querySelectorAll<HTMLElement>(".lp-roadmap-card");
    assert.equal(cards.length, 6, "every node is a card");
    assert.ok(
      [...cards].every((card) => card.tagName === "BUTTON" && card.getAttribute("type") === "button"),
      "cards are real, keyboard-focusable buttons",
    );
    assert.equal(fixture.all("mountStandardComposer").length, 1);
    assert.equal(fixture.all("mountMarkdown").length, 1, "the stored Architect turn is rendered as Markdown");
    assert.ok(liveButtons(fixture).some((button) => button.props.label === "New path"));
    assert.ok(liveButtons(fixture).some((button) => button.props.label === "Edit selected path"));
    const uploads = uploadControls(container);
    assert.equal(uploads.sourcesLabel.textContent, "Use as Architect source…");
    assert.equal(uploads.workspaceLabel.textContent, "File in Workspace…");
    for (const label of [uploads.sourcesLabel, uploads.workspaceLabel]) {
      assert.match(
        label.title,
        /Convert a PDF or text document/,
        "each upload trigger explains its destination on hover",
      );
    }
    assert.equal(
      fixture.all("mountButton").filter((button) => button.props.label === "Use as Architect source…" ||
        button.props.label === "File in Workspace…").length,
      0,
      "the upload triggers are native labels, not host buttons",
    );
    assert.ok(fixture.all("mountBadge").length >= 12, "node type and progression badges mount inside the cards");
    assert.match(container.textContent ?? "", /1 of 6 nodes consolidated/);

    const callsBefore = fixture.calls.length;
    fixture.controller.abort();
    await fixture.flush();

    assert.equal(container.childElementCount, 0, "the view root removes itself");
    assert.ok(fixture.records.length > 0);
    assert.ok(
      fixture.records.every((record) => record.disposed >= 1),
      "every ctx.ui handle, including card badges, is disposed exactly through its signal",
    );

    fixture.emit("paths-changed", { id: path.id });
    fixture.resync();
    await fixture.flush();
    assert.equal(fixture.calls.length, callsBefore, "aborted listeners stop refetching");
  } finally {
    fixture.restore();
  }
});

test("roadmap renders module lanes and node cards with badges and preserves selection across updates", async () => {
  const path = makePath();
  const fixture = createViewFixture({
    paths: [path],
    conversations: [snapshot("chat-architect")],
  });
  try {
    await mounted(fixture);
    const lanes = [...fixture.root.querySelectorAll<HTMLElement>(".lp-lane")];
    assert.deepEqual(
      lanes.map((lane) => lane.querySelector(".lp-lane-title")?.textContent),
      ["Structure first", "Synthesis"],
    );
    assert.match(lanes[0]!.textContent ?? "", /1\/3 consolidated/);
    assert.match(lanes[1]!.textContent ?? "", /0\/3 consolidated/);
    assert.deepEqual(
      [...fixture.root.querySelectorAll<HTMLElement>(".lp-roadmap-card")].map(
        (card) => card.dataset.nodeId,
      ),
      ["n-holistic", "n-concept", "n-skill", "n-contrast", "n-checkpoint", "n-bridge"],
    );
    assert.match(
      roadmapCard(fixture.root, "n-concept").textContent ?? "",
      /1 teaching/,
      "child chats are counted on the card where they are linked",
    );
    assert.deepEqual(
      fixture
        .all("mountBadge")
        // Card badges mount into `lp-badge-row` hosts; overview and inspector
        // badges use `lp-badge-host`, so this scopes the assertion.
        .filter((badge) => badge.container.closest(".lp-roadmap-card") !== null)
        .slice(0, 6)
        .map((badge) => badge.props.text),
      ["Holistic", "Consolidated", "Concept", "In progress", "Skill", "Unstarted"],
    );

    const initialArchitectCalls = fixture.calls.filter((call) => call.name.startsWith("architect")).length;
    const conceptCard = selectRoadmapCard(fixture.root, "n-concept");
    await fixture.flush();
    const inspector = fixture.root.querySelector<HTMLElement>(".lp-inspector")!;
    assert.equal(inspector.dataset.nodeId, "n-concept");
    assert.match(inspector.textContent ?? "", /Understand n-concept from first principles\./);
    assert.match(inspector.textContent ?? "", /OSTEP — chapter 26, section 27\.1, pages 301-320/);
    assert.match(inspector.textContent ?? "", /Skim the module overview and the running example\./);
    assert.match(inspector.textContent ?? "", /Why the framework recommends this/);
    assert.match(inspector.textContent ?? "", /Eliminates hand-waving/);
    assert.equal(
      inspector.querySelector<HTMLSelectElement>('select[aria-label="Artifact type"]')!.value,
      "micro_code",
    );

    assert.equal(
      roadmapCard(fixture.root, "n-concept").getAttribute("aria-pressed"),
      "true",
      "the selected card is marked",
    );
    assert.match(roadmapCard(fixture.root, "n-concept").className, /lp-roadmap-card-selected/);
    assert.equal(
      roadmapCard(fixture.root, "n-concept"),
      conceptCard,
      "selection repaints in place, so keyboard focus stays on the card",
    );

    const interleaved = liveButtons(fixture).find((button) => button.props.label === "Node n-holistic");
    assert.ok(interleaved, "interleaved prior nodes are followable links");
    await interleaved.props.onClick();
    assert.equal(fixture.root.querySelector<HTMLElement>(".lp-inspector")!.dataset.nodeId, "n-holistic");
    assert.equal(roadmapCard(fixture.root, "n-holistic").getAttribute("aria-pressed"), "true");
    assert.equal(roadmapCard(fixture.root, "n-concept").getAttribute("aria-pressed"), "false");

    // A path refresh rebuilds the cards; the selection belongs to the hub, not
    // to the DOM, so it survives the re-render with the inspector intact.
    fixture.emit("paths-changed", { id: path.id });
    await fixture.flush();
    assert.equal(
      roadmapCard(fixture.root, "n-holistic").getAttribute("aria-pressed"),
      "true",
      "selection survives a roadmap re-render",
    );
    assert.equal(
      fixture.root.querySelector<HTMLElement>(".lp-inspector")!.dataset.nodeId,
      "n-holistic",
      "re-rendering the roadmap never clears the inspector selection",
    );

    // Child chats stay openable from the inspector that the card selected into.
    selectRoadmapCard(fixture.root, "n-concept");
    await fixture.flush();
    await liveButtons(fixture).find((button) => button.props.label === "Actions")!.props.onClick();
    const menu = fixture.find("openMenu");
    assert.equal(menu.props.label, "Session actions for First teaching chat");
    const open = menu.props.items.find((item: { key: string }) => item.key === "open");
    assert.ok(open, "a linked child chat exposes a navigation action in the inspector");
    await open.onSelect();
    assert.deepEqual(fixture.openedSessions, ["chat-1"]);
    assert.equal(
      fixture.calls.filter((call) => call.name.startsWith("architect")).length,
      initialArchitectCalls,
      "roadmap navigation never refetches or restarts the Architect",
    );
  } finally {
    fixture.restore();
  }
});

test("node inspector persists progression and artifact choices and refreshes badges and progress", async () => {
  const path = makePath();
  const fixture = createViewFixture({ paths: [path], conversations: [snapshot("chat-architect")] });
  try {
    await mounted(fixture);
    selectRoadmapCard(fixture.root, "n-concept");

    const progression = fixture.root.querySelector<HTMLSelectElement>('select[aria-label="Progression"]')!;
    setSelect(progression, "consolidated");
    await fixture.flush();
    assert.deepEqual(fixture.calls.filter((call) => call.name === "paths.updateNode").at(-1)?.input, {
      pathId: path.id,
      nodeId: "n-concept",
      progression: "consolidated",
    });
    assert.match(fixture.root.textContent ?? "", /2 of 6 nodes consolidated · 1 in progress/);
    assert.ok(
      fixture
        .all("mountBadge")
        .some(
          (badge) =>
            badge.props.text === "Consolidated" &&
            badge.container.closest(".lp-roadmap-card")?.getAttribute("aria-pressed") === "true",
        ),
      "the selected card's progression badge updates with the record",
    );

    const artifact = fixture.root.querySelector<HTMLSelectElement>('select[aria-label="Artifact type"]')!;
    setSelect(artifact, "relational_map");
    await fixture.flush();
    assert.deepEqual(fixture.calls.filter((call) => call.name === "paths.updateNode").at(-1)?.input, {
      pathId: path.id,
      nodeId: "n-concept",
      artifactType: "relational_map",
    });
    const updated = fixture.paths.get(path.id)!;
    const node = updated.modules[0]!.nodes.find((candidate) => candidate.id === "n-concept")!;
    assert.equal(effectiveArtifact(updated, node), "relational_map");
    assert.match(
      fixture.root.querySelector<HTMLElement>(".lp-artifact-justification")!.textContent ?? "",
      /Externalizes mental structure/,
    );

    // Clearing the override falls back to the path default and keeps the card justified.
    setSelect(artifact, "");
    await fixture.flush();
    const afterClear = fixture.paths.get(path.id)!;
    assert.equal(
      afterClear.modules[0]!.nodes.find((candidate) => candidate.id === "n-concept")!.artifactConfig,
      null,
    );
    assert.match(
      fixture.root.querySelector<HTMLElement>(".lp-artifact-justification")!.textContent ?? "",
      /Crystallizes atomic hooks/,
      "the path default (retrieval cue) now supplies the justification",
    );
    assert.equal(ARTIFACT_CATALOG.length, 6);
  } finally {
    fixture.restore();
  }
});

test("an unsent Architect draft and attached source are restored without sending", async () => {
  const fixture = createViewFixture({ paths: [makePath()] });
  const restore = { hasSnapshot: false, conversationId: null as string | null, architectOpen: false, selectedPathId: null as string | null };
  try {
    const first = new AbortController();
    const cleanup = mountPathHub(fixture.context, fixture.root, first.signal, { architectRestore: restore });
    await fixture.flush();
    const newPath = fixture.all("mountButton").find((item) => item.props.label === "New path")!;
    await newPath.props.onClick();
    const composer = fixture.find("mountStandardComposer");
    composer.props.composer.onChange("Unsent study draft");
    const input = fixture.root.querySelector<HTMLInputElement>(".lp-upload-row input[type=file]")!;
    const file = new File(["# attachment"], "attached.md", { type: "text/markdown" });
    Object.defineProperty(input, "files", { configurable: true, value: { item: () => file } });
    fire(input, "change");
    await fixture.flush();
    assert.equal(fixture.root.querySelectorAll(".lp-source-chip").length, 1);
    first.abort(); cleanup(); fixture.root.replaceChildren();
    const second = new AbortController();
    const secondCleanup = mountPathHub(fixture.context, fixture.root, second.signal, { architectRestore: restore });
    await fixture.flush();
    assert.equal(fixture.find("mountStandardComposer").props.composer.value, "Unsent study draft");
    assert.equal(fixture.root.querySelectorAll(".lp-source-chip").length, 1);
    assert.equal(fixture.calls.filter((call) => call.name === "architect.send").length, 0);
    second.abort(); secondCleanup();
  } finally { fixture.restore(); }
});

test("a delayed node edit does not repaint a different path", async () => {
  const first = makePath();
  const second = { ...first, id: "path-other", goal: "Study a different topic." };
  const fixture = createViewFixture({ paths: [first, second], conversations: [snapshot("chat-architect")] });
  const call = fixture.context.call;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  fixture.context.call = async <T>(name: string, input?: unknown): Promise<T> => {
    const result = await call<T>(name, input);
    if (name === "paths.updateNode") await pending;
    return result;
  };
  try {
    await mounted(fixture);
    selectRoadmapCard(fixture.root, "n-concept");
    const progression = fixture.root.querySelector<HTMLSelectElement>('select[aria-label="Progression"]')!;
    setSelect(progression, "consolidated");
    selectOverviewCard(fixture.root, second.id);
    await fixture.flush();
    const goal = fixture.root.querySelector(".lp-goal")!;
    assert.equal(goal.textContent, second.goal);

    release();
    await fixture.flush();
    assert.equal(goal.textContent, second.goal);
    const savedNode = fixture.paths.get(first.id)!.modules[0]!.nodes.find((node) => node.id === "n-concept");
    assert.equal(savedNode?.progression, "consolidated");
  } finally {
    fixture.restore();
  }
});

test("out-of-order node mutation responses do not replace a newer edit", async () => {
  const fixture = createViewFixture({ paths: [makePath()], conversations: [snapshot("chat-architect")] });
  const originalCall = fixture.context.call.bind(fixture.context);
  let releaseFirst!: () => void;
  let updates = 0;
  fixture.context.call = async <T>(name: string, input?: unknown): Promise<T> => {
    const result = await originalCall<T>(name, input);
    if (name === "paths.updateNode" && ++updates === 1) await new Promise<void>((resolve) => { releaseFirst = resolve; });
    return result;
  };
  try {
    await mounted(fixture);
    selectRoadmapCard(fixture.root, "n-concept");
    const progression = fixture.root.querySelector<HTMLSelectElement>('select[aria-label="Progression"]')!;
    setSelect(progression, "consolidated");
    setSelect(progression, "in_progress");
    await fixture.flush();
    releaseFirst();
    await fixture.flush();
    assert.equal(fixture.root.querySelector<HTMLSelectElement>('select[aria-label="Progression"]')!.value, "in_progress");
  } finally { fixture.restore(); }
});

test("Architect chat sends, shows busy state and adopts notification snapshots as Markdown turns", async () => {
  const path = makePath();
  const fixture = createViewFixture({
    paths: [path],
    conversations: [
      snapshot("chat-architect", { messages: [user("Build me a linear algebra path."), assistant("Here is a plan.")] }),
    ],
  });
  try {
    await mounted(fixture);
    assert.equal(fixture.all("mountMarkdown").length, 1);
    assert.equal(fixture.find("mountMarkdown").props.text, "Here is a plan.");

    const composer = fixture.find("mountStandardComposer");
    assert.equal(composer.props.composer.value, "");
    assert.equal(composer.props.composer.busy, false);
    assert.equal(typeof composer.props.composer.onStop, "function");
    assert.equal(typeof composer.props.dictation.onTranscript, "function");

    await composer.props.composer.onChange("Refine module two.");
    assert.equal(fixture.find("mountStandardComposer").props.composer.value, "Refine module two.");

    await composer.props.composer.onSend();
    await fixture.flush();
    const send = fixture.calls.filter((call) => call.name === "architect.send").at(-1);
    assert.ok(send);
    assert.deepEqual(
      { id: (send.input as { id: string }).id, text: (send.input as { text: string }).text },
      { id: "chat-architect", text: "Refine module two." },
    );
    assert.equal(fixture.find("mountStandardComposer").props.composer.busy, true);
    assert.match(
      fixture.root.querySelector<HTMLElement>(".lp-architect-status")!.textContent ?? "",
      /Architect is thinking/,
    );

    const updated = structuredClone(fixture.conversations.get("chat-architect")!);
    updated.status = "idle";
    updated.messages = [...updated.messages, assistant("Module two now has a contrast node.")];
    fixture.conversations.set("chat-architect", updated);
    fixture.emit("architect-changed", { id: "chat-architect", kind: "state", status: "idle" });
    await fixture.flush();

    assert.equal(fixture.find("mountStandardComposer").props.composer.busy, false);
    assert.ok(
      fixture.all("mountMarkdown").some((markdown) => markdown.props.text === "Module two now has a contrast node."),
    );
    assert.equal(fixture.find("mountStandardComposer").props.composer.value, "");

    // New path starts a fresh Architect conversation and opens the pane
    // without claiming refinement: the toggle label stays off.
    const create = liveButtons(fixture).find((button) => button.props.label === "New path")!;
    await create.props.onClick();
    await fixture.flush();
    assert.equal(fixture.calls.filter((call) => call.name === "architect.create").length, 0,
      "opening the composer must leave time to select a model before creating a conversation");
    assert.equal(fixture.find("mountStandardComposer").props.model.disabled, false);
    assert.ok(
      liveButtons(fixture).every((button) => button.props.label !== "Hide Architect"),
      "New path leaves the Edit selected path toggle off immediately, not only after the next repaint",
    );
    fixture.emit("paths-changed", { id: path.id });
    await fixture.flush();
    assert.equal(fixture.find("mountStandardComposer").props.model.disabled, false,
      "a path refresh must not replace the new model-selection draft with the old chat");
    assert.equal(fixture.root.querySelector<HTMLElement>(".lp-architect-pane")!.hidden, false,
      "New path opens the Architect surface");
    assert.ok(
      liveButtons(fixture).every((button) => button.props.label !== "Hide Architect"),
      "a fresh new-path draft is creation, not refinement: the Edit selected path toggle stays off",
    );
  } finally {
    fixture.restore();
  }
});

test("a new path chooses its Architect model before the conversation is created", async () => {
  const fixture = createViewFixture();
  try {
    await mounted(fixture);
    const composer = fixture.find("mountStandardComposer");
    assert.match(fixture.root.querySelector(".lp-model-hint")?.textContent ?? "", /configured default/);
    await composer.props.model.onChange({ provider: "custom", id: "chosen-architect" });
    assert.equal(composer.props.thinking.value, undefined);
    await composer.props.thinking.onChange("high");
    await composer.props.model.onChange({ provider: "custom", id: "another-model" });
    assert.equal(composer.props.thinking.value, undefined, "changing models clears incompatible thinking");
    await composer.props.model.onChange({ provider: "custom", id: "chosen-architect" });
    await composer.props.thinking.onChange("high");
    await liveButtons(fixture).find((button) => button.props.label === "New path")!.props.onClick();
    assert.deepEqual(composer.props.model.value, { provider: "custom", id: "chosen-architect" },
      "opening an already-empty draft does not discard a model choice");
    await composer.props.composer.onChange("Teach me geometry");
    await composer.props.composer.onSend();
    await fixture.flush();
    const created = fixture.calls.find((call) => call.name === "architect.create");
    assert.deepEqual((created?.input as { model: unknown }).model,
      { provider: "custom", id: "chosen-architect", thinkingLevel: "high" });
    assert.ok(fixture.calls.some((call) => call.name === "architect.send"));
    assert.equal(composer.props.model.disabled, true, "the model is fixed for this conversation");
    await composer.props.composer.onStop();
    await fixture.flush();
    const newPath = liveButtons(fixture).find((button) => button.props.label === "New path")!;
    await newPath.props.onClick();
    assert.equal(composer.props.model.disabled, false);
    assert.equal(composer.props.model.value, undefined);
    assert.equal(composer.props.thinking.value, undefined);
    assert.equal(fixture.calls.filter((call) => call.name === "architect.create").length, 1);
  } finally {
    fixture.restore();
  }
});

test("Architect shows streamed reasoning and tool activity while a path is being built", async () => {
  const fixture = createViewFixture({ paths: [makePath()], conversations: [snapshot("chat-architect", { status: "running" })] });
  try {
    await mounted(fixture);
    const progress = structuredClone(fixture.conversations.get("chat-architect")!);
    progress.partial = { role: "assistant", content: [
      { type: "thinking", thinking: "Map the chapter headings to the concepts." },
      { type: "toolCall", name: "read_uploaded_source_chunk", id: "call-1", arguments: {} },
      { type: "text", text: "Drafting the outline…" },
    ], api: "openai-completions", provider: "test", model: "test", timestamp: Date.now(), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop" };
    fixture.conversations.set("chat-architect", progress);
    fixture.emit("architect-changed", { id: "chat-architect" });
    await fixture.flush();
    assert.match(fixture.root.querySelector(".lp-chat-reasoning")?.textContent ?? "", /Map the chapter headings/);
    assert.match(fixture.root.querySelector(".lp-chat-activity")?.textContent ?? "", /read_uploaded_source_chunk/);
    assert.ok(fixture.all("mountMarkdown").some((mount) => mount.props.text === "Drafting the outline…"));
  } finally {
    fixture.restore();
  }
});

test("background refreshes keep the conversation in view and select the path it creates", async () => {
  const fixture = createViewFixture({ paths: [makePath()], conversations: [snapshot("chat-architect")] });
  try {
    await mounted(fixture);
    await liveButtons(fixture).find((button) => button.props.label === "New path")!.props.onClick();
    const composer = fixture.find("mountStandardComposer");
    await composer.props.composer.onChange("Teach me shaders");
    await composer.props.composer.onSend();
    await fixture.flush();
    const created = fixture.calls.find((call) => call.name === "architect.create");
    assert.ok(created);
    const newChat = [...fixture.conversations.keys()].find((id) => id !== "chat-architect")!;
    const loads = () => fixture.calls.filter((call) => call.name === "architect.get" &&
      (call.input as { id: string }).id === "chat-architect").length;
    const before = loads();

    // Child-chat progress on the selected path must not switch the pane back.
    fixture.emit("paths-changed", { id: "path-linear-algebra" });
    await fixture.flush();
    assert.equal(loads(), before, "the running new conversation stays in view");

    // The new conversation saves its path: the hub selects it.
    const shaders = { ...makePath(), id: "path-shaders", title: "Shaders", architectChatId: newChat };
    fixture.paths.set(shaders.id, shaders);
    fixture.emit("paths-changed", { id: shaders.id, created: true });
    await fixture.flush();
    assert.equal(loads(), before);
    assert.equal(
      fixture.root.querySelector<HTMLElement>(".lp-path-card-selected")?.dataset.pathId,
      "path-shaders",
      "the overview marks the created path as selected",
    );
  } finally {
    fixture.restore();
  }
});

test("Edit selected path over an unsent draft opens the selected path's conversation", async () => {
  const fixture = createViewFixture({ paths: [makePath()], conversations: [snapshot("chat-architect")] });
  try {
    await mounted(fixture);
    await liveButtons(fixture).find((button) => button.props.label === "New path")!.props.onClick();
    await fixture.flush();
    assert.equal(fixture.find("mountStandardComposer").props.model.disabled, false, "a new draft is open");
    const refine = () => liveButtons(fixture).find((button) => button.props.label === "Edit selected path" || button.props.label === "Hide Architect")!;
    // One press refines: the selected path's conversation replaces the draft.
    await refine().props.onClick();
    await fixture.flush();
    assert.equal(fixture.find("mountStandardComposer").props.model.disabled, true,
      "the path's existing conversation replaced the draft");
    assert.equal(fixture.calls.filter((call) => call.name === "architect.create").length, 0);
    assert.ok(liveButtons(fixture).some((button) => button.props.label === "Hide Architect"),
      "the pane now refines the selected path");
    // While refining the selected path, the toggle closes the pane again.
    await refine().props.onClick();
    await fixture.flush();
    assert.equal(fixture.root.querySelector<HTMLElement>(".lp-architect-pane")!.hidden, true);
  } finally {
    fixture.restore();
  }
});

test("switching paths must not steal the pane from a running new-path conversation", async () => {
  const linear = makePath();
  const geometry = { ...makePath(), id: "path-geometry", title: "Geometry", architectChatId: "chat-geometry" };
  const fixture = createViewFixture({
    paths: [linear, geometry],
    conversations: [snapshot("chat-architect"), snapshot("chat-geometry")],
  });
  try {
    await mounted(fixture);
    await liveButtons(fixture).find((button) => button.props.label === "New path")!.props.onClick();
    const composer = fixture.find("mountStandardComposer");
    await composer.props.composer.onChange("Teach me shaders");
    await composer.props.composer.onSend();
    await fixture.flush();
    assert.equal(fixture.calls.filter((call) => call.name === "architect.create").length, 1);
    const geometryLoads = () => fixture.calls.filter((call) => call.name === "architect.get" &&
      (call.input as { id: string }).id === "chat-geometry").length;

    // The learner browses to another path while the new-path run is working.
    selectOverviewCard(fixture.root, "path-geometry");
    await fixture.flush();
    assert.equal(geometryLoads(), 0,
      "selecting another path must not load its conversation over the run in progress");

    // Nor may a background refresh for that other path swap the pane away.
    fixture.emit("paths-changed", { id: "path-geometry" });
    await fixture.flush();
    assert.equal(geometryLoads(), 0,
      "a background refresh must not steal an unclaimed new-path conversation");
  } finally {
    fixture.restore();
  }
});

test("a remount recovers an unclaimed running Architect conversation and opens the pane", async () => {
  const path = makePath();
  let releaseList!: () => void;
  let firstCalls = 0;
  const restore = { hasSnapshot: false, conversationId: null as string | null, architectOpen: false, selectedPathId: null as string | null };
  const running = snapshot("draft-running", { status: "running", messages: [user("Still running."), assistant("Still running.")] });
  const fixture = createViewFixture({
    paths: [path],
    conversations: [running],
    delayCall: async (name) => {
      if (name === "architect.list" && firstCalls === 0) {
        firstCalls++;
        await new Promise<void>((resolve) => { releaseList = resolve; });
      }
    },
  });
  try {
    const firstController = new AbortController();
    const firstCleanup = mountPathHub(fixture.context, fixture.root, firstController.signal, { architectRestore: restore });
    await fixture.flush();
    firstController.abort();
    firstCleanup();
    releaseList();
    fixture.root.replaceChildren();
    const secondController = new AbortController();
    const secondCleanup = mountPathHub(fixture.context, fixture.root, secondController.signal, { architectRestore: restore });
    await fixture.flush();
    assert.equal(fixture.root.querySelector<HTMLElement>(".lp-architect-pane")!.hidden, false);
    assert.ok(fixture.all("mountMarkdown").some((mount) => mount.props.text === "Still running."));
    secondController.abort();
    secondCleanup();
  } finally {
    fixture.restore();
  }
});

test("one activation restores the Architect conversation and visibility across remounts", async () => {
  const fixture = createViewFixture({
    paths: [makePath()],
    conversations: [snapshot("chat-architect", { messages: [assistant("Saved plan.")] })],
  });
  const restore = { hasSnapshot: false, conversationId: null as string | null, architectOpen: false, selectedPathId: null as string | null };
  let firstCleanup: (() => void) | undefined;
  try {
    const firstController = new AbortController();
    firstCleanup = mountPathHub(fixture.context, fixture.root, firstController.signal, {
      architectRestore: restore,
    });
    await fixture.flush();
    const refine = liveButtons(fixture).find((button) => button.props.label === "Edit selected path")!;
    await refine.props.onClick();
    await fixture.flush();
    assert.equal(restore.conversationId, "chat-architect");
    assert.equal(restore.architectOpen, true);

    // The run can finish while the tab is away; restoration uses the saved id
    // and open state rather than requiring it to remain running.
    const completed = structuredClone(fixture.conversations.get("chat-architect")!);
    completed.status = "waiting";
    fixture.conversations.set("chat-architect", completed);
    firstController.abort();
    firstCleanup();
    fixture.root.replaceChildren();

    const secondController = new AbortController();
    const secondCleanup = mountPathHub(fixture.context, fixture.root, secondController.signal, {
      architectRestore: restore,
    });
    await fixture.flush();
    assert.equal(fixture.root.querySelector<HTMLElement>(".lp-architect-pane")!.hidden, false);
    assert.ok(fixture.all("mountMarkdown").some((mount) => mount.props.text === "Saved plan."));
    secondController.abort();
    secondCleanup();
  } finally {
    firstCleanup?.();
    fixture.restore();
  }
});

test("a closed Architect pane stays closed across an activation remount", async () => {
  const fixture = createViewFixture({
    paths: [makePath()],
    conversations: [snapshot("chat-architect", { messages: [assistant("Saved plan.")] })],
  });
  const restore = { hasSnapshot: false, conversationId: null as string | null, architectOpen: false, selectedPathId: null as string | null };
  try {
    const firstController = new AbortController();
    const firstCleanup = mountPathHub(fixture.context, fixture.root, firstController.signal, {
      architectRestore: restore,
    });
    await fixture.flush();
    const refine = liveButtons(fixture).find((button) => button.props.label === "Edit selected path")!;
    await refine.props.onClick();
    await fixture.flush();
    await liveButtons(fixture).find((button) => button.props.label === "Hide Architect")!.props.onClick();
    assert.equal(restore.architectOpen, false);
    firstController.abort();
    firstCleanup();
    fixture.root.replaceChildren();

    const secondController = new AbortController();
    const secondCleanup = mountPathHub(fixture.context, fixture.root, secondController.signal, {
      architectRestore: restore,
    });
    await fixture.flush();
    assert.equal(fixture.root.querySelector<HTMLElement>(".lp-architect-pane")!.hidden, true);
    secondController.abort();
    secondCleanup();
  } finally {
    fixture.restore();
  }
});

test("cold start does not guess between multiple unclaimed running conversations", async () => {
  const fixture = createViewFixture({
    paths: [makePath()],
    conversations: [
      snapshot("draft-running-a", { status: "running", updatedAt: "2026-02-01T00:20:00.000Z" }),
      snapshot("draft-running-b", { status: "running", updatedAt: "2026-02-01T00:21:00.000Z" }),
    ],
  });
  try {
    const container = await mounted(fixture);
    assert.equal(container.querySelector<HTMLElement>(".lp-architect-pane")!.hidden, true);
    assert.ok(
      fixture.calls
        .filter((call) => call.name === "architect.get")
        .every((call) => (call.input as { id: string }).id !== "draft-running-a" &&
          (call.input as { id: string }).id !== "draft-running-b"),
      "multiple unclaimed runs are not guessed",
    );
  } finally {
    fixture.restore();
  }
});

test("the selected path's running chat opens the pane on mount and stays closed once closed", async () => {
  const path = makePath();
  const fixture = createViewFixture({
    paths: [path],
    conversations: [
      snapshot("chat-architect", {
        status: "running",
        messages: [user("Refine the module order."), assistant("Reordering…")],
      }),
    ],
  });
  try {
    const container = await mounted(fixture);
    const pane = container.querySelector<HTMLElement>(".lp-architect-pane")!;
    assert.equal(pane.hidden, false, "the path's running conversation opens the pane");
    assert.match(container.textContent ?? "", /Refine the module order\./);
    assert.equal(fixture.find("mountStandardComposer").props.composer.busy, true);
    assert.deepEqual(fixture.calls.find((call) => call.name === "architect.get")?.input, {
      id: "chat-architect",
    });

    // Closing the pane is the learner's choice: later refreshes keep it closed
    // while the hidden conversation keeps refreshing through notifications.
    await liveButtons(fixture)
      .find((button) => button.props.label === "Edit selected path" || button.props.label === "Hide Architect")!
      .props.onClick();
    await fixture.flush();
    assert.equal(pane.hidden, true);
    fixture.emit("paths-changed", { id: path.id });
    await fixture.flush();
    assert.equal(pane.hidden, true, "a background refresh never reopens a pane the learner closed");
  } finally {
    fixture.restore();
  }
});

test("streamed progress re-renders only the live turn, not the committed history", async () => {
  const fixture = createViewFixture({
    paths: [makePath()],
    conversations: [snapshot("chat-architect", {
      status: "running",
      messages: [user("Build a path"), assistant("First outline."), assistant("Second outline.")],
    })],
  });
  try {
    await mounted(fixture);
    const historyMounts = () => fixture.all("mountMarkdown").filter((mount) =>
      mount.props.text === "First outline." || mount.props.text === "Second outline.").length;
    const initial = historyMounts();
    assert.equal(initial, 2);
    const fullReads = () => fixture.calls.filter((call) => call.name === "architect.get").length;
    const readsBefore = fullReads();
    for (const text of ["Draft…", "Draft, more…"]) {
      const progress = structuredClone(fixture.conversations.get("chat-architect")!);
      progress.partial = { role: "assistant", content: [{ type: "text", text }], api: "openai-completions", provider: "test", model: "test", timestamp: Date.now(), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop" };
      fixture.conversations.set("chat-architect", progress);
      fixture.emit("architect-changed", { id: "chat-architect", messageCount: 3, partial: true });
      await fixture.flush();
    }
    assert.equal(historyMounts(), initial, "history markdown is not remounted per progress tick");
    assert.ok(fixture.all("mountMarkdown").some((mount) => mount.props.text === "Draft, more…"));
    assert.equal(fullReads(), readsBefore, "progress ticks never refetch the committed history");
    assert.equal(fixture.calls.filter((call) => call.name === "architect.progress").length, 2);

    // A committed message changes the count: the full conversation is reloaded.
    const committed = structuredClone(fixture.conversations.get("chat-architect")!);
    committed.messages = [...committed.messages, assistant("Third outline.")];
    delete committed.partial;
    committed.status = "idle";
    fixture.conversations.set("chat-architect", committed);
    fixture.emit("architect-changed", { id: "chat-architect", messageCount: 4, partial: false });
    await fixture.flush();
    assert.equal(fullReads(), readsBefore + 1);
    assert.ok(fixture.all("mountMarkdown").some((mount) => mount.props.text === "Third outline."));
    assert.ok(!fixture.root.querySelector(".lp-chat-partial"), "the finished partial is gone");
  } finally {
    fixture.restore();
  }
});

test("document upload surfaces conversion errors without saving and saves on success", async () => {
  const path = makePath();
  const fixture = createViewFixture({ paths: [path], conversations: [snapshot("chat-architect")] });
  try {
    await mounted(fixture);
    const { sourcesInput: input } = uploadControls(fixture.root);
    const file = new File(["not text"], "broken.pdf", { type: "application/pdf" });

    fixture.toMarkdown = async () => {
      throw new Error("Only UTF-8 text or a valid PDF can be converted.");
    };
    pickFile(input, file, "input");
    const status = () => fixture.root.querySelector<HTMLElement>(".lp-upload-status")!;
    assert.match(status().textContent ?? "", /Converting broken\.pdf/);
    fire(input, "change");
    assert.match(status().textContent ?? "", /Converting broken\.pdf/);
    await fixture.flush();
    assert.equal(status().dataset.state, "error");
    assert.match(status().textContent ?? "", /Could not use broken\.pdf/);
    assert.match(status().textContent ?? "", /Only UTF-8 text or a valid PDF/);
    assert.equal(fixture.uploaded.length, 0, "a failed conversion never reaches sources.save");
    assert.equal(fixture.calls.filter((call) => call.name === "sources.save").length, 0);
    assert.equal(fixture.find("mountStandardComposer").props.composer.value, "", "the draft is untouched");

    const good = new File(["# Book"], "book.md", { type: "text/markdown" });
    fixture.toMarkdown = async () => ({
      name: "book.md",
      markdown: "# Book\n\nConverted content.",
      notices: ["Page 2 was image-only and was skipped."],
    });
    pickFile(input, good);
    await fixture.flush();

    assert.deepEqual(fixture.uploaded, [{ name: "book.md", markdown: "# Book\n\nConverted content." }]);
    assert.equal(status().dataset.state, "success");
    assert.match(status().textContent ?? "", /Added book\.md/);
    assert.match(status().textContent ?? "", /Page 2 was image-only/);
    assert.equal(fixture.calls.filter((call) => call.name === "sources.save").length, 1);
    const chips = [...fixture.root.querySelectorAll<HTMLElement>(".lp-source-chip-name")].map(
      (node) => node.textContent,
    );
    assert.deepEqual(chips, ["book.md"]);
  } finally {
    fixture.restore();
  }
});

test("uploads are scoped to the current draft/conversation and cleared when starting a new path", async () => {
  const path = makePath();
  const fixture = createViewFixture({
    paths: [path],
    conversations: [snapshot("chat-architect", { messages: [assistant("Existing path.")] })],
  });
  try {
    await mounted(fixture);
    const { sourcesInput: input } = uploadControls(fixture.root);
    const upload = async (name: string, markdown: string) => {
      const file = new File([markdown], name, { type: "text/markdown" });
      fixture.toMarkdown = async () => ({ name, markdown, notices: [] });
      pickFile(input, file);
      await fixture.flush();
    };
    const chipNames = () =>
      [...fixture.root.querySelectorAll<HTMLElement>(".lp-source-chip-name")].map(
        (node) => node.textContent,
      );

    // Uploading into an existing conversation attaches directly via conversationId.
    await upload("existing-notes.md", "# Existing notes");
    const existingSave = fixture.calls.filter((call) => call.name === "sources.save").at(-1);
    assert.equal((existingSave?.input as { conversationId?: string }).conversationId, "chat-architect");
    assert.deepEqual(chipNames(), ["existing-notes.md"]);

    // Clicking remove detaches from the existing conversation.
    const detachBtn = fixture.root.querySelector<HTMLButtonElement>(".lp-source-chip-remove")!;
    fire(detachBtn, "click");
    await fixture.flush();
    const detachCall = fixture.calls.find((call) => call.name === "architect.detachSource");
    assert.deepEqual(detachCall?.input, { id: "chat-architect", sourceId: "source-1" });
    assert.deepEqual(chipNames(), []);

    // Upload again to existing conversation, then switch to New path:
    // the fresh draft starts with no chips and no stale upload status.
    await upload("stay-with-old.md", "# Old path only");
    assert.deepEqual(chipNames(), ["stay-with-old.md"]);

    await liveButtons(fixture).find((button) => button.props.label === "New path")!.props.onClick();
    await fixture.flush();
    assert.deepEqual(chipNames(), [], "starting a new path clears prior conversation attachments");
    assert.equal(fixture.root.querySelector<HTMLElement>(".lp-upload-status")!.textContent, "");

    // Upload two files into the fresh draft, remove one before sending, and
    // verify architect.create receives only the remaining draft sourceId.
    await upload("discard-me.md", "# Discard");
    await upload("new-syllabus.md", "# Algebra syllabus");
    const draftSave = fixture.calls.filter((call) => call.name === "sources.save").at(-1);
    assert.equal((draftSave?.input as { conversationId?: string }).conversationId, undefined);
    assert.deepEqual(chipNames(), ["discard-me.md", "new-syllabus.md"]);

    const firstRemove = fixture.root.querySelector<HTMLButtonElement>(".lp-source-chip-remove")!;
    fire(firstRemove, "click");
    await fixture.flush();
    assert.deepEqual(chipNames(), ["new-syllabus.md"]);

    const composer = fixture.find("mountStandardComposer");
    await composer.props.composer.onChange("Build a path from my syllabus");
    await composer.props.composer.onSend();
    await fixture.flush();

    const created = fixture.calls.filter((call) => call.name === "architect.create").at(-1);
    assert.deepEqual((created?.input as { sourceIds?: string[] }).sourceIds, ["source-4"]);
    assert.deepEqual(chipNames(), ["new-syllabus.md"]);

    // Stopping and starting another fresh draft sends no sourceIds at all.
    await composer.props.composer.onStop();
    await fixture.flush();
    await liveButtons(fixture).find((button) => button.props.label === "New path")!.props.onClick();
    await fixture.flush();
    assert.deepEqual(chipNames(), []);

    await composer.props.composer.onChange("Teach me Satisfactory");
    await composer.props.composer.onSend();
    await fixture.flush();
    const secondCreated = fixture.calls.filter((call) => call.name === "architect.create").at(-1);
    assert.equal((secondCreated?.input as { sourceIds?: string[] }).sourceIds, undefined);

    // Reopening the original path's conversation restores only its own source chip.
    await composer.props.composer.onStop();
    await fixture.flush();
    const refine = liveButtons(fixture).find((button) => button.props.label.startsWith("Edit selected path"))!;
    await refine.props.onClick();
    await fixture.flush();
    assert.deepEqual(chipNames(), ["stay-with-old.md"]);
  } finally {
    fixture.restore();
  }
});

test("upload pickers report a cancelled or empty selection instead of staying silent", async () => {
  const path = makePath();
  const fixture = createViewFixture({ paths: [path], conversations: [snapshot("chat-architect")] });
  try {
    await mounted(fixture);
    const { sourcesLabel, sourcesInput, workspaceLabel, workspaceInput } = uploadControls(fixture.root);
    assert.ok(sourcesLabel.contains(sourcesInput), "each label wraps its own input");
    assert.ok(workspaceLabel.contains(workspaceInput), "each label wraps its own input");
    const status = () => fixture.root.querySelector<HTMLElement>(".lp-upload-status")!;

    // Cancelling the picker without a choice says so instead of silence.
    fire(sourcesInput, "cancel");
    assert.match(status().textContent ?? "", /No file chosen/);
    assert.equal(status().dataset.state, undefined, "a no-op stays neutral");

    // A change carrying no file is equally honest.
    status().textContent = "Earlier result.";
    pickFile(sourcesInput, null);
    assert.match(status().textContent ?? "", /No file chosen/);
    assert.equal(fixture.calls.filter((call) => call.name === "sources.save").length, 0);
    status().textContent = "Earlier result.";
    fire(workspaceInput, "cancel");
    assert.match(status().textContent ?? "", /No file chosen/);
  } finally {
    fixture.restore();
  }
});

test("both upload pickers lock while a conversion is in flight and unlock after it lands", async () => {
  const path = makePath();
  const fixture = createViewFixture({ paths: [path], conversations: [snapshot("chat-architect")] });
  try {
    await mounted(fixture);
    const { sourcesLabel, sourcesInput, workspaceLabel, workspaceInput } = uploadControls(fixture.root);
    let release: (() => void) | null = null;
    fixture.toMarkdown = () =>
      new Promise((resolve) => {
        release = () => resolve({ name: "slow.md", markdown: "# Slow", notices: [] });
      });

    pickFile(sourcesInput, new File(["# Slow"], "slow.md", { type: "text/markdown" }));
    await fixture.flush();

    for (const label of [sourcesLabel, workspaceLabel]) {
      assert.equal(label.getAttribute("aria-disabled"), "true", "the label reads as disabled");
      assert.equal(label.hasAttribute("inert"), true, "the label cannot be activated");
    }
    assert.equal(sourcesInput.disabled, true, "the busy input refuses picks");
    assert.equal(workspaceInput.disabled, true, "the other flow's input refuses picks too");

    release!();
    await fixture.flush();
    for (const label of [sourcesLabel, workspaceLabel]) {
      assert.equal(label.getAttribute("aria-disabled"), null);
      assert.equal(label.hasAttribute("inert"), false);
    }
    assert.equal(sourcesInput.disabled, false);
    assert.equal(workspaceInput.disabled, false);
    assert.match(fixture.root.querySelector<HTMLElement>(".lp-upload-status")!.textContent ?? "", /Added slow\.md/);
  } finally {
    fixture.restore();
  }
});

test("onResync re-reads paths and the Architect conversation after missed notifications", async () => {
  const path = makePath();
  const fixture = createViewFixture({
    paths: [path],
    conversations: [snapshot("chat-architect", { messages: [assistant("First plan.")] })],
  });
  try {
    await mounted(fixture);
    assert.match(fixture.root.querySelector<HTMLElement>(".lp-goal")!.textContent ?? "", /Build durable/);

    const changed: LearningPath = {
      ...path,
      goal: "Updated goal after reconnect.",
      updatedAt: "2026-02-02T00:00:00.000Z",
    };
    fixture.paths.set(path.id, changed);
    const conversation = structuredClone(fixture.conversations.get("chat-architect")!);
    conversation.messages = [...conversation.messages, assistant("Recovered plan after reconnect.")];
    fixture.conversations.set("chat-architect", conversation);
    await fixture.flush();
    assert.match(
      fixture.root.querySelector<HTMLElement>(".lp-goal")!.textContent ?? "",
      /Build durable/,
      "a missed notification leaves the view stale",
    );

    const before = fixture.calls.length;
    fixture.resync();
    await fixture.flush();
    const names = fixture.calls.slice(before).map((call) => call.name);
    assert.ok(names.includes("paths.list"));
    assert.ok(names.includes("paths.get"));
    assert.ok(names.includes("architect.get"));
    assert.match(
      fixture.root.querySelector<HTMLElement>(".lp-goal")!.textContent ?? "",
      /Updated goal after reconnect\./,
    );
    assert.ok(
      fixture.all("mountMarkdown").some((markdown) => markdown.props.text === "Recovered plan after reconnect."),
      "the Architect transcript recovers from the authoritative snapshot",
    );

    const callsAfterResync = fixture.calls.length;
    fixture.controller.abort();
    fixture.resync();
    await fixture.flush();
    assert.equal(fixture.calls.length, callsAfterResync, "resync listeners are released with the view");
  } finally {
    fixture.restore();
  }
});

test("the detailed view floats: it never squeezes the roadmap, and Close deselects", async () => {
  const path = makePath();
  const fixture = createViewFixture({
    paths: [path],
    conversations: [snapshot("chat-architect")],
  });
  try {
    await mounted(fixture);

    // The inspector is a floating sibling of the body, not a grid column, so
    // the roadmap and the Architect conversation keep their full width.
    const body = fixture.root.querySelector<HTMLElement>(".lp-hub-body")!;
    const pane = fixture.root.querySelector<HTMLElement>(".lp-inspector-pane")!;
    assert.notEqual(pane.parentElement, body, "the detailed view is not a body column");
    assert.equal(pane.hidden, false, "the first selected node opens the floating details");

    const close = liveButtons(fixture).find((button) => button.props.label === "Close")!;
    assert.ok(close, "the floating pane carries a close control");
    await close.props.onClick();
    await fixture.flush();

    assert.equal(pane.hidden, true, "closing deselects and hides the floating window");
    assert.ok(!fixture.root.querySelector<HTMLElement>(".lp-inspector")!.dataset.nodeId);
    assert.equal(roadmapCard(fixture.root, "n-holistic").getAttribute("aria-pressed"), "false");

    // The live app refreshes in the background (notifications, resync). A
    // closed detailed view must stay closed instead of silently reselecting.
    fixture.emit("paths-changed", { id: path.id });
    await fixture.flush();
    fixture.resync();
    await fixture.flush();
    assert.equal(pane.hidden, true, "a background refresh never reopens the closed window");
    assert.ok(!fixture.root.querySelector<HTMLElement>(".lp-inspector")!.dataset.nodeId);
    assert.equal(
      body.querySelectorAll<HTMLElement>(":scope > *").length,
      2,
      "the body keeps exactly the roadmap pane and the Architect pane — the details and their workspace tab float",
    );

    // Reopening via a card click brings the same inspector back.
    await selectRoadmapCard(fixture.root, "n-concept");
    assert.equal(pane.hidden, false);
    assert.equal(fixture.root.querySelector<HTMLElement>(".lp-inspector")!.dataset.nodeId, "n-concept");
  } finally {
    fixture.restore();
  }
});

test("the floating details keep their title bar visible and expand on demand", async () => {
  const path = makePath();
  const fixture = createViewFixture({
    paths: [path],
    conversations: [snapshot("chat-architect")],
  });
  try {
    await mounted(fixture);

    // The frame carries a drag grip; an inner scroller owns the overflow so
    // the grip never scrolls with the content, and the bar sits inside it.
    const pane = fixture.root.querySelector<HTMLElement>(".lp-inspector-pane")!;
    const scroller = pane.querySelector<HTMLElement>(".lp-inspector-scroll")!;
    const bar = pane.querySelector<HTMLElement>(".lp-inspector-bar")!;
    assert.ok(pane.querySelector(".lp-inspector-grip"), "the frame exposes a resize grip");
    assert.equal(scroller.firstElementChild, bar, "the sticky bar is the scroller's first child");
    assert.ok(scroller.querySelector(":scope > .lp-inspector-content"), "details content follows the bar");
    assert.ok(scroller.querySelector(":scope > .lp-workspace-body"), "workspace content shares the scroller");
    assert.ok(!bar.classList.contains("lp-inspector-bar-hidden"), "the bar starts visible");

    // Scrolling down past the threshold fades the bar out of the way…
    scroller.scrollTop = 100;
    fire(scroller, "scroll");
    assert.ok(!bar.classList.contains("lp-inspector-bar-hidden"), "scrolling down keeps the bar visible");

    // …and scrolling back up brings the title, Expand and Close back.
    scroller.scrollTop = 40;
    fire(scroller, "scroll");
    assert.ok(!bar.classList.contains("lp-inspector-bar-hidden"), "scrolling up keeps the bar visible");

    // Switching nodes rewinds to the top with the bar in place.
    scroller.scrollTop = 100;
    fire(scroller, "scroll");
    assert.ok(!bar.classList.contains("lp-inspector-bar-hidden"));
    await selectRoadmapCard(fixture.root, "n-concept");
    assert.ok(!bar.classList.contains("lp-inspector-bar-hidden"), "a fresh node starts unscrolled");

    // Expand stretches the window across the hub; Restore brings it back. Both
    // are icon-only: the label stays the accessible name, the icon points to
    // the corners when collapsed and inward when stretched.
    const expand = liveButtons(fixture).find((button) => button.props.label === "Expand")!;
    assert.ok(expand, "the bar carries an expand control");
    assert.equal(expand.props.iconOnly, true, "the expand control is an icon-only button");
    assert.match(String(expand.props.icon ?? ""), /M8 3H5/, "the expand icon points to the corners");
    assert.equal(pane.style.top, "12px", "the floating window pins under the header");
    await expand.props.onClick();
    assert.ok(pane.classList.contains("lp-inspector-expanded"), "expanding widens the window");
    assert.equal(
      pane.style.top,
      "12px",
      "the expanded window keeps the same measured pin — just below the header, flush at the viewport margin once the page scrolls past it — so its bar never tucks under the header (zero rects here pin the margin)",
    );
    const restore = liveButtons(fixture).find((button) => button.props.label === "Restore")!;
    assert.ok(restore, "the expand control becomes a restore control");
    assert.match(String(restore.props.icon ?? ""), /M8 3v3/, "the restore icon points inward");
    await restore.props.onClick();
    assert.ok(!pane.classList.contains("lp-inspector-expanded"), "restoring returns to the half");
    assert.equal(pane.style.top, "12px", "restoring brings the measured pin back");

    // Close is an X, and still deselects with the new bar layout.
    const close = liveButtons(fixture).find((button) => button.props.label === "Close")!;
    assert.equal(close.props.iconOnly, true, "the close control is an icon-only button");
    assert.match(String(close.props.icon ?? ""), /M18 6 6 18/, "the close icon is an X");
    await close.props.onClick();
    await fixture.flush();
    assert.equal(pane.hidden, true, "close keeps working from the auto-hiding bar");
  } finally {
    fixture.restore();
  }
});

test("dragging the bar moves the window vertically and horizontally; double-click resets", async () => {
  const path = makePath();
  const fixture = createViewFixture({ paths: [path] });
  try {
    await mounted(fixture);
    const pane = fixture.root.querySelector<HTMLElement>(".lp-inspector-pane")!;
    const bar = pane.querySelector<HTMLElement>(".lp-inspector-bar")!;
    // Zero rects in the test host pin the window at the viewport margin; the
    // horizontal offset rides the same mechanism (left is only set from a
    // measured hub rect, which this host does not provide).
    assert.equal(pane.style.top, "12px");

    const doc = fixture.root.ownerDocument;
    // Drag down 100, then back up 40 within the same press.
    bar.dispatchEvent(pointerEvent(doc, "pointerdown", { pointerId: 7, clientX: 300, clientY: 20, button: 0 }));
    bar.dispatchEvent(pointerEvent(doc, "pointermove", { pointerId: 7, clientX: 300, clientY: 120 }));
    assert.equal(pane.style.top, "112px", "the window follows the drag downward");
    bar.dispatchEvent(pointerEvent(doc, "pointermove", { pointerId: 7, clientX: 250, clientY: 60 }));
    assert.equal(pane.style.top, "52px", "the offset rides along, up and down");
    bar.dispatchEvent(pointerEvent(doc, "pointerup", { pointerId: 7 }));

    // The dragged offset survives a background refresh.
    fixture.emit("paths-changed", { id: path.id });
    await fixture.flush();
    assert.equal(pane.style.top, "52px", "refreshes keep the dragged position");

    // Never above the viewport margin, however far up the pointer goes.
    bar.dispatchEvent(pointerEvent(doc, "pointerdown", { pointerId: 8, clientX: 300, clientY: 40, button: 0 }));
    bar.dispatchEvent(pointerEvent(doc, "pointermove", { pointerId: 8, clientX: 300, clientY: -600 }));
    assert.equal(pane.style.top, "12px", "the window never leaves the viewport");
    bar.dispatchEvent(pointerEvent(doc, "pointerup", { pointerId: 8 }));

    // A double-click on the bar puts the window back where it pins.
    bar.dispatchEvent(pointerEvent(doc, "pointerdown", { pointerId: 9, clientX: 300, clientY: 20, button: 0 }));
    bar.dispatchEvent(pointerEvent(doc, "pointermove", { pointerId: 9, clientX: 300, clientY: 120 }));
    bar.dispatchEvent(pointerEvent(doc, "pointerup", { pointerId: 9 }));
    assert.equal(pane.style.top, "112px");
    fire(bar, "dblclick");
    assert.equal(pane.style.top, "12px", "a double-click resets the pinned default");

    // A press on a tab is the tab's own, never a window move.
    const tab = bar.querySelector<HTMLElement>(".lp-tab")!;
    tab.dispatchEvent(pointerEvent(doc, "pointerdown", { pointerId: 10, clientX: 30, clientY: 20, button: 0 }));
    tab.dispatchEvent(pointerEvent(doc, "pointermove", { pointerId: 10, clientX: 30, clientY: 220 }));
    assert.equal(pane.style.top, "12px", "the tab's own press is not a window move");
    tab.dispatchEvent(pointerEvent(doc, "pointerup", { pointerId: 10 }));
  } finally {
    fixture.restore();
  }
});

test("the floating window stays below the host's standing view header while the view scrolls", async () => {
  const path = makePath();
  const fixture = createViewFixture({ paths: [path] });
  try {
    // The real host keeps its view header ("Learning Paths") standing above
    // the plugin's own scrolling region: a static top bar beside a scroll
    // container, so scrolling the region never moves the header. This test
    // host has no layout engine, so the chrome is stubbed to that shape.
    const doc = fixture.root.ownerDocument;
    const topBar = doc.createElement("header");
    topBar.textContent = "Learning Paths";
    const scrollRegion = doc.createElement("div");
    topBar.getBoundingClientRect = () =>
      ({ top: 0, bottom: 60, left: 0, right: 1024, width: 1024, height: 60, x: 0, y: 0, toJSON() {} }) as DOMRect;
    scrollRegion.getBoundingClientRect = () =>
      ({ top: 60, bottom: 800, left: 0, right: 1024, width: 1024, height: 740, x: 0, y: 60, toJSON() {} }) as DOMRect;
    Object.defineProperty(scrollRegion, "scrollHeight", { value: 4000 });
    Object.defineProperty(scrollRegion, "clientHeight", { value: 740 });
    doc.body.insertBefore(topBar, fixture.root);
    doc.body.insertBefore(scrollRegion, fixture.root);
    scrollRegion.append(fixture.root);
    const view = doc.defaultView as unknown as {
      getComputedStyle?: (candidate: Element) => { position: string; overflowY: string };
    };
    view.getComputedStyle = (candidate: Element) => ({
      position: "static",
      overflowY: candidate === (scrollRegion as Element) ? "auto" : "visible",
    });

    await mounted(fixture);
    await selectRoadmapCard(fixture.root, "n-skill");
    const pane = fixture.root.querySelector<HTMLElement>(".lp-inspector-pane")!;
    assert.equal(pane.style.top, "72px", "the pin clears the standing header (60 + 12 breathing room)");

    // Scrolling the plugin's own region re-pins under the header instead of
    // jumping to the viewport top, in both window shapes.
    fire(scrollRegion, "scroll");
    assert.equal(pane.style.top, "72px", "scrolling keeps the window under the standing header");
    const expand = liveButtons(fixture).find((button) => button.props.label === "Expand")!;
    await expand.props.onClick();
    assert.equal(pane.style.top, "72px", "the expanded window clears the standing header too");
    const restore = liveButtons(fixture).find((button) => button.props.label === "Restore")!;
    await restore.props.onClick();

    // Dragging up cannot tuck the window under the header either.
    const bar = pane.querySelector<HTMLElement>(".lp-inspector-bar")!;
    bar.dispatchEvent(pointerEvent(doc, "pointerdown", { pointerId: 11, clientX: 300, clientY: 80, button: 0 }));
    bar.dispatchEvent(pointerEvent(doc, "pointermove", { pointerId: 11, clientX: 300, clientY: -400 }));
    assert.equal(pane.style.top, "72px", "a drag never lifts the window above the header pin");
    bar.dispatchEvent(pointerEvent(doc, "pointerup", { pointerId: 11 }));
  } finally {
    fixture.restore();
  }
});

test("the floating window stays below host chrome that is stuck over the scrolling content", async () => {
  const path = makePath();
  const fixture = createViewFixture({ paths: [path] });
  try {
    await mounted(fixture);

    // Other hosts pin their header over the content with position: sticky.
    // The chrome is stubbed: a sticky header element above the plugin's
    // container with a measured-looking rect, and a getComputedStyle that
    // reports its position.
    const doc = fixture.root.ownerDocument;
    const hostHeader = doc.createElement("header");
    hostHeader.className = "host-view-header";
    hostHeader.textContent = "Learning Paths";
    hostHeader.getBoundingClientRect = () =>
      ({ top: 0, bottom: 56, left: 0, right: 1024, width: 1024, height: 56, x: 0, y: 0, toJSON() {} }) as DOMRect;
    doc.body.insertBefore(hostHeader, fixture.root);
    const view = doc.defaultView as unknown as {
      getComputedStyle?: (candidate: Element) => { position: string; overflowY: string };
    };
    view.getComputedStyle = (candidate: Element) => ({
      position: candidate === (hostHeader as Element) ? "sticky" : "static",
      overflowY: "visible",
    });

    await selectRoadmapCard(fixture.root, "n-skill");
    const pane = fixture.root.querySelector<HTMLElement>(".lp-inspector-pane")!;
    assert.equal(pane.style.top, "68px", "the pin clears the stuck host header (56 + 12 breathing room)");

    fire(fixture.root, "scroll");
    assert.equal(pane.style.top, "68px", "scrolling keeps the window under the stuck header");
  } finally {
    fixture.restore();
  }
});

test("the floating window stays clear of the Architect and docks in flow on a narrow hub", async () => {
  const path = makePath();
  const fixture = createViewFixture({
    paths: [path],
    conversations: [snapshot("chat-architect")],
  });
  try {
    const doc = fixture.root.ownerDocument;
    const view = doc.defaultView as Window;
    setViewport(view, 1400, 900);

    await mounted(fixture);
    const hub = fixture.root.querySelector<HTMLElement>(".lp-hub")!;
    hub.getBoundingClientRect = () => rect(100, 100, 1200, 800);
    fireWindow(view, "resize");
    // Open the Architect conversation: the window must not sit over it.
    const refine = liveButtons(fixture).find((button) => button.props.label === "Edit selected path")!;
    await refine.props.onClick();
    await fixture.flush();
    const architect = fixture.root.querySelector<HTMLElement>(".lp-architect-pane")!;
    assert.equal(architect.hidden, false, "the Architect conversation is open");
    const pane = fixture.root.querySelector<HTMLElement>(".lp-inspector-pane")!;
    assert.equal(pane.style.left, "100px", "the window anchors at the hub's left edge, over the roadmap");
    assert.equal(pane.style.width, "590px", "half the hub, like the roadmap column");
    const paneRight = Number.parseFloat(pane.style.left) + Number.parseFloat(pane.style.width);
    assert.ok(
      paneRight <= 100 + 600,
      `the window (right edge ${paneRight}) stays left of the Architect column`,
    );

    // Dragging right cannot push it over the Architect either.
    const bar = pane.querySelector<HTMLElement>(".lp-inspector-bar")!;
    bar.dispatchEvent(pointerEvent(doc, "pointerdown", { pointerId: 31, clientX: 200, clientY: 20, button: 0 }));
    bar.dispatchEvent(pointerEvent(doc, "pointermove", { pointerId: 31, clientX: 700, clientY: 20 }));
    bar.dispatchEvent(pointerEvent(doc, "pointerup", { pointerId: 31 }));
    const draggedRight = Number.parseFloat(pane.style.left) + Number.parseFloat(pane.style.width);
    assert.ok(
      draggedRight <= 100 + 600,
      `a drag (right edge ${draggedRight}) still stays left of the Architect`,
    );
    assert.equal(pane.style.left, "110px", "the drag is clamped to the roadmap half");

    // Narrow viewport: the body stacks, so the window docks in normal flow.
    setViewport(view, 800, 900);
    fireWindow(view, "resize");
    assert.ok(pane.classList.contains("lp-inspector-docked"), "a narrow hub docks the window");
    assert.equal(pane.style.left, "", "docked geometry comes from the stylesheet, not inline pixels");
    assert.equal(pane.style.top, "");
    assert.equal(pane.style.width, "");

    // Back to wide: the floating geometry returns, still clear of the Architect.
    setViewport(view, 1400, 900);
    fireWindow(view, "resize");
    assert.ok(!pane.classList.contains("lp-inspector-docked"));
    assert.ok(
      Number.parseFloat(pane.style.left) + Number.parseFloat(pane.style.width) <= 700,
      "the floating window comes back on the roadmap side",
    );
  } finally {
    fixture.restore();
  }
});

test("a short viewport clamps the window inside the screen and expanded fills the hub", async () => {
  const path = makePath();
  const fixture = createViewFixture({ paths: [path] });
  try {
    const doc = fixture.root.ownerDocument;
    const view = doc.defaultView as Window;
    setViewport(view, 1400, 300);

    await mounted(fixture);
    const hub = fixture.root.querySelector<HTMLElement>(".lp-hub")!;
    hub.getBoundingClientRect = () => rect(120, 80, 1100, 500);
    fireWindow(view, "resize");
    const pane = fixture.root.querySelector<HTMLElement>(".lp-inspector-pane")!;
    assert.equal(pane.style.top, "12px", "the pin is the margin when it already fits");
    assert.equal(
      pane.style.getPropertyValue("--lp-inspector-available-height"),
      "276px",
      "the CSS height cap is fed the space left below the pin (300 - 12 - 12)",
    );

    // Drag far down: the offset is clamped so a usable body stays on screen.
    const bar = pane.querySelector<HTMLElement>(".lp-inspector-bar")!;
    bar.dispatchEvent(pointerEvent(doc, "pointerdown", { pointerId: 21, clientX: 300, clientY: 20, button: 0 }));
    bar.dispatchEvent(pointerEvent(doc, "pointermove", { pointerId: 21, clientX: 300, clientY: 900 }));
    bar.dispatchEvent(pointerEvent(doc, "pointerup", { pointerId: 21 }));
    assert.equal(pane.style.top, "128px", "at most 160px of window stays on screen (300 - 12 - 160)");

    // A shorter viewport re-clamps the remembered offset on resize.
    setViewport(view, 1400, 200);
    fireWindow(view, "resize");
    assert.equal(pane.style.top, "28px", "the sticky offset shrinks with the viewport (200 - 12 - 160)");
    assert.equal(pane.style.getPropertyValue("--lp-inspector-available-height"), "160px");

    // Expanded keeps the clamped pin and fills the hub's own box, not the viewport.
    const expand = liveButtons(fixture).find((button) => button.props.label === "Expand")!;
    await expand.props.onClick();
    assert.equal(pane.style.top, "12px", "expanded starts at the same pin");
    assert.equal(pane.style.left, "120px", "expanded aligns with the hub's left edge");
    assert.equal(pane.style.width, "1100px", "expanded spans the hub, not the viewport");
    assert.equal(pane.style.getPropertyValue("--lp-inspector-available-height"), "");
  } finally {
    fixture.restore();
  }
});

test("a container ResizeObserver re-pins the window and is disconnected on unmount", async () => {
  const path = makePath();
  const fixture = createViewFixture({ paths: [path] });
  const observed: Element[] = [];
  let callback: (() => void) | undefined;
  let disconnected = 0;
  class FakeResizeObserver {
    constructor(observeCallback: () => void) {
      callback = observeCallback;
    }
    observe(target: Element): void {
      observed.push(target);
    }
    unobserve(): void {}
    disconnect(): void {
      disconnected += 1;
    }
  }
  const view = fixture.root.ownerDocument.defaultView as unknown as { ResizeObserver?: unknown };
  view.ResizeObserver = FakeResizeObserver;
  let restored = false;
  try {
    const doc = fixture.root.ownerDocument;
    setViewport(doc.defaultView as Window, 1400, 900);

    await mounted(fixture);
    const hub = fixture.root.querySelector<HTMLElement>(".lp-hub")!;
    assert.ok(observed.includes(hub), "the hub container is observed");
    const pane = fixture.root.querySelector<HTMLElement>(".lp-inspector-pane")!;
    assert.ok(!pane.classList.contains("lp-inspector-docked"));

    // A host resize that narrows the container docks the window.
    setViewport(doc.defaultView as Window, 800, 900);
    assert.ok(callback, "the observer callback is wired");
    callback();
    assert.ok(pane.classList.contains("lp-inspector-docked"), "a container resize re-runs the geometry");

    fixture.restore();
    restored = true;
    assert.equal(disconnected, 1, "the observer is released with the view");
  } finally {
    view.ResizeObserver = undefined;
    if (!restored) fixture.restore();
  }
});

test("an empty hub offers New path and does not invent a roadmap or inspector node", async () => {
  const fixture = createViewFixture();
  try {
    await mounted(fixture);
    assert.equal(fixture.root.querySelector<HTMLElement>(".lp-architect-pane")!.hidden, false);
    assert.match(fixture.root.textContent ?? "", /No learning paths yet/);
    assert.match(fixture.root.querySelector<HTMLElement>(".lp-inspector")!.textContent ?? "", /Select a node/);
    assert.equal(
      fixture.root.querySelectorAll(".lp-roadmap-card").length,
      0,
      "no empty roadmap is drawn without a path",
    );
    const create = liveButtons(fixture).find((button) => button.props.label === "New path")!;
    await create.props.onClick();
    await fixture.flush();
    assert.equal(fixture.conversations.size, 0, "opening a draft does not lock in the model yet");
    assert.equal(fixture.paths.size, 0, "the Architect creates paths through save_learning_path, not the header");
    assert.ok(fixture.all("mountMarkdown").length === 0);
  } finally {
    fixture.restore();
  }
});

test("Path Hub exports the selected path as JSON and Markdown from its menu", async () => {
  const path = makePath();
  const fixture = createViewFixture({ paths: [path] });
  try {
    const exported: { format: string; filename: string; content: string }[] = [];
    mountPathHub(fixture.context, fixture.root, fixture.context.signal, {
      onExport(item) {
        exported.push(item);
      },
    });
    await fixture.flush();

    const exportButton = () =>
      fixture.findLast("mountButton", (record) => record.props.label === "Export Path");
    assert.equal(exportButton().props.disabled, false);
    await exportButton().props.onClick();
    const jsonMenu = fixture.findLast("openMenu");
    assert.equal(jsonMenu.props.label, "Export learning path");
    assert.equal(jsonMenu.props.preferredSide, "down");
    assert.deepEqual(
      jsonMenu.props.items.map((item: { key: string }) => item.key),
      ["export-json", "export-markdown"],
    );
    await jsonMenu.props.items.find((item: { key: string }) => item.key === "export-json").onSelect();
    await fixture.flush();

    assert.deepEqual(fixture.calls.filter((call) => call.name === "paths.export").at(-1)?.input, {
      pathId: path.id,
      format: "json",
    });
    assert.equal(exported.length, 1);
    assert.equal(exported[0]!.format, "json");
    assert.equal(exported[0]!.filename, "linear-algebra-from-canon.json");
    assert.equal(JSON.parse(exported[0]!.content).id, path.id);

    await exportButton().props.onClick();
    const markdownMenu = fixture.findLast("openMenu");
    await markdownMenu.props.items
      .find((item: { key: string }) => item.key === "export-markdown")
      .onSelect();
    await fixture.flush();

    assert.deepEqual(fixture.calls.filter((call) => call.name === "paths.export").at(-1)?.input, {
      pathId: path.id,
      format: "markdown",
    });
    assert.equal(exported.length, 2);
    assert.equal(exported[1]!.format, "markdown");
    assert.equal(exported[1]!.filename, "linear-algebra-from-canon.md");
    assert.match(exported[1]!.content, /^# Linear algebra from canon/);
  } finally {
    fixture.restore();
  }
});

test("Path Hub disables Export Path when there is no selected path", async () => {
  const fixture = createViewFixture();
  try {
    mountPathHub(fixture.context, fixture.root, fixture.context.signal);
    await fixture.flush();
    const exportButton = fixture.find("mountButton", (record) => record.props.label === "Export Path");
    assert.equal(exportButton.props.disabled, true);
    await exportButton.props.onClick();
    assert.equal(fixture.all("openMenu").length, 0);
  } finally {
    fixture.restore();
  }
});

test("File in Workspace… converts the document and files it linked grounds to the node in view", async () => {
  const path = makePath();
  const fixture = createViewFixture({ paths: [path] });
  try {
    await mounted(fixture);
    const { workspaceLabel, workspaceInput } = uploadControls(fixture.root);
    assert.equal(workspaceLabel.textContent, "File in Workspace…",
      "the Architect surface carries the workspace upload affordance");
    assert.ok(/workspace/.test(workspaceLabel.title),
      "the filing affordance keeps its explanation");

    fixture.toMarkdown = async () => ({
      name: "paper.md",
      markdown: "# Paper\n\nConverted text.",
      notices: ["One image-only page was skipped."],
    });
    pickFile(workspaceInput, new File(["# Paper"], "paper.md", { type: "text/markdown" }));
    await fixture.flush();
    await fixture.flush();

    const dialog = fixture.all("openDialog").at(-1)!;
    assert.match(String(dialog.props.title), /paper\.md/, "the filing dialog names the document");
    assert.match(
      fixture.root.textContent ?? "",
      /One image-only page was skipped/,
      "conversion notices surface in the dialog, as the sources flow surfaces them",
    );
    const save = liveButtons(fixture).find((record) => record.props.label === "Save to Workspace");
    assert.ok(save);
    assert.equal(save!.props.disabled, undefined, "conversion enables the save");
    assert.equal(fixture.uploaded.length, 0, "no library write before the learner confirms");

    await save!.props.onClick();
    await fixture.flush();
    await fixture.flush();

    const call = fixture.calls.filter((entry) => entry.name === "workspace.saveSource").at(-1);
    assert.deepEqual(call?.input, {
      pathId: "path-linear-algebra",
      name: "paper.md",
      markdown: "# Paper\n\nConverted text.",
      links: [{ to: "n-holistic", rel: "grounds" }],
    }, "the node in view is the default grounds link; one learner write files everything");
    assert.equal(fixture.uploaded.length, 1, "the document lives once, in the global library");

    const status = () => fixture.root.querySelector<HTMLElement>(".lp-upload-status")!;
    assert.match(status().textContent ?? "", /Filed paper\.md in the workspace/);
    assert.match(status().textContent ?? "", /One image-only page was skipped/);
    assert.equal(status().dataset.state, "success");
  } finally {
    fixture.restore();
  }
});

test("File in Workspace… without a selected path declines in the status line", async () => {
  const fixture = createViewFixture({});
  try {
    await mounted(fixture);
    const { workspaceInput } = uploadControls(fixture.root);
    pickFile(workspaceInput, new File(["# Paper"], "paper.md", { type: "text/markdown" }));
    await fixture.flush();

    const status = () => fixture.root.querySelector<HTMLElement>(".lp-upload-status")!;
    assert.match(status().textContent ?? "", /Select a path first/);
    assert.equal(status().dataset.state, "error");
    assert.equal(fixture.calls.filter((entry) => entry.name === "workspace.saveSource").length, 0);
    assert.equal(fixture.uploaded.length, 0, "declining writes nothing");
  } finally {
    fixture.restore();
  }
});
