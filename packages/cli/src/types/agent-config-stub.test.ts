import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as real from '@brainmcp/agent-config';
import * as stub from './agent-config-stub.js';

// `tsc -p tsconfig.build.json` compiles the CLI against the emit-only stub and
// the build then points every import at the bundled canonical module. A stub
// export the canonical module lacks, or a contract that drifted, would compile
// and then fail or silently differ at runtime. `pnpm typecheck` checks the
// types below; the test checks runtime exports.
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Assert<T extends true> = T;

export type StubContractsMatchCanonical = [
  Assert<Equal<stub.McpClientProfileId, real.McpClientProfileId>>,
  Assert<Equal<stub.BrainmcpCliAllowedScope, real.BrainmcpCliAllowedScope>>,
  Assert<Equal<stub.BrainmcpCliDefaultScope, real.BrainmcpCliDefaultScope>>,
  Assert<Equal<stub.CaptureTrigger, real.CaptureTrigger>>,
  Assert<Equal<stub.ApiCaptureTrigger, real.ApiCaptureTrigger>>,
  Assert<Equal<stub.ApiCaptureTrigger<'pre_compact' | 'stop' | undefined>, real.ApiCaptureTrigger<'pre_compact' | 'stop' | undefined>>>,
  Assert<Equal<typeof stub.normalizeCaptureTrigger, typeof real.normalizeCaptureTrigger>>,
  Assert<Equal<typeof stub.scrubDigestSecrets, typeof real.scrubDigestSecrets>>,
  Assert<Equal<stub.CaptureQueueStatus, real.CaptureQueueStatus>>,
  Assert<Equal<stub.CaptureRetryClass, real.CaptureRetryClass>>,
  Assert<Equal<stub.CaptureFieldPolicy, real.CaptureFieldPolicy>>,
  Assert<Equal<stub.ConsentMode, real.ConsentMode>>,
  Assert<Equal<stub.WorkspaceSelection, real.WorkspaceSelection>>,
  Assert<Equal<stub.ConsentEligibilityReason, real.ConsentEligibilityReason>>,
  Assert<Equal<stub.ConsentAttemptStatus, real.ConsentAttemptStatus>>,
  Assert<Equal<stub.ConsentProvenance, real.ConsentProvenance>>,
];

/** Stub values that only stand in for generated text or tables. */
function isPlaceholder(value: unknown): boolean {
  return value === '' ||
    (typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).length === 0);
}

describe('agent-config emit stub', () => {
  it('exports only what the canonical module exports, with identical constants', () => {
    const canonical = real as Record<string, unknown>;
    for (const [name, value] of Object.entries(stub)) {
      assert.ok(name in canonical, `${name} is missing from @brainmcp/agent-config`);
      assert.equal(typeof canonical[name], typeof value, `${name} changed kind`);
      if (typeof value === 'function' || isPlaceholder(value)) continue;
      assert.deepEqual(canonical[name], value, `${name} drifted from @brainmcp/agent-config`);
    }
  });
});

/** Every copied function contract must agree, including future stub exports. */
type StubFunctionKeys = { [K in keyof typeof stub]: (typeof stub)[K] extends (...args: never[]) => unknown ? K : never }[keyof typeof stub];
type FunctionContractChecks = { [K in StubFunctionKeys]: K extends keyof typeof real ? Equal<(typeof stub)[K], (typeof real)[K]> : false };
export type AllStubFunctionContractsMatch = Assert<FunctionContractChecks[StubFunctionKeys]>;
