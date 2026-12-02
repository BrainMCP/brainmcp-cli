import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { buildRunDuePrompt } from '@brainmcp/agent-config';
import type { ApiClient } from '../lib/api-client.js';
import { CLI_EXIT_CODES, UNATTENDED_RUN_ENV } from '../lib/cli-contracts.js';
import { dispatch, parseCliArgs } from './dispatch.js';
import { acquireRunDueLock, describeDueWork, madeProgress, runAgent, runDue, type RunDueOptions, type RunDueResult } from './run-due.js';

const WORKSPACE_ID = '267c4faa-0636-4b78-8429-5d615924652b';
const OTHER_WORKSPACE_ID = '11111111-2222-4333-8444-555555555555';
const oauth = { version: 1, authType: 'oauth', accessToken: 'fixture', updatedAt: '2026-11-01T00:00:00.000Z' };

type T = { after: (fn: () => void) => void };

function tempDir(t: T, prefix = 'brainmcp-run-due-'): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function orient(dueWorkflowCount: number, pendingDigestCount: number, extra: Record<string, unknown> = {}) {
  return { dueWorkflowCount, pendingDigestCount, dueWorkflowsStatus: 'ok', ...extra };
}

/** Answers `/orient` with `answers` in turn; the last repeats, and an Error answer is thrown. */
function fakeApi(answers: unknown[], credentials: unknown = { ...oauth, defaultWorkspaceId: WORKSPACE_ID }) {
  const paths: string[] = [];
  let reads = 0;
  const client = {
    getEffectiveCredentials: async () => credentials,
    request: async (requestPath: string) => {
      paths.push(requestPath);
      const answer = answers[Math.min(reads, answers.length - 1)];
      reads += 1;
      if (answer instanceof Error) throw answer;
      return answer;
    },
  } as unknown as ApiClient;
  return { client, paths };
}

/** A real child process: records its stdin, argv and environment, then exits with `exitCode`. */
function agentCommand(recordPath: string, exitCode = 0, ...extraArgs: string[]): string[] {
  const script = `
    let stdin = '';
    process.stdin.on('error', () => {});
    process.stdin.on('data', (chunk) => { stdin += chunk; });
    const finish = () => {
      require('node:fs').writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify({
        stdin, args: process.argv.slice(1), unattended: process.env.${UNATTENDED_RUN_ENV}, cwd: process.cwd(),
      }));
      process.exit(${exitCode});
    };
    process.stdin.on('end', finish);
    process.stdin.on('close', finish);
    setTimeout(finish, 5000);
  `;
  return [process.execPath, '-e', script, ...extraArgs];
}

function fixture(t: T, answers: unknown[], overrides: Partial<RunDueOptions> = {}) {
  const baseDir = tempDir(t, 'brainmcp-run-due-home-');
  const cwd = tempDir(t, 'brainmcp-run-due-project-');
  const recordPath = path.join(tempDir(t, 'brainmcp-run-due-agent-'), 'record.json');
  const api = fakeApi(answers);
  const messages: string[] = [];
  const options: RunDueOptions = {
    cwd,
    agentCommand: agentCommand(recordPath),
    dryRun: false,
    json: true,
    timeoutMinutes: 1,
    baseDir,
    apiClient: api.client,
    output: (message) => messages.push(message),
    ...overrides,
  };
  return {
    api, baseDir, cwd, messages, options, recordPath,
    result: () => JSON.parse(messages.at(-1)!) as RunDueResult,
    record: () => JSON.parse(fs.readFileSync(recordPath, 'utf8')) as { stdin: string; args: string[]; unattended?: string; cwd: string },
  };
}

describe('run-due decides whether to start the agent', () => {
  it('starts nothing and exits 0 when no task is due and no digest waits', async (t) => {
    const run = fixture(t, [orient(0, 0)]);
    assert.equal(await runDue(run.options), CLI_EXIT_CODES.SUCCESS);
    assert.equal(run.result().status, 'nothing_due');
    assert.equal(fs.existsSync(run.recordPath), false);
    assert.deepEqual(run.api.paths, [`/api/workspaces/${WORKSPACE_ID}/orient`]);
  });

  it('fails instead of reporting nothing due when the task count could not be read in full', async (t) => {
    for (const extra of [{ dueWorkflowsStatus: 'unavailable' }, { omissions: { workflows: 'Scope workflows:read not granted' } }]) {
      const run = fixture(t, [orient(0, 0, extra)]);
      assert.equal(await runDue(run.options), CLI_EXIT_CODES.GENERAL_ERROR);
      assert.equal(run.result().status, 'incomplete');
      assert.equal(fs.existsSync(run.recordPath), false);
    }
  });

  it('gives the agent the prompt on stdin, marks it unattended, and reports the new counts', async (t) => {
    const run = fixture(t, [orient(1, 54), orient(0, 44)]);
    assert.equal(await runDue(run.options), CLI_EXIT_CODES.SUCCESS);
    const result = run.result();
    assert.equal(result.status, 'completed');
    assert.equal(result.agentExitCode, 0);
    assert.equal(result.after?.pendingDigestCount, 44);
    const record = run.record();
    assert.equal(record.stdin, buildRunDuePrompt(WORKSPACE_ID));
    assert.equal(record.unattended, '1');
    assert.equal(record.cwd, run.cwd);
    assert.equal(run.messages.length, 1, 'stdout stays one JSON document under --json');
  });

  it('starts for digests alone and for tasks alone', async (t) => {
    for (const [before, after] of [[orient(0, 1), orient(0, 0)], [orient(1, 0), orient(0, 0)]]) {
      const run = fixture(t, [before, after]);
      assert.equal(await runDue(run.options), CLI_EXIT_CODES.SUCCESS);
      assert.equal(run.result().status, 'completed');
    }
  });

  it('puts the prompt in a {prompt} argument, as one argument, and closes stdin', async (t) => {
    const run = fixture(t, [orient(0, 1), orient(0, 0)]);
    run.options.agentCommand = agentCommand(run.recordPath, 0, 'run', '{prompt}', '--flag');
    assert.equal(await runDue(run.options), CLI_EXIT_CODES.SUCCESS);
    const record = run.record();
    assert.deepEqual(record.args, ['run', buildRunDuePrompt(WORKSPACE_ID), '--flag']);
    assert.equal(record.stdin, '');
  });

  it('dry run shows the prompt and starts nothing, with no agent named', async (t) => {
    const run = fixture(t, [orient(2, 0)], { dryRun: true, json: false, agentCommand: [] });
    assert.equal(await runDue(run.options), CLI_EXIT_CODES.SUCCESS);
    assert.match(run.messages[0]!, /2 tasks due, 0 digests waiting/);
    assert.ok(run.messages[0]!.includes(buildRunDuePrompt(WORKSPACE_ID)));
  });

  it('names the workspace, and any digests about to be deleted, in what it prints', async (t) => {
    const expiringDigests = { count: 1, soonestExpiresAt: '2026-11-05T10:00:00.000Z' };
    const run = fixture(t, [orient(0, 2, { expiringDigests })], { dryRun: true, json: false, agentCommand: [] });
    await runDue(run.options);
    assert.match(run.messages[0]!, new RegExp(`Workspace ${WORKSPACE_ID}: 0 tasks due, 2 digests waiting \\(1 imported digest is deleted unprocessed starting 2026-11-05\\)`));
  });
});

describe('run-due reports failure honestly, so a schedule turns red', () => {
  it('reports host cancellation even when the agent handles termination and exits zero', { skip: process.platform === 'win32' }, async (t) => {
    const agent = `
      process.once('SIGTERM', () => process.exit(0));
      process.kill(process.ppid, 'SIGINT');
      setTimeout(() => process.exit(88), 5000);
    `;
    const run = fixture(t, [orient(1, 0), orient(0, 0)], { agentCommand: [process.execPath, '-e', agent] });
    assert.equal(await runDue(run.options), CLI_EXIT_CODES.GENERAL_ERROR);
    assert.equal(run.result().status, 'cancelled');
    assert.equal(run.result().cancellationSignal, 'SIGINT');
    assert.equal(run.api.paths.length, 1);
    const release = acquireRunDueLock(WORKSPACE_ID, 60_000, run.baseDir);
    assert.ok(release, 'cancellation releases the workspace lock');
    release();
  });

  it('fails when the agent exits 0 but the due work did not go down', async (t) => {
    const run = fixture(t, [orient(1, 54), orient(1, 54)]);
    assert.equal(await runDue(run.options), CLI_EXIT_CODES.GENERAL_ERROR);
    const result = run.result();
    assert.equal(result.status, 'no_progress');
    assert.match(result.message, /not signed in to brain/);
  });

  it('passes on a failing agent as a failure, without checking again', async (t) => {
    const run = fixture(t, [orient(0, 3)]);
    run.options.agentCommand = agentCommand(run.recordPath, 7);
    assert.equal(await runDue(run.options), CLI_EXIT_CODES.GENERAL_ERROR);
    const result = run.result();
    assert.equal(result.status, 'agent_failed');
    assert.equal(result.agentExitCode, 7);
    assert.equal(run.api.paths.length, 1);
  });

  it('still counts as done when only the check afterwards failed, and says so', async (t) => {
    const run = fixture(t, [orient(0, 3), new Error('API request failed (status 503)')]);
    assert.equal(await runDue(run.options), CLI_EXIT_CODES.SUCCESS);
    const result = run.result();
    assert.equal(result.status, 'unverified');
    assert.match(result.message, /could not be checked/);
  });

  it('treats an unrunnable agent command as a configuration error and frees the lock', async (t) => {
    const run = fixture(t, [orient(0, 3), orient(0, 3)]);
    const missing = path.join(run.cwd, 'no-such-agent');
    const exitCode = await dispatch(['run-due', '--workspace', WORKSPACE_ID, '--', missing], {
      cwd: run.cwd, baseDir: run.baseDir, apiClient: run.api.client, output: () => undefined,
    });
    assert.equal(exitCode, CLI_EXIT_CODES.CONFIGURATION_ERROR);
    const release = acquireRunDueLock(WORKSPACE_ID, 1000, run.baseDir);
    assert.ok(release, 'the failed run released its lock');
    release();
  });

  it('stops an agent that outlasts its timeout', async () => {
    const startedAt = Date.now();
    const outcome = await runAgent({
      agentCommand: [process.execPath, '-e', 'setTimeout(() => {}, 60000)'],
      prompt: 'p',
      cwd: os.tmpdir(),
      timeoutMs: 100,
      json: true,
    });
    assert.deepEqual(outcome, { kind: 'timed_out' });
    assert.ok(Date.now() - startedAt < 9000, 'SIGTERM ended it well before the kill');
  });

  it('stops the workers a wrapper started before it returns', { skip: process.platform === 'win32' }, async (t) => {
    const marker = path.join(tempDir(t), 'late-write');
    const worker = `setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x'), 1500)`;
    const wrapper = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(worker)}], { stdio: 'ignore' }); setTimeout(() => {}, 60000)`;
    const outcome = await runAgent({ agentCommand: [process.execPath, '-e', wrapper], prompt: 'p', cwd: os.tmpdir(), timeoutMs: 300, json: true });
    assert.deepEqual(outcome, { kind: 'timed_out' });
    await new Promise((resolve) => setTimeout(resolve, 2000));
    assert.equal(fs.existsSync(marker), false, 'the worker was stopped with its wrapper');
  });

  it('waits for workers a wrapper left behind, and stops them at the deadline without calling a finished run a timeout', { skip: process.platform === 'win32' }, async (t) => {
    const dir = tempDir(t);
    // A wrapper that starts a worker writing `marker` after `delayMs`, then exits 0 at once.
    const spawnWorker = (marker: string, delayMs: number) => {
      const worker = `setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x'), ${delayMs})`;
      return `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(worker)}], { stdio: 'ignore' }); process.exit(0)`;
    };
    const finished = path.join(dir, 'finished');
    const startedAt = Date.now();
    const done = await runAgent({ agentCommand: [process.execPath, '-e', spawnWorker(finished, 600)], prompt: 'p', cwd: os.tmpdir(), timeoutMs: 5000, json: true });
    assert.deepEqual(done, { code: 0, kind: 'exited', signal: null });
    assert.equal(fs.existsSync(finished), true, 'the run ended only after the worker did');
    assert.ok(Date.now() - startedAt >= 600);
    // The agent exits 0 before its deadline and a leftover outlives it: the leftover is stopped at the
    // deadline (the lock stays bounded), and the run is still the agent's own successful exit.
    // The deadline also has to cover Node starting the wrapper, which a loaded machine (the gate runs
    // every package at once) can stretch past 300 ms, so it gets a second, and the worker outlives it.
    const late = path.join(dir, 'late');
    const stoppedAt = Date.now();
    const stopped = await runAgent({ agentCommand: [process.execPath, '-e', spawnWorker(late, 3000)], prompt: 'p', cwd: os.tmpdir(), timeoutMs: 1000, json: true });
    assert.deepEqual(stopped, { code: 0, kind: 'exited', signal: null });
    assert.ok(Date.now() - stoppedAt < 3000, 'the deadline, not the linger, ended it');
    await new Promise((resolve) => setTimeout(resolve, 3300));
    assert.equal(fs.existsSync(late), false, 'the leftover worker was stopped at the deadline');
    // A leftover that outlives the linger (a helper daemon) is stopped then, and the run is the agent's own exit.
    const daemon = path.join(dir, 'daemon');
    const lingered = await runAgent({ agentCommand: [process.execPath, '-e', spawnWorker(daemon, 1500)], prompt: 'p', cwd: os.tmpdir(),
      timeoutMs: 5000, json: true, lingerMs: 300 });
    assert.deepEqual(lingered, { code: 0, kind: 'exited', signal: null });
    await new Promise((resolve) => setTimeout(resolve, 1800));
    assert.equal(fs.existsSync(daemon), false, 'the leftover was stopped after the linger');
  });

  it('asks for a sign-in instead of reporting nothing due', async (t) => {
    const baseDir = tempDir(t);
    const stderr: string[] = [];
    t.mock.method(console, 'error', (message: string) => stderr.push(message));
    for (const credentials of [null, { version: 1, authType: 'service', serviceToken: 'fixture', updatedAt: oauth.updatedAt }]) {
      const api = fakeApi([orient(0, 0)], credentials);
      const exitCode = await dispatch(['run-due', '--', 'agent'], { cwd: baseDir, baseDir, apiClient: api.client, output: () => undefined });
      assert.equal(exitCode, CLI_EXIT_CODES.AUTH_REQUIRED);
      assert.deepEqual(api.paths, []);
    }
    assert.match(stderr[0]!, /brainmcp login/);
    assert.match(stderr[1]!, /service key/);
  });
});

describe('run-due keeps one agent per workspace', () => {
  it('starts nothing while an earlier run holds the workspace, and exits 0', async (t) => {
    const run = fixture(t, [orient(0, 3)]);
    const release = acquireRunDueLock(WORKSPACE_ID, 60_000, run.baseDir);
    assert.ok(release);
    t.after(release);
    assert.equal(await runDue(run.options), CLI_EXIT_CODES.SUCCESS);
    assert.equal(run.result().status, 'already_running');
    assert.equal(fs.existsSync(run.recordPath), false);
  });

  it('does not block another workspace', (t) => {
    const baseDir = tempDir(t);
    const first = acquireRunDueLock(WORKSPACE_ID, 60_000, baseDir);
    const second = acquireRunDueLock(OTHER_WORKSPACE_ID, 60_000, baseDir);
    assert.ok(first && second);
    first();
    second();
  });

  it('takes over from a run that died or overran its timeout', (t) => {
    const baseDir = tempDir(t);
    const release = acquireRunDueLock(WORKSPACE_ID, 60_000, baseDir);
    assert.ok(release);
    const lockPath = path.join(baseDir, 'run-due', `${WORKSPACE_ID}.lock`);
    assert.equal(acquireRunDueLock(WORKSPACE_ID, 60_000, baseDir), null);

    fs.writeFileSync(lockPath, JSON.stringify({ pid: 2 ** 22 + 1, expiresAt: Date.now() + 60_000 }));
    const afterDeath = acquireRunDueLock(WORKSPACE_ID, 60_000, baseDir);
    assert.ok(afterDeath);

    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, expiresAt: Date.now() - 1 }));
    const afterOverrun = acquireRunDueLock(WORKSPACE_ID, 60_000, baseDir);
    assert.ok(afterOverrun);
    afterOverrun();
    assert.equal(fs.existsSync(lockPath), false);
  });

  it('leaves the lock of a run that took over when an overrun run finishes', (t) => {
    const baseDir = tempDir(t);
    const lockPath = path.join(baseDir, 'run-due', `${WORKSPACE_ID}.lock`);
    const releaseFirst = acquireRunDueLock(WORKSPACE_ID, 60_000, baseDir);
    assert.ok(releaseFirst);
    // The first run outlives its lock, so the next one takes over.
    const first = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { owner: string };
    fs.writeFileSync(lockPath, JSON.stringify({ ...first, expiresAt: Date.now() - 1 }));
    const releaseSecond = acquireRunDueLock(WORKSPACE_ID, 60_000, baseDir);
    assert.ok(releaseSecond);
    const second = fs.readFileSync(lockPath, 'utf8');
    assert.notEqual((JSON.parse(second) as { owner: string }).owner, first.owner);

    releaseFirst();
    assert.equal(fs.readFileSync(lockPath, 'utf8'), second, 'the finished run left the newer lock');
    assert.equal(acquireRunDueLock(WORKSPACE_ID, 60_000, baseDir), null, 'so a third run still starts nothing');
    releaseSecond();
    assert.equal(fs.existsSync(lockPath), false);
  });

  it('holds the lock through the stop grace and the check after the agent', (t) => {
    const baseDir = tempDir(t);
    const before = Date.now();
    const release = acquireRunDueLock(WORKSPACE_ID, 60_000, baseDir);
    assert.ok(release);
    t.after(release);
    const { expiresAt } = JSON.parse(fs.readFileSync(path.join(baseDir, 'run-due', `${WORKSPACE_ID}.lock`), 'utf8')) as { expiresAt: number };
    // Deadline, then a 10s stop grace, 2s for the group to go, and a due-work read of up to 30s.
    assert.ok(expiresAt >= before + 60_000 + 10_000 + 2_000 + 30_000, String(expiresAt - before));
  });

  it('leaves a lock whose holder is still writing it', (t) => {
    const baseDir = tempDir(t);
    const release = acquireRunDueLock(WORKSPACE_ID, 60_000, baseDir);
    assert.ok(release);
    t.after(release);
    fs.writeFileSync(path.join(baseDir, 'run-due', `${WORKSPACE_ID}.lock`), '');
    assert.equal(acquireRunDueLock(WORKSPACE_ID, 60_000, baseDir), null);
  });
});

describe('run-due picks the workspace', () => {
  it('prefers --workspace, then the project binding, then the sign-in default', async (t) => {
    const named = fixture(t, [orient(0, 0)], { workspace: OTHER_WORKSPACE_ID });
    fs.writeFileSync(path.join(named.cwd, '.brainmcp.json'), JSON.stringify({ workspaceId: WORKSPACE_ID }));
    await runDue(named.options);
    assert.equal(named.result().workspaceId, OTHER_WORKSPACE_ID);

    const bound = fixture(t, [orient(0, 0)]);
    fs.writeFileSync(path.join(bound.cwd, '.brainmcp.json'), JSON.stringify({ workspaceId: OTHER_WORKSPACE_ID }));
    await runDue(bound.options);
    assert.equal(bound.result().workspaceId, OTHER_WORKSPACE_ID);

    const unbound = fixture(t, [orient(0, 0)]);
    await runDue(unbound.options);
    assert.equal(unbound.result().workspaceId, WORKSPACE_ID);
  });

  it('refuses a broken binding instead of checking another workspace', async (t) => {
    const run = fixture(t, [orient(0, 0)]);
    fs.writeFileSync(path.join(run.cwd, '.brainmcp.json'), '{ not json');
    await assert.rejects(runDue(run.options), /no valid workspace binding/);
    assert.deepEqual(run.api.paths, []);
  });

  it('asks which workspace when the sign-in reaches several', async (t) => {
    const baseDir = tempDir(t);
    const api = fakeApi([{ workspaces: [{ id: WORKSPACE_ID }, { id: OTHER_WORKSPACE_ID }] }], { ...oauth });
    const stderr: string[] = [];
    t.mock.method(console, 'error', (message: string) => stderr.push(message));
    const exitCode = await dispatch(['run-due', '--', 'agent'], { cwd: baseDir, baseDir, apiClient: api.client, output: () => undefined });
    assert.equal(exitCode, CLI_EXIT_CODES.CONFIGURATION_ERROR);
    assert.match(stderr[0]!, /--workspace <uuid>/);
  });
});

describe('run-due command line', () => {
  it('passes everything after -- to the agent untouched', () => {
    const parsed = parseCliArgs(['run-due', '--workspace', WORKSPACE_ID, '--timeout-minutes', '45', '--', 'claude', '-p', '{prompt}', '--verbose', 'status']);
    assert.deepEqual(parsed.agentCommand, ['claude', '-p', '{prompt}', '--verbose', 'status']);
    assert.equal(parsed.workspace, WORKSPACE_ID);
    assert.equal(parsed.timeoutMinutes, 45);
    assert.equal(parsed.status, false, 'an agent argument is not a capture action');
  });

  it('leaves the agent its own -v and --help', async (t) => {
    const run = fixture(t, [orient(0, 0)]);
    const messages: string[] = [];
    const exitCode = await dispatch(['run-due', '--workspace', WORKSPACE_ID, '--json', '--', 'agent', '-v', '--help'], {
      cwd: run.cwd, baseDir: run.baseDir, apiClient: run.api.client, output: (message) => messages.push(message),
    });
    assert.equal(exitCode, CLI_EXIT_CODES.SUCCESS);
    assert.equal((JSON.parse(messages[0]!) as RunDueResult).status, 'nothing_due');
  });

  it('still prints help for its own --help', async (t) => {
    const dir = tempDir(t);
    const messages: string[] = [];
    assert.equal(await dispatch(['run-due', '--help', '--', 'agent'], { cwd: dir, baseDir: dir, output: (message) => messages.push(message) }), CLI_EXIT_CODES.SUCCESS);
    assert.match(messages[0]!, /brainmcp run-due/);
  });

  it('refuses a run with no agent, a bad timeout, and -- on other commands', () => {
    assert.throws(() => parseCliArgs(['run-due']), /Name your agent after/);
    assert.throws(() => parseCliArgs(['run-due', '--']), /Name your agent after/);
    assert.equal(parseCliArgs(['run-due', '--dry-run']).dryRun, true);
    for (const value of ['0', '1.5', 'soon', '1441']) {
      assert.throws(() => parseCliArgs(['run-due', '--timeout-minutes', value, '--', 'agent']), /--timeout-minutes/);
    }
    assert.throws(() => parseCliArgs(['doctor', '--timeout-minutes', '5']), /valid only with `run-due`/);
    assert.throws(() => parseCliArgs(['doctor', '--', 'agent']), /Unknown option: --/);
  });
});

describe('due work counts', () => {
  it('counts as progress only when a count went down', () => {
    const before = { dueWorkflowCount: 1, pendingDigestCount: 10 };
    assert.equal(madeProgress(before, { dueWorkflowCount: 0, pendingDigestCount: 10 }), true);
    assert.equal(madeProgress(before, { dueWorkflowCount: 1, pendingDigestCount: 9 }), true);
    assert.equal(madeProgress(before, before), false);
  });

  it('reads as plain counts', () => {
    assert.equal(describeDueWork({ dueWorkflowCount: 1, pendingDigestCount: 1 }), '1 task due, 1 digest waiting');
    assert.equal(describeDueWork({ dueWorkflowCount: 0, pendingDigestCount: 54 }), '0 tasks due, 54 digests waiting');
  });
});
