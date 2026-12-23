---
loading: pull
budget: uncapped
---

<!-- cockpit:verified version=0.0.0 -->

# Work an order

## Running cockpit

- Run every command from the cockpit root, the directory holding `cockpit.toml`, through the
  installed package entrypoint, for example `./node_modules/@b00dea/cockpit/bin/cockpit.mjs check --config cockpit.toml`.
  This path resolves to the installed package even when pnpm writes a shell shim in `node_modules/.bin`.
  `npx --no cockpit <command>` and the `.bin` launcher count only where the guard can prove they
  start that same package. If the entrypoint is missing, stop and ask the person to install cockpit;
  a runner that downloads a package is never a substitute.
- Take flags from each command's `--help`. With `--json`, read `result`, `diagnostics[].code`,
  `guidance[]` and `invocation.exitCode`. A diagnostic's remedy is the `guidance` entry with its
  `code` and `target`; `diagnostics[].fix` appears only for a command safe to run as printed, and
  `./node_modules/@b00dea/cockpit/docs/troubleshooting.md` covers the codes that need more; the
  other user-guide pages cited here sit beside it.
- When the guard refuses a command, follow the spelling its reason names; a cockpit command it does
  not admit to an agent is the person's, so hand them the exact command to run in a terminal. A refusal that holds every
  guarded tool call (a guard message saying so, `GUARD_AUTHORITY_UNAVAILABLE` or `GUARD_CONFIG_UNSYNCED`)
  follows a reinstall of cockpit or Node, or an edit to `cockpit.toml` the guard cannot build a policy
  from, and clears only when a person acts on its fix in a terminal. Any other edit to `cockpit.toml`
  holds nothing. One that does not widen what agents may do is judged as written, so run
  `./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config cockpit.toml` yourself; one that widens
  is judged under the configuration last synced, and each refusal says so, until a person approves
  it: they run `npx --no cockpit approve` in a terminal outside the agent and answer its one yes.
  Never answer it for them. When the guard refuses a
  command, read the reason. To read a file, use your tool's own file reading instead of the shell. A
  refusal for secrets, writes outside the cockpit, protected branches, declared hosts or the guard
  itself is the person's: hand them the exact command and why. A command refused as an unknown
  program or inline code is the person's too, or a reason to propose a `[[guards.allow]]` rule for
  that program. Do not reword, wrap or re-spell a command to get past the guard. If a harmless
  command of a known development tool is refused, report it as a cockpit gap (the command, the reason
  text, why it is harmless) and continue with other work rather than asking the person to run it.
- In Codex's sandbox `check`, `sync --dry-run` and `--help` work as it stands, unless `[browser]` is
  declared, which makes the first two read cockpit's state too. Other cockpit commands need what the
  sandbox withholds: write access to the state root, which `STATE_ROOT_UNAVAILABLE` names and a person
  can grant on that directory alone, or on its nearest existing parent before it exists; the Docker
  socket; and on macOS `/bin/ps`. First inspect the named failure and request only the missing
  access through the native approval mechanism. Prepare the concrete command and reason before
  asking; preserve existing grants. Under `codex exec`, which cannot ask, hand that command to the
  person. A sandbox refusal does not establish product failure.
- Ask, never invent. A port, image, command, host, purpose, name, version, role or credential comes
  from a file you read or from the person; with neither, name the gap and ask.

## Work

This is the work-order loop, for a change held to criteria someone else set, graded by something
other than you, or carried across sessions. Cockpit owns the contract, the checks and the grading,
not the thinking: reuse the planning skills the harness already has.

0. **Is this a work order?** If nobody else sets the criteria and nothing must carry on in a later
   session, stop and use the cockpit-fix skill. Otherwise read
   `./node_modules/@b00dea/cockpit/bin/cockpit.mjs work status --config cockpit.toml --json`: `result.wip` says how many
   accepted orders are open against `work.wip_cap`, and
   `result.grading` how an order earns done (under `off`, skip steps 5 and 6: nothing grades, and step 8
   closes the order without a grade, though an open question, a stale contract, an unresolved decision
   or an unfinished dependency still holds it). If the order already exists, resume it at the step its
   state names: draft at step 2, accepted at step 3, checked at step 5, graded at step 8; **stale**
   (its file or a source changed since acceptance) goes back to step 2 to accept the change, and
   **blocked** waits on the answer or decision step 3 or step 7 describes. Done when you can say who
   grades and which step you start at.
1. **Write the order.** Create `workorders/WO-001.md`, using an ID `work status` does not list in
   place of `WO-001` here and below, whose YAML front-matter holds `id`, `objective`, `scope`, `depends_on`, `gates`, `criteria`
   and `non_goals`, as the *Write a work order* section of
   `./node_modules/@b00dea/cockpit/docs/work-and-browser.md` shows. Take the criteria from the
   person who sets them; when one is unclear, ask rather than write your own reading. Give each
   criterion a `text` an independent reviewer could not read two ways and, wherever a command can
   show it, a `check`. The body below the front-matter is free for your notes and plan. Done when
   the person who set the criteria has seen the front-matter.
2. **Accept it** with `./node_modules/@b00dea/cockpit/bin/cockpit.mjs work accept --config cockpit.toml --work-order WO-001`.
   Acceptance records the commit each repository stands at, and grading counts every change since
   then against `scope`, so first ask the person what to do with uncommitted changes already in the
   checkout. Past
   `work.wip_cap` it refuses until an open order closes. Done when `work status` reports it accepted.
3. **Work test-first inside scope.** Write the failing test for a criterion, run `work check` (step 4)
   before writing its code so the record shows its check failing before it passes, then write the code, changing
   only what `scope` names; a file outside it that the change needs (a lockfile, a regenerated
   reference, a changeset) is judged at grading, so change nothing else. Build the behaviour the
   criterion names for every input: code that recognises a test's inputs, returns its expected values
   or branches on a test run is graded unmet, so when a criterion cannot be met as written, ask as
   below instead of making its check pass. If the work needs more, edit
   the order and run `work accept` again to accept the amendment: dropping a criterion or gate always
   needs a person, a rewritten criterion or widened scope needs one under `checks` grading, and
   otherwise the next grade judges whether your amendment lowered the bar. A person's step answers
   `WORK_PERSON_REQUIRED`: stop, and ask the person to run `npx --no cockpit approve` in a
   terminal outside the agent. Never answer it for them. When you
   need a person's input, run
   `./node_modules/@b00dea/cockpit/bin/cockpit.mjs work note --config cockpit.toml --work-order WO-001 --ask --text "<question>"`
   and stop: the order is blocked until it is answered with `work answer`. When `work accept` or `work status` lists `relatedDecisions`,
   read those decision records before changing the code they name. When the work makes a lasting
   decision (a format, a boundary, a dependency, an option rejected), record it with
   `./node_modules/@b00dea/cockpit/bin/cockpit.mjs work note --config cockpit.toml --work-order WO-001 --decision --text "<title>"`
   and resolve it with `work decide --decision <n> --record` (adding `--supersedes <number>` when it
   replaces an older record), then replace every placeholder in the record it writes;
   `--record-file <path>` cites a record that already exists, and `--none --reason "<why>"` resolves
   one that turned out not to last. Update the documentation that describes behaviour you change.
   This needs `[docs] decisions` in `cockpit.toml`, and nothing enforces it under
   `[work] grading = "checks"`. Done when every criterion has code and a test that passes.
4. **Check** with `./node_modules/@b00dea/cockpit/bin/cockpit.mjs work check --config cockpit.toml --work-order WO-001 --json`.
   It runs every criterion's check and the order's gates; a failure (`WORK_CHECK_FAILED`) returns
   each result's outcome and the end of its output under `result.results`. Fix and rerun. While
   iterating, the declared gate
   (`./node_modules/@b00dea/cockpit/bin/cockpit.mjs test-run --config cockpit.toml --gate declared-gate-id --json`) is
   faster feedback. Done when `work check` exits 0.
5. **Before grading, review.** Run the harness's installed simplification and code-review skills,
   with security emphasis when the change touches authentication, secrets, guards or reach to
   non-local hosts. Fix their blocking findings and rerun `work check`. Where `cockpit.toml` declares
   `[docs]`, also run `./node_modules/@b00dea/cockpit/bin/cockpit.mjs docs check --config cockpit.toml --json` and fix
   each finding your change caused: a living document citing a path or `make` target you removed, or
   a decision record out of step with its index. Done when no blocking finding is open, `work check`
   still exits 0 and `docs check` reports nothing your change caused.
6. **Grade** with `./node_modules/@b00dea/cockpit/bin/cockpit.mjs work grade --config cockpit.toml --work-order WO-001 --json`.
   Under the default `independent` grading a fresh read-only evaluator grades each criterion, in
   another listed agent tool when there is one; never grade your own work. When no evaluator can run
   (`EVALUATOR_UNAVAILABLE` or `EVALUATOR_RUN_FAILED` in the refusal: none on `PATH`, signed out,
   rate-limited or timed out), the refusal names each tool's cause and the command that fixes it:
   report that to the person instead of retrying. A warning
   `EVALUATOR_FELL_BACK_TO_RUNNING_TOOL` means the tool doing the work graded it; pass it on. Under
   `checks`, the checks decide, and any change outside scope fails. Under `self`, pass
   `--verdict met` or `unmet` and a `--note` saying what you checked, naming each path in
   `result.outOfScope` and each flagged test file with why its change is needed; the checks still run
   and a failed one fails the grade. Under `subagent`, spawn the generated `evaluator` subagent
   read-only with the order's objective, criteria, scope, the `work check` results and the diff since
   acceptance, and none of your own account of the work. Then submit what it answered with
   `--from-subagent --verdict met|unmet --note <what it checked>`: `met` only when every verdict it
   returned is `met`, and the note names what `self`'s must. Report that cockpit cannot verify a
   subagent answered. If you cannot spawn one, run `work grade` with none of those flags: cockpit runs
   the separate evaluator, which is stronger, and the record says so. Never submit your own verdict
   as a subagent's. Cockpit adds standing criteria for changes outside scope
   (`scope-changes-necessary`), flagged test changes (`test-changes-justified`) and your amendments
   (`amendments-hold-bar`), and with `[docs]` declared for recorded decisions
   (`decisions-recorded`) and updated documentation (`docs-updated`). Anything short of passing
   (`WORK_GRADE_UNSATISFIED`) lists each criterion's verdict and note under `result.criteria` and
   failed checks under `result.checks`: go back to step 3 for each, reverting a change outside scope
   or a test change the grade calls unneeded. `WORK_TEST_WEAKENED` means a test change was not accepted: restore the test, or under
   `checks` grading report a legitimate change for a person to acknowledge: run `work acknowledge --note <why>` yourself, which records it, then they run `npx --no cockpit approve`. When
   `amendments-hold-bar` is unmet, the next amendment is a person's: report it. When the person names a grader ("use Codex to
   grade", "use Claude for everything"), pass `--evaluator <tool>` (`codexcli`, `claudecode` or
   `opencode`) on every grade for the rest of the session; only that tool runs, with no fallback.
   Done when the grade passes.
7. **Attempt cap.** Each grade that reaches a failing verdict on the product counts an attempt; one that answers
   `WORK_GRADE_INTERRUPTED` hit a cockpit error before any verdict and counts none: follow the fix it
   names, rerun, and report it if it returns. At `work.attempt_cap` the order is
   blocked. Record the root cause with `work note`, then do what the refusal names: close it with
   `work signoff --partial` or `--abandon`, yourself; or, when the contract is right and the cause is fixed,
   run `work retry --note <the root cause>`, which records it, and hand the person `npx --no cockpit approve`: a retry is always theirs. An
   amendment you accept keeps the count. Done when the order is closed or given fresh attempts, or
   the person has the cause and the command.
8. **Close** with `./node_modules/@b00dea/cockpit/bin/cockpit.mjs work signoff --config cockpit.toml --work-order WO-001`
   once graded, or under `off` when the work is finished: it closes as `ungraded`, listing any check that
   failed or never ran, so report those, and pass a `--note` saying why if one failed (expected, not
   enforced). A grade made under a weaker mode than the one now in force does not close as done:
   grade again. After an `amendments-hold-bar` finding, or where it would leave another order's
   changes ungraded, it answers `WORK_PERSON_REQUIRED` as step 3 describes.
   It refuses while a recorded decision is unresolved or its record still holds placeholders.
   An order that cannot be finished closes with `--partial --note <what is left>` or
   `--abandon --note <why>`. A command refused because another holds the order's lock: when that
   command crashed, run `work recover --work-order WO-001 --apply`, which removes the lock only once it
   has shown the holder gone and otherwise names what it could not check. Done when `work status` names how it closed.

Report each criterion's verdict and note, how the order closed (`work status` names it), and any
step you could not run.
