import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdtemp, readdir, readFile, mkdir, realpath, rmdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { describe, it } from 'node:test';
import { createHash } from 'node:crypto';
import { CliConfigurationError } from '../lib/cli-contracts.js';
import { assertPlannedJsonParses, detectClients, doctor, init, initAll, printConfig, remove, resolveHookFilePath, vscodeUserConfigPath } from './index.js';
import { readText } from '../lib/files.js';
import { parseJsonc, upsertJsoncPath } from '../lib/managed.js';
import { cliPackageVersion, loadPackagedRuntimeBundle } from '../runtime/installer.js';
import { switchCurrentAccount } from '../runtime/storage.js';
import {
  managedHookPositions,
  PROJECT_HOOK_RUNTIME,
  upsertClaudeManagedHooks,
  upsertCodexManagedHooks,
  upsertCursorManagedHooks,
  upsertVsCodeManagedHooks,
} from '../hooks/managed-hooks.js';
import { CLIENT_IDS } from '../lib/config.js';
import { codexHookEventLabel } from '../lib/host-plugins.js';

const fixtureRoot = new URL('../fixtures/', import.meta.url);
const cliVersion = cliPackageVersion();

const healthyDoctorFetch = (async (input: string | URL | Request) => {
  const url = String(input);
  if (url.includes('oauth-protected-resource')) {
    return Response.json({
      authorization_servers: ['https://dash.brainmcp.ai/api/auth'],
      resource: 'https://mcp.brainmcp.ai/mcp',
      scopes_supported: [
        'graph:read',
        'skills:read',
        'workflows:read',
        'changes:write',
      ],
    });
  }
  if (url.includes('oauth-authorization-server')) {
    return Response.json({
      authorization_endpoint: 'https://dash.brainmcp.ai/api/auth/oauth2/authorize',
      authorization_response_iss_parameter_supported: true,
      code_challenge_methods_supported: ['S256'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      issuer: 'https://dash.brainmcp.ai/api/auth',
      registration_endpoint: 'https://dash.brainmcp.ai/api/auth/oauth2/register',
      response_types_supported: ['code'],
      scopes_supported: [
        'graph:read',
        'skills:read',
        'workflows:read',
        'offline_access',
      ],
      token_endpoint: 'https://dash.brainmcp.ai/api/auth/oauth2/token',
    });
  }
  return Response.json(
    { error: 'missing_token' },
    {
      headers: {
        'WWW-Authenticate':
          'Bearer resource_metadata="https://mcp.brainmcp.ai/.well-known/oauth-protected-resource/mcp", scope="graph:read skills:read workflows:read"',
      },
      status: 401,
    }
  );
}) as typeof fetch;

async function fixture(name: string): Promise<string> {
  return readFile(new URL(name, fixtureRoot), 'utf8');
}

async function project(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'brainmcp-cli-'));
}

function commandOptions(root: string, overrides: Partial<Parameters<typeof init>[0]> = {}) {
  const messages: string[] = [];
  return {
    messages,
    options: {
      home: join(root, '.test-home'),
      root,
      scope: 'project' as const,
      yes: true,
      output: (message: string) => messages.push(message),
      ...overrides,
    },
  };
}

describe('hook config paths', () => {
  it('uses the absolute Codex user hook path on Windows instead of joining it onto home again', () => {
    const home = 'C:\\Users\\me';
    const root = 'D:\\work\\project';
    // Codex user scope resolves CODEX_HOME (default ~/.codex) to an absolute path up front.
    const codexHook = path.win32.join(home, '.codex', 'hooks.json');
    assert.equal(resolveHookFilePath(codexHook, { scope: 'user', home, root }, path.win32), 'C:\\Users\\me\\.codex\\hooks.json');
    assert.equal(resolveHookFilePath('\\\\server\\codex\\hooks.json', { scope: 'user', home, root }, path.win32), '\\\\server\\codex\\hooks.json');
    assert.equal(resolveHookFilePath('.cursor/hooks.json', { scope: 'user', home, root }, path.win32), 'C:\\Users\\me\\.cursor\\hooks.json');
    assert.equal(resolveHookFilePath('.github/hooks/brainmcp.json', { scope: 'project', home, root }, path.win32), 'D:\\work\\project\\.github\\hooks\\brainmcp.json');
    assert.equal(resolveHookFilePath('/home/me/.codex/hooks.json', { scope: 'user', home: '/home/me', root: '/work' }, path.posix), '/home/me/.codex/hooks.json');
    assert.equal(resolveHookFilePath('.claude/settings.json', { scope: 'project', home: '/home/me', root: '/work' }, path.posix), '/work/.claude/settings.json');
  });

  it('resolves the VS Code user mcp.json per platform, ignoring a relative XDG_CONFIG_HOME', () => {
    const winHome = 'C:\\Users\\me';
    const roaming = 'C:\\Users\\me\\AppData\\Roaming\\Code\\User\\mcp.json';
    assert.equal(vscodeUserConfigPath(winHome, { APPDATA: 'D:\\Profiles\\me\\Roaming' }, 'win32', path.win32), 'D:\\Profiles\\me\\Roaming\\Code\\User\\mcp.json');
    assert.equal(vscodeUserConfigPath(winHome, { APPDATA: '   ' }, 'win32', path.win32), roaming);
    assert.equal(vscodeUserConfigPath(winHome, {}, 'win32', path.win32), roaming);
    // Windows never reads XDG_CONFIG_HOME.
    assert.equal(vscodeUserConfigPath(winHome, { XDG_CONFIG_HOME: 'C:\\xdg' }, 'win32', path.win32), roaming);

    const home = '/home/me';
    const defaultXdg = '/home/me/.config/Code/User/mcp.json';
    for (const platform of ['linux', 'freebsd'] as const) {
      assert.equal(vscodeUserConfigPath(home, { XDG_CONFIG_HOME: '/srv/xdg' }, platform, path.posix), '/srv/xdg/Code/User/mcp.json');
      assert.equal(vscodeUserConfigPath(home, { XDG_CONFIG_HOME: ' /srv/xdg ' }, platform, path.posix), '/srv/xdg/Code/User/mcp.json');
      assert.equal(vscodeUserConfigPath(home, {}, platform, path.posix), defaultXdg);
      assert.equal(vscodeUserConfigPath(home, { XDG_CONFIG_HOME: '' }, platform, path.posix), defaultXdg);
      // The XDG spec: a relative path in these variables is invalid and ignored.
      assert.equal(vscodeUserConfigPath(home, { XDG_CONFIG_HOME: 'relative/xdg' }, platform, path.posix), defaultXdg);
    }
    assert.equal(
      vscodeUserConfigPath(home, { XDG_CONFIG_HOME: '/srv/xdg' }, 'darwin', path.posix),
      '/home/me/Library/Application Support/Code/User/mcp.json'
    );
  });
});

describe('brainmcp init and remove', () => {
  it('rejects a workspace slug before writing a binding agents cannot use', async () => {
    const root = await project();
    const input = commandOptions(root, { client: 'generic', workspace: 'my-team' });
    for (const command of [init, initAll, printConfig, doctor]) {
      await assert.rejects(command(input.options), /--workspace must be the workspace UUID, not its slug/);
    }
    assert.deepEqual(await readdir(root), []);
    assert.deepEqual(input.messages, []);
  });

  it('preserves workspace bindings and text around managed guidance when upgrading', async () => {
    for (const client of ['generic', 'cursor', 'antigravity'] as const) {
      const root = await project();
      const input = commandOptions(root, { client, workspace: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' });
      await init(input.options);
      const relative = client === 'cursor' ? '.cursor/rules/brainmcp-workspace.mdc'
        : client === 'antigravity' ? '.agents/rules/brainmcp.md' : 'AGENTS.md';
      const path = join(root, relative);
      const original = await readFile(path, 'utf8');
      await writeFile(path, `${original}\nKeep this project convention.\n`);
      await init({ ...input.options, workspace: undefined });
      const refreshed = await readFile(path, 'utf8');
      assert.match(refreshed, /Workspace id: aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/);
      assert.match(refreshed, /Keep this project convention/);
      await init({ ...input.options, workspace: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' });
      assert.match(await readFile(path, 'utf8'), /Workspace id: bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/);
      await writeFile(path, refreshed.replace('<!-- brainmcp:managed:end -->', ''));
      await assert.rejects(init(input.options), /conflicting manual BrainMCP markers/);
      assert.equal(await readFile(path, 'utf8'), refreshed.replace('<!-- brainmcp:managed:end -->', ''));
    }
  });

  it('adds Cursor MCP and an .mdc rule without OAuth secrets', async () => {
    const root = await project();
    await mkdir(join(root, '.cursor'), { recursive: true });
    await writeFile(join(root, '.cursor/mcp.json'), await fixture('cursor-mcp.jsonc'));
    await chmod(join(root, '.cursor/mcp.json'), 0o600);
    const input = commandOptions(root, { client: 'cursor', workspace: '11111111-1111-4111-8111-111111111111' });

    await init(input.options);

    const config = await readText(join(root, '.cursor/mcp.json'));
    const rule = await readText(join(root, '.cursor/rules/brainmcp-workspace.mdc'));
    const hooks = await readText(join(root, '.cursor/hooks.json'));
    assert.match(config ?? '', /"brain"/);
    assert.match(config ?? '', /"local-tools"/);
    assert.match(config ?? '', /Keep this hand-maintained server/);
    assert.equal((await stat(join(root, '.cursor/mcp.json'))).mode & 0o777, 0o600);
    assert.doesNotMatch(config ?? '', /secret|token|refresh/i);
    assert.match(rule ?? '', /^---\n/);
    assert.match(rule ?? '', /brainmcp:managed:start/);
    assert.match(rule ?? '', /Workspace id: 11111111-1111-4111-8111-111111111111/);
    for (const event of [
      'sessionStart',
      'beforeSubmitPrompt',
      'postToolUse',
      'afterAgentResponse',
      'preCompact',
      'sessionEnd',
    ]) {
      assert.match(hooks ?? '', new RegExp(`"${event}"`));
    }
    // A committed hook file names no path from this machine; the runtime stays in this user's home.
    assert.equal((hooks ?? '').includes(root), false);
    assert.ok(await readText(join(root, '.test-home/.brainmcp/runtime/brainmcp-hook-runtime.mjs')));
    assert.match(input.messages.join('\n'), /Next steps:/);
    assert.match(input.messages.join('\n'), /verify this connection without writing anything/);
    assert.match(input.messages.join('\n'), /Do not create proposals, claim digests, enable capture/);
    assert.match(
      input.messages.join('\n'),
      /npx --yes @brainmcp\/brainmcp@latest doctor --workspace 11111111-1111-4111-8111-111111111111 --client cursor/
    );

    const frontmatter = rule?.match(/^---\n[\s\S]*?\n---/)?.[0];
    assert.ok(frontmatter);
    await writeFile(
      join(root, '.cursor/rules/brainmcp-workspace.mdc'),
      `${frontmatter}\n\n${rule}`
    );
    await init(input.options);
    assert.equal(await readText(join(root, '.cursor/mcp.json')), config);
    assert.equal(await readText(join(root, '.cursor/rules/brainmcp-workspace.mdc')), rule);
  });

  it('adds Antigravity mcp_config.json and an always-on workspace rule', async () => {
    const root = await project();
    const input = commandOptions(root, { client: 'antigravity', workspace: '22222222-2222-4222-8222-222222222222' });

    await init(input.options);

    const config = await readText(join(root, '.agents/mcp_config.json'));
    const rule = await readText(join(root, '.agents/rules/brainmcp.md'));
    assert.match(config ?? '', /"serverUrl":\s*"https:\/\/mcp\.brainmcp\.ai\/mcp"/);
    assert.match(config ?? '', /"clientId":\s*"antigravity"/);
    assert.doesNotMatch(config ?? '', /"url"/);
    assert.match(rule ?? '', /^---\n/);
    assert.match(rule ?? '', /trigger: always_on/);
    assert.match(rule ?? '', /brainmcp:managed:start/);
    assert.match(rule ?? '', /Workspace id: 22222222-2222-4222-8222-222222222222/);
    assert.equal(await readText(join(root, 'AGENTS.md')), undefined);

    const doctorMessages: string[] = [];
    await doctor({
      ...input.options,
      output: (message) => doctorMessages.push(message),
      fetch: healthyDoctorFetch,
    });
    assert.ok(doctorMessages.some((message) => message.includes('always-on Antigravity workspace rule')));

    await remove(input.options);
    assert.equal(await readText(join(root, '.agents/mcp_config.json')), undefined);
    assert.equal(await readText(join(root, '.agents/rules/brainmcp.md')), undefined);
  });

  it('removes a legacy Antigravity serverUrl-only brain entry', async () => {
    const root = await project();
    await mkdir(join(root, '.agents/rules'), { recursive: true });
    await writeFile(
      join(root, '.agents/mcp_config.json'),
      JSON.stringify(
        {
          mcpServers: {
            other: { command: 'keep' },
            brain: { serverUrl: 'https://mcp.brainmcp.ai/mcp' },
          },
        },
        null,
        2
      )
    );
    await writeFile(
      join(root, '.agents/rules/brainmcp.md'),
      [
        '---',
        'trigger: always_on',
        '---',
        '',
        '<!-- brainmcp:managed:start version=2026.08.12 -->',
        'x',
        '<!-- brainmcp:managed:end -->',
        '',
      ].join('\n')
    );
    const input = commandOptions(root, { client: 'antigravity' });

    await remove(input.options);

    const config = await readText(join(root, '.agents/mcp_config.json'));
    assert.match(config ?? '', /"other"/);
    assert.doesNotMatch(config ?? '', /"brain"/);
  });

  it('is idempotent and preserves a TOML configuration fixture', async () => {
    const root = await project();
    await mkdir(join(root, '.codex'), { recursive: true });
    await writeFile(join(root, '.codex/config.toml'), await fixture('codex-config.toml'));
    await writeFile(join(root, 'AGENTS.md'), await fixture('agents.md'));
    const input = commandOptions(root, { client: 'codex' });

    await init(input.options);
    const first = await readText(join(root, '.codex/config.toml'));
    assert.match(await readText(join(root, 'AGENTS.md')) ?? '', /brainmcp:managed:start/);
    assert.equal(await readText(join(root, '.codex/AGENTS.md')), undefined);
    await init(input.options);
    assert.equal(await readText(join(root, '.codex/config.toml')), first);
    assert.match(first ?? '', /model = "gpt-5"/);
    assert.match(first ?? '', /brainmcp:managed:start/);
  });

  it('removes only managed configuration and leaves manual instructions', async () => {
    const root = await project();
    await writeFile(join(root, 'AGENTS.md'), await fixture('agents.md'));
    const input = commandOptions(root, { client: 'generic' });
    await init(input.options);
    await remove(input.options);

    assert.equal(await readText(join(root, '.mcp.json')), undefined);
    const agents = await readText(join(root, 'AGENTS.md'));
    assert.match(agents ?? '', /Keep this sentence/);
    assert.doesNotMatch(agents ?? '', /brainmcp:managed:start/);
  });

  it('repairs the reserved brain entry while preserving sibling servers', async () => {
    const root = await project();
    await writeFile(join(root, '.mcp.json'), JSON.stringify({
      mcpServers: {
        other: { command: 'keep' },
        brain: { command: 'corrupted' },
      },
    }, null, 2));

    await init(commandOptions(root, { client: 'generic' }).options);

    const repaired = await readText(join(root, '.mcp.json'));
    assert.match(repaired ?? '', /"other"/);
    assert.match(repaired ?? '', /"generic-mcp"/);
    assert.doesNotMatch(repaired ?? '', /"corrupted"/);
  });

  it('adds the brain entry after a trailing JSONC comment and removes it back to the original bytes', async () => {
    const root = await project();
    const original = '{\n  "mcpServers": {\n    "other": { "command": "keep" } // team server\n  }\n}\n';
    await writeFile(join(root, '.mcp.json'), original);
    const input = commandOptions(root, { client: 'generic' });

    await init(input.options);
    const written = await readText(join(root, '.mcp.json')) ?? '';
    assert.match(written, /"other": \{ "command": "keep" \}, \/\/ team server\n/);
    assert.deepEqual(Object.keys(parseJsonc(written).mcpServers as object), ['other', 'brain']);

    await remove(input.options);
    assert.equal(await readText(join(root, '.mcp.json')), original);
  });

  it('refuses a planned JSON/JSONC edit that no longer parses, before writing anything', () => {
    assert.throws(
      () => assertPlannedJsonParses([{ path: '/repo/.mcp.json', before: '{}\n', after: '{\n  "a": 1 // note,\n  "b": 2\n}\n' }]),
      (error: unknown) => error instanceof CliConfigurationError && /Refusing to write \/repo\/\.mcp\.json/.test(error.message)
    );
    assert.doesNotThrow(() => assertPlannedJsonParses([
      { path: '/repo/AGENTS.md', before: undefined, after: 'not { json' },
      { path: '/repo/.cursor/mcp.json', before: '{}\n', after: undefined },
      { path: '/repo/.claude/settings.json', before: undefined, after: '{\n  // ok\n  "hooks": {},\n}\n' },
    ]));
  });

  it('restores dedicated guidance files to defaults on later installs', async () => {
    const root = await project();
    const input = commandOptions(root, { client: 'cursor', workspace: '33333333-3333-4333-8333-333333333333' });
    const path = join(root, '.cursor/rules/brainmcp-workspace.mdc');

    await init(input.options);
    const expected = await readText(path);
    await writeFile(path, '---\nalwaysApply: false\n---\n\ncorrupted instructions\n');
    await init(input.options);
    assert.equal(await readText(path), expected);
    await init(input.options);
    assert.equal(await readText(path), expected);
  });

  it('removes a generated Cursor rule instead of leaving empty frontmatter', async () => {
    const root = await project();
    const input = commandOptions(root, { client: 'cursor' });
    await init(input.options);
    await remove(input.options);

    assert.equal(await readText(join(root, '.cursor/rules/brainmcp-workspace.mdc')), undefined);
  });

  it('uses each host\'s actual user-scope paths and honors CODEX_HOME', async () => {
    const root = await project();
    const home = await project();
    const codexHome = join(home, 'custom-codex-home');
    const input = commandOptions(root, {
      scope: 'user',
      home,
      env: { CODEX_HOME: codexHome },
      platform: 'darwin',
    });

    await initAll(input.options);

    const setupOutput = input.messages.join('\n');
    assert.match(
      setupOutput,
      /Keep the reserved brain server in exactly one MCP config scope per client \(project or user\), then restart or reopen Claude Code, Cursor, Codex, VS Code \(Copilot Chat\), GitHub Copilot CLI, Antigravity/
    );
    assert.match(setupOutput, /codex mcp login brain/);
    assert.match(setupOutput, /run \/mcp, select brain/);
    assert.match(setupOutput, /Settings → Customizations and Authenticate brain/);
    assert.match(setupOutput, /agy run \/mcp/);
    assert.match(setupOutput, /mcp auth brain/);
    assert.match(setupOutput, /Use brain to verify this connection without writing anything/);
    assert.match(setupOutput, /start small: ask the connected agent to save one fact/);
    assert.match(setupOutput, /paste this optional bootstrap command/);
    assert.match(setupOutput, /most detailed durable shared context/);
    assert.match(setupOutput, /exact paths, commands, boundaries, current status, caveats, and rationale/);
    assert.match(setupOutput, /whether it was auto-applied or awaits Review/);
    assert.match(setupOutput, /Nothing is saved until the proposal is applied/);
    assert.match(setupOutput, /Safe to rerun: init restores the selected release defaults/);
    for (const client of ['claude-code', 'cursor', 'codex', 'vscode', 'copilot', 'antigravity']) {
      assert.match(
        setupOutput,
        new RegExp(`doctor --client ${client} --scope user`)
      );
    }

    assert.match(await readText(join(home, '.claude.json')) ?? '', /"brain"/);
    assert.match(await readText(join(home, '.claude/CLAUDE.md')) ?? '', /brainmcp:managed:start/);
    assert.match(await readText(join(home, '.cursor/mcp.json')) ?? '', /"brain"/);
    assert.match(
      await readText(join(home, '.cursor/rules/brainmcp-workspace.mdc')) ?? '',
      /brainmcp:managed:start/
    );
    assert.match(await readText(join(codexHome, 'config.toml')) ?? '', /\[mcp_servers\.brain\]/);
    assert.match(await readText(join(codexHome, 'AGENTS.md')) ?? '', /brainmcp:managed:start/);
    assert.match(
      await readText(join(home, 'Library/Application Support/Code/User/mcp.json')) ?? '',
      /"brain"/
    );
    assert.match(
      await readText(join(home, '.copilot/mcp-config.json')) ?? '',
      /"tools":\s*\[\s*"\*"/
    );
    const vscodeInstructions = await readText(
      join(home, '.copilot/instructions/brainmcp.instructions.md')
    );
    assert.match(vscodeInstructions ?? '', /applyTo: "\*\*"/);
    assert.match(
      await readText(join(home, '.gemini/config/mcp_config.json')) ?? '',
      /"serverUrl":\s*"https:\/\/mcp\.brainmcp\.ai\/mcp"/
    );
    assert.match(
      await readText(join(home, '.gemini/config/mcp_config.json')) ?? '',
      /"clientId":\s*"antigravity"/
    );
    assert.match(
      await readText(join(home, '.gemini/GEMINI.md')) ?? '',
      /brainmcp:managed:start/
    );
    assert.equal(await readText(join(home, '.gemini/config/AGENTS.md')), undefined);
    assert.equal(await readText(join(home, '.mcp.json')), undefined);
    assert.equal(await readText(join(home, 'AGENTS.md')), undefined);
    assert.equal(await readText(join(home, '.vscode/mcp.json')), undefined);

    await initAll(input.options);
    assert.equal(
      await readText(join(home, '.copilot/instructions/brainmcp.instructions.md')),
      vscodeInstructions
    );
    // Codex runs init's hooks only after the user trusts them.
    const untrusted: string[] = [];
    await doctor({ ...input.options, client: 'codex', output: (message) => untrusted.push(message), fetch: healthyDoctorFetch })
      .catch(() => undefined);
    assert.ok(untrusted.some((line) => line.startsWith('✗ Codex hook trust:') && line.includes('SessionStart')), untrusted.join('\n'));
    // "Trust all and continue": one trust record per handler, keyed by the hooks.json path.
    const codexHooksPath = join(codexHome, 'hooks.json');
    const trust = managedHookPositions(JSON.parse(await readText(codexHooksPath) ?? '{}')).map(({ event, group, handler }) =>
      `\n[hooks.state."${codexHooksPath}:${codexHookEventLabel(event)}:${group}:${handler}"]\ntrusted_hash = "sha256:fixture"\n`).join('');
    await writeFile(join(codexHome, 'config.toml'), `${await readText(join(codexHome, 'config.toml'))}${trust}`);
    for (const client of ['claude-code', 'cursor', 'codex', 'vscode', 'copilot', 'antigravity'] as const) {
      const messages: string[] = [];
      try {
        await doctor({
          ...input.options,
          client,
          output: (message) => messages.push(message),
          fetch: healthyDoctorFetch,
        });
      } catch (error) {
        throw new Error(`${client} doctor failed:\n${messages.join('\n')}`, { cause: error });
      }
    }
  });

  it('honors CLAUDE_CONFIG_DIR for Claude Code user scope in init, doctor and remove', async () => {
    const root = await project();
    const home = await project();
    const configDir = join(home, 'custom-claude');
    const input = commandOptions(root, { client: 'claude-code', scope: 'user', home, env: { CLAUDE_CONFIG_DIR: configDir } });

    await init(input.options);
    assert.match(await readText(join(configDir, '.claude.json')) ?? '', /"brain"/);
    assert.match(await readText(join(configDir, 'CLAUDE.md')) ?? '', /brainmcp:managed:start/);
    assert.match(await readText(join(configDir, 'settings.json')) ?? '', /"SessionStart"/);
    for (const unused of ['.claude.json', '.claude/CLAUDE.md', '.claude/settings.json']) {
      assert.equal(await readText(join(home, unused)), undefined, unused);
    }

    const messages: string[] = [];
    await doctor({ ...input.options, output: (message) => messages.push(message), fetch: healthyDoctorFetch });
    const report = messages.join('\n');
    assert.ok(report.includes(join(configDir, '.claude.json')), report);
    assert.ok(report.includes(join(configDir, 'CLAUDE.md')), report);

    await remove(input.options);
    for (const written of ['.claude.json', 'CLAUDE.md', 'settings.json']) {
      assert.equal(await readText(join(configDir, written)), undefined, written);
    }
  });

  it('merges shared project guidance when initializing all named clients', async () => {
    const root = await project();
    const input = commandOptions(root, { workspace: '44444444-4444-4444-8444-444444444444' });

    await initAll(input.options);

    const claudeConfig = await readText(join(root, '.mcp.json'));
    const cursorConfig = await readText(join(root, '.cursor/mcp.json'));
    const vscodeConfig = await readText(join(root, '.vscode/mcp.json'));
    const antigravityConfig = await readText(join(root, '.agents/mcp_config.json'));
    const antigravityRule = await readText(join(root, '.agents/rules/brainmcp.md'));
    const agents = await readText(join(root, 'AGENTS.md'));
    assert.equal((agents?.match(/brainmcp:managed:start/g) ?? []).length, 1);
    assert.match(agents ?? '', /Workspace id: 44444444-4444-4444-8444-444444444444/);
    assert.equal(await readText(join(root, '.codex/AGENTS.md')), undefined);
    assert.match(vscodeConfig ?? '', /"servers"/);
    assert.match(antigravityConfig ?? '', /"serverUrl"/);
    assert.match(antigravityConfig ?? '', /"clientId":\s*"antigravity"/);
    assert.match(antigravityRule ?? '', /trigger: always_on/);
    assert.match(antigravityRule ?? '', /Workspace id: 44444444-4444-4444-8444-444444444444/);
    assert.match(
      await readText(join(root, '.github/copilot-instructions.md')) ?? '',
      /Workspace id: 44444444-4444-4444-8444-444444444444/
    );
    assert.doesNotMatch(claudeConfig ?? '', /"tools"/);

    await initAll(input.options);
    assert.equal(await readText(join(root, '.mcp.json')), claudeConfig);
    assert.equal(await readText(join(root, '.cursor/mcp.json')), cursorConfig);
    assert.equal(await readText(join(root, '.vscode/mcp.json')), vscodeConfig);
    assert.equal(await readText(join(root, '.agents/mcp_config.json')), antigravityConfig);
    assert.equal(await readText(join(root, '.agents/rules/brainmcp.md')), antigravityRule);
  });

  it('does not treat a shared .agents skills directory as Antigravity', async () => {
    const root = await project();
    await mkdir(join(root, '.agents/skills'), { recursive: true });
    await mkdir(join(root, '.cursor'), { recursive: true });
    assert.deepEqual(await detectClients(root), ['cursor']);
  });

  it('detects Antigravity from mcp_config.json or a rules directory', async () => {
    const withConfig = await project();
    await mkdir(join(withConfig, '.agents'), { recursive: true });
    await writeFile(join(withConfig, '.agents/mcp_config.json'), '{}\n');
    assert.deepEqual(await detectClients(withConfig), ['antigravity']);

    const withRules = await project();
    await mkdir(join(withRules, '.agents/rules'), { recursive: true });
    assert.deepEqual(await detectClients(withRules), ['antigravity']);
  });

  it('detects GitHub Copilot from its project instruction file', async () => {
    const root = await project();
    await mkdir(join(root, '.github'), { recursive: true });
    await writeFile(join(root, '.github/copilot-instructions.md'), 'Use project conventions.\n');
    assert.deepEqual(await detectClients(root), ['copilot']);
  });

  it('keeps shared VS Code and Copilot user guidance until both configs are removed', async () => {
    const root = await project();
    const home = await project();
    const input = commandOptions(root, {
      scope: 'user',
      home,
      platform: 'darwin',
    });
    await initAll(input.options);
    const guidancePath = join(home, '.copilot/instructions/brainmcp.instructions.md');

    await remove({ ...input.options, client: 'vscode' });
    assert.match(await readText(guidancePath) ?? '', /brainmcp:managed:start/);

    await remove({ ...input.options, client: 'copilot' });
    assert.equal(await readText(guidancePath), undefined);
  });

  it('keeps the portable Claude/Copilot project server until both managed setups are removed', async () => {
    const root = await project();
    const input = commandOptions(root, { client: 'claude-code', workspace: '55555555-5555-4555-8555-555555555555' });
    await init(input.options);
    await init({ ...input.options, client: 'copilot' });

    const configPath = join(root, '.mcp.json');
    assert.match(await readText(configPath) ?? '', /"brain"/);
    await remove({ ...input.options, client: 'claude-code' });
    assert.match(await readText(configPath) ?? '', /"brain"/);
    assert.equal(await readText(join(root, 'CLAUDE.md')), undefined);
    assert.match(
      await readText(join(root, '.github/copilot-instructions.md')) ?? '',
      /brainmcp:managed:start/
    );

    await remove({ ...input.options, client: 'copilot' });
    assert.equal(await readText(configPath), undefined);
  });

  it('migrates stale Antigravity user guidance out of ~/.gemini/config/AGENTS.md', async () => {
    const root = await project();
    const home = await project();
    await mkdir(join(home, '.gemini/config'), { recursive: true });
    await writeFile(
      join(home, '.gemini/config/AGENTS.md'),
      [
        'Keep this sentence.',
        '',
        '<!-- brainmcp:managed:start version=2026.08.01 -->',
        'old instructions',
        '<!-- brainmcp:managed:end -->',
        '',
      ].join('\n')
    );
    const input = commandOptions(root, {
      client: 'antigravity',
      scope: 'user',
      home,
      platform: 'darwin',
    });

    await init(input.options);

    assert.match(await readText(join(home, '.gemini/GEMINI.md')) ?? '', /brainmcp:managed:start/);
    const stale = await readText(join(home, '.gemini/config/AGENTS.md'));
    assert.match(stale ?? '', /Keep this sentence/);
    assert.doesNotMatch(stale ?? '', /brainmcp:managed:start/);
  });

  it('upserts Antigravity user guidance into existing GEMINI.md', async () => {
    const root = await project();
    const home = await project();
    await mkdir(join(home, '.gemini'), { recursive: true });
    await writeFile(join(home, '.gemini/GEMINI.md'), 'Personal style rules.\n');
    const input = commandOptions(root, {
      client: 'antigravity',
      scope: 'user',
      home,
      platform: 'darwin',
    });

    await init(input.options);

    const gemini = await readText(join(home, '.gemini/GEMINI.md'));
    assert.match(gemini ?? '', /Personal style rules/);
    assert.match(gemini ?? '', /brainmcp:managed:start/);
    assert.doesNotMatch(gemini ?? '', /trigger: always_on/);
  });
});

describe('project-scope init writes hook files a team can commit', () => {
  const projectHookFiles = {
    cursor: '.cursor/hooks.json',
    'claude-code': '.claude/settings.json',
    codex: '.codex/hooks.json',
    vscode: '.github/hooks/brainmcp.json',
  } as const;
  type HookClient = keyof typeof projectHookFiles;
  const hookClients = Object.keys(projectHookFiles) as HookClient[];
  const isolated = { env: {}, platform: 'darwin' as const };

  async function snapshot(root: string): Promise<Map<string, string>> {
    const entries = await readdir(root, { recursive: true, withFileTypes: true });
    return new Map(await Promise.all(entries.filter((entry) => entry.isFile()).map(async (entry) => {
      const file = join(entry.parentPath, entry.name);
      return [file, await readFile(file, 'utf8')] as const;
    })));
  }

  function hookCommands(text: string | undefined): string[] {
    const hooks = (parseJsonc(text ?? '{}').hooks ?? {}) as Record<string, Array<Record<string, any>>>;
    return Object.values(hooks).flat().flatMap((entry) => entry.hooks ?? [entry]).map((handler) => String(handler.command));
  }

  it('writes no path from this home or project into any project file, for every client', async () => {
    for (const client of CLIENT_IDS) {
      const root = await project();
      const home = await project();
      // Grok Build is held behind its preview flag until checked in a real Grok Build; cover it anyway.
      const env = client === 'grok-build' ? { BRAINMCP_GROK_BUILD_PREVIEW: '1' } : isolated.env;
      await init(commandOptions(root, { client, home, ...isolated, env, writeBackNudge: client === 'claude-code' }).options);
      const written = await snapshot(root);
      assert.ok(written.size >= 2, client);
      for (const [file, text] of written) {
        assert.equal(text.includes(home), false, `${client}: ${file} names this user's home`);
        assert.equal(text.includes(root), false, `${client}: ${file} names this project's path`);
      }
    }
  });

  it('points every hook at the runtime each machine has and still installs this user\'s', async () => {
    for (const client of hookClients) {
      const root = await project();
      const home = await project();
      await init(commandOptions(root, { client, home, ...isolated }).options);
      const commands = hookCommands(await readText(join(root, projectHookFiles[client])));
      assert.ok(commands.length >= 4, client);
      for (const command of commands) assert.ok(command.startsWith(`node ${PROJECT_HOOK_RUNTIME} ${client} `), command);
      assert.ok(await readText(join(home, '.brainmcp/runtime/brainmcp-hook-runtime.mjs')), client);
      assert.ok(await readText(join(home, '.brainmcp/runtime', `v${cliVersion}`, 'brainmcp-hook-runtime.mjs')), client);
    }
  });

  it('leaves a teammate\'s init with nothing to change in the project', async () => {
    for (const client of hookClients) {
      const root = await project();
      await init(commandOptions(root, { client, home: await project(), ...isolated }).options);
      const committed = await snapshot(root);
      await init(commandOptions(root, { client, home: await project(), ...isolated }).options);
      assert.deepEqual(await snapshot(root), committed, client);
    }
  });

  it('repairs a committed hook file that names another user\'s runtime, keeping the team\'s own hook', async () => {
    const staleRuntime = '/Users/alice/.brainmcp/runtime/brainmcp-hook-runtime.mjs';
    const teamHook = { type: 'command', command: 'echo team-hook' };
    const stale: Record<HookClient, unknown> = {
      cursor: upsertCursorManagedHooks({ hooks: { postToolUse: [teamHook] } }, staleRuntime),
      'claude-code': upsertClaudeManagedHooks({ hooks: { PostToolUse: [{ hooks: [teamHook] }] } }, staleRuntime),
      codex: upsertCodexManagedHooks({ hooks: { PostToolUse: [{ hooks: [teamHook] }] } }, staleRuntime),
      vscode: upsertVsCodeManagedHooks({ hooks: { PostToolUse: [teamHook] } }, staleRuntime),
    };
    for (const client of hookClients) {
      const root = await project();
      const file = join(root, projectHookFiles[client]);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, `${JSON.stringify(stale[client], null, 2)}\n`);
      await init(commandOptions(root, { client, home: await project(), ...isolated }).options);
      const repaired = await readText(file);
      assert.doesNotMatch(repaired ?? '', /\/Users\/alice/, client);
      const commands = hookCommands(repaired);
      assert.deepEqual(commands.filter((command) => !command.startsWith(`node ${PROJECT_HOOK_RUNTIME} `)), ['echo team-hook'], client);
    }
  });

  it('keeps the runtime shim\'s path at user scope, where the file is not shared', async () => {
    const userHookFiles: Record<HookClient, string> = { ...projectHookFiles, vscode: '.copilot/hooks/brainmcp.json' };
    for (const client of hookClients) {
      const root = await project();
      const home = await project();
      await init(commandOptions(root, { client, home, scope: 'user', ...isolated }).options);
      const commands = hookCommands(await readText(join(home, userHookFiles[client])));
      assert.ok(commands.length >= 4, client);
      for (const command of commands) assert.ok(command.includes(join(home, '.brainmcp/runtime/brainmcp-hook-runtime.mjs')), command);
    }
  });
});

describe('brainmcp remove touches only what BrainMCP wrote', () => {
  const hookClients = ['cursor', 'claude-code', 'codex', 'vscode'] as const;
  type HookClient = (typeof hookClients)[number];

  function hookFile(client: HookClient, scope: 'project' | 'user', root: string, home: string): string {
    const base = scope === 'user' ? home : root;
    switch (client) {
      case 'cursor': return join(base, '.cursor/hooks.json');
      case 'claude-code': return join(base, '.claude/settings.json');
      case 'codex': return join(base, '.codex/hooks.json');
      case 'vscode': return join(base, scope === 'user' ? '.copilot/hooks/brainmcp.json' : '.github/hooks/brainmcp.json');
    }
  }

  async function setup(client: HookClient, scope: 'project' | 'user' = 'project') {
    const root = await project();
    const home = await project();
    // A fixed env and platform keep user scope away from the real CODEX_HOME and VS Code profile.
    const input = commandOptions(root, { client, scope, home, env: {}, platform: 'darwin' });
    return { root, home, input, path: hookFile(client, scope, root, home) };
  }

  async function writeHookFile(path: string, text: string): Promise<void> {
    await mkdir(path.slice(0, path.lastIndexOf('/')), { recursive: true });
    await writeFile(path, text);
  }

  async function siblings(path: string): Promise<string[]> {
    return readdir(path.slice(0, path.lastIndexOf('/')));
  }

  it('leaves hook files without a managed entry untouched, at project and user scope', async () => {
    for (const client of hookClients) {
      for (const scope of ['project', 'user'] as const) {
        for (const text of ['{}\n', '{ "version": 1 }\n', '{\n  "hooks": {}\n}\n', '{"hooks":{"Stop":[],"stop":[]}}', '  \n', '']) {
          const { input, path } = await setup(client, scope);
          await writeHookFile(path, text);
          await remove(input.options);
          assert.deepEqual(input.messages, ['No BrainMCP-managed configuration found.'], `${client} ${scope} ${JSON.stringify(text)}`);
          assert.equal(await readText(path), text);
          assert.deepEqual(await siblings(path), [path.slice(path.lastIndexOf('/') + 1)], 'no backup is written');
        }
      }
    }
  });

  it('deletes a hook file that init created from nothing', async () => {
    for (const client of hookClients) {
      for (const scope of ['project', 'user'] as const) {
        const { input, path } = await setup(client, scope);
        await init(input.options);
        assert.ok(await readText(path), `${client} ${scope} init writes hooks`);
        input.messages.length = 0;
        await remove(input.options);
        assert.equal(await readText(path), undefined, `${client} ${scope}`);
        assert.match(input.messages.at(-1) ?? '', /^Removed BrainMCP-managed /);
      }
    }
  });

  it('restores user hooks byte for byte after init then remove', async () => {
    // User entries inside a Brain event are written in the canonical 2-space
    // JSON layout that event rewrites use; everything else may be formatted freely.
    const fixtures: Record<HookClient, string> = {
      'claude-code': [
        '{',
        '  // Project settings; keep this comment.',
        '  "model": "opus",',
        '  "hooks": {',
        '    "SessionStart": [',
        '      {',
        '        "matcher": "startup",',
        '        "hooks": [',
        '          {',
        '            "type": "command",',
        '            "command": "echo user-start"',
        '          }',
        '        ]',
        '      }',
        '    ],',
        '    "PreToolUse": [{ "matcher": "Bash", "hooks": [{ "type": "command", "command": "echo user-tool" }] }]',
        '  },',
        '  "permissions": { "allow": [] }',
        '}',
        '',
      ].join('\n'),
      cursor: [
        '{',
        '  "version": 1,',
        '  "hooks": {',
        '    "beforeShellExecution": [{ "command": "./audit.sh" }],',
        '    "sessionStart": [',
        '      {',
        '        "command": "./user-start.sh"',
        '      }',
        '    ]',
        '  }',
        '}',
        '',
      ].join('\n'),
      codex: [
        '{',
        '  "hooks": {',
        '    "Stop": [{ "hooks": [{ "type": "command", "command": "echo user-stop" }] }]',
        '  }',
        '}',
        '',
      ].join('\n'),
      vscode: [
        '{',
        '  "hooks": {',
        '    "PreToolUse": [{ "type": "command", "command": "./check.sh", "timeout": 5 }],',
        '    "PostToolUse": [',
        '      {',
        '        "type": "command",',
        '        "command": "./format.sh"',
        '      }',
        '    ]',
        '  },',
        '  "notes": "keep"',
        '}',
        '',
      ].join('\n'),
    };
    for (const client of hookClients) {
      const { input, path } = await setup(client);
      await writeHookFile(path, fixtures[client]);
      await init(input.options);
      assert.match(await readText(path) ?? '', /brainmcp-hook-runtime/);
      await remove(input.options);
      assert.equal(await readText(path), fixtures[client], client);
    }
  });

  it('removes only the hooks it added from settings with other keys, leaving no empty hooks object', async () => {
    const { input, path } = await setup('claude-code');
    const original = '{\n  "model": "opus",\n  "permissions": {\n    "allow": []\n  }\n}\n';
    await writeHookFile(path, original);
    await init({ ...input.options, writeBackNudge: true });
    await remove(input.options);
    assert.equal(await readText(path), original);

    // A hook the user added after install sits after the Brain events; removing
    // those leaves no blank, indented lines in front of it.
    const userHook = [{ hooks: [{ type: 'command', command: 'echo notify' }] }];
    await init(input.options);
    await writeFile(path, upsertJsoncPath(await readText(path), ['hooks', 'Notification'], userHook));
    await remove(input.options);
    assert.equal(await readText(path), upsertJsoncPath(original, ['hooks', 'Notification'], userHook));

    // An empty user array elsewhere is not BrainMCP's to drop, so the file stays.
    const withEmptyEvent = await setup('claude-code');
    const emptyEvent = '{\n  "hooks": {\n    "Notification": []\n  }\n}\n';
    await writeHookFile(withEmptyEvent.path, emptyEvent);
    await init(withEmptyEvent.input.options);
    await remove(withEmptyEvent.input.options);
    assert.equal(await readText(withEmptyEvent.path), emptyEvent);
  });

  it('removes entries from earlier releases marked with the legacy _managed tag', async () => {
    const runtime = '/Users/me/.brainmcp/runtime/v0.1.5/brainmcp-hook-runtime.mjs';
    const claude = await setup('claude-code');
    const userGroup = { matcher: 'startup', hooks: [{ type: 'command', command: 'echo user-start' }] };
    await writeHookFile(claude.path, `${JSON.stringify({
      hooks: {
        SessionStart: [
          userGroup,
          { _managed: 'brainmcp:managed:hook:v2026.08.01', matcher: 'startup', hooks: [{ type: 'command', command: `node '${runtime}' claude-code SessionStart` }] },
        ],
        PreCompact: [
          { _managed: 'brainmcp:managed:hook:v2026.08.01', hooks: [{ type: 'command', command: `node '${runtime}' claude-code PreCompact` }] },
        ],
      },
    }, null, 2)}\n`);
    await remove(claude.input.options);
    assert.equal(await readText(claude.path), `${JSON.stringify({ hooks: { SessionStart: [userGroup] } }, null, 2)}\n`);

    const cursor = await setup('cursor');
    await writeHookFile(cursor.path, `${JSON.stringify({
      version: 1,
      hooks: { sessionStart: [{ _managed: 'brainmcp:managed:hook:v2026.08.01', command: `node '${runtime}' cursor sessionStart` }] },
    }, null, 2)}\n`);
    await remove(cursor.input.options);
    assert.equal(await readText(cursor.path), undefined);
  });

  it('leaves blank hook and MCP config files alone and exits cleanly', async () => {
    const mcpConfig: Record<HookClient, string> = {
      cursor: '.cursor/mcp.json',
      'claude-code': '.mcp.json',
      codex: '.codex/config.toml',
      vscode: '.vscode/mcp.json',
    };
    for (const client of hookClients) {
      const { root, input, path } = await setup(client);
      const configPath = join(root, mcpConfig[client]);
      await writeHookFile(path, '   \n');
      await writeHookFile(configPath, '\n');
      await remove(input.options);
      assert.deepEqual(input.messages, ['No BrainMCP-managed configuration found.'], client);
      assert.equal(await readText(path), '   \n');
      assert.equal(await readText(configPath), '\n');
    }

    // A blank user-scope Cursor config neither blocks project init nor reads as a duplicate.
    const { root, home, input } = await setup('cursor');
    await writeHookFile(join(home, '.cursor/mcp.json'), '');
    await init(input.options);
    assert.match(await readText(join(root, '.cursor/mcp.json')) ?? '', /"brain"/);
    assert.equal(await readText(join(home, '.cursor/mcp.json')), '');
    const messages: string[] = [];
    await doctor({ ...input.options, output: (message) => messages.push(message), fetch: healthyDoctorFetch });
    assert.ok(messages.includes('✓ single MCP configuration scope: no user-scope brain entry'), messages.join('\n'));
  });
});

describe('brainmcp init preview', () => {
  it('summarizes the generated hook runtime in one line and still writes all of it', async () => {
    const root = await project();
    const input = commandOptions(root, { client: 'claude-code' });
    await init(input.options);

    const bundle = loadPackagedRuntimeBundle();
    assert.ok(bundle);
    const preview = input.messages[0] ?? '';
    const runtimePath = join(root, '.test-home/.brainmcp/runtime');
    const summary = preview.split('\n').filter((line) => line.includes('brainmcp-hook-runtime.mjs ('));
    assert.equal(summary.length, 1, preview.slice(0, 2_000));
    assert.ok(summary[0]!.startsWith(`+++ ${runtimePath}/v`));
    assert.match(summary[0]!, new RegExp(`\\(new BrainMCP hook runtime, ${Buffer.byteLength(bundle)} bytes, sha256 ${createHash('sha256').update(bundle).digest('hex')}\\)$`));
    assert.ok(!preview.includes('#!/usr/bin/env node'), 'runtime source is not diffed');
    assert.ok(preview.split('\n').length < 200, `preview has ${preview.split('\n').length} lines`);
    assert.match(preview, /\+\+\+ .*\.claude\/settings\.json/);
    const written = (await readdir(runtimePath, { recursive: true })).filter((name) => name.endsWith('brainmcp-hook-runtime.mjs')).sort();
    // The versioned bundle, plus the version-independent shim the hook commands name.
    assert.deepEqual(written, ['brainmcp-hook-runtime.mjs', join(`v${cliVersion}`, 'brainmcp-hook-runtime.mjs')].sort());
    assert.equal(await readFile(join(runtimePath, `v${cliVersion}`, 'brainmcp-hook-runtime.mjs'), 'utf8'), bundle);
    assert.match(await readFile(join(runtimePath, 'brainmcp-hook-runtime.mjs'), 'utf8'), new RegExp(`import\\("\\./v${cliVersion.replaceAll('.', '\\.')}/brainmcp-hook-runtime\\.mjs"\\)`));
    assert.match(preview, /\+\+\+ .*\/runtime\/brainmcp-hook-runtime\.mjs\n/);
    const settings = await readText(join(root, '.claude/settings.json')) ?? '';
    assert.ok(!settings.includes(runtimePath), settings);
    assert.ok(!settings.includes(`/v${cliVersion}/`), 'hook commands run the shim, not a versioned runtime');

    // A rerun with the same runtime previews nothing for it.
    input.messages.length = 0;
    await init(input.options);
    assert.equal(input.messages[0], 'BrainMCP configuration is already up to date.');
  });

  it('keeps hook commands byte-identical across a CLI upgrade and repoints only the shim', async () => {
    const root = await project();
    const input = commandOptions(root, { client: 'codex' });
    await init(input.options);
    const hooksPath = join(root, '.codex/hooks.json');
    const hooks = await readText(hooksPath);
    const runtimeDir = join(root, '.test-home/.brainmcp/runtime');
    // An earlier release's init: its shim ran another version, which stays installed.
    await mkdir(join(runtimeDir, 'v0.0.1'), { recursive: true });
    await writeFile(join(runtimeDir, 'v0.0.1', 'brainmcp-hook-runtime.mjs'), 'old runtime');
    const shimPath = join(runtimeDir, 'brainmcp-hook-runtime.mjs');
    const current = await readText(shimPath) ?? '';
    await writeFile(shimPath, current.replaceAll(`./v${cliVersion}/`, './v0.0.1/'));

    input.messages.length = 0;
    await init(input.options);
    assert.equal(await readText(hooksPath), hooks, 'Codex keeps trusting an unchanged hooks.json');
    assert.equal(await readText(shimPath), current);
    // The shim is generated, so it gets no backup copy.
    assert.deepEqual((await readdir(runtimeDir)).filter((name) => name.includes('.bak')), []);
  });
});

describe('brainmcp doctor', () => {
  it('prints a credential directory diagnosis when the active account path is a file', async () => {
    const root = await project();
    const home = await project();
    const input = commandOptions(root, { client: 'cursor', home });
    await init(input.options);
    const accountDir = switchCurrentAccount(join(home, '.brainmcp'), 'broken-account');
    await rmdir(accountDir);
    await writeFile(accountDir, 'test-state-do-not-print', { mode: 0o600 });
    const messages: string[] = [];
    await assert.rejects(doctor({ ...input.options, fetch: healthyDoctorFetch, output: (line) => messages.push(line) }),
      /configuration issues/);
    assert.ok(messages.some((line) => line.startsWith('✗ credential health:')));
    assert.ok(messages.some((line) => line.includes('Restore the BrainMCP account directory')));
    assert.doesNotMatch(messages.join('\n'), /test-state-do-not-print/);
  });

  it('prints the file store repair guidance when an unsafe credential is present', { skip: process.platform === 'win32' }, async () => {
    const root = await project();
    const home = await project();
    const input = commandOptions(root, { client: 'cursor', home });
    await init(input.options);
    const brainHome = join(home, '.brainmcp');
    await mkdir(brainHome, { recursive: true, mode: 0o700 });
    const file = join(brainHome, 'credentials.json');
    await writeFile(file, JSON.stringify({ version: 1, authType: 'service', serviceToken: 'fixture', updatedAt: new Date().toISOString() }));
    await chmod(file, 0o644);
    const messages: string[] = [];
    await assert.rejects(doctor({ ...input.options, fetch: healthyDoctorFetch, output: (line) => messages.push(line) }),
      /configuration issues/);
    assert.ok(messages.some((line) => line.includes('✗ credential health') && line.includes('must be 600')));
    assert.ok(messages.some((line) => line.includes('chmod 600')));
  });

  it('fails each network probe fast with a timeout instead of waiting on a silent server', async () => {
    const root = await project();
    const input = commandOptions(root, { client: 'generic', noHooks: true });
    await init(input.options);
    const messages: string[] = [];
    const requests: Array<RequestInit | undefined> = [];
    const started = Date.now();
    await assert.rejects(
      doctor({
        ...input.options,
        output: (message) => messages.push(message),
        probeTimeoutMs: 50,
        fetch: ((_request: string | URL | Request, init?: RequestInit) => {
          requests.push(init);
          return new Promise<Response>(() => undefined);
        }) as typeof fetch,
      }),
      CliConfigurationError
    );
    // Six probes in parallel: one deadline, not six back to back, and nowhere near minutes.
    assert.ok(Date.now() - started < 2_000, `doctor took ${Date.now() - started} ms`);
    assert.equal(requests.length, 6);
    for (const init of requests) {
      assert.equal(init?.redirect, 'error');
      assert.ok(init?.signal?.aborted, 'the probe signal is aborted at the deadline');
    }
    for (const name of [
      'OAuth issuer discovery',
      'OAuth issuer compatibility alias',
      'OAuth resource discovery',
      'OAuth resource compatibility alias',
      'endpoint challenge',
      'companion workspaces endpoint',
    ]) {
      assert.ok(messages.includes(`✗ ${name}: Request timed out after 50 ms`), `${name}\n${messages.join('\n')}`);
    }
    // Output order is unchanged by running the probes in parallel.
    const order = messages.map((message) => message.slice(2, message.indexOf(':')));
    assert.deepEqual(order.slice(order.indexOf('OAuth issuer discovery'), order.indexOf('companion workspaces endpoint') + 1), [
      'OAuth issuer discovery',
      'OAuth issuer compatibility alias',
      'OAuth resource discovery',
      'OAuth resource compatibility alias',
      'endpoint challenge',
      'companion API origin',
      'companion workspaces endpoint',
    ]);
  });

  it('bounds a discovery body that never finishes and reports a refused redirect', async () => {
    const root = await project();
    const input = commandOptions(root, { client: 'generic', noHooks: true });
    await init(input.options);
    const messages: string[] = [];
    await assert.rejects(
      doctor({
        ...input.options,
        output: (message) => messages.push(message),
        probeTimeoutMs: 50,
        fetch: (async (request: string | URL | Request, init?: RequestInit) => {
          const url = String(request);
          if (url.endsWith('/.well-known/oauth-authorization-server/api/auth')) {
            // Headers arrive, then the body trickles forever.
            return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('{')); } }), { status: 200 });
          }
          if (url === 'https://mcp.brainmcp.ai/mcp') {
            assert.equal(init?.redirect, 'error');
            throw new TypeError('fetch failed', { cause: new Error('unexpected redirect') });
          }
          return healthyDoctorFetch(request, init);
        }) as typeof fetch,
      }),
      CliConfigurationError
    );
    assert.ok(messages.includes('✗ OAuth issuer discovery: Request timed out after 50 ms'), messages.join('\n'));
    assert.ok(messages.includes('✗ endpoint challenge: fetch failed (unexpected redirect)'), messages.join('\n'));
    assert.ok(messages.some((message) => message.startsWith('✓ OAuth issuer compatibility alias')));
  });

  it('detects stale, altered and malformed guidance without writing, then accepts init repair', async () => {
    const root = await project();
    const input = commandOptions(root, { client: 'generic', workspace: '66666666-6666-4666-8666-666666666666', noHooks: true });
    await init(input.options);
    const path = join(root, 'AGENTS.md');
    const canonical = await readFile(path, 'utf8');
    for (const corrupt of [
      (text: string) => text.replace(/version=\d{4}\.\d{2}\.\d{2}/, 'version=2000.01.01'),
      (text: string) => text.replace('Stop retrieving when', 'Keep retrieving even when'),
      (text: string) => text.replace('<!-- brainmcp:managed:end -->', ''),
      (text: string) => text + '\n<!-- brainmcp:managed:end -->',
    ]) {
      const damaged = corrupt(canonical);
      assert.notEqual(damaged, canonical);
      await writeFile(path, damaged);
      const messages: string[] = [];
      await assert.rejects(doctor({ ...input.options, workspace: undefined, fetch: healthyDoctorFetch,
        output: (message) => messages.push(message) }), /configuration issues/);
      assert.equal(await readFile(path, 'utf8'), damaged, 'doctor must remain read-only');
      assert.ok(messages.some((message) => message.startsWith('✗ managed guidance content:')));
    }
    // Repair valid-but-stale content through the real installer; preserve unrelated text.
    await writeFile(path, 'User instructions stay here.\n\n' + canonical.replace('Stop retrieving when', 'Keep retrieving even when'));
    await init(input.options);
    assert.match(await readFile(path, 'utf8'), /^User instructions stay here/);
    // No --workspace means validate the existing explicit binding, not erase it.
    await doctor({ ...input.options, workspace: undefined, fetch: healthyDoctorFetch });
    assert.match(await readFile(path, 'utf8'), /Workspace id: 66666666-6666-4666-8666-666666666666/);
  });

  it('flags a pre-UUID slug binding and never suggests repeating the slug', async () => {
    const root = await project();
    const uuid = '88888888-8888-4888-8888-888888888888';
    const input = commandOptions(root, { client: 'generic', workspace: uuid, noHooks: true });
    await init(input.options);
    const path = join(root, 'AGENTS.md');
    // An install from before --workspace required a UUID: same block, slug binding.
    const legacy = (await readFile(path, 'utf8')).replace(`Workspace id: ${uuid}`, 'Workspace id: my-team');
    const runs: string[][] = [];
    for (const guidance of [legacy, legacy.replace('Stop retrieving when', 'Keep retrieving even when')]) {
      await writeFile(path, guidance);
      const messages: string[] = [];
      runs.push(messages);
      await assert.rejects(doctor({ ...input.options, workspace: undefined, fetch: healthyDoctorFetch,
        output: (message) => messages.push(message) }), /configuration issues/);
      const binding = messages.find((message) => message.startsWith('✗ workspace binding:'));
      assert.match(binding ?? '', /not its UUID/);
      assert.match(binding ?? '', /init --client generic --workspace <workspace-uuid>/);
      assert.match(binding ?? '', /brainmcp whoami.*brain_workspaces_list/);
      assert.ok(messages.every((message) => !message.includes('my-team')), messages.join('\n'));
    }
    // Stale content on top of the slug: the repair suggestion uses the placeholder too.
    assert.ok(runs[1]?.some((message) =>
      message.startsWith('✗ managed guidance content:') && message.includes('--workspace <workspace-uuid>')));

    await init(input.options);
    await doctor({ ...input.options, workspace: undefined, fetch: healthyDoctorFetch });
    assert.match(await readFile(path, 'utf8'), new RegExp(`Workspace id: ${uuid}`));
  });

  it('checks fixtures and accepts expected OAuth challenge responses', async () => {
    const root = await project();
    const input = commandOptions(root, { client: 'generic', workspace: '77777777-7777-4777-8777-777777777777' });
    await init(input.options);
    const messages: string[] = [];
    await doctor({
      ...input.options,
      output: (message) => messages.push(message),
      fetch: healthyDoctorFetch,
    });
    assert.ok(messages.some((message) => message.startsWith('✓ OAuth issuer discovery')));
    assert.ok(messages.some((message) => message.startsWith('✓ OAuth issuer compatibility alias')));
    assert.ok(messages.some((message) => message.startsWith('✓ OAuth resource discovery')));
    assert.ok(messages.some((message) => message.startsWith('✓ OAuth resource compatibility alias')));
    assert.ok(messages.some((message) => message.startsWith('✓ endpoint challenge')));
    assert.ok(messages.some((message) => message.startsWith('✓ companion API origin')));
    assert.ok(messages.some((message) => message.startsWith('✓ companion workspaces endpoint')));
  });

  it('rejects a public initialize response that lets a host connect without its bearer', async () => {
    const root = await project();
    const input = commandOptions(root, { client: 'generic' });
    await init(input.options);
    const messages: string[] = [];

    await assert.rejects(
      doctor({
        ...input.options,
        output: (message) => messages.push(message),
        fetch: (async (request, init) =>
          String(request) === 'https://mcp.brainmcp.ai/mcp'
            ? Response.json({ jsonrpc: '2.0', result: {} }, { status: 200 })
            : healthyDoctorFetch(request, init)) as typeof fetch,
      }),
      /configuration issues/
    );
    assert.ok(
      messages.some((message) =>
        message.includes('✗ endpoint challenge: HTTP 200; incomplete Bearer challenge')
      )
    );
  });

  it('rejects a companion workspaces 404 instead of treating MCP as the REST host', async () => {
    const root = await project();
    const input = commandOptions(root, { client: 'generic' });
    await init(input.options);
    const messages: string[] = [];

    await assert.rejects(
      doctor({
        ...input.options,
        output: (message) => messages.push(message),
        fetch: (async (request, init) =>
          String(request) === 'https://api.brainmcp.ai/api/mcp/workspaces'
            ? new Response('Not Found', { status: 404 })
            : healthyDoctorFetch(request, init)) as typeof fetch,
      }),
      /configuration issues/
    );
    assert.ok(
      messages.some((message) =>
        message.includes('✗ companion workspaces endpoint: HTTP 404')
      )
    );
  });

  it('rejects a Bearer challenge with the wrong initial scopes', async () => {
    const root = await project();
    const input = commandOptions(root, { client: 'generic' });
    await init(input.options);
    const messages: string[] = [];

    await assert.rejects(
      doctor({
        ...input.options,
        output: (message) => messages.push(message),
        fetch: (async (request, init) => {
          if (String(request) !== 'https://mcp.brainmcp.ai/mcp') {
            return healthyDoctorFetch(request, init);
          }
          return Response.json(
            { error: 'missing_token' },
            {
              headers: {
                'WWW-Authenticate':
                  'Bearer resource_metadata="https://mcp.brainmcp.ai/.well-known/oauth-protected-resource/mcp", scope="graph:read"',
              },
              status: 401,
            }
          );
        }) as typeof fetch,
      }),
      /configuration issues/
    );
    assert.ok(
      messages.some((message) =>
        message.includes('✗ endpoint challenge: HTTP 401; incomplete Bearer challenge')
      )
    );
  });

  it('rejects authorization metadata that omits DCR, PKCE, refresh, or issuer guarantees', async () => {
    const root = await project();
    const input = commandOptions(root, { client: 'generic' });
    await init(input.options);
    const messages: string[] = [];

    await assert.rejects(
      doctor({
        ...input.options,
        output: (message) => messages.push(message),
        fetch: (async (request, init) =>
          String(request).endsWith('/.well-known/oauth-authorization-server/api/auth')
            ? Response.json({ issuer: 'https://dash.brainmcp.ai/api/auth' })
            : healthyDoctorFetch(request, init)) as typeof fetch,
      }),
      /configuration issues/
    );
    assert.ok(
      messages.some((message) =>
        message.includes('✗ OAuth issuer discovery: metadata must advertise')
      )
    );
  });

  it('rejects duplicate Cursor entries across project and user scope', async () => {
    const root = await project();
    const input = commandOptions(root, { client: 'cursor' });
    await init(input.options);
    await mkdir(join(input.options.home, '.cursor'), { recursive: true });
    await writeFile(
      join(input.options.home, '.cursor/mcp.json'),
      await readFile(join(root, '.cursor/mcp.json'), 'utf8')
    );
    const messages: string[] = [];

    await assert.rejects(
      doctor({
        ...input.options,
        output: (message) => messages.push(message),
        fetch: healthyDoctorFetch,
      }),
      /configuration issues/
    );
    assert.ok(
      messages.some((message) =>
        message.includes('✗ single MCP configuration scope: brain is also configured at')
      )
    );
  });

  it('prevents and diagnoses duplicate Codex entries across project and user scope', async () => {
    const root = await project();
    const home = await project();
    const codexHome = join(home, '.codex');
    const projectInput = commandOptions(root, {
      client: 'codex',
      env: { CODEX_HOME: codexHome },
      home,
    });
    await init(projectInput.options);

    await assert.rejects(
      init({ ...projectInput.options, scope: 'user' }),
      /already configured for Codex.*project scope.*run `npx --yes @brainmcp\/brainmcp@latest remove --client codex --scope project --yes`/
    );

    await mkdir(codexHome, { recursive: true });
    await writeFile(
      join(codexHome, 'config.toml'),
      await readFile(join(root, '.codex/config.toml'), 'utf8')
    );
    await writeFile(join(codexHome, 'AGENTS.md'), 'Use project conventions.\n');
    const messages: string[] = [];
    await assert.rejects(
      doctor({
        ...projectInput.options,
        output: (message) => messages.push(message),
        fetch: healthyDoctorFetch,
      }),
      /configuration issues/
    );
    assert.ok(
      messages.some((message) =>
        message.includes(
          `✗ single MCP configuration scope: brain is also configured at ${join(codexHome, 'config.toml')}`
        )
      )
    );
  });

  it('finds a user-scope Codex setup from an untouched project at doctor\'s default scope', async () => {
    const root = await project();
    const home = await project();
    const codexHome = join(home, '.codex');
    const input = commandOptions(root, { client: 'codex', env: { CODEX_HOME: codexHome }, home });
    await init({ ...input.options, scope: 'user' });
    const messages: string[] = [];
    // Through 0.1.49 this failed configuration and guidance placement, and called the one entry a duplicate.
    await doctor({ ...input.options, output: (message) => messages.push(message), fetch: healthyDoctorFetch });
    const shown = messages.join('\n');
    assert.ok(messages.includes(`✓ configuration placement: no ${join(root, '.codex/config.toml')}; brain is configured at user scope in ${join(codexHome, 'config.toml')}, so this project scope needs none of init's files; run npx --yes @brainmcp/brainmcp@latest doctor --client codex --scope user to check that setup`), shown);
    assert.ok(messages.includes(`✓ single MCP configuration scope: only the user scope configures brain (${join(codexHome, 'config.toml')})`), shown);
    // A team's own AGENTS.md in the project is not Brain's to judge.
    await writeFile(join(root, 'AGENTS.md'), 'Use project conventions.\n');
    messages.length = 0;
    await doctor({ ...input.options, output: (message) => messages.push(message), fetch: healthyDoctorFetch });
    assert.ok(messages.some((message) => message.startsWith(`✓ guidance placement: no managed guidance in ${join(root, 'AGENTS.md')}; the user-scope setup`)), messages.join('\n'));
  });

  it('rejects named-client configs that use another host schema', async () => {
    const cases = [
      {
        client: 'cursor' as const,
        configPath: '.cursor/mcp.json',
        rootKey: 'mcpServers',
        corrupt: (server: Record<string, unknown>) => { delete server.auth; },
        expected: 'Cursor requires auth.CLIENT_ID "cursor"',
      },
      {
        client: 'claude-code' as const,
        configPath: '.mcp.json',
        rootKey: 'mcpServers',
        corrupt: (server: Record<string, unknown>) => { delete server.type; },
        expected: 'Claude Code requires type "http"',
      },
      {
        client: 'vscode' as const,
        configPath: '.vscode/mcp.json',
        rootKey: 'servers',
        corrupt: (server: Record<string, unknown>) => { delete server.type; },
        expected: 'VS Code (Copilot Chat) requires type "http"',
      },
    ];

    for (const item of cases) {
      const root = await project();
      const input = commandOptions(root, { client: item.client });
      await init(input.options);
      const configPath = join(root, item.configPath);
      const parsed = JSON.parse((await readText(configPath)) ?? '{}') as Record<string, unknown>;
      const servers = parsed[item.rootKey] as Record<string, Record<string, unknown>>;
      item.corrupt(servers.brain!);
      await writeFile(configPath, JSON.stringify(parsed, null, 2));
      const messages: string[] = [];

      await assert.rejects(
        doctor({
          ...input.options,
          output: (message) => messages.push(message),
          fetch: healthyDoctorFetch,
        }),
        /configuration issues/
      );
      assert.ok(messages.some((message) => message.includes(item.expected)), item.client);
    }
  });

  it('rejects a Copilot user config without its explicit tool allowlist', async () => {
    const root = await project();
    const home = await project();
    const input = commandOptions(root, {
      client: 'copilot',
      scope: 'user',
      home,
    });
    await init(input.options);
    await writeFile(
      join(home, '.copilot/mcp-config.json'),
      JSON.stringify(
        {
          mcpServers: {
            brain: { type: 'http', url: 'https://mcp.brainmcp.ai/mcp' },
          },
        },
        null,
        2
      )
    );
    const messages: string[] = [];

    await assert.rejects(
      doctor({
        ...input.options,
        output: (message) => messages.push(message),
        fetch: healthyDoctorFetch,
      }),
      /configuration issues/
    );
    assert.ok(
      messages.some((message) =>
        message.includes('GitHub Copilot CLI user config requires tools: ["*"]')
      )
    );
  });

  it('rejects duplicate Copilot entries across portable project and user scope', async () => {
    const root = await project();
    const home = await project();
    const input = commandOptions(root, { client: 'copilot', home });
    await init(input.options);
    await mkdir(join(home, '.copilot'), { recursive: true });
    await writeFile(
      join(home, '.copilot/mcp-config.json'),
      JSON.stringify(
        {
          mcpServers: {
            brain: {
              tools: ['*'],
              type: 'http',
              url: 'https://mcp.brainmcp.ai/mcp',
            },
          },
        },
        null,
        2
      )
    );
    await mkdir(join(home, '.copilot/instructions'), { recursive: true });
    await writeFile(
      join(home, '.copilot/instructions/brainmcp.instructions.md'),
      'Use project conventions.\n'
    );
    const messages: string[] = [];

    await assert.rejects(
      doctor({
        ...input.options,
        scope: 'user',
        output: (message) => messages.push(message),
        fetch: healthyDoctorFetch,
      }),
      /configuration issues/
    );
    assert.ok(
      messages.some((message) =>
        message.includes('brain is also configured at')
      )
    );
  });

  it('rejects Antigravity legacy url configuration', async () => {
    const root = await project();
    const input = commandOptions(root, { client: 'antigravity' });
    await init(input.options);
    await writeFile(
      join(root, '.agents/mcp_config.json'),
      JSON.stringify({ mcpServers: { brain: { url: 'https://mcp.brainmcp.ai/mcp' } } }, null, 2)
    );
    const messages: string[] = [];

    await assert.rejects(
      doctor({
        ...input.options,
        output: (message) => messages.push(message),
        fetch: healthyDoctorFetch,
      }),
      /configuration issues/
    );
    assert.ok(
      messages.some((message) =>
        message.includes('✗ configuration syntax and endpoint: Antigravity requires serverUrl')
      )
    );
  });

  it('rejects Antigravity URL-only config that omits oauth.clientId', async () => {
    const root = await project();
    const input = commandOptions(root, { client: 'antigravity' });
    await init(input.options);
    await writeFile(
      join(root, '.agents/mcp_config.json'),
      JSON.stringify({ mcpServers: { brain: { serverUrl: 'https://mcp.brainmcp.ai/mcp' } } }, null, 2)
    );
    const messages: string[] = [];

    await assert.rejects(
      doctor({
        ...input.options,
        output: (message) => messages.push(message),
        fetch: healthyDoctorFetch,
      }),
      /configuration issues/
    );
    assert.ok(
      messages.some((message) =>
        message.includes('✗ configuration syntax and endpoint: Antigravity requires oauth.clientId "antigravity"')
      )
    );
  });

  it('rejects Antigravity config with the wrong oauth.clientId', async () => {
    const root = await project();
    const input = commandOptions(root, { client: 'antigravity' });
    await init(input.options);
    await writeFile(
      join(root, '.agents/mcp_config.json'),
      JSON.stringify(
        {
          mcpServers: {
            brain: {
              serverUrl: 'https://mcp.brainmcp.ai/mcp',
              oauth: { clientId: 'generic-mcp' },
            },
          },
        },
        null,
        2
      )
    );
    const messages: string[] = [];

    await assert.rejects(
      doctor({
        ...input.options,
        output: (message) => messages.push(message),
        fetch: healthyDoctorFetch,
      }),
      /configuration issues/
    );
    assert.ok(
      messages.some((message) =>
        message.includes('✗ configuration syntax and endpoint: Antigravity requires oauth.clientId "antigravity"')
      )
    );
  });
});

describe('Codex doctor bounded TOML sections', () => {
  const endpoint = 'https://mcp.brainmcp.ai/mcp';

  async function codexSetup() {
    const root = await project();
    // A fixed env keeps user scope away from the real CODEX_HOME.
    const input = commandOptions(root, { client: 'codex', noHooks: true, env: {} });
    await init(input.options);
    const configPath = join(root, '.codex', 'config.toml');
    return { input, configPath, canonical: await readFile(configPath, 'utf8') };
  }

  async function doctorConfigLine(input: ReturnType<typeof commandOptions>, configPath: string, text: string) {
    await writeFile(configPath, text);
    const messages: string[] = [];
    let passed = true;
    try {
      await doctor({ ...input.options, output: (message) => messages.push(message), fetch: healthyDoctorFetch });
    } catch {
      passed = false;
    }
    const line = messages.join('\n').split('\n').find((entry) => entry.includes('configuration syntax and endpoint')) ?? '';
    return { passed, line };
  }

  it('rejects sibling values and comments and accepts canonical init', async () => {
    const { input, configPath, canonical } = await codexSetup();
    assert.equal((await doctorConfigLine(input, configPath, canonical)).passed, true);
    const withoutBrainUrl = canonical.replace(/^url = .*\n/m, '');
    for (const [label, damaged] of [
      ['commented url', canonical.replace('url = ', '# url = ')],
      ['commented oauth_resource', canonical.replace('oauth_resource = ', '# oauth_resource = ')],
      ['sibling table splits the brain table', canonical.replace('[mcp_servers.brain]', '[mcp_servers.brain]\n[mcp_servers.sibling]')],
      ['commented oauth header', canonical.replace('[mcp_servers.brain.oauth]', '# [mcp_servers.brain.oauth]')],
      // The url only under a following array-of-tables entry is not Brain's.
      ['url only in a following [[array]] table', withoutBrainUrl.replace('[mcp_servers.brain.oauth]', `[[profiles.x]]\nurl = "${endpoint}"\n\n[mcp_servers.brain.oauth]`)],
      ['oauth_resource only in another table', `${canonical.replace(/^oauth_resource = .*\n/m, '')}\n[mcp_servers.sibling]\noauth_resource = "${endpoint}"\n`],
      ['mismatched quotes', canonical.replace(`url = "${endpoint}"`, `url = "${endpoint}'`)],
      ['array header for Brain', canonical.replace('[mcp_servers.brain]', '[[mcp_servers.brain]]')],
    ] as const) {
      assert.notEqual(damaged, canonical, label);
      const result = await doctorConfigLine(input, configPath, damaged);
      assert.equal(result.passed, false, label);
      assert.match(result.line, /✗ configuration syntax and endpoint/, label);
    }
  });

  it('does not fail when a following [[array]] table also sets a url', async () => {
    const { input, configPath, canonical } = await codexSetup();
    const both = `${canonical}\n[[profiles.x]]\nurl = "${endpoint}"\n`;
    const result = await doctorConfigLine(input, configPath, both);
    assert.match(result.line, /✓ configuration syntax and endpoint/);
    assert.equal(result.passed, true);
  });

  it('does not count a commented header in the other scope', async () => {
    const root = await project();
    const input = commandOptions(root, { client: 'codex', noHooks: true, env: {} });
    await mkdir(join(input.options.home!, '.codex'), { recursive: true });
    await writeFile(join(input.options.home!, '.codex', 'config.toml'), '# [mcp_servers.brain]\n');
    await init(input.options);
    assert.match(await readFile(join(root, '.codex', 'config.toml'), 'utf8'), /^\[mcp_servers\.brain\]$/m);
  });
});


describe('shared project guidance symlink', () => {
  it('preserves CLAUDE.md symlink and remains idempotent with doctor', async () => {
    const root = await project();
    const input = commandOptions(root, { client: 'claude-code', noHooks: true });
    await writeFile(join(root, 'AGENTS.md'), 'Project instructions.\n');
    const { symlink, readlink } = await import('node:fs/promises');
    await symlink('AGENTS.md', join(root, 'CLAUDE.md'));
    await init(input.options);
    const once = await readFile(join(root, 'AGENTS.md'), 'utf8');
    await init(input.options);
    assert.equal(await readFile(join(root, 'AGENTS.md'), 'utf8'), once);
    assert.equal(await readlink(join(root, 'CLAUDE.md')), 'AGENTS.md');
    await doctor({ ...input.options, fetch: healthyDoctorFetch });
  });
});

describe('configuration backups outside the project (L10)', () => {
  const hasGit = (() => {
    try {
      execFileSync('git', ['--version'], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  })();

  it('init and remove copy changed files into the brain home and print where', async () => {
    const root = await project();
    const input = commandOptions(root, { client: 'generic', noHooks: true });
    const backupsDir = join(input.options.home, '.brainmcp', 'backups');
    await writeFile(join(root, 'AGENTS.md'), 'Project notes.\n');

    await init(input.options);
    const applied = input.messages.find((message) => message.startsWith('Applied changes')) ?? '';
    assert.match(applied, /^Applied changes with atomic per-file writes\.\nBackups \(to undo, copy one back over its file; kept in .+ for 30 days, at most 10 per file\):\n/);
    assert.ok(applied.includes(backupsDir), applied);
    const line = applied.split('\n').find((entry) => entry.startsWith(`  ${join(root, 'AGENTS.md')} <- `));
    assert.ok(line, applied);
    const backup = line.slice(line.indexOf(' <- ') + 4);
    assert.ok(backup.startsWith(`${backupsDir}/`), backup);
    assert.equal(await readFile(backup, 'utf8'), 'Project notes.\n');
    assert.deepEqual((await readdir(root)).filter((name) => name.includes('.bak')), []);

    input.messages.length = 0;
    await remove(input.options);
    const removed = input.messages.join('\n');
    assert.match(removed, /Backups \(to undo/);
    assert.ok(removed.includes(`  ${join(root, 'AGENTS.md')} <- ${backupsDir}/`), removed);
    assert.ok(removed.includes(`  ${join(root, '.mcp.json')} <- ${backupsDir}/`), removed);
    assert.deepEqual((await readdir(root)).filter((name) => name.includes('.bak')), []);
  });

  it('names files clean in Git it did not back up, and backs up a tracked file with uncommitted changes', async (t) => {
    if (!hasGit) return t.skip('git is not installed');
    const root = await realpath(await project());
    const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { stdio: 'ignore' });
    git('init', '--quiet');
    await writeFile(join(root, 'AGENTS.md'), 'Project notes.\n');
    await writeFile(join(root, '.mcp.json'), '{}\n');
    git('add', 'AGENTS.md', '.mcp.json');
    git('commit', '--quiet', '-m', 'init');
    await writeFile(join(root, '.mcp.json'), '{ "mcpServers": {} }\n'); // uncommitted
    const input = commandOptions(root, { client: 'generic', noHooks: true });
    const backupsDir = join(input.options.home, '.brainmcp', 'backups');

    await init(input.options);
    const applied = input.messages.find((message) => message.startsWith('Applied changes')) ?? '';
    const lines = applied.split('\n');
    assert.equal(lines[0], 'Applied changes with atomic per-file writes.');
    assert.match(lines[1]!, /^Backups \(to undo, copy one back over its file;/);
    assert.ok(lines[2]!.startsWith(`  ${join(root, '.mcp.json')} <- ${backupsDir}/`), applied);
    assert.deepEqual(lines.slice(3), [
      'Not backed up because they were clean in Git (to undo, restore the committed version with `git restore <file>`):',
      `  ${join(root, 'AGENTS.md')}`,
    ]);
    assert.equal(await readFile(lines[2]!.slice(lines[2]!.indexOf(' <- ') + 4), 'utf8'), '{ "mcpServers": {} }\n');
    assert.equal((await readdir(root)).some((name) => name.includes('.bak')), false);
  });

  it('doctor points out legacy .brainmcp.bak-* copies and leaves them in place', async () => {
    const root = await project();
    const input = commandOptions(root, { client: 'generic', noHooks: true });
    await init(input.options);
    const clean: string[] = [];
    await doctor({ ...input.options, output: (message) => clean.push(message), fetch: healthyDoctorFetch });
    assert.ok(!clean.some((message) => message.includes('legacy backups')), clean.join('\n'));

    const legacy = [join(root, 'AGENTS.md.brainmcp.bak-1760000000000-abcdef'), join(root, '.mcp.json.brainmcp.bak-1760000000001-123456')];
    for (const file of legacy) await writeFile(file, 'old copy\n');
    const messages: string[] = [];
    await doctor({ ...input.options, output: (message) => messages.push(message), fetch: healthyDoctorFetch });
    const line = messages.find((message) => message.startsWith('✓ legacy backups: '));
    assert.ok(line, messages.join('\n'));
    assert.match(line, /^✓ legacy backups: 2 \.brainmcp\.bak-\* copies from an earlier release/);
    for (const file of legacy) assert.ok(line.includes(file), line);
    assert.ok(line.includes(join(input.options.home, '.brainmcp', 'backups')), line);
    assert.match(line, /Delete them once you no longer need them$/);
    for (const file of legacy) assert.equal(await readFile(file, 'utf8'), 'old copy\n');
  });
});
