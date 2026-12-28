export const RULE_DIRECTIVE_MAX_CHARS = 240;
export const RULE_TRIGGERS_MAX_BYTES = 4_096;
const MAX_ENTRIES = 20;
const utf8Encoder = new TextEncoder();

export interface RuleTriggers {
  paths?: string[];
  tools?: string[];
  keywords?: string[];
}

export const RULE_TRIGGER_FIELDS = ['paths', 'tools', 'keywords'] as const;
export const RULE_TRIGGER_LIMITS = { paths: 160, tools: 80, keywords: 80 } as const;

type GlobToken = { kind: 'any' | 'star' } | { kind: 'literal'; choices: string[][] };

function parseSegment(segment: string): GlobToken[] | null {
  const tokens: GlobToken[] = [];
  const points = Array.from(segment);
  for (let i = 0; i < points.length; i++) {
    const point = points[i]!;
    if (point === '*') tokens.push({ kind: 'star' });
    else if (point === '?') tokens.push({ kind: 'any' });
    else if (point === '{') {
      const end = points.indexOf('}', i + 1);
      if (end === -1) return null;
      const choices = points.slice(i + 1, end).join('').split(',');
      if (choices.length < 2 || choices.some((choice) => !choice || choice === '.' || choice === '..' || /[{}*?]/.test(choice))) return null;
      tokens.push({ kind: 'literal', choices: choices.map((choice) => Array.from(choice)) });
      i = end;
    } else if (point === '}' || point === ',') return null;
    else tokens.push({ kind: 'literal', choices: [[point]] });
  }
  return tokens;
}

function parsePathGlob(glob: string): Array<GlobToken[] | '**'> | null {
  if (!glob || !glob.isWellFormed() || /[\p{Cc}\p{Zl}\p{Zp}\\:\[\]]/u.test(glob) || Array.from(glob).length > RULE_TRIGGER_LIMITS.paths) return null;
  const segments = glob.split('/');
  if (segments.filter((part) => part === '**').length > 2) return null;
  const parsed: Array<GlobToken[] | '**'> = [];
  for (const part of segments) {
    if (!part || part === '.' || part === '..') return null;
    if (part === '**') {
      parsed.push(part);
    } else {
      if (part.includes('**')) return null;
      const tokens = parseSegment(part);
      if (!tokens) return null;
      parsed.push(tokens);
    }
  }
  return parsed;
}

export function isRulePathGlob(value: string): boolean {
  return parsePathGlob(value) !== null;
}

export function isRuleDirective(value: string): boolean {
  return Boolean(value.trim()) && value.isWellFormed() && Array.from(value.trim()).length <= RULE_DIRECTIVE_MAX_CHARS && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value);
}

function isToolTrigger(value: string): boolean {
  const separator = value.indexOf(':');
  const name = (separator < 0 ? value : value.slice(0, separator)).trim();
  return Boolean(name) && !/\s/.test(name) && (separator < 0 || Boolean(value.slice(separator + 1).trim()));
}

export function isRuleTriggers(value: unknown): value is RuleTriggers {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entriesValid = Object.entries(value).every(([key, entries]) => {
    const field = RULE_TRIGGER_FIELDS.find((field) => field === key);
    return field !== undefined && Array.isArray(entries) && entries.length <= MAX_ENTRIES &&
      entries.every((entry) => typeof entry === 'string' && Boolean(entry.trim()) && entry.isWellFormed() &&
        !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(entry) && Array.from(entry.trim()).length <= RULE_TRIGGER_LIMITS[field] &&
        (field !== 'paths' || isRulePathGlob(entry.trim())) && (field !== 'tools' || isToolTrigger(entry)));
  });
  if (!entriesValid) return false;
  const normalized = normalizeRuleTriggers(value as RuleTriggers);
  return !normalized || utf8Encoder.encode(JSON.stringify(normalized)).byteLength <= RULE_TRIGGERS_MAX_BYTES;
}

export function normalizeRuleTriggers(value: RuleTriggers): RuleTriggers | null {
  const result: RuleTriggers = {};
  for (const field of RULE_TRIGGER_FIELDS) {
    const entries = [...new Set((value[field] ?? []).map((entry) => entry.trim()))];
    if (entries.length) result[field] = entries;
  }
  return Object.keys(result).length ? result : null;
}

export function hasRuleTriggers(triggers: RuleTriggers | null | undefined): boolean {
  return RULE_TRIGGER_FIELDS.some((field) => Boolean(triggers?.[field]?.length));
}

export function formatRuleTriggerConditions(triggers: RuleTriggers | null | undefined): string {
  if (!triggers) return '';
  return RULE_TRIGGER_FIELDS.flatMap((field) => {
    const entries = triggers[field];
    return Array.isArray(entries) && entries.length ? [`${field}: ${entries.join(', ')}`] : [];
  }).join('; ');
}

function matchSegment(tokens: GlobToken[], segment: string): boolean {
  const points = Array.from(segment);
  let matched = new Uint8Array(points.length + 1);
  matched[0] = 1;
  for (const token of tokens) {
    const next = new Uint8Array(matched.length);
    if (token.kind === 'star') {
      next[0] = matched[0]!;
      for (let i = 1; i <= points.length; i++) next[i] = matched[i]! || next[i - 1]!;
    } else if (token.kind === 'any') {
      next.set(matched.subarray(0, points.length), 1);
    } else if (token.kind === 'literal') {
      for (let i = 0; i < points.length; i++) {
        if (!matched[i]) continue;
        for (const choice of token.choices) {
          if (choice.every((point, offset) => point === points[i + offset])) next[i + choice.length] = 1;
        }
      }
    }
    matched = next;
  }
  return matched[points.length] === 1;
}

function matchesParsedRulePath(parsed: ReturnType<typeof parsePathGlob>, relativePath: string): boolean {
  if (!parsed) return false;
  const path = relativePath.replace(/^\.\//, '').split('/');
  if (path.some((segment) => !segment || segment === '..' || segment === '.' || segment.includes('\\'))) return false;
  let matched = new Uint8Array(path.length + 1);
  matched[0] = 1;
  for (const segment of parsed) {
    const next = new Uint8Array(matched.length);
    if (segment === '**') {
      next[0] = matched[0]!;
      for (let i = 1; i <= path.length; i++) next[i] = matched[i]! || next[i - 1]!;
    } else {
      for (let i = 0; i < path.length; i++) if (matched[i] && matchSegment(segment, path[i]!)) next[i + 1] = 1;
    }
    matched = next;
  }
  return matched[path.length] === 1;
}

/** Each bounded pattern token scans the input once. No regular expressions or recursion evaluate globs. */
export function matchesRulePath(glob: string, relativePath: string): boolean {
  return matchesParsedRulePath(parsePathGlob(glob), relativePath);
}

export function matchesRuleTool(trigger: string, tool: string, command?: string): boolean {
  const separator = trigger.indexOf(':');
  const name = (separator < 0 ? trigger : trigger.slice(0, separator)).trim().toLowerCase();
  if (name !== tool.trim().toLowerCase()) return false;
  if (separator < 0) return true;
  const prefix = trigger.slice(separator + 1).trim();
  const normalized = command?.trimStart() ?? '';
  return Boolean(prefix) && normalized.startsWith(prefix) && (normalized.length === prefix.length || /[\s;&|<>]/.test(normalized[prefix.length]!));
}

export function matchesRuleKeyword(keyword: string, prompt: string): boolean {
  const token = keyword.toLowerCase();
  if (!token) return false;
  const text = prompt.toLowerCase();
  const wordEnds = /[\p{L}\p{M}\p{N}_]$/u;
  const wordStarts = /^[\p{L}\p{M}\p{N}_]/u;
  for (let index = text.indexOf(token); index >= 0; index = text.indexOf(token, index + 1)) {
    if (!wordEnds.test(text.slice(Math.max(0, index - 2), index)) &&
        !wordStarts.test(text.slice(index + token.length, index + token.length + 2))) return true;
  }
  return false;
}

/** Matches a path glob against either a bare project-relative path or path-like tokens in free text. */
export function matchesRulePathInText(glob: string, text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const parsed = parsePathGlob(glob);
  if (!parsed) return false;
  if (matchesParsedRulePath(parsed, trimmed)) return true;
  for (const raw of trimmed.split(/\s+/)) {
    let start = 0;
    let end = raw.length;
    while (start < end && /["'`([{<]/.test(raw[start]!)) start++;
    while (end > start && /["'`)\]}>.,;:!?]/.test(raw[end - 1]!)) end--;
    const token = raw.slice(start, end);
    if (token && matchesParsedRulePath(parsed, token)) return true;
  }
  return false;
}

/** Matches a tool trigger against a user-entered tool test string (`Bash`, `Bash: pnpm deploy`, or `Bash pnpm deploy`). */
export function matchesRuleToolInput(trigger: string, input: string): boolean {
  const trimmed = input.trim();
  if (!trimmed) return false;
  const colon = trimmed.indexOf(':');
  const space = trimmed.search(/\s/);
  if (colon >= 0 && (space < 0 || colon < space)) {
    return matchesRuleTool(trigger, trimmed.slice(0, colon), trimmed.slice(colon + 1));
  }
  if (space >= 0) {
    return matchesRuleTool(trigger, trimmed.slice(0, space), trimmed.slice(space + 1));
  }
  return matchesRuleTool(trigger, trimmed);
}
