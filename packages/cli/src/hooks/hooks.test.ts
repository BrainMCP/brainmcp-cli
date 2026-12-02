import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import {
  parseClaudeEvent,
  emitClaudeOutput,
} from './claude.js';
import {
  parseCodexEvent,
  emitCodexOutput,
  getCodexHome,
} from './codex.js';
import {
  parseCursorEvent,
  emitCursorOutput,
} from './cursor.js';
import {
  parseVsCodeEvent,
  emitVsCodeOutput,
} from './vscode.js';
import { supportsHooks, SUPPORTED_HOOK_HOSTS } from './adapters.js';
import {
  buildHookCommand,
  containsManagedHooks,
  HOOK_MANAGED_TAG,
  managedHookEvents,
  PROJECT_HOOK_RUNTIME,
  upsertClaudeManagedHooks,
  removeClaudeManagedHooks,
  upsertCursorManagedHooks,
  removeCursorManagedHooks,
  upsertCodexManagedHooks,
  removeCodexManagedHooks,
  upsertGrokBuildManagedHooks,
  upsertVsCodeManagedHooks,
  removeVsCodeManagedHooks,
} from './managed-hooks.js';
import { targetFor } from '../lib/config.js';
import { HOOK_INPUT_HEADROOM_MS, hookRuntimeDeadlineMs } from '../runtime/index.js';
import {
  CLAUDE_CODE_SESSION_END_TIMEOUT_MS,
  DEFAULT_EVENT_TIMEOUT_MS,
  hookDispatchMaxTimeoutMs,
  hookDispatchTimeoutMs,
  SESSION_END_TIMEOUT_MS,
} from '../runtime/hook-dispatcher.js';
import { SESSION_START_MAX_TIMEOUT_MS, SESSION_START_TIMEOUT_MS } from '../runtime/orient.js';
import { DEFAULT_OAUTH_TIMEOUT_MS } from '../lib/oauth-client.js';

describe('Per-Host Adapters and Managed Hook Installation (AHI-060)', () => {
  const fixturesDir = path.resolve(import.meta.dirname, 'fixtures');
  const claudeFixture = JSON.parse(fs.readFileSync(path.join(fixturesDir, 'claude-code.json'), 'utf8'));
  const codexFixture = JSON.parse(fs.readFileSync(path.join(fixturesDir, 'codex.json'), 'utf8'));
  const cursorFixture = JSON.parse(fs.readFileSync(path.join(fixturesDir, 'cursor.json'), 'utf8'));
  const vscodeFixture = JSON.parse(fs.readFileSync(path.join(fixturesDir, 'vscode.json'), 'utf8'));

  describe('AHI-061: Claude Code Parser, Emitter, and Fixtures', () => {
    it('parses all supported SessionStart sources including fork', () => {
      for (const source of ['startup', 'resume', 'clear', 'compact', 'fork']) {
        const raw = {
          session_id: 'claude-123',
          cwd: '/repo',
          source,
        };
        const parsed = parseClaudeEvent(raw, 'SessionStart');
        assert.equal(parsed.client, 'claude-code');
        assert.equal(parsed.sessionKey, 'claude-123');
        assert.equal(parsed.source, source);
      }
    });

    it('emits hookSpecificOutput.additionalContext on SessionStart', () => {
      const event = parseClaudeEvent(claudeFixture.SessionStart.input, 'SessionStart');
      const output = emitClaudeOutput(event, 'Context info');
      assert.deepEqual(output, {
        hookSpecificOutput: {
          hookEventName: 'SessionStart',
          additionalContext: 'Context info',
        },
      });
    });

    it('Stop hook returns empty object and never captures or flushes digests', () => {
      const event = parseClaudeEvent(claudeFixture.Stop.input, 'Stop');
      assert.equal(event.stopHookActive, true);
      const output = emitClaudeOutput(event, 'Context info');
      assert.deepEqual(output, {});
    });
  });

  describe('AHI-062: Codex Parser, Emitter, and $CODEX_HOME Resolution', () => {
    it('resolves $CODEX_HOME with environment override and default fallback', () => {
      const original = process.env.CODEX_HOME;
      try {
        delete process.env.CODEX_HOME;
        assert.ok(getCodexHome().endsWith('.codex'));

        process.env.CODEX_HOME = '/custom/codex/path';
        assert.equal(getCodexHome(), '/custom/codex/path');
      } finally {
        if (original) process.env.CODEX_HOME = original;
        else delete process.env.CODEX_HOME;
      }
    });

    it('parses official Codex lifecycle events and emits SessionStart context', () => {
      const start = parseCodexEvent(codexFixture.SessionStart.input, 'SessionStart');
      assert.equal(start.client, 'codex');
      assert.equal(start.sessionKey, 'codex-session-002');
      assert.deepEqual(emitCodexOutput(start, 'Codex orientation context'), {
        hookSpecificOutput: {
          hookEventName: 'SessionStart',
          additionalContext: 'Codex orientation context',
        },
      });

      const end = parseCodexEvent(codexFixture.SessionEnd.input, 'SessionEnd');
      assert.equal(end.client, 'codex');
      assert.equal(end.status, 'other');
      assert.equal(end.transcriptPath, codexFixture.SessionEnd.expectedNormalized.transcriptPath);
      assert.deepEqual(emitCodexOutput(end), {});
    });

    it('maps only a string transcript_path (Codex sends null before the rollout exists)', () => {
      for (const transcriptPath of [null, 42, { path: '/x.jsonl' }]) {
        const event = parseCodexEvent({ ...codexFixture.SessionEnd.input, transcript_path: transcriptPath }, 'SessionEnd');
        assert.equal(event.transcriptPath, undefined, JSON.stringify(transcriptPath));
      }
      const claude = parseClaudeEvent({ session_id: 's', transcript_path: null }, 'PreCompact');
      assert.equal(claude.transcriptPath, undefined);
    });
  });

  describe('AHI-063: Cursor Schema-v1 Adapter', () => {
    it('parses Cursor sessionStart and beforeSubmitPrompt events', () => {
      const start = parseCursorEvent(cursorFixture.sessionStart.input, 'sessionStart');
      assert.equal(start.client, 'cursor');
      assert.equal(start.sessionKey, 'cursor-session-003');
      assert.deepEqual(start.workspaceRoots, ['/workspace/project']);

      const prompt = parseCursorEvent(cursorFixture.beforeSubmitPrompt.input, 'beforeSubmitPrompt');
      assert.equal(prompt.client, 'cursor');
      assert.equal(prompt.prompt, 'synthetic cursor prompt');

      const tool = parseCursorEvent(cursorFixture.postToolUse.input, 'postToolUse');
      assert.equal(tool.toolName, 'Write');
      assert.equal(tool.toolResult, 'File edited');

      const response = parseCursorEvent(cursorFixture.afterAgentResponse.input, 'afterAgentResponse');
      assert.equal(response.assistantText, 'Stable synthetic assistant summary');
      assert.equal(response.model, 'synthetic-model');

      const end = parseCursorEvent(cursorFixture.sessionEnd.input, 'sessionEnd');
      assert.equal(end.status, 'done');
    });

    it('emits only Cursor sessionStart additional_context', () => {
      const start = parseCursorEvent(cursorFixture.sessionStart.input, 'sessionStart');
      const output = emitCursorOutput(start, 'Cursor orientation context');
      assert.deepEqual(output, {
        additional_context: 'Cursor orientation context',
      });
    });
  });

  describe('AHI-064: VS Code Copilot Chat Adapter', () => {
    it('parses SessionStart and emits the nested additionalContext envelope', () => {
      const start = parseVsCodeEvent(vscodeFixture.SessionStart.input, 'SessionStart');
      assert.equal(start.client, 'vscode');
      assert.equal(start.sessionKey, 'vscode-session-004');

      const output = emitVsCodeOutput(start, 'VS Code orientation context');
      assert.deepEqual(output, {
        hookSpecificOutput: {
          hookEventName: 'SessionStart',
          additionalContext: 'VS Code orientation context',
        },
      });
    });

    it('drops non-string fields from malformed host payloads across all adapters', () => {
      const malformed = {
        session_id: 123,
        sessionId: { bad: true },
        conversation_id: null,
        cwd: 42,
        workspace: [],
        workspace_roots: [123, '/valid/root', null],
        prompt: { nested: 'no' },
        text: 99,
        tool_name: false,
        transcript_path: null,
        stop_hook_active: 'yes',
        model: 7,
      };
      const claude = parseClaudeEvent(malformed, 'PostToolUse');
      assert.equal(claude.sessionKey, 'default_session');
      assert.equal(claude.cwd, undefined);
      assert.equal(claude.prompt, undefined);
      assert.equal(claude.toolName, undefined);
      assert.equal(claude.stopHookActive, false);
      const codex = parseCodexEvent(malformed, 'PostToolUse');
      assert.equal(codex.sessionKey, 'default_session');
      assert.equal(codex.cwd, undefined);
      const cursor = parseCursorEvent(malformed, 'sessionStart');
      assert.equal(cursor.sessionKey, 'default_session');
      assert.deepEqual(cursor.workspaceRoots, ['/valid/root']);
      assert.equal(cursor.assistantText, undefined);
      const vscode = parseVsCodeEvent(malformed, 'SessionStart');
      assert.equal(vscode.sessionKey, 'default_session');
      assert.equal(vscode.cwd, undefined);
    });
  });

  describe('AHI-065: Unsupported Hosts Kept MCP/Guidance-Only', () => {
    it('supportsHooks returns true ONLY for supported hosts', () => {
      for (const host of SUPPORTED_HOOK_HOSTS) {
        assert.equal(supportsHooks(host), true);
      }

      // Explicitly unsupported hosts
      assert.equal(supportsHooks('antigravity'), false);
      assert.equal(supportsHooks('copilot'), false);
      assert.equal(supportsHooks('generic'), false);
      assert.equal(supportsHooks('unknown'), false);
    });

    it('targetFor defines supportsHooks=false for antigravity, copilot, and generic', () => {
      for (const scope of ['project', 'user'] as const) {
        assert.equal(targetFor('antigravity', scope).supportsHooks, false);
        assert.equal(targetFor('antigravity', scope).hookPath, undefined);

        assert.equal(targetFor('copilot', scope).supportsHooks, false);
        assert.equal(targetFor('copilot', scope).hookPath, undefined);

        assert.equal(targetFor('generic', scope).supportsHooks, false);
        assert.equal(targetFor('generic', scope).hookPath, undefined);

        // Supported hosts
        assert.equal(targetFor('claude-code', scope).supportsHooks, true);
        assert.ok(targetFor('claude-code', scope).hookPath);

        assert.equal(targetFor('cursor', scope).supportsHooks, true);
        assert.ok(targetFor('cursor', scope).hookPath);

        assert.equal(targetFor('codex', scope).supportsHooks, true);
        assert.ok(targetFor('codex', scope).hookPath);

        assert.equal(targetFor('vscode', scope).supportsHooks, true);
        assert.ok(targetFor('vscode', scope).hookPath);
      }
    });
  });

  describe('AHI-067 & AHI-068: Idempotent Upsert and Removal of Managed Hooks', () => {
    const runtimePath = '/Users/user/.brain/runtime/v0.1.13/brainmcp-hook-runtime.mjs';

    it('builds a project hook command every shell passes through and removal still recognizes', () => {
      const script = PROJECT_HOOK_RUNTIME.match(/^-e "(.*)" brainmcp-hook$/)?.[1];
      assert.ok(script);
      // Inside double quotes, sh, cmd or PowerShell would expand these or end the string.
      assert.doesNotMatch(script, /["$`\\%!]/);
      const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
      Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
      try {
        assert.equal(
          buildHookCommand(PROJECT_HOOK_RUNTIME, 'codex', 'SessionStart'),
          `node ${PROJECT_HOOK_RUNTIME} codex SessionStart --managed-tag=${HOOK_MANAGED_TAG}`
        );
      } finally {
        Object.defineProperty(process, 'platform', platform);
      }
      for (const [config, removed] of [
        [upsertClaudeManagedHooks({}, PROJECT_HOOK_RUNTIME, { enableNudge: true }), removeClaudeManagedHooks],
        [upsertCursorManagedHooks({}, PROJECT_HOOK_RUNTIME), removeCursorManagedHooks],
        [upsertCodexManagedHooks({}, PROJECT_HOOK_RUNTIME), removeCodexManagedHooks],
        [upsertVsCodeManagedHooks({}, PROJECT_HOOK_RUNTIME), removeVsCodeManagedHooks],
      ] as const) {
        assert.equal(containsManagedHooks(config), true);
        assert.equal(containsManagedHooks(removed(config)), false);
      }
    });

    it('refuses a Windows runtime path any host shell would expand inside double quotes', () => {
      const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
      Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
      try {
        const safe = 'C:\\Users\\dev\\.brainmcp\\runtime\\brainmcp-hook-runtime.mjs';
        assert.equal(
          buildHookCommand(safe, 'codex', 'SessionStart'),
          `node "${safe}" codex SessionStart --managed-tag=${HOOK_MANAGED_TAG}`
        );
        for (const character of ['%', '!', '"', '$', '`', '\n']) {
          assert.throws(
            () => buildHookCommand(safe.replace('dev', `de${character}v`), 'codex', 'SessionStart'),
            /shell expansion characters/,
            JSON.stringify(character)
          );
        }
      } finally {
        Object.defineProperty(process, 'platform', platform);
      }
    });

    it('idempotently upserts Claude Code hooks preserving foreign hooks', () => {
      const foreignConfig = {
        hooks: {
          SessionStart: [
            {
              matcher: 'startup',
              hooks: [{ type: 'command', command: 'echo foreign-hook' }],
            },
          ],
        },
      };

      // Install once
      const pass1 = upsertClaudeManagedHooks(foreignConfig, runtimePath);
      assert.equal(pass1.hooks.SessionStart.length, 2);
      assert.equal(pass1.hooks.SessionStart[0].hooks[0].command, 'echo foreign-hook');
      assert.match(pass1.hooks.SessionStart[1].hooks[0].command, /brainmcp-hook-runtime/);
      assert.equal(pass1.hooks.SessionStart[1].matcher, 'startup|resume|clear|compact|fork');
      assert.ok(pass1.hooks.PreCompact);
      assert.ok(pass1.hooks.SessionEnd);

      // Install second time -> must be byte-identical (idempotent)
      const pass2 = upsertClaudeManagedHooks(pass1, runtimePath);
      assert.deepEqual(pass1, pass2);

      // Remove managed hooks -> leaves foreign hook intact
      const removed = removeClaudeManagedHooks(pass2);
      assert.deepEqual(removed, foreignConfig);
    });

    it('supports optional write-back nudge hook without capture', () => {
      const config = {};
      const withNudge = upsertClaudeManagedHooks(config, runtimePath, { enableNudge: true });
      assert.ok(withNudge.hooks.SessionStart);
      assert.ok(withNudge.hooks.Stop);
      assert.match(withNudge.hooks.Stop[0].hooks[0].command, /StopNudge/);
      assert.match(withNudge.hooks.UserPromptSubmit[0].hooks[0].command, /--nudge-ledger/);
    });

    it('idempotently upserts and removes Cursor managed hooks', () => {
      const initial = { version: 1, hooks: { someOther: { command: 'other' } } };

      const pass1 = upsertCursorManagedHooks(initial, runtimePath);
      assert.ok(pass1.hooks.sessionStart);
      assert.ok(pass1.hooks.beforeSubmitPrompt);
      assert.ok(pass1.hooks.postToolUse);
      assert.ok(pass1.hooks.afterAgentResponse);
      assert.ok(pass1.hooks.preCompact);
      assert.ok(pass1.hooks.sessionEnd);
      assert.ok(pass1.hooks.someOther);

      const pass2 = upsertCursorManagedHooks(pass1, runtimePath);
      assert.deepEqual(pass1, pass2);

      const removed = removeCursorManagedHooks(pass2);
      assert.deepEqual(removed, initial);
    });

    it('idempotently upserts and removes Codex and VS Code capture boundaries', () => {
      const codex = upsertCodexManagedHooks({}, runtimePath);
      assert.ok(codex.hooks.SessionStart);
      assert.ok(codex.hooks.PreCompact);
      assert.ok(codex.hooks.SessionEnd);
      assert.deepEqual(removeCodexManagedHooks(codex), {});

      const vscode = upsertVsCodeManagedHooks({}, runtimePath);
      assert.ok(vscode.hooks.SessionStart);
      assert.ok(vscode.hooks.PreCompact);
      assert.equal(vscode.hooks.SessionEnd, undefined);
      assert.deepEqual(removeVsCodeManagedHooks(vscode), {});
    });

    it('finds managed entries exactly where removal would strip them', () => {
      // Nothing BrainMCP wrote: remove must leave these files alone.
      for (const config of [
        undefined, null, [], 'text', {}, { version: 1 }, { hooks: {} }, { hooks: [] },
        { hooks: { Stop: [] } }, { version: 1, hooks: { stop: [], sessionStart: [] } },
        { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo foreign-hook' }] }] } },
        { hooks: { sessionStart: [{ command: 'echo foreign-hook' }], other: { command: 'x' } } },
        // The runtime path alone, or a marker alone, is not a managed entry.
        { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `node '${runtimePath}' claude-code SessionStart` }] }] } },
        { hooks: { sessionStart: [{ command: 'echo --managed-tag=brainmcp:managed:hook:v2026.08.01' }] } },
      ]) {
        assert.equal(containsManagedHooks(config), false, JSON.stringify(config));
        assert.deepEqual(managedHookEvents(config), []);
      }

      const claude = upsertClaudeManagedHooks({ hooks: { Notification: [{ hooks: [{ type: 'command', command: 'echo foreign-hook' }] }] } }, runtimePath, { enableNudge: true });
      assert.deepEqual(managedHookEvents(claude), ['SessionStart', 'Stop', 'UserPromptSubmit', 'PostToolUse', 'PreCompact', 'SessionEnd']);
      assert.equal(containsManagedHooks(upsertCursorManagedHooks({}, runtimePath)), true);
      assert.equal(containsManagedHooks(upsertCodexManagedHooks({}, runtimePath)), true);
      assert.equal(containsManagedHooks(upsertVsCodeManagedHooks({}, runtimePath)), true);

      // Earlier releases marked entries with `_managed` and an older guidance version.
      const legacyCommand = (host: string, event: string) => `node '${runtimePath}' ${host} ${event}`;
      const legacyClaude = {
        hooks: {
          SessionStart: [
            { matcher: 'startup', hooks: [{ type: 'command', command: 'echo foreign-hook' }] },
            { _managed: 'brainmcp:managed:hook:v2026.08.01', matcher: 'startup', hooks: [{ type: 'command', command: legacyCommand('claude-code', 'SessionStart') }] },
          ],
        },
      };
      const legacyCursor = {
        version: 1,
        hooks: { sessionStart: [{ _managed: 'brainmcp:managed:hook:v2026.08.01', command: legacyCommand('cursor', 'sessionStart') }] },
      };
      assert.deepEqual(managedHookEvents(legacyClaude), ['SessionStart']);
      assert.deepEqual(managedHookEvents(legacyCursor), ['sessionStart']);
      assert.deepEqual(removeClaudeManagedHooks(legacyClaude), {
        hooks: { SessionStart: [legacyClaude.hooks.SessionStart[0]] },
      });
      assert.deepEqual(removeCursorManagedHooks(legacyCursor), { version: 1 });
      // Any versioned command tag counts, not only the current guidance version.
      const olderTag = { hooks: { PreCompact: [{ hooks: [{ type: 'command', command: `${legacyCommand('codex', 'PreCompact')} --managed-tag=brainmcp:managed:hook:v2025.01.01` }] }] } };
      assert.equal(containsManagedHooks(olderTag), true);
      assert.deepEqual(removeCodexManagedHooks(olderTag), {});
    });

    it('gives every event a process deadline above its dispatch budget', () => {
      // A SessionStart that refreshed its token may run to its cap; the process deadline covers that.
      assert.equal(hookRuntimeDeadlineMs('SessionStart'), 8500);
      assert.equal(hookRuntimeDeadlineMs('sessionStart'), 8500);
      assert.equal(hookRuntimeDeadlineMs('UserPromptSubmit'), 1500);
      for (const event of ['SessionEnd', 'sessionEnd', 'session_end']) {
        assert.equal(hookDispatchTimeoutMs(event), SESSION_END_TIMEOUT_MS);
        assert.equal(hookRuntimeDeadlineMs(event), 2500);
        // Codex stops SessionEnd hooks after 3 s, and Node startup runs before the deadline timer.
        const codexSessionEndMaxMs = 3_000;
        const nodeStartupAllowanceMs = 250;
        assert.ok(hookRuntimeDeadlineMs(event) + nodeStartupAllowanceMs <= codexSessionEndMaxMs);
        assert.equal(hookRuntimeDeadlineMs(event, 'codex'), 2500);
        // Claude Code cancels every SessionEnd hook after one shared 1.5 s budget, and a
        // plugin hook's own timeout cannot raise it (code.claude.com/docs/en/hooks).
        const claudeSessionEndBudgetMs = 1_500;
        assert.equal(hookDispatchTimeoutMs(event, 'claude-code'), CLAUDE_CODE_SESSION_END_TIMEOUT_MS);
        assert.ok(hookRuntimeDeadlineMs(event, 'claude-code') + nodeStartupAllowanceMs <= claudeSessionEndBudgetMs, event);
      }
      assert.equal(hookRuntimeDeadlineMs(undefined), DEFAULT_EVENT_TIMEOUT_MS + HOOK_INPUT_HEADROOM_MS);
      assert.equal(hookDispatchTimeoutMs('SessionStart'), SESSION_START_TIMEOUT_MS);
      assert.equal(hookDispatchMaxTimeoutMs('SessionStart'), SESSION_START_MAX_TIMEOUT_MS);
      for (const event of ['SessionStart', 'SessionEnd', 'sessionEnd', 'PreCompact', 'StopNudge', 'beforeSubmitPrompt']) {
        // The dispatch timer starts after stdin is read, so the outer deadline needs real headroom.
        assert.ok(hookRuntimeDeadlineMs(event) - hookDispatchMaxTimeoutMs(event) >= HOOK_INPUT_HEADROOM_MS, event);
        // Only SessionStart can extend its deadline.
        if (event !== 'SessionStart') assert.equal(hookDispatchMaxTimeoutMs(event), hookDispatchTimeoutMs(event), event);
      }
    });

    it('lets the host outwait the runtime deadline in every managed hook config', () => {
      // Timeouts are seconds; a host kill would drop even the fallback message.
      const configs = {
        'claude-code': upsertClaudeManagedHooks({}, runtimePath, { enableNudge: true }),
        cursor: upsertCursorManagedHooks({}, runtimePath),
        codex: upsertCodexManagedHooks({}, runtimePath),
        vscode: upsertVsCodeManagedHooks({}, runtimePath),
        'grok-build': upsertGrokBuildManagedHooks({}, runtimePath),
      };
      // How hosts with a known loader treat `timeout`, so an omitted one is checked
      // against the host default. Codex: codex-rs/hooks/src/engine/discovery.rs
      // `normalize_command_hook` (openai/codex 515c291) reads whole seconds,
      // defaults SessionEnd to 1 s clamped to 1–3 s, and every other event to 600 s.
      const hostTimeouts: Record<string, { defaultSec(event: string): number; maxSec(event: string): number }> = {
        codex: {
          defaultSec: (event) => (event === 'SessionEnd' ? 1 : 600),
          maxSec: (event) => (event === 'SessionEnd' ? 3 : Number.POSITIVE_INFINITY),
        },
        // Grok Build: whole seconds, default 5 s (docs.x.ai/build/features/hooks, read 2026-11-28).
        'grok-build': { defaultSec: () => 5, maxSec: () => Number.POSITIVE_INFINITY },
      };
      let checked = 0;
      for (const [host, config] of Object.entries(configs)) {
        for (const entries of Object.values(config.hooks as Record<string, Array<Record<string, any>>>)) {
          for (const handler of entries.flatMap((entry) => Array.isArray(entry.hooks) ? entry.hooks : [entry])) {
            const event = String(handler.command).match(/ (?:claude-code|cursor|codex|vscode|grok-build) ([A-Za-z]+)(?: |$)/)?.[1];
            assert.ok(event, `${host}: ${handler.command}`);
            const known = hostTimeouts[host];
            if (known && handler.timeout !== undefined) {
              assert.ok(Number.isInteger(handler.timeout), `${host} ${event} timeout ${handler.timeout}s is not whole seconds`);
              assert.ok(handler.timeout <= known.maxSec(event), `${host} ${event} timeout ${handler.timeout}s is above the host cap`);
            }
            const timeout = handler.timeout ?? known?.defaultSec(event);
            if (timeout === undefined) continue;
            assert.ok(timeout * 1000 > hookRuntimeDeadlineMs(event), `${host} ${event} timeout ${timeout}s`);
            checked += 1;
          }
        }
      }
      assert.ok(checked > 0);

      const codexHandler = (event: string) => (configs.codex.hooks as Record<string, Array<Record<string, any>>>)[event]![0]!.hooks[0];
      // Codex would otherwise stop SessionEnd at 1 s, before the capture commits.
      assert.equal(codexHandler('SessionEnd').timeout, 3);
      // A SessionStart that sent a refresh token stays alive to persist the rotated
      // one, and a host timeout kills it, so the host must outwait that exchange too.
      const codexSessionStartSec = codexHandler('SessionStart').timeout ?? hostTimeouts.codex!.defaultSec('SessionStart');
      assert.ok(codexSessionStartSec * 1000 > hookRuntimeDeadlineMs('SessionStart') + DEFAULT_OAUTH_TIMEOUT_MS);
      const vscodeSessionStartSec = (configs.vscode.hooks as Record<string, Array<Record<string, any>>>).SessionStart![0]!.timeout;
      assert.ok(vscodeSessionStartSec * 1000 > hookRuntimeDeadlineMs('SessionStart') + DEFAULT_OAUTH_TIMEOUT_MS);
    });
  });
});
