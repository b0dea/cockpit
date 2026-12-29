# Troubleshooting

Every diagnostic message names what failed and how to fix it. The sections below cover the codes that need more, and
[Codes with a fixed remedy](#codes-with-a-fixed-remedy) lists every code whose remedy never changes. Each command's flags are in its help.

## Common refusal guidance

| Diagnostic | Why it stops | Fix |
| --- | --- | --- |
| `INIT_CANONICAL_OWNERSHIP_MISSING` | The saved bootstrap stage and generated ownership disagree. | Restore the committed ownership metadata, then rerun the same `./node_modules/@b00dea/cockpit/bin/cockpit.mjs init . --target <tool>` command. |
| `SURFACE_SOURCE_UNAVAILABLE` | A declared sibling or overlay source file cannot be read or checked. | Restore the named checkout or file at its declared path, then rerun `./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config cockpit.toml`. |
| `SURFACE_OWNERSHIP_INVALID` | Cockpit cannot tell which settings it may replace. | Restore the last committed ownership metadata, then rerun `./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config cockpit.toml`. |
| `SURFACE_STATE_CONFLICT` | Sync would overwrite a hand edit or a file cockpit has no record of writing. | Move a hand edit into `cockpit.toml` or a surface overlay and ask a person before discarding it; for a team's own settings file, have a person move it to `cockpit/adopted/<the same path>` and run `./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config cockpit.toml`. |
| `GENERATED_ARTIFACT_DRIFT` | Generated files no longer match the canonical configuration. | Review the diff, run `./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config cockpit.toml`, then retry. |
| `GENERATED_OWNERSHIP_INVALID` | Cockpit has no trustworthy record of which files it owns. | Restore the committed ownership metadata, then rerun `./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config cockpit.toml`. |
| `APPROVE_TERMINAL_REQUIRED` | `approve` ran without a terminal on both stdin and stderr, with `--json`, under CI, or inside an agent tool's session. | A person opens a terminal outside the agent, in the cockpit root, and runs `npx --no cockpit approve` (add `--config <file>` when `cockpit.toml` is not in the current directory). |
| `GUARD_AUTHORITY_UNAVAILABLE` | The guard cannot read the current policy it needs to decide safely. | Run the command the message offers an agent: the bind of a linked worktree, or the sync after a pull. Otherwise a person does what the message says, usually `./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config cockpit.toml` in a terminal. |
| `GUARD_REFUSED` | The command is outside the current guard policy. | Run the command or spelling the reason names. Where it names none, that route is closed unless a person moves the rule in [`[guards.rules]`](safety-and-autonomy.md#rule-overrides). |
| `RUNTIME_UNAVAILABLE` | The container runtime cannot be reached, or its Docker Compose is older than cockpit runs. | Start it and verify `docker info`; if the message names an old Compose, or a Docker or Compose version with no X.Y.Z core, upgrade to a release the message names. Then retry. |
| `CLAIM_CO_TENANT` | Another [holder](concepts.md#holder) is using the stack. | After a failed `up`, run `./node_modules/@b00dea/cockpit/bin/cockpit.mjs up --config cockpit.toml` to resume or `./node_modules/@b00dea/cockpit/bin/cockpit.mjs down --config cockpit.toml` to release. Otherwise, have every session that holds the stack run `./node_modules/@b00dea/cockpit/bin/cockpit.mjs sleep --config cockpit.toml`, then retry. |
| `PORT_FAMILY_COLLISION` | A selected host port is already in use. | Stop the named listener or release the inactive stack, then retry. A host process meant to serve a leased port must be [started by the session](environment.md#host-processes-on-leased-ports) holding the stack. |
| `PORT_LEASE_EXHAUSTED` | Every declared port family is leased or occupied. | Release an inactive stack, or free the ports another program holds. |
| `SETUP_MANUAL_MISSING` | A manually managed sibling checkout is absent. | Create it at the declared path, then rerun `./node_modules/@b00dea/cockpit/bin/cockpit.mjs setup --config cockpit.toml`. |
| `SETUP_REMOTE_MISMATCH` | The checkout remote and declaration name different sources. | Correct the remote or declaration, then rerun `./node_modules/@b00dea/cockpit/bin/cockpit.mjs setup --config cockpit.toml`. |

## Guard refusals

A guard refusal reaches the agent as its reason text; `GUARD_REFUSED` marks it in diagnostics. These
are the blocked list ([Safety and autonomy](safety-and-autonomy.md)). An agent runs the command or
spelling the reason names; where it names none, it finishes the rest and reports the refusal.

| Reason starts with | Why | Fix |
| --- | --- | --- |
| `Refusing to read or write an environment file` | A word of the command, given to any program, such as `sort`, `ls`, `echo` feeding `xargs`, `curl -T` or `gh gist create`, names a `.env` or `.env.*` file that is not a documentation name or a declared template. | Run the process with `varlock run --path <file> -- <command>` or a declared project command that wraps Varlock, or list names with `cockpit env keys`. |
| `Refusing to read, print or send a credential store` | The command names a file or directory that holds tokens or keys, or a directory above one. | Name the files the command needs; a person handles credentials. |
| `Refusing … it prints a credential or a URL that can carry one` | `gh auth token`, `git credential`, `aws configure get` of a secret and similar print a credential, as does `git remote -v` where a remote's URL carries one. | Use `git remote` for remote names. To hand a token to later commands, write `export GH_TOKEN=$(gh auth token)`; a person runs the rest. |
| `Refusing to print the environment or a variable named as a secret` | `env`, `printenv`, `export -p`, `set`, `ps e`, `npm run env` (also `yarn` and `pnpm`), `make -p`, an `awk` program reading `ENVIRON`, `declare -p` of a secret's name, or echoing a variable named with TOKEN, KEY, PASS and the like. | Print one non-secret variable by name, or list names with `cockpit env keys`. |
| `Refusing … it prints the values Varlock resolves in clear` | `varlock printenv`, `reveal`, `load` in a machine format without `--agent`, `freeze --allow-plaintext`, or `run` with masking off. | Run the command that needs the values with `varlock run -- <command>`, or check them with `varlock load`. |
| `Refusing a force push` / `Refusing to delete remote branches` | Force pushes, including bundled or abbreviated flags such as `-uf` and `--forc`, are refused for every branch, and so is deleting a remote branch unless origin itself says its default branch holds the changes. | Push a rebased work branch with `git push --force-with-lease --force-if-includes origin <branch>:<branch>`; if Git rejects that, fetch and rebase onto the remote branch first. After a merge, run `git push origin --delete <branch>` alone: the refusal prints the command that deletes it, or why it stays. A person deletes an unmerged branch. |
| `Refusing push to a declared protected branch` / `Refusing to rewrite history on a declared protected branch` / `Refusing a fetch into a declared protected branch` | The push, rewrite or fetch refspec reaches a branch in `[guards] protected_branches`, or in the sibling's own list where it has one, directly, through `@{push}` or as `heads/<branch>`, including `rebase --onto <base> <upstream> <protected>`. | Work on a branch and open a pull request; fetch into a remote-tracking ref. To bring a stale local protected branch up to date, `git fetch origin main:main` fast-forwards it from the remote's own copy, after which switching to it writes nothing new. When the reason adds that the guard could not tell which repository the command reaches, run it on its own from that repository's checkout, a push as `git push origin <branch>:<branch>`. |
| `Refusing a push whose remote branch the guard could not tell` | The destination is implicit and Git could not resolve it, so it may be protected. | Name it: `git push origin <branch>:<branch>`. |
| `Refusing a history rewrite on a branch the guard could not read` | A rebase, reset or pull that rewrites the current branch ran where Git did not answer, or after a command in the same call that may move the branch. | Retry, or run it on a named work branch as its own call. |
| `… <NAME> points Git at a repository, index or configuration the guard does not inspect` / `… Git reads its global configuration below <NAME>` / `… <NAME> marks that an agent runs the command` | A `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_CONFIG*` or `GIT_EXEC_PATH` assignment, `HOME` or `XDG_CONFIG_HOME` set for a Git command, or a session-marker assignment. | Run the command without that assignment. |
| `The guard does not read this shell form …` | Shell the guard does not read, such as `eval`, `case` or `tmux send-keys`, whose words name nothing it refuses, is left to the agent tool's own permissions, so this text marks a call the agent tool decides, not a refusal. | Answer the agent tool's own prompt, or write plain commands. |
| `Refusing \`git clean\`` / `Refusing \`git branch -D …\`: neither HEAD, its upstream nor the default branch holds what …` | `git clean -f` or `-d` deletes untracked files nobody committed, and `-x` also deletes ignored ones. `branch -D`, `-f`, `-M` or `-C`, `update-ref -d`, and `checkout -B`, `switch -C` or `worktree add -B` delete or overwrite a branch whose commits no other branch holds. | Remove the paths you mean by name, preview with `git clean -n`, or push or merge the branch first and use `git branch -d`. |
| `Refusing … it overwrites local changes nobody committed` / `… it deletes every stashed entry` / `… --force removes the worktree with changes nobody committed` | `reset --hard`, a forced `checkout` or `switch`, or a `checkout` or `restore` of the whole tree where Git lists local changes; `git stash clear`; `git worktree remove --force` of a worktree with uncommitted changes, of one the guard could not list, or beside another command. | Commit or stash the changes first, or name the files you mean to restore; drop stash entries one at a time with `git stash drop`; name the worktree by its path from `git worktree list`, alone in its call. |
| `Refusing … it expires reflog entries or prunes unreachable objects sooner than Git's defaults` / `… it deletes the packs it replaces and the unreachable objects in them` | `reflog expire`, `gc --prune`, `prune` or a `gc.*expire` key with an expiry sooner than Git's defaults, or `git repack -a -d` without `-A`, `--cruft` or `-k`; those objects keep a dropped stash, a reset or a deleted branch recoverable. | Leave expiry to Git's defaults; repack with `-A` or `--cruft`. |
| `Refusing \`--no-verify\`` / `Refusing \`git -c <key>\`` | Skipping hooks, or a configuration key that chooses a program Git runs, other than a pager or editor (`core.pager`, `pager.*`, `core.editor`, `sequence.editor`) that is one program with literal arguments. | Run without it and fix what the hook reports. |
| `Refusing …: only a person runs this cockpit command here` | `approve`, an applied reset with no declared seed, a profile that mounts an operator-gated sibling, or a command on another cockpit's configuration, however spelled. | A person runs it in a terminal. |
| `Refusing to run cockpit sync` / `… init` | An agent ran it while `cockpit.toml` holds an unsynced edit that widens what agents may do (`GUARD_CONFIG_WIDENED`). | A person reviews the edit and runs the line the message or `check` prints in a terminal outside the agent, or reverts it. |
| `Refusing … it runs sync or upgrade from a copy of cockpit` / `… runs a copy of cockpit outside the installed package` | `node <copy>/dist/cli.js sync` would bind the guard to a copy an agent can edit. | Run the installed package as the refusal prints it, `cd <cockpit root> && ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config cockpit.toml`; an agent may run it. |
| `… names <path>, which holds guard files, and the guard does not know whether it writes them` | A Git command, an operand writer such as `rsync` or `cp -R`, or a program the guard does not know names a directory that holds guard files: `cp -R . build/snapshot`, `git clone . <dir>` into the cockpit. | Name the files it needs, or run it from a subdirectory. |
| `Refusing … it would write <path> into the working tree from another revision` | In a repository whose work tree holds guard controls, `merge`, `checkout`, `switch`, `reset --hard`, `cherry-pick`, `revert`, `rebase` or `stash pop` would overwrite a guard control, a secrets directory or a declared instance. | Do it in a new worktree, which carries its own guard, or leave that path out of the revision. |
| `… brings content into a working tree that holds guard controls` | The revision does not resolve, Git did not answer, or a `git pull`, `--ff-only` included, brings content the guard cannot check first. | Fetch, then `git merge --ff-only <remote>/<branch>`; or `cockpit pull --config cockpit.toml`, which fast-forwards the cockpit and its siblings. |
| `… applies <file>, whose target paths the guard could not read` | `git apply` or `git am` of a mail with an encoded body, headers the guard does not parse, or a file with no diff. | Apply a patch file inside the cockpit with plain headers. |
| `Refusing … it changes the user's own tool configuration` | Package-manager configuration writes, `go env -w`, `gh config set`, `gh alias set`. | Pass the setting on the command line; a person changes the configuration. |
| `Refusing … it installs outside the configured roots` | Global installs, `npm link`, `go install`, `cargo install`, `uv tool install`, `pip install --user`, `pipx install`, `gh extension install`. | Install into the project, or a person runs it. A person can allow registry packages by name with `outside-write` in [`[guards.rules]`](safety-and-autonomy.md#rule-overrides). |
| `Refusing to write an .npmrc inside the configured roots` | `npm config set --location=project` writes an `.npmrc` that npm applies to the cockpit launcher. | Pass the setting on the command line. |
| `Refusing … it overwrites or deletes a repository's branches, or changes its default branch, visibility or merge settings` | `gh repo sync --force`, `gh repo delete`, or `gh repo edit` of the default branch, visibility or merge settings. | A person runs it. |
| `Refusing … it publishes or changes a release, sets or deletes a secret or variable, or deletes from the repository's host` / `… it renames or archives the repository on its host` | A `gh release` change, `gh secret` or `gh variable` `set` and `delete`, deleting an issue, run, gist or label, transferring an issue, or `gh repo rename`, `archive` and `unarchive`. `gh pr merge` runs. | A person runs it. |
| `` `gh pr merge --admin` bypasses branch protection, so the call is left to the agent tool's own permissions `` / `A \`gh api\` call that merges a pull request …` | Not a refusal: the guard gives no answer, so the agent tool's own prompt or rules decide, since `--admin` and a merge through `gh api` can pass branch protection. | Merge with `gh pr merge` without `--admin`, or a person approves the call in the agent tool. |
| `Refusing … it reads its options or URLs from a file or standard input, or runs a wgetrc command with -e` / `curl and wget read a configuration file through <NAME>` | `curl -K` or `--config`, `wget -i`, `--input-file`, `--config`, `-e` or `--execute`, or `CURL_HOME`, `WGETRC`, `HOME` or `XDG_CONFIG_HOME` set for them: such a file or command can name hosts, uploads and output files the guard never sees. | Name the URL and `-o` on the command line, with wget's own options in place of `-e`; drop the override, or start curl with `-q`. |
| `Refusing to remove "<path>": it is outside the configured roots` | A removal outside the cockpit, its siblings, the repository's linked worktrees and the temporary directories. | Remove paths inside the cockpit, or a person sets `outside-write = "allow"` under [`[guards.rules]`](safety-and-autonomy.md#writes-outside-the-roots). |
| `… holds <word>, which names or can match an environment file …` / `… whose value the guard cannot see` | An assignment, loop item or glob names or can match a secret, or an unexpanded word decides a path. | Write the files out by name. |
| `Guard path escapes configured roots` / `Guard could not tell where a write outside the configured roots lands` | The command writes outside the cockpit, its siblings, the repository's linked worktrees and the temporary directories, or its target does not exist yet. | Write inside the cockpit, or to a path that exists up to its parent; a person sets `outside-write = "allow"` under [`[guards.rules]`](safety-and-autonomy.md#writes-outside-the-roots), or lists one location under `[guards] write_paths`, and syncs. |
| `Refusing to write … [guards] write_paths admits writes below the paths it lists, but never into …` | The write lands below a write path, as spelled or through a link, in an agent tool's configuration, a shell startup file, a credential store, a guard, Git hooks, a search path directory, a dotfile directly in the write path or a scheduled job. | A person makes this change. |
| `Refusing … with other commands in one call: it can make or move a symbolic link` | The call can make a link (`ln`, `cp -s`, `rsync`, an extraction, or a Git checkout beside a command that is not Git) or moves an existing one, beside other commands. | Make or move the link on its own, then run the rest in a later call. |
| `Refusing to write a file that has another hard link` | The file shares its data with another name, which the write would change too. | Write a new file, or a person removes the extra link. |
| `Refusing to write a path below .cockpit/guards, or a directory named .cockpit` | Only sync writes guard scripts. | Write elsewhere. |
| `… the command writes files whose names it chooses itself …` | An extraction, sync, recursive copy, `gh` clone or download outside the roots. | Write it inside the cockpit and copy the files you need by name. |
| `cockpit guard: more than one .cockpit/guards/bash-guard.sh at or above …` | A Codex session found a second guard script above or below the cockpit. | A person removes the one that is not the cockpit's. |
| `… names the cockpit or a write path through /System/Volumes/Data or /Volumes` | A path is spelled through the Data volume or a volume link. | Name the path from `/`. |
| `Refusing to read, write, search or stage a path [guards] secret_paths declares secret` | The path is at or below a declared secret path. | Work with the files beside it; a person moves test output that is not secret out of the secret path. |
| `… does not load` | `cockpit.toml` does not parse or match the schema, or is missing or a link; calls are judged under the configuration last synced until it loads. | Repair it with any tool, and read `check --config cockpit.toml` for what is wrong. |
| `… only once the file's TOML \u escapes are read as the characters they stand for` | The edit's old text holds a character the file spells as an escape such as `\u2014`. | Spell the escape with its backslash in the old and new text (`\\u2014` in the tool's JSON), or edit a span without escapes. |
| `… generated from a different cockpit.toml than the one the guard identity records` | A pull brought a `cockpit.toml` another checkout synced. | Run the sync the message prints, alone and from the cockpit root; an agent may run it. When the message names widened fields instead, a person runs `npx --no cockpit approve`. |
| `the installed cockpit changed since the guards were generated: sync bound the guard to …` | The package manager installed another cockpit at a new path, as pnpm does on an upgrade, and the guard is still bound to the earlier one. | A person runs the sync command the message names in a terminal; it binds the guard to the installed cockpit. |
| `the installed cockpit is older than the one that generated the guards` | The checkout's dependencies install an older cockpit than the one that generated its guards, as after a branch switch. | Run the install the message names, such as `npm ci`; sync only when the older version is intended. |
| `cockpit guard failed (<status>): <script>; sync the cockpit` | The hook could not run the guard script, or it failed: 127 means the script is missing. | Start the agent from the cockpit root on a branch that has the cockpit, or a person runs sync. |
| `… has an unapproved edit that widens what agents may do` (appended) | `cockpit.toml` widens the policy; calls are judged under the configuration last synced. | A person runs the line the message names in a terminal outside the agent, reads the widened fields and answers yes, or reverts the edit. |
| `The guard ran out of time` | The guard did not decide within its own 25-second deadline, so it refused the call rather than leave it to the harness's hook timeout. | Retry; a call that searches or lists a very large tree is slow, so name a narrower path. On a heavily loaded machine, wait for other work to finish. |

`sync` itself reports `GUARD_CONFIG_WIDENED` and writes nothing when `cockpit.toml` widens what
agents may do and nobody confirmed it: a person runs the line it prints, reads the widened
fields and answers yes, or the edit is reverted. A `sync` a person runs in a terminal asks them itself. A
narrowing or neutral edit syncs unattended.

## GENERATED_ARTIFACT_DRIFT

**Cause.** An owned whole file, symlink target or shared region differs from what the declarations and
their sources now produce ([Check and sync](environment.md#check-and-sync)).

**Remedy.** Inspect the target named in the diagnostic, then run:

```sh
./node_modules/@b00dea/cockpit/bin/cockpit.mjs check --config ./cockpit.toml
```

Review the declaration and source change. If the new bytes are intended, publish the complete
owned manifest:

```sh
./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config ./cockpit.toml
```

Do not edit the ownership manifest or lifecycle state. If changed bytes belong to a formerly
owned path, preserve them until the declaration and ownership transition are understood.

## PULL_CHECK_REFUSED

**Cause.** The [`[pull]` check](environment.md#check-fetched-commits-before-they-land) did not exit 0 for the
commit the message names, so that checkout stays at its earlier commit. The message gives the exit status,
or says that the command timed out, wrote too much or could not start, and ends with the command's output.

**Remedy.** Treat the commit as unsafe until someone has read it: do not merge, build or lint it. Read it
where it is with the `git log -p` command the fix prints, have the branch corrected upstream, then run
`pull` again. Where the check itself is at fault, correct it and try it with the command line the fix prints.

## Harness surface failures

1. Read the target and message in the diagnostic.
2. Run `./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config ./cockpit.toml --dry-run`; it prepares everything without changing
   the checkout.
3. Correct the named declaration or source, and repeat the preview.
4. Apply `sync`, then confirm the installed state with `check`.

Never edit the ownership manifest or a generated shared region to make a diagnostic disappear.

`REGISTRY_INPUT_INVALID` means a declared sibling row cannot produce one valid registry. Correct
the named row or its derived MCP source, then retry the preview.

### Codex hooks in linked worktrees

`CODEX_HOOK_SOURCE_MISMATCH` means Codex loads this linked worktree's hooks from the original
checkout, where the generated definitions are missing or differ; trusting the worktree's own file
cannot fix it. `CODEX_HOOK_UNTRUSTED` names the hook source whose trust is missing, disabled or
outdated, or the Git or file-access failure that kept discovery from being verified, which comes
first. [Trust the Codex hook](harness-surfaces.md#trust-the-codex-hook) covers both.

`CLAUDE_LOCAL_HOOK_MISSING` means the cockpit root's `.claude/settings.local.json` does not repeat the
guard registration `.claude/settings.json` holds. Claude Code reads the committed file only from the
directory a session starts in, so a session started below the root would run without the guard. Sync
writes the registration there beside a person's own settings; it refuses a file that is not JSON
rather than overwrite it. The local file setting `disableAllHooks` reports it too, since that key stops
every hook.

`AGENT_NESTED_REPOSITORY` names a Git repository below the cockpit root that is neither a declared
sibling nor a worktree of the checkout. Claude Code loads no hook from the cockpit's local settings for
a session started in it, so the guard does not run there.

`GUARD_RECORD_MISMATCH` means `.cockpit/guards/bash-guard.sh` or `.cockpit/local/guard-identity` no
longer matches the digest sync recorded for it below `~/.cockpit/guards/roots/`. Every hook checks
both before it runs the guard, and holds every call with "guard script changed or unrecorded" until a
person reviews what changed the script and runs sync; a linked `.cockpit`, `.cockpit/guards` or
`.cockpit/local` holds it too, naming the link. `GUARD_WORKTREE_UNGUARDED`
names a worktree kept below the root that holds no guard script, or one sync did not record there.

A refusal of `cockpit sync` or `cockpit upgrade` in a linked worktree whose guard is not yet bound
comes from the worktree's main checkout, which judges calls there until the worktree's own guard is
bound, and refuses a sync or upgrade run from the worktree's own install, which an agent can write. The
message prints the one command that binds it: `cockpit sync --bind-worktree`, run through the main
checkout's Node and cockpit by absolute path. The agent runs it itself. A worktree's own guard held because its binding went stale, after a rebase or an install that
changed cockpit, prints and admits the same command, unless the worktree pins another cockpit release
than its main checkout runs: that bind would refuse, so the hold names the worktree's own sync, and a
worktree nobody has synced is not admitted the bind either. A bind of a worktree whose guard is already
bound and current prints `Nothing to bind` and writes nothing. `GUARD_WORKTREE_BIND_REFUSED` means the bind found something the main checkout's sync did not
grant: another configuration, siblings that resolve elsewhere, a tracked input or generated file with
other bytes than the main checkout's (the message names the first), a worktree that pins another
cockpit release, or another running cockpit or Node. Its fix names the one step a person takes:
approve in the worktree when an upgrade or sync waits there, since that sync binds the worktree's
guard, otherwise a clean install of the worktree's dependencies and its own sync in a terminal.

In a linked worktree, approve runs from the cockpit the worktree's guard is bound to, its main
checkout's until a person syncs the worktree: `npx --no cockpit approve` there would run the cockpit
installed in the worktree, which an agent can write before anything binds it. So the approve line an
agent hands over names that cockpit and its Node by absolute path, and an approve run from any other
copy refuses with `APPROVE_COCKPIT_UNBOUND`, printing the line to run. For a waiting `cockpit.toml` change in
a worktree with its own cockpit installed or another version pinned, the line is that worktree's own `sync`
instead, since the bound cockpit cannot sync it: the person reviews the worktree, runs it and answers there, and
it binds the worktree's guard. That line runs the cockpit installed in the worktree, so a person who did not
install it themselves first reinstalls the worktree's dependencies from its lockfile.

An upgrade approved in a linked worktree needs nothing after the approval: its sync binds the
worktree's guard to the cockpit it installed there. A sync that changes no generated file but binds
the guard, or rewrites local settings Git does not track, says so under its summary.

A refusal saying a call `is in` another checkout of this repository `whose own guard judges it, but
that guard's check could not run` comes from a session that started in one checkout and made a call in
another, such as a worktree beside it. The guard hands such a call to the hook's check for that
checkout, and the message names what stopped it: the check below `~/.cockpit/guards` missing or not a
regular file, `/bin/sh` unavailable, or the guard's deadline. A
person runs sync in a terminal to rewrite the check; until then, start the session in that checkout.

`GUARD_HANDLER_SUPERSEDED` means the cockpit installed under the root resolves to another path than
the one sync bound the guard to. A package manager that keeps each version at its own path, as pnpm
does, leaves the earlier version in place after an upgrade. The guard keeps judging calls with it until
a person runs sync, and holds only where it meets generated files another version made.

`AGENT_SETTINGS_NESTED` names agent tool settings below the cockpit root, which a session started in
that directory loads in place of the cockpit's: Claude Code reads `.claude/settings.json` from where
a session starts, Codex every `.codex/config.toml` from the project root down, and OpenCode
`opencode.json` and `.opencode` upward. `AGENT_HOOKS_DISABLED` names a Claude Code settings file
setting `disableAllHooks`, which stops the guard with every other hook. Agents cannot write either; a
person reviews and removes them.

### Merge, ownership, and generation

`SURFACE_INPUT_INVALID`, `SURFACE_BOUNDS`, `SURFACE_NAME_DUPLICATE`,
`SURFACE_KIND_AMBIGUOUS`, `SURFACE_OVERRIDE_INVALID`, `SURFACE_PATH_CONFLICT`, and
`SURFACE_OWNERSHIP_INVALID` mean the declarations, overlay identity, output paths or captured
output failed validation. Correct the named target. For an override, compare it with the current
core declaration and update
<!-- cockpit:ref schema=surfaces.overlays[].replaces.sha256 --> `surfaces.overlays[].replaces.sha256` only after reviewing the
new original. For a path conflict, change the declarations so only one produces the path; do not
delete the existing path as a workaround.

One set of surfaces holds a bounded number of files and bytes, counting each tool's copy of every
overlay file. A refusal that passes a bound names the count, the limit and what to shorten: declare
fewer or shorter overlay files, or list fewer tools in
<!-- cockpit:ref schema=surfaces.tools --> `[surfaces] tools`.

Cockpit writes through no symbolic link. When a directory on the way to a destination is a link, a
file stands where a directory is needed, or an entry cannot be read, `sync`, `check` and `init` name
that path. Replace a linked directory with a real one: skills that several tools share belong in
[overlays](extending.md#write-an-overlay), and `sync` writes each tool's copy.

`SURFACE_STATE_CONFLICT` means a shared region, stale entry, symlink, or prior ownership record no
longer matches the bytes cockpit wrote. Keep the current bytes: a hand edit belongs in
`cockpit.toml` or a surface overlay, and discarding it, or deleting a file cockpit has no record of
writing, is the person's decision. For a team's own `.claude/settings.json`, `.codex/config.toml` or
`.codex/hooks.json`, move it to `cockpit/adopted/<the same path>` and sync again; see
[Adopt existing agent settings](getting-started.md#adopt-existing-agent-settings).
`SURFACE_ADOPTION_REFUSED` names the adopted key that would switch off or bypass the guard, or that
cockpit writes with a different value; remove it from the named file and sync again.
`SURFACE_SOURCE_UNAVAILABLE` means an active sibling, or a file an overlay names, could not be read or checked. Restore it at its declared path and retry the dry run.

`GENERATED_STALE_APPROVAL_REQUIRED` means a dry run found stale entries the apply could not
remove. Run `sync`, which removes the entries it generated before and lists them.
`GENERATED_STALE_APPROVAL_INVALID` means the request could not be bound safely; inspect the
reported path and current ownership before retrying. Neither code permits deleting the path by
hand.

`SURFACE_NODE_UNAVAILABLE`, `SURFACE_PACKAGE_UNAVAILABLE`, and
`SURFACE_SCRATCH_UNAVAILABLE` identify a missing Node executable, a missing or changed copy of
the checked-in Rulesync generator bundle, or no safe staging directory. Restore the exact cockpit
package or the named local path. `SURFACE_STAGING_FAILED`, `SURFACE_WORKER_TIMEOUT`,
`SURFACE_WORKER_SIGNAL`, `SURFACE_WORKER_NONZERO`, `SURFACE_WORKER_STDERR`,
`SURFACE_WORKER_OUTPUT`, `SURFACE_OUTPUT_COVERAGE`, `SURFACE_FEATURE_COVERAGE`,
`SURFACE_STAGE_VARIANCE`, `SURFACE_ARTIFACT_INVALID`, and `SURFACE_CLEANUP_FAILED` identify the
generator stage that failed. Use the captured target and stderr; do not run a second generator
and treat its output as cockpit's result. The outer `SURFACE_GENERATION_FAILED` carries that cause
at the generated-environment boundary.

`EXECUTION_TERMINATION_UNCONFIRMED` means cockpit could not confirm that a surface worker
stopped, so it keeps the private staging path the diagnostic names. Stop the remaining workers
before removing that directory, then retry.

`SURFACE_GENERATOR_TRUST_WARNING` is a warning from a `sync` that writes `.claude/settings.json`
granting something: the sibling directories Claude Code may edit, the MCP servers it approves, and
the command patterns it runs without asking. It names each grant; review them before applying the
sync. A warning does not mean the harness enforces anything.

### MCP and restrictions

For `MCP_INPUT_INVALID` or `MCP_DECLARATION_INVALID`, correct the declaration, digest,
same-name environment reference, confined working directory, or remote server URL, header
reference or `headersHelper` named by the message.
`MCP_COMMAND_CONFLICT` means two sources give one server name different commands; make them agree or give them distinct names. `MCP_NOT_APPROVED` leaves a declared
server disabled because `[mcp.approved]` has no entry for it, or its declaration changed since it
was approved; a person runs `npx --no cockpit approve` in a terminal outside the agent, reads the server's name, what it
runs and where it is declared, and answers yes, which writes the entry. An agent may remove an
approval and narrow an exact allowlist under `[mcp.allowed_tools]`, which grant nothing new; adding
an approval or widening tool access waits for that yes.
`MCP_APPROVAL_UNKNOWN` means `[mcp.approved]` names a server no source declares; delete that entry. `MCP_EXECUTABLE_UNAVAILABLE` comes from the generated wrapper when its declared
executable is absent or not executable; restore that executable rather than changing the wrapper.
`MCP_TRANSPORT_UNAVAILABLE` names a remote server left out of the tools that cannot carry its
credential, such as OpenCode for a server with a `headersHelper`; see
[Remote servers](harness-surfaces.md#remote-servers) for what each tool can carry.

For `RESTRICTION_INPUT_INVALID`, `RESTRICTION_TEMPLATE_INVALID` or `RESTRICTION_OUTPUT_LIMIT`,
correct the named guard policy, template or output.

### Sibling projection and skills

`PROJECTION_INPUT_INVALID` and `PROJECTION_RESULT_BOUNDS` mean the projection request or result
is not valid, size-limited data. `PROJECTION_ROOT_AMBIGUOUS`, `PROJECTION_MOUNT_MISMATCH`, and
`PROJECTION_GRANT_MISMATCH` require the main checkout, active mount, and directory grant
to agree. `PROJECTION_GUIDE_UNAVAILABLE`, `PROJECTION_GUIDE_ESCAPE`,
`PROJECTION_GUIDE_READ_FAILED`, and `PROJECTION_GUIDE_CLOSE_FAILED` identify the named guide or
its confined read. Restore a regular declared guide and safe root. `PROJECTION_GUIDE_CHANGED`
means the guide changed after observation; stop the concurrent edit and retry from a fresh read.
A sibling guide holding one of cockpit's own `<!-- cockpit:instructions:` or `<!-- cockpit:owner:`
markers is refused as `PROJECTION_INPUT_INVALID`, because its copy would end or split cockpit's
region of the root **AGENTS.md**; remove the marker from the guide.

For `SKILL_INPUT_INVALID`, `SKILL_FRONTMATTER_INVALID`, `SKILL_IDENTITY_INVALID`,
`SKILL_NAME_DUPLICATE` or `SKILL_PROCEDURE_MISSING`, correct the skill entry point or procedure
named by the diagnostic: every skill needs a unique `name` matching its directory and a
`description`. `SKILL_RENDER_INVALID` and `SKILL_RENDER_INVENTORY_INVALID` mean generated
files do not match the skill contract. `SKILL_STANDING_COST_EXCEEDED` means the always-loaded
skill entry points are too large. Shrink them; moving decision logic into another always-loaded
file is not a repair.

### Override inspection

`SURFACE_OVERRIDE_INSPECTION_UNAVAILABLE`, `SURFACE_OVERRIDE_INSPECTION_REFUSED`,
`SURFACE_OVERRIDE_INSPECTION_INVALID`, and `SURFACE_OVERRIDE_INSPECTION_PATH_MISMATCH` mean
`doctor` could not produce its read-only override view. They do not mean there are no overrides;
inspect the named generated source or configuration path before relying on that view.

## Clear cockpit state

cockpit keeps machine-local runtime state outside the repository: which sessions hold each stack,
its port lease, and how far `up` got. Each user has one state root:

| Host | State root |
| --- | --- |
| macOS | `~/Library/Application Support/cockpit/state/v1` |
| Linux, `XDG_STATE_HOME` set | `$XDG_STATE_HOME/cockpit/v1` |
| Linux, otherwise | `~/.local/state/cockpit/v1` |

Under it, `cockpits/cockpit_<name>_<hash>/` holds one cockpit's state, where `<name>` is
`cockpit.name` and `<hash>` identifies the cockpit's main checkout; `checkouts/` holds `init`
progress per checkout. A state diagnostic's target names the exact directory.

For `STATE_ROOT_UNAVAILABLE`, grant write access to the existing state root, or to the nearest
existing parent if cockpit must create the remaining directories. The directories between the home
directory and the state root need safe ownership and traversal, not write access: an already-created
private state root can be writable while the rest of the home directory stays read-only. Symlinks,
another owner's directories and group- or other-writable directories on that path remain refused. A
sandbox denial at the required write location still refuses the command; cockpit never switches to
another state directory to escape it.

A granted state root does not lift a sandbox's other limits. macOS's Seatbelt refuses to run
`/bin/ps`, which is setuid, even under a profile that allows everything else (measured 2026-11-06
with `sandbox-exec` and inside Codex 0.166.0's `codex sandbox`). Cockpit then cannot read when a process started. Work-order lock recovery says
so; a stack's hold names the holder instead. A pid that has gone is still released, since that takes
no `ps`, but a running pid reads as the session, so a hold stays while its pid exists. A session
started inside the sandbox records only its pid, so a command outside the sandbox cannot release that
hold any sooner, and that pid may since name another process: the refusal asks you to confirm it with
`ps -p` before stopping it.

These records are how cockpit knows which containers and ports a stack owns. Do not edit them by
hand, and do not delete them while the stack runs: its containers would keep running with nothing
that knows about them.

Every write to these records holds the state lock, `locks/state.lock` under the cockpit's folder. A
command that finds another one holding it waits a few seconds before refusing with `STATE_LOCKED`,
which names the holder's process and command. A command killed while holding it leaves the lock
behind; the next command takes it over when the holder's process is gone from this host, or when
the lock directory has stood for seconds without an owner record, and reports
`STATE_LOCK_RECLAIMED`. Cockpit never takes over a lock written on another host or from inside a
container or sandbox, or one an earlier cockpit release wrote, since it cannot see that process: once
no cockpit command runs, remove the lock directory the refusal names.

A stack whose worktree was deleted, and state folders an earlier cockpit build left, are removed by
`stacks prune`, which previews by default and removes only what no checkout can reach; see
[List and prune stacks across the machine](environment.md#list-and-prune-stacks-across-the-machine).
`doctor` warns with `STACKS_ORPHANED` when it finds such a stack, and with `STATE_RECORD_MALFORMED`
for another cockpit's state folder this version cannot read; `up` and `sleep` ignore that folder's
port leases.

`stacks prune` keeps a stack whose checkout still exists. To clear the state of a checkout you still
have:

1. Stop the stack and release its claims from the cockpit directory:
   `./node_modules/@b00dea/cockpit/bin/cockpit.mjs down --config cockpit.toml`.
2. If `down` refuses because the state cannot be read, stop the stack with Docker instead: find
   its project with `docker compose ls`, then run `docker compose -p <project> down`.
3. Delete the directory the diagnostic names, for example
   `rm -rf "$HOME/Library/Application Support/cockpit/state/v1/cockpits/cockpit_duo_<hash>"`.

When this cockpit's own state cannot be read, runtime commands refuse with
`STATE_RECORD_MALFORMED` or `STATE_FORMAT_UNSUPPORTED` until you clear it this way.

<!-- cockpit:diagnostic-index:begin -->
## Codes with a fixed remedy

Every diagnostic message names what failed and how to fix it. These codes always have the same remedy, or a section above that covers them; for any other code, follow its message.

| Diagnostic | What to do |
| --- | --- |
| `AGENT_HOOKS_DISABLED` | remove disableAllHooks from the named Claude Code settings file; a person makes this change; [see above](#codex-hooks-in-linked-worktrees) |
| `AGENT_NESTED_REPOSITORY` | declare the repository as a [[sibling]], move it outside the cockpit root, or remove its .git entry; a person makes this change; [see above](#codex-hooks-in-linked-worktrees) |
| `AGENT_SETTINGS_NESTED` | review each file a person did not intend, and remove it, or move what it holds into the cockpit root's settings and run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml>; [see above](#codex-hooks-in-linked-worktrees) |
| `APPROVAL_NOT_RECORDED` | make .cockpit/local in the cockpit root a plain directory you can write and the command's words shorter, then run it again |
| `APPROVE_COCKPIT_UNBOUND` | [see above](#codex-hooks-in-linked-worktrees) |
| `APPROVE_TERMINAL_REQUIRED` | run `cd <the cockpit root> && npx --no cockpit approve` in a terminal outside the agent, not with `!` in this session, which can't take your answer; [see above](#common-refusal-guidance) |
| `CLAIM_CO_TENANT` | [see above](#common-refusal-guidance) |
| `CLAUDE_LOCAL_HOOK_MISSING` | run `cd <the cockpit root> && ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml>`; if sync cannot read .claude/settings.local.json, a person makes it a JSON object or removes it first, since the guard refuses an agent's write there; [see above](#codex-hooks-in-linked-worktrees) |
| `CODEX_HOOK_SOURCE_MISMATCH` | have a person review and roll out the matching generated hooks in the original checkout through its normal change process; cockpit does not copy hooks or change that checkout; rerun ./node_modules/@b00dea/cockpit/bin/cockpit.mjs doctor --config <your cockpit.toml>, then review and trust the reported source in interactive Codex; [see above](#codex-hooks-in-linked-worktrees) |
| `CODEX_HOOK_UNTRUSTED` | if the hook source could not be verified, resolve the reported discovery failure first; otherwise a person runs codex -C <hook source directory> in a terminal (not codex exec), trusts the folder if asked, and chooses "Trust all and continue" when Codex shows "Hooks need review" (or enables and trusts the hook in its /hooks view); then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs doctor --config <your cockpit.toml>; [see above](#codex-hooks-in-linked-worktrees) |
| `COMPOSE_FILE_UNREADABLE` | make environment.compose_files name a readable Compose file inside the cockpit root, then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs check --config <your cockpit.toml> |
| `COMPOSE_VARIABLE_UNRESOLVED` | write a default in the Compose file, as in ${NAME:-value}, or set the variable in a file listed under environment.env_files in cockpit.toml, then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml> |
| `CONFIG_ENCODING_INVALID` | save the configuration as UTF-8, then retry |
| `CONFIG_KEYS_REMOVED` | delete each key the message names from cockpit.toml, then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml> |
| `DATA_SEED_DEFERRED` | fix the services named in the SESSION_SERVICES_UNHEALTHY warnings, then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs up --config <your cockpit.toml>, which runs the seed once every service is healthy |
| `DATA_SEED_UNAVAILABLE` | make sure the Docker daemon this stack runs on answers docker volume ls, then rerun ./node_modules/@b00dea/cockpit/bin/cockpit.mjs up --config <your cockpit.toml> |
| `DECISION_LINK_UNRESOLVED` | correct the number or link to name an existing record, or restore the record it names |
| `DECISION_NUMBER_REUSED` | renumber the later record to the next free number, then update every link and supersedes line that cites it |
| `DOCS_NOT_DECLARED` | add a [docs] table to cockpit.toml: living = ["README.md", "docs/**/*.md"] lists the documents that must stay true, and the optional decisions = "docs/adr" names the directory of decision records; then rerun ./node_modules/@b00dea/cockpit/bin/cockpit.mjs docs check --config <your cockpit.toml> |
| `DOCS_REFERENCE_REMOVED` | cite the path that replaced it (a rename is named in the message), or rewrite or delete the sentence if what it described is gone; then rerun ./node_modules/@b00dea/cockpit/bin/cockpit.mjs docs check --config <your cockpit.toml> |
| `DOCS_TARGET_REMOVED` | cite the target or command that replaced it, or rewrite or delete the sentence if the step is gone; then rerun ./node_modules/@b00dea/cockpit/bin/cockpit.mjs docs check --config <your cockpit.toml> |
| `DOCUMENT_ESTATE_TOPOLOGY_MISMATCH` | declare one sibling for each repository the message says init observed, with that slug and dir, and no other; add any other repository after init with ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sibling add <slug> --config <your cockpit.toml> |
| `DOCUMENT_GUARD_HOSTS_NONE` | list the hosts in guards.hosted_db_hosts and guards.vendor_endpoint_hosts and run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml> once a non-local environment exists |
| `DOCUMENT_RUNTIME_NOT_DECLARED` | to adopt a runtime, declare environment.compose_files and environment.machine, then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml> |
| `ENVIRONMENT_NOT_DECLARED` | declare environment.compose_files = ["compose.yml"] to run your Compose file (for a small app with none, ./node_modules/@b00dea/cockpit/bin/cockpit.mjs init <cockpit root> --scaffold-compose <app dir> --port <port> writes a starting one), then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml> |
| `ENV_KEYS_SOURCE_SKIPPED` | replace it with a regular file in that directory |
| `ENV_SCHEMA_OVERRIDDEN` | unset those variables in the shell, then rerun this command to check the schema's own sources |
| `ENV_SCHEMA_TOOL_MISSING` | install Varlock (https://varlock.dev) and put it on PATH |
| `ENV_SCHEMA_UNCOMMITTED` | commit the schema to have it validated, or have a person review it and run the load this message names |
| `ENV_SCHEMA_UNDECLARED` | consider adopting Varlock: install it if needed, then ask a person to run VARLOCK_TELEMETRY_DISABLED=true varlock init in this directory and review .env.schema without copying secret values into it |
| `EVALUATOR_FELL_BACK_TO_RUNNING_TOOL` | install and sign in to the passed-over tool so another tool grades the work, or name the grader you accept with --evaluator <tool> |
| `EVALUATOR_IS_RUNNING_TOOL` | grade with another agent tool through --evaluator <tool>, or accept this as the grade you chose |
| `EXECUTION_TERMINATION_UNCONFIRMED` | [see above](#merge-ownership-and-generation) |
| `GENERATED_ARTIFACT_DRIFT` | [see above](#generated_artifact_drift) |
| `GENERATED_ARTIFACT_MISSING` | run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml> |
| `GENERATED_CHECKOUT_STANDALONE` | in a terminal, outside the agent, run git init if this directory has no repository, remove a stale .git entry or repair it with git worktree repair, and install Git on an absolute PATH entry if it is missing; held calls then continue without a sync |
| `GENERATED_OWNERSHIP_DRIFT` | run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml> |
| `GENERATED_OWNERSHIP_INVALID` | [see above](#common-refusal-guidance) |
| `GENERATED_OWNERSHIP_MISSING` | restore the last trusted ownership metadata before syncing |
| `GENERATED_STALE_APPROVAL_INVALID` | [see above](#merge-ownership-and-generation) |
| `GENERATED_STALE_APPROVAL_REQUIRED` | run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml>, which removes the stale entries it lists; [see above](#merge-ownership-and-generation) |
| `GENERATED_STALE_ARTIFACT` | run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml>, which removes it |
| `GUARD_AUTHORITY_UNAVAILABLE` | [see above](#common-refusal-guidance) |
| `GUARD_CONFIG_WIDENED` | [see above](#guard-refusals) |
| `GUARD_HANDLER_SUPERSEDED` | run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml> in a terminal, which binds the guard to the installed cockpit; [see above](#codex-hooks-in-linked-worktrees) |
| `GUARD_HOSTS_UNDECLARED` | list the database and live vendor API hosts of every non-local environment (production, staging, shared) under [guards] in cockpit.toml, then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml>; if no such environment exists, record that by writing hosted_db_hosts = [] and vendor_endpoint_hosts = [] under [guards] |
| `GUARD_RECORD_MISMATCH` | review what changed the guard script, then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml> in a terminal; [see above](#codex-hooks-in-linked-worktrees) |
| `GUARD_REFUSED` | [see above](#common-refusal-guidance) |
| `GUARD_SEARCH_PATH_RELATIVE` | check PATH in the shell or launcher that starts the agent harness; if it contains relative or empty entries, remove them there and restart the harness |
| `GUARD_WORKTREE_BIND_REFUSED` | [see above](#codex-hooks-in-linked-worktrees) |
| `GUARD_WORKTREE_UNGUARDED` | run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config cockpit.toml in each worktree, or remove the worktree; [see above](#codex-hooks-in-linked-worktrees) |
| `INIT_CANONICAL_OWNERSHIP_MISSING` | [see above](#common-refusal-guidance) |
| `INIT_SCAFFOLD_COMPOSE_EXISTS` | run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs init <cockpit root> --target <tool>, which proposes the existing Compose file for environment.compose_files |
| `MCP_APPROVAL_UNKNOWN` | [see above](#mcp-and-restrictions) |
| `MCP_COMMAND_CONFLICT` | [see above](#mcp-and-restrictions) |
| `MCP_DECLARATION_INVALID` | [see above](#mcp-and-restrictions) |
| `MCP_INPUT_INVALID` | [see above](#mcp-and-restrictions) |
| `MCP_NOT_APPROVED` | [see above](#mcp-and-restrictions) |
| `MCP_TRANSPORT_UNAVAILABLE` | [see above](#mcp-and-restrictions) |
| `OPENCODE_GUARD_UNSUPPORTED` | run this cockpit with OpenCode 2, or 1.18.29 or newer (npm install -g opencode-ai), or remove opencode from [surfaces] tools in cockpit.toml; then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs doctor --config <your cockpit.toml> |
| `OUTPUT_EXISTS` | choose a new path, or move the existing file aside, then retry |
| `PORT_FAMILY_COLLISION` | [see above](#common-refusal-guidance) |
| `PORT_LEASE_EXHAUSTED` | [see above](#common-refusal-guidance) |
| `PROJECTION_GRANT_MISMATCH` | [see above](#sibling-projection-and-skills) |
| `PROJECTION_GUIDE_CHANGED` | [see above](#sibling-projection-and-skills) |
| `PROJECTION_GUIDE_CLOSE_FAILED` | [see above](#sibling-projection-and-skills) |
| `PROJECTION_GUIDE_ESCAPE` | [see above](#sibling-projection-and-skills) |
| `PROJECTION_GUIDE_READ_FAILED` | [see above](#sibling-projection-and-skills) |
| `PROJECTION_GUIDE_UNAVAILABLE` | [see above](#sibling-projection-and-skills) |
| `PROJECTION_INPUT_INVALID` | [see above](#sibling-projection-and-skills) |
| `PROJECTION_MOUNT_MISMATCH` | [see above](#sibling-projection-and-skills) |
| `PROJECTION_RESULT_BOUNDS` | [see above](#sibling-projection-and-skills) |
| `PROJECTION_ROOT_AMBIGUOUS` | [see above](#sibling-projection-and-skills) |
| `PULL_CHECK_REFUSED` | [see above](#pull_check_refused) |
| `REGISTRY_INPUT_INVALID` | [see above](#harness-surface-failures) |
| `RESET_CONFIRMATION_REQUIRED` | this needs a person: they run `cd <the cockpit root> && npx --no cockpit approve` in a terminal outside the agent, or the team declares [environment] seed in cockpit.toml |
| `RESTRICTION_INPUT_INVALID` | [see above](#mcp-and-restrictions) |
| `RESTRICTION_OUTPUT_LIMIT` | [see above](#mcp-and-restrictions) |
| `RESTRICTION_TEMPLATE_INVALID` | [see above](#mcp-and-restrictions) |
| `RUNTIME_UNAVAILABLE` | [see above](#common-refusal-guidance) |
| `SERVICE_NOT_DECLARED` | rerun with --service set to one of the declared services |
| `SESSION_SERVICES_UNHEALTHY` | fix the cause its logs show (./node_modules/@b00dea/cockpit/bin/cockpit.mjs logs --config <your cockpit.toml> --service <service>), then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs restart --config <your cockpit.toml> --service <service> |
| `SETUP_CLONE_FAILED` | check that this machine can reach the remote (git ls-remote <remote>) and that the sibling remote in cockpit.toml is right, or clone it into the named directory yourself; then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs setup --config <your cockpit.toml> again |
| `SETUP_ENVIRONMENT_KEYS_ADDED` | a person fills in any added key whose template value is empty or a placeholder; a running stack reads the file only after down and up |
| `SETUP_INSTRUCTION_FILES_OFFERED` | review the proposed change with a person, then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs setup --config <your cockpit.toml> --write-instruction-files |
| `SETUP_MANUAL_MISSING` | create the checkout, then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs setup --config <your cockpit.toml> again; [see above](#common-refusal-guidance) |
| `SETUP_REMOTE_MISMATCH` | [see above](#common-refusal-guidance) |
| `SETUP_REMOTE_UNRESOLVABLE` | make the remote path readable, or declare the remote as a URL or an absolute path to an existing repository, then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs setup --config <your cockpit.toml> again |
| `SIBLING_GUIDE_MISSING` | correct or remove the guide name in that sibling's guides list in cockpit.toml, then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml> |
| `SIBLING_INSTRUCTIONS_AGENTS_ONLY` | run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs setup --config <your cockpit.toml> to see the CLAUDE.md it proposes (one line, @AGENTS.md), then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs setup --config <your cockpit.toml> --write-instruction-files |
| `SIBLING_INSTRUCTIONS_CLAUDE_ONLY` | run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs setup --config <your cockpit.toml> to see the move it proposes (CLAUDE.md copied byte for byte to AGENTS.md, CLAUDE.md replaced by @AGENTS.md), then rerun it with --write-instruction-files; when CLAUDE.md imports other files with @, setup proposes nothing and a person moves the shared instructions into AGENTS.md by hand |
| `SIBLING_INSTRUCTIONS_MISSING` | a person writes AGENTS.md with what an agent must know to work in the repository, then runs ./node_modules/@b00dea/cockpit/bin/cockpit.mjs setup --config <your cockpit.toml> --write-instruction-files to add the CLAUDE.md that imports it |
| `SIBLING_INSTRUCTIONS_TOOL_ONLY` | a person moves the instructions every tool needs from those files into AGENTS.md, and keeps only settings specific to one tool where they are |
| `SIBLING_INSTRUCTIONS_UNLINKED` | a person merges the instructions every tool needs into AGENTS.md, then makes CLAUDE.md a line reading @AGENTS.md followed only by instructions that apply to Claude Code alone |
| `SKILL_FRONTMATTER_INVALID` | [see above](#sibling-projection-and-skills) |
| `SKILL_IDENTITY_INVALID` | [see above](#sibling-projection-and-skills) |
| `SKILL_INPUT_INVALID` | [see above](#sibling-projection-and-skills) |
| `SKILL_NAME_DUPLICATE` | [see above](#sibling-projection-and-skills) |
| `SKILL_PROCEDURE_MISSING` | [see above](#sibling-projection-and-skills) |
| `SKILL_RENDER_INVALID` | [see above](#sibling-projection-and-skills) |
| `SKILL_RENDER_INVENTORY_INVALID` | [see above](#sibling-projection-and-skills) |
| `SKILL_STANDING_COST_EXCEEDED` | [see above](#sibling-projection-and-skills) |
| `STACKS_ORPHANED` | [see above](#clear-cockpit-state) |
| `STATE_FORMAT_UNSUPPORTED` | [see above](#clear-cockpit-state) |
| `STATE_LOCKED` | [see above](#clear-cockpit-state) |
| `STATE_LOCK_RECLAIMED` | run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs doctor --config <your cockpit.toml> to check the stack; [see above](#clear-cockpit-state) |
| `STATE_RECORD_MALFORMED` | [see above](#clear-cockpit-state) |
| `STATE_ROOT_UNAVAILABLE` | [see above](#clear-cockpit-state) |
| `SURFACE_ADOPTION_REFUSED` | [see above](#merge-ownership-and-generation) |
| `SURFACE_ARTIFACT_INVALID` | [see above](#merge-ownership-and-generation) |
| `SURFACE_BOUNDS` | [see above](#merge-ownership-and-generation) |
| `SURFACE_CLEANUP_FAILED` | [see above](#merge-ownership-and-generation) |
| `SURFACE_FEATURE_COVERAGE` | [see above](#merge-ownership-and-generation) |
| `SURFACE_GENERATION_FAILED` | [see above](#merge-ownership-and-generation) |
| `SURFACE_GENERATOR_TRUST_WARNING` | [see above](#merge-ownership-and-generation) |
| `SURFACE_INPUT_INVALID` | [see above](#merge-ownership-and-generation) |
| `SURFACE_KIND_AMBIGUOUS` | [see above](#merge-ownership-and-generation) |
| `SURFACE_NAME_DUPLICATE` | [see above](#merge-ownership-and-generation) |
| `SURFACE_NODE_UNAVAILABLE` | [see above](#merge-ownership-and-generation) |
| `SURFACE_OUTPUT_COVERAGE` | [see above](#merge-ownership-and-generation) |
| `SURFACE_OVERRIDE_INSPECTION_INVALID` | [see above](#override-inspection) |
| `SURFACE_OVERRIDE_INSPECTION_PATH_MISMATCH` | [see above](#override-inspection) |
| `SURFACE_OVERRIDE_INSPECTION_REFUSED` | [see above](#override-inspection) |
| `SURFACE_OVERRIDE_INSPECTION_UNAVAILABLE` | [see above](#override-inspection) |
| `SURFACE_OVERRIDE_INVALID` | [see above](#merge-ownership-and-generation) |
| `SURFACE_OWNERSHIP_INVALID` | [see above](#common-refusal-guidance) |
| `SURFACE_PACKAGE_UNAVAILABLE` | [see above](#merge-ownership-and-generation) |
| `SURFACE_PATH_CONFLICT` | [see above](#merge-ownership-and-generation) |
| `SURFACE_RULE_SCOPE_UNSUPPORTED` | correct the rule frontmatter: `paths` takes path patterns and `when` one line saying before what work to read it; or remove both to load the rule in every session; then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml> |
| `SURFACE_SCRATCH_UNAVAILABLE` | [see above](#merge-ownership-and-generation) |
| `SURFACE_SOURCE_UNAVAILABLE` | [see above](#common-refusal-guidance) |
| `SURFACE_STAGE_VARIANCE` | [see above](#merge-ownership-and-generation) |
| `SURFACE_STAGING_FAILED` | [see above](#merge-ownership-and-generation) |
| `SURFACE_STATE_CONFLICT` | [see above](#common-refusal-guidance) |
| `SURFACE_WORKER_NONZERO` | [see above](#merge-ownership-and-generation) |
| `SURFACE_WORKER_OUTPUT` | [see above](#merge-ownership-and-generation) |
| `SURFACE_WORKER_SIGNAL` | [see above](#merge-ownership-and-generation) |
| `SURFACE_WORKER_STDERR` | [see above](#merge-ownership-and-generation) |
| `SURFACE_WORKER_TIMEOUT` | [see above](#merge-ownership-and-generation) |
| `TESTING_GATE_UNDECLARED` | declare the product test commands as [testing] stages with a targeted and a full gate in cockpit.toml, then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml> |
| `TEST_GATE_UNSATISFIED` | the message gives the verdict and its reasons. FAIL: a check a stage ran failed, so fix the product. DEGRADED: start the stack with ./node_modules/@b00dea/cockpit/bin/cockpit.mjs up --config <your cockpit.toml> for a stage that needs it, make a stage command that could not start runnable from the cockpit root, raise testing.stages[].timeout_seconds for a stage that timed out, or declare testing.stages[].select.<kind> for a --select a stage lacks. VOID: stop changing the checkouts and run the gate again. PARTIAL: only the complete gate can PASS, so run it without --select |
| `UPGRADE_ALREADY_CURRENT` | nothing to upgrade; to move to another version name it: ./node_modules/@b00dea/cockpit/bin/cockpit.mjs upgrade --config <your cockpit.toml> <version> |
| `UPGRADE_COMMIT_FAILED` | review the files the message names, then commit exactly the files the upgrade changed by path, as the next steps say |
| `UPGRADE_COMMIT_REFUSED` | unstage what the upgrade does not write, by path, or run it where Git reads the cockpit root, then run the upgrade again; or drop --commit and commit the files its next steps name |
| `UPGRADE_INSTALL_FAILED` | fix what the package manager reported (is the version published?), then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs upgrade --config <your cockpit.toml> <version> |
| `UPGRADE_LATEST_FILTERED` | name the latest version the message gives (or look it up on the registry) instead of asking the package manager: ./node_modules/@b00dea/cockpit/bin/cockpit.mjs upgrade <version> --config <your cockpit.toml> |
| `UPGRADE_PACKAGE_MANAGER_UNKNOWN` | keep exactly one of package-lock.json, pnpm-lock.yaml or yarn.lock at the cockpit root and put its package manager (npm, pnpm or yarn) on PATH, then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs upgrade --config <your cockpit.toml> |
| `UPGRADE_PERSON_REQUIRED` | in a terminal outside the agent, run `cd <the cockpit root> && npx --no cockpit approve` |
| `UPGRADE_REGISTRY_UNREACHABLE` | check the network, the registry login and that npm is on PATH, or name the version: ./node_modules/@b00dea/cockpit/bin/cockpit.mjs upgrade --config <your cockpit.toml> <version> |
| `UPGRADE_SYNC_FAILED` | act on what sync reported above, then run `cd <the cockpit root> && ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml>` in a terminal outside the agent, which asks about a change that widens what agents may do |
| `WORK_CHECK_FAILED` | read result.results: fix the product for a check that failed, make one that did not run runnable from the cockpit root, then rerun ./node_modules/@b00dea/cockpit/bin/cockpit.mjs work check --config <your cockpit.toml> --work-order <id> |
| `WORK_GRADE_INTERRUPTED` | a cockpit or machine error ended the grade before it judged the product, so no attempt was spent. The message names that error's code and its own fix; follow it, then rerun ./node_modules/@b00dea/cockpit/bin/cockpit.mjs work grade --config <your cockpit.toml> --work-order <id>, or grade --criteria <file> for a grade without an order, and report it if the same error returns |
| `WORK_PERSON_REQUIRED` | this needs a person: they run `cd <the cockpit root> && npx --no cockpit approve` in a terminal outside the agent, which shows the step and asks them; never answer it for them |
| `WORK_VERIFY_FAILED` | for an order changed since acceptance, run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs work accept --config <your cockpit.toml> --work-order <id> or revert the change; for a done order without a passing grade, regrade it with work grade; for a decision record that is missing or no longer cites its order, restore it from git or put back its "Work order: <id>" line |
<!-- cockpit:diagnostic-index:end -->
