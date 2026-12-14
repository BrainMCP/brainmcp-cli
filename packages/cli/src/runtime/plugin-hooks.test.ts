import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import {
  CAPTURE_POLICY_VERSION, buildCompactInstructionBlock, buildLifecycleOrientationReminder, COMPACT_INSTRUCTION_BLOCK_MAX_BYTES, GUIDANCE_VERSION,
} from '@brainmcp/agent-config';
import { ApiClient } from '../lib/api-client.js';
import { MARKER_END, MARKER_START } from '../lib/config.js';
import { MemoryCredentialStore, type StoredCredentials } from '../lib/credentials.js';
import { saveRulesCache } from './rules-cache.js';
import { switchCurrentAccount, writePreferences } from './storage.js';
import { PREFERENCES_SCHEMA_VERSION, type HookEvent } from '../lib/cli-contracts.js';
import { dispatchHookEvent, managedHookYieldsToPlugin } from './hook-dispatcher.js';
import { foreignHookHost, FROM_PLUGIN_ARG, hookRuntimeBudget, hookRuntimeDeadlineMs, pluginLoginCommand } from './index.js';
import { enableCapture } from './capture.js';
import { loadMostRecentSessionLedger } from './session.js';
import { upsertClaudeManagedHooks, upsertCodexManagedHooks } from '../hooks/managed-hooks.js';
import {
  companionOrientationFailedMessage, formatOrientAdditionalContext, loginOrientationMessage, ORIENT_CONTEXT_MAX_CHARS,
  reauthOrientationMessage,
} from './orient.js';
import { clipUtf8, hasCurrentManagedBlock, pluginSessionStartContext, PLUGIN_SESSION_START_MAX_BYTES } from './plugin-guidance.js';

/** Set when these tests run outside the brainMCP monorepo (the public CLI source mirror), where files they read are absent. */
const MONOREPO_ONLY = fs.existsSync(path.resolve(import.meta.dirname, '../../../../pnpm-workspace.yaml'))
  ? false
  : 'reads files outside packages/cli that only the brainMCP monorepo has';

function fixture(t: TestContext): { home: string; project: string; baseDir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-plugin-hooks-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  const baseDir = path.join(root, 'brainmcp');
  for (const dir of [home, project, baseDir]) fs.mkdirSync(dir, { recursive: true });
  return { home, project, baseDir };
}

function enableClaudePlugin(home: string): void {
  const file = path.join(home, '.claude', 'plugins', 'installed_plugins.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 2, plugins: { 'brainmcp@brainmcp': [{ scope: 'user', version: '0.1.36' }] } }));
}

/** Codex 0.162.0 config after `codex plugin add`, plus trust for the given hook events (`session_start`, …). */
function enableCodexPlugin(home: string, trusted: string[] = []): void {
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  const trust = trusted.map((event) =>
    `[hooks.state."brainmcp@brainmcp:hooks/hooks.json:${event}:0:0"]\ntrusted_hash = "sha256:${event}"\n`);
  fs.writeFileSync(path.join(home, '.codex', 'config.toml'), ['[plugins."brainmcp@brainmcp"]\nenabled = true\n', ...trust].join('\n'));
}

function offlineClient(): ApiClient {
  return new ApiClient({
    store: new MemoryCredentialStore(),
    fetchFn: async () => { throw new Error('unexpected network'); },
    apiUrl: 'https://fixture.invalid',
  });
}

function sessionStart(project: string, extra: Partial<HookEvent> = {}): HookEvent {
  return { client: 'claude-code', event: 'SessionStart', sessionKey: 'plugin-session', cwd: project, source: 'startup', ...extra };
}

it('preserves plugin SessionStart guidance at the outer deadline while stdin is still open', async (t) => {
  const { home, project, baseDir } = fixture(t);
  const runtimeUrl = new URL('./index.ts', import.meta.url).href;
  const entry = `
    import { mock } from 'node:test';
    import { hookRuntimeBudget, runHookRuntimeCli } from ${JSON.stringify(runtimeUrl)};
    const args = process.argv.slice(1);
    mock.timers.enable({ apis: ['setTimeout'] });
    const running = runHookRuntimeCli(args);
    mock.timers.tick(hookRuntimeBudget(args).deadlineMs);
    await running;
  `;
  async function timeOut(args: string[]) {
    const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), '--input-type=module', '-e', entry, '--', ...args], {
      cwd: project,
      env: { ...process.env, HOME: home, USERPROFILE: home, BRAINMCP_HOME: baseDir, CODEX_HOME: path.join(home, '.codex'), CLAUDE_CONFIG_DIR: path.join(home, '.claude') },
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 5_000,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    const [code, signal] = await once(child, 'close');
    assert.equal(code, 0, `${signal ?? ''} ${stderr}`);
    return JSON.parse(stdout) as { hookSpecificOutput?: { additionalContext: string } };
  }
  for (const host of ['claude-code', 'codex']) {
    const plugin = await timeOut([host, 'SessionStart', FROM_PLUGIN_ARG]);
    const context = plugin.hookSpecificOutput?.additionalContext ?? '';
    assert.ok(context.startsWith(buildCompactInstructionBlock()));
    assert.match(context, /companion orientation.*timeout/i);
    assert.ok(Buffer.byteLength(context) <= PLUGIN_SESSION_START_MAX_BYTES);
  }
  assert.deepEqual(await timeOut(['codex', 'SessionStart']), {});

  // Even when the current working directory has been deleted, the outer timeout still fails open with guidance.
  const missingCwdEntry = `
    import { mock } from 'node:test';
    import { hookRuntimeBudget, runHookRuntimeCli } from ${JSON.stringify(runtimeUrl)};
    process.cwd = () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); };
    const args = ['claude-code', 'SessionStart', ${JSON.stringify(FROM_PLUGIN_ARG)}];
    mock.timers.enable({ apis: ['setTimeout'] });
    const running = runHookRuntimeCli(args);
    mock.timers.tick(hookRuntimeBudget(args).deadlineMs);
    await running;
  `;
  const missingCwdChild = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), '--input-type=module', '-e', missingCwdEntry], {
    cwd: project,
    env: { ...process.env, HOME: home, USERPROFILE: home, BRAINMCP_HOME: baseDir, CODEX_HOME: path.join(home, '.codex'), CLAUDE_CONFIG_DIR: path.join(home, '.claude') },
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 5_000,
  });
  let missingOut = '';
  let missingErr = '';
  missingCwdChild.stdout.setEncoding('utf8').on('data', (chunk: string) => { missingOut += chunk; });
  missingCwdChild.stderr.setEncoding('utf8').on('data', (chunk: string) => { missingErr += chunk; });
  const [missingCode, missingSig] = await once(missingCwdChild, 'close');
  assert.equal(missingCode, 0, `${missingSig ?? ''} ${missingErr}`);
  const missingParsed = JSON.parse(missingOut) as { hookSpecificOutput?: { additionalContext: string } };
  assert.ok((missingParsed.hookSpecificOutput?.additionalContext ?? '').startsWith(buildCompactInstructionBlock()));
});

describe('hooks another host runs for compatibility', () => {
  it('names Cursor or Grok Build when they run a hook Brain wrote for another host', () => {
    const cursorInput = { cursor_version: '3.2.0', conversation_id: 'c1', hook_event_name: 'sessionStart' };
    assert.equal(foreignHookHost('claude-code', cursorInput, {}), 'cursor');
    // Cursor's own hooks and Claude Code's own input are left alone.
    assert.equal(foreignHookHost('cursor', cursorInput, {}), undefined);
    assert.equal(foreignHookHost('claude-code', { session_id: 's1', hook_event_name: 'SessionStart' }, {}), undefined);
    // Grok Build sets GROK_HOOK_EVENT for every hook it runs, whichever host file it read.
    for (const host of ['claude-code', 'cursor', 'codex']) {
      assert.equal(foreignHookHost(host, { sessionId: 's1', hookEventName: 'SessionStart' }, { GROK_HOOK_EVENT: 'SessionStart' }), 'grok-build');
    }
    assert.equal(foreignHookHost('grok-build', {}, { GROK_HOOK_EVENT: 'SessionStart' }), undefined);
  });

  it('answers with no output and leaves no session state when Cursor runs a Claude Code hook', async (t) => {
    const { home, project, baseDir } = fixture(t);
    const runtimeUrl = new URL('./index.ts', import.meta.url).href;
    const entry = `
      import { runHookRuntimeCli } from ${JSON.stringify(runtimeUrl)};
      await runHookRuntimeCli(process.argv.slice(1));
    `;
    async function run(args: string[], input: Record<string, unknown>, extraEnv: Record<string, string> = {}) {
      const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), '--input-type=module', '-e', entry, '--', ...args], {
        cwd: project,
        env: { ...process.env, HOME: home, USERPROFILE: home, BRAINMCP_HOME: baseDir, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), ...extraEnv },
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 5_000,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
      child.stdin.end(JSON.stringify(input));
      const [code, signal] = await once(child, 'close');
      assert.equal(code, 0, `${signal ?? ''} ${stderr}`);
      return JSON.parse(stdout) as Record<string, unknown>;
    }
    const cursorPrompt = { cursor_version: '3.2.0', conversation_id: 'c1', hook_event_name: 'beforeSubmitPrompt', prompt: 'Private prompt', workspace_roots: [project] };
    assert.deepEqual(await run(['claude-code', 'UserPromptSubmit'], cursorPrompt), {});
    assert.deepEqual(await run(['claude-code', 'SessionStart', FROM_PLUGIN_ARG], { ...cursorPrompt, hook_event_name: 'sessionStart' }), {});
    const grokPrompt = { hookEventName: 'UserPromptSubmit', sessionId: 'g1', cwd: project, workspaceRoot: project, prompt: 'Private prompt' };
    assert.deepEqual(await run(['claude-code', 'UserPromptSubmit'], grokPrompt, { GROK_HOOK_EVENT: 'UserPromptSubmit' }), {});
    assert.equal(loadMostRecentSessionLedger(baseDir), null);
    const logs = fs.readdirSync(baseDir, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('runtime.log'));
    const logged = logs.map((file) => fs.readFileSync(path.join(baseDir, file), 'utf8')).join('');
    assert.equal(logged.match(/hook_skipped_foreign_host/g)?.length, 3);
    assert.doesNotMatch(logged, /Private prompt/);
  });
});

describe('managed hooks yield to an enabled plugin', () => {
  it('yields only for hooks init wrote, on hosts whose plugin ships hooks', (t) => {
    const { home, project } = fixture(t);
    const lookup = { home, env: {} };
    const event = 'SessionStart';
    assert.equal(managedHookYieldsToPlugin({ client: 'claude-code', event, cwd: project }, lookup), false);
    enableClaudePlugin(home);
    assert.equal(managedHookYieldsToPlugin({ client: 'claude-code', event, cwd: project }, lookup), true);
    assert.equal(managedHookYieldsToPlugin({ client: 'claude-code', event, cwd: project, fromPlugin: true }, lookup), false);
    // No plugin ships the Stop nudge, so init's nudge keeps running.
    assert.equal(managedHookYieldsToPlugin({ client: 'claude-code', event: 'StopNudge', cwd: project }, lookup), false);
    assert.equal(managedHookYieldsToPlugin({ client: 'codex', event, cwd: project }, lookup), false);
    enableCodexPlugin(home, ['session_start']);
    assert.equal(managedHookYieldsToPlugin({ client: 'codex', event, cwd: project }, lookup), true);
    // No Cursor plugin is installed, so init's Cursor hooks keep running (cursor-plugin.test.ts covers one).
    assert.equal(managedHookYieldsToPlugin({ client: 'cursor', event: 'sessionStart', cwd: project }, lookup), false);
  });

  it('keeps a Codex managed hook running until the plugin hook for that event is trusted', (t) => {
    const { home, project } = fixture(t);
    const lookup = { home, env: {} };
    // "Continue without trusting": the plugin is enabled, but Codex skips its hooks.
    enableCodexPlugin(home);
    for (const event of ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'PreCompact', 'SessionEnd']) {
      assert.equal(managedHookYieldsToPlugin({ client: 'codex', event, cwd: project }, lookup), false, event);
    }
    enableCodexPlugin(home, ['session_start', 'session_end']);
    assert.equal(managedHookYieldsToPlugin({ client: 'codex', event: 'SessionStart', cwd: project }, lookup), true);
    assert.equal(managedHookYieldsToPlugin({ client: 'codex', event: 'SessionEnd', cwd: project }, lookup), true);
    assert.equal(managedHookYieldsToPlugin({ client: 'codex', event: 'PostToolUse', cwd: project }, lookup), false);
    // A plugin hook the user disabled in /hooks does not run either.
    const config = path.join(home, '.codex', 'config.toml');
    fs.writeFileSync(config, fs.readFileSync(config, 'utf8').replace('trusted_hash = "sha256:session_end"', 'trusted_hash = "sha256:session_end"\nenabled = false'));
    assert.equal(managedHookYieldsToPlugin({ client: 'codex', event: 'SessionEnd', cwd: project }, lookup), false);
  });

  it('emits matching Rules once in either nudge and plugin order with capture on or off', async (t) => {
    const { home, project, baseDir } = fixture(t);
    enableClaudePlugin(home);
    const stateDir = switchCurrentAccount(baseDir, 'fixture-account');
    const workspaceId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    fs.writeFileSync(path.join(project, '.brainmcp.json'), JSON.stringify({ workspaceId }));
    saveRulesCache(stateDir, { version: 1, workspaceId, authorizationId: 'fixture', rulesEtag: 'a'.repeat(64),
      syncedAt: new Date().toISOString(), items: [{ id: 'ship', scope: 'workspace', revision: 1, priority: 'normal',
        directive: 'Ship safely.', directiveSource: 'authored', body: 'Ship safely.', bodyComplete: true,
        updatedAt: new Date().toISOString(), bodyResourceUri: 'brain://fixture', triggers: { keywords: ['ship'] } }] });
    const options = { baseDir, apiClient: offlineClient(), credentials: null, pluginLookup: { home, env: {} } };
    for (const captureEnabled of [false, true]) {
      writePreferences({ version: PREFERENCES_SCHEMA_VERSION, ruleMatchingEnabled: true, enabledWorkspaceId: workspaceId,
        consent: { captureEnabled, includePrompts: false, policyVersion: CAPTURE_POLICY_VERSION } }, stateDir);
      for (const first of [true, false]) {
        const outputs: string[] = [];
        for (const plugin of [first, !first]) {
          const result = await dispatchHookEvent({ client: 'claude-code', event: 'UserPromptSubmit', prompt: 'ship',
            sessionKey: `plugin-${captureEnabled}-${first}`, cwd: project, ...(plugin ? { fromPlugin: true } : { nudgeLedger: true }) }, options);
          outputs.push(JSON.stringify(result.outputPayload));
        }
        assert.equal(outputs.filter(output => output.includes('Ship safely.')).length, 1);
        if (captureEnabled) assert.match(outputs[first ? 0 : 1]!, /Ship safely/);
      }
    }
  });

  it('keeps the write-back nudge counting beside the plugin while capture is off, and yields while it is on', async (t) => {
    const { home, project, baseDir } = fixture(t);
    enableClaudePlugin(home);
    const options = { baseDir, apiClient: offlineClient(), credentials: null, pluginLookup: { home, env: {} } };
    const hook = (event: Partial<HookEvent>) => dispatchHookEvent(
      { client: 'claude-code', event: 'UserPromptSubmit', sessionKey: 'nudge-beside-plugin', cwd: project, ...event }, options);

    // Capture off: the plugin's hooks record nothing, so init's nudge-ledger hooks keep content-free counters.
    await hook({ nudgeLedger: true, prompt: 'Private prompt text' });
    await hook({ event: 'PostToolUse', nudgeLedger: true, toolName: 'Edit', toolInput: { file_path: path.join(project, 'a.ts') } });
    const ledger = loadMostRecentSessionLedger(baseDir);
    assert.equal(ledger?.eventSequence, 2);
    assert.equal(ledger?.lastMeaningfulSequence, 2);
    assert.deepEqual([ledger?.prompts ?? [], ledger?.editedPaths], [[], []]);
    // A managed hook without the nudge tag still stands aside.
    assert.deepEqual((await hook({ prompt: 'Other' })).outputPayload, {});
    assert.equal(loadMostRecentSessionLedger(baseDir)?.eventSequence, 2);
    const nudge = await hook({ event: 'StopNudge' });
    assert.match(JSON.stringify(nudge.outputPayload), /consider whether this work produced genuinely new durable project knowledge/);

    // Capture on: the plugin's own hook records the event, so the nudge-ledger hook stands aside.
    enableCapture({ baseDir, workspaceId: '10000000-0000-4000-8000-000000000003', includePrompts: true });
    const before = loadMostRecentSessionLedger(baseDir)?.eventSequence;
    assert.deepEqual((await hook({ nudgeLedger: true, prompt: 'Captured by the plugin' })).outputPayload, {});
    assert.equal(loadMostRecentSessionLedger(baseDir)?.eventSequence, before);
  });

  it('returns an empty payload without touching local state', async (t) => {
    const { home, project, baseDir } = fixture(t);
    enableClaudePlugin(home);
    const result = await dispatchHookEvent(sessionStart(project), {
      baseDir,
      apiClient: offlineClient(),
      credentials: null,
      pluginLookup: { home, env: {} },
    });
    assert.deepEqual(result, { handled: true, emptyFallback: false, outputPayload: {} });
    // Not even a log line: only Cursor logs which Brain hook stood aside (plan row D7).
    assert.deepEqual(fs.readdirSync(baseDir), []);
  });
});

describe('plugin SessionStart output', () => {
  const loginCommand = 'node "/plugins/brainmcp/cli/index.js" login';

  it('names the vendored CLI and leads with the always-on guidance when no companion login exists', async (t) => {
    const { home, project, baseDir } = fixture(t);
    enableClaudePlugin(home);
    const result = await dispatchHookEvent(sessionStart(project, { fromPlugin: true }), {
      baseDir,
      apiClient: offlineClient(),
      credentials: null,
      loginCommand,
      pluginLookup: { home, env: {} },
    });
    const context = (result.outputPayload as { hookSpecificOutput?: { additionalContext?: string } })
      .hookSpecificOutput?.additionalContext;
    assert.equal(context, `${buildCompactInstructionBlock()}\n\n${loginOrientationMessage(loginCommand)}`);
    assert.match(context!, /Run `node "\/plugins\/brainmcp\/cli\/index\.js" login`/);
  });

  it('leaves managed-hook output unchanged', async (t) => {
    const { home, project, baseDir } = fixture(t);
    const result = await dispatchHookEvent(sessionStart(project), {
      baseDir,
      apiClient: offlineClient(),
      credentials: null,
      pluginLookup: { home, env: {} },
    });
    assert.deepEqual(result.outputPayload, {
      hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: loginOrientationMessage() },
    });
  });

  it('keeps default sign-in wording', () => {
    assert.match(loginOrientationMessage(), /Run `brainmcp login` to enable companion orientation/);
    assert.match(reauthOrientationMessage(loginCommand), /run `node "\/plugins\/brainmcp\/cli\/index\.js" login` to restore/);
  });
});

describe('plugin SessionStart always-on guidance', () => {
  const workspaceId = '10000000-0000-4000-8000-000000000004';
  const credentials: StoredCredentials = {
    version: 1, authType: 'oauth', authorizationId: 'fixture-grant', accessToken: 'fixture-access',
    scopes: ['graph:read'], workspaces: [workspaceId], defaultWorkspaceId: workspaceId, updatedAt: new Date().toISOString(),
  };
  const orientPayload = { workspace: { id: workspaceId, name: 'Plugin guidance fixture' }, authorization: { scopes: ['graph:read'] } };
  const signedInClient = {
    getEffectiveCredentials: async () => credentials,
    request: async () => orientPayload,
  } as unknown as ApiClient;
  const managedBlock = (version = GUIDANCE_VERSION) =>
    `# My notes\n\n${MARKER_START.replace(GUIDANCE_VERSION, version)}\nGuidance body\n${MARKER_END}\n`;
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  const userFile = { 'claude-code': ['.claude', 'CLAUDE.md'], codex: ['.codex', 'AGENTS.md'] } as const;

  async function pluginContext(
    t: TestContext,
    host: 'claude-code' | 'codex',
    setup: (paths: { home: string; project: string }) => void = () => undefined,
    signedIn = false,
  ): Promise<{ context: string; payload: Record<string, unknown> }> {
    const { home, project, baseDir } = fixture(t);
    setup({ home, project });
    const result = await dispatchHookEvent(sessionStart(project, { client: host, fromPlugin: true }), {
      baseDir,
      apiClient: signedIn ? signedInClient : offlineClient(),
      credentials: signedIn ? credentials : null,
      pluginLookup: { home, env: {} },
    });
    const payload = result.outputPayload as { hookSpecificOutput?: { hookEventName?: string; additionalContext?: string } };
    assert.equal(payload.hookSpecificOutput?.hookEventName, 'SessionStart');
    return { context: payload.hookSpecificOutput?.additionalContext ?? '', payload: result.outputPayload ?? {} };
  }

  for (const host of ['claude-code', 'codex'] as const) {
    it(`${host}: sends the compact guidance before the sign-in prompt when signed out`, async (t) => {
      const { context } = await pluginContext(t, host);
      assert.equal(context, `${buildCompactInstructionBlock()}\n\n${loginOrientationMessage()}`);
      assert.ok(!context.includes(buildLifecycleOrientationReminder()));
    });

    it(`${host}: sends the compact guidance before the orientation packet when signed in`, async (t) => {
      const { context } = await pluginContext(t, host, undefined, true);
      const packet = formatOrientAdditionalContext(orientPayload);
      assert.equal(context, `${buildCompactInstructionBlock()}\n\n${packet}`);
      assert.match(context, /Workspace 10000000-0000-4000-8000-000000000004: Plugin guidance fixture/);
    });

    it(`${host}: sends what init's own hook sends when init's block at this guidance version is in the user file`, async (t) => {
      const { context } = await pluginContext(t, host, ({ home }) => write(path.join(home, ...userFile[host]), managedBlock()));
      // The loaded block already carries the guidance, so neither the compact block nor the reminder repeats it.
      assert.equal(context, loginOrientationMessage());
      assert.ok(!context.includes(buildLifecycleOrientationReminder()));
      const signedIn = await pluginContext(t, host, ({ home }) => write(path.join(home, ...userFile[host]), managedBlock()), true);
      assert.equal(signedIn.context, formatOrientAdditionalContext(orientPayload));
    });

    it(`${host}: still sends the guidance when init's block is from an older guidance version`, async (t) => {
      const { context } = await pluginContext(t, host, ({ home }) => write(path.join(home, ...userFile[host]), managedBlock('2026.10.04')));
      assert.equal(context, `${buildCompactInstructionBlock()}\n\n${loginOrientationMessage()}`);
    });

    it(`${host}: still sends the guidance when orientation runs out of time, while init's hook sends nothing`, async (t) => {
      const { home, project, baseDir } = fixture(t);
      // An API that never answers: each request ends only when the dispatch deadline aborts it.
      const hangingClient = {
        getEffectiveCredentials: async () => credentials,
        request: (_path: string, init?: { signal?: AbortSignal }) => new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('Request timed out')), { once: true });
        }),
      } as unknown as ApiClient;
      const options = { baseDir, apiClient: hangingClient, credentials, timeoutMs: 50, pluginLookup: { home, env: {} } };
      const plugin = await dispatchHookEvent(sessionStart(project, { client: host, fromPlugin: true }), options);
      const payload = plugin.outputPayload as { hookSpecificOutput?: { hookEventName?: string; additionalContext?: string } };
      assert.equal(payload.hookSpecificOutput?.hookEventName, 'SessionStart');
      assert.equal(payload.hookSpecificOutput?.additionalContext,
        `${buildCompactInstructionBlock()}\n\n${companionOrientationFailedMessage(['timeout'])}`);
      assert.equal(plugin.emptyFallback, false);
      // init's hook has its guidance in CLAUDE.md or AGENTS.md, so a failed dispatch still sends nothing.
      const managed = await dispatchHookEvent(sessionStart(project, { client: host }), options);
      assert.deepEqual(managed.outputPayload, {});
      assert.equal(managed.emptyFallback, true);
    });
  }

  it('claude-code: counts a project CLAUDE.md block, and honors CLAUDE_CONFIG_DIR for the user file', async (t) => {
    const project = await pluginContext(t, 'claude-code', ({ project }) => write(path.join(project, 'CLAUDE.md'), managedBlock()));
    assert.ok(!project.context.includes(buildCompactInstructionBlock()));
    // Under CLAUDE_CONFIG_DIR, Claude Code's user file is not ~/.claude/CLAUDE.md.
    const { home, project: root, baseDir } = fixture(t);
    write(path.join(home, '.claude', 'CLAUDE.md'), managedBlock());
    const result = await dispatchHookEvent(sessionStart(root, { fromPlugin: true }), {
      baseDir, apiClient: offlineClient(), credentials: null,
      pluginLookup: { home, env: { CLAUDE_CONFIG_DIR: path.join(home, 'claude-config') } },
    });
    assert.match(JSON.stringify(result.outputPayload), /This is the compact always-on guidance/);
  });

  it('claude-code: a session in a subdirectory counts the Git root\'s CLAUDE.md block, and stops at the Git root', async (t) => {
    const session = async (setup: (project: string) => string) => {
      const { home, project, baseDir } = fixture(t);
      const cwd = setup(project);
      const result = await dispatchHookEvent(sessionStart(cwd, { fromPlugin: true }), {
        baseDir, apiClient: offlineClient(), credentials: null, pluginLookup: { home, env: {} },
      });
      return JSON.stringify(result.outputPayload);
    };
    const guidance = /This is the compact always-on guidance/;
    // Claude Code loads the root's CLAUDE.md for a session in apps/web, so the plugin does not repeat it.
    assert.doesNotMatch(await session((project) => {
      fs.mkdirSync(path.join(project, '.git'), { recursive: true });
      write(path.join(project, 'CLAUDE.md'), managedBlock());
      fs.mkdirSync(path.join(project, 'apps', 'web'), { recursive: true });
      return path.join(project, 'apps', 'web');
    }), guidance);
    // A block above the Git root is not the project's: the guidance is still sent.
    assert.match(await session((project) => {
      write(path.join(project, 'CLAUDE.md'), managedBlock());
      const repo = path.join(project, 'repo');
      fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
      fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
      return path.join(repo, 'src');
    }), guidance);
    // A linked worktree nested in its main checkout loads the main checkout's CLAUDE.md too.
    const nestedWorktree = (project: string, gitdir: string) => {
      fs.mkdirSync(path.join(project, '.git', 'worktrees', 'x'), { recursive: true });
      write(path.join(project, 'CLAUDE.md'), managedBlock());
      const worktree = path.join(project, '.claude', 'worktrees', 'x');
      fs.mkdirSync(worktree, { recursive: true });
      write(path.join(worktree, '.git'), `gitdir: ${gitdir}\n`);
      return worktree;
    };
    assert.doesNotMatch(await session((project) => nestedWorktree(project, path.join(project, '.git', 'worktrees', 'x'))), guidance);
    // Any other gitdir pointer (here a submodule's) still ends the walk at its own root.
    assert.match(await session((project) => nestedWorktree(project, path.join(project, '.git', 'modules', 'x'))), guidance);
  });

  it('codex: a non-empty AGENTS.override.md replaces AGENTS.md, and a project AGENTS.md does not count', async (t) => {
    const override = await pluginContext(t, 'codex', ({ home }) => {
      write(path.join(home, '.codex', 'AGENTS.md'), managedBlock());
      write(path.join(home, '.codex', 'AGENTS.override.md'), 'Local override without Brain guidance\n');
    });
    assert.ok(override.context.startsWith(buildCompactInstructionBlock()));
    const emptyOverride = await pluginContext(t, 'codex', ({ home }) => {
      write(path.join(home, '.codex', 'AGENTS.md'), managedBlock());
      write(path.join(home, '.codex', 'AGENTS.override.md'), '  \n');
    });
    assert.ok(!emptyOverride.context.includes(buildCompactInstructionBlock()));
    const projectOnly = await pluginContext(t, 'codex', ({ project }) => write(path.join(project, 'AGENTS.md'), managedBlock()));
    assert.ok(projectOnly.context.startsWith(buildCompactInstructionBlock()));
  });

  it('recognizes only a complete managed block at this guidance version', () => {
    assert.equal(hasCurrentManagedBlock(managedBlock()), true);
    assert.equal(hasCurrentManagedBlock(managedBlock().replace(/\n/g, '\r\n')), true);
    assert.equal(hasCurrentManagedBlock(managedBlock('2026.10.04')), false);
    assert.equal(hasCurrentManagedBlock(`${MARKER_START}\nGuidance body without an end marker\n`), false);
    assert.equal(hasCurrentManagedBlock(`${MARKER_END}\n${MARKER_START}\n`), false);
    assert.equal(hasCurrentManagedBlock(`Quoted: ${MARKER_START} ${MARKER_END}`), false);
    assert.equal(hasCurrentManagedBlock(undefined), false);
  });

  it('fits both hosts\' 10,000 cap with the largest orientation packet, clipping only the packet', () => {
    const roots: string[] = [];
    const lookup = { home: fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-plugin-budget-')), env: {} };
    try {
      const bytes = (text: string) => Buffer.byteLength(text, 'utf8');
      assert.ok(PLUGIN_SESSION_START_MAX_BYTES < 10_000);
      // The largest compact block still leaves room for a whole ASCII packet.
      assert.ok(COMPACT_INSTRUCTION_BLOCK_MAX_BYTES + 2 + ORIENT_CONTEXT_MAX_CHARS <= PLUGIN_SESSION_START_MAX_BYTES);
      // A full ASCII packet (ORIENT_CONTEXT_MAX_CHARS) arrives whole.
      const ascii = formatOrientAdditionalContext({
        workspace: { id: workspaceId, name: 'w'.repeat(120) },
        recommendedNextActions: ['a', 'b', 'c'].map((letter) => ({ title: letter.repeat(300), mustSurfaceToUser: true })),
        rules: { items: ['r', 's', 't', 'u', 'v', 'x'].map((letter) => ({ body: letter.repeat(5_000) })) },
        authorization: { scopes: ['graph:read'] },
      });
      assert.ok(bytes(ascii) <= ORIENT_CONTEXT_MAX_CHARS);
      assert.match(ascii, /Rule preview \(incomplete\)/);
      const whole = pluginSessionStartContext(ascii, { host: 'codex', roots, lookup });
      assert.equal(whole, `${buildCompactInstructionBlock()}\n\n${ascii}`);
      assert.ok(bytes(whole) <= PLUGIN_SESSION_START_MAX_BYTES, `${bytes(whole)} bytes`);
      // Three-byte characters fill the same packet with three times the bytes; only the packet is clipped.
      const wide = '€'.repeat(ORIENT_CONTEXT_MAX_CHARS);
      const clipped = pluginSessionStartContext(wide, { host: 'claude-code', roots, lookup });
      assert.ok(clipped.startsWith(`${buildCompactInstructionBlock()}\n\n€`));
      assert.ok(clipped.endsWith('€…'));
      assert.ok(bytes(clipped) <= PLUGIN_SESSION_START_MAX_BYTES && bytes(clipped) > PLUGIN_SESSION_START_MAX_BYTES - 3);
      assert.ok(clipped.length <= 10_000);
    } finally {
      fs.rmSync(lookup.home, { recursive: true, force: true });
    }
    assert.equal(clipUtf8('short', 10), 'short');
    assert.equal(clipUtf8('a😀b', 6), 'a😀b');
    assert.equal(clipUtf8('a😀b', 5), 'a…');
    assert.equal(clipUtf8('😀😀', 7), '😀…');
  });
});

describe('plugin login command', () => {
  it('points at the vendored CLI entry next to the hook runtime, or falls back', (t) => {
    const { project } = fixture(t);
    const runtime = path.join(project, 'cli', 'runtime', 'index.js');
    fs.mkdirSync(path.dirname(runtime), { recursive: true });
    fs.writeFileSync(runtime, '');
    assert.equal(pluginLoginCommand(runtime), undefined);
    fs.writeFileSync(path.join(project, 'cli', 'index.js'), '');
    assert.equal(pluginLoginCommand(runtime), `node "${path.join(project, 'cli', 'index.js')}" login`);
    assert.equal(FROM_PLUGIN_ARG, '--from-plugin');
  });
});

describe('generated plugin hooks match what init writes', () => {
  const repositoryRoot = path.resolve(import.meta.dirname, '../../../..');
  type Handler = { type: string; command: string; timeout?: number };
  type Group = { matcher?: string; hooks: Handler[] };
  const pluginHooks = (host: 'claude-code' | 'codex'): Record<string, Group[]> =>
    JSON.parse(fs.readFileSync(path.join(repositoryRoot, 'integrations/brainmcp-plugin/plugins', host, 'brainmcp/hooks/hooks.json'), 'utf8')).hooks;
  /** Event -> [matcher, timeout] of the hooks init writes, without the managed command. */
  const shape = (hooks: Record<string, Group[]>) => Object.fromEntries(Object.entries(hooks).map(([event, groups]) => [
    event, groups.map((group) => [group.matcher, group.hooks.map((handler) => handler.timeout)]),
  ]));

  for (const host of ['claude-code', 'codex'] as const) {
    it(`${host}: same events, matchers, and timeouts as init, run from the plugin root`, { skip: MONOREPO_ONLY }, () => {
      const managed = (host === 'claude-code' ? upsertClaudeManagedHooks : upsertCodexManagedHooks)({}, '/runtime.mjs').hooks as Record<string, Group[]>;
      const plugin = pluginHooks(host);
      assert.deepEqual(shape(plugin), shape(managed));
      const root = host === 'claude-code' ? 'CLAUDE_PLUGIN_ROOT' : 'PLUGIN_ROOT';
      for (const [event, groups] of Object.entries(plugin)) {
        for (const handler of groups.flatMap((group) => group.hooks)) {
          assert.equal(handler.command, `node "\${${root}}/cli/dist/runtime/index.js" ${host} ${event} ${FROM_PLUGIN_ARG}`);
          // A host kill would drop the hook's answer; SessionStart has no timeout so a token refresh can finish.
          if (handler.timeout !== undefined) assert.ok(handler.timeout * 1000 > hookRuntimeDeadlineMs(event, host), `${host} ${event}`);
        }
      }
      assert.equal(plugin.SessionStart?.[0]?.hooks[0]?.timeout, undefined);
    });
  }
});

describe('hook runtime budgets', () => {
  it('derives the process deadline and the dispatch budget from the same argv host and event', () => {
    // Without a host argument both assume Claude Code, whose SessionEnd cap is the strictest,
    // even when the hook input names Codex.
    assert.deepEqual(hookRuntimeBudget(['', 'SessionEnd']), { deadlineMs: 1_200, timeoutMs: 700, maxTimeoutMs: 700 });
    assert.deepEqual(hookRuntimeBudget(['claude-code', 'SessionEnd']), hookRuntimeBudget(['', 'SessionEnd']));
    assert.deepEqual(hookRuntimeBudget(['codex', 'SessionEnd']), { deadlineMs: 2_500, timeoutMs: 2_000, maxTimeoutMs: 2_000 });
    assert.deepEqual(hookRuntimeBudget(['codex', 'SessionStart']), { deadlineMs: 8_500, timeoutMs: 4_000, maxTimeoutMs: 8_000 });
    // Without an event argument, the default event budget.
    assert.deepEqual(hookRuntimeBudget([]), { deadlineMs: 1_500, timeoutMs: 1_000, maxTimeoutMs: 1_000 });
    for (const args of [['codex', 'SessionEnd'], ['', 'SessionEnd'], ['vscode', 'SessionStart'], []]) {
      const budget = hookRuntimeBudget(args);
      assert.equal(budget.deadlineMs, hookRuntimeDeadlineMs(args[1], args[0] || 'claude-code'));
      assert.ok(budget.deadlineMs - budget.maxTimeoutMs >= 500, args.join(' '));
    }
  });
});
