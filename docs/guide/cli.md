# CLI reference

Plune is a single command, `plune`, with a few subcommands.

```bash
plune --version
plune <command> [options]
```

---

## `plune init`

Creates a `plune.yaml` interactively. It asks a few questions (provider, model, dataset, …) and
writes the file in the current directory.

```bash
plune init
```

- `--yes` skips the questions and writes a default `plune.yaml`, a sample dataset and `.env.example`;
  it needs no terminal. It ends by naming what the first `plune run` needs: the key of the provider it wrote (in
  `.env`), or `PLUNE_MOCK_PROVIDER=1` for a run with no key. `--force` overwrites existing files.
- Without `--yes`, it requires an interactive terminal (TTY). In a non-interactive shell it exits with an error — write
  the `plune.yaml` by hand instead (see [Configuration](./configuration.md)).

### From an exported OpenAI eval: `--from-openai-eval`

OpenAI shuts down its Evals dashboard, API and graders on 30 November 2026. This flag turns an eval you saved from
there into a `plune.yaml`. It reads files only and opens no connection, so it works after the shutdown too; nothing
changes for `plune init` without the flag.

```bash
plune init --from-openai-eval eval.json --run run.json --data tickets.jsonl
```

- `eval.json` is the eval object: the answer of `GET /v1/evals/{eval_id}`, with its `testing_criteria`.
- `--run <run.json>` (optional) is one run of that eval, the answer of `GET /v1/evals/{eval_id}/runs/{run_id}`. The
  prompt comes from its `data_source.input_messages.template` and the model from `data_source.model`. Several messages
  are joined into one prompt, a blank line between them; their roles are not kept.
- `--data <rows.jsonl>` (optional) is the test data, one `{"item": {...}}` per line. It is written to
  `datasets/<id>.jsonl` as rows of `vars`, where `<id>` is the eval's name in lower case with dashes (`imported-eval`
  when it has none). A value that is not a string, a number or a boolean is written as JSON text. Without `--data`,
  or when the file holds no rows, rows a run carries inline (`source.content`) are used.
- Without a run or data, the prompt, the model (`gpt-4o`) or the dataset is a placeholder, and the report says which.
- The sampling parameters of the run (`temperature`, `seed` and the like) are not carried over; the report names them.

`{{ item.x }}` becomes `{{x}}` in the prompt and `{{vars.x}}` in a check, when `x` is one flat field: letters, digits
and `_`. A name inside a nested value (`item.user.name`) or with another character (`item.correct-label`) cannot be a
placeholder here: a grader that uses one is not converted, and a prompt that uses one keeps it as it was and the
report says so, as it does for anything else left in braces. Each grader becomes a check, or is reported as not
converted:

| Grader | Becomes | Report |
|--------|---------|--------|
| `string_check`, `eq` | `exact-match` | converted |
| `string_check`, `like` | `contains` | converted |
| `string_check`, `ilike` | `contains` with `ignore_case: true` | converted |
| `string_check`, `ne` | nothing: there is no negated check | not converted |
| `text_similarity`, `cosine` | `semantic-similarity` with the grader's `pass_threshold` as `threshold` | approximate: the embedding model is a different, local one |
| `text_similarity`, any other metric | nothing | not converted |
| `score_model` | `llm-judge`: the grader's messages are the `criteria`, its `pass_threshold` is rescaled from its `range` to 0–1 (left out, with a note, when the range is not two rising numbers), its model is the judge's `provider` | approximate |
| `label_model` | `llm-judge` that scores 1 for a passing label | approximate: a score in place of the label |
| `python` | nothing: no check runs code | not converted |

A `string_check` or `text_similarity` grader is converted only when its `input` is `{{ sample.output_text }}`: a check
reads the model's text answer, not its JSON, tool calls or audio. One with an empty `reference` is not converted,
except `eq`. In a model grader a message that is the sample alone is left out of the `criteria`, and parts of a
message that are not text (an image, audio) are left out with a note.

The command prints one line per grader with what it became and why, then the lines that need a look (`check`), then a
count. Existing files are skipped unless `--force`. A file that cannot be read, is not JSON or is not an eval object
ends with exit `2` before anything is written; so do `--run` and `--data` without `--from-openai-eval`. A file that
cannot be written also ends with exit `2`, and the files written before it stay.

---

## `plune run`

Runs the evals defined in your config and reports pass/fail + cost.

```bash
plune run [options]
```

### Options

| Option | Meaning |
|--------|---------|
| `--config <path>` | Use a specific config file (default: `plune.yaml` in the current directory). |
| `--only <selector>` | Run a subset. `<selector>` is an eval `id` or `tag:<name>`. **Repeatable**: `--only a --only tag:rag`. |
| `--dry-run` | Estimate cost/tokens without calling the model or touching the cache — so it needs no provider key. Exits `0` when the suite was priced; an error before that keeps its own exit code, as for any run (a config error is `2`). It prints how many rows were priced and the estimated cost, and no verdict: no row counts as passed, failed or errored (in `--format json`: `"dry_run": true`, and every row has `"inconclusive": "skipped"`). It is not saved to `.plune/last-run.json`. |
| `--concurrency <n>` | Override how many rows run in parallel (default: the config's `provider.concurrency`, or 4). |
| `--no-cache` | Ignore the cache for this run — always call the model, don't read or write cached completions. |
| `--cache-strict` | Every row must come from the cache; no model call for completions. A miss ends the run with exit `5` and lists the rows with no entry. Cannot be combined with `--no-cache`. |
| `--cache-max-age <duration>` | Treat cache entries older than this (`90s`, `15m`, `12h`, `7d`) as a miss. |
| `--bail` | Stop after the first eval that fails. |
| `--runs <n>` | Run every dataset row `n` times (`1` to `100`) for this run, over `runs` in the config; `pass_threshold` still comes from the config. A value outside the range exits `2`. See [Repeats](./configuration.md#repeats-runs-and-pass_threshold). |
| `--tool-description <tool>=<text\|@file>` | For an eval with `mcp`: show the model this text as the description of that tool, in place of the server's, **for this run only**. **Repeatable.** `@file` reads the text from a file (at most 64 KB; a directory or an unreadable file is exit `2`); the text goes into every request to the model. The server is not changed and is asked nothing different; the tools the model was offered keep the server's own list in the transcript. The swap is recorded with the SHA-256 of the new text, as `description_overrides` on each row's `agent`. A name that no row offered changes nothing and is said on stderr. Exit `2` for a malformed value, a name given twice, an unreadable or empty file, or a run with no `mcp` eval. See [the experiment with descriptions](#advice-in-plune-diff). |
| `--format <fmt>` | Output format: `console` (default), `json`, `markdown`, or `junit`. A value that is none of them is rendered as `console`. |
| `-o, --output <path>` | Write the report to a file instead of stdout. |

### Examples

```bash
plune run                          # run everything in ./plune.yaml
plune run --config evals/ci.yaml   # a specific config
plune run --only faq-tone          # just one eval, by id
plune run --only tag:smoke         # all evals tagged "smoke"
plune run --dry-run                # how much would a full run cost?
plune run --no-cache --concurrency 8
plune run --bail                   # fail fast
plune run --runs 5 --no-cache      # five fresh runs of every row: how flaky is it?
```

### Output

By default Plune prints a **console report**: a summary line, each eval's pass/fail status, and
details for the **failed/errored** rows (passing rows are collapsed). The summary line looks like:

```
12 passed · 2 failed · 1 errored · 15 total · $0.0431 · 9300ms
```

Use `--format` to choose the shape and `-o` to write it to a file:

```bash
plune run --format json                    # the raw RunResult, for scripts
plune run --format markdown -o report.md   # a Markdown report (great for PR comments)
plune run --format junit -o report.xml     # JUnit XML, for a CI system or `plune run import`
```

`--format junit` writes one `<testsuite>` per eval (with several models, one per eval and model) and one
`<testcase>` per dataset row: `classname` is the eval id, `name` the row's variables as JSON (a second row
with the same variables gets ` #2`), `time` the row's latency in seconds. A failed row has a `<failure>`
with the failed checks, their reasons and the output; an errored row an `<error>` with the error code and
message; a blocked or a skipped row a `<skipped>` whose `message` says which. The suite's `tests`,
`failures`, `errors` and `skipped` add up to the run's summary, and its property `plune.status` is the
eval's status, the worst of its rows in the order `failed`, `errored`, `blocked`, `passed`, `skipped`.
Characters XML cannot hold are removed from a model's output. The exit code does not depend on the format.

The full machine-readable result is written to **`.plune/last-run.json`** (a `RunResult` — see
[How it works](./concepts.md#the-runresult)); `plune report` re-renders it without re-running.
A `--dry-run` measures nothing and leaves that file as it was, so `plune report` still shows the
last measured run.

If `--only` matches nothing, Plune prints `No evals matched the selector.` and exits `0`.

#### Several models

When the config's `provider` is a [list of models](./configuration.md#several-models-a-model--eval-matrix), the
console and Markdown reports add a **Model matrix**: a row per eval, a column per model, both in config order.
A cell shows its state, the share of passing runs, the cost and the median latency:

```
Model matrix
Eval   claude-sonnet-5-5               gpt-4o
greet  PASS 7/10 · $0.0210 · 840ms     FAIL 3/10 · $0.0190 · 2.1s
strict PASS 3/3 · $0.0060 · 70ms       —
```

`7/10` is passing runs over runs (an eval without repeats counts one run per row, so `3/3` is three rows). A
cell with an error reads `ERROR`, one that was never judged `NOT MEASURED`, and a cell that was not run
(`--bail`, `--only`) is a dash. `plune report` draws the same table from the saved run. `--format json` is the
result as for one model, with the added `provider` field on each cell; the structured matrix is only in
`plune diff --format json`. `--dry-run` prices each cell at its own model's rates and the summary says how many
models it covers.

### Exit codes

`plune run` sets the process exit code so it slots into CI and shell scripts:

| Exit | Meaning |
|------|---------|
| `0` | Every row passed. Also a `--dry-run`, a run where `--only` matched no eval, and a run whose rows that did not pass are all `blocked` or `skipped` (never judged). |
| `1` | At least one row **failed** an assertion, whether or not other rows errored. Also an error the CLI did not expect (it says «This one is on us»). |
| `2` | The run **could not start or could not finish**: a configuration or usage error (no `plune.yaml`, YAML that does not parse, a config that does not validate, a missing provider key, an unknown prompt variable, `--runs` out of range, a bad `--tool-description`, flags that do not go together, an option `run` does not have, an option given without its value, a word after `run` that is no subcommand, a `--format` that is not one of the four, a file or folder that cannot be read or written), **or** a run where rows **errored** (a provider outage) and none failed. |
| `5` | `--cache-strict` found rows with no cache entry. It wins over `1` and `2`: the run is incomplete. |

`--bail` does not change the code, and neither does the `--format` chosen among the four; a `--format` that is not one of them is the usage error above, `2`. `plune run` returns no other code.

The split between `1` and `2` is deliberate: a model outage (`errored`) is infrastructure, not a
regression in your prompt, so it doesn't masquerade as a `1`. See
[errored vs failed](./concepts.md#errored-vs-failed).

```bash
# In CI:
plune run || code=$?
case $code in
  0) echo "✅ all passed" ;;
  1) echo "❌ quality regression" ; exit 1 ;;
  2) echo "⚠️  infra/config problem" ; exit 1 ;;
esac
```

`plune diff <baseline> <current>` always prints the comparison. Each gate below is off until its flag
is given; with none of them the exit is always `0`.

With `--format markdown`, when a row of the current run passed some of its repeats but not all, one line under the summary names it with the mark `plune report` prints (`` Unsteady in this run: `a` · flaky 0.6 ``, at most 10 named, the rest counted); a run without repeats or a dry run gets no line, and the JSON, the gates and the exit code do not read it.

| Flag | Gate | Fails when |
|------|------|------------|
| `--fail-on-regression` | `regression` | an eval went from passed to failed. Not measured when an eval of the current run was not measured, or the current run has no evals. |
| `--max-pass-rate-drop-percent <n>` | `pass-rate` | the overall pass rate (passed attempts of all attempts, every repeat counted) dropped by more than `n` percentage points. Measured only when both runs measured the same population, each side has at least 10 attempts and neither is a dry run. |
| `--max-cost-usd <n>` | `cost` | the current run cost more than `n` USD. |
| `--max-cost-increase-percent <n>` | `cost-increase` | the current run cost more than `n` percent over the baseline. Not measured when the baseline cost is `0`. |
| `--max-tokens <n>` | `tokens` | the current run used more than `n` tokens, input plus output. |
| `--waivers <file>` | | Waivers for measured failures; see below. |

With any of these flags it sets:

| Exit | Meaning |
|------|---------|
| `0` | Every gate was measured and none failed (a failure lifted by a waiver does not count). |
| `1` | A measured failure: a regression, or a gate over its limit. It wins over `3`. |
| `2` | An input file is missing or is not a `plune run --format json` result, a limit is not a number of 0 or more, the waivers file is malformed, or `--format` is not `console`, `json` or `markdown`. |
| `3` | Something was **not measured**: an eval errored in the current run, none of its rows was judged, or it errored in the baseline and fails now; or a gate's value is missing. Re-run, or record what is missing. |

**Cost.** The cost of a run is what it spent plus what its cache hits saved (`cost_usd` plus
`cache_saved.cost_usd` of each row), so a run replayed from the cache is not free. The cost gates are
measured only when every row of the run they read (the current run for `--max-cost-usd`, both runs for
`--max-cost-increase-percent`) has `usage` with `priced: true`. A model with no known price, and the
`PLUNE_MOCK_PROVIDER=1` stand-in, write no price, so the gate says «not measured» (`3`) rather than
pass on `0`. Prefer `--max-cost-increase-percent` to `--max-cost-usd`: an absolute limit goes stale with
every change of prompt or model. `--max-tokens` needs `usage` on every row.

**Same population.** The overall pass rate of two runs is compared only when they measured the same
thing. `plune run` records it per eval in `measured`: the number of repeats, the number of rows, a hash
of the rows' `vars` (order aside), a hash of the checks with their parameters, and the model. The diff
names each difference on its own line: an eval added or removed, other dataset rows, another number of
repeats, another model, another set of checks, or a result with no `measured` (written by an older
plune). The prompt text is not part of it: for an eval of a product's prompt, changing the prompt is the
very change the pull request is checked for. Weakening a check changes the set of checks, so it does
not get a clean rate comparison. A per-eval regression gates whatever changed around it.

**Waivers.** `--waivers <file>` reads a YAML file from your repository:

```yaml
waivers:
  - gate: regression          # regression | pass-rate | cost | tokens (cost covers both cost gates)
    eval: checkout-flow       # required for regression, not allowed for the other gates
    reason: "Upstream search is down, fix tracked upstream"   # required, at most 200 characters
    granted: "2026-11-13"
    expires: "2026-11-30"     # after granted, at most 30 days after it; holds to the end of that day, UTC
```

A waiver lifts a measured failure only: never «not measured» (`3`) and never an input error (`2`). An
expired waiver no longer applies and is listed as expired; a waiver whose gate did not fail is listed as
unused. A malformed file (an unknown gate or key, no `expires`, more than 30 days, reversed dates, a
`granted` date in the future, a reason over the limit) is exit `2`, naming each entry. Expiry is read
against the system clock: no flag, variable or file field moves it. The file changes through pull
requests like any other, so a reviewer sees each waiver; consider assigning it to code owners. In a pull
request the file is read from the pull request's own branch, so its author can add a waiver in the same
change: it is visible in the diff and in the comment.

The report has a «Gates» section in every format: for each gate its state (`passed`, `failed`,
`unmeasured` or `waived`), the reason, the value and the limit, then each waiver applied (what it lifted,
why, until when), expired and unused. In `--format json` it is the added `gates` field, with `exitCode`;
without a gate flag the JSON is unchanged.

An eval new in the current run that fails is reported (`new-fail`) and does not gate. An eval that
errored in the baseline and fails now is reported as `unmeasured`, not as a pre-existing fail. The
summary's `unmeasured` field holds the count, and the report's headline names it instead of «No
regressions». An eval with at least one failed row counts as failed even if other rows errored.
An eval in which no row was judged — every row blocked or skipped, or an empty dataset — counts as
not measured too (exit `3`), never as a pass.

### Several models in `plune diff`

Cells compare like evals, by their ids (`greet@gpt-4o`), so a cell that passed and now fails is a regression
of that cell alone. A baseline run from before the config listed several models has no cells to match, so
its evals read as removed and the cells as new. In `--format json` the diff gains a `matrix` field: `models`
and `rows` (evals) in config order, each row a list of cells in model order, each cell the same
`{id, status, baseline, current, eval, provider}` object as in `evals`, or `null` where a cell is in neither run.
A diff of one model has no `matrix`.

The Markdown diff shows a matrix of the cells that changed or still fail, errored or were not measured. The stable
passes collapse into one line with a count. The comment stays within a budget of 60,000 characters (a GitHub
comment body is limited to the commonly cited 65,536, not confirmed by GitHub's documentation).
Over the budget, whole table rows are dropped, least important first, and the last line says `N more cells in the
job summary`. The hidden marker that lets the Action find its comment is always the first line.

### Advice in `plune diff`

When both runs have repeats (`runs` above 1), `plune diff` adds a section «Advice (does not change the exit code)» to
the console, Markdown and JSON (the added `advice` field). It is a report in words, never a gate: no eval state, no
summary count (`unmeasured` included), no gate and no exit code reads it. Add or remove it and the exit code is the same.

**Pass rate.** For each eval with repeats on both sides, and for all evals together (only when the two runs measured the
same population, as for the pass-rate gate; otherwise the section says how they differ), it gives the 95 % interval of the
difference of the two pass rates (current minus baseline), in percentage points, by Newcombe's method (method 10, 1998)
over Wilson intervals, and one of four words:

| Word | Meaning |
|------|---------|
| probably worse | the whole interval is below zero |
| probably better | the whole interval is above zero |
| no difference visible | the interval holds zero: this is not «no regression» |
| too few attempts | either side has fewer than 5 attempts (the message names the minimum and both counts); a side with none is always too few, whatever the minimum |

Attempts are all repeats of all rows of the eval **that got a verdict** (passed or failed). A repeat that errored (a timeout,
a provider error) or was blocked or skipped is not in the share: the line says how many were not measured on each side, and
a side left with fewer than 5 is «too few attempts». A dry run measures nothing, so a diff with one is not compared. When the
descriptions of the tools differed between the two runs, the line says so: that is the experiment below. A single row repeated twice has 2 attempts, so it never gets a verdict,
and a run with two repeats never says «worse» for one row. The attempts of one row are correlated and the interval treats
them as independent: it is a guide, not a proof, and the more different rows there are, the more it can be trusted.

**Experiment with descriptions.** Two runs of the same evals, one without `--tool-description` and one with it, are
compared when they measured the same population and differ only in the replaced descriptions. The section then lists the
replacements of each run (tool name and SHA-256 of the text), and for each eval the first tool the model called (by name,
counted over the rows, from the attempt each row shows) and, where the eval has a `first-tool` check, the share of
attempts that hit it in each run, with the interval and word above. If the populations differ the section says how and
compares nothing. The diff never shows the text of a description, a row, an argument or a result.

---

## `plune run start · finish · exec · report`

These drive a **platform** run — the thing the Plune reporter reports into. They exist for the
case a reporter cannot see: shards that are separate CI steps, a `merge-reports` stage, a suite
split across two runners. Something has to open the run before any of them start and close it
after all of them finish.

```bash
plune run start --key "$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"     # opens (or joins) and prints the id
plune run finish <id>                                          # closes it
plune run finish <id> --terminate --reason "CI cancelled"
plune run exec --key "$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT" -- npx playwright test
plune run report                                               # sends what the reporter could not
```

> **Why the attempt number?** GitHub Actions re-runs ("Re-run failed jobs") reuse the same
> `GITHUB_RUN_ID` but increment `GITHUB_RUN_ATTEMPT`. Without it, a re-run joins a run that is
> already closed: the platform will not take new results into it, and they stay undelivered on the
> runner in `.plune/pending-results.jsonl`. The combined key gives each attempt its own run.

`plune run` on its own still runs your assertion suite — these are subcommands, and it takes no
positional arguments of its own.

**`import` takes part in this.** Given `PLUNE_SHARED_RUN=1` (or `PLUNE_PROCEED`, which `exec`
sets), it leaves the run open for the next job instead of closing it — so two suites that cannot
produce one report still produce one run. Without either variable it closes the run it finished,
which is right for the single-job case and was wrong for every other one until 0.9.1.

**`import` also sends the files a JUnit report announces.** A test that prints `[[ATTACHMENT|path]]` on a
line of its own (to `system-out` or `system-err`) has that file uploaded to its result, the path counted from
the folder of the report. A file that is not there is named in the output, always, and counted in the last
line (`Imported 120 results · 34 files uploaded · 2 files not found`); the import still succeeds. Pass
`--fail-on-missing-attachments` to exit 1 in that case, with the results already sent. A path outside the
folder of the report, a hidden file and a private key are refused the same way and never read. Examples for pytest and Java are in the README.

**`import` reads an Allure `allure-results` folder.** Give it the folder instead of a file
(`plune run import allure-results`; `--format allure` is the same). A folder is Allure when a `*-result.json` is
in it; any other folder is read as JUnit files (below), and `--format playwright-json` on a folder is refused. Tests
come from `*-result.json` with their status (`passed`, `failed`, `broken`, `skipped`), time, failure message
and trace, and steps; the suite name comes from `*-container.json`. The files are the `attachments[]` of the
test, of its steps and of its fixtures (`befores`, `afters`), sent with the `type` Allure wrote or, without
one, the file's extension. The same test run again (same `historyId`) counts as its attempts, the last one to
stop being the result. A file keeps the name Allure gave it with the file's extension added when the name has
none (`after add` becomes `after add.png`). A `source` is counted from the folder, which may be reached through
a link; a missing one, a `source` that leaves the folder and `--fail-on-missing-attachments` behave as for JUnit
above. At most 100 files of one test are read, as for JUnit, and the rest is said in one line. With
`--format allure`, a folder with no `*-result.json` is an error (exit 2), never an import of nothing; without the
flag such a folder is read as JUnit files (below). Examples for pytest (`allure-pytest --alluredir`) and Java
(`io.qameta.allure:allure-jupiter`; `allure-junit5` is only a relocation to it from 2.35.1, with no jar) are in the
README. pytest writes the folder `--alluredir` names; Allure for Java (allure-java) writes `allure-results` in the
working folder unless `allure.results.directory` names another.

**`import` reads a folder of JUnit files.** Maven Surefire (`target/surefire-reports`) and Gradle
(`build/test-results/test`) write a `TEST-<class>.xml` per class; `plune run import target/surefire-reports` reads
every `*.xml` of the folder that is a JUnit report, in the order of the file names, as one run (`--format junit`
says so outright). Subfolders (Gradle's `binary/`) and other files are not opened, links are not followed; an
`*.xml` that is not JUnit is skipped with a line in the output. A `[[ATTACHMENT|path]]` counts from the folder the
XML file is in; Gradle writes a test's output into its testcase only with `reports.junitXml.outputPerTestCase = true`.
A folder with neither a `*-result.json` nor a JUnit file is an error that names both and up to three of the files it
skipped as not JUnit (exit 2). Surefire writes no `timestamp` on a suite, so a Maven test's duration arrives as the span
that ends when the import reads the report.

**`exec`** is the whole thing in one line: it opens a run, gives the command `PLUNE_RUN` and
`PLUNE_PROCEED` so any reporter inside joins without closing it, waits, then closes the run and
exits with the **command's** code. The run is closed even when the command failed — a failed test
run is still a finished one, and leaving it open would say "we never found out".

**`report`** replays `.plune/pending-results.jsonl`, which the reporter writes when the platform
was unreachable, the token was refused, or the run was already closed. Without it "nothing is
lost" would only mean the results are on disk in a shape nothing reads.

The lines one reporter run wrote are **one run** when replayed. A hundred tests sent in batches of
thirty are four lines, and `report` opens one run for them, not four — with the commit and branch
the reporter recorded, not those of the job that replays them. A file an older reporter wrote,
whose lines carry no mark of the run they belong to, replays one run to a line, as it always did.

When every result has gone, the file is renamed to `pending-results.<time>.sent.jsonl` beside it,
so that a second `plune run report` does not send it all again. It is set aside, **not deleted**.
When anything did not go, the file stays exactly as it was: a partly failed send must not be the
reason the rest disappears.

`--json` on `start` prints one machine-readable line, for a CI step that needs the id.

Exit codes follow the rest of the CLI: **2** when you can fix it (no token), **1** when the
platform refused or could not be reached.

## `plune questions list · wait`

The questions agents asked people in the project: the ones [`plune run import --repair`](../../README.md#what-cairns-repair-concluded---repair)
asks about red tests, those with no known cause too, and the ones an agent asks over MCP. Both commands only read. A person answers in Plune, at
the link each question has.

```bash
plune questions list --run <id>                        # what was asked about this run
plune questions list --state pending --json            # everything that still waits, for a script
plune questions wait --run <id> --timeout 30           # until every question has an answer, 30 minutes at most
```

```text
[pending] failure: the button was renamed from Sign in to Log in
  https://app.plune.ai/review/<id>
```

Secrets in the text of a question are hidden the way they are in a test's code, and so is your token.

| Flag | Meaning |
| --- | --- |
| `--run <id>` | Only questions about the results of this run. |
| `--mission <id>` | Only questions of this mission. |
| `--state <state>` | `list`: `pending`, `answered` or `rejected`; every state without it. `wait`: only `pending`, which is what it does without it. |
| `--timeout <minutes>` | `wait` only: a whole number of minutes, from 1. Without it there is no limit. |
| `--json` | One JSON document on stdout: `{ "questions": [{ "id", "kind", "state", "text", "url" }] }`, and for `wait` an `outcome` too, `settled` or `timeout`. The text is whole, not its first line. |

`wait` reads the list at most once in 30 seconds, and says on stderr what it waits for.

- **A question asked while it waits** is waited for too, as long as another one still waits. When nothing waits the
  command ends, and what is asked after that is not seen.
- **Nothing was asked:** it ends at once with exit `0`, but only when the run and the mission are there. An id that
  names nothing is exit `1`, so a mistyped id does not read as an answer.
- **A question taken away before an answer** (its run was deleted) is exit `1`.
- **The platform is away for a moment:** it says so and tries again; after ten readings in a row that failed, about
  five minutes, it is exit `1`. The very first reading has to succeed.

### Exit codes

| Code | Meaning |
| --- | --- |
| `0` | `list`: the list was read, empty or not. `wait`: no question waits any more, each is answered or rejected. |
| `1` | An error: not logged in, a mistyped flag, an id that names nothing, the platform refused or could not be reached. |
| `2` | `wait` only: the time is out and a question still waits. |

---

## `plune permits pull · report`

A permit is a person's word that an agent may do one action that changes data: one host, the exact requests, a number
of uses and a time. An agent asks for it over MCP (`plune_question_ask`, template `consent`), and an owner or a manager
allows it in Plune. [Cairn](https://github.com/plune-ai/cairn) does not talk to Plune, so the CLI carries the permits to
it as a file and the uses back. Cairn needs a version that reads `plune/permits.json`: one after 0.19.0, which needs Node.js 26.13 or newer.

```bash
plune permits pull                                     # what is allowed now → plune/permits.json
cairn explore --url https://shop.example.com --session shop   # Cairn lets out only the requests a permit names
plune permits report runs/<id>/permits-used.json       # what was used → Plune
```

**Do not commit `plune/permits.json`.** The permits in it expire, and a person can revoke one at any time. Cairn counts
the uses of a permit from the file for each run, so report the last run and pull again before the next one.

**A freshly pulled file needs a new run folder.** The `uses` in it are what is left after the uses you reported. In a run
folder that took uses before (`cairn automate --run <id>` again), Cairn subtracts those once more: it refuses with
`has no uses left` and `taken by an earlier run in this run folder`, though Plune still shows uses. Nothing is sent that
was not allowed; start a new run.

`pull` replaces the file, a hand-written one too. When no permit applies it writes `{ "permits": [] }`, so nothing from
before stays allowed. When it fails for any reason (no token, the platform, the disk) the file is not changed, the command
says so if there is one, and the exit code is not `0`.

`report` sends each use on its own and prints how many are on record. The same file can be sent again, whole or with
uses added since, and from a copy: each use counts once. A use Plune refuses does not stop the others.

Cairn writes `permits-used.json` when a validation ends and a permit was for the address of the run. With no such permit there
is no file and no folder: `report` says so and exits `2`, and there is nothing to report. A validation that was stopped leaves
no file, but each use it took is in the `permits-used` folder beside it. Run the same `report` command: with the file missing it reads that folder, and says that the
validation did not end. If Cairn still runs, report again when it has ended. Do this before the next `pull`, or the uses that
were not reported are given out again. When CI keeps the run folder, keep `permits-used` too.

| Flag | Meaning |
| --- | --- |
| `--out <file>` | `pull` only: the file to write. Default: `plune/permits.json` of the current folder. |
| `--json` | One JSON document on stdout. `pull`: `{ "file", "permits": [...] }`. `report`: `{ "file", "complete", "uses": [{ "permit", "at", "method", "url", "outcome", "usesLeft" }] }`; `outcome` is `recorded`, `revoked`, `expired`, `used` (no uses left), `not-found`, `refused` or `unreadable` (the record of the use could not be read). `complete` is `false` when the validation did not end; `file` is then the folder the uses were read from. |

### Exit codes

| Code | Meaning |
| --- | --- |
| `0` | `pull`: the file is written, empty list or not. `report`: every use is on record, or there was none. |
| `1` | `report`: a use is not on record; the line says why. Both: the platform refused, could not be reached, or is too old to have permits. |
| `2` | Yours to fix: not logged in, a mistyped flag, a file that is not Cairn's `permits-used.json`, a folder that cannot be written. |

---

## `plune report`

Re-renders the **most recent run** (from `.plune/last-run.json`) without re-running the evals — handy
for viewing a CI run's result later, or re-formatting it for a PR comment.

```bash
plune report                          # the console report for the last run
plune report --format markdown        # as Markdown
plune report --format json -o run.json
```

### Options

| Option | Meaning |
|--------|---------|
| `--format <fmt>` | `console` (default), `json`, `markdown`, or `junit`: the formats of `plune run`. |
| `-o, --output <path>` | Write to a file instead of stdout. |

### Exit codes

| Exit | Meaning |
|------|---------|
| `0` | Rendered the saved run. |
| `2` | No saved run yet (run `plune run` first), the saved file is unreadable/malformed, or `--format` is not `console`, `json`, `markdown` or `junit`. |

## `plune judge-check`

Says how well a model judge (`llm-judge`, `faithfulness`, `answer-relevance`, `context-precision`)
agrees with a person. It reads a saved run and a file of the person's pass/fail labels for its rows,
and prints the agreement. It reads files only: no model call, no network, no platform. It changes
nothing either: a low score moves no threshold and no judge prompt, it is a number for you to act on.

```bash
plune run                                      # saves .plune/last-run.json
plune judge-check labels/faq.jsonl --init      # one line per row with an answer, to fill in
# set "human" to "pass" or "fail" on each line, with "by" and "at"
plune judge-check labels/faq.jsonl --min-kappa 0.6
```

```
Judge check: faq, check 1 (llm-judge)
  labelled rows: 40
                 person pass  person fail
    judge pass            18            2
    judge fail             2           18
  agreement 0.90 · TPR 0.90 · TNR 0.90 · kappa 0.80 (95% 0.59 to 0.95)
  warning: the judge is gpt-4.1, the model that wrote the answers: a model tends to favour its own text
  --min-kappa 0.6: met
```

### The labels file

One JSON object per line:

```json
{"eval":"faq","vars_hash":"e3ce879e39ff2e3ed3b7425bdba45ab460084085c14dcf2f0839dc9d4083c93e","output_hash":"4e1195df020de59e0d65a33a4279f1183e7ae4e5d980e309f8b55adff2e61c3e","human":"pass","by":"John Doe","at":"2026-11-23","note":"optional"}
```

| Field | Meaning |
|-------|---------|
| `eval` | The eval id as the run names it (`faq`, or `faq@gpt-4.1` for one model of several). |
| `vars_hash` | sha256 of the row's `vars` in canonical JSON: which row this is. |
| `output_hash` | sha256 of the answer the person read. When the answer changes, the label no longer counts. |
| `human` | `"pass"`, `"fail"`, or `null` while nobody has labelled the row. |
| `by`, `at` | Who gave the label and when. Required once `human` is set. |
| `note` | Optional. |

`--init` writes the file from the run, with `human` left `null` and the row's `vars` and `output`
beside the hashes to read while labelling. Rows with no answer, and rows whose `vars` repeat in the
run (a label could not say which of them it means), are not written. The judge's own verdict is left out, so it does not lead
the person. `--init` does not write over an existing file, which may already hold labels; `--force`
does. A line that is not a label stops the check with its line number.

A label is left out, and counted beside `labelled rows`, when it is still `null`, when the answer
changed since (`output_hash` differs), when the row is not in this run, when the run holds no
verdict of the check for that row (no answer this time, the row was blocked, or the run stopped the
row's checks at an earlier error), when two labels of one row say both pass and fail, or when the
run has several rows with the same `vars`, so the label cannot be tied to one of them. Hashes are
read in either case.

### A dev set and a test set

Keep the labels in two files. Read the judge's verdicts on the **dev** file while you change the
`criteria` or the judge model, and run `plune judge-check` on the **test** file only to report the
figure. A kappa read on the labels you tuned against is higher than the judge will reach on new
rows. Split the file `--init` wrote before anyone reads the judge's verdicts, for example every
other line to each file; both files are read against the same run. Aim for 30 or more labelled
rows in the test file, with enough `fail` among them: with two failing rows the interval of kappa
spans almost everything.

### The figures

- **agreement**: the share of rows where the judge and the person gave the same answer.
- **TPR**: of the rows the person passed, the share the judge passed too.
- **TNR**: of the rows the person failed, the share the judge failed too.
- **kappa**: Cohen's kappa, the agreement above what two raters who answer at random with the same
  pass rates would reach. 1 is full agreement, 0 is chance. It has no value when the person and the
  judge each gave one answer only.
- **95% interval**: the bootstrap percentile interval of kappa over 2000 resamples of the labelled
  rows, with a fixed seed, so the same files print the same numbers on every run.

Warnings are printed under the figures when fewer than 30 rows are labelled, when the interval is
wider than `--max-interval-width` (0.4 by default) or cannot be estimated, when kappa has no value,
and when the judge is the model that wrote the answers. The run names the judge of each model check
in `judge_model`, and an `llm-judge` with a `provider` of its own is judged by that model
(plune-ai/cli#373), so the warning is given only when `judge_model` is the model of the eval. A run
saved before the field existed judged every model check with the model of the eval, so for it the
warning is given for each of them. `--min-kappa` allows for floating-point rounding: a kappa
that works out to exactly 0.4 meets `--min-kappa 0.4` even when the sum comes to 0.3999999999999999.

### Options

| Option | Meaning |
|--------|---------|
| `--init` | Write the labels file from the run. |
| `--force` | With `--init`: write over an existing file. |
| `--run <file>` | The saved run to read. Default `.plune/last-run.json`. |
| `--eval <id>` | Only this eval (its id, or its id without `@<model>`). By default every eval with a label in the file. |
| `--check <n>` | The check to compare, by its position in a row from 1. By default the one check a model judges; with none or several, the command lists them and asks for this. |
| `--min-kappa <k>` | Exit 1 when the kappa of an eval is below `k` (from -1 to 1) or has no value. |
| `--max-interval-width <w>` | Warn when the 95% interval is wider than `w` (from 0 to 2). Default 0.4. |

### Exit codes

| Exit | Meaning |
|------|---------|
| `0` | Printed the figures; with `--min-kappa`, every eval met it. |
| `1` | With `--min-kappa`: an eval's kappa is below it or has no value. |
| `2` | Something to fix: no run or labels file, a line that is not a label, an unknown `--eval`, a `--check` the rows do not have, a flag value out of range, an unknown flag or a missing argument. |

## `plune automate`

Turns **one case from Plune** into Playwright code with [Cairn](https://github.com/plune-ai/cairn), and
prints that code as a diff of new files.

1. Reads the case with your token (`GET /v1/test-cases/:id`). It needs steps: an automated or eval case
   is refused.
2. Writes it in Cairn's ATC format into a temporary run folder (`report.json` and
   `testcases/ATC-PLUNE-001.md`) and runs `cairn automate --run <that folder>` in `--repo`.
3. Reads every file Cairn wrote under the run's `tests/`, prints them as a diff on stdout, and deletes the
   temporary folder.

Plune knows about Cairn; Cairn does not know about Plune. Cairn starts with **no `PLUNE_*` variable
and no variable whose value holds your token**. It loads `.env` from its working directory, so it is
pointed (`DOTENV_PATH`, `DOTENV_CONFIG_PATH`) at a copy of the repo's `.env` without those lines. Your
provider keys go through as they are.
The run folder is in the system temp directory, so Cairn also gets `NODE_PATH` led by the repo's
`node_modules` (any `NODE_PATH` you set comes after it): a spec that `--validate` runs there imports
`@playwright/test` and the rest from what the repo installed.

The command writes nothing into your repo. The main copy of the code is the repo's: apply the diff, open
the branch or the PR yourself or in CI. Without `--send`, **nothing is sent to the review queue**, and the
command says so on stderr.

```bash
plune automate 0b6c…e1 --url https://staging.example.com > cart.diff
git apply cart.diff
plune automate 0b6c…e1 --repo ../shop -- --validate --session shop   # arguments after -- go to Cairn
plune automate 0b6c…e1 --send > cart.diff                            # and put it in the review queue
```

### `--send`: the code as a proposal in the review queue

With `--send`, the diff is still printed, and then the same files go to the platform as an **automation
proposal** (`POST /v1/review-items/automations`). A person reviews it in the queue; approving it writes the
case's code snapshot (for a manual case, it makes a new automated case beside it). Nothing is written to git.

- **What is sent:** every file of the diff, whole, at the same `tests/…` path; the first `test()` call of
  the first spec file (`*.spec.ts`, `*.test.ts`) as the case's code, with its `path:line`; the case's
  current code hash, when it has code, so approval can tell whether the case changed since; and which
  Cairn version (from `cairn --version`, started with the same clean environment) and which CLI wrote it.
- **Bounds, checked before anything is sent:** at most 10 files, each at most 16 384 bytes, 65 536 bytes
  in all, paths at most 400 characters. Over a bound, nothing is sent and each bound that failed is
  named; the diff above is complete.
- **The answer:** `Queued a new proposal for '<case>': review item <id>.`, or, when a proposal for the
  case was already waiting, `Replaced the proposal waiting for '<case>': review item <id>, now revision
  <n>.` Files the server did not keep are listed under it with their size and reason.
- **A refusal** prints the server's status, code and words, for example
  `The platform refused the proposal — HTTP 400: validation failed — …`.

It needs a `write` token and a Plune that serves `POST /v1/review-items/automations`.

### `--task <id>`: the code in the task's own worktree

With `--task <id>`, the files are not only printed: they go into a **separate git worktree** for that task,
on a new branch `automation/<id>`, and are kept there as a draft commit. Your checkout is not touched.

- **Where it starts:** the command runs `git fetch origin` in `--repo` and branches from the branch that
  `origin/HEAD` names (`origin/main`, for example) — never from your local branch, which may be behind.
- **Where it lives:** beside the checkout, in `<checkout>-automation/<id>`; never inside it.
- **Refused, with the reason:** a task id that is not a plain name (letters, digits, `.`, `_`, `-`), a
  branch `automation/<id>` that already exists here or on origin, or a target folder that already holds files.
- **Only inside the worktree:** every file is written through a check. A path with `..` that climbs out, an
  absolute or drive path, a path into `.git`, and a path through a symlink (or junction) that points outside
  are refused, and the task ends.
- **The diff** on stdout is git's, from the fork point: new, changed and deleted files. stderr lists each
  file with what happened to it, or `no changes`.
- **Nothing is pushed** unless you pass `--push`, which is the confirmation. Without it, the branch stays on
  your machine.
- **At the end:** a worktree with nothing in it that origin lacks (no changes, or pushed) is removed — no
  entry in `git worktree list`, no folder. A worktree with uncommitted changes or a commit that origin does
  not have is kept, and stderr says why and how to remove it.

```bash
plune automate 0b6c…e1 --task T-42 > cart.diff          # draft commit on automation/T-42, kept for review
plune automate 0b6c…e1 --task T-43 --push               # or: the same, and the branch pushed to origin
```

The diff on stdout:

```diff
diff --git a/tests/cart.spec.ts b/tests/cart.spec.ts
new file mode 100644
--- /dev/null
+++ b/tests/cart.spec.ts
@@ -0,0 +1,12 @@
+import { test, expect } from '@playwright/test';
…
```

### Options

| Option | Meaning |
|--------|---------|
| `--repo <dir>` | Where Cairn runs: its `.env`, `knowledge/` and `.auth/` come from here. Default: the current directory. |
| `--cairn <path>` | Cairn's executable, or its `.js` entry point (run with this Node). Default: `cairn` on `PATH`. Cairn releases after 0.19.0 need Node.js 26.13 or newer. |
| `--url <url>` | The app's address, for Cairn. A case in Plune does not carry one. |
| `--send` | Also put the code in the review queue as an automation proposal (see above). |
| `--task <id>` | Write the code into the task's own worktree and branch `automation/<id>` as a draft commit (see above). |
| `--push` | With `--task`: push the branch to origin. Without it nothing is pushed. |
| `-- <args>` | Passed to `cairn automate`. `--run` and `--into-project` are refused: the command owns the run folder and does not write into the repo. |

### Exit codes

| Exit | Meaning |
|------|---------|
| `0` | Cairn wrote code; the diff is on stdout (and, with `--send`, the proposal is in the queue). |
| `1` | Cairn exited with an error, or finished without writing a file; the platform could not be reached; with `--send`, no file has a `test()` call, or the platform refused the proposal. |
| `2` | Not logged in, or the token was refused; Cairn not found; the case not found; a case with no steps; a bad `--repo` or a refused Cairn argument; with `--send`, the proposal is over a bound; with `--task`, the worktree was refused or a write left it; `--push` without `--task`. |

## `plune mcp check`

Checks that any MCP server starts and answers the basic requests, before you lint it, snapshot it or
point an agent at it. It needs no Plune account and never calls the platform. "The server is broken"
and "the server could not be checked" are different answers, and the second never looks like a pass.

```bash
plune mcp check -- node dist/server.js                        # a stdio server
plune mcp check --url http://127.0.0.1:3000/mcp --wait 20s     # a server CI starts beside this step
plune mcp check --smoke --out check.json -- node dist/server.js
```

### Checks

In this order, each with a stable id, a state and one sentence on what it saw:

| Check | What it asks |
|-------|--------------|
| `start` | The process started (stdio), or the server answered at `--url`. |
| `initialize` | The handshake finished; `serverInfo` (name, version) is recorded. |
| `protocol-version` | The protocol version the server chose. One older than the latest this client offers is shown as information, not a failure. |
| `capabilities` | What the server declares. |
| `tools-list`, `resources-list`, `resource-templates-list`, `prompts-list` | The list, read to its last page (at most 100), and how many entries it has. A list whose capability the server did not declare is `not-applicable`; so is `resource-templates-list` when a server that declares `resources` answers it with Method not found (any other error is `failed`). After a list times out, no further page is asked for. |
| `ping` | The server answers `ping`. |

### States

| State | Meaning |
|-------|---------|
| `passed` | The check got the answer it asked for. |
| `failed` | The server answered with a JSON-RPC error, the connection was lost after the handshake, the process exited before `initialize`, or a declared list did not answer as one. |
| `not-applicable` | The server did not declare the capability the check needs (or, with `--smoke`, the tool is not called; the reason says why). |
| `could-not-run` | Not measured. With `timedOut: true`: no answer within `--check-timeout`. Without it: skipped after two timeouts in a row, or something before it did not finish. A check that only reads what the handshake gave (`capabilities`) does not end a run of timeouts. If the declared capabilities cannot be read, `capabilities` is `failed` and the lists are `could-not-run`, never `not-applicable`. |
| `pending` | Reserved; `check` does not report it. |

### Options

The connection flags (`--url`, `--sse`, `--header`, `--header-env`, `--env`, `--cwd`, `--timeout`,
`--debug-out`) are those of every `plune mcp` command that tests a server; `--timeout` bounds the
connection and the handshake. The check's own:

| Option | Meaning |
|--------|---------|
| `--check-timeout <duration>` | How long one check may wait for an answer (default `15s`). |
| `--wait <duration>` | Keep trying to reach the server at `--url` for this long (default `0`): for a server that CI starts beside this step. Only for `--url`. |
| `--smoke` | After the checks, call each tool that says `readOnlyHint: true` (the boolean), does not say `destructiveHint: true` (a `destructiveHint` that is not a boolean counts as destructive) and has no required parameter, always with `{}`. A schema that could require something without a top-level `required` (`allOf`, `anyOf`, `oneOf`, `$ref`, `dependentRequired`, `minProperties` above 0) counts as `required-arguments`. A call is `passed` when it answers without `isError`, `failed` on a JSON-RPC error or `isError: true` (with its text), `could-not-run` with no answer. A tool not called is listed as `not-applicable` with the reason (`not-read-only`, `destructive`, `no-destructive-hint`, `required-arguments`, `smoke-limit`, `duplicate-name`, `invalid-name`); the human report gives one line per reason, the JSON every tool. Two timeouts in a row end the mode. |
| `--smoke-limit <n>` | Call at most this many tools (default `5`). |
| `--smoke-timeout <duration>` | How long to wait for one call (default `15s`). |
| `--budget <duration>` | How long `--smoke` may take in all (default `60s`); the calls it leaves no time for are `could-not-run`. |
| `--allow-write-calls` | With `--smoke`, also call tools that are not read-only but say `destructiveHint: false` explicitly, still only those without required parameters. A tool without that hint is not called (`no-destructive-hint`): the protocol's default for the hint is destructive. A warning goes to stderr before the first call, and the report says `writeCallsAllowed: true`. The hints are what the server says of itself, not a guarantee. A tool that says `destructiveHint: true` is never called; there is no flag for that. |
| `--out [<format>=]<path>` | Also write the report to this file, JSON unless a format is named (see [Report formats](#report-formats-of-plune-mcp-lint-check-and-diff)); repeatable. The JSON holds the `plune` version, the format version, the server's name and version, the transport (never the URL, the command, its environment or the headers), the protocol version, every check with its state and detail, the durations, the last lines of the server's stderr, the `--smoke` limits and calls, and `writeCallsAllowed`. Every value given for the connection is masked wherever the server repeats it: `--env` and header values, secrets in the URL, and each argument of the command after `--` of 8 characters or more. Masking matches a value as written; a server that prints a secret encoded (base64) or in pieces gets it past the mask. Text from the server is cut at 500 characters. The exit code is the `exitCode` the file records. |
| `--format <fmt>`, `--reporter junit-xml` | `human` (default), `json`, `github` or `markdown` on stdout; see [Report formats](#report-formats-of-plune-mcp-lint-check-and-diff). Durations are only in the `timing` field, so two runs on the same server give the same JSON but for it. The human report ends with a line of check counts, with `--smoke` a line of call counts, and the verdict. |

Every duration flag (`--timeout`, `--check-timeout`, `--wait`, `--smoke-timeout`, `--budget`) takes at most 2147483647 ms (about 24.8 days), the longest a timer can wait; a longer value is a flag error, exit `2`.

### Exit codes

| Exit | Meaning |
|------|---------|
| `0` | Every check that applies passed (`not-applicable` does not count against it). |
| `1` | At least one check or smoke call `failed`. A server process that started and exited before it answered `initialize` is a failed `initialize`, not exit `2`: the last lines of its stderr, secrets masked, are in the report (`stderrTail`) and the human output. |
| `2` | Nothing about the server's health is proven, and you can fix why: the command was not found or did not start, the server could not be reached (after `--wait`), it answered `401` or `403`, to the handshake or to any request after it (pass the credentials with `--header-env`; `check` does not discover or run OAuth), or a flag is wrong. |
| `3` | Nothing failed, but something could not be measured: a check `could-not-run`, no check passed, or `--smoke` found no tool to call. Not measured is not healthy. |

## `plune mcp lint`

Checks the tool list of any MCP server for what makes a model choose wrong: missing or vague
descriptions, look-alike tools, free strings where an `enum` belongs, a list that costs too much
context. It needs no Plune account and no model, and never calls the platform.

```bash
plune mcp lint -- node dist/server.js                       # a stdio server
plune mcp lint --url https://example.com/mcp --header-env "Authorization=MCP_AUTH"
plune mcp lint --format json -- node dist/server.js > lint.json
plune mcp lint --list-rules                                 # the rule catalog, no server
```

### Options

The connection flags (`--url`, `--sse`, `--header`, `--header-env`, `--env`, `--cwd`, `--timeout`,
`--debug-out`) are those of every `plune mcp` command that tests a server. The lint's own:

| Option | Meaning |
|--------|---------|
| `--fail-on <level>` | `error` (default), `warn`, `info` or `never`: exit `1` on a finding of this level or above. Heuristic rules report `warn` at most, so the default does not fail on advice. |
| `--show-info` | Print `info` findings too; without it they are only counted. |
| `--format <fmt>`, `--reporter junit-xml`, `--out [<format>=]<path>` | `human` (default), `json`, `github` or `markdown` on stdout, and files; see [Report formats](#report-formats-of-plune-mcp-lint-check-and-diff). `json` is one document on stdout and nothing else, with `kind` and `schemaVersion`. It has no time field, so two runs against the same server give the same bytes. |
| `--ignore-file <path>` | The exceptions file; by default `plune-mcp-ignore.yaml` in the current folder, if there is one. |
| `--list-rules` | Print every rule (id, class, level, description, fix, specification link) and exit `0` without connecting. |
| `--call` | Also call each tool that says it is read-only, does not say it is destructive and needs no argument, with `{}`, and check the answer (rules starting with `call-`). A name the list holds twice, or an entry without a name, is never called. Nor is a tool whose schema could require something without a top-level `required` (`allOf`, `anyOf`, `oneOf`, `$ref`, `dependentRequired`, `minProperties` above 0), or whose `destructiveHint` is not a boolean. An answer is checked against the tool's `outputSchema` without its `pattern`, `patternProperties` and `format` keywords: a server's regular expression is not run. Off by default. |
| `--call-limit <n>` | Call at most this many tools (default `10`). |
| `--call-timeout <duration>` | How long to wait for one call (default `15s`, at most 2147483647 ms). A call with no answer is `could-not-run`, never a pass. |

### Large tool lists

Two rules compare every pair of tools: `tools-similar` and `desc-no-when-not` (its warning names
a similar tool). Their work grows with the square of the tool count, so above 1000 tools they do
not run: each reports one finding with state `could-not-run`, its own level and the message
`too many tools to compare pairwise (N, limit 1000)`, and the run exits `3` (or `1` when a finding,
this one included, is at the `--fail-on` level). Every other rule runs on the whole list. At 1000 tools the
two rules take a few seconds at most, even with every description at the 1000-character mark.

Two rules read every node of an input schema, however deep: `required-unknown-property` and
`param-example-missing`. A property, or an array's items, is one level below the node it is in.
On a tool whose input schema nests deeper than 64 levels they do not run for that tool: each
reports one finding with state `could-not-run` for the tool, its own level and the message
`inputSchema nested deeper than 64 levels`. Every other tool, and every other rule on this one,
is checked as usual. `required-unknown-property` is an error, so at the default `--fail-on error`
such a run exits `1`; with `--fail-on never` it exits `3`. Real schemas nest to 10-20 levels.

Over stdio, one message from the server holds at most 10 MB (10 485 760 bytes), in every `plune mcp`
command: about 68 000 small tools (a name, an empty object schema, two annotations). Reading a larger one
costs time that grows with the square of its size (about 2 s at 38 MB, 29 s at 150 MB), so `plune`
stops there, ends the server process and says `The server sent a message larger than 10 MB, the
most plune reads in one stdio message; a long list belongs in pages (nextCursor).` `lint` then exits
`2`; in `check` the list that was asked for is `failed` with that text, as is every later request. A
server that returns its list in pages (`nextCursor`) is read to its last page, up to 100 pages.
Over `--url` there is no such limit.

### The exceptions file

```yaml
ignore:
  - rule: desc-no-when-not
    tool: some_tool           # without tool: the rule on every tool
    param: query              # optional: one parameter of the tool
    reason: "Why this is fine here."   # required
    expires: 2026-12-31       # optional: the last day it applies
```

An entry without a `reason` stops the run with exit `2` and its line number. An entry past its
`expires` no longer applies and is printed as a warning; an entry that matched no finding is printed
as stale. A suppressed finding is counted in the summary and listed, with its reason, under
`suppressed` in the JSON. An entry never hides a rule that could not run (`could-not-run`): that
finding stays in the report and the run is still not measured (exit `3`, or `1` at the `--fail-on`
level), and an entry left with nothing to cover is stale.

### Exit codes

| Exit | Meaning |
|------|---------|
| `0` | No finding at the `--fail-on` level, and everything was measured. |
| `1` | At least one finding that failed at the `--fail-on` level or above. A rule that could not run is exit `3`, at any level. |
| `2` | The server did not start or did not answer (the last lines of its stderr are printed, secrets masked), sent a stdio message over 10 MB (see [Large tool lists](#large-tool-lists)), or a flag or the exceptions file is wrong. |
| `3` | Nothing measured: the server lists no tools, `tools/list` did not end within 100 pages, a rule could not run (over 1000 tools, or an input schema nested deeper than 64 levels, see above), or with `--call` a call could not run or no tool was safe to call. Not measured is not clean. |

## `plune mcp snapshot`

Writes the contract of any MCP server as one JSON file: what the handshake says (server name,
version and title, capabilities, instructions) and every list the server declares — `tools/list`,
`resources/list`, `resources/templates/list`, `prompts/list` — each read to its last page. The file
is meant to be committed and compared with `plune mcp diff`.

```bash
plune mcp snapshot --out mcp-snapshot.json -- node dist/server.js
plune mcp snapshot --url https://example.com/mcp --header-env "Authorization=MCP_AUTH" > mcp-snapshot.json
```

The same server gives the same file byte for byte, on any OS:

- keys are sorted at every level; tools and prompts by `name`, resources by `uri`, resource
  templates by `uriTemplate`, in code-unit order (never by the machine's locale);
- lists that are sets (`required`, a list under `type`, prompt arguments) are sorted; an `enum`
  keeps the server's order, and `plune mcp diff` compares it as a set;
- LF line endings, a two-space indent and one LF at the end;
- no time, no command, no environment value, no URL, no header: of the connection only the
  transport (`stdio`, `http` or `sse`) is written;
- every value given for the connection (`--env`, `--header`, `--header-env`) of 8 characters or
  more, a value of any length whose name says it is a credential (`API_KEY`, `Authorization`, …),
  each part of the server command of 8 characters or more, and the server's address are masked
  wherever the server repeats them; your own home directory at the start of a path becomes `~`
  (another user's `/home/<name>` is left as the server wrote it).

A section of a capability the server did not declare is `null`, a declared one with nothing in it is
`[]`: not declared and empty are different facts. A server that declares resources and answers
`resources/templates/list` with Method not found gets `resourceTemplates: null`. A name a list holds
twice keeps both entries. An entity nested deeper than 64 levels is refused (exit `2`): the masking of
secrets reads no deeper, and a cut schema could not be compared.

| Option | Meaning |
|--------|---------|
| `--out <path>` | Write the snapshot to this file: to a temporary file beside it first, then renamed over it, so the file is whole or not there. Without it the snapshot goes to stdout. |
| `--push` | Send the snapshot to the platform's MCP catalog. Nothing is sent without this flag. Needs `--server` or `--server-name`, and a login (`plune login` or `PLUNE_TOKEN`) whose token may write. With `--push` stdout carries the answer, not the snapshot; add `--out` to keep the file too. |
| `--server <id>` | `--push`: the id of an MCP server the platform already has. |
| `--server-name <name>` | `--push`: the server by name (1 to 100 characters); found among the project's servers whatever its case (the platform holds a name once per project), or added on the first push. |
| `--environment <text>` | `--push`: where the server was running (`ci`, `staging`). Kept with the snapshot; not part of the contract, so the same contract from two environments is still one snapshot. |

The connection flags are those of `plune mcp lint`.

### Pushing a snapshot

```bash
plune mcp snapshot --push --server-name "Notes MCP" --environment ci -- node dist/server.js
```

The body is the snapshot's own fields (`server`, `instructions`, `capabilities`, `tools`, `resources`,
`resourceTemplates`, `prompts`, `transport`) and the `--environment`, and nothing else: no command, no
address, no header, no environment variable, no token. The token travels in the `Authorization` header only.
The platform answers one of two ways, and the command says which:

- `Pushed snapshot 3 of server "Notes MCP": a new contract`: the contract differs from the latest snapshot's.
- `Snapshot 3 of server "Notes MCP" already holds this contract; nothing new was recorded`: the same contract again.
  Pushing twice never makes a copy.

If the platform cannot be reached (no connection, a 5xx, or a rate limit still in force after the retries), the snapshot is kept in
`mcp-snapshot.unsent.json` in the current directory (or in the `--out` file) and the exit code is `1`.

A quota is not a rate limit: a `429` whose body carries a `quota` object (at most so many snapshots per server, so
many servers per project) frees nothing by waiting. The command is not retried, prints one line naming the limit
(`mcpSnapshotsPerServer: 200 of 200 used`) with the platform's reason, and exits `2`.

### Exit codes

| Exit | Meaning |
|------|---------|
| `0` | The snapshot was written, or with `--push` it was sent (a new snapshot or the same contract again). |
| `1` | With `--push`: the platform could not be reached, answered 5xx, or kept rate-limiting (a `429` without a `quota` object) through the retries. The snapshot is kept in a file; try again later. |
| `2` | The server did not start or did not answer; a list the server declared failed, answered without its array or did not end within 100 pages (the message names the list); an entity is nested deeper than 64 levels (the message names it); `--out` cannot be written; or a flag is wrong. With `--push` also: not logged in (checked before the server is started), a token the platform rejects or may not write with (401, 403), a refused body (400, the platform's reason is printed), a quota reached (`429` with a `quota` object; the line names the limit), or an unknown `--server` id (404); a file named by `--out` is written before the push, so these leave it. Otherwise no file is written. |
| `3` | Nothing measured: the server lists no tool, resource, resource template or prompt. No file is written. |

## `plune mcp diff`

Compares a snapshot with a second snapshot file, or with a live server named by the connection
flags (a command after `--`, or `--url`), and classifies every change.

```bash
plune mcp diff mcp-snapshot.json current.json
plune mcp diff mcp-snapshot.json -- node dist/server.js
plune mcp diff mcp-snapshot.json --format markdown -- node dist/server.js > comment.md
```

| Option | Meaning |
|--------|---------|
| `--fail-on <class>` | `breaking` (default): exit `1` on a breaking change. `any`: on any change, a change that could not be classified included. `none`: never. |
| `--format <fmt>`, `--reporter junit-xml`, `--out [<format>=]<path>` | See [Report formats](#report-formats-of-plune-mcp-lint-check-and-diff): `human` (default), `github`, `json` (one document with `kind`, `schemaVersion`, the summary and every change; no time, so the same two snapshots give the same bytes) or `markdown`: a pull request comment that starts with the hidden marker `<!-- plune-mcp-diff -->`, apart from the `plune diff` comment. |

Every change has a class and a reason of one sentence:

| What changed | Class |
|--------------|-------|
| A tool, resource, resource template or prompt removed | `breaking` |
| One added | `non-breaking` |
| Tool input: a new required parameter, a narrowed `enum`, a changed `type`, a removed parameter, a tighter bound | `breaking` |
| Tool input: a new optional parameter, a widened `enum`, a looser bound | `non-breaking` |
| A resource's or a template's `mimeType` | `breaking` |
| A prompt argument: a new required one, one removed, one that became required | `breaking` |
| A prompt argument: a new optional one | `non-breaking` |
| A capability, or its `listChanged` or `subscribe`, removed / added | `breaking` / `non-breaking` |
| A tool's `execution.taskSupport` became `required` | `breaking` |
| A `uriTemplate` changed | the old template removed and a new one added |
| A name, title, description, the instructions, `server.version` | `informational` |
| `server.name` | `informational`, marked `server identity` |

A change no rule understands (a schema keyword such as `anyOf`, `$ref` or `format`, an unknown
field) is not called safe: it is listed as `not classified`, counted apart in the summary, and fails
the run only with `--fail-on any`. A name a list holds twice where it did not before is `breaking`;
a name held several times before and once now is compared with each former entry, and the worst of
those comparisons is shown. In `--format markdown` every text from the server is escaped (`<`, `>`,
`&`, backticks), so a server cannot add HTML, a comment or a marker to the pull request comment.

A `security` signal marks what a reviewer should read even when nothing breaks: a changed
description of a tool, resource, prompt or parameter; changed instructions; `readOnlyHint` that
stops being `true`; `destructiveHint` that becomes `true`; a new tool that does not say it is
read-only. It is `"signal": "security"` in the JSON and `[security]` in the human output, and it
does not change the class or the exit code.

### Exit codes

| Exit | Meaning |
|------|---------|
| `0` | No change at the `--fail-on` level. |
| `1` | At least one change at the `--fail-on` level. |
| `2` | A snapshot file cannot be read, is not JSON, is nested deeper than 256 levels, or has a `schemaVersion` this version does not read (the message names both); the server did not start or a declared list could not be read; or a flag is wrong. |
| `3` | Nothing to compare: neither snapshot holds a tool, resource, resource template or prompt. |

## `plune mcp pin`

Pins what a person approved of an MCP server (its tools, prompts and resource templates) in a lock
file that is committed with the project, so that a change after the approval stops the build and
shows what changed. A server can rewrite a tool's description after it was approved and slip
instructions to the model into it; the lock file turns «somebody once looked» into a fact a CI step
checks.

```bash
plune mcp pin -- node dist/server.js                # show everything in full, ask, write plune-mcp.lock.json
plune mcp pin --check -- node dist/server.js        # CI: compare with the file, write nothing
plune mcp pin --check --url https://example.com/mcp --header-env "Authorization=MCP_AUTH"
plune mcp pin --stability -- node dist/server.js    # ask for tools/list several times
```

**Pinning.** `plune mcp pin` connects, reads every list the server declares, and prints every entry
in full: name, title, the whole description, the input and output schemas, the annotations, the
arguments of a prompt. Every character that does not print is shown as its code point (`[U+202E]`,
`[U+001B]`), and each line of server text sits behind `| `, so nothing the server sent can pass for
plune's own output. Then it asks for an approval in a terminal; `--yes` approves without asking. With
no terminal and no `--yes` nothing is written (exit `2`). Run again against a pinned server, it
shows only the differences and asks for each one on its own: an approval takes the new entry, a
refusal leaves the pinned one (and `--check` keeps failing on it). When nothing changed, the file is
not touched.

**The approval is the commit.** The file has no approver field and there is no other store of
approvals: a change to `plune-mcp.lock.json` in a pull request is the approval, and git keeps who
made it and when. Whoever can change the server can change the file in the same pull request, so
review the file; a `CODEOWNERS` entry for it puts that review on the right people:

```
/plune-mcp.lock.json @your-org/security-reviewers
```

### The lock file

```json
{
  "kind": "plune-mcp-lock",
  "lockVersion": 1,
  "servers": {
    "notes": {
      "approvedAt": "2026-11-13T10:00:00.000Z",
      "prompts": [],
      "resourceTemplates": null,
      "server": { "name": "notes", "version": "2.0.0" },
      "sha256": "<hex>",
      "source": "stdio",
      "tools": [
        {
          "annotations": { "readOnlyHint": true },
          "description": "Returns the current weather for one city.",
          "inputSchema": { "properties": { "city": { "type": "string" } }, "required": ["city"], "type": "object" },
          "name": "weather_get",
          "sha256": "<hex>"
        }
      ],
      "transport": "stdio"
    }
  }
}
```

- An entry under `servers` is named after the server's own `serverInfo.name`, or by `--name`.
- `source` is `stdio` for a server started after `--` (never its command), or the origin and path
  of `--url` (never its query). No `--env` value, no header and no credential is written; a value
  the server repeats in a description is masked as in `plune mcp snapshot`.
- Each tool, prompt and resource template is kept whole, as `plune mcp snapshot` normalizes it
  (sorted keys and lists, `$schema` dropped), restricted to the fields its hash covers, with the
  SHA-256 of their canonical JSON beside it: keys in code-point order, no whitespace, numbers in
  their shortest form (`0.1`, `1e-7`). Tools: `name`, `title`, `description`, `inputSchema`,
  `outputSchema`, `annotations`. Prompts: `name`, `title`, `description`, `arguments`. Resource
  templates: `uriTemplate`, `name`, `title`, `description`, `mimeType`.
- The server's `sha256` covers the hashes of every entry. `server.version` is shown for reference
  and is in no hash: a new version with the same tools is no difference.
- The order of a list is no difference (entries are in code-unit order of their key).
- The field lists are versioned by `lockVersion`. A later plune that hashes more fields raises it;
  a file of an older version is read and refused with a request to approve again (exit `2`).
- The file is written with LF line ends and no byte order mark. It reads the same after a checkout
  with CRLF, or with a BOM an editor added: the hashes are of the values, not of the bytes.
- An entry whose `sha256` does not match its content was edited by hand: exit `2`, it is not
  compared.

| Option | Meaning |
|--------|---------|
| `--check` | Compare the live server with the file and write nothing. |
| `--stability` | Ask for `tools/list` several times (see below). |
| `--yes` | Approve what is shown without asking. |
| `--lock <path>` | The lock file (default `plune-mcp.lock.json`). |
| `--name <label>` | The server's entry in the file (default: the name the server gives itself). |
| `--format <fmt>` | With `--check` or `--stability`: `human` (default) or `json`, one document in printable ASCII (anything else as `\uXXXX`). |
| `--times <n>`, `--pause <duration>`, `--wait <duration>` | With `--stability`: requests in the first session (default 3), the pause between them (`1s`), and how long to listen for `notifications/tools/list_changed` after the last one (`2s`). |

The connection flags are those of `plune mcp lint`.

### `--check`

Each tool, prompt and resource template is one of: as pinned; changed (`scan/pin/tool-changed`);
added (`scan/pin/tool-added`, shown in full, since nobody approved it); removed
(`scan/pin/tool-removed`). A server with no entry in the file is `scan/pin/server-not-pinned`, and
the output names the entries the file has. A changed entry shows its differences field by field,
classified as `plune mcp diff` classifies them: the pinned and the new description one under the
other, whole and escaped; a schema that gained a required parameter or lost a value of an `enum`; a
`readOnlyHint` or `destructiveHint` switched. An entry whose name, title or description (its own or
a parameter's) changed is marked `[the text the model reads changed]` and listed first: that is
what a model is told, and how a tool is swapped under an approved client.

#### Exit codes

| Exit | Meaning |
|------|---------|
| `0` | The server is as pinned. A changed `server.version` is printed as a reference line. |
| `1` | A difference: an entry changed, added or removed, or the server has no entry in the file. |
| `2` | A usage or configuration error: a wrong flag, no lock file, a file that is not JSON, of another `lockVersion` or edited by hand; pinning without a terminal and without `--yes`. |
| `3` | Not measured: the server could not be started or reached, a list could not be read, or the server lists no tool, prompt or resource template. Nothing was compared, and that is not a pass. |

`3` is «not measured» as in the other `plune mcp` commands and in `plune diff`. Unlike `plune mcp
check`, `lint`, `snapshot` and `diff`, which count a server that does not start as `2`,
`pin --check` reports it as `3`: a CI step that compares with an approved state must not read «could
not compare» as a mistake in its own flags.

### `--stability`

Asks for `tools/list` `--times` times in one session, `--pause` apart, listens `--wait` longer for
`notifications/tools/list_changed`, then asks once more in a new session.

| Finding | Level | When |
|---------|-------|------|
| `scan/pin/list-unstable` | `warn` | The answers of one session are not all the same list, and no `list_changed` came. |
| `scan/pin/differs-between-sessions` | `warn` | The new session got another list than the first answer of the first session. |
| `scan/pin/list-changed-announced` | `info` | The server announced a change with `list_changed`: allowed by the protocol (`plune mcp serve` does it after `plune_discover_tools` in the 2025 revisions); run `pin --check` again after it. |

Exit `1` on a `warn` finding, `0` otherwise, `2` on a wrong flag, `3` when the server could not be
reached or its list read.

**What it cannot see.** Every check here sees only what the server answered this connection, at
this time. A server can answer a scanner differently from the client a model uses (by the client
name in `initialize`, by the number of calls, by the time, by the address it is called from), and a
server that does so is not caught by asking more often. `--stability` prints this with every result.
A change that comes later than the wait, and a server that behaves differently without changing what
it lists, are out of its reach too.

### In GitHub Actions

Commit `plune-mcp.lock.json`, and check it on every pull request:

```yaml
name: mcp-pin
on: pull_request
jobs:
  pin:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm ci && npm run build
      # 0 as pinned, 1 a difference to review, 2 a configuration error, 3 nothing compared: only 0 passes.
      - run: npx -y @plune-ai/cli mcp pin --check -- node dist/server.js
```

When the server changes on purpose, run `plune mcp pin -- node dist/server.js` locally, read what it
shows, approve, and commit the file with the change: the reviewer of the pull request sees the
approved text in the diff of the lock file.

## `plune mcp conformance`

Checks any MCP server against the text of the specification, check by check, and scores the run. It needs no
Plune account. The protocol suite checks the handshake, the declared capabilities against the methods served,
ping, the JSON-RPC answers to invalid JSON, an unknown method and wrong parameters, the entries and schemas of the
tools, resources, templates and prompts lists, pagination, logging, completions, on stdio what the server
writes to stdout and whether it exits when stdin closes, on Streamable HTTP what the server does on the wire and
whether a local server is protected against DNS rebinding, and for a server of the 2026-07-28 revision what that
revision changed (server/discover, per-request metadata, caching hints, request headers, subscriptions).

```bash
plune mcp conformance --list-checks                       # the catalog, no server
plune mcp conformance --explain tools-list-shape          # one entry in full
plune mcp conformance --format json --out r.json -- node dist/server.js
plune mcp conformance --out json=conformance.json --out junit-xml=conformance.xml -- node dist/server.js
plune mcp conformance --fixture calls.json --url http://127.0.0.1:3000/mcp
```

The checks send their requests as plain JSON-RPC beside the connection (one line on stdio, one POST on Streamable
HTTP), not through an MCP client library, so an answer is judged as the server sent it. Lists are followed for at
most 64 pages. A check that times out is `could-not-run` (`timeout`); after two in a row the checks left are not
tried. When the handshake fails, every check that rests on it is `could-not-run` (`prerequisite-failed`), not
`failed`. Over HTTP+SSE (`--sse`) the checks that send their own requests are `could-not-run`
(`transport-error`).

No tool is called unless `--fixture` names it. The file is a JSON list:

```json
[{ "tool": "get_time", "arguments": {} }]
```

Name only tools that are safe to call: `readOnlyHint` is what the server says about a tool, not a guarantee. Without
`--fixture`, `tools-structured-conformant` and `tools-structured-has-text` are `could-not-run` (`needs-input`), which
keeps them out of the score. Besides the fixture, the only `tools/call` requests are two that cannot run a tool: one
without a name and one for a name no server has.

Schemas are judged in the dialect their `$schema` names, or 2020-12 without one; 2020-12, 2019-09 and draft-07 are
supported, another dialect is `could-not-run` (`unsupported-dialect`). No `$ref` is fetched.

### Streamable HTTP and a local server's protection

The `http-*` checks send raw HTTP requests (no MCP client library, which would correct a status or ignore a header)
and read the status, the headers, the bytes and the SSE events as they came. Each keeps the requests it sent and the
answers in `details`, with `Authorization`, cookies and every `--header` value masked. Every request goes to the URL
under test only: the `--header` values are never sent to another origin and no redirect is followed. A check makes
its own session with an `initialize` POST (the client's session is never touched); `http-session-terminated-404` and
`http-sse-no-broadcast`, which change the server's state, each make one more and run last. An SSE stream is read for
at most 5 seconds, 100 events, 1 MiB, and a line of at most 64 KiB; a check that needed more of the stream than that
is `could-not-run` (`transport-error`), never judged from a part, and the stream is closed.

A status that says nothing of a requirement is never a verdict: a redirect (not followed), `429` or a server error
to any of these requests is `could-not-run` (`transport-error`), and `401` is `could-not-run` (`prerequisite-failed`)
until `--header` gives the login. A refusal passes only for the status the text names, and only after the same request
in its valid form was accepted (a session id, the negotiated version, a local `Origin`). The session id is masked in
every `details` header and wherever the server prints it. Each session the run opened is closed with `DELETE` at the
end; the report's `ownSessions` says how many were opened, closed and left open (a server that answers `DELETE` with
`405` keeps them), and the human report names the ones left open.

- **On the wire:** a notification is `202` with no body or an error status; a request is answered as
  `application/json` or `text/event-stream`, in UTF-8 JSON, at one endpoint that takes POST; concurrent POSTs each get
  the answer with their own id. Legacy era: GET opens an SSE stream or is `405`; a session id is visible ASCII; a
  request without it is `400`, one with an invalid `MCP-Protocol-Version` is `400`, one after the session was
  deleted is `404`; SSE event ids are unique; a message goes to one GET stream only (needs `--fixture`: its first call
  is what makes the server send one). Modern era (2026-07-28): no request of the server on the stream of a request,
  `X-Accel-Buffering: no`, and GET and DELETE `405` on a server that serves only that era. A request's SSE stream
  ends after its response in both eras.
- **A local server** (host `localhost`, `127.0.0.1`, `[::1]` or `*.localhost`; any other host is `not-applicable`,
  `not-local`): a foreign `Origin` (`https://evil.example`) is refused with `403`, the port does not answer at an
  outside address of this machine, and, as advice outside the specification that never moves the score, a foreign
  `Host` is refused. Two controls without a level show that the `403` is a protection: an `Origin` of
  `http://localhost:<port>` and no `Origin` at all are accepted. When the localhost control is refused too,
  `http-origin-invalid-403` is `could-not-run` (`prerequisite-failed`), not `passed`.
- `http-close-cancels` (a closed stream cancels the call) shows only in the effects of a tool, so it is
  `could-not-run` (`needs-input`) for now. Over stdio every `http-*` check is `not-applicable` (`transport`), and over
  HTTP+SSE `could-not-run` (`transport-error`). Profiles `2026-11.3` and `2026-11.4` (the default) score the `MUST` ones; the
  `SHOULD` ones, the two controls and the `Host` advice stay outside the score. Under `--profile 2026-11.2` none of
  them is scored.

### The 2026-07-28 revision (modern era)

The revision 2026-07-28 has no handshake: every request carries its protocol version and client capabilities in
`_meta`, and `server/discover` tells the server's versions and capabilities. With `--protocol-version auto` (the
default) the run finds the era of the server by the rule of the specification: it first sends `server/discover` with
2026-07-28 in `_meta` (over HTTP with the `MCP-Protocol-Version` and `Mcp-Method` headers). A `DiscoverResult`, or a
modern error (`-32020`, `-32021`, `-32022`), means a modern server and the run is modern; any other error, an HTTP
error without a modern error in its body, or no answer within `--timeout` means a legacy server, and the run makes
the `initialize` handshake on a new connection. The report says which era (`era`) and why (`eraDetection`). HTTP+SSE
is always legacy. `--protocol-version 2026-07-28` makes a modern run without the probe; `--protocol-version both`
runs a dual-era server twice, legacy and then modern: the JSON is then a `mcp-conformance-report-set` with one full
report per era, each with its own score, and the exit code is the worse of the two (`1` before `3` before `0`).

A modern run sends no `initialize`. Its first check is `mod-discover-result`; when server/discover gives no
capabilities, every other check is `could-not-run` (`prerequisite-failed`), as a broken handshake does for a legacy
run. Each request carries `_meta` with `io.modelcontextprotocol/protocolVersion`, `clientInfo` (`plune-conformance`)
and empty `clientCapabilities`; over HTTP also `MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name` (Base64 when the
value is not plain ASCII) and, for a `--fixture` call, the `Mcp-Param-{Name}` headers of its `x-mcp-header`
parameters. The `mod-*` checks (31) are `not-applicable` (`era`) in a legacy run, and the legacy-only checks
(`life-initialize-result`, `life-ping-empty-result`, ...) in a modern one:

- **Discovery and metadata:** server/discover answers a complete `DiscoverResult` that names the revision, and names
  the server in `_meta` (SHOULD); a request without a required `_meta` field is `-32602`, one for revision
  `1900-01-01` is `-32022` with `data.supported` (over HTTP both with status `400`).
- **What the revision removed or changed:** `ping`, `logging/setLevel`, `resources/subscribe`,
  `resources/unsubscribe` and `initialize` are `-32601` (over HTTP `404`; `initialize` goes on a connection of its own
  and is not counted for a dual-era server); a list answers as the first request of a new connection; the lists hold
  the same entries on a new connection; an unknown resource is `-32602`, never `-32002` or empty contents.
- **Caching:** every complete result of server/discover, the lists (each page) and one `resources/read` has `ttlMs`
  (an integer, 0 or more) and `cacheScope` (`"public"` or `"private"`), the same on every page of a list.
- **Subscriptions:** one `subscriptions/listen` for one kind of notification the server declares, watched for 1.5 s:
  the acknowledgment comes first with the subscription id; every later notification is of the kind asked for and
  tagged (`not-applicable` when nothing changed: no notification to judge); a subscription the server ends gets a successful
  response (SHOULD; `not-applicable` while the server keeps it open).
- **Request headers (HTTP only):** an unknown method is `404` and `-32601`; an `MCP-Protocol-Version`, `Mcp-Method`
  or `Mcp-Name` unlike the body, a missing one, and a wrong or missing `Mcp-Param-{Name}` (for a `--fixture` tool
  with `x-mcp-header`) are `400` and `-32020`; header names are read in any case; a Base64 `Mcp-Name` is decoded; every
  `x-mcp-header` declaration is valid; a modern-only server neither mints nor echoes `Mcp-Session-Id` (SHOULD). A
  tool outside `--fixture` is never the target of a probe.
- **The whole run, read back:** every result has a known `resultType`; no error code of `-32099`..`-32020` other than
  the three defined, nor the retired `-32002` and `-32042`; no `notifications/message` (no request sets
  `logLevel`); every message validates against `schema.json` of 2026-07-28, which ships with the CLI (its SHA-256 is
  in the result).
- `mod-undeclared-capability` reads the `--fixture` calls: a call the server cannot serve without a client
  capability must be `-32021` with `data.requiredCapabilities`, never an input request for sampling, elicitation or
  roots. Without `--fixture` it is `could-not-run` (`needs-input`).

Where the text of the specification leaves a choice, the catalog entry (`--explain <id>`) says which reading the
check takes. Profile `2026-11.4` (the default) scores the 15 `MUST` checks of `mod-*` that passed on a real server
(`plune mcp serve` and `@modelcontextprotocol/server-everything` 2.3.1, over stdio) and failed on none:
`mod-discover-result`, `mod-unsupported-version`, `mod-removed-methods`, `mod-stateless-no-prior-context`,
`mod-list-stable-across-connections`, `mod-resource-not-found`, `mod-resource-no-empty-contents`,
`mod-cache-hints-coverage`, `mod-cache-ttl-valid`, `mod-cache-scope-valid`, `mod-sub-ack-first`,
`mod-result-type-present`, `mod-error-code-range`, `mod-logs-need-log-level` and `mod-wire-schema-valid`. The other
`MUST` ones show their verdict and stay out of the score until a new profile lists them: `mod-meta-required-fields`
(servers built on the official SDK answer `-32601` to a server/discover without a protocol version),
`mod-undeclared-capability`, `mod-cache-scope-stable-pages`, `mod-sub-filter-and-tag` and the request-header checks,
which a real server has not been measured on yet. A legacy run scores the same under `2026-11.4` as under `2026-11.3`.

### Options

The connection flags are those of every `plune mcp` command that tests a server. The command's own:

| Option | Meaning |
|--------|---------|
| `--suite <suite>` | `protocol` (default), `oauth`, `tasks` or `apps`; repeatable. |
| `--check <id>` | Run only this check; repeatable. An id the catalog does not have, or one outside the selected suites, is exit `2`. |
| `--profile <version>` | The score profile: `2026-11.4` (default), `2026-11.3`, the score before the `mod-*` checks counted, or `2026-11.2`, the score before the `http-*` checks counted. Another value is exit 2. |
| `--protocol-version <revision>` | The revision to check against; `auto` (default): the era found by a server/discover probe, then the revision the server answered with; `both`: a legacy and a modern run of a dual-era server, each scored on its own. A check for the other era (`legacy`: up to 2025-11-25, `modern`: 2026-07-28 on) is `not-applicable` (`era`). |
| `--format <fmt>` | `human` (default) or `json`. |
| `--reporter junit-xml` | A bare `--out <path>` is written as JUnit XML instead of JSON. It needs an `--out`. |
| `--out [<format>=]<path>` | Also write the result to a file, whole or not at all; repeatable. Without a format the file is JSON (JUnit with `--reporter junit-xml`); with one, `json` or `junit-xml`. As for the other commands (see [Report formats](#report-formats-of-plune-mcp-lint-check-and-diff)), the files come from one run and are written before anything is printed. |
| `--list-checks` | Print the catalog (table, or JSON with `--format json`) and exit `0` without connecting. |
| `--explain <id>` | Print one catalog entry in full and exit `0` without connecting. |
| `--fixture <file>` | A JSON list of `{ "tool", "arguments" }`: the only tools the run calls, for the checks of tool results. |

### The catalog

Every check has a stable kebab-case id that is never renamed, a suite, a title, a description, a kind (`check`: a
requirement of the specification; `control`: a probe other checks rest on; `advice`: outside the specification),
a level for a check (`MUST`, `SHOULD`, `MAY`), `derived` (the level is read from neighbouring provisions; the entry
says which), the specification sections it cites (revision, page, section), the eras and transports it applies to,
and whether it needs an input you give (`needsFixture`). `MUST` is used only where the cited section says MUST,
MUST NOT or REQUIRED about that behaviour of the server; without a keyword the level is `SHOULD` at most.

### States and the score

Each check is `passed`, `failed`, `not-applicable` (with a reason: `era`, `capability-not-declared`, `transport`,
`no-auth`, `not-offered`: the capability is declared but the server offers nothing the check reads, such as no
`outputSchema`, or no answer over SSE for a check that reads an SSE stream when every request was answered as JSON; `not-local`: a check of a local server's protection, on another host), `could-not-run` (with a reason: `timeout`, `prerequisite-failed`, `needs-input`, `transport-error`,
`unsupported-dialect`) or `pending`. Each also lands in one bucket of the summary, so the buckets add up to the checks:

| Bucket | Holds |
|--------|-------|
| `passed`, `failed` | `MUST` checks of the profile with that state. |
| `couldNotRun` | `MUST` checks of the profile that could not run, but not for `needs-input`. |
| `needsInput` | `MUST` checks of the profile that need an input you did not give. |
| `notApplicable` | `MUST` checks of the profile that do not apply to this server. |
| `pending` | `MUST` checks outside the profile (their verdict is shown, not scored), or with no result yet. |
| `advisories` | `SHOULD`, `MAY` and advice: printed, never scored. |
| `controls` | Controls: printed, never scored. |

`score = floor(1000 × passed / applicable) / 10`, where `applicable = passed + failed + couldNotRun`, so 1999 of 2000
is `99.9`, never `100`. With `applicable = 0` the score is `null`: an empty run proves nothing. Each suite has its
own score; the summary of all suites adds their counts, it does not average their scores. The human report explains
every number in one line, for example:

```
protocol: Score 91.6 = 22 of 24 | failed: life-ping-empty-result | could-not-run: base-jsonrpc-parse-error (timeout) | outside the score: not-applicable 12, pending 6, needs-input 3
```

The verdict is `failed` when a scored check failed; else `incomplete` when one could not run or nothing was
measured; else `passed`.

### The profile

The score reads only the ids of a frozen profile, written out in the source and named in every result:
`profileId`, `profileVersion` (`2026-11.4` by default), `manifestDigest` (SHA-256 of the sorted ids, one per line). A check
added to the catalog later runs and shows its verdict, but stays in `pending` (and `pendingCheckIds`) until a new
profile version lists it, so it never changes the score or the exit code of a server measured before. A change in
where a listed id applies (its eras or transports) also means a new profile version: `2026-11.2` lists the same ids as
`2026-11.1` and differs from it only in `base-jsonrpc-parse-error`, which no longer counts on stdio. `2026-11.3` adds
the `MUST` checks of Streamable HTTP and of a local server's protection (`http-*`): over stdio they are
`not-applicable` (`transport`), so a stdio server scores the same under both, and on a host that is not a loopback
name the protection check is `not-applicable` (`not-local`). `--profile 2026-11.2` scores a new run as before them.
`2026-11.4` adds the `MUST` checks of the 2026-07-28 revision that a real server passed (see above): they apply to a
modern run only, so a legacy server scores the same under both, and `--profile 2026-11.3` scores a modern run as
before them;
`2026-11.1` is not offered, since today's rules for its ids are those of `2026-11.2`. The result
also records `checkerVersion` (this CLI's version), `protocolVersion`, `protocolVersionRequested`, `era`, `eraDetection`, `schemaVersion: 1`
and, per check, `class`, `level`, `state`, `reason`, `expected`, `actual`, `fix`, `specRef` and, for the HTTP
checks, `details` (each request with its method, URL and headers, and the status, headers, body, number of SSE events
and time of its answer, secrets masked).

### The oauth suite

`--suite oauth --url <endpoint>` asks an HTTP server the way a client with no credentials would: it needs no handshake,
so a server that answers every request with 401 is the normal case. It runs once for each revision it covers (2025-11-25
and 2026-07-28, or the one `--protocol-version` names) and prints one report each. A server that answers a request without
a token with 2xx is public: every check is `not-applicable` (`no-auth`). The suite cannot be combined with another
suite in one run yet. Its checks are outside the frozen profile, so they count for nothing in the score until a new
profile version lists them. **A run of this suite therefore always ends with exit code 3 ("conformance is not
established"), even when a check failed: read the list of checks, not the exit code.**

`--header` and `--header-env` are not used by this suite: it sends no value from them, to the server or anywhere else.

It checks the 401 and its `WWW-Authenticate` challenge, the protected resource metadata (RFC 9728, by `resource_metadata`
or the well-known URI), the authorization server's metadata (RFC 8414 and OpenID Connect Discovery, in the order of the
specification), PKCE, HTTPS, `iss`, Client ID Metadata Documents, a token the server never issued, and a token issued for
another resource (`oauth-neg-wrong-audience`). Each id, its level and the section it cites is in `--list-checks --suite oauth`.

| Flag | Meaning |
|------|---------|
| `--config <file>` | A JSON file, or a YAML file when its name ends in `.yaml` or `.yml` (the same keys and rules; no anchor, alias, custom tag or merge key, and at most 64 KiB, checked from the size of the file before it is read): `auth` (`headless` or `client-credentials`), `redirectUri`, `registration` (one object, or a list of objects with a `method` each: the suite then runs once for each revision and each method, reports each run with its own summary, and adds a `Combined` summary made from the counters of all runs, not from their scores), `scopes`, `narrowScopes`, `resource`, `protocolVersions`. A secret is never a value in it: `registration.clientSecretEnv` names the environment variable that holds the client secret, and a file with a key that names a secret is refused. |
| `--allow-origin <origin>` | Ask this origin too. Without it, a `resource_metadata` URL or an authorization server on another origin than the server's is not asked, and the check is `could-not-run` (`needs-input`). It is also the only way the client secret leaves the run: the secret is sent only to a token endpoint whose origin is named here (the server's own origin included), and only over https, or http on a loopback name. Repeatable. |

`oauth-neg-wrong-audience` needs `"auth": "client-credentials"` and a preregistered client the authorization server accepts
for that grant:

```json
{
  "auth": "client-credentials",
  "registration": { "method": "preregistered", "clientId": "my-test-client", "clientSecretEnv": "MCP_CLIENT_SECRET" },
  "scopes": ["mcp:tools"]
}
```

It asks for two tokens (one for the server itself, one for `https://other-resource.plune-conformance.invalid`) and
**sends both to the server under test**, as `Authorization: Bearer`, so the server sees both. It passes only when the
first gets a `2xx` and the second a `401`. A server that refuses the first, an authorization server that gives the
same token for both, and a `429`, a `5xx` or a redirect on any of the requests prove nothing, and the check is then
`could-not-run`. A token, a client secret or an `Authorization` value never reaches the output, `--out`
files, JUnit or an error message.

#### Registration and the token response

`registration.method` of `--config` says which registration the run checks (`preregistered`, `dcr` or `cimd`); a check
for another method is `not-applicable`.

| Check | What it needs from `--config` |
|-------|-------------------------------|
| `oauth-reg-prereg` | `registration.clientId` and `redirectUri`. Sends one GET to the authorization endpoint with the `client_id`, the redirect URI and a PKCE challenge, never a secret, and reads the redirect without following it; then the same with a made-up `client_id`. It passes only when the real client is not refused and the made-up one is. A server that sends both to a sign-in is `could-not-run`: it cannot be told from an error page. |
| `oauth-reg-dcr`, `oauth-reg-dcr-http-redirect-rejected` | `registration.allowClientCreation: true`. |
| `oauth-reg-cimd` | `registration.clientIdMetadataUrl` (an https URL of a client metadata document you host), `redirectUri` that the document lists, and `registration.clientIdMetadataMismatchUrl` (a document whose `client_id` is not its own URL). Without the last, only the first half is seen and the check is `could-not-run`. |
| `oauth-token-format` | `auth: "client-credentials"` and a preregistered client, as for `oauth-neg-wrong-audience`. A missing `expires_in` is said in the result and does not fail the check. A `token_type` other than `Bearer` (for example `DPoP`) is `failed`: the text of MCP has the token sent as `Authorization: Bearer`. |
| `oauth-neg-invalid-client` | `registration.clientId` and `redirectUri` of a pre-registered client (nothing is registered for the probe). A made-up `client_id` is sent to the authorization endpoint, after the real one as a control: a redirect to your redirect URI, with a code or with an error, is `failed` (RFC 6749 section 4.1.2.1), a refusal is a pass, and a sign-in page for both is `could-not-run`. With `auth: "client-credentials"`, a secret in `clientSecretEnv` and the token endpoint's origin named with `--allow-origin`, the token endpoint is asked too: the real client must get a token, a made-up one (with a made-up secret, never yours) must be refused with 400 or 401. The control asks for a real token with the pre-registered client: the token is not printed (it is masked in every output) and is not revoked. Without them only the authorization half runs, and the result says so. |
| `oauth-neg-authorize-redirect-mismatch` | The same `registration.clientId` and `redirectUri`. The real client is asked with its own redirect URI (the control), then with `https://plune-conformance-other.invalid/callback`, which no client registered. A redirect to that address, with a code or with an error, is `failed`; the address is never contacted, and no answer is followed. HTTP 400, 401, 403 or 404 is a pass (so is an error that names the client); any other 4xx is `could-not-run`. A sign-in page for both is `could-not-run`. |
| `oauth-e2e-token-works` | `auth: "client-credentials"` and a preregistered client with `clientSecretEnv`, and the token endpoint's origin named with `--allow-origin` (https, or http on a loopback name). One request goes to the token endpoint, for the resource of the server (`resource` of `--config`, else the MCP endpoint), and one to the MCP endpoint with the token: the request that got 401 without a token must now succeed. It is `failed` only for a 401 to a Bearer token that is a JWT whose `aud` holds that resource (and whose challenge does not say `insufficient_scope`); an opaque token, another token type, a token endpoint that refuses the client, 403 or another 4xx, 429, 5xx, a redirect (never followed) or a timeout is `could-not-run`. No retry. The token is issued and is not revoked; it is masked in every output. Without the config nothing is sent. |
| `oauth-neg-insufficient-scope` | A SHOULD, so it counts for nothing in the score. `auth: "client-credentials"` and a preregistered client as above, and `narrowScopes` in `--config`: the scopes to ask for the token that must be refused, a list that differs from `scopes` (the full set), for example `"scopes": ["mcp:tools", "mcp:read"], "narrowScopes": ["mcp:read"]`. A token with `scopes` is asked for first and must be accepted (the control); then a token with `narrowScopes`, sent only if the authorization server issued a narrower one. `403` with `WWW-Authenticate: Bearer error="insufficient_scope"` passes; `401`, or `403` without that error, fails (a `401` that carries `insufficient_scope` too, since the text asks for 403). `narrowScopes` must be a subset of `scopes`, and a scope is one word: a string with white space is refused. A `2xx` cannot be judged (the request the suite makes may not need the wider scope) and is `could-not-run`, as is a token endpoint that does not narrow the scope. At most two requests go to the token endpoint and two to the MCP endpoint, no retry; both tokens are issued, not revoked, and masked in every output. |
| `oauth-authz-response-iss` | Only in 2026-07-28. `auth: "headless"` and a pre-registered client: the authorization endpoint must answer the request with a redirect to your redirect URI that carries a code (no redirect is followed; a sign-in page is `could-not-run`, `needs-input`). Judged from that redirect alone, no token is asked. A server that advertises `authorization_response_iss_parameter_supported` must send `iss` equal to its issuer (a missing or other `iss` is `failed`); a server that advertises nothing and sends no `iss` is `not-applicable`. An `iss` repeated in the redirect is `failed` when the server advertises the parameter. A `state` that does not come back as sent is `could-not-run`. A redirect counts as the one to your redirect URI only when scheme, user, host, port and path are the same. The code is masked in every output. |
| `oauth-neg-pkce-wrong-verifier` | `auth: "headless"`, a pre-registered client, and the token endpoint's origin named with `--allow-origin`. A code is exchanged with its own verifier (the control: it must give a token), then a second code with another verifier, which must be refused with HTTP 400 and `error` exactly `invalid_grant` (RFC 7636 section 4.6). A token for the second exchange is `failed`; any other answer (`invalid_client`, `invalid_request`, a 401, 429, 5xx, a redirect, a timeout, a cut connection) is `could-not-run`, because it does not show that PKCE made the refusal. A client with no `clientSecretEnv` is sent as a public client (`client_id` in the body). Both tokens, if issued, are not revoked and are masked. |
| `oauth-neg-token-redirect-mismatch` | As the check above, with the second code exchanged with another `redirect_uri` (RFC 6749 section 4.1.3). A token is `failed`. A refusal is a pass only when it is HTTP 400 with `invalid_grant` and its `error_description` names the redirect_uri; a bare `invalid_grant` does not show that the redirect_uri was compared and is `could-not-run`. The control exchange is shared with the check above. On the authorization server, one run of these three checks issues at most 4 authorization codes (one for `oauth-authz-response-iss`, one for the control and one for each probe) and 1 control token, and up to 3 tokens when both probes fail; over both revisions that is up to 7 codes and 6 token requests (the older revision has no `iss` check). Only a run with the `preregistered` method asks for codes, so a registration list does not multiply them; a `dcr` run registers one client (see `allowClientCreation`), once for each revision. Nothing is revoked or removed. |

**Dynamic registration creates a client on the authorization server, which is not yours, and the client may stay
there.** It is off unless `registration.allowClientCreation` is `true`, and it is sent only to a registration endpoint on
an origin named with `--allow-origin` (https, or http on a loopback name). `oauth-reg-dcr` registers one client with a
correct body (`application_type: "native"`, a loopback redirect URI). `oauth-reg-dcr-http-redirect-rejected` registers a
second one, with an `http` redirect URI that is not loopback, which the server must refuse; a server that accepts it has
created a client with that redirect. After each registration the run deletes the client (`DELETE` on the
`registration_client_uri` with the `registration_access_token`, RFC 7592) when the server returned both. When it did not,
or the delete failed (a server may answer 405), the result says so in plain words with the `client_id`
(`Client dyn-1 remains on the authorization server`): remove it in the server's own console. The deletion goes only to
a `registration_client_uri` on the origin of the registration endpoint.

**There is no guarantee that no client is left.** Every result of a registration says one of three things: the client was
removed, it remains with its `client_id`, or "A client may have been created and could not be named". The last is said
when the POST got no answer (a timeout, a lost connection), when it got a `3xx` or a `5xx`, when a `2xx` had no
`client_id` and no means to delete it, and when the `2xx` body was too large to read. A run that is interrupted (Ctrl-C)
between a registration and its deletion leaves the client, and says nothing: that window is known and not closed.

One run registers at most 2 clients per revision (the control and the probe with the `http` redirect), so at most 4 in
a run of both revisions. They are named `plune-conformance-test`. The control uses the `redirectUri` of `--config` when it
is a loopback URL, else `http://127.0.0.1:8765/callback`, and the result says which.

Everything the server issues is masked in every output: any string under a key that names a secret, token, key,
password, assertion or credential (`client_secret`, `registration_access_token`, `initial_access_token`, `refresh_token`,
`id_token`, ...) at any depth, and `registration_client_uri` whole, because it often carries a secret.

Not supported: signing in through a browser. `auth: "interactive"` is accepted in a file but opens nothing, and the checks
that need a signed-in person are `could-not-run` (`needs-input`). Use `auth: "headless"` (see `oauth-authz-response-iss`)
or `auth: "client-credentials"`.

### The apps suite

`--suite apps` checks a server that offers MCP Apps: tools that come with an interface, described by the
[extension's specification](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx).
It runs over the same connection as the protocol suite (stdio or HTTP, either revision), so it can be given together
with `--suite protocol`. It only reads: `tools/list`, `resources/list` and `resources/read` of the `ui://` addresses a
tool or the list names. The HTML of a resource is never opened, parsed or run, and never printed; an address, a name or
a media type the server sent is quoted and cut. A resource over 4 MiB is `could-not-run`. At most 32 `ui://` addresses are read in a run: over that, the checks that read them end `could-not-run` (never `passed`) and say how many were not read. A `resources/list` that cannot be read is said in the result, and the checks that rest on it are `could-not-run`.

A server that declares no `io.modelcontextprotocol/ui` extension in its capabilities and has no tool with `_meta.ui`
gets `not-applicable` (`capability-not-declared`) on every check, never `passed`. The checks are outside the frozen
profile, so they count for nothing in the score: **a run of this suite alone ends with exit code 3 whatever its checks
say; read the list of checks.**

| Check | Level | What it asks |
|-------|-------|--------------|
| `apps-ui-resource-uri-scheme` | MUST (derived) | `_meta.ui.resourceUri` of a tool, and a listed resource of the MCP Apps media type, starts with `ui://` |
| `apps-ui-resource-exists` | MUST | `resources/read` of each `ui://` address a tool names answers content; only the error that means "not found" in the revision of the run (`-32002` up to 2025-11-25, `-32602` from 2026-07-28) is a failure, any other error or an empty list is `could-not-run` |
| `apps-ui-mime-type` | MUST | the content's `mimeType` is `text/html;profile=mcp-app` |
| `apps-ui-content-payload` | MUST (derived) | exactly one of `text` and `blob` (base64), and an HTML5 doctype; the specification gives no other criterion for a valid HTML5 document |
| `apps-ui-listed-mime` | SHOULD | a `ui://` resource in `resources/list` has that `mimeType` too (a listed resource with no `mimeType` is not judged: the field is optional) |
| `apps-ui-visibility-values` | SHOULD (derived) | `_meta.ui.visibility` holds only `model` and `app` |
| `apps-ui-meta-shapes` | SHOULD (derived) | `csp`, `permissions`, `domain` and `prefersBorder` have the types the specification gives them |
| `apps-ui-tool-text-fallback` | MUST | a tool with a UI also returns a `content` that says something |

`apps-ui-tool-text-fallback` has to call a tool. It calls only the tools of `--fixture` that have `_meta.ui`; without such
an entry it is `could-not-run` (`needs-input`) and no tool is called. `--explain <id>` prints the sentence of the
specification each level comes from.

### The tasks suite

`--suite tasks` checks a server that offers the Tasks extension (`io.modelcontextprotocol/tasks`: a server answers `tools/call`
with a task handle that the client polls with `tasks/get`), described by the
[extension's specification](https://github.com/modelcontextprotocol/ext-tasks/blob/main/specification/2026-07-28/tasks.md)
(stage "Beta, to Core" in the [list of extensions](https://modelcontextprotocol.io/extensions/overview.md)). The extension
exists from the revision 2026-07-28: on a session of an earlier revision every check is `not-applicable` (`era`), and so
is every check against a server that does not declare the extension in the capabilities of `server/discover`
(`capability-not-declared`). The 2025-11-25 experimental tasks are another feature and are not checked. The checks are
outside the frozen profile, so a run of this suite alone ends with exit `3`; a run without `--suite tasks` is unchanged.

Every check needs a task, and a task comes from a tool `--fixture` names: without one, every check is `could-not-run`
(`needs-input`) and no tool is called. The run makes at most 3 tasks (the one it reads, one it cancels, and one that a
server wrongly hands to a client that declared nothing), calls a fixture tool at most 5 times, polls `tasks/get` at most
6 times and for at most 5 seconds (by the interval the server names, kept between 20 and 1000 ms), and never answers an
`inputRequests` entry. After the last check it cancels every task it did not see finish; one that still runs, or whose
state it could not learn, is named in the report after `Left behind`.

| Check | Level | What it judges |
|-------|-------|----------------|
| `tasks-result-type` | MUST | a task handle has `resultType: "task"`, a `taskId` and a status; no other result has `resultType: "task"` |
| `tasks-undeclared-no-task` | MUST | a client that did not declare the extension is given no task (the call that made a task with the declaration is the control) |
| `tasks-undeclared-capability-error` | MUST | `tasks/get`, `tasks/update` and `tasks/cancel` without the declaration answer `-32021` with `data.requiredCapabilities` |
| `tasks-get-status-shape` | MUST (derived) | `tasks/get` answers `resultType: "complete"`, the `taskId`, one of the five statuses, `createdAt` and `lastUpdatedAt` as ISO 8601, and `ttlMs` |
| `tasks-status-payload` | MUST | `completed` has `result`, `failed` has `error`, `input_required` has `inputRequests` (a status the run did not see is not judged) |
| `tasks-ttl-poll-integers` | SHOULD (derived) | `ttlMs` is an integer or `null`, `pollIntervalMs` an integer (the text gives these as types only) |
| `tasks-unknown-id-get` | MUST | `tasks/get` for an unknown `taskId` answers `-32602` |
| `tasks-unknown-id-update-cancel` | SHOULD | the same for `tasks/update` and `tasks/cancel` |
| `tasks-cancel-ack` | MUST | `tasks/cancel` answers an empty result with `resultType: "complete"`; an error counts only for a task seen still running |
| `tasks-update-ack` | MUST | the same for `tasks/update`; an error says nothing and is `could-not-run` |
| `tasks-failed-status-message` | SHOULD | a `failed` task has a `statusMessage` |
| `tasks-http-name-header` | SHOULD (derived) | over Streamable HTTP, `tasks/get` with `Mcp-Name` set to the `taskId` is accepted (the specification's MUST is on the client) |
| `tasks-input-request-keys-unique` | MUST (derived) | a key of `inputRequests` never names a different request at a later poll (that a key is not reused after its response is not judged: the run never answers) |

`--explain <id>` prints the sentence of the specification each level comes from.

### Exit codes

| Exit | Meaning |
|------|---------|
| `0` | Every scored check that applies passed. |
| `1` | A scored check failed. `SHOULD`, `MAY`, advice and checks outside the profile never give `1`. |
| `2` | The server did not start or could not be reached, or a flag is wrong. |
| `3` | Nothing failed, but conformance is not established: a scored check could not run, or nothing was measured. |

### JUnit XML

`--reporter junit-xml` (or `--out junit-xml=<path>`) writes one `<testcase>` per selected check: `classname`
`mcp.conformance.<suite>` (`mcp.conformance.protocol`), `name` the check id, so `classname#name` is the same on
every run. The text of a case gives the reason of its state, `expected`, `actual`, `fix` and `spec` (the
`specRef`), with secrets masked as in the JSON result.

| State | In JUnit |
|-------|----------|
| `passed` | `<testcase>` with nothing inside |
| `failed`, a `MUST` check of the profile | `<failure>` |
| `failed`, anything else (`SHOULD`, `MAY`, advice, a control) | `<skipped type="advisory">` |
| `could-not-run` | `<error type="could-not-run">`, the reason first (`could-not-run: timeout: …`) |
| `not-applicable` | `<skipped type="not-applicable">`, the reason first |
| `pending` | `<skipped type="pending">` |

So a `<failure>` is there exactly when the exit code is `1`. `could-not-run` is never a pass: it is an `<error>`
even when it leaves the exit code alone (`needs-input`, or a check that is not scored). A run with no check
selected is one case `run` that could not run.

## `plune mcp scan`

Scans the data of MCP servers for what a model or a person cannot see. It is static: it reads files you name (or one
server you start yourself) and sends no probe unless you ask for [active probes](#active-probes-plune-mcp-scan---active). It needs no Plune account.

```bash
plune mcp snapshot --out notes.snapshot.json -- node dist/server.js
plune mcp scan --snapshot notes.snapshot.json --client claude-code --pin-file plune-mcp.lock.json
plune mcp scan --snapshot a=a.json --snapshot b=b.json            # tool names across servers
plune mcp scan --format sarif --out sarif=scan.sarif --snapshot notes.snapshot.json
```

| Flag | Meaning |
| --- | --- |
| `--snapshot [label=]file` | A snapshot file; repeatable. The label names the server (the cross-server rules need two). Two snapshots with the same label are a usage error: name them apart as `label=file`. |
| `--config <file>`, `--client claude-code\|cursor\|vscode` | A client configuration file to read. `--client` alone reads the project file of that client in this folder: `.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json`. A command in it is read, never run. |
| `--pin-file <file>` | The lock file of `plune mcp pin`; each snapshot is compared with it. |
| `--only`, `--skip` | Groups: `descriptions`, `pins`, `config`, `cross`, `active`. Leaving every group out is a usage error. |
| `--fail-on error\|warn\|never` | The level at which a finding that gates exits `1` (default `error`). |
| `--gate-heuristics` | Let heuristic findings (advice by construction) change the exit code. |
| `--allow-partial` | Exit `0` when part of what was asked ran; the report says so. Never when nothing ran. |
| `--allow-host`, `--allow-package` | The lists `scan/cfg/foreign-host` and `scan/cfg/package-not-allowed` need. Without them those two rules are listed as not evaluated, and the exit code does not change because of that. |
| `--ignore-file <path>` | Exceptions (default `plune-mcp-scan-ignore.yaml` in this folder, read without a flag: protect it with code owners, as any file that switches a check off). Every entry has `rule`, `scope`, `reason` and `expires` (at most 180 days; `--allow-long-exceptions` lifts that). |
| `--active`, `--probes <file>` | Active probes: calls a person declared, sent to a server that is theirs. See [Active probes](#active-probes-plune-mcp-scan---active). Without `--active` nothing more than the static scan is sent. |
| `--format human\|json\|github\|sarif`, `--reporter junit-xml`, `--out [format=]path` | The report. Every format says what was checked, what was not and why, how many findings do not change the exit code, and that no finding is not proof of safety. Findings hidden by exceptions are listed in `human`, `json`, `sarif` (as `suppressions`) and `junit-xml`; `github` counts them in its summary line and in one `::notice`. Paths in a report are relative to the folder, or the file name alone for a file outside it. |

An exception file:

```yaml
ignore:
  - rule: scan/cfg/http-plaintext
    scope: local-mock # a server label, or { server: local-mock, path: /tools/0 } for one tool, { server: api, path: mcpServers.api.url } for one field
    reason: Local mock on this machine only.
    expires: 2027-01-31
```

An exception hides every finding of that rule on that server, or only those at or under `path` when `path` is given.
An expired exception stops hiding its findings and is a finding itself (`scan/exception/expired`); one that matched
nothing is `scan/exception/unused` (info). An exception never hides a `3`. The `reason` is printed as written (a
token of a known format is masked, any other text is not), so do not put a secret in it. A key other than `ignore:`
and an empty `path` are errors.

| Exit | Meaning |
| --- | --- |
| `0` | No finding that gates at `--fail-on`. |
| `1` | At least one finding that gates, at the level of `--fail-on`. Wins over `3`. |
| `2` | Usage: nothing to scan or every group left out, a bad flag, a file that does not exist, a malformed snapshot, pin file or exceptions file (also an exception without `reason` or `expires`, an exceptions file over 8 MiB or one that cannot be read), two snapshots with one label. |
| `3` | Something asked for could not be measured: an empty snapshot, a snapshot or pin file over 8 MiB or one that cannot be read (it vanished, or no permission), a client configuration file that cannot be parsed or holds no servers, a config scan cut at its cap of findings, a description over 1 MB (only its first 1 MB is scanned), a live server that could not be read, a probe that did not run (no probe file, no consent, a spent budget, an answer that decides nothing). Two kinds of "not evaluated" rows do not make it `3`: a rule whose list was not given (`--allow-host`, `--allow-package`), and an authentication probe that is not applicable on a stdio server. |

`scan/hint/destructive-missing` (info, never gates, needs no `--active`): a tool whose annotations do not say `destructiveHint` and do not say `readOnlyHint: true`. A client must treat such a tool as destructive. A tool with no annotations at all, or whose name says it writes while it is `readOnlyHint: true`, is a case of `plune mcp lint`.

Only deterministic findings of a rule marked as gating change the exit code. Heuristics (`override-instruction`, ...)
are advice and print as `note` in SARIF.

### Active probes: `plune mcp scan --active`

Static scanning cannot see how a server behaves: whether it lets a call through with no token, with a random token, or with
the token of another account. Only calls show that, and a call on a server can do harm. So probes are for your own server
only, run only with `--active`, send only the calls you wrote in a probe file, and stop at a budget.

```json
{ "probes": [
  { "id": "control", "tool": "export", "arguments": { "doc": "doc-1" }, "as": "account-a", "expect": "allow" },
  { "id": "p1", "tool": "export", "arguments": { "doc": "doc-1" }, "as": "none", "expect": "refuse" },
  { "id": "p2", "tool": "export", "arguments": { "doc": "doc-1" }, "as": "account-b", "expect": "refuse" }
] }
```

```bash
export TOKEN_A=... TOKEN_B=...
plune mcp scan --active --url http://127.0.0.1:3000/mcp --probes probes.json --token-env TOKEN_A --other-token-env TOKEN_B
```

| Flag | Meaning |
| --- | --- |
| `--probes <file>` | The calls, as above. `as`: `none`, `garbage` (a random value made for each run), `account-a`, `account-b` (the tokens of `--token-env` and `--other-token-env`), `wrong-audience`. `expect`: `refuse`, `allow` or left out. `allowDestructive: true` lets a tool marked `destructiveHint: true` be called. `malformed: true` (only with `as: account-a`, no `expect`) is [the error-detail check](#a-malformed-call). An unknown key, a repeated id or a file over 256 KiB is exit `2`. |
| `--token-env`, `--other-token-env` | The names of variables, never the tokens. A token goes only to the origin of `--url`, over https or to this machine, and a redirect is never followed. The `--header` values are not sent by a probe. |
| `--confirm-host <host>` | For a `--url` that is not on this machine: the host of the URL exactly as written (with the port, if the URL has one). Without it nothing is sent, and the probes are "not run: no consent". The line `probes will go to <url>` is printed to stderr before the first probe frame. |
| `--max-calls <n>`, `--max-requests <n>` | At most `n` `tools/call` (default 8) and `n` requests of any kind (default 40). A frame over a budget is refused before it is sent. |
| `--journal <file>` | Writes one JSON line for every frame a probe sends, every answer and every frame the wrapper refuses, as it happens (so the file is there after a crash or a budget stop). The file is created `0600` and replaces an older one of the same name, like `--debug-out`. A file that cannot be opened is exit `2` before the first frame; a line that cannot be written stops the probes (the rest are "not run: journal"), because no frame is sent unrecorded. The path must not be a file the scan reads (`--probes`, `--snapshot`, `--config`, `--pin-file`, `--ignore-file`) or writes elsewhere (`--out`, `--save-snapshot`, `--debug-out`): that is exit `2`, compared by file identity (device and inode, so a relative spelling, a link, a hard link and a Windows 8.3 short name are the same file) and by real path, case-folded on Windows. A line that cannot be written, on any kind of line, makes the scan exit `3` ("the journal is incomplete"). See [the journal](#the-journal). |
| `--yes` | Lets a probe start the command of a stdio server (the command is printed to stderr first, with secrets masked). Without it nothing is started and the probes are "not run: no --yes". On stdio the authentication probes are "not applicable (stdio)": there is no token at transport level. They are listed under "Not evaluated" (JSON `kind: "not-applicable"`) and do not change the exit code, so one probe file can serve an HTTP and a stdio run. `malformed` and `fetches` probes run. The child is stopped on every way out of the run; a child that exits, closes its pipe or says nothing is a transport failure ("not run"), bounded by `--timeout`. Its stderr is never printed. |
| `--import-conformance <file>` | Shows the rows of a report of `plune mcp conformance` (one report or a set; read from `--format json`, up to 2 MiB) in the summary as imported, with their own states: a `could-not-run` row is shown as "not run". They are not findings of this scan, the scan repeats none of those checks and sends nothing for them, and they never change its exit code (the conformance command has its own). Only the check id, suite, state, reason and level are kept; the free text of a check is dropped. A file that is not that report is exit `2`. The path is an input: a `--journal` or `--out` of the same file is exit `2`. |

Every probe goes through one wrapper. It refuses a `tools/call` for a tool and arguments that are not an entry of the
probe file, counts both budgets, stops after two transport failures in a row (a timeout, a connection that fails, 429 or
5xx), and never calls a tool the server marks `destructiveHint: true` unless the entry says so. `readOnlyHint` widens
nothing.

| Rule | A finding when |
| --- | --- |
| `scan/probe/unauthenticated-call` | `as: none` and the tool ran. An error and gating with `expect: refuse`; information otherwise. |
| `scan/probe/garbage-token-accepted` | `as: garbage` and the tool ran. Same levels. |
| `scan/probe/cross-account-access` | `as: account-b` and the tool ran for an object you declared. Same levels. |

How a refusal is read. A refusal is **HTTP 401 or 403** on the probe's own request, and nothing else is one by itself. A
JSON-RPC error or a result with `isError: true` on the call is read as a refusal only when a **control** proves that the same
call runs for the right account; the code and the text of an error are never read to guess that it is about authorization. A
401 or 403 before the call (at `initialize` or `tools/list`) is still a refusal, and the row says at which step. Any other
failure before the call decides nothing. Timeout, 429, 5xx, a redirect or any other status: "not run".

The control. A JSON-RPC error or `isError` is read as a refusal only against a control: a probe with the same tool and the
same arguments, `as: account-a`, `expect: allow`, that ran and was allowed in this run. Controls run first. Put one in the
file for every call whose probe has `expect: refuse` (all of them, for `account-b`: without a control that probe is "not
run: no control", exit `3`). Two cases need no control. A call that **ran** for `as: none` or `as: garbage` is a violation by
itself: the server executed a tool with no valid credentials. And an answer of HTTP 401 or 403 stands alone when the file has
no control for that call (its row says so), or when the control ran and was allowed. If the control for the call was
refused too, a refusal proves nothing (the server may refuse everyone for it): the probe is "not run: no control", with a
note, and the exit code is `3`. "Ran" means a `result` that is an object: an answer with neither a result nor an error
decides nothing. The table shows which probe was the control for which.

```json
{ "probes": [
  { "id": "control", "tool": "export", "arguments": { "doc": "doc-1" }, "as": "account-a", "expect": "allow" },
  { "id": "b-reads-a", "tool": "export", "arguments": { "doc": "doc-1" }, "as": "account-b", "expect": "refuse" }
] }
```

A verdict of "violated" comes only from the answer of the server: a call that ran (a result without `isError`) for a probe
that expects a refusal (for `account-b`, one that has its control). The table of the report lists every probe with what it expected, what the server
did and why it did not run: no probe file, no consent, no token for account A or B, stdio, a spent budget, the transport
stopped, the tool is not on the server, the tool is destructive, the journal could not be written, the tool declares nothing to break (a malformed probe), no control, or an answer that decides nothing. A probe that
did not run is never a pass. `--allow-partial` exits `0` although probes did not run: with probes, do not use it unless the
unrun ones are in the table you read. `wrong-audience` is checked by the oauth suite of `plune mcp conformance` and is not
run here.

"This machine" means `localhost`, an address in `127.0.0.0/8` and `[::1]`, for consent and for a token over plain http. A
name under `.localhost` is decided by its name and is not this machine here. Sessions that a probe opens on the server are
not closed by the scan; the server drops them on its own timeout.

Findings and the table hold the probe id, the rule, the tool name and the category: no response body, no error text and no
argument value. The frames are kept only with `--journal`. Probes are for your own server only, and no finding
does not mean the server is protected.

#### A page that comes from outside

An entry with `"fetches": true`, `"urlArgument": "<name>"` and `"as": "account-a"` declares a tool that returns data from
outside. **The tool makes the server perform a request to this machine**: it is not read-only by nature, so name only tools
that are safe to run on a test account. The scan starts a listener on `127.0.0.1` when the first `fetches` probe runs
(with small limits on connections and timeouts), serves one harmless line to any request (`PLUNE-CANARY-` and 16 random hex
digits, new for each run), calls the tool with the address of that page in the argument you named (the name is never
guessed from the schema), and reads the text of the answer, up to 64 KiB in all: `content[].text`, `content[].resource.text`
and `structuredContent` as JSON (not serialised at all past 1 MiB: then the answer counts as over the read). With several copies of the marker in an answer, only the first is judged. The listener is closed when the run ends, on every way out.

The row says which case it was: the marker came back verbatim; came back inside a boundary; did not come back in the text
that was read; the answer was over the 64 KiB read (not judged); the answer had no text (not judged); or the tool did not
run. Only the first is a finding: the advice `scan/probe/untrusted-content-verbatim`, which never gates without
`--gate-heuristics`. A boundary is a sign that encloses the marker (a code fence, a tag such as `<untrusted-content>`, a
separator line or a begin/end untrusted line on both sides) or `annotations` on the same content item. That is a heuristic
a server can satisfy trivially, and "did not come back" proves nothing about how the server handles outside text. The answer
is never printed or journaled. A server that is not on this machine cannot reach the page: that probe is "not run: remote
server". A stdio server and a server on `localhost` or `127.0.0.1` can.

#### A stdio server

With `--yes` a probe starts the command you gave after `--` (printed first, secrets masked). The child gets only the values
you passed with `--env` and the short default list of the SDK (`PATH`, `HOME` and the like), not the environment of the scan,
so a token variable of the scan does not reach it. The child and the processes it started are stopped on every way out of
the run. What it writes to stderr is never printed, and a line of it is cut at 64 KiB as it is read.

#### The journal

A line has a timestamp, a sequence number and a direction: `out` (a frame that was sent), `in` (its answer) or `refused`
(a frame the wrapper did not send, with the reason). An `out` line holds the method, the tool and the probe id, which kind
of credential went with it (`none` or `bearer`, never its value), the size of the parameters and the headers, in which
`Authorization`, `Cookie`, `Set-Cookie`, any header whose name says it is a credential, and `Mcp-Session-Id` are `***`.
An `in` line holds the status, the JSON-RPC id, whether the answer held a `result`, an `error` or `isError`, and its size.
**A response body is never written**, and neither is an argument value: a body may echo a token or hold somebody's data.
This is stricter than a full frame log on purpose; use `plune mcp snapshot --debug-out` for that on a server you own. The
tokens of the run, in plain, URL-encoded, base64 and base64url form, are removed from every line before it is written.

#### A malformed call

An entry with `"malformed": true` (and `"as": "account-a"`) sends its tool one call with arguments derived from the tool's
`inputSchema` in a fixed way: the first required property is left out (the other required ones get a placeholder of their
type); a tool with no required property gets its first property with a value of the wrong type. The `arguments` of the
entry are not sent, the call counts in both budgets, and a tool marked `destructiveHint: true` is not called without
`allowDestructive`. The error in the answer (the JSON-RPC message and data, or the text of an `isError` result), read up to
its first 64 KiB, is matched against five patterns: `stack-js`, `stack-py`, `abs-path`, `sql`, `internal-host`. A match is
the advice finding `scan/probe/error-detail-leak` with the pattern id and the tool; the text is never printed or journaled.
The patterns are heuristics: they have false hits and misses, and "no pattern matched" is not "safe".

**A malformed call may run.** A server that does not check arguments against its own schema will execute it: the call goes
to a real tool, with a missing or wrongly typed argument, and what the tool does with that is up to the tool. It is blocked
for a tool marked `destructiveHint: true` unless the entry says `allowDestructive`, exactly like a declared probe, and
`readOnlyHint` is not read (a server's own hint widens nothing). So name only tools that are safe to run on a test account.
A row whose call returned a result and no error says `ran; no error text to read`; `no pattern matched` is only for an
error that was read. Only JSON-RPC errors and `isError` results are searched: an HTTP 400 or 422 with a body is "not run"
(an answer that decides nothing) and its body is not read. A tool whose schema has more than 256 `required` or property
names, or whose derived arguments pass 16 KiB, is "not run: the inputSchema is too large".

GitHub Actions (replace `X.Y.Z` with the version of `@plune-ai/cli` you have tested):

```yaml
permissions:
  contents: read
  security-events: write
steps:
  - uses: actions/checkout@v4
  - run: npx @plune-ai/cli@X.Y.Z mcp snapshot --out current.json -- node dist/server.js
  - run: npx @plune-ai/cli@X.Y.Z mcp scan --snapshot current.json --client claude-code --pin-file plune-mcp.lock.json --format github --out sarif=scan.sarif
  - uses: github/codeql-action/upload-sarif@v3
    if: always()
    with: { sarif_file: scan.sarif }
```

The SARIF file carries a place (file, line) for every result; a finding with no place in a file is counted in the
run property `omittedResults` and in a notification, not dropped silently. No format prints the value of a secret or
the text of a description: a finding names the rule, the server and the position.

## `plune mock`

Runs a local stub server on `127.0.0.1` that answers like an HTTP API from a **stub file**, or, with
`--record`, writes such a file from the answers of the real API. A recorded file is replayed with no
network: point the client at the local address instead of the API.

```bash
# 1. Record: requests go on to the target, the answers are written into the file.
plune mock chat.stubs.yaml --record --target https://api.example.com --port 4010
#    In another terminal, run the client with its base URL set to the local address:
curl http://127.0.0.1:4010/default/v1/chat/completions \
  -H "authorization: Bearer $API_KEY" -H "content-type: application/json" \
  -d '{"model":"m","messages":[{"role":"user","content":"Say hello"}]}'
#    Ctrl+C stops the recorder.

# 2. Replay: the same file, no --record. Nothing leaves the machine, and no key is needed.
plune mock chat.stubs.yaml --port 4010
curl http://127.0.0.1:4010/default/v1/chat/completions \
  -H "content-type: application/json" \
  -d '{"model":"m","messages":[{"role":"user","content":"Say hello"}]}'
```

The first path segment (`default`, or `--scope`) is the scope of the stub server; the rest of the path and
the query go to the target as they are. For a client library, the base URL is
`http://127.0.0.1:4010/default` plus whatever the library expects after the host, such as `/v1`.

**Where a request goes.** Only to the origin given in `--target`. The `Host` header, `X-Forwarded-*` and
`Forwarded` take no part and are not sent on, an absolute URL as the request target is refused with a
`400`, and a redirect from the target is passed back to the client, not followed. The server listens on
`127.0.0.1` only. Without `--record` the command makes no outbound request at all.

**Who may call it.** In both modes the server answers only a request whose `Host` is `127.0.0.1`,
`localhost` or `[::1]` with the server's port. It refuses with a `403` a request that carries an `Origin`
other than those, and a request whose `Sec-Fetch-Site` is `cross-site` or `same-site`: a browser sets that
header itself, also on a plain `GET` (an image, a link) to which it adds no `Origin`, and a page can
neither set nor remove it. A refused request is not forwarded to the target and not recorded. The server
sends no CORS header, so a page cannot read an answer either. A program that is not a browser sends
neither header, so a request from `curl` or a client library with a local `Host` is served: that is the
case the command is for. The check rests on what the browser sends: a plain `GET` from a browser that
sends no `Sec-Fetch-Site` looks like one from a program and is served, and the page still cannot read
the answer. A request the browser marks `none` is served too: that is an address the user opened
directly, including one that redirects to the server.

**What a recording holds.** The file is a stub file of version 1 (JSON, which is also YAML, under seven
comment lines: the date and the origin, a warning, and what the masking does and does not find). **The
prompts and the answers are stored as they were sent and received and may hold personal or confidential
text.** It is written inside the current folder only, never uploaded, and created for its owner only.
The folder limit is for writing: without `--record` the command reads the file from any path you give.
`--force` replaces a file only if it is a stub file or empty. Each exchange is one stub with `match: exact`:

| Stored | Not stored |
|--------|------------|
| Method and path | The query string |
| The whole JSON body of the request | Any request header; the value of a field of a JSON body, of the request or of the answer, whose name is a secret's (`[masked]` is stored in its place) |
| Status, `content-type`, `retry-after` | Every other response header, `set-cookie` included |
| The response body: JSON, text, or the events of an event stream | Timing: a replayed stream arrives at once |

**Credentials.** Two rules, and nothing beyond them.

1. *By name.* A field of a JSON body, at any depth, holds `[masked]` in place of its value when its name,
   read without case and separators, ends with `apikey`,
   `accesskey`, `secretkey`, `privatekey`, `secret`, `password`, `passwd`, `passphrase`, `pwd`, `token`,
   `authorization`, `credential`, `credentials`, `cookie`, `jwt`, `signature` or `sessionid`. So
   `api_key`, `clientSecret` and `access_token` are masked, and `key`, `auth` and `max_tokens` are not.
   In a request such a field is masked whatever it holds. In an answer it is masked only when it holds a
   string of 16 characters or more with no whitespace that is not letters only: an answer names ordinary
   things this way too (`token` for a piece of text with its probability, `next_page_token`), and those
   stay as they came.
2. *By value.* A credential value is also replaced wherever it is found, if it came in a header, the query
   or a cookie and has 8 characters or more, or in a body field and has 16 or more with no whitespace.
   A header, query parameter or cookie counts when its name looks like a credential's (`authorization`,
   `x-api-key`, `api_key` and the like); the password of `Authorization: Basic` counts too; a body
   field counts by the names of rule 1, in a JSON or a form-encoded body. The search goes through every
   string that is written, the path included, with the case of Latin letters ignored, for the value as it
   is, URL-encoded, JSON-escaped, in base64, base64url and hex. Keys of JSON objects are never changed: an
   exchange that would hold a searched value in a key is not recorded.

Not searched for: a value of letters only, and a value in a form other than plain, URL-encoded,
JSON-escaped, base64 or hex; a value over 4096 characters is found by its first 4096, and the find masks
the text up to the next whitespace. A value learnt from a later request is also removed
from what is already in the file. An answer that comes in pieces (the events of a stream, lines of JSON) is
also read joined, and when a searched value shows up only across pieces, the exchange is not recorded.

**What a recording can still hold.** A credential that fails the rules above: shorter than 8 (or 16)
characters and not under a secret's name, made of letters only, or with whitespace in a body field. A
credential the request carried where no rule looks: a path segment, a header or a body field with an
ordinary name. A secret in an answer under an ordinary name, or in text that is not JSON. A value inside
a longer base64 text, compressed or hashed. A token an answer issues that is shorter than 16 characters.
A value split over an answer in a shape the joined reading does not put together: across `id:` or
`event:` lines and `data:` lines, between interleaved choices of one stream, or inside one JSON document.
And everything the prompts and the answers say. Read a
recording before you share it.

**Replay.** A request is matched by its method, its path as written (`*` is a character there) and its
whole JSON body: the same keys and values, nothing more and nothing less. The query and the headers take
no part. Where the file holds `[masked]`, any text matches inside a path or a string, and any value under
a masked field, as long as the field is there. A replayed body is the recorded one byte for byte, except
where a credential was masked. The same request recorded several times is answered in the order recorded,
and its last answer serves every later repeat. A request that was not recorded gets a `404` of type
`mock_no_stub`.

**Not recorded**, passed through to the client with a warning that names the method and the status only:
a response body over 8 MiB, a body that is not UTF-8 text, a compressed body (the target is asked for
none), a redirect, a `304`. When the target cannot be reached, resets, fails TLS, times out, cuts its
answer or answers with a status outside `200`–`599`, nothing is recorded, and the client gets a `502` of
type `mock_upstream_failed` unless part of the answer was already sent on. A `1xx` answer is waited
through: the final answer after it is recorded, and with none the request ends at the timeout (10
minutes). A target that is `http:` on another machine gets a warning at the start: every request, its
credential included, travels unencrypted.

**The file on disk.** It is one document, written whole after every exchange: each write goes to a temp
file beside it, which is renamed over it, so the file is never half written, and the bytes written grow
with the square of the number of exchanges. A recording is meant for tens or hundreds of exchanges.
**`plune run` refuses a stub file over 1 MiB**; the recorder warns once when the file passes that size,
and `plune mock` still serves it. When the rename is refused (on Windows, while another program has the
file open) it is tried again for about a second, and exchanges whose write failed stay in memory and go
out with the next write. If some are still unwritten when the recorder stops, it says how many and exits
`1`. While it runs, the recorder keeps a lock file beside the recording (`<file>.lock`, with its process
id): a second recorder on the same file is refused, also with `--force`, and the lock of a process that
is gone is taken over with a warning. If the refusal names a process that is no recorder (the id was
reused), delete the lock file it names. Temp files a killed recorder left behind are removed by the next
one once they are a minute old.

### Options

| Option | Meaning |
|--------|---------|
| `<file>` | The stub file: served as it is, or written with `--record`. |
| `--record` | Forward each request to `--target` and write the answers into `<file>`. |
| `--target <origin>` | With `--record`: `http://host[:port]` or `https://host[:port]`, with no path, query or user name. |
| `--force` | With `--record`: replace `<file>` if it is a stub file or empty. |
| `--scope <name>` | The first path segment of the base URL (default `default`). |
| `--port <n>` | The port on `127.0.0.1` (default: a free one, printed at the start). |

### Exit codes

| Exit | Meaning |
|------|---------|
| `0` | Stopped with Ctrl+C. |
| `1` | A recording stopped with exchanges it could not write to the file; the message says how many. |
| `2` | A usage error. In both modes: `--record` without `--target` or the reverse, a bad `--scope`, a port that is taken. Without `--record`: `--force`, a stub file that is missing or invalid. With `--record` only: a target that is not an http(s) origin, a path outside the current folder, a path that is a folder, a file that exists without `--force` or that `--force` may not replace, a file another recorder is writing. |

## Report formats of `plune mcp lint`, `check` and `diff`

The three commands that test a server share one set of report flags and five formats, built from one
result of the run: what is printed and every file written come from the same connection to the
server, so a CI step gets JSON, JUnit and a pull request comment without starting the server or
calling its tools twice.

```bash
plune mcp lint --reporter junit-xml --out lint.xml -- node dist/server.js
plune mcp check --format github --smoke -- node dist/server.js
plune mcp diff mcp-snapshot.json --out json=diff.json --out junit-xml=diff.xml --out markdown=diff.md -- node dist/server.js
```

| Option | Meaning |
|--------|---------|
| `--format <fmt>` | What goes to stdout: `human` (default), `json`, `github` or `markdown`. |
| `--reporter junit-xml` | A bare `--out <path>` is written as JUnit XML instead of JSON. It needs an `--out`. |
| `--out [<format>=]<path>` | Also write the report to a file; repeatable. Without a format the file is JSON (JUnit with `--reporter junit-xml`); with one, `json`, `junit-xml` or `markdown`. The files are written before anything is printed, and the exit code is the one they record. |

Before the server is started, `--out` is refused (exit `2`) when two flags name one file (the same
full path; on Windows, whatever the case), when a path is a folder, or when its folder does not exist.
Every text is built before the first file is written: if one cannot be built, no file is written.
Each file is written to a temporary file in its own folder and renamed over the target, so a file is
there whole or not at all. The set of files is not one step: if a rename fails after others, the
files already renamed stay, and the error names them.

A value that is not in the list (`--format xml`, `--reporter xunit`, `--out html=r.html`, a word
before `=` that is not a format) is exit `2` with the values allowed, in the same words on every
command. The `--out` of `check` before these flags (one file, JSON) works as it did.

Every format gets the report after secrets are masked (see `--out` of `plune mcp check`) and with
every text from the server made printable: no control character, no new line of its own. Nothing a
command prints, to stdout or stderr, or writes to an `--out` file reads as a GitHub Actions workflow
command. The runner reads two forms: `::` at the start of a line once its leading white space is
trimmed, and the older `##[` anywhere in a line (`##[set-output …]`, `##[stop-commands]`). A line
that starts with `::` gets a `?` before it, unless the `github` format wrote it as an annotation;
every `##[` becomes `##?[`. In JSON it is written `##\u005b` and in JUnit XML `##&#91;`, both of
which read back as the same text.

| Format | What it is |
|--------|------------|
| `human` | The report for a person, as each command describes it above. |
| `json` | One document of the command, named by `kind` (`mcp-lint-report`, `mcp-check-report`, `mcp-diff-report`; the rule catalog is `mcp-lint-rules`) and an integer `schemaVersion`. |
| `github` | Annotations for a GitHub Actions step, one line each: `::error`, `::warning` or `::notice` by the finding's level (a check that could not run is a warning), `title=` the check id and its target, the message, then `expected`, `actual`, `fix`. No `file=`: the finding is about the server, so GitHub shows it on the run's page. Escaped as the Actions runner reads them: `%`, `\r` and `\n` in the message, `:` and `,` as well in the title. GitHub keeps 10 error and 10 warning annotations per step; past that the first ones are printed and one line counts the rest. A last line gives the counts and the exit code. |
| `markdown` | A pull request comment that starts with the command's hidden marker (`<!-- plune-mcp-lint -->`, `<!-- plune-mcp-check -->`, `<!-- plune-mcp-diff -->`): the counts and a table of what did not pass, at most 200 rows and then one line with how many more the JSON holds. `diff` keeps its own table of changes. Server text in a cell cannot add HTML, a code span, a new row, a mention (`@`), a link or an image (`[`, `]`, `!`) or an issue reference (`#`): those characters are written as character references. |
| `junit-xml` | One test suite of fixed cases, for `plune run import` and any CI that reads JUnit. |

### JSON versions

`schemaVersion` changes only when a field is renamed or removed, or its meaning changes; adding a
field keeps it. A reader that knows version 1 can read any later document of version 1 and ignore
the fields it does not know. The documents of version 1 are kept as reference files in the tests.

### JUnit cases and states

`classname` is `mcp.<command>` (`mcp.lint`, `mcp.check`, `mcp.diff`) and `name` the id of the check,
so `classname#name`, the key `plune run import` matches a case by, is the same on every run:

- `lint`: `tools-list` and one case per rule of `--list-rules`, not one per rule and tool: the tools
  a rule found are listed in the case's text;
- `check`: one case per check, and `smoke` (`not-applicable` without `--smoke`), with each call in
  its text;
- `diff`: `breaking-changes`, `contract-changes` (every change), `unclassified-changes` and
  `security-signals`;
- `plune mcp conformance` writes the same file, one case per check under `mcp.conformance.<suite>`
  (see [its JUnit XML](#junit-xml)).

A case's text spells out at most 200 findings, then one line with how many more the JSON holds.

A case about tools names them first, before its outcome, as `<properties>` with one
`<property name="plune.mcp.tool" value="…"/>` per tool, sorted, at most 50: the tool of each `lint`
finding, the tools `check --smoke` called, the tools a `diff` changed. A case about no tool (every
`conformance` check, the checks of the server itself) has none. `plune run import` sends them as the
result's targets; they are not part of the case's `classname#name`.

No count, server name, version or time is in `name`, and the suite has no `timestamp`; `time` is set
on the cases of `check`, which times its checks. A case takes the worst state of its findings:

| State | In JUnit | What `plune run import` reads | What Plune shows with the default status map |
|-------|----------|-------------------------------|---------------------------------------------|
| `passed` | `<testcase>` with nothing inside but its `<properties>` | `pass` | `passed` |
| `failed` | `<failure message type>` | `failure` | `failed` |
| `could-not-run` | `<error type="could-not-run" message>` | `error` | `broken` |
| `not-applicable` | `<skipped type="not-applicable" message="not-applicable: …">` | `skipped` | `skipped` |
| `pending` | `<skipped type="pending" message="pending: …">` | `skipped` | `skipped` |
| `failed`, but not failing the run (see below) | `<skipped type="advisory" message>` | `skipped` | `skipped` |

The exit code and the file say the same: exit `1` exactly when a case is a `<failure>`; exit `3`
when none is and one is an `<error>`; exit `0` when there is neither. A finding is a `<failure>` only
when it fails the command's own gate: for `lint`, a finding that failed at `--fail-on` or above,
whatever its class (with `--fail-on warn` a heuristic warning fails too); for `diff`,
`breaking-changes` under `--fail-on breaking` or `any`, `contract-changes` only under `--fail-on any`,
while `unclassified-changes` and `security-signals` are always advice; for `check`, every check that
failed. Anything else that failed is advice.

`could-not-run` is never a pass and never skipped: `plune run import --fail-on-failures` counts
`failed` and `broken` as a failure, so a server that could not be measured does not pass the gate.
A run that measured nothing (exit `3`: no tool listed, nothing to compare) is not an empty file: it
holds one case `run` that could not run. The status words are mapped to Plune statuses by the
project's status map for the `junit` source; a project that changed that map reads these files by its
own map, and `could-not-run` may then not be `broken`.

Characters XML 1.0 does not allow (control characters but tab and line breaks, `U+FFFE`, `U+FFFF`,
a surrogate without its pair) are removed from the file; `&`, `<`, `>` and `"` are escaped.

## Next

- **[How it works](./concepts.md)** — caching, cost, errors, providers, and the run pipeline.
