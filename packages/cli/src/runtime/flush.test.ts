import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ApiClient } from '../lib/api-client.js';
import { MemoryCredentialStore } from '../lib/credentials.js';
import { disableCapture, enableCapture } from './capture.js';
import { enqueueCaptureItem, listQueueItems, updateQueueItem } from './queue.js';
import { acquireSessionLock } from './lock.js';
import {
  AUTOMATIC_RETRY_WINDOW_MS,
  automaticOutageRetryAt,
  classifyCaptureFailure,
  DIGEST_CAP_ERROR_CODE,
  DIGEST_CAP_RETRY_MS,
  flushCaptureQueue,
  getCaptureStatusPath,
  MAX_CAPTURE_ATTEMPTS,
  nextRetryAt,
  queueItemFailureClass,
  readCaptureStatus,
} from './flush.js';
import { readPreferences, writeAtomic0600 } from './storage.js';
import type { QueueItemRecord } from '../lib/cli-contracts.js';
import type { StoredCredentials } from '../lib/credentials.js';
import { RequestDeadlineError } from '../lib/http.js';

const workspaceId = '10000000-0000-4000-8000-000000000001';

async function preCompactFixture(t: { after: (fn: () => void) => void }, fetchFn: typeof fetch, digestText = 'bounded summary') {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-flush-'));
  t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));
  enableCapture({ baseDir, workspaceId });
  enqueueCaptureItem({ digestId: 'pre-compact', workspaceId, authorizationId: 'fixture-grant', consentRevision: 1,
    captureTrigger: 'pre_compact', policyVersion: '2026-10-18.capture-v2', digestText, projectRoots: [baseDir] }, baseDir);
  const store = new MemoryCredentialStore();
  await store.set({ version: 1, authType: 'oauth', userId: 'account-a', accessToken: 'fixture-token',
    authorizationId: 'fixture-grant', scopes: ['graph:read', 'digests:write'], workspaces: [workspaceId],
    updatedAt: new Date().toISOString() });
  return { baseDir, apiClient: new ApiClient({ store, fetchFn, apiUrl: 'https://fixture.invalid' }) };
}

describe('Capture flush retry policy (AHI-078)', () => {
  it('cannot cancel a delivery recorded while another flusher was loading credentials', async (t) => {
    for (const consentWithdrawn of [true, false]) {
      const { baseDir, apiClient } = await preCompactFixture(t, async () => Response.json({ ok: true }));
      const active = (await apiClient.getEffectiveCredentials())!;
      const { promise: signedIn, resolve: releaseCredentials } = Promise.withResolvers<StoredCredentials>();
      const staleClient = new ApiClient({ store: new MemoryCredentialStore(), fetchFn: async () => assert.fail('the stale flush must not send') });
      t.mock.method(staleClient, 'getEffectiveCredentials', () => signedIn);
      const stale = flushCaptureQueue({ apiClient: staleClient, baseDir, allowAutomatic: true });
      try {
        assert.equal((await flushCaptureQueue({ apiClient, baseDir, allowAutomatic: true })).sent, 1);
        if (consentWithdrawn) await disableCapture({ baseDir });
      } finally {
        releaseCredentials(consentWithdrawn ? active : { ...active, authorizationId: 'different-grant' });
      }
      assert.equal((await stale).sent, 0);
      assert.equal(listQueueItems(baseDir)[0]?.status, 'delivered');
    }
  });

  it('persists the opt-out while the queue is held and leaves a newly delivered item alone', async (t) => {
    const { baseDir } = await preCompactFixture(t, async () => assert.fail('no delivery should run'));
    const lock = await acquireSessionLock('capture-queue', { baseDir });
    try {
      const disabling = disableCapture({ baseDir });
      assert.equal(readPreferences(baseDir)?.consent.captureEnabled, false);
      assert.equal(listQueueItems(baseDir)[0]?.status, 'pending');
      updateQueueItem('pre-compact', { status: 'delivered', deliveredAt: new Date().toISOString() }, baseDir);
      lock.release();
      await disabling;
      assert.equal(listQueueItems(baseDir)[0]?.status, 'delivered');
    } finally {
      lock.release();
    }
  });

  it('cancels an unsent claim when opt-out happens during the request credential read', async (t) => {
    const { baseDir, apiClient } = await preCompactFixture(t, async () => assert.fail('withdrawn capture reached the network'));
    const credentials = (await apiClient.getEffectiveCredentials())!;
    t.mock.method(apiClient, 'getEffectiveCredentials', async () => {
      assert.equal(listQueueItems(baseDir)[0]?.status, 'sending');
      await disableCapture({ baseDir });
      return credentials;
    });
    const result = await flushCaptureQueue({ apiClient, baseDir, allowAutomatic: true, credentials });
    const [item] = listQueueItems(baseDir);
    assert.equal(result.requests, 0);
    assert.equal(item?.status, 'cancelled');
    assert.equal(item?.deliveryLease, undefined);
    assert.equal(item?.attempts, 0);
  });

  it('still sends a queued item after the same capture enable runs again', async (t) => {
    let requests = 0;
    const { baseDir, apiClient } = await preCompactFixture(t, async () => {
      requests += 1;
      return Response.json({ ok: true });
    });
    enableCapture({ baseDir, workspaceId });
    const result = await flushCaptureQueue({ apiClient, baseDir, allowAutomatic: true });
    assert.equal(result.sent, 1);
    assert.equal(requests, 1);
  });

  it('cancels a queued item when capture enable changes what was consented to', async (t) => {
    let requests = 0;
    const { baseDir, apiClient } = await preCompactFixture(t, async () => {
      requests += 1;
      return Response.json({ ok: true });
    });
    enableCapture({ baseDir, workspaceId, includePrompts: true });
    const result = await flushCaptureQueue({ apiClient, baseDir, allowAutomatic: true });
    assert.equal(result.sent, 0);
    assert.equal(requests, 0);
    assert.equal(listQueueItems(baseDir)[0]?.status, 'cancelled');
  });

  it('sends pre_compact items with the digest API trigger spelling', async (t) => {
    const bodies: Array<{ trigger?: string }> = [];
    const { baseDir, apiClient } = await preCompactFixture(t, async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ ok: true });
    });
    const result = await flushCaptureQueue({ apiClient, baseDir, allowAutomatic: true });
    assert.equal(result.sent, 1);
    assert.equal(result.lastFailureClass, undefined);
    assert.equal(bodies[0]?.trigger, 'precompact');
  });

  it('re-reads the item\'s own project policy before sending: a later opt-out cancels it', async (t) => {
    let requests = 0;
    const { baseDir, apiClient } = await preCompactFixture(t, async () => {
      requests += 1;
      return Response.json({ ok: true });
    });
    // The project opts out after the slice was queued; the flush was started by
    // another project's hook, so `allowAutomatic` alone would have sent it.
    fs.writeFileSync(path.join(baseDir, '.brainmcp.json'), JSON.stringify({ captureEnabled: false }));
    const result = await flushCaptureQueue({ apiClient, baseDir, allowAutomatic: true });
    assert.equal(result.sent, 0);
    assert.equal(requests, 0);
    const [item] = listQueueItems(baseDir);
    assert.equal(item?.status, 'cancelled');
  });

  it('refuses a retry whose project now binds another workspace', async (t) => {
    let requests = 0;
    const { baseDir, apiClient } = await preCompactFixture(t, async () => {
      requests += 1;
      return Response.json({ ok: true });
    });
    fs.writeFileSync(path.join(baseDir, '.brainmcp.json'),
      JSON.stringify({ workspaceId: '10000000-0000-4000-8000-0000000000ff' }));
    const result = await flushCaptureQueue({ apiClient, baseDir, allowAutomatic: true });
    assert.equal(result.sent, 0);
    assert.equal(requests, 0);
  });

  it('cancels a prompt-bearing item whose project withdrew prompts after queueing, on the first send and on retries', async (t) => {
    let requests = 0;
    const { baseDir, apiClient } = await preCompactFixture(t, async () => {
      requests += 1;
      return Response.json({ ok: true });
    }, JSON.stringify({ clientDigestId: 'pre-compact', trigger: 'pre_compact', workspaceId,
      summary: 'bounded summary', prompts: ['synthetic prompt text'] }));
    fs.writeFileSync(path.join(baseDir, '.brainmcp.json'), JSON.stringify({ workspaceId, includePrompts: false }));
    const result = await flushCaptureQueue({ apiClient, baseDir, allowAutomatic: true });
    assert.equal(result.sent, 0);
    assert.equal(requests, 0);
    assert.equal(listQueueItems(baseDir)[0]?.status, 'cancelled');

    // A retry (an earlier attempt failed) is held to the same rule.
    updateQueueItem('pre-compact', { status: 'pending', attempts: 2, nextRetryAt: undefined }, baseDir);
    fs.writeFileSync(path.join(baseDir, '.brainmcp.json'), JSON.stringify({ workspaceId, consent: { includePrompts: false } }));
    await flushCaptureQueue({ apiClient, baseDir, allowAutomatic: true });
    assert.equal(requests, 0);
    assert.equal(listQueueItems(baseDir)[0]?.status, 'cancelled');
  });

  it('still sends a prompt-free item when its project withdraws prompts', async (t) => {
    let requests = 0;
    const { baseDir, apiClient } = await preCompactFixture(t, async () => {
      requests += 1;
      return Response.json({ ok: true });
    }, JSON.stringify({ clientDigestId: 'pre-compact', trigger: 'pre_compact', workspaceId, summary: 'bounded summary' }));
    fs.writeFileSync(path.join(baseDir, '.brainmcp.json'), JSON.stringify({ workspaceId, includePrompts: false }));
    const result = await flushCaptureQueue({ apiClient, baseDir, allowAutomatic: true });
    assert.equal(result.sent, 1);
    assert.equal(requests, 1);
  });

  it('stops a prompt-bearing item before the request when prompts are withdrawn while it is claimed', async (t) => {
    let requests = 0;
    const { baseDir, apiClient } = await preCompactFixture(t, async () => {
      requests += 1;
      return Response.json({ ok: true });
    }, JSON.stringify({ clientDigestId: 'pre-compact', trigger: 'pre_compact', workspaceId, prompts: ['synthetic prompt text'] }));
    const originalRequest = apiClient.request.bind(apiClient);
    apiClient.request = (async (...args: Parameters<typeof apiClient.request>) => {
      fs.writeFileSync(path.join(baseDir, '.brainmcp.json'), JSON.stringify({ workspaceId, includePrompts: false }));
      return originalRequest(...args);
    }) as typeof apiClient.request;
    const result = await flushCaptureQueue({ apiClient, baseDir, allowAutomatic: true });
    assert.equal(result.sent, 0);
    assert.equal(requests, 0);
  });

  it('stops before the request when the project opts out while the item is claimed', async (t) => {
    let requests = 0;
    const { baseDir, apiClient } = await preCompactFixture(t, async () => {
      requests += 1;
      return Response.json({ ok: true });
    });
    // The opt-out lands between the claim and the send: beforeSend re-reads it.
    const originalRequest = apiClient.request.bind(apiClient);
    apiClient.request = (async (...args: Parameters<typeof apiClient.request>) => {
      fs.writeFileSync(path.join(baseDir, '.brainmcp.json'), JSON.stringify({ capture: false }));
      return originalRequest(...args);
    }) as typeof apiClient.request;
    const result = await flushCaptureQueue({ apiClient, baseDir, allowAutomatic: true });
    assert.equal(result.sent, 0);
    assert.equal(requests, 0);
  });

  it('does not send an automatic item queued without a project (before 0.1.38), whose policy cannot be rechecked', async (t) => {
    let requests = 0;
    const { baseDir, apiClient } = await preCompactFixture(t, async () => {
      requests += 1;
      return Response.json({ ok: true });
    });
    const file = path.join(baseDir, 'queue', 'pre-compact.json');
    const { projectRoots: _roots, ...legacy } = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify(legacy));
    const result = await flushCaptureQueue({ apiClient, baseDir, allowAutomatic: true });
    assert.equal(result.sent, 0);
    assert.equal(requests, 0);
    assert.equal(listQueueItems(baseDir)[0]?.status, 'cancelled');
  });

  it('does not send an automatic Grok Build item from the preview that recorded only the capture point\'s folders', async (t) => {
    let requests = 0;
    const digest = (host: string) => JSON.stringify({ clientDigestId: 'pre-compact', trigger: 'pre_compact', workspaceId, host, prompts: ['Plan the app migration'] });
    const { baseDir, apiClient } = await preCompactFixture(t, async () => {
      requests += 1;
      return Response.json({ ok: true });
    }, digest('grok-build'));
    // The same item from another host, and a Grok Build item from this runtime, which records every content folder.
    enqueueCaptureItem({ digestId: 'claude-code', workspaceId, authorizationId: 'fixture-grant', consentRevision: 1,
      captureTrigger: 'pre_compact', policyVersion: '2026-10-18.capture-v2', digestText: digest('claude-code'), projectRoots: [baseDir] }, baseDir);
    enqueueCaptureItem({ digestId: 'grok-complete', workspaceId, authorizationId: 'fixture-grant', consentRevision: 1,
      captureTrigger: 'session_end', policyVersion: '2026-10-18.capture-v2', digestText: digest('grok-build'), projectRoots: [baseDir],
      contentRootsComplete: true }, baseDir);
    const result = await flushCaptureQueue({ apiClient, baseDir, allowAutomatic: true });
    assert.equal(result.sent, 2);
    assert.equal(requests, 2);
    const status = Object.fromEntries(listQueueItems(baseDir).map((item) => [item.digestId, item.status]));
    assert.deepEqual(status, { 'claude-code': 'delivered', 'grok-complete': 'delivered', 'pre-compact': 'cancelled' });
  });

  it('never claims or resends an item whose status is outside the contract', async (t) => {
    let requests = 0;
    const { baseDir, apiClient } = await preCompactFixture(t, async () => {
      requests += 1;
      return Response.json({ ok: true });
    });
    const file = path.join(baseDir, 'queue', 'pre-compact.json');
    const corrupted = { ...JSON.parse(fs.readFileSync(file, 'utf8')), status: 'deliverd' };
    fs.writeFileSync(file, JSON.stringify(corrupted));
    assert.deepEqual(listQueueItems(baseDir), []);
    const result = await flushCaptureQueue({ apiClient, baseDir, allowAutomatic: true });
    assert.equal(result.sent, 0);
    assert.equal(requests, 0);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).status, 'deliverd');
  });

  it('reports the retry class of a refused delivery', async (t) => {
    const { baseDir, apiClient } = await preCompactFixture(t, async () => new Response(null, { status: 403 }));
    const result = await flushCaptureQueue({ apiClient, baseDir, allowAutomatic: true });
    assert.equal(result.sent, 0);
    assert.equal(result.lastFailureClass, 'terminal');
    assert.equal(listQueueItems(baseDir)[0]?.status, 'failed');
  });

  it('stops cleanly and reports a busy queue when another process holds its lock', async (t) => {
    let requests = 0;
    const { baseDir, apiClient } = await preCompactFixture(t, async () => {
      requests += 1;
      return Response.json({ ok: true });
    });
    const held = await acquireSessionLock('capture-queue', { baseDir });
    t.after(() => held.release());
    const result = await flushCaptureQueue({ apiClient, baseDir, allowAutomatic: true });
    assert.equal(result.queueBusy, true);
    assert.equal(result.sent, 0);
    assert.equal(requests, 0);
    assert.equal(listQueueItems(baseDir)[0]?.status, 'pending');

    held.release();
    const retried = await flushCaptureQueue({ apiClient, baseDir, allowAutomatic: true });
    assert.equal(retried.sent, 1);
    assert.equal(retried.queueBusy, undefined);
  });

  it('counts a delivery as sent when only the local queue update fails, and resends it safely', async (t) => {
    const bodies: Array<{ clientDigestId?: string }> = [];
    let held: { release: () => void } | undefined;
    const { baseDir, apiClient } = await preCompactFixture(t, async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      // Another process takes the queue lock while the request is in flight.
      held ??= await acquireSessionLock('capture-queue', { baseDir });
      return Response.json({ ok: true });
    });
    t.after(() => held?.release());
    const result = await flushCaptureQueue({ apiClient, baseDir, allowAutomatic: true });
    assert.equal(result.sent, 1);
    assert.equal(result.failed, 0);
    assert.equal(result.bookkeepingErrors, 1);
    const [item] = listQueueItems(baseDir);
    assert.equal(item?.status, 'sending');

    // Once the lease lapses the item is resent under the same clientDigestId,
    // which the server deduplicates, and then recorded as delivered.
    held?.release();
    updateQueueItem('pre-compact', { deliveryLease: { owner: 'lapsed', expiresAt: new Date(Date.now() - 1_000).toISOString() } }, baseDir);
    const resent = await flushCaptureQueue({ apiClient, baseDir, allowAutomatic: true });
    assert.equal(resent.sent, 1);
    assert.equal(resent.bookkeepingErrors, undefined);
    assert.deepEqual(bodies.map((body) => body.clientDigestId), ['pre-compact', 'pre-compact']);
    assert.equal(listQueueItems(baseDir)[0]?.status, 'delivered');
  });

  it('logs a failed queue update by its error class, never a message naming local paths', async (t) => {
    const { baseDir, apiClient } = await preCompactFixture(t, async () => {
      // The queue directory turns into a file while the request is in flight.
      fs.rmSync(path.join(baseDir, 'queue'), { recursive: true, force: true });
      fs.writeFileSync(path.join(baseDir, 'queue'), '');
      return Response.json({ ok: true });
    });
    const result = await flushCaptureQueue({ apiClient, baseDir, allowAutomatic: true });
    assert.equal(result.bookkeepingErrors, 1);
    const entry = fs.readFileSync(path.join(baseDir, 'logs', 'runtime.log'), 'utf8').split('\n')
      .find((line) => line.includes('capture_flush_bookkeeping_failed'));
    assert.ok(entry, 'the failure is logged');
    assert.ok(!entry.includes(baseDir) && !entry.includes(fs.realpathSync(baseDir)), entry);
    assert.equal(JSON.parse(entry).metadata.error, 'Error');
  });

  it('classifies 401/403/5xx distinctly', () => {
    assert.equal(classifyCaptureFailure(401), 'auth_required');
    assert.equal(classifyCaptureFailure(403), 'terminal');
    assert.equal(classifyCaptureFailure(400), 'non_retryable');
    assert.equal(classifyCaptureFailure(429), 'retryable');
    assert.equal(classifyCaptureFailure(503), 'retryable');
    assert.equal(classifyCaptureFailure(null), 'retryable');
    assert.equal(
      classifyCaptureFailure(null, 'Missing required MCP OAuth scope: digests:write'),
      'terminal'
    );
  });

  it('uses bounded exponential backoff', () => {
    const first = Date.parse(nextRetryAt(1, 1_000, 0));
    const later = Date.parse(nextRetryAt(6, 1_000, 0));
    assert.equal(first, 2_000);
    assert.ok(later > first);
  });

  it('retries a temporary pending-digest cap but keeps other 409s permanent', async (t) => {
    assert.equal(classifyCaptureFailure(409, 'API request failed (status 409)', 'pending_digest_cap_reached'), 'retryable');
    assert.equal(classifyCaptureFailure(409, 'API request failed (status 409)', 'digest_id_conflict'), 'non_retryable');
    assert.equal(classifyCaptureFailure(409), 'non_retryable');

    const capped = await preCompactFixture(t, async () => Response.json(
      { code: 'pending_digest_cap_reached', message: 'Workspace has reached the pending session digest cap (100).', pendingDigestCap: 100 },
      { status: 409 }
    ));
    const before = Date.now();
    const cappedResult = await flushCaptureQueue({ apiClient: capped.apiClient, baseDir: capped.baseDir, allowAutomatic: true });
    assert.equal(cappedResult.lastFailureClass, 'retryable');
    assert.equal(cappedResult.deferredForDigestCap, 1);
    const [pending] = listQueueItems(capped.baseDir);
    assert.equal(pending?.status, 'pending');
    // The cap clears only when an agent processes digests: no attempt is spent
    // and the item waits DIGEST_CAP_RETRY_MS, not seconds of backoff.
    assert.equal(pending?.attempts, 0);
    assert.equal(pending?.lastErrorCode, DIGEST_CAP_ERROR_CODE);
    assert.ok(Date.parse(pending!.nextRetryAt!) >= before + DIGEST_CAP_RETRY_MS);
    assert.equal(pending?.lastError, 'API request failed (status 409)');

    const conflict = await preCompactFixture(t, async () => Response.json(
      { code: 'digest_id_conflict', message: 'Client digest ID collision across authorizations' },
      { status: 409 }
    ));
    await flushCaptureQueue({ apiClient: conflict.apiClient, baseDir: conflict.baseDir, allowAutomatic: true });
    const [failed] = listQueueItems(conflict.baseDir);
    assert.equal(failed?.status, 'failed');
    assert.equal(failed?.failureClass, 'non_retryable');
    assert.equal(failed?.lastErrorCode, 'digest_id_conflict');
  });

  it('holds back the rest of a capped workspace in the same run, and only that workspace', async (t) => {
    const otherWorkspace = '10000000-0000-4000-8000-000000000009';
    const sentTo: string[] = [];
    const { baseDir, apiClient } = await preCompactFixture(t, async (url, init) => {
      const workspace = String(url).match(/workspaces\/([0-9a-f-]{36})/)?.[1] ?? JSON.parse(String(init?.body)).workspaceId;
      sentTo.push(workspace);
      return workspace === workspaceId
        ? Response.json({ code: DIGEST_CAP_ERROR_CODE, message: 'Workspace has reached the pending session digest cap (100).' }, { status: 409 })
        : Response.json({ ok: true });
    });
    // Automatic items only ever target the capture workspace; `capture now` can send to another.
    for (const [digestId, target, captureTrigger] of [
      ['capped-second', workspaceId, 'session_end'], ['other-workspace', otherWorkspace, 'manual'],
    ] as const) {
      enqueueCaptureItem({ digestId, workspaceId: target, authorizationId: 'fixture-grant', consentRevision: 1,
        captureTrigger, policyVersion: '2026-10-18.capture-v2', digestText: 'bounded summary', projectRoots: [baseDir], contentRootsComplete: true }, baseDir);
    }
    const result = await flushCaptureQueue({ apiClient, baseDir, allowAutomatic: true, includeManual: true,
      credentials: { version: 1, authType: 'oauth', userId: 'account-a', accessToken: 'fixture-token', authorizationId: 'fixture-grant',
        scopes: ['graph:read', 'digests:write'], workspaces: [workspaceId, otherWorkspace], updatedAt: new Date().toISOString() } });
    // One request reached the capped workspace; its second item was not sent.
    assert.equal(sentTo.filter((id) => id === workspaceId).length, 1);
    assert.deepEqual(sentTo.filter((id) => id === otherWorkspace), [otherWorkspace]);
    assert.equal(result.sent, 1);
    assert.equal(result.deferredForDigestCap, 2);
    const items = new Map(listQueueItems(baseDir).map((item) => [item.digestId, item]));
    assert.equal(items.get('other-workspace')?.status, 'delivered');
    for (const id of ['pre-compact', 'capped-second']) {
      assert.equal(items.get(id)?.status, 'pending', id);
      assert.equal(items.get(id)?.attempts, 0, id);
      assert.equal(items.get(id)?.lastErrorCode, DIGEST_CAP_ERROR_CODE, id);
      assert.ok(Date.parse(items.get(id)!.nextRetryAt!) > Date.now() + DIGEST_CAP_RETRY_MS / 2, id);
    }

    // Nothing is due again until the wait ends.
    const again = await flushCaptureQueue({ apiClient, baseDir, allowAutomatic: true });
    assert.equal(again.sent, 0);
    assert.equal(sentTo.length, 2);
  });

  it('counts a digest_id_conflict after an earlier attempt as delivered: the server holds that digest', async (t) => {
    const conflict = async () => Response.json(
      { code: 'digest_id_conflict', message: 'Client digest ID collision across authorizations' },
      { status: 409 }
    );
    for (const earlier of [{ status: 'delivery_unknown', attempts: 1 }, { status: 'pending', attempts: 2 }] as const) {
      const { baseDir, apiClient } = await preCompactFixture(t, conflict);
      updateQueueItem('pre-compact', earlier, baseDir);
      const result = await flushCaptureQueue({ apiClient, baseDir, allowAutomatic: true });
      assert.equal(result.sent, 1, earlier.status);
      assert.equal(result.failed, 0, earlier.status);
      assert.equal(result.lastFailureClass, undefined, earlier.status);
      const [item] = listQueueItems(baseDir);
      assert.equal(item?.status, 'delivered', earlier.status);
      assert.equal(item?.failureClass, undefined, earlier.status);
      assert.equal(item?.lastError, undefined, earlier.status);
      assert.ok(item?.deliveredAt, earlier.status);
    }
    // A first attempt never reached the server before, so the id belongs to someone else.
    const first = await preCompactFixture(t, conflict);
    await flushCaptureQueue({ apiClient: first.apiClient, baseDir: first.baseDir, allowAutomatic: true });
    assert.equal(listQueueItems(first.baseDir)[0]?.status, 'failed');
  });

  it('records why an item failed and counts the requests it sent', async (t) => {
    const refused = await preCompactFixture(t, async () => new Response(null, { status: 403 }));
    const refusedResult = await flushCaptureQueue({ apiClient: refused.apiClient, baseDir: refused.baseDir, allowAutomatic: true });
    assert.equal(refusedResult.requests, 1);
    assert.equal(listQueueItems(refused.baseDir)[0]?.failureClass, 'terminal');

    // An automatic item outlasts an outage on the slow schedule instead of failing (C3).
    const unavailable = await preCompactFixture(t, async () => new Response(null, { status: 503 }));
    updateQueueItem('pre-compact', { attempts: MAX_CAPTURE_ATTEMPTS - 1 }, unavailable.baseDir);
    const before = Date.now();
    const outage = await flushCaptureQueue({ apiClient: unavailable.apiClient, baseDir: unavailable.baseDir, allowAutomatic: true });
    assert.equal(outage.requests, 1);
    const [waiting] = listQueueItems(unavailable.baseDir);
    assert.equal(waiting?.status, 'pending');
    assert.equal(waiting?.failureClass, undefined);
    assert.equal(waiting?.attempts, MAX_CAPTURE_ATTEMPTS);
    assert.ok(Date.parse(waiting!.nextRetryAt!) >= before + 5 * 60 * 1000);

    // Only past the 7-day retention window does it end `failed`.
    updateQueueItem('pre-compact', { nextRetryAt: undefined,
      createdAt: new Date(Date.now() - AUTOMATIC_RETRY_WINDOW_MS + 60_000).toISOString() } as Partial<QueueItemRecord>, unavailable.baseDir);
    await flushCaptureQueue({ apiClient: unavailable.apiClient, baseDir: unavailable.baseDir, allowAutomatic: true });
    const [item] = listQueueItems(unavailable.baseDir);
    assert.equal(item?.status, 'failed');
    assert.equal(item?.failureClass, 'retry_exhausted');
  });

  it('spaces automatic outage retries out to 30 minutes within the retention window (C3)', () => {
    const now = Date.parse('2026-10-18T00:00:00.000Z');
    const created = new Date(now).toISOString();
    const delay = (attempts: number) => Date.parse(automaticOutageRetryAt(attempts, created, now)!) - now;
    assert.equal(delay(MAX_CAPTURE_ATTEMPTS), 5 * 60 * 1000);
    assert.equal(delay(MAX_CAPTURE_ATTEMPTS + 1), 15 * 60 * 1000);
    assert.equal(delay(MAX_CAPTURE_ATTEMPTS + 50), 30 * 60 * 1000);
    assert.equal(automaticOutageRetryAt(MAX_CAPTURE_ATTEMPTS, new Date(now - AUTOMATIC_RETRY_WINDOW_MS).toISOString(), now), null);
  });

  it('derives the failure class of items failed by 0.1.28 runtimes', () => {
    const failed = (lastError: string | undefined, attempts: number): QueueItemRecord => ({
      version: 1, digestId: 'legacy', workspaceId, captureTrigger: 'manual', policyVersion: 'v1', digestText: 'summary',
      status: 'failed', attempts, lastError, createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z',
    });
    const cases: Array<[string | undefined, number, string]> = [
      ['API request failed (status 401)', 1, 'auth_required'],
      ['BrainMCP CLI sign-in expired or was revoked. Run `brainmcp login` to sign in again.', 1, 'auth_required'],
      ['API request failed (status 403)', 1, 'terminal'],
      ['Missing required MCP OAuth scope: digests:write', 1, 'terminal'],
      ['API request failed (status 400)', 1, 'non_retryable'],
      ['API request failed (status 409)', 1, 'non_retryable'],
      ['API request failed (status 503)', MAX_CAPTURE_ATTEMPTS, 'retry_exhausted'],
      ['fetch failed', MAX_CAPTURE_ATTEMPTS, 'retry_exhausted'],
      ['retry limit reached', MAX_CAPTURE_ATTEMPTS, 'retry_exhausted'],
      [undefined, 1, 'non_retryable'],
    ];
    for (const [lastError, attempts, expected] of cases) {
      assert.equal(queueItemFailureClass(failed(lastError, attempts)), expected, String(lastError));
    }
    // A recorded class wins; non-failed items have none.
    assert.equal(queueItemFailureClass({ ...failed('API request failed (status 503)', 1), failureClass: 'retry_exhausted' }), 'retry_exhausted');
    assert.equal(queueItemFailureClass({ ...failed('API request failed (status 401)', 1), status: 'pending' }), undefined);
  });
});

describe('Caller deadlines and capture attempts', () => {
  const grant: StoredCredentials = { version: 1, authType: 'oauth', accessToken: 'fixture-token', authorizationId: 'fixture-grant',
    scopes: ['digests:write'], workspaces: [workspaceId], updatedAt: new Date().toISOString() };
  /** An API client whose digest request runs `send` with the flush's request options. */
  const stubClient = (send: (options: { beforeSend?: () => boolean }) => Promise<unknown>) => ({
    getEffectiveCredentials: async () => grant,
    request: async (_path: string, options: { beforeSend?: () => boolean }) => send(options),
  }) as unknown as ApiClient;
  const fixtureDir = async (t: { after: (fn: () => void) => void }) =>
    (await preCompactFixture(t, async () => { throw new Error('unused'); })).baseDir;

  it('spends no attempt when the caller ends the run before the request is sent', async (t) => {
    const baseDir = await fixtureDir(t);
    const controller = new AbortController();
    const apiClient = stubClient(async () => {
      controller.abort();
      throw new RequestDeadlineError('Request cancelled or timed out');
    });
    const result = await flushCaptureQueue({ apiClient, baseDir, allowAutomatic: true, signal: controller.signal });
    assert.deepEqual({ requests: result.requests, unknown: result.unknown, failed: result.failed, skipped: result.skipped },
      { requests: 0, unknown: 0, failed: 0, skipped: 1 });
    const [item] = listQueueItems(baseDir);
    assert.equal(item?.status, 'pending');
    assert.equal(item?.attempts, 0);
    assert.equal(item?.deliveryLease, undefined);
    assert.equal(item?.nextRetryAt, undefined);
  });

  it('leaves a sent request the caller cut off delivery_unknown, still due, with no attempt spent', async (t) => {
    const baseDir = await fixtureDir(t);
    const controller = new AbortController();
    const apiClient = stubClient(async (options) => {
      assert.equal(options.beforeSend?.(), true);
      controller.abort();
      throw new RequestDeadlineError('Request cancelled or timed out');
    });
    const result = await flushCaptureQueue({ apiClient, baseDir, allowAutomatic: true, signal: controller.signal });
    assert.equal(result.requests, 1);
    assert.equal(result.unknown, 1);
    const [item] = listQueueItems(baseDir);
    assert.equal(item?.status, 'delivery_unknown');
    assert.equal(item?.attempts, 0);
    assert.equal(item?.nextRetryAt, undefined);
  });

  it('counts its own request timeout as an attempt and backs off from when the attempt ended', async (t) => {
    const baseDir = await fixtureDir(t);
    const started = Date.now();
    const apiClient = stubClient(async (options) => {
      options.beforeSend?.();
      await new Promise((resolve) => setTimeout(resolve, 50));
      throw new RequestDeadlineError('Request cancelled or timed out');
    });
    const result = await flushCaptureQueue({ apiClient, baseDir, allowAutomatic: true });
    assert.equal(result.unknown, 1);
    const [item] = listQueueItems(baseDir);
    assert.equal(item?.status, 'delivery_unknown');
    assert.equal(item?.attempts, 1);
    // First backoff is 1 s (+ <500 ms jitter) from the end of the 50 ms request, not from the run start.
    assert.ok(Date.parse(item!.nextRetryAt!) >= started + 1_050);
  });

  it('keeps an item that failed before it was sent pending, not delivery_unknown', async (t) => {
    const baseDir = await fixtureDir(t);
    const apiClient = stubClient(async () => { throw new Error('Token refresh failed'); });
    const result = await flushCaptureQueue({ apiClient, baseDir, allowAutomatic: true });
    assert.equal(result.requests, 0);
    assert.equal(result.failed, 1);
    const [item] = listQueueItems(baseDir);
    assert.equal(item?.status, 'pending');
    assert.equal(item?.attempts, 1);
  });
});

describe('Persistent capture delivery status (#23)', () => {
  it('records each delivery in an owner-only file holding only the version and timestamp', async (t) => {
    const { baseDir, apiClient } = await preCompactFixture(t, async () => Response.json({ ok: true }));
    assert.equal(readCaptureStatus(baseDir), null);
    await flushCaptureQueue({ apiClient, baseDir, allowAutomatic: true });
    const deliveredAt = listQueueItems(baseDir)[0]?.deliveredAt;
    assert.ok(deliveredAt);
    const file = getCaptureStatusPath(baseDir);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { version: 1, lastSuccessfulDeliveryAt: deliveredAt });
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  });

  it('never replaces a later recorded delivery with an earlier one', async (t) => {
    const { baseDir, apiClient } = await preCompactFixture(t, async () => Response.json({ ok: true }));
    const later = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    writeAtomic0600(getCaptureStatusPath(baseDir), JSON.stringify({ version: 1, lastSuccessfulDeliveryAt: later }));
    const result = await flushCaptureQueue({ apiClient, baseDir, allowAutomatic: true });
    assert.equal(result.sent, 1);
    assert.equal(readCaptureStatus(baseDir)?.lastSuccessfulDeliveryAt, later);
  });

  it('still records the delivery when the status file cannot be written', async (t) => {
    const { baseDir, apiClient } = await preCompactFixture(t, async () => Response.json({ ok: true }));
    // A directory in the file's place makes the atomic rename fail.
    fs.mkdirSync(getCaptureStatusPath(baseDir));
    const result = await flushCaptureQueue({ apiClient, baseDir, allowAutomatic: true });
    assert.equal(result.sent, 1);
    assert.equal(result.bookkeepingErrors, undefined);
    assert.equal(listQueueItems(baseDir)[0]?.status, 'delivered');
    const log = fs.readFileSync(path.join(baseDir, 'logs', 'runtime.log'), 'utf8');
    assert.match(log, /capture_status_write_failed/);
  });
});

describe('flush without a usable sign-in (2026-10-19 CLI review)', () => {
  it('cancels nothing while the grant needs re-login or no record could be read', async (t) => {
    let requests = 0;
    const { baseDir, apiClient } = await preCompactFixture(t, async () => {
      requests += 1;
      return Response.json({ ok: true });
    });
    const now = new Date().toISOString();
    // What VaultCredentialStore.get returns for a split item read without its marker half.
    const incomplete: StoredCredentials = { version: 1, authType: 'oauth', refreshToken: 'r',
      reauthRequired: { reason: 'credentials_incomplete', detail: 'marker half missing', detectedAt: now }, updatedAt: now };
    const rejected: StoredCredentials = { version: 1, authType: 'oauth', accessToken: 'a', authorizationId: 'fixture-grant',
      scopes: ['digests:write'], workspaces: [workspaceId],
      reauthRequired: { reason: 'refresh_rejected', oauthError: 'invalid_grant', detectedAt: now }, updatedAt: now };
    for (const credentials of [incomplete, rejected, null]) {
      const result = await flushCaptureQueue({ apiClient, baseDir, allowAutomatic: true, credentials });
      assert.equal(result.sent, 0);
      assert.equal(listQueueItems(baseDir)[0]?.status, 'pending', JSON.stringify(credentials?.reauthRequired ?? null));
    }
    assert.equal(requests, 0);
    // Once the complete grant reads again, the item is delivered.
    const delivered = await flushCaptureQueue({ apiClient, baseDir, allowAutomatic: true });
    assert.equal(delivered.sent, 1);
    // Another grant still cancels what the old one queued (pending only; delivery_unknown stays honest).
    enqueueCaptureItem({ digestId: 'old-grant', workspaceId, authorizationId: 'old-grant', consentRevision: 1,
      captureTrigger: 'pre_compact', policyVersion: '2026-10-18.capture-v2', digestText: 'x', projectRoots: [baseDir] }, baseDir);
    enqueueCaptureItem({ digestId: 'old-unknown', workspaceId, authorizationId: 'old-grant', consentRevision: 1,
      captureTrigger: 'pre_compact', policyVersion: '2026-10-18.capture-v2', digestText: 'x', projectRoots: [baseDir] }, baseDir);
    updateQueueItem('old-unknown', { status: 'delivery_unknown' }, baseDir);
    // A service credential does not cancel pending OAuth queue items either.
    const serviceCreds: StoredCredentials = { version: 1, authType: 'service', serviceToken: 'brain_sk_test', updatedAt: now };
    await flushCaptureQueue({ apiClient, baseDir, allowAutomatic: true, credentials: serviceCreds });
    assert.equal(listQueueItems(baseDir).find((item) => item.digestId === 'old-grant')?.status, 'pending');
    assert.equal(listQueueItems(baseDir).find((item) => item.digestId === 'old-unknown')?.status, 'delivery_unknown');

    await flushCaptureQueue({ apiClient, baseDir, allowAutomatic: true });
    assert.equal(listQueueItems(baseDir).find((item) => item.digestId === 'old-grant')?.status, 'cancelled');
    assert.equal(listQueueItems(baseDir).find((item) => item.digestId === 'old-unknown')?.status, 'delivery_unknown');
  });
});
