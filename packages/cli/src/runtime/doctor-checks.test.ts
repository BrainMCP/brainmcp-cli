import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { QueueItemRecord } from '../lib/cli-contracts.js';
import { captureQueueItemCause, checkConsentPreferences, checkCredentialHealth, checkQueueStatus } from './doctor-checks.js';
import { DIGEST_CAP_ERROR_CODE, MAX_CAPTURE_ATTEMPTS } from './flush.js';
import { enqueueCaptureItem, updateQueueItem } from './queue.js';

const workspaceId = '10000000-0000-4000-8000-000000000003';

it('diagnoses unsafe credential files without following links', { skip: process.platform === 'win32' }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-doctor-file-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, 'credentials.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, authType: 'service',
    serviceToken: 'test-credential-do-not-print', updatedAt: new Date().toISOString() }), { mode: 0o600 });
  assert.equal((await checkCredentialHealth(home)).passed, true);
  fs.chmodSync(file, 0o644);
  const loose = await checkCredentialHealth(home);
  assert.equal(loose.passed, false);
  assert.match(loose.detail, /must be 600/);
  assert.match(loose.repairGuidance ?? '', /chmod 600/);
  assert.doesNotMatch(JSON.stringify(loose), /test-credential-do-not-print/);

  const target = path.join(home, 'other.json');
  fs.renameSync(file, target);
  fs.chmodSync(target, 0o600);
  fs.symlinkSync(target, file);
  const linked = await checkCredentialHealth(home);
  assert.equal(linked.passed, false);
  assert.match(linked.detail, /symbolic link/);
  fs.unlinkSync(target);
  const dangling = await checkCredentialHealth(home);
  assert.equal(dangling.passed, false);
  assert.match(dangling.detail, /symbolic link/);

  fs.unlinkSync(file);
  const marker = path.join(home, 'credentials.backend.json');
  fs.symlinkSync(path.join(home, 'missing-marker.json'), marker);
  const danglingMarker = await checkCredentialHealth(home);
  assert.equal(danglingMarker.passed, false);
  assert.match(danglingMarker.detail, /marker unreadable|symbolic link/);

  const prefs = path.join(home, 'preferences.json');
  fs.symlinkSync(path.join(home, 'missing-prefs.json'), prefs);
  const danglingPrefs = checkConsentPreferences(home);
  assert.equal(danglingPrefs.passed, false);
  assert.match(danglingPrefs.detail, /symbolic link/);
});

function item(overrides: Partial<QueueItemRecord>): QueueItemRecord {
  return { version: 1, digestId: 'd', workspaceId, captureTrigger: 'session_end', policyVersion: '2026-10-18.capture-v2',
    digestText: 'summary', status: 'pending', attempts: 0, createdAt: '2026-10-15T00:00:00.000Z',
    updatedAt: '2026-10-15T00:00:00.000Z', ...overrides } as QueueItemRecord;
}

describe('doctor capture queue causes', () => {
  it('names why an undelivered item is stuck, including items failed by older runtimes', () => {
    const legacyCapMessage = 'Workspace has reached the pending session digest cap (100).';
    const cases: Array<[Partial<QueueItemRecord>, ReturnType<typeof captureQueueItemCause>]> = [
      [{ status: 'pending' }, undefined],
      [{ status: 'delivered' }, undefined],
      [{ status: 'pending', lastErrorCode: DIGEST_CAP_ERROR_CODE }, 'digest_cap'],
      // Through 0.1.37 a capped item spent its attempts and failed, keeping only the API message.
      [{ status: 'failed', failureClass: 'retry_exhausted', attempts: MAX_CAPTURE_ATTEMPTS, lastError: legacyCapMessage }, 'digest_cap'],
      [{ status: 'failed', failureClass: 'auth_required' }, 'auth_required'],
      [{ status: 'failed', failureClass: 'terminal' }, 'terminal'],
      [{ status: 'failed', lastError: 'API request failed (status 400)' }, 'non_retryable'],
      [{ status: 'failed', failureClass: 'retry_exhausted', attempts: MAX_CAPTURE_ATTEMPTS }, 'retry_exhausted'],
      [{ status: 'delivery_unknown' }, 'delivery_unknown'],
    ];
    for (const [overrides, cause] of cases) assert.equal(captureQueueItemCause(item(overrides)), cause, JSON.stringify(overrides));
  });

  it('fails the check while digests wait out the workspace cap and says what clears it', (t) => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-doctor-queue-'));
    t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));
    const enqueue = (digestId: string) => enqueueCaptureItem({ digestId, workspaceId, captureTrigger: 'session_end',
      policyVersion: '2026-10-18.capture-v2', digestText: 'summary' }, baseDir);

    enqueue('queued');
    assert.deepEqual(
      { passed: checkQueueStatus(baseDir).passed, detail: checkQueueStatus(baseDir).detail },
      { passed: true, detail: '1 pending, 0 failed out of 1 total' }
    );

    for (const id of ['capped-1', 'capped-2']) {
      enqueue(id);
      updateQueueItem(id, { lastErrorCode: DIGEST_CAP_ERROR_CODE, nextRetryAt: new Date(Date.now() + 60_000).toISOString() }, baseDir);
    }
    const capped = checkQueueStatus(baseDir);
    assert.equal(capped.passed, false);
    assert.match(capped.detail, /^3 pending, 0 failed out of 3 total; 2 × workspace pending-digest cap reached \(pending_digest_cap_reached\): .*brain_digest_pending/);
    assert.match(capped.repairGuidance ?? '', /process the workspace's pending digests/);

    enqueue('denied');
    updateQueueItem('denied', { status: 'failed', failureClass: 'terminal' }, baseDir);
    const mixed = checkQueueStatus(baseDir);
    assert.match(mixed.detail, /; 1 × permission or scope denied: .*digests:write/);
    assert.doesNotMatch(mixed.repairGuidance ?? '', /purge-local/);
    assert.match(mixed.repairGuidance ?? '', /Fix the causes listed above/);
  });

  it('does not count delivery_unknown as failed and never steers to purge-local (C3)', (t) => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-doctor-unknown-'));
    t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));
    const enqueue = (digestId: string) => enqueueCaptureItem({ digestId, workspaceId, captureTrigger: 'session_end',
      policyVersion: '2026-10-18.capture-v2', digestText: 'summary' }, baseDir);
    enqueue('unknown');
    updateQueueItem('unknown', { status: 'delivery_unknown' }, baseDir);
    const unknown = checkQueueStatus(baseDir);
    assert.equal(unknown.passed, true);
    assert.match(unknown.detail, /^0 pending, 1 delivery unknown \(retried\), 0 failed out of 1 total/);
    assert.equal(unknown.repairGuidance, undefined);

    enqueue('exhausted');
    updateQueueItem('exhausted', { status: 'failed', failureClass: 'retry_exhausted', attempts: MAX_CAPTURE_ATTEMPTS }, baseDir);
    const exhausted = checkQueueStatus(baseDir);
    assert.equal(exhausted.passed, false);
    assert.match(exhausted.detail, /1 failed out of 2 total/);
    assert.match(exhausted.repairGuidance ?? '', /brainmcp capture now/);
    assert.doesNotMatch(`${exhausted.detail} ${exhausted.repairGuidance}`, /purge-local/);
  });
});
