import type { HookEvent } from '../lib/cli-contracts.js';
import { parseClaudeEvent, emitClaudeOutput } from './claude.js';
import { parseCodexEvent, emitCodexOutput } from './codex.js';
import { parseCursorEvent, emitCursorOutput } from './cursor.js';
import { parseVsCodeEvent, emitVsCodeOutput } from './vscode.js';
import { parseGrokBuildEvent, emitGrokBuildOutput } from './grok-build.js';

export const SUPPORTED_HOOK_HOSTS = ['claude-code', 'codex', 'cursor', 'vscode', 'grok-build'] as const;

/**
 * Returns true only if the client officially supports lifecycle hooks (AHI-065).
 * Antigravity, Copilot CLI, generic, and cloud agents return false.
 */
export function supportsHooks(client: string): boolean {
  return (SUPPORTED_HOOK_HOSTS as readonly string[]).includes(client);
}

export function parseHostEvent(client: string, raw: unknown, eventName?: string): HookEvent {
  switch (client) {
    case 'claude-code':
      return parseClaudeEvent(raw, eventName);
    case 'codex':
      return parseCodexEvent(raw, eventName);
    case 'cursor':
      return parseCursorEvent(raw, eventName);
    case 'vscode':
      return parseVsCodeEvent(raw, eventName);
    case 'grok-build':
      return parseGrokBuildEvent(raw, eventName);
    default:
      throw new Error(`Unsupported hook host: ${client}`);
  }
}

export type HostHookOutput =
  | ReturnType<typeof emitClaudeOutput>
  | ReturnType<typeof emitCodexOutput>
  | ReturnType<typeof emitCursorOutput>
  | ReturnType<typeof emitVsCodeOutput>
  | Record<string, unknown>;

export function emitHostOutput(
  client: string,
  event: HookEvent,
  additionalContext?: string
): HostHookOutput {
  switch (client) {
    case 'claude-code':
      return emitClaudeOutput(event, additionalContext);
    case 'codex':
      return emitCodexOutput(event, additionalContext);
    case 'cursor':
      return emitCursorOutput(event, additionalContext);
    case 'vscode':
      return emitVsCodeOutput(event, additionalContext);
    case 'grok-build':
      return emitGrokBuildOutput(event, additionalContext);
    default:
      return {};
  }
}
