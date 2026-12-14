import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { matchesRuleKeyword, matchesRulePath, matchesRuleTool } from '@brainmcp/types/rule-triggers';
import { extractRuleDirective, type RuleBundleItem } from '@brainmcp/types/rule-delivery';
import type { HookEvent } from '../lib/cli-contracts.js';
import { bindingWalkStart, readProjectWorkspaceId } from './orient.js';
import { readRulesCache, RULES_CACHE_AGE_MS } from './rules-cache.js';
import { withSessionLock } from './lock.js';
import { readSafeJson, writeAtomic0600 } from './storage.js';

const INJECTION_MAX_BYTES = 3_000;
const MAX_SESSIONS = 100;
const STATE_FILE = 'rule-injection-state.json';

type SessionState = { updatedAt: number; revisions: Record<string, number> };
type InjectionState = Record<string, SessionState>;

function canonicalizePath(target: string): string {
  const resolved = path.resolve(target);
  const trailing: string[] = [];
  let cursor = resolved;
  for (;;) {
    try {
      const real = fs.realpathSync.native(cursor);
      return trailing.length ? path.join(real, ...trailing.reverse()) : real;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return resolved;
      trailing.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function useInput(event: HookEvent, projectRoot: string) {
  const input = event.toolInput && typeof event.toolInput === 'object' && !Array.isArray(event.toolInput)
    ? event.toolInput as Record<string, unknown> : {};
  const cwd = path.resolve(event.cwd ?? projectRoot);
  const realRoot = canonicalizePath(projectRoot);
  const paths = [input.file_path, input.path].flatMap((value) => {
    if (typeof value !== 'string' || !value || value.length > 4_096) return [];
    const absolute = path.resolve(cwd, value);
    const relative = path.relative(realRoot, canonicalizePath(absolute));
    return relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
      ? [relative.split(path.sep).join('/')]
      : [];
  });
  return { paths, command: typeof input.command === 'string' ? input.command.slice(0, 512) : undefined };
}

function matchRules(rules: RuleBundleItem[], event: HookEvent, projectRoot: string): RuleBundleItem[] {
  const prompt = event.event === 'UserPromptSubmit' ? event.prompt : undefined;
  const tool = event.event === 'PreToolUse' ? event.toolName : undefined;
  const { paths, command } = tool ? useInput(event, projectRoot) : { paths: [], command: undefined };
  const compact = event.event === 'SessionStart' && event.source === 'compact';
  return rules.flatMap((rule) => {
    const triggers = rule.triggers;
    if (compact) return !triggers && rule.priority === 'critical' ? [{ rule, exact: false }] : [];
    const exact = paths.some((file) => triggers?.paths?.includes(file));
    if (exact || triggers?.paths?.some((glob) => paths.some((file) => matchesRulePath(glob, file))) ||
        (tool && triggers?.tools?.some((entry) => matchesRuleTool(entry, tool, command))) ||
        (prompt && triggers?.keywords?.some((keyword) => matchesRuleKeyword(keyword, prompt)))) {
      return [{ rule, exact }];
    }
    return [];
  }).sort((a, b) => Number(b.rule.priority === 'critical') - Number(a.rule.priority === 'critical') || Number(b.exact) - Number(a.exact))
    .map(({ rule }) => rule);
}

function injectionText(item: RuleBundleItem, maxBytes: number): string {
  const scope = item.scope === 'workspace' ? 'Workspace' : 'Account';
  const body = item.body ?? '';
  const full = body ? `${scope} Rule: ${body}` : '';
  if (full && Buffer.byteLength(body) <= 2_600 && Buffer.byteLength(full) <= maxBytes) return full;
  const summary = extractRuleDirective(body, item.directiveSource === 'authored' ? item.directive : null);
  return summary.directiveSource === 'authored'
    ? `${scope} Rule directive: ${summary.directive}\nRead ${item.bodyResourceUri} and its continuations for details.`
    : `Incomplete ${scope} Rule preview: ${summary.directive}\nRead ${item.bodyResourceUri} and its continuations before dependent work.`;
}

/** Reads account-local Rule data only. Prompt, path and tool inputs live in memory for this invocation. */
export async function evaluateLocalRuleMatch(event: HookEvent, input: {
  stateDir: string;
  now?: number;
  maxBytes?: number;
  confirmedCatalog?: { etag: string; authorizationId: string };
}): Promise<string | undefined> {
  if (event.client !== 'claude-code' || !['UserPromptSubmit', 'PreToolUse', 'PreCompact', 'SessionStart'].includes(event.event) ||
      (event.event === 'SessionStart' && event.source !== 'compact')) return undefined;
  const roots = event.workspaceRoots?.length ? event.workspaceRoots : event.cwd ? [event.cwd] : [];
  if (roots.length !== 1) return undefined;
  const binding = readProjectWorkspaceId(roots[0]);
  if (binding.kind !== 'workspace') return undefined;
  const projectRoot = path.dirname(binding.configPath);
  const now = input.now ?? Date.now();
  const cache = readRulesCache(input.stateDir, binding.workspaceId);
  if (!cache || now - Date.parse(cache.syncedAt) > RULES_CACHE_AGE_MS) return undefined;
  if (input.confirmedCatalog && (cache.rulesEtag !== input.confirmedCatalog.etag ||
      cache.authorizationId !== input.confirmedCatalog.authorizationId)) return undefined;
  const reset = event.event === 'PreCompact' || (event.event === 'SessionStart' && event.source === 'compact');
  const candidates = matchRules(cache.items, event, projectRoot);
  if (!reset && !candidates.length) return undefined;
  const file = path.join(input.stateDir, STATE_FILE);
  const sessionKey = createHash('sha256').update(JSON.stringify([event.sessionKey, binding.workspaceId, bindingWalkStart(projectRoot)])).digest('hex');
  return withSessionLock('rule-injection', () => {
    const current = readRulesCache(input.stateDir, binding.workspaceId);
    if (!current || current.generation !== cache.generation || current.rulesEtag !== cache.rulesEtag ||
        current.authorizationId !== cache.authorizationId) return undefined;
    const stored = readSafeJson<InjectionState>(file);
    const state = Object.fromEntries(Object.entries(stored ?? {}).filter(([, session]) => session.updatedAt >= now - RULES_CACHE_AGE_MS)
      .sort(([, a], [, b]) => b.updatedAt - a.updatedAt).slice(0, MAX_SESSIONS - 1));
    const revisions = reset ? {} : state[sessionKey]?.revisions ?? {};
    delete state[sessionKey];
    const parts: string[] = [];
    const recovery = 'More matching Rules are available. Recover the full Rule bundle through host MCP before dependent work.';
    const usableBytes = Math.min(input.maxBytes ?? INJECTION_MAX_BYTES, INJECTION_MAX_BYTES) - Buffer.byteLength(recovery) - 2;
    let remaining = usableBytes;
    let omitted = false;
    for (const rule of candidates) {
      const key = createHash('sha256').update(`${rule.scope}:${rule.id}`).digest('hex');
      if (revisions[key] === rule.revision) continue;
      const text = injectionText(rule, remaining - 2);
      remaining -= Buffer.byteLength(text) + 2;
      if (remaining < 0) {
        omitted = true;
        break;
      }
      parts.push(text);
      revisions[key] = rule.revision;
    }
    if (!parts.length && !omitted && !reset) return undefined;
    if (Object.keys(revisions).length) state[sessionKey] = { updatedAt: now, revisions };
    writeAtomic0600(file, JSON.stringify(state));
    if (omitted) parts.push(recovery);
    return parts.length ? parts.join('\n\n') : undefined;
  }, { baseDir: input.stateDir, timeoutMs: 0 }).catch(() => undefined);
}

export function pruneRuleInjectionState(stateDir: string, now: number): void {
  const file = path.join(stateDir, STATE_FILE);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat?.isFile() && now - stat.mtimeMs > RULES_CACHE_AGE_MS) fs.unlinkSync(file);
}
