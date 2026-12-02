import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { BRAINMCP_PLUGIN_NAME, CURSOR_HOOK_EVENTS } from '@brainmcp/agent-config';

/**
 * Hosts with a BrainMCP plugin that can ship the MCP entry and lifecycle hooks
 * `init` writes. Cursor's plugin always ships its MCP server, rule and skill;
 * whether it ships hooks is read from the installed copy (`detectCursorPlugin`),
 * and `init` keeps its own Cursor hooks for any event the plugin has none for.
 */
export type PluginHost = 'claude-code' | 'codex' | 'cursor';

export function isPluginHost(client: string): client is PluginHost {
  return client === 'claude-code' || client === 'codex' || client === 'cursor';
}

export type HostPluginScope = 'user' | 'project' | 'local';

export interface HostPluginInstall {
  /** `<plugin>@<marketplace>` as the host records it. */
  pluginId: string;
  scope: HostPluginScope;
  version?: string;
  enabled: boolean;
  /**
   * Codex only: plugin hook events (`session_start`, …) the user trusted and
   * did not disable. Codex skips any other plugin hook. Claude Code runs an
   * enabled plugin's hooks without a trust step, so it leaves this unset.
   */
  trustedHookEvents?: string[];
  /**
   * Codex only: false when the installed version has no `hooks/hooks.json`, as
   * the hookless OpenAI directory package ships none. Unset when unknown (no
   * single installed version to read), which keeps assuming the hooked plugin.
   */
  shipsHooks?: boolean;
  /**
   * Cursor only: the events the installed plugin's hooks file defines. Cursor
   * runs a plugin's hooks with no trust step (spike S1, 2026-11-30), so each of
   * these runs; `init`'s hook for any other event keeps running.
   */
  hookEvents?: string[];
  /** Cursor only: the plugin's folder. */
  path?: string;
}

/** The lifecycle events the Claude Code and Codex plugins ship hooks for. */
export const PLUGIN_HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'PreCompact', 'SessionEnd'] as const;

/**
 * The Cursor events `init` writes hooks for (`upsertCursorManagedHooks`). A
 * Cursor plugin replaces `init`'s hooks only when it ships every one of them.
 */
export const CURSOR_PLUGIN_HOOK_EVENTS = CURSOR_HOOK_EVENTS;

/** The events whose hooks `init` and the host's plugin can both provide. */
export function pluginHookEvents(host: PluginHost): readonly string[] {
  return host === 'cursor' ? CURSOR_PLUGIN_HOOK_EVENTS : PLUGIN_HOOK_EVENTS;
}

/** Codex's config-state label for a hook event (`codex-rs/hooks/src/lib.rs` `hook_event_key_label`). */
export function codexHookEventLabel(event: string): string {
  return event.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}

/**
 * Whether the host runs this plugin's own hook for `event`. A plugin ships no
 * Stop nudge, Codex skips a plugin hook until the user trusts it, and a Cursor
 * plugin may ship hooks for only some events (or none, as through 0.1.50), so a
 * hook `init` wrote must keep running in each of those cases.
 */
export function pluginRunsHook(host: PluginHost, install: HostPluginInstall, event: string): boolean {
  if (!install.enabled || install.shipsHooks === false || !pluginHookEvents(host).includes(event)) return false;
  if (host === 'claude-code') return true;
  if (host === 'cursor') return install.hookEvents?.includes(event) ?? false;
  return install.trustedHookEvents?.includes(codexHookEventLabel(event)) ?? false;
}

/** Whether every hook the plugin ships runs, so `init`'s own hooks are redundant. */
export function pluginRunsAllHooks(host: PluginHost, install: HostPluginInstall): boolean {
  return pluginHookEvents(host).every((event) => pluginRunsHook(host, install, event));
}

export interface HostPluginStatus {
  host: PluginHost;
  /** Installs that apply to the inspected project root (or to every project, at user scope). */
  installs: HostPluginInstall[];
  /**
   * The enabled install to report: the first that ships hooks, else the first
   * enabled one. With the hookless OpenAI directory package and the hooked plugin
   * both enabled, the hooked one decides, whatever their order in Codex's config.
   */
  active?: HostPluginInstall;
}

export interface HostPluginLookup {
  /** Defaults to `os.homedir()`. */
  home?: string;
  /** Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Project root whose project- and local-scope installs apply. */
  root?: string;
}

type JsonRecord = Record<string, unknown>;

function readJson(path: string): JsonRecord | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as JsonRecord : undefined;
  } catch {
    return undefined;
  }
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

function isBrainmcpPluginId(id: string): boolean {
  return id.startsWith(`${BRAINMCP_PLUGIN_NAME}@`) && id.length > BRAINMCP_PLUGIN_NAME.length + 1;
}

function canonicalPath(value: string): string {
  const resolved = resolve(value);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/** Directories from `root` up to the nearest Git root (bounded at 16 levels). */
function ancestorProjectDirs(root: string): string[] {
  const start = canonicalPath(root);
  const dirs: string[] = [];
  let current = start;
  for (let depth = 0; depth < 16; depth += 1) {
    dirs.push(current);
    if (lstatSync(join(current, '.git'), { throwIfNoEntry: false })) break;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return dirs;
}

function sameOrInsideProject(projectPath: string | undefined, lookupRoot: string | undefined): boolean {
  if (!projectPath || !lookupRoot) return false;
  const project = canonicalPath(projectPath);
  const root = canonicalPath(lookupRoot);
  const prefix = project.endsWith(sep) ? project : `${project}${sep}`;
  return root === project || root.startsWith(prefix);
}

/** Claude Code's config directory: `CLAUDE_CONFIG_DIR`, else `~/.claude`. */
export function claudeConfigDir(lookup: HostPluginLookup = {}): string {
  const configured = (lookup.env ?? process.env).CLAUDE_CONFIG_DIR?.trim();
  return configured ? resolve(configured) : join(lookup.home ?? homedir(), '.claude');
}

/** Codex's home: `CODEX_HOME`, else `~/.codex`. */
export function codexHomeDir(lookup: HostPluginLookup = {}): string {
  const configured = (lookup.env ?? process.env).CODEX_HOME?.trim();
  return configured ? resolve(configured) : join(lookup.home ?? homedir(), '.codex');
}

/**
 * Claude Code records installs in `plugins/installed_plugins.json` (version 2:
 * `plugins["name@marketplace"]` is a list of `{ scope, version, projectPath? }`)
 * and enablement in each scope's settings `enabledPlugins`, where local beats
 * project beats user. An install the user never toggled is enabled, because
 * `claude plugin install` writes `true` and `defaultEnabled` defaults to true.
 */
export function detectClaudeCodePlugin(lookup: HostPluginLookup = {}): HostPluginStatus {
  const configDir = claudeConfigDir(lookup);
  const installed = readJson(join(configDir, 'plugins', 'installed_plugins.json'));
  const plugins = installed?.plugins && typeof installed.plugins === 'object' && !Array.isArray(installed.plugins)
    ? installed.plugins as JsonRecord
    : {};
  const projectDirs = lookup.root ? ancestorProjectDirs(lookup.root) : [];
  const settings = [
    ...projectDirs.flatMap((dir) => [
      readJson(join(dir, '.claude', 'settings.local.json')),
      readJson(join(dir, '.claude', 'settings.json')),
    ]),
    readJson(join(configDir, 'settings.json')),
  ];
  const enabledFor = (pluginId: string): boolean => {
    for (const scope of settings) {
      const enabledPlugins = scope?.enabledPlugins;
      if (!enabledPlugins || typeof enabledPlugins !== 'object' || Array.isArray(enabledPlugins)) continue;
      const value = (enabledPlugins as JsonRecord)[pluginId];
      if (typeof value === 'boolean') return value;
    }
    return true;
  };

  const installs: HostPluginInstall[] = [];
  for (const [pluginId, records] of Object.entries(plugins)) {
    if (!isBrainmcpPluginId(pluginId) || !Array.isArray(records)) continue;
    for (const record of records) {
      if (!record || typeof record !== 'object') continue;
      const { scope, projectPath, version } = record as JsonRecord;
      const applies = scope === 'user' ||
        ((scope === 'project' || scope === 'local') && typeof projectPath === 'string' && sameOrInsideProject(projectPath, lookup.root));
      if (!applies) continue;
      installs.push({
        pluginId,
        scope: scope as HostPluginScope,
        version: typeof version === 'string' ? version : undefined,
        enabled: enabledFor(pluginId),
      });
    }
  }
  return { host: 'claude-code', installs, active: preferHookedInstall(installs.filter((install) => install.enabled)) };
}

/** A `[hooks.state."<key>"]` table in Codex's config.toml. */
export interface CodexHookState {
  /** A `trusted_hash` is recorded. Whether it still matches the hook is not checked (see below). */
  trusted: boolean;
  /** `enabled = false`: Codex skips the hook whatever its trust. */
  disabled: boolean;
}

/**
 * Reads plugin tables and hook trust state from Codex's `config.toml`.
 *
 * Hook trust lives there as `[hooks.state."<key>"]` with `trusted_hash` and an
 * optional `enabled = false`. The key is `<key source>:<event label>:<group>:<handler>`
 * (`hook_key` in codex-rs/hooks/src/lib.rs); the key source is
 * `<plugin id>:hooks/hooks.json` for a plugin's hooks and the hooks.json path
 * for a user or project one (`key_source` in codex-rs/hooks/src/engine/discovery.rs,
 * openai/codex f529722).
 *
 * Limitation: this reads only that a trust hash is recorded. Codex runs a hook
 * only while that hash equals `hook_hash` of its current definition, and shows
 * it as "Modified" otherwise. `hook_hash` is "sha256:" plus the hex SHA-256 of
 * compact JSON, keys sorted at every level (`version_for_toml` in
 * codex-rs/config/src/fingerprint.rs), of `{ event_name: <event label>,
 * matcher: <matcher, omitted when the event ignores it>, hooks: [<handler with
 * the unsubstituted command, no commandWindows, the timeout after Codex's
 * defaults and SessionEnd clamp, async, statusMessage, additionalContextLimit
 * when not the default>] }`, serialized through a TOML value. That can be
 * reproduced, but no hash written by a real Codex has been checked against it
 * yet (plan rows B3 and PLG-403), so a stale record still reads as trusted here.
 * Keeping hook commands byte-stable across releases (the runtime shim) keeps
 * such records valid.
 */
function parseCodexConfig(config: string): { installs: HostPluginInstall[]; hookStates: Map<string, CodexHookState> } {
  const installs: HostPluginInstall[] = [];
  const hookStates = new Map<string, CodexHookState>();
  let current: HostPluginInstall | undefined;
  let currentHook: CodexHookState | undefined;
  for (const line of config.split(/\r?\n/)) {
    const header = line.match(/^\s*\[\s*plugins\s*\.\s*(?:"([^"]+)"|'([^']+)')\s*\]\s*(?:#.*)?$/);
    if (header) {
      currentHook = undefined;
      const pluginId = header[1] ?? header[2]!;
      current = isBrainmcpPluginId(pluginId)
        ? { pluginId, scope: 'user', enabled: true }
        : undefined;
      if (current) installs.push(current);
      continue;
    }
    // A Windows path key needs escapes in a basic string, or a literal string.
    const hookHeader = line.match(/^\s*\[\s*hooks\s*\.\s*state\s*\.\s*(?:"((?:[^"\\]|\\.)+)"|'([^']+)')\s*\]\s*(?:#.*)?$/);
    if (hookHeader) {
      current = undefined;
      currentHook = { trusted: false, disabled: false };
      hookStates.set(hookHeader[1] !== undefined ? unescapeTomlBasicString(hookHeader[1]) : hookHeader[2]!, currentHook);
      continue;
    }
    if (/^\s*\[/.test(line)) {
      current = undefined;
      currentHook = undefined;
      continue;
    }
    const enabled = line.match(/^\s*enabled\s*=\s*(true|false)\s*(?:#.*)?$/);
    if (current && enabled) current.enabled = enabled[1] === 'true';
    if (currentHook && enabled) currentHook.disabled = enabled[1] === 'false';
    if (currentHook && /^\s*trusted_hash\s*=\s*(?:"[^"]+"|'[^']+')/.test(line)) currentHook.trusted = true;
  }
  return { installs, hookStates };
}

const TOML_ESCAPES: Record<string, string> = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\' };

function unescapeTomlBasicString(value: string): string {
  return value.replace(/\\(u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}|.)/g, (escape, code: string) =>
    code.length > 1 ? String.fromCodePoint(Number.parseInt(code.slice(1), 16)) : TOML_ESCAPES[code] ?? escape);
}

/** Hook trust state recorded in Codex's `config.toml` (see `parseCodexConfig`). */
export function readCodexHookStates(lookup: HostPluginLookup = {}): Map<string, CodexHookState> {
  return parseCodexConfig(readText(join(codexHomeDir(lookup), 'config.toml')) ?? '').hookStates;
}

/**
 * Codex records an installed plugin as `[plugins."name@marketplace"]` in
 * `$CODEX_HOME/config.toml` (`enabled = true` after `codex plugin add`) and
 * caches it under `plugins/cache/<marketplace>/<name>/<version>/`. Plugins are
 * user-level, so every project sees the same state. Hook trust is read from the
 * same file (`parseCodexConfig`).
 */
export function detectCodexPlugin(lookup: HostPluginLookup = {}): HostPluginStatus {
  const codexHome = codexHomeDir(lookup);
  const { installs, hookStates } = parseCodexConfig(readText(join(codexHome, 'config.toml')) ?? '');
  for (const install of installs) {
    const parts = install.pluginId.split('@');
    const [name, marketplace] = parts.length === 2 ? parts : [undefined, undefined];
    const safeSegment = (value: string | undefined): value is string =>
      Boolean(value && value !== '.' && value !== '..' && !/[/\\]/.test(value));
    if (safeSegment(name) && safeSegment(marketplace)) {
      const cacheDir = join(codexHome, 'plugins', 'cache', marketplace, name);
      install.version = installedCodexVersion(cacheDir);
      const hooksFile = install.version ? join(cacheDir, install.version, 'hooks', 'hooks.json') : undefined;
      // An installed version without hooks.json ships no hooks (the OpenAI directory package).
      if (hooksFile && !existsSync(hooksFile)) install.shipsHooks = false;
      else if (hooksFile) install.shipsHooks = true;
      const shipped = install.shipsHooks === false ? [] : hooksFile ? codexHookHandlers(readJson(hooksFile)) : undefined;
      install.trustedHookEvents = trustedCodexHookEvents(install.pluginId, hookStates, shipped);
    } else {
      install.trustedHookEvents = trustedCodexHookEvents(install.pluginId, hookStates, undefined);
    }
  }
  return { host: 'codex', installs, active: preferHookedInstall(installs.filter((install) => install.enabled)) };
}

/** One hook handler as Codex numbers it in a trust key. */
export interface CodexHookHandlerPosition {
  /** Event label (`session_start`, …). */
  event: string;
  group: number;
  handler: number;
}

/**
 * Every handler a nested hooks.json defines, numbered as Codex numbers them:
 * group and handler indexes are raw array positions.
 */
export function codexHookHandlers(hooksJson: JsonRecord | undefined): CodexHookHandlerPosition[] | undefined {
  const hooks = hooksJson?.hooks;
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return undefined;
  const positions: CodexHookHandlerPosition[] = [];
  for (const [event, groups] of Object.entries(hooks as JsonRecord)) {
    if (!Array.isArray(groups)) continue;
    groups.forEach((group: unknown, groupIndex) => {
      const handlers = group && typeof group === 'object' ? (group as JsonRecord).hooks : undefined;
      if (!Array.isArray(handlers)) return;
      handlers.forEach((_handler, handlerIndex) => {
        positions.push({ event: codexHookEventLabel(event), group: groupIndex, handler: handlerIndex });
      });
    });
  }
  return positions;
}

/**
 * Events for which Codex runs every handler the plugin ships: each has a
 * recorded trust hash and is not disabled. `shipped` comes from the installed
 * plugin's hooks.json; without it, each shipped event is assumed to be one
 * handler at group 0, handler 0, as BrainMCP's plugin ships them.
 */
function trustedCodexHookEvents(
  pluginId: string,
  hookStates: ReadonlyMap<string, CodexHookState>,
  shipped: readonly CodexHookHandlerPosition[] | undefined
): string[] {
  const handlers = shipped ?? PLUGIN_HOOK_EVENTS.map((event) => ({ event: codexHookEventLabel(event), group: 0, handler: 0 }));
  const states = [...hookStates].filter(([key]) => key.startsWith(`${pluginId}:`));
  const byEvent = new Map<string, boolean>();
  for (const { event, group, handler } of handlers) {
    const suffix = `:${event}:${group}:${handler}`;
    const matching = states.filter(([key]) => key.endsWith(suffix)).map(([, state]) => state);
    const runs = matching.length > 0 && matching.every((state) => state.trusted && !state.disabled);
    byEvent.set(event, (byEvent.get(event) ?? true) && runs);
  }
  return [...byEvent].filter(([, runs]) => runs).map(([event]) => event).sort();
}

/** Trust of the hooks `init` wrote to one Codex hooks.json, by hook event name (`SessionStart`, …). */
export interface CodexManagedHookTrust {
  /** Events where every managed handler has a trust record and is not disabled. */
  trusted: string[];
  /** Events with a managed handler Codex has no trust record for. */
  untrusted: string[];
  /** Events with a managed handler the user disabled. */
  disabled: string[];
}

/**
 * Codex trust-gates the hooks in a user or project hooks.json exactly like a
 * plugin's, keyed by that file's path. `positions` are the managed handlers in
 * it (event names as in the file). Codex may record the path as resolved or
 * with symlinks resolved (macOS `/var` is `/private/var`), so both count.
 */
export function codexManagedHookTrust(
  hookFilePath: string,
  positions: ReadonlyArray<{ event: string; group: number; handler: number }>,
  lookup: HostPluginLookup = {}
): CodexManagedHookTrust {
  const hookStates = readCodexHookStates(lookup);
  const sources = new Set([resolve(hookFilePath)]);
  try {
    sources.add(realpathSync(hookFilePath));
  } catch {
    // A missing file has no other spelling.
  }
  const byEvent = new Map<string, 'trusted' | 'untrusted' | 'disabled'>();
  for (const { event, group, handler } of positions) {
    const states = [...sources]
      .map((source) => hookStates.get(`${source}:${codexHookEventLabel(event)}:${group}:${handler}`))
      .filter((state): state is CodexHookState => state !== undefined);
    const status = states.some((state) => state.disabled)
      ? 'disabled'
      : states.some((state) => state.trusted) ? 'trusted' : 'untrusted';
    const previous = byEvent.get(event);
    // Worst status wins: disabled, then untrusted, then trusted.
    if (previous === 'disabled' || (previous === 'untrusted' && status === 'trusted')) continue;
    byEvent.set(event, status);
  }
  const of = (status: string) => [...byEvent].filter(([, value]) => value === status).map(([event]) => event);
  return { trusted: of('trusted'), untrusted: of('untrusted'), disabled: of('disabled') };
}

function installedCodexVersion(cacheDir: string): string | undefined {
  try {
    // Codex activates one version and removes the others, so one entry remains.
    const versions = readdirSync(cacheDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => entry.name);
    return versions.length === 1 ? versions[0] : undefined;
  } catch {
    return undefined;
  }
}

/** The first install that ships hooks, else the first one (`HostPluginStatus.active`). */
function preferHookedInstall(installs: HostPluginInstall[]): HostPluginInstall | undefined {
  return installs.find((install) => install.shipsHooks !== false) ?? installs[0];
}

/** Where Cursor loads local plugins from: `~/.cursor/plugins/local`. */
export function cursorLocalPluginsDir(lookup: HostPluginLookup = {}): string {
  return join(lookup.home ?? homedir(), '.cursor', 'plugins', 'local');
}

function insideDir(dir: string, candidate: string): boolean {
  const prefix = dir.endsWith(sep) ? dir : `${dir}${sep}`;
  return candidate.startsWith(prefix);
}

/**
 * The events a Cursor hooks file defines (`{ "version": 1, "hooks": { "<event>":
 * [ … ] } }`), counting only events with at least one entry.
 */
function cursorHookEvents(hooksJson: JsonRecord | undefined): string[] {
  const hooks = hooksJson?.hooks;
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return [];
  return Object.entries(hooks as JsonRecord)
    .filter(([, entries]) => Array.isArray(entries) && entries.length > 0)
    .map(([event]) => event)
    .sort();
}

/**
 * The events a Cursor plugin ships hooks for. The manifest's `hooks` names a
 * file inside the plugin (or holds the hooks inline); without it, Cursor reads
 * `hooks/hooks.json`. A path that leaves the plugin folder counts as none.
 */
function cursorPluginHookEvents(pluginDir: string, manifest: JsonRecord): string[] {
  const declared = manifest.hooks;
  if (declared && typeof declared === 'object' && !Array.isArray(declared)) return cursorHookEvents(declared as JsonRecord);
  const relative = typeof declared === 'string' && declared.trim() ? declared : join('hooks', 'hooks.json');
  const file = resolve(pluginDir, relative);
  if (!insideDir(canonicalPath(pluginDir), canonicalPath(file))) return [];
  return cursorHookEvents(readJson(file));
}

/** The always-on rule the generated Cursor plugin ships (`renderCursorMdc`), named as `init`'s. */
export const CURSOR_PLUGIN_RULE_FILE = 'brainmcp-workspace.mdc';

/**
 * Where a Cursor plugin keeps Brain's rule: `brainmcp-workspace.mdc` in each
 * folder the manifest's `rules` names (a string or a list; `rules/` without
 * it), or that file itself. Paths that leave the plugin folder are skipped.
 */
export function cursorPluginRuleFiles(pluginDir: string): string[] {
  const manifest = readJson(join(pluginDir, '.cursor-plugin', 'plugin.json'));
  const declared = manifest?.rules;
  const entries = (Array.isArray(declared) ? declared : [declared ?? 'rules'])
    .filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '');
  const root = canonicalPath(pluginDir);
  return entries
    .map((entry) => resolve(pluginDir, entry.endsWith('.mdc') ? entry : join(entry, CURSOR_PLUGIN_RULE_FILE)))
    .filter((file) => insideDir(root, canonicalPath(file)) && basename(file) === CURSOR_PLUGIN_RULE_FILE);
}

/**
 * Brain plugins Cursor loads for every window, read from files alone.
 *
 * Local plugins (spike S1, 2026-11-30, Cursor 3.32.10 read and observed): Cursor
 * loads each directory or symbolic link in `~/.cursor/plugins/local` whose name
 * does not start with a dot, skips a link whose target is outside that folder,
 * and keeps no install record or enabled list; Customize offers no disable
 * switch, only removal, which deletes the folder. So a folder whose
 * `.cursor-plugin/plugin.json` is named `brainmcp` is an enabled user-scope
 * install.
 *
 * Marketplace installs are not reported. Cursor's backend decides which are
 * enabled and stores only numeric ids per workspace in its app-support
 * database; the files cached under `~/.cursor/plugins/cache/` are no proof that
 * a plugin is installed or enabled.
 */
export function detectCursorPlugin(lookup: HostPluginLookup = {}): HostPluginStatus {
  const localDir = cursorLocalPluginsDir(lookup);
  const realLocalDir = canonicalPath(localDir);
  let entries: string[];
  try {
    entries = readdirSync(localDir, { withFileTypes: true })
      .filter((entry) => !entry.name.startsWith('.') && (entry.isDirectory() || entry.isSymbolicLink()))
      .map((entry) => entry.name)
      .sort();
  } catch {
    entries = [];
  }
  const installs: HostPluginInstall[] = [];
  for (const name of entries) {
    const pluginDir = join(localDir, name);
    const target = canonicalPath(pluginDir);
    if (target !== join(realLocalDir, name) && !insideDir(realLocalDir, target)) continue;
    const manifest = readJson(join(pluginDir, '.cursor-plugin', 'plugin.json'));
    if (!manifest || manifest.name !== BRAINMCP_PLUGIN_NAME) continue;
    const hookEvents = cursorPluginHookEvents(pluginDir, manifest);
    installs.push({
      pluginId: `${BRAINMCP_PLUGIN_NAME}@local`,
      scope: 'user',
      version: typeof manifest.version === 'string' ? manifest.version : undefined,
      enabled: true,
      shipsHooks: hookEvents.length > 0,
      hookEvents,
      path: pluginDir,
    });
  }
  return { host: 'cursor', installs, active: preferHookedInstall(installs) };
}

export function detectHostPlugin(host: PluginHost, lookup: HostPluginLookup = {}): HostPluginStatus {
  if (host === 'cursor') return detectCursorPlugin(lookup);
  return host === 'claude-code' ? detectClaudeCodePlugin(lookup) : detectCodexPlugin(lookup);
}

/**
 * The enabled BrainMCP plugin that would duplicate what `init` writes at this
 * scope. A user-scope `init` serves every project, so only a user-scope plugin
 * replaces it. A project-scope `init` writes files a team commits (`.mcp.json`,
 * `.claude/settings.json`, `.codex/config.toml`), so only a project- or
 * local-scope install replaces it: one person's user-scope plugin must not
 * strip them for teammates who lack it. For that person, the committed hooks
 * still stand aside while the plugin's hooks run (`managedHookYieldsToPlugin`).
 */
export function pluginReplacingInit(
  host: PluginHost,
  scope: 'user' | 'project',
  lookup: HostPluginLookup
): HostPluginInstall | undefined {
  const status = detectHostPlugin(host, lookup);
  // The same preference as `active`, so init, doctor and the runtime agree on which install decides.
  return preferHookedInstall(status.installs.filter((install) => install.enabled && (scope === 'project') === (install.scope !== 'user')));
}

export function describePluginInstall(host: PluginHost, install: HostPluginInstall): string {
  const label = host === 'claude-code' ? 'Claude Code' : host === 'cursor' ? 'Cursor' : 'Codex';
  const hookless = install.shipsHooks === false ? ', no hooks' : '';
  const where = install.path ? ` in ${install.path}` : '';
  return `${label} plugin ${install.pluginId}${install.version ? ` ${install.version}` : ''}${where} (${install.scope} scope${hookless})`;
}
