import {
  BRAIN_MCP_ENDPOINT,
  BRAINMCP_CLI_CLIENTS,
  GUIDANCE_VERSION,
  MCP_CLIENT_PROFILES,
  MCP_OAUTH_CLIENT_IDS,
  ANTIGRAVITY_RULES_FRONTMATTER,
  VSCODE_USER_INSTRUCTIONS_FRONTMATTER,
  buildCodexConfigToml,
  buildGrokBuildConfigToml,
  buildInstalledInstructionBlock,
  renderCursorMdc,
  type McpClientProfileId,
} from '@brainmcp/agent-config';
import { isWorkspaceUuid, normalizeWorkspaceId } from './cli-contracts.js';

export type ClientId = McpClientProfileId;
export type Scope = 'project' | 'user';

export const BRAIN_ENDPOINT = BRAIN_MCP_ENDPOINT;

export const CLIENT_IDS: readonly ClientId[] = BRAINMCP_CLI_CLIENTS;

/**
 * Grok Build support is held until it passes checks in a real Grok Build (plugin plan rows
 * F1–F7; owner decision 2026-11-28 to hold Grok until checked). Until then `init` neither
 * detects nor configures Grok Build unless `BRAINMCP_GROK_BUILD_PREVIEW=1` is set, so a CLI
 * release cannot install its capture hooks for people who never asked; `doctor`, `print` and
 * `remove` work regardless, so a preview setup can be checked and taken back. Flip this with
 * `GROK_BUILD_PUBLISHED` in packages/agent-config/scripts/integration-artifacts.ts and
 * `UNRELEASED_PLUGIN_PATHS` in scripts/plugins-build.mjs.
 */
export const GROK_BUILD_RELEASED = false;
export const GROK_BUILD_PREVIEW_ENV = 'BRAINMCP_GROK_BUILD_PREVIEW';

/** Whether `init` may detect and configure Grok Build (`GROK_BUILD_RELEASED`). */
export function grokBuildAvailable(env: Record<string, string | undefined> = process.env): boolean {
  return GROK_BUILD_RELEASED || env[GROK_BUILD_PREVIEW_ENV] === '1';
}

/** The clients `--help` lists: Grok Build stays out while it is held. */
export const LISTED_CLIENT_IDS: readonly ClientId[] = CLIENT_IDS.filter((client) => client !== 'grok-build' || GROK_BUILD_RELEASED);

export function assertClientId(value: string): ClientId {
  if ((CLIENT_IDS as readonly string[]).includes(value)) return value as ClientId;
  throw new Error(`Unknown --client "${value}". Expected one of: ${CLIENT_IDS.join(', ')}.`);
}

export type ClientTarget = {
  client: ClientId;
  configPath: string;
  guidancePath: string;
  hookPath?: string;
  supportsHooks: boolean;
  configFormat: 'jsonc' | 'toml';
  /** Top-level server map key: VS Code uses `servers`, everything else `mcpServers`. */
  configRootKey: 'mcpServers' | 'servers';
};

export const MARKER_START = `<!-- brainmcp:managed:start version=${GUIDANCE_VERSION} -->`;
export const MARKER_END = '<!-- brainmcp:managed:end -->';
export const TOML_MARKER_START = `# brainmcp:managed:start version=${GUIDANCE_VERSION}`;
export const TOML_MARKER_END = '# brainmcp:managed:end';

export function targetFor(client: ClientId, scope: Scope): ClientTarget {
  const home = scope === 'user';
  switch (client) {
    case 'cursor':
      return {
        client,
        configPath: '.cursor/mcp.json',
        guidancePath: '.cursor/rules/brainmcp-workspace.mdc',
        hookPath: '.cursor/hooks.json',
        supportsHooks: true,
        configFormat: 'jsonc',
        configRootKey: 'mcpServers',
      };
    case 'claude-code':
      return {
        client,
        configPath: home ? '.claude.json' : '.mcp.json',
        guidancePath: home ? '.claude/CLAUDE.md' : 'CLAUDE.md',
        hookPath: '.claude/settings.json',
        supportsHooks: true,
        configFormat: 'jsonc',
        configRootKey: 'mcpServers',
      };
    case 'codex':
      return {
        client,
        configPath: '.codex/config.toml',
        guidancePath: home ? '.codex/AGENTS.md' : 'AGENTS.md',
        hookPath: '.codex/hooks.json',
        supportsHooks: true,
        configFormat: 'toml',
        configRootKey: 'mcpServers',
      };
    case 'vscode':
      return {
        client,
        // User-scope resolution maps this logical path to the platform's
        // default VS Code user-profile directory.
        configPath: '.vscode/mcp.json',
        guidancePath: home
          ? '.copilot/instructions/brainmcp.instructions.md'
          : 'AGENTS.md',
        hookPath: home ? '.copilot/hooks/brainmcp.json' : '.github/hooks/brainmcp.json',
        supportsHooks: true,
        configFormat: 'jsonc',
        configRootKey: 'servers',
      };
    case 'copilot':
      return {
        client,
        // Copilot CLI's user configuration has its own schema and location.
        // Project scope intentionally uses the portable `.mcp.json` shape that
        // Claude Code and Copilot CLI can share without duplicate servers.
        configPath: home ? '.copilot/mcp-config.json' : '.mcp.json',
        guidancePath: home
          ? '.copilot/instructions/brainmcp.instructions.md'
          : '.github/copilot-instructions.md',
        supportsHooks: false,
        configFormat: 'jsonc',
        configRootKey: 'mcpServers',
      };
    case 'antigravity':
      return {
        client,
        configPath: home ? '.gemini/config/mcp_config.json' : '.agents/mcp_config.json',
        guidancePath: home ? '.gemini/GEMINI.md' : '.agents/rules/brainmcp.md',
        supportsHooks: false,
        configFormat: 'jsonc',
        configRootKey: 'mcpServers',
      };
    case 'grok-build':
      // docs.x.ai/build (read 2026-11-28): MCP servers in `config.toml`, rules in
      // `AGENTS.md` from `~/.grok/` and the repo, hooks in `hooks/*.json`. User
      // scope resolves under GROK_HOME (resolveTarget). Project hooks run only
      // after `/hooks-trust`.
      return {
        client,
        configPath: '.grok/config.toml',
        guidancePath: home ? '.grok/AGENTS.md' : 'AGENTS.md',
        hookPath: '.grok/hooks/brainmcp.json',
        supportsHooks: true,
        configFormat: 'toml',
        configRootKey: 'mcpServers',
      };
    case 'generic':
      return {
        client,
        configPath: '.mcp.json',
        guidancePath: 'AGENTS.md',
        supportsHooks: false,
        configFormat: 'jsonc',
        configRootKey: 'mcpServers',
      };
  }
}

export function clientLabel(client: ClientId): string {
  return MCP_CLIENT_PROFILES[client].label;
}

export const WORKSPACE_UUID_REQUIRED =
  '--workspace must be the workspace UUID, not its slug or name (MCP tools and capture accept only the UUID).';

/**
 * The `--workspace` value shared by init, doctor, print, and capture. Init
 * writes it into agent guidance as the id MCP tools must pass, so a slug would
 * produce a binding agents cannot use.
 */
export function resolveWorkspace(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const workspace = normalizeWorkspaceId(value);
  if (!isWorkspaceUuid(workspace)) throw new Error(WORKSPACE_UUID_REQUIRED);
  return workspace;
}

export function guidancePreamble(client: ClientId, scope: Scope): string | undefined {
  if (client === 'cursor') {
    const rendered = renderCursorMdc();
    const frontmatter = rendered.match(/^---\n[\s\S]*?\n---\n*/)?.[0];
    if (!frontmatter) throw new Error('Cursor guidance renderer did not return frontmatter.');
    return frontmatter.trimEnd();
  }
  if ((client === 'vscode' || client === 'copilot') && scope === 'user') {
    return VSCODE_USER_INSTRUCTIONS_FRONTMATTER;
  }
  if (client === 'antigravity' && scope === 'project') {
    return ANTIGRAVITY_RULES_FRONTMATTER;
  }
  return undefined;
}

export function renderGuidance(client: ClientId, workspaceId?: string): string {
  if (client === 'cursor') {
    const rendered = renderCursorMdc({ workspaceId });
    const frontmatter = rendered.match(/^---\n[\s\S]*?\n---\n*/)?.[0];
    if (!frontmatter) throw new Error('Cursor guidance renderer did not return frontmatter.');
    return `${MARKER_START}\n${rendered.slice(frontmatter.length).trim()}\n${MARKER_END}\n`;
  }
  return `${MARKER_START}\n${buildInstalledInstructionBlock({ workspaceId })}\n${MARKER_END}\n`;
}

/** Pre-static-OAuth Antigravity installer shape. `init` upgrades it; `remove` still owns it. */
export const LEGACY_ANTIGRAVITY_SERVER_CONFIG = { serverUrl: BRAIN_MCP_ENDPOINT } as const;

export function describeAntigravityServerConfig(
  server:
    | {
        url?: string;
        serverUrl?: string;
        oauth?: { clientId?: string };
      }
    | undefined
): { ok: true; detail: string } | { ok: false; detail: string } {
  if (server?.serverUrl !== BRAIN_MCP_ENDPOINT || server.url !== undefined) {
    return { ok: false, detail: 'Antigravity requires serverUrl (legacy url is not supported)' };
  }
  if (server.oauth?.clientId !== MCP_OAUTH_CLIENT_IDS.antigravity) {
    return {
      ok: false,
      detail: `Antigravity requires oauth.clientId "${MCP_OAUTH_CLIENT_IDS.antigravity}"`,
    };
  }
  return { ok: true, detail: server.serverUrl };
}

export function brainServerConfig(
  client: ClientId,
  scope: Scope = 'project'
): Record<string, unknown> {
  switch (client) {
    case 'antigravity':
      return {
        serverUrl: BRAIN_MCP_ENDPOINT,
        oauth: {
          clientId: MCP_OAUTH_CLIENT_IDS.antigravity,
        },
      };
    case 'cursor':
    case 'generic':
      // Cursor's documented static-client shape; also the shape we document for
      // generic clients that support a pre-registered CLIENT_ID.
      return {
        url: BRAIN_MCP_ENDPOINT,
        auth: { CLIENT_ID: MCP_CLIENT_PROFILES[client].oauthClientId },
      };
    case 'copilot':
      return scope === 'user'
        ? {
            type: 'http',
            url: BRAIN_MCP_ENDPOINT,
            tools: ['*'],
          }
        : {
            type: 'http',
            url: BRAIN_MCP_ENDPOINT,
          };
    case 'claude-code':
    case 'vscode':
    case 'codex':
    case 'grok-build':
      // URL-only: these clients complete OAuth via DCR with their own exact
      // loopback callback; a static client id cannot match their random ports.
      // (Codex and Grok Build are TOML hosts; this JSON shape is never written for them.)
      return { type: 'http', url: BRAIN_MCP_ENDPOINT };
  }
}

/** The managed TOML block for a TOML host: Codex (stable OAuth client) or Grok Build (URL only). */
export function renderTomlServer(client: ClientId): string {
  const body = (client === 'grok-build' ? buildGrokBuildConfigToml() : buildCodexConfigToml()).trimEnd();
  return `${TOML_MARKER_START}\n${body}\n${TOML_MARKER_END}\n`;
}
