import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { WORKSPACE_INFERENCE_GUIDANCE } from '@brainmcp/agent-config';
import http from 'node:http';
import { loginOrientationMessage } from './orient.js';
import { parseHostEvent } from '../hooks/adapters.js';
import { FileCredentialStore } from '../lib/credentials.js';
import { enableCapture } from './capture.js';
import { enqueueCaptureItem, listQueueItems } from './queue.js';
import { getRuntimeShimPath, getVersionedRuntimePath, installRuntimeShim } from './installer.js';
import { buildHookCommand, PROJECT_HOOK_RUNTIME } from '../hooks/managed-hooks.js';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const bundleScript = path.join(packageRoot, 'scripts', 'bundle-hook-runtime.mjs');
const INSTALLED_LOGIN = 'npx --yes @brainmcp/brainmcp@latest login';

describe('packaged hook runtime', () => {
  let tempDir: string;
  let bundlePath: string;

  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-packed-runtime-'));
    // Bundle into this test's own directory: other test files run in parallel
    // and `init` reads dist/runtime, which the package test script builds once.
    bundlePath = path.join(tempDir, 'bundle', 'brainmcp-hook-runtime.mjs');
    execFileSync(process.execPath, [bundleScript, bundlePath], {
      cwd: packageRoot,
      stdio: 'pipe',
    });
  });

  after(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('executes the emitted module and keeps orientation-only startup ledger-free', () => {
    const executionPath =
      process.platform === 'win32'
        ? bundlePath
        : path.join(tempDir, 'hook-runtime-link.mjs');
    if (executionPath !== bundlePath) {
      fs.symlinkSync(bundlePath, executionPath);
    }
    const result = spawnSync(process.execPath, [executionPath, 'vscode', 'SessionStart'], {
      cwd: tempDir,
      env: {
        ...process.env,
        BRAINMCP_HOME: tempDir,
      },
      input: JSON.stringify({
        cwd: tempDir,
        session_id: 'packed-no-consent',
      }),
      encoding: 'utf8',
      timeout: 5_000,
    });

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext: loginOrientationMessage(),
      },
    });
    assert.equal(fs.existsSync(path.join(tempDir, 'sessions')), false);
  });

  it('runs the bundle through the version-independent shim that hook commands name', () => {
    const home = path.join(tempDir, 'shim-home');
    fs.mkdirSync(home, { mode: 0o700 });
    const versionPath = getVersionedRuntimePath('9.9.9', home);
    fs.mkdirSync(path.dirname(versionPath), { recursive: true, mode: 0o700 });
    fs.copyFileSync(bundlePath, versionPath);
    installRuntimeShim('9.9.9', home);
    const run = () => spawnSync(process.execPath, [getRuntimeShimPath(home), 'vscode', 'SessionStart'], {
      cwd: tempDir,
      env: { ...process.env, BRAINMCP_HOME: home },
      input: JSON.stringify({ cwd: tempDir, session_id: 'packed-shim' }),
      encoding: 'utf8',
      timeout: 5_000,
    });
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    // The bundle answered (the shim's own fallback is a bare `{}`), with the shim's argv. `init`
    // leaves no `brainmcp` on PATH, so the sign-in prompt names npx.
    assert.deepEqual(JSON.parse(result.stdout), {
      hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: loginOrientationMessage(INSTALLED_LOGIN) },
    });

    // A shim whose runtime is gone fails open: an empty answer and exit 0.
    fs.rmSync(path.dirname(getVersionedRuntimePath('9.9.9', home)), { recursive: true });
    const missing = run();
    assert.equal(missing.status, 0, missing.stderr);
    assert.equal(missing.stdout, '{}\n');
  });

  it('runs a committed project hook command on a teammate\'s machine, from any directory', { skip: process.platform === 'win32' }, () => {
    const { BRAINMCP_HOME: _home, BRAIN_HOME: _legacyHome, ...baseEnv } = process.env;
    const home = path.join(tempDir, 'teammate-home');
    fs.mkdirSync(home, { mode: 0o700 });
    const run = (host: string, event: string, env: NodeJS.ProcessEnv = {}) => spawnSync('sh', ['-c', buildHookCommand(PROJECT_HOOK_RUNTIME, host, event)], {
      cwd: tempDir,
      env: { ...baseEnv, HOME: home, USERPROFILE: home, ...env },
      input: JSON.stringify({ cwd: tempDir, session_id: 'packed-project-hook' }),
      encoding: 'utf8',
      timeout: 5_000,
    });
    const install = (brainHome: string) => {
      const versionPath = getVersionedRuntimePath('9.9.9', brainHome);
      fs.mkdirSync(path.dirname(versionPath), { recursive: true, mode: 0o700 });
      fs.copyFileSync(bundlePath, versionPath);
      installRuntimeShim('9.9.9', brainHome);
    };
    const answersFromBundle = (result: ReturnType<typeof run>) => {
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), {
        hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: loginOrientationMessage(INSTALLED_LOGIN) },
      });
    };

    // No `init` on this machine: an empty answer, exit 0, and nothing for the host to report.
    for (const [host, event] of [['claude-code', 'PostToolUse'], ['codex', 'SessionStart'], ['cursor', 'postToolUse'], ['vscode', 'PreCompact']] as const) {
      const missing = run(host, event);
      assert.equal(missing.status, 0, missing.stderr);
      assert.equal(missing.stdout, '{}\n');
      assert.equal(missing.stderr, '');
    }

    // After `init`, the same command finds this user's runtime, and the host and event reach it.
    install(path.join(home, '.brainmcp'));
    answersFromBundle(run('vscode', 'SessionStart'));
    const cursor = run('cursor', 'sessionStart');
    assert.equal(cursor.status, 0, cursor.stderr);
    assert.deepEqual(JSON.parse(cursor.stdout), { additional_context: loginOrientationMessage(INSTALLED_LOGIN) });

    // The same brain home rule as the runtime: BRAINMCP_HOME, then BRAIN_HOME, then ~/.brainmcp.
    fs.rmSync(path.join(home, '.brainmcp'), { recursive: true });
    assert.equal(run('vscode', 'SessionStart').stdout, '{}\n');
    for (const name of ['BRAINMCP_HOME', 'BRAIN_HOME']) {
      const brainHome = path.join(tempDir, `custom-${name}`);
      install(brainHome);
      answersFromBundle(run('vscode', 'SessionStart', { [name]: brainHome }));
    }
  });

  it('runs the background delivery entry without hook input and exits 0', () => {
    const home = path.join(tempDir, 'background-home');
    fs.mkdirSync(home, { mode: 0o700 });
    const run = (owner: string) => spawnSync(process.execPath, [bundlePath, '--flush-capture', `--owner=${owner}`], {
      cwd: tempDir,
      env: { ...process.env, BRAINMCP_HOME: home },
      encoding: 'utf8',
      timeout: 5_000,
    });
    // An empty queue ends the run before it loads any credentials.
    const result = run('30000000-0000-4000-8000-000000000001');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '');
    const log = fs.readFileSync(path.join(home, 'logs', 'runtime.log'), 'utf8');
    assert.match(log, /"event":"capture_background_flush".*"stopReason":"idle"/);
    // A malformed owner runs nothing.
    const malformed = run('not-a-uuid');
    assert.equal(malformed.status, 0, malformed.stderr);
    assert.equal(fs.readFileSync(path.join(home, 'logs', 'runtime.log'), 'utf8'), log);
  });

  it('delivers a queued digest from a detached process after the starting call returns', async (t) => {
    const home = path.join(tempDir, 'detached-home');
    fs.mkdirSync(home, { mode: 0o700 });
    const workspaceId = '30000000-0000-4000-8000-000000000002';
    enableCapture({ baseDir: home, workspaceId });
    enqueueCaptureItem({ digestId: '30000000-0000-4000-8000-0000000000aa', workspaceId, authorizationId: 'fixture-grant',
      consentRevision: 1, captureTrigger: 'pre_compact', policyVersion: '2026-10-18.capture-v2', digestText: 'bounded summary', projectRoots: [home] }, home);
    // A file credential keeps the child off the OS vault; a far expiry needs no refresh.
    await new FileCredentialStore({ baseDir: home, warn: () => undefined }).set({ version: 1, authType: 'oauth',
      accessToken: 'fixture-token', authorizationId: 'fixture-grant', scopes: ['digests:write'], workspaces: [workspaceId],
      expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(), updatedAt: new Date().toISOString() });

    const posts: Array<{ url?: string; clientDigestId?: string }> = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        posts.push({ url: req.url, clientDigestId: JSON.parse(body || '{}').clientDigestId });
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const { port } = server.address() as { port: number };

    const runtime = await import(bundlePath);
    const saved = { home: process.env.BRAINMCP_HOME, api: process.env.BRAINMCP_API_URL };
    process.env.BRAINMCP_HOME = home;
    process.env.BRAINMCP_API_URL = `http://127.0.0.1:${port}`;
    let started: boolean;
    try {
      started = await runtime.startBackgroundCaptureFlush({ runtimePath: bundlePath, baseDir: home });
    } finally {
      for (const [key, value] of [['BRAINMCP_HOME', saved.home], ['BRAINMCP_API_URL', saved.api]] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    assert.equal(started, true);
    // Nothing was sent by the starting call itself.
    assert.equal(posts.length, 0);

    const leasePath = path.join(home, 'capture-flusher.json');
    // The child releases its lease and then logs its summary, its last write
    // here; `after()` removes this directory, which fails (ENOTEMPTY) if the
    // child is still writing into it.
    const logPath = path.join(home, 'logs', 'runtime.log');
    const finished = () => fs.existsSync(logPath) && /"event":"capture_background_flush"/.test(fs.readFileSync(logPath, 'utf8'));
    for (let waited = 0; waited < 15_000; waited += 50) {
      if (listQueueItems(home)[0]?.status === 'delivered' && !fs.existsSync(leasePath) && finished()) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(listQueueItems(home)[0]?.status, 'delivered');
    assert.equal(fs.existsSync(leasePath), false);
    assert.ok(finished(), 'the detached flush did not log its summary');
    assert.deepEqual(posts, [{ url: `/api/workspaces/${workspaceId}/digests`, clientDigestId: '30000000-0000-4000-8000-0000000000aa' }]);
  });

  it('bundles real workspace inference guidance rather than the emit-only stub', async () => {
    const runtime = await import(bundlePath);
    const result = await runtime.dispatchHookEvent(parseHostEvent('vscode', { session_id: 'packed-inference', cwd: tempDir }, 'SessionStart'), {
      baseDir: tempDir,
      credentials: { version: 1, authType: 'oauth', accessToken: 'fixture', updatedAt: new Date().toISOString() },
      apiClient: { request: async () => ({ workspaces: [
        { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
        { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
      ] }) },
    });
    const context = result.outputPayload?.hookSpecificOutput?.additionalContext ?? '';
    assert.ok(context.includes(WORKSPACE_INFERENCE_GUIDANCE), context);
    assert.doesNotMatch(context, /set a default before|No workspace was guessed/);
  });
});
