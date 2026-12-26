// Pure baseline-vs-current comparison for two RunResults (ADR-GA03).
//
// This module has NO I/O and imports only the frozen contract module (its types and the pure
// `rowStatus` that sits beside them) — it is the pure-core enabler
// that keeps the GitHub Action a thin edge (constitution §5). `RunDiff` is INTENTIONALLY not
// added to the frozen public barrel (types/public.ts): the contract the Action couples to is
// the stdout of `plune diff`, not this TS type.

import type { RunResult, EvalResult } from '../types/results.js';
import { baseEvalId, rowStatus } from '../types/results.js';
import type { GatesReport } from './gates.js';
import type { DiffAdvice } from './advice.js';

// 'unjudged': no row got a verdict — every row blocked or skipped, or no rows at all.
export type EvalStatus = 'passed' | 'failed' | 'errored' | 'unjudged';
export type EvalPresence = EvalStatus | 'absent';

export type EvalDiffStatus =
  | 'regression' // baseline passed → current failed (the only status that gates — AC-2.2/AC-4)
  | 'improvement' // baseline not-passing → current passed
  | 'pre-existing-fail' // failed on both — NOT a regression (AC-2.3)
  | 'new-fail' // absent in baseline → current failed; surfaced but does NOT gate (AC-2.5)
  | 'new-pass' // absent in baseline → current passed
  | 'stable-pass' // passed on both
  | 'errored' // current errored — execution error, never a regression (AC-2.6)
  | 'unmeasured' // current unjudged, or baseline errored/unjudged → current failed: no verdict to compare
  | 'removed'; // present in baseline, absent in current

export interface EvalDiff {
  id: string;
  status: EvalDiffStatus;
  baseline: EvalPresence;
  current: EvalPresence;
  /** Only for a cell of a run that listed several models: the eval id without `@<model>`, and the model it ran on. */
  eval?: string;
  provider?: { type: string; model: string };
}

/** The model x eval grid of a diff of runs that listed several models: evals and models in config order, null where a cell is in neither run. */
export interface DiffMatrix {
  models: { type: string; model: string }[];
  rows: { eval: string; cells: (EvalDiff | null)[] }[];
}

export interface RunDiffSummary {
  regressions: number;
  improvements: number;
  preExistingFails: number;
  newFails: number;
  newPasses: number;
  stablePasses: number;
  errored: number;
  removed: number;
  /**
   * Evals with no verdict: the current run errored on them or judged none
   * of their rows, or the baseline errored or judged none and the current run fails, so there was
   * nothing to compare against. Not a regression, but a
   * gate must not call such a run green.
   */
  unmeasured: number;
  hasRegression: boolean;
}

export interface RunDiff {
  evals: EvalDiff[];
  summary: RunDiffSummary;
  /** Only when a gate was asked for (`--fail-on-regression` or a limit): an added field, so the rest is unchanged. */
  gates?: GatesReport;
  /**
   * Words and intervals for the pass rates, and the experiment on tool descriptions. Advice only (MCP-D7): nothing
   * else in the diff, no gate and no exit code reads it. Absent when there is nothing to say.
   */
  advice?: DiffAdvice;
  /** Only when a run listed several models: an added field, so a diff of one model is unchanged. */
  matrix?: DiffMatrix;
}

// Eval-level status, lifted from its rows with the same precedence as exit-code.ts:
// a genuine assertion failure dominates an infra error, which dominates pass. Rows are read with the
// same `rowStatus` the run was scored with; a blocked or skipped row (never judged) is
// neither a failure nor an error here, as it is not for the exit code.
function evalStatus(e: EvalResult): EvalStatus {
  const statuses = e.rows.map(rowStatus);
  if (statuses.includes('failed')) return 'failed';
  if (statuses.includes('errored')) return 'errored';
  return statuses.includes('passed') ? 'passed' : 'unjudged';
}

/** The status of each id. Two evals of one id are one: a pass of the second does not hide a failure of the first. */
function statusById(run: RunResult): Map<string, EvalStatus> {
  const byId = new Map<string, EvalResult>();
  for (const e of run.evals) {
    const first = byId.get(e.id);
    byId.set(e.id, first === undefined ? e : { ...e, rows: [...first.rows, ...e.rows] });
  }
  return new Map([...byId].map(([id, e]) => [id, evalStatus(e)]));
}

function classify(baseline: EvalPresence, current: EvalPresence): EvalDiffStatus {
  if (current === 'errored') return 'errored'; // AC-2.6 — infra, never a regression
  if (current === 'unjudged') return 'unmeasured'; // nothing judged — never green
  if (baseline === 'absent') return current === 'passed' ? 'new-pass' : 'new-fail';
  if (current === 'absent') return 'removed';
  // baseline ∈ {passed, failed, errored, unjudged}; current ∈ {passed, failed}
  if (baseline === 'passed') return current === 'passed' ? 'stable-pass' : 'regression';
  // baseline failed, errored or unjudged → there was no green baseline to regress from
  if (current === 'passed') return 'improvement';
  return baseline === 'failed' ? 'pre-existing-fail' : 'unmeasured';
}

export function diffRuns(baseline: RunResult, current: RunResult): RunDiff {
  const baseMap = statusById(baseline);
  const curMap = statusById(current);
  const ids = [...new Set([...baseMap.keys(), ...curMap.keys()])];

  // A cell knows its model from whichever run has it; the current run's word wins.
  const cellOf = new Map<string, EvalResult>();
  for (const e of [...baseline.evals, ...current.evals]) if (e.provider !== undefined) cellOf.set(e.id, e);

  const evals: EvalDiff[] = ids.map((id) => {
    const baselineP: EvalPresence = baseMap.get(id) ?? 'absent';
    const currentP: EvalPresence = curMap.get(id) ?? 'absent';
    const cell = cellOf.get(id);
    return {
      id,
      status: classify(baselineP, currentP),
      baseline: baselineP,
      current: currentP,
      ...(cell?.provider !== undefined ? { eval: baseEvalId(cell), provider: cell.provider } : {}),
    };
  });

  const count = (s: EvalDiffStatus): number => evals.filter((e) => e.status === s).length;
  const summary: RunDiffSummary = {
    regressions: count('regression'),
    improvements: count('improvement'),
    preExistingFails: count('pre-existing-fail'),
    newFails: count('new-fail'),
    newPasses: count('new-pass'),
    stablePasses: count('stable-pass'),
    errored: count('errored'),
    removed: count('removed'),
    unmeasured: count('errored') + count('unmeasured'),
    hasRegression: count('regression') > 0,
  };

  const matrix = diffMatrix(evals);
  return { evals, summary, ...(matrix !== undefined ? { matrix } : {}) };
}

function diffMatrix(evals: EvalDiff[]): DiffMatrix | undefined {
  const cells = evals.filter((e) => e.provider !== undefined && e.eval !== undefined);
  if (cells.length === 0) return undefined;
  const models: DiffMatrix['models'] = [];
  const rows = new Map<string, EvalDiff[]>();
  for (const c of cells) {
    if (!models.some((m) => m.model === c.provider!.model)) models.push(c.provider!);
    rows.set(c.eval!, [...(rows.get(c.eval!) ?? []), c]);
  }
  return {
    models,
    rows: [...rows].map(([name, cs]) => ({
      eval: name,
      cells: models.map((m) => cs.find((c) => c.provider!.model === m.model) ?? null),
    })),
  };
}
