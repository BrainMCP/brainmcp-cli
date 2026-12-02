import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { doctor, init } from './index.js';
import { readText } from '../lib/files.js';
import { managedHookPositions } from '../hooks/managed-hooks.js';
import { codexHookEventLabel, detectCodexPlugin, pluginReplacingInit } from '../lib/host-plugins.js';
import { managedHookYieldsToPlugin } from '../runtime/hook-dispatcher.js';

async function dirs(t: TestContext): Promise<{ root: string; home: string }> {
  const base = await mkdtemp(join(tmpdir(), 'brainmcp-plugin-init-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'project');
  const home = join(base, 'home');
  await mkdir(root, { recursive: true });
  await mkdir(home, { recursive: true });
  return { root, home };
}

function run(root: string, home: string, overrides: Partial<Parameters<typeof init>[0]> = {}) {
  const messages: string[] = [];
  return {
    messages,
    options: {
      root,
      home,
      env: {},
      scope: 'user' as const,
      yes: true,
      output: (message: string) => messages.push(message),
      ...overrides,
    },
  };
}

async function installClaudePlugin(home: string): Promise<void> {
  await mkdir(join(home, '.claude', 'plugins'), { recursive: true });
  await writeFile(join(home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({
    version: 2,
    plugins: { 'brainmcp@brainmcp': [{ scope: 'user', version: '0.1.36' }] },
  }));
}

const CODEX_HOOK_EVENTS = ['session_start', 'user_prompt_submit', 'post_tool_use', 'pre_compact', 'session_end'];

/** `codex plugin add`, then (unless `trusted` is false) "Trust all and continue" for the plugin's hooks. */
async function installCodexPlugin(home: string, { trusted = true } = {}): Promise<void> {
  const config = join(home, '.codex', 'config.toml');
  const existing = (await readText(config)) ?? '';
  await mkdir(join(home, '.codex'), { recursive: true });
  const trust = trusted
    ? CODEX_HOOK_EVENTS.map((event) => `\n[hooks.state."brainmcp@brainmcp:hooks/hooks.json:${event}:0:0"]\ntrusted_hash = "sha256:${event}"\n`).join('')
    : '';
  await writeFile(config, `${existing}${existing.endsWith('\n') || !existing ? '' : '\n'}[plugins."brainmcp@brainmcp"]\nenabled = true\n${trust}`);
}

/**
 * "Trust all and continue" for the hooks init wrote to ~/.codex/hooks.json:
 * one trust record per handler, keyed by that file's path. `disabled` events
 * get `enabled = false` instead.
 */
async function trustCodexInitHooks(home: string, { disabled = [] as string[] } = {}): Promise<void> {
  const hooksPath = join(home, '.codex', 'hooks.json');
  const positions = managedHookPositions(JSON.parse((await readText(hooksPath)) ?? '{}'));
  assert.ok(positions.length > 0);
  const records = positions.map(({ event, group, handler }) =>
    `\n[hooks.state."${hooksPath}:${codexHookEventLabel(event)}:${group}:${handler}"]\n${disabled.includes(event) ? 'enabled = false\n' : ''}trusted_hash = "sha256:init-${event}"\n`).join('');
  const config = join(home, '.codex', 'config.toml');
  await writeFile(config, `${(await readText(config)) ?? ''}${records}`);
}

/** Stub every doctor network probe, so only the local checks decide the outcome. */
const quietFetch = (async () => Response.json({}, { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } })) as typeof fetch;

async function doctorLines(options: Parameters<typeof doctor>[0]): Promise<string[]> {
  const messages: string[] = [];
  // Credentials and network probes fail in a fixture home; the plugin checks are what matter here.
  await doctor({ ...options, output: (message) => messages.push(message), fetch: quietFetch, probeTimeoutMs: 1_000 }).catch(() => undefined);
  return messages;
}

describe('init beside the hookless OpenAI directory package in Codex', () => {
  it('removes its MCP entry, keeps its own hooks, and doctor does not ask to trust hooks the package lacks', async (t) => {
    const { root, home } = await dirs(t);
    await installCodexPlugin(home, { trusted: false });
    // The directory package's cache: an installed version with no hooks/hooks.json.
    await mkdir(join(home, '.codex', 'plugins', 'cache', 'brainmcp', 'brainmcp', '0.1.49', 'skills'), { recursive: true });
    const input = run(root, home, { client: 'codex', env: { CODEX_HOME: join(home, '.codex') } });
    await init(input.options);
    assert.ok(input.messages.some((message) => message.includes('ships no hooks') && message.includes('kept its own hooks')), input.messages.join('\n'));
    assert.doesNotMatch(await readFile(join(home, '.codex', 'config.toml'), 'utf8'), /\[mcp_servers\.brain\]/);
    assert.match(await readFile(join(home, '.codex', 'hooks.json'), 'utf8'), /brainmcp:managed:hook/);

    const untrusted = await doctorLines(input.options);
    const hooksLine = untrusted.find((line) => line.includes('lifecycle hooks:'));
    assert.match(hooksLine ?? '', /^✗ lifecycle hooks: the plugin ships no hooks, and init's .* are not trusted/);
    assert.ok(!untrusted.some((line) => /skips the plugin's untrusted/.test(line)), untrusted.join('\n'));
    assert.ok(untrusted.some((line) => line.includes('no hooks)') && line.startsWith('✓ host plugin')), untrusted.join('\n'));

    await trustCodexInitHooks(home);
    const trusted = await doctorLines(input.options);
    assert.ok(trusted.some((line) => line.startsWith("✓ lifecycle hooks: the plugin ships no hooks, so init's hooks")), trusted.join('\n'));
  });
});

describe('the hookless OpenAI directory package on its own', () => {
  it('passes doctor without asking to trust hooks it lacks or naming a vendored CLI', async (t) => {
    const { root, home } = await dirs(t);
    await installCodexPlugin(home, { trusted: false });
    await mkdir(join(home, '.codex', 'plugins', 'cache', 'brainmcp', 'brainmcp', '0.1.49', 'skills'), { recursive: true });
    const lines = await doctorLines(run(root, home, { client: 'codex', env: { CODEX_HOME: join(home, '.codex') } }).options);
    assert.match(lines.find((line) => line.includes('lifecycle hooks:')) ?? '', /^✓ lifecycle hooks: the plugin ships no hooks \(the OpenAI directory package: the brain MCP server and its skill\)/);
    assert.match(lines.find((line) => line.includes('guidance placement:')) ?? '', /^✓ guidance placement: no managed guidance at .*; the plugin ships no hooks, so nothing adds the always-on guidance/);
    assert.ok(!lines.some((line) => /once you trust it|vendored CLI|SessionStart hook adds/.test(line)), lines.join('\n'));
  });

  it("passes doctor beside a team's own AGENTS.md, and still reports a damaged Brain block in it", async (t) => {
    const { root, home } = await dirs(t);
    await installCodexPlugin(home, { trusted: false });
    await mkdir(join(home, '.codex', 'plugins', 'cache', 'brainmcp', 'brainmcp', '0.1.49', 'skills'), { recursive: true });
    const options = run(root, home, { client: 'codex', env: { CODEX_HOME: join(home, '.codex') } }).options;
    await writeFile(join(home, '.codex', 'AGENTS.md'), '# Team\n\nUse pnpm.\n');
    const lines = await doctorLines(options);
    assert.ok(!lines.some((line) => line.startsWith('✗') && /managed guidance/.test(line)), lines.join('\n'));
    assert.match(lines.find((line) => line.includes('guidance placement:')) ?? '', /^✓ guidance placement: no managed guidance/);

    await writeFile(join(home, '.codex', 'AGENTS.md'), '# Team\n\n<!-- brainmcp:managed:start version=2026.11.19 -->\n## brain\n');
    const damaged = await doctorLines(options);
    assert.match(damaged.find((line) => line.includes('managed guidance markers:')) ?? '', /^✗ managed guidance markers: 1 starts, 0 ends/);
  });

  it('init --no-hooks writes no hooks and does not say it kept any or ask to trust them', async (t) => {
    const { root, home } = await dirs(t);
    await installCodexPlugin(home, { trusted: false });
    await mkdir(join(home, '.codex', 'plugins', 'cache', 'brainmcp', 'brainmcp', '0.1.49', 'skills'), { recursive: true });
    const input = run(root, home, { client: 'codex', env: { CODEX_HOME: join(home, '.codex') }, noHooks: true });
    await init(input.options);
    assert.equal(await readText(join(home, '.codex', 'hooks.json')), undefined);
    const text = input.messages.join('\n');
    assert.match(text, /With --no-hooks it wrote no hooks of its own, so nothing runs session-start orientation or capture/);
    assert.doesNotMatch(text, /kept its own hooks|trust the BrainMCP hooks/);

    // Hooks an earlier init wrote stay, so the note and next steps still cover them.
    const earlier = run(root, home, { client: 'codex', env: { CODEX_HOME: join(home, '.codex') } });
    await init(earlier.options);
    const again = run(root, home, { client: 'codex', env: { CODEX_HOME: join(home, '.codex') }, noHooks: true });
    await init(again.options);
    assert.match(again.messages.join('\n'), /kept its own hooks for orientation and capture \(Codex asks you to trust them\)[\s\S]*trust the BrainMCP hooks/);
  });
});

describe('both Codex packages enabled', () => {
  /** The hookless directory package and the hooked plugin, in the given order in config.toml. */
  async function installBoth(home: string, hooklessFirst: boolean): Promise<void> {
    const hookless = '[plugins."brainmcp@openai-directory"]\nenabled = true\n';
    await mkdir(join(home, '.codex', 'plugins', 'cache', 'openai-directory', 'brainmcp', '0.1.49', 'skills'), { recursive: true });
    if (hooklessFirst) await writeFile(join(home, '.codex', 'config.toml'), hookless);
    await installCodexPlugin(home);
    if (!hooklessFirst) await writeFile(join(home, '.codex', 'config.toml'), `${await readText(join(home, '.codex', 'config.toml'))}\n${hookless}`);
  }

  for (const hooklessFirst of [true, false]) {
    it(`lets the hooked plugin decide with the directory package ${hooklessFirst ? 'first' : 'second'} in config.toml`, async (t) => {
      const { root, home } = await dirs(t);
      await mkdir(join(home, '.codex'), { recursive: true });
      await installBoth(home, hooklessFirst);
      const lookup = { home, env: { CODEX_HOME: join(home, '.codex') } };
      assert.equal(detectCodexPlugin(lookup).active?.pluginId, 'brainmcp@brainmcp');
      assert.equal(pluginReplacingInit('codex', 'user', { ...lookup, root })?.pluginId, 'brainmcp@brainmcp');
      // init's SessionStart hook stands aside for the trusted plugin hook either way, so it runs once.
      assert.equal(managedHookYieldsToPlugin({ client: 'codex', event: 'SessionStart', cwd: root }, lookup), true);
    });
  }
});

describe('init with an enabled Claude Code plugin', () => {
  it('takes back its own MCP entry and hooks but keeps the managed guidance', async (t) => {
    const { root, home } = await dirs(t);
    await init(run(root, home, { client: 'claude-code' }).options);
    assert.match(await readFile(join(home, '.claude.json'), 'utf8'), /"brain"/);
    assert.match(await readFile(join(home, '.claude', 'settings.json'), 'utf8'), /brainmcp:managed:hook/);

    await installClaudePlugin(home);
    const second = run(root, home, { client: 'claude-code' });
    await init(second.options);

    assert.doesNotMatch((await readText(join(home, '.claude.json'))) ?? '', /"brain"/);
    assert.doesNotMatch((await readText(join(home, '.claude', 'settings.json'))) ?? '', /brainmcp:managed:hook/);
    assert.match(await readFile(join(home, '.claude', 'CLAUDE.md'), 'utf8'), /brainmcp:managed:start/);
    assert.ok(second.messages.some((message) =>
      message.includes('Claude Code plugin brainmcp@brainmcp 0.1.36 (user scope) provides the brain MCP server')
      && message.includes('plugin:brainmcp:brain')
      && message.includes('--ignore-plugin')));
    const nextSteps = second.messages.find((message) => message.includes('Next steps:')) ?? '';
    assert.match(nextSteps, /Claude Code: start a session, run \/mcp, select plugin:brainmcp:brain, then choose Authenticate/);
  });

  it('writes its own entry and hooks again with --ignore-plugin', async (t) => {
    const { root, home } = await dirs(t);
    await installClaudePlugin(home);
    const input = run(root, home, { client: 'claude-code', ignorePlugin: true });
    await init(input.options);
    assert.match(await readFile(join(home, '.claude.json'), 'utf8'), /"brain"/);
    assert.match(await readFile(join(home, '.claude', 'settings.json'), 'utf8'), /brainmcp:managed:hook/);
    assert.ok(!input.messages.some((message) => message.includes('provides the brain MCP server')));
  });

  it('keeps a requested write-back nudge, which the plugin does not ship, with its content-free counters', async (t) => {
    const { root, home } = await dirs(t);
    await init(run(root, home, { client: 'claude-code', writeBackNudge: true }).options);
    await installClaudePlugin(home);
    const second = run(root, home, { client: 'claude-code', writeBackNudge: true });
    await init(second.options);

    assert.doesNotMatch((await readText(join(home, '.claude.json'))) ?? '', /"brain"/);
    const settings = JSON.parse(await readFile(join(home, '.claude', 'settings.json'), 'utf8'));
    assert.deepEqual(Object.keys(settings.hooks).sort(), ['PostToolUse', 'Stop', 'UserPromptSubmit']);
    assert.match(settings.hooks.Stop[0].hooks[0].command, / claude-code StopNudge --managed-tag=/);
    for (const event of ['UserPromptSubmit', 'PostToolUse']) {
      assert.match(settings.hooks[event][0].hooks[0].command, new RegExp(` claude-code ${event} --nudge-ledger --managed-tag=`));
    }
    assert.ok(second.messages.some((message) => message.includes('write-back nudge you asked for') && message.includes('store no content')));

    const lines = await doctorLines(run(root, home, { client: 'claude-code' }).options);
    assert.ok(lines.some((line) => line.startsWith('✓ single hook source:') && line.includes("init's write-back nudge (")), lines.join('\n'));
    assert.ok(lines.some((line) => line.startsWith('✓ runtime bundle:')), lines.join('\n'));

    // Without --write-back-nudge the plugin owns every hook again.
    await init(run(root, home, { client: 'claude-code' }).options);
    assert.doesNotMatch((await readText(join(home, '.claude', 'settings.json'))) ?? '', /brainmcp:managed:hook/);
  });

  it('keeps a project\'s committed entry and hooks beside a personal user-scope plugin', async (t) => {
    const { root, home } = await dirs(t);
    await installClaudePlugin(home);
    const input = run(root, home, { client: 'claude-code', scope: 'project' });
    await init(input.options);
    assert.match(await readFile(join(root, '.mcp.json'), 'utf8'), /"brain"/);
    assert.match(await readFile(join(root, '.claude', 'settings.json'), 'utf8'), /brainmcp:managed:hook/);
    assert.ok(!input.messages.some((message) => message.includes('provides the brain MCP server')));
    // A rerun keeps them too, and doctor does not ask to remove them.
    await init(run(root, home, { client: 'claude-code', scope: 'project' }).options);
    assert.match(await readFile(join(root, '.mcp.json'), 'utf8'), /"brain"/);
    const lines = await doctorLines(run(root, home, { client: 'claude-code', scope: 'project' }).options);
    assert.ok(lines.some((line) => line.startsWith('✓ host plugin:') && line.includes('(user scope) also loads brain')
      && line.includes("init's hooks stand aside") && !line.includes('only part of it')), lines.join('\n'));
    assert.ok(lines.includes(`✓ configuration placement: ${join(root, '.mcp.json')}`), lines.join('\n'));
    assert.ok(!lines.some((line) => line.startsWith('✗ single brain MCP source') || line.startsWith('✗ single hook source')), lines.join('\n'));
  });

  it('ignores a plugin installed only for another project when initializing user scope', async (t) => {
    const { root, home } = await dirs(t);
    await mkdir(join(home, '.claude', 'plugins'), { recursive: true });
    await writeFile(join(home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({
      version: 2,
      plugins: { 'brainmcp@brainmcp': [{ scope: 'project', version: '0.1.36', projectPath: root }] },
    }));
    await init(run(root, home, { client: 'claude-code' }).options);
    assert.match(await readFile(join(home, '.claude.json'), 'utf8'), /"brain"/);
  });
});

describe('init with an enabled Codex plugin', () => {
  it('removes its brain table and hooks and keeps the plugin table', async (t) => {
    const { root, home } = await dirs(t);
    await init(run(root, home, { client: 'codex' }).options);
    const configPath = join(home, '.codex', 'config.toml');
    assert.match(await readFile(configPath, 'utf8'), /\[mcp_servers\.brain\]/);
    assert.match(await readFile(join(home, '.codex', 'hooks.json'), 'utf8'), /brainmcp:managed:hook/);

    await installCodexPlugin(home);
    await init(run(root, home, { client: 'codex' }).options);
    const config = await readFile(configPath, 'utf8');
    assert.doesNotMatch(config, /\[mcp_servers\.brain\]/);
    assert.match(config, /\[plugins\."brainmcp@brainmcp"\]\nenabled = true/);
    assert.doesNotMatch((await readText(join(home, '.codex', 'hooks.json'))) ?? '', /brainmcp:managed:hook/);
    assert.match(await readFile(join(home, '.codex', 'AGENTS.md'), 'utf8'), /brainmcp:managed:start/);
  });

  it('keeps its own hooks while Codex has not trusted the plugin hooks', async (t) => {
    const { root, home } = await dirs(t);
    await init(run(root, home, { client: 'codex' }).options);
    // "Continue without trusting": the plugin is enabled, but Codex skips its hooks.
    await installCodexPlugin(home, { trusted: false });
    const second = run(root, home, { client: 'codex' });
    await init(second.options);
    assert.doesNotMatch(await readFile(join(home, '.codex', 'config.toml'), 'utf8'), /\[mcp_servers\.brain\]/);
    assert.match(await readFile(join(home, '.codex', 'hooks.json'), 'utf8'), /brainmcp:managed:hook/);
    assert.ok(second.messages.some((message) => message.includes('Codex skips the plugin\'s hooks until you trust them, so init kept its own hooks')));
  });

  it('allows user-scope init beside a project config.toml when the user plugin replaces init', async (t) => {
    const { root, home } = await dirs(t);
    await mkdir(join(root, '.codex'), { recursive: true });
    await writeFile(join(root, '.codex', 'config.toml'), '[mcp_servers.brain]\nurl = "https://mcp.brainmcp.ai/mcp"\n');
    await installCodexPlugin(home);
    const result = run(root, home, { client: 'codex', scope: 'user' });
    await init(result.options);
    assert.match(await readFile(join(home, '.codex', 'AGENTS.md'), 'utf8'), /brainmcp:managed:start/);
  });
});

describe('doctor with an enabled plugin', () => {
  it('accepts a plugin-only setup without an init-written config or runtime', async (t) => {
    const { root, home } = await dirs(t);
    await installClaudePlugin(home);
    const lines = await doctorLines(run(root, home, { client: 'claude-code' }).options);
    assert.ok(lines.includes('✓ host plugin: Claude Code plugin brainmcp@brainmcp 0.1.36 (user scope) provides the brain MCP server and hooks'));
    assert.ok(lines.includes('✓ single brain MCP source: only the plugin configures brain'));
    assert.ok(lines.includes('✓ single hook source: only the plugin installs BrainMCP hooks'));
    assert.ok(lines.some((line) => line.startsWith('✓ guidance placement: no managed guidance')));
    assert.ok(lines.includes("✓ hook runtime: the plugin's hooks run its own vendored CLI 0.1.36"));
    assert.ok(!lines.some((line) => line.startsWith('✗ configuration placement')));
  });

  it('accepts a user-scope plugin at the default project scope when init never configured the project', async (t) => {
    const { root, home } = await dirs(t);
    await installClaudePlugin(home);
    // Plain `doctor` detects Claude Code from a CLAUDE.md, so that run needs one.
    for (const [projectGuidance, options] of [
      [undefined, { client: 'claude-code' as const, scope: 'project' as const }],
      ['# Team conventions\n\nUse pnpm.\n', { client: 'claude-code' as const, scope: 'project' as const }],
      ['# Team conventions\n\nUse pnpm.\n', { scope: 'project' as const }],
    ] as const) {
      if (projectGuidance) await writeFile(join(root, 'CLAUDE.md'), projectGuidance);
      const lines = await doctorLines(run(root, home, options).options);
      const shown = lines.join('\n');
      assert.ok(lines.includes('✓ host plugin: Claude Code plugin brainmcp@brainmcp 0.1.36 (user scope) provides the brain MCP server and hooks (plugin-only; project scope not configured)'), shown);
      assert.ok(lines.includes('✓ single brain MCP source: only the plugin configures brain'), shown);
      assert.ok(lines.includes(`✓ guidance placement: no managed guidance at ${join(root, 'CLAUDE.md')}; the plugin's SessionStart hook adds the always-on guidance`), shown);
      assert.ok(lines.includes("✓ hook runtime: the plugin's hooks run its own vendored CLI 0.1.36"), shown);
      assert.ok(!lines.some((line) => /^✗ (configuration placement|guidance placement|managed guidance|single )/.test(line)), shown);
      assert.ok(!lines.some((line) => line.includes('so this entry and its hooks stay')), shown);
    }
  });

  it('fails a partial project setup beside a user-scope plugin and names how to finish or remove it', async (t) => {
    const { root, home } = await dirs(t);
    await installClaudePlugin(home);
    await init(run(root, home, { client: 'claude-code', scope: 'project' }).options);
    // Only the managed CLAUDE.md block is left; the committed entry and hooks are gone.
    await rm(join(root, '.mcp.json'));
    await rm(join(root, '.claude', 'settings.json'));
    const lines = await doctorLines(run(root, home, { client: 'claude-code', scope: 'project' }).options);
    const shown = lines.join('\n');
    assert.ok(lines.includes(`✗ configuration placement: missing ${join(root, '.mcp.json')}`), shown);
    const hostPlugin = lines.find((line) => line.startsWith('✓ host plugin:'));
    assert.ok(hostPlugin?.includes('(user scope) also loads brain; init does not yield to it at project scope'), shown);
    assert.ok(hostPlugin?.includes('this project has only part of it'), shown);
    assert.ok(hostPlugin?.includes('npx --yes @brainmcp/brainmcp@latest remove --client claude-code --scope project to rely on the plugin alone'), shown);
    assert.ok(!hostPlugin?.includes("init's hooks stand aside"), 'no hooks are left to stand aside');
    assert.ok(!lines.some((line) => line.includes('plugin-only')), shown);
  });

  it('accepts init hooks as the fallback for untrusted Codex plugin hooks and fails when nothing runs', async (t) => {
    const { root, home } = await dirs(t);
    await installCodexPlugin(home, { trusted: false });
    const bare = await doctorLines(run(root, home, { client: 'codex' }).options);
    assert.ok(bare.some((line) => line.startsWith('✗ plugin hooks trusted:') && line.includes('SessionStart') && line.includes('/hooks')));
    assert.ok(!bare.some((line) => line.startsWith('✗ single hook source')));
    // The plugin's SessionStart hook is the only source of the always-on guidance here, and Codex skips it.
    assert.ok(bare.some((line) => line.startsWith('✓ guidance placement:') &&
      line.endsWith("the plugin's SessionStart hook adds the always-on guidance once you trust it (/hooks in Codex)")), bare.join('\n'));

    await init(run(root, home, { client: 'codex' }).options);
    // init's own hooks are trust-gated too: written but untrusted, they cover nothing.
    const untrustedInit = await doctorLines(run(root, home, { client: 'codex' }).options);
    assert.ok(untrustedInit.some((line) => line.startsWith('✗ plugin hooks trusted:') &&
      line.includes("init's own SessionStart, UserPromptSubmit, PostToolUse, PreCompact, SessionEnd hooks") && line.includes('untrusted')), untrustedInit.join('\n'));

    await trustCodexInitHooks(home);
    const covered = await doctorLines(run(root, home, { client: 'codex' }).options);
    assert.ok(covered.some((line) => line.startsWith('✓ plugin hooks trusted:') && line.includes("init's hooks")), covered.join('\n'));
  });

  it('reports init-written Codex hooks that Codex has not trusted or that the user disabled', async (t) => {
    const { root, home } = await dirs(t);
    await init(run(root, home, { client: 'codex' }).options);
    const untrusted = await doctorLines(run(root, home, { client: 'codex' }).options);
    assert.ok(untrusted.some((line) => line.startsWith('✗ Codex hook trust:') && line.includes('SessionStart') && line.includes('/hooks')), untrusted.join('\n'));

    await trustCodexInitHooks(home, { disabled: ['PreCompact'] });
    const disabled = await doctorLines(run(root, home, { client: 'codex' }).options);
    assert.ok(disabled.some((line) => line.startsWith('✗ Codex hook trust:') && line.includes('PreCompact disabled') && !line.includes('untrusted')), disabled.join('\n'));
  });

  it('flags an init-written entry and hooks left beside the plugin', async (t) => {
    const { root, home } = await dirs(t);
    await init(run(root, home, { client: 'claude-code', ignorePlugin: true }).options);
    await installClaudePlugin(home);
    const lines = await doctorLines(run(root, home, { client: 'claude-code' }).options);
    assert.ok(lines.some((line) => line.startsWith('✗ single brain MCP source:') && line.includes('also configures brain')));
    assert.ok(lines.some((line) => line.startsWith('✗ single hook source:') && line.includes('SessionStart')));
  });
});
