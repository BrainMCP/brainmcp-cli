import assert from 'node:assert/strict';
import { describe, it, beforeEach, afterEach } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  writeAtomic0600,
  readSafeJson,
  ensureDirectory0700,
  assertNotSymlink,
  writePreferences,
} from './storage.js';
import {
  acquireSessionLock,
  withSessionLock,
  getSessionLockPath,
} from './lock.js';
import {
  loadSessionLedger,
  saveSessionLedger,
  recordSessionEvent,
  parseBrainToolResult,
  loadMostRecentSessionLedger,
  hostSessionHasBlockedRoot,
  markHostSessionBlockedRoot,
  queueSessionCapture,
  setAsideUncapturableSlice,
  sessionSliceDigestId,
} from './session.js';
import {
  enqueueCaptureItem,
  listQueueItems,
} from './queue.js';
import {
  scrubMetadata,
} from './diagnostics.js';
import {
  pruneLocalState,
} from './retention.js';
import {
  installRuntimeBundle,
  installRuntimeShim,
  listInstalledRuntimes,
  pruneUnreferencedRuntimes,
  readRuntimeShimTarget,
  removeRuntimeVersion,
  renderRuntimeShim,
  runtimeShimTargetVersion,
} from './installer.js';
import {
  DEFAULT_EVENT_TIMEOUT_MS,
  dispatchHookEvent,
  readBoundedStdin,
} from './hook-dispatcher.js';
import { SESSION_START_REPORT_MARGIN_MS, SESSION_START_TIMEOUT_MS } from './orient.js';
import {
  checkCredentialHealth,
  checkRuntimeDrift,
  checkConsentPreferences,
  checkQueueStatus,
  checkCompanionApiTarget,
} from './doctor-checks.js';
import { ApiClient } from '../lib/api-client.js';
import { MemoryCredentialStore, type StoredCredentials } from '../lib/credentials.js';
import { OAuthClient } from '../lib/oauth-client.js';
import { disableCapture, enableCapture, readProjectCaptureRestrictions } from './capture.js';
import { Readable } from 'node:stream';

describe('Hook Runtime Core and Transactional State (AHI-050)', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-runtime-test-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  describe('AHI-054: Hardened Storage, 0700/0600 Permissions, Symlink Refusal, Atomic Writes', () => {
    it('creates directories with 0700 and files with 0600 permissions', () => {
      const subDir = path.join(tempDir, 'secure-dir');
      ensureDirectory0700(subDir);
      assert.ok(fs.existsSync(subDir));

      if (process.platform !== 'win32') {
        const dirStat = fs.lstatSync(subDir);
        assert.equal(dirStat.mode & 0o777, 0o700);
      }

      const filePath = path.join(subDir, 'test.json');
      writeAtomic0600(filePath, JSON.stringify({ ok: true }));
      assert.ok(fs.existsSync(filePath));

      if (process.platform !== 'win32') {
        const fileStat = fs.lstatSync(filePath);
        assert.equal(fileStat.mode & 0o777, 0o600);
      }

      const read = readSafeJson<{ ok: boolean }>(filePath);
      assert.equal(read?.ok, true);
    });

    it('refuses symlinks and fails closed', () => {
      const realFile = path.join(tempDir, 'real.json');
      fs.writeFileSync(realFile, '{"hello":"world"}');

      const symlinkPath = path.join(tempDir, 'symlink.json');
      fs.symlinkSync(realFile, symlinkPath);

      assert.throws(
        () => assertNotSymlink(symlinkPath),
        /Security violation: .* is a symbolic link/
      );

      assert.throws(
        () => readSafeJson(symlinkPath),
        /Security violation/
      );

      assert.throws(
        () => writeAtomic0600(symlinkPath, '{"exploit":true}'),
        /Security violation/
      );
    });

    it('rejects a broken blocked-session marker and allows a missing one', { skip: process.platform === 'win32' }, () => {
      const session = 'restricted-session';
      assert.equal(hostSessionHasBlockedRoot(session, tempDir), false);
      markHostSessionBlockedRoot(session, tempDir);
      assert.equal(hostSessionHasBlockedRoot(session, tempDir), true);
      const marker = path.join(tempDir, 'blocked-host-sessions', `${session}.json`);
      fs.unlinkSync(marker);
      fs.symlinkSync(path.join(tempDir, 'unavailable.json'), marker);
      assert.throws(() => hostSessionHasBlockedRoot(session, tempDir), /is a symbolic link/);
    });

    it('fails closed on corrupt schema or invalid JSON', () => {
      const corruptPath = path.join(tempDir, 'corrupt.json');
      fs.writeFileSync(corruptPath, 'not-valid-json{{{');
      fs.chmodSync(corruptPath, 0o600);

      assert.throws(
        () => readSafeJson(corruptPath),
        /Corrupt or invalid JSON/
      );

      // V8's SyntaxError quotes the input; the wrapped error must not.
      fs.writeFileSync(corruptPath, '{"prompt": brain_fake_secret_prompt_text}');
      assert.throws(
        () => readSafeJson(corruptPath),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /Corrupt or invalid JSON in .*: file is not valid JSON/);
          assert.ok(!error.message.includes('brain_fake'), error.message);
          return true;
        }
      );
    });
  });

  describe('AHI-057: Per-Session Lock and Stale-Lock Recovery', () => {
    it('respects active locks and recovers stale locks', async () => {
      const lockPath = getSessionLockPath('session-1', tempDir);

      // Acquire first lock
      const lock1 = await acquireSessionLock('session-1', { baseDir: tempDir, timeoutMs: 500 });
      assert.ok(fs.existsSync(lockPath));

      // Second acquire should time out while lock1 is held
      await assert.rejects(
        async () => {
          await acquireSessionLock('session-1', { baseDir: tempDir, timeoutMs: 100 });
        },
        /Timed out waiting for session lock/
      );

      lock1.release();
      assert.ok(!fs.existsSync(lockPath));

      // Simulate a stale lock from an old dead PID
      const staleMeta = {
        pid: 9999999, // Unlikely to exist
        createdAt: Date.now() - 15000, // 15 seconds ago
        sessionId: 'session-1',
      };
      fs.writeFileSync(lockPath, JSON.stringify(staleMeta), { mode: 0o600 });

      // Should recover the stale lock and acquire successfully
      const lock2 = await acquireSessionLock('session-1', { baseDir: tempDir, timeoutMs: 500 });
      assert.ok(fs.existsSync(lockPath));
      lock2.release();
    });

    it('never removes a live lock that replaced the stale one it read', async (t) => {
      const lockPath = getSessionLockPath('session-race', tempDir);
      const stale = JSON.stringify({ pid: 9999999, createdAt: Date.now() - 15000, sessionId: 'session-race', owner: 'stale' });
      // Contender A already took the stale lock over and holds its own.
      const holder = await acquireSessionLock('session-race', { baseDir: tempDir, timeoutMs: 500 });
      const live = fs.readFileSync(lockPath, 'utf8');
      // Contender B read the stale lock just before A replaced it.
      const readFileSync = fs.readFileSync;
      let served = false;
      t.mock.method(fs, 'readFileSync', ((...args: Parameters<typeof fs.readFileSync>) => {
        if (!served && args[0] === lockPath) {
          served = true;
          return stale;
        }
        return readFileSync(...args);
      }) as typeof fs.readFileSync);
      await assert.rejects(acquireSessionLock('session-race', { baseDir: tempDir, timeoutMs: 100 }), /Timed out waiting for session lock/);
      t.mock.restoreAll();
      assert.ok(served);
      assert.equal(fs.readFileSync(lockPath, 'utf8'), live);
      assert.deepEqual(fs.readdirSync(path.dirname(lockPath)).filter((name) => name.includes('.stale.')), []);
      holder.release();
      assert.ok(!fs.existsSync(lockPath));
    });

    it('executes critical section under withSessionLock', async () => {
      let executed = false;
      const res = await withSessionLock(
        'session-critical',
        async () => {
          executed = true;
          return 'result-42';
        },
        { baseDir: tempDir }
      );

      assert.equal(executed, true);
      assert.equal(res, 'result-42');
      assert.ok(!fs.existsSync(getSessionLockPath('session-critical', tempDir)));
    });
  });

  describe('AHI-055: Monotonic Sequences and Concurrency Safety', () => {
    it('parallel event writes preserve all monotonic sequence counters and never corrupt JSON', async () => {
      const sessionKey = 'concurrent-session';

      // Run 20 concurrent event recordings
      const promises = Array.from({ length: 20 }, (_, i) =>
        recordSessionEvent({
          sessionKey,
          baseDir: tempDir,
          isMeaningful: i % 2 === 0,
          editedPath: `/workspace/src/file_${i % 5}.ts`,
          prompt: i === 0 ? 'Initial prompt' : undefined,
          persistPrompts: i === 0,
        })
      );

      await Promise.all(promises);

      const finalLedger = loadSessionLedger(sessionKey, tempDir);
      assert.equal(finalLedger.eventSequence, 20);
      assert.ok((finalLedger.lastMeaningfulSequence ?? 0) > 0);
      assert.ok(finalLedger.editedPaths.length > 0);
      assert.ok(finalLedger.editedPaths.length <= 5);
      assert.equal(finalLedger.prompts?.length, 1);
    });

    it('duplicate or out-of-order events do not lower sequence counters', async () => {
      const sessionKey = 'monotonic-session';
      const initial = loadSessionLedger(sessionKey, tempDir);
      initial.eventSequence = 10;
      initial.lastMeaningfulSequence = 8;
      initial.lastSuccessfulWriteBackSequence = 5;
      saveSessionLedger(sessionKey, initial, tempDir);

      const updated = await recordSessionEvent({
        sessionKey,
        baseDir: tempDir,
        isMeaningful: true,
      });

      assert.equal(updated.eventSequence, 11);
      assert.equal(updated.lastMeaningfulSequence, 11);
      assert.equal(updated.lastSuccessfulWriteBackSequence, 5);
    });
  });

  describe('Session slice reservation (P6.1)', () => {
    const workspaceId = 'e1da9473-fa61-407d-ada9-0b0df4713a11';
    const item = (captureTrigger: 'manual' | 'session_end' = 'manual') => ({ digestId: 'random-payload-id', workspaceId,
      captureTrigger, authorizationId: 'grant-a', consentRevision: 1, policyVersion: 'v1', digestText: '{"clientDigestId":"x"}' });

    it('leaves an old slice unreserved if consent changes while it waits for the queue', async () => {
      enableCapture({ baseDir: tempDir, workspaceId });
      await recordSessionEvent({ sessionKey: 'waiting', baseDir: tempDir, isMeaningful: true });
      const lock = await acquireSessionLock('capture-queue', { baseDir: tempDir });
      const waiting = queueSessionCapture({ sessionKey: 'waiting', capturedThroughSequence: 1, baseDir: tempDir, item: item('session_end') });
      const disabled = disableCapture({ baseDir: tempDir });
      try {
        enableCapture({ baseDir: tempDir, workspaceId });
      } finally {
        lock.release();
      }
      const [reserved] = await Promise.all([waiting, disabled]);
      assert.deepEqual(reserved, { kind: 'consent_changed' });
      assert.equal(listQueueItems(tempDir).length, 0);
      assert.equal(loadSessionLedger('waiting', tempDir).lastCapturedSequence, undefined);
    });

    it('tells a full queue apart from a slice that was already captured', async () => {
      enableCapture({ baseDir: tempDir, workspaceId });
      await recordSessionEvent({ sessionKey: 'slice', baseDir: tempDir, isMeaningful: true });
      for (let index = 0; index < 50; index += 1) {
        enqueueCaptureItem({ ...item('session_end'), digestId: `backlog-${index}` }, tempDir);
      }
      const full = await queueSessionCapture({ sessionKey: 'slice', capturedThroughSequence: 1, baseDir: tempDir, item: item() });
      assert.deepEqual(full, { kind: 'queue_full' });
      // Nothing was reserved, so the slice is still uncaptured.
      assert.equal(loadSessionLedger('slice', tempDir).lastCapturedSequence, undefined);

      for (const queued of listQueueItems(tempDir)) fs.unlinkSync(path.join(tempDir, 'queue', `${queued.digestId}.json`));
      const queued = await queueSessionCapture({ sessionKey: 'slice', capturedThroughSequence: 1, baseDir: tempDir, item: item() });
      assert.equal(queued.kind, 'queued');
      const expectedId = sessionSliceDigestId({ sessionKey: 'slice', capturedThroughSequence: 1, authorizationId: 'grant-a',
        consentRevision: 1, workspaceId });
      assert.equal(queued.kind === 'queued' && queued.item.digestId, expectedId);
      assert.equal(JSON.parse(listQueueItems(tempDir)[0]!.digestText).clientDigestId, expectedId);

      const again = await queueSessionCapture({ sessionKey: 'slice', capturedThroughSequence: 1, baseDir: tempDir, item: item('session_end') });
      assert.deepEqual(again, { kind: 'already_captured', capturedThroughSequence: 1 });
    });

    it('clears exactly the slice it queued and keeps subsequent content with its own folders', async () => {
      enableCapture({ baseDir: tempDir, workspaceId });
      const record = (sessionKey: string, prompt: string, root: string) => recordSessionEvent({ sessionKey, baseDir: tempDir,
        isMeaningful: true, prompt, persistPrompts: true, contentRoots: [root], captureRevision: 1, workspaceId });
      const built = await record('cleared', 'Plan the migration', '/work/a');
      await queueSessionCapture({ sessionKey: 'cleared', capturedThroughSequence: built.eventSequence,
        contentThroughSequence: built.eventSequence, baseDir: tempDir, item: item('session_end') });
      const cleared = loadSessionLedger('cleared', tempDir);
      assert.deepEqual([cleared.prompts, cleared.contentRoots, cleared.lastContentSequence], [[], undefined, undefined]);
      assert.equal(cleared.lastCapturedSequence, built.eventSequence);

      // A prompt from another folder lands between building the digest and queuing it: the slice
      // only that later prompt and its folder should remain for the next boundary.
      const a = path.join(tempDir, 'a');
      const b = path.join(tempDir, 'b');
      fs.mkdirSync(a);
      fs.mkdirSync(b);
      const snapshot = await record('raced', 'Plan the migration', a);
      await record('raced', 'List the risks', b);
      await queueSessionCapture({ sessionKey: 'raced', capturedThroughSequence: snapshot.eventSequence,
        contentThroughSequence: snapshot.eventSequence, baseDir: tempDir, item: { ...item('session_end'), digestId: 'raced' } });
      fs.writeFileSync(path.join(a, '.brainmcp.json'), JSON.stringify({ capture: false }));
      const clearedAfterOptOut = await setAsideUncapturableSlice({
        sessionKey: 'raced', baseDir: tempDir, restricted: (roots) => roots.some((root) => readProjectCaptureRestrictions(root).captureDisabled),
      });
      assert.equal(clearedAfterOptOut, false);
      const kept = loadSessionLedger('raced', tempDir);
      assert.deepEqual(kept.prompts, ['List the risks']);
      assert.deepEqual(kept.contentRoots, [b]);
    });

    it('returns the existing item when a crash left the ledger behind the queue', async () => {
      enableCapture({ baseDir: tempDir, workspaceId });
      await recordSessionEvent({ sessionKey: 'crashed', baseDir: tempDir, isMeaningful: true });
      const first = await queueSessionCapture({ sessionKey: 'crashed', capturedThroughSequence: 1, baseDir: tempDir, item: item() });
      const ledger = loadSessionLedger('crashed', tempDir);
      saveSessionLedger('crashed', { ...ledger, lastCapturedSequence: undefined }, tempDir);
      const retried = await queueSessionCapture({ sessionKey: 'crashed', capturedThroughSequence: 1, baseDir: tempDir, item: item() });
      assert.equal(retried.kind, 'existing');
      assert.equal(retried.kind === 'existing' && first.kind === 'queued' && retried.item.digestId === first.item.digestId, true);
      assert.equal(listQueueItems(tempDir).length, 1);
    });

    it('derives one slice ID whatever the trigger, and a new one per sequence, grant, consent, or workspace', () => {
      const base = { sessionKey: 's', capturedThroughSequence: 3, authorizationId: 'grant-a', consentRevision: 1, workspaceId };
      const id = sessionSliceDigestId(base);
      assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
      assert.equal(sessionSliceDigestId({ ...base }), id);
      for (const changed of [{ capturedThroughSequence: 4 }, { authorizationId: 'grant-b' }, { consentRevision: 2 },
        { workspaceId: '10000000-0000-4000-8000-000000000001' }, { sessionKey: 't' }]) {
        assert.notEqual(sessionSliceDigestId({ ...base, ...changed }), id, JSON.stringify(changed));
      }
    });
  });

  describe('Latest-ledger discovery (P6.3)', () => {
    const projectKey = 'a'.repeat(64);
    const otherProject = 'b'.repeat(64);
    const writeLedger = (name: string, key: string, minutesAgo: number) => {
      const at = new Date(Date.now() - minutesAgo * 60_000);
      const sessionsDir = path.join(tempDir, 'sessions');
      ensureDirectory0700(sessionsDir);
      const file = path.join(sessionsDir, `${name}.json`);
      writeAtomic0600(file, JSON.stringify({ version: 1, sessionKey: name, createdAt: at.toISOString(), lastEventAt: at.toISOString(),
        eventSequence: 1, editedPaths: [], deliveryIds: [], projectKey: key }));
      fs.utimesSync(file, at, at);
      return file;
    };

    it('finds the newest ledger for the project among random names, other projects, and unsafe entries', () => {
      // Hash-like names that sort before the newest ledger, all older than it.
      for (let index = 0; index < 20; index += 1) writeLedger(`0${index.toString(16).padStart(63, '0')}`, projectKey, 600 + index);
      writeLedger('f'.repeat(64), projectKey, 5);
      writeLedger('8'.repeat(64), otherProject, 1);
      writeLedger('9'.repeat(64), otherProject, 2);
      // A symlink and a directory named like ledgers, both newest by mtime, are skipped.
      const target = writeLedger('7'.repeat(64), projectKey, 900);
      fs.symlinkSync(target, path.join(tempDir, 'sessions', `${'6'.repeat(64)}.json`));
      fs.mkdirSync(path.join(tempDir, 'sessions', `${'5'.repeat(64)}.json`));

      assert.equal(loadMostRecentSessionLedger(tempDir, projectKey)?.sessionKey, 'f'.repeat(64));
      // The cap applies after sorting by mtime: the three newest files include it.
      assert.equal(loadMostRecentSessionLedger(tempDir, projectKey, { maxLedgers: 3 })?.sessionKey, 'f'.repeat(64));
      // With room for only the two newest files (other projects), nothing older is read.
      assert.equal(loadMostRecentSessionLedger(tempDir, projectKey, { maxLedgers: 2 }), null);
      assert.equal(loadMostRecentSessionLedger(tempDir, otherProject, { maxLedgers: 2 })?.sessionKey, '8'.repeat(64));
    });
  });

  describe('AHI-056: Structured Brain Tool Results Parser', () => {
    it('keeps withdrawn and superseded proposal replays out of successful write-back', () => {
      for (const status of ['withdrawn', 'superseded']) {
        const data = { proposalId: 'p1', status, reviewState: status, idempotentReplay: true, applied: false };
        assert.deepEqual(parseBrainToolResult('mcp__brain__brain_remember', {
          structuredContent: { kind: 'change_proposal', data },
        }), { isWriteBack: false, status });
      }
    });
    it('distinguishes proposal created, applied, and idempotent from failed calls and digests', () => {
      // 1. Proposal applied
      const applied = parseBrainToolResult('brain_change_propose', {
        proposal: { id: 'p1', status: 'applied' },
      });
      assert.equal(applied.isWriteBack, true);
      assert.equal(applied.actionKind, 'proposal_applied');

      // 2. Proposal idempotent
      const idempotent = parseBrainToolResult('brain_remember', {
        id: 'p2',
        status: 'applied',
        idempotent: true,
      });
      assert.equal(idempotent.isWriteBack, true);
      assert.equal(idempotent.actionKind, 'idempotent');

      // 3. Proposal created (pending review)
      const pending = parseBrainToolResult('brain_amend', {
        proposal: { id: 'p3', status: 'pending_review' },
      });
      assert.equal(pending.isWriteBack, true);
      assert.equal(pending.actionKind, 'proposal_created');

      // 4. Tags set
      const tags = parseBrainToolResult('brain_tags_set', { proposalId: 'tags-proposal', status: 'pending' });
      assert.equal(tags.isWriteBack, true);
      assert.equal(tags.actionKind, 'proposal_created');
      assert.equal(parseBrainToolResult('brain_tags_set', { ok: true }).isWriteBack, false);

      // 5. Failed proposal
      const failed = parseBrainToolResult('brain_change_propose', {
        status: 'rejected',
        reason: 'Violates guideline',
      });
      assert.equal(failed.isWriteBack, false);

      // 6. MCP Error response
      const errorRes = parseBrainToolResult('brain_change_propose', {
        isError: true,
        error: 'Timeout',
      });
      assert.equal(errorRes.isWriteBack, false);

      // 7. Plain text / non-json output
      const plainText = parseBrainToolResult('brain_change_propose', 'I changed the graph');
      assert.equal(plainText.isWriteBack, false);

      // 8. Digest captures NEVER count as graph write-back
      const digest = parseBrainToolResult('brain_session_digest', { ok: true, digestId: 'd1' });
      assert.equal(digest.isWriteBack, false);

      const digestPending = parseBrainToolResult('brain_digest_pending', { count: 1 });
      assert.equal(digestPending.isWriteBack, false);
    });
  });

  describe('AHI-053: Bounded Stdin, Event Dispatch, and SessionEnd Local Queue Commit', () => {
    it('bounds stdin size and rejects oversized input', async () => {
      const stream = new Readable();
      stream.push('a'.repeat(2000));
      stream.push(null);

      await assert.rejects(
        async () => {
          await readBoundedStdin(stream, 1000);
        },
        /Input exceeded maximum size limit/
      );
    });

    it('SessionEnd does not queue when capture is disabled', async () => {
      const res = await dispatchHookEvent(
        {
          client: 'claude-code',
          event: 'SessionEnd',
          sessionKey: 's_end_test',
          assistantText: 'Session concluded successfully',
          workspaceRoots: ['/path/to/project'],
        },
        { baseDir: tempDir }
      );

      assert.equal(res.handled, true);
      assert.equal(res.emptyFallback, false);

      const queue = listQueueItems(tempDir);
      assert.equal(queue.length, 0);
    });

    it('dormant lifecycle hooks persist no ledger before capture consent', async () => {
      await dispatchHookEvent(
        {
          client: 'claude-code',
          event: 'UserPromptSubmit',
          sessionKey: 'dormant-session',
          prompt: 'must not be persisted',
          cwd: '/path/to/project',
        },
        { baseDir: tempDir }
      );
      await dispatchHookEvent(
        {
          client: 'vscode',
          event: 'SessionStart',
          sessionKey: 'orientation-only-session',
          cwd: '/path/to/project',
        },
        {
          baseDir: tempDir,
          apiClient: {
            getEffectiveCredentials: async () => null,
          } as unknown as ApiClient,
          credentials: null,
        }
      );
      assert.equal(fs.existsSync(path.join(tempDir, 'sessions')), false);
    });

    it('gives SessionStart orientation its own budget beyond the default event deadline', async () => {
      // 2026-10-02: a fixed 800 ms request inside a 1 s deadline timed out about
      // half of warm starts. An orient answer past the default deadline must land.
      const workspaceId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const credentials = {
        version: 1,
        authType: 'oauth',
        accessToken: 'fixture',
        defaultWorkspaceId: workspaceId,
        updatedAt: new Date().toISOString(),
      } as const;
      const requestTimeouts: Array<number | undefined> = [];
      const res = await dispatchHookEvent(
        { client: 'claude-code', event: 'SessionStart', sessionKey: 'slow-orient', cwd: tempDir },
        {
          baseDir: tempDir,
          credentials,
          apiClient: {
            getEffectiveCredentials: async () => credentials,
            request: async (_path: string, options: { timeoutMs?: number; signal?: AbortSignal }) => {
              requestTimeouts.push(options.timeoutMs);
              await new Promise((resolve) => setTimeout(resolve, DEFAULT_EVENT_TIMEOUT_MS + 200));
              options.signal?.throwIfAborted();
              return { workspace: { id: workspaceId, name: 'Slow workspace' } };
            },
          } as unknown as ApiClient,
        }
      );
      assert.equal(res.handled, true);
      assert.equal(requestTimeouts.length, 1);
      assert.ok(requestTimeouts[0]! > DEFAULT_EVENT_TIMEOUT_MS);
      assert.ok(requestTimeouts[0]! <= SESSION_START_TIMEOUT_MS - SESSION_START_REPORT_MARGIN_MS);
      assert.match(JSON.stringify(res.outputPayload), /Slow workspace/);
    });

    it('moves the dispatch deadline for orientation before a token refresh, up to its cap', async () => {
      // 2026-10-12: a 3.9 s refresh outlasted the 3.7 s request budget on its own.
      // Scaled down: a 600 ms dispatch budget (300 ms for requests), a 400 ms
      // refresh, a 350 ms /orient, and a 5 s cap: room for a busy machine (the gate
      // runs every package at once) to stretch the 750 ms of work.
      const workspaceId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const tokenEndpoint = 'https://dash.brainmcp.ai/api/auth/oauth2/token';
      const dispatchWith = async (expiresInMs: number) => {
        const credentials: StoredCredentials = {
          version: 1, authType: 'oauth', accessToken: 'old-token', refreshToken: 'old-refresh', authorizationId: 'grant-a',
          userId: 'user-a', scopes: ['graph:read'], defaultWorkspaceId: workspaceId, tokenEndpoint,
          expiresAt: new Date(Date.now() + expiresInMs).toISOString(), updatedAt: new Date().toISOString(),
        };
        const store = new MemoryCredentialStore();
        await store.set(credentials);
        const fetchFn: typeof fetch = async (input) => {
          const isToken = String(input) === 'https://api.brainmcp.ai/api/auth/oauth2/token';
          await new Promise((resolve) => setTimeout(resolve, isToken ? 400 : 350));
          return isToken
            ? Response.json({ access_token: 'new-token', refresh_token: 'new-refresh', token_type: 'Bearer', expires_in: 3600, scope: 'graph:read' })
            : Response.json({ workspace: { id: workspaceId, name: 'Slow workspace' } });
        };
        const apiClient = new ApiClient({
          store, apiUrl: 'https://api.brainmcp.ai', fetchFn,
          oauthClient: new OAuthClient({ issuerUrl: 'https://mcp.brainmcp.ai', fetchFn }),
        });
        const startedAt = Date.now();
        const res = await dispatchHookEvent(
          { client: 'claude-code', event: 'SessionStart', sessionKey: 'refresh-orient', cwd: tempDir },
          { baseDir: tempDir, timeoutMs: 600, maxTimeoutMs: 5_000, credentials, apiClient }
        );
        return { res, elapsedMs: Date.now() - startedAt };
      };

      const refreshed = await dispatchWith(-60_000);
      assert.equal(refreshed.res.handled, true);
      assert.match(JSON.stringify(refreshed.res.outputPayload), /Slow workspace/);
      assert.ok(refreshed.elapsedMs > 600 && refreshed.elapsedMs < 5_000, `${refreshed.elapsedMs} ms`);

      // Without a refresh the same slow /orient still stops at the normal deadline: under
      // the 5 s cap it would have succeeded, so the timeout is the proof, not the elapsed time.
      const fresh = await dispatchWith(60 * 60_000);
      assert.match(JSON.stringify(fresh.res.outputPayload), /companion orientation failed \(timeout\)/);
      assert.ok(fresh.elapsedMs < 5_000, `${fresh.elapsedMs} ms`);
    });

    it('reports a timed-out SessionStart orientation instead of returning nothing', async () => {
      const workspaceId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const credentials = {
        version: 1,
        authType: 'oauth',
        accessToken: 'fixture',
        defaultWorkspaceId: workspaceId,
        updatedAt: new Date().toISOString(),
      } as const;
      const res = await dispatchHookEvent(
        { client: 'claude-code', event: 'SessionStart', sessionKey: 'hung-orient', cwd: tempDir },
        {
          baseDir: tempDir,
          timeoutMs: SESSION_START_REPORT_MARGIN_MS + 300,
          credentials,
          apiClient: {
            getEffectiveCredentials: async () => credentials,
            // Behaves like ApiClient: the request rejects when its own timeout elapses.
            request: (_path: string, options: { timeoutMs?: number }) =>
              new Promise((_, reject) => setTimeout(() => reject(new Error('Request timed out')), options.timeoutMs)),
          } as unknown as ApiClient,
        }
      );
      assert.equal(res.handled, true);
      assert.match(JSON.stringify(res.outputPayload), /companion orientation failed \(timeout\)/);
    });

    it('write-back nudge blocks once per new meaningful sequence without capture', async () => {
      await dispatchHookEvent(
        {
          client: 'claude-code',
          event: 'UserPromptSubmit',
          sessionKey: 'nudge-session',
          prompt: 'meaningful task',
          nudgeLedger: true,
        },
        { baseDir: tempDir }
      );
      const first = await dispatchHookEvent(
        { client: 'claude-code', event: 'StopNudge', sessionKey: 'nudge-session' },
        { baseDir: tempDir }
      );
      assert.equal(first.outputPayload?.decision, 'block');
      const second = await dispatchHookEvent(
        { client: 'claude-code', event: 'StopNudge', sessionKey: 'nudge-session' },
        { baseDir: tempDir }
      );
      assert.deepEqual(second.outputPayload, {});
    });

    it('SessionEnd queues locally only after capture is enabled with a workspace UUID', async () => {
      enableCapture({ baseDir: tempDir });
      writePreferences(
        {
          version: 1,
          consent: {
            captureEnabled: true,
            includePrompts: false,
            policyVersion: '2026-10-18.capture-v2',
          },
          enabledWorkspaceId: 'e1da9473-fa61-407d-ada9-0b0df4713a11',
        },
        tempDir
      );

      const credentials = {
        version: 1 as const,
        authType: 'oauth' as const,
        accessToken: 'test-access',
        authorizationId: 'authorization-1',
        scopes: ['digests:write'],
        workspaces: ['e1da9473-fa61-407d-ada9-0b0df4713a11'],
        updatedAt: new Date().toISOString(),
      };
      const apiClient = {
        getEffectiveCredentials: async () => credentials,
        request: async () => ({ ok: true }),
      } as unknown as ApiClient;

      await dispatchHookEvent(
        {
          client: 'claude-code',
          event: 'UserPromptSubmit',
          sessionKey: 's_end_enabled',
          prompt: 'do meaningful work',
          cwd: '/path/to/project',
        },
        { baseDir: tempDir, apiClient, credentials }
      );

      const res = await dispatchHookEvent(
        {
          client: 'claude-code',
          event: 'SessionEnd',
          sessionKey: 's_end_enabled',
          assistantText: 'Session concluded successfully',
          workspaceRoots: ['/path/to/project'],
        },
        { baseDir: tempDir, apiClient, credentials }
      );

      assert.equal(res.handled, true);
      const queue = listQueueItems(tempDir);
      assert.equal(queue.length, 1);
      assert.equal(queue[0].captureTrigger, 'session_end');
      assert.match(queue[0].digestId, /^[0-9a-f-]{36}$/i);
      assert.equal(queue[0].workspaceId, 'e1da9473-fa61-407d-ada9-0b0df4713a11');
    });

    it('Stop never queues even when capture is enabled', async () => {
      writePreferences(
        {
          version: 1,
          consent: {
            captureEnabled: true,
            includePrompts: true,
            policyVersion: '2026-10-18.capture-v2',
          },
          enabledWorkspaceId: 'e1da9473-fa61-407d-ada9-0b0df4713a11',
        },
        tempDir
      );

      const res = await dispatchHookEvent(
        {
          client: 'claude-code',
          event: 'Stop',
          sessionKey: 's_stop_test',
          prompt: 'should not persist',
        },
        { baseDir: tempDir }
      );

      assert.equal(res.handled, true);
      assert.deepEqual(res.outputPayload, {});
      assert.equal(listQueueItems(tempDir).length, 0);
    });

    it('fails open on dispatch error, returning empty output payload', async () => {
      // Simulate an unhandled error inside dispatcher by passing an invalid path
      const res = await dispatchHookEvent(
        {
          client: 'claude-code',
          event: 'PostToolUse',
          sessionKey: 's_fail_open',
          toolName: 'write_file',
          nudgeLedger: true,
        },
        { baseDir: path.join(tempDir, 'non_existent_symlink\0error') }
      );

      assert.equal(res.handled, false);
      assert.equal(res.emptyFallback, true);
      assert.deepEqual(res.outputPayload, {});
    });
  });

  describe('AHI-058: Retention and Safe Pruning API', () => {
    it('prunes expired queue items, old sessions, and stale locks while preserving valid state', () => {
      const now = Date.now();

      // 1. Add expired queue item (older than 7 days) and fresh queue item
      enqueueCaptureItem(
        {
          digestId: 'd_expired',
          workspaceId: 'ws1',
          captureTrigger: 'session_end',
          policyVersion: 'v1',
          digestText: 'old text',
        },
        tempDir
      );

      // Manually backdate the file
      const oldQueueFile = path.join(tempDir, 'queue', 'd_expired.json');
      const oldRecord = JSON.parse(fs.readFileSync(oldQueueFile, 'utf8'));
      oldRecord.createdAt = new Date(now - 8 * 24 * 60 * 60 * 1000).toISOString();
      fs.writeFileSync(oldQueueFile, JSON.stringify(oldRecord));

      enqueueCaptureItem(
        {
          digestId: 'd_fresh',
          workspaceId: 'ws1',
          captureTrigger: 'session_end',
          policyVersion: 'v1',
          digestText: 'new text',
        },
        tempDir
      );

      // 2. Add old session file
      const sessionsDir = path.join(tempDir, 'sessions');
      ensureDirectory0700(sessionsDir);
      const oldSessionFile = path.join(sessionsDir, 'old_session.json');
      fs.writeFileSync(oldSessionFile, JSON.stringify({ version: 1, sessionKey: 'old' }));
      fs.utimesSync(oldSessionFile, (now - 15 * 24 * 60 * 60 * 1000) / 1000, (now - 15 * 24 * 60 * 60 * 1000) / 1000);

      // 3. Add fresh session file
      const freshSessionFile = path.join(sessionsDir, 'fresh_session.json');
      fs.writeFileSync(freshSessionFile, JSON.stringify({ version: 1, sessionKey: 'fresh' }));

      // Execute pruning
      const pruneRes = pruneLocalState({ baseDir: tempDir, now });
      assert.equal(pruneRes.prunedQueueCount, 1);
      assert.equal(pruneRes.prunedSessionCount, 1);

      // Verify fresh items are preserved
      const remainingQueue = listQueueItems(tempDir);
      assert.equal(remainingQueue.length, 1);
      assert.equal(remainingQueue[0].digestId, 'd_fresh');

      assert.ok(fs.existsSync(freshSessionFile));
      assert.ok(!fs.existsSync(oldSessionFile));
    });

    it('logs content-free counts when retention deletes undelivered items', () => {
      const now = Date.now();
      const old = new Date(now - 8 * 24 * 60 * 60 * 1000).toISOString();
      const seed = (digestId: string, captureTrigger: 'manual' | 'session_end', status?: 'failed' | 'cancelled' | 'delivered') => {
        enqueueCaptureItem({ digestId, workspaceId: 'ws1', captureTrigger, policyVersion: 'v1', digestText: `private digest ${digestId}` }, tempDir);
        const file = path.join(tempDir, 'queue', `${digestId}.json`);
        fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), createdAt: old, ...(status ? { status } : {}) }));
      };
      seed('old-manual', 'manual');
      seed('old-automatic', 'session_end');
      seed('old-failed', 'manual', 'failed');
      seed('old-cancelled', 'session_end', 'cancelled');
      seed('old-delivered', 'session_end', 'delivered');

      const result = pruneLocalState({ baseDir: tempDir, now });
      assert.equal(result.prunedQueueCount, 5);
      assert.deepEqual(result.prunedUndelivered, { total: 4, manual: 2, active: 2, failed: 1, cancelled: 1 });

      const log = fs.readFileSync(path.join(tempDir, 'logs', 'runtime.log'), 'utf8');
      const entry = log.trim().split('\n').map((line) => JSON.parse(line)).find((line) => line.event === 'capture_queue_pruned_undelivered');
      assert.deepEqual(entry?.metadata, { total: 4, manual: 2, active: 2, failed: 1, cancelled: 1 });
      assert.doesNotMatch(log, /private digest|old-manual/);

      // Delivered-only pruning is routine and logs nothing.
      fs.rmSync(path.join(tempDir, 'logs'), { recursive: true, force: true });
      seed('another-delivered', 'session_end', 'delivered');
      assert.equal(pruneLocalState({ baseDir: tempDir, now }).prunedUndelivered.total, 0);
      assert.equal(fs.existsSync(path.join(tempDir, 'logs', 'runtime.log')), false);
    });
  });

  describe('AHI-052: Versioned Runtime Installation and Referenced Runtime Removal Guard', () => {
    it('installs versioned runtime atomically and blocks removal while referenced by active config', () => {
      const version = '0.1.13';
      const bundle = '#!/usr/bin/env node\nconsole.log("runtime");\n';

      const installed = installRuntimeBundle(version, bundle, tempDir);
      assert.equal(installed.version, version);
      assert.ok(fs.existsSync(installed.runtimePath));

      const runtimes = listInstalledRuntimes(tempDir);
      assert.equal(runtimes.length, 1);
      assert.equal(runtimes[0].version, version);

      // Removal should be blocked while referenced
      const referencedPaths = [installed.runtimePath];
      const blockedRes = removeRuntimeVersion(version, referencedPaths, tempDir);
      assert.equal(blockedRes.removed, false);
      assert.match(blockedRes.blockedReason!, /still referenced/);
      assert.ok(fs.existsSync(installed.runtimePath));

      // Removal should succeed when no references exist
      const removeRes = removeRuntimeVersion(version, [], tempDir);
      assert.equal(removeRes.removed, true);
      assert.ok(!fs.existsSync(installed.runtimePath));
    });

    it('prunes old unreferenced runtimes while keeping shim target, referenced paths, and latest versions', () => {
      const bundle = '#!/usr/bin/env node\nexport async function runHookRuntimeCli() {}\n';
      const oldUnref = installRuntimeBundle('0.1.10', bundle, tempDir);
      const oldRef = installRuntimeBundle('0.1.11', bundle, tempDir);
      const oldShim = installRuntimeBundle('0.1.12', bundle, tempDir);
      const recentA = installRuntimeBundle('0.1.13', bundle, tempDir);
      const recentB = installRuntimeBundle('0.1.14', bundle, tempDir);
      const now = Date.now();
      const aged = new Date(now - 45 * 24 * 60 * 60 * 1000);
      for (const item of [oldUnref, oldRef, oldShim]) {
        fs.utimesSync(item.runtimePath, aged, aged);
      }
      installRuntimeShim('0.1.12', tempDir);
      const pruned = pruneUnreferencedRuntimes({
        baseDir: tempDir,
        keepLatest: 2,
        now,
        referencedPaths: [oldRef.runtimePath],
      });
      assert.deepEqual(pruned, ['0.1.10']);
      assert.equal(fs.existsSync(oldUnref.runtimePath), false);
      assert.equal(fs.existsSync(oldRef.runtimePath), true);
      assert.equal(fs.existsSync(oldShim.runtimePath), true);
      assert.equal(fs.existsSync(recentA.runtimePath), true);
      assert.equal(fs.existsSync(recentB.runtimePath), true);
    });
  });

  describe('Version-independent hook runtime shim', () => {
    it('keeps the runtime the shim runs installed and reports drift by the shim target', () => {
      const bundle = '#!/usr/bin/env node\nexport async function runHookRuntimeCli() {}\n';
      installRuntimeBundle('0.1.40', bundle, tempDir);
      installRuntimeBundle('0.1.41', bundle, tempDir);
      assert.equal(readRuntimeShimTarget(tempDir), undefined);
      installRuntimeShim('0.1.40', tempDir);
      assert.equal(readRuntimeShimTarget(tempDir), '0.1.40');
      assert.equal(runtimeShimTargetVersion(renderRuntimeShim('v0.1.41')), '0.1.41');
      assert.equal(runtimeShimTargetVersion('import("./v0.1.41/brainmcp-hook-runtime.mjs")'), undefined, 'needs the shim marker');
      // The shim is not a runtime version of its own.
      assert.deepEqual(listInstalledRuntimes(tempDir).map((runtime) => runtime.version).sort(), ['0.1.40', '0.1.41']);

      // Hook configs name only the shim, so its target counts as referenced (AHI-052).
      const blocked = removeRuntimeVersion('0.1.40', [], tempDir);
      assert.equal(blocked.removed, false);
      assert.match(blocked.blockedReason!, /still referenced: the managed hook shim runs it/);
      const drift = checkRuntimeDrift('0.1.41', tempDir);
      assert.equal(drift.passed, false);
      assert.match(drift.detail, /managed hooks run v0\.1\.40; current CLI is v0\.1\.41/);

      installRuntimeShim('0.1.41', tempDir);
      assert.equal(checkRuntimeDrift('0.1.41', tempDir).passed, true);
      assert.equal(removeRuntimeVersion('0.1.40', [], tempDir).removed, true);
      assert.equal(removeRuntimeVersion('0.1.41', [], tempDir).removed, false);
      fs.rmSync(path.join(tempDir, 'runtime', 'v0.1.41'), { recursive: true });
      assert.match(checkRuntimeDrift('0.1.41', tempDir).detail, /managed hooks run v0\.1\.41, which is not installed/);
    });
  });

  describe('AHI-059: Redacted Diagnostics and Doctor Health Checks', () => {
    it('scrubs tokens, verifiers, secrets, prompts, and assistant text from diagnostics', () => {
      const dirty = {
        sessionId: 's123',
        accessToken: 'bearer brain_secret_token_value_xyz',
        code: 'oauth-auth-code',
        authCode: 'oauth-auth-code-2',
        codeVerifier: 'pkce_verifier_secret',
        errorCode: 'ECONNRESET',
        statusCode: 503,
        exitCode: 1,
        userPrompt: 'Delete all my files please',
        assistantSummary: 'Here is how to hack',
        nested: {
          clientSecret: 'shhh',
          normalKey: 'safe-value',
        },
      };

      const scrubbed = scrubMetadata(dirty);
      assert.equal(scrubbed.sessionId, 's123');
      assert.equal(scrubbed.accessToken, '[REDACTED]');
      assert.equal(scrubbed.code, '[REDACTED]');
      assert.equal(scrubbed.authCode, '[REDACTED]');
      assert.equal(scrubbed.codeVerifier, '[REDACTED]');
      assert.equal(scrubbed.errorCode, 'ECONNRESET');
      assert.equal(scrubbed.statusCode, 503);
      assert.equal(scrubbed.exitCode, 1);
      assert.equal(scrubbed.userPrompt, '[REDACTED]');
      assert.equal(scrubbed.assistantSummary, '[REDACTED]');
      assert.equal(scrubbed.nested.clientSecret, '[REDACTED]');
      assert.equal(scrubbed.nested.normalKey, 'safe-value');
    });

    it('performs doctor checks without leaking secrets or failing unexpectedly offline', async () => {
      const credCheck = await checkCredentialHealth(tempDir);
      assert.ok(credCheck.name);
      assert.ok(credCheck.detail);

      fs.writeFileSync(path.join(tempDir, 'credentials.backend.json'), JSON.stringify({ backend: 'os_vault' }), { mode: 0o600 });
      const orphanMarker = await checkCredentialHealth(tempDir);
      assert.equal(orphanMarker.passed, false);
      assert.match(orphanMarker.detail, /no readable grant/);

      const driftCheck = checkRuntimeDrift('0.1.16', tempDir);
      assert.ok(driftCheck.name);

      const consentCheck = checkConsentPreferences(tempDir);
      assert.ok(consentCheck.name);

      const queueCheck = checkQueueStatus(tempDir);
      assert.ok(queueCheck.name);
      assert.equal(queueCheck.passed, true);

      const apiOriginCheck = checkCompanionApiTarget({});
      assert.equal(apiOriginCheck.passed, true);
      assert.match(apiOriginCheck.detail, /api\.brainmcp\.ai/);
      const misdirected = checkCompanionApiTarget({ BRAINMCP_API_URL: 'https://mcp.brainmcp.ai' });
      assert.equal(misdirected.passed, false);
    });

    it('judges grant health by the refresh token, not the hourly access-token expiry', async () => {
      const credPath = path.join(tempDir, 'credentials.json');
      const expired = new Date(Date.now() - 60_000).toISOString();
      const write = (record: Record<string, unknown>) =>
        fs.writeFileSync(credPath, JSON.stringify({ version: 1, authType: 'oauth', scopes: ['graph:read'], updatedAt: expired, ...record }), { mode: 0o600 });

      write({ accessToken: 'a', refreshToken: 'r', expiresAt: expired });
      const refreshable = await checkCredentialHealth(tempDir);
      assert.equal(refreshable.passed, true);
      assert.match(refreshable.detail, /refreshes on next use/);

      write({ accessToken: 'a', refreshToken: 'r', expiresAt: expired,
        reauthRequired: { reason: 'refresh_rejected', oauthError: 'invalid_grant', detectedAt: expired } });
      const rejected = await checkCredentialHealth(tempDir);
      assert.equal(rejected.passed, false);
      assert.match(rejected.detail, /rejected by the server/);
      assert.match(rejected.repairGuidance ?? '', /brainmcp login/);

      write({ accessToken: 'a', expiresAt: expired });
      assert.equal((await checkCredentialHealth(tempDir)).passed, false);
    });

    it('validates credentials.json with the store schema and never prints its contents', async () => {
      const credPath = path.join(tempDir, 'credentials.json');
      const fakeToken = 'brain_fake_secret_token_value_123';
      const updatedAt = new Date().toISOString();

      fs.writeFileSync(credPath, `{"version":1,"authType":"oauth","accessToken": ${fakeToken}}`, { mode: 0o600 });
      const corrupt = await checkCredentialHealth(tempDir);
      assert.equal(corrupt.passed, false);
      assert.match(corrupt.detail, /^invalid credentials file: credentials is not valid JSON( \(position \d+\))?$/);
      assert.ok(!corrupt.detail.includes('brain_'), corrupt.detail);

      // The shape of the removed cli-contracts duplicate (`type`, not `authType`) is not a valid record.
      fs.writeFileSync(credPath, JSON.stringify({ version: 1, type: 'oauth', accessToken: fakeToken, scopes: [], updatedAt }));
      const legacyShape = await checkCredentialHealth(tempDir);
      assert.equal(legacyShape.passed, false);
      assert.match(legacyShape.detail, /authType/);
      assert.ok(!legacyShape.detail.includes(fakeToken));

      fs.writeFileSync(credPath, JSON.stringify({ version: 1, authType: 'service', serviceToken: fakeToken, userId: 'service', updatedAt }));
      const service = await checkCredentialHealth(tempDir);
      assert.equal(service.passed, true);
      assert.equal(service.detail, 'service token stored in credentials.json');
    });
  });
});
