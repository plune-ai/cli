import { z } from 'zod';
import {
  BATCH_MAX,
  CHECKLIST_ROWS_MAX,
  REJECTION_CATEGORIES,
  REVIEW_KINDS,
  REVIEW_STATES,
  MISSION_LINK_KINDS,
  batchOutput,
  bulkPreview,
  caseGenerationBody,
  checklistRow,
  dryRun,
  entity,
  id,
  improvementInput,
  missionFields,
  plannedRequest,
  proposedCase,
  proposedEndpoint,
  QUESTION_FIELDS,
  questionInput,
  strategyContent,
  strategyOutput,
  writeOutput,
} from './schemas.js';
import { PLUNE_ANSWER_MEASURES } from '../mcp-testing/lint/thresholds.js';

/**
 * The tool contract of Plune's agent surface (plune-ai/cli#146): names, task descriptions, input and
 * output schemas, and which tools write. The MCP server (`plune mcp serve`) registers exactly these, and the platform's
 * built-in agent imports them from `@plune-ai/cli/mcp-tools`, so the two paths cannot drift apart.
 *
 * `visibility`: `core` tools are listed to a client from the start; `discoverable` ones only after `plune_discover_tools`
 * names them (Qase's 17-of-41 rule). `endpoints` is what the tool calls on the platform, the
 * signature the no-duplicates check reads.
 */
export type ToolVisibility = 'core' | 'discoverable';

export interface PluneToolDefinition {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly input: z.ZodObject;
  readonly output: z.ZodObject;
  /** Needs a token with the `write` scope; refused for a `read` token. */
  readonly write: boolean;
  readonly visibility: ToolVisibility;
  readonly endpoints: readonly string[];
}

/** What a client sees before it asks for more. */
export const MAX_VISIBLE_TOOLS = 20;

const define = <T extends PluneToolDefinition>(tool: T): T => tool;

/** The cost line of a tool with a live answer measure (#2988), from the same number the budget test holds. */
const measuredCost = (tool: keyof typeof PLUNE_ANSWER_MEASURES): string =>
  ` Measured answer: ~${PLUNE_ANSWER_MEASURES[tool].tokens} tokens (characters / 4) for ${PLUNE_ANSWER_MEASURES[tool].of}.`;

const listPage = {
  limit: z.number().int().min(1).max(BATCH_MAX).optional(),
  cursor: z.string().min(1).optional().describe('nextCursor of the previous page'),
};

const missionId = id('The mission id');
/** Checked here and not in the schema a client reads: the pattern of `z.iso.datetime` is 300 characters in every tool list. */
const isoTime = z.string().refine((v) => z.iso.datetime({ offset: true }).safeParse(v).success, 'an ISO time with a zone, e.g. 2026-01-10T10:00:00Z');
const projectId = z.string().min(1).optional().describe('The project; the one the server was started with when left out');

export const PLUNE_TOOLS = [
  define({
    name: 'plune_project_context',
    title: 'Project context',
    description:
      'Start here: learn the project you are working in with one call — its projects, the suite tree, how many test cases it has, its testing missions, how much waits in the review queue, and the rules of its memory: what a person accepted for this project, to follow without asking again.' + measuredCost('plune_project_context'),
    input: z.strictObject({}),
    output: z.object({
      projectId: z.string().nullable(),
      projects: z.array(entity),
      suites: z.array(entity),
      cases: z.object({ total: z.number().int() }),
      missions: z.array(entity),
      reviewQueue: z.object({ pending: z.number().int(), more: z.boolean() }),
      memoryRules: z
        .array(z.object({ id: z.string(), text: z.string() }))
        .describe('Rules a person accepted in the review queue and has not retired; a proposed or rejected rule is never here'),
    }),
    write: false,
    visibility: 'core',
    endpoints: ['GET /v1/projects', 'GET /v1/suites', 'GET /v1/test-cases', 'GET /v1/missions', 'GET /v1/review-items', 'GET /v1/memory/rules'],
  }),
  define({
    name: 'plune_get',
    title: 'Read one object',
    description:
      'Read one test case, run or review queue entry in full when you already hold its id — steps, state, history fields and everything the platform keeps on it — or the interview checklist of a mission. Writing results or proposing cases needs no read first; an edit that replaces a list or a text (tags, steps, a mission summary) needs the current value read first.',
    input: z.strictObject({ kind: z.enum(['test-case', 'run', 'review-item', 'mission-checklist']), id: id('Its id; of a checklist, the mission id') }),
    output: z.object({ kind: z.string(), item: entity }),
    write: false,
    visibility: 'core',
    endpoints: ['GET /v1/test-cases/:id', 'GET /v1/runs/:id', 'GET /v1/review-items/:id', 'GET /v1/missions/:id/checklist'],
  }),
  define({
    name: 'plune_cases_search',
    title: 'Find test cases',
    description:
      'Find test cases of the project by filter — free text in q, suite, state, tag, priority and the other filters of the case list — one page at a time, with the total and how many match.' + measuredCost('plune_cases_search'),
    input: z.strictObject({
      filters: z
        .record(z.string(), z.union([z.string(), z.array(z.string())]))
        .optional()
        .describe('Query filters of GET /v1/test-cases: free text is the key q, and a key the list does not know is ignored, so all cases come back; a list is OR inside one key, keys are AND-ed (e.g. {"q": "card", "tag": ["smoke"]})'),
      ...listPage,
    }),
    output: z.object({
      testCases: z.array(entity),
      total: z.number().int().optional(),
      matching: z.number().int().optional(),
      nextCursor: z.string().nullable(),
    }),
    write: false,
    visibility: 'core',
    endpoints: ['GET /v1/test-cases?filters'],
  }),
  define({
    name: 'plune_review_list',
    title: 'Read the review queue',
    description:
      'See what waits for a decision in the review queue — proposed cases, discovered tests, endpoints, strategies, reports, improvements — narrowed by state, kind and mission, newest first, one page at a time. The mission filter needs a platform that supports it; an older one returns the whole queue.' + measuredCost('plune_review_list'),
    input: z.strictObject({
      state: z.enum(REVIEW_STATES).optional(),
      kinds: z.array(z.enum(REVIEW_KINDS)).min(1).optional().describe('Questions are read with the question tool'),
      missionId: z.string().min(1).optional().describe('Only the entries of this mission'),
      ...listPage,
    }),
    output: z.object({ items: z.array(entity), nextCursor: z.string().nullable() }),
    write: false,
    visibility: 'core',
    endpoints: ['GET /v1/review-items'],
  }),
  define({
    name: 'plune_review_decide',
    title: 'Decide queue entries',
    description:
      'Approve or reject up to 100 review queue entries in one decision. The first call changes nothing and returns a preview with a confirm value; repeat the same call with confirm to apply it. An entry skipped as policy_refused was refused by the review policy of the project (for example, the person who proposed it cannot approve it): do not retry it — it needs another reviewer; its detail says why.',
    input: z.strictObject({
      itemIds: z
        .array(z.string().min(1))
        .min(1)
        .max(BATCH_MAX)
        .refine((a) => new Set(a).size === a.length, { message: 'an id is named once' }),
      verdict: z.enum(['approved', 'rejected']),
      rejectionCategory: z.enum(REJECTION_CATEGORIES).optional().describe('Required to reject'),
      note: z.string().trim().min(1).max(2_000).optional().describe('Why — required to reject'),
      confirm: z.string().min(1).optional().describe('The confirm value of the preview'),
    }),
    output: z.object({
      requested: z.number().int(),
      applied: z.number().int(),
      preview: bulkPreview.optional(),
      report: z.looseObject({}).optional(),
    }),
    write: true,
    visibility: 'core',
    endpoints: ['POST /v1/review-items/decisions'],
  }),
  define({
    name: 'plune_case_propose',
    title: 'Propose test cases',
    description:
      'Propose up to 100 new test cases for a person to review: they land in the review queue as proposals and become cases only when someone approves them. Nothing is created silently.',
    input: z.strictObject({
      target: z.string().trim().min(1).max(2_048).describe('What the cases test: the product address, or the mission name'),
      missionId: z.string().min(1).optional().describe('The mission these cases are for: the review queue can then be read by it'),
      cases: z.array(proposedCase).min(1).max(BATCH_MAX),
      dry_run: dryRun,
    }),
    output: batchOutput.extend({ itemIds: z.array(z.string()).optional().describe('The ids of the review-queue entries created, when the platform names them') }),
    write: true,
    visibility: 'core',
    endpoints: ['POST /v1/ingest/cairn'],
  }),
  define({
    name: 'plune_cases_generate',
    title: 'Generate cases from pasted text',
    description:
      "Generate test case proposals from pasted text — a requirement, a user story, the text of a ticket — with the project's AI. It spends the project's AI budget. The proposals land in the review queue and nothing becomes a case until a person approves it. The run is queued: keep its id and poll it with plune_cases_generation_get until it is done. A Jira ticket by its key is not taken here: paste its text.",
    input: z.strictObject({ projectId, ...caseGenerationBody, dry_run: dryRun }),
    output: writeOutput,
    write: true,
    visibility: 'core',
    endpoints: ['POST /v1/projects/:id/case-generations'],
  }),
  define({
    name: 'plune_cases_generation_get',
    title: 'Read a case generation',
    description:
      'Check where a run of cases from pasted text stands — queued, running, done, failed or cancelled — with how many proposals it made, how many it skipped, and what it cost.',
    input: z.strictObject({ projectId, generationId: id('The id the start answered with') }),
    output: z.object({ generation: entity }),
    write: false,
    visibility: 'core',
    endpoints: ['GET /v1/projects/:id/case-generations/:generationId'],
  }),
  define({
    name: 'plune_mission_create',
    title: 'Create a mission',
    description:
      'Create a testing mission for a product the user has named: its name, a short description of what the product is, where it runs, and whether documentation exists. It starts as a draft. Do not guess a mission from an unclear request, not even as a placeholder draft: when the user has not said which product, ask with plune_question_ask first.',
    input: z.strictObject({ ...missionFields, dry_run: dryRun }),
    output: writeOutput,
    write: true,
    visibility: 'core',
    endpoints: ['POST /v1/missions'],
  }),
  define({
    name: 'plune_mission_get',
    title: 'Read a mission',
    description:
      'Read a testing mission with everything it holds — its brief, state, documentation answer and every source attached to it — before planning or continuing the work on it.' + measuredCost('plune_mission_get'),
    input: z.strictObject({ missionId }),
    output: z.object({ mission: entity }),
    write: false,
    visibility: 'core',
    endpoints: ['GET /v1/missions/:id'],
  }),
  define({
    name: 'plune_mission_update',
    title: 'Update a mission',
    description:
      'Change a testing mission: rename it, rewrite the brief, set or remove the address, answer whether documentation exists, or move it between draft, active and done.',
    input: z
      .strictObject({
        missionId,
        name: missionFields.name.optional(),
        summary: missionFields.summary,
        url: missionFields.url,
        state: missionFields.state,
        documentation: missionFields.documentation,
        dry_run: dryRun,
      })
      .refine((b) => ['name', 'summary', 'url', 'state', 'documentation'].some((k) => b[k as keyof typeof b] !== undefined), {
        message: 'nothing to change',
      }),
    output: writeOutput,
    write: true,
    visibility: 'core',
    endpoints: ['PATCH /v1/missions/:id'],
  }),
  define({
    name: 'plune_source_add',
    title: 'Add a source to a mission',
    description:
      'Attach something to read to a mission: a link (page, OpenAPI document, repository, ticket) or the text of a file of the project — Markdown, plain text or JSON, up to 1 MiB.',
    input: z
      .strictObject({
        missionId,
        kind: z.enum([...MISSION_LINK_KINDS, 'file']),
        ref: z.string().optional().describe('The link, for url, openapi, repo and ticket'),
        name: z.string().optional().describe('The file name, for file (.md, .markdown, .txt, .json)'),
        text: z.string().optional().describe('The file text, for file'),
        title: z.string().optional(),
        version: z.string().optional(),
        dry_run: dryRun,
      })
      .superRefine((b, ctx) => {
        if (b.kind === 'file' && (b.name === undefined || b.text === undefined))
          ctx.addIssue({ code: 'custom', message: 'a file source carries name and text' });
        if (b.kind !== 'file' && b.ref === undefined) ctx.addIssue({ code: 'custom', message: 'a link source carries ref' });
      }),
    output: writeOutput,
    write: true,
    visibility: 'core',
    endpoints: ['POST /v1/missions/:id/sources', 'POST /v1/missions/:id/files'],
  }),
  define({
    name: 'plune_question_ask',
    title: 'Ask a person',
    description:
      'Ask a person what you do not know instead of guessing. When the request leaves the target or scope unclear (which product, which cases), call this first, before any write, rather than only asking in your reply: it needs no mission, waits in the review queue, and its answer is read with plune_question_list. A plain question takes up to three options; an access question asks for an API description, the code, staging or a HAR file. A consent question asks an owner or a manager to allow one action that changes data on a stand, such as a test payment: ask it before the action, never after. A requirement question proposes a new requirement or new words for one: this tool changes no requirement, a person decides, and Plune makes the change only when they accept.',
    input: questionInput.superRefine((b, ctx) => {
      const templates = Object.keys(QUESTION_FIELDS) as (keyof typeof QUESTION_FIELDS)[];
      const fieldsOf = (t: keyof typeof QUESTION_FIELDS) => [...QUESTION_FIELDS[t].needs, ...QUESTION_FIELDS[t].takes];
      const mine = new Set(fieldsOf(b.template));
      for (const field of new Set(templates.flatMap(fieldsOf)))
        if (!mine.has(field) && b[field] !== undefined) ctx.addIssue({ code: 'custom', path: [field], message: `not a field of the ${b.template} template` });
      for (const field of QUESTION_FIELDS[b.template].needs)
        if (b[field] === undefined) ctx.addIssue({ code: 'custom', path: [field], message: `the ${b.template} template needs it` });
    }),
    output: writeOutput,
    write: true,
    visibility: 'core',
    endpoints: ['POST /v1/review-items/questions'],
  }),
  define({
    name: 'plune_question_list',
    title: 'Read questions and answers',
    description:
      'Check the questions asked to people and the answers they gave — all of them or one mission\'s, waiting or answered — so the work continues from what a person actually said. An answered question is approved even when the answer is no: read answer.decision, and answer.outcome for the requirement it changed. A page leaves out the words: when it shows textGiven or editedGiven, read the entry with plune_get.',
    input: z.strictObject({ missionId: z.string().min(1).optional(), state: z.enum(REVIEW_STATES).optional(), answeredSince: isoTime.optional().describe('Only questions answered or rejected after this ISO time'), ...listPage }),
    output: z.object({ questions: z.array(entity), nextCursor: z.string().nullable() }),
    write: false,
    visibility: 'core',
    endpoints: ['GET /v1/review-items?kind=question'],
  }),
  define({
    name: 'plune_strategy_propose',
    title: 'Propose a test strategy',
    description:
      "Propose a test strategy for a mission, or without missionId the project's test plan, in ISTQB sections — objectives, scope in and out, an optional product map, approach, levels and techniques, risks, entry and exit criteria — for a person to accept. For the project's plan, result.approval.text says who may approve it and where: tell the person as it is.",
    input: z.strictObject({
      missionId: z.string().min(1).optional().describe("The mission; left out, the plan is the project's test plan"),
      projectId,
      content: strategyContent,
      dry_run: dryRun,
    }),
    output: strategyOutput,
    write: true,
    visibility: 'core',
    endpoints: ['POST /v1/missions/:id/strategy', 'POST /v1/projects/:id/test-plan'],
  }),
  define({
    name: 'plune_report_request',
    title: 'Request the mission report',
    description:
      'Ask the platform to build the completion report of a mission from its own data and queue it for a person to approve; it needs an accepted strategy first.',
    input: z.strictObject({ missionId, dry_run: dryRun }),
    output: writeOutput,
    write: true,
    visibility: 'core',
    endpoints: ['POST /v1/missions/:id/report'],
  }),
  define({
    name: 'plune_discover_tools',
    title: 'Find more tools',
    description:
      'Look for a capability that is not in your tool list — editing cases (plune_cases_update), writing results into a run (plune_results_write), starting runs (plune_run_create), cataloguing API endpoints (plune_endpoint_propose), filling the interview checklist of a mission (plune_checklist_propose), suggesting a better product (plune_improvement_propose), a raw API call (plune_api_request) — and switch the ones you need on for this session by name, in one call. A tool switched on can be called from the next step, and its description in this answer says what it needs. Writing results needs no read of the run first; editing a case replaces its title, tags and steps whole, so read the case before changing them.',
    input: z.strictObject({
      query: z.string().trim().min(1).max(200).optional().describe('Two or three words of the task, e.g. "write results": a tool is listed only when every word is in its name, title or description'),
      names: z.array(z.string().min(1)).min(1).max(MAX_VISIBLE_TOOLS).optional().describe('Tools to switch on'),
    }),
    output: z.object({
      revealed: z.array(z.string()),
      available: z.array(
        z.object({
          name: z.string(),
          title: z.string(),
          description: z.string(),
          write: z.boolean(),
        }),
      ),
      visible: z.array(z.string()),
      note: z.string().optional().describe('Where the tool list is fixed: it already holds every tool this token may use, so nothing is switched on'),
    }),
    write: false,
    visibility: 'core',
    endpoints: ['LOCAL /discover'],
  }),
  define({
    name: 'plune_cases_update',
    title: 'Edit test cases',
    description:
      'Edit up to 100 existing test cases in one call — title, steps, expected result, priority, tags, suite — each applied on its own, with a count of how many were applied.',
    input: z.strictObject({
      cases: z
        .array(z.strictObject({ id: id('The case id'), changes: z.record(z.string(), z.unknown()).describe('Fields of PATCH /v1/test-cases/:id') }))
        .min(1)
        .max(BATCH_MAX),
      dry_run: dryRun,
    }),
    output: batchOutput,
    write: true,
    visibility: 'discoverable',
    endpoints: ['PATCH /v1/test-cases/:id'],
  }),
  define({
    name: 'plune_run_create',
    title: 'Start a run',
    description:
      'Start a test run on the platform to record results into — named, with its environment and the cases it covers — using the body of POST /v1/runs (schemaVersion 2).',
    input: z.strictObject({ run: z.record(z.string(), z.unknown()).describe('The body of POST /v1/runs'), dry_run: dryRun }),
    output: writeOutput,
    write: true,
    visibility: 'discoverable',
    endpoints: ['POST /v1/runs'],
  }),
  define({
    name: 'plune_results_write',
    title: 'Write results into a run',
    description:
      'Record up to 100 test results into an open run in one request — passed, failed, skipped, with their keys and evidence — and learn how many the platform accepted. The run id is enough: the run need not be read first. Each result names its case by testCaseId, found with plune_cases_search; when no case matches a name, ask the person instead of searching on.',
    input: z.strictObject({
      runId: id('The run id'),
      results: z.array(z.record(z.string(), z.unknown())).min(1).max(BATCH_MAX).describe('Results as POST /v1/runs/:id/results takes them: each with testCaseId, a resultKey of your own and a status'),
      combination: z.number().int().min(0).optional(),
      configuration: z.record(z.string(), z.string()).optional(),
      dry_run: dryRun,
    }),
    output: batchOutput,
    write: true,
    visibility: 'discoverable',
    endpoints: ['POST /v1/runs/:id/results'],
  }),
  define({
    name: 'plune_endpoint_propose',
    title: 'Propose API endpoints',
    description:
      'Propose up to 100 API endpoints you found in a spec, the code or traffic for the project\'s API catalog; each waits in the review queue until a person approves it.',
    input: z.strictObject({ endpoints: z.array(proposedEndpoint).min(1).max(BATCH_MAX), dry_run: dryRun }),
    output: batchOutput,
    write: true,
    visibility: 'discoverable',
    endpoints: ['POST /v1/review-items/endpoints'],
  }),
  define({
    name: 'plune_checklist_propose',
    title: 'Propose rows of an interview checklist',
    description:
      'Propose what must be known about a product before its testing is planned, as rows of the interview checklist of a mission. Look first: a row that a source or a memory rule answers carries that answer, what a person answered or rejected before is no row, the rest stay open. This asks nobody: only a person edits, drops and sends the rows in Plune, so stop and tell them. All rows fit or none is added. A row in skipped is there already (repeated) or a person dropped it (dropped): do not propose it again.',
    input: z.strictObject({ missionId, rows: z.array(checklistRow).min(1).max(CHECKLIST_ROWS_MAX), dry_run: dryRun }),
    output: writeOutput,
    write: true,
    visibility: 'discoverable',
    endpoints: ['POST /v1/missions/:id/checklist/rows'],
  }),
  define({
    name: 'plune_improvement_propose',
    title: 'Propose an improvement',
    description:
      'Suggest how the product could serve people better where it already works as intended, with what you saw in a run as evidence. It waits in the review queue until a person decides, is not a bug and never makes a run red. The same title and place again only marks the first one as seen again. A run takes a few of them, so propose what matters most.',
    input: improvementInput,
    output: writeOutput,
    write: true,
    visibility: 'discoverable',
    endpoints: ['POST /v1/review-items/improvements'],
  }),
  define({
    name: 'plune_api_request',
    title: 'Call the REST API directly',
    description:
      'Reach any Plune REST endpoint under /v1 that no other tool covers. Every guard still holds: a deletion is previewed first and needs confirm, and the platform refuses an agent what it refuses over HTTP.',
    input: z.strictObject({
      method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
      path: z.string().min(1).max(2_048).describe('A path under /v1, e.g. /v1/suites'),
      query: z.record(z.string(), z.string()).optional(),
      body: z.unknown().optional(),
      confirm: z.string().min(1).optional().describe('The confirm value of a preview'),
      dry_run: dryRun,
    }),
    output: z.object({
      status: z.number().int().optional(),
      body: z.unknown().optional(),
      refused: z.array(z.string()).optional().describe('Each item a bulk route refused, with the reason, when it did some of the others'),
      dryRun: z.boolean().optional(),
      request: plannedRequest.optional(),
      preview: z
        .looseObject({ method: z.string(), path: z.string(), confirm: z.string(), expiresInSeconds: z.number().int() })
        .optional(),
    }),
    write: true,
    visibility: 'discoverable',
    endpoints: ['ANY /v1/*'],
  }),
] as const satisfies readonly PluneToolDefinition[];

export type PluneToolName = (typeof PLUNE_TOOLS)[number]['name'];

export const PLUNE_TOOL_NAMES: readonly PluneToolName[] = PLUNE_TOOLS.map((t) => t.name);

const BY_NAME: ReadonlyMap<string, PluneToolDefinition> = new Map(PLUNE_TOOLS.map((t) => [t.name, t]));

/** The definition of one tool; throws on a name the contract does not have. */
export function pluneTool(name: string): PluneToolDefinition {
  const tool = BY_NAME.get(name);
  if (tool === undefined) throw new Error(`unknown tool: ${name}`);
  return tool;
}

export function isPluneToolName(name: string): name is PluneToolName {
  return BY_NAME.has(name);
}

/**
 * Whether a token of this scope is offered the tool at all. A `read` token gets no writer, and no discovery while every
 * hidden tool writes: there it could only answer with a refusal, which a model reads as a way to write.
 *
 * `disabled` names the tools switched off for this caller: none of them is offered, and discovery is offered only while
 * a hidden tool is left for it to find. A name that is no tool is ignored.
 */
export function offeredTo(tool: PluneToolDefinition, scope?: 'read' | 'write', disabled: readonly string[] = []): boolean {
  const refused = (t: PluneToolDefinition) => disabled.includes(t.name) || (scope === 'read' && t.write);
  if (refused(tool)) return false;
  return tool.name !== 'plune_discover_tools' || PLUNE_TOOLS.some((t) => t.visibility !== 'core' && !refused(t));
}

/** The tools a client is shown before it asks for more; only those it is offered (the scope, the tools switched off). */
export function defaultVisibleTools(scope?: 'read' | 'write', disabled: readonly string[] = []): PluneToolName[] {
  return PLUNE_TOOLS.filter((t) => t.visibility === 'core' && offeredTo(t, scope, disabled)).map((t) => t.name);
}
