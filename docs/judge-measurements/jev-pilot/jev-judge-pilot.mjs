#!/usr/bin/env node
// JEV-2: Jev as a judge on rows that already have human labels. A one-off pilot script: it changes
// nothing in the CLI, the platform or Cairn. It reads a saved run of `plune`, asks Jev one yes/no question a row, and
// writes a copy of the run whose judged check carries Jev's verdict, in the shape `plune judge-check` reads.
//
//   TYPESAFE_API_KEY=... node jev-judge-pilot.mjs \
//     --run .plune/last-run.json --criteria criteria.json --out jev-run.json \
//     --threshold 0.5 --max-usd 0.05 [--model jev-1.14.0] [--form noul|choice] [--repeat 20] [--repeat-times 3]
//     [--check 1] [--only-judged-rows]
//   plune judge-check labels.jsonl --run jev-run.json
//
// criteria.json: { "<eval id>": "<what a passing answer does>" } — the judge's criterion of each eval, as its config has it.
// --threshold is required and is named BEFORE the run (R5): it is not picked on the labels it is then judged by.
// --max-usd is required (R6): the script stops before the request that could pass it, and after the one that reached it.
// --form choice asks «pass or fail» as a pick of two, in BOTH orders (2.4: Jev leans to the first option), and reports
//   the rows where the two orders disagree. The default, noul, has no order.
// --repeat N asks the first N rows again, --repeat-times K times each (1 by default), and reports whether the answers are stable.
// --only-judged-rows leaves out a row the source run holds no verdict of this check for, so that judges are compared on the
//   same rows (JEV-2 was counted this way). By default every row with an output is judged: a judge that gave no verdict has
//   missed that row, and the row stays for the others.
// --self-test runs the script's own checks against a fake server and sends nothing.
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const BASE_URL = 'https://api.typesafe.ai';
const PRICE_PER_1M_INPUT = 0.042;
const JUDGE_TYPES = ['llm-judge', 'faithfulness', 'answer-relevance', 'context-precision'];
/** 2.5: by its documentation Jev «does not count reliably». Rows that ask it to are named apart. */
const COUNTING = /\b(how many|count|number of|at least \d+|at most \d+|exactly \d+)\b|скільки|кількість|щонайменше \d+|рівно \d+/i;

export function parseArgs(argv) {
  const value = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
  const args = {
    run: value('--run'),
    criteria: value('--criteria'),
    out: value('--out'),
    model: value('--model') ?? 'jev-1.14.0',
    form: value('--form') ?? 'noul',
    threshold: value('--threshold') === undefined ? undefined : Number(value('--threshold')),
    maxUsd: value('--max-usd') === undefined ? undefined : Number(value('--max-usd')),
    repeat: Number(value('--repeat') ?? 0),
    check: value('--check') === undefined ? undefined : Number(value('--check')),
    onlyJudgedRows: argv.includes('--only-judged-rows'),
    repeatTimes: Number(value('--repeat-times') ?? 1),
  };
  const missing = ['run', 'criteria', 'out'].filter((k) => args[k] === undefined);
  if (missing.length > 0) throw new Error(`missing --${missing.join(', --')}`);
  if (!(args.threshold > 0 && args.threshold < 1)) throw new Error('--threshold is required: a probability between 0 and 1, named before the run');
  if (!(args.maxUsd > 0)) throw new Error('--max-usd is required: the spending limit of this run, in USD');
  if (args.model.endsWith('-latest')) throw new Error('--model is an exact version, not an alias: the numbers would move under it');
  if (!['noul', 'choice'].includes(args.form)) throw new Error('--form is noul or choice');
  if (!Number.isInteger(args.repeat) || args.repeat < 0) throw new Error('--repeat is a whole number of rows');
  if (!Number.isInteger(args.repeatTimes) || args.repeatTimes < 1) throw new Error('--repeat-times is a whole number, 1 or more');
  return args;
}

/** 2.3: the address is TypeSafe's and nothing else. `TYPESAFE_BASE_URL` often points at a local Laya server; it is not read. */
export function baseUrl(env) {
  const other = env.TYPESAFE_BASE_URL;
  if (other !== undefined && other.replace(/\/+$/, '') !== BASE_URL) {
    console.error(`note: TYPESAFE_BASE_URL is ${other}; this pilot ignores it and asks ${BASE_URL}`);
  }
  return BASE_URL;
}

export const stateOf = (row, criterion) => `Request:\n${JSON.stringify(row.vars, null, 2)}\n\nAnswer:\n${row.output}\n\nCriterion:\n${criterion}`;

const YES = 'the answer meets the criterion';
const NO = 'the answer does not meet the criterion';
const INSTRUCTIONS = 'Does the answer meet the criterion?';

/** The wire question of one form and order. `order` matters for `choice` alone. */
export function questionOf(form, order = 'pass-first') {
  if (form === 'noul') return { type: 'noul', instructions: INSTRUCTIONS, criteria: { true: YES, false: NO } };
  return { type: 'choice', instructions: INSTRUCTIONS, criteria: order === 'pass-first' ? { pass: YES, fail: NO } : { fail: NO, pass: YES } };
}

/** p(yes) of a wire answer, or throws: an answer that is not one to the question asked is an error of the row, not a verdict. */
export function pYes(answer) {
  if (answer?.type === 'noul' && typeof answer.noul === 'number' && answer.noul >= 0 && answer.noul <= 1) return answer.noul;
  const p = answer?.type === 'choice' ? answer.probabilities?.pass : undefined;
  if (typeof p === 'number' && p >= 0 && p <= 1 && (answer.choice === 'pass' || answer.choice === 'fail')) return p;
  throw new Error('the answer is not one to the question asked');
}

export async function ask({ fetchFn, url, key, model, state, question }) {
  const res = await fetchFn(`${url}/v1/systemone`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ state, model, questions: { q: question } }),
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  return { p: pYes(json?.answers?.q), model: json.model ?? model, inputTokens: json?.usage?.input_tokens };
}

/** The position of the check a model judges in the rows of an eval, as `plune judge-check` picks it. */
export function judgedCheck(ev, wanted) {
  const longest = ev.rows.reduce((best, r) => (r.assertions.length > (best?.assertions.length ?? 0) ? r : best), undefined);
  const types = longest === undefined ? [] : longest.assertions.map((a) => a.type);
  if (wanted !== undefined) {
    if (wanted < 1 || wanted > types.length) throw new Error(`eval ${ev.id}: --check ${wanted} is not one of its ${types.length} checks`);
    return wanted - 1;
  }
  const judged = types.flatMap((t, i) => (JUDGE_TYPES.includes(t) ? [i] : []));
  if (judged.length !== 1) throw new Error(`eval ${ev.id}: ${judged.length} checks a model judges; name one with --check <n>`);
  return judged[0];
}

/**
 * The pilot itself. Returns the run to write and the report; sends nothing but through `fetchFn`.
 * A row with no output, an eval with no criterion and a row whose question failed are named, never skipped silently.
 */
export async function pilot({ run, criteria, args, key, url, fetchFn, log = () => undefined }) {
  const out = structuredClone(run);
  const report = { model: args.model, form: args.form, threshold: args.threshold, maxUsd: args.maxUsd, rows: [], skipped: [], errors: [], counting: [], orderDisagreements: [], repeats: [], spentUsd: 0, unknownUsage: 0, stoppedAtLimit: false };
  // An upper estimate of one request: 3 characters a token is below what English and Ukrainian text take.
  const estimate = (state) => ((state.length + 300) / 3 / 1_000_000) * PRICE_PER_1M_INPUT;
  const spend = (answer, state) => {
    if (answer.inputTokens === undefined) report.unknownUsage += 1;
    report.spentUsd += answer.inputTokens === undefined ? estimate(state) : (answer.inputTokens / 1_000_000) * PRICE_PER_1M_INPUT;
  };
  const asked = [];

  outer: for (const ev of out.evals) {
    const criterion = criteria[ev.id] ?? criteria[ev.id.split('@')[0]];
    if (criterion === undefined) {
      report.skipped.push({ eval: ev.id, why: 'no criterion in --criteria' });
      continue;
    }
    const at = judgedCheck(ev, args.check);
    for (const [index, row] of ev.rows.entries()) {
      const id = { eval: ev.id, row: index };
      if (row.output == null) {
        report.skipped.push({ ...id, why: 'the row has no output' });
        continue;
      }
      // --only-judged-rows: a row the source run holds no verdict of this check for is left out, and named.
      if (row.assertions[at] === undefined && args.onlyJudgedRows) {
        report.skipped.push({ ...id, why: 'no verdict of this check in the source run' });
        continue;
      }
      const state = stateOf(row, criterion);
      const orders = args.form === 'choice' ? ['pass-first', 'fail-first'] : ['pass-first'];
      if (report.spentUsd + estimate(state) * orders.length > args.maxUsd) {
        report.stoppedAtLimit = true;
        break outer;
      }
      if (COUNTING.test(criterion) || COUNTING.test(JSON.stringify(row.vars))) report.counting.push(id);
      try {
        const answers = [];
        for (const order of orders) {
          const answer = await ask({ fetchFn, url, key, model: args.model, state, question: questionOf(args.form, order) });
          spend(answer, state);
          answers.push(answer);
        }
        // Two orders: the verdict is the mean of the two, and a row where they land on different sides is named.
        const p = answers.reduce((n, a) => n + a.p, 0) / answers.length;
        if (answers.length === 2 && answers[0].p >= args.threshold !== answers[1].p >= args.threshold) report.orderDisagreements.push({ ...id, passFirst: answers[0].p, failFirst: answers[1].p });
        const passed = p >= args.threshold;
        const record = { type: row.assertions[at]?.type ?? 'llm-judge', passed, score: p, reason: `decision model, no explanation; p(yes) = ${p.toFixed(4)}`, judge_model: `jev/${answers[0].model}` };
        // A row that stopped before this check gets it at its place; the checks before it are kept as they were.
        row.assertions[at] = record;
        report.rows.push({ ...id, p, passed, model: answers[0].model });
        asked.push({ id, state, p });
        log(`${ev.id} #${index}: p(yes) ${p.toFixed(3)} -> ${passed ? 'pass' : 'fail'}`);
      } catch (e) {
        report.errors.push({ ...id, error: e instanceof Error ? e.message : String(e) });
        // The original verdict must not stand in for Jev's: the row is left with no verdict of this check to compare.
        row.assertions.length = Math.min(row.assertions.length, at);
      }
    }
  }

  repeats: for (const first of asked.slice(0, args.repeat)) {
    const again = [];
    for (let k = 0; k < args.repeatTimes; k += 1) {
      if (report.spentUsd + estimate(first.state) > args.maxUsd) {
        report.stoppedAtLimit = true;
        break repeats;
      }
      try {
        const answer = await ask({ fetchFn, url, key, model: args.model, state: first.state, question: questionOf(args.form) });
        spend(answer, first.state);
        again.push(answer.p);
      } catch (e) {
        report.errors.push({ ...first.id, error: `repeat: ${e instanceof Error ? e.message : String(e)}` });
      }
    }
    if (again.length === 0) continue;
    const all = [first.p, ...again];
    report.repeats.push({ ...first.id, first: first.p, again, spread: Math.max(...all) - Math.min(...all), flipped: again.some((p) => p >= args.threshold !== first.p >= args.threshold) });
  }
  return { out, report };
}

export function summary(report, total) {
  const flips = report.repeats.filter((r) => r.flipped).length;
  const drift = report.repeats.reduce((m, r) => Math.max(m, r.spread), 0);
  return [
    `model ${report.model}, form ${report.form}, threshold ${report.threshold} (named before the run)`,
    `rows in the run: ${total}; judged: ${report.rows.length}; skipped: ${report.skipped.length}; errors: ${report.errors.length}`,
    `rows that ask to count (named apart, Jev does not count reliably): ${report.counting.length}`,
    report.form === 'choice' ? `rows where the two orders of the options disagree: ${report.orderDisagreements.length}` : 'form noul: no order of options to swap',
    `rows repeated: ${report.repeats.length}; verdict flipped on: ${flips}; largest spread of p(yes) on one row: ${drift.toFixed(4)}`,
    `spent: $${report.spentUsd.toFixed(6)} of the $${report.maxUsd} limit${report.unknownUsage > 0 ? ` (${report.unknownUsage} requests had no usage and are estimated)` : ''}${report.stoppedAtLimit ? ' — STOPPED AT THE LIMIT, the run is not whole' : ''}`,
  ].join('\n');
}

async function selfTest() {
  const assert = (ok, what) => {
    if (!ok) throw new Error(`self-test failed: ${what}`);
  };
  const run = {
    evals: [
      { id: 'tone', rows: [0.9, 0.2, 0.5].map((_, i) => ({ vars: { q: `question ${i}` }, output: `answer ${i}`, assertions: [{ type: 'contains', passed: true }, { type: 'llm-judge', passed: true, score: 1, reason: 'old', judge_model: 'openai/x' }] })) },
      { id: 'none', rows: [{ vars: {}, output: 'x', assertions: [{ type: 'llm-judge', passed: true }] }] },
    ],
  };
  run.evals[0].rows.push({ vars: { q: 'no output' }, output: null, assertions: [] });
  const ps = [0.9, 0.2, 0.5, 0.9];
  let calls = 0;
  const sent = [];
  const fetchFn = async (url, init) => {
    sent.push({ url, body: JSON.parse(init.body), auth: init.headers.authorization });
    const p = ps[calls++ % ps.length];
    return { ok: true, json: async () => ({ model: 'jev-1.14.0', answers: { q: { type: 'noul', noul: p } }, usage: { input_tokens: 100 } }) };
  };
  const args = parseArgs(['--run', 'r', '--criteria', 'c', '--out', 'o', '--threshold', '0.5', '--max-usd', '1', '--repeat', '1']);
  const { out, report } = await pilot({ run, criteria: { tone: 'The answer is polite.' }, args, key: 'k', url: baseUrl({ TYPESAFE_BASE_URL: 'http://localhost:8080' }), fetchFn });
  assert(sent.every((s) => s.url === 'https://api.typesafe.ai/v1/systemone' && s.auth === 'Bearer k' && s.body.model === 'jev-1.14.0'), 'every request goes to TypeSafe with the pinned model');
  assert(report.rows.length === 3 && report.rows.map((r) => r.passed).join() === 'true,false,true', 'three rows judged at the threshold (0.5 passes)');
  assert(out.evals[0].rows[1].assertions[1].passed === false && out.evals[0].rows[1].assertions[1].judge_model === 'jev/jev-1.14.0', 'the judged check carries the verdict and the model');
  assert(out.evals[0].rows[0].assertions[0].type === 'contains', 'the other checks are kept');
  assert(run.evals[0].rows[1].assertions[1].reason === 'old', 'the run that was read is not changed');
  assert(report.skipped.length === 2, 'a row with no output and an eval with no criterion are named');
  run.evals[0].rows.push({ vars: { q: 'cut off' }, output: 'an answer', assertions: [{ type: 'contains', passed: true }] });
  const same = await pilot({ run, criteria: { tone: 'x' }, args: { ...args, repeat: 0 }, key: 'k', url: BASE_URL, fetchFn });
  assert(same.report.rows.length === 4 && same.out.evals[0].rows[4].assertions[1].judge_model === 'jev/jev-1.14.0', 'by default a row the source run gave no verdict is judged too');
  const only = await pilot({ run, criteria: { tone: 'x' }, args: { ...args, repeat: 0, onlyJudgedRows: true }, key: 'k', url: BASE_URL, fetchFn });
  assert(only.report.rows.length === 3 && only.report.skipped.some((k) => k.why.startsWith('no verdict')), '--only-judged-rows leaves it out, and names it');
  const thrice = await pilot({ run, criteria: { tone: 'x' }, args: { ...args, repeat: 2, repeatTimes: 3 }, key: 'k', url: BASE_URL, fetchFn });
  assert(thrice.report.repeats.length === 2 && thrice.report.repeats.every((r) => r.again.length === 3 && typeof r.spread === 'number'), 'each repeated row is asked --repeat-times more');
  run.evals[0].rows.pop();
  assert(report.repeats.length === 1 && report.repeats[0].flipped === false, 'one repeat, not flipped');
  assert(Math.abs(report.spentUsd - 4 * 100 * 0.042e-6) < 1e-12, 'the spend is counted from usage');
  const tight = await pilot({ run, criteria: { tone: 'x' }, args: { ...args, maxUsd: 1e-9, repeat: 0 }, key: 'k', url: BASE_URL, fetchFn: async () => assert(false, 'nothing is sent past the limit') });
  assert(tight.report.stoppedAtLimit && tight.report.rows.length === 0, 'the limit stops the run before a request');
  const broken = await pilot({ run, criteria: { tone: 'x' }, args: { ...args, repeat: 0 }, key: 'k', url: BASE_URL, fetchFn: async () => ({ ok: false, status: 500 }) });
  assert(broken.report.errors.length === 3 && broken.out.evals[0].rows[0].assertions.length === 1, 'a failed row keeps no verdict of the judged check');
  const both = [];
  await pilot({ run, criteria: { tone: 'x' }, args: { ...args, form: 'choice', repeat: 0 }, key: 'k', url: BASE_URL, fetchFn: async (_u, init) => (both.push(Object.keys(JSON.parse(init.body).questions.q.criteria).join()), { ok: true, json: async () => ({ answers: { q: { type: 'choice', choice: 'pass', probabilities: { pass: 0.8, fail: 0.2 } } } }) }) });
  assert(both.slice(0, 2).join(' ') === 'pass,fail fail,pass', 'the choice form asks both orders');
  for (const bad of [['--threshold', '0.5'], ['--max-usd', '1'], ['--threshold', '0.5', '--max-usd', '1', '--model', 'jev-latest']]) {
    let threw = false;
    try {
      parseArgs(['--run', 'r', '--criteria', 'c', '--out', 'o', ...bad]);
    } catch {
      threw = true;
    }
    assert(threw, `refused: ${bad.join(' ')}`);
  }
  console.log('self-test passed: 14 checks, nothing was sent');
}

async function main() {
  if (process.argv.includes('--self-test')) return selfTest();
  const args = parseArgs(process.argv.slice(2));
  const key = process.env.TYPESAFE_API_KEY;
  if (!key) throw new Error('TYPESAFE_API_KEY is not set');
  const run = JSON.parse(readFileSync(args.run, 'utf8'));
  const criteria = JSON.parse(readFileSync(args.criteria, 'utf8'));
  const total = run.evals.reduce((n, ev) => n + ev.rows.length, 0);
  console.log(`about to ask ${BASE_URL} about up to ${total} rows, model ${args.model}, limit $${args.maxUsd}`);
  const { out, report } = await pilot({ run, criteria, args, key, url: baseUrl(process.env), fetchFn: fetch, log: console.log });
  writeFileSync(args.out, `${JSON.stringify(out, null, 2)}\n`);
  writeFileSync(`${args.out}.report.json`, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`\n${summary(report, total)}\n\nwritten: ${args.out} and ${args.out}.report.json\nnext: plune judge-check <labels.jsonl> --run ${args.out}`);
}

// Only when run as a script: importing the file (the dry run does) starts nothing.
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
