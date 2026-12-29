import { FEEDBACK_URL, tokenRefusalSeen } from './cli/api-url.js';
import { Command, InvalidArgumentError } from 'commander';
import { readFileSync, writeFileSync, realpathSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDuration } from './util/duration.js';
import { parseMinScore } from './importers/min-score.js';
import type { ReportFormat } from './reporters/index.js';
import type { ImportFlags } from './cli/commands/requirements-import.js';
import type { LinksFlags } from './cli/commands/requirements-links.js';
import type { McpLintFlags } from './cli/commands/mcp-lint.js';
import type { McpSnapshotFlags } from './cli/commands/mcp-snapshot.js';
import type { McpDiffFlags } from './cli/commands/mcp-diff.js';
import type { McpPinFlags } from './cli/commands/mcp-pin.js';
// The connection flags of `plune mcp` commands: commander and a duration parser, no MCP client (that loads in the action).
import { addConnectionOptions } from './mcp-testing/connect/options.js';
import { addReportOptions } from './mcp-testing/report/options.js';
import { configFlagValues, rawArgsOf, subcommandPath } from './cli/config-flag.js';

// COLD-START (NFR-1, <300ms): keep this module's top-level imports tiny — commander + node
// builtins only. The command handlers transitively load heavy deps (@huggingface/transformers,
// better-sqlite3, provider SDKs), so they are dynamically imported INSIDE each action. That way
// `plune --version` / `--help` / an unknown command never pay for them.

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf-8')) as {
  version: string;
};

/** What `diff` writes, and what `run` and `report` write: `junit` too, which a diff has no form of. */
const DIFF_FORMATS = ['console', 'json', 'markdown'] as const;
const RUN_FORMATS = [...DIFF_FORMATS, 'junit'] as const;

/**
 * The `--format` typed, when the command writes it. Anything else is a usage error: exit 2 with the accepted
 * formats, before the command does any work. It used to be rendered as console text with exit 0.
 */
function formatOrExit<T extends ReportFormat>(value: string, accepted: readonly T[]): T | undefined {
  if ((accepted as readonly string[]).includes(value)) return value as T;
  process.stderr.write(`Unknown --format "${value}". Use ${accepted.join(' | ')}.\n`);
  process.exit(2);
  return undefined;
}

function shouldColor(outputPath: string | undefined): boolean {
  return (
    outputPath === undefined && process.stdout.isTTY === true && process.env.NO_COLOR === undefined
  );
}

function writeReport(text: string, outputPath: string | undefined): void {
  if (outputPath !== undefined) {
    writeFileSync(outputPath, text);
  } else {
    process.stdout.write(text + '\n');
  }
}

// Stack traces are opt-in via --verbose (constitution §5: "fail loud, exit clean" — a clean
// message by default, the stack only when the user asks for it). `maybeStack` appends the stack
// after an already-printed message (used by the exit-2 config paths); `failUnexpected` handles an
// unclassified error: message-or-stack, then exit 1 (exit 2 with advice for a file-system error on a path).
function maybeStack(err: unknown, verbose: boolean): void {
  if (verbose && err instanceof Error && err.stack !== undefined) {
    process.stderr.write(err.stack + '\n');
  }
}

/**
 * A file-system error that names a path on this machine. A network error has a `code` and no `path`. A
 * command that could not be started has both and is not one: its `syscall` starts with `spawn`.
 */
export function isFileSystemError(err: unknown): boolean {
  const e = err as NodeJS.ErrnoException;
  return (
    err instanceof Error &&
    typeof e.code === 'string' &&
    typeof e.path === 'string' &&
    e.syscall?.startsWith('spawn') !== true
  );
}

/** The update line (#438), once a token was refused. Printed before every exit, so a command that ends with `process.exit` says it too (#451). */
async function printUpdateLine(): Promise<void> {
  if (!tokenRefusalSeen()) return;
  const { outdatedCliLine } = await import('./cli/update-check.js');
  const line = await outdatedCliLine(pkg.version);
  if (line !== undefined) process.stderr.write(line + '\n');
}

/** `process.exit` for an error path: the update line first, when a token was refused. */
async function exitAfterUpdateLine(code: number): Promise<never> {
  await printUpdateLine();
  process.exit(code);
}

/**
 * Errors of `run import --check` and `cases link`: a report that cannot be read is the user's to fix (exit 2), an
 * answer of the platform is the `pull`/`push` ladder (2 for the token, 1 for HTTP or network).
 */
async function failCaseKeys(err: unknown, verbose: boolean): Promise<void> {
  const [{ reportCasesFailure }, { UnknownFormatError, XmlParseError, JsonReportError, AllureReportError }, { RunCommandError }] = await Promise.all([
    import('./cli/commands/cases.js'),
    import('./importers/index.js'),
    import('./cli/commands/run-lifecycle.js'),
  ]);
  if (
    err instanceof UnknownFormatError ||
    err instanceof XmlParseError ||
    err instanceof JsonReportError ||
    err instanceof AllureReportError ||
    err instanceof RunCommandError
  ) {
    process.stderr.write(err.message + '\n');
    process.exitCode = 2;
    return;
  }
  const code = reportCasesFailure(err, (s) => process.stderr.write(s));
  if (code !== null) {
    maybeStack(err, verbose);
    process.exitCode = code;
    return;
  }
  await failUnexpected(err, verbose);
}

/** `plune run import <report> --check`. */
async function runKeysCheck(file: string, format: string | undefined, command: Command): Promise<void> {
  const { handleKeysCheck } = await import('./cli/commands/case-keys.js');
  try {
    await handleKeysCheck({ file, userAgent: `plune-cli/${pkg.version}`, ...(format !== undefined ? { format: format as never } : {}) });
  } catch (err) {
    await failCaseKeys(err, (command.optsWithGlobals() as { verbose?: boolean }).verbose === true);
  }
}

async function failUnexpected(err: unknown, verbose: boolean): Promise<void> {
  if (err instanceof Error) {
    process.stderr.write((verbose && err.stack !== undefined ? err.stack : err.message) + '\n');
  } else {
    process.stderr.write(String(err) + '\n');
  }
  if (isFileSystemError(err)) {
    // A folder that is not there, no permission, a file where a folder is expected (#258): the user's to
    // fix, like a config error. So no request for a report, and exit 2, not the 1 that means a failed
    // assertion or a failed gate.
    process.stderr.write(
      'This is a file or folder on this machine: check the path in the message and that you may read and write it.\n',
    );
    await exitAfterUpdateLine(2);
    return;
  }
  // The one branch with no advice of its own: every classified failure above ends in an
  // instruction, and this is where somebody lands holding an error nobody wrote a sentence for.
  // `--verbose` is named too, because the stack is what makes the report useful.
  process.stderr.write(
    `This one is on us. Run again with --verbose and send the output: ${FEEDBACK_URL}\n`,
  );
  await exitAfterUpdateLine(1);
}

// `plune login` without `--token`: read the token from the first line of stdin. Works both piped
// (`echo tok | plune login`) and interactively — the prompt goes to stderr so a piped stdout stays
// clean. readline is imported lazily: the cold-start path must not pay for it.
async function readTokenFromStdin(): Promise<string> {
  if (process.stdin.isTTY === true) {
    // Where the token comes from, said at the moment someone is looking for one — not only in the
    // error they get for guessing wrong. Derived, so a self-hosted deployment is not sent to
    // ours.
    const { resolveApiUrl, whereToGetAToken } = await import('./cli/api-url.js');
    process.stderr.write(`${whereToGetAToken(resolveApiUrl())}\n`);
    process.stderr.write('Paste your API token, then press Enter:\n');
  }
  const { createInterface } = await import('node:readline');
  const rl = createInterface({ input: process.stdin });
  try {
    for await (const line of rl) return line; // first line only
    return ''; // EOF with nothing typed / piped
  } finally {
    rl.close();
  }
}

export function createProgram(): Command {
  const program = new Command();

  program
    .name('plune')
    .description('Plune — AI-powered assertion testing CLI')
    .version(pkg.version)
    // What the option parser refuses (an unknown option, an option without its value, a missing argument)
    // is a usage error: exit 2, with the parser's own message. Exit 1 means a failed row, a regression or a
    // failed gate, and a mistyped flag in CI must not read as that. Set before any command is added: each
    // command takes it from its parent when it is created. `--help` and `--version` stay 0.
    .exitOverride((err) => process.exit(err.exitCode === 0 ? 0 : 2));

  // Global flags (ADR-S10-01): defined on the root program so every subcommand can read them
  // via `command.optsWithGlobals()`. `--no-color` is parsed by commander as `color: false`.
  program
    .option('-c, --config <path>', 'Path to plune.yaml config file (applies to all commands)')
    .option('-v, --verbose', 'Verbose output, including stack traces on unexpected errors', false)
    .option('--no-color', 'Disable colored output regardless of TTY')
    .option('--env-file <path>', 'Read the PLUNE_* variables from this file (applies to all commands; what is exported wins)');

  // ONE rule for every command (#46): the `.env` beside the config named with -c, then the one in
  // the current directory, are read before the command looks at process.env. dotenv never
  // overrides a variable that is already set, so what the shell exported beats both files and the
  // config's file beats the directory's. It lives here and not in each action so that a command
  // added tomorrow gets it too — and it runs only when an action is about to, so `--version`,
  // `--help` and an unknown command never pay for it (cold start, above).
  program.hook('preAction', async (_program, action) => {
    const envModule = await import('./cli/env.js');
    const { loadEnv } = envModule;
    let { config, envFile } = action.optsWithGlobals() as { config?: string; envFile?: string };
    // The file named on the command line is the most specific, so it goes first: the first value set wins. Its loader is
    // looked up only when the flag is given, so a command without it needs nothing else from the module.
    if (envFile !== undefined) {
      try {
        envModule.loadPluneEnvFile(resolve(envFile));
      } catch (err) {
        if (!(err instanceof envModule.EnvFileError)) throw err;
        process.stderr.write(`plune: ${err.message}\n`);
        // For `plune questions` 2 means «the time is out», and nothing else (see the command).
        process.exit(action.parent?.name() === 'questions' ? 1 : 2);
      }
    }
    // `mcp conformance --config` and `mcp scan --config` are those commands' own files, not a plune.yaml: only a -c
    // written before the subcommand names the config whose `.env` is read (and none of its own files does).
    const own = subcommandPath(action);
    if (own !== undefined) config = configFlagValues(rawArgsOf(_program), own).before.at(-1);
    const login = action.name() === 'login';
    if (config !== undefined) loadEnv(dirname(resolve(config)), login);
    loadEnv(process.cwd(), login);
  });

  const runCommand = program
    .command('run')
    .description('Run assertions against a dataset')
    .option('--dry-run', 'Estimate cost/tokens; do not call the model', false)
    .option('--config <path>', 'Path to plune.yaml config file')
    .option(
      '--only <selector>',
      'Run a subset by eval id or tag (repeatable)',
      (val: string, prev: string[]) => [...prev, val],
      [] as string[],
    )
    .option('--concurrency <n>', 'Override provider concurrency', (v: string) => parseInt(v, 10))
    .option('--no-cache', 'Bypass the local cache for this run')
    .option(
      '--cache-strict',
      'Every row must be in the cache: no model calls for completions; a miss ends the run with exit 5 and lists the rows',
      false,
    )
    .option('--cache-max-age <duration>', 'Treat cache entries older than this as a miss (e.g. 90s, 15m, 12h, 7d)')
    .option('--bail', 'Stop after the first failing eval', false)
    .option(
      '--runs <n>',
      'Run every dataset row n times (1-100) for this run, over runs in plune.yaml',
      (v: string) => Number(v),
    )
    .option(
      '--tool-description <tool=text|@file>',
      "Show the model this text as a tool's description in place of the server's, for this run only (repeatable); the server is not changed",
      (val: string, prev: string[]) => [...prev, val],
      [] as string[],
    )
    .option('--format <fmt>', RUN_FORMATS.join(' | '), 'console')
    .option('-o, --output <path>', 'Write the report to a file instead of stdout')
    .action(
      async (
        options: {
          toolDescription: string[];
          dryRun: boolean;
          config?: string;
          only: string[];
          concurrency?: number;
          runs?: number;
          cache: boolean;
          cacheStrict: boolean;
          cacheMaxAge?: string;
          bail: boolean;
          format: string;
          output?: string;
        },
        command: Command,
      ) => {
        // optsWithGlobals() merges this command's local options with the program's global ones
        // (-c/--config, --verbose, --no-color). Local --config (back-compat) wins over global -c.
        const globals = command.optsWithGlobals() as {
          config?: string;
          verbose?: boolean;
          color?: boolean;
        };
        const configPath = globals.config;
        // `run` has subcommands and an action of its own, so the parser hands a word that is no subcommand
        // to this action instead of refusing it. A mistyped `plune run improt report.xml` would run the
        // whole suite and call models: refuse it before anything is loaded.
        if (command.args.length > 0) {
          process.stderr.write(
            `\`plune run\` takes no arguments, but got: ${command.args.join(' ')}\n` +
              `Nothing was run. Its subcommands are: ${command.commands.map((c) => c.name()).join(', ')}.\n`,
          );
          process.exit(2);
          return;
        }
        const format = formatOrExit(options.format, RUN_FORMATS);
        if (format === undefined) return;
        // Lazy-load the heavy run pipeline only now that `run` is actually executing.
        const [
          { handleRun },
          { exitCodeFor, cacheMissRows, CACHE_STRICT_EXIT, RunConfigError },
          { renderReport },
          { ConfigNotFoundError, ConfigValidationError, YamlParseError },
          { AuthError },
        ] = await Promise.all([
          import('./cli/commands/run.js'),
          import('./orchestrator/index.js'),
          import('./reporters/index.js'),
          import('./config/errors.js'),
          import('./providers/errors.js'),
        ]);
        try {
          if (options.cache === false && options.cacheMaxAge !== undefined) {
            process.stderr.write('--no-cache and --cache-max-age cannot be used together\n');
            process.exit(2);
            return;
          }
          if (options.cache === false && options.cacheStrict) {
            process.stderr.write('--no-cache and --cache-strict cannot be used together\n');
            process.exit(2);
            return;
          }
          let cacheMaxAgeMs: number | undefined;
          if (options.cacheMaxAge !== undefined) {
            try {
              cacheMaxAgeMs = parseDuration(options.cacheMaxAge);
            } catch (err) {
              process.stderr.write(`--cache-max-age: ${(err as Error).message}\n`);
              process.exit(2);
              return;
            }
          }
          const result = await handleRun({
            dryRun: options.dryRun,
            ...(configPath !== undefined ? { configPath } : {}),
            ...(options.only.length > 0 ? { only: options.only } : {}),
            ...(typeof options.concurrency === 'number' && Number.isFinite(options.concurrency)
              ? { concurrency: options.concurrency }
              : {}),
            noCache: options.cache === false,
            bail: options.bail,
            ...(options.runs !== undefined ? { runs: options.runs } : {}),
            ...(options.toolDescription.length > 0
              ? { toolDescription: options.toolDescription }
              : {}),
            ...(options.cacheStrict ? { cacheStrict: true } : {}),
            ...(cacheMaxAgeMs !== undefined ? { cacheMaxAgeMs } : {}),
          });
          if (options.only.length > 0 && result.evals.length === 0) {
            process.stderr.write('No evals matched the selector.\n');
          }
          const text = renderReport(result, format, {
            color: globals.color !== false && shouldColor(options.output),
          });
          writeReport(text, options.output);
          process.exitCode = exitCodeFor(result);
          const missed = cacheMissRows(result);
          if (missed.length > 0) {
            // Rows with no cache entry under --cache-strict: their own exit code, ahead of the verdict.
            process.stderr.write(
              `--cache-strict: ${missed.length} row(s) have no cache entry:\n${missed.map((m) => `  - ${m}`).join('\n')}\n`,
            );
            process.exitCode = CACHE_STRICT_EXIT;
          }
        } catch (err) {
          const verbose = globals.verbose === true;
          if (err instanceof ConfigValidationError) {
            process.stderr.write(err.message + '\n');
            for (const issue of err.issues) {
              process.stderr.write(`  - ${issue}\n`);
            }
            maybeStack(err, verbose);
            process.exit(2);
            return;
          }
          if (err instanceof ConfigNotFoundError || err instanceof YamlParseError) {
            process.stderr.write((err as Error).message + '\n');
            maybeStack(err, verbose);
            process.exit(2);
            return;
          }
          if (err instanceof AuthError) {
            // The message names the missing/invalid key's env var (FR-7); fail fast like config.
            process.stderr.write(err.message + '\n');
            maybeStack(err, verbose);
            process.exit(2);
            return;
          }
          if (err instanceof RunConfigError) {
            // Unknown prompt variable / missing prompt_file — a config error (CLI_SPEC §4.2 → 2).
            process.stderr.write(err.message + '\n');
            maybeStack(err, verbose);
            process.exit(2);
            return;
          }
          await failUnexpected(err, verbose);
        }
      },
    );

  // Platform-run lifecycle, hung off `run` because that is what the reporter's own message tells
  // people to type. `run` itself takes no positional arguments, so nothing that works today changes
  // meaning; `plune run` on its own still runs the eval suite above.
  //
  // Every handler is imported inside its action — the cold-start rule at the top of this file.
  const failRunCommand = async (err: unknown, verbose: boolean): Promise<never> => {
    const { NoTokenError, RunCommandError } = await import('./cli/commands/run-lifecycle.js');
    if (err instanceof NoTokenError) {
      process.stderr.write(err.message + '\n');
      return exitAfterUpdateLine(2);
    }
    if (err instanceof RunCommandError) {
      process.stderr.write(err.message + '\n');
      return exitAfterUpdateLine(1);
    }
    await failUnexpected(err, verbose);
    return exitAfterUpdateLine(1);
  };
  const verboseOf = (command: Command): boolean =>
    (command.optsWithGlobals() as { verbose?: boolean }).verbose === true;
  // `--fail-on-failures`: one wording for the four commands that take it.
  const FAIL_ON_FAILURES =
    "Exit with the platform's verdict on the run: 1 on a failed or broken result (muted ones do not count), " +
    'on an expected case that never ran, or when there is no verdict at all';

  runCommand
    .command('start')
    .description('Open a platform run (or join one already carrying the key) and print its id')
    .option('--key <externalKey>', 'The key several processes share; generated when absent')
    .option('--name <text>', 'What to call the run in the list (default: the folder name, the time and where it ran; PLUNE_RUN_TITLE sets it too)')
    .option('--json', 'Print one machine-readable line instead of prose', false)
    .action(async (options: { key?: string; name?: string; json: boolean }, command: Command) => {
      try {
        const { handleRunStart } = await import('./cli/commands/run-lifecycle.js');
        await handleRunStart({
          ...(options.key !== undefined ? { key: options.key } : {}),
          ...(options.name !== undefined ? { name: options.name } : {}),
          json: options.json,
        });
      } catch (err) {
        await failRunCommand(err, verboseOf(command));
      }
    });

  runCommand
    .command('finish')
    .argument('<id>', 'The run to close')
    .description('Close a platform run — what the reporter tells you to do for a run left open')
    .option('--terminate', 'Record the run as cut short rather than finished', false)
    .option('--reason <text>', 'Why, for a terminated run')
    .option('--fail-on-failures', FAIL_ON_FAILURES, false)
    .action(
      async (
        id: string,
        options: { terminate: boolean; reason?: string; failOnFailures: boolean },
        command: Command,
      ) => {
        try {
          const { handleRunFinish } = await import('./cli/commands/run-lifecycle.js');
          const code = await handleRunFinish(id, {
            terminate: options.terminate,
            ...(options.reason !== undefined ? { reason: options.reason } : {}),
            ...(options.failOnFailures ? { failOnFailures: true } : {}),
          });
          if (options.failOnFailures) process.exitCode = code;
        } catch (err) {
          await failRunCommand(err, verboseOf(command));
        }
      },
    );

  runCommand
    .command('exec')
    .argument('<command...>', 'The command to run inside the run, after `--`')
    .description(
      'Open a run, run a command inside it, close the run — whatever the command returns',
    )
    .option('--key <externalKey>', 'The key several processes share; generated when absent')
    .option('--name <text>', 'What to call the run in the list (default: the folder name, the time and where it ran; PLUNE_RUN_TITLE sets it too)')
    .option('--fail-on-failures', `${FAIL_ON_FAILURES}; the command's own exit code when no result reached the run`, false)
    .action(async (argv: string[], options: { key?: string; name?: string; failOnFailures: boolean }, command: Command) => {
      try {
        const { handleRunExec } = await import('./cli/commands/run-lifecycle.js');
        process.exitCode = await handleRunExec({
          argv,
          ...(options.key !== undefined ? { key: options.key } : {}),
          ...(options.name !== undefined ? { name: options.name } : {}),
          ...(options.failOnFailures ? { failOnFailures: true } : {}),
        });
      } catch (err) {
        await failRunCommand(err, verboseOf(command));
      }
    });

  runCommand
    .command('delete')
    .argument(
      '<id>',
      'The run id — the one `plune run import` printed, or the one in the dashboard URL',
    )
    .description('Delete a run and everything it produced — recoverable for 30 days')
    .action(async (id: string, _options: unknown, command: Command) => {
      try {
        const { handleRunDelete } = await import('./cli/commands/run-lifecycle.js');
        await handleRunDelete(id);
      } catch (err) {
        await failRunCommand(err, verboseOf(command));
      }
    });

  runCommand
    .command('grep')
    .argument('<run>', 'The run: its id, or its key (rk_…) — the one PLUNE_RUN joins by')
    .description(
      "Print the run's automated cases as one --grep pattern for the runner (GET /v1/runs/:id/cases)",
    )
    .option('--failed', 'Only the cases whose latest result failed or broke — a muted failure does not count', false)
    .action(async (run: string, options: { failed: boolean }, command: Command) => {
      const verbose = verboseOf(command);
      const { handleRunGrep, runGrepSummary, RunRefError } = await import('./cli/commands/plan.js');
      const { reportCasesFailure } = await import('./cli/commands/cases.js');
      try {
        const out = await handleRunGrep({ run, failed: options.failed });
        // The pattern alone on stdout, as `plan grep` prints it: `--grep "$(plune run grep <run>)"` gets nothing else.
        process.stdout.write(out.pattern + '\n');
        process.stderr.write(runGrepSummary(out, options.failed));
      } catch (err) {
        if (err instanceof RunRefError) {
          process.stderr.write(`plune: ${err.message}\n`);
          process.exitCode = err.exitCode;
          return;
        }
        const code = reportCasesFailure(err, (s) => process.stderr.write(s));
        if (code !== null) {
          maybeStack(err, verbose);
          process.exitCode = code;
          return;
        }
        await failUnexpected(err, verbose);
      }
    });

  runCommand
    .command('report')
    .description('Send what the reporter could not — replays .plune/pending-results.jsonl')
    .option('--file <path>', 'The fallback file to replay')
    .action(async (options: { file?: string }, command: Command) => {
      try {
        const { handleRunReport } = await import('./cli/commands/run-lifecycle.js');
        await handleRunReport({ ...(options.file !== undefined ? { file: options.file } : {}) });
      } catch (err) {
        await failRunCommand(err, verboseOf(command));
      }
    });

  runCommand
    .command('import')
    .argument(
      '<file>',
      'A JUnit XML or Playwright JSON report, a k6 summary or Lighthouse JSON report, an e2e report.json (report-1), a folder of JUnit XML files (target/surefire-reports, build/test-results/test), or an Allure allure-results folder',
    )
    .description('Turn a report another runner wrote into a run in Plune — no provider key needed')
    .option(
      '--format <fmt>',
      'junit | playwright-json | allure | k6 | lighthouse | e2e; detected when omitted (a folder with a *-result.json is allure, any other folder is its *.xml files as junit)',
    )
    .option(
      '--min-score <category=score>',
      'Lighthouse: the score (0-100) a category needs to pass, e.g. performance=90; repeat it per category. A category not named needs 90',
      (v: string, previous: Record<string, number> | undefined) => {
        try {
          return parseMinScore(v, previous);
        } catch (err) {
          throw new InvalidArgumentError((err as Error).message);
        }
      },
    )
    .option('--key <externalKey>', 'The key several jobs share so their reports land in one run; each import closes the run unless PLUNE_SHARED_RUN=1 is set')
    .option('--name <text>', 'What to call the run in the list (default: the folder name, the time and where it ran; PLUNE_RUN_TITLE sets it too)')
    .option('--create', 'Offer tests nothing matched to the review queue', false)
    .option(
      '--check',
      'Send nothing: look up each test of the report by the key the import sends and print whether it finds a case. No run is made',
      false,
    )
    .option(
      '--fail-on-missing-attachments',
      'Exit 1 when a file the report names ([[ATTACHMENT|path]] in JUnit, a source in allure-results, an artifact path in an e2e report) is not there; the results are sent either way',
      false,
    )
    .option(
      '--upload-concurrency <n>',
      'File uploads in flight at once, 1 to 32 (default 16; PLUNE_UPLOAD_CONCURRENCY sets it too). Files are announced and confirmed up to 100 to a request; a 429 is retried PLUNE_UPLOAD_RETRIES times (default 6)',
      (v: string) => {
        if (!/^\d+$/.test(v) || Number(v) < 1 || Number(v) > 32) throw new InvalidArgumentError('a whole number from 1 to 32.');
        return Number(v);
      },
    )
    .option(
      '--timeout <seconds>',
      'Give up on the whole import after this many seconds, 0 for no limit (default 600; PLUNE_IMPORT_TIMEOUT sets it too). On a timeout the run this import opened is terminated, and the exit code is 1',
      (v: string) => {
        if (!/^\d+$/.test(v) || Number(v) > 86_400) throw new InvalidArgumentError('a whole number of seconds from 0 to 86400.');
        return Number(v);
      },
    )
    .option('--fail-on-failures', FAIL_ON_FAILURES, false)
    .option(
      '--repair <file>',
      "Cairn's repair.json of this suite (cairn automate --diff on an ingested suite): each red test with a known cause becomes a failure question on its result, a suite found down one question for the run, and the repair budget goes to the run's meta.repair",
    )
    .option(
      '--receipt <file>',
      "Cairn's receipt.json (cairn automate --validate) or report.json (cairn explore): what the validation proved goes to the run's meta.receipt as counts, and the model cost of a report.json to meta.usage. No test name or error is sent. With --repair, also how many tests got a proposed rename and how many passed when run again",
    )
    // The one report shape that changes what the import does, said where people look first.
    .addHelpText(
      'after',
      '\nA failures-only Playwright JSON report (onlyFailures, or PLAYWRIGHT_JSON_ONLY_FAILURES=1) holds only the tests that failed or were flaky: it is imported as usual, PLUNE_FULL_RUN is ignored for it (no case is detached), and an empty one means nothing failed - the import says so and exits 0 without a run.' +
        '\n\nSeveral jobs, one run: one import closes its run when it is done, --key or not, and a second import into the closed run exits 1. Import all the reports as one folder in one command (plune run import ./junit --key K), or set PLUNE_SHARED_RUN=1 on every import but the last.',
    )
    .action(
      async (
        file: string,
        options: {
          format?: string;
          key?: string;
          name?: string;
          minScore?: Record<string, number>;
          create: boolean;
          uploadConcurrency?: number;
          timeout?: number;
          failOnMissingAttachments: boolean;
          failOnFailures: boolean;
          repair?: string;
          receipt?: string;
          check: boolean;
        },
        command: Command,
      ) => {
        const [
          { handleRunImport },
          { IMPORT_FORMATS, UnknownFormatError, XmlParseError, JsonReportError, AllureReportError },
        ] = await Promise.all([
          import('./cli/commands/run-import.js'),
          import('./importers/index.js'),
        ]);
        // `run` has a --format of its own, and commander gives a parent every option it knows wherever
        // it stands — so what was typed for the import lands on `run`. Typed, never `run`'s default.
        const run = command.parent;
        const format =
          options.format ??
          (run?.getOptionValueSource('format') === 'cli' ? (run.opts() as { format: string }).format : undefined);
        if (format !== undefined && !(IMPORT_FORMATS as readonly string[]).includes(format)) {
          process.stderr.write(
            `Unknown --format "${format}". Use ${IMPORT_FORMATS.join(' or ')}.\n`,
          );
          process.exit(2);
          return;
        }
        if (options.check) {
          await runKeysCheck(file, format, command);
          return;
        }
        try {
          const imported = await handleRunImport({
            file,
            ...(format !== undefined ? { format: format as (typeof IMPORT_FORMATS)[number] } : {}),
            ...(options.key !== undefined ? { key: options.key } : {}),
            ...(options.name !== undefined ? { name: options.name } : {}),
            ...(options.minScore !== undefined ? { minScores: options.minScore } : {}),
            ...(options.create ? { create: true } : {}),
            ...(options.uploadConcurrency !== undefined ? { uploadConcurrency: options.uploadConcurrency } : {}),
            ...(options.timeout !== undefined ? { timeoutSec: options.timeout } : {}),
            ...(options.failOnFailures ? { failOnFailures: true } : {}),
            ...(options.repair !== undefined ? { repair: options.repair } : {}),
            ...(options.receipt !== undefined ? { receipt: options.receipt } : {}),
          });
          // After the run is sent and the summary printed: the flag changes the exit code, never what is reported.
          if (options.failOnMissingAttachments && imported.missingAttachments.length > 0) process.exitCode = 1;
          if (imported.gate === 1) process.exitCode = 1;
        } catch (err) {
          // A report we could not read is the user's to fix, and the message already names the file
          // and the line — exit 2, not the generic failure path.
          if (
            err instanceof UnknownFormatError ||
            err instanceof XmlParseError ||
            err instanceof JsonReportError ||
            err instanceof AllureReportError
          ) {
            process.stderr.write(err.message + '\n');
            process.exit(2);
            return;
          }
          await failRunCommand(err, verboseOf(command));
        }
      },
    );

  // The action of `run` refuses a stray word itself, naming the subcommands; the parser's own error would hide that.
  // After the subcommands on purpose: one created later would inherit it and drop an extra word without telling.
  runCommand.allowExcessArguments();

  program
    .command('report')
    .description('Render the most recent run in a chosen format')
    .option('--format <fmt>', RUN_FORMATS.join(' | '), 'console')
    .option('-o, --output <path>', 'Write the report to a file instead of stdout')
    .action(async (options: { format: string; output?: string }, command: Command) => {
      const globals = command.optsWithGlobals() as {
        color?: boolean;
        config?: string;
        verbose?: boolean;
      };
      const format = formatOrExit(options.format, RUN_FORMATS);
      if (format === undefined) return;
      const [{ handleReport, ReportNotFoundError }, { renderReport }, { stubbedNote }] = await Promise.all([
        import('./cli/commands/report.js'),
        import('./reporters/index.js'),
        import('./types/results.js'),
      ]);
      // A global -c points report at the run saved beside that config (its .plune/), not cwd.
      const cwd = globals.config !== undefined ? dirname(resolve(globals.config)) : process.cwd();
      try {
        const result = handleReport({ cwd });
        const text = renderReport(result, format, {
          color: globals.color !== false && shouldColor(options.output),
        });
        writeReport(text, options.output);
        // On stderr, so the report itself stays what its format says.
        const note = stubbedNote(result);
        if (note !== undefined) process.stderr.write(`${note}\n`);
      } catch (err) {
        if (err instanceof ReportNotFoundError) {
          process.stderr.write(err.message + '\n');
          process.exit(2);
          return;
        }
        await failUnexpected(err, globals.verbose === true);
      }
    });

  program
    .command('diff')
    .description('Compare two `plune run --format json` outputs and report regressions')
    .argument('<baseline>', 'Path to the baseline run JSON (e.g. from main)')
    .argument('<current>', 'Path to the current run JSON (e.g. from the PR)')
    .option('--format <fmt>', DIFF_FORMATS.join(' | '), 'console')
    .option(
      '--fail-on-regression',
      'Exit 1 when a pass→fail regression is detected, 3 when none is but an eval was not measured',
      false,
    )
    .option('--max-pass-rate-drop-percent <n>', 'Gate: the overall pass rate may drop at most n percentage points')
    .option('--max-cost-usd <n>', 'Gate: the current run may cost at most n USD')
    .option('--max-cost-increase-percent <n>', 'Gate: the cost may grow at most n percent over the baseline')
    .option('--max-tokens <n>', 'Gate: the current run may use at most n tokens (input + output)')
    .option('--waivers <file>', 'YAML file of waivers for measured gate failures')
    .option('-o, --output <path>', 'Write the diff to a file instead of stdout')
    .action(
      async (
        baseline: string,
        current: string,
        options: {
          format: string;
          failOnRegression: boolean;
          output?: string;
          maxPassRateDropPercent?: string;
          maxCostUsd?: string;
          maxCostIncreasePercent?: string;
          maxTokens?: string;
          waivers?: string;
        },
        command: Command,
      ) => {
        const verbose = (command.optsWithGlobals() as { verbose?: boolean }).verbose === true;
        const format = formatOrExit(options.format, DIFF_FORMATS);
        if (format === undefined) return;
        const [{ diffFiles, DiffInputError }, { renderDiff }, { stubbedNote }] = await Promise.all([
          import('./cli/commands/diff.js'),
          import('./reporters/diff.js'),
          import('./types/results.js'),
        ]);
        try {
          const { format: _format, output: _output, ...gateFlags } = options;
          const { diff, current: run, baseline: base } = diffFiles({ baselinePath: baseline, currentPath: current, ...gateFlags });
          writeReport(renderDiff(diff, format, run), options.output);
          for (const note of [stubbedNote(base, 'baseline'), stubbedNote(run, 'current')])
            if (note !== undefined) process.stderr.write(`${note}\n`);
          // Gating is opt-in (AC-4): the diff is always reported, and without --fail-on-regression or a gate
          // limit the exit is 0. With them: 1 for a measured failure (a regression first of all), 3 when
          // something was not measured, so there is no verdict and the run is not green either.
          // A waiver lifts a measured failure only. Input errors take the exit-2 path below.
          process.exitCode = diff.gates?.exitCode ?? 0;
        } catch (err) {
          if (err instanceof DiffInputError) {
            process.stderr.write(err.message + '\n');
            maybeStack(err, verbose);
            process.exit(2);
            return;
          }
          await failUnexpected(err, verbose);
        }
      },
    );

  program
    .command('judge-check')
    .description(
      "Compare a judge's verdicts in a saved run with a person's pass/fail labels: TPR, TNR, Cohen's kappa and its 95% interval. Local only",
    )
    .argument('<labels.jsonl>', 'The labels file: one {"eval", "vars_hash", "output_hash", "human", "by", "at"} per line')
    .option('--run <file>', 'The saved run to read', '.plune/last-run.json')
    .option('--init', 'Write the labels file to fill in from the run, one line per row with an answer', false)
    .option('--force', 'With --init: write over an existing labels file', false)
    .option('--eval <id>', 'Only this eval')
    .option('--check <n>', 'The check to compare, by its position in a row from 1 (default: the one check a model judges)')
    .option('--min-kappa <k>', "Exit 1 when an eval's kappa is below k or has no value")
    .option('--max-interval-width <w>', 'Warn when the 95% interval of kappa is wider than w (default 0.4)')
    .action(async (labels: string, options: Record<string, unknown>, command: Command) => {
      const verbose = (command.optsWithGlobals() as { verbose?: boolean }).verbose === true;
      const [{ handleJudgeCheck }, { JudgeCheckError }] = await Promise.all([
        import('./cli/commands/judge-check.js'),
        import('./judge/labels.js'),
      ]);
      try {
        process.exitCode = await handleJudgeCheck(labels, options, process.cwd(), (t) => {
          process.stdout.write(t);
        });
      } catch (err) {
        if (err instanceof JudgeCheckError) {
          process.stderr.write(err.message + '\n');
          process.exit(2);
          return;
        }
        await failUnexpected(err, verbose);
      }
    });

  program
    .command('init')
    .description('Scaffold plune.yaml (interactive), an example dataset, and .env.example')
    .option('--force', 'Overwrite existing files instead of skipping them', false)
    .option('--yes', 'Non-interactive: scaffold defaults without prompts (for CI)', false)
    .option(
      '--from-openai-eval <eval.json>',
      'Build plune.yaml from an exported OpenAI eval (the answer of GET /v1/evals/{eval_id}) and print what each grader became',
    )
    .option('--run <run.json>', 'With --from-openai-eval: one run of that eval, for the prompt and the model')
    .option('--data <rows.jsonl>', 'With --from-openai-eval: the test data, one {"item": {...}} per line')
    .action(
      async (
        options: { force: boolean; yes: boolean; fromOpenaiEval?: string; run?: string; data?: string },
        command: Command,
      ) => {
        const verbose = (command.optsWithGlobals() as { verbose?: boolean }).verbose === true;
        const [{ initCommand, initFromOpenAiEval }, { NonTtyError }] = await Promise.all([
          import('./cli/commands/init.js'),
          import('./config/errors.js'),
        ]);
        if (options.fromOpenaiEval === undefined && (options.run !== undefined || options.data !== undefined)) {
          process.stderr.write('--run and --data need --from-openai-eval <eval.json>\n');
          process.exit(2);
          return;
        }
        try {
          if (options.fromOpenaiEval !== undefined) {
            await initFromOpenAiEval({
              cwd: process.cwd(),
              force: options.force,
              evalPath: options.fromOpenaiEval,
              ...(options.run !== undefined ? { runPath: options.run } : {}),
              ...(options.data !== undefined ? { dataPath: options.data } : {}),
            });
            return;
          }
          await initCommand({ cwd: process.cwd(), force: options.force, yes: options.yes });
        } catch (err) {
          if (err instanceof Error && err.name === 'OpenAiEvalImportError') {
            process.stderr.write(err.message + '\n');
            process.exit(2);
            return;
          }
          if (err instanceof NonTtyError) {
            process.stderr.write((err as Error).message + '\n');
            process.exit(1);
            return;
          }
          await failUnexpected(err, verbose);
        }
      },
    );

  // CLOUD COMMANDS — optional, and deliberately last. They are the only commands that
  // talk to a server; everything above runs fully local, with no account and no network, and that
  // must stay true. Nothing here is loaded unless the user invokes one of these three.

  program
    .command('login')
    .description('Save your Plune API token (get one in the dashboard: Account → API tokens)')
    .option('--token <token>', 'API token (omit to paste it / pipe it via stdin)')
    .option(
      '--skip-verify',
      'Save without checking the token against the API (offline setup)',
      false,
    )
    .action(async (options: { token?: string; skipVerify: boolean }, command: Command) => {
      const verbose = (command.optsWithGlobals() as { verbose?: boolean }).verbose === true;
      const { handleLogin, reportLoginFailure } = await import('./cli/commands/login.js');
      try {
        const token = options.token ?? (await readTokenFromStdin());
        const { path, verified } = await handleLogin({ token, skipVerify: options.skipVerify });
        // Deliberately print ONLY the path, never the token — it must not surface in a terminal or log.
        process.stdout.write(
          verified
            ? `Logged in. Token checked against the API and saved to ${path}\n`
            : `Token saved to ${path} WITHOUT being checked (--skip-verify).\n`,
        );
      } catch (err) {
        const code = reportLoginFailure(err, (s) => process.stderr.write(s));
        if (code !== null) {
          maybeStack(err, verbose);
          // exitCode, not process.exit — the same undici/libuv teardown race `sync` documents.
          process.exitCode = code;
          return;
        }
        await failUnexpected(err, verbose);
      }
    });

  program
    .command('logout')
    .description('Remove the saved Plune API token')
    .action(async (_options: unknown, command: Command) => {
      const verbose = (command.optsWithGlobals() as { verbose?: boolean }).verbose === true;
      const { handleLogout } = await import('./cli/commands/logout.js');
      try {
        const { removed, path } = handleLogout();
        process.stdout.write(
          removed ? `Logged out. Removed ${path}\n` : 'Not logged in — nothing to remove.\n',
        );
      } catch (err) {
        await failUnexpected(err, verbose);
      }
    });

  // A group: `serve` hangs on it, and so does every command that tests a foreign server. Those take their connection
  // flags from `addConnectionOptions` (src/mcp-testing/connect/options.ts) and load the session inside the action.
  const mcp = program.command('mcp').description('Plune tools for AI agents over the Model Context Protocol');

  mcp
    .command('serve')
    .description('Serve the Plune tools over MCP stdio, for Claude Code, Codex and other MCP clients')
    .option('--project <id>', 'Project the tools work in (default: PLUNE_PROJECT, else the token\'s own project)')
    .option('--read-only', 'Offer only the read tools, as for a read token', false)
    .option(
      '--disable-tool <name>',
      'Switch one tool off: not listed, not found by plune_discover_tools, refused when called by its name (repeatable)',
      (val: string, prev: string[]) => [...prev, val],
      [] as string[],
    )
    .option(
      '--enable-tool <name>',
      'List a hidden tool from the start; a client whose tool list stays fixed gets every tool anyway (repeatable)',
      (val: string, prev: string[]) => [...prev, val],
      [] as string[],
    )
    .option(
      '--policy <path>',
      'Rules of what may be done without a person: a file of rules, or the rules themselves (default: PLUNE_MCP_POLICY). A write is asked about when no rule allows it',
    )
    .action(
      async (
        options: { project?: string; readOnly: boolean; disableTool: string[]; enableTool: string[]; policy?: string },
        command: Command,
      ) => {
        const verbose = (command.optsWithGlobals() as { verbose?: boolean }).verbose === true;
        const { handleMcpServe, NoSuchToolError } = await import('./cli/commands/mcp.js');
        const { PolicyError } = await import('./mcp-tools/index.js');
        const { NotLoggedInError } = await import('./cli/commands/sync.js');
        try {
          await handleMcpServe(
            {
              project: options.project,
              readOnly: options.readOnly,
              disableTool: options.disableTool,
              enableTool: options.enableTool,
              ...(options.policy === undefined ? {} : { policy: options.policy }),
            },
            { version: pkg.version },
          );
        } catch (err) {
          if (err instanceof NotLoggedInError || err instanceof NoSuchToolError || err instanceof PolicyError) {
            process.stderr.write(`plune: ${err.message}\n`);
            process.exitCode = 2;
            return;
          }
          await failUnexpected(err, verbose);
        }
      },
    );

  const checkCommand = addConnectionOptions(
    mcp
      .command('check')
      .description(
        'Check that any MCP server starts and answers: handshake, capabilities, lists, ping; exit 1 on a failure, 3 when something could not be measured',
      ),
  )
    .option('--check-timeout <duration>', 'How long one check may wait for an answer (e.g. 15s)', '15s')
    .option('--wait <duration>', 'Keep trying to reach --url for this long, for a server still starting (e.g. 20s)', '0')
    .option('--smoke', 'After the checks, call each read-only, non-destructive tool that needs no argument, with {}', false)
    .option('--smoke-limit <n>', 'Call at most this many tools', '5')
    .option('--smoke-timeout <duration>', 'How long to wait for one call (e.g. 15s)', '15s')
    .option('--budget <duration>', 'How long --smoke may take in all (e.g. 60s)', '60s')
    .option('--allow-write-calls', 'With --smoke, also call tools that are not read-only but say destructiveHint: false; never any other', false);
  addReportOptions(checkCommand).action(
      async (server: string[], options: import('./cli/commands/mcp-check.js').McpCheckFlags, command: Command) => {
        const verbose = (command.optsWithGlobals() as { verbose?: boolean }).verbose === true;
        const { handleMcpCheck } = await import('./cli/commands/mcp-check.js');
        try {
          process.exitCode = await handleMcpCheck(options, server, {
            out: (s) => process.stdout.write(s),
            err: (s) => process.stderr.write(s),
            env: process.env,
            clientVersion: pkg.version,
          });
        } catch (err) {
          await failUnexpected(err, verbose);
        }
      },
    );

  const lintCommand = addConnectionOptions(
    mcp
      .command('lint')
      .description(
        'Check the tool list of any MCP server for what confuses a model: no account, no model, exit 1 on findings at --fail-on',
      ),
  )
    .option('--fail-on <level>', 'Exit 1 on a finding of this level or above: error, warn, info or never', 'error')
    .option('--show-info', 'Show info findings too (without it they are only counted)', false)
    .option('--ignore-file <path>', 'Exceptions file (default: plune-mcp-ignore.yaml in this folder, if there is one)')
    .option('--list-rules', 'Print the rule catalog and exit, without connecting to a server', false)
    .option('--call', 'Also call each read-only, non-destructive tool that needs no argument, with {}, and check its answer', false)
    .option('--call-limit <n>', 'Call at most this many tools', '10')
    .option('--call-timeout <duration>', 'How long to wait for one call (e.g. 15s)', '15s');
  addReportOptions(lintCommand).action(async (server: string[], options: McpLintFlags, command: Command) => {
      const verbose = (command.optsWithGlobals() as { verbose?: boolean }).verbose === true;
      const { handleMcpLint } = await import('./cli/commands/mcp-lint.js');
      try {
        process.exitCode = await handleMcpLint(options, server, {
          out: (s) => process.stdout.write(s),
          err: (s) => process.stderr.write(s),
          env: process.env,
          cwd: process.cwd(),
          clientVersion: pkg.version,
        });
      } catch (err) {
        await failUnexpected(err, verbose);
      }
    });

  addConnectionOptions(
    mcp
      .command('snapshot')
      .description(
        'Write the contract of any MCP server (tools, resources, resource templates, prompts, capabilities) as stable JSON: exit 2 when a declared list cannot be read, 3 when the server lists nothing',
      ),
  )
    .option('--out <path>', 'Write the snapshot to this file, whole or not at all (default: stdout)')
    .option('--push', 'Send the snapshot to the platform (nothing is sent without this flag); needs --server or --server-name')
    .option('--server <id>', "--push: the id of the platform's MCP server")
    .option('--server-name <name>', "--push: the platform's MCP server by name; added on the first push")
    .option('--environment <text>', '--push: where the server was running (ci, staging); kept with the snapshot, not part of the contract')
    .action(async (server: string[], options: McpSnapshotFlags, command: Command) => {
      const verbose = (command.optsWithGlobals() as { verbose?: boolean }).verbose === true;
      const { handleMcpSnapshot } = await import('./cli/commands/mcp-snapshot.js');
      try {
        process.exitCode = await handleMcpSnapshot(options, server, {
          out: (s) => process.stdout.write(s),
          err: (s) => process.stderr.write(s),
          env: process.env,
          cwd: process.cwd(),
          clientVersion: pkg.version,
        });
      } catch (err) {
        await failUnexpected(err, verbose);
      }
    });

  const diffCommand = addConnectionOptions(
    mcp
      .command('diff')
      .description(
        'Compare a contract snapshot with another snapshot file or a live server (after --): every change breaking, non-breaking or informational, exit 1 at --fail-on',
      )
      .argument('<baseline>', 'The snapshot file to compare with'),
  )
    .option('--fail-on <level>', 'Exit 1 on a change of this class: breaking, any (not classified too) or none', 'breaking');
  addReportOptions(diffCommand).action(async (baseline: string, rest: string[], options: McpDiffFlags, command: Command) => {
      const verbose = (command.optsWithGlobals() as { verbose?: boolean }).verbose === true;
      const { handleMcpDiff, diffOperands } = await import('./cli/commands/mcp-diff.js');
      const { reportFailure } = await import('./cli/commands/mcp-snapshot.js');
      const io = {
        out: (s: string) => process.stdout.write(s),
        err: (s: string) => process.stderr.write(s),
        env: process.env,
        cwd: process.cwd(),
        clientVersion: pkg.version,
      };
      try {
        // Commander drops the `--`; the arguments as parsed (kept on the root, untyped) say where it was.
        let root: Command = command;
        while (root.parent !== null) root = root.parent;
        const rawArgs = (root as unknown as { rawArgs?: string[] }).rawArgs ?? process.argv;
        let operands;
        try {
          operands = diffOperands([baseline, ...rest], rawArgs);
        } catch (err) {
          process.exitCode = reportFailure('diff', err, io);
          return;
        }
        process.exitCode = await handleMcpDiff(options, operands, io);
      } catch (err) {
        await failUnexpected(err, verbose);
      }
    });

  addConnectionOptions(
    mcp
      .command('pin')
      .description(
        'Pin the tools, prompts and resource templates of any MCP server in a lock file once you have read them in full; --check compares a live server with the file (exit 1 on a difference, 3 when nothing could be compared), --stability asks for the tool list several times',
      ),
  )
    .option('--check', 'Compare the live server with the lock file and write nothing: exit 0 the same, 1 a difference, 2 a usage error, 3 not measured', false)
    .option('--stability', 'Ask for tools/list several times in one session and once in a new one: exit 1 when the list changed unannounced', false)
    .option('--yes', 'Approve what is shown without asking; without it and without a terminal nothing is written', false)
    .option('--lock <path>', 'The lock file', 'plune-mcp.lock.json')
    .option('--name <label>', "The server's entry in the lock file (default: the name the server gives itself)")
    .option('--format <format>', 'With --check or --stability: human or json', 'human')
    .option('--times <n>', 'With --stability: how many times to ask in the first session', '3')
    .option('--pause <duration>', 'With --stability: the pause between two requests (e.g. 1s)', '1s')
    .option('--wait <duration>', 'With --stability: how long to listen for notifications/tools/list_changed after the last request (e.g. 2s)', '2s')
    .action(async (server: string[], options: McpPinFlags, command: Command) => {
      const verbose = (command.optsWithGlobals() as { verbose?: boolean }).verbose === true;
      const { handleMcpPin } = await import('./cli/commands/mcp-pin.js');
      try {
        process.exitCode = await handleMcpPin(options, server, {
          out: (s) => process.stdout.write(s),
          err: (s) => process.stderr.write(s),
          env: process.env,
          cwd: process.cwd(),
          clientVersion: pkg.version,
          interactive: process.stdin.isTTY === true && process.stderr.isTTY === true,
          confirm: async (question) => {
            const { createInterface } = await import('node:readline/promises');
            const rl = createInterface({ input: process.stdin, output: process.stderr });
            try {
              return /^y(es)?$/i.test((await rl.question(question)).trim());
            } finally {
              rl.close();
            }
          },
        });
      } catch (err) {
        await failUnexpected(err, verbose);
      }
    });

  const repeat = (value: string, previous: string[] | undefined) => [...(previous ?? []), value];
  addConnectionOptions(
    mcp
      .command('conformance')
      .description(
        'Check any MCP server against the specification, check by check, with a score: exit 1 on a failed MUST, 3 when conformance is not established',
      ),
  )
    .option('--suite <suite>', 'protocol (default), oauth, tasks or apps; repeatable', repeat)
    .option('--check <id>', 'Run only this check; repeatable', repeat)
    .option('--protocol-version <revision>', 'The revision to check against, or auto (the one the server answers with)', 'auto')
    .option('--profile <version>', 'The score profile: 2026-11.4 (default, with the 2026-07-28 checks), 2026-11.3 (the score before them) or 2026-11.2 (before the Streamable HTTP checks)')
    .option('--format <format>', 'What to print: human or json', 'human')
    .option('--reporter <reporter>', 'junit-xml: a bare --out <path> is written as JUnit XML instead of JSON')
    .option(
      '--out <[format=]path>',
      'Also write the result to this file, as json or junit-xml (default json); repeatable, one run for every file, secrets masked',
      repeat,
    )
    .option('--list-checks', 'Print the check catalog and exit, without connecting to a server', false)
    .option('--explain <id>', 'Print the full catalog entry of one check and exit')
    .option('--fixture <file>', 'A JSON list of { tool, arguments }: the only tools the run calls, for the checks of tool results')
    .option('--config <file>', 'The oauth suite: a JSON file, or a YAML file when its name ends in .yaml or .yml, of how the run may sign in (secrets by the name of an environment variable). Dynamic registration makes a client on the authorization server and is off unless registration.allowClientCreation is true; the client is deleted afterwards when the server allows it, else the result names the client that remains, or says that a client may have been created and could not be named. Nothing guarantees that no client is left: up to 2 are made per revision, up to 4 in a run of both. An interrupted run (Ctrl-C) leaves the client it was making')
    .option('--allow-origin <origin>', 'The oauth suite: ask this origin too, though it is not the origin of the server; repeatable', repeat)
    .action(async (server: string[], options: import('./cli/commands/mcp-conformance.js').McpConformanceFlags, command: Command) => {
      const verbose = (command.optsWithGlobals() as { verbose?: boolean }).verbose === true;
      const { handleMcpConformance } = await import('./cli/commands/mcp-conformance.js');
      // Commander gives a --config written after the subcommand to the program's global -c/--config: read it here.
      const given = configFlagValues(rawArgsOf(command.parent?.parent ?? {}), ['mcp', 'conformance']).after.at(-1);
      const flags = given === undefined ? options : { ...options, config: given };
      try {
        process.exitCode = await handleMcpConformance(flags, server, {
          out: (s) => process.stdout.write(s),
          err: (s) => process.stderr.write(s),
          env: process.env,
          cwd: process.cwd(),
          clientVersion: pkg.version,
        });
      } catch (err) {
        await failUnexpected(err, verbose);
      }
    });

  addConnectionOptions(
    mcp
      .command('scan')
      .description(
        'Scan the data of MCP servers for what a model or a person cannot see: descriptions, a pin file, client configuration, tools across servers. Static: no probe is sent. Exit 0 no finding that gates, 1 a finding at --fail-on, 2 usage, 3 not measured',
      ),
  )
    .option('--snapshot <[label=]file>', 'A snapshot file (plune mcp snapshot); repeatable; the label names the server (needed for the cross rules)', repeat)
    .option('--config <file>', 'A client configuration file to read (its commands are never run); repeatable', repeat)
    .option('--client <client>', 'claude-code, cursor or vscode: the format of --config, or the project file of that client in this folder')
    .option('--pin-file <file>', 'The lock file of plune mcp pin: a snapshot is compared with it')
    .option('--only <groups>', 'Only these groups: descriptions, pins, config, cross, active (repeat or comma)', repeat)
    .option('--skip <groups>', 'Leave these groups out', repeat)
    .option('--active', 'Active probes against a server that is yours: only the calls in --probes, with consent and a budget. Without --probes, or if one does not run, exit 3', false)
    .option('--probes <file>', 'With --active: the JSON file of the calls a probe may make (id, tool, arguments, as, expect)')
    .option('--confirm-host <host>', 'With --active: the host of a --url that is not on this machine, exactly as the URL has it; without it nothing is sent')
    .option('--yes', 'With --active: let a probe start the command of a stdio server (printed first, secrets masked); the authentication probes are not applicable on stdio, the malformed and fetch probes run, and the child is stopped on every way out', false)
    .option('--max-calls <n>', 'With --active: at most this many tools/call (default 8)')
    .option('--max-requests <n>', 'With --active: at most this many requests of any kind (default 40)')
    .option('--journal <file>', 'With --active: write every frame the probes send and every answer here, one JSON line each, with no token and no response body')
    .option('--import-conformance <file>', 'Show the rows of a report of plune mcp conformance in the summary, as imported (they are not findings and do not change the exit code)')
    .option('--token-env <name>', 'With --active: the variable that holds the token of account A')
    .option('--other-token-env <name>', 'With --active: the variable that holds the token of account B')
    .option('--fail-on <level>', 'Exit 1 on a finding that gates at this level or above: error, warn or never', 'error')
    .option('--gate-heuristics', 'Let heuristic findings change the exit code too (not recommended: they are advice by construction)', false)
    .option('--allow-partial', 'Exit 0 when only part of what was asked for ran (the report says so); never when nothing ran', false)
    .option('--ignore-file <path>', 'Exceptions file (default: plune-mcp-scan-ignore.yaml in this folder, if there is one)')
    .option('--allow-long-exceptions', 'Accept an exception that lasts more than 180 days', false)
    .option('--allow-host <host>', 'A host a server address may name; without any, scan/cfg/foreign-host is not evaluated; repeatable', repeat)
    .option('--allow-package <name>', 'A package a launcher may start; without any, scan/cfg/package-not-allowed is not evaluated; repeatable', repeat)
    .option('--save-snapshot <file>', 'With a live server: write its snapshot here, so a finding has a line to point at')
    .option('--format <format>', 'What to print: human, json, github or sarif', 'human')
    .option('--reporter <reporter>', 'junit-xml: a bare --out <path> is written as JUnit XML instead of JSON')
    .option('--out <[format=]path>', 'Also write the report to this file, as json, junit-xml or sarif (default json); repeatable', repeat)
    .action(async (server: string[], options: import('./cli/commands/mcp-scan.js').McpScanFlags, command: Command) => {
      const verbose = (command.optsWithGlobals() as { verbose?: boolean }).verbose === true;
      const { handleMcpScan } = await import('./cli/commands/mcp-scan.js');
      // Commander gives every --config written after the subcommand to the program's global -c/--config: read them here.
      const given = configFlagValues(rawArgsOf(command.parent?.parent ?? {}), ['mcp', 'scan']).after;
      const flags = given.length === 0 ? options : { ...options, config: given };
      try {
        process.exitCode = await handleMcpScan(flags, server, {
          out: (s) => process.stdout.write(s),
          err: (s) => process.stderr.write(s),
          env: process.env,
          cwd: process.cwd(),
          clientVersion: pkg.version,
        });
      } catch (err) {
        await failUnexpected(err, verbose);
      }
    });

  program
    .command('sync')
    .description('Upload your latest local run to the Plune platform (POST /v1/runs)')
    .option('--file <path>', 'Sync a specific run JSON instead of .plune/last-run.json')
    .option('--fail-on-failures', `${FAIL_ON_FAILURES}; read with one GET of the run's summary after the upload`, false)
    .action(async (options: { file?: string; failOnFailures: boolean }, command: Command) => {
      const globals = command.optsWithGlobals() as { config?: string; verbose?: boolean };
      const verbose = globals.verbose === true;
      const { handleSync, reportSyncFailure } = await import('./cli/commands/sync.js');
      // Mirror `report`: a global -c points sync at the run saved beside that config, else cwd.
      const cwd = globals.config !== undefined ? dirname(resolve(globals.config)) : process.cwd();
      try {
        const { id, url, gate, jobProblem } = await handleSync({
          cwd,
          ...(options.file !== undefined ? { file: options.file } : {}),
          ...(options.failOnFailures ? { failOnFailures: true } : {}),
        });
        // Print only the id + read-back URL — never the token.
        process.stdout.write(`Synced run ${id} → ${url}\n`);
        if (jobProblem !== undefined) {
          process.stderr.write(`plune: could not report this sync to the job queue (${jobProblem}) — the run is uploaded.\n`);
        }
        if (gate !== undefined) {
          process.stdout.write(`${gate.line}\n`);
          process.exitCode = gate.code;
        }
      } catch (err) {
        const code = reportSyncFailure(err, (s) => process.stderr.write(s));
        if (code !== null) {
          maybeStack(err, verbose);
          // exitCode (not process.exit): let the event loop drain the fetch socket first — a hard exit
          // here races undici's async teardown and trips a libuv assertion on Windows.
          process.exitCode = code;
          return;
        }
        await failUnexpected(err, verbose);
      }
    });

  program
    .command('ingest')
    .argument('[dir]', 'A Cairn run directory; omit it for the newest run under ./runs')
    .description('Record a Cairn run in Plune — generated cases arrive as review proposals')
    .action(async (dir: string | undefined, _options: unknown, command: Command) => {
      const globals = command.optsWithGlobals() as { verbose?: boolean };
      const verbose = globals.verbose === true;
      const { handleIngest, reportIngestFailure, formatIngestResult } =
        await import('./cli/commands/ingest.js');
      try {
        // Spread rather than `{ dir }`: under `exactOptionalPropertyTypes` an explicit `undefined`
        // is not the same as an absent key, and absent is what "look it up yourself" means here.
        const result = await handleIngest({ ...(dir !== undefined ? { dir } : {}) });
        process.stdout.write(formatIngestResult(result));
        if (result.jobProblem !== undefined) {
          process.stderr.write(`plune: could not report this ingest to the job queue (${result.jobProblem}) — the run is recorded.\n`);
        }
      } catch (err) {
        const code = reportIngestFailure(err, (s) => process.stderr.write(s));
        if (code !== null) {
          maybeStack(err, verbose);
          // exitCode, not process.exit — the same undici/libuv teardown race `sync` documents.
          process.exitCode = code;
          return;
        }
        await failUnexpected(err, verbose);
      }
    });

  program
    .command('pull')
    .argument('[file]', 'Where to write the document (default: plune/cases.md)')
    .description(
      "Write the project's test cases as one Markdown document (GET /v1/test-cases/markdown)",
    )
    .option('--suite <id>', 'Only this suite or folder and what is under it')
    .option('--force', 'Overwrite the file even when git says it has uncommitted changes', false)
    .action(
      async (
        file: string | undefined,
        options: { suite?: string; force: boolean },
        command: Command,
      ) => {
        const verbose = (command.optsWithGlobals() as { verbose?: boolean }).verbose === true;
        const { handlePull, reportCasesFailure } = await import('./cli/commands/cases.js');
        try {
          const result = await handlePull({
            ...(file !== undefined ? { file } : {}),
            ...(options.suite !== undefined ? { suiteId: options.suite } : {}),
            force: options.force,
          });
          process.stdout.write(`Pulled ${result.cases} case(s) → ${result.file}\n`);
        } catch (err) {
          const code = reportCasesFailure(err, (s) => process.stderr.write(s));
          if (code !== null) {
            maybeStack(err, verbose);
            // exitCode, not process.exit — the same undici/libuv teardown race `sync` documents.
            process.exitCode = code;
            return;
          }
          await failUnexpected(err, verbose);
        }
      },
    );

  program
    .command('push')
    .argument('[file]', 'The document to send (default: plune/cases.md)')
    .description(
      'Send a Markdown document of test cases back to Plune (POST /v1/test-cases/markdown)',
    )
    .option('--dry-run', 'Show what would change and write nothing', false)
    .action(async (file: string | undefined, options: { dryRun: boolean }, command: Command) => {
      const verbose = (command.optsWithGlobals() as { verbose?: boolean }).verbose === true;
      const { handlePush, formatReport, reportCasesFailure } =
        await import('./cli/commands/cases.js');
      try {
        const report = await handlePush({
          ...(file !== undefined ? { file } : {}),
          dryRun: options.dryRun,
        });
        process.stdout.write(formatReport(report));
        // Refusals are inside the 200 report, not a status code — so the exit code carries them.
        if (report.refused.length > 0) process.exitCode = 4;
      } catch (err) {
        const code = reportCasesFailure(err, (s) => process.stderr.write(s));
        if (code !== null) {
          maybeStack(err, verbose);
          process.exitCode = code;
          return;
        }
        await failUnexpected(err, verbose);
      }
    });

  program
    .command('cases')
    .description('Cases keyed to the tests a suite already has')
    .command('link')
    .argument('<report>', 'The report whose tests the cases are for: a JUnit XML file or folder, or any report `plune run import` reads')
    .requiredOption(
      '--from <file>',
      'A JSON list of cases, one per test: { "key", "description", "title"?, "steps"?, "expected"?, "caseId"? }. "key" is the key `plune run import --check` prints; "caseId" adds the key to that case instead of creating one',
    )
    .option('--format <fmt>', 'The report format, as for `plune run import`; detected when omitted')
    .option('--yes', 'Write; without it only shows what would be written', false)
    .description(
      "Find each test's case by the key the import sends; create the case with that key when none has it (or add the key to --from's caseId, keeping its other keys). A case that exists is left as it is. Dry run unless --yes",
    )
    .action(async (report: string, options: { from: string; format?: string; yes: boolean }, command: Command) => {
      const { handleCasesLink } = await import('./cli/commands/case-keys.js');
      try {
        const { outcomes } = await handleCasesLink({
          file: report,
          from: options.from,
          yes: options.yes,
          userAgent: `plune-cli/${pkg.version}`,
          ...(options.format !== undefined ? { format: options.format as never } : {}),
        });
        // Refused entries and keys held by another case are the caller's to act on, like push's refusals.
        if (outcomes.some((o) => o.action === 'refused' || o.action === 'owned')) process.exitCode = 4;
      } catch (err) {
        await failCaseKeys(err, (command.optsWithGlobals() as { verbose?: boolean }).verbose === true);
      }
    });

  const requirementsCommand = program
    .command('requirements')
    .description('Requirements on the platform — import them, or their links to tests, from a Markdown file');

  requirementsCommand
    .command('import')
    .argument('<file>', 'A Markdown file (UTF-8, at most 1 MiB)')
    .description(
      'Import requirements from a Markdown file. With no mapping flags it lists the tables and sections found; with them it is a dry run until --yes',
    )
    .option(
      '--table <n|spec>',
      'Read the table with this number (from the list); repeat as --table "<n>:key=ID,text=Requirement,fixed-category=functional" for several tables',
      (value: string, previous: string[] = []) => [...previous, value],
    )
    .option('--key-column <header>', 'Table: the column holding the requirement key')
    .option('--title-column <header>', 'Table: the column holding the title')
    .option('--text-column <header>', 'Table: one text column; the title is its first line (not with --title-column)')
    .option('--description-column <header>', 'Table: the description column')
    .option('--priority-column <header>', 'Table: the priority column')
    .option('--category-column <header>', 'Table: the category column')
    .option('--type-column <header>', 'Table: the type column')
    .option('--status-column <header>', 'Table: the status column (draft, active or done)')
    .option('--criteria-column <header>', 'Table: the acceptance criteria column')
    .option('--map-priority <pairs>', 'Rename priority values, e.g. "Critical=Must-have,High=Should-have"')
    .option('--map-category <pairs>', 'Table: rename category values, e.g. "Quality=non-functional"')
    .option('--sections <heading|n>', 'Read the section with this heading or number (from the list)')
    .option('--unit <unit>', 'Sections: bullets or subheadings (default: sub-headings if it has any)')
    .option('--key-prefix <text>', 'Sections: text a bullet or sub-heading starts with that carries its key')
    .option('--priority-from <source>', 'Sections: subheading — bullets take their sub-heading as priority')
    .option('--type <type>', 'What a row without a type becomes: user_story, feature or epic')
    .option('--project <id>', 'The project (default: PLUNE_PROJECT, else the only project of the account)')
    .option('--yes', 'Write it. Without it the import is a dry run', false)
    .option('--json', 'Print the platform’s answer as JSON', false)
    .action(async (file: string, options: ImportFlags, command: Command) => {
      const verbose = (command.optsWithGlobals() as { verbose?: boolean }).verbose === true;
      const { handleRequirementsImport, formatDiscover, formatReport, reportRequirementsImportFailure } =
        await import('./cli/commands/requirements-import.js');
      try {
        const res = await handleRequirementsImport({ file, ...options });
        if (options.json === true) {
          process.stdout.write(JSON.stringify(res.step === 'discover' ? res.result : res.report, null, 2) + '\n');
        } else {
          process.stdout.write(res.step === 'discover' ? formatDiscover(file, res.result) : formatReport(res.report));
        }
      } catch (err) {
        const code = reportRequirementsImportFailure(err, (s) => process.stderr.write(s));
        if (code !== null) {
          maybeStack(err, verbose);
          process.exitCode = code;
          return;
        }
        await failUnexpected(err, verbose);
      }
    });

  requirementsCommand
    .command('links')
    .argument('<file>', 'A Markdown file with a traceability matrix (UTF-8, at most 1 MiB)')
    .description(
      'Import a traceability matrix (requirement key -> test) as links. With no flags it lists the tables found; with them it is a dry run until --yes',
    )
    .option('--table <n>', 'The table with the matrix (its number from the list)')
    .option('--requirement-column <header>', 'The column holding the requirement keys')
    .option('--test-column <header>', 'The column holding the tests: an exact case title or a source path, one per line')
    .option('--separator <text>', 'Splits a requirement cell into several keys, 1 to 3 characters (default ",")')
    .option('--project <id>', 'The project (default: PLUNE_PROJECT, else the only project of the account)')
    .option('--yes', 'Write it. Without it the import is a dry run', false)
    .option('--json', 'Print the platform’s answer as JSON', false)
    .option('--fail-on-unmatched', 'Exit 1 when any requirement or test of the matrix matched nothing', false)
    .action(async (file: string, options: LinksFlags & { failOnUnmatched?: boolean }, command: Command) => {
      const verbose = (command.optsWithGlobals() as { verbose?: boolean }).verbose === true;
      const { handleRequirementsLinks, formatLinksDiscover, formatLinks } = await import('./cli/commands/requirements-links.js');
      const { reportRequirementsImportFailure } = await import('./cli/commands/requirements-import.js');
      try {
        const res = await handleRequirementsLinks({ file, ...options });
        if (options.json === true) {
          process.stdout.write(JSON.stringify(res.step === 'discover' ? res.result : res.report, null, 2) + '\n');
        } else {
          process.stdout.write(res.step === 'discover' ? formatLinksDiscover(file, res.result) : formatLinks(res.report));
        }
        if (options.failOnUnmatched === true && res.step === 'links' && res.report.summary.unmatched > 0) process.exitCode = 1;
      } catch (err) {
        const code = reportRequirementsImportFailure(err, (s) => process.stderr.write(s));
        if (code !== null) {
          maybeStack(err, verbose);
          process.exitCode = code;
          return;
        }
        await failUnexpected(err, verbose);
      }
    });

  // Exit codes of its own: 2 is «the time is out», so every error is 1, those of the option parser too.
  const questionsCommand = program
    .command('questions')
    .description('Questions agents asked people in Plune — read them, or wait for the answers. A person answers in Plune, never from here')
    .exitOverride((err) => process.exit(err.exitCode === 0 ? 0 : 1));
  const anId = (v: string): string => {
    // An unset variable in a script (`--run "$RUN"`) would otherwise select the whole project.
    if (v.trim() === '') throw new InvalidArgumentError('it is empty.');
    return v.trim();
  };
  const questionsAction = async (command: Command, act: (questions: typeof import('./cli/commands/questions.js')) => Promise<void>): Promise<void> => {
    const [questions, { NoTokenError, RunCommandError }] = await Promise.all([import('./cli/commands/questions.js'), import('./cli/commands/run-lifecycle.js')]);
    const verbose = (command.optsWithGlobals() as { verbose?: boolean }).verbose === true;
    try {
      await act(questions);
    } catch (err) {
      if (!(err instanceof NoTokenError) && !(err instanceof RunCommandError)) return failUnexpected(err, verbose);
      process.stderr.write(err.message + '\n');
      maybeStack(err, verbose);
      process.exitCode = 1;
    }
  };

  questionsCommand
    .command('list')
    .description('Show the questions, newest first: kind, state, first line and link of each')
    .option('--run <id>', 'Only questions about the results of this run', anId)
    .option('--mission <id>', 'Only questions of this mission', anId)
    .option('--state <state>', 'pending | answered | rejected (default: every state)', (v: string) => {
      if (v !== 'pending' && v !== 'answered' && v !== 'rejected') throw new InvalidArgumentError('pending, answered or rejected.');
      return v;
    })
    .option('--json', 'Print { "questions": [{ id, kind, state, text, url }] }')
    .action((options: { run?: string; mission?: string; state?: 'pending' | 'answered' | 'rejected'; json?: boolean }, command: Command) =>
      questionsAction(command, ({ handleQuestionsList }) => handleQuestionsList(options)),
    );

  questionsCommand
    .command('wait')
    .description('Wait until a person has answered or rejected every question. Exit 0 when nothing waits, 2 when the time is out, 1 on an error')
    .option('--run <id>', 'Only questions about the results of this run', anId)
    .option('--mission <id>', 'Only questions of this mission', anId)
    .option('--state <state>', 'pending, the only state there is to wait for, and the default', (v: string) => {
      if (v !== 'pending') throw new InvalidArgumentError('only pending questions are waited for; see the others with plune questions list.');
      return v;
    })
    .option('--timeout <minutes>', 'Stop waiting after this many whole minutes (default: no limit)', (v: string) => {
      if (!/^\d+$/.test(v) || Number(v) < 1 || Number(v) > 43_200) throw new InvalidArgumentError('a whole number of minutes from 1 to 43200.');
      return Number(v);
    })
    .option('--json', 'Print { "outcome": "settled" | "timeout", "questions": [...] } at the end; the progress goes to stderr either way')
    .action(({ timeout, run, mission, json }: { run?: string; mission?: string; timeout?: number; json?: boolean }, command: Command) =>
      questionsAction(command, async ({ handleQuestionsWait }) => {
        const outcome = await handleQuestionsWait({
          ...(run !== undefined ? { run } : {}),
          ...(mission !== undefined ? { mission } : {}),
          ...(json !== undefined ? { json } : {}),
          ...(timeout !== undefined ? { timeoutMinutes: timeout } : {}),
        });
        if (outcome === 'timeout') process.exitCode = 2;
      }),
    );

  const permitsCommand = program
    .command('permits')
    .description('What people allowed an agent to do in Plune — take it to Cairn as a file, and report what was used');
  const permitsAction = async (command: Command, act: (permits: typeof import('./cli/commands/permits.js')) => Promise<void>): Promise<void> => {
    const [permits, { NoTokenError, RunCommandError }] = await Promise.all([import('./cli/commands/permits.js'), import('./cli/commands/run-lifecycle.js')]);
    const verbose = (command.optsWithGlobals() as { verbose?: boolean }).verbose === true;
    try {
      await act(permits);
    } catch (err) {
      const fixable = err instanceof NoTokenError || err instanceof permits.PermitsFileError;
      if (!fixable && !(err instanceof RunCommandError)) return failUnexpected(err, verbose);
      process.stderr.write(err.message + '\n');
      maybeStack(err, verbose);
      process.exitCode = fixable ? 2 : 1;
    }
  };

  permitsCommand
    .command('pull')
    .description('Write the permits that apply now to the file Cairn reads, an empty list when there are none. The permits expire: pull before each run, and do not commit the file')
    .option('--out <file>', 'The file to write, over what it holds (default: plune/permits.json)', anId)
    .option('--json', 'Print { "file", "permits": [...] }')
    .action((options: { out?: string; json?: boolean }, command: Command) => permitsAction(command, ({ handlePermitsPull }) => handlePermitsPull(options)));

  permitsCommand
    .command('report')
    .argument('<file>', 'permits-used.json of a Cairn run (runs/<id>/permits-used.json)')
    .description('Tell Plune which permits a Cairn run used. Needs a token with the write scope; the same file sent again counts once. Exit 1 when a use is not on record: its permit was revoked, has expired or has no uses left')
    .option('--json', 'Print { "file", "complete", "uses": [{ permit, at, method, url, outcome, usesLeft }] }')
    .action((file: string, options: { json?: boolean }, command: Command) =>
      permitsAction(command, async ({ handlePermitsReport }) => {
        if (!(await handlePermitsReport(file, options))) process.exitCode = 1;
      }),
    );

  const planCommand = program
    .command('plan')
    .description('Test plans on the platform — what a plan collects, as something a runner can take');

  planCommand
    .command('grep')
    .argument('<id>', 'The plan')
    .description(
      "Print the plan's cases as one --grep pattern for the runner (GET /v1/plans/:id/cases)",
    )
    .action(async (id: string, _options: Record<string, never>, command: Command) => {
      const verbose = (command.optsWithGlobals() as { verbose?: boolean }).verbose === true;
      const { handlePlanGrep } = await import('./cli/commands/plan.js');
      const { reportCasesFailure } = await import('./cli/commands/cases.js');
      try {
        const out = await handlePlanGrep({ planId: id });
        // The pattern alone on stdout, so `--grep "$(plune plan grep <id>)"` gets nothing else.
        process.stdout.write(out.pattern + '\n');
        process.stderr.write(
          out.cases === 0
            ? 'plune: the plan matches no case — the pattern matches nothing.\n'
            : `plune: ${out.cases} case(s) in the plan, ${out.keyed} with a test key; the rest by title.\n`,
        );
      } catch (err) {
        const code = reportCasesFailure(err, (s) => process.stderr.write(s));
        if (code !== null) {
          maybeStack(err, verbose);
          process.exitCode = code;
          return;
        }
        await failUnexpected(err, verbose);
      }
    });

  program
    .command('verify')
    .description(
      "Compare the project's automated cases with the Playwright tests in the code, read-only — both sides of the drift, nothing written; Playwright loads the project's config and tests to list them",
    )
    .option('--from <file>', 'A saved `playwright test --list --reporter=json` document instead of running Playwright')
    .option('--playwright-config <path>', 'Passed to `playwright test --config`')
    .option('--json', 'Print the report as JSON', false)
    .option('--fail-on-drift', 'Exit 1 when either side has something the other lacks', false)
    .action(
      async (
        options: { from?: string; playwrightConfig?: string; json: boolean; failOnDrift: boolean },
        command: Command,
      ) => {
        const verbose = verboseOf(command);
        const { handleVerify, formatVerify } = await import('./cli/commands/verify.js');
        const { reportCasesFailure } = await import('./cli/commands/cases.js');
        try {
          const report = await handleVerify({
            ...(options.from === undefined ? {} : { from: options.from }),
            ...(options.playwrightConfig === undefined ? {} : { playwrightConfig: options.playwrightConfig }),
          });
          process.stdout.write(options.json ? JSON.stringify(report, null, 2) + '\n' : formatVerify(report));
          if (options.failOnDrift && report.onlyInPlatform.length + report.onlyInCode.length > 0) process.exitCode = 1;
        } catch (err) {
          const code = reportCasesFailure(err, (s) => process.stderr.write(s));
          if (code !== null) {
            maybeStack(err, verbose);
            process.exitCode = code;
            return;
          }
          await failUnexpected(err, verbose);
        }
      },
    );

  program
    .command('automate')
    .argument('[caseId]', 'The case to automate: its id in Plune (not with --run)')
    .argument('[cairnArgs...]', 'Passed to `cairn automate`, after `--` (for example -- --validate --session myapp)')
    .description(
      "Run Cairn's `automate` on a case from Plune and print the code it wrote as a diff — the repo is not touched",
    )
    .option('--repo <dir>', 'Where Cairn runs (its .env, knowledge/ and .auth/); default: the current directory')
    .option('--cairn <path>', "Cairn's executable, or its .js entry point (default: cairn on PATH)")
    .option('--url <url>', "The app's address, which the case does not carry")
    .option('--send', 'Also put the code in the review queue as an automation proposal (POST /v1/review-items/automations)', false)
    .option(
      '--task <id>',
      "Write the code into the task's own worktree instead: branch automation/<id> from origin's default branch, outside the checkout, as a draft commit",
    )
    .option('--push', 'With --task: push the branch to origin; this flag is the confirmation, without it nothing is pushed', false)
    .option(
      '--run',
      "With --task: run the task's tests with the project's confirmed run configuration, in the task worktree, and record the result as a new run",
      false,
    )
    .option('--worktree <dir>', "With --run: the task's worktree, when it is not where --task put it")
    .action(
      async (
        caseId: string | undefined,
        cairnArgs: string[],
        options: { repo?: string; cairn?: string; url?: string; send: boolean; task?: string; push: boolean; run: boolean; worktree?: string },
        command: Command,
      ) => {
        const verbose = verboseOf(command);
        const { handleAutomate, reportAutomateFailure, automationProposal, sendAutomation, formatSent, applyToTaskWorktree, runAutomationTask } =
          await import('./cli/commands/automate.js');
        if (options.run) {
          // The run reads the task and its worktree, never a case: Cairn does not start.
          if (options.task === undefined || caseId !== undefined || options.send || options.push) {
            process.stderr.write('--run goes with --task <id> alone: no case, no --send, no --push.\n');
            process.exitCode = 2;
            return;
          }
          try {
            const out = await runAutomationTask({
              taskId: options.task,
              ...(options.repo === undefined ? {} : { repo: options.repo }),
              ...(options.worktree === undefined ? {} : { worktree: options.worktree }),
            });
            // A run that changed its tests recorded nothing; a recorded red run fails the command too.
            if (!out.recorded || out.outcomes.some((o) => o.status === 'failed')) process.exitCode = 1;
          } catch (err) {
            const code = reportAutomateFailure(err, (s) => process.stderr.write(s));
            if (code !== null) {
              maybeStack(err, verbose);
              process.exitCode = code;
              return;
            }
            await failUnexpected(err, verbose);
          }
          return;
        }
        if (caseId === undefined) {
          process.stderr.write('plune automate needs a case id (or --task <id> --run).\n');
          process.exitCode = 2;
          return;
        }
        if (options.push && options.task === undefined) {
          process.stderr.write('--push needs --task: only a task branch is pushed.\n');
          process.exitCode = 2;
          return;
        }
        try {
          const out = await handleAutomate({
            caseId,
            cairnArgs,
            ...(options.repo === undefined ? {} : { repo: options.repo }),
            ...(options.cairn === undefined ? {} : { cairn: options.cairn }),
            ...(options.url === undefined ? {} : { url: options.url }),
            withCairnVersion: options.send,
          });
          if (options.task === undefined) {
            // The diff alone on stdout, so `plune automate <id> > case.diff` and `git apply` take it as it is.
            process.stdout.write(out.diff);
          } else {
            const { formatDiffSummary, pushTaskBranch, cleanupTaskWorktree } = await import('./automation/worktree.js');
            const { worktree, result } = applyToTaskWorktree(options.repo ?? process.cwd(), options.task, out.files);
            process.stdout.write(result.diff);
            process.stderr.write(formatDiffSummary(result));
            if (result.commit !== undefined)
              process.stderr.write(`Draft commit on ${worktree.branch} (from ${worktree.baseRef}) in ${worktree.path}.\n`);
            if (options.push) pushTaskBranch(worktree, { confirmed: true });
            const cleanup = cleanupTaskWorktree(worktree);
            process.stderr.write(cleanup.removed ? 'Worktree removed: it holds nothing that origin lacks.\n' : `${cleanup.reason}\n`);
          }
          process.stderr.write(`${out.files.length} file(s) from Cairn for '${out.case.title}'.\n`);
          if (!options.send) {
            process.stderr.write('Not queued: pass --send to put it in the review queue.\n');
            return;
          }
          // The same files the diff shows; the bounds are checked before anything is sent.
          const sent = await sendAutomation(automationProposal(out, pkg.version));
          process.stderr.write(formatSent(sent, out.case.title));
        } catch (err) {
          const code = reportAutomateFailure(err, (s) => process.stderr.write(s));
          if (code !== null) {
            maybeStack(err, verbose);
            process.exitCode = code;
            return;
          }
          await failUnexpected(err, verbose);
        }
      },
    );

  program
    .command('ids')
    .description(
      'Write the Plune case id of each Playwright test that names none into plune/ids.json (dry run unless --write); test sources are not touched',
    )
    .option('--write', 'Write the file; without it only shows what would be written', false)
    .option('--file <path>', 'The mapfile', 'plune/ids.json')
    .option('--from <file>', 'A saved `playwright test --list --reporter=json` document instead of running Playwright')
    .option('--playwright-config <path>', 'Passed to `playwright test --config`')
    .option('--json', 'Print the report as JSON', false)
    .action(
      async (
        options: { write: boolean; file: string; from?: string; playwrightConfig?: string; json: boolean },
        command: Command,
      ) => {
        const verbose = verboseOf(command);
        const { handleIds, formatIds } = await import('./cli/commands/ids.js');
        const { reportCasesFailure } = await import('./cli/commands/cases.js');
        try {
          const report = await handleIds({
            write: options.write,
            file: options.file,
            ...(options.from === undefined ? {} : { from: options.from }),
            ...(options.playwrightConfig === undefined ? {} : { playwrightConfig: options.playwrightConfig }),
          });
          process.stdout.write(options.json ? JSON.stringify(report, null, 2) + '\n' : formatIds(report, options.write));
        } catch (err) {
          const code = reportCasesFailure(err, (s) => process.stderr.write(s));
          if (code !== null) {
            maybeStack(err, verbose);
            process.exitCode = code;
            return;
          }
          await failUnexpected(err, verbose);
        }
      },
    );

  program
    .command('mock')
    .description(
      'Serve a stub file from a local stub server (127.0.0.1 only, no network), or with --record write one from the answers of a real HTTP API',
    )
    .argument('<file>', 'The stub file: served as it is, or written with --record (a recording is written inside the current folder only)')
    .option('--record', 'Forward each request to --target and write the answers into <file>', false)
    .option('--target <origin>', 'With --record: where requests go, an http: or https: origin with no path. Nothing in a request changes it')
    .option('--force', 'With --record: replace <file> if it is a stub file or empty', false)
    .option('--scope <name>', 'The first path segment of the base URL', 'default')
    .option(
      '--port <n>',
      'The port on 127.0.0.1 (default: a free one, printed at the start)',
      (v: string) => {
        if (!/^\d+$/.test(v) || Number(v) > 65_535) throw new InvalidArgumentError('a whole number from 0 to 65535.');
        return Number(v);
      },
      0,
    )
    .addHelpText(
      'after',
      '\nA recording holds the prompts and the answers as they were sent and received: they may hold personal or confidential text. It is never uploaded. Never written: request headers, the query string, and response headers other than content-type and retry-after. A field with a secret\'s name holds [masked] in place of its value: in the JSON body of a request whatever the value is, in the JSON of an answer only a string of 16 characters or more with no whitespace that is not letters only. A credential value is also replaced wherever it is found, if it came in a header, the query or a cookie and has 8 characters or more, or in a body field and has 16 or more with no whitespace. Not searched for: a value of letters only, and a value in a form other than plain, URL-encoded, JSON-escaped, base64 or hex; a value over 4096 characters is found by its first 4096. A credential in a path segment, or under an ordinary header, query or body-field name, is not known to the recorder. An answer that sends a searched value back in pieces is not recorded. A recording over 1 MiB is not read by `plune run`. Redirects are passed back, not followed. Not recorded, with a warning: a body over 8 MiB, a body that is not UTF-8 text, a compressed body, a redirect, a 304. A failed upstream is answered 502 and not recorded. Timing is not recorded. A replay matches the method, the path and the whole JSON body; the same request recorded several times is replayed in the order recorded. The server answers only a request addressed to 127.0.0.1, localhost or [::1] with its port, and none that a browser marks as sent from another origin: one with an Origin that is not the server\'s, or with Sec-Fetch-Site cross-site or same-site. Such a request is not forwarded and not recorded; a page that makes a browser send one cannot read an answer. Ctrl+C stops; the exit code is 1 if exchanges could not be written to the file.',
    )
    .action(
      async (
        file: string,
        options: { record: boolean; target?: string; force: boolean; scope: string; port: number },
        command: Command,
      ) => {
        const verbose = verboseOf(command);
        const { handleMock, MockUsageError } = await import('./cli/commands/mock.js');
        const stop = new AbortController();
        const onSignal = (): void => stop.abort();
        process.once('SIGINT', onSignal);
        process.once('SIGTERM', onSignal);
        try {
          process.exitCode = await handleMock(
            { file, ...options },
            {
              stdout: (text) => process.stdout.write(text),
              stderr: (text) => process.stderr.write(text),
              signal: stop.signal,
            },
          );
        } catch (err) {
          if (err instanceof MockUsageError) {
            process.stderr.write(err.message + '\n');
            process.exitCode = 2;
            return;
          }
          await failUnexpected(err, verbose);
        } finally {
          process.off('SIGINT', onSignal);
          process.off('SIGTERM', onSignal);
        }
      },
    );

  // Unknown command → exit 2 (CLI_SPEC §4.2). Registering a `command:*` listener makes commander
  // emit this event instead of its default "unknown command" error (which would exit 1).
  program.on('command:*', (operands: string[]) => {
    process.stderr.write(`Unknown command: ${operands.join(' ')}\n`);
    process.exit(2);
  });

  return program;
}

// Execute only when run as the main script, not when imported by tests. argv[1] may be a symlink:
// npm/npx install the bin as a symlink on Linux/macOS, so process.argv[1] is `.bin/plune` while
// import.meta.url resolves to the real dist/cli.cjs. A plain string compare mismatches and silently
// no-ops the entire CLI on Linux (exit 0, no output — issue #7). Compare realpaths so the guard
// fires on every platform; realpath is idempotent on the already-resolved module path.
function isMainModule(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  createProgram()
    .parseAsync(process.argv)
    // One place for every command whose token was refused (#438): the line, if any, comes after its message.
    .then(printUpdateLine)
    .catch(async (err: unknown) => {
      process.stderr.write(String(err) + '\n');
      await exitAfterUpdateLine(1);
    });
}
