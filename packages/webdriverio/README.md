# @plune-ai/webdriverio

Report WebdriverIO results to [Plune](https://plune.ai) while the run is going.

Add a reporter and a service to `wdio.conf.js` and each spec file's results, failures and screenshots show up
in Plune as soon as that spec is done — from every worker, in one run, without a separate import step and
without touching a test.

## The reporter or `plune run import`?

Both put a WebdriverIO run into Plune. Pick the reporter when you want:

- results during the run, spec by spec, with no step after `wdio run`;
- several CI machines (`PLUNE_SHARD`, `PLUNE_RUN`) or a matrix (`PLUNE_CONFIGURATION`) reporting into one run;
- tests Plune has no case for offered to the review queue (`PLUNE_CREATE=1`) from the run itself;
- results kept in a file and sent later when Plune cannot be reached (`PLUNE_FALLBACK`).

A JUnit or Allure report and `plune run import` (from [`@plune-ai/cli`](https://www.npmjs.com/package/@plune-ai/cli))
are enough when you already keep such a report, run one machine, and a step after the run is fine.
That road needs no package in your project.

## Install

```bash
npm install --save-dev @plune-ai/webdriverio
npx plune login          # from @plune-ai/cli — saves your API token; in CI set PLUNE_TOKEN instead
```

The package has **no runtime dependencies** of its own. It asks only for `@wdio/reporter` (9 or later;
tested with WebdriverIO 9.33.1 and Mocha), the base class WebdriverIO has every custom reporter extend,
which a WebdriverIO project already has.

## Use

Two entries in the config, the same options for both:

```js
// wdio.conf.js
import { PluneReporter, PluneService } from '@plune-ai/webdriverio';

const plune = {}; // options, if any — see below

export const config = {
  // …
  reporters: [[PluneReporter, plune]], // next to the reporters you already have
  services: [[PluneService, plune]],
  // Gives the reporter time to finish its uploads before a worker exits (WebdriverIO's default is 5 s).
  reporterSyncTimeout: 60_000,
  // A screenshot of each failed test, which the reporter attaches to that test's result.
  afterTest: async (test, context, { passed }) => {
    if (!passed) await browser.takeScreenshot();
  },
};
```

Why two: WebdriverIO runs each spec file in a worker process of its own and gives every worker its own
reporter ([custom reporter](https://webdriver.io/docs/customreporter)). The reporter sends what its worker
ran. The service runs once, in the launcher ([custom services](https://webdriver.io/docs/customservices)): in
`onPrepare`, before any worker starts, it picks the run key, which every worker inherits, so all workers of one
`wdio run` land in **one** Plune run; in `onComplete`, after the last worker has exited, it closes that run
([hooks](https://webdriver.io/docs/configurationfile)). Without the service, each worker opens and closes a run
of its own.

The same with `const { PluneReporter, PluneService } = require('@plune-ai/webdriverio')` in a CommonJS config.
Options (the environment variables below do the same without editing the file):

```js
const plune = {
  externalKey: process.env.GITHUB_RUN_ID, // several machines → one run (or PLUNE_RUN)
  batchSize: 100,                         // results per request (max 500)
  fallbackPath: '.plune/pending-results.jsonl',
  apiUrl: 'https://api.plune.ai',         // the default; or PLUNE_API_URL
};
```

Keep the token out of the config file: it comes from `PLUNE_TOKEN` or what `plune login` saved.

## From CI, without editing the config

| Variable | What it does |
|---|---|
| `PLUNE_TOKEN` | the API token — so a CI job need not run `plune login` |
| `PLUNE_RUN` | the shared run key: every machine with the same value lands in one run. Without it the service makes one key per `wdio run` |
| `PLUNE_SHARD` | `k/N`: this machine is shard k of N; its launcher reports it done once, after its last worker, and the run closes when all N have (implies `PLUNE_SHARED_RUN`) |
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
| `PLUNE_UPLOAD_CONCURRENCY` | files uploaded at once (1 to 32, default 16) |
| `PLUNE_UPLOAD_RETRIES` | retries of a file's request after a 429 with `Retry-After` (0 to 20, default 6) |

Flags are read by value, not by presence: `PLUNE_SHARED_RUN=0` in a matrix cell means off.

`PLUNE_WDIO_SERVICE` is set by the service for its workers; do not set it yourself.

**Not supported with WebdriverIO:**

- `PLUNE_FULL_RUN` — it is ignored. The full-run claim travels with the list of tests a run means to
  execute, and a WebdriverIO worker knows the tests of its spec only as they run, so the reporter opens
  the run without that list. For the same reason a WebdriverIO run shows no "not run" count.
- `PLUNE_GROUP` — not supported by any Plune reporter yet; setting it prints one line saying it was ignored.

### Sharding

Give every machine the same `PLUNE_RUN` and its own `PLUNE_SHARD`, and split the spec files between them:

```yaml
env:
  PLUNE_RUN: ${{ github.run_id }}-${{ github.run_attempt }}
  PLUNE_SHARD: ${{ matrix.shard }}/2
run: npx wdio run wdio.conf.js --spec "$SPECS_FOR_THIS_SHARD"
```

Each machine's launcher reports its shard done once, after its last worker; its workers never do. Plune
closes the run when the last of the N has reported.

## How a result finds its test case

1. a `@P<id>` token in the `it` title names the case outright: `it('pays with a card @Ptc-1a2b', …)`;
2. otherwise the `path-title` key: the spec file relative to the WebdriverIO project root (`rootDir`, the
   folder of `wdio.conf.js` unless the config sets it), then every `describe` title, then the `it` title,
   joined by `#`, with forward slashes on every OS:

   ```
   test/specs/cart.e2e.js#cart#checkout#pays with a card
   ```

The case import of Plune builds the same key from the same file, with the path taken relative to its
`--dir`, so the keys match only when the import runs with `--dir` at the WebdriverIO project root (the folder
that holds `wdio.conf.js`); then a test the import created a case for lands on that case. Renaming a `describe`
or `it`, or moving the file, changes the key.

A result whose test matches no case is **not** sent and **not** invented; the run summary says how
many there were. With `PLUNE_CREATE=1` they are offered to the review queue instead.

## Statuses

WebdriverIO's own word goes to Plune: `passed`, `failed` and `skipped`. One word is translated: `it.skip` is
`pending` in Mocha and is sent as `skipped`, so it reads as skipped in Plune without a status-map entry. A test
with Mocha retries (`this.retries(n)`) is one result per attempt, so a test that failed and then passed shows both.

## Screenshots

- A screenshot a test takes through WebdriverIO — `browser.takeScreenshot()`, or the one an `afterTest` hook
  takes of a failure as above — is uploaded to the result of that test and attempt. The reporter reads it from
  the command log WebdriverIO hands every reporter, so a test need not attach anything. `saveScreenshot(path)`
  and an element's screenshot return their picture through the same log and are read the same way; the
  end-to-end test covers `takeScreenshot()`. Plune takes PNG up to 2 MB, 20 a result.
- A file that does not arrive never costs its result or your run's exit code.

## Limits

- **Mocha is the tested framework.** Jasmine and Cucumber are not tested.
- **No line numbers and no code snapshot.** WebdriverIO does not report where a test is in its file, so a
  result points at the spec file only.
- **Uploads must finish within `reporterSyncTimeout`.** WebdriverIO waits that long (5 s by default) for a
  reporter before a worker exits and then exits anyway; set it higher, as above, for a suite with many
  screenshots. What is sent as each spec's outermost `describe` ends does not wait for the end.
- **A worker that ran no test.** The service closes the run after the last worker unless no worker finished
  at all; a `wdio run` whose workers all ran zero tests leaves an empty run.

## When Plune is unreachable

Nothing is lost and nothing fails. An unreachable platform, a refused token or an already-closed run
all append the batch to `.plune/pending-results.jsonl` and leave WebdriverIO's exit code alone. Send the
file later with `plune run report`.

## Licence

MIT
