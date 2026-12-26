// The code snapshot of an automated case: the text of the one `test()` / `it()` call a result points
// at, as it is written in the file, so that Plune can show it on the case and draft a description from
// it. Read here, on the machine that ran the tests, because the platform never
// sees the repository.
//
// No parser: the call is found on the line the runner named and cut at its own closing parenthesis by
// a scanner that knows strings, templates, comments and regular expressions. What it cannot read is no
// snapshot, never a guess and never a failed run.

import { readFileSync } from 'node:fs';

/** What the platform keeps of a snapshot, in bytes of UTF-8: the same ceiling as a case's description. */
export const SNAPSHOT_MAX_BYTES = 16_384;

/** `test(`, `test.skip(`, `it.only(`, Mocha's `specify(` and the like — the declaration forms. `test.describe(` is not one of them. */
const CALL = /\b(?:test|it|specify)(?:\.(?:skip|fixme|only|fail|slow))?\s*\(/g;

/** After one of these a `/` opens a regular expression, not a division. */
// ponytail: by the last character only — `return /x/` reads as a division and the call is lost (no snapshot). A tokenizer when that shows up.
const BEFORE_REGEX = new Set([...'(,=:[!&|?{};+-*%<>~^']);

function skipString(src: string, i: number, quote: string): number {
  for (let j = i + 1; j < src.length; j += 1) {
    const c = src[j];
    if (c === '\\') j += 1;
    else if (c === quote) return j + 1;
    else if (c === '\n') return -1;
  }
  return -1;
}

function skipTemplate(src: string, i: number): number {
  for (let j = i + 1; j < src.length; j += 1) {
    const c = src[j];
    if (c === '\\') j += 1;
    else if (c === '`') return j + 1;
    else if (c === '$' && src[j + 1] === '{') {
      const end = matching(src, j + 2, '}');
      if (end < 0) return -1;
      j = end;
    }
  }
  return -1;
}

function skipRegex(src: string, i: number): number {
  let inClass = false;
  for (let j = i + 1; j < src.length; j += 1) {
    const c = src[j];
    if (c === '\\') j += 1;
    else if (c === '\n') return -1;
    else if (c === '[') inClass = true;
    else if (c === ']') inClass = false;
    else if (c === '/' && !inClass) {
      let k = j + 1;
      while (k < src.length && /[a-z]/i.test(src[k]!)) k += 1;
      return k;
    }
  }
  return -1;
}

/** The index of the bracket that closes the one opened just before `i`, or -1. */
function matching(src: string, i: number, close: string): number {
  const stack = [close];
  let prev = '(';
  while (i < src.length) {
    const c = src[i]!;
    const next = src[i + 1];
    let to = -2;
    if (c === '/' && next === '/') to = src.indexOf('\n', i);
    else if (c === '/' && next === '*')
      to = src.indexOf('*/', i + 2) < 0 ? -1 : src.indexOf('*/', i + 2) + 2;
    else if (c === "'" || c === '"') to = skipString(src, i, c);
    else if (c === '`') to = skipTemplate(src, i);
    else if (c === '/' && BEFORE_REGEX.has(prev)) to = skipRegex(src, i);
    if (to === -1) return -1;
    if (to !== -2) {
      // A literal is a value: a `/` after it divides. A comment changes nothing.
      if (c !== '/' || (next !== '/' && next !== '*')) prev = 'a';
      i = to;
      continue;
    }
    if (c === '(') stack.push(')');
    else if (c === '[') stack.push(']');
    else if (c === '{') stack.push('}');
    else if (c === ')' || c === ']' || c === '}') {
      if (stack.pop() !== c) return -1;
      if (stack.length === 0) return i;
    }
    if (!/\s/.test(c)) prev = c;
    i += 1;
  }
  return -1;
}

/**
 * The text of the test call declared on `line` (from 1): from its name to its own `)`, line breaks as
 * LF, no trailing `;`. `column` (from 1, as the runner reports it) picks the call when the line holds
 * more than one; without it such a line gives none rather than the wrong one. Undefined too when the
 * line holds no test call, the call does not close, or the text is larger than the platform keeps.
 */
export function callTextAt(source: string, line: number, column?: number): string | undefined {
  const lines = source.split('\n');
  if (line < 1 || line > lines.length) return undefined;
  const lineStart = lines.slice(0, line - 1).reduce((n, l) => n + l.length + 1, 0);
  const lineEnd = lineStart + lines[line - 1]!.length;
  const heads: RegExpExecArray[] = [];
  CALL.lastIndex = lineStart;
  for (let h = CALL.exec(source); h !== null && h.index < lineEnd; h = CALL.exec(source))
    heads.push(h);
  const at = column === undefined ? -1 : lineStart + column - 1;
  const head =
    heads.find((h) => h.index <= at && at < h.index + h[0].length) ??
    (heads.length === 1 ? heads[0] : undefined);
  if (head === undefined) return undefined;
  const end = matching(source, head.index + head[0].length, ')');
  if (end < 0) return undefined;
  const text = source.slice(head.index, end + 1).replace(/\r\n/g, '\n');
  return Buffer.byteLength(text, 'utf8') <= SNAPSHOT_MAX_BYTES ? text : undefined;
}

/** A word that says the value next to it is a credential. Wide on purpose: masking a harmless value
 * (`author: 'Jane'`, `bypass('x')`) costs a word of the snapshot; missing a password leaks it. */
const CREDENTIAL =
  'password|passphrase|passwd|pass|pwd|token|secret|api[-_]?key|private[-_]?key|credential|auth|session|cookie';
/** One string literal, its quote in group `q`. */
const LITERAL = String.raw`(?<q>['"\x60])(?:\\.|(?!\k<q>)[^\\\n])*\k<q>`;
/** The calls that type a value into a field: Playwright (`fill`, `type`, `pressSequentially`, `press_sequentially`,
 * .NET `FillAsync`, `TypeAsync`, `PressSequentiallyAsync`), Cypress (`type`), WebdriverIO (`setValue`, `addValue`),
 * Selenium (`sendKeys`, `send_keys`, .NET `SendKeys`). */
const TYPING = '(?:fill|type|press_?sequentially|setValue|addValue|send_?keys)(?:Async)?';
/** A call's first argument, one level of parentheses deep. */
const FIRST_ARG = String.raw`(?:[^,;\n()]|\([^()\n]*\))*`;

/** Well-known shapes of a credential, wherever they stand. */
const SHAPES: { kind: string; re: RegExp }[] = [
  { kind: 'github-token', re: /\b(?:ghp|gho|ghs|ghu)_[A-Za-z0-9]{36}\b|\bgithub_pat_\w{20,}/g },
  { kind: 'api-key', re: /\bsk-[\w-]{20,}/g },
  { kind: 'api-key', re: /\b[sr]k_(?:live|test)_[A-Za-z0-9]{10,}/g },
  { kind: 'npm-token', re: /\bnpm_[A-Za-z0-9]{20,}/g },
  { kind: 'google-key', re: /\bAIza[\w-]{30,}/g },
  { kind: 'plune-token', re: /\bplune_[A-Za-z0-9_]{16,}/g },
  { kind: 'aws-key', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { kind: 'slack-token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  {
    kind: 'private-key',
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  },
  { kind: 'jwt', re: /\beyJ[\w-]{10,4000}\.[\w-]{10,}\.[\w-]{10,}/g },
];

/**
 * A literal standing where a credential belongs: its group `lead` is kept, the literal is replaced.
 * The text may be a hostile report's, so each rule reads it in time that grows with its length: a word is taken whole (nothing of its own
 * alphabet before or after it) and asked once, by a lookahead, whether it names a credential.
 */
const PLACES: RegExp[] = [
  // `password = '…'`, `apiKey: "…"`, `'x-api-key': '…'`, a quoted key before a comma: `Map.of("password", "…")`, `put(…)`,
  // a C# index initializer: `{ ["password"] = "…" }`
  new RegExp(
    String.raw`(?<lead>(?<![\w$-])(?=[\w$-]*(?:${CREDENTIAL}))(?<role>[\w$-]+)(?![\w$-])(?:['"]?\]?\s*[:=]|['"]\s*,)\s*)${LITERAL}`,
    'gi',
  ),
  // `setToken('…')`: the call is named for a credential; `passwordInput.sendKeys('…')`: the field it types into is
  new RegExp(
    String.raw`(?<lead>(?<![\w$-])(?=[\w$-]*(?:${CREDENTIAL}))(?<role>[\w$-]+)(?![\w$-])(?:\.${TYPING})?\s*\(\s*)${LITERAL}`,
    'gi',
  ),
  // `{ name: 'session', value: '…' }`: a cookie (or any name/value pair) named for a credential
  new RegExp(
    String.raw`(?<lead>\bname\s*:\s*['"](?=[^'"\n]*?(?<role>${CREDENTIAL}))[^'"\n]*['"]\s*,\s*value\s*:\s*)${LITERAL}`,
    'gi',
  ),
];

/**
 * `.fill('#pwd', 'x')`, `user.type(passwordInput, 'x')`, `fireEvent.change(passwordInput, { target: { value: 'x' } })`: the field is named
 * in the first argument.
 */
const NAMED_FIRST = new RegExp(
  String.raw`(?<lead>(?<arg>\.(?:${TYPING}|change)\(${FIRST_ARG}),\s*(?:\{\s*target\s*:\s*\{\s*value\s*:\s*|value\s*=\s*)?)${LITERAL}`,
  'gi',
);

/**
 * The credential word in the first argument `arg` of the call at `at`, or in a typing call before it in the same statement and line, up to
 * `CALL_MAX` back. ponytail: a credential word earlier on the line masks too; never a leak.
 */
function roleInFirst(text: string, at: number, arg: string): string | undefined {
  const own = new RegExp(CREDENTIAL, 'i').exec(arg)?.[0];
  if (own !== undefined) return own;
  const before = text.slice(Math.max(0, at - CALL_MAX), at).split(/[;\n]/).at(-1)!;
  const first = before.search(new RegExp(String.raw`\.(?:${TYPING}|change)\(`, 'i'));
  return first < 0 ? undefined : new RegExp(CREDENTIAL, 'i').exec(before.slice(first))?.[0];
}

/** A value typed into what a call found: `getByLabel('Password').fill('…')`. */
const CHAINED = new RegExp(String.raw`(?<lead>\)\s*\.${TYPING}\(\s*)${LITERAL}`, 'gi');
/** How far back the call before it is looked for its opening parenthesis: no line of a test a person wrote is longer. */
const CALL_MAX = 2_000;

/**
 * The credential word in the call that closes at `at`, anywhere in it: `findElement(By.id("password")).sendKeys("…")`,
 * `getByRole(AriaRole.TEXTBOX, new Page.GetByRoleOptions().setName("Password")).fill("…")`. A call longer than `CALL_MAX`, or one whose
 * parentheses do not pair (one stands in a string), is read as far as its line and that bound go.
 */
function roleInCall(text: string, at: number): string | undefined {
  const least = Math.max(0, at - CALL_MAX);
  let from = at;
  for (let depth = 0; from >= least && text[from] !== '\n'; from--) {
    if (text[from] === ')') depth += 1;
    else if (text[from] === '(' && --depth === 0) break;
  }
  return new RegExp(CREDENTIAL, 'i').exec(text.slice(Math.max(from, least), at))?.[0];
}

/**
 * A header written out as a line (a raw request in a template, a log pasted into a test):
 * `Authorization: …`, `Cookie: …`, `x-session-id: …`. The name stays, the value goes, to the end of
 * the line or of the string. A quoted value is the literal rules' to take, and a value that is code —
 * a variable or a call followed by `,` `;` `)` `}` `]` (`sessionId: sid,`) — names no secret and stays.
 */
const HEADER_LINE =
  /((?:^|\\[nr]|\x60)[ \t>*<+-]*['"]?)((?:proxy-)?authorization|(?:set-)?cookie|(?=\w[\w-]*session|session)[\w-]+(?![\w-]))(['"]?[ \t]*:[ \t]*)(?![\w$.]+(?:\([^()\n]*\))?[ \t]*[,;)}\]])[^\s'"\x60\\][^\r\n'"\x60\\]*/gim;

/** A URL parameter whose name says credential: its value goes. */
const QUERY_PARAM =
  /([?&](?=[\w.-]*(?:token|key|secret|password|passwd|pass|pwd|auth|signature|sig|credential|session))[\w.-]+=)(?!‹)[^&#\s'"\x60]+/gi;

/**
 * The text with every credential replaced by a `‹role›` marker, the shape the platform's own masking
 * uses: by its form (a key, a token, a private key block, the value of an `Authorization` scheme), by
 * its place (a value given to something named for a credential, typed into a field that is, a header
 * line, a URL parameter, a `PLUNE_` variable), and the user:password of a URL. The platform masks
 * again before a draft; this is so that the secret never leaves the machine.
 */
export function maskCredentials(text: string): string {
  let out = text;
  for (const { kind, re } of SHAPES) out = out.replace(re, `‹${kind}›`);
  for (const re of PLACES) {
    out = out.replace(re, (...args) => {
      const groups = args.at(-1) as { lead: string; role: string; q: string };
      return `${groups.lead}${groups.q}‹${groups.role.toLowerCase().replace(/^[^a-z]+/, '')}›${groups.q}`;
    });
  }
  for (const re of [NAMED_FIRST, CHAINED]) {
    out = out.replace(re, (whole, ...args) => {
      const { lead, arg, q } = args.at(-1) as { lead: string; arg?: string; q: string };
      const [at, all] = [args.at(-3) as number, args.at(-2) as string];
      const role = arg === undefined ? roleInCall(all, at) : roleInFirst(all, at, arg);
      return role === undefined ? whole : `${lead}${q}‹${role.toLowerCase()}›${q}`;
    });
  }
  return (
    out
      .replace(HEADER_LINE, '$1$2$3‹header›')
      .replace(/\b(Bearer)([ \t]+)(?!‹)[\w.~+/=-]{8,}/g, '$1$2‹credential›')
      // `Basic` and `Token` are words too (`Basic checkout works`): only a value with a digit, `=`, `+`, `/` or a capital after a small letter (base64) is one.
      .replace(
        /\b(Basic|Token)([ \t]+)(?!‹)(?=[\w.~+/=-]*[\d=+/]|[A-Z\d_.~+/=-]*[a-z][a-z\d_.~+/=-]*[A-Z])[\w.~+/=-]{8,}/g,
        '$1$2‹credential›',
      )
      .replace(/\b(PLUNE_[A-Z0-9_]*=)(?!‹)[^\s'"\x60;,)]+/g, '$1‹env-secret›')
      .replace(QUERY_PARAM, '$1‹credential›')
      .replace(/(?<![\w+.-])([\w+.-]+:\/\/)[^\s/@'"\x60]+@/gi, '$1‹credential›@')
  );
}

/**
 * Where `maskCredentials` would mask something in `text`: the line (from 1) each masked value starts on, and the
 * value's length in characters — never the value. The same rules, read back from the masked text, so a rule
 * added there is found here too. Markers with nothing between them count as one value.
 */
export function credentialsIn(text: string): { line: number; length: number }[] {
  const masked = maskCredentials(text);
  if (masked === text) return [];
  const found: { line: number; length: number }[] = [];
  let from = 0; // in `text`
  let line = 1; // of `counted` in `text`: each part of it is looked at once
  let counted = 0;
  let at = 0; // in `masked`
  for (let open = masked.indexOf('‹', at); open >= 0; open = masked.indexOf('‹', at)) {
    const start = from + (open - at);
    let close = masked.indexOf('›', open);
    while (close >= 0 && masked[close + 1] === '‹') close = masked.indexOf('›', close + 1);
    if (close < 0) break;
    const next = masked.indexOf('‹', close + 1);
    const tail = masked.slice(close + 1, next < 0 ? undefined : next);
    // ponytail: the text after a marker is found again by its first occurrence; a value that holds that same text
    // reads shorter, which only bends the length in the warning, never whether there is one.
    const end = next < 0 ? text.length - tail.length : text.indexOf(tail, start);
    if (end < start) break;
    const marker = masked.slice(open, close + 1);
    // A marker the text already held (a masked log pasted into a test) is not a value.
    if (!(end - start === marker.length && text.startsWith(marker, start))) {
      line += text.slice(counted, start).split('\n').length - 1;
      counted = start;
      found.push({ line, length: end - start });
    }
    from = end + tail.length;
    at = close + 1 + tail.length;
  }
  return found;
}

/** Where a test is declared: its file (absolute, or from the working directory) and line, from 1. */
export interface CodeLocation {
  file: string;
  line: number;
  column?: number;
}

/**
 * The snapshot to send for a test declared at `at`: read, cut, masked, and within the platform's
 * ceiling — or undefined. `files` keeps each file read once per run.
 */
export function snapshotAt(
  at: CodeLocation,
  files: Map<string, string | null>,
): string | undefined {
  let source = files.get(at.file);
  if (source === undefined) {
    try {
      source = readFileSync(at.file, 'utf8');
    } catch {
      source = null;
    }
    files.set(at.file, source);
  }
  if (source === null) return undefined;
  const text = callTextAt(source, at.line, at.column);
  if (text === undefined) return undefined;
  const masked = maskCredentials(text);
  return Buffer.byteLength(masked, 'utf8') <= SNAPSHOT_MAX_BYTES ? masked : undefined;
}
