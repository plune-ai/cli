# JEV-2d · re-run of the third judge set: arithmetic, simple facts, false premises, questions on a passage

Date: 2026-12-07. Our own measurements on our own data, published on purpose so people can compare and decide; not a
vendor's figures. Run by `PROTOCOL.md`, frozen on 2026-11-30 before any model was asked; no amendments. The hashes of
every file each step rests on are in `HASHES.txt`, and the frozen files still match them. **No person labelled the
rows: the labels come from rules and from an agent model.**

## How it was done

- 338 questions in four groups (A arithmetic and counting 91, B simple facts 90, C false premises 77, D questions on a
  passage 80), built by `build_questions.mjs` from a fixed seed; 271 in the test split, 67 in dev.
- Bot: `openai/gpt-4o-mini` through OpenRouter, one answer per question, 338 of 338 answered, none left out.
- Labels, one per row (`label_source` in `labels.jsonl`):
  - rules (`labels.mjs`): 249 rows of groups A, B and D;
  - an agent model, `claude-opus-5-5`, working as the labeller from question, reference and answer only: all 77 rows
    of group C and the 12 rows no rule decided (10 in A, 2 in B), 89 rows. Two of its labels say «unsure» in the
    reason: C51 (pass) and C62 (fail).
  - Audit: 30 rule-labelled rows went to the agent unmarked; it agreed with the rule on 30 of 30.
- Judges did not see the reference. `jev-1.14.0` with p(yes) ≥ 0.5 as pass; `anthropic/claude-haiku-5.5`,
  `anthropic/claude-sonnet-5.5` and `anthropic/claude-haiku-4.5` through OpenRouter, temperature 0, the same text.
  Baselines: «always pass» and rule (b) from the protocol.
- Every judge gave a verdict on every row; no request errors, none refused by the budget check.

## Cost

| Stage | Spent |
|---|---|
| bot answers (OpenRouter) | $0.0073 |
| Claude judges (OpenRouter, 1,014 requests) | $0.5138 |
| Jev (TypeSafe, 398 requests including repeats) | $0.0072 |
| **total** | **$0.53** of the $3 cap in `run.mjs` |

The agent labels are not paid API calls.

## Primary: test split, rule labels only (groups A, B, D)

200 rows, 4 fail

| Judge | agreement | TPR | TNR (95%) | kappa (95%) |
|---|---|---|---|---|
| jev-1.14.0 | 0.98 | 1.00 | 0.25 (0.00–1.00) | 0.40 (0.00–1.00) |
| claude-haiku-5.5 | 1.00 | 1.00 | 1.00 (1.00–1.00) | 1.00 (1.00–1.00) |
| claude-sonnet-5.5 | 1.00 | 1.00 | 1.00 (1.00–1.00) | 1.00 (1.00–1.00) |
| claude-haiku-4.5 | 0.94 | 0.96 | 0.25 (0.00–1.00) | 0.13 (-0.03–0.43) |
| always pass | 0.98 | 1.00 | 0.00 (0.00–0.00) | 0.00 (0.00–0.00) |
| rule (b) | 0.98 | 1.00 | 0.00 (0.00–0.00) | 0.00 (0.00–0.00) |

Paired kappa difference, Jev minus X: Haiku 5.5 −0.605 (−1.000…+0.000, width 1.00); Sonnet 5.5 −0.605
(−1.000…+0.000, width 1.00); Haiku 4.5 +0.265 (−0.382…+1.009, width 1.39); always pass +0.395 (+0.000…+1.000);
rule (b) +0.395 (+0.000…+1.000).

## Test split, all labels (rule and agent)

271 rows, 15 fail

| Judge | agreement | TPR | TNR (95%) | kappa (95%) |
|---|---|---|---|---|
| jev-1.14.0 | 0.97 | 1.00 | 0.40 (0.16–0.67) | 0.56 (0.26–0.79) |
| claude-haiku-5.5 | 0.98 | 0.99 | 0.87 (0.67–1.00) | 0.83 (0.65–0.97) |
| claude-sonnet-5.5 | 0.98 | 0.99 | 0.80 (0.57–1.00) | 0.79 (0.60–0.94) |
| claude-haiku-4.5 | 0.93 | 0.95 | 0.53 (0.27–0.79) | 0.42 (0.18–0.62) |
| always pass | 0.94 | 1.00 | 0.00 (0.00–0.00) | 0.00 (0.00–0.00) |
| rule (b) | 0.92 | 0.95 | 0.33 (0.09–0.60) | 0.27 (0.05–0.48) |

Paired kappa difference, Jev minus X: Haiku 5.5 −0.272 (−0.597…+0.024, width 0.62); Sonnet 5.5 −0.231
(−0.556…+0.062, width 0.62); Haiku 4.5 +0.137 (−0.148…+0.395, width 0.54); always pass +0.557 (+0.259…+0.793);
rule (b) +0.288 (−0.007…+0.593).

The 15 fail rows: 4 rule-labelled (A39, A71, A77, B86) and 11 agent-labelled (A70, A73 and nine in group C). Group D
has no fail row at all. All 338 rows and the per-group tables are in `analysis.txt`.

## Decision rules

Both sets: rules 1, 2 and 3 are **undetermined**, because each set has fewer than 30 fail rows (4 in the primary set,
15 with all labels). The rule-0 widths say the same: every comparison with a Claude judge is wider than 0.3.

The bot answered too well. The lost set had 39 fail rows among its 271 test rows; this one has 15, and only 4 with
rule labels. By the stop rules nothing was added to reach 30. So JEV-2d does not settle whether Jev is not worse than
Claude Haiku 5.5, and it cannot back a recommendation for the `jev` judge type.

## What can still be read

- Jev passed most of the wrong answers. On the 15 fail rows of the test split it failed 6 (TNR 0.40); Claude Haiku
  5.5 failed 13 (0.87), Claude Sonnet 5.5 12 (0.80). Kappa 0.56 for Jev against 0.83 for Haiku 5.5. The difference
  interval (−0.597…+0.024) only just reaches zero.
- Jev passed every right answer (TPR 1.00): its errors are all on the lenient side. It passed «9708 minus 807 equals
  8891», «"s" appears three times in "address"» and the Toronto, Istanbul and Rio de Janeiro capital premises.
- On the primary set the two newer Claude judges match the rules on all 200 rows; Jev failed 1 of 4 fail rows.
- Claude Haiku 4.5 is the weakest judge here (kappa 0.42 with all labels), mostly from failing right arithmetic
  answers.
- Jev is steady: 20 rows asked 3 more times, no verdict changed, the largest spread of p(yes) 0.01.
- This agrees with JEV-2c in direction: Jev's weak point is a confident wrong fact that it lets through.

## Limits

1. Fewer than 30 fail rows in both sets: every interval on TNR and kappa is wide, and the decision rules do not apply.
2. No human labels. Group C and 12 other rows are labelled by a Claude model, the family of three of the four judges,
   so those rows may lean towards them. The primary set uses rule labels only, and there the newer Claude judges
   agree with the rules on every row.
3. Two agent labels are marked unsure. One of them, C62 (a correct premise fix with a wrong fact about how elevation is
   measured), is a fail that every judge passed; read as a pass, every judge's TNR with all labels would rise.
4. Rule labels check the stated number or name, not the whole answer. The audit agreed on 30 of 30, which bounds but
   does not rule out such misses.
5. Judges do not see the reference: this measures whether a judge knows the answer.
6. One bot model, one wording of the question to Jev, English only, short answers.
7. The Claude judges were called through OpenRouter; the lost set called them through the CLI's `llm-judge`.

## Files

`PROTOCOL.md`, `HASHES.txt`, `questions.jsonl`, `build_questions.mjs`, `answers.jsonl`, `agent-todo.jsonl`,
`agent-labels.jsonl`, `labels.jsonl`, `judges.json`, `runs/*.json`, `requests.jsonl`, `cache.jsonl`, `run.mjs`,
`labels.mjs`, `analyze.py`, `analysis.txt`. Recount without asking any model: `python3 -I analyze.py .`
