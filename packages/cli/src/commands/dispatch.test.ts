import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { dispatch, HELP, parseCliArgs } from './dispatch.js';
import { CLI_EXIT_CODES } from '../lib/cli-contracts.js';
import { renderTomlServer } from '../lib/config.js';
import { cliPackageVersion } from '../runtime/installer.js';
import { enqueueCaptureItem } from '../runtime/queue.js';
import { recordSessionEvent } from '../runtime/session.js';
import { MemoryCredentialStore } from '../lib/credentials.js';
import { ApiClient } from '../lib/api-client.js';
import { enableCapture, captureProjectKey } from '../runtime/capture.js';
import { writePreferences } from '../runtime/storage.js';

describe('CLI dispatch help, version, and stray positionals', () => {
  it('prints help for --help or -h anywhere, without running the command', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-dispatch-help-'));
    for (const args of [
      ['hook', '--help'],
      ['hook', '-h'],
      ['--help'],
      ['-h'],
      ['help'],
      [],
      ['init', '--help', '--yes'],
      ['init', '--yes', '-h', '--client', 'cursor'],
      ['remove', '--yes', '--help'],
      ['capture', 'purge-local', '--yes', '--help'],
      ['init', '--version', '--help'],
    ]) {
      const messages: string[] = [];
      const exitCode = await dispatch(args, {
        cwd: root,
        baseDir: root,
        confirm: async () => assert.fail(`${args.join(' ')} must not ask for confirmation`),
        output: (message) => messages.push(message),
      });
      assert.equal(exitCode, CLI_EXIT_CODES.SUCCESS, args.join(' '));
      assert.deepEqual(messages, [HELP], args.join(' '));
    }
    assert.match(HELP, /brainmcp --help \| -h/);
    assert.match(HELP, /brainmcp --version \| -v/);
    assert.deepEqual(fs.readdirSync(root), []);
  });

  it('prints the package version for --version, -v, or version', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-dispatch-version-'));
    const version = cliPackageVersion();
    const packageJson = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '../../package.json'), 'utf8'));
    assert.equal(version, packageJson.version);
    for (const args of [['hook', '--version'], ['hook', '-v'], ['--version'], ['-v'], ['version'], ['init', '--yes', '--version'], ['doctor', '-v']]) {
      const messages: string[] = [];
      const exitCode = await dispatch(args, { cwd: root, baseDir: root, output: (message) => messages.push(message) });
      assert.equal(exitCode, CLI_EXIT_CODES.SUCCESS, args.join(' '));
      assert.deepEqual(messages, [version], args.join(' '));
    }
    assert.deepEqual(fs.readdirSync(root), []);
  });

  it('rejects capture actions as positionals for every other command (exit 2)', async (t) => {
    for (const action of ['enable', 'disable', 'status', 'now', 'purge-local']) {
      for (const command of ['init', 'doctor', 'print', 'remove', 'login', 'logout', 'whoami']) {
        assert.throws(
          () => parseCliArgs([command, action]),
          /positional actions are valid only with `brainmcp capture`/,
          `${command} ${action}`
        );
      }
    }
    assert.throws(() => parseCliArgs(['init', 'something']), /Unknown option: something/);

    const errors = t.mock.method(console, 'error', () => undefined);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-dispatch-positional-'));
    for (const args of [['init', 'now', '--yes'], ['remove', 'purge-local', '--yes'], ['logout', 'disable']]) {
      const exitCode = await dispatch(args, {
        cwd: root,
        baseDir: root,
        output: () => assert.fail(`${args.join(' ')} must not run`),
      });
      assert.equal(exitCode, CLI_EXIT_CODES.USAGE_ERROR, args.join(' '));
    }
    assert.equal(errors.mock.callCount(), 3);
    assert.deepEqual(fs.readdirSync(root), []);
  });

  it('rejects unsupported dry runs before writing or removing project files', async (t) => {
    const errors = t.mock.method(console, 'error', () => undefined);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-dispatch-dry-run-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const binding = path.join(root, '.brainmcp.json');
    const workspaceId = '10000000-0000-4000-8000-000000000001';
    const originalBinding = JSON.stringify({ workspaceId });
    fs.writeFileSync(binding, originalBinding);
    const config = path.join(root, '.codex', 'config.toml');
    const originalConfig = renderTomlServer('codex');
    fs.mkdirSync(path.dirname(config));
    fs.writeFileSync(config, originalConfig);
    for (const args of [
      ['init', '--client', 'codex'],
      ['remove', '--client', 'codex'],
      ['bind', '--workspace', '10000000-0000-4000-8000-000000000002'],
      ['unbind'],
    ]) {
      assert.equal(await dispatch([...args, '--dry-run', '--yes'], {
        cwd: root,
        baseDir: root,
        output: () => assert.fail(`${args[0]} must not run`),
      }), CLI_EXIT_CODES.USAGE_ERROR, args[0]);
      assert.deepEqual(fs.readdirSync(root).sort(), ['.brainmcp.json', '.codex']);
      assert.equal(fs.readFileSync(binding, 'utf8'), originalBinding);
      assert.equal(fs.readFileSync(config, 'utf8'), originalConfig);
    }
    assert.equal(errors.mock.callCount(), 4);
    for (const call of errors.mock.calls) assert.match(String(call.arguments[0]), /--dry-run is valid only/);
  });

  it('keeps the supported dry-run commands', () => {
    for (const args of [['capture'], ['capture', 'now'], ['run-due'], ['flag-changed']]) {
      assert.equal(parseCliArgs([...args, '--dry-run']).dryRun, true);
    }
  });

  it('rejects command-specific flags on commands that ignore them', () => {
    const uuid = '10000000-0000-4000-8000-000000000001';
    for (const [args, pattern] of [
      [['doctor', '--json'], /--json is not supported/],
      [['init', '--enable'], /Capture action flags/],
      [['init', '--include-prompts'], /Capture action flags/],
      [['flag-changed', '--workspace', uuid], /--workspace is not supported/],
      [['whoami', '--client', 'codex'], /--client and --scope are valid only/],
      [['logout', '--scope', 'user'], /--client and --scope are valid only/],
      [['bind', '--ignore-plugin'], /--ignore-plugin is valid only/],
      [['remove', '--ignore-plugin'], /--ignore-plugin is valid only/],
      [['login', '--root', '/tmp'], /--root is not supported/],
      [['doctor', '--no-hooks'], /--no-hooks and --write-back-nudge are valid only/],
    ] as const) {
      assert.throws(() => parseCliArgs([...args]), pattern, args.join(' '));
    }
  });
});

describe('CLI dispatch capture grammar and destructive confirmation', () => {
  function tempHome(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-dispatch-test-'));
  }

  it('accepts the documented positional capture subcommands', () => {
    assert.equal(parseCliArgs(['capture', 'enable']).enable, true);
    assert.equal(parseCliArgs(['capture', 'disable']).disable, true);
    assert.equal(parseCliArgs(['capture', 'status']).status, true);
    assert.equal(parseCliArgs(['capture', 'now']).now, true);
    assert.equal(parseCliArgs(['capture', 'purge-local']).purge, true);
  });

  it('rejects conflicting actions and action-specific modifiers', () => {
    assert.throws(
      () => parseCliArgs(['capture', 'disable', 'status']),
      /Choose exactly one capture action/
    );
    assert.throws(
      () => parseCliArgs(['capture', 'status', '--dry-run']),
      /--dry-run is valid only/
    );
    assert.throws(
      () => parseCliArgs(['capture', 'now', '--include-prompts']),
      /--include-prompts is valid only/
    );
    assert.throws(
      () => parseCliArgs(['capture', 'status', '--workspace', '10000000-0000-4000-8000-000000000001']),
      /--workspace is valid only/
    );
  });

  it('requires a workspace UUID for --workspace on every command', async (t) => {
    const uuid = '10000000-0000-4000-8000-000000000001';
    assert.equal(parseCliArgs(['init', '--workspace', ` ${uuid} `]).workspace, uuid);
    assert.equal(parseCliArgs(['capture', 'enable', '--workspace', uuid.toUpperCase()]).workspace, uuid.toUpperCase());
    for (const slug of ['my-team', 'ws_123', '   ']) {
      assert.throws(() => parseCliArgs(['init', '--workspace', slug]), /--workspace must be the workspace UUID, not its slug/);
    }

    const errors = t.mock.method(console, 'error', () => undefined);
    const root = tempHome();
    for (const args of [['init', '--yes'], ['doctor'], ['print'], ['capture', 'enable'], ['capture', 'now', '--dry-run']]) {
      const exitCode = await dispatch([...args, '--workspace', 'my-team'], {
        cwd: root,
        baseDir: root,
        output: () => assert.fail(`${args.join(' ')} must not run`),
      });
      assert.equal(exitCode, CLI_EXIT_CODES.USAGE_ERROR, args.join(' '));
    }
    assert.equal(errors.mock.callCount(), 5);
    assert.match(String(errors.mock.calls[0]?.arguments[0]), /workspace UUID/);
    assert.deepEqual(fs.readdirSync(root), []);
  });

  it('previews purge-local and deletes nothing when confirmation is declined', async () => {
    const baseDir = tempHome();
    enqueueCaptureItem(
      {
        digestId: 'purge-declined',
        workspaceId: 'ws-test',
        captureTrigger: 'manual',
        policyVersion: '2026-10-18.capture-v2',
        digestText: 'synthetic',
      },
      baseDir
    );
    const prompts: string[] = [];
    const exitCode = await dispatch(['capture', 'purge-local'], {
      baseDir,
      confirm: async (message) => {
        prompts.push(message);
        return false;
      },
      output: () => undefined,
    });
    // A declined preview exits 1 (README exit codes); earlier versions exited 0.
    assert.equal(exitCode, 1);
    assert.match(prompts[0] ?? '', /1 queue item/);
    assert.equal(fs.existsSync(path.join(baseDir, 'queue', 'purge-declined.json')), true);
  });

  it('purges only owned queue, session, and orientation-cache files after confirmation', async () => {
    const baseDir = tempHome();
    enqueueCaptureItem(
      {
        digestId: 'purge-confirmed',
        workspaceId: 'ws-test',
        captureTrigger: 'manual',
        policyVersion: '2026-10-18.capture-v2',
        digestText: 'synthetic',
      },
      baseDir
    );
    await recordSessionEvent({ baseDir, sessionKey: 'purge-session', isMeaningful: true });
    fs.mkdirSync(path.join(baseDir, 'cache'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(baseDir, 'cache', 'orient-synthetic.json'), '{}', { mode: 0o600 });
    writePreferences(
      {
        version: 1,
        consent: {
          captureEnabled: false,
          includePrompts: false,
          policyVersion: '2026-10-18.capture-v2',
          revision: 0,
        },
      },
      baseDir
    );

    const exitCode = await dispatch(['capture', 'purge-local'], {
      baseDir,
      confirm: async () => true,
      output: () => undefined,
    });
    assert.equal(exitCode, 0);
    assert.equal(fs.readdirSync(path.join(baseDir, 'queue')).length, 0);
    assert.equal(fs.readdirSync(path.join(baseDir, 'sessions')).length, 0);
    assert.equal(fs.readdirSync(path.join(baseDir, 'cache')).length, 0);
    assert.equal(fs.existsSync(path.join(baseDir, 'preferences.json')), true);
  });
});


it('prints the bounded dry-run payload in plain text without network or queueing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-dispatch-preview-'));
  const workspaceId = 'e1da9473-fa61-407d-ada9-0b0df4713a11';
  enableCapture({ baseDir: dir, workspaceId });
  await recordSessionEvent({ baseDir: dir, sessionKey: 'plain-preview', projectKey: captureProjectKey(dir), workspaceId, captureRevision: 1, isMeaningful: true, assistantSummary: 'A bounded preview' });
  const store = new MemoryCredentialStore();
  await store.set({ version: 1, authType: 'oauth', accessToken: 'synthetic', authorizationId: 'auth', scopes: ['digests:write'], workspaces: [workspaceId], updatedAt: new Date().toISOString() });
  let requests = 0; const messages: string[] = [];
  const apiClient = new ApiClient({ store, fetchFn: (() => { requests++; throw new Error('No network'); }) as typeof fetch });
  assert.equal(await dispatch(['capture', 'now', '--dry-run'], { baseDir: dir, cwd: dir, apiClient, output: (message) => messages.push(message) }), 0);
  assert.match(messages[0]!, /Zero network requests/);
  const payload = JSON.parse(messages[1]!);
  assert.equal(payload.workspaceId, workspaceId); assert.equal(payload.summary, 'A bounded preview'); assert.equal(requests, 0);
});
