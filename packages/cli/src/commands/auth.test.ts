import assert from 'node:assert/strict';
import { describe, it, beforeEach } from 'node:test';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BRAINMCP_CLI_CLIENT_ID, BRAINMCP_CLI_DEFAULT_SCOPES, CAPTURE_POLICY_VERSION } from '@brainmcp/agent-config';
import { ApiClient } from '../lib/api-client.js';
import { CLI_EXIT_CODES } from '../lib/cli-contracts.js';
import { MemoryCredentialStore, FileCredentialStore, VaultCredentialStore, type CredentialStore } from '../lib/credentials.js';
import { MemorySecretVault } from '../lib/vault.js';
import { OAuthClient } from '../lib/oauth-client.js';
import { browserOpenCommand, defaultOpenBrowser, login, loginCaptureMessage, logout, resolveCompanionWorkspaceGrant, whoami, type CompanionWorkspacesResponse } from './auth.js';
import { dispatch } from './dispatch.js';
import { enableCapture } from '../runtime/capture.js';
import { acquireSessionLock, SessionLockTimeoutError } from '../runtime/lock.js';
import { flushCaptureQueue, moveCaptureQueueToAuthorization } from '../runtime/flush.js';
import { enqueueCaptureItem, listQueueItems, updateQueueItem } from '../runtime/queue.js';
import {
  getAccountStateDir,
  getCurrentAccountId,
  getPreferencesPath,
  readPreferences,
  switchCurrentAccount,
  writePreferences,
} from '../runtime/storage.js';

const WORKSPACE_A = '11111111-1111-4111-8111-111111111111';
const WORKSPACE_B = '22222222-2222-4222-8222-222222222222';
const WORKSPACE_C = '33333333-3333-4333-8333-333333333333';

/**
 * The real `GET /api/mcp/workspaces` response (packages/api/src/router/mcp-authorization-routes.ts):
 * the grant default is `account.defaultWorkspaceId`, and workspace rows carry no `isDefault`.
 */
function companionWorkspacesListing(input: {
  userId: string;
  authorizationId: string;
  workspaceIds?: string[];
  /** Omit to use the API's single-workspace auto-default; `null` for a grant without one. */
  defaultWorkspaceId?: string | null;
  scopes?: string[];
  provenance?: NonNullable<CompanionWorkspacesResponse['account']>['provenance'];
}) {
  const workspaceIds = input.workspaceIds ?? [WORKSPACE_A];
  const defaultWorkspaceId = input.defaultWorkspaceId === undefined
    ? (workspaceIds.length === 1 ? workspaceIds[0] : undefined)
    : input.defaultWorkspaceId ?? undefined;
  return {
    account: {
      allowedWorkspaceIds: workspaceIds,
      authorizationId: input.authorizationId,
      clientId: BRAINMCP_CLI_CLIENT_ID,
      clientLabel: 'BrainMCP CLI',
      defaultWorkspaceId,
      scopes: input.scopes ?? [...BRAINMCP_CLI_DEFAULT_SCOPES],
      userId: input.userId,
      provenance: input.provenance,
    },
    workspaces: workspaceIds.map((id, index) => ({
      id,
      name: `Workspace ${index + 1}`,
      slug: `workspace-${index + 1}`,
      organizationId: 'organization-1',
      role: 'owner',
      permissions: ['graph:read', 'agents:connect'],
    })),
  };
}

/** Run a full companion login against a fixture authorization server and workspace listing. */
async function loginWithListing(input: {
  listing: unknown;
  store: MemoryCredentialStore;
  captureDigests?: boolean;
  runtimeHome?: string;
  errorOutput?: (message: string) => void;
}): Promise<{ json: string }> {
  const scope = ['graph:read', 'skills:read', 'workflows:read', 'offline_access', ...(input.captureDigests ? ['digests:write'] : [])].join(' ');
  const mockFetch: typeof fetch = async (url) => String(url).includes('/oauth2/token')
    ? Response.json({ access_token: 'listing-access-token', refresh_token: 'listing-refresh-token', token_type: 'Bearer', expires_in: 3600, scope })
    : new Response(null, { status: 404 });
  let json = '';
  await login({
    store: input.store,
    json: true,
    captureDigests: input.captureDigests,
    runtimeHome: input.runtimeHome,
    oauthClient: new OAuthClient({ issuerUrl: 'https://mcp.brainmcp.ai', fetchFn: mockFetch }),
    apiClient: { request: async () => input.listing } as unknown as ApiClient,
    output: (msg) => { json = msg; },
    errorOutput: input.errorOutput ?? (() => undefined),
    openBrowser: async (authUrl) => {
      const url = new URL(authUrl);
      await fetch(`${url.searchParams.get('redirect_uri')}?code=mock-auth-code&state=${url.searchParams.get('state')}`);
      return true;
    },
  });
  return { json };
}

describe('CLI Authentication & Credential Protection (AHI-030)', () => {
  let store: MemoryCredentialStore;

  beforeEach(() => {
    store = new MemoryCredentialStore();
  });

  describe('AHI-038: login, logout, and whoami Commands', () => {
    it('whoami returns unauthenticated when no credentials exist', async () => {
      let outputText = '';
      await whoami({
        store,
        json: true,
        output: (msg) => { outputText = msg; },
      });

      const parsed = JSON.parse(outputText);
      assert.equal(parsed.status, 'unauthenticated');
    });

    it('login stops when the callback iss names another issuer (RFC 9207), before any token exchange', async () => {
      let tokenCalls = 0;
      const mockFetch: typeof fetch = async (url) => {
        const urlStr = url.toString();
        if (urlStr.includes('/.well-known/oauth-authorization-server')) {
          return Response.json({
            issuer: 'https://mcp.brainmcp.ai',
            authorization_endpoint: 'https://mcp.brainmcp.ai/oauth/mcp/consent',
            token_endpoint: 'https://mcp.brainmcp.ai/api/auth/oauth2/token',
            revocation_endpoint: 'https://mcp.brainmcp.ai/api/auth/oauth2/revoke',
          });
        }
        if (urlStr.includes('/oauth2/token')) tokenCalls += 1;
        return new Response('Not found', { status: 404 });
      };
      await assert.rejects(
        login({
          store,
          oauthClient: new OAuthClient({ issuerUrl: 'https://mcp.brainmcp.ai', fetchFn: mockFetch }),
          apiClient: { request: async () => { throw new Error('must not list workspaces'); } } as unknown as ApiClient,
          json: true,
          output: () => undefined,
          errorOutput: () => undefined,
          openBrowser: async (authUrl) => {
            const url = new URL(authUrl);
            await fetch(`${url.searchParams.get('redirect_uri')}?code=mixed-up-code&state=${url.searchParams.get('state')}&iss=${encodeURIComponent('https://evil.example')}`);
            return true;
          },
        }),
        /unexpected issuer/,
      );
      assert.equal(tokenCalls, 0);
      assert.equal(await store.get(), null);
    });

    it('login exchanges code for tokens, saves credentials, and outputs json without token echo', async () => {
      // Mock OAuthClient to simulate authorization server
      const mockFetch: typeof fetch = async (url) => {
        const urlStr = url.toString();
        if (urlStr.includes('/.well-known/oauth-authorization-server')) {
          return new Response(JSON.stringify({
            issuer: 'https://mcp.brainmcp.ai',
            authorization_endpoint: 'https://mcp.brainmcp.ai/oauth/mcp/consent',
            token_endpoint: 'https://mcp.brainmcp.ai/api/auth/oauth2/token',
            revocation_endpoint: 'https://mcp.brainmcp.ai/api/auth/oauth2/revoke',
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (urlStr.includes('/oauth2/token')) {
          return new Response(JSON.stringify({
            access_token: 'secret-access-token-123',
            refresh_token: 'secret-refresh-token-456',
            token_type: 'Bearer',
            expires_in: 3600,
            scope: 'graph:read skills:read workflows:read offline_access',
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response('Not found', { status: 404 });
      };

      const oauthClient = new OAuthClient({
        issuerUrl: 'https://mcp.brainmcp.ai',
        fetchFn: mockFetch,
      });

      let capturedOutput = '';
      const loginPromise = login({
        store,
        oauthClient,
        apiClient: {
          request: async () => ({
            ...companionWorkspacesListing({
              userId: 'user-account-1',
              authorizationId: 'authorization-cli-1',
              provenance: {
                consentMode: 'explicit',
                workspaceSelection: 'manual',
                policyVersion: '2026-09-02',
                approvedAt: '2026-09-03T00:00:00.000Z',
              },
            }),
          }),
        } as unknown as ApiClient,
        json: true,
        output: (msg) => { capturedOutput = msg; },
        openBrowser: async (authUrl) => {
          // Simulate browser receiving authorization redirect and calling callback
          const url = new URL(authUrl);
          const state = url.searchParams.get('state');
          const redirectUri = url.searchParams.get('redirect_uri')!;
          // Hit the callback server
          await fetch(`${redirectUri}?code=mock-auth-code&state=${state}`);
          return true;
        },
      });

      await loginPromise;

      const creds = await store.get();
      assert.ok(creds);
      assert.equal(creds.accessToken, 'secret-access-token-123');
      assert.equal(creds.refreshToken, 'secret-refresh-token-456');
      assert.equal(creds.clientId, 'brainmcp-cli');
      assert.equal(creds.authorizationId, 'authorization-cli-1');
      assert.equal(creds.userId, 'user-account-1');

      // Verify JSON output NEVER leaks tokens
      assert.ok(!capturedOutput.includes('secret-access-token-123'));
      assert.ok(!capturedOutput.includes('secret-refresh-token-456'));

      const response = JSON.parse(capturedOutput);
      assert.equal(response.status, 'authenticated');
      assert.equal(response.authType, 'oauth');
      assert.equal(response.clientId, 'brainmcp-cli');
      assert.deepEqual(response.scopes, [
        'graph:read',
        'skills:read',
        'workflows:read',
        'offline_access',
      ]);
    });

    it('writes a physical account namespace on login and leaves the previous account intact', async () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-login-ns-'));
      fs.chmodSync(home, 0o700);
      switchCurrentAccount(home, 'previous-account');
      enableCapture({
        baseDir: home,
        workspaceId: '11111111-1111-4111-8111-111111111111',
      });
      const fileStore = new FileCredentialStore({ baseDir: home });
      await fileStore.set({
        version: 1,
        authType: 'oauth',
        accessToken: 'previous-token',
        userId: 'previous-account',
        // Without digest capture: a plain login asks for digests:write again only for a sign-in that carried it.
        scopes: [...BRAINMCP_CLI_DEFAULT_SCOPES],
        updatedAt: new Date().toISOString(),
      });

      const mockFetch: typeof fetch = async (url) => {
        const urlStr = url.toString();
        if (urlStr.includes('/.well-known/oauth-authorization-server')) {
          return new Response(JSON.stringify({
            issuer: 'https://mcp.brainmcp.ai',
            authorization_endpoint: 'https://mcp.brainmcp.ai/oauth/mcp/consent',
            token_endpoint: 'https://mcp.brainmcp.ai/api/auth/oauth2/token',
            revocation_endpoint: 'https://mcp.brainmcp.ai/api/auth/oauth2/revoke',
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (urlStr.includes('/oauth2/token')) {
          return new Response(JSON.stringify({
            access_token: 'new-access-token',
            refresh_token: 'new-refresh-token',
            token_type: 'Bearer',
            expires_in: 3600,
            scope: 'graph:read skills:read workflows:read offline_access',
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response('Not found', { status: 404 });
      };

      await login({
        store: fileStore,
        runtimeHome: home,
        force: true,
        oauthClient: new OAuthClient({
          issuerUrl: 'https://mcp.brainmcp.ai',
          fetchFn: mockFetch,
        }),
        apiClient: {
          request: async () => companionWorkspacesListing({
            userId: 'user-account-2',
            authorizationId: 'authorization-cli-2',
          }),
        } as unknown as ApiClient,
        output: () => undefined,
        openBrowser: async (authUrl) => {
          const url = new URL(authUrl);
          const state = url.searchParams.get('state');
          const redirectUri = url.searchParams.get('redirect_uri')!;
          await fetch(`${redirectUri}?code=mock-auth-code&state=${state}`);
          return true;
        },
      });

      assert.equal(getCurrentAccountId(home), 'user-account-2');
      const current = await fileStore.get();
      assert.equal(current?.userId, 'user-account-2');
      assert.equal(current?.accessToken, 'new-access-token');
      assert.equal(readPreferences(home)?.consent.captureEnabled, false);
      assert.equal(
        readPreferences(getAccountStateDir(home, 'previous-account'))?.consent.captureEnabled,
        true
      );
      switchCurrentAccount(home, 'previous-account');
      assert.equal((await fileStore.get())?.accessToken, 'previous-token');
    });

    it('a sign-in whose commit fails after the write restores both accounts and revokes the new grant', async () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-login-rollback-'));
      fs.chmodSync(home, 0o700);
      switchCurrentAccount(home, 'previous-account');
      const fileStore = new FileCredentialStore({ baseDir: home });
      await fileStore.set({ version: 1, authType: 'oauth', accessToken: 'previous-token', userId: 'previous-account', updatedAt: new Date().toISOString() });
      // The new account's preferences path is a directory, so resetting its local state throws after the write.
      fs.mkdirSync(path.join(getAccountStateDir(home, 'user-account-2'), 'preferences.json'), { recursive: true });
      const revoked: string[] = [];
      const mockFetch: typeof fetch = async (url, init) => {
        const urlStr = url.toString();
        if (urlStr.includes('/.well-known/oauth-authorization-server')) {
          return new Response(JSON.stringify({
            issuer: 'https://mcp.brainmcp.ai',
            authorization_endpoint: 'https://mcp.brainmcp.ai/oauth/mcp/consent',
            token_endpoint: 'https://mcp.brainmcp.ai/api/auth/oauth2/token',
            revocation_endpoint: 'https://mcp.brainmcp.ai/api/auth/oauth2/revoke',
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (urlStr.includes('/oauth2/revoke')) {
          revoked.push(new URLSearchParams(String(init?.body ?? '')).get('token') ?? '');
          return new Response(null, { status: 200 });
        }
        if (urlStr.includes('/oauth2/token')) {
          return new Response(JSON.stringify({
            access_token: 'new-access-token', refresh_token: 'new-refresh-token', token_type: 'Bearer', expires_in: 3600,
            scope: 'graph:read skills:read workflows:read offline_access',
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response('Not found', { status: 404 });
      };

      await assert.rejects(() => login({
        store: fileStore,
        runtimeHome: home,
        force: true,
        oauthClient: new OAuthClient({ issuerUrl: 'https://mcp.brainmcp.ai', fetchFn: mockFetch }),
        apiClient: {
          request: async () => companionWorkspacesListing({ userId: 'user-account-2', authorizationId: 'authorization-cli-2' }),
        } as unknown as ApiClient,
        output: () => undefined,
        openBrowser: async (authUrl) => {
          const url = new URL(authUrl);
          await fetch(`${url.searchParams.get('redirect_uri')!}?code=mock-auth-code&state=${url.searchParams.get('state')}`);
          return true;
        },
      }));

      assert.equal(getCurrentAccountId(home), 'previous-account');
      assert.equal((await fileStore.get())?.accessToken, 'previous-token');
      switchCurrentAccount(home, 'user-account-2');
      assert.equal(await fileStore.get(), null, 'the failed sign-in left no credentials behind');
      assert.deepEqual(revoked, ['new-refresh-token']);
    });

    it('login --capture-digests re-authorizes a sign-in that lacks digests:write without --force (C5)', async () => {
      await store.set({
        version: 1,
        authType: 'oauth',
        accessToken: 'existing-token',
        clientId: 'brainmcp-cli',
        scopes: [...BRAINMCP_CLI_DEFAULT_SCOPES],
        updatedAt: new Date().toISOString(),
      });
      const listing = companionWorkspacesListing({ userId: 'user-capture', authorizationId: 'authorization-capture',
        scopes: [...BRAINMCP_CLI_DEFAULT_SCOPES, 'digests:write'] });
      const { json } = await loginWithListing({ listing, store, captureDigests: true });
      assert.equal(JSON.parse(json).status, 'authenticated');
      const current = await store.get();
      assert.equal(current?.accessToken, 'listing-access-token');
      assert.ok(current?.scopes?.includes('digests:write'));

      // With digests:write already granted it names the commands that work.
      await assert.rejects(() => loginWithListing({ listing, store, captureDigests: true }),
        /brainmcp capture enable.*brainmcp login --capture-digests --force/s);
    });

    it('refuses to replace stored credentials without --force', async () => {
      await store.set({
        version: 1,
        authType: 'oauth',
        accessToken: 'existing-token',
        clientId: 'brainmcp-cli',
        updatedAt: new Date().toISOString(),
      });
      await assert.rejects(
        () => login({ store, json: true, output: () => undefined }),
        /Already authenticated/
      );
      assert.equal((await store.get())?.accessToken, 'existing-token');
    });

    it('replaces a server-rejected grant without --force and reports it in whoami', async () => {
      await store.set({
        version: 1,
        authType: 'oauth',
        accessToken: 'dead-token',
        refreshToken: 'dead-refresh',
        clientId: 'brainmcp-cli',
        // Without digest capture, so capture another test left on in the shared test home asks for nothing more.
        scopes: [...BRAINMCP_CLI_DEFAULT_SCOPES],
        reauthRequired: { reason: 'refresh_rejected', oauthError: 'invalid_grant', detectedAt: new Date().toISOString() },
        updatedAt: new Date().toISOString(),
      });
      let whoamiText = '';
      await whoami({ store, json: true, output: (msg) => { whoamiText = msg; } });
      assert.equal(JSON.parse(whoamiText).status, 'reauth_required');

      const mockFetch: typeof fetch = async (url) => String(url).includes('/oauth2/token')
        ? Response.json({ access_token: 'fresh-token', refresh_token: 'fresh-refresh', token_type: 'Bearer', expires_in: 3600,
          scope: 'graph:read skills:read workflows:read offline_access' })
        : new Response(null, { status: 404 });
      await login({
        store,
        json: true,
        oauthClient: new OAuthClient({ issuerUrl: 'https://mcp.brainmcp.ai', fetchFn: mockFetch }),
        apiClient: { request: async () => companionWorkspacesListing({ userId: 'user-1', authorizationId: 'authorization-1' }) } as unknown as ApiClient,
        output: () => undefined,
        openBrowser: async (authUrl) => {
          const url = new URL(authUrl);
          await fetch(`${url.searchParams.get('redirect_uri')}?code=mock-auth-code&state=${url.searchParams.get('state')}`);
          return true;
        },
      });
      const current = await store.get();
      assert.equal(current?.accessToken, 'fresh-token');
      assert.equal(current?.reauthRequired, undefined);
    });

    it('reads a service token from stdin without echoing or mixing capture', async () => {
      let outputText = '';
      await login({
        store,
        json: true,
        serviceTokenStdin: true,
        storeServiceToken: true,
        readServiceToken: async () => 'brain-srv-super-secret',
        output: (msg) => {
          outputText = msg;
        },
      });
      assert.ok(!outputText.includes('brain-srv-super-secret'));
      const parsed = JSON.parse(outputText);
      assert.equal(parsed.authType, 'service');
      const creds = await store.get();
      assert.equal(creds?.authType, 'service');
      assert.equal(creds?.serviceToken, 'brain-srv-super-secret');

      await assert.rejects(
        () =>
          login({
            store,
            serviceTokenStdin: true,
            captureDigests: true,
            readServiceToken: async () => 'x',
            output: () => undefined,
          }),
        /cannot be mixed/
      );
      await assert.rejects(
        () => login({ store, storeServiceToken: true, output: () => undefined }),
        /--store-service-token is valid only with --service-token-stdin/
      );
    });

    it('whoami reports authenticated OAuth identity with provenance and no secrets', async (t) => {
      await store.set({
        version: 1,
        authType: 'oauth',
        accessToken: 'access-token-xyz',
        refreshToken: 'refresh-token-xyz',
        clientId: 'brainmcp-cli',
        authorizationId: 'auth-grant-1',
        userId: 'user-account-1',
        workspaces: ['ws-primary'],
        defaultWorkspaceId: 'ws-primary',
        scopes: ['graph:read', 'skills:read', 'workflows:read', 'offline_access'],
        provenance: {
          consentMode: 'explicit',
          workspaceSelection: 'inherited',
          sourceGrantIds: ['grant-cursor'],
          policyVersion: '2026-09-02',
          approvedAt: '2026-09-03T00:00:00.000Z',
        },
        updatedAt: new Date().toISOString(),
      });

      // Isolated home: otherwise whoami reads the developer's real ~/.brainmcp capture preferences.
      const runtimeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-whoami-'));
      t.after(() => fs.rmSync(runtimeHome, { recursive: true, force: true }));
      let jsonOut = '';
      await whoami({
        store,
        json: true,
        runtimeHome,
        output: (msg) => { jsonOut = msg; },
      });

      assert.ok(!jsonOut.includes('access-token-xyz'));
      assert.ok(!jsonOut.includes('refresh-token-xyz'));

      const parsed = JSON.parse(jsonOut);
      assert.equal(parsed.status, 'authenticated');
      assert.equal(parsed.clientId, 'brainmcp-cli');
      assert.equal(parsed.authorizationId, 'auth-grant-1');
      assert.equal(parsed.userId, 'user-account-1');
      assert.deepEqual(parsed.workspaces, ['ws-primary']);
      assert.equal(parsed.defaultWorkspaceId, 'ws-primary');
      assert.equal(parsed.provenance?.workspaceSelection, 'inherited');
      assert.equal(parsed.storageBackend, 'memory');
      assert.equal(parsed.captureEnabled, false);

      let humanOut = '';
      await whoami({
        store,
        runtimeHome,
        output: (msg) => {
          humanOut += `${msg}\n`;
        },
      });
      assert.match(humanOut, /Storage: memory/);
      assert.match(humanOut, /Capture: disabled/);
      assert.ok(!humanOut.includes('access-token-xyz'));
    });

    it('keeps per-account capture state when switching companion accounts', () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-auth-'));
      switchCurrentAccount(home, 'account-a');
      enableCapture({
        baseDir: home,
        workspaceId: '11111111-1111-4111-8111-111111111111',
      });
      assert.equal(readPreferences(home)?.consent.captureEnabled, true);

      switchCurrentAccount(home, 'account-b');
      assert.equal(readPreferences(home)?.consent.captureEnabled, undefined);
      assert.equal(
        readPreferences(getAccountStateDir(home, 'account-a'))?.consent.captureEnabled,
        true
      );
      assert.equal(getCurrentAccountId(home), 'account-b');
    });

    it('logout revokes token on server and removes local credentials', async () => {
      await store.set({
        version: 1,
        authType: 'oauth',
        accessToken: 'access-token-to-revoke',
        refreshToken: 'refresh-token-to-revoke',
        clientId: 'brainmcp-cli',
        updatedAt: new Date().toISOString(),
      });

      let serverRevoked = false;
      const mockFetch: typeof fetch = async (url) => {
        const urlStr = url.toString();
        if (urlStr.includes('/oauth2/revoke')) {
          serverRevoked = true;
          return new Response(null, { status: 200 });
        }
        return new Response(JSON.stringify({
          revocation_endpoint: 'https://mcp.brainmcp.ai/api/auth/oauth2/revoke',
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      };

      const oauthClient = new OAuthClient({
        issuerUrl: 'https://mcp.brainmcp.ai',
        fetchFn: mockFetch,
      });

      let logoutOut = '';
      await logout({
        store,
        oauthClient,
        json: true,
        output: (msg) => { logoutOut = msg; },
      });

      assert.equal(serverRevoked, true);
      assert.equal(await store.get(), null);

      const parsed = JSON.parse(logoutOut);
      assert.equal(parsed.status, 'logged_out');
      assert.equal(parsed.clearedCredentials, true);
      assert.equal(parsed.revokedOnServer, true);
    });

    it('logout tolerates server revocation network failure and still clears local credentials', async () => {
      await store.set({
        version: 1,
        authType: 'oauth',
        accessToken: 'access-token-fail',
        clientId: 'brainmcp-cli',
        updatedAt: new Date().toISOString(),
      });

      const failingFetch: typeof fetch = async () => {
        throw new Error('Network connection failed');
      };

      const oauthClient = new OAuthClient({
        issuerUrl: 'https://mcp.brainmcp.ai',
        fetchFn: failingFetch,
      });

      let logoutOut = '';
      await logout({
        store,
        oauthClient,
        json: true,
        output: (msg) => { logoutOut = msg; },
      });

      assert.equal(await store.get(), null);

      const parsed = JSON.parse(logoutOut);
      assert.equal(parsed.status, 'logged_out');
      assert.equal(parsed.clearedCredentials, true);
      assert.equal(parsed.revokedOnServer, false);
      assert.ok(parsed.warning?.includes('Network error'));
    });
  });

  describe('companion workspace grant from GET /api/mcp/workspaces', () => {
    const identity = { userId: 'user-grant', authorizationId: 'authorization-grant' };

    it('stores a single-workspace grant and its default', async () => {
      const { json } = await loginWithListing({ store, listing: companionWorkspacesListing(identity) });
      const creds = await store.get();
      assert.deepEqual(creds?.workspaces, [WORKSPACE_A]);
      assert.equal(creds?.defaultWorkspaceId, WORKSPACE_A);
      assert.equal(JSON.parse(json).defaultWorkspaceId, WORKSPACE_A);
    });

    it('logs in to a multi-workspace grant using account.defaultWorkspaceId', async (t) => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-login-multi-'));
      t.after(() => fs.rmSync(home, { recursive: true, force: true }));
      const { json } = await loginWithListing({
        store,
        runtimeHome: home,
        captureDigests: true,
        listing: companionWorkspacesListing({
          ...identity,
          workspaceIds: [WORKSPACE_A, WORKSPACE_B],
          defaultWorkspaceId: WORKSPACE_B,
          scopes: [...BRAINMCP_CLI_DEFAULT_SCOPES, 'digests:write'],
        }),
      });
      const creds = await store.get();
      assert.deepEqual(creds?.workspaces, [WORKSPACE_A, WORKSPACE_B]);
      assert.equal(creds?.defaultWorkspaceId, WORKSPACE_B);
      const response = JSON.parse(json);
      assert.deepEqual(response.workspaces, [WORKSPACE_A, WORKSPACE_B]);
      assert.equal(response.defaultWorkspaceId, WORKSPACE_B);
      // --capture-digests targets the grant default, not the first listed workspace.
      assert.equal(readPreferences(home)?.enabledWorkspaceId, WORKSPACE_B);
    });

    it('refuses a multi-workspace grant without a default and stores nothing', async () => {
      await assert.rejects(
        loginWithListing({
          store,
          listing: companionWorkspacesListing({ ...identity, workspaceIds: [WORKSPACE_A, WORKSPACE_B], defaultWorkspaceId: null }),
        }),
        /did not return a default workspace for this multi-workspace CLI grant/
      );
      assert.equal(await store.get(), null);
    });

    it('resolves the default from the account, never from row order', () => {
      const listing = (workspaceIds: string[], defaultWorkspaceId?: string | null) =>
        companionWorkspacesListing({ ...identity, workspaceIds, defaultWorkspaceId });
      assert.deepEqual(resolveCompanionWorkspaceGrant(listing([WORKSPACE_A, WORKSPACE_B, WORKSPACE_C], WORKSPACE_C)), {
        workspaces: [WORKSPACE_A, WORKSPACE_B, WORKSPACE_C],
        defaultWorkspaceId: WORKSPACE_C,
      });
      // Ids match case-insensitively and are stored in the API's lower-case form.
      assert.deepEqual(resolveCompanionWorkspaceGrant(listing([WORKSPACE_A.toUpperCase(), WORKSPACE_B], WORKSPACE_A)), {
        workspaces: [WORKSPACE_A, WORKSPACE_B],
        defaultWorkspaceId: WORKSPACE_A,
      });
      assert.equal(resolveCompanionWorkspaceGrant(listing([WORKSPACE_A, WORKSPACE_B], WORKSPACE_B.toUpperCase())).defaultWorkspaceId,
        WORKSPACE_B);
      // A single reachable workspace is the default even when the account field is absent.
      assert.equal(resolveCompanionWorkspaceGrant(listing([WORKSPACE_A], null)).defaultWorkspaceId, WORKSPACE_A);
      // The default must still be reachable (archived or 2FA-gated workspaces are not listed).
      assert.throws(
        () => resolveCompanionWorkspaceGrant(listing([WORKSPACE_A, WORKSPACE_B], WORKSPACE_C)),
        /not among the workspaces it can reach/
      );
      assert.throws(
        () => resolveCompanionWorkspaceGrant(listing([WORKSPACE_A], WORKSPACE_C)),
        /not among the workspaces it can reach/
      );
      assert.throws(() => resolveCompanionWorkspaceGrant(listing([], null)), /workspace allowlist/);
      assert.throws(() => resolveCompanionWorkspaceGrant({ account: {}, workspaces: [{ id: 'not-a-uuid' }] }), /workspace allowlist/);
    });

    it('still honors a row-level isDefault marker when the account omits the default', () => {
      const rows = [{ id: WORKSPACE_A }, { id: WORKSPACE_B, isDefault: true }];
      assert.equal(resolveCompanionWorkspaceGrant({ account: {}, workspaces: rows }).defaultWorkspaceId, WORKSPACE_B);
      // The account field is authoritative when both are present.
      assert.equal(
        resolveCompanionWorkspaceGrant({ account: { defaultWorkspaceId: WORKSPACE_A }, workspaces: rows }).defaultWorkspaceId,
        WORKSPACE_A
      );
      assert.throws(
        () => resolveCompanionWorkspaceGrant({ account: {}, workspaces: [{ id: WORKSPACE_A, isDefault: true }, { id: WORKSPACE_B, isDefault: true }] }),
        /did not return a default workspace/
      );
    });
  });

  describe('AHI-039: API Client Wrapper and Service Token Fallback', () => {
    it('generates x-request-id and scrubs secrets in error messages', async () => {
      let capturedHeaders: Headers | null = null;

      const mockFetch: typeof fetch = async (_url, init) => {
        capturedHeaders = new Headers(init?.headers);
        return new Response(JSON.stringify({
          message: 'Error with token Bearer secret-leaked-token',
        }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      };

      const apiClient = new ApiClient({
        store,
        fetchFn: mockFetch,
      });

      await assert.rejects(
        async () => {
          await apiClient.request('/api/v1/test');
        },
        (err: Error) => {
          assert.ok(!err.message.includes('secret-leaked-token'));
          assert.ok(err.message.includes('status 400'));
          return true;
        }
      );

      assert.ok(capturedHeaders);
      assert.ok((capturedHeaders as Headers).has('x-request-id'));
    });

    it('refreshes token once on 401 and retries', async () => {
      await store.set({
        version: 1,
        authType: 'oauth',
        accessToken: 'expired-access-token',
        refreshToken: 'valid-refresh-token',
        clientId: 'brainmcp-cli',
        updatedAt: new Date().toISOString(),
      });

      let callCount = 0;
      let refreshedCount = 0;

      const mockFetch: typeof fetch = async (url) => {
        const urlStr = url.toString();
        if (urlStr.includes('/oauth2/token')) {
          refreshedCount += 1;
          return new Response(JSON.stringify({
            access_token: 'fresh-access-token',
            refresh_token: 'valid-refresh-token',
            token_type: 'Bearer',
            expires_in: 3600,
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (urlStr.includes('/api/v1/resource')) {
          callCount += 1;
          if (callCount === 1) {
            return new Response('Unauthorized', { status: 401 });
          }
          return new Response(JSON.stringify({ success: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({
          token_endpoint: 'https://mcp.brainmcp.ai/api/auth/oauth2/token',
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      };

      const apiClient = new ApiClient({
        store,
        fetchFn: mockFetch,
      });

      const res = await apiClient.request<{ success: boolean }>('/api/v1/resource');
      assert.equal(res.success, true);
      assert.equal(refreshedCount, 1);
      assert.equal(callCount, 2);

      const updatedCreds = await store.get();
      assert.equal(updatedCreds?.accessToken, 'fresh-access-token');
    });

    it('serializes concurrent 401 refreshes and reuses the rotated token', async () => {
      await store.set({
        version: 1,
        authType: 'oauth',
        accessToken: 'expired-shared-token',
        refreshToken: 'valid-shared-refresh',
        clientId: 'brainmcp-cli',
        updatedAt: new Date().toISOString(),
      });

      let oldTokenRequests = 0;
      let releaseOldRequests!: () => void;
      const bothOldRequestsArrived = new Promise<void>((resolve) => {
        releaseOldRequests = resolve;
      });
      let refreshCount = 0;
      const mockFetch: typeof fetch = async (url, init) => {
        const urlStr = url.toString();
        if (urlStr.includes('/.well-known/oauth-authorization-server')) {
          return Response.json({
            token_endpoint: 'https://mcp.brainmcp.ai/api/auth/oauth2/token',
          });
        }
        if (urlStr.includes('/oauth2/token')) {
          refreshCount += 1;
          return Response.json({
            access_token: 'rotated-shared-token',
            refresh_token: 'rotated-shared-refresh',
            token_type: 'Bearer',
            expires_in: 3600,
          });
        }
        const authorization = new Headers(init?.headers).get('authorization');
        if (authorization === 'Bearer expired-shared-token') {
          oldTokenRequests += 1;
          if (oldTokenRequests === 2) releaseOldRequests();
          await bothOldRequestsArrived;
          return new Response('Unauthorized', { status: 401 });
        }
        assert.equal(authorization, 'Bearer rotated-shared-token');
        return Response.json({ success: true });
      };

      const first = new ApiClient({ store, fetchFn: mockFetch });
      const second = new ApiClient({ store, fetchFn: mockFetch });
      const results = await Promise.all([
        first.request<{ success: boolean }>('/api/v1/resource'),
        second.request<{ success: boolean }>('/api/v1/resource'),
      ]);
      assert.deepEqual(results, [{ success: true }, { success: true }]);
      assert.equal(refreshCount, 1);
      assert.equal((await store.get())?.refreshLease, undefined);
      assert.equal((await store.get())?.accessToken, 'rotated-shared-token');
    });

    it('service tokens are blocked from /orient', async () => {
      const apiClient = new ApiClient({
        store,
        serviceToken: 'brain-srv-test-token',
      });

      await assert.rejects(
        async () => {
          await apiClient.request('/orient');
        },
        /Service tokens cannot access \/orient/
      );
    });
  });

  describe('AHI-031: Modular CLI Dispatcher', () => {
    it('dispatches --help and returns SUCCESS', async () => {
      let output = '';
      const code = await dispatch(['--help'], {
        output: (msg) => { output = msg; },
      });
      assert.equal(code, CLI_EXIT_CODES.SUCCESS);
      assert.ok(output.includes('brainmcp — configure BrainMCP'));
    });

    it('rejects unknown command and returns USAGE', async () => {
      const code = await dispatch(['unknown-cmd']);
      assert.equal(code, CLI_EXIT_CODES.USAGE_ERROR);
    });

    it('rejects --store-service-token without --service-token-stdin instead of starting OAuth', async (t) => {
      const errors = t.mock.method(console, 'error', () => undefined);
      const code = await dispatch(['login', '--store-service-token'], {
        store,
        output: () => assert.fail('login must not run'),
        openBrowser: async () => assert.fail('login must not open a browser'),
      });
      assert.equal(code, CLI_EXIT_CODES.USAGE_ERROR);
      assert.match(String(errors.mock.calls[0]?.arguments[0]), /--store-service-token is valid only with --service-token-stdin/);
      assert.equal(await store.get(), null);
    });

    it('rejects conflicting --all and --client flags', async () => {
      const code = await dispatch(['init', '--all', '--client', 'cursor']);
      assert.equal(code, CLI_EXIT_CODES.USAGE_ERROR);
    });

    it('dispatches whoami and exits AUTH_REQUIRED when signed out', async () => {
      let output = '';
      const code = await dispatch(['whoami', '--json'], {
        store,
        output: (msg) => { output = msg; },
      });
      assert.equal(code, CLI_EXIT_CODES.AUTH_REQUIRED);
      const parsed = JSON.parse(output);
      assert.equal(parsed.status, 'unauthenticated');
    });

    it('runs login, whoami, and logout against the dispatch baseDir, not the environment home', async (t) => {
      const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-dispatch-auth-'));
      t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));
      const envHome = process.env.BRAINMCP_HOME!;
      const envAccount = getCurrentAccountId(envHome);
      const requested = [...BRAINMCP_CLI_DEFAULT_SCOPES, 'digests:write'];
      // The listing reports the grant's scopes in another order than the token response.
      const listing = companionWorkspacesListing({ userId: 'user-dispatch', authorizationId: 'auth-dispatch', scopes: [...requested].reverse() });
      const oauthClient = new OAuthClient({
        issuerUrl: 'https://mcp.brainmcp.ai',
        fetchFn: async (url) => {
          if (String(url).includes('/oauth2/token')) {
            return Response.json({ access_token: 'dispatch-access', refresh_token: 'dispatch-refresh', token_type: 'Bearer', expires_in: 3600, scope: requested.join(' ') });
          }
          return new Response(null, { status: String(url).includes('/oauth2/revoke') ? 200 : 404 });
        },
      });

      const loginLines: string[] = [];
      assert.equal(await dispatch(['login', '--capture-digests'], {
        baseDir,
        store,
        oauthClient,
        apiClient: { request: async () => listing } as unknown as ApiClient,
        output: (msg) => loginLines.push(msg),
        openBrowser: async (authUrl) => {
          const url = new URL(authUrl);
          await fetch(`${url.searchParams.get('redirect_uri')}?code=mock-auth-code&state=${url.searchParams.get('state')}`);
          return true;
        },
      }), CLI_EXIT_CODES.SUCCESS);
      // Human output names the same scopes, in the same order, as --json and the stored grant.
      assert.ok(loginLines.includes(`  Scopes: ${[...requested].reverse().join(', ')}`), loginLines.join('\n'));
      assert.deepEqual((await store.get())?.scopes, [...requested].reverse());
      assert.equal(getCurrentAccountId(baseDir), 'user-dispatch');
      assert.equal(getCurrentAccountId(envHome), envAccount);

      let whoamiJson = '';
      assert.equal(await dispatch(['whoami', '--json'], { baseDir, store, output: (msg) => { whoamiJson = msg; } }), CLI_EXIT_CODES.SUCCESS);
      assert.equal(JSON.parse(whoamiJson).captureEnabled, true);

      let logoutJson = '';
      assert.equal(await dispatch(['logout', '--json'], { baseDir, store, oauthClient, output: (msg) => { logoutJson = msg; } }), CLI_EXIT_CODES.SUCCESS);
      assert.equal(JSON.parse(logoutJson).clearedCredentials, true);
      assert.equal(await store.get(), null);
      // Logout reset the account's local state in baseDir and deselected the account.
      assert.equal(getCurrentAccountId(baseDir), null);
      assert.equal(readPreferences(getAccountStateDir(baseDir, 'user-dispatch'))?.consent.captureEnabled, false);
    });
  });
});

describe('system browser opener', () => {
  const authorizeUrl = 'https://dash.brainmcp.ai/api/auth/oauth2/authorize?response_type=code&client_id=brainmcp-cli&state=s&code_challenge=c';

  it('passes the whole authorize URL as one argument, never through cmd, which splits at &', () => {
    assert.deepEqual(browserOpenCommand(authorizeUrl, 'win32'), { command: 'rundll32', args: ['url.dll,FileProtocolHandler', authorizeUrl] });
    assert.deepEqual(browserOpenCommand(authorizeUrl, 'darwin'), { command: 'open', args: [authorizeUrl] });
    assert.deepEqual(browserOpenCommand(authorizeUrl, 'linux'), { command: 'xdg-open', args: [authorizeUrl] });
  });

  it('settles once the opener has started, without waiting for it to exit', async () => {
    const started: unknown[][] = [];
    const fakeSpawn = (event: 'spawn' | 'error') => (...args: unknown[]) => {
      started.push(args);
      // An opener that never exits, like an xdg-open that stays with the browser.
      const child = Object.assign(new EventEmitter(), { unref: () => undefined });
      setImmediate(() => child.emit(event, event === 'error' ? new Error('ENOENT') : undefined));
      return child as unknown as ChildProcess;
    };
    assert.equal(await defaultOpenBrowser(authorizeUrl, 'linux', fakeSpawn('spawn')), true);
    assert.equal(await defaultOpenBrowser(authorizeUrl, 'win32', fakeSpawn('error')), false);
    assert.deepEqual(started.map(([command, args]) => [command, args]), [
      ['xdg-open', [authorizeUrl]],
      ['rundll32', ['url.dll,FileProtocolHandler', authorizeUrl]],
    ]);
  });
});

describe('login follow-ups (2026-10-19 CLI review)', () => {
  it('login --capture-digests on a stored service token says a service token cannot capture, not that capture is on', async () => {
    const store = new MemoryCredentialStore();
    await store.set({ version: 1, authType: 'service', serviceToken: 'svc-token', userId: 'service', updatedAt: new Date().toISOString() });
    await assert.rejects(
      () => login({ store, captureDigests: true, output: () => undefined }),
      (error: Error) => /service token, which cannot capture digests/.test(error.message) &&
        !/Already authenticated with digest capture/.test(error.message),
    );
  });

  it('login warns when the hook runtime init installed is older than this CLI', async (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-login-drift-'));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    fs.chmodSync(home, 0o700);
    const runtimeDir = path.join(home, 'runtime', 'v0.1.38');
    fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(path.join(home, 'runtime'), 0o700);
    fs.writeFileSync(path.join(runtimeDir, 'brainmcp-hook-runtime.mjs'), '// old runtime\n', { mode: 0o600 });
    const notes: string[] = [];
    await loginWithListing({
      listing: companionWorkspacesListing({ userId: 'user-drift', authorizationId: 'auth-drift' }),
      store: new MemoryCredentialStore(),
      runtimeHome: home,
      errorOutput: (message) => notes.push(message),
    });
    const warning = notes.find((note) => note.includes('runtime drift'));
    assert.ok(warning, notes.join('\n'));
    assert.match(warning, /v0\.1\.38/);
    assert.match(warning, /brainmcp init/);
  });
});

describe('re-login revokes the grant it replaced (2026-10-28 review sweep)', () => {
  const oldGrant = {
    version: 1 as const,
    authType: 'oauth' as const,
    accessToken: 'old-access',
    refreshToken: 'old-refresh',
    clientId: 'brainmcp-cli',
    userId: 'user-relogin',
    authorizationId: 'authorization-old',
    scopes: [...BRAINMCP_CLI_DEFAULT_SCOPES],
    updatedAt: new Date().toISOString(),
  };

  async function relogin(store: MemoryCredentialStore, input: { revokeStatus?: number; userId?: string; authorizationId?: string } = {}) {
    const revoked: Array<{ token: string | null; storedAccessToken: string | undefined }> = [];
    const notes: string[] = [];
    const fetchFn: typeof fetch = async (url, init) => {
      const href = String(url);
      if (href.includes('/oauth2/token')) {
        return Response.json({ access_token: 'new-access', refresh_token: 'new-refresh', token_type: 'Bearer', expires_in: 3600,
          scope: 'graph:read skills:read workflows:read offline_access' });
      }
      if (href.includes('/oauth2/revoke')) {
        // The replaced grant is revoked only after the new sign-in is stored.
        revoked.push({ token: new URLSearchParams(String(init?.body)).get('token'), storedAccessToken: (await store.get())?.accessToken });
        return new Response(null, { status: input.revokeStatus ?? 200 });
      }
      return new Response(null, { status: 404 });
    };
    await login({
      store,
      force: true,
      oauthClient: new OAuthClient({ issuerUrl: 'https://mcp.brainmcp.ai', fetchFn }),
      apiClient: { request: async () => companionWorkspacesListing({ userId: input.userId ?? 'user-relogin',
        authorizationId: input.authorizationId ?? 'authorization-new' }) } as unknown as ApiClient,
      output: (message) => notes.push(message),
      openBrowser: async (authUrl) => {
        const url = new URL(authUrl);
        await fetch(`${url.searchParams.get('redirect_uri')}?code=mock-auth-code&state=${url.searchParams.get('state')}`);
        return true;
      },
    });
    return { revoked, notes };
  }

  it('revokes the replaced refresh token of the same account after storing the new sign-in', async () => {
    const store = new MemoryCredentialStore();
    await store.set(oldGrant);
    const { revoked, notes } = await relogin(store);
    assert.deepEqual(revoked, [{ token: 'old-refresh', storedAccessToken: 'new-access' }]);
    assert.equal((await store.get())?.refreshToken, 'new-refresh');
    assert.equal(notes.some((note) => note.includes('did not confirm revoking')), false);
  });

  it('keeps the new sign-in and says so when the server does not confirm the revoke', async () => {
    const store = new MemoryCredentialStore();
    await store.set(oldGrant);
    const { revoked, notes } = await relogin(store, { revokeStatus: 503 });
    assert.equal(revoked.length, 1);
    assert.equal((await store.get())?.accessToken, 'new-access');
    assert.ok(notes.some((note) => note.includes('did not confirm revoking')), notes.join('\n'));
  });

  it('never revokes a dead grant, a grant mid-refresh, another account, or the new authorization', async () => {
    const live = new Date(Date.now() + 15_000).toISOString();
    for (const [label, replaced, login] of [
      // Revoking an already revoked refresh token makes Better Auth delete every CLI token of the user.
      ['marked for re-login', { ...oldGrant, reauthRequired: { reason: 'refresh_rejected' as const, oauthError: 'invalid_grant', detectedAt: live } }, {}],
      ['refresh in flight', { ...oldGrant, refreshLease: { leaseHolder: 'hook', expiresAt: live, revision: 1 } }, {}],
      ['another account', oldGrant, { userId: 'user-other' }],
      ['same authorization', oldGrant, { authorizationId: 'authorization-old' }],
    ] as const) {
      const store = new MemoryCredentialStore();
      await store.set(replaced);
      const { revoked } = await relogin(store, login);
      assert.deepEqual(revoked, [], label);
      assert.equal((await store.get())?.accessToken, 'new-access', label);
    }
  });
});

describe('login verifies and stores the grant it just issued', () => {
  async function loginWithWorkspaceFetch(store: MemoryCredentialStore, fetchWorkspaces: typeof fetch, revokeStatus = 200) {
    const revoked: Array<string | null> = [];
    let tokenExchanges = 0;
    let browserOpens = 0;
    let lookupAttempts = 0;
    const fetchFn: typeof fetch = async (url, init) => {
      const href = String(url);
      if (href.includes('/oauth2/token')) {
        tokenExchanges += 1;
        return Response.json({ access_token: 'issued-access', refresh_token: 'issued-refresh', token_type: 'Bearer', expires_in: 3600,
          scope: 'graph:read skills:read workflows:read offline_access' });
      }
      if (href.includes('/oauth2/revoke')) {
        revoked.push(new URLSearchParams(String(init?.body)).get('token'));
        return new Response(null, { status: revokeStatus });
      }
      return new Response(null, { status: 404 });
    };
    const apiClient = new ApiClient({ store, apiUrl: 'https://api.brainmcp.ai', fetchFn: async (url, init) => {
      lookupAttempts += 1;
      assert.equal(String(url), 'https://api.brainmcp.ai/api/mcp/workspaces');
      assert.equal(init?.method, 'GET');
      assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer issued-access');
      return fetchWorkspaces(url, init);
    } });
    const error = await login({
      store,
      json: true,
      oauthClient: new OAuthClient({ issuerUrl: 'https://mcp.brainmcp.ai', fetchFn }),
      apiClient,
      output: () => undefined,
      errorOutput: () => undefined,
      openBrowser: async (authUrl) => {
        browserOpens += 1;
        const url = new URL(authUrl);
        await fetch(`${url.searchParams.get('redirect_uri')}?code=mock-auth-code&state=${url.searchParams.get('state')}`);
        return true;
      },
    }).then(() => undefined, (caught: unknown) => caught);
    return { error, revoked, tokenExchanges, browserOpens, lookupAttempts };
  }

  const identity = { userId: 'user-issued', authorizationId: 'authorization-issued' };

  it('retries a workspace response timed out while reading the body with the same OAuth grant', { timeout: 10_000 }, async () => {
    const store = new MemoryCredentialStore();
    let firstSignal: AbortSignal | undefined;
    const result = await loginWithWorkspaceFetch(store, async (_url, init) => {
      assert.equal(await store.get(), null);
      if (firstSignal) return Response.json(companionWorkspacesListing(identity));
      const signal = init?.signal;
      assert.ok(signal);
      firstSignal = signal;
      return new Response(new ReadableStream({
        start(controller) {
          signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
        },
      }), { headers: { 'Content-Type': 'application/json' } });
    });
    assert.equal(result.error, undefined);
    assert.equal(firstSignal?.aborted, true);
    assert.equal(result.lookupAttempts, 2);
    assert.equal(result.browserOpens, 1);
    assert.equal(result.tokenExchanges, 1);
    assert.deepEqual(result.revoked, []);
    assert.equal((await store.get())?.authorizationId, identity.authorizationId);
    assert.equal((await store.get())?.defaultWorkspaceId, WORKSPACE_A);
  });

  it('tries only once more after a temporary HTTP failure and revokes the grant if it still fails', async () => {
    const store = new MemoryCredentialStore();
    const statuses = [503, 502];
    const { error, revoked, lookupAttempts } = await loginWithWorkspaceFetch(store, async () =>
      new Response(null, { status: statuses.shift() ?? 200 }));
    assert.match(String(error), /status 502/);
    assert.equal(lookupAttempts, 2);
    assert.deepEqual(revoked, ['issued-refresh']);
    assert.equal(await store.get(), null);
  });

  it('revokes the issued refresh token when the listing, an identity check, or the workspace grant fails, and reports the original error', async () => {
    const listing = companionWorkspacesListing(identity);
    for (const [label, fetchWorkspaces, pattern] of [
      ['forbidden', async () => new Response(null, { status: 403 }), /status 403/],
      ['retry delay exceeds budget', async () => new Response(null, { status: 503, headers: { 'Retry-After': '10' } }), /status 503/],
      ['wrong client', async () => Response.json({ ...listing, account: { ...listing.account, clientId: 'other' } }), /not bound to the BrainMCP CLI client/],
      ['no default', async () => Response.json(companionWorkspacesListing({ ...identity, workspaceIds: [WORKSPACE_A, WORKSPACE_B], defaultWorkspaceId: null })), /did not return a default workspace/],
    ] as const) {
      const store = new MemoryCredentialStore();
      const { error, revoked, lookupAttempts } = await loginWithWorkspaceFetch(store, fetchWorkspaces);
      assert.match(String(error), pattern, label);
      assert.equal(lookupAttempts, 1, label);
      assert.deepEqual(revoked, ['issued-refresh'], label);
      assert.equal(await store.get(), null, label);
    }
  });

  it('still reports the original error when the revoke itself fails', async () => {
    const store = new MemoryCredentialStore();
    const { error, revoked } = await loginWithWorkspaceFetch(store, async () => new Response(null, { status: 403 }), 503);
    assert.match(String(error), /status 403/);
    assert.equal(revoked.length, 1);
  });

  it('does not revoke a sign-in that succeeded', async () => {
    const store = new MemoryCredentialStore();
    const { error, revoked, lookupAttempts } = await loginWithWorkspaceFetch(store, async () => Response.json(companionWorkspacesListing(identity)));
    assert.equal(error, undefined);
    assert.deepEqual(revoked, []);
    assert.equal(lookupAttempts, 1);
    assert.equal((await store.get())?.refreshToken, 'issued-refresh');
  });
});

describe('logout with a damaged or half-deleted vault sign-in (2026-10-19 CLI review)', () => {
  class FlakyDeleteVault extends MemorySecretVault {
    failDelete = false;
    override async deleteSecret(key?: string): Promise<void> {
      if (this.failDelete) throw new Error('keyring locked');
      await super.deleteSecret(key);
    }
  }

  function vaultHome(t: { after: (fn: () => void) => void }) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-logout-vault-'));
    fs.chmodSync(home, 0o700);
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const vault = new FlakyDeleteVault();
    const store = new VaultCredentialStore(vault, new FileCredentialStore({ baseDir: home }), home);
    return { home, vault, store };
  }

  const revokingClient = (revoked: string[]) => new OAuthClient({
    issuerUrl: 'https://mcp.brainmcp.ai',
    fetchFn: async (url, init) => {
      if (url.toString().includes('/oauth2/revoke')) {
        revoked.push(new URLSearchParams(String(init?.body)).get('token') ?? '');
        return new Response(null, { status: 200 });
      }
      return Response.json({ revocation_endpoint: 'https://mcp.brainmcp.ai/api/auth/oauth2/revoke' });
    },
  });

  it('revokes the grant of an incomplete split sign-in (credentials_incomplete) before clearing it', async (t) => {
    const { home, vault, store } = vaultHome(t);
    // The tokens half of a split sign-in whose marker lost its metadata.
    await vault.setSecret(JSON.stringify({ format: 'brainmcp.vault-split.v1', authType: 'oauth', accessToken: 'a', refreshToken: 'refresh-to-revoke' }));
    fs.writeFileSync(path.join(home, 'credentials.backend.json'), JSON.stringify({ backend: 'os_vault', updatedAt: 'x' }), { mode: 0o600 });
    const current = await store.get();
    assert.equal(current?.reauthRequired?.reason, 'credentials_incomplete');
    const revoked: string[] = [];
    const lines: string[] = [];
    await logout({ store, oauthClient: revokingClient(revoked), runtimeHome: home, json: true, output: (line) => lines.push(line) });
    assert.deepEqual(revoked, ['refresh-to-revoke']);
    const parsed = JSON.parse(lines[0]!);
    assert.equal(parsed.clearedCredentials, true);
    assert.equal(parsed.revokedOnServer, true);
    assert.equal(await vault.getSecret(), null);
  });

  it('a vault that refuses the delete fails logout, and the next logout retries it instead of saying "Not currently logged in"', async (t) => {
    const { home, vault, store } = vaultHome(t);
    await store.set({ version: 1, authType: 'oauth', accessToken: 'access', refreshToken: 'refresh', userId: 'account-a',
      authorizationId: 'grant-a', updatedAt: new Date().toISOString() });
    vault.failDelete = true;
    const revoked: string[] = [];
    await assert.rejects(logout({ store, oauthClient: revokingClient(revoked), runtimeHome: home, output: () => undefined }),
      /OS credential vault refused to delete its copy.*brainmcp logout/);
    assert.equal(await store.get(), null);
    // Still refused: reported again, still retryable.
    await assert.rejects(logout({ store, oauthClient: revokingClient(revoked), runtimeHome: home, output: () => undefined }),
      /OS credential vault refused/);
    vault.failDelete = false;
    const lines: string[] = [];
    await logout({ store, oauthClient: revokingClient(revoked), runtimeHome: home, output: (line) => lines.push(line) });
    assert.match(lines.join('\n'), /Finished the earlier logout/);
    assert.equal(await vault.getSecret(), null);
    const after: string[] = [];
    await logout({ store, oauthClient: revokingClient(revoked), runtimeHome: home, output: (line) => after.push(line) });
    assert.deepEqual(after, ['Not currently logged in.']);
  });
});

describe('a re-login keeps digest capture for the same account (2026-11-30)', () => {
  const OLD_AUTHORIZATION = 'authorization-old';
  const NEW_AUTHORIZATION = 'authorization-new';
  const ACCOUNT = 'user-capture';
  const now = () => new Date().toISOString();

  /** A Brain home signed in as `accountId` with capture on for WORKSPACE_A (consent revision 1). */
  function captureHome(t: { after: (fn: () => void) => void }, options: { includePrompts?: boolean } = {}) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'brainmcp-relogin-capture-'));
    fs.chmodSync(home, 0o700);
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    switchCurrentAccount(home, ACCOUNT);
    enableCapture({ baseDir: home, workspaceId: WORKSPACE_A, includePrompts: options.includePrompts });
    return home;
  }

  function signedIn(scopes: string[], extra: { reauthRequired?: boolean } = {}) {
    return {
      version: 1 as const,
      authType: 'oauth' as const,
      accessToken: 'old-access',
      refreshToken: 'old-refresh',
      clientId: BRAINMCP_CLI_CLIENT_ID,
      userId: ACCOUNT,
      authorizationId: OLD_AUTHORIZATION,
      scopes,
      workspaces: [WORKSPACE_A],
      defaultWorkspaceId: WORKSPACE_A,
      ...(extra.reauthRequired ? { reauthRequired: { reason: 'refresh_rejected' as const, oauthError: 'invalid_grant', detectedAt: now() } } : {}),
      updatedAt: now(),
    };
  }

  function queue(home: string, digestId: string, options: {
    status?: 'failed' | 'cancelled';
    captureTrigger?: 'manual' | 'session_end';
    authorizationId?: string;
    consentRevision?: number;
  } = {}) {
    enqueueCaptureItem({
      digestId,
      workspaceId: WORKSPACE_A,
      authorizationId: options.authorizationId ?? OLD_AUTHORIZATION,
      consentRevision: options.consentRevision ?? 1,
      captureTrigger: options.captureTrigger ?? 'session_end',
      policyVersion: CAPTURE_POLICY_VERSION,
      digestText: JSON.stringify({ clientDigestId: digestId, summary: 'bounded summary' }),
      projectRoots: [home],
      contentRootsComplete: true,
    }, home);
    if (options.status === 'failed') {
      updateQueueItem(digestId, { status: 'failed', failureClass: 'auth_required', attempts: 1,
        lastError: 'BrainMCP CLI sign-in expired or was revoked. Run `brainmcp login` to sign in again.' }, home);
    } else if (options.status === 'cancelled') {
      updateQueueItem(digestId, { status: 'cancelled', lastError: 'Capture disabled by user' }, home);
    }
  }

  /** Signs in through the browser fixture; the server grants exactly the scopes the CLI asked for. */
  async function signIn(input: {
    home: string;
    store: CredentialStore;
    userId?: string;
    workspaceIds?: string[];
    defaultWorkspaceId?: string;
    captureDigests?: boolean;
    force?: boolean;
    json?: boolean;
  }) {
    let requested = '';
    const out: string[] = [];
    const err: string[] = [];
    const fetchFn: typeof fetch = async (url) => {
      const href = String(url);
      if (href.includes('/oauth2/token')) {
        return Response.json({ access_token: 'new-access', refresh_token: 'new-refresh', token_type: 'Bearer', expires_in: 3600, scope: requested });
      }
      if (href.includes('/oauth2/revoke')) return new Response(null, { status: 200 });
      return new Response(null, { status: 404 });
    };
    await login({
      store: input.store,
      runtimeHome: input.home,
      json: input.json,
      force: input.force,
      captureDigests: input.captureDigests,
      oauthClient: new OAuthClient({ issuerUrl: 'https://mcp.brainmcp.ai', fetchFn }),
      apiClient: { request: async () => companionWorkspacesListing({ userId: input.userId ?? ACCOUNT, authorizationId: NEW_AUTHORIZATION,
        workspaceIds: input.workspaceIds, defaultWorkspaceId: input.defaultWorkspaceId, scopes: requested.split(' ') }) } as unknown as ApiClient,
      output: (message) => out.push(message),
      errorOutput: (message) => err.push(message),
      openBrowser: async (authUrl) => {
        const url = new URL(authUrl);
        requested = url.searchParams.get('scope') ?? '';
        await fetch(`${url.searchParams.get('redirect_uri')}?code=mock-auth-code&state=${url.searchParams.get('state')}`);
        return true;
      },
    });
    return { requested: requested.split(' '), out: out.join('\n'), err: err.join('\n'), json: input.json ? JSON.parse(out.at(-1)!) : undefined };
  }

  function statuses(home: string) {
    return Object.fromEntries(listQueueItems(home).map((item) => [item.digestId, `${item.status}@${item.authorizationId}`]));
  }

  it('a plain login after a rejected grant asks for digest capture again, keeps consent, and delivers the queued captures', async (t) => {
    const home = captureHome(t);
    const store = new FileCredentialStore({ baseDir: home });
    await store.set(signedIn([...BRAINMCP_CLI_DEFAULT_SCOPES, 'digests:write'], { reauthRequired: true }));
    queue(home, 'pending-1');
    queue(home, 'pending-2');
    queue(home, 'failed-signed-out', { status: 'failed' });
    queue(home, 'withdrawn', { status: 'cancelled' });
    queue(home, 'manual-1', { captureTrigger: 'manual' });
    const before = readPreferences(home)!;

    const { requested, out } = await signIn({ home, store });

    assert.ok(requested.includes('digests:write'), requested.join(' '));
    assert.match(out, /Digest capture is on for this account, so this sign-in also asks for digest capture \(digests:write\)/);
    const after = readPreferences(home)!;
    assert.equal(after.consent.captureEnabled, true);
    assert.equal(after.consent.revision, before.consent.revision);
    assert.equal(after.enabledWorkspaceId, WORKSPACE_A);
    assert.deepEqual(statuses(home), {
      'pending-1': `pending@${NEW_AUTHORIZATION}`,
      'pending-2': `pending@${NEW_AUTHORIZATION}`,
      'failed-signed-out': `pending@${NEW_AUTHORIZATION}`,
      // Withdrawn work stays withdrawn.
      withdrawn: `cancelled@${OLD_AUTHORIZATION}`,
      'manual-1': `pending@${NEW_AUTHORIZATION}`,
    });
    assert.match(out, new RegExp(`Digest capture stays on \\(workspace ${WORKSPACE_A}\\)\\. 3 queued captures moved to this sign-in; the next lifecycle hook sends them\\. 1 queued manual capture waits for \x60brainmcp capture now\x60\\.`));

    // The next background delivery sends the automatic captures under the new sign-in.
    const sent: string[] = [];
    const apiClient = new ApiClient({ store, apiUrl: 'https://fixture.invalid', fetchFn: async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)).clientDigestId);
      return Response.json({ ok: true });
    } });
    const flushed = await flushCaptureQueue({ apiClient, baseDir: home, allowAutomatic: true });
    assert.equal(flushed.sent, 3);
    assert.deepEqual(sent.sort(), ['failed-signed-out', 'pending-1', 'pending-2']);
  });

  it('login --capture-digests --force on a healthy sign-in keeps the prompt opt-in and the consent revision', async (t) => {
    const home = captureHome(t, { includePrompts: true });
    const store = new FileCredentialStore({ baseDir: home });
    await store.set(signedIn([...BRAINMCP_CLI_DEFAULT_SCOPES, 'digests:write']));
    queue(home, 'pending-1');
    const before = readPreferences(home)!;

    const { json, err } = await signIn({ home, store, captureDigests: true, force: true, json: true });

    const after = readPreferences(home)!;
    assert.equal(after.consent.includePrompts, true);
    assert.equal(after.consent.revision, before.consent.revision);
    assert.deepEqual(statuses(home), { 'pending-1': `pending@${NEW_AUTHORIZATION}` });
    assert.deepEqual(json.capture, { state: 'on', workspaceId: WORKSPACE_A, kept: true, queued: 1, cancelled: 0 });
    assert.match(err, /Digest capture stays on/);
    assert.match(err, /Your prompts stay included; to stop including them, run `brainmcp capture enable`/);
  });

  it('a sign-in that switches accounts still resets that account and leaves the previous one as it was', async (t) => {
    const home = captureHome(t);
    const store = new FileCredentialStore({ baseDir: home });
    await store.set(signedIn([...BRAINMCP_CLI_DEFAULT_SCOPES, 'digests:write'], { reauthRequired: true }));
    queue(home, 'first-account');
    // The other account turned capture on in an earlier sign-in on this machine.
    switchCurrentAccount(home, 'user-other');
    enableCapture({ baseDir: home, workspaceId: WORKSPACE_A });
    queue(home, 'other-account', { authorizationId: 'authorization-other-earlier' });
    switchCurrentAccount(home, ACCOUNT);

    const { out } = await signIn({ home, store, userId: 'user-other' });
    assert.match(out, /This account was also granted digest upload \(digests:write\).*run `brainmcp login --force`\./);

    assert.equal(getCurrentAccountId(home), 'user-other');
    assert.equal(readPreferences(home)?.consent.captureEnabled, false);
    assert.deepEqual(statuses(home), { 'other-account': 'cancelled@authorization-other-earlier' });
    assert.match(out, /Digest capture is now off for this account because this sign-in switched from another account, and capture never carries over between accounts\. 1 queued capture from before this sign-in was cancelled and will not be sent\. To turn it back on, run `brainmcp capture enable`\./);
    const firstAccountDir = getAccountStateDir(home, ACCOUNT);
    assert.equal(readPreferences(firstAccountDir)?.consent.captureEnabled, true);
    assert.deepEqual(statuses(firstAccountDir), { 'first-account': `pending@${OLD_AUTHORIZATION}` });

    const again = await signIn({ home, store, userId: 'user-other', force: true });
    assert.equal(again.requested.includes('digests:write'), false);
    assert.doesNotMatch(again.out, /also granted digest upload/);
  });

  it('turns capture off and says so when the same account signs in without digests:write', async (t) => {
    const home = captureHome(t);
    const store = new FileCredentialStore({ baseDir: home });
    // The replaced sign-in lacked the scope, so a plain login does not ask for it.
    await store.set(signedIn([...BRAINMCP_CLI_DEFAULT_SCOPES], { reauthRequired: true }));
    queue(home, 'pending-1');
    queue(home, 'pending-2');

    const { requested, json, err } = await signIn({ home, store, json: true });

    assert.equal(requested.includes('digests:write'), false);
    assert.equal(readPreferences(home)?.consent.captureEnabled, false);
    assert.deepEqual(json.capture, { state: 'off', workspaceId: WORKSPACE_A, kept: false, resetReason: 'no_digest_scope', queued: 0, cancelled: 2 });
    assert.match(err, /Digest capture is now off for this account because this sign-in does not include digest capture \(digests:write\)\. 2 queued captures from before this sign-in were cancelled and will not be sent\. To turn it back on, run `brainmcp login --capture-digests --force`\./);
  });

  it('turns capture off and says so when the same account signs in without the capture workspace', async (t) => {
    const home = captureHome(t);
    const store = new FileCredentialStore({ baseDir: home });
    await store.set(signedIn([...BRAINMCP_CLI_DEFAULT_SCOPES, 'digests:write'], { reauthRequired: true }));
    queue(home, 'pending-1');

    const { out } = await signIn({ home, store, workspaceIds: [WORKSPACE_B] });

    assert.equal(readPreferences(home)?.consent.captureEnabled, false);
    assert.deepEqual(statuses(home), { 'pending-1': `cancelled@${OLD_AUTHORIZATION}` });
    assert.match(out, /because this sign-in cannot reach the capture workspace\. 1 queued capture from before this sign-in was cancelled and will not be sent\. To turn it back on, run `brainmcp capture enable`\./);
  });

  it('moves undelivered work, in flight included, and requeues sign-in failures of the current consent only', async (t) => {
    const home = captureHome(t);
    queue(home, 'pending');
    queue(home, 'withdrawn', { status: 'cancelled' });
    queue(home, 'earlier-consent', { status: 'failed', consentRevision: 0 });
    queue(home, 'in-flight');
    updateQueueItem('in-flight', { status: 'sending', deliveryLease: { owner: 'other-run', expiresAt: new Date(Date.now() + 60_000).toISOString() } }, home);

    const move = await moveCaptureQueueToAuthorization({ baseDir: home, authorizationId: NEW_AUTHORIZATION });

    assert.deepEqual(move, { moved: 3, requeued: 0, waiting: 2, manual: 0, unsendable: 0 });
    assert.deepEqual(statuses(home), {
      pending: `pending@${NEW_AUTHORIZATION}`,
      withdrawn: `cancelled@${OLD_AUTHORIZATION}`,
      'earlier-consent': `failed@${NEW_AUTHORIZATION}`,
      'in-flight': `sending@${NEW_AUTHORIZATION}`,
    });
  });

  it('says how to resume paused capture, and that its queued captures will not be sent', () => {
    assert.equal(
      loginCaptureMessage({ state: 'paused', workspaceId: WORKSPACE_A, kept: true, queued: 0, unsendable: 2, cancelled: 0 }, { scopes: ['digests:write'] }),
      `Digest capture stays paused (workspace ${WORKSPACE_A}) because the capture policy changed; run \`brainmcp capture enable\` to accept it. 2 queued captures are not covered by the current capture consent and will not be sent.`
    );
    // Nothing to say when capture was off and nothing was cancelled.
    assert.equal(loginCaptureMessage({ state: 'off', workspaceId: null, kept: false, queued: 0, cancelled: 0 }, { scopes: [] }), undefined);
  });

  /** A delivery pass whose first request waits until `release` is called. */
  function heldDelivery(home: string, store: CredentialStore, sent: string[]) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const firstRequest = new Promise<void>((resolve) => { started = resolve; });
    const apiClient = {
      getEffectiveCredentials: () => store.get(),
      request: async (_path: string, options: { body: { clientDigestId: string }; beforeSend?: () => boolean }) => {
        options.beforeSend?.();
        sent.push(options.body.clientDigestId);
        if (sent.length === 1) { started(); await gate; }
        return {};
      },
    } as unknown as ApiClient;
    return { apiClient, firstRequest, release, done: flushCaptureQueue({ apiClient, baseDir: home, allowAutomatic: true }) };
  }

  it('a delivery already running under the old sign-in does not cancel the captures login moved', async (t) => {
    const home = captureHome(t);
    const store = new FileCredentialStore({ baseDir: home });
    await store.set(signedIn([...BRAINMCP_CLI_DEFAULT_SCOPES, 'digests:write']));
    for (const id of ['q1', 'q2', 'q3']) queue(home, id);
    const sent: string[] = [];
    const running = heldDelivery(home, store, sent);
    await running.firstRequest;

    await signIn({ home, store, force: true });
    running.release();
    await running.done;

    assert.deepEqual(sent, ['q1']);
    assert.deepEqual(statuses(home), {
      q1: `delivered@${NEW_AUTHORIZATION}`, q2: `pending@${NEW_AUTHORIZATION}`, q3: `pending@${NEW_AUTHORIZATION}`,
    });
    assert.equal((await flushCaptureQueue({ apiClient: running.apiClient, baseDir: home, allowAutomatic: true })).sent, 2);
  });

  it('a delivery cannot claim captures between the new sign-in being stored and the queue moving', async (t) => {
    const home = captureHome(t);
    const store = new FileCredentialStore({ baseDir: home });
    await store.set(signedIn([...BRAINMCP_CLI_DEFAULT_SCOPES, 'digests:write'], { reauthRequired: true }));
    for (const id of ['q1', 'q2']) queue(home, id);
    const apiClient = { getEffectiveCredentials: () => store.get(), request: async () => assert.fail('nothing may be sent mid sign-in') } as unknown as ApiClient;
    let between: Awaited<ReturnType<typeof flushCaptureQueue>> | undefined;
    const original = store.withRefreshLock.bind(store);
    store.withRefreshLock = async (fn) => {
      const result = await original(fn);
      if (!between && (await store.get())?.authorizationId === NEW_AUTHORIZATION) {
        between = await flushCaptureQueue({ apiClient, baseDir: home, allowAutomatic: true });
      }
      return result;
    };

    await signIn({ home, store });

    assert.equal(between?.queueBusy, true);
    assert.deepEqual(statuses(home), { q1: `pending@${NEW_AUTHORIZATION}`, q2: `pending@${NEW_AUTHORIZATION}` });
  });

  it('a busy capture queue stops the move before the new sign-in is stored', async (t) => {
    const home = captureHome(t);
    const held = await acquireSessionLock('capture-queue', { baseDir: home });
    t.after(() => held.release());
    let stored = false;
    await assert.rejects(moveCaptureQueueToAuthorization({ baseDir: home, authorizationId: NEW_AUTHORIZATION, timeoutMs: 50,
      beforeMove: async () => { stored = true; } }), SessionLockTimeoutError);
    assert.equal(stored, false);
  });

  for (const [label, scopes, force] of [
    ['--force', [...BRAINMCP_CLI_DEFAULT_SCOPES, 'digests:write'], true],
    ['adding the scope', [...BRAINMCP_CLI_DEFAULT_SCOPES], false],
  ] as const) {
    it(`login --capture-digests ${label} renews paused consent without the earlier prompt opt-in`, async (t) => {
      const home = captureHome(t, { includePrompts: true });
      const paused = readPreferences(home)!;
      writePreferences({ ...paused, consent: { ...paused.consent, policyVersion: '2026-01-01.capture-v1' } }, home);
      const store = new FileCredentialStore({ baseDir: home });
      await store.set(signedIn([...scopes]));
      queue(home, 'before-pause');

      const { out } = await signIn({ home, store, captureDigests: true, force });

      const after = readPreferences(home)!;
      assert.equal(after.consent.policyVersion, CAPTURE_POLICY_VERSION);
      assert.equal(after.consent.captureEnabled, true);
      assert.equal(after.consent.includePrompts, false);
      assert.match(out, /Digest capture is on \(workspace [^)]+\)\. Prompts are no longer included; run `brainmcp capture enable --include-prompts` to include them\. 1 queued capture is not covered by the current capture consent and will not be sent\./);
    });
  }

  it('login --capture-digests says when capture stays on another workspace than the new default', async (t) => {
    const home = captureHome(t);
    const store = new FileCredentialStore({ baseDir: home });
    await store.set(signedIn([...BRAINMCP_CLI_DEFAULT_SCOPES, 'digests:write']));

    const { out } = await signIn({ home, store, captureDigests: true, force: true,
      workspaceIds: [WORKSPACE_A, WORKSPACE_B], defaultWorkspaceId: WORKSPACE_B });

    assert.equal(readPreferences(home)?.enabledWorkspaceId, WORKSPACE_A);
    assert.ok(out.includes(`to move capture there, run \`brainmcp capture enable --workspace ${WORKSPACE_B}\``), out);
  });

  for (const label of ['read without its other half', 'not found'] as const) {
    it(`a plain login keeps capture when the stored sign-in is ${label}`, async (t) => {
      const home = captureHome(t);
      const store = new MemoryCredentialStore();
      if (label !== 'not found') {
        await store.set({ version: 1, authType: 'oauth', refreshToken: 'old-refresh', updatedAt: now(),
          reauthRequired: { reason: 'credentials_incomplete', detail: 'marker missing', detectedAt: now() } });
      }
      queue(home, 'pending-1');

      const { requested } = await signIn({ home, store });

      assert.ok(requested.includes('digests:write'), requested.join(' '));
      assert.equal(readPreferences(home)?.consent.captureEnabled, true);
      assert.deepEqual(statuses(home), { 'pending-1': `pending@${NEW_AUTHORIZATION}` });
    });
  }

  it('signs in with an unreadable preferences file and leaves it as it was', async (t) => {
    const home = captureHome(t);
    const store = new FileCredentialStore({ baseDir: home });
    await store.set(signedIn([...BRAINMCP_CLI_DEFAULT_SCOPES, 'digests:write'], { reauthRequired: true }));
    queue(home, 'pending-1');
    fs.writeFileSync(getPreferencesPath(home), '{not json', { mode: 0o600 });

    const { out } = await signIn({ home, store });

    assert.equal((await store.get())?.authorizationId, NEW_AUTHORIZATION);
    assert.equal(fs.readFileSync(getPreferencesPath(home), 'utf8'), '{not json');
    assert.deepEqual(statuses(home), { 'pending-1': `pending@${NEW_AUTHORIZATION}` });
    assert.match(out, /capture settings could not be read.*Run `brainmcp doctor`\./);
  });
});
