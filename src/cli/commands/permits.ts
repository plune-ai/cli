// `plune permits pull · report` — what people allowed an agent to do once or a few times, carried to Cairn and back.
// Cairn does not talk to Plune: it reads the file `pull` writes and leaves `permits-used.json`, which `report` sends.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { z } from 'zod';
import { safeLine } from '../../reporters/helpers.js';
import { ifTokenRefused } from '../api-url.js';
import { connect, RunCommandError, type RunCommandDeps } from './run-lifecycle.js';

/** Where Cairn looks for the permits of the current folder. */
export const DEFAULT_PERMITS_FILE = 'plune/permits.json';

/** A file given to `report` that is not what Cairn writes. Exit 2 — the user can fix it. */
export class PermitsFileError extends Error {
  override name = 'PermitsFileError';
}

const isOrigin = (value: string): boolean => {
  if (!URL.canParse(value)) return false;
  const u = new URL(value);
  return /^https?:$/.test(u.protocol) && u.href === `${u.origin}/` && !u.hostname.includes('*');
};
const isExactRequest = (value: string): boolean => {
  const path = /^(?:POST|PUT|PATCH|DELETE) (\/[^\s?#*{}\\]*)$/i.exec(value.trim())?.[1];
  // An encoded dot or slash, and a dot segment: servers read those two ways.
  return path !== undefined && !/%(?:2e|2f|5c)|\/\.{1,2}(?:\/|$)/i.test(path);
};

/**
 * Cairn's own check of its permits file, mirrored: Cairn refuses the whole file for one field, so a file it would refuse is
 * never written. Fields of the platform that Cairn does not read are left out.
 */
export const permitsFileSchema = z.object({
  permits: z
    .array(
      z.object({
        id: z.string().trim().min(1),
        action: z.string().trim().min(1),
        host: z.string().refine(isOrigin, 'must be an origin such as https://shop.example.com'),
        requests: z.array(z.string().refine(isExactRequest, 'must be one exact request such as POST /orders')).min(1),
        data: z.string(),
        uses: z.number().int().min(0),
        expiresAt: z.iso.datetime({ offset: true }),
      }),
    )
    .superRefine((permits, ctx) => {
      permits.forEach((p, i) => {
        if (permits.findIndex((x) => x.id === p.id) < i) ctx.addIssue({ code: 'custom', path: [i, 'id'], message: 'is the id of an earlier permit' });
      });
    }),
});

/** What stands for a use whose record Cairn could not read: it was taken, and nobody knows on which permit. */
const unreadableUse = z.object({ permit: z.literal('unknown'), at: z.literal(''), method: z.literal(''), url: z.literal('') });
const useSchema = z.union([
  unreadableUse,
  z.object({
    permit: z.string().min(1),
    at: z.iso.datetime({ offset: true }),
    method: z.enum(['POST', 'PUT', 'PATCH', 'DELETE']),
    url: z.string().refine((u) => URL.canParse(u) && /^https?:$/.test(new URL(u).protocol), 'must be an http(s) address'),
    /** The run that took the use, and the key Cairn made for the use when it was taken. */
    runId: z.string().optional(),
    step: z.string().optional(),
  }),
]);
const usedFileSchema = z.object({ used: z.array(useSchema) });
type Use = z.infer<typeof useSchema>;

/** What Cairn leaves in the run folder: the list, written when a validation ends, and beside it a file for each use, written when it is taken. */
const USED_FILE = 'permits-used.json';
const USES_DIR = 'permits-used';

/** `permits[0].requests: must be …` */
const whatIsWrong = (error: z.ZodError): string =>
  error.issues
    .slice(0, 5)
    .map((i) => `${i.path.map((p) => (typeof p === 'number' ? `[${p}]` : `.${String(p)}`)).join('').replace(/^\./, '') || 'the file'}: ${i.message}`)
    .join('; ');

/** A route the platform does not have answers without words of its own; a permit it does not have is named. */
const noSuchRoute = (out: { status: number | null; detail: string }): boolean => out.status === 404 && out.detail === '';
const olderPlatform = (apiUrl: string): string => `The Plune at ${apiUrl} does not have permits yet: it is older than this command.`;

export interface PermitsPullOptions extends RunCommandDeps {
  out?: string;
  json?: boolean;
}

/** The file is replaced whole or not at all. */
async function pullTo(file: string, options: RunCommandDeps) {
  const { client, apiUrl, write } = connect(options);
  const out = await client.get<unknown>('/v1/permits');
  if (!out.ok) throw new RunCommandError(noSuchRoute(out) ? olderPlatform(apiUrl) : `Could not read the permits — ${safeLine(out.detail) || out.kind}.${ifTokenRefused(out.status, apiUrl)}`);
  const parsed = permitsFileSchema.safeParse(out.body);
  if (!parsed.success) throw new RunCommandError(`Could not read the permits — Cairn would refuse the answer of ${apiUrl}: ${safeLine(whatIsWrong(parsed.error))}.`);

  const { permits } = parsed.data;
  const temporary = `${file}.${process.pid}.tmp`;
  mkdirSync(dirname(file), { recursive: true });
  try {
    writeFileSync(temporary, `${JSON.stringify({ permits }, null, 2)}\n`);
    renameSync(temporary, file);
  } catch (err) {
    rmSync(temporary, { force: true });
    throw err;
  }
  return { permits, write };
}

/** Write the permits that apply now, an empty list among them: a file left from before would allow what a person took back. */
export async function handlePermitsPull(options: PermitsPullOptions = {}): Promise<void> {
  const file = options.out ?? DEFAULT_PERMITS_FILE;
  const { permits, write } = await pullTo(file, options).catch((err: unknown) => {
    // Whatever stopped it - no token, the platform, the disk.
    if (err instanceof Error && existsSync(file)) err.message += ` ${file} was not changed: do not use it for a run.`;
    throw err;
  });
  if (options.json === true) return write(JSON.stringify({ file, permits }, null, 2));
  if (permits.length === 0) return write(`No permit applies now. ${file} holds an empty list.`);
  write(`${permits.length} permit(s) written to ${file}:`);
  for (const p of permits) write(`- ${safeLine(p.action)}: ${p.requests.map(safeLine).join(', ')} on ${safeLine(p.host)}, ${p.uses} use(s) left, until ${p.expiresAt}`);
  write('The permits expire. Do not commit the file; pull it again before the next run.');
}

/** What the platform takes as a run and a step. */
const KEY = /^[A-Za-z0-9._:/#-]{1,200}$/;

/**
 * The run and the step the platform knows a use by: a repeat of both counts once. Cairn's file names them. A run folder whose name the
 * platform does not take (a space in it) gives way to the moment of the use. A use with no step is known by its method and address too, not
 * by the file's folder: a copied file is the same uses. `nth` tells apart the same request sent twice in one millisecond.
 * ponytail: without a step, such a request in two separate runs counts once.
 */
function keyOf(use: Use, nth: number): { run: string; step: string } {
  const moment = `cairn:${new Date(use.at).toISOString()}`;
  if ('step' in use && use.step !== undefined && KEY.test(use.step)) return { run: use.runId !== undefined && KEY.test(use.runId) ? use.runId : moment, step: use.step };
  return { run: moment, step: `${use.method}:${createHash('sha256').update(use.url).digest('hex').slice(0, 16)}:${nth}` };
}

/** Why a use is not on record, in words. */
const NOT_RECORDED = {
  revoked: 'a person revoked it',
  expired: 'it has expired',
  used: 'it has no uses left',
  'not-found': 'there is no such permit in this project',
  refused: 'Plune did not take the report',
} as const;

/** The uses of a validation that did not end, from the files Cairn wrote as it took them. Undefined: there is no such folder. */
function usesTaken(dir: string): Use[] | undefined {
  if (!existsSync(dir)) return undefined;
  const uses = readdirSync(dir).map((name): Use => {
    try {
      return useSchema.parse(JSON.parse(readFileSync(join(dir, name), 'utf8')));
    } catch {
      return { permit: 'unknown', at: '', method: '', url: '' }; // stopped while it wrote the file: the use is taken all the same
    }
  });
  return uses.sort((a, b) => a.at.localeCompare(b.at));
}

/** The uses, where they were read, and whether the validation that took them came to its end. */
function readUses(file: string): { uses: Use[]; from: string; complete: boolean } {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? 'error';
    const isList = code === 'ENOENT' && basename(file) === USED_FILE;
    const from = join(dirname(file), USES_DIR);
    const uses = isList ? usesTaken(from) : undefined;
    if (uses !== undefined) return { uses, from, complete: false };
    throw new PermitsFileError(
      `Could not read ${file} (${code}). Give the ${USED_FILE} of a Cairn run.${isList ? ` A run with no permit for its address writes no such file, and there is nothing to report. A validation that was stopped leaves none either: its uses are in the ${USES_DIR} folder of the run, so keep that folder beside the path you give.` : ''}`,
    );
  }
  let body: unknown;
  try {
    body = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    throw new PermitsFileError(`${file} is not JSON; nothing was sent.`);
  }
  const parsed = usedFileSchema.safeParse(body);
  if (!parsed.success) throw new PermitsFileError(`${file} is not the permits-used.json of a Cairn run; nothing was sent. ${safeLine(whatIsWrong(parsed.error))}`);
  return { uses: parsed.data.used, from: file, complete: true };
}

/** Send each use of the file; `true` when every one is on record. One the platform refuses does not stop the others. */
export async function handlePermitsReport(file: string, options: RunCommandDeps & { json?: boolean } = {}): Promise<boolean> {
  const { uses, from, complete } = readUses(file);
  const { client, apiUrl, write } = connect(options);
  const done: (Use & { outcome: 'recorded' | 'unreadable' | keyof typeof NOT_RECORDED; usesLeft?: number; detail?: string })[] = [];
  const recorded = () => done.filter((d) => d.outcome === 'recorded').length;
  const seen = new Map<string, number>();

  for (const use of uses) {
    if (use.at === '') {
      done.push({ ...use, outcome: 'unreadable' });
      continue;
    }
    const same = JSON.stringify([use.permit, new Date(use.at).getTime(), use.method, use.url]);
    const nth = (seen.get(same) ?? 0) + 1;
    seen.set(same, nth);
    const out = await client.post<{ uses?: unknown }>(`/v1/permits/${encodeURIComponent(use.permit)}/uses`, {
      ...keyOf(use, nth),
      requests: [{ method: use.method, url: use.url }],
    });
    if (out.ok) {
      const left = out.body?.uses;
      done.push({ ...use, outcome: 'recorded', ...(typeof left === 'number' ? { usesLeft: left } : {}) });
    } else if (noSuchRoute(out)) {
      throw new RunCommandError(olderPlatform(apiUrl));
    } else if (out.status === 409 || out.status === 404 || out.status === 400) {
      const state = /^permit_(revoked|expired|used)$/.exec(out.code ?? '')?.[1] as 'revoked' | 'expired' | 'used' | undefined;
      done.push({ ...use, ...(state !== undefined ? { outcome: state } : out.status === 404 ? { outcome: 'not-found' } : { outcome: 'refused', detail: safeLine(out.detail) }) });
    } else {
      const scope = out.status === 403 ? ' The report needs a token with the write scope.' : '';
      throw new RunCommandError(
        `Could not report the uses — ${safeLine(out.detail) || out.kind}.${ifTokenRefused(out.status, apiUrl)}${scope} ${recorded()} of ${uses.length} went. Run the same command again: each use counts once.`,
      );
    }
  }

  const all = recorded() === uses.length;
  if (options.json === true) write(JSON.stringify({ file: from, complete, uses: done }, null, 2));
  else if (uses.length === 0) write(`No uses in ${from}: nothing to report.`);
  else {
    write(`${recorded()} of ${uses.length} uses are on record in Plune.`);
    for (const [permit, left] of new Map(done.filter((d) => d.usesLeft !== undefined).map((d) => [d.permit, d.usesLeft]))) write(`- permit ${safeLine(permit)}: ${left} use(s) left`);
    for (const d of done) {
      if (d.outcome === 'recorded') continue;
      if (d.outcome === 'unreadable') write('- a use Cairn could not read: which permit it was is not known. Look into the permits-used folder of the run.');
      else write(`- not recorded, permit ${safeLine(d.permit)}: ${NOT_RECORDED[d.outcome]}${d.detail ? ` (${d.detail})` : ''}. ${d.method} ${safeLine(d.url)} was sent at ${d.at}.`);
    }
  }
  if (!complete && options.json !== true) write(`The validation did not end: there is no ${USED_FILE}, so the uses were read from ${from}. If Cairn still runs, report again when it has ended, before you pull.`);
  return all;
}
