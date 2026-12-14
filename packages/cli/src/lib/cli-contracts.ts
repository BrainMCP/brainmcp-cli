/**
 * Frozen CLI contracts: command grammar, exit codes, versioned local schemas,
 * normalized hook events, and privacy invariants (AHI-012, AHI-013, AHI-014, AHI-018)
 */

import path from 'node:path';
import {
  CAPTURE_POLICY_VERSION,
  scrubDigestSecrets,
  type CaptureFieldPolicy,
  type CaptureQueueStatus,
  type CaptureRetryClass,
  type CaptureTrigger,
  type ConsentMode,
  type ConsentProvenance,
  type WorkspaceSelection,
} from '@brainmcp/agent-config';

export type { CaptureFieldPolicy, CaptureQueueStatus, CaptureTrigger };

/** Code points of assistant summary a ledger keeps and a capture sends ("at most 4,000 characters"). */
export const MAX_ASSISTANT_SUMMARY_CHARS = 4_000;

/** The first `maxCodePoints` code points: never splits a surrogate pair, as a UTF-16 `slice` can. */
export function truncateCodePoints(value: string, maxCodePoints: number): string {
  const points = Array.from(value);
  return points.length <= maxCodePoints ? value : points.slice(0, maxCodePoints).join('');
}

// =====================================================================
// CLI Exit Codes (AHI-012)
// =====================================================================

export const CLI_EXIT_CODES = {
  SUCCESS: 0,
  GENERAL_ERROR: 1,
  USAGE_ERROR: 2,
  AUTH_REQUIRED: 3,
  PERMISSION_DENIED: 4,
  CONFIGURATION_ERROR: 5,
  NETWORK_ERROR: 6,
} as const;

export type CliExitCode = (typeof CLI_EXIT_CODES)[keyof typeof CLI_EXIT_CODES];

/**
 * Set on an agent `brainmcp run-due` launches. Hooks in that session never
 * capture it: digests from processing digests would refill the queue that run
 * is emptying, and each one costs a unit.
 */
export const UNATTENDED_RUN_ENV = 'BRAINMCP_UNATTENDED_RUN';

/** A local configuration problem the user must repair; commands exit with CONFIGURATION_ERROR. */
export class CliConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliConfigurationError';
  }
}

// =====================================================================
// Versioned Schema Versions (AHI-013)
// =====================================================================

export const PREFERENCES_SCHEMA_VERSION = 1;
export const CREDENTIALS_SCHEMA_VERSION = 1;
export const STATE_SCHEMA_VERSION = 1;
export const CACHE_SCHEMA_VERSION = 1;
export const SESSION_LEDGER_SCHEMA_VERSION = 1;
export const QUEUE_SCHEMA_VERSION = 1;
export const LOGS_SCHEMA_VERSION = 1;

// =====================================================================
// Preferences Record (AHI-013, AHI-D01, AHI-D02)
// =====================================================================

export interface PreferencesRecord {
  version: typeof PREFERENCES_SCHEMA_VERSION;
  consent: {
    captureEnabled: boolean;
    includePrompts: boolean;
    policyVersion: string;
    consentedAt?: string;
    revision?: number;
    /**
     * The consent revision a `capture disable` wrote (0.1.40+; inferred at the
     * next enable when an older CLI disabled). `capture now` never requeues an
     * item queued at or before it: the disable withdrew it.
     */
    lastDisabledRevision?: number;
  };
  enabledWorkspaceId?: string;
  nudgeEnabled?: boolean;
  ruleMatchingEnabled?: boolean;
}

export function validatePreferencesRecord(data: unknown): PreferencesRecord {
  if (!data || typeof data !== 'object') {
    throw new Error('Preferences must be an object');
  }
  const obj = data as Record<string, unknown>;
  if (obj.version !== PREFERENCES_SCHEMA_VERSION) {
    throw new Error(`Unsupported preferences schema version: ${String(obj.version)}`);
  }
  if (!obj.consent || typeof obj.consent !== 'object') {
    throw new Error('Preferences must include a consent object');
  }
  const consent = obj.consent as Record<string, unknown>;
  if (typeof consent.captureEnabled !== 'boolean') {
    throw new Error('consent.captureEnabled must be a boolean');
  }
  if (typeof consent.includePrompts !== 'boolean') {
    throw new Error('consent.includePrompts must be a boolean');
  }
  if (typeof consent.policyVersion !== 'string' || !consent.policyVersion) {
    throw new Error('consent.policyVersion must be a non-empty string');
  }
  return {
    version: PREFERENCES_SCHEMA_VERSION,
    consent: {
      captureEnabled: consent.captureEnabled,
      includePrompts: consent.includePrompts,
      policyVersion: consent.policyVersion,
      consentedAt: typeof consent.consentedAt === 'string' ? consent.consentedAt : undefined,
      revision: typeof consent.revision === 'number' && Number.isSafeInteger(consent.revision)
        ? Math.max(0, consent.revision)
        : 0,
      ...(typeof consent.lastDisabledRevision === 'number' && Number.isSafeInteger(consent.lastDisabledRevision)
        ? { lastDisabledRevision: Math.max(0, consent.lastDisabledRevision) }
        : {}),
    },
    enabledWorkspaceId: typeof obj.enabledWorkspaceId === 'string' ? obj.enabledWorkspaceId : undefined,
    ...(typeof obj.ruleMatchingEnabled === 'boolean' ? { ruleMatchingEnabled: obj.ruleMatchingEnabled } : {}),
    nudgeEnabled: typeof obj.nudgeEnabled === 'boolean' ? obj.nudgeEnabled : false,
  };
}

// Credentials records are defined once, in lib/credentials.ts (StoredCredentials,
// validateStoredCredentials); CREDENTIALS_SCHEMA_VERSION above is their version.

// =====================================================================
// State & Cache Record (AHI-013, AHI-015, AHI-D09)
// =====================================================================

export interface StateRecord {
  version: typeof STATE_SCHEMA_VERSION;
  authorizationId?: string;
  workspaceId?: string;
  orientCursor?: string;
  cacheMeta?: Record<string, unknown>;
}

export function validateStateRecord(data: unknown): StateRecord {
  if (!data || typeof data !== 'object') {
    throw new Error('State must be an object');
  }
  const obj = data as Record<string, unknown>;
  if (obj.version !== STATE_SCHEMA_VERSION) {
    throw new Error(`Unsupported state schema version: ${String(obj.version)}`);
  }
  return {
    version: STATE_SCHEMA_VERSION,
    authorizationId: typeof obj.authorizationId === 'string' ? obj.authorizationId : undefined,
    workspaceId: typeof obj.workspaceId === 'string' ? obj.workspaceId : undefined,
    orientCursor: typeof obj.orientCursor === 'string' ? obj.orientCursor : undefined,
    cacheMeta: obj.cacheMeta && typeof obj.cacheMeta === 'object' ? (obj.cacheMeta as Record<string, unknown>) : undefined,
  };
}

// =====================================================================
// Session Ledger Record (AHI-013, AHI-014)
// =====================================================================

export interface ContentOrigin {
  sequence: number;
  /** Indices into this ledger's bounded contentRoots table. */
  roots: number[];
}

export interface SliceOrigins {
  prompts: ContentOrigin[];
  paths: ContentOrigin[];
  summary?: ContentOrigin;
}

export interface SessionLedgerRecord {
  version: typeof SESSION_LEDGER_SCHEMA_VERSION;
  sessionKey: string;
  createdAt: string;
  lastEventAt: string;
  eventSequence: number;
  lastMeaningfulAt?: string;
  lastMeaningfulSequence?: number;
  lastSuccessfulWriteBackAt?: string;
  lastSuccessfulWriteBackSequence?: number;
  lastCapturedAt?: string;
  lastCapturedSequence?: number;
  lastNudgedAt?: string;
  lastNudgedSequence?: number;
  editedPaths: string[];
  prompts?: string[];
  assistantSummary?: string;
  model?: string;
  deliveryIds: string[];
  captureRevision?: number;
  projectKey?: string;
  workspaceId?: string;
  /**
   * The roots of every event that added a prompt, summary or edited path while
   * capture was on (absolute paths, owner-only like the rest of the ledger). A
   * capture checks them all and its queue item records them, so each send
   * rechecks the folder a prompt came from even after the session moves on
   * (Grok Build keeps one ledger per workspace root while its cwd changes).
   * Read-only events add none. Queuing removes the captured values and their roots;
   * newer events keep their own folder indices.
   */
  contentRoots?: string[];
  /**
   * The slice's content came from more roots than a queue item can record, so it
   * is not captured; the next capture boundary sets it aside (clears it) and the
   * session's later activity starts a slice that can be.
   */
  contentRootsOverflow?: boolean;
  /**
   * Set on every ledger this runtime writes. A ledger without it predates
   * `contentRoots`, so the folders its text came from are unknown: its next event
   * clears that text and starts a fresh slice, and `capture now` refuses it.
   */
  provenanceTracked?: boolean;
  /**
   * A hash naming the root the edited paths are relative to: the host's workspace
   * root, or the cwd's project, never the cwd itself, which moves. An edit relative
   * to another root in the same session is left out, since its path would be ambiguous.
   */
  editedPathsRootKey?: string;
  /** Sequence of the last prompt kept, so a capture needs a prompt newer than the previous capture. */
  lastPromptSequence?: number;
  /** Sequence of the last assistant summary kept, for hosts without a transcript. */
  lastSummarySequence?: number;
  /**
   * Sequence of the last event that added a prompt, summary or edited path. A capture
   * whose digest was built from a ledger at or past it carried all of the slice's
   * content, so queuing it clears that content and its roots: the next digest holds only
   * what follows, and a folder that opts out afterwards stops only its own queued item.
   */
  lastContentSequence?: number;
  origins?: SliceOrigins;
}

function readSliceOrigins(value: unknown, rootCount: number, prompts: number, paths: number, summary: boolean): SliceOrigins | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const entries = value as Partial<SliceOrigins>;
  const valid = (origin: ContentOrigin | undefined) => origin && Number.isSafeInteger(origin.sequence) &&
    origin.sequence >= 0 && Array.isArray(origin.roots) && origin.roots.length <= MAX_QUEUE_PROJECT_ROOTS &&
    origin.roots.every((i) => Number.isInteger(i) && i >= 0 && i < rootCount);
  if (!Array.isArray(entries.prompts) || entries.prompts.length !== prompts || !entries.prompts.every(valid) ||
      !Array.isArray(entries.paths) || entries.paths.length !== paths || !entries.paths.every(valid) ||
      (summary ? !valid(entries.summary) : entries.summary !== undefined)) return undefined;
  return { prompts: entries.prompts, paths: entries.paths, summary: entries.summary };
}

export function validateSessionLedgerRecord(data: unknown): SessionLedgerRecord {
  if (!data || typeof data !== 'object') {
    throw new Error('Session ledger must be an object');
  }
  const obj = data as Record<string, unknown>;
  if (obj.version !== SESSION_LEDGER_SCHEMA_VERSION) {
    throw new Error(`Unsupported session ledger schema version: ${String(obj.version)}`);
  }
  if (typeof obj.sessionKey !== 'string' || !obj.sessionKey) {
    throw new Error('Session ledger requires a sessionKey');
  }
  const contentRoots = Array.isArray(obj.contentRoots)
    ? obj.contentRoots.filter((root): root is string => typeof root === 'string' && root.length > 0 && root.length <= MAX_QUEUE_PROJECT_ROOT_CHARS)
    : undefined;
  const invalidRoots = obj.contentRoots !== undefined && (!Array.isArray(obj.contentRoots) ||
    contentRoots?.length !== obj.contentRoots.length || obj.contentRoots.length > MAX_QUEUE_PROJECT_ROOTS);
  const prompts = Array.isArray(obj.prompts) ? obj.prompts.filter((p): p is string => typeof p === 'string').slice(0, 50) : undefined;
  const editedPaths = Array.isArray(obj.editedPaths) ? obj.editedPaths.filter((p): p is string => typeof p === 'string').slice(0, 100) : [];
  // Filtering a malformed value shifts parallel indices. Fall back to the union of folders for that ledger.
  const aligned = (!Array.isArray(obj.prompts) || obj.prompts.length === prompts?.length) &&
    (!Array.isArray(obj.editedPaths) || obj.editedPaths.length === editedPaths.length);
  return {
    version: SESSION_LEDGER_SCHEMA_VERSION,
    sessionKey: obj.sessionKey,
    createdAt: typeof obj.createdAt === 'string' ? obj.createdAt : new Date().toISOString(),
    lastEventAt: typeof obj.lastEventAt === 'string' ? obj.lastEventAt : new Date().toISOString(),
    eventSequence: typeof obj.eventSequence === 'number' ? obj.eventSequence : 0,
    lastMeaningfulAt: typeof obj.lastMeaningfulAt === 'string' ? obj.lastMeaningfulAt : undefined,
    lastMeaningfulSequence: typeof obj.lastMeaningfulSequence === 'number' ? obj.lastMeaningfulSequence : undefined,
    lastSuccessfulWriteBackAt: typeof obj.lastSuccessfulWriteBackAt === 'string' ? obj.lastSuccessfulWriteBackAt : undefined,
    lastSuccessfulWriteBackSequence: typeof obj.lastSuccessfulWriteBackSequence === 'number' ? obj.lastSuccessfulWriteBackSequence : undefined,
    lastCapturedAt: typeof obj.lastCapturedAt === 'string' ? obj.lastCapturedAt : undefined,
    lastCapturedSequence: typeof obj.lastCapturedSequence === 'number' ? obj.lastCapturedSequence : undefined,
    lastNudgedAt: typeof obj.lastNudgedAt === 'string' ? obj.lastNudgedAt : undefined,
    lastNudgedSequence: typeof obj.lastNudgedSequence === 'number' ? obj.lastNudgedSequence : undefined,
    editedPaths,
    prompts,
    assistantSummary: typeof obj.assistantSummary === 'string' ? truncateCodePoints(obj.assistantSummary, MAX_ASSISTANT_SUMMARY_CHARS) : undefined,
    model: typeof obj.model === 'string' ? obj.model.slice(0, 120) : undefined,
    deliveryIds: Array.isArray(obj.deliveryIds) ? obj.deliveryIds.filter((d): d is string => typeof d === 'string').slice(-100) : [],
    captureRevision: typeof obj.captureRevision === 'number' ? obj.captureRevision : undefined,
    projectKey: typeof obj.projectKey === 'string' ? obj.projectKey : undefined,
    workspaceId: typeof obj.workspaceId === 'string' ? obj.workspaceId : undefined,
    contentRoots,
    contentRootsOverflow: obj.contentRootsOverflow === true || invalidRoots ? true : undefined,
    lastPromptSequence: typeof obj.lastPromptSequence === 'number' ? obj.lastPromptSequence : undefined,
    lastSummarySequence: typeof obj.lastSummarySequence === 'number' ? obj.lastSummarySequence : undefined,
    provenanceTracked: obj.provenanceTracked === true ? true : undefined,
    editedPathsRootKey: typeof obj.editedPathsRootKey === 'string' ? obj.editedPathsRootKey : undefined,
    origins: aligned && !invalidRoots ? readSliceOrigins(obj.origins, contentRoots?.length ?? 0,
      prompts?.length ?? 0, editedPaths.length, Boolean(obj.assistantSummary)) : undefined,
    lastContentSequence: typeof obj.lastContentSequence === 'number' ? obj.lastContentSequence : undefined,
  };
}

// =====================================================================
// Queue Item Record (AHI-013, AHI-016)
// =====================================================================

/**
 * Why a queue item ended `failed`: the flush retry class that refused it, or
 * `retry_exhausted` after the last retryable attempt.
 */
export type CaptureFailureClass = Exclude<CaptureRetryClass, 'retryable'> | 'retry_exhausted';

export interface QueueItemRecord {
  version: typeof QUEUE_SCHEMA_VERSION;
  digestId: string;
  workspaceId: string;
  captureTrigger: CaptureTrigger;
  policyVersion: string;
  digestText: string;
  authorizationId?: string;
  consentRevision?: number;
  status: CaptureQueueStatus;
  attempts: number;
  nextRetryAt?: string;
  lastError?: string;
  /**
   * The API's machine-readable error code from the last refused attempt (for
   * example `pending_digest_cap_reached`), so `doctor` can name the cause.
   * Set by 0.1.38+ flushes.
   */
  lastErrorCode?: string;
  createdAt: string;
  updatedAt: string;
  deliveredAt?: string;
  deliveryLease?: { owner: string; expiresAt: string };
  /** Set by 0.1.29+ flushes on `failed` items; older runtimes leave it unset. */
  failureClass?: CaptureFailureClass;
  /**
   * The project roots the slice was captured in (0.1.38+), so every send
   * re-reads their `.brainmcp.json` opt-out, prompt opt-out (0.1.39+, for a
   * digest that carries prompts) and workspace binding: a project that opts
   * out after queueing stops its own items, whichever project's hook started
   * the flush. Local only, like the rest of the owner-only queue file:
   * never sent, logged, or shown. An automatic item without it was queued by
   * an older runtime; its project cannot be rechecked, so it is not sent.
   */
  projectRoots?: string[];
  /**
   * Set from 2026-11-29 (the release after 0.1.49): `projectRoots` holds every folder
   * the digest's prompts, summary and paths came from (the ledger's `contentRoots`),
   * not only the folders where the capture point fired. The unreleased Grok Build
   * preview queued items without it, whose text may come from a folder they do not
   * name. Legacy manual items also used a generic host. Neither can be safely retried.
   */
  contentRootsComplete?: boolean;
  /** Subset of projectRoots where a prompt opt-out blocks this item. Older items check all roots. */
  promptRoots?: string[];
}

/** Bounds for `projectRoots`: hosts report a handful of workspace folders. */
export const MAX_QUEUE_PROJECT_ROOTS = 32;
export const MAX_QUEUE_PROJECT_ROOT_CHARS = 4096;

const QUEUE_ERROR_CODE_RE = /^[a-z][a-z0-9_]{0,63}$/;

// `satisfies` makes typecheck fail when a contract value is added or removed.
const CAPTURE_TRIGGERS = { manual: true, pre_compact: true, session_end: true } satisfies Record<CaptureTrigger, true>;
const CAPTURE_FAILURE_CLASSES = {
  non_retryable: true,
  auth_required: true,
  terminal: true,
  retry_exhausted: true,
} satisfies Record<CaptureFailureClass, true>;
const CAPTURE_QUEUE_STATUSES = {
  pending: true,
  sending: true,
  delivered: true,
  failed: true,
  cancelled: true,
  delivery_unknown: true,
} satisfies Record<CaptureQueueStatus, true>;

/**
 * A missing field takes the legacy default; any other value must be one of the
 * contract's. An unknown status (say `deliverd`) is not terminal to the flush,
 * which would claim and resend it, so the item is rejected and listing skips it.
 */
function queueEnumField<T extends string>(
  value: unknown,
  allowed: Record<T, true>,
  fallback: T,
  field: string
): T {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'string' && Object.hasOwn(allowed, value)) return value as T;
  throw new Error(`Queue item has an unknown ${field}`);
}

export function validateQueueItemRecord(data: unknown): QueueItemRecord {
  if (!data || typeof data !== 'object') {
    throw new Error('Queue item must be an object');
  }
  const obj = data as Record<string, unknown>;
  if (obj.version !== QUEUE_SCHEMA_VERSION) {
    throw new Error(`Unsupported queue schema version: ${String(obj.version)}`);
  }
  if (typeof obj.digestId !== 'string' || !obj.digestId) {
    throw new Error('Queue item requires a digestId');
  }
  if (typeof obj.workspaceId !== 'string' || !obj.workspaceId) {
    throw new Error('Queue item requires a workspaceId');
  }
  return {
    version: QUEUE_SCHEMA_VERSION,
    digestId: obj.digestId,
    workspaceId: obj.workspaceId,
    captureTrigger: queueEnumField(obj.captureTrigger, CAPTURE_TRIGGERS, 'manual', 'captureTrigger'),
    policyVersion: typeof obj.policyVersion === 'string' ? obj.policyVersion : CAPTURE_POLICY_VERSION,
    digestText: typeof obj.digestText === 'string' ? obj.digestText : '',
    authorizationId: typeof obj.authorizationId === 'string' ? obj.authorizationId : undefined,
    consentRevision:
      typeof obj.consentRevision === 'number' && Number.isSafeInteger(obj.consentRevision)
        ? Math.max(0, obj.consentRevision)
        : undefined,
    status: queueEnumField(obj.status, CAPTURE_QUEUE_STATUSES, 'pending', 'status'),
    attempts: typeof obj.attempts === 'number' ? obj.attempts : 0,
    nextRetryAt: typeof obj.nextRetryAt === 'string' ? obj.nextRetryAt : undefined,
    lastError: typeof obj.lastError === 'string' ? obj.lastError : undefined,
    lastErrorCode: typeof obj.lastErrorCode === 'string' && QUEUE_ERROR_CODE_RE.test(obj.lastErrorCode)
      ? obj.lastErrorCode : undefined,
    createdAt: typeof obj.createdAt === 'string' ? obj.createdAt : new Date().toISOString(),
    updatedAt:
      typeof obj.updatedAt === 'string'
        ? obj.updatedAt
        : typeof obj.createdAt === 'string'
          ? obj.createdAt
          : new Date().toISOString(),
    deliveredAt: typeof obj.deliveredAt === 'string' ? obj.deliveredAt : undefined,
    deliveryLease: obj.deliveryLease && typeof obj.deliveryLease === 'object' &&
      typeof (obj.deliveryLease as Record<string, unknown>).owner === 'string' &&
      typeof (obj.deliveryLease as Record<string, unknown>).expiresAt === 'string'
      ? obj.deliveryLease as QueueItemRecord['deliveryLease'] : undefined,
    // Advisory only (the status decides delivery), so an unknown value is dropped, not rejected.
    failureClass: typeof obj.failureClass === 'string' && Object.hasOwn(CAPTURE_FAILURE_CLASSES, obj.failureClass)
      ? obj.failureClass as CaptureFailureClass : undefined,
    // A malformed list reads as missing, which the flush treats as unverifiable.
    projectRoots: Array.isArray(obj.projectRoots) && obj.projectRoots.length <= MAX_QUEUE_PROJECT_ROOTS &&
      obj.projectRoots.every((root) => typeof root === 'string' && root.length > 0 && root.length <= MAX_QUEUE_PROJECT_ROOT_CHARS)
      ? [...obj.projectRoots as string[]] : undefined,
    promptRoots: Array.isArray(obj.promptRoots) && obj.promptRoots.length > 0 && obj.promptRoots.length <= MAX_QUEUE_PROJECT_ROOTS &&
      obj.promptRoots.every((root) => typeof root === 'string' && Array.isArray(obj.projectRoots) && obj.projectRoots.includes(root))
      ? [...obj.promptRoots as string[]] : undefined,
    contentRootsComplete: obj.contentRootsComplete === true ? true : undefined,
  };
}

// =====================================================================
// Hook Log Entry Record (AHI-013, AHI-D04, AHI-D06)
// =====================================================================

export interface LogEntryRecord {
  timestamp: string;
  level: 'info' | 'warn' | 'error';
  event: string;
  metadata?: Record<string, string | number | boolean>;
}

// =====================================================================
// Normalized Hook Event (AHI-014, AHI-D05)
// =====================================================================

export type SupportedHookHost = 'claude-code' | 'codex' | 'cursor' | 'vscode' | 'grok-build';

export interface HookEvent {
  client: SupportedHookHost;
  event: string;
  sessionKey: string;
  cwd?: string;
  workspaceRoots?: string[];
  /**
   * Roots that name the session's ledger when they differ from the policy roots in
   * `workspaceRoots`. Grok Build sets its workspace root here, while `workspaceRoots`
   * also holds a `cwd` that can change mid-session; keying the ledger on that `cwd`
   * would split one session into several ledgers and lose its digest. Defaults to
   * `workspaceRoots`, then `cwd`.
   */
  sessionRoots?: string[];
  transcriptPath?: string;
  prompt?: string;
  assistantText?: string;
  toolName?: string;
  toolInput?: unknown;
  toolResult?: unknown;
  stopHookActive?: boolean;
  loopCount?: number;
  status?: string;
  source?: string;
  model?: string;
  /** Set only by a managed command for the separately opted-in nudge ledger. */
  nudgeLedger?: boolean;
  /**
   * Set by a BrainMCP plugin's hooks (`--from-plugin`). Hooks that `init`
   * wrote leave it unset, and yield when the host has the plugin enabled.
   */
  fromPlugin?: boolean;
}

// =====================================================================
// Privacy and Sanitization Helpers (AHI-018, AHI-D06, AHI-D18)
// =====================================================================

const WORKSPACE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Workspace ids are UUIDs; MCP tools, capture, and orientation accept no slug or name. */
export function isWorkspaceUuid(value: string): boolean {
  return WORKSPACE_UUID_RE.test(value);
}

/**
 * Workspace UUIDs match case-insensitively, and the API's canonical form is
 * lower case: ids from flags, bindings and the server are normalized on the
 * way in so every later comparison is plain equality.
 */
export function normalizeWorkspaceId(value: string): string {
  return value.trim().toLowerCase();
}

/**
 * Redacts credentials with the patterns the API applies before storing a
 * digest (`scrubDigestSecrets`), so ledger prompts and summaries, queued
 * payloads, and `capture now --dry-run` output keep nothing the server would
 * redact on receipt.
 */
export function scrubSecrets(input: string): string {
  return scrubDigestSecrets(input);
}

/**
 * A JSON syntax error that never quotes the input. V8's own SyntaxError message
 * echoes a slice of the text it failed on, which for local state can be part of
 * an access token, a prompt, or a digest; only the character offset is kept.
 */
export class InvalidJsonError extends Error {
  constructor(
    readonly subject: string,
    readonly position?: number
  ) {
    super(`${subject} is not valid JSON${position === undefined ? '' : ` (position ${position})`}`);
    this.name = 'InvalidJsonError';
  }
}

/** Character offset from a V8 JSON SyntaxError, read only from the message's fixed suffix. */
export function jsonSyntaxErrorPosition(error: unknown): number | undefined {
  if (!(error instanceof SyntaxError)) return undefined;
  const match = / at position (\d+)(?: \(line \d+ column \d+\))?$/.exec(error.message);
  return match ? Number(match[1]) : undefined;
}

/** `JSON.parse` whose failure is an InvalidJsonError naming `subject`, never the input. */
export function parseJsonWithoutEcho(raw: string, subject: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new InvalidJsonError(subject, jsonSyntaxErrorPosition(error));
  }
}

/**
 * Root-relative forms of edited paths for the local session ledger. Paths are
 * normalized first, so `/root/../x` is outside the root rather than `../x`;
 * anything that still climbs out (`..`, `../x`) is dropped, matching the
 * traversal rule `buildDigestPayload` applies before a digest leaves the machine.
 */
export function filterRelativePaths(paths: readonly string[], rootDir: string): string[] {
  const normalizedRoot = path.posix.normalize(rootDir.replace(/\\/g, '/')).replace(/\/+$/, '');
  const rootPrefix = normalizedRoot + '/';
  const windowsRoot = /^[a-zA-Z]:\//.test(rootPrefix);
  const out: string[] = [];
  for (const raw of paths) {
    let p = path.posix.normalize(raw.replace(/\\/g, '/'));
    if (p.startsWith('/') || /^[a-zA-Z]:\//.test(p)) {
      const matchesRoot = windowsRoot
        ? p.slice(0, rootPrefix.length).toLowerCase() === rootPrefix.toLowerCase()
        : p.startsWith(rootPrefix);
      if (!matchesRoot) continue;
      p = p.slice(rootPrefix.length);
    }
    if (p === '.' || p.split('/').includes('..')) continue;
    out.push(p);
  }
  return out;
}

// =====================================================================
// CLI JSON Output Envelopes (AHI-012, AHI-D19)
// =====================================================================

export interface CliLoginJsonResult {
  ok?: boolean;
  status?: 'authenticated';
  type?: 'oauth' | 'service';
  authType?: 'oauth' | 'service';
  clientId?: string;
  scopes: string[];
  workspaceId?: string;
  workspaces?: string[];
  allowedWorkspaceIds?: string[];
  defaultWorkspaceId?: string | null;
  consentMode?: ConsentMode;
  workspaceSelection?: WorkspaceSelection;
  provenance?: ConsentProvenance;
  /** What the sign-in did to this account's local digest capture (OAuth login with a Brain home). */
  capture?: CliLoginCaptureResult;
}

/**
 * Why a sign-in reset this account's local capture state (consent off, queued
 * automatic captures cancelled): it switched from another account, no earlier
 * sign-in of this account was active, or the new grant cannot carry the
 * capture that was on (no `digests:write`, or the capture workspace is out of reach).
 */
export type CliLoginCaptureResetReason = 'account_switch' | 'no_previous_sign_in' | 'no_digest_scope' | 'workspace_unreachable';

export interface CliLoginCaptureResult {
  /**
   * Capture after this sign-in. `paused` is on, waiting for consent to a newer
   * capture policy; `unreadable` means the settings file could not be read, so
   * capture was left as it was.
   */
  state: 'on' | 'paused' | 'off' | 'unreadable';
  workspaceId: string | null;
  /** A re-login of the same account kept the capture consent and moved its queued captures to the new sign-in. */
  kept: boolean;
  resetReason?: CliLoginCaptureResetReason;
  /** Automatic captures a lifecycle hook can send under this sign-in. */
  queued: number;
  /** Manual captures that wait for `capture now`. */
  queuedManual?: number;
  /** Queued captures the capture consent on file does not cover; they are not sent. */
  unsendable?: number;
  /** Queued automatic captures this sign-in cancelled; they are never sent. */
  cancelled: number;
  /** `--capture-digests` renewed paused consent, which no longer includes prompts. */
  promptsDropped?: boolean;
  /** This `--capture-digests` sign-in's default workspace, when capture stayed on another one. */
  unusedDefaultWorkspaceId?: string;
}

export interface CliWhoamiJsonResult {
  authenticated?: boolean;
  status?: 'authenticated' | 'unauthenticated' | 'reauth_required';
  type?: 'oauth' | 'service';
  authType?: 'oauth' | 'service';
  userId?: string;
  clientId?: string;
  authorizationId?: string;
  scopes?: string[];
  allowedWorkspaceIds?: string[];
  workspaces?: string[];
  defaultWorkspaceId?: string | null;
  workspaceId?: string;
  consentMode?: ConsentMode;
  workspaceSelection?: WorkspaceSelection;
  policyVersion?: string;
  provenance?: ConsentProvenance;
  storageBackend?: 'os_vault' | 'file' | 'memory' | 'env';
  expiresAt?: string;
  captureEnabled?: boolean;
}

export interface CliLogoutJsonResult {
  ok?: boolean;
  status?: 'logged_out';
  type?: 'oauth' | 'service';
  authType?: 'oauth' | 'service';
  clearedCredentials: boolean;
  revokedOnServer?: boolean;
  warning?: string;
}

export type CliLoginResponse = CliLoginJsonResult;
export type CliWhoamiResponse = CliWhoamiJsonResult;
export type CliLogoutResponse = CliLogoutJsonResult;
