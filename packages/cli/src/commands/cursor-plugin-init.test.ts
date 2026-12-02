import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { GUIDANCE_VERSION, renderCursorMdc } from '@brainmcp/agent-config';
import { doctor, init } from './index.js';
import { readText } from '../lib/files.js';
import { CURSOR_PLUGIN_HOOK_EVENTS } from '../lib/host-plugins.js';

/**
 * init and doctor beside a local Cursor plugin (`~/.cursor/plugins/local`,
 * spike S1 2026-11-30). init keeps its MCP entry, drops its rule unless it
 * binds a workspace or the plugin's rule is not current, and keeps its hooks
 * for every event the plugin has none for.
 */

async function dirs(t: TestContext): Promise<{ root: string; home: string }> {
  const base = await mkdtemp(join(tmpdir(), 'brainmcp-cursor-plugin-init-'));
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
      client: 'cursor' as const,
      scope: 'user' as const,
      yes: true,
      output: (message: string) => messages.push(message),
      ...overrides,
    },
  };
}

/**
 * A local copy of the Cursor plugin with the generated rule (`ruleVersion`: an
 * older guidance version, or `none` for no rule file) and hooks for `hookEvents`.
 */
async function installCursorPlugin(home: string, hookEvents: readonly string[] = [], ruleVersion: string = GUIDANCE_VERSION): Promise<void> {
  const dir = join(home, '.cursor', 'plugins', 'local', 'brainmcp');
  await mkdir(join(dir, '.cursor-plugin'), { recursive: true });
  await writeFile(join(dir, '.cursor-plugin', 'plugin.json'), JSON.stringify({ name: 'brainmcp', version: '0.1.51', rules: './rules/' }));
  await rm(join(dir, 'rules'), { recursive: true, force: true });
  if (ruleVersion !== 'none') {
    await mkdir(join(dir, 'rules'), { recursive: true });
    await writeFile(join(dir, 'rules', 'brainmcp-workspace.mdc'),
      `${renderCursorMdc().replace(`Guidance version: ${GUIDANCE_VERSION}`, `Guidance version: ${ruleVersion}`)}\n`);
  }
  if (hookEvents.length > 0) {
    await mkdir(join(dir, 'hooks'), { recursive: true });
    await writeFile(join(dir, 'hooks', 'hooks.json'), JSON.stringify({
      version: 1,
      hooks: Object.fromEntries(hookEvents.map((event) => [event, [{ command: `node ./cli/dist/runtime/index.js cursor ${event} --from-plugin` }]])),
    }));
  }
}

const quietFetch = (async () => Response.json({}, { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } })) as typeof fetch;

async function doctorLines(options: Parameters<typeof doctor>[0]): Promise<string[]> {
  const messages: string[] = [];
  // Credentials and network probes fail in a fixture home; the plugin checks are what matter here.
  await doctor({ ...options, output: (message) => messages.push(message), fetch: quietFetch, probeTimeoutMs: 1_000 }).catch(() => undefined);
  return messages;
}

const line = (lines: string[], name: string) => lines.find((entry) => entry.slice(2).startsWith(`${name}:`)) ?? '';

const paths = (home: string) => ({
  mcp: join(home, '.cursor', 'mcp.json'),
  rule: join(home, '.cursor', 'rules', 'brainmcp-workspace.mdc'),
  hooks: join(home, '.cursor', 'hooks.json'),
});

describe('init beside a hookless local Cursor plugin (the 0.1.50 bundle)', () => {
  it('keeps its MCP entry and hooks, removes its rule, and doctor explains each', async (t) => {
    const { root, home } = await dirs(t);
    const files = paths(home);
    await init(run(root, home).options);
    await installCursorPlugin(home);

    // Before init runs again, doctor flags the rule the IDE now loads twice.
    const before = await doctorLines(run(root, home).options);
    assert.match(line(before, 'single rule'), /^✗ single rule: .*brainmcp-workspace\.mdc holds init's guidance, and the Cursor IDE loads it beside the plugin's rule/);

    const input = run(root, home);
    await init(input.options);
    const note = input.messages.find((message) => message.startsWith('Cursor plugin brainmcp@local')) ?? '';
    assert.match(note, /init keeps its own brain MCP entry/);
    assert.match(note, /removed any rule it had written before/);
    assert.match(note, /The plugin ships no hooks, so init kept its own for orientation and capture/);
    assert.match((await readText(files.mcp)) ?? '', /"brain"/);
    assert.equal(await readText(files.rule), undefined);
    assert.match((await readText(files.hooks)) ?? '', /brainmcp:managed:hook/);

    const after = await doctorLines(run(root, home).options);
    assert.match(line(after, 'host plugin'), /^✓ host plugin: Cursor plugin brainmcp@local 0\.1\.51 in .* \(user scope, no hooks\) provides the brain MCP server, rule and skill$/);
    assert.match(line(after, 'brain MCP source'), /^✓ brain MCP source: .*mcp\.json configures brain too; Cursor runs one server per URL/);
    assert.match(line(after, 'lifecycle hooks'), /^✓ lifecycle hooks: the plugin ships no hooks, so init's hooks in .* run them$/);
    assert.match(line(after, 'guidance placement'), /^✓ guidance placement: no managed guidance at .*; the Cursor IDE loads the plugin's rule, and the Cursor CLI loads no plugin or user rule, so Cursor CLI sessions get Brain's guidance only from a project rule or AGENTS\.md$/);
    assert.equal(line(after, 'single rule'), '');
    assert.match(line(after, 'single MCP configuration scope'), /^✓/);
  });
});

describe('init beside a local Cursor plugin that ships hooks', () => {
  it('removes the hooks the plugin replaces, and keeps them while it ships only some', async (t) => {
    const { root, home } = await dirs(t);
    const files = paths(home);
    await init(run(root, home).options);

    await installCursorPlugin(home, ['sessionStart', 'postToolUse']);
    const partial = run(root, home);
    await init(partial.options);
    assert.match(partial.messages.join('\n'), /The plugin ships no beforeSubmitPrompt, afterAgentResponse, preCompact, sessionEnd hooks, so init kept its hooks; each one stands aside while the plugin's hook for the same event runs/);
    assert.match((await readText(files.hooks)) ?? '', /cursor sessionStart --managed-tag/);
    const partialDoctor = await doctorLines(run(root, home).options);
    assert.match(line(partialDoctor, 'lifecycle hooks'), /^✓ lifecycle hooks: the plugin ships no beforeSubmitPrompt, afterAgentResponse, preCompact, sessionEnd hooks, so init's hooks in .* run them; init's other hooks stand aside while the plugin's run$/);

    await installCursorPlugin(home, CURSOR_PLUGIN_HOOK_EVENTS);
    const duplicate = await doctorLines(run(root, home).options);
    assert.match(line(duplicate, 'single hook source'), /^✗ single hook source: .*hooks\.json still has init's .*sessionStart.* hooks \(they stand aside while the plugin's hooks run\)/);

    const full = run(root, home);
    await init(full.options);
    assert.match(full.messages.join('\n'), /The plugin ships every lifecycle hook, so init removed any hooks it had written before/);
    // The file held only init's hooks, so it goes, as `remove` would leave it.
    assert.equal(await readText(files.hooks), undefined);
    assert.match((await readText(files.mcp)) ?? '', /"brain"/);
    const clean = await doctorLines(run(root, home).options);
    assert.match(line(clean, 'single hook source'), /^✓ single hook source: only the plugin installs BrainMCP hooks$/);
    assert.match(line(clean, 'guidance placement'), /there the plugin's sessionStart hook adds the guidance unless a project rule or AGENTS\.md has it$/);
    assert.match(line(clean, 'hook runtime'), /^✓ hook runtime: the plugin's hooks run its own vendored CLI 0\.1\.51$/);
  });

  it('with --no-hooks beside a plugin that ships some hooks, says which events run nothing, and doctor fails it', async (t) => {
    const { root, home } = await dirs(t);
    await installCursorPlugin(home, ['sessionStart']);
    const input = run(root, home, { noHooks: true });
    await init(input.options);
    assert.match(input.messages.join('\n'), /The plugin ships no beforeSubmitPrompt, .* hooks and --no-hooks wrote none of init's, so those events run no Brain hook/);
    const lines = await doctorLines(run(root, home).options);
    assert.match(line(lines, 'lifecycle hooks'), /^✗ lifecycle hooks: the plugin ships no beforeSubmitPrompt, .* hooks, and .*hooks\.json has none of init's, so those events run no Brain hook; preview /);
  });

  it('doctor still passes a plugin with no hooks at all and none of init\'s (the 0.1.50 bundle)', async (t) => {
    const { root, home } = await dirs(t);
    await installCursorPlugin(home);
    await init(run(root, home, { noHooks: true }).options);
    const lines = await doctorLines(run(root, home).options);
    assert.match(line(lines, 'lifecycle hooks'), /^✓ lifecycle hooks: the plugin ships no hooks, and .* has none of init's, so there is no session-start orientation or capture/);
  });
});

describe("a local Cursor plugin whose rule is not current", () => {
  it("keeps init's rule beside it until the plugin is updated, and doctor says which rule the IDE relies on", async (t) => {
    const { root, home } = await dirs(t);
    const files = paths(home);
    // A local folder from an older release: its rule has older guidance.
    await installCursorPlugin(home, [], '2026.10.04');
    const stale = run(root, home);
    await init(stale.options);
    const version = GUIDANCE_VERSION.replace(/\./g, '\\.');
    assert.match(stale.messages.join('\n'), new RegExp(`It kept its rule, since the plugin's rule has guidance 2026\\.10\\.04, older than this CLI's ${version} \\(a local plugin folder does not update itself\\), so the Cursor IDE loads both\\. Update the plugin, then rerun init to remove init's rule\\.`));
    assert.match((await readText(files.rule)) ?? '', /brainmcp:managed:start/);
    const kept = await doctorLines(run(root, home).options);
    assert.match(line(kept, 'plugin rule'), /^✓ plugin rule: the plugin's rule has guidance 2026\.10\.04, older than this CLI's .*, so init keeps its rule in .*brainmcp-workspace\.mdc for the Cursor IDE; update the plugin, then rerun /);
    assert.match(line(kept, 'single rule'), /^✓ single rule: .* keeps init's guidance while the plugin's rule is not current; the Cursor IDE loads both rules$/);
    assert.match(line(kept, 'managed guidance content'), /^✓/);

    // A plugin with no rule file, or one this CLI cannot read a version from, counts the same, and the note says which.
    await installCursorPlugin(home, [], 'none');
    const missing = run(root, home);
    await init(missing.options);
    assert.match(missing.messages.join('\n'), /It kept its rule, since the plugin ships no brainmcp-workspace\.mdc rule where its manifest's rules point, so the Cursor IDE loads both\./);
    assert.match((await readText(files.rule)) ?? '', /brainmcp:managed:start/);
    await installCursorPlugin(home, [], 'nightly');
    assert.match(line(await doctorLines(run(root, home).options), 'plugin rule'),
      /^✓ plugin rule: the plugin's brainmcp-workspace\.mdc is not always applied or names no guidance version, so init keeps its rule/);

    // Updated, the plugin's rule is current again, and init removes its own.
    await installCursorPlugin(home);
    await init(run(root, home).options);
    assert.equal(await readText(files.rule), undefined);
    assert.equal(line(await doctorLines(run(root, home).options), 'plugin rule'), '');

    // An older plugin rule with none of init's: the IDE has only older guidance.
    await installCursorPlugin(home, [], '2026.10.04');
    const bare = await doctorLines(run(root, home).options);
    assert.match(line(bare, 'plugin rule'), /^✗ plugin rule: .* has no managed guidance, so Cursor IDE sessions get older guidance or none; update the plugin, or preview .* to write init's rule beside it$/);
  });

  it('counts a plugin rule newer than this CLI as current', async (t) => {
    const { root, home } = await dirs(t);
    const files = paths(home);
    await init(run(root, home).options);
    // A local plugin updated past the installed CLI: its guidance is newer.
    await installCursorPlugin(home, [], '2099.01.01');
    const input = run(root, home);
    await init(input.options);
    assert.match(input.messages.join('\n'), /It removed any rule it had written before: the Cursor IDE loads the plugin's rule/);
    assert.equal(await readText(files.rule), undefined);
    const lines = await doctorLines(run(root, home).options);
    assert.equal(line(lines, 'plugin rule'), '');
    assert.equal(line(lines, 'single rule'), '');
  });
});

describe('doctor --workspace beside a Cursor plugin', () => {
  const workspace = '10000000-0000-4000-8000-000000000009';

  it('fails when no rule binds the workspace, at user and project scope', async (t) => {
    const { root, home } = await dirs(t);
    await installCursorPlugin(home);
    await init(run(root, home).options);
    const user = await doctorLines(run(root, home, { workspace }).options);
    assert.match(line(user, 'workspace binding'), new RegExp(`^✗ workspace binding: no rule binds workspace ${workspace}: .* has no managed guidance, and the plugin's rule cannot carry a binding; preview .*--workspace ${workspace}.* to write a rule that binds it$`));
    const project = await doctorLines(run(root, home, { workspace, scope: 'project' }).options);
    assert.match(line(project, 'workspace binding'), /^✗ workspace binding: no rule binds workspace/);
    // Without --workspace nothing is asked for.
    assert.equal(line(await doctorLines(run(root, home).options), 'workspace binding'), '');
  });

  it("passes when init's rule binds it", async (t) => {
    const { root, home } = await dirs(t);
    await installCursorPlugin(home);
    await init(run(root, home, { workspace }).options);
    const lines = await doctorLines(run(root, home, { workspace }).options);
    assert.match(line(lines, 'workspace binding'), /^✓ workspace binding: requested workspace binding$/);
  });
});

describe('a Cursor rule that binds a workspace', () => {
  it('stays beside the plugin, on this run and the next, and doctor accepts it', async (t) => {
    const { root, home } = await dirs(t);
    const files = paths(home);
    const workspace = '10000000-0000-4000-8000-000000000007';
    await installCursorPlugin(home);
    const bound = run(root, home, { workspace });
    await init(bound.options);
    assert.match(bound.messages.join('\n'), /It kept its rule, which binds your workspace/);
    assert.match((await readText(files.rule)) ?? '', new RegExp(`Workspace id: ${workspace}`));
    // A later run without --workspace keeps the binding, as a refresh never unbinds.
    await init(run(root, home).options);
    assert.match((await readText(files.rule)) ?? '', new RegExp(`Workspace id: ${workspace}`));
    const lines = await doctorLines(run(root, home).options);
    assert.match(line(lines, 'single rule'), /^✓ single rule: .* keeps init's guidance for its workspace binding/);
    assert.match(line(lines, 'managed guidance content'), /^✓/);
  });
});

describe('a Cursor plugin and the other scopes', () => {
  it('leaves a project-scope init whole, since a local plugin is user scope', async (t) => {
    const { root, home } = await dirs(t);
    await installCursorPlugin(home, CURSOR_PLUGIN_HOOK_EVENTS);
    const project = run(root, home, { scope: 'project' });
    await init(project.options);
    assert.ok(!project.messages.some((message) => message.startsWith('Cursor plugin')), project.messages.join('\n'));
    assert.match((await readText(join(root, '.cursor', 'mcp.json'))) ?? '', /"brain"/);
    assert.match((await readText(join(root, '.cursor', 'rules', 'brainmcp-workspace.mdc'))) ?? '', /brainmcp:managed:start/);
    assert.match((await readText(join(root, '.cursor', 'hooks.json'))) ?? '', /brainmcp:managed:hook/);
    const lines = await doctorLines(project.options);
    assert.match(line(lines, 'host plugin'), /^✓ host plugin: Cursor plugin .* also loads brain; init does not yield to it at project scope.* \(init's hooks stand aside while the plugin's run\)$/);
  });

  it("does not claim init's project hooks stand aside for a hookless plugin", async (t) => {
    const { root, home } = await dirs(t);
    await installCursorPlugin(home);
    const project = run(root, home, { scope: 'project' });
    await init(project.options);
    const lines = await doctorLines(project.options);
    assert.match(line(lines, 'host plugin'), /also loads brain; init does not yield to it at project scope, so doctor checks the project-scope setup init writes$/);
  });

  it('reports a project init never touched as plugin-only', async (t) => {
    const { root, home } = await dirs(t);
    await installCursorPlugin(home);
    const lines = await doctorLines(run(root, home, { scope: 'project' }).options);
    assert.match(line(lines, 'host plugin'), /provides the brain MCP server, rule and skill \(plugin-only; project scope not configured\)$/);
    assert.equal(line(lines, 'brain MCP source'), '');
  });

  it('with --ignore-plugin writes everything as before', async (t) => {
    const { root, home } = await dirs(t);
    const files = paths(home);
    await installCursorPlugin(home, CURSOR_PLUGIN_HOOK_EVENTS);
    const input = run(root, home, { ignorePlugin: true });
    await init(input.options);
    assert.ok(!input.messages.some((message) => message.startsWith('Cursor plugin')));
    assert.match((await readText(files.rule)) ?? '', /brainmcp:managed:start/);
    assert.match((await readText(files.hooks)) ?? '', /brainmcp:managed:hook/);
  });
});
