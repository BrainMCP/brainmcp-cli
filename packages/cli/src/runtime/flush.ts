import { normalizeCaptureTrigger, type CaptureRetryClass } from '@brainmcp/agent-config';
import { apiPathSegment } from '@brainmcp/api-client';
import type { CaptureFailureClass, PreferencesRecord, QueueItemRecord } from '../lib/cli-contracts.js';
import type { ApiClient } from '../lib/api-client.js';
import type { StoredCredentials } from '../lib/credentials.js';
import { listQueueItems, readQueueItem, updateQueueItem, getQueueDir } from './queue.js';
import { logRuntimeEvent } from './diagnostics.js';
import { readPreferences, readSafeJson, resolveStateDir, writeAtomic0600 } from './storage.js';
import { SessionLockTimeoutError, withSessionLock } from './lock.js';
import { captureConsentActive, queuedItemProjectAllowsCapture } from './capture.js';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const MAX_CAPTURE_QUEUE_ITEMS = 50;
export const MAX_CAPTURE_QUEUE_BYTES = 10 * 1024 * 1024;
export const MAX_CAPTURE_ATTEMPTS = 8;
const BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 32_000, 32_000];

/** The API's code for a workspace holding its maximum of unprocessed digests. */
export const DIGEST_CAP_ERROR_CODE = 'pending_digest_cap_reached';
/**
 * How long a digest waits after the workspace refused it for its pending
 * cap. The cap clears only when an agent processes digests, which seconds of
 * backoff never saw: through 0.1.37 every item spent its 8 attempts within
 * about two minutes and ended `failed` (2026-10-15). A refusal for the cap
 * spends no attempt; local retention still drops an item after 7 days.
 */
export const DIGEST_CAP_RETRY_MS = 30 * 60 * 1000;

/**
 * After the fast schedule above, an automatic item that keeps meeting
 * transport errors, 429, or 5xx keeps retrying on this slower schedule instead
 * of ending `failed`: through 0.1.38 a two-minute outage spent all 8 attempts
 * and the session slice was lost. Local retention still drops an item 7 days
 * after it was queued (`AUTOMATIC_RETRY_WINDOW_MS`).
 */
const OUTAGE_BACKOFF_MS = [5 * 60 * 1000, 15 * 60 * 1000, 30 * 60 * 1000];
/** The local queue retention (retention.ts): an automatic item retries no longer than this after it was queued. */
export const AUTOMATIC_RETRY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * When an automatic item that has spent `attempts` deliveries retries next, or
 * null once that would fall outside the retention window.
 */
export function automaticOutageRetryAt(attempts: number, createdAt: string, now = Date.now()): string | null {
  const step = Math.max(0, attempts - MAX_CAPTURE_ATTEMPTS);
  const delay = OUTAGE_BACKOFF_MS[Math.min(step, OUTAGE_BACKOFF_MS.length - 1)]!;
  const created = Date.parse(createdAt);
  const retryAt = now + delay;
  if (Number.isFinite(created) && retryAt > created + AUTOMATIC_RETRY_WINDOW_MS) return null;
  return new Date(retryAt).toISOString();
}

export function isDigestCapRefusal(status: number | null, code?: string): boolean {
  return status === 409 && code === DIGEST_CAP_ERROR_CODE;
}

export function classifyCaptureFailure(status: number | null, message?: string, code?: string): CaptureRetryClass {
  if (status === 401 || /unauthorized|invalid_token|auth_required/i.test(message ?? '')) {
    return 'auth_required';
  }
  if (status === 403 || /missing required MCP OAuth scope/i.test(message ?? '')) {
    return 'terminal';
  }
  // The workspace's pending-digest cap clears once an agent processes digests.
  if (isDigestCapRefusal(status, code)) {
    return 'retryable';
  }
  if (status === 400 || (status !== null && status >= 400 && status < 500 && status !== 429)) {
    return 'non_retryable';
  }
  if (status === 429 || (status !== null && status >= 500) || status === null) {
    return 'retryable';
  }
  return 'retryable';
}

/**
 * Why a `failed` item failed. 0.1.29+ flushes record `failureClass`; items failed
 * by older runtimes keep only `lastError` (content-free: an HTTP status or a fixed
 * message) and `attempts`, so the class is derived from those.
 */
export function queueItemFailureClass(item: QueueItemRecord): CaptureFailureClass | undefined {
  if (item.status !== 'failed') return undefined;
  if (item.failureClass) return item.failureClass;
  const lastError = item.lastError ?? '';
  // CompanionReauthRequiredError carries status 401 but no status in its message.
  if (/sign-in expired or was revoked/i.test(lastError)) return 'auth_required';
  const status = Number(lastError.match(/status (\d{3})/i)?.[1]) || null;
  const klass = classifyCaptureFailure(status, lastError);
  if (klass !== 'retryable') return klass;
  return item.attempts >= MAX_CAPTURE_ATTEMPTS ? 'retry_exhausted' : 'non_retryable';
}

/**
 * What {@link moveCaptureQueueToAuthorization} changed. `waiting`, `manual` and
 * `unsendable` count the undelivered, unfailed items bound to the new sign-in.
 */
export interface CaptureQueueMove {
  /** Items rebound to the new sign-in. */
  moved: number;
  /** Of those, items that had failed only because the sign-in expired or was revoked, now pending again. */
  requeued: number;
  /** Automatic items a lifecycle hook can send. */
  waiting: number;
  /** Manual items, sent only by `capture now`. */
  manual: number;
  /** Items the capture consent on file does not cover (off, paused, an earlier revision or another workspace). */
  unsendable: number;
}

/** How long a sign-in waits for the capture queue. Holders do short local file work. */
const SIGN_IN_QUEUE_LOCK_TIMEOUT_MS = 10_000;

/**
 * A re-login of the same account keeps its queued captures. Every sign-in has
 * its own authorization id, and delivery sends an item only under the one it
 * was queued with (a flush cancels a pending item of another authorization),
 * so the account's undelivered items move to the new sign-in. Only for the
 * same account: its queue is in that account's own directory, and a sign-in
 * that switches accounts resets capture instead (`commitCompanionCredentials`).
 *
 * Cancelled and delivered items stay as they are, so withdrawn work stays
 * withdrawn. An item another run is sending (live lease) changes sign-in only,
 * so a request the sign-in change cuts off is retried under the new one. An item
 * that failed only because the sign-in expired or was revoked is pending again
 * when it was queued under the current consent revision. Nothing else changes:
 * consent revision, capture workspace, project policy and grant are all checked
 * again before every send, and the server ignores a digest it already holds.
 *
 * `beforeMove` (a re-login stores its credentials there) and the move run under
 * one capture-queue lock, so no delivery can claim an item between the new
 * sign-in being stored and the queue belonging to it. A lock that stays busy
 * throws {@link SessionLockTimeoutError} before `beforeMove` runs.
 */
export async function moveCaptureQueueToAuthorization(options: {
  baseDir: string;
  authorizationId: string;
  timeoutMs?: number;
  beforeMove?: () => Promise<void>;
}): Promise<CaptureQueueMove> {
  const baseDir = resolveStateDir(options.baseDir);
  return withSessionLock('capture-queue', async () => {
    await options.beforeMove?.();
    let prefs: PreferencesRecord | null = null;
    try {
      prefs = readPreferences(baseDir);
    } catch {
      // Unreadable settings still rebind the queue; nothing is requeued on their word.
    }
    const move: CaptureQueueMove = { moved: 0, requeued: 0, waiting: 0, manual: 0, unsendable: 0 };
    for (const item of listQueueItems(baseDir)) {
      if (item.status === 'delivered' || item.status === 'cancelled') continue;
      const currentConsent = prefs !== null && item.consentRevision === (prefs.consent.revision ?? 0);
      const requeue = currentConsent && queueItemFailureClass(item) === 'auth_required';
      let updated: QueueItemRecord | null = item;
      if (item.authorizationId !== options.authorizationId || requeue) {
        updated = updateQueueItem(item.digestId, {
          authorizationId: options.authorizationId,
          ...(requeue
            ? { status: 'pending', nextRetryAt: undefined, failureClass: undefined, lastError: undefined, lastErrorCode: undefined }
            : {}),
        }, baseDir);
        if (!updated) continue;
        move.moved += 1;
        if (requeue) move.requeued += 1;
      }
      // A `sending` item whose lease lapsed is retried by the flush as delivery unknown.
      if (updated.status === 'failed') continue;
      const manual = updated.captureTrigger === 'manual';
      if (!currentConsent || !captureConsentActive(prefs) || (!manual && updated.workspaceId !== prefs?.enabledWorkspaceId)) {
        move.unsendable += 1;
      } else if (manual) move.manual += 1;
      else move.waiting += 1;
    }
    if (move.moved > 0) logRuntimeEvent('info', 'capture_queue_moved_to_sign_in', { moved: move.moved, requeued: move.requeued }, baseDir);
    return move;
  }, { baseDir, timeoutMs: options.timeoutMs ?? SIGN_IN_QUEUE_LOCK_TIMEOUT_MS });
}

/**
 * Whether the store still holds the sign-in `authorizationId`. A read that fails
 * or finds no usable sign-in cannot say, so it answers no.
 */
async function isStoredSignIn(apiClient: ApiClient, authorizationId: string | undefined): Promise<boolean> {
  try {
    const stored = await apiClient.getEffectiveCredentials();
    return stored?.authType === 'oauth' && !stored.reauthRequired && stored.authorizationId === authorizationId;
  } catch {
    return false;
  }
}

/** Owner-only record of the last accepted delivery; queue pruning never removes it. */
export interface CaptureStatusRecord {
  version: 1;
  lastSuccessfulDeliveryAt: string;
}

export function getCaptureStatusPath(baseDir?: string): string {
  return path.join(resolveStateDir(baseDir), 'capture-status.json');
}

function validateCaptureStatusRecord(data: unknown): CaptureStatusRecord {
  const obj = data && typeof data === 'object' ? data as Record<string, unknown> : {};
  if (obj.version !== 1 || typeof obj.lastSuccessfulDeliveryAt !== 'string' ||
      !Number.isFinite(Date.parse(obj.lastSuccessfulDeliveryAt))) {
    throw new Error('Unsupported capture status record');
  }
  return { version: 1, lastSuccessfulDeliveryAt: obj.lastSuccessfulDeliveryAt };
}

/** The recorded last delivery, or null when none is recorded or the file is unusable. */
export function readCaptureStatus(baseDir?: string): CaptureStatusRecord | null {
  try {
    return readSafeJson(getCaptureStatusPath(baseDir), validateCaptureStatusRecord);
  } catch {
    return null;
  }
}

/**
 * Record an accepted delivery, keeping the later timestamp. Callers hold the
 * capture-queue lock. A failed write is logged and never fails the delivery.
 */
function recordCaptureDelivery(deliveredAt: string, baseDir?: string): void {
  try {
    const current = readCaptureStatus(baseDir);
    if (current && Date.parse(current.lastSuccessfulDeliveryAt) >= Date.parse(deliveredAt)) return;
    const record: CaptureStatusRecord = { version: 1, lastSuccessfulDeliveryAt: deliveredAt };
    writeAtomic0600(getCaptureStatusPath(baseDir), JSON.stringify(record, null, 2));
  } catch (error) {
    // The errno class only: messages name local paths.
    const errno = (error as NodeJS.ErrnoException | null)?.code;
    logRuntimeEvent('warn', 'capture_status_write_failed', { errno: typeof errno === 'string' ? errno : 'unknown' }, baseDir);
  }
}

export function nextRetryAt(attempts: number, now = Date.now(), jitterMs = Math.floor(Math.random() * 500)): string {
  const base = BACKOFF_MS[Math.min(Math.max(attempts, 1), BACKOFF_MS.length) - 1] ?? 32_000;
  return new Date(now + base + jitterMs).toISOString();
}

export function queueByteSize(baseDir?: string): number {
  const dir = getQueueDir(baseDir);
  if (!fs.existsSync(dir)) return 0;
  let total = 0;
  for (const entry of fs.readdirSync(dir)) {
    if (!entry.endsWith('.json')) continue;
    try {
      total += fs.statSync(path.join(dir, entry)).size;
    } catch {
      // ignore
    }
  }
  return total;
}

export function canEnqueueCapture(baseDir?: string): boolean {
  const items = listQueueItems(baseDir).filter((item) => item.status === 'pending' || item.status === 'sending' || item.status === 'delivery_unknown');
  if (items.length >= MAX_CAPTURE_QUEUE_ITEMS) return false;
  return queueByteSize(baseDir) < MAX_CAPTURE_QUEUE_BYTES;
}

export interface FlushCaptureOptions {
  apiClient: ApiClient;
  baseDir?: string;
  now?: number;
  signal?: AbortSignal;
  includeManual?: boolean;
  /** Current hook project policy. Omit only for an explicit manual flush. */
  allowAutomatic?: boolean;
  credentials?: StoredCredentials | null;
  digestId?: string;
  /** Limit the run to these items (with `digestId`, both filters apply). */
  digestIds?: readonly string[];
  /** Per-request deadline for one digest POST (default 5 s). */
  requestTimeoutMs?: number;
}

export interface FlushCaptureResult {
  sent: number;
  failed: number;
  skipped: number;
  unknown: number;
  /** Digest requests handed to the network, including a resend after a token refresh. */
  requests: number;
  /** Retry class of the last delivery the server or network refused in this run. */
  lastFailureClass?: CaptureRetryClass;
  /**
   * Another process held the capture-queue lock, so this run stopped without
   * claiming the remaining items. They stay queued for the next flush.
   */
  queueBusy?: boolean;
  /**
   * Deliveries whose local queue update failed after the request finished.
   * Their items keep an expiring lease and are retried; a repeat of a delivered
   * digest reuses its clientDigestId, which the server deduplicates.
   */
  bookkeepingErrors?: number;
  /**
   * Items held back because their workspace refused a digest for its pending
   * cap in this run (the refused one included). They spent no attempt and
   * wait `DIGEST_CAP_RETRY_MS`.
   */
  deferredForDigestCap?: number;
}

const CAPTURE_QUEUE_LOCK_TIMEOUT_MS = 250;
const DEFAULT_CAPTURE_REQUEST_TIMEOUT_MS = 5_000;
/** A delivery lease outlives its request by this much, so no other run takes the item over mid-request. */
const DELIVERY_LEASE_HEADROOM_MS = 5_000;

async function postDigest(
  apiClient: ApiClient,
  item: QueueItemRecord,
  signal: AbortSignal | undefined,
  beforeSend: () => boolean,
  timeoutMs: number
): Promise<{ ok: boolean; status: number | null; message?: string; code?: string }> {
  try {
    await apiClient.request(`/api/workspaces/${apiPathSegment(item.workspaceId)}/digests`, {
      method: 'POST',
      body: {
        clientDigestId: item.digestId,
        trigger: normalizeCaptureTrigger(item.captureTrigger),
        capturePolicyVersion: item.policyVersion,
        digestText: item.digestText.trim() || 'Session capture with no assistant summary.',
        source: 'mcp_tool',
      },
      signal,
      expectedAuthorizationId: item.authorizationId,
      beforeSend,
      timeoutMs,
    });
    return { ok: true, status: 200 };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const statusFromError =
      error && typeof error === 'object' && 'status' in error && typeof error.status === 'number'
        ? error.status
        : null;
    const statusMatch = message.match(/status (\d{3})/i);
    const status = statusFromError ?? (statusMatch ? Number(statusMatch[1]) : null);
    const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
      ? error.code
      : undefined;
    return { ok: false, status, message, code };
  }
}

const CONSENT_CHANGED = 'Capture consent or project policy changed before delivery';

export async function flushCaptureQueue(options: FlushCaptureOptions): Promise<FlushCaptureResult> {
  // Pin this run to one physical account namespace, including completion after
  // another process switches the active account.
  options = { ...options, baseDir: resolveStateDir(options.baseDir) };
  const result: FlushCaptureResult = { sent: 0, failed: 0, skipped: 0, unknown: 0, requests: 0 };
  const now = options.now ?? Date.now();
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_CAPTURE_REQUEST_TIMEOUT_MS;
  const items = listQueueItems(options.baseDir);
  const credentials = options.credentials === undefined
    ? await options.apiClient.getEffectiveCredentials()
    : options.credentials;
  const authorizationId = credentials?.authType === 'oauth' ? credentials.authorizationId : undefined;
  /** Workspace id → when its digests may be sent again, after a pending-cap refusal in this run. */
  const cappedWorkspaces = new Map<string, string>();

  // No usable sign-in to compare against: nothing is sent and nothing is
  // cancelled. A grant marked for re-login (refresh rejected, or a vault record
  // read without its other half, which a concurrent save can briefly cause)
  // and a read that found no record (the vault can return none when its
  // command fails or times out) must not count as "another authorization":
  // that would cancel every due item for good. Logout clears the queue itself,
  // and a new login under another grant still cancels the old items below.
  if (!credentials || (credentials.authType === 'oauth' && credentials.reauthRequired)) {
    result.skipped = items.length;
    logRuntimeEvent('info', 'capture_flush_no_usable_credentials', {
      reason: credentials ? credentials.reauthRequired?.reason ?? 'reauth_required' : 'no_credentials',
      items: items.length,
    }, options.baseDir);
    return result;
  }

  for (const item of items) {
    if (options.signal?.aborted) break;
    if (options.digestId && item.digestId !== options.digestId) continue;
    if (options.digestIds && !options.digestIds.includes(item.digestId)) continue;
    if (item.status === 'delivered' || item.status === 'cancelled' || item.status === 'failed') {
      result.skipped += 1;
      continue;
    }
    if (item.nextRetryAt && Date.parse(item.nextRetryAt) > now) {
      result.skipped += 1;
      continue;
    }
    if (!options.includeManual && item.captureTrigger === 'manual') {
      // Manual items are sent by `capture now`, not background hooks.
      continue;
    }

    const isAutomatic = item.captureTrigger !== 'manual';
    // Rechecked before the claim and again right before the request: the item's
    // own projects, not the starting hook's, decide whether it may leave.
    const consentStillMatches = (queued: QueueItemRecord) => {
      const prefs = readPreferences(options.baseDir);
      return prefs !== null && captureConsentActive(prefs) &&
        queued.consentRevision !== undefined && queued.consentRevision === (prefs.consent.revision ?? 0) &&
        (queued.captureTrigger === 'manual' || queued.workspaceId === prefs.enabledWorkspaceId) &&
        queuedItemProjectAllowsCapture(queued, queued.workspaceId);
    };
    if (isAutomatic && options.allowAutomatic !== true) {
      result.skipped += 1;
      continue;
    }

    const owner = randomUUID();
    let claimed: QueueItemRecord | null;
    // Status before this claim. A `sending` item whose lease expired was cut off
    // mid-request by an earlier run, so its outcome is unknown.
    let statusBeforeClaim: QueueItemRecord['status'] = item.status;
    let signInChanged = false as boolean;
    try {
      claimed = await withSessionLock('capture-queue', async () => {
        // Consent, cancellation and claiming all act on the current entry, not
        // the snapshot taken before loading credentials or sending another item.
        const current = readQueueItem(item.digestId, options.baseDir);
        if (!current || ['delivered', 'cancelled', 'failed'].includes(current.status) ||
            (current.deliveryLease && Date.parse(current.deliveryLease.expiresAt) > Date.now()) ||
            (current.nextRetryAt && Date.parse(current.nextRetryAt) > now) ||
            options.signal?.aborted) return null;
        const consentMatches = consentStillMatches(current);
        if (current.captureTrigger !== 'manual' && !consentMatches) {
          if (current.status === 'pending') {
            updateQueueItem(current.digestId, { status: 'cancelled', lastError: CONSENT_CHANGED, deliveryLease: undefined }, options.baseDir);
          }
          return null;
        }
        if (!authorizationId || current.authorizationId !== authorizationId) {
          // Only cancel unsent pending items when signed in under a different OAuth
          // grant; preserve delivery_unknown/in-flight ambiguity and do not cancel
          // OAuth queue items when running with a non-OAuth service credential.
          if (credentials.authType === 'oauth' && current.status === 'pending') {
            // A sign-in since this run read its credentials takes the queue with it
            // (moveCaptureQueueToAuthorization), so only the sign-in stored now may
            // call an item another's.
            if (!(await isStoredSignIn(options.apiClient, authorizationId))) {
              signInChanged = true;
              return null;
            }
            updateQueueItem(current.digestId, { status: 'cancelled', lastError: 'Capture item belongs to a different or unknown authorization',
              deliveryLease: undefined }, options.baseDir);
          }
          return null;
        }
        if (!consentMatches || !credentials.scopes?.includes('digests:write') ||
            !credentials.workspaces?.includes(current.workspaceId)) return null;
        const capRetryAt = cappedWorkspaces.get(current.workspaceId);
        if (capRetryAt) {
          // This workspace refused another digest for the pending cap in this run.
          if (current.status === 'pending' || current.status === 'delivery_unknown') {
            updateQueueItem(current.digestId, { nextRetryAt: capRetryAt, lastErrorCode: DIGEST_CAP_ERROR_CODE }, options.baseDir);
            result.deferredForDigestCap = (result.deferredForDigestCap ?? 0) + 1;
          }
          return null;
        }
        statusBeforeClaim = current.status === 'sending' ? 'delivery_unknown' : current.status;
        return updateQueueItem(item.digestId, { status: 'sending', deliveryLease: { owner,
          expiresAt: new Date(Date.now() + requestTimeoutMs + DELIVERY_LEASE_HEADROOM_MS).toISOString() } }, options.baseDir);
      }, { baseDir: options.baseDir, timeoutMs: CAPTURE_QUEUE_LOCK_TIMEOUT_MS });
    } catch (error) {
      if (!(error instanceof SessionLockTimeoutError)) throw error;
      // Another flush owns the queue right now; it will deliver or reschedule these items.
      result.queueBusy = true;
      logRuntimeEvent('info', 'capture_flush_queue_busy', { digestId: item.digestId, waitedMs: error.waitedMs }, options.baseDir);
      break;
    }
    if (signInChanged) {
      // The next run reads the new sign-in.
      logRuntimeEvent('info', 'capture_flush_sign_in_changed', { digestId: item.digestId }, options.baseDir);
      break;
    }
    if (!claimed) { result.skipped += 1; continue; }
    // Local bookkeeping after the request. A failure here must not turn the
    // delivery outcome into an error: the lease expires and the item is retried.
    let handedToNetwork = false as boolean;
    let consentWithdrawn = false as boolean;
    const finish = async (updates: Parameters<typeof updateQueueItem>[1]): Promise<void> => {
      try {
        await withSessionLock('capture-queue', () => {
          // The server accepted the digest even if another run took this item over since.
          if (updates.status === 'delivered' && updates.deliveredAt) recordCaptureDelivery(updates.deliveredAt, options.baseDir);
          getQueueDir(options.baseDir, true);
          const current = readQueueItem(item.digestId, options.baseDir);
          if (current?.status !== 'sending' || current.deliveryLease?.owner !== owner) return;
          // A same-account re-login may have moved this in-flight item to the new sign-in. Keep a
          // delivered outcome (the server accepted it), but never write the replaced sign-in's
          // failure class, error, attempt count, or backoff onto the moved item.
          if (updates.status !== 'delivered' && current.authorizationId !== authorizationId) {
            updates = isAutomatic && !consentStillMatches(current)
              ? (statusBeforeClaim === 'delivery_unknown'
                ? { status: 'delivery_unknown' }
                : { status: 'cancelled', lastError: CONSENT_CHANGED, lastErrorCode: undefined, nextRetryAt: undefined })
              : { status: handedToNetwork ? 'delivery_unknown' : statusBeforeClaim, nextRetryAt: undefined };
          } else if (isAutomatic && (updates.status === 'pending' || updates.status === 'failed') && !consentStillMatches(current)) {
            updates = statusBeforeClaim === 'delivery_unknown'
              ? { ...updates, status: 'delivery_unknown' }
              : { ...updates, status: 'cancelled', lastError: CONSENT_CHANGED, lastErrorCode: undefined, nextRetryAt: undefined };
          }
          updateQueueItem(item.digestId, { ...updates, deliveryLease: undefined }, options.baseDir);
        }, { baseDir: options.baseDir, timeoutMs: CAPTURE_QUEUE_LOCK_TIMEOUT_MS });
      } catch (error) {
        result.bookkeepingErrors = (result.bookkeepingErrors ?? 0) + 1;
        // The errno or error class only: filesystem messages name local paths.
        const errno = (error as NodeJS.ErrnoException | null)?.code;
        logRuntimeEvent('warn', 'capture_flush_bookkeeping_failed', {
          digestId: item.digestId,
          status: updates.status,
          error: typeof errno === 'string' ? errno : error instanceof Error ? error.name : 'unknown',
        }, options.baseDir);
      }
    };
    const response = await postDigest(options.apiClient, claimed, options.signal, () => {
      if (!consentStillMatches(claimed)) {
        consentWithdrawn = true;
        return false;
      }
      result.requests += 1;
      handedToNetwork = true;
      return true;
    }, requestTimeoutMs);
    if (response.ok) {
      await finish({ status: 'delivered', deliveredAt: new Date().toISOString(), lastError: undefined, lastErrorCode: undefined, nextRetryAt: undefined });
      result.sent += 1;
      continue;
    }

    if (isAutomatic && consentWithdrawn) {
      await finish(statusBeforeClaim === 'delivery_unknown'
        ? { status: 'delivery_unknown' }
        : { status: 'cancelled', lastError: CONSENT_CHANGED, lastErrorCode: undefined, nextRetryAt: undefined });
      result.skipped += 1;
      continue;
    }

    // The caller's own deadline (a hook budget or the background run ending) is
    // not a delivery failure: it spends no attempt. An item that was never sent
    // keeps its earlier status; a sent one may have reached the server.
    if (response.status === null && options.signal?.aborted) {
      await finish({ status: handedToNetwork ? 'delivery_unknown' : statusBeforeClaim });
      if (handedToNetwork) result.unknown += 1;
      else result.skipped += 1;
      break;
    }

    // The server already holds a digest with this id from another authorization.
    // The id hashes this sign-in's own session slice (`sessionSliceDigestId`),
    // so when an earlier attempt of ours may have reached the server, the held
    // digest is this one, stored before the grant's authorization id changed:
    // it is delivered, not failed. On a first attempt it is a real collision.
    if (response.status === 409 && response.code === 'digest_id_conflict' &&
        (statusBeforeClaim === 'delivery_unknown' || claimed.attempts > 0)) {
      await finish({ status: 'delivered', deliveredAt: new Date().toISOString(), lastError: undefined, lastErrorCode: undefined, nextRetryAt: undefined });
      logRuntimeEvent('info', 'capture_already_held', { digestId: claimed.digestId, code: response.code }, options.baseDir);
      result.sent += 1;
      continue;
    }

    const klass = classifyCaptureFailure(response.status, response.message, response.code);
    result.lastFailureClass = klass;

    // The workspace holds its maximum of unprocessed digests and stored nothing.
    // That clears only when an agent processes digests, so the item waits
    // without spending an attempt, and so does the rest of that workspace's queue.
    if (isDigestCapRefusal(response.status, response.code)) {
      const retryAt = new Date((options.now ?? Date.now()) + DIGEST_CAP_RETRY_MS).toISOString();
      cappedWorkspaces.set(claimed.workspaceId, retryAt);
      await finish({
        status: statusBeforeClaim === 'delivery_unknown' ? 'delivery_unknown' : 'pending',
        nextRetryAt: retryAt,
        lastError: response.message,
        lastErrorCode: DIGEST_CAP_ERROR_CODE,
      });
      logRuntimeEvent('warn', 'capture_digest_cap_reached', { digestId: claimed.digestId }, options.baseDir);
      result.deferredForDigestCap = (result.deferredForDigestCap ?? 0) + 1;
      result.failed += 1;
      continue;
    }

    if (klass === 'auth_required' || klass === 'terminal' || klass === 'non_retryable') {
      await finish({ status: 'failed', failureClass: klass, lastError: response.message ?? 'non-retryable capture failure',
        lastErrorCode: response.code, attempts: claimed.attempts + 1 });
      result.failed += 1;
      continue;
    }

    const attempts = claimed.attempts + 1;
    const endedAt = options.now ?? Date.now();
    // Automatic items outlast an outage on the slow schedule; a manual one is
    // the user's to resend with `capture now`.
    const outageRetryAt = attempts >= MAX_CAPTURE_ATTEMPTS && isAutomatic
      ? automaticOutageRetryAt(attempts, claimed.createdAt, endedAt)
      : undefined;
    if (attempts >= MAX_CAPTURE_ATTEMPTS && !outageRetryAt) {
      await finish({ status: 'failed', failureClass: 'retry_exhausted', attempts, lastError: response.message ?? 'retry limit reached',
        lastErrorCode: response.code });
      result.failed += 1;
      continue;
    }

    // Only a request that reached the network can have an unknown outcome.
    const unknown = response.status === null && handedToNetwork;
    await finish({
        status: unknown ? 'delivery_unknown' : 'pending',
        attempts,
        // Back off from when this attempt ended: a slow request must not leave the retry already due.
        nextRetryAt: outageRetryAt ?? nextRetryAt(attempts, endedAt),
        lastError: response.message,
        lastErrorCode: response.code,
      });
    if (unknown) result.unknown += 1;
    else result.failed += 1;
  }

  logRuntimeEvent(
    'info',
    'capture_flush',
    { ...result },
    options.baseDir
  );
  return result;
}
