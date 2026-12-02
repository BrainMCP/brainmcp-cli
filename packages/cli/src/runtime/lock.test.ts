import assert from 'node:assert/strict';
import { it } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { acquireSessionLock, getSessionLockPath } from './lock.js';
import { pruneLocalState } from './retention.js';

// Review L8: stale-lock takeover must never leave two holders, however many
// contenders read the same stale lock.

const DEAD_PID = 9999999; // Unlikely to exist (the other lock tests use it too).

function fixture(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function staleLock(sessionId: string, owner: string): string {
  return JSON.stringify({ pid: DEAD_PID, createdAt: Date.now() - 60_000, sessionId, owner });
}

it('a third contender cannot acquire while the first holds a lock taken over from a shared stale read', async (t) => {
  const baseDir = fixture(t);
  const lockPath = getSessionLockPath('three', baseDir);
  const stale = staleLock('three', 'stale');
  fs.writeFileSync(lockPath, stale, { mode: 0o600 });

  const readFileSync = fs.readFileSync;
  const renameSync = fs.renameSync;
  let first: Promise<{ release: () => void }> | undefined;
  let third: Promise<{ release: () => void }> | undefined;
  let interleaving = false;
  // Contender B reads the stale lock, and contender A takes it over before B acts on that read.
  t.mock.method(fs, 'readFileSync', ((...args: Parameters<typeof fs.readFileSync>) => {
    const result = readFileSync(...args);
    if (!first && !interleaving && args[0] === lockPath && result === stale) {
      interleaving = true;
      first = acquireSessionLock('three', { baseDir, timeoutMs: 500 });
      interleaving = false;
    }
    return result;
  }) as typeof fs.readFileSync);
  // If B moves the lock path aside, contender C tries to create the lock in that gap.
  t.mock.method(fs, 'renameSync', ((...args: Parameters<typeof fs.renameSync>) => {
    renameSync(...args);
    if (first && !third && args[0] === lockPath) third = acquireSessionLock('three', { baseDir, timeoutMs: 0 }).catch(() => undefined as never);
  }) as typeof fs.renameSync);

  await assert.rejects(acquireSessionLock('three', { baseDir, timeoutMs: 100 }), /Timed out waiting for session lock/);
  t.mock.restoreAll();
  assert.ok(first, 'contender A ran inside contender B\'s stale read');
  const holder = await first;
  const held = readFileSync(lockPath, 'utf8');
  assert.equal(await third, undefined, 'contender C acquired the lock in the gap while A held it');
  await assert.rejects(acquireSessionLock('three', { baseDir, timeoutMs: 50 }), /Timed out waiting for session lock/);
  assert.equal(readFileSync(lockPath, 'utf8'), held, 'contender A still holds its own lock');
  holder.release();
  assert.equal(fs.existsSync(lockPath), false);
  assert.deepEqual(fs.readdirSync(path.dirname(lockPath)), [], 'no guard, pending or aside files are left behind');
});

it('retention never prunes a live lock that a takeover put in place after retention read the stale one', async (t) => {
  const baseDir = fixture(t);
  const lockPath = getSessionLockPath('pruned', baseDir);
  const stale = staleLock('pruned', 'stale');
  fs.writeFileSync(lockPath, stale, { mode: 0o600 });
  const old = new Date(Date.now() - 2 * 60_000);
  fs.utimesSync(lockPath, old, old);

  const readFileSync = fs.readFileSync;
  let contender: Promise<{ release: () => void }> | undefined;
  let triggered = false;
  t.mock.method(fs, 'readFileSync', ((...args: Parameters<typeof fs.readFileSync>) => {
    const result = readFileSync(...args);
    // A contender takes the stale lock over right after retention read it.
    if (!triggered && args[0] === lockPath && result === stale) {
      triggered = true;
      contender = acquireSessionLock('pruned', { baseDir, timeoutMs: 1000 });
    }
    return result;
  }) as typeof fs.readFileSync);
  pruneLocalState({ baseDir });
  t.mock.restoreAll();

  assert.ok(contender, 'the contender ran inside retention\'s read');
  const holder = await contender;
  await assert.rejects(acquireSessionLock('pruned', { baseDir, timeoutMs: 50 }), /Timed out waiting for session lock/,
    'retention removed the contender\'s live lock, so a second holder got in');
  holder.release();
});

const CHILD = `
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const [lockModule, baseDir, startAt, rounds] = process.argv.slice(1);
const { acquireSessionLock, getSessionLockPath } = await import(pathToFileURL(lockModule).href);
const lockPath = getSessionLockPath('race', baseDir);
const marker = path.join(baseDir, 'inside');
let violations = 0;
for (let round = 0; round < Number(rounds); round++) {
  while (Date.now() < Number(startAt) + round * 250) { /* start every contender together */ }
  const lock = await acquireSessionLock('race', { baseDir, timeoutMs: 3000 });
  const mine = fs.readFileSync(lockPath, 'utf8');
  try { fs.writeFileSync(marker, String(process.pid), { flag: 'wx' }); } catch { violations++; }
  const until = Date.now() + 2; while (Date.now() < until) { /* hold it briefly */ }
  try { fs.unlinkSync(marker); } catch { /* the other holder removed it */ }
  let still = false;
  try { still = fs.readFileSync(lockPath, 'utf8') === mine; } catch { /* gone */ }
  if (!still) { violations++; lock.release(); continue; }
  // Die holding the lock: leave it to the next contender as a stale lock.
  fs.writeFileSync(lockPath, JSON.stringify({ pid: ${DEAD_PID}, createdAt: Date.now() - 60000, sessionId: 'race', owner: process.pid + '-' + round }));
}
process.stdout.write(JSON.stringify({ violations }));
`;

it('concurrent processes taking over a stale lock never hold it together', { timeout: 60_000 }, async (t) => {
  const baseDir = fixture(t);
  const lockModule = path.join(path.dirname(fileURLToPath(import.meta.url)), 'lock.ts');
  const contenders = 8;
  const rounds = 10;
  const startAt = Date.now() + 2500; // Lets every child finish loading tsx first.
  const results = await Promise.all(Array.from({ length: contenders }, () => new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', CHILD, lockModule, baseDir, String(startAt), String(rounds)], {
      cwd: path.dirname(lockModule),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('close', (code) => resolve({ code, out, err }));
  })));
  for (const result of results) {
    assert.equal(result.code, 0, result.err);
    assert.deepEqual(JSON.parse(result.out), { violations: 0 });
  }
});
