/**
 * Shared contracts for the consolidated orientation endpoint
 * GET /api/workspaces/:workspaceId/orient
 */

import type { RuleDeliveryFields, RulePacketItem } from './rule-delivery';
import type { ResponseCapContract } from './response-cap';

export const ORIENT_CONTRACT_VERSION = '2026-10-04.orient-v2';
export const ORIENT_MAX_QUERY_CHARS = 500;
export const ORIENT_MAX_LOOKBACK_DAYS = 30;
export const ORIENT_DEFAULT_WORKING_SET_TOP_K = 2;
export const ORIENT_MIN_WORKING_SET_TOP_K = 1;
export const ORIENT_MAX_WORKING_SET_TOP_K = 3;
export const ORIENT_DEFAULT_WORKING_SET_BUDGET_CHARS = 8000;
export const ORIENT_MIN_WORKING_SET_BUDGET_CHARS = 4000;
export const ORIENT_MAX_WORKING_SET_BUDGET_CHARS = 16000;

export interface OrientRequest {
  workspaceId: string;
  q?: string;
  since?: string;
  workingSetTopK?: number;
  workingSetBudgetChars?: number;
  maxResponseBytes?: number;
  rulesFormat?: 'legacy' | 'v2';
}

export interface OrientOmissions {
  skills?: string;
  workflows?: string;
  search?: string;
  workingSet?: string;
  changes?: string;
  /**
   * Set when `rules.status` is `unavailable` (the listed Rules may be
   * incomplete), or when the caller's role does not grant rules:read (the Rules
   * were withheld; `status` stays `ok`).
   */
  rules?: string;
  rulesWithheld?: true;
}

/** Unprocessed dashboard imports inside the warning window before retention deletes them. */
export interface ExpiringDigestSummary {
  count: number;
  soonestExpiresAt: string;
}

export interface OrientResponse {
  responseContractVersion: string;
  workspace: {
    id: string;
    name: string;
    slug: string;
    organizationId: string;
  };
  authorization: {
    id: string;
    clientLabel: string;
    scopes: string[];
  };
  rules: {
    items: RulePacketItem[];
    budgetChars: number;
    candidateChars: number;
    totalChars: number;
    truncated: boolean;
    /** Ids of the first few omitted Rules; `omittedRuleCount` is exact. */
    omittedRules: string[];
    /** Exact number of always-on Rules left out (optional for older servers). */
    omittedRuleCount?: number;
    /**
     * Continues `omittedRules`: read `resourceUri` over MCP, or pass `cursor` to
     * the matching omitted, always-on index or bundle route. If the response
     * cap cut the preview, recovery restarts at the beginning. Null when complete.
     */
    omittedRulesNextCall?: { cursor: string; reason: string; resourceUri: string } | null;
    /**
     * `unavailable`: the Rule set could not be read in full; `truncated` is
     * then true too, so clients that predate this field still warn. Servers
     * always send it; optional for older servers.
     */
    status?: 'ok' | 'unavailable';
  } & RuleDeliveryFields;
  modelingGuidelines: string;
  counts: {
    cores: number;
    neurons: number;
    nodeCount: number;
    edges: number;
    skills: number;
    workflows: number;
    assets: number;
  };
  dueWorkflows: Array<{
    id: string;
    title: string;
    scope: string;
    nextRunAt: string;
    reason: string;
  }>;
  dueWorkflowCount: number;
  dueWorkflowsStatus?: 'ok' | 'unavailable' | 'not_requested';
  pendingProposalCount: number;
  changesRequestedProposalCount?: number;
  revisionRequests?: Array<{ proposalId: string; title: string; feedback: string; requestedAt: string; resourceUri: string }>;
  oldestPendingProposalAgeDays?: number;
  pendingDigestCount: number;
  /** Absent when none are close to deletion, and from older servers. */
  expiringDigests?: ExpiringDigestSummary;
  recommendedNextActions?: Array<{ title: string; reason: string; mustSurfaceToUser?: boolean; blocksAgentWork: boolean }>;
  review: {
    policyStatus?: 'ok' | 'unavailable';
    policyReason?: string;
    agentUpdatePolicy: 'auto_apply' | 'review_required';
    workspaceAgentUpdatePolicy: 'auto_apply' | 'review_required';
    humanReviewRequired: boolean;
    directGraphWritesAllowedForAgents: boolean;
    writePath: string;
    simpleWritePath: string;
    preciseWritePath: string;
  };
  reviewDecisionsSinceCursor: Array<{
    proposalId: string;
    title: string;
    status: 'approved' | 'applied' | 'rejected';
    feedback?: string;
    reviewedAt: string;
  }>;
  acknowledgedReportsSinceCursor: Array<{
    commentId: string;
    title: string;
    acknowledgedAt: string;
  }>;
  changesSinceCursor: Array<{
    nodeId: string;
    title: string;
    type: 'core' | 'neuron' | 'skill' | 'workflow';
    updatedAt: string;
    changeType: 'created' | 'updated' | 'deleted';
  }>;
  workingSet?: {
    nodes: Array<{
      id: string;
      title: string;
      description: string;
      contentSnippet: string;
      score?: number;
    }>;
    query: string;
  };
  writeBackHint: string;
  omissions: OrientOmissions;
  nextCall?: {
    cursor: string;
    recommendedPollIntervalSeconds: number;
  };
  responseCap: ResponseCapContract;
}

export interface OrientCacheKeyContext {
  authorizationHash: string;
  sortedScopes: string[];
  workspaceId: string;
  contractVersion: string;
  guidanceVersion: string;
}

export const ORIENT_CACHE_SENSITIVE_SECTIONS = [
  'changesSinceCursor',
  'reviewDecisionsSinceCursor',
  'acknowledgedReportsSinceCursor',
  'pendingProposalCount',
  'changesRequestedProposalCount',
  'revisionRequests',
  'pendingDigestCount',
  'expiringDigests',
  'dueWorkflows',
  'workingSet',
] as const;
