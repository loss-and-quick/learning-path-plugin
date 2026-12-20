/** Learning Path store document formats, decoded without touching the filesystem.
 *
 * The store and the read-only companion integration read the same bytes, so the
 * envelope (schemaVersion/revision) and payload identity rules live here once.
 * Callers own file IO, error types and messages: an issue is a machine-readable
 * code plus a detail sentence, never a thrown error.
 *
 * Downgrade limitation: records are rebuilt from the domain validators, so a
 * writer that does not know a newer optional field drops it on rewrite. That is
 * intentional (the alternative is persisting arbitrary JSON), not a bug to fix
 * by keeping unknown keys.
 */
import type { JsonRecord } from "./domain.ts";
import {
  DomainValidationError,
  parseWorkspaceManifest,
  validateLearningPath,
} from "./domain.ts";
import type { LearningPath, WorkspaceManifest } from "./domain.ts";

/** Why a document was refused; callers map this onto their own error type. */
export type FormatIssueCode =
  | "not-object"
  | "missing-version"
  | "newer-version"
  | "unsupported-version"
  | "invalid-revision"
  | "invalid-payload"
  | "duplicate-id"
  | "path-id-mismatch";

/** One refusal, with the detail sentence the caller embeds in its own message. */
export interface FormatIssue {
  readonly code: FormatIssueCode;
  /** Detail without filename, caller prefix or trailing period. */
  readonly message: string;
  /** The offending schema version, for version issues. */
  readonly version?: unknown;
}

export type FormatResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly issues: readonly FormatIssue[] };

/** The JSON record shape every store document and RPC argument must have. */
export function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function refuse<T>(code: FormatIssueCode, message: string, version?: unknown): FormatResult<T> {
  return {
    ok: false,
    issues: [version === undefined ? { code, message } : { code, message, version }],
  };
}

/** A record carrying the store's schema version. Workspace manifests have no
 * revision, so they use this rather than `decodeEnvelope`. */
export function decodeVersionedRecord(
  value: unknown,
  supportedVersion: number,
): FormatResult<JsonRecord> {
  if (!isRecord(value)) return refuse("not-object", "expected a JSON object");
  const version = value.schemaVersion;
  if (!Number.isSafeInteger(version) || (version as number) < 1) {
    return refuse("missing-version", `schema version ${String(version)}`, version);
  }
  if ((version as number) > supportedVersion) {
    return refuse("newer-version", `schema version ${String(version)}`, version);
  }
  if (version !== supportedVersion) {
    return refuse("unsupported-version", `schema version ${String(version)}`, version);
  }
  return { ok: true, value };
}

/** A versioned record plus its non-negative integer revision. */
export function decodeEnvelope(
  value: unknown,
  supportedVersion: number,
): FormatResult<{ readonly record: JsonRecord; readonly revision: number }> {
  const versioned = decodeVersionedRecord(value, supportedVersion);
  if (!versioned.ok) return versioned;
  const revision = versioned.value.revision;
  if (!Number.isSafeInteger(revision) || (revision as number) < 0) {
    return refuse("invalid-revision", "invalid revision");
  }
  return { ok: true, value: { record: versioned.value, revision: revision as number } };
}

export interface DecodedPathRecord {
  readonly path: LearningPath;
  readonly revision: number;
}

/** One `paths/<id>.json` record. */
export function decodePathRecord(
  value: unknown,
  supportedVersion: number,
): FormatResult<DecodedPathRecord> {
  const envelope = decodeEnvelope(value, supportedVersion);
  if (!envelope.ok) return envelope;
  const result = validateLearningPath(envelope.value.record.path);
  if (!result.ok) {
    const issue = result.issues[0];
    return refuse("invalid-payload", issue ? `${issue.path} ${issue.message}` : "path is invalid");
  }
  return { ok: true, value: { path: result.value, revision: envelope.value.revision } };
}

/** The per-path file is named exactly `<id>.json`: the payload id is the identity. */
export function pathRecordFilenameIssue(pathId: string, filename: string): FormatIssue | null {
  if (filename === `${pathId}.json`) return null;
  return { code: "path-id-mismatch", message: `id "${pathId}" does not match filename` };
}

export interface DecodedPathsAggregate {
  readonly paths: readonly LearningPath[];
  readonly revision: number;
}

/** The legacy `learning-paths.json` aggregate: every path validated, ids unique. */
export function decodePathsAggregate(
  value: unknown,
  supportedVersion: number,
): FormatResult<DecodedPathsAggregate> {
  const envelope = decodeEnvelope(value, supportedVersion);
  if (!envelope.ok) return envelope;
  const entries = envelope.value.record.paths;
  if (!Array.isArray(entries)) return refuse("invalid-payload", "paths must be an array");
  const seen = new Set<string>();
  const paths: LearningPath[] = [];
  for (const [index, entry] of entries.entries()) {
    const result = validateLearningPath(entry);
    if (!result.ok) {
      const issue = result.issues[0];
      return refuse(
        "invalid-payload",
        `paths[${index}] ${issue?.path ?? ""} ${issue?.message ?? "is invalid"}`,
      );
    }
    if (seen.has(result.value.id)) {
      return refuse("duplicate-id", `duplicate path id "${result.value.id}"`);
    }
    seen.add(result.value.id);
    paths.push(result.value);
  }
  return { ok: true, value: { paths, revision: envelope.value.revision } };
}

export interface DecodedWorkspaceManifest {
  readonly manifest: WorkspaceManifest;
}

/** One workspace `manifest.json`; `expectedPathId` is the path directory it
 * lives under. There is no revision field in this format. */
export function decodeWorkspaceManifest(
  value: unknown,
  supportedVersion: number,
  expectedPathId?: string,
): FormatResult<DecodedWorkspaceManifest> {
  const versioned = decodeVersionedRecord(value, supportedVersion);
  if (!versioned.ok) return versioned;
  let manifest: WorkspaceManifest;
  try {
    manifest = parseWorkspaceManifest(versioned.value);
  } catch (error) {
    if (!(error instanceof DomainValidationError)) throw error;
    const issue = error.issues[0];
    return refuse(
      "invalid-payload",
      issue ? `${issue.path} ${issue.message}` : "manifest is invalid",
    );
  }
  if (expectedPathId !== undefined && manifest.pathId !== expectedPathId) {
    return refuse(
      "path-id-mismatch",
      `pathId "${manifest.pathId}" does not match "${expectedPathId}"`,
    );
  }
  return { ok: true, value: { manifest } };
}
