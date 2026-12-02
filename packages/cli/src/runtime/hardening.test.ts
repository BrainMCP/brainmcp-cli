import assert from 'node:assert/strict';
import { it } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { ApiClient } from '../lib/api-client.js';
import { createDefaultCredentialStore, FileCredentialStore, MemoryCredentialStore, VaultCredentialStore, type StoredCredentials } from '../lib/credentials.js';
import { MemorySecretVault } from '../lib/vault.js';
import { buildHookCommand, removeClaudeManagedHooks, upsertClaudeManagedHooks } from '../hooks/managed-hooks.js';
import { captureProjectKey, disableCapture, enableCapture, readProjectCaptureRestrictions } from './capture.js';
import { dispatchHookEvent, readBoundedStdin } from './hook-dispatcher.js';
import { bareBrainToolName, loadMostRecentSessionLedger, queueSessionCapture, recordSessionEvent, parseBrainToolResult } from './session.js';
import { acquireSessionLock, getSessionLockPath } from './lock.js';
import { enqueueCaptureItem, listQueueItems, updateQueueItem } from './queue.js';
import { flushCaptureQueue } from './flush.js';
import { switchCurrentAccount } from './storage.js';
import { captureNow } from '../commands/capture.js';
import { commitCompanionCredentials } from '../commands/auth.js';

const workspaceId = '10000000-0000-4000-8000-000000000001';
const credentials: StoredCredentials = { version: 1, authType: 'oauth', userId: 'account-a',
  accessToken: 'fixture-token', authorizationId: 'fixture-grant', scopes: ['graph:read', 'digests:write'],
  workspaces: [workspaceId], updatedAt: new Date().toISOString() };
function fixture(t: { after: (fn: () => void) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-hardening-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir;
}
function enqueue(baseDir: string, digestId: string, captureTrigger: 'manual' | 'session_end' = 'session_end') {
  return enqueueCaptureItem({ digestId, workspaceId, authorizationId: credentials.authorizationId,
    consentRevision: 1, captureTrigger, policyVersion: '2026-10-18.capture-v2', digestText: 'bounded summary', projectRoots: [baseDir], contentRootsComplete: true }, baseDir);
}
async function client(fetchImpl: typeof fetch) {
  const store = new MemoryCredentialStore(); await store.set(credentials); return new ApiClient({ store, fetchFn: fetchImpl, apiUrl: 'https://fixture.invalid' });
}

it('serializes concurrent deliveries without holding a filesystem lock during fetch', async (t) => {
  const baseDir = fixture(t); enableCapture({ baseDir, workspaceId }); enqueue(baseDir, 'one');
  let release!: () => void, started!: () => void;
  const fetching = new Promise<void>((resolve) => { started = resolve; });
  const response = new Promise<void>((resolve) => { release = resolve; });
  let requests = 0;
  const apiClient = await client(async () => { requests++; started(); await response; return Response.json({ ok: true }); });
  const first = flushCaptureQueue({ apiClient, baseDir, allowAutomatic: true }); await fetching;
  const lock = await acquireSessionLock('capture-queue', { baseDir, timeoutMs: 80 }); lock.release();
  const second = await flushCaptureQueue({ apiClient, baseDir, allowAutomatic: true });
  assert.equal(second.sent, 0); assert.equal(requests, 1); release(); assert.equal((await first).sent, 1);
  assert.equal(listQueueItems(baseDir)[0]?.status, 'delivered');
});

it('rechecks consent between deliveries and never background-retries manual items', async (t) => {
  const baseDir = fixture(t); enableCapture({ baseDir, workspaceId }); enqueue(baseDir, 'first'); enqueue(baseDir, 'second');
  let requests = 0;
  const apiClient = await client(async () => { requests++; await disableCapture({ baseDir }); return Response.json({ ok: true }); });
  await flushCaptureQueue({ apiClient, baseDir, allowAutomatic: true }); assert.equal(requests, 1);
  assert.deepEqual(Object.fromEntries(listQueueItems(baseDir).map((item) => [item.digestId, item.status])),
    { first: 'delivered', second: 'cancelled' });
  const manualDir = fixture(t); enableCapture({ baseDir: manualDir, workspaceId });
  for (const status of ['pending', 'sending', 'delivery_unknown'] as const) {
    enqueue(manualDir, status, 'manual'); updateQueueItem(status, { status }, manualDir);
  }
  await flushCaptureQueue({ apiClient, baseDir: manualDir, allowAutomatic: true }); assert.equal(requests, 1);
});

it('reserves each session slice once under concurrent capture boundaries', async (t) => {
  const baseDir = fixture(t); enableCapture({ baseDir, workspaceId });
  await recordSessionEvent({ baseDir, sessionKey: 'one', isMeaningful: true, captureRevision: 1, workspaceId });
  const results = await Promise.all(Array.from({ length: 5 }, (_, i) => queueSessionCapture({ baseDir,
    sessionKey: 'one', capturedThroughSequence: 1, item: { digestId: `unused-${i}`, workspaceId,
      authorizationId: credentials.authorizationId, consentRevision: 1, captureTrigger: 'session_end', policyVersion: 'v1', digestText: 'summary' } })));
  assert.equal(results.filter((result) => result.kind === 'queued').length, 1); assert.equal(listQueueItems(baseDir).length, 1);
  assert.ok(results.every((result) => result.kind === 'queued' || result.kind === 'already_captured'));
});

it('keeps refresh updates in the account whose lock was acquired', async (t) => {
  const baseDir = fixture(t); const store = new FileCredentialStore({ baseDir });
  switchCurrentAccount(baseDir, 'account-a'); await store.set(credentials);
  await store.withRefreshLock(async () => {
    switchCurrentAccount(baseDir, 'account-b');
    await new FileCredentialStore({ baseDir }).set({ ...credentials, userId: 'account-b', accessToken: 'second' });
    await store.set({ ...credentials, accessToken: 'refreshed-first' });
  });
  assert.equal((await store.get())?.accessToken, 'second'); switchCurrentAccount(baseDir, 'account-a');
  assert.equal((await store.get())?.accessToken, 'refreshed-first');
});

it('a replacement login migrates legacy state only to its old account', async (t) => {
  const home = fixture(t); const store = new FileCredentialStore({ baseDir: home });
  await store.set(credentials); enableCapture({ baseDir: home, workspaceId }); enqueue(home, 'old-account');
  await commitCompanionCredentials({ home, store, force: true,
    credentials: { ...credentials, userId: 'account-b', authorizationId: 'second-grant' } });
  assert.deepEqual(listQueueItems(home), []);
  switchCurrentAccount(home, 'account-a'); assert.equal(listQueueItems(home)[0]?.digestId, 'old-account');
  assert.equal((await store.get())?.userId, 'account-a');
});

it('a fresh Brain home never probes machine-wide vault secrets without its own marker', async (t) => {
  const home = fixture(t); let reads = 0;
  const vault = new MemorySecretVault(); vault.getSecret = async () => { reads++; return JSON.stringify(credentials); };
  const store = new VaultCredentialStore(vault, new FileCredentialStore({ baseDir: home }), home);
  assert.equal(await store.get(), null); assert.equal(reads, 0);
  switchCurrentAccount(home, 'account-a'); assert.equal(await store.get(), null); assert.equal(reads, 0);
});

it('keeps an existing file login when a vault becomes available', async (t) => {
  const home = fixture(t); await new FileCredentialStore({ baseDir: home }).set(credentials);
  const selected = await createDefaultCredentialStore({ baseDir: home, vault: new MemorySecretVault() });
  assert.equal(selected.backend, 'file'); assert.equal((await selected.store.get())?.authorizationId, credentials.authorizationId);
});

it('recovers a lock abandoned for over ten minutes even when its PID is reused by a live process', async (t) => {
  const baseDir = fixture(t); const lockPath = getSessionLockPath('one', baseDir);
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, createdAt: Date.now() - 11 * 60_000, sessionId: 'one' }), { mode: 0o600 });
  const lock = await acquireSessionLock('one', { baseDir, timeoutMs: 100 }); lock.release();
  assert.equal(fs.existsSync(lockPath), false);
});

it('does not steal an old live lock or a freshly created incomplete lock', async (t) => {
  const baseDir = fixture(t); const lockPath = getSessionLockPath('one', baseDir);
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, createdAt: Date.now() - 60_000, sessionId: 'one' }), { mode: 0o600 });
  await assert.rejects(acquireSessionLock('one', { baseDir, timeoutMs: 30 }), /Timed out/); fs.writeFileSync(lockPath, '');
  await assert.rejects(acquireSessionLock('one', { baseDir, timeoutMs: 30 }), /Timed out/);
});

it('bounds stdin waits and detaches stream listeners after abort', async () => {
  const stream = new PassThrough(); const controller = new AbortController();
  const input = readBoundedStdin(stream, 100, controller.signal); controller.abort();
  await assert.rejects(input, /timed out/); assert.equal(stream.listenerCount('data'), 0);
  assert.equal(stream.listenerCount('end'), 0); stream.destroy();
});

it('fails closed on malformed and dangling-symlink project capture restrictions', (t) => {
  const cwd = fixture(t); const config = path.join(cwd, '.brainmcp.json'); fs.writeFileSync(config, '{broken');
  assert.deepEqual(readProjectCaptureRestrictions(cwd), { captureDisabled: true, promptsDisabled: true });
  fs.unlinkSync(config); fs.symlinkSync(path.join(cwd, 'missing'), config);
  assert.deepEqual(readProjectCaptureRestrictions(cwd), { captureDisabled: true, promptsDisabled: true });
});

it('stores no content or raw session ID in nudge-only ledgers', async (t) => {
  const baseDir = fixture(t); const cwd = fixture(t);
  await dispatchHookEvent({ client: 'claude-code', event: 'PostToolUse', sessionKey: 'raw-private-session', cwd,
    prompt: 'private prompt', assistantText: 'private summary', model: 'private model', toolName: 'Edit',
    toolInput: { file_path: path.join(cwd, 'private-file.ts') }, nudgeLedger: true },
    { baseDir, apiClient: await client(async () => { throw new Error('unexpected network'); }), credentials: null });
  const ledger = loadMostRecentSessionLedger(baseDir)!; assert.ok(ledger); assert.notEqual(ledger.sessionKey, 'raw-private-session');
  assert.equal(ledger.assistantSummary, undefined); assert.equal(ledger.model, undefined);
  assert.deepEqual(ledger.editedPaths, []); assert.equal(ledger.prompts, undefined);
});

it('parses real MCP envelopes without treating tool errors as successful write-back', () => {
  const success = { kind: 'tool_result', data: { proposalId: 'p', status: 'pending' } };
  assert.equal(parseBrainToolResult('mcp__brain__brain_remember', { structuredContent: success }).isWriteBack, true);
  assert.equal(parseBrainToolResult('brain_amend', { content: [{ type: 'text', text: JSON.stringify(success) }] }).isWriteBack, true);
  assert.equal(parseBrainToolResult('brain_remember', { isError: true, structuredContent: success }).isWriteBack, false);
  assert.equal(parseBrainToolResult('brain_tags_set', { ok: true }).isWriteBack, false);
});

it('recognizes Brain write tools under every host MCP prefix, including the Claude Code plugin server', () => {
  const success = { kind: 'tool_result', data: { proposalId: 'p', status: 'applied' } };
  for (const name of [
    'brain_remember',
    'mcp__brain__brain_remember',
    'mcp__brainmcp__brain_remember',
    'mcp__plugin_brainmcp_brain__brain_remember',
  ]) {
    assert.equal(parseBrainToolResult(name, { structuredContent: success }).isWriteBack, true, name);
  }
  assert.equal(bareBrainToolName('mcp__plugin_brainmcp_brain__brain_node_search'), 'brain_node_search');
  // A foreign server's tool keeps its prefix, so it is never mistaken for Brain's.
  assert.equal(bareBrainToolName('mcp__github__create_issue'), 'mcp__github__create_issue');
  assert.equal(parseBrainToolResult('mcp__other__remember', { structuredContent: success }).isWriteBack, false);
});

it('quotes runtime paths literally and preserves foreign handlers in mixed managed groups', (t) => {
  const cwd = fixture(t); const directory = path.join(cwd, "$(touch injected)-'quoted'");
  fs.mkdirSync(directory); const runtime = path.join(directory, 'brainmcp-hook-runtime.mjs');
  fs.writeFileSync(runtime, 'console.log(JSON.stringify(process.argv.slice(2)))');
  const command = buildHookCommand(runtime, 'claude-code', 'SessionStart');
  const args = JSON.parse(execFileSync('/bin/sh', ['-c', command], { cwd, encoding: 'utf8' }));
  assert.equal(args[0], 'claude-code'); assert.equal(fs.existsSync(path.join(cwd, 'injected')), false);
  const foreign = { type: 'command', command: 'echo user-hook' };
  const old = { hooks: { SessionStart: [{ matcher: 'startup', hooks: [foreign,
    { type: 'command', command: command.replace(/--managed-tag=.*/, '--managed-tag=brainmcp:managed:hook:v2020.01.01') }] }] } };
  assert.deepEqual((removeClaudeManagedHooks(old) as any).hooks.SessionStart[0].hooks, [foreign]);
  const updated = upsertClaudeManagedHooks(old, runtime);
  assert.deepEqual(updated.hooks.SessionStart[0].hooks, [foreign]); assert.equal(updated.hooks.SessionStart.length, 2);
});

it('manual capture selects the current project and reports earlier manual items separately', async (t) => {
  const baseDir = fixture(t), cwd = fixture(t), other = fixture(t); enableCapture({ baseDir, workspaceId });
  await recordSessionEvent({ baseDir, sessionKey: 'here', projectKey: captureProjectKey(cwd), captureRevision: 1,
    workspaceId, isMeaningful: true, assistantSummary: 'This project', now: '2026-09-01T00:00:00Z' });
  await recordSessionEvent({ baseDir, sessionKey: 'elsewhere', projectKey: captureProjectKey(other), captureRevision: 1,
    workspaceId, isMeaningful: true, assistantSummary: 'Other project', now: '2026-09-02T00:00:00Z' });
  enqueue(baseDir, 'older-manual', 'manual'); const bodies: any[] = [];
  const apiClient = await client(async (_url, init) => { bodies.push(JSON.parse(String(init?.body))); return Response.json({ ok: true }); });
  const result = await captureNow({ baseDir, cwd, apiClient }); assert.equal(result.exitCode, 0);
  // The current project's slice goes first; per D5 the earlier manual item is resent after it.
  assert.equal(bodies.length, 2); assert.equal(bodies[1].clientDigestId, 'older-manual');
  assert.match(bodies[0].digestText, /This project/); assert.doesNotMatch(bodies[0].digestText, /Other project/);
  const data = result.data as { captured: boolean; requestsSent: number; retriedEarlier: number; earlierOutcomes: unknown; payload: { summary: string } };
  assert.equal(data.captured, true); assert.equal(data.payload.summary, 'This project');
  assert.equal(data.requestsSent, 2); assert.equal(data.retriedEarlier, 1);
  assert.deepEqual(data.earlierOutcomes, { delivered: 1, failed: 0, stillQueued: 0 });
  assert.equal(listQueueItems(baseDir).find((item) => item.digestId === 'older-manual')?.status, 'delivered');
  const again = await captureNow({ baseDir, cwd, apiClient }); assert.equal(bodies.length, 2);
  assert.equal(again.exitCode, 0); assert.equal((again.data as { alreadyDelivered: boolean }).alreadyDelivered, true);
});
