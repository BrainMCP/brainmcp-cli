import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readBoundedStdin, dispatchHookEvent, hookDispatchMaxTimeoutMs, hookDispatchTimeoutMs, pluginSessionStartFailureOutput } from './hook-dispatcher.js';
import { parseHostEvent } from '../hooks/adapters.js';
import type { HookEvent } from '../lib/cli-contracts.js';
import { RequestDeadlineError, withRequestDeadline } from '../lib/http.js';
import { isPluginHost } from '../lib/host-plugins.js';
import { logRuntimeEvent } from './diagnostics.js';
import { isSessionStartEvent } from './orient.js';
import { cursorSurface, type CursorSurface } from './plugin-guidance.js';
import { BACKGROUND_FLUSH_ARG, runBackgroundFlushCli, startBackgroundCaptureFlush } from './background-flush.js';

export * from './storage.js';
export * from './lock.js';
export * from './session.js';
export * from './queue.js';
export * from './retention.js';
export * from './installer.js';
export * from './diagnostics.js';
export * from './hook-dispatcher.js';
export * from './background-flush.js';

/**
 * Time for reading hook input on top of the dispatch budget. The dispatch
 * timer starts only after stdin is read, so the process deadline must exceed
 * the dispatch budget by this much or it cuts dispatch short.
 */
export const HOOK_INPUT_HEADROOM_MS = 500;

/** Marks a hook command a BrainMCP plugin ships (see `HookEvent.fromPlugin`). */
export const FROM_PLUGIN_ARG = '--from-plugin';

/**
 * A plugin vendors the CLI package as `cli/`, and its hooks run
 * `cli/dist/runtime/index.js`, so the CLI entry is `cli/dist/index.js`. Without
 * it (the single-file runtime `init` installs), the default sign-in command applies.
 */
export function pluginLoginCommand(runtimePath: string): string | undefined {
  const cliEntry = path.resolve(path.dirname(runtimePath), '..', 'index.js');
  return fs.existsSync(cliEntry) ? `node "${cliEntry}" login` : undefined;
}

/**
 * Whole-process deadline: stdin read plus the longest dispatch budget
 * `dispatchHookEvent` allows for this event (for SessionStart, the cap a token
 * refresh can extend it to). Host hook timeouts written by `init` must exceed
 * it (hooks.test.ts checks every managed config).
 */
export function hookRuntimeDeadlineMs(eventArg: string | undefined, hostArg?: string): number {
  return hookDispatchMaxTimeoutMs(eventArg ?? '', hostArg) + HOOK_INPUT_HEADROOM_MS;
}

/**
 * Budgets for one runtime process, from argv alone: the process deadline
 * starts before stdin is read, so the hook input cannot choose it. Every hook
 * `init` writes and every plugin hook passes `<host> <event>`. Without a host
 * argument the budgets assume Claude Code, whose SessionEnd cap is the
 * strictest (700 ms of dispatch against Codex's 2 s); without an event
 * argument, the default event budget applies. Dispatch then runs under these
 * same budgets even when the input names another host or event, so its own
 * timer never outlasts the process deadline.
 */
export function hookRuntimeBudget(args: readonly string[]): { deadlineMs: number; timeoutMs: number; maxTimeoutMs: number } {
  const event = args[1] ?? '';
  const host = args[0] || 'claude-code';
  return {
    deadlineMs: hookRuntimeDeadlineMs(event, host),
    timeoutMs: hookDispatchTimeoutMs(event, host),
    maxTimeoutMs: hookDispatchMaxTimeoutMs(event, host),
  };
}

/**
 * The host that really spawned this hook, when Brain wrote the hook for a
 * different one. Cursor runs Claude Code hooks from `.claude/settings*.json`
 * and `~/.claude/settings.json` unless the user turns off **Include
 * Third-Party Plugins, Skills, and Other Configs** (on by default), and Grok
 * Build reads Claude Code plugins and hooks plus Cursor's `.cursor/hooks.json`
 * (read 2026-11-28: cursor.com/docs/reference/third-party-hooks,
 * docs.x.ai/build/features/hooks). Brain's hook would then orient and capture
 * a second time beside that host's own Brain setup, under the wrong host
 * label and with input the named host's adapter does not expect.
 */
export function foreignHookHost(
  host: string,
  input: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): 'cursor' | 'grok-build' | undefined {
  // Grok Build sets GROK_HOOK_EVENT for every hook process it runs.
  if (env.GROK_HOOK_EVENT && host !== 'grok-build') return 'grok-build';
  // Every Cursor hook input carries cursor_version; Claude Code's never does.
  if (host === 'claude-code' && typeof input.cursor_version === 'string') return 'cursor';
  return undefined;
}

/**
 * The project folder for a hook whose input names none. Claude Code and Codex
 * start hooks in the project, so the working directory is it. Cursor starts a
 * plugin's hooks in the plugin's own folder (spike S1, 2026-11-30), so only
 * `CURSOR_PROJECT_DIR` names the project there; its `workspace_roots` input
 * can be empty, and without either the hook has no project.
 */
export function hookProjectDirFallback(host: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (host === 'cursor') return env.CURSOR_PROJECT_DIR?.trim() || undefined;
  try {
    return process.cwd();
  } catch {
    return undefined;
  }
}

/**
 * The folder of the Cursor plugin whose hook is running, from
 * `CURSOR_PLUGIN_ROOT` (seen in S1). Its rule is checked before the plugin's
 * SessionStart leaves the guidance to it in the Cursor IDE. Undefined for
 * `init`'s hooks and other hosts.
 */
export function hookCursorPluginRoot(host: string, fromPlugin: boolean, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return host === 'cursor' && fromPlugin ? env.CURSOR_PLUGIN_ROOT?.trim() || undefined : undefined;
}

/**
 * One hook's parsed input as the dispatcher takes it. For Cursor this also
 * names the app that ran the hook (`cursorSurface`), and when the input names
 * no workspace root (S1 saw an empty `workspace_roots`), the project from
 * `CURSOR_PROJECT_DIR`.
 */
export function normalizeHookInput(
  host: string,
  parsed: Record<string, unknown>,
  eventName: string,
  options: { fromPlugin: boolean; nudgeLedger: boolean; env?: NodeJS.ProcessEnv },
): { event: HookEvent; cursorSurface?: CursorSurface } {
  const event = parseHostEvent(host, parsed, eventName);
  event.nudgeLedger = options.nudgeLedger;
  event.fromPlugin = options.fromPlugin;
  if (host !== 'cursor') return { event };
  const env = options.env ?? process.env;
  const projectDir = !event.workspaceRoots?.length && !event.cwd ? hookProjectDirFallback(host, env) : undefined;
  if (projectDir) event.workspaceRoots = [projectDir];
  return { event, cursorSurface: cursorSurface(parsed.cursor_version, env) };
}

/**
 * Main execution function when runtime script is called directly by agent host hooks.
 */
export async function runHookRuntimeCli(args: string[] = process.argv.slice(2)): Promise<void> {
  // A detached delivery process a hook started: no hook input, its own deadline.
  if (args[0] === BACKGROUND_FLUSH_ARG) {
    await runBackgroundFlushCli(args);
    return;
  }
  // The detached process runs this same bundle.
  const runtimePath = fileURLToPath(import.meta.url);
  const budget = hookRuntimeBudget(args);
  const fromPlugin = args.includes(FROM_PLUGIN_ARG);
  let normalizedEvent: HookEvent | undefined;
  // From the environment until the input is read; the input's cursor_version can then refine it.
  let surface = args[0] === 'cursor' ? cursorSurface(undefined) : undefined;
  const cursorPluginRoot = hookCursorPluginRoot(String(args[0] ?? ''), fromPlugin);
  let output: Record<string, unknown> = {};
  try {
    output = await withRequestDeadline(budget.deadlineMs, undefined, async (signal) => {
      const rawInput = await readBoundedStdin(process.stdin, undefined, signal);
      if (!rawInput.trim()) return {};

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(rawInput) as Record<string, unknown>;
      } catch {
        return {};
      }

      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid hook input');
      const host = String(args[0] || parsed.client || 'claude-code');
      const eventName = String(args[1] || parsed.event || parsed.hook_event_name || 'GenericEvent');
      const ranBy = foreignHookHost(host, parsed);
      if (ranBy) {
        logRuntimeEvent('info', 'hook_skipped_foreign_host', { host, ranBy, event: eventName });
        return {};
      }
      const normalized = normalizeHookInput(host, parsed, eventName, { fromPlugin, nudgeLedger: args.includes('--nudge-ledger') });
      normalizedEvent = normalized.event;
      surface = normalized.cursorSurface;

      const res = await dispatchHookEvent(normalizedEvent, {
        signal,
        timeoutMs: budget.timeoutMs,
        maxTimeoutMs: budget.maxTimeoutMs,
        loginCommand: fromPlugin ? pluginLoginCommand(runtimePath) : undefined,
        startBackgroundFlush: ({ baseDir }) => startBackgroundCaptureFlush({ runtimePath, baseDir }),
        cursorSurface: surface,
        cursorPluginRoot,
      });
      if (res.outputPayload && Object.keys(res.outputPayload).length > 0) {
        return res.outputPayload;
      }
      signal.throwIfAborted();
      return res.outputPayload ?? {};
    });
  } catch (error) {
    logRuntimeEvent('warn', 'hook_input_or_deadline_failed');
    const host = normalizedEvent?.client ?? args[0];
    const eventName = normalizedEvent?.event ?? args[1];
    // isSessionStartEvent also covers Cursor's camelCase `sessionStart`.
    if (error instanceof RequestDeadlineError && fromPlugin && host && isPluginHost(host) && eventName && isSessionStartEvent(eventName)) {
      // The plugin's argv identifies SessionStart even if stdin never finished.
      const projectDir = normalizedEvent ? undefined : hookProjectDirFallback(host);
      const fallbackInput = !projectDir ? {} : host === 'cursor' ? { workspace_roots: [projectDir] } : { cwd: projectDir };
      const event = normalizedEvent ?? parseHostEvent(host, fallbackInput, eventName);
      event.fromPlugin = true;
      output = pluginSessionStartFailureOutput(event, 'timeout', { cursorSurface: surface, cursorPluginRoot });
    }
  }
  process.stdout.write(JSON.stringify(output) + '\n');
  process.exitCode = 0;
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(path.resolve(entry));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  void runHookRuntimeCli();
}
