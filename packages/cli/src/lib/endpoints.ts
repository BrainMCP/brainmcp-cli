import { BRAIN_API_ORIGIN, BRAIN_MCP_ORIGIN } from '@brainmcp/agent-config';
import { validateHttpUrl } from './http.js';

export const COMPANION_WORKSPACES_PATH = '/api/mcp/workspaces';

const MCP_REST_HOSTS = new Set(['mcp.brainmcp.ai', 'dash.brainmcp.ai']);

function absoluteHttpUrl(value: string): string {
  const url = validateHttpUrl(value.replace(/\/+$/, ''));
  const path = url.pathname === '/' ? '' : url.pathname.replace(/\/+$/, '');
  return `${url.origin}${path}`;
}

export function resolveCompanionApiUrl(env: NodeJS.Dict<string | undefined> = process.env): string {
  return absoluteHttpUrl(env.BRAINMCP_API_URL?.trim() || BRAIN_API_ORIGIN);
}

export function resolveCompanionOAuthIssuer(env: NodeJS.Dict<string | undefined> = process.env): string {
  return absoluteHttpUrl(env.BRAINMCP_OAUTH_ISSUER?.trim() || BRAIN_MCP_ORIGIN);
}

export function describeMisdirectedCompanionApi(apiUrl: string): string | null {
  let hostname: string;
  try {
    hostname = new URL(apiUrl).hostname;
  } catch {
    return null;
  }
  if (!MCP_REST_HOSTS.has(hostname)) return null;
  return `Companion REST must use ${BRAIN_API_ORIGIN}, not ${apiUrl}. Unset BRAINMCP_API_URL or point it at the API origin.`;
}

export function companionWorkspacesUrl(apiUrl: string = resolveCompanionApiUrl()): string {
  return new URL(COMPANION_WORKSPACES_PATH, `${absoluteHttpUrl(apiUrl)}/`).toString();
}
