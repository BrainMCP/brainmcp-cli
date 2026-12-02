import assert from 'node:assert/strict';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ApiClient } from '../lib/api-client.js';
import { MemoryCredentialStore, type StoredCredentials } from '../lib/credentials.js';
import type { CaptureTrigger } from '../lib/cli-contracts.js';
import { enableCapture } from './capture.js';
import { enqueueCaptureItem, listQueueItems, updateQueueItem } from './queue.js';
import { readCaptureStatus } from './flush.js';
import {
  BACKGROUND_FLUSH_ARG,
  BACKGROUND_FLUSH_DEADLINE_MS,
  claimFlusherLease,
  getFlusherLeasePath,
  releaseFlusherLease,
  runBackgroundCaptureFlush,
  startBackgroundCaptureFlush,
  type SpawnProcess,
} from './background-flush.js';

const workspaceId = '10000000-0000-4000-8000-000000000003';
const runtimePath = '/fixture/runtime/v0.0.0/brainmcp-hook-runtime.mjs';
const grant: StoredCredentials = { version: 1, authType: 'oauth', accessToken: 'fixture-token', authorizationId: 'fixture-grant',
  scopes: ['digests:write'], workspaces: [workspaceId], updatedAt: new Date().toISOString() };

function stateDir(t: { after: (fn: () => void) => void }, items: Array<{ digestId: string; trigger?: CaptureTrigger }> = []): string {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-background-flush-'));
  t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));
  enableCapture({ baseDir, workspaceId });
  for (const { digestId, trigger } of items) {
    enqueueCaptureItem({ digestId, workspaceId, authorizationId: 'fixture-grant', consentRevision: 1,
      captureTrigger: trigger ?? 'pre_compact', policyVersion: '2026-10-18.capture-v2', digestText: 'bounded summary', projectRoots: [baseDir] }, baseDir);
  }
  return baseDir;
}

async function apiClientFor(fetchFn: typeof fetch, credentials: StoredCredentials = grant): Promise<ApiClient> {
  const store = new MemoryCredentialStore();
  await store.set(credentials);
  return new ApiClient({ store, fetchFn, apiUrl: 'https://fixture.invalid' });
}

function fakeSpawner() {
  const calls: Array<{ command: string; args: string[]; options: SpawnOptions }> = [];
  const spawnProcess: SpawnProcess = (command, args, options) => {
    calls.push({ command, args, options });
    return Object.assign(new EventEmitter(), { unref: () => undefined }) as unknown as ChildProcess;
  };
  return { calls, spawnProcess };
}

const ownerOf = (args: string[]) => args.find((arg) => arg.startsWith('--owner='))!.slice('--owner='.length);

describe('Starting background capture delivery from a hook', () => {
  it('starts one detached process for a due automatic item and no other while its lease is live', async (t) => {
    const empty = stateDir(t);
    const idle = fakeSpawner();
    assert.equal(await startBackgroundCaptureFlush({ runtimePath, baseDir: empty, spawnProcess: idle.spawnProcess }), false);
    assert.equal(idle.calls.length, 0);

    const baseDir = stateDir(t, [{ digestId: 'pre-compact' }]);
    const { calls, spawnProcess } = fakeSpawner();
    assert.equal(await startBackgroundCaptureFlush({ runtimePath, baseDir, spawnProcess }), true);
    assert.equal(calls.length, 1);
    const [call] = calls;
    assert.equal(call!.command, process.execPath);
    assert.deepEqual(call!.args.slice(0, 2), [runtimePath, BACKGROUND_FLUSH_ARG]);
    assert.match(call!.args[2]!, /^--owner=[0-9a-f-]{36}$/);
    assert.equal(call!.options.detached, true);
    assert.equal(call!.options.stdio, 'ignore');

    // Later hooks while the run holds its lease start nothing.
    assert.equal(await startBackgroundCaptureFlush({ runtimePath, baseDir, spawnProcess }), false);
    assert.equal(calls.length, 1);

    await releaseFlusherLease(baseDir, ownerOf(call!.args));
    assert.equal(await startBackgroundCaptureFlush({ runtimePath, baseDir, spawnProcess }), true);
    assert.equal(calls.length, 2);
  });

  it('starts nothing for manual items or for a retry beyond one run', async (t) => {
    const manual = stateDir(t, [{ digestId: 'manual-item', trigger: 'manual' }]);
    const later = stateDir(t, [{ digestId: 'backing-off' }]);
    updateQueueItem('backing-off', { attempts: 6, nextRetryAt: new Date(Date.now() + BACKGROUND_FLUSH_DEADLINE_MS).toISOString() }, later);
    const { calls, spawnProcess } = fakeSpawner();
    assert.equal(await startBackgroundCaptureFlush({ runtimePath, baseDir: manual, spawnProcess }), false);
    assert.equal(await startBackgroundCaptureFlush({ runtimePath, baseDir: later, spawnProcess }), false);
    assert.equal(calls.length, 0);
  });

  it('releases the lease when the process cannot be started', async (t) => {
    const baseDir = stateDir(t, [{ digestId: 'pre-compact' }]);
    const failing: SpawnProcess = () => { throw Object.assign(new Error('spawn failed'), { code: 'EAGAIN' }); };
    assert.equal(await startBackgroundCaptureFlush({ runtimePath, baseDir, spawnProcess: failing }), false);
    assert.equal(fs.existsSync(getFlusherLeasePath(baseDir)), false);
    assert.match(fs.readFileSync(path.join(baseDir, 'logs', 'runtime.log'), 'utf8'), /capture_background_flush_spawn_failed.*EAGAIN/);
    const { calls, spawnProcess } = fakeSpawner();
    assert.equal(await startBackgroundCaptureFlush({ runtimePath, baseDir, spawnProcess }), true);
    assert.equal(calls.length, 1);
  });
});

describe('The background capture delivery process', () => {
  const owner = '20000000-0000-4000-8000-000000000001';

  it('delivers due automatic items, records the delivery, and releases its lease', async (t) => {
    const baseDir = stateDir(t, [{ digestId: 'pre-compact' }, { digestId: 'manual-item', trigger: 'manual' }]);
    const sent: string[] = [];
    const apiClient = await apiClientFor(async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)).clientDigestId);
      return Response.json({ ok: true });
    });
    assert.equal(await claimFlusherLease(baseDir, owner), true);
    const summary = await runBackgroundCaptureFlush({ owner, baseDir, apiClient });
    assert.equal(summary.stopReason, 'idle');
    assert.equal(summary.sent, 1);
    assert.equal(summary.passes, 1);
    assert.deepEqual(sent, ['pre-compact']);
    const byId = Object.fromEntries(listQueueItems(baseDir).map((item) => [item.digestId, item.status]));
    assert.deepEqual(byId, { 'pre-compact': 'delivered', 'manual-item': 'pending' });
    assert.ok(readCaptureStatus(baseDir)?.lastSuccessfulDeliveryAt);
    assert.equal(fs.existsSync(getFlusherLeasePath(baseDir)), false);
    assert.match(fs.readFileSync(path.join(baseDir, 'logs', 'runtime.log'), 'utf8'), /"event":"capture_background_flush".*"stopReason":"idle"/);
  });

  it('waits out a retry backoff that fits its deadline', async (t) => {
    const baseDir = stateDir(t, [{ digestId: 'pre-compact' }]);
    let requests = 0;
    const apiClient = await apiClientFor(async () => {
      requests += 1;
      return requests === 1 ? new Response(null, { status: 503 }) : Response.json({ ok: true });
    });
    const summary = await runBackgroundCaptureFlush({ owner, baseDir, apiClient, deadlineMs: 10_000, requestTimeoutMs: 2_000 });
    assert.equal(summary.stopReason, 'idle');
    assert.deepEqual({ sent: summary.sent, failed: summary.failed, requests: summary.requests }, { sent: 1, failed: 1, requests: 2 });
    assert.equal(listQueueItems(baseDir)[0]?.status, 'delivered');
  });

  it('leaves the queue alone while another run holds the lease', async (t) => {
    const baseDir = stateDir(t, [{ digestId: 'pre-compact' }]);
    const other = '20000000-0000-4000-8000-000000000002';
    assert.equal(await claimFlusherLease(baseDir, other), true);
    let requests = 0;
    const apiClient = await apiClientFor(async () => { requests += 1; return Response.json({ ok: true }); });
    const summary = await runBackgroundCaptureFlush({ owner, baseDir, apiClient });
    assert.equal(summary.stopReason, 'busy');
    assert.equal(requests, 0);
    assert.equal(JSON.parse(fs.readFileSync(getFlusherLeasePath(baseDir), 'utf8')).owner, other);
  });

  it('ends at its deadline without spending an attempt on the request it cut off', async (t) => {
    const baseDir = stateDir(t, [{ digestId: 'pre-compact' }]);
    const apiClient = await apiClientFor((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }));
    const summary = await runBackgroundCaptureFlush({ owner, baseDir, apiClient, deadlineMs: 200 });
    assert.equal(summary.stopReason, 'deadline');
    assert.equal(summary.unknown, 1);
    const [item] = listQueueItems(baseDir);
    assert.equal(item?.status, 'delivery_unknown');
    assert.equal(item?.attempts, 0);
    assert.equal(fs.existsSync(getFlusherLeasePath(baseDir)), false);
  });

  it('stops without a request when this grant cannot deliver the waiting item', async (t) => {
    const baseDir = stateDir(t, [{ digestId: 'pre-compact' }]);
    let requests = 0;
    const apiClient = await apiClientFor(async () => { requests += 1; return Response.json({ ok: true }); },
      { ...grant, workspaces: [] });
    const summary = await runBackgroundCaptureFlush({ owner, baseDir, apiClient });
    assert.equal(summary.stopReason, 'undeliverable');
    assert.equal(requests, 0);
    assert.equal(listQueueItems(baseDir)[0]?.status, 'pending');
  });

  it('loads no credentials when nothing is waiting', async (t) => {
    const baseDir = stateDir(t);
    const summary = await runBackgroundCaptureFlush({ owner, baseDir });
    assert.equal(summary.stopReason, 'idle');
    assert.equal(summary.passes, 0);
  });
});
