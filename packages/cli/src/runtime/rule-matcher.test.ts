import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
import { CAPTURE_POLICY_VERSION } from '@brainmcp/agent-config';
import { matchesRuleKeyword, matchesRulePath, matchesRuleTool, matchesRuleToolInput } from '@brainmcp/types/rule-triggers';
import type { RuleBundleItem } from '@brainmcp/types/rule-delivery';
import type { ApiClient } from '../lib/api-client.js';
import type { StoredCredentials } from '../lib/credentials.js';
import { PREFERENCES_SCHEMA_VERSION, type HookEvent } from '../lib/cli-contracts.js';
import { withSessionLock } from './lock.js';
import { dispatchHookEvent } from './hook-dispatcher.js';
import { enqueueCaptureItem, readQueueItem, updateQueueItem } from './queue.js';
import { evaluateLocalRuleMatch } from './rule-matcher.js';
import { readRulesCache, saveRulesCache } from './rules-cache.js';
import { switchCurrentAccount, writePreferences } from './storage.js';

const workspaceId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function fixture(t: TestContext, items: Array<Partial<RuleBundleItem>>) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-rule-match-'));
  t.after(() => fs.rmSync(temporary, { recursive: true, force: true }));
  const cwd = path.join(temporary, 'project');
  const stateDir = path.join(temporary, 'state');
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(cwd, '.brainmcp.json'), JSON.stringify({ workspaceId }));
  const cache = {
    version: 1 as const, workspaceId, authorizationId: 'fixture', rulesEtag: 'f'.repeat(64), syncedAt: new Date().toISOString(),
    items: items.map((item, index): RuleBundleItem => ({
      id: `rule-${index}`, scope: 'workspace', revision: 1, priority: 'normal',
      directive: 'Read this fixture.', directiveSource: 'authored',
      body: `Rule instruction ${index}.`, bodyComplete: true, updatedAt: new Date().toISOString(),
      bodyResourceUri: `brain://workspace/${workspaceId}/rule/rule-${index}/content/0/revision/1`, ...item,
    })),
  };
  saveRulesCache(stateDir, cache);
  return { cwd, stateDir, cache };
}

it('labels the source of matching instructions, directives and previews', async (t) => {
  const triggers = { keywords: ['ship'] };
  const { cwd, stateDir } = fixture(t, [
    { triggers }, { triggers, scope: 'global', body: 'a'.repeat(3000) },
    { triggers, body: 'b'.repeat(3000), directiveSource: 'extracted_preview' },
  ]);
  const output = await evaluateLocalRuleMatch({ client: 'claude-code', event: 'UserPromptSubmit', cwd, sessionKey: 'scope', prompt: 'ship' }, { stateDir });
  assert.match(output!, /Workspace Rule:/);
  assert.match(output!, /Account Rule directive:/);
  assert.match(output!, /Incomplete Workspace Rule preview:/);
});

it('matches bounded globs, whole keywords and exact tool command prefixes', () => {
  assert.ok(matchesRulePath('apps/**/routes/*.{ts,tsx}', 'apps/team/api/routes/example.ts'));
  assert.ok(matchesRulePath('apps/**/routes/*.ts', 'apps/routes/a.ts'));
  assert.equal(matchesRulePath('apps/**/routes/*.ts', '../apps/routes/a.ts'), false);
  assert.equal(matchesRulePath('a*a*a*a*a*a*b', 'a'.repeat(20_000) + 'c'), false);
  assert.ok(matchesRuleTool('Bash:pnpm deploy', 'bash', ' pnpm deploy --dry-run'));
  assert.ok(matchesRuleToolInput('Bash:pnpm test:unit', 'Bash pnpm test:unit'));
  assert.ok(matchesRuleToolInput('Bash:pnpm test:unit', 'Bash: pnpm test:unit'));
  assert.equal(matchesRuleTool('Bash:pnpm deploy', 'Bash', 'pnpm deploy-other'), false);
  assert.ok(matchesRuleKeyword('Release notes', 'Please check RELEASE NOTES today.'));
  assert.equal(matchesRuleKeyword('release', 'prerelease'), false);
});

it('delivers one revision per session, resets on compaction, and never stores the prompt or tool arguments', async (t) => {
  const { cwd, stateDir, cache } = fixture(t, [
    { triggers: { keywords: ['release notes'] } },
    { triggers: { paths: ['apps/**'] } },
    { priority: 'critical' },
  ]);
  const event: HookEvent = { client: 'claude-code', cwd, sessionKey: 'synthetic-raw-session', event: 'UserPromptSubmit', prompt: 'Release notes, with PRIVATE_PROMPT_FIXTURE' };
  assert.match(await evaluateLocalRuleMatch(event, { stateDir }) ?? '', /Rule instruction 0/);
  assert.equal(await evaluateLocalRuleMatch(event, { stateDir }), undefined);
  assert.match(await evaluateLocalRuleMatch({ ...event, event: 'PreToolUse', toolName: 'Read', toolInput: { file_path: path.join(cwd, 'apps/PRIVATE_PATH_FIXTURE') } }, { stateDir }) ?? '', /Rule instruction 1/);
  assert.match(await evaluateLocalRuleMatch({ ...event, event: 'SessionStart', source: 'compact' }, { stateDir }) ?? '', /Rule instruction 2/);
  assert.match(await evaluateLocalRuleMatch(event, { stateDir }) ?? '', /Rule instruction 0/);
  cache.items[0]!.revision = 2;
  saveRulesCache(stateDir, cache);
  assert.match(await evaluateLocalRuleMatch(event, { stateDir }) ?? '', /Rule instruction 0/);
  const stored = fs.readFileSync(path.join(stateDir, 'rule-injection-state.json'), 'utf8');
  assert.doesNotMatch(stored, /PRIVATE_|synthetic-raw-session|Rule instruction/);
});

it('injects through Claude Code with capture off or on without requesting credentials or a network read', async (t) => {
  const { cwd, stateDir } = fixture(t, [{ triggers: { keywords: ['release'] } }, { triggers: { tools: ['bash:pnpm deploy'] } }]);
  let requests = 0;
  const apiClient = { request: async () => { requests += 1; throw new Error('unexpected network request'); } } as unknown as ApiClient;
  for (const captureEnabled of [false, true]) {
    writePreferences({ version: PREFERENCES_SCHEMA_VERSION, enabledWorkspaceId: workspaceId,
      ruleMatchingEnabled: true, consent: { captureEnabled, includePrompts: false, policyVersion: CAPTURE_POLICY_VERSION } }, stateDir);
    const event: HookEvent = {
      client: 'claude-code', event: 'UserPromptSubmit', cwd, sessionKey: `capture-${captureEnabled}`, prompt: 'Review release text',
    };
    const result = await dispatchHookEvent(event, { baseDir: stateDir, apiClient, credentials: null });
    assert.deepEqual(result.outputPayload, { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'Workspace Rule: Rule instruction 0.' } });
    const tool = await dispatchHookEvent({ ...event, event: 'PreToolUse', toolName: 'Bash', toolInput: { command: 'pnpm deploy --dry-run' } },
      { baseDir: stateDir, apiClient, credentials: null });
    assert.deepEqual(tool.outputPayload, { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: 'Workspace Rule: Rule instruction 1.' } });
  }
  assert.equal(requests, 0);
});

it('delivers a tool Rule while a due digest retry remains subject to capture consent', async (t) => {
  const { cwd, stateDir } = fixture(t, [{ triggers: { tools: ['read'] } }]);
  enqueueCaptureItem({ digestId: 'due-retry', workspaceId, authorizationId: 'fixture', consentRevision: 1,
    captureTrigger: 'pre_compact', policyVersion: CAPTURE_POLICY_VERSION, digestText: 'Previously captured summary',
    projectRoots: [cwd] }, stateDir);
  updateQueueItem('due-retry', { attempts: 1, nextRetryAt: new Date(Date.now() - 1000).toISOString() }, stateDir);
  const queued = readQueueItem('due-retry', stateDir);
  assert.ok(queued);
  let flushes = 0;
  const startBackgroundFlush = async ({ baseDir }: { baseDir?: string }) => {
    assert.equal(baseDir, stateDir);
    flushes += 1;
    return true;
  };
  const apiClient = { request: async () => assert.fail('matching must never read from the network') } as unknown as ApiClient;
  for (const captureEnabled of [false, true]) {
    writePreferences({ version: PREFERENCES_SCHEMA_VERSION, enabledWorkspaceId: workspaceId, ruleMatchingEnabled: true,
      consent: { captureEnabled, includePrompts: false, policyVersion: CAPTURE_POLICY_VERSION } }, stateDir);
    const result = await dispatchHookEvent({ client: 'claude-code', event: 'PreToolUse', cwd, sessionKey: `retry-${captureEnabled}`,
      toolName: 'Read', toolInput: { file_path: 'PRIVATE_PATH_FIXTURE' } }, { baseDir: stateDir, credentials: null, apiClient, startBackgroundFlush });
    assert.deepEqual(result.outputPayload, { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: 'Workspace Rule: Rule instruction 0.' } });
    assert.equal(flushes, captureEnabled ? 1 : 0);
  }
  assert.deepEqual(readQueueItem('due-retry', stateDir), queued);
  assert.doesNotMatch(fs.readFileSync(path.join(stateDir, 'rule-injection-state.json'), 'utf8'), /PRIVATE_PATH_FIXTURE|Previously captured summary/);
});

it('drops a contradicted cache even when orientation cannot refresh the bundle', async (t) => {
  const { cwd, stateDir: brainHome, cache } = fixture(t, [{ triggers: { keywords: ['release'] } }]);
  const stateDir = switchCurrentAccount(brainHome, 'fixture-account');
  saveRulesCache(stateDir, cache);
  writePreferences({ version: PREFERENCES_SCHEMA_VERSION, ruleMatchingEnabled: true,
    consent: { captureEnabled: false, includePrompts: false, policyVersion: CAPTURE_POLICY_VERSION } }, stateDir);
  const credentials: StoredCredentials = { version: 1, authType: 'oauth', accessToken: 'fixture', authorizationId: cache.authorizationId,
    defaultWorkspaceId: workspaceId, updatedAt: new Date().toISOString() };
  let concurrent = false;
  const apiClient = { request: async (route: string) => {
    if (concurrent) saveRulesCache(stateDir, { ...cache, rulesEtag: 'b'.repeat(64) });
    if (route.includes('/orient')) return { workspace: { id: workspaceId, name: 'Fixture' },
      rules: { status: 'ok', rulesEtag: 'a'.repeat(64), items: [] } };
    throw Object.assign(new Error('Unavailable'), { status: 503 });
  } } as unknown as ApiClient;
  const orient = () => dispatchHookEvent({ client: 'claude-code', event: 'SessionStart', source: 'startup', cwd, sessionKey: 'refresh' },
    { baseDir: brainHome, credentials, apiClient });
  await orient();
  assert.equal(readRulesCache(stateDir, workspaceId), null);
  saveRulesCache(stateDir, { ...cache, syncedAt: new Date(Date.now() + 60_000).toISOString() });
  await orient();
  assert.equal(readRulesCache(stateDir, workspaceId), null);
  saveRulesCache(stateDir, cache);
  concurrent = true;
  await orient();
  assert.equal(readRulesCache(stateDir, workspaceId)?.rulesEtag, 'b'.repeat(64));
  concurrent = false;
  await withSessionLock('native-rules', orient, { baseDir: path.join(brainHome, 'shared') });
  assert.equal(readRulesCache(stateDir, workspaceId), null);
  assert.equal(await evaluateLocalRuleMatch({ client: 'claude-code', event: 'UserPromptSubmit', cwd,
    sessionKey: 'refresh', prompt: 'release' }, { stateDir }), undefined);
});

it('re-anchors only current critical Rules after an authorized compaction and withholds them on denial', async (t) => {
  const { cwd, stateDir: brainHome, cache } = fixture(t, [{ priority: 'critical' }]);
  const stateDir = switchCurrentAccount(brainHome, 'fixture-account');
  saveRulesCache(stateDir, cache);
  const credentials: StoredCredentials = { version: 1, authType: 'oauth', accessToken: 'fixture', authorizationId: cache.authorizationId,
    defaultWorkspaceId: workspaceId, updatedAt: new Date().toISOString() };
  const event: HookEvent = { client: 'claude-code', event: 'SessionStart', source: 'compact', cwd, sessionKey: 'compaction' };
  for (const captureEnabled of [false, true]) {
    saveRulesCache(stateDir, cache);
    writePreferences({ version: PREFERENCES_SCHEMA_VERSION, enabledWorkspaceId: workspaceId, ruleMatchingEnabled: true,
      consent: { captureEnabled, includePrompts: false, policyVersion: CAPTURE_POLICY_VERSION } }, stateDir);
    const apiClient = { request: async () => ({ workspace: { id: workspaceId, name: 'Fixture' }, rules: {
      status: 'ok', rulesEtag: cache.rulesEtag, items: [],
    } }) } as unknown as ApiClient;
    const success = await dispatchHookEvent(event, { baseDir: brainHome, credentials, apiClient });
    assert.match(JSON.stringify(success.outputPayload), /Rule instruction 0/);

    const denied = { request: async () => { throw Object.assign(new Error('Forbidden'), { status: 403 }); } } as unknown as ApiClient;
    const rejection = await dispatchHookEvent(event, { baseDir: brainHome, credentials, apiClient: denied });
    assert.doesNotMatch(JSON.stringify(rejection.outputPayload), /Rule instruction 0/);
    assert.equal(readRulesCache(stateDir, workspaceId), null);
  }
});

it('matches non-existent Write targets under symlinked ancestors and falls back to directive on tight compaction budgets', async (t) => {
  const { cwd, stateDir } = fixture(t, [
    { triggers: { paths: ['apps/**'] }, body: 'App path rule.' },
    { priority: 'critical', directive: 'Keep critical invariants intact.', body: 'c'.repeat(2_000) },
  ]);
  const subdir = path.join(cwd, 'packages');
  fs.mkdirSync(subdir);
  const linkDir = path.join(path.dirname(cwd), 'project-link');
  fs.symlinkSync(cwd, linkDir);
  const symlinkedSubdir = path.join(linkDir, 'packages');

  const pathMatch = await evaluateLocalRuleMatch({
    client: 'claude-code',
    event: 'PreToolUse',
    cwd: symlinkedSubdir,
    sessionKey: 'symlink-write',
    toolName: 'Write',
    toolInput: { file_path: '../apps/new-dir/new-file.ts' },
  }, { stateDir });
  assert.match(pathMatch ?? '', /App path rule\./);

  const compactMatch = await evaluateLocalRuleMatch({
    client: 'claude-code',
    event: 'SessionStart',
    source: 'compact',
    cwd,
    sessionKey: 'tight-compact',
  }, { stateDir, maxBytes: 1_800 });
  assert.match(compactMatch ?? '', /Workspace Rule directive: Keep critical invariants intact\./);
  assert.doesNotMatch(compactMatch ?? '', /More matching Rules are available/);
});
