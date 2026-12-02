/** Versioned omission metadata shared by API-shaped reads and the MCP envelope. */
export const RESPONSE_CAP_VERSION = '1' as const;

/** Absolute serialized text cap enforced by the MCP result fail-safe. */
export const MCP_TOOL_RESPONSE_MAX_BYTES = 32_000;
/** API payload target leaves room for the MCP result envelope and resource links. */
export const MCP_API_RESPONSE_TARGET_BYTES = 26_000;
export const MCP_API_RESPONSE_MIN_BYTES = 8_000;
export const MCP_RESOURCE_LINK_LIMIT = 20;

export type ResponseCapStrategy =
  | 'none'
  | 'content_truncated'
  | 'content_omitted'
  | 'items_omitted'
  /** Whole items did not fit and are read with `nextCall` (brain_workflow_due's deferredWorkflows). */
  | 'items_deferred'
  /** Item structure (workflow steps, rules, outputs) was omitted and pages from records resources. */
  | 'structure_paged'
  | 'mixed'
  | 'fallback_field_stripped'
  | 'fallback_arrays_capped'
  | 'fallback_payload_omitted';

export interface ResponseCapAffectedField {
  field: string;
  omittedItems?: number;
  truncatedItems?: number;
}

export interface ResponseCapNextCall {
  arguments: Record<string, unknown>;
  reason: string;
  tool: string;
}

export interface ResponseCapContract {
  affected: ResponseCapAffectedField[];
  applied: boolean;
  byteBudget: number;
  /** True only when the generic MCP safety net, rather than a domain shaper, changed the payload. */
  failSafeApplied: boolean;
  measuredBytes: number;
  nextCall?: ResponseCapNextCall;
  note?: string;
  strategy: ResponseCapStrategy;
  version: typeof RESPONSE_CAP_VERSION;
  /** Compatibility fields retained for one response-contract release. */
  maxBytes?: number;
  returnedNodeCount?: number;
  totalNodeCount?: number;
}

export function utf8JsonByteLength(value: unknown, pretty = false): number {
  return new TextEncoder().encode(JSON.stringify(value ?? null, null, pretty ? 2 : undefined)).byteLength;
}

export function clampMcpApiResponseBytes(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) return MCP_API_RESPONSE_TARGET_BYTES;
  return Math.max(MCP_API_RESPONSE_MIN_BYTES, Math.min(Math.trunc(parsed), MCP_API_RESPONSE_TARGET_BYTES));
}
