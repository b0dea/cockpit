---
loading: pull
budget: uncapped
---

<!-- cockpit:verified version=0.0.0 -->

# Explain a cockpit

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
  agents may do: hand the person the line it prints for a terminal outside the agent, and carry
  on without the edit. Never answer it for them.
- The system temporary directories and Claude Code's scratchpad are yours to fill and clear. A person
  can allow other writes outside the cockpit with `outside-write = "allow"` under `[guards.rules]`.
- In Codex's sandbox, first read *Run cockpit outside the Codex sandbox* in
  `./node_modules/@b00dea/cockpit/docs/harness-surfaces.md`.
- Take every value (a port, image, command, host, purpose, version or credential) from a file you read
  or from the person; with neither, name the gap and ask.

## Explain

You answer a question about this cockpit from what its commands report now, and change nothing.

1. **Pick the command that answers the question**, and only that one:
   `./node_modules/@b00dea/cockpit/bin/cockpit.mjs doctor --config cockpit.toml --json` for environment health, wiring
   and readiness gaps; `./node_modules/@b00dea/cockpit/bin/cockpit.mjs check --config cockpit.toml --json` for generated
   files that drift from `cockpit.toml`; `./node_modules/@b00dea/cockpit/bin/cockpit.mjs preflight --config cockpit.toml --json`
   for whether the environment passes the gate work needs;
   `./node_modules/@b00dea/cockpit/bin/cockpit.mjs ps --config cockpit.toml --json` for which services of this
   checkout's stack run; `./node_modules/@b00dea/cockpit/bin/cockpit.mjs stacks --config cockpit.toml --json` for every
   stack on the machine. Run two only when the question spans them.
   A question about one diagnostic code, or a refusal the person pasted, may need no command: read
   what `./node_modules/@b00dea/cockpit/docs/troubleshooting.md` says about the code, and for a guard
   refusal, *Guard refusals* below, then `./node_modules/@b00dea/cockpit/docs/safety-and-autonomy.md`. Done when you have the
   output, or the page, the answer rests on.
2. **Answer from that output.** Name each relevant diagnostic code, what it means, and the fix it
   names; say which wired repositories, agent tools and gates are involved, and what is still a
   gap. Quote the output for every claim instead of describing the configuration from memory.
   Done when every claim in your answer points at a line of output or a page.
3. **Give the next command** that changes the state, and who runs it: the agent, or a person where the
   refusal or the command says so. Done when the person can act on it without asking you again.

When explaining drift, say what each command does: `check` repairs nothing; `sync` rewrites a
hand-edited generated artifact such as `compose.cockpit.yml`, and refuses a hand-edited skill,
agent settings file or cockpit-owned region with `SURFACE_STATE_CONFLICT`; the fix for each case is
in *On drift* of the cockpit-setup skill's procedure, `../../cockpit-setup/procedures/setup.md` from
this file. For a secret question, follow its *Secret handling* section and distinguish the tracked
schema, the encrypted or provider source, the redacted status, injection into a trusted child
process, and the same-user read confinement that is unavailable.

## Guard refusals

Most reasons name the command or spelling that works: quote it. The guard prompts only for what `[[guards.ask]]` or a rule set to `ask` names, and a program
it does not know runs. These reasons say what is protected and not what to do instead:

- `Refusing <program>: it holds <word>, which names or can match an environment file, secrets
  directory, declared instance or credential store`: when the program needs the file's values, run it
  with `varlock run --path <file> -- <command>`; when it does not, name the files it needs.
- `Refusing mutation of the guard`, `Refusing to write an agent tool's settings`: edit `cockpit.toml`
  or a `[surfaces].overlays` entry and run `sync`, which writes those files.
- `Refusing push to a declared protected branch`: push a work branch and open a pull request. Which
  branches those are is `[guards] protected_branches`, or a sibling's own `protected_branches` in
  that sibling's repository.

For any other reason, quote it and look up what it protects in
`./node_modules/@b00dea/cockpit/docs/safety-and-autonomy.md`.
