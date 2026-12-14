import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { RuleBundleItem, RuleBundlePage } from '@brainmcp/types/rule-delivery';
import { apiPathSegment } from '@brainmcp/api-client';
import type { ApiClient, ApiRequestOptions } from '../lib/api-client.js';
import { isWorkspaceUuid } from '../lib/cli-contracts.js';
import { InvalidStoredJsonError, readSafeJson, writeAtomic0600 } from './storage.js';

export const RULES_CACHE_AGE_MS = 14 * 24 * 60 * 60 * 1_000;

export interface RulesCache {
  generation?: string;
  version: 1;
  workspaceId: string;
  authorizationId: string;
  rulesEtag: string;
  syncedAt: string;
  items: RuleBundleItem[];
}

export function rulesCachePath(stateDir: string, workspaceId: string): string {
  if (!isWorkspaceUuid(workspaceId)) throw new Error('A workspace UUID is required for Rule sync.');
  return path.join(stateDir, 'rules-cache', `${workspaceId}.json`);
}

export function cacheIdentity(cache: RulesCache) {
  return createHash('sha256').update(JSON.stringify([cache.generation, cache.authorizationId, cache.rulesEtag, cache.syncedAt])).digest('hex');
}

// Reject only the observed generation, even if another process holds the native file lock.
// A simultaneous successful sync gets a new generation, independent of wall-clock order.
export function rejectRulesCache(stateDir: string, observed: RulesCache): boolean {
  const current = readRulesCache(stateDir, observed.workspaceId);
  if (!current || cacheIdentity(current) !== cacheIdentity(observed)) return false;
  writeAtomic0600(invalidationPath(stateDir, observed.workspaceId), JSON.stringify(cacheIdentity(observed)));
  return true;
}

export function readRulesCache(stateDir: string, workspaceId: string): RulesCache | null {
  let cache: RulesCache | null;
  try {
    cache = readSafeJson<RulesCache>(rulesCachePath(stateDir, workspaceId));
  } catch (error) {
    // A damaged catalog is disposable. Ownership, mode and marker failures
    // must still stop a write. The manifest is read independently.
    if (error instanceof InvalidStoredJsonError) return null;
    throw error;
  }
  return cache?.version === 1 && cache.workspaceId === workspaceId && Array.isArray(cache.items) && Number.isFinite(Date.parse(cache.syncedAt)) &&
    /^[a-f0-9]{64}$/.test(cache.rulesEtag) &&
    readSafeJson<string>(invalidationPath(stateDir, workspaceId)) !== cacheIdentity(cache) ? cache : null;
}

/** Check under the native lock. All projects and hosts share this workspace cache. */
export function assertRuleCacheCurrent(current: RulesCache | null, observed: RulesCache | null,
  incoming: Pick<RulesCache, 'rulesEtag' | 'authorizationId'>): void {
  if (current && current.rulesEtag === incoming.rulesEtag && current.authorizationId === incoming.authorizationId) return;
  if ((current && cacheIdentity(current)) !== (observed && cacheIdentity(observed))) {
    throw new Error('Another sync changed the Rule catalog. Retry with the current Rules.');
  }
}

export function saveRulesCache(stateDir: string, cache: RulesCache): void {
  const generation = randomUUID();
  // A delayed account-wide denial must also notice successful publications in other workspaces.
  // Keep this marker separate from logout invalidation so independent syncs can still finish.
  writeAtomic0600(path.join(stateDir, 'rules-cache', 'last-publication.json'), JSON.stringify(generation));
  writeAtomic0600(rulesCachePath(stateDir, cache.workspaceId), JSON.stringify({ ...cache, generation }));
}

function invalidationPath(stateDir: string, workspaceId?: string): string {
  if (workspaceId !== undefined && !isWorkspaceUuid(workspaceId)) throw new Error('A workspace UUID is required for Rule sync.');
  return path.join(stateDir, 'rules-cache-invalidations', `${workspaceId ?? 'account'}.json`);
}

/** Check again under the native Rule lock before publishing a completed request. */
export function ruleCacheWriteToken(stateDir: string, workspaceId?: string): string {
  const account = readSafeJson<string>(invalidationPath(stateDir));
  const workspace = workspaceId ? readSafeJson<string>(invalidationPath(stateDir, workspaceId))
    : readSafeJson<string>(path.join(stateDir, 'rules-cache', 'last-publication.json'));
  return JSON.stringify([account, workspace]);
}

export function invalidateRulesCache(stateDir: string, workspaceId?: string): void {
  writeAtomic0600(invalidationPath(stateDir, workspaceId), JSON.stringify(randomUUID()));
  if (workspaceId) fs.rmSync(rulesCachePath(stateDir, workspaceId), { force: true });
  else {
    fs.rmSync(path.join(stateDir, 'rules-cache'), { force: true, recursive: true });
    fs.rmSync(path.join(stateDir, 'rule-injection-state.json'), { force: true });
  }
}

export function pruneRulesCache(stateDir: string, now: number): void {
  const dir = path.join(stateDir, 'rules-cache');
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json') || !isWorkspaceUuid(name.slice(0, -5))) continue;
    const file = path.join(dir, name);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat?.isFile() && now - stat.mtimeMs > RULES_CACHE_AGE_MS) fs.unlinkSync(file);
  }
}

function errorStatus(error: unknown): { status?: number; code?: string } {
  return error && typeof error === 'object' ? error as { status?: number; code?: string } : {};
}

async function fetchRuleBody(
  api: Pick<ApiClient, 'request'>,
  base: string,
  item: RuleBundleItem,
  options: ApiRequestOptions,
): Promise<{ body: string; triggers?: RuleBundleItem['triggers'] }> {
  const kind = item.scope === 'workspace' ? 'rules' : 'global-rules';
  const rulePath = `${base}/${kind}/${apiPathSegment(item.id)}`;
  let offset = 0;
  let total: number | undefined;
  const parts: string[] = [];
  let triggers: RuleBundleItem['triggers'];
  do {
    const response = await api.request<{
      fieldPage: { text: string; offset: number; end: number; totalCodePoints: number; revision: number };
      continuation: unknown;
      rule?: { triggers?: RuleBundleItem['triggers'] };
    }>(`${rulePath}?offset=${offset}&expectedRevision=${item.revision}`, options);
    if (offset === 0) triggers = response.rule?.triggers ?? undefined;
    const page = response.fieldPage;
    total ??= page?.totalCodePoints;
    if (!page || page.revision !== item.revision || page.offset !== offset || !Number.isSafeInteger(page.end) ||
        total === undefined || !Number.isSafeInteger(total) || total > 32_768 || page.totalCodePoints !== total ||
        page.end <= offset || page.end > total || typeof page.text !== 'string' ||
        Array.from(page.text).length !== page.end - page.offset || Boolean(response.continuation) !== (page.end < total)) {
      throw new Error('The Rule response contained inconsistent body pages.');
    }
    parts.push(page.text);
    offset = page.end;
  } while (offset < total);
  return { body: parts.join(''), ...(triggers ? { triggers } : {}) };
}

export async function fetchRulesCache(input: {
  api: Pick<ApiClient, 'request'>;
  workspaceId: string;
  authorizationId: string;
  previous?: RulesCache | null;
  signal?: AbortSignal;
}): Promise<RulesCache> {
  return fetchRuleCatalog(input).catch((error: unknown) => {
    const { status, code } = errorStatus(error);
    if (status !== 409 || (code !== 'rules_bundle_stale' && code !== 'rule_cursor_stale')) throw error;
    return fetchRuleCatalog({ ...input, previous: null });
  });
}

async function fetchRuleCatalog(input: Parameters<typeof fetchRulesCache>[0]): Promise<RulesCache> {
  const { api, workspaceId, authorizationId } = input;
  const workspacePath = `/api/workspaces/${apiPathSegment(workspaceId)}`;
  const responseOptions = { expectedAuthorizationId: authorizationId, signal: input.signal };
  const previous = input.previous?.authorizationId === authorizationId ? input.previous : null;
  const items: RuleBundleItem[] = [];
  const seenIds = new Set<string>();
  let cursor = 'start-sync';
  let rulesEtag: string | undefined;
  let totalCount: number | undefined;
  do {
    const page = await api.request<RuleBundlePage | null>(`${workspacePath}/rules/bundle?cursor=${encodeURIComponent(cursor)}`, {
      ...responseOptions,
      ...(cursor === 'start-sync' && previous
        ? { headers: { 'If-None-Match': `W/"${previous.rulesEtag}"` }, allowNotModified: true }
        : {}),
    });
    if (page === null && cursor === 'start-sync' && previous) return { ...previous, syncedAt: new Date().toISOString() };
    if (page?.format !== 'sync' || page.scope !== 'workspace_and_account' || page.parentRulesIncluded !== false ||
        !/^[a-f0-9]{64}$/.test(page.rulesEtag) || !Number.isSafeInteger(page.totalCount) || page.totalCount < 0 ||
        page.totalCount > 5_000 || !Array.isArray(page.items) || (page.nextCursor && !page.items.length)) {
      throw new Error('The API did not return a valid Rule sync page.');
    }
    rulesEtag ??= page.rulesEtag;
    totalCount ??= page.totalCount;
    if (page.rulesEtag !== rulesEtag || page.totalCount !== totalCount) throw new Error('The Rule catalog changed during sync.');
    for (const item of page.items) {
      const id = `${item.scope}:${item.id}`;
      if ((item.scope !== 'workspace' && item.scope !== 'global') || typeof item.id !== 'string' ||
          !Number.isSafeInteger(item.revision) || item.revision < 1 || seenIds.has(id) ||
          (item.bodyComplete && typeof item.body !== 'string')) {
        throw new Error('The Rule sync page contained an invalid item.');
      }
      seenIds.add(id);
      if (seenIds.size > totalCount) throw new Error('The Rule sync page exceeded its reported count.');
      const { triggersDeferred, ...current } = item;
      const content = item.bodyComplete ? { body: item.body! } : await fetchRuleBody(api, workspacePath, item, responseOptions);
      if (triggersDeferred && !('triggers' in content)) throw new Error('A scoped Rule page did not return its trigger conditions.');
      items.push({ ...current, ...content, bodyComplete: true });
    }
    cursor = page.nextCursor ?? '';
  } while (cursor);
  if (items.length !== totalCount) throw new Error('The Rule catalog ended with missing items.');
  return { version: 1, workspaceId, authorizationId, rulesEtag: rulesEtag!, syncedAt: new Date().toISOString(), items };
}
