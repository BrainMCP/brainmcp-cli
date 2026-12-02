/**
 * Scheme allowlist for URLs that leave the system as `href`s (email CTAs, asset
 * links, markdown links) — shared by the API and the dashboard so both sides
 * apply the same rule.
 *
 * Zod's `z.string().url()` is purely syntactic and happily accepts
 * `javascript:alert(1)` and `data:text/html,…`, which then become executable
 * `href`s wherever the value is rendered. Only `http:` and `https:` may reach a
 * link. Returns the normalized absolute URL, or null when the value is not an
 * absolute http(s) URL (relative paths included — callers that accept them
 * must special-case them).
 */
export function safeHttpUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.toString();
  } catch {
    /* Invalid URLs are omitted from hrefs. */
  }
  return null;
}
