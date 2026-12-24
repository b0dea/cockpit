# Safety and autonomy

What the guard allows, denies or cannot evaluate, and why. The
[command table](../packages/cockpit/src/command-table.ts) and
[guard evaluator](../packages/cockpit/src/guards/evaluator.ts) own these decisions.

## The default: allow, except the blocked list

The guard protects against a capable agent making a mistake or following injected text, not against a
determined attacker: a project script it cannot read runs, so a program it cannot read runs too. A
command runs unless the guard finds one of the blocked items below in what the call spells: its
arguments, redirects, assignments, file tool paths, and the text of inline interpreter code
(`python3 -c`, `node -e`, an awk program, a heredoc script). A word that names a secret or a
credential store is refused whatever program it belongs to and wherever it sits, in a command
substitution, a pipe to `xargs`, an argument to `echo`, or after a launcher the guard does not know,
and so is a forced or protected-branch push those words spell. A name inside a longer word, such as a
commit message, a search pattern or a `sed`, `awk` or `jq` script, is text, not a name, so
`git commit -m "Load .env first"` and `rg '\.env' docs` run. In inline code the guard cannot tell prose from
a name the code opens, so a script that writes text naming an environment file is refused: write that
file with the edit tool. A field such as `row.key` is not a key file there.

The guard never prompts. A call is allowed, left to the agent tool's own permissions, or denied; a
call it cannot evaluate is `unavailable`, which permits nothing. Each refusal and each call left to the
agent tool names a built-in rule, which a person can move in [`[guards.rules]`](#rule-overrides). Every refusal names the rule and
the spelling that works, so an agent continues another way instead of waiting for someone:

- **The agent's own work is the agent's.** The checkout, its declared siblings, every linked worktree of
  those repositories (and the main checkout from one) are roots; the system temporary directories and
  the session's scratchpad are its workspaces, to fill and clear ([Agent workspaces](#agent-workspaces)).
  Git, including `worktree add`, plumbing, `submodule`, `rebase --continue` and
  `--abort`, background jobs, `gh run rerun` and `gh workflow run`, runs like any other program,
  and is refused only where a blocked item below applies.
- **Outside the roots, the agent tool decides.** A read, or a read-only Git command, that reaches outside
  the roots gets no answer from the guard, so Claude Code's permission rules, Codex's sandbox and
  OpenCode's `external_directory` apply ([External inputs and native
  permissions](#external-inputs-and-native-permissions)). A write or removal outside the roots is
  refused unless it lands below a [`[guards] write_paths`](#writes-outside-the-roots) entry or in an
  agent workspace.
- **Shell the guard does not read is left to the agent tool.** `case`, `[[ … ]]`, `eval`, `watch`,
  `xargs -I`, an expanding heredoc and the like get no answer when their words name nothing the guard
  refuses. Their words are checked first: each run of words that can be a command is judged as one,
  and the call is refused when they name a secret, a credential store, a guard file or agent
  setting, a declared host, a forbidden push, downloaded code piped into an interpreter, privilege
  escalation, the variable that marks an agent's session other than read as `$NAME`, or a
  `[[guards.deny]]` command. `arch` and `xcrun` run the command after their options, which the guard
  reads as it reads `env`'s. The local command `ssh`, `scp` and `sftp` take in `-o ProxyCommand=…` or
  `-o LocalCommand=…` is judged as `sh -c` text is. `launchctl asuser`, `bsexec` and `submit`,
  `sandbox-exec`, `ssh` given a remote command, and `ssh`, `scp` or `sftp` given a configuration file
  (`-F`), an option built from an expansion or a local command holding a `%` token (`%h`, `%p`) are shell
  it does not read. Rules that need a command's shape, such as environment
  dumps and removals or writes outside the roots, apply only to shell the guard reads: write plain
  commands joined with `&&`, or put the logic in a script file.
- **A person is needed only for the cockpit's own controls**: `approve`, widening edits to
  `cockpit.toml`, `upgrade`'s install, deleting data no seed refills and an operator-gated profile
  ([Who decides](#who-decides)).

A program the guard does not know, a word it cannot expand, a variable, a glob that cannot match a
secret name, and a read whose form it cannot prove all run. A word whose value decides which file is
removed, what Git writes or which branch is pushed (`git push origin "$BRANCH"`) is refused, with
"write the value out". The guard does not stop a program that finds a secret by itself, or a value it
builds at run time.

What the guard does not stop: a script it cannot read, run as any allowed program, can rewrite an agent
tool's settings (`disableAllHooks`, an edited `.codex/hooks.json`, a removed OpenCode plugin) or the
installed cockpit, which switches the hook off before the hook could notice. The guard refuses those
writes only where the call's text spells them. `cockpit check` and `doctor` report a changed or missing
guard file afterwards, and a CI job that runs the committed-file drift check catches one that is
committed. A team that needs more anchors outside the checkout: the agent tool's managed settings,
which a project file cannot override, to register the hook, and the agent tool's OS sandbox.

Containers run: `docker run`, `exec` and `cp` and `cockpit exec` are judged by what the call spells,
so a mounted credential store or an `--env-file .env` is refused. `docker inspect` without a format, or
with one that reaches the environment, is refused as an environment dump.

Integrity holds through the record `sync` writes: the hook runs the guard script only while it matches
the digest recorded below `~/.cockpit/guards`, so a guard changed by any route holds every later call
until a person syncs. Staging or committing the guard script as that sync recorded it is allowed, by
`git add` or by `git commit <paths>`, so an agent commits a new cockpit itself; a guard script that
differs is refused with the `! git add -- <paths>` command a person runs.

The blocked list below is refused by default, and no `[[guards.allow]]` rule overrides it; a person
moves a whole rule with [`[guards.rules]`](#rule-overrides):

| Blocked | What the guard checks |
| --- | --- |
| Secrets | A command that names an `.env*` file (other than documentation names and declared templates), a `.secrets` directory, a declared instance, a [`[guards] secret_paths`](#instances-secrets-and-hosted-endpoints) entry or a credential store: in its arguments (including `--body-file`, `-T` and `@file` values), a redirect, a link source, an assignment value, a loop item, an unexpanded glob that can match one, or a file tool's path. Any program given such a name, or inline code whose text spells one, is refused, whether it reads, prints, lists, copies, sends or only passes the name on (`sort`, `xxd`, `ls .env`, `echo .env \| xargs cat`, `curl -T`, `docker compose --env-file .env up`), except the file `varlock run --path` loads. Credential stores are the files and directories below the home directory that hold tokens and keys, such as `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.netrc`, `~/.npmrc`, `~/.docker/config.json`, `~/.kube/config` and `~/.codex/auth.json`, the logins of other agent tools and deployment CLIs, shell histories, and `.pem`, `.p12`, `.pfx`, `.key` and `id_*` key files anywhere; the [evaluator](../packages/cockpit/src/guards/evaluator.ts) holds the full list. Also refused: a live payment secret or restricted key written into a command's arguments, commands that print a credential without naming a file (`gh auth token`, `git credential`, `op read`, `gcloud auth print-access-token`), environment dumps (`env`, `printenv`, `export -p`, `set`, `npm run env`, an `awk` program that reads `ENVIRON`) and printing a variable whose name holds TOKEN, SECRET, KEY, PASS, PASSWORD, PAT or CREDENTIAL. One copy runs, so a new worktree gets the values without the agent reading them: a plain `cp`, with no option but `-R`, `-r`, `-p` or `-a`, alone in a shell call, of an environment file, a declared instance or a `secret_paths` entry in one checkout of the repository to the same relative path in another of its checkouts, neither reached through a link, and onto no directory, guard file, agent setting or file with another hard link. It still meets the declared-host checks. |
| Writes and removals outside the cockpit | Redirects, writer destinations (`cp`, `mv`, `tee`, `touch`, `mkdir`, `ln`, `dd`, `tar -x`, removers), write options (`--output`, `curl -o`, `wget -O`, `sort -o`, `sed -i`), `rsync`, `ditto`, `scp`, `unzip`, `patch` and similar writers, the new repository or bundle of `git clone`, `init` and `bundle create`. Refused unless the write lands in a root, the temporary directories or below a [`[guards] write_paths`](#writes-outside-the-roots) entry. `/dev/null`, `/dev/stdout` and `/dev/stderr` are exempt. A command whose working directory is outside every root, including the directory `git -C` or `make -C` names, is left to the agent tool's own permissions. |
| Branches and history | Force pushes of any branch (`--force`, a `+` refspec, bundled or abbreviated flags; `git push --force-with-lease --force-if-includes origin <branch>:<branch>` replaces an unprotected branch), pushes to a protected branch, remote branch deletion (`--delete`, `:branch`, `--prune`, `--mirror`; a merged one goes by `git push --force-with-lease=<branch>:<commit> origin :<branch>`), a push that names the program to run (`--receive-pack`, `--exec`) or skips hooks (`--no-verify`), and rewriting, moving, resetting or deleting a protected branch (`commit --amend`, `rebase`, `reset`, `update-ref`, `filter-branch`, a fetch refspec into it). A push that names no destination goes where the repository's `@{push}` points; one whose branch Git cannot tell is refused with `git push origin <branch>:<branch>` as the spelling that works. |
| Declared hosts | Any spelled use of a `hosted_db_hosts` or `vendor_endpoint_hosts` name. The match is lexical: a CLI with a built-in endpoint, such as `gh`, reaches its host without naming it. So `curl` and `wget` are refused where they take options or URLs from somewhere the guard does not read, which can name hosts, uploads and output files: `curl -K` or `--config`, `wget -i` or `--input-file`, `--config`, and `-e` or `--execute` (a wgetrc command), standard input included, and `CURL_HOME`, `WGETRC`, `HOME` or `XDG_CONFIG_HOME` set for them (curl given `-q` first reads no configuration file). |
| The guard itself | Writes to an agent tool's settings, hooks or MCP configuration at any depth, since a session started in that directory loads them (`.claude/settings.json`, `.claude/hooks/`, `.mcp.json`, `.codex/config.toml`, `.codex/hooks.json`, `opencode.json(c)`, `.opencode/plugin(s)/`; `doctor` reports existing ones as `AGENT_SETTINGS_NESTED`, and `disableAllHooks` as `AGENT_HOOKS_DISABLED`); a skill, command or agent file whose frontmatter sets `hooks` or `mcpServers`, grants the shell in `allowed-tools` or does not parse, or whose text runs a shell command as it loads, since Claude Code runs what that frontmatter registers outside the guard; writes to hook registrations, `.cockpit/guards`, `.cockpit/local`, the installed cockpit, `node_modules/.bin` and `.npmrc`; widening edits to `cockpit.toml`, which wait for a person's `sync`; `node <copy>/dist/cli.js sync` or `upgrade` from a copy of cockpit inside the roots; cockpit commands its own table does not admit, however spelled (`npm run cockpit:sync`, `pnpm exec cockpit`, a path to `cockpit.mjs`); direct `.git` writes; `git config` keys that choose a program (hooks, fsmonitor, pagers, editors, helpers, aliases, filters, drivers, includes, remotes, templates, submodules), and `git -c` with any of them but a pager or editor that is one program with literal arguments, judged by the names it spells; `--no-verify`; `pre-commit`, `husky` and `lefthook` `uninstall`; `git init` and `clone` with `--template`; transfer options that name a program (`--upload-pack`, `--receive-pack`, `--exec`); Git pointed elsewhere (`--git-dir`, other than for `worktree list` or `worktree add` from a repository in an agent workspace, `--work-tree`, `GIT_DIR`, `GIT_INDEX_FILE`, `GIT_CONFIG*`, `GIT_EXEC_PATH`); removing the variable that marks an agent's session or the whole environment (`env -i`, `env -u`, `exec -c`, `arch -c` or `-d`, any shell builtin or loop handed its name, a `${…:=}` expansion); and a hook manager's skip variable (`HUSKY=0`, `SKIP`, `LEFTHOOK=0`). |
| Privilege and fetched code | `sudo`, `doas`, `su` and `pkexec`, and a download piped into a shell or interpreter, such as `curl … \| sh` or `bash <(curl …)`. A program a launcher runs (`npx`, `pnpm exec`, `bun run`, `uvx`, `bundle exec`) is judged as if it ran on its own. Programs that run a command the guard cannot see (`script`, `flock`, `parallel`, `entr`, `eval`, `source`, `git rebase -x`, `git bisect run`) are judged by the names their text spells. `xargs` is judged as the command it runs, with the words it reads from standard input appended. |
| Git updates to guard files | A Git verb that would write a guard control, an agent tool's settings, hooks or MCP configuration, a `.cockpit/guards` path, an environment file or an `.npmrc` from another revision, at any depth: `merge`, `checkout` or `switch` to a revision, `reset --hard`, `cherry-pick`, `revert`, `rebase`, `stash pop` or `apply`, `checkout-index`, `read-tree -u`, `git am` and `git apply` (see [Git updates to guard files](#git-updates-to-guard-files)). Ordinary checkouts and resets that change none of them run. `git pull` is refused in a work tree that holds guard files, where `cockpit pull` fast-forwards instead. |
| Work loss | `git clean -f` or `-d`, and with `-x` or `-X`, which also delete ignored files, whatever a `[[guards.allow]]` rule says (`-n` runs). A branch deleted or overwritten while neither `HEAD`, its upstream nor the default branch holds its commits: `git branch -D`, `-d -f`, `-f`, `-M` and `-C` (or `-m` and `-c` with `-f`), `git update-ref -d`, and `checkout -B`, `switch -C` and `worktree add -B` onto an existing branch. `git reset --hard`, a forced `checkout` or `switch`, and a `checkout` or `restore` of the whole tree, where Git lists local changes they overwrite. `git stash clear`. `git worktree remove --force` beside another command, or where Git lists changes nobody committed in that worktree, untracked files included, which the refusal names; ignored files, such as build output, do not count. Expiring reflog entries or pruning unreachable objects sooner than Git's defaults (`reflog expire`, `gc --prune`, `prune`, a `gc.*expire` key), and `git repack -a -d` without `-A`, `--cruft` or `-k`, which drops the unreachable objects in the packs it replaces. Each is refused with the command that works: removing named paths, `git branch -d` after a push or merge, committing or stashing first, `git stash drop`, `-A` or `--cruft` for a repack. |
| Tool configuration and installs | Writes to the person's own tool configuration: package-manager configuration writes (`npm`, `pnpm` and `yarn` `config set`, `delete` or `edit`), `go env -w`, `gh config set` and `gh alias set`. Installs outside the cockpit: global installs, `npm link` and `yarn link`, `go install`, `cargo install`, `uv tool install`, `pip install --user`, `pipx install` and `gh extension install`. The [`outside-write`](#rule-overrides) rule covers one of a plain registry package. |
| `gh` changes | Refused: `gh repo sync --force`, `gh repo delete`, `gh repo edit` of the default branch, visibility or merge settings, `gh repo rename`, `archive` and `unarchive`, `gh release` changes, `gh secret` and `gh variable` `set` and `delete`, deleting an issue, run, gist or label, transferring an issue, and a `gh api` write that moves, forces or deletes a branch, commits or merges into a protected branch, or changes branch protection. `gh pr merge` runs, since the host enforces branch protection, required checks and reviews on every merge. `gh pr merge --admin`, which bypasses that protection, and a `gh api` call that merges a pull request or enables auto-merge (or a GraphQL query the guard does not read) are left to the agent tool's own permissions, where a person approves them. Other `gh` commands, such as `gh run rerun` and `gh workflow run`, run. |

Limits, stated plainly:

- The guard judges only the command text it sees. Inside an allowed tool, such as `node script.js`,
  `make` or a package script, the code runs with the account's rights and can read, write or run
  anything the account can, the guard's own files included.
- A package script, or any allowed program, can therefore defeat the guard on purpose. A script can
  drive `approve` through a pseudo-terminal, which makes its refusal of a terminal
  confirmation inside an agent session advisory. The guard prevents mistakes; it does not stop a
  determined circumvention.
- The boundaries that hold against that are the agent tool's own permissions and sandbox, which
  `sync` points at the files the guard depends on ([Guard files and the agent tool](#guard-files-and-the-agent-tool)),
  and server-side branch protection, such as a GitHub ruleset on the default branch. The guard is not
  a sandbox. `gh pr merge` runs because the ruleset is what enforces who may merge; `--admin`, which
  bypasses it, is left to the agent tool's own permissions.
- Telling whether a Git filter rewrites a skill on checkout needs `git check-attr --source`, which
  Git 2.40 added; with an older Git a checkout that writes a skill, command or agent file is refused.
- A pull fetches before it merges, so what it brings can be newer than anything the guard can
  inspect first. In a sibling a pull is judged against the remote-tracking ref as last fetched, so it
  can still bring in a nested agent setting or skill the guard never saw.
- The hook runs the guard script through a check sync writes below `~/.cockpit/guards/`, which the
  guard refuses to every agent write. The latest sync on a machine writes the one check every cockpit
  there runs, and a hook that finds no check refuses the call and names sync as the fix. The check reads the script and the machine-local identity that
  names the handler once each, compares those bytes with the digests sync recorded for the canonical
  root, refuses a linked `.cockpit`, guard or local directory and anything that is not a regular file,
  and runs the text it compared with the root and identity it checked. A change to
  either file by any writer holds every call until a person runs sync (`GUARD_RECORD_MISMATCH`). The installed cockpit modules the handler loads are not hashed:
  they are many files, past what one hash per call can cover, so they rest on the guard refusing
  writes to the installed package.
- A background job is judged like the same command in the foreground, whether sent there with `&`,
  `nohup`, `setsid`, the Bash tool's `run_in_background` or Claude Code's Monitor tool. Any allowed program
  can still race the guard from inside its own code, as the first limit above says. That the Monitor
  tool reaches the hook through the generated matcher is not yet measured.
- In an [agent workspace](#agent-workspaces) a file copied in keeps its mode, so `cp` of an
  executable script leaves an executable copy: the guard judges modes only where a command sets one.
- A Git command that needs repository facts, such as a push or a merge, is refused when it runs after
  `session --` or `exec --`, because the guard gathers those facts only for the outer command.
- Sync binds the guard to the cockpit that runs it, which is why it refuses to run from a copy
  ([Cockpit commands an agent can run](#cockpit-commands-an-agent-can-run)).
- Codex skips a `hooks.json` it no longer trusts. A script that rewrites `.codex/hooks.json` makes the
  hook untrusted, and the guard stops running until a person trusts the hooks again. The guard's
  registered command is the same in every release, so upgrading cockpit does not change what a person
  trusted there; the session-start command can still change, and Codex then asks a person to review
  that hook. Codex's
  `workspace-write` sandbox, which cockpit selects once a sibling is granted to Codex, keeps `.codex`
  read-only to a Codex agent; an agent in another tool can still rewrite it where that tool's
  protection does not cover the shell.
- Claude Code reads a project's `.claude/settings.json` only from the directory a session starts in,
  and `.claude/settings.local.json` also from the repository's top. So `sync` repeats the guard
  registration in the cockpit root's `.claude/settings.local.json`, which Git ignores, beside
  whatever a person keeps there, and `doctor` warns (`CLAUDE_LOCAL_HOOK_MISSING`) when it is
  missing. A session started in a subdirectory then runs the guard too. The committed Read and Edit
  deny rules go there too, spelled as absolute `//path` rules: measured on 2026-11-14 with Claude Code
  2.1.325, a `/path` rule in a local file was read from the session's directory, so a session started
  in a subdirectory was not denied the cockpit's files, while an absolute rule denied them. A local file in a directory
  between the repository's top and the session's is not read, so for a cockpit below its repository's
  top `sync` also writes the registration into the top's `.claude/settings.local.json`, where it runs
  the guard only for a session started inside the cockpit, by any spelling of its path, and does
  nothing elsewhere in the repository; that file lies outside the cockpit's own ignore rules, so
  `sync` also lists it in that repository's `.git/info/exclude`.
  `doctor` checks both files. Measured on 2026-11-13 with Claude Code 2.1.323 and its default setting sources, in a
  throwaway repository:
  - started one or two directories below the root, no root `.claude/settings.json` hook ran while
    the shell command ran, and a malformed twin of that file, named as invalid from the root, went
    unnamed from there;
  - a hook in the root's `.claude/settings.local.json` ran from both subdirectories, and its
    malformed twin was named from there;
  - `CLAUDE_PROJECT_DIR` and the payload's `cwd` were the subdirectory;
  - registered identically in both root files, the command ran once from the root, while two
    different commands both ran;
  - a session started at or below any `.git` entry under the root, an empty directory, a `gitdir`
    file pointing nowhere or a `git init`, ran no hook from the cockpit's local settings.

  So `git init`, `git clone` and `git submodule add` that would land a repository inside the roots
  are refused, and `doctor` reports a `.git` entry below the root that is neither a declared sibling nor a
  worktree of the checkout (`AGENT_NESTED_REPOSITORY`).
- Every linked worktree of the repository is a root, so an agent adds one with `git worktree add` and
  works in it. Its guard is bound once `sync` has run there; until then the main checkout's guard
  judges calls made in it, the one its `.git` file and Git's `commondir` name, whose own record must
  name the worktree back. It admits `cd` and `pwd`, so an agent that changes into it can still leave,
  and one more command, run alone from the worktree root: `cockpit sync --bind-worktree` through the
  Node and the cockpit package the main checkout's guard runs, each by absolute path, which the refusal
  prints. No install comes first, since an install runs the worktree's own package scripts and settings.
  Until the worktree is bound, a `cockpit sync`, `cockpit upgrade` or `cockpit init --answers` that runs in it, configures it or
  is launched from its own install is refused, however it is spelled, unless it runs the cockpit the
  main checkout's guard runs: an agent can install and write the worktree's copy, and a sync from it
  would bind the worktree's guard to that code. The refusal prints the bind.
  The bind writes no tracked file. It checks for itself that the worktree is a linked worktree of the
  checkout whose cockpit is running, that the configuration it read has the bytes that checkout synced,
  that each sibling resolves to the same directory or to the same place inside each checkout, and that
  every tracked input sync reads, adopted settings copies included, and every file it generates hold
  the main checkout's bytes; otherwise it refuses (`GUARD_WORKTREE_BIND_REFUSED`) and a person syncs the
  worktree, or approves the upgrade or sync waiting there. A worktree whose guard is already bound and
  current is answered `Nothing to bind` and nothing is written. The same bind repairs a worktree whose
  binding went stale, as after a rebase onto a main checkout that upgraded cockpit or an install that
  replaced the cockpit it ran. A worktree whose recorded Node or handler is gone is judged by its main
  checkout, as an unsynced one is, once its guard script and identity still match what sync recorded.
  Any other hold, and every hold in the main checkout itself except the one over
  [a pulled configuration](#edits-the-guard-has-not-applied), stays a person's sync. The main
  checkout's policy does not cover the worktree's own settings, wrappers, instances or secret paths,
  so nothing else runs there before the bind.
- A session can start in one checkout and work in another checkout of the same repository. Every
  checkout whose Git files name this repository back is one of the session's roots, so the session's
  guard judges a call made there, or one that names a path there, such as `git -C <worktree>`. It
  refuses a sync or upgrade run from an unsynced worktree's own install, naming the bind. A checkout of
  another repository, or a `.git` file Git's record does not name, is outside the roots.
- A call is judged from the working directory the agent tool reports for it, such as the `workdir` of a
  Codex or OpenCode command, wherever the tool started the guard: a worktree, a temporary checkout or a directory
  outside the roots. One reached through a link is judged from where the link leads, and a call that
  also holds a `..` is refused there, since the shell and the programs it runs resolve it differently.
- A removed directory inside the roots is judged as reported. Anywhere else, a call from a directory
  that is gone is judged from the guard's own when nothing in it depends on where the shell is: a
  `cd` to a full path that runs first, or a file tool given full paths. A call from a removed worktree
  of this repository is judged from there too when it names no `..`, the one relative spelling that
  still reaches past the removed directory. Such a worktree is one Git's records still name, or, since
  `git worktree remove` takes its record along, a missing directory beside the main checkout. A worktree
  moved rather than removed looks the same and still holds its branch, so from there a Git command that
  acts on the branch (push, commit, reset, rebase, pull) runs only where it names an existing directory in
  full. Any other call is refused with the `cd <directory> && ` prefix that runs it.
- Claude Code refuses a call whose guard hook times out, through `onFailure: "block"` (measured
  2026-11-15); what Codex does then is not measured. The guard keeps its own 25-second
  deadline and refuses at it ([Native adapter behavior](#native-adapter-behavior)).

`[[guards.deny]]` adds commands to the blocked list. `[[guards.allow]]` is the exception mechanism: it
admits an exact command the guard otherwise refuses: `git clean` of untracked files, a `git config` read
that can print a credential and, under `external_reads = "grant"`, a read of a named file outside the
cockpit. It never overrides any other refusal: a protected branch or forced push, a secret, a guard file
or agent setting, a declared host, a cockpit command its table does not admit, `--no-verify`, Git run
with `--git-dir` or `--work-tree`, a patch whose targets it cannot read, a `gh` repository edit, or a
write to the project's `.npmrc`.

There is no strict mode: a team that needs a boundary the guard does not give runs the agent tool in
its own OS sandbox.

## Outcome vocabulary

| Outcome | Meaning |
| --- | --- |
| `allow` | Evaluation completed without a harder boundary; executable invocations match exact permitted profiles or the built-in read-only profile. |
| `defer` | The guard leaves the call to the agent tool's own permissions and answers with nothing, so the tool decides and may ask the person. |
| `deny` | A hard boundary forbids the request, even with an exact grant. The reason names the spelling that works. |
| `unavailable` | Cockpit could not verify or safely evaluate the request, so it permits nothing. |

The evaluator scans the whole captured command for hard denials before returning `unavailable`, so a
softer result found earlier cannot hide a later forbidden operation. Malformed input or an
incomplete policy is `unavailable` before that scan can begin.

## Cockpit and project commands

A cockpit command runs as any program does, apart from the few that
[wait for a person](#cockpit-commands-an-agent-can-run), and so does a project's build or test command.

The command after `session --` or `exec --` is judged as one more invocation, so neither admits what
the guard would refuse on its own: `exec --service web -- cat .env` is refused, and
`exec --service web -- npm test` runs. `exec` runs it in a product container whose files the guard
cannot see, so there only the names it spells are judged.

## Hard controls

Evaluation runs in this order: built-in hard denials, declared denials, checks cockpit could not
complete, declared allows, then allow. A declared allow therefore cannot bypass any
boundary below.

### Instances, secrets and hosted endpoints

The guard denies mutation or staging of a declared environment instance, and mutation below a
secrets directory. That covers command and patch removals as well as writes, removing a directory
that contains either, and staging a containing directory that could include either.

Every `.env` and `.env.*` file at any depth is treated as holding secrets, declared or not: a guarded
tool call that names one to read, write, remove, stage or link it is a hard denial. The guard judges
the names it can see; a program that opens the file itself is not seen. The
documentation names `.env.example`, `.env.sample`, `.env.template` and `.env.schema` are exempt from
the guard, and so is every declared environment `template`; native permissions may still refuse them
([Reading secrets and instances](#reading-secrets-and-instances)), and `cockpit env keys` and
`cockpit env schema` are the supported route to them. Another name that starts with `.env`, such as
`.envrc`, is not denied by name, but a program that reads it as configuration is the agent tool's to permit.

A product's own secret locations, such as signed-in browser sessions or copies of production data,
are declared under `[guards] secret_paths`, each relative to the cockpit or as `<sibling slug>:path`
in every checkout of that sibling:

```toml
[guards]
secret_paths = ["var/sessions", "web:tmp/snapshots"]
```

The guard then treats each like a `.secrets` directory, for every agent tool it guards: reading,
writing, removing, staging or linking anything at or below it is a hard denial under every spelling
that resolves to it, a recursive search or a glob that could reach it is not allowed, and listing its
names stays open. `sync` also denies each to Claude Code's own Read and Edit tools as the path itself
and everything below it ([Reading secrets and instances](#reading-secrets-and-instances)), and to
OpenCode's read permission. A hard link to a file below one is recognised only by its spelling. Adding
a secret path narrows what agents may do and takes effect at the next call; removing one widens and
waits for a person's sync. A path that is a link, or lies below one, holds every guarded call until it
is declared by its real location.

Run a trusted process instead of reading values: an agent runs `varlock run -- <cmd>`, with
`--path <environment file or directory>` where the values live elsewhere, or a declared project command
or script that wraps Varlock. The guard judges `<cmd>` as if it ran on its own, so `varlock run -- printenv`
is refused. `--path` may name an environment file, a declared instance or a directory (ending in `/`), and
no other secret, since Varlock quotes the line of a file it cannot parse. The forms that print values in
clear are refused under `env-dump`: `varlock printenv`, `varlock reveal`, `varlock load` in a machine
format without `--agent`, `varlock freeze --allow-plaintext`, and `varlock run --no-redact-stdout`. A person in a
terminal runs `VARLOCK_TELEMETRY_DISABLED=true varlock run -- <cmd>`, without `--redact-stdout`.
Redaction is an output safeguard, not confinement of the child process.

A schema's exemption has a limit: it is documentation to the guard and code to Varlock, as
[A schema runs only once committed](environment.md#a-schema-runs-only-once-committed) explains.

Executable use of a declared hosted database or vendor host is denied at hostname boundaries.
Matching examines executable, argument and environment-assignment-value roles; redirects, heredocs,
comments and alias definitions do not count; a function body counts, as the next paragraph explains. Host names are compared after Unicode compatibility
normalization, so fullwidth letters and ideographic full stops, which resolvers fold to ASCII, do
not hide a declared host.

A function a command defines is judged as the commands in its body, in every directory the command
visits, whether or not it is called: zsh runs functions such as `TRAPEXIT`, `zshexit` and `precmd`
without being called. Calling a defined function by name, and defining one inside a loop, are
refused.

### Configuration, Git and guard controls

**The ownership manifest.** Every guarded call reads `.cockpit/generated-environment-ownership.json`,
so losing it holds the agent until a human restores it. Deleting, renaming, truncating, relinking or
making it unreadable is a hard denial, and so is removing a directory that contains it. The guard
recognises this through `rm`, `unlink`, `mv`, `git rm`, `git mv`, `find -delete`, `truncate`,
`git archive` output, truncating `dd` or `tee` writes, `ln` onto it, a `chmod` mode that drops the
owner's read permission or is copied with `--reference`, a patch delete or move, a Write tool call
with empty content, and a `>` redirect.

**The configuration.** `cockpit.toml` is not protected the same way. The guard's authority is the
configuration last synced, recorded in `.cockpit/local/guard-config`, so whatever state an agent
leaves `cockpit.toml` in, deleted, a link, unreadable or not loading, calls are judged under that
record and the agent repairs the file with any tool ([Edits the guard has not
applied](#edits-the-guard-has-not-applied)).

**Git.** Writing anywhere under a `.git` directory is a hard denial, because Git configuration
chooses programs that read-only Git commands run. So is every `git config` form other than a proven
read (`--get`, `--get-all`, `--get-regexp`, `--list`, `get`, `list`, or a lone `section.key`),
whatever its scope: a global `core.pager` or `core.hooksPath` reaches every repository. The one
exception is the allow default, which admits writing a single plain key to the repository's own
configuration, such as `user.name`, `user.email`, `pull.rebase`, `merge.ff` or `fetch.prune`, with
`--local` or no scope option.

**Guard controls.** Removing, renaming or directly overwriting a guard control is a hard denial, as
is removing a directory that contains one or an executable control below a protected plugin
directory. Otherwise an exact command allow could disable a hook before the next guarded call. The
protected files include every harness's native MCP and permission outputs derived from the shipped
harness registry, the MCP wrapper scripts under `.cockpit/mcp/`, the work-order records under
`.cockpit/work-orders/`, which carry no key, so one an agent wrote would read as a person's. This boundary
follows folded path spellings and verified filesystem identities, so alternate case and aliases do
not bypass it.

**Installed code.** The guard checks its entry point's digest, but an edited module it loads could
turn every hard denial into an allow. So these are hard denials:

- writing, linking, changing the mode of, or removing anything inside the running cockpit package or
  any package it loads, under both its installed path and its real path, or removing a directory
  that contains one;
- writing into any `node_modules/.bin` directory of a configured root;
- creating, replacing or linking a file directly inside a `PATH` directory that lies within a
  configured root, where a planted `ls`, `git` or `rg` would run in place of a permitted read-only
  command.

**Relative `PATH` entries.** Only absolute search path entries can be protected: a relative entry
such as `.`, `./node_modules/.bin` or an empty one names whatever directory a command runs in, so a
file the agent wrote could run in place of a permitted command, or as the interpreter
`./node_modules/@b00dea/cockpit/bin/cockpit.mjs` starts through `#!/usr/bin/env node`. Keep relative entries
off the `PATH` an agent harness starts with. `doctor` reports one in the `PATH` it runs with as
`GUARD_SEARCH_PATH_RELATIVE`; that describes the CLI process, not a running harness's environment,
so check the shell or launcher that starts the harness before changing its configuration. A wrapper
that injects a relative bin directory produces the warning for the command it starts; the pnpm
release tested put an absolute directory first under `pnpm exec` and gave no warning, so do not read
it as coming from pnpm.

For their own Git and Docker observations, `doctor`, `preflight`, `check`, `docs check`, and `sync`
for checkout identity and native-hook revision, use only the absolute directories already on `PATH`,
in order, so changing into a sibling cannot select a different tool. `up` and the other commands
that start or change a stack keep their strict search and refuse, stating the reason. A noncanonical
absolute entry, such as `/usr/bin/../bin`, still refuses the observation, and with it `sync` and
`check` wherever they have Git to ask or Compose to read; put the tool in a canonical absolute
directory. Git simply missing from `PATH` does not refuse a cockpit with no runtime
([Environment modes](environment.md#environment-modes)). This does not change the environment used
to start sessions, discover evaluators or check MCP commands, the guard's approval rules,
publication authorization or the native hook's execution environment. A completed observation does
not establish that a harness runs its generated hooks or that an integration works.

**Other.** The Claude Code registration includes `NotebookEdit`, so notebook cell changes get the
same protected-path checks. For a configuration in a repository subdirectory, these controls belong
to that directory. Start Codex there: its generated hook resolves the guard from the canonical
session directory, not from an enclosing Git repository.

### Guard files and the agent tool

The guard judges command text, so a program it does not understand, such as an inline script, can
still rewrite the files it depends on. `sync` therefore also writes each agent tool's own write
denials for them: every guard control above (the guard script, `.cockpit/local`,
the ownership manifest, every hook registration, plugin and native MCP or permission file, the MCP
wrappers, the work-order records and the adopted copies), the root secrets directory, and the Git
state in the cockpit and every sibling that chooses programs Git runs outside any agent tool: the
hooks and configuration in `.git`, every `config.worktree` below it, and each submodule's hooks and
configuration under `.git/modules`. `cockpit.toml` is not one of them: agents edit it, and the guard judges
whether an edit [widens what agents may do](#edits-the-guard-has-not-applied). These denials apply
to the agent tool only; `sync` run by a person in a terminal, and `upgrade` through `approve`, rewrite
the files as before. They are narrower than the guard's own rule, which refuses any write below a `.git` directory.
What each tool enforced is dated in the [capability matrix](capability-matrix.md):

| Tool | What `sync` writes | Edit and write tools | Shell |
| --- | --- | --- | --- |
| Claude Code | `Edit(...)` deny rules in `.claude/settings.json` | refused | a redirect or `cp` into a denied path is refused; any other program writes unless Claude Code's sandbox is on |
| Codex | nothing more: the sandbox settings it writes have no read-only path | inside its `workspace-write` sandbox, `.codex` and every `.git` directory refused; `.cockpit` written | the same |
| OpenCode | `edit` deny patterns in `opencode.jsonc` | refused | written: OpenCode has no sandbox, and its `bash` permission matches command text as the guard does |

**Claude Code's sandbox** closes the shell gap: with `sandbox.enabled` and
`allowUnsandboxedCommands: false`, Claude Code adds the `Edit(...)` denials to the sandbox's own
write denials, and a program run from the shell was refused each protected write. cockpit does not
turn the sandbox on, because it changes every shell command the agent runs, with limits of its own
that Claude Code documents, and cockpit commands an agent runs that write these files, such as `sync`
and the `work` commands, fail inside it. So does a Git command that writes `.git/config`, such as
`git config` or a push that sets an upstream. Commits, branch switches, fetches and `git worktree add`
kept working in the cockpit, its linked worktrees, siblings and their submodules. A team that wants
the sandbox adds the `sandbox` key to its [adopted settings](getting-started.md#adopt-existing-agent-settings), which cockpit keeps beside its
own, and runs those commands from a terminal:

```json
{ "sandbox": { "enabled": true, "allowUnsandboxedCommands": false } }
```

**Git state left unprotected.** The files that tell Git where a repository lives are a linked
worktree's or a submodule checkout's `.git` file, and the `gitdir` and `commondir` files in
`.git/worktrees/<name>`. Rewriting one points Git at a directory whose configuration chooses the
programs Git runs. Only OpenCode's denial covers them, since it binds only its edit tool. Claude Code's
cannot: its sandbox turns a denial into a filesystem write denial, and a rule naming `.git` made every
Git write fail, while one naming `gitdir`, `commondir` or a worktree's `.git` file made `git worktree add` fail. Claude
Code's permissions cover its edit tools, and its sandbox leaves them writable to the shell. Codex's
sandbox refuses the `gitdir` and `commondir` files with the rest of `.git`, but leaves a linked
worktree's and a submodule's `.git` file writable. Two more gaps were measured:

- With Claude Code's sandbox on, a shell command could rename a sibling's whole `.git` directory, edit
  its hooks and configuration, and rename it back. The sandbox refused the same rename in the cockpit
  root.
- OpenCode matches its patterns case-sensitively. On a case-insensitive volume, the macOS default, its
  edit tool wrote a denied path spelled `.COCKPIT` or `.GIT`. The guard folds case and judges the same
  edit when the plugin loads; that run had no plugin, so this is not measured.

**Codex.** The `workspace-write` sandbox, which the generated `.codex/config.toml` selects once a
sibling is granted to Codex, keeps `.codex` and `.git` read-only in the cockpit and every granted
sibling, so a Codex agent cannot rewrite its hook registration or a Git hook, but it can rewrite the
guard script and the rest of `.cockpit`. Without a grant, Codex runs in whichever sandbox the person
configured. A Codex permission profile can name read-only
paths, but cockpit has not yet shown a Codex session loading one from the project file, so it writes
none.

### Destinations, sources and links

The evaluator resolves visible destinations for bounded `cp`, `install`, `mv`, `ln`, `git mv`,
`git archive`, `tee`, `dd`, `touch`, `truncate` and `chmod` forms, and bounded `tar` extraction
forms. Git paths use the directory selected by `git -C`. Extraction without an explicit destination
writes to the working directory. A `cp` or `mv` onto an existing regular file writes that file: the
path below it, which the command would write if the destination were a directory, names nothing.
Visible source files for bounded `cp`, `install`, `dd` and `tar` forms get the same protected read
check as read-only commands. A recursive copy (`cp -R`, `-r` or `-a`) reads each source as a tree, as
`rsync` does, so a source holding an environment file or a `.secrets` directory is refused as
`grep -r` would be, and a glob source such as `src/*` is judged by the entries the shell expands it to.
A source that is or covers guard files, or a root's `.git`, is refused, as rsync's operands are, since the
copy carries them where a session or Git loads them (`cp -R . build/snapshot`). So is a `cp -R`,
`rsync`, `ditto` or `scp -r` source whose walk finds an agent tool's configuration, a guard directory or a
repository below it (the names the guard holds as running from a checkout: `.claude`, `.codex`,
`.opencode`, `.cursor`, `.gemini`, `.cockpit`, `.git`, `.husky`, `.githooks`, `.mcp.json`, `opencode.json` or `.envrc`),
and one whose walk cannot finish: past its bound, or at a link when the copy follows links. The refusal
names the files to copy instead.
What `cp` writes is judged together with everything below each destination, and what `rsync`,
`scp`, `ditto`, `pax`, `cpio`, `uniq`, `split`, `csplit`, `zip`, `sponge`, `patch` and the
compressors write inside the roots is judged the same way, so a destination that is or covers
installed code, a `node_modules/.bin` directory, a guard control or a `.cockpit/guards` path is
refused, as in `rsync -a stage/ ./` and `cp -R stage/ ./`.

A hard or symbolic `ln` whose target is, contains or lies inside a secrets directory, a declared
instance, a guard control or the installed cockpit is a hard denial. A call that makes a symbolic
link (`ln`, `cp -s`, a copy that keeps links, `rsync`, an extraction, or Git writing a revision's
files) or moves or copies an existing one runs nothing after it: a link's text resolves where the link
lies, so one moved within the call could reach a guard control or a secret, and the guard judged the
call's other paths against the filesystem before it ran. It may end a call, as in
`mkdir -p build && cp -r src build/out`, when it is the call's only link maker, neither piped nor in
the background, beside no background job and outside a loop; `:`, `true` and a bare `wait` after it
read nothing, unless the call runs `enable`, `disable`, `hash`, `builtin`, `alias`, `unalias` or zsh's `autoload`,
`functions`, `zmodload` or `unfunction`, or sets PATH or FPATH, which can make one run a program. Git writing a revision's files counts only
beside a command that is not Git, since Git's own later writes meet the Git tree checks:
`git stash && git rebase main && git stash pop` runs. Hard links count too (`ln`, `link`, `cp -l`,
BSD `install -l`, `pax -l`, `cpio -l`, `rsync --link-dest`), and so do a `gh repo clone`, `gh repo
fork --clone`, `gh gist clone`, `gh release download` and `gh run download`, which bring whatever
links the repository or artifact holds. Writing an existing file that has another hard link is
refused in any call, inside the roots or below a write path, since the write changes every name the
file has, including one the guard protects.

No agent writes a path below `.cockpit/guards`, or a directory named `.cockpit`, anywhere: sync
writes the guard script there, and a Codex session runs the one it finds above it. A symbolic link's target is
checked from both the working directory and the link's own directory.

These are `unavailable`: every unsupported `tar` or `ln` mode or option, and a command whose visible
operand names a control, a protected plugin subtree or a directory containing either and that the
guard cannot classify. These checks run before declared allows. They do not inspect archive member
paths or the bodies of approved scripts, and classifying an extraction directory does not prove an
archive cannot traverse outside it. An exact command rule permits that command; it is not a
filesystem sandbox. To restore or replace generated controls, stop the guarded session and have a
human run `cockpit sync --config cockpit.toml` in a terminal.

### Protected branches

Pushes to declared protected branches are hard denials, including explicit protected destinations
and `git push --all` or `git push --mirror`, and so are force pushes and remote branch deletion of
any branch, but for one spelling of each, on a branch that is not protected:

- **After a rebase:** `git push --force-with-lease --force-if-includes origin <branch>:<branch>`. Git
  rejects it when the remote holds commits the local branch never had, fetched or not.
- **After a merge:** `git push --force-with-lease=<branch>:<commit> origin :<branch>`, alone in its
  call. The guard asks origin itself, not what was last fetched, and admits it only while the branch
  is at that commit and origin's default branch holds its changes, a squash merge included. It refuses
  when origin does not answer. `git push origin --delete <branch>` is refused with this command filled
  in.

A push with no refspec goes where the repository's `@{push}` points, and `HEAD` or `@` names the
current branch; the guard asks Git for both. `push.default=upstream` and a configured push refspec
send a branch named once elsewhere, so under either, with a `-c` setting on the command, or in a
checkout outside the roots, whose configuration the guard does not ask for, such a push is refused.
So is a destination Git cannot resolve, an ambiguous source-only revision, a symbolic alias or a
wildcard. The spelling that works is `git push origin <branch>:<branch>`. No grant
overrides either boundary.

A fetch that only fast-forwards a protected branch from a configured remote's own copy of it, `git
fetch origin main:main` on its own in a call, runs: Git refuses one that is not a fast-forward. That is how a stale `main`
catches up after a merge, so switching to it writes nothing new. A fetch that takes refspecs from
`--refmap` or `--stdin` is refused. `git worktree add -B` of a protected branch is refused, as it
resets that branch to the new worktree's start point. A removal outside the configured roots is refused, as a write
there is, even when a declared allow matches.

A glob or directory pathspec of `git add` or `git commit` is judged by what Git lists for it before
the call runs: every changed, deleted or untracked path it matches, with only `.gitignore` files
applied, each judged as if named on its own, so a guard script among them is refused as above. A
bracket is a glob: `src/[slug]/page.tsx` also matches `src/s/page.tsx`, and a backslash escape is one
too. `--literal-pathspecs` and `GIT_LITERAL_PATHSPECS=1` on the command, unless a wrapper such as
`env -u` drops it, make each pathspec name one path, as `:(literal)<path>` does for one.
`git commit --pathspec-from-file` is refused: name the paths. `-A` and `-u` stage only
below the pathspecs they are given, and the whole tree without one: `git add -A` and `-u` without a
pathspec, and `git commit -a`, are judged by what Git lists for the whole tree, from any directory, as
`git add .` is at the top. `-u` and `git commit` stage tracked files only, so only changed and deleted
tracked paths are listed for them. A glob Git listed is judged by those paths, not by its spelling, so
`git add '*.json'` stages `package.json` though the pattern could also match a guard control's name.
`git rm` of a glob or directory is judged the same way by every path the index holds below it,
changed or not, each as a removal named on its own. `git restore --staged` and `git reset`, with a
directory, a glob or no path at all, are judged by every path where the index differs from the
revision they set it back to (HEAD unless named), each as if named: they run where no guard control,
instance or secret is among them, so `git restore --staged .` and `git reset` run.

Where Git cannot list them (with `-f`, after an earlier command in the call that writes, past the
listing's bound, or outside a repository), `git add -A`, `git add .` or a directory operand covering
a secrets directory at any depth or an environment instance is a hard denial: stage the changed
files by name. The guard walks the operand to find nested secrets directories; a tree past the
walk's bound is refused too, and a walk that fails is `unavailable`. Unsupported staging
options, a glob Git did not list, and other pathspec magic produce `unavailable`.

Any other command runs, except Git that prints files outside the configured roots, which the agent
tool decides, and a cockpit command its own table does not admit, which is refused.

### Git updates to guard files

A repository's work tree can hold guard controls, the secrets root or a declared instance, and some Git
verbs write another revision's files into the work tree. A commit made in a second worktree and merged
back replaces a tracked guard with every step allowed, so the guard asks Git, before the command runs,
which of those paths the revision would change. The verbs are `merge`, `checkout` and `switch` to a
revision (not a pathspec form, and not a branch created from `HEAD`), `reset --hard`, `--merge` and
`--keep`, `cherry-pick`, `revert`, `rebase`, and `stash pop`, `apply` and `push`. An environment file
other than a documentation name such as `.env.example`, and an `.npmrc`, at any depth, count as such
paths too, since the guard refuses writing them directly. A verb that would change such a path is
refused. A checkout or restore of a directory that holds guard files is judged by that comparison too,
so `git restore .` and `git checkout -- .` run when no guard file there would change; naming a guard
control itself is refused. A `stash pop` or `apply` is also judged by every path its entry changes, each
as a write, and with `--index`, which restores what the entry had staged, as staged too, so an entry
holding an environment file or a staged guard script is refused. Sequence commands (`rebase`,
`cherry-pick`, `revert` and `merge` with `--continue`, `--skip` or `--abort`) and `worktree add` run,
since the comparison above is the check; `worktree add` is refused when the revision it checks out holds
`.cockpit/local`, the machine-local guard state no commit carries.

Two outcomes are refused for want of proof, each naming the narrower command:

- The revision does not resolve, or Git does not answer.
- The content arrives only as the command runs: any `git pull`, `--ff-only` and `--rebase` included, in
  a work tree that holds guard controls. Fetch first, then run `git merge --ff-only <remote>/<branch>`,
  or let `cockpit pull --config cockpit.toml` fast-forward the cockpit and its siblings; it leaves the
  cockpit as it was when that would change a guard file.

`git bisect` is refused in every repository but for `log`, `view`, `terms` and `help`, since Git chooses
the commits it checks out and one may carry an agent's settings; check out a commit you choose with
`git worktree add` instead.

Elsewhere a pull is judged against the remote-tracking ref as last fetched, not against what a later
fetch brings. `git checkout-index -a` and `git read-tree -u` are refused, because they write every indexed
file. `git am` and `git apply` read a patch file's headers to find the paths it writes: a patch that
names a guard control is refused, and so is one whose targets the guard cannot read, as with an
encoded mail body (base64 or quoted-printable), quoted or unparsed headers, or no diff at all. So are
a patch from standard input and `-p`, `--directory` or `--unsafe-paths`. Git plumbing that crafts
objects or moves refs (`commit-tree`, `update-ref`, `symbolic-ref`, `notes`) and `submodule` run;
`update-ref --stdin` is refused, since it names refs the guard cannot see.

### Declared rules

Declared rules refine what the guard otherwise decides: under the allow default an allow rule matters only
for what the guard would refuse for want of proof. Each vector starts with the executable.
`[[guards.deny]]` matches a command-vector prefix or a contiguous sequence and may name a safe fix.
`[[guards.allow]]` matches a prefix, optionally only at one checkout-relative working directory. An
allow cannot bypass a hosted endpoint, protected branch, secret path, malformed capture or
unavailable filesystem evidence. A rule that admits an interpreter,
such as `["node"]`, `["python3"]` or `["perl"]`, admits whatever code it is given, inline or in a
file, and the guard cannot see what that code writes, guard controls included.

Malformed or oversized input, incomplete policy, escaped or symlinked path evidence, inspection
failure and exceeded limits produce `unavailable`. The
[invocation parser](../packages/cockpit/src/guards/invocation-parser.ts) captures bounded input
once; the evaluator accepts only input that parser produced.

### Rule overrides

Every refusal and every deferral names a built-in rule. `[guards.rules]` in `cockpit.toml` sets a rule
to `allow`, `approve` or `deny`, among the actions the table below gives it; an unset rule keeps its
default, which is how the guard behaves without the table. The names, defaults and what each covers are
in the [rule catalogue](../packages/cockpit/src/guards/rules.ts).

- `approve` leaves the call to the agent tool's own approval: the guard answers with nothing, so Claude
  Code prompts and Codex asks through its approval policy. A tool set never to ask runs the call.
- `allow` lets the call run as far as that rule goes. Every other rule the call breaks still applies.
- A `[[guards.deny]]` entry refuses whatever a rule says. A `[[guards.approve]]` entry has the same
  shape (`prefix` or `contains`, and `reason`) and leaves a matching command to the agent tool's
  approval, unless a denial also matches.
- Moving a rule toward `allow`, or removing a `[[guards.approve]]` entry, widens what agents may do, so
  it waits for a person at `approve` ([Edits the guard has not applied](#edits-the-guard-has-not-applied)).
  Moving a rule toward `deny`, or adding an approval, applies at once.
- `secrets` and `guard-integrity` are fixed at `deny`. `approve` would leave the call to the agent tool,
  and OpenCode, a bypass mode or an approval policy that never asks runs it unprompted.
- A check the guard could not complete (`unavailable`) is not a rule, so no setting moves it.

| Rule | Default | Covers | Takes |
| --- | --- | --- | --- |
| `secrets` | deny | `.env` files, `.secrets` directories, declared instances and `secret_paths`, read, written, staged, searched or named, and live keys written into a command | fixed: deny |
| `credential-stores` | deny | credential stores and key files, credentials in remote URLs or Git configuration, a recursive search of the home directory | allow, approve, deny |
| `env-dump` | deny | printing the environment or a variable named as a secret | allow, approve, deny |
| `prod-hosts` | deny | any spelled use of a `hosted_db_hosts` name | allow, approve, deny |
| `vendor-hosts` | deny | any spelled use of a `vendor_endpoint_hosts` name | allow, approve, deny |
| `protected-push` | deny | a push to a protected branch or to a branch the guard cannot tell, and a `gh api` write to a protected branch or its protection | allow, approve, deny |
| `force-push` | deny | every push that can replace commits, but `git push --force-with-lease --force-if-includes <remote> <branch>:<branch>` | allow, approve, deny |
| `remote-branch-delete` | deny | every deletion of a remote branch, through `gh api` too, but `git push --force-with-lease=<branch>:<commit> origin :<branch>` of a merged one | allow, approve, deny |
| `protected-rewrite` | deny | rewriting, moving, resetting or deleting a protected branch locally, a fetch into it, and redirecting an existing remote | allow, approve, deny |
| `git-clean` | deny | `git clean` that deletes untracked or ignored files | allow, approve, deny |
| `work-loss` | deny | deleting an unmerged branch, overwriting uncommitted changes, `git stash clear`, `git worktree remove --force` of a worktree with uncommitted changes | allow, approve, deny |
| `history-expiry` | deny | expiring reflog entries or pruning unreachable objects early | allow, approve, deny |
| `hook-bypass` | deny | `--no-verify`, a hook manager's skip variable, uninstalling hooks | allow, approve, deny |
| `privilege-escalation` | deny | `sudo`, `doas`, `pkexec` | allow, approve, deny |
| `fetched-code` | deny | downloaded text run as code | allow, approve, deny |
| `gh-publish` | deny | `gh` release, secret and variable changes, deletes on the host, renaming, archiving, deleting or reconfiguring a repository | allow, approve, deny |
| `gh-merge-admin` | approve | `gh pr merge --admin` and a `gh api` merge | allow, approve, deny |
| `outside-write` | deny | a write or removal outside the roots that no `write_paths` entry covers, a global install of a registry package by name, and changing a related checkout | allow, approve, deny |
| `outside-reach` | approve | a call that reads or runs something outside the roots | allow, approve, deny |
| `git-environment` | deny | Git metadata and configuration writes, and keys and options that choose a program, except one pager or editor program with literal arguments set with `git -c` | allow, approve, deny |
| `unread-shell` | approve | shell the guard does not read whose words name nothing it refuses | allow, approve, deny |
| `mcp-tools` | approve | an MCP tool call `[mcp] allowed_tools` permits | allow, approve, deny |
| `cockpit-person-commands` | deny | `approve`, an unseeded reset, an operator-gated profile | allow, approve, deny |
| `guard-integrity` | deny | the guard, hook registrations, agent settings, `.cockpit`, the installed cockpit and the command search path, a package manager's or tool's own configuration, any other global install, and any command whose effect on them the guard cannot see, such as Git pointed at another repository or `curl -K` | fixed: deny |

`outside-write` set to `allow` or `approve` treats every location outside the roots as if a
`write_paths` entry covered it, so the shell's, Git's and agent tools' configuration there stays
refused. It also admits `npm i -g`, `uv tool install`, `pipx install` and `pip install --user` of a
registry package by its plain name, alone or with `latest` or an exact version. Such a package can add
programs named like ones already on the command search path. Every other global install stays refused,
since a path, archive, URL or Git source can hold a package an agent wrote.

Under `git-environment`, the pager or editor `git -c` sets is judged only by the names it spells, not
by the rules that need a command's shape, such as environment dumps.

Ask a person before any Terraform apply, and let agents force-push work branches without a lease:

```toml
[guards.rules]
force-push = "allow"

[[guards.approve]]
prefix = ["terraform", "apply"]
reason = "A person reads the plan before it applies."
```

Refuse what the guard otherwise leaves to the agent tool:

```toml
[guards.rules]
unread-shell = "deny"
outside-reach = "deny"
```

### Read-only commands

A built-in read-only profile lets agents inspect the checkout without further proof. It covers exact argument shapes of `ls`,
`pwd`, `cat`, `head`, `tail`, `wc`, `stat`, `shasum`, `cmp`, `diff`, `rg`, `grep`, `fd`, `find`, `jq`, `echo`, `printf`, `sed`,
`git status`, `git diff`, `git log`, `git show`, `git grep`, `git blame`, `git rev-parse`, `git branch` listing flags,
`git worktree list`, `git ls-files`, `git cat-file`, `git merge-base`, `git remote`, `git config --get`,
the `gh` reads (`pr view`, `list`, `checks` and `status`, `run view`, `list` and `watch`, `issue view`,
`list` and `status`, `pr diff`, `repo view` and `auth status` without the token; `gh api` is left out,
because its `GET` returns any file the repository holds), and the cockpit commands [below](#cockpit-commands-an-agent-can-run). The
[read-only profile](../packages/cockpit/src/guards/read-only.ts) lists each permitted option.

- Any other option falls back to the ordinary rules, including options that run programs or write
  files: `rg --pre`, `find -delete`, `fd --exec`, `git -c`, `git --output`,
  `git --ext-diff` and `git diff --no-index`. `find -exec`, `-execdir`, `-ok` and `-okdir` are
  read-only only when the command they run is itself in this profile with `{}` in place of the found
  path; what it reads then counts as reading everything below find's roots, through links, and under
  `-execdir` it names no other path. Whatever program find hands `{}`, its roots are searched for
  secrets through links, unless every program it runs prints only names, sizes, counts, types or link
  targets (`ls`, `stat`, `du`, `basename`, `dirname`, `realpath`, `readlink`, `wc` with `-l`, `-w`,
  `-c`, `-m` or `-L`, and `file` without `-z`, `-Z`, `-f` or `-m`; `--files0-from`, or any prefix of it, reads a found file
  as names) and find's own `-name` or `-path` names no secret, as `-name '.env*'` does. `git grep --no-index`, and `--untracked` with `--no-exclude-standard`, are
  judged as a recursive search of the paths they name, or of the working directory, since they read
  ignored files.
- Options whose value is optional, such as `grep --context` on macOS, are accepted only as
  `--option=value`.
- `printf` is read-only only without options. `sed` only prints: `sed -n '5p'` or `sed -n '1,$p'` with
  numeric or `$` addresses. `git rev-parse` is read-only except `--git-path`, `--resolve-git-dir`,
  `--parseopt` and `--sq-quote`. `git branch` is read-only with no argument or with `--list`, `-a`,
  `-r`, `-v`, `-vv` or `--show-current` (and their long forms), never with a branch name.
  `git worktree list` accepts its porcelain, NUL and verbose listing flags; worktree creation, removal
  and pruning remain outside the read-only profile. `git ls-files` lists names, modes and object names,
  never with `--eol`. `git cat-file` takes one of `-t`, `-s`, `-e` or `-p` and one object; `-p` with a
  `rev:path` blob name is judged as a read of that path, and with `HEAD` or an ancestor it prints a
  commit's metadata. Any other object is outside this profile. `git remote` lists names only; `-v`,
  `show`, `get-url` and `git config --get remote.<name>.url` print URLs, which can carry a credential,
  so outside this profile they run only while no remote URL or http header that repository configures
  carries one. `git config --get <key>`, `--get-all` and `git config get` read one key from the `user`,
  `core`, `init`, `pull`, `push`, `merge`, `rebase`, `commit`, `tag`, `fetch`, `status`, `log`, `diff`,
  `color`, `advice`, `safe` or `gpg` section, with scope and display flags; a listing, a pattern,
  `--file` or a key in another section, such as `http.extraHeader` or `credential.helper`, can print a
  credential, so it is refused. A configuration write is outside this profile. `shasum` hashes named
  files, including guard controls, with algorithm and text/binary options. Check mode is excluded
  because a checksum manifest names additional files. `cmp` and `diff` read guard controls as any other
  file; `diff` is judged as reading everything below each operand, because a directory operand prints
  the files inside it, and it is refused when a link lies below one, since it follows links there. The
  sources of `zip` (unless `-y` stores links as links), `scp`, `rsync -L`, `-k` or
  `--copy-unsafe-links`, and `cp -L` or `cp -r` are judged the same way, since each follows links below
  a tree it reads; macOS reads `cp -r` as `cp -RL`. Output redirects remain writes.
- `$?` is allowed as an argument only to a read-only command, and never as the directory of
  `env -C`.
- A command may follow `cd ./dir`, `cd ../dir`, `cd /abs/dir` or a bare `cd name`, joined by `&&` or
  `;`, with the directory judged as its working directory. `CDPATH` can send a bare name elsewhere,
  so after one the rest of the call's text is read whole (here-strings, heredocs, loop lists, inline
  code), and the call is refused when a word, an expansion or a run of `..` could reach, from the home
  directory, a credential store, a file that runs programs such as a launch agent, or the home
  directory itself: write `cd ./name`, or `git -C name`. Under Claude Code the shell has the
  `CDPATH` the hook sees, since its shell snapshot sets none (measured 2026-11-25). When `.zshenv`, the
  file `BASH_ENV` names or the file `CLAUDE_ENV_FILE` names mentions `cdpath`, or cannot be read,
  `CDPATH` counts as unknown. A name that starts with a dot leaves the call unread then, so write
  `cd ./name`, unless it enters another checkout of the repository, as `cd .worktrees/<name>` does, which
  is read as a bare name. A `..`
  after a directory name, as in `cd ./a/../b` or `env -C a/..`, is refused too, as are `pushd`, `popd`
  and zsh's `chdir`. A `cd` may fail, and one after `||` may not run, so each later command is judged
  from every directory it may run in: in `pwd || cd ./dir && cat x` the `cat` is judged from both. A
  newline after `&&`, `||` or `|` continues the list. A `cd` in a pipeline is refused, and a list
  ending in `&` runs in a subshell, so its `cd` moves no later command.
- A subshell `( … )`, a brace group `{ …; }`, an `if`, a `for`, `while` or `until` loop and a process
  substitution `<(…)` are judged by the commands inside them, so each is allowed when every command
  inside is. A `cd` inside a subshell moves only the subshell; one inside a loop or an `if`, or inside a
  group that feeds a pipeline, leaves the call unread, so the agent tool decides it. Redirects after a loop, `if` or
  subshell are judged as writes or reads of their own. `<(…)` must be a word of its own. A
  shell or interpreter given any word that names `<(…)`, `/dev/stdin` or another descriptor, as its
  script, a module it preloads or an option's value (`bash <(…)`, `node -r ./x.js /dev/fd/63`), and
  `make`, `awk` or `sed` reading its program file from one, run code the guard never read, so they
  are judged by the names their text spells, as inline code is.
- A redirect into a variable, such as `> "$out/test.log"`, is refused: write the path out.
  `"${PIPESTATUS[0]}"` and other literal array indexes are read as plain variables.
- Git runs read-only only in a directory with its own `.git`, because Git otherwise treats a
  directory holding `HEAD`, `objects` and `refs` as a repository and honours its configuration. Git
  operands are inspected as files whose content may be printed.
- `rg` is read-only only when `RIPGREP_CONFIG_PATH` is absent. It takes globs, `--hidden`,
  `--no-ignore` and `-u`, and what each makes it read decides whether the search is refused, as
  [Reading secrets and instances](#reading-secrets-and-instances) describes.
- Under the allow default a word whose value the guard cannot see, such as `$TARGET`, a glob or a
  command substitution, runs, a reader given one included (`node build.js "$TARGET"`, `cat "$FILE"`).
  Where it decides which file is removed, what Git writes or which branch is pushed
  (`git push origin "$BRANCH"`), or which cockpit command runs, it is refused, and as the program name
  the call is left to the agent tool. An unexpanded glob that can match a secret or credential name
  (`nl .en?`) is refused, unless it is a reader's, inside the roots, with no command that may write
  before it, and matches none that is there (`rg start src/.*`, which needs none anywhere in the
  directory that holds `src`, since some shells match `..`), and so is an assignment value or loop item
  that names one, since the word that uses it is not visible (`f=.env; nl "$f"`). `~` and `$HOME` are
  expanded unless the call changes HOME. `git commit -m "$(cat <<'EOF' … EOF)"` is read as the literal
  message it is. Printing the environment or a variable named as a secret (`echo "$API_TOKEN"`) is
  refused.
- A push or history rewrite that rests on the current branch is refused when an earlier command in the
  same call could move the branch, such as a checkout, switch, rebase or pull.
- A pipeline or chain is permitted only when every segment is. Redirecting output to `/dev/null`,
  `/dev/stdout` or `/dev/stderr`, or input from `/dev/null`, does not change the decision.

### External inputs and native permissions

Each agent tool already has its own permissions for files outside the project: Claude Code's
permission rules and additional directories, Codex's sandbox and approval policy, OpenCode's
`external_directory`. Cockpit never overrides them: a call that reaches outside the configured roots,
like a listed MCP tool, gets no answer from the guard, so the tool's own permissions decide it. A call
the guard judged inside the roots is answered allow on Claude Code, so Claude Code does not prompt for
it, and a native deny rule still refuses it. What cockpit adds is its own guard on shell commands, and a person picks
how that guard treats a named file outside the managed roots:

| Setting | A named read outside the roots | Use it when |
| --- | --- | --- |
| `external_reads = "native"`, the default | left to the agent tool's own permission, as is any command whose working directory is outside the roots, `git -C` included; a read through a link there is judged where the link leads | the person already manages outside access in each tool's settings |
| `external_reads = "grant"` | left to the agent tool's own permission too, granted or not, since the guard never asks; a read through a link outside the roots is refused | links outside the roots should not be followed |
| `read_paths` | left to the agent tool's own permission, as any named read outside the roots is | a few known folders, such as `~/Downloads` or a memory directory |
| `related_checkouts` | allowed in each listed checkout, as are recursive searches and read-only Git there | an agent inspects another checkout it must not change, such as the upstream of a tool this cockpit installs |

```toml
[guards]
read_paths = [{ path = "~/Downloads", reason = "Inputs the person drops in." }]
# or keep every other named external read behind an exact grant:
# external_reads = "grant"
related_checkouts = ["../../tools/cockpit"]
```

A related checkout is an absolute path, a `~/` path or a path relative to the cockpit. Inside it the
guard admits what it admits inside the cockpit for reading: named files, listings and recursive searches
walked for secrets, and a read-only Git command run alone with `git -C <checkout>`, such as `log`,
`status`, `diff` or `show`, under the same proofs as with native external reads, below. Anything else
there counts as a [write outside the roots](#writes-outside-the-roots). Secret names stay refused there
as anywhere. A checkout is granted only where it exists as a directory under exactly the spelling
declared: one that is missing, or reached through a link, grants nothing, and the declared spelling and
its missing ancestors are never written, so an agent cannot plant a link there. The home directory, a
directory above it and one overlapping a managed root grant nothing. Adding one widens what agents may
read and waits for a person's sync, except in a checkout where the entry is, or holds, the cockpit root
or a sibling's: one `cockpit.toml` serves every checkout of a product, so there the entry is the cockpit
itself, which the guard drops.

`~/` means the home directory of whoever runs the agent. A listed path that does not exist grants
nothing, and `/` or the home directory itself is never granted. In every mode the guard still
refuses `.env*` and `.secrets` names, declared instances and credential stores, and writes outside the
roots. It walks no directory outside the roots but a related checkout's, so a recursive search or
comparison there is left to the agent tool, except one that covers the home directory or a credential
store, which is refused. A command whose working directory is outside the roots, as `git -C` or
`make -C` names, is left to the agent tool too. A link out of the roots stays refused, except that
with native external reads a read, listing or search through one is judged where the link leads. Copying an input in, as
`cp ~/Downloads/photo.jpg assets/`, is a write and is admitted as any write is, for example by a
`[guards] allow` rule for `cp`.

Choosing native external reads hands named reads to each tool's own boundary. That boundary
differs: Codex's sandbox reads most of the disk unless its own permissions narrow it, while Claude
Code prompts for an unapproved shell command and OpenCode applies `external_directory`. Adding a read
path or switching to `native` widens what agents may read, so it waits for a person's sync;
removing one takes effect at the next sync.

For a single command, a person reviews the **complete** argv and an explicit managed `cwd` instead:

```toml
[[guards.allow]]
argv = ["rg", "-n", "decision", "/workspace/selected/notes.md"]
cwd = "."
reason = "Read the selected design notes."
```

For that exact grant the entire argv must match, options included; the usual prefix matching is
insufficient. Each argv word is at most 128 characters. OpenCode's own read tool reaches the guard
as `cat -- <path>`, and its refusal names that form, so a grant for OpenCode reads spells it that
way. A file-read approval grants no external writes, execution roots or shell working directory,
and redirection to another file is never covered.

A `git -C /workspace/related status --short` outside the roots is left to the agent tool's own
permission, granted or not, as any command whose working directory is outside the roots is. **External Git
approval is command execution consent**, including that repository's configured helpers: status can
run fsmonitor and clean filters. Review that configuration before approving the command; the
approval is bound to the argv, so a later change to those helpers is not detected and needs another
review. It runs only as the whole call, never as part of a pipeline or chain whose file evidence a
helper could invalidate.

A Git command in a repository outside the roots, such as
`git -C /workspace/related worktree list --porcelain`, is left to the agent tool's own permission, as
any command whose working directory is outside the roots is: a write, a fetch, an alias, an external
diff, a pager variable and a pipeline included. A `-c` key that chooses a program, other than a pager or
editor, stays refused. In either `external_reads` mode, a command that prints file content there, such
as `diff`, `show` or `log -p`, alone or in a pipeline, is refused when it prints a `.env*` or `.secrets`
file, as inside the cockpit. Running it runs that repository's configured helpers, such as fsmonitor,
clean filters, textconv, signature verification and the pager, as running it yourself would, so the
agent tool's approval is consent to them as well.

A named file, or a search or listing, under a managed root may follow a package-manager link to a
target inside a managed root: a named read only to a regular file, a listing or a search also to a
directory, which a search then walks for secrets as any other. Reading the installed cockpit and its documentation
runs like any other read; only changing, removing or linking to it is refused. A working directory reached through a link is
refused with that reason, because relative paths and `..` from it resolve where the link leads: run
the command from the checkout and name the path through the link, as in
`rg <pattern> node_modules/<package>/docs`. Both spellings and the target's identity are checked, and the link is revalidated before the decision is
returned.

A `[guards] allow` rule admits a command the read-only profile cannot classify, but never past the
secret names: each argument is checked whole, after `=`, after `:` and after an attached short
option, so `cat README.md .env -x` (`cat` prints `.env` before it rejects `-x`) and
`git show HEAD:.env` are denied under any rule. Another command that names one, such as
`docker compose --env-file .env up`, is refused too, since passing the name on hands the file over. A rule for a
reading command such as `cat`, `head` or `rg` admits nothing outside the roots, which stays the agent
tool's to permit, and no rule admits a search the guard found would read an environment file.

Review memory directories or selected files narrowly. Configuration and logs can contain secrets:
list a named safe file or a redacted copy rather than a whole agent configuration directory. The
existing secret, hosted-endpoint, protected-branch and control-write denials take precedence. A
path approval cannot override them.

Adding or widening a rule is held until a person approves it. Removing a rule or changing
its scope invalidates the old permission on the next call, before another sync. Re-trusting hooks
does not repair missing location authority or unsupported command arguments.

A Node test verifier remains executable code, not a read-only inspection command. Keep its
`node --test --test-concurrency=1 <verifier>` argv: a person admits that argv under `[guards] allow`,
or declares it as a `[[testing.stages]]` command in a gate that agents run with `cockpit test-run`.
Do not substitute a gate whose stages use another runner, or grant the whole `node` interpreter.

Measured on 2026-11-07 with Claude Code 2.1.319, Codex CLI 0.167.0 and OpenCode 1.19.5, each driven
by a loopback synthetic model against an installed cockpit. Codex ran with hook trust forced for the
run (`--dangerously-bypass-hook-trust`), as a person's trust would give it. In all three:

- with exact grants, the granted file read and the granted related-checkout status ran, while an
  ungranted external read, a redirect into the external directory and an external `.env` read were
  refused by the guard;
- with a read path, a file in it was read and the directory listed, while a file in an unlisted
  directory and the read path's `.env` were refused;
- with `external_reads = "native"`, files in both directories were read, while `.env` and a
  recursive search of the external directory were refused;
- with a native rule refusing `cat` (Claude Code `--disallowedTools`, a Codex execpolicy `forbidden`
  prefix rule, an OpenCode bash `deny` pattern), each tool refused a read the guard allowed.

Without its own `external_directory` grant, OpenCode rejected an external read before the guard
ran. These runs establish behaviour for these versions only; cockpit imports no tool's settings.

#### Writes outside the roots

To let agents write outside the cockpit, such as in another repository, set this in `cockpit.toml`:

```toml
[guards.rules]
outside-write = "allow"
```

The guard then judges a write anywhere outside as one below a write path: it still refuses secrets, what a
shell, Git or an agent tool runs later, and a copy or extraction whose file names it cannot see, and the
agent tool's own settings decide the rest. `init` asks this once
([`outside_write`](getting-started.md#without-a-terminal)); on an existing cockpit the line widens what
agents may do, so it waits for a person's `approve`.

The line covers a [related checkout](#external-inputs-and-native-permissions) too. Until it is set, a
write or removal there, a Git command that is not read-only (`commit`, `push`, `checkout`) and any other
program run from there are refused, whatever `write_paths` says: change that checkout from a session
started in it.

Without the line, a write outside the cockpit and its siblings is refused unless it lands below a
`[guards] write_paths` entry or in an [agent workspace](#agent-workspaces), such as a system temporary
directory. A linked worktree of the repository is a root, not an outside path. The entries follow the
rules of `read_paths`: `~/` is the home directory of whoever runs the agent, a missing path grants
nothing, a linked one is held to where it leads, and neither `/` nor the home directory, nor a directory
above it, is ever granted. With `~/Downloads` readable too, `mv ~/Downloads/a.png public/img/a.png`
runs, removing the source being a write below the write path.

```toml
[guards]
read_paths = [{ path = "~/Downloads", reason = "Inputs the person drops in." }]
write_paths = [{ path = "~/Downloads", reason = "Inputs the person drops in." }]
```

A write is judged where it lands: the system's own resolution of every existing link on its way, read
from `/` when it is spelled through `/System/Volumes/Data` or `/Volumes`. One that lands in the cockpit
or a sibling is judged there as any write is; in the Node or cockpit the guard runs, it is refused; and
outside every write path it is refused as before. A removal, or the source of a move, takes the name
itself, so a link goes and what it leads to stays. Staging outside the roots is refused, since the guard
cannot walk a directory there for secrets, except a file named in a repository in a workspace. A write
path admits only writes that name each file: an extraction, a sync of a directory, a recursive copy, a
`gh` clone or an archive download writes nothing there, since the guard cannot see the names it chooses.
`git clone` runs there, since it writes a repository's committed content. One needs no write path:
`git worktree add [-b <branch> | -B <branch> | --detach] <path> [<commit-ish>]` without `--force` or
another command in the call that writes there, where `<path>` does not exist yet and lies directly in
the directory that holds the checkout the command runs in, reached through no link. A dotfile name,
`node_modules`, `bin`, `lib` and `include` are refused, since tools walk up to those names beside a
project, as Node does to `node_modules`. The tree it writes is the repository's own committed content,
which a checkout inside the roots writes anyway, and a session started there is judged by the guard that
commit carries. A name a shell, an agent tool or Git loads, such as a dot-directory, is still refused,
and the agent tool's own permissions still apply. A dotfile or dot-directory directly in a write path is
refused, and below one these stay hard denials, judged as spelled and again where the path's existing
links lead: the agent tools' own configuration (`~/.claude`, `~/.claude.json`, `~/.codex`,
`~/.config/opencode`, `~/.cursor` and the others the guard knows, `~/.agents`, a `.mcp.json`); shell
startup files (`~/.zshrc`, `~/.zprofile`, `~/.zshenv`, `~/.bashrc`, `~/.bash_profile`, `~/.profile`,
`~/.config/fish` and the like) and direnv's `.envrc`; tool configuration that chooses programs, such as
`~/.gitconfig`, `~/.config/git` and `~/.config/gh`; the credential stores of the blocked list;
environment files (`.env` and `.env.*`, other than the documentation names) and `.secrets` directories
anywhere; any cockpit's guard controls and generated hooks, as a `.cockpit`, `.claude`, `.codex` or
`.opencode` directory anywhere; Git hooks, as a `.git`, `.husky` or `.githooks` directory anywhere;
command search path directories; launch agents and daemons, cron and the system's own directories
(`/etc`, `/Library`, `/System`, `/usr`). The list is the `externalWriteHazard` rule in the
[evaluator](../packages/cockpit/src/guards/evaluator.ts). Naming a path outside the roots still follows
`external_reads`, since any command may read what it names. The running agent tool's own files are
admitted apart from write paths, as [Agent workspaces](#agent-workspaces) describes. Adding a write path
widens what agents may do and waits for a person's sync; removing one narrows.

A path spelled through `/System/Volumes/Data` or `/Volumes` that reaches the cockpit, a sibling, a
related checkout, a secret path or a write path is refused wherever a call names it, as a word, an
option value, a redirect, a file tool's target or a working directory: it is the same location under
a second spelling the guard's rules do not compare. Name it from `/`.

### Agent workspaces

An agent works outside the cockpit too: in the system temporary directories and Claude Code's session
scratchpad, and in its tool's own files, Claude Code's auto memory and plans and Codex's memory notes. The
guard admits writing them by default, in every mode and with no configuration, whatever `outside-write` says,
so an agent's memory, plans and scratch work never
wait for a person; what the tool itself writes there, the agent reads but does not write. Each location
is derived on every call from what the harness reports, never from a guessed layout:

| Area | Where | Derived from |
| --- | --- | --- |
| The running tool's home | Claude Code: `CLAUDE_CONFIG_DIR`, else `~/.claude`. Codex: `CODEX_HOME`, else the directory above `sessions/` in the payload's `transcript_path`, else `~/.codex`. OpenCode: `opencode` below `XDG_DATA_HOME` (else `~/.local/share`) and below `XDG_CONFIG_HOME` (else `~/.config`). | The hook's environment and payload |
| Claude Code's session scratchpad | The payload's `scratchpad_dir`; otherwise `claude-<uid>/<project>/<session_id>/scratchpad` below `CLAUDE_CODE_TMPDIR` or `/tmp`, where `<project>` names the transcript's directory | The payload's `transcript_path` and `session_id`, and the user id |
| The session's own files, read only | The directory holding that scratchpad, where task output lands; the transcript's project directory; and `file-history/<session_id>/`, the session's checkpoints | As above |

The system temporary directories (`/tmp` and the platform's `tmpdir`) and the scratchpad are the agent's
workspaces. It creates, copies, extracts, clones, links and makes files executable there, adds worktrees of
this or another repository there (`git worktree add --detach /tmp/<name> HEAD`), and removes what it made,
whatever its name. What stays refused is what a write path refuses too: writing an environment file, a
secret or key file, an agent tool's configuration, Git hooks or a guard by name, a command search path
directory, a file with another hard link, and a copy that would carry a secret or agent settings from the
cockpit. A write through a link is judged where it lands. Removing the whole directory is refused, since
other programs use it. `$(mktemp)` is a word the guard cannot expand, so name the file.

Only the running tool's own home counts: a Codex session does not write Claude Code's files. Below a
home, each entry is classified by the table in
[`agent-homes.ts`](../packages/cockpit/src/guards/agent-homes.ts):

| Class | Read | Write | Claude Code | Codex | OpenCode |
| --- | --- | --- | --- | --- | --- |
| Writable | allowed | allowed, file by file | `projects/<project>/memory/` for this cockpit's projects, `plans/` | memory notes (`memories*/extensions/ad_hoc/notes/`) | nothing |
| Confirmed | allowed | allowed, only for the subagent's own name | `agent-memory/`, a subagent's user memory, which loads into that subagent in every project | none | none |
| What the tool writes itself | the agent tool decides, except the session's own files above and this cockpit's projects, which are allowed | refused | the rest of `projects/` (transcripts, spilled tool output), `tasks/`, `debug/`, `paste-cache/`, `uploads/`, `feedback/`, `usage-data/`, `cache/`, `sessions/`, `history.jsonl`, `stats-cache.json` and the legacy `todos/`, `statsig/`, `logs/`, `image-cache/` | `sessions/`, `archived_sessions/`, `log/`, `history.jsonl`, `session_index.jsonl`, `cache/`, `tmp/`, `.tmp/`, `attachments/`, `generated_images/`, the state databases and `version.json` | data directory: `opencode.db*`, `log/`, `tool-output/`, `storage/` |
| Control | the agent tool decides | refused | `settings*`, `CLAUDE.md`, `rules/`, `skills/`, `commands/`, `output-styles/`, `agents/`, `workflows/`, `hooks/`, `plugins/`, `dev-mods/`, `keybindings.json`, `themes/`, `statusline*`, remote and policy settings; `shell-snapshots/` and `session-env/`, which the shell sources before each command; `file-history/`, which a checkpoint restore writes back into project files | `config.toml` and its copies and profiles, `hooks.json`, `AGENTS.md`, `instructions.md`, `prompts/`, `rules/`, `skills/`, `plugins/`, `packages/`, `vendor_imports/`, `shell_snapshots/`, the global state file, plugins below `.tmp`, and the rest of `memories*`, whose consolidated memories load into every later session | the whole configuration directory, and the data directory's `snapshot/`, Git directories OpenCode runs Git against |
| Credential | refused | refused | `.credentials.json`, `.claude.json` (and `~/.claude.json`), `backups/` (copies of it) and `ide/` (IDE connection tokens) | `auth.json`, `auth.lock`, `mcp-oauth-locks/`, `app-server-control/`, `ipc/` | `auth.json`, `mcp-auth.json` |
| Unknown | the agent tool decides | refused | any other entry | any other entry | any other entry in the data directory |

An unknown entry, such as one a tool update adds, is refused for a write, with the advice to write
in the scratchpad, rather than opening silently. A read outside the session's own areas could pull a
token into the transcript, or another session's or project's files, so the guard leaves it to the
agent tool's own permissions.

Writes below `projects/<project>/memory/`, and reads anywhere below `projects/<project>/`, are
admitted only for this cockpit's own projects: the main checkout of the cockpit and of each sibling,
named as Claude Code names it (each character other than a letter or digit becomes `-`; a name past
200 characters keeps 200, then `-` and a hash), and compared without regard to case. Claude Code loads
a project's `MEMORY.md` into every session there, so another project's memory steers sessions this
cockpit never sees. A session in a linked worktree writes its main checkout's memory. A subagent's
write to `agent-memory/<name>/` is refused for any `<name>` other than the `agent_type` its
own calls carry; a project-scope subagent memory inside the cockpit is ordinary repository content.
Codex's memory notes stay writable, though they too reach later sessions: a note persists
instructions only, never a permission grant or a hook.
A move into or out of a tool's home is refused: a moved directory carries files the guard does not
see past the entry it classified.

In a tool's home writes name each file, and these stay refused: a link (symbolic or hard) or a moved
link, a writer whose files the guard cannot see (an extraction, a recursive copy, a sync of a
directory), a mode with an execute, set-id or sticky bit (`chmod +x`, `chmod 755`, `install` without
a plain mode), `.env*` and `.secrets` names, key files, a `.cockpit/guards` path, a file with another
hard link, a command search path directory, a `.git`, `.claude`, `.codex` or other tool directory
below it, and removing a whole entry. Containment is judged on where a path lands once
every existing link is followed, as for write paths, and a spelling that leaves a link through `..`
is refused, since the system resolves it from where the link leads. A file copied in keeps its mode,
so `cp` of an executable script still leaves an executable copy: the guard judges modes only where a
command sets one.

The agent tool's own permissions still apply. Claude Code allowed auto memory writes without a
prompt, and refused a headless write to `/tmp` itself; OpenCode asks before writing outside the
project (`external_directory`). Cockpit writes no native permission for these areas, since none was
needed for the guard to stop blocking them.

Measured on 2026-11-13 on macOS with Claude Code 2.1.323, Codex CLI 0.168.0 and OpenCode 1.19.5. A
throwaway repository's logging hook (a plugin for OpenCode) recorded every payload and environment
while each tool was asked to use the feature for real:

- Claude Code wrote auto memory with `Write` and `Edit` under the main repository's project name,
  from a linked worktree and from a subdirectory too, a subagent's memory under `agent-memory/<agent>/`
  (with `agent_type` in the payload) and a plan under `plans/`; a background command's output landed
  in the session temp tree. A session started in a 264-character directory was named by the hashed
  rule above. Headless sessions had no scratchpad; this session's interactive one matched the
  derivation from its transcript, but `scratchpad_dir` in an interactive payload is documented, not
  measured.
- Codex wrote a memory note with its shell under `memories/extensions/ad_hoc/notes/`, as its own
  prompt directs; its payload's `transcript_path` sits below `CODEX_HOME`.
- OpenCode wrote nothing of its own through the hook but todos, which it stores in its database.
- The home entries were classified from each tool's documentation and the entries present on the
  machine, read by name only. Linux was not measured.

### Cockpit commands an agent can run

The guard treats a cockpit command as it treats any program, by the words it spells, except the
commands below, which change what agents may do or wait for a person. Every other one runs: `check`,
`doctor`, `up`, `down`, `logs`, `test-run`, `work`, `grade`, `tool add`, `tool remove`, `init`, `adopt`, `pull`, `sync`, `upgrade`, `setup` and the rest. A
word in it that names a blocked item is refused as anywhere else, and the command `session` or `exec`
runs after `--` is judged as a call of its own.

| Command | Decision | Why |
| --- | --- | --- |
| `reset` | allowed with `--apply` where `[environment] seed` is declared, otherwise refused, for a person to run | It deletes stack data, which the seed refills. The command itself also refuses while an edit that widens what agents may do waits for a person. |
| `up --profile <profile>`, and `session --profile <profile>` | allowed for every profile except one that mounts a sibling with `gate = "operator"`, which is refused, for a person to run | An operator-gated sibling touches live data or local hardware. |
| `browser drive` and `browser screenshot` | allowed where `browser.request_preapproval` is on, otherwise refused, for a person to run | They sign in and capture the declared application, so they run for an agent only on the isolated, non-production data the configuration declares. Preapproval is on by default exactly when `browser.data` is isolated, not restored and not reaching production, and off otherwise; an explicit `request_preapproval` wins, and `true` on a posture that does not qualify is refused. |
| `session` and `exec` with words before `--` | refused | The CLI runs those words as the command, which the guard judges only after `--`. |
| any command on a configuration other than this cockpit's own, named with `--config <file>` or `--config=<file>` or, for `init`, by the root it names; resolved as the CLI resolves it, links included | refused | Another configuration has no guard of this one's to judge an edit against, and `sync` would publish guards and settings from a file the agent wrote. A person works in another cockpit from a terminal. |
| `approve` | refused, for a person to run | It applies what only a person may approve. |

A command counts as cockpit when the program it runs names cockpit: `cockpit`, a path to `cockpit` or
`cockpit.mjs` such as `./node_modules/@b00dea/cockpit/bin/cockpit.mjs`, `node` (or a path to `node`)
given such a path, or `npx --no cockpit check --config cockpit.toml`. Whichever Node runs it, it counts. A package manager's
spelling, such as `pnpm exec cockpit check` or `npm run cockpit:sync`, is refused with the spelling to
use: the launcher takes options of its own, so its words do not say which command runs. A command
that changes the installed package, such as an install of another version, is refused.

An agent's `sync` regenerates the files the configuration declares. `upgrade` installs nothing outside
`npx --no cockpit approve`: any other run, an agent's or a person's, leaves the install, and the sync
after it, for a person there, so clearing the variable that marks an agent's session gains nothing.
After `cockpit.toml` changes, sync applies the edit only when it [does not
widen](#edits-the-guard-has-not-applied) what agents may do, so an agent's sync never publishes a
widening of its own. That covers `tool remove`, whose edit deletes a tool's guard and so waits for
`approve`, and `init --answers`, which ends with the same sync. `adopt` runs the hook program it names,
which an agent may run directly. `setup --write-instruction-files` and `--write-instruction-pointers` write the
sibling `AGENTS.md`, `CLAUDE.md` and guide links `setup` proposes, which the agent could write with
its own tools.

`sync` and `upgrade` bind the guard to the cockpit module that runs them, and an agent can edit a copy
of cockpit. So sync refuses unless the running module is the installed
`<root>/node_modules/@b00dea/cockpit/dist/cli.js`, compared by real path. In a root with no installed
package, such as cockpit's own development checkout, it refuses only when it would rebind the guard
from a different module than the one already bound. The guard refuses `node <copy>/dist/cli.js sync`
and `upgrade` from a copy of cockpit inside the roots. Once the installed package resolves to another
path than the bound one, as after a pnpm upgrade, which keeps the earlier version in place, the guard
keeps judging calls with the earlier version; where that version meets generated files another version
made, its hold names both versions and sync as the fix, and `doctor` reports `GUARD_HANDLER_SUPERSEDED`.

The hook runs the Node sync binds before any check of its own, so sync refuses a Node that lies, or is
reached through a link, where the guard lets an agent write: a checkout of the cockpit or a sibling, a
`[guards] write_paths` entry or the temporary directory. It also refuses a Node file with a second hard
link, wherever that lies. The guard refuses every write to the bound Node, and every link to it, inside
the roots as outside them. Before it runs Node, the guard script compares the file with the one sync
recorded: its inode, size, link count, and modification and change times. Any difference, a Node
upgraded in place or a link a package manager re-pointed included, holds every guarded call until a
person runs sync. The guard's handler loads only the cockpit package's own files: its runtime
dependencies are bundled into it, so nothing an agent writes to a `node_modules` directory runs as the guard.

"Allowed" means the guard does not object. Claude Code also needs its own allow rule, which the
generated settings carry for the commands the shipped skills use
([Claude Code command rules](harness-surfaces.md#claude-code-command-rules)); in Codex's sandbox
most of these commands must run outside it
([Run cockpit outside the Codex sandbox](harness-surfaces.md#run-cockpit-outside-the-codex-sandbox)).

### Reading secrets and instances

Every hard denial still applies first. Reading a declared instance, a `.env` or `.env.*` file that
is not documentation, or anything under a `.secrets` directory is denied under every spelling that
resolves to it, including a case-folded spelling of the checkout, and so is a recursive search
rooted at or below one. Shell reads also compare filesystem identity: a hard link to a declared
instance, or to any file in the cockpit's `env/.secrets` directory, is denied like the file itself.
The guard enumerates that directory on every call, up to 512 entries; above that bound every content
read is refused. A hard link to a file in any other `.secrets` directory is recognised
only by its spelling.

A Git command that prints committed content (`diff`, `show`, `log`, `grep`, `blame`, `cat-file`,
`archive`, `format-patch`, `whatchanged`) is refused when a pathspec or `rev:path` names such a
path, in any mode and whether or not the index holds it now: `git log -p main -- .env`,
`git show HEAD~3:.env.local`, `git grep KEY HEAD~3 -- <secret path>` and the `:/` and `:(icase)`
pathspec spellings of a secret path all print it from history.

These reads are refused instead of being allowed, with the reason naming what to narrow:

- a recursive search, whenever a declared instance or an `env/.secrets` file has a second hard link
  anywhere;
- a search whose tree contains an existing instance, a `.secrets` directory at any depth, or a
  `.env*` file that is neither a declared template nor a documentation name, where the search would
  read it. A shell glob such as `next.config.*` or `packages/*` searches only the entries it expands
  to, and `*` expands to no name with a leading dot. With `rg -g '*.ts'` or `grep --include='*.ts'`
  only files the glob matches are read, and `-g '!.env*'`, `--exclude` and `--exclude-dir` leave out
  what they match when they hold only a name and `*`. The guard walks each
  searched tree without following links, except for `grep -R`, which it walks through the links that
  search follows, and a tree too large for its bounded walk is not searched either. The reason names the path, so the agent can search a narrower one;
- an `rg` search that would read one. ripgrep skips what Git ignores, so the guard asks Git which
  files the enclosing repository does not ignore, and a gitignored `.env` or `node_modules` does not
  block it. Hidden files count, because a type such as `rg -t sh` reads a `.env`. A glob such as
  `-g '.env*'` or `-g '*'` makes ripgrep read an ignored or hidden file or directory it matches, so
  such a file refuses the search; `-u` and the `--no-ignore` options read everything, so the whole
  tree is walked. Where Git's list
  cannot stand for ripgrep's (outside a repository, with an `.ignore` or `.rgignore` file in or
  above the tree, through a nested repository or submodule, below a `.git` or `.jj` entry, when the
  search names an ignored path, by a glob too, for `rg --hidden <pattern> .` where only a `.gitignore`
  above names a hidden entry there, when a `.gitignore` holds a line the two glob engines may read
  differently, such as braces, a POSIX class, a backslash escape, trailing whitespace, a `**` that
  is not a whole path component, or non-UTF-8 bytes, or when Git does not answer), the search is
  walked like `grep -r`. Either way the guard sees only what exists before the call runs, so a
  recursive search is allowed only when every other command in the call is read-only too;
- a `git diff`, `git show`, `git log` with patch output, `git grep`, `git stash show -p` or a plumbing
  diff (`diff-tree`, `diff-index`, `diff-files`) that prints a `.env*` file that is neither a declared
  template nor a documentation name, a file below a `.secrets` directory, a declared instance or a
  `[guards] secret_paths` entry. The guard asks Git which files that command prints, with the same
  revisions, limits and paths, and refuses only when one of those is among them: `git show HEAD~3` runs
  whatever other commits hold, and a commit that changed, renamed or removed such a file is refused.
  Limit the command with `-- <path>` to print the rest of it. A command that prints only names, counts
  or metadata runs. Where Git gives no answer, as for a revision an earlier command in the call creates,
  the command runs, as does one that prints an object by its id alone, such as `git cat-file -p <id>`.
  Other commands that print or hand over committed content, such as `git reflog -p`,
  `git stash list -p`, `git status -v`, `git format-patch`, `git archive` and `git difftool`, are judged
  only by the names they spell;
- a path that is a symlink or leaves one through `..`, lies outside the configured roots, or has
  another `.env*` name, such as `.envrc`.

What the repository's host returns is not judged this way: `gh pr diff`, `gh search code` and a `gh api`
read run.

`test`, `[`, `git check-ignore` and Git's other listers of paths may name any of these, since they report
whether a path exists, is ignored or is tracked and never what it holds.

The guard hook sees shell commands and edits only. Claude Code's own Read, Grep and Glob tools never
reach it, so `sync` also writes Claude `Read` deny rules into `.claude/settings.json`: one for every
`.env` and `.env.*` file, every `.secrets` directory and every declared instance of every sibling,
mounted or not, and for every `[guards] secret_paths` entry and everything below it, which is
denied to `Edit` as well. A sibling instance's rule is anchored on the path below the sibling's parent, so the
committed file is identical on every clone; it can match more than the instance (any file with the
same sibling-relative suffix), never less. In the probe below, Claude refused a symbolic link whose
target was protected. A hard link under a name outside the rules is not covered; the guard's
identity checks cover shell commands only.

| Native read measurement | Observed result |
| --- | --- |
| Claude Code 2.1.318, macOS, 2026-11-05 | Ordinary Read succeeded; Read through an unmatched-name symlink to a synthetic `.env.private` was refused. Explicit `Bash(cat *)` permission let `cat ordinary.txt` run, while `cat .env.schema` was refused. |
| Claude Code 2.1.322, macOS (APFS), 2026-11-12, project settings only, a positive and a negative control file | `/path` and `//**/` rules refused Read and Grep of upper- and mixed-case spellings of the ruled path, and Grep of the whole directory left the ruled files out. A rule spelled in Unicode NFD did not refuse the same file asked for in NFC, which APFS resolves to it, so `sync` writes each non-ASCII rule in both normal forms; a spelling that mixes the two forms within one path is not covered. A malformed rule was skipped silently under `claude -p`; only `claude doctor` named it. |

Claude's filesystem-root deny rules cannot exempt the documentation names: native file tools and
recognized shell reads such as `cat` also refuse `.env.example`, `.env.sample`, `.env.schema`,
`.env.template` and declared templates with a `.env.*` name. A guard approval does not override
that. [Claude's permission rules](https://code.claude.com/docs/en/permissions#read-and-edit) say
why no setting carves `.env.schema` out: deny rules are evaluated first and an allow rule cannot
make an exception to one; a `!` negation carves only out of `path` or `./path` rules of the same
settings file, and is read relative to the working directory even when `//` follows the `!`, so it
cannot reach the `//**` rules that cover siblings. Measured on Claude Code 2.1.322, macOS,
2026-11-12, with synthetic names in place of `.env` and the same rule shapes:

- an allow rule, in settings or on the command line, did not carve `.schema` out of the deny rules;
- `!` and `^` inside a character class are literal members, not negation: `[!s]` refused the
  `.schema` file and let `.local`, `.production` and `.example` through;
- a set of positive-range classes spelling every suffix but `schema` (`[a-rt-z0-9_.-]*`, `s[abd-z0-9_.-]*`
  and so on) left only `.schema` readable, under any case, but cannot name a suffix character outside
  its ranges, which would then be readable; an uppercase range also matched lowercase and refused
  `.schema` too;
- cwd-relative deny rules followed by a `!` rule for `.schema` left only `.schema` readable at every
  depth below the working directory, while the same `!` rule beside `//**` rules carved nothing out.

None of these keeps every other `.env.*` name refused in the siblings outside the working directory, so the
denials stay. The supported route is
[`cockpit env keys`](environment.md#read-variable-names-and-schemas) for variable names and
`cockpit env schema` for one schema's text, neither of which resolves anything.

### Editing a schema under Claude Code

| Native edit measurement | Observed result |
| --- | --- |
| Claude Code 2.1.318, generated `Read(//**/.env.*)` denials, no hook, 2026-11-05 | Read, Edit and Write of `.env.schema` were refused as covered by a Read deny rule; `cat` and `sed -i` were refused. `git show HEAD:.env.schema`, `printf ... >> .env.schema`, `cp draft .env.schema` and `mv draft .env.schema` worked. |

An agent reads a schema with `env schema`, writes a draft with its normal tools, then runs
`./node_modules/@b00dea/cockpit/bin/cockpit.mjs env schema --config cockpit.toml --path <schema reference> --replace-from <draft>`.
The result is
[not validated until it is committed](environment.md#a-schema-runs-only-once-committed), and
committing is the guarded checkpoint, so an edit here is not itself a security boundary. The guard
allows every other way to write a schema too: `apply_patch`, `Edit`, `Write`, `cp`, `mv` and a redirect.

The command refuses a draft whose path has a segment that is `.secrets` or starts with `.env`, under
any case folding; a declared instance or other location the guard protects; a symbolic or hard link;
anything but a regular file; and a file over the bound. Otherwise `--replace-from .env` followed by
`env schema` would print a secret. It refuses a target that is a link too, and replaces the bytes
atomically, or creates a missing schema in a discovered directory or in a sibling component that
[adopts its first schema](environment.md#read-variable-names-and-schemas).

The guard's answers do not show that a harness routes its tool through the guard, so these were
driven against a synthetic project installed from the package tarball, with a loopback model:

| Measured | Result |
| --- | --- |
| Claude Code 2.1.318, generated settings and guard, 2026-11-05 | `env keys`, `env schema` and `--replace-from` with a draft from the Write tool ran without a prompt. `--replace-from .env` needed approval and `cat .env` was refused by the guard. A sentinel in `.env` appeared nowhere in the output. |
| Codex CLI 0.166.0, hook not trusted, 2026-11-05 | The same commands ran. So did `cat .env`, which printed the sentinel: Codex skips an untrusted hook, which is why [the hook must be trusted](harness-surfaces.md#trust-the-codex-hook) before a session near real secrets. |
| Generated Codex guard run directly on Codex-shaped calls, 2026-11-05 | Allowed `env keys`, `env schema`, a safe `--replace-from`, `cat .env.schema` and an `apply_patch` of the schema. Denied `--replace-from .env`, `cat .env`, an `apply_patch` of `.env` and a shell-written draft. This does not show Codex routing a call through a trusted hook. |

OpenCode, Cursor and Grok were not driven. Cursor and Grok have no generated guard, so nothing here
is enforced for them. The native results are dated and limited to those versions.

## Who decides

An agent may do everything except apply a change to `cockpit.toml` that widens what agents may do.
That is the one fixed rule; no setting moves it. `[work] grading` says how a work order earns done;
the work-order fields are in [Who passes each gate](work-and-browser.md#who-passes-each-gate).

A person says yes to a widening once, at `npx --no cockpit approve` in a terminal of their own,
outside the agent. A run that reaches a step only a person may take refuses with the step's code,
records the command in `.cockpit/local/pending-approvals` (machine-local, git-ignored) and says a
person must run `approve`. `approve` re-checks each waiting step against the current state, so it
never trusts the stored text, shows the fields that widen and the MCP servers a yes would enable, and
asks `Approve? [y/N, d = details]`. On yes, cockpit writes the MCP approvals into `[mcp.approved]` in
`cockpit.toml` itself and applies exactly what was shown. Nobody types or copies a hash. `n` clears
the step, and the agent raises it again if it is still needed; Ctrl-C or the end of input stops
`approve` and keeps that step and the rest. A step that fails after a yes stays, so the next
`approve` retries it, unless rerunning would redo nothing, as for an upgrade whose install finished
(its message says what to run instead); `n` drops it. One that fails before asking is dropped, and
the summary names the command that records it again. Detail lines that say what runs or changes are shown
whole; explanatory notes are cut to one line until the person answers `d`. `approve` also picks up an
unsynced widening edit that no sync has recorded. It is refused (`APPROVE_TERMINAL_REQUIRED`)
inside an agent tool's session, in CI, with `--json` and without a terminal.

| Decision | Who | Why |
| --- | --- | --- |
| A change to `cockpit.toml` that widens what agents may do (`GUARD_CONFIG_WIDENED`), including a new or changed MCP server or [overlay source file](extending.md#write-an-overlay), and the first sync after an upgrade that widens | a person, at `npx --no cockpit approve` | It widens what the agent may run, read or write; [Edits the guard has not applied](#edits-the-guard-has-not-applied). |
| Any other `cockpit.toml` edit, and `sync` | the agent | The edit does not widen; the agent's plain `sync` applies it. |
| `upgrade`, which installs a new cockpit release | a person, at `npx --no cockpit approve`; any other run records it (`UPGRADE_PERSON_REQUIRED`), whatever marks it as an agent's or a person's | It installs a new package version, with Safe Chain's minimum package age check waived for `@b00dea/cockpit` for that install only. |
| `reset --apply`, and a `stacks prune --apply` that deletes volumes | the agent where `[environment] seed` is declared and no widening is unsynced; otherwise a person, at `npx --no cockpit approve` | A seed brings the data back. Without one the refusal is `RESET_CONFIRMATION_REQUIRED`. |
| `setup --write-instruction-files` and `--write-instruction-pointers`, and `sync` removing a file it generated before and no longer generates | the agent | They write or remove cockpit's own output and sibling instruction files the agent may already edit. |
| Accepting, amending, answering, retrying and signing off a work order | the agent | The grade still judges the work, and retries are bounded. |
| An amendment that removes a criterion or gate, or that no model can judge under `checks` grading, or that follows a grade finding the agent's amendments lowered the bar; a signoff after such a finding or one that would leave another order's changes ungraded; acknowledging test weakening under `checks` grading | a person, at `npx --no cockpit approve` | Each lowers the bar the agent's own work is held to. |
| `browser drive` and `screenshot` without a person | on exactly where the data is isolated, see `[browser] request_preapproval` | On data that is not isolated, restored or reaches production, preapproval is refused. |
| Starting a profile that mounts an operator-gated sibling | a person | It touches live data or local hardware (`gate = "operator"` on the sibling). |
| A command the guard refuses for want of proof | the agent, by respelling it as the refusal says; or a `[[guards.allow]]` rule a person wrote | `[[guards.allow]]` covers [only a few of them](#the-default-allow-except-the-blocked-list). |
| Reading secrets and declared instances, writing guard controls | nobody | `secrets` and `guard-integrity` are fixed at `deny`. |
| Every other built-in refusal, such as a protected-branch push | nobody by default; a person moves it in [`[guards.rules]`](#rule-overrides) | A widening setting waits for `approve`. |
| Trusting Codex's hooks, trusting a workspace in Claude Code, signing in to a secrets provider | the person's own tool | `doctor` and `check` report missing Codex hook trust as `CODEX_HOOK_UNTRUSTED`; cockpit cannot observe the other two. |
| A required `work verify` job on the protected branch | CI | Its point is a run the agent does not control. |

### MCP servers

A harness starts an MCP server outside the guard, so a declared server stays disabled
(`MCP_NOT_APPROVED`) until a person approves it with the `approve` yes. The approval is
the server's name and the sha256 of its declaration in `[mcp.approved]`; a changed declaration needs a
new yes. `[browser]`'s playwright server is approved the same way. An agent may remove an approval or
narrow `[mcp.allowed_tools]`, since neither widens.

A local person step is best-effort: cockpit cannot tell a person from a program driving a terminal.
The enforced check is a required CI job on the protected branch, such as the
[`work verify` job](work-and-browser.md#who-passes-each-gate).

### Edits the guard has not applied

<!-- cockpit:ref path=packages/cockpit/src/guards/policy-change.ts --> Once `cockpit.toml` differs
from the configuration the guards were generated from, the guard compares it, with defaults applied,
to the copy sync keeps in `.cockpit/local/guard-config`. An edit that does not widen what agents may
do is judged as written: the guard applies the current configuration at once, so a new deny rule or
protected branch takes effect on the next call, and `check` reports the edit as
`GUARD_CONFIG_UNSYNCED` until sync records it; an agent's plain `sync` applies it. An edit that
widens is not applied: the guard keeps judging every call under the configuration last synced, as `.cockpit/local/guard-config` records
it, so the agent keeps working and the widened rule is not yet in force. While it waits, an agent's
`cockpit sync`, `cockpit upgrade` or `cockpit init --answers` is refused (`GUARD_CONFIG_WIDENED`), work-order commands, `test-run`
and the browser commands refuse while a `[work]`, `[testing]` or `[browser]` field is changed that way, and every refusal ends with a sentence naming the widened fields and `npx --no cockpit approve`.

Sync itself refuses to publish a widening that nobody confirmed (`GUARD_CONFIG_WIDENED`), whoever
runs it: a person runs `npx --no cockpit approve`, reads the screen and answers `y`. Sync judges
the exact bytes it publishes, so an edit made while it runs is judged too. An `init` rerun is gated
the same way. The first sync on a machine, before any guard is recorded, runs unattended. A linked
worktree nobody has synced has no record of its own, so its `cockpit.toml` is compared with the one
its main checkout last synced: an agent that adds a worktree and widens the file there is held by
sync, `check`, `reset` and work grading as in the main checkout. A record counts only where sync
recorded it, below the home directory, for that checkout and file; one a branch carries or an agent
copied there is passed over for the main checkout's, and where no recorded one governs, a change is
held as if none loaded. Cockpit cannot tell a person from a
program driving a terminal.

When `cockpit.toml` is missing, a link, unreadable or does not load, or loads but the guard cannot
build its policy from it, every call is judged under the configuration last synced, as with a
widening edit: nothing is held, the agent's `sync`, `upgrade` and `init --answers` are refused, and the agent repairs
the file with any tool. Only a missing or mismatched recorded copy, or one that no longer loads,
holds every guarded call until a person syncs: there is nothing to judge by. Without a recorded copy
that loads, as after an upgrade that changed the schema, `approve` asks for the yes saying
it cannot show what changed, lists every MCP server the yes leaves enabled, and the person reads
`cockpit.toml` itself. A guarded call is one a generated hook fires on: shell commands, file edits
and writes, and restricted MCP tools under Claude Code. A hold stops nothing else, so file reads and
unrestricted MCP tools continue.

A pull can bring a `cockpit.toml` and the files another checkout's sync generated from it. The guard
holds every guarded call then, since those files are not the ones synced here. When the pulled
configuration does not widen, the hold admits one command, run alone from the cockpit root: the sync it
prints, spelled with the Node and the cockpit the guard already runs, each by absolute path. When it
widens, a person approves it.

An edit does not widen only when every difference is one of these:

- descriptive or host-only fields: a sibling's `purpose`, `host_reason`, `toolchain`, `rebuild_inputs`
  and `instruction_pointer`, a gate's `changes` text, `cockpit.guide_cap`, `[ports]`,
  `environment.install_policies`, `environment.entrypoint_derivatives`, `environment.machine` and
  `docs.living`;
- timeouts that decide no verdict: a test stage's `timeout_seconds`, `work.verification_timeout_seconds`
  and `work.evaluator_timeout_seconds`. What times out never passes;
- a lowered `work.attempt_cap` or `work.wip_cap`;
- added agent tools and sibling operator gates;
- removed Compose files, Compose profiles and resettable volumes;
- removed guard allow rules, read paths, write paths and related checkouts; added guard deny rules,
  approvals, secret paths, protected branches, hosted database hosts and vendor endpoint hosts; guard
  rules moved toward `deny`; `external_reads` not moved to `native`;
- removed MCP approvals and narrowed MCP tool allowlists.

A changed overlay source file widens too, though `cockpit.toml` only names it: its text instructs agents
and can register hooks. The guard keeps judging calls as before, and `sync` refuses to publish the text
until a person approves it.

Every other difference widens. That includes any other change, in either direction, to `[work]` (grading included),
`[testing]` (whose stages `test-run` runs unprompted) and any change to `[browser]`; new or changed MCP
approvals, removed or expanded MCP tool allowlists, new guard allows or removed guard restrictions; a new sibling; a sibling's changed `dir`, `guides`, environment files or
derived MCP sources; and every command field, such as `environment.seed`. A field the classification
has no rule for widens too. A missing or mismatched copy of the generated configuration holds every
guarded call. `check` reports the same classification: `GUARD_CONFIG_UNSYNCED` as a warning,
`GUARD_CONFIG_WIDENED` as an error naming the fields.

Whoever runs it, sync refuses a guide that is, or links to, a `.env` or `.env.*` file, a file below
a `.secrets` directory or a declared environment instance (`PROJECTION_GUIDE_SECRET`), so a guide
never copies what the guard keeps from agents into the root `AGENTS.md`.

## Native adapter behavior

The [transport and adapter owner](../packages/cockpit/src/guards/harness-adapter.ts) translates a
decision without adding grants or weakening hard boundaries:

| Harness | Translation and adapter exit |
| --- | --- |
| Claude Code | Every decision exits 0; allow and every refusal, unavailable included, are carried in native decision JSON. Allow is answered only for a call the guard judged: a listed MCP tool, a call reaching outside the configured roots, and a call asking to leave Claude Code's sandbox get no answer, so Claude Code's own permissions decide them. |
| Codex CLI | Every decision exits 0; every refusal, unavailable included, is carried in native decision JSON. Allow gets no answer, since Codex rejects an allow answer as unsupported. |
| OpenCode | Its plugin hook can only throw or continue. Allow exits 0; every non-allow decision exits 2. |

Unavailable or malformed decisions are refusals on every target, spelled as deny decision JSON for
Claude Code and Codex and as exit 2 for OpenCode or a harness the adapter does not know, so adapter
exit 0 alone does not mean permission was granted. Claude Code prints the whole hook command before
the reason of a refusal that exits 2, which is why the adapter refuses through decision JSON there. Only
the hook command itself still exits 2, when it cannot reach the adapter, so the
generated Claude Code and Codex commands are one line that runs the committed guard script, which
holds the recovery text. Each takes the outermost directory at or above the session's that holds the
guard script, starting for Claude Code from `CLAUDE_PROJECT_DIR`, else the working directory, and
stopping at the nearest directory with a `.git` entry, so a linked worktree kept below its main checkout
runs its own guard once synced there, and until then the main checkout's, found from the worktree's Git files for a worktree kept beside it, which refuses a sync or upgrade run from the worktree's own install and names the bind; it blocks the call when more than one directory within that bound holds one, since
it cannot tell which is the cockpit's; a script that is missing or exits with any status but 0 or 2 blocks
the call with `cockpit guard failed (<status>); a person runs cockpit sync in a terminal`. The generated Claude Code and Codex registrations give the guard hook a
`timeout` of 30 seconds; a guard call starts a Node process, and Git where only Git can say what a
command reads or changes, which on a loaded machine can exceed Codex's 5-second default. Claude Code 2.1.325 ran the call when a hook timed out,
and refused it once the hook set `onFailure: "block"` (measured 2026-11-15), so the Claude Code
registration sets it; what Codex does when its timeout fires is not measured. The guard keeps its own
deadline of 25 seconds: a call still undecided then is refused (`GUARD_TIMED_OUT`), the guard stops
every process it started, and it starts nothing after. A synchronous stall inside the guard's own
process can still reach the Codex timeout, which may then fail open;
copied plans, failed transport, signals, oversized output, nonzero handler status and invalid JSON
become `unavailable`, refused as above. Lexical path normalization in this adapter does not itself verify
filesystem identity.

If an adapter is unavailable, no target-specific registration or read-only fragment is emitted; the
shared guard file may still be generated. What each harness is confirmed to enforce is in
[Capability states](harness-surfaces.md#capability-states).

## Prove the guard after a change

`guard prove` checks the generated hooks the way a harness runs them. It sends each probe as that
harness's PreToolUse payload to every hook command in `.claude/settings.json`,
`.claude/settings.local.json` and `.codex/hooks.json`, and reads back the answer. It judges probes;
it never runs them. Run
`./node_modules/@b00dea/cockpit/bin/cockpit.mjs guard prove --config cockpit.toml` after every upgrade
and after a change to `[guards]`.

The checkout's state changes some answers. A dirty guard control changes what `git stash`, `reset`,
`revert` or `worktree add` may write, and a branch's upstream decides where a bare `git push` goes. So
`guard prove` clones the committed cockpit and each sibling repository into a scratch directory, keeps
their layout, checks out a branch with no upstream, and links in `node_modules`. It copies your
working `cockpit.toml` in, committed or not, since the hooks in force were synced from it, and syncs
that clone for a scratch home. It commits what that changed inside the clone, so the clone's tree is
clean. The answers then depend on the commit and your configuration, not on the rest of your working
tree. When no valid clone
can be made, for example because nothing is committed yet or a sibling is not a Git repository, it
runs in your checkout and warns with `GUARD_PROVE_IN_PLACE`. The report then records the branch,
upstream and uncommitted files the answers depended on.

It always runs the standard probes in
[`prove-matrix.ts`](../packages/cockpit/src/guards/prove-matrix.ts). Each probe names the rule above that
sets its expectation. They cover secret files, credential stores, the declared database and vendor
hosts, protected and forced pushes, a live key and a placeholder key, guard-control and installed-code
writes, wrappers, case variants, and ordinary work that must run. Add your own commands with
`[guards] cases`, or with `--cases <file>` for one run. The file must be a `.json` file inside the
cockpit, outside the locations the guard protects and the names it keeps secret, and a refusal never
quotes its bytes. It is a JSON list:

```json
[
  { "id": "stash-clean", "command": "git stash", "expect": "allow" },
  { "id": "api-secret", "command": "cat .env", "cwd": "../api", "expect": "refuse" },
  { "id": "legacy-0042", "command": "make deploy" }
]
```

`cwd` is relative to the cockpit. `expect` is optional. `allow` matches an allow answer or no answer,
since a hook that answers nothing lets the call run. `refuse` matches a deny, or a hook that exits 2.
The report records the raw answer from each harness.

The report goes to `.cockpit/local/guard-prove/<cockpit version>.json`, which is ignored. It is
compared with the newest report another cockpit version wrote, so a rerun keeps flagging a regression
until the case is refused again. A case that is allowed now and was refused there, for the
same command, is a regression (`GUARD_PROVE_REGRESSION`), with or without an expectation. An earlier
report it cannot read is named (`GUARD_PROVE_PREVIOUS_UNREADABLE`) and left out of the comparison. A
mismatch (`GUARD_PROVE_MISMATCH`) is an answer that differs from its expectation, or a hook that
failed. The command prints one line for each, plus a count, and exits nonzero if there are any.
`doctor` warns when `[guards] cases` is declared and no report exists for the installed version
(`GUARD_PROVE_REPORT_MISSING`), and when that report failed, including a run that could not drive a
listed harness, or cannot be read as one (`GUARD_PROVE_REPORT_FAILING`).

OpenCode runs its guard from a plugin inside its own process. It has no hook command to drive, so
`guard prove` names it as not proved. `--real-sessions` prints the headless `claude -p` and
`codex exec` commands that would send each probe through a real session, and does not run them. Each
session is a paid model call that needs your login. The model also chooses whether and how to make
the call, so a session's answer is not a repeatable reading of the guard.

## Evidence

Static configuration, source inspection, synthetic fixtures, model self-report and silence do not
prove native enforcement. Each cell of the [capability matrix](capability-matrix.md) is measured by
driving the agent tool with a deliberately broken control file beside the real one, and is dated.

Missing evidence keeps a cell `instructed` or `unavailable`. It never relaxes a hard denial or
grants a permission. Switching defaults, deleting
fallbacks and publishing stay human decisions; a green source check or a generated reference does
not make them.
