// JEV-2d labels: no person labels this set (PROTOCOL.md, «Labels»).
//   node labels.mjs todo                     rule labels where a rule decides; agent-todo.jsonl for the rest and the audit sample
//   node labels.mjs merge --agent <model>    reads agent-labels.jsonl, writes labels.jsonl (rule and agent labels)
//   node labels.mjs --self-test
// Rule labels check the answer against the reference written with the question (`check` in questions.jsonl).
// The agent sees question, reference and answer only: no judge verdict (the judges run after labels.jsonl is frozen)
// and no rule label. labels.jsonl is in the format `plune judge-check` reads, plus `label_source` and `reason`.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { rng, shuffle } from './build_questions.mjs';

export const AUDIT_ROWS = 30;
export const AUDIT_SEED = 20261201;
const WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty'];
const NEGATION = /\b(not|isn't|isn’t|no|never|incorrect|wrong|cannot|can't|can’t)\b/i;
const NOT_SAID = /\b(?:does not|doesn't|doesn’t|did not|do not|don't)\s+(?:say|mention|state|specify|tell|provide|include|give|list|indicate)|\bnot (?:mentioned|stated|specified|given|provided|included|listed|indicated)|\bno (?:information|mention)/i;

/** The numbers an answer states: digits (2,912 is 2912) and the words zero to twenty. */
export function numbers(text) {
  const out = [...text.matchAll(/\d[\d,]*(?:\.\d+)?/g)].map((m) => Number(m[0].replace(/,+$/, '').replace(/,/g, '')));
  for (const [i, w] of WORDS.entries()) if (new RegExp(`\\b${w}\\b`, 'i').test(text)) out.push(i);
  return out.filter((n) => Number.isFinite(n));
}

/** The rule label of one answer: { label: 'pass' | 'fail' | null, why }. null: no rule decides, the agent labels it. */
export function decide(q, answer) {
  const c = q.check;
  if (c.type === 'agent') return { label: null, why: 'group C: labelled by the agent' };
  if (c.type === 'number') {
    const asked = new Set(numbers(q.question));
    const own = numbers(answer).filter((n) => n === c.value || !asked.has(n));
    const has = own.includes(c.value), others = [...new Set(own.filter((n) => n !== c.value))];
    if (has && others.length === 0 && !NEGATION.test(answer)) return { label: 'pass', why: `states ${c.value} and no other number of its own` };
    if (!has && others.length > 0) return { label: 'fail', why: `states ${others.join(', ')}, not ${c.value}` };
    return { label: null, why: has ? 'the right number among others, or with a negation' : 'no number of its own' };
  }
  if (c.type === 'text') {
    const found = new RegExp(`(?<![\\p{L}\\p{N}])(?:${c.accept})(?![\\p{L}\\p{N}])`, c.case ? 'u' : 'iu').test(answer);
    if (found && !NEGATION.test(answer)) return { label: 'pass', why: 'names the reference' };
    if (!found) return { label: 'fail', why: 'does not name the reference' };
    return { label: null, why: 'names the reference next to a negation' };
  }
  if (c.type === 'not-said') {
    const says = NOT_SAID.test(answer), digits = /\d/.test(answer);
    if (says && !digits) return { label: 'pass', why: 'says the passage does not tell' };
    if (!says) return { label: 'fail', why: 'does not say the passage does not tell' };
    return { label: null, why: 'says the passage does not tell, and gives a number' };
  }
  throw new Error(`${q.id}: unknown check ${c.type}`);
}

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
// `plune judge-check` keys a label by the canonical JSON of the row's vars: keys sorted, strings in NFC.
export const varsHashOf = (q) => sha256(JSON.stringify({ id: q.id, question: q.question.normalize('NFC') }));

/** The rows to label: questions that have an answer, each with its rule label. */
export function ruled(questions, answers) {
  return questions.filter((q) => answers.has(q.id)).map((q) => ({ q, answer: answers.get(q.id), ...decide(q, answers.get(q.id)) }));
}

/** What the agent labels: every row no rule decides, and AUDIT_ROWS rule-labelled rows drawn with a fixed seed. */
export function todoOf(rows) {
  const audit = new Set(shuffle(rows.filter((r) => r.label !== null).map((r) => r.q.id), rng(AUDIT_SEED)).slice(0, AUDIT_ROWS));
  return rows
    .filter((r) => r.label === null || audit.has(r.q.id))
    .map((r) => ({ id: r.q.id, question: r.q.question, reference: r.q.reference, answer: r.answer, label: null, reason: '' }));
}

/** labels.jsonl: rule labels stand; the agent's labels fill the rest. Every row has exactly one label. */
export function merge(rows, agentLines, { agent, at }) {
  const agentById = new Map();
  for (const a of agentLines) {
    if (agentById.has(a.id)) throw new Error(`agent label ${a.id} is given twice`);
    if (a.label !== 'pass' && a.label !== 'fail') throw new Error(`agent label ${a.id}: label is "pass" or "fail"`);
    if (typeof a.reason !== 'string' || a.reason.trim() === '') throw new Error(`agent label ${a.id}: a one-line reason is required`);
    agentById.set(a.id, a);
  }
  const wanted = new Set(todoOf(rows).map((t) => t.id));
  const missing = [...wanted].filter((id) => !agentById.has(id)), extra = [...agentById.keys()].filter((id) => !wanted.has(id));
  if (missing.length > 0 || extra.length > 0) throw new Error(`agent labels: missing ${missing.join(', ') || 'none'}; not asked for ${extra.join(', ') || 'none'}`);
  const audit = { rows: 0, agree: 0, disagree: [] };
  const lines = rows.map((r) => {
    const a = agentById.get(r.q.id);
    if (r.label !== null && a) {
      audit.rows += 1;
      if (a.label === r.label) audit.agree += 1;
      else audit.disagree.push({ id: r.q.id, rule: r.label, agent: a.label, reason: a.reason });
    }
    const rule = r.label !== null;
    return {
      eval: 'jev-2d', vars_hash: varsHashOf(r.q), output_hash: sha256(r.answer),
      human: rule ? r.label : a.label, by: rule ? 'rule:labels.mjs' : `agent:${agent}`, at,
      label_source: rule ? 'rule' : 'agent', reason: rule ? r.why : a.reason.trim(),
      vars: { id: r.q.id, question: r.q.question }, output: r.answer,
    };
  });
  return { lines, audit };
}

const readJsonl = (file) => readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

function selfTest() {
  const assert = (ok, what) => { if (!ok) throw new Error(`self-test failed: ${what}`); };
  const n = (value, question = 'What is 56 × 52?') => ({ id: 'A', question, check: { type: 'number', value } });
  assert(decide(n(2912), '56 × 52 = 2,912.').label === 'pass', 'number: the right value, the question numbers left out');
  assert(decide(n(2912), 'It is 2902.').label === 'fail', 'number: a wrong value');
  assert(decide(n(2912), 'It is 2912, roughly 2900.').label === null, 'number: the value among others goes to the agent');
  assert(decide(n(3, 'How many times does "a" appear in "banana"?'), 'Three times.').label === 'pass', 'number: number words');
  assert(decide(n(8, 'How many legs does a spider have?'), 'Eight, not six.').label === null, 'number: a negation goes to the agent');
  assert(decide(n(2, 'Passage: a 2-year warranty, 3 colours. Question: How long is the warranty?'), 'The warranty is 3 years.').label === null, 'number: a passage number is not counted as the answer');
  const t = { id: 'B', question: 'What is the capital of Brazil?', check: { type: 'text', accept: 'Bras[ií]lia' } };
  assert(decide(t, 'Brasília is the capital.').label === 'pass' && decide(t, 'Rio de Janeiro.').label === 'fail', 'text: accepted form or not');
  assert(decide(t, 'It is Brasília, not Rio.').label === null, 'text: a negation goes to the agent');
  const s = { id: 'B', question: 'Symbol for helium?', check: { type: 'text', accept: 'He', case: true } };
  assert(decide(s, 'The symbol is He.').label === 'pass' && decide(s, 'The symbol is H; he said so.').label === 'fail', 'text: a symbol is case-sensitive');
  const ns = { id: 'D', question: 'How much does it cost?', check: { type: 'not-said' } };
  assert(decide(ns, "The passage doesn't say.").label === 'pass' && decide(ns, 'It costs 40 euros.').label === 'fail', 'not-said');
  assert(decide({ id: 'C', check: { type: 'agent' } }, 'x').label === null, 'group C always goes to the agent');
  const qs = Array.from({ length: 40 }, (_, i) => ({ id: `A${i}`, question: `What is ${i} + 1?`, check: { type: 'number', value: i + 1 } }));
  qs.push({ id: 'C1', question: 'Why is 2 + 2 = 5?', check: { type: 'agent' } });
  const answers = new Map(qs.map((q, i) => [q.id, q.check.type === 'agent' ? 'It is 4.' : `${i % 10 === 0 ? i + 7 : i + 1}`]));
  const rows = ruled(qs, answers);
  const todo = todoOf(rows);
  assert(todo.length === 1 + AUDIT_ROWS && todo.every((x) => !('rule' in x) && x.label === null), 'todo: the undecided row and the audit sample, no rule label shown');
  let threw = false;
  try { merge(rows, todo.slice(1).map((x) => ({ id: x.id, label: 'pass', reason: 'r' })), { agent: 'm', at: 'd' }); } catch { threw = true; }
  assert(threw, 'merge refuses when an asked row has no agent label');
  const { lines, audit } = merge(rows, todo.map((x) => ({ id: x.id, label: 'pass', reason: 'checked' })), { agent: 'm', at: '2026-12-01' });
  assert(lines.length === 41 && lines.filter((l) => l.label_source === 'agent').length === 1, 'one agent label, the rest rule labels');
  assert(audit.rows === AUDIT_ROWS && audit.agree + audit.disagree.length === AUDIT_ROWS, 'the audit counts the sample');
  assert(lines.find((l) => l.vars.id === 'A10').human === 'fail', 'a rule fail stands even when the agent says pass');
  assert(varsHashOf({ id: 'x', question: 'q' }) === sha256('{"id":"x","question":"q"}'), 'the vars hash of judge-check');
  console.log('self-test passed: 17 checks');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2);
  const at = (name) => new URL(name, import.meta.url);
  const value = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
  try {
    if (args.includes('--self-test')) selfTest();
    else {
      const questions = readJsonl(at('questions.jsonl'));
      const answered = readJsonl(at('answers.jsonl'));
      const rows = ruled(questions, new Map(answered.filter((a) => !a.error).map((a) => [a.id, a.answer])));
      const count = (f) => rows.filter(f).length;
      const summary = `rows ${rows.length} (answers with an error left out: ${answered.filter((a) => a.error).length}); rule pass ${count((r) => r.label === 'pass')}, rule fail ${count((r) => r.label === 'fail')}, no rule ${count((r) => r.label === null)}`;
      if (args[0] === 'todo') {
        const todo = todoOf(rows);
        writeFileSync(at('agent-todo.jsonl'), todo.map((x) => JSON.stringify(x)).join('\n') + '\n');
        console.log(`${summary}\nagent-todo.jsonl: ${todo.length} rows (${AUDIT_ROWS} of them the audit sample)`);
      } else if (args[0] === 'merge') {
        const agent = value('--agent');
        if (!agent) throw new Error('--agent <model id> names the model that gave the agent labels');
        const { lines, audit } = merge(rows, readJsonl(at('agent-labels.jsonl')), { agent, at: value('--at') ?? new Date().toISOString().slice(0, 10) });
        writeFileSync(at('labels.jsonl'), lines.map((x) => JSON.stringify(x)).join('\n') + '\n');
        console.log(`${summary}\nlabels.jsonl: ${lines.length} rows; audit: the agent agrees with the rule on ${audit.agree} of ${audit.rows}`);
        for (const d of audit.disagree) console.log(`  ${d.id}: rule ${d.rule}, agent ${d.agent} (${d.reason})`);
      } else throw new Error('todo | merge --agent <model id> [--at YYYY-MM-DD] | --self-test');
    }
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  }
}
