# e2e report-1 fixture

`report.json` and `results/` are the output of one live run of the `e2e` runner, copied as written
(`report.json` byte for byte). The run's `trace.md` pages were left out: the import does not read them.

- Runner: `e2e@0.25.0` with `@e2e-dev/web@0.17.0` (Playwright Chromium), Node 24, Windows.
- Command: `npx e2e run` in a project with `retries: 1`, against a static page served on `127.0.0.1:4317`
  (`<h1>Todos</h1>`, a `role="status"` paragraph reading `1 remaining`, an `Add` button).
- Report path: `<output>/report.json`; artifact paths are relative to `<output>/results`.

The five tests, in `tests/todos.e2e.ts`:

| Test | What it does | Status in the report |
| --- | --- | --- |
| `shows the list` | `expect(locator('h1')).toHaveText('Todos')` | `passed` |
| `counts what remains` | expects `2 remaining`, the page says `1 remaining` | `failed`, two failed attempts |
| `passes on the second try` | throws on the first attempt only | `flaky`: attempt 0 `failed`, attempt 1 `passed` |
| `waits too long` | `timeout: 2000`, waits 5 s | `timed-out`, two attempts |
| `exports a PDF` | `test.skip(...)` | `skipped`, no attempt |

Not in this file: an `interrupted` attempt (a run stopped by a signal), `run.carried` (a `--last-failed`
rerun), `run.vcs` (the project was not a git checkout), a hosted video `url`, and model usage (no agent step,
so no tokens and no `estimatedCostUsd`). The tests reach those states by editing a copy of this report in
memory, never this file.
