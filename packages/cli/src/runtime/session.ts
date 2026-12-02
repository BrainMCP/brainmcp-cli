import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  SESSION_LEDGER_SCHEMA_VERSION,
  type SessionLedgerRecord,
  type ContentOrigin,
  type SliceOrigins,
  validateSessionLedgerRecord,
  scrubSecrets,
  truncateCodePoints,
  MAX_ASSISTANT_SUMMARY_CHARS,
  MAX_QUEUE_PROJECT_ROOTS,
  MAX_QUEUE_PROJECT_ROOT_CHARS,
  type QueueItemRecord,
} from '../lib/cli-contracts.js';
import { enqueueCaptureItem, listQueueItems } from './queue.js';
import { canEnqueueCapture } from './flush.js';
import { captureConsentActive, readProjectCaptureRestrictions } from './capture.js';
import { ensureDirectory0700, getBrainHome, writeAtomic0600, readPreferences, readSafeJson, resolveStateDir } from './storage.js';
import { withSessionLock } from './lock.js';

export interface BrainToolExecutionResult {
  isWriteBack: boolean;
  actionKind?: 'proposal_created' | 'proposal_applied' | 'idempotent' | 'tags_updated' | 'other_write';
  status?: string;
  proposalId?: string;
  note?: string;
}

/**
 * A Brain tool's own name without the host's MCP prefix. Hosts prefix MCP tools
 * with the server key: `mcp__brain__brain_remember` from a configured `brain`
 * server, and `mcp__plugin_brainmcp_brain__brain_remember` from the Claude Code
 * plugin's server. The prefix is stripped only in front of a `brain_` name.
 */
export function bareBrainToolName(toolName: string): string {
  // Claude Code and Codex: `mcp__<server>__brain_*`; Grok Build: `<server>__brain_*`.
  return toolName.replace(/^(?:mcp__.+?__|[A-Za-z0-9-]+__)(?=brain_)/, '');
}

/**
 * Parse structured Brain tool results to distinguish proposal created/applied/idempotent
 * from failed calls and digest capture (AHI-056).
 */
export function parseBrainToolResult(
  toolName: string,
  toolResult: unknown
): BrainToolExecutionResult {
  toolName = bareBrainToolName(toolName);
  if (!toolName || !toolResult) {
    return { isWriteBack: false };
  }

  // Digest capture or read operations NEVER count as graph write-back
  if (
    toolName === 'brain_session_digest' ||
    toolName === 'brain_digest_pending' ||
    toolName === 'brain_digest_complete' ||
    toolName.includes('read') ||
    toolName.includes('overview') ||
    toolName.includes('search') ||
    toolName.includes('list')
  ) {
    return { isWriteBack: false };
  }

  let resultObj: any = toolResult;
  if (typeof toolResult === 'string') {
    try {
      resultObj = JSON.parse(toolResult);
    } catch {
      // Plain text output is not structured tool result
      return { isWriteBack: false };
    }
  }

  if (typeof resultObj !== 'object' || resultObj === null) {
    return { isWriteBack: false };
  }

  // If MCP call returned isError or error field
  if (resultObj.isError || resultObj.error) {
    return { isWriteBack: false, status: 'error' };
  }
  // Current MCP results wrap the payload in structuredContent/data. Some
  // hosts expose the serialized text-content fallback instead.
  if (resultObj.structuredContent) return parseBrainToolResult(toolName, resultObj.structuredContent);
  if (resultObj.kind === 'tool_error') return { isWriteBack: false, status: 'error' };
  if (resultObj.data && typeof resultObj.data === 'object') return parseBrainToolResult(toolName, resultObj.data);
  if (Array.isArray(resultObj.content)) {
    for (const block of resultObj.content.slice(0, 8)) {
      if (block?.type !== 'text' || typeof block.text !== 'string') continue;
      const parsed = parseBrainToolResult(toolName, block.text);
      if (parsed.isWriteBack) return parsed;
    }
    return { isWriteBack: false };
  }

  // Handle brain_change_propose / brain_remember / brain_amend
  if (
    toolName === 'brain_change_propose' ||
    toolName === 'brain_remember' ||
    toolName === 'brain_amend' ||
    toolName === 'brain_tags_set'
  ) {
    const proposal = resultObj.proposal ?? resultObj;
    const status = proposal.status ?? resultObj.status;
    const proposalId = proposal.id ?? resultObj.id ?? resultObj.proposalId;

    if (status === 'applied' && proposalId) {
      const isIdempotent = Boolean(resultObj.idempotentReplay || resultObj.idempotent || proposal.idempotent);
      return {
        isWriteBack: true,
        actionKind: isIdempotent ? 'idempotent' : 'proposal_applied',
        status: 'applied',
        proposalId,
      };
    }

    if (proposalId && (status === 'pending' || status === 'pending_review' || status === 'review_required' || status === 'queued')) {
      return {
        isWriteBack: true,
        actionKind: 'proposal_created',
        status: 'pending_review',
        proposalId,
        note: 'Proposal created awaiting review',
      };
    }

    if (status === 'rejected' || status === 'failed' || status === 'withdrawn' || status === 'superseded') {
      return { isWriteBack: false, status };
    }

    // Default if proposal created with an ID
    if (proposalId) {
      return {
        isWriteBack: true,
        actionKind: 'proposal_created',
        proposalId,
        status: status ?? 'created',
      };
    }
  }

  return { isWriteBack: false };
}

/**
 * Host sessions (one host's session id, without its roots) that have had an event under a root
 * whose project opts out of capture or is bound to another workspace. A capture's slice and its
 * policy check cover only its own roots (their ledger key includes them), but the host transcript
 * a capture summarizes holds every turn of the host session, wherever it ran.
 */
export const BLOCKED_HOST_SESSIONS_DIR = 'blocked-host-sessions';

/**
 * How long a mark outlives its last refresh. A host can resume a session (same id, same
 * transcript) long after the session ledgers' 14 days: Claude Code keeps transcripts for 30 days
 * by default. A mark holds no content and only withholds summaries, so keeping it longer can only
 * over-suppress.
 */
export const BLOCKED_HOST_SESSION_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * Marks live in the Brain home, not an account's state directory: the host session and its
 * transcript are the same whichever Brain account is signed in when a later capture runs.
 */
function blockedHostSessionPath(hostSessionKey: string, brainHome?: string): string {
  const directory = path.join(path.resolve(brainHome ?? getBrainHome()), BLOCKED_HOST_SESSIONS_DIR);
  ensureDirectory0700(directory);
  return path.join(directory, `${hostSessionKey.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`);
}

/**
 * Mark a host session as having worked under a root capture may not cover. Idempotent; a repeat
 * refreshes the mark's time, which retention ages out after {@link BLOCKED_HOST_SESSION_MAX_AGE_MS}.
 */
export function markHostSessionBlockedRoot(hostSessionKey: string, brainHome?: string): void {
  const filePath = blockedHostSessionPath(hostSessionKey, brainHome);
  if (readSafeJson<unknown>(filePath) !== null) {
    const now = new Date();
    fs.utimesSync(filePath, now, now);
    return;
  }
  writeAtomic0600(filePath, JSON.stringify({ version: 1 }));
}

/**
 * Whether {@link markHostSessionBlockedRoot} marked this host session (a symlinked or foreign
 * marker throws). A mark found is refreshed: the session is still running.
 */
export function hostSessionHasBlockedRoot(hostSessionKey: string, brainHome?: string): boolean {
  const filePath = blockedHostSessionPath(hostSessionKey, brainHome);
  if (readSafeJson<unknown>(filePath) === null) return false;
  const now = new Date();
  fs.utimesSync(filePath, now, now);
  return true;
}

export function getSessionLedgerPath(sessionKey: string, baseDir?: string): string {
  const sessionsDir = path.join(resolveStateDir(baseDir), 'sessions');
  ensureDirectory0700(sessionsDir);
  const safeKey = sessionKey.replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.join(sessionsDir, `${safeKey}.json`);
}

export function loadSessionLedger(sessionKey: string, baseDir?: string): SessionLedgerRecord {
  const filePath = getSessionLedgerPath(sessionKey, baseDir);
  const existing = readSafeJson<SessionLedgerRecord>(filePath, validateSessionLedgerRecord);
  if (existing) {
    return existing;
  }
  const now = new Date().toISOString();
  return {
    version: SESSION_LEDGER_SCHEMA_VERSION,
    sessionKey,
    createdAt: now,
    lastEventAt: now,
    eventSequence: 0,
    editedPaths: [],
    deliveryIds: [],
  };
}

export function saveSessionLedger(
  sessionKey: string,
  ledger: SessionLedgerRecord,
  baseDir?: string
): void {
  const filePath = getSessionLedgerPath(sessionKey, baseDir);
  writeAtomic0600(filePath, JSON.stringify(ledger, null, 2));
}

/** Session ledgers read when choosing the latest one; the newest files by mtime come first. */
export const MAX_LEDGERS_SCANNED = 1_000;

/**
 * Return the most recently active valid session ledger without creating one.
 * Manual capture uses this bounded local record instead of inventing content or
 * opening host transcript files.
 *
 * Ledger filenames are hashes, so directory order says nothing about recency:
 * the scan is bounded to the `maxLedgers` most recently written regular files
 * (every event rewrites its ledger), and other projects' ledgers in that window
 * are skipped.
 */
export function loadMostRecentSessionLedger(
  baseDir?: string,
  projectKey?: string,
  options?: { maxLedgers?: number }
): SessionLedgerRecord | null {
  const sessionsDir = path.join(resolveStateDir(baseDir), 'sessions');
  if (!fs.existsSync(sessionsDir)) return null;

  const directory = fs.lstatSync(sessionsDir);
  if (directory.isSymbolicLink() || !directory.isDirectory()) {
    throw new Error(`Security violation: ${sessionsDir} is not a safe session directory`);
  }

  const candidates = fs.readdirSync(sessionsDir).flatMap((entry) => {
    if (!entry.endsWith('.json')) return [];
    const filePath = path.join(sessionsDir, entry);
    try {
      const stat = fs.lstatSync(filePath);
      return stat.isFile() && !stat.isSymbolicLink() ? [{ filePath, mtimeMs: stat.mtimeMs }] : [];
    } catch {
      return [];
    }
  });
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

  let latest: SessionLedgerRecord | null = null;
  let latestAt = Number.NEGATIVE_INFINITY;
  for (const { filePath, mtimeMs } of candidates.slice(0, options?.maxLedgers ?? MAX_LEDGERS_SCANNED)) {
    try {
      const ledger = readSafeJson<SessionLedgerRecord>(filePath, validateSessionLedgerRecord);
      if (!ledger) continue;
      if (projectKey && ledger.projectKey !== projectKey) continue;
      const timestamp = Date.parse(ledger.lastEventAt);
      const comparable = Number.isFinite(timestamp) ? timestamp : mtimeMs;
      if (comparable > latestAt) {
        latest = ledger;
        latestAt = comparable;
      }
    } catch {
      // A malformed, unsafe, or stale entry must not block other valid ledgers.
    }
  }
  return latest;
}

export interface RecordEventInput {
  sessionKey: string;
  baseDir?: string;
  isMeaningful?: boolean;
  editedPath?: string;
  /** Names the root `editedPath` is relative to (see `SessionLedgerRecord.editedPathsRootKey`). */
  editedPathRootKey?: string;
  prompt?: string;
  assistantSummary?: string;
  model?: string;
  /** Persist prompt text only after capture + includePrompts consent (AHI-D02). */
  persistPrompts?: boolean;
  toolResult?: {
    toolName: string;
    result: unknown;
  };
  deliveryId?: string;
  now?: string;
  captureRevision?: number;
  projectKey?: string;
  workspaceId?: string;
  /**
   * The event's roots; passed only while capture is on, and kept only when this
   * event adds a prompt, summary or edited path (see `SessionLedgerRecord.contentRoots`).
   */
  contentRoots?: readonly string[];
  captureBoundary?: boolean;
}

/** Clears a ledger's captured content and what records where it came from, starting a fresh slice. */
function clearSliceContent(ledger: SessionLedgerRecord): void {
  ledger.prompts = [];
  ledger.editedPaths = [];
  ledger.assistantSummary = undefined;
  ledger.contentRoots = undefined;
  ledger.contentRootsOverflow = undefined;
  ledger.lastPromptSequence = undefined;
  ledger.lastSummarySequence = undefined;
  ledger.editedPathsRootKey = undefined;
  ledger.lastContentSequence = undefined;
  ledger.origins = undefined;
}

/** Earlier ledgers know the union of contributing folders. Keep all of them on each legacy value. */
function sliceOrigins(ledger: SessionLedgerRecord): SliceOrigins {
  if (ledger.origins) return ledger.origins;
  const previous = { sequence: ledger.lastContentSequence ?? ledger.eventSequence, roots: (ledger.contentRoots ?? []).map((_, i) => i) };
  return ledger.origins = {
    prompts: (ledger.prompts ?? []).map(() => previous),
    paths: ledger.editedPaths.map(() => previous),
    summary: ledger.assistantSummary ? previous : undefined,
  };
}

/** Remove only the selected values, then compact the folder table and its indices together. */
function retainSliceContent(ledger: SessionLedgerRecord, keep: (origin: ContentOrigin, prompt: boolean) => boolean): void {
  const origins = sliceOrigins(ledger);
  const previousRoots = ledger.contentRoots ?? [];
  const roots: string[] = [];
  const compact = (origin: ContentOrigin): ContentOrigin => ({
    sequence: origin.sequence,
    roots: origin.roots.map((i) => {
      const root = previousRoots[i]!;
      const existing = roots.indexOf(root);
      return existing < 0 ? roots.push(root) - 1 : existing;
    }),
  });
  const retained: SliceOrigins = { prompts: [], paths: [] };
  ledger.prompts = ledger.prompts?.filter((_, i) => {
    const origin = origins.prompts[i]!;
    if (!keep(origin, true)) return false;
    retained.prompts.push(compact(origin));
    return true;
  });
  ledger.editedPaths = ledger.editedPaths.filter((_, i) => {
    const origin = origins.paths[i]!;
    if (!keep(origin, false)) return false;
    retained.paths.push(compact(origin));
    return true;
  });
  if (origins.summary && keep(origins.summary, false)) retained.summary = compact(origins.summary);
  else ledger.assistantSummary = undefined;
  ledger.lastPromptSequence = retained.prompts.at(-1)?.sequence;
  ledger.lastSummarySequence = retained.summary?.sequence;
  if (!retained.paths.length) ledger.editedPathsRootKey = undefined;
  ledger.lastContentSequence = Math.max(ledger.lastPromptSequence ?? 0, ledger.lastSummarySequence ?? 0,
    ...retained.paths.map((origin) => origin.sequence)) || undefined;
  ledger.contentRoots = roots.length ? roots : undefined;
  ledger.origins = ledger.lastContentSequence === undefined ? undefined : retained;
}

/** The boundary and the folders of the retained prompts are checked for prompt-specific restrictions. */
export function capturePromptRoots(ledger: SessionLedgerRecord, boundary: readonly string[]): string[] {
  const roots = ledger.contentRoots ?? [];
  const origins = sliceOrigins(ledger);
  return [...new Set([...boundary.map((root) => path.resolve(root)), ...origins.prompts.flatMap((origin) => origin.roots.map((i) => roots[i]!))])];
}

/** Forget prohibited prompt text before building a capture. Other retained content keeps its ownership. */
export function discardRestrictedPrompts(ledger: SessionLedgerRecord): void {
  if (!ledger.prompts?.length || !ledger.contentRoots?.length || ledger.contentRootsOverflow) return;
  const restricted = ledger.contentRoots.map((root) => readProjectCaptureRestrictions(root).promptsDisabled);
  if (restricted.some(Boolean)) retainSliceContent(ledger, (origin, prompt) => !prompt || !origin.roots.some((i) => restricted[i]));
}

/**
 * Updates session ledger under session lock maintaining monotonic sequence counters (AHI-055).
 */
export async function recordSessionEvent(input: RecordEventInput): Promise<SessionLedgerRecord> {
  return withSessionLock(
    input.sessionKey,
    async () => {
      const ledger = loadSessionLedger(input.sessionKey, input.baseDir);
      const timestamp = input.now ?? new Date().toISOString();
      // A ledger an older runtime wrote holds text whose folders it never recorded, so
      // no capture could recheck their opt-outs, and no sequence that says whether an
      // earlier digest already carried it: that text is not captured.
      if (!ledger.provenanceTracked) {
        // A nudge-only or new ledger holds none, and keeps no empty prompt list either.
        if (ledger.prompts?.length || ledger.editedPaths.length || ledger.assistantSummary || ledger.contentRoots) clearSliceContent(ledger);
        ledger.provenanceTracked = true;
      }
      if (input.captureRevision !== undefined && (ledger.captureRevision !== input.captureRevision || ledger.workspaceId !== input.workspaceId)) {
        clearSliceContent(ledger);
        ledger.model = undefined;
        ledger.lastCapturedSequence = ledger.eventSequence;
        ledger.captureRevision = input.captureRevision;
        ledger.workspaceId = input.workspaceId;
      }

      if (!ledger.origins && (ledger.prompts?.length || ledger.editedPaths.length || ledger.assistantSummary)) sliceOrigins(ledger);

      // Monotonic sequence bump
      ledger.eventSequence += 1;
      ledger.lastEventAt = timestamp;
      if (input.projectKey) ledger.projectKey = input.projectKey;

      const rootKey = input.editedPathRootKey;
      const editedPath = !rootKey || !ledger.editedPathsRootKey || ledger.editedPathsRootKey === rootKey ? input.editedPath : undefined;
      const prompt = input.persistPrompts ? input.prompt : undefined;
      const summary = input.assistantSummary?.trim();
      if (editedPath || prompt || summary) {
        const origins = sliceOrigins(ledger);
        const roots = ledger.contentRoots ?? [];
        const eventRoots = [...new Set((input.contentRoots ?? []).map((root) => path.resolve(root)))];
        const combined = [...new Set([...roots, ...eventRoots])];
        if (combined.length > MAX_QUEUE_PROJECT_ROOTS || eventRoots.some((root) => root.length > MAX_QUEUE_PROJECT_ROOT_CHARS)) {
          ledger.contentRootsOverflow = true;
        } else if (combined.length) ledger.contentRoots = combined;
        const origin = { sequence: ledger.eventSequence, roots: ledger.contentRootsOverflow ? [] : eventRoots.map((root) => combined.indexOf(root)) };
        if (editedPath) {
          ledger.editedPathsRootKey ??= rootKey;
          const index = ledger.editedPaths.indexOf(editedPath);
          if (index >= 0) origins.paths[index] = origin;
          else {
            ledger.editedPaths.push(editedPath);
            origins.paths.push(origin);
            if (ledger.editedPaths.length > 100) { ledger.editedPaths.shift(); origins.paths.shift(); }
          }
        }
        if (prompt) {
          ledger.prompts ??= [];
          ledger.prompts.push(scrubSecrets(prompt).slice(0, 1000));
          origins.prompts.push(origin);
          if (ledger.prompts.length > 50) { ledger.prompts.shift(); origins.prompts.shift(); }
          ledger.lastPromptSequence = origin.sequence;
        }
        if (summary) {
          ledger.assistantSummary = truncateCodePoints(scrubSecrets(summary), MAX_ASSISTANT_SUMMARY_CHARS);
          origins.summary = origin;
          ledger.lastSummarySequence = origin.sequence;
        }
        ledger.lastContentSequence = origin.sequence;
      }
      if (input.captureBoundary) discardRestrictedPrompts(ledger);
      if (input.model?.trim()) {
        ledger.model = input.model.trim().slice(0, 120);
      }

      if (input.deliveryId && !ledger.deliveryIds.includes(input.deliveryId)) {
        ledger.deliveryIds.push(input.deliveryId);
        ledger.deliveryIds = ledger.deliveryIds.slice(-100);
      }

      if (input.isMeaningful) {
        ledger.lastMeaningfulAt = timestamp;
        ledger.lastMeaningfulSequence = Math.max(
          ledger.lastMeaningfulSequence ?? 0,
          ledger.eventSequence
        );
      }

      // Check tool result for structured Brain write-back (AHI-056)
      if (input.toolResult) {
        const parsed = parseBrainToolResult(
          input.toolResult.toolName,
          input.toolResult.result
        );
        if (parsed.isWriteBack) {
          ledger.lastSuccessfulWriteBackAt = timestamp;
          ledger.lastSuccessfulWriteBackSequence = Math.max(
            ledger.lastSuccessfulWriteBackSequence ?? 0,
            ledger.eventSequence
          );
        }
      }

      saveSessionLedger(input.sessionKey, ledger, input.baseDir);
      return ledger;
    },
    { baseDir: input.baseDir, timeoutMs: 250 }
  );
}

/**
 * Sets aside a slice no capture may send: its content came from more roots than a
 * queue item can record (`contentRootsOverflow`), or from a folder `restricted`
 * reports (one that has since opted out or bound another workspace). Its text, paths
 * and roots are cleared, so the session's later activity starts a slice that can be
 * checked and captured. Both are decided again on the ledger read under the lock, so
 * a slice another capture already queued and cleared is not touched. Returns whether
 * it cleared anything.
 */
export async function setAsideUncapturableSlice(input: {
  sessionKey: string;
  baseDir?: string;
  restricted?: (contentRoots: readonly string[]) => boolean;
}): Promise<boolean> {
  return withSessionLock(
    input.sessionKey,
    async () => {
      const ledger = loadSessionLedger(input.sessionKey, input.baseDir);
      const roots = ledger.contentRoots ?? [];
      if (!ledger.contentRootsOverflow && !(input.restricted && roots.length > 0 && input.restricted(roots))) return false;
      if (ledger.contentRootsOverflow) clearSliceContent(ledger);
      else {
        const blocked = roots.map((root) => input.restricted!([root]));
        retainSliceContent(ledger, (origin) => !origin.roots.some((index) => blocked[index]));
      }
      saveSessionLedger(input.sessionKey, ledger, input.baseDir);
      return true;
    },
    { baseDir: input.baseDir, timeoutMs: 250 }
  );
}

/**
 * The queue digest ID of one session slice. It is deterministic so a crash
 * between enqueue and ledger save retries the same server idempotency key, and
 * it omits the trigger, so a manual and an automatic capture of the same slice
 * share it and `capture now` can find whichever was queued.
 */
export function sessionSliceDigestId(input: {
  sessionKey: string;
  capturedThroughSequence: number;
  authorizationId?: string;
  consentRevision?: number;
  workspaceId: string;
}): string {
  const hash = createHash('sha256').update(JSON.stringify([input.sessionKey, input.capturedThroughSequence,
    input.authorizationId, input.consentRevision, input.workspaceId])).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

export type QueueSessionCaptureResult =
  /** A new queue item for this slice. */
  | { kind: 'queued'; item: QueueItemRecord }
  /** The slice's item already existed (an earlier run crashed before saving the ledger). */
  | { kind: 'existing'; item: QueueItemRecord }
  /** Another capture reserved this slice first, through `capturedThroughSequence`. */
  | { kind: 'already_captured'; capturedThroughSequence: number }
  /** The authorization to capture this slice changed before it was reserved. */
  | { kind: 'consent_changed' }
  /** The local queue is at its cap; nothing was reserved. */
  | { kind: 'queue_full' };

/**
 * Reserve a sequence and enqueue it in the same local critical section. When
 * `contentThroughSequence` (the `eventSequence` of the ledger the digest was built
 * from) is at or past the ledger's last content, the digest carried all of the
 * slice's prompts, summary and paths, so they and their roots are cleared: the next
 * digest holds only newer activity and is checked only against its own folders.
 * Later events retain their own text and folder indices for the next capture.
 */
export async function queueSessionCapture(input: {
  sessionKey: string;
  capturedThroughSequence: number;
  contentThroughSequence?: number;
  baseDir?: string;
  item: Parameters<typeof enqueueCaptureItem>[0];
}): Promise<QueueSessionCaptureResult> {
  const baseDir = resolveStateDir(input.baseDir);
  return withSessionLock(input.sessionKey, () => withSessionLock('capture-queue', (): QueueSessionCaptureResult => {
    // Capture may have been disabled or re-enabled while waiting for either lock.
    const prefs = readPreferences(baseDir);
    if (!captureConsentActive(prefs) || (prefs?.consent.revision ?? 0) !== input.item.consentRevision) {
      return { kind: 'consent_changed' };
    }
    const ledger = loadSessionLedger(input.sessionKey, baseDir);
    const capturedThrough = ledger.lastCapturedSequence ?? 0;
    if (capturedThrough >= input.capturedThroughSequence) {
      return { kind: 'already_captured', capturedThroughSequence: capturedThrough };
    }
    const digestId = sessionSliceDigestId({ ...input.item, sessionKey: input.sessionKey,
      capturedThroughSequence: input.capturedThroughSequence });
    let item = listQueueItems(baseDir).find((queued) => queued.digestId === digestId);
    const kind = item ? 'existing' : 'queued';
    if (!item) {
      // Only a genuinely new slice counts against the cap.
      if (!canEnqueueCapture(baseDir)) return { kind: 'queue_full' };
      let digestText = input.item.digestText;
      try {
        const payload = JSON.parse(digestText);
        if (payload && typeof payload === 'object' && 'clientDigestId' in payload) digestText = JSON.stringify({ ...payload, clientDigestId: digestId });
      } catch { /* A bounded plain-text digest is also valid. */ }
      item = enqueueCaptureItem({ ...input.item, digestId, digestText }, baseDir);
    }
    ledger.lastCapturedAt = item.createdAt;
    ledger.lastCapturedSequence = input.capturedThroughSequence;
    ledger.deliveryIds = [...ledger.deliveryIds, item.digestId].slice(-100);
    const through = input.contentThroughSequence;
    if (through !== undefined && ledger.lastContentSequence !== undefined) {
      if (ledger.lastContentSequence <= through) clearSliceContent(ledger);
      else if (!ledger.contentRootsOverflow) retainSliceContent(ledger, (origin) => origin.sequence > through);
    }
    saveSessionLedger(input.sessionKey, ledger, baseDir);
    return { kind, item };
  }, { baseDir, timeoutMs: 250 }), { baseDir, timeoutMs: 250 });
}

/**
 * Whether the ledger's prompts, and its own assistant summary, hold text kept
 * after its last capture. Tool activity alone cannot reuse previously captured text.
 * A missing sequence on an older tracked ledger leaves its text eligible.
 */
export function ledgerTextSinceCapture(ledger: SessionLedgerRecord): { prompts: boolean; summary: boolean } {
  const captured = ledger.lastCapturedSequence ?? 0;
  return {
    prompts: Boolean(ledger.prompts?.length) && (ledger.lastPromptSequence ?? Number.POSITIVE_INFINITY) > captured,
    summary: Boolean(ledger.assistantSummary?.trim()) && (ledger.lastSummarySequence ?? Number.POSITIVE_INFINITY) > captured,
  };
}

export async function markSessionNudged(input: {
  sessionKey: string;
  nudgedThroughSequence: number;
  baseDir?: string;
  now?: string;
}): Promise<SessionLedgerRecord> {
  return withSessionLock(
    input.sessionKey,
    async () => {
      const ledger = loadSessionLedger(input.sessionKey, input.baseDir);
      ledger.lastNudgedAt = input.now ?? new Date().toISOString();
      ledger.lastNudgedSequence = Math.max(
        ledger.lastNudgedSequence ?? 0,
        input.nudgedThroughSequence
      );
      saveSessionLedger(input.sessionKey, ledger, input.baseDir);
      return ledger;
    },
    { baseDir: input.baseDir }
  );
}
