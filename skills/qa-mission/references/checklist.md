# The interview checklist of a mission

An interview checklist holds what must be known about the product before its testing is planned: rows by
section, each one a question. You fill it; a person edits the rows, drops some, adds their own and
sends them. Only then does each open row become a question to people. You cannot send, edit or drop a
row, and you do not look for a way around that.

Use it only when the checklist of the mission is on (`enabled` is `true`). It is off until a person
turns it on in Plune. Off, or a platform without checklists: ask separate questions, as stage 1, step 7
of the skill says.

## 1. What is there already

Read, before you write a row:

- the checklist, `plune_get(kind, id)` with `kind` `mission-checklist` and the id of the mission: its
  rows, `maxRows`, and how many rows of each section are `unknown`, `asked`, `answered` or `assumed`;
- the sources of the mission, `plune_mission_get(missionId)`: their ids are what an answer cites;
- the rules in force, `memoryRules` of `plune_project_context()`;
- every question of the project so far, `plune_question_list()`, all pages: the ones answered, waiting
  and rejected. The words of an answer are in the entry: `plune_get(kind, id)` with `kind` `review-item`.

## 2. Sources first, people last

Go through every section and write down what the testing needs to know there:

| Section | What belongs in it |
|---|---|
| `ui` | screens, flows, states, browsers and devices, languages |
| `api` | the description of the API, authentication, limits, errors |
| `data-and-roles` | roles, a test account for each by login, never a password; test data, what may be created or deleted |
| `infrastructure` | environments, builds, what may never be touched |
| `integrations` | payment, delivery, mail and other services, and their test modes |
| `unseen` | what cannot be seen from outside: background jobs, retries, limits, rules nobody wrote down |

For each thing, look for the answer in this order, and stop at the first that has it:

1. **A source of the mission says it:** a row with `answer` `{ "kind": "source", "id", "note" }`. `note`
   says what it says and where (file and section). A source that is not attached yet is attached first,
   by the rules of stage 1, step 4.
2. **A memory rule in force says it:** a row with `answer` `{ "kind": "rule", "id", "note" }`.
3. **A person answered it before:** no row. Use the answer, and cite it in the strategy as part 5 says. A row cannot cite a question, and asking again is not allowed.
4. **It was asked and waits, or it was rejected, or a person dropped its row:** no row either. What
   depends on it is an assumption, and you say so.
5. **Nobody knows it yet:** an open row, without `answer`. This is what people are asked.

Never give an open row an `answer` of your own guess to make it look known. `{ "kind": "assumption",
"note" }` is for what you take for granted and the person may well correct; say it in the message too.

A checklist holds at most `maxRows` rows, the answered ones and the ones already there included. Keep the
rows whose answer changes the plan. An open row has the question in words a person can answer without
you, one question a row, with your recommended answer in it; `addressee` (`tester`, `developer` or
`product-owner`) when it is clear who knows; and `unblocks`: what the answer lets the testing do. Every
section where something is missing has a row; a section where nothing is missing has no open row.

## 3. Say how much you know

Say in plain words, in the chat, what your knowledge rests on. Name each level you have, and what the
missing ones hide:

- **only from outside:** "I have seen the pages of the shop, and nothing behind them."
- **from the description of the API:** "I know which requests the shop takes, not why it refuses one."
- **from the code:** "I have read what the code does; whether it was meant is still a question."

What a level cannot show goes into the `unseen` rows, not into the strategy as a fact.

## 4. Propose, then stop

`plune_checklist_propose` is not in the first tool list of every client: switch it on with
`plune_discover_tools(names)`. Call `plune_checklist_propose(missionId, rows, dry_run)` with `dry_run`
`true`, then once without it. An example, for a shop with payment and delivery:

<!-- input: plune_checklist_propose -->
```json
{
  "missionId": "m_123",
  "rows": [
    {
      "section": "ui",
      "text": "Which ways to pay does the checkout show?",
      "answer": { "kind": "source", "id": "src_1", "note": "README.md, Checkout: card, or cash on delivery" }
    },
    {
      "section": "infrastructure",
      "text": "Where may the tests place orders?",
      "answer": { "kind": "rule", "id": "rule_1", "note": "Staging only, never the live shop" }
    },
    {
      "section": "api",
      "text": "Where is the description of the payment API? Recommended: attach its OpenAPI file to the mission.",
      "addressee": "developer",
      "unblocks": "API checks of the payment step"
    },
    {
      "section": "integrations",
      "text": "Does the payment provider have a test mode on staging? Recommended: yes, with its published test cards.",
      "addressee": "developer",
      "unblocks": "Paid orders from start to end"
    },
    {
      "section": "unseen",
      "text": "What happens to a paid order when the delivery service does not answer? Recommended: it is kept and sent again.",
      "addressee": "product-owner",
      "unblocks": "Cases for a failed delivery"
    }
  ]
}
```

The answer has the rows added and the ones `skipped`: `repeated` is on the checklist already, `dropped`
was taken off by a person. Propose neither again, in other words either.

**Then stop.** Write one message: the level of knowledge (part 3), how many rows are answered and from
what, how many are open, and that a person looks at them in Plune, changes what is wrong and sends them.
Do not send the open rows as questions with `plune_question_ask`, and do not go on to the strategy. Go on
when the person says that the rows are sent or answered, or tells you to go on without them; what is
still open is then an assumption.

A headless run has nobody to wait for: propose the rows, write in the stage log that they wait for a
person, and go on to the strategy, where each open row is an assumption with the question in its text.
`waitingOn` takes a question, so it is only for a row that was sent (`questionId`).

## 5. Come back after the answers

1. Read what was decided since you last looked: `plune_question_list(missionId, answeredSince)`.
   `answeredSince` is the time of your last look **minus one minute**, so that an answer written at that
   moment is not lost; on the first return it is the `createdAt` of the first row you proposed, minus a
   minute. Follow `nextCursor` to the end, a page may be empty and still have one. Drop the entries whose
   id you have already read: the overlap gives some twice.
2. Read the words of each answer from its entry, `plune_get(kind, id)` with `kind` `review-item`: a page
   leaves them out. An entry with the state `rejected` has no answer.
3. Read the checklist again. `answered`: use the answer. `assumed` with `unanswered`: the question was
   rejected, so it stays an assumption. `asked`: still waits. `unknown`: not sent yet, or `held` by a
   limit until the time it names; the person sends it again later.
4. Update the strategy. An item that an answer settles is no assumption any more: its `source` is
   `{ "kind": "doc-section", "ref": "answer to question <id>" }`. Propose the whole strategy again (stage 2). Refused with `strategy_waiting`: an earlier
   version waits for a decision; ask the person to decide it first, and keep the new one ready.
5. Update the cases. Propose the new ones (stage 3). A case that waits in the queue or is in the project
   already and that an answer makes wrong: name it and what changes, and do not change it without the
   person's yes.
6. Propose an answer that is a lasting rule as a memory rule.
7. Say what is left: list by section each row that is still an assumption, and why (rejected, waiting,
   not sent, assumed by you), and what in the plan rests on it.

Never ask again what was answered or rejected, in other words either, and not on a second mission. An
answer opened a new question: propose it as a new row, and stop again as in part 4.
