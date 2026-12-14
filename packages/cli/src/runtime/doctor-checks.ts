import { nativeRuleStatus } from './rules-sync.js';
import { brainmcpCommand } from '../lib/cli-command.js';
import fs from 'node:fs';
import path from 'node:path';
import { validatePreferencesRecord, type PreferencesRecord, type QueueItemRecord } from '../lib/cli-contracts.js';
import { DIGEST_CAP_ERROR_CODE, queueItemFailureClass } from './flush.js';
import { describeCredentialsError, parseStoredCredentials, readCredentialFile, readVaultMarker, readVaultRecord, validateStoredCredentials, type StoredCredentials } from '../lib/credentials.js';
import { getBrainHome, getCurrentAccountId, readSafeJson, resolveStateDir } from './storage.js';
import { listInstalledRuntimes, readRuntimeShimTarget } from './installer.js';
import { listQueueItems } from './queue.js';
import { CAPTURE_POLICY_VERSION } from '@brainmcp/agent-config';
import { captureConsentOutdated, captureReconsentCommand } from './capture.js';
import { createPlatformVault, LEGACY_VAULT_ACCOUNT, vaultAccountKey, type SecretVault } from '../lib/vault.js';
import { describeMisdirectedCompanionApi, resolveCompanionApiUrl } from '../lib/endpoints.js';

export interface DoctorCheckResult {
  name: string;
  passed: boolean;
  detail: string;
  repairGuidance?: string;
}

export function checkNativeRuleSync(brainHome: string): DoctorCheckResult {
  const name = 'native project Rules';
  try {
    const records = nativeRuleStatus(brainHome);
    const stale = records.filter((record) => !record.bound || !record.fileCurrent || record.stale);
    return {
      name,
      passed: !stale.length,
      detail: stale.length ? `${stale.length} project files are stale, edited, visible to Git, missing, or orphaned`
        : records.length ? `${records.length} synced project files` : 'no synced project files',
      ...(stale.length ? { repairGuidance: 'Run brainmcp rules status to identify the files and clean up stale project bindings.' } : {}),
    };
  } catch {
    return { name, passed: false, detail: 'the native Rule manifest could not be read' };
  }
}

export async function checkCredentialHealth(
  baseDir?: string,
  options?: { probeVault?: boolean; vault?: SecretVault }
): Promise<DoctorCheckResult> {
  const home = baseDir ?? getBrainHome();
  let stateDir: string;
  try {
    stateDir = resolveStateDir(home);
  } catch (error) {
    return {
      name: 'credential health',
      passed: false,
      detail: `credential directory unavailable: ${describeCredentialsError(error)}`,
      repairGuidance: 'Restore the BrainMCP account directory as a regular directory owned by you. On Unix use chmod 700 for the directory.',
    };
  }
  const fileHealth = readFileCredentialHealth(path.join(stateDir, 'credentials.json'));
  if (fileHealth) return fileHealth;
  const backendMarker = path.join(stateDir, 'credentials.backend.json');
  const markerPresent = Boolean(fs.lstatSync(backendMarker, { throwIfNoEntry: false }));

  const vault = options?.vault ?? (options?.probeVault ? createPlatformVault() : null);
  if (vault && markerPresent) {
    try {
      if (await vault.isAvailable()) {
        const accountId = getCurrentAccountId(home);
        const raw = await vault.getSecret(accountId ? vaultAccountKey(accountId) : LEGACY_VAULT_ACCOUNT);
        if (raw) {
          let credentials: StoredCredentials;
          let markerError: string | undefined;
          try {
            const read = readVaultRecord(raw, backendMarker);
            if (read.kind === 'incomplete') {
              return {
                name: 'credential health',
                passed: false,
                detail: `OS vault grant is incomplete: ${read.detail}`,
                repairGuidance: `Fix the marker file's mode (600) and owner if that is the cause, or run "${brainmcpCommand('login --force')}" to sign in again`,
              };
            }
            credentials = validateStoredCredentials(read.record);
            markerError = read.markerError;
          } catch (error) {
            return {
              name: 'credential health',
              passed: false,
              detail: `OS vault secret is unreadable: ${describeCredentialsError(error)}`,
              repairGuidance: `Run "${brainmcpCommand('login --force')}" to recreate credentials`,
            };
          }
          const health = storedCredentialHealth(credentials, 'OS credential vault');
          // A whole vault record stands on its own, so the sign-in still works:
          // its health is reported as usual, with the marker as a warning.
          return markerError ? withUnreadableMarkerWarning(health, markerError) : health;
        }
      }
    } catch {
      // Fall through to marker / empty handling; never leak vault errors.
    }
  }

  if (markerPresent) {
    const markerError = readVaultMarker(backendMarker).error;
    if (markerError) return unreadableMarkerHealth(markerError);
    return {
      name: 'credential health',
      passed: false,
      detail: 'OS vault marker present but no readable grant',
      repairGuidance: `Run "${brainmcpCommand('login --force')}" to recreate credentials`,
    };
  }

  return {
    name: 'credential health',
    passed: true,
    detail: `no credentials stored (run ${brainmcpCommand('login')})`,
    repairGuidance: `Run "${brainmcpCommand('login')}" to connect your agent to BrainMCP`,
  };
}

function unreadableMarkerHealth(error: string): DoctorCheckResult {
  return {
    name: 'credential health',
    passed: false,
    detail: `credential marker unreadable (mode/owner): ${error}`,
    repairGuidance: `Make credentials.backend.json a regular file owned by you with mode 600 (chmod 600), or run "${brainmcpCommand('login --force')}" to sign in again`,
  };
}

function withUnreadableMarkerWarning(health: DoctorCheckResult, error: string): DoctorCheckResult {
  const fixMarker = 'Make credentials.backend.json a regular file owned by you with mode 600 (chmod 600)';
  return {
    ...health,
    detail: `${health.detail}; warning: credential marker unreadable (mode/owner): ${error}. The OS vault holds this whole sign-in, so it still works`,
    repairGuidance: health.repairGuidance ? `${health.repairGuidance}; ${fixMarker}` : fixMarker,
  };
}

function storedCredentialHealth(credentials: StoredCredentials, location: string): DoctorCheckResult {
  if (credentials.authType === 'oauth') return oauthGrantHealth(credentials, location);
  return {
    name: 'credential health',
    passed: true,
    detail: `service token stored in ${location}`,
  };
}

function oauthGrantHealth(raw: StoredCredentials, location: string): DoctorCheckResult {
  const scopes = raw.scopes ?? [];
  const label = `OAuth grant (${scopes.join(', ') || 'no scopes'})`;
  // The server's verdict on the refresh token is what decides grant health.
  if (raw.reauthRequired) {
    return {
      name: 'credential health',
      passed: false,
      detail: `${label} was rejected by the server (refresh token invalid or revoked) in ${location}`,
      repairGuidance: `Run "${brainmcpCommand('login')}" to sign in again`,
    };
  }
  // A lapsed access token is routine: it refreshes on the next request as long
  // as a refresh token exists, so it is not a failure on its own.
  const accessExpired = typeof raw.expiresAt === 'string' ? new Date(raw.expiresAt).getTime() < Date.now() : false;
  const canRefresh = typeof raw.refreshToken === 'string' && raw.refreshToken.length > 0;
  if (accessExpired && !canRefresh) {
    return {
      name: 'credential health',
      passed: false,
      detail: `${label} expired with no refresh token in ${location}`,
      repairGuidance: `Run "${brainmcpCommand('login')}" to sign in again`,
    };
  }
  return {
    name: 'credential health',
    passed: true,
    detail: `${label} valid in ${location}${accessExpired ? ' (access token refreshes on next use)' : ''}`,
  };
}

function readFileCredentialHealth(credPath: string): DoctorCheckResult | null {
  let repairGuidance = 'Use a regular credentials.json owned by you. On Unix use chmod 600 for the file and chmod 700 for its directory.';
  try {
    if (!fs.lstatSync(credPath, { throwIfNoEntry: false })) return null;
    const raw = readCredentialFile(credPath);
    repairGuidance = `Run "${brainmcpCommand('login --force')}" to reset corrupt credentials`;
    return storedCredentialHealth(parseStoredCredentials(raw), 'credentials.json');
  } catch (error) {
    return {
      name: 'credential health',
      passed: false,
      detail: `invalid credentials file: ${describeCredentialsError(error)}`,
      repairGuidance,
    };
  }
}

export function checkRuntimeDrift(expectedVersion: string, baseDir?: string): DoctorCheckResult {
  const installed = listInstalledRuntimes(baseDir);
  // Managed hook commands run the shim, so it decides which runtime hooks run.
  // Without one, an earlier init's hooks name a versioned runtime directly.
  const shimTarget = readRuntimeShimTarget(baseDir);
  if (shimTarget !== undefined && (shimTarget !== expectedVersion || !installed.some((r) => r.version === shimTarget))) {
    return {
      name: 'runtime bundle',
      passed: false,
      detail: installed.some((r) => r.version === shimTarget)
        ? `managed hooks run v${shimTarget}; current CLI is v${expectedVersion}`
        : `managed hooks run v${shimTarget}, which is not installed; current CLI is v${expectedVersion}`,
      repairGuidance: `Run "${brainmcpCommand('init')}" to update runtime to current version`,
    };
  }
  if (installed.length === 0) {
    return {
      name: 'runtime bundle',
      passed: true, // Optional until hooks installed
      detail: 'no hook runtime bundle installed in ~/.brainmcp/runtime',
      repairGuidance: `Run "${brainmcpCommand('init')}" to install current runtime bundle`,
    };
  }

  const hasCurrent = installed.some((r) => r.version === expectedVersion);
  if (hasCurrent) {
    return {
      name: 'runtime bundle',
      passed: true,
      detail: `version v${expectedVersion} installed and up to date`,
    };
  }

  const versions = installed.map((r) => `v${r.version}`).join(', ');
  return {
    name: 'runtime bundle',
    passed: false,
    detail: `runtime drift detected: installed [${versions}], current CLI is v${expectedVersion}`,
    repairGuidance: `Run "${brainmcpCommand('init')}" to update runtime to current version`,
  };
}

export function checkConsentPreferences(baseDir?: string): DoctorCheckResult {
  try {
    const prefPath = path.join(resolveStateDir(baseDir), 'preferences.json');
    if (!fs.lstatSync(prefPath, { throwIfNoEntry: false })) {
      return {
        name: 'capture consent',
        passed: true,
        detail: 'default preferences (capture disabled by default)',
      };
    }
    const prefs = readSafeJson<PreferencesRecord>(prefPath, validatePreferencesRecord);
    if (!prefs) {
      return {
        name: 'capture consent',
        passed: false,
        detail: 'unreadable preferences file',
        repairGuidance: `Delete the current account preferences file under ~/.brainmcp/accounts/ (capture is then off; "${brainmcpCommand('capture enable')}" turns it on)`,
      };
    }

    const capture = prefs.consent.captureEnabled ? 'enabled' : 'disabled';
    const prompts = prefs.consent.includePrompts ? 'with prompts' : 'no prompts';
    if (captureConsentOutdated(prefs)) {
      return {
        name: 'capture consent',
        passed: false,
        detail: `capture paused: consent was given to capture policy ${prefs.consent.policyVersion}, but what capture uploads changed in policy ${CAPTURE_POLICY_VERSION}; nothing is recorded or sent until you accept it with "${captureReconsentCommand(prefs)}"${prefs.consent.includePrompts ? ' (--include-prompts keeps your prompt opt-in; without it prompts are no longer captured)' : ''}`,
        repairGuidance: `Run "${captureReconsentCommand(prefs)}" to review and accept the current capture policy (or "${brainmcpCommand('capture disable')}" to turn capture off)`,
      };
    }
    return {
      name: 'capture consent',
      passed: true,
      detail: `capture ${capture} (${prompts}) under policy ${prefs.consent.policyVersion}`,
    };
  } catch (err) {
    return {
      name: 'capture consent',
      passed: false,
      detail: `corrupt preferences: ${err instanceof Error ? err.message : String(err)}`,
      repairGuidance: `Delete the current account preferences file under ~/.brainmcp/accounts/ (capture is then off; "${brainmcpCommand('capture enable')}" turns it on)`,
    };
  }
}

export function checkCompanionApiTarget(env: NodeJS.Dict<string | undefined> = process.env): DoctorCheckResult {
  try {
    const apiUrl = resolveCompanionApiUrl(env);
    const misdirected = describeMisdirectedCompanionApi(apiUrl);
    if (misdirected) {
      return {
        name: 'companion API origin',
        passed: false,
        detail: misdirected,
        repairGuidance: 'Unset BRAINMCP_API_URL or set it to https://api.brainmcp.ai',
      };
    }
    return {
      name: 'companion API origin',
      passed: true,
      detail: `REST ${apiUrl} (OAuth discovery stays on the MCP origin unless BRAINMCP_OAUTH_ISSUER is set)`,
    };
  } catch (err) {
    return {
      name: 'companion API origin',
      passed: false,
      detail: err instanceof Error ? err.message : String(err),
      repairGuidance: 'Unset BRAINMCP_API_URL or set it to https://api.brainmcp.ai',
    };
  }
}

/** A cause `doctor` names for undelivered capture items, with what fixes it. */
export type CaptureQueueCause =
  | 'digest_cap'
  | 'auth_required'
  | 'terminal'
  | 'non_retryable'
  | 'retry_exhausted'
  | 'delivery_unknown';

const CAPTURE_QUEUE_CAUSES: Record<CaptureQueueCause, { label: string; fix: string }> = {
  digest_cap: {
    label: 'workspace pending-digest cap reached (pending_digest_cap_reached)',
    fix: 'the workspace holds 100 unprocessed digests; have an agent process them (brain_digest_pending, then brain_digest_complete)',
  },
  auth_required: {
    label: 'sign-in expired or was revoked',
    fix: `run "${brainmcpCommand('login --capture-digests')}"`,
  },
  terminal: {
    label: 'permission or scope denied',
    fix: `check the grant has digests:write and reaches the capture workspace ("${brainmcpCommand('whoami')}")`,
  },
  non_retryable: {
    label: 'refused by the server',
    fix: 'see lastError in the queue item; the server will not accept it, and local retention removes it after 7 days',
  },
  retry_exhausted: {
    label: 'retries ran out (network or server errors)',
    fix: `run "${brainmcpCommand('capture now')}" (from any project) to requeue the ones from the current sign-in and capture workspace, including ones queued before a capture re-consent (one that carries prompts needs a consent that includes prompts) but never ones queued before a capture disable, which withdrew them; the server ignores a digest it already holds`,
  },
  delivery_unknown: {
    label: 'delivery outcome unknown',
    fix: 'it is retried; the server ignores a digest it already holds',
  },
};

/**
 * Why an undelivered item is stuck, or undefined for one that is simply
 * queued. A digest-cap refusal is named from `lastErrorCode` (0.1.38+) or,
 * for items failed by older runtimes, from the API message in `lastError`.
 */
export function captureQueueItemCause(item: QueueItemRecord): CaptureQueueCause | undefined {
  const capRefusal = item.lastErrorCode === DIGEST_CAP_ERROR_CODE ||
    /pending session digest cap|pending_digest_cap_reached/i.test(item.lastError ?? '');
  if (item.status === 'failed') {
    if (capRefusal) return 'digest_cap';
    return queueItemFailureClass(item) ?? 'non_retryable';
  }
  if (item.status === 'pending' && capRefusal) return 'digest_cap';
  if (item.status === 'delivery_unknown') return 'delivery_unknown';
  return undefined;
}

export function checkQueueStatus(baseDir?: string): DoctorCheckResult {
  try {
    const items = listQueueItems(baseDir);
    const pending = items.filter((i) => i.status === 'pending');
    const failed = items.filter((i) => i.status === 'failed');
    // Not failures: retried like pending items (the server ignores a digest it already holds).
    const unknown = items.filter((i) => i.status === 'delivery_unknown');

    if (items.length === 0) {
      return {
        name: 'capture queue',
        passed: true,
        detail: 'queue clean (0 pending items)',
      };
    }

    const counts = new Map<CaptureQueueCause, number>();
    for (const item of items) {
      const cause = captureQueueItemCause(item);
      if (cause) counts.set(cause, (counts.get(cause) ?? 0) + 1);
    }
    let prefs: PreferencesRecord | null = null;
    try {
      prefs = readSafeJson<PreferencesRecord>(path.join(resolveStateDir(baseDir), 'preferences.json'), validatePreferencesRecord);
    } catch {
      // The capture consent check reports unreadable preferences.
    }
    // `capture now` requeues exhausted items only while capture is active, and
    // only into the capture workspace (a send to another one is cancelled).
    const exhaustedNotes: string[] = [];
    if (counts.has('retry_exhausted')) {
      if (captureConsentOutdated(prefs)) exhaustedNotes.push(`capture is paused, so run "${captureReconsentCommand(prefs)}" first`);
      const elsewhere = prefs?.enabledWorkspaceId
        ? items.filter((item) => captureQueueItemCause(item) === 'retry_exhausted' && item.workspaceId !== prefs!.enabledWorkspaceId).length
        : 0;
      if (elsewhere > 0) exhaustedNotes.push(`${elsewhere} belong to a workspace other than the capture workspace and cannot be resent (local retention removes them after 7 days)`);
    }
    const causes = [...counts].map(([cause, count]) =>
      `${count} × ${CAPTURE_QUEUE_CAUSES[cause].label}: ${CAPTURE_QUEUE_CAUSES[cause].fix}${cause === 'retry_exhausted' && exhaustedNotes.length ? `; ${exhaustedNotes.join('; ')}` : ''}`);
    // Items waiting out the digest cap are not failures, but the cause needs action.
    const hasFailed = failed.length > 0 || counts.has('digest_cap');
    return {
      name: 'capture queue',
      passed: !hasFailed,
      detail: `${pending.length} pending, ${unknown.length ? `${unknown.length} delivery unknown (retried), ` : ''}${failed.length} failed out of ${items.length} total${causes.length ? `; ${causes.join('; ')}` : ''}`,
      // Never `capture purge-local`: it deletes the pending items too.
      repairGuidance: failed.length > 0
        ? counts.has('retry_exhausted')
          ? `Run "${brainmcpCommand('capture now')}" (from any project) to requeue items that ran out of retries${exhaustedNotes.length ? ` (${exhaustedNotes.join('; ')})` : ''}; fix any other cause listed above`
          : 'Fix the causes listed above; local retention removes failed items after 7 days'
        : hasFailed ? `Have an agent process the workspace's pending digests; ${CAPTURE_QUEUE_CAUSES.digest_cap.label} clears then` : undefined,
    };
  } catch (err) {
    return {
      name: 'capture queue',
      passed: false,
      detail: `error reading queue: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
