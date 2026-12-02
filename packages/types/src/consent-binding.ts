/**
 * Shared contracts for OAuth consent attempts and allowlist binding (AHI-D19, AHI-01A)
 */

export const CONSENT_POLICY_VERSION = '2026-09-03.consent-v1';
export const CONSENT_ATTEMPT_TTL_MS = 10 * 60 * 1000; // 10 minutes

export type ConsentMode = 'explicit';
export type WorkspaceSelection = 'inherited' | 'manual';

export type ConsentEligibilityReason =
  | 'eligible_for_prefill'
  | 'no_session'
  | 'no_source_grants'
  | 'conflicting_source_grants'
  | 'scope_expansion_required'
  | 'manual_requested'
  | 'reauth_revoked';

export type ConsentAttemptStatus =
  | 'pending'
  | 'approved'
  | 'consumed'
  | 'denied'
  | 'expired';

export interface ConsentProvenance {
  consentMode: 'explicit';
  workspaceSelection: 'inherited' | 'manual';
  sourceGrantIds?: string[];
  policyVersion: string;
  approvedAt: string;
}

export interface ConsentAttemptRecord {
  attemptId: string;
  userId: string;
  clientId: string;
  resource: string;
  redirectUri: string;
  codeChallenge?: string;
  requestedScopes: string[];
  allowedWorkspaceIds: string[];
  defaultWorkspaceId: string | null;
  consentMode: 'explicit';
  workspaceSelection: 'inherited' | 'manual';
  sourceGrantIds?: string[];
  status: ConsentAttemptStatus;
  policyVersion: string;
  expiresAt: string;
  createdAt: string;
}
