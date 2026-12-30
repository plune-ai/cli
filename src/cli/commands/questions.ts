// `plune questions list · wait` — the questions agents asked people in this project (`GET /v1/review-items?kind=question`),
// read in a terminal or a CI job. Both only read: an answer is a person's, given in Plune.

import { maskLog } from '../../automation/run.js';
import type { ClientOutcome } from '../../reporter-core/client.js';
import { safeLine, safeText } from '../../reporters/helpers.js';
import { dashboardUrl, ifTokenRefused } from '../api-url.js';
import { connect, RunCommandError, type RunCommandDeps } from './run-lifecycle.js';

/** The platform's state of an entry, by the word a person uses for a question. */
export const QUESTION_STATES = { pending: 'pending', answered: 'approved', rejected: 'rejected' } as const;
export type QuestionState = keyof typeof QUESTION_STATES;

/** `wait` starts one reading of the list at most once in this time. */
const LOOK_EVERY_MS = 30_000;
/** A reading this little past the time limit still counts as on it: a timer is never exact. */
const TIMER_SLACK_MS = 1_000;
/** Readings in a row that may fail with the platform away (a deployment takes a minute or two), about five minutes. */
const MAX_FAILED_LOOKS = 10;

export interface Question {
  id: string;
  /** The template: `plain`, `access`, `failure`. */
  kind: string;
  state: QuestionState;
  /** Masked, and without what a terminal or a CI log would read as a command. */
  text: string;
  url: string;
}

export interface QuestionsFilter {
  run?: string;
  mission?: string;
  state?: QuestionState;
}

export interface QuestionsOptions extends QuestionsFilter, RunCommandDeps {
  json?: boolean;
  /** Where the progress of `wait` goes, so that stdout holds only the outcome. */
  progress?: (line: string) => void;
}

/** The platform could not be reached, or answered with its own failure: another try may help. */
class PlatformAwayError extends RunCommandError {}

const record = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {});

function refused(what: string, out: Extract<ClientOutcome<unknown>, { ok: false }>, apiUrl: string): RunCommandError {
  const message = `${what} — ${safeLine(out.detail) || out.kind}.${ifTokenRefused(out.status, apiUrl)}`;
  return out.kind === 'unavailable' ? new PlatformAwayError(message) : new RunCommandError(message);
}

/** Every question the filter selects, newest first: all pages of the list. */
async function readQuestions({ client, apiUrl, token }: ReturnType<typeof connect>, filter: QuestionsFilter): Promise<Question[]> {
  const web = dashboardUrl(apiUrl);
  const query = new URLSearchParams({ kind: 'question' });
  if (filter.run !== undefined) query.set('runId', filter.run);
  if (filter.mission !== undefined) query.set('missionId', filter.mission);
  if (filter.state !== undefined) query.set('state', QUESTION_STATES[filter.state]);
  query.set('limit', '200');
  const questions: Question[] = [];
  for (;;) {
    const out = await client.get<unknown>(`/v1/review-items?${query}`);
    if (!out.ok) throw refused('Could not read the questions', out, apiUrl);
    const { items, nextCursor } = record(out.body);
    if (!Array.isArray(items)) throw new RunCommandError(`Could not read the questions — ${apiUrl} did not answer with a list.`);
    for (const item of items.map(record)) {
      const question = record(item['question']);
      const id = String(item['id']);
      questions.push({
        id,
        kind: safeLine(String(question['template'] ?? 'question')),
        state: item['state'] === 'approved' ? 'answered' : item['state'] === 'rejected' ? 'rejected' : 'pending',
        text: maskLog(safeText(String(question['text'] ?? '')), [token]).trim(),
        url: web === undefined ? `${apiUrl}/v1/review-items/${encodeURIComponent(id)}` : `${web}/review/${encodeURIComponent(id)}`,
      });
    }
    if (typeof nextCursor !== 'string' || nextCursor === '') return questions;
    query.set('cursor', nextCursor);
  }
}

/**
 * Nothing asked, or a mistyped id? The list is empty for both, so the run and the mission are looked up.
 * A run by its `/summary`: `/v1/runs/:id` is the body of a `plune sync` run and a 404 for an imported one.
 */
async function checkSelection({ client, apiUrl }: ReturnType<typeof connect>, { run, mission }: QuestionsFilter): Promise<void> {
  for (const [what, path, id] of [['run', '/v1/runs/:id/summary', run], ['mission', '/v1/missions/:id', mission]] as const) {
    if (id === undefined) continue;
    const out = await client.get<unknown>(path.replace(':id', () => encodeURIComponent(id)));
    if (!out.ok) throw refused(`Could not find ${what} ${safeLine(id)}`, out, apiUrl);
  }
}

const lines = (questions: readonly Question[]): string[] => questions.flatMap((q) => [`[${q.state}] ${q.kind}: ${q.text.split('\n')[0]!.trim()}`, `  ${q.url}`]);

export async function handleQuestionsList(options: QuestionsOptions = {}): Promise<void> {
  const platform = connect(options);
  const questions = await readQuestions(platform, options);
  if (options.json === true) platform.write(JSON.stringify({ questions }, null, 2));
  else if (questions.length === 0) platform.write('No questions match.');
  else for (const line of lines(questions)) platform.write(line);
}

/**
 * Wait until no question of the run or the mission (else of the project) waits for a person. `settled` when each one is
 * answered or rejected, `timeout` when `timeoutMinutes` passed first.
 *
 * Every reading takes the whole selection, so a question asked meanwhile is waited for too, as long as another still waits.
 * An empty selection is `settled` at once, but only for a run or a mission that is there; and a question that left the list
 * without an answer is an error: neither may read as «answered» in a script.
 * ponytail: with no run and no mission each reading walks every question of the project; ask for `state=pending` if one ever holds thousands.
 */
export async function handleQuestionsWait(options: Omit<QuestionsOptions, 'state'> & { timeoutMinutes?: number } = {}): Promise<'settled' | 'timeout'> {
  const platform = connect(options);
  const { write } = platform;
  const progress = options.progress ?? ((line: string) => void process.stderr.write(`${line}\n`));
  const deadline = options.timeoutMinutes === undefined ? Infinity : Date.now() + options.timeoutMinutes * 60_000;
  const filter: QuestionsFilter = { ...(options.run !== undefined ? { run: options.run } : {}), ...(options.mission !== undefined ? { mission: options.mission } : {}) };

  let questions: Question[] | undefined;
  /** What was seen waiting and has no answer yet. */
  let waiting = new Set<string>();
  let failed = 0;
  for (;;) {
    const lookedAt = Date.now();
    try {
      const now = await readQuestions(platform, filter);
      failed = 0;
      const listed = new Set(now.map((q) => q.id));
      const gone = [...waiting].filter((id) => !listed.has(id)).length;
      if (gone > 0) throw new RunCommandError(`${gone} question(s) were removed before an answer: was the run or the mission deleted?`);
      const pending = now.filter((q) => q.state === 'pending');
      if (questions === undefined && now.length === 0) await checkSelection(platform, filter);
      if (pending.length > 0 && (pending.length !== waiting.size || pending.some((q) => !waiting.has(q.id)))) {
        progress(`Waiting for ${pending.length} question(s). A person answers in Plune:`);
        for (const line of lines(pending)) progress(line);
      }
      questions = now;
      waiting = new Set(pending.map((q) => q.id));
    } catch (err) {
      failed += 1;
      // The first reading says whether the address, the token and the filter are right: nothing to wait for without it.
      if (!(err instanceof PlatformAwayError) || questions === undefined || failed >= MAX_FAILED_LOOKS) throw err;
      progress(`${err.message} Trying again in 30 seconds.`);
    }
    if (waiting.size === 0) {
      if (options.json === true) write(JSON.stringify({ outcome: 'settled', questions }, null, 2));
      else if (questions.length === 0) write('No questions match: there is nothing to wait for.');
      else write(`Nothing is waiting: ${questions.filter((q) => q.state === 'answered').length} answered, ${questions.filter((q) => q.state === 'rejected').length} rejected.`);
      return 'settled';
    }
    const next = lookedAt + LOOK_EVERY_MS;
    const last = next > deadline + TIMER_SLACK_MS;
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, (last ? deadline : next) - Date.now())));
    if (last) {
      if (options.json === true) write(JSON.stringify({ outcome: 'timeout', questions }, null, 2));
      else {
        write(`The time is out: ${waiting.size} question(s) still wait for a person.`);
        for (const line of lines(questions.filter((q) => q.state === 'pending'))) write(line);
      }
      return 'timeout';
    }
  }
}
