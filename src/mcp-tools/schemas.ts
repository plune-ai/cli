import { z } from 'zod';

/**
 * Input shapes of the tools, mirrored from the platform's contracts (`src/contracts/mission.ts`,
 * `mission-strategy.ts`, `review-item.ts`, `cairn-ingest.ts`, `api-endpoint.ts`). Mirrored, not imported: the platform
 * depends on this package, not the other way round. The platform validates every body again, so a drift here shows up
 * as its 400 with the field named — never as a write the caller did not mean.
 */

/** Objects one call takes. */
export const BATCH_MAX = 100;

const isHttp = (s: string): boolean => {
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
};

const httpLink = (what: string, max: number) =>
  z.string().trim().min(1, `${what} is empty`).max(max).refine(isHttp, `${what} must be an http or https address`);

export const id = (what: string) => z.string().min(1).describe(what);

export const dryRun = z
  .boolean()
  .optional()
  .describe('true: answer what would be sent, and send nothing');

// --- Missions ---------------------------------------------------------------------------

export const MISSION_STATES = ['draft', 'active', 'done'] as const;
export const MISSION_DOCUMENTATION = ['unknown', 'provided', 'none'] as const;
export const MISSION_LINK_KINDS = ['url', 'openapi', 'repo', 'ticket'] as const;

const missionName = z.string().trim().min(1, 'a mission needs a name').max(200);
const missionSummary = z.string().trim().max(2_000).describe('What the product is, in 3-5 sentences');
const missionUrl = httpLink('url', 2_048).nullable().describe('Where the product runs; null takes it off');

export const missionFields = {
  name: missionName,
  summary: missionSummary.optional(),
  url: missionUrl.optional(),
  state: z.enum(MISSION_STATES).optional(),
  documentation: z
    .enum(MISSION_DOCUMENTATION)
    .optional()
    .describe('Is there documentation: provided (it is among the sources), none, or unknown'),
};

const sourceTitle = z.string().trim().min(1).max(200);
const sourceVersion = z.string().trim().min(1).max(200).describe('A commit, a tag, a revision, an ETag');

export const linkSource = z.strictObject({
  missionId: id('The mission'),
  kind: z.enum(MISSION_LINK_KINDS),
  ref: httpLink('ref', 2_048).describe('The link'),
  title: sourceTitle.optional(),
  version: sourceVersion.optional(),
  dry_run: dryRun,
});

export const fileSource = z.strictObject({
  missionId: id('The mission'),
  kind: z.literal('file'),
  name: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .regex(/\.(txt|md|markdown|json)$/i, 'a source file is .txt, .md, .markdown or .json')
    .describe('The file name; its extension sets the type'),
  text: z.string().max(1_048_576).describe('The whole text of the file, UTF-8, at most 1 MiB'),
  title: sourceTitle.optional(),
  version: sourceVersion.optional(),
  dry_run: dryRun,
});

// --- Questions --------------------------------------------------------------------------

export const ACCESS_KINDS = ['openapi', 'repo', 'staging', 'har'] as const;
const questionText = z.string().trim().min(1).max(2_000);
export const ADDRESSEE_LABELS = ['tester', 'developer', 'product-owner'] as const;
const consentWords = z.string().trim().min(1).max(500);
export const REQUIREMENT_TYPES = ['user_story', 'feature', 'epic'] as const;
const REQUIREMENT_TEXT_MAX_BYTES = 16_384;
const requirementText = z
  .string()
  .refine((t) => t.trim() !== '', { message: 'the text says something' })
  .refine((t) => Buffer.byteLength(t) <= REQUIREMENT_TEXT_MAX_BYTES, { message: `must be at most ${REQUIREMENT_TEXT_MAX_BYTES} bytes` })
  .describe('The whole description it gets, not a part of it');
const requirementProposal = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('create'), title: z.string().trim().min(1).max(200), text: requirementText, type: z.enum(REQUIREMENT_TYPES) }),
  z.strictObject({ kind: z.literal('update'), requirementId: z.string().min(1).describe('Its id or key, e.g. REQ-214'), text: requirementText }),
  z.strictObject({ kind: z.literal('none') }),
]);

/** The fields of one template: what it cannot be asked without, and what it may add. A field of another template is refused by name. */
export const QUESTION_FIELDS = {
  plain: { needs: ['text'], takes: ['options'] },
  access: { needs: ['text', 'access'], takes: [] },
  consent: { needs: ['action', 'host', 'requests', 'data', 'effect'], takes: ['uses', 'expiresInHours'] },
  requirement: { needs: ['text', 'proposal'], takes: [] },
} as const;

export const questionInput = z.strictObject({
  template: z
    .enum(['plain', 'access', 'consent', 'requirement'])
    .describe('plain: a question with up to three options; access: ask for an API description, the code, a staging host or a HAR file; consent: ask to allow one action that changes data on a stand; requirement: propose a change of a requirement'),
  text: questionText.optional().describe('The question; not for consent'),
  missionId: z.string().min(1).optional(),
  addressee: z
    .strictObject({ label: z.enum(ADDRESSEE_LABELS), userId: z.string().min(1).optional().describe('A member of the project; left out, the one its settings name for the label') })
    .optional()
    .describe('Who it is for; anybody who may answer still can'),
  options: z
    .array(z.string().trim().min(1).max(200))
    .min(1)
    .max(3)
    .refine((o) => new Set(o).size === o.length, { message: 'no two options are the same' })
    .optional()
    .describe('plain only: what the person may pick from'),
  access: z
    .array(z.enum(ACCESS_KINDS))
    .min(1)
    .max(ACCESS_KINDS.length)
    .refine((a) => new Set(a).size === a.length, { message: 'an access kind is named once' })
    .optional()
    .describe('access only: what you ask to be given'),
  action: consentWords.optional().describe('consent: what will be done, in words'),
  host: z.string().max(500).optional().describe('consent: the only origin it is done on, e.g. https://shop.example.com'),
  requests: z
    .array(z.string().max(500))
    .min(1)
    .max(10)
    .refine((r) => new Set(r).size === r.length, { message: 'a request is named once' })
    .optional()
    .describe('consent: the exact requests it sends, e.g. POST /orders; no query, no wildcard'),
  data: z.string().trim().max(500).optional().describe('consent: the test data it types, in words, never a secret or a card number; empty when none'),
  effect: consentWords.optional().describe('consent: what changes on the server'),
  uses: z.number().int().min(1).max(20).optional().describe('consent: how many times; 1 when left out'),
  expiresInHours: z.number().int().min(1).max(168).optional().describe('consent: for how long from the answer; 24 when left out'),
  proposal: requirementProposal.optional().describe('requirement: a new one, new words for one there is, or none, answered in words'),
  dry_run: dryRun,
});

// --- The interview checklist ---------------------------------------------------------------

export const CHECKLIST_SECTIONS = ['ui', 'api', 'data-and-roles', 'infrastructure', 'integrations', 'unseen'] as const;
export const CHECKLIST_ROWS_MAX = 20;
const checklistNote = z.string().trim().min(1).max(1_000);

export const checklistRow = z.strictObject({
  section: z.enum(CHECKLIST_SECTIONS).describe('unseen: what cannot be seen from outside the product'),
  text: z.string().trim().min(1).max(1_000).describe('The question, as a person will read it'),
  addressee: z.enum(ADDRESSEE_LABELS).optional(),
  unblocks: z.string().trim().min(1).max(500).optional().describe('What the answer lets the testing do'),
  answer: z
    .discriminatedUnion('kind', [
      z.strictObject({ kind: z.enum(['source', 'rule']), id: z.string().min(1).max(200), note: checklistNote.optional().describe('What it says, and where') }),
      z.strictObject({ kind: z.literal('assumption'), note: checklistNote }),
    ])
    .optional()
    .describe('What answers it already: a source of the mission, a memory rule in force, or your assumption'),
});

// --- Improvements -----------------------------------------------------------------------

const improvementText = z.string().trim().min(1).max(2_000);

export const improvementInput = z.strictObject({
  title: z.string().trim().min(1).max(200),
  current: improvementText.describe('What is seen now'),
  proposal: improvementText.describe('What is suggested instead'),
  evidence: improvementText.describe('What can be measured or shown: a number of steps, a time, a link to a result or a screenshot'),
  place: z.string().trim().min(1).max(2_048).describe('Where in the product: a page, a screen'),
  runId: id('The run it was seen in'),
  dry_run: dryRun,
});

// --- Strategy ---------------------------------------------------------------------------

export const STRATEGY_SOURCE_KINDS = ['mission-source', 'doc-section', 'screen', 'endpoint', 'requirement', 'url'] as const;
export const TEST_LEVELS = ['component', 'component-integration', 'system', 'system-integration', 'acceptance'] as const;
export const QUALITY_CHARACTERISTICS = [
  'functional-suitability',
  'performance-efficiency',
  'compatibility',
  'interaction-capability',
  'reliability',
  'security',
  'maintainability',
  'flexibility',
  'safety',
] as const;
export const TEST_TECHNIQUES = [
  'equivalence-partitioning',
  'boundary-value',
  'decision-table',
  'state-transition',
  'statement',
  'branch',
  'error-guessing',
  'exploratory',
  'checklist',
] as const;
export const RISK_SCALE = ['low', 'medium', 'high'] as const;

const itemFields = {
  text: z.string().trim().min(1).max(1_000).describe('Markdown'),
  source: z
    .strictObject({ kind: z.enum(STRATEGY_SOURCE_KINDS), ref: z.string().trim().min(1).max(300) })
    .optional()
    .describe('Where it was read'),
  assumption: z.literal(true).optional().describe('You assumed it: a person confirms'),
  waitingOn: z.string().min(1).optional().describe('The id of an open question of this mission it waits for'),
};
const strategyItem = z.strictObject(itemFields);
const items = z.array(strategyItem).min(1).max(25);
const unique = <T extends string>(values: readonly [T, ...T[]]) =>
  z
    .array(z.enum(values))
    .min(1)
    .refine((a) => new Set(a).size === a.length, { message: 'named once' });
const linkIds = z
  .array(z.string().min(1))
  .max(50)
  .refine((a) => new Set(a).size === a.length, { message: 'an id is named once' });
const share = z.number().int().min(0).max(100);

export const PRODUCT_AREA_KINDS = ['screen', 'api', 'job'] as const;

/** An area of the product map: what it is, its kind, the roles that work with it (with the test account of each, never a secret), its risk. */
const productArea = z.strictObject({
  ...itemFields,
  kind: z.enum(PRODUCT_AREA_KINDS),
  roles: z
    .array(
      z.strictObject({
        name: z.string().trim().min(1).max(100),
        account: z.string().trim().min(1).max(100).optional().describe('The test account: login or e-mail, never a password or a token'),
      }),
    )
    .min(1)
    .max(20)
    .refine((a) => new Set(a.map((r) => r.name.toLowerCase())).size === a.length, { message: 'a role is named once in an area' }),
  risk: z.enum(RISK_SCALE),
});

export const strategyContent = z.strictObject({
  objectives: items,
  scope: z.strictObject({ in: items, out: items.describe('What is deliberately not tested, and why') }),
  productMap: z.array(productArea).min(1).max(30).optional().describe('The product map: areas (screen, API, background job), who works with each, the risk'),
  approach: items,
  profile: z.strictObject({
    levels: unique(TEST_LEVELS),
    characteristics: unique(QUALITY_CHARACTERISTICS),
    techniques: unique(TEST_TECHNIQUES),
    split: z
      .strictObject({ api: share, ui: share, manual: share })
      .refine((s) => s.api + s.ui + s.manual === 100, { message: 'the split of api, ui and manual adds up to 100' }),
    notes: items,
  }),
  risks: z
    .array(
      z.strictObject({
        ...itemFields,
        likelihood: z.enum(RISK_SCALE),
        impact: z.enum(RISK_SCALE),
        caseIds: linkIds.optional(),
        requirementIds: linkIds.optional(),
      }),
    )
    .min(1)
    .max(50),
  entryCriteria: items,
  exitCriteria: items,
});

// --- Case proposals (ingest) ----------------------------------------------------------

export const SOURCE_REF_KINDS = ['url', 'openapi-operation', 'requirement', 'pasted-text'] as const;

export const proposedCase = z.strictObject({
  title: z.string().trim().min(1).max(300),
  steps: z.array(z.string().trim().min(1).max(400)).min(1).max(20),
  expected: z.string().trim().min(1).max(2_000),
  execution: z.enum(['auto', 'manual']).optional().describe('auto: can be automated; manual (default): stays with a person'),
  technique: z.string().min(1).max(32).optional(),
  priority: z.string().min(1).optional(),
  source: z
    .strictObject({ kind: z.enum(SOURCE_REF_KINDS), value: z.string().min(1).max(100) })
    .optional()
    .describe('What you read to design it'),
  rationale: z.string().min(1).max(400).optional().describe('Why the case is worth having'),
  suiteId: z
    .string()
    .min(1)
    .optional()
    .describe('The suite of this project to file the case in when it is approved (the reviewer can change it); without it the case goes to the project root. An unknown suite, a folder or a suite in the Bin refuses the whole batch'),
});

// --- Cases from pasted text ---------------------------------------------

/** The platform's bounds of a run (`POST /v1/projects/:id/case-generations`). */
export const CASE_GENERATION_TITLE_MAX = 300;
export const CASE_GENERATION_MAX_CASES = 12;
export const CASE_GENERATION_DEFAULT_CASES = 8;
/** Checked by the platform, not here: its 422 (`ticket_too_empty`, `text_too_long`) is what the caller gets back. */
export const CASE_GENERATION_MIN_WORDS = 20;
export const CASE_GENERATION_TEXT_MAX = 12_000;

/** The body of the start, pasted text only: a Jira ticket by its key is a person's to start, from the dashboard. */
export const caseGenerationBody = {
  input: z.strictObject({
    kind: z.literal('pasted-text'),
    text: z
      .string()
      .describe(`The requirement, story or ticket text, at least ${CASE_GENERATION_MIN_WORDS} words and at most ${CASE_GENERATION_TEXT_MAX} characters`),
    title: z.string().trim().max(CASE_GENERATION_TITLE_MAX).optional(),
  }),
  maxCases: z
    .number()
    .int()
    .min(1)
    .max(CASE_GENERATION_MAX_CASES)
    .optional()
    .describe(`How many proposals at most; ${CASE_GENERATION_DEFAULT_CASES} when left out`),
  language: z.string().trim().min(2).max(35).optional().describe("The cases' language; the project's AI language when left out"),
  confirmDuplicates: z
    .boolean()
    .optional()
    .describe('true: go ahead although cases or proposals from this text exist (the platform answers 409 duplicate_source first)'),
};

// --- API catalog proposals --------------------------------------------------------------

export const API_METHODS = ['GET', 'PUT', 'POST', 'DELETE', 'OPTIONS', 'HEAD', 'PATCH', 'TRACE'] as const;

export const proposedEndpoint = z.strictObject({
  method: z.enum(API_METHODS),
  path: z
    .string()
    .min(1)
    .max(512)
    .regex(/^\/[^?#\s]*$/, 'a path template starts with / and has no query')
    .describe('A template: /users/{id}, never /users/42'),
  source: z.enum(['spec', 'code', 'traffic']),
  trust: z.enum(['confirmed', 'derived']).optional(),
  summary: z.string().trim().min(1).max(500).optional(),
  auth: z.array(z.string().trim().min(1).max(100)).max(10).optional(),
  environment: z.string().trim().min(1).max(100).optional(),
  seenAt: z.string().optional().describe('ISO 8601 date and time with an offset'),
});

// --- Review queue ---------------------------------------------------------------------------------

export const REVIEW_STATES = ['pending', 'changes_requested', 'approved', 'rejected'] as const;
/** Every kind of the queue except `question`, which has a tool of its own. */
export const REVIEW_KINDS = ['result', 'proposal', 'discovered', 'endpoint', 'strategy', 'report', 'memory_rule', 'improvement'] as const;
export const REJECTION_CATEGORIES = ['duplicate', 'incorrect', 'out-of-scope', 'low-value', 'not-testable', 'other'] as const;

// --- Outputs --------------------------------------------------------------------------------------

/** A platform object as it came back: the fields named are the ones a caller branches on; the rest pass through. */
export const entity = z.looseObject({ id: z.string().optional() });

export const plannedRequest = z.object({
  method: z.string(),
  path: z.string(),
  query: z.record(z.string(), z.string()).optional(),
  body: z.unknown().optional(),
});

/** One write: what came back, or what would have been sent. */
export const writeOutput = z.object({
  dryRun: z.boolean(),
  request: plannedRequest.optional(),
  result: entity.optional(),
});

/** A strategy proposal: a dry run says whether the platform checked it (true) or it was only planned (false), and the findings. */
export const strategyOutput = writeOutput.extend({ checked: z.boolean().optional(), findings: z.array(z.unknown()).optional() });

/** A batch: how many were asked for, how many the platform applied, and each one's answer. */
export const batchOutput = z.object({
  dryRun: z.boolean(),
  requested: z.number().int(),
  applied: z.number().int(),
  requests: z.array(plannedRequest).optional(),
  results: z
    .array(
      z.object({
        ok: z.boolean(),
        status: z.number().int().optional(),
        id: z.string().optional(),
        error: z.string().optional(),
        code: z.string().optional(),
      }),
    )
    .optional(),
  report: z.looseObject({}).optional(),
});

export const bulkPreview = z.looseObject({
  total: z.number().int(),
  confirm: z.string(),
  expiresInSeconds: z.number().int(),
});
