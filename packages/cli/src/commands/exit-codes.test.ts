import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ApiClient, CompanionReauthRequiredError } from '../lib/api-client.js';
import { CLI_EXIT_CODES, CliConfigurationError } from '../lib/cli-contracts.js';
import { MemoryCredentialStore, type StoredCredentials } from '../lib/credentials.js';
import { RequestDeadlineError } from '../lib/http.js';
import { OAuthGrantRejectedError } from '../lib/oauth-client.js';
import { captureProjectKey, consentRevisionAllowsRequeue, disableCapture, enableCapture } from '../runtime/capture.js';
import { checkConsentPreferences, checkQueueStatus } from '../runtime/doctor-checks.js';
import { readPreferences, writePreferences } from '../runtime/storage.js';
import { flushCaptureQueue, MAX_CAPTURE_ATTEMPTS } from '../runtime/flush.js';
import { acquireSessionLock, SessionLockTimeoutError } from '../runtime/lock.js';
import { pruneLocalState } from '../runtime/retention.js';
import { enqueueCaptureItem, getQueueItemPath, listQueueItems, updateQueueItem } from '../runtime/queue.js';
import { queueSessionCapture, recordSessionEvent } from '../runtime/session.js';
import { captureNow, captureStatus } from './capture.js';
import { dispatch, exitCodeForError } from './dispatch.js';

const packageRoot = path.resolve(import.meta.dirname, '../..');
const workspaceId = '10000000-0000-4000-8000-000000000001';
const credentials: StoredCredentials = { version: 1, authType: 'oauth', userId: 'account-a',
  accessToken: 'fixture-token', authorizationId: 'fixture-grant', scopes: ['graph:read', 'digests:write'],
  workspaces: [workspaceId], updatedAt: new Date().toISOString() };

function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-exit-codes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function httpError(status: number): Error {
  return Object.assign(new Error(`API request failed (status ${status})`), { status });
}

describe('CLI exit codes', () => {
  it('maps thrown command errors onto the documented exit codes', () => {
    const refused = new TypeError('fetch failed', {
      cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), { code: 'ECONNREFUSED' }),
    });
    const cases: Array<[unknown, number]> = [
      [new CompanionReauthRequiredError(), CLI_EXIT_CODES.AUTH_REQUIRED],
      [new OAuthGrantRejectedError(400, 'invalid_grant'), CLI_EXIT_CODES.AUTH_REQUIRED],
      [httpError(401), CLI_EXIT_CODES.AUTH_REQUIRED],
      [httpError(403), CLI_EXIT_CODES.PERMISSION_DENIED],
      [refused, CLI_EXIT_CODES.NETWORK_ERROR],
      [new RequestDeadlineError('Request timed out'), CLI_EXIT_CODES.NETWORK_ERROR],
      [new DOMException('The operation was aborted.', 'AbortError'), CLI_EXIT_CODES.NETWORK_ERROR],
      [new DOMException('The operation timed out.', 'TimeoutError'), CLI_EXIT_CODES.NETWORK_ERROR],
      [new CliConfigurationError('BrainMCP doctor found configuration issues.'), CLI_EXIT_CODES.CONFIGURATION_ERROR],
      [new SessionLockTimeoutError('capture-queue', 251), CLI_EXIT_CODES.NETWORK_ERROR],
      [httpError(500), CLI_EXIT_CODES.GENERAL_ERROR],
      [new TypeError('value.map is not a function'), CLI_EXIT_CODES.GENERAL_ERROR],
      [new Error('Aborted. Re-run with --yes after reviewing the preview.'), CLI_EXIT_CODES.GENERAL_ERROR],
      ['not an error', CLI_EXIT_CODES.GENERAL_ERROR],
    ];
    for (const [error, expected] of cases) {
      assert.equal(exitCodeForError(error), expected, String(error));
    }
  });

  it('whoami exits AUTH_REQUIRED unless the sign-in is usable, keeping its JSON status', async (t) => {
    const previousHome = process.env.BRAINMCP_HOME;
    const previousServiceToken = process.env.BRAINMCP_SERVICE_TOKEN;
    process.env.BRAINMCP_HOME = tempDir(t);
    delete process.env.BRAINMCP_SERVICE_TOKEN;
    t.after(() => {
      if (previousHome === undefined) delete process.env.BRAINMCP_HOME;
      else process.env.BRAINMCP_HOME = previousHome;
      if (previousServiceToken !== undefined) process.env.BRAINMCP_SERVICE_TOKEN = previousServiceToken;
    });

    const run = async (stored: StoredCredentials | null) => {
      const store = new MemoryCredentialStore();
      if (stored) await store.set(stored);
      let json = '';
      const code = await dispatch(['whoami', '--json'], { store, output: (msg) => { json = msg; } });
      return { code, status: (JSON.parse(json) as { status: string }).status };
    };

    assert.deepEqual(await run(null), { code: CLI_EXIT_CODES.AUTH_REQUIRED, status: 'unauthenticated' });
    assert.deepEqual(
      await run({ ...credentials, reauthRequired: { reason: 'refresh_rejected', oauthError: 'invalid_grant', detectedAt: new Date().toISOString() } }),
      { code: CLI_EXIT_CODES.AUTH_REQUIRED, status: 'reauth_required' }
    );
    assert.deepEqual(await run(credentials), { code: CLI_EXIT_CODES.SUCCESS, status: 'authenticated' });
  });

  it('exits CONFIGURATION_ERROR when a host configuration file cannot be parsed', async (t) => {
    const root = tempDir(t);
    fs.writeFileSync(path.join(root, '.mcp.json'), '{ "mcpServers": ');
    const code = await dispatch(['init', '--client', 'generic', '--yes', '--root', root], { output: () => undefined });
    assert.equal(code, CLI_EXIT_CODES.CONFIGURATION_ERROR);
    assert.equal(fs.readFileSync(path.join(root, '.mcp.json'), 'utf8'), '{ "mcpServers": ');
  });

  it('`brainmcp hook` exits 0 and prints an empty payload for unusable input', (t) => {
    for (const input of ['not json', '[]']) {
      const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/index.ts', 'hook', 'claude-code', 'SessionStart'], {
        cwd: packageRoot,
        input,
        encoding: 'utf8',
        env: { ...process.env, BRAINMCP_HOME: tempDir(t), BRAINMCP_SERVICE_TOKEN: '' },
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), '{}');
    }
  });
});

describe('capture now exit codes', () => {
  async function captureWith(t: { after: (fn: () => void) => void }, fetchFn: typeof fetch) {
    const baseDir = tempDir(t);
    const cwd = tempDir(t);
    enableCapture({ baseDir, workspaceId });
    await recordSessionEvent({ baseDir, sessionKey: 'exit-codes', projectKey: captureProjectKey(cwd), captureRevision: 1,
      workspaceId, isMeaningful: true, assistantSummary: 'Bounded summary' });
    const store = new MemoryCredentialStore();
    await store.set(credentials);
    const apiClient = new ApiClient({ store, fetchFn, apiUrl: 'https://fixture.invalid' });
    return captureNow({ baseDir, cwd, apiClient });
  }

  it('separates refused sign-ins and permissions from network failures', async (t) => {
    const cases: Array<[typeof fetch, number]> = [
      [async () => Response.json({ ok: true }), CLI_EXIT_CODES.SUCCESS],
      [async () => new Response(null, { status: 401 }), CLI_EXIT_CODES.AUTH_REQUIRED],
      [async () => new Response(null, { status: 403 }), CLI_EXIT_CODES.PERMISSION_DENIED],
      [async () => new Response(null, { status: 400 }), CLI_EXIT_CODES.GENERAL_ERROR],
      [async () => new Response(null, { status: 503 }), CLI_EXIT_CODES.NETWORK_ERROR],
      [async () => { throw new TypeError('fetch failed'); }, CLI_EXIT_CODES.NETWORK_ERROR],
    ];
    for (const [fetchFn, expected] of cases) {
      const result = await captureWith(t, fetchFn);
      assert.equal(result.exitCode, expected, JSON.stringify(result.data));
    }
  });

  it('exits with the retryable code when another process holds the capture queue', async (t) => {
    const baseDir = tempDir(t);
    const cwd = tempDir(t);
    enableCapture({ baseDir, workspaceId });
    await recordSessionEvent({ baseDir, sessionKey: 'exit-codes-busy', projectKey: captureProjectKey(cwd), captureRevision: 1,
      workspaceId, isMeaningful: true, assistantSummary: 'Bounded summary' });
    const store = new MemoryCredentialStore();
    await store.set(credentials);
    let requests = 0;
    const apiClient = new ApiClient({ store, apiUrl: 'https://fixture.invalid', fetchFn: async () => {
      requests += 1;
      return new Response(null, { status: 503 });
    } });
    // The first run queues this session slice and leaves it pending after a 503.
    assert.equal((await captureNow({ baseDir, cwd, apiClient })).exitCode, CLI_EXIT_CODES.NETWORK_ERROR);
    const [queued] = listQueueItems(baseDir);
    assert.ok(queued);
    updateQueueItem(queued.digestId, { nextRetryAt: undefined }, baseDir);

    const held = await acquireSessionLock('capture-queue', { baseDir });
    t.after(() => held.release());
    const busy = await captureNow({ baseDir, cwd, apiClient });
    const data = busy.data as { captured: boolean; queueBusy: boolean; message: string };
    assert.equal(busy.exitCode, CLI_EXIT_CODES.NETWORK_ERROR);
    assert.equal(data.captured, false);
    assert.equal(data.queueBusy, true);
    assert.match(data.message, /another BrainMCP process was using the local capture queue/);
    assert.equal(requests, 1);
    assert.equal(listQueueItems(baseDir)[0]?.status, 'pending');
  });
});

describe('capture now reports the session slice truthfully', () => {
  type NowData = {
    captured: boolean;
    alreadyDelivered: boolean;
    requestsSent: number;
    digestId: string;
    status: string | null;
    failureClass?: string;
    retriedEarlier: number;
    requeuedAutomatic?: number;
    earlierOutcomes?: { delivered: number; failed: number; stillQueued: number };
    message: string;
  };

  /** One capture-enabled project whose fetch answer can change between runs. */
  async function sliceFixture(t: { after: (fn: () => void) => void }, sessionKey = 'slice') {
    const baseDir = tempDir(t);
    const cwd = tempDir(t);
    enableCapture({ baseDir, workspaceId });
    let respond: () => Response | Promise<Response> = () => Response.json({ ok: true });
    let requests = 0;
    const store = new MemoryCredentialStore();
    await store.set(credentials);
    const apiClient = new ApiClient({ store, apiUrl: 'https://fixture.invalid', fetchFn: async () => {
      requests += 1;
      return respond();
    } });
    await recordSessionEvent({ baseDir, sessionKey, projectKey: captureProjectKey(cwd), captureRevision: 1,
      workspaceId, isMeaningful: true, assistantSummary: 'Bounded summary' });
    const run = async () => {
      const result = await captureNow({ baseDir, cwd, apiClient });
      return { exitCode: result.exitCode, data: result.data as NowData };
    };
    return {
      baseDir,
      run,
      requests: () => requests,
      respondWith: (next: () => Response | Promise<Response>) => { respond = next; },
    };
  }

  function backlog(baseDir: string, count: number, captureTrigger: 'manual' | 'session_end' = 'session_end') {
    for (let index = 0; index < count; index += 1) {
      enqueueCaptureItem({ digestId: `${captureTrigger}-backlog-${index}`, workspaceId, captureTrigger, authorizationId: credentials.authorizationId,
        consentRevision: 1, policyVersion: '2026-10-18.capture-v2', digestText: 'bounded summary', projectRoots: [baseDir], contentRootsComplete: true }, baseDir);
    }
  }

  it('repeats the exit code of a refused slice without sending it again', async (t) => {
    const cases: Array<[number, number, string]> = [
      [400, CLI_EXIT_CODES.GENERAL_ERROR, 'non_retryable'],
      [401, CLI_EXIT_CODES.AUTH_REQUIRED, 'auth_required'],
      [403, CLI_EXIT_CODES.PERMISSION_DENIED, 'terminal'],
    ];
    for (const [status, exitCode, failureClass] of cases) {
      const slice = await sliceFixture(t);
      slice.respondWith(() => new Response(null, { status }));
      const first = await slice.run();
      assert.equal(first.exitCode, exitCode, first.data.message);
      assert.equal(first.data.requestsSent, 1);
      assert.equal(first.data.failureClass, failureClass);

      const second = await slice.run();
      assert.equal(second.exitCode, exitCode, second.data.message);
      assert.equal(second.data.requestsSent, 0);
      assert.equal(second.data.status, 'failed');
      assert.equal(second.data.digestId, first.data.digestId);
      assert.match(second.data.message, /earlier/);
      assert.match(second.data.message, /Record new session activity first/);
      assert.equal(slice.requests(), 1, `HTTP ${status}`);
    }
  });

  it('reports retry exhaustion as a failure, and the next run resends the manual slice', async (t) => {
    const slice = await sliceFixture(t);
    slice.respondWith(() => new Response(null, { status: 503 }));
    const first = await slice.run();
    assert.equal(first.exitCode, CLI_EXIT_CODES.NETWORK_ERROR);
    assert.equal(first.data.status, 'pending');
    assert.match(first.data.message, /queued but was not accepted/);

    // The last allowed attempt fails in this run.
    updateQueueItem(first.data.digestId, { attempts: MAX_CAPTURE_ATTEMPTS - 1, nextRetryAt: undefined }, slice.baseDir);
    const exhausted = await slice.run();
    assert.equal(exhausted.exitCode, CLI_EXIT_CODES.NETWORK_ERROR);
    assert.equal(exhausted.data.status, 'failed');
    assert.equal(exhausted.data.failureClass, 'retry_exhausted');
    assert.equal(exhausted.data.requestsSent, 1);
    assert.match(exhausted.data.message, new RegExp(`failed after ${MAX_CAPTURE_ATTEMPTS} delivery attempts`));
    assert.doesNotMatch(exhausted.data.message, /queued/);

    slice.respondWith(() => Response.json({ ok: true }));
    const resent = await slice.run();
    assert.equal(resent.exitCode, CLI_EXIT_CODES.SUCCESS, resent.data.message);
    assert.equal(resent.data.captured, true);
    assert.equal(resent.data.requestsSent, 1);
    assert.equal(slice.requests(), 3);
    assert.equal(listQueueItems(slice.baseDir)[0]?.attempts, 0);
  });

  it('exits 0 with alreadyDelivered for a delivered slice and sends nothing', async (t) => {
    const slice = await sliceFixture(t);
    const first = await slice.run();
    assert.equal(first.exitCode, CLI_EXIT_CODES.SUCCESS);
    assert.deepEqual([first.data.captured, first.data.alreadyDelivered, first.data.requestsSent], [true, false, 1]);
    const again = await slice.run();
    assert.equal(again.exitCode, CLI_EXIT_CODES.SUCCESS);
    assert.deepEqual([again.data.captured, again.data.alreadyDelivered, again.data.requestsSent], [false, true, 0]);
    assert.match(again.data.message, /already delivered/);
    assert.equal(slice.requests(), 1);
  });

  it('reports a cancelled slice (4) and a slice whose record retention removed (1)', async (t) => {
    const cancelled = await sliceFixture(t);
    cancelled.respondWith(() => new Response(null, { status: 503 }));
    const first = await cancelled.run();
    updateQueueItem(first.data.digestId, { status: 'cancelled' }, cancelled.baseDir);
    const refused = await cancelled.run();
    assert.equal(refused.exitCode, CLI_EXIT_CODES.PERMISSION_DENIED);
    assert.match(refused.data.message, /cancelled before delivery/);
    assert.equal(cancelled.requests(), 1);

    const pruned = await sliceFixture(t);
    assert.equal((await pruned.run()).exitCode, CLI_EXIT_CODES.SUCCESS);
    // The next SessionStart deletes delivered items.
    assert.equal(pruneLocalState({ baseDir: pruned.baseDir }).prunedQueueCount, 1);
    const missing = await pruned.run();
    assert.equal(missing.exitCode, CLI_EXIT_CODES.GENERAL_ERROR);
    assert.equal(missing.data.status, null);
    assert.match(missing.data.message, /No local delivery record/);
    assert.equal(pruned.requests(), 1);
  });

  it('derives the exit code of a failed item written by 0.1.28 (no failureClass)', async (t) => {
    const cases: Array<[string, number]> = [
      ['API request failed (status 401)', CLI_EXIT_CODES.AUTH_REQUIRED],
      ['BrainMCP CLI sign-in expired or was revoked. Run `brainmcp login` to sign in again.', CLI_EXIT_CODES.AUTH_REQUIRED],
      ['API request failed (status 403)', CLI_EXIT_CODES.PERMISSION_DENIED],
      ['API request failed (status 400)', CLI_EXIT_CODES.GENERAL_ERROR],
      ['API request failed (status 409)', CLI_EXIT_CODES.GENERAL_ERROR],
    ];
    for (const [lastError, exitCode] of cases) {
      const slice = await sliceFixture(t);
      slice.respondWith(() => new Response(null, { status: 400 }));
      const { data } = await slice.run();
      const file = getQueueItemPath(data.digestId, slice.baseDir);
      const { failureClass: _dropped, ...legacy } = JSON.parse(fs.readFileSync(file, 'utf8'));
      fs.writeFileSync(file, JSON.stringify({ ...legacy, lastError, attempts: 1 }));
      const second = await slice.run();
      assert.equal(second.exitCode, exitCode, lastError);
      assert.equal(second.data.requestsSent, 0);
      assert.equal(slice.requests(), 1);
    }

    // A 0.1.28 manual item that ran out of retries is resent once.
    const slice = await sliceFixture(t);
    slice.respondWith(() => new Response(null, { status: 503 }));
    const { data } = await slice.run();
    const file = getQueueItemPath(data.digestId, slice.baseDir);
    const { nextRetryAt: _retry, ...pending } = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...pending, status: 'failed', attempts: MAX_CAPTURE_ATTEMPTS,
      lastError: 'API request failed (status 503)' }));
    slice.respondWith(() => Response.json({ ok: true }));
    const resent = await slice.run();
    assert.equal(resent.exitCode, CLI_EXIT_CODES.SUCCESS, resent.data.message);
    assert.equal(slice.requests(), 2);
  });

  it('never hands an automatic slice to the manual flush, which would cancel it', async (t) => {
    const slice = await sliceFixture(t, 'automatic-slice');
    // A SessionEnd hook queued this slice first; it shares the slice digest ID.
    const queued = await queueSessionCapture({ sessionKey: 'automatic-slice', capturedThroughSequence: 1, baseDir: slice.baseDir,
      item: { digestId: 'unused', workspaceId, captureTrigger: 'session_end', authorizationId: credentials.authorizationId,
        consentRevision: 1, policyVersion: '2026-10-18.capture-v2', digestText: 'hook summary' } });
    assert.equal(queued.kind, 'queued');
    const result = await slice.run();
    assert.equal(result.exitCode, CLI_EXIT_CODES.NETWORK_ERROR);
    assert.match(result.data.message, /next lifecycle hook/);
    assert.equal(result.data.digestId, queued.kind === 'queued' ? queued.item.digestId : undefined);
    assert.equal(result.data.requestsSent, 0);
    assert.equal(slice.requests(), 0);
    assert.equal(listQueueItems(slice.baseDir)[0]?.status, 'pending');
  });

  it('requeues an automatic slice that ran out of retries for the hooks to deliver (C3)', async (t) => {
    const slice = await sliceFixture(t, 'exhausted-slice');
    const queued = await queueSessionCapture({ sessionKey: 'exhausted-slice', capturedThroughSequence: 1, baseDir: slice.baseDir,
      item: { digestId: 'unused', workspaceId, captureTrigger: 'session_end', authorizationId: credentials.authorizationId,
        consentRevision: 1, policyVersion: '2026-10-18.capture-v2', digestText: 'hook summary' } });
    assert.equal(queued.kind, 'queued');
    const digestId = queued.kind === 'queued' ? queued.item.digestId : '';
    updateQueueItem(digestId, { status: 'failed', failureClass: 'retry_exhausted', attempts: MAX_CAPTURE_ATTEMPTS,
      lastError: 'API request failed (status 503)' }, slice.baseDir);
    const result = await slice.run();
    assert.equal(result.exitCode, CLI_EXIT_CODES.NETWORK_ERROR, result.data.message);
    assert.equal(result.data.requeuedAutomatic, 1);
    assert.match(result.data.message, /next lifecycle hook/);
    // Requeued, not sent: only the hooks carry its project policy.
    assert.equal(slice.requests(), 0);
    const [item] = listQueueItems(slice.baseDir);
    assert.equal(item?.status, 'pending');
    assert.equal(item?.attempts, 0);
    assert.equal(item?.failureClass, undefined);
  });

  it('retries an existing manual slice even when the queue is at its cap', async (t) => {
    const slice = await sliceFixture(t);
    slice.respondWith(() => new Response(null, { status: 503 }));
    const first = await slice.run();
    assert.equal(first.data.status, 'pending');
    updateQueueItem(first.data.digestId, { nextRetryAt: undefined }, slice.baseDir);
    backlog(slice.baseDir, 50);

    slice.respondWith(() => Response.json({ ok: true }));
    const retried = await slice.run();
    assert.equal(retried.exitCode, CLI_EXIT_CODES.SUCCESS, retried.data.message);
    assert.equal(retried.data.captured, true);
    assert.equal(slice.requests(), 2);
  });

  it('never exits 0 when the queue cap refuses new activity', async (t) => {
    // An automatic backlog: capture now cannot send it and says so.
    const automatic = await sliceFixture(t);
    backlog(automatic.baseDir, 50);
    const refused = await automatic.run();
    assert.equal(refused.exitCode, CLI_EXIT_CODES.GENERAL_ERROR);
    assert.equal(refused.data.captured, false);
    assert.match(refused.data.message, /full of automatic captures/);
    assert.equal(automatic.requests(), 0);
    assert.ok(listQueueItems(automatic.baseDir).every((item) => item.status === 'pending'));

    // A partly manual backlog that still fails is retried and reported, and the slice stays unqueued.
    const manual = await sliceFixture(t);
    backlog(manual.baseDir, 47);
    backlog(manual.baseDir, 3, 'manual');
    manual.respondWith(() => new Response(null, { status: 503 }));
    const stillFull = await manual.run();
    assert.equal(stillFull.exitCode, CLI_EXIT_CODES.GENERAL_ERROR);
    assert.match(stillFull.data.message, /3 manual capture\(s\) are waiting/);
    assert.match(stillFull.data.message, /only `brainmcp capture now`, `brainmcp capture purge-local`, or the 7-day local retention/);
    assert.equal(stillFull.data.retriedEarlier, 3);
    assert.equal(stillFull.data.requestsSent, 3);
    assert.deepEqual(stillFull.data.earlierOutcomes, { delivered: 0, failed: 0, stillQueued: 3 });
    assert.equal(listQueueItems(manual.baseDir).length, 50);

    // Once the manual items deliver, the slice is queued and sent in the same run.
    for (const item of listQueueItems(manual.baseDir)) updateQueueItem(item.digestId, { nextRetryAt: undefined }, manual.baseDir);
    manual.respondWith(() => Response.json({ ok: true }));
    const drained = await manual.run();
    assert.equal(drained.exitCode, CLI_EXIT_CODES.SUCCESS, drained.data.message);
    assert.equal(drained.data.captured, true);
    assert.equal(drained.data.retriedEarlier, 3);
    assert.equal(drained.data.requestsSent, 4);
    assert.equal(manual.requests(), 7);
    // The automatic backlog was never handed to the manual flush.
    assert.equal(listQueueItems(manual.baseDir).filter((item) => item.captureTrigger === 'session_end' && item.status === 'pending').length, 47);
  });

  it('leaves manual items to capture now: a background flush sends none of them', async (t) => {
    const slice = await sliceFixture(t);
    slice.respondWith(() => new Response(null, { status: 503 }));
    const first = await slice.run();
    updateQueueItem(first.data.digestId, { nextRetryAt: undefined }, slice.baseDir);
    backlog(slice.baseDir, 1, 'manual');
    const store = new MemoryCredentialStore();
    await store.set(credentials);
    let requests = 0;
    const background = await flushCaptureQueue({ baseDir: slice.baseDir, allowAutomatic: true, credentials,
      apiClient: new ApiClient({ store, apiUrl: 'https://fixture.invalid', fetchFn: async () => {
        requests += 1;
        return Response.json({ ok: true });
      } }) });
    assert.equal(background.requests, 0);
    assert.equal(requests, 0);
    assert.ok(listQueueItems(slice.baseDir).every((item) => item.status === 'pending'));
  });
});

/** A re-consent to a new capture policy: the version on file is older, so enabling moves the revision. */
function reconsentToNewPolicy(baseDir: string) {
  const prefs = readPreferences(baseDir)!;
  writePreferences({ ...prefs, consent: { ...prefs.consent, policyVersion: '2020-01-01.capture-v0' } }, baseDir);
  enableCapture({ baseDir, workspaceId });
}

describe('capture now requeues across a re-consent (2026-10-19 CLI review)', () => {
  type Data = { requeuedAutomatic?: number; message: string; reconsentCommand?: string };

  async function fixture(t: { after: (fn: () => void) => void }) {
    const baseDir = tempDir(t);
    const cwd = tempDir(t);
    enableCapture({ baseDir, workspaceId });
    await recordSessionEvent({ baseDir, sessionKey: 'reconsent', projectKey: captureProjectKey(cwd), captureRevision: 1,
      workspaceId, isMeaningful: true, assistantSummary: 'Bounded summary' });
    let requests = 0;
    const store = new MemoryCredentialStore();
    await store.set(credentials);
    const apiClient = new ApiClient({ store, apiUrl: 'https://fixture.invalid', fetchFn: async () => {
      requests += 1;
      return Response.json({ ok: true });
    } });
    const exhausted = (digestId: string, digestText = JSON.stringify({ summary: 'hook summary' }), consentRevision = 1) => {
      enqueueCaptureItem({ digestId, workspaceId, captureTrigger: 'session_end', authorizationId: credentials.authorizationId,
        consentRevision, policyVersion: '2026-09-02.capture-v1', digestText, projectRoots: [cwd] }, baseDir);
      updateQueueItem(digestId, { status: 'failed', failureClass: 'retry_exhausted', attempts: MAX_CAPTURE_ATTEMPTS,
        lastError: 'API request failed (status 503)' }, baseDir);
    };
    return { baseDir, cwd, apiClient, exhausted, requests: () => requests };
  }

  it('requeues an item exhausted before a re-consent and re-stamps it so the hooks can send it', async (t) => {
    const f = await fixture(t);
    f.exhausted('before-reconsent');
    // Re-consent (a new capture policy) bumps the consent revision to 2.
    reconsentToNewPolicy(f.baseDir);
    const result = await captureNow({ baseDir: f.baseDir, cwd: f.cwd, apiClient: f.apiClient });
    const data = result.data as Data;
    assert.equal(data.requeuedAutomatic, 1, data.message);
    assert.match(data.message, /Requeued 1 automatic capture/);
    const [item] = listQueueItems(f.baseDir);
    assert.equal(item?.status, 'pending');
    assert.equal(item?.consentRevision, readPreferences(f.baseDir)?.consent.revision);
    assert.equal(f.requests(), 0);
    // The background flush now delivers it.
    const flushed = await flushCaptureQueue({ baseDir: f.baseDir, allowAutomatic: true, credentials, apiClient: f.apiClient });
    assert.equal(flushed.sent, 1);
  });

  it('requeues even when this project has no session ledger', async (t) => {
    const f = await fixture(t);
    f.exhausted('no-ledger-here', undefined, 1);
    const elsewhere = tempDir(t);
    const result = await captureNow({ baseDir: f.baseDir, cwd: elsewhere, apiClient: f.apiClient });
    const data = result.data as Data;
    assert.equal(result.exitCode, CLI_EXIT_CODES.CONFIGURATION_ERROR);
    assert.equal(data.requeuedAutomatic, 1, data.message);
    assert.match(data.message, /No local session ledger .*Requeued 1 automatic capture/);
    assert.equal(listQueueItems(f.baseDir)[0]?.status, 'pending');
    // A dry run changes nothing.
    f.exhausted('dry-run-item', undefined, 1);
    const dry = await captureNow({ baseDir: f.baseDir, cwd: elsewhere, apiClient: f.apiClient, dryRun: true });
    assert.equal((dry.data as Data).requeuedAutomatic, undefined);
    assert.equal(listQueueItems(f.baseDir).find((item) => item.digestId === 'dry-run-item')?.status, 'failed');
  });

  it('keeps an older-consent item with prompts failed when the new consent excludes prompts', async (t) => {
    const f = await fixture(t);
    f.exhausted('with-prompts', JSON.stringify({ summary: 's', prompts: ['a prompt'] }));
    reconsentToNewPolicy(f.baseDir);
    const data = (await captureNow({ baseDir: f.baseDir, cwd: f.cwd, apiClient: f.apiClient })).data as Data;
    assert.equal(data.requeuedAutomatic, undefined, data.message);
    assert.equal(listQueueItems(f.baseDir)[0]?.status, 'failed');
  });

  it('a disable cancels exhausted automatic items, so a later re-consent cannot resurrect them', async (t) => {
    const f = await fixture(t);
    f.exhausted('withdrawn');
    await disableCapture({ baseDir: f.baseDir });
    enableCapture({ baseDir: f.baseDir, workspaceId });
    const data = (await captureNow({ baseDir: f.baseDir, cwd: f.cwd, apiClient: f.apiClient })).data as Data;
    assert.equal(data.requeuedAutomatic, undefined, data.message);
    assert.equal(listQueueItems(f.baseDir)[0]?.status, 'cancelled');
  });

  it('doctor guidance for exhausted items needs no project and says when capture is paused', (t) => {
    const baseDir = tempDir(t);
    writePreferences({ version: 1, enabledWorkspaceId: workspaceId,
      consent: { captureEnabled: true, includePrompts: true, policyVersion: '2026-09-02.capture-v1', revision: 1 } }, baseDir);
    enqueueCaptureItem({ digestId: 'stuck', workspaceId, captureTrigger: 'session_end', authorizationId: 'g', consentRevision: 1,
      policyVersion: '2026-09-02.capture-v1', digestText: 'summary', projectRoots: [baseDir] }, baseDir);
    updateQueueItem('stuck', { status: 'failed', failureClass: 'retry_exhausted', attempts: MAX_CAPTURE_ATTEMPTS }, baseDir);
    const queue = checkQueueStatus(baseDir);
    assert.match(queue.detail, /from any project.*before a capture re-consent/);
    assert.match(queue.detail, /capture is paused, so run "brainmcp capture enable --include-prompts" first/);
    assert.doesNotMatch(`${queue.detail} ${queue.repairGuidance}`, /in the (affected )?project/);
  });
});

describe('re-consent keeps a prompt opt-in visible (2026-10-19 CLI review)', () => {
  it('doctor, status, and capture now name --include-prompts when the old consent had prompts', async (t) => {
    const baseDir = tempDir(t);
    const cwd = tempDir(t);
    const outdated = (includePrompts: boolean) => writePreferences({ version: 1, enabledWorkspaceId: workspaceId,
      consent: { captureEnabled: true, includePrompts, policyVersion: '2026-09-02.capture-v1', revision: 1 } }, baseDir);
    outdated(true);
    const consent = checkConsentPreferences(baseDir);
    assert.match(consent.detail, /brainmcp capture enable --include-prompts/);
    assert.match(consent.repairGuidance ?? '', /brainmcp capture enable --include-prompts/);
    assert.equal((captureStatus({ baseDir }).data as { reconsentCommand?: string }).reconsentCommand, 'brainmcp capture enable --include-prompts');
    await recordSessionEvent({ baseDir, sessionKey: 'prompts', projectKey: captureProjectKey(cwd), captureRevision: 1,
      workspaceId, isMeaningful: true, assistantSummary: 'Bounded summary' });
    const now = await captureNow({ baseDir, cwd });
    assert.match((now.data as { message: string }).message, /brainmcp capture enable --include-prompts/);

    outdated(false);
    assert.doesNotMatch(checkConsentPreferences(baseDir).detail, /--include-prompts/);
    assert.equal((captureStatus({ baseDir }).data as { reconsentCommand?: string }).reconsentCommand, 'brainmcp capture enable');
  });
});

describe('capture now never requeues what a disable withdrew, and only for the capture workspace (2026-10-19 CLI review)', () => {
  type Data = { requeuedAutomatic?: number; message: string };
  const otherWorkspace = '10000000-0000-4000-8000-000000000002';

  async function fixture(t: { after: (fn: () => void) => void }, grantWorkspaces = [workspaceId]) {
    const baseDir = tempDir(t);
    const cwd = tempDir(t);
    enableCapture({ baseDir, workspaceId });
    const store = new MemoryCredentialStore();
    await store.set({ ...credentials, workspaces: grantWorkspaces });
    let requests = 0;
    const apiClient = new ApiClient({ store, apiUrl: 'https://fixture.invalid', fetchFn: async () => {
      requests += 1;
      return Response.json({ ok: true });
    } });
    const exhausted = (digestId: string, consentRevision: number, itemWorkspace = workspaceId) => {
      enqueueCaptureItem({ digestId, workspaceId: itemWorkspace, captureTrigger: 'session_end', authorizationId: credentials.authorizationId,
        consentRevision, policyVersion: '2026-10-18.capture-v2', digestText: JSON.stringify({ summary: 'hook summary' }), projectRoots: [cwd] }, baseDir);
      updateQueueItem(digestId, { status: 'failed', failureClass: 'retry_exhausted', attempts: MAX_CAPTURE_ATTEMPTS,
        lastError: 'API request failed (status 503)' }, baseDir);
    };
    const status = (digestId: string) => listQueueItems(baseDir).find((item) => item.digestId === digestId)?.status;
    return { baseDir, cwd, apiClient, exhausted, status, requests: () => requests };
  }

  /** What `capture disable` in 0.1.38 wrote: it cancelled pending items only and recorded no disable revision. */
  function disableAs0138(baseDir: string) {
    const prefs = readPreferences(baseDir)!;
    writePreferences({ ...prefs, consent: { ...prefs.consent, captureEnabled: false, includePrompts: false,
      revision: (prefs.consent.revision ?? 0) + 1 } }, baseDir);
  }
  function enableAs0138(baseDir: string) {
    const prefs = readPreferences(baseDir)!;
    writePreferences({ ...prefs, consent: { ...prefs.consent, captureEnabled: true, revision: (prefs.consent.revision ?? 0) + 1 } }, baseDir);
  }

  it('an item a 0.1.38 disable left failed stays failed after a later enable (enable r1, disable r2, enable r3)', async (t) => {
    const f = await fixture(t);
    f.exhausted('withdrawn-by-0.1.38', 1);
    disableAs0138(f.baseDir);
    assert.equal(f.status('withdrawn-by-0.1.38'), 'failed');
    enableCapture({ baseDir: f.baseDir, workspaceId });
    assert.equal(readPreferences(f.baseDir)?.consent.revision, 3);
    // The enable after an unrecorded disable records it.
    assert.equal(readPreferences(f.baseDir)?.consent.lastDisabledRevision, 2);
    const data = (await captureNow({ baseDir: f.baseDir, cwd: f.cwd, apiClient: f.apiClient })).data as Data;
    assert.equal(data.requeuedAutomatic, undefined, data.message);
    assert.equal(f.status('withdrawn-by-0.1.38'), 'failed');
    assert.equal(f.requests(), 0);
  });

  it('with no disable on record (0.1.38 disabled and re-enabled), an item more than one revision old is not requeued', async (t) => {
    const f = await fixture(t);
    f.exhausted('two-revisions-old', 1);
    disableAs0138(f.baseDir);
    enableAs0138(f.baseDir);
    assert.equal(readPreferences(f.baseDir)?.consent.lastDisabledRevision, undefined);
    const data = (await captureNow({ baseDir: f.baseDir, cwd: f.cwd, apiClient: f.apiClient })).data as Data;
    assert.equal(data.requeuedAutomatic, undefined, data.message);
    assert.equal(f.status('two-revisions-old'), 'failed');
  });

  it('after a recorded disable, only items queued since the next enable are requeued, across later re-consents', async (t) => {
    const f = await fixture(t);
    f.exhausted('before-disable', 1);
    await disableCapture({ baseDir: f.baseDir });
    assert.equal(readPreferences(f.baseDir)?.consent.lastDisabledRevision, 2);
    // A failed item the disable did not cancel (written by another process meanwhile) is still withdrawn.
    f.exhausted('also-before-disable', 1);
    enableCapture({ baseDir: f.baseDir, workspaceId });
    f.exhausted('after-enable', 3);
    reconsentToNewPolicy(f.baseDir);
    reconsentToNewPolicy(f.baseDir);
    assert.equal(readPreferences(f.baseDir)?.consent.revision, 5);
    const data = (await captureNow({ baseDir: f.baseDir, cwd: f.cwd, apiClient: f.apiClient })).data as Data;
    assert.equal(data.requeuedAutomatic, 1, data.message);
    assert.equal(f.status('after-enable'), 'pending');
    assert.equal(f.status('also-before-disable'), 'failed');
    assert.equal(f.status('before-disable'), 'cancelled');
  });

  it('decides each revision gap by the rule documented on consentRevisionAllowsRequeue', () => {
    const prefs = (revision: number, lastDisabledRevision?: number) => ({ version: 1 as const, consent: { captureEnabled: true,
      includePrompts: false, policyVersion: 'p', revision, ...(lastDisabledRevision !== undefined ? { lastDisabledRevision } : {}) } });
    assert.equal(consentRevisionAllowsRequeue(3, prefs(3)), true);
    assert.equal(consentRevisionAllowsRequeue(2, prefs(3)), true);
    assert.equal(consentRevisionAllowsRequeue(1, prefs(3)), false);
    assert.equal(consentRevisionAllowsRequeue(1, prefs(5, 2)), false);
    assert.equal(consentRevisionAllowsRequeue(2, prefs(5, 2)), false);
    assert.equal(consentRevisionAllowsRequeue(3, prefs(5, 2)), true);
    assert.equal(consentRevisionAllowsRequeue(undefined, prefs(3)), false);
    assert.equal(consentRevisionAllowsRequeue(4, prefs(3)), false);
  });

  it('`--workspace <other>` requeues only the capture workspace\'s items, which the hooks can deliver', async (t) => {
    const f = await fixture(t, [workspaceId, otherWorkspace]);
    f.exhausted('capture-workspace', 1);
    f.exhausted('other-workspace', 1, otherWorkspace);
    const elsewhere = tempDir(t);
    const data = (await captureNow({ baseDir: f.baseDir, cwd: elsewhere, apiClient: f.apiClient, workspace: otherWorkspace })).data as Data;
    assert.equal(data.requeuedAutomatic, 1, data.message);
    assert.equal(f.status('capture-workspace'), 'pending');
    // The flush would cancel this one (not the capture workspace), so it is left as it was.
    assert.equal(f.status('other-workspace'), 'failed');
  });

  it('requeues from a project whose binding conflicts with the capture workspace', async (t) => {
    const f = await fixture(t);
    f.exhausted('from-any-project', 1);
    const project = tempDir(t);
    await recordSessionEvent({ baseDir: f.baseDir, sessionKey: 'bound-elsewhere', projectKey: captureProjectKey(project), captureRevision: 1,
      workspaceId, isMeaningful: true, assistantSummary: 'Bounded summary' });
    fs.writeFileSync(path.join(project, '.brainmcp.json'), JSON.stringify({ workspaceId: otherWorkspace }));
    const result = await captureNow({ baseDir: f.baseDir, cwd: project, apiClient: f.apiClient });
    const data = result.data as Data;
    assert.equal(result.exitCode, CLI_EXIT_CODES.PERMISSION_DENIED);
    assert.match(data.message, /binds this project to workspace/);
    assert.equal(data.requeuedAutomatic, 1, data.message);
    assert.equal(f.status('from-any-project'), 'pending');
    assert.equal(f.requests(), 0);
  });
});
