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
  agents may do: hand the person `npx --no cockpit approve` for a terminal outside the agent, and carry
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
3. **Give the next command** that changes the state, and who runs it: the agent, or a person in a
   terminal when the guard or a gate gives the step to a person. Done when the person can act on it
   without asking you again.

When explaining drift, say what each command does: `check` repairs nothing; `sync` rewrites a
hand-edited generated artifact such as `compose.cockpit.yml`, and refuses a hand-edited skill,
agent settings file or cockpit-owned region with `SURFACE_STATE_CONFLICT`; the fix for each case is
in *On drift* of the cockpit-setup skill's procedure, `../../cockpit-setup/procedures/setup.md` from
this file. For a secret question, follow its *Secret handling* section and distinguish the tracked
schema, the encrypted or provider source, the redacted status, injection into a trusted child
process, and the same-user read confinement that is unavailable.

## Guard refusals

Match the start of the pasted reason to a row, and answer with its rule and the spelling that runs.
A reason that names a blocked item (a secret, a credential, a guard file, a protected branch) has no
spelling that passes it, so the next step is a different action or the person's. Any other reason
means the guard cannot read the form; the spelling in its row says the same thing in a form the
guard reads. The guard never prompts. `<dir>`, `<VAR>` and `<path>` stand for the words the reason quotes.

| The reason starts | Rule | What runs instead |
| --- | --- | --- |
| `Refusing to read or write an environment file`, `Refusing <program>: it holds <word>, which names or can match an environment file, secrets directory, declared instance or credential store`, `Refusing to read, write, search or stage a path [guards] secret_paths declares` | Secrets, wherever the name sits: an argument, a redirect, a glob, inline code or a heredoc | Run the process through a declared project command or script that wraps Varlock; list names with `./node_modules/@b00dea/cockpit/bin/cockpit.mjs env keys --config cockpit.toml`; name the files the command needs |
| `Refusing to read, print or send a credential store`, `Refusing to print the environment or a variable named as a secret` | Credential stores, agent tool logins and environment dumps; a credential name is judged from home wherever it sits, after an expansion (`"$X/.netrc"`) and in inline code that finds home by any lookup | A person handles the store; print a non-secret variable by name, or list names with `env keys` |
| `Refusing mutation of the guard, its hook registration or its ownership manifest`, `Refusing to write an agent tool's settings, hooks or MCP configuration`, `Refusing to change the installed cockpit, a node_modules/.bin directory or a command search path directory`, `Refusing code the guard does not read, such as a command held in a variable or inline script, that names the installed cockpit` | The guard itself and the code it runs | A person changes guard files; refresh dependencies with the package manager's clean install; run cockpit as a plain `npx --no cockpit <command>` and read its files with `cat` |
| `Refusing a force push`, `Refusing push to a declared protected branch`, `Refusing a forced push, a remote branch deletion or a push that names a protected branch` | Branches and history; inline code and heredocs are read as one list of words | Push new commits to a work branch, and a person or CI merges; write prose that mentions a push with the editor's write tool |
| ``cd is judged only as `cd <dir> && <command>` `` | `cd` alone in its command, with one literal directory: absolute, starting `./` or `../`, or a name that starts with no dot in a call that leaves `CDPATH` alone (under Claude Code with an empty `CDPATH`, any relative name that exists below); not after `!`, in a loop, an `if`, a pipeline or the background, and no `..` after a name | `cd <dir> && <command>` for a directory that exists; `cd ./.<dir>` for a dot-leading one; `git -C <dir>` for Git |
| `Refusing cd <dir>: a shell with CDPATH set can resolve the name from the home directory`, `Refusing <word> after cd <dir>: a shell with CDPATH set can resolve that name` | A bare name may resolve through `CDPATH`, from home | `cd ./<dir>`, once the directory exists |
| `After cd <dir>, a shell with CDPATH set may stand outside the cockpit` | After a bare-name `cd`: a `$` or backtick outside single quotes, a value holding `..`, a pattern that can expand to `..`, a program that reads paths from a file or standard input, or a name that is part of the home directory's own path | `cd ./<dir>`, or name the path from the cockpit |
| `Dynamic heredoc expansion is unsupported` | An unquoted delimiter expands the body | `<<'EOF'`; for a commit message, `git commit -F - <<'EOF'` |
| `Missing or dynamic redirect target` | Only a literal path, or a `NAME=path` the call assigns first | Write the path out, or `NAME=path` on its own before `> "$NAME"` |
| `Arithmetic expansion $((…)) is read only over numbers and operators` | bash evaluates a name's value as code | Compute the number and write it out |
| `<command> runs with <VAR> set to <value>, a program Git runs`, `<command> sets <VAR>, a variable naming a program Git runs or a file it writes`, ``Refusing `git -c <key>` `` | Git program variables (`GIT_EXTERNAL_DIFF`, `GIT_SSH_COMMAND`, `GIT_ASKPASS`, `GIT_EDITOR` and the rest), set, exported or handed to a builtin, and program keys; a pager variable runs | Run it without that variable or key; a variable set elsewhere goes as a prefix of the git command itself, where it is judged |
| `<command> sets <VAR>, which changes where Git looks for its repository and configuration` | `GIT_DIR`, `GIT_WORK_TREE`, `GIT_CONFIG*`, `HOME`, `BASH_ENV` and the like | Run it without that assignment; use `git -C <dir>` |

A reason no row matches: quote it and read the section of `safety-and-autonomy.md` it names.
