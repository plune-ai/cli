// Diff reporter (ADR-GA03; mirrors ADR-RP02 pure-renderers). Renders a RunDiff to
// console | json | markdown. The markdown form is the PR-comment body: it leads with a hidden
// sticky marker so the Action can find-and-update a single comment (AC-3.2). It carries only eval
// ids + statuses — no row outputs, no secrets (AC-5.3). Pure; never colored.

import type { RunDiff, EvalDiff, DiffMatrix, EvalDiffStatus } from '../diff/diff.js';
import type { GateName, GateState } from '../diff/gates.js';
import type { Waiver } from '../diff/waivers.js';
import type { Comparison, Word } from '../diff/stats.js';
import { MIN_ATTEMPTS } from '../diff/stats.js';
import type { DiffAdvice } from '../diff/advice.js';
import { noCommands, noCommandsJson } from '../mcp-testing/report/human.js';
import type { RunResult } from '../types/results.js';
import { mdCell, safeLine, unsteadyRows } from './helpers.js';

/** How a gate, or a cell of the model matrix, says a value could not be measured. */
export const NOT_MEASURED = 'not measured';

export const STICKY_MARKER = '<!-- plune-eval-diff -->';
export type DiffFormat = 'console' | 'json' | 'markdown';

const BADGE: Record<EvalDiffStatus, string> = {
  regression: '🔴 regression',
  improvement: '🟢 improvement',
  'pre-existing-fail': '⚪ pre-existing fail',
  'new-fail': '🆕 new fail',
  'new-pass': '🟢 new pass',
  'stable-pass': '✅ stable',
  errored: '⚠️ errored',
  unmeasured: '⚠️ not measured',
  removed: '➖ removed',
};

const GATE_STATE: Record<GateState, { mark: string; text: string }> = {
  passed: { mark: '✅', text: 'passed' },
  failed: { mark: '❌', text: 'failed' },
  unmeasured: { mark: '⚠️', text: NOT_MEASURED },
  waived: { mark: '🟡', text: 'waived' },
};

// The headline: a regression first (unless a waiver lifted it), then a failed gate, then evals never
// measured, then a gate not measured, and only then green.
function headline(d: RunDiff): { mark: string; text: string } | null {
  const gates = d.gates?.gates ?? [];
  const named = (state: GateState): string[] => gates.filter((g) => g.state === state).map((g) => g.gate);
  const regression = gates.find((g) => g.gate === 'regression');
  if (d.summary.hasRegression && regression?.state !== 'waived')
    return { mark: '❌', text: `${d.summary.regressions} regression(s)` };
  if (named('failed').length > 0) return { mark: '❌', text: `gate failed: ${named('failed').join(', ')}` };
  if (d.summary.unmeasured > 0) return { mark: '⚠️', text: `${d.summary.unmeasured} eval(s) not measured` };
  if (named('unmeasured').length > 0) return { mark: '⚠️', text: `not measured: ${named('unmeasured').join(', ')}` };
  if (named('waived').length > 0) return { mark: '✅', text: `gates passed (${named('waived').length} waived)` };
  return null;
}

const capital = (t: string): string => t.charAt(0).toUpperCase() + t.slice(1);

function amount(gate: GateName, n: number | undefined): string {
  if (n === undefined) return '—';
  if (gate === 'pass-rate') return `${n} pp`;
  if (gate === 'cost') return `$${n}`;
  if (gate === 'cost-increase') return `${n}%`;
  return String(n);
}

// A waiver's reason is the repository's own text: kept on one line.
const oneLine = safeLine;
const cell = mdCell;
/** A name as a code span: a backtick of its own would end the span and let the rest render. */
const code = (t: string): string => `\`${safeLine(t).replaceAll('`', "'")}\``;
const target = (w: Waiver, quote: (t: string) => string): string =>
  w.eval === undefined ? w.gate : `${w.gate} of ${quote(w.eval)}`;

function waiverLines(d: RunDiff, quote: (t: string) => string, text: (t: string) => string): string[][] {
  const { applied, expired, unused } = d.gates!.waivers;
  return [
    applied.map((w) => `${target(w, quote)} until ${w.expires}: ${text(w.reason)}`),
    expired.map((w) => `${target(w, quote)} on ${w.expires}: ${text(w.reason)}`),
    unused.map((w) => `${target(w, quote)} until ${w.expires}: ${text(w.reason)}`),
  ];
}

function gatesMarkdown(d: RunDiff): string[] {
  if (d.gates === undefined) return [];
  const out = ['### Gates', '', '| Gate | State | Value | Threshold | Reason |', '| --- | --- | --- | --- | --- |'];
  for (const g of d.gates.gates) {
    const s = GATE_STATE[g.state];
    out.push(
      `| ${g.gate} | ${s.mark} ${s.text} | ${amount(g.gate, g.value)} | ${amount(g.gate, g.threshold)} | ${cell(g.reason)} |`,
    );
  }
  out.push('');
  const details = d.gates.gates.flatMap((g) => (g.details ?? []).map((x) => `- ${g.gate}: ${cell(x)}`));
  const [applied, expired, unused] = waiverLines(d, code, cell);
  const lines = [
    ...details,
    ...applied!.map((l) => `- Waived: ${l}`),
    ...expired!.map((l) => `- Expired: ${l}`),
    ...unused!.map((l) => `- Unused: ${l}`),
  ];
  if (lines.length > 0) out.push(...lines, '');
  return out;
}

function gatesConsole(d: RunDiff): string[] {
  if (d.gates === undefined) return [];
  const out = ['Gates:'];
  for (const g of d.gates.gates) {
    const value = g.value === undefined ? '' : `: ${amount(g.gate, g.value)}`;
    const limit = g.threshold === undefined ? '' : ` (limit ${amount(g.gate, g.threshold)})`;
    out.push(`  ${g.gate}: ${GATE_STATE[g.state].text}, ${oneLine(g.reason)}${value}${limit}`);
    for (const x of g.details ?? []) out.push(`    ${oneLine(x)}`);
  }
  const [applied, expired, unused] = waiverLines(d, oneLine, oneLine);
  out.push(
    ...applied!.map((l) => `  waived: ${l}`),
    ...expired!.map((l) => `  expired waiver: ${l}`),
    ...unused!.map((l) => `  unused waiver: ${l}`),
  );
  return out;
}

const WORD: Record<Word, string> = {
  worse: 'probably worse',
  better: 'probably better',
  'no-difference': 'no difference visible',
  'too-few': 'too few attempts',
};

const comparisonText = (c: Comparison): string => `${WORD[c.word]}: ${c.reason}`;

const countsText = (counts: Record<string, number>): string =>
  Object.entries(counts)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([tool, n]) => `${oneLine(tool)} ${n}`)
    .join(', ') || '(no rows)';

// The advice as plain lines; each format only decides how a line is marked up. Names and numbers only, never row content.
const NOT_COMPARED = 'not compared';
const DIFFERED =
  ' (the descriptions of the tools differed between the runs: this is the experiment, not a change of the same thing)';

// Names that came from a server or a file stay on their own line.
function adviceLines(a: DiffAdvice): { heading: string; lines: string[] }[] {
  const sections: { heading: string; lines: string[] }[] = [];
  const unavailable = (lines: string[]): string => {
    const text = lines.map(oneLine).join('; ');
    return text.startsWith(NOT_COMPARED) ? text : `${NOT_COMPARED}, ${text}`;
  };
  const stats = a.evals.map(
    (e) =>
      `${oneLine(e.id)}: ${e.comparison !== undefined ? comparisonText(e.comparison) : unavailable(e.unavailable!)}${e.descriptionsDiffer === true ? DIFFERED : ''}`,
  );
  if (a.overall.comparison !== undefined || a.overall.unavailable !== undefined)
    stats.push(
      `all evals together: ${a.overall.comparison !== undefined ? comparisonText(a.overall.comparison) : unavailable(a.overall.unavailable!)}${a.overall.descriptionsDiffer === true ? DIFFERED : ''}`,
    );
  if (stats.length > 0)
    sections.push({
      heading: `Pass rates (at least ${MIN_ATTEMPTS} attempts with a verdict on each side; a guide, not a proof)`,
      lines: stats,
    });
  const x = a.experiment;
  if (x !== undefined) {
    const names = (l: string[]): string => l.map(oneLine).join(', ') || 'none';
    const lines = [
      `descriptions replaced: baseline ${names(x.baseline)}; current ${names(x.current)}`,
    ];
    if (x.unavailable !== undefined)
      lines.push(
        `${NOT_COMPARED}, the two runs differ in more than the descriptions: ${x.unavailable.map(oneLine).join('; ')}`,
      );
    for (const e of x.evals) {
      lines.push(
        `${oneLine(e.id)}: first tool called, baseline ${countsText(e.firstTool.baseline)}; current ${countsText(e.firstTool.current)}`,
      );
      if (e.hit !== undefined)
        lines.push(`${oneLine(e.id)}: first-tool hit, ${comparisonText(e.hit.comparison)}`);
    }
    sections.push({ heading: 'Experiment with descriptions', lines });
  }
  return sections;
}

function adviceMarkdown(d: RunDiff): string[] {
  if (d.advice === undefined) return [];
  const out = ['### Advice (does not affect the exit code)', '', d.advice.note, ''];
  for (const s of adviceLines(d.advice))
    out.push(`**${s.heading}**`, '', ...s.lines.map((l) => `- ${cell(l)}`), '');
  return out;
}

function adviceConsole(d: RunDiff): string[] {
  if (d.advice === undefined) return [];
  const out = ['Advice (does not change the exit code):'];
  for (const s of adviceLines(d.advice))
    out.push(`  ${s.heading}:`, ...s.lines.map((l) => `    ${l}`));
  return out;
}

function summaryLine(d: RunDiff): string {
  const s = d.summary;
  return [
    `${s.regressions} regression(s)`,
    `${s.improvements} improvement(s)`,
    `${s.newFails} new-fail`,
    `${s.preExistingFails} pre-existing-fail`,
    `${s.errored} errored`,
    `${s.removed} removed`,
    `${s.unmeasured} not measured`,
    `${s.stablePasses} stable`,
  ].join(' · ');
}

/**
 * How long the markdown diff may be, in characters, so the sticky comment is accepted. The limit of a GitHub
 * comment body is 65,536 characters, the commonly cited figure, not confirmed by GitHub's documentation
 * (its REST reference for issue comments states no limit). This budget stays well below it.
 */
export const COMMENT_BUDGET = 60_000;

// Most important first: what a reader must see before anything else when the table has to be cut.
const IMPORTANCE: EvalDiffStatus[] = [
  'regression',
  'errored',
  'unmeasured',
  'new-fail',
  'removed',
  'pre-existing-fail',
  'improvement',
  'new-pass',
  'stable-pass',
];

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/**
 * The matrix of a diff of several models: only the cells that changed or still fail (a stable pass is a check
 * mark), as whole table rows. Rows are cut, least important first, until `room` characters are enough; what was
 * cut is counted in the last line.
 */
function matrixMarkdown(d: RunDiff, room: number): string[] {
  const m = d.matrix!;
  const rank = (e: EvalDiff | null): number => (e === null ? IMPORTANCE.length : IMPORTANCE.indexOf(e.status));
  const listed = m.rows
    .map((r, i) => ({ r, i, best: Math.min(...r.cells.map(rank)), changed: r.cells.filter((c) => c !== null && c.status !== 'stable-pass').length }))
    .filter((x) => x.changed > 0);
  const head = [`| Eval | ${m.models.map((x) => cell(x.model)).join(' | ')} |`, `| --- | ${m.models.map(() => '---').join(' | ')} |`];
  const line = (r: DiffMatrix['rows'][number]): string =>
    `| ${cell(r.eval)} | ${r.cells.map((c) => (c === null ? '—' : c.status === 'stable-pass' ? '✅' : BADGE[c.status])).join(' | ')} |`;
  const stable = m.rows.flatMap((r) => r.cells).filter((c) => c?.status === 'stable-pass').length;
  const tail = stable > 0 ? [plural(stable, 'stable pass', 'stable passes') + ' not listed', ''] : [];
  if (listed.length === 0) return tail.length > 0 ? ['_' + tail[0] + '_', ''] : [];

  // Keep rows from the most important down; the first row that does not fit ends the table.
  const byImportance = [...listed].sort((a, b) => a.best - b.best || a.i - b.i);
  const note = (n: number): string => `_${plural(n, 'more cell', 'more cells')} in the job summary_`;
  const total = listed.reduce((n, x) => n + x.changed, 0);
  const keep: typeof listed = [];
  let used = [...head, '', ...tail].join('\n').length + note(total).length + 2;
  for (const x of byImportance) {
    const cost = line(x.r).length + 1;
    if (used + cost > room) break;
    used += cost;
    keep.push(x);
  }
  const shown = keep.sort((a, b) => a.i - b.i);
  const left = total - shown.reduce((n, x) => n + x.changed, 0);
  return [
    ...(shown.length > 0 ? [...head, ...shown.map((x) => line(x.r)), ''] : []),
    ...(left > 0 ? [note(left), ''] : []),
    ...(tail.length > 0 ? ['_' + tail[0] + '_', ''] : []),
  ];
}

/** How many unsteady rows the markdown names before it only counts the rest. */
const UNSTEADY_LISTED = 10;

// One line naming the rows of the current run that passed some of their repeats but not all (the report's
// ` · flaky 0.6` mark): stable passes are not listed in the table, so a per-row mark would miss them. Read-only.
function unsteadyLine(current: RunResult | undefined): string[] {
  const rows = current === undefined ? [] : unsteadyRows(current);
  if (rows.length === 0) return [];
  const named = rows.slice(0, UNSTEADY_LISTED).map((r) => `${code(r.id)}${r.mark}`);
  const more = rows.length > UNSTEADY_LISTED ? `, and ${rows.length - UNSTEADY_LISTED} more` : '';
  return ['', `Unsteady in this run: ${named.join(', ')}${more}`];
}

export function renderDiffMarkdown(d: RunDiff, budget: number = COMMENT_BUDGET, current?: RunResult): string {
  const out: string[] = [STICKY_MARKER, '## Plune eval diff', ''];
  const head = headline(d);
  out.push(head ? `### ${head.mark} ${capital(head.text)}` : '### ✅ No regressions');
  out.push('');

  // Stable passes are summarized, not listed — only changes are worth a row.
  const notable = d.evals.filter((e) => e.status !== 'stable-pass');
  if (d.matrix !== undefined) {
    const rest = [...gatesMarkdown(d), ...adviceMarkdown(d), `_${summaryLine(d)}_`, ...unsteadyLine(current)].join('\n');
    out.push(...matrixMarkdown(d, budget - out.join('\n').length - rest.length - 2));
  } else if (notable.length > 0) {
    out.push('| Eval | Baseline → Current | Change |');
    out.push('| --- | --- | --- |');
    for (const e of notable) {
      out.push(`| ${cell(e.id)} | ${e.baseline} → ${e.current} | ${BADGE[e.status]} |`);
    }
    out.push('');
  }
  out.push(...gatesMarkdown(d));
  out.push(...adviceMarkdown(d));
  out.push(`_${summaryLine(d)}_`);
  out.push(...unsteadyLine(current));
  return out.join('\n');
}

function renderDiffConsole(d: RunDiff): string {
  const head = headline(d);
  const out: string[] = [`Plune eval diff: ${head ? head.text : 'no regressions'}`];
  for (const e of d.evals) {
    if (e.status === 'stable-pass') continue;
    out.push(`  ${oneLine(e.id)}: ${e.baseline} -> ${e.current} [${e.status}]`);
  }
  out.push(...gatesConsole(d));
  out.push(...adviceConsole(d));
  out.push(summaryLine(d));
  return out.join('\n');
}

function renderDiffJson(d: RunDiff): string {
  return JSON.stringify(d, null, 2);
}

/** `current` is the current run, read only for the markdown's unsteady line; the JSON and console forms ignore it. */
export function renderDiff(d: RunDiff, format: DiffFormat = 'console', current?: RunResult): string {
  // Names in a file may come from a server: no line may read as a CI workflow command.
  if (format === 'json') return noCommandsJson(renderDiffJson(d));
  if (format === 'markdown') return noCommands(renderDiffMarkdown(d, COMMENT_BUDGET, current));
  return noCommands(renderDiffConsole(d));
}
