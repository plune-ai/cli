# @plune-ai/cypress

Report Cypress results to [Plune](https://plune.ai) while the run is going.

Add one line to `setupNodeEvents` and each spec file's results, failures and screenshots show up in
Plune as soon as that spec is done — without a separate import step and without touching a test.

## The reporter or `plune run import`?

Both put a Cypress run into Plune. Pick the reporter when you want:

- results during the run, spec by spec, with no step after `cypress run`;
- several CI machines (`PLUNE_SHARD`, `PLUNE_RUN`) or a matrix (`PLUNE_CONFIGURATION`) reporting into one run;
- tests Plune has no case for offered to the review queue (`PLUNE_CREATE=1`) from the run itself;
- results kept in a file and sent later when Plune cannot be reached (`PLUNE_FALLBACK`).

A JUnit or Allure report and `plune run import` (from [`@plune-ai/cli`](https://www.npmjs.com/package/@plune-ai/cli))
are enough when you already keep such a report, run one machine, and a step after the run is fine.
That road needs no package in your project.

## Install

```bash
npm install --save-dev @plune-ai/cypress
npx plune login          # from @plune-ai/cli — saves your API token; in CI set PLUNE_TOKEN instead
```

The package has **no runtime dependencies**. It asks only for the `cypress` you already have (13 or
later; tested with 16.3).

## Use

The reporter is a Cypress plugin: it listens to the `after:spec` and `after:run` events in
`setupNodeEvents`, as Cypress documents for plugins
([Node events](https://docs.cypress.io/api/node-events/overview),
[`after:spec`](https://docs.cypress.io/api/node-events/after-spec-api),
[`after:run`](https://docs.cypress.io/api/node-events/after-run-api)).

```js
// cypress.config.js
const { defineConfig } = require('cypress');
const { plune } = require('@plune-ai/cypress');

module.exports = defineConfig({
  e2e: {
    setupNodeEvents(on, config) {
      plune(on, config);
      return config;
    },
  },
});
```

The same with `import { plune } from '@plune-ai/cypress'` in an ES module or TypeScript config.
Options, if you want them (the environment variables below do the same without editing the file):

```js
plune(on, config, {
  externalKey: process.env.GITHUB_RUN_ID, // several processes → one run (or PLUNE_RUN)
  batchSize: 100,                         // results per request (max 500)
  fallbackPath: '.plune/pending-results.jsonl',
  apiUrl: 'https://api.plune.ai',         // the default; or PLUNE_API_URL
});
```

Keep the token out of the config file: it comes from `PLUNE_TOKEN` or what `plune login` saved.

Results arrive only from `cypress run`. Under `cypress open` Cypress gives the plugin no results, so
nothing is reported.

## From CI, without editing the config

| Variable | What it does |
|---|---|
| `PLUNE_TOKEN` | the API token — so a CI job need not run `plune login` |
| `PLUNE_RUN` | the shared run key: every process with the same value lands in one run |
| `PLUNE_SHARD` | `k/N`: this process is shard k of N; it reports itself done and the run closes when all N have (implies `PLUNE_SHARED_RUN`) |
| `PLUNE_SHARED_RUN` | this process is one of several — do not close the run; close it with `plune run finish <id>` |
| `PLUNE_PROCEED` | the job closes the run itself, later |
| `PLUNE_CONFIGURATION` | the combination this job runs, `Browser=Chrome;Operating system=Windows`: its results land under that combination of the run |
| `PLUNE_API_URL` | the deployment to report to; without it, production (`https://api.plune.ai`) |
| `PLUNE_FALLBACK` | where unsent batches are written (default `.plune/pending-results.jsonl`) |
| `PLUNE_RUN_TITLE` | what to call the run in the list (default: `<directory> · 2026-09-15 15:26 · ci`) |
| `PLUNE_ENV` | where it ran — `staging`, `prod`, a preview name |
| `PLUNE_LABELS` | comma-separated marks: `smoke,nightly` |
| `PLUNE_CREATE` | offer tests Plune has no case for to the review queue |
| `PLUNE_BATCH_SIZE` | results per request (default 500, max 500) |
| `PLUNE_UPLOAD_CONCURRENCY` | files uploaded at once (1 to 32, default 16) |
| `PLUNE_UPLOAD_RETRIES` | retries of a file's request after a 429 with `Retry-After` (0 to 20, default 6) |

Flags are read by value, not by presence: `PLUNE_SHARED_RUN=0` in a matrix cell means off.

**Not supported with Cypress:**

- `PLUNE_FULL_RUN` — it is ignored. The full-run claim travels with the list of tests a run means to
  execute, and Cypress knows the tests of a spec only after the spec has run, so the reporter opens
  the run without that list. For the same reason a Cypress run shows no "not run" count.
- `PLUNE_GROUP` — not supported by any Plune reporter yet; setting it prints one line saying it was ignored.

### Sharding

Give every machine the same `PLUNE_RUN` and its own `PLUNE_SHARD`, and split the spec files between them:

```yaml
env:
  PLUNE_RUN: ${{ github.run_id }}-${{ github.run_attempt }}
  PLUNE_SHARD: ${{ matrix.shard }}/2
run: npx cypress run --spec "$SPECS_FOR_THIS_SHARD"
```

Each shard reports itself done at the end of its `cypress run`, and Plune closes the run when the last
of the N has.

## How a result finds its test case

1. a `@P<id>` token in the `it` title names the case outright: `it('pays with a card @Ptc-1a2b', …)`;
2. otherwise the `path-title` key: the spec file relative to the Cypress project root, then every
   `describe` / `context` title, then the `it` title, joined by `#`, with forward slashes on every OS:

   ```
   cypress/e2e/cart.cy.js#cart#checkout#pays with a card
   ```

The case import of Plune builds the same key from the same file, with the path taken relative to its
`--dir`, so the keys match only when the import runs with `--dir` at the Cypress project root (the folder
that holds `cypress.config.js`); then a test the import created a case for lands on that case. Renaming a `describe`,
`context` or `it`, or moving the file, changes the key.

A result whose test matches no case is **not** sent and **not** invented; the run summary says how
many there were. With `PLUNE_CREATE=1` they are offered to the review queue instead.

## Statuses

Cypress's own word goes to Plune: `passed`, `failed`, and `skipped` (a test a failed hook kept from
running; see [test results](https://docs.cypress.io/app/core-concepts/writing-and-organizing-tests)). One word is translated: `it.skip` is `pending` in Cypress and is sent as `skipped`, so it
reads as skipped in Plune without a status-map entry. A test with retries is one result per attempt,
so a test that failed and then passed shows both.

## Screenshots and videos

- The screenshot Cypress takes of a failed test (`screenshotOnRunFailure`, on by default) and a
  `cy.screenshot()` without a name are uploaded to the result of their test and attempt. Plune takes
  PNG up to 2 MB, 20 a result.
- The spec's video (`video: true` in the config) is attached to the attempts that failed. A video
  needs a storage bucket connected to your project in Plune; without one it is counted as skipped.
- A file that does not arrive never costs its result or your run's exit code.

## Limits

- **Screenshots are matched to tests by file name.** Cypress's results do not say which test a
  screenshot belongs to; its file name does (`<describe> -- <it> (failed).png`, see
  [`cy.screenshot()` naming](https://docs.cypress.io/api/commands/screenshot)). A screenshot you named
  yourself (`cy.screenshot('step-1')`) and one whose name Cypress shortened for a long title are not sent.
- **No line numbers and no code snapshot.** Cypress does not report where a test is in its file, so a
  result points at the spec file only.
- **The error text is the last attempt's.** Cypress keeps one error per test; an earlier failed
  attempt of a retried test is sent without text. Its timing is the whole test's, on the last attempt.
- **Other plugins on `after:spec` / `after:run`.** From Cypress 16.3 every handler of an event runs.
  Before 16.3 only the last one registered does, so a plugin registered after this one on the same event
  turns the reporter off — call `plune(on, config)` last there.
- **End-to-end testing only is tested.** Component testing has its own `setupNodeEvents`; the plugin is
  not tested there.

## When Plune is unreachable

Nothing is lost and nothing fails. An unreachable platform, a refused token or an already-closed run
all append the batch to `.plune/pending-results.jsonl` and leave Cypress's exit code alone. Send the
file later with `plune run report`.

## Licence

MIT
