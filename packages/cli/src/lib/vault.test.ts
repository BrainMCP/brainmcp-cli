import { EventEmitter } from 'node:events';
import type { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { sanitizeAccountId } from '../runtime/storage.js';
import { MacosSecurityVault, LinuxSecretToolVault, WindowsCredentialVault, WINDOWS_OPEN_VAULT, WINDOWS_VAULT_UNAVAILABLE_EXIT, assertVaultKey, LEGACY_VAULT_ACCOUNT, MACOS_SECURITY_MAX_LINE_BYTES, macosSecurityAddLine, vaultAccountKey, VaultValueTooLargeError, windowsFailureDetail } from './vault.js';

// Only the validator is exercised here: these tests never construct a platform
// vault, so they cannot reach `security`, `secret-tool`, or PowerShell.
describe('credential vault keys', () => {
  it('accepts every key BrainMCP produces, including hashed account ids', () => {
    const accountIds = [
      'user_123',
      'Abc-def_0',
      'a'.repeat(128),
      // These fall back to `id-<32 hex>`.
      'user@example.test',
      'has spaces',
      '../escape',
      'a'.repeat(129),
      "x' ; rm -rf ~",
    ];
    assert.doesNotThrow(() => assertVaultKey(LEGACY_VAULT_ACCOUNT));
    for (const accountId of accountIds) {
      const key = vaultAccountKey(sanitizeAccountId(accountId));
      assert.doesNotThrow(() => assertVaultKey(key), key);
    }
    assert.match(vaultAccountKey(sanitizeAccountId('user@example.test')), /^oauth:id-[0-9a-f]{32}$/);
  });

  it('rejects keys that could change a security -i or PowerShell command', () => {
    for (const key of [
      '',
      'oauth:',
      'other',
      'oauthx',
      'oauth\n',
      'oauth:a b',
      'oauth:a\nadd-generic-password',
      "oauth:a'); Remove-Item ~ -Recurse; ('",
      'oauth:a"b',
      'oauth:a:b',
      'oauth:a.b',
      `oauth:${'a'.repeat(129)}`,
      ' oauth',
    ]) {
      assert.throws(() => assertVaultKey(key), /Invalid credential vault key/, JSON.stringify(key));
    }
  });
});

describe('vault stdin errors', () => {
  for (const Vault of [MacosSecurityVault, LinuxSecretToolVault, WindowsCredentialVault]) {
    it(`${Vault.name} rejects when the child closes stdin`, async () => {
      const pipe = new EventEmitter() as EventEmitter & { write: () => void; end: () => void };
      pipe.write = () => queueMicrotask(() => pipe.emit('error', new Error('closed stdin')));
      pipe.end = () => undefined;
      const child = new EventEmitter() as EventEmitter & { stdin: typeof pipe; kill: () => void };
      child.stdin = pipe;
      child.kill = () => undefined;
      const vault = new Vault((() => child) as unknown as typeof spawn);
      await assert.rejects(vault.setSecret('synthetic-value'), /closed stdin/);
    });
  }
});

describe('vault delete failures', () => {
  const noSpawn = (() => { throw new Error('delete must not spawn'); }) as unknown as typeof spawn;
  const exited = (code: unknown, stderr = '') => Object.assign(new Error('command failed'), { code, stderr });
  const timedOut = () => Object.assign(new Error('command failed'), { code: null, killed: true, signal: 'SIGTERM', stderr: '' });
  const missingTool = () => Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
  const failingWith = (error: Error) => async () => { throw error; };

  for (const Vault of [MacosSecurityVault, LinuxSecretToolVault, WindowsCredentialVault]) {
    it(`${Vault.name} resolves when its delete command succeeds`, async () => {
      const calls: string[] = [];
      const vault = new Vault(noSpawn, async (file) => { calls.push(file); });
      await vault.deleteSecret('oauth');
      assert.equal(calls.length, 1);
    });

    for (const [label, error] of [['a timeout', timedOut()], ['a missing tool', missingTool()], ['an unknown exit status', exited(2, 'refused')]] as const) {
      it(`${Vault.name} rejects on ${label}`, async () => {
        await assert.rejects(new Vault(noSpawn, failingWith(error)).deleteSecret('oauth'), /delete failed/);
      });
    }

    it(`${Vault.name} checks the key before running anything`, async () => {
      const vault = new Vault(noSpawn, async () => { throw new Error('must not run'); });
      await assert.rejects(vault.deleteSecret('oauth; rm -rf /'), /Invalid credential vault key/);
    });
  }

  it('macOS counts only exit 44 as an item already gone', async () => {
    await new MacosSecurityVault(noSpawn, failingWith(exited(44))).deleteSecret('oauth');
    await assert.rejects(new MacosSecurityVault(noSpawn, failingWith(exited(36, 'User interaction is not allowed.'))).deleteSecret('oauth'), /delete failed/);
    await assert.rejects(new MacosSecurityVault(noSpawn, failingWith(exited(1))).deleteSecret('oauth'), /delete failed/);
  });

  it('secret-tool counts only a silent exit 1 as an item already gone', async () => {
    await new LinuxSecretToolVault(noSpawn, failingWith(exited(1))).deleteSecret('oauth');
    await assert.rejects(new LinuxSecretToolVault(noSpawn, failingWith(exited(1, 'secret-tool: Cannot autolaunch D-Bus\n'))).deleteSecret('oauth'), /delete failed/);
  });

  it('the Windows script leaves a non-zero exit for anything but a removed or missing item', async () => {
    let script = '';
    await new WindowsCredentialVault(noSpawn, async (_file, args) => { script = args.at(-1)!; }).deleteSecret('oauth');
    assert.match(script, /-contains -2147023728\) \{ exit 0 \}; exit 1 \}/);
    assert.match(script, /try \{ \$v\.Remove\(\$c\) \} catch \{ exit 1 \}/);
    assert.equal(/catch \{\s*\}/.test(script), false, 'no catch may swallow a failure');
    await assert.rejects(new WindowsCredentialVault(noSpawn, failingWith(exited(1))).deleteSecret('oauth'), /delete failed/);
  });
});

describe('macOS security -i line limit (C1)', () => {
  function recordingSpawn(lines: string[], calls: { count: number }) {
    return (() => {
      calls.count += 1;
      const pipe = new EventEmitter() as EventEmitter & { write: (chunk: string) => void; end: () => void };
      const child = new EventEmitter() as EventEmitter & { stdin: typeof pipe; kill: () => void };
      pipe.write = (chunk: string) => { lines.push(chunk); };
      pipe.end = () => queueMicrotask(() => child.emit('close', 0));
      child.stdin = pipe;
      child.kill = () => undefined;
      return child;
    }) as unknown as typeof spawn;
  }

  it('writes a value whose command line fits', async () => {
    const lines: string[] = [];
    const calls = { count: 0 };
    const vault = new MacosSecurityVault(recordingSpawn(lines, calls));
    await vault.setSecret('{"version":1,"accessToken":"synthetic"}', vaultAccountKey('user_1'));
    assert.equal(calls.count, 1);
    assert.equal(lines.length, 1);
    assert.ok(Buffer.byteLength(lines[0]!) <= MACOS_SECURITY_MAX_LINE_BYTES);
    assert.equal(lines[0], macosSecurityAddLine('{"version":1,"accessToken":"synthetic"}', vaultAccountKey('user_1')));
  });

  it('refuses an oversized value without spawning security (no truncated -U overwrite)', async () => {
    const lines: string[] = [];
    const calls = { count: 0 };
    const vault = new MacosSecurityVault(recordingSpawn(lines, calls));
    const big = JSON.stringify({ workspaces: Array.from({ length: 60 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`) });
    assert.ok(Buffer.byteLength(macosSecurityAddLine(big, 'oauth')) > MACOS_SECURITY_MAX_LINE_BYTES);
    await assert.rejects(vault.setSecret(big), VaultValueTooLargeError);
    assert.equal(calls.count, 0);
    assert.deepEqual(lines, []);
  });
});

describe('Windows PowerShell 5.1 vault', () => {
  const noSpawn = (() => { throw new Error('must not spawn'); }) as unknown as typeof spawn;

  function withPlatform<T>(platform: NodeJS.Platform, run: () => Promise<T>): Promise<T> {
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...descriptor, value: platform });
    return run().finally(() => Object.defineProperty(process, 'platform', descriptor));
  }

  function storeChild(scripts: string[], outcome: { code: number; stderr?: string }) {
    return ((_file: string, args: string[]) => {
      scripts.push(args.at(-1)!);
      const pipe = new EventEmitter() as EventEmitter & { write: () => void; end: () => void };
      const stderr = new EventEmitter();
      const child = new EventEmitter() as EventEmitter & { stdin: typeof pipe; stderr: EventEmitter; kill: () => void };
      pipe.write = () => undefined;
      pipe.end = () => queueMicrotask(() => {
        if (outcome.stderr) stderr.emit('data', Buffer.from(outcome.stderr));
        child.emit('close', outcome.code);
      });
      child.stdin = pipe;
      child.stderr = stderr;
      child.kill = () => undefined;
      return child;
    }) as unknown as typeof spawn;
  }

  it('loads the WinRT vault types and opens the vault before every script uses it', async () => {
    const scripts: string[] = [];
    const record = async (_file: string, args: string[]) => {
      scripts.push(args.at(-1)!);
      return { stdout: '' };
    };
    await new WindowsCredentialVault(noSpawn, record).getSecret('oauth');
    await new WindowsCredentialVault(noSpawn, record).deleteSecret('oauth');
    await new WindowsCredentialVault(storeChild(scripts, { code: 0 })).setSecret('synthetic-value', 'oauth');

    assert.equal(scripts.length, 3);
    assert.ok(scripts[0]!.startsWith(WINDOWS_OPEN_VAULT));
    assert.ok(scripts[1]!.startsWith(WINDOWS_OPEN_VAULT));
    // The store drains stdin first, then opens the vault.
    assert.ok(scripts[2]!.startsWith(`$p = [Console]::In.ReadToEnd(); ${WINDOWS_OPEN_VAULT}`));
    for (const script of scripts) {
      const rest = script.slice(script.indexOf(WINDOWS_OPEN_VAULT) + WINDOWS_OPEN_VAULT.length);
      assert.equal(rest.includes('New-Object Windows.Security.Credentials.PasswordVault'), false, 'the vault is opened once, by the loader');
    }
    assert.match(WINDOWS_OPEN_VAULT, /^\$ErrorActionPreference = 'Stop'; try \{ /);
    assert.match(WINDOWS_OPEN_VAULT, new RegExp(`\\$v = New-Object Windows\\.Security\\.Credentials\\.PasswordVault \\} catch \\{ exit ${WINDOWS_VAULT_UNAVAILABLE_EXIT} \\}; $`));
    for (const type of ['PasswordVault', 'PasswordCredential']) {
      assert.ok(WINDOWS_OPEN_VAULT.includes(`[void][Windows.Security.Credentials.${type},Windows.Security.Credentials,ContentType=WindowsRuntime];`), type);
    }
    assert.equal(scripts[2]!.includes('synthetic-value'), false, 'the secret goes through stdin');
  });

  it('counts every Windows machine as having a vault without starting PowerShell', async () => {
    let runs = 0;
    const count = async () => { runs += 1; return { stdout: '' }; };
    assert.equal(await new WindowsCredentialVault(noSpawn, count).isAvailable(), false);
    assert.equal(await withPlatform('win32', () => new WindowsCredentialVault(noSpawn, count).isAvailable()), true);
    assert.equal(runs, 0);
  });

  it('tells a sign-in that PowerShell cannot load the vault, and how to use the file store', async () => {
    await assert.rejects(
      new WindowsCredentialVault(storeChild([], { code: WINDOWS_VAULT_UNAVAILABLE_EXIT, stderr: 'At line:1 synthetic-script-text' })).setSecret('synthetic-value'),
      (error: Error) => /cannot load the Windows credential vault/.test(error.message) &&
        error.message.includes('brainmcp login --allow-file-credentials') && !error.message.includes('synthetic'),
    );
    assert.equal(await new WindowsCredentialVault(noSpawn, async () => { throw Object.assign(new Error('exit 3'), { code: 3 }); }).getSecret('oauth'), null);
  });

  it('reads through the injected runner and treats a failed read as no secret', async () => {
    assert.equal(await new WindowsCredentialVault(noSpawn, async () => ({ stdout: '{"version":1}\r\n' })).getSecret('oauth'), '{"version":1}');
    assert.equal(await new WindowsCredentialVault(noSpawn, async () => ({ stdout: '\r\n' })).getSecret('oauth'), null);
    assert.equal(await new WindowsCredentialVault(noSpawn, async () => { throw new Error('exit 1'); }).getSecret('oauth'), null);
    await assert.rejects(new WindowsCredentialVault(noSpawn, async () => ({ stdout: '' })).getSecret("oauth'; x"), /Invalid credential vault key/);
  });

  it('names a failed store by its HRESULT and repeats nothing else PowerShell printed', async () => {
    const stderr = "At line:1 char:200\r\n+ $p=[Console]::In.ReadToEnd() synthetic-script-text\r\nHRESULT -2147024809 -2147024809\r\n";
    const error = await new WindowsCredentialVault(storeChild([], { code: 1, stderr })).setSecret('synthetic-value').then(
      () => assert.fail('the store must fail'),
      (reason: unknown) => reason as Error,
    );
    assert.equal(error.message, 'Windows PasswordVault store failed (HRESULT 0x80070057)');
    await assert.rejects(new WindowsCredentialVault(storeChild([], { code: 1 })).setSecret('synthetic-value'), /^Error: Windows PasswordVault store failed$/);
    assert.equal(windowsFailureDetail('HRESULT -2147023728 \r\n'), ' (HRESULT 0x80070490)');
    assert.equal(windowsFailureDetail('HRESULT -2146233087 -2147024891'), ' (HRESULT 0x80131501, 0x80070005)');
    assert.equal(windowsFailureDetail('no code here'), '');
  });
});
