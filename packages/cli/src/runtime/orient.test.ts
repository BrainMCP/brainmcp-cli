import assert from 'node:assert/strict';
import { ANSWER_GROUNDING_BRIEF_GUIDANCE } from '@brainmcp/agent-config';
import { describe, it } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveStateDir } from './storage.js';
import {
  INIT_ORIENT_CONTEXT_MAX_CHARS,
  ORIENT_CONTEXT_MAX_CHARS,
  formatOrientAdditionalContext,
  isSessionStartEvent,
  isUserPromptEvent,
  loginOrientationMessage,
  fetchSessionStartOrientation,
  readProjectWorkspaceId,
  resolveOrientWorkspaceId,
  safeSessionStartOrientation,
  clearOrientCache,
  classifyOrientFailure,
  SESSION_START_MAX_TIMEOUT_MS,
  SESSION_START_REPORT_MARGIN_MS,
} from './orient.js';
import { ApiClient, CompanionReauthRequiredError } from '../lib/api-client.js';
import { MemoryCredentialStore, type StoredCredentials } from '../lib/credentials.js';
import { OAuthClient, OAuthRefreshFailedError } from '../lib/oauth-client.js';

const workspaceId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const workspace = { id: workspaceId, name: 'Demo' };


/** The packet points to Brain's always-on guidance instead of repeating its grounding text. */
function assertWorkspacePacket(context: string) {
  assert.match(context, /the Brain guidance covers grounding and saving/);
  assert.ok(!context.includes(ANSWER_GROUNDING_BRIEF_GUIDANCE));
}

describe('parent context in companion orientation', () => {
  const creds = { version: 1, authType: 'oauth', accessToken: 'fixture', defaultWorkspaceId: workspaceId, updatedAt: new Date().toISOString() } as StoredCredentials;
  const failure = (status: number, code: string) => Object.assign(new Error('bounded failure'), { status, code });
  const parentContext = (overrides: Record<string, unknown> = {}) => ({
    status: 'available', sourceWorkspaceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Handbook',
    rules: [{ id: 'r1', body: 'Cite parent sources.', revision: 1 }, { id: 'r2', body: 'Use metric units.', revision: 2 }],
    counts: { cores: 2, neurons: 5, skills: 1 }, howToRead: 'Open parent items with brain_node_read and sourceWorkspaceId.', fix: null, ...overrides,
  });

  it('identifies the Rule scopes in precedence order and recovers locally clipped parents', () => {
    const bundle = `brain://workspace/${workspaceId}/rules/bundle/start-markdown`;
    const rules = { rulesFormat: 'v2', bundleNextCall: { resourceUri: bundle },
      items: [{ scope: 'global', body: 'Use UTC.' }, { scope: 'workspace', body: 'Use local time.' }] };
    const context = formatOrientAdditionalContext({ workspace, rules });
    assert.match(context, /Account Rule: Use UTC\./);
    assert.match(context, /Workspace Rule: Use local time\./);
    const clipped = formatOrientAdditionalContext({ workspace, rules,
      parentContext: parentContext({ rules: [{ id: 'p', body: 'x'.repeat(5_000) }] }) });
    assert.match(clipped, /recover omitted content through brain_workspace_overview/);
    assert.ok(clipped.includes(bundle));
  });

  it('requires recovery before displaying a Rule whose trigger conditions were deferred', () => {
    const bundle = `brain://workspace/${workspaceId}/rules/bundle/start-markdown`;
    const context = formatOrientAdditionalContext({ workspace, rules: { rulesFormat: 'v2',
      bundleNextCall: { resourceUri: bundle },
      items: [{ directive: 'Only apply when a trigger matches.', directiveSource: 'authored', triggersDeferred: true }],
    } });
    assert.ok(context.includes(`Read ${bundle}`));
    assert.doesNotMatch(context, /Only apply when a trigger matches/);
  });

  it('summarizes an available parent and its Rules next to the local Rules', () => {
    const context = formatOrientAdditionalContext({ workspace, rules: { items: [{ body: 'Orient first.' }] }, parentContext: parentContext() });
    assert.match(context, /Rule: Orient first\./);
    assert.match(context, /Parent context: this workspace inherits from "Handbook" \(available, read-only\)\. 2 parent Rules apply: follow them like this workspace's Rules\. Write only to this workspace, never to the parent\./);
    assert.match(context, /Parent Rule: Cite parent sources\./);
    assert.match(context, /Parent Rule: Use metric units\./);
    assert.doesNotMatch(context, /Rules or other context are incomplete/);
    assert.doesNotMatch(context, /acknowledg|strict|mandatory/i);
  });

  it('delivers every short local and parent Rule that fits and discloses malformed parent Rules', () => {
    const local = ['one', 'two', 'three', 'four'].map((word) => ({ body: `Local ${word}.` }));
    const context = formatOrientAdditionalContext({ workspace, rules: { items: local }, parentContext: parentContext() });
    assert.doesNotMatch(context, /Rules or other context are incomplete/);
    assert.equal(context.match(/^Parent Rule: /gm)?.length, 2);
    assert.match(context, /2 parent Rules apply/);
    const malformed = formatOrientAdditionalContext({ workspace, rules: { items: [] },
      parentContext: parentContext({ rules: [{ id: 'r1', body: 'Valid parent rule.' }, { id: 'r2', body: 7 }] }) });
    assert.match(malformed, /Rules or other context are incomplete/);
    assert.match(malformed, /Parent Rule: Valid parent rule\./);
    assert.match(malformed, /Parent Rules are incomplete here \(1 listed\)/);
  });

  it('never calls a parent Rule page complete when it has more Rules or left bodies out', () => {
    const more = formatOrientAdditionalContext({ workspace, rules: { items: [] }, parentContext: parentContext({
      rulesPage: { totalCount: 23, returnedCount: 2, hasMore: true, continuation: { resourceUri: 'brain://next' }, complete: false } }) });
    assert.match(more, /Parent Rules are incomplete here \(2 listed of 23\): follow the listed ones like this workspace's Rules and read the rest through brain_workspace_overview parentContext/);
    assert.doesNotMatch(more, /2 parent Rules apply/);
    assert.match(more, /Rules or other context are incomplete/);
    assert.match(more, /Parent Rule: Cite parent sources\./);
    const cutBodies = formatOrientAdditionalContext({ workspace, rules: { items: [] }, parentContext: parentContext({
      rulesPage: { totalCount: 2, returnedCount: 2, hasMore: false, continuation: null, complete: false } }) });
    assert.match(cutBodies, /Parent Rules are incomplete here \(2 listed\)/);
    assert.match(cutBodies, /Rules or other context are incomplete/);
    const complete = formatOrientAdditionalContext({ workspace, rules: { items: [] }, parentContext: parentContext({
      rulesPage: { totalCount: 2, returnedCount: 2, hasMore: false, continuation: null, complete: true } }) });
    assert.match(complete, /2 parent Rules apply: follow them/);
    assert.doesNotMatch(complete, /Parent Rules are incomplete|Rules or other context are incomplete/);
  });

  it('names the fix when the parent is not available and prints no parent Rules', () => {
    const context = formatOrientAdditionalContext({ workspace, rules: { items: [] }, parentContext: parentContext({
      status: 'needs_approval', rules: [], counts: null,
      fix: { message: 'Approve this connection under Settings → Agent connections → Parent read access.', dashboardPath: `/workspaces/${workspaceId}/settings` },
    }) });
    assert.match(context, /inherits from "Handbook" \(needs approval for this connection\)/);
    assert.match(context, /were not loaded for this companion connection; the host connection may differ/);
    assert.match(context, new RegExp(`Fix: Approve this connection under Settings → Agent connections → Parent read access\\. \\(dashboard: /workspaces/${workspaceId}/settings\\)`));
    assert.doesNotMatch(context, /^Parent Rule|apply:/m);
    const unnamed = formatOrientAdditionalContext({ workspace, rules: { items: [] }, parentContext: parentContext({ status: 'no_access', name: null, rules: [], fix: null }) });
    assert.match(unnamed, /inherits from a parent workspace \(not read by this companion\)/);
    assert.doesNotMatch(unnamed, /Fix:/);
  });

  it('says the companion itself never reads parent context, matching the fix the API sends it', () => {
    // packages/api readParentContext answers every CLI companion (and API key) with this block.
    const context = formatOrientAdditionalContext({ workspace, rules: { items: [] }, parentContext: parentContext({
      status: 'no_access', sourceWorkspaceId: null, name: null, rules: [], counts: null,
      fix: { message: 'API keys and the CLI companion never read parent context. Use an MCP connection approved for the parent.' } }) });
    assert.match(context, /\(not read by this companion\)\. The CLI companion never reads parent context, so parent Rules and knowledge are not in this packet\. Agents connected over MCP read them once that connection is approved for the parent/);
    assert.doesNotMatch(context, /has no access|cannot read the parent|Fix:/);
    assert.doesNotMatch(context, /^Parent Rule/m);
  });

  it('adds nothing for a workspace without a parent', () => {
    assert.doesNotMatch(formatOrientAdditionalContext({ workspace, rules: { items: [{ body: 'Orient first.' }] } }), /Parent/);
  });

  it('reports a paused child (no paid plan) once, without a sign-in prompt or another read', async () => {
    const requests: string[] = [];
    const context = await fetchSessionStartOrientation({ creds, apiClient: { request: async (path: string) => {
      requests.push(path); throw failure(403, 'workspace_inheritance_paid_plan_required');
    } } as any });
    assert.deepEqual(requests, [`/api/workspaces/${workspaceId}/orient?rulesFormat=v2`]);
    assert.match(context, /agent access is paused/);
    assert.match(context, /No workspace or parent knowledge was loaded/);
    assert.match(context, /Do not retry through another tool/);
    assert.doesNotMatch(context, /Run `brainmcp login`/);
  });

  it('treats any other refusal as an ordinary failed orientation, with no Rule handshake', async () => {
    for (const code of ['context_writer_unsupported', 'parent_context_consent_required', 'rules_context_required']) {
      await assert.rejects(fetchSessionStartOrientation({ creds, apiClient: { request: async () => { throw failure(403, code); } } as any }),
        (error: unknown) => error instanceof Error && error.name === 'OrientRequestsFailedError');
    }
  });
});

function tempBaseDir(t: { after(fn: () => void): void }): string {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-orient-log-'));
  t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));
  return baseDir;
}

function readRuntimeLog(baseDir: string): Array<{ event: string; metadata?: Record<string, unknown> & { failures?: Array<{ kind: string }> } }> {
  const logs: string[] = [];
  const walk = (dir: string) => fs.readdirSync(dir, { withFileTypes: true }).forEach((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.name === 'runtime.log') logs.push(fs.readFileSync(full, 'utf8'));
  });
  walk(baseDir);
  return logs.join('').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function failureKinds(baseDir: string): string[] | undefined {
  return readRuntimeLog(baseDir).find((line) => line.event === 'orient_fetch_failed')?.metadata?.failures?.map((failure) => failure.kind);
}

describe('SessionStart orientation (AHI-D18)', () => {
  it('identifies session start vs prompt events', () => {
    assert.equal(isSessionStartEvent('SessionStart'), true);
    assert.equal(isSessionStartEvent('sessionStart'), true);
    assert.equal(isUserPromptEvent('UserPromptSubmit'), true);
    assert.equal(isUserPromptEvent('SessionStart'), false);
  });

  it('leaves semantic workspace inference to the host agent when the hook has no binding', () => {
    const resolved = resolveOrientWorkspaceId({
      version: 1,
      authType: 'oauth',
      accessToken: 't',
      workspaces: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'],
      updatedAt: new Date().toISOString(),
    });
    assert.equal(resolved.reason, 'select');
    assert.equal(resolved.workspaceId, null);
  });

  it('hands unresolved orientation to the agent without demanding a default or a user choice', async () => {
    const requests: string[] = [];
    const context = await fetchSessionStartOrientation({
      creds: { version: 1, authType: 'oauth', accessToken: 'fixture', updatedAt: new Date().toISOString() },
      apiClient: { request: async (requestPath: string) => {
        requests.push(requestPath);
        return { workspaces: [
          { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Project A' },
          { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Project B' },
        ] };
      } } as any,
    });
    assert.deepEqual(requests, ['/api/mcp/workspaces']);
    assert.match(context, /brain_workspaces_list/);
    assert.match(context, /infer the best authorized workspace/);
    assert.match(context, /Several plausible candidates are not a reason to stop and ask/);
    assert.doesNotMatch(context, /set a default before|No workspace was guessed/);
  });

  it('orients to the grant default from account.defaultWorkspaceId when credentials lack one', async () => {
    const otherId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const creds = { version: 1 as const, authType: 'oauth' as const, accessToken: 'fixture',
      workspaces: [workspaceId, otherId], updatedAt: new Date().toISOString() };
    // The real listing shape: the default is on `account`; rows carry no `isDefault`.
    const listing = {
      account: { defaultWorkspaceId: otherId, allowedWorkspaceIds: [workspaceId, otherId] },
      workspaces: [{ id: workspaceId, name: 'Project A' }, { id: otherId, name: 'Project B' }],
    };
    assert.deepEqual(resolveOrientWorkspaceId(creds, listing), { workspaceId: otherId, reason: 'ok' });
    // An unreachable default is not used; two candidates remain the agent's choice.
    assert.deepEqual(
      resolveOrientWorkspaceId(creds, { ...listing, account: { defaultWorkspaceId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' } }),
      { workspaceId: null, reason: 'select' }
    );
    assert.deepEqual(
      resolveOrientWorkspaceId(creds, { workspaces: [{ id: workspaceId }, { id: otherId, isDefault: true }] }),
      { workspaceId: otherId, reason: 'ok' }
    );
    assert.deepEqual(resolveOrientWorkspaceId(creds, { workspaces: [{ id: workspaceId }] }), { workspaceId, reason: 'ok' });

    const requests: string[] = [];
    const context = await fetchSessionStartOrientation({
      creds,
      cwd: os.tmpdir(),
      apiClient: { request: async (requestPath: string) => {
        requests.push(requestPath);
        return requestPath === '/api/mcp/workspaces' ? listing : { workspace: { id: otherId, name: 'Project B' } };
      } } as any,
    });
    assert.deepEqual(requests, ['/api/mcp/workspaces', `/api/workspaces/${otherId}/orient?rulesFormat=v2`]);
    assert.match(context, /Project B/);
  });

  it('asks for login without a remote request when credentials are missing', () => {
    assert.equal(resolveOrientWorkspaceId(null).reason, 'login');
    assert.match(loginOrientationMessage(), /No remote request was made/);
  });

  it('formats compact additional context, and login cleanup removes legacy orient cache files', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-orient-'));
    const context = formatOrientAdditionalContext({
      workspace,
      pendingProposalCount: 2,
      writeBackHint: 'Propose durable knowledge.',
      rules: { items: [{ body: 'Orient first.' }] },
    });
    assert.match(context, /no user prompt was sent/i);
    assert.match(context, /Demo/);
    // Orientation is never cached; older CLI versions may have left cache files.
    const cacheDir = path.join(resolveStateDir(tempDir), 'cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(path.join(cacheDir, 'orient-legacy.json'), JSON.stringify({ context }));
    fs.writeFileSync(path.join(cacheDir, 'unrelated.json'), '{}');
    clearOrientCache(tempDir);
    assert.equal(fs.existsSync(path.join(cacheDir, 'orient-legacy.json')), false);
    assert.equal(fs.existsSync(path.join(cacheDir, 'unrelated.json')), true);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('distinguishes requested revisions from proposals still awaiting review in startup context', () => {
    const uri = `brain://workspace/${workspaceId}/proposal/proposal-1`;
    const context = formatOrientAdditionalContext({
      workspace, pendingProposalCount: 3, changesRequestedProposalCount: 3,
      revisionRequests: [{ title: 'Add a source', feedback: 'Include\nthe origin URL.', resourceUri: uri }],
    });
    assert.match(context, /Proposals with changes requested: 3/);
    assert.match(context, /Changes requested on Add a source: "Include the origin URL\."/);
    assert.ok(context.includes(uri));
    assert.doesNotMatch(context, /Pending proposals: 3/);
  });

  it('keeps workspace details, drops the write-back reminder and identifies incomplete Rule excerpts under the packet cap', () => {
    const context = formatOrientAdditionalContext({
      workspace,
      rules: { items: [{ body: 'a'.repeat(6_000) }, { body: 'Complete short rule.' }] },
      authorization: { scopes: ['graph:read', 'changes:write'] },
      writeBackHint: 'b'.repeat(10_000),
    });
    assert.ok(context.length <= ORIENT_CONTEXT_MAX_CHARS);
    assertWorkspacePacket(context);
    assert.match(context, /call brain_workspace_overview for full Rules/);
    assert.match(context, /Rule preview \(incomplete\): a{159}…/);
    assert.match(context, /Rule: Complete short rule\./);
    // The always-on guidance already carries write-back; the reminder no longer fills the packet.
    assert.doesNotMatch(context, /b{20}/);
  });

  it('does not claim useful orientation when the payload is missing or malformed', () => {
    for (const payload of [null, undefined, 'not context', [], {}, { error: 'unauthorized' }, { workspace: [] }, { workspace: { name: 'Missing id' } }]) {
      const context = formatOrientAdditionalContext(payload);
      assert.match(context, /returned no usable context/);
      assertWorkspacePacket(context);
      assert.doesNotMatch(context, /orientation is available/);
    }
  });

  it('recovers partial Rule data without throwing or presenting it as complete', () => {
    for (const rules of [null, [], { items: {} }, { items: [null, false, { body: 4 }, { body: 'Valid rule.' }] }]) {
      const context = formatOrientAdditionalContext({ workspace, rules });
      assert.match(context, /Rules or other context are incomplete/);
      assert.match(context, /brain_workspace_overview/);
      if (rules && 'items' in rules && Array.isArray(rules.items)) assert.match(context, /Rule: Valid rule/);
    }
    for (const extra of [
      { rules: { items: [], truncated: true, omittedRules: ['rule-id'] } },
      { rules: { items: [] }, responseCap: { applied: true } },
    ]) {
      assert.match(formatOrientAdditionalContext({ workspace, ...extra }), /Rules or other context are incomplete/);
    }
  });

  it('formats two_factor_required parent status without falling back to the raw code', () => {
    const context = formatOrientAdditionalContext({
      workspace,
      parentContext: {
        parentWorkspace: { id: 'parent-1', name: 'Org Parent' },
        status: 'two_factor_required',
        rules: { items: [] },
      },
    });
    assert.match(context, /requires two-factor authentication/);
    assert.doesNotMatch(context, /two_factor_required/);
  });

  it('says unavailable Rules are not "no Rules", and stays quiet when the server omits status', () => {
    const unavailable = /Brain Rules could not be loaded; do not assume this workspace has no Rules/;
    // A degraded server response: no items, marked truncated, with an omission note.
    const degraded = formatOrientAdditionalContext({
      workspace,
      rules: { items: [], truncated: true, omittedRules: [], status: 'unavailable' },
      omissions: { rules: 'Rules could not be loaded.' },
    });
    assert.match(degraded, unavailable);
    assert.match(degraded, /Rules or other context are incomplete/);
    // Status alone is enough, even when an older aggregator forgot `truncated`.
    const statusOnly = formatOrientAdditionalContext({ workspace, rules: { items: [], status: 'unavailable' } });
    assert.match(statusOnly, unavailable);
    assert.match(statusOnly, /Rules or other context are incomplete/);
    for (const rules of [{ items: [{ body: 'Orient first.' }], status: 'ok' }, { items: [{ body: 'Orient first.' }] }]) {
      const context = formatOrientAdditionalContext({ workspace, rules });
      assert.doesNotMatch(context, unavailable);
      assert.doesNotMatch(context, /Rules or other context are incomplete/);
      assert.match(context, /Rule: Orient first\./);
    }
  });

  it('reports an unavailable review policy instead of the fallback review claim, and surfaces must-tell actions', () => {
    const authorization = { scopes: ['changes:write'] };
    const fallbackReview = { writePath: 'brain_change_propose', humanReviewRequired: true };
    const unavailable = formatOrientAdditionalContext({
      workspace,
      authorization,
      review: { ...fallbackReview, policyStatus: 'unavailable', policyReason: 'control_plane_unavailable' },
      recommendedNextActions: [
        { title: 'Review policy could not be loaded', reason: 'The control-plane review-policy read failed.\nRetry overview.', mustSurfaceToUser: true, blocksAgentWork: false },
        { title: 'Internal hint', reason: 'Not for the user.', blocksAgentWork: false },
        { title: 'x'.repeat(1_000), reason: 'y'.repeat(1_000), mustSurfaceToUser: true, blocksAgentWork: false },
        { title: 'Third', reason: '', mustSurfaceToUser: true, blocksAgentWork: false },
        { title: 'Fourth is over the cap', mustSurfaceToUser: true, blocksAgentWork: false },
        null,
        { title: 7, mustSurfaceToUser: true },
      ],
    });
    assert.match(unavailable, /Review policy could not be loaded; do not assume writes need review or that they auto-apply\. Retry brain_workspace_overview before writing\./);
    assert.doesNotMatch(unavailable, /Human review is required/);
    assert.match(unavailable, /^Tell the user: Review policy could not be loaded \(The control-plane review-policy read failed\. Retry overview\.\)$/m);
    assert.doesNotMatch(unavailable, /Internal hint|Fourth is over the cap/);
    assert.match(unavailable, /^Tell the user: Third$/m);
    const long = unavailable.split('\n').find((line) => line.startsWith('Tell the user: xxx'));
    assert.ok(long && long.length <= 240 && long.endsWith('…'));
    assert.ok(unavailable.length <= ORIENT_CONTEXT_MAX_CHARS);

    // Older servers send neither field: the review claim stays and nothing else is added.
    for (const review of [fallbackReview, { ...fallbackReview, policyStatus: 'ok' }]) {
      const context = formatOrientAdditionalContext({ workspace, authorization, review });
      assert.match(context, /Human review is required before graph writes apply\./);
      assert.doesNotMatch(context, /Review policy could not be loaded|Tell the user/);
    }
  });

  it('keeps read-only and unknown companion grants separate from host write access', () => {
    for (const authorization of [undefined, {}, { scopes: ['graph:read'] }, { scopes: null }, { scopes: [null] }]) {
      const context = formatOrientAdditionalContext({ workspace, authorization, writeBackHint: 'WRITE-ONLY-HINT' });
      assert.doesNotMatch(context, /WRITE-ONLY-HINT|Propose only new/);
      assert.match(context, /Host MCP permissions are independent|Companion write access is unknown/);
      assertWorkspacePacket(context);
    }
    assert.doesNotMatch(formatOrientAdditionalContext({ workspace, authorization: { scopes: ['changes:write'] }, writeBackHint: 'WRITE-ONLY-HINT' }), /WRITE-ONLY-HINT/);
  });

  it('retains identity and recovery before unusually long display text', () => {
    const context = formatOrientAdditionalContext({
      workspace: { ...workspace, name: 'x'.repeat(10_000) },
      // Older API deployments still sent activeRef; branches are gone, so it is not shown.
      activeRef: { type: 'live', branchId: null },
      rules: { items: [{ body: 'a'.repeat(399) + '😀 remainder' }] },
    });
    assert.ok(context.length <= ORIENT_CONTEXT_MAX_CHARS);
    assert.doesNotMatch(context, /Active ref/);
    assert.match(context, /Rule: a{399}😀 remainder/);
    assert.ok(context.isWellFormed());
    assert.ok(context.includes(workspaceId));
  });

  it('discloses failed and clipped workspaces without losing grounding or later identities', async (t) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-orient-multi-'));
    t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
    const ids = [workspaceId, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'];
    const roots = ids.map((id, index) => {
      const dir = path.join(tempDir, String(index));
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, '.brainmcp.json'), JSON.stringify({ workspaceId: id }));
      return dir;
    });
    const context = await fetchSessionStartOrientation({
      creds: { version: 1, authType: 'oauth', accessToken: 'fixture', updatedAt: new Date().toISOString() },
      workspaceRoots: roots,
      apiClient: { request: async (requestPath: string) => {
        const id = requestPath.split('/')[3];
        if (id === ids[1]) throw new Error('fixture failure');
        return { workspace: { id, name: 'x'.repeat(10_000) }, rules: { items: [{ body: 'a'.repeat(10_000) }] } };
      } } as any,
    });
    assert.ok(context.length <= ORIENT_CONTEXT_MAX_CHARS);
    assertWorkspacePacket(context);
    for (const id of ids) assert.ok(context.includes(id), id);
    assert.match(context, /1 workspace request\(s\) failed/);
    assert.match(context, /Clipped or omitted details are incomplete/);
    assert.match(context, /orientation unavailable/);
  });

  it('bounds crowded sessions and preserves recovery for unbound project roots', async (t) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-orient-crowded-'));
    t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
    const ids = Array.from({ length: 10 }, (_, index) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(index).padStart(12, '0')}`);
    const roots = ids.map((id, index) => {
      const dir = path.join(tempDir, String(index));
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, '.brainmcp.json'), JSON.stringify({ workspaceId: id }));
      return dir;
    });
    const unbound = path.join(tempDir, 'unbound');
    fs.mkdirSync(unbound);
    const context = await fetchSessionStartOrientation({
      creds: { version: 1, authType: 'oauth', accessToken: 'fixture', updatedAt: new Date().toISOString() },
      workspaceRoots: [...roots, unbound],
      apiClient: { request: async (requestPath: string) => {
        if (requestPath === '/api/mcp/workspaces') return { workspaces: ids.map((id) => ({ id })) };
        const id = requestPath.split('/')[3];
        if (id === ids[1]) throw new Error('fixture failure');
        return { workspace: { id, name: 'x'.repeat(10_000) } };
      } } as any,
    });
    assert.ok(Buffer.byteLength(context) <= INIT_ORIENT_CONTEXT_MAX_CHARS, `packet has ${context.length} characters`);
    assertWorkspacePacket(context);
    assert.match(context, /Companion orientation has no resolved workspace/);
    assert.match(context, /2 additional workspace results omitted/);
    for (const id of ids.slice(0, 8)) assert.ok(context.includes(id), id);
  });

  it('rejects an orientation response for a different workspace', async () => {
    const context = await fetchSessionStartOrientation({
      creds: { version: 1, authType: 'oauth', accessToken: 'fixture', defaultWorkspaceId: workspaceId, updatedAt: new Date().toISOString() },
      apiClient: { request: async () => ({ workspace: { id: 'wrong-id', name: 'Wrong workspace context' } }) } as any,
    });
    assert.match(context, /returned no usable context/);
    assert.ok(context.includes(workspaceId));
    assert.doesNotMatch(context, /Wrong workspace context/);
  });

  it('uses the nearest valid project workspace before an OAuth default', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-project-orient-'));
    const nested = path.join(tempDir, 'packages', 'app');
    fs.mkdirSync(nested, { recursive: true });
    const projectWorkspace = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    fs.writeFileSync(
      path.join(tempDir, '.brainmcp.json'),
      JSON.stringify({ workspaceId: projectWorkspace })
    );
    assert.equal(readProjectWorkspaceId(nested).kind, 'workspace');

    const requests: string[] = [];
    const apiClient = {
      request: async (requestPath: string) => {
        requests.push(requestPath);
        return { workspace: { id: projectWorkspace, name: 'Project workspace' } };
      },
    } as any;
    const context = await fetchSessionStartOrientation({
      apiClient,
      creds: {
        version: 1,
        authType: 'oauth',
        accessToken: 't',
        defaultWorkspaceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        updatedAt: new Date().toISOString(),
      },
      cwd: nested,
    });
    assert.deepEqual(requests, [`/api/workspaces/${projectWorkspace}/orient?rulesFormat=v2`]);
    assert.match(context, /Project workspace/);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('fails closed on a malformed nearest project workspace policy', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-project-orient-invalid-'));
    fs.writeFileSync(path.join(tempDir, '.brainmcp.json'), JSON.stringify({ workspaceId: 'not-a-uuid' }));
    let requestCount = 0;
    const context = await fetchSessionStartOrientation({
      apiClient: { request: async () => { requestCount += 1; return {}; } } as any,
      creds: {
        version: 1,
        authType: 'oauth',
        accessToken: 't',
        defaultWorkspaceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        updatedAt: new Date().toISOString(),
      },
      cwd: tempDir,
    });
    assert.equal(requestCount, 0);
    assert.match(context, /invalid nearest/);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('orients a project whose file holds only policy keys (what unbind leaves) to the connection default', async (t) => {
    // The walk reports the real path (/private/var on macOS), as Git resolves it.
    const tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-project-orient-policy-')));
    t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
    const configPath = path.join(tempDir, '.brainmcp.json');
    const defaultWorkspace = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    for (const policy of [{ captureEnabled: false }, { includePrompts: false }, {}]) {
      fs.writeFileSync(configPath, JSON.stringify(policy));
      assert.deepEqual(readProjectWorkspaceId(tempDir), { kind: 'none', configPath });
      const requests: string[] = [];
      const context = await fetchSessionStartOrientation({
        apiClient: { request: async (requestPath: string) => {
          requests.push(requestPath);
          return { workspace: { id: defaultWorkspace, name: 'Default workspace' } };
        } } as any,
        creds: { version: 1, authType: 'oauth', accessToken: 't', defaultWorkspaceId: defaultWorkspace, updatedAt: new Date().toISOString() },
        cwd: tempDir,
      });
      assert.deepEqual(requests, [`/api/workspaces/${defaultWorkspace}/orient?rulesFormat=v2`]);
      assert.doesNotMatch(context, /invalid nearest/);
    }
    // A present workspaceId that is not a UUID, or a file that is not a JSON object, stays invalid.
    for (const text of [JSON.stringify({ workspaceId: null, captureEnabled: false }), JSON.stringify({ workspaceId: '' }), '[]', 'null', '{ no']) {
      fs.writeFileSync(configPath, text);
      assert.deepEqual(readProjectWorkspaceId(tempDir), { kind: 'invalid', configPath }, text);
    }
  });

  it("skips another account's .brainmcp.json in a world-writable ancestor such as /tmp", (t) => {
    if (process.platform === 'win32' || typeof process.getuid !== 'function') return t.skip('POSIX ownership only');
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-shared-walk-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const shared = path.join(root, 'shared');
    const project = path.join(shared, 'project');
    fs.mkdirSync(project, { recursive: true });
    const planted = path.join(shared, '.brainmcp.json');
    fs.writeFileSync(planted, JSON.stringify({ workspaceId: 'not-a-workspace' }));
    // The file stays this test's; another account is simulated by the current uid.
    const ownUid = process.getuid();
    const realGetuid = process.getuid;
    process.getuid = () => ownUid + 1;
    t.after(() => { process.getuid = realGetuid; });
    fs.chmodSync(shared, 0o1777);
    assert.deepEqual(readProjectWorkspaceId(project, root), { kind: 'none' }, 'a foreign file in a shared directory binds nothing');
    fs.chmodSync(shared, 0o755);
    assert.deepEqual(readProjectWorkspaceId(project, root), { kind: 'invalid', configPath: planted }, 'outside a shared directory it still counts');
  });

  describe('companion failures are scoped to the hook and keep their cause', () => {
    const oauthCreds = { version: 1 as const, authType: 'oauth' as const, accessToken: 't', defaultWorkspaceId: workspaceId,
      updatedAt: new Date().toISOString() };
    const unboundCwd = os.tmpdir();

    it('asks for a new login, not a retry, when the grant was rejected, and logs why', async (t) => {
      const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-orient-reauth-'));
      t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));
      const context = await safeSessionStartOrientation({
        creds: oauthCreds,
        cwd: unboundCwd,
        baseDir,
        apiClient: { request: async () => { throw new CompanionReauthRequiredError(); } } as any,
      });
      assert.match(context, /brainmcp login/);
      assert.match(context, /host MCP access is independent/);
      assert.match(context, /before saying Brain is unavailable/);
      assert.doesNotMatch(context, /temporarily unavailable/);
      assert.deepEqual(failureKinds(baseDir), ['reauth_required']);
    });

    it('makes no remote request once the grant is marked for re-login', async (t) => {
      const context = await fetchSessionStartOrientation({
        baseDir: tempBaseDir(t),
        creds: { ...oauthCreds, reauthRequired: { reason: 'refresh_rejected', oauthError: 'invalid_grant', detectedAt: new Date().toISOString() } },
        cwd: unboundCwd,
        apiClient: { request: async () => { throw new Error('must not fetch'); } } as any,
      });
      assert.match(context, /brainmcp login/);
    });

    it('treats an auth failure while listing workspaces as a login problem, not a missing workspace', async (t) => {
      const baseDir = tempBaseDir(t);
      const context = await safeSessionStartOrientation({
        creds: { ...oauthCreds, defaultWorkspaceId: undefined, workspaces: [workspaceId, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'] },
        cwd: unboundCwd,
        baseDir,
        apiClient: { request: async () => { throw Object.assign(new Error('API request failed (status 401)'), { status: 401 }); } } as any,
      });
      assert.match(context, /brainmcp login/);
      assert.doesNotMatch(context, /no resolved workspace/);
      assert.deepEqual(failureKinds(baseDir), ['unauthorized']);
    });

    it('names a transient cause and still points agents at host MCP', async (t) => {
      const baseDir = tempBaseDir(t);
      const context = await safeSessionStartOrientation({
        creds: oauthCreds,
        cwd: unboundCwd,
        baseDir,
        apiClient: { request: async () => { throw new Error('Request timed out'); } } as any,
      });
      assert.match(context, /companion orientation failed \(timeout\)/);
      assert.match(context, /host MCP access is independent/);
      assert.doesNotMatch(context, /brainmcp login/);
      assert.deepEqual(failureKinds(baseDir), ['timeout']);
    });
  });

  describe('a token refresh before orientation', () => {
    // A dashboard host, as in production; the stored endpoint skips discovery.
    const TOKEN_ENDPOINT = 'https://dash.brainmcp.ai/api/auth/oauth2/token';
    // Refreshes skip the dashboard's forwarding hop (refreshRequestEndpoint).
    const REFRESH_URL = 'https://api.brainmcp.ai/api/auth/oauth2/token';
    const unboundCwd = os.tmpdir();
    const tokens = { access_token: 'new-token', refresh_token: 'new-refresh', token_type: 'Bearer', expires_in: 3600, scope: 'graph:read' };
    const delayed = <T>(ms: number, value: () => T) => new Promise<T>((resolve) => setTimeout(() => resolve(value()), ms));

    async function expiredClient(handlers: { token: () => Promise<Response> | Response; orient?: () => Promise<Response> | Response }) {
      const creds: StoredCredentials = {
        version: 1, authType: 'oauth', accessToken: 'old-token', refreshToken: 'old-refresh', authorizationId: 'grant-a',
        userId: 'user-a', scopes: ['graph:read'], defaultWorkspaceId: workspaceId, tokenEndpoint: TOKEN_ENDPOINT,
        expiresAt: new Date(Date.now() - 60_000).toISOString(), updatedAt: new Date().toISOString(),
      };
      const store = new MemoryCredentialStore();
      await store.set(creds);
      const calls: string[] = [];
      const fetchFn: typeof fetch = async (input) => {
        const url = String(input);
        calls.push(url);
        if (url === REFRESH_URL) return handlers.token();
        return handlers.orient ? handlers.orient() : Response.json({ workspace: { id: workspaceId, name: 'Demo' } });
      };
      const oauthClient = new OAuthClient({ issuerUrl: 'https://mcp.brainmcp.ai', fetchFn });
      return { creds, calls, store, apiClient: new ApiClient({ store, apiUrl: 'https://api.brainmcp.ai', oauthClient, fetchFn }) };
    }

    it('extends the deadline before a refresh that outlasts the normal budget', async (t) => {
      const baseDir = tempBaseDir(t);
      // 2026-10-12: CLI 0.1.34 extended only after the refresh, and a 3.9 s
      // refresh timed out inside the 3.7 s request budget on its own. Scaled
      // down: a 300 ms request budget, a 400 ms refresh, and a 250 ms /orient.
      // The extension is granted up to 5 s, so a busy machine (the gate runs every
      // package at once) cannot push the 650 ms of work past it.
      const run = async (extend: boolean) => {
        const { creds, apiClient, calls } = await expiredClient({
          token: () => delayed(400, () => Response.json(tokens)),
          orient: () => delayed(250, () => Response.json({ workspace: { id: workspaceId, name: 'Demo' } })),
        });
        const startedAt = Date.now();
        const requested: number[] = [];
        const context = await safeSessionStartOrientation({
          creds, apiClient, cwd: unboundCwd, baseDir,
          deadlineAt: startedAt + SESSION_START_REPORT_MARGIN_MS + 300,
          extendDeadline: extend
            ? (at) => { calls.push('extend'); requested.push(at - startedAt); return Math.min(at, startedAt + 5_000); }
            : undefined,
        });
        return { context, calls, requested };
      };

      const starved = await run(false);
      assert.match(starved.context, /companion orientation failed \(refresh_timeout\)/);
      const [failed] = readRuntimeLog(baseDir).filter((line) => line.event === 'orient_fetch_failed');
      assert.ok(Number(failed!.metadata?.elapsedMs) >= 290, JSON.stringify(failed));

      const extended = await run(true);
      assert.match(extended.context, /Workspace [^\n]+: Demo/);
      assert.deepEqual(extended.calls, ['extend', REFRESH_URL, `https://api.brainmcp.ai/api/workspaces/${workspaceId}/orient?rulesFormat=v2`]);
      assert.equal(extended.requested.length, 1);
      assert.ok(extended.requested[0]! >= SESSION_START_MAX_TIMEOUT_MS, `${extended.requested[0]} ms`);
      const refreshed = readRuntimeLog(baseDir).filter((line) => line.event === 'orient_access_refreshed');
      assert.equal(refreshed.length, 1);
      assert.ok(Number(refreshed[0]!.metadata?.refreshMs) >= 390, JSON.stringify(refreshed[0]));
    });

    it('keeps the normal deadline when the token needs no refresh', async () => {
      const { creds, apiClient, calls, store } = await expiredClient({ token: () => Response.json(tokens) });
      const fresh = { ...creds, expiresAt: new Date(Date.now() + 60 * 60_000).toISOString() };
      await store.set(fresh);
      const requested: number[] = [];
      const context = await fetchSessionStartOrientation({
        creds: fresh, apiClient, cwd: unboundCwd,
        extendDeadline: (at) => { requested.push(at); return at; },
      });
      assert.match(context, /Demo/);
      assert.deepEqual(requested, []);
      assert.deepEqual(calls, [`https://api.brainmcp.ai/api/workspaces/${workspaceId}/orient?rulesFormat=v2`]);
    });

    it('names token-endpoint failures apart from API failures and sends no API request', async (t) => {
      const cases: Array<[string, () => Promise<Response> | Response, RegExp]> = [
        // The 2026-10-11 dashboard outage answered the token endpoint with an error page.
        ['refresh_http_500', () => new Response('<html>error code: 1101</html>', { status: 500 }), /orientation failed \(refresh_http_500\)/],
        ['refresh_http_401', () => new Response('{}', { status: 401 }), /orientation failed \(refresh_http_401\)/],
        ['refresh_timeout', () => delayed(400, () => Response.json(tokens)), /orientation failed \(refresh_timeout\)/],
        ['refresh_failed', () => { throw new TypeError('fetch failed'); }, /orientation failed \(refresh_failed\)/],
        ['reauth_required', () => Response.json({ error: 'invalid_grant' }, { status: 400 }), /brainmcp login/],
      ];
      for (const [kind, token, message] of cases) {
        const baseDir = tempBaseDir(t);
        const { creds, apiClient, calls } = await expiredClient({ token });
        const context = await safeSessionStartOrientation({
          creds, apiClient, cwd: unboundCwd, baseDir, deadlineAt: Date.now() + SESSION_START_REPORT_MARGIN_MS + 200,
        });
        assert.match(context, message, kind);
        assert.match(context, /host MCP access is independent/, kind);
        if (kind !== 'reauth_required') assert.doesNotMatch(context, /brainmcp login/, kind);
        assert.deepEqual(calls, [REFRESH_URL], kind);
        assert.deepEqual(failureKinds(baseDir), [kind]);
      }
    });

    it('classifies a refresh failure inside a request by the token endpoint status', () => {
      assert.deepEqual(classifyOrientFailure(new OAuthRefreshFailedError(503)), { kind: 'refresh_http_503', status: 503 });
      assert.deepEqual(classifyOrientFailure(Object.assign(new Error('API request failed (status 503)'), { status: 503 })),
        { kind: 'http_503', status: 503 });
    });
  });
});

describe('project binding walk boundaries', () => {
  const bound = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const parentBound = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

  it('treats a broken nearest binding as invalid and inherits when it is absent', { skip: process.platform === 'win32' }, (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-binding-link-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const nested = path.join(root, 'nested');
    const parentPolicy = path.join(root, '.brainmcp.json');
    const configPath = path.join(nested, '.brainmcp.json');
    fs.mkdirSync(nested);
    fs.writeFileSync(parentPolicy, JSON.stringify({ workspaceId: parentBound }));
    assert.deepEqual(readProjectWorkspaceId(nested, root), { kind: 'workspace', configPath: parentPolicy, workspaceId: parentBound });
    fs.symlinkSync(path.join(nested, 'missing-policy.json'), configPath);
    assert.deepEqual(readProjectWorkspaceId(nested, root), { kind: 'invalid', configPath });
  });

  it('does not inherit a binding from above the nearest Git root', () => {
    const tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-binding-git-')));
    try {
      fs.writeFileSync(path.join(tempDir, '.brainmcp.json'), JSON.stringify({ workspaceId: parentBound }));
      const repo = path.join(tempDir, 'unbound-repo');
      const nested = path.join(repo, 'src', 'pkg');
      fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
      fs.mkdirSync(nested, { recursive: true });
      assert.deepEqual(readProjectWorkspaceId(nested, tempDir + '-not-home'), { kind: 'none' });
      assert.deepEqual(readProjectWorkspaceId(repo, tempDir + '-not-home'), { kind: 'none' });

      // A file at the Git root, or below it, still binds.
      const rootFile = path.join(repo, '.brainmcp.json');
      fs.writeFileSync(rootFile, JSON.stringify({ workspaceId: bound }));
      assert.deepEqual(readProjectWorkspaceId(nested, tempDir + '-not-home'), { kind: 'workspace', configPath: rootFile, workspaceId: bound });
      const nestedFile = path.join(repo, 'src', '.brainmcp.json');
      fs.writeFileSync(nestedFile, JSON.stringify({ workspaceId: parentBound }));
      assert.equal(readProjectWorkspaceId(nested, tempDir + '-not-home').kind, 'workspace');
      assert.equal((readProjectWorkspaceId(nested, tempDir + '-not-home') as { configPath: string }).configPath, nestedFile);

      // A worktree or submodule marks its root with a .git file.
      const worktree = path.join(tempDir, 'worktree');
      fs.mkdirSync(worktree);
      fs.writeFileSync(path.join(worktree, '.git'), 'gitdir: /elsewhere\n');
      assert.deepEqual(readProjectWorkspaceId(worktree, tempDir + '-not-home'), { kind: 'none' });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('outside Git keeps walking up, but not past the home directory', () => {
    const tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-binding-home-')));
    try {
      const above = path.join(tempDir, '.brainmcp.json');
      fs.writeFileSync(above, JSON.stringify({ workspaceId: parentBound }));
      const home = path.join(tempDir, 'home');
      const project = path.join(home, 'notes', 'deep');
      fs.mkdirSync(project, { recursive: true });
      // Not under the home directory: the walk reaches the ancestor file as before.
      assert.deepEqual(readProjectWorkspaceId(project, path.join(tempDir, 'elsewhere')), { kind: 'workspace', configPath: above, workspaceId: parentBound });
      // Under it: the walk stops at home and does not read above it.
      assert.deepEqual(readProjectWorkspaceId(project, home), { kind: 'none' });
      // A file in home itself (an explicit `bind --root`) still binds.
      const homeFile = path.join(home, '.brainmcp.json');
      fs.writeFileSync(homeFile, JSON.stringify({ workspaceId: bound }));
      assert.deepEqual(readProjectWorkspaceId(project, home), { kind: 'workspace', configPath: homeFile, workspaceId: bound });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
