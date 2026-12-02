/**
 * Shared contracts for safe intent compilation and tools
 * brain_remember and brain_amend
 */

import type { NodeSource } from './node-source';

export const INTENT_MAX_RELATIONS = 10;
export const INTENT_MAX_TAGS = 10;

export interface RememberIntentInput {
  replacesProposalId?: string;
  title: string;
  content: string;
  description?: string;
  parent?: string;
  relatesTo?: string[];
  tags?: string[];
  source?: NodeSource;
  agentName?: string;
  agentModel?: string;
  why?: string;
  idempotencyKey?: string;
}

export interface AmendIntentInput {
  replacesProposalId?: string;
  node: string;
  append?: string;
  replace?: string;
  title?: string;
  /** New summary. Omitted on replace, a summary that was only the old content's opening is regenerated. */
  description?: string;
  why?: string;
  relatesTo?: string[];
  tags?: string[];
  source?: NodeSource;
  agentName?: string;
  agentModel?: string;
  idempotencyKey?: string;
}

export type IntentErrorCode =
  | 'exact_node_exists'
  | 'ambiguous_target'
  | 'ambiguous_reference'
  | 'target_not_neuron'
  | 'target_not_found'
  | 'missing_reference'
  | 'precise_change_required'
  | 'stale_write'
  | 'invalid_mutation'
  | 'invalid_arguments'
  | 'ref_mismatch';

export interface IntentCandidateNode {
  id: string;
  title: string;
  type?: string;
  score?: number;
}

export interface IntentErrorResponse {
  isError: true;
  code: IntentErrorCode;
  message: string;
  candidates?: IntentCandidateNode[];
  correctiveStep?: string;
}

export interface CompiledIntentResult {
  isError?: false;
  action: 'created' | 'updated' | 'no_op';
  proposalId?: string;
  proposalStatus?: 'pending' | 'applied';
  neuronId?: string;
  applied: boolean;
  title: string;
  correctiveStep?: string;
  warnings?: string[];
}
