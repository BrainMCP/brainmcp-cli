import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
import { CAPTURE_POLICY_VERSION } from '@brainmcp/agent-config';
import { init } from '../commands/index.js';
import { checkNativeRuleSync } from './doctor-checks.js';
import { runRulesCommand } from '../commands/rules.js';
import type { ApiClient, ApiRequestOptions } from '../lib/api-client.js';
import { PREFERENCES_SCHEMA_VERSION } from '../lib/cli-contracts.js';
import type { StoredCredentials } from '../lib/credentials.js';
import { fetchSessionStartOrientation } from './orient.js';
import { readRulesCache, rulesCachePath } from './rules-cache.js';
import { cleanupNativeRules, listNativeRuleRecords, nativeRulesMatch, syncNativeRules } from './rules-sync.js';
import { getAccountStateDir, switchCurrentAccount, writePreferences } from './storage.js';

const workspaceId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const authorizationId = 'fixture-auth';
const accountId = 'fixture-account';
const etag = 'f'.repeat(64);

function git(root: string, args: string[]) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function fixture(t: TestContext) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-native-rules-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const brainHome = path.join(temp, 'brain-home');
  switchCurrentAccount(brainHome, accountId);
  const cwd = path.join(temp, 'project');
  fs.mkdirSync(cwd);
  git(cwd, ['init', '-q']);
  git(cwd, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
    'commit', '--allow-empty', '-qm', 'Fixture']);
  const bind = (root: string) => fs.writeFileSync(path.join(root, '.brainmcp.json'), JSON.stringify({ workspaceId }));
  bind(cwd);
  return { cwd, brainHome, bind, temp };
}

function apiFor(calls: ApiRequestOptions[], body = 'Always verify the change.'): Pick<ApiClient, 'request'> {
  return { async request<T>(_path: string, options?: ApiRequestOptions) {
    calls.push(options ?? {});
    if (options?.allowNotModified) return null as T;
    return {
      format: 'sync',
      scope: 'workspace_and_account',
      parentRulesIncluded: false,
      rulesEtag: etag,
      totalCount: 1,
      nextCursor: null,
      items: [{ id: 'fixture', scope: 'workspace', revision: 1, bodyComplete: true, body, priority: 'normal' }],
    } as T;
  } };
}

it('refuses Git overrides without leaving ownership or excludes, and detects changes after sync', async (t) => {
  const { cwd, brainHome } = fixture(t);
  const ignore = path.join(cwd, '.gitignore');
  const exclude = path.join(cwd, '.git', 'info', 'exclude');
  const request = { api: apiFor([]), cwd, brainHome, accountId, workspaceId, authorizationId, host: 'codex' };
  for (const previous of [false, true]) {
    const before = fs.readFileSync(exclude, 'utf8');
    const records = listNativeRuleRecords(brainHome);
    fs.writeFileSync(ignore, '!AGENTS.md\n');
    for (const dryRun of [true, false]) await assert.rejects(syncNativeRules({ ...request, dryRun }), /override exposes/);
    assert.deepEqual(listNativeRuleRecords(brainHome), records);
    assert.equal(fs.readFileSync(exclude, 'utf8'), before);
    assert.equal(fs.existsSync(path.join(cwd, 'AGENTS.md')), previous);
    if (previous) assert.equal(nativeRulesMatch(records[0]!, etag), false);
    fs.writeFileSync(ignore, '');
    await syncNativeRules(request);
    assert.ok(nativeRulesMatch(listNativeRuleRecords(brainHome)[0]!, etag));
  }
  fs.writeFileSync(ignore, '!AGENTS.md\n');
  await syncNativeRules({ ...request, commitFriendly: true });
  assert.ok(nativeRulesMatch(listNativeRuleRecords(brainHome)[0]!, etag));
});

it('rolls back ownership and excludes if publishing the first private file fails', async (t) => {
  const { cwd, brainHome } = fixture(t);
  const exclude = path.join(cwd, '.git', 'info', 'exclude');
  const request = { api: apiFor([]), cwd, brainHome, accountId, workspaceId, authorizationId, host: 'codex' };
  const before = fs.readFileSync(exclude, 'utf8');
  const link = fs.linkSync;
  const mock = t.mock.method(fs, 'linkSync', (source: string, target: string) => {
    if (path.basename(target) === 'AGENTS.md') throw new Error('Simulated install failure');
    link(source, target);
  });
  await assert.rejects(syncNativeRules(request), /Simulated install failure/);
  assert.deepEqual(listNativeRuleRecords(brainHome), []);
  assert.equal(fs.readFileSync(exclude, 'utf8'), before);
  mock.mock.restore();
  await syncNativeRules(request);
  const records = listNativeRuleRecords(brainHome);
  assert.ok(nativeRulesMatch(records[0]!, etag));
  const rename = fs.renameSync;
  const replace = t.mock.method(fs, 'renameSync', (source: string, target: string) => {
    if (path.basename(target) === 'AGENTS.md') throw new Error('Simulated replacement failure');
    rename(source, target);
  });
  const refreshing = { ...request, authorizationId: 'fresh-grant', api: apiFor([], 'Replacement.') };
  await assert.rejects(syncNativeRules(refreshing), /Simulated replacement failure/);
  assert.deepEqual(listNativeRuleRecords(brainHome), records);
  assert.ok(nativeRulesMatch(records[0]!, etag));
  replace.mock.restore();
  await syncNativeRules(refreshing);
  assert.match(fs.readFileSync(records[0]!.managedPath, 'utf8'), /Replacement/);
});

it('keeps linked worktrees excluded until the last synced file is cleaned and honors ETag revalidation', async (t) => {
  const { cwd, temp, brainHome, bind } = fixture(t);
  const worktree = path.join(temp, 'linked');
  git(cwd, ['worktree', 'add', '--detach', worktree]);
  bind(worktree);
  const exclude = path.join(cwd, '.git', 'info', 'exclude');
  fs.appendFileSync(exclude, '\n# Personal exclude\n/local-only\n');
  const original = fs.readFileSync(exclude, 'utf8');
  const calls: ApiRequestOptions[] = [];
  const inputs = { api: apiFor(calls), brainHome, accountId, workspaceId, authorizationId, host: 'codex' };
  const first = await syncNativeRules({ ...inputs, cwd });
  await syncNativeRules({ ...inputs, cwd: worktree });
  assert.equal(calls[1]?.headers?.['If-None-Match'], `W/"${etag}"`);
  assert.equal(listNativeRuleRecords(brainHome).length, 2);
  const linked = listNativeRuleRecords(brainHome).find(record => record.projectRoot === fs.realpathSync(worktree))!;
  assert.ok(nativeRulesMatch(linked, etag));
  fs.writeFileSync(path.join(worktree, '.gitignore'), '!AGENTS.md\n');
  assert.equal(nativeRulesMatch(linked, etag), false);
  await assert.rejects(syncNativeRules({ ...inputs, cwd: worktree, dryRun: true }), /override exposes/);
  fs.writeFileSync(path.join(worktree, '.gitignore'), '');
  assert.match(fs.readFileSync(first.managedPath, 'utf8'), /Always verify the change/);
  assert.match(git(worktree, ['check-ignore', 'AGENTS.md']), /AGENTS\.md/);
  await cleanupNativeRules({ brainHome, accountId, projectRoot: cwd });
  assert.equal(fs.existsSync(first.managedPath), false);
  assert.match(git(worktree, ['check-ignore', 'AGENTS.md']), /AGENTS\.md/);
  await cleanupNativeRules({ brainHome, accountId, projectRoot: worktree });
  assert.equal(fs.existsSync(path.join(worktree, 'AGENTS.md')), false);
  assert.equal(fs.readFileSync(exclude, 'utf8'), original);
});

it('protects tracked instructions, overrides and project symlinks', async (t) => {
  const { cwd, temp, brainHome } = fixture(t);
  const managedPath = path.join(cwd, 'AGENTS.md');
  const privatePath = path.join(temp, 'unrelated.md');
  fs.writeFileSync(privatePath, 'Unrelated file');
  fs.symlinkSync(privatePath, managedPath);
  const sync = { api: apiFor([]), brainHome, accountId, cwd, workspaceId, authorizationId, host: 'codex' };
  await assert.rejects(syncNativeRules(sync), /Unsafe Rule sync target/);
  assert.equal(fs.readFileSync(privatePath, 'utf8'), 'Unrelated file');
  fs.unlinkSync(managedPath);
  fs.writeFileSync(managedPath, 'Tracked instructions');
  git(cwd, ['add', 'AGENTS.md']);
  await assert.rejects(syncNativeRules(sync), /existing project instruction/);
  assert.equal(fs.readFileSync(managedPath, 'utf8'), 'Tracked instructions');
  git(cwd, ['rm', '-f', 'AGENTS.md']);
  const override = path.join(cwd, 'AGENTS.override.md');
  fs.writeFileSync(override, 'User override');
  await assert.rejects(syncNativeRules(sync), /existing project instruction/);
  assert.equal(fs.existsSync(managedPath), false);
});

it('removes native files after definitive Rule access denial', async (t) => {
  const { cwd, brainHome } = fixture(t);
  const sync = { api: apiFor([]), brainHome, accountId, cwd, workspaceId, authorizationId, host: 'codex' };
  const first = await syncNativeRules(sync);
  await assert.rejects(syncNativeRules({ ...sync, api: { request: async () => { throw Object.assign(new Error('Forbidden'), { status: 403 }); } } }), /Forbidden/);
  assert.equal(fs.existsSync(first.managedPath), false);
  assert.equal(listNativeRuleRecords(brainHome).length, 0);
});

it('does not delete a newer publication when a delayed Rule denial arrives', async (t) => {
  const { cwd, brainHome } = fixture(t);
  const sync = { brainHome, accountId, cwd, workspaceId, authorizationId, host: 'codex' };
  for (const status of [401, 403, 404]) {
    const { promise, reject } = Promise.withResolvers<never>();
    const delayed = syncNativeRules({ ...sync, api: { request: () => promise } });
    const current = await syncNativeRules({ ...sync, api: apiFor([], 'New instructions') });
    reject(Object.assign(new Error('Denied'), { status }));
    await assert.rejects(delayed, /Denied/);
    assert.ok(nativeRulesMatch(listNativeRuleRecords(brainHome)[0]!, current.rulesEtag));
    assert.equal(readRulesCache(getAccountStateDir(brainHome, accountId), workspaceId)?.items[0]?.body, 'New instructions');
  }
});

it('protects a new sign-in from a previous orientation request returning 401', async (t) => {
  const { cwd, brainHome } = fixture(t);
  const sync = { brainHome, accountId, cwd, workspaceId, authorizationId, host: 'codex' };
  await syncNativeRules({ ...sync, api: apiFor([]) });
  const { promise, reject } = Promise.withResolvers<never>();
  const started = Promise.withResolvers<void>();
  const apiClient = { request() { started.resolve(); return promise; } } as unknown as ApiClient;
  const creds: StoredCredentials = { version: 1, authType: 'oauth', accessToken: 'fixture', authorizationId, updatedAt: new Date().toISOString() };
  const delayed = fetchSessionStartOrientation({ apiClient, creds, baseDir: brainHome, cwd, host: 'codex' });
  await started.promise;
  const current = await syncNativeRules({ ...sync, authorizationId: 'new', api: apiFor([], 'New instructions') });
  reject(Object.assign(new Error('Denied'), { status: 401 }));
  await delayed.catch(() => undefined);
  assert.ok(nativeRulesMatch(listNativeRuleRecords(brainHome)[0]!, current.rulesEtag));
  assert.equal(readRulesCache(getAccountStateDir(brainHome, accountId), workspaceId)?.authorizationId, 'new');
});

it('rejects an in-flight successful sync that completes after access was denied', async (t) => {
  const { cwd, brainHome } = fixture(t);
  const sync = { api: apiFor([]), brainHome, accountId, cwd, workspaceId, authorizationId, host: 'codex' };
  const first = await syncNativeRules(sync);
  const { promise: blocked, resolve: release } = Promise.withResolvers<void>();
  const { promise: started, resolve: announce } = Promise.withResolvers<void>();
  const older = syncNativeRules({ ...sync, api: { async request<T>(...args: Parameters<ApiClient['request']>) {
    announce();
    await blocked;
    return sync.api.request<T>(...args);
  } } });
  try {
    await started;
    await assert.rejects(syncNativeRules({ ...sync, api: { request: async () => { throw Object.assign(new Error('Forbidden'), { status: 403 }); } } }), /Forbidden/);
    release();
    await assert.rejects(older, /Rule access changed during sync/);
    assert.equal(fs.existsSync(first.managedPath), false);
    assert.equal(readRulesCache(getAccountStateDir(brainHome, accountId), workspaceId), null);
  } finally {
    release();
    await older.catch(() => undefined);
  }
});

it('cleans native Rules for a known revoked companion grant before issuing any request', async (t) => {
  const { cwd, brainHome } = fixture(t);
  const first = await syncNativeRules({ api: apiFor([]), brainHome, accountId, cwd, workspaceId, authorizationId, host: 'codex' });
  const apiClient = { request: async () => assert.fail('a revoked grant must not issue an orientation request') } as unknown as ApiClient;
  const creds: StoredCredentials = { version: 1, authType: 'oauth', accessToken: 'fixture', authorizationId, updatedAt: new Date().toISOString(),
    reauthRequired: { reason: 'refresh_rejected', oauthError: 'invalid_grant', detectedAt: new Date().toISOString() } };
  const result = await fetchSessionStartOrientation({ apiClient, creds, baseDir: brainHome, cwd, host: 'codex' });
  assert.match(result, /brainmcp login/);
  assert.equal(fs.existsSync(first.managedPath), false);
  assert.equal(readRulesCache(getAccountStateDir(brainHome, accountId), workspaceId), null);
});

it('preserves conditional Rule recovery when a matching native file covers only the always-on Rules', async (t) => {
  const { cwd, brainHome } = fixture(t);
  const api = { async request<T>() {
    return { format: 'sync', scope: 'workspace_and_account', parentRulesIncluded: false, rulesEtag: etag,
      totalCount: 2, nextCursor: null, items: [
        { id: 'universal', scope: 'workspace', revision: 1, bodyComplete: true, body: 'Universal Rule.' },
        { id: 'conditional', scope: 'workspace', revision: 1, bodyComplete: true, body: 'Conditional Rule.', triggers: { tools: ['Bash'] } },
      ] } as T;
  } };
  await syncNativeRules({ api, brainHome, accountId, cwd, workspaceId, authorizationId, host: 'codex' });
  const bundleUri = `brain://workspace/${workspaceId}/rules/bundle/start-markdown`;
  const orientationApi = { request: async () => ({ workspace: { id: workspaceId, name: 'Fixture' }, rules: {
    status: 'ok', rulesFormat: 'v2', rulesEtag: etag, items: [{ body: 'Universal Rule.' }], truncated: true,
    omittedRuleCount: 1, bundleNextCall: { resourceUri: bundleUri },
  } }) } as unknown as ApiClient;
  const creds: StoredCredentials = { version: 1, authType: 'oauth', accessToken: 'fixture', authorizationId, updatedAt: new Date().toISOString() };
  const context = await fetchSessionStartOrientation({ apiClient: orientationApi, creds, baseDir: brainHome, cwd, host: 'codex' });
  assert.match(context, /Synced project Rules: 1/);
  assert.doesNotMatch(context, /Universal Rule\./);
  assert.ok(context.includes(`Read ${bundleUri}`));
});

it('checks unmanaged and edited targets on dry runs without changing project files', async (t) => {
  const { cwd, brainHome } = fixture(t);
  const input = { brainHome, accountId, cwd, workspaceId, authorizationId, host: 'codex', api: apiFor([]) };
  const file = path.join(cwd, 'AGENTS.md');
  fs.writeFileSync(file, 'custom');
  await assert.rejects(syncNativeRules({ ...input, dryRun: true }), /unmanaged/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'custom');
  fs.unlinkSync(file);
  await syncNativeRules(input);
  fs.appendFileSync(file, 'edited');
  await assert.rejects(syncNativeRules({ ...input, dryRun: true }), /edited/);
});

it('preflights large Claude sheets and cleans legacy oversized files only when unedited', async (t) => {
  const { cwd, brainHome } = fixture(t);
  const input = { brainHome, accountId, cwd, workspaceId, authorizationId, host: 'claude-code' };
  const items = Array.from({ length: 280 }, (_, i) => ({
    id: String(i), scope: 'workspace', revision: 1, bodyComplete: true, body: 'x'.repeat(15_000), priority: 'normal',
  }));
  const api = { async request<T>() {
    return { format: 'sync', scope: 'workspace_and_account', parentRulesIncluded: false, rulesEtag: etag,
      totalCount: items.length, nextCursor: null, items } as T;
  } };
  for (const dryRun of [true, false]) await assert.rejects(syncNativeRules({ ...input, api, dryRun }), /managed file limit/);
  assert.deepEqual(listNativeRuleRecords(brainHome), []);
  assert.equal(fs.existsSync(path.join(cwd, '.claude')), false);
  await syncNativeRules({ ...input, api: apiFor([]) });
  const record = listNativeRuleRecords(brainHome)[0]!;
  const old = Buffer.alloc(4_194_305, 'x');
  record.digest = createHash('sha256').update(old).digest('hex');
  fs.writeFileSync(path.join(getAccountStateDir(brainHome, accountId), 'synced-rule-files.json'), JSON.stringify([record]));
  fs.writeFileSync(record.managedPath, old);
  fs.appendFileSync(record.managedPath, 'user edit');
  await assert.rejects(cleanupNativeRules({ brainHome, accountId }), /edited/);
  assert.equal(fs.statSync(record.managedPath).size, old.length + 9);
  fs.writeFileSync(record.managedPath, old);
  assert.equal(await cleanupNativeRules({ brainHome, accountId }), 1);
  assert.equal(fs.existsSync(record.managedPath), false);
});

it('retires obsolete Claude sheets on overflow, preserving dry runs and edited files', async (t) => {
  const { cwd, brainHome } = fixture(t);
  const sync = { brainHome, accountId, cwd, workspaceId, authorizationId, host: 'claude-code' };
  const original = await syncNativeRules({ ...sync, api: { async request<T>() {
    return { format: 'sync', scope: 'workspace_and_account', parentRulesIncluded: false, rulesEtag: etag,
      totalCount: 1, nextCursor: null, items: [{ id: 'scoped', scope: 'workspace', revision: 1, bodyComplete: true,
        body: 'Old instructions', triggers: { paths: ['apps/**'] } }] } as T;
  } } });
  const scoped = original.scopedFiles![0]!.managedPath;
  const items = Array.from({ length: 280 }, (_, id) => ({
    id: String(id), scope: 'workspace', revision: 2, bodyComplete: true, body: 'x'.repeat(15_000), priority: 'normal',
  }));
  const api = { async request<T>() {
    return { format: 'sync', scope: 'workspace_and_account', parentRulesIncluded: false, rulesEtag: 'a'.repeat(64),
      totalCount: items.length, nextCursor: null, items } as T;
  } };
  await assert.rejects(syncNativeRules({ ...sync, api, dryRun: true }), /managed file limit/);
  const before = fs.readFileSync(scoped);
  fs.appendFileSync(scoped, 'local edit');
  await assert.rejects(syncNativeRules({ ...sync, api }), /edited/);
  assert.ok(fs.existsSync(original.managedPath));
  assert.match(fs.readFileSync(scoped, 'utf8'), /local edit/);
  fs.writeFileSync(scoped, before);
  await assert.rejects(syncNativeRules({ ...sync, api }), /managed file limit/);
  assert.equal(fs.existsSync(original.managedPath), false);
  assert.equal(fs.existsSync(scoped), false);
  assert.deepEqual(listNativeRuleRecords(brainHome), []);
  assert.equal(readRulesCache(getAccountStateDir(brainHome, accountId), workspaceId), null);
});

it('retires an oversized Codex replacement when Claude published the same new catalog first', async (t) => {
  const { cwd, brainHome } = fixture(t);
  const sync = { brainHome, accountId, cwd, workspaceId, authorizationId, host: 'codex' };
  const original = await syncNativeRules({ ...sync, api: apiFor([], 'Obsolete') });
  const rulesEtag = 'c'.repeat(64);
  const api = { async request<T>(url: string) {
    return { ...await apiFor([], 'x'.repeat(34_000)).request<object>(url), rulesEtag } as T;
  } };
  const { promise: blocked, resolve: release } = Promise.withResolvers<void>();
  const delayed = syncNativeRules({ ...sync, api: { async request<T>(url: string) {
    await blocked;
    return api.request<T>(url);
  } } });
  const current = await syncNativeRules({ ...sync, host: 'claude-code', api });
  assert.equal(checkNativeRuleSync(brainHome).passed, false);
  let status = '';
  await runRulesCommand({ action: 'status', cwd, baseDir: brainHome, json: true,
    output: (message) => { status = message; }, confirm: async () => true });
  release();
  await assert.rejects(delayed, /exceed the Codex project-document limit/);
  const records = JSON.parse(status) as { host: string; stale: boolean }[];
  assert.equal(records.find((entry) => entry.host === 'codex')?.stale, true);
  assert.equal(records.find((entry) => entry.host === 'claude-code')?.stale, false);
  assert.equal(fs.existsSync(original.managedPath), false);
  assert.deepEqual(listNativeRuleRecords(brainHome).map((record) => record.host), ['claude-code']);
  assert.ok(fs.existsSync(current.managedPath));
  assert.equal(readRulesCache(getAccountStateDir(brainHome, accountId), workspaceId)?.rulesEtag, rulesEtag);
});

it('keeps the current project file when an older in-flight sync returns oversized Rules', async (t) => {
  const { cwd, brainHome } = fixture(t);
  const sync = { brainHome, accountId, cwd, workspaceId, authorizationId, host: 'codex' };
  const { promise: blocked, resolve: release } = Promise.withResolvers<void>();
  await syncNativeRules({ ...sync, api: apiFor([], 'Old Rules') });
  const oversized = apiFor([], '😀'.repeat(9_000));
  const old = syncNativeRules({ ...sync, api: { async request<T>(url: string) {
    await blocked;
    return { ...await oversized.request<object>(url), rulesEtag: 'a'.repeat(64) } as T;
  } } });
  try {
    const current = await syncNativeRules({ ...sync, api: { async request<T>(url: string) {
      return { ...await apiFor([], 'Current Rules').request<object>(url), rulesEtag: 'b'.repeat(64) } as T;
    } } });
    release();
    await assert.rejects(old, /exceed the Codex project-document limit/);
    assert.match(fs.readFileSync(current.managedPath, 'utf8'), /Current Rules/);
  } finally {
    release();
    await old.catch(() => undefined);
  }
});

it('renders Claude scoped path files, excludes them, and removes stale scopes', async (t) => {
  const { cwd, brainHome } = fixture(t);
  let scoped = true;
  const api = { async request<T>() {
    return {
      format: 'sync', scope: 'workspace_and_account', parentRulesIncluded: false,
      rulesEtag: (scoped ? '1' : '2').repeat(64), totalCount: 1, nextCursor: null,
      items: [{ id: 'rule', scope: 'workspace', revision: scoped ? 1 : 2, bodyComplete: true, body: 'Scoped fixture.',
        ...(scoped ? { triggers: { paths: ['apps/**/x.ts'] } } : {}), priority: 'normal' }],
    } as T;
  } };
  const request = { api, brainHome, accountId, cwd, workspaceId, authorizationId, host: 'claude-code' };
  const first = await syncNativeRules(request);
  const scopedFile = first.scopedFiles?.[0]?.managedPath;
  assert.ok(scopedFile);
  assert.doesNotMatch(fs.readFileSync(first.managedPath, 'utf8'), /Scoped fixture/);
  assert.match(fs.readFileSync(scopedFile, 'utf8'), /^---\npaths:\n  - "apps\/\*\*\/x\.ts"/);
  assert.ok(git(cwd, ['check-ignore', scopedFile]));
  const original = fs.readFileSync(scopedFile);
  fs.appendFileSync(scopedFile, 'Edited');
  await assert.rejects(cleanupNativeRules({ brainHome, accountId }), /edited/);
  assert.ok(fs.existsSync(first.managedPath));
  fs.writeFileSync(scopedFile, original);
  assert.equal(await cleanupNativeRules({ brainHome, accountId }), 2);
  await syncNativeRules(request);
  scoped = false;
  const unlink = fs.unlinkSync;
  const failure = t.mock.method(fs, 'unlinkSync', (file: string) => {
    if (file === scopedFile) throw new Error('Retirement failed');
    unlink(file);
  });
  await assert.rejects(syncNativeRules(request), /Retirement failed/);
  assert.equal(nativeRulesMatch(listNativeRuleRecords(brainHome)[0]!, '2'.repeat(64)), false,
    'a remaining retired sheet means the native sync is incomplete');
  failure.mock.restore();
  const refreshed = await syncNativeRules(request);
  assert.equal(refreshed.scopedFiles?.length, 0);
  assert.match(fs.readFileSync(first.managedPath, 'utf8'), /Scoped fixture/);
  assert.equal(fs.existsSync(scopedFile), false);
});

it('does not recreate cleaned files when an orientation refresh finishes late', async (t) => {
  const { cwd, brainHome } = fixture(t);
  const sync = { brainHome, cwd, accountId, workspaceId, authorizationId, host: 'codex' };
  const first = await syncNativeRules({ ...sync, api: apiFor([]) });
  const { promise: started, resolve: announce } = Promise.withResolvers<void>();
  const { promise: blocked, resolve: release } = Promise.withResolvers<void>();
  const next = 'a'.repeat(64);
  const apiClient = { async request(url: string) {
    if (url.includes('/orient')) return { workspace: { id: workspaceId, name: 'Fixture' }, rules: {
      status: 'ok', rulesFormat: 'v2', rulesEtag: next, items: [], truncated: false,
    } };
    announce();
    await blocked;
    return { ...await apiFor([]).request<object>(url), rulesEtag: next };
  } } as unknown as ApiClient;
  const creds: StoredCredentials = { version: 1, authType: 'oauth', accessToken: 'fixture', authorizationId, updatedAt: new Date().toISOString() };
  const refresh = fetchSessionStartOrientation({ apiClient, creds, baseDir: brainHome, cwd, host: 'codex' });
  await started;
  try {
    assert.equal(await cleanupNativeRules({ brainHome, accountId, projectRoot: cwd }), 1);
  } finally { release(); }
  assert.doesNotMatch(await refresh, /file was refreshed/);
  assert.equal(fs.existsSync(first.managedPath), false);
  assert.deepEqual(listNativeRuleRecords(brainHome), []);
  await syncNativeRules({ ...sync, api: apiFor([]) });
  assert.equal(fs.existsSync(first.managedPath), true);
});

it('keeps a newer host catalog when an older orientation reaches the bundle step late', async (t) => {
  const { cwd, brainHome } = fixture(t);
  const sync = { brainHome, cwd, accountId, workspaceId, authorizationId };
  const first = await syncNativeRules({ ...sync, host: 'codex', api: apiFor([]) });
  const { promise: started, resolve: announce } = Promise.withResolvers<void>();
  const { promise: blocked, resolve: release } = Promise.withResolvers<void>();
  const stale = 'a'.repeat(64);
  const apiClient = { async request(url: string) {
    if (url.includes('/orient')) {
      announce();
      await blocked;
      return { workspace: { id: workspaceId, name: 'Fixture' }, rules: {
        status: 'ok', rulesFormat: 'v2', rulesEtag: stale, items: [], truncated: false,
      } };
    }
    return { ...await apiFor([], 'Obsolete').request<object>(url), rulesEtag: stale };
  } } as unknown as ApiClient;
  const creds: StoredCredentials = { version: 1, authType: 'oauth', accessToken: 'fixture', authorizationId, updatedAt: new Date().toISOString() };
  const refresh = fetchSessionStartOrientation({ apiClient, creds, baseDir: brainHome, cwd, host: 'codex' });
  await started;
  try {
    await syncNativeRules({ ...sync, host: 'claude-code', api: { async request<T>(url: string) {
      return { ...await apiFor([], 'Current').request<object>(url), rulesEtag: 'b'.repeat(64) } as T;
    } } });
  } finally { release(); }
  await refresh;
  assert.equal(readRulesCache(getAccountStateDir(brainHome, accountId), workspaceId)?.items[0]?.body, 'Current');
  assert.doesNotMatch(fs.readFileSync(first.managedPath, 'utf8'), /Obsolete/);
});

it('lets a Claude refresh replace the generation it invalidated itself', async (t) => {
  const { cwd, brainHome } = fixture(t);
  const host = 'claude-code';
  const first = await syncNativeRules({ brainHome, cwd, accountId, workspaceId, authorizationId, host, api: apiFor([]) });
  writePreferences({ version: PREFERENCES_SCHEMA_VERSION, ruleMatchingEnabled: true,
    consent: { captureEnabled: false, includePrompts: false, policyVersion: CAPTURE_POLICY_VERSION } }, brainHome);
  const next = 'a'.repeat(64);
  const apiClient = { async request(url: string) {
    if (url.includes('/orient')) return { workspace: { id: workspaceId, name: 'Fixture' }, rules: {
      status: 'ok', rulesFormat: 'v2', rulesEtag: next, items: [], truncated: false,
    } };
    return { ...await apiFor([], 'Current').request<object>(url), rulesEtag: next };
  } } as unknown as ApiClient;
  const creds: StoredCredentials = { version: 1, authType: 'oauth', accessToken: 'fixture', authorizationId, updatedAt: new Date().toISOString() };
  await fetchSessionStartOrientation({ apiClient, creds, baseDir: brainHome, cwd, host });
  assert.equal(readRulesCache(getAccountStateDir(brainHome, accountId), workspaceId)?.rulesEtag, next);
  assert.match(fs.readFileSync(first.managedPath, 'utf8'), /Current/);
});

it('rejects stale shared catalogs across native hosts, bound projects and matching setup', async (t) => {
  const { cwd, brainHome, temp, bind } = fixture(t);
  const other = path.join(temp, 'second');
  fs.mkdirSync(other);
  git(other, ['init', '-q']);
  bind(other);
  const sync = { brainHome, cwd, accountId, workspaceId, authorizationId, host: 'codex' };
  const { promise: blocked, resolve: release } = Promise.withResolvers<void>();
  const api = { async request<T>(url: string) {
    await blocked;
    return apiFor([], 'Obsolete').request<T>(url);
  } };
  const pending = [syncNativeRules({ ...sync, api }), syncNativeRules({ ...sync, cwd: other, api })];
  const { promise: fetching, resolve: announce } = Promise.withResolvers<void>();
  const matching = runRulesCommand({
    action: 'enable-matching', cwd: other, baseDir: brainHome, yes: true,
    output: () => {}, confirm: async () => true,
    apiClient: {
      async getEffectiveCredentials() { return { authType: 'oauth', authorizationId }; },
      async request(url: string) { announce(); return api.request(url); },
    } as unknown as ApiClient,
  });
  await Promise.race([fetching, matching]);
  const next = 'b'.repeat(64);
  await syncNativeRules({ ...sync, host: 'claude-code', api: { async request<T>(url: string) {
    return { ...await apiFor([], 'Current').request<object>(url), rulesEtag: next } as T;
  } } });
  release();
  await Promise.all([...pending, matching].map((request) => assert.rejects(request, /Another sync/)));
  assert.equal(fs.existsSync(path.join(other, '.claude', 'settings.local.json')), false);
  assert.equal(readRulesCache(getAccountStateDir(brainHome, accountId), workspaceId)?.items[0]?.body, 'Current');
  for (const root of [cwd, other]) assert.equal(fs.existsSync(path.join(root, 'AGENTS.md')), false);
});

it('honors a workspace denial on a host with no file and preserves a newer cross-host sync', async (t) => {
  const { brainHome, cwd } = fixture(t);
  const sync = { brainHome, cwd, accountId, workspaceId, authorizationId, host: 'claude-code', api: apiFor([]) };
  const creds: StoredCredentials = { version: 1, authType: 'oauth', accessToken: 'fixture', authorizationId, updatedAt: new Date().toISOString() };
  const stateDir = getAccountStateDir(brainHome, accountId);
  const otherId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const otherRoot = path.join(path.dirname(cwd), 'other');
  fs.mkdirSync(otherRoot);
  git(otherRoot, ['init', '-q']);
  fs.writeFileSync(path.join(otherRoot, '.brainmcp.json'), JSON.stringify({ workspaceId: otherId }));
  const otherFile = await syncNativeRules({ ...sync, cwd: otherRoot, workspaceId: otherId });
  for (const newer of [false, true]) {
    const file = await syncNativeRules(sync);
    const apiClient = { async request() {
      if (newer) await syncNativeRules(sync);
      return { workspace: { id: workspaceId, name: 'Fixture' }, omissions: { rulesWithheld: true } };
    } } as unknown as ApiClient;
    await fetchSessionStartOrientation({ apiClient, creds, baseDir: brainHome, cwd, host: 'codex' });
    assert.equal(fs.existsSync(file.managedPath), newer);
    assert.equal(Boolean(readRulesCache(stateDir, workspaceId)), newer);
    assert.ok(fs.existsSync(otherFile.managedPath));
    assert.ok(readRulesCache(stateDir, otherId));
  }
});

it('prevents a delayed first sync from undoing a project or account cleanup', async (t) => {
  const { brainHome, cwd } = fixture(t);
  const sync = { brainHome, cwd, accountId, workspaceId, authorizationId, host: 'codex', api: apiFor([]) };
  for (const all of [true, false]) {
    const gate = Promise.withResolvers<void>();
    const delayed = syncNativeRules({ ...sync, api: { async request<T>(url: string) {
      await gate.promise;
      return sync.api.request<T>(url);
    } } });
    const file = await syncNativeRules(sync);
    await runRulesCommand({ action: 'clean', all, yes: true, cwd, baseDir: brainHome,
      output: message => assert.match(message, /Removed 1/), confirm: async () => false });
    gate.resolve();
    await assert.rejects(delayed, /cleaned or replaced/);
    assert.equal(fs.existsSync(file.managedPath), false);
    assert.equal(readRulesCache(getAccountStateDir(brainHome, accountId), workspaceId)?.rulesEtag, etag);
  }
  const fresh = await syncNativeRules(sync);
  assert.ok('digest' in fresh && nativeRulesMatch(fresh, etag));
});

it('keeps project guidance and native sync from claiming the same Codex file in either order', async (t) => {
  const { brainHome, cwd, temp } = fixture(t);
  const sync = { brainHome, cwd, accountId, workspaceId, authorizationId, host: 'codex', api: apiFor([]) };
  const configure = () => init({ root: cwd, home: temp, client: 'codex', scope: 'project', yes: true, noHooks: true, output() {} });
  const record = await syncNativeRules(sync);
  await assert.rejects(configure(), /brainmcp rules clean/);
  assert.ok('digest' in record && nativeRulesMatch(record, etag));
  assert.equal(checkNativeRuleSync(brainHome).passed, true);
  assert.equal(await cleanupNativeRules({ brainHome, accountId }), 1);
  await configure();
  await assert.rejects(syncNativeRules(sync), /existing unmanaged instruction/);
});

it('cancels a sync still loading credentials when cleanup or rebind takes place', async (t) => {
  const { brainHome, cwd } = fixture(t);
  const api = apiFor([]);
  const otherId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  for (const rebind of [false, true]) {
    const ready = Promise.withResolvers<void>();
    const apiClient = { ...api, async getEffectiveCredentials() {
      await ready.promise;
      return { authType: 'oauth', authorizationId };
    } } as unknown as ApiClient;
    const delayed = runRulesCommand({ action: 'sync', cwd, baseDir: brainHome, apiClient,
      yes: true, output() {}, confirm: async () => true });
    if (rebind) fs.writeFileSync(path.join(cwd, '.brainmcp.json'), JSON.stringify({ workspaceId: otherId }));
    else await cleanupNativeRules({ brainHome, accountId, projectRoot: cwd });
    ready.resolve();
    await assert.rejects(delayed, /cleaned|binding|bound/);
    assert.equal(fs.existsSync(path.join(cwd, 'AGENTS.md')), false);
  }
});

it('retires native files on denial even when the old cache contains invalid JSON', async (t) => {
  const { brainHome, cwd } = fixture(t);
  const record = await syncNativeRules({ brainHome, cwd, accountId, workspaceId, authorizationId, host: 'claude-code', api: apiFor([]) });
  const file = rulesCachePath(getAccountStateDir(brainHome, accountId), workspaceId);
  fs.writeFileSync(file, '{');
  const creds: StoredCredentials = { version: 1, authType: 'oauth', accessToken: 'fixture', authorizationId, updatedAt: new Date().toISOString() };
  const apiClient = { async request() {
    return { workspace: { id: workspaceId, name: 'Fixture' }, omissions: { rulesWithheld: true } };
  } } as unknown as ApiClient;
  await fetchSessionStartOrientation({ apiClient, creds, baseDir: brainHome, cwd, host: 'codex' });
  assert.equal(fs.existsSync(record.managedPath), false);
  assert.equal(fs.existsSync(file), false);
});

it('keeps edited instructions but removes other managed files on workspace denial', async (t) => {
  const { brainHome, cwd } = fixture(t);
  const sync = { brainHome, cwd, accountId, workspaceId, authorizationId, api: apiFor([]) };
  const edited = await syncNativeRules({ ...sync, host: 'codex' });
  const clean = await syncNativeRules({ ...sync, host: 'claude-code' });
  fs.appendFileSync(edited.managedPath, 'Manual notes');
  await assert.rejects(cleanupNativeRules({ brainHome, accountId, projectRoot: cwd }), /edited/);
  assert.ok(fs.existsSync(clean.managedPath), 'manual cleanup still preflights the whole selection');
  const creds: StoredCredentials = { version: 1, authType: 'oauth', accessToken: 'fixture', authorizationId, updatedAt: new Date().toISOString() };
  const apiClient = { async request() {
    return { workspace: { id: workspaceId, name: 'Fixture' }, omissions: { rulesWithheld: true } };
  } } as unknown as ApiClient;
  const response = await fetchSessionStartOrientation({ apiClient, creds, baseDir: brainHome, cwd, host: 'codex' });
  assert.match(response, /withheld/);
  assert.match(response, /rules status/);
  assert.equal(fs.existsSync(clean.managedPath), false);
  assert.match(fs.readFileSync(edited.managedPath, 'utf8'), /Manual notes/);
  assert.deepEqual(listNativeRuleRecords(brainHome).map(record => record.host), ['codex']);
  assert.equal(readRulesCache(getAccountStateDir(brainHome, accountId), workspaceId), null);
});
