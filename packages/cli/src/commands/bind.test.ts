import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { CLI_EXIT_CODES } from '../lib/cli-contracts.js';
import { enableCapture } from '../runtime/capture.js';
import { readProjectWorkspaceId } from '../runtime/orient.js';
import { bindProject, checkProjectBinding, resolveBindTarget, type BindOptions } from './bind.js';
import { dispatch } from './dispatch.js';

const workspaceA = '10000000-0000-4000-8000-00000000000a';
const workspaceB = '10000000-0000-4000-8000-00000000000b';

function tempDir(t: { after: (fn: () => void) => void }, prefix = 'brainmcp-bind-'): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A repository with a nested package directory to run from. */
function repo(t: { after: (fn: () => void) => void }) {
  const root = tempDir(t);
  fs.mkdirSync(path.join(root, '.git'));
  const nested = path.join(root, 'packages', 'app');
  fs.mkdirSync(nested, { recursive: true });
  return { root, nested, file: path.join(root, '.brainmcp.json') };
}

function run(t: { after: (fn: () => void) => void }, options: Partial<BindOptions> & Pick<BindOptions, 'startDir'>) {
  const output: string[] = [];
  const prompts: string[] = [];
  const baseDir = options.baseDir ?? tempDir(t, 'brainmcp-bind-home-');
  const result = bindProject({ yes: false, json: false, output: (message) => output.push(message),
    confirm: async (message) => { prompts.push(message); return true; }, ...options, baseDir });
  return { result, output, prompts };
}

describe('brainmcp bind', () => {
  it('targets the nearest existing binding, else the Git root, else the start directory', (t) => {
    const { root, nested, file } = repo(t);
    assert.deepEqual(resolveBindTarget(nested), { filePath: file, exists: false });
    const packageFile = path.join(root, 'packages', '.brainmcp.json');
    fs.writeFileSync(packageFile, '{}');
    assert.deepEqual(resolveBindTarget(nested), { filePath: packageFile, exists: true });
    const plain = tempDir(t);
    assert.deepEqual(resolveBindTarget(plain), { filePath: path.join(plain, '.brainmcp.json'), exists: false, requiresExplicitRoot: 'no_git_root' });
  });

  it('never crosses the nearest Git root to an ancestor binding (C2)', async (t) => {
    const outer = tempDir(t);
    const outerFile = path.join(outer, '.brainmcp.json');
    fs.writeFileSync(outerFile, JSON.stringify({ workspaceId: workspaceB }));
    const root = path.join(outer, 'checkout');
    fs.mkdirSync(path.join(root, '.git'), { recursive: true });
    const nested = path.join(root, 'src');
    fs.mkdirSync(nested);
    const file = path.join(root, '.brainmcp.json');
    assert.deepEqual(resolveBindTarget(nested), { filePath: file, exists: false });

    const unbind = run(t, { startDir: nested, unbind: true, yes: true });
    assert.equal(await unbind.result, CLI_EXIT_CODES.SUCCESS);
    // Hooks stop at the Git root too, so the outer file does not bind this repository.
    assert.match(unbind.output[0]!, /no workspace binding; nothing changed/);
    assert.deepEqual(readProjectWorkspaceId(nested), { kind: 'none' });
    assert.equal(fs.readFileSync(outerFile, 'utf8'), JSON.stringify({ workspaceId: workspaceB }));

    const bound = run(t, { startDir: nested, workspace: workspaceA, yes: true });
    assert.equal(await bound.result, CLI_EXIT_CODES.SUCCESS);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { workspaceId: workspaceA });
    assert.equal(fs.readFileSync(outerFile, 'utf8'), JSON.stringify({ workspaceId: workspaceB }));
  });

  it('refuses the home directory and directories outside Git unless --root is explicit (C2)', async (t) => {
    const home = tempDir(t, 'brainmcp-bind-fakehome-');
    const homeTarget = resolveBindTarget(home, home);
    assert.equal(homeTarget.requiresExplicitRoot, 'home_directory');
    await assert.rejects(run(t, { startDir: home, homeDir: home, workspace: workspaceA, yes: true }).result, /your home directory.*--root/s);
    assert.equal(fs.existsSync(path.join(home, '.brainmcp.json')), false);
    // A dotfiles repository at home is refused too.
    fs.mkdirSync(path.join(home, '.git'));
    await assert.rejects(run(t, { startDir: home, homeDir: home, workspace: workspaceA, yes: true }).result, /home directory/);

    const plain = tempDir(t);
    await assert.rejects(run(t, { startDir: plain, workspace: workspaceA, yes: true }).result, /not inside a Git repository/);
    assert.equal(fs.existsSync(path.join(plain, '.brainmcp.json')), false);
    // Status needs no --root.
    assert.equal(await run(t, { startDir: plain }).result, CLI_EXIT_CODES.SUCCESS);

    const explicit = run(t, { startDir: home, homeDir: home, workspace: workspaceA, yes: true, explicitRoot: true });
    assert.equal(await explicit.result, CLI_EXIT_CODES.SUCCESS);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, '.brainmcp.json'), 'utf8')), { workspaceId: workspaceA });
  });

  it('refuses the real home directory from the CLI without --root (C2)', async (t) => {
    const home = os.homedir();
    const errors = t.mock.method(console, 'error', () => undefined);
    const code = await dispatch(['bind', '--workspace', workspaceA, '--yes'], { baseDir: tempDir(t, 'brainmcp-bind-home-'), cwd: home, output: () => undefined });
    assert.equal(code, CLI_EXIT_CODES.CONFIGURATION_ERROR);
    assert.equal(fs.existsSync(path.join(home, '.brainmcp.json')), false);
    assert.ok(errors.mock.callCount() >= 1);
  });

  it('reports an unbound project and where capture sends its sessions', async (t) => {
    const { nested } = repo(t);
    const baseDir = tempDir(t, 'brainmcp-bind-home-');
    enableCapture({ baseDir, workspaceId: workspaceB });
    const status = run(t, { startDir: nested, baseDir, json: true });
    assert.equal(await status.result, CLI_EXIT_CODES.SUCCESS);
    const report = JSON.parse(status.output[0]!);
    assert.equal(report.bound, false);
    assert.equal(report.workspaceId, null);
    assert.match(report.capture, new RegExp(`captured into workspace ${workspaceB}, the account capture workspace`));
  });

  it('writes the binding at the Git root after confirmation and keeps other keys on rebind', async (t) => {
    const { nested, file } = repo(t);
    const first = run(t, { startDir: nested, workspace: workspaceA });
    assert.equal(await first.result, CLI_EXIT_CODES.SUCCESS);
    assert.deepEqual(first.prompts, [`Write ${file}?`]);
    assert.match(first.output[0]!, /workspaceId/);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { workspaceId: workspaceA });
    assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((name) => name.includes('.bak')), []);

    fs.writeFileSync(file, JSON.stringify({ workspaceId: workspaceA, capture: false }));
    const rebind = run(t, { startDir: nested, workspace: workspaceB, yes: true });
    assert.equal(await rebind.result, CLI_EXIT_CODES.SUCCESS);
    assert.deepEqual(rebind.prompts, []);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { workspaceId: workspaceB, capture: false });

    const same = run(t, { startDir: nested, workspace: workspaceB, json: true });
    assert.equal(await same.result, CLI_EXIT_CODES.SUCCESS);
    assert.deepEqual(same.prompts, []);
    assert.equal(JSON.parse(same.output[0]!).changed, false);
  });

  it('writes and compares workspace ids in lower case (2026-10-28 review sweep)', async (t) => {
    const { nested, file } = repo(t);
    const upper = workspaceA.toUpperCase();
    assert.equal(await run(t, { startDir: nested, workspace: upper, yes: true }).result, CLI_EXIT_CODES.SUCCESS);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { workspaceId: workspaceA });

    // A hand-written upper-case binding is the same workspace for bind and for the hooks.
    fs.writeFileSync(file, JSON.stringify({ workspaceId: upper }));
    const same = run(t, { startDir: nested, workspace: workspaceA, json: true });
    assert.equal(await same.result, CLI_EXIT_CODES.SUCCESS);
    assert.equal(JSON.parse(same.output[0]!).changed, false);
    assert.deepEqual(readProjectWorkspaceId(nested), { kind: 'workspace', configPath: file, workspaceId: workspaceA });
  });

  it('writes nothing when confirmation is declined', async (t) => {
    const { nested, file } = repo(t);
    const output: string[] = [];
    const code = await bindProject({ startDir: nested, workspace: workspaceA, yes: false, json: false,
      baseDir: tempDir(t, 'brainmcp-bind-home-'), output: (message) => output.push(message), confirm: async () => false });
    // The README lists a declined preview under exit code 1; earlier versions exited 0.
    assert.equal(code, CLI_EXIT_CODES.GENERAL_ERROR);
    assert.equal(fs.existsSync(file), false);
    assert.match(output.at(-1)!, /Cancelled; nothing was written/);

    fs.writeFileSync(file, JSON.stringify({ workspaceId: workspaceA }));
    const unbind = run(t, { startDir: nested, unbind: true, yes: false, confirm: async () => false });
    assert.equal(await unbind.result, CLI_EXIT_CODES.GENERAL_ERROR);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { workspaceId: workspaceA });
  });

  it('refuses a binding file the hooks would treat as invalid', async (t) => {
    const { nested, root, file } = repo(t);
    fs.writeFileSync(file, '[1, 2]');
    await assert.rejects(run(t, { startDir: nested, workspace: workspaceA, yes: true }).result, /must hold a JSON object/);
    fs.writeFileSync(file, '{ not json');
    await assert.rejects(run(t, { startDir: nested, workspace: workspaceA, yes: true }).result, /not valid JSON/);
    fs.rmSync(file);
    const target = path.join(root, 'elsewhere.json');
    fs.writeFileSync(target, '{}');
    fs.symlinkSync(target, file);
    await assert.rejects(run(t, { startDir: nested, workspace: workspaceA, yes: true }).result, /not a regular file/);
    assert.equal(fs.readFileSync(target, 'utf8'), '{}');
  });

  it('unbinds by removing only workspaceId, and the file once nothing else is left', async (t) => {
    const { nested, file } = repo(t);
    const nothing = run(t, { startDir: nested, unbind: true, yes: true });
    assert.equal(await nothing.result, CLI_EXIT_CODES.SUCCESS);
    assert.match(nothing.output[0]!, /no workspace binding; nothing changed/);

    fs.writeFileSync(file, JSON.stringify({ workspaceId: workspaceA, includePrompts: false }));
    assert.equal(await run(t, { startDir: nested, unbind: true, yes: true }).result, CLI_EXIT_CODES.SUCCESS);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { includePrompts: false });

    fs.writeFileSync(file, JSON.stringify({ workspaceId: workspaceA }));
    assert.equal(await run(t, { startDir: nested, unbind: true, yes: true }).result, CLI_EXIT_CODES.SUCCESS);
    assert.equal(fs.existsSync(file), false);
  });

  it('reports a file that unbind left with only policy keys as unbound, in status and doctor', async (t) => {
    const { nested, file } = repo(t);
    const baseDir = tempDir(t, 'brainmcp-bind-home-');
    fs.writeFileSync(file, JSON.stringify({ workspaceId: workspaceA, captureEnabled: false }));
    assert.equal(await run(t, { startDir: nested, unbind: true, yes: true, baseDir }).result, CLI_EXIT_CODES.SUCCESS);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { captureEnabled: false });

    const status = run(t, { startDir: nested, baseDir, json: true });
    assert.equal(await status.result, CLI_EXIT_CODES.SUCCESS);
    const report = JSON.parse(status.output[0]!);
    assert.equal(report.bound, false);
    assert.equal(report.invalid, false);
    assert.equal(report.file, file);
    const [, passed, detail] = checkProjectBinding(nested, baseDir);
    assert.equal(passed, true);
    assert.match(detail, /^not bound/);
    // Binding again keeps the policy keys.
    assert.equal(await run(t, { startDir: nested, workspace: workspaceB, yes: true, baseDir }).result, CLI_EXIT_CODES.SUCCESS);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { captureEnabled: false, workspaceId: workspaceB });
  });

  it('adds a project binding line to doctor that fails only for an invalid binding', (t) => {
    const { nested, file } = repo(t);
    const baseDir = tempDir(t, 'brainmcp-bind-home-');
    enableCapture({ baseDir, workspaceId: workspaceB });
    const [name, unboundPassed, unbound] = checkProjectBinding(nested, baseDir);
    assert.equal(name, 'project binding');
    assert.equal(unboundPassed, true);
    assert.match(unbound, /^not bound .*captured into workspace/);

    fs.writeFileSync(file, JSON.stringify({ workspaceId: workspaceA }));
    const [, boundPassed, bound] = checkProjectBinding(nested, baseDir);
    assert.equal(boundPassed, true);
    assert.match(bound, new RegExp(`^bound to workspace ${workspaceA} .*hooks skip this project`));

    fs.writeFileSync(file, JSON.stringify({ workspaceId: 'my-team' }));
    const [, invalidPassed, invalid] = checkProjectBinding(nested, baseDir);
    assert.equal(invalidPassed, false);
    assert.match(invalid, /has no valid workspaceId/);
  });

  it('is reachable from the CLI and rejects unbind --workspace and slugs', async (t) => {
    const { root, nested, file } = repo(t);
    const baseDir = tempDir(t, 'brainmcp-bind-home-');
    const errors = t.mock.method(console, 'error', () => undefined);
    const output: string[] = [];
    const context = { baseDir, cwd: nested, output: (message: string) => output.push(message) };
    assert.equal(await dispatch(['unbind', '--workspace', workspaceA], context), CLI_EXIT_CODES.USAGE_ERROR);
    assert.equal(await dispatch(['bind', '--workspace', 'my-team'], context), CLI_EXIT_CODES.USAGE_ERROR);
    assert.equal(errors.mock.callCount(), 2);
    assert.equal(fs.existsSync(file), false);

    // `--root <dir>` binds exactly that directory.
    assert.equal(await dispatch(['bind', '--workspace', workspaceA, '--root', nested, '--yes'], context), CLI_EXIT_CODES.SUCCESS);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(nested, '.brainmcp.json'), 'utf8')), { workspaceId: workspaceA });
    assert.equal(fs.existsSync(path.join(root, '.brainmcp.json')), false);
    assert.equal(await dispatch(['bind', '--json'], context), CLI_EXIT_CODES.SUCCESS);
    assert.equal(JSON.parse(output.at(-1)!).workspaceId, workspaceA);
  });

  it('--root <dir> binds exactly that directory, never a home-directory Git root above it', async (t) => {
    const home = tempDir(t, 'brainmcp-bind-dotfiles-home-');
    fs.mkdirSync(path.join(home, '.git'));
    const project = path.join(home, 'projects', 'foo');
    fs.mkdirSync(project, { recursive: true });
    // Without --root the home Git root is refused, with copy that matches how the walk stops.
    await assert.rejects(run(t, { startDir: project, homeDir: home, workspace: workspaceA, yes: true }).result,
      /home directory, so every directory below it that is not inside a Git repository of its own would inherit the binding \(a Git repository below it stops at its own root\)/);
    const explicit = run(t, { startDir: project, homeDir: home, workspace: workspaceA, yes: true, explicitRoot: true });
    assert.equal(await explicit.result, CLI_EXIT_CODES.SUCCESS);
    assert.equal(fs.existsSync(path.join(home, '.brainmcp.json')), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(project, '.brainmcp.json'), 'utf8')), { workspaceId: workspaceA });
    await assert.rejects(run(t, { startDir: path.join(home, 'missing'), homeDir: home, workspace: workspaceA, yes: true, explicitRoot: true }).result,
      /not an existing directory/);
  });

  it('unbind --root on a directory below a binding names the file it inherits from', async (t) => {
    const { root, nested, file } = repo(t);
    fs.writeFileSync(file, JSON.stringify({ workspaceId: workspaceA }));
    const unbind = run(t, { startDir: nested, unbind: true, yes: true, explicitRoot: true, json: true });
    assert.equal(await unbind.result, CLI_EXIT_CODES.SUCCESS);
    const report = JSON.parse(unbind.output[0]!);
    assert.equal(report.changed, false);
    assert.equal(report.inheritedFrom, file);
    const text = run(t, { startDir: nested, unbind: true, yes: true, explicitRoot: true });
    await text.result;
    assert.match(text.output[0]!, new RegExp(`inherits workspace ${workspaceA} from .*unbind --root ${root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.doesNotMatch(text.output[0]!, /outside its Git root/);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { workspaceId: workspaceA });
  });

  it('a linked worktree nested in its main checkout inherits the checkout binding, in hooks and bind alike', (t) => {
    const { root, file } = repo(t);
    fs.writeFileSync(file, JSON.stringify({ workspaceId: workspaceA }));
    const worktree = path.join(root, '.claude', 'worktrees', 'x');
    fs.mkdirSync(path.join(worktree, 'src'), { recursive: true });
    fs.mkdirSync(path.join(root, '.git', 'worktrees', 'x'), { recursive: true });
    fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${path.join(root, '.git', 'worktrees', 'x')}\n`);
    assert.deepEqual(readProjectWorkspaceId(path.join(worktree, 'src')), { kind: 'workspace', configPath: file, workspaceId: workspaceA });
    assert.deepEqual(resolveBindTarget(path.join(worktree, 'src')), { filePath: file, exists: true });
    // A relative gitdir pointer resolves the same way.
    fs.writeFileSync(path.join(worktree, '.git'), 'gitdir: ../../../.git/worktrees/x\n');
    assert.equal(readProjectWorkspaceId(worktree).kind, 'workspace');

    // A submodule's pointer (into .git/modules) is its own repository: the walk stops there.
    const submodule = path.join(root, 'vendor', 'lib');
    fs.mkdirSync(submodule, { recursive: true });
    fs.mkdirSync(path.join(root, '.git', 'modules', 'lib'), { recursive: true });
    fs.writeFileSync(path.join(submodule, '.git'), `gitdir: ${path.join(root, '.git', 'modules', 'lib')}\n`);
    assert.deepEqual(readProjectWorkspaceId(submodule), { kind: 'none' });
    assert.deepEqual(resolveBindTarget(submodule), { filePath: path.join(submodule, '.brainmcp.json'), exists: false });

    // A worktree outside its main checkout stops at its own root.
    const elsewhere = tempDir(t, 'brainmcp-bind-outer-');
    fs.writeFileSync(path.join(elsewhere, '.brainmcp.json'), JSON.stringify({ workspaceId: workspaceB }));
    const outside = path.join(elsewhere, 'wt');
    fs.mkdirSync(outside);
    fs.mkdirSync(path.join(root, '.git', 'worktrees', 'wt'), { recursive: true });
    fs.writeFileSync(path.join(outside, '.git'), `gitdir: ${path.join(root, '.git', 'worktrees', 'wt')}\n`);
    assert.deepEqual(readProjectWorkspaceId(outside), { kind: 'none' });
  });
  it('a nested worktree reached through a symlink outside its checkout inherits the checkout binding, not the symlink parent\'s', (t) => {
    const { root, file } = repo(t);
    fs.writeFileSync(file, JSON.stringify({ workspaceId: workspaceA }));
    const worktree = path.join(root, '.claude', 'worktrees', 'x');
    fs.mkdirSync(path.join(worktree, 'src'), { recursive: true });
    fs.mkdirSync(path.join(root, '.git', 'worktrees', 'x'), { recursive: true });
    fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${path.join(root, '.git', 'worktrees', 'x')}\n`);
    const outer = tempDir(t, 'brainmcp-bind-outer-');
    fs.writeFileSync(path.join(outer, '.brainmcp.json'), JSON.stringify({ workspaceId: workspaceB }));
    const link = path.join(outer, 'wt-link');
    fs.symlinkSync(worktree, link, 'dir');
    for (const start of [link, path.join(link, 'src')]) {
      assert.deepEqual(readProjectWorkspaceId(start), { kind: 'workspace', configPath: file, workspaceId: workspaceA });
      assert.deepEqual(resolveBindTarget(start), { filePath: file, exists: true });
    }
  });

  it('matches a worktree pointer whose path differs in case on a case-insensitive volume', (t) => {
    const { root, file } = repo(t);
    const upper = path.join(path.dirname(root), path.basename(root).toUpperCase());
    if (upper === root || !fs.existsSync(upper)) {
      t.skip('case-sensitive volume');
      return;
    }
    fs.writeFileSync(file, JSON.stringify({ workspaceId: workspaceA }));
    const worktree = path.join(root, '.claude', 'worktrees', 'x');
    fs.mkdirSync(worktree, { recursive: true });
    fs.mkdirSync(path.join(root, '.git', 'worktrees', 'x'), { recursive: true });
    // Git wrote the checkout path spelled with another case.
    fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${path.join(upper, '.git', 'worktrees', 'x')}\n`);
    assert.deepEqual(readProjectWorkspaceId(worktree), { kind: 'workspace', configPath: file, workspaceId: workspaceA });
    assert.deepEqual(resolveBindTarget(worktree), { filePath: file, exists: true });
  });
});
