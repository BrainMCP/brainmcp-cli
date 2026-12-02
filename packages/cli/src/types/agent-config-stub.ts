/**
 * Emit stub — replaced by bundled agent-config.js after `tsc`. The build cannot
 * compile files outside `src`, so contracts are copied here;
 * agent-config-stub.test.ts fails when a copy drifts from the canonical module.
 */
export type BrainmcpCliInvoke = 'npx' | 'global';
export type McpClientProfileId =
  | 'claude-code'
  | 'cursor'
  | 'codex'
  | 'vscode'
  | 'copilot'
  | 'antigravity'
  | 'grok-build'
  | 'generic';

export const BRAIN_MCP_ORIGIN = 'https://mcp.brainmcp.ai';
export const BRAIN_API_ORIGIN = 'https://api.brainmcp.ai';
export const BRAIN_MCP_ENDPOINT = 'https://mcp.brainmcp.ai/mcp';
export const BRAIN_DASHBOARD_URL = 'https://dash.brainmcp.ai';
export const BRAIN_DOCS_URL = 'https://www.brainmcp.ai/docs';
export const BRAIN_OAUTH_ISSUER = 'https://dash.brainmcp.ai/api/auth';
export const BRAIN_OAUTH_AUTH_METADATA_URL =
  'https://dash.brainmcp.ai/.well-known/oauth-authorization-server';
export const BRAIN_OAUTH_AUTH_METADATA_CANONICAL_URL =
  'https://dash.brainmcp.ai/.well-known/oauth-authorization-server/api/auth';
export const BRAIN_OAUTH_RESOURCE_METADATA_URL =
  'https://mcp.brainmcp.ai/.well-known/oauth-protected-resource/mcp';
export const BRAIN_OAUTH_RESOURCE_METADATA_COMPAT_URL =
  'https://mcp.brainmcp.ai/.well-known/oauth-protected-resource';
export const BRAIN_MCP_INITIAL_SCOPES = [
  'graph:read',
  'skills:read',
  'workflows:read',
] as const;
export const BRAINMCP_CLI_PACKAGE_SPEC = '@brainmcp/brainmcp@latest';
export const BRAINMCP_CLI_CLIENTS = [
  'claude-code',
  'cursor',
  'codex',
  'vscode',
  'copilot',
  'antigravity',
  'grok-build',
  'generic',
] as const satisfies readonly McpClientProfileId[];
export const BRAINMCP_GLOBAL_CLIENTS = [
  'claude-code',
  'cursor',
  'codex',
  'vscode',
  'copilot',
  'antigravity',
] as const satisfies readonly McpClientProfileId[];
export const GUIDANCE_VERSION = '2026.11.19';
export const ANSWER_GROUNDING_GUIDANCE = '';
export const ANSWER_GROUNDING_BRIEF_GUIDANCE = '';
export const WORKSPACE_INFERENCE_GUIDANCE = '';
export const BRAIN_BOOTSTRAP_PROMPT = '';
export const MCP_OAUTH_CLIENT_IDS = {
  antigravity: 'antigravity',
  brainmcpCli: 'brainmcp-cli',
  chatgpt: 'chatgpt',
  claudeCode: 'claude-code',
  codex: 'codex',
  cursor: 'cursor',
  generic: 'generic-mcp',
} as const;
export const BRAINMCP_CLI_OAUTH_CLIENT_ID = MCP_OAUTH_CLIENT_IDS.brainmcpCli;
export const BRAINMCP_CLI_CLIENT_ID = 'brainmcp-cli';
export const BRAINMCP_CLI_LABEL = 'BrainMCP CLI';
export const BRAINMCP_CLI_ALLOWED_SCOPES = [
  'graph:read',
  'skills:read',
  'workflows:read',
  'offline_access',
  'digests:write',
] as const;
export const BRAINMCP_CLI_DEFAULT_SCOPES = [
  'graph:read',
  'skills:read',
  'workflows:read',
  'offline_access',
] as const;
export const BRAINMCP_CLI_CONNECTION_CLASS = 'companion' as const;
export type BrainmcpCliAllowedScope = (typeof BRAINMCP_CLI_ALLOWED_SCOPES)[number];
export type BrainmcpCliDefaultScope = (typeof BRAINMCP_CLI_DEFAULT_SCOPES)[number];
export function isBrainmcpCliClient(_clientId: string | null | undefined): boolean {
  return false;
}
export function assertValidCliScopes(_scopes: readonly string[]): void {}

export const ORIENT_CONTRACT_VERSION = '2026-10-04.orient-v2';
export const ORIENT_MAX_QUERY_CHARS = 500;
export const ORIENT_MAX_LOOKBACK_DAYS = 30;

export const CAPTURE_POLICY_VERSION = '2026-10-18.capture-v2';
export type CaptureTrigger = 'manual' | 'pre_compact' | 'session_end';
export type ApiCaptureTrigger<T extends string | undefined = CaptureTrigger> =
  T extends 'pre_compact' ? 'precompact' : T;
export function normalizeCaptureTrigger<T extends string | undefined>(trigger: T): ApiCaptureTrigger<T> {
  throw new Error(`normalizeCaptureTrigger emit stub was not replaced: ${String(trigger)}`);
}
export function scrubDigestSecrets(_value: string): string {
  // Never return the input: an unreplaced stub must not pass text through unscrubbed.
  throw new Error('scrubDigestSecrets emit stub was not replaced');
}
export type CaptureQueueStatus =
  | 'pending'
  | 'sending'
  | 'delivered'
  | 'failed'
  | 'cancelled'
  | 'delivery_unknown';
export type CaptureRetryClass =
  | 'retryable'
  | 'non_retryable'
  | 'auth_required'
  | 'terminal';
export interface CaptureFieldPolicy {
  hostModelLabel: boolean;
  repoMetadata: boolean;
  assistantSummary: boolean;
  editedPaths: boolean;
  includePrompts: boolean;
  readonly rawTranscripts: false;
  readonly fileContents: false;
  readonly environmentVars: false;
}
export const DEFAULT_CAPTURE_FIELD_POLICY: CaptureFieldPolicy = {
  hostModelLabel: true,
  repoMetadata: true,
  assistantSummary: true,
  editedPaths: true,
  includePrompts: false,
  rawTranscripts: false,
  fileContents: false,
  environmentVars: false,
};

export const CONSENT_POLICY_VERSION = '2026-09-03.consent-v1';
export const CONSENT_ATTEMPT_TTL_MS = 10 * 60 * 1000;
export type ConsentMode = 'explicit';
export type WorkspaceSelection = 'inherited' | 'manual';
export type ConsentEligibilityReason =
  | 'eligible_for_prefill'
  | 'no_session'
  | 'no_source_grants'
  | 'conflicting_source_grants'
  | 'scope_expansion_required'
  | 'manual_requested'
  | 'reauth_revoked';
export type ConsentAttemptStatus =
  | 'pending'
  | 'approved'
  | 'consumed'
  | 'denied'
  | 'expired';
export interface ConsentProvenance {
  consentMode: 'explicit';
  workspaceSelection: 'inherited' | 'manual';
  sourceGrantIds?: string[];
  policyVersion: string;
  approvedAt: string;
}

export const CODEX_MCP_OAUTH_CALLBACK_ID = '_jMnIjjFUiNN';
export const VSCODE_USER_INSTRUCTIONS_FRONTMATTER = '';
export const ANTIGRAVITY_RULES_FRONTMATTER = '';
export const MCP_CLIENT_PROFILES = {} as Record<
  McpClientProfileId,
  {
    id: McpClientProfileId;
    label: string;
    oauthClientId?: string;
    supportsProjectInstructions: boolean;
    supportsPlugins: boolean;
    supportsHooks: boolean;
    notes: string;
  }
>;

export function buildRunDuePrompt(_workspaceId: string): string {
  return '';
}

export function buildProjectInstructionBlock(_options?: {
  workspaceId?: string;
  includeEndpoint?: boolean;
}): string {
  return '';
}

export function renderCursorMdc(_options?: { workspaceId?: string; alwaysApply?: boolean }): string {
  return '';
}

export function buildCursorMcpJson(_options?: { oauthClientId?: string }): string {
  return '{}';
}

export function buildClaudeCodeMcpAddCommand(): string {
  return '';
}

export function buildBrainmcpInitCommand(_options?: {
  workspaceId?: string;
  client?: McpClientProfileId;
  /** Configure every named host supported by the CLI (excludes the generic fallback). */
  all?: boolean;
  /** `user` writes to the host's supported per-user locations across projects. */
  scope?: 'project' | 'user';
  /** Prefer the global `brainmcp` binary after `npm install -g`. Default: `npx`. */
  invoke?: BrainmcpCliInvoke;
  /** Skip the CLI's file-change confirmation. Default: `false` (preview and ask). */
  yes?: boolean;
  /** Opt into orientation hooks. Default: `true`. Pass false to add --no-hooks */
  hooks?: boolean;
  /** Opt into write-back nudges in hooks. Default: `false`. */
  writeBackNudge?: boolean;
}): string {
  return '';
}

export function buildBrainmcpDoctorCommand(_options?: {
  workspaceId?: string;
  client?: McpClientProfileId;
  scope?: 'project' | 'user';
  invoke?: 'npx' | 'global';
}): string {
  return '';
}

export function buildBrainmcpGlobalInstallCommand(): string {
  return '';
}

export function buildBrainmcpUserScopeSetupScript(_options?: { workspaceId?: string }): string {
  return '';
}

export function buildAgentSkillMarkdown(_options?: { workspaceId?: string }): string {
  return '';
}

export function buildGrokBuildConfigToml(): string {
  return '';
}

export function buildCodexConfigToml(): string {
  return '';
}

export function escapeShellArg(arg: string): string {
  return arg;
}

export function buildBrainmcpLoginCommand(_options?: {
  invoke?: BrainmcpCliInvoke;
  captureDigests?: boolean;
}): string {
  return '';
}

export function buildBrainmcpCaptureCommand(_options?: {
  action?: 'enable' | 'disable' | 'status' | 'now' | 'purge-local';
  enable?: boolean;
  disable?: boolean;
  dryRun?: boolean;
  status?: boolean;
  includePrompts?: boolean;
  workspaceId?: string;
  invoke?: 'npx' | 'global';
}): string {
  return '';
}

export function buildBrainVerificationPrompt(_options?: { workspaceId?: string }): string {
  return '';
}

export const BRAINMCP_PLUGIN_NAME = 'brainmcp';
export const BRAINMCP_PLUGIN_REPOSITORY = 'BrainMCP/brainmcp-plugin';
export const BRAINMCP_PLUGIN_ID = 'brainmcp@brainmcp';
export const CURSOR_HOOK_EVENTS = [
  'sessionStart', 'beforeSubmitPrompt', 'postToolUse', 'afterAgentResponse', 'preCompact', 'sessionEnd',
] as const;
export const CLAUDE_CODE_BRAIN_ALLOWED_TOOLS_FLAG = "--allowedTools 'mcp__brain__*' 'mcp__plugin_brainmcp_brain__*'";

export function buildLifecycleOrientationReminder(_options?: { workspaceId?: string }): string {
  return '';
}

export function buildCompactInstructionBlock(_options?: {
  workspaceId?: string;
  includeEndpoint?: boolean;
  fullText?: 'skill' | 'resource' | 'reference';
}): string {
  return '';
}

export function buildInstalledInstructionBlock(_options?: { workspaceId?: string; includeEndpoint?: boolean }): string {
  return '';
}
