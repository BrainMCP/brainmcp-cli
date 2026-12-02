import assert from 'node:assert/strict';
import { test } from 'node:test';
import { grantedCliScopes, OAuthClient, DEFAULT_ISSUER, OAuthGrantRejectedError, OAuthRefreshFailedError } from './oauth-client.js';

test('OAuth discovery defaults to the MCP origin, not the API origin', () => {
  assert.equal(DEFAULT_ISSUER, 'https://mcp.brainmcp.ai');
});

test('OAuth discovery rejects insecure, credential-bearing, or foreign endpoints without falling back', async () => {
  for (const endpoint of ['http://mcp.brainmcp.ai/token', 'https://untrusted.example/token', 'https://user:secret@mcp.brainmcp.ai/token']) {
    const oauth = new OAuthClient({ fetchFn: async () => Response.json({ token_endpoint: endpoint }) });
    await assert.rejects(oauth.discoverEndpoints(), /endpoint|HTTPS|origin/);
  }
  const oauth = new OAuthClient({ fetchFn: async () => Response.json({ issuer: 'https://untrusted.example' }) });
  await assert.rejects(oauth.discoverEndpoints(), /origin/);
});

test('OAuth token exchange validates bearer tokens and never exposes an error response body', async () => {
  for (const payload of [{}, { access_token: 'token', token_type: 'MAC' }, { access_token: 'token', token_type: 'Bearer', expires_in: -1 }]) {
    const oauth = new OAuthClient({ fetchFn: async () => Response.json(payload) });
    await assert.rejects(oauth.exchangeCodeForTokens({ tokenEndpoint: 'https://mcp.brainmcp.ai/token', code: 'code', redirectUri: 'http://127.0.0.1/callback', codeVerifier: 'verifier' }), /invalid token/);
  }
  const oauth = new OAuthClient({ fetchFn: async () => new Response('secret-refresh-token', { status: 400 }) });
  await assert.rejects(oauth.refreshAccessToken({ tokenEndpoint: 'https://mcp.brainmcp.ai/token', refreshToken: 'secret-refresh-token' }), (error: Error) => !error.message.includes('secret-refresh-token'));
});

test('an ordinary login rejects unsolicited capture scope and an explicitly empty scope set', () => {
  assert.throws(() => grantedCliScopes(['graph:read'], 'graph:read digests:write'), /unrequested/);
  assert.throws(() => grantedCliScopes(['graph:read'], ''), /required/);
});

test('a refresh error that does not reject the grant keeps its status apart from API statuses', async () => {
  // 2026-10-11: the token endpoint answered with an edge error page, and hooks logged `network`.
  for (const [status, body] of [[500, '<html>error code: 1101</html>'], [503, ''], [429, ''], [401, '{}'], [400, '{"error":"invalid_request"}']] as const) {
    const oauth = new OAuthClient({ fetchFn: async () => new Response(body, { status }) });
    await assert.rejects(oauth.refreshAccessToken({ tokenEndpoint: 'https://mcp.brainmcp.ai/token', refreshToken: 'refresh' }), (error: unknown) =>
      error instanceof OAuthRefreshFailedError && error.refreshStatus === status && !('status' in error)
        && error.message === `Token refresh failed (status ${status}).`);
  }
  const oauth = new OAuthClient({ fetchFn: async () => Response.json({ error: 'invalid_grant' }, { status: 400 }) });
  await assert.rejects(oauth.refreshAccessToken({ tokenEndpoint: 'https://mcp.brainmcp.ai/token', refreshToken: 'refresh' }), OAuthGrantRejectedError);
});

test('OAuth discovery inserts /.well-known before path-bearing issuers per RFC 8414 §3.1 and avoids doubling fallback paths', async () => {
  const probed: string[] = [];
  const oauth = new OAuthClient({
    issuerUrl: 'https://dash.brainmcp.ai/api/auth',
    fetchFn: async (url) => {
      probed.push(String(url));
      return new Response(null, { status: 404 });
    },
  });
  const endpoints = await oauth.discoverEndpoints();
  assert.equal(probed[0], 'https://dash.brainmcp.ai/.well-known/oauth-authorization-server/api/auth');
  assert.equal(endpoints.authorizationEndpoint, 'https://dash.brainmcp.ai/api/auth/oauth2/authorize');
  assert.equal(endpoints.tokenEndpoint, 'https://dash.brainmcp.ai/api/auth/oauth2/token');
});
