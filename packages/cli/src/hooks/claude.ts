import type { HookEvent } from '../lib/cli-contracts.js';

export interface ClaudeHookInput {
  session_id?: string;
  cwd?: string;
  source?: string;
  transcript_path?: string;
  prompt?: string;
  tool_name?: string;
  tool_input?: unknown;
  tool_result?: unknown;
  tool_response?: unknown;
  stop_hook_active?: boolean;
  model?: string;
}

export interface ClaudeHookOutput {
  decision?: 'block';
  reason?: string;
  hookSpecificOutput?: {
    hookEventName?: string;
    additionalContext?: string;
  };
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function parseClaudeEvent(raw: unknown, eventName = 'SessionStart'): HookEvent {
  const input = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const sessionId = asString(input.session_id);
  return {
    client: 'claude-code',
    event: eventName,
    sessionKey: sessionId && sessionId.length > 0 ? sessionId : 'default_session',
    cwd: asString(input.cwd),
    source: asString(input.source),
    transcriptPath: asString(input.transcript_path),
    prompt: asString(input.prompt),
    toolName: asString(input.tool_name),
    toolInput: input.tool_input,
    toolResult: input.tool_response ?? input.tool_result,
    stopHookActive: input.stop_hook_active === true,
    model: asString(input.model),
  };
}

export function emitClaudeOutput(event: HookEvent, additionalContext?: string): ClaudeHookOutput {
  if (event.event === 'StopNudge' && !event.stopHookActive && additionalContext) {
    return { decision: 'block', reason: additionalContext };
  }
  // Stop hook must NEVER queue or flush digests, and returns empty object
  if (event.event === 'Stop' || event.stopHookActive) {
    return {};
  }

  if (['SessionStart', 'UserPromptSubmit', 'PreToolUse'].includes(event.event) && additionalContext) {
    return {
      hookSpecificOutput: {
        hookEventName: event.event,
        additionalContext,
      },
    };
  }

  return {};
}
