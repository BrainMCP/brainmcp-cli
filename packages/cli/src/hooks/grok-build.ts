import type { HookEvent } from '../lib/cli-contracts.js';

/**
 * Grok Build hook input (docs.x.ai/build/features/hooks, read 2026-11-28):
 * camelCase JSON on stdin with `hookEventName`, `sessionId`, `cwd`,
 * `workspaceRoot`, and for tool events `toolName` and `toolInput`. The prompt and
 * tool-result field names are not documented; the adapter reads the likely
 * names and ignores the rest.
 */
export interface GrokBuildHookInput {
  hookEventName?: string;
  sessionId?: string;
  cwd?: string;
  workspaceRoot?: string;
  prompt?: string;
  toolName?: string;
  toolInput?: unknown;
  toolResponse?: unknown;
  toolResult?: unknown;
  model?: string;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function parseGrokBuildEvent(raw: unknown, eventName?: string): HookEvent {
  const input = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const workspaceRoot = asString(input.workspaceRoot) ?? asString(process.env.GROK_WORKSPACE_ROOT);
  const cwd = asString(input.cwd) ?? workspaceRoot;
  // Capture checks the `.brainmcp.json` policy of every root it records, so both the
  // workspace root and a cwd outside it (another repository) count; an opt-out in
  // either stops the capture.
  const workspaceRoots = workspaceRoot ? [...new Set([workspaceRoot, ...(cwd ? [cwd] : [])])] : undefined;
  return {
    client: 'grok-build',
    event: eventName ?? asString(input.hookEventName) ?? 'GenericEvent',
    sessionKey: asString(input.sessionId) ?? asString(process.env.GROK_SESSION_ID) ?? 'default_session',
    cwd,
    workspaceRoots,
    // The ledger follows the session's workspace, not its cwd: a prompt at the
    // repository root and a SessionEnd in a subdirectory belong to one digest.
    // Opt-outs seen at any cwd still count, through the host session's blocked roots.
    sessionRoots: workspaceRoot ? [workspaceRoot] : undefined,
    // Grok documents no transcript path, and its transcript format is unknown,
    // so capture never reads one: a digest needs opted-in prompts instead.
    transcriptPath: undefined,
    prompt: asString(input.prompt),
    toolName: asString(input.toolName),
    toolInput: input.toolInput,
    toolResult: input.toolResponse ?? input.toolResult,
    model: asString(input.model),
  };
}

/** Grok ignores stdout from passive events, so there is nothing to send. */
export function emitGrokBuildOutput(_event: HookEvent, _additionalContext?: string): Record<string, never> {
  return {};
}
