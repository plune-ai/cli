# Judge measurements: the data behind the `jev` figures

The figures for the experimental `jev` judge in the
[Choose a judge](https://docs.plune.ai/cli/guides/choose-a-judge/) guide are our own measurements
on our own test data. They are not TypeSafe's or Anthropic's figures. We publish the questions,
answers, labels and every judge's verdicts here so you can check the numbers, recount them, and
decide for yourself.

Model `jev-1.14.0`, threshold 0.5, both named before the runs. Measured in November 2026. Kappa is
Cohen's kappa against the labels, with a 95% bootstrap interval.

| Folder | Rows (fail) | Labels | `jev-1.14.0` | `claude-haiku-5-5` | `claude-sonnet-5-5` | `claude-haiku-4-5` |
|---|---|---|---|---|---|---|
| `jev-2/`, 2026-11-23: open and ambiguous questions, a criterion mixing facts and length | 99 (9) | one person, 59 of them confirmed suggestions | 0.35 (−0.03–0.65) | not run | 0.86 (0.64–1.00) | 0.33 (0.02–0.59) |
| `jev-2c/`, 2026-11-25: false premises, unanswerable questions, open explanations | 279 (34) | three models of other families, unanimous | 0.92 (0.84–0.98) | 0.86 (0.76–0.94) | 0.83 (0.73–0.92) | 0.85 (0.74–0.93) |

The 279-row set also holds 104 answers spoiled on purpose with one named flaw. Of the 34 spoiled
open explanations, `jev-1.14.0` passed 3 and the two newer Claude judges passed none.

The third set of the guide (arithmetic, simple facts, false premises and questions on a document:
271 rows, 39 fail, one person labelling blind) is not in this folder: its raw files were lost. `jev-2d/` re-runs it
with new questions under a protocol fixed before any model was asked (2026-12-07, report in
[`jev-2d/REPORT.md`](jev-2d/REPORT.md)). No person labels it: rules label groups A, B and D, an agent model
(`claude-opus-5-5`) labels false premises and the rows no rule decides.

| Folder | Rows (fail) | Labels | `jev-1.14.0` | `claude-haiku-5-5` | `claude-sonnet-5-5` | `claude-haiku-4-5` |
|---|---|---|---|---|---|---|
| `jev-2d/`, test split, rule labels only | 200 (4) | rules | 0.40 (0.00–1.00) | 1.00 (1.00–1.00) | 1.00 (1.00–1.00) | 0.13 (−0.03–0.43) |
| `jev-2d/`, test split, all labels | 271 (15) | rules and an agent model | 0.56 (0.26–0.79) | 0.83 (0.65–0.97) | 0.79 (0.60–0.94) | 0.42 (0.18–0.62) |

The bot answered too well: with 15 fail rows (4 with rule labels) the protocol's decision rules are undetermined.
What still shows: on the 15 fail rows `jev-1.14.0` failed 6 (TNR 0.40), `claude-haiku-5-5` 13 (0.87).

## What is where

| Path | Content |
|---|---|
| `jev-pilot/jev-judge-pilot.mjs` | The one-off script that asked Jev one yes-or-no question a row and wrote its verdicts in the shape `plune judge-check` reads. It has a spending cap and refuses to start without one. |
| `jev-pilot/criteria.json` | The criterion of the 99-row set. |
| `jev-2/all.jsonl` | Labels of the 99 rows, with question and answer. `own40.jsonl` holds the 40 labelled from scratch, `confirmed60.jsonl` the ones where a person confirmed a model's suggestion. |
| `jev-2/noul/`, `jev-2/choice/` | Jev's verdicts as a run file, asked as a yes-or-no question (`noul`) and as a choice of two in both orders (`choice`), each with its report. |
| `jev-2c/questions.mjs` | The 105 questions and what a right answer has to do, written before any model was asked. |
| `jev-2c/rows-natural.json`, `rows-flawed.json` | 315 natural answers of three models and 105 answers spoiled on purpose. |
| `jev-2c/panel.json`, `labels.json` | The verdicts of the labelling panel and the labels taken from them. |
| `jev-2c/judges.json` | The verdicts of every judge on every row. |
| `jev-2c/run.mjs`, `analyze.py`, `analysis.txt` | The runner, the analysis and its output. |
| `jev-2c/PROTOCOL.md`, `REPORT.md`, `HASHES.txt` | The protocol fixed before the runs, the report, and the hashes taken before the judges ran. These three, and `analysis.txt`, are in Ukrainian. |
| `jev-2d/PROTOCOL.md`, `HASHES.txt` | The re-run of the third set: the protocol and the hashes of every file it rests on, fixed before any model is asked. |
| `jev-2d/build_questions.mjs`, `questions.jsonl` | The 338 questions with their reference answers and the check a rule labels them by, built from a fixed seed. |
| `jev-2d/run.mjs` | The runner of the bot's answers and the four judges, with a spending cap in code; a dry run by default, it prints the estimate and sends nothing. |
| `jev-2d/labels.mjs`, `analyze.py` | The rule labels and the merge of the agent's labels into `labels.jsonl`; the count. Each has `--self-test`. |
| `jev-2d/answers.jsonl`, `agent-labels.jsonl`, `labels.jsonl` | The bot's 338 answers, the agent's labels with a one-line reason each, and the merged labels with their source. |
| `jev-2d/judges.json`, `runs/`, `analysis.txt`, `REPORT.md` | Every judge's verdict, run files in the shape `plune judge-check` reads, the count and the report. |

## Recount

```bash
# the 99-row set: needs @plune-ai/cli 0.39.14 or later, reads files only
plune judge-check jev-2/all.jsonl --run jev-2/noul/last-run.json

# the 279-row set: reads files only, rewrites labels.json with the same content
python3 -I jev-2c/analyze.py jev-2c

# the 338-row re-run: reads files only
python3 -I jev-2d/analyze.py jev-2d
```

Asking the models again needs keys (`TYPESAFE_API_KEY`, and `OPENROUTER_API_KEY` for the 279-row
set) and costs money; the scripts carry their own spending caps.

## Limits

- 99-row set: 9 failing rows only, and most labels are confirmed suggestions.
- 279-row set: labels come from models, not people; 36 disputed rows (11%) are left out of the
  table. The first run of the Claude judges cut 440 answers short with too small a token limit;
  they were run again (amendment 1 in the protocol). The Claude judges were called through
  OpenRouter.
- English, short answers, one wording of the question put to Jev.
- `jev-2d/`: no person labels it. The agent that labels group C and the rows no rule decides is a Claude model, the
  family of three of the four judges, so those rows may lean towards them; the primary figures use rule labels only. 15 fail rows in its test split, so its intervals are wide.

## Changes against the original records

- The labeller's name in `jev-2/*.jsonl` is replaced with `labeler-1`.
- One comment line in `jev-pilot/jev-judge-pilot.mjs` lost an internal reference, so the hash of
  that file in `jev-2c/HASHES.txt` is the hash of the original. Every other file is byte for byte
  the one the figures were counted from.
- `jev-2c/HASHES.txt` was taken before amendment 1, so `PROTOCOL.md` (which records the amendment)
  and `run.mjs` (whose token limit for the Claude judges it raised) no longer match it.
  `questions.mjs` does.
