/** Shared store document formats: envelope decoding and golden v1 fixtures. */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  LEARNING_PATHS_BACKUP_FILE,
  LEARNING_PATHS_FILE,
  PATHS_DIRECTORY,
  SETTINGS_FILE,
  SOURCES_DIRECTORY,
  SOURCE_INDEX_FILE,
  STORE_SCHEMA_VERSION,
  WORKSPACES_DIRECTORY,
  WORKSPACE_MANIFEST_FILE,
  openLearningPathStore,
} from "../src/store.ts";
import {
  decodeEnvelope,
  decodePathRecord,
  decodePathsAggregate,
  decodeWorkspaceManifest,
  isRecord,
  pathRecordFilenameIssue,
} from "../src/store-format.ts";
import { makePath } from "./fixtures.ts";

const FIXTURES = path.join(import.meta.dirname, "fixtures");
const PATH_ID = makePath().id;

function fixture(name: string): unknown {
  return JSON.parse(fs.readFileSync(path.join(FIXTURES, name), "utf8"));
}

function directory(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "learning-path-store-format-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(dir: string, name: string, value: unknown): void {
  const filename = path.join(dir, name);
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(filename, typeof value === "string" ? value : JSON.stringify(value));
}

const issueCodes = (result: { ok: boolean; issues?: readonly { code: string }[] }): string[] =>
  result.ok ? [] : (result.issues ?? []).map((issue) => issue.code);

test("isRecord accepts plain JSON objects only", () => {
  assert.equal(isRecord({}), true);
  assert.equal(isRecord({ a: 1 }), true);
  for (const value of [null, undefined, [], "text", 3, true]) {
    assert.equal(isRecord(value), false, `accepted ${JSON.stringify(value)}`);
  }
});

test("decodes the golden v1 paths aggregate", () => {
  const decoded = decodePathsAggregate(fixture("paths-aggregate-v1.json"), STORE_SCHEMA_VERSION);
  assert.ok(decoded.ok);
  assert.equal(decoded.value.revision, 4);
  assert.deepEqual(decoded.value.paths, [makePath()]);
});

test("decodes the golden v1 path record", () => {
  const decoded = decodePathRecord(fixture("path-record-v1-unknown-fields.json"), STORE_SCHEMA_VERSION);
  assert.ok(decoded.ok);
  assert.equal(decoded.value.revision, 3);
  assert.deepEqual(decoded.value.path, makePath(), "unknown fields are ignored and rebuilt away");
});

test("decodes the golden v1 workspace manifest and checks its path identity", () => {
  const decoded = decodeWorkspaceManifest(fixture("workspace-manifest-v1.json"), STORE_SCHEMA_VERSION, PATH_ID);
  assert.ok(decoded.ok);
  assert.equal(decoded.value.manifest.pathId, PATH_ID);
  assert.equal(decoded.value.manifest.items.length, 1);

  const mismatched = decodeWorkspaceManifest(fixture("workspace-manifest-v1.json"), STORE_SCHEMA_VERSION, "path-other");
  assert.deepEqual(issueCodes(mismatched), ["path-id-mismatch"]);
});

test("envelope issues are structured results, never thrown errors", () => {
  const cases: { name: string; value: unknown; codes: string[]; supported?: number }[] = [
    { name: "not an object", value: [], codes: ["not-object"] },
    { name: "missing version", value: { revision: 0 }, codes: ["missing-version"] },
    { name: "newer version", value: { schemaVersion: 2, revision: 0 }, codes: ["newer-version"] },
    { name: "zero version", value: { schemaVersion: 0, revision: 0 }, codes: ["missing-version"] },
    { name: "older version", value: { schemaVersion: 1, revision: 0 }, codes: ["unsupported-version"], supported: 2 },
    { name: "bad revision", value: { schemaVersion: 1, revision: -1 }, codes: ["invalid-revision"] },
  ];
  for (const { name, value, codes, supported } of cases) {
    assert.deepEqual(issueCodes(decodeEnvelope(value, supported ?? STORE_SCHEMA_VERSION)), codes, name);
  }
  const newer = decodeEnvelope({ schemaVersion: 9, revision: 0 }, STORE_SCHEMA_VERSION);
  assert.equal(newer.ok ? undefined : newer.issues[0]?.message, "schema version 9");
});

test("aggregate decoding reports the first invalid path and duplicate ids", () => {
  const invalid = decodePathsAggregate(
    { schemaVersion: 1, revision: 0, paths: [{ ...makePath(), modules: "nope" }] },
    STORE_SCHEMA_VERSION,
  );
  assert.equal(invalid.ok ? undefined : invalid.issues[0]?.message, "paths[0] path.modules must be an array");

  const duplicate = decodePathsAggregate(
    { schemaVersion: 1, revision: 0, paths: [makePath(), makePath()] },
    STORE_SCHEMA_VERSION,
  );
  assert.deepEqual(issueCodes(duplicate), ["duplicate-id"]);
});

test("the per-path filename must match the payload id", () => {
  assert.equal(pathRecordFilenameIssue(PATH_ID, `${PATH_ID}.json`), null);
  assert.equal(pathRecordFilenameIssue(PATH_ID, "wrong-filename.json")?.code, "path-id-mismatch");
});

test("migrates the golden legacy aggregate into per-path files", (t) => {
  const dir = directory(t);
  const aggregate = fixture("paths-aggregate-v1.json");
  write(dir, LEARNING_PATHS_FILE, aggregate);

  const store = openLearningPathStore(dir);
  assert.deepEqual(store.paths(), [makePath()]);
  assert.equal(fs.existsSync(path.join(dir, LEARNING_PATHS_FILE)), false);
  assert.equal(
    fs.readFileSync(path.join(dir, LEARNING_PATHS_BACKUP_FILE), "utf8"),
    JSON.stringify(aggregate),
  );
  const perPath = JSON.parse(fs.readFileSync(path.join(dir, PATHS_DIRECTORY, `${PATH_ID}.json`), "utf8"));
  assert.equal(perPath.revision, 4);
  assert.deepEqual(perPath.path, makePath());
});

test("reads the golden settings document without optional fields", (t) => {
  const dir = directory(t);
  write(dir, SETTINGS_FILE, fixture("settings-v1-minimal.json"));
  const store = openLearningPathStore(dir);
  assert.deepEqual(store.settings(), { artifactDefaults: {} });
});

test("reads the golden source index without conversationSources", (t) => {
  const dir = directory(t);
  write(dir, path.join(SOURCES_DIRECTORY, SOURCE_INDEX_FILE), fixture("source-index-v1-minimal.json"));
  const store = openLearningPathStore(dir);
  assert.deepEqual(store.sources(), []);
  assert.deepEqual(store.conversationSourceIds("chat-a"), []);
});

test("reads the golden workspace manifest", (t) => {
  const dir = directory(t);
  write(dir, path.join(WORKSPACES_DIRECTORY, PATH_ID, WORKSPACE_MANIFEST_FILE), fixture("workspace-manifest-v1.json"));
  const manifest = openLearningPathStore(dir).workspace(PATH_ID);
  assert.equal(manifest?.pathId, PATH_ID);
  assert.equal(manifest?.items[0]?.title, "Feynman notes on vector spaces");
});

test("a store rewrite drops unknown fields the domain does not know", (t) => {
  const dir = directory(t);
  write(dir, path.join(PATHS_DIRECTORY, `${PATH_ID}.json`), fixture("path-record-v1-unknown-fields.json"));

  const store = openLearningPathStore(dir);
  const loaded = store.path(PATH_ID);
  assert.ok(loaded);
  store.savePath(loaded);

  const rewritten = JSON.parse(fs.readFileSync(path.join(dir, PATHS_DIRECTORY, `${PATH_ID}.json`), "utf8"));
  assert.equal(rewritten.futureEnvelopeField, undefined);
  assert.equal(rewritten.path.futurePathField, undefined);
  assert.equal(rewritten.path.modules[0].futureModuleField, undefined);
  assert.equal(rewritten.path.modules[0].nodes[0].futureNodeField, undefined);
  assert.equal(rewritten.revision, 4, "a save increments the loaded revision");
});
