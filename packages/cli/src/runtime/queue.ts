import fs from 'node:fs';
import path from 'node:path';
import {
  QUEUE_SCHEMA_VERSION,
  type QueueItemRecord,
  validateQueueItemRecord,
} from '../lib/cli-contracts.js';
import {
  ensureDirectory0700,
  writeAtomic0600,
  readSafeJson,
  assertNotSymlink,
  resolveStateDir,
} from './storage.js';

export function getQueueDir(baseDir?: string, create = false): string {
  const queueDir = path.join(resolveStateDir(baseDir), 'queue');
  if (create) ensureDirectory0700(queueDir);
  return queueDir;
}

export function getQueueItemPath(digestId: string, baseDir?: string, create = false): string {
  const queueDir = getQueueDir(baseDir, create);
  const safeId = digestId.replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.join(queueDir, `${safeId}.json`);
}

export function readQueueItem(digestId: string, baseDir?: string): QueueItemRecord | null {
  const filePath = getQueueItemPath(digestId, baseDir, false);
  try {
    const item = readSafeJson<QueueItemRecord>(filePath, validateQueueItemRecord);
    return item?.digestId === digestId ? item : null;
  } catch {
    // A damaged entry is skipped here just as it is in listQueueItems.
    return null;
  }
}

export function enqueueCaptureItem(
  item: Omit<QueueItemRecord, 'version' | 'createdAt' | 'updatedAt' | 'attempts' | 'status'>,
  baseDir?: string
): QueueItemRecord {
  const now = new Date().toISOString();
  const record: QueueItemRecord = {
    version: QUEUE_SCHEMA_VERSION,
    digestId: item.digestId,
    workspaceId: item.workspaceId,
    captureTrigger: item.captureTrigger,
    policyVersion: item.policyVersion,
    digestText: item.digestText,
    authorizationId: item.authorizationId,
    consentRevision: item.consentRevision,
    ...(item.projectRoots ? { projectRoots: item.projectRoots } : {}),
    ...(item.promptRoots ? { promptRoots: item.promptRoots } : {}),
    ...(item.contentRootsComplete ? { contentRootsComplete: true } : {}),
    status: 'pending',
    attempts: 0,
    createdAt: now,
    updatedAt: now,
  };

  const filePath = getQueueItemPath(record.digestId, baseDir, true);
  writeAtomic0600(filePath, JSON.stringify(record, null, 2));
  return record;
}

export function listQueueItems(baseDir?: string): QueueItemRecord[] {
  const queueDir = getQueueDir(baseDir, false);
  if (!fs.existsSync(queueDir)) return [];
  const entries = fs.readdirSync(queueDir);
  const items: QueueItemRecord[] = [];

  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;
    const filePath = path.join(queueDir, entry);
    try {
      assertNotSymlink(filePath);
      const item = readSafeJson<QueueItemRecord>(filePath, validateQueueItemRecord);
      if (item) {
        items.push(item);
      }
    } catch {
      // Corrupted items skipped in listing
    }
  }

  // Sort by createdAt ascending
  return items.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export function updateQueueItem(
  digestId: string,
  updates: Partial<
    Pick<QueueItemRecord, 'status' | 'attempts' | 'nextRetryAt' | 'lastError' | 'lastErrorCode' | 'deliveredAt' | 'deliveryLease' | 'failureClass' | 'consentRevision' | 'authorizationId'>
  >,
  baseDir?: string
): QueueItemRecord | null {
  const filePath = getQueueItemPath(digestId, baseDir, true);
  const existing = readSafeJson<QueueItemRecord>(filePath, validateQueueItemRecord);
  if (!existing) {
    return null;
  }

  const updated: QueueItemRecord = {
    ...existing,
    ...updates,
    updatedAt: new Date().toISOString(),
  };

  writeAtomic0600(filePath, JSON.stringify(updated, null, 2));
  return updated;
}

export function removeQueueItem(digestId: string, baseDir?: string): boolean {
  const filePath = getQueueItemPath(digestId, baseDir, false);
  if (fs.existsSync(filePath)) {
    assertNotSymlink(filePath);
    fs.unlinkSync(filePath);
    return true;
  }
  return false;
}
