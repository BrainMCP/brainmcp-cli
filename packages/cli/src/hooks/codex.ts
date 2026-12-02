import path from 'node:path';
import os from 'node:os';
import type { HookEvent } from '../lib/cli-contracts.js';

export function getCodexHome(): string {
  if (process.env.CODEX_HOME) {
    return path.resolve(process.env.CODEX_HOME);
  }
  return path.join(os.homedir(), '.codex');
}

export interface CodexHookInput {
  session_id?: string;
  cwd?: string;
  hook_event_name?: string;
  source?: string;
  reason?: string;
  status?: string;
  prompt?: string;
  tool_name?: string;
  tool_input?: unknown;
  tool_result?: unknown;
  tool_response?: unknown;
  model?: string;
  /** The session rollout (JSONL); null until the rollout exists. */
  transcript_path?: string | null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function parseCodexEvent(raw: unknown, eventName = 'SessionStart'): HookEvent {
  const input = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const sessionId = asString(input.session_id);
  return {
    client: 'codex',
    event: eventName,
    sessionKey: sessionId && sessionId.length > 0 ? sessionId : 'default_session',
    cwd: asString(input.cwd),
    source: asString(input.source),
    transcriptPath: asString(input.transcript_path),
    status: asString(input.status) ?? asString(input.reason),
    prompt: asString(input.prompt),
    toolName: asString(input.tool_name),
    toolInput: input.tool_input,
    toolResult: input.tool_result ?? input.tool_response,
    model: asString(input.model),
  };
}

export function emitCodexOutput(event: HookEvent, additionalContext?: string): Record<string, unknown> {
  if (event.event === 'SessionStart' && additionalContext) {
    return {
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext,
      },
    };
  }
  return {};
}
