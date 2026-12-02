import type { HookEvent } from '../lib/cli-contracts.js';

export interface CursorHookInput {
  session_id?: string;
  conversation_id?: string;
  workspace_roots?: string[];
  cwd?: string;
  prompt?: string;
  text?: string;
  tool_name?: string;
  tool_input?: unknown;
  tool_result?: unknown;
  tool_output?: unknown;
  reason?: string;
  final_status?: string;
  model?: string;
  model_id?: string;
}

export interface CursorHookOutput {
  additional_context?: string;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const strings = value.filter((item): item is string => typeof item === 'string');
  return strings.length > 0 ? strings : undefined;
}

export function parseCursorEvent(raw: unknown, eventName = 'sessionStart'): HookEvent {
  const input = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const sessionId = asString(input.session_id) || asString(input.conversation_id);
  return {
    client: 'cursor',
    event: eventName,
    sessionKey: sessionId || 'default_session',
    workspaceRoots: asStringArray(input.workspace_roots),
    cwd: asString(input.cwd),
    prompt: asString(input.prompt),
    assistantText: asString(input.text),
    toolName: asString(input.tool_name),
    toolInput: input.tool_input,
    toolResult: input.tool_result ?? input.tool_output,
    status: asString(input.final_status) ?? asString(input.reason),
    model: asString(input.model_id) ?? asString(input.model),
  };
}

export function emitCursorOutput(event: HookEvent, additionalContext?: string): CursorHookOutput {
  if (event.event === 'sessionStart' && additionalContext) {
    return {
      additional_context: additionalContext,
    };
  }

  return {};
}
