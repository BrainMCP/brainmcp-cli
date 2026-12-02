import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildCompactInstructionBlock, GUIDANCE_VERSION } from '@brainmcp/agent-config';
import { MARKER_END, MARKER_START } from '../lib/config.js';
import { claudeConfigDir, codexHomeDir, cursorPluginRuleFiles, CURSOR_PLUGIN_RULE_FILE, type HostPluginLookup } from '../lib/host-plugins.js';
import { bindingWalkStart, gitEntryEndsBindingWalk } from './orient.js';

/**
 * Most UTF-8 bytes a plugin SessionStart puts in its one `additionalContext`
 * string. Past its cap a host saves the text to a file and shows the agent only
 * a preview (read 2026-10-15):
 * - Claude Code caps each hook string at 10,000 characters and previews the
 *   first 2,000 (code.claude.com/docs/en/hooks, "JSON output").
 * - Codex caps each hook's context at 2,500 tokens, estimated as UTF-8 bytes / 4,
 *   so 10,000 bytes, and previews its head and tail (openai/codex e89b7c44,
 *   codex-rs/hooks/src/output_spill.rs and utils/string/src/truncate.rs). A
 *   hook's `additionalContextLimit` raises that cap, but the plugin's
 *   hooks.json stays byte-stable because Codex keys hook trust to its text.
 * A string never has more characters than UTF-8 bytes, so one byte budget
 * covers both hosts; it keeps a 1,000-byte margin below their caps.
 */
export const PLUGIN_SESSION_START_MAX_BYTES = 9_000;

/** Larger instruction files are not read; the plugin then sends its own guidance. */
const INSTRUCTION_FILE_MAX_BYTES = 1024 * 1024;
const CONTEXT_SEPARATOR = '\n\n';

function readInstructionFile(file: string): string | undefined {
  try {
    // A FIFO or device would block the read; only regular files are instructions.
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > INSTRUCTION_FILE_MAX_BYTES) return undefined;
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

/** Whether `text` holds a complete managed block that `init` wrote at this guidance version. */
export function hasCurrentManagedBlock(text: string | undefined): boolean {
  if (!text) return false;
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const start = lines.indexOf(MARKER_START);
  return start >= 0 && lines.indexOf(MARKER_END, start + 1) > start;
}

/**
 * The CLAUDE.md files Claude Code loads for a session started in `root`: its
 * own and every ancestor's up to the Git root, where `init --scope project`
 * writes. A session opened in a subdirectory used to miss the root's block and
 * receive the guidance a second time. A linked worktree nested in its main
 * checkout (`<repo>/.claude/worktrees/x`) walks on to the main checkout's root,
 * as the binding walk does (gitEntryEndsBindingWalk). Outside a Git
 * repository, only the root's own file counts.
 */
function projectInstructionCandidates(root: string, name: string): string[] {
  const start = bindingWalkStart(root);
  const directories: string[] = [];
  for (let directory = start; ; directory = path.dirname(directory)) {
    directories.push(directory);
    if (gitEntryEndsBindingWalk(directory)) return directories.map((entry) => path.join(entry, name));
    if (path.dirname(directory) === directory) return [path.join(start, name)];
  }
}

/**
 * The always-on instruction files where `init` writes its managed block and
 * the host loads it every session.
 * - Claude Code: the user CLAUDE.md in its config directory, and for each
 *   project root the CLAUDE.md files from it up to its Git root
 *   (`init --scope project`); any one of them counts for that root.
 * - Codex: CODEX_HOME's AGENTS.override.md when it has text, else AGENTS.md,
 *   the order Codex reads them in. A project AGENTS.md does not count: Codex
 *   skips it in a project the user has not trusted and caps project
 *   instructions at `project_doc_max_bytes`.
 */
function managedInstructionFiles(
  host: string,
  roots: string[],
  lookup?: Pick<HostPluginLookup, 'home' | 'env'>,
): { user?: string; projects: string[][] } {
  if (host === 'claude-code') {
    return {
      user: path.join(claudeConfigDir(lookup), 'CLAUDE.md'),
      projects: roots.map((root) => projectInstructionCandidates(root, 'CLAUDE.md')),
    };
  }
  if (host === 'codex') {
    const home = codexHomeDir(lookup);
    const override = path.join(home, 'AGENTS.override.md');
    return { user: readInstructionFile(override)?.trim() ? override : path.join(home, 'AGENTS.md'), projects: [] };
  }
  return { projects: [] };
}

/**
 * Whether the host already loads `init`'s guidance at this version every
 * session: from its user file, or from the project file at every root.
 */
export function hostLoadsCurrentManagedGuidance(
  host: string,
  roots: string[],
  lookup?: Pick<HostPluginLookup, 'home' | 'env'>,
): boolean {
  const files = managedInstructionFiles(host, roots, lookup);
  if (files.user && hasCurrentManagedBlock(readInstructionFile(files.user))) return true;
  return files.projects.length > 0 &&
    files.projects.every((candidates) => candidates.some((file) => hasCurrentManagedBlock(readInstructionFile(file))));
}

/**
 * Which Cursor app ran a hook. Cursor documents no field for this. Spike S1
 * (2026-11-30) saw `cursor_version` "3.32.10" in the IDE and
 * "2026.11.22-e9042b2" in the CLI (`agent`), and `CURSOR_INVOKED_AS` only in
 * the CLI. Anything else is `unknown`, which is treated like the CLI: the
 * guidance then arrives, at worst twice, rather than not at all.
 */
export type CursorSurface = 'ide' | 'cli' | 'unknown';

export function cursorSurface(cursorVersion: unknown, env: NodeJS.ProcessEnv = process.env): CursorSurface {
  if (env.CURSOR_INVOKED_AS?.trim()) return 'cli';
  if (typeof cursorVersion !== 'string') return 'unknown';
  const major = /^(\d+)\.\d+/.exec(cursorVersion.trim())?.[1];
  if (major === undefined) return 'unknown';
  // The CLI's versions are dates; the IDE's are small semantic versions.
  if (Number(major) >= 2000) return 'cli';
  if (Number(major) < 100) return 'ide';
  return 'unknown';
}

/** Whether an `.mdc` rule's frontmatter sets `alwaysApply: true`. */
function alwaysApplies(rule: string): boolean {
  const frontmatter = rule.replace(/\r\n/g, '\n').match(/^---\n([\s\S]*?)\n---/)?.[1];
  return frontmatter !== undefined && /^alwaysApply:\s*true\s*$/m.test(frontmatter);
}

/**
 * Whether every root holds `init`'s current block in a project file Cursor
 * loads in the IDE and the CLI alike (S1): the always-applied rule that
 * `init --client cursor --scope project` writes, or the project AGENTS.md
 * (`init --client codex --scope project`). The user rule `~/.cursor/rules`
 * does not count: the CLI does not load it.
 */
function cursorProjectGuidanceLoaded(roots: string[]): boolean {
  return roots.length > 0 && roots.every((root) => cursorManagedRuleCurrent(path.join(root, '.cursor', 'rules', CURSOR_PLUGIN_RULE_FILE)) ||
    hasCurrentManagedBlock(readInstructionFile(path.join(root, 'AGENTS.md'))));
}

/** Whether `file` is an always-applied Cursor rule holding `init`'s current block. */
function cursorManagedRuleCurrent(file: string): boolean {
  const rule = readInstructionFile(file);
  return rule !== undefined && alwaysApplies(rule) && hasCurrentManagedBlock(rule);
}

/** A guidance version's dated parts (`2026.11.19`), or undefined when it is not one. */
function guidanceVersionParts(version: string): number[] | undefined {
  return /^\d+(?:\.\d+)*$/.test(version) ? version.split('.').map(Number) : undefined;
}

/** Negative, zero or positive as guidance version `a` is older than, equal to or newer than `b`. */
function compareGuidanceVersions(a: number[], b: number[]): number {
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/**
 * The Cursor plugin's Brain rule against this CLI's guidance:
 * - `current`: always applied, at this guidance version or a newer one (a
 *   plugin updated past the installed CLI);
 * - `older`: always applied, at an older version (`version` names it);
 * - `unrecognized`: a rule file that is not always applied or names no version;
 * - `missing`: no rule file where the manifest puts it.
 */
export type CursorPluginRuleState =
  | { status: 'current' | 'unrecognized' | 'missing' }
  | { status: 'older'; version: string };

/**
 * The state of the Brain rule the Cursor plugin in `pluginDir` ships. The
 * generated rule (`renderCursorMdc`) carries no `init` markers; it ends with a
 * `Guidance version:` line. A local plugin folder does not update itself, so an
 * older copy keeps older guidance. With several rule folders, the best rule counts.
 */
export function cursorPluginRuleState(pluginDir: string | undefined): CursorPluginRuleState {
  const ours = guidanceVersionParts(GUIDANCE_VERSION);
  let older: { version: string; parts: number[] } | undefined;
  let found = false;
  for (const file of pluginDir ? cursorPluginRuleFiles(pluginDir) : []) {
    const rule = readInstructionFile(file);
    if (rule === undefined) continue;
    found = true;
    const version = rule.match(/^Guidance version: (\S+)\s*$/m)?.[1];
    const parts = version === undefined ? undefined : guidanceVersionParts(version);
    if (!alwaysApplies(rule) || version === undefined || parts === undefined || ours === undefined) continue;
    if (compareGuidanceVersions(parts, ours) >= 0) return { status: 'current' };
    if (!older || compareGuidanceVersions(parts, older.parts) > 0) older = { version, parts };
  }
  if (older) return { status: 'older', version: older.version };
  return { status: found ? 'unrecognized' : 'missing' };
}

/** Whether the Cursor plugin in `pluginDir` ships Brain's always-applied rule at this guidance version or newer. */
export function cursorPluginRuleCurrent(pluginDir: string | undefined): boolean {
  return cursorPluginRuleState(pluginDir).status === 'current';
}

/**
 * Whether the Cursor IDE loads Brain's guidance at this version from a rule
 * (S1: it loads plugin rules and `~/.cursor/rules`): the running plugin's own
 * rule, or `init`'s user rule, which `init` keeps beside an outdated plugin rule.
 * Without the plugin's folder (`CURSOR_PLUGIN_ROOT`), its rule cannot be checked.
 */
function cursorIdeRuleLoaded(input: PluginGuidanceInput): boolean {
  if (cursorPluginRuleCurrent(input.cursorPluginRoot)) return true;
  const home = input.lookup?.home ?? os.homedir();
  return cursorManagedRuleCurrent(path.join(home, '.cursor', 'rules', CURSOR_PLUGIN_RULE_FILE));
}

export interface PluginGuidanceInput {
  host: string;
  roots: string[];
  lookup?: Pick<HostPluginLookup, 'home' | 'env'>;
  /** Cursor only: which app ran the hook (`cursorSurface`). */
  cursorSurface?: CursorSurface;
  /** Cursor only: the running plugin's folder (`CURSOR_PLUGIN_ROOT`, seen in S1). */
  cursorPluginRoot?: string;
}

/**
 * Whether the session already has Brain's always-on guidance at this version,
 * so a plugin's SessionStart need not send it again.
 * - Claude Code and Codex: `init`'s block in a file the host loads
 *   (`hostLoadsCurrentManagedGuidance`).
 * - Cursor IDE: a current rule the IDE loads (`cursorIdeRuleLoaded`), or a
 *   project file as below.
 * - Cursor CLI, or a Cursor surface that cannot be told: the CLI loads neither
 *   the plugin's rule nor `~/.cursor/rules` (S1), so only a project file counts.
 */
export function pluginGuidanceAlreadyLoaded(input: PluginGuidanceInput): boolean {
  if (input.host === 'cursor') {
    return (input.cursorSurface === 'ide' && cursorIdeRuleLoaded(input)) || cursorProjectGuidanceLoaded(input.roots);
  }
  return hostLoadsCurrentManagedGuidance(input.host, input.roots, input.lookup);
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/** Clips `text` to `maxBytes` UTF-8 bytes on a code point boundary, ending with "…". */
export function clipUtf8(text: string, maxBytes: number): string {
  if (utf8Bytes(text) <= maxBytes) return text;
  const ellipsis = '…';
  const bytes = Buffer.from(text, 'utf8');
  let end = Math.max(0, maxBytes - utf8Bytes(ellipsis));
  // Step back over continuation bytes so a multi-byte character stays whole.
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return `${bytes.subarray(0, end).toString('utf8')}${ellipsis}`;
}

/**
 * What a plugin SessionStart sends while it stands aside for `init`'s hook
 * (`pluginHookYieldsToManaged`): `init`'s hook sends the orientation, but in
 * the Cursor CLI no rule carries the guidance, so the compact block still
 * comes from the plugin. Undefined when the session already has it.
 */
export function pluginGuidanceOnlyContext(input: PluginGuidanceInput): string | undefined {
  return pluginGuidanceAlreadyLoaded(input) ? undefined : buildCompactInstructionBlock();
}

/**
 * SessionStart context from a BrainMCP plugin's own hook. A plugin cannot
 * write CLAUDE.md or AGENTS.md, and the Cursor CLI does not load the Cursor
 * plugin's rule, so the hook carries the compact always-on guidance ahead of
 * the orientation or sign-in text, signed in or not. When the session already
 * has that guidance at this version (`pluginGuidanceAlreadyLoaded`), it would
 * only repeat it, so the hook sends what `init`'s own hook sends. An older
 * block still gets the current guidance.
 */
export function pluginSessionStartContext(context: string, input: PluginGuidanceInput): string {
  if (pluginGuidanceAlreadyLoaded(input)) return context;
  const guidance = buildCompactInstructionBlock();
  const contextBudget = PLUGIN_SESSION_START_MAX_BYTES - utf8Bytes(guidance) - utf8Bytes(CONTEXT_SEPARATOR);
  return `${guidance}${CONTEXT_SEPARATOR}${clipUtf8(context, contextBudget)}`;
}
