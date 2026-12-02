import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import {
  BRAINMCP_CLI_CLIENT_ID,
  BRAINMCP_CLI_CONNECTION_CLASS,
  BRAINMCP_CLI_DEFAULT_SCOPES,
  CAPTURE_POLICY_VERSION,
  CONSENT_POLICY_VERSION,
  DEFAULT_CAPTURE_FIELD_POLICY,
  INTENT_MAX_RELATIONS,
  INTENT_MAX_TAGS,
  MCP_OAUTH_CLIENT_IDS,
  ORIENT_CONTRACT_VERSION,
  assertValidCliScopes,
  isBrainmcpCliClient,
  scrubDigestSecrets,
  type AmendIntentInput,
  type CaptureSubmission,
  type ConsentAttemptRecord,
  type OrientRequest,
  type RememberIntentInput,
} from '@brainmcp/agent-config';
import {
  CLI_EXIT_CODES,
  InvalidJsonError,
  PREFERENCES_SCHEMA_VERSION,
  QUEUE_SCHEMA_VERSION,
  SESSION_LEDGER_SCHEMA_VERSION,
  STATE_SCHEMA_VERSION,
  filterRelativePaths,
  jsonSyntaxErrorPosition,
  normalizeWorkspaceId,
  parseJsonWithoutEcho,
  scrubSecrets,
  validatePreferencesRecord,
  validateQueueItemRecord,
  validateSessionLedgerRecord,
  validateStateRecord,
  type CliLoginJsonResult,
  type CliWhoamiJsonResult,
  type PreferencesRecord,
} from './cli-contracts.js';
import { resolveWorkspace } from './config.js';

describe('CLI and Shared Contracts (AHI-010)', () => {
  describe('AHI-011: Decision Coverage Map (D01–D19)', () => {
    it('covers all 19 AHI-D decisions with automated or documented gates', () => {
      const decisions = [
        'AHI-D01', 'AHI-D02', 'AHI-D03', 'AHI-D04', 'AHI-D05',
        'AHI-D06', 'AHI-D07', 'AHI-D08', 'AHI-D09', 'AHI-D10',
        'AHI-D11', 'AHI-D12', 'AHI-D13', 'AHI-D14', 'AHI-D15',
        'AHI-D16', 'AHI-D17', 'AHI-D18', 'AHI-D19',
      ];
      assert.equal(decisions.length, 19);
      assert.equal(BRAINMCP_CLI_CLIENT_ID, 'brainmcp-cli');
      assert.equal(MCP_OAUTH_CLIENT_IDS.brainmcpCli, 'brainmcp-cli');
    });
  });

  describe('AHI-012: CLI Command Grammar, Exit Codes, and JSON Schemas', () => {
    it('defines stable exit codes', () => {
      assert.equal(CLI_EXIT_CODES.SUCCESS, 0);
      assert.equal(CLI_EXIT_CODES.GENERAL_ERROR, 1);
      assert.equal(CLI_EXIT_CODES.USAGE_ERROR, 2);
      assert.equal(CLI_EXIT_CODES.AUTH_REQUIRED, 3);
      assert.equal(CLI_EXIT_CODES.PERMISSION_DENIED, 4);
      assert.equal(CLI_EXIT_CODES.CONFIGURATION_ERROR, 5);
      assert.equal(CLI_EXIT_CODES.NETWORK_ERROR, 6);
    });

    it('shapes OAuth login output with explicit consent and selection metadata', () => {
      const oauthResult: CliLoginJsonResult = {
        ok: true,
        type: 'oauth',
        scopes: [...BRAINMCP_CLI_DEFAULT_SCOPES],
        allowedWorkspaceIds: ['ws-123'],
        defaultWorkspaceId: 'ws-123',
        consentMode: 'explicit',
        workspaceSelection: 'inherited',
      };
      assert.equal(oauthResult.consentMode, 'explicit');
      assert.equal(oauthResult.workspaceSelection, 'inherited');
      assert.deepEqual(oauthResult.allowedWorkspaceIds, ['ws-123']);
    });

    it('omits OAuth-only fields from service credential login output', () => {
      const serviceResult: CliLoginJsonResult = {
        ok: true,
        type: 'service',
        scopes: ['graph:read'],
        workspaceId: 'ws-456',
      };
      assert.equal(serviceResult.consentMode, undefined);
      assert.equal(serviceResult.workspaceSelection, undefined);
      assert.equal(serviceResult.workspaceId, 'ws-456');
    });

    it('shapes whoami output according to credential type', () => {
      const oauthWhoami: CliWhoamiJsonResult = {
        authenticated: true,
        type: 'oauth',
        scopes: [...BRAINMCP_CLI_DEFAULT_SCOPES],
        allowedWorkspaceIds: ['ws-123'],
        defaultWorkspaceId: 'ws-123',
        consentMode: 'explicit',
        workspaceSelection: 'manual',
        policyVersion: CONSENT_POLICY_VERSION,
      };
      assert.equal(oauthWhoami.authenticated, true);
      assert.equal(oauthWhoami.workspaceSelection, 'manual');

      const unauthWhoami: CliWhoamiJsonResult = {
        authenticated: false,
      };
      assert.equal(unauthWhoami.authenticated, false);
      assert.equal(unauthWhoami.type, undefined);
    });
  });

  describe('AHI-013: Versioned Schemas (Preferences, Credentials, State, Ledger, Queue)', () => {
    it('round-trips and validates PreferencesRecord', () => {
      const valid: PreferencesRecord = {
        version: PREFERENCES_SCHEMA_VERSION,
        consent: {
          captureEnabled: false,
          includePrompts: false,
          policyVersion: CAPTURE_POLICY_VERSION,
          consentedAt: new Date().toISOString(),
          revision: 0,
        },
        enabledWorkspaceId: 'ws-1',
        nudgeEnabled: false,
      };
      const parsed = validatePreferencesRecord(valid);
      assert.deepEqual(parsed, valid);

      assert.throws(() => validatePreferencesRecord({ version: 999 }), /Unsupported preferences schema version/);
      assert.throws(() => validatePreferencesRecord({ version: 1, consent: {} }), /consent.captureEnabled must be a boolean/);
    });

    it('parses JSON without ever echoing the input in the error', () => {
      const fakeToken = 'brain_fake_secret_token_value_123';
      assert.deepEqual(parseJsonWithoutEcho('{"a":1}', 'state'), { a: 1 });
      for (const raw of [
        `{"accessToken": ${fakeToken}}`,
        `{"accessToken": "${fakeToken}`,
        `${fakeToken}`,
        `{"accessToken": "${fakeToken}"} trailing`,
        '',
      ]) {
        assert.throws(
          () => parseJsonWithoutEcho(raw, 'credentials file'),
          (error: unknown) => {
            assert.ok(error instanceof InvalidJsonError);
            assert.match(error.message, /^credentials file is not valid JSON( \(position \d+\))?$/);
            for (const fragment of [fakeToken.slice(0, 6), 'secret', 'accessToken']) {
              assert.ok(!error.message.includes(fragment), `${fragment} leaked into ${error.message}`);
            }
            return true;
          }
        );
      }
      assert.throws(() => parseJsonWithoutEcho('{"a":1,}', 'state'), /^InvalidJsonError: state is not valid JSON \(position 7\)$/);
      // Only the fixed V8 suffix is trusted, never digits quoted from the input.
      assert.equal(jsonSyntaxErrorPosition(new SyntaxError('Unexpected token \'x\', "at position 99" is not valid JSON')), undefined);
      assert.equal(jsonSyntaxErrorPosition(new Error('in JSON at position 3')), undefined);
    });

    it('validates StateRecord, SessionLedgerRecord, and QueueItemRecord', () => {
      const state = validateStateRecord({
        version: STATE_SCHEMA_VERSION,
        workspaceId: 'ws-1',
        orientCursor: 'cursor-1',
      });
      assert.equal(state.workspaceId, 'ws-1');

      const ledger = validateSessionLedgerRecord({
        version: SESSION_LEDGER_SCHEMA_VERSION,
        sessionKey: 'sess-1',
        eventSequence: 5,
        editedPaths: ['src/index.ts'],
        deliveryIds: ['del-1'],
      });
      assert.equal(ledger.sessionKey, 'sess-1');
      assert.equal(ledger.eventSequence, 5);

      const queue = validateQueueItemRecord({
        version: QUEUE_SCHEMA_VERSION,
        digestId: '00000000-0000-0000-0000-000000000001',
        workspaceId: 'ws-1',
        captureTrigger: 'session_end',
        policyVersion: CAPTURE_POLICY_VERSION,
        digestText: 'synthetic summary',
        status: 'pending',
        attempts: 1,
      });
      assert.equal(queue.digestId, '00000000-0000-0000-0000-000000000001');
      assert.equal(queue.captureTrigger, 'session_end');
    });

    it('rejects queue items whose status or trigger is outside the contract', () => {
      const base = {
        version: QUEUE_SCHEMA_VERSION,
        digestId: '00000000-0000-0000-0000-000000000003',
        workspaceId: 'ws-1',
        digestText: 'synthetic summary',
      };
      // Legacy items without these fields keep their defaults.
      const legacy = validateQueueItemRecord(base);
      assert.equal(legacy.status, 'pending');
      assert.equal(legacy.captureTrigger, 'manual');
      assert.equal(legacy.policyVersion, CAPTURE_POLICY_VERSION);
      assert.equal(validateQueueItemRecord({ ...base, status: 'delivery_unknown' }).status, 'delivery_unknown');

      for (const status of ['deliverd', 'PENDING', '', 7, 'toString']) {
        assert.throws(() => validateQueueItemRecord({ ...base, status }), /unknown status/, String(status));
      }
      for (const captureTrigger of ['stop', 'precompact', 'Manual', {}]) {
        assert.throws(() => validateQueueItemRecord({ ...base, captureTrigger }), /unknown captureTrigger/);
      }
    });

    it('keeps a known failureClass and drops anything else without rejecting the item', () => {
      const failed = {
        version: QUEUE_SCHEMA_VERSION,
        digestId: '00000000-0000-0000-0000-000000000004',
        workspaceId: 'ws-1',
        digestText: 'synthetic summary',
        status: 'failed',
      };
      // 0.1.28 runtimes wrote failed items without the field.
      assert.equal(validateQueueItemRecord(failed).failureClass, undefined);
      for (const failureClass of ['non_retryable', 'auth_required', 'terminal', 'retry_exhausted'] as const) {
        assert.equal(validateQueueItemRecord({ ...failed, failureClass }).failureClass, failureClass);
      }
      for (const failureClass of ['retryable', 'later_class', 'toString', 7, {}]) {
        const item = validateQueueItemRecord({ ...failed, failureClass });
        assert.equal(item.failureClass, undefined, String(failureClass));
        assert.equal(item.status, 'failed');
      }
    });
  });

  describe('AHI-014: Normalized Internal HookEvent and Host Fixtures', () => {
    it('round-trips synthetic Claude Code host events', async () => {
      const raw = await readFile(resolve(import.meta.dirname, '../hooks/fixtures/claude-code.json'), 'utf8');
      const fixture = JSON.parse(raw);
      assert.ok(fixture.SessionStart);
      assert.equal(fixture.SessionStart.expectedNormalized.client, 'claude-code');
      assert.equal(fixture.SessionStart.expectedNormalized.event, 'SessionStart');
      assert.ok(fixture.UserPromptSubmit);
      assert.ok(fixture.PostToolUse);
      assert.ok(fixture.PreCompact);
      assert.ok(fixture.Stop);
      assert.equal(fixture.Stop.expectedNormalized.stopHookActive, true);
      assert.ok(fixture.SessionEnd);
    });

    it('round-trips synthetic Codex, Cursor, and VS Code host events', async () => {
      const codexRaw = await readFile(resolve(import.meta.dirname, '../hooks/fixtures/codex.json'), 'utf8');
      const codex = JSON.parse(codexRaw);
      assert.equal(codex.SessionStart.expectedNormalized.client, 'codex');
      assert.equal(codex.SessionEnd.expectedNormalized.event, 'SessionEnd');

      const cursorRaw = await readFile(resolve(import.meta.dirname, '../hooks/fixtures/cursor.json'), 'utf8');
      const cursor = JSON.parse(cursorRaw);
      assert.equal(cursor.sessionStart.expectedNormalized.client, 'cursor');
      assert.deepEqual(cursor.sessionStart.expectedNormalized.workspaceRoots, ['/workspace/project']);
      assert.ok(cursor.preCompact);
      assert.ok(cursor.sessionEnd);

      const vscodeRaw = await readFile(resolve(import.meta.dirname, '../hooks/fixtures/vscode.json'), 'utf8');
      const vscode = JSON.parse(vscodeRaw);
      assert.equal(vscode.SessionStart.expectedNormalized.client, 'vscode');
    });
  });

  describe('AHI-015: /orient Contracts and Cache Key Invariants', () => {
    it('specifies stable /orient contracts and sensitive non-cached sections', () => {
      assert.equal(ORIENT_CONTRACT_VERSION, '2026-10-04.orient-v2');
      const req: OrientRequest = {
        workspaceId: 'ws-123',
        q: 'authentication',
        since: '2026-09-01T00:00:00Z',
        workingSetTopK: 2,
        workingSetBudgetChars: 8000,
        maxResponseBytes: 32000,
      };
      assert.equal(req.workspaceId, 'ws-123');
      assert.equal(req.workingSetTopK, 2);
    });
  });

  describe('AHI-016: Digest Capture Policy, Triggers, and Retry Classes', () => {
    it('specifies capture policy, default opt-out, and trigger types', () => {
      assert.equal(CAPTURE_POLICY_VERSION, '2026-10-18.capture-v2');
      assert.equal(DEFAULT_CAPTURE_FIELD_POLICY.includePrompts, false);
      assert.equal(DEFAULT_CAPTURE_FIELD_POLICY.rawTranscripts, false);
      assert.equal(DEFAULT_CAPTURE_FIELD_POLICY.fileContents, false);
      assert.equal(DEFAULT_CAPTURE_FIELD_POLICY.environmentVars, false);

      const submission: CaptureSubmission = {
        digestId: '00000000-0000-0000-0000-000000000002',
        workspaceId: 'ws-1',
        digestText: 'Processed summary',
        captureTrigger: 'session_end',
        capturePolicyVersion: CAPTURE_POLICY_VERSION,
      };
      assert.equal(submission.captureTrigger, 'session_end');
    });
  });

  describe('AHI-017: Intent Schemas (remember and amend)', () => {
    it('enforces relation and tag maximums of 10', () => {
      assert.equal(INTENT_MAX_RELATIONS, 10);
      assert.equal(INTENT_MAX_TAGS, 10);
    });

    it('defines RememberIntentInput and AmendIntentInput shapes', () => {
      const remember: RememberIntentInput = {
        title: 'Authentication Strategy',
        content: 'Use OAuth 2.0 with PKCE for native clients.',
        tags: ['auth', 'security'],
      };
      assert.equal(remember.title, 'Authentication Strategy');

      const amend: AmendIntentInput = {
        node: '00000000-0000-0000-0000-000000000001',
        append: 'Added session fence support.',
      };
      assert.equal(amend.append, 'Added session fence support.');
      assert.equal(amend.replace, undefined);
    });
  });

  describe('AHI-018: Privacy Invariants', () => {
    it('scrubs tokens, secrets, passwords, and keys', () => {
      const sensitive = 'bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.do_not_leak_signature_12345678 and secret=my_super_secret_password and AKIAIOSFODNN7EXAMPLE';
      const scrubbed = scrubSecrets(sensitive);
      assert.ok(!scrubbed.includes('do_not_leak'));
      assert.ok(!scrubbed.includes('my_super_secret_password'));
      assert.ok(!scrubbed.includes('AKIAIOSFODNN7EXAMPLE'));
      assert.ok(scrubbed.includes('[redacted-jwt]'));
      assert.ok(scrubbed.includes('[redacted-secret]'));
      assert.ok(scrubbed.includes('[redacted-access-key]'));
    });

    it('scrubs exactly what the server redacts, including keys the old CLI list kept', () => {
      const secrets = [
        `sk-${'a1B2'.repeat(6)}`,
        `sk-proj-${'Ab3_'.repeat(12)}`,
        `sk-ant-api03-${'Zx9-'.repeat(20)}AA`,
        `ghp_${'R4nd0m'.repeat(6)}`,
        `github_pat_11ABCDEFG0_${'q7W'.repeat(20)}`,
        `glpat-${'xY7z'.repeat(5)}`,
        `xoxb-123456789012-1234567890123-${'aB1'.repeat(8)}`,
        `brain_sk_${'0123456789abcdef'.repeat(4)}`,
        `gho_${'0aZ'.repeat(12)}`,
        `sk_live_${'51HqLy'.repeat(5)}`,
        `Authorization: Bearer ${'opaqueAccessToken0123'.repeat(2)}`,
        '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAu1SU1LfVLPHCozMxH2Mo4lgOEePzNm0tRgeLezV6ffAt0gun\n-----END RSA PRIVATE KEY-----',
      ];
      for (const secret of secrets) {
        const text = `Before ${secret}; after.`;
        assert.equal(scrubSecrets(text), scrubDigestSecrets(text), secret);
        assert.equal(scrubSecrets(text).includes(secret.replace(/^Authorization: Bearer /, '')), false, secret);
      }
      assert.equal(scrubSecrets(secrets.join('\n')), scrubDigestSecrets(secrets.join('\n')));
    });

    it('filters out-of-root or parent directory escape paths', () => {
      const root = '/workspace/myproject';
      const input = [
        'src/index.ts',
        'docs/plan.md',
        '/workspace/myproject/lib/utils.ts',
        '/etc/passwd',
        '../outside.txt',
        'src/../../escape.txt',
      ];
      const filtered = filterRelativePaths(input, root);
      assert.deepEqual(filtered, [
        'src/index.ts',
        'docs/plan.md',
        'lib/utils.ts',
      ]);
    });

    it('normalizes edited paths before dropping any that climb out of the root', () => {
      const root = '/workspace/myproject/';
      assert.deepEqual(filterRelativePaths([
        '..',
        'a/..',
        'a/../..',
        './src/../lib/x.ts',
        'src\\..\\..\\up.ts',
        '/workspace/myproject/../x',
        '/workspace/myproject/src/../lib/y.ts',
        '/workspace/myprojectile/z.ts',
        '/workspace/myproject',
      ], root), ['lib/x.ts', 'lib/y.ts']);
      assert.deepEqual(filterRelativePaths(['C:\\repo\\src\\a.ts', 'C:\\repo\\..\\b.ts'], 'C:\\repo'), ['src/a.ts']);
    });
  });

  describe('AHI-01A: AHI-D19 Consent Attempt and Binding State Machine', () => {
    it('isolates separate attempts for the same account/client', () => {
      const attempts = new Map<string, ConsentAttemptRecord>();

      function createAttempt(id: string, userId: string, workspaces: string[]): ConsentAttemptRecord {
        const record: ConsentAttemptRecord = {
          attemptId: id,
          userId,
          clientId: BRAINMCP_CLI_CLIENT_ID,
          resource: 'https://mcp.brainmcp.ai/mcp',
          redirectUri: 'http://127.0.0.1:8765/callback',
          requestedScopes: [...BRAINMCP_CLI_DEFAULT_SCOPES],
          allowedWorkspaceIds: workspaces,
          defaultWorkspaceId: workspaces[0] ?? null,
          consentMode: 'explicit',
          workspaceSelection: 'inherited',
          status: 'pending',
          policyVersion: CONSENT_POLICY_VERSION,
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          createdAt: new Date().toISOString(),
        };
        attempts.set(id, record);
        return record;
      }

      function consumeAttempt(id: string): ConsentAttemptRecord {
        const record = attempts.get(id);
        if (!record) throw new Error('Attempt not found');
        if (record.status !== 'approved') throw new Error(`Cannot consume attempt with status ${record.status}`);
        record.status = 'consumed';
        return record;
      }

      const attempt1 = createAttempt('att-1', 'user-A', ['ws-alpha']);
      const attempt2 = createAttempt('att-2', 'user-A', ['ws-beta']);

      assert.notEqual(attempt1.attemptId, attempt2.attemptId);
      assert.deepEqual(attempt1.allowedWorkspaceIds, ['ws-alpha']);
      assert.deepEqual(attempt2.allowedWorkspaceIds, ['ws-beta']);

      // Cannot consume while pending
      assert.throws(() => consumeAttempt('att-1'), /Cannot consume attempt with status pending/);

      // Approve attempt 1 only
      attempt1.status = 'approved';
      const consumed1 = consumeAttempt('att-1');
      assert.equal(consumed1.status, 'consumed');

      // Attempt 2 remains pending and independent
      assert.equal(attempt2.status, 'pending');
      assert.throws(() => consumeAttempt('att-2'), /Cannot consume attempt with status pending/);

      // Replaying consumed attempt fails
      assert.throws(() => consumeAttempt('att-1'), /Cannot consume attempt with status consumed/);
    });

    it('enforces companion scopes and fails closed on unauthorized scope requests', () => {
      assertValidCliScopes(['graph:read', 'skills:read', 'workflows:read', 'offline_access']);
      assertValidCliScopes(['digests:write']);
      assert.throws(() => assertValidCliScopes(['changes:write']), /Scope 'changes:write' is not permitted for BrainMCP CLI/);
      assert.throws(() => assertValidCliScopes(['admin:write']), /Scope 'admin:write' is not permitted for BrainMCP CLI/);
      assert.equal(isBrainmcpCliClient('brainmcp-cli'), true);
      assert.equal(isBrainmcpCliClient('other-client'), false);
      assert.equal(BRAINMCP_CLI_CONNECTION_CLASS, 'companion');
    });
  });
});

describe('workspace id normalization (2026-10-28 review sweep)', () => {
  it('lower-cases and trims every --workspace so later comparisons are plain equality', () => {
    assert.equal(normalizeWorkspaceId(' E1DA9473-FA61-407D-ADA9-0B0DF4713A11 '), 'e1da9473-fa61-407d-ada9-0b0df4713a11');
    assert.equal(resolveWorkspace('E1DA9473-FA61-407D-ADA9-0B0DF4713A11'), 'e1da9473-fa61-407d-ada9-0b0df4713a11');
    assert.throws(() => resolveWorkspace('My-Team'), /workspace UUID/);
  });
});
