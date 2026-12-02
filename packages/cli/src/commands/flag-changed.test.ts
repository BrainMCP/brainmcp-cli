import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ApiClient } from '../lib/api-client.js';
import { CLI_EXIT_CODES, CliConfigurationError } from '../lib/cli-contracts.js';
import { MemoryCredentialStore } from '../lib/credentials.js';
import { dispatch, parseCliArgs } from './dispatch.js';
import { batchChangedPaths, flagChanged, parseChangedPaths, unquoteGitPath, type FlagChangedOptions } from './flag-changed.js';

const COMMIT = 'abcdef1234567890abcdef1234567890abcdef12';

type Sent = { auth: string | null; body: { after?: string; commit?: string; dryRun?: boolean; paths: string[] }; url: string };

function fakeApi(respond?: (body: Sent['body']) => Response) {
  const sent: Sent[] = [];
  const fetchFn = (async (url: string | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Sent['body'];
    sent.push({ auth: new Headers(init?.headers).get('Authorization'), body, url: String(url) });
    return respond?.(body) ?? new Response(JSON.stringify({
      flagged: body.paths.filter((p) => p.endsWith('.ts')).map((p) => ({ id: `id-${p}`, path: p, title: `Note on ${p}`, type: 'neuron' })),
      ignoredPaths: 0,
      truncated: false,
      workspaceId: 'workspace-1',
    }), { headers: { 'Content-Type': 'application/json' }, status: 200 });
  }) as typeof fetch;
  return { apiClient: new ApiClient({ apiUrl: 'https://api.example.test', fetchFn, store: new MemoryCredentialStore() }), sent };
}

function options(overrides: Partial<FlagChangedOptions>): FlagChangedOptions & { lines: string[] } {
  const lines: string[] = [];
  return {
    cwd: process.cwd(),
    dryRun: false,
    fromStdin: true,
    json: false,
    lines,
    output: (message) => lines.push(message),
    serviceToken: 'brain_sk_test',
    store: new MemoryCredentialStore(),
    ...overrides,
  };
}

function gitRepo(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-flag-changed-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init', '-q');
  git('config', 'user.email', 'test@example.test');
  git('config', 'user.name', 'Test');
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src/keep.ts'), 'one');
  fs.writeFileSync(path.join(root, 'src/old-name.ts'), 'old');
  git('add', '.');
  git('commit', '-qm', 'first');
  fs.writeFileSync(path.join(root, 'src/keep.ts'), 'two');
  fs.writeFileSync(path.join(root, 'ünïcode.md'), 'three');
  git('mv', 'src/old-name.ts', 'src/new-name.ts');
  git('add', '.');
  git('commit', '-qm', 'second');
  return root;
}

describe('changed paths', () => {
  it('reads lines, NUL-separated output, and repeats once', () => {
    assert.deepEqual(parseChangedPaths('a.ts\nb.ts\r\n\na.ts\n'), ['a.ts', 'b.ts']);
    assert.deepEqual(parseChangedPaths('a b.ts\0dir/c\nd.ts\0'), ['a b.ts', 'dir/c\nd.ts']);
    assert.deepEqual(parseChangedPaths(''), []);
  });

  it('decodes the quoting git applies without -z', () => {
    assert.equal(unquoteGitPath('plain.ts'), 'plain.ts');
    assert.equal(unquoteGitPath('"\\303\\274ber.md"'), 'über.md');
    assert.equal(unquoteGitPath('"a\\tb\\"c\\\\d.ts"'), 'a\tb"c\\d.ts');
    assert.deepEqual(parseChangedPaths('"\\303\\274ber.md"\nplain.ts\n'), ['über.md', 'plain.ts']);
  });

  it('splits requests by count and by size', () => {
    const many = Array.from({ length: 1201 }, (_, index) => `f${index}.ts`);
    assert.deepEqual(batchChangedPaths(many).map((batch) => batch.length), [500, 500, 201]);
    const long = Array.from({ length: 3 }, (_, index) => `${index}${'x'.repeat(90 * 1024)}`);
    assert.deepEqual(batchChangedPaths(long).map((batch) => batch.length), [2, 1]);
    assert.deepEqual(batchChangedPaths([]), []);
  });

  it('measures each request as JSON, so quotes, backslashes and control characters cannot push it over the limit (Q05)', () => {
    for (const filler of ['"', '\\', '\u0001', 'x']) {
      const paths = Array.from({ length: 500 }, (_, index) => `dir/${index}-${filler.repeat(480)}`);
      const batches = batchChangedPaths(paths);
      assert.equal(batches.flat().length, 500);
      for (const batch of batches) {
        const body = JSON.stringify({ after: 'a'.repeat(200), commit: 'f'.repeat(64), dryRun: false, paths: batch });
        assert.ok(Buffer.byteLength(body) <= 256 * 1024, `${JSON.stringify(filler)}: ${Buffer.byteLength(body)} bytes`);
      }
    }
  });
});

describe('flag-changed', () => {
  it('sends the diff of two commits, including a renamed file\'s old path, with the head commit', async () => {
    const root = gitRepo();
    const { apiClient, sent } = fakeApi();
    const opts = options({ apiClient, cwd: root, fromStdin: false });
    await flagChanged(opts);

    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.url, 'https://api.example.test/v1/kb/source-changes');
    assert.equal(sent[0]?.auth, 'Bearer brain_sk_test');
    assert.deepEqual([...(sent[0]?.body.paths ?? [])].sort(), ['src/keep.ts', 'src/new-name.ts', 'src/old-name.ts', 'ünïcode.md']);
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    assert.equal(sent[0]?.body.commit, head);
    assert.match(opts.lines[0] ?? '', /^Flagged 3 notes for review from 4 changed files:$/);
    fs.rmSync(root, { force: true, recursive: true });
  });

  it('reads paths relative to the repository root from a subdirectory', async () => {
    const root = gitRepo();
    const { apiClient, sent } = fakeApi();
    await flagChanged(options({ apiClient, cwd: path.join(root, 'src'), fromStdin: false }));
    assert.equal(sent[0]?.body.paths.includes('src/keep.ts'), true);
    fs.rmSync(root, { force: true, recursive: true });
  });

  it('explains a shallow clone as a configuration problem', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-flag-changed-one-'));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
    git('init', '-q');
    git('config', 'user.email', 'test@example.test');
    git('config', 'user.name', 'Test');
    fs.writeFileSync(path.join(root, 'a.ts'), 'one');
    git('add', '.');
    git('commit', '-qm', 'only');
    const { apiClient, sent } = fakeApi();
    await assert.rejects(flagChanged(options({ apiClient, cwd: root, fromStdin: false })), (error: Error) => {
      assert.ok(error instanceof CliConfigurationError);
      assert.match(error.message, /fetch-depth 2/);
      return true;
    });
    assert.equal(sent.length, 0);
    fs.rmSync(root, { force: true, recursive: true });
  });

  it('sends stdin paths and the commit it was given, and passes --dry-run through', async () => {
    const { apiClient, sent } = fakeApi();
    const opts = options({ apiClient, commit: COMMIT, dryRun: true, readStdin: async () => 'src/a.ts\nREADME.md\n' });
    await flagChanged(opts);
    assert.deepEqual(sent[0]?.body, { commit: COMMIT, dryRun: true, paths: ['src/a.ts', 'README.md'] });
    assert.match(opts.lines[0] ?? '', /^Would flag 1 note for review from 2 changed files:$/);
    assert.equal(opts.lines[1], '  src/a.ts: Note on src/a.ts (id-src/a.ts)');
  });

  it('makes no request and needs no credential for an empty diff', async () => {
    const { apiClient, sent } = fakeApi();
    const opts = options({ apiClient, readStdin: async () => '\n', serviceToken: undefined });
    const previous = process.env.BRAINMCP_SERVICE_TOKEN;
    delete process.env.BRAINMCP_SERVICE_TOKEN;
    try {
      await flagChanged(opts);
    } finally {
      if (previous !== undefined) process.env.BRAINMCP_SERVICE_TOKEN = previous;
    }
    assert.equal(sent.length, 0);
    assert.deepEqual(opts.lines, ['No changed files.']);
  });

  it('prints one JSON document across several requests', async () => {
    const { apiClient, sent } = fakeApi();
    const paths = Array.from({ length: 600 }, (_, index) => `f${index}.ts`);
    const opts = options({ apiClient, json: true, readStdin: async () => paths.join('\n') });
    await flagChanged(opts);
    assert.equal(sent.length, 2);
    assert.equal(opts.lines.length, 1);
    const printed = JSON.parse(opts.lines[0]!) as { changedPaths: number; flaggedCount: number; workspaceId: string };
    assert.equal(printed.changedPaths, 600);
    assert.equal(printed.flaggedCount, 600);
    assert.equal(printed.workspaceId, 'workspace-1');
  });

  it('says when the server flagged only part of a large match', async () => {
    const { apiClient } = fakeApi(() => new Response(JSON.stringify({ flagged: [], ignoredPaths: 0, truncated: true, workspaceId: 'w' }), { status: 200 }));
    const opts = options({ apiClient, commit: COMMIT, readStdin: async () => 'a.ts' });
    await flagChanged(opts);
    assert.match(opts.lines.at(-1) ?? '', /Run this again with the same commit/);
  });

  it('follows nextAfter until the whole match is flagged, without a commit', async () => {
    const { apiClient, sent } = fakeApi((body) => new Response(JSON.stringify(body.after === 'n2'
      ? { flagged: [{ id: 'n3', path: 'a.ts', title: 'Three', type: 'neuron' }], ignoredPaths: 0, truncated: false, workspaceId: 'w' }
      : { flagged: [{ id: 'n1', path: 'a.ts', title: 'One', type: 'neuron' }, { id: 'n2', path: 'a.ts', title: 'Two', type: 'neuron' }], ignoredPaths: 0, nextAfter: 'n2', truncated: true, workspaceId: 'w' }),
    { status: 200 }));
    const opts = options({ apiClient, json: true, readStdin: async () => 'a.ts' });
    await flagChanged(opts);
    assert.deepEqual(sent.map((call) => call.body.after), [undefined, 'n2']);
    const printed = JSON.parse(opts.lines[0]!) as { flaggedCount: number; truncated: boolean };
    assert.equal(printed.flaggedCount, 3);
    assert.equal(printed.truncated, false);
  });

  it('waits out a 429 for its Retry-After, then carries on', async () => {
    let limited = 1;
    const { apiClient, sent } = fakeApi((body) => {
      if (body.paths[0] === 'f500.ts' && limited-- > 0) {
        return new Response(JSON.stringify({ error: 'rate_limited' }), { headers: { 'Retry-After': '7' }, status: 429 });
      }
      return new Response(JSON.stringify({ flagged: body.paths.map((p) => ({ id: `id-${p}`, path: p, title: p, type: 'neuron' })), ignoredPaths: 0, truncated: false, workspaceId: 'w' }), { status: 200 });
    });
    const waits: number[] = [];
    const paths = Array.from({ length: 600 }, (_, index) => `f${index}.ts`);
    const opts = options({ apiClient, json: true, readStdin: async () => paths.join('\n'), sleep: async (ms) => void waits.push(ms) });
    await flagChanged(opts);
    assert.deepEqual(waits, [7000]);
    assert.equal(sent.length, 3);
    assert.equal((JSON.parse(opts.lines[0]!) as { flaggedCount: number }).flaggedCount, 600);
  });

  it('when the limit outlasts its retries, prints what it did and where it stopped, then fails', async () => {
    const { apiClient, sent } = fakeApi((body) => (body.paths[0] === 'f500.ts'
      ? new Response('{}', { headers: { 'Retry-After': '600' }, status: 429 })
      : new Response(JSON.stringify({ flagged: [{ id: 'n1', path: 'f0.ts', title: 'One', type: 'neuron' }], ignoredPaths: 0, truncated: false, workspaceId: 'w' }), { status: 200 })));
    const waits: number[] = [];
    const paths = Array.from({ length: 600 }, (_, index) => `f${index}.ts`);
    const opts = options({ apiClient, commit: COMMIT, json: true, readStdin: async () => paths.join('\n'), sleep: async (ms) => void waits.push(ms) });
    await assert.rejects(flagChanged(opts), (error: { status?: number }) => error.status === 429);
    // Three retries, each capped at a minute.
    assert.deepEqual(waits, [60_000, 60_000, 60_000]);
    assert.equal(sent.length, 5);
    const printed = JSON.parse(opts.lines[0]!) as { flaggedCount: number; stopped: { nextAfter: string | null; pathsDone: number; status: number } };
    assert.equal(printed.flaggedCount, 1);
    assert.deepEqual({ ...printed.stopped, error: undefined }, { error: undefined, nextAfter: null, pathsDone: 500, status: 429 });
  });

  it('never sends a stored OAuth sign-in: the route takes a service credential only', async () => {
    const { apiClient, sent } = fakeApi();
    const store = new MemoryCredentialStore();
    await store.set({ accessToken: 'oauth-token', authType: 'oauth', updatedAt: new Date().toISOString(), version: 1 });
    const previous = process.env.BRAINMCP_SERVICE_TOKEN;
    delete process.env.BRAINMCP_SERVICE_TOKEN;
    try {
      await assert.rejects(
        flagChanged(options({ apiClient, readStdin: async () => 'a.ts', serviceToken: undefined, store })),
        (error: Error & { status?: number }) => {
          assert.equal(error.status, 401);
          assert.match(error.message, /kb:source_changes/);
          return true;
        },
      );
    } finally {
      if (previous !== undefined) process.env.BRAINMCP_SERVICE_TOKEN = previous;
    }
    assert.equal(sent.length, 0);
  });

  it('uses a stored service token', async () => {
    const { apiClient, sent } = fakeApi();
    const store = new MemoryCredentialStore();
    await store.set({ authType: 'service', serviceToken: 'brain_sk_stored', updatedAt: new Date().toISOString(), version: 1 });
    const previous = process.env.BRAINMCP_SERVICE_TOKEN;
    delete process.env.BRAINMCP_SERVICE_TOKEN;
    try {
      await flagChanged(options({ apiClient, readStdin: async () => 'a.ts', serviceToken: undefined, store }));
    } finally {
      if (previous !== undefined) process.env.BRAINMCP_SERVICE_TOKEN = previous;
    }
    assert.equal(sent[0]?.auth, 'Bearer brain_sk_stored');
  });
});

describe('flag-changed through dispatch', () => {
  it('exits 0 with notes flagged and with none', async () => {
    const root = gitRepo();
    const { apiClient } = fakeApi();
    const previous = process.env.BRAINMCP_SERVICE_TOKEN;
    process.env.BRAINMCP_SERVICE_TOKEN = 'brain_sk_env';
    try {
      const lines: string[] = [];
      assert.equal(await dispatch(['flag-changed', '--json'], { apiClient, cwd: root, output: (line) => lines.push(line), store: new MemoryCredentialStore() }), CLI_EXIT_CODES.SUCCESS);
      assert.equal((JSON.parse(lines[0]!) as { flaggedCount: number }).flaggedCount, 3);
      const none = fakeApi(() => new Response(JSON.stringify({ flagged: [], ignoredPaths: 0, truncated: false, workspaceId: 'w' }), { status: 200 }));
      assert.equal(await dispatch(['flag-changed'], { apiClient: none.apiClient, cwd: root, output: () => undefined, store: new MemoryCredentialStore() }), CLI_EXIT_CODES.SUCCESS);
    } finally {
      if (previous === undefined) delete process.env.BRAINMCP_SERVICE_TOKEN;
      else process.env.BRAINMCP_SERVICE_TOKEN = previous;
    }
    fs.rmSync(root, { force: true, recursive: true });
  });

  it('maps refusals onto the documented exit codes', async (t) => {
    const root = gitRepo();
    const previous = process.env.BRAINMCP_SERVICE_TOKEN;
    process.env.BRAINMCP_SERVICE_TOKEN = 'brain_sk_env';
    const withStatus = (status: number) => fakeApi(() => new Response('{}', { status })).apiClient;
    const run = (args: string[], apiClient: ApiClient) => dispatch(args, { apiClient, cwd: root, output: () => undefined, store: new MemoryCredentialStore() });
    t.mock.method(console, 'error', () => undefined);
    try {
      assert.equal(await run(['flag-changed'], withStatus(401)), CLI_EXIT_CODES.AUTH_REQUIRED);
      assert.equal(await run(['flag-changed'], withStatus(403)), CLI_EXIT_CODES.PERMISSION_DENIED);
      assert.equal(await run(['flag-changed', '--base', 'no-such-ref'], withStatus(200)), CLI_EXIT_CODES.CONFIGURATION_ERROR);
      delete process.env.BRAINMCP_SERVICE_TOKEN;
      assert.equal(await run(['flag-changed'], withStatus(200)), CLI_EXIT_CODES.AUTH_REQUIRED);
    } finally {
      if (previous === undefined) delete process.env.BRAINMCP_SERVICE_TOKEN;
      else process.env.BRAINMCP_SERVICE_TOKEN = previous;
    }
    fs.rmSync(root, { force: true, recursive: true });
  });

  it('parses its flags and refuses them elsewhere', () => {
    const parsed = parseCliArgs(['flag-changed', '--base', 'origin/main', '--head', 'HEAD', '--commit', COMMIT, '--dry-run', '--json']);
    assert.deepEqual([parsed.base, parsed.head, parsed.commit, parsed.dryRun, parsed.json], ['origin/main', 'HEAD', COMMIT, true, true]);
    assert.equal(parseCliArgs(['flag-changed', '--stdin']).stdin, true);
    assert.throws(() => parseCliArgs(['flag-changed', '--stdin', '--base', 'main']), /--stdin or --base/);
    assert.throws(() => parseCliArgs(['flag-changed', '--commit', 'main']), /hexadecimal/);
    assert.throws(() => parseCliArgs(['doctor', '--stdin']), /only with `brainmcp flag-changed`/);
    assert.throws(() => parseCliArgs(['init', '--base', 'main']), /only with `brainmcp flag-changed`/);
  });
});
