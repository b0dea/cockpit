---
loading: pull
budget: uncapped
---

<!-- cockpit:verified version=0.0.0 -->

# Fix a defect

## Running cockpit

- Run every command from the cockpit root, the directory holding `cockpit.toml`, through the installed
  package, as in `./node_modules/@b00dea/cockpit/bin/cockpit.mjs check --config cockpit.toml`. If that
  file is missing, ask the person to install cockpit.
- Take flags from each command's `--help`. With `--json`, a diagnostic's remedy is the `guidance[]`
  entry with its `code` and `target`; `./node_modules/@b00dea/cockpit/docs/troubleshooting.md` covers
  the codes that need more, and the other guide pages cited here sit beside it.
- When the guard refuses a command and its reason names a command or spelling, run that. When it names
  none, that route is closed: finish the rest and report it. A step is a person's only when the refusal
  or the command says so. When every guarded call is held (`GUARD_AUTHORITY_UNAVAILABLE`), run the
  command the refusal offers an agent, or hand the person its fix.
- After editing `cockpit.toml`, run `sync` yourself. `GUARD_CONFIG_WIDENED` means the edit widens what
  agents may do: hand the person `npx --no cockpit approve` for a terminal outside the agent, and carry
  on without the edit. Never answer it for them.
- The system temporary directories and Claude Code's scratchpad are yours to fill and clear. A person
  can allow other writes outside the cockpit with `outside-write = "allow"` under `[guards.rules]`.
- In Codex's sandbox, first read *Run cockpit outside the Codex sandbox* in
  `./node_modules/@b00dea/cockpit/docs/harness-surfaces.md`.
- Take every value (a port, image, command, host, purpose, version or credential) from a file you read
  or from the person; with neither, name the gap and ask.

## Fix

A fix is a change you make and prove yourself. It needs no intake, draft, source audit or
work-order file. Use the cockpit-work skill instead when someone else must certify the result, or
the work must carry on in a later session or belongs to a programme. Ask that again whenever the
scope changes, not at hand-back.

1. **Name the defect.** Write down the expected behavior, the observed behavior and the repository
   that owns it. Done when a reader could tell the fix worked from those two sentences alone.
2. **Find the gate.** The *Testing tiers* section of the cockpit's root `AGENTS.md` lists the
   declared gates and which change each proves; pick the narrowest that covers this one. If it says
   no gate is declared, follow it instead: prove the fix with the product's own test runner, and
   report that no gate graded it. Done when you hold one gate ID, or know there is none.
3. **Record the baseline before you edit**:
   `./node_modules/@b00dea/cockpit/bin/cockpit.mjs test-run --config cockpit.toml --gate declared-gate-id --json`, with
   the ID from step 2. Any verdict but PASS exits with `TEST_GATE_UNSATISFIED`, and its fix says
   what FAIL, DEGRADED, VOID and PARTIAL each need. Done when you know what already passed and what
   already failed.
4. **Reproduce at the narrowest real boundary.** Extend the nearest behavior test through its
   public surface so it fails on this defect, and run it with the narrowest selector the gate takes.
   Start the stack with `./node_modules/@b00dea/cockpit/bin/cockpit.mjs up --config cockpit.toml` only when the
   behavior needs a live process or integration, adding `--profile <name>` for a service behind a
   Compose profile. Read `./node_modules/@b00dea/cockpit/bin/cockpit.mjs ps --config cockpit.toml --json` for each
   service's state, `./node_modules/@b00dea/cockpit/bin/cockpit.mjs logs --config cockpit.toml --service service-id`,
   naming the declared service, and `./node_modules/@b00dea/cockpit/bin/cockpit.mjs doctor --config cockpit.toml --json`
   only for the runtime output the defect needs; a `STACK_INPUTS_CHANGED` warning there goes to
   *Keep checkouts and stacks current* in the cockpit-setup skill's procedure first. A command inside
   a service, such as a migration or a query, runs through
   `./node_modules/@b00dea/cockpit/bin/cockpit.mjs exec --config cockpit.toml --service service-id -- <command>`; the
   guard refuses it unless a `[guards] allow` rule or a declared build or test command admits it. When the
   stack will not start (no Docker, an old Compose, another holder), report the code `up`
   gives and its fix rather than proving the fix some other way. Done when a test goes red on
   exactly the observed behavior.
5. **Then change the repository that owns the defect**, and nothing else. Fix it for every input
   that reaches it, never only for the values the test uses. Leave uncommitted changes
   that were already in the checkout as you found them. If you change it in a worktree rather than
   the checkout `cockpit.toml` declares, first run
   `./node_modules/@b00dea/cockpit/bin/cockpit.mjs use sibling-slug /absolute/path/to/worktree --config cockpit.toml`
   so the stack, the guard and the gates use that worktree, and `use sibling-slug --clear` at step 8. For an environment or credential defect,
   follow the *Secret handling* section of the cockpit-setup skill's procedure,
   `../../cockpit-setup/procedures/setup.md` from this file, before running the declared product
   command. When the running stack must pick the change up, run
   `./node_modules/@b00dea/cockpit/bin/cockpit.mjs rebuild --config cockpit.toml --service service-id` for a change baked
   into its image, or `restart --service service-id` for one its process loads at start. Done when
   the test from step 4 passes.
6. **Prove it**: run the gate from step 3 again, complete and without a selector. Done when it
   reports PASS, or you can name the failure and its cause.
7. **Review.** Once the change is stable, simplify it, then review it independently, with security
   emphasis when the changed boundary warrants it. Reuse an installed code-review or security-review
   skill; otherwise apply that sequence directly. Fix blocking findings and rerun the gate. Done
   when no blocking finding is open and the gate result is current.
8. **Clean up.** List the files, temporary files, processes and stack claims this task created.
   Remove only the temporary files this task created; keep earlier uncommitted changes, other
   agents' files, claims other holders hold and the review results. Release a stack claim only
   with the cockpit lifecycle command (`./node_modules/@b00dea/cockpit/bin/cockpit.mjs sleep --config cockpit.toml`),
   following any approval it asks for; when cockpit cannot confirm that release is safe, keep the
   claim and report who holds it, the refusal and its output. Done when every item is removed or
   reported with the reason you kept it.

Report the defect, the files you changed, the gate results before and after, and every item you
kept.
