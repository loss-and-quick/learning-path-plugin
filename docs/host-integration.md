# Host integration assumptions

This plugin is a LearnHarness community plugin built against the host's plugin
API (`apiVersion: 1`). A few host surfaces are narrower than the UI needs, so
the plugin works around them locally. Each workaround below names the host
capability that should replace it. The gaps are filed in
[amosblomqvist/learnharness](https://github.com/amosblomqvist/learnharness);
the numbers are those filings.

## File picking

**Assumption.** There is no plugin file-picker API, and the host button bridge
does not preserve the transient user activation a native file picker needs.

**Workaround.** The plugin uses native file inputs. In
`src/view/architect-pane.ts` each upload trigger is a `<label>` wrapping a file
input, so the learner's real click reaches the input instead of a scripted
`.click()` that the Electron host ignores. In `src/view/workspace-pane.ts` a
hidden `<input type="file">` is opened from a host button for workspace filing
and companion-package import.

**Replacement.** A host `pickFile` API (#1620). Both panes then drop their
inputs, labels and hidden elements and call it with the accepted types and the
flow that asked.

## Button visibility

**Assumption.** `ctx.ui.mountButton` mounts a button into a host element, but
the handle has no visibility or `hidden` property.

**Workaround.** `src/view/path-hub.ts` keeps the host `<span>` for the "Manage
path" button and toggles `managePathHost.style.display` directly: none until the
hub shows exactly one path, empty afterwards.

**Replacement.** A `hidden` prop on the mounted button (or its handle) (#1621).
The span styling then goes away and visibility is expressed once, declaratively.

## SDK types

**Assumption.** The plugin API types are not published as a package; they ship
inside a LearnHarness installation.

**Workaround.** `npm run typecheck` copies the installation's `types/` folder
into the gitignored `.sdk/` directory and `tsconfig.json` maps
`learnharness-plugin-api` there. `scripts/check-sdk.mjs` stops with instructions
when the copy is missing. `npm run build` and `npm test` do not need the types.

**Replacement.** Published SDK types (#1622): a normal devDependency, no
`.sdk/` copy and no path mapping.

## Session attachments

**Assumption.** The host exposes no bridge for attaching files or sources to a
managed agent conversation, so the plugin stores and serves uploads itself.

**Workaround.** Uploaded sources live in the plugin store (`sources/`) with
metadata in `sources/index.json`. An Architect conversation's attached source
ids are persisted under `conversationSources`, listed in the agent brief, and
read by the agent through the bounded `read_uploaded_source_chunk` tool. The
source-access policy checks a conversation's attached ids before any content is
served.

**Replacement.** A session attachment bridge (#1623): the host would attach the
source to the conversation and deliver it to the model directly, leaving the
plugin only its own workspace filing.

## Run identity

**Assumption.** A managed-agent tool call carries no conversation identity, so
a tool cannot tell which Architect conversation invoked it.

**Workaround.** `ArchitectRunGate` in `src/backend.ts` leases the single live
Architect run; the lease is the only source of tool conversation identity, and
sends are single-flight per plugin instance because of it.

**Replacement.** Host-bound run identity (#1634) on the tool context. The gate
can then shrink to a per-conversation busy check, and sends to different
conversations can run concurrently.
