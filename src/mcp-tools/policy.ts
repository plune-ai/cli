/**
 * The gate of an MCP call: what may be done without a person, what may be done after one has seen it,
 * and what may not be done at all.
 *
 * The order is `deny` → `ask` → `allow`: a rule that forbids wins over a rule that asks, and a rule that asks wins
 * over one that allows. What is left over is decided by the tool itself: a tool that only reads is allowed, a tool
 * that only proposes into the review queue is allowed, a tool that writes is asked about. A rule whose pattern means nothing, and a configuration that cannot be read, only
 * ever narrow the permission - they never widen it.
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
 * The tools that only put a proposal into the review queue: nothing they send acts until a person approves it in
 * Plune, so that approval is the person's gate and the call itself is not asked about. A rule can still ask about
 * them or forbid them. Their arguments are a whole plan or a list of cases, which no preview shows whole, so asking
 * would only ever refuse them.
 */
export const PROPOSAL_TOOLS = ['plune_case_propose', 'plune_strategy_propose', 'plune_endpoint_propose'] as const;

/** A rule: which tools it speaks of (`plune_*` is the family), and what it says about them. */
export interface PermissionRule {
  /** A tool name, or a family of them: `plune_cases_*`. A name that is no tool is ignored. */
  pattern: string;
  decision: PermissionDecision;
  /** Who the rule is about: a session or a project. A rule of no session is a rule of the project. */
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
const TOKEN_INSIDE = /\b(?:sk|pk|ghp|gho|xox[baprs]|AKIA|ASIA)[-_][A-Za-z0-9_-]{8,}|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+|\bBearer\s+\S+/gi;
/** A `key=value` or `key: value` pair inside a string: a query string, a connection string, a sentence. */
const PAIR_INSIDE = /([A-Za-z][A-Za-z0-9_-]*)(\s*[=:]\s*)([^\s&;,'"]+)/g;

/**
 * A string with the secrets written inside it hidden (#3510): the value of a pair whose key names a secret
 * (`password=…`, `api_key: …`), and a token among other words. A string that is itself a token is `MASK` whole.
 */
function maskInside(value: string): string {
  if (looksLikeToken(value)) return MASK;
  return value
    .replace(TOKEN_INSIDE, MASK)
    .replace(PAIR_INSIDE, (pair, key: string, sep: string) => (isSecretKey(key) ? `${key}${sep}${MASK}` : pair));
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
 * A rule of a session that is not this session does not speak of this call.
 */
export function decidePermission(
  tool: string,
  writes: boolean,
  policy: PermissionPolicy,
): PermissionOutcome {
  const applicable = policy.rules.filter(
    (rule) =>
      patternMatches(rule.pattern, tool) &&
      (rule.scope !== 'session' || (policy.sessionId !== undefined && rule.scope === 'session')),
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
    return { decision: 'allow', tool, reason: `${tool} only proposes: a person approves it in the review queue` };
  return { decision: 'ask', tool, reason: `${tool} writes and no rule allows it` };
}

/**
 * The rules as they are read from a file or an environment variable. A configuration that cannot be read, a rule
 * that means nothing, and a pattern that speaks of no tool of the contract at all, only narrow: the permission
 * becomes `ask`, never `allow`.
 */
export function parsePolicy(raw: string, sessionId?: string): PermissionPolicy {
  const empty: PermissionPolicy = { rules: [], sessionId };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return empty;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return empty;
  const list = (parsed as { rules?: unknown }).rules;
  if (!Array.isArray(list)) return empty;
  const rules: PermissionRule[] = [];
  for (const item of list) {
    if (typeof item !== 'object' || item === null) continue;
    const rule = item as { pattern?: unknown; decision?: unknown; scope?: unknown };
    if (typeof rule.pattern !== 'string' || rule.pattern === '') continue;
    if (rule.decision !== 'deny' && rule.decision !== 'ask' && rule.decision !== 'allow') continue;
    // A pattern that speaks of no tool of the contract means nothing: it is dropped, so it can never widen.
    if (!PLUNE_TOOLS.some((tool) => patternMatches(rule.pattern as string, tool.name))) continue;
    rules.push({
      pattern: rule.pattern,
      decision: rule.decision,
      ...(rule.scope === 'session' || rule.scope === 'project' ? { scope: rule.scope } : {}),
    });
  }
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
