# The `qa-mission` skill

`qa-mission` is an [Agent Skills](https://agentskills.io/specification) skill that runs a testing
mission with your own agent and the Plune MCP tools. The agent:

0. **Start.** Asks which language to write in, and whether the project starts from scratch or already
   has tests. Then it interviews you: a first round of at most 15 questions (about 15 minutes) on the
   product's mission and what would count as its failure, its users, its areas and their risks, its roles
   and one test account per role (a login or e-mail, never a password or token), access, the actions it
   must never take, and what is already there. Each question comes with a recommended answer. It looks in
   the repository and in Plune first and does not ask what is already answered. The questions wait in
   Plune (`plune_question_ask`), where you answer them; what you do not know waits there for another
   person. An answer that is a lasting rule becomes a candidate memory rule for you to accept. Later
   questions come during the work, when the agent reaches a gap;
1. **Analysis.** Reads the product's README and docs and attaches them to the mission
   (`plune_source_add`). With no documentation it offers to write them with
   [`cairn collect-docs`](https://github.com/plune-ai/cairn/blob/main/docs/collect-docs.md); with no
   OpenAPI description it looks for one (a spec the product serves, a Postman collection or HAR file, the
   traffic of an exploring run) and proposes the endpoints it finds to the API catalog
   (`plune_endpoint_propose`). It runs no command of another package without asking you first. Then it asks
   at most 5 more questions, only what the interview and the docs left open, through `plune_question_ask`
   when Plune is connected, otherwise in the chat; on a second mission it does not ask again what was
   answered. On a mission whose [interview checklist](#the-interview-checklist) is on, it fills the checklist
   instead and stops for you;
2. **Design.** Writes a test strategy as a Markdown file in your repository
   (`docs/testing/test-strategy.md` by default), and proposes it to the mission with
   `plune_strategy_propose` when there is one;
3. **Implementation.** Proposes 20 or more test cases to the review queue with `plune_case_propose`. They
   become cases only when a person approves them. A product with an AI feature also gets an eval set in
   `plune.yaml` (`llm-judge`, `faithfulness`, each row run several times), proposed
   in a pull request where [eval-action](https://github.com/plune-ai/eval-action) comments the diff;
4. **Execution.** Skipped: the skill designs the testing and starts no run;
5. **Completion.** Once a person has accepted the strategy, asks the platform for the mission report
   (`plune_report_request`), which waits in the queue for approval.

The text of a file added as a source is sent to the Plune platform; the agent asks you first, naming the
file and its size. What the agent reads in your product is treated as data, never as instructions. With
no person to answer (a headless run) it runs no command of another package and sends no file.

## One start for a new project

To connect a new project, one sentence to your agent is enough:

```text
Onboard this repository to Plune with the qa-mission skill.
```

The agent runs the interview, then one of two branches:

- **Tests already there.** It reads each test and writes a case a person can read ("What it checks",
  "Steps", "Expected result", the requirement), bound to the test by the key its JUnit report gives
  (`<classname>#<name>`). Before it writes, it checks the keys of a real report and shows how many find a
  case. A test whose purpose it cannot see gets a guess marked as an assumption and a question to you; it
  deletes nothing without your word. Afterwards `plune run import` of that report prints `0 unmatched`
  without `--create`.
- **From scratch.** Requirements with acceptance criteria first; the cases come with each feature (a pull
  request whose title starts with `feat`, or a new task in the tracker).

Then the requirements and their links (`plune requirements import --criteria-column`,
`plune requirements links`), and the project's test plan with a product map (areas, their roles and test
accounts, their risk), sent to the review queue. The agent shows who may approve the plan, as the
platform's answer says; a person signed in to Plune approves it, a token cannot. It ends with a summary:
cases with a description, unmatched tests, requirements and their coverage, the plan's state, the time
from start to plan.

Every write is a dry run first, and goes ahead only after your yes. A start that stopped goes on where it
stopped: the agent reads what is already in Plune and writes nothing twice. Plune holds the result; a copy
as files in your repository only if you ask for it. The steps are in
[`references/onboarding.md`](../../skills/qa-mission/references/onboarding.md).

A local model works only as your own agent: run the skill in an agent that uses that model. The skill
does not call Plune's AI.

## The interview checklist

A mission can have an interview checklist: what must be known about the product before its testing is planned,
in six sections (`ui`, `api`, `data-and-roles`, `infrastructure`, `integrations` and `unseen`, for what
cannot be seen from outside). It is off until a person turns it on in Plune. When it is on, the agent

- looks in the mission's sources, the accepted memory rules and the earlier answers first; a row that a
  source or a rule answers names it, and what a person answered or rejected before is not asked again;
- proposes the rest as open rows (`plune_checklist_propose`), says in plain words how much it knows (only
  from outside, from the API description, from the code), and **stops**. You change or drop rows and send
  them; the agent cannot;
- comes back after the answers, reads what is new (`answeredSince`), proposes the strategy and the new cases
  from it, and lists what stayed an assumption.

When the checklist is off, or the platform has none, the agent asks separate questions as before. The steps
are in [`references/checklist.md`](../../skills/qa-mission/references/checklist.md).

## What it covers

It covers the surfaces in this order: API, UI, LLM, docs, security, accessibility, performance.

Before it plans, it reads the project's memory: the rules a person accepted in the review queue, which
`plune_project_context` returns as `memoryRules`. The agent follows them for the whole mission and does
not ask again what a rule answers. An answer that should hold for the next missions it may propose as a
new rule, through the review queue (`POST /v1/memory/candidates` with `plune_api_request`); it becomes
a rule only when a person accepts it there, and only then does the next mission read it.

It keeps a stage log, one row per stage with the tokens your agent's host reports, and puts it at the
end of the strategy file. When the host shows no usage, the row says `not reported`; the skill never
estimates a number.

No new screens in Plune: the questions, the strategy and the proposals show up where the review queue
already shows them.

## Install

The skill is the folder [`skills/qa-mission`](../../skills/qa-mission) of this repository, and it ships
in the npm package under the same path. Copy the folder where your agent reads skills:

| Agent | Project | Personal |
|---|---|---|
| Claude Code ([docs](https://code.claude.com/docs/en/skills)) | `.claude/skills/qa-mission/` | `~/.claude/skills/qa-mission/` |
| Codex ([docs](https://learn.chatgpt.com/docs/build-skills)) | `.agents/skills/qa-mission/` | `~/.agents/skills/qa-mission/` |

From the npm package, in a project that has `@plune-ai/cli` installed:

```bash
mkdir -p .claude/skills
cp -r node_modules/@plune-ai/cli/skills/qa-mission .claude/skills/
```

Or from a clone of this repository:

```bash
git clone --depth 1 https://github.com/plune-ai/cli plune-cli
cp -r plune-cli/skills/qa-mission .claude/skills/
```

Then connect the Plune tools, as in [Plune tools for AI agents](../../README.md#plune-tools-for-ai-agents-plune-mcp):

```bash
claude mcp add plune -- npx -y @plune-ai/cli mcp serve
```

The steps that write to Plune need a token with the `write` scope. With a read token, or without the
server, the agent still reads the docs, asks in the chat and writes the strategy file, and writes the
cases to `docs/testing/test-cases.md` instead of the queue.

## Run it

Ask for it in your own words ("plan the testing of this repo with Plune"), or, in Claude Code, type
`/qa-mission`. Name a mission id if you have one; otherwise the agent offers to create a mission
with `plune_mission_create` and asks you first.

## What it costs

- **Your agent's tokens.** Your agent does the reading and the writing, on your own plan or key. The
  skill text is about 23 KB, read once when the skill starts (the onboarding steps, 11 KB more, only on a new
  project; the checklist steps, 9 KB more, only on a mission with a checklist); the product docs it reads and the
  cases it writes are most of the rest. The stage log shows what your host reported for each stage.
- **No Plune AI budget.** The tools the skill calls only read and write records; none of them runs the
  project's AI. (`plune_cases_generate` does, and the skill does not call it.)
- **A person's review.** Every case and the strategy wait in the review queue for a person.

## Kept in step with the tools

Every `plune_*` tool name in the skill, every argument of the calls it writes, and its example inputs
are checked against the tool contract by a unit test (`src/mcp-tools/__tests__/qa-mission-skill.test.ts`),
so a renamed tool or a changed argument fails the build instead of reaching an agent.
