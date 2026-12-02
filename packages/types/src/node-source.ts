/**
 * Where a note's facts come from, and the note's review state.
 *
 * A source lives in node metadata (`metadata.brain.source`), so versions,
 * restore and revert carry it like any other authored field. Review state lives
 * in its own table, because confirming a note must not count as editing it
 * (packages/api/src/node-review.ts).
 */

import { safeHttpUrl } from './url-safety';

export interface NodeSource {
  /** An absolute http(s) URL. */
  url?: string;
  /** A repository file, relative to the repository root, with forward slashes. */
  path?: string;
  /** The commit the note was last checked against. */
  commit?: string;
}

/** The note's review state. A read carries it only when it has something to say. */
export interface NodeReview {
  /** The note's own review interval in days; `NODE_REVIEW_INTERVAL_NEVER` means it never goes stale by age. Absent: the workspace threshold. */
  intervalDays?: number;
  lastConfirmedAt?: string;
  /** The person who confirmed it. Dashboard reads only: agents get the time, not the identity. */
  lastConfirmedBy?: string;
  /** The linked file changed after the note was last edited or confirmed. */
  sourceChange?: NodeSourceChange;
  stale: boolean;
}

export interface NodeSourceChange {
  at: string;
  commit?: string;
  path?: string;
}

/** What a refused source should have been; the proposal normalizer and the write routes quote it. */
export const NODE_SOURCE_FORMAT_HINT =
  'url is an absolute http(s) URL without credentials, path is a repository file relative to the repository root, commit is a hexadecimal commit id.';
export const NODE_SOURCE_URL_MAX_CHARS = 2000;
export const NODE_SOURCE_PATH_MAX_CHARS = 512;
export const NODE_REVIEW_INTERVAL_NEVER = 0;
export const NODE_REVIEW_INTERVAL_MAX_DAYS = 3650;
/** `agent_history.target_type` of a confirmation, an interval change or a flagged source. */
export const NODE_REVIEW_HISTORY_TARGET_TYPE = 'node_review';
/** Changed paths in one flag request. */
export const SOURCE_CHANGE_MAX_PATHS = 500;

const COMMIT = /^[0-9a-f]{7,64}$/i;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;
const SOURCE_KEY = 'source';
const METADATA_NAMESPACE = 'brain';

/**
 * A changed-file path and a stored source path match only in this form. Null
 * for anything that cannot name a file inside a repository: an absolute path, a
 * `..` segment, a directory (a trailing slash), a URL.
 */
export function normalizeNodeSourcePath(value: string): string | null {
  const path = value.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
  if (!path || path.length > NODE_SOURCE_PATH_MAX_CHARS || CONTROL_CHARACTER.test(path)) return null;
  if (/^[A-Za-z]:\//.test(path)) return null;
  const segments = path.split('/');
  return segments.some((segment) => segment === '' || segment === '.' || segment === '..') ? null : path;
}

/** Null unless http(s), without credentials: a source is shown to every reader and agent. */
export function normalizeNodeSourceUrl(value: string): string | null {
  const url = value.trim();
  if (!url || url.length > NODE_SOURCE_URL_MAX_CHARS) return null;
  const safe = safeHttpUrl(url);
  if (!safe) return null;
  const parsed = new URL(safe);
  return parsed.username || parsed.password ? null : safe;
}

export function normalizeNodeSourceCommit(value: string): string | null {
  const commit = value.trim();
  return COMMIT.test(commit) ? commit.toLowerCase() : null;
}

/**
 * A source with its valid fields in their stored form, and the names of the
 * fields that were not valid. Other keys are dropped.
 */
export function parseNodeSource(input: unknown): { invalid: string[]; source: NodeSource | null } {
  if (input === null || input === undefined) return { invalid: [], source: null };
  if (typeof input !== 'object' || Array.isArray(input)) return { invalid: [SOURCE_KEY], source: null };
  const fields = input as Record<string, unknown>;
  const invalid: string[] = [];
  const source: NodeSource = {};
  const read = (key: keyof NodeSource, normalize: (value: string) => string | null) => {
    const value = fields[key];
    if (value === undefined || value === null || value === '') return;
    const normalized = typeof value === 'string' ? normalize(value) : null;
    if (normalized) source[key] = normalized;
    else invalid.push(key);
  };
  read('url', normalizeNodeSourceUrl);
  read('path', normalizeNodeSourcePath);
  read('commit', normalizeNodeSourceCommit);
  return { invalid, source: Object.keys(source).length ? source : null };
}

function brainMetadata(metadata: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  const value = metadata?.[METADATA_NAMESPACE];
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** The note's source as readers get it: only fields that pass validation, or undefined. */
export function readNodeSource(metadata: Record<string, unknown> | undefined): NodeSource | undefined {
  return parseNodeSource(brainMetadata(metadata)?.[SOURCE_KEY]).source ?? undefined;
}

/** `metadata` with `source` under the canonical namespace, or without one for null. Other keys stay. */
export function writeNodeSource(
  metadata: Record<string, unknown> | undefined,
  source: NodeSource | null,
): Record<string, unknown> {
  const { [METADATA_NAMESPACE]: _brain, ...rest } = metadata ?? {};
  const { [SOURCE_KEY]: _source, ...brain } = brainMetadata(metadata) ?? {};
  const nextBrain = source ? { ...brain, [SOURCE_KEY]: source } : brain;
  return Object.keys(nextBrain).length ? { ...rest, [METADATA_NAMESPACE]: nextBrain } : rest;
}

/**
 * Whole-metadata writes (a proposal, a direct node write) may carry a source:
 * store it in its normal form, so a changed-file lookup finds it, and refuse a
 * field that is not valid instead of keeping it and never matching. Metadata
 * without a source comes back as it was.
 */
export function normalizeNodeSourceMetadata(
  metadata: Record<string, unknown>,
): { invalid: string[]; metadata: Record<string, unknown> } {
  const brain = brainMetadata(metadata);
  if (!brain || !Object.prototype.hasOwnProperty.call(brain, SOURCE_KEY)) return { invalid: [], metadata };
  const { invalid, source } = parseNodeSource(brain[SOURCE_KEY]);
  return { invalid, metadata: writeNodeSource(metadata, source) };
}
