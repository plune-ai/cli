/**
 * The gate of an MCP call: what may be done without a person, what may be done after one has seen it,
 * and what may not be done at all.
 *
 * The order is `deny` → `ask` → `allow`: a rule that forbids wins over a rule that asks, and a rule that asks wins
 * over one that allows. What is left over is decided by the tool itself: a tool that only reads is allowed, a tool
 * that only proposes into the review queue is allowed, a tool that writes is asked about. Rules that cannot be read
 * whole are refused, never read in part: a `deny` left out without a word is a call the person believes forbidden.
 *
 * The "ask" is the mechanism the tools already use: the first call changes nothing and answers with a preview and
 * a `confirm` value, and the call is repeated with that value to act. The preview is what the person sees, so it
 * is masked: a token, a password, a secret under a known key, and a value that looks like a token are hidden
 * before it is shown.
 */

import { PLUNE_TOOLS } from './contract.js';

export type PermissionDecision = 'deny' | 'ask' | 'allow';

/** The tools that overwrite or remove something of the project: a rule for the family of tools never covers them. */
export const DESTRUCTIVE_TOOLS = ['plune_api_request', 'plune_mission_update', 'plune_cases_update'] as const;

/**
 * The tools that only put a proposal into the review queue, or rows on a checklist that a person sends: nothing they send acts until a person approves it in
 * Plune, so that approval is the person's gate and the call itself is not asked about. A rule can still ask about
 * them or forbid them. Their arguments are a whole plan or a list of cases, which no preview shows whole, so asking
 * would only ever refuse them.
 */
export const PROPOSAL_TOOLS = ['plune_case_propose', 'plune_strategy_propose', 'plune_endpoint_propose', 'plune_checklist_propose', 'plune_improvement_propose'] as const;

/** A rule: which tools it speaks of (`plune_*` is the family), and what it says about them. */
export interface PermissionRule {
  /** A tool name, or a family of them: `plune_cases_*`. */
  pattern: string;
  decision: PermissionDecision;
  /** Who the rule is about: a session or a project. A rule of no session is a rule of the project. It limits `allow` alone. */
  scope?: 'session' | 'project';
}

/** How long a value of a preview may be, how deep it may go, how many items a list may hold. */
export interface PreviewLimits {
  /** The longest string a preview shows whole. */
  string: number;
  /** How many levels deep a preview goes. */
  depth: number;
  /** How many items of a list a preview shows. */
  items: number;
}

/** The rules as they are read: what may be done, and by whom. */
export interface PermissionPolicy {
  rules: readonly PermissionRule[];
  /** The session the rules of `scope: 'session'` belong to. */
  sessionId?: string | undefined;
  /** The limits of the preview, as the settings name them. */
  limits?: PreviewLimits | undefined;
}

/** A decision with the rule that brought it, and the tool it is about. */
export interface PermissionOutcome {
  decision: PermissionDecision;
  tool: string;
  /** The rule that decided, when a rule did. */
  rule?: PermissionRule;
  /** Why the decision was made, in words - the audit and the person both read it. */
  reason: string;
}

/** The mask that stands where a secret was. */
export const MASK = '•••';

/** The keys whose value is a secret whatever it looks like. */
const SECRET_KEYS = [
  'token',
  'password',
  'secret',
  'authorization',
  'apikey',
  'cookie',
  'credential',
  'jwt',
  'signature',
];

/** A value that looks like a token of some service: `sk-…`, `ghp_…`, a JWT, a bearer. */
const TOKEN_LIKE = /^(sk|pk|ghp|gho|xox[baprs]|AKIA|ASIA)[-_][A-Za-z0-9_-]{8,}$|^eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+$|^Bearer\s+\S+$/i;

/** Whether a key names a secret: `token`, `api_key`, `apiKey`, `X-Api-Key`. */
function isSecretKey(key: string): boolean {
  const name = key.toLowerCase().replace(/[^a-z]/g, '');
  return SECRET_KEYS.some((secret) => name === secret || name === `${secret}s` || name.endsWith(secret));
}

/** Whether a value looks like a token of some service. */
export function looksLikeToken(value: string): boolean {
  return TOKEN_LIKE.test(value.trim());
}

/** A token of some service standing among other words: the forms of `TOKEN_LIKE`, unanchored. */
const TOKEN_INSIDE = /\b(?:sk|pk|ghp|gho|xox[baprs]|AKIA|ASIA)[-_][A-Za-z0-9_-]{8,}|\beyJ[A-Za-z0-9_-]{8,4096}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+|\bBearer\s+\S+/gi;
/** The key of a `key=value`, `key: value` or `"key":"value"` pair inside a string, up to where its value starts. */
const KEY_INSIDE = /(?<![A-Za-z0-9_-])([A-Za-z0-9_-]+)["']?\s*[=:]\s*["']?/g;
/** Where that value ends: at the quote that opened it, else at the first character that ends a pair. */
const VALUE_AT = { '"': /(?:[^"\\]|\\[^])+/y, "'": /(?:[^'\\]|\\[^])+/y, bare: /[^\s&;,'"]+/y };

/**
 * A string with the secrets written inside it hidden (#3510): the value of a pair whose key names a secret
 * (`password=…`, `api_key: …`), and a token among other words. A string that is itself a token is `MASK` whole.
 */
function maskInside(value: string): string {
  if (looksLikeToken(value)) return MASK;
  const text = value.replace(TOKEN_INSIDE, MASK);
  let out = '';
  let from = 0;
  // The value of a key that is no secret is read on: `https://host/?token=x` is the value of `https`, with a pair in it.
  for (const pair of text.matchAll(KEY_INSIDE)) {
    if (pair.index < from || !isSecretKey(pair[1] as string)) continue;
    const start = pair.index + pair[0].length;
    const quote = text[start - 1];
    const end = quote === '"' || quote === "'" ? VALUE_AT[quote] : VALUE_AT.bare;
    end.lastIndex = start;
    const secret = end.exec(text)?.[0];
    if (secret === undefined) continue;
    out += text.slice(from, start) + MASK;
    from = start + secret.length;
  }
  return out + text.slice(from);
}

/** The limits of a preview, as the settings name them: how long a string may be, how deep, how many items. */
export const PREVIEW_LIMITS: PreviewLimits = { string: 200, depth: 3, items: 20 };

/** What a preview says about itself: whether it was cut, and why. */
export interface PreviewResult {
  value: unknown;
  /** True when something was left out. */
  truncated: boolean;
  /** Why it was cut, in words. */
  reason?: string | undefined;
}

/**
 * The preview of an action, masked and cut. A value under a secret key is hidden; a value that looks like a token
 * is hidden wherever it stands; a long string, a deep object and a long list are cut - and a cut preview says so,
 * because a person who sees half of an action cannot agree to it.
 */
export function previewOf(value: unknown, limits = PREVIEW_LIMITS): PreviewResult {
  let truncated = false;
  let reason: string | undefined;

  const walk = (input: unknown, depth: number): unknown => {
    if (input === null || input === undefined) return input;
    if (typeof input === 'string') {
      // Masked before it is cut: a secret in the part that is kept must not show either.
      const masked = maskInside(input);
      if (masked.length <= limits.string) return masked;
      truncated = true;
      reason ??= `a value longer than ${limits.string} characters`;
      return `${masked.slice(0, limits.string)}…`;
    }
    if (typeof input !== 'object') return input;
    if (depth >= limits.depth) {
      truncated = true;
      reason ??= `something nested deeper than ${limits.depth} levels`;
      return '…';
    }
    if (Array.isArray(input)) {
      const items = input.slice(0, limits.items).map((item) => walk(item, depth + 1));
      if (input.length > limits.items) {
        truncated = true;
        reason ??= `a list longer than ${limits.items} items`;
      }
      return items;
    }
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(input as Record<string, unknown>)) {
      if (isSecretKey(key)) {
        out[key] = MASK;
        continue;
      }
      if (typeof item === 'string' && looksLikeToken(item)) {
        out[key] = MASK;
        continue;
      }
      out[key] = walk(item, depth + 1);
    }
    return out;
  };

  const shown = walk(value, 0);
  return truncated ? { value: shown, truncated: true, reason } : { value: shown, truncated: false };
}

/** Whether a pattern speaks of a tool: an exact name, or a family of them (`plune_cases_*`). */
export function patternMatches(pattern: string, tool: string): boolean {
  if (pattern === tool) return true;
  if (!pattern.endsWith('*')) return false;
  const prefix = pattern.slice(0, -1);
  return tool.startsWith(prefix);
}

/** Whether a pattern speaks of a family of tools rather than of one tool by its name. */
export function isWildcard(pattern: string): boolean {
  return pattern.endsWith('*');
}

/**
 * The decision about a tool: the rules first, in the order `deny` → `ask` → `allow`, then the tool itself - a
 * tool that only reads is allowed, a tool that writes is asked about.
 *
 * A family of tools is not the same as one tool: a rule for the family (`plune_*`) never covers the tools that
 * overwrite or remove something - they are asked about whatever the family says. A rule that names one of them
 * is about that tool, and speaks of it.
 *
 * An `allow` of a session speaks only when the session is known. A `deny` or an `ask` holds whatever its scope: a rule
 * that narrows is never left out because nobody named the session.
 */
export function decidePermission(
  tool: string,
  writes: boolean,
  policy: PermissionPolicy,
): PermissionOutcome {
  const applicable = policy.rules.filter(
    (rule) =>
      patternMatches(rule.pattern, tool) &&
      (rule.decision !== 'allow' || rule.scope !== 'session' || policy.sessionId !== undefined),
  );

  for (const decision of ['deny', 'ask', 'allow'] as const) {
    const rule = applicable.find((r) => r.decision === decision);
    if (rule === undefined) continue;
    // A rule for a family of tools never covers the destructive ones: they are asked about, always.
    if (decision === 'allow' && isWildcard(rule.pattern) && (DESTRUCTIVE_TOOLS as readonly string[]).includes(tool))
      return {
        decision: 'ask',
        tool,
        rule,
        reason: `${tool} is one of the tools that overwrite or remove something, so a rule for ${rule.pattern} does not cover it`,
      };
    return {
      decision,
      tool,
      rule,
      reason:
        decision === 'deny'
          ? `a rule forbids ${tool}`
          : decision === 'ask'
            ? `a rule asks about ${tool}`
            : `a rule allows ${tool}`,
    };
  }

  if (!writes) return { decision: 'allow', tool, reason: `${tool} only reads` };
  if ((PROPOSAL_TOOLS as readonly string[]).includes(tool))
    return { decision: 'allow', tool, reason: `${tool} only proposes: a person decides in Plune, in the review queue or on the checklist` };
  return { decision: 'ask', tool, reason: `${tool} writes and no rule allows it` };
}

/** The rules are not rules: what is wrong with them, in words a person can act on. */
export class PolicyError extends Error {
  override name = 'PolicyError';
}

/**
 * The rules as they are read from a file or an environment variable. Anything that is not a rule is refused with a
 * `PolicyError` that names it: a person who wrote `deny` must not learn from a lost record that the rule was dropped.
 */
export function parsePolicy(raw: string, sessionId?: string): PermissionPolicy {
  let parsed: unknown;
  try {
    // Windows PowerShell writes a byte order mark, which is no part of the JSON.
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    throw new PolicyError('they are not JSON');
  }
  const list = typeof parsed === 'object' && parsed !== null ? (parsed as { rules?: unknown }).rules : undefined;
  if (!Array.isArray(list)) throw new PolicyError('they hold no "rules" list');
  const rules = list.map((item: unknown, i): PermissionRule => {
    const { pattern, decision, scope, ...rest } = (item ?? {}) as Record<string, unknown>;
    const at = `rule ${i + 1}`;
    // `scopes` for `scope` would leave an `allow` wider than it was written.
    const [extra] = Object.keys(rest);
    if (extra !== undefined) throw new PolicyError(`${at} has a key that is not pattern, decision or scope: ${JSON.stringify(extra)}`);
    if (typeof pattern !== 'string' || !PLUNE_TOOLS.some((tool) => patternMatches(pattern, tool.name)))
      throw new PolicyError(`${at} has a "pattern" that names no tool: ${JSON.stringify(pattern) ?? 'none'}`);
    if (decision !== 'deny' && decision !== 'ask' && decision !== 'allow')
      throw new PolicyError(`${at} has a "decision" that is not deny, ask or allow: ${JSON.stringify(decision) ?? 'none'}`);
    if (scope !== undefined && scope !== 'session' && scope !== 'project')
      throw new PolicyError(`${at} has a "scope" that is not session or project: ${JSON.stringify(scope)}`);
    return { pattern, decision, ...(scope === undefined ? {} : { scope }) };
  });
  const limits = (parsed as { limits?: unknown }).limits;
  return {
    rules,
    sessionId,
    ...(limits !== undefined && limits !== null && typeof limits === 'object'
      ? { limits: limitsOf(limits as Record<string, unknown>) }
      : {}),
  };
}

/** The limits of the preview, as the settings name them: what is not a number is the default. */
function limitsOf(raw: Record<string, unknown>): PreviewLimits {
  const number = (value: unknown, fallback: number): number =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
  return {
    string: number(raw['string'], PREVIEW_LIMITS.string),
    depth: number(raw['depth'], PREVIEW_LIMITS.depth),
    items: number(raw['items'], PREVIEW_LIMITS.items),
  };
}
