import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiClient, CompanionReauthRequiredError, refreshRequestEndpoint } from './api-client.js';
import { MemoryCredentialStore, type StoredCredentials } from './credentials.js';
import { OAuthClient, OAuthRefreshFailedError } from './oauth-client.js';

async function oauthStore() {
  const store = new MemoryCredentialStore();
  await store.set({ version: 1, authType: 'oauth', accessToken: 'old-token', refreshToken: 'old-refresh',
    authorizationId: 'grant-a', userId: 'user-a', scopes: ['graph:read'], updatedAt: new Date().toISOString() });
  return store;
}

test('companion REST defaults to the API origin independently of OAuth', async () => {
  const seen: string[] = [];
  const api = new ApiClient({
    store: await oauthStore(),
    apiUrl: 'https://api.brainmcp.ai',
    fetchFn: async (input) => {
      seen.push(String(input));
      return Response.json({ ok: true });
    },
  });
  await api.request('/api/mcp/workspaces');
  assert.equal(seen[0], 'https://api.brainmcp.ai/api/mcp/workspaces');
});

test('a 404 from the MCP host names the API origin and omits the response body', async () => {
  const api = new ApiClient({
    store: await oauthStore(),
    apiUrl: 'https://mcp.brainmcp.ai',
    fetchFn: async () => new Response('secret-workspace-body', { status: 404 }),
  });
  await assert.rejects(
    api.request('/api/mcp/workspaces'),
    (error: Error) =>
      error.message.includes('api.brainmcp.ai') &&
      error.message.includes('/api/mcp/workspaces') &&
      !error.message.includes('secret-workspace-body')
  );
});

test('an explicit login verification token is never overwritten or refreshed using the old grant', async () => {
  const store = await oauthStore();
  const seen: string[] = [];
  const api = new ApiClient({ store, serviceToken: 'service-token', fetchFn: async (_, init) => {
    seen.push(new Headers(init?.headers).get('Authorization')!);
    return new Response('{}', { status: 401 });
  } });
  await assert.rejects(api.request('/api/mcp/workspaces', { headers: { authorization: 'Bearer new-login-token' } }), /401/);
  assert.deepEqual(seen, ['Bearer new-login-token']);
  assert.equal((await store.get())?.accessToken, 'old-token');
});

test('effective credential identity and the transmitted bearer agree when OAuth and an env service token coexist', async () => {
  const store = await oauthStore();
  const api = new ApiClient({ store, serviceToken: 'service-token', fetchFn: async (_, init) => {
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer old-token');
    return Response.json({ ok: true });
  } });
  assert.equal((await api.getEffectiveCredentials())?.authorizationId, 'grant-a');
  await api.request('/api/workspaces/test/orient');
});

test('credential-bearing API requests reject other origins before fetch', async () => {
  const api = new ApiClient({ store: await oauthStore(), fetchFn: async () => { throw new Error('must not fetch'); } });
  await assert.rejects(api.request('https://untrusted.example/capture'), /configured API origin/);
});

test('request timeout covers the response body and OAuth discovery during a 401 refresh', async () => {
  const stalledBody = new ApiClient({ store: await oauthStore(), timeoutMs: 25,
    fetchFn: async () => new Response(new ReadableStream({ start() {} })) });
  await assert.rejects(stalledBody.request('/read'), /timed out/);
  let calls = 0;
  const stalledRefresh = new ApiClient({ store: await oauthStore(), timeoutMs: 25, fetchFn: async () => {
    if (++calls === 1) return new Response(null, { status: 401 });
    return new Promise<Response>(() => {});
  } });
  await assert.rejects(stalledRefresh.request('/read'), /timed out/);
});

test('an account switch during a 401 never retries with another account token', async () => {
  const store = await oauthStore();
  let calls = 0;
  const api = new ApiClient({ store, fetchFn: async () => {
    calls += 1;
    await store.set({ version: 1, authType: 'oauth', accessToken: 'other-token', refreshToken: 'other-refresh',
      authorizationId: 'grant-b', userId: 'user-b', updatedAt: new Date().toISOString() });
    return new Response(null, { status: 401 });
  } });
  await assert.rejects(api.request('/read'), /401/);
  assert.equal(calls, 1);
});

test('a grant-bound request stops when preflight refresh finds a replacement grant', async (t) => {
  const store = await oauthStore();
  const original = (await store.get())!;
  await store.set({ ...original, expiresAt: new Date(Date.now() + 15_000).toISOString() });
  const withRefreshLock = store.withRefreshLock.bind(store);
  t.mock.method(store, 'withRefreshLock', async (action: (current: StoredCredentials | null) => Promise<unknown>) => {
    await store.set({ ...original, authorizationId: 'grant-b', accessToken: 'replacement-token' });
    return withRefreshLock(action);
  });
  let requests = 0;
  const api = new ApiClient({ store, fetchFn: async () => {
    requests += 1;
    return Response.json({ ok: true });
  } });
  await assert.rejects(api.request('/api/workspaces/test/digests', {
    method: 'POST', body: {}, expectedAuthorizationId: original.authorizationId,
  }), /authorization changed before the request/);
  assert.equal(requests, 0);
});

test('refresh rejects expanded or reduced scopes without replacing the last credential', async () => {
  for (const scope of ['graph:read digests:write', '']) {
    const store = await oauthStore();
    const oauthClient = new OAuthClient({ fetchFn: async (url) => String(url).includes('.well-known')
      ? new Response(null, { status: 404 })
      : Response.json({ access_token: 'new-token', token_type: 'Bearer', scope }) });
    const api = new ApiClient({ store, oauthClient, fetchFn: async () => new Response(null, { status: 401 }) });
    await assert.rejects(api.request('/read'), /scopes/);
    assert.equal((await store.get())?.accessToken, 'old-token');
  }
});

test('errors never persist or print remote response bodies', async () => {
  const api = new ApiClient({ store: await oauthStore(), fetchFn: async () => Response.json({ error: 'old-refresh private captured text' }, { status: 400 }) });
  await assert.rejects(api.request('/read'), (error: Error) => !error.message.includes('old-refresh') && !error.message.includes('private captured text'));
});

test('errors carry only the API error code token from a JSON body', async () => {
  const failWith = async (response: () => Response) => {
    const api = new ApiClient({ store: await oauthStore(), fetchFn: async () => response() });
    try {
      await api.request('/api/workspaces/w/digests', { method: 'POST', body: {} });
    } catch (error) {
      return error as Error & { status?: number; code?: string };
    }
    throw new Error('expected the request to fail');
  };
  const capped = await failWith(() => Response.json(
    { code: 'pending_digest_cap_reached', message: 'cap reached; private captured text', pendingDigestCap: 100 },
    { status: 409 }
  ));
  assert.equal(capped.status, 409);
  assert.equal(capped.code, 'pending_digest_cap_reached');
  assert.equal(capped.message, 'API request failed (status 409)');

  // Anything that is not a short snake_case token, or not small JSON, is dropped.
  for (const response of [
    () => Response.json({ code: 'private captured text' }, { status: 409 }),
    () => Response.json({ code: 409 }, { status: 409 }),
    () => Response.json({ error: 'digest_id_conflict' }, { status: 409 }),
    () => new Response('{"code":"pending_digest_cap_reached"}', { status: 409, headers: { 'Content-Type': 'text/plain' } }),
    () => new Response('{"code":', { status: 409, headers: { 'Content-Type': 'application/json' } }),
    () => Response.json({ code: 'pending_digest_cap_reached', padding: 'x'.repeat(8 * 1024) }, { status: 409 }),
  ]) {
    const error = await failWith(response);
    assert.equal(error.status, 409);
    assert.equal(error.code, undefined);
    assert.equal(error.message, 'API request failed (status 409)');
  }
});

function refreshingOAuthClient(tokenEndpoint: (body: URLSearchParams) => Promise<Response> | Response) {
  let tokenCalls = 0;
  const oauthClient = new OAuthClient({ fetchFn: async (url, init) => {
    if (String(url).includes('.well-known')) return new Response(null, { status: 404 });
    tokenCalls += 1;
    return tokenEndpoint(new URLSearchParams(String(init?.body)));
  } });
  return { oauthClient, tokenCalls: () => tokenCalls };
}

test('a rejected refresh token marks the grant for re-login and stops retrying it', async () => {
  const store = await oauthStore();
  const { oauthClient, tokenCalls } = refreshingOAuthClient(() => Response.json({ error: 'invalid_grant' }, { status: 400 }));
  let apiCalls = 0;
  const api = new ApiClient({ store, oauthClient, fetchFn: async () => { apiCalls += 1; return new Response(null, { status: 401 }); } });

  await assert.rejects(api.request('/read'), CompanionReauthRequiredError);
  const marked = await store.get();
  assert.equal(marked?.reauthRequired?.reason, 'refresh_rejected');
  assert.equal(marked?.reauthRequired?.reason === 'refresh_rejected' ? marked.reauthRequired.oauthError : undefined, 'invalid_grant');
  assert.equal(marked?.refreshLease, undefined);
  assert.equal(marked?.refreshToken, 'old-refresh');

  // Every later hook fails fast without touching the network.
  await assert.rejects(api.request('/read'), (error: Error & { status?: number }) =>
    error instanceof CompanionReauthRequiredError && error.status === 401 && /brainmcp login/.test(error.message));
  assert.equal(apiCalls, 1);
  assert.equal(tokenCalls(), 1);
});

test('concurrent refresh waiters honor the re-login marker without resending the rejected token', async () => {
  const { promise: waiting, resolve: waiterSawLease } = Promise.withResolvers<void>();
  const { promise: started, resolve: refreshStarted } = Promise.withResolvers<void>();
  const { promise: rejectGrant, resolve: releaseRefresh } = Promise.withResolvers<void>();
  const store = new class extends MemoryCredentialStore {
    override withRefreshLock<T>(action: (current: StoredCredentials | null) => Promise<T>): Promise<T> {
      return super.withRefreshLock((current) => {
        if (current?.refreshLease) waiterSawLease();
        return action(current);
      });
    }
  }();
  const fixture = (await (await oauthStore()).get())!;
  await store.set({ ...fixture, expiresAt: new Date(Date.now() - 60_000).toISOString() });
  const { oauthClient, tokenCalls } = refreshingOAuthClient(async () => {
    refreshStarted();
    await rejectGrant;
    return Response.json({ error: 'invalid_grant' }, { status: 400 });
  });
  const client = () => new ApiClient({ store, oauthClient, fetchFn: async () => {
    assert.fail('a rejected refresh must stop the API call');
  } });
  const first = assert.rejects(client().request('/read'), CompanionReauthRequiredError);
  await started;
  const second = assert.rejects(client().request('/read'), CompanionReauthRequiredError);
  await waiting;
  releaseRefresh();
  await Promise.all([first, second]);
  assert.equal(tokenCalls(), 1);
  assert.equal((await store.get())?.reauthRequired?.reason, 'refresh_rejected');
});

test('transient or malformed refresh failures never mark the grant dead', async () => {
  for (const response of [
    () => new Response(null, { status: 503 }),
    () => Response.json({ error: 'invalid_request' }, { status: 400 }),
    () => new Response('<html>bad gateway</html>', { status: 400 }),
  ]) {
    const store = await oauthStore();
    const { oauthClient } = refreshingOAuthClient(response);
    const api = new ApiClient({ store, oauthClient, fetchFn: async () => new Response(null, { status: 401 }) });
    await assert.rejects(api.request('/read'), /Token refresh failed/);
    assert.equal((await store.get())?.reauthRequired, undefined);
  }
});

test('a rejection is not recorded over a grant another process already rotated', async () => {
  const store = await oauthStore();
  const { oauthClient } = refreshingOAuthClient(async () => {
    await store.set({ version: 1, authType: 'oauth', accessToken: 'rotated-token', refreshToken: 'rotated-refresh',
      authorizationId: 'grant-a', userId: 'user-a', scopes: ['graph:read'], updatedAt: new Date().toISOString() });
    return Response.json({ error: 'invalid_grant' }, { status: 400 });
  });
  const api = new ApiClient({ store, oauthClient, fetchFn: async () => new Response(null, { status: 401 }) });
  await assert.rejects(api.request('/read'), CompanionReauthRequiredError);
  const current = await store.get();
  assert.equal(current?.refreshToken, 'rotated-refresh');
  assert.equal(current?.reauthRequired, undefined);
});

test('a refresh that outlives the caller deadline still persists the rotated tokens', async () => {
  const store = await oauthStore();
  const { oauthClient } = refreshingOAuthClient(async (body) => {
    assert.equal(body.get('refresh_token'), 'old-refresh');
    await new Promise((resolve) => setTimeout(resolve, 120));
    return Response.json({ access_token: 'new-token', refresh_token: 'new-refresh', token_type: 'Bearer', scope: 'graph:read' });
  });
  const api = new ApiClient({ store, oauthClient, timeoutMs: 40, fetchFn: async () => new Response(null, { status: 401 }) });
  await assert.rejects(api.request('/read'), /timed out|cancelled/);

  // The server already rotated the refresh token; dropping its response would kill the grant.
  for (let waited = 0; waited < 2_000 && (await store.get())?.refreshToken !== 'new-refresh'; waited += 20) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const current = await store.get();
  assert.equal(current?.accessToken, 'new-token');
  assert.equal(current?.refreshToken, 'new-refresh');
  assert.equal(current?.refreshLease, undefined);
});

test('a refresh that outlives its lease still persists the rotation of the token it spent', async () => {
  const store = await oauthStore();
  const { oauthClient } = refreshingOAuthClient(async (body) => {
    assert.equal(body.get('refresh_token'), 'old-refresh');
    // Discovery plus the exchange outlasted the lease: another process took it
    // over, spent the same token, was refused, and marked the grant dead.
    const current = (await store.get())!;
    await store.set({
      ...current,
      refreshLease: { leaseHolder: 'other-process', expiresAt: new Date(Date.now() + 15_000).toISOString(), revision: 9 },
      reauthRequired: { reason: 'refresh_rejected', oauthError: 'invalid_grant', detectedAt: new Date().toISOString() },
    });
    return Response.json({ access_token: 'new-token', refresh_token: 'new-refresh', token_type: 'Bearer', scope: 'graph:read' });
  });
  const api = new ApiClient({ store, oauthClient, fetchFn: async (_, init) =>
    new Headers(init?.headers).get('Authorization') === 'Bearer new-token'
      ? Response.json({ ok: true })
      : new Response(null, { status: 401 }) });

  assert.deepEqual(await api.request('/read'), { ok: true });
  const current = await store.get();
  assert.equal(current?.accessToken, 'new-token');
  assert.equal(current?.refreshToken, 'new-refresh');
  assert.equal(current?.refreshLease, undefined);
  assert.equal(current?.reauthRequired, undefined);
});

test('a refresh that outlives its lease keeps a rotation another process already stored', async () => {
  const store = await oauthStore();
  const { oauthClient } = refreshingOAuthClient(async () => {
    const current = (await store.get())!;
    await store.set({ ...current, accessToken: 'their-token', refreshToken: 'their-refresh',
      refreshLease: { leaseHolder: 'other-process', expiresAt: new Date(Date.now() + 15_000).toISOString(), revision: 9 } });
    return Response.json({ access_token: 'new-token', refresh_token: 'new-refresh', token_type: 'Bearer', scope: 'graph:read' });
  });
  const api = new ApiClient({ store, oauthClient, fetchFn: async (_, init) =>
    new Headers(init?.headers).get('Authorization') === 'Bearer their-token'
      ? Response.json({ ok: true })
      : new Response(null, { status: 401 }) });

  assert.deepEqual(await api.request('/read'), { ok: true });
  assert.equal((await store.get())?.refreshToken, 'their-refresh');
});

test('a request waits for another process\'s refresh past 5 s instead of sending its expired token', async () => {
  const store = await oauthStore();
  const current = (await store.get())!;
  // Another process holds a 15 s lease and stores its rotation after 5.5 s.
  await store.set({ ...current, expiresAt: new Date(Date.now() - 60_000).toISOString(),
    refreshLease: { leaseHolder: 'other-process', expiresAt: new Date(Date.now() + 15_000).toISOString(), revision: 3 } });
  const rotated = setTimeout(() => void store.withRefreshLock(async (latest) => {
    await store.set({ ...latest!, accessToken: 'their-token', refreshToken: 'their-refresh',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(), refreshLease: undefined });
  }), 5_500);
  const { oauthClient, tokenCalls } = refreshingOAuthClient(() => Response.json({ error: 'unexpected' }, { status: 500 }));
  const sent: string[] = [];
  const api = new ApiClient({ store, oauthClient, timeoutMs: 12_000, fetchFn: async (_, init) => {
    const authorization = new Headers(init?.headers).get('Authorization')!;
    sent.push(authorization);
    return authorization === 'Bearer their-token' ? Response.json({ ok: true }) : new Response(null, { status: 401 });
  } });
  try {
    assert.deepEqual(await api.request('/read'), { ok: true });
  } finally {
    clearTimeout(rotated);
  }
  assert.deepEqual(sent, ['Bearer their-token'], 'the expired token was never sent');
  assert.equal(tokenCalls(), 0);
});

// 2026-10-02: an expired token at SessionStart cost four sequential requests
// (401, discovery, refresh, retry). Refresh up front and reuse the endpoint.
const TOKEN_ENDPOINT = 'https://dash.brainmcp.ai/api/auth/oauth2/token';
// The dashboard endpoint forwards to this one; refreshes skip the hop.
const DIRECT_TOKEN_ENDPOINT = 'https://api.brainmcp.ai/api/auth/oauth2/token';

function refreshFixture(options: { tokenStatus?: number } = {}) {
  const calls: string[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    calls.push(`${init?.method ?? 'GET'} ${url.origin}${url.pathname}`);
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      return Response.json({ issuer: 'https://dash.brainmcp.ai/api/auth', token_endpoint: TOKEN_ENDPOINT });
    }
    if (url.toString() === TOKEN_ENDPOINT || url.toString() === DIRECT_TOKEN_ENDPOINT) {
      if (options.tokenStatus) return new Response('{}', { status: options.tokenStatus });
      return Response.json({ access_token: 'new-token', refresh_token: 'new-refresh', token_type: 'Bearer', expires_in: 3600 });
    }
    const authorized = new Headers(init?.headers).get('Authorization') === 'Bearer new-token';
    return authorized ? Response.json({ ok: true }) : new Response('{}', { status: 401 });
  };
  const oauthClient = new OAuthClient({ issuerUrl: 'https://mcp.brainmcp.ai', fetchFn });
  return { calls, fetchFn, oauthClient };
}

async function expiredStore(tokenEndpoint?: string) {
  const store = await oauthStore();
  const current = (await store.get())!;
  await store.set({ ...current, expiresAt: new Date(Date.now() - 60_000).toISOString(), tokenEndpoint });
  return store;
}

test('an expired access token is refreshed before the request, reusing the stored token endpoint', async () => {
  const { calls, fetchFn, oauthClient } = refreshFixture();
  const store = await expiredStore(TOKEN_ENDPOINT);
  const api = new ApiClient({ store, apiUrl: 'https://api.brainmcp.ai', oauthClient, fetchFn });
  await api.request('/api/workspaces/w/orient');
  assert.deepEqual(calls, [`POST ${DIRECT_TOKEN_ENDPOINT}`, 'GET https://api.brainmcp.ai/api/workspaces/w/orient']);
  assert.equal((await store.get())?.accessToken, 'new-token');
  assert.equal((await store.get())?.tokenEndpoint, TOKEN_ENDPOINT);
});

test('without a stored endpoint the refresh discovers it once and remembers it', async () => {
  const { calls, fetchFn, oauthClient } = refreshFixture();
  const store = await expiredStore();
  const api = new ApiClient({ store, apiUrl: 'https://api.brainmcp.ai', oauthClient, fetchFn });
  await api.request('/api/mcp/workspaces');
  assert.deepEqual(calls, [
    'GET https://mcp.brainmcp.ai/.well-known/oauth-authorization-server',
    `POST ${DIRECT_TOKEN_ENDPOINT}`,
    'GET https://api.brainmcp.ai/api/mcp/workspaces',
  ]);
  assert.equal((await store.get())?.tokenEndpoint, TOKEN_ENDPOINT);
});

test('only the advertised dashboard token endpoint is swapped for the API one', () => {
  assert.equal(refreshRequestEndpoint(TOKEN_ENDPOINT), DIRECT_TOKEN_ENDPOINT);
  assert.equal(refreshRequestEndpoint(DIRECT_TOKEN_ENDPOINT), DIRECT_TOKEN_ENDPOINT);
  assert.equal(refreshRequestEndpoint('http://localhost:3000/api/auth/oauth2/token'), 'http://localhost:3000/api/auth/oauth2/token');
  assert.equal(refreshRequestEndpoint('https://mcp.brainmcp.ai/api/auth/oauth2/token'), 'https://mcp.brainmcp.ai/api/auth/oauth2/token');
});

test('a stored token endpoint outside the trusted issuer origins is ignored', async () => {
  const { calls, fetchFn, oauthClient } = refreshFixture();
  const store = await expiredStore('https://attacker.example/token');
  const api = new ApiClient({ store, apiUrl: 'https://api.brainmcp.ai', oauthClient, fetchFn });
  await api.request('/api/mcp/workspaces');
  assert.ok(!calls.some((call) => call.includes('attacker.example')), calls.join('\n'));
  assert.equal(calls[0], 'GET https://mcp.brainmcp.ai/.well-known/oauth-authorization-server');
});

test('a refresh failure other than a rejected grant drops the stored endpoint', async () => {
  const { fetchFn, oauthClient } = refreshFixture({ tokenStatus: 500 });
  const store = await expiredStore(TOKEN_ENDPOINT);
  const api = new ApiClient({ store, apiUrl: 'https://api.brainmcp.ai', oauthClient, fetchFn });
  await assert.rejects(api.request('/api/mcp/workspaces'), /Token refresh failed/);
  const after = await store.get();
  assert.equal(after?.tokenEndpoint, undefined);
  assert.equal(after?.reauthRequired, undefined);
  assert.equal(after?.refreshToken, 'old-refresh');
});


test('refreshAccessTokenIfExpiring refreshes only an expiring token and says whether it did', async () => {
  const { calls, fetchFn, oauthClient } = refreshFixture();
  const fresh = await oauthStore();
  await fresh.set({ ...(await fresh.get())!, expiresAt: new Date(Date.now() + 60 * 60_000).toISOString() });
  assert.equal(await new ApiClient({ store: fresh, apiUrl: 'https://api.brainmcp.ai', oauthClient, fetchFn }).refreshAccessTokenIfExpiring(), false);
  assert.deepEqual(calls, []);

  const store = await expiredStore(TOKEN_ENDPOINT);
  const api = new ApiClient({ store, apiUrl: 'https://api.brainmcp.ai', oauthClient, fetchFn });
  assert.equal(await api.refreshAccessTokenIfExpiring(), true);
  assert.equal((await store.get())?.accessToken, 'new-token');
  // The request after it sends at once with the new token.
  await api.request('/api/workspaces/w/orient');
  assert.deepEqual(calls, [`POST ${DIRECT_TOKEN_ENDPOINT}`, 'GET https://api.brainmcp.ai/api/workspaces/w/orient']);
});

test('refreshAccessTokenIfExpiring fails fast on a grant marked for re-login', async () => {
  const { calls, fetchFn, oauthClient } = refreshFixture();
  const store = await expiredStore(TOKEN_ENDPOINT);
  await store.set({ ...(await store.get())!, reauthRequired: { reason: 'refresh_rejected', oauthError: 'invalid_grant', detectedAt: new Date().toISOString() } });
  const api = new ApiClient({ store, apiUrl: 'https://api.brainmcp.ai', oauthClient, fetchFn });
  await assert.rejects(api.refreshAccessTokenIfExpiring(), CompanionReauthRequiredError);
  assert.deepEqual(calls, []);
});

test('a token endpoint error reaches callers as a refresh failure with its status', async () => {
  const { fetchFn, oauthClient } = refreshFixture({ tokenStatus: 500 });
  const api = new ApiClient({ store: await expiredStore(TOKEN_ENDPOINT), apiUrl: 'https://api.brainmcp.ai', oauthClient, fetchFn });
  for (const attempt of [() => api.refreshAccessTokenIfExpiring(), () => api.request('/api/mcp/workspaces')]) {
    await assert.rejects(attempt(), (error: unknown) => error instanceof OAuthRefreshFailedError && error.refreshStatus === 500);
  }
});

test('a 401-triggered refresh stops with an authorization-changed error when the grant was replaced', async () => {
  const store = await oauthStore();
  await store.set({ ...(await store.get())!, expiresAt: new Date(Date.now() + 60 * 60_000).toISOString() });
  const { oauthClient } = refreshingOAuthClient(async () => assert.fail('replaced grant must not refresh'));
  let calls = 0;
  const api = new ApiClient({
    store,
    oauthClient,
    fetchFn: async () => {
      calls += 1;
      await store.set({
        ...(await store.get())!,
        authorizationId: 'grant-b',
        accessToken: 'other-token',
        refreshToken: 'other-refresh',
      });
      return new Response(null, { status: 401 });
    },
  });
  await assert.rejects(
    api.request('/read', { expectedAuthorizationId: 'grant-a' }),
    /Companion authorization changed before the request/,
  );
  assert.equal(calls, 1);
});
