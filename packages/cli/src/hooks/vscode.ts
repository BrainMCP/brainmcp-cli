import type { HookEvent } from '../lib/cli-contracts.js';

export interface VsCodeHookInput {
  sessionId?: string;
  session_id?: string;
  workspace?: string;
  cwd?: string;
  source?: string;
  prompt?: string;
  tool_name?: string;
  tool_input?: unknown;
  tool_result?: unknown;
  tool_response?: unknown;
  model?: string;
}

export interface VsCodeHookOutput {
  hookSpecificOutput?: {
    hookEventName?: string;
    additionalContext?: string;
  };
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function parseVsCodeEvent(raw: unknown, eventName = 'sessionStart'): HookEvent {
  const input = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const sessionId = asString(input.session_id) || asString(input.sessionId);
  return {
    client: 'vscode',
    event: eventName,
    sessionKey: sessionId || 'default_session',
    cwd: asString(input.cwd) || asString(input.workspace),
    source: asString(input.source),
    prompt: asString(input.prompt),
    toolName: asString(input.tool_name),
    toolInput: input.tool_input,
    toolResult: input.tool_result ?? input.tool_response,
    model: asString(input.model),
  };
}

export function emitVsCodeOutput(event: HookEvent, additionalContext?: string): VsCodeHookOutput {
  if ((event.event === 'SessionStart' || event.event === 'sessionStart') && additionalContext) {
    return {
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext,
      },
    };
  }

  return {};
}
