import fs from 'node:fs';
import { CAPTURE_POLICY_VERSION } from '@brainmcp/agent-config';
import { upsertClaudeRuleToolHook, PROJECT_HOOK_RUNTIME } from '../hooks/managed-hooks.js';
import { getRuntimeShimPath, installRuntimeBundle, installRuntimeShim, cliPackageVersion, loadPackagedRuntimeBundle } from '../runtime/installer.js';
import { applyChanges, readText, renderDiff } from '../lib/files.js';
import { parseJsonc, upsertJsoncPath } from '../lib/managed.js';
import { withSessionLock } from '../runtime/lock.js';
import path from 'node:path';
import { ApiClient } from '../lib/api-client.js';
import { CLI_EXIT_CODES, CliConfigurationError, PREFERENCES_SCHEMA_VERSION } from '../lib/cli-contracts.js';
import { createDefaultCredentialStore, type CredentialStore } from '../lib/credentials.js';
import { bindingWalkStart, readProjectWorkspaceId } from '../runtime/orient.js';
import { cleanupNativeRules, listNativeRuleRecords, nativeRuleStatus, nativeSyncGuard, supportsNativeRules, syncNativeRules } from '../runtime/rules-sync.js';
import { assertRuleCacheCurrent, fetchRulesCache, readRulesCache, ruleCacheWriteToken, saveRulesCache } from '../runtime/rules-cache.js';
import { getBrainHome, getCurrentAccountId, getAccountStateDir, readPreferences, writePreferences } from '../runtime/storage.js';

export async function runRulesCommand(input: {
  action: 'sync' | 'status' | 'clean' | 'enable-matching' | 'disable-matching';
  cwd: string;
  client?: string;
  workspaceId?: string;
  baseDir?: string;
  dryRun?: boolean;
  json?: boolean;
  yes?: boolean;
  all?: boolean;
  commitFriendly?: boolean;
  apiClient?: ApiClient;
  store?: CredentialStore;
  output: (message: string) => void;
  confirm: (message: string) => Promise<boolean>;
}): Promise<number> {
  const brainHome = input.baseDir ?? getBrainHome();
  const accountId = getCurrentAccountId(brainHome);
  const shown = (value: unknown, message: string) => input.output(input.json ? JSON.stringify(value, null, 2) : message);
  if (!accountId) throw Object.assign(new Error('Sign in with brainmcp login before managing synced Rules.'), { status: 401 });
  const binding = readProjectWorkspaceId(input.cwd);
  const root = binding.configPath ? path.dirname(binding.configPath) : bindingWalkStart(input.cwd);
  if (input.action === 'status') {
    const matchingEnabled = Boolean(readPreferences(brainHome)?.ruleMatchingEnabled);
    const records = nativeRuleStatus(brainHome, accountId);
    const lines = records.length
      ? records.map((record) =>
          `${record.managedPath}: ${record.ruleCount} Rules, last synced ${record.updatedAt}${record.stale ? ' (stale)' : ''}${record.fileCurrent && record.bound ? '' : ' (check file, Git ignores and binding)'}`)
      : ['No native project Rule files are synced.'];
    if (matchingEnabled) {
      lines.push('Local Claude Code Rule matching is on (applies to projects bound with brainmcp bind).');
    }
    shown(records, lines.join('\n'));
    return CLI_EXIT_CODES.SUCCESS;
  }
  if (input.action === 'clean') {
    const matched = listNativeRuleRecords(brainHome, accountId).filter((record) => input.all || record.projectRoot === root);
    const fileCount = matched.reduce((count, record) => count + 1 + (record.scopedFiles?.length ?? 0), 0);
    if (fileCount && !input.yes && !await input.confirm(`Remove ${fileCount} managed project Rule file(s)?`)) return CLI_EXIT_CODES.GENERAL_ERROR;
    const removed = await cleanupNativeRules({ brainHome, accountId, projectRoot: input.all ? undefined : root });
    shown({ removed }, `Removed ${removed} managed Rule file(s).`);
    return CLI_EXIT_CODES.SUCCESS;
  }

  if (input.action === 'disable-matching') {
    const prefs = readPreferences(brainHome);
    if (prefs?.ruleMatchingEnabled) writePreferences({ ...prefs, ruleMatchingEnabled: false }, brainHome);
    const notice = 'Local Rule matching is off. Existing project PreToolUse hooks remain installed and may still run for session capture.';
    shown({ ruleMatchingEnabled: false, notice }, notice);
    return CLI_EXIT_CODES.SUCCESS;
  }
  if (binding.kind !== 'workspace') throw new CliConfigurationError('Bind this project with brainmcp bind before syncing Rules.');
  const host = input.client ?? (input.action === 'enable-matching' ? 'claude-code' : 'codex');
  if (!supportsNativeRules(host)) throw new CliConfigurationError('Native Rule file sync for this host still needs compatibility verification.');
  const commandGuard = input.action === 'sync'
    ? nativeSyncGuard(getAccountStateDir(brainHome, accountId), root, binding.workspaceId, host) : undefined;
  const store = input.store ?? (input.apiClient ? undefined : (await createDefaultCredentialStore({ baseDir: input.baseDir })).store);
  const api = input.apiClient ?? new ApiClient({ store: store! });
  const credentials = await api.getEffectiveCredentials();
  if (credentials?.authType !== 'oauth' || !credentials.authorizationId || credentials.reauthRequired) {
    throw Object.assign(new Error('Sign in with brainmcp login to sync workspace Rules.'), { status: 401 });
  }
  if (input.action === 'enable-matching') {
    if (host !== 'claude-code') throw new CliConfigurationError('Local Rule matching has been verified for Claude Code.');
    const dir = path.join(root, '.claude');
    const file = path.join(dir, 'settings.local.json');
    const verifyClaudeLocalSettingsSafety = () => {
      const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (stat && (!stat.isDirectory() || (process.platform !== 'win32' && (stat.mode & 0o002) !== 0))) {
        throw new CliConfigurationError('Local Claude settings require a protected project directory.');
      }
      const existing = fs.lstatSync(file, { throwIfNoEntry: false });
      if (existing && (!existing.isFile() || existing.size > 1_024 * 1_024)) {
        throw new CliConfigurationError('Local Claude settings are unsafe to edit.');
      }
    };
    verifyClaudeLocalSettingsSafety();
    const packaged = loadPackagedRuntimeBundle();
    if (!packaged) throw new CliConfigurationError('The packaged hook runtime is unavailable. Rebuild or reinstall the CLI.');
    const before = await readText(file);
    const parsed: unknown = before?.trim() ? parseJsonc(before) : {};
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new CliConfigurationError('Local Claude settings must contain an object.');
    const next = upsertClaudeRuleToolHook(parsed, PROJECT_HOOK_RUNTIME, true);
    const nextPreToolUse = (next.hooks as Record<string, unknown> | undefined)?.PreToolUse;
    const after = upsertJsoncPath(before ?? '{}\n', ['hooks', 'PreToolUse'], nextPreToolUse);
    const change = { path: file, before, after };
    if (!input.json && before !== after) input.output(renderDiff(change));
    if (!input.yes && !await input.confirm('Enable local Rule matching and add Claude Code’s PreToolUse hook for this project?')) return CLI_EXIT_CODES.GENERAL_ERROR;
    const stateDir = getAccountStateDir(brainHome, accountId);
    const writeToken = ruleCacheWriteToken(stateDir, binding.workspaceId);
    const previous = readRulesCache(stateDir, binding.workspaceId);
    const cache = await fetchRulesCache({ api, workspaceId: binding.workspaceId, authorizationId: credentials.authorizationId,
      previous }).catch(async (error: unknown) => {
      if (error && typeof error === 'object' && 'status' in error && [401, 403, 404].includes(Number(error.status))) {
        await cleanupNativeRules({ brainHome, accountId, workspaceId: binding.workspaceId, clearCache: true, expectedCache: previous, expectedCacheWriteToken: writeToken });
      }
      throw error;
    });
    await withSessionLock('native-rules', async () => {
      const current = readProjectWorkspaceId(root);
      if (getCurrentAccountId(brainHome) !== accountId || current.kind !== 'workspace' || current.workspaceId !== binding.workspaceId) {
        throw new Error('The account or project binding changed during Rule sync.');
      }
      if (writeToken !== ruleCacheWriteToken(stateDir, binding.workspaceId)) {
        throw new Error('Rule access changed during sync. Retry with current authorization.');
      }
      assertRuleCacheCurrent(readRulesCache(stateDir, binding.workspaceId), previous, cache);
      verifyClaudeLocalSettingsSafety();
      if (await readText(file) !== before) throw new Error('Local Claude settings changed during Rule sync.');
      installRuntimeBundle(cliPackageVersion(), packaged, brainHome);
      installRuntimeShim(cliPackageVersion(), brainHome);
      if (before !== after) await applyChanges([change], { brainHome });
      saveRulesCache(stateDir, cache);
      const prefs = readPreferences(brainHome) ?? { version: PREFERENCES_SCHEMA_VERSION,
        consent: { captureEnabled: false, includePrompts: false, policyVersion: CAPTURE_POLICY_VERSION } };
      writePreferences({ ...prefs, ruleMatchingEnabled: true }, brainHome);
    }, { baseDir: path.join(brainHome, 'shared') });
    shown({ ruleMatchingEnabled: true, workspaceId: binding.workspaceId, runtime: getRuntimeShimPath(brainHome) },
      'Local Rule matching is on for bound Claude Code projects (.brainmcp.json). Restart Claude Code to load the new tool hook.');
    return CLI_EXIT_CODES.SUCCESS;
  }
  const sync = { api, brainHome, accountId, cwd: input.cwd, host, commandGuard, workspaceId: input.workspaceId ?? binding.workspaceId,
    authorizationId: credentials.authorizationId, commitFriendly: input.commitFriendly, dryRun: input.dryRun };
  if (!input.dryRun && !input.yes && !await input.confirm(`Write private workspace Rules to ${root}${input.commitFriendly ? ' without adding a Git exclude' : ''}?`)) {
    return CLI_EXIT_CODES.GENERAL_ERROR;
  }
  const result = await syncNativeRules(sync);
  shown(result, `${input.dryRun ? 'Would sync' : 'Synced'} ${result.ruleCount} Rules at ${result.managedPath}`);
  return CLI_EXIT_CODES.SUCCESS;
}
