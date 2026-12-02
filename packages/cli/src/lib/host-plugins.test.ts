import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import {
  claudeConfigDir,
  codexHomeDir,
  CURSOR_PLUGIN_HOOK_EVENTS,
  detectClaudeCodePlugin,
  detectCodexPlugin,
  detectCursorPlugin,
  codexHookEventLabel,
  codexManagedHookTrust,
  describePluginInstall,
  readCodexHookStates,
  pluginReplacingInit,
  pluginRunsAllHooks,
  pluginRunsHook,
} from './host-plugins.js';
import { upsertCursorManagedHooks } from '../hooks/managed-hooks.js';

function fixture(t: TestContext): { home: string; project: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-host-plugins-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  return { home, project };
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

/** The shape `claude plugin install` wrote on Claude Code 2.1.295 (captured 2026-10-13). */
function installClaude(home: string, records: Array<Record<string, unknown>>, pluginId = 'brainmcp@brainmcp'): void {
  writeJson(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), {
    version: 2,
    plugins: { [pluginId]: records },
  });
}

describe('Claude Code plugin detection', () => {
  it('reports nothing without an installed_plugins.json', (t) => {
    const { home, project } = fixture(t);
    const status = detectClaudeCodePlugin({ home, env: {}, root: project });
    assert.deepEqual(status.installs, []);
    assert.equal(status.active, undefined);
  });

  it('finds a user-scope install that was never toggled as enabled', (t) => {
    const { home, project } = fixture(t);
    installClaude(home, [{ scope: 'user', version: '0.1.36', installPath: '/x', installedAt: 'now' }]);
    const status = detectClaudeCodePlugin({ home, env: {}, root: project });
    assert.deepEqual(status.active, { pluginId: 'brainmcp@brainmcp', scope: 'user', version: '0.1.36', enabled: true });
    assert.equal(describePluginInstall('claude-code', status.active!), 'Claude Code plugin brainmcp@brainmcp 0.1.36 (user scope)');
  });

  it('applies project and local installs only to their own project', (t) => {
    const { home, project } = fixture(t);
    installClaude(home, [
      { scope: 'project', version: '0.1.36', projectPath: project },
      { scope: 'local', version: '0.1.36', projectPath: path.join(project, '..', 'elsewhere') },
    ]);
    assert.deepEqual(detectClaudeCodePlugin({ home, env: {}, root: project }).installs.map((i) => i.scope), ['project']);
    assert.deepEqual(detectClaudeCodePlugin({ home, env: {}, root: path.join(home, 'other') }).installs, []);
  });

  it('lets local settings beat project settings beat user settings', (t) => {
    const { home, project } = fixture(t);
    installClaude(home, [{ scope: 'user', version: '0.1.36' }]);
    writeJson(path.join(home, '.claude', 'settings.json'), { enabledPlugins: { 'brainmcp@brainmcp': false } });
    assert.equal(detectClaudeCodePlugin({ home, env: {}, root: project }).active, undefined);
    writeJson(path.join(project, '.claude', 'settings.json'), { enabledPlugins: { 'brainmcp@brainmcp': true } });
    assert.equal(detectClaudeCodePlugin({ home, env: {}, root: project }).active?.enabled, true);
    writeJson(path.join(project, '.claude', 'settings.local.json'), { enabledPlugins: { 'brainmcp@brainmcp': false } });
    assert.equal(detectClaudeCodePlugin({ home, env: {}, root: project }).active, undefined);
  });

  it('matches the brainmcp plugin from any marketplace and ignores other plugins', (t) => {
    const { home, project } = fixture(t);
    writeJson(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), {
      version: 2,
      plugins: {
        'brainmcp-extra@brainmcp': [{ scope: 'user' }],
        'other@brainmcp': [{ scope: 'user' }],
        'brainmcp@synced': [{ scope: 'user', version: '0.1.36' }],
      },
    });
    assert.deepEqual(detectClaudeCodePlugin({ home, env: {}, root: project }).installs.map((i) => i.pluginId), ['brainmcp@synced']);
  });

  it('honors CLAUDE_CONFIG_DIR and survives malformed state', (t) => {
    const { home, project } = fixture(t);
    const configDir = path.join(home, 'custom-claude');
    assert.equal(claudeConfigDir({ home, env: { CLAUDE_CONFIG_DIR: configDir } }), configDir);
    fs.mkdirSync(path.join(configDir, 'plugins'), { recursive: true });
    fs.writeFileSync(path.join(configDir, 'plugins', 'installed_plugins.json'), '{ not json');
    assert.deepEqual(detectClaudeCodePlugin({ home, env: { CLAUDE_CONFIG_DIR: configDir }, root: project }).installs, []);
  });
});

describe('Codex plugin detection', () => {
  /** The config `codex plugin add` wrote on Codex 0.162.0 (captured 2026-10-13). */
  const installedConfig = [
    '[marketplaces.brainmcp]',
    'source_type = "local"',
    'source = "/tmp/mkt"',
    '',
    '[plugins."brainmcp@brainmcp"]',
    'enabled = true',
    '',
  ].join('\n');

  it('reads the plugin table and the single cached version', (t) => {
    const { home } = fixture(t);
    fs.mkdirSync(path.join(home, '.codex', 'plugins', 'cache', 'brainmcp', 'brainmcp', '0.1.36'), { recursive: true });
    fs.writeFileSync(path.join(home, '.codex', 'config.toml'), installedConfig);
    assert.deepEqual(detectCodexPlugin({ home, env: {} }).active, {
      pluginId: 'brainmcp@brainmcp', scope: 'user', enabled: true, version: '0.1.36', trustedHookEvents: [],
      // No hooks/hooks.json in the installed version: the hookless OpenAI directory package.
      shipsHooks: false,
    });
    fs.mkdirSync(path.join(home, '.codex', 'plugins', 'cache', 'brainmcp', 'brainmcp', '0.1.36', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(home, '.codex', 'plugins', 'cache', 'brainmcp', 'brainmcp', '0.1.36', 'hooks', 'hooks.json'), '{"hooks":{}}');
    assert.equal(detectCodexPlugin({ home, env: {} }).active?.shipsHooks, true);
  });

  it('reads which plugin hooks the user trusted and did not disable', (t) => {
    const { home } = fixture(t);
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
    // The shape Codex writes after "Trust all and continue" (openai/codex discovery.rs `hook_key`).
    fs.writeFileSync(path.join(home, '.codex', 'config.toml'), [
      installedConfig,
      '[hooks.state."brainmcp@brainmcp:hooks/hooks.json:session_start:0:0"]',
      'trusted_hash = "sha256:aaa"',
      '',
      '[hooks.state."brainmcp@brainmcp:hooks/hooks.json:session_end:0:0"]',
      'trusted_hash = "sha256:bbb"',
      'enabled = false',
      '',
      '[hooks.state."brainmcp@brainmcp:hooks/hooks.json:post_tool_use:0:0"]',
      'enabled = true',
      '',
      '[hooks.state."/home/user/.codex/hooks.json:pre_compact:0:0"]',
      'trusted_hash = "sha256:ccc"',
    ].join('\n'));
    const active = detectCodexPlugin({ home, env: {} }).active!;
    assert.deepEqual(active.trustedHookEvents, ['session_start']);
    assert.equal(codexHookEventLabel('UserPromptSubmit'), 'user_prompt_submit');
    assert.equal(pluginRunsHook('codex', active, 'SessionStart'), true);
    assert.equal(pluginRunsHook('codex', active, 'SessionEnd'), false);
    assert.equal(pluginRunsHook('codex', active, 'PostToolUse'), false);
    assert.equal(pluginRunsAllHooks('codex', active), false);
    // Claude Code runs an enabled plugin's hooks without a trust step, but ships no Stop nudge.
    const claude = { pluginId: 'brainmcp@brainmcp', scope: 'user' as const, enabled: true };
    assert.equal(pluginRunsAllHooks('claude-code', claude), true);
    assert.equal(pluginRunsHook('claude-code', claude, 'StopNudge'), false);
  });

  it('requires a trust record for every handler the installed plugin ships, not only the recorded ones', (t) => {
    const { home } = fixture(t);
    const version = path.join(home, '.codex', 'plugins', 'cache', 'brainmcp', 'brainmcp', '0.1.37');
    const command = { type: 'command', command: 'node x' };
    writeJson(path.join(version, 'hooks', 'hooks.json'), { hooks: {
      SessionStart: [{ matcher: 'startup', hooks: [command, command] }],
      UserPromptSubmit: [{ hooks: [command] }],
    } });
    const trust = (key: string) => [`[hooks.state."brainmcp@brainmcp:hooks/hooks.json:${key}"]`, 'trusted_hash = "sha256:x"', ''];
    fs.writeFileSync(path.join(home, '.codex', 'config.toml'), [
      installedConfig,
      // The second SessionStart handler has no record, so Codex skips it.
      ...trust('session_start:0:0'),
      ...trust('user_prompt_submit:0:0'),
    ].join('\n'));
    assert.deepEqual(detectCodexPlugin({ home, env: {} }).active?.trustedHookEvents, ['user_prompt_submit']);

    // A hooks.json that cannot be read: each event is taken as one handler at group 0, handler 0.
    fs.writeFileSync(path.join(version, 'hooks', 'hooks.json'), 'not json');
    assert.deepEqual(detectCodexPlugin({ home, env: {} }).active?.trustedHookEvents, ['session_start', 'user_prompt_submit']);
    // No hooks.json at all: the installed version ships no hooks (the hookless directory package).
    fs.rmSync(path.join(version, 'hooks'), { recursive: true });
    assert.deepEqual(detectCodexPlugin({ home, env: {} }).active?.trustedHookEvents, []);
    assert.equal(detectCodexPlugin({ home, env: {} }).active?.shipsHooks, false);
  });

  it('reads trust for the hooks init wrote by their hooks.json path, as Codex keys them', (t) => {
    const { home } = fixture(t);
    const hooksPath = path.join(home, '.codex', 'hooks.json');
    writeJson(hooksPath, {});
    const realHooksPath = fs.realpathSync(hooksPath);
    fs.writeFileSync(path.join(home, '.codex', 'config.toml'), [
      `[hooks.state."${hooksPath}:session_start:1:0"]`,
      'trusted_hash = "sha256:a"',
      // Codex may record the path with symlinks resolved (macOS /var is /private/var).
      `[hooks.state."${realHooksPath}:post_tool_use:0:0"]`,
      'trusted_hash = "sha256:b"',
      `[hooks.state."${hooksPath}:pre_compact:0:0"]`,
      'trusted_hash = "sha256:c"',
      'enabled = false',
      // Windows paths are escaped in a basic-string key, or written as a literal string.
      '[hooks.state."C:\\\\Users\\\\me\\\\.codex\\\\hooks.json:session_end:0:0"]',
      'trusted_hash = "sha256:d"',
      "[hooks.state.'C:\\Users\\me\\.codex\\hooks.json:stop:0:0']",
      'trusted_hash = "sha256:e"',
    ].join('\n'));
    const trust = codexManagedHookTrust(hooksPath, [
      { event: 'SessionStart', group: 1, handler: 0 },
      { event: 'PostToolUse', group: 0, handler: 0 },
      { event: 'PreCompact', group: 0, handler: 0 },
      { event: 'UserPromptSubmit', group: 0, handler: 0 },
    ], { home, env: {} });
    assert.deepEqual(trust, { trusted: ['SessionStart', 'PostToolUse'], untrusted: ['UserPromptSubmit'], disabled: ['PreCompact'] });
    const states = readCodexHookStates({ home, env: {} });
    assert.equal(states.get('C:\\Users\\me\\.codex\\hooks.json:session_end:0:0')?.trusted, true);
    assert.equal(states.get('C:\\Users\\me\\.codex\\hooks.json:stop:0:0')?.trusted, true);
  });

  it('respects enabled = false and ends a table at the next header', (t) => {
    const { home } = fixture(t);
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(home, '.codex', 'config.toml'), [
      '[plugins."brainmcp@brainmcp"]',
      'enabled = false # paused',
      '[mcp_servers.brain]',
      'enabled = true',
    ].join('\n'));
    const status = detectCodexPlugin({ home, env: {} });
    assert.equal(status.installs.length, 1);
    assert.equal(status.active, undefined);
  });

  it('honors CODEX_HOME', (t) => {
    const { home } = fixture(t);
    const codexHome = path.join(home, 'elsewhere');
    assert.equal(codexHomeDir({ home, env: { CODEX_HOME: codexHome } }), codexHome);
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(path.join(codexHome, 'config.toml'), installedConfig);
    assert.equal(detectCodexPlugin({ home, env: { CODEX_HOME: codexHome } }).active?.pluginId, 'brainmcp@brainmcp');
    assert.equal(detectCodexPlugin({ home, env: {} }).active, undefined);
  });
});

describe('Cursor plugin detection', () => {
  const localDir = (home: string) => path.join(home, '.cursor', 'plugins', 'local');
  /** A local plugin folder as Cursor loads it (spike S1, 2026-11-30). */
  function installCursor(home: string, dir: string, manifest: Record<string, unknown>, hooks?: Record<string, unknown[]>): string {
    const pluginDir = path.join(localDir(home), dir);
    writeJson(path.join(pluginDir, '.cursor-plugin', 'plugin.json'), manifest);
    if (hooks) writeJson(path.join(pluginDir, 'hooks', 'hooks.json'), { version: 1, hooks });
    return pluginDir;
  }
  const hook = [{ command: 'node ./cli/dist/runtime/index.js cursor x --from-plugin' }];

  it('reports nothing without a local plugins folder', (t) => {
    const { home } = fixture(t);
    assert.deepEqual(detectCursorPlugin({ home, env: {} }), { host: 'cursor', installs: [], active: undefined });
  });

  it('finds a hookless local Brain plugin as an enabled user-scope install', (t) => {
    const { home } = fixture(t);
    const pluginDir = installCursor(home, 'brainmcp', { name: 'brainmcp', version: '0.1.50', rules: './rules/' });
    const status = detectCursorPlugin({ home, env: {} });
    assert.deepEqual(status.active, {
      pluginId: 'brainmcp@local', scope: 'user', version: '0.1.50', enabled: true, shipsHooks: false, hookEvents: [], path: pluginDir,
    });
    assert.equal(describePluginInstall('cursor', status.active!), `Cursor plugin brainmcp@local 0.1.50 in ${pluginDir} (user scope, no hooks)`);
    assert.equal(pluginRunsHook('cursor', status.active!, 'sessionStart'), false);
  });

  it('reads the hook events from hooks/hooks.json or the manifest, and never from outside the plugin', (t) => {
    const { home } = fixture(t);
    installCursor(home, 'brainmcp', { name: 'brainmcp' }, { sessionStart: hook, postToolUse: hook, preCompact: [] });
    const install = detectCursorPlugin({ home, env: {} }).active!;
    assert.deepEqual(install.hookEvents, ['postToolUse', 'sessionStart']);
    assert.equal(install.shipsHooks, true);
    assert.equal(pluginRunsHook('cursor', install, 'sessionStart'), true);
    assert.equal(pluginRunsHook('cursor', install, 'preCompact'), false);
    // Claude Code's event names are not Cursor's.
    assert.equal(pluginRunsHook('cursor', install, 'SessionStart'), false);
    assert.equal(pluginRunsAllHooks('cursor', install), false);

    const custom = installCursor(home, 'brainmcp', { name: 'brainmcp', hooks: './config/brain-hooks.json' });
    writeJson(path.join(custom, 'config', 'brain-hooks.json'), { version: 1, hooks: Object.fromEntries(CURSOR_PLUGIN_HOOK_EVENTS.map((event) => [event, hook])) });
    assert.equal(pluginRunsAllHooks('cursor', detectCursorPlugin({ home, env: {} }).active!), true);
    installCursor(home, 'brainmcp', { name: 'brainmcp', hooks: { version: 1, hooks: { sessionEnd: hook } } });
    assert.deepEqual(detectCursorPlugin({ home, env: {} }).active?.hookEvents, ['sessionEnd']);

    writeJson(path.join(home, 'outside.json'), { version: 1, hooks: { sessionStart: hook } });
    installCursor(home, 'brainmcp', { name: 'brainmcp', hooks: '../../../../outside.json' });
    assert.deepEqual(detectCursorPlugin({ home, env: {} }).active?.hookEvents, []);
  });

  it('matches the manifest name, skips dot folders and links that leave the local folder', (t) => {
    const { home, project } = fixture(t);
    installCursor(home, 'other', { name: 'cloudflare' });
    installCursor(home, '.brainmcp-old', { name: 'brainmcp' });
    assert.deepEqual(detectCursorPlugin({ home, env: {} }).installs, []);
    // Cursor names a local plugin after its folder; Brain's is found by its manifest.
    installCursor(home, 'brain-copy', { name: 'brainmcp', version: '0.1.51' });
    assert.equal(detectCursorPlugin({ home, env: {} }).active?.version, '0.1.51');

    // A link to a folder outside ~/.cursor/plugins/local is not loaded.
    writeJson(path.join(project, 'brainmcp', '.cursor-plugin', 'plugin.json'), { name: 'brainmcp', version: '9.9.9' });
    fs.symlinkSync(path.join(project, 'brainmcp'), path.join(localDir(home), 'linked'));
    assert.deepEqual(detectCursorPlugin({ home, env: {} }).installs.map((install) => install.version), ['0.1.51']);
    // A link inside it is.
    fs.symlinkSync(path.join(localDir(home), 'brain-copy'), path.join(localDir(home), 'inside-link'));
    assert.equal(detectCursorPlugin({ home, env: {} }).installs.length, 2);
  });

  it('does not count a marketplace cache, which is no proof of an enabled install', (t) => {
    const { home } = fixture(t);
    writeJson(path.join(home, '.cursor', 'plugins', 'cache', 'cursor-public', 'brainmcp', 'abc', '.cursor-plugin', 'plugin.json'), { name: 'brainmcp' });
    assert.deepEqual(detectCursorPlugin({ home, env: {} }).installs, []);
  });

  it('replaces only a user-scope init, since a local plugin loads in every window', (t) => {
    const { home, project } = fixture(t);
    installCursor(home, 'brainmcp', { name: 'brainmcp' });
    const lookup = { home, env: {}, root: project };
    assert.equal(pluginReplacingInit('cursor', 'user', lookup)?.pluginId, 'brainmcp@local');
    assert.equal(pluginReplacingInit('cursor', 'project', lookup), undefined);
  });

  it("covers exactly the events init writes Cursor hooks for", () => {
    const written = Object.keys((upsertCursorManagedHooks({}, '/brain/runtime.mjs') as { hooks: Record<string, unknown> }).hooks).sort();
    assert.deepEqual(written, [...CURSOR_PLUGIN_HOOK_EVENTS].sort());
  });
});

describe('pluginReplacingInit', () => {
  it('lets only a user-scope plugin replace a user-scope init', (t) => {
    const { home, project } = fixture(t);
    installClaude(home, [{ scope: 'project', version: '0.1.36', projectPath: project }]);
    const lookup = { home, env: {}, root: project };
    assert.equal(pluginReplacingInit('claude-code', 'user', lookup), undefined);
    assert.equal(pluginReplacingInit('claude-code', 'project', lookup)?.scope, 'project');
    installClaude(home, [{ scope: 'user', version: '0.1.36' }]);
    assert.equal(pluginReplacingInit('claude-code', 'user', lookup)?.scope, 'user');
  });

  it('lets only a project- or local-scope plugin replace a project-scope init, whose files a team commits', (t) => {
    const { home, project } = fixture(t);
    const lookup = { home, env: {}, root: project };
    installClaude(home, [{ scope: 'user', version: '0.1.36' }]);
    assert.equal(pluginReplacingInit('claude-code', 'project', lookup), undefined);
    installClaude(home, [{ scope: 'user', version: '0.1.36' }, { scope: 'local', version: '0.1.36', projectPath: project }]);
    assert.equal(pluginReplacingInit('claude-code', 'project', lookup)?.scope, 'local');
    assert.equal(pluginReplacingInit('claude-code', 'user', lookup)?.scope, 'user');
    // Codex plugins are user-level only, so a project-scope init never yields to one.
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(home, '.codex', 'config.toml'), '[plugins."brainmcp@brainmcp"]\nenabled = true\n');
    assert.equal(pluginReplacingInit('codex', 'user', lookup)?.scope, 'user');
    assert.equal(pluginReplacingInit('codex', 'project', lookup), undefined);
  });

  it('detects project-scoped Claude Code plugins from subdirectories and symlinks, and single-quoted Codex plugins safely', (t) => {
    const { home, project } = fixture(t);
    fs.mkdirSync(path.join(project, '.git'), { recursive: true });
    const subdir = path.join(project, 'packages', 'app');
    fs.mkdirSync(subdir, { recursive: true });
    const symlinkProject = path.join(home, 'project-link');
    fs.symlinkSync(project, symlinkProject);
    installClaude(home, [{ scope: 'project', version: '0.1.36', projectPath: project }]);
    assert.equal(pluginReplacingInit('claude-code', 'project', { home, env: {}, root: subdir })?.scope, 'project');
    assert.equal(pluginReplacingInit('claude-code', 'project', { home, env: {}, root: symlinkProject })?.scope, 'project');

    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(home, '.codex', 'config.toml'), [
      "[plugins.'brainmcp@brainmcp']",
      'enabled = true',
      "[plugins.'brainmcp@../escape']",
      'enabled = true',
    ].join('\n'));
    const codex = detectCodexPlugin({ home, env: {} });
    assert.equal(codex.active?.pluginId, 'brainmcp@brainmcp');
    const escaped = codex.installs.find((install) => install.pluginId === 'brainmcp@../escape');
    assert.equal(escaped?.version, undefined);
  });
});
