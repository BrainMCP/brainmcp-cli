import { cleanupNativeRules } from '../runtime/rules-sync.js';
import { brainmcpCommand } from '../lib/cli-command.js';
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { stdin } from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  BRAINMCP_CLI_CLIENT_ID,
  BRAINMCP_CLI_DEFAULT_SCOPES,
} from '@brainmcp/agent-config';
import { ApiClient } from '../lib/api-client.js';
import { COMPANION_WORKSPACES_PATH } from '../lib/endpoints.js';
import { startCallbackServer } from '../lib/callback-server.js';
import {
  isWorkspaceUuid,
  normalizeWorkspaceId,
  type CliLoginCaptureResetReason,
  type CliLoginCaptureResult,
  type CliLoginResponse,
  type CliLogoutResponse,
  type CliWhoamiResponse,
  type PreferencesRecord,
} from '../lib/cli-contracts.js';
import { createDefaultCredentialStore, MemoryCredentialStore, type CredentialBackend, type CredentialStore, type StoredCredentials } from '../lib/credentials.js';
import { RequestDeadlineError } from '../lib/http.js';
import { grantedCliScopes, OAuthClient } from '../lib/oauth-client.js';
export { grantedCliScopes } from '../lib/oauth-client.js';
import { generatePkce } from '../lib/pkce.js';
import {
  CAPTURE_DISCLOSURE,
  captureConsentActive,
  captureConsentOutdated,
  captureReconsentCommand,
  disableCaptureWithReport,
  enableCapture,
  resolveCaptureWorkspaceId,
  type CaptureDisableReport,
} from '../runtime/capture.js';
import { moveCaptureQueueToAuthorization } from '../runtime/flush.js';
import {
  migrateLegacyFlatState,
  switchCurrentAccount,
  clearCurrentAccount,
  getBrainHome,
  getCurrentAccountId,
  readPreferences,
  resolveStateDir,
  sanitizeAccountId,
  SERVICE_ACCOUNT_ID,
} from '../runtime/storage.js';
import { clearOrientCache } from '../runtime/orient.js';
import { SessionLockTimeoutError, withSessionLock } from '../runtime/lock.js';
import { checkRuntimeDrift } from '../runtime/doctor-checks.js';
import { cliPackageVersion } from '../runtime/installer.js';

const MAX_SERVICE_TOKEN_STDIN_BYTES = 64 * 1024;
const LOGIN_WORKSPACES_TIMEOUT_MS = 3_000;
const LOGIN_WORKSPACES_RETRY_TIMEOUT_MS = 7_000;
const LOGIN_WORKSPACES_RETRY_MAX_DELAY_MS = 1_000;
const LOGIN_WORKSPACES_RETRY_STATUSES = new Set([408, 500, 502, 503, 504]);

/**
 * `GET /api/mcp/workspaces` for the companion token
 * (packages/api/src/router/mcp-authorization-routes.ts). The grant's default is
 * `account.defaultWorkspaceId`; workspace rows carry no default marker.
 */
export interface CompanionWorkspacesResponse {
  account?: {
    userId?: string;
    authorizationId?: string;
    clientId?: string;
    scopes?: string[];
    provenance?: StoredCredentials['provenance'];
    allowedWorkspaceIds?: string[];
    defaultWorkspaceId?: string;
  };
  /** Allowlisted workspaces the token can reach now (archived and 2FA-gated ones are omitted). */
  workspaces?: Array<{ id?: string; isDefault?: boolean }>;
}

async function listWorkspacesAfterOAuth(apiClient: ApiClient, accessToken: string): Promise<CompanionWorkspacesResponse> {
  const request = (timeoutMs: number) => apiClient.request<CompanionWorkspacesResponse>(COMPANION_WORKSPACES_PATH, {
    timeoutMs,
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  try {
    return await request(LOGIN_WORKSPACES_TIMEOUT_MS);
  } catch (error) {
    const { status, retryAfterSeconds } = (error ?? {}) as { status?: number; retryAfterSeconds?: number };
    if (!(error instanceof RequestDeadlineError) && !LOGIN_WORKSPACES_RETRY_STATUSES.has(status ?? 0)) throw error;
    // The workspace read is safe to retry with the issued token. Leave time
    // for a cold API response without holding up interactive sign-in indefinitely.
    const waitMs = Math.max(250, (retryAfterSeconds ?? 0) * 1_000);
    if (waitMs > LOGIN_WORKSPACES_RETRY_MAX_DELAY_MS) throw error;
    await sleep(waitMs);
    return request(LOGIN_WORKSPACES_RETRY_TIMEOUT_MS);
  }
}

/**
 * The workspace allowlist and default to store for a companion login. The
 * default must be one of the listed workspaces: capture and orientation go
 * there, so an ambiguous or unreachable default fails the login instead of
 * guessing.
 */
export function resolveCompanionWorkspaceGrant(listed: CompanionWorkspacesResponse): {
  workspaces: string[];
  defaultWorkspaceId: string;
} {
  const rows = Array.isArray(listed.workspaces) ? listed.workspaces : [];
  const ids = [...new Set(rows
    .map((workspace) => workspace?.id)
    .filter((id): id is string => typeof id === 'string' && isWorkspaceUuid(id))
    .map(normalizeWorkspaceId))];
  if (ids.length === 0) {
    throw new Error('The OAuth server did not return an explicit companion workspace allowlist.');
  }
  const accountDefault = typeof listed.account?.defaultWorkspaceId === 'string'
    ? normalizeWorkspaceId(listed.account.defaultWorkspaceId)
    : '';
  if (accountDefault) {
    if (!ids.includes(accountDefault)) {
      throw new Error(`The default workspace of this CLI grant is not among the workspaces it can reach (it may be archived or require two-factor authentication). Run \`${brainmcpCommand('login')}\` again (with \`--force\` if already signed in) and choose a reachable default workspace.`);
    }
    return { workspaces: ids, defaultWorkspaceId: accountDefault };
  }
  // Compatibility with responses that marked the default on the workspace row.
  const marked = [...new Set(rows
    .filter((workspace) => workspace?.isDefault === true && typeof workspace.id === 'string' && ids.includes(normalizeWorkspaceId(workspace.id)))
    .map((workspace) => normalizeWorkspaceId(workspace.id as string)))];
  if (marked.length === 1) return { workspaces: ids, defaultWorkspaceId: marked[0]! };
  if (ids.length === 1) return { workspaces: ids, defaultWorkspaceId: ids[0]! };
  throw new Error(`The OAuth server did not return a default workspace for this multi-workspace CLI grant. Run \`${brainmcpCommand('login')}\` again (with \`--force\` if already signed in) and choose a default workspace in the browser.`);
}

export interface LoginCommandOptions {
  captureDigests?: boolean;
  force?: boolean;
  json?: boolean;
  allowFileCredentials?: boolean;
  serviceTokenStdin?: boolean;
  storeServiceToken?: boolean;
  readServiceToken?: () => Promise<string>;
  output?: (msg: string) => void;
  /** Human-actionable fallback output; kept separate from JSON stdout. */
  errorOutput?: (msg: string) => void;
  openBrowser?: (url: string) => Promise<boolean>;
  store?: CredentialStore;
  oauthClient?: OAuthClient;
  apiClient?: ApiClient;
  runtimeHome?: string;
}

export interface LogoutCommandOptions {
  json?: boolean;
  output?: (msg: string) => void;
  store?: CredentialStore;
  oauthClient?: OAuthClient;
  runtimeHome?: string;
}

export interface WhoamiCommandOptions {
  json?: boolean;
  output?: (msg: string) => void;
  store?: CredentialStore;
  apiClient?: ApiClient;
  runtimeHome?: string;
}

async function resolveStore(
  store?: CredentialStore,
  allowFileCredentials?: boolean,
  baseDir?: string,
  fileFallbackOnVaultFailure?: boolean
): Promise<{ store: CredentialStore; backend: CredentialBackend | 'memory' }> {
  if (store) return { store, backend: 'memory' };
  return createDefaultCredentialStore({
    baseDir,
    allowFileCredentials,
    persistFileAcknowledgement: allowFileCredentials,
    fileFallbackOnVaultFailure,
  });
}

/**
 * The command that hands `url` to the system browser. Windows uses rundll32,
 * not `cmd /c start`: cmd splits its command line at `&`, which cut the
 * authorize URL off after its first query parameter.
 */
export function browserOpenCommand(url: string, platform: NodeJS.Platform = process.platform): { command: string; args: string[] } {
  if (platform === 'darwin') return { command: 'open', args: [url] };
  if (platform === 'win32') return { command: 'rundll32', args: ['url.dll,FileProtocolHandler', url] };
  return { command: 'xdg-open', args: [url] };
}

/**
 * Settles once the opener has started, not when it exits: `xdg-open` can keep
 * running as long as the browser it launched, and login would wait on it.
 * `spawnProcess` exists so tests need not open a browser.
 */
export async function defaultOpenBrowser(
  url: string,
  platform: NodeJS.Platform = process.platform,
  spawnProcess: (command: string, args: string[], options: SpawnOptions) => ChildProcess = spawn
): Promise<boolean> {
  const { command, args } = browserOpenCommand(url, platform);
  return await new Promise((resolve) => {
    const child = spawnProcess(command, args, { stdio: 'ignore', detached: true });
    child.once('error', () => resolve(false));
    child.once('spawn', () => resolve(true));
    child.unref();
  });
}

async function readStdinServiceToken(): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > MAX_SERVICE_TOKEN_STDIN_BYTES) {
      throw new Error(`Service token input exceeds ${MAX_SERVICE_TOKEN_STDIN_BYTES} bytes.`);
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8').trim().split(/\r?\n/, 1)[0] ?? '';
}

/** Sign-out and account switch: drop the orientation cache and turn capture off, cancelling queued automatic captures. */
export async function resetCompanionLocalState(home: string): Promise<CaptureDisableReport> {
  clearOrientCache(home);
  return disableCaptureWithReport({ baseDir: home });
}

function readPreferencesQuietly(baseDir: string): PreferencesRecord | null {
  try {
    return readPreferences(baseDir);
  } catch {
    // `doctor` reports unreadable preferences.
    return null;
  }
}

/**
 * Why the new sign-in cannot keep this account's capture, or undefined when it
 * can: a re-login of the same account whose grant carries digest capture to
 * the capture workspace. With capture off there is nothing a grant must carry.
 */
function captureResetReason(input: {
  sameAccount: boolean;
  previousOwner: string | null;
  prefs: PreferencesRecord | null;
  credentials: StoredCredentials;
}): CliLoginCaptureResetReason | undefined {
  if (!input.sameAccount) return input.previousOwner ? 'account_switch' : 'no_previous_sign_in';
  if (input.prefs?.consent.captureEnabled !== true) return undefined;
  if (!input.credentials.scopes?.includes('digests:write')) return 'no_digest_scope';
  const captureWorkspaceId = resolveCaptureWorkspaceId(input.prefs);
  if (!captureWorkspaceId || !input.credentials.workspaces?.includes(captureWorkspaceId)) return 'workspace_unreachable';
  return undefined;
}

function loginCaptureState(prefs: PreferencesRecord | null): CliLoginCaptureResult['state'] {
  if (captureConsentActive(prefs)) return 'on';
  return captureConsentOutdated(prefs) ? 'paused' : 'off';
}

/** Stores the new sign-in (`storeSignIn`) and settles the account's local capture with it. */
async function storeSignInWithCapture(input: {
  stateDir: string;
  sameAccount: boolean;
  previousOwner: string | null;
  credentials: StoredCredentials;
  captureWorkspaceId?: string;
  storeSignIn: () => Promise<void>;
}): Promise<CliLoginCaptureResult> {
  const { stateDir, captureWorkspaceId, storeSignIn } = input;
  const moveQueue = (beforeMove: () => Promise<void>) => moveCaptureQueueToAuthorization({
    baseDir: stateDir, authorizationId: input.credentials.authorizationId!, beforeMove,
  });
  let before: PreferencesRecord | null = null;
  let unreadable = false;
  try {
    before = readPreferences(stateDir);
  } catch {
    unreadable = true;
  }
  if (unreadable && input.sameAccount) {
    // A re-login decides nothing about capture from an unreadable settings
    // file, or writes to it; the account's queue still follows its sign-in.
    // Any other sign-in still resets below, and fails if it cannot.
    await moveQueue(storeSignIn);
    clearOrientCache(stateDir);
    return { state: 'unreadable', workspaceId: null, kept: false, queued: 0, cancelled: 0 };
  }
  const resetReason = captureResetReason({ sameAccount: input.sameAccount, previousOwner: input.previousOwner,
    prefs: before, credentials: input.credentials });
  if (resetReason === undefined) {
    // An explicit `--capture-digests` consents to what it just disclosed: it
    // turns capture on, or renews consent that a newer policy paused.
    const enable = Boolean(captureWorkspaceId) && !captureConsentActive(before);
    const moved = await moveQueue(async () => {
      await storeSignIn();
      if (enable) enableCapture({ baseDir: stateDir, workspaceId: captureWorkspaceId });
    });
    clearOrientCache(stateDir);
    const after = readPreferencesQuietly(stateDir);
    const workspaceId = resolveCaptureWorkspaceId(after);
    return {
      state: loginCaptureState(after),
      workspaceId,
      kept: before?.consent.captureEnabled === true && !enable,
      queued: moved.waiting,
      ...(moved.manual > 0 ? { queuedManual: moved.manual } : {}),
      ...(moved.unsendable > 0 ? { unsendable: moved.unsendable } : {}),
      cancelled: 0,
      ...(enable && before?.consent.captureEnabled && before.consent.includePrompts ? { promptsDropped: true } : {}),
      ...(!enable && captureWorkspaceId && workspaceId !== captureWorkspaceId
        ? { unusedDefaultWorkspaceId: captureWorkspaceId } : {}),
    };
  }
  await storeSignIn();
  const report = await resetCompanionLocalState(stateDir).catch((error: unknown) => {
    if (!unreadable) throw error;
    throw new Error('The capture settings of the account signing in could not be read, so this sign-in was not saved. ' +
      `Repair or delete that file, then run \`${brainmcpCommand('login')}\` again. ${error instanceof Error ? error.message : String(error)}`);
  });
  if (captureWorkspaceId) enableCapture({ baseDir: stateDir, workspaceId: captureWorkspaceId });
  const after = readPreferencesQuietly(stateDir);
  return {
    state: loginCaptureState(after),
    workspaceId: resolveCaptureWorkspaceId(after),
    kept: false,
    // Worth reporting only when capture was on or work was cancelled.
    ...(report.wasEnabled || report.cancelled > 0 ? { resetReason } : {}),
    queued: 0,
    cancelled: report.cancelled,
  };
}

/**
 * Commit local identity only after the remote exchange has finished. Resolves
 * to the record this sign-in overwrote in the account's store (null when the
 * account had none), so a re-login can revoke the grant it replaced, and to
 * what the sign-in did to the account's local capture (null without a Brain home).
 *
 * A re-login of the account that was signed in (a rejected grant, `--force`,
 * or `--capture-digests` adding the scope) keeps its capture consent and moves
 * its queued captures to the new sign-in, unless the new grant cannot carry
 * the capture that was on. Any other sign-in, and one whose grant cannot carry
 * capture, resets it: capture off, queued automatic captures cancelled. Consent
 * never carries to another account, and its state stays in its own directory.
 * A re-login that keeps capture stores nothing and throws when the capture
 * queue stays busy.
 */
export async function commitCompanionCredentials(input: {
  home: string | null;
  store: CredentialStore;
  /** Resolves the credential store for the signing-in account once its state dir is selected. */
  resolveTargetStore?: () => Promise<CredentialStore>;
  credentials: StoredCredentials;
  force?: boolean;
  captureWorkspaceId?: string;
}): Promise<{ replaced: StoredCredentials | null; capture: CliLoginCaptureResult | null }> {
  const commit = async () => {
    const previous = await input.store.get();
    // A grant the server already rejected is not a session worth protecting.
    if (previous && !input.force && !previous.reauthRequired) throw new Error('Already authenticated. Pass --force to replace the stored credentials.');
    const previousAccount = input.home ? getCurrentAccountId(input.home) : null;
    const accountId = input.credentials.userId!;
    // The account whose local state was in use before this sign-in: the
    // selected account, or the known owner of legacy flat state migrated below.
    const previousOwner = previousAccount ?? (previous?.userId ? sanitizeAccountId(previous.userId) : null);
    const sameAccount = input.credentials.authType === 'oauth' && Boolean(input.credentials.authorizationId) &&
      previousOwner === sanitizeAccountId(accountId);
    // Unclaimed legacy state belongs to its known old identity, never to the
    // account selected by a replacement login. Unknown-owner state stays flat.
    if (input.home && !previousAccount && previous?.userId) {
      const home = input.home;
      const legacyOwner = previous.userId;
      const migrate = () => {
        migrateLegacyFlatState(home, legacyOwner);
        switchCurrentAccount(home, legacyOwner);
      };
      if (input.store.adoptLegacySecret) await input.store.adoptLegacySecret(legacyOwner, migrate);
      else migrate();
    }
    const stateDir = input.home ? switchCurrentAccount(input.home, accountId) : null;
    let targetStore = input.store;
    let written: { replaced: StoredCredentials | null } | undefined;
    const replacesGrant = previous?.authorizationId !== input.credentials.authorizationId;
    const cleanPreviousRules = Boolean(input.home && previousOwner && (!sameAccount || replacesGrant));
    const storeSignIn = async () => {
      if (input.resolveTargetStore) targetStore = await input.resolveTargetStore();
      // Always acquire credentials.lock before native-rules.lock (same order as
      // logout) so concurrent login/refresh and logout cannot AB-BA deadlock.
      const replaced = await targetStore.withRefreshLock(async (latest) => {
        const writeGrant = async () => {
          await targetStore.set(input.credentials);
          written = { replaced: latest };
          if (input.home) switchCurrentAccount(input.home, accountId);
        };
        if (cleanPreviousRules) {
          await cleanupNativeRules({
            brainHome: input.home!,
            accountId: previousOwner!,
            clearCache: true,
            afterCleanup: writeGrant,
          });
        } else {
          await writeGrant();
        }
        return latest;
      });
      written ??= { replaced };
    };
    try {
      let capture: CliLoginCaptureResult | null = null;
      if (stateDir) {
        capture = await storeSignInWithCapture({ stateDir, sameAccount, previousOwner, credentials: input.credentials,
          captureWorkspaceId: input.captureWorkspaceId, storeSignIn });
      } else {
        await storeSignIn();
      }
      return { replaced: written!.replaced, capture };
    } catch (error) {
      // A failed sign-in leaves the account's store as it found it, so nothing
      // holds the new grant and the caller revokes it (revokeIssuedGrantOnFailure).
      if (written) {
        try {
          if (written.replaced) await targetStore.set(written.replaced);
          else await targetStore.clear();
        } catch {
          // Report the failure that stopped the sign-in.
        }
      }
      if (input.home && getCurrentAccountId(input.home) === sanitizeAccountId(accountId)) {
        if (previousOwner) switchCurrentAccount(input.home, previousOwner);
        else clearCurrentAccount(input.home);
      }
      if (!written && error instanceof SessionLockTimeoutError && error.sessionId === 'capture-queue') {
        throw new Error(`Another BrainMCP process kept the capture queue busy, so this sign-in was not saved. Run \`${brainmcpCommand('login')}\` again.`);
      }
      throw error;
    }
  };
  return input.home ? await withSessionLock('account-switch', commit, { baseDir: path.join(input.home, 'shared') }) : await commit();
}

/**
 * A re-login of the same account leaves the grant it replaced live on the
 * server until it expires, so it is revoked once the new sign-in is committed.
 * Best effort: a failure changes nothing locally. A grant marked for re-login,
 * one with a refresh in flight, or the new authorization itself is left alone:
 * Better Auth treats revoking a token a refresh already rotated as reuse and
 * deletes every CLI token the user holds, the new sign-in included. (The API's
 * refresh-family guard answers a token revoked from the dashboard as a no-op.)
 * Another account's grant stays in its own namespace and is never revoked here.
 */
export async function revokeReplacedCompanionGrant(input: {
  oauthClient: OAuthClient;
  revocationEndpoint: string;
  replaced: StoredCredentials | null;
  credentials: StoredCredentials;
}): Promise<'revoked' | 'failed' | 'skipped'> {
  const { replaced, credentials } = input;
  const token = replaced?.authType === 'oauth' ? replaced.refreshToken || replaced.accessToken : undefined;
  const leaseExpiry = Date.parse(replaced?.refreshLease?.expiresAt ?? '');
  if (
    !token ||
    replaced!.reauthRequired ||
    (Number.isFinite(leaseExpiry) && leaseExpiry > Date.now()) ||
    !replaced!.userId ||
    replaced!.userId !== credentials.userId ||
    replaced!.authorizationId === credentials.authorizationId
  ) {
    return 'skipped';
  }
  try {
    return await input.oauthClient.revokeToken({ revocationEndpoint: input.revocationEndpoint, token }) ? 'revoked' : 'failed';
  } catch {
    return 'failed';
  }
}

/**
 * Runs the post-exchange part of a login; when it throws, revokes the grant the
 * exchange just issued (best effort, the original error wins) unless the store
 * already holds it — a commit that failed after storing the new sign-in keeps it.
 */
export async function revokeIssuedGrantOnFailure<T>(input: {
  oauthClient: OAuthClient;
  revocationEndpoint: string;
  store: CredentialStore;
  tokenResponse: { access_token: string; refresh_token?: string };
}, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    const { access_token: accessToken, refresh_token: refreshToken } = input.tokenResponse;
    try {
      const stored = await input.store.get();
      if (stored?.accessToken !== accessToken) {
        await input.oauthClient.revokeToken({ revocationEndpoint: input.revocationEndpoint, token: refreshToken || accessToken });
      }
    } catch {
      // The grant expires on its own; report the failure that stopped the login.
    }
    throw error;
  }
}

/**
 * Hooks installed by `brainmcp init` run the runtime it installed until init
 * reruns, so after a sign-in say when that runtime is not this CLI's (the
 * same check `doctor` reports as runtime drift).
 */
export function warnOnHookRuntimeDrift(home: string | null, warn: (message: string) => void): void {
  if (!home || !fs.existsSync(path.join(home, 'runtime'))) return;
  try {
    const drift = checkRuntimeDrift(cliPackageVersion(), home);
    if (!drift.passed) {
      warn(`Note: ${drift.detail}. Lifecycle hooks installed by \`brainmcp init\` keep running that runtime, which may not read this sign-in correctly; run \`${brainmcpCommand('init')}\` to update them (\`${brainmcpCommand('doctor')}\` shows which runtime hooks use).`);
    }
  } catch {
    // Advisory only; `doctor` reports an unreadable runtime directory.
  }
}

function companionRuntimeHome(options: { store?: CredentialStore; runtimeHome?: string }): string | null {
  const home = options.runtimeHome ?? process.env.BRAINMCP_HOME ?? process.env.BRAIN_HOME;
  if (home) return home;
  if (options.store) return null;
  return getBrainHome();
}

/** Capture is on, or paused for a newer policy, for the account signed in under `home`. */
function captureOnInCurrentAccount(home: string | null): boolean {
  return Boolean(home && readPreferencesQuietly(home)?.consent.captureEnabled === true);
}

const CAPTURE_RESET_REASONS: Record<CliLoginCaptureResetReason, string> = {
  account_switch: 'this sign-in switched from another account, and capture never carries over between accounts',
  no_previous_sign_in: 'no earlier sign-in of this account was active on this machine',
  no_digest_scope: 'this sign-in does not include digest capture (digests:write)',
  workspace_unreachable: 'this sign-in cannot reach the capture workspace',
};

/**
 * The line `login` prints about digest capture, or undefined when the sign-in
 * left nothing worth saying (capture was off and stays off, nothing cancelled).
 */
export function loginCaptureMessage(
  capture: CliLoginCaptureResult,
  credentials: Pick<StoredCredentials, 'scopes'>,
  prefs: PreferencesRecord | null = null
): string | undefined {
  const queued = (count: number) => `${count} queued capture${count === 1 ? '' : 's'}`;
  const where = capture.workspaceId ? ` (workspace ${capture.workspaceId})` : '';
  if (capture.state === 'unreadable') {
    return `This account's capture settings could not be read, so this sign-in left digest capture as it was. Run \`${brainmcpCommand('doctor')}\`.`;
  }
  if (!capture.resetReason) {
    if (!capture.kept && capture.state !== 'on') return undefined;
    const parts = [capture.state === 'paused'
      ? `Digest capture stays paused${where} because the capture policy changed; run \`${captureReconsentCommand(prefs)}\` to accept it.`
      : `Digest capture ${capture.kept ? 'stays' : 'is'} on${where}.`];
    if (capture.promptsDropped) {
      parts.push(`Prompts are no longer included; run \`${brainmcpCommand('capture enable --include-prompts')}\` to include them.`);
    } else if (capture.state === 'on' && prefs?.consent.includePrompts) {
      parts.push(`Your prompts stay included; to stop including them, run \`${brainmcpCommand('capture enable')}\`, which also discards captures already queued.`);
    }
    if (capture.unusedDefaultWorkspaceId) {
      const move = brainmcpCommand(`capture enable --workspace ${capture.unusedDefaultWorkspaceId}${prefs?.consent.includePrompts ? ' --include-prompts' : ''}`);
      parts.push(`This sign-in's default workspace is ${capture.unusedDefaultWorkspaceId}; to move capture there, run \`${move}\`, which also discards captures already queued.`);
    }
    if (capture.queued > 0) parts.push(`${queued(capture.queued)} moved to this sign-in; the next lifecycle hook sends them.`);
    if (capture.queuedManual) {
      parts.push(`${capture.queuedManual} queued manual capture${capture.queuedManual === 1 ? ' waits' : 's wait'} for \`${brainmcpCommand('capture now')}\`.`);
    }
    if (capture.unsendable) {
      parts.push(`${queued(capture.unsendable)} ${capture.unsendable === 1 ? 'is' : 'are'} not covered by the current capture consent and will not be sent.`);
    }
    return parts.join(' ');
  }
  const reason = CAPTURE_RESET_REASONS[capture.resetReason];
  const cancelled = capture.cancelled > 0
    ? `${queued(capture.cancelled)} from before this sign-in ${capture.cancelled === 1 ? 'was' : 'were'} cancelled and will not be sent.`
    : '';
  if (capture.state === 'on') {
    return `Digest capture is on${where}. It was reset first because ${reason}${cancelled ? `: ${cancelled}` : '.'}`;
  }
  const turnOn = brainmcpCommand(credentials.scopes?.includes('digests:write') ? 'capture enable' : 'login --capture-digests --force');
  return [`Digest capture is now off for this account because ${reason}.`, cancelled, `To turn it back on, run \`${turnOn}\`.`]
    .filter(Boolean).join(' ');
}

export async function login(options: LoginCommandOptions = {}): Promise<void> {
  const output = options.output ?? console.log;
  const errorOutput = options.errorOutput ?? console.error;
  if (options.storeServiceToken && !options.serviceTokenStdin) {
    throw new Error('--store-service-token is valid only with --service-token-stdin.');
  }
  const { store } = options.serviceTokenStdin && !options.storeServiceToken
    ? { store: options.store ?? new MemoryCredentialStore() }
    : await resolveStore(options.store, options.allowFileCredentials, options.runtimeHome, options.allowFileCredentials);
  const resolveTargetStore = options.store
    ? undefined
    : async () => (await resolveStore(undefined, options.allowFileCredentials, options.runtimeHome, options.allowFileCredentials)).store;
  const oauthClient = options.oauthClient ?? new OAuthClient();

  if (options.serviceTokenStdin) {
    if (options.captureDigests) {
      throw new Error('Service-token login cannot be mixed with --capture-digests.');
    }
    const token = (await (options.readServiceToken ?? readStdinServiceToken)()).trim();
    if (!token) {
      throw new Error('No service token received on stdin.');
    }
    if (Buffer.byteLength(token, 'utf8') > MAX_SERVICE_TOKEN_STDIN_BYTES) {
      throw new Error(`Service token input exceeds ${MAX_SERVICE_TOKEN_STDIN_BYTES} bytes.`);
    }
    if (options.storeServiceToken) {
      await commitCompanionCredentials({ home: companionRuntimeHome(options), store, resolveTargetStore, force: options.force, credentials: {
        version: 1,
        authType: 'service',
        serviceToken: token,
        userId: SERVICE_ACCOUNT_ID,
        updatedAt: new Date().toISOString(),
      } });
    } else {
      process.env.BRAINMCP_SERVICE_TOKEN = token;
    }
    const envelope: CliLoginResponse = {
      status: 'authenticated',
      authType: 'service',
      clientId: 'service-token',
      scopes: [],
    };
    if (options.storeServiceToken) warnOnHookRuntimeDrift(companionRuntimeHome(options), options.json ? errorOutput : output);
    if (options.json) {
      output(JSON.stringify(envelope, null, 2));
    } else {
      output(
        options.storeServiceToken
          ? '✓ Service token stored locally. This credential cannot call /orient or enable lifecycle capture.'
          : '✓ Service token accepted for this process only. It was not written to disk.'
      );
    }
    return;
  }

  const existing = await store.get();
  // `login --capture-digests` on a sign-in that lacks digests:write is the
  // documented way to add capture, so it re-authorizes for the added scope
  // instead of demanding --force (through 0.1.38 it refused).
  const addsDigestScope = Boolean(options.captureDigests && existing?.authType === 'oauth' &&
    !existing.scopes?.includes('digests:write'));
  if (existing && !options.force && !existing.reauthRequired && !addsDigestScope) {
    throw new Error(!options.captureDigests
      ? 'Already authenticated. Pass --force to replace the stored companion credentials.'
      : existing.authType === 'service'
        // A service token has no OAuth scopes and can never capture digests.
        ? `Signed in with a stored service token, which cannot capture digests. Pass --force (\`${brainmcpCommand('login --capture-digests --force')}\`) to replace it with an interactive sign-in that includes digest capture (digests:write).`
        : `Already authenticated with digest capture (digests:write). Run \`${brainmcpCommand('capture enable')}\` to turn capture on, or pass --force (\`${brainmcpCommand('login --capture-digests --force')}\`) to sign in again.`);
  }
  const force = options.force || addsDigestScope;
  // A plain re-login (the hooks and `doctor` ask for one after a rejected
  // grant) of a sign-in that carried digest capture while capture is on asks
  // for the scope again: a grant without it cannot keep capture, and the
  // sign-in would turn it off and cancel the queued captures. A stored sign-in
  // that cannot be read, or was read without its other half, does not say what
  // it carried, so the selected account's capture decides.
  const previousHome = companionRuntimeHome(options);
  const keepsDigestScope = !options.captureDigests && captureOnInCurrentAccount(previousHome) && (existing
    ? existing.authType === 'oauth' && (!existing.scopes || existing.scopes.includes('digests:write'))
    : Boolean(getCurrentAccountId(previousHome!)));
  // Read before the sign-in selects its own account.
  const previousAccount = keepsDigestScope ? getCurrentAccountId(previousHome!) : null;

  const scopes: string[] = [...BRAINMCP_CLI_DEFAULT_SCOPES];
  if (options.captureDigests || keepsDigestScope) {
    scopes.push('digests:write');
  }

  const pkce = generatePkce();
  // Discovery first: the callback checks the response's `iss` against the
  // discovered issuer (RFC 9207).
  const endpoints = await oauthClient.discoverEndpoints();
  const callbackServer = await startCallbackServer({
    expectedIssuer: endpoints.issuer,
    expectedState: pkce.state,
    timeoutMs: 300_000,
  });

  try {
    const authUrl = oauthClient.buildAuthorizationUrl({
      authorizationEndpoint: endpoints.authorizationEndpoint,
      redirectUri: callbackServer.redirectUri,
      pkce,
      scopes,
    });

    const humanOutput = options.json ? errorOutput : output;
    if (addsDigestScope) {
      humanOutput('You are signed in without digest capture; re-authorizing to add the digests:write scope. Your current sign-in stays until the new one completes.');
    }
    if (options.captureDigests) {
      humanOutput(CAPTURE_DISCLOSURE);
    }
    if (keepsDigestScope) {
      humanOutput(`Digest capture is on for this account, so this sign-in also asks for digest capture (digests:write). Signing in as the same account keeps capture on and its queued captures; another account starts with capture off. To sign in without capture, run \`${brainmcpCommand('capture disable')}\` first.`);
    }
    humanOutput('Opening browser to authenticate with BrainMCP:');
    humanOutput(`  ${authUrl}`);
    humanOutput('If the browser did not open automatically, copy and paste the URL above into your browser.\n');

    const opener = options.openBrowser ?? defaultOpenBrowser;
    if (opener) {
      await opener(authUrl).catch(() => false);
    }

    const callbackResult = await callbackServer.waitForCallback();
    if (callbackResult.error) {
      throw new Error(`Authentication rejected by provider: ${callbackResult.errorDescription || callbackResult.error}`);
    }

    if (!callbackResult.code) {
      throw new Error('No authorization code received from callback.');
    }

    const tokenResponse = await oauthClient.exchangeCodeForTokens({
      tokenEndpoint: endpoints.tokenEndpoint,
      code: callbackResult.code,
      redirectUri: callbackServer.redirectUri,
      codeVerifier: pkce.verifier,
    });

    // A failure after the exchange (listing, identity checks, the workspace
    // grant, the commit) would otherwise leave the new grant live on the server
    // with nothing holding it.
    const { credentialsRecord, grantedScopes, home, replaced, capture } = await revokeIssuedGrantOnFailure({
      oauthClient, revocationEndpoint: endpoints.revocationEndpoint, store, tokenResponse,
    }, async () => {
      const now = new Date();
      const expiresAt = tokenResponse.expires_in
        ? new Date(now.getTime() + tokenResponse.expires_in * 1000).toISOString()
        : undefined;

      const grantedScopes = grantedCliScopes(
        scopes,
        typeof tokenResponse.scope === 'string' ? tokenResponse.scope : undefined
      );

      const credentialsRecord: StoredCredentials = {
        version: 1,
        authType: 'oauth',
        accessToken: tokenResponse.access_token,
        refreshToken: tokenResponse.refresh_token,
        expiresAt,
        clientId: oauthClient.clientId,
        scopes: grantedScopes,
        tokenEndpoint: endpoints.tokenEndpoint,
        updatedAt: now.toISOString(),
      };

      const home = companionRuntimeHome(options);
      const apiClient = options.apiClient ?? new ApiClient({ store, oauthClient });
      const listed = await listWorkspacesAfterOAuth(apiClient, tokenResponse.access_token);
      if (listed.account?.clientId !== BRAINMCP_CLI_CLIENT_ID) {
        throw new Error('The issued OAuth token is not bound to the BrainMCP CLI client.');
      }
      if (!listed.account?.authorizationId) {
        throw new Error('The OAuth server did not return the companion authorization identity.');
      }
      if (!listed.account?.userId?.trim()) {
        throw new Error('The OAuth server did not return the companion account identity.');
      }
      const grant = resolveCompanionWorkspaceGrant(listed);
      credentialsRecord.workspaces = grant.workspaces;
      credentialsRecord.defaultWorkspaceId = grant.defaultWorkspaceId;
      credentialsRecord.userId = listed.account.userId.trim();
      credentialsRecord.authorizationId = listed.account.authorizationId;
      credentialsRecord.provenance = listed.account.provenance;
      if (listed.account.scopes) {
        credentialsRecord.scopes = grantedCliScopes(scopes, listed.account.scopes.join(' '));
      }
      const { replaced, capture } = await commitCompanionCredentials({ home, store, resolveTargetStore, credentials: credentialsRecord, force,
        captureWorkspaceId: options.captureDigests && credentialsRecord.scopes?.includes('digests:write')
          ? credentialsRecord.defaultWorkspaceId ?? undefined : undefined });
      return { credentialsRecord, grantedScopes, home, replaced, capture };
    });
    const replacedGrant = await revokeReplacedCompanionGrant({ oauthClient, revocationEndpoint: endpoints.revocationEndpoint,
      replaced, credentials: credentialsRecord });

    const responseEnvelope: CliLoginResponse = {
      status: 'authenticated',
      authType: 'oauth',
      clientId: oauthClient.clientId,
      scopes: credentialsRecord.scopes ?? grantedScopes,
      workspaces: credentialsRecord.workspaces ?? [],
      defaultWorkspaceId: credentialsRecord.defaultWorkspaceId ?? null,
      provenance: credentialsRecord.provenance,
      ...(capture ? { capture } : {}),
    };

    if (options.json) {
      output(JSON.stringify(responseEnvelope, null, 2));
    } else {
      output(`✓ Successfully authenticated with BrainMCP!`);
      output(`  Client: ${oauthClient.clientId}`);
      output(`  Scopes: ${responseEnvelope.scopes.join(', ')}`);
      output('  This companion grant is for CLI hooks and orientation only.');
      output('  Host agents still need their own MCP OAuth (for Cursor: Customize → brain → Sign In).');
    }
    const captureMessage = capture && home ? loginCaptureMessage(capture, credentialsRecord, readPreferencesQuietly(home)) : undefined;
    if (captureMessage) humanOutput(captureMessage);
    // The scope was asked for before the browser showed who would sign in.
    if (previousAccount && previousAccount !== sanitizeAccountId(credentialsRecord.userId!) &&
        capture?.state === 'off' && credentialsRecord.scopes?.includes('digests:write')) {
      humanOutput(`This account was also granted digest upload (digests:write), which was asked for because capture was on for the account signed in before. Capture is off for this account; to sign in without that permission, run \`${brainmcpCommand('login --force')}\`.`);
    }
    if (replacedGrant === 'failed') {
      humanOutput('Note: the server did not confirm revoking the sign-in this one replaced; it expires on its own, or revoke it from the dashboard.');
    }
    warnOnHookRuntimeDrift(home, humanOutput);
  } finally {
    await callbackServer.close().catch(() => {});
  }
}

export async function logout(options: LogoutCommandOptions = {}): Promise<void> {
  const output = options.output ?? console.log;
  const { store } = await resolveStore(options.store, true, options.runtimeHome);
  const oauthClient = options.oauthClient ?? new OAuthClient();
  const home = companionRuntimeHome(options);
  const accountId = home ? getCurrentAccountId(home) : null;
  const stateDir = home ? resolveStateDir(home) : null;

  const withAccountSwitchLock = async <T>(fn: () => Promise<T>): Promise<T> =>
    home ? withSessionLock('account-switch', fn, { baseDir: path.join(home, 'shared') }) : fn();

  const current = await store.get();
  if (!current) {
    // An earlier logout removed the marker but the OS vault refused to delete
    // its copy (CredentialClearError): finish it, along with the local reset
    // that logout skipped. A vault that still refuses throws the same error.
    // Serialize with login via account-switch and recheck latest under refresh lock
    // so a concurrent sign-in is never wiped by a stale !current observation.
    const finished = await withAccountSwitchLock(async () => {
      const outcome = await store.withRefreshLock(async (latest) => {
        if (latest) return { empty: false, cleared: false };
        return { empty: true, cleared: Boolean(await store.retryPendingClear?.()) };
      });
      if (!outcome.empty) return false;
      if (outcome.cleared && stateDir) await resetCompanionLocalState(stateDir);
      if (home && accountId) await cleanupNativeRules({ brainHome: home, accountId, clearCache: true,
        afterCleanup: () => { if (getCurrentAccountId(home) === accountId) clearCurrentAccount(home); } });
      return outcome.cleared;
    });
    const res: CliLogoutResponse = {
      status: 'logged_out',
      clearedCredentials: finished,
    };
    if (options.json) {
      output(JSON.stringify(res, null, 2));
    } else {
      output(finished
        ? '✓ Finished the earlier logout: removed the sign-in the OS credential vault had kept.'
        : 'Not currently logged in.');
    }
    return;
  }

  let revokedOnServer = false;
  let warning: string | undefined;

  if (current.authType === 'oauth' && (current.refreshToken || current.accessToken)) {
    try {
      const endpoints = await oauthClient.discoverEndpoints();
      revokedOnServer = await oauthClient.revokeToken({
        revocationEndpoint: endpoints.revocationEndpoint,
        token: (current.refreshToken || current.accessToken)!,
      });
      if (!revokedOnServer) {
        warning = 'Server token revocation returned a non-200 response; local credentials cleared.';
      }
    } catch {
      warning = 'Network error during server token revocation; local credentials cleared.';
    }
  }

  // Acquire account-switch before touching local state (same outer lock as login),
  // and release credentials.lock before capture-queue/native-rules cleanup so
  // logout cannot AB-BA deadlock with login or background capture flushes.
  const clearedCredentials = await withAccountSwitchLock(async () => {
    const cleared = await store.withRefreshLock(async (latest) => {
      if (!latest || latest.userId !== current.userId || latest.authorizationId !== current.authorizationId || latest.authType !== current.authType) return false;
      // A vault that refuses the delete throws CredentialClearError: the local
      // marker is gone (nothing reads the grant), the account stays selected so
      // the next `brainmcp logout` finds and retries the pending delete.
      await store.clear();
      return true;
    });
    if (!cleared) return false;
    if (stateDir) await resetCompanionLocalState(stateDir);
    if (home && accountId) await cleanupNativeRules({ brainHome: home, accountId, clearCache: true,
      afterCleanup: () => { if (getCurrentAccountId(home) === accountId) clearCurrentAccount(home); } });
    return true;
  });
  if (!clearedCredentials) warning = 'The active credentials changed during logout and were preserved.';

  const responseEnvelope: CliLogoutResponse = {
    status: 'logged_out',
    authType: current.authType,
    clearedCredentials,
    revokedOnServer,
    warning,
  };

  if (options.json) {
    output(JSON.stringify(responseEnvelope, null, 2));
  } else {
    output(clearedCredentials ? '✓ Successfully logged out from BrainMCP. Local credentials removed.' : 'The previous authorization was logged out; the new active credentials were preserved.');
    if (warning) {
      output(`  Note: ${warning}`);
    }
  }
}

export async function whoami(options: WhoamiCommandOptions = {}): Promise<CliWhoamiResponse> {
  const output = options.output ?? console.log;
  const { store, backend } = await resolveStore(options.store, true, options.runtimeHome);
  const apiClient = options.apiClient ?? new ApiClient({ store });

  const creds = await apiClient.getEffectiveCredentials();
  if (!creds) {
    const unauth: CliWhoamiResponse = {
      status: 'unauthenticated',
    };
    if (options.json) {
      output(JSON.stringify(unauth, null, 2));
    } else {
      output(`Not logged in. Run \`${brainmcpCommand('login')}\` to authenticate.`);
    }
    return unauth;
  }

  let prefs: ReturnType<typeof readPreferences> = null;
  try {
    prefs = readPreferences(options.runtimeHome ?? process.env.BRAINMCP_HOME ?? process.env.BRAIN_HOME);
  } catch {
    prefs = null;
  }
  const reauthRequired = creds.authType === 'oauth' && Boolean(creds.reauthRequired);
  const responseEnvelope: CliWhoamiResponse = {
    status: reauthRequired ? 'reauth_required' : 'authenticated',
    authType: creds.authType,
    userId: creds.userId ?? (creds.authType === 'service' ? SERVICE_ACCOUNT_ID : undefined),
    clientId: creds.clientId ?? (creds.authType === 'service' ? 'service-token' : BRAINMCP_CLI_CLIENT_ID),
    authorizationId: creds.authorizationId,
    workspaces: creds.workspaces ?? [],
    defaultWorkspaceId: creds.defaultWorkspaceId ?? null,
    scopes: creds.scopes ?? [],
    provenance: creds.provenance,
    storageBackend: creds.authType === 'service' && creds.serviceToken === process.env.BRAINMCP_SERVICE_TOKEN ? 'env' : backend,
    expiresAt: creds.expiresAt,
    captureEnabled: Boolean(prefs?.consent.captureEnabled),
  };

  if (options.json) {
    // Ensure no token is echoed
    output(JSON.stringify(responseEnvelope, null, 2));
  } else {
    output(reauthRequired
      ? creds.reauthRequired?.reason === 'credentials_incomplete'
        ? `Status: Stored sign-in is incomplete (${creds.reauthRequired.detail}). Run \`${brainmcpCommand('login')}\` to sign in again.`
        : `Status: Sign-in expired or revoked. Run \`${brainmcpCommand('login')}\` to sign in again.`
      : `Status: Authenticated (${creds.authType})`);
    if (responseEnvelope.clientId) {
      output(`Client: ${responseEnvelope.clientId}`);
    }
    if (responseEnvelope.workspaces && responseEnvelope.workspaces.length > 0) {
      output(`Authorized Workspaces: ${responseEnvelope.workspaces.join(', ')}`);
      if (responseEnvelope.defaultWorkspaceId) {
        output(`Default Workspace: ${responseEnvelope.defaultWorkspaceId}`);
      }
    }
    if (responseEnvelope.scopes && responseEnvelope.scopes.length > 0) {
      output(`Scopes: ${responseEnvelope.scopes.join(', ')}`);
    }
    if (responseEnvelope.storageBackend) {
      output(`Storage: ${responseEnvelope.storageBackend}`);
    }
    if (responseEnvelope.expiresAt) {
      output(`Expires: ${responseEnvelope.expiresAt}`);
    }
    output(`Capture: ${captureConsentOutdated(prefs)
      ? `paused (the capture policy changed; run \`${captureReconsentCommand(prefs)}\` to accept it)`
      : responseEnvelope.captureEnabled ? 'enabled' : 'disabled'}`);
    if (responseEnvelope.provenance) {
      output(`Consent Mode: ${responseEnvelope.provenance.consentMode} (${responseEnvelope.provenance.workspaceSelection})`);
    }
  }
  return responseEnvelope;
}
