import { cleanupNativeRules, listNativeRuleRecords, supportsNativeRules } from '../runtime/rules-sync.js';
import { bindingWalkStart, readProjectWorkspaceId } from '../runtime/orient.js';
import { brainmcpCommand } from '../lib/cli-command.js';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { readdir } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  BRAIN_BOOTSTRAP_PROMPT,
  BRAIN_DOCS_URL,
  BRAIN_MCP_ENDPOINT,
  BRAIN_MCP_INITIAL_SCOPES,
  BRAIN_OAUTH_AUTH_METADATA_CANONICAL_URL,
  BRAIN_OAUTH_AUTH_METADATA_URL,
  BRAIN_OAUTH_ISSUER,
  BRAIN_OAUTH_RESOURCE_METADATA_COMPAT_URL,
  BRAIN_OAUTH_RESOURCE_METADATA_URL,
  BRAINMCP_CLI_CLIENTS,
  BRAINMCP_CLI_PACKAGE_SPEC,
  BRAINMCP_GLOBAL_CLIENTS,
  MCP_OAUTH_CLIENT_IDS,
  buildBrainmcpDoctorCommand,
  buildBrainmcpInitCommand,
  buildBrainVerificationPrompt,
  GUIDANCE_VERSION,
} from '@brainmcp/agent-config';
import {
  clientLabel,
  GROK_BUILD_PREVIEW_ENV,
  grokBuildAvailable,
  guidancePreamble,
  renderGuidance,
  resolveWorkspace,
  targetFor,
  describeAntigravityServerConfig,
  type ClientId,
  type Scope,
} from '../lib/config.js';
import { applyChanges, exists, readText, renderDiff, toAbsolute, type FileChange } from '../lib/files.js';
import { BACKUP_MAX_AGE_MS, BACKUP_MAX_PER_FILE, findLegacyBackups, getBackupsDir } from '../lib/backups.js';
import { splitTomlSections, tomlStringArray, parseJsonc, removeJsoncPath, removeJsonServer, removeMarkdownBlock, removeTomlBlock, upsertJsoncPath, upsertJsonServer, upsertMarkdownBlock, upsertTomlBlock } from '../lib/managed.js';
import { checkCredentialHealth, checkNativeRuleSync, checkRuntimeDrift, checkConsentPreferences, checkQueueStatus, checkCompanionApiTarget } from '../runtime/doctor-checks.js';
import { checkProjectBinding } from './bind.js';
import { companionWorkspacesUrl } from '../lib/endpoints.js';
import { getBrainHome } from '../runtime/storage.js';
import { cursorPluginRuleState, type CursorPluginRuleState } from '../runtime/plugin-guidance.js';
import { CliConfigurationError, isWorkspaceUuid } from '../lib/cli-contracts.js';
import { RequestDeadlineError, withRequestDeadline } from '../lib/http.js';
import {
  cliPackageVersion,
  getRuntimeShimPath,
  getVersionedRuntimePath,
  loadPackagedRuntimeBundle,
  renderRuntimeShim,
} from '../runtime/installer.js';
import {
  GROK_BUILD_HOOK_EVENTS,
  managedHookEvents,
  managedHookPositions,
  managedNonNudgeHookEvents,
  PROJECT_HOOK_RUNTIME,
  removeClaudeManagedHooks,
  removeCodexManagedHooks,
  removeCursorManagedHooks,
  removeGrokBuildManagedHooks,
  removeVsCodeManagedHooks,
  upsertClaudeManagedHooks,
  upsertClaudeNudgeHooks,
  upsertCodexManagedHooks,
  upsertCursorManagedHooks,
  upsertGrokBuildManagedHooks,
  upsertVsCodeManagedHooks,
} from '../hooks/managed-hooks.js';
import {
  claudeConfigDir,
  codexManagedHookTrust,
  CURSOR_PLUGIN_HOOK_EVENTS,
  describePluginInstall,
  detectHostPlugin,
  isPluginHost,
  PLUGIN_HOOK_EVENTS,
  pluginHookEvents,
  pluginReplacingInit,
  pluginRunsAllHooks,
  pluginRunsHook,
  type CodexManagedHookTrust,
  type HostPluginInstall,
} from '../lib/host-plugins.js';

export type CommandOptions = {
  root: string;
  client?: ClientId;
  workspace?: string;
  scope: Scope;
  yes: boolean;
  noHooks?: boolean;
  writeBackNudge?: boolean;
  /**
   * Write the MCP entry and hooks even when the host's BrainMCP plugin is
   * enabled. By default init leaves both to the plugin.
   */
  ignorePlugin?: boolean;
  /** Test/embedding override. The CLI defaults to `os.homedir()`. */
  home?: string;
  /** Test/embedding override. The CLI defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Test/embedding override. The CLI defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  fetch?: typeof fetch;
  /** Test override for each `doctor` network probe's deadline. The CLI uses `DOCTOR_PROBE_TIMEOUT_MS`. */
  probeTimeoutMs?: number;
  confirm?: (message: string) => Promise<boolean>;
  output: (message: string) => void;
};

/** A planned file change; `summarizePreview` previews the generated hook runtime as one line, not a diff. */
type PlannedChange = FileChange & { summarizePreview?: boolean };

/**
 * Deadline for each public discovery probe in `doctor`, body read included. A
 * silent or trickling endpoint fails its check instead of stalling the command.
 */
const DOCTOR_PROBE_TIMEOUT_MS = 8_000;

export async function detectClients(root: string, env: Record<string, string | undefined> = process.env): Promise<ClientId[]> {
  const candidates: Array<[ClientId, string[]]> = [
    ['cursor', ['.cursor', '.cursor/mcp.json']],
    ['claude-code', ['CLAUDE.md', '.mcp.json']],
    ['codex', ['.codex', '.codex/config.toml']],
    ['vscode', ['.vscode', '.vscode/mcp.json']],
    ['copilot', ['.github/copilot-instructions.md', '.copilot/mcp-config.json']],
    ['antigravity', ['.agents/mcp_config.json', '.agents/rules', '.agent/rules']],
    // Held until checked in a real Grok Build (`grokBuildAvailable`).
    ...(grokBuildAvailable(env) ? [['grok-build', ['.grok/config.toml', '.grok/rules', '.grok/hooks']] as [ClientId, string[]]] : []),
  ];
  const detected: ClientId[] = [];
  for (const [client, paths] of candidates) {
    if (await Promise.all(paths.map((path) => exists(resolve(root, path)))).then((values) => values.some(Boolean))) detected.push(client);
  }
  return detected;
}

export async function chooseClient(options: CommandOptions): Promise<ClientId> {
  if (options.client) return options.client;
  const clients = await detectClients(options.root, options.env ?? process.env);
  if (clients.length === 1) return clients[0]!;
  if (clients.length === 0) return 'generic';
  throw new Error(`Detected multiple clients (${clients.join(', ')}). Choose one with --client.`);
}

export async function init(options: CommandOptions): Promise<void> {
  const client = await chooseClient(options);
  if (client === 'grok-build' && !grokBuildAvailable(options.env ?? process.env)) {
    throw new CliConfigurationError(
      `Grok Build support is not released yet: it waits on checks in a real Grok Build, so init does not configure it. ` +
      `To try it anyway, set ${GROK_BUILD_PREVIEW_ENV}=1. doctor, print and remove work without it.`
    );
  }
  const workspace = resolveWorkspace(options.workspace);
  const plugin = replacingPlugin(options, client);
  if (!plugin || keepsMcpEntryBesidePlugin(client)) await assertSingleMcpConfigScope(options, [client]);
  const keptRule = plugin ? await cursorRuleKeptBesidePlugin(options, client, workspace, plugin) : undefined;
  const changes = await plannedChanges(options, client, workspace, 'init', plugin);
  await previewAndApply(changes, options);
  options.output(`BrainMCP configured for ${clientLabel(client)}.`);
  const initHooks = await initHooksPresent(options, client);
  if (plugin) options.output(pluginInitNote(client, plugin, keepsNudgeBesidePlugin(options, client, plugin), initHooks, keptRule));
  options.output(renderSetupNextSteps([client], options.scope, workspace, plugin ? [client] : [],
    !initHooks && (!plugin || plugin.shipsHooks === false) ? [client] : []));
}

/**
 * Whether init's own hooks are in place for `client` after this run: `--no-hooks`
 * leaves the hook file as it was, so only a file that already held them counts.
 */
async function initHooksPresent(options: CommandOptions, client: ClientId): Promise<boolean> {
  return !options.noHooks || await managedHookFileAt(options, client, options.scope) !== undefined;
}

export async function initAll(options: CommandOptions): Promise<void> {
  const workspace = resolveWorkspace(options.workspace);
  const plugins = BRAINMCP_GLOBAL_CLIENTS.map((client) => replacingPlugin(options, client));
  await assertSingleMcpConfigScope(
    options,
    BRAINMCP_GLOBAL_CLIENTS.filter((client, index) => !plugins[index] || keepsMcpEntryBesidePlugin(client)),
  );
  const keptRules = await Promise.all(BRAINMCP_GLOBAL_CLIENTS.map(async (client, index) => {
    const plugin = plugins[index];
    return plugin ? cursorRuleKeptBesidePlugin(options, client, workspace, plugin) : undefined;
  }));
  const groups = await Promise.all(
    BRAINMCP_GLOBAL_CLIENTS.map((client, index) => plannedChanges(options, client, workspace, 'init', plugins[index]))
  );
  await previewAndApply(mergeFileChanges(groups.flat()), options);
  options.output(`BrainMCP configured for ${BRAINMCP_GLOBAL_CLIENTS.map(clientLabel).join(', ')}.`);
  const initHooks = await Promise.all(BRAINMCP_GLOBAL_CLIENTS.map((client) => initHooksPresent(options, client)));
  BRAINMCP_GLOBAL_CLIENTS.forEach((client, index) => {
    const plugin = plugins[index];
    if (plugin) options.output(pluginInitNote(client, plugin, keepsNudgeBesidePlugin(options, client, plugin), initHooks[index], keptRules[index]));
  });
  options.output(renderSetupNextSteps(
    BRAINMCP_GLOBAL_CLIENTS,
    options.scope,
    workspace,
    BRAINMCP_GLOBAL_CLIENTS.filter((_client, index) => plugins[index]),
    BRAINMCP_GLOBAL_CLIENTS.filter((_client, index) => !initHooks[index] && (!plugins[index] || plugins[index].shipsHooks === false)),
  ));
}

/**
 * The enabled host plugin that already provides this client's MCP entry and
 * lifecycle hooks at the selected scope, unless `--ignore-plugin` was given.
 */
function replacingPlugin(options: CommandOptions, client: ClientId): HostPluginInstall | undefined {
  if (options.ignorePlugin || !isPluginHost(client)) return undefined;
  return pluginReplacingInit(client, options.scope, {
    home: options.home ?? homedir(),
    env: options.env ?? process.env,
    root: options.root,
  });
}

/**
 * Whether init keeps the requested write-back nudge although the host's plugin
 * runs every lifecycle hook: no plugin ships the nudge (only Claude Code has one).
 */
function keepsNudgeBesidePlugin(options: CommandOptions, client: ClientId, plugin: HostPluginInstall | undefined): boolean {
  return Boolean(options.writeBackNudge && !options.noHooks && client === 'claude-code' && plugin &&
    isPluginHost(client) && pluginRunsAllHooks(client, plugin));
}

/**
 * Whether init keeps its MCP entry beside the host's plugin. Cursor (seen on
 * 3.32.10, spike S1) runs one server per URL and prefers a user entry to a
 * plugin's, so init's `brain` already hides the plugin's `plugin-brainmcp-brain`
 * and keeps the sign-in the user has. The Cursor CLI is known to load that user
 * entry (S1), while whether it loads a plugin's server was not tested. Claude
 * Code and Codex load both, so init takes its entry back there.
 */
function keepsMcpEntryBesidePlugin(client: ClientId): boolean {
  return client === 'cursor';
}

/** The workspace id in a guidance file's managed block, if it binds one. */
function boundWorkspaceIn(guidance: string | undefined): string | undefined {
  const block = guidance?.replace(/\r\n/g, '\n').match(/<!-- brainmcp:managed:start[^\n]*-->[\s\S]*?<!-- brainmcp:managed:end -->/)?.[0];
  return block?.match(/^Workspace id: (.+)$/m)?.[1]?.trim() || undefined;
}

/** Why init keeps its Cursor rule beside the Cursor plugin's (`cursorRuleKeepReason`). */
type CursorRuleKept = 'workspace' | 'plugin-rule-not-current';

/** Why the Cursor plugin's Brain rule is not current (`cursorPluginRuleState`), for init's note and doctor. */
function describeCursorPluginRule(state: CursorPluginRuleState): string {
  switch (state.status) {
    case 'older':
      return `the plugin's rule has guidance ${state.version}, older than this CLI's ${GUIDANCE_VERSION} (a local plugin folder does not update itself)`;
    case 'unrecognized':
      return "the plugin's brainmcp-workspace.mdc is not always applied or names no guidance version";
    case 'missing':
      return "the plugin ships no brainmcp-workspace.mdc rule where its manifest's rules point";
    case 'current':
      return "the plugin's rule is current";
  }
}

/**
 * Why init keeps its Cursor rule beside the Cursor plugin's, or undefined when
 * it drops it. The Cursor IDE loads both (S1), so the agent would read the
 * guidance twice; the Cursor CLI loads neither. A rule that binds a workspace,
 * asked for now or kept from before, stays: the plugin's rule carries no
 * binding, and a refresh must not silently unbind (`upsertGuidance`). So does
 * the rule beside a plugin whose own rule is missing, unrecognized or older
 * than this guidance version (`cursorPluginRuleState`; a newer one counts as
 * current): a local plugin folder does not update itself.
 */
function cursorRuleKeepReason(plugin: HostPluginInstall, workspace: string | undefined, guidance: string | undefined): CursorRuleKept | undefined {
  if (workspace ?? boundWorkspaceIn(guidance)) return 'workspace';
  return cursorPluginRuleState(plugin.path).status === 'current' ? undefined : 'plugin-rule-not-current';
}

async function cursorRuleKeptBesidePlugin(
  options: CommandOptions,
  client: ClientId,
  workspace: string | undefined,
  plugin: HostPluginInstall,
): Promise<CursorRuleKept | undefined> {
  if (client !== 'cursor') return undefined;
  const target = resolveTarget(options, targetFor(client, options.scope));
  return cursorRuleKeepReason(plugin, workspace, await readText(target.guidancePath));
}

/** What init did beside a Cursor plugin (`pluginInitNote`). */
function cursorPluginInitNote(plugin: HostPluginInstall, initHooks: boolean, keptRule: CursorRuleKept | undefined): string {
  const client = 'cursor';
  const events = pluginHookEvents(client);
  const shipped = events.filter((event) => pluginRunsHook(client, plugin, event));
  const notShipped = events.filter((event) => !shipped.includes(event));
  const hooks = notShipped.length === 0
    ? 'The plugin ships every lifecycle hook, so init removed any hooks it had written before.'
    : !initHooks
      ? `The plugin ships ${shipped.length === 0 ? 'no hooks' : `no ${notShipped.join(', ')} hooks`} and --no-hooks wrote none of init's, so ${shipped.length === 0 ? 'nothing runs session-start orientation or capture' : 'those events run no Brain hook'}; rerun init without --no-hooks to add them.`
      : shipped.length === 0
        ? 'The plugin ships no hooks, so init kept its own for orientation and capture.'
        : `The plugin ships no ${notShipped.join(', ')} hooks, so init kept its hooks; each one stands aside while the plugin's hook for the same event runs.`;
  const rule = keptRule === 'workspace'
    ? "It kept its rule, which binds your workspace (the plugin's rule cannot), so the Cursor IDE loads both."
    : keptRule === 'plugin-rule-not-current'
      ? `It kept its rule, since ${describeCursorPluginRule(cursorPluginRuleState(plugin.path))}, so the Cursor IDE loads both. Update the plugin, then rerun init to remove init's rule.`
      : "It removed any rule it had written before: the Cursor IDE loads the plugin's rule, and the Cursor CLI loads neither.";
  return [
    `${describePluginInstall(client, plugin)} provides the brain rule and skill${shipped.length > 0 ? ' and lifecycle hooks' : ''}.`,
    "init keeps its own brain MCP entry: Cursor runs one server per URL and prefers it to the plugin's plugin-brainmcp-brain, so brain has one server and one sign-in.",
    rule,
    hooks,
    `Rerun with --ignore-plugin to keep init's rule and hooks as well${shipped.length > 0 ? "; its hooks then stand aside while the plugin's run" : ''}.`,
  ].join(' ');
}

/**
 * `initHooks`: whether init's own hooks are in place after this run (`--no-hooks` writes none).
 * `keptRule`: Cursor only, why init kept its rule beside the plugin's (`cursorRuleKeepReason`).
 */
function pluginInitNote(
  client: ClientId,
  plugin: HostPluginInstall,
  keptNudge = false,
  initHooks = true,
  keptRule?: CursorRuleKept,
): string {
  if (!isPluginHost(client)) return '';
  if (client === 'cursor') return cursorPluginInitNote(plugin, initHooks, keptRule);
  const authenticate = client === 'claude-code'
    ? 'In Claude Code, run /mcp, select plugin:brainmcp:brain, and choose Authenticate.'
    : 'In Codex, run `codex mcp login brain` if it is not signed in yet.';
  if (plugin.shipsHooks === false) {
    const hooks = initHooks
      ? ` and kept its own hooks for orientation and capture${client === 'codex' ? ' (Codex asks you to trust them)' : ''}`
      : '. With --no-hooks it wrote no hooks of its own, so nothing runs session-start orientation or capture; rerun init without --no-hooks to add them';
    return `${describePluginInstall(client, plugin)} provides the brain MCP server but ships no hooks (it is the OpenAI directory package), so init removed any MCP entry it had written before${hooks}. ${authenticate} Rerun with --ignore-plugin to keep init's own entry as well.`;
  }
  if (!pluginRunsAllHooks(client, plugin)) {
    if (!initHooks) {
      return `${describePluginInstall(client, plugin)} provides the brain MCP server, so init removed any MCP entry it had written before. Codex skips the plugin's hooks until you trust them (run /hooks in Codex); with --no-hooks init wrote none of its own to stand in meanwhile. ${authenticate} Rerun with --ignore-plugin to keep init's own entry as well.`;
    }
    return `${describePluginInstall(client, plugin)} provides the brain MCP server, so init removed any MCP entry it had written before. Codex skips the plugin's hooks until you trust them, so init kept its own hooks (Codex asks you to trust those too); each one stands aside once you trust the plugin's matching hook (run /hooks in Codex). Rerun init after trusting them to remove init's hooks. ${authenticate} Rerun with --ignore-plugin to keep init's own entry as well.`;
  }
  if (keptNudge) {
    return `${describePluginInstall(client, plugin)} provides the brain MCP server and lifecycle hooks, so init removed any MCP entry or hooks it had written before. It wrote the managed guidance and the write-back nudge you asked for, which the plugin does not ship: a Stop hook, plus UserPromptSubmit and PostToolUse hooks that count activity for it. Those two store no content and stand aside while capture is on, when the plugin's hooks record the session. ${authenticate} Rerun with --ignore-plugin to keep init's own entry and hooks instead; they stand aside while the plugin's hooks run.`;
  }
  return `${describePluginInstall(client, plugin)} provides the brain MCP server and lifecycle hooks, so init wrote only the managed guidance and removed any MCP entry or hooks it had written before. ${authenticate} Rerun with --ignore-plugin to keep init's own entry and hooks instead; they stand aside while the plugin's hooks run.`;
}

/**
 * `pluginClients`: the clients whose enabled host plugin provides the brain MCP server.
 * `hooklessClients`: those where no Brain hook runs (`--no-hooks`, and no plugin hooks), so there is nothing to trust.
 */
function renderSetupNextSteps(
  clients: readonly ClientId[],
  scope: Scope,
  workspace: string | undefined,
  pluginClients: readonly ClientId[] = [],
  hooklessClients: readonly ClientId[] = []
): string {
  const clientList = clients.map(clientLabel).join(', ');
  const doctorCommands = clients.map(
    (client) => `   ${buildBrainmcpDoctorCommand({ client, scope, workspaceId: workspace })}`
  );
  const authorizationSteps = clients.map((client) => {
    switch (client) {
      case 'claude-code':
        return `   - Claude Code: start a session, run /mcp, select ${pluginClients.includes(client) ? 'plugin:brainmcp:brain' : 'brain'}, then choose Authenticate.`;
      case 'cursor':
        return '   - Cursor: open Customize (Settings > Tools & MCP on older versions), find brain, and choose Sign In. The Cursor CLI signs in on its own: `agent mcp list`, then `agent mcp login <name>`.';
      case 'codex':
        return `   - Codex: run \`codex mcp login brain\` and finish the browser flow.${hooklessClients.includes(client) ? '' : ' When Codex asks you to review hooks, trust the BrainMCP hooks (or later in /hooks); Codex does not run untrusted hooks.'}`;
      case 'vscode':
        return '   - VS Code (Copilot Chat): start brain from MCP: List Servers or the mcp.json CodeLens, then choose Auth and complete browser sign-in.';
      case 'copilot':
        return '   - GitHub Copilot CLI: run `copilot`, open `/mcp`, select brain, and authenticate; if its status is `needs-auth`, run `/mcp auth brain`.';
      case 'antigravity':
        return '   - Antigravity: in the IDE open Settings → Customizations and Authenticate brain (or … → MCP Servers to confirm it is listed); in agy run /mcp, select brain, and finish OAuth. Paste an authorization code back into settings if prompted.';
      case 'grok-build':
        return `   - Grok Build: run \`grok\`, open /mcps, select brain and press i to sign in (or let Grok start the browser sign-in on first use).${scope === 'project' && !hooklessClients.includes(client) ? ' Grok runs project hooks only after you grant /hooks-trust (or start with --trust).' : ''} Grok also reads Claude Code and Cursor MCP config; its own config.toml entry takes priority for a server of the same name.`;
      default:
        return `   - ${clientLabel(client)}: start the brain HTTP MCP connection and complete its browser OAuth flow.`;
    }
  });
  return [
    '',
    'Next steps:',
    `1. Sign in at https://dash.brainmcp.ai and create one workspace for this project if you do not already have one (or ask a connected agent to create it). Bind each repository to its workspace with \`${brainmcpCommand('bind --workspace <uuid>')}\`.`,
    `2. Keep the reserved brain server in exactly one MCP config scope per client (project or user), then restart or reopen ${clientList}.`,
    '3. Log in to brain from every client you plan to use:',
    ...authorizationSteps,
    '4. In browser consent, review the scopes, select the workspace(s) this client may reach, and choose its default workspace.',
    `5. Verify with a read-only agent prompt (guidance ${GUIDANCE_VERSION}):`,
    `   ${buildBrainVerificationPrompt({ workspaceId: workspace })}`,
    '   Confirm the dashboard Connect view shows Agent seen after a successful authenticated tool call.',
    '6. If the workspace is empty, start small: ask the connected agent to save one fact, preference or procedure you keep repeating (the dashboard Connect page prepares that message). For a full project map instead, or later, paste this optional bootstrap command:',
    ...BRAIN_BOOTSTRAP_PROMPT.split('\n').map((line) => `   ${line}`),
    '7. Follow the proposal status the agent reports. If it awaits Review, approve, edit, or reject it in the dashboard. Nothing is saved until the proposal is applied.',
    '8. Keep the installed guidance enabled so agents orient before non-trivial work and propose only new durable project knowledge afterward.',
    '9. Check local configuration and public service discovery if needed:',
    ...doctorCommands,
    `Guide: ${BRAIN_DOCS_URL}/quickstart`,
    '',
    'Safe to rerun: init restores the selected release defaults for the reserved brain server entry and BrainMCP-managed instructions. It preserves unrelated servers and text outside shared managed blocks, and backs up changed existing files, except ones clean in Git (into ~/.brainmcp/backups, or $BRAINMCP_HOME/backups).',
    'No API keys or OAuth secrets were written to configuration files.',
  ].join('\n');
}

export async function remove(options: CommandOptions): Promise<void> {
  const client = await chooseClient(options);
  const changes = await plannedChanges(options, client, undefined, 'remove');
  const brainHome = brainHomeFor(options);
  const binding = readProjectWorkspaceId(options.root);
  const projectRoot = binding.configPath ? dirname(binding.configPath) : bindingWalkStart(options.root);
  const nativeHost = supportsNativeRules(client) ? client : undefined;
  const native = nativeHost && options.scope !== 'user'
    ? listNativeRuleRecords(brainHome).filter((record) => record.projectRoot === projectRoot && record.host === nativeHost) : [];
  if (native.length) {
    const paths = native.flatMap((record) => [record.managedPath, ...(record.scopedFiles ?? []).map((file) => file.managedPath)]);
    options.output(paths.map((filePath) => `Remove private Rule file ${filePath}`).join('\n'));
    if (!options.yes && !(await options.confirm?.('Clean these managed project Rule files?') ?? false)) throw new Error('Removal cancelled.');
    await cleanupNativeRules({ brainHome, projectRoot, host: nativeHost });
  }
  if (changes.every((change) => change.before === change.after)) {
    if (!native.length) options.output('No BrainMCP-managed configuration found.');
    return;
  }
  await previewAndApply(changes, options);
  options.output(`Removed BrainMCP-managed ${clientLabel(client)} configuration.`);
}

export async function printConfig(options: CommandOptions): Promise<void> {
  const client = await chooseClient(options);
  const workspace = resolveWorkspace(options.workspace);
  const target = resolveTarget(options, targetFor(client, options.scope));
  options.output(`# ${clientLabel(client)} (${options.scope} scope)\n\nMCP configuration: ${target.configPath}\n\n${target.format === 'toml' ? upsertTomlBlock(undefined, client) : upsertJsonServer(undefined, client, target.rootKey, options.scope)}\nGuidance: ${target.guidancePath}\n\n${upsertGuidance(undefined, client, options.scope, workspace)}`);
}

export async function doctor(options: CommandOptions): Promise<void> {
  const requestedWorkspace = resolveWorkspace(options.workspace);
  const client = await chooseClient(options);
  const target = resolveTarget(options, targetFor(client, options.scope));
  const checks: Array<[string, boolean, string, string?]> = [];
  const config = await readText(target.configPath);
  const guidance = await readText(target.guidancePath);
  const home = options.home ?? homedir();
  const hookFile = target.hookPath
    ? resolveHookFilePath(target.hookPath, { scope: options.scope, home, root: options.root })
    : undefined;
  const hookText = hookFile ? await readText(hookFile) : undefined;
  let hookJson: unknown;
  try {
    hookJson = hookText?.trim() ? parseJsonc(hookText) : undefined;
  } catch {
    hookJson = undefined;
  }
  const managedEvents = managedHookEvents(hookJson);
  let hasBrainEntry: boolean;
  try {
    hasBrainEntry = config !== undefined && hasBrainServerConfig(config, target);
  } catch {
    // Unparseable: it may hold an entry; the syntax check below reports it.
    hasBrainEntry = true;
  }
  const hasManagedGuidance = guidance !== undefined && /brainmcp:managed:(?:start|end)/.test(guidance);
  // An enabled plugin supplies the MCP entry and hooks itself; init's own copy
  // would load Brain twice. Doctor yields to the same plugin init does, so a
  // user-scope plugin never asks to strip a project's committed setup.
  const pluginLookup = { home, env: options.env ?? process.env, root: options.root };
  const replacingInit = isPluginHost(client) ? pluginReplacingInit(client, options.scope, pluginLookup) : undefined;
  const activePlugin = isPluginHost(client) && !replacingInit ? detectHostPlugin(client, pluginLookup).active : undefined;
  // A user-scope plugin serves every project, so a project init never touched is
  // a plugin-only setup, not a broken one; only a partial project setup fails.
  const pluginOnlyProject = options.scope === 'project' && activePlugin?.scope === 'user' &&
    !hasBrainEntry && managedEvents.length === 0 && !hasManagedGuidance;
  const plugin = replacingInit ?? (pluginOnlyProject ? activePlugin : undefined);
  const otherPlugin = plugin ? undefined : activePlugin;
  const pluginOwnsConfig = plugin !== undefined && !hasBrainEntry;
  // A plugin cannot write CLAUDE.md or AGENTS.md, so its SessionStart hook sends
  // the compact always-on guidance that init would have written.
  // The hookless OpenAI directory package sends no guidance: it has no SessionStart hook.
  // A Cursor plugin ships its own rule, with hooks or without.
  const hooklessPlugin = plugin?.shipsHooks === false;
  const cursorPlugin = client === 'cursor' && plugin !== undefined;
  const pluginCoversGuidance = plugin !== undefined && (!hooklessPlugin || cursorPlugin) && !hasManagedGuidance;
  // The directory package needs no managed guidance, so a guidance file with no Brain
  // markers (a team's own AGENTS.md) is fine; a partial or outdated Brain block still fails below.
  const guidanceOptional = hooklessPlugin && !hasManagedGuidance;
  // Codex runs a hook from hooks.json only after the user trusts it, init's own
  // included; file presence alone does not mean a hook runs.
  const codexTrust: CodexManagedHookTrust | undefined = client === 'codex' && hookFile && managedEvents.length > 0
    ? codexManagedHookTrust(hookFile, managedHookPositions(hookJson), { home, env: options.env ?? process.env })
    : undefined;
  const trustDetail = (trust: CodexManagedHookTrust) => [
    trust.untrusted.length ? `${trust.untrusted.join(', ')} untrusted` : '',
    trust.disabled.length ? `${trust.disabled.join(', ')} disabled` : '',
  ].filter(Boolean).join('; ');
  // Where Grok can load brain from (docs.x.ai/build/features/mcp-servers and
  // .../skills-plugins-marketplaces, read 2026-11-28; not yet checked in a running Grok).
  // Its config.toml files: walking from the project up to the Git root, and "a project
  // server with the same name as a user one replaces it entirely", so the nearest entry
  // is the one Grok uses. Then Claude Code and Cursor files, "merged below config.toml in
  // priority". And plugins in its plugins folders, whose enablement and rank the docs leave open.
  const grokSources = client === 'grok-build' ? await inspectGrokBrainSources(options, client, target, config, home) : undefined;
  // A brainmcp plugin or the Claude Code and Cursor files Grok also reads make a complete
  // setup on their own. With no file of init's at this scope, its config.toml and AGENTS.md
  // are optional; with some, the setup is init's and partial, and fails as before.
  const grokInitFiles = hasBrainEntry || managedEvents.length > 0 || hasManagedGuidance;
  const grokOtherSource = grokSources === undefined ? undefined
    : grokSources.inherited ? grokSources.inherited
    : grokSources.plugins.length > 0 ? `the brainmcp plugin in ${grokSources.plugins.join(', ')}`
      : grokSources.borrowed.length > 0 ? grokSources.borrowed.join(', ') : undefined;
  const grokElsewhere = grokOtherSource !== undefined && !grokInitFiles;
  // Nothing of init's at this scope while the other scope holds brain's entry: the setup lives
  // there, as a user-scope install does when doctor runs in a project at its default scope. The
  // files that install leaves out here are not missing, so doctor names the scope that has them.
  // Any file of init's here makes it a setup of this scope, and a partial one still fails.
  const otherScope = oppositeScope(options.scope);
  const otherScopeInspection = !hasBrainEntry && managedEvents.length === 0 && !hasManagedGuidance && plugin === undefined
    ? await inspectOtherMcpConfigScope(options, client)
    : undefined;
  const otherScopeConfig = !grokSources?.inherited && otherScopeInspection?.status === 'present' ? otherScopeInspection.path : undefined;
  const otherScopeDoctor = buildBrainmcpDoctorCommand({ client, scope: otherScope });

  if (plugin && client === 'cursor') {
    checks.push(...cursorPluginChecks({
      plugin,
      pluginOnlyProject,
      configPath: target.configPath,
      guidancePath: target.guidancePath,
      hasBrainEntry,
      guidance: hasManagedGuidance ? guidance : undefined,
      requestedWorkspace,
      hookFile,
      managedEvents,
      repairCommand: buildBrainmcpInitCommand({ client, scope: options.scope }),
      bindCommand: buildBrainmcpInitCommand({ client, scope: options.scope, workspaceId: requestedWorkspace }),
    }));
  } else if (plugin && isPluginHost(client)) {
    const repairCommand = buildBrainmcpInitCommand({ client, scope: options.scope });
    checks.push(['host plugin', true, `${describePluginInstall(client, plugin)} provides the brain MCP server${plugin.shipsHooks === false ? '' : ' and hooks'}${pluginOnlyProject ? ' (plugin-only; project scope not configured)' : ''}`]);
    checks.push([
      'single brain MCP source',
      pluginOwnsConfig,
      pluginOwnsConfig
        ? 'only the plugin configures brain'
        : `${target.configPath} also configures brain; preview ${repairCommand}, which removes init's entry and hooks while the plugin is enabled`,
    ]);
    // Codex skips plugin hooks the user has not trusted; init's hooks are then
    // the fallback for those events, not a duplicate.
    const skippedEvents = PLUGIN_HOOK_EVENTS.filter((event) => !pluginRunsHook(client, plugin, event));
    if (skippedEvents.length === 0) {
      // The write-back nudge is no duplicate: no plugin ships one.
      const duplicates = managedNonNudgeHookEvents(hookJson);
      const nudgeEvents = managedEvents.filter((event) => !duplicates.includes(event));
      checks.push([
        'single hook source',
        duplicates.length === 0,
        duplicates.length > 0
          ? `${hookFile} still has init's ${duplicates.join(', ')} hooks (they stand aside while the plugin's hooks run); preview ${repairCommand} to remove them`
          : nudgeEvents.length > 0
            ? `only the plugin installs BrainMCP lifecycle hooks; init's write-back nudge (${nudgeEvents.join(', ')}) runs beside them`
            : 'only the plugin installs BrainMCP hooks',
      ]);
    } else if (plugin.shipsHooks === false) {
      // The OpenAI directory package: the MCP server and a skill, complete without hooks.
      // init's hooks are optional; doctor checks them only once they are installed.
      const runningManaged = codexTrust?.trusted ?? managedEvents;
      const missing = managedEvents.length === 0 ? [] : skippedEvents.filter((event) => !managedEvents.includes(event));
      const notRunning = managedEvents.filter((event) => !runningManaged.includes(event));
      checks.push([
        'lifecycle hooks',
        missing.length === 0 && notRunning.length === 0,
        managedEvents.length === 0
          ? `the plugin ships no hooks (the OpenAI directory package: the brain MCP server and its skill), so there is no session-start orientation or capture; preview ${repairCommand} to add init's hooks for them`
          : missing.length === 0 && notRunning.length === 0
            ? `the plugin ships no hooks, so init's hooks in ${hookFile} run orientation and capture`
            : [
              'the plugin ships no hooks, and',
              notRunning.length ? ` init's ${notRunning.join(', ')} hooks in ${hookFile} are not trusted (${codexTrust ? trustDetail(codexTrust) : 'untrusted'}); trust them with /hooks in Codex` : '',
              notRunning.length && missing.length ? ', and' : '',
              missing.length ? ` init's ${missing.join(', ')} hooks are missing; preview ${repairCommand} to install them` : '',
            ].join(''),
      ]);
    } else {
      // An init hook covers a skipped event only if Codex runs it, which takes trust too.
      const runningManaged = codexTrust?.trusted ?? managedEvents;
      const uncovered = skippedEvents.filter((event) => !runningManaged.includes(event));
      const missing = uncovered.filter((event) => !managedEvents.includes(event));
      const notRunning = uncovered.filter((event) => managedEvents.includes(event));
      checks.push([
        'plugin hooks trusted',
        uncovered.length === 0,
        uncovered.length === 0
          ? `Codex skips the plugin's untrusted ${skippedEvents.join(', ')} hooks, so init's hooks in ${hookFile} run instead; trust the plugin's hooks with /hooks in Codex, then preview ${repairCommand} to remove init's`
          : [
            `Codex skips the plugin's untrusted ${uncovered.join(', ')} hooks`,
            missing.length ? ` and no init hook covers ${missing.join(', ')}` : '',
            notRunning.length ? `${missing.length ? ', and' : ' and'} init's own ${notRunning.join(', ')} hooks in ${hookFile} are not trusted either (${codexTrust ? trustDetail(codexTrust) : 'untrusted'})` : '',
            ', so orientation and capture do not run there; trust them with /hooks in Codex (or restart Codex and choose Trust all and continue)',
            missing.length ? `, or preview ${repairCommand}, which keeps init's hooks until you do` : '',
          ].join(''),
      ]);
    }
  } else {
    if (otherPlugin && isPluginHost(client)) {
      // An untouched project passes as plugin-only above; a project setup missing its entry or guidance is partial.
      const partial = options.scope === 'project' && otherPlugin.scope === 'user' && (!hasBrainEntry || !hasManagedGuidance);
      // A Cursor plugin's hooks run only for the events its hooks file defines.
      const pluginHooksRun = client !== 'cursor' || pluginHookEvents(client).some((event) => pluginRunsHook(client, otherPlugin, event));
      checks.push(['host plugin', true, [
        `${describePluginInstall(client, otherPlugin)} also loads brain; init does not yield to it at ${options.scope} scope, so doctor checks the ${options.scope}-scope setup init writes`,
        managedEvents.length > 0 && pluginHooksRun ? " (init's hooks stand aside while the plugin's run)" : '',
        partial ? `; this project has only part of it: preview ${buildBrainmcpInitCommand({ client, scope: options.scope })} to complete it, or ${brainmcpRemoveCommand(client, options.scope)} to rely on the plugin alone` : '',
      ].join('')]);
    }
    if (otherScopeConfig) {
      checks.push(['configuration placement', true, `${config === undefined ? `no ${target.configPath}` : `no brain entry in ${target.configPath}`}; brain is configured at ${otherScope} scope in ${otherScopeConfig}, so this ${options.scope} scope needs none of init's files; run ${otherScopeDoctor} to check that setup`]);
    } else if (grokElsewhere) {
      checks.push(['configuration placement', true, `${config === undefined ? `no ${target.configPath}` : `no brain entry in ${target.configPath}`}; Grok loads brain from ${grokOtherSource} (see brain sources in Grok Build), so init's entry is optional`]);
    } else {
      checks.push(['configuration placement', config !== undefined, config ? target.configPath : `missing ${target.configPath}${
        grokOtherSource ? `; init's ${[managedEvents.length > 0 ? 'hooks' : '', hasManagedGuidance ? 'guidance' : ''].filter(Boolean).join(' and ')} ${managedEvents.length > 0 && hasManagedGuidance ? 'are' : 'is'} here without its brain entry, while Grok loads brain from ${grokOtherSource}: preview ${buildBrainmcpInitCommand({ client, scope: options.scope })} to complete init's setup, or run ${brainmcpRemoveCommand(client, options.scope)} to rely on the other source` : ''
      }`]);
    }
    if (codexTrust) {
      const blocked = trustDetail(codexTrust);
      checks.push([
        'Codex hook trust',
        blocked === '',
        blocked === ''
          ? `Codex has a trust record for each of init's hooks in ${hookFile} (it still skips one /hooks shows as Modified)`
          : `Codex does not run init's hooks in ${hookFile} until you trust them: ${blocked}; trust them with /hooks in Codex (or restart Codex and choose Trust all and continue)`,
      ]);
    }
  }
  const inheritedGuidance = grokElsewhere && grokSources?.inherited
    ? join(dirname(dirname(grokSources.inherited)), 'AGENTS.md') : undefined;
  const guidancePresent = inheritedGuidance
    ? (await readText(inheritedGuidance)) !== undefined
    : guidance !== undefined || plugin !== undefined || grokElsewhere || otherScopeConfig !== undefined;
  checks.push(['guidance placement', guidancePresent, otherScopeConfig
    ? `${guidance === undefined ? `no ${target.guidancePath}` : `no managed guidance in ${target.guidancePath}`}; the ${otherScope}-scope setup keeps brain's guidance with its configuration (${otherScopeDoctor} checks it)`
    : inheritedGuidance
    ? (guidancePresent ? `Grok inherits its project guidance from ${inheritedGuidance}` : `missing ${inheritedGuidance} for the inherited Grok project setup`)
    : grokElsewhere
    ? `no managed guidance at ${target.guidancePath}; brain comes from ${grokOtherSource}, which adds no always-on guidance for Grok (Brain's skill loads when a task calls for it); preview ${buildBrainmcpInitCommand({ client, scope: options.scope })} to write it`
    : cursorPlugin && plugin && !hasManagedGuidance
    ? `no managed guidance at ${target.guidancePath}; the Cursor IDE loads the plugin's rule, and the Cursor CLI loads no plugin or user rule, so ${
      pluginRunsHook('cursor', plugin, 'sessionStart')
        ? "there the plugin's sessionStart hook adds the guidance unless a project rule or AGENTS.md has it"
        : "Cursor CLI sessions get Brain's guidance only from a project rule or AGENTS.md"}`
    : hooklessPlugin && !hasManagedGuidance
    ? `no managed guidance at ${target.guidancePath}; the plugin ships no hooks, so nothing adds the always-on guidance (its skill loads when a task calls for it); preview ${buildBrainmcpInitCommand({ client, scope: options.scope })} to write it`
    : pluginCoversGuidance
    ? `no managed guidance at ${target.guidancePath}; the plugin's SessionStart hook adds the always-on guidance${
      isPluginHost(client) && !pluginRunsHook(client, plugin, 'SessionStart') ? ' once you trust it (/hooks in Codex)' : ''}`
    : guidance ? target.guidancePath : `missing ${target.guidancePath}`]);
  if (config !== undefined && !pluginOwnsConfig && !grokElsewhere && !otherScopeConfig) {
    try {
      if (target.format === 'jsonc') {
        const json = parseJsonc(config);
        const server = (json[target.rootKey] as Record<string, unknown> | undefined)?.brain as {
          auth?: { CLIENT_ID?: string };
          type?: string;
          url?: string;
          serverUrl?: string;
          oauth?: { clientId?: string };
          tools?: unknown;
        } | undefined;
        const result = describeMcpServerConfig(client, options.scope, server);
        checks.push(['configuration syntax and endpoint', result.ok, result.detail]);
      } else {
        // The same splitter as init/remove, so a following `[[array]]` table
        // ends the section and its keys never count for Brain's tables.
        const sections = splitTomlSections(config);
        const servers = sections.filter((section) => section.name === 'mcp_servers.brain');
        const oauth = sections.filter((section) => section.name === 'mcp_servers.brain.oauth');
        if (client === 'grok-build') {
          // Grok Build: URL only, OAuth through dynamic client registration.
          const urlOnly = servers.length === 1 && !servers[0]!.isArray && tomlValueIs(servers[0]!.body, 'url', BRAIN_MCP_ENDPOINT);
          const disabled = urlOnly && grokBrainState(config) === 'disabled';
          checks.push([
            'configuration syntax and endpoint',
            urlOnly && !disabled,
            disabled
              ? `[mcp_servers.brain] in ${target.configPath} has enabled = false, so Grok does not load it; delete that line, or turn brain on in /mcps`
              : urlOnly ? `brain TOML block at ${BRAIN_MCP_ENDPOINT}` : `missing [mcp_servers.brain] with url = "${BRAIN_MCP_ENDPOINT}"`,
          ]);
        } else {
          const hasStableCodexOAuth = servers.length === 1 && oauth.length === 1 &&
            !servers[0]!.isArray && !oauth[0]!.isArray &&
            tomlValueIs(servers[0]!.body, 'url', BRAIN_MCP_ENDPOINT) &&
            tomlValueIs(servers[0]!.body, 'oauth_resource', BRAIN_MCP_ENDPOINT) &&
            tomlValueIs(oauth[0]!.body, 'client_id', MCP_OAUTH_CLIENT_IDS.codex);
          checks.push([
            'configuration syntax and endpoint',
            hasStableCodexOAuth,
            hasStableCodexOAuth ? 'brain TOML block with stable Codex OAuth client' : 'missing canonical Codex OAuth client/resource',
          ]);
        }
      }
    } catch (error) {
      checks.push(['configuration syntax and endpoint', false, error instanceof Error ? error.message : String(error)]);
    }
  }
  if (guidance !== undefined && !pluginCoversGuidance && !guidanceOptional && !grokElsewhere && !otherScopeConfig) {
    const occurrences = (guidance.match(/brainmcp:managed:start/g) ?? []).length;
    const normalizedGuidance = guidance.replace(/\r\n/g, '\n');
    const ends = (guidance.match(/brainmcp:managed:end/g) ?? []).length;
    const blocks = normalizedGuidance.match(/<!-- brainmcp:managed:start[^\n]*-->[\s\S]*?<!-- brainmcp:managed:end -->/g) ?? [];
    const validMarkers = occurrences === 1 && ends === 1 && blocks.length === 1;
    checks.push(['managed guidance markers', validMarkers, validMarkers ? 'one complete managed block' : `${occurrences} starts, ${ends} ends, ${blocks.length} complete blocks`]);
    const installedWorkspace = blocks[0]?.match(/^Workspace id: (.+)$/m)?.[1]?.trim();
    // Installs from before --workspace required a UUID may bind a slug, which
    // MCP tools reject. Never suggest repeating it: init now refuses a slug.
    const slugBinding = !requestedWorkspace && installedWorkspace !== undefined && !isWorkspaceUuid(installedWorkspace);
    const expectedWorkspace = requestedWorkspace ?? installedWorkspace;
    const expectedGuidance = renderGuidance(client, expectedWorkspace).trim();
    const currentGuidance = validMarkers && blocks[0] === expectedGuidance;
    const repairCommand = slugBinding
      ? `${buildBrainmcpInitCommand({ client, scope: options.scope })} --workspace <workspace-uuid>`
      : buildBrainmcpInitCommand({ client, scope: options.scope, workspaceId: expectedWorkspace });
    checks.push([
      'managed guidance content', currentGuidance,
      currentGuidance ? `matches bundled guidance ${GUIDANCE_VERSION}` : `outdated or modified; preview repair with ${repairCommand}`,
    ]);
    checks.push(slugBinding
      ? ['workspace binding', false, `bound to a workspace slug or name, not its UUID, so agents cannot use it; rerun ${repairCommand} with the workspace UUID (\`${brainmcpCommand('whoami')}\` lists authorized workspace UUIDs after \`${brainmcpCommand('login')}\`, as does brain_workspaces_list in a connected agent)`]
      : ['workspace binding', !requestedWorkspace || guidance.includes(`Workspace id: ${requestedWorkspace}`), requestedWorkspace ? 'requested workspace binding' : 'no workspace requested']);
    if ((client === 'vscode' || client === 'copilot') && options.scope === 'user') {
      checks.push([
        'user instruction frontmatter',
        normalizedGuidance.startsWith('---\n') &&
          /^applyTo:\s*["']\*\*["']$/m.test(normalizedGuidance) &&
          normalizedGuidance.includes('\n---\n'),
        'always-on VS Code user instruction',
      ]);
    }
    if (client === 'antigravity' && options.scope === 'project') {
      checks.push([
        'workspace rule frontmatter',
        normalizedGuidance.startsWith('---\n') &&
          /^trigger:\s*always_on$/m.test(normalizedGuidance) &&
          normalizedGuidance.includes('\n---\n'),
        'always-on Antigravity workspace rule',
      ]);
    }
  }
  if (requiresSingleMcpConfigScope(client)) {
    const duplicate = otherScopeInspection ?? await inspectOtherMcpConfigScope(options, client);
    // An entry at the other scope duplicates one only when this scope has one too.
    const alone = duplicate.status === 'present' && !hasBrainEntry;
    checks.push([
      'single MCP configuration scope',
      duplicate.status === 'absent' || alone,
      alone
        ? `only the ${otherScope} scope configures brain (${duplicate.path})`
        : duplicate.status === 'present'
        ? `brain is also configured at ${duplicate.path}; keep it in only one scope`
        : duplicate.status === 'invalid'
          ? `cannot inspect ${duplicate.path}: ${duplicate.error}`
          : `no ${otherScope}-scope brain entry`,
    ]);
  }
  if (client === 'grok-build') {
    const otherHooks = await otherScopeGrokHookFile(options, client);
    checks.push([
      'single hook scope',
      !otherHooks || managedEvents.length === 0,
      otherHooks
        ? managedEvents.length > 0
          ? `${otherHooks} also holds Brain's hooks, and Grok runs user and project hooks together, so each event runs twice; run ${brainmcpRemoveCommand(client, oppositeScope(options.scope))} to keep one scope`
          : `Brain's hooks run from ${otherHooks} (${oppositeScope(options.scope)} scope) only`
        : `no Brain hooks at ${oppositeScope(options.scope)} scope`,
    ]);

    const { grokConfigs, used, replaced, borrowed, invalidBorrowed, plugins } = grokSources!;
    const inspect = '`grok inspect` shows what Grok loaded';
    const pluginNote = plugins.length === 0
      ? ''
      : `; the brainmcp plugin in ${plugins.join(', ')} also defines brain, and xAI's docs say neither whether Grok has it enabled nor how it ranks against config.toml (${inspect})`;
    const replacedNote = replaced.length === 0
      ? ''
      : `; it replaces the brain entr${replaced.length === 1 ? 'y' : 'ies'} in ${replaced.map((entry) => entry.path).join(', ')} (${inspect})`;
    const belowNote = borrowed.length === 0 ? '' : `; the brain entries in ${borrowed.join(', ')} rank below it`;
    let sourcesPass: boolean;
    let sourcesDetail: string;
    if (used?.state === 'enabled') {
      sourcesPass = true;
      sourcesDetail = `Grok uses the brain entry in ${used.path}${replacedNote}${belowNote}${pluginNote}`;
    } else if (used?.state === 'invalid') {
      sourcesPass = false;
      sourcesDetail = `The effective brain entry in ${used.path} needs one [mcp_servers.brain] table with url = "${BRAIN_MCP_ENDPOINT}"${replacedNote}${belowNote}`;
    } else if (used?.state === 'disabled') {
      sourcesPass = false;
      sourcesDetail = `${used.path} sets enabled = false on brain, and Grok uses that entry${replacedNote}${belowNote}, so brain is off; delete that line, or turn brain on in /mcps${pluginNote}`;
    } else if (borrowed.length > 0) {
      sourcesPass = true;
      sourcesDetail = `no config.toml defines brain, so Grok loads it from ${borrowed.join(', ')}${borrowed.length > 1 ? ` (${inspect})` : ''}${pluginNote}`;
    } else if (plugins.length > 0) {
      sourcesPass = true;
      sourcesDetail = `only the brainmcp plugin in ${plugins.join(', ')} defines brain; whether Grok has it enabled is not in any file doctor reads, so confirm with \`grok inspect\` that brain loaded`;
    } else {
      sourcesPass = false;
      sourcesDetail = `Grok finds no brain server in ${grokConfigs.filter(([, text]) => text !== undefined).map(([path]) => path).join(', ') || 'any config.toml'}, in the Claude Code and Cursor files it also reads, or in a brainmcp plugin in its plugin folders, its marketplaces or [plugins] paths (a folder passed with --plugin-dir is in no file doctor reads; ${inspect})`;
    }
    if (invalidBorrowed.length) {
      sourcesDetail += `; invalid Brain MCP definition in ${invalidBorrowed.join(', ')} (supply an HTTP endpoint or a stdio command)`;
    }
    checks.push(['brain sources in Grok Build', sourcesPass, sourcesDetail]);
  }
  if (guidance !== undefined && /brainmcp:managed:start/.test(guidance)) {
    // The block loads at both scopes, so the agent reads it twice every session.
    // Informational: nothing is removed for the user.
    const otherTarget = resolveTarget({ ...options, scope: otherScope }, targetFor(client, otherScope));
    if (otherTarget.guidancePath !== target.guidancePath) {
      const otherGuidance = await readText(otherTarget.guidancePath);
      if (otherGuidance !== undefined && /brainmcp:managed:start/.test(otherGuidance)) {
        checks.push([
          'duplicate guidance',
          true,
          `warning: the brain guidance block is installed at both ${options.scope} scope (${target.guidancePath}) and ${otherScope} scope (${otherTarget.guidancePath}), so the agent loads it twice. Keep one: delete the text between the brainmcp:managed markers from one of the two files. Doctor does not remove either`,
        ]);
      }
    }
  }
  const fetchImpl = options.fetch ?? fetch;
  const probeTimeoutMs = options.probeTimeoutMs ?? DOCTOR_PROBE_TIMEOUT_MS;
  // Probes run in parallel. Each one, body read included, has its own deadline
  // and refuses redirects (as the OAuth client does), so a silent, trickling, or
  // redirected endpoint fails its own check instead of stalling doctor.
  const probe = async (
    name: string,
    check: (request: (url: string, init: RequestInit) => Promise<Response>) => Promise<{ ok: boolean; detail: string }>
  ): Promise<[string, boolean, string]> => {
    try {
      const result = await withRequestDeadline(probeTimeoutMs, undefined, (signal) =>
        check((url, init) => fetchImpl(url, { ...init, redirect: 'error', signal })));
      return [name, result.ok, result.detail];
    } catch (error) {
      return [name, false, probeFailureDetail(error, probeTimeoutMs)];
    }
  };
  const apiOriginCheck = checkCompanionApiTarget();
  const networkChecks: Array<Promise<[string, boolean, string, string?]>> = [
    ...([
      ['OAuth issuer discovery', BRAIN_OAUTH_AUTH_METADATA_CANONICAL_URL],
      ['OAuth issuer compatibility alias', BRAIN_OAUTH_AUTH_METADATA_URL],
    ] as const).map(([name, url]) => probe(name, async (request) => {
      const discovery = await request(url, { headers: { accept: 'application/json' } });
      return discovery.ok
        ? validateOAuthAuthorizationMetadata(await discovery.json())
        : { ok: false, detail: `HTTP ${discovery.status}` };
    })),
    ...([
      ['OAuth resource discovery', BRAIN_OAUTH_RESOURCE_METADATA_URL],
      ['OAuth resource compatibility alias', BRAIN_OAUTH_RESOURCE_METADATA_COMPAT_URL],
    ] as const).map(([name, url]) => probe(name, async (request) => {
      const discovery = await request(url, { headers: { accept: 'application/json' } });
      return discovery.ok
        ? validateOAuthProtectedResourceMetadata(await discovery.json())
        : { ok: false, detail: `HTTP ${discovery.status}` };
    })),
    probe('endpoint challenge', async (request) => {
      const challenge = await request(BRAIN_MCP_ENDPOINT, {
        body: JSON.stringify({
          id: 1,
          jsonrpc: '2.0',
          method: 'initialize',
          params: {
            capabilities: {},
            clientInfo: { name: 'brainmcp-doctor', version: '1.0.0' },
            protocolVersion: '2025-11-25',
          },
        }),
        headers: {
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
        },
        method: 'POST',
      });
      const wwwAuthenticate = challenge.headers.get('www-authenticate') ?? '';
      const valid =
        challenge.status === 401 &&
        /^Bearer\b/i.test(wwwAuthenticate) &&
        wwwAuthenticate.includes(`resource_metadata="${BRAIN_OAUTH_RESOURCE_METADATA_URL}"`) &&
        wwwAuthenticate.includes(`scope="${BRAIN_MCP_INITIAL_SCOPES.join(' ')}"`);
      return {
        ok: valid,
        detail: valid ? `HTTP 401 → ${BRAIN_OAUTH_RESOURCE_METADATA_URL}` : `HTTP ${challenge.status}; incomplete Bearer challenge`,
      };
    }),
    // Local, but listed here to keep the established check order.
    Promise.resolve([apiOriginCheck.name, apiOriginCheck.passed, apiOriginCheck.detail, apiOriginCheck.repairGuidance]),
    probe('companion workspaces endpoint', async (request) => {
      const workspacesUrl = companionWorkspacesUrl();
      const workspaces = await request(workspacesUrl, { headers: { accept: 'application/json' } });
      const valid = workspaces.status === 401 || workspaces.status === 403;
      return {
        ok: valid,
        detail: valid
          ? `HTTP ${workspaces.status} at ${workspacesUrl}`
          : `HTTP ${workspaces.status} at ${workspacesUrl}; companion REST belongs on the API origin, not MCP`,
      };
    }),
  ];
  checks.push(...await Promise.all(networkChecks));
  const brainHome = brainHomeFor(options);
  const credCheck = await checkCredentialHealth(brainHome, { probeVault: !options.home });
  checks.push([credCheck.name, credCheck.passed, credCheck.detail, credCheck.repairGuidance]);
  const nativeCheck = checkNativeRuleSync(brainHome);
  checks.push([nativeCheck.name, nativeCheck.passed, nativeCheck.detail, nativeCheck.repairGuidance]);

  if (plugin && plugin.shipsHooks !== false) {
    checks.push(['hook runtime', true, `the plugin's hooks run its own vendored CLI${plugin.version ? ` ${plugin.version}` : ''}`]);
  }
  // Hooks init wrote beside a plugin (Codex fallbacks, the write-back nudge) run init's runtime.
  if (!plugin || managedEvents.length > 0) {
    const driftCheck = checkRuntimeDrift(cliPackageVersion(), brainHome);
    checks.push([driftCheck.name, driftCheck.passed, driftCheck.detail, driftCheck.repairGuidance]);
  }

  const consentCheck = checkConsentPreferences(brainHome);
  checks.push([consentCheck.name, consentCheck.passed, consentCheck.detail, consentCheck.repairGuidance]);

  const queueCheck = checkQueueStatus(brainHome);
  checks.push([queueCheck.name, queueCheck.passed, queueCheck.detail, queueCheck.repairGuidance]);

  if (options.scope === 'project') checks.push(checkProjectBinding(options.root, brainHome));

  // Informational: releases through 0.1.38 left `<file>.brainmcp.bak-*` copies
  // beside each changed file. They are the user's files, so nothing deletes them.
  const legacyBackups = await findLegacyBackups([target.configPath, target.guidancePath, hookFile]);
  if (legacyBackups.length > 0) {
    const shown = legacyBackups.slice(0, 5);
    checks.push([
      'legacy backups',
      true,
      `${legacyBackups.length} .brainmcp.bak-* ${legacyBackups.length === 1 ? 'copy' : 'copies'} from an earlier release beside the configuration: ${shown.join(', ')}${legacyBackups.length > shown.length ? `, and ${legacyBackups.length - shown.length} more` : ''}. BrainMCP no longer writes or deletes these; new backups go to ${getBackupsDir(brainHome)} (pruned after ${BACKUP_MAX_AGE_MS / 86_400_000} days, at most ${BACKUP_MAX_PER_FILE} per file). Delete them once you no longer need them`,
    ]);
  }

  for (const [name, passed, detail, repair] of checks) {
    options.output(`${passed ? '✓' : '✗'} ${name}: ${detail}`);
    if (repair) options.output(`  ${repair}`);
  }
  if (checks.some(([, passed]) => !passed)) throw new CliConfigurationError('BrainMCP doctor found configuration issues.');
}

/**
 * Doctor checks beside a Cursor plugin: a local install at user scope, or a
 * project init never touched (`pluginOnlyProject`). init keeps its MCP entry
 * (`keepsMcpEntryBesidePlugin`); its hooks are duplicates only for events the
 * plugin ships hooks for; its rule repeats the plugin's in the Cursor IDE
 * unless it binds a workspace or the plugin's rule is not current
 * (`cursorRuleKeepReason`).
 */
function cursorPluginChecks(input: {
  plugin: HostPluginInstall;
  pluginOnlyProject: boolean;
  configPath: string;
  guidancePath: string;
  hasBrainEntry: boolean;
  /** The guidance file's text when it holds init's managed block. */
  guidance: string | undefined;
  requestedWorkspace: string | undefined;
  hookFile: string | undefined;
  managedEvents: string[];
  repairCommand: string;
  /** init's command with the requested workspace, for a binding no rule holds. */
  bindCommand: string;
}): Array<[string, boolean, string]> {
  const { plugin, hookFile, managedEvents, repairCommand } = input;
  const events = pluginHookEvents('cursor');
  const shipped = events.filter((event) => pluginRunsHook('cursor', plugin, event));
  const notShipped = events.filter((event) => !shipped.includes(event));
  const checks: Array<[string, boolean, string]> = [[
    'host plugin',
    true,
    `${describePluginInstall('cursor', plugin)} provides the brain MCP server, rule and skill${shipped.length > 0 ? ' and lifecycle hooks' : ''}${input.pluginOnlyProject ? ' (plugin-only; project scope not configured)' : ''}`,
  ]];
  // With init's rule, the guidance checks compare its binding; the plugin's rule can carry none.
  if (input.requestedWorkspace && input.guidance === undefined) {
    checks.push(['workspace binding', false, `no rule binds workspace ${input.requestedWorkspace}: ${input.guidancePath} has no managed guidance, and the plugin's rule cannot carry a binding; preview ${input.bindCommand} to write a rule that binds it`]);
  }
  // A project init never touched has nothing of init's to compare; the single-scope check covers the user entry.
  if (input.pluginOnlyProject) return checks;
  const pluginRule = cursorPluginRuleState(plugin.path);
  const pluginRuleCurrent = pluginRule.status === 'current';
  if (!pluginRuleCurrent) {
    const staleRule = describeCursorPluginRule(pluginRule);
    checks.push(['plugin rule', input.guidance !== undefined, input.guidance !== undefined
      ? `${staleRule}, so init keeps its rule in ${input.guidancePath} for the Cursor IDE; update the plugin, then rerun ${repairCommand}`
      : `${staleRule}, and ${input.guidancePath} has no managed guidance, so Cursor IDE sessions get older guidance or none; update the plugin, or preview ${repairCommand} to write init's rule beside it`]);
  }
  checks.push(['brain MCP source', true, input.hasBrainEntry
    ? `${input.configPath} configures brain too; Cursor runs one server per URL and prefers this entry, so it hides the plugin's plugin-brainmcp-brain (seen on Cursor 3.32.10; earlier versions may run both). init keeps this entry beside the plugin`
    : "only the plugin configures brain (plugin-brainmcp-brain), which needs its own sign-in"]);
  if (notShipped.length === 0) {
    checks.push([
      'single hook source',
      managedEvents.length === 0,
      managedEvents.length > 0
        ? `${hookFile} still has init's ${managedEvents.join(', ')} hooks (they stand aside while the plugin's hooks run); preview ${repairCommand} to remove them`
        : 'only the plugin installs BrainMCP hooks',
    ]);
  } else {
    // Like the hookless Codex directory package: complete without hooks, and init's hooks are checked once installed.
    const missing = managedEvents.length === 0 ? [] : notShipped.filter((event) => !managedEvents.includes(event));
    const pluginHooks = shipped.length === 0 ? 'the plugin ships no hooks' : `the plugin ships no ${notShipped.join(', ')} hooks`;
    // A plugin that ships some hooks leaves the others to init's; with none of
    // init's those events run no Brain hook. A hookless plugin passes either way.
    const uncovered = managedEvents.length === 0 && shipped.length > 0;
    checks.push([
      'lifecycle hooks',
      missing.length === 0 && !uncovered,
      managedEvents.length === 0
        ? `${pluginHooks}, and ${hookFile} has none of init's, so ${shipped.length === 0 ? 'there is no session-start orientation or capture' : 'those events run no Brain hook'}; preview ${repairCommand} to add init's hooks`
        : missing.length === 0
          ? `${pluginHooks}, so init's hooks in ${hookFile} run them${shipped.length > 0 ? "; init's other hooks stand aside while the plugin's run" : ''}`
          : `${pluginHooks}, and init's ${missing.join(', ')} hooks are missing from ${hookFile}; preview ${repairCommand} to install them`,
    ]);
  }
  if (input.guidance !== undefined) {
    const bindsWorkspace = Boolean(input.requestedWorkspace ?? boundWorkspaceIn(input.guidance));
    checks.push([
      'single rule',
      bindsWorkspace || !pluginRuleCurrent,
      bindsWorkspace
        ? `${input.guidancePath} keeps init's guidance for its workspace binding, which the plugin's rule cannot carry; the Cursor IDE loads both rules`
        : !pluginRuleCurrent
          ? `${input.guidancePath} keeps init's guidance while the plugin's rule is not current; the Cursor IDE loads both rules`
          : `${input.guidancePath} holds init's guidance, and the Cursor IDE loads it beside the plugin's rule, so the agent reads it twice (the Cursor CLI loads neither); preview ${repairCommand} to remove it`,
    ]);
  }
  return checks;
}

const SINGLE_SCOPE_MCP_CLIENTS = new Set<ClientId>([
  'antigravity',
  'codex',
  'copilot',
  'cursor',
  // Grok Build loads user and project hooks together, so init's capture hooks in both scopes would run twice.
  'grok-build',
  'vscode',
]);

type OtherScopeInspection =
  | { path: string; status: 'absent' }
  | { path: string; status: 'present' }
  | { error: string; path: string; status: 'invalid' };

function requiresSingleMcpConfigScope(client: ClientId): boolean {
  return SINGLE_SCOPE_MCP_CLIENTS.has(client);
}

function oppositeScope(scope: Scope): Scope {
  return scope === 'project' ? 'user' : 'project';
}

async function inspectOtherMcpConfigScope(
  options: CommandOptions,
  client: ClientId
): Promise<OtherScopeInspection> {
  const otherScope = oppositeScope(options.scope);
  const currentTarget = resolveTarget(options, targetFor(client, options.scope));
  const otherTarget = resolveTarget(
    { ...options, scope: otherScope },
    targetFor(client, otherScope)
  );
  if (otherTarget.configPath === currentTarget.configPath) {
    return { path: otherTarget.configPath, status: 'absent' };
  }
  const otherConfig = await readText(otherTarget.configPath);
  if (otherConfig === undefined) {
    return { path: otherTarget.configPath, status: 'absent' };
  }
  try {
    return {
      path: otherTarget.configPath,
      status: hasBrainServerConfig(otherConfig, otherTarget) ? 'present' : 'absent',
    };
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : String(error),
      path: otherTarget.configPath,
      status: 'invalid',
    };
  }
}

/** `remove` as an npx user can run it, like the init and doctor commands other messages print. */
function brainmcpRemoveCommand(client: ClientId, scope: Scope): string {
  return `npx --yes ${BRAINMCP_CLI_PACKAGE_SPEC} remove --client ${client} --scope ${scope}`;
}

async function assertSingleMcpConfigScope(
  options: CommandOptions,
  clients: readonly ClientId[]
): Promise<void> {
  for (const client of clients) {
    if (!requiresSingleMcpConfigScope(client)) continue;
    const otherScope = oppositeScope(options.scope);
    // Grok Build runs personal and project hooks together, so init's hooks left in the
    // other scope count even after its MCP entry there is gone.
    const otherHooks = await otherScopeGrokHookFile(options, client);
    if (otherHooks) {
      throw new CliConfigurationError(
        `Brain's hooks are already installed for ${clientLabel(client)} at ${otherHooks} (${otherScope} scope), and Grok Build runs user and project hooks together. ` +
        `Keep Brain in exactly one scope: run \`${brainmcpRemoveCommand(client, otherScope)} --yes\`, then retry.`
      );
    }
    const duplicate = await inspectOtherMcpConfigScope(options, client);
    if (duplicate.status === 'absent') continue;
    if (duplicate.status === 'invalid') {
      throw new CliConfigurationError(
        `Cannot inspect the existing ${clientLabel(client)} ${otherScope}-scope configuration at ${duplicate.path}: ${duplicate.error}`
      );
    }
    throw new CliConfigurationError(
      `Brain is already configured for ${clientLabel(client)} at ${duplicate.path} (${otherScope} scope). ` +
      `Keep it in exactly one scope: run \`${brainmcpRemoveCommand(client, otherScope)} --yes\`, then retry.`
    );
  }
}

/**
 * Grok Build only: the other scope's hook file when it holds hooks init wrote.
 * Grok loads personal hooks (`~/.grok/hooks/*.json`) and trusted project hooks
 * (`<project>/.grok/hooks/*.json`) together (docs.x.ai/build/features/hooks, read
 * 2026-11-28), so hooks in both scopes run every event twice. An unreadable file
 * counts when it carries init's managed tag.
 */
async function otherScopeGrokHookFile(options: CommandOptions, client: ClientId): Promise<string | undefined> {
  return client === 'grok-build' ? managedHookFileAt(options, client, oppositeScope(options.scope)) : undefined;
}

/** The client's hook file at `scope`, when it holds Brain's managed hooks. */
async function managedHookFileAt(options: CommandOptions, client: ClientId, scope: Scope): Promise<string | undefined> {
  const target = resolveTarget({ ...options, scope }, targetFor(client, scope));
  if (!target.supportsHooks || !target.hookPath) return undefined;
  const file = resolveHookFilePath(target.hookPath, { scope, home: options.home ?? homedir(), root: options.root });
  const text = await readText(file);
  if (!text?.trim()) return undefined;
  try {
    return managedHookEvents(parseJsonc(text)).length > 0 ? file : undefined;
  } catch {
    return text.includes('--managed-tag=') ? file : undefined;
  }
}

function tomlValueIs(body: string, key: string, expected: string): boolean {
  const assignments = body.split(/\r?\n/).filter((line) => new RegExp(`^\\s*${key}\\s*=`).test(line));
  // Matching quotes only: `"…'` is not a TOML string.
  return assignments.length === 1 && new RegExp(`^\\s*${key}\\s*=\\s*(["'])${expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\1\\s*(?:#.*)?$`).test(assignments[0]!);
}

/** Whether a Grok config.toml defines `[mcp_servers.brain]`, and whether `enabled = false` turns it off. */
function grokBrainState(configText: string): 'absent' | 'enabled' | 'disabled' | 'invalid' {
  const servers = splitTomlSections(configText).filter((section) => section.name === 'mcp_servers.brain');
  if (servers.length === 0) return 'absent';
  // docs.x.ai/build/settings (read 2026-11-28) shows `enabled` on a server entry; false turns it off, as in Codex.
  if (servers.length !== 1 || servers[0]!.isArray || !tomlValueIs(servers[0]!.body, 'url', BRAIN_MCP_ENDPOINT)) return 'invalid';
  return servers.some((section) => /^\s*enabled\s*=\s*false\s*(?:#.*)?$/m.test(section.body)) ? 'disabled' : 'enabled';
}

/**
 * `.grok/config.toml` files above `root` that Grok also reads: it walks from the
 * current directory up to the Git root reading each one
 * (docs.x.ai/build/features/mcp-servers, read 2026-11-28). Only existing files,
 * nearest first; none outside a Git repository or at its root.
 */
export async function grokAncestorConfigPaths(root: string): Promise<string[]> {
  const start = resolve(root);
  let gitRoot: string | undefined;
  for (let dir = start; ; dir = dirname(dir)) {
    if (await exists(join(dir, '.git'))) {
      gitRoot = dir;
      break;
    }
    if (dirname(dir) === dir) break;
  }
  if (!gitRoot || gitRoot === start) return [];
  const found: string[] = [];
  for (let dir = dirname(start); ; dir = dirname(dir)) {
    const path = join(dir, '.grok', 'config.toml');
    if (await exists(path)) found.push(path);
    if (dir === gitRoot || dirname(dir) === dir) break;
  }
  return found;
}

function usableImportedServer(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const server = value as Record<string, unknown>;
  if (server.command !== undefined) {
    return (server.type === undefined || server.type === 'stdio') && typeof server.command === 'string' && Boolean(server.command.trim()) &&
      server.url === undefined && (server.args === undefined || (Array.isArray(server.args) && server.args.every((arg) => typeof arg === 'string')));
  }
  return (server.type === undefined || server.type === 'http' || server.type === 'sse') &&
    typeof server.url === 'string' && URL.canParse(server.url) && ['https:', 'http:'].includes(new URL(server.url).protocol);
}

/**
 * Config files Grok Build also loads MCP servers from (`~/.claude.json`, project
 * `.mcp.json` and `.cursor/mcp.json`; docs.x.ai/build/features/mcp-servers, read
 * 2026-11-28) that define `brain`. Unreadable files count as absent.
 */
export async function grokCompatBrainSources(
  home: string,
  root: string,
  /** Grok's own config.toml texts (user and project); `[compat.<vendor>] mcps = false` there turns that vendor's files off. */
  grokConfigs: ReadonlyArray<string | undefined> = [],
  invalid: string[] = [],
): Promise<string[]> {
  const candidates: Array<['claude' | 'cursor', string]> = [
    ['claude', join(home, '.claude.json')],
    ['claude', resolve(root, '.mcp.json')],
    ['cursor', resolve(root, '.cursor/mcp.json')],
  ];
  const found: string[] = [];
  for (const [vendor, path] of candidates) {
    if (grokConfigs.some((text) => text !== undefined && grokCompatMcpsDisabled(text, vendor))) continue;
    const text = await readText(path);
    if (!text?.trim()) continue;
    try {
      const servers = parseJsonc(text).mcpServers;
      if (servers && typeof servers === 'object' && !Array.isArray(servers) && Object.hasOwn(servers, 'brain')) {
        const entry = (servers as Record<string, unknown>).brain;
        (usableImportedServer(entry) ? found : invalid).push(path);
      }
    } catch {
      // A config Grok cannot parse gives it no brain server either.
    }
  }
  return found;
}

/**
 * Where Grok Build can load brain from, for doctor's `brain sources in Grok Build`
 * check and for the config.toml and AGENTS.md checks a plugin or another host's
 * files make optional: its config.toml files in precedence order (project, the
 * folders above it, user), the brain entries in them (`used` first), the Claude
 * Code and Cursor files it also reads, and brainmcp plugins.
 */
async function inspectGrokBrainSources(options: CommandOptions, client: ClientId, target: ReturnType<typeof resolveTarget>, config: string | undefined, home: string) {
  const otherScopeTarget = resolveTarget({ ...options, scope: oppositeScope(options.scope) }, targetFor(client, oppositeScope(options.scope)));
  const userConfigPath = options.scope === 'user' ? target.configPath : otherScopeTarget.configPath;
  const projectConfigPath = options.scope === 'project' ? target.configPath : otherScopeTarget.configPath;
  const readConfig = async (path: string): Promise<string | undefined> => path === target.configPath ? config : readText(path);
  // A dotfiles repository at home makes the user config an ancestor too; list it once.
  const ancestorPaths = (await grokAncestorConfigPaths(options.root))
    .filter((path) => path !== userConfigPath && path !== projectConfigPath);
  const grokConfigs: Array<[string, string | undefined]> = await Promise.all(
    [projectConfigPath, ...ancestorPaths, userConfigPath].map(async (path): Promise<[string, string | undefined]> => [path, await readConfig(path)]),
  );
  const entries: Array<{ path: string; state: 'enabled' | 'disabled' | 'invalid' }> = [];
  for (const [path, text] of grokConfigs) {
    if (text === undefined) continue;
    try {
      const state = grokBrainState(text);
      if (state !== 'absent') entries.push({ path, state });
    } catch {
      // Unparseable: the doctor run for that file's scope reports it.
    }
  }
  const [used, ...replaced] = entries;
  const inherited = options.scope === 'project' && used?.state === 'enabled' && ancestorPaths.includes(used.path) ? used.path : undefined;
  const invalidBorrowed: string[] = [];
  const borrowed = await grokCompatBrainSources(home, options.root, grokConfigs.map(([, text]) => text), invalidBorrowed);
  const userConfig = grokConfigs.find(([path]) => path === userConfigPath)?.[1];
  const plugins = await grokBrainPlugins(
    [dirname(projectConfigPath), dirname(userConfigPath)].map((dir) => join(dir, 'plugins')),
    userConfig === undefined ? [] : grokConfiguredPluginPaths(userConfig, dirname(userConfigPath), home),
  );
  return { grokConfigs, used, replaced, inherited, borrowed, invalidBorrowed, plugins };
}

/**
 * The folders `[plugins] paths` in `~/.grok/config.toml` adds to Grok's plugin search
 * (docs.x.ai/build/features/skills-plugins-marketplaces, read 2026-11-29, names the key
 * but shows no example): the strings of a `paths = [...]` array, read with TOML's string
 * and comment rules, so a commented-out entry is not one and a folder name may hold
 * brackets. `~/` is the home folder; the docs do not say what a relative path is
 * relative to, so it is read from the config file's folder. Unparseable config gives none.
 */
export function grokConfiguredPluginPaths(configText: string, configDir: string, home: string): string[] {
  try {
    const section = splitTomlSections(configText).find((candidate) => candidate.name === 'plugins' && !candidate.isArray);
    const list = section === undefined ? undefined : tomlStringArray(section.body, 'paths');
    return (list ?? []).filter(Boolean)
      .map((value) => (value === '~' ? home : value.startsWith('~/') ? join(home, value.slice(2)) : resolve(configDir, value)));
  } catch {
    return [];
  }
}

/**
 * BrainMCP plugin folders Grok can load: under its plugin folders (`~/.grok/plugins`
 * and a project's `.grok/plugins`, four folders down, skipping hidden folders and
 * node_modules), at each plugin source a marketplace in `<plugins>/marketplaces/*`
 * lists in `.grok-plugin/marketplace.json` (BrainMCP's own lists one five folders
 * down), and in or under each of `extraPaths` (`[plugins] paths`). A match is a
 * `.grok-plugin/plugin.json` named `brainmcp` whose `.mcp.json` defines brain.
 * A folder passed with `--plugin-dir` is in no file doctor reads.
 */
export async function grokBrainPlugins(pluginDirs: readonly string[], extraPaths: readonly string[] = []): Promise<string[]> {
  const found = new Set<string>();
  const visit = async (dir: string, depth: number): Promise<void> => {
    const manifest = await readText(join(dir, '.grok-plugin', 'plugin.json'));
    if (manifest !== undefined) {
      try {
        const servers = parseJsonc((await readText(join(dir, '.mcp.json'))) ?? '{}').mcpServers;
        if (parseJsonc(manifest).name === 'brainmcp' && servers && typeof servers === 'object' && !Array.isArray(servers) &&
          usableImportedServer((servers as Record<string, unknown>).brain)) found.add(dir);
      } catch {
        // A plugin Grok cannot parse gives it no brain server either.
      }
      return;
    }
    if (depth === 0) return;
    for (const child of await subfolders(dir)) await visit(join(dir, child), depth - 1);
  };
  const subfolders = async (dir: string): Promise<string[]> => {
    try {
      return (await readdir(dir, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules')
        .map((entry) => entry.name)
        .sort();
    } catch {
      return [];
    }
  };
  // A local source in a marketplace's catalog, kept inside that marketplace's folder.
  const catalogSources = async (marketplace: string): Promise<string[]> => {
    try {
      const catalog = parseJsonc((await readText(join(marketplace, '.grok-plugin', 'marketplace.json'))) ?? '{}');
      const listed = Array.isArray(catalog.plugins) ? catalog.plugins as Array<Record<string, unknown>> : [];
      return listed.flatMap((plugin) => {
        const source = plugin?.source as unknown;
        const relativePath = typeof source === 'string' ? source
          : source && typeof source === 'object' && typeof (source as { path?: unknown }).path === 'string' ? (source as { path: string }).path : undefined;
        if (!relativePath) return [];
        const dir = resolve(marketplace, relativePath);
        const inside = relative(marketplace, dir);
        return inside && !inside.startsWith('..') && !isAbsolute(inside) ? [dir] : [];
      });
    } catch {
      return [];
    }
  };
  for (const dir of new Set(pluginDirs.map((pluginDir) => resolve(pluginDir)))) {
    await visit(dir, 4);
    const marketplaces = join(dir, 'marketplaces');
    for (const name of await subfolders(marketplaces)) {
      for (const source of await catalogSources(join(marketplaces, name))) await visit(source, 0);
    }
  }
  for (const dir of new Set(extraPaths.map((extraPath) => resolve(extraPath)))) await visit(dir, 4);
  return [...found];
}

/** Whether a Grok config.toml has `[compat.<vendor>]` with `mcps = false`. Unparseable config counts as not disabled. */
export function grokCompatMcpsDisabled(configText: string, vendor: 'claude' | 'cursor'): boolean {
  try {
    return splitTomlSections(configText).some((section) =>
      section.name === `compat.${vendor}` && !section.isArray && /^\s*mcps\s*=\s*false\s*(?:#.*)?$/m.test(section.body));
  } catch {
    return false;
  }
}

function hasBrainServerConfig(
  config: string,
  target: ReturnType<typeof resolveTarget>
): boolean {
  if (target.format === 'toml') {
    // Real header lines only (`[…]` or `[[…]]`); a commented-out header is absent.
    return splitTomlSections(config).some((section) => section.name === 'mcp_servers.brain');
  }
  // A blank JSON config configures nothing; it must not block init or remove.
  if (!config.trim()) return false;
  const json = parseJsonc(config);
  const servers = json[target.rootKey];
  return Boolean(
    servers &&
    typeof servers === 'object' &&
    !Array.isArray(servers) &&
    Object.prototype.hasOwnProperty.call(servers, 'brain')
  );
}

function probeFailureDetail(error: unknown, timeoutMs: number): string {
  if (error instanceof RequestDeadlineError) return `Request timed out after ${timeoutMs} ms`;
  if (!(error instanceof Error)) return String(error);
  // undici reports transport failures, including a refused redirect, as
  // `fetch failed` with the reason (for example "unexpected redirect") as `cause`.
  const cause = error.cause instanceof Error ? error.cause.message : undefined;
  return cause && cause !== error.message ? `${error.message} (${cause})` : error.message;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function validateOAuthAuthorizationMetadata(
  value: unknown
): { ok: true; detail: string } | { ok: false; detail: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, detail: 'response was not valid authorization-server metadata' };
  }
  const metadata = value as Record<string, unknown>;
  const requiredScopes = [...BRAIN_MCP_INITIAL_SCOPES, 'offline_access'];
  const scopesSupported = metadata.scopes_supported;
  const valid =
    metadata.issuer === BRAIN_OAUTH_ISSUER &&
    metadata.authorization_endpoint === `${BRAIN_OAUTH_ISSUER}/oauth2/authorize` &&
    metadata.token_endpoint === `${BRAIN_OAUTH_ISSUER}/oauth2/token` &&
    metadata.registration_endpoint === `${BRAIN_OAUTH_ISSUER}/oauth2/register` &&
    metadata.authorization_response_iss_parameter_supported === true &&
    isStringArray(metadata.code_challenge_methods_supported) &&
    metadata.code_challenge_methods_supported.includes('S256') &&
    isStringArray(metadata.response_types_supported) &&
    metadata.response_types_supported.includes('code') &&
    isStringArray(metadata.grant_types_supported) &&
    metadata.grant_types_supported.includes('authorization_code') &&
    metadata.grant_types_supported.includes('refresh_token') &&
    isStringArray(scopesSupported) &&
    requiredScopes.every((scope) => scopesSupported.includes(scope));
  return valid
    ? { ok: true, detail: `${BRAIN_OAUTH_ISSUER} (PKCE, DCR, refresh)` }
    : {
        ok: false,
        detail: 'metadata must advertise the Brain issuer, authorize/token/register endpoints, S256 PKCE, code + refresh grants, iss, and Brain scopes',
      };
}

function validateOAuthProtectedResourceMetadata(
  value: unknown
): { ok: true; detail: string } | { ok: false; detail: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, detail: 'response was not valid protected-resource metadata' };
  }
  const metadata = value as Record<string, unknown>;
  const scopesSupported = metadata.scopes_supported;
  const valid =
    metadata.resource === BRAIN_MCP_ENDPOINT &&
    isStringArray(metadata.authorization_servers) &&
    metadata.authorization_servers.includes(BRAIN_OAUTH_ISSUER) &&
    isStringArray(scopesSupported) &&
    BRAIN_MCP_INITIAL_SCOPES.every((scope) => scopesSupported.includes(scope));
  return valid
    ? { ok: true, detail: BRAIN_MCP_ENDPOINT }
    : {
        ok: false,
        detail: 'metadata must identify the Brain resource, issuer, and initial read scopes',
      };
}

function describeMcpServerConfig(
  client: ClientId,
  scope: Scope,
  server:
    | {
        auth?: { CLIENT_ID?: string };
        oauth?: { clientId?: string };
        serverUrl?: string;
        tools?: unknown;
        type?: string;
        url?: string;
      }
    | undefined
): { ok: true; detail: string } | { ok: false; detail: string } {
  if (client === 'antigravity') return describeAntigravityServerConfig(server);
  if (!server || server.url !== BRAIN_MCP_ENDPOINT) {
    return { ok: false, detail: server?.url ?? 'brain server missing' };
  }
  if ((client === 'claude-code' || client === 'vscode' || client === 'copilot') && server.type !== 'http') {
    return { ok: false, detail: `${clientLabel(client)} requires type "http"` };
  }
  if (client === 'cursor' && server.auth?.CLIENT_ID !== MCP_OAUTH_CLIENT_IDS.cursor) {
    return {
      ok: false,
      detail: `Cursor requires auth.CLIENT_ID "${MCP_OAUTH_CLIENT_IDS.cursor}"`,
    };
  }
  if (client === 'generic' && server.auth?.CLIENT_ID !== MCP_OAUTH_CLIENT_IDS.generic) {
    return {
      ok: false,
      detail: `Generic MCP requires auth.CLIENT_ID "${MCP_OAUTH_CLIENT_IDS.generic}"`,
    };
  }
  if (
    client === 'copilot' &&
    scope === 'user' &&
    (!Array.isArray(server.tools) || !server.tools.includes('*'))
  ) {
    return { ok: false, detail: 'GitHub Copilot CLI user config requires tools: ["*"]' };
  }
  return { ok: true, detail: server.url };
}

async function plannedChanges(
  options: CommandOptions,
  client: ClientId,
  workspace: string | undefined,
  mode: 'init' | 'remove',
  /** An enabled host plugin that replaces init's MCP entry and hooks (init only). */
  plugin?: HostPluginInstall
): Promise<PlannedChange[]> {
  const target = resolveTarget(options, targetFor(client, options.scope));
  const [config, guidance] = await Promise.all([readText(target.configPath), readText(target.guidancePath)]);
  const besidePlugin = mode === 'init' && plugin !== undefined;
  // With the plugin enabled, init takes back the MCP entry and hooks it wrote,
  // so the host loads Brain only once. It keeps the guidance block, which a
  // Claude Code or Codex plugin cannot write. Cursor differs: init keeps its MCP
  // entry (`keepsMcpEntryBesidePlugin`), and the plugin ships its own rule, so
  // init drops its rule unless it binds a workspace or the plugin's rule is
  // not current (`cursorRuleKeepReason`).
  const configMode: 'init' | 'remove' = besidePlugin && !keepsMcpEntryBesidePlugin(client) ? 'remove' : mode;
  const dropsCursorRule = besidePlugin && client === 'cursor' && cursorRuleKeepReason(plugin!, workspace, guidance) === undefined;
  // Codex skips plugin hooks until the user trusts them, and a Cursor plugin may
  // ship no hooks (or not every event's), so init keeps writing its own hooks
  // until the plugin runs them all; each one stands aside once its plugin twin
  // runs. No plugin ships the write-back nudge, so a requested nudge stays
  // beside a plugin that runs every other hook ('nudge': only the nudge's hooks).
  const hookMode: HookMode =
    besidePlugin && isPluginHost(client) && !pluginRunsAllHooks(client, plugin!)
      ? 'init'
      : mode === 'init' && keepsNudgeBesidePlugin(options, client, plugin) ? 'nudge' : besidePlugin ? 'remove' : mode;
  let preserveSharedGuidance = false;
  let preserveSharedConfig = false;
  if (mode === 'remove') {
    // Some hosts deliberately share one instruction file (VS Code/Copilot at
    // user scope; Codex/generic at project scope). Removing one target must not
    // erase guidance while another distinct config still owns Brain.
    for (const siblingClient of BRAINMCP_CLI_CLIENTS) {
      if (siblingClient === client) continue;
      const siblingTarget = resolveTarget(options, targetFor(siblingClient, options.scope));
      if (
        siblingTarget.guidancePath !== target.guidancePath ||
        siblingTarget.configPath === target.configPath
      ) {
        continue;
      }
      const siblingConfig = await readText(siblingTarget.configPath);
      if (siblingConfig !== undefined) {
        try {
          if (hasBrainServerConfig(siblingConfig, siblingTarget)) {
            preserveSharedGuidance = true;
            break;
          }
        } catch {
          // Ignore malformed sibling host configs so removing this client is not blocked.
        }
      }
    }
  }
  if (configMode === 'remove') {
    // Claude Code and Copilot CLI intentionally share the portable project
    // `.mcp.json` entry, whose schema is identical. Their separate managed
    // instruction files tell us whether the sibling setup still needs it.
    if (
      options.scope === 'project' &&
      (client === 'claude-code' || client === 'copilot')
    ) {
      const siblingClient: ClientId = client === 'claude-code' ? 'copilot' : 'claude-code';
      const siblingTarget = resolveTarget(options, targetFor(siblingClient, 'project'));
      const siblingGuidance = await readText(siblingTarget.guidancePath);
      preserveSharedConfig = Boolean(siblingGuidance?.includes('brainmcp:managed:start'));
    }
  }
  const changes: PlannedChange[] = [
    {
      path: target.configPath,
      before: config,
      after: configMode === 'init'
        ? target.format === 'toml' ? upsertTomlBlock(config, client) : upsertJsonServer(config, client, target.rootKey, options.scope)
        : preserveSharedConfig
          ? config
          : target.format === 'toml' ? removeTomlBlock(config) : removeJsonServer(config, target.rootKey),
    },
    {
      path: target.guidancePath,
      before: guidance,
      after: dropsCursorRule
        ? removeGuidance(guidance, client, options.scope)
        : mode === 'init'
        ? upsertGuidance(guidance, client, options.scope, workspace)
        : preserveSharedGuidance ? guidance : removeGuidance(guidance, client, options.scope),
    },
  ];
  if (client === 'antigravity' && options.scope === 'user') {
    const stalePath = join(options.home ?? homedir(), '.gemini/config/AGENTS.md');
    if (stalePath !== target.guidancePath) {
      const stale = await readText(stalePath);
      if (stale?.includes('brainmcp:managed:start')) {
        changes.push({
          path: stalePath,
          before: stale,
          after: removeMarkdownBlock(stale),
        });
      }
    }
  }

  const hookChanges = await plannedHookChanges(options, client, target, hookMode, mode === 'remove');
  changes.push(...hookChanges);

  return changes;
}

/**
 * Where a host's hook config lives. Codex user scope already resolved an
 * absolute path under CODEX_HOME; any other path is relative to the user's home
 * or the project root. `isAbsolute` (not a leading `/`) keeps Windows drive and
 * UNC paths from being joined onto home a second time. `pathApi` exists so tests
 * can apply Windows rules on any platform.
 */
export function resolveHookFilePath(
  hookPath: string,
  input: { scope: Scope; home: string; root: string },
  pathApi: Pick<typeof import('node:path'), 'isAbsolute' | 'join' | 'resolve'> = { isAbsolute, join, resolve }
): string {
  if (pathApi.isAbsolute(hookPath)) return hookPath;
  return input.scope === 'user'
    ? pathApi.join(input.home, hookPath)
    : toAbsolute(input.root, hookPath, pathApi);
}

/** `init` writes all managed hooks, `nudge` only the write-back nudge's, `remove` none. */
type HookMode = 'init' | 'nudge' | 'remove';

async function plannedHookChanges(
  options: CommandOptions,
  client: ClientId,
  target: ReturnType<typeof resolveTarget>,
  mode: HookMode,
  removeLocalRuleHook = false
): Promise<PlannedChange[]> {
  if (!target.supportsHooks || !target.hookPath) return [];
  if (mode !== 'remove' && options.noHooks) return [];

  const home = options.home ?? homedir();
  const hookFilePath = resolveHookFilePath(target.hookPath, { scope: options.scope, home, root: options.root });
  const existingHook = await readText(hookFilePath);
  if (mode === 'remove') {
    const removals: PlannedChange[] = [];
    const after = removeManagedHooksText(client, existingHook);
    if (after !== existingHook) removals.push({ path: hookFilePath, before: existingHook, after });
    if (removeLocalRuleHook && client === 'claude-code' && options.scope === 'project') {
      const binding = readProjectWorkspaceId(options.root);
      const localRoot = binding.configPath ? dirname(binding.configPath) : options.root;
      const localHookPath = resolveHookFilePath('.claude/settings.local.json', { scope: 'project', home, root: localRoot });
      if (localHookPath !== hookFilePath) {
        const existingLocal = await readText(localHookPath);
        try {
          const afterLocal = removeManagedHooksText(client, existingLocal);
          if (afterLocal !== existingLocal) removals.push({ path: localHookPath, before: existingLocal, after: afterLocal });
        } catch {
          // Ignore unrelated malformed settings.local.json so removing Claude Code config is not blocked.
        }
      }
    }
    return removals;
  }

  const bundle = loadPackagedRuntimeBundle();
  if (!bundle) {
    throw new CliConfigurationError('The packaged BrainMCP hook runtime is missing. Reinstall or rebuild the CLI before enabling hooks.');
  }

  const brainHome = brainHomeFor(options);
  const version = cliPackageVersion();
  const runtimePath = getVersionedRuntimePath(version, brainHome);
  // Hook commands run the version-independent shim, so they stay byte-identical
  // across upgrades (Codex re-asks for trust when a hook command changes). The
  // versioned runtime is written first; the shim then points at it.
  const shimPath = getRuntimeShimPath(brainHome);
  // Project hook files are committed, so they name no path from this home. User
  // ones stay on the shim's path, which keeps their commands, and Codex's trust
  // in them, unchanged.
  const hookRuntime = options.scope === 'project' ? PROJECT_HOOK_RUNTIME : shimPath;

  const changes: PlannedChange[] = [];
  const existingRuntime = await readText(runtimePath);
  if (existingRuntime !== bundle) {
    // A generated bundle of about 4,000 lines: a diff would bury the config changes.
    changes.push({ path: runtimePath, before: existingRuntime, after: bundle, summarizePreview: true });
  }
  const shim = renderRuntimeShim(version);
  const existingShim = await readText(shimPath);
  if (existingShim !== shim) {
    changes.push({ path: shimPath, before: existingShim, after: shim, backup: false });
  }

  const parsed: unknown = existingHook?.trim() ? parseJsonc(existingHook) : {};
  const next = mode === 'nudge'
    ? upsertClaudeNudgeHooks(parsed, hookRuntime)
    : client === 'claude-code'
      ? upsertClaudeManagedHooks(parsed, hookRuntime, { enableNudge: Boolean(options.writeBackNudge) })
      : client === 'cursor'
        ? upsertCursorManagedHooks(parsed, hookRuntime)
        : client === 'codex'
          ? upsertCodexManagedHooks(parsed, hookRuntime)
          : client === 'grok-build'
            ? upsertGrokBuildManagedHooks(parsed, hookRuntime)
            : upsertVsCodeManagedHooks(parsed, hookRuntime);

  const eventNames =
    client === 'claude-code'
      ? ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'PreCompact', 'SessionEnd', 'Stop']
      : client === 'cursor'
        ? [...CURSOR_PLUGIN_HOOK_EVENTS]
        : client === 'codex'
          ? ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'PreCompact', 'SessionEnd']
          : client === 'grok-build'
            ? [...GROK_BUILD_HOOK_EVENTS]
            : ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'PreCompact'];
  const nextHooks = hookMap(next);
  let after = existingHook ?? '{}\n';
  if (client === 'cursor') {
    after = upsertJsoncPath(after, ['version'], 1);
  }
  for (const eventName of eventNames) {
    const value = nextHooks[eventName];
    after = value === undefined
      ? removeJsoncPath(after, ['hooks', eventName])
      : upsertJsoncPath(after, ['hooks', eventName], value);
  }

  if (existingHook !== after) {
    changes.push({ path: hookFilePath, before: existingHook, after });
  }

  return changes;
}

function hookMap(root: unknown): Record<string, unknown> {
  const hooks = root && typeof root === 'object' && !Array.isArray(root)
    ? (root as Record<string, unknown>).hooks
    : undefined;
  return hooks && typeof hooks === 'object' && !Array.isArray(hooks)
    ? (hooks as Record<string, unknown>)
    : {};
}

/**
 * A hook file's text after `remove`. A missing or blank file, or one without a
 * BrainMCP-managed entry, is returned unchanged: remove never touches a file it
 * did not write to. Only events that lost a managed entry are rewritten, so
 * other hooks keep their text, and an emptied `hooks` object is dropped. The
 * file is deleted only when what remains is what init creates from nothing:
 * `{}`, or `{ "version": 1 }` for Cursor.
 */
function removeManagedHooksText(client: ClientId, existing: string | undefined): string | undefined {
  if (!existing?.trim()) return existing;
  const parsed = parseJsonc(existing);
  const events = managedHookEvents(parsed);
  if (events.length === 0) return existing;

  const nextHooks = hookMap(
    client === 'claude-code'
      ? removeClaudeManagedHooks(parsed)
      : client === 'cursor'
        ? removeCursorManagedHooks(parsed)
        : client === 'codex'
          ? removeCodexManagedHooks(parsed)
          : client === 'grok-build'
            ? removeGrokBuildManagedHooks(parsed)
            : removeVsCodeManagedHooks(parsed)
  );
  let after = existing;
  for (const eventName of events) {
    const value = nextHooks[eventName];
    after = value === undefined
      ? removeJsoncPath(after, ['hooks', eventName])
      : upsertJsoncPath(after, ['hooks', eventName], value);
  }

  const remainder = parseJsonc(after);
  const remainingHooks = remainder.hooks;
  if (
    remainingHooks && typeof remainingHooks === 'object' && !Array.isArray(remainingHooks) &&
    Object.keys(remainingHooks).length === 0
  ) {
    after = removeJsoncPath(after, ['hooks']);
    delete remainder.hooks;
  }
  const keys = Object.keys(remainder);
  const createdByInit = keys.length === 0 ||
    (client === 'cursor' && keys.length === 1 && remainder.version === 1);
  return createdByInit ? undefined : after;
}

function resolveTarget(options: CommandOptions, target: ReturnType<typeof targetFor>) {
  const home = options.home ?? homedir();
  if (options.scope === 'user' && target.client === 'codex') {
    const configuredCodexHome = (options.env ?? process.env).CODEX_HOME?.trim();
    const codexHome = configuredCodexHome ? resolve(configuredCodexHome) : join(home, '.codex');
    return {
      ...target,
      configPath: join(codexHome, 'config.toml'),
      guidancePath: join(codexHome, 'AGENTS.md'),
      hookPath: join(codexHome, 'hooks.json'),
      format: target.configFormat,
      rootKey: target.configRootKey,
    };
  }
  if (options.scope === 'user' && target.client === 'grok-build') {
    // Grok's home is $GROK_HOME, else ~/.grok (the grok package's postinstall
    // mirrors the binary's grok_home()).
    const configuredGrokHome = (options.env ?? process.env).GROK_HOME?.trim();
    const grokHome = configuredGrokHome ? resolve(configuredGrokHome) : join(home, '.grok');
    return {
      ...target,
      configPath: join(grokHome, 'config.toml'),
      guidancePath: join(grokHome, 'AGENTS.md'),
      hookPath: join(grokHome, 'hooks', 'brainmcp.json'),
      format: target.configFormat,
      rootKey: target.configRootKey,
    };
  }
  if (options.scope === 'user' && target.client === 'claude-code') {
    // With CLAUDE_CONFIG_DIR set, Claude Code keeps `.claude.json` in that
    // directory too, beside CLAUDE.md and settings.json; plugin detection and
    // the plugin hook's guidance check read the same directory.
    const env = options.env ?? process.env;
    const configDir = claudeConfigDir({ home, env });
    return {
      ...target,
      configPath: join(env.CLAUDE_CONFIG_DIR?.trim() ? configDir : home, '.claude.json'),
      guidancePath: join(configDir, 'CLAUDE.md'),
      hookPath: join(configDir, 'settings.json'),
      format: target.configFormat,
      rootKey: target.configRootKey,
    };
  }
  const base = options.scope === 'user' ? home : options.root;
  return {
    ...target,
    configPath:
      options.scope === 'user' && target.client === 'vscode'
        ? vscodeUserConfigPath(home, options.env ?? process.env, options.platform ?? process.platform)
        : toAbsolute(base, target.configPath),
    guidancePath: toAbsolute(base, target.guidancePath),
    format: target.configFormat,
    rootKey: target.configRootKey,
  };
}

/**
 * VS Code's default user-profile `mcp.json`. Other Unix-like platforms follow
 * the XDG base directory spec, which says to ignore a relative
 * `XDG_CONFIG_HOME`. `pathApi` exists so tests can apply Windows rules on any
 * platform.
 */
export function vscodeUserConfigPath(
  home: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  pathApi: Pick<typeof import('node:path'), 'isAbsolute' | 'join'> = { isAbsolute, join }
): string {
  if (platform === 'win32') {
    return pathApi.join(env.APPDATA?.trim() || pathApi.join(home, 'AppData', 'Roaming'), 'Code', 'User', 'mcp.json');
  }
  if (platform === 'darwin') {
    return pathApi.join(home, 'Library', 'Application Support', 'Code', 'User', 'mcp.json');
  }
  const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
  return pathApi.join(
    xdgConfigHome && pathApi.isAbsolute(xdgConfigHome) ? xdgConfigHome : pathApi.join(home, '.config'),
    'Code',
    'User',
    'mcp.json'
  );
}

function upsertGuidance(
  existing: string | undefined,
  client: ClientId,
  scope: Scope,
  workspace: string | undefined
): string {
  if (existing?.startsWith('<!-- brainmcp:managed:rules:start -->')) {
    throw new CliConfigurationError('This instruction file contains synced Rules. Run brainmcp rules clean in the project before initializing guidance.');
  }
  const preamble = guidancePreamble(client, scope);
  // A guidance refresh must not silently unbind a project. Explicit --workspace
  // still replaces the old binding. Validate markers before trusting their text.
  const normalized = existing?.replace(/\r\n/g, '\n');
  const block = normalized?.match(/<!-- brainmcp:managed:start[^\n]*-->[\s\S]*?<!-- brainmcp:managed:end -->/)?.[0];
  const boundWorkspace = workspace ?? block?.match(/^Workspace id: (.+)$/m)?.[1]?.trim();
  const updated = upsertMarkdownBlock(normalized, renderGuidance(client, boundWorkspace));
  if (preamble) {
    if (!block) return `${preamble}\n\n${renderGuidance(client, workspace)}`;
    // These are dedicated Brain files, so refresh the owned header while keeping
    // user text outside a valid managed block. Old duplicated headers collapse.
    const collapsed = collapseGeneratedPreambles(updated, preamble);
    const body = collapsed.replace(/^---\n[\s\S]*?\n---\n*/, '');
    return `${preamble}\n\n${body}`;
  }
  return updated;
}

function removeGuidance(
  existing: string | undefined,
  client: ClientId,
  scope: Scope
): string | undefined {
  const preamble = guidancePreamble(client, scope);
  const removed = removeMarkdownBlock(existing);
  const normalized = preamble && removed
    ? collapseGeneratedPreambles(removed, preamble)
    : removed;
  return preamble && normalized?.trim() === preamble.trim() ? undefined : normalized;
}

function collapseGeneratedPreambles(text: string, preamble: string): string {
  const prefix = `${preamble.trimEnd()}\n\n`;
  let remainder = text;
  let count = 0;
  while (remainder.startsWith(prefix)) {
    remainder = remainder.slice(prefix.length);
    count += 1;
  }
  return count > 0 ? `${prefix}${remainder}` : text;
}

function mergeFileChanges(changes: PlannedChange[]): PlannedChange[] {
  const merged = new Map<string, PlannedChange>();
  for (const change of changes) {
    const previous = merged.get(change.path);
    if (!previous) {
      merged.set(change.path, change);
      continue;
    }
    if (previous.before !== change.before || previous.after !== change.after) {
      throw new Error(`Conflicting planned changes for ${change.path}. Configure clients individually.`);
    }
  }
  return [...merged.values()];
}

/** The generated hook runtime previews as one line (size and SHA-256); it is still written in full. */
function renderRuntimeSummary(change: FileChange): string {
  const content = change.after ?? '';
  const bytes = Buffer.byteLength(content, 'utf8');
  const sha256 = createHash('sha256').update(content, 'utf8').digest('hex');
  return `+++ ${change.path} (${change.before === undefined ? 'new' : 'updated'} BrainMCP hook runtime, ${bytes} bytes, sha256 ${sha256})`;
}

/**
 * Every planned JSON/JSONC file must still parse. The edits keep the user's
 * comments and formatting, so a slip there would otherwise write a host config
 * that the host, and every later `init`, `doctor` and `remove`, cannot read.
 */
export function assertPlannedJsonParses(changes: readonly FileChange[]): void {
  for (const change of changes) {
    if (change.after === undefined || !/\.jsonc?$/i.test(change.path)) continue;
    try {
      parseJsonc(change.after);
    } catch {
      throw new CliConfigurationError(`Refusing to write ${change.path}: the planned edit is not valid JSON/JSONC. No file was changed.`);
    }
  }
}

async function previewAndApply(changes: PlannedChange[], options: CommandOptions): Promise<void> {
  const changed = changes.filter((change) => change.before !== change.after);
  if (!changed.length) {
    options.output('BrainMCP configuration is already up to date.');
    return;
  }
  assertPlannedJsonParses(changed);
  options.output(changed.map((change) => change.summarizePreview ? renderRuntimeSummary(change) : renderDiff(change)).join('\n\n'));
  if (!options.yes && !(await options.confirm?.('Apply these changes?') ?? false)) {
    throw new Error('Aborted. Re-run with --yes after reviewing the preview.');
  }
  const brainHome = brainHomeFor(options);
  const { backups, cleanInGit } = await applyChanges(changed, { brainHome });
  options.output(['Applied changes with atomic per-file writes.', ...renderBackupReport(backups, cleanInGit, brainHome)].join('\n'));
}

/** The brain home init, doctor and remove use: `<home>/.brainmcp` under a test home, else BRAINMCP_HOME or `~/.brainmcp`. */
function brainHomeFor(options: Pick<CommandOptions, 'home'>): string {
  return options.home ? join(options.home, '.brainmcp') : getBrainHome();
}

export function renderBackupReport(
  backups: ReadonlyArray<{ path: string; backup: string }>,
  cleanInGit: readonly string[],
  brainHome: string
): string[] {
  const lines: string[] = [];
  if (backups.length) {
    lines.push(
      `Backups (to undo, copy one back over its file; kept in ${getBackupsDir(brainHome)} for ${BACKUP_MAX_AGE_MS / 86_400_000} days, at most ${BACKUP_MAX_PER_FILE} per file):`,
      ...backups.map(({ path, backup }) => `  ${path} <- ${backup}`)
    );
  }
  if (cleanInGit.length) {
    lines.push(
      'Not backed up because they were clean in Git (to undo, restore the committed version with `git restore <file>`):',
      ...cleanInGit.map((path) => `  ${path}`)
    );
  }
  return lines;
}

export * from './auth.js';
export * from './dispatch.js';
