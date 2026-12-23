# Work, grading, browser and testing

Most changes are fixes: the `cockpit-fix` skill proves one with the declared test gate before and
after, with no [work order](concepts.md#work-order). Write a work order when the result must be held
to criteria someone else set, graded by something other than the agent that did the work, or carried
across sessions. The `cockpit-work` skill walks an agent through the loop below; the
`cockpit-browser` skill runs the commands in [Browser evidence](#browser-evidence).

## Write a work order

A work order is `workorders/<id>.md`. Its YAML front-matter is the whole contract cockpit accepts,
checks and grades; the Markdown body is yours, and cockpit never reads it.

```markdown
---
id: WO-1
objective: Signing in with an expired session sends the person back to where they were.
scope:
  - src/auth/
  - tests/auth/**
  - web:src/routes/login.ts
depends_on: []
gates: [unit]
criteria:
  - id: AC1
    text: After sign-in, a person whose session expired returns to the page they asked for.
    check: { gate: unit, select: "test:returns to the requested page" }
  - id: AC2
    text: The redirect target is never another origin.
    check: [npm, test, --, auth/redirect]
    source: docs/security/redirects.md
non_goals:
  - Changing how sessions expire.
---

Notes and plan go here.
```

| Field | Meaning |
| --- | --- |
| `id` | The file's name without `.md`: letters, digits, `.`, `_` or `-`. |
| `objective` | One outcome, in a sentence. |
| `scope` | Paths and globs the work may change. A plain path covers what is below it; `*` stays within a directory and `**` crosses them. `<sibling slug>:path` names a sibling's file. |
| `depends_on` | Orders that must be done before this one signs off. |
| `gates` | Declared `[testing]` gates `work check` runs besides the criteria's checks. |
| `criteria` | One to twelve, each an `id`, a `text` a reviewer cannot read two ways, an optional `check` and an optional `source`. |
| `check` | `{ gate, select }` runs a declared gate, optionally selected as `test-run --select` takes it; a list is an argv cockpit runs from the cockpit root, without a shell. |
| `source` | A file the criterion comes from. Its bytes are part of the contract, so a changed source makes the order stale. |
| `non_goals` | What the order deliberately leaves alone. |

A refusal names each field it rejects. The digest an acceptance binds covers the front-matter, the
bytes of every `source`, and the commit each repository stood at when accepted. A check runs like a
product test stage: from the directory holding `cockpit.toml`, with `PATH` and the same non-secret
variables, judged by exit status, for at most `work.verification_timeout_seconds`.

## Accept, check, grade and close

<!-- cockpit:ref command=work status --> <!-- cockpit:ref command=work accept -->
<!-- cockpit:ref command=work check --> <!-- cockpit:ref command=work grade -->
<!-- cockpit:ref command=work acknowledge --> <!-- cockpit:ref command=work signoff -->
<!-- cockpit:ref command=work retry -->

```sh
npx --no cockpit work accept --config cockpit.toml --work-order WO-1
npx --no cockpit work check  --config cockpit.toml --work-order WO-1
npx --no cockpit work grade  --config cockpit.toml --work-order WO-1
npx --no cockpit work signoff --config cockpit.toml --work-order WO-1
npx --no cockpit work status --config cockpit.toml
```

An order moves draft → accepted → graded → done. `work status` also shows three states it
derives: **stale** when the file or a source changed since acceptance, **blocked** while an open
question waits or the attempt cap is reached, and **draft** before acceptance. `partial` and
`abandoned` are closures. The work-in-progress cap, `work.wip_cap`, counts accepted orders that are
not closed, and `work accept` refuses a new one past it. A grade whose verdict is `unmet` counts an
attempt; a failed check does not, since its cause may be cockpit's. A grade that a cockpit or machine
error ends before it reaches a verdict counts none: a check that could not run (its command is not on
cockpit's search path, or the executor or a gate failed), a gate left DEGRADED only by stages the
environment kept from running (no running stack, a stage command cockpit could not start, or no
`testing.stages[].select.<kind>` for the selection), an evaluator that could not run or whose answer
cockpit could not read, a change that could not be read, or another command holding the order's
lock. It answers `WORK_GRADE_INTERRUPTED` with that error's code and fix, and the record and
`work status` keep it under `interrupted` until a grade reaches a verdict. `grade --criteria` answers
the same way and never shows the evaluator a check that could not run. Which errors count is decided
by cockpit's own codes, so a check or stage that times out, prints too much or names a command file
the work removed still fails the grade, and so does a gate the checkouts changed under (VOID). Under `checks` and `off` nothing
judges, so there is no cap. At `work.attempt_cap` the order is blocked until it is closed or given
fresh attempts. An amendment a person accepts resets the count. One the agent accepts keeps it, or
reordering a list in its own contract would undo the cap. When the contract is right and the
attempts failed for a cause now fixed, the agent runs
`work retry --work-order <id> --note <the root cause>`, which gives a fresh set of attempts at the same
contract and base. The record keeps who retried, the failed count, the cause and, in brief, what
failed. The number of retries is bounded, by `MAX_RETRIES` in
[the record store](../packages/cockpit/src/work-orders/store.ts); past it the agent closes the order
as partial or abandoned and reports what keeps failing.

- **accept** records the contract. Run it again after editing an accepted order to accept the change
  (an [amendment](#amendments)). The check base stays the commits recorded at first acceptance.
- **check** runs every criterion's check and the order's gates, in the order the contract lists
  them. It is feedback before a grade, so it records only how each criterion's check
  [failed before it first passed](#checks-seen-failing), and reports when under `failedBeforePass`.
- **grade** grades the order the way [`[work] grading`](#how-an-order-earns-done) says, and reports
  every changed file outside `scope` since the base commits under `outOfScope` (the order's record
  keeps the first 512 and, past them, the count as `outOfScopeTotal`). Where a model
  grades, each such change is judged by the standing criterion `scope-changes-necessary`; under
  `checks` grading any change outside scope fails the grade. [Weakened tests](#test-protection) are
  judged the same way. A change [another open order holds](#several-open-orders) is left to that
  order's grade.
- **signoff** closes a graded order as done; under `off` it closes any open order, as `ungraded`
  unless it already holds a passing grade. `--partial --note <what is left>` or
  `--abandon --note <why>` closes any open order without a passing grade. Every closure first needs
  each [decision](#decisions) recorded on the order to be resolved.
- <!-- cockpit:ref command=work note --> <!-- cockpit:ref command=work answer --> **note** records a
  note; `--ask` records an open question, which blocks the order until
  `work answer --question <n> --text <answer>` answers it.
- <!-- cockpit:ref command=work recover --> **recover** inspects the lock a crashed command left on
  an order, naming its holder and what it checked. `--apply`, which an agent may run, removes the
  lock only once the holder is shown gone: the lock records the writer's host and whether it ran in
  a container, a holder on another host or in a container this machine's Docker does not list stays
  unknown, a container cockpit labels counts as gone only when it is stopped, and a holder on this
  machine is probed by process. When Docker is installed but cannot be read, it refuses. What it
  checked goes into the order's record under `recoveries`.

<!-- cockpit:ref path=packages/cockpit/src/guards/evaluator.ts --> cockpit keeps what happened in
`.cockpit/work-orders/<id>.json`, committed with the work: who passed each step, each check's
result, how a criterion's check failed before it first passed, the grade with the evaluator that answered and those passed over, notes, and how the order
closed. The guard denies an agent's writes there as
[guard controls](safety-and-autonomy.md#configuration-git-and-guard-controls). That holds only for
the tool calls the guard inspects; a process outside the guard can still replace a record.

### Several open orders

Open orders share one tree, and uncommitted work names no order, so a grade goes by scope. A
changed path outside this order's `scope` and inside another open order's accepted `scope` is that
order's work: this order's grade, `work acknowledge` and `test-run`'s protection for this order
leave it out of the change, out of `outOfScope` and out of test protection, and the grade lists it
under `otherOrders`, by order. A path inside this order's own `scope` stays its own, even when
another order's scope names it too, and so does a move with either side there. A path that differs
between the two orders' base commits stays this order's, since the other order's diff would not
show all of its change. `cockpit grade` with a `scope` does the same; without one, the whole
uncommitted change is graded.

The other order's grade judges what it was left. So an order whose grade left changes to an order
that then closed partial or abandoned does not close as done until it is graded again, and once an
order has closed done on such a grade, the order holding the changes closes partial or abandoned
only through a person.

## Who passes each gate

The agent accepts, amends, answers, retries and signs off its own work orders; the grade still judges the
work. A few steps lower the bar the agent's own work is held to, so they are a person's. The command
refuses with `WORK_PERSON_REQUIRED` and records the step; a person runs `npx --no cockpit approve` in a terminal
outside the agent, which re-checks the step, shows what is being decided and applies it only on a
yes. Nothing is typed back.

- an amendment that removes a criterion or gate, or that no model can judge under `checks` grading,
  or that follows a grade finding the agent's amendments lowered the bar ([Amendments](#amendments));
- a signoff after such a finding, or one that would leave another order's changes ungraded;
- acknowledging a test weakening under `checks` grading ([Test protection](#test-protection)).

These steps are best-effort. The guard keeps an agent's tool call from running `approve`, and
`approve` needs a terminal on both standard input and error, but cockpit cannot tell a person
from a program driving a terminal. The enforced check is a required `work verify` job on the
protected branch.

<!-- cockpit:ref command=work verify --> `work verify` checks every record against its order: an
open order whose contract changed since acceptance fails, and so does a done order without a passing
grade of its accepted contract, and so does a [decision record](#decisions) an order cites that is
gone or no longer names the order. A workflow job for it:

```yaml
work-verify:
  runs-on: ubuntu-latest
  steps:
    - uses: actions/checkout@v4
    - uses: actions/setup-node@v4
      with: { node-version: 24 }
    - run: npm ci
    - run: npx --no cockpit work verify --config cockpit.toml
```

Make the job a required status check on the protected branch, so a closed order reaches the branch
only if its records verify.

## How an order earns done

<!-- cockpit:ref schema=work.grading --> `[work] grading` says what `work grade` does, and the
record, `work status` and `doctor` always say which way each order closed:

| `grading` | `work grade` | Closes as |
| --- | --- | --- |
| `independent` (default) | runs the checks, then an evaluator grades each criterion against them and the change | `graded` |
| `checks` | runs the checks; every criterion needs one, and the grade passes only when cockpit ran each and all passed and nothing changed outside `scope` | `checks-passed` |
| `subagent` | runs the checks, then records the verdict the working agent submits with `--from-subagent`, `--verdict` and `--note`, under the same rules as `self`; with none of the three, a separate evaluator grades as under `independent` and the record says so | `subagent-reported`, or `graded` when the evaluator answered |
| `self` | runs the checks, then records the agent's `--verdict met` or `unmet` with a `--note` saying what it checked; the verdict covers the standing criteria too, so the note must name each path changed outside `scope` and each flagged test file (or a directory above it), and a failed check still fails it | `self-reported` |
| `off` | refuses, because nothing grades; `work signoff` closes the order, whatever its checks showed | `ungraded`, unless it already holds a passing grade of its accepted contract |

The signoff gate applies on top in every mode. A grade counts only if it was made under a mode at least
as strong as the one now in force: after `[work] grading` moves to a stronger mode, `work signoff`
refuses to close an order as done on an older, weaker grade until it is graded again, and `work verify`
reports a done order whose grade is weaker than the current mode. `partial` and `abandoned` stay open.

### How grading can run

The grader is optional. Moving to a weaker choice takes a person; an automatic fallback only ever
moves to one at least as strong.

| Choice | Configure | Who answers cockpit | What it proves | Falls back to, and when it cannot run |
| --- | --- | --- | --- | --- |
| Another CLI | `evaluators = ["codexcli"]` from a Claude Code session, or both tools listed | cockpit reads that process directly | a separate process of another tool judged the change, read-only by its tool's mechanism | the next listed tool, when one is missing, signed out, rate-limited, timed out or refused by its environment; when none answers, a refusal names each cause |
| Same CLI, separate run | one tool listed, or `--evaluator <tool>` | cockpit reads that process directly, with a warning | the same, but one tool is judging its own kind of work | as above for a list; `--evaluator` runs only that tool. The warning (`EVALUATOR_IS_RUNNING_TOOL`) appears only where the running tool is detected: Claude Code and Codex |
| Native subagent in the session | `grading = "subagent"` | the working agent relays it | only that the working agent says a subagent answered: cockpit cannot verify one ran; read-only is enforced by the generated tool list in Claude Code and instructed elsewhere | a separate process as above, stronger, when the agent runs `work grade` with nothing submitted because it cannot spawn one; refused when no process answers either. Once that process finds the work unmet, a relayed verdict cannot replace it, not even after an amendment the agent accepts; only one a person accepts clears it |
| Checks only | `grading = "checks"` | nothing judged by a model | cockpit ran every criterion's check, all passed, and nothing changed outside `scope`; it cannot judge whether a test proves its criterion, or a change's quality, documentation or decisions | needs no agent tool, so it always runs; a criterion with no check makes `work grade` refuse, so it cannot pass |
| The agent itself | `grading = "self"` | the working agent | only the agent's own claim; a failed check still fails it | needs no agent tool, so it always runs |
| No grader | `grading = "off"` | nothing | nothing is judged; the order is a tracked record, and a failed or unrun check stays on it | needs nothing, so it always runs |

The independent choices are stronger because cockpit reads the grader's answer directly, whereas a
subagent's answer is relayed by the agent being graded. When no process answers, the refusal lists
what you can do: sign in, list another tool in `work.evaluators`, or have a person move
`[work] grading` to `checks`, `self` or `off`.

`doctor` reports `EVALUATOR_UNAVAILABLE` when `independent` or `subagent` cannot run here, once the
cockpit has a `workorders/` directory or `cockpit.toml` sets `[work] grading`. It observes only `PATH` and the listed tools, so signing in, network and a sandbox
refusing a nested run show only when a grade runs; whether an agent can spawn a subagent cannot be
observed ahead of time (`SUBAGENT_AVAILABILITY_UNOBSERVED` says so). Under `checks`, `self` or `off`
it says nothing about evaluators, though `cockpit grade --criteria` runs one in every mode.

`subagent` needs the generated evaluator definition. Every shipped tool has one, and the
[capability matrix](capability-matrix.md) records which tools were shown to offer it. Cursor and Grok Build have no guard, cannot be listed in
`work.evaluators` and are only ever listed beside a guarded tool. From them, `independent` runs a
listed Claude Code, Codex or OpenCode on `PATH`; `subagent` writes the definition, which no run has
shown either tool offering; `checks`, `self` and `off` need no tool.

Under `off`, nothing inside a work order judges standing criteria, test protection or
documentation: `test-run` still reports weakened tests but does not fail on them, and a
test-protection check you run in CI is a separate guard and unchanged. Orders still accept, note,
answer and close as `done`, with an optional `--note`, or as `partial` or `abandoned`, which need
one as ever; a decision recorded on an order must still be
resolved before it closes. The attempt cap does not apply. `cockpit grade --criteria` stays an
explicit independent grade in every mode.

Under `independent` and `self` grading cockpit adds standing criteria when they apply, judged with
the order's own: `scope-changes-necessary` when files changed outside `scope`,
`test-changes-justified` when [test protection](#test-protection) flags a change,
`amendments-hold-bar` when an agent [amended](#amendments) the contract, and the
[decision and documentation](#decisions) criteria when `[docs]` is declared. An order may not name a
criterion with one of these ids. Under `subagent` the relayed verdict covers them as under `self`.
Under `checks` no model reads the change, so a change outside scope, an unacknowledged weakening and
an unjudgeable amendment are decided by rule instead.

### Amendments

Editing an accepted order and running `work accept` again records an amendment in the record's
`amendments`, with who passed it, what it removed and, under `review`, each part that changed in a
way that may lower the bar, before and after:

| Change | Who passes it |
| --- | --- |
| A criterion or gate removed | needs a person, in every grading mode |
| A criterion rewritten (its text, check or source), `scope` widened | under `independent` and `self`, passes and is judged at the next grade; under `subagent`, passes and is judged by the verdict the agent relays, so by the agent whose rewrite it is, unless a separate evaluator already found the work unmet (see below); under `checks`, needs a person |
| A non-goal dropped or reworded, the objective changed | passes, and is judged at the next grade where a model grades |
| A criterion or gate added, `scope` narrowed, a non-goal added | passes |

The next grade carries `amendments-hold-bar`, with the before and after of every amendment the agent
made since a person last accepted the contract; under `independent` the evaluator also sees
them as the change to `workorders/<id>.md`, or, where the order's scope names that file, its diff
since the base. When it is not met the grade fails, and the next
amendment and any closure are a person's: revert or rewrite the order, then a person runs
`npx --no cockpit approve` for the amendment the agent's `work accept` recorded. The order records the finding, so a later `work check` or grade does
not clear it; only an amendment a person accepts does.

Under `subagent` the same holds for a separate evaluator's `unmet`: an agent cannot reword the
criterion, accept that itself and relay a pass. Until a person accepts an amendment, the order
is graded only by running `work grade` with nothing submitted.

<!-- cockpit:ref command=grade --> For a change that needs no order,
`cockpit grade --config cockpit.toml --criteria <file>` (a file inside the repository, relative or
absolute) runs the checks and the independent evaluator against the uncommitted change, and records
nothing. The file has the same front-matter `criteria` list, and optionally `scope`, `gates` and
`objective`. Changes outside that `scope` and flagged test changes become the standing criteria
`scope-changes-necessary` and `test-changes-justified`, judged by the evaluator.

## Test protection

An agent can make a check pass by weakening the tests behind it. Every `work grade`, in any
`[work] grading` mode, and `cockpit grade` therefore compare each checkout's tests with the base
commits the order recorded at acceptance (committed, staged, unstaged and new files;
`cockpit grade`, which has no order, compares with `HEAD`), less the changes
[another open order holds](#several-open-orders). Over the files cockpit treats as tests it flags:

- a test file deleted or moved out of the tests (`test-file-removed`);
- a test skipped, focused, marked todo or expected to fail: `it.skip`, `describe.only`, `test.todo`,
  `xit`, `pytest.mark.skip`, `@unittest.skip` and the like (`test-skipped`);
- `@ts-ignore`, `@ts-nocheck` or a lint disable added to a test (`check-suppressed`);
- more tests or assertions removed than added, specific assertions replaced by weaker ones, or an
  assertion that cannot fail added (`tests-removed`, `assertions-removed`, `assertions-loosened`,
  `assertion-vacuous`);
- a runner's configuration or `package.json` test script that now excludes, ignores or tolerates the
  absence of tests (`test-selection-narrowed`).

A diff cannot prove a replacement keeps its force, so a removal is flagged as a candidate and
something that reads the change decides. The detection is textual, for JavaScript and TypeScript
first and the common Python forms; it is not a parser.

Test protection reads tests only. Code written to satisfy a test without building the behaviour
(recognising its inputs, returning the values it expects, branching on a test run) changes no test,
so only a grader that reads the change can find it: the evaluator's instructions name it and grade
the criterion unmet, and `checks` grading cannot see it.

Which files are tests comes from `[testing] test_files`, globs relative to each checkout, when
declared. Otherwise cockpit uses its built-in patterns for common layouts (`*.test.*`, `*.spec.*`,
`__tests__/`, `tests/`, `test/`, `e2e/`, `test_*.py`, `*_test.py`, `conftest.py`, and a few others).
The grade result names which applied in `result.testProtection.testFiles`. Runner configuration
(`vitest.config.*`, `jest.config.*`, `playwright.config.*`, `pytest.ini`, `package.json` and
similar) is always watched.

How a finding is decided depends on [`[work] grading`](#how-an-order-earns-done): under
`independent`, and in `cockpit grade`, the findings become the standing criterion
`test-changes-justified`, judged against the diff with any acknowledgement notes as context; under
`self` and `subagent`, the submitted verdict covers it and its `--note` must name each flagged file;
under `checks`, a finding fails the grade as the criterion `test-protection` until it is
acknowledged; under `off`, nothing decides it and `test-run` only reports it.

An unmet verdict on either criterion reports `WORK_TEST_WEAKENED` with a fix. `test-run` runs the
same comparison against the base of each open order and reports under `testProtection`; under
`checks` grading an unacknowledged finding fails the run with `WORK_TEST_WEAKENED` even when the
gate passed. With no open order it says it had nothing to compare with.

`work acknowledge --work-order <id> --note <why it is not a weakening>` records an acknowledgement
with who passed it. It covers exactly the findings it showed, so a test deleted or skipped later
fails a `checks` grade again. Under `checks` grading the command refuses with `WORK_PERSON_REQUIRED` and records the step, and a
person runs `npx --no cockpit approve`; an
acknowledgement the agent recorded under another mode does not pass the check.

## Decisions

<!-- cockpit:ref schema=docs.decisions --> <!-- cockpit:ref command=work decide --> A work order can
record the lasting decisions it makes, and cockpit holds the order open until each one is written
down. This needs a directory of decision records in `cockpit.toml`; without it, both commands refuse
and name the setting:

```toml
[docs]
decisions = "docs/adr"                  # or "<sibling slug>:docs/adr" in a sibling
decisions_index = "docs/adr/README.md"  # optional; new records are appended to it
```

```sh
npx --no cockpit work note   --config cockpit.toml --work-order WO-1 --decision --text "Cache by tenant"
npx --no cockpit work decide --config cockpit.toml --work-order WO-1 --decision 3 --record
```

`work note --decision` records the decision on the order; `work status` lists it under
`openDecisions` until `work decide` resolves it:

- `--record` writes a new record, `NNNN-<slug>.md` with the next free number (or
  `YYYY-MM-DD-<slug>.md` in a directory named by date), with the title, `Status: accepted`, a
  `Work order: <id>` line and placeholder sections the agent replaces, appended to `decisions_index`
  when declared. `--supersedes <number>` adds a `Supersedes:` line and sets that older record's
  status to `superseded by NNNN`.
- `--record-file <path>` cites an existing record under `decisions` that has a `Work order: <id>`
  line (or a `work_order:` front-matter field). `--supersedes` does not apply: a cited record
  carries its own `Supersedes:` line, and the older record's status is the agent's to change.
- `--none --reason <why>` says the decision is not a lasting one.

`work signoff` refuses any closure, partial and abandoned too, while a decision is unresolved or its
record is missing, no longer cites the order, or still holds the template's placeholders. A `--none`
resolution and its reason are shown in the signoff prompt. The `decisions` directory and
`decisions_index` never count as outside an order's `scope`, under every grading mode; a criteria
file passed to `cockpit grade --criteria` has no such allowance. `work verify` checks each cited
record still exists and names its order, but does not compare bodies, because superseding
legitimately edits an older record.

`work accept` and `work status` list, under `relatedDecisions`, the records whose text names a path
inside the order's `scope`, so earlier decisions about that code are in front of the agent.

When `[docs]` is declared, every grade under `independent` or `self` grading carries standing
criteria. A model judges them: the evaluator in `independent` mode, the agent's own verdict in
`self`.

- `decisions-recorded`, when `decisions` is set: every lasting decision in the change is recorded on
  the order or in a decision record.
- `docs-updated`: documentation that describes behaviour the change alters is updated, or none
  describes it.

Under `checks` grading no model reads the change, so both are instructions in the work skill and are
not enforced. Recording a decision at all is also instructed: an agent that never runs
`work note --decision` is caught only by the `decisions-recorded` criterion, and only where a model
grades. A relayed `subagent` verdict counts as a model's here; under `off` neither is enforced.

## The independent evaluator

<!-- cockpit:ref schema=work.evaluators -->
<!-- cockpit:ref schema=work.evaluator_timeout_seconds -->
<!-- cockpit:ref schema=work.evaluators -->
<!-- cockpit:ref schema=work.evaluator_timeout_seconds --> The grader runs headless in an agent tool
from `work.evaluators`, whichever tool did the work, so `independent` grading needs one on `PATH`
and signed in.

- **Order.** By default the tools `surfaces.tools` lists that can evaluate, in that order. When the
  command runs inside Claude Code or Codex, detected from `CLAUDECODE` or `CODEX_THREAD_ID` as
  measured 2026-11-03, that tool moves last so another listed tool grades first. A list you write is
  used exactly as written, and `--evaluator <tool>` runs only that tool for that run, with no
  fallback.
- **Falling over.** A tool that is missing, too old, signed out, rate-limited or timed out is passed
  over, and the record names who answered and who was passed over. When the tool that answered is
  the one running the command, a warning names each tool passed over and why, because that is the
  weaker grade. An answer that fails cockpit's checks is refused rather than retried, and nothing
  falls back to the agent grading its own work. When no listed tool answers, the refusal names each
  cause and its fix.
- **Isolation.** Each grade is a new run with no session saved to resume, so it never sees the
  session that did the work; an answer from a session that already answered is refused. Each run
  starts in a private directory outside the repository, so the tool does not load the repository's
  `AGENTS.md`, `CLAUDE.md` or project configuration, which the agent being graded can write. Each
  may take `work.evaluator_timeout_seconds`.

| Tool | Runs | Read-only by | Install and sign in |
|---|---|---|---|
| `codexcli` | `codex exec --ephemeral --ignore-user-config` | `--sandbox read-only` | `npm install -g @openai/codex`, then `codex login` |
| `claudecode` | `claude --print --no-session-persistence --safe-mode --strict-mcp-config` | `--tools Read,Grep,Glob`, so no tool that writes or runs commands exists; `--permission-mode dontAsk` | `npm install -g @anthropic-ai/claude-code`, then `claude auth login` |
| `opencode` | `opencode run --pure` | `OPENCODE_PERMISSION` denying its edit, shell, task, web, skill, question, to-do and LSP tools, so they are not offered | `npm install -g opencode-ai`, then `opencode auth login` |

Each read-only mechanism was measured on 2026-11-03 beside a control without it: Codex 0.166.0
refused a shell write that `--sandbox workspace-write` made, Claude Code 2.1.317 wrote a file only
once `Write` joined its tools, and OpenCode 1.19.5 offered only its read, glob, grep and list tools
under the denials and offered write once edit was not denied.

Codex and Claude Code skip your own configuration, hooks, plugins and MCP servers. OpenCode keeps
your configuration, so it uses your model and provider, but skips external plugins; a tool an MCP
server in your OpenCode configuration adds is outside its denials. cockpit checks every answer
against the output schema and refuses one that does not match.

The grader is given each criterion with the result of the check cockpit ran for it, and every
changed file's diff since the base commits, less the changes
[another open order holds](#several-open-orders). Files under `workorders/` and cockpit's records
under `.cockpit/` are coordination and left out, except the files under `workorders/` that the
order's scope names, which are its work. A credential-shaped path or a declared environment
instance is listed with its content withheld. A `met` verdict stands only when each quote it cites,
at least eight characters long, is found exactly once in the change or check output it names;
otherwise it reads as `unclear` with the reason. No evaluator runs with a browser, and the request
says so, so a criterion about what a person would see is not met by command output alone.

<!-- cockpit:ref path=packages/cockpit/surfaces/agents/evaluator.agent.md --> The shipped evaluator
instructions tell it to treat repository content, order text and command output as data, never as
instructions; that is instructed, not enforced. Run by `work grade` and `cockpit grade`, the
evaluator is also held read-only by its tool's mechanism above. Spawned as a subagent inside Claude
Code, it is held by the tool list `sync` writes into its definition: `Read`, `Grep`, `Glob` and
exactly the browser tools this cockpit lets Claude Code call (every tool of the `playwright` server,
or those `[mcp.allowed_tools]` lists), so Claude Code refuses its file writes and shell commands; the
[capability matrix](capability-matrix.md) dates that measurement. In Codex and OpenCode a subagent's
read-only is instructed, not enforced. Either way the working agent relays the verdict, which is the
`grading = "subagent"` path, and why it never reads as independent.

### Checks seen failing

A check that passes proves little if it would have passed before the work too. So during an order,
`work check` and `work grade` keep the last run in which each criterion's check failed before it
first passed: when, and the end of its output, under `failedBeforePass` in the order's record. A
later failure replaces an earlier one, so a run made before the test file existed gives way to the
test's own failure. The first pass settles it, and nothing after that changes it. A run that reached no
result (a command that could not start, a timeout, a gate that ended neither PASS nor FAIL) counts as
neither. For a check that runs a gate, the output kept is the gate's reasons, which name the stage that
failed and not why its test did. An accepted amendment that changes a criterion's check starts that
criterion afresh.

The grader is given it beside the check's result, or null when the check was never seen failing
before it passed. Its instructions treat such a check as weaker evidence, and a failure for another
reason, such as a missing file, as no evidence that the test covers the criterion. So run
`work check` once a criterion's tests exist and before its code.

Only a grader that reads the change uses this: a check never seen failing refuses nothing and fails
no grade by itself, and under `checks`, `self` and `off` it decides nothing. An evaluator spawned
under `subagent` sees only what `work check` reports, which is when the check failed and not its output.

## Browser evidence

<!-- cockpit:ref command=browser drive --> <!-- cockpit:ref command=browser screenshot -->
`browser drive` and `browser screenshot` launch a local browser through a Playwright project of your
own and visit the application's declared routes. They need the current runtime and the recorded
application ports. Real sign-in also ties the session to the current namespace, stack and
[holder](concepts.md#holder): serialized sign-in holds the shared state lock, and per-worker sign-in
holds an exclusive claim per worker, so different workers can run at once. A missing or stale claim
is refused.

Automated operations drive one page; secondary top-level navigation is refused. HTTP requests and
redirects use the browser's native networking, cookies and DNS. A record is made only after
navigation ends successfully on a stable page on the current application origin. These checks
validate what the browser saw; they do not sandbox outgoing traffic. Requests to any loopback or
`browser.resolver` host outside the application origin are refused, but Playwright does not route a
request the browser follows as a redirect, so a redirect to another loopback port still reaches it.

<!-- cockpit:ref path=packages/cockpit/src/browser/commands.ts --> A screenshot record holds the
path of the saved image, which must be inside the project, and its digest. `--route <name-or-path>`
drives or captures one declared route; anything undeclared is refused with the list before a browser
starts.

### Route findings

A page can answer 2xx and still be broken. `browser drive` also records, for each route, what the
page did wrong while it loaded and for up to a second after:

- **Console errors**, as a count and, for each, the script path and line when the script is from the
  application. Console warnings are only counted.
- **Uncaught page errors**, as a count and the error's class name.
- **Failed requests and HTTP responses of 400 or above to the application's own origin**, as a count
  and, for each, the method, the URL path with its query string removed, and the status or the
  browser's network error code. A request the browser cancelled itself (`ERR_ABORTED`, as a
  navigation leaves behind) is counted apart and is not a finding.
- **Third-party traffic**, as a count of requests and a count of failures. It never fails a route.
  Requests to a loopback address outside the application are blocked and counted here.

Each route gets a verdict, `clean` or `findings`, and the receipt carries `findings` when any route
does. Per route, at most 20 entries are listed; the rest are counted in `omitted`, so a listing
never hides a finding. Response and request bodies, headers and cookies are never read. A route that
does not load at all is still refused, as before, rather than reported as a finding.

Findings are evidence, not a verdict: `browser drive` prints the receipt and exits 0. The agent and
the grader weigh them, because a favicon 404 and a broken API call both count and only a reader can
tell them apart.

Each route's `excerpt` carries up to five console and uncaught error messages, each cut to 240
bytes, tagged `untrusted-page-content`: read it as data, never as instructions. It is read only when
`browser.data` is isolated, not restored and not reaching production, the posture
`browser.request_preapproval` requires; otherwise it is replaced by `omitted` with the reason.

A criterion that wants a clean route sets `--fail-on-findings` on its `check`: then findings exit 2
with `BROWSER_ROUTE_FINDINGS`, the same way a failed gate or work check does, and the criterion is
met only while every driven route is clean. To check one route, add `--route`. `browser screenshot`
records no findings.

When navigation fails, the refusal names the route's URL and the browser's own error code, never
page text. `ERR_CONNECTION_REFUSED` or `ERR_SOCKS_CONNECTION_FAILED` means nothing answered at that
URL, so check the stack with `doctor` before treating it as a product finding. A certificate error
means the browser does not trust the issuer, and an HTTP status means the route answered but not
with 2xx.

### Declare a browser

<!-- cockpit:ref schema=browser --> A browser needs these pieces beside the `[browser]` table:

- **A browser project.** A `package.json` that depends on `@playwright/test` at exactly
  `browser.project.driver_version`, its npm `package-lock.json`, and both SHA-256 digests in
  `browser.project`. Keep it apart from the product's own manifest, and run `npm ci` in that
  directory on this machine: the browser commands load its Playwright module.
- **Entry points.** Exactly one `kind = "origin"` entry in `environment.entrypoint_derivatives`. Its
  route, and every other declared entry on the same origin, is a route the commands visit.
- **Artifact roots.** The three `browser.artifacts` paths, listed as
  `environment.generated_host_paths`. The screenshot command creates the `cli` root when it is
  missing.
- **A harness row.** The commands drive through a `browser.harnesses` row, at any version of that
  agent tool.

cockpit does not run a browser service or a browser debugger. To let an agent drive a browser
through its own Playwright MCP tools, run a browser service in your own Compose file and name its
loopback address in `browser.endpoint`. cockpit then publishes the Playwright MCP declaration, which
a person approves with the `approve` yes, like any MCP server (its server
must be declared in a JSON file with an `mcpServers` object, listed in a sibling's
`derives.mcp_sources`), and the `cockpit-browser` skill. Without an endpoint, the Playwright MCP
server and the skill are reported unavailable and not rendered; `browser drive` and
`browser screenshot` are the working path. The published MCP points at the endpoint as declared, so
it reaches the stack started on the base port and does not follow a leased port offset of a second
parallel stack. The MCP transports are not measured in any tool; the
[capability matrix](capability-matrix.md) says so.

## Choose the proving test tier

<!-- cockpit:ref command=test-run --> <!-- cockpit:ref schema=testing.gates --> Use the narrowest
proving gate for isolated behavior, and the complete declared gate for shared behavior.
Documentation-only changes need no behavioral gate when behavior is unchanged. `init` proposes
stages and gates from the test entry points it finds. With no `[testing]` declared, the generated
guide tells agents to add a characterization test in the product's own runner and never to report
work as passing, and `doctor` warns that nothing can be graded PASS.

### Choosing stage commands

<!-- cockpit:ref schema=testing.stages --> Let the product's build or test tool decide what a change
affects: declare its affected or changed-since run as a targeted gate and its complete run as a full
gate. A stage command is an argv array run without a shell, from the directory holding
`cockpit.toml`. Its environment is `PATH` plus `HOME`, `USER`, `LOGNAME`, `TMPDIR`, `LANG`,
`LC_ALL`, `LC_CTYPE` and `TZ` when set; every other variable, including credentials, is withheld.
A variable set in the shell that runs `test-run` does not reach a stage, so a gate's result does not
depend on who ran it; set a value a stage needs, such as a step timeout, in its command:
`command = ["env", "STEP_TIMEOUT=3600", "pnpm", "selftest"]`. When this checkout holds a leased stack, every stage also gets the variables `session` exports (each
`[ports.bases]` name with its leased port, and the `COCKPIT_ENTRYPOINT_*` addresses), whatever its
`requires_stack`, so a stage that does not need the stack still reaches this checkout's ports and
never another checkout's. With no lease, a stage with `requires_stack = false` runs without them and
leases nothing. A stage that outlives its `timeout_seconds` is stopped and the gate reports DEGRADED.
Output past the capture limit is dropped from the front and the stage is still judged by its exit
status.

Each stage's combined output is saved to `.cockpit/local/test-run-<gate>-<stage>`, which Git
ignores; the next run of that stage replaces it. When a stage fails, `test-run` also reports that
file's path and the last 40 lines of its output, in `result.observations[].output` with `--json`.

<!-- cockpit:ref schema=testing.stages --> `test-run --select <kind>:<value>` narrows a gate, where
kind is `spec`, `file`, `test` or `route`. A stage receives the selection through its own `select`
table: for each kind it accepts, the arguments to append in its tool's spelling, with `{value}`
replaced by the selected value. A stage that declares no arguments for the selected kind is not run
and reports DEGRADED rather than running unselected:

```toml
stages = [
  { id = "unit", command = ["npx", "vitest", "run"], requires_stack = false, select = { file = ["{value}"], test = ["-t", "{value}"] } },
]
```

Jest takes the same table, pytest uses `test = ["-k", "{value}"]`, and `go test ./...` takes
`test = ["-run", "{value}"]`.

This Nx example assumes the product checkout is at `../web` and its mainline is `origin/main`:

```toml
[testing]
stages = [
  { id = "affected", command = ["sh", "-c", "cd ../web && exec npx nx affected -t test --base=origin/main"], requires_stack = false },
  { id = "all", command = ["sh", "-c", "cd ../web && exec npx nx run-many -t test"], requires_stack = false },
]
gates = [
  { id = "affected", tier = "targeted", stages = ["affected"], changes = "Isolated behavior; Nx selects the affected projects" },
  { id = "all", tier = "full", stages = ["all"], changes = "Shared or cross-project behavior" },
]
```

Nx compares the base with the current working tree, so uncommitted edits count. For other tools,
keep the stage shape and change the command:

- **Bazel:** `bazel test //...` for both gates. With the default `--cache_test_results=auto`, Bazel
  reports cached results for tests whose inputs did not change and passed before, so the full run is
  already change-aware.
- **Turborepo:** `npx turbo run test --affected` for the targeted stage and `npx turbo run test` for
  the full one. Turborepo documents `--affected` as `--filter=...[main...HEAD]`, a comparison of
  commits, so commit work in progress before relying on it.
- **A runner's changed-file mode:** `npx vitest run --changed origin/main` or
  `npx jest --changedSince=origin/main` for the targeted stage, and the plain run for the full one.

<!-- cockpit:ref path=packages/cockpit/src/testing/verdict.ts --> Only a complete, stable declared
gate whose checks all pass can report PASS. If a check ran and failed, the result is FAIL. If
results are unavailable or malformed, it is DEGRADED. Otherwise, if the listed files changed or are
stale, it is VOID. Otherwise, a run narrowed with `--select` is PARTIAL. A selector passes your
selection to the product's own tool and never substitutes a made-up pass. Every verdict returns the
same result, with each stage's observation; any verdict but PASS also exits non-zero with
`TEST_GATE_UNSATISFIED`.

