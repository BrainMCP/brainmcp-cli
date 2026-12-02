import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { buildCompactInstructionBlock, GUIDANCE_VERSION, renderCursorMdc } from '@brainmcp/agent-config';
import { ApiClient } from '../lib/api-client.js';
import { MARKER_END, MARKER_START } from '../lib/config.js';
import { MemoryCredentialStore } from '../lib/credentials.js';
import type { HookEvent } from '../lib/cli-contracts.js';
import { CURSOR_PLUGIN_HOOK_EVENTS, detectCursorPlugin, pluginRunsAllHooks } from '../lib/host-plugins.js';
import { PROJECT_HOOK_RUNTIME, upsertCursorManagedHooks } from '../hooks/managed-hooks.js';
import {
  dispatchHookEvent,
  managedHookYieldsToPlugin,
  pluginHookYieldsToManaged,
  pluginSessionStartFailureOutput,
} from './hook-dispatcher.js';
import { FROM_PLUGIN_ARG, hookCursorPluginRoot, hookProjectDirFallback, normalizeHookInput } from './index.js';
import { CURSOR_PLUGIN_YIELD_CAPABILITY, getRuntimeShimPath, renderRuntimeShim, runtimeFileYieldsToCursorPlugin } from './installer.js';
import { loadMostRecentSessionLedger } from './session.js';
import { companionOrientationFailedMessage, loginOrientationMessage } from './orient.js';
import { cursorPluginRuleCurrent, cursorPluginRuleState, cursorSurface, pluginGuidanceAlreadyLoaded, type CursorSurface } from './plugin-guidance.js';

/**
 * Cursor plugin behavior from spike S1 (2026-11-30, Cursor IDE 3.32.10 and CLI
 * 2026.11.22): local plugins load from `~/.cursor/plugins/local`, plugin hooks
 * start in the plugin's own folder, the IDE loads the plugin's rule and the CLI
 * does not.
 */

function fixture(t: TestContext): { home: string; project: string; baseDir: string; pluginDir: string } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-cursor-plugin-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  const baseDir = path.join(root, 'brainmcp');
  const pluginDir = path.join(home, '.cursor', 'plugins', 'local', 'brainmcp');
  for (const dir of [home, project, baseDir]) fs.mkdirSync(dir, { recursive: true });
  return { home, project, baseDir, pluginDir };
}

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** The generated plugin's rule (`renderCursorMdc`), at another guidance version when `version` is given. */
const pluginRule = (version?: string) => `${renderCursorMdc().replace(`Guidance version: ${GUIDANCE_VERSION}`, `Guidance version: ${version ?? GUIDANCE_VERSION}`)}\n`;

/** A local copy of the Cursor plugin, with hooks for `hookEvents` (none: the 0.1.50 bundle). */
function installLocalCursorPlugin(home: string, hookEvents: string[] = []): void {
  const dir = path.join(home, '.cursor', 'plugins', 'local', 'brainmcp');
  write(path.join(dir, '.cursor-plugin', 'plugin.json'), JSON.stringify({ name: 'brainmcp', version: '0.1.51', rules: './rules/' }));
  write(path.join(dir, 'rules', 'brainmcp-workspace.mdc'), pluginRule());
  if (hookEvents.length > 0) {
    write(path.join(dir, 'hooks', 'hooks.json'), JSON.stringify({
      version: 1,
      hooks: Object.fromEntries(hookEvents.map((event) => [event, [{ command: `node ./cli/dist/runtime/index.js cursor ${event} ${FROM_PLUGIN_ARG}` }]])),
    }));
  }
}

const managedRule = (version = GUIDANCE_VERSION, alwaysApply = true) =>
  `---\ndescription: brain\nalwaysApply: ${alwaysApply}\n---\n\n${MARKER_START.replace(GUIDANCE_VERSION, version)}\nGuidance body\n${MARKER_END}\n`;
const managedBlock = `# Agents\n\n${MARKER_START}\nGuidance body\n${MARKER_END}\n`;

function offlineClient(): ApiClient {
  return new ApiClient({
    store: new MemoryCredentialStore(),
    fetchFn: async () => { throw new Error('unexpected network'); },
    apiUrl: 'https://fixture.invalid',
  });
}

function cursorSessionStart(roots: string[], extra: Partial<HookEvent> = {}): HookEvent {
  return { client: 'cursor', event: 'sessionStart', sessionKey: 'cursor-conversation', workspaceRoots: roots, ...extra };
}

describe('Cursor surface', () => {
  it('tells the IDE from the CLI by the signals S1 saw, and calls anything else unknown', () => {
    assert.equal(cursorSurface('3.32.10', {}), 'ide');
    assert.equal(cursorSurface('2026.11.22-e9042b2', {}), 'cli');
    // CURSOR_INVOKED_AS appeared only in the CLI.
    assert.equal(cursorSurface('3.32.10', { CURSOR_INVOKED_AS: 'agent' }), 'cli');
    assert.equal(cursorSurface(undefined, { CURSOR_INVOKED_AS: 'agent' }), 'cli');
    for (const version of [undefined, '', 'nightly', '500.1.0', 42]) assert.equal(cursorSurface(version, {}), 'unknown');
  });
});

describe('Cursor project folder', () => {
  it('reads CURSOR_PROJECT_DIR for Cursor, never the working directory (the plugin folder there)', () => {
    assert.equal(hookProjectDirFallback('cursor', { CURSOR_PROJECT_DIR: '/work/app' }), '/work/app');
    assert.equal(hookProjectDirFallback('cursor', { CURSOR_PROJECT_DIR: '  ' }), undefined);
    assert.equal(hookProjectDirFallback('cursor', {}), undefined);
    // Claude Code and Codex start hooks in the project, as before.
    assert.equal(hookProjectDirFallback('claude-code', { CURSOR_PROJECT_DIR: '/work/app' }), process.cwd());
    assert.equal(hookProjectDirFallback('codex', {}), process.cwd());
  });
});

describe("init's Cursor hooks yield to a local Cursor plugin", () => {
  it('only for the events the plugin ships hooks for', (t) => {
    const { home, project } = fixture(t);
    const lookup = { home, env: {} };
    const event = (name: string, extra: Partial<HookEvent> = {}) =>
      ({ client: 'cursor' as const, event: name, workspaceRoots: [project], ...extra });
    assert.equal(managedHookYieldsToPlugin(event('sessionStart'), lookup), false);
    // The 0.1.50 bundle ships no hooks, so init's keep running.
    installLocalCursorPlugin(home);
    assert.equal(managedHookYieldsToPlugin(event('sessionStart'), lookup), false);
    installLocalCursorPlugin(home, ['sessionStart', 'postToolUse', 'sessionEnd']);
    assert.equal(managedHookYieldsToPlugin(event('sessionStart'), lookup), true);
    assert.equal(managedHookYieldsToPlugin(event('postToolUse'), lookup), true);
    assert.equal(managedHookYieldsToPlugin(event('afterAgentResponse'), lookup), false);
    assert.equal(managedHookYieldsToPlugin(event('beforeSubmitPrompt'), lookup), false);
    // Workspace roots do not matter: a local plugin loads in every window.
    assert.equal(managedHookYieldsToPlugin(event('sessionStart', { workspaceRoots: [] }), lookup), true);
    // The plugin's own hooks never yield.
    assert.equal(managedHookYieldsToPlugin(event('sessionStart', { fromPlugin: true }), lookup), false);
  });

  it('ignores a marketplace cache, which is no proof of an enabled install', (t) => {
    const { home, project } = fixture(t);
    const cached = path.join(home, '.cursor', 'plugins', 'cache', 'cursor-public', 'brainmcp', 'abc123');
    write(path.join(cached, '.cursor-plugin', 'plugin.json'), JSON.stringify({ name: 'brainmcp' }));
    write(path.join(cached, 'hooks', 'hooks.json'), JSON.stringify({ version: 1, hooks: { sessionStart: [{ command: 'x' }] } }));
    assert.equal(managedHookYieldsToPlugin({ client: 'cursor', event: 'sessionStart', workspaceRoots: [project] }, { home, env: {} }), false);
  });

  it("stands aside without output, leaving only a runtime log line, while the plugin's hook runs", async (t) => {
    const { home, project, baseDir } = fixture(t);
    installLocalCursorPlugin(home, ['sessionStart']);
    const result = await dispatchHookEvent(cursorSessionStart([project]), {
      baseDir, apiClient: offlineClient(), credentials: null, pluginLookup: { home, env: {} },
    });
    assert.deepEqual(result, { handled: true, emptyFallback: false, outputPayload: {} });
    // No ledger or other state: only the line that says which Brain hook stood aside (plan row D7).
    assert.deepEqual(fs.readdirSync(baseDir), ['logs']);
    const log = fs.readdirSync(baseDir, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('runtime.log'))
      .map((file) => fs.readFileSync(path.join(baseDir, file), 'utf8')).join('');
    assert.equal(log.match(/managed_hook_yielded_to_plugin/g)?.length, 1);
  });
});

describe('Cursor plugin sessionStart guidance', () => {
  /** The plugin's sessionStart context; the running plugin is the local copy in the fixture home. */
  async function context(
    t: TestContext,
    surface: CursorSurface | undefined,
    setup: (paths: { home: string; project: string; pluginDir: string }) => void = () => undefined,
    extra: Partial<HookEvent> = { fromPlugin: true },
    pluginRoot: 'plugin' | 'none' = 'plugin',
  ): Promise<string | undefined> {
    const { home, project, baseDir, pluginDir } = fixture(t);
    installLocalCursorPlugin(home);
    setup({ home, project, pluginDir });
    const result = await dispatchHookEvent(cursorSessionStart([project], extra), {
      baseDir, apiClient: offlineClient(), credentials: null, pluginLookup: { home, env: {} }, cursorSurface: surface,
      cursorPluginRoot: pluginRoot === 'plugin' ? pluginDir : undefined,
    });
    const payload = result.outputPayload as { additional_context?: string };
    assert.deepEqual(Object.keys(payload), ['additional_context']);
    return payload.additional_context;
  }
  const withGuidance = `${buildCompactInstructionBlock()}\n\n${loginOrientationMessage()}`;
  const pluginRuleFile = (pluginDir: string) => path.join(pluginDir, 'rules', 'brainmcp-workspace.mdc');

  it("IDE: sends no compact block, because the IDE loads the plugin's current rule", async (t) => {
    assert.equal(await context(t, 'ide'), loginOrientationMessage());
    // A plugin updated past this runtime ships newer guidance, which counts as current.
    assert.equal(await context(t, 'ide', ({ pluginDir }) => write(pluginRuleFile(pluginDir), pluginRule('2099.01.01'))), loginOrientationMessage());
  });

  it("IDE: sends the block when the plugin's rule is older, missing or cannot be found", async (t) => {
    assert.equal(await context(t, 'ide', ({ pluginDir }) => write(pluginRuleFile(pluginDir), pluginRule('2026.10.04'))), withGuidance);
    assert.equal(await context(t, 'ide', ({ pluginDir }) => fs.rmSync(pluginRuleFile(pluginDir))), withGuidance);
    // Without CURSOR_PLUGIN_ROOT the running plugin's rule cannot be checked.
    assert.equal(await context(t, 'ide', undefined, undefined, 'none'), withGuidance);
  });

  it("IDE: init's current user rule, which it keeps beside an older plugin rule, counts", async (t) => {
    const userRule = ({ home }: { home: string }) => write(path.join(home, '.cursor', 'rules', 'brainmcp-workspace.mdc'), managedRule());
    assert.equal(await context(t, 'ide', (paths) => {
      write(pluginRuleFile(paths.pluginDir), pluginRule('2026.10.04'));
      userRule(paths);
    }), loginOrientationMessage());
    assert.equal(await context(t, 'ide', userRule, undefined, 'none'), loginOrientationMessage());
    assert.equal(await context(t, 'ide', ({ home }) =>
      write(path.join(home, '.cursor', 'rules', 'brainmcp-workspace.mdc'), managedRule('2026.10.04')), undefined, 'none'), withGuidance);
  });

  it('CLI or an unknown surface: sends the compact block, which no rule supplies there', async (t) => {
    assert.equal(await context(t, 'cli'), withGuidance);
    assert.equal(await context(t, 'unknown'), withGuidance);
    assert.equal(await context(t, undefined), withGuidance);
  });

  it("CLI: init's user rule does not count, because the CLI does not load ~/.cursor/rules", async (t) => {
    assert.equal(await context(t, 'cli', ({ home }) => write(path.join(home, '.cursor', 'rules', 'brainmcp-workspace.mdc'), managedRule())), withGuidance);
  });

  it("CLI: a project rule or AGENTS.md holding init's current block counts", async (t) => {
    const rule = ({ project }: { project: string }) => write(path.join(project, '.cursor', 'rules', 'brainmcp-workspace.mdc'), managedRule());
    assert.equal(await context(t, 'cli', rule), loginOrientationMessage());
    assert.equal(await context(t, 'unknown', rule), loginOrientationMessage());
    assert.equal(await context(t, 'cli', ({ project }) => write(path.join(project, 'AGENTS.md'), managedBlock)), loginOrientationMessage());
  });

  it('CLI: an older block, or a rule that is not always applied, does not count', async (t) => {
    assert.equal(await context(t, 'cli', ({ project }) =>
      write(path.join(project, '.cursor', 'rules', 'brainmcp-workspace.mdc'), managedRule('2026.10.04'))), withGuidance);
    assert.equal(await context(t, 'cli', ({ project }) =>
      write(path.join(project, '.cursor', 'rules', 'brainmcp-workspace.mdc'), managedRule(GUIDANCE_VERSION, false))), withGuidance);
  });

  it("needs the guidance at every workspace root, and with no root only the IDE's rules count", (t) => {
    const { project, home, pluginDir } = fixture(t);
    installLocalCursorPlugin(home);
    const other = path.join(path.dirname(project), 'other');
    fs.mkdirSync(other);
    write(path.join(project, 'AGENTS.md'), managedBlock);
    const loaded = (roots: string[], surface: CursorSurface) =>
      pluginGuidanceAlreadyLoaded({ host: 'cursor', roots, lookup: { home, env: {} }, cursorSurface: surface, cursorPluginRoot: pluginDir });
    assert.equal(loaded([project], 'cli'), true);
    assert.equal(loaded([project, other], 'cli'), false);
    assert.equal(loaded([], 'cli'), false);
    assert.equal(loaded([], 'ide'), true);
  });

  it("finds the plugin's rule where its manifest puts it, and only inside the plugin", (t) => {
    const { home, pluginDir } = fixture(t);
    installLocalCursorPlugin(home);
    const manifest = path.join(pluginDir, '.cursor-plugin', 'plugin.json');
    assert.equal(cursorPluginRuleCurrent(pluginDir), true);
    assert.equal(cursorPluginRuleCurrent(undefined), false);
    // Versions compare by their dated parts: newer counts, older is named, and anything else is unrecognized.
    const rule = path.join(pluginDir, 'rules', 'brainmcp-workspace.mdc');
    for (const [version, state] of [
      ['2099.01.01', { status: 'current' }],
      [`${GUIDANCE_VERSION}.1`, { status: 'current' }],
      ['2026.9.30', { status: 'older', version: '2026.9.30' }],
      ['2026.10.04', { status: 'older', version: '2026.10.04' }],
      ['nightly', { status: 'unrecognized' }],
    ] as const) {
      write(rule, pluginRule(version));
      assert.deepEqual(cursorPluginRuleState(pluginDir), state, version);
    }
    fs.rmSync(rule);
    assert.deepEqual(cursorPluginRuleState(pluginDir), { status: 'missing' });
    assert.deepEqual(cursorPluginRuleState(undefined), { status: 'missing' });
    write(rule, pluginRule());
    // The generated rule as the plugin ships it, and one that is not always applied.
    write(path.join(pluginDir, 'rules', 'brainmcp-workspace.mdc'), renderCursorMdc());
    assert.equal(cursorPluginRuleCurrent(pluginDir), true);
    write(path.join(pluginDir, 'rules', 'brainmcp-workspace.mdc'), renderCursorMdc({ alwaysApply: false }));
    assert.equal(cursorPluginRuleCurrent(pluginDir), false);
    // A list of rule folders, a rule file named directly, and the default folder.
    write(path.join(pluginDir, 'cursor-rules', 'brainmcp-workspace.mdc'), pluginRule());
    write(manifest, JSON.stringify({ name: 'brainmcp', rules: ['./rules/', './cursor-rules'] }));
    assert.equal(cursorPluginRuleCurrent(pluginDir), true);
    write(manifest, JSON.stringify({ name: 'brainmcp', rules: './cursor-rules/brainmcp-workspace.mdc' }));
    assert.equal(cursorPluginRuleCurrent(pluginDir), true);
    write(manifest, JSON.stringify({ name: 'brainmcp' }));
    assert.equal(cursorPluginRuleCurrent(pluginDir), false);
    // A path that leaves the plugin folder does not count.
    write(path.join(home, 'elsewhere', 'brainmcp-workspace.mdc'), pluginRule());
    write(manifest, JSON.stringify({ name: 'brainmcp', rules: '../../../../elsewhere' }));
    assert.equal(cursorPluginRuleCurrent(pluginDir), false);
  });

  it('takes the running plugin folder from CURSOR_PLUGIN_ROOT, for a Cursor plugin hook only', () => {
    assert.equal(hookCursorPluginRoot('cursor', true, { CURSOR_PLUGIN_ROOT: '/plugins/brainmcp' }), '/plugins/brainmcp');
    assert.equal(hookCursorPluginRoot('cursor', true, { CURSOR_PLUGIN_ROOT: ' ' }), undefined);
    assert.equal(hookCursorPluginRoot('cursor', false, { CURSOR_PLUGIN_ROOT: '/plugins/brainmcp' }), undefined);
    assert.equal(hookCursorPluginRoot('claude-code', true, { CURSOR_PLUGIN_ROOT: '/plugins/brainmcp' }), undefined);
  });

  it("leaves init's own Cursor hook output unchanged", async (t) => {
    for (const surface of ['ide', 'cli'] as const) {
      assert.equal(await context(t, surface, undefined, {}), loginOrientationMessage());
    }
  });
});

/** The shim `init` wrote through 0.1.50: today's without the capability line. */
const shimThrough0150 = renderRuntimeShim('0.1.50').split('\n').filter((line) => !line.includes(CURSOR_PLUGIN_YIELD_CAPABILITY)).join('\n');

/**
 * `init --client cursor` hooks in `file`, with the runtime shim they run in
 * place unless `shim` is false (`'0.1.50'`: the shim an init through 0.1.50 wrote).
 */
function writeInitHooks(file: string, baseDir: string, options: { shim?: boolean | '0.1.50'; project?: boolean; drop?: string[] } = {}): void {
  const shimPath = getRuntimeShimPath(baseDir);
  if (options.shim !== false) write(shimPath, options.shim === '0.1.50' ? shimThrough0150 : renderRuntimeShim('0.1.51'));
  const json = upsertCursorManagedHooks({}, options.project ? PROJECT_HOOK_RUNTIME : shimPath) as { hooks: Record<string, unknown> };
  for (const event of options.drop ?? []) delete json.hooks[event];
  write(file, `// written by init\n${JSON.stringify(json, null, 2)}\n`);
}

describe('a Cursor plugin hook stands aside for init (owner decision 2026-11-30, option B)', () => {
  const pluginEvent = (event: string, roots: string[], extra: Partial<HookEvent> = {}) =>
    ({ client: 'cursor' as const, event, workspaceRoots: roots, fromPlugin: true, ...extra });

  it("yields where init's hook for the event is in place and runs", (t) => {
    const { home, project, baseDir } = fixture(t);
    const input = { lookup: { home, env: {} }, brainHome: baseDir };
    const userHooks = path.join(home, '.cursor', 'hooks.json');
    assert.equal(pluginHookYieldsToManaged(pluginEvent('sessionStart', [project]), input), false);
    // init's hooks without the runtime shim they run would answer nothing, so the plugin keeps running.
    writeInitHooks(userHooks, baseDir, { shim: false, drop: ['preCompact'] });
    assert.equal(pluginHookYieldsToManaged(pluginEvent('sessionStart', [project]), input), false);
    writeInitHooks(userHooks, baseDir, { drop: ['preCompact'] });
    for (const event of CURSOR_PLUGIN_HOOK_EVENTS.filter((name) => name !== 'preCompact')) {
      assert.equal(pluginHookYieldsToManaged(pluginEvent(event, [project]), input), true, event);
    }
    assert.equal(pluginHookYieldsToManaged(pluginEvent('preCompact', [project]), input), false);
    // Only a Cursor plugin's own hooks yield this way.
    assert.equal(pluginHookYieldsToManaged(pluginEvent('sessionStart', [project], { fromPlugin: false }), input), false);
    assert.equal(pluginHookYieldsToManaged({ client: 'claude-code', event: 'SessionStart', cwd: project, fromPlugin: true }, input), false);
  });

  it('checks the runtime file each init hook starts, wherever init put it', (t) => {
    const { home, project, baseDir } = fixture(t);
    const yields = () => pluginHookYieldsToManaged(pluginEvent('sessionStart', [project]), { lookup: { home, env: {} }, brainHome: baseDir });
    const userHooks = path.join(home, '.cursor', 'hooks.json');
    // init ran under another BRAINMCP_HOME (with a space and an apostrophe, so the path is quoted).
    const otherShim = getRuntimeShimPath(path.join(path.dirname(baseDir), "other brain's home"));
    write(userHooks, JSON.stringify(upsertCursorManagedHooks({}, otherShim)));
    assert.match(fs.readFileSync(userHooks, 'utf8'), /'\\\\''/);
    assert.equal(yields(), false);
    write(otherShim, '// shim');
    assert.equal(yields(), true);
    // A runtime in this Brain home does not stand in for the one the hook names.
    fs.rmSync(otherShim);
    write(getRuntimeShimPath(baseDir), '// shim');
    assert.equal(yields(), false);
    // Windows commands double-quote the path.
    write(otherShim, '// shim');
    write(userHooks, JSON.stringify({ version: 1, hooks: { sessionStart: [{ command: `node "${otherShim}" cursor sessionStart --managed-tag=brainmcp:managed:hook:v1` }] } }));
    assert.equal(yields(), true);
    // A hook that is not init's never counts.
    write(userHooks, JSON.stringify({ version: 1, hooks: { sessionStart: [{ command: `node "${otherShim}" cursor sessionStart` }] } }));
    assert.equal(yields(), false);
  });

  it("counts init's project hooks at a workspace root, and ignores an unreadable file", (t) => {
    const { home, project, baseDir } = fixture(t);
    const input = { lookup: { home, env: {} }, brainHome: baseDir };
    const other = path.join(path.dirname(project), 'other');
    fs.mkdirSync(other);
    writeInitHooks(path.join(project, '.cursor', 'hooks.json'), baseDir, { project: true });
    assert.equal(pluginHookYieldsToManaged(pluginEvent('postToolUse', [project]), input), true);
    assert.equal(pluginHookYieldsToManaged(pluginEvent('postToolUse', [other]), input), false);
    assert.equal(pluginHookYieldsToManaged(pluginEvent('postToolUse', [other, project]), input), true);
    write(path.join(home, '.cursor', 'hooks.json'), '{ not json');
    assert.equal(pluginHookYieldsToManaged(pluginEvent('postToolUse', [other]), input), false);
  });

  it('runs exactly one Brain hook per event, whichever side is installed', (t) => {
    const { home, project, baseDir } = fixture(t);
    const lookup = { home, env: {} };
    const runs = () => {
      const initRuns = !managedHookYieldsToPlugin({ client: 'cursor', event: 'sessionStart', workspaceRoots: [project] }, lookup);
      const pluginRuns = !pluginHookYieldsToManaged(pluginEvent('sessionStart', [project]), { lookup, brainHome: baseDir });
      return { initRuns, pluginRuns };
    };
    writeInitHooks(path.join(home, '.cursor', 'hooks.json'), baseDir);
    // A marketplace install (not detected): init's hook runs and the plugin's stands aside.
    assert.deepEqual(runs(), { initRuns: true, pluginRuns: false });
    // A local install with the hook: the plugin's runs and init's stands aside.
    installLocalCursorPlugin(home, ['sessionStart']);
    assert.deepEqual(runs(), { initRuns: false, pluginRuns: true });
    // init's runtime through 0.1.50 never stands aside for a local plugin, so the plugin's hook does.
    writeInitHooks(path.join(home, '.cursor', 'hooks.json'), baseDir, { shim: '0.1.50' });
    assert.equal(runs().pluginRuns, false);
    // Once init has run again, its shim says its runtime stands aside, and the plugin's hook runs.
    writeInitHooks(path.join(home, '.cursor', 'hooks.json'), baseDir);
    assert.equal(runs().pluginRuns, true);
    // No init hooks: the plugin runs.
    fs.rmSync(path.join(home, '.cursor', 'hooks.json'));
    assert.equal(runs().pluginRuns, true);
  });

  it("reads whether init's runtime stands aside from its shim, not its version", (t) => {
    const { baseDir } = fixture(t);
    const shim = getRuntimeShimPath(baseDir);
    assert.equal(runtimeFileYieldsToCursorPlugin(shim), false);
    write(shim, renderRuntimeShim('0.1.50'));
    assert.equal(runtimeFileYieldsToCursorPlugin(shim), true);
    write(shim, shimThrough0150);
    assert.equal(runtimeFileYieldsToCursorPlugin(shim), false);
    // The capability line alone, outside a shim, does not count, nor does a bundle that a hook names directly.
    write(shim, `// ${CURSOR_PLUGIN_YIELD_CAPABILITY}\n`);
    assert.equal(runtimeFileYieldsToCursorPlugin(shim), false);
    write(shim, `${renderRuntimeShim('0.1.51')}${'// bundle\n'.repeat(4000)}`);
    assert.equal(runtimeFileYieldsToCursorPlugin(shim), false);
  });

  it("sends only the guidance no rule supplies, and leaves orientation and capture to init's hook", async (t) => {
    const { home, project, baseDir } = fixture(t);
    writeInitHooks(path.join(home, '.cursor', 'hooks.json'), baseDir);
    // A Marketplace copy (not detected) with a current rule.
    const marketplaceDir = path.join(home, '.cursor', 'plugins', 'cache', 'cursor-public', 'brainmcp', 'abc123');
    write(path.join(marketplaceDir, '.cursor-plugin', 'plugin.json'), JSON.stringify({ name: 'brainmcp', rules: './rules/' }));
    write(path.join(marketplaceDir, 'rules', 'brainmcp-workspace.mdc'), pluginRule());
    const dispatch = (event: HookEvent, surface: CursorSurface) => dispatchHookEvent(event, {
      baseDir, apiClient: offlineClient(), credentials: null, pluginLookup: { home, env: {} }, cursorSurface: surface,
      cursorPluginRoot: marketplaceDir,
    });
    const start = cursorSessionStart([project], { fromPlugin: true });
    assert.deepEqual((await dispatch(start, 'cli')).outputPayload, { additional_context: buildCompactInstructionBlock() });
    assert.deepEqual((await dispatch(start, 'unknown')).outputPayload, { additional_context: buildCompactInstructionBlock() });
    assert.deepEqual((await dispatch(start, 'ide')).outputPayload, {});
    write(path.join(project, 'AGENTS.md'), managedBlock);
    assert.deepEqual((await dispatch(start, 'cli')).outputPayload, {});
    const tool = { client: 'cursor' as const, event: 'postToolUse', sessionKey: 'c1', workspaceRoots: [project], fromPlugin: true, toolName: 'Write' };
    assert.deepEqual(await dispatch(tool, 'cli'), { handled: true, emptyFallback: false, outputPayload: {} });
    // No session ledger: init's hook records the session.
    assert.equal(loadMostRecentSessionLedger(baseDir), null);
    const log = fs.readdirSync(baseDir, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('runtime.log'))
      .map((file) => fs.readFileSync(path.join(baseDir, file), 'utf8')).join('');
    assert.equal(log.match(/plugin_hook_yielded_to_init/g)?.length, 5);
  });
});

describe('Cursor plugin hook runtime', () => {
  const runtimeUrl = new URL('./index.ts', import.meta.url).href;

  /**
   * Runs the hook runtime with stdin left open while the outer deadline fires at
   * once under mocked timers, so dispatch never starts and no credential store is
   * opened (on macOS that would query the real keychain).
   */
  async function runRuntime(args: string[], options: { cwd: string; env: Record<string, string> }): Promise<Record<string, unknown>> {
    const entry = `
      import { mock } from 'node:test';
      import { hookRuntimeBudget, runHookRuntimeCli } from ${JSON.stringify(runtimeUrl)};
      const args = process.argv.slice(1);
      mock.timers.enable({ apis: ['setTimeout'] });
      const running = runHookRuntimeCli(args);
      mock.timers.tick(hookRuntimeBudget(args).deadlineMs);
      await running;
    `;
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.CURSOR_PROJECT_DIR;
    delete env.CURSOR_INVOKED_AS;
    delete env.CURSOR_PLUGIN_ROOT;
    Object.assign(env, options.env);
    const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), '--input-type=module', '-e', entry, '--', ...args], {
      cwd: options.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], timeout: 10_000,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    const [code, signal] = await once(child, 'close');
    assert.equal(code, 0, `${signal ?? ''} ${stderr}`);
    return JSON.parse(stdout) as Record<string, unknown>;
  }

  function setup(t: TestContext) {
    const paths = fixture(t);
    installLocalCursorPlugin(paths.home, ['sessionStart']);
    // A project whose rule carries init's current block, which both Cursor surfaces load.
    write(path.join(paths.project, '.cursor', 'rules', 'brainmcp-workspace.mdc'), managedRule());
    const env = { HOME: paths.home, USERPROFILE: paths.home, BRAINMCP_HOME: paths.baseDir };
    return { ...paths, env };
  }

  it('at the outer deadline, finds the project from CURSOR_PROJECT_DIR and not from the plugin folder it runs in', async (t) => {
    const { pluginDir, project, env } = setup(t);
    const args = ['cursor', 'sessionStart', FROM_PLUGIN_ARG];
    const inProject = await runRuntime(args, { cwd: pluginDir, env: { ...env, CURSOR_PROJECT_DIR: project } });
    assert.deepEqual(inProject, { additional_context: companionOrientationFailedMessage(['timeout']) });
    // Without CURSOR_PROJECT_DIR there is no project, even when the hook runs inside one.
    const noProject = await runRuntime(args, { cwd: project, env });
    const withBlock = { additional_context: `${buildCompactInstructionBlock()}\n\n${companionOrientationFailedMessage(['timeout'])}` };
    assert.deepEqual(noProject, withBlock);
    // CURSOR_INVOKED_AS marks the CLI, which loads no rule but the project's.
    assert.deepEqual(await runRuntime(args, { cwd: pluginDir, env: { ...env, CURSOR_INVOKED_AS: 'agent' } }), withBlock);
    // init's own Cursor hook sends nothing on a timeout: its guidance is in its rule.
    assert.deepEqual(await runRuntime(['cursor', 'sessionStart'], { cwd: project, env: { ...env, CURSOR_PROJECT_DIR: project } }), {});
  });

  it("at a deadline after the input was read, checks the running plugin's rule in the IDE", (t) => {
    const { home, project, pluginDir } = fixture(t);
    installLocalCursorPlugin(home);
    const event = cursorSessionStart([project], { fromPlugin: true });
    const note = companionOrientationFailedMessage(['timeout']);
    const output = (cursorPluginRoot?: string) =>
      pluginSessionStartFailureOutput(event, 'timeout', { lookup: { home, env: {} }, cursorSurface: 'ide', cursorPluginRoot });
    assert.deepEqual(output(pluginDir), { additional_context: note });
    assert.deepEqual(output(), { additional_context: `${buildCompactInstructionBlock()}\n\n${note}` });
  });

  it("at the outer deadline, a plugin standing aside for init's hook sends only the guidance, with no failure note", async (t) => {
    const { pluginDir, home, baseDir, env } = setup(t);
    // A marketplace install: the local copy setup() made is removed, so init's hooks decide.
    fs.rmSync(pluginDir, { recursive: true });
    fs.mkdirSync(pluginDir, { recursive: true });
    writeInitHooks(path.join(home, '.cursor', 'hooks.json'), baseDir);
    const output = await runRuntime(['cursor', 'sessionStart', FROM_PLUGIN_ARG], { cwd: pluginDir, env });
    assert.deepEqual(output, { additional_context: buildCompactInstructionBlock() });
  });

});

describe('Cursor hook input', () => {
  const options = { fromPlugin: true, nudgeLedger: false };

  it('takes the project from CURSOR_PROJECT_DIR only when the input names no root, and names the surface', () => {
    const env = { CURSOR_PROJECT_DIR: '/work/app' };
    const empty = normalizeHookInput('cursor', { conversation_id: 'c1', cursor_version: '2026.11.22-e9042b2', workspace_roots: [] }, 'sessionStart', { ...options, env });
    assert.deepEqual(empty.event.workspaceRoots, ['/work/app']);
    assert.equal(empty.event.fromPlugin, true);
    assert.equal(empty.cursorSurface, 'cli');
    const named = normalizeHookInput('cursor', { conversation_id: 'c1', cursor_version: '3.32.10', workspace_roots: ['/work/other'] }, 'sessionStart', { ...options, env });
    assert.deepEqual(named.event.workspaceRoots, ['/work/other']);
    assert.equal(named.cursorSurface, 'ide');
    const none = normalizeHookInput('cursor', { conversation_id: 'c1' }, 'postToolUse', { ...options, env: {} });
    assert.equal(none.event.workspaceRoots, undefined);
    assert.equal(none.cursorSurface, 'unknown');
  });

  it('leaves Claude Code and Codex input as it was', () => {
    for (const host of ['claude-code', 'codex']) {
      const result = normalizeHookInput(host, { session_id: 's1', cwd: '/work/app' }, 'SessionStart', { ...options, env: { CURSOR_PROJECT_DIR: '/elsewhere' } });
      assert.equal(result.cursorSurface, undefined);
      assert.equal(result.event.cwd, '/work/app');
      assert.equal(result.event.workspaceRoots, undefined);
    }
  });
});

/**
 * The generated hooked Cursor plugin: the held candidate beside the published
 * tree while its hooks are held (PLG-721, PLG-753), then the published one. It
 * lives outside packages/cli, so the public CLI source mirror skips this.
 */
const INTEGRATIONS = path.resolve(import.meta.dirname, '../../../../integrations');
const GENERATED_CURSOR_PLUGIN = [
  path.join(INTEGRATIONS, 'cursor-hooked-candidate', 'brainmcp'),
  path.join(INTEGRATIONS, 'brainmcp-plugin', 'plugins', 'cursor', 'brainmcp'),
].find((dir) => fs.existsSync(path.join(dir, 'hooks', 'hooks.json')));
const MONOREPO_ONLY = GENERATED_CURSOR_PLUGIN ? false : 'reads the generated plugin, which only the brainMCP monorepo has';

describe('the generated Cursor plugin (PLG-721)', () => {
  it('is a local install whose hooks cover every init event and whose rule is current', { skip: MONOREPO_ONLY }, (t) => {
    const { home, pluginDir } = fixture(t);
    fs.cpSync(GENERATED_CURSOR_PLUGIN!, pluginDir, { recursive: true });
    const install = detectCursorPlugin({ home }).active;
    assert.ok(install);
    assert.deepEqual(install.hookEvents, [...CURSOR_PLUGIN_HOOK_EVENTS].sort());
    // So user-scope init drops its own hooks beside it, and its own rule while no workspace is bound.
    assert.equal(pluginRunsAllHooks('cursor', install), true);
    assert.equal(cursorPluginRuleCurrent(pluginDir), true);
    const hooks = JSON.parse(fs.readFileSync(path.join(pluginDir, 'hooks', 'hooks.json'), 'utf8')) as { hooks: Record<string, Array<{ command: string }>> };
    for (const event of CURSOR_PLUGIN_HOOK_EVENTS) {
      assert.equal(hooks.hooks[event]?.[0]?.command, `node "\${CURSOR_PLUGIN_ROOT}/cli/dist/runtime/index.js" cursor ${event} ${FROM_PLUGIN_ARG}`, event);
    }
  });
});
