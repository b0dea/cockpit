# Migrating an existing setup

For a team that already guards its agents with its own PreToolUse hook and runs its stack with
`make up`, `make down` and `make reset`. Move one layer at a time and keep the old path runnable
until the new one passes, as [Adopt an existing setup](getting-started.md#adopt-an-existing-setup)
describes.

## See the destination first

The `init` preview writes nothing. Beside the files it would write (`writes`), its interview lists
what cockpit takes over from the repositories (`interview.takesOver`) and what stays theirs
(`interview.staysYours`): committed agent settings, Makefile targets that run Docker Compose, and the
Compose files cockpit reads but never edits.

```sh
./node_modules/@b00dea/cockpit/bin/cockpit.mjs init . --target <tool> --json
```

## Move a PreToolUse guard

List what the old hook refuses and drop the refusals you no longer want. cockpit's guard already makes
[some of the rest](safety-and-autonomy.md#hard-controls); declare the others as
[`[[guards.deny]]`](safety-and-autonomy.md#declared-rules) entries in `cockpit.toml` and run `sync`.
`contains_any` refuses a program's dangerous verbs wherever its options put them, as in
`kubectl -n shared delete`.

Keep the old hook running until cockpit's guard covers it. Moving the team's settings file under
`cockpit/adopted/` ([Adopt existing agent settings](getting-started.md#adopt-existing-agent-settings))
keeps its hooks beside cockpit's guard; delete the old hook from the adopted copy when you retire it.

## Move rules, skills and subagents

Copy each into `cockpit/overlays/` and [declare it](extending.md#write-an-overlay), so every tool gets it.
Files from `.claude/rules` move as they are: one with `paths` stays out of **AGENTS.md** until
[the work needs it](extending.md#rules-read-when-needed). Agents that maintain these files can publish them
without a person once [`agent-instructions`](safety-and-autonomy.md#rule-overrides) is `allow`.

MCP servers the old setup kept in `.mcp.json` go to a file of their own, named under
[`[mcp] sources`](harness-surfaces.md#mcp-servers-and-restrictions); a person approves them once.

## Move a local Compose stack

| Before | After |
| --- | --- |
| `make up` | `cockpit up`, or `cockpit session -- <agent>` |
| `make down` | `cockpit down` (keeps data volumes) |
| `make reset` (down with volumes, then seed) | `cockpit reset`, with `resettable_volumes` and `seed` under `[environment]` |

Declare the existing file in `compose_files`. Name the volumes `make reset` wiped in
`resettable_volumes`, and its seed command in `seed`, so `up` seeds an empty stack and an agent may
apply a reset ([Demo data, test users and roles](environment.md#demo-data-test-users-and-roles)).
cockpit runs the stack under its own [project name](environment.md#compose-project-name), so its
volumes start empty: seed them, or [restore data](compose-patterns.md#seed-or-restore-data).

Two declarations let an existing file start unchanged: `mount = "optional"` for a checkout
[several profiles share](environment.md#compose-first-stacks), and a label for a
[job nothing waits for](environment.md#jobs-that-run-once).

**Stop the old stack before the first `cockpit up`.** Both controllers start the same services from
the same Compose file against the same checkout, each under its own project, and neither stops the
other's containers. The old stack keeps host ports that `up` will not lease while something listens
on them, and two copies of a service writing the same bind-mounted files spoil each other's work.
Run the old `make down`, then `cockpit up`, and keep the Makefile targets only as wrappers that call
cockpit.

Scripts that read ports and checkout paths from the old setup keep working once they read them from
[`cockpit env stack`](environment.md#give-your-own-scripts-the-stacks-addresses) instead. What the old launcher
worked out for itself has three homes: random secrets become
[template tokens](environment.md#create-environment-files-from-templates), values only a script can make go to
[`prepare`](environment.md#write-what-a-template-cannot-hold), and values that depend on a profile read
[`COCKPIT_PROFILE_<NAME>`](environment.md#compose-profiles).

When everything the old path did passes under cockpit, retire it as
[Complete the cutover](getting-started.md#complete-the-cutover) describes.
