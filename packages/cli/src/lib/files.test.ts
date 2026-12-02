import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fsPromises, { chmod, lstat, mkdtemp, readdir, readFile, realpath, stat, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { describe, it, mock } from 'node:test';
import { applyChanges, renderDiff, toAbsolute } from './files.js';
import { backupDirFor, isCleanInGit, listBackupSets, writeBackup } from './backups.js';

describe('toAbsolute', () => {
  it('keeps absolute paths and resolves relative or ~ paths against the root on Windows and POSIX', () => {
    assert.equal(toAbsolute('D:\\work\\project', 'C:\\Users\\me\\.codex\\hooks.json', path.win32), 'C:\\Users\\me\\.codex\\hooks.json');
    assert.equal(toAbsolute('D:\\work\\project', '\\\\server\\share\\hooks.json', path.win32), '\\\\server\\share\\hooks.json');
    assert.equal(toAbsolute('C:\\Users\\me', '~/.claude.json', path.win32), 'C:\\Users\\me\\.claude.json');
    assert.equal(toAbsolute('C:\\Users\\me', '~\\.claude.json', path.win32), 'C:\\Users\\me\\.claude.json');
    assert.equal(toAbsolute('D:\\work\\project', '.cursor/hooks.json', path.win32), 'D:\\work\\project\\.cursor\\hooks.json');
    assert.equal(toAbsolute('/work/project', '/home/me/.codex/hooks.json', path.posix), '/home/me/.codex/hooks.json');
    assert.equal(toAbsolute('/home/me', '~/.claude.json', path.posix), '/home/me/.claude.json');
  });
});

describe('renderDiff', () => {
  it('shows reordered lines instead of hiding changes with set-style comparison', () => {
    const diff = renderDiff({
      path: '/tmp/config.json',
      before: 'alpha\nbeta\ngamma\n',
      after: 'alpha\ngamma\nbeta\n',
    });

    assert.match(diff, /-beta\n-gamma\n\+gamma\n\+beta/);
  });

  it('shows removal of a duplicate line', () => {
    const diff = renderDiff({
      path: '/tmp/instructions.md',
      before: 'same\nsame\nend\n',
      after: 'same\nend\n',
    });

    assert.match(diff, /-same/);
  });
});

describe('applyChanges', () => {
  it('never creates the rewrite temp file with wider permissions than a 0600 original', { skip: process.platform === 'win32' }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'brainmcp-files-'));
    const path = join(root, 'credentials.json');
    await writeFile(path, 'before\n');
    await chmod(path, 0o600);
    // Observe the temp file's mode at the moment it is chmod-ed, before the rename.
    const temporaryModes: number[] = [];
    const originalChmod = fsPromises.chmod;
    mock.method(fsPromises, 'chmod', async (target: string, mode: number) => {
      temporaryModes.push((await stat(target)).mode & 0o777);
      return originalChmod(target, mode);
    });
    syncBuiltinESMExports();
    try {
      await applyChanges([{ path, before: 'before\n', after: 'after\n', backup: false }]);
    } finally {
      mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.equal(temporaryModes.length, 1);
    assert.equal(temporaryModes[0]! & ~0o600, 0);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.equal(await readFile(path, 'utf8'), 'after\n');
  });

  it('refuses to overwrite a file that changed after the preview', async () => {
    const root = await mkdtemp(join(tmpdir(), 'brainmcp-files-'));
    const path = join(root, 'config.json');
    await writeFile(path, 'previewed\n');
    await writeFile(path, 'changed elsewhere\n');

    await assert.rejects(
      applyChanges([{ path, before: 'previewed\n', after: 'brainmcp update\n' }]),
      /changed after the preview/
    );
    assert.equal(await readFile(path, 'utf8'), 'changed elsewhere\n');
  });

  it('updates a symlink target without replacing the symlink', { skip: process.platform === 'win32' }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'brainmcp-files-'));
    const target = join(root, 'dotfiles-config.json');
    const path = join(root, 'config.json');
    await writeFile(target, 'before\n');
    await symlink(target, path);

    await applyChanges([{ path, before: 'before\n', after: 'after\n' }]);

    assert.equal((await lstat(path)).isSymbolicLink(), true);
    assert.equal(await readFile(target, 'utf8'), 'after\n');
  });

  it('copies a changed or removed file into the brain home, never beside it', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'brainmcp-files-')));
    const brainHome = join(await mkdtemp(join(tmpdir(), 'brainmcp-files-home-')), '.brainmcp');
    const config = join(root, 'config.json');
    const guidance = join(root, 'AGENTS.md');
    await writeFile(config, 'before\n');
    await writeFile(guidance, 'guidance\n');

    const result = await applyChanges([
      { path: config, before: 'before\n', after: 'after\n' },
      { path: guidance, before: 'guidance\n', after: undefined },
      { path: join(root, 'new.json'), before: undefined, after: '{}\n' },
    ], { brainHome, now: () => 1_760_000_000_000, isCleanInGit: async () => false });

    assert.deepEqual(result.cleanInGit, []);
    assert.deepEqual(result.backups.map(({ path }) => path), [config, guidance]);
    for (const { path, backup } of result.backups) {
      assert.equal(join(backup, '..'), backupDirFor(path, brainHome));
    }
    assert.equal(await readFile(result.backups[0]!.backup, 'utf8'), 'before\n');
    assert.equal(await readFile(result.backups[1]!.backup, 'utf8'), 'guidance\n');
    assert.deepEqual((await readdir(root)).sort(), ['config.json', 'new.json']);
  });

  it('skips the copy only for a file clean in Git; modified, staged, added and untracked files are backed up', async (t) => {
    try {
      execFileSync('git', ['--version'], { stdio: 'ignore' });
    } catch {
      return t.skip('git is not installed');
    }
    const repo = await realpath(await mkdtemp(join(tmpdir(), 'brainmcp-files-git-')));
    const brainHome = await mkdtemp(join(tmpdir(), 'brainmcp-files-home-'));
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { stdio: 'ignore' });
    git('init', '--quiet');
    const file = (name: string) => join(repo, name);
    for (const name of ['clean.json', 'modified.json', 'staged.json', 'dotfile.json']) await writeFile(file(name), '{}\n');
    git('add', '.');
    git('commit', '--quiet', '-m', 'init');
    await writeFile(file('modified.json'), '{"local":1}\n'); // working tree only
    await writeFile(file('staged.json'), '{"staged":1}\n');
    git('add', 'staged.json'); // index only: the working tree matches the index
    await writeFile(file('added.json'), '{}\n');
    git('add', 'added.json'); // never committed
    await writeFile(file('AGENTS.md'), 'local\n'); // untracked

    const result = await applyChanges([
      { path: file('clean.json'), before: '{}\n', after: '{"a":1}\n' },
      { path: file('modified.json'), before: '{"local":1}\n', after: '{"a":1}\n' },
      { path: file('staged.json'), before: '{"staged":1}\n', after: '{"a":1}\n' },
      { path: file('added.json'), before: '{}\n', after: undefined },
      { path: file('AGENTS.md'), before: 'local\n', after: 'managed\n' },
    ], { brainHome });

    assert.deepEqual(result.cleanInGit, [file('clean.json')]);
    assert.deepEqual(result.backups.map(({ path }) => path), ['modified.json', 'staged.json', 'added.json', 'AGENTS.md'].map(file));
    assert.equal(await readFile(result.backups[0]!.backup, 'utf8'), '{"local":1}\n', 'the uncommitted edit is recoverable');
    assert.equal(await readFile(result.backups[1]!.backup, 'utf8'), '{"staged":1}\n', 'the staged-only edit is recoverable');
    assert.deepEqual(new Set(listBackupSets(brainHome).map((set) => set.originalPath)), new Set(['modified.json', 'staged.json', 'added.json', 'AGENTS.md'].map(file)));
    assert.equal((await readdir(repo)).some((name) => name.includes('.bak')), false);

    // A symlinked dotfile is judged by the file whose content changes: here a clean one in a dotfiles repository.
    if (process.platform === 'win32') return;
    const home = await mkdtemp(join(tmpdir(), 'brainmcp-files-dotfiles-'));
    const link = join(home, '.claude.json');
    await symlink(file('dotfile.json'), link);
    const linked = await applyChanges([{ path: link, before: '{}\n', after: '{"a":2}\n' }], { brainHome });
    assert.deepEqual(linked, { backups: [], cleanInGit: [link] });
  });

  it('backs a file up when the Git check fails', async () => {
    const root = await mkdtemp(join(tmpdir(), 'brainmcp-files-'));
    const brainHome = await mkdtemp(join(tmpdir(), 'brainmcp-files-home-'));
    const config = join(root, 'config.json');
    await writeFile(config, 'before\n');
    const result = await applyChanges([{ path: config, before: 'before\n', after: 'after\n' }], {
      brainHome,
      isCleanInGit: (file) => isCleanInGit(file, { gitBinary: join(root, 'missing-git') }),
    });
    assert.equal(result.backups.length, 1);
    assert.deepEqual(result.cleanInGit, []);
  });

  it('fails before changing any file when the backups directory cannot be created', async () => {
    const root = await mkdtemp(join(tmpdir(), 'brainmcp-files-'));
    const brainHome = await mkdtemp(join(tmpdir(), 'brainmcp-files-home-'));
    // A file where the backups directory belongs (as unusable as an unwritable or symlinked one).
    await writeFile(join(brainHome, 'backups'), 'not a directory');
    const shim = join(root, 'shim.mjs');
    const config = join(root, 'config.json');
    await writeFile(shim, 'old\n');
    await writeFile(config, 'before\n');

    await assert.rejects(
      applyChanges([
        // Needs no copy, and comes first: it must not be written either.
        { path: shim, before: 'old\n', after: 'new\n', backup: false },
        { path: config, before: 'before\n', after: 'after\n' },
      ], { brainHome, isCleanInGit: async () => false }),
      /not a directory/
    );
    assert.equal(await readFile(shim, 'utf8'), 'old\n');
    assert.equal(await readFile(config, 'utf8'), 'before\n');
  });

  it('writes no copy for a generated file marked backup: false', async () => {
    const root = await mkdtemp(join(tmpdir(), 'brainmcp-files-'));
    const brainHome = await mkdtemp(join(tmpdir(), 'brainmcp-files-home-'));
    const shim = join(root, 'shim.mjs');
    await writeFile(shim, 'old\n');
    let checked = 0;
    const result = await applyChanges([{ path: shim, before: 'old\n', after: 'new\n', backup: false }], {
      brainHome,
      isCleanInGit: async () => { checked += 1; return false; },
    });
    assert.deepEqual(result, { backups: [], cleanInGit: [] });
    assert.equal(checked, 0, 'no Git check for a file that is never backed up');
    assert.deepEqual(listBackupSets(brainHome), []);
  });

  it('prunes past-retention backups when it writes a new one, and leaves legacy copies alone', async () => {
    const root = await mkdtemp(join(tmpdir(), 'brainmcp-files-'));
    const brainHome = await mkdtemp(join(tmpdir(), 'brainmcp-files-home-'));
    const config = join(root, 'config.json');
    const legacy = `${config}.brainmcp.bak-1700000000000-abcdef`;
    await writeFile(config, 'v0\n');
    await writeFile(legacy, 'legacy\n');
    const now = 1_760_000_000_000;
    const old = writeBackup(config, 'expired', { brainHome, now: now - 31 * 24 * 60 * 60 * 1000 });
    for (let index = 1; index <= 10; index += 1) writeBackup(config, `v${index}`, { brainHome, now: now - index * 1000 });
    const otherOld = writeBackup(join(root, 'other.json'), 'expired', { brainHome, now: now - 31 * 24 * 60 * 60 * 1000 });

    const result = await applyChanges([{ path: config, before: 'v0\n', after: 'v11\n' }], { brainHome, now: () => now, isCleanInGit: async () => false });

    const [set] = listBackupSets(brainHome).filter((entry) => entry.originalPath === config);
    assert.equal(set!.backups.length, 10);
    assert.equal(set!.backups[0]!.path, result.backups[0]!.backup, 'the newest backup is kept');
    assert.equal(await readFile(result.backups[0]!.backup, 'utf8'), 'v0\n');
    await assert.rejects(readFile(old), { code: 'ENOENT' });
    await assert.rejects(readFile(otherOld), { code: 'ENOENT' });
    assert.equal(await readFile(legacy, 'utf8'), 'legacy\n');
  });
});
