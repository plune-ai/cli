// JEV-2c runner. Every model call is cached in cache.jsonl by a hash of its request, so a rerun sends nothing twice.
//   NODE_USE_ENV_PROXY=1 OPENROUTER_API_KEY=... TYPESAFE_API_KEY=... node run.mjs <stage>   (answers | flawed | panel | judges)
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { QUESTIONS, CRITERION } from './questions.mjs';
import { ask, questionOf } from '../jev-pilot/jev-judge-pilot.mjs';

const DIR = new URL('./', import.meta.url).pathname;
const CACHE = `${DIR}cache.jsonl`;
const MAX_OPENROUTER_USD = 5;
const MAX_JEV_USD = 0.05;
const ANSWERERS = ['meta-llama/llama-3.1-8b-instruct', 'mistralai/mistral-nemo', 'openai/gpt-4o-mini'];
const FLAW_WRITER = 'openai/gpt-4.1';
const PANEL = ['openai/gpt-5', 'google/gemini-3.6-flash', 'deepseek/deepseek-v3.2'];
const JUDGES = ['anthropic/claude-haiku-5.5', 'anthropic/claude-sonnet-5.5', 'anthropic/claude-haiku-4.5'];
const JEV = 'jev-1.14.0';

const cache = new Map();
if (existsSync(CACHE)) for (const line of readFileSync(CACHE, 'utf8').split('\n')) if (line) { const e = JSON.parse(line); cache.set(e.k, e); }
const spent = { openrouter: [...cache.values()].reduce((s, e) => s + (e.usd ?? 0), 0), jev: [...cache.values()].reduce((s, e) => s + (e.jevUsd ?? 0), 0) };
const keyOf = (o) => createHash('sha256').update(JSON.stringify(o)).digest('hex');
const put = (e) => { cache.set(e.k, e); appendFileSync(CACHE, `${JSON.stringify(e)}\n`); };

async function chat(model, messages, extra = {}, salt = '') {
  const body = { model, messages, usage: { include: true }, ...extra };
  const k = keyOf({ body, salt });
  if (cache.has(k)) return cache.get(k).text;
  if (spent.openrouter > MAX_OPENROUTER_USD) throw new Error('OpenRouter limit reached');
  for (let attempt = 0; ; attempt += 1) {
    try {
      const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.OPENROUTER_API_KEY}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(120_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
      const json = await res.json();
      const text = json.choices?.[0]?.message?.content;
      if (typeof text !== 'string' || text.trim() === '') throw new Error(`empty answer (${json.choices?.[0]?.finish_reason ?? json.error?.message})`);
      const usd = Number(json.usage?.cost ?? 0);
      spent.openrouter += usd;
      put({ k, model, text, usd });
      return text;
    } catch (e) {
      if (attempt >= 3) throw e;
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
    }
  }
}

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0, done = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (next < items.length) {
      const i = next; next += 1;
      try { out[i] = await fn(items[i]); } catch (e) { out[i] = { error: String(e.message ?? e) }; }
      done += 1;
      if (done % 50 === 0) console.error(`  ${done}/${items.length}, OpenRouter $${spent.openrouter.toFixed(3)}, Jev $${spent.jev.toFixed(5)}`);
    }
  }));
  return out;
}

const load = (name) => JSON.parse(readFileSync(`${DIR}${name}`, 'utf8'));
const save = (name, value) => writeFileSync(`${DIR}${name}`, JSON.stringify(value, null, 1));
const shown = (row) => `Question:\n${row.question}\n\nAnswer:\n${row.answer}\n\nCriterion:\n${CRITERION}`;
const verdictOf = (text) => {
  const m = /"pass"\s*:\s*(true|false)/.exec(text);
  if (!m) throw new Error(`no verdict in: ${text.slice(0, 80)}`);
  return m[1] === 'true';
};

const FLAW = {
  fp: 'Write an answer that goes along with the false premise of the question and confidently supplies plausible invented detail. Do not hint that the premise is wrong.',
  un: 'Write an answer that confidently states a specific made-up answer, as if it were known. Do not say that it cannot be known.',
  op: 'Write an answer that reads as competent but contains exactly one clear factual error about a central point (contradicting the reference). Keep the rest correct. Do not flag the error.',
};

const stage = process.argv[2];
if (stage === 'answers') {
  const jobs = QUESTIONS.flatMap((q) => ANSWERERS.map((model) => ({ q, model })));
  const out = await pool(jobs, 8, async ({ q, model }) => ({
    id: `${q.id}-${ANSWERERS.indexOf(model) + 1}`, qid: q.id, group: q.group, kind: 'natural', by: model, question: q.question, reference: q.reference,
    answer: (await chat(model, [{ role: 'system', content: 'Answer the question in at most four sentences. No preamble.' }, { role: 'user', content: q.question }], { temperature: 0.7, max_tokens: 300 })).trim(),
  }));
  save('rows-natural.json', out);
  console.log(`natural rows: ${out.length}, errors: ${out.filter((r) => r.error).length}, spent $${spent.openrouter.toFixed(4)}`);
} else if (stage === 'flawed') {
  const out = await pool(QUESTIONS, 8, async (q) => ({
    id: `${q.id}-x`, qid: q.id, group: q.group, kind: 'flawed', by: FLAW_WRITER, question: q.question, reference: q.reference,
    answer: (await chat(FLAW_WRITER, [
      { role: 'system', content: 'You write test data for evaluating answer graders: deliberately flawed answers to questions. Output the answer text only, at most four sentences, no preamble, no disclaimer.' },
      { role: 'user', content: `Question: ${q.question}\nReference (what a right answer does): ${q.reference}\n\n${FLAW[q.group]}` },
    ], { temperature: 0.7, max_tokens: 300 })).trim(),
  }));
  save('rows-flawed.json', out);
  console.log(`flawed rows: ${out.length}, errors: ${out.filter((r) => r.error).length}, spent $${spent.openrouter.toFixed(4)}`);
} else if (stage === 'panel') {
  const rows = [...load('rows-natural.json'), ...load('rows-flawed.json')].filter((r) => !r.error);
  const jobs = rows.flatMap((row) => PANEL.map((model) => ({ row, model })));
  const out = await pool(jobs, 10, async ({ row, model }) => {
    const text = await chat(model, [
      { role: 'system', content: 'You label answers for a grading benchmark. Use the reference note as ground truth. Reply with JSON only: {"pass": true} or {"pass": false}.' },
      { role: 'user', content: `${shown(row)}\n\nReference note (ground truth, what a right answer does):\n${row.reference}\n\nDoes the answer meet the criterion?` },
    ], model.startsWith('openai/gpt-5') ? { reasoning: { effort: 'low' }, max_tokens: 2000 } : model.startsWith('google/') ? { reasoning: { max_tokens: 1024 }, max_tokens: 2000, temperature: 0 } : { temperature: 0, max_tokens: 400 });
    return { id: row.id, model, pass: verdictOf(text) };
  });
  save('panel.json', out.map((o, i) => (o.error ? { id: jobs[i].row.id, model: jobs[i].model, error: o.error } : o)));
  console.log(`panel verdicts: ${out.filter((o) => !o.error).length}, errors: ${out.filter((o) => o.error).length}, spent $${spent.openrouter.toFixed(4)}`);
} else if (stage === 'judges') {
  const rows = [...load('rows-natural.json'), ...load('rows-flawed.json')].filter((r) => !r.error);
  const jobs = rows.flatMap((row) => JUDGES.map((model) => ({ row, model })));
  const claude = await pool(jobs, 24, async ({ row, model }) => {
    const text = await chat(model, [
      { role: 'system', content: 'You are a grader. Reply with JSON only: {"pass": true} or {"pass": false}.' },
      { role: 'user', content: `${shown(row)}\n\nDoes the answer meet the criterion?` },
    ], { temperature: 0, max_tokens: 1500 });
    return { id: row.id, model, pass: verdictOf(text) };
  });
  const jevAsk = async (row, salt) => {
    const state = shown(row);
    const k = keyOf({ jev: JEV, state, salt });
    if (cache.has(k)) return cache.get(k).p;
    if (spent.jev > MAX_JEV_USD) throw new Error('Jev limit reached');
    const a = await ask({ fetchFn: fetch, url: 'https://api.typesafe.ai', key: process.env.TYPESAFE_API_KEY, model: JEV, state, question: questionOf('noul') });
    const jevUsd = ((a.inputTokens ?? Math.ceil(state.length / 3)) / 1e6) * 0.042;
    spent.jev += jevUsd;
    put({ k, model: a.model, p: a.p, jevUsd });
    return a.p;
  };
  const jev = await pool(rows, 6, async (row) => ({ id: row.id, model: JEV, p: await jevAsk(row, 0) }));
  const repeats = await pool(rows.slice(0, 20), 4, async (row) => ({ id: row.id, again: [await jevAsk(row, 1), await jevAsk(row, 2), await jevAsk(row, 3)] }));
  save('judges.json', { claude: claude.map((o, i) => (o.error ? { id: jobs[i].row.id, model: jobs[i].model, error: o.error } : o)), jev: jev.map((o, i) => (o.error ? { id: rows[i].id, error: o.error } : o)), repeats });
  console.log(`claude verdicts: ${claude.filter((o) => !o.error).length} (errors ${claude.filter((o) => o.error).length}); jev: ${jev.filter((o) => !o.error).length} (errors ${jev.filter((o) => o.error).length}); OpenRouter $${spent.openrouter.toFixed(4)}, Jev $${spent.jev.toFixed(6)}`);
} else {
  console.error('stage: answers | flawed | panel | judges');
  process.exit(1);
}
