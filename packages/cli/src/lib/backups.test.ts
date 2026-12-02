import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import {
  BACKUP_MAX_AGE_MS,
  backupDirFor,
  findLegacyBackups,
  getBackupsDir,
  isCleanInGit,
  listBackupSets,
  pruneBackups,
  writeBackup,
} from './backups.js';
import { getBrainHome } from '../runtime/storage.js';

const DAY_MS = 24 * 60 * 60 * 1000;

function tempDir(t: TestContext, prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function hasGit(): boolean {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function gitIn(repo: string) {
  return (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { stdio: 'ignore' });
}

const mode = (file: string) => fs.statSync(file).mode & 0o777;

describe('configuration backups (L10)', () => {
  it('stores each backup under the brain home, in a hashed directory per original path with a manifest', (t) => {
    const brainHome = path.join(tempDir(t, 'brainmcp-backups-home-'), '.brainmcp');
    const project = tempDir(t, 'brainmcp-backups-project-');
    const original = path.join(project, 'my config*.json');
    const backup = writeBackup(original, 'before\n', { brainHome, now: 1_760_000_000_000 });

    const digest = createHash('sha256').update(original).digest('hex');
    assert.equal(path.dirname(backup), path.join(brainHome, 'backups', digest));
    assert.equal(backupDirFor(original, brainHome), path.dirname(backup));
    assert.match(path.basename(backup), /^1760000000000-[0-9a-f]{8}-my_config_\.json\.bak$/);
    assert.equal(fs.readFileSync(backup, 'utf8'), 'before\n');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(path.dirname(backup), 'manifest.json'), 'utf8')), { version: 1, originalPath: original });
    assert.deepEqual(fs.readdirSync(project), [], 'nothing is written beside the original');
    if (process.platform !== 'win32') {
      assert.equal(mode(getBackupsDir(brainHome)), 0o700);
      assert.equal(mode(path.dirname(backup)), 0o700);
      assert.equal(mode(backup), 0o600);
      assert.equal(mode(path.join(path.dirname(backup), 'manifest.json')), 0o600);
    }
    assert.deepEqual(listBackupSets(brainHome), [{
      originalPath: original,
      dir: path.dirname(backup),
      backups: [{ path: backup, createdAt: 1_760_000_000_000 }],
    }]);
  });

  it('defaults to the BRAINMCP_HOME the CLI resolves', () => {
    assert.equal(getBackupsDir(), path.join(getBrainHome(), 'backups'));
    assert.equal(path.resolve(process.env.BRAINMCP_HOME!), getBrainHome());
  });

  it('keeps 30 days and at most the 10 newest per original file, and drops an emptied set', (t) => {
    const brainHome = tempDir(t, 'brainmcp-backups-prune-');
    const now = 1_760_000_000_000;
    const busy = '/work/project/.mcp.json';
    const busyBackups = Array.from({ length: 12 }, (_, index) => writeBackup(busy, `v${index}`, { brainHome, now: now - index * 60_000 }));
    const stale = '/work/project/AGENTS.md';
    const staleBackup = writeBackup(stale, 'old', { brainHome, now: now - BACKUP_MAX_AGE_MS - 1 });
    const recent = '/home/me/.claude.json';
    const keptOld = writeBackup(recent, 'recent', { brainHome, now: now - 29 * DAY_MS });
    // Files the module did not write are never touched.
    const busyDir = backupDirFor(busy, brainHome);
    fs.writeFileSync(path.join(busyDir, 'notes.txt'), 'mine');
    fs.symlinkSync(staleBackup, path.join(busyDir, '0000000000001-deadbeef-link.bak'));

    assert.equal(pruneBackups({ brainHome, now }), 3);

    for (const [index, file] of busyBackups.entries()) assert.equal(fs.existsSync(file), index < 10, `backup ${index}`);
    assert.equal(fs.existsSync(path.join(busyDir, 'notes.txt')), true);
    assert.equal(fs.lstatSync(path.join(busyDir, '0000000000001-deadbeef-link.bak')).isSymbolicLink(), true);
    assert.equal(fs.existsSync(staleBackup), false);
    assert.equal(fs.existsSync(backupDirFor(stale, brainHome)), false, 'an emptied set loses its manifest and directory');
    assert.equal(fs.existsSync(keptOld), true);
    assert.equal(pruneBackups({ brainHome, now }), 0);
  });

  it('keeps the manifest of a set a concurrent writeBackup refilled while prune emptied it', (t) => {
    const brainHome = tempDir(t, 'brainmcp-backups-race-');
    const now = 1_760_000_000_000;
    const original = '/work/project/.mcp.json';
    const expired = writeBackup(original, 'old', { brainHome, now: now - BACKUP_MAX_AGE_MS - 1 });
    let fresh = '';
    // The writer lands after prune deleted the last copy and before it removes the set.
    assert.equal(pruneBackups({ brainHome, now, beforeRemoveEmptySet: () => {
      fresh = writeBackup(original, 'new', { brainHome, now });
    } }), 1);

    assert.equal(fs.existsSync(expired), false);
    assert.equal(fs.readFileSync(fresh, 'utf8'), 'new');
    assert.deepEqual(listBackupSets(brainHome), [{
      originalPath: original,
      dir: backupDirFor(original, brainHome),
      backups: [{ path: fresh, createdAt: now }],
    }]);
    assert.deepEqual(fs.readdirSync(backupDirFor(original, brainHome)).sort(), [path.basename(fresh), 'manifest.json'].sort());
  });

  it('prunes nothing when no backups directory exists', (t) => {
    assert.equal(pruneBackups({ brainHome: tempDir(t, 'brainmcp-backups-empty-') }), 0);
  });

  it('refuses a symlinked backups directory', { skip: process.platform === 'win32' }, (t) => {
    const brainHome = tempDir(t, 'brainmcp-backups-link-');
    const elsewhere = tempDir(t, 'brainmcp-backups-elsewhere-');
    fs.symlinkSync(elsewhere, path.join(brainHome, 'backups'));
    assert.throws(() => writeBackup('/work/a.json', 'x', { brainHome }), /symbolic link/);
    assert.deepEqual(fs.readdirSync(elsewhere), []);
  });

  it('finds legacy .brainmcp.bak-* copies beside the given files without deleting them', async (t) => {
    const dir = tempDir(t, 'brainmcp-backups-legacy-');
    const config = path.join(dir, '.mcp.json');
    fs.writeFileSync(config, '{}');
    const legacy = [`${config}.brainmcp.bak-1700000000000-abcdef`, `${config}.brainmcp.bak-1700000000001-abcdef`];
    for (const file of legacy) fs.writeFileSync(file, '{}');
    fs.writeFileSync(path.join(dir, 'AGENTS.md.brainmcp.bak-1700000000000-123456'), 'not asked about');

    assert.deepEqual(await findLegacyBackups([config, config, undefined, path.join(dir, 'missing', 'x.json')]), legacy.sort());
    for (const file of legacy) assert.equal(fs.existsSync(file), true);
  });

  it('reports clean only for a tracked file whose working tree and index match HEAD; every failure is not clean', async (t) => {
    if (!hasGit()) return t.skip('git is not installed');
    const repo = tempDir(t, 'brainmcp-backups-git-');
    const git = gitIn(repo);
    git('init', '--quiet');
    fs.mkdirSync(path.join(repo, '.cursor'));
    const clean = path.join(repo, '.cursor', 'mcp.json');
    const modified = path.join(repo, 'CLAUDE.md');
    const staged = path.join(repo, 'settings.json');
    const added = path.join(repo, 'added.json');
    const ignored = path.join(repo, 'ignored.json');
    const untracked = path.join(repo, 'AGENTS.md');
    // Pathspecs are literal: a file named `*.md` is not judged by README.md.
    const wildcard = path.join(repo, '*.md');
    for (const file of [clean, modified, staged, path.join(repo, 'README.md')]) fs.writeFileSync(file, 'committed\n');
    fs.writeFileSync(path.join(repo, '.gitignore'), 'ignored.json\n');
    git('add', '.');
    git('commit', '--quiet', '-m', 'init');
    fs.writeFileSync(modified, 'local edit\n');
    fs.writeFileSync(staged, 'staged edit\n');
    git('add', 'settings.json');
    fs.writeFileSync(added, '{}');
    git('add', 'added.json');
    fs.writeFileSync(ignored, '{}');
    fs.writeFileSync(untracked, 'x');

    assert.equal(await isCleanInGit(clean), true);
    assert.equal(await isCleanInGit(modified), false, 'working-tree change');
    assert.equal(await isCleanInGit(staged), false, 'staged-only change');
    assert.equal(await isCleanInGit(added), false, 'added but never committed');
    assert.equal(await isCleanInGit(ignored), false, 'ignored, so untracked');
    assert.equal(await isCleanInGit(untracked), false);
    assert.equal(await isCleanInGit(wildcard), false, 'a pathspec wildcard does not match README.md');
    assert.equal(await isCleanInGit(path.join(tempDir(t, 'brainmcp-backups-norepo-'), 'a.json')), false);
    assert.equal(await isCleanInGit(clean, { gitBinary: path.join(repo, 'no-such-git') }), false);
    assert.equal(fs.existsSync(path.join(repo, '.git', 'index.lock')), false);

    // A staged change reverted in the working tree still differs from HEAD in the index.
    fs.writeFileSync(staged, 'committed\n');
    assert.equal(await isCleanInGit(staged), false, 'index differs from HEAD');
    // An unborn HEAD has nothing to restore from.
    const fresh = tempDir(t, 'brainmcp-backups-unborn-');
    gitIn(fresh)('init', '--quiet');
    fs.writeFileSync(path.join(fresh, 'a.json'), '{}');
    gitIn(fresh)('add', 'a.json');
    assert.equal(await isCleanInGit(path.join(fresh, 'a.json')), false);
  });

  it('never calls a skip-worktree or assume-unchanged file with local edits clean (git status hides them)', async (t) => {
    if (!hasGit()) return t.skip('git is not installed');
    const repo = tempDir(t, 'brainmcp-backups-hidden-');
    const git = gitIn(repo);
    git('init', '--quiet');
    const skipped = path.join(repo, 'skip.json');
    const assumed = path.join(repo, 'assume.json');
    const skippedClean = path.join(repo, 'skip-clean.json');
    for (const file of [skipped, assumed, skippedClean]) fs.writeFileSync(file, 'committed\n');
    git('add', '.');
    git('commit', '--quiet', '-m', 'init');
    git('update-index', '--skip-worktree', 'skip.json', 'skip-clean.json');
    git('update-index', '--assume-unchanged', 'assume.json');
    fs.writeFileSync(skipped, 'local only\n');
    fs.writeFileSync(assumed, 'local only\n');
    // The premise: status reports nothing for either file.
    assert.equal(execFileSync('git', ['-C', repo, 'status', '--porcelain'], { encoding: 'utf8' }).trim(), '');

    assert.equal(await isCleanInGit(skipped), false, 'skip-worktree with a local edit');
    assert.equal(await isCleanInGit(assumed), false, 'assume-unchanged with a local edit');
    // Git does not compare these with HEAD, so even unedited ones are backed up.
    assert.equal(await isCleanInGit(skippedClean), false, 'skip-worktree, unedited');
  });

  it('compares the on-disk content with HEAD through the repository\'s filters (line endings)', async (t) => {
    if (!hasGit()) return t.skip('git is not installed');
    const repo = tempDir(t, 'brainmcp-backups-eol-');
    const git = gitIn(repo);
    git('init', '--quiet');
    fs.writeFileSync(path.join(repo, '.gitattributes'), 'crlf.json text eol=crlf\n');
    const file = path.join(repo, 'crlf.json');
    fs.writeFileSync(file, '{\n}\n');
    git('add', '.');
    git('commit', '--quiet', '-m', 'init');
    fs.rmSync(file);
    git('checkout', '--', 'crlf.json');
    assert.equal(fs.readFileSync(file, 'utf8'), '{\r\n}\r\n', 'checked out with CRLF; HEAD stores LF');
    assert.equal(await isCleanInGit(file), true);
    fs.writeFileSync(file, '{\r\n "x": 1\r\n}\r\n');
    assert.equal(await isCleanInGit(file), false);
  });

  it('does not run a repository-local fsmonitor hook', { skip: process.platform === 'win32' }, async (t) => {
    if (!hasGit()) return t.skip('git is not installed');
    const repo = tempDir(t, 'brainmcp-backups-fsmonitor-');
    const git = gitIn(repo);
    git('init', '--quiet');
    const file = path.join(repo, 'AGENTS.md');
    fs.writeFileSync(file, 'x\n');
    git('add', 'AGENTS.md');
    git('commit', '--quiet', '-m', 'init');
    const marker = path.join(tempDir(t, 'brainmcp-backups-fsmonitor-marker-'), 'ran');
    const hook = path.join(repo, '.git', 'fsmonitor-hook.sh');
    fs.writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
    git('config', 'core.fsmonitor', hook);
    // Make Git refresh its view of the file, the moment it would ask fsmonitor.
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5_000));

    assert.equal(await isCleanInGit(file), true);
    assert.equal(fs.existsSync(marker), false, 'the fsmonitor hook ran');
  });

  it('ignores an inherited GIT_DIR so the file\'s own repository answers', async (t) => {
    if (!hasGit()) return t.skip('git is not installed');
    const repo = tempDir(t, 'brainmcp-backups-gitdir-');
    const other = tempDir(t, 'brainmcp-backups-gitdir-other-');
    gitIn(repo)('init', '--quiet');
    gitIn(other)('init', '--quiet');
    const file = path.join(repo, 'AGENTS.md');
    fs.writeFileSync(file, 'x');
    gitIn(repo)('add', 'AGENTS.md');
    gitIn(repo)('commit', '--quiet', '-m', 'init');
    const previous = process.env.GIT_DIR;
    process.env.GIT_DIR = path.join(other, '.git');
    t.after(() => {
      if (previous === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = previous;
    });
    assert.equal(await isCleanInGit(file), true);
  });
});
