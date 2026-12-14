import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { ApiClient } from '../lib/api-client.js';
import { MemoryCredentialStore, VaultCredentialStore, FileCredentialStore } from '../lib/credentials.js';
import { MemorySecretVault, vaultAccountKey, LEGACY_VAULT_ACCOUNT, VaultValueTooLargeError } from '../lib/vault.js';
import { captureNow } from '../commands/capture.js';
import { commitCompanionCredentials } from '../commands/auth.js';
import { CLI_EXIT_CODES } from '../lib/cli-contracts.js';
import { enableCapture } from './capture.js';
import { enqueueCaptureItem, listQueueItems } from './queue.js';
import { readCaptureStatus } from './flush.js';
import { recordSessionEvent } from './session.js';
import { claimThrottledPrune, previewCapturePurge, purgeCaptureLocalState } from './retention.js';
import {
  activateAccount,
  getAccountStateDir,
  getCurrentAccountId,
  migrateLegacyFlatState,
  readPreferences,
  resolveStateDir,
  switchCurrentAccount,
  writeAtomic0600,
  writePreferences,
} from './storage.js';

describe('Physical per-account local-state namespaces (AHI-02F, AHI-054)', () => {
  const homes: string[] = [];

  function tempHome(): string {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-account-home-'));
    fs.chmodSync(home, 0o700);
    homes.push(home);
    return home;
  }

  afterEach(() => {
    while (homes.length > 0) {
      const home = homes.pop();
      if (home) fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('keeps queue, sessions, preferences, and orient cache in separate account directories', async () => {
    const home = tempHome();
    switchCurrentAccount(home, 'account-a');
    enableCapture({
      baseDir: home,
      workspaceId: '11111111-1111-4111-8111-111111111111',
    });
    enqueueCaptureItem(
      {
        digestId: 'digest-account-a',
        workspaceId: '11111111-1111-4111-8111-111111111111',
        captureTrigger: 'session_end',
        policyVersion: '2026-10-18.capture-v2',
        digestText: '{"summary":"account-a-only"}',
        authorizationId: 'auth-a',
        consentRevision: 1,
      },
      home
    );
    await recordSessionEvent({
      baseDir: home,
      sessionKey: 'session-a',
      isMeaningful: true,
      persistPrompts: true,
      prompt: 'secret prompt for account A',
      assistantSummary: 'Account A summary',
    });
    // Account-scoped cache files (e.g. legacy orient-*.json) never leak across accounts.
    const cacheDirA = path.join(resolveStateDir(home), 'cache');
    fs.mkdirSync(cacheDirA, { recursive: true });
    fs.writeFileSync(path.join(cacheDirA, 'orient-a.json'), JSON.stringify({ context: 'context-a' }));

    switchCurrentAccount(home, 'account-b');
    assert.equal(listQueueItems(home).length, 0);
    assert.equal(readPreferences(home)?.consent.captureEnabled, undefined);
    assert.equal(fs.existsSync(path.join(resolveStateDir(home), 'cache', 'orient-a.json')), false);

    enableCapture({
      baseDir: home,
      workspaceId: '22222222-2222-4222-8222-222222222222',
    });
    const store = new MemoryCredentialStore();
    await store.set({
      version: 1,
      authType: 'oauth',
      accessToken: 'b',
      authorizationId: 'auth-b',
      userId: 'account-b',
      scopes: ['graph:read', 'digests:write'],
      workspaces: ['22222222-2222-4222-8222-222222222222'],
      defaultWorkspaceId: '22222222-2222-4222-8222-222222222222',
      updatedAt: new Date().toISOString(),
    });
    const captured = await captureNow({
      baseDir: home,
      apiClient: new ApiClient({ store }),
      dryRun: true,
    });
    assert.equal(captured.exitCode, CLI_EXIT_CODES.CONFIGURATION_ERROR);
    assert.match(String((captured.data as { message?: string }).message), /No local session ledger/);
    assert.doesNotMatch(JSON.stringify(captured.data), /secret prompt for account A|Account A summary/);

    const accountA = getAccountStateDir(home, 'account-a');
    assert.equal(fs.existsSync(path.join(accountA, 'queue', 'digest-account-a.json')), true);
    assert.equal(fs.existsSync(path.join(accountA, 'sessions', 'session-a.json')), true);
    assert.equal(readPreferences(accountA)?.consent.captureEnabled, true);
    assert.equal(getCurrentAccountId(home), 'account-b');
  });

  it('migrates a flat ~/.brainmcp layout into the destination account namespace', () => {
    const home = tempHome();
    writePreferences(
      {
        version: 1,
        consent: {
          captureEnabled: true,
          includePrompts: false,
          policyVersion: '2026-10-18.capture-v2',
          revision: 1,
        },
      },
      home
    );
    enqueueCaptureItem(
      {
        digestId: 'legacy-item',
        workspaceId: 'ws-legacy',
        captureTrigger: 'manual',
        policyVersion: '2026-10-18.capture-v2',
        digestText: 'legacy',
      },
      home
    );
    assert.equal(fs.existsSync(path.join(home, 'preferences.json')), true);
    writeAtomic0600(path.join(home, 'capture-status.json'), JSON.stringify({ version: 1, lastSuccessfulDeliveryAt: '2026-10-01T00:00:00.000Z' }));

    const migrated = migrateLegacyFlatState(home, 'account-migrated');
    activateAccount(home, 'account-migrated');
    assert.ok(migrated.includes('preferences.json'));
    assert.ok(migrated.includes('queue'));
    assert.ok(migrated.includes('capture-status.json'));
    assert.equal(readCaptureStatus(home)?.lastSuccessfulDeliveryAt, '2026-10-01T00:00:00.000Z');
    assert.equal(fs.existsSync(path.join(home, 'preferences.json')), false);
    assert.equal(readPreferences(home)?.consent.captureEnabled, true);
    assert.equal(listQueueItems(home)[0]?.digestId, 'legacy-item');
    assert.equal(resolveStateDir(home), getAccountStateDir(home, 'account-migrated'));
  });

  it('purges only the current account namespace', () => {
    const home = tempHome();
    switchCurrentAccount(home, 'account-a');
    enqueueCaptureItem(
      {
        digestId: 'keep-me',
        workspaceId: 'ws-a',
        captureTrigger: 'manual',
        policyVersion: '2026-10-18.capture-v2',
        digestText: 'a',
      },
      home
    );
    switchCurrentAccount(home, 'account-b');
    enqueueCaptureItem(
      {
        digestId: 'drop-me',
        workspaceId: 'ws-b',
        captureTrigger: 'manual',
        policyVersion: '2026-10-18.capture-v2',
        digestText: 'b',
      },
      home
    );
    const preview = previewCapturePurge(home);
    assert.equal(preview.queueItems, 1);
    purgeCaptureLocalState(home);
    assert.equal(listQueueItems(home).length, 0);
    assert.equal(
      fs.existsSync(path.join(getAccountStateDir(home, 'account-a'), 'queue', 'keep-me.json')),
      true
    );
  });

  it('stores vault secrets under a per-account key and leaves the other account untouched', async () => {
    const home = tempHome();
    const vault = new MemorySecretVault();
    const lockStore = new FileCredentialStore({ baseDir: home });
    const store = new VaultCredentialStore(vault, lockStore, home);

    switchCurrentAccount(home, 'account-a');
    await store.set({
      version: 1,
      authType: 'oauth',
      accessToken: 'token-a',
      userId: 'account-a',
      updatedAt: new Date().toISOString(),
    });
    switchCurrentAccount(home, 'account-b');
    await store.set({
      version: 1,
      authType: 'oauth',
      accessToken: 'token-b',
      userId: 'account-b',
      updatedAt: new Date().toISOString(),
    });

    assert.equal((await store.get())?.accessToken, 'token-b');
    switchCurrentAccount(home, 'account-a');
    assert.equal((await store.get())?.accessToken, 'token-a');
    assert.ok(await vault.getSecret(vaultAccountKey('account-a')));
    assert.ok(await vault.getSecret(vaultAccountKey('account-b')));
    assert.equal(await vault.getSecret(LEGACY_VAULT_ACCOUNT), null);
    assert.equal(fs.existsSync(path.join(home, 'credentials.json')), false);
  });

  it('adopts a legacy vault oauth item into the current account key', async () => {
    const home = tempHome();
    const vault = new MemorySecretVault();
    await vault.setSecret(
      JSON.stringify({
        version: 1,
        authType: 'oauth',
        accessToken: 'legacy-token',
        updatedAt: new Date().toISOString(),
      }),
      LEGACY_VAULT_ACCOUNT
    );
    const store = new VaultCredentialStore(vault, new FileCredentialStore({ baseDir: home }), home);
    switchCurrentAccount(home, 'account-migrated');
    await store.adoptLegacySecret();
    assert.equal((await store.get())?.accessToken, 'legacy-token');
    assert.equal(await vault.getSecret(LEGACY_VAULT_ACCOUNT), null);
  });

  it('keeps a legacy vault sign-in readable when re-login fails and replaces it on retry', async () => {
    const home = tempHome();
    const vault = new MemorySecretVault();
    const store = new VaultCredentialStore(vault, new FileCredentialStore({ baseDir: home }), home);
    const previous = { version: 1, authType: 'oauth', userId: 'legacy-account', accessToken: 'old', updatedAt: new Date().toISOString() } as const;
    await store.set(previous);
    const input = { home, store, force: true, credentials: { ...previous, accessToken: 'replacement' } };
    await assert.rejects(commitCompanionCredentials({
      ...input, resolveTargetStore: async () => { throw new Error('vault unavailable'); },
    }), /vault unavailable/);
    assert.equal(getCurrentAccountId(home), previous.userId);
    assert.deepEqual(await store.get(), previous);
    assert.equal(await vault.getSecret(LEGACY_VAULT_ACCOUNT), null);
    assert.deepEqual((await commitCompanionCredentials(input)).replaced, previous);
    assert.equal((await store.get())?.accessToken, 'replacement');
  });

  it('adopts a whole legacy credential as a split record if it exceeds the namespaced vault limit', async () => {
    class SizeLimitedVault extends MemorySecretVault {
      override async setSecret(value: string, key = LEGACY_VAULT_ACCOUNT): Promise<void> {
        if (key !== LEGACY_VAULT_ACCOUNT && Buffer.byteLength(value) > 400) throw new VaultValueTooLargeError();
        await super.setSecret(value, key);
      }
    }
    const home = tempHome();
    const vault = new SizeLimitedVault();
    const store = new VaultCredentialStore(vault, new FileCredentialStore({ baseDir: home }), home);
    const previous = { version: 1, authType: 'oauth', userId: 'legacy-large', accessToken: 'old',
      workspaces: Array.from({ length: 40 }, (_, i) => `workspace-${i}`), updatedAt: new Date().toISOString() } as const;
    await store.set(previous);
    assert.ok(Buffer.byteLength((await vault.getSecret(LEGACY_VAULT_ACCOUNT))!) > 400);
    await assert.rejects(commitCompanionCredentials({
      home, store, force: true, credentials: { ...previous, accessToken: 'replacement' },
      resolveTargetStore: async () => { throw new Error('sign-in interrupted'); },
    }), /sign-in interrupted/);
    assert.deepEqual(await store.get(), previous);
    assert.equal(await vault.getSecret(LEGACY_VAULT_ACCOUNT), null);
    const markerPath = path.join(getAccountStateDir(home, previous.userId), 'credentials.backend.json');
    assert.equal(JSON.parse(fs.readFileSync(markerPath, 'utf8')).layout, 'split');
  });

  it('repairs unreadable regular retention stamps so subsequent hooks stay throttled', () => {
    const home = tempHome();
    const stamp = path.join(home, 'retention-last-run.json');
    writeAtomic0600(stamp, '{');
    assert.equal(claimThrottledPrune(home, 100), true);
    assert.equal(claimThrottledPrune(home, 101), false);
    if (process.platform !== 'win32') {
      fs.chmodSync(stamp, 0o644);
      assert.equal(claimThrottledPrune(home, 102), true);
      assert.equal(claimThrottledPrune(home, 103), false);
      assert.equal(fs.statSync(stamp).mode & 0o777, 0o600);
    }
  });
});
