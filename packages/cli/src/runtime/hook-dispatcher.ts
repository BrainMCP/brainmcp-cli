import { evaluateLocalRuleMatch } from './rule-matcher.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CAPTURE_POLICY_VERSION } from '@brainmcp/agent-config';
import { filterRelativePaths, UNATTENDED_RUN_ENV, type CaptureTrigger, type HookEvent, type PreferencesRecord } from '../lib/cli-contracts.js';
import { emitHostOutput } from '../hooks/adapters.js';
import {
  hostSessionHasBlockedRoot,
  markHostSessionBlockedRoot,
  ledgerTextSinceCapture,
  capturePromptRoots,
  markSessionNudged,
  queueSessionCapture,
  recordSessionEvent,
  setAsideUncapturableSlice,
} from './session.js';
import { logRuntimeEvent } from './diagnostics.js';
import { getBrainHome, readPreferences, resolveStateDir } from './storage.js';
import { claimThrottledPrune, pruneLocalState } from './retention.js';

import { withRequestDeadline } from '../lib/http.js';
import {
  captureTriggerForEvent,
  captureProjectRoot,
  tryCaptureProjectKey,
  buildDigestPayload,
  collectGitMetadata,
  isCaptureEligible,
  captureConsentActive,
  isStopEvent,
  readProjectCaptureRestrictions,
  projectBindingBlocksCapture,
  type ProjectCaptureRestrictions,
  queueProjectRoots,
  resolveCaptureWorkspaceId,
  serializeDigestPayload,
} from './capture.js';
import { canEnqueueCapture } from './flush.js';
import { hasEligibleAutomaticDelivery } from './background-flush.js';
import { readTranscriptSummary } from './transcript-summary.js';
import {
  companionOrientationFailedMessage,
  isSessionStartEvent,
  isUserPromptEvent,
  loginOrientationMessage,
  safeSessionStartOrientation,
  PLUGIN_ORIENT_CONTEXT_MAX_CHARS,
  INIT_ORIENT_CONTEXT_MAX_CHARS,
  SESSION_START_MAX_TIMEOUT_MS,
  SESSION_START_TIMEOUT_MS,
} from './orient.js';
import {
  pluginGuidanceAlreadyLoaded,
  pluginGuidanceOnlyContext,
  pluginSessionStartContext,
  type CursorSurface,
  type PluginGuidanceInput,
} from './plugin-guidance.js';
import { getRuntimeShimPath, runtimeFileYieldsToCursorPlugin } from './installer.js';
import { isManagedBrainMcpEntry, PROJECT_HOOK_RUNTIME } from '../hooks/managed-hooks.js';
import { parseJsonc } from '../lib/managed.js';
import { ApiClient } from '../lib/api-client.js';
import { detectHostPlugin, isPluginHost, pluginRunsHook, type HostPluginLookup } from '../lib/host-plugins.js';
import { createDefaultCredentialStore, type StoredCredentials } from '../lib/credentials.js';

/** Hosts whose managed hooks include no SessionStart (Grok Build ignores its output), so retention runs on a throttle. */
const HOSTS_WITHOUT_SESSION_START_HOOK: ReadonlySet<string> = new Set(['grok-build']);

export const MAX_STDIN_BYTES = 1024 * 1024; // 1 MB
export const DEFAULT_EVENT_TIMEOUT_MS = 1000;
/**
 * SessionEnd only commits local state and may start background delivery (no
 * network), and Codex stops SessionEnd hooks after at most three seconds (the
 * managed `timeout: 3`; its default is one). With the runtime's
 * input headroom the whole-process deadline is 2.5 s, which leaves Node startup
 * inside that cap.
 */
export const SESSION_END_TIMEOUT_MS = 2000;
/**
 * Claude Code cancels SessionEnd hooks after one shared 1.5 s budget, and a
 * plugin's own `timeout` cannot raise it (code.claude.com/docs/en/hooks,
 * "SessionEnd"). Node startup and the input headroom come first, so the
 * dispatch, Git metadata included, gets 700 ms and the queue write still lands
 * before the host cancels the hook.
 */
export const CLAUDE_CODE_SESSION_END_TIMEOUT_MS = 700;
/** Dispatch time kept free after Git metadata for the local queue write. */
const CAPTURE_QUEUE_RESERVE_MS = 250;

export function isSessionEndEvent(event: string): boolean {
  return event === 'SessionEnd' || event === 'sessionEnd' || event === 'session_end';
}

/**
 * Dispatch budget for one hook event; the runtime process deadline adds input
 * headroom on top. Only SessionEnd depends on the host.
 */
export function hookDispatchTimeoutMs(event: string, host?: string): number {
  if (isSessionEndEvent(event)) return host === 'claude-code' ? CLAUDE_CODE_SESSION_END_TIMEOUT_MS : SESSION_END_TIMEOUT_MS;
  if (isSessionStartEvent(event)) return SESSION_START_TIMEOUT_MS;
  return DEFAULT_EVENT_TIMEOUT_MS;
}

/**
 * Longest a dispatch may run. Only a SessionStart token refresh moves the
 * deadline past `hookDispatchTimeoutMs`, and never past this cap.
 */
export function hookDispatchMaxTimeoutMs(event: string, host?: string): number {
  return isSessionStartEvent(event) ? SESSION_START_MAX_TIMEOUT_MS : hookDispatchTimeoutMs(event, host);
}

/**
 * Tools that change the one file their input names, as each host reports them.
 * Claude Code: its edit tools (`file_path`, or `notebook_path` for NotebookEdit).
 * Cursor: `Write`, which covers every edit tool, and `Delete` (`file_path`).
 * VS Code: the model-facing tool names (`filePath`), or Claude-style names from
 * its Claude-compatible hooks. Codex has none: `apply_patch` names its files only
 * in the patch text, as VS Code's does, and VS Code's
 * `multi_replace_string_in_file` names several. Anything else never counts,
 * whatever its input holds: Cursor's `Read`, `List` and `Grep` send `file_path`
 * too, and an MCP tool's effect is unknown.
 */
const FILE_EDIT_TOOL_NAMES = new Set([
  'Edit',
  'Write',
  'MultiEdit',
  'NotebookEdit',
  'Delete',
  'create_file',
  'replace_string_in_file',
  'insert_edit_into_file',
  'edit_notebook_file',
]);

/**
 * The edited file, relative to a root that stays put while the session's cwd moves
 * (a Grok Build prompt typed in a subfolder), so two README.md edits made from
 * different package folders stay two paths: the host's workspace root (Grok Build's
 * `sessionRoots`, Cursor's workspace folders) when it holds the cwd, otherwise the
 * project the cwd is in (`captureProjectRoot`), or the cwd itself once it no longer
 * resolves. `rootKey` names that root without storing it. Undefined when the file is
 * outside the root.
 */
function editedPathFromEvent(event: HookEvent): { path: string; rootKey?: string } | undefined {
  if (!event.toolName || !FILE_EDIT_TOOL_NAMES.has(event.toolName)) return undefined;
  if (!event.cwd || !event.toolInput || typeof event.toolInput !== 'object') return undefined;
  const input = event.toolInput as Record<string, unknown>;
  const candidate = [input.file_path, input.filePath, input.notebook_path, input.path].find(
    (value): value is string => typeof value === 'string' && value.trim().length > 0
  );
  if (!candidate) return undefined;
  const cwd = path.resolve(event.cwd);
  const holdsCwd = (root: string) => {
    const relative = path.relative(root, cwd);
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
  };
  let root = [...(event.sessionRoots ?? []), ...(event.workspaceRoots ?? [])].map((dir) => path.resolve(dir)).find(holdsCwd);
  if (!root) {
    try {
      // Spelled the way the cwd is (macOS `/var` rather than `/private/var`), as hosts spell tool paths.
      root = path.resolve(cwd, path.relative(fs.realpathSync(cwd), captureProjectRoot(cwd)));
    } catch {
      root = cwd;
    }
  }
  let realRoot: string | undefined;
  try {
    realRoot = fs.realpathSync(root);
  } catch {
    realRoot = undefined;
  }
  // A relative tool path is the cwd's.
  const absolute = path.resolve(cwd, candidate);
  const relative = filterRelativePaths([absolute], root)[0] ?? (realRoot ? filterRelativePaths([absolute], realRoot)[0] : undefined);
  if (relative === undefined) return undefined;
  return { path: relative, rootKey: realRoot ? crypto.createHash('sha256').update(realRoot).digest('hex') : undefined };
}

/**
 * Host and Brain tools that only read. Claude Code built-ins, plus the Brain
 * tools apps/mcp annotates `readOnlyHint` and `brain_digest_pending`, which
 * only claims digests for the proposals that follow.
 */
const READ_ONLY_TOOL_NAMES = new Set([
  'Read',
  'Glob',
  'Grep',
  'LS',
  'WebFetch',
  'WebSearch',
  'NotebookRead',
  'ListMcpResourcesTool',
  'ReadMcpResourceTool',
  'BashOutput',
  'brain_workspaces_list',
  'brain_workspace_overview',
  'brain_graph_read',
  'brain_node_read',
  'brain_file_read',
  'brain_proposal_review_status',
  'brain_node_search',
  'brain_context_handoff',
  'brain_tags_list',
  'brain_comment_list',
  'brain_workflow_due',
  'brain_skill_resolve',
  'brain_digest_pending',
]);
const READ_VERBS = new Set([
  'read', 'list', 'get', 'search', 'find', 'fetch', 'query', 'view', 'grep', 'glob', 'ls', 'overview',
  'show', 'describe', 'resolve', 'due', 'lookup', 'inspect', 'browse', 'preview', 'retrieve', 'count',
]);
const WRITE_VERBS = new Set([
  'create', 'update', 'delete', 'remove', 'write', 'edit', 'add', 'set', 'post', 'send', 'mark', 'apply', 'run',
  'save', 'publish', 'insert', 'move', 'rename', 'upload', 'reply', 'merge', 'close', 'archive', 'replace', 'put',
  'patch', 'push', 'commit', 'change', 'modify', 'append', 'upsert', 'clear', 'reset', 'sync', 'import', 'export',
  'copy', 'share', 'pin', 'star', 'subscribe', 'unsubscribe', 'invite', 'assign', 'approve', 'reject', 'submit',
  'schedule', 'cancel', 'start', 'stop', 'restart', 'deploy', 'execute', 'exec', 'trigger', 'install', 'uninstall',
  'enable', 'disable', 'toggle', 'record', 'complete', 'propose', 'remember', 'amend', 'revert', 'kill',
  'transfer', 'grant', 'revoke', 'lock', 'unlock', 'fork', 'clone',
]);
const VERB_CONJUNCTIONS = new Set(['and', 'or', 'then']);

/** Lowercase words of a tool name, split at separators and camelCase or acronym boundaries. */
function toolNameTokens(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/**
 * Whether a tool call only reads, so it does not make a session slice worth
 * capturing. Words, not substrings, decide (`update_spreadsheet` and
 * `mark_as_read` write; `Grep` and `get_file_contents` read). After the exact
 * list, the first verb in the name decides; a verb directly after it or joined
 * by and/or/then forms a compound with it (`search_replace`,
 * `find_and_replace`), and any write verb in the compound wins. A name with no
 * known verb is not read-only.
 */
export function isReadOnlyToolName(name: string): boolean {
  // `mcp__<server>__` (Claude Code, Codex) or Grok Build's `<server>__` prefix.
  const bare = name.replace(/^(?:mcp__.+?__|[A-Za-z0-9-]+__)/, '');
  if (READ_ONLY_TOOL_NAMES.has(bare)) return true;
  const tokens = toolNameTokens(bare);
  const isVerb = (token: string | undefined) => token !== undefined && (READ_VERBS.has(token) || WRITE_VERBS.has(token));
  let index = tokens.findIndex(isVerb);
  if (index < 0) return false;
  while (index < tokens.length) {
    if (WRITE_VERBS.has(tokens[index]!)) return false;
    const next = VERB_CONJUNCTIONS.has(tokens[index + 1] ?? '') ? index + 2 : index + 1;
    if (!isVerb(tokens[next])) break;
    index = next;
  }
  return true;
}

/**
 * A path-free failure class for diagnostics: a Node error code (`ENOENT`), the
 * deadline, or the error's class name. Messages can name absolute project
 * paths and stay out of the log.
 */
function dispatchFailureClass(error: unknown, timedOut: boolean): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(code)) return code;
  if (timedOut) return 'timeout';
  if (error instanceof Error && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(error.name)) return error.name;
  return 'unknown';
}

/**
 * Whether a hook `init` wrote should stand aside for the host's BrainMCP
 * plugin: only when the host will run the plugin's own hook for this event.
 * No plugin ships the Stop nudge, Codex skips plugin hooks the user has not
 * trusted ("Continue without trusting"), and a Cursor plugin counts only as a
 * local install whose hooks file defines this event (`detectCursorPlugin`;
 * through 0.1.50 it ships none). A plugin's own hooks (`fromPlugin`) never
 * yield. Reading host plugin state is a few small local files, and any read
 * failure keeps the managed hook running.
 */
export function managedHookYieldsToPlugin(
  event: Pick<HookEvent, 'client' | 'event' | 'fromPlugin' | 'cwd' | 'workspaceRoots'>,
  lookup?: Pick<HostPluginLookup, 'home' | 'env'>
): boolean {
  const host = event.client;
  if (event.fromPlugin || !isPluginHost(host)) return false;
  const roots = event.workspaceRoots?.length ? event.workspaceRoots : [event.cwd];
  try {
    // Any enabled install that runs this event, so two installs (the hookless OpenAI
    // directory package and the hooked plugin) give the same answer in either order.
    return roots.some((root) =>
      detectHostPlugin(host, { ...lookup, root }).installs.some((install) => pluginRunsHook(host, install, event.event)));
  } catch {
    return false;
  }
}

/** Hooks file text as JSON, or undefined when it is missing or unreadable. */
function readHooksFile(file: string): unknown {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  try {
    return parseJsonc(text);
  } catch {
    return undefined;
  }
}

/**
 * The runtime file a Cursor hook `init` wrote starts (`buildHookCommand`): the
 * path in a user hook's command (bare or single-quoted, double-quoted on
 * Windows), or, for a project hook, the shim `PROJECT_HOOK_RUNTIME` finds by
 * `getBrainHome`'s rule. Undefined when the command names neither.
 */
function managedHookRuntimeFile(command: string, brainHome: string): string | undefined {
  if (command.includes(PROJECT_HOOK_RUNTIME)) return getRuntimeShimPath(brainHome);
  const match = /^node\s+(?:'((?:[^']|'\\'')*)'|"([^"]*)"|(\S+))\s/.exec(command.trim());
  return match?.[1]?.replace(/'\\''/g, "'") ?? match?.[2] ?? match?.[3];
}

/**
 * Whether a Cursor hooks file holds `init`'s hook for `event` that will run:
 * its runtime file exists and, when a local plugin takes the event
 * (`initYieldsToLocalPlugin`), that runtime is too old to stand aside for it
 * (`runtimeFileYieldsToCursorPlugin`).
 */
function managedCursorHookRuns(hooksJson: unknown, event: string, brainHome: string, initYieldsToLocalPlugin: boolean): boolean {
  const hooks = hooksJson && typeof hooksJson === 'object' ? (hooksJson as { hooks?: unknown }).hooks : undefined;
  const entries = hooks && typeof hooks === 'object' ? (hooks as Record<string, unknown>)[event] : undefined;
  if (!Array.isArray(entries)) return false;
  return entries.some((entry: unknown) => {
    if (!isManagedBrainMcpEntry(entry)) return false;
    const command = (entry as { command?: unknown }).command;
    const file = typeof command === 'string' ? managedHookRuntimeFile(command, brainHome) : undefined;
    if (file === undefined || !fs.existsSync(file)) return false;
    return !initYieldsToLocalPlugin || !runtimeFileYieldsToCursorPlugin(file);
  });
}

/**
 * Whether a Cursor plugin's own hook should stand aside for the hook `init`
 * wrote for the same event (owner decision 2026-11-30, `PLG-720` option B).
 * Nothing on disk says whether a Cursor Marketplace install is enabled (spike
 * S1), so `init`'s hooks cannot yield to one. The hooks files can be read, so
 * the plugin yields instead: when `~/.cursor/hooks.json` or a workspace root's
 * `.cursor/hooks.json` holds `init`'s hook for this event, the runtime file
 * that hook starts exists (a teammate's committed project hook answers `{}`
 * without it), and `init`'s hook will not itself stand aside for a detected
 * local plugin (`managedHookYieldsToPlugin`), either because no local plugin
 * takes the event or because that runtime predates the yield (no
 * `CURSOR_PLUGIN_YIELD_CAPABILITY` in its shim, as through 0.1.50). Exactly one
 * Brain hook then runs per event, and uninstalling either side leaves the other
 * running. If a local and a marketplace Brain plugin both ship the hook, both
 * run. Any read failure keeps the plugin's hook running.
 */
export function pluginHookYieldsToManaged(
  event: Pick<HookEvent, 'client' | 'event' | 'fromPlugin' | 'cwd' | 'workspaceRoots'>,
  input: { lookup?: Pick<HostPluginLookup, 'home' | 'env'>; brainHome?: string } = {},
): boolean {
  if (!event.fromPlugin || event.client !== 'cursor') return false;
  try {
    const initYieldsToLocalPlugin = managedHookYieldsToPlugin({ ...event, fromPlugin: false }, input.lookup);
    const brainHome = input.brainHome ?? getBrainHome();
    const roots = event.workspaceRoots?.length ? event.workspaceRoots : event.cwd ? [event.cwd] : [];
    const files = [
      path.join(input.lookup?.home ?? os.homedir(), '.cursor', 'hooks.json'),
      ...roots.map((root) => path.join(root, '.cursor', 'hooks.json')),
    ];
    return files.some((file) => managedCursorHookRuns(readHooksFile(file), event.event, brainHome, initYieldsToLocalPlugin));
  } catch {
    return false;
  }
}

export interface HookDispatchResult {
  handled: boolean;
  emptyFallback: boolean;
  outputPayload?: Record<string, unknown>;
  error?: string;
}

/**
 * Strict bounded stdin reader with length check.
 */
export async function readBoundedStdin(
  stream: NodeJS.ReadableStream = process.stdin,
  maxBytes = MAX_STDIN_BYTES,
  signal?: AbortSignal
): Promise<string> {
  return new Promise((resolve, reject) => {
    let totalBytes = 0;
    const chunks: Buffer[] = [];
    let settled = false;
    const cleanup = () => {
      stream.removeListener('data', data);
      stream.removeListener('end', end);
      stream.removeListener('error', fail);
      signal?.removeEventListener('abort', abort);
      stream.pause();
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const abort = () => fail(new Error('Hook input timed out'));
    const data = (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        fail(new Error(`Input exceeded maximum size limit of ${maxBytes} bytes`));
        return;
      }
      chunks.push(buf);
    };

    const end = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    stream.on('data', data);
    stream.on('end', end);
    stream.on('error', fail);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}

/**
 * Mark the host session once one of its events runs under a root its captures may not cover: a
 * project that opts out of capture (always: an opt-out is a promise, even before capture is turned
 * on), or, while capture is on, one bound to another workspace than the capture's. Before capture
 * is configured there is no capture workspace to conflict with, so a bound project is not marked.
 * Every such event refreshes the mark, so it ages out with the session rather than from its first
 * write.
 */
function noteBlockedRootForHostSession(
  hostSessionKey: string | undefined,
  roots: readonly string[],
  policies: readonly ProjectCaptureRestrictions[],
  prefs: PreferencesRecord | null,
  brainHome: string | undefined,
): void {
  if (!hostSessionKey) return;
  const optedOut = policies.some((policy) => policy.captureDisabled);
  const boundElsewhere = captureConsentActive(prefs) && Boolean(prefs?.enabledWorkspaceId)
    && projectBindingBlocksCapture(roots, prefs?.enabledWorkspaceId);
  if (!optedOut && !boundElsewhere) return;
  try {
    markHostSessionBlockedRoot(hostSessionKey, brainHome);
  } catch {
    // Unwritable state also stops a capture from queueing anything.
  }
}

function hostSessionMayCarryBlockedTurns(hostSessionKey: string | undefined, brainHome?: string): boolean {
  if (!hostSessionKey) return false;
  try {
    return hostSessionHasBlockedRoot(hostSessionKey, brainHome);
  } catch {
    return true;
  }
}

function withheldTranscriptSummary(event: HookEvent, baseDir?: string): undefined {
  logRuntimeEvent(
    'info',
    'capture_transcript_summary_unavailable',
    { event: event.event, client: event.client, reason: 'blocked_root_in_session' },
    baseDir
  );
  return undefined;
}

/**
 * The closing replies of the latest turns in the host's transcript, or
 * undefined. Logs only why it found none (a content-free class).
 */
function hostTranscriptSummary(event: HookEvent, baseDir?: string): string | undefined {
  let result: ReturnType<typeof readTranscriptSummary>;
  try {
    result = readTranscriptSummary(event.transcriptPath);
  } catch {
    result = { failure: 'read_error' };
  }
  if ('summary' in result) return result.summary;
  logRuntimeEvent(
    'info',
    'capture_transcript_summary_unavailable',
    { event: event.event, client: event.client, reason: result.failure },
    baseDir
  );
  return undefined;
}

/** Where a plugin's SessionStart looks for guidance the session already has. */
export interface PluginGuidanceOptions {
  lookup?: Pick<HostPluginLookup, 'home' | 'env'>;
  /** Cursor only: which app ran the hook (`cursorSurface`). */
  cursorSurface?: CursorSurface;
  /** Cursor only: the running plugin's folder (`CURSOR_PLUGIN_ROOT`). */
  cursorPluginRoot?: string;
}

function pluginGuidanceInput(event: HookEvent, guidance: PluginGuidanceOptions): PluginGuidanceInput {
  const roots = event.workspaceRoots?.length ? event.workspaceRoots : event.cwd ? [event.cwd] : [];
  return { host: event.client, roots, ...guidance };
}

/** A plugin's SessionStart also carries the always-on guidance it cannot install as a file. */
function pluginContext(event: HookEvent, context: string, guidance: PluginGuidanceOptions = {}): string {
  return pluginSessionStartContext(context, pluginGuidanceInput(event, guidance));
}

/**
 * Output for a plugin hook standing aside for `init`'s (`pluginHookYieldsToManaged`):
 * nothing, except the compact guidance on a SessionStart where no rule supplies it.
 */
function pluginYieldOutput(event: HookEvent, guidance: PluginGuidanceOptions): Record<string, unknown> {
  if (!isSessionStartEvent(event.event)) return {};
  const text = pluginGuidanceOnlyContext(pluginGuidanceInput(event, guidance));
  return text ? hostOutput(event, text) : {};
}

/**
 * Output for a plugin SessionStart whose dispatch failed or ran out of time (a
 * slow API, token endpoint, or OS keychain). The plugin has no other way to
 * deliver its always-on guidance, which is local text, so the hook still sends
 * it, with a note that companion orientation did not finish. A Cursor plugin
 * hook that stands aside for `init`'s sends no such note: `init`'s hook orients.
 */
export function pluginSessionStartFailureOutput(
  event: HookEvent,
  failureClass: string,
  guidance: PluginGuidanceOptions = {},
  brainHome?: string,
): Record<string, unknown> {
  try {
    if (pluginHookYieldsToManaged(event, { lookup: guidance.lookup, brainHome })) return pluginYieldOutput(event, guidance);
    return hostOutput(event, pluginContext(event, companionOrientationFailedMessage([failureClass]), guidance));
  } catch {
    return {};
  }
}

function hostOutput(event: HookEvent, additionalContext?: string): Record<string, unknown> {
  try {
    return emitHostOutput(event.client, event, additionalContext) as Record<string, unknown>;
  } catch {
    return {};
  }
}

async function loadRuntimeClient(options?: {
  baseDir?: string;
  apiClient?: ApiClient;
  credentials?: StoredCredentials | null;
}): Promise<{ apiClient: ApiClient | null; creds: StoredCredentials | null }> {
  if (options?.apiClient) {
    return {
      apiClient: options.apiClient,
      creds: options.credentials === undefined ? await options.apiClient.getEffectiveCredentials() : options.credentials,
    };
  }
  try {
    const { store } = await createDefaultCredentialStore({
      baseDir: options?.baseDir,
      warn: () => undefined,
    });
    const apiClient = new ApiClient({ store });
    return { apiClient, creds: await apiClient.getEffectiveCredentials() };
  } catch {
    return { apiClient: null, creds: null };
  }
}

/**
 * Dispatches a normalized HookEvent under deadline/abort control (AHI-053).
 * Always fails open with empty success on error or timeout.
 *
 * Stop/SessionStop never queues or flushes digests (AHI-D03).
 * Capture queue writes require user-local consent (AHI-D01) and are further
 * restrictable by project `.brainmcp.json` (AHI-D02).
 */
export async function dispatchHookEvent(
  event: HookEvent,
  options?: {
    baseDir?: string;
    timeoutMs?: number;
    /**
     * Cap for a deadline a SessionStart token refresh extends. Defaults to
     * `hookDispatchMaxTimeoutMs`, or to `timeoutMs` when that is given.
     */
    maxTimeoutMs?: number;
    signal?: AbortSignal;
    apiClient?: ApiClient;
    credentials?: StoredCredentials | null;
    /**
     * Starts detached delivery of queued automatic digests (the runtime entry
     * passes `startBackgroundCaptureFlush`). Without it, hooks only queue.
     */
    startBackgroundFlush?: (options: { baseDir?: string }) => Promise<boolean>;
    /** Sign-in command shown when companion orientation needs a login; defaults to `DEFAULT_COMPANION_LOGIN_COMMAND`. */
    loginCommand?: string;
    /** Where host plugin state is read from; tests point it at a fixture home. */
    pluginLookup?: Pick<HostPluginLookup, 'home' | 'env'>;
    /** Cursor only: which app ran the hook, which decides whether a plugin SessionStart sends guidance. */
    cursorSurface?: CursorSurface;
    /** Cursor only: the running plugin's folder, whose rule the IDE loads (`CURSOR_PLUGIN_ROOT`). */
    cursorPluginRoot?: string;
  }
): Promise<HookDispatchResult> {
  const guidance: PluginGuidanceOptions = {
    lookup: options?.pluginLookup,
    cursorSurface: options?.cursorSurface,
    cursorPluginRoot: options?.cursorPluginRoot,
  };
  const timeoutMs = options?.timeoutMs ?? hookDispatchTimeoutMs(event.event, event.client);
  const maxTimeoutMs = Math.max(timeoutMs, options?.maxTimeoutMs
    ?? (options?.timeoutMs === undefined ? hookDispatchMaxTimeoutMs(event.event, event.client) : timeoutMs));

  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  options?.signal?.addEventListener('abort', onExternalAbort, { once: true });
  if (options?.signal?.aborted) controller.abort();
  const startedAt = Date.now();
  let deadlineAt = startedAt + timeoutMs;
  let timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  // Orientation calls this before a token refresh so the refresh and its
  // requests share the longer budget; the abort timer moves with the deadline,
  // up to the cap.
  const extendDeadline = (requested: number): number => {
    const next = Math.min(requested, startedAt + maxTimeoutMs);
    if (next > deadlineAt && !controller.signal.aborted) {
      deadlineAt = next;
      clearTimeout(timeoutId);
      timeoutId = setTimeout(() => controller.abort(), next - Date.now());
    }
    return deadlineAt;
  };
  // Keep credential lookup rooted at the Brain home; the pinned account
  // directory below is only for this event's local state.
  const credentialOptions = options;

  try {
    // A Cursor plugin's hook stands aside where `init`'s hook for the same event
    // runs, since `init` cannot see a marketplace install. `init`'s hook orients
    // and captures; the plugin adds only guidance no rule supplies.
    if (pluginHookYieldsToManaged(event, { lookup: options?.pluginLookup, brainHome: credentialOptions?.baseDir })) {
      logRuntimeEvent('info', 'plugin_hook_yielded_to_init', { host: event.client, event: event.event }, credentialOptions?.baseDir);
      return { handled: true, emptyFallback: false, outputPayload: pluginYieldOutput(event, guidance) };
    }
    // An enabled BrainMCP plugin ships these same hooks. A hook that `init`
    // wrote then does nothing, so the plugin's copy runs alone. A nudge-ledger
    // hook decides below, once the capture policy is known.
    const yieldsToPlugin = managedHookYieldsToPlugin(event, options?.pluginLookup);
    // The host session itself, whatever roots its events carry: its transcript spans all of them.
    const hostSessionKey = event.sessionKey && event.sessionKey !== 'default_session'
      ? crypto.createHash('sha256').update(JSON.stringify(['host-session', event.client, event.sessionKey])).digest('hex')
      : undefined;
    if (yieldsToPlugin && !event.nudgeLedger) {
      // Cursor only: the counterpart of `plugin_hook_yielded_to_init`, so the log shows which Brain hook ran
      // there (row D7). Claude Code and Codex users with both setups would get a line per event for nothing.
      if (event.client === 'cursor') {
        logRuntimeEvent('info', 'managed_hook_yielded_to_plugin', { host: event.client, event: event.event }, credentialOptions?.baseDir);
      }
      // The plugin's hook may not run for this root (its plugin is not loaded where the host
      // started), so the blocked-root mark cannot wait for it.
      try {
        const stateDir = resolveStateDir(options?.baseDir);
        const yieldRoots = event.workspaceRoots?.length ? event.workspaceRoots : event.cwd ? [event.cwd] : [];
        noteBlockedRootForHostSession(hostSessionKey, yieldRoots, yieldRoots.map(readProjectCaptureRestrictions),
          readPreferences(stateDir), credentialOptions?.baseDir);
      } catch {
        // Unreadable state stops capture from queueing anything too.
      }
      return { handled: true, emptyFallback: false, outputPayload: {} };
    }

    // Never persist host IDs or share ledgers across hosts/projects. A missing
    // session ID permits orientation only, never a shared fallback ledger.
    if ((!event.sessionKey || event.sessionKey === 'default_session') && !isSessionStartEvent(event.event)) {
      return { handled: false, emptyFallback: true, outputPayload: {} };
    }
    const ledgerRoots = event.sessionRoots?.length ? event.sessionRoots : event.workspaceRoots;
    event = { ...event, sessionKey: crypto.createHash('sha256').update(JSON.stringify([
      event.client, event.sessionKey, ledgerRoots?.length ? [...ledgerRoots].sort() : [event.cwd ?? ''],
    ])).digest('hex') };
    const stateDir = resolveStateDir(options?.baseDir);
    options = { ...options, baseDir: stateDir };
    if (controller.signal.aborted) {
      throw new Error('Hook dispatch timed out');
    }

    const prefs = readPreferences(options?.baseDir);
    const maxPacket = event.fromPlugin && !pluginGuidanceAlreadyLoaded(pluginGuidanceInput(event, guidance))
      ? PLUGIN_ORIENT_CONTEXT_MAX_CHARS : INIT_ORIENT_CONTEXT_MAX_CHARS;
    const sessionStart = isSessionStartEvent(event.event);
    const sessionOrientation = async (apiClient: ApiClient | null, creds: StoredCredentials | null) => {
      const context = apiClient
        ? await safeSessionStartOrientation({ apiClient, creds, signal: controller.signal, deadlineAt, extendDeadline,
            baseDir: credentialOptions?.baseDir, cwd: event.cwd, host: event.client, workspaceRoots: event.workspaceRoots,
            loginCommand: options?.loginCommand, maxContextBytes: maxPacket,
            renderCurrentRules: prefs?.ruleMatchingEnabled && event.source === 'compact'
              ? (etag, authorizationId) => evaluateLocalRuleMatch(event, { stateDir, maxBytes: maxPacket - 900,
                  confirmedCatalog: { etag, authorizationId } }).catch(() => undefined)
              : undefined })
        : loginOrientationMessage(options?.loginCommand);
      return event.fromPlugin ? pluginContext(event, context, guidance) : context;
    };
    const roots = event.workspaceRoots?.length ? event.workspaceRoots : event.cwd ? [event.cwd] : [];
    const policies = roots.map(readProjectCaptureRestrictions);
    const projectPolicy = {
      captureDisabled: process.env[UNATTENDED_RUN_ENV] === '1' || policies.some((policy) => policy.captureDisabled) || projectBindingBlocksCapture(roots, prefs?.enabledWorkspaceId),
      promptsDisabled: policies.some((policy) => policy.promptsDisabled),
    };
    // Marks live in the Brain home (credentialOptions.baseDir), across accounts.
    noteBlockedRootForHostSession(hostSessionKey, roots, policies, prefs, credentialOptions?.baseDir);
    // Consent to an earlier capture policy pauses capture (doctor says how to re-consent).
    const captureRuntimeEnabled = Boolean(
      captureConsentActive(prefs) && !projectPolicy.captureDisabled
    );
    // Only the hook that can emit a match may record it as delivered.
    if (yieldsToPlugin && captureRuntimeEnabled) {
      return { handled: true, emptyFallback: false, outputPayload: {} };
    }
    const matchingContext = prefs?.ruleMatchingEnabled && !sessionStart
      ? await evaluateLocalRuleMatch(event, { stateDir }).catch(() => undefined)
      : undefined;
    // Tool matching never adds a tool or path to the capture ledger. A retry
    // still follows the existing consented queue path.
    if (event.event === 'PreToolUse') {
      if (captureRuntimeEnabled && options.startBackgroundFlush && hasEligibleAutomaticDelivery(options.baseDir)) {
        await options.startBackgroundFlush({ baseDir: options.baseDir }).catch(() => false);
      }
      return { handled: true, emptyFallback: false, outputPayload: hostOutput(event, matchingContext) };
    }
    // Content needs the complete capture policy: a project opt-out stops prompt
    // text too, so a nudge ledger recorded under it stays content-free and a
    // later re-enable in the same session cannot send what was typed meanwhile.
    const persistPrompts = Boolean(
      captureRuntimeEnabled &&
        prefs?.consent?.includePrompts &&
        !projectPolicy.promptsDisabled
    );

    // Stop is a hard zero-persistence and zero-egress boundary. StopNudge is a
    // separate, explicitly installed command and only reads bounded local state.
    if (event.event !== 'StopNudge' && isStopEvent(event.event, event.stopHookActive)) {
      logRuntimeEvent(
        'info',
        'hook_stop_ignored',
        { event: event.event, sessionKey: event.sessionKey, client: event.client },
        options?.baseDir
      );
      return {
        handled: true,
        emptyFallback: false,
        outputPayload: hostOutput(event),
      };
    }

    // Every SessionStart, capture on or off (so before the dormant-hook return below): what was stored before `capture disable` or an opted-out
    // root still ages out. options.baseDir is the account state directory by now; backups live in the
    // brain home.
    // Grok Build registers no SessionStart hook, so its events prune on a 12-hour throttle instead.
    if (isSessionStartEvent(event.event) || (HOSTS_WITHOUT_SESSION_START_HOOK.has(event.client) && claimThrottledPrune(options.baseDir))) {
      pruneLocalState({ baseDir: options.baseDir, brainHome: credentialOptions?.baseDir ?? getBrainHome() });
    }

    // Init installs dormant lifecycle boundaries so a later capture opt-in can
    // work without rewriting every host config. Until then they persist no
    // prompt, tool, path, summary, or session ledger data. The nudge ledger is
    // separately tagged in the managed command and never enables capture.
    if (
      !isSessionStartEvent(event.event) &&
      !captureRuntimeEnabled &&
      !event.nudgeLedger &&
      event.event !== 'StopNudge'
    ) {
      return {
        handled: true,
        emptyFallback: false,
        outputPayload: hostOutput(event, matchingContext),
      };
    }


    // Orientation-only SessionStart must not create a session ledger before
    // capture consent. It may read or refresh the authorization-scoped orient
    // cache, but it stores no session, prompt, tool, path, or summary record.
    if (sessionStart && !captureRuntimeEnabled && !event.nudgeLedger) {
      const { apiClient, creds } = await withRequestDeadline(timeoutMs, controller.signal, () => loadRuntimeClient(credentialOptions));
      const additionalContext = await sessionOrientation(apiClient, creds);
      if (controller.signal.aborted) throw new Error('Hook dispatch timed out');
      return {
        handled: true,
        emptyFallback: false,
        outputPayload: hostOutput(event, additionalContext),
      };
    }

    const isMeaningful = Boolean(
      event.prompt ||
        event.assistantText ||
        event.event === 'UserPrompt' ||
        event.event === 'prompt' ||
        (event.toolName && !isReadOnlyToolName(event.toolName))
    );

    // Claude Code and Codex hooks carry no assistant text, so at a capture
    // boundary the host's own transcript supplies the turns' closing replies.
    // Once this host session has worked under an opted-out or differently bound root, its
    // transcript may hold turns from there, so none of it travels with this root's capture.
    const transcriptSummary = captureRuntimeEnabled && captureTriggerForEvent(event.event) && event.transcriptPath
      ? (hostSessionMayCarryBlockedTurns(hostSessionKey, credentialOptions?.baseDir)
        ? withheldTranscriptSummary(event, options.baseDir)
        : hostTranscriptSummary(event, options.baseDir))
      : undefined;

    const editedPath = captureRuntimeEnabled ? editedPathFromEvent(event) : undefined;
    const ledger = await recordSessionEvent({
      sessionKey: event.sessionKey,
      baseDir: options?.baseDir,
      isMeaningful,
      editedPath: editedPath?.path,
      editedPathRootKey: editedPath?.rootKey,
      prompt: persistPrompts ? event.prompt : undefined,
      assistantSummary: captureRuntimeEnabled ? event.assistantText ?? transcriptSummary : undefined,
      model: captureRuntimeEnabled ? event.model : undefined,
      persistPrompts,
      captureRevision: captureRuntimeEnabled ? prefs?.consent.revision ?? 0 : undefined,
      workspaceId: captureRuntimeEnabled ? prefs?.enabledWorkspaceId : undefined,
      contentRoots: captureRuntimeEnabled ? roots : undefined,
      captureBoundary: captureRuntimeEnabled && Boolean(captureTriggerForEvent(event.event)),
      // A deleted cwd yields no key, so the ledger keeps the one it recorded
      // while the directory existed.
      projectKey: event.cwd ? tryCaptureProjectKey(event.cwd) : undefined,
      toolResult: event.toolName
        ? {
            toolName: event.toolName,
            result: event.toolResult,
          }
        : undefined,
    }).catch((error: unknown) => {
      // SessionStart orientation needs no ledger: a busy session lock or a
      // failed write must not cost the agent its Brain context.
      if (!isSessionStartEvent(event.event)) throw error;
      logRuntimeEvent(
        'warn',
        'session_ledger_write_failed',
        {
          event: event.event,
          sessionKey: event.sessionKey,
          error: dispatchFailureClass(error, controller.signal.aborted),
        },
        options?.baseDir
      );
      return null;
    });

    if (controller.signal.aborted) {
      throw new Error('Hook dispatch timed out');
    }

    if (event.event === 'StopNudge' && ledger) {
      const lastMeaningful = ledger.lastMeaningfulSequence ?? 0;
      const alreadyHandledThrough = Math.max(
        ledger.lastSuccessfulWriteBackSequence ?? 0,
        ledger.lastNudgedSequence ?? 0
      );
      if (!event.stopHookActive && lastMeaningful > alreadyHandledThrough) {
        await markSessionNudged({
          sessionKey: event.sessionKey,
          nudgedThroughSequence: lastMeaningful,
          baseDir: options?.baseDir,
        });
        return {
          handled: true,
          emptyFallback: false,
          outputPayload: hostOutput(
            event,
            'Before finishing, consider whether this work produced genuinely new durable project knowledge. If so, use brain_remember, brain_amend, or brain_change_propose; otherwise continue without writing.'
          ),
        };
      }
      return { handled: true, emptyFallback: false, outputPayload: {} };
    }

    // Defensive invariant for any future stop alias added after the early gate.
    if (isStopEvent(event.event, event.stopHookActive)) {
      logRuntimeEvent(
        'info',
        'hook_stop_ignored',
        {
          event: event.event,
          sessionKey: event.sessionKey,
          client: event.client,
        },
        options?.baseDir
      );
      return {
        handled: true,
        emptyFallback: false,
        outputPayload: hostOutput(event),
      };
    }

    const trigger: CaptureTrigger | null = captureTriggerForEvent(event.event);
    const hasUncapturedMeaningfulSlice =
      ledger !== null && (ledger.lastMeaningfulSequence ?? 0) > (ledger.lastCapturedSequence ?? 0);
    const willAttemptCapture = Boolean(
      trigger &&
      isCaptureEligible(event.event, prefs, projectPolicy) &&
      hasUncapturedMeaningfulSlice
    );
    const allowAutomatic = captureConsentActive(prefs) && !projectPolicy.captureDisabled;
    // Avoid spawning OS keychain/vault subprocesses on every PostToolUse / UserPromptSubmit
    // when neither orientation, capture enqueue, nor a due queued digest needs credentials.
    const needsCredentials =
      isSessionStartEvent(event.event) ||
      willAttemptCapture ||
      (allowAutomatic && Boolean(options?.startBackgroundFlush) && hasEligibleAutomaticDelivery(options?.baseDir));
    const { apiClient, creds } = needsCredentials
      ? await withRequestDeadline(timeoutMs, controller.signal, () => loadRuntimeClient(credentialOptions))
      : { apiClient: null, creds: null };

    let additionalContext: string | undefined;
    if (sessionStart) {
      additionalContext = await sessionOrientation(apiClient, creds);
    } else if (isUserPromptEvent(event.event)) {
      // AHI-D18: never transmit prompt text as an /orient query.
      additionalContext = matchingContext;
    }

    if (controller.signal.aborted) {
      throw new Error('Hook dispatch timed out');
    }

    if (willAttemptCapture && trigger && ledger) {
      const workspaceId = resolveCaptureWorkspaceId(prefs);
      // The slice may hold content recorded under other roots of this ledger (a
      // Grok Build prompt typed in a subfolder): each one's policy decides too,
      // here and on every send of the queue item that records them.
      const projectRoots = ledger.contentRootsOverflow ? undefined : queueProjectRoots([...(ledger.contentRoots ?? []), ...roots]);
      const contentPolicies = (projectRoots ?? []).map(readProjectCaptureRestrictions);
      if (!workspaceId) {
        logRuntimeEvent(
          'warn',
          'capture_workspace_unresolved',
          {
            event: event.event,
            sessionKey: event.sessionKey,
          },
          options?.baseDir
        );
      } else if (!projectRoots) {
        // Every root's policy is rechecked at send time, so a root the queue
        // item cannot record must not be captured at all. Content from more roots
        // than that is set aside, so the rest of the session can still be captured.
        const setAside = ledger.contentRootsOverflow
          ? await setAsideUncapturableSlice({ sessionKey: event.sessionKey, baseDir: options?.baseDir }).catch(() => false)
          : false;
        logRuntimeEvent(
          'warn',
          'capture_project_roots_unrecordable',
          { event: event.event, sessionKey: event.sessionKey, roots: roots.length, contentRoots: ledger.contentRootsOverflow ? 'overflow' : ledger.contentRoots?.length ?? 0, setAside },
          options?.baseDir
        );
      } else if (contentPolicies.some((policy) => policy.captureDisabled) || projectBindingBlocksCapture(projectRoots, workspaceId)) {
        // A root this ledger recorded content under has since opted out or bound another
        // workspace. That content can never be sent here, so the slice is set aside and the
        // session's later activity in other folders can still be captured.
        const contentRestricted = (contentRoots: readonly string[]) =>
          contentRoots.some((root) => readProjectCaptureRestrictions(root).captureDisabled) || projectBindingBlocksCapture(contentRoots, workspaceId);
        const setAside = ledger.contentRoots?.length && contentRestricted(ledger.contentRoots)
          ? await setAsideUncapturableSlice({ sessionKey: event.sessionKey, baseDir: options?.baseDir, restricted: contentRestricted }).catch(() => false)
          : false;
        logRuntimeEvent(
          'info',
          'capture_content_root_restricted',
          { event: event.event, sessionKey: event.sessionKey, setAside },
          options?.baseDir
        );
      } else if (!canEnqueueCapture(options?.baseDir)) {
        logRuntimeEvent(
          'warn',
          'capture_queue_capped',
          { event: event.event, sessionKey: event.sessionKey },
          options?.baseDir
        );
      } else {
        if (
          creds?.authType !== 'oauth' ||
          !creds.authorizationId ||
          !creds.scopes?.includes('digests:write') ||
          !creds.workspaces?.includes(workspaceId)
        ) {
          logRuntimeEvent(
            'warn',
            'capture_authorization_unresolved',
            { event: event.event, sessionKey: event.sessionKey },
            options?.baseDir
          );
        } else {
        // A host with a transcript summarizes each slice from it; when that read
        // fails, the ledger's summary belongs to an earlier slice and is not resent.
        // Without a transcript, the ledger's summary counts only when it is newer
        // than the last capture, and so do its prompts: a slice of tool activity
        // alone is not sent again on text an earlier digest already carried.
        const fresh = ledgerTextSinceCapture(ledger);
        const summary = event.transcriptPath ? transcriptSummary : fresh.summary ? ledger.assistantSummary : undefined;
        const promptRoots = capturePromptRoots(ledger, roots);
        const includePrompts = Boolean(prefs?.consent?.includePrompts && !projectPolicy.promptsDisabled &&
          !promptRoots.some((root) => readProjectCaptureRestrictions(root).promptsDisabled));
        if (!summary?.trim() && !(includePrompts && fresh.prompts)) {
          // Paths and Git counts alone hold nothing to process, and such digests
          // filled the workspace's pending-digest cap (2026-10-15). The slice
          // stays uncaptured, so a later boundary can still send it.
          logRuntimeEvent(
            'info',
            'capture_skipped_no_summary',
            { event: event.event, sessionKey: event.sessionKey, client: event.client },
            options?.baseDir
          );
        } else {
        const payload = buildDigestPayload({
          trigger,
          workspaceId,
          host: event.client,
          model: event.model ?? ledger.model,
          summary,
          paths: ledger.editedPaths,
          gitMetadata: collectGitMetadata(event.cwd ?? event.workspaceRoots?.[0], {
            trigger,
            deadlineAt: deadlineAt - CAPTURE_QUEUE_RESERVE_MS,
            baseDir: options?.baseDir,
          }),
          prompts: ledger.prompts,
          includePrompts,
        });
        const queued = await queueSessionCapture({
          sessionKey: event.sessionKey,
          capturedThroughSequence: ledger.lastMeaningfulSequence ?? ledger.eventSequence,
          contentThroughSequence: ledger.eventSequence,
          baseDir: options?.baseDir,
          item: {
            digestId: payload.clientDigestId,
            workspaceId,
            captureTrigger: trigger,
            policyVersion: prefs?.consent?.policyVersion ?? CAPTURE_POLICY_VERSION,
            digestText: serializeDigestPayload(payload),
            authorizationId: creds.authorizationId,
            consentRevision: prefs?.consent?.revision ?? 0,
            projectRoots,
            contentRootsComplete: true,
            promptRoots: payload.prompts?.length ? promptRoots : undefined,
          },
        });

        // Log the slice's derived queue ID, and only when this slice has an item.
        // A slice another hook already reserved needs no entry.
        if (queued.kind === 'queued' || queued.kind === 'existing') {
          logRuntimeEvent(
            'info',
            'capture_queued',
            {
              sessionKey: event.sessionKey,
              digestId: queued.item.digestId,
              trigger,
              ...(queued.kind === 'existing' ? { existing: true } : {}),
            },
            options?.baseDir
          );
        } else if (queued.kind === 'queue_full') {
          logRuntimeEvent('warn', 'capture_queue_capped', { event: event.event, sessionKey: event.sessionKey }, options?.baseDir);
        }
        }
        }
      }
    }

    const canFlush =
      Boolean(apiClient) &&
      creds?.authType === 'oauth' &&
      Boolean(creds.accessToken) &&
      Boolean(creds.authorizationId) &&
      Array.isArray(creds.scopes) &&
      creds.scopes.includes('digests:write');

    // A digest POST does not fit a hook's budget, so hooks never send: they
    // start a detached process that delivers after this hook returns.
    if (canFlush && allowAutomatic && options?.startBackgroundFlush && !controller.signal.aborted) {
      await options.startBackgroundFlush({ baseDir: options.baseDir }).catch((error: unknown) => {
        logRuntimeEvent(
          'warn',
          'capture_background_flush_start_failed',
          { event: event.event, error: dispatchFailureClass(error, controller.signal.aborted) },
          options?.baseDir
        );
        return false;
      });
    }

    logRuntimeEvent(
      'info',
      'hook_event_processed',
      {
        event: event.event,
        sessionKey: event.sessionKey,
        client: event.client,
      },
      options?.baseDir
    );

    return {
      handled: true,
      emptyFallback: false,
      outputPayload: hostOutput(event, additionalContext),
    };
  } catch (err) {
    const failureClass = dispatchFailureClass(err, controller.signal.aborted);
    logRuntimeEvent(
      'warn',
      'hook_dispatch_failed',
      {
        event: event.event,
        sessionKey: event.sessionKey,
        error: failureClass,
      },
      options?.baseDir
    );

    // A hook `init` wrote can send nothing: its guidance is in CLAUDE.md or AGENTS.md.
    const pluginOutput = event.fromPlugin && isSessionStartEvent(event.event)
      ? pluginSessionStartFailureOutput(event, failureClass, guidance, credentialOptions?.baseDir)
      : undefined;
    return {
      handled: false,
      emptyFallback: pluginOutput === undefined,
      outputPayload: pluginOutput ?? {},
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timeoutId);
    options?.signal?.removeEventListener('abort', onExternalAbort);
  }
}
