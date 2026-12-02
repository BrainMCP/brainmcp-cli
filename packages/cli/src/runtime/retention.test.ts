import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { pruneLocalState, rotateRuntimeLog } from './retention.js';
import { switchCurrentAccount } from './storage.js';
import { writeBackup } from '../lib/backups.js';

function logLine(index: number): string {
  return `${JSON.stringify({ timestamp: '2026-10-04T00:00:00.000Z', level: 'info', event: `event-${index}` })}\n`;
}

describe('runtime log rotation (AHI-058)', () => {
  let tempDir: string;
  let logFile: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-retention-test-'));
    fs.mkdirSync(path.join(tempDir, 'logs'), { mode: 0o700 });
    logFile = path.join(tempDir, 'logs', 'runtime.log');
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function writeLog(lines: number): string {
    const content = Array.from({ length: lines }, (_, index) => logLine(index)).join('');
    fs.writeFileSync(logFile, content, { mode: 0o600 });
    return content;
  }

  function logDirEntries(): string[] {
    return fs.readdirSync(path.dirname(logFile)).sort();
  }

  it('keeps only whole recent lines, without NUL padding, and leaves no temp file', () => {
    const content = writeLog(200);
    const result = pruneLocalState({ baseDir: tempDir, maxLogSizeBytes: 1000 });
    assert.equal(result.logRotated, true);

    const rotated = fs.readFileSync(logFile);
    assert.ok(rotated.length > 0 && rotated.length <= 1000, String(rotated.length));
    assert.equal(rotated.indexOf(0), -1, 'rotated log contains NUL bytes');
    const text = rotated.toString('utf8');
    assert.ok(content.endsWith(text));
    for (const line of text.trimEnd().split('\n')) JSON.parse(line);
    assert.match(text, /event-199/);
    assert.deepEqual(logDirEntries(), ['runtime.log']);
    if (process.platform !== 'win32') assert.equal(fs.statSync(logFile).mode & 0o777, 0o600);
  });

  it('keeps the line that starts exactly at the cut', () => {
    const line = logLine(0);
    fs.writeFileSync(logFile, line.repeat(10), { mode: 0o600 });
    assert.equal(rotateRuntimeLog(logFile, line.length * 3, { keepBytes: line.length * 2 }), true);
    assert.equal(fs.readFileSync(logFile, 'utf8'), line.repeat(2));
  });

  it('leaves a log at or under the limit alone', () => {
    const content = writeLog(5);
    assert.equal(rotateRuntimeLog(logFile, Buffer.byteLength(content)), false);
    assert.equal(fs.readFileSync(logFile, 'utf8'), content);
  });

  it('skips rotation when another process appends while the tail is copied', () => {
    const content = writeLog(200);
    const appended = logLine(999);
    const rotated = rotateRuntimeLog(logFile, 1000, {
      afterTailCopied: () => fs.appendFileSync(logFile, appended),
    });
    assert.equal(rotated, false);
    assert.equal(fs.readFileSync(logFile, 'utf8'), content + appended);
    assert.deepEqual(logDirEntries(), ['runtime.log']);
  });

  it('skips rotation when the logger truncates the file concurrently', () => {
    writeLog(200);
    const rotated = rotateRuntimeLog(logFile, 1000, {
      afterTailCopied: () => fs.truncateSync(logFile, 0),
    });
    assert.equal(rotated, false);
    assert.equal(fs.readFileSync(logFile, 'utf8'), '');
    assert.deepEqual(logDirEntries(), ['runtime.log']);
  });

  it('refuses a symlinked log', { skip: process.platform === 'win32' }, () => {
    const target = path.join(tempDir, 'elsewhere.log');
    fs.writeFileSync(target, logLine(1).repeat(100), { mode: 0o600 });
    fs.symlinkSync(target, logFile);
    assert.throws(() => rotateRuntimeLog(logFile, 10), /symbolic link/);
    assert.equal(pruneLocalState({ baseDir: tempDir, maxLogSizeBytes: 10 }).logRotated, false);
    assert.equal(fs.readFileSync(target, 'utf8'), logLine(1).repeat(100));
  });
});

describe('configuration backup retention in the SessionStart pass (L10)', () => {
  it('prunes backups under the brain home, not the account state directory', () => {
    const brainHome = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-retention-backups-'));
    try {
      // A current account moves state into accounts/<id>; backups stay in the brain home.
      switchCurrentAccount(brainHome, 'user-1');
      const now = 1_760_000_000_000;
      const expired = writeBackup('/work/project/.mcp.json', 'old', { brainHome, now: now - 31 * 24 * 60 * 60 * 1000 });
      const fresh = writeBackup('/work/project/AGENTS.md', 'new', { brainHome, now: now - 60_000 });

      const result = pruneLocalState({ baseDir: brainHome, now });

      assert.equal(result.prunedBackupCount, 1);
      assert.equal(fs.existsSync(expired), false);
      assert.equal(fs.existsSync(fresh), true);
    } finally {
      fs.rmSync(brainHome, { recursive: true, force: true });
    }
  });
});
