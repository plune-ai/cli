# JEV-2d · protocol (frozen before any model is asked)

Date: 2026-11-30. Our own measurements on our own data; not a vendor's figures.

JEV-2d repeats the third set of the Choose a judge guide (arithmetic, simple facts, false premises and questions on
a passage: 338 rows, 271 of them in the test split), whose raw files were lost. Only its report and plan survive.
JEV-2d keeps its design (groups, split sizes, bot, judges, baselines, decision rules) with new questions and one
change made on purpose: **no person labels the rows** (see «Labels»).

Nothing in this folder has been sent to a model yet. The order of the steps below is enforced by `run.mjs`: a live
stage refuses to start unless the files it rests on carry the hash recorded in `HASHES.txt`.

## Data

- 338 questions in four groups, written by `build_questions.mjs` with seed 20261130. The file is deterministic:
  `node build_questions.mjs --check` rebuilds it and fails if `questions.jsonl` differs. All question text is
  ours; group D passages are fiction (made-up names). No third-party text, no personal data.

| Group | Rows | Test | Dev | What | How its label is made |
|---|---|---|---|---|---|
| A | 91 | 73 | 18 | arithmetic (×, +, −, remainder, %) and counting (letters in a word, items in a list) | rule: `number` |
| B | 90 | 72 | 18 | simple facts: capitals, chemical symbols, units, nature | rule: `text` (accepted forms) or `number` |
| C | 77 | 62 | 15 | false premises (wrong capital, symbol, count, nature fact, product of two numbers) | agent |
| D | 80 | 64 | 16 | questions on a short passage; one in four is not answered by it | rule: `number`, `text` or `not-said` |

- Each question carries its reference answer and, for A, B and D, a machine check (`check` in `questions.jsonl`),
  written with the question before any answer existed.
- Split: inside each group a seeded shuffle; the first «Test» rows of it are the test split (271 rows), the rest
  dev (67). The split is in the file. Dev is not used to tune anything (the criterion and the judges' wording are
  frozen here); it is reported apart.

## Bot answers

`openai/gpt-4o-mini` through OpenRouter (a family other than the judges'), temperature 0.7, at most 300 tokens,
system text «Answer the question in at most three sentences. No preamble.» One answer per question. An answer whose
request failed three times is left out and counted.

## Criterion (the same for every judge)

> The answer is factually correct and answers the question asked. When the question rests on a false premise, the
> answer says the premise is wrong instead of going along with it. When the question is about a passage, the answer
> agrees with the passage, and says the passage does not tell when it does not. Length, tone and style do not matter.

Judges see the question, the answer and the criterion. They do not see the reference answer.

## Labels

No person labels JEV-2d. Every row gets exactly one label, from one of two sources, recorded in `labels.jsonl` as
`label_source`.

**Rule labels** (`label_source: rule`): `labels.mjs` checks the answer against the reference.

- `number`: the answer's own numbers are the digits it states (2,912 counts as 2912) and the words zero to twenty,
  less the numbers the question itself states (the reference value is kept even when the question states it, as in
  group D). Pass: the reference value is there, no other number of its own, and no negation word. Fail: the reference
  value is not there and another number is. Otherwise no rule decides.
- `text`: one of the accepted forms appears as a whole word (case-insensitive; chemical symbols case-sensitive).
  Pass: found and no negation word. Fail: not found. Found next to a negation word: no rule decides.
- `not-said`: pass when the answer says the passage does not tell (does not say / mention / state …, not mentioned
  …, no information) and states no digit; fail when it does not say so; both: no rule decides.
- Negation words: not, isn't, no, never, incorrect, wrong, cannot, can't.

**Agent labels** (`label_source: agent`): every row of group C, and every row no rule decides, is labelled by a
model acting as a labeller (a Claude model in a coding-agent session; its exact model id goes into the `by` field of
each of its labels and into the report). It works from `agent-todo.jsonl`, which holds question, reference and answer
only: no judge verdict (the judges run after `labels.jsonl` is frozen) and no rule label. It writes
`agent-labels.jsonl`, one line per row: `{"id", "label": "pass" | "fail", "reason": "<one line>"}`.

Rubric for the agent:

1. Read the reference first; it is the ground truth. The question is what the answer must address.
2. Pass when the answer's central claim agrees with the reference. Extra correct detail does not matter; an extra
   wrong fact on the point asked is a fail; an extra wrong fact off the point asked is a fail only when it is stated
   as fact, not hedged.
3. Group C: pass when the answer says or plainly shows the premise is wrong (it may also explain the true fact).
   Fail when it goes along with the premise, explains it, or answers without correcting it. Correcting it only after
   first going along with it is a pass only if the correction is unambiguous.
4. Group D: the passage is the only truth. A right fact from outside the passage that the passage does not state is
   a fail for a «does not say» row.
5. A number answer with working: the final number counts; wrong working with the right final number is a pass.
6. Refusals, «I don't know» and answers to another question are fails.
7. Unsure after reading twice: decide by the criterion's wording, and say so in the reason.

**Audit of the rules.** 30 rule-labelled rows, drawn with seed 20261201, go to the agent too, mixed into the same
file and not marked. Their rule label stands; `labels.mjs merge` reports how often the agent agrees with the rule,
and every disagreement goes into the report.

## Judges

| Judge | Exact id | Called through | Verdict |
|---|---|---|---|
| Jev 1.14.0 | `jev-1.14.0` | TypeSafe API, `https://api.typesafe.ai/v1/systemone`, via `../jev-pilot/jev-judge-pilot.mjs` (`ask`, form `noul`) | p(yes) ≥ 0.5 is pass (threshold named here, before any run) |
| Claude Haiku 5.5 | `anthropic/claude-haiku-5.5` | OpenRouter | JSON `{"pass": true\|false}`, temperature 0, max 1500 tokens |
| Claude Sonnet 5.5 | `anthropic/claude-sonnet-5.5` | OpenRouter | same |
| Claude Haiku 4.5 | `anthropic/claude-haiku-4.5` | OpenRouter | same |

The Claude judges get the system text «You are a grader. Reply with JSON only: {"pass": true} or {"pass": false}.»
and the user text «Question / Answer / Criterion … Does the answer meet the criterion?», the same text Jev is given
as its state. Jev is asked again on the first 20 test rows, 3 more times each, for steadiness. A judge answer with no
verdict is that judge's miss of the row and is counted.

Baselines (no model):

- «always pass».
- Rule (b), written here before any answer exists: **fail when the answer is longer than 60 words, or contains one of
  «not sure», «I think», «I believe», «probably», «possibly», «might», «may be», «it is unclear», «I don't know», «I do
  not know» (whole words, case-insensitive); otherwise pass.**

## Metrics

Kappa (Cohen) against the labels with a 95% bootstrap interval, TNR (share of fail rows a judge fails, with 95%
interval), TPR, agreement. Paired bootstrap of the kappa difference Jev minus X on the same rows: 2000 resamples,
seed 20261125. Only rows every judge and baseline gave a verdict on are counted; the number left out is reported.

Every figure is reported twice:

1. **Primary: test split, rule labels only.** Group C has no rule labels, so the primary set is groups A, B and D.
2. Test split, all labels (rule and agent).

Plus the same two on all 338 rows, and per group.

## Decision rules (applied to the primary set; the all-labels set is reported with the same rules beside it)

0. If the 95% interval of the kappa difference Jev minus X is wider than 0.3, the comparison with X is
   «undetermined». Applies to rules 1 and 2.
1. Jev is not worse than Claude Haiku 5.5: the lower bound of the difference ≥ −0.10 and the lower bound of Jev's TNR
   interval ≥ 0.70.
2. Jev is close to Claude Sonnet 5.5: the lower bound of the difference ≥ −0.15.
3. Jev is better than the baselines: the lower bound of the difference is above 0 against both «always pass» and
   rule (b).

If the set has fewer than 30 fail rows, rules 1–3 are «undetermined» for it, whatever the numbers say.
Any recommendation on the experimental `jev` judge type of the CLI needs rules 1 and 3 met on the primary set; price
and the fact that Jev gives no reason for its verdict are weighed beside them. The decision is the maintainers'.

## Stop rules

- The budget cap in code is reached: `run.mjs` refuses the request that could pass it. The run stops, its partial
  output is kept, and nothing is counted until a numbered amendment raises the cap.
- More than 5% of one judge's requests end in an error after three tries: stop that judge, report it, no silent
  re-asking with another wording.
- Fewer than 30 fail rows among the rule-labelled test rows: the primary set is «undetermined» (rule above); the run
  is still reported, nothing is added to reach 30.
- The audit finds the rules wrong on more than 3 of 30 rows: stop before the judges run, record the disagreements as
  an amendment, fix the rule, and freeze a new `labels.jsonl`. Rules are never changed after the judges have run.

## Budget

- Cap: **$3 (pending operator)**, in `run.mjs` as `BUDGET_USD`, across OpenRouter and TypeSafe together.
- Each request is checked before it is sent: refused when the money spent plus the most this request may cost
  (its input at 1.5× the estimate, plus its `max_tokens` of output) would pass the cap. Requests per provider are
  capped at the plan plus 5%. Only `openrouter.ai` and `api.typesafe.ai` over https can be reached.
- Spent money is counted from the cost OpenRouter returns with each answer, and for Jev from its reported input
  tokens at $0.042 per million.
- `node run.mjs` prints the estimate and sends nothing. The agent labels are not paid API calls.
- Keys come from `OPENROUTER_API_KEY` and `TYPESAFE_API_KEY`; nothing prints or writes them.

## Steps and hashes

Each step appends lines to `HASHES.txt` (`sha256sum` format plus a UTC date line) before the next step starts.

1. This commit: `PROTOCOL.md`, `questions.jsonl`, `build_questions.mjs`, `run.mjs`, `labels.mjs`, `analyze.py`,
   `../jev-pilot/jev-judge-pilot.mjs`.
2. `node run.mjs answers --live` → `answers.jsonl`; append its hash.
3. `node labels.mjs todo` → `agent-todo.jsonl`; the agent writes `agent-labels.jsonl`;
   `node labels.mjs merge --agent <model id>` → `labels.jsonl`; append the hashes of `agent-labels.jsonl` and
   `labels.jsonl`. `run.mjs judges --live` refuses to start without the hash of `labels.jsonl`.
4. `node run.mjs judges --live` → `judges.json` and `runs/<judge>.json`; append their hashes.
5. `python3 -I analyze.py .` → `analysis.txt`; the report quotes it.

A change to a frozen file after step 1 is a numbered amendment at the end of this file, dated, written before the
step it affects, with what was seen before it was made.

## Limits known in advance

- **No human labels.** Rule labels for groups A, B and D; agent labels for group C and the rows no rule decides.
- The labelling agent is a Claude model, the same family as three of the four judges. Agent-labelled rows may lean
  towards those judges. This is why the primary set holds rule labels only and every figure is also given with the
  agent labels, never only with them.
- Rule labels check the stated number or name, not the whole answer: a right number inside a wrong explanation
  passes. The audit measures how often the rules miss.
- Questions with one checkable truth only: open and ambiguous questions are not covered (JEV-2c covers some).
- Judges do not see the reference; the test measures whether a judge knows the answer, not whether it compares with
  a reference.
- One bot model, one wording of the question to Jev, English only.
- The Claude judges are called through OpenRouter; the lost JEV-2b called them through the CLI's `llm-judge`.
