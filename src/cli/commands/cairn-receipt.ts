// `plune run import <report> --receipt <file>`: what Cairn's validation run proved, carried into the run as counts.
//
// The file is Cairn's `receipt.json` (`cairn automate --validate`) or the `report.json` of `cairn explore`, which holds the
// same object under `receipt` and the run's model cost under `cost`. It becomes `meta.receipt` and `meta.usage`. The platform
// takes those two objects strictly, so each is built key by key from what it knows; a test's name or error is never in them.

import * as fs from 'node:fs';
import type { E2eUsage } from '../../importers/e2e-report.js';
import { rerunStatus, type RepairReport } from './cairn-repair.js';
import { RunCommandError } from './run-lifecycle.js';

const VERDICTS = ['passed', 'failed', 'incomplete'] as const;
const CLASSES = ['assertion', 'timeout', 'action-timeout', 'environment', 'other'] as const;
/** The largest count the platform takes. */
const COUNT_MAX = 100_000;

/** `meta.receipt` of the run. A count that was not measured is absent, never 0. */
export interface ReceiptMeta {
  verdict: (typeof VERDICTS)[number];
  planned: number;
  passed: number;
  failed: number;
  incomplete: number;
  failures: Partial<Record<(typeof CLASSES)[number], number>>;
  weakPasses: { onRetry: number; withoutAssertion?: number; withoutReadBack?: number };
  heals?: { proposed: number; confirmed?: number };
}

export interface CairnReceipt {
  meta: ReceiptMeta;
  usage?: E2eUsage;
  /** Test name to its final status, read only to confirm a repair; empty for a `report.json`, which has no list. Never sent. */
  statuses: ReadonlyMap<string, string>;
}

const objectOf = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/**
 * The model cost in a `report.json`, or in a `receipt.json` of a Cairn newer than 0.19.0. `totalCostUsd` is null when a model has no known price: then there is no `costUsd`,
 * never 0. No tokens means no model call, or a provider that did not count them: nothing is known, and nothing is sent.
 */
function usageOf(cost: Record<string, unknown>): E2eUsage | undefined {
  const { totalTokens, totalCostUsd } = cost;
  if (!Number.isInteger(totalTokens) || (totalTokens as number) <= 0) return undefined;
  return {
    ...(typeof totalCostUsd === 'number' && Number.isFinite(totalCostUsd) && totalCostUsd >= 0 ? { costUsd: totalCostUsd } : {}),
    tokens: totalTokens as number,
  };
}

/** Read the receipt, or refuse the file by name before anything is sent: the platform would refuse the whole run for one wrong count. */
export function readReceipt(file: string): CairnReceipt {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new RunCommandError(`Cannot read ${file} as JSON — pass the receipt.json or the report.json Cairn wrote in its run folder.`);
  }
  const doc = objectOf(raw);
  const receipt = 'receipt' in doc ? objectOf(doc['receipt']) : doc;
  const verdict = VERDICTS.find((v) => v === receipt['verdict']);
  if (verdict === undefined) {
    throw new RunCommandError(`${file} holds no Cairn receipt (no verdict) — Cairn 0.18.0 or newer writes one when it validates the tests.`);
  }
  const count = (from: Record<string, unknown>, key: string): number => {
    const n = from[key];
    if (Number.isInteger(n) && (n as number) >= 0 && (n as number) <= COUNT_MAX) return n as number;
    throw new RunCommandError(`${file} is not a receipt Plune can take: "${key}" is not a whole number from 0 to ${COUNT_MAX}.`);
  };
  const weak = objectOf(receipt['weakPasses']);
  const failures: ReceiptMeta['failures'] = {};
  const given = objectOf(receipt['failures']);
  for (const key of Object.keys(given)) {
    const known = CLASSES.find((c) => c === key) ?? 'other';
    failures[known] = (failures[known] ?? 0) + count(given, key);
  }
  const usage = usageOf(objectOf(doc['cost']));
  const tests = Array.isArray(receipt['tests']) ? receipt['tests'].map(objectOf) : [];
  return {
    meta: {
      verdict,
      planned: count(receipt, 'planned'),
      passed: count(receipt, 'passed'),
      failed: count(receipt, 'failed'),
      incomplete: count(receipt, 'incomplete'),
      failures,
      weakPasses: {
        onRetry: count(weak, 'onRetry'),
        ...('withoutAssertion' in weak ? { withoutAssertion: count(weak, 'withoutAssertion') } : {}),
        ...('withoutReadBack' in weak ? { withoutReadBack: count(weak, 'withoutReadBack') } : {}),
      },
    },
    ...(usage !== undefined ? { usage } : {}),
    statuses: new Map(tests.flatMap((t) => (typeof t['test'] === 'string' && typeof t['status'] === 'string' ? [[t['test'], t['status']] as const] : []))),
  };
}

/**
 * The tests a repair proposed a rename for, and how many of them passed when run again. `confirmed` only when the repair says
 * the renamed tests ran again and, for every one of them, both files name its result and agree: a receipt of another run, or
 * a file that does not say, confirms nothing. Undefined for a repair with no list of renames.
 */
export function healsOf(repair: RepairReport, statuses: CairnReceipt['statuses']): ReceiptMeta['heals'] {
  if (repair.renames === undefined) return undefined;
  const healed = [...new Set(repair.renames.map((r) => r.test))];
  const again = healed.map((test) => {
    const [said, proved] = [rerunStatus(repair, test), statuses.get(test)];
    return said === undefined || proved === undefined || (said === 'passed') !== (proved === 'passed') ? undefined : said;
  });
  const shown = repair.replayed && healed.length > 0 && !again.includes(undefined);
  return { proposed: healed.length, ...(shown ? { confirmed: again.filter((s) => s === 'passed').length } : {}) };
}
