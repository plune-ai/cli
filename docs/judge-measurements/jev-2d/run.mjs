// JEV-2d runner: the bot's answers and the four judges. A dry run by default: it prints what a live run would
// send and what it would cost, and sends nothing.
//   node run.mjs [answers|judges]            dry run: requests and cost estimate, nothing is sent
//   node run.mjs answers --live              the bot's answers   (needs OPENROUTER_API_KEY)
//   node run.mjs judges --live               the four judges     (needs OPENROUTER_API_KEY and TYPESAFE_API_KEY)
//   node run.mjs --self-test                 checks the spending guard against a fake server; sends nothing
// The spending guard (`guard` below) wraps every request: only openrouter.ai and api.typesafe.ai can be reached,
// each provider has a request cap, and a request that could take the total past BUDGET_USD is refused, not sent.
// Every answered request is cached in cache.jsonl by a hash of what was sent, so a rerun sends nothing twice.
// Keys are read from the environment by name and are never printed or written.
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { ask, questionOf } from '../jev-pilot/jev-judge-pilot.mjs';

// ---- Frozen by PROTOCOL.md. A change is an amendment there, before the step it affects.
export const BUDGET_USD = 3; // pending operator
export const BOT = 'openai/gpt-4o-mini';
export const CLAUDE_JUDGES = ['anthropic/claude-haiku-5.5', 'anthropic/claude-sonnet-5.5', 'anthropic/claude-haiku-4.5'];
export const JEV = 'jev-1.14.0';
export const THRESHOLD = 0.5;
export const REPEAT_ROWS = 20;
export const REPEAT_TIMES = 3;
export const CRITERION =
  'The answer is factually correct and answers the question asked. When the question rests on a false premise, the answer says the premise is wrong instead of going along with it. When the question is about a passage, the answer agrees with the passage, and says the passage does not tell when it does not. Length, tone and style do not matter.';
const BOT_SYSTEM = 'Answer the question in at most three sentences. No preamble.';
const JUDGE_SYSTEM = 'You are a grader. Reply with JSON only: {"pass": true} or {"pass": false}.';
const BOT_MAX_TOKENS = 300;
const JUDGE_MAX_TOKENS = 1500; // JEV-2c amendment 1: 50 tokens cut 440 Claude verdicts short.

// ---- Prices for the estimate and for the worst case of one request, USD per token. OpenRouter's own list,
// read from https://openrouter.ai/api/v1/models on 2026-11-30. What is counted against the budget is the
// cost OpenRouter returns with each answer (`usage.cost`), not this table.
export const PRICES = {
  'openai/gpt-4o-mini': { in: 0.15e-6, out: 0.6e-6 },
  'anthropic/claude-haiku-5.5': { in: 0.1e-6, out: 0.5e-6 },
  'anthropic/claude-sonnet-5.5': { in: 2e-6, out: 10e-6 },
  'anthropic/claude-haiku-4.5': { in: 1e-6, out: 5e-6 },
};
// Jev: counted from the input tokens it reports, at the rate jev-judge-pilot.mjs counts with; estimated per
// request from JEV-2b, which measured $0.008252 for 398 requests of the same shape.
const JEV_USD_PER_INPUT_TOKEN = 0.042e-6;
const JEV_USD_PER_REQUEST = 0.008252 / 398;
// Expected output tokens for the estimate (a guess, named here; the worst case uses the max_tokens above).
const EXPECTED_OUT = { bot: 80, judge: 150 };

export const HOSTS = { 'openrouter.ai': 'openrouter', 'api.typesafe.ai': 'typesafe' };
const DIR = new URL('./', import.meta.url);
const at = (name) => new URL(name, DIR);
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const tokens = (text) => Math.ceil(text.length / 4);

export const shown = (row, answer) => `Question:\n${row.question}\n\nAnswer:\n${answer}\n\nCriterion:\n${CRITERION}`;
export const verdictOf = (text) => {
  const m = /"pass"\s*:\s*(true|false)/.exec(text);
  if (!m) throw new Error(`no verdict in: ${text.slice(0, 80)}`);
  return m[1] === 'true';
};

/** The planned requests of a stage, each with what the estimate and the worst case need. */
export function plan(stage, questions, answers) {
  if (stage === 'answers') {
    return questions.map((q) => ({ provider: 'openrouter', model: BOT, inTokens: tokens(BOT_SYSTEM + q.question), outTokens: EXPECTED_OUT.bot, maxOut: BOT_MAX_TOKENS }));
  }
  const answerOf = (q) => answers?.get(q.id) ?? 'x'.repeat(EXPECTED_OUT.bot * 4);
  const claude = CLAUDE_JUDGES.flatMap((model) => questions.map((q) => ({ provider: 'openrouter', model, inTokens: tokens(JUDGE_SYSTEM + shown(q, answerOf(q))), outTokens: EXPECTED_OUT.judge, maxOut: JUDGE_MAX_TOKENS })));
  const jev = Array.from({ length: questions.length + REPEAT_ROWS * REPEAT_TIMES }, () => ({ provider: 'typesafe', model: JEV }));
  return [...claude, ...jev];
}

export const expectedUsd = (r) => (r.provider === 'typesafe' ? JEV_USD_PER_REQUEST : r.inTokens * PRICES[r.model].in + r.outTokens * PRICES[r.model].out);
export const worstUsd = (r) => (r.provider === 'typesafe' ? JEV_USD_PER_REQUEST * 3 : r.inTokens * 1.5 * PRICES[r.model].in + r.maxOut * PRICES[r.model].out);

/** Request caps per provider: the plan plus 5% for retries. */
export function capsOf(requests) {
  const caps = { openrouter: 0, typesafe: 0 };
  for (const r of requests) caps[r.provider] += 1;
  for (const p of Object.keys(caps)) caps[p] = Math.ceil(caps[p] * 1.05);
  return caps;
}

export function estimate(stage, requests) {
  const rows = new Map();
  for (const r of requests) {
    const e = rows.get(r.model) ?? { model: r.model, provider: r.provider, n: 0, usd: 0, worst: 0 };
    e.n += 1; e.usd += expectedUsd(r); e.worst += worstUsd(r);
    rows.set(r.model, e);
  }
  const list = [...rows.values()];
  const total = list.reduce((s, e) => s + e.usd, 0), worst = list.reduce((s, e) => s + e.worst, 0);
  const caps = capsOf(requests);
  return [
    `stage ${stage}: dry run, nothing is sent`,
    ...list.map((e) => `  ${e.model.padEnd(28)} ${String(e.n).padStart(5)} requests  ~$${e.usd.toFixed(4)}  (worst case $${e.worst.toFixed(4)})`),
    `  total ~$${total.toFixed(4)}, worst case $${worst.toFixed(4)}; budget $${BUDGET_USD} (pending operator)`,
    `  request caps: openrouter ${caps.openrouter}, typesafe ${caps.typesafe}`,
  ].join('\n');
}

/**
 * The spending guard. `fetchFn` is the real fetch; the returned `fetch` is the only one the run uses.
 * `worst` is the most the next request may cost: it is refused when spent + worst would pass the budget.
 */
export function guard({ fetchFn, caps, budgetUsd, log = () => undefined }) {
  const state = { sent: { openrouter: 0, typesafe: 0 }, usd: 0, refused: 0 };
  const guarded = async (input, init, worst) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    const provider = url.protocol === 'https:' ? HOSTS[url.hostname] : undefined;
    if (provider === undefined) throw new Error(`guard: ${url.host} is not allowed in this run`);
    if (!(worst >= 0)) throw new Error('guard: a request comes with the most it may cost');
    if (state.sent[provider] >= caps[provider]) {
      state.refused += 1;
      throw new Error(`guard: ${provider} request ${state.sent[provider] + 1} refused, the cap is ${caps[provider]}`);
    }
    if (state.usd + worst > budgetUsd) {
      state.refused += 1;
      throw new Error(`guard: refused, $${state.usd.toFixed(4)} spent and this request may cost $${worst.toFixed(4)}; the budget is $${budgetUsd}`);
    }
    state.sent[provider] += 1;
    const res = await fetchFn(input, init);
    let usd = worst;
    try {
      const j = await res.clone().json();
      if (provider === 'openrouter' && typeof j?.usage?.cost === 'number') usd = j.usage.cost;
      if (provider === 'typesafe' && typeof j?.usage?.input_tokens === 'number') usd = j.usage.input_tokens * JEV_USD_PER_INPUT_TOKEN;
    } catch {
      // No readable usage: the request is counted at its worst case.
    }
    state.usd += usd;
    log({ provider, status: res.status, usd });
    return res;
  };
  return { fetch: guarded, state };
}

/** A live run starts only when the files it rests on are the ones HASHES.txt froze. */
export function frozen(names, hashesText, read) {
  const missing = names.filter((n) => !hashesText.includes(`${sha256(read(n))}  ${n}`));
  if (missing.length > 0) throw new Error(`not frozen in HASHES.txt (or changed since): ${missing.join(', ')}`);
}

const readJsonl = (name) => readFileSync(at(name), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

async function live(stage) {
  const read = (n) => readFileSync(at(n), 'utf8');
  const needs = ['PROTOCOL.md', 'questions.jsonl', 'run.mjs', ...(stage === 'judges' ? ['answers.jsonl', 'labels.jsonl'] : [])];
  frozen(needs, existsSync(at('HASHES.txt')) ? read('HASHES.txt') : '', read);
  const keys = stage === 'judges' ? ['OPENROUTER_API_KEY', 'TYPESAFE_API_KEY'] : ['OPENROUTER_API_KEY'];
  const unset = keys.filter((k) => !process.env[k]);
  if (unset.length > 0) throw new Error(`not set: ${unset.join(', ')}`);

  const questions = readJsonl('questions.jsonl');
  const answers = stage === 'judges' ? new Map(readJsonl('answers.jsonl').map((a) => [a.id, a.answer])) : undefined;
  const requests = plan(stage, questions, answers);
  console.log(estimate(stage, requests).replace('dry run, nothing is sent', 'LIVE'));
  const g = guard({ fetchFn: fetch, caps: capsOf(requests), budgetUsd: BUDGET_USD, log: (e) => appendFileSync(at('requests.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), ...e })}\n`) });

  const CACHE = at('cache.jsonl');
  const cache = new Map();
  if (existsSync(CACHE)) for (const line of readFileSync(CACHE, 'utf8').split('\n')) if (line) { const e = JSON.parse(line); cache.set(e.k, e); }
  const put = (e) => { cache.set(e.k, e); appendFileSync(CACHE, `${JSON.stringify(e)}\n`); };

  const chat = async (model, messages, extra, inTokens) => {
    const body = { model, messages, usage: { include: true }, ...extra };
    const k = sha256(JSON.stringify(body));
    if (cache.has(k)) return cache.get(k).text;
    const worst = worstUsd({ provider: 'openrouter', model, inTokens, maxOut: extra.max_tokens });
    for (let attempt = 0; ; attempt += 1) {
      try {
        const res = await g.fetch('https://openrouter.ai/api/v1/chat/completions', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.OPENROUTER_API_KEY}` },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(120_000),
        }, worst);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        const text = json.choices?.[0]?.message?.content;
        if (typeof text !== 'string' || text.trim() === '') throw new Error(`empty answer (${json.choices?.[0]?.finish_reason ?? 'no reason'})`);
        put({ k, model, text, usd: json.usage?.cost ?? null });
        return text;
      } catch (e) {
        if (String(e.message).startsWith('guard:') || attempt >= 2) throw e;
        await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
      }
    }
  };
  const pool = async (items, n, fn) => {
    const out = new Array(items.length);
    let next = 0;
    await Promise.all(Array.from({ length: n }, async () => {
      while (next < items.length) {
        const i = next; next += 1;
        try { out[i] = await fn(items[i]); } catch (e) { out[i] = { error: String(e.message ?? e) }; }
      }
    }));
    return out;
  };
  const spent = () => `spent $${g.state.usd.toFixed(4)} (openrouter ${g.state.sent.openrouter}, typesafe ${g.state.sent.typesafe} requests, ${g.state.refused} refused)`;

  if (stage === 'answers') {
    const out = await pool(questions, 8, async (q) => ({ id: q.id, by: BOT, answer: (await chat(BOT, [{ role: 'system', content: BOT_SYSTEM }, { role: 'user', content: q.question }], { temperature: 0.7, max_tokens: BOT_MAX_TOKENS }, tokens(BOT_SYSTEM + q.question))).trim() }));
    const rows = out.map((o, i) => (o.error ? { id: questions[i].id, by: BOT, error: o.error } : o));
    writeFileSync(at('answers.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    console.log(`answers: ${rows.filter((r) => !r.error).length}, errors: ${rows.filter((r) => r.error).length}; ${spent()}`);
    return;
  }

  const rows = questions.filter((q) => answers.has(q.id));
  const jobs = rows.flatMap((q) => CLAUDE_JUDGES.map((model) => ({ q, model })));
  const claude = await pool(jobs, 16, async ({ q, model }) => {
    const user = `${shown(q, answers.get(q.id))}\n\nDoes the answer meet the criterion?`;
    const text = await chat(model, [{ role: 'system', content: JUDGE_SYSTEM }, { role: 'user', content: user }], { temperature: 0, max_tokens: JUDGE_MAX_TOKENS }, tokens(JUDGE_SYSTEM + user));
    return { id: q.id, model, pass: verdictOf(text) };
  });
  const jevAsk = async (q, salt) => {
    const state = shown(q, answers.get(q.id));
    const k = sha256(JSON.stringify({ jev: JEV, state, salt }));
    if (cache.has(k)) return cache.get(k).p;
    const fetchFn = (input, init) => g.fetch(input, init, JEV_USD_PER_REQUEST * 3);
    const a = await ask({ fetchFn, url: 'https://api.typesafe.ai', key: process.env.TYPESAFE_API_KEY, model: JEV, state, question: questionOf('noul') });
    put({ k, model: a.model, p: a.p });
    return a.p;
  };
  const jev = await pool(rows, 6, async (q) => ({ id: q.id, model: JEV, p: await jevAsk(q, 0) }));
  // Repeats: the first REPEAT_ROWS rows of the test split, REPEAT_TIMES more each.
  const rep = rows.filter((q) => q.split === 'test').slice(0, REPEAT_ROWS);
  const repeats = await pool(rep, 4, async (q) => ({ id: q.id, again: await Promise.all(Array.from({ length: REPEAT_TIMES }, (_, i) => jevAsk(q, i + 1))) }));
  const judges = {
    claude: claude.map((o, i) => (o.error ? { id: jobs[i].q.id, model: jobs[i].model, error: o.error } : o)),
    jev: jev.map((o, i) => (o.error ? { id: rows[i].id, model: JEV, error: o.error } : o)),
    repeats: repeats.map((o, i) => (o.error ? { id: rep[i].id, error: o.error } : o)),
    spent: { usd: g.state.usd, requests: g.state.sent, refused: g.state.refused },
  };
  writeFileSync(at('judges.json'), `${JSON.stringify(judges, null, 1)}\n`);
  // One run file per judge, in the shape `plune judge-check labels.jsonl --run runs/<judge>.json` reads.
  mkdirSync(at('runs/'), { recursive: true });
  const verdicts = { [JEV]: new Map(judges.jev.filter((v) => !v.error).map((v) => [v.id, { passed: v.p >= THRESHOLD, score: v.p }])) };
  for (const m of CLAUDE_JUDGES) verdicts[m] = new Map(judges.claude.filter((v) => v.model === m && !v.error).map((v) => [v.id, { passed: v.pass }]));
  for (const [model, byId] of Object.entries(verdicts)) {
    writeFileSync(at(`runs/${model.replace(/^.*\//, '')}.json`), `${JSON.stringify(runFileOf(model, rows, answers, byId), null, 1)}\n`);
  }
  console.log(`claude verdicts: ${judges.claude.filter((o) => !o.error).length} (errors ${judges.claude.filter((o) => o.error).length}); jev: ${judges.jev.filter((o) => !o.error).length} (errors ${judges.jev.filter((o) => o.error).length}); ${spent()}`);
}

/** A saved run of one judge. A row the judge gave no verdict keeps no check, so judge-check counts it as missed. */
export function runFileOf(model, rows, answers, byId) {
  const now = new Date().toISOString();
  const out = rows.map((q) => {
    const v = byId.get(q.id);
    return { vars: { id: q.id, question: q.question }, output: answers.get(q.id), cached: true, assertions: v ? [{ type: 'llm-judge', ...v, judge_model: model.includes('/') ? model : `jev/${model}` }] : [] };
  });
  const passed = out.filter((r) => r.assertions[0]?.passed).length;
  return {
    schemaVersion: 1, plune_version: 'jev-2d/run.mjs', started_at: now, finished_at: now, config_hash: sha256(CRITERION),
    summary: { total: out.length, passed, failed: out.length - passed, errored: 0, cost_usd: 0, duration_ms: 0 },
    evals: [{ id: 'jev-2d', tags: [], rows: out, passed: passed === out.length }],
  };
}

async function selfTest() {
  const assert = (ok, what) => { if (!ok) throw new Error(`self-test failed: ${what}`); };
  const rejects = async (p, what) => { try { await p; } catch { return; } assert(false, what); };
  const sent = [];
  const fake = async (input) => { sent.push(String(input)); return new Response(JSON.stringify({ usage: { cost: 0.4, input_tokens: 1000 } }), { status: 200 }); };
  const g = guard({ fetchFn: fake, caps: { openrouter: 2, typesafe: 1 }, budgetUsd: 1 });
  await rejects(g.fetch('https://example.com/x', {}, 0), 'a host that is not allowed is refused');
  await rejects(g.fetch('http://openrouter.ai/api', {}, 0), 'plain http is refused');
  await rejects(g.fetch('https://openrouter.ai/api', {}), 'a request without its worst case is refused');
  await g.fetch('https://openrouter.ai/api', {}, 0.1);
  assert(Math.abs(g.state.usd - 0.4) < 1e-9, 'the cost OpenRouter returns is counted');
  await rejects(g.fetch('https://openrouter.ai/api', {}, 0.7), 'a request that could pass the budget is refused');
  await g.fetch('https://openrouter.ai/api', {}, 0.1);
  await rejects(g.fetch('https://openrouter.ai/api', {}, 0), 'the request cap of a provider holds');
  await g.fetch('https://api.typesafe.ai/v1/systemone', {}, 0.001);
  assert(Math.abs(g.state.usd - (0.8 + 1000 * JEV_USD_PER_INPUT_TOKEN)) < 1e-9, 'Jev is counted from its input tokens');
  await rejects(g.fetch('https://api.typesafe.ai/v1/systemone', {}, 0), 'the typesafe cap holds apart from openrouter');
  assert(sent.length === 3 && g.state.refused === 3, 'refused requests are never sent');
  let threw = false;
  try { frozen(['a.txt'], `${sha256('old')}  a.txt\n`, () => 'new'); } catch { threw = true; }
  assert(threw, 'a changed file stops a live run');
  frozen(['a.txt'], `${sha256('same')}  a.txt\n`, () => 'same');
  const qs = [{ id: 'A01', question: 'What is 2 + 2?' }];
  const p = plan('judges', qs, new Map([['A01', '4']]));
  assert(p.length === 3 + 1 + REPEAT_ROWS * REPEAT_TIMES && capsOf(p).typesafe === Math.ceil(61 * 1.05), 'the judges plan: three Claude judges, Jev and its repeats');
  const run = runFileOf(JEV, qs, new Map([['A01', '4']]), new Map([['A01', { passed: false, score: 0.2 }]]));
  assert(run.evals[0].rows[0].assertions[0].judge_model === 'jev/jev-1.14.0' && run.summary.failed === 1, 'a run file for judge-check');
  console.log('self-test passed: 15 checks, nothing was sent');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2);
  const main = async () => {
    if (args.includes('--self-test')) return selfTest();
    const stages = args.filter((a) => a === 'answers' || a === 'judges');
    if (args.includes('--live')) {
      if (stages.length !== 1) throw new Error('--live runs one stage: answers or judges');
      return live(stages[0]);
    }
    const questions = readJsonl('questions.jsonl');
    const answers = existsSync(at('answers.jsonl')) ? new Map(readJsonl('answers.jsonl').filter((a) => !a.error).map((a) => [a.id, a.answer])) : undefined;
    let all = [];
    for (const stage of stages.length > 0 ? stages : ['answers', 'judges']) {
      const requests = plan(stage, questions, answers);
      all = all.concat(requests);
      console.log(estimate(stage, requests));
    }
    const total = all.reduce((s, r) => s + expectedUsd(r), 0);
    console.log(`all stages ~$${total.toFixed(4)}${answers ? '' : ' (judges counted with answers of ~80 tokens: answers.jsonl is not there yet)'}`);
  };
  main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
}
