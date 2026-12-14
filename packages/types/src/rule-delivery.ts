import type { RuleTriggers } from './rule-triggers';

export type RuleScope = 'workspace' | 'global';

export const RULE_BODY_PAGE_MAX_CODE_POINTS = 4_000;
export const RULE_BODY_MAX_CHARS = 32_768;
export const WORKSPACE_ENABLED_RULES_SAFETY_CAP = 500;
export const ACCOUNT_ENABLED_RULES_SAFETY_CAP = 200;
export const RULES_ADVISORY_CHARS = 3_000;
export const RULES_ADVISORY_COUNT = 15;

export type RuleDirectiveSource = 'authored' | 'extracted_preview';
export type RuleDeliveryCompleteness = 'complete' | 'authored_directives_only' | 'previews_require_recovery' | 'omitted';
export type RuleBundleFormat = 'markdown' | 'directives' | 'sync';
export type RulePriority = 'normal' | 'critical';

export interface RuleFootprintSummary {
  /** Unconditional Rules only. The two scope totals below also include triggered Rules. */
  alwaysOnCount: number;
  workspaceCount: number;
  accountCount: number;
  triggeredCount?: number;
  totalChars: number;
  estimatedTokens: number;
  contextualRuleCount: number;
  rulesEtag: string | null;
  parentRulesIncluded: false;
}

export type RuleHealthFinding = {
  code: 'rules_high_footprint' | 'rule_missing_directive' | 'rule_scope_candidate' | 'rule_near_duplicate';
  rules?: Array<{ id: string; scope: RuleScope }>;
  estimatedTokens?: number;
};

export interface RuleHealthReport {
  findings: RuleHealthFinding[];
  totalFindings: number;
  scanIncomplete: boolean;
}

export interface RuleDirective {
  directive: string;
  directiveSource: RuleDirectiveSource;
  bodyComplete: boolean;
}

export interface RuleBundleItemRef {
  id: string;
  scope: RuleScope;
  revision: number;
  bodyComplete: boolean;
  bodyResourceUri: string;
}

export interface RuleBundleItem extends RuleBundleItemRef, RuleDirective {
  priority: RulePriority;
  updatedAt: string;
  body?: string;
  triggers?: RuleTriggers;
  triggersDeferred?: true;
}

export type RulePacketItem = Pick<RuleBundleItem, 'id' | 'scope' | 'body'> & Partial<Omit<RuleBundleItem, 'id' | 'scope' | 'body' | 'updatedAt'>>;

export interface RuleDeliveryFields {
  rulesFormat?: 'v2';
  rulesEtag?: string | null;
  footprint?: RuleFootprintSummary;
  deliveryMode?: 'inline_full' | 'inline_directives';
  deliveryCompleteness?: RuleDeliveryCompleteness;
  parentRulesIncluded?: false;
  bundleNextCall?: ReturnType<typeof alwaysOnRulesBundleRecovery>;
}

type RuleBundlePageMeta = {
  scope: 'workspace_and_account';
  parentRulesIncluded: false;
  rulesEtag: string;
  totalCount: number;
  totalChars: number;
  estimatedTokens: number;
  deliveryCompleteness: RuleDeliveryCompleteness;
  truncated: boolean;
  restartResourceUri: string;
  nextCursor: string | null;
  nextResourceUri: string | null;
};

export type RuleBundlePage = RuleBundlePageMeta & (
  | { format: 'markdown'; compiledMarkdown: string; itemIds: RuleBundleItemRef[] }
  | { format: 'directives' | 'sync'; items: RuleBundleItem[] }
);

export interface RuleBodyPage {
  field: 'body';
  text: string;
  offset: number;
  end: number;
  totalCodePoints: number;
  revision: number;
}

export function ruleBodyContentResourceUri(workspaceId: string, scope: RuleScope, ruleId: string, offset = 0, revision?: number) {
  const kind = scope === 'workspace' ? 'rule' : 'global-rule';
  const uri = `brain://workspace/${encodeURIComponent(workspaceId)}/${kind}/${encodeURIComponent(ruleId)}/content/${offset}`;
  return revision === undefined ? uri : `${uri}/revision/${revision}`;
}

export function rulesBundleResourceUri(workspaceId: string, cursor: string) {
  return `brain://workspace/${encodeURIComponent(workspaceId)}/rules/bundle/${encodeURIComponent(cursor)}`;
}

export function alwaysOnRulesBundleRecovery(workspaceId: string, format: RuleBundleFormat = 'markdown') {
  const cursor = `start-${format}`;
  return {
    cursor,
    reason: 'Read every Rule bundle continuation until null. Follow bodyResourceUri for a Rule with an incomplete preview before dependent work.',
    resourceUri: rulesBundleResourceUri(workspaceId, cursor),
  };
}

export function extractRuleDirective(body: string, explicitDirective?: string | null, maxChars = 160): RuleDirective {
  const directive = explicitDirective?.trim();
  if (directive) return { directive, directiveSource: 'authored', bodyComplete: directive === body };
  if (Array.from(body).length <= maxChars) return { directive: body, directiveSource: 'authored', bodyComplete: true };
  const firstLine = body.trim().split(/\r?\n/, 1)[0]!.trim();
  const points = Array.from(firstLine);
  return {
    directive: points.length <= maxChars ? firstLine : `${points.slice(0, maxChars - 1).join('')}…`,
    directiveSource: 'extracted_preview',
    bodyComplete: false,
  };
}

export function renderCompiledRuleSheet(items: readonly RuleBundleItem[]): string {
  const header = 'Scope: workspace and account Rules. Parent Rules are delivered separately via parentContext. Precedence: Workspace > Parent > Account.';
  return [header, ...items.map((item) => {
    const scope = item.scope === 'workspace' ? 'Workspace' : 'Account';
    const heading = `### ${scope} Rule ${item.id}${item.priority === 'critical' ? ' (critical)' : ''}`;
    const conditions = item.triggers
      ? Object.entries(item.triggers)
          .flatMap(([kind, entries]) => (Array.isArray(entries) && entries.length ? [`${kind}: ${entries.join(', ')}`] : []))
          .join('; ')
      : '';
    const prefix = item.triggersDeferred ? `${heading}\nRead the full Rule and its trigger conditions before applying it.`
      : conditions ? `${heading}\nApplies when matching ${conditions}` : heading;
    if (item.body !== undefined) return `${prefix}\n${item.body}`;
    const context = item.directiveSource === 'extracted_preview'
      ? '[preview — read full Rule before dependent work]'
      : '[authored directive]';
    return `${prefix}\n${item.bodyComplete ? '' : `${context}\n`}${item.directive}`;
  })].join('\n\n');
}

export function compactRulePacket<T extends object>(rules: T, workspaceId: string): T {
  const source = rules as { items?: RulePacketItem[]; rulesFormat?: string; deliveryCompleteness?: RuleDeliveryCompleteness; omittedRuleCount?: number; truncated?: boolean };
  if (source.rulesFormat !== 'v2' || !source.items?.some((item) => item.body !== undefined)) return rules;
  const items = source.items.map((item) => {
    const { body, ...metadata } = item;
    return typeof body === 'string'
      ? { ...metadata, ...extractRuleDirective(body, metadata.directiveSource === 'authored' ? metadata.directive : null) }
      : item;
  });
  const deliveryCompleteness = source.deliveryCompleteness === 'omitted' || (source.omittedRuleCount ?? 0) > 0 ? 'omitted'
    : items.some((item) => item.directiveSource === 'extracted_preview' || item.triggersDeferred) ? 'previews_require_recovery'
    : items.some((item) => !item.bodyComplete) ? 'authored_directives_only' : 'complete';
  const bundleNextCall = alwaysOnRulesBundleRecovery(workspaceId);
  const totalChars = items.reduce((sum, item) => sum + Array.from(item.body ?? item.directive ?? '').length, 0);
  return { ...rules, items, totalChars, deliveryMode: 'inline_directives', deliveryCompleteness, bundleNextCall,
    ...(deliveryCompleteness === 'omitted' || deliveryCompleteness === 'previews_require_recovery'
      ? { truncated: true, omittedRulesNextCall: bundleNextCall } : {}) };
}

/** Recovery starts from an identity index, independent of character-budget packing. */
export function alwaysOnRulesRecovery(workspaceId: string) {
  return {
    cursor: 'start',
    reason: 'Read every current always-on Rule from this paged index, then follow each resourceUri for its complete body. The response byte limit omitted Rules from this packet.',
    resourceUri: `brain://workspace/${encodeURIComponent(workspaceId)}/rules/always-on/start`,
  };
}

/** Omit complete binding Rules, with truthful counts and a recoverable index. */
export function omitAlwaysOnRules<T extends object>(rules: T, workspaceId: string): T {
  const source = rules as Record<string, unknown>;
  const items = Array.isArray(source.items) ? source.items : [];
  const budgets = source.budgets && typeof source.budgets === 'object'
    ? Object.fromEntries(Object.entries(source.budgets).map(([scope, value]) => {
        const budget = value as Record<string, unknown>;
        return [scope, { ...budget, deliveredChars: 0, deliveredCount: 0,
          omittedCount: Number(budget.omittedCount ?? 0) + items.filter((item) => item?.scope === scope).length }];
      }))
    : undefined;
  return {
    ...rules,
    ...(budgets ? { budgets } : {}),
    items: [],
    totalChars: 0,
    omittedRuleCount: Number(source.omittedRuleCount ?? (Array.isArray(source.omittedRules) ? source.omittedRules.length : 0)) + items.length,
    ...(source.rulesFormat === 'v2'
      ? { deliveryCompleteness: 'omitted', bundleNextCall: alwaysOnRulesBundleRecovery(workspaceId), omittedRulesNextCall: alwaysOnRulesBundleRecovery(workspaceId) }
      : { omittedRulesNextCall: alwaysOnRulesRecovery(workspaceId) }),
    truncated: true,
  };
}
