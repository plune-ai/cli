# @plune-ai/mocha

Report Mocha results to [Plune](https://plune.ai) while the run is going.

Name the reporter when you run Mocha and each spec file's results and failures show up in Plune as soon as
that file is done, without a separate import step and without touching a test.

## The reporter or `plune run import`?

Both put a Mocha run into Plune. Pick the reporter when you want:

- results during the run, file by file, with no step after `mocha`;
- several CI machines (`PLUNE_SHARD`, `PLUNE_RUN`) or a matrix (`PLUNE_CONFIGURATION`) reporting into one run;
- each matched case's code snapshot kept up to date from the run;
- tests Plune has no case for offered to the review queue (`PLUNE_CREATE=1`) from the run itself;
- results kept in a file and sent later when Plune cannot be reached (`PLUNE_FALLBACK`).

A JUnit report (Mocha's `xunit` reporter) and `plune run import` (from
[`@plune-ai/cli`](https://www.npmjs.com/package/@plune-ai/cli)) are enough when you already keep such a report,
run one machine, and a step after the run is fine. That road needs no package in your project.

## Install

```bash
npm install --save-dev @plune-ai/mocha
npx plune login          # from @plune-ai/cli — saves your API token; in CI set PLUNE_TOKEN instead
```

The package has **no runtime dependencies** of its own. It asks only for `mocha` (10 or later; tested with
Mocha 12.0.3), which a Mocha project already has.

## Use

```bash
npx mocha --reporter @plune-ai/mocha
```

or in `.mocharc.json`:

```json
{ "reporter": "@plune-ai/mocha" }
```

Mocha takes one reporter per run ([`--reporter`](https://mochajs.org/running/cli/)), so this one replaces
`spec` in the terminal: it prints only what it says about Plune. Options go through
[`--reporter-option`](https://mochajs.org/running/cli/), `key=value`, comma-separated:

```bash
npx mocha --reporter @plune-ai/mocha --reporter-option rootDir=test,batchSize=100
```

| Option | What it does |
|---|---|
| `rootDir` | the folder a key's path is relative to — the folder Plune's case import reads (default: the working directory) |
| `externalKey` | several machines → one run (or `PLUNE_RUN`) |
| `batchSize` | results per request (max 500) |
| `fallbackPath` | where unsent batches are written (default `.plune/pending-results.jsonl`) |
| `apiUrl` | the deployment to report to (or `PLUNE_API_URL`; default `https://api.plune.ai`) |

Keep the token out of the command line and the config file: it comes from `PLUNE_TOKEN` or what `plune login`
saved.

From code, `mocha.reporter(PluneReporter, { rootDir: 'test' })` with
`import { PluneReporter } from '@plune-ai/mocha'` does the same.

## From CI, without editing the config

| Variable | What it does |
|---|---|
| `PLUNE_TOKEN` | the API token — so a CI job need not run `plune login` |
| `PLUNE_RUN` | the shared run key: every machine with the same value lands in one run |
| `PLUNE_SHARD` | `k/N`: this machine is shard k of N; the run closes when all N have reported (implies `PLUNE_SHARED_RUN`) |
| `PLUNE_SHARED_RUN` | this machine is one of several — do not close the run; close it with `plune run finish <id>` |
| `PLUNE_PROCEED` | the job closes the run itself, later |
| `PLUNE_CONFIGURATION` | the combination this job runs, `Browser=Chrome;Operating system=Windows`: its results land under that combination of the run |
| `PLUNE_API_URL` | the deployment to report to; without it, production (`https://api.plune.ai`) |
| `PLUNE_FALLBACK` | where unsent batches are written (default `.plune/pending-results.jsonl`) |
| `PLUNE_RUN_TITLE` | what to call the run in the list (default: `<directory> · 2026-09-15 15:26 · ci`) |
| `PLUNE_ENV` | where it ran — `staging`, `prod`, a preview name |
| `PLUNE_LABELS` | comma-separated marks: `smoke,nightly` |
| `PLUNE_CREATE` | offer tests Plune has no case for to the review queue |
| `PLUNE_BATCH_SIZE` | results per request (default 500, max 500) |

Flags are read by value, not by presence: `PLUNE_SHARED_RUN=0` in a matrix cell means off.

**Not supported with Mocha:**

- `PLUNE_FULL_RUN` — it is ignored. Mocha loads a spec file's tests as it runs, so the reporter opens the run
  without the list of tests it means to run, and a Mocha run shows no "not run" count.
- `PLUNE_GROUP` — not supported by any Plune reporter yet; setting it prints one line saying it was ignored.

## How a result finds its test case

1. a `@P<id>` token in the `it` title names the case outright: `it('pays with a card @Ptc-1a2b', function () {})`;
2. otherwise the `path-title` key: the spec file relative to `rootDir`, then every `describe`/`context` title,
   then the `it`/`specify` title, joined by `#`, with forward slashes on every OS:

   ```
   array.js#Array##indexOf()#when not present#should return -1
   ```

The case import of Plune builds the same key from the same file, with the path relative to the folder it reads.
So set `rootDir` to that folder: for Mocha's default `./test/*.{js,cjs,mjs}` the import reads the folder `test`,
and the reporter runs with `--reporter-option rootDir=test`. `plune run import` is another road: it reads a
JUnit report and takes no folder.
Renaming a `describe` or `it`, or moving the file, changes the key.

A result whose test matches no case is **not** sent and **not** invented; the run summary says how many there
were. With `PLUNE_CREATE=1` they are offered to the review queue instead.

## Statuses

`passed` and `failed` as Mocha says them. Everything Mocha reports as pending — `it.skip`, a test without a
function, `describe.skip`, `this.skip()` in a test or a hook — is sent as `skipped`. A test with retries
(`this.retries(n)`) is one result per attempt, so a test that failed and then passed shows both. A failing hook
is not a test and sends no result; Mocha does not run the tests it guards.

## Code snapshot

For a matched case, the reporter sends the text of the test's `it()` or `specify()` call as the case's code
snapshot, with passwords, tokens and other credentials masked out on this machine first. Mocha does not say on
which line a test is, so the line is found by the title as written in the file: a title built from a variable,
written with an escape, or used twice in one file gets no snapshot.

## Limits

- **The BDD interface, serial runs.** TDD, Exports and QUnit, `--parallel` and Mocha in a browser are not tested.
- **The run opens when Mocha starts**, so a run with no tests is an empty run.

## When Plune is unreachable

Nothing is lost and nothing fails. An unreachable platform, a refused token or an already-closed run all append
the batch to `.plune/pending-results.jsonl` and leave Mocha's exit code alone. Send the file later with
`plune run report`.

## Licence

MIT
