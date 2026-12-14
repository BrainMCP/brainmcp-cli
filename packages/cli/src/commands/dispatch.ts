import { brainmcpCommand } from '../lib/cli-command.js';
import { cwd, stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';
import {
  BRAINMCP_CLI_PACKAGE_SPEC,
  BRAINMCP_GLOBAL_CLIENTS,
  BRAINMCP_PLUGIN_ID,
  BRAINMCP_PLUGIN_REPOSITORY,
  CLAUDE_CODE_BRAIN_ALLOWED_TOOLS_FLAG,
} from '@brainmcp/agent-config';
import { CLI_EXIT_CODES, CliConfigurationError, type CliExitCode } from '../lib/cli-contracts.js';
import { assertClientId, clientLabel, LISTED_CLIENT_IDS, resolveWorkspace, type ClientId, type Scope } from '../lib/config.js';
import type { CredentialStore } from '../lib/credentials.js';
import { OAuthGrantRejectedError, type OAuthClient } from '../lib/oauth-client.js';
import { CompanionReauthRequiredError, type ApiClient } from '../lib/api-client.js';
import { RequestDeadlineError } from '../lib/http.js';
import { SessionLockTimeoutError } from '../runtime/lock.js';
import { cliPackageVersion } from '../runtime/installer.js';
import {
  doctor,
  init,
  initAll,
  printConfig,
  remove,
  type CommandOptions,
} from './index.js';
import { login, logout, whoami } from './auth.js';
import { bindProject } from './bind.js';
import { runRulesCommand } from './rules.js';
import { RUN_DUE_DEFAULT_TIMEOUT_MINUTES, RUN_DUE_MAX_TIMEOUT_MINUTES, RUN_DUE_PROMPT_PLACEHOLDER, runDue } from './run-due.js';
import { flagChanged } from './flag-changed.js';
import { runHookRuntimeCli } from '../runtime/index.js';
import {
  captureStatus,
  captureEnable,
  captureDisable,
  captureNow,
  capturePurgeLocal,
  capturePurgePreview,
} from './capture.js';

export const HELP = `brainmcp — configure BrainMCP for agent projects and authenticate companion CLI

Recommended setup:
  Claude Code and Codex: install the brainmcp plugin first.
    claude plugin marketplace add ${BRAINMCP_PLUGIN_REPOSITORY} && claude plugin install ${BRAINMCP_PLUGIN_ID}
    codex plugin marketplace add ${BRAINMCP_PLUGIN_REPOSITORY} && codex plugin add ${BRAINMCP_PLUGIN_ID}
  Every supported agent, all projects (init writes only guidance where a plugin is enabled):
    npx --yes ${BRAINMCP_CLI_PACKAGE_SPEC} init --all --scope user

Usage:
  brainmcp init [--client <client>] [--workspace <uuid>] [--scope project|user] [--no-hooks] [--write-back-nudge] [--ignore-plugin] [--yes]
  brainmcp init --all [--workspace <uuid>] [--scope project|user] [--no-hooks] [--write-back-nudge] [--ignore-plugin] [--yes]
  brainmcp doctor [--client <client>] [--workspace <uuid>] [--scope project|user]
  brainmcp print [--client <client>] [--workspace <uuid>] [--scope project|user]
  brainmcp remove [--client <client>] [--scope project|user] [--yes]
  brainmcp login [--capture-digests] [--allow-file-credentials] [--service-token-stdin] [--store-service-token] [--force] [--json]
  brainmcp logout [--json]
  brainmcp whoami [--json]
  brainmcp hook <client> <event>
  brainmcp capture [enable|disable|status|now|purge-local] [--dry-run] [--workspace <uuid>] [--include-prompts] [--yes] [--json]
  brainmcp bind [--workspace <uuid>] [--root <dir>] [--yes] [--json]
  brainmcp unbind [--root <dir>] [--yes] [--json]
  brainmcp rules sync|status|clean|enable-matching|disable-matching [--client <client>] [--workspace <uuid>] [--dry-run] [--commit-friendly] [--all] [--yes] [--json]
  brainmcp run-due [--workspace <uuid>] [--root <dir>] [--dry-run] [--timeout-minutes <n>] [--json] -- <agent command>
  brainmcp flag-changed [--base <ref>] [--head <ref>] [--stdin] [--commit <sha>] [--dry-run] [--json]
  brainmcp --help | -h
  brainmcp --version | -v

Clients: ${LISTED_CLIENT_IDS.join(', ')}
--all configures ${BRAINMCP_GLOBAL_CLIENTS.map(clientLabel).join(', ')} (generic is client-specific).
Project scope is the default. User scope writes to each host's supported per-user locations.
When the brainmcp plugin is enabled in Claude Code or Codex, init leaves the MCP entry and hooks to the
plugin (removing any it wrote earlier) and writes only guidance; --ignore-plugin keeps the old behavior.
bind writes the project's .brainmcp.json workspace binding (the nearest one inside the Git repository, else one
at the Git root; outside a Git repository or in your home directory only with an explicit --root, which binds
exactly <dir>/.brainmcp.json), so agents there orient to that workspace and capture never lands in another;
bind alone shows the binding.
run-due is for your cron or CI: when tasks are due or digests are waiting, it runs your own agent command with the
work as its prompt (on stdin, or in place of a ${RUN_DUE_PROMPT_PLACEHOLDER} argument), and starts nothing otherwise. It needs
\`brainmcp login\` once on that machine, and the agent needs its own sign-in to brain.
  brainmcp run-due -- claude -p ${RUN_DUE_PROMPT_PLACEHOLDER} ${CLAUDE_CODE_BRAIN_ALLOWED_TOOLS_FLAG}
flag-changed marks notes whose source file changed as needing review, from git diff <base> <head> (default
HEAD~1 and HEAD) or from paths on stdin. For CI: set BRAINMCP_SERVICE_TOKEN to a service connection with the
kb:source_changes scope. It exits 0 whether or not notes were flagged.
Every mutation previews a diff and needs confirmation unless a trailing CLI --yes is supplied.
The leading npx --yes above accepts npm's package download; it does not skip the file preview.`;

export interface ParsedCliArgs {
  command?: string;
  rulesAction?: 'sync' | 'status' | 'clean' | 'enable-matching' | 'disable-matching';
  commitFriendly?: boolean;
  client?: ClientId;
  workspace?: string;
  scope?: Scope;
  root?: string;
  yes: boolean;
  all: boolean;
  captureDigests: boolean;
  force: boolean;
  json: boolean;
  noHooks: boolean;
  writeBackNudge: boolean;
  ignorePlugin: boolean;
  enable: boolean;
  disable: boolean;
  status: boolean;
  dryRun: boolean;
  purge: boolean;
  includePrompts: boolean;
  now: boolean;
  allowFileCredentials: boolean;
  serviceTokenStdin: boolean;
  storeServiceToken: boolean;
  base?: string;
  head?: string;
  commit?: string;
  stdin: boolean;
  /** `run-due` only: everything after `--`, passed to the agent untouched. */
  agentCommand?: string[];
  timeoutMinutes?: number;
}

/** Everything of `args` that belongs to this CLI: `run-due` hands what follows `--` to the agent. */
function ownArguments(args: string[]): string[] {
  const separator = args[0] === 'run-due' ? args.indexOf('--') : -1;
  return separator === -1 ? args : args.slice(0, separator);
}

/** Positional actions; only `capture` takes them. */
const CAPTURE_ACTIONS = new Set(['enable', 'disable', 'status', 'now', 'purge-local']);

export function parseCliArgs(args: string[]): ParsedCliArgs {
  const [command, ...rawOptions] = ownArguments(args);
  const result: ParsedCliArgs = {
    command,
    yes: false,
    all: false,
    captureDigests: false,
    force: false,
    json: false,
    noHooks: false,
    writeBackNudge: false,
    ignorePlugin: false,
    enable: false,
    disable: false,
    status: false,
    dryRun: false,
    purge: false,
    includePrompts: false,
    now: false,
    allowFileCredentials: false,
    serviceTokenStdin: false,
    storeServiceToken: false,
    stdin: false,
  };

  for (let index = 0; index < rawOptions.length; index += 1) {
    const option = rawOptions[index]!;
    if (command === 'rules' && index === 0 && (option === 'sync' || option === 'status' || option === 'clean' || option === 'enable-matching' || option === 'disable-matching')) {
      result.rulesAction = option;
      continue;
    }
    if (CAPTURE_ACTIONS.has(option) && command !== 'capture') {
      throw new Error(`Unexpected argument "${option}": positional actions are valid only with \`brainmcp capture\`.`);
    }
    if (option === '--yes' || option === '-y') result.yes = true;
    else if (option === '--all') result.all = true;
    else if (option === '--capture-digests') result.captureDigests = true;
    else if (option === '--force') result.force = true;
    else if (option === '--json') result.json = true;
    else if (option === '--enable' || option === 'enable') result.enable = true;
    else if (option === '--disable' || option === 'disable') result.disable = true;
    else if (option === '--status' || option === 'status') result.status = true;
    else if (option === '--dry-run') result.dryRun = true;
    else if (option === '--commit-friendly' && command === 'rules') result.commitFriendly = true;
    else if (option === '--purge' || option === 'purge-local') result.purge = true;
    else if (option === '--include-prompts') result.includePrompts = true;
    else if (option === '--now' || option === 'now') result.now = true;
    else if (option === '--allow-file-credentials') result.allowFileCredentials = true;
    else if (option === '--service-token-stdin') result.serviceTokenStdin = true;
    else if (option === '--store-service-token') result.storeServiceToken = true;
    else if (option === '--no-hooks') result.noHooks = true;
    else if (option === '--write-back-nudge') result.writeBackNudge = true;
    else if (option === '--ignore-plugin') result.ignorePlugin = true;
    else if (option === '--client') result.client = assertClientId(readValue(rawOptions, ++index, option));
    else if (option === '--workspace') result.workspace = resolveWorkspace(readValue(rawOptions, ++index, option));
    else if (option === '--scope') {
      const scope = readValue(rawOptions, ++index, option);
      if (scope !== 'project' && scope !== 'user') throw new Error('--scope must be project or user.');
      result.scope = scope;
    } else if (option === '--root') result.root = readValue(rawOptions, ++index, option);
    else if (option === '--timeout-minutes') {
      const minutes = Number(readValue(rawOptions, ++index, option));
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > RUN_DUE_MAX_TIMEOUT_MINUTES) {
        throw new Error(`--timeout-minutes must be a whole number from 1 to ${RUN_DUE_MAX_TIMEOUT_MINUTES}.`);
      }
      result.timeoutMinutes = minutes;
    }
    else if (option === '--base') result.base = readValue(rawOptions, ++index, option);
    else if (option === '--head') result.head = readValue(rawOptions, ++index, option);
    else if (option === '--commit') result.commit = readValue(rawOptions, ++index, option);
    else if (option === '--stdin') result.stdin = true;
    else throw new Error(`Unknown option: ${option}`);
  }

  if (result.dryRun && command !== 'capture' && command !== 'run-due' && command !== 'flag-changed' && command !== 'rules') {
    throw new Error('--dry-run is valid only with `capture now`, `run-due`, `flag-changed`, or `rules sync`.');
  }
  if (command !== 'capture' && (result.enable || result.disable || result.status || result.now || result.purge || result.includePrompts)) {
    throw new Error('Capture action flags (--enable, --disable, --status, --now, --purge, --include-prompts) are valid only with `brainmcp capture`.');
  }
  if (result.json && !['login', 'logout', 'whoami', 'capture', 'bind', 'unbind', 'run-due', 'flag-changed', 'rules'].includes(command)) {
    throw new Error(`--json is not supported with \`brainmcp ${command}\`.`);
  }
  if (result.workspace && !['init', 'doctor', 'print', 'capture', 'bind', 'run-due', 'rules'].includes(command)) {
    throw new Error(`--workspace is not supported with \`brainmcp ${command}\`.`);
  }
  if (command !== 'login' && (result.captureDigests || result.force || result.allowFileCredentials || result.serviceTokenStdin || result.storeServiceToken)) {
    throw new Error('Login options (--capture-digests, --force, --allow-file-credentials, --service-token-stdin, --store-service-token) are valid only with `brainmcp login`.');
  }
  if (command !== 'init' && (result.noHooks || result.writeBackNudge)) {
    throw new Error('--no-hooks and --write-back-nudge are valid only with `brainmcp init`.');
  }
  if (result.ignorePlugin && command !== 'init') {
    throw new Error('--ignore-plugin is valid only with `brainmcp init`.');
  }
  if (result.root && ['login', 'logout', 'whoami', 'capture'].includes(command)) {
    throw new Error(`--root is not supported with \`brainmcp ${command}\`.`);
  }
  if ((result.client || result.scope) && !['init', 'doctor', 'print', 'remove', 'rules'].includes(command)) {
    throw new Error('--client and --scope are valid only with `init`, `doctor`, `print`, `remove`, or `rules` (`--client` only).');
  }

  if (command === 'rules') {
    result.rulesAction ??= 'status';
    if (((result.workspace || result.dryRun || result.commitFriendly) && result.rulesAction !== 'sync') ||
        (result.client && result.rulesAction !== 'sync' && result.rulesAction !== 'enable-matching')) {
      throw new Error('Use --workspace, --client, --dry-run and --commit-friendly with rules sync.');
    }
    if (result.scope || (result.all && result.rulesAction !== 'clean')) {
      throw new Error('Rules sync is project-scoped. Use --all only with rules clean.');
    }
  }

  if (command === 'run-due') {
    const separator = args.indexOf('--');
    if (separator !== -1) result.agentCommand = args.slice(separator + 1);
    if (!result.dryRun && !result.agentCommand?.length) {
      throw new Error(`Name your agent after \`--\`, for example: ${brainmcpCommand('run-due')} -- claude -p ${RUN_DUE_PROMPT_PLACEHOLDER} ${CLAUDE_CODE_BRAIN_ALLOWED_TOOLS_FLAG}`);
    }
  } else if (result.timeoutMinutes !== undefined) {
    throw new Error('--timeout-minutes is valid only with `run-due`.');
  }

  if (command === 'flag-changed') {
    if (result.stdin && (result.base || result.head)) {
      throw new Error('Use --stdin or --base/--head, not both.');
    }
    if (result.commit && !/^[0-9a-f]{7,64}$/i.test(result.commit)) {
      throw new Error('--commit must be a hexadecimal commit id of 7 to 64 characters.');
    }
  } else if (result.base || result.head || result.commit || result.stdin) {
    throw new Error('--base, --head, --commit and --stdin are valid only with `brainmcp flag-changed`.');
  }

  if (command === 'capture') {
    const actions = [result.enable, result.disable, result.status, result.now, result.purge].filter(Boolean);
    if (actions.length > 1) {
      throw new Error('Choose exactly one capture action: enable, disable, status, now, or purge-local.');
    }
    const effectiveNow = result.now || (actions.length === 0 && result.dryRun);
    if (result.dryRun && !effectiveNow) {
      throw new Error('--dry-run is valid only with `capture now`.');
    }
    if (result.includePrompts && !result.enable) {
      throw new Error('--include-prompts is valid only with `capture enable`.');
    }
    if (result.workspace && !result.enable && !effectiveNow) {
      throw new Error('--workspace is valid only with `capture enable` or `capture now`.');
    }
  }

  return result;
}

function readValue(args: string[], index: number, option: string): string {
  const value = args[index];
  if (!value || value.startsWith('-')) throw new Error(`${option} requires a value.`);
  return value;
}

export async function defaultConfirm(message: string): Promise<boolean> {
  if (!stdin.isTTY || !stdout.isTTY) return false;
  const readline = createInterface({ input: stdin, output: stdout });
  try {
    return (await readline.question(`${message} [y/N] `)).trim().toLowerCase() === 'y';
  } finally {
    readline.close();
  }
}

/** Socket-level failure codes Node reports on a fetch `cause`. */
const NETWORK_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'ENETUNREACH',
  'EHOSTUNREACH',
]);

function isNetworkFailure(error: unknown): boolean {
  if (error instanceof RequestDeadlineError) return true;
  if (!error || typeof error !== 'object') return false;
  const { name, message, code, cause } = error as { name?: unknown; message?: unknown; code?: unknown; cause?: unknown };
  // Aborted fetches and AbortSignal.timeout() reject with these DOMException names.
  if (name === 'AbortError' || name === 'TimeoutError') return true;
  // undici reports transport failures as `TypeError: fetch failed`, with the socket error as `cause`.
  if (error instanceof TypeError && message === 'fetch failed') return true;
  const socketCode = typeof code === 'string' ? code : (cause as { code?: unknown } | undefined)?.code;
  return typeof socketCode === 'string' && (NETWORK_ERROR_CODES.has(socketCode) || socketCode.startsWith('UND_ERR_'));
}

/** Map a failed command onto the documented exit codes; anything unclassified is GENERAL_ERROR. */
export function exitCodeForError(error: unknown): CliExitCode {
  if (error instanceof CliConfigurationError) return CLI_EXIT_CODES.CONFIGURATION_ERROR;
  if (error instanceof CompanionReauthRequiredError || error instanceof OAuthGrantRejectedError) {
    return CLI_EXIT_CODES.AUTH_REQUIRED;
  }
  const status = error && typeof error === 'object' && 'status' in error && typeof error.status === 'number'
    ? error.status : undefined;
  if (status === 401) return CLI_EXIT_CODES.AUTH_REQUIRED;
  if (status === 403) return CLI_EXIT_CODES.PERMISSION_DENIED;
  if (isNetworkFailure(error)) return CLI_EXIT_CODES.NETWORK_ERROR;
  // Another BrainMCP process held a local state lock: transient, so the same
  // retryable code as a timed-out request rather than a general failure.
  if (error instanceof SessionLockTimeoutError) return CLI_EXIT_CODES.NETWORK_ERROR;
  return CLI_EXIT_CODES.GENERAL_ERROR;
}

export interface DispatchContext {
  cwd?: string;
  /** Test/runtime override for ~/.brainmcp; never derived from the project root. */
  baseDir?: string;
  output?: (msg: string) => void;
  confirm?: (msg: string) => Promise<boolean>;
  openBrowser?: (url: string) => Promise<boolean>;
  store?: CredentialStore;
  oauthClient?: OAuthClient;
  apiClient?: ApiClient;
}

export async function dispatch(rawArgs: string[], context: DispatchContext = {}): Promise<number> {
  const output = context.output ?? console.log;
  const confirmFn = context.confirm ?? defaultConfirm;
  const currentRoot = context.cwd ?? cwd();

  const [command] = rawArgs;
  if (!command || command === 'help') {
    output(HELP);
    return CLI_EXIT_CODES.SUCCESS;
  }

  // Anywhere on the line, these only print, so `init --help --yes` never runs
  // init. No option takes a value starting with `-`, so neither is ever a value.
  const ownArgs = ownArguments(rawArgs);
  if (ownArgs.includes('--help') || ownArgs.includes('-h')) {
    output(HELP);
    return CLI_EXIT_CODES.SUCCESS;
  }
  if (command === 'version' || ownArgs.includes('--version') || ownArgs.includes('-v')) {
    output(cliPackageVersion());
    return CLI_EXIT_CODES.SUCCESS;
  }

  if (command === 'hook') {
    // Hooks fail open: a hook must never fail the host agent's lifecycle event.
    await runHookRuntimeCli(rawArgs.slice(1)).catch(() => undefined);
    return CLI_EXIT_CODES.SUCCESS;
  }

  let parsed: ParsedCliArgs;
  try {
    parsed = parseCliArgs(rawArgs);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return CLI_EXIT_CODES.USAGE_ERROR;
  }

  if (parsed.all && parsed.client) {
    console.error('Use either --all or --client, not both.');
    return CLI_EXIT_CODES.USAGE_ERROR;
  }

  if (parsed.all && parsed.command !== 'init' && parsed.command !== 'rules') {
    console.error('--all is currently supported only by init and rules clean.');
    return CLI_EXIT_CODES.USAGE_ERROR;
  }

  const legacyOptions: CommandOptions = {
    root: parsed.root ?? currentRoot,
    client: parsed.client,
    workspace: parsed.workspace,
    scope: parsed.scope ?? 'project',
    yes: parsed.yes,
    noHooks: parsed.noHooks,
    writeBackNudge: parsed.writeBackNudge,
    ignorePlugin: parsed.ignorePlugin,
    output,
    confirm: confirmFn,
  };

  try {
    switch (parsed.command) {
      case 'init':
        await (parsed.all ? initAll(legacyOptions) : init(legacyOptions));
        return CLI_EXIT_CODES.SUCCESS;
      case 'doctor':
        await doctor(legacyOptions);
        return CLI_EXIT_CODES.SUCCESS;
      case 'print':
        await printConfig(legacyOptions);
        return CLI_EXIT_CODES.SUCCESS;
      case 'remove':
        await remove(legacyOptions);
        return CLI_EXIT_CODES.SUCCESS;
      case 'login':
        if (parsed.serviceTokenStdin && parsed.captureDigests) {
          // unsafe-logging-allowed: fixed usage text; it names the login mode, never a credential value.
          console.error('Service credential login cannot be mixed with --capture-digests.');
          return CLI_EXIT_CODES.USAGE_ERROR;
        }
        if (parsed.storeServiceToken && !parsed.serviceTokenStdin) {
          // unsafe-logging-allowed: fixed usage text; it names two flags, never a credential value.
          console.error('--store-service-token is valid only with --service-token-stdin.');
          return CLI_EXIT_CODES.USAGE_ERROR;
        }
        await login({
          captureDigests: parsed.captureDigests,
          force: parsed.force,
          json: parsed.json,
          allowFileCredentials: parsed.allowFileCredentials,
          serviceTokenStdin: parsed.serviceTokenStdin,
          storeServiceToken: parsed.storeServiceToken,
          output,
          openBrowser: context.openBrowser,
          store: context.store,
          oauthClient: context.oauthClient,
          apiClient: context.apiClient,
          runtimeHome: context.baseDir,
        });
        return CLI_EXIT_CODES.SUCCESS;
      case 'logout':
        await logout({
          json: parsed.json,
          output,
          store: context.store,
          oauthClient: context.oauthClient,
          runtimeHome: context.baseDir,
        });
        return CLI_EXIT_CODES.SUCCESS;
      case 'whoami': {
        const identity = await whoami({
          json: parsed.json,
          output,
          store: context.store,
          apiClient: context.apiClient,
          runtimeHome: context.baseDir,
        });
        // Only a usable sign-in exits 0, so scripts can gate on `brainmcp whoami`.
        return identity.status === 'authenticated' ? CLI_EXIT_CODES.SUCCESS : CLI_EXIT_CODES.AUTH_REQUIRED;
      }
      case 'capture': {
        let result: { exitCode: number; data: unknown };
        if (parsed.enable) {
          result = await captureEnable({
            baseDir: context.baseDir,
            includePrompts: parsed.includePrompts,
            workspace: parsed.workspace,
            apiClient: context.apiClient,
            store: context.store,
          });
        } else if (parsed.disable) {
          result = await captureDisable({ baseDir: context.baseDir });
        } else if (parsed.purge) {
          const preview = capturePurgePreview({ baseDir: context.baseDir });
          const previewText = `${preview.queueItems} queue item(s), ${preview.sessionLedgers} session ledger(s), and ${preview.orientationCacheFiles} orientation cache file(s)`;
          const confirmed = parsed.yes || await confirmFn(
            `Delete ${previewText}? Credentials, preferences, and host configuration will be preserved.`
          );
          result = confirmed
            ? capturePurgeLocal({ baseDir: context.baseDir })
            : {
                // A declined preview is a general error (README exit codes).
                exitCode: CLI_EXIT_CODES.GENERAL_ERROR,
                data: { purged: false, preview, message: 'Local capture purge cancelled; no files were deleted.' },
              };
        } else if (parsed.now || parsed.dryRun) {
          result = await captureNow({
            dryRun: parsed.dryRun,
            baseDir: context.baseDir,
            cwd: currentRoot,
            workspace: parsed.workspace,
            apiClient: context.apiClient,
            store: context.store,
          });
        } else {
          result = captureStatus({ baseDir: context.baseDir, json: parsed.json });
        }
        if (parsed.json) {
          output(JSON.stringify(result.data, null, 2));
        } else if (typeof result.data === 'object' && result.data !== null && 'message' in result.data) {
          output(String((result.data as { message: unknown }).message));
          if ('dryRun' in result.data && result.data.dryRun === true && 'payload' in result.data) {
            if (result.data.payload !== undefined) output(JSON.stringify(result.data.payload, null, 2));
            if ('additionalManualItems' in result.data && Array.isArray(result.data.additionalManualItems) && result.data.additionalManualItems.length) {
              output(JSON.stringify(result.data.additionalManualItems, null, 2));
            }
          }
        } else {
          output(JSON.stringify(result.data, null, 2));
        }
        return result.exitCode;
      }
      case 'bind':
      case 'unbind':
        if (parsed.command === 'unbind' && parsed.workspace) {
          console.error('unbind takes no --workspace; it removes the current binding.');
          return CLI_EXIT_CODES.USAGE_ERROR;
        }
        return await bindProject({
          startDir: parsed.root ?? currentRoot,
          explicitRoot: parsed.root !== undefined,
          workspace: parsed.workspace,
          unbind: parsed.command === 'unbind',
          yes: parsed.yes,
          json: parsed.json,
          baseDir: context.baseDir,
          output,
          confirm: confirmFn,
        });
      case 'rules':
        return await runRulesCommand({
          action: parsed.rulesAction!, cwd: parsed.root ?? currentRoot, client: parsed.client, workspaceId: parsed.workspace,
          baseDir: context.baseDir, dryRun: parsed.dryRun, json: parsed.json, yes: parsed.yes, all: parsed.all,
          commitFriendly: parsed.commitFriendly, apiClient: context.apiClient, store: context.store, output, confirm: confirmFn,
        });
      case 'run-due':
        return await runDue({
          cwd: parsed.root ?? currentRoot,
          agentCommand: parsed.agentCommand ?? [],
          workspace: parsed.workspace,
          dryRun: parsed.dryRun,
          json: parsed.json,
          timeoutMinutes: parsed.timeoutMinutes ?? RUN_DUE_DEFAULT_TIMEOUT_MINUTES,
          baseDir: context.baseDir,
          store: context.store,
          apiClient: context.apiClient,
          output,
        });
      case 'flag-changed':
        await flagChanged({
          apiClient: context.apiClient,
          base: parsed.base,
          commit: parsed.commit,
          cwd: parsed.root ?? currentRoot,
          dryRun: parsed.dryRun,
          fromStdin: parsed.stdin,
          head: parsed.head,
          json: parsed.json,
          output,
          runtimeHome: context.baseDir,
          store: context.store,
        });
        return CLI_EXIT_CODES.SUCCESS;
      default:
        console.error(`Unknown command: ${parsed.command}\n\n${HELP}`);
        return CLI_EXIT_CODES.USAGE_ERROR;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return exitCodeForError(error);
  }
}
