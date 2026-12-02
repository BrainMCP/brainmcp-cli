import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { utimesSync } from 'node:fs';
import { detectClients, doctor, grokAncestorConfigPaths, grokBrainPlugins, grokCompatBrainSources, grokCompatMcpsDisabled, grokConfiguredPluginPaths, init, remove } from '../commands/index.js';
import { LISTED_CLIENT_IDS } from '../lib/config.js';
import { ApiClient } from '../lib/api-client.js';
import { MemoryCredentialStore } from '../lib/credentials.js';
import { dispatchHookEvent } from '../runtime/hook-dispatcher.js';
import { claimThrottledPrune, THROTTLED_PRUNE_INTERVAL_MS } from '../runtime/retention.js';
import { resolveStateDir } from '../runtime/storage.js';
import { readText } from '../lib/files.js';
import { isReadOnlyToolName } from '../runtime/hook-dispatcher.js';
import { bareBrainToolName } from '../runtime/session.js';
import { emitHostOutput, parseHostEvent, supportsHooks } from './adapters.js';
import { GROK_BUILD_HOOK_EVENTS, removeGrokBuildManagedHooks, upsertGrokBuildManagedHooks } from './managed-hooks.js';

const offlineFetch = (async () => { throw new Error('offline'); }) as typeof fetch;

async function scratch(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'brainmcp-grok-'));
}

describe('Grok Build hooks', () => {
  it('reads Grok Build camelCase input and sends nothing back', () => {
    assert.equal(supportsHooks('grok-build'), true);
    const event = parseHostEvent('grok-build', {
      hookEventName: 'PostToolUse', sessionId: 'g-1', cwd: '/work/repo', workspaceRoot: '/work',
      toolName: 'brain__brain_remember', toolInput: { title: 'x' }, toolResponse: { ok: true }, transcriptPath: '/tmp/t.jsonl',
    }, 'PostToolUse');
    assert.equal(event.client, 'grok-build');
    assert.equal(event.sessionKey, 'g-1');
    assert.equal(event.cwd, '/work/repo');
    assert.equal(event.toolName, 'brain__brain_remember');
    assert.deepEqual(event.toolResult, { ok: true });
    // Grok documents no transcript, so capture never reads one.
    assert.equal(event.transcriptPath, undefined);
    assert.equal(parseHostEvent('grok-build', { workspaceRoot: '/work' }).cwd, '/work');
    // Capture checks the policy of every recorded root: the workspace root and a cwd in another repository.
    assert.deepEqual(event.workspaceRoots, ['/work', '/work/repo']);
    // The ledger is keyed on the workspace root alone, so a cwd change keeps one ledger.
    assert.deepEqual(event.sessionRoots, ['/work']);
    assert.deepEqual(parseHostEvent('grok-build', { cwd: '/work', workspaceRoot: '/work' }).workspaceRoots, ['/work']);
    assert.equal(parseHostEvent('grok-build', { cwd: '/elsewhere' }).workspaceRoots, process.env.GROK_WORKSPACE_ROOT ? [process.env.GROK_WORKSPACE_ROOT, '/elsewhere'] : undefined);
    assert.equal(parseHostEvent('grok-build', {}).sessionKey, process.env.GROK_SESSION_ID || 'default_session');
    assert.deepEqual(emitHostOutput('grok-build', event, 'context Grok would ignore'), {});
  });

  it('strips Grok Build\'s <server>__ tool prefix like Claude Code\'s mcp__ prefix', () => {
    assert.equal(bareBrainToolName('brain__brain_remember'), 'brain_remember');
    assert.equal(bareBrainToolName('mcp__brain__brain_remember'), 'brain_remember');
    assert.equal(bareBrainToolName('brain_remember'), 'brain_remember');
    assert.equal(isReadOnlyToolName('brain__brain_node_search'), true);
    assert.equal(isReadOnlyToolName('brain__brain_remember'), false);
  });

  it('writes capture-only hooks with timeouts above the runtime deadline, and removes them', () => {
    const runtime = '/home/me/.brainmcp/runtime/brainmcp-hook-runtime.mjs';
    const config = upsertGrokBuildManagedHooks({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'safety.sh' }] }] } }, runtime);
    const hooks = config.hooks as Record<string, Array<{ hooks: Array<{ command: string; timeout: number }> }>>;
    assert.deepEqual(Object.keys(hooks).sort(), ['PreToolUse', ...GROK_BUILD_HOOK_EVENTS].sort());
    assert.equal(hooks.SessionStart, undefined, 'Grok ignores SessionStart output');
    for (const event of GROK_BUILD_HOOK_EVENTS) {
      const handler = hooks[event]![0]!.hooks[0]!;
      assert.match(handler.command, new RegExp(` grok-build ${event} --managed-tag=`));
      assert.equal(handler.timeout, 5);
    }
    assert.deepEqual(removeGrokBuildManagedHooks(config), { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'safety.sh' }] }] } });
  });
});

describe('brainmcp init --client grok-build', () => {
  it('writes config.toml, AGENTS.md and hooks under GROK_HOME at user scope, and remove takes them back', async () => {
    const root = await scratch();
    const home = join(root, 'home');
    const grokHome = join(root, 'grok-home');
    const messages: string[] = [];
    const options = {
      root, home, scope: 'user' as const, client: 'grok-build' as const, yes: true,
      env: { GROK_HOME: grokHome, BRAINMCP_GROK_BUILD_PREVIEW: '1' }, output: (message: string) => messages.push(message),
    };
    await init(options);
    const config = await readText(join(grokHome, 'config.toml'));
    assert.match(config ?? '', /\[mcp_servers\.brain\]\nurl = "https:\/\/mcp\.brainmcp\.ai\/mcp"/);
    assert.doesNotMatch(config ?? '', /oauth/, 'Grok Build uses DCR, not a static client');
    assert.match(await readText(join(grokHome, 'AGENTS.md')) ?? '', /brainmcp:managed:start/);
    const hooks = JSON.parse(await readText(join(grokHome, 'hooks', 'brainmcp.json')) ?? '{}');
    assert.deepEqual(Object.keys(hooks.hooks).sort(), [...GROK_BUILD_HOOK_EVENTS].sort());
    assert.ok(messages.some((message) => message.includes('Grok Build: run `grok`, open /mcps')));

    const lines: string[] = [];
    await doctor({ ...options, fetch: offlineFetch, output: (line) => lines.push(line) }).catch(() => undefined);
    assert.ok(lines.some((line) => line.startsWith('✓ configuration syntax and endpoint') && line.includes('brain TOML block')), lines.join('\n'));
    assert.ok(lines.some((line) => line === `✓ brain sources in Grok Build: Grok uses the brain entry in ${join(grokHome, 'config.toml')}`), lines.join('\n'));
    assert.ok(lines.some((line) => line === '✓ single hook scope: no Brain hooks at project scope'), lines.join('\n'));

    // doctor at its default project scope, in a project init never touched, finds the
    // user-scope setup instead of failing the files that install leaves out.
    const project = join(root, 'project');
    await mkdir(project, { recursive: true });
    const projectLines: string[] = [];
    await doctor({ ...options, root: project, scope: 'project', fetch: offlineFetch, output: (line) => projectLines.push(line) }).catch(() => undefined);
    const shown = projectLines.join('\n');
    assert.ok(projectLines.includes(`✓ configuration placement: no ${join(project, '.grok', 'config.toml')}; brain is configured at user scope in ${join(grokHome, 'config.toml')}, so this project scope needs none of init's files; run npx --yes @brainmcp/brainmcp@latest doctor --client grok-build --scope user to check that setup`), shown);
    assert.ok(projectLines.some((line) => line.startsWith(`✓ guidance placement: no ${join(project, 'AGENTS.md')}; the user-scope setup keeps brain's guidance`)), shown);
    assert.ok(projectLines.includes(`✓ single MCP configuration scope: only the user scope configures brain (${join(grokHome, 'config.toml')})`), shown);
    // Only the offline network checks fail here.
    assert.ok(!projectLines.some((line) => /^✗ (configuration|guidance|managed guidance|single|brain sources)/.test(line)), shown);
    // A project with part of init's setup is a setup of its own, and still fails.
    await writeFile(join(project, 'AGENTS.md'), '<!-- brainmcp:managed:start -->\npartial\n');
    projectLines.length = 0;
    await doctor({ ...options, root: project, scope: 'project', fetch: offlineFetch, output: (line) => projectLines.push(line) }).catch(() => undefined);
    assert.ok(projectLines.some((line) => line.startsWith(`✗ configuration placement: missing ${join(project, '.grok', 'config.toml')}`)), projectLines.join('\n'));

    await remove({ ...options, output: () => undefined });
    assert.equal(await readText(join(grokHome, 'config.toml')), undefined);
    assert.equal(await readText(join(grokHome, 'hooks', 'brainmcp.json')), undefined);
  });

  it('writes the project files and tells the user about /hooks-trust', async () => {
    const root = await scratch();
    const messages: string[] = [];
    await init({ root, home: join(root, '.home'), scope: 'project', client: 'grok-build', yes: true, env: { BRAINMCP_GROK_BUILD_PREVIEW: '1' }, output: (message) => messages.push(message) });
    assert.match(await readText(join(root, '.grok', 'config.toml')) ?? '', /\[mcp_servers\.brain\]/);
    assert.match(await readText(join(root, 'AGENTS.md')) ?? '', /brainmcp:managed:start/);
    assert.ok(await readText(join(root, '.grok', 'hooks', 'brainmcp.json')));
    assert.ok(messages.some((message) => message.includes('/hooks-trust')));
  });

  it('lists the brain servers Grok also reads, honoring compat switches and config.toml priority', async () => {
    const root = await scratch();
    const home = join(root, 'home');
    await mkdir(home, { recursive: true });
    assert.deepEqual(await grokCompatBrainSources(home, root), []);
    await writeFile(join(home, '.claude.json'), JSON.stringify({ mcpServers: { brain: { type: 'http', url: 'https://mcp.brainmcp.ai/mcp' } } }));
    await mkdir(join(root, '.cursor'), { recursive: true });
    await writeFile(join(root, '.cursor', 'mcp.json'), '{ "mcpServers": { "brain": {"url":"https://mcp.brainmcp.ai/mcp"} } }');
    assert.deepEqual(await grokCompatBrainSources(home, root), [join(home, '.claude.json'), join(root, '.cursor', 'mcp.json')]);
    assert.equal(grokCompatMcpsDisabled('[compat.claude]\nmcps = false # off\n', 'claude'), true);
    assert.equal(grokCompatMcpsDisabled('[compat.claude]\nmcps = true\n', 'claude'), false);
    assert.deepEqual(await grokCompatBrainSources(home, root, ['[compat.claude]\nmcps = false\n']), [join(root, '.cursor', 'mcp.json')]);

    const grokHome = join(root, 'grok');
    const options = { root, home, scope: 'user' as const, client: 'grok-build' as const, yes: true, env: { GROK_HOME: grokHome, BRAINMCP_GROK_BUILD_PREVIEW: '1' }, output: () => undefined };
    await init(options);
    let lines: string[] = [];
    await doctor({ ...options, fetch: offlineFetch, output: (line) => lines.push(line) }).catch(() => undefined);
    assert.ok(lines.some((line) => line === `✓ brain sources in Grok Build: Grok uses the brain entry in ${join(grokHome, 'config.toml')}; the brain entries in ${join(home, '.claude.json')}, ${join(root, '.cursor', 'mcp.json')} rank below it`), lines.join('\n'));
    // The suggested switch is honored: Claude Code's file drops out of the list.
    await writeFile(join(grokHome, 'config.toml'), `${await readText(join(grokHome, 'config.toml'))}\n[compat.claude]\nmcps = false\n[compat.cursor]\nmcps = false\n`);
    lines = [];
    await doctor({ ...options, fetch: offlineFetch, output: (line) => lines.push(line) }).catch(() => undefined);
    assert.ok(lines.some((line) => line === `✓ brain sources in Grok Build: Grok uses the brain entry in ${join(grokHome, 'config.toml')}`), lines.join('\n'));
  });

  it('reports no source in an empty setup, and a brain entry turned off with enabled = false', async () => {
    const root = await scratch();
    const home = join(root, 'home');
    const grokHome = join(root, 'grok');
    const options = { root, home, scope: 'user' as const, client: 'grok-build' as const, yes: true, env: { GROK_HOME: grokHome, BRAINMCP_GROK_BUILD_PREVIEW: '1' }, output: () => undefined };
    let lines: string[] = [];
    await doctor({ ...options, fetch: offlineFetch, output: (line) => lines.push(line) }).catch(() => undefined);
    assert.ok(lines.some((line) => line.startsWith('✗ brain sources in Grok Build: Grok finds no brain server')), lines.join('\n'));

    await init(options);
    const configPath = join(grokHome, 'config.toml');
    await writeFile(configPath, (await readText(configPath) ?? '').replace('[mcp_servers.brain]\n', '[mcp_servers.brain]\nenabled = false\n'));
    lines = [];
    await doctor({ ...options, fetch: offlineFetch, output: (line) => lines.push(line) }).catch(() => undefined);
    assert.ok(lines.some((line) => line.startsWith(`✗ configuration syntax and endpoint: [mcp_servers.brain] in ${configPath} has enabled = false`)), lines.join('\n'));
    assert.ok(lines.some((line) => line === `✗ brain sources in Grok Build: ${configPath} sets enabled = false on brain, and Grok uses that entry, so brain is off; delete that line, or turn brain on in /mcps`), lines.join('\n'));
  });

  it('follows Grok\'s precedence: a project brain entry replaces the user one, even one that turns brain off', async () => {
    const root = await scratch();
    const home = join(root, 'home');
    const grokHome = join(root, 'grok');
    const options = { root, home, scope: 'user' as const, client: 'grok-build' as const, yes: true, env: { GROK_HOME: grokHome, BRAINMCP_GROK_BUILD_PREVIEW: '1' }, output: () => undefined };
    await init(options);
    await mkdir(join(root, '.grok'), { recursive: true });
    await writeFile(join(root, '.grok', 'config.toml'), '[mcp_servers.brain]\nurl = "https://mcp.brainmcp.ai/mcp"\nenabled = false\n');
    const lines: string[] = [];
    await doctor({ ...options, fetch: offlineFetch, output: (line) => lines.push(line) }).catch(() => undefined);
    assert.ok(lines.some((line) => line === `✗ brain sources in Grok Build: ${join(root, '.grok', 'config.toml')} sets enabled = false on brain, and Grok uses that entry; it replaces the brain entry in ${join(grokHome, 'config.toml')} (\`grok inspect\` shows what Grok loaded), so brain is off; delete that line, or turn brain on in /mcps`), lines.join('\n'));
  });

  it('counts a brainmcp plugin in Grok\'s plugin folders as a source to confirm with grok inspect', async () => {
    const root = await scratch();
    const home = join(root, 'home');
    const grokHome = join(root, 'grok');
    const options = { root, home, scope: 'user' as const, client: 'grok-build' as const, yes: true, env: { GROK_HOME: grokHome, BRAINMCP_GROK_BUILD_PREVIEW: '1' }, output: () => undefined };
    // A marketplace install, four folders down, with the package's own manifest and MCP file.
    const plugin = join(grokHome, 'plugins', 'marketplaces', 'brainmcp', 'plugins', 'brainmcp');
    await mkdir(join(plugin, '.grok-plugin'), { recursive: true });
    await writeFile(join(plugin, '.grok-plugin', 'plugin.json'), JSON.stringify({ name: 'brainmcp', version: '0.1.49' }));
    await writeFile(join(plugin, '.mcp.json'), JSON.stringify({ mcpServers: { brain: { type: 'http', url: 'https://mcp.brainmcp.ai/mcp' } } }));
    // Another plugin's MCP file is not brain's.
    await mkdir(join(grokHome, 'plugins', 'other', '.grok-plugin'), { recursive: true });
    await writeFile(join(grokHome, 'plugins', 'other', '.grok-plugin', 'plugin.json'), JSON.stringify({ name: 'other' }));
    await writeFile(join(grokHome, 'plugins', 'other', '.mcp.json'), JSON.stringify({ mcpServers: { brain: {} } }));
    assert.deepEqual(await grokBrainPlugins([join(grokHome, 'plugins'), join(root, '.grok', 'plugins')]), [plugin]);

    let lines: string[] = [];
    await doctor({ ...options, fetch: offlineFetch, output: (line) => lines.push(line) }).catch(() => undefined);
    assert.ok(lines.some((line) => line === `✓ brain sources in Grok Build: only the brainmcp plugin in ${plugin} defines brain; whether Grok has it enabled is not in any file doctor reads, so confirm with \`grok inspect\` that brain loaded`), lines.join('\n'));

    await init(options);
    lines = [];
    await doctor({ ...options, fetch: offlineFetch, output: (line) => lines.push(line) }).catch(() => undefined);
    assert.ok(lines.some((line) => line === `✓ brain sources in Grok Build: Grok uses the brain entry in ${join(grokHome, 'config.toml')}; the brainmcp plugin in ${plugin} also defines brain, and xAI's docs say neither whether Grok has it enabled nor how it ranks against config.toml (\`grok inspect\` shows what Grok loaded)`), lines.join('\n'));
  });

  it('finds the plugin at its marketplace catalog source and in [plugins] paths, and passes a setup that is only the plugin', async () => {
    const root = await scratch();
    const home = join(root, 'home');
    const grokHome = join(root, 'grok');
    const options = { root, home, scope: 'user' as const, client: 'grok-build' as const, yes: true, env: { GROK_HOME: grokHome, BRAINMCP_GROK_BUILD_PREVIEW: '1' }, output: () => undefined };
    const writePlugin = async (dir: string) => {
      await mkdir(join(dir, '.grok-plugin'), { recursive: true });
      await writeFile(join(dir, '.grok-plugin', 'plugin.json'), JSON.stringify({ name: 'brainmcp', version: '0.1.49' }));
      await writeFile(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { brain: { type: 'http', url: 'https://mcp.brainmcp.ai/mcp' } } }));
    };
    const run = async () => {
      const lines: string[] = [];
      await doctor({ ...options, fetch: offlineFetch, output: (line) => lines.push(line) }).catch(() => undefined);
      return lines;
    };
    // BrainMCP's marketplace, cloned under marketplaces/, lists its plugin five folders down;
    // a listed source outside the marketplace's folder is not followed.
    const marketplace = join(grokHome, 'plugins', 'marketplaces', 'brainmcp');
    const listed = join(marketplace, 'plugins', 'grok-build', 'brainmcp');
    await writePlugin(listed);
    await writePlugin(join(grokHome, 'outside'));
    await mkdir(join(marketplace, '.grok-plugin'), { recursive: true });
    await writeFile(join(marketplace, '.grok-plugin', 'marketplace.json'), JSON.stringify({ name: 'brainmcp', plugins: [
      { name: 'brainmcp', source: { type: 'local', path: './plugins/grok-build/brainmcp' } },
      { name: 'escape', source: { type: 'local', path: '../../../outside' } },
    ] }));
    assert.deepEqual(await grokBrainPlugins([join(grokHome, 'plugins')]), [listed]);
    // [plugins] paths: each entry is the plugin or a folder that holds it.
    const extra = join(home, 'grok-plugins', 'brainmcp');
    await writePlugin(extra);
    assert.deepEqual(grokConfiguredPluginPaths('[plugins]\npaths = [\n  "~/grok-plugins", # mine\n  \'relative\'\n]\n', grokHome, home),
      [join(home, 'grok-plugins'), join(grokHome, 'relative')]);
    assert.deepEqual(grokConfiguredPluginPaths('[plugins.other]\npaths = ["x"]\n', grokHome, home), []);
    // TOML's own rules: a commented-out entry is not one, and a folder name may hold brackets or a #.
    assert.deepEqual(grokConfiguredPluginPaths([
      '[plugins]',
      'paths = [',
      '  # "~/parked/brainmcp",',
      '  "~/work/[team]/plugins",',
      `  '~/notes#1', """`,
      '~/multi\\u0020line""", # trailing comment',
      ']',
    ].join('\n'), grokHome, home), [join(home, 'work', '[team]', 'plugins'), join(home, 'notes#1'), join(home, 'multi line')]);
    // A value TOML would refuse yields nothing rather than a guess.
    assert.deepEqual(grokConfiguredPluginPaths('[plugins]\npaths = ["~/a" "~/b"]\n', grokHome, home), []);
    assert.deepEqual(grokConfiguredPluginPaths('[plugins]\npaths = ["~/bad\\q"]\n', grokHome, home), []);
    assert.deepEqual(await grokBrainPlugins([], [join(home, 'grok-plugins')]), [extra]);

    // The plugin alone is a complete setup: init's config.toml and guidance are optional, and a
    // team's own AGENTS.md is not Brain's to judge.
    await mkdir(grokHome, { recursive: true });
    await writeFile(join(grokHome, 'AGENTS.md'), '# Team rules\n\nRun the linter before committing.\n');
    let lines = await run();
    assert.ok(lines.includes(`✓ configuration placement: no ${join(grokHome, 'config.toml')}; Grok loads brain from the brainmcp plugin in ${listed} (see brain sources in Grok Build), so init's entry is optional`), lines.join('\n'));
    assert.ok(lines.some((line) => line.startsWith(`✓ guidance placement: no managed guidance at ${join(grokHome, 'AGENTS.md')}; brain comes from the brainmcp plugin in ${listed}`)), lines.join('\n'));
    assert.ok(!lines.some((line) => /^✗ (configuration|managed guidance|guidance)/.test(line)), lines.join('\n'));

    // Only through [plugins] paths, beside a config.toml that holds no brain entry.
    await rm(join(grokHome, 'plugins'), { recursive: true });
    await writeFile(join(grokHome, 'config.toml'), '[plugins]\npaths = ["~/grok-plugins"]\n');
    lines = await run();
    assert.ok(lines.includes(`✓ configuration placement: no brain entry in ${join(grokHome, 'config.toml')}; Grok loads brain from the brainmcp plugin in ${extra} (see brain sources in Grok Build), so init's entry is optional`), lines.join('\n'));
    assert.ok(lines.some((line) => line.startsWith(`✓ brain sources in Grok Build: only the brainmcp plugin in ${extra} defines brain`)), lines.join('\n'));
    assert.ok(!lines.some((line) => line.startsWith('✗ configuration syntax')), lines.join('\n'));

    // init's hooks and guidance without its brain entry are a partial setup of init's, which fails.
    await init(options);
    await writePlugin(listed);
    await mkdir(join(marketplace, '.grok-plugin'), { recursive: true });
    await writeFile(join(marketplace, '.grok-plugin', 'marketplace.json'), JSON.stringify({ name: 'brainmcp', plugins: [
      { name: 'brainmcp', source: { type: 'local', path: './plugins/grok-build/brainmcp' } },
    ] }));
    await rm(join(grokHome, 'config.toml'));
    lines = await run();
    assert.ok(lines.some((line) => line.startsWith(`✗ configuration placement: missing ${join(grokHome, 'config.toml')}; init's `) &&
      line.includes(`here without its brain entry, while Grok loads brain from the brainmcp plugin in ${listed}: preview `)), lines.join('\n'));
  });

  it('counts the .grok/config.toml files Grok reads above the project, up to the Git root', async () => {
    const repo = await scratch();
    const nested = join(repo, 'packages', 'app');
    await mkdir(join(repo, '.git'), { recursive: true });
    await mkdir(join(repo, '.grok'), { recursive: true });
    await mkdir(nested, { recursive: true });
    await writeFile(join(repo, '.grok', 'config.toml'), '[mcp_servers.brain]\nurl = "https://example.invalid/mcp"\n');
    assert.deepEqual(await grokAncestorConfigPaths(nested), [join(repo, '.grok', 'config.toml')]);
    assert.deepEqual(await grokAncestorConfigPaths(repo), [], 'the Git root itself has no ancestors to read');

    const options = { root: nested, home: join(repo, 'home'), scope: 'project' as const, client: 'grok-build' as const, yes: true, env: { GROK_HOME: join(repo, 'grok-home'), BRAINMCP_GROK_BUILD_PREVIEW: '1' }, output: () => undefined };
    await init(options);
    const lines: string[] = [];
    await doctor({ ...options, fetch: offlineFetch, output: (line) => lines.push(line) }).catch(() => undefined);
    assert.ok(lines.some((line) => line === `✓ brain sources in Grok Build: Grok uses the brain entry in ${join(nested, '.grok', 'config.toml')}; it replaces the brain entry in ${join(repo, '.grok', 'config.toml')} (\`grok inspect\` shows what Grok loaded)`), lines.join('\n'));
  });

  it('recognizes an inherited project install and identifies unusable imported definitions', async () => {
    const repo = await scratch();
    const child = join(repo, 'packages', 'ui');
    const home = join(repo, 'home');
    await mkdir(join(repo, '.git'));
    await mkdir(child, { recursive: true });
    const options = { root: repo, home, client: 'grok-build' as const, scope: 'project' as const, yes: true,
      env: { GROK_HOME: join(home, '.grok'), BRAINMCP_GROK_BUILD_PREVIEW: '1' }, output: () => undefined };
    await init(options);
    const lines: string[] = [];
    const inspect = () => doctor({ ...options, root: child, fetch: offlineFetch, output: (line) => lines.push(line) }).catch(() => undefined);
    await inspect();
    assert.ok(lines.some((line) => line.startsWith('✓ guidance placement: Grok inherits')));
    assert.ok(lines.some((line) => line.startsWith('✓ configuration placement:') && line.includes(join(repo, '.grok', 'config.toml'))));
    const ancestorGuidance = join(repo, 'AGENTS.md');
    await rename(ancestorGuidance, ancestorGuidance + '.aside');
    lines.length = 0;
    await inspect();
    assert.ok(lines.some((line) => line.startsWith('✗ guidance placement: missing ') && line.includes(ancestorGuidance)));
    await rename(ancestorGuidance + '.aside', ancestorGuidance);
    const ancestorConfig = join(repo, '.grok', 'config.toml');
    const validConfig = (await readText(ancestorConfig))!;
    await writeFile(ancestorConfig, validConfig.replace('https://mcp.brainmcp.ai/mcp', 'https://example.invalid/mcp'));
    lines.length = 0;
    await inspect();
    assert.ok(lines.some((line) => line.startsWith('✗ brain sources') && line.includes(ancestorConfig)));
    await writeFile(ancestorConfig, validConfig);
    await remove(options);
    lines.length = 0;
    const broken = join(child, '.mcp.json');
    await writeFile(broken, JSON.stringify({ mcpServers: { brain: {} } }));
    await inspect();
    assert.ok(lines.some((line) => line.startsWith('✗ brain sources') && line.includes(`invalid Brain MCP definition in ${broken}`)));
    assert.ok(lines.some((line) => line.startsWith('✗ configuration placement')));
  });

  it('keeps Grok Build in one scope, because Grok runs user and project hooks together', async () => {
    const root = await scratch();
    const home = join(root, 'home');
    const env = { GROK_HOME: join(root, 'grok'), BRAINMCP_GROK_BUILD_PREVIEW: '1' };
    await init({ root, home, scope: 'user', client: 'grok-build', yes: true, env, output: () => undefined });
    await assert.rejects(
      init({ root, home, scope: 'project', client: 'grok-build', yes: true, env, output: () => undefined }),
      /hooks are already installed for Grok Build at .* \(user scope\)/,
    );
    assert.equal(await readText(join(root, '.grok', 'hooks', 'brainmcp.json')), undefined);

    // With the user-scope MCP entry moved aside (say, to a plugin), its hooks still block a second copy.
    await rename(join(root, 'grok', 'config.toml'), join(root, 'grok', 'config.toml.aside'));
    await assert.rejects(
      init({ root, home, scope: 'project', client: 'grok-build', yes: true, env, output: () => undefined }),
      /hooks are already installed for Grok Build at .*brainmcp\.json \(user scope\)/,
    );
    assert.equal(await readText(join(root, '.grok', 'hooks', 'brainmcp.json')), undefined);

    // doctor flags hooks that ended up in both scopes anyway.
    await mkdir(join(root, '.grok', 'hooks'), { recursive: true });
    await writeFile(join(root, '.grok', 'hooks', 'brainmcp.json'), await readText(join(root, 'grok', 'hooks', 'brainmcp.json')) ?? '');
    const lines: string[] = [];
    await doctor({ root, home, scope: 'project', client: 'grok-build', yes: true, env, fetch: offlineFetch, output: (line) => lines.push(line) }).catch(() => undefined);
    assert.ok(lines.some((line) => line.startsWith(`✗ single hook scope: ${join(root, 'grok', 'hooks', 'brainmcp.json')} also holds Brain's hooks`)), lines.join('\n'));
  });
});

describe('Grok Build held until checked in a real Grok Build', () => {
  it('is neither detected nor configured without the preview flag, while doctor and remove still work', async () => {
    const root = await scratch();
    await mkdir(join(root, '.grok'), { recursive: true });
    await writeFile(join(root, '.grok', 'config.toml'), '');
    const base = { root, home: join(root, '.home'), scope: 'project' as const, yes: true, output: () => undefined };
    assert.deepEqual(await detectClients(root, {}), []);
    assert.deepEqual(await detectClients(root, { BRAINMCP_GROK_BUILD_PREVIEW: '1' }), ['grok-build']);
    await assert.rejects(init({ ...base, client: 'grok-build', env: {} }), /Grok Build support is not released yet.*BRAINMCP_GROK_BUILD_PREVIEW=1/);
    assert.equal(await readText(join(root, '.grok', 'hooks', 'brainmcp.json')), undefined);
    assert.ok(!LISTED_CLIENT_IDS.includes('grok-build'), '--help leaves Grok Build out while it is held');

    await init({ ...base, client: 'grok-build', env: { BRAINMCP_GROK_BUILD_PREVIEW: '1' } });
    assert.ok(await readText(join(root, '.grok', 'hooks', 'brainmcp.json')));
    await doctor({ ...base, client: 'grok-build', env: {}, fetch: offlineFetch }).catch(() => undefined);
    await remove({ ...base, client: 'grok-build', env: {} });
    assert.equal(await readText(join(root, '.grok', 'hooks', 'brainmcp.json')), undefined);
  });
});

describe('retention for Grok Build sessions', () => {
  it('prunes on a throttle, because Grok registers no SessionStart hook', async () => {
    const root = await scratch();
    const baseDir = join(root, 'brainmcp');
    const now = Date.now();
    assert.equal(claimThrottledPrune(baseDir, now), true);
    assert.equal(claimThrottledPrune(baseDir, now + 60_000), false);
    assert.equal(claimThrottledPrune(baseDir, now + THROTTLED_PRUNE_INTERVAL_MS + 1), true);

    const fresh = join(root, 'fresh');
    const sessions = join(resolveStateDir(fresh), 'sessions');
    await mkdir(sessions, { recursive: true });
    const old = join(sessions, 'old-session.json');
    await writeFile(old, '{}');
    const twentyDaysAgo = (now - 20 * 86_400_000) / 1000;
    utimesSync(old, twentyDaysAgo, twentyDaysAgo);
    const offline = new ApiClient({ store: new MemoryCredentialStore(), fetchFn: async () => { throw new Error('offline'); }, apiUrl: 'https://fixture.invalid' });
    await dispatchHookEvent({ client: 'grok-build', event: 'PostToolUse', sessionKey: 'g-1', cwd: root, toolName: 'brain__brain_node_search' },
      { baseDir: fresh, apiClient: offline, credentials: null });
    assert.equal(await readText(old), undefined, 'a 20-day-old ledger is pruned by a Grok event');
  });
});
