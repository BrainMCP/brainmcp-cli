import assert from 'node:assert/strict';
import { it } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ApiClient } from '../lib/api-client.js';
import type { HookEvent } from '../lib/cli-contracts.js';
import type { StoredCredentials } from '../lib/credentials.js';
import { parseHostEvent } from '../hooks/adapters.js';
import { captureProjectKey, disableCapture, enableCapture, queuedItemProjectAllowsCapture, queueProjectRoots, tryCaptureProjectKey } from './capture.js';
import { dispatchHookEvent, isReadOnlyToolName } from './hook-dispatcher.js';
import { acquireSessionLock } from './lock.js';
import { listQueueItems, updateQueueItem } from './queue.js';
import { loadMostRecentSessionLedger, saveSessionLedger } from './session.js';
import type { SessionLedgerRecord } from '../lib/cli-contracts.js';
import { switchCurrentAccount } from './storage.js';
import { BACKUP_MAX_AGE_MS, writeBackup } from '../lib/backups.js';

/** Set when these tests run outside the brainMCP monorepo (the public CLI source mirror), where files they read are absent. */
const MONOREPO_ONLY = fs.existsSync(path.resolve(import.meta.dirname, '../../../../pnpm-workspace.yaml'))
  ? false
  : 'reads files outside packages/cli that only the brainMCP monorepo has';


const workspaceId = '10000000-0000-4000-8000-000000000002';
// No access token: capture may queue, but no hook flushes or calls the network.
const queueOnlyCredentials: StoredCredentials = { version: 1, authType: 'oauth', authorizationId: 'fixture-grant',
  scopes: ['graph:read', 'digests:write'], workspaces: [workspaceId], updatedAt: new Date().toISOString() };
const offlineApiClient = {
  getEffectiveCredentials: async () => queueOnlyCredentials,
  request: async () => { throw new Error('unexpected network request'); },
} as unknown as ApiClient;

function tempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function captureFixture(t: { after: (fn: () => void) => void }) {
  const baseDir = tempDir(t, 'brainmcp-dispatch-state-');
  const cwd = tempDir(t, 'brainmcp-dispatch-project-');
  enableCapture({ baseDir, workspaceId });
  const dispatch = (event: Omit<HookEvent, 'client' | 'cwd'>, options?: { apiClient?: ApiClient; credentials?: StoredCredentials }) =>
    dispatchHookEvent({ client: 'claude-code', cwd, ...event },
      { baseDir, apiClient: options?.apiClient ?? offlineApiClient, credentials: options?.credentials ?? queueOnlyCredentials });
  return { baseDir, cwd, dispatch };
}

function runtimeLog(baseDir: string): string {
  const file = path.join(baseDir, 'logs', 'runtime.log');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

/**
 * A Claude Code transcript (JSONL, synthetic keys only) whose turns close with
 * `replies`. Capture triggers summarize it, since their hooks carry no
 * assistant text and a digest without a summary or prompts is not sent.
 */
function transcriptFixture(t: { after: (fn: () => void) => void }, replies: string[]): string {
  const file = path.join(tempDir(t, 'brainmcp-dispatch-transcript-'), 'session.jsonl');
  const lines = replies.flatMap((reply, index) => [
    { type: 'user', message: { role: 'user', content: `Prompt ${index + 1}` } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'src/tool-input.ts' } }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'tool output' }] } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: reply }] } },
  ]);
  fs.writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
  return file;
}

/** Every tool apps/mcp registers, so a new Brain tool fails here until it is classified. */
const BRAIN_TOOLS: Record<string, boolean> = {
  brain_workspaces_list: true,
  brain_workspace_overview: true,
  brain_workspace_create: false,
  brain_graph_read: true,
  brain_node_read: true,
  brain_file_read: true,
  brain_file_upload: false,
  brain_file_attach: false,
  brain_node_search: true,
  brain_context_handoff: true,
  brain_change_propose: false,
  brain_proposal_review_request: false,
  brain_proposal_review_status: true,
  brain_proposal_withdraw: false,
  brain_remember: false,
  brain_amend: false,
  brain_session_digest: false,
  brain_digest_pending: true,
  brain_digest_complete: false,
  brain_tags_list: true,
  brain_tags_set: false,
  brain_comment_create: false,
  brain_comment_list: true,
  brain_journal_append: false,
  brain_workflow_due: true,
  brain_workflow_record_run: false,
  brain_skill_resolve: true,
  brain_context_path_create: false,
};

it('classifies tool names by their verbs, not by substrings', () => {
  const readOnly = [
    'Read', 'Glob', 'Grep', 'LS', 'WebFetch', 'WebSearch', 'NotebookRead', 'ListMcpResourcesTool',
    'ReadMcpResourceTool', 'BashOutput', 'get_file_contents', 'search_code', 'mcp__github__get_file_contents',
    'mcp__brain__brain_node_search', 'mcp__brainmcp__brain_context_handoff', 'list_dir', 'read_multiple_files',
    'codebase_search', 'grep_search', 'view_image', 'resolve-library-id', 'getURLContents', 'notion-fetch',
  ];
  const meaningful = [
    'update_spreadsheet', 'create_playlist', 'slack_reply_to_thread', 'mcp__readwise__save_highlight', 'mark_as_read',
    'create_list', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'TodoWrite', 'Bash', 'Task', 'apply_patch',
    'run_terminal_cmd', 'search_replace', 'find_and_replace', 'create_or_update_file', 'mcp__claude-in-chrome__computer',
    'KillShell', 'sequentialthinking', 'pending_approvals',
  ];
  for (const name of readOnly) assert.equal(isReadOnlyToolName(name), true, name);
  for (const name of meaningful) assert.equal(isReadOnlyToolName(name), false, name);
  for (const [name, expected] of Object.entries(BRAIN_TOOLS)) {
    assert.equal(isReadOnlyToolName(name), expected, name);
    assert.equal(isReadOnlyToolName(`mcp__brain__${name}`), expected, name);
    assert.equal(isReadOnlyToolName(`mcp__plugin_brainmcp_brain__${name}`), expected, name);
  }
});

it('records edited paths only from the tools that edit a file, on every host', async (t) => {
  // What each host sends (read from its code and docs on 2026-10-30: Claude Code 2.1.301, Cursor
  // 3.22.12, VS Code 1.143.1's Copilot, the Codex hooks docs). Cursor's read tools send `file_path`.
  const read = 'src/only-read.ts';
  const hosts: Record<string, { edits: Array<[tool: string, pathKey: string]>; others: Array<[tool: string, input: Record<string, unknown>]> }> = {
    'claude-code': {
      edits: [['Edit', 'file_path'], ['Write', 'file_path'], ['MultiEdit', 'file_path'], ['NotebookEdit', 'notebook_path']],
      others: [['Read', { file_path: read }], ['Glob', { pattern: '*.ts', path: read }], ['Grep', { pattern: 'x', path: read }],
        ['LS', { path: read }], ['Bash', { command: `cat ${read}` }], ['mcp__filesystem__read_file', { path: read }],
        ['mcp__filesystem__write_file', { path: read }], ['some_new_tool', { file_path: read }]],
    },
    cursor: {
      edits: [['Write', 'file_path'], ['Delete', 'file_path']],
      others: [['Read', { file_path: read }], ['List', { file_path: read }], ['Grep', { pattern: 'x', file_path: read }],
        ['ReadLints', { file_path: read }], ['Shell', { command: `cat ${read}` }], ['MCP:read_file', { path: read }],
        ['MCP:write_file', { path: read }], ['some_new_tool', { file_path: read }]],
    },
    codex: {
      edits: [],
      others: [['Bash', { command: `cat ${read}` }], ['apply_patch', { command: `*** Begin Patch\n*** Update File: ${read}\n*** End Patch` }],
        ['mcp__filesystem__read_file', { path: read }], ['mcp__filesystem__write_file', { path: read }], ['some_new_tool', { path: read }]],
    },
    vscode: {
      edits: [['create_file', 'filePath'], ['replace_string_in_file', 'filePath'], ['insert_edit_into_file', 'filePath'],
        ['edit_notebook_file', 'filePath'], ['Write', 'file_path']],
      others: [['read_file', { filePath: read }], ['list_dir', { path: read }], ['view_image', { filePath: read }],
        ['create_directory', { dirPath: read }], ['apply_patch', { input: `*** Update File: ${read}` }],
        ['multi_replace_string_in_file', { replacements: [{ filePath: read }] }], ['some_new_tool', { filePath: read }]],
    },
  };
  for (const [host, { edits, others }] of Object.entries(hosts)) {
    const { baseDir, cwd } = captureFixture(t);
    const post = (tool: string, input: Record<string, unknown>) => dispatchHookEvent(
      parseHostEvent(host, { session_id: 'edited-paths', cwd, tool_name: tool, tool_input: input }, host === 'cursor' ? 'postToolUse' : 'PostToolUse'),
      { baseDir, apiClient: offlineApiClient, credentials: queueOnlyCredentials });
    for (const [tool, input] of others) assert.equal((await post(tool, input)).handled, true, `${host} ${tool}`);
    for (const [tool, pathKey] of edits) await post(tool, { [pathKey]: path.join(cwd, `src/${tool}.ts`) });
    assert.deepEqual(loadMostRecentSessionLedger(baseDir)?.editedPaths, edits.map(([tool]) => `src/${tool}.ts`), host);
  }
});

it('uploads the edited path and not the read one in a digest', async (t) => {
  const { baseDir, cwd, dispatch } = captureFixture(t);
  await dispatch({ event: 'PostToolUse', sessionKey: 'read-paths', toolName: 'Read', toolInput: { file_path: path.join(cwd, 'src/only-read.ts') } });
  await dispatch({ event: 'PostToolUse', sessionKey: 'read-paths', toolName: 'Edit', toolInput: { file_path: path.join(cwd, 'src/edited.ts') } });
  await dispatch({ event: 'SessionEnd', sessionKey: 'read-paths', transcriptPath: transcriptFixture(t, ['Edited one file.']) });
  assert.deepEqual(JSON.parse(listQueueItems(baseDir)[0]!.digestText).relativePaths, ['src/edited.ts']);
});

it('does not capture a session `brainmcp run-due` launched', async (t) => {
  const { baseDir, cwd, dispatch } = captureFixture(t);
  process.env.BRAINMCP_UNATTENDED_RUN = '1';
  t.after(() => { delete process.env.BRAINMCP_UNATTENDED_RUN; });
  await dispatch({ event: 'UserPromptSubmit', sessionKey: 'run-due', prompt: 'Process the digests' });
  await dispatch({ event: 'PostToolUse', sessionKey: 'run-due', toolName: 'Edit', toolInput: { file_path: path.join(cwd, 'src/edited.ts') } });
  const end = await dispatch({ event: 'SessionEnd', sessionKey: 'run-due', transcriptPath: transcriptFixture(t, ['Processed ten digests.']) });
  assert.equal(end.handled, true);
  assert.deepEqual(listQueueItems(baseDir), []);
});

it('has a classification for every Brain MCP tool', { skip: MONOREPO_ONLY }, () => {
  const source = fs.readFileSync(path.resolve(import.meta.dirname, '../../../../apps/mcp/src/mcp-tool-scopes.ts'), 'utf8');
  const policies = source.slice(source.indexOf('export const MCP_TOOL_SCOPE_POLICIES'));
  const registered = [...policies.slice(0, policies.indexOf('} as const')).matchAll(/^\s+(brain_[a-z_]+):/gm)].map((match) => match[1]);
  assert.ok(registered.length > 10);
  assert.deepEqual(registered.sort(), Object.keys(BRAIN_TOOLS).sort());
});

it('captures a prompt-less write tail after PreCompact but not a read-only one', async (t) => {
  for (const [tailTool, expectedDigests] of [['mcp__sheets__update_spreadsheet', 2], ['Grep', 1]] as const) {
    const { baseDir, cwd, dispatch } = captureFixture(t);
    const sessionKey = `tail-${tailTool}`;
    const transcriptPath = transcriptFixture(t, ['Refactored the billing module.']);
    await dispatch({ event: 'UserPromptSubmit', sessionKey, prompt: 'Refactor the billing module' });
    await dispatch({ event: 'PostToolUse', sessionKey, toolName: 'Edit', toolInput: { file_path: path.join(cwd, 'src/billing.ts') } });
    await dispatch({ event: 'PreCompact', sessionKey, transcriptPath });
    assert.equal(listQueueItems(baseDir).length, 1);
    await dispatch({ event: 'PostToolUse', sessionKey, toolName: tailTool, toolInput: { pattern: 'invoice' } });
    const end = await dispatch({ event: 'SessionEnd', sessionKey, transcriptPath });
    assert.equal(end.handled, true);
    const queued = listQueueItems(baseDir);
    assert.equal(queued.length, expectedDigests, tailTool);
    // Each item records its project, so a later flush re-reads that project's policy.
    for (const item of queued) assert.deepEqual(item.projectRoots, [path.resolve(cwd)]);
    assert.deepEqual(queued.map((item) => item.captureTrigger).sort(), expectedDigests === 2 ? ['pre_compact', 'session_end'] : ['pre_compact']);
  }
});

it('does not capture a session whose project roots cannot all be recorded for the send-time recheck', async (t) => {
  const { baseDir, cwd, dispatch } = captureFixture(t);
  const roots = (count: number) => [cwd, ...Array.from({ length: count - 1 }, (_, index) => path.join(cwd, `root-${index}`))];
  // A recorded list is complete or absent: through 0.1.38 the 33rd root was dropped, so its later opt-out went unseen.
  assert.equal(queueProjectRoots(roots(33)), undefined);
  assert.deepEqual(queueProjectRoots([...roots(32), cwd]), roots(32).map((root) => path.resolve(root)));
  assert.equal(queueProjectRoots([path.join(cwd, 'x'.repeat(4096))]), undefined);

  for (const [count, sessionKey] of [[33, 'too-many-roots'], [32, 'all-roots']] as const) {
    const workspaceRoots = roots(count);
    await dispatch({ event: 'UserPromptSubmit', sessionKey, workspaceRoots, prompt: 'Refactor the billing module' });
    await dispatch({ event: 'PostToolUse', sessionKey, workspaceRoots, toolName: 'Edit', toolInput: { file_path: path.join(cwd, 'src/billing.ts') } });
    await dispatch({ event: 'SessionEnd', sessionKey, workspaceRoots, transcriptPath: transcriptFixture(t, ['Refactored the billing module.']) });
  }
  const queued = listQueueItems(baseDir);
  assert.equal(queued.length, 1);
  assert.equal(queued[0]!.projectRoots?.length, 32);
  assert.match(runtimeLog(baseDir), /"capture_project_roots_unrecordable".*"roots":33/);
});

it('computes no project key for a deleted cwd and keeps the strict key strict', (t) => {
  const cwd = tempDir(t, 'brainmcp-project-key-');
  assert.equal(tryCaptureProjectKey(cwd), captureProjectKey(cwd));
  fs.rmSync(cwd, { recursive: true, force: true });
  assert.equal(tryCaptureProjectKey(cwd), undefined);
  assert.throws(() => captureProjectKey(cwd), { code: 'ENOENT' });
});

it('keeps recording hook events after the cwd is deleted, under the key it had', async (t) => {
  const { baseDir, cwd, dispatch } = captureFixture(t);
  const projectKey = captureProjectKey(cwd);
  const first = await dispatch({ event: 'PostToolUse', sessionKey: 'vanished-cwd', toolName: 'Edit',
    toolInput: { file_path: path.join(cwd, 'src/a.ts') } });
  assert.equal(first.handled, true);
  assert.equal(loadMostRecentSessionLedger(baseDir)?.projectKey, projectKey);

  fs.rmSync(cwd, { recursive: true, force: true });
  const second = await dispatch({ event: 'PostToolUse', sessionKey: 'vanished-cwd', toolName: 'Edit',
    toolInput: { file_path: path.join(cwd, 'src/b.ts') } });
  assert.equal(second.handled, true);
  const ledger = loadMostRecentSessionLedger(baseDir)!;
  assert.equal(ledger.eventSequence, 2);
  assert.equal(ledger.lastMeaningfulSequence, 2);
  assert.equal(ledger.projectKey, projectKey);
  assert.deepEqual(ledger.editedPaths, ['src/a.ts', 'src/b.ts']);

  const end = await dispatch({ event: 'SessionEnd', sessionKey: 'vanished-cwd',
    transcriptPath: transcriptFixture(t, ['Edited a.ts and b.ts.']) });
  assert.equal(end.handled, true);
  assert.deepEqual(listQueueItems(baseDir).map((item) => item.captureTrigger), ['session_end']);
  assert.doesNotMatch(runtimeLog(baseDir), /hook_dispatch_failed/);
});

const orientCredentials: StoredCredentials = { ...queueOnlyCredentials, accessToken: 'fixture-access',
  defaultWorkspaceId: workspaceId };
const orientApiClient = {
  getEffectiveCredentials: async () => orientCredentials,
  request: async () => ({ workspace: { id: workspaceId, name: 'Orientation fixture workspace' } }),
} as unknown as ApiClient;

it('orients a capture-enabled SessionStart in a deleted cwd', async (t) => {
  const { cwd, dispatch } = captureFixture(t);
  fs.rmSync(cwd, { recursive: true, force: true });
  const result = await dispatch({ event: 'SessionStart', sessionKey: 'vanished-start' },
    { apiClient: orientApiClient, credentials: orientCredentials });
  assert.equal(result.handled, true);
  assert.match(JSON.stringify(result.outputPayload), /Orientation fixture workspace/);
});

it('orients a capture-enabled SessionStart when the ledger write fails', async (t) => {
  const { baseDir, dispatch } = captureFixture(t);
  await dispatch({ event: 'UserPromptSubmit', sessionKey: 'busy-start', prompt: 'Start work' });
  const ledgerFile = fs.readdirSync(path.join(baseDir, 'sessions')).find((name) => name.endsWith('.json'))!;
  // Another hook of the same session holds its lock past the 250 ms ledger wait.
  const lock = await acquireSessionLock(ledgerFile.replace(/\.json$/, ''), { baseDir });
  try {
    const result = await dispatch({ event: 'SessionStart', sessionKey: 'busy-start' },
      { apiClient: orientApiClient, credentials: orientCredentials });
    assert.equal(result.handled, true);
    assert.match(JSON.stringify(result.outputPayload), /Orientation fixture workspace/);
  } finally {
    lock.release();
  }
  assert.match(runtimeLog(baseDir), /"event":"session_ledger_write_failed".*"error":"SessionLockTimeoutError"/);
});

it('prunes configuration backups in the brain home at SessionStart for a signed-in account', async (t) => {
  // The dispatcher pins local state to accounts/<id>; backups live in the brain home itself.
  const brainHome = tempDir(t, 'brainmcp-dispatch-backups-');
  const cwd = tempDir(t, 'brainmcp-dispatch-project-');
  switchCurrentAccount(brainHome, 'user-1');
  enableCapture({ baseDir: brainHome, workspaceId });
  const expired = writeBackup(path.join(cwd, '.mcp.json'), 'old', { brainHome, now: Date.now() - BACKUP_MAX_AGE_MS - 60_000 });
  const fresh = writeBackup(path.join(cwd, 'AGENTS.md'), 'new', { brainHome });

  const result = await dispatchHookEvent({ client: 'claude-code', cwd, event: 'SessionStart', sessionKey: 'prune-start' },
    { baseDir: brainHome, apiClient: orientApiClient, credentials: orientCredentials });

  assert.equal(result.handled, true);
  assert.equal(fs.existsSync(expired), false, 'the expired backup was pruned');
  assert.equal(fs.existsSync(fresh), true);
});

it('logs a dispatch failure by class, without the message or its paths', async (t) => {
  const { baseDir, dispatch } = captureFixture(t);
  // A file where the sessions directory belongs fails the ledger write with a
  // message that names the absolute state path.
  fs.writeFileSync(path.join(baseDir, 'sessions'), 'not a directory');
  const result = await dispatch({ event: 'UserPromptSubmit', sessionKey: 'failing-write', prompt: 'Start work' });
  assert.equal(result.handled, false);
  assert.match(result.error ?? '', /is not a directory/);
  const log = runtimeLog(baseDir);
  assert.match(log, /"event":"hook_dispatch_failed".*"error":"Error"/);
  assert.equal(log.includes(baseDir), false);
  assert.doesNotMatch(log, /not a directory/);
});

it('starts background delivery from capture hooks instead of sending inside them', async (t) => {
  const { baseDir, cwd } = captureFixture(t);
  const credentials: StoredCredentials = { ...queueOnlyCredentials, accessToken: 'fixture-access' };
  const starts: Array<string | undefined> = [];
  let credProbes = 0;
  const trackingApiClient = {
    request: offlineApiClient.request.bind(offlineApiClient),
    getEffectiveCredentials: async () => {
      credProbes += 1;
      return credentials;
    },
  } as unknown as ApiClient;
  const hook = (event: Omit<HookEvent, 'client' | 'cwd'>, root = cwd) => dispatchHookEvent({ client: 'claude-code', cwd: root, ...event }, {
    baseDir, apiClient: trackingApiClient,
    startBackgroundFlush: async ({ baseDir: dir }) => { starts.push(dir); return true; },
  });
  // Empty queue on a hot non-capture hook skips credential lookup and flush startup.
  await hook({ event: 'UserPromptSubmit', sessionKey: 'background', prompt: 'Refactor the billing module' });
  assert.equal(credProbes, 0);
  assert.deepEqual(starts, []);
  await hook({ event: 'PreCompact', sessionKey: 'background', transcriptPath: transcriptFixture(t, ['Refactored it.']) });
  // Once a digest is queued, later capture hooks (including UserPromptSubmit and SessionEnd) start background delivery; Stop never does.
  await hook({ event: 'UserPromptSubmit', sessionKey: 'background', prompt: 'Continue refactor' });
  await hook({ event: 'SessionEnd', sessionKey: 'background' });
  await hook({ event: 'Stop', sessionKey: 'background' });
  assert.deepEqual(starts, [baseDir, baseDir, baseDir]);
  // offlineApiClient throws on any request, so nothing was sent inline.
  const queuedItems = listQueueItems(baseDir);
  assert.equal(queuedItems[0]?.status, 'pending');

  // Backed-off items waiting beyond the flusher deadline skip credential lookup on hot hooks.
  const futureRetry = new Date(Date.now() + 10 * 60_000).toISOString();
  for (const item of queuedItems) {
    updateQueueItem(item.digestId, { nextRetryAt: futureRetry }, baseDir);
  }
  const probesBeforeBackoff = credProbes;
  const startsBeforeBackoff = starts.length;
  await hook({ event: 'UserPromptSubmit', sessionKey: 'background', prompt: 'Wait out backoff' });
  assert.equal(credProbes, probesBeforeBackoff);
  assert.equal(starts.length, startsBeforeBackoff);

  // A project that disables capture starts nothing.
  const restricted = tempDir(t, 'brainmcp-dispatch-restricted-');
  fs.writeFileSync(path.join(restricted, '.brainmcp.json'), JSON.stringify({ workspaceId, capture: false }));
  await hook({ event: 'UserPromptSubmit', sessionKey: 'restricted', prompt: 'Edit the docs' }, restricted);
  assert.equal(starts.length, 3);
});

it('keeps server-redacted secrets out of the ledger on disk and the queued digest', async (t) => {
  const { baseDir, dispatch } = captureFixture(t);
  enableCapture({ baseDir, workspaceId, includePrompts: true });
  const secrets = [
    `sk-proj-${'Ab3_'.repeat(12)}`,
    `ghp_${'R4nd0m'.repeat(6)}`,
    `github_pat_11ABCDEFG0_${'q7W'.repeat(20)}`,
    `xoxb-123456789012-1234567890123-${'aB1'.repeat(8)}`,
    `brain_sk_${'0123456789abcdef'.repeat(4)}`,
    `sk_live_${'51HqLy'.repeat(5)}`,
  ];
  await dispatch({ event: 'UserPromptSubmit', sessionKey: 'secret-ledger', prompt: `Rotate ${secrets.join(' and ')}` });
  await dispatch({ event: 'afterAgentResponse', sessionKey: 'secret-ledger', assistantText: `Rotated ${secrets.join(', ')}.` });
  const sessionsDir = path.join(baseDir, 'sessions');
  const ledgerText = fs.readdirSync(sessionsDir).map((name) => fs.readFileSync(path.join(sessionsDir, name), 'utf8')).join('\n');
  assert.match(ledgerText, /Rotate \[redacted-api-key\] and \[redacted-token\]/);
  await dispatch({ event: 'SessionEnd', sessionKey: 'secret-ledger' });
  const [queued] = listQueueItems(baseDir);
  assert.ok(queued);
  for (const secret of secrets) {
    assert.equal(ledgerText.includes(secret), false, secret);
    assert.equal(queued.digestText.includes(secret), false, secret);
  }
  assert.match(queued.digestText, /Rotated \[redacted-api-key\], \[redacted-token\]/);
});

it('keeps one Grok Build ledger and digest when the cwd moves within the workspace', async (t) => {
  const baseDir = tempDir(t, 'brainmcp-dispatch-state-');
  const root = tempDir(t, 'brainmcp-dispatch-grok-');
  const subdirectory = path.join(root, 'packages', 'app');
  fs.mkdirSync(subdirectory, { recursive: true });
  enableCapture({ baseDir, workspaceId, includePrompts: true });
  const grok = (input: Record<string, unknown>, eventName: string) =>
    dispatchHookEvent(parseHostEvent('grok-build', { sessionId: 'grok-moves', workspaceRoot: root, ...input }, eventName),
      { baseDir, apiClient: offlineApiClient, credentials: queueOnlyCredentials });
  await grok({ cwd: root, prompt: 'Document the release steps' }, 'UserPromptSubmit');
  await grok({ cwd: subdirectory, toolName: 'brain__brain_node_search', toolInput: {} }, 'PostToolUse');
  await grok({ cwd: subdirectory }, 'SessionEnd');
  const queued = listQueueItems(baseDir);
  assert.equal(queued.length, 1);
  assert.match(queued[0]!.digestText, /Document the release steps/);
});

it('records and rechecks the subfolder a Grok Build prompt came from after the cwd moves back to the root', async (t) => {
  const baseDir = tempDir(t, 'brainmcp-dispatch-state-');
  const root = tempDir(t, 'brainmcp-dispatch-grok-');
  const subdirectory = path.join(root, 'packages', 'app');
  fs.mkdirSync(subdirectory, { recursive: true });
  enableCapture({ baseDir, workspaceId, includePrompts: true });
  const grok = (sessionId: string, input: Record<string, unknown>, eventName: string) =>
    dispatchHookEvent(parseHostEvent('grok-build', { sessionId, workspaceRoot: root, ...input }, eventName),
      { baseDir, apiClient: offlineApiClient, credentials: queueOnlyCredentials });
  await grok('grok-roots', { cwd: subdirectory, prompt: 'Plan the app migration' }, 'UserPromptSubmit');
  await grok('grok-roots', { cwd: root }, 'PreCompact');
  const [queued] = listQueueItems(baseDir);
  assert.ok(queued);
  assert.match(queued.digestText, /Plan the app migration/);
  assert.deepEqual([...queued.projectRoots!].sort(), [path.resolve(root), path.resolve(subdirectory)].sort());
  assert.equal(queuedItemProjectAllowsCapture(queued, workspaceId), true);
  // A prompt opt-out added in the subfolder afterwards stops every send and retry.
  fs.writeFileSync(path.join(subdirectory, '.brainmcp.json'), JSON.stringify({ includePrompts: false }));
  assert.equal(queuedItemProjectAllowsCapture(queued, workspaceId), false);

  // A capture opt-out added in the subfolder before the boundary queues nothing for a
  // session that recorded a prompt there.
  fs.rmSync(path.join(subdirectory, '.brainmcp.json'));
  await grok('grok-opt-out', { cwd: subdirectory, prompt: 'Draft the changelog' }, 'UserPromptSubmit');
  fs.writeFileSync(path.join(subdirectory, '.brainmcp.json'), JSON.stringify({ capture: false }));
  await grok('grok-opt-out', { cwd: root }, 'SessionEnd');
  assert.equal(listQueueItems(baseDir).length, 1);
});

it('queues one Grok Build digest per prompt, not another for tool activity after a capture', async (t) => {
  const baseDir = tempDir(t, 'brainmcp-dispatch-state-');
  const root = tempDir(t, 'brainmcp-dispatch-grok-');
  enableCapture({ baseDir, workspaceId, includePrompts: true });
  const grok = (input: Record<string, unknown>, eventName: string) =>
    dispatchHookEvent(parseHostEvent('grok-build', { sessionId: 'grok-once', workspaceRoot: root, cwd: root, ...input }, eventName),
      { baseDir, apiClient: offlineApiClient, credentials: queueOnlyCredentials });
  await grok({ prompt: 'Write the onboarding guide' }, 'UserPromptSubmit');
  await grok({}, 'PreCompact');
  await grok({ toolName: 'edit_file', toolInput: { path: path.join(root, 'guide.md') } }, 'PostToolUse');
  await grok({}, 'SessionEnd');
  assert.equal(listQueueItems(baseDir).length, 1);
  // A new prompt is new text, so the next boundary captures again.
  await grok({ prompt: 'Add a troubleshooting section' }, 'UserPromptSubmit');
  await grok({}, 'SessionEnd');
  const queued = listQueueItems(baseDir);
  assert.equal(queued.length, 2);
  assert.ok(queued.some((item) => /Add a troubleshooting section/.test(item.digestText)));
});

it('records the folders Grok Build content came from, not every folder read, and sets aside a slice from too many', async (t) => {
  const baseDir = tempDir(t, 'brainmcp-dispatch-state-');
  const root = tempDir(t, 'brainmcp-dispatch-grok-');
  enableCapture({ baseDir, workspaceId, includePrompts: true });
  const grok = (sessionId: string, input: Record<string, unknown>, eventName: string) =>
    dispatchHookEvent(parseHostEvent('grok-build', { sessionId, workspaceRoot: root, ...input }, eventName),
      { baseDir, apiClient: offlineApiClient, credentials: queueOnlyCredentials });
  const folders = Array.from({ length: 32 }, (_, index) => {
    const dir = path.join(root, `pkg-${index}`);
    fs.mkdirSync(dir);
    return dir;
  });
  // Reads in 32 folders add nothing a digest carries, so they use up none of a queue item's 32 roots.
  for (const dir of folders) {
    await grok('grok-reads', { cwd: dir, toolName: 'Read', toolInput: { file_path: path.join(dir, 'README.md') } }, 'PostToolUse');
  }
  assert.equal(loadMostRecentSessionLedger(baseDir)?.contentRoots, undefined);
  await grok('grok-reads', { cwd: root, prompt: 'Summarize the package layout' }, 'UserPromptSubmit');
  await grok('grok-reads', { cwd: root }, 'SessionEnd');
  assert.deepEqual(listQueueItems(baseDir).map((item) => item.projectRoots), [[path.resolve(root)]]);

  // Prompts typed in 32 folders besides the workspace root are more than a queue item records...
  for (const dir of folders) await grok('grok-many', { cwd: dir, prompt: `Review ${path.basename(dir)}` }, 'UserPromptSubmit');
  await grok('grok-many', { cwd: root }, 'PreCompact');
  assert.equal(listQueueItems(baseDir).length, 1);
  assert.match(runtimeLog(baseDir), /"capture_project_roots_unrecordable".*"setAside":true/);
  // ...so that slice is set aside, and the session's next prompt is captured on its own.
  await grok('grok-many', { cwd: root, prompt: 'Write the release notes' }, 'UserPromptSubmit');
  await grok('grok-many', { cwd: root }, 'SessionEnd');
  const latest = listQueueItems(baseDir).find((item) => /Write the release notes/.test(item.digestText));
  assert.ok(latest);
  assert.doesNotMatch(latest.digestText, /Review pkg-/);
  assert.deepEqual(latest.projectRoots, [path.resolve(root)]);
});

it('lets a sibling Grok Build folder capture after another folder opts out, keeping that folder\'s text stopped', async (t) => {
  const baseDir = tempDir(t, 'brainmcp-dispatch-state-');
  const root = tempDir(t, 'brainmcp-dispatch-grok-');
  const [a, b, c] = ['pkg-a', 'pkg-b', 'pkg-c'].map((name) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    return dir;
  }) as [string, string, string];
  enableCapture({ baseDir, workspaceId, includePrompts: true });
  const grok = (sessionId: string, input: Record<string, unknown>, eventName: string) =>
    dispatchHookEvent(parseHostEvent('grok-build', { sessionId, workspaceRoot: root, ...input }, eventName),
      { baseDir, apiClient: offlineApiClient, credentials: queueOnlyCredentials });
  const queuedWith = (text: string) => listQueueItems(baseDir).find((item) => item.digestText.includes(text));

  await grok('grok-siblings', { cwd: a, prompt: 'Plan the A migration' }, 'UserPromptSubmit');
  await grok('grok-siblings', { cwd: a }, 'PreCompact');
  const fromA = queuedWith('Plan the A migration');
  assert.ok(fromA);
  assert.equal(fromA.contentRootsComplete, true);
  // Queuing the slice clears it from the ledger; its item keeps the text and folders for every send's checks.
  assert.deepEqual(loadMostRecentSessionLedger(baseDir)?.prompts, []);
  assert.equal(loadMostRecentSessionLedger(baseDir)?.contentRoots, undefined);
  fs.writeFileSync(path.join(a, '.brainmcp.json'), JSON.stringify({ capture: false }));
  assert.equal(queuedItemProjectAllowsCapture(fromA, workspaceId), false);
  // Work entirely in B still queues, each digest with only its own text and folders.
  for (const prompt of ['Plan the B migration', 'List the B risks']) {
    await grok('grok-siblings', { cwd: b, prompt }, 'UserPromptSubmit');
    await grok('grok-siblings', { cwd: b }, prompt.startsWith('Plan') ? 'PreCompact' : 'SessionEnd');
    const fromB = queuedWith(prompt);
    assert.ok(fromB, prompt);
    assert.doesNotMatch(fromB.digestText, /A migration/);
    assert.equal(fromB.projectRoots?.includes(path.resolve(a)), false);
    assert.equal(queuedItemProjectAllowsCapture(fromB, workspaceId), true);
  }
  assert.equal(listQueueItems(baseDir).length, 3);

  // A folder that opts out before its text was queued: that slice can never be sent, so it is
  // set aside, and the session's later work elsewhere is captured on its own.
  await grok('grok-unqueued', { cwd: c, prompt: 'Draft the C notes' }, 'UserPromptSubmit');
  fs.writeFileSync(path.join(c, '.brainmcp.json'), JSON.stringify({ capture: false }));
  await grok('grok-unqueued', { cwd: root }, 'PreCompact');
  assert.equal(listQueueItems(baseDir).length, 3);
  assert.match(runtimeLog(baseDir), /"capture_content_root_restricted".*"setAside":true/);
  await grok('grok-unqueued', { cwd: b, prompt: 'Draft the B notes' }, 'UserPromptSubmit');
  await grok('grok-unqueued', { cwd: b }, 'SessionEnd');
  const later = queuedWith('Draft the B notes');
  assert.ok(later);
  assert.doesNotMatch(later.digestText, /C notes/);
  assert.equal(later.projectRoots?.includes(path.resolve(c)), false);
});

it('keeps eligible Grok prompts when a sibling opts out of prompt capture before compaction', async (t) => {
  const baseDir = tempDir(t, 'brainmcp-dispatch-state-');
  const root = tempDir(t, 'brainmcp-dispatch-grok-');
  const a = path.join(root, 'a');
  const b = path.join(root, 'b');
  fs.mkdirSync(a);
  fs.mkdirSync(b);
  enableCapture({ baseDir, workspaceId, includePrompts: true });
  const event = (cwd: string, name: string, prompt?: string) =>
    dispatchHookEvent(parseHostEvent('grok-build', { cwd, sessionId: 'mixed-prompts', workspaceRoot: root, prompt }, name),
      { baseDir, apiClient: offlineApiClient, credentials: queueOnlyCredentials });

  await event(a, 'UserPromptSubmit', 'Review the private A changes');
  await dispatchHookEvent(parseHostEvent('grok-build', {
    cwd: a, sessionId: 'mixed-prompts', workspaceRoot: root, toolName: 'Edit', toolInput: { file_path: 'README.md' },
  }, 'PostToolUse'), { baseDir, apiClient: offlineApiClient, credentials: queueOnlyCredentials });
  await event(b, 'UserPromptSubmit', 'Review the public B changes');
  fs.writeFileSync(path.join(a, '.brainmcp.json'), JSON.stringify({ includePrompts: false }));
  await event(root, 'PreCompact');
  await event(b, 'UserPromptSubmit', 'List the B follow-ups');
  await event(b, 'SessionEnd');

  const items = listQueueItems(baseDir);
  assert.equal(items.length, 2);
  assert.ok(items.some((item) => item.projectRoots?.includes(a) && JSON.parse(item.digestText).relativePaths.includes('a/README.md')));
  assert.deepEqual(items.flatMap((item) => JSON.parse(item.digestText).prompts).sort(), ['List the B follow-ups', 'Review the public B changes']);
  for (const item of items) {
    assert.ok(!item.promptRoots?.includes(a));
    assert.equal(queuedItemProjectAllowsCapture(item, workspaceId), true);
  }
  fs.writeFileSync(path.join(b, '.brainmcp.json'), JSON.stringify({ includePrompts: false }));
  assert.ok(items.every((item) => !queuedItemProjectAllowsCapture(item, workspaceId)));
});

it('keeps Grok Build edits to same-named files in different folders apart, relative to the workspace root', async (t) => {
  const baseDir = tempDir(t, 'brainmcp-dispatch-state-');
  const root = tempDir(t, 'brainmcp-dispatch-grok-');
  const elsewhere = tempDir(t, 'brainmcp-dispatch-elsewhere-');
  const one = path.join(root, 'packages', 'one');
  const two = path.join(root, 'packages', 'two');
  fs.mkdirSync(one, { recursive: true });
  fs.mkdirSync(two, { recursive: true });
  enableCapture({ baseDir, workspaceId, includePrompts: true });
  const grok = (input: Record<string, unknown>, eventName: string) =>
    dispatchHookEvent(parseHostEvent('grok-build', { sessionId: 'grok-paths', workspaceRoot: root, ...input }, eventName),
      { baseDir, apiClient: offlineApiClient, credentials: queueOnlyCredentials });
  await grok({ cwd: one, prompt: 'Update both package READMEs' }, 'UserPromptSubmit');
  await grok({ cwd: one, toolName: 'Edit', toolInput: { file_path: path.join(one, 'README.md') } }, 'PostToolUse');
  // A relative tool path is the cwd's.
  await grok({ cwd: two, toolName: 'Edit', toolInput: { file_path: 'README.md' } }, 'PostToolUse');
  // From another repository the session moved into, the path could not be told apart from these, so it is left out.
  await grok({ cwd: elsewhere, toolName: 'Edit', toolInput: { file_path: path.join(elsewhere, 'README.md') } }, 'PostToolUse');
  await grok({ cwd: root }, 'SessionEnd');
  const [queued] = listQueueItems(baseDir);
  assert.ok(queued);
  assert.deepEqual(JSON.parse(queued.digestText).relativePaths, ['packages/one/README.md', 'packages/two/README.md']);
  assert.equal(queued.projectRoots?.includes(path.resolve(elsewhere)), false);
});

it('starts a fresh slice from a ledger an older runtime wrote, rather than capture text it cannot trace or date', async (t) => {
  const baseDir = tempDir(t, 'brainmcp-dispatch-state-');
  const root = tempDir(t, 'brainmcp-dispatch-grok-');
  const subdirectory = path.join(root, 'packages', 'app');
  fs.mkdirSync(subdirectory, { recursive: true });
  enableCapture({ baseDir, workspaceId, includePrompts: true });
  const grok = (input: Record<string, unknown>, eventName: string) =>
    dispatchHookEvent(parseHostEvent('grok-build', { sessionId: 'grok-upgrade', workspaceRoot: root, ...input }, eventName),
      { baseDir, apiClient: offlineApiClient, credentials: queueOnlyCredentials });
  await grok({ cwd: subdirectory, prompt: 'Plan the app migration' }, 'UserPromptSubmit');
  // What an earlier runtime left: the prompt, with no record of its folder or its sequence.
  const written = loadMostRecentSessionLedger(baseDir)!;
  assert.equal(written.provenanceTracked, true);
  const legacy: Partial<SessionLedgerRecord> = { ...written };
  delete legacy.provenanceTracked;
  delete legacy.contentRoots;
  delete legacy.lastPromptSequence;
  saveSessionLedger(written.sessionKey, legacy as SessionLedgerRecord, baseDir);

  await grok({ cwd: root }, 'PreCompact');
  await grok({ cwd: root, toolName: 'Edit', toolInput: { file_path: path.join(root, 'notes.md') } }, 'PostToolUse');
  await grok({ cwd: root }, 'SessionEnd');
  assert.equal(listQueueItems(baseDir).length, 0);
  assert.deepEqual(loadMostRecentSessionLedger(baseDir)?.prompts, []);
  // Text typed after the upgrade is traced and dated, so it is captured, alone.
  await grok({ cwd: root, prompt: 'Write the migration checklist' }, 'UserPromptSubmit');
  await grok({ cwd: root }, 'SessionEnd');
  const queued = listQueueItems(baseDir);
  assert.equal(queued.length, 1);
  assert.match(queued[0]!.digestText, /Write the migration checklist/);
  assert.doesNotMatch(queued[0]!.digestText, /Plan the app migration/);
});

it('keeps quoted secret values out of the ledger on disk and the queued digest', async (t) => {
  const { baseDir, dispatch } = captureFixture(t);
  enableCapture({ baseDir, workspaceId, includePrompts: true });
  const values = ['hunter2hunter2', 'Sh3llS3cr3tK3y', 'y4mlT0kenValue', 'dXNlcjpwYXNzd29yZDEyMw=='];
  const text = `{"password":"${values[0]}"}, export SECRET_KEY="${values[1]}", api_key: '${values[2]}', ` +
    `Authorization: Basic ${values[3]}`;
  await dispatch({ event: 'UserPromptSubmit', sessionKey: 'quoted-ledger', prompt: `Use ${text}` });
  await dispatch({ event: 'afterAgentResponse', sessionKey: 'quoted-ledger', assistantText: `Configured ${text}.` });
  const sessionsDir = path.join(baseDir, 'sessions');
  const ledgerText = fs.readdirSync(sessionsDir).map((name) => fs.readFileSync(path.join(sessionsDir, name), 'utf8')).join('\n');
  await dispatch({ event: 'SessionEnd', sessionKey: 'quoted-ledger' });
  const [queued] = listQueueItems(baseDir);
  assert.ok(queued);
  const queueText = fs.readdirSync(path.join(baseDir, 'queue')).map((name) => fs.readFileSync(path.join(baseDir, 'queue', name), 'utf8')).join('\n');
  for (const value of values) {
    assert.equal(ledgerText.includes(value), false, value);
    assert.equal(queueText.includes(value), false, value);
    assert.equal(queued.digestText.includes(value), false, value);
  }
  // The quotes stay, so the stored JSON stays valid and readable.
  assert.match(JSON.parse(queued.digestText).summary, /\{"password":"\[secret\]"\}, export SECRET_KEY="\[secret\]", api_key: '\[secret\]', Authorization: Basic \[secret\]/);
});

it('ages out stored local state at SessionStart while capture is off', async (t) => {
  const { baseDir, dispatch } = captureFixture(t);
  fs.mkdirSync(path.join(baseDir, 'sessions'), { recursive: true });
  const ledger = path.join(baseDir, 'sessions', 'old-session.json');
  fs.writeFileSync(ledger, '{"prompt":"kept too long"}');
  const twoMonthsAgo = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
  fs.utimesSync(ledger, twoMonthsAgo, twoMonthsAgo);

  await disableCapture({ baseDir });
  await dispatch({ event: 'SessionStart', sessionKey: 'capture-off' });

  assert.equal(fs.existsSync(ledger), false);
});

it('creates nothing at SessionStart when capture was never turned on', async (t) => {
  const baseDir = tempDir(t, 'brainmcp-dispatch-untouched-');
  const cwd = tempDir(t, 'brainmcp-dispatch-project-');

  await dispatchHookEvent({ client: 'claude-code', cwd, event: 'SessionStart', sessionKey: 'never-on' },
    { baseDir, apiClient: offlineApiClient, credentials: queueOnlyCredentials });

  assert.equal(fs.existsSync(path.join(baseDir, 'sessions')), false);
  assert.equal(fs.existsSync(path.join(baseDir, 'queue')), false);
});

it('stores no prompt while a project turns capture off, so re-enabling in the same session cannot send it', async (t) => {
  const { baseDir, cwd } = captureFixture(t);
  enableCapture({ baseDir, workspaceId, includePrompts: true });
  // `init --write-back-nudge` tags UserPromptSubmit and PostToolUse with --nudge-ledger.
  const nudgeHook = (event: Omit<HookEvent, 'client' | 'cwd' | 'nudgeLedger'>) => dispatchHookEvent(
    { client: 'claude-code', cwd, nudgeLedger: true, ...event },
    { baseDir, apiClient: offlineApiClient, credentials: queueOnlyCredentials });
  const sessionKey = 'project-opt-out';
  const policy = path.join(cwd, '.brainmcp.json');
  const ledgerText = () => fs.readdirSync(path.join(baseDir, 'sessions'))
    .map((name) => fs.readFileSync(path.join(baseDir, 'sessions', name), 'utf8')).join('\n');

  await nudgeHook({ event: 'UserPromptSubmit', sessionKey, prompt: 'Prompt while capture is on' });
  fs.writeFileSync(policy, JSON.stringify({ workspaceId, captureEnabled: false }));
  const disabled = await nudgeHook({ event: 'UserPromptSubmit', sessionKey, prompt: 'Prompt under the project opt-out' });
  assert.equal(disabled.handled, true);
  await nudgeHook({ event: 'PostToolUse', sessionKey, toolName: 'Edit', toolInput: { file_path: path.join(cwd, 'src/opt-out.ts') } });
  // The nudge ledger still counts the activity, without its content.
  assert.equal(loadMostRecentSessionLedger(baseDir)?.eventSequence, 3);
  assert.doesNotMatch(ledgerText(), /project opt-out|opt-out\.ts/);

  fs.writeFileSync(policy, JSON.stringify({ workspaceId }));
  await nudgeHook({ event: 'UserPromptSubmit', sessionKey, prompt: 'Prompt after capture is back on' });
  const end = await dispatchHookEvent({ client: 'claude-code', cwd, event: 'SessionEnd', sessionKey },
    { baseDir, apiClient: offlineApiClient, credentials: queueOnlyCredentials });
  assert.equal(end.handled, true);
  const [queued] = listQueueItems(baseDir);
  assert.ok(queued);
  assert.match(queued.digestText, /Prompt while capture is on/);
  assert.match(queued.digestText, /Prompt after capture is back on/);
  assert.doesNotMatch(queued.digestText, /project opt-out|opt-out\.ts/);
});

it('summarizes a capture from the host transcript: closing replies only, scrubbed', async (t) => {
  const { baseDir, cwd, dispatch } = captureFixture(t);
  const secret = `ghp_${'R4nd0m'.repeat(6)}`;
  const transcriptPath = transcriptFixture(t, ['Old reply.', 'Second reply.', 'Third reply.', `Rotated ${secret} and shipped it.`]);
  await dispatch({ event: 'UserPromptSubmit', sessionKey: 'transcript', prompt: 'Prompt that stays local' });
  await dispatch({ event: 'PostToolUse', sessionKey: 'transcript', toolName: 'Edit', toolInput: { file_path: path.join(cwd, 'src/a.ts') } });
  await dispatch({ event: 'PreCompact', sessionKey: 'transcript', transcriptPath });
  const [queued] = listQueueItems(baseDir);
  assert.ok(queued);
  assert.match(queued.digestText, /latest 3 turns, oldest first/);
  assert.match(queued.digestText, /Second reply\./);
  assert.match(queued.digestText, /Rotated \[redacted-token\] and shipped it\./);
  for (const absent of ['Old reply.', secret, 'Prompt that stays local', 'Prompt 1', 'tool-input.ts', 'tool output']) {
    assert.equal(queued.digestText.includes(absent), false, absent);
  }
});

it('sends no transcript summary once the host session has worked under an opted-out root', async (t) => {
  const { baseDir, cwd, dispatch } = captureFixture(t);
  enableCapture({ baseDir, workspaceId, includePrompts: true });
  const restricted = tempDir(t, 'brainmcp-dispatch-optout-');
  fs.writeFileSync(path.join(restricted, '.brainmcp.json'), JSON.stringify({ workspaceId, capture: false }));
  const transcriptPath = transcriptFixture(t, ['Changed the secret package.', 'Fixed a typo at the root.']);
  // The same host session: first in the opted-out package, then back at the allowed root.
  await dispatchHookEvent({ client: 'claude-code', cwd: restricted, event: 'PostToolUse', sessionKey: 'moved',
    toolName: 'Edit', toolInput: { file_path: path.join(restricted, 'secret.ts') } },
  { baseDir, apiClient: offlineApiClient, credentials: queueOnlyCredentials });
  await dispatch({ event: 'UserPromptSubmit', sessionKey: 'moved', prompt: 'Fix the root typo' });
  await dispatch({ event: 'PostToolUse', sessionKey: 'moved', toolName: 'Edit', toolInput: { file_path: path.join(cwd, 'README.md') } });
  await dispatch({ event: 'SessionEnd', sessionKey: 'moved', transcriptPath });
  const [queued] = listQueueItems(baseDir);
  assert.ok(queued, 'the allowed root still captures its own slice');
  assert.match(queued.digestText, /Fix the root typo/);
  for (const absent of ['Changed the secret package.', 'Fixed a typo at the root.', 'secret.ts']) {
    assert.equal(queued.digestText.includes(absent), false, absent);
  }
  assert.match(runtimeLog(baseDir), /blocked_root_in_session/);

  // Another host session that stays under the allowed root keeps its summary.
  await dispatch({ event: 'PostToolUse', sessionKey: 'stayed', toolName: 'Edit', toolInput: { file_path: path.join(cwd, 'b.ts') } });
  await dispatch({ event: 'SessionEnd', sessionKey: 'stayed', transcriptPath: transcriptFixture(t, ['Edited b.ts.']) });
  assert.ok(listQueueItems(baseDir).some((item) => item.digestText.includes('Edited b.ts.')));
});

it('cuts a host-supplied summary at 4,000 code points without splitting a character', async (t) => {
  const baseDir = tempDir(t, 'brainmcp-dispatch-state-');
  const root = fs.realpathSync(tempDir(t, 'brainmcp-dispatch-cursor-'));
  enableCapture({ baseDir, workspaceId });
  const options = { baseDir, apiClient: offlineApiClient, credentials: queueOnlyCredentials };
  // Cursor hooks carry the reply text themselves, so the summary comes from the session ledger.
  await dispatchHookEvent({ client: 'cursor', event: 'afterAgentResponse', sessionKey: 'emoji', workspaceRoots: [root],
    assistantText: `${'a'.repeat(3_999)}😀${'😀'.repeat(10)}` }, options);
  await dispatchHookEvent({ client: 'cursor', event: 'sessionEnd', sessionKey: 'emoji', workspaceRoots: [root] }, options);
  const [queued] = listQueueItems(baseDir);
  assert.ok(queued);
  const summary = String(JSON.parse(queued.digestText).summary);
  assert.equal(Array.from(summary).length, 4_000);
  assert.ok(summary.endsWith('a😀'), 'the emoji at code point 4,000 is kept whole');
});

it('keeps the mark past the session ledgers\' 14 days, for a host session resumed later', async (t) => {
  const { baseDir, cwd, dispatch } = captureFixture(t);
  enableCapture({ baseDir, workspaceId, includePrompts: true });
  const restricted = tempDir(t, 'brainmcp-dispatch-optout-');
  fs.writeFileSync(path.join(restricted, '.brainmcp.json'), JSON.stringify({ workspaceId, capture: false }));
  await dispatchHookEvent({ client: 'claude-code', cwd: restricted, event: 'PostToolUse', sessionKey: 'resumed',
    toolName: 'Edit', toolInput: { file_path: path.join(restricted, 'secret.ts') } },
  { baseDir, apiClient: offlineApiClient, credentials: queueOnlyCredentials });
  const marks = path.join(baseDir, 'blocked-host-sessions');
  const [mark] = fs.readdirSync(marks);
  assert.ok(mark);
  // `claude --resume` 30 days later keeps the session id and its whole transcript.
  const monthAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  fs.utimesSync(path.join(marks, mark), monthAgo, monthAgo);
  await dispatch({ event: 'SessionStart', sessionKey: 'resumed' });
  assert.deepEqual(fs.readdirSync(marks), [mark], 'retention keeps it');
  await dispatch({ event: 'PostToolUse', sessionKey: 'resumed', toolName: 'Edit', toolInput: { file_path: path.join(cwd, 'a.ts') } });
  await dispatch({ event: 'SessionEnd', sessionKey: 'resumed', transcriptPath: transcriptFixture(t, ['Changed secret.ts a month ago.']) });
  assert.equal(listQueueItems(baseDir).some((item) => item.digestText.includes('Changed secret.ts a month ago.')), false);
  assert.match(runtimeLog(baseDir), /blocked_root_in_session/);
});

it('keeps the mark across a Brain account switch: the host transcript is the same', async (t) => {
  const brainHome = tempDir(t, 'brainmcp-dispatch-home-');
  const allowed = fs.realpathSync(tempDir(t, 'brainmcp-dispatch-allowed-'));
  const restricted = fs.realpathSync(tempDir(t, 'brainmcp-dispatch-optout-'));
  fs.writeFileSync(path.join(restricted, '.brainmcp.json'), JSON.stringify({ workspaceId, capture: false }));
  const options = { baseDir: brainHome, apiClient: offlineApiClient, credentials: queueOnlyCredentials };
  switchCurrentAccount(brainHome, 'account-x');
  enableCapture({ baseDir: brainHome, workspaceId, includePrompts: true });
  await dispatchHookEvent({ client: 'claude-code', cwd: restricted, event: 'PostToolUse', sessionKey: 'switched',
    toolName: 'Edit', toolInput: { file_path: path.join(restricted, 'secret.ts') } }, options);
  switchCurrentAccount(brainHome, 'account-y');
  enableCapture({ baseDir: brainHome, workspaceId, includePrompts: true });
  await dispatchHookEvent({ client: 'claude-code', cwd: allowed, event: 'PostToolUse', sessionKey: 'switched',
    toolName: 'Edit', toolInput: { file_path: path.join(allowed, 'a.ts') } }, options);
  await dispatchHookEvent({ client: 'claude-code', cwd: allowed, event: 'SessionEnd', sessionKey: 'switched',
    transcriptPath: transcriptFixture(t, ['Changed secret.ts as account x.']) }, options);
  assert.equal(listQueueItems(brainHome).some((item) => item.digestText.includes('Changed secret.ts as account x.')), false);
});

it('marks the host session even when its hook stands aside for a plugin loaded only for that root', async (t) => {
  const baseDir = tempDir(t, 'brainmcp-dispatch-state-');
  const allowed = fs.realpathSync(tempDir(t, 'brainmcp-dispatch-allowed-'));
  const elsewhere = fs.realpathSync(tempDir(t, 'brainmcp-dispatch-elsewhere-'));
  const home = tempDir(t, 'brainmcp-dispatch-home-');
  fs.writeFileSync(path.join(allowed, '.brainmcp.json'), JSON.stringify({ workspaceId }));
  fs.writeFileSync(path.join(elsewhere, '.brainmcp.json'), JSON.stringify({ workspaceId: '10000000-0000-4000-8000-000000000009' }));
  // The plugin is installed for the other project only, so the host started in the allowed one does not load it.
  fs.mkdirSync(path.join(home, '.claude', 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({
    version: 2, plugins: { 'brainmcp@brainmcp': [{ scope: 'project', projectPath: elsewhere, version: '0.1.42' }] },
  }));
  enableCapture({ baseDir, workspaceId, includePrompts: true });
  const options = { baseDir, apiClient: offlineApiClient, credentials: queueOnlyCredentials, pluginLookup: { home, env: {} } };
  const yielded = await dispatchHookEvent({ client: 'claude-code', cwd: elsewhere, event: 'PostToolUse', sessionKey: 'yield',
    toolName: 'Edit', toolInput: { file_path: path.join(elsewhere, 'secret.ts') } }, options);
  assert.deepEqual(yielded, { handled: true, emptyFallback: false, outputPayload: {} });
  await dispatchHookEvent({ client: 'claude-code', cwd: allowed, event: 'UserPromptSubmit', sessionKey: 'yield', prompt: 'Back at the root' }, options);
  await dispatchHookEvent({ client: 'claude-code', cwd: allowed, event: 'SessionEnd', sessionKey: 'yield',
    transcriptPath: transcriptFixture(t, ['Changed secret.ts elsewhere.', 'Back in the allowed project.']) }, options);
  const items = listQueueItems(baseDir);
  assert.equal(items.some((item) => item.digestText.includes('Changed secret.ts elsewhere.')), false);
  assert.match(runtimeLog(baseDir), /blocked_root_in_session/);
});

it('does not mark a bound project before capture is configured for its workspace', async (t) => {
  const baseDir = tempDir(t, 'brainmcp-dispatch-state-');
  const bound = fs.realpathSync(tempDir(t, 'brainmcp-dispatch-bound-'));
  fs.writeFileSync(path.join(bound, '.brainmcp.json'), JSON.stringify({ workspaceId }));
  const options = { baseDir, apiClient: offlineApiClient, credentials: queueOnlyCredentials };
  // Before consent there is no capture workspace to conflict with.
  await dispatchHookEvent({ client: 'claude-code', cwd: bound, event: 'PostToolUse', sessionKey: 'later-consent',
    toolName: 'Edit', toolInput: { file_path: path.join(bound, 'x.ts') } }, options);
  assert.equal(fs.existsSync(path.join(baseDir, 'blocked-host-sessions')), false);
  enableCapture({ baseDir, workspaceId });
  await dispatchHookEvent({ client: 'claude-code', cwd: bound, event: 'PostToolUse', sessionKey: 'later-consent',
    toolName: 'Edit', toolInput: { file_path: path.join(bound, 'y.ts') } }, options);
  await dispatchHookEvent({ client: 'claude-code', cwd: bound, event: 'SessionEnd', sessionKey: 'later-consent',
    transcriptPath: transcriptFixture(t, ['Edited y.ts in the bound project.']) }, options);
  assert.ok(listQueueItems(baseDir).some((item) => item.digestText.includes('Edited y.ts in the bound project.')));
});

it('sends no digest from a capture with neither a summary nor opted-in prompts', async (t) => {
  const { baseDir, cwd, dispatch } = captureFixture(t);
  await dispatch({ event: 'UserPromptSubmit', sessionKey: 'empty', prompt: 'Refactor' });
  await dispatch({ event: 'PostToolUse', sessionKey: 'empty', toolName: 'Edit', toolInput: { file_path: path.join(cwd, 'src/a.ts') } });
  // No transcript at all, then one that cannot be read.
  await dispatch({ event: 'PreCompact', sessionKey: 'empty' });
  await dispatch({ event: 'SessionEnd', sessionKey: 'empty', transcriptPath: path.join(cwd, 'missing.jsonl') });
  assert.deepEqual(listQueueItems(baseDir), []);
  const log = runtimeLog(baseDir);
  assert.equal(log.match(/"event":"capture_skipped_no_summary"/g)?.length, 2);
  assert.match(log, /"event":"capture_transcript_summary_unavailable".*"reason":"missing"/);
  assert.equal(log.includes(cwd), false);

  // The slice stayed uncaptured, so a later boundary with a summary still sends it.
  await dispatch({ event: 'SessionEnd', sessionKey: 'empty', transcriptPath: transcriptFixture(t, ['Refactored a.ts.']) });
  const queued = listQueueItems(baseDir);
  assert.equal(queued.length, 1);
  assert.match(queued[0]!.digestText, /Refactored a\.ts\./);
  assert.match(queued[0]!.digestText, /src\/a\.ts/);

  // Opted-in prompts alone are enough to send one.
  const withPrompts = captureFixture(t);
  enableCapture({ baseDir: withPrompts.baseDir, workspaceId, includePrompts: true });
  await withPrompts.dispatch({ event: 'UserPromptSubmit', sessionKey: 'prompts', prompt: 'Refactor billing' });
  await withPrompts.dispatch({ event: 'SessionEnd', sessionKey: 'prompts' });
  assert.match(listQueueItems(withPrompts.baseDir)[0]?.digestText ?? '', /Refactor billing/);
});

it('never resends an earlier slice summary when the transcript cannot be read', async (t) => {
  const { baseDir, cwd, dispatch } = captureFixture(t);
  const transcriptPath = transcriptFixture(t, ['First slice reply.']);
  await dispatch({ event: 'PostToolUse', sessionKey: 'stale', toolName: 'Edit', toolInput: { file_path: path.join(cwd, 'src/a.ts') } });
  await dispatch({ event: 'PreCompact', sessionKey: 'stale', transcriptPath });
  assert.equal(listQueueItems(baseDir).length, 1);

  fs.rmSync(transcriptPath);
  await dispatch({ event: 'PostToolUse', sessionKey: 'stale', toolName: 'Edit', toolInput: { file_path: path.join(cwd, 'src/b.ts') } });
  await dispatch({ event: 'SessionEnd', sessionKey: 'stale', transcriptPath });
  assert.equal(listQueueItems(baseDir).length, 1);
  assert.match(runtimeLog(baseDir), /"event":"capture_skipped_no_summary"/);
});
