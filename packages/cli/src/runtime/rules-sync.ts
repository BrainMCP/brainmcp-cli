import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { renderCompiledRuleSheet } from '@brainmcp/types/rule-delivery';
import { isWorkspaceUuid } from '../lib/cli-contracts.js';
import type { ApiClient } from '../lib/api-client.js';
import { withSessionLock } from './lock.js';
import { bindingWalkStart, readProjectWorkspaceId } from './orient.js';
import { assertRuleCacheCurrent, cacheIdentity, fetchRulesCache, invalidateRulesCache, readRulesCache, ruleCacheWriteToken, saveRulesCache, RULES_CACHE_AGE_MS, type RulesCache } from './rules-cache.js';
import { getAccountStateDir, getBrainHome, getCurrentAccountId, readSafeJson, writeAtomic0600 } from './storage.js';

const NATIVE_TARGETS = {
  codex: 'AGENTS.md',
  'claude-code': '.claude/rules/brainmcp-workspace-rules.md',
} as const;
type NativeRuleHost = keyof typeof NATIVE_TARGETS;

export function supportsNativeRules(host: string | undefined): host is NativeRuleHost {
  return host === 'codex' || host === 'claude-code';
}
const EXCLUDE_START = '# brainmcp:managed:rules:start';
const EXCLUDE_END = '# brainmcp:managed:rules:end';
const CODEX_MAX_BYTES = 32 * 1_024;
const MANAGED_MAX_BYTES = 4 * 1_024 * 1_024;
const MANIFEST_FILE = 'synced-rule-files.json';

type NativeRuleFile = {
  managedPath: string;
  digest: string;
  previousDigest?: string;
  excludeEntry: string | null;
};

type NativeRuleRecord = NativeRuleFile & {
  projectRoot: string;
  workspaceId: string;
  gitCommonDir: string;
  host: NativeRuleHost;
  rulesEtag: string;
  scopedFiles?: NativeRuleFile[];
  updatedAt: string;
  syncStartedAt?: number;
  generation?: string;
  ruleCount: number;
  scopedCount?: number;
  publishing?: boolean;
};

function digest(text: string | Buffer): string {
  return createHash('sha256').update(text).digest('hex');
}

function git(root: string, args: readonly string[]) {
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))), LC_ALL: 'C' };
  const result = spawnSync('git', [
    '-C', root, '-c', 'core.fsmonitor=false', ...(process.platform === 'win32' ? [] : ['-c', 'core.hooksPath=/dev/null']),
    '--no-optional-locks', ...(args[0] === 'check-ignore' ? [] : ['--literal-pathspecs']), ...args,
  ], { encoding: 'utf8', env, timeout: 1_000, maxBuffer: 64 * 1_024, windowsHide: true });
  if (result.error || result.signal) throw new Error('Git could not verify the project Rule file.');
  return result;
}

function isTracked(root: string, file: string): boolean {
  const result = git(root, ['ls-files', '--error-unmatch', '--', file]);
  if (result.status === 0) return true;
  if (result.status === 1 && result.stderr.includes('did not match any file')) return false;
  throw new Error('Git could not determine whether the project Rule file is tracked.');
}

function safeDirectory(dir: string): void {
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || (process.platform !== 'win32' && (stat.mode & 0o002) !== 0)) {
    throw new Error(`Rule sync requires a directory protected from other users: ${dir}`);
  }
}

function readSafeFile(file: string): Buffer | null {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > MANAGED_MAX_BYTES) throw new Error(`Unsafe Rule sync target: ${file}`);
  const handle = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try { return fs.readFileSync(handle); } finally { fs.closeSync(handle); }
}

function atomicReplace(file: string, before: Buffer | null, text: string, mode = 0o600): void {
  const temporary = path.join(path.dirname(file), `.brainmcp-rules-${randomUUID()}.tmp`);
  const handle = fs.openSync(temporary, 'wx', mode);
  try {
    try {
      fs.writeFileSync(handle, text);
      fs.fsyncSync(handle);
    } finally { fs.closeSync(handle); }
    const latest = readSafeFile(file);
    if (before === null) {
      if (latest !== null) throw new Error(`Rule sync target already exists: ${file}`);
      fs.linkSync(temporary, file);
    } else {
      if (!latest?.equals(before)) throw new Error(`Rule sync target changed during sync: ${file}`);
      fs.renameSync(temporary, file);
    }
  } finally { fs.rmSync(temporary, { force: true }); }
}

function manifestPath(brainHome: string, accountId: string): string {
  return path.join(getAccountStateDir(brainHome, accountId), MANIFEST_FILE);
}

function safeFileRecord(file: NativeRuleFile): boolean {
  return Boolean(file && /^[a-f0-9]{64}$/.test(file.digest) &&
    (file.previousDigest === undefined || /^[a-f0-9]{64}$/.test(file.previousDigest)) &&
    (file.excludeEntry === null || (typeof file.excludeEntry === 'string' &&
      file.excludeEntry.startsWith('/') && !/[\x00-\x1f]/.test(file.excludeEntry))));
}

function recordsForAccount(brainHome: string, accountId: string): NativeRuleRecord[] {
  const records = readSafeJson<NativeRuleRecord[]>(manifestPath(brainHome, accountId)) ?? [];
  if (!Array.isArray(records) || records.some((record) => !record || !supportsNativeRules(record.host) ||
      typeof record.projectRoot !== 'string' || !path.isAbsolute(record.projectRoot) ||
      typeof record.gitCommonDir !== 'string' || !path.isAbsolute(record.gitCommonDir) ||
      record.managedPath !== path.join(record.projectRoot, NATIVE_TARGETS[record.host]) || !safeFileRecord(record) ||
      (record.scopedFiles !== undefined && (!Array.isArray(record.scopedFiles) || (record.scopedFiles.length > 0 && record.host !== 'claude-code') ||
        record.scopedFiles.some((file) => !safeFileRecord(file) ||
          path.dirname(file.managedPath) !== path.join(record.projectRoot, '.claude', 'rules') ||
          !/^brainmcp-scoped-[a-f0-9]{16}\.md$/.test(path.basename(file.managedPath))))))) {
    throw new Error('The synced Rule file manifest is invalid.');
  }
  return records;
}

function accounts(brainHome: string): string[] {
  const dir = path.join(brainHome, 'accounts');
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
}

function saveRecords(brainHome: string, accountId: string, records: NativeRuleRecord[]) {
  writeAtomic0600(manifestPath(brainHome, accountId), JSON.stringify(records, null, 2));
}

function writeSharedExclude(brainHome: string, gitCommonDir: string, dryRun = false) {
  const info = path.join(gitCommonDir, 'info');
  safeDirectory(gitCommonDir);
  safeDirectory(info);
  const file = path.join(info, 'exclude');
  const before = readSafeFile(file);
  const current = before?.toString('utf8') ?? '';
  const start = current.indexOf(EXCLUDE_START);
  const end = current.indexOf(EXCLUDE_END);
  if ((start === -1) !== (end === -1) || (start !== -1 && (end < start ||
      current.indexOf(EXCLUDE_START, start + 1) !== -1 || current.indexOf(EXCLUDE_END, end + 1) !== -1))) {
    throw new Error('The BrainMCP block in Git info/exclude is malformed.');
  }
  const unmanaged = start === -1 ? current : current.slice(0, start) + current.slice(end + EXCLUDE_END.length).replace(/^\r?\n/, '');
  const entries = new Set(accounts(brainHome).flatMap((account) => recordsForAccount(brainHome, account)
    .flatMap((record) => record.gitCommonDir === gitCommonDir
      ? [record, ...(record.scopedFiles ?? [])].flatMap((file) => file.excludeEntry ? [file.excludeEntry] : [])
      : [])));
  const block = entries.size ? [EXCLUDE_START, ...[...entries].sort(), EXCLUDE_END, ''].join('\n') : '';
  const next = unmanaged + (block && unmanaged && !unmanaged.endsWith('\n') ? '\n' : '') + block;
  if (!dryRun && next !== current) atomicReplace(file, before, next);
}

function checkPlannedIgnore(root: string, file: NativeRuleFile) {
  if (!file.excludeEntry) return;
  // Project .gitignore files outrank info/exclude, including in linked worktrees.
  const result = git(root, ['check-ignore', '--verbose', '--', path.relative(root, file.managedPath)]);
  if (result.status !== 0 && result.status !== 1) throw new Error('Git could not verify the planned Rule file.');
  if (/(?:^|\/)\.gitignore:\d+:!/.test(result.stdout)) {
    throw new Error(`A project .gitignore override exposes ${file.managedPath}. Remove the override before syncing private Rules.`);
  }
}

function projectInfo(projectRoot: string, relativePath: string) {
  safeDirectory(projectRoot);
  const root = git(projectRoot, ['rev-parse', '--show-toplevel']);
  const common = git(projectRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (root.status !== 0 || common.status !== 0) throw new Error('Native Rule sync needs a Git worktree.');
  const gitRoot = bindingWalkStart(root.stdout.trimEnd());
  const gitCommonDir = fs.realpathSync.native(common.stdout.trimEnd());
  const gitRelative = path.relative(gitRoot, path.join(projectRoot, relativePath));
  if (!gitRelative || gitRelative.startsWith('..') || path.isAbsolute(gitRelative) || /[\x00-\x1f]/.test(gitRelative)) {
    throw new Error('The Rule file is outside the current Git worktree.');
  }
  const excludeEntry = '/' + gitRelative.split(path.sep).map((part) => part.replace(/[\\*?\[\]#! ]/g, '\\$&')).join('/');
  return { gitCommonDir, excludeEntry };
}

function prepareNativeDirectory(projectRoot: string, target: string, create: boolean): boolean {
  let dir = projectRoot;
  safeDirectory(dir);
  const parts = path.dirname(target).split(/[\\/]/).filter(Boolean);
  if (!parts.length || parts[0] === '.') return true;
  for (const part of parts) {
    dir = path.join(dir, part);
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })) {
      if (!create) return false;
      fs.mkdirSync(dir, { mode: 0o700 });
    }
    safeDirectory(dir);
  }
  return true;
}

function verifyManagedDestination(record: NativeRuleFile, before: Buffer | null) {
  if (before) verifyManagedDigest(record, digest(before));
}

function verifyManagedDigest(record: NativeRuleFile, actual: string) {
  if (![record.digest, record.previousDigest].includes(actual)) {
    throw new Error(`The synced Rule file was edited. Remove the private Rules from ${record.managedPath} before continuing.`);
  }
}

// Older syncs could create Claude sheets larger than the reader's limit.
// Verify ownership without buffering the whole file or relaxing normal reads.
function verifyForCleanup(record: NativeRuleFile): boolean {
  const file = record.managedPath;
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isFile() || stat.nlink !== 1) throw new Error(`Unsafe Rule sync target: ${file}`);
  const handle = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(64 * 1_024);
    for (let remaining = stat.size; remaining > 0;) {
      const length = fs.readSync(handle, buffer, 0, Math.min(remaining, buffer.length), null);
      if (!length) throw new Error(`Rule sync target changed during cleanup: ${file}`);
      hash.update(buffer.subarray(0, length));
      remaining -= length;
    }
    verifyManagedDigest(record, hash.digest('hex'));
    const current = fs.lstatSync(file);
    if (current.ino !== stat.ino || current.dev !== stat.dev || current.ctimeMs !== stat.ctimeMs ||
        current.size !== stat.size || current.nlink !== 1 || !current.isFile()) {
      throw new Error(`Rule sync target changed during cleanup: ${file}`);
    }
    return true;
  } finally { fs.closeSync(handle); }
}

export function listNativeRuleRecords(brainHome: string = getBrainHome(), accountId = getCurrentAccountId(brainHome)) {
  return accountId ? recordsForAccount(brainHome, accountId) : [];
}

export function nativeRuleStatus(brainHome: string, accountId = getCurrentAccountId(brainHome)) {
  if (!accountId) return [];
  const stateDir = getAccountStateDir(brainHome, accountId);
  const catalogEtags = new Map<string, string | undefined>();
  return listNativeRuleRecords(brainHome, accountId).map((record) => {
    const current = readProjectWorkspaceId(record.projectRoot);
    if (!catalogEtags.has(record.workspaceId) && isWorkspaceUuid(record.workspaceId)) {
      catalogEtags.set(record.workspaceId, readRulesCache(stateDir, record.workspaceId)?.rulesEtag);
    }
    const latest = catalogEtags.get(record.workspaceId);
    return {
      ...record,
      stale: (latest !== undefined && latest !== record.rulesEtag) || Date.now() - Date.parse(record.updatedAt) > RULES_CACHE_AGE_MS,
      fileCurrent: nativeRulesMatch(record, record.rulesEtag),
      bound: current.kind === 'workspace' && current.workspaceId === record.workspaceId,
    };
  });
}

// A catalog can stay identical across a sync followed by cleanup. Keep the
// removal marker independent of the manifest, including when it becomes empty.
function cleanupMarker(stateDir: string, projectRoot?: string, host?: NativeRuleHost) {
  const key = projectRoot ? digest(JSON.stringify([projectRoot, host])) : 'all';
  return path.join(stateDir, 'native-rule-cleanups', key + '.json');
}

function cleanupToken(stateDir: string, projectRoot: string, host: NativeRuleHost) {
  return JSON.stringify([
    readSafeJson<string>(cleanupMarker(stateDir)),
    readSafeJson<string>(cleanupMarker(stateDir, projectRoot)),
    readSafeJson<string>(cleanupMarker(stateDir, projectRoot, host)),
  ]);
}

// The command can yield for credentials and confirmation before syncNativeRules
// starts. Pin its original target and cleanup state across those awaits.
export function nativeSyncGuard(stateDir: string, root: string, workspaceId: string, host: NativeRuleHost) {
  return JSON.stringify([root, workspaceId, cleanupToken(stateDir, root, host), ruleCacheWriteToken(stateDir, workspaceId)]);
}

/** Older manifests predate explicit generations. Match their original snapshot exactly. */
function samePublication(current: NativeRuleRecord, expected: NativeRuleRecord): boolean {
  return expected.generation ? current.generation === expected.generation : JSON.stringify(current) === JSON.stringify(expected);
}

export async function cleanupNativeRules(input: {
  brainHome?: string;
  accountId?: string;
  projectRoot?: string;
  workspaceId?: string;
  host?: NativeRuleHost;
  clearCache?: boolean;
  expectedCacheWriteToken?: string;
  /** The workspace generation observed before the request, including an empty cache. */
  expectedCache?: RulesCache | null;
  expectedRecord?: NativeRuleRecord;
  afterCleanup?: () => void | Promise<void>;
}) {
  const brainHome = input.brainHome ?? getBrainHome();
  if (!input.accountId && !accounts(brainHome).length) {
    await input.afterCleanup?.();
    return 0;
  }
  return withSessionLock('native-rules', async () => {
    const selected = input.accountId ? [input.accountId] : accounts(brainHome);
    let removed = 0;
    for (const accountId of selected) {
      const stateDir = getAccountStateDir(brainHome, accountId);
      const tokenChanged = input.expectedCacheWriteToken !== undefined &&
        input.expectedCacheWriteToken !== ruleCacheWriteToken(stateDir, input.workspaceId);
      const current = input.workspaceId && input.expectedCache !== undefined
        ? readRulesCache(stateDir, input.workspaceId) : undefined;
      const cacheChanged = tokenChanged || (current !== undefined &&
        (current && cacheIdentity(current)) !== (input.expectedCache && cacheIdentity(input.expectedCache)));
      // Denials cover the shared catalog. An oversized replacement only retires one
      // host's exact publication. A different host may already have saved the new
      // catalog or confirmed that the old file is still current.
      if (cacheChanged && (!input.expectedRecord || current?.rulesEtag === input.expectedRecord.rulesEtag)) continue;
      // Logout and access loss invalidate cached content even if a damaged manifest blocks cleanup.
      if (input.clearCache && !input.expectedRecord) invalidateRulesCache(stateDir, input.workspaceId);
      const records = recordsForAccount(brainHome, accountId);
      const matched = records.filter((record) =>
        (!input.projectRoot || bindingWalkStart(input.projectRoot) === record.projectRoot) &&
        (!input.workspaceId || input.workspaceId === record.workspaceId) && (!input.host || input.host === record.host) &&
        (!input.expectedRecord || samePublication(record, input.expectedRecord)));
      if (input.expectedRecord) {
        if (!matched.length) continue;
        if (input.clearCache && !cacheChanged) invalidateRulesCache(stateDir, input.workspaceId);
      }
      const commonDirs = new Set<string>();
      const pending: { record: NativeRuleRecord; file: NativeRuleFile }[] = [];
      // After a denial, an edited or tracked file cannot prevent retirement
      // of other safe copies. Keep its manifest and Git excludes for retry.
      const blocked = new Set<NativeRuleRecord>();
      let firstError: unknown;
      const checkFile = (record: NativeRuleRecord, file: NativeRuleFile, remove: boolean) => {
        try {
          if (!fs.lstatSync(record.projectRoot, { throwIfNoEntry: false })) return;
          const relative = path.relative(record.projectRoot, file.managedPath);
          if (!prepareNativeDirectory(record.projectRoot, relative, false)) return;
          if (isTracked(record.projectRoot, relative)) throw new Error(`Remove private Rules from tracked file ${file.managedPath} before cleanup.`);
          if (!verifyForCleanup(file)) return;
          if (remove) {
            fs.unlinkSync(file.managedPath);
            removed++;
          } else pending.push({ record, file });
        } catch (error) {
          if (!input.clearCache || input.expectedRecord || input.afterCleanup) throw error;
          blocked.add(record);
          firstError ??= error;
        }
      };
      for (const record of matched) {
        for (const file of [record, ...(record.scopedFiles ?? [])]) checkFile(record, file, false);
        commonDirs.add(record.gitCommonDir);
      }
      if (!input.workspaceId && !input.clearCache) {
        const root = input.projectRoot ? bindingWalkStart(input.projectRoot) : undefined;
        writeAtomic0600(cleanupMarker(stateDir, root, input.host), JSON.stringify(randomUUID()));
      } else if (input.expectedRecord && matched.length) {
        writeAtomic0600(cleanupMarker(stateDir, input.expectedRecord.projectRoot, input.expectedRecord.host), JSON.stringify(randomUUID()));
      }
      // Preflight the whole selection before touching any file. Recheck just before unlinking.
      for (const { record, file } of pending) checkFile(record, file, true);
      if (matched.length) saveRecords(brainHome, accountId, records.filter((record) => !matched.includes(record) || blocked.has(record)));
      for (const commonDir of commonDirs) if (fs.lstatSync(commonDir, { throwIfNoEntry: false })) writeSharedExclude(brainHome, commonDir);
      if (firstError) throw firstError;
    }
    await input.afterCleanup?.();
    return removed;
  }, { baseDir: path.join(brainHome, 'shared') });
}

function renderNativeRules(cache: RulesCache): string {
  return `<!-- brainmcp:managed:rules:start -->\n<!-- Rules ETag ${cache.rulesEtag} -->\n\nParent workspace Rules are delivered by host MCP brain_workspace_overview.\n\n${renderCompiledRuleSheet(cache.items.filter((item) => !item.triggers))}\n\n<!-- brainmcp:managed:rules:end -->\n`;
}

function scopedClaudeFiles(cache: RulesCache, projectRoot: string, excludeEntry: string | null) {
  return cache.items.flatMap((item) => {
    const paths = item.triggers?.paths;
    if (!paths?.length) return [];
    const name = `brainmcp-scoped-${digest(`${item.scope}:${item.id}`).slice(0, 16)}.md`;
    const managedPath = path.join(projectRoot, '.claude', 'rules', name);
    const text = `---\npaths:\n${paths.map((glob) => `  - ${JSON.stringify(glob)}`).join('\n')}\n---\n\n${renderNativeRules({ ...cache, items: [{ ...item, triggers: undefined }] })}`;
    return [{ managedPath, text, digest: digest(text), excludeEntry: excludeEntry ? excludeEntry.replace(/[^/]+$/, name) : null }];
  });
}

export async function syncNativeRules(input: {
  api: Pick<ApiClient, 'request'>;
  brainHome?: string;
  cwd: string;
  host: string;
  workspaceId?: string;
  authorizationId: string;
  accountId: string;
  commitFriendly?: boolean;
  expectedEtag?: string;
  expectedRecord?: NativeRuleRecord;
  commandGuard?: string;
  orientationCache?: { observed: RulesCache | null; writeToken: string };
  dryRun?: boolean;
  signal?: AbortSignal;
}) {
  if (!supportsNativeRules(input.host)) throw new Error('Native Rule file discovery for this host still needs compatibility verification.');
  const host = input.host;
  const relativePath = NATIVE_TARGETS[host];
  const brainHome = input.brainHome ?? getBrainHome();
  const binding = readProjectWorkspaceId(input.cwd);
  if (binding.kind !== 'workspace' || (input.workspaceId && input.workspaceId !== binding.workspaceId)) {
    throw new Error('Rule sync requires this project to be bound to the requested workspace.');
  }
  const projectRoot = path.dirname(binding.configPath);
  const workspaceId = binding.workspaceId;
  const managedPath = path.join(projectRoot, relativePath);
  const stateDir = getAccountStateDir(brainHome, input.accountId);
  const removal = cleanupToken(stateDir, projectRoot, host);
  if (input.commandGuard !== undefined && (getCurrentAccountId(brainHome) !== input.accountId ||
      input.commandGuard !== nativeSyncGuard(stateDir, projectRoot, workspaceId, host))) {
    throw new Error('The project binding or account changed, or the Rule file was cleaned. Retry sync.');
  }
  const { gitCommonDir, excludeEntry } = projectInfo(projectRoot, relativePath);
  if ((host === 'codex' && fs.lstatSync(path.join(projectRoot, 'AGENTS.override.md'), { throwIfNoEntry: false })) || isTracked(projectRoot, relativePath)) {
    throw new Error('An existing project instruction file protects this path. Read Rules through host MCP.');
  }
  const syncStartedAt = Date.now();
  const expectedRecord = input.expectedRecord ?? recordsForAccount(brainHome, input.accountId)
    .find((record) => record.projectRoot === projectRoot && record.host === host);
  if (input.expectedEtag && !expectedRecord) throw new Error('The managed Rule file was cleaned before refresh.');
  const cacheWriteToken = ruleCacheWriteToken(stateDir, workspaceId);
  const observed = readRulesCache(stateDir, workspaceId);
  // A different host may have published while /orient was in flight, before
  // this refresh even started fetching the bundle.
  if (input.orientationCache && input.expectedEtag) {
    if (input.orientationCache.writeToken !== cacheWriteToken) throw new Error('Rule access changed during orientation.');
    assertRuleCacheCurrent(observed, input.orientationCache.observed, {
      rulesEtag: input.expectedEtag, authorizationId: input.authorizationId,
    });
  }
  let cache: RulesCache;
  try {
    cache = await fetchRulesCache({ ...input, workspaceId, previous: observed });
  } catch (error) {
    if (!input.dryRun && error && typeof error === 'object' && 'status' in error && [401, 403, 404].includes(Number(error.status))) {
      await cleanupNativeRules({ brainHome, accountId: input.accountId, workspaceId, clearCache: true, expectedCache: observed, expectedCacheWriteToken: cacheWriteToken });
    }
    throw error;
  }
  if (input.expectedEtag && cache.rulesEtag !== input.expectedEtag) {
    throw new Error('The Rule catalog changed after orientation. Retry sync.');
  }
  const text = renderNativeRules(cache);
  const scopedCount = cache.items.filter((item) => item.triggers).length;
  const ruleCount = cache.items.length - scopedCount;
  const scoped = host === 'claude-code' ? scopedClaudeFiles(cache, projectRoot, input.commitFriendly ? null : excludeEntry) : [];
  const tooLargeForCodex = host === 'codex' && Buffer.byteLength(text) > CODEX_MAX_BYTES;
  if (tooLargeForCodex || Buffer.byteLength(text) > MANAGED_MAX_BYTES || scoped.some((file) => Buffer.byteLength(file.text) > MANAGED_MAX_BYTES)) {
    // Never leave a known-obsolete instruction sheet in the host's discovery path.
    // Only retire the publication this request observed, including its scoped sheets.
    if (!input.dryRun && expectedRecord) {
      await cleanupNativeRules({ brainHome, accountId: input.accountId, projectRoot, host, workspaceId, expectedRecord,
        clearCache: observed?.rulesEtag !== cache.rulesEtag, expectedCache: observed, expectedCacheWriteToken: cacheWriteToken });
    }
    throw new Error(tooLargeForCodex
      ? 'The synced Rules exceed the Codex project-document limit. Read Rules through host MCP.'
      : 'The synced Rules exceed the managed file limit. Read Rules through host MCP.');
  }

  const apply = () => {
    safeDirectory(projectRoot);
    input.signal?.throwIfAborted();
    if (cacheWriteToken !== ruleCacheWriteToken(stateDir, workspaceId)) {
      throw new Error('Rule access changed during sync. Retry with current authorization.');
    }
    const currentBinding = readProjectWorkspaceId(input.cwd);
    if (currentBinding.kind !== 'workspace' || currentBinding.configPath !== binding.configPath ||
        currentBinding.workspaceId !== workspaceId || getCurrentAccountId(brainHome) !== input.accountId) {
      throw new Error('The project binding or companion account changed during Rule sync.');
    }
    if (isTracked(projectRoot, relativePath) || (host === 'codex' && fs.lstatSync(path.join(projectRoot, 'AGENTS.override.md'), { throwIfNoEntry: false }))) {
      throw new Error('The project instruction file changed during Rule sync.');
    }
    const records = recordsForAccount(brainHome, input.accountId);
    const previous = records.find((record) => record.projectRoot === projectRoot && record.host === host);
    if (cleanupToken(stateDir, projectRoot, host) !== removal ||
        (expectedRecord && (!previous || !samePublication(previous, expectedRecord)))) {
      throw new Error('The managed Rule file was cleaned or replaced during refresh.');
    }
    if (previous && (previous.syncStartedAt ?? 0) > syncStartedAt) return previous;
    assertRuleCacheCurrent(readRulesCache(stateDir, workspaceId), observed, cache);
    prepareNativeDirectory(projectRoot, relativePath, !input.dryRun);
    const before = readSafeFile(managedPath);
    if (previous) {
      if (previous.workspaceId !== workspaceId || previous.gitCommonDir !== gitCommonDir) throw new Error('Clean the previous project Rule binding before syncing.');
      verifyManagedDestination(previous, before);
    } else if (before) {
      throw new Error('Rule sync found an existing unmanaged instruction file. Read Rules through host MCP.');
    }
    if (accounts(brainHome).some((accountId) => accountId !== input.accountId &&
        recordsForAccount(brainHome, accountId).some((record) => record.projectRoot === projectRoot))) {
      throw new Error('Clean the previous account’s synced project Rules before syncing.');
    }
    const record: NativeRuleRecord = {
      projectRoot, workspaceId, gitCommonDir, host, rulesEtag: cache.rulesEtag, managedPath,
      digest: digest(text), ...(before ? { previousDigest: digest(before) } : {}),
      excludeEntry: input.commitFriendly ? null : excludeEntry,
      updatedAt: cache.syncedAt, syncStartedAt, generation: randomUUID(), ruleCount, scopedCount,
    };
    const existingScoped = previous?.scopedFiles ?? [];
    const pendingScoped = scoped.map(({ text: fileText, ...file }) => {
      const known = existingScoped.find((entry) => entry.managedPath === file.managedPath);
      const original = readSafeFile(file.managedPath);
      if (isTracked(projectRoot, path.relative(projectRoot, file.managedPath))) throw new Error('Git tracks a scoped Rule file.');
      if (known) verifyManagedDestination(known, original);
      else if (original) throw new Error('An unmanaged file uses the planned scoped Rule path.');
      return { file: { ...file, ...(original ? { previousDigest: digest(original) } : {}) }, original, fileText };
    });
    const retired = existingScoped.filter((file) => !scoped.some((entry) => entry.managedPath === file.managedPath));
    for (const file of retired) {
      if (isTracked(projectRoot, path.relative(projectRoot, file.managedPath))) throw new Error('Git tracks a stale scoped Rule file.');
      verifyManagedDestination(file, readSafeFile(file.managedPath));
    }
    checkPlannedIgnore(projectRoot, record);
    for (const { file } of pendingScoped) checkPlannedIgnore(projectRoot, file);
    writeSharedExclude(brainHome, gitCommonDir, true);
    if (input.dryRun) return { workspaceId, rulesEtag: cache.rulesEtag, ruleCount, managedPath,
      scopedFiles: scoped.map(({ managedPath }) => ({ managedPath })), dryRun: true };
    record.scopedFiles = [...pendingScoped.map(({ file }) => file), ...retired];
    const other = records.filter((record) => record !== previous);
    // Preserve both old and new ownership until all files have been published.
    let published = false;
    const install = (file: NativeRuleFile, original: Buffer | null, fileText: string) => {
      const relative = path.relative(projectRoot, file.managedPath);
      if (file.excludeEntry && git(projectRoot, ['check-ignore', '--quiet', '--', relative]).status !== 0) {
        throw new Error('Git did not ignore the planned Rule file.');
      }
      if (isTracked(projectRoot, relative)) throw new Error('Git began tracking a project Rule file during sync.');
      if (!original || file.previousDigest !== file.digest) {
        atomicReplace(file.managedPath, original, fileText);
        published = true;
      }
      delete file.previousDigest;
    };
    // A failed retirement can leave an obsolete sheet whose digest still matches.
    // Keep its ownership for retry, but never claim this generation is current.
    saveRecords(brainHome, input.accountId, [...other, { ...record, publishing: true }]);
    try {
      writeSharedExclude(brainHome, gitCommonDir);
      install(record, before, text);
      for (const { file, original, fileText } of pendingScoped) install(file, original, fileText);
    } catch (error) {
      if (!published) {
        saveRecords(brainHome, input.accountId, records);
        writeSharedExclude(brainHome, gitCommonDir);
      }
      throw error;
    }
    for (const file of retired) {
      const original = readSafeFile(file.managedPath);
      if (!original) continue;
      if (isTracked(projectRoot, path.relative(projectRoot, file.managedPath))) throw new Error('Git tracks a stale scoped Rule file.');
      verifyManagedDestination(file, original);
      fs.unlinkSync(file.managedPath);
    }
    record.scopedFiles = pendingScoped.map(({ file }) => file);
    saveRecords(brainHome, input.accountId, [...other, record]);
    if (retired.length) writeSharedExclude(brainHome, gitCommonDir);
    saveRulesCache(stateDir, cache);
    return record;
  };
  return input.dryRun ? apply() : withSessionLock('native-rules', apply, { baseDir: path.join(brainHome, 'shared') });
}

export function nativeRulesMatch(record: NativeRuleRecord, etag: unknown): boolean {
  try {
    if (record.publishing || record.rulesEtag !== etag || !prepareNativeDirectory(record.projectRoot, NATIVE_TARGETS[record.host], false) ||
        (record.host === 'codex' && fs.lstatSync(path.join(record.projectRoot, 'AGENTS.override.md'), { throwIfNoEntry: false }))) return false;
    const files = [record, ...(record.scopedFiles ?? [])];
    const tracked = git(record.projectRoot, ['ls-files', '-z', '--', ...files.map((file) => path.relative(record.projectRoot, file.managedPath))]);
    return tracked.status === 0 && !tracked.stdout && files.every((file) => {
      if (file.excludeEntry && git(record.projectRoot, ['check-ignore', '--quiet', '--',
        path.relative(record.projectRoot, file.managedPath)]).status !== 0) return false;
      const contents = readSafeFile(file.managedPath);
      return contents !== null && digest(contents) === file.digest;
    });
  } catch { return false; }
}
