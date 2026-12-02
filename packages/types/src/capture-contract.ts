/**
 * Shared contracts for CLI explicit session digest capture (AHI-D01, AHI-D02, AHI-D03, AHI-016)
 */

export const CAPTURE_POLICY_VERSION = '2026-10-18.capture-v2';

export type CaptureTrigger = 'manual' | 'pre_compact' | 'session_end';

/**
 * The digest API persists and gates the pre-compact trigger as `precompact`;
 * CLI contracts and local queues spell it `pre_compact`. Every other trigger
 * keeps its spelling. `normalizeCaptureTrigger` in `@brainmcp/agent-config`
 * applies this mapping for both the CLI and the API.
 */
export type ApiCaptureTrigger<T extends string | undefined = CaptureTrigger> =
  T extends 'pre_compact' ? 'precompact' : T;

export type CaptureQueueStatus =
  | 'pending'
  | 'sending'
  | 'delivered'
  | 'failed'
  | 'cancelled'
  | 'delivery_unknown';

export type CaptureRetryClass =
  | 'retryable'
  | 'non_retryable'
  | 'auth_required'
  | 'terminal';

export interface CaptureFieldPolicy {
  hostModelLabel: boolean;
  repoMetadata: boolean;
  assistantSummary: boolean;
  editedPaths: boolean;
  includePrompts: boolean;
  readonly rawTranscripts: false;
  readonly fileContents: false;
  readonly environmentVars: false;
}

export const DEFAULT_CAPTURE_FIELD_POLICY: CaptureFieldPolicy = {
  hostModelLabel: true,
  repoMetadata: true,
  assistantSummary: true,
  editedPaths: true,
  includePrompts: false,
  rawTranscripts: false,
  fileContents: false,
  environmentVars: false,
};

export interface CaptureSubmission {
  digestId: string;
  workspaceId: string;
  digestText: string;
  captureTrigger: CaptureTrigger;
  capturePolicyVersion: string;
}
