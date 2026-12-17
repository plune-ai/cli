# Onboarding a project: the one start

One prompt to the agent ("Onboard this repository to Plune with the qa-mission skill") takes a project
from nothing in Plune to a test plan in the review queue. The person only answers questions and says
yes before each write. The steps run in this order; each one uses a skill step or a CLI command that
already exists.

1. Resume check
2. Start interview (stage 0 of the skill)
3. Branch: tests already there, or from scratch
4. Requirements with acceptance criteria, and their links to tests
5. The project's test plan
6. Reports into runs
7. Summary

Note the time when you start (`date`): the summary gives the time from start to plan.

Before every write to Plune: run it as a dry run first, show the person what it would write, and
write only after they say yes.

## 1. Resume check

What is done is read from Plune, never from a local file, so a stopped start goes on where it stopped
and writes nothing twice:

- questions asked and answered: `plune_question_list()`;
- cases: `plune run import <report> --check` (step 3a) — it looks up every test of the report by its key
  (`POST /v1/test-cases/resolve`) and writes nothing;
- requirements: `GET /v1/requirements` with `plune_api_request(method, path, query)`;
- the plan: `GET /v1/projects/<id>/test-plan`; `waiting` says a proposal still waits in the queue.

Skip each step whose result is already there, and say which you skipped.

## 2. Start interview, then the memory rules its answers give

Stage 0 of the skill: language, project state, the interview. The answer "tests already there" leads to
3a, "from scratch" to 3b.

Every topic is mandatory, these two as much as the others: the roles, and one test account per role,
and the access (a running environment, the repository, an API description). Each topic ends either with
a question to the person or with a cited source: a file and its section, the id of a question already
answered, or the id of a memory rule. A plan draft, an earlier proposal, or your own guess is not an
answer: a test account that only a plan names is still a question. Before step 3, list the topics, each
with its question id or its source; a topic with neither is asked now.

The answer of the person is kept in Plune as a question with its answer: send the question with
`plune_question_ask(template, text, options)` even when the person already answered it in the chat,
and read the answer back with `plune_question_list(state)`. An answer given only in the chat is lost.

## 2b. Memory rules from the answers

Do not skip this step. Read the answers with `plune_question_list(state)`. Each answer that states a
lasting rule (a forbidden action, a role, a test account, an access, an environment) is proposed as a
candidate memory rule, one per answer, with the answer as its source:

<!-- input: plune_api_request -->
```json
{
  "method": "POST",
  "path": "/v1/memory/candidates",
  "body": {
    "source": { "kind": "answer", "id": "<question id>" },
    "text": "The rule in your words, with the account's name and never a secret"
  }
}
```

It is `plune_api_request` (switch it on with `plune_discover_tools(names)` when it is not in your tool
list). The candidate waits in the review queue; it is a rule only once a person accepts it there.
Propose only what the person said. Not connected: list the rules you would propose in the summary.

## 3a. Tests already there

The pain here is old tests nobody can read, and a manager's question "what is covered?". Each test gets
a case a person can read, bound to the test by the key its report gives, with no duplicates and nothing
left for the Discovered queue.

1. **Find the tests**: the test files (JS/TS, Python, Java, C#, Rust, Gherkin), the runner, and the
   command or CI job that writes a JUnit XML report. Ask before you run the project's test command.
2. **Take the keys from a real report**, never build them by hand. A JUnit test's key is
   `path-title` with the value `<classname>#<name>`, as the report writes them (a Playwright report:
   the file and the titles joined by `#`). `plune run import <report> --check` prints them: it reads the
   report with the import's own reader, so the key it prints is the key the import sends.
3. **Check before you write**, and write nothing yet: run `plune run import <report> --check`. It looks
   every test up with `POST /v1/test-cases/resolve` and prints `found <key> -> case <id>` or
   `not found <key>`, then how many tests of the report find a case and how many do not. Show the
   person that count. It sends no results and makes no run.
4. **Write a human case for each test**: read the test's code, and write its description with these
   sections: "What it checks", "Steps", "Expected result", and "Requirement" when you know it. A test
   whose purpose you cannot see: write your guess marked "Assumption:", and ask the person "What
   should this test check?" with `plune_question_ask(template, text, options)`. Never delete a test or a
   case without the person's word. Put the cases in a JSON file, one entry per test:
   `[{ "key": "<key as --check printed it>", "title": "...", "description": "..." }]`; an entry may add
   `"steps"` and `"expected"`, and `"caseId"` for a case a person already wrote for that test.
5. **Write, after a yes**: run `plune cases link <report> --from cases.json` first. It is a dry run: it
   looks every key up and prints what it would do. Show it, and on a yes run it again with `--yes`:
   - the key finds no case: it creates one with the key (`POST /v1/test-cases`, automated, with the
     report's file or class as its spec), or with `caseId` adds the key to that case;
   - the key finds a case: it leaves it as it is. A case with no description (an earlier report import
     made it, with only the function name) gets the description of the file; a description already
     there is never rewritten, because a person may have changed it in Plune;
   - a key another case already holds (a 409, or a case in the Bin): it prints `owned` with the
     `ownerCaseId` and makes no second case. Create nothing by hand either: read that case, or ask the
     person to restore it from the Bin;
   - a key it adds goes with the case's current keys: `PATCH` with `externalKeys` replaces the whole list;
   - a lookup that answers anything but a list (a 403, a 429, a 500) stops the command before it writes,
     with the error. Never read it as "no case": that is how duplicates are made. Do not fall back to
     `plune_api_request` to write around it; tell the person what answered.
6. Both commands send `User-Agent: plune-cli/<version>`. Your own HTTP client, if you ever write one,
   sends an explicit `User-Agent` too: the platform's edge can refuse a library's default one with a 403.
7. Then import the same report (step 6 below): it prints `0 unmatched`, without `--create`.

A second run on the same repository changes no case count and meets no 409.

## 3b. From scratch

1. Requirements first, each with its acceptance criteria (step 4).
2. Cases come with each feature. A feature is a pull request whose title starts with `feat`, or a new
   task in the tracker. When one starts, write its cases with it and propose them to the review queue
   (`plune_case_propose`, with the requirement key as the source).

## 4. Requirements and links

1. Find the documents that hold requirements (README, `docs/`, decision records, specifications, issue
   templates) and list the documents to the person before reading them.
2. Write the requirements as a Markdown table, one row each: key, requirement, acceptance criteria,
   priority, source. The source is the file and its section, or "answer to question <id>" for a
   requirement the interview gave. A row without a source is not written. A requirement you infer
   rather than read is marked as an assumption in its source cell.
3. `plune requirements import <file>` lists the tables, numbered from `#0`. Then, for the first one,
   `plune requirements import <file> --table 0 --key-column Key --text-column Requirement --criteria-column "Acceptance criteria"`
   is a dry run: show it, and add `--yes` after the person's yes.
4. Links: a table of requirement key and test (an exact case title or the test's source path), then
   `plune requirements links <file> --table 0 --requirement-column Key --test-column Test` as a dry
   run, and the same with `--yes`. `--fail-on-unmatched` makes a link that matched nothing fail the
   command.

## 5. The project's test plan

Build it from the interview, the requirements and the tests already there, in the sections of a
strategy (see [tool-calls.md](tool-calls.md)), plus the product map:

- `productMap`: up to 30 areas, each with `text`, `kind` (`screen`, `api` or `job`), `roles` (each a
  `name` and its test `account`, a login or e-mail, never a secret) and `risk`. A role's account
  comes from an answer (step 2) or a cited source, never from your own guess. Like every item, an
  area rests on exactly one of `source`, `assumption` or `waitingOn`. An item that waits for a question
  of no mission rests on an assumption that names the question's id.
- Send it with `plune_strategy_propose(content, dry_run)` and no `missionId`. The platform has no
  check-only route for a project's plan, so the dry run shows the planned request only.
- The answer carries `approval`: show `approval.text` to the person as it is, with its link
  (`approval.url`, or `approval.path` when there is no url). A person signed in to Plune approves
  it in the review queue. Never try to approve it with the token: the platform refuses a token
  (403 `session_required`).
- A 409 `strategy_waiting` is not an error: an earlier plan still waits for a decision. Tell the person
  so, with the link in the answer's `url` or `path`, and send no new plan until that one is decided.
- Once a person approves it, `GET /v1/projects/<id>/test-plan` shows a new version number: name it as
  the confirmation.

## 6. Reports into runs

- `plune run import <report>` without `--create` when the cases already carry the report's keys;
  `--create` sends the tests nothing matched to the review queue instead.
- Several XML files of one test run: import their folder in one command
  (`plune run import <folder> --key <key>`). That is one run.
- Separate imports that share a `--key`: each import closes the run unless `PLUNE_SHARED_RUN=1` is set
  on every import but the last. The CLI warns when a shared key would close it.

## 7. Summary

End with the numbers, read from Plune, not counted from what you sent:

- cases with a human description, and how many tests of the report are still unmatched;
- requirements, and how many of them are covered;
- the plan: its state in the review queue, and who may approve it (`approval.text`);
- how the manager reads it all: suggest that the person invites the manager as a project member with
  the `reader` role, which takes no seat that writes, with the steps at
  https://docs.plune.ai/platform/team/members/#invite-a-manager-to-read;
- the time from start to plan;
- the questions still waiting, and the candidate memory rules you proposed in step 2b, with their
  question ids; none proposed: say why (no answer stated a lasting rule).

Plune holds the result. A copy as files in the project's repository (for example
`docs/testing/`) only when the person asks for it.
