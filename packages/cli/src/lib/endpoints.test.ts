import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BRAIN_API_ORIGIN, BRAIN_MCP_ORIGIN } from '@brainmcp/agent-config';
import {
  companionWorkspacesUrl,
  describeMisdirectedCompanionApi,
  resolveCompanionApiUrl,
  resolveCompanionOAuthIssuer,
} from './endpoints.js';

test('companion REST defaults to the API origin independently of OAuth discovery', () => {
  assert.equal(resolveCompanionApiUrl({}), BRAIN_API_ORIGIN);
  assert.equal(resolveCompanionOAuthIssuer({}), BRAIN_MCP_ORIGIN);
  assert.equal(companionWorkspacesUrl(), `${BRAIN_API_ORIGIN}/api/mcp/workspaces`);
});

test('BRAINMCP_API_URL does not hijack OAuth issuer discovery', () => {
  const env = { BRAINMCP_API_URL: 'https://api.brainmcp.ai/' };
  assert.equal(resolveCompanionApiUrl(env), BRAIN_API_ORIGIN);
  assert.equal(resolveCompanionOAuthIssuer(env), BRAIN_MCP_ORIGIN);
});

test('explicit issuer and API overrides stay independent', () => {
  const env = {
    BRAINMCP_API_URL: 'https://api.brainmcp.ai',
    BRAINMCP_OAUTH_ISSUER: 'https://mcp.brainmcp.ai',
  };
  assert.equal(resolveCompanionApiUrl(env), BRAIN_API_ORIGIN);
  assert.equal(resolveCompanionOAuthIssuer(env), BRAIN_MCP_ORIGIN);
});

test('misdirected companion REST hosts are named without echoing response bodies', () => {
  assert.match(
    describeMisdirectedCompanionApi('https://mcp.brainmcp.ai') ?? '',
    /api\.brainmcp\.ai/
  );
  assert.match(
    describeMisdirectedCompanionApi('https://dash.brainmcp.ai') ?? '',
    /not https:\/\/dash\.brainmcp\.ai/
  );
  assert.equal(describeMisdirectedCompanionApi(BRAIN_API_ORIGIN), null);
});
