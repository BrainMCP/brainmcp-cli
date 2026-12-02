import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { describe, it } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { CAPTURE_POLICY_VERSION, scrubDigestSecrets } from '@brainmcp/agent-config';
import {
  GIT_METADATA_BUDGETS,
  buildDigestPayload,
  captureProjectKey,
  collectGitMetadata,
  serializeDigestPayload,
  disableCapture,
  enableCapture,
  isCaptureEligible,
  readProjectCaptureRestrictions,
  digestTextLimitViolation,
  serverDigestRedactionPreview,
  MAX_DIGEST_BYTES,
  MAX_DIGEST_CHARS,
  CAPTURE_DISCLOSURE,
  captureConsentActive,
  captureConsentOutdated,
  type DigestPayload,
} from './capture.js';
import { checkConsentPreferences } from './doctor-checks.js';
import { dispatchHookEvent } from './hook-dispatcher.js';
import {
  captureStatus,
  captureEnable,
  captureDisable,
  captureNow,
  capturePurgeLocal,
} from '../commands/capture.js';
import { enqueueCaptureItem, listQueueItems, updateQueueItem } from './queue.js';
import { flushCaptureQueue, getCaptureStatusPath } from './flush.js';
import { pruneLocalState } from './retention.js';
import { readPreferences, writeAtomic0600, writePreferences } from './storage.js';
import { CLI_EXIT_CODES } from '../lib/cli-contracts.js';
import { ApiClient } from '../lib/api-client.js';
import { MemoryCredentialStore } from '../lib/credentials.js';
import { recordSessionEvent, saveSessionLedger } from './session.js';

/** Set when these tests run outside the brainMCP monorepo (the public CLI source mirror), where files they read are absent. */
const MONOREPO_ONLY = fs.existsSync(path.resolve(import.meta.dirname, '../../../../pnpm-workspace.yaml'))
  ? false
  : 'reads files outside packages/cli that only the brainMCP monorepo has';

// Capture commands return an untyped JSON envelope; tests read its documented fields.
type CommandResult<T> = { exitCode: number; data: T };
type StatusData = { enabled: boolean; includePrompts: boolean; lastSuccessfulDeliveryAt: string | null };
type EnableData = { enabled: boolean; includePrompts?: boolean; policyVersion?: string };
type DryRunData = { dryRun: boolean; requestsSent: number; message: string; payload: DigestPayload };

describe('Explicit Minimized Idempotent Digest Capture (AHI-070)', () => {
  function createTempDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-capture-test-'));
  }

  async function authorizedCaptureApiClient(
    scopes = ['graph:read', 'digests:write'],
    workspaceId = 'e1da9473-fa61-407d-ada9-0b0df4713a11'
  ): Promise<ApiClient> {
    const store = new MemoryCredentialStore();
    await store.set({
      version: 1,
      authType: 'oauth',
      accessToken: 'synthetic-access-token',
      authorizationId: 'synthetic-authorization',
      scopes,
      workspaces: [workspaceId],
      defaultWorkspaceId: workspaceId,
      updatedAt: new Date().toISOString(),
    });
    return new ApiClient({ store });
  }

  describe('AHI-071 & AHI-072: User-Local Versioned Capture Preferences and Scopes', () => {
    it('initial state has capture disabled by default', () => {
      const tempDir = createTempDir();
      const status = captureStatus({ baseDir: tempDir }) as CommandResult<StatusData>;
      assert.equal(status.data.enabled, false);
      assert.equal(status.data.includePrompts, false);
      assert.equal(status.data.lastSuccessfulDeliveryAt, null);
    });

    it('reports the delivery timestamp rather than the queue creation timestamp', () => {
      const tempDir = createTempDir();
      const item = enqueueCaptureItem(
        {
          digestId: 'digest-delivery-time',
          captureTrigger: 'manual',
          workspaceId: 'ws-1',
          policyVersion: '2026-10-18.capture-v2',
          digestText: 'bounded digest',
        },
        tempDir
      );
      const deliveredAt = '2026-09-04T01:02:03.000Z';
      updateQueueItem(item.digestId, { status: 'delivered', deliveredAt }, tempDir);

      const status = captureStatus({ baseDir: tempDir }) as CommandResult<StatusData>;
      assert.equal(status.data.lastSuccessfulDeliveryAt, deliveredAt);
      assert.notEqual(status.data.lastSuccessfulDeliveryAt, item.createdAt);
      // State from 0.1.28 has no status file; the queue alone answers.
      assert.equal(fs.existsSync(getCaptureStatusPath(tempDir)), false);
    });

    it('keeps the last delivery time after retention prunes the delivered item, and after purge-local', async () => {
      const tempDir = createTempDir();
      const workspaceId = 'e1da9473-fa61-407d-ada9-0b0df4713a11';
      enableCapture({ baseDir: tempDir, workspaceId });
      enqueueCaptureItem({ digestId: 'delivered-then-pruned', captureTrigger: 'pre_compact', workspaceId,
        authorizationId: 'synthetic-authorization', consentRevision: 1, policyVersion: CAPTURE_POLICY_VERSION, digestText: 'bounded digest',
        projectRoots: [tempDir] }, tempDir);
      const store = new MemoryCredentialStore();
      await store.set({ version: 1, authType: 'oauth', accessToken: 'synthetic-access-token', authorizationId: 'synthetic-authorization',
        scopes: ['digests:write'], workspaces: [workspaceId], updatedAt: new Date().toISOString() });
      const apiClient = new ApiClient({ store, apiUrl: 'https://fixture.invalid', fetchFn: async () => Response.json({ ok: true }) });
      assert.equal((await flushCaptureQueue({ apiClient, baseDir: tempDir, allowAutomatic: true })).sent, 1);
      const deliveredAt = listQueueItems(tempDir)[0]?.deliveredAt;
      assert.ok(deliveredAt);

      // SessionStart retention deletes delivered items at once.
      assert.equal(pruneLocalState({ baseDir: tempDir }).prunedQueueCount, 1);
      assert.equal(listQueueItems(tempDir).length, 0);
      assert.equal((captureStatus({ baseDir: tempDir }) as CommandResult<StatusData>).data.lastSuccessfulDeliveryAt, deliveredAt);

      // The file holds no content, so purge-local keeps it.
      capturePurgeLocal({ baseDir: tempDir });
      assert.equal((captureStatus({ baseDir: tempDir }) as CommandResult<StatusData>).data.lastSuccessfulDeliveryAt, deliveredAt);
      assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(getCaptureStatusPath(tempDir), 'utf8'))), ['version', 'lastSuccessfulDeliveryAt']);
    });

    it('reports the later of the status file and a delivery an older pinned runtime left in the queue', () => {
      const tempDir = createTempDir();
      writeAtomic0600(getCaptureStatusPath(tempDir), JSON.stringify({ version: 1, lastSuccessfulDeliveryAt: '2026-10-02T00:00:00.000Z' }));
      const status = () => (captureStatus({ baseDir: tempDir }) as CommandResult<StatusData>).data.lastSuccessfulDeliveryAt;
      assert.equal(status(), '2026-10-02T00:00:00.000Z');

      const item = enqueueCaptureItem({ digestId: 'old-runtime-delivery', captureTrigger: 'session_end', workspaceId: 'ws-1',
        policyVersion: CAPTURE_POLICY_VERSION, digestText: 'bounded digest' }, tempDir);
      updateQueueItem(item.digestId, { status: 'delivered', deliveredAt: '2026-10-01T00:00:00.000Z' }, tempDir);
      assert.equal(status(), '2026-10-02T00:00:00.000Z');
      updateQueueItem(item.digestId, { deliveredAt: '2026-10-03T00:00:00.000Z' }, tempDir);
      assert.equal(status(), '2026-10-03T00:00:00.000Z');
    });

    it('enabling capture increments optInRevision and sets flags', async () => {
      const tempDir = createTempDir();
      const enabled = await captureEnable({
        baseDir: tempDir,
        includePrompts: true,
        apiClient: await authorizedCaptureApiClient(),
      }) as CommandResult<EnableData>;
      assert.equal(enabled.data.enabled, true);
      assert.equal(enabled.data.includePrompts, true);
      assert.ok(enabled.data.policyVersion);

      const status = captureStatus({ baseDir: tempDir }) as CommandResult<StatusData>;
      assert.equal(status.data.enabled, true);
      assert.equal(status.data.includePrompts, true);
    });

    it('re-enabling records consent to the current capture policy version', () => {
      const tempDir = createTempDir();
      writePreferences({
        version: 1,
        consent: { captureEnabled: false, includePrompts: false, policyVersion: '2020-01-01.capture-v0', revision: 3 },
      }, tempDir);
      const enabled = enableCapture({ baseDir: tempDir });
      assert.equal(enabled.consent.policyVersion, CAPTURE_POLICY_VERSION);
      assert.equal(enabled.consent.revision, 4);
      assert.equal(readPreferences(tempDir)?.consent.policyVersion, CAPTURE_POLICY_VERSION);
    });

    it('repeating the same consent keeps its revision and date; any real change moves the revision', async () => {
      const tempDir = createTempDir();
      const workspace = '10000000-0000-4000-8000-000000000001';
      const other = '10000000-0000-4000-8000-000000000002';
      const first = enableCapture({ baseDir: tempDir, workspaceId: workspace, now: 1_000 });
      const repeated = enableCapture({ baseDir: tempDir, workspaceId: workspace, now: 2_000 });
      assert.equal(repeated.consent.revision, first.consent.revision);
      assert.equal(repeated.consent.consentedAt, first.consent.consentedAt);
      // No workspace named keeps the enabled one, so this repeats the consent as well.
      assert.equal(enableCapture({ baseDir: tempDir, now: 3_000 }).consent.revision, first.consent.revision);

      const prompts = enableCapture({ baseDir: tempDir, workspaceId: workspace, includePrompts: true, now: 4_000 });
      assert.equal(prompts.consent.revision, first.consent.revision! + 1);
      const moved = enableCapture({ baseDir: tempDir, workspaceId: other, includePrompts: true, now: 5_000 });
      assert.equal(moved.consent.revision, first.consent.revision! + 2);
      const disabled = await disableCapture({ baseDir: tempDir, now: 6_000 });
      assert.equal(enableCapture({ baseDir: tempDir, workspaceId: other, includePrompts: true, now: 7_000 }).consent.revision,
        disabled.consent.revision! + 1);
    });

    it('rejects a workspace slug with the shared UUID message', async () => {
      const tempDir = createTempDir();
      const result = await captureEnable({
        baseDir: tempDir,
        workspace: 'my-team',
        apiClient: await authorizedCaptureApiClient(),
      }) as CommandResult<{ enabled: boolean; message: string }>;
      assert.equal(result.exitCode, CLI_EXIT_CODES.USAGE_ERROR);
      assert.match(result.data.message, /must be the workspace UUID, not its slug/);
      assert.equal(readPreferences(tempDir), null);
    });

    it('records the capture workspace from --workspace', async () => {
      const tempDir = createTempDir();
      const enabled = await captureEnable({
        baseDir: tempDir,
        workspace: 'e1da9473-fa61-407d-ada9-0b0df4713a11',
        apiClient: await authorizedCaptureApiClient(),
      });
      assert.equal(enabled.exitCode, CLI_EXIT_CODES.SUCCESS);
      assert.equal(readPreferences(tempDir)?.enabledWorkspaceId, 'e1da9473-fa61-407d-ada9-0b0df4713a11');
    });

    it('matches an upper-case --workspace to the grant and records it in lower case', async () => {
      const tempDir = createTempDir();
      const enabled = await captureEnable({
        baseDir: tempDir,
        workspace: 'E1DA9473-FA61-407D-ADA9-0B0DF4713A11',
        apiClient: await authorizedCaptureApiClient(),
      });
      assert.equal(enabled.exitCode, CLI_EXIT_CODES.SUCCESS);
      assert.equal(readPreferences(tempDir)?.enabledWorkspaceId, 'e1da9473-fa61-407d-ada9-0b0df4713a11');
    });

    it('does not enable capture for an OAuth grant that lacks digests:write', async () => {
      const tempDir = createTempDir();
      fs.chmodSync(tempDir, 0o700);
      fs.writeFileSync(
        path.join(tempDir, 'credentials.json'),
        JSON.stringify({
          version: 1,
          authType: 'oauth',
          accessToken: 'tok',
          scopes: ['graph:read', 'skills:read', 'workflows:read', 'offline_access'],
          updatedAt: new Date().toISOString(),
        }),
        { mode: 0o600 }
      );
      const enabled = await captureEnable({ baseDir: tempDir });
      assert.equal(enabled.exitCode, CLI_EXIT_CODES.PERMISSION_DENIED);
      assert.equal((enabled.data as { enabled: boolean }).enabled, false);
      assert.equal((captureStatus({ baseDir: tempDir }) as CommandResult<StatusData>).data.enabled, false);
    });

    it('does not record local capture consent before scoped OAuth succeeds', async () => {
      const tempDir = createTempDir();
      const enabled = await captureEnable({ baseDir: tempDir });
      assert.equal(enabled.exitCode, CLI_EXIT_CODES.AUTH_REQUIRED);
      assert.equal((enabled.data as { enabled: boolean }).enabled, false);
      assert.equal(readPreferences(tempDir), null);
    });

    it('disabling capture cancels pending automatic items immediately and re-enable does not resurrect them', async () => {
      const tempDir = createTempDir();
      const apiClient = await authorizedCaptureApiClient();
      await captureEnable({ baseDir: tempDir, apiClient });

      // Enqueue an item
      enqueueCaptureItem(
        {
          digestId: 'digest-001',
          captureTrigger: 'session_end',
          workspaceId: 'ws-1',
          policyVersion: '2026-10-18.capture-v2',
          digestText: 'synthetic digest text',
        },
        tempDir
      );

      const queueBefore = listQueueItems(tempDir);
      assert.equal(queueBefore.length, 1);
      assert.equal(queueBefore[0].status, 'pending');

      // Disable capture
      await captureDisable({ baseDir: tempDir });
      const queueAfterDisable = listQueueItems(tempDir);
      assert.equal(queueAfterDisable[0].status, 'cancelled');

      // Re-enable capture -> item remains cancelled, not resurrected
      await captureEnable({ baseDir: tempDir, apiClient });
      const queueAfterReEnable = listQueueItems(tempDir);
      assert.equal(queueAfterReEnable[0].status, 'cancelled');
    });
  });

  describe('AHI-073, AHI-074, AHI-075: Payload Field Minimization, Scrubbing, and UTF-8 Cap', () => {
    it('drops absolute paths, traversal paths, and normalizes relative paths', () => {
      const payload = buildDigestPayload({
        trigger: 'manual',
        workspaceId: 'ws-test',
        paths: [
          '/etc/passwd',
          '../../../outside.txt',
          'src/index.ts',
          'nested/../relative.ts',
          'valid/file.js',
        ],
      });

      assert.deepEqual(payload.relativePaths, ['src/index.ts', 'relative.ts', 'valid/file.js']);
    });

    it('omits prompt text unless includePrompts is explicitly true', () => {
      const withoutPrompts = buildDigestPayload({
        trigger: 'manual',
        workspaceId: 'ws-test',
        prompts: ['secret user prompt text'],
        includePrompts: false,
      });
      assert.equal(withoutPrompts.prompts, undefined);

      const withPrompts = buildDigestPayload({
        trigger: 'manual',
        workspaceId: 'ws-test',
        prompts: ['secret user prompt text'],
        includePrompts: true,
      });
      assert.deepEqual(withPrompts.prompts, ['secret user prompt text']);
    });

    it('keeps the newest prompts and paths, and trims the oldest first to fit (W-09)', () => {
      const prompts = Array.from({ length: 12 }, (_, index) => `prompt ${index + 1}`);
      const paths = Array.from({ length: 60 }, (_, index) => `src/file-${index + 1}.ts`);
      const payload = buildDigestPayload({ trigger: 'manual', workspaceId: 'ws-test', prompts, paths, includePrompts: true });
      assert.deepEqual(payload.prompts, prompts.slice(-10));
      assert.deepEqual(payload.relativePaths, paths.slice(-50));

      // About 8 KB of prompts, a 4 KB summary, and 5 KB of paths exceed the 14 KB cap.
      const long = Array.from({ length: 10 }, (_, index) => `prompt ${index + 1} ${'界'.repeat(260)}`);
      const longPaths = Array.from({ length: 60 }, (_, index) => `src/${'p'.repeat(90)}-${index + 1}.ts`);
      const trimmed = buildDigestPayload({ trigger: 'manual', workspaceId: 'ws-test', summary: 's'.repeat(4_000),
        prompts: long, paths: longPaths, includePrompts: true });
      assert.ok(serializeDigestPayload(trimmed));
      assert.ok((trimmed.prompts?.length ?? 0) > 0 && (trimmed.prompts?.length ?? 0) < 10, String(trimmed.prompts?.length));
      assert.deepEqual(trimmed.prompts, long.slice(-(trimmed.prompts?.length ?? 0)));
      assert.deepEqual(trimmed.relativePaths, longPaths.slice(-50));
    });

    it('gives a later digest in the same session only its own prompts, the newest ten (W-09)', async () => {
      const tempDir = createTempDir();
      const workspaceId = 'e1da9473-fa61-407d-ada9-0b0df4713a11';
      enableCapture({ baseDir: tempDir, includePrompts: true, workspaceId });
      const credentials = { version: 1 as const, authType: 'oauth' as const, accessToken: 'synthetic-access-token',
        authorizationId: 'synthetic-authorization', scopes: ['digests:write'], workspaces: [workspaceId], updatedAt: new Date().toISOString() };
      const store = new MemoryCredentialStore();
      await store.set(credentials);
      const apiClient = new ApiClient({ store, apiUrl: 'https://fixture.invalid', fetchFn: async () => Response.json({ ok: true }) });
      const hook = (event: string, prompt?: string) =>
        dispatchHookEvent({ client: 'claude-code', event, sessionKey: 'freshness', prompt }, { baseDir: tempDir, apiClient, credentials });

      for (let index = 1; index <= 12; index += 1) await hook('UserPromptSubmit', `prompt ${index}`);
      await hook('PreCompact');
      await hook('UserPromptSubmit', 'prompt 13');
      await hook('UserPromptSubmit', 'prompt 14');
      await hook('SessionEnd');

      const [preCompact, sessionEnd] = listQueueItems(tempDir);
      assert.equal(preCompact?.captureTrigger, 'pre_compact');
      assert.equal(sessionEnd?.captureTrigger, 'session_end');
      const promptNumbers = (digestText: string) =>
        (JSON.parse(digestText) as DigestPayload).prompts?.map((prompt) => Number(prompt.replace('prompt ', '')));
      assert.deepEqual(promptNumbers(preCompact!.digestText), [3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
      // Queuing the first digest cleared its prompts from the ledger, so the second carries none of them again.
      assert.deepEqual(promptNumbers(sessionEnd!.digestText), [13, 14]);
    });

    it('enforces maximum UTF-8 byte limit on serialized payload', () => {
      const payload = buildDigestPayload({
        trigger: 'manual',
        workspaceId: 'ws-test',
        summary: 'Short valid summary',
      });
      const serialized = serializeDigestPayload(payload);
      assert.ok(Buffer.byteLength(serialized, 'utf8') <= MAX_DIGEST_BYTES);

      // Oversized payloads throw: ASCII hits the character cap first, multibyte text the byte cap.
      assert.throws(
        () => serializeDigestPayload({ ...payload, summary: 'A'.repeat(MAX_DIGEST_BYTES + 100) }),
        /exceeds max character cap/
      );
      assert.throws(
        () => serializeDigestPayload({ ...payload, summary: '界'.repeat(5_000) }),
        /exceeds max byte cap/
      );
    });

    it('mirrors the API digest caps and redaction exactly', { skip: MONOREPO_ONLY }, async () => {
      // Loaded at runtime: the CLI does not depend on @brainmcp/types, and a static
      // import would pull that package into the CLI's TypeScript program.
      const limitsUrl = pathToFileURL(path.resolve(import.meta.dirname, '../../../types/src/mcp-subscription-limits.ts')).href;
      const limits = await import(limitsUrl) as { MCP_SESSION_DIGEST_MAX_CHARS: number; MCP_SESSION_DIGEST_MAX_BYTES: number };
      assert.equal(MAX_DIGEST_CHARS, limits.MCP_SESSION_DIGEST_MAX_CHARS);
      assert.equal(MAX_DIGEST_BYTES, limits.MCP_SESSION_DIGEST_MAX_BYTES);
      // The API package cannot be imported here (database and Worker bindings), so
      // check from source that its `scrubDigestText` is the shared scrubber.
      const source = fs.readFileSync(path.resolve(import.meta.dirname, '../../../api/src/session-digests.ts'), 'utf8');
      assert.match(source, /^import \{[^}]*\bscrubDigestSecrets\b[^}]*\} from '@brainmcp\/agent-config';$/m);
      assert.match(
        source,
        /export function scrubDigestText\(value: string\): string \{\n {2}return scrubDigestSecrets\(value\);\n\}\n/,
        'scrubDigestText no longer delegates to scrubDigestSecrets; update serverDigestRedactionPreview and this test'
      );
      const samples = [
        'nothing secret here',
        `sk-${'a'.repeat(20)} ghp_${'b'.repeat(20)} xoxb-${'c'.repeat(20)} github_pat_${'d'.repeat(30)}`,
        `${'e'.repeat(24)}.${'f'.repeat(24)}.${'g'.repeat(24)} AKIA${'H'.repeat(16)}`,
        'password: hunter2hunter2 api-key=abcdefghij Secret = 0123456789 TOKEN:[redacted-secret]',
        String.raw`{"summary":"token=abc\\def passwd=\"quoted\" api_key=short"}`,
        `brain_sk_${'0'.repeat(64)} gho_${'i'.repeat(36)} sk_live_${'j'.repeat(24)} Bearer ${'k'.repeat(40)}`,
        JSON.stringify({ summary: '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----' }),
      ];
      for (const sample of samples) {
        assert.equal(serverDigestRedactionPreview(sample), scrubDigestSecrets(sample), sample);
      }
    });

    it('rejects digest text one unit over either server cap and accepts it at the cap', () => {
      assert.equal(digestTextLimitViolation('a'.repeat(MAX_DIGEST_CHARS)), null);
      assert.match(digestTextLimitViolation('a'.repeat(MAX_DIGEST_CHARS + 1)) ?? '', /character cap: 14001 > 14000/);
      // 3-byte characters reach the byte cap below the character cap.
      const atByteCap = '界'.repeat(Math.floor(MAX_DIGEST_BYTES / 3)) + 'a'.repeat(MAX_DIGEST_BYTES % 3);
      assert.equal(Buffer.byteLength(atByteCap, 'utf8'), MAX_DIGEST_BYTES);
      assert.equal(digestTextLimitViolation(atByteCap), null);
      assert.match(digestTextLimitViolation(`${atByteCap}a`) ?? '', /byte cap: 14337 > 14336/);
      // The server checks trimmed text, and again after its redaction.
      assert.equal(digestTextLimitViolation(` ${'a'.repeat(MAX_DIGEST_CHARS)} `), null);
      const grows = `token=${'x'.repeat(8)} `.repeat(Math.floor(MAX_DIGEST_CHARS / 15));
      assert.ok(grows.length <= MAX_DIGEST_CHARS);
      assert.match(digestTextLimitViolation(grows) ?? '', /after server redaction/);
    });

    it('trims an ASCII digest between the character and byte caps instead of sending it', () => {
      const paths = Array.from({ length: 50 }, (_, index) => `src/${String(index).padStart(2, '0')}-${'p'.repeat(170)}.ts`);
      const input = (summary: string) => ({ trigger: 'manual' as const, workspaceId: 'ws-test', host: 'claude-code', summary, paths });
      const plain = JSON.stringify(buildDigestPayload(input('a'.repeat(4_000))));
      assert.ok(plain.length < MAX_DIGEST_CHARS);
      // Each quote serializes as two characters, so this digest is 14,200 ASCII
      // characters untrimmed: under the byte cap, over the character cap.
      const quotes = 14_200 - plain.length;
      const summary = '"'.repeat(quotes) + 'a'.repeat(4_000 - quotes);
      const untrimmed = JSON.stringify({ ...JSON.parse(plain), summary });
      assert.equal(untrimmed.length, 14_200);
      assert.ok(Buffer.byteLength(untrimmed, 'utf8') <= MAX_DIGEST_BYTES);

      const payload = buildDigestPayload(input(summary));
      const serialized = serializeDigestPayload(payload);
      assert.ok(serialized.length <= MAX_DIGEST_CHARS, `${serialized.length} characters`);
      assert.equal(payload.summary, summary);
      assert.ok((payload.relativePaths?.length ?? 0) >= 45 && (payload.relativePaths?.length ?? 0) < 50);
    });

    it('leaves room for server redaction markers that outgrow the secrets they replace', () => {
      // The CLI scrub sees seven characters after `token=`; the JSON-escaped
      // backslash makes eight, so the server redacts and the text grows.
      const summary = String.raw`token=abc\def `.repeat(285);
      const paths = Array.from({ length: 50 }, (_, index) => `src/${String(index).padStart(2, '0')}-${'p'.repeat(170)}.ts`);
      const payload = buildDigestPayload({ trigger: 'manual', workspaceId: 'ws-test', summary, paths });
      const untrimmed = JSON.stringify({ ...payload, summary, relativePaths: paths });
      assert.ok(untrimmed.length <= MAX_DIGEST_CHARS && Buffer.byteLength(untrimmed, 'utf8') <= MAX_DIGEST_BYTES);
      assert.ok(serverDigestRedactionPreview(untrimmed).length > MAX_DIGEST_CHARS);

      const serialized = serializeDigestPayload(payload);
      assert.equal(digestTextLimitViolation(serialized), null);
      assert.ok(serverDigestRedactionPreview(serialized).length <= MAX_DIGEST_CHARS);
      assert.equal(payload.summary, summary);
    });

    it('caps the summary at 4,000 characters, not bytes, so a non-ASCII summary keeps its newest turn', () => {
      // A full transcript summary in Cyrillic: 3,800 characters, 7,600 bytes, newest turn last.
      const summary = `${'Ж'.repeat(3_790)}[3] newest`;
      assert.equal(Array.from(summary).length, 3_800);
      const payload = buildDigestPayload({ trigger: 'manual', workspaceId: 'ws-test', summary });
      assert.equal(payload.summary, summary);
      const longer = buildDigestPayload({ trigger: 'manual', workspaceId: 'ws-test', summary: '中'.repeat(4_001) });
      assert.equal(longer.summary, '中'.repeat(4_000));
    });

    it('cuts an escaped multibyte summary close to the cap on code-point boundaries', () => {
      // Control characters serialize as six-character escapes and emoji as
      // surrogate pairs, so this 4,000-byte summary is about 14,100 JSON
      // characters and 15,000 bytes: the cut lands inside the emoji run.
      const summary = '\u0001'.repeat(2_200) + '😀'.repeat(450);
      assert.equal(Buffer.byteLength(summary, 'utf8'), 4_000);
      const payload = buildDigestPayload({ trigger: 'manual', workspaceId: 'ws-test', summary });
      const serialized = serializeDigestPayload(payload);
      const bytes = Buffer.byteLength(serialized, 'utf8');
      assert.ok(serialized.length <= MAX_DIGEST_CHARS && bytes <= MAX_DIGEST_BYTES);
      // At most one emoji short of the binding cap: the search keeps the longest prefix that fits.
      assert.ok(bytes > MAX_DIGEST_BYTES - 4, `over-trimmed to ${bytes} bytes`);
      assert.ok(payload.summary?.isWellFormed());
      assert.ok(payload.summary?.endsWith('😀'));
      assert.ok(summary.startsWith(payload.summary ?? '\0'));
    });

    it('scrubs secret-shaped text and bounds the final JSON after multibyte expansion', () => {
      const payload = buildDigestPayload({
        trigger: 'manual',
        workspaceId: 'ws-test',
        summary: `token=super_secret_value_123456 ${'😀'.repeat(8_000)}`,
        paths: Array.from({ length: 100 }, (_, index) => `src/${index}-${'長'.repeat(400)}.ts`),
        prompts: Array.from({ length: 20 }, () => `api_key=secret_value_123456 ${'界'.repeat(2_000)}`),
        includePrompts: true,
      });
      const serialized = serializeDigestPayload(payload);
      assert.ok(Buffer.byteLength(serialized, 'utf8') <= MAX_DIGEST_BYTES);
      assert.doesNotMatch(serialized, /super_secret_value_123456|secret_value_123456/);
    });

    it('reads Git without taking the optional index lock a concurrent git command needs', (t) => {
      let hasGit = true;
      try {
        execFileSync('git', ['--version'], { stdio: 'ignore' });
      } catch {
        hasGit = false;
      }
      if (!hasGit) return t.skip('git is not installed');
      const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-capture-git-'));
      t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
      const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { stdio: 'ignore' });
      git('init', '--quiet');
      fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
      git('add', 'a.txt');
      git('commit', '--quiet', '-m', 'init');
      // Stale stat data makes `status` and `diff` refresh the index, which they write under index.lock unless told not to.
      fs.utimesSync(path.join(repo, 'a.txt'), new Date('2020-01-01T00:00:00Z'), new Date('2020-01-01T00:00:00Z'));
      const index = fs.readFileSync(path.join(repo, '.git', 'index'));
      const metadata = collectGitMetadata(repo, { trigger: 'manual' });
      assert.equal(metadata?.repository, path.basename(repo));
      assert.deepEqual(metadata?.diffStats, { filesChanged: 0, insertions: 0, deletions: 0 });
      assert.ok(fs.readFileSync(path.join(repo, '.git', 'index')).equals(index), 'the hook rewrote .git/index');
    });

    it('runs no repository fsmonitor command and ignores an inherited GIT_DIR', (t) => {
      try {
        execFileSync('git', ['--version'], { stdio: 'ignore' });
      } catch {
        return t.skip('git is not installed');
      }
      if (process.platform === 'win32') return t.skip('the fsmonitor fixture is a shell script');
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-capture-fsmonitor-'));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const repo = path.join(root, 'repo');
      const other = path.join(root, 'other');
      const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { stdio: 'ignore' });
      for (const [dir, content] of [[repo, 'a\n'], [other, 'b\n']] as const) {
        fs.mkdirSync(dir);
        git(dir, 'init', '--quiet');
        fs.writeFileSync(path.join(dir, 'a.txt'), content);
        git(dir, 'add', 'a.txt');
        git(dir, 'commit', '--quiet', '-m', 'init');
      }
      const marker = path.join(root, 'fsmonitor-ran');
      const hook = path.join(root, 'fsmonitor.sh');
      fs.writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
      git(repo, 'config', 'core.fsmonitor', hook);
      const metadata = collectGitMetadata(repo, { trigger: 'manual' });
      assert.ok(metadata?.diffStats, 'status and diff-index still ran');
      assert.equal(fs.existsSync(marker), false, 'the repository fsmonitor hook ran');

      const previous = process.env.GIT_DIR;
      process.env.GIT_DIR = path.join(other, '.git');
      t.after(() => {
        if (previous === undefined) delete process.env.GIT_DIR;
        else process.env.GIT_DIR = previous;
      });
      const repoCommit = execFileSync('git', ['-C', repo, 'rev-parse', '--short=12', 'HEAD'], { encoding: 'utf8', env: { ...process.env, GIT_DIR: path.join(repo, '.git') } }).trim();
      assert.equal(collectGitMetadata(repo, { trigger: 'manual' })?.commit, repoCommit, 'the working directory answers, not GIT_DIR');
    });

    it('collects only bounded Git labels and aggregate diff counts', () => {
      const outputs = new Map<string, string>([
        ['rev-parse --show-toplevel', '/private/work/project-alpha'],
        ['branch --show-current', 'feature/capture'],
        ['rev-parse --short=12 HEAD', 'abc123def456'],
        ['diff-index --numstat HEAD', '3\t1\tsrc/a.ts\n-\t-\tasset.bin'],
        ['status --porcelain=v1 --untracked-files=no', ' M src/a.ts\n M asset.bin'],
      ]);
      const metadata = collectGitMetadata('/ignored', {
        trigger: 'manual',
        runner: (args) => outputs.get(args.join(' ')) ?? '',
      });
      assert.deepEqual(metadata, {
        repository: 'project-alpha',
        branch: 'feature/capture',
        commit: 'abc123def456',
        diffStats: { filesChanged: 2, insertions: 3, deletions: 1 },
      });
      assert.doesNotMatch(JSON.stringify(metadata), /private\/work|src\/a\.ts|asset\.bin/);
    });

    function gitTimeout(): Error {
      return Object.assign(new Error('spawnSync git ETIMEDOUT: git -C /private/work/project-alpha status'), { code: 'ETIMEDOUT' });
    }

    function runtimeLog(baseDir: string): Array<{ event: string; metadata?: Record<string, unknown> }> {
      const file = path.join(baseDir, 'logs', 'runtime.log');
      if (!fs.existsSync(file)) return [];
      return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
    }

    for (const [failingStep, failure] of [['diff', 'timeout'], ['status', 'error']] as const) {
      it(`omits diffStats instead of reporting a clean tree when ${failingStep} fails (${failure})`, () => {
        const baseDir = createTempDir();
        const metadata = collectGitMetadata('/ignored', {
          trigger: 'session_end',
          baseDir,
          runner: (args) => {
            if (args[0] === (failingStep === 'diff' ? 'diff-index' : failingStep)) throw failure === 'timeout' ? gitTimeout() : new Error('git -C /private/work failed');
            if (args.join(' ') === 'rev-parse --show-toplevel') return '/private/work/project-alpha';
            if (args[0] === 'branch') return 'main';
            if (args[0] === 'rev-parse') return 'abc123def456';
            return '';
          },
        });
        assert.deepEqual(metadata, { repository: 'project-alpha', branch: 'main', commit: 'abc123def456' });
        assert.ok(!('diffStats' in (metadata ?? {})));
        const payload = buildDigestPayload({ trigger: 'session_end', workspaceId: 'ws-1', gitMetadata: metadata });
        assert.doesNotMatch(serializeDigestPayload(payload), /diffStats|filesChanged/);

        const entries = runtimeLog(baseDir);
        assert.equal(entries.length, 1);
        assert.equal(entries[0]?.event, 'capture_git_metadata_incomplete');
        assert.deepEqual(entries[0]?.metadata, { trigger: 'session_end', [failingStep]: failure });
        assert.doesNotMatch(JSON.stringify(entries), /private\/work/);
      });
    }

    it('keeps zero diffStats for a clean tree and logs nothing outside a repository', () => {
      const baseDir = createTempDir();
      const clean = collectGitMetadata('/ignored', {
        trigger: 'pre_compact',
        baseDir,
        runner: (args) => (args.join(' ') === 'rev-parse --show-toplevel' ? '/work/repo' : ''),
      });
      assert.deepEqual(clean?.diffStats, { filesChanged: 0, insertions: 0, deletions: 0 });
      const outside = collectGitMetadata('/ignored', {
        trigger: 'pre_compact',
        baseDir,
        runner: () => {
          throw Object.assign(new Error('not a git repository'), { status: 128 });
        },
      });
      assert.equal(outside, undefined);
      assert.deepEqual(runtimeLog(baseDir), []);
    });

    for (const trigger of ['pre_compact', 'session_end', 'manual'] as const) {
      it(`gives ${trigger} short label reads and its own longer diff/status limit`, () => {
        const timeouts = new Map<string, number>();
        collectGitMetadata('/ignored', {
          trigger,
          runner: (args, timeoutMs) => {
            timeouts.set(args[0] === 'rev-parse' ? args.join(' ') : args[0]!, timeoutMs);
            return args.join(' ') === 'rev-parse --show-toplevel' ? '/work/repo' : '';
          },
        });
        const budget = GIT_METADATA_BUDGETS[trigger];
        assert.equal(timeouts.size, 5);
        for (const label of ['rev-parse --show-toplevel', 'branch', 'rev-parse --short=12 HEAD']) {
          assert.equal(timeouts.get(label), budget.labelTimeoutMs, label);
        }
        assert.equal(timeouts.get('diff-index'), budget.statsTimeoutMs);
        assert.equal(timeouts.get('status'), budget.statsTimeoutMs);
        assert.ok(budget.statsTimeoutMs > budget.labelTimeoutMs);
      });
    }

    it('bounds the total time of hanging Git calls by the trigger budget', () => {
      const baseDir = createTempDir();
      const given: number[] = [];
      const started = Date.now();
      const metadata = collectGitMetadata('/ignored', {
        trigger: 'pre_compact',
        baseDir,
        runner: (args, timeoutMs) => {
          if (args.join(' ') === 'rev-parse --show-toplevel') return '/work/repo';
          // A hung call holds the event loop for its whole timeout, as execFileSync does.
          given.push(timeoutMs);
          const until = Date.now() + timeoutMs;
          while (Date.now() < until) { /* busy-wait */ }
          throw gitTimeout();
        },
      });
      const elapsed = Date.now() - started;
      assert.ok(given.reduce((sum, value) => sum + value, 0) <= GIT_METADATA_BUDGETS.pre_compact.totalMs, `granted ${given.join('+')} ms`);
      // The granted-time assertion above is the guarantee; wall-clock slack only catches gross
      // overruns and must tolerate a loaded machine (the busy-wait competes for CPU).
      assert.ok(elapsed < GIT_METADATA_BUDGETS.pre_compact.totalMs + 300, `took ${elapsed} ms`);
      assert.equal(metadata?.diffStats, undefined);
      assert.deepEqual(runtimeLog(baseDir)[0]?.metadata, {
        trigger: 'pre_compact', branch: 'timeout', commit: 'timeout', diff: 'timeout', status: 'timeout',
      });
    });

    it('never runs Git past the caller deadline', () => {
      const baseDir = createTempDir();
      const given: number[] = [];
      const runner = (args: string[], timeoutMs: number) => {
        given.push(timeoutMs);
        return args.join(' ') === 'rev-parse --show-toplevel' ? '/work/repo' : '';
      };
      collectGitMetadata('/ignored', { trigger: 'session_end', deadlineAt: Date.now() + 60, runner });
      assert.ok(given.length > 0 && given.every((timeoutMs) => timeoutMs <= 60), `granted ${given.join(', ')} ms`);

      given.length = 0;
      const late = collectGitMetadata('/ignored', { trigger: 'session_end', deadlineAt: Date.now() - 1, baseDir, runner });
      assert.equal(late, undefined);
      assert.deepEqual(given, []);
      assert.deepEqual(runtimeLog(baseDir)[0]?.metadata, { trigger: 'session_end', toplevel: 'timeout' });
    });
  });

  describe('AHI-076: Zero-Egress Required Assertions', () => {
    it('assertion 1: capture disabled plus every supported event produces zero digest requests/eligibility', () => {
      const prefs = {
        version: 1,
        consent: { captureEnabled: false, includePrompts: false, policyVersion: '2026-10-18.capture-v2' },
      } as const;

      const events = ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'PreCompact', 'Stop', 'SessionEnd', 'session_start', 'session_end'];
      for (const ev of events) {
        assert.equal(isCaptureEligible(ev, prefs), false, `Event ${ev} should not be capture-eligible when disabled`);
      }
    });

    it('assertion 2: Stop plus capture enabled produces zero digest requests (never captures)', () => {
      const prefs = {
        version: 1,
        consent: { captureEnabled: true, includePrompts: true, policyVersion: '2026-10-18.capture-v2' },
      } as const;

      assert.equal(isCaptureEligible('Stop', prefs), false);
      assert.equal(isCaptureEligible('stop', prefs), false);
      assert.equal(isCaptureEligible('SessionStop', prefs), false);
    });

    it('assertion 3: default SessionStart/UserPromptSubmit behavior never transmits prompt text', () => {
      const payload = buildDigestPayload({
        trigger: 'session_end',
        workspaceId: 'ws-1',
        prompts: ['user query'],
        includePrompts: false, // Default is false!
      });
      assert.equal(payload.prompts, undefined);
    });

    it('assertion 4: project config cannot enable capture (only user preferences can)', () => {
      const tempDir = createTempDir();
      fs.writeFileSync(
        path.join(tempDir, '.brainmcp.json'),
        JSON.stringify({ captureEnabled: true, includePrompts: true }),
        'utf8'
      );
      const prefs = readPreferences(tempDir);
      assert.equal(prefs?.consent?.captureEnabled, undefined);
      const project = readProjectCaptureRestrictions(tempDir);
      assert.equal(project.captureDisabled, false);
      assert.equal(
        isCaptureEligible('SessionEnd', { version: 1, consent: { captureEnabled: false, includePrompts: false, policyVersion: '2026-10-18.capture-v2' } }, project),
        false
      );
    });

    it('assertion 4c: a symlinked root still honors the opt-out beside the binding it resolves to', () => {
      const tempDir = createTempDir();
      const project = path.join(tempDir, 'outer', 'project');
      fs.mkdirSync(path.join(project, 'src'), { recursive: true });
      fs.writeFileSync(path.join(project, '.brainmcp.json'), JSON.stringify({ workspaceId: 'e1da9473-fa61-407d-ada9-0b0df4713a11', captureEnabled: false }), 'utf8');
      const link = path.join(tempDir, 'link');
      fs.symlinkSync(path.join(project, 'src'), link);
      assert.equal(readProjectCaptureRestrictions(link).captureDisabled, true);
    });

    it("skips another account's opt-out in a world-writable ancestor, as the binding walk does", (t) => {
      if (process.platform === 'win32' || typeof process.getuid !== 'function') return t.skip('POSIX ownership only');
      const tempDir = createTempDir();
      const shared = path.join(tempDir, 'shared');
      const project = path.join(shared, 'project');
      fs.mkdirSync(project, { recursive: true });
      fs.writeFileSync(path.join(shared, '.brainmcp.json'), JSON.stringify({ captureEnabled: false }), 'utf8');
      // The file stays this test's; another account is simulated by the current uid.
      const ownUid = process.getuid();
      const realGetuid = process.getuid;
      process.getuid = () => ownUid + 1;
      t.after(() => { process.getuid = realGetuid; });
      fs.chmodSync(shared, 0o1777);
      assert.equal(readProjectCaptureRestrictions(project).captureDisabled, false);
      fs.chmodSync(shared, 0o755);
      assert.equal(readProjectCaptureRestrictions(project).captureDisabled, true);
    });

    it('assertion 4b: project config can disable capture even when the user enabled it', async () => {
      const tempDir = createTempDir();
      fs.writeFileSync(
        path.join(tempDir, '.brainmcp.json'),
        JSON.stringify({ captureEnabled: false }),
        'utf8'
      );
      writePreferences(
        {
          version: 1,
          consent: {
            captureEnabled: true,
            includePrompts: false,
            policyVersion: '2026-10-18.capture-v2',
          },
          enabledWorkspaceId: 'e1da9473-fa61-407d-ada9-0b0df4713a11',
        },
        tempDir
      );
      const project = readProjectCaptureRestrictions(tempDir);
      assert.equal(project.captureDisabled, true);
      const res = await dispatchHookEvent(
        {
          client: 'claude-code',
          event: 'SessionEnd',
          sessionKey: 's_project_restrict',
          cwd: tempDir,
          assistantText: 'should not queue',
        },
        { baseDir: tempDir }
      );
      assert.equal(res.handled, true);
      assert.equal(listQueueItems(tempDir).length, 0);
    });

    it('assertion 5: disable prevents dispatch immediately, including queued automatic slices', async () => {
      const tempDir = createTempDir();
      await captureEnable({ baseDir: tempDir, apiClient: await authorizedCaptureApiClient() });
      enqueueCaptureItem(
        {
          digestId: 'digest-002',
          captureTrigger: 'pre_compact',
          workspaceId: 'ws-1',
          policyVersion: '2026-10-18.capture-v2',
          digestText: 'synthetic digest text',
        },
        tempDir
      );

      // Immediately disable
      await captureDisable({ baseDir: tempDir });
      const items = listQueueItems(tempDir);
      assert.equal(items[0].captureTrigger, 'pre_compact');
      assert.equal(items[0].status, 'cancelled');
    });

    it('assertion 6: capture now --dry-run performs zero requests and shows bounded field set', async () => {
      const tempDir = createTempDir();
      enableCapture({ baseDir: tempDir, includePrompts: false, workspaceId: 'e1da9473-fa61-407d-ada9-0b0df4713a11' });
      await recordSessionEvent({
        baseDir: tempDir,
        sessionKey: 'manual-dry-run',
        workspaceId: 'e1da9473-fa61-407d-ada9-0b0df4713a11',
        captureRevision: 1,
        projectKey: captureProjectKey(tempDir),
        isMeaningful: true,
        editedPath: 'src/real-change.ts',
        assistantSummary: 'Actual bounded ledger summary',
      });
      // A temp cwd: the project-binding lookup walks up from cwd, never from this checkout.
      const result = await captureNow({ baseDir: tempDir, cwd: tempDir, dryRun: true, apiClient: await authorizedCaptureApiClient() }) as CommandResult<DryRunData>;
      assert.equal(result.exitCode, 0);
      assert.equal(result.data.dryRun, true);
      assert.equal(result.data.requestsSent, 0);
      assert.match(result.data.message, /Zero network requests were made/);
      assert.ok(result.data.payload.clientDigestId);
      assert.equal(result.data.payload.trigger, 'manual');
      assert.equal(result.data.payload.summary, 'Actual bounded ledger summary');
      assert.deepEqual(result.data.payload.relativePaths, ['src/real-change.ts']);
    });

    it('uses Cursor stable summary and sessionEnd boundaries after explicit capture consent', async () => {
      const tempDir = createTempDir();
      const apiClient = await authorizedCaptureApiClient();
      await captureEnable({ baseDir: tempDir, apiClient });
      await dispatchHookEvent(
        {
          client: 'cursor',
          event: 'afterAgentResponse',
          sessionKey: 'cursor-capture',
          assistantText: 'Stable Cursor summary',
          model: 'synthetic-model',
        },
        { baseDir: tempDir, apiClient }
      );
      await dispatchHookEvent(
        {
          client: 'cursor',
          event: 'sessionEnd',
          sessionKey: 'cursor-capture',
          status: 'completed',
        },
        { baseDir: tempDir, apiClient }
      );
      const queue = listQueueItems(tempDir);
      assert.equal(queue.length, 1);
      const payload = JSON.parse(queue[0]!.digestText);
      assert.equal(payload.host, 'cursor');
      assert.equal(payload.model, 'synthetic-model');
      assert.equal(payload.summary, 'Stable Cursor summary');
    });
  });
});

describe('manual capture project binding and dry-run gates', () => {
  const workspaceId = 'e1da9473-fa61-407d-ada9-0b0df4713a11';
  const otherWorkspaceId = 'a1da9473-fa61-407d-ada9-0b0df4713a11';
  async function fixture(includePrompts = false) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-capture-gates-'));
    enableCapture({ baseDir: dir, workspaceId, includePrompts });
    await recordSessionEvent({ baseDir: dir, sessionKey: 'gate-test', projectKey: captureProjectKey(dir), workspaceId, captureRevision: 1, isMeaningful: true, assistantSummary: 'Bounded activity', contentRoots: [dir], persistPrompts: includePrompts, prompt: 'Check the migration' });
    const store = new MemoryCredentialStore();
    await store.set({ version: 1, authType: 'oauth', accessToken: 'synthetic', authorizationId: 'synthetic-authorization', scopes: ['digests:write'], workspaces: [workspaceId], updatedAt: new Date().toISOString() });
    let requests = 0;
    const apiClient = new ApiClient({ store, fetchFn: (() => { requests += 1; throw new Error('No network allowed'); }) as typeof fetch });
    return { dir, store, apiClient, requests: () => requests };
  }
  for (const dryRun of [true, false]) {
    for (const [label, policy] of [
      ['another workspace', { workspaceId: otherWorkspaceId }],
      ['an invalid workspaceId', { workspaceId: 'invalid' }],
      ['a workspaceId that is not a string', { workspaceId: null }],
    ] as const) {
      it(`refuses a project binding to ${label} before ${dryRun ? 'preview' : 'enqueue or any request'}`, async () => {
        const f = await fixture();
        const configPath = path.join(f.dir, '.brainmcp.json');
        fs.writeFileSync(configPath, JSON.stringify(policy));
        const result = await captureNow({ baseDir: f.dir, cwd: f.dir, apiClient: f.apiClient, dryRun });
        assert.equal(result.exitCode, 4); assert.equal(f.requests(), 0); assert.equal(listQueueItems(f.dir).length, 0);
        const { message } = result.data as { message: string };
        assert.ok(message.includes(configPath), message);
        if (policy.workspaceId === otherWorkspaceId) {
          assert.ok(message.includes(otherWorkspaceId) && message.includes(workspaceId), message);
        } else {
          assert.match(message, /has no valid workspaceId \(it is not a workspace UUID/);
        }
      });
    }
  }
  it('previews the stored slice and earlier manual items without changing the queue or retrying', async () => {
    const f = await fixture(true);
    const options = { baseDir: f.dir, cwd: f.dir, apiClient: f.apiClient };
    const fresh = await captureNow({ ...options, dryRun: true }) as CommandResult<DryRunData>;
    const first = await captureNow(options);
    const [saved] = listQueueItems(f.dir);
    assert.ok(saved);
    const original = JSON.parse(saved.digestText) as DigestPayload;
    assert.equal(original.summary, 'Bounded activity');
    assert.deepEqual(original.prompts, ['Check the migration']);
    assert.equal(fresh.data.payload.clientDigestId, saved.digestId);
    assert.notEqual(first.exitCode, 0);
    const requests = f.requests();
    assert.ok(requests > 0);
    const backlog = {
      workspaceId, captureTrigger: 'manual' as const, authorizationId: 'synthetic-authorization',
      consentRevision: 1, policyVersion: CAPTURE_POLICY_VERSION, projectRoots: [f.dir],
    };
    enqueueCaptureItem({ ...backlog, digestId: 'earlier', contentRootsComplete: true, digestText: 'Earlier eligible summary' }, f.dir);
    // Queue shape written by the older preview, even for prompts originally typed below the root.
    enqueueCaptureItem({ ...backlog, digestId: 'legacy', digestText: JSON.stringify({ host: 'manual-cli', prompts: ['Legacy prompt'] }) }, f.dir);
    const before = listQueueItems(f.dir);
    const preview = await captureNow({ ...options, dryRun: true }) as CommandResult<DryRunData & {
      additionalManualItems: Array<{ digestId: string; blocked?: string; payload?: unknown }>;
    }>;
    assert.equal(preview.exitCode, 0);
    assert.deepEqual(preview.data.payload, original);
    assert.equal(preview.data.requestsSent, 0);
    assert.equal(preview.data.additionalManualItems.find((item) => item.digestId === 'earlier')?.payload, 'Earlier eligible summary');
    const legacy = preview.data.additionalManualItems.find((item) => item.digestId === 'legacy');
    assert.match(legacy?.blocked ?? '', /source folders cannot be verified/);
    assert.equal(legacy?.payload, undefined);
    assert.deepEqual(listQueueItems(f.dir), before);
    assert.equal(f.requests(), requests);

    updateQueueItem(saved.digestId, { nextRetryAt: undefined }, f.dir);
    const sent: Array<{ clientDigestId: string; digestText: string }> = [];
    const online = new ApiClient({ store: f.store, fetchFn: async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)));
      return Response.json({ ok: true });
    } });
    const retried = await captureNow({ ...options, apiClient: online });
    assert.equal(retried.exitCode, 0);
    assert.deepEqual(sent.map((body) => body.clientDigestId), [saved.digestId, 'earlier']);
    assert.deepEqual(JSON.parse(sent[0]!.digestText), preview.data.payload);
    assert.equal(sent[1]!.digestText, 'Earlier eligible summary');
  });

  it('refuses preview and delivery of a pre-marker manual slice even with a recorded root', async () => {
    const f = await fixture();
    const options = { baseDir: f.dir, cwd: f.dir, apiClient: f.apiClient };
    await captureNow(options);
    const [saved] = listQueueItems(f.dir);
    assert.ok(saved);
    const file = path.join(f.dir, 'queue', saved.digestId + '.json');
    const legacy = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete legacy.contentRootsComplete;
    delete legacy.promptRoots;
    delete legacy.nextRetryAt;
    legacy.digestText = JSON.stringify({ host: 'manual-cli', prompts: ['Legacy prompt'] });
    fs.writeFileSync(file, JSON.stringify(legacy));
    const calls = f.requests();
    for (const dryRun of [true, false]) {
      const result = await captureNow({ ...options, dryRun }) as CommandResult<{ message: string; payload?: unknown }>;
      assert.equal(result.exitCode, CLI_EXIT_CODES.PERMISSION_DENIED);
      assert.match(result.data.message, /Record fresh activity with current hooks/);
      assert.equal(result.data.payload, undefined);
      assert.equal(f.requests(), calls);
    }
    const flush = await flushCaptureQueue({ baseDir: f.dir, apiClient: f.apiClient, includeManual: true, digestIds: [saved.digestId] });
    assert.equal(flush.requests, 0);
    assert.equal(f.requests(), calls);
  });

  it('treats a file with only policy keys (what unbind leaves) as unbound, and still honors its opt-out', async () => {
    const f = await fixture();
    const configPath = path.join(f.dir, '.brainmcp.json');
    fs.writeFileSync(configPath, JSON.stringify({ includePrompts: false }));
    const preview = await captureNow({ baseDir: f.dir, cwd: f.dir, apiClient: f.apiClient, dryRun: true });
    assert.equal(preview.exitCode, 0, JSON.stringify(preview.data));
    assert.equal((preview.data as DryRunData).payload.workspaceId, workspaceId);

    fs.writeFileSync(configPath, JSON.stringify({ captureEnabled: false }));
    const refused = await captureNow({ baseDir: f.dir, cwd: f.dir, apiClient: f.apiClient, dryRun: true });
    assert.equal(refused.exitCode, 4);
    assert.match((refused.data as { message: string }).message, /restricted by project policy/);
    assert.equal(f.requests(), 0); assert.equal(listQueueItems(f.dir).length, 0);
  });
  it('checks and records every folder the ledger recorded activity under, not only the cwd', async () => {
    const f = await fixture();
    const subfolder = path.join(f.dir, 'packages', 'app');
    fs.mkdirSync(subfolder, { recursive: true });
    await recordSessionEvent({ baseDir: f.dir, sessionKey: 'gate-test', workspaceId, captureRevision: 1, isMeaningful: true,
      assistantSummary: 'Work in the app package', contentRoots: [f.dir, subfolder] });
    fs.writeFileSync(path.join(subfolder, '.brainmcp.json'), JSON.stringify({ capture: false }));
    const refused = await captureNow({ baseDir: f.dir, cwd: f.dir, apiClient: f.apiClient, dryRun: true });
    assert.equal(refused.exitCode, 4);
    assert.match((refused.data as { message: string }).message, /restricted by project policy/);

    fs.rmSync(path.join(subfolder, '.brainmcp.json'));
    await captureNow({ baseDir: f.dir, cwd: f.dir, apiClient: f.apiClient });
    const [queued] = listQueueItems(f.dir);
    assert.deepEqual([...queued!.projectRoots!].sort(), [path.resolve(f.dir), path.resolve(subfolder)].sort());
  });
  it('refuses a ledger an older runtime wrote, whose text has no recorded folders, until a hook starts a fresh slice', async () => {
    const f = await fixture();
    const ledger = await recordSessionEvent({ baseDir: f.dir, sessionKey: 'gate-test', workspaceId, captureRevision: 1, isMeaningful: true,
      assistantSummary: 'Work from before the upgrade', contentRoots: [f.dir] });
    const legacy: Partial<typeof ledger> = { ...ledger };
    delete legacy.provenanceTracked;
    delete legacy.contentRoots;
    saveSessionLedger('gate-test', legacy as typeof ledger, f.dir);
    const refused = await captureNow({ baseDir: f.dir, cwd: f.dir, apiClient: f.apiClient, dryRun: true });
    assert.equal(refused.exitCode, 4);
    const message = (refused.data as { message: string }).message;
    assert.match(message, /an older brainmcp hook runtime wrote this session's ledger/);
    // Upgrading the CLI leaves the hooks on their runtime, so the message names what refreshes it.
    assert.match(message, /run `brainmcp init` again for the host .* or update the BrainMCP plugin/);

    await recordSessionEvent({ baseDir: f.dir, sessionKey: 'gate-test', workspaceId, captureRevision: 1, isMeaningful: true,
      assistantSummary: 'Work after the upgrade', contentRoots: [f.dir] });
    const preview = await captureNow({ baseDir: f.dir, cwd: f.dir, apiClient: f.apiClient, dryRun: true });
    assert.equal(preview.exitCode, 0);
    assert.equal((preview.data as DryRunData).payload.summary, 'Work after the upgrade');
  });
  for (const dryRun of [true, false]) {
    it(`reports a grant marked for re-login as signed out${dryRun ? ' in a dry run' : ''}`, async () => {
      const f = await fixture();
      const creds = await f.store.get();
      await f.store.set({ ...creds!, reauthRequired: { reason: 'refresh_rejected', oauthError: 'invalid_grant', detectedAt: new Date().toISOString() } });
      const result = await captureNow({ baseDir: f.dir, cwd: f.dir, apiClient: f.apiClient, dryRun });
      assert.equal(result.exitCode, 3);
      assert.match((result.data as { message: string }).message, /Sign-in expired or was revoked; run `brainmcp login --capture-digests`/);
      assert.equal(f.requests(), 0); assert.equal(listQueueItems(f.dir).length, 0);
    });
  }
  it('requires workspace, consent, matching ledger and local auth before a zero-network preview', async () => {
    const f = await fixture();
    let result = await captureNow({ baseDir: f.dir, cwd: f.dir, apiClient: f.apiClient, dryRun: true });
    assert.equal(result.exitCode, 0); assert.equal((result.data as DryRunData).payload.workspaceId, workspaceId);
    await f.store.clear();
    result = await captureNow({ baseDir: f.dir, cwd: f.dir, apiClient: f.apiClient, dryRun: true });
    assert.equal(result.exitCode, 3);
    await captureDisable({ baseDir: f.dir });
    result = await captureNow({ baseDir: f.dir, cwd: f.dir, apiClient: f.apiClient, dryRun: true });
    assert.equal(result.exitCode, 4); assert.equal(f.requests(), 0); assert.equal(listQueueItems(f.dir).length, 0);
  });
});


describe('manual dry-run complete gates', () => {
  const workspaceId = 'e1da9473-fa61-407d-ada9-0b0df4713a11';
  it('requires a workspace, honors project captureDisabled, and refuses mismatched ledger consent', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-capture-full-gates-'));
    const store = new MemoryCredentialStore(); let requests = 0;
    await store.set({ version: 1, authType: 'oauth', accessToken: 'synthetic', authorizationId: 'auth', scopes: ['digests:write'], workspaces: [workspaceId], updatedAt: new Date().toISOString() });
    const apiClient = new ApiClient({ store, fetchFn: (() => { requests++; throw new Error('No network'); }) as typeof fetch });
    enableCapture({ baseDir: dir });
    await recordSessionEvent({ baseDir: dir, sessionKey: 'missing-workspace', projectKey: captureProjectKey(dir), captureRevision: 1, isMeaningful: true, assistantSummary: 'bounded' });
    assert.equal((await captureNow({ baseDir: dir, cwd: dir, apiClient, dryRun: true })).exitCode, 5);
    enableCapture({ baseDir: dir, workspaceId });
    assert.equal((await captureNow({ baseDir: dir, cwd: dir, apiClient, dryRun: true })).exitCode, 4);
    await recordSessionEvent({ baseDir: dir, sessionKey: 'matching-workspace', projectKey: captureProjectKey(dir), workspaceId, captureRevision: readPreferences(dir)!.consent.revision, isMeaningful: true, assistantSummary: 'bounded' });
    fs.writeFileSync(path.join(dir, '.brainmcp.json'), JSON.stringify({ workspaceId, capture: false }));
    assert.equal((await captureNow({ baseDir: dir, cwd: dir, apiClient, dryRun: true })).exitCode, 4);
    assert.equal(requests, 0); assert.equal(listQueueItems(dir).length, 0);
  });
  it('uses configuration exit 5 when multi-workspace auth has no default', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-capture-no-default-'));
    const store = new MemoryCredentialStore();
    await store.set({ version: 1, authType: 'oauth', accessToken: 'synthetic', authorizationId: 'auth', scopes: ['digests:write'], workspaces: [workspaceId, 'a1da9473-fa61-407d-ada9-0b0df4713a11'], updatedAt: new Date().toISOString() });
    assert.equal((await captureEnable({ baseDir: dir, apiClient: new ApiClient({ store }) })).exitCode, 5);
  });
});

describe('capture policy version re-consent (C4)', () => {
  const workspaceId = '10000000-0000-4000-8000-0000000000c4';
  const oldConsent = (baseDir: string) => writePreferences({
    version: 1,
    consent: { captureEnabled: true, includePrompts: false, policyVersion: '2026-09-02.capture-v1', revision: 1 },
    enabledWorkspaceId: workspaceId,
  }, baseDir);

  it('discloses the closing assistant replies capture uploads', () => {
    assert.match(CAPTURE_DISCLOSURE, /closing assistant message of each of the latest 3 turns/);
    assert.match(CAPTURE_DISCLOSURE, /1,500 characters each/);
    assert.doesNotMatch(CAPTURE_DISCLOSURE, /Prompts, transcripts, file contents, and tool payloads are excluded/);
    assert.notEqual(CAPTURE_POLICY_VERSION, '2026-09-02.capture-v1');
  });

  it('pauses capture until the user accepts the current policy, and doctor says how', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-reconsent-'));
    try {
      oldConsent(baseDir);
      const prefs = readPreferences(baseDir);
      assert.equal(captureConsentActive(prefs), false);
      assert.equal(captureConsentOutdated(prefs), true);
      assert.equal(isCaptureEligible('SessionEnd', prefs), false);

      const consent = checkConsentPreferences(baseDir);
      assert.equal(consent.passed, false);
      assert.match(consent.detail, /capture paused/);
      assert.match(consent.repairGuidance ?? '', /brainmcp capture enable/);

      const status = captureStatus({ baseDir }) as CommandResult<{ reconsentRequired: boolean; currentPolicyVersion: string }>;
      assert.equal(status.data.reconsentRequired, true);
      assert.equal(status.data.currentPolicyVersion, CAPTURE_POLICY_VERSION);

      // A queued item is not sent under the old consent.
      enqueueCaptureItem({ digestId: 'old-consent', workspaceId, authorizationId: 'grant', consentRevision: 1,
        captureTrigger: 'session_end', policyVersion: '2026-09-02.capture-v1', digestText: 'summary', projectRoots: [baseDir] }, baseDir);
      let requests = 0;
      const store = new MemoryCredentialStore();
      await store.set({ version: 1, authType: 'oauth', userId: 'u', accessToken: 't', authorizationId: 'grant',
        scopes: ['digests:write'], workspaces: [workspaceId], updatedAt: new Date().toISOString() });
      const apiClient = new ApiClient({ store, apiUrl: 'https://fixture.invalid', fetchFn: async () => { requests += 1; return Response.json({ ok: true }); } });
      const flushed = await flushCaptureQueue({ apiClient, baseDir, allowAutomatic: true });
      assert.equal(flushed.sent, 0);
      assert.equal(requests, 0);

      // Re-consent records the current version and resumes capture.
      enableCapture({ baseDir, workspaceId });
      const after = readPreferences(baseDir);
      assert.equal(after?.consent.policyVersion, CAPTURE_POLICY_VERSION);
      assert.equal(captureConsentActive(after), true);
      assert.equal(checkConsentPreferences(baseDir).passed, true);
    } finally {
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });
});
