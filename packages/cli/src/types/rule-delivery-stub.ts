// Emit-only signature for the vendored shared Rule delivery implementation.
export declare function extractRuleDirective(body: string, explicitDirective?: string | null, maxChars?: number): {
  directive: string;
  directiveSource: 'authored' | 'extracted_preview';
  bodyComplete: boolean;
};

export interface RuleBundleItem {
  id: string;
  scope: 'workspace' | 'global';
  revision: number;
  priority: 'normal' | 'critical';
  directive: string;
  directiveSource: 'authored' | 'extracted_preview';
  bodyComplete: boolean;
  bodyResourceUri: string;
  updatedAt: string;
  body?: string;
  triggersDeferred?: true;
  triggers?: { paths?: string[]; tools?: string[]; keywords?: string[] };
}
export type RuleBundlePage = {
  scope: 'workspace_and_account';
  parentRulesIncluded: false;
  rulesEtag: string;
  totalCount: number;
  nextCursor: string | null;
} & ({ format: 'sync' | 'directives'; items: RuleBundleItem[] } | { format: 'markdown' });

export declare function renderCompiledRuleSheet(items: readonly RuleBundleItem[]): string;
