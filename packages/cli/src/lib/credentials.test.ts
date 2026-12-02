import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, beforeEach, afterEach } from 'node:test';
import {
  FileCredentialStore,
  createDefaultCredentialStore,
  VaultCredentialStore,
  VaultWithFileFallbackStore,
  describeCredentialsError,
  FILE_CREDENTIALS_ACK_FILENAME,
  InvalidCredentialsError,
  parseStoredCredentials,
  validateStoredCredentials,
  type StoredCredentials,
} from './credentials.js';
import { CREDENTIALS_SCHEMA_VERSION } from './cli-contracts.js';
import { MACOS_SECURITY_MAX_LINE_BYTES, macosSecurityAddLine, MemorySecretVault, UnavailableSecretVault, VaultValueTooLargeError } from './vault.js';
import { checkCredentialHealth } from '../runtime/doctor-checks.js';

describe('Credential Storage and Refresh Locking (AHI-035, AHI-036, AHI-037)', () => {
  let tempDir: string;
  let store: FileCredentialStore;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'brainmcp-cred-test-'));
    // Ensure base directory has 0700 mode
    chmodSync(tempDir, 0o700);
    store = new FileCredentialStore({ baseDir: tempDir });
  });

  afterEach(() => {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  it('stores and retrieves valid credentials with atomic write', async () => {
    const creds: StoredCredentials = {
      version: 1,
      authType: 'oauth',
      accessToken: 'access-123',
      refreshToken: 'refresh-456',
      clientId: 'brainmcp-cli',
      workspaces: ['ws-1', 'ws-2'],
      defaultWorkspaceId: 'ws-1',
      scopes: ['graph:read', 'offline_access'],
      updatedAt: new Date().toISOString(),
    };

    await store.set(creds);
    const retrieved = await store.get();
    assert.deepEqual(retrieved, creds);
  });

  it('rejects directory if it is a symbolic link', async () => {
    const realDir = join(tempDir, 'real');
    mkdirSync(realDir, { mode: 0o700 });
    const symlinkDir = join(tempDir, 'symlink-dir');
    symlinkSync(realDir, symlinkDir);

    const symlinkStore = new FileCredentialStore({ baseDir: symlinkDir });
    await assert.rejects(async () => {
      await symlinkStore.set({
        version: 1,
        authType: 'oauth',
        updatedAt: new Date().toISOString(),
      });
    }, /is a symbolic link/);
  });

  it('rejects file if it is a symbolic link', async () => {
    const realFile = join(tempDir, 'target.json');
    writeFileSync(realFile, '{}', { mode: 0o600 });
    const symlinkFile = join(tempDir, 'credentials.json');
    symlinkSync(realFile, symlinkFile);

    await assert.rejects(async () => {
      await store.get();
    }, /is a symbolic link/);
  });

  if (process.platform !== 'win32') {
    it('rejects file with world-readable permissions (not 0600)', async () => {
      const creds: StoredCredentials = {
        version: 1,
        authType: 'oauth',
        updatedAt: new Date().toISOString(),
      };
      await store.set(creds);

      // Make file world-readable (0644)
      const credFile = join(tempDir, 'credentials.json');
      chmodSync(credFile, 0o644);

      await assert.rejects(async () => {
        await store.get();
      }, /Insecure permissions/);
    });
  }

  it('clears stored credentials', async () => {
    await store.set({
      version: 1,
      authType: 'oauth',
      updatedAt: new Date().toISOString(),
    });
    assert.ok(await store.get());

    await store.clear();
    assert.equal(await store.get(), null);
  });

  it('serializes concurrent operations with refresh lock', async () => {
    let executionOrder: number[] = [];

    const p1 = store.withRefreshLock(async () => {
      await new Promise((r) => setTimeout(r, 50));
      executionOrder.push(1);
      return 1;
    });

    const p2 = store.withRefreshLock(async () => {
      executionOrder.push(2);
      return 2;
    });

    const results = await Promise.all([p1, p2]);
    assert.deepEqual(results, [1, 2]);
    assert.deepEqual(executionOrder, [1, 2]);
  });
});

describe('OS vault credential store (AHI-D06)', () => {
  it('uses an injected vault and never falls back silently', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'brainmcp-vault-test-'));
    chmodSync(tempDir, 0o700);
    try {
      const vault = new MemorySecretVault();
      const { store, backend } = await createDefaultCredentialStore({
        baseDir: tempDir,
        vault,
      });
      assert.equal(backend, 'os_vault');
      await store.set({
        version: 1,
        authType: 'oauth',
        accessToken: 'vault-token',
        updatedAt: new Date().toISOString(),
      });
      const loaded = await store.get();
      assert.equal(loaded?.accessToken, 'vault-token');
      assert.equal(existsSync(join(tempDir, 'credentials.json')), false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('requires explicit acknowledgement when the vault is unavailable', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'brainmcp-vault-missing-'));
    chmodSync(tempDir, 0o700);
    try {
      await assert.rejects(
        () =>
          createDefaultCredentialStore({
            baseDir: tempDir,
            vault: new UnavailableSecretVault(),
          }),
        /OS credential vault is unavailable/
      );
      const { backend } = await createDefaultCredentialStore({
        baseDir: tempDir,
        vault: new UnavailableSecretVault(),
        allowFileCredentials: true,
        persistFileAcknowledgement: true,
        warn: () => undefined,
      });
      assert.equal(backend, 'file');
      assert.ok(existsSync(join(tempDir, FILE_CREDENTIALS_ACK_FILENAME)));
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('StoredCredentials validation (single credentials schema)', () => {
  const FAKE_TOKEN = 'brain_fake_secret_token_value_123';
  const updatedAt = '2026-10-04T00:00:00.000Z';

  it('accepts the records login writes for OAuth and service tokens', () => {
    const oauth: StoredCredentials = {
      version: CREDENTIALS_SCHEMA_VERSION,
      authType: 'oauth',
      accessToken: 'access-123',
      refreshToken: 'refresh-456',
      clientId: 'brainmcp-cli',
      userId: 'user-1',
      authorizationId: 'auth-1',
      scopes: ['graph:read', 'offline_access'],
      workspaces: ['ws-1'],
      defaultWorkspaceId: null,
      refreshLease: { leaseHolder: 'pid-1', expiresAt: updatedAt, revision: 1 },
      updatedAt,
    };
    assert.deepEqual(validateStoredCredentials(oauth), oauth);
    assert.deepEqual(parseStoredCredentials(JSON.stringify(oauth)), oauth);
    // A rotated grant may briefly hold only its refresh token.
    assert.equal(validateStoredCredentials({ ...oauth, accessToken: undefined }).authType, 'oauth');

    const service: StoredCredentials = { version: 1, authType: 'service', serviceToken: 'sec_test', userId: 'service', updatedAt };
    assert.deepEqual(validateStoredCredentials(service), service);
  });

  it('rejects the old duplicate schema shape and unusable records without echoing values', () => {
    for (const [record, reason] of [
      [null, /JSON object/],
      [[], /JSON object/],
      [{ version: 2, authType: 'oauth', accessToken: FAKE_TOKEN, updatedAt }, /schema version 2/],
      [{ version: '1', authType: 'oauth', accessToken: FAKE_TOKEN, updatedAt }, /^unsupported credentials schema version$/],
      // The removed cli-contracts schema used `type` and `allowedWorkspaceIds`.
      [{ version: 1, type: 'oauth', accessToken: FAKE_TOKEN, scopes: [], updatedAt }, /authType/],
      [{ version: 1, authType: 'oauth', updatedAt }, /neither an access token nor a refresh token/],
      [{ version: 1, authType: 'oauth', accessToken: '', updatedAt }, /neither an access token nor a refresh token/],
      [{ version: 1, authType: 'service', updatedAt }, /no service token/],
      [{ version: 1, authType: 'oauth', accessToken: 42, updatedAt }, /accessToken must be a string/],
      [{ version: 1, authType: 'oauth', accessToken: FAKE_TOKEN, scopes: [FAKE_TOKEN, 1], updatedAt }, /scopes must be an array of strings/],
      [{ version: 1, authType: 'oauth', accessToken: FAKE_TOKEN, defaultWorkspaceId: 7, updatedAt }, /defaultWorkspaceId/],
      [{ version: 1, authType: 'oauth', accessToken: FAKE_TOKEN, reauthRequired: FAKE_TOKEN, updatedAt }, /reauthRequired must be an object/],
      [{ version: 1, authType: 'oauth', accessToken: FAKE_TOKEN }, /updatedAt/],
    ] as const) {
      assert.throws(
        () => validateStoredCredentials(record),
        (error: unknown) => {
          assert.ok(error instanceof InvalidCredentialsError);
          assert.match(error.message, reason);
          assert.ok(!error.message.includes(FAKE_TOKEN.slice(0, 10)));
          return true;
        },
        JSON.stringify(record)
      );
    }
  });

  it('reports corrupt JSON by position only', () => {
    for (const raw of [`{"accessToken": ${FAKE_TOKEN}}`, `{"authType":"oauth","accessToken":"${FAKE_TOKEN}`]) {
      let message = '';
      try {
        parseStoredCredentials(raw);
      } catch (error) {
        message = describeCredentialsError(error);
      }
      assert.match(message, /^credentials is not valid JSON( \(position \d+\))?$/);
      assert.ok(!message.includes('brain_'), message);
    }
    assert.equal(describeCredentialsError(Object.assign(new Error(`EACCES ${FAKE_TOKEN}`), { code: 'EACCES' })), 'could not be read (EACCES)');
    assert.equal(describeCredentialsError(new Error(FAKE_TOKEN)), 'could not be read');
  });

  it('warns about a corrupt credentials file without printing its contents', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'brainmcp-cred-corrupt-'));
    chmodSync(tempDir, 0o700);
    try {
      const warnings: string[] = [];
      const store = new FileCredentialStore({ baseDir: tempDir, warn: (message) => warnings.push(message) });
      writeFileSync(join(tempDir, 'credentials.json'), `{"version":1,"authType":"oauth","accessToken": ${FAKE_TOKEN}}`, { mode: 0o600 });
      assert.equal(await store.get(), null);
      writeFileSync(join(tempDir, 'credentials.json'), JSON.stringify({ version: FAKE_TOKEN, accessToken: FAKE_TOKEN }), { mode: 0o600 });
      assert.equal(await store.get(), null);
      assert.equal(warnings.length, 2);
      assert.match(warnings[0]!, /^Failed to read credentials: credentials file is not valid JSON( \(position \d+\))?$/);
      assert.equal(warnings[1], 'Unsupported credentials schema version');
      for (const warning of warnings) assert.ok(!warning.includes('brain_'), warning);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

/** A vault that behaves like `security -i`: it refuses any line over the limit. */
class LineLimitedVault extends MemorySecretVault {
  readonly writtenLines: string[] = [];
  failAll = false;
  failDelete = false;
  override async deleteSecret(key = 'oauth'): Promise<void> {
    if (this.failDelete) throw new Error('keychain locked');
    await super.deleteSecret(key);
  }
  override async setSecret(value: string, key = 'oauth'): Promise<void> {
    if (this.failAll) throw new Error('keychain locked');
    const line = macosSecurityAddLine(value, key);
    if (Buffer.byteLength(line) > MACOS_SECURITY_MAX_LINE_BYTES) throw new VaultValueTooLargeError();
    this.writtenLines.push(line);
    await super.setSecret(value, key);
  }
}

function bulkyGrant(accessToken = 'synthetic-access'): StoredCredentials {
  return {
    version: 1,
    authType: 'oauth',
    accessToken,
    refreshToken: 'synthetic-refresh',
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    clientId: 'brainmcp-cli',
    userId: 'user_1',
    authorizationId: 'auth_1',
    scopes: ['openid', 'workspace:read', 'digests:write'],
    workspaces: Array.from({ length: 40 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`),
    defaultWorkspaceId: '00000000-0000-4000-8000-000000000000',
    tokenEndpoint: 'https://mcp.example.test/oauth/token',
    refreshLease: { leaseHolder: 'synthetic-holder', expiresAt: new Date().toISOString(), revision: 3 },
    updatedAt: new Date().toISOString(),
  };
}

describe('vault record size (C1)', () => {
  let tempDir: string;
  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'brainmcp-vault-size-'));
    chmodSync(tempDir, 0o700);
  });
  afterEach(() => rmSync(tempDir, { recursive: true, force: true }));

  it('splits only a record too large for one line: tokens in the vault so a 40-workspace grant with a refresh lease never writes an oversized line', async () => {
    const vault = new LineLimitedVault();
    const { store } = await createDefaultCredentialStore({ baseDir: tempDir, vault });
    const grant = bulkyGrant();
    assert.ok(Buffer.byteLength(macosSecurityAddLine(JSON.stringify(grant), 'oauth')) > MACOS_SECURITY_MAX_LINE_BYTES);
    await store.set(grant);
    assert.equal(vault.writtenLines.length, 1);
    assert.ok(vault.writtenLines.every((line) => Buffer.byteLength(line) <= MACOS_SECURITY_MAX_LINE_BYTES));
    const secret = JSON.parse((await vault.getSecret())!);
    // No `version`: a 0.1.38 runtime, which reads only the vault item, sees no record rather than a stripped grant.
    assert.deepEqual(Object.keys(secret).sort(), ['accessToken', 'authType', 'format', 'refreshToken', 'splitPairId']);
    assert.deepEqual(await store.get(), grant);
    const marker = join(tempDir, 'credentials.backend.json');
    assert.equal(statSync(marker).mode & 0o777, 0o600);
    assert.doesNotMatch(readFileSync(marker, 'utf8'), /synthetic-access|synthetic-refresh/);
    // Dropping a field (the lease) removes it rather than resurrecting the old value.
    const { refreshLease: _lease, ...withoutLease } = grant;
    await store.set(withoutLease);
    assert.equal((await store.get())?.refreshLease, undefined);
    const health = await checkCredentialHealth(tempDir, { vault });
    assert.equal(health.passed, true, health.detail);
  });

  it('still reads a pre-split vault item that holds the whole record', async () => {
    const vault = new LineLimitedVault();
    await vault.setSecret(JSON.stringify({ version: 1, authType: 'oauth', accessToken: 'legacy-token', workspaces: ['w1'], updatedAt: 'x' }));
    writeFileSync(join(tempDir, 'credentials.backend.json'), JSON.stringify({ backend: 'os_vault', updatedAt: 'x' }), { mode: 0o600 });
    const { store } = await createDefaultCredentialStore({ baseDir: tempDir, vault });
    const loaded = await store.get();
    assert.equal(loaded?.accessToken, 'legacy-token');
    assert.deepEqual(loaded?.workspaces, ['w1']);
  });

  it('refuses tokens too large for the vault without touching the stored item', async () => {
    const vault = new LineLimitedVault();
    const { store } = await createDefaultCredentialStore({ baseDir: tempDir, vault });
    await store.set(bulkyGrant());
    await assert.rejects(store.set(bulkyGrant('x'.repeat(3_000))), /--allow-file-credentials/);
    assert.equal((await store.get())?.accessToken, 'synthetic-access');
  });

  it('--allow-file-credentials falls back to the file store when an available vault fails', async () => {
    const vault = new LineLimitedVault();
    vault.failAll = true;
    const warnings: string[] = [];
    const { store } = await createDefaultCredentialStore({
      baseDir: tempDir,
      vault,
      allowFileCredentials: true,
      fileFallbackOnVaultFailure: true,
      warn: (message) => warnings.push(message),
    });
    const grant = bulkyGrant();
    await store.withRefreshLock(async () => store.set(grant));
    assert.ok(existsSync(join(tempDir, 'credentials.json')));
    assert.equal(statSync(join(tempDir, 'credentials.json')).mode & 0o777, 0o600);
    assert.equal(existsSync(join(tempDir, 'credentials.backend.json')), false);
    assert.deepEqual(await store.get(), grant);
    assert.equal(warnings.length, 1);
    // The next process picks the file backend.
    const next = await createDefaultCredentialStore({ baseDir: tempDir, vault });
    assert.equal(next.backend, 'file');
  });

  it('without the flag a failing vault is an error, not a silent file write', async () => {
    const vault = new LineLimitedVault();
    vault.failAll = true;
    const { store } = await createDefaultCredentialStore({ baseDir: tempDir, vault });
    await assert.rejects(store.set(bulkyGrant()), /keychain locked/);
    assert.equal(existsSync(join(tempDir, 'credentials.json')), false);
  });

  it('keeps a grant that fits in one line whole in the vault, as 0.1.38 hook runtimes read it', async () => {
    const vault = new LineLimitedVault();
    const { store } = await createDefaultCredentialStore({ baseDir: tempDir, vault });
    const grant = { ...bulkyGrant(), workspaces: ['00000000-0000-4000-8000-000000000001'], refreshLease: undefined };
    delete grant.refreshLease;
    await store.set(grant);
    // What a 0.1.38 runtime reads: the vault item alone.
    assert.deepEqual(JSON.parse((await vault.getSecret())!), grant);
    assert.deepEqual(await store.get(), grant);
    assert.equal(readFileSync(join(tempDir, 'credentials.backend.json'), 'utf8').includes('metadata'), false);
    // Stale split metadata in the marker never overrides a whole record.
    writeFileSync(join(tempDir, 'credentials.backend.json'), JSON.stringify({ backend: 'os_vault', updatedAt: 'x', metadata: { workspaces: ['stale'] } }), { mode: 0o600 });
    assert.deepEqual((await store.get())?.workspaces, grant.workspaces);
  });

  it('reports a split vault item whose marker lost its metadata as needing sign-in, never as a stripped grant', async () => {
    const vault = new LineLimitedVault();
    const { store } = await createDefaultCredentialStore({ baseDir: tempDir, vault });
    await store.set(bulkyGrant());
    // A 0.1.38 runtime rewrites the marker without metadata.
    writeFileSync(join(tempDir, 'credentials.backend.json'), JSON.stringify({ backend: 'os_vault', updatedAt: 'x' }), { mode: 0o600 });
    const loaded = await store.get();
    assert.equal(loaded?.authType, 'oauth');
    assert.equal(loaded?.reauthRequired?.reason, 'credentials_incomplete');
    assert.equal(loaded?.accessToken, undefined);
    assert.equal(loaded?.workspaces, undefined);
    // Kept only so logout can revoke the grant; reauthRequired blocks every request.
    assert.equal(loaded?.refreshToken, 'synthetic-refresh');
    const health = await checkCredentialHealth(tempDir, { vault });
    assert.equal(health.passed, false);
    assert.match(health.detail, /incomplete/);
  });

  it('a pre-fix split item (version but no updatedAt) with no marker metadata is not returned as a grant', async () => {
    const vault = new LineLimitedVault();
    await vault.setSecret(JSON.stringify({ version: 1, authType: 'oauth', accessToken: 'a', refreshToken: 'r' }));
    writeFileSync(join(tempDir, 'credentials.backend.json'), JSON.stringify({ backend: 'os_vault', updatedAt: 'x' }), { mode: 0o600 });
    const { store } = await createDefaultCredentialStore({ baseDir: tempDir, vault });
    assert.equal((await store.get())?.reauthRequired?.reason, 'credentials_incomplete');
  });

  it('surfaces an unreadable marker (mode) instead of silently stripping the grant', async () => {
    const vault = new LineLimitedVault();
    const { store } = await createDefaultCredentialStore({ baseDir: tempDir, vault });
    await store.set(bulkyGrant());
    chmodSync(join(tempDir, 'credentials.backend.json'), 0o644);
    const loaded = await store.get();
    assert.equal(loaded?.reauthRequired?.reason, 'credentials_incomplete');
    assert.equal(loaded?.workspaces, undefined);
    assert.equal(loaded?.accessToken, undefined);
    const health = await checkCredentialHealth(tempDir, { vault });
    assert.equal(health.passed, false);
    assert.match(health.detail, /credential marker unreadable \(mode\/owner\)/);
    // Doctor flags the marker even when the vault item is whole, but the whole
    // record still works, so the grant's health is reported, not "login --force".
    chmodSync(join(tempDir, 'credentials.backend.json'), 0o600);
    const small = { ...bulkyGrant(), workspaces: ['w'] };
    delete small.refreshLease;
    await store.set(small);
    chmodSync(join(tempDir, 'credentials.backend.json'), 0o644);
    assert.equal((await store.get())?.accessToken, 'synthetic-access');
    const wholeHealth = await checkCredentialHealth(tempDir, { vault });
    assert.equal(wholeHealth.passed, true, wholeHealth.detail);
    assert.match(wholeHealth.detail, /OAuth grant .* valid in OS credential vault; warning: credential marker unreadable \(mode\/owner\)/);
    assert.match(wholeHealth.repairGuidance ?? '', /chmod 600/);
    assert.doesNotMatch(wholeHealth.repairGuidance ?? '', /login --force/);
  });

  it('after the file fallback, a failed vault delete cannot resurrect the older vault grant after logout', async () => {
    const vault = new LineLimitedVault();
    const older = { ...bulkyGrant('older-access'), workspaces: ['w'] };
    delete older.refreshLease;
    await new VaultCredentialStore(vault, new FileCredentialStore({ baseDir: tempDir }), tempDir).set(older);
    vault.failAll = true;
    vault.failDelete = true;
    const { store } = await createDefaultCredentialStore({
      baseDir: tempDir, vault, allowFileCredentials: true, fileFallbackOnVaultFailure: true, warn: () => undefined,
    });
    await store.set(bulkyGrant('newer-access'));
    assert.ok(existsSync(join(tempDir, 'credentials.json')));
    assert.ok(await vault.getSecret(), 'the vault copy survived the failed delete');
    // Logout in a later process: the file store is the backend.
    const later = await createDefaultCredentialStore({ baseDir: tempDir, vault });
    assert.equal(later.backend, 'file');
    await later.store.clear();
    const after = await createDefaultCredentialStore({ baseDir: tempDir, vault });
    assert.equal(await after.store.get(), null);
  });
});

/** A LineLimitedVault that runs a callback right before and right after each accepted write. */
class InterleavingVault extends LineLimitedVault {
  onWrite?: (phase: 'before' | 'after') => Promise<void>;
  override async setSecret(value: string, key = 'oauth'): Promise<void> {
    const line = macosSecurityAddLine(value, key);
    if (Buffer.byteLength(line) > MACOS_SECURITY_MAX_LINE_BYTES) throw new VaultValueTooLargeError();
    await this.onWrite?.('before');
    await super.setSecret(value, key);
    await this.onWrite?.('after');
  }
}

describe('vault split saves and concurrent readers (2026-10-19 CLI review)', () => {
  let tempDir: string;
  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'brainmcp-vault-race-'));
    chmodSync(tempDir, 0o700);
  });
  afterEach(() => rmSync(tempDir, { recursive: true, force: true }));

  const smallGrant = (): StoredCredentials => {
    const grant = { ...bulkyGrant('small-access'), workspaces: ['00000000-0000-4000-8000-000000000001'] };
    delete grant.refreshLease;
    return grant;
  };

  it('a reader between the two halves of a save gets a whole grant, never credentials_incomplete', async () => {
    const vault = new InterleavingVault();
    const writer = new VaultCredentialStore(vault, new FileCredentialStore({ baseDir: tempDir }), tempDir);
    // Another process (a hook) reading while this one saves.
    const reader = new VaultCredentialStore(vault, new FileCredentialStore({ baseDir: tempDir }), tempDir);
    const seen: Array<StoredCredentials | null> = [];
    vault.onWrite = async () => { seen.push(await reader.get()); };

    await writer.set(smallGrant());
    seen.length = 0;
    // Whole → split (the record grew past the line), then split → split (a refresh).
    await writer.set(bulkyGrant('first-split'));
    await writer.set(bulkyGrant('second-split'));
    assert.ok(seen.length >= 4);
    for (const read of seen) {
      assert.equal(read?.reauthRequired, undefined, read?.reauthRequired?.reason === 'credentials_incomplete' ? read.reauthRequired.detail : '');
      assert.equal(read?.authorizationId, 'auth_1');
      assert.ok(read?.workspaces?.length);
    }
    assert.equal((await reader.get())?.accessToken, 'second-split');
  });

  it('re-reads once when the vault item and marker come from different saves, then reports them as incomplete', async () => {
    const vault = new LineLimitedVault();
    const store = new VaultCredentialStore(vault, new FileCredentialStore({ baseDir: tempDir }), tempDir);
    await store.set(bulkyGrant());
    const markerPath = join(tempDir, 'credentials.backend.json');
    const good = readFileSync(markerPath, 'utf8');
    const foreign = JSON.parse(good) as { metadata: Record<string, unknown>; previousMetadata?: unknown };
    foreign.metadata = { ...foreign.metadata, splitPairId: 'another-save' };
    delete foreign.previousMetadata;
    writeFileSync(markerPath, JSON.stringify(foreign), { mode: 0o600 });
    // The other save finishes while this read waits.
    setTimeout(() => writeFileSync(markerPath, good, { mode: 0o600 }), 20);
    const settled = await store.get();
    assert.equal(settled?.reauthRequired, undefined);
    assert.equal(settled?.authorizationId, 'auth_1');
    // A mismatch that persists is never joined into a grant.
    writeFileSync(markerPath, JSON.stringify(foreign), { mode: 0o600 });
    const mismatched = await store.get();
    assert.equal(mismatched?.reauthRequired?.reason, 'credentials_incomplete');
    assert.equal(mismatched?.workspaces, undefined);
  });

  it('keeps a record near the line split across refreshes instead of flipping whole and split', async () => {
    const vault = new LineLimitedVault();
    const store = new VaultCredentialStore(vault, new FileCredentialStore({ baseDir: tempDir }), tempDir);
    const lineBytes = (record: StoredCredentials) => Buffer.byteLength(macosSecurityAddLine(JSON.stringify(record), 'oauth'));
    // A grant whose lease pushes it over the line, but which fits (within 10% of the limit) without one.
    let withLease: StoredCredentials | undefined;
    for (let count = 1; count <= 60 && !withLease; count += 1) {
      const candidate = { ...bulkyGrant(), workspaces: bulkyGrant().workspaces!.concat(Array.from({ length: 20 }, (_, i) => `10000000-0000-4000-8000-${String(i).padStart(12, '0')}`)).slice(0, count) };
      const { refreshLease: _lease, ...bare } = candidate;
      if (lineBytes(candidate) > MACOS_SECURITY_MAX_LINE_BYTES && lineBytes(bare) <= MACOS_SECURITY_MAX_LINE_BYTES) withLease = candidate;
    }
    assert.ok(withLease, 'no grant size straddles the line');
    const { refreshLease: _lease, ...withoutLease } = withLease;
    assert.ok(lineBytes(withoutLease) > MACOS_SECURITY_MAX_LINE_BYTES * 0.9);
    const isSplit = async () => (JSON.parse((await vault.getSecret())!) as { format?: string }).format !== undefined;

    await store.set(withLease);
    assert.equal(await isSplit(), true);
    // The refresh drops the lease: the whole record would fit, but only just.
    await store.set(withoutLease);
    assert.equal(await isSplit(), true);
    assert.deepEqual(await store.get(), withoutLease);
    await store.set(withLease);
    assert.equal(await isSplit(), true);
    // Well under the line, it goes back to one whole item (what 0.1.38 runtimes read).
    const small = smallGrant();
    await store.set(small);
    assert.equal(await isSplit(), false);
    assert.deepEqual(await store.get(), small);
  });

  it('a first save the vault refuses leaves no marker behind', async () => {
    const vault = new LineLimitedVault();
    const store = new VaultCredentialStore(vault, new FileCredentialStore({ baseDir: tempDir }), tempDir);
    await assert.rejects(store.set(bulkyGrant('x'.repeat(3_000))), /--allow-file-credentials/);
    assert.equal(existsSync(join(tempDir, 'credentials.backend.json')), false);
    assert.equal(await store.get(), null);
  });

  it('a vault delete that fails is reported and retried by the next clear, never left as "not logged in"', async () => {
    const vault = new LineLimitedVault();
    const store = new VaultCredentialStore(vault, new FileCredentialStore({ baseDir: tempDir }), tempDir);
    await store.set(bulkyGrant());
    vault.failDelete = true;
    await assert.rejects(store.clear(), (error: Error) => error.name === 'CredentialClearError' && /brainmcp logout/.test(error.message));
    // Nothing reads the grant any more, but the pending delete is remembered.
    assert.equal(await store.get(), null);
    assert.ok(await vault.getSecret());
    await assert.rejects(store.retryPendingClear(), (error: Error) => error.name === 'CredentialClearError');
    vault.failDelete = false;
    assert.equal(await store.retryPendingClear(), true);
    assert.equal(await vault.getSecret(), null);
    assert.equal(await store.retryPendingClear(), false);
  });

  it('a home that wrote nothing to the vault clears even when the vault cannot delete', async () => {
    const vault = new LineLimitedVault();
    vault.failDelete = true;
    const store = new VaultCredentialStore(vault, new FileCredentialStore({ baseDir: tempDir }), tempDir);
    await store.clear();
    assert.equal(await store.retryPendingClear(), false);
  });

  it('a file sign-in beside a broken keyring logs out cleanly', async () => {
    const vault = new LineLimitedVault();
    vault.failAll = true;
    vault.failDelete = true;
    const fileStore = new FileCredentialStore({ baseDir: tempDir });
    const store = new VaultWithFileFallbackStore(new VaultCredentialStore(vault, fileStore, tempDir), fileStore, tempDir, () => undefined);
    await store.set(bulkyGrant());
    assert.ok(await store.get());
    await store.clear();
    assert.equal(await store.get(), null);
    assert.equal(await store.retryPendingClear(), false);
  });

  it('a delete the fallback could not finish is still reported at logout', async () => {
    const vault = new LineLimitedVault();
    const fileStore = new FileCredentialStore({ baseDir: tempDir });
    const store = new VaultWithFileFallbackStore(new VaultCredentialStore(vault, fileStore, tempDir), fileStore, tempDir, () => undefined);
    await store.set(bulkyGrant());
    // The vault held the sign-in, then started refusing: the sign-in moves to the file.
    vault.failAll = true;
    vault.failDelete = true;
    await store.set(bulkyGrant());
    assert.ok(await vault.getSecret());
    await assert.rejects(store.clear(), (error: Error) => error.name === 'CredentialClearError');
    vault.failDelete = false;
    assert.equal(await store.retryPendingClear(), true);
    assert.equal(await vault.getSecret(), null);
  });
});
