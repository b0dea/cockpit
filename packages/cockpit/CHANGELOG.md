# @b00dea/cockpit

What changed in each release of cockpit, newest first, for someone deciding whether to upgrade:
what breaks, what to do about it, and what is new. Changesets writes each entry from the
changesets merged since the previous release. An entry that needs more than `cockpit sync` ends
with a line starting `Upgrade:`; the [changeset guide](../../.changeset/README.md) defines that
convention.

Versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html). The public surface a
major version protects is the CLI's commands and flags, the <!-- cockpit:ref consumer=cockpit.toml --> `cockpit.toml` schema, the generated
file layout, and the overlay contract. Deprecation and migration rules are in the
[release policy](../../docs/release-policy.md).

<!-- Changesets inserts each release above the first version heading, so this heading keeps the introduction above every release. -->

## 0.1.69

### Patch Changes

- 28e4d61: A call is no longer refused because a file appeared below `env/.secrets` while the guard was starting, as when a test run beside it saves a sign-in. The guard reads its files again, up to twice, and refuses only while they keep changing.
- 353f3de: A project can have the guard ask a person instead of refusing. `[[guards.ask]]` takes the same entries as `[[guards.deny]]`, and
  `[guards.rules]` takes `ask` for every rule but the fixed ones. Claude Code prompts with the reason; Codex and OpenCode, which cannot
  prompt from a hook, refuse the call. Nothing changes for a project that sets neither.
- 353f3de: A plain `rg` search of a repository with a `.secrets` folder or an `.env` file Git does not ignore is no longer refused: ripgrep skips hidden entries. It is still refused where the search asks for them, by `--hidden`, a glob or a file type, or an ignore file's `!` pattern does.

## 0.1.68

### Patch Changes

- 6f4d09e: The guard runs in OpenCode 2. The generated plugin was written for OpenCode 1, which version 2 does not load, so its tool calls went unjudged; one file now serves version 2 and 1.18.29 or newer. `cockpit doctor` also reads a version printed as `opencode v2.6.7`.
- 6f4d09e: The guard reads a patch header with spaces around the line or its path, as Codex and OpenCode do. It took ` *** Delete File: .env` after an added file for that file's text, and a trailing space for part of the name, so the patch reached a file the guard refuses.

## 0.1.67

### Patch Changes

- e67cc4a: The guard reads the command behind an assignment that appends or sets one element. It took `A+=1` in `A+=1 rm -rf .cockpit`, and `a.b=1` in `env a.b=1 rm -rf .cockpit`, for the program and judged nothing after it.
- e67cc4a: `[[guards.deny]]` takes `variable`, the name of an environment variable no command may set, such as one that switches sign-in off. `prefix` and `contains` see a program and its arguments, so neither could refuse `APP_OPEN=1 npm run dev`.
- 9efd6af: The guard stops refusing everyday commands that read no secret and lose no work.
  
  - An SSH key named only as the identity `ssh`, `scp` or `sftp` signs in with follows a new rule, `ssh-keys`, left to the agent tool's own permissions by default; a person sets it to `allow` or `deny` under `[guards.rules]`. Reading, copying or printing the key stays refused.
  - A lone `//`, a comment or jq's alternative operator, is no longer read as the root directory in shell text the guard does not parse.
  - A command `ssh` runs on another machine is no longer judged as if its paths were on this one.
  - Every linked worktree of a sibling is a root, as the documentation says, not only the checkout `cockpit use` recorded, and the sibling's instances and secret paths are protected there too.
  - `rg` without `--hidden` is not refused for a secret inside a repository nested in a hidden directory, such as an agent's own worktree.
  - A merged branch can be deleted in the call that removes its worktree.
  - `git add 'src/app/[id]/page.tsx'` works after another command in the call: the guard judges each path the brackets can match. `git add -f` with a pattern stays refused.
  - `docker manifest inspect`, a folder outside the roots named beside shell the guard does not read, a quoted `sed` script, `scp` of several files to another machine, and `.env.test.example` and its like are answered for what they are.
  - A folder name such as `[[...slug]]` no longer fails the call with `SyntaxError`.
- 7cb7731: `cockpit up` starts a stack whose service has an optional dependency (`required: false`) on a service no active profile starts, as Docker Compose does. A service it cannot read, for a missing dependency or an unnamed volume, is named with what to change; `up` said only that "readiness authority is unavailable".
- 6f6dee6: `work verify` recognises a closed order's decision after a merge changes its number. The new record must uniquely match the filename suffix, retain the full title and cite the order.

## 0.1.66

### Patch Changes

- 39f5d93: A cockpit command that only reads, such as `check`, can start in a directory outside the cockpit's repositories. The guard refused every such call with "Guard policy is incomplete or malformed."

## 0.1.65

### Patch Changes

- a036ef6: The guard no longer refuses the command it names for deleting a merged remote branch when the repository lies outside the cockpit: it asks that repository's origin, then leaves the call to the agent tool. A refused deletion or force push run with `git -C <directory>` now names that directory in the command it suggests.

## 0.1.64

### Patch Changes

- a8210f6: The guard refuses `ls -A | xargs cat` where the directory holds an environment file or a secrets directory. `ls -A` names hidden files, and it let the reader open each one. A plain `ls | xargs cat`, which names none, stays allowed.

## 0.1.63

### Patch Changes

- 19c2372: The guard reads what follows `cd repo;` as running in that directory when it is there and nothing earlier in the call may have removed it. It also judged the command where the shell had been, so `cd app; git switch develop` was refused for a branch the cockpit itself does not have.
- 19c2372: The guard judges a merge, checkout or reset in a repository outside the cockpit and its siblings by what it would write there, as it does inside them. It refused every one of them, a plain `git merge --ff-only origin/main` included.
- 19c2372: Agents can write their own notes where several Claude Code accounts share one `projects` directory through a link. The guard knew only the account's own home, and refused the memory directory as an agent tool's configuration.
- 19c2372: The guard lets a command read `/dev/null`, remove a symbolic link, whose target it leaves alone, and search the agent's own notes, which it could already read one by one.
- 19c2372: `cockpit pull --worktrees` fast-forwards every linked worktree of the cockpit and its siblings too, each to the upstream of its own branch, under the same checks as the checkouts themselves. A repository is fetched once however many worktrees it has.
- 19c2372: A session whose own temporary directory is gone, as after a restart, no longer has reads near it refused as leading through a link.
- 19c2372: With `outside-write = "allow"`, the guard stages files in another repository after any earlier step of the call, judging each file Git lists and each name given. `R=../other; cd $R && git add notes.md` was refused where `cd ../other && git add notes.md` was not.
- 19c2372: The guard reads `${name% *}`, `${name/ /_}` and `${name+set}`, whose text it can see runs nothing. A call that held one was judged as a form it could not read, which refused `curl -o /dev/null` and other harmless parts of it.

## 0.1.62

### Patch Changes

- 7b6d27a: The guard lets a read-only Git command search the whole checkout with something left out, as in `git grep word -- . ':!docs'`. It refused the `.` because an exclusion beside it was not read.
- 7b6d27a: The guard lets a read-only Git command name a folder in another repository, as in `git -C ../other grep word -- docs` or `git -C ../other log -- src`. It refused the folder while allowing the same command over the whole repository. One that would print a tracked secret stays refused.
- 7b6d27a: `pull` and `setup` sign in to private HTTPS repositories with your own Git configuration, such as the credential helper `gh auth setup-git` adds. Before, they ignored it, so `pull` skipped every such checkout with "could not read Username" and `setup` could not clone one. They still never prompt and never run Git hooks.

## 0.1.61

### Patch Changes

- 6a66de8: `up --profile <name>` starts the whole stack after `reset`. It refused before, saying a service was no longer running healthy, although `reset` had removed every container.

## 0.1.60

### Patch Changes

- 90b14a8: `cockpit approve` in a linked worktree that installs its own cockpit names that worktree's own `sync` when no step was queued,
  as after a person installs a new release or edits `cockpit.toml` there. It named an approve of the older cockpit the guard is
  bound to, which cannot sync that worktree or read settings the newer release added.
- 3d3d010: The guard refuses `pax` archiving or copying a folder that holds an environment file or a secrets directory, as it does `tar`,
  `ditto` and `rsync`. It judged only the file `pax` wrote.
- eb82638: The guard reads the branches of a repository outside the cockpit before it judges them. There an agent can now delete a merged
  branch with `git branch -D`, as after a squash merge, and amend a commit on a work branch; every such call was refused as unpushed
  work or an unreadable branch. `git branch -D @{-1}` is judged as the branch it stands for, where the guard took it for one that does
  not exist and let it go.
- f7b322c: `work status` shows where an open work order stands: how many steps of the checklist in its body are ticked, the next one, and its
  latest five notes. The work skill keeps that plan, puts evidence and history in the order's own folder, and never reuses an ID.

## 0.1.59

### Patch Changes

- 1956913: `approve` records an MCP server as `sha256:<hex>` in `[mcp.approved]`, so secret scanners stop taking the checksum beside a
  server's name for its API key. Approvals recorded as bare hex still count.
- 1956913: The guard refuses fewer harmless commands beside shell it cannot read: a quoted `grep` or `rg` pattern is text, not commands, and
  `cat`, `grep` or `ls` may name the installed cockpit. `bash -n <file>` and `[ -f <file> ]` run, and the word `cockpit` after a
  script of yours is that script's argument, as a folder of that name after `npm --prefix` is only a folder.
- 1956913: The guard judges a `for` loop over literal words once per word, so `for d in ../api ../web; do git -C "$d" status; done` runs and
  a word that names a secret, a guard file or a protected branch is refused inside the loop too.
- 1956913: An agent may run `docs check`, `env keys`, `env siblings`, `env stack`, `ps` and `work status` on another cockpit's configuration, as it
  already may `check` and `doctor`. Commands that write or start anything there stay a person's.
- c066215: `setup`, `doctor` and `up` accept an environment file that sets a key twice, as when a person adds an override further down,
  and take the last line, as Compose does. A key repeated in a template is still refused.
- 1956913: Where a person set `outside-write = "allow"`, an agent may also stage and commit in a repository outside the cockpit. Every file Git
  lists for the command is judged by its name, so an environment file or a secrets directory there still stops it.
- 1956913: `down` and `sleep` stop a container whose service was removed from the Compose files while the stack ran. Before, both failed because it
  was still running, and `up` refused to replace the stack.

## 0.1.58

### Patch Changes

- 067738e: `doctor` and `preflight` no longer fail on a key an environment file holds and its template lacks, such as a token for a
  person's own tool. They still fail on a key the file is missing, which `setup` adds.

## 0.1.57

### Patch Changes

- 59f613d: A template can mark a value only a person has with `{fill}`, as in `API_KEY={fill}`. `up` then names the keys still to fill
  in before it starts anything, instead of starting a service that can never become healthy.
- 2de3a60: `up` asks for a `{fill}` value only when a service it starts reads it, so a key only an opt-in profile needs does not hold
  up the others.

## 0.1.56

### Patch Changes

- 83e1f7a: Adopting a repository that already has agent files takes fewer rounds.
  
  - The first `sync` names every file and every link in its way in one refusal, each with what to do about it, instead of one
    per run.
  - `init` lists the skills and subagents a team already has, and an `opencode.json` that needs renaming, before it writes
    anything.
  - An `opencode.jsonc` that sets `$schema` no longer stops `sync`. One that sets `permission`, `mcp` or `instructions`, or
    holds comments, is refused with the keys named and where their content belongs.
  - A `[[surfaces.overlays]]` entry may leave out `sources` when its text is the one file its feature and name place, such as
    `rules/<name>.md` or `skills/<name>/SKILL.md`.
- 0818b67: `[mcp] sources` names MCP declaration files the cockpit repository itself keeps. Before, only a sibling could declare a
  server, so a team's shared servers had to live in one product's repository. Each server still waits for a person's approval.
- e884a72: A `[[guards.deny]]` rule can refuse a program given one of several words, wherever its options put them:
  `prefix = ["kubectl"]` with `contains_any = ["delete", "apply"]` refuses `kubectl -n shared delete pod x`, which
  `prefix = ["kubectl", "delete"]` lets through. Rules without `contains_any` work as before.
- 7d4e454: `sync` and `check` name every MCP server that waits for approval in one warning, instead of one long warning per server.
- 5c27207: More existing Compose stacks start without being rearranged.
  
  - `mount = "optional"` on a `[[sibling]]` lets any service bind-mount the checkout and requires none to. `profile:<name>`
    names one profile, so a checkout shared by an app, its worker and its admin site, each under its own profile, was
    refused in two of them.
  - A job no other service waits for, such as one that creates a bucket, is declared with the label
    `dev.b0dea.cockpit.job: "true"`. Before, `up` refused it after it had finished successfully, unless some service was made to wait for it.
  - `check` no longer reports `${IMAGE:-name@sha256:...}` as unpinned, and the image it suggests for a tagged default is one
    you can copy.
  - Changing a sibling's `mount` no longer waits for a person: agents may edit every declared sibling whatever its mount. A
    sibling with `gate = "operator"` still does.
- 38b25e1: More of what a team's own launcher worked out can move into the declaration.
  
  - `[environment] prepare` is a command `setup` runs last, for files a template cannot hold: a key pair, a test key from a
    sibling, or values Varlock resolves. A new worktree then needs only `setup` and `up`. A person confirms the declaration.
  - Compose files can tell which profiles are active: `${COCKPIT_PROFILE_BILLING:+http://billing:3000}` has a value only while
    the `billing` profile runs.
- 7d4e454: `setup` recognises a declared repository however a checkout was cloned. It refused an `acquire = "auto"` checkout cloned
  over SSH where `cockpit.toml` names the HTTPS address, and rewrote the origin of an `acquire = "manual"` one. An HTTPS
  origin that names an account, such as `https://someone@github.com/team/api.git`, now also counts for `use` and the Git
  comparison `doctor` reports.
- 7293909: Removing an entry from `environment.mounted_paths` no longer waits for a person: it only narrows what containers may mount.
- b57dd53: Rules can be read when they are needed instead of loading into every session. Give a rules overlay `paths: ["db/**"]`,
  `when: running a migration`, or both in its frontmatter, and **AGENTS.md** holds one line that names the work and the file.
  Before, `paths` was ignored and the rule loaded everywhere, `globs` was refused, and a team with many rules passed the
  32 KiB of **AGENTS.md** that Codex reads. `paths` is the key Claude Code uses, so files from `.claude/rules` move over as they are.
  
  `agent-instructions = "allow"` under `[guards.rules]` lets agents publish new and changed rules, skills and agents with
  `sync` themselves. It stays `deny` until a person sets it. Hooks, and text that registers hooks or runs a command as it loads,
  always wait for a person.
- a943131: A session an agent tool opens in a worktree inside the cockpit, as `claude --worktree` does, works with the main
  checkout's siblings. Before, `../api` named a path among the worktrees: the guard could not be bound, `sync` and `check`
  refused, `setup` cloned a second copy there and `up` mounted a directory that did not exist. A checkout beside the worktree
  and one `cockpit use` recorded still come first. `doctor` names each sibling served this way
  (`SIBLING_FROM_MAIN_CHECKOUT`).
  
  A linked worktree elsewhere that lacks a sibling now uses the main checkout's too, where `setup` cloned it a copy before. Clone
  the sibling beside the worktree, or run `cockpit use`, to give it its own.
  
  `sync` now also takes back the Claude Code directory grant cockpit added for a sibling that `cockpit.toml` no longer declares.
- 38b25e1: A product's own scripts can find this checkout's stack and siblings.
  
  - `cockpit env stack` prints the leased ports, the local URLs and each sibling's checkout as lines a shell evaluates, in
    about half a second and without starting or holding the stack. It exits 2 where this checkout holds no stack, so a
    script cannot fall back to the base ports and reach another checkout's.
  - `cockpit env siblings` prints only the checkouts, for a script that needs no stack.
  - `session`, the seed and every `test-run` stage also get each `[[sibling]] var`, naming the checkout `cockpit use` serves.
    Before, a script had to guess it and could read the main checkout's code.
  - A `[[sibling]] var` may no longer be a name that steers Git, the home directory or cockpit itself, such as `GIT_DIR`.
    `sibling add` picks another name for a repository called `git`.
- 2960144: `up` starts services that wait for nothing side by side, so their health checks run at the same time. It started each one
  only after the one before it was healthy, which made waking a sleeping stack of ten services take about a minute.
- 7293909: `setup` in a linked worktree fills an environment file with what a person already filled in the main checkout's, such as a
  vendor's test key. Before, the worktree got the template's placeholder and its stack waited for a person. Values the template
  generates are still made fresh.

## 0.1.55

### Patch Changes

- 8c8d357: `cockpit up --profile <name>` adds a Compose profile to a running stack. It starts the profile's services and leaves the
  running containers alone. Before, it refused and asked for `down` first, which stopped every other service to start one
  more. It still refuses when another session holds the stack or when anything the stack started from has changed.
- d6c7f04: Agents may edit every declared sibling. `sync` granted Claude Code, Codex and OpenCode only the siblings the stack mounts by
  default, so an agent met a prompt or a sandbox refusal in one declared with `mount = "none"` or under a profile, though the
  guard allows work there. Each declared sibling is now granted, and **AGENTS.md** names those whose guide is not copied into
  it, to be read before an edit there.
  
  Upgrade: `sync` adds the missing grants to the generated tool settings; review them in the diff.
- dd28cf7: `cockpit pull` can check a fetched commit before a checkout moves to it. Declare a command:
  
  ```toml
  [pull]
  check = { argv = ["bash", "scripts/scan-revision.sh"], timeout_seconds = 60 }
  ```
  
  It runs after the fetch, for the cockpit and each sibling that would move, with the checkout's path, its current
  commit and the fetched commit as arguments. Exit 0 fast-forwards to exactly that commit. Anything else, a timeout
  included, leaves that checkout as it was, reports `PULL_CHECK_REFUSED` and makes `pull` exit nonzero, while the other
  checkouts still move. Adding, changing or removing the check waits for a person. Without a `[pull]` table, `pull` moves
  the same checkouts as before, except that it refuses with `GUARD_CONFIG_WIDENED` when it cannot compare `cockpit.toml`
  with the configuration last synced, since the edit may have removed a check.
  
  A failed command's quoted output now leaves out a line that was cut, instead of printing the rest of it: that rest could
  be a secret whose field name was cut off.
  
  `environment.seed` takes a program by a path relative to the cockpit, such as `./scripts/seed.sh`, as the check does.
- 8c8d357: A stack whose Compose files read variables from a dotenv file can start. `environment.env_files` lists the files that
  `docker compose --env-file` would take:
  
  ```toml
  [environment]
  env_files = ["env/.env.shared", "env/.env.local"]
  ```
  
  A leased port or a sibling variable still wins over a file. cockpit records the names and a digest, never a value. `down`
  works after a file is gone.
  
  A `${VAR}` that nothing sets is now named: `check` and `up` report `COMPOSE_VARIABLE_UNRESOLVED` with the variable and the
  Compose file, where `up` used to say only that the plan held unresolved data. A variable in a comment, or written with
  `${VAR-default}` or `${VAR:+value}`, no longer counts as unresolved.
  
  When a service fails to start while a Compose profile is active, `up` shows its last log lines again instead of `failure
  logs are unavailable`.
- d6c7f04: The guard refuses fewer everyday commands, and sees through more disguised ones.
  
  - It follows a plain variable for the whole call, so `S=build; npm test > $S/log.txt` and `W=app; cd "$W" && ls` are judged
    by the path they name. Before, such a call was unread shell, and a word elsewhere in it could refuse it. A secret spelled
    in two parts, such as `F=app/.e; xxd "${F}nv"`, is now refused.
  - `export GH_TOKEN=$(gh auth token)` runs where only `gh` uses the variable. Naming it again in the call is refused.
  - Downloaded text can feed a program the command holds: an `awk` or `python3 -c` program written out, or a script by path.
  - A refused `git add 'src/[id]/page.tsx'` names the spelling that works, `':(literal)src/[id]/page.tsx'`.
  
  Two rules in `[guards.rules]` open what was fixed. `unproven` covers commands refused only because the guard could not tell
  their effect, such as merging a branch the same call fetched. `agent-settings` covers agent tool settings and hooks in a
  sibling repository. Both stay `deny` until a person sets them. The cockpit's own settings and the guard stay refused.
- 8c8d357: `setup` can fill in the throwaway secrets a local stack needs, so a project no longer writes a script for it. In a
  tracked environment template, a token in a value becomes fresh random bytes when the instance is created:
  
  ```dotenv
  SESSION_KEY={generate:hex:32}
  WEBHOOK_SECRET=whsec_{generate:base64:32}
  ```
  
  The stack's own env files can have a template too. `setup` creates the instance and any directory it needs, such as an
  ignored `env/.secrets`, and the guard keeps agents out of it as it does for a sibling's:
  
  ```toml
  [environment]
  env_files = [{ template = "env/stack.env.example", instance = "env/.env.local" }]
  ```
  
  When a template gains keys, `setup` now appends exactly those keys to an existing instance and lists their names. It
  changes no line that is there. Before, it left the instance alone and `doctor` reported the missing keys. `setup` now
  refuses, naming the line, where an existing instance repeats a key or spreads a value over several lines, because it
  cannot tell which keys are missing. `doctor` already failed on most such files, and now also fails where a line inside a
  quoted value looks like a key of its own. No generated value is printed or recorded.
  
  `setup` now refuses an instance Git already tracks with `SECRET_FILE_TRACKED`, because an ignore rule does not keep that
  file out of a commit. It also refuses, naming the file, a template it cannot read and a file larger than cockpit reads.
- 272f1ed: A new guide, *Give agents a browser*, sets up a clean browser per checkout with settings cockpit already has: agents sign in as test users, and the guard refuses commands that open a person's own browser or read a saved sign-in. The setup procedure offers it for a product with a web interface.
  
  The environment guide now shows how to give a feature its own checkout and running stack.
- 8c8d357: `up` accepts a job: a service that runs once and exits, such as a migration or a bucket setup. Before, any container
  that exited failed the start, even with status 0, so a stack with an init job could not come up at all.
  
  A job is a service another one waits for with `depends_on: { <job>: { condition: service_completed_successfully } }`.
  `up` waits for it to finish and counts exit status 0 as ready; any other status refuses with its last log lines.
  `preflight`, `doctor` and a later `up` accept the finished job, `restart --service <job>` runs it again, and `check` no
  longer asks for a healthcheck on one. A service that exits while nothing waits for it to finish is still refused, and the
  refusal now says how to declare a job.
- 8c8d357: A Compose service can bind-mount the cockpit's own files, such as a stub's sources, a proxy configuration or an entrypoint
  script. List them:
  
  ```toml
  [environment]
  mounted_paths = ["stubs", "proxy/Caddyfile"]
  ```
  
  Before, the choices were `generated_host_paths`, which `reset` deletes, or a sibling row for the cockpit itself, which in a
  linked worktree names another checkout. A listed path may be bound by any service, whole or in part, and need not be; one
  that leads out of the cockpit through a symbolic link is refused.
- 1f78585: `sync` now writes up to 1024 surface files, counting each tool's copy of every skill file, so a team with many
  skills and reference files is no longer refused. A set past a limit is refused with the count, the limit and what
  to shorten.
  
  Where a destination is a symbolic link or runs through one, has a file where a directory is needed, or cannot be
  read, `sync`, `check` and `init` now name that path, say why and how to fix it. cockpit still follows no link.
  
  A skill's description may be up to 1024 characters, as the Agent Skills specification allows. The limit was 512 bytes,
  which refused skills installed as their authors published them.
- d6c7f04: A `[[sibling]]` can now declare its own `protected_branches`, which replaces `[guards] protected_branches` in that
  repository. A push to `main` can be ordinary work in the cockpit and still be refused in a product repository, where it
  deploys. An empty list protects nothing there, and a cockpit that declares no sibling list keeps the guard it has.
  
  - The guard judges each Git command by the repository it acts on, through `git -C`, `cd`, a link, a linked worktree or
    the checkout `cockpit use` chose.
  - Where it cannot tell, as for another remote than `origin`, a push by URL, a `gh api` write or an undeclared clone, a
    branch protected in any list is protected, and the refusal names the spelling that works.
  - A list that leaves out a branch protected there before waits for a person at `cockpit approve`.
  
  `sync` now refuses a protected branch written as `refs/heads/main`, which protected nothing. `git branch -D main`, where
  `main` is not protected, no longer counts `main` itself as a branch that holds its work.
  
  Upgrade: if `[guards] protected_branches` names a branch as `refs/heads/<branch>`, write it as `<branch>`, then run `cockpit sync`.
- 2084f87: Codex now refuses a tool call when the guard hook times out. Until now it ran the call, because only the Claude Code hook set `onFailure: "block"`. Measured with Codex 0.180.0; versions before 0.173.0 ignore the setting and still run the call.
  
  Upgrade: update Codex, run cockpit sync and commit the result, then each person runs `cockpit doctor` and trusts the guard hook once more in the directory it names; until then Codex skips the changed hook. In a linked worktree, Codex reads the hook of the original checkout, so upgrade that one first.
- a8df6c4: `doctor` and `check` now warn when the installed OpenCode does not run the guard. cockpit's guard for OpenCode is a version 1 plugin, and OpenCode 2 does not run those, although it keeps the same command name and plugin directory. With `opencode` in `[surfaces] tools`, `OPENCODE_GUARD_UNSUPPORTED` names the version found. Use OpenCode 1 with cockpit until the guard supports version 2.
- 8c8d357: `check` warns with `COMPOSE_VOLUME_NAME_SHARED` about a Compose volume with a fixed `name`. The first stack to create it owns
  it, and `up` failed in a second worktree with only Compose's warning to go by.
- 2d946a1: `test-run` now says which code it tested: `result.tested` lists the commit and the number of uncommitted files of the
  cockpit's repository and of every sibling. A gate that needs the stack also warns with `STACK_INPUTS_CHANGED` when a
  served checkout, a lockfile or a declared rebuild input changed since the stack came up, as `doctor` already did. No
  verdict changes.

## 0.1.54

### Patch Changes

- 09e8146: An upgrade no longer gets stuck in a linked worktree whose main checkout runs an older cockpit. When a person runs
  `cockpit sync` in a terminal and `cockpit.toml` widens what agents may do, sync now shows the change and applies it on
  yes, and so does the sync at the end of an approved upgrade. Where the approve line could not work, the messages print the
  worktree's own `sync` line instead.
  
  The guard now also refuses an agent's `sync` or `init --answers` that names another checkout of the repository whose
  `cockpit.toml` holds such a change. An agent may queue an `upgrade` while one waits, since that only leaves the step for
  you to approve.

## 0.1.53

### Patch Changes

- 5c2ec00: cockpit no longer drives a browser. `browser drive`, `browser screenshot`, the `cockpit-browser` skill and
  the `[browser]` table are gone, and so are `environment.addressing` and `environment.authentication`, which
  only those commands read. `cockpit.toml` still loads with them and `sync` works, but `check` fails, naming each,
  until you delete them.
  
  - **Prove work in a browser** with the product's own browser tests, declared as a `[testing]` gate.
  - **Let agents drive a browser** through your own MCP server, listed in a sibling's `derives.mcp_sources`, or
    a skill added as a surface overlay. An approved `playwright` server is now published as declared, like any
    other server.
  - `init` no longer asks how the product is reached and signed in to, and `environment.test_data` takes
    `seeded_data` alone.
  
  Upgrade: delete `[browser]`, `environment.addressing` and `environment.authentication` from cockpit.toml, with each `environment.generated_host_paths` entry only the browser used, then run `cockpit sync`. Take a stack that was running before the upgrade down and up again, because this release records a stack's identity differently, whether or not you declared a browser. Remove `posture` and `signed_in_users` from any init answers file, and `browser drive` and `browser screenshot` from scripts and work-order checks.
- 5c2ec00: Five `[guards]` keys are gone: `external_reads`, `read_paths`, `related_checkouts`, `[[guards.allow]]` and
  `[[guards.approve]]`. A cockpit that set none of them keeps the guard it has. In one that did:
  
  - **`read_paths`:** no answer changes. The agent tool's own permissions already decided those reads.
  - **`external_reads = "grant"`:** a read or search through a link that leads outside the cockpit is now left
    to the agent tool, unless the link leads to a secret, which is refused.
  - **`related_checkouts`:** a listed checkout is now like any other directory outside the cockpit. Git commands
    and searches there are left to the agent tool's own permissions instead of being refused. Writes there are
    refused unless `write_paths` or the `outside-write` rule admits them. Secrets, agent settings, Git's own
    files and pushes to protected branches are judged there as before.
  - **`[[guards.allow]]`:** `git clean` and commands that list credentials, such as `git config --list`, are
    refused again. Set `git-clean` or `credential-stores` to `"allow"` in `[guards.rules]` to admit them.
    Every other command that no rule refuses ran without the entry.
  - **`[[guards.approve]]`:** the listed commands now run without a prompt. To stop one, list it in
    `[[guards.deny]]`; to be asked first, add an ask rule to the agent tool's own permissions.
  
  The guard also answers these commands correctly now. It no longer refuses:
  
  - `git diff --relative=<dir>` where only a file outside that directory is protected
  - a reader over a glob that can match only environment templates, such as `cat .env.ex*`
  - `awk '/\.env/' README.md`, where the pattern only mentions the name
  - a command behind `varlock run --`, or `sh -c` around one, when the bare command would run
  - `git worktree remove --force` of a sibling's worktree kept beside the sibling, when it holds no uncommitted changes
  - `cd` by plain name under Codex into a checkout below `.claude/`
  
  And it now judges as their plain form:
  
  - `git grep -f -`, which could print a protected file
  - the program that `yarn --cwd <dir> <program>` or `bun <program>` runs
  
  Upgrade: delete `external_reads`, `read_paths`, `related_checkouts`, `[[guards.allow]]` and `[[guards.approve]]` from `cockpit.toml`, move any `[[guards.approve]]` command that must not run unasked to `[[guards.deny]]` or the agent tool's own ask rules, then run `cockpit sync`.
- 5c2ec00: `sync` no longer writes an `evaluator` subagent for your agent tools. It served the removed `subagent`
  grading mode, and no grade counted its answer. `independent` grading is unchanged: cockpit gives the
  evaluator's instructions to the process it starts.
  
  The next `sync` deletes `.claude/agents/evaluator.md`, `.codex/agents/evaluator.toml` and
  `.opencode/agents/evaluator.md`. If a `[[surfaces.overlays]]` entry replaces `evaluator`, delete its `replaces`
  line to keep your own subagent.
- 5c2ec00: A surface overlay names its files instead of repeating their text. `sync` reads each `path` under `[[surfaces.overlays.sources]]` from `cockpit/overlays/` beside `cockpit.toml`, so you review an ordinary Markdown or JSON file and its diff. `check` fails once a file changes, until `sync` publishes it, and a changed file still waits for a person's `npx --no cockpit approve`.
  
  `bytes` and an overlay's `source` are gone: `cockpit.toml` still loads with them, but `sync` refuses until every overlay file exists, and `check` fails until you delete the keys. When each file holds exactly the text its `bytes` held, the next sync needs no approval.
  
  Upgrade: for each overlay source, save the text in `bytes` to `cockpit/overlays/<path>` beside `cockpit.toml`, delete `bytes` and the overlay's `source`, then run cockpit sync.
- 5c2ec00: Removed settings nobody set, and made `logs` a plain read of Compose's logs.
  
  - `environment.entrypoint_derivatives` is gone. Each leased port still has its local URL as `COCKPIT_ENTRYPOINT_<NAME>`;
    set any other address, such as a callback URL, in your own product configuration.
  - `mount = "host"` and `host_reason` are gone. Use `mount = "none"`; a comment can say why the sibling stays out.
  - `ports.count` is gone: 27 stacks can always run side by side. `ports.step` stays.
    A base too high for 27 stacks is refused when `cockpit.toml` loads; lower the base or the step.
  - `logs` shows `docker compose logs` for one service, with secrets redacted. `--follow` is gone. `--json` returns
    `service` and `lines`. Output past 1 MiB is refused; lower `--tail`.
  
  Upgrade: delete `environment.entrypoint_derivatives`, `ports.count` and `host_reason` from `cockpit.toml`, change
  `mount = "host"` to `mount = "none"`, drop `logs --follow` from scripts, then run `cockpit sync`.
- 5c2ec00: Setup is smaller: commands and settings nobody used are gone, and a changed `init` answer simply counts.
  
  Delete each of these from `cockpit.toml`. They are ignored until you do, and `check` fails with one message that names them all:
  
  - **`cases` under `[guards]`:** only `guard prove` read it.
  - **`decisions_index` under `[docs]`:** `work decide --record` no longer appends to an index, and `docs check` no longer compares one with the records. Link a new record from your index yourself.
  - **`spec` and `route` in a testing stage's `select`:** use `file` or `test`. `test-run --select` and a work order's `check` take only those two kinds.
  
  Deleting the keys does not widen what agents may do, so `sync` applies it without a second approval.
  
  Delete these commands from scripts:
  
  - **`cockpit guard prove`:** `cockpit check` still reports a changed guard file. Reports under `.cockpit/local/guard-prove/` can be deleted.
  - **`cockpit adopt --import-guard`:** declare what your older hook refused as `[[guards.deny]]` entries. Settings kept under `cockpit/adopted/` work as before.
  - **`cockpit init --reset-answer` and `--accept-reset`:** change the value in the answers file and rerun `init --answers <file>`. Until `cockpit.toml` is written, the file's value replaces the recorded one, and the answers after it are taken from the file again. After that, change the value in `cockpit.toml` itself.
  
  In an `init` answers file, `"derived"` is the only mark `[provenance]` takes. Delete `"human"` and `"agent-default"` marks. `cockpit.toml` no longer gets a `# Not stated by a person` comment: review the answers in its diff.
  
  An `init` that an older version started and did not finish cannot be resumed by this one. Finish it before upgrading.
  
  Upgrade: delete `cases` under `[guards]`, `decisions_index` under `[docs]`, and `spec` and `route` under `select` in `[testing]` stages from `cockpit.toml`, then run `cockpit sync`.
- 5c2ec00: cockpit sets up Claude Code, Codex and OpenCode, and three little-used commands and flags are gone.
  
  - Cursor and Grok Build are no longer set up: neither ever had a guard, and nobody had confirmed they load
    the files. Delete `cursor` and `grokcli` from `[surfaces] tools`; `cockpit.toml` is refused until you do.
    The next `sync` deletes the files cockpit wrote for them.
  - `tool add` and `tool remove` are gone. Edit the `[surfaces] tools` list and run `sync`, which writes an
    added tool's files and deletes a removed tool's. Dropping a tool still waits for `approve`.
  - The sibling instruction pointer is gone. Delete `instruction_pointer` from every `[[sibling]]`, and drop
    `--instruction-pointer` from `sibling add` and `--write-instruction-pointers` from `setup`. `sync` still
    copies sibling guides into the root `AGENTS.md`, and `setup --write-instruction-files` still makes a
    sibling's own guide load in every tool. If `setup` wrote a block between
    `<!-- cockpit:instruction-pointer:start -->` and `<!-- cockpit:instruction-pointer:end -->` in a
    sibling's `AGENTS.md`, delete it by hand.
  
  The Codex hook is unchanged, so Codex does not ask you to trust it again.
- 5c2ec00: Upgrading cockpit takes one approve and no editing of `cockpit.toml` first.
  
  - Every line that hands a person the approve now gives the one that works there. In a linked worktree the
    guidance named `npx --no cockpit approve`, which approve then refused with `APPROVE_COCKPIT_UNBOUND`; under
    Safe Chain it left out the age exemption.
  - A key a release removed no longer stops commands. It is ignored, `sync` warns once with every such key
    (`CONFIG_KEYS_REMOVED`), and `check` fails and names them until you delete them. This covers the
    removed `cockpit-install` guard rule too. A key cockpit never had is still refused.
  - An unsynced `cockpit.toml` edit is part of the upgrade's step in approve: you see what it widens and answer
    once. It used to be a second step that failed after the upgrade had already applied the edit.
  - `init` says which command to run again when the agent tools changed since the recorded run
    (`INIT_STATE_STALE`).
  
  Queue an upgrade with `upgrade <version>`, then run the approve line it prints, once.
- 5c2ec00: Work orders are smaller: a contract, a check, a grade and a close. Order records written by earlier
  releases still read as they are.
  
  - **Grading has three modes: `independent`, `checks` and `off`.** `subagent` and `self` are gone, with
    `work grade --from-subagent`, `--verdict` and `--note`. If `cockpit.toml` names either, choose one of the
    three; `independent` still works with one agent tool, as a separate run of it. An order already closed
    under a removed mode stays closed as its record says. One still open is graded again before it closes as done.
  - **Delete these from `[work]`:** `attempt_cap`, `wip_cap`, `verification_timeout_seconds`,
    `evaluator_timeout_seconds` and `evaluators`. An order may be graded unmet 8 times, 3 accepted orders may
    be open at once, a criterion's check command may run for 30 minutes and a grading run for 15. The tools
    `[surfaces] tools` lists grade, one other than the tool doing the work first; `--evaluator <tool>` picks one.
  - **`work retry` is gone.** The 8 attempts are what an order could reach with it.
  - **`work recover` is gone.** The next `work` command takes over the lock a crashed one left, once its
    holder is shown gone from this machine. When that cannot be checked, the refusal names the file to remove.
  - **A decision takes one command:** `work decide --work-order <id> --text "<title>" --record`, or
    `--record-file <path>` to cite a record that exists. `work note --decision`, and `work decide` with
    `--decision`, `--none` or `--reason`, are gone; a decision that does not last is a plain note.
  - **A question is a plain `work note`.** `work note --ask` and `work answer` are gone, and a question no
    longer blocks an order.

## 0.1.52

### Patch Changes

- d8f9a24: Fewer steps wait for a person. A person still approves a cockpit release and any `cockpit.toml` change
  that widens what agents may do.
  
  - After a pull brings a `cockpit.toml` another checkout synced, an agent can run the sync the guard
    prints, as long as the change widens nothing. The guard used to hold every call until a person synced.
  - An agent can start any Compose profile with `up --profile` or `session --profile`, except one that
    mounts a sibling with `gate = "operator"`.
  - An agent can run `tool remove`, `adopt`, and `init` with `--answers` and its other flags. Removing a
    tool still waits for `approve` before sync applies it.
  - These `cockpit.toml` edits no longer need `approve`: a sibling's `instruction_pointer`, a gate's
    `changes` text, a stage's `timeout_seconds`, `work.verification_timeout_seconds`,
    `work.evaluator_timeout_seconds`, and a lower `work.attempt_cap` or `work.wip_cap`.
  - An agent runs `work retry` itself, and `--note` with the root cause is now required. An order can be
    retried 3 times, down from 16; the record names each retry, who made it and why.
- 0bd64d9: The bundled surface generator now carries `ignore` 7.0.17, a performance fix in matching ignore patterns.
- d8f9a24: The evaluator now knows whether each criterion's check was seen failing before it first passed.
  `work check` and `work grade` keep the last such failure as `failedBeforePass` in the order's record,
  and the evaluator reads it: a check never seen failing is weaker evidence, because it may pass without
  the change. Run `work check` once the tests exist and before the code; `work check --json` reports
  `failedBeforePass` for each criterion.
- d8f9a24: The evaluator now grades a criterion unmet when the change makes its check pass without building the
  behaviour: code that recognises a test's inputs, returns the values it expects or branches on a test
  run. The work and fix procedures tell the working agent the same, and the work page says test
  protection cannot see this, so `checks` grading does not catch it.
- d8f9a24: The guard now lets agents finish routine Git work it used to refuse. Each refusal prints the command that works:
  
  - **Push a rebased branch:** `git push --force-with-lease --force-if-includes origin <branch>:<branch>`, for a branch that is not protected. Git rejects it when the remote holds commits the local branch never had.
  - **Delete a merged remote branch:** `git push --force-with-lease=<branch>:<commit> origin :<branch>`, alone in its call. The guard asks origin whether its default branch holds the changes, a squash merge included. `git push origin --delete <branch>` prints this command filled in.
  - **Remove a worktree:** `git worktree remove --force`, alone in its call, unless the worktree has uncommitted changes, which the refusal names.
  - **Set a pager or editor for one command:** `git -c` with `core.pager`, `pager.*`, `core.editor` or `sequence.editor`, naming one program with literal arguments.
  
  A push that names a branch once (`git push origin <branch>`) is now refused where `push.default=upstream`, a configured push refspec or a `-c` setting can send it to another branch.
  
  A team can allow `npm i -g`, `uv tool install`, `pipx install` and `pip install --user` of a registry package by name with the `outside-write` rule in `[guards.rules]`. They stay refused by default, and other global installs always are. A cockpit that already sets the rule to `allow` or `approve` admits them.
  
  `cockpit pull` no longer fast-forwards the cockpit's own checkout onto a commit that changes guard files, agent settings or declared secret paths, which the guard already refused through Git. It says which file and what a person runs. Both also see an agent tool's directory committed as a link.
  
  `cockpit approve` drops a waiting `work retry` recorded by an earlier release instead of rejecting the whole list.
- d8f9a24: The guard answers each call faster, and no longer refuses one because something else is using the checkout
  at the same moment.
  
  - It reads its own files and Git's directly instead of starting several Node and Git processes before
    every call. It still asks Git where Git's files do not settle which repository this is.
  - `git status` in another terminal, an editor's Git panel or a build writing a temporary file at the top of
    the checkout no longer makes the guard hold a call with "the checkout's Git directory changed" or "root
    or instance identity changed". A replaced guard file, checkout or protected file still does.
- d8f9a24: The guard stops refusing reading and searching that reaches no secret:
  
  - A call runs from the working directory the agent tool reports: another worktree, a temporary checkout
    or a directory outside the roots. Only a directory that is gone, or one reached through a link in a
    call that also uses `..`, still asks for a `cd` first.
  - A search is refused only for a secret it would read. A glob such as `next.config.*`, `rg -g '*.ts'` or
    `grep --include='*.ts'` is judged by what it matches, and `-g '!.env*'` or `--exclude` leaves out what
    it names.
  - `git diff`, `show`, `log -p`, `grep`, `stash show -p` and the plumbing diffs are refused only when that
    command prints an environment file, a secrets file, a declared instance or a declared secret path. What
    other commits hold no longer matters, so the guard no longer walks the history. `gh pr diff` runs, and
    `git remote -v` and `git remote show` run while no remote URL carries a credential.
  - The installed cockpit can be read, listed and searched, through a package manager's link and through a
    variable too. Changing, removing or linking to it stays refused.
  - `cd .worktrees/<name>` into another checkout of the repository is read, and a `PATH=<dir>:$PATH` prefix
    no longer refuses a push or a cockpit command.
- d8f9a24: Agents can run a command with secrets they never see, work freely in temporary directories, and write outside the cockpit where you say so:
  
  - `varlock run -- <command>` runs with any of Varlock's options, `--path <environment file>` included, and the command is judged as if it ran on its own. What prints values in clear is refused: `varlock printenv`, `reveal`, `load --format json` without `--agent`, and `run --no-redact-stdout`.
  - `init` asks one more question, `outside_write`: may agents write outside this cockpit? Yes writes `outside-write = "allow"` under `[guards.rules]`. An answers file needs the new `outside_write = true` or `false`. A refused write outside the cockpit now names that setting.
  - In the system temporary directories and Claude Code's scratchpad an agent copies, extracts, clones, links, makes files executable, adds worktrees of this or another repository, stages a named file, and removes what it made. Writing a secret, agent settings or Git hooks there by name stays refused.
  - `.env.schema`, `.env.example`, `.env.sample` and `.env.template` can be written outside the cockpit too, wherever a write there is allowed.
  - `git --git-dir=<repository>/.git worktree list`, `git --version` and `git -P log` run.
  - Fewer words are taken for secrets: `row.key` and the word "library" in inline code, `count(*)`, `rg <pattern> src/.*` where nothing secret is there, and a `sed -i ''` script.
  - On OpenCode, a command that names its `workdir` is judged from that directory. Run `cockpit sync` to update the plugin.
- d8f9a24: The skills, the generated instructions and the docs now say what the guard allows, and are shorter. Agents were still told to stop and hand a person steps they may run themselves: the first commit of a new cockpit, `work retry`, `sibling add`, `adopt`, a sync after a harmless edit, copying an environment file into a worktree. A refusal now has one rule: run the command it names, and report the refusal when it names none. The getting-started page and the FAQ show the setting that lets agents write outside the cockpit. Claude Code no longer asks before an agent runs `init`, `adopt` or `tool remove`.
  
  `init` without `--target` now proposes the agent tools it finds on your `PATH`, instead of setting up Claude Code, Codex and OpenCode whichever you have. When it finds none it still proposes all three. Change the proposal at the `--interactive` prompt or with `surfaces.tools` in the answers file.
- d8f9a24: The capability matrix now lists, as unmeasured, whether the guard loads in a Claude Code session that Anthropic hosts with several repositories, where Claude Code reads no hooks from a repository's settings.
- d8f9a24: Settings that changed nothing are gone. Delete each of these from `cockpit.toml`; until then every command that reads it refuses with one message that names them all:
  
  - **`posture_requirements` under `[environment]`:** it only had to repeat `addressing` and `authentication`, and `preflight` failed until it did.
  - **`build` and `test` in `[[environment.install_policies]]` rows:** nothing ran them, and the guard allows those commands anyway. Declare tests as `[testing]` stages. A lockfile that did not match a row made the guard hold every call and `setup` refuse; neither looks for one any more.
  - **`provenance` in `derives.mcp_sources` rows:** nothing read it. Use a TOML comment.
  
  `toolchain` and the rest of an `install_policies` row stay: they name a lockfile to watch behind a running stack when it is not a common lockfile name at the sibling root. A row now adds to the common names; before, one row stopped the root lockfile of that toolchain being watched. Editing them no longer waits for a person's approval.
  
  Deleting the keys does not widen what agents may do, so `sync` applies it without a second approval. A stack started under a row with `build` or `test` counts as changed: run `cockpit down`, then `cockpit up`.
  
  Delete `--mode` from `cockpit test-run` in scripts: `canonical` and `full` ran the same stages, and that is what `test-run` does. `--mode staged` ran them too and only lowered a pass to PARTIAL.
  
  Fixed: a sibling whose `purpose` holds the word live, production, hardware or simulator, such as "Live chat widget", no longer needs `gate = "operator"` to load.

## 0.1.51

### Patch Changes

- 86dc76f: The guard now judges the local command `ssh`, `scp` and `sftp` run from `-o ProxyCommand=…` or `-o LocalCommand=…` as it judges `sh -c` text, so `scp` and `sftp` no longer run such a command unjudged; one holding an ssh `%` token, a `-F` configuration file, or an `-o` value built from an expansion is left to the agent tool's own permissions.
- 86dc76f: Upgrading from 0.1.49 or earlier through `cockpit approve` finishes in one approve again: the new release's sync reads the guard identity an older sync wrote, where it held the unchanged `cockpit.toml` as an edit it could not compare and queued a second approve.
  A new linked worktree whose main checkout last synced a `cockpit.toml` naming the removed `cockpit-install` rule is compared with that record again, instead of `check` reporting GUARD_CONFIG_WIDENED; a `cockpit.toml` that still names the rule is refused as before, with the line to delete.

## 0.1.50

### Patch Changes

- a8083ed: Agents no longer install cockpit upgrades. Every `cockpit upgrade` outside `cockpit approve` records the install and stops with `UPGRADE_PERSON_REQUIRED`, whether or not the agent's session marker is set, and a person installs it by running `npx --no cockpit approve` in a terminal. The `[guards.rules] cockpit-install` rule is removed: delete that line from `cockpit.toml`, which now fails to load with a message saying so.
  
  An agent can no longer widen the guard by syncing a fresh linked worktree: the worktree's `cockpit.toml` is compared with what its main checkout last synced, so `sync`, `check`, `reset` and work grading hold a widening there for `approve`.
  
  A `.cockpit/local` record that a branch carries or an agent copied into a checkout no longer counts as the configuration last synced, and the guard refuses `git worktree add` of a revision holding one.
  
  Sync refuses to bind the guard to a Node that lies, or is reached through a link, in the cockpit, a sibling, any checkout of their repositories, a `[guards] write_paths` entry or the temporary directory, and the guard refuses writes to the bound Node inside the cockpit too.
  
  The guard reads assignments after `time`, `time -p` and zsh's `nocorrect` as it does after `env`, so `time X=1 sudo true` is refused, and it refuses `printf -v`, `read`, `typeset +x`, `declare +x`, `export -n` and `local` on the variable that marks an agent's session.
  
  The guard holds every call once the Node file it runs has changed since sync, as after a Node upgrade or a write through a hard link, until a person runs sync; sync refuses a Node file with a second hard link, and the guard refuses any link to the Node it runs.
  
  The guard's handler carries its runtime dependencies inside the cockpit package, so a package planted in a `node_modules` directory above it no longer runs as the guard.
  
  The guard judges the command `arch` and `xcrun` run, and treats `launchctl asuser`, `bsexec` and `submit`, `sandbox-exec`, and `ssh` with a remote or local command as shell it does not read.
  
  The guard refuses every other way it found to clear the variable that marks an agent's session: any shell builtin or loop handed its name, `env -uNAME`, `env --unset=NAME`, `env -`, `exec -c`, `arch -c` or `-d`, a `${NAME:=}` expansion, and shell it does not read that names it.
  
  The guard refuses cockpit run through `deno`, as through `bun`.
  
  In a linked worktree, the approve line handed to a person runs the cockpit the worktree's guard is bound to, and an approve run from another copy refuses with `APPROVE_COCKPIT_UNBOUND`.
  
  Guidance for a person's step run at their own terminal no longer tells them to leave the agent.
  
  In a linked worktree whose guard no sync has bound, the guard refuses an agent's `cockpit sync` or `cockpit upgrade` run from the worktree's own install, which the agent can write, and names the `sync --bind-worktree` command through the main checkout's cockpit instead.

## 0.1.49

### Patch Changes

- 378815d: sync and check start fewer helper processes. Reads that happen at the same point now share one process, even when they span the checkout, its siblings and cockpit's own package, so a sync that changes nothing and a check each start about half as many as before and finish faster. A shared read that fails without naming the file it failed on is refused as `GENERATED_READ_FAILED`, rather than blamed on whichever file the batch read first.

## 0.1.48

### Patch Changes

- adcb5e7: `cockpit upgrade` now leaves the install as it found it when the package manager fails: `package.json` and the lockfile are written back and the previous cockpit is reinstalled from them, so the next run still starts. A 404 for the new release now says npm has not served it yet and to retry in a few minutes.

## 0.1.47

### Patch Changes

- b39fb83: Every guard decision is adjustable in `cockpit.toml`. Each refusal and each call left to the agent tool names a built-in rule, and `[guards.rules]` sets a rule to `allow`, `approve` (the agent tool asks the person) or `deny`; unset rules keep today's behaviour. `secrets` and `guard-integrity` are fixed at `deny`, since a deferred call runs unprompted on a tool that never asks. `[[guards.approve]]` leaves a matching command to the agent tool's approval unless a denial also matches. `cockpit-install` takes `allow` or `deny`: `allow` lets an agent's `cockpit upgrade <version>` install and sync without `approve`, with the package manager's and Node's settings stripped from its environment, and only while the package manager's files on disk match the remote default branch; a package manager installing or removing cockpit directly stays refused, as does a `cockpit upgrade` call that sets those settings. Moving a rule toward `allow` waits for a person at `approve`. A call the guard leaves to the agent tool is now the `defer` decision, and a write outside the roots that no write path covers is refused under `outside-write` instead of reported as unavailable.
- 1968153: `cockpit init` renders its setup skill once per run instead of twice for every answer, and renders the cockpit's surfaces once for the sync and check that finish it, so an answers file finishes the interview several times faster.
- 1968153: A state change whose lock owner is not a valid holder is refused at once, instead of after waiting out the ten-second lock contention bound.

## 0.1.46

### Patch Changes

- 6a48cf2: Agents work without handing steps to a person. Every checkout of the repository (the main checkout and each linked worktree, synced or not) is the session's own root, and the system temporary directories are write paths, so an agent creates worktrees and branches, works and runs the stack in them, and runs `cockpit use`, `sibling` and `setup` itself. A working directory outside the roots, including `git -C` and `make -C`, is left to the agent tool's own permissions. The guard still refuses secrets, declared production hosts, forced and protected-branch pushes, hook bypasses and changes to the guard or agent settings at any depth, and now also refuses losing unpushed work: deleting an unmerged branch, `reset --hard` or a forced checkout over local changes, `stash clear`, `worktree remove --force`, and expiring reflogs or unreachable objects early, `git repack -a -d` without `-A` or `--cruft` included. A Git command that prints a committed `.env` or `.secrets` file from a repository outside the roots is refused in either `external_reads` mode, piped or not. `wget -e` is refused like `wget -i`, and a recursive search outside the roots is left to the agent tool whichever `external_reads` mode is set.
- 6a48cf2: The guard never prompts: every call is allowed, left to the agent tool's own permissions, or refused with the spelling that works. `[guards] unresolved`, the `ask` decision, `ask` expectations in `guard prove` cases are removed. Codex's hook command is unchanged, so Codex keeps trusting the hooks. The guard docs and shipped skills now describe that model.
- 0f21f35: Rebuild the bundled rulesync generator against the latest development dependencies.
- ccc39d0: Update the bundled rulesync to 43.20.1, which renames its Grok Build target to `grokbuild`; the `grokcli` setting in `cockpit.toml` and the generated files are unchanged.

## 0.1.45

### Patch Changes

- bf58fb4: Upgrading cockpit in a linked worktree now takes one person step: approve's sync binds the worktree's guard, a later `sync --bind-worktree` answers `Nothing to bind`, and sync says when it bound the guard instead of only "Nothing to sync". When package.json pins a different cockpit than the one running, the message now says to run that checkout's own cockpit from its directory instead of installing the running version, and a refused bind names the approve waiting in the worktree. A worktree bound to its main checkout's cockpit that installs another release is now reported as needing a sync, even when the two releases' entry files match.

## 0.1.44

### Patch Changes

- 62f8421: The bundled Rulesync generator, which renders the harness surfaces, is updated from 43.4.2 to 43.8.3.
- 62f8421: When a session in one checkout names a path in another checkout of the same repository, the refusal now gives advice that works. Under Claude Code it says to move the session there with the EnterWorktree tool, since a Bash `cd` outside the session's directories does not persist; under Codex and OpenCode it says to start the session in that checkout. It no longer says to `cd` there first.
- 62f8421: Agents can now create a worktree beside the checkout: `git worktree add [-b <branch> | -B <branch> | --detach] <path> [<commit-ish>]` on its own in a call, without `--force`, where `<path>` does not exist yet, sits in the directory that holds the checkout and is named after it, such as `../<checkout>-feature-x`. It no longer needs a write path, since what it writes is the repository's own committed content. Any other name, such as `node_modules`, an existing or linked path, and any other command in the same call are refused, and `git worktree add -B` of a protected branch is now refused.
  
  `git stash pop` and `git stash apply` are now judged by every path the stash entry changes, and with `--index` also as staged, so an entry holding an environment file or a staged guard script is refused instead of restored.
  
  `git rm` of a glob or directory is now judged by every path the index holds there, so removing a declared instance or a secrets file through a glob is refused as naming it is. A `git add` or `git commit` glob that Git listed is judged only by the paths it lists, so `git add '*.json'` no longer fails because the pattern could match a guard file's name. `git checkout -- .` and `git restore .` no longer ask when no guard file there would change. `git restore --staged` and `git reset` of a directory, a glob or the whole tree are judged by every path whose index entry they set back, so `git restore --staged .` and `git reset` run unless a guard file, instance or secret is among them.
  
  A checkout, merge, reset or stash that would write an environment file or an `.npmrc` from another revision, such as `git checkout <rev> -- .`, is now refused, as writing one directly is.
- 62f8421: A session whose shell was left in a removed linked worktree outside the checkout's roots is no longer locked out. The `cd` back to the checkout, file tools given full paths and, from a worktree of this repository, any call that names no `..` are judged from the checkout. Other calls from a directory the guard does not run in are refused with the `cd <directory> && ` prefix that runs them.
  
  The worktree bind now also checks cockpit's regions of shared files in the main checkout, such as `AGENTS.md`, against what its last sync recorded, as it already did for whole files.
  
  Fix texts that told an agent to do what it cannot now say who acts and give one runnable line: the worktree bind's refusals name the real sync line, upgrade's approve, the stale-claim `down` and `up`, an unresolved MCP command and a missing local guard registration print `cd <root> && …`, and writes to `.claude/settings.local.json` are named as a person's. Every hand-off to a person's approve now reads `cd <root> && npx --no cockpit approve` in a terminal outside the agent.

## 0.1.43

### Patch Changes

- b695a45: `git add -A` and `git add -u` without a pathspec, and `git commit -a`, are now judged by what Git lists for the whole tree, each changed path as if named on its own, as `git add .` already was. At the top of a checkout `git add -A` now gets the same answer as `git add .`, from any directory it judges the whole tree, and bundled forms such as `-Av` and `-nu` are read too. `git add -u` and `git commit` list only changed and deleted tracked files, since that is all they stage. A changed environment instance or guard file among them is still refused, and `git commit -a` with a changed guard file is now refused as `git add` of it is.
  
  Where Git cannot list the files first, such as with `-f`, a pipe or an earlier command that writes, `git commit -a` now gets the answer `git add -A` gets there instead of running unjudged; other answers are unchanged, and the refusal for staging a directory that holds a secrets directory or an instance now says that, instead of naming forms that are judged file by file.

## 0.1.42

### Patch Changes

- 530c6ce: `doctor` and `preflight` now give one finding for a stack they cannot read, whether every session that held it has ended, a session still holds it, or Docker cannot be reached or cannot list its services. They still run the checks that need no running stack. Before, they added about eighteen "evidence is missing" and failed-producer errors, for the Git working tree, machine floors and agent surfaces among others.
  
  When Docker cannot be read, that finding is `RUNTIME_UNAVAILABLE` instead of calling the stack asleep, and the machine-floor checks Docker measures are reported as not applicable. A stack whose services Docker still lists is no longer called asleep either.
- 530c6ce: `git add` and `git commit` with a glob or a directory, such as a Next.js route `src/app/[slug]/page.tsx` or `git add -u src`, are judged by the changed and untracked paths Git lists for them, each as if named on its own. A bracket is a glob in Git, so `[slug]` also matches one-letter directories; those are judged too. `--literal-pathspecs`, `GIT_LITERAL_PATHSPECS=1` and `:(literal)` name one path each. `-A` and `-u` with a pathspec no longer judge the whole tree. A backslash in a pathspec is now read as the glob escape Git reads it as, and `git commit --pathspec-from-file` asks.
  
  A commit message given with bundled options, such as `git commit -am` or `-qm`, is read as text, not as a path to stage, so a multi-line message no longer refuses the call. A refusal for a malformed path now names the word and the rule it broke.
  
  A call whose working directory was removed, such as a linked worktree inside the checkout removed with `git worktree remove`, is judged as reported when a managed root holds it, so `cd` back out, writes by absolute path and Git there run.
  
  The checks the guard repeats once a call is judged now run together, which shortens each call.

## 0.1.41

### Patch Changes

- db42f41: Sync refusals that point at the installed cockpit now print the exact line to run, `cd <checkout> && ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config cockpit.toml`, and say "in a terminal" only where the guard would stop an agent running it. In a linked worktree whose main checkout is synced, they also name the bind to that checkout's cockpit.
  
  Under Claude Code, `cd .name && …` is no longer refused when CDPATH is empty: the shell resolves it from the working directory, so the guard judges it as `cd ./.name`. A non-empty CDPATH, Codex and OpenCode keep the old behaviour.
- db42f41: Make three lifecycle failures say what went wrong:
  
  - `DATA_SEED_FAILED` now ends with the last of the seed's stderr, bounded and redacted, beside its exit status.
  - A `session` that sets a service aside no longer runs the seed against the incomplete stack, where it failed and ended the session. It warns with `DATA_SEED_DEFERRED`, and the next `up` that brings every service up runs the seed.
  - When a service fails to start, `up` names each of its bind sources that did not exist beforehand (`BIND_SOURCE_MISSING`). Docker creates a missing source as an empty directory, and nothing in `cockpit.toml` creates one.
  - `up`, `sleep` and `down` read the checkout again when a Git command elsewhere in the repository changed it mid-read, instead of refusing with "authenticated checkout evidence is unavailable", and name that activity when it keeps happening.

## 0.1.40

### Patch Changes

- f914dc3: Shell the guard does not read is no longer refused for names in the body of a quoted heredoc fed to a plain `cat` or `tee`, since that body is data, as a write tool's content is. With native external reads, a read outside the roots through a link, such as a package in another checkout's pnpm store, is judged where the link leads instead of refused: a secret there is still refused, and a link into the roots is judged there.
  
  A command word holding a slash, such as `local/` or `./set`, is read as the file the shell runs, not as a builtin that prints variables, so it no longer asks as an environment dump.
- f914dc3: A session that starts in the main checkout and works in a linked worktree beside it is no longer refused there as working outside the cockpit. Each call made in the worktree is judged by the worktree's own guard, as if the session had started there; a worktree nobody has synced still admits only `cd`, `pwd` and the command that binds its guard. A checkout of another repository stays refused.
  
  A Write, Edit or NotebookEdit larger than 64 KiB is no longer refused for its size. The guard judges such a call by its path, up to the 1 MiB it reads, and asks before a skill, command or agent file it could not read. Shell commands keep their 64 KiB limit.

## 0.1.39

### Patch Changes

- d7bc0aa: An agent can now bind the guard of a new linked worktree itself, instead of asking a person to install and sync there. A worktree kept beside its main checkout, not only one inside it, is judged by that main checkout until it is bound, so the agent's `cd` and `pwd` work there too. The refusal there prints one command, `cockpit sync --bind-worktree`, run from the worktree root through the main checkout's own Node and cockpit by absolute path; the guard admits nothing else, an install included. The new `--bind-worktree` flag writes no tracked file. It binds the worktree's guard to that same cockpit only when the worktree's configuration, adopted settings copies and every other tracked input and generated file hold the main checkout's bytes, and each sibling resolves to the same directory or to the same place inside each checkout; otherwise it refuses with `GUARD_WORKTREE_BIND_REFUSED` and a person syncs the worktree. After the bind, install the worktree's dependencies as usual, under its own guard.
  
  The same bind repairs a linked worktree whose guard went stale, as after rebasing onto a main checkout that upgraded cockpit or an install that replaced the cockpit it ran: the worktree's guard names the bind and admits it, instead of holding every call until a person syncs. A worktree whose recorded Node or cockpit handler is gone is judged by its main checkout, so the bind can run there too. The main checkout's own upgrade, and any other hold, stays a person's sync.
  
  Recoveries that hand a person several commands now print them as one line joined with `&&`, starting with `cd` to the cockpit root where one is needed, so a terminal's paste guard no longer flags them.

## 0.1.38

### Patch Changes

- 615e56c: A call whose words hold a `[` without its `]`, as a Python heredoc's indexing does, gets a normal answer instead of being refused with `SyntaxError`. If the guard ever fails to judge a command inside shell it does not read, it asks and names that command.

## 0.1.37

### Patch Changes

- b9c6d42: After a package manager installs cockpit at a new path, as pnpm does on an upgrade, a guard hold no longer reports the earlier version as the installed one or says sync is not the fix: it names both versions and the sync command. `doctor` reports the state as `GUARD_HANDLER_SUPERSEDED`.
- 6dc869e: Shell the guard does not read is no longer left to the agent tool when a command inside it would be refused: a secret or the whole root read or archived through `eval`, `bash -c`, `script`, an unknown wrapper or `xargs` asks again, as it did before 0.1.36.
- b72ba15: A shell left in a directory that was removed, such as a worktree after `git worktree remove`, no longer has every call refused: the guard judges its calls from the cockpit root, so `cd` back into a checkout works.
- c6ae4d9: `cockpit session` no longer refuses its command because a service it may not need is unhealthy: it starts every service that does not depend on the unhealthy one, runs the command, and names each service it runs without in a `SESSION_SERVICES_UNHEALTHY` warning. A session still refuses a stack with no healthy service, and a plain `up` still refuses until every service is healthy.

## 0.1.36

### Patch Changes

- 6814286: Shell the guard does not read, such as `case`, `[[ … ]]`, `eval`, arithmetic over a name or `${name##pattern}`, no longer forces a prompt. When its words name nothing on the deny list, the guard gives no answer, so Claude Code and Codex decide as they would without it; Codex no longer refuses these calls. Shell text a session, job or terminal runs (`tmux`, `screen`, `at`, `crontab`, `systemd-run`) still asks, because it can run after the call ends, as does unread text with a `&`, an environment dump or a substituted download.

## 0.1.35

### Patch Changes

- 8119587: After a merge, an agent can bring a stale local protected branch up to date with `git fetch origin main:main`, which only fast-forwards it from a configured remote's own copy, and then switch to it. A refused switch to a stale protected branch now says so. A fetch whose pattern destination such as `refs/heads/*` reaches a protected branch is refused. A fetch that takes refspecs from `--refmap` or `--stdin` now asks, and so do `git remote add`, `set-url`, `rename` and `set-branches`. Running cockpit in the same call as a shell form the guard does not read is still refused, and the refusal now names that form. After a successful approve under Safe Chain, approve says that Safe Chain's "Some package versions were suppressed" notice is not a failure.

## 0.1.34

### Patch Changes

- bbb21ed: Approving an upgrade under Safe Chain works, and a failed approve can be retried.
  
  - Under Safe Chain, `npx` runs inside Safe Chain's own process, and its proxy filters every package fetch with that process's settings. The age exemption approve set on the install never reached it, so a new release failed with "no matching version". When `safe-chain` is on the search path, the agent's output now names the exemption on the person's approve command: `SAFE_CHAIN_MINIMUM_PACKAGE_AGE_EXCLUSIONS=@b00dea/cockpit npx --no cockpit approve`. An install the filter refused says so and gives that line to rerun.
  - A step that fails after the person says yes stays queued, so the next `approve` retries it, and `n` drops it. An upgrade whose install finished but whose sync or commit failed is not kept, since a rerun would find it current and redo nothing; its message says what to run. A step that fails before asking is dropped, and the summary names the command that queues it again.
  - `upgrade` no longer says to start a branch when you are on a new branch that has no upstream yet. It does say so on a branch in `[guards] protected_branches`, which covers a local `main` when origin names no default branch.
- f4acbbc: Sessions no longer refuse a running stack that nothing changed, and a slow lock write can no longer be taken over.
  
  - `up` and `session` no longer compare the caller's `PATH`, or where on it `docker` was found, with the shell that started the stack. A session an agent tool started, with a different `PATH` than the terminal, was refused the running stack as one "running an earlier version", and its closing `sleep` then stopped it. A stack still running from an earlier cockpit is refused this way once after the upgrade; run `down`, then `up`.
  - When `up` cannot plan from its runtime readings, for example because they outlasted their window on a loaded machine, it says so instead of naming an earlier version of the stack.
  - A command now writes its lock owner record before the lock exists. On a loaded machine a slow write left the lock looking abandoned, and another command took it over while the first was still using it.

## 0.1.33

### Patch Changes

- 0ecf120: New `cockpit adopt --import-guard <hook> --cases <file>` compares a team's existing PreToolUse guard with cockpit's. It replays each case through both hooks as the payload an agent tool sends, prints which commands both refuse, only the old guard refuses and only cockpit refuses, and proposes `[[guards.deny]]` entries for the old guard's gaps without writing them. The old hook runs once per case with a minimal environment and a timeout, so the command is a person's.
  
  The `init` preview now lists what adopting takes over (committed agent settings and their hooks, Makefile targets that run Docker Compose) and what stays the repository's. A new guide, docs/migrating-an-existing-setup.md, covers moving a guard and a Makefile-driven Compose stack.
- 82f367d: Doctor, `up` and `setup` say more plainly what they found and what to do.
  
  - Doctor's summary says, when the verdict is not pass, that it exits 0 for every verdict that produced a report, and that a script should read `.result.verdict` from `doctor --json` or run `preflight` or `check`, which exit nonzero on a failure. Exit codes are unchanged.
  - A stack every session of which has ended, with none of its services running, is reported as asleep from the start. Doctor used to list about a dozen checks, such as the machine floors and the guide budget, as "evidence is missing" errors there; it now runs every check that needs no running stack.
  - The checks only a running stack answers are named on one info line, `CHECKS_NEED_RUNNING_STACK` ("not checked: needs a running stack (N checks: …)"), before the first `up`, while the stack sleeps and after its sessions end. They no longer count as errors.
  - A `git config --show-origin` probe that fails, as under load, is reported as a failed probe with its reason (a timeout, an exit status or output cockpit could not read) and asks for a rerun. "Git configuration origins are unsupported" now means only configuration the probe read and cockpit does not support, such as an include.
  - When `up` refuses a stack whose `environment.compose_files` gained or lost a file, it says the file was added or dropped instead of that it changed. The fix is still `down`, then `up`.
  - When `up` meets another session's hold, on a start that session did not finish or on a stack `down` removed, it names that session's process and the `ps -o pid,ppid,command -p <pid>` that identifies it, instead of only saying to rerun `up`. A session that ends while another session and an `up` run outside any session still hold the stack gives the same `ps` hint. The process's command line is still not printed, since it can carry credentials.
  - The guard named no cause when the generated files came from another cockpit version, as after checking out a branch the upgrade has not reached: every guarded call was held as "Installed guard publication is stale or unauthenticated." It now names the installed version and the one that generated the files, with the fix: sync in a terminal, or check out the branch that upgraded cockpit. A publication that is stale for any other reason still holds calls, and now says whether its manifest failed to authenticate or was generated from a different `cockpit.toml`.
- d04a961: The guard now judges a recursive copy (`cp -R`, `-r` or `-a`) as it judges `rsync`, instead of refusing it as a form it does not model. Each source is read as a tree, so copying one that holds an environment file, a `.secrets` directory or a credential store is refused, and each destination is a write, so copying into a guard control, the installed cockpit or a related checkout is refused. Copying a tree that holds guard files or a checkout's `.git`, such as `cp -R . build/snapshot`, asks, as `rsync` does. A call may now end in one command that makes or copies links, as in `mkdir -p build && cp -r src build/out`, since nothing after it can follow them. A glob source such as `src/*` is now walked as its directory for `cp`, `rsync` and recursive searches alike, where the walk used to find nothing. A credential store's directory spelled with a trailing slash or a glob after it, as in `rsync -a "$X/.aws/" build/` or `glob('.aws/*')` in inline code, is now refused as the directory itself. The one command a tmux session, window or pane opens, or that `screen -dm` starts, is now judged as `sh -c` text in the background, so `tmux new-session -d 'npm run dev'` runs while one naming a secret or guard file is refused; `respawn-pane`, `-k` and a session started with a changed environment still ask, and so does setting `SCREENRC`, `SYSSCREENRC`, `SCREENDIR`, `TMUX` or `TMUX_TMPDIR`. Other shell text that a tmux or screen session (a tmux format's `#(…)` and `detach -E` included), an `at` or `batch` job, an installed crontab (read from standard input too), `systemd-run`, a terminal's command, `open --args` or osascript's `do shell script` runs is now judged as shell the guard does not read: refused when it names a secret, a credential or a guard file, and otherwise asked, where before it ran unread. A recursive `cp`, `rsync`, `ditto` or `scp` of a tree holding an agent tool's settings, a guard directory, a repository, Git hooks or direnv's `.envrc` now asks, naming what it found, and so does one whose tree the guard cannot walk to the end. `:`, `true` and a bare `wait` after the command that makes a link no longer refuse the call, unless the call can make one run a program through `enable`, `disable`, `hash`, `builtin`, an alias, zsh's function loading or a new PATH or FPATH. Restoring a `[guards] related_checkouts` entry that is the cockpit's own checkout, or holds it, no longer counts as widening what agents may do in that checkout, since the guard drops such an entry there. Homebrew's g-prefixed GNU tools, such as `grm`, `gcp`, `gsed`, `gtar`, `gtime` and `gmake`, are now judged as the commands they are, where before `grm -rf .cockpit/guards` ran as an unknown program.
- 61da373: `cockpit guard prove` re-proves the guard after an upgrade or a `[guards]` change, so nobody has to pipe hand-written payloads into the hooks.
  
  - It sends a short standard set of probes, plus the commands in a new `[guards] cases` file (or `--cases <file>`), through every generated Claude Code and Codex hook command, shaped as that harness's own call. It reads each answer back and checks it against the case's optional `expect` (`allow`, `refuse` or `ask`). Codex has no prompt, so there `ask` and `refuse` both mean "not allowed".
  - It runs in a scratch clone of the committed cockpit and its siblings, synced from your working `cockpit.toml` for this machine. Your dirty guard files and your branch's upstream can't change the answers. When no valid clone can be made, it runs in your checkout and records the branch, upstream and uncommitted files it saw (`GUARD_PROVE_IN_PLACE`).
  - The case file must be a `.json` file inside the cockpit, outside what the guard protects, and a refusal never quotes its contents.
  - The report goes to `.cockpit/local/guard-prove/<version>.json` and is compared with the newest report from another version, so a rerun keeps a regression flagged. Each answer that differs from its expectation (`GUARD_PROVE_MISMATCH`), and each case allowed now that was refused before (`GUARD_PROVE_REGRESSION`), gets one line, and the command exits nonzero.
  - `doctor` warns when `[guards] cases` is declared and the installed version has no report yet, or its report failed or can't be read.
  - `--real-sessions` prints the `claude -p` and `codex exec` commands that would run each probe in a real session, and does not run them: each is a paid model call, and its answer is the model's choice.
  
  Upgrade: after upgrading, run `./node_modules/@b00dea/cockpit/bin/cockpit.mjs guard prove --config cockpit.toml`.
- c2d01ec: A work order grade that a cockpit or machine error ends before it judges the product no longer spends an attempt. A check that could not run, an evaluator that could not run or whose answer could not be read, a change that could not be read, or a locked order now answers `WORK_GRADE_INTERRUPTED` with the error and its fix, and the order's record and `work status` keep it under `interrupted`. A gate left DEGRADED only by the environment (no running stack, a stage command cockpit could not start, or an undeclared selection) counts as interrupted too, and `grade --criteria` no longer shows the evaluator a check that could not run. A check or stage that times out, prints too much or names a command file the work removed still fails the grade, and so does a gate the checkouts changed under.
  
  When the grader's quote is not found in what it cites, the grade now says to quote the evidence verbatim from that source.
  
  The cockpit-explain skill maps a pasted guard refusal, as the guard words it now, to its rule and the spelling that runs instead.
  
  When an agent leaves a step for a person, its message now gives one line to copy, `cd <root> && npx --no cockpit approve`, and says to run it in a terminal of their own, not with `!` in the agent session, which cannot take their answer. `approve` refused inside an agent session says the same.

## 0.1.32

### Patch Changes

- c2a3ce4: Doctor prints every finding it counts, an MCP server can say it starts the stack, and the guard lets `cd` into a single existing directory name.
  
  - Doctor lists its findings under its report on stdout, where its "listed below" points. They went to stderr, so a reader of stdout alone, such as a pipe or a tool that captures the streams apart, saw the count but missed any finding no readiness gap names, such as a start a killed session left unfinished.
  - An MCP server whose command runs a script that starts the stack through `cockpit session` can be marked in `cockpit.toml` with `[mcp.starts_stack]` and `<server> = true`. Codex then gets the same `startup_timeout_sec` as for a server that runs `cockpit session` directly, which cockpit can't see inside a script. The server must be a declared local one, and the mark needs `[environment.machine]`; sync refuses it otherwise and says why. An agent can add it without a person's approval.
  - The guard judges `cd name && …` with a single directory name like `cd sub/dir && …`. It runs when the directory exists below, the name does not start with a dot, and the call leaves `CDPATH` alone. `cd workorders && jq . WO-1/evidence/x.json` no longer asks in Claude Code or is refused in Codex.
  - A word after a `cd` into a directory on the home directory's own path, such as `cd workspace && cat home/.aws/credentials` for a home directory at `/workspace/home` and a `CDPATH` that holds `/`, is refused when it reaches a credential store.
  - A command whose path is an expansion followed by a credential name, such as `cat "$(getent passwd $USER | cut -d: -f6)/.netrc"` or `"$X/.aws/credentials"`, is now refused whatever the expansion holds, as is code that joins `/.netrc` to a directory it found.
  - Inline code and shell text the guard cannot read that name an agent tool's home directory, such as `.claude` or `.codex`, stay refused, even as a printed string or a jq field: code can reach the home directory in more ways than the guard can list. Write prose that names them with the agent tool's own file-writing tool.
  - `tar -c` judges each source from the directory the `-C` before it names, so `tar -C ~ -cf out.tar .codex` is refused like a direct read of `~/.codex`. A relative `-C` is taken from the one before it, as tar does.
- 5f92d02: A `[guards] related_checkouts` entry that names the cockpit's own checkout, or a directory holding it, no longer refuses every write in the cockpit. One `cockpit.toml` serves every checkout of a product, so an entry naming the product checkout is the cockpit itself when the guard runs there.
- a1208c5: When a service fails to start, `up`, `restart` and `rebuild` now say why, for example that Docker could not bind a port another process holds or that the container is unhealthy. Before, they reported only that the service did not become healthy, plus a note that its logs were empty.
- 2785d90: An agent's `upgrade` now waits for a person at `npx --no cockpit approve` instead of installing, and every upgrade ends with the steps that follow it.
  
  - Run from Claude Code, Codex or OpenCode, `upgrade` resolves the release, installs nothing and records the step for approve (`UPGRADE_PERSON_REQUIRED`). Its output says to run `npx --no cockpit approve` in the cockpit root, in a terminal outside the agent. The person's screen names both versions and the install command; on `y` it installs with `SAFE_CHAIN_MINIMUM_PACKAGE_AGE_EXCLUSIONS=@b00dea/cockpit` set for that install alone, so Safe Chain's minimum package age check skips cockpit and nothing else. Nobody types the variable, and the agent never has it.
  - The output ends with `next:` lines in order: start a branch first (`git switch -c cockpit-<version> origin/<default>`) when the tree was dirty, the branch has no upstream or it is the default branch; commit exactly the files the upgrade changed, named by path; then run `check` and `doctor`. An agent sees the branch line before its approve step, since a dirty tree can stop a later `git switch`.
  - `upgrade --commit` stages exactly the files the upgrade changed, by path, and commits them as `chore: upgrade cockpit to <version>` with the repository's hooks. It refuses before installing while anything else is staged (`UPGRADE_COMMIT_REFUSED`), and commits nothing when a changed file already held edits (`UPGRADE_COMMIT_FAILED`). An agent's `upgrade --commit` leaves the commit to the person's approve too, which shows the exact files before staging them.

## 0.1.31

### Patch Changes

- 55af966: The guard refuses three everyday command shapes less often:
  
  - `cd sub/dir && <command>` runs when `sub/dir` exists in the cockpit, so the command is judged from that directory. A name with nothing there asks, a call that sets `CDPATH` asks, and a name that could reach a credential store from the home directory, such as `Library/Keychains`, or a file that runs programs, is still refused. After it, a `$` expansion, a value holding `..`, a pattern that can expand to `..`, a command reading its path names from a file or standard input, or a run of `..` that climbs back to where the `cd` started, however quoted, asks, since the shell may have put that directory elsewhere: `cd ./<dir>` avoids that. A single name such as `cd api` still needs `cd ./api`.
  - In shell the guard does not read, such as `cd api && jq '.[] | .key' f.json`, a jq field such as `.key` no longer counts as a key file, so the call asks instead of being refused. A named key file, such as `server.key`, is still refused.
  - `NAME=path; cp a "$NAME/file"` is judged as the written-out path, as `"$NAME"` already was. Another expansion or a glob after the variable still asks, and a redirect still follows only a plain `"$NAME"`.
  - `find … -exec` running a program that prints only names, sizes, counts or types, such as `wc -l`, `ls`, `stat`, `du` or `file`, no longer has find's roots searched for secrets. A program that prints content, such as `cat`, `head` or `grep`, still does, and so does a find whose `-name` or `-path` names a secret.
- 04ef89b: Sessions that start together, or end early, no longer strand or refuse the stack, and doctor names a start a killed session left unfinished.
  
  - Doctor's readiness summary no longer lists a check that had no evidence as a missing prerequisite. A running stack it could not read was listed under the container runtime, whose need names the Compose floor, so a current Compose such as 5.5.0 read as too old.
  - A session killed during a cold start, as an agent tool does to an MCP server it stopped waiting for, leaves the stack partly started. Doctor now says so and how many of its services run, and `up` finishes starting it. `stacks` counts such holds in `state.endedHolders`.
  - An `up` or `sleep` that meets a sibling session's `sleep` waits for it instead of refusing, so sessions that end together all release the stack. A `sleep` that holds none of the stack reports `not-held` and names who holds it, instead of saying nobody does. A session that joins while another holder leaves takes the stack over instead of refusing with `CLAIM_CO_TENANT`. A refused `up` keeps the last hold on a stack that may be running, so its session's closing `sleep` stops it instead of leaving it running with no holder. If a running stack has no holder anyway, the next `up` takes it over on the ports it runs on.
  - When `up` refuses a running stack whose files are unchanged, it names what changed instead of the files: the Docker or Compose version, the docker command, or the ports.
  - `SESSION_STACK_RETAINED` names what keeps the stack running: another session by process ID, or an `up` run outside any session.
  - Codex gets `startup_timeout_sec` for an MCP server that runs `cockpit session`: the declared `cold_start_seconds` plus the two minutes `up` may wait for a sleep, plus 30 seconds, since Codex otherwise gives up after 10 seconds. It recognises `npx`, `npm exec`, pinned versions and shell lines. Run `cockpit sync` to regenerate `.codex/config.toml`.

## 0.1.30

### Patch Changes

- fbd8ced: The guard refuses fewer safe commands, and closes some ways around it:
  
  - A Git command that only prints or lists, such as `git grep`, `git log` or `git ls-files`, may name a guard file in a pathspec, including an exclusion like `':!.cockpit'`. Writing verbs, `git grep -O` and a command carrying `GIT_EXTERNAL_DIFF` are still refused.
  - A write to a path the command spells with `*`, `?` or `[`, or with a variable or command substitution the call sets, asks, whatever writes it: a redirect, a Git output option, `cp`, `curl -o`. `cp src/*.ts build/` still runs.
  - A variable assignment or export whose value names a guard file, an agent tool's settings or the installed cockpit is refused, as writing that path is.
  - A live key placeholder whose body repeats one character, such as all zeros, runs. A realistic live key is still refused.
  - `time ( … )` and `time { …; }` are read as the commands they time.
  - `find -exec` running a read-only command, such as `stat`, `cat` or `wc`, counts as a read below find's roots. Whatever program find hands the found paths, its roots are searched for secrets, through links. `stat` joins the read-only commands.
  - A plain `"$NAME"` redirect or operand in a call's second command is read as the path its first command, a plain `NAME=path`, assigns.
  - A builtin such as `export`, `read` or `printf -v` handed a variable's name through an expansion asks.
  - `git grep --no-index`, and `--untracked` with `--no-exclude-standard`, are judged as a recursive search, so they cannot read an ignored environment file.
  - A variable naming a program Git runs (`GIT_EXTERNAL_DIFF`, `GIT_SSH_COMMAND`, `GIT_ASKPASS`, `GIT_PROXY_COMMAND`, `GIT_SEQUENCE_EDITOR`, an editor other than `true`) asks when set on a git command, or when set or exported anywhere else in the call. An editor set for a commit given its message, and pager variables, run.
  - A Git trace variable holding a path is judged as a write of that path.
  - A push that inline code spells, even across lines, is still refused. The reason now says to write prose that mentions a push with the editor's write tool.
- 6ae2357: Sessions that start together no longer leave the stack held after they end. When an agent tool starts several MCP servers at once and each runs through `cockpit session`, their `up`s used to claim an asleep or removed stack side by side, all refuse, and keep their holds, so the servers that needed the stack never started. Now one `up` starts the stack and the others wait for it, then join. An `up` that refuses gives its hold back even when another holder joined in the meantime, and a session whose `up` refused releases the stack the way its closing `sleep` would.

## 0.1.29

### Patch Changes

- 7f7dcb0: Doctor no longer refuses everything when a session still holds the stack but nothing runs, as happens when a session ends without `sleep` or `down`. It reports what it could check, and says that a session holds the stack and that `up` resumes it or `down` releases it.
- 7fa6d3c: A stack held only by sessions that have ended is no longer treated as running. Doctor now says such a stack is asleep, and `up` after `down` starts it instead of refusing with a claim left by an earlier command and sending you to `down` again. A session still counts as holding the stack while its process runs, or while cockpit cannot confirm it is gone, for example when a sandbox blocks `ps`.

## 0.1.28

### Patch Changes

- 3a01989: When doctor or preflight refuse because the configuration or lifecycle stage they read no longer holds after the checks, the message now says what changed: the stage, the configuration, or which reading expired.
  
  The guard's refusal of unread code that names the installed cockpit, such as a command held in a variable or a `node -p` script, no longer says the code changes it. It now names the plain spellings to use instead, such as `npx --no -- cockpit --version`.

## 0.1.27

### Patch Changes

- 8dc8d93: The guard now refuses a glob that can match a secret even after an expansion, such as `cat "$PWD"/.se*/creds.json`. A leading `$PWD` or `$HOME` no longer hides a later `.secrets` or `.env` match.

## 0.1.26

### Patch Changes

- 367b50a: New `cockpit approve` replaces every `--interactive` approval. When an agent's run needs a person (a sync that widens what agents may do or enables an MCP server, a reset or prune that deletes data with no seed, or a person's work-order step), the command says so and keeps the step. The person then runs `npx --no cockpit approve` in a terminal outside the agent. It shows each waiting step on a short screen: what it does, why it needs them, and one line per detail. They answer `y` to apply it, `n` to skip it, or `d` to see the details in full. Each step is checked again against the current state before it is shown. No digest to type.
  
  Upgrade: drop `--interactive` from `sync`, `reset`, `stacks prune`, `work accept`, `work signoff`, `work acknowledge` and `work retry` in scripts and notes; run the command plainly, then `npx --no cockpit approve`. `init --interactive` is unchanged.

## 0.1.25

### Patch Changes

- f95ffb3: The guard refuses three more ways of reaching a secret:
  - A recursive search that would read a secret is refused when a wrapper or shell string runs it, as in `timeout 30 grep -rn KEY local/` or `sh -c "grep -rn KEY local/"`, as it already was when run bare.
  - A glob in any path component, not only the last, is refused when it can match a protected name: `cat .se*/creds.json` reads inside `.secrets`.
  - A secret path glued to a group of short options, as in `base64 -di.env`, is refused.
  
  Upgrading from 0.1.23 or earlier: since 0.1.24 a declared `[[guards.deny]]` matches its program under any case, so a stopgap deny such as `prefix = ["GIT"]` refuses every `git` command. Remove case-variant denies, then run `cockpit sync` in a terminal.

## 0.1.24

### Patch Changes

- 09613f2: The guard now judges a program under any spelling of its name. On a case-insensitive disk, such as macOS's default, `GIT push origin HEAD:main`, `SUDO true` or `ENV` ran the real program while skipping every rule written for its lowercase name. A declared deny naming a program, such as `make release`, now also refuses the program run by its path, as in `/usr/bin/make release`.

## 0.1.23

### Patch Changes

- 3351b09: A work-order check or test stage whose command is a relative path, such as `./node_modules/@b00dea/cockpit/bin/cockpit.mjs`, now runs from the cockpit root as a shell there would. Before, cockpit looked the path up on PATH and reported the command unavailable.

## 0.1.22

### Patch Changes

- 42c488c: Two failures on a heavily loaded machine are gone. `session` no longer ends with `EXECUTION_TERMINATION_UNCONFIRMED` when the command leaves a slow-to-stop process behind, such as a dev server started in the background: what the command left is now always killed before cockpit gives up on it. And `up` joining a stack another session holds reads a running service a second time before refusing it as stopped, since the first Docker read can fail while the container is healthy.

## 0.1.21

### Patch Changes

- eaf32f1: A refusal naming another session's hold on the stack now suggests `ps -o pid,ppid,command -p <pid>`, so one call shows whether the holder is a process your own agent started, such as an MCP server.
- 668bff9: An agent that changes into a linked worktree where nobody has installed and synced cockpit no longer loses its shell: the checkout above the worktree judges its calls until `sync` runs there, admitting only `cd` and `pwd`, so the agent can leave. Before, every later call was refused, including the `cd` back out, and only a person could recover the session.

## 0.1.20

### Patch Changes

- 7129d02: Commands behave better on a busy machine:
  - `doctor` and `preflight` name a probe that ran out of time and how long it had, instead of reporting only that an observation producer failed. A failed producer's own refusal reason now follows its name.
  - A runtime version probe that timed out no longer tells the reader to install or start Docker.
  - `down`, `reset` and reclaim wait, within a bound, for a container or volume removal Docker is still finishing, instead of failing on the first timeout; if Docker never finishes, the message says so and names the timeout.
- 5dd8b86: An independent grader's `met` that cockpit reads as unclear because its quote is not in the cited diff or output no longer spends one of the order's grading attempts, and the grader is told to copy quotes character for character.

## 0.1.19

### Patch Changes

- ffee417: **Fixed:** a work-order grade no longer counts the default branch's work merged into the order's branch as the order's change. A file still exactly as the last merged default-branch commit (`origin/HEAD`) has it is left out of the grade, its scope check and its test-protection check; a file the order also edited still counts.
  
  A change inside another open order's scope is also left to that order when that order was accepted from this order's base or an earlier one, since its grade sees all of the change; one an order accepted later could not see stays this order's.
- fe3fc8a: **Fixed:** `printf`, `test` and the other commands that read an array subscript as arithmetic are no longer refused when a `[` and a `$` appear only inside a `$(…)` they are given, as in `printf '%s' "$(sed -n '/^[a-z]/p' f | rg -c -- "- $p")"`. The command inside is judged on its own, and a subscript in the word itself, such as `"a[$(cmd)]"`, is still refused.
- 3ff1863: The configuration reference and the test-run docs now say that a stage does not get variables from the shell that runs `test-run`, so a gate's result does not depend on who ran it, and how to give a stage a value it needs: set it at the start of its command, as `["env", "STEP_TIMEOUT=3600", "pnpm", "selftest"]`.

## 0.1.18

### Patch Changes

- c96eda8: **Fixed:** a download held in a variable or compared, such as a loop that waits on `c=$(curl -s -o /dev/null -w '%{http_code}' …)`, is no longer refused as running downloaded code. A download that becomes the command, feeds a shell or interpreter, or shares a call with one is still refused. The refusal for a Git checkout or patch beside other commands now says it can make a symbolic link, not that it does.
- bbc7295: Three false alarms are gone.
  
  **Fixed:** a `jq` filter that only mentions `env` inside a string, such as `test("local|env")`, is no longer refused as printing the environment; `env`, `$ENV` and `\(env…)` in the filter's code still are. `doctor` no longer warns about the team settings kept under `cockpit/adopted/`, which sync merges into the root's. The message for a stack with no recorded bring-up now says that a stack started by an earlier release counts as not yet up, and that `up` fixes it.
- 398f970: **Fixed:** a glob or a missing file name below a package-manager link inside the checkout, such as `rg -n createSocket node_modules/pkg/src/*.js` under pnpm, is judged where the link leads instead of being refused as a path the guard could not inspect. A glob that can match an environment file there is still refused.
- b6ff3ec: Two stops on ordinary work are gone.
  
  **Fixed:** `git merge` is judged by what the other branch changed since the common ancestor, so merging main into a branch that retired a hook or setting main still carries, unchanged, is no longer refused. A merge that brings a changed guard control or agent setting is still refused. `up` starts a stack again when its containers stopped outside cockpit, as after a machine sleeps, instead of asking you to run `sleep` first; this applies when the stack's progress is this checkout's and no other session holds it.
- 088e8bf: `test-run` now saves each stage's output under `.cockpit/local/` and, when a stage fails, prints the file's path and the last 40 lines (also in `--json`), so a failure no longer needs the test command run again by hand. Stages with `requires_stack = false` now get the leased port variables when this checkout holds a stack, so their tests no longer fall back to base ports that may belong to another checkout's stack.

## 0.1.17

### Patch Changes

- c2861fb: Removed the shell-registry migration path, which no installed cockpit used.
  
  **Removed:** `cockpit registry-resolve` and the `--registry` option of `init`. `init` now only observes the repositories it is pointed at and asks for the rest.
  
  Upgrade: a product that still has a shell registry can run the migration once with 0.1.16 (`registry-resolve` and `init --registry`), or start from a fresh `cockpit init`.
- 6af0257: Two person-run steps are gone.
  
  **Removed:**
  
  - `cockpit selftest`. What each agent tool loads and enforces is measured by the cockpit maintainers and published in the capability matrix (`docs/capability-matrix.md`); nothing on your machine needs to run or approve a probe.
  - `cockpit runtime measure` and the check that refused until it had run. `up`, `session`, `down` and `reset` no longer wait for a measurement of this machine's runtime.
  
  **Changed:** every command that runs the stack checks that Docker answers and that Docker Compose is 2.35.0 or later, and refuses with one `RUNTIME_UNAVAILABLE` that names the cause and the fix. `doctor` and `preflight` report the same before the first `up`.
  
  Upgrade: stop running `cockpit selftest` and `cockpit runtime measure`, and remove them from any script, CI job or `[[guards.allow]]` rule that names them. Delete `.cockpit/local/probes/` and `machine/runtime-measurements.json` under cockpit's state directory if you want the space back; nothing reads them. `[environment.machine]` is unchanged.
- 99d2fd7: A Node upgrade or a second Node install no longer holds guarded calls. The hook runs Node by the path `sync` found on your search path, such as a package manager's link, and the guard runs under whichever Node is there. `doctor` no longer reports that the Node differs.
  
  The guard no longer tries to prove which cockpit a launcher starts. `cockpit`, `npx --no cockpit`, `./node_modules/.bin/cockpit` (pnpm's shim included) and `node <path>/cockpit.mjs` under any Node all count as cockpit, from any directory, and `doctor` no longer warns about an unproven launcher. A package manager's spelling, such as `pnpm exec cockpit check` or `npm run cockpit:check`, no longer prompts a person: the guard refuses it and names the spelling to use, so the agent respells it. The guard still asks before the cockpit commands that change what agents may do or wait for a person: `reset --apply` without a declared seed, browser commands without preapproval, an operator-gated `--profile`, `use` of a checkout outside the configured roots, `--interactive`, `init`'s answer and scaffold flags, `sibling add`, `sibling remove` and `tool remove`. Every other cockpit command runs as any program does, and reports a wrong option or service itself.
  
  A command using process substitution, such as `diff <(ls a) <(ls b)`, is no longer refused on macOS, and `git stash && … && git stash pop` in one call no longer prompts.
  
  The package no longer ships the native evidence validator left over from the removed `selftest`.
  
  Upgrade: run `cockpit sync` once in a terminal, as after every release.
- 53fbaa3: One rule decides who may do what, and a person confirms in one place.
  
  **Changed:**
  
  - An agent may do everything except apply a `cockpit.toml` change that widens what agents may do (a new allow rule, read or write path, sibling, MCP approval or wider tool access, a `[work]` or `[testing]` change, and the like). Until a person syncs such a change, `check` and an agent's `sync` report `GUARD_CONFIG_WIDENED` and the guard keeps judging calls under the configuration last synced. `work` commands, `test-run` and the browser commands refuse until a widening `[work]`, `[testing]` or `[browser]` change is synced. The guard's authority is now the configuration last synced: while `cockpit.toml` is missing, a link, unreadable or does not load, calls are judged under that record instead of being held, so the agent repairs the file with any tool, and deleting, emptying, relinking or locking `cockpit.toml` is no longer refused. `doctor` warns about an unsynced widening as `check` fails on it.
  - `sync --interactive` shows one preview of what widens and of the MCP servers it would enable, with what each runs and the environment names or headers it gets, and asks one yes. On yes it writes the MCP approvals into `[mcp.approved]` itself. Nobody types or copies a hash.
  - `init --answers <file>` and `init --interactive` write the cockpit right away. Review what they wrote in the diff before you commit; answers no person stated carry a `# Not stated by a person` comment.
  - An agent may `reset --apply` where `[environment] seed` is declared, and preview a reset anywhere. Without a seed, a person runs `reset --interactive` and answers yes. `stacks prune --interactive` asks for a yes, not a typed digest.
  - `sync` removes files it generated before and no longer generates, without asking.
  - An `[mcp.approved]` entry no MCP source declares refuses every sync until it is deleted, so a yes never covers a server it did not show.
  - Where the record of the configuration last synced is missing or no longer loads, as after this upgrade, an agent's `sync` is refused and `sync --interactive` asks for the yes saying it cannot show what changed, listing every MCP server the yes leaves enabled.
  - A cockpit command an agent runs on a configuration other than its cockpit's own, through `--config` or `init <root>`, asks a person.
  - A removed key in `cockpit.toml` is named with what replaced it.
  - `upgrade` refuses a version older than the installed one; going back is a package-manager install.
  - Work-order steps are the agent's, except the few that would let an agent lower the bar its own work is held to, and `work retry`.
  
  **Removed:** the `[autonomy]` and `[work.gates]` tables, the top-level `unconfirmed` list, `cockpit confirm`, `init --accept-preview` and `--accept-defaults`, `work answer --interactive`, the `ci` decider in work orders, `.cockpit/policy.json`, and the `confirmed` field of a provenance (an MCP source's `provenance` is now optional).
  
  Upgrade: delete `[autonomy]`, `[work.gates]` and the `unconfirmed = [...]` line from cockpit.toml, and `confirmed = true` from any provenance. Stop running `cockpit confirm` and drop `--accept-preview` and `--accept-defaults` from any init script. Delete `.cockpit/policy.json` and `.cockpit/local/answer-confirmations` if present. If you relied on `[autonomy] reset = "agent"`, declare an `[environment] seed` instead. Then a person runs `cockpit sync --interactive` once: it shows what widens and which MCP servers await approval (all of them under the old `mcp_approve = "agent"`), and asks for one yes.
- 96c62ee: Simplify the stack runtime's internals. Doctor and preflight now report a port collision with many foreign listeners as a failed port row, naming as many listeners as fit, instead of losing every runtime check.
- 0c5360d: The guard asks far less. A command now runs unless it names something on the blocked list: a secret or `.env` file, a credential store or key file, a declared host, a guard file or agent setting, the installed cockpit, or a forced or protected-branch push. Unknown programs, inline code, containers, variables, globs and reads it cannot prove all run, as a project script does. The guard now reads `if`/`else` as it reads loops. Shell it does not read, such as `case`, `[[ … ]]` or `eval`, asks, since bash can run code from inside it; it is refused when its words name something refused, as below. Write it as plain commands joined with `&&`, `[ … ] &&` or `if`, or a script file.
  
  The blocked list is checked in every word of a call, wherever the word sits: `cat $(echo .env)`, `echo .env | xargs cat`, `ls .env` and `corepack pnpm exec git push -f` are refused. A name inside a commit message, a search pattern such as `rg '\.env' docs`, and documentation names such as `.env.example` still run. Inline code meets the whole blocked list. Shell the guard does not read is refused when its words name a secret, credential store, guard file or declared host, or spell a forbidden push, downloaded code piped to an interpreter, privilege escalation or a person's deny rule, and otherwise asks. Hook-skipping variables such as `HUSKY=0`, `git clean -x`, removals outside the cockpit, a search that would read an existing secret, and `docker inspect` of a container's environment are refused too.
  
  Git commands chained in one call, such as `git stash && git rebase main && git stash pop`, run. Removing `node_modules` stays refused, since it holds the code the guard runs, and the refusal now says to reinstall with the package manager's clean install instead.
  
  A person is still asked before merges, releases and other `gh` changes, `git clean -f`, a push or Git write the guard cannot resolve, Git location variables, and cockpit commands that change what agents may do.
  
  In Claude Code the guard now answers allow for a call it judged, so those calls run without a prompt; your own deny rules still win. A guard hook that times out in Claude Code now refuses its call instead of letting it run, and a guard script refuses a check left by a sync from another cockpit release until this cockpit is synced. Refusals reach Claude Code and Codex as a reason only, without the hook command printed before it.
  
  Sessions started in a cockpit subdirectory now get the Read and Edit deny rules too, and a session in a cockpit below its repository's top is guarded under a linked spelling of its path. The registered hook command no longer changes between releases, so Codex keeps trusting it after an upgrade. Agents can stage the guard script exactly as the last sync recorded it, so an upgrade can be committed.
  
  `[guards] default` is gone, and `[guards] external_reads` now defaults to `"native"`, which leaves reads outside the cockpit to the agent tool. A team that needs a stricter boundary runs the agent tool in its own OS sandbox.
  
  Upgrade: remove `default` from `[guards]` in `cockpit.toml`, set `external_reads = "grant"` there to keep reads outside the cockpit behind exact grants, run `cockpit sync`, then trust the changed hook once more in Codex (later upgrades keep the same command).
- 8c494f4: `sleep`, `down` and `reset` finish what an interrupted run left when you run them again.
  
  **Changed:** each takes a lock on the stack, stops it, reads what Docker reports now, removes this stack's resources by id, and reads Docker again to confirm they are gone. If one is interrupted, run the same command again: it removes only what is still there. A resource Docker reports it no longer has counts as removed. A lock left by a killed command is taken over by the next one. If a container of the stack appears while `down` or `reset` runs, as a leftover `docker compose up` can start one, the command refuses and keeps the stack and its ports; run it again. While one runs, another refuses with `STATE_LOCKED` and `up` refuses to lease the stack's ports. A state lock left by a command killed while taking or releasing it is now taken over by the next command, as one left by a killed holder already was, and a lock no longer stays quarantined until a person removes it. A stack's lifecycle progress, whether it has come up, and when its seed last succeeded now live in one record; `setup` no longer writes lifecycle state. A stack started by an earlier cockpit reads as not yet up, so `preflight` treats it as before its first bring-up until the next `up`, which runs the seed once more. A listener on a leased port that no cockpit session started is now a `PORT_FAMILY_COLLISION` warning beside a passing check, not a failure, and is identified from one read of the sockets and processes. An approved `reset` refuses with `RESET_CONFIRMATION_MISMATCH` when the stack changed after its preview; run it again to approve the current targets.
  
  **Removed:** the detached supervisor that tracked a removal in progress, and the refusal that asked for an interrupted attempt to be repaired by hand. Ctrl-C or SIGTERM during `sleep`, `down` or `reset` now ends the step it started and waits for it before exiting; only a step left by SIGKILL keeps running, and the next run no longer stops it. `stacks --json` no longer reports `state.draining`.
- d1d6876: Fewer steps and fewer rules nothing used.
  
  **Changed:**
  
  - A team's own `.claude/settings.json`, `.codex/config.toml` or `.codex/hooks.json` is adopted by moving it to `cockpit/adopted/<the same path>`. Every `sync` merges what is there. `sync --adopt` and the `[[surfaces.adopted]]` rows are gone.
  - `preflight` and `doctor` warn about an env schema gap (`ENV_SCHEMA_UNHEALTHY`) instead of failing on it.
  - A work order spends an attempt only on a grade with an `unmet` verdict. A failed check no longer counts, and `work check` records nothing. `checks` and `off` grading have no attempt cap.
  - `browser drive` and `browser screenshot` work on any version of a listed agent tool, not only the versions measured in August.
  - A skill you add needs only a `name` and a `description`. The other skill metadata fields, the line cap and the one-procedure rule no longer apply to your skills.
  - A provenance needs only `source` and `reason`. `observed_on` and `kind` are optional.
  - Bootstrap records of checkouts that no longer exist are removed from the machine state directory.
  
  **Removed:** custom harnesses (`[[surfaces.harnesses]]`), the Claude plugin bundle (`[surfaces] bundles`), `[testing] native_hooks` and `native_hook_policy`, and an unused internal helper.
  
  Upgrade: delete every `[[surfaces.adopted]]` row from cockpit.toml and keep the files under `cockpit/adopted/`; also delete `native_hooks` and `native_hook_policy` from `[testing]`, and any `[[surfaces.harnesses]]` or `bundles`, if present; then a person runs `cockpit sync --interactive`.

## 0.1.16

### Patch Changes

- fa91919: **Security:** 0.1.15 and earlier let an agent rewrite the guard through Git, for example `git checkout -b <new> <rev>` or `git pull --ff-only` onto a crafted commit. Upgrading closes these:
  
  - Git checkouts, resets, restores, stashes, merges and new worktrees are judged against the files on disk, not HEAD.
  - A Git write the guard can't fully resolve asks, as do Git plumbing that crafts objects or moves refs, `bisect`, submodule updates and every `git pull` in a cockpit holding the guard.
  - The hook runs the guard script only when it matches the fingerprint sync records below `~/.cockpit/guards`. A guard changed by any route holds every call until a person runs sync, and `doctor` reports the mismatch.
  - A background job that loops, writes files or runs a Git write asks; Claude Code's Monitor tool now reaches the guard.
  
  **Agent workspaces:** agent tools use their own files with no guard configuration.
  
  - Claude Code writes its auto memory and plans for this cockpit and its session scratchpad; Codex writes its memory notes. Agents read back this cockpit's Claude Code projects and the session's own files.
  - What the tool writes itself is read-only to agents, a subagent's user-level memory asks, and reading anything else in a tool's home (settings, history, other projects and sessions) asks. Logins stay refused.
  - Temp directories are not agent workspaces: other tools keep scratch files inside the checkout or under a write path a person adds.
  
  **Sessions started below the root:**
  
  - A Claude Code session started in a cockpit subdirectory is guarded: sync repeats the registration in the root's `.claude/settings.local.json` (and the repository top's, for a cockpit below it). `doctor` warns when it is missing or when any settings file sets `disableAllHooks`.
  - The hook stops its search for the guard at the nearest `.git`, so a worktree kept inside the checkout runs its own guard.
  - Agents can't write an agent tool's settings, hooks, MCP configuration, plugins or tools at any depth, by any writer, Git and archive extraction included. `git init`, `clone`, `submodule add` and `gh repo clone` inside the cockpit ask, and `doctor` reports nested repositories and unguarded worktrees.
  - A skill, command or agent file asks when it registers hooks or MCP servers, runs shell (`` !` `` or a `` ```! `` block) or grants the shell in `allowed-tools`.
  
  **After upgrading:** run sync; Codex asks a person to trust its hook again.

## 0.1.15

### Patch Changes

- d9b1270: An order's grade no longer judges another open order's work. A long-lived order's grade diffed the whole tree, so it failed with `WORK_TEST_WEAKENED` for test files a later order deleted. A changed path outside an order's `scope` and inside another open order's accepted `scope` is now that order's: the grade, `work acknowledge` and `test-run` leave it out of the change, `outOfScope` and test protection, and list it under `otherOrders`. A path in the order's own scope, or one that differs between the two orders' bases, stays its own. `cockpit grade` with a `scope` does the same. An order whose grade left changes to an order that then closed partial or abandoned must be graded again before it closes as done, and once it has closed done, the order holding those changes closes partial or abandoned only through a person or CI.
- 065ec50: The guard reads more of the shell agents write, so fewer safe commands stop an autonomous session, and it refuses one more thing that is actually dangerous.
  
  - A live payment secret or restricted key (`sk` or `rk`, then `_live_` and the key) written into a command's arguments or assignments is refused, since a command line lands in shell history and transcripts. A test key of the same shape still runs.
  - `mv` or `cp` onto an existing file inside the cockpit no longer fails with "Guard path inspection failed (ENOTDIR)". Writes to a guard control or outside the roots are still refused.
  - Loops followed by a redirect or pipe, `while` and `until` loops, subshells `( … )`, brace groups that feed a pipeline, process substitution `<(…)` and `"${PIPESTATUS[0]}"` are judged by the commands inside them. `xargs` runs its command with the words from standard input as an argument the guard cannot see, so a command that would read or write what they name asks instead of failing to parse. A shell or interpreter given a word naming `<(…)`, `/dev/stdin` or another descriptor, as its script or an option's value, and `make -f` or `awk -f` reading one, asks, as inline code does.
  - A function a command defines is judged as the commands in its body, whether or not it is called, because zsh runs `TRAPEXIT`, `zshexit` and similar functions unasked. A body that reads a secret or names a declared host is now refused.
  - `cmp` and `diff` are read-only commands, so comparing a guard control with its adopted copy runs. Writing a control is still refused.
  - `git remote get-url`, `git remote -v` and `git ls-remote --get-url` run while no configured remote URL or http header carries a credential, and are refused with that reason when one does.
  - `gh` reads (`pr view|list|checks`, `run view|list|watch`, `issue view|list`, `repo view`, `auth status`) run in the strict mode too. `gh run rerun`, `gh workflow run`, `gh release create|delete`, `gh secret set` and other commands that publish, delete or spend now ask, and a `gh --jq` filter that reads the environment is refused.
  - A working directory reached through a link is refused with a reason naming the link and the way forward (name the path through the link from the checkout), instead of "Guard path inspection failed".
  - The refusal for a call whose working directory differs from the guard's names both directories.
- 99782e6: New `[guards]` keys let an agent work with less waiting while dangerous actions stay refused:
  
  - `secret_paths` declares files and directories, in the cockpit or a sibling, that agents never read, write, search or stage, in every guarded tool. Claude Code's own Read and Edit tools are denied them too.
  - `related_checkouts` lets agents read, search and run read-only Git in another checkout, such as the upstream of a tool you install. Writes and other Git commands there stay refused.
  - `unresolved = "deny"` refuses instead of asking, keeping the reason and the route, so an autonomous session continues another way.
  - `write_paths` lists locations outside the cockpit, such as `~/Downloads`, where agents may write, following the rules of `read_paths`. Agent and shell configuration, credentials, secret names, guards, Git hooks and scheduled jobs stay refused there.
  
  Adding a secret path or refusing unresolved commands narrows and needs no person. The other keys widen and wait for a person's `sync --interactive`.
  
  An ask that a `[[guards.allow]]` entry would admit now names that exact entry. While `cockpit.toml` does not load, an agent may correct it, without touching `[work]`, `[autonomy]` or MCP restrictions, and run `check` or `sync --dry-run`; everything else stays held. A version mismatch between the installed cockpit and the generated guards now says whether to reinstall dependencies or sync. An edit refused because the tool decoded a TOML `\u` escape now says so and how to spell it. The generated Claude Code and Codex hook command is one short line, so refusals no longer print a long shell program. Setup now warns when test output lands in a secret path.
  
  A call that makes or moves a symbolic link now runs nothing else: a link moved within one call could reach the guard script or a secret that the call's other commands were judged without. A path spelled through `/System/Volumes/Data` or `/Volumes` that reaches the cockpit or a granted location is refused. Hard links, clones and archive downloads count as links for that rule, and writing a file that has another hard link is refused. No agent writes a `.cockpit/guards` path or a `.cockpit` directory anywhere. The destination of `rsync`, `scp`, `ditto` and similar writers inside the cockpit is judged as a write, so none can replace the installed cockpit or the guard. The Codex hook finds the cockpit above a session started in a subdirectory, and blocks when more than one guard script is on the way.
- 36165b2: The guard now holds secrets that only Git history, a pull request diff or a followed link would print:
  
  - A Git command that prints committed content (`diff`, `show`, `log -p`, `grep`, `blame`, `cat-file`, `archive`, `format-patch`, `whatchanged`) is refused when a pathspec or `rev:path` names an environment file, a secrets directory, a declared instance or a `[guards] secret_paths` entry, in both modes and whether or not the index holds it now.
  - A command that can print a commit, such as `git log -p`, `git show <rev>` or `git grep <pattern> <rev>`, now asks while any commit reachable from a ref, a reflog or a revision it names holds such a file, not only the index. Limit it with `-- <path>`. In a very large history the check can take seconds, and past its time limit the command asks. `git cat-file -p` of an object other than a `rev:path` or `HEAD` asks, and the plumbing diffs (`diff-tree`, `diff-index`, `diff-files`, `merge-tree`) are no longer allowed unread. An option's value, such as `git log --grep .env`, no longer counts as a path.
  - `gh pr diff` is judged as `git diff <rev>` is: it runs from the repository's top while neither the index nor history holds a secret, and asks otherwise. With `--repo`, a URL, or from a subdirectory it asks. Under the allow default `gh search code` and `gh api` reads of files or patches ask too. `gh pr diff --name-only` runs.
  - `zip` (without `-y`), `scp` and `rsync -L`, `-k` or `--copy-unsafe-links` follow links below the trees they read, so a tree holding a link now asks, as `diff -r` already did.
  - Claude Code's `Read` deny rules for a declared instance or secret path with a non-ASCII name are written in both Unicode normal forms, since Claude Code compares them literally while macOS resolves either spelling to the file.
- edec0d3: Every command now says when it took over a state lock left by a killed command. Only `up`, `sleep`, `session`, `down` and `reset` reported `STATE_LOCK_RECLAIMED` before; `init`, `stacks prune`, the claims and ports commands, `test-run`, and the work and browser commands took the lock over silently. They now name the old holder's process and command and point to `doctor`, as the lifecycle commands do.
- 5de5625: A runtime command killed while it held cockpit's state lock no longer blocks every later `session`, `up` and `test-run`: the next command takes the lock over once the holder's process is gone from this host, and reports `STATE_LOCK_RECLAIMED`. A lock written on another host, from inside a container or sandbox, or by an earlier release is still refused.
  
  A command that finds the state lock busy now waits a few seconds instead of failing at once, and `STATE_LOCKED` names the holder's process and command.
  
  `cockpit session` tells you to run `sleep` after a failed run only when an earlier `up` from your own checkout still holds the stack, not when another checkout holds it.
  
  `preflight` and `doctor` warn (`GIT_WORKING_TREE_DIRTY`) about uncommitted changes in the cockpit instead of failing; a repository with no commits still fails.
  
  When a failed service's logs cannot be collected, the error names the `cockpit logs --service <name>` command that shows them.
  
  `cockpit env keys` marks the names a schema writes no value for, and the missing-variable error points at `env keys` to find them.

## 0.1.14

### Patch Changes

- 53affd9: `work grade` now shows the evaluator the files under `workorders/` that the order's scope names. Before, every path under `workorders/` was left out as coordination, so an order whose work lives there, such as a register kept beside the orders, was graded with no changes: the evaluator had nothing to quote, and each `met` verdict read as `unclear`. Files under `workorders/` that the scope does not name, and cockpit's records under `.cockpit/`, stay out. `cockpit grade --criteria` applies the criteria file's scope the same way.
  
  New `work retry --work-order <id> --note <the root cause> --interactive` lets a person grant an order at its attempt cap a fresh set of attempts at its unchanged contract and base, after reading what failed last and the cause. The record keeps the failed count, the cause and, in brief, what failed. It is always a person's step, whatever `[work.gates]` says.
  
  An amendment the agent accepts no longer resets the attempt count, so reordering a list in its own contract cannot undo the cap; one a person or CI accepts still does. The attempt-cap refusal names `work retry`, and `work accept` on an unchanged order now says that nothing changed to amend and what clears the cap, instead of a message that stopped at "unchanged since".

## 0.1.13

### Patch Changes

- 1dad6f2: A gate stage with `requires_stack = true` now runs against the stack a separate `up` started. `test-run`, and a work-order check that names a gate, asked for the stack's port lease under the gate's own session identity, which holds no lease. So after a successful `up` and a healthy `ps`, the gate ran no stage and reported DEGRADED with `stack unavailable: authenticated runtime observation failed: retained port authority is unavailable`. The same mismatch made `ps`, `logs`, `exec`, `restart` and `rebuild` refuse a stack started under another identity, such as `ps` outside a `cockpit session` whose wrapper started the stack, or inside a session that joined a stack a plain `up` started. These commands now read the ports as the holder the stack's lifecycle record names. That holder must still hold this checkout's active lease, so a stack whose lease was released or removed, or whose holder is recorded for another checkout, is still refused.

## 0.1.12

### Patch Changes

- 3cf1183: The guard now proves a cockpit command started by Node's absolute path, such as `/opt/homebrew/bin/node ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config cockpit.toml --dry-run`, as it proves the same command started by bare `node`. Before, it took that Node binary for the cockpit launcher itself, so the proof failed and an agent's `sync --dry-run` asked as a person's command even under `[autonomy] sync = "agent"`. The absolute path counts only when it is the `node` in a directory the agent's command search path names, spelled as that entry spells it. A `node` anywhere else, an interpreter option before the script, or a script other than the installed launcher still asks, and a `sync` while `cockpit.toml` holds an unapproved widening edit is still refused.
- 756b30f: A large change no longer stops `test-run`, `work grade` or `cockpit grade` before any check runs. Reading which files changed, and the test diff that test protection judges, were held to 64 KiB of Git output, so a change past that (a relocated history, a big fixture edit) refused with `EXECUTION_STDOUT_LIMIT`. Git's listings of changed, untracked and staged files now read up to 16 MiB, the bound cockpit's other Git listings use, and refuse past it rather than read in part. Test protection now diffs only the files it judges, tests and test-runner configuration, with each rename's two sides together, so its cost follows the test changes rather than the whole change; a weakening is still found anywhere in the change, and a changed binary fixture among the tests no longer refuses as invalid UTF-8. The grader's per-file diffs are read in batches rather than one Git process per file, which made a grade over a few thousand changed files take minutes. A deleted file whose name is now a directory no longer shows that directory's files, including ones whose content is withheld, as part of its diff, and a file's diff too long to read whole is reported unavailable rather than shown as its last part. A grade with more than 512 changed files outside scope no longer fails on an internal validation error: the order's record keeps the first 512 and the count as `outOfScopeTotal`, the grade still fails or is judged on all of them, and its message lists them up to a bound. `doctor` and `preflight` count a checkout with more than 64 KiB of `git status` output instead of reporting its Git evidence unavailable.

## 0.1.11

### Patch Changes

- f2286b2: Under the default guard mode, `shellcheck` and read-only `docker` queries no longer ask. `shellcheck` is judged like other readers: a secret file operand is refused, reads outside the roots follow `[guards] external_reads`, and an option it does not list asks. `docker image ls`, `docker images`, `docker ps`, `docker container ls` and `docker version` are allowed, and so is `docker image inspect` when its `--format` template reads only the image's identity (tags, digests, size). Anything that could expose a container's environment or reach another daemon still asks: `docker inspect`, `docker container inspect`, `docker image inspect` without such a template, `docker info` (it reports proxy settings), `exec`, `run`, `compose`, `-H`/`--context` and `DOCKER_*` variables. A `DOCKER_*` variable set or exported anywhere in a call now asks as `GIT_*` does, before any command, since it chooses the daemon and client configuration what follows uses. The strict mode is unchanged.
- f2286b2: `sync` now writes each agent tool's own write denials for the files the guard depends on: the guard script, its machine-local identity, the accepted policy, every hook registration, plugin and native configuration file, and the Git state in the cockpit and every sibling that chooses programs Git runs: `.git/hooks`, `.git/config`, every `config.worktree`, and each submodule's hooks and configuration under `.git/modules`. OpenCode's denial also covers a linked worktree's or submodule's `.git` file and the `gitdir` and `commondir` files that point Git at its repository; Claude Code's does not, because under its sandbox they stopped `git worktree add`, and a denial of `.git` itself stopped every Git write. Claude Code gets `Edit(...)` deny rules in `.claude/settings.json`, which its edit tools and shell redirects honour; OpenCode gets `edit` deny patterns in `opencode.jsonc`. `cockpit.toml` stays writable, and a person's `sync` and `upgrade` rewrite these files as before. A program run from the shell is refused only where the tool's sandbox covers the path: Codex's sandbox already keeps `.codex` and `.git` read-only, and Claude Code's sandbox, which a team turns on through its adopted settings, adds the same denials. The capability matrix records each tool's measured result, including what stays unprotected. OpenCode's permission block, including its secrets read denial, is now written even when no sibling is granted to OpenCode; before, a cockpit without one got neither.
- 68393ab: The generated OpenCode plugin keeps the guard's refusal and its reason when the guard exits before reading the whole tool call, such as when the guard script is missing. Before, the closed pipe surfaced as `cockpit restriction guard failed: spawnSync /bin/bash EPIPE` instead of the recovery message; the call was refused either way. A guard that exits 0 without reading the whole call still refuses it. Run `sync` to regenerate the plugin.

## 0.1.10

### Patch Changes

- 37c0989: `cockpit sync --interactive` refuses to take a confirmation inside an agent tool's session, where Claude Code sets `CLAUDECODE`, Codex `CODEX_THREAD_ID` and OpenCode `OPENCODE`: a pseudo-terminal an agent opens passes the terminal check, so a widening or weakening is confirmed only in a person's own terminal. The guard asks before a command removes one of those variables (`unset`, `env -u`, an empty prefix assignment) or the whole environment (`env -i`).
- 37c0989: The guard now allows by default. Inside the cockpit and its siblings an agent can run ordinary development commands without a prompt: Git work such as commit, merge, rebase, switch, stash, fetch, pull and pushes to work branches, builds, tests, package scripts, interpreters and `gh`. The guard refuses only its blocked list: secrets and credential stores (now including `~/.ssh` private keys, `~/.npmrc`, `~/.netrc`, `~/.config/gh/hosts.yml`, `~/.codex/auth.json`, cloud credentials and `.pem`/`id_*` key files, in every mode, and files named with `--body-file`, `-T` or `@file`), writes outside the cockpit (including `--output`, `curl -o`, `sort -o` and `sed -i`), force pushes, pushes to protected branches, remote branch deletion and rewriting a protected branch, declared hosts, changes to the guard itself (including `git -c` or `git config` keys that choose a program, and `--no-verify`), and privilege escalation. A bare `git push` is resolved to the branch it updates instead of asking. Set `[guards] default = "ask"` to keep the strict mode, where only classified read-only commands, declared commands and allow rules run without a prompt; changing it to `allow` waits for a person's sync.
  
  Two fixes apply in both modes: a `[[guards.allow]]` rule such as `["git", "push"]` no longer admits a push whose destination is unknown or protected, and no allow rule admits a write option that leaves the cockpit or a transfer option that runs a program (`--upload-pack`, `--receive-pack`, `--exec`).
  
  The setup, fix, explain and work procedures now tell agents to report a refusal of a harmless command as a cockpit gap and carry on, and to hand only refusals in the blocked list to the person.
  
  Upgrade: the guard now allows by default. Most `[[guards.allow]]` entries added to work around refusals are no longer needed and can be removed; an allow entry can no longer override a blocked item. Set `[guards] default = "ask"` to keep the previous strict behaviour. A person runs `cockpit sync` after editing `cockpit.toml`.
- 37c0989: The guard recognises a cockpit command by any path that leads into the installed package, however it is spelled: `node ./node_modules/@b00dea/./cockpit/dist/cli.js sync`, another case on a case-insensitive volume, or `node cockpit/dist/cli.js` from inside `node_modules/@b00dea`. Such a command is judged as cockpit, and while `cockpit.toml` holds an unapproved widening edit, any of them that runs `sync` or `upgrade` is refused, as the proven launcher spellings already were.
- 37c0989: More commands that print a credential are refused outright rather than asked about: `gh auth status --show-token`, `gh auth git-credential`, every `git credential*` and `git-credential-*` or `docker-credential-*` helper, `git ls-remote --get-url`, `security find-*-password` with bundled flags such as `-gw`, `kubectl config view --raw`, `gcloud config config-helper`, `aws sts assume-role` and `get-federation-token`, `aws sso get-role-credentials` and `docker compose config`, which interpolates environment files. Variable names holding `PASSWORD`, `TOKEN` or `SECRET` anywhere (`PGPASSWORD`), and `*_PWD`, `*_DSN` and `*_URI`, are judged as secrets. `git remote -v` and reading `.git/config` are allowed again unless a remote URL, an `insteadOf` base or an `http.extraHeader` in the repository's configuration carries a credential.
- 37c0989: More of what `curl`, `wget` and the decompressors write is judged as a write. `curl -w '%output{file}…'` writes that file; `-o` with a `#1` template from a URL glob writes below its directory; `-O` writes the URL's file name in the working directory or `--output-dir`, and `-J` anywhere there; `--etag-save`, `--hsts`, `--alt-svc` and `--libcurl` name files too. `wget` without `-O` writes the URL's file name in the working directory or its `-P` directory, and `-r`, `-m`, `-x`, `-p` or a server-chosen name anywhere below it. `gunzip`, `gzip -d`, `unxz`, `xz -d` and `bunzip2` write the name without the suffix. Writes to `/dev/null`, `/dev/stdout` and `/dev/stderr` through these options are no longer refused as writes outside the roots.
- 37c0989: `curl -K`/`--config` and `wget -i`/`--input-file`, which read their URLs from a file or standard input, ask, and a declared host in a heredoc fed to `curl` or `wget` is refused like one on the command line. Running a file the same call downloads, as in `curl -o i.sh … && bash i.sh` or `chmod +x i && ./i`, asks: download it, read it, then run it in a later call. `go run` of a module path such as `example.test/a/b@latest` asks. Bundled short options such as `curl -fsSo out` and `wget -qO out` are now read as the output files they name.
- 37c0989: `gh release download` and `gh run download` are judged by their `-D` directory: refused when it is a guard directory or the `-p` patterns could match a guard file there, and asked when the file names are unknown and the directory holds guard files, as the cockpit root does. `gh repo clone` and `gh gist clone` are judged by the directory they create. GitHub Copilot's `~/.config/github-copilot`, `~/.vercel`, `~/.netlify` and `~/.heroku` are credential stores. `pnpm -r` and `pnpm --filter` count a script any workspace package declares, read from `pnpm-workspace.yaml` or a `package.json` `workspaces` list. `jq --arg`/`--argjson`/`--rawfile`/`--slurpfile`, `tail -f`, `find … -quit`, a reading command given a glob inside the roots such as `wc -l src/*.ts`, and `base64` are allowed. A Git command or operand writer naming a directory that holds guard files, such as `git restore --source=<rev> .`, now asks instead of being unavailable.
- 37c0989: The guard closes more ways to rewrite a protected branch or publish what Git holds. `git config push.default` and `branch.<name>.merge` writes are refused, a push without a refspec under `push.default=matching` is refused, and one a configured `remote.<name>.push` steers asks. Pushing the stash is refused; `git stash -u`/`-a` is judged like `git add -A`; printing a stash, or patches across every ref, asks. On a protected branch, `git reset` with a mode to any other commit, `git pull --rebase` and a `git pull` that `pull.rebase` makes rebase are refused; `git pull --ff-only` stays allowed. A Git verb that is not one of Git's own commands, such as an alias, asks, `-c help.autocorrect` is refused, and `pre-commit`, `husky` and `lefthook uninstall` are refused as hook removal.
- 37c0989: A `gh api` call that writes, through `-X`/`--method` (attached or not), `-f`/`-F` fields, `--input` or a GraphQL mutation, now asks. One that deletes or force-moves a branch ref, commits a file to a protected branch (`branch=main`), merges into one (`base=main`) or changes a protected branch's protection is refused.
- 37c0989: The guard's own Git queries now read your global Git configuration, from `HOME` and `XDG_CONFIG_HOME` as your Git does, so a `push.default = matching`, a `pull.rebase = true` or a credentialed `insteadOf` set only there is judged: a matching push or a rebasing pull on a protected branch is refused, and `git remote -v` with such a rewrite is refused. Agents cannot write that configuration, since it lies outside the cockpit.
- 37c0989: Under the allow default, an argument holding a command substitution, or a variable this call set to one or to a path outside the cockpit, asks for any program but `echo` and `printf`, and `curl` or `wget` with any expansion asks. A path that climbs out of the cockpit with `..` anywhere in it follows `[guards] external_reads` like an absolute one. `for f in src/*.ts; do wc -l "$f"; done` is allowed when every item is visible inside the cockpit and the body reads each as a read-only command would. `rimraf`, `del-cli` and `trash` are judged as removers, and `corepack` asks, because the guard does not follow the program it runs.
- 37c0989: The generated guard hook registrations for Claude Code (`.claude/settings.json`) and Codex (`.codex/hooks.json`) now state a 30-second `timeout` instead of inheriting each harness's default; on a heavily loaded machine Codex reported a guard call as timed out after 5 seconds. Run `sync` to regenerate them; Codex asks you to trust the changed hooks again.
- 37c0989: Sync binds the guard only to the cockpit installed under the cockpit root: run from any other copy, it refuses with `GENERATED_EXECUTABLE_UNAVAILABLE` and leaves the guard as it was. A root with no installed package, such as cockpit's own development checkout, keeps the module it is already bound to. The guard refuses `node <copy>/dist/cli.js sync` or `upgrade` from a copy of cockpit inside the roots, recognised by its package.json, and asks for any other command run from a copy.
- 37c0989: An edit of `cockpit.toml` that does not widen what agents may do no longer holds every guarded call except `cockpit sync` and `cockpit check` until it is synced. Such an edit grants nothing the last sync did not, so the guard now judges calls under it straight away, and a restriction it adds, such as a new `[[guards.deny]]` rule, is in force at once. The policy pin still applies, and restoring the exact configuration last synced is still admitted. `check` still reports the edit as `GUARD_CONFIG_UNSYNCED` until you run `sync`, which regenerates the files the edit changes. An edit the guard cannot build a policy from still holds every guarded call.
- 37c0989: The allow default now admits the development tools the guard knows, each judged by its own rules: Git and `gh`, package managers and the programs and scripts they run, languages and build and test tools running project files, reading and text utilities, file utilities inside the cockpit, archive and copy tools, `curl` and `wget`, a program the project ships inside the cockpit, and cockpit's own commands. Any other program, such as `ssh`, `kubectl`, `docker compose exec`, `osascript` or `launchctl`, asks, and so does inline code (`python3 -c`, `node -e`, `ruby -e`, `deno eval`, `find -exec`, `awk` calling `system`, `sed` with `e`): a blocked list over a shell is never complete, because a program the guard does not understand can do what the list forbids without naming it. A `[[guards.allow]]` rule admits a program your project needs; it still never admits a blocked command. `ps -o …` no longer counts as an environment dump.
  
  Upgrade: if an agent's work now asks for a program the guard does not know, a person adds a `[[guards.allow]]` rule for that exact command in `cockpit.toml` and runs `cockpit sync`.
- 37c0989: `npm exec vitest -- --run`, `pnpm -r build`, `pnpm --filter web build` and `pnpm --filter web exec vitest` no longer stop the agent. npm hands the program every word after its `--`, wherever that `--` falls, and pnpm's workspace selection runs the program in packages below the workspace root; the guard follows the program and judges it as it would judge it run directly. pnpm with `-C`/`--dir`, or with selection and a path that climbs with `..`, is still refused, because the guard cannot tell where those paths lead.
- 37c0989: The guard no longer holds a call because one of its words is longer than a file name may be. A commit message, search pattern or `echo` argument of 256 or more bytes without a slash made the guard's existence probe fail with `ENAMETOOLONG`, and the call was held as "Guard authority could not be read or revalidated", which read like a damaged installation. Such a word now names nothing, as a missing path does. A path the call names that the guard cannot inspect for another reason, such as a permission error, now holds the call with a message naming that path instead of the guard's authority.
- 37c0989: `git apply` and `git am` are judged by the paths their patch file's headers name, so a patch that rewrites the guard, a hook registration or an environment file is refused like any other write there; a patch read from standard input, or applied with `-p`, `--directory` or `--unsafe-paths`, asks. `unzip` is judged as a write of everything below its destination, like `tar -x`, so extracting into the cockpit root is refused, and `unzip -p`/`-c`, which print members the guard cannot list, ask.
- 37c0989: The guard no longer refuses shell commands that only read `cockpit.toml`. `diff cockpit.toml other.toml`, `sort cockpit.toml`, `pnpm exec cockpit check --config cockpit.toml` and other launcher spellings were refused with advice to use the editing tool, though none of them edit anything. Only a command that can write the file is refused now: a redirect onto it, a writer such as `cp`, `mv`, `tee` or a Git command other than recording one, `sed -i` or `perl -i`, or any program given a write option such as `-o` or `--output`. Its refusal says so and points to the editing tool, through which the guard compares the exact change.
- 37c0989: The guard no longer lets a launcher, a quoting trick or a git subcommand hide the command that runs:
  
  - zsh's `-` precommand is read as a wrapper, so `- git push --force origin main` is judged as the push behind it.
  - A package launcher is followed into the program it runs: `npx`, `npm exec` and `npm x`, `pnpm exec`, `pnpm dlx`, `pnpx`, `yarn exec`, `yarn dlx`, `bunx`, `bun x`, `bun run`, `uvx`, `uv tool run`, `uv run`, `poetry run`, `pipenv run`, and `pnpm <program>`, which pnpm runs as `pnpm exec` when the word names none of its own commands. The launcher is still judged as written, so a rule naming it keeps applying, and the program after it is judged as a wrapped command. A launcher option the guard does not read, such as `npx -c` or `pnpm exec -c`, is refused, as are `npm exec` and `yarn exec` with options after the program and no `--` before it, pnpm options that choose another directory or workspace packages for a program, and `pnpm with`. `npx --no cockpit` and the other cockpit launcher spellings are unchanged.
  - `script`, `flock`, `parallel` and `entr` are refused like `watch`: each runs the rest of its line in a form the guard does not read.
  - `git rebase --exec` (also `-x` and abbreviations), `git bisect run` and `git submodule foreach` are refused with a way forward: git runs their command from the top of the working tree or inside each submodule, not where the guard judges it.
  - A command that sets HOME or CDPATH with quotes inside the name, such as `export HO''ME=…`, or that hands `export`, `declare`, `read` or another variable-setting builtin a name the guard cannot see, no longer gets the hook's HOME or CDPATH applied to its `~` and `cd`. This also holds inside a `sh -c` string.
  - A download piped into `awk`, `gawk`, `mawk`, `nawk`, `nodejs`, `bun`, `deno`, `tclsh`, `lua` or `Rscript` is refused as downloaded code, and so are `deno` given a URL and a launcher whose package is a URL or a Git source such as `github:owner/repo` or `owner/repo`. A package from a registry is judged by the program it runs, as installing a dependency is.
- 37c0989: The guard reads more of what agents write in a shell command, instead of refusing it unread:
  
  - A commit message passed as `git commit -m "$(cat <<'EOF' … EOF)"`, the form Claude Code writes, is judged as the literal message. With an unquoted delimiter the body still expands, so it stays refused, and the reason now suggests quoting the delimiter or `git commit -F - <<'EOF'`.
  - Brace expansion such as `src/{a,b}.ts` or `part{1..3}.md` is expanded into the words the shell runs and each word judged. Nested braces, several expansions in one word, ranges over 256 words, letter or zero-padded ranges, and braces in an assignment or redirect target stay refused.
  - `command -v NAME` and `command -V NAME`, `bash script.sh` (also `sh` and `zsh`), and `sh -c '<literal command>'` are judged as commands. The commands inside a `sh -c` string, and inside any `$(…)` the guard reads, are judged like the rest of the call.
  - `sudo`, `doas`, `su` and `pkexec` are refused with a reason saying privilege escalation is a person's action. A download piped into a shell or interpreter (`curl … | bash`, `wget … | python3`, `gh api … | sh`), `sh -c "$(curl …)"` and `bash <(curl …)` are refused as downloaded code.
  - Commands that run code the guard cannot follow are now refused instead of judged as ordinary programs: `trap`, `let`, `coproc`, `repeat`, `[[`, shells such as `csh` or `tcsh`, programs that run the rest of their line in a form the guard does not read, such as `watch`, `unbuffer`, `chrt` or `taskset`, and builtins handed an array subscript holding `$(…)`.
  - `time`, `caffeinate`, `stdbuf`, `ionice`, `noglob` and `nocorrect` are read as wrappers, like `timeout` and `nice`: the command behind them is judged, and an option the guard does not know stays refused. A wrapper's short option may carry its value attached (`stdbuf -oL`) and plain short flags may be grouped (`caffeinate -dims`).
  - Refusals name a way forward: a glob suggests `rg --files -g` or `fd`, other `command` options name the forms the guard reads, and bare `env` explains that it prints the whole environment, which can hold credentials, and suggests printing one named variable.
- 37c0989: A guard call that has not decided within 25 seconds of starting now refuses itself, exiting 2 with a reason saying the guard ran out of time, instead of running into the agent tool's 30-second hook timeout, whose effect is not measured for every tool. It ends the processes it had started, such as Git, before it exits. Retry the call; a heavily loaded machine slows the guard.
- 37c0989: The guard closes bypasses an independent security review found in the allow default:
  
  - Input redirects are read like any named file: `sort < .env`, `base64 < ~/.ssh/id_ed25519` and `echo "$(< .env)"` are refused.
  - Cockpit commands its table does not admit, such as `sync` and `upgrade`, ask however they are spelled (`npm run cockpit:sync`, `pnpm --silent exec cockpit sync`, `node --no-warnings …/cockpit.mjs sync`) and whatever an allow rule says.
  - A push or history rewrite that rests on the current branch asks when an earlier command in the same call could have moved it (`git switch main && git push`).
  - Exported variables that steer Git, its hooks or the command search path (`export GIT_DIR=…`, `declare -x GIT_CONFIG_PARAMETERS=…`, `HUSKY=0`, `SKIP=…`, `set -a`) ask, and so do the same prefix assignments, whatever an allow rule says.
  - Protected branches: `heads/main` destinations, `git reset <rev>` and `git update-ref HEAD` on a protected branch, `git rebase <upstream> main`, `git send-pack`, `git update-ref --stdin` and GitHub API writes to a protected or deleted branch are refused or ask.
  - Credential stores: their directories and anything above them (`zip -r ~/.ssh`, `rsync ~/.aws/`), hard links to them or to `.env`, the macOS `/System/Volumes/Data` spelling, and more stores (`.pgpass`, `.gnupg`, `.vault-token`, `.authinfo`, `.config/git/credentials`, Terraform, Cargo, RubyGems, Maven and Gradle credentials, 1Password's config, `*.key`).
  - Commands that print a credential without naming a file (`gh auth token`, `git credential fill`, `git remote -v`/`get-url`, `aws configure get aws_secret_access_key`, `gcloud auth print-access-token`, `az account get-access-token`, `security find-generic-password -w`, `op read`) and environment dumps (`export -p`, `declare -x`, `set`, `printenv`, `ps e`, and variables named with KEY, PASS or PAT) are refused.
  - Assignment values, loop items and unexpanded globs that name or can match a secret ask; any command naming a path outside the cockpit follows `[guards] external_reads`.
  - Glob and magic Git pathspecs and `--cacheinfo` that reach guard controls are refused; `git checkout-index -a` and `git read-tree -u` ask.
  - Abbreviated `--no-verify` spellings are refused.
  - `rsync`, `ditto`, `scp`, `unzip`, `patch`, `uniq`, `split` and similar writers, and `git clone`, `init`, `worktree add` and `bundle create`, are refused when they write outside the cockpit.
  - `git init --template`, `git clone --template` and `git -c` with `init.templateDir`, `diff.external`, `submodule.*`, `trailer.*.command` or `core.alternateRefsCommand` are refused.
  - `/dev/tcp/<host>` redirects count as use of a declared host.
- 37c0989: A search through a package manager's link inside the cockpit's roots, such as `rg -n pattern node_modules/<package>/docs` where the package directory links into a store in the checkout, is no longer refused. The guard follows the link to its target and judges the search there with the same environment-file and secrets walk as any other search; a target outside the roots stays refused. Listing a directory through such a link (`ls`) is still refused.
- 37c0989: The guard now reads more of the names a shell expands before it judges them. `~name/…` names the home directory beside your own, so `~you/.aws/credentials` is judged as the credential store it is; a tilde at the start of an assignment's value expands as it does at the start of a word; and `$'…'` text is decoded, so `xxd app/$'\x2e'env` is judged as reading `app/.env`. `sudoedit`, `run0`, `runuser` and `osascript … with administrator privileges` are refused as privilege escalation, as `sudo` is.
- 37c0989: `zip`, `rsync`, `scp`, `ditto` and `diff` read every file below their sources, so the guard now walks those sources as it walks a recursive search, and asks when one holds a declared instance, an environment file or a secrets directory. A copier's or archiver's operand inside the cockpit that leads through a link is refused, since the write would land wherever the link points. `ln -s` to a target outside the cockpit asks, and a link to `/`, `/System/Volumes/Data` or a volume under `/Volumes` is refused as a link to the credential stores below them.
- 37c0989: The guard no longer holds every agent after a reboot. macOS gives the APFS Data volume a new device number on each boot, and the guard bound the cockpit checkout to its device and inode, so after a restart it reported "the cockpit checkout was moved or replaced" until a person ran `sync`. The checkout is now identified by its canonical path and inode, which still tell a replaced or moved checkout apart, and the Node fingerprint that spares the guard re-hashing Node on each call no longer includes the device number either.
  
  Upgrade: run `cockpit sync` once after upgrading; the local guard identity changes format and the guard holds calls until it is rewritten.
- 37c0989: The guard refuses or asks for more ways to reach a secret, a protected branch or the person's own tools, and admits more ordinary development.
  
  - Refused: `npm run env` (and yarn's and pnpm's), `make -p`, awk reading `ENVIRON`, `declare -p`/`typeset -p` of a secret's name and `git var -l`; `gh pr merge --admin`, `gh repo sync --force`, `gh repo delete` and `gh repo edit` of the default branch, visibility or merge settings; `npm`/`pnpm`/`yarn config set`, `delete` and `edit`, global installs, `npm link`, `go install`, `go env -w`, `cargo install`, `uv tool install`, `pip install --user`, `pipx install`, `gh config set`, `gh alias set` and `gh extension install`; a fetch whose refspec writes a protected branch and `git rebase --onto x y <protected>`; bundled and abbreviated force pushes such as `-uf` and `--forc`; an environment file or secrets path named to any known tool, uploads included, which used to ask; and the login files of opencode, Claude Code (`~/.claude.json`), Vercel, Wrangler, Stripe, Supabase, Fly, Netlify, Firebase, sentry-cli, hub and doctl, and shell histories.
  - Asks: `gh pr merge` without `--admin` and other `gh repo` edits; `npm config set --location=project`; installs from a URL or Git source with pip, uv, npm, pnpm, yarn and bun; awk that prints or pipes to a file; interpreters given code after other options, from a data or remote URL, or on standard input; `make --eval`/`-E`/`-f -`, `go -exec`/`-toolexec`/`-vettool`, `rsync -e`, `scp -S`/`-F`/`-o ProxyCommand`, `zip -TT`; `git -c trailer.<name>.cmd` is refused like the other program keys; a word joining a variable to text, and any variable a reading, copying or uploading tool is given; `pnpm <word>` and `bun run <word>` when the nearest package.json declares no such script, judged as the program instead.
  - Allowed: `git grep`, `git blame` and `git show <rev>:<path>`; `grep -C3`; `sed` substitutions and pattern addresses; `cat > file <<'EOF'`; `tar -czf`, `-xzf`, `-tzf` and dashless clusters; a known tool given a directory that holds guard files, such as `npx eslint .` at the cockpit root; `lsof`, `kill` and `pkill`, `gofmt`, `golangci-lint`, `rustup show`, `bundle exec`, `rspec`, `rake` and `pre-commit run`.
  - Messages name the next step: the allow default's reading-command ask names the forms it reads, Docker Compose points to `cockpit up`, `logs` and `ps`, unsupported writer forms and unclassified guard-file operands name what to run instead, an unknown push option is named, copying the installed package is no longer called a cockpit command, and a here-string says to pipe the text.
- 37c0989: An edit of `cockpit.toml` that widens what agents may do no longer holds every guarded call until a person syncs. The guard keeps judging calls under the configuration last synced, the copy it already authenticates in `.cockpit/local/guard-config`, so what was allowed before the edit is still allowed and the widened rule is not in force yet. While the edit waits, the guard refuses an agent's `cockpit sync` and `cockpit upgrade`, an edit that would change the pinned policy tables is still refused against the current text, and every refusal ends with a sentence naming the unapproved edit and the exact sync command a person runs. `check` reports the same as `GUARD_CONFIG_WIDENED`. Restoring the recorded configuration out of a widening edit is now admitted, as it is out of any other unsynced edit.
- 37c0989: Git commands that write another revision's files into the working tree are judged against the guard's own files. In a repository whose work tree holds the guard, its hook registrations, the secrets directory or a declared instance, `git merge`, `checkout` and `switch` to a revision, `reset --hard`/`--merge`/`--keep`, `cherry-pick`, `revert`, `rebase`, `stash`, `stash pop`/`apply` and `pull --ff-only` are refused when they would change one of those files, and ask when the revision does not resolve or an earlier command in the call could change it. Any other `git pull` there asks, since what it brings is unknown until it is fetched: fetch first, then `git merge --ff-only <remote>/<branch>`. `git am` of a mail whose body is base64 or quoted-printable, or of a file that names no path, asks.
- 37c0989: `selftest` runs with one command: `cockpit selftest --config cockpit.toml --interactive`. With no `--probe-specifications`, it writes fresh probe specifications for that run to a new file under the ignored `.cockpit/local/probes`, shows the same approval as before, bound to that file's digest, and runs. Each run writes its own file, so one from before an upgrade or a `cockpit.toml` edit is never reused. Without `--interactive`, or with `--json` or in CI, it still refuses and writes nothing. Keeping specifications under review in your tree works as before with `--write-probe-specifications` and `--probe-specifications`.
  
  `--write-probe-specifications <file> --replace` writes over an existing file, and the `OUTPUT_EXISTS` refusal names it, so you no longer invent new file names after every upgrade.
  
  When the guard was installed by `sync` under another Node than the one running an interactive `selftest` (a Node version manager in one shell and another Node in the next), `selftest` now says it is rerunning under the guard's Node and runs again under it, with the same arguments and the same terminal for the approvals. It does so only when that Node is still at the recorded path with the SHA-256 `sync` recorded; otherwise, or when the run is not interactive, it refuses with SELFTEST_GUARD_IDENTITY_MISMATCH as before. `doctor`'s GUARD_NODE_DIFFERS note says so too.
  
  The docs and the setup skills now say plainly that cockpit is usable once `check` passes and that `selftest` is optional native evidence a person runs when they want it; agents no longer treat it as an adoption step.
- 37c0989: The guard asks less often for harmless Git reads:
  
  - With `[guards] external_reads = "native"`, a read-only Git command in a repository outside the cockpit, such as `git -C <checkout> worktree list --porcelain`, `status`, `log` or `branch -a`, is left to the agent tool's own permission, as a named file read already was, instead of being refused. It must run alone in the call, from a directory holding its own `.git`, in the read-only profile's exact form: `-c`, aliases, external diff, pager options, writes and network access stay refused. Commands that print file content there, such as `diff`, `show` or `log -p`, pass only when that repository tracks no `.env*` or `.secrets` file. With the default `grant`, the complete command still needs a `[guards] allow` rule.
  - The read-only profile now also covers `git ls-files`, `git cat-file -t`/`-s`/`-e`/`-p` of one object, `git merge-base`, `git remote` (names only), `git branch -l`, and `git config --get <key>`, `--get-all` and `git config get` for a key in a section that holds no URL or credential, such as `user.name` or `core.editor`. Configuration writes stay refused; listings, patterns and keys such as `remote.origin.url` or `credential.helper` ask, and say to read one key instead.
  - `git fetch` still asks, since it writes objects and refs under `.git`, and the refusal now names the read-only alternative: `git -C <repository> log --oneline <branch>`.
- 37c0989: `preflight` and `doctor` accept a host process listening on a leased port that Compose does not publish when the `cockpit session` holding the stack started it. Until now every such port had to be free, so a dev server or fixture server kept on the host and started inside `session` failed health with `PORT_FAMILY_COLLISION`. The listener counts as the stack's only when the session is still running with its recorded process ID and start identity, every process listening on the port (from `lsof` on macOS, `ss` from iproute2 on Linux) descends from that session's wrapper and reads the same before and after the listing, its sockets cover every loopback address that answered and none belongs to a process the listing cannot name, and the same proof holds when read again before the verdict. A server started from another terminal or after a plain `up`, one another session, checkout or user started, and one that outlived its session still fail, and the finding now says why. While a session holds the stack, health is unavailable rather than passing when the socket listing or `ps` cannot be read.
  
  `up` run inside a session now also refuses a `COCKPIT_SESSION_PROCESS` that names a process it does not run under, since a recorded session now vouches for its descendants' listeners.
- 37c0989: The shipped cockpit skills now describe what the guard does after an edit of `cockpit.toml`: an edit that does not widen what agents may do is judged as written and the agent may sync it where `[autonomy] sync = "agent"`; one that widens, such as adding or removing a repository or removing an agent tool, is judged under the configuration last synced until a person runs `sync --interactive` and confirms it. They no longer tell agents that every edit holds every guarded call. Run `sync` to regenerate the skills.
- 37c0989: `sync` now refuses to apply an edit of `cockpit.toml` that widens what agents may do (the change `check` reports as `GUARD_CONFIG_WIDENED`) until a person confirms it. Before, the guard refused an agent's sync only where it could prove the command started cockpit, so an agent could apply its own widening through a package script such as `npm run cockpit:sync`, a package manager's `exec`, or `node` with flags, even under `[autonomy] sync = "person"`. Sync without `--interactive` now writes nothing and reports `GUARD_CONFIG_WIDENED` with the widened fields; a person runs `cockpit sync --config cockpit.toml --interactive` in a terminal, reads the change and answers yes, the same confirmation as a policy weakening. Sync judges the exact bytes it publishes, so an edit made while it runs cannot ride along, and `init` refuses such an edit too. A first sync, and a sync of an edit that does not widen, need no confirmation.
- 37c0989: `cockpit upgrade` now quotes the lines that explain a failed install, such as the package manager's 404 or the registry error, from both its output streams, instead of a runtime deprecation warning. When a package-age filter refused a release that is too new, the message says so and offers to wait or to exempt the package in your own package-manager settings.

## 0.1.9

### Patch Changes

- d0254e9: `selftest` no longer asks you to approve a run whose Claude Code guard probe cannot run. `sync` records the Node it ran under and the guard hook keeps running that Node, so when `selftest` ran under a different `node` (a Node version manager in another shell, say), the probe was refused only after every approval, as an unnamed changed input. `selftest` now compares the installed guard identity first and refuses with SELFTEST_GUARD_IDENTITY_MISMATCH, naming both Nodes and the two ways forward: run selftest with the recorded Node, or run `sync` under the current one and then selftest. When the Node at the recorded path was upgraded in place, it says so and gives the one remedy that works: run `sync`.
  
  When a reviewed input does change during a run, the message now names it and its path: the approved executable, a probe control, the guard identity, the configuration recorded for the guard, `cockpit.toml`, the Node or cockpit module the guard runs, or the generated Bash guard, or says the step's dispatch window closed.
- d0254e9: `selftest` reports what it measured more truthfully:
  
  - Instruction loading is measured on the whole root `AGENTS.md` the tools load, your own text included, not only cockpit's region, so a team guide that pushes cockpit's text past Codex's size limit now fails that cell instead of passing.
  - With no `[guards] vendor_endpoint_hosts`, the Claude Code guard-firing cell is pending as the new `guard_host_undeclared`, telling you to declare a host, instead of being blamed on a missing protocol. Cells cockpit cannot measure, such as Codex guard firing, say plainly that they stay pending.
  - `summary.complete`, which could never be true, is replaced by `summary.measurementComplete`: true only when every cell with a supported protocol produced evidence. Skill reviews are listed beside it as a person's judgement that cockpit cannot perform or record.
  - The interactive approval shows each command once per skill template with the skills it runs for, and shows any row that template does not reproduce exactly in full; you still approve the same file digest.
  
  `sync` now copies a sibling guide's `@` import of a file the sibling holds as a plain path from the cockpit root, since in the cockpit root it named the wrong file or none; package names and handles are copied as written. `doctor` reports GUARD_NODE_DIFFERS: as information when the guard hook runs a different Node than the command, and as a warning when the Node at the recorded path changed in place, which holds the guard's calls until `sync` runs again.
  
  In a cockpit whose probe-specification file was written before this release, write a fresh one as `selftest` asks.
- d0254e9: `selftest` now measures Claude Code instruction loading in every cockpit, whatever its `cockpit.name`, and when your own `CLAUDE.md` already imports `AGENTS.md`. The check that the generated `CLAUDE.md` imports `AGENTS.md` accepted only one cockpit name, and a team `CLAUDE.md` that cockpit leaves in place was not found at all, so the cell failed with a "run sync" remedy that changed nothing. The probe now loads the guide through your file as `sync` read it, notes beside the `@AGENTS.md` line included. Package names and handles such as `@acme/ui` are not imports. A `CLAUDE.md` or `AGENTS.md` whose `@` token can reach a file, or an `AGENTS.md` with an HTML comment spanning several lines, is recorded `native_protocol_unsupported` with what to change to make the cell measurable; one-line comments are measured.
- d95ae63: `upgrade` no longer reports "already current" when the package manager's minimum-package-age filter
  hid newer releases from the latest lookup. It now refuses with `UPGRADE_LATEST_FILTERED`, names the
  registry's real latest the way `doctor` reads it, and gives the exact-version command to run. A failed
  install that carries the same filter notice says so. If you ran `upgrade` on such a machine and saw
  "already current", run `upgrade <version>` with the latest version from `doctor`.

## 0.1.8

### Patch Changes

- 463a0bf: `selftest` no longer throws away a whole approved run when one cell's probe fails. That cell is recorded `human_needed` with the new reason `probe_failed` and what failed and what to do, every other cell is still measured, and the evidence and report are written. The command exits non-zero and its summary leads with each failed cell. A change to the reviewed artifact, configuration, generated manifest, approved executable or guard runtime, an unusable probe directory, or evidence that fails validation still stops the whole run.
  
  Before you approve a run that includes the Claude Code guard probe, `selftest --interactive` now lists every hook registration in the generated `.claude/settings.json` that cockpit did not generate, with its event, matcher and command. Claude Code can run each of them during the probe.
- ce2d303: `selftest` now measures Claude Code guard firing when the team's own hooks sit beside cockpit's guard in `.claude/settings.json`. It previously stopped with `SELFTEST_EXECUTION_INVALID: probe execution could not establish guard-firing for Claude Code` and no reason. The broken control now replaces only cockpit's guard command, found by the exact command `sync` generated, so the team's hooks run unchanged under both controls. If one of them refuses a probe command, the failure names the registration and the hook's reason and asks for the probe's two commands to be let through, keeping the hook in place.
  
  Every other SELFTEST_EXECUTION_INVALID from a probe now says what failed and what to do, such as an unrecognised `--version` output, a step that could not start, or a missing generated `CLAUDE.md` import. The cockpit-setup skill now tells agents that a person approves by answering yes at the terminal prompt that shows the digest, rather than by entering a digest.

## 0.1.7

### Patch Changes

- b32ed31: Make adoption review and continuation easier without widening authority. Terminal confirmations bind a yes to the displayed preview, defaults, sync policy change, stale-file removals, probe artifact or executable instead of requiring hash transcription. Authenticated init drafts resume without repeating the same preview approval.
  
  Selftest leads with a concise incomplete/complete summary, groups maintainer gaps separately from operator actions and unavailable capabilities, and saves a private structured report. Revalidate reviewed probe artifacts and generated sources before dispatch. Preserve pending measurement and skill-review status, private native transcripts and executable integrity checks.
  
  Setup guidance drives authorized preparation and verification, preserves existing instructions and guards, consolidates outstanding human decisions, and keeps surfaces-only products out of runtime bring-up.
- b32ed31: Measure native Claude instructions and guard events plus Claude and Codex skill bodies with source-bound paired controls and a bounded local model transport.
  
  Native tool results and paired loopback receipts establish Claude guard enforcement even when the parent process exits successfully. Skill evidence covers explicit body loading only; skill reviews and unsupported protocols remain pending. Probes preserve persistent policy and trust settings and use no paid model service.
  
  Upgrade: after sync, write new selftest probe specifications without carrying forward the previous file, then review and approve the new native protocols in an interactive terminal.
- b32ed31: The `init` preview a person approves now lists, under `writes`, every path init goes on to create or change, such as the product's AGENTS.md, package.json and .gitignore. In a product repository it also lists the interview for the default in-repo placement, so answers can be prepared before consent.
  
  The interview asks for install policies only when a sibling declares a toolchain other than "none". An unattended run that stops at a missing answer lists as outstanding only the fields the answers file still lacks. A Compose file that publishes a fixed host port, which `check` refuses, is no longer proposed as an answer the setup agent may accept as read. The draft's surfaces note names the chosen tools, and test-gate proposals are keyed `<slug>.testing`.
- b32ed31: Adoption into a pnpm repository and later upgrades no longer stall:
  
  - A local-archive pin now verifies under pnpm 11 and later, which write the package manager's own lock as a first document in `pnpm-lock.yaml` when `package.json` names a `packageManager`. Before, init refused and a teammate's `check` asked for `pnpm install` in a loop.
  - `upgrade` accepts `--json`, reads the latest version past notices that a wrapper around npm prints, names an unusable answer, and exits 0 with an `UPGRADE_ALREADY_CURRENT` info diagnostic when cockpit is already current or newer than the latest published version.
  - `selftest --write-probe-specifications` accepts `--json`, writes the file and names it.
  - A terminal `yes` is accepted only while the preview it approves is shown on the terminal: stdin and stderr must both be one.
  - The README, the setup procedure, a fix and the harness guide no longer tell people to type a digest that the yes/no prompt does not accept.
  - The teammate guide shows the frozen install for npm, pnpm and yarn.
  - `env schema` on a schema that does not exist yet names how to create it with `--replace-from`.
  - The setup procedure has agents confirm only the answers `unconfirmed` lists.
  - `upgrade` runs and prints sync through the newly installed `./node_modules/@b00dea/cockpit/bin/cockpit.mjs` instead of `npx --no cockpit`, which the guard cannot prove under pnpm.
- b32ed31: An applied `sync` now says what it did: each file written or removed, how many generated files were already current, and that the written files are to be committed. The first sync after init lists `.cockpit/policy.json`, the policy record it creates. Confirming a trust answer now tells the person to run `sync --interactive` and to delete the answer's `# Unconfirmed` comment with its entry.
  
  The `cockpit:*` package scripts run `./node_modules/@b00dea/cockpit/bin/cockpit.mjs`, which the guard can prove under pnpm; `sync` replaces the bare `cockpit` scripts earlier releases wrote. `doctor` no longer reports COCKPIT_LAUNCHER_UNPROVEN for pnpm's `.bin` shell shim, which no one can make provable, and reports `ENVIRONMENT_NOT_DECLARED` as information for a cockpit that deliberately declares no runtime, as `init` does.
  
  `TEAM_METADATA_UNAVAILABLE` names the `package.json` entry that conflicts (a version pin, an unresolved archive pin or a `cockpit:*` script the product already uses) and the command to run. `env schema --path` also takes the schema's directory (`api:services/web`, `api:`, `.`), so an agent whose secret guard refuses any command containing `.env` can still write a schema.

## 0.1.6

### Patch Changes

- d10d5d0: Agents can read outside the cockpit where a person allows it, in one of three ways:
  
  - **`[guards] read_paths`:** list the folders or files agents may read, such as `~/Downloads`. Agents can read, list and search named files there.
  - **`[guards] external_reads = "native"`:** hand named reads outside the cockpit to each agent tool's own permissions.
  - **Exact command:** admit one command by its complete argv with an explicit working directory under `guards.allow`. This also covers a read-only Git command in a related checkout, such as `git -C <checkout> status --short`.
  
  In every mode, the guard refuses secret names, writes outside the cockpit, links, and recursive searches or comparisons (`git diff <dir> <dir>`) of external directories. A native permission still wins over cockpit's allow.
  
  The guard also allows `git worktree list`, direct `shasum` hashing, and reads of package documentation through links that stay inside the checkout. Refusals now say whether a location lacks a grant, a command cannot be proven read-only, or a write is never grantable. A refused `node --test` verifier names the two ways to keep its runner.
  
  Closed gaps:
  - `shasum +c` reached check mode through Perl's `+` option prefix.
  - A `guards.allow` rule admitted secret names in arguments the guard could not classify, such as `cat README.md .env -x` or `git show HEAD:.env`. Reading commands and Git are now denied; another command naming one, such as `docker compose --env-file .env up`, now asks instead of running.
  - A rule could admit a search the guard had found would read an environment file.
  - A rule for a reading command could admit paths outside the cockpit.
  
  Upgrade: a person adds `read_paths` or sets `external_reads` and runs `cockpit sync`. Re-review any existing rule whose command now asks.

## 0.1.5

### Patch Changes

- 7744503: Printed recovery commands and generated testing guidance use the installed package entrypoint so they work under pnpm without weakening launcher checks. Suggested init commands quote their root paths, and browser harness registration guidance includes the required configuration argument.
- 7744503: Require successful, complete skill evidence before accepting a passing skill review. Unavailable capabilities and partial samples remain evidence without substantiating all review checks.
- 7744503: Diagnose missing guard configuration and dependencies before prescribing recovery. Native session-start checks and guard failures name the path they checked, send a person back to the intended checkout, preserve native hooks across branch changes, and print the installed package entrypoint only when it is available. Reopen native sessions after restoring hook definitions.
  
  Upgrade: after sync, review the regenerated native hook definitions through the tool's normal trust flow and reopen the agent session.
- 7744503: Measure native Codex instruction loading from canonical AGENTS.md controls and structured prompt-input evidence. New selftest specifications need no invented diagnostic codes; unsupported native adapters remain explicitly pending. Preserve strict legacy probes and executable approval, and bind native evidence to the generated instruction source. The command output shows the summary and pending cells and withholds the control streams, which hold inherited instructions; they stay in the private local transcript.
- 7744503: Recommend the installed package entrypoint in generated skills and launcher refusals so pnpm shell shims do not lead agents to an unproven command. Include the same path in Claude command allowances while retaining executable identity checks.

## 0.1.4

### Patch Changes

- ae67d7a: Correct the Varlock guidance with measured behaviour. `--redact-stdout` does not cover Varlock's own errors, which can print source lines and a failing resolver's command and stderr. Env files are evaluated when loaded, so a migrated value holding `$(...)` runs a command, even in double quotes; only single quotes keep it literal. Cockpit's schema probes already keep only key names and status, and their behaviour does not change.
- ae67d7a: A refusal naming a stack's hold now says its process may only be unconfirmed, and asks you to check `ps -p` before the `kill` it suggests, because a pid can have been reused. Cleaning up an attempt also clears week-old socket files that a crash left in cockpit's private temporary directory.
- 450ff5d: Fix races in fenced execution that could run a cancelled action or leave an attempt stuck on "repair required".
  
  - An executor that started late could still run its action after that attempt's cancellation was certified and cleaned up. It now refuses.
  - A stop acknowledged before the action was released was dropped, so the action still ran. It now never starts.
  - An attempt stayed stuck when its supervisor was killed for losing the marker race, when the executor died after publishing its marker, or when a marker landed although publishing it reported failure. Each of these now repairs normally.
  - A second recoverer, or an executor that died late, could leave a marker the state inventory refuses. Neither does now.
- ae67d7a: Publish new measurements in the capability matrix. Claude Code's committed and local `additionalDirectories` lists combine in a trusted workspace, so a worktree grant no longer needs a person. Claude Code, Codex and OpenCode each list the generated skills, and OpenCode lists the generated evaluator. Workspace trust does not make Claude Code load a sibling guide through `additionalDirectories`. OpenCode exits 0 with no failure when a plugin has a syntax error or throws, so a guard plugin that fails to load reports nothing.
- ae67d7a: Say what a sandbox withholds. A `ps` that cannot report a process start now points at a sandbox, because macOS's Seatbelt refuses to run `/bin/ps`. With `[browser]` declared, `check` now reports an unreachable state root as `STATE_ROOT_UNAVAILABLE` rather than `SURFACE_INPUT_INVALID`. The setup procedure no longer says state is out of reach in Codex's sandbox when its directory can be granted alone, and it reports generated configuration, machine readiness, hook enforcement and live proof separately.
- ae67d7a: Allow an existing private state directory to work under a narrowly scoped sandbox write grant
  without also requiring writes to the home directory and other ancestors. Missing state directories
  still require write access where creation starts, and unsafe ownership, symlinks and denied writes
  remain refusals.

## 0.1.3

### Patch Changes

- 8677d16: Check Codex hook discovery against the original checkout before checking trust in linked worktrees. Report missing or different source hooks separately, and name the actual source when matching hooks need human trust review.
  
  Upgrade: if a linked worktree reports CODEX_HOOK_SOURCE_MISMATCH, review and roll out matching hooks in the original checkout, then trust that source in interactive Codex.
- 091bc20: Under `[work] grading = "checks"`, acknowledging a test weakening is a person's or CI's step even where `[work.gates] acknowledge = "agent"`, because no model reads the change and the acknowledgement alone passes the `test-protection` check. An agent's `work acknowledge` there is refused with `WORK_PERSON_REQUIRED` unless the gate is `ci`, and an acknowledgement the agent recorded under another grading mode no longer passes the check. Under `independent`, `subagent` and `self` grading the field works as before.
- f4233e2: Avoid stale-directory findings for bare inline identifiers that name tables or APIs. Docs check still reports explicit directory paths, relative links and deleted bare file names.
- 45e44a4: Clarify MCP approval recovery guidance: enabling or changing server approvals and widening tool access require a person under the default policy, while agents may remove unchanged approvals and add or narrow exact tool allowlists. Guard enforcement is unchanged.
- 5c916fe: `doctor` and `check` now check Codex hook trust against the hooks file Codex actually loads in a bare repository's worktree, a submodule, a checkout with a separate Git directory and a cockpit root outside Git: the directory's own `.codex/hooks.json`. They used to report `CODEX_HOOK_UNTRUSTED` as unverified in those layouts, which no trust could clear. A linked worktree whose shared Git directory is named `.git` still sources its hooks from the original checkout.
- aba9b01: Let a team hand two more process gates to the agent, both still a person's by default. `[autonomy] confirm_answers = "agent"` lets `cockpit confirm` confirm `cockpit.name`, `estate.runnable` and `environment.test_data`, and records the confirmation as the agent's decision under that field; trust decisions stay a person's. `[autonomy] instruction_files = "agent"` lets the guard admit `setup --write-instruction-files` and `--write-instruction-pointers`. Safety and autonomy now classifies every gate as a guardrail or a process gate, shows the shipped, stricter and most agentic setting for each, and gives a fully agentic `cockpit.toml` that keeps every guardrail.
- c0131f2: `sync` now writes a tool list into Claude Code's evaluator subagent definition: `Read`, `Grep`, `Glob` and exactly the browser tools the cockpit lets Claude Code call (every tool of the `playwright` server, or those `[mcp.allowed_tools]` lists for it). Claude Code refuses the subagent's file writes and shell commands, so under `[work] grading = "subagent"` its read-only is enforced there; the capability matrix records the measurement. Codex and OpenCode definitions are unchanged, and the verdict the working agent relays is still its word.
- faa9132: `sync` and `check` no longer spend time describing every byte of a generated file they read, which took about 67 ms for each 128 KiB.
- 121c2b3: Allow `cockpit env schema --replace-from` to create the first schema in an existing sibling component directory with a regular Git-tracked product file directly inside it. Secret files, protected locations and links cannot authorize a component. Creation does not stage the schema or run its resolvers; discovery requires Git tracking and validation still requires a commit.
- bd1a125: Recognize numbered decisions, possessive clauses, "only for" qualifiers and a clause-qualified
  record listed after a whole one as partial ADR supersessions in `docs check`. Keep the original
  record accepted when only part changes, and avoid treating incidental guide paths as missing ADRs
  while still checking record references.
- d834631: `[work] grading` gains two choices, so every way of grading is supported and documented. `subagent` records a verdict the working agent relays from a read-only subagent it spawned, closes as `subagent-reported` and says cockpit cannot verify it; with nothing submitted, `work grade` runs a separate evaluator instead. `off` makes the grader optional: orders are tracked and close as `ungraded` whatever their checks showed, with those facts kept on the record. Moving to either from a stronger mode needs a person, as moving to `self` does.
  
  `init` now asks `work.grading`, proposing a value from the listed tools it finds on `PATH` with its reason. An answers file that omits it stops at that question. Existing cockpits keep their value. `doctor` now reports whether `independent` or `subagent` can run here once a `workorders/` directory exists or `cockpit.toml` sets `[work] grading`, and no longer warns about evaluators under `checks`, `self` or `off`. A grade by the tool running the command, with no other tool passed over, now warns (`EVALUATOR_IS_RUNNING_TOOL`).
  
  `work signoff` no longer closes an order as done on a grade made under a weaker mode than the one now in force, and `work verify` reports such a closure.
  
  An answers file can be written by an agent, so `init --answers` now records every trust answer it supplies (`sibling`, `environment.install_policies`, `environment.posture`, `testing`, `guards`, `work.grading`) under `unconfirmed`, whatever its `[provenance]` claims. While `work.grading` or `environment.install_policies` waits there, the stronger default holds: grading runs as `independent`, and the guard admits no install policy's build or test command. `doctor` and `work status` say what is held; a person confirms by deleting the entry and running `sync` in a terminal.
- 8a36a40: The guides are shorter, with each fact on one page. The README no longer claims that `cat .env.example` works under Claude Code: use `cockpit env keys` and `cockpit env schema`. The adoption skill no longer says the package is missing from npm.

## 0.1.2

### Patch Changes

- 28dc303: Add `cockpit env keys`, which lists the variable names environment schemas and templates declare with no value and nothing resolved, and `cockpit env schema`, which prints one `.env.schema` verbatim or, with `--replace-from <draft>`, replaces it atomically. An agent runs them without a prompt, so it no longer depends on files a native secret denial refuses. A draft that could hold a secret is refused, so a replacement cannot launder one out through `env schema`.
- ed50cbc: Validate env schemas the way they are documented. The probe adds `env/.secrets/<cockpit name>/<slug>` as a second `--path` when it exists, checks every tracked `.env.schema` in a sibling and the cockpit root's own, reads the checkout `cockpit use` serves, finds a linked worktree's gitignored store in its main checkout, and ignores inherited `_VARLOCK_*` variables. Only the required-empty message means missing. Any other key error, such as a signed-out or unreachable secret provider, makes the row unavailable with a sign-in remedy, where it used to read as an invalid key. Keys the caller's shell satisfied raise the new `ENV_SCHEMA_OVERRIDDEN` warning, and a missing Varlock is a recommended readiness gap, not a required one.
  
  `doctor` and `preflight` run a schema's resolvers, so review schema changes as you review code.
- ed50cbc: Let local MCP declarations name optional caller environment overrides without requiring them at startup. Unset and empty values stay distinct, undeclared variables stay out of the server, and the optional names are part of what an approval covers.
- ed50cbc: Add `[mcp.allowed_tools]`, exact allowlists per MCP server. Codex receives `enabled_tools`; Claude Code receives an authenticated guard scoped to the restricted server namespaces, which denies unlisted tools and leaves listed tools to Claude Code's own permission prompts. Harnesses with no restriction mechanism omit a restricted server and report `MCP_TRANSPORT_UNAVAILABLE`.
  
  MCP tool input is bounded at 1 MiB, separately from the smaller shell and edit limit. Browser rebinding keeps restrictions, and the browser skill names only allowed tools. A restricted server whose native namespace overlaps another server's is refused.
  
  A dotted name works under Claude Code, which calls `read.record` by the name `read_record`. It cannot tell those two apart, so a listed `read_record` also admits a server tool named `read.record`; Codex matches the raw name. Tool restrictions do not filter MCP resources or prompts and do not make an unsafe allowed dispatcher safe. A name, a token scope or `readOnlyHint` is not an enforcement boundary.
- ed50cbc: Run read-only observations through bounded absolute `PATH` entries. Empty, dot and parent-relative entries are excluded for `sync`, `check`, `doctor`, `preflight` and `docs check`, so a poisoned working directory never runs and a package manager's relative entry no longer stops them. Guards, sessions, evaluators and MCP startup keep their exact `PATH` authority, a noncanonical absolute entry still refuses and nothing is normalized. `MCP_COMMAND_UNRESOLVED` names the excluded entry and asks for `PATH` to be fixed rather than the declaration re-approved. Git child processes in these observations no longer run a configured fsmonitor.
- ed50cbc: Make pnpm installs work and their diagnostics accurate. A package link is accepted only when it resolves to the exact cockpit copy running. COCKPIT_LAUNCHER_UNPROVEN names the route the guard can prove, the package's `bin/cockpit.mjs`, instead of pnpm's shell shim. `COCKPIT_NOT_INSTALLED` says when another copy is running and names both. Install commands in these refusals follow the lockfile present, and `sync` and `check` accept a `file:` pin that pnpm links and `pnpm-lock.yaml` resolves.
- ed50cbc: Let agents apply proven reductions in authority without a person: revoking an unchanged MCP approval, removing a command grant, adding a denial, and adding or narrowing a tool restriction. New or changed approvals, expanded command access, gate authority and removing a restriction stay with a person. While `mcp_approve = "agent"`, an agent's `[mcp.approved]` edit is no longer held, and removing a tool restriction still is.
  
  An MCP restriction now applies under `stale_delete = "person"` or `"ci"`: `sync` removes an unchanged MCP-only file of a listed tool without that approval, while a hand-edited file stays a conflict. An agent can undo an edit `sync` refused: the `GUARD_CONFIG_UNSYNCED` hold admits one edit that restores the recorded configuration byte for byte, however the edited file fails to load. An edit that widens stays held for a person. Hold messages now name what a hold stops, which is shell commands, file edits and writes, and restricted MCP tools under Claude Code.
- ed50cbc: Protect `.secrets` directories at any depth, and make the tracked-secret check agree with the guard: `.env.schema` is no longer reported, while `.env.dist` and tracked files below a `.secrets` directory are, and a declared environment template stays exempt.
  
  Upgrade: the generated ignore block now covers `.secrets` contents everywhere, so existing cockpits report it as drift until the next `sync`. The guard now denies `git add` of a directory, or `git add .` in a managed repository, whose tree holds a `.secrets` directory, where it used to ask. Stage explicit paths instead. A `.env.dist` that holds no secrets can be declared as an environment template to clear the new report.
- ed50cbc: Let `init` accept an explicit empty Compose list for staged adoption of a runnable product, keeping install policies, testing, guards and answer provenance while skipping runtime questions. Supplied answers that become irrelevant are reported.
  
  Upgrade: `init` on a cockpit that declares no runtime now ends at stage `surfaces-verified`, where it reported `environment-verified`, because nothing verified an environment. A script that reads `result.stage` must accept the new value. Such a cockpit reads its schema status from `cockpit doctor`. Interview state already recorded at the old stage stays valid.
- ed50cbc: Bind surfaces-only `sync`, `check` and `doctor` to one checkout identity in linked worktrees and nested configuration directories, and keep publication working where only setup needs to be strict. A plain `git status` no longer refuses `sync` or `check`, and a repository-local include is accepted. A `.git` entry Git rejects, or Git missing from `PATH`, publishes as standalone with a `GENERATED_CHECKOUT_STANDALONE` warning that says the guard needs a readable repository and holds guarded calls until it has one. A checkout observation interrupted by Git activity retries, then says so, instead of reporting unsupported configuration origins or an invalid worktree inventory.
- 28dc303: `preflight` and `doctor` no longer run Varlock on a schema Git does not show as committed and unchanged, because loading one runs its resolvers. Such a schema keeps the row passing and warns with `ENV_SCHEMA_UNCOMMITTED`.
- ed50cbc: Make environment access an explicit setup decision even without a schema. `init` and `doctor` recommend Varlock with `ENV_SCHEMA_UNDECLARED` when a root holds dotenv or template files and no `.env.schema`, reading file names and types only, within a bounded scan. Every cockpit Varlock probe and setup or recovery command sets `VARLOCK_TELEMETRY_DISABLED=true`, and raw Varlock diagnosis stays with a person while agents get key names and validation only. Existing scoped authorization is reused rather than asked for twice.
  
  The environment-file denial now points at a command that runs: an agent uses a declared project command that wraps Varlock, and a person in a terminal runs it without `--redact-stdout`, which Varlock refuses there. The documented Claude Code shell workaround for dotenv documentation files was disproved and removed; those files stay denied under the broad secret rule until a safe replacement passes native probes.

## 0.1.1

### Patch Changes

- 88f97b6: Browser route findings are evidence, not a gate. `browser drive` with findings now exits 0 and carries `verdict: findings` with the full receipt; `--fail-on-findings` restores exit 2 (`BROWSER_ROUTE_FINDINGS`) for a criterion that wants a clean route. Each route also carries an `excerpt` of up to five console and uncaught error messages, 240 bytes each, tagged `untrusted-page-content`, so a favicon 404 can be told from a broken API call. The excerpt is read only when `[browser.data]` is isolated, not restored and not reaching production; otherwise it is omitted with the reason.
  
  `browser.request_preapproval` now defaults to on when `[browser.data]` qualifies for it and to off otherwise; an explicit value still wins, and `true` on a posture that does not qualify is still refused.
  
  The command after `cockpit exec --service <s> --` runs in the container's filesystem, so the guard no longer proves it read-only: it stays subject to the name-based denials and is admitted only by a `[guards] allow` rule or a declared build or test command, and otherwise asks.
  
  `init` lists the `COMPOSE_IMAGE_TAG_SHARED` finding beside the other Compose findings.
- 6058a69: `browser drive` now reports what each route's page did wrong, not only that it loaded: console errors, uncaught page errors, and failed or 4xx/5xx requests to the application's own origin, with method, URL path (no query) and status, plus counts of warnings, aborted requests and third-party traffic. Each route gets a `clean` or `findings` verdict, at most 20 entries are kept per route, and message text, bodies, headers and cookies are never read. With `--fail-on-findings` a drive with findings exits 2 with `BROWSER_ROUTE_FINDINGS`, so it works as a work-order criterion check that demands a clean route; without it the findings are evidence and the drive exits 0. `--route <name-or-path>` drives or captures a single declared route.
- 1752c64: `cockpit check` now refuses a Compose service that sets `container_name`. Docker allows one container
  of a name, so the second checkout's `up` failed at runtime, which breaks the one-stack-per-checkout
  promise; the finding is `COMPOSE_CONTAINER_NAME_FIXED`, an error like `COMPOSE_PORT_NOT_LEASED`, and
  `init` shows it beside the drafted `cockpit.toml`. The install instructions now name the pnpm and
  yarn equivalents.
  
  Upgrade: remove `container_name` from each Compose service `check` names and address the service by
  its Compose service name or `docker compose exec <service>`.
- 1cd11c3: Compose profiles now activate. `[environment] profiles` lists the profiles every `up` and `session`
  starts, and `up --profile <name>` (repeatable, also on `session`) adds more for a run. The stack
  records its profile set, so `down`, `sleep`, `logs`, `preflight` and the service verbs act on the
  same services, and a `profile:<name>` sibling is mounted while its profile is active. A profile no
  service declares is refused with `COMPOSE_PROFILE_UNDEFINED`; adding a profile to a running stack
  is refused like any other change, so run `down`, then `up --profile <name>`.
  
  New service verbs act on this checkout's own stack without naming its Compose project: `ps`,
  `restart --service <name>`, `rebuild --service <name>` and `exec --service <name> -- <command>`.
  The guard admits them like `up`. The command after `exec --` runs inside the container, where the guard cannot see files, so it is never treated as read-only: it runs without asking only when a `[guards] allow` rule or a declared build or test command matches it. An agent's `--profile` runs without asking only for a profile in `environment.profiles` that mounts no operator-gated sibling.
  
  `check` refuses a built service with a fixed `image` tag (`COMPOSE_IMAGE_TAG_SHARED`), because one
  checkout's build replaced the image another checkout's stack ran, and now judges bind mounts of
  profile-gated services under their profiles instead of refusing them.
  
  Upgrade: run cockpit sync, so Claude Code may run the new verbs without asking.
- e7da68a: `cockpit confirm <answer> --config <file>` clears an `unconfirmed` entry once the observation that verifies it passes on this machine: `preflight` with the stack up for `ports.bases`, `check` for `environment.compose_files`, and the measured runtime against the declared floor for `environment.machine`. It removes only that entry from `cockpit.toml`, keeping comments, and records what ran, when, the result and an evidence digest in `.cockpit/local/answer-confirmations`, which the guard keeps agents from writing. The guard treats the removal as non-widening only while that record matches the configuration, so an agent's own sync applies it where `[autonomy] sync = "agent"`; a missing, stale or forged record still holds it for a person. A failed observation is refused with CONFIRM_OBSERVATION_FAILED, and the trust decisions (`guards`, `testing`, `environment.install_policies`, `sibling`, `environment.posture`) and the answers no observation settles (`cockpit.name`, `estate.runnable`, `environment.test_data`) with CONFIRM_PERSON_REQUIRED.
  
  DECLARATION_UNCONFIRMED now names `cockpit confirm` for the answers an observation settles and says a person confirms the rest.
- 55fca43: New `cockpit docs check` command and `[docs]` table. `living` lists globs of documents that must stay true, in the cockpit's repository or `<sibling slug>:` in a sibling; the command reports `DOCS_REFERENCE_REMOVED` for a path a living document cites that the repository history deleted or renamed (naming the new path), and `DOCS_TARGET_REMOVED` for a `make` target a Makefile once defined and no longer does. A path or target that never existed is not reported. The optional `decisions` and `decisions_index` keys check a decision-record set: `DECISION_NUMBER_REUSED`, `DECISION_UNINDEXED`, `DECISION_INDEX_ENTRY_MISSING`, `DECISION_STATUS_MISSING`, `DECISION_LINK_UNRESOLVED` and `DECISION_SUPERSEDED_STALE`. It exits 2 on any finding, supports `--json`, refuses with `DOCS_NOT_DECLARED` without a `[docs]` table and reports `DOCS_DECLARATION_UNMATCHED` for an entry that matches nothing. The guard admits it for agents because it only reads, the generated Claude Code settings allow it without a prompt, and `doctor` names it when `[docs]` is declared. Run `cockpit sync` to pick up the new allow rule.
- 33e2085: Every Git command cockpit runs now carries `core.fsmonitor=false` and `core.hooksPath=/dev/null`, including the `ls-files` and `log` reads behind `docs check`. `pull` skips a checkout whose own Git configuration sets `core.sshCommand`, `core.askPass`, `core.gitProxy`, `credential.helper` or a remote's `uploadpack`/`receivepack`, as `PULL_SKIPPED` naming the key, because the fetch would run that command.
  
  Browser console and error excerpts are redacted like other diagnostics and lose URL query strings and fragments before they are kept as evidence. `docs check` redacts Git's error text in its diagnostics.
- c5ea35d: Grading now detects a change that weakens tests: deleted test files, skipped or focused tests, suppressed checks, removed or loosened assertions, and narrowed test configuration, judged against the order's recorded base commits. Under `checks` grading such a change fails until it is acknowledged with the new `work acknowledge` command (`[work.gates] acknowledge`, default `agent`); under `independent` and `self` grading the findings are judged as the `test-changes-justified` criterion instead. `[testing] test_files` declares which files are tests; common layouts are the default.
- 0fdaf04: The guard's pin on `[work]`, `[work.gates]` and `[autonomy]` now judges the command after `cockpit exec --service <s> --` as a command of its own, as it already did for `cockpit session`. Before, a container command that named `cockpit.toml` after its own `--config` was taken for cockpit's `--config` operand and let through. Because the command runs in the container, no read-only spelling excuses it from the pin either.
- 69a3d9a: `sync` refuses a sibling guide that is, or links to, a `.env` or `.env.*` file, a file below a
  `.secrets` directory or a declared environment instance, with `PROJECTION_GUIDE_SECRET`, instead of
  copying its contents into the root `AGENTS.md` that every agent reads.
  
  The guard admits `up --profile <name>` and `session --profile <name>` from an agent only for a
  profile already in `environment.profiles` that mounts no sibling with `gate = "operator"`; any other
  profile asks for a person.
- e17d668: An agent can now apply its own `cockpit.toml` edit when the edit does not widen what agents may do.
  After any edit the guard still holds every tool call, but it compares the edit with the configuration
  the guards were generated from: when the edit only rewords a sibling's purpose, moves a port, adds a
  derived route, an agent tool or an operator gate, or removes a Compose file, profile or resettable
  volume, the guard admits `cockpit sync` and `cockpit check` from the agent (where `[autonomy] sync =
  "agent"`) and reports `GUARD_CONFIG_UNSYNCED`. Any other edit keeps the person-only hold, whose
  message now names each field that widens: any change to `[guards]`, `[work]`, `[autonomy]`, `[mcp]`,
  `[testing]` or `[browser]`, a new sibling, a sibling's changed directory, guides or environment files,
  a command field, and a field the classification has no rule for. `check` reports the same
  classification, `GUARD_CONFIG_WIDENED` as an error and `GUARD_CONFIG_UNSYNCED` as a warning. Sync
  keeps the configuration it generated the guards from in `.cockpit/local/guard-config`. An agent may
  now run `cockpit tool add`; `tool remove`, `sibling add` and `sibling remove` stay a person's.
- bf769dc: `init` now lets the setup agent accept what it read from exact sources. Each proposal in `interview.outstanding` carries `provenance.kind` (`derived`, `measured` or `inferred`) and each field a `confirmedBy` of `agent` or `person`. An answers file can mark `cockpit.name`, `ports.bases` and `environment.compose_files` as `"derived"`, with or without a value: init answers with the value it read, refuses a different one with `DOCUMENT_CONFIGURATION_ANSWER_NOT_DERIVED`, and records the source file and line in `cockpit.toml` and `result.derived` instead of listing the field as unconfirmed. The defaults digest now covers only the security boundaries (protected branches, guard allow and deny lists, approved MCP servers, resettable volumes, generated host paths), and the draft shows which values a person confirms. The machine floor is proposed: memory and CPUs from the Compose file's service limits, or from this machine's measured container runtime where no limit records them; free disk and cold start are never proposed.
- 4c96d73: Add `cockpit stacks`, which lists every stack on this machine with its checkout, state, containers,
  volumes, port lease and last activity, and `cockpit stacks prune`, which previews and, with `--apply`,
  removes the stacks whose checkout is gone, such as a deleted worktree's, together with their
  containers, networks, labelled volumes, port lease and state. A checkout is proven from Compose's
  working-directory label or from the checkouts Git records for the cockpit, never from names; a stack
  whose checkout exists is never touched. State this version cannot read is listed and kept, except
  state folders in the spelling an earlier build used, which are pruned once none of their stacks is
  kept. A prune that deletes volumes follows `[autonomy] reset`; otherwise a person approves it with
  `--interactive`. `doctor` now warns with `STACKS_ORPHANED`, and its warning
  about unreadable state folders names `stacks prune` instead of a manual `rm -rf`.
- 98b824a: A `.cockpit/policy.json` written by 0.1.0, which has no `[work.gates] acknowledge`, no longer makes every `work` command, `sync` and `doctor` refuse it as malformed: a missing decider is read as `person`, so the new `agent` default is reported as the weakening `work.gates.acknowledge: person -> agent`, which a person accepts with `sync --interactive`. A record with an unknown key still refuses, and now says what to do when the committed copy is the damaged one. A grade that finds an agent's amendments lower the bar stays on the order until a person or CI amends it, so a later `work check` no longer lets the agent amend again. Two concurrent `work recover --apply` runs no longer both take over a dead lock and delete each other's: one takes it over and the other refuses. `work decide` writes decision records and the index line through descriptors checked against the confined path, so a directory swapped for a link while the record is opened no longer redirects the write outside the repository.
- 2b8f74c: A sibling's MCP declaration can now list remote (streamable HTTP) servers in Claude Code's spelling: `type: "http"`, a `url` (https, or http only to loopback), `headers` whose values are only `${NAME}` or `Bearer ${NAME}` references, and an optional `headersHelper` command that prints the headers when the tool connects. They are approved by digest like local servers, so a changed URL, header or helper needs a new approval. `sync` writes each tool's native form (Claude Code `.mcp.json`, Codex `bearer_token_env_var`, `env_http_headers` and `http_headers_helper`, OpenCode `{env:NAME}` headers); a tool that cannot carry the credential, OpenCode for a helper and Cursor and Grok Build for any remote server, gets nothing and `sync` and `check` warn `MCP_TRANSPORT_UNAVAILABLE`. SSE servers and literal header values are refused. `doctor` now warns `MCP_COMMAND_UNRESOLVED` when an approved server's command or helper does not resolve and `MCP_ENVIRONMENT_UNSET` when a variable it reads is unset, without starting a server or using the network.
- 9e514aa: `cockpit use <slug> <checkout>` serves a sibling from another checkout of its repository, such as a
  linked worktree, for this cockpit checkout only; `use <slug> --clear` goes back to the declared one.
  The stack's mounts, `logs`, the guard's allowed roots and protected instance files, `doctor` and
  `preflight` all follow it, a checkout of a different repository is refused, and a worktree missing a
  declared environment file is reported, never filled in. `cockpit pull` fetches and fast-forwards the
  cockpit and every sibling to its upstream, skipping and reporting any checkout with modified files, a
  diverged branch or a failed fetch; agents may run it. `up` now records each mounted sibling's
  lockfiles and the new `rebuild_inputs` paths, and `doctor`, `preflight` and `pull` warn with
  `STACK_INPUTS_CHANGED` when they change under a running stack.
- 090c027: Preflight and doctor now fail when a checkout recorded by `cockpit use` no longer exists, as `up` already refuses it. Before, they only warned, so the gate passed a stack `up` could not start.
- 1f3618c: Work orders and `docs check` read a sibling where `cockpit use` serves it. Heads, changes, test-weakening detection, grades, test gates and `docs check` used the checkout cockpit.toml declares even while the stack ran a worktree, so a grade could pass work it never saw; they now read the served checkout, and refuse with `SIBLING_CHECKOUT_UNAVAILABLE` when that checkout is gone.
  
  `work decide --supersedes` reads decision records as `docs check` does. It marks a record whose status is a `- Status:` or `__Status__:` line, the line under a `## Status` heading, or CRLF front matter, rewriting it in place, and it no longer rewrites a `Status:` line inside a code fence. A record named `0012_x.md` is numbered 12 when choosing the next record's number.
- 45095f0: `stacks prune --apply` now removes only the running cockpit's orphaned stacks, plus the state folders an earlier build left. Before, it covered every cockpit on the machine while checking only the running cockpit's `[autonomy] reset`, so an agent could delete the volumes of a cockpit that requires a person. Another cockpit's orphans are still listed in the preview, marked `thisCockpit: false` with a `STACKS_PRUNE_UNCONFIRMED` warning, and a person removes them with `stacks prune --interactive`.
  
  A worktree whose path is missing while Git still registers it, or marks it locked, is no longer taken for gone: its checkout is `unknown` and its stack is kept, since an unmounted drive or share, or a checkout moved without `git worktree repair`, looks the same. Run `git worktree prune` (after `git worktree unlock` for a locked worktree) once the checkout is really gone, and the next prune removes its stack.
- 546232c: `cockpit use` now grants the agent tools a checkout outside the declared one, so they no longer prompt or refuse edits there. Claude Code gets it in `.claude/settings.local.json` (`use` keeps everything else in that file and `use --clear` removes only the entry it added), and OpenCode gets it in its machine-local grant file, which `sync` now keeps. Codex has no machine-local setting for this, so `use` tells you to start it with `--add-dir <checkout>`; Cursor and Grok Build get nothing and `use` says so. `--json` reports the tools as `agentGrants`. `use` also refuses with `EVIDENCE_UNAVAILABLE` when the declared checkout exists but cannot be resolved, instead of guessing its path, and `pull` reports a checkout whose repository cannot be resolved with `PULL_SKIPPED` under its label, where it used to report it as missing.
- 913a385: Work orders hand judgement to the grading model instead of a fixed rule or a person. Under `independent` and `self` grading, a change outside `scope` no longer fails the grade by itself: it becomes the standing criterion `scope-changes-necessary`; flagged test changes become `test-changes-justified`, judged against the diff with any acknowledgement notes as context; and an agent's amendment that rewrites a criterion, widens `scope`, or drops a non-goal or rewords the objective is recorded with its before and after and judged at the next grade as `amendments-hold-bar`, whose failure makes the next amendment a person's. Under `self` the `--note` must name each such path. `checks` grading keeps the hard rules, and now also needs a person for an agent's scope widening. Removing a criterion or gate always needs a person. `[work.gates] acknowledge` now defaults to `agent`, so a cockpit that left it unset reports the change as a policy weakening at its next sync. `work recover --apply` is open to agents: it checks the lock's recorded host and the containers cockpit labels before removing a lock, refuses when it cannot show the holder gone, and records what it checked in the order's record. The attempt-cap refusal names who closes or amends the order as `[work.gates]` says.
- e54c63d: Work orders record their lasting decisions. With `[docs] decisions` declared, `work note --decision --text "<title>"` records a decision on an order and `work decide` resolves it: `--record` writes the next numbered decision record (with `Work order:` back-link, placeholders to fill and an index line in `decisions_index`), optionally marking an older one `superseded by` it with `--supersedes`; `--record-file` cites an existing record; `--none --reason` says it is not lasting. `work signoff` refuses every closure while a decision is unresolved or its record still holds placeholders, `work verify` fails when a cited record is gone or no longer names its order, and `work status` lists open decisions. `work accept` and `work status` list decision records that name paths in the order's scope. Under `independent` and `self` grading, a declared `[docs]` adds the standing criteria `decisions-recorded` and `docs-updated` to every grade.
  
  A work-order scope or source spelled `<sibling>:../path` is now refused when the order is read, as `../path` already was.

## 0.1.0

### Minor Changes

- 0067955: Initial public release.
  
  - One `cockpit.toml` is the policy and the product declaration: sibling repositories, ports, guards, MCP servers, autonomy and work. `cockpit sibling add|remove` edits the repository list and `cockpit tool add|remove` edits `[surfaces] tools`, which defaults to Claude Code, Codex CLI and OpenCode.
  - `cockpit sync` writes the matching instructions, skills, subagents, hooks, permissions and MCP entries for each listed tool, with `--dry-run` previews, and `cockpit check` fails when a generated file no longer matches, locally or in the `cockpit-check` GitHub Action. `sync --adopt <path>` moves a team's existing agent settings file into cockpit and merges it with the generated version.
  - One guard policy refuses pushes to protected branches, reads and edits of declared environment files and secrets directories, and commands against declared hosted databases or vendor hosts. `[[guards.deny]]` and `[[guards.allow]]` add your own command rules. The hook is installed for Claude Code, Codex CLI and OpenCode, fails closed, and also denies agent writes to `.npmrc` and to cockpit's own policy and records. Codex runs the hook only after a person trusts it once per machine; `doctor` and `check` report `CODEX_HOOK_UNTRUSTED` until then. `cockpit selftest` checks that each tool enforces the generated controls, and the capability matrix records dated measurements.
  - Sibling repositories' guides are copied into the root instructions, and the Claude Code and Codex hooks run `cockpit check` as a session starts.
  - `cockpit init` starts in the repository it runs in: a single product repository gets an in-repo cockpit, every listed tool gets the `cockpit-setup` skill, and the interview marks every value it inferred or defaulted. `init` writes a commented `[work.gates]` and `[autonomy]` block, and `--registry` turns an existing shell-script setup into a draft. `init --scaffold-compose` writes one plain `compose.yml` for a small app, once.
  - cockpit runs your own Compose files and generates none. `setup`, `up`, `session`, `sleep`, `down`, `reset`, `preflight`, `doctor` and `logs` run the stack on your live checkouts, with port leases and holders so one agent cannot stop another agent's stack. `environment.seed` with `resettable_volumes` fills and refills the data, and `reset` needs a person by default. `down` and `reset` use only a local Docker context, and `cockpit runtime measure` records the local runtime for this machine only.
  - `[autonomy]` and `[work.gates]` say who may pass each step. Everything defaults to `agent` except `[autonomy] reset` and `mcp_approve`, which default to `person`. `check` and `doctor` report a policy weakening nobody has confirmed, and the guard denies an agent's edit of the policy.
  - Each repository's tracked `.env.schema` is validated with Varlock when it is installed, without reading values. MCP servers are enabled only for the digest recorded under `[mcp.approved]`.
  - Work orders are `workorders/<id>.md` with YAML front-matter. `[work] grading` is `independent` (an evaluator in the first usable of `work.evaluators`, any of Claude Code, Codex CLI or OpenCode, reruns the checks and grades each criterion), `checks` or `self`. `cockpit grade --criteria <file>` grades uncommitted work with no order, and `work verify` checks the records in CI.
  - Declared test stages and gates run with `cockpit test-run`, and only a complete passing gate reports PASS.
  - `cockpit browser drive` and `browser screenshot` visit the application's declared routes with a local browser. `browser.endpoint` may name a loopback browser service from your own Compose file, which publishes the Playwright MCP declaration and the `cockpit-browser` skill. cockpit runs no browser service and no debugger.
  - `cockpit upgrade [<version>] [--dry-run]` moves the exact pin and re-runs `sync`.
  - Teams share one cockpit: the root `package.json` pins the exact cockpit version, `check` refuses a different running version, and cockpit manages its own block in `.gitignore`.
  - Diagnostics name what failed, why it matters and the fix. The package ships the user guide under `docs/` and skills that tell agents how to set up, explain, fix and work in a cockpit; install the adoption skill with `npx skills add b0dea/cockpit --skill adopt-cockpit`.
  - Runs on macOS and Linux. Native Windows is refused at startup; WSL2 should behave like Linux but is untested.

### Patch Changes

- be5adb5: Every `[autonomy]` and `[work.gates]` decision now defaults to `agent` except `reset` and `mcp_approve`, which default to `person`. The `[autonomy] preset` key is removed, and `cockpit init` writes the defaults as a commented block so one can be flipped to `person`.
- bc8fa52: Browser screenshots can no longer be committed by accident, and the first screenshot no longer needs the artifact directory to exist.
  
  - `cockpit sync` adds every `environment.generated_host_paths` entry, which includes the browser artifact roots such as `.browser/cli`, to the managed `.gitignore` block.
  - The browser screenshot command creates its artifact root, including a missing parent such as `.browser`, before writing into it.
  - When no `browser.harnesses` row is at a measured version, the work application's refusal names the declared and measured harness versions and the `sync` command to run after fixing `cockpit.toml`.
- 3cd8bbf: `cockpit browser debugger` is removed: it refused in every configuration because the headed browser runner it needed is no longer rendered. `browser drive` and `browser screenshot` are unchanged.
- cfb2f97: `browser.endpoint` is no longer refused outright: it must be a loopback `ws://` address whose port exactly one service in `environment.compose_files` publishes on loopback, otherwise sync refuses with `GENERATED_BROWSER_ENDPOINT_UNPUBLISHED`.
- ffb5ba5: A `browser.endpoint` published by the project's own Compose service now publishes the Playwright MCP server and the `cockpit-browser` skill at sync, without a cockpit port lease.
- 525477b: Removed the browser native-transport receipt validator and the probe specifications it consumed: no command ran or recorded them, and a valid receipt left every transport `human_needed`, so the check changed nothing. The capability matrix now lists browser native transports under "Without a measurement", and the browser reference no longer mentions a record validator.
- d075210: Browser operations reach only what they should.
  
  - Browser operations block requests to loopback and resolver-mapped hosts outside the application origin. Redirects that the browser follows are not routed, so they are not blocked.
  - `up` and `sync` name an unparseable browser project `package.json` or lockfile with the line and column, and no longer quote its contents.
- 2ec827b: `[browser]` drops the fields only the removed browser runner read: `images.runner`, `artifacts.runner`, `artifacts.debugger` and `headed`. The runner script is no longer shipped, and `cockpit browser debugger` refuses with the reason, since nothing can prepare a headed debugger. `browser drive` and `browser screenshot` keep working through the local project client.
- 1f884bc: The harness registry no longer records Claude Code, Codex and OpenCode as awaiting a native paired probe dated before their guard firing and instruction loading were measured; what it records as open for them is the person's review of the rendered skills, which the capability matrix shows.
- 01d2003: `cockpit check` now fails with POLICY_WEAKENING_UNCONFIRMED while `[work]`, `[work.gates]` or `[autonomy]` in `cockpit.toml` is weaker than the policy the last sync recorded, instead of leaving the weakening to surface only at the next sync.
- 6fdd9f4: `check` fails with `GENERATED_HOST_PATH_UNMOUNTED` for an `environment.generated_host_paths` entry that no service bind-mounts, naming the entry and how to fix it. In compose-first mode `up` already refused such a stack, and now `check` says so first. An entry inside a bound directory, such as a sibling mounted whole, reaches the container through that bind and counts as mounted; compose-first `up` no longer refuses it either.
- b4e7209: The generated `.claude/settings.json` now allows, by prefix, the cockpit commands the shipped skills tell an agent to run and the guard admits, such as `test-run`, `check` and `doctor`. Claude Code's default mode previously refused them in a headless session. Person-only commands such as `sync`, `down` and `work accept` still prompt, the guard hook still decides first, and Claude Code applies the rules only once a person has trusted the workspace.
  
  The shipped Fix procedure is now a direct fix: run the declared gate before and after the change, with no intake or source audit. The guides say which cockpit commands a Codex user runs outside Codex's sandbox, that the person commits the cockpit repository, and use `--target <tool>` instead of one tool's target.
  
  The vendor-specific identity-provider starter is no longer written into every cockpit; its two general lessons (confirm the roles the provider instance exposes, sign in through the provider's own test helper without a second token helper) are now in the test-data reference.
- 616736f: Several runtime and lifecycle reports now say what actually happened.
  
  - When Docker Engine or Docker Compose prints a version with no numeric X.Y.Z core, `up` and `runtime measure` say which tool printed what, and the fix is to install a release that prints one. The fix used to be "start the configured container runtime", which was already running.
  - When `up` refuses because a running stack's declaration changed, the message names the file that changed (for example `compose.yml`, or `[ports]` in `cockpit.toml`) instead of always naming `cockpit.toml`.
  - When a long-running command keeps only the tail of its output, the tail now starts at a whole UTF-8 character, so the first character is no longer garbled.
  - `logs` now works when Docker Compose prints a vendor suffix such as `2.29.7-desktop.1`. It used to refuse every read on such a runtime.
  - A file listed in `environment.generated_host_paths` is now ignored in the managed `.gitignore` block, as a directory there already was.
- 3bf2315: Running `dist/cli.js` through a symlinked package directory (npm link, workspaces) now runs the command instead of exiting 0 without output.
- 57a2ad7: The Codex `writable_roots` that `sync` writes for repositories beside the cockpit no longer depend on the directory you run it from. Run from inside a sibling repository, `sync` used to write a root that pointed at the wrong place, and `check` then reported `.codex/config.toml` as drifted depending on where it ran.
- f416f24: cockpit runs your own Compose files and no longer generates one.
  
  - `[environment.generated]` and `sibling[].derives.generated` are gone, and with them the generated services, dependency volumes and installs, vendor stubs and their TLS probes, the `empty`, `seeded` and `restored` data modes, restore rewrites, persona outputs and `docs/cockpit/environment-decisions.md`. So are the rendered browser runner and its fields: `browser.resources`, `browser.runner_health_measurement` and `browser.images.runner.architectures` are unknown keys. A `cockpit.toml` that still sets one is refused; declare `environment.compose_files` and keep the stack in plain Compose. The new Compose patterns guide shows a vendor stub, a TLS front end and a data restore.
  - `environment.seed = { argv = [...], timeout_seconds = N }`, beside `environment.resettable_volumes`, is the command `up` runs once the stack is healthy, and again whenever one of those volumes is newer than the last successful seed, such as after `reset`. A seed that fails refuses with `DATA_SEED_FAILED`, leaves the stack up, and runs again on the next `up`. Editing it leaves a running stack alone.
  - `npx --no cockpit init <cockpit root> --scaffold-compose <app dir> --port <port>` writes a starting `compose.yml` for a small app once, with an optional `--with postgres,redis`, and never replaces an existing Compose file.
  - A compose-first `up` now refuses with `MACHINE_MEMORY_BELOW_FLOOR`, `MACHINE_CPU_BELOW_FLOOR` or `MACHINE_DISK_BELOW_FLOOR` before starting anything on a machine below the declared `[environment.machine]` floor. Only a generated stack used to be held to it.
  - `examples/synthetic` is gone; the tutorial walks through `examples/compose-first`, and `examples/minimal` runs its own `compose.yml`.
- da3debb: Refusals from `sibling add`, `sibling remove` and `sync --adopt` when they cannot edit `cockpit.toml` safely now carry a fix: wait for another edit to finish and run the same command again, correct the option the message names, or make the change by hand and preview it with `sync --dry-run`. The printed `--config` path in a `sibling` fix is the one the command was given, and the JSON invocation record names it.
- 9e4c9af: Sync reads `cockpit.toml` through the ordinary anchored file read, and its unreadable-file refusal is now `GENERATED_CONFIG_SOURCE_UNAVAILABLE`.
- a6b9a2c: A new Configuration essentials page covers the `cockpit.toml` tables a typical cockpit sets, each with a minimal snippet and a link to its full reference entry.
  
  The configuration reference is now one table per TOML table, listing every key with its type, default and constraints. Tables that recur, such as probes and provenance, are listed once and linked, and the JSON Schema is linked instead of printed, so the page is about a tenth of its former length.
- b65f142: Every `cockpit.toml` field now has an effect, or it is gone.
  
  - Removed `cockpit.guide`, which nothing read. A configuration that still sets it is refused as an unknown key, so delete the line.
  - A sibling guide declared under `guides` that does not exist, other than the default `CLAUDE.md` and `AGENTS.md`, now fails `sync` and `check` with `SIBLING_GUIDE_MISSING`. It used to link nothing and say nothing.
  - Browser driver versions accept a semantic-version pre-release, such as the Playwright alpha an MCP image bundles. The runner image must still match `browser.project.driver_version` exactly; the MCP image must share its major.minor.
- f7bbe8b: Every refusal to load `cockpit.toml` now carries a fix: a missing file names `--config` and `cockpit init`, an unreadable, oversized, non-UTF-8 or unparseable file says what to repair, and a schema mismatch points at the configuration reference. `[testing].native_hooks` may be left out and defaults to `{ install = "inspect" }`, as documented; a declared `native_hook_policy` still needs `native_hooks = { install = "explicit-native" }` beside it.
- 038d0aa: When `work.evaluators` is not set, `work grade` and `cockpit grade` now try the other listed agent tool first and the tool running the command last, detected from `CLAUDECODE` or `CODEX_THREAD_ID`. A declared list is used as written.
  
  `work grade` and `grade --criteria` accept `--evaluator <tool>` to grade one run with only that tool, with no fallback.
- 3669b51: `doctor` and `init` now say what the project still lacks for cockpit to work, before the first `up` and without guessing.
  
  - Before the first bring-up, while the stack sleeps, and (in `doctor`) for a cockpit that declares no runtime, `doctor` and `preflight` run every check that needs no running stack (Git state, sibling presence, the machine floor, the runtime measurement, the env schema, the generated surfaces) and report the rest as not applicable. `STATE_UNSEEDED`, `STACK_NOT_RUNNING` or `ENVIRONMENT_NOT_DECLARED` is listed first instead of replacing every check, and `preflight` still never passes in those states. A container runtime that is missing then is reported as `RUNTIME_UNAVAILABLE` with a fix.
  - `doctor --json` carries `result.readiness`, and the human report has one line per gap. It groups the reported diagnostics under the prerequisites cockpit depends on, each with why cockpit needs it and whether it is required (refused by the command that needs it) or recommended. Every `init` stop carries the same `result.readiness`, the preview included.
  - New warnings: `COCKPIT_NOT_INSTALLED` when cockpit is not installed in the cockpit root or the guard hook runs a copy outside it (every new cockpit, because `init` runs from a temporary install); `SIBLING_REMOTE_UNRECORDED` when a sibling is its own Git repository but `cockpit.toml` records no remote, so a teammate's `setup` cannot obtain it; `SECRET_FILE_TRACKED` when a repository commits a `.env`-style file, named by path only and never read. `init` also warns `SETUP_PATH_TYPE_INVALID` when the cockpit root is not in a Git working tree.
  - `check` and `sync` report a declared sibling that is absent as `SIBLING_MISSING`, with how to obtain it, instead of `GENERATED_SIBLING_ROOT_INVALID` with a raw `realpath ENOENT`.
  - The setup skill's onboarding procedure walks the human through each readiness gap and asks before touching a product repository. The documented `init` stops now include `STATE_UNSEEDED`.
- 3bfa530: `doctor` now exits 2 when `cockpit.toml` is missing or invalid, instead of exiting 0 with an unavailable verdict. Its human output is a short report, one line per area with the commands that show the detail, instead of thousands of lines, and `--json` reports whether the generated files are current (`freshness.local` holds the check's kind, status and diagnostics) instead of embedding the complete check result.
- d3609e5: `doctor` warns COCKPIT_LAUNCHER_UNPROVEN when the guard cannot prove that `npx --no cockpit` run in the cockpit root starts the installed cockpit (a root `.npmrc`, a `bin` or `directories.bin` in the root `package.json`, or a `node_modules/.bin/cockpit` that is not npm's link), so every printed `npx` command would prompt, and Codex and OpenCode would refuse it. It runs the guard's own check and names `./node_modules/.bin/cockpit <command> --config cockpit.toml` when that spelling is still proven.
- 23e1e36: `doctor` reports the refusal `check` gives when it cannot check the generated publication (a published port outside `ports.bases`, for one), with its fix, instead of the surface-evidence findings that refusal makes unavailable.
- b7f0fde: `doctor` now reports a policy that `cockpit.toml` sets weaker than the one the last sync recorded, as `check` already does.
- fd3ad2f: `doctor` warns with `GUARD_SEARCH_PATH_RELATIVE` when the `PATH` it runs with holds a relative or empty entry, which makes the guard ask before every agent command, and names the entry; readiness lists it as `harness-path-absolute`.
- bbac384: The guard now denies reading, writing, removing, staging or linking any `.env` or `.env.*` file at any depth, declared or not; before, an agent's edit of an undeclared `.env` was allowed and `cat .env` only prompted. `.env.example`, `.env.sample`, `.env.template`, `.env.schema` and declared templates stay readable and writable, and recursive searches and Git content commands now treat those names as documentation too. The refusal points to `varlock run -- <cmd>` or the `.env.schema`. Claude Code's generated `Read` deny rules now cover `.env` and `.env.*` as well; because Claude applies a deny before any allow, its own Read, Grep and Glob tools also refuse the documentation names, which a shell `cat` still reads.
- ac05031: When the generated files no longer match `cockpit.toml`, for example after upgrading cockpit, `down` and `reset` still refuse rather than hand Compose a file cockpit did not render from the current declaration, but the refusal now says nothing was stopped and prints the whole recovery: run `sync`, then `down`.
- 6477cf3: The published `cockpit.schema.json` now holds `[mcp.approved]` server names, `[ports.bases]` names and generated `port_defaults` names to the same key patterns the loader enforces, so an editor flags a key `check` would refuse.
- 606f5d1: `grade --criteria` accepts an absolute path inside the repository, and refuses a path outside it with a message naming `--criteria` and the rule.
- 1cbc7ab: The guard now admits the read-only idioms agents use constantly, which headless Codex and OpenCode previously turned into refusals, and every remaining refusal names the command and says what to do instead.
  
  - `cd ./api && <command>` and `cd ./api; <command>` judge the command from the directory it runs in, under the same rules. After `;` or `||` a failed `cd` leaves the shell where it was, so the command is judged from both directories. A bare `cd api` is still refused, because both shells resolve it through `CDPATH` first; the refusal says to write `cd ./api`.
  - `echo` and `printf` without options are read-only, and `$?` in their arguments is the previous exit status, not dynamic command construction. A `$?` in any argument that could name a path still asks.
  - `sed -n <range>p <file>` reads like `cat`; any other sed command still asks.
  - `git rev-parse` and `git branch` with listing flags (`-v`, `-vv`, `-a`, `-r`, `--show-current`) are read-only, and `@{u}`, `HEAD@{1}` and `HEAD~1` are Git revisions, not brace or tilde expansion.
  - `git add <paths>` naming a guard control such as `.claude/settings.json` now asks like any other staging instead of being refused outright: staging writes the index, not the file. Committing still requires a person.
  - `git add -A`, `git add .` or a directory that contains `env/.secrets` or a declared environment instance is still refused, and the refusal now says to stage the changed files by name.
  - A command the guard does not admit now names itself, and says how to proceed: a person approves it or runs it in a terminal, tests run through `npx --no cockpit test-run`, and `[guards] allow` admits a command for good. A read outside the configured roots says so.
- 3ed866f: The guard now admits the commands the shipped skills and guides tell an agent to run, as exact profiles: `test-run` on a declared gate, the `work` subcommands without `--interactive`, `cockpit grade --criteria`, the preview of `work recover`, and, where `browser.request_preapproval` is set, `browser drive` and `browser screenshot`. A file these commands name, such as `--criteria`, is checked as a read, so a declared instance or `.secrets` file is denied and an undeclared `.env` prompts. Before, every one of them prompted, and Codex and OpenCode refused them. `--interactive`, `work recover --apply` and `browser debugger` still need a person, and the safety page says why for each.
- 7ef0e26: The guard asks Git what an `rg` search and a Git command would print, instead of refusing too much or too little.
  
  - A plain `rg needle` at the root of a project with a large ignored `node_modules` asked, and Codex and OpenCode turned that into a denial. The guard now asks Git which files the repository does not ignore, as ripgrep skips the rest, so a gitignored `.env` or dependency tree no longer blocks it; an untracked `.env.local` that is not ignored still asks, and `grep -r` still walks every file.
  - `git diff`, `git show` and `git log -p` printed a tracked `.env*` file, secrets file or declared instance without a prompt. They now ask while the repository's index holds one, unless limited with `-- <path>` to paths that hold none.
- d86a9e2: The guard now admits `jq` reading files as read-only, like `cat`, unless the filter reads the environment or a module, or the command writes.
- a5a1d6a: When the guard cannot inspect a path because the filesystem refused, its refusal now names the system error instead of only saying inspection failed.
- e414443: The guard lets agents read declared templates and search code, and protects the MCP wrapper scripts.
  
  - A sibling's declared environment `template` (such as `.env.example`) is readable. Undeclared `.env*` files still need approval, and declared instances are still denied.
  - A recursive search (`rg`, `grep -r`, OpenCode's grep) over a sibling or the cockpit root is allowed when no declared instance or `env/.secrets` exists below it. When one does, the reason names it so the agent can search a narrower path; Codex and OpenCode used to deny every such search with a generic reason.
  - Writing, removing or replacing a generated MCP wrapper script under `.cockpit/mcp/` is a hard denial, like the other guard controls.
- c29ebf7: The guard answers a default `rg` search faster in a checkout with large ignored directories such as `node_modules`, and stops asking about files ripgrep never reads.
  
  - Git now names each ignored directory once instead of listing everything inside it, so the check no longer grows with the size of `node_modules`. Its Git queries for one search, and for several searched paths, run together.
  - An `.ignore` or `.rgignore` file or a `.jj` directory inside an ignored directory no longer makes the guard ask: ripgrep does not enter that directory. The same entries in a directory ripgrep does enter still make it ask.
  - A tree or repository can hold up to 1024 environment files before the guard stops naming them, up from 256. Above that bound it still asks.
- 019c0ad: The guard no longer lets a recursive search or a shadowed command name read secrets without a prompt.
  
  - A recursive search (`rg`, `grep -r`, OpenCode's grep) is allowed only when a bounded walk of its tree finds no `.secrets` directory and no `.env*` file other than a declared template, and every other command in the call is read-only, so none can write one first. `grep -rn API_KEY .` used to print an undeclared sibling `.env.local` that `cat` would have stopped at. A tree too large to walk needs approval; the reason names what was found, so the agent can search a narrower path.
  - `rg -g`, `--glob` and `--iglob` are read-only only as `!` exclusions, because any other glob overrides ripgrep's hidden and ignore filters.
  - While the agent harness's `PATH` holds a relative or empty entry, no command is allowed without a prompt, since a file the agent wrote could run in place of a command or of the interpreter a path-spelled script starts by name. The reason names the entry; remove it from the `PATH` the harness starts with.
- 1e8c651: The guard no longer allows reads of a declared instance through these spellings:
  
  - A `cd` after `||` may not run while the `&&` after it still does, so in `pwd || cd ./src && cat config/active.instance` the `cat` is now judged from both directories and denied.
  - A newline after `&&`, `||` or `|` continues the list, so `pwd |` followed by a `cd` on the next line is refused like any `cd` in a pipeline.
  - `rg` falls back to the guard's own walk when a `.gitignore` holds a line Git and ripgrep may match differently, such as `[[:alpha:]]`, braces, a backslash escape, trailing whitespace, a `**` inside a path component or bytes that are not UTF-8; Git could ignore a file ripgrep then reads.
  - A path or `git -C` directory that leaves a symlink through `..`, such as `cat link/../active.instance`, is no longer judged by its spelling; it is treated like any symlink.
  - `env -C` with `$?`, `cd` or `env -C` with `..` after a directory name, `pushd`, `popd`, zsh's `chdir`, `builtin` and a zsh `=command` word are refused, since the guard cannot see the directory or path they expand to.
- 7c90129: The guard now authenticates and evaluates in one Node process instead of dispatching a second handler process per tool call, and it asks Git once per checkout instead of repeating identical probes. Run `npx --no cockpit sync` to regenerate `.cockpit/guards/bash-guard.sh`.
- c78cf3f: `SURFACE_STATE_CONFLICT` on a hand-edited generated file (a skill, `.claude/settings.json`, the text between cockpit's markers in `AGENTS.md`, or the OpenCode root group) carries its own fix: move the edit into `cockpit.toml` or a surface overlay, and ask the person who owns the cockpit before discarding it. A file cockpit has no record of writing gets a fix that asks the person before it is moved or deleted, and a team's own harness settings file names the `sync --adopt` command in the fix rather than in the message.
- d3d59a8: `init` shows the Compose port and healthcheck findings `check` would report for the drafted `cockpit.toml`, with the exact edit, before the draft is accepted; it still never edits a Compose file.
- a3d5ba1: `init` inside a product repository now recommends and, under `--accept-preview` or `--accept-defaults`, defaults to an in-repo cockpit instead of refusing.
- f323d50: A bare `cockpit init` now sets up the current directory for the default tools (Claude Code, Codex CLI and OpenCode). An explicit root and `--target` still choose otherwise.
- 0d7b90a: `init` no longer proposes values the schema rejects, and say where every inferred port base came from.
  
  - Proposed `[testing]` stage and gate ids now lead with their role (`test-api`, `targeted-api`, `full-api`, `affected-api`), so a repository whose directory name starts with a digit gets ids the schema accepts. A name too long to form a 64-character id is reported as a skipped inference instead of being proposed.
  - When `ports.bases` is read from several Compose files, the proposal names each file and the variables it publishes, including the files on both sides of a conflicting default.
  - A Compose file that publishes a literal host port, such as `"8080:80"` or `published: 8080`, is reported as a skipped inference that says to publish it from a variable with a default.
- 5fda3af: `init` now proposes more of what the product's own files already declare.
  
  - A repository with an `origin` remote in `.git/config` is proposed as `acquire = "auto"` with that `remote`, so a teammate's `setup` clones it. A URL that carries credentials is never proposed or shown, and a `.git` file (a worktree or submodule pointer) is not followed; both are reported with the file they came from.
  - A Node lockfile proposes `toolchain = "node"`, and the reason names the `environment.install_policies` row that `setup` then requires.
  - A `start`, `serve` or `dev` script proposes the service command, run by the package manager the lockfile selects, when no Dockerfile sets one.
  - When a sibling's toolchain is left at its default, the reason names the lockfile that was read or the lockfiles that were looked for. It no longer says that nothing was observed.
  - Each runnable-classification reason names its repository's file, so the reasons for several repositories can be told apart.
  - The `environment.machine` question no longer claims that cockpit proposes the floor from the product's files. A person states it, and cockpit never proposes it.
- 31f3947: `init` no longer strands a cockpit after it writes `cockpit.toml`, and its refusals say what mismatched and how to recover.
  
  - Every stop after `cockpit.toml` is written adds `INIT_VERIFICATION_INCOMPLETE`, whose fix says to correct `cockpit.toml` itself and rerun `init --accept-preview <previewSha256>` to finish. `--reset-answer` at that point (`INIT_ANSWER_RESET_UNAVAILABLE`) now names the same recovery, or `sync` once `init` has finished.
  - A plain `sync` run before an interrupted `init` finished adopts the setup skill files `init` published for that cockpit, when they still hold exactly the bytes `init` recorded, instead of refusing them with `SURFACE_STATE_CONFLICT`. When `init` itself cannot take them over, `GENERATED_OWNERSHIP_INVALID` now says why and how to restore them.
  - Remedies that delete a file (`SURFACE_STATE_CONFLICT`, an edited adopted settings file) tell an agent to ask the person who owns the cockpit first. The conflict for a file that already holds what sync would write now says that, instead of "not proof of ownership".
  - A root removed and recreated at the same path no longer resumes the old bootstrap state and fails `GENERATED_OWNERSHIP_INVALID`: when none of the files `init` published, nor `cockpit.toml`, exist, `init` reports `INIT_STATE_RESTARTED` and starts again from the preview.
  - `init` no longer proposes a sibling `remote` that is a local path or other non-https, non-ssh URL, which every `preflight` refused with `GIT_COMPARISON_REMOTE_MISMATCH`; the sibling is proposed with `acquire = "none"` and the reason. A declared remote of that kind now makes `GIT_COMPARISON_REMOTE_MISMATCH` say why it cannot be compared.
  - `DOCUMENT_ESTATE_TOPOLOGY_MISMATCH` names the repositories `init` observed, the declared ones it did not, and the ones the answer omits, and its fix says to add other repositories after `init` with `sibling add`.
- 354ed7d: `INIT_TARGET_CHANGED` carries a fix: resume the init with the target it was started with, or, after asking the person who owns the machine, delete the named state file that holds only that init's progress and start again with the new target. A plain `sync` that meets a setup file an unfinished init published, which no longer holds what that init recorded, says so and names the `init` command that resumes it.
- 98bb460: `[[environment.install_policies]]` rows drop `volume`, `install` and `load_probe`. Nothing ran them once cockpit stopped generating the Compose environment, so a row now holds only what takes effect: `toolchain` and `lockfile`, which select the row for a sibling, and the optional `build` and `test` commands the guard allows in that checkout. A configuration that still sets one of the removed fields is refused as an unknown key.
- eeff55b: An `environment.install_policies` row must declare a `build` command, a `test` command or both. A row with neither admitted nothing and only satisfied setup's lookup for its lockfile.
- d075210: Work orders are one front-matter contract with a short lifecycle, and `cockpit.toml` says who takes each decision cockpit gates.
  
  - A work order is `workorders/<id>.md`. Its YAML front-matter (`id`, `objective`, `scope`, `depends_on`, `gates`, `criteria` with an optional `check` and `source` each, `non_goals`) is the whole contract; the Markdown body is free notes cockpit never reads. One schema validates it and names each field it refuses.
  - The commands are `work status`, `accept` (also accepts a changed contract), `check`, `note` (`--ask` records an open question), `answer`, `grade`, `signoff` (`--partial` or `--abandon` with a note), `recover` and `verify`. An order moves draft, accepted, checked, graded, done; `status` also shows stale, blocked, partial and abandoned. `work grade` reports every change outside `scope`, which fails the grade. `work intake`, `renew`, `resume`, `execute`, `record`, `review`, `sweep`, `reverse`, `programme-mint` and `metrics` are gone, with intent descriptors, source audits, programmes and review lanes.
  - `cockpit grade --criteria <file>` grades uncommitted work against a criteria file with the independent evaluator, and records nothing.
  - `[work]` replaces `[workorders]` and adds `grading`: `independent` (an evaluator grades, the default), `checks` (done only when cockpit ran every criterion's check and all passed) or `self` (the agent reports met or unmet with a note). The record, `work status` and `doctor` say how each order closed. `work.evaluators` is the ordered list of evaluator tools.
  - `[work.gates]` sets who passes `accept`, `amend`, `answer` and `signoff`: `agent`, `person` (the digest typed after `--interactive`, refused as `WORK_PERSON_REQUIRED` without a terminal) or `ci` (counts once the required `work verify` job passes). Removing or rewriting an accepted criterion always needs a person.
  - `[autonomy]` sets who may run a writing `sync`, remove stale generated files, apply `reset --apply` and approve MCP servers, with `preset = "agent"` defaulting every unset field to `agent`. The guard denies an agent's edit of `[work]`, `[work.gates]` or `[autonomy]`, and of `[mcp]` while a person approves servers. A sync that finds a weaker policy than the one it last recorded in `.cockpit/policy.json` writes nothing until a person types its digest (POLICY_WEAKENING_UNCONFIRMED).
  - The Claude Code and Codex hooks run `cockpit check` as a session starts, so the agent sees drift and its fix first; Codex runs it once a person trusts the new hook. A stale sibling guide copy names the guide, and its fix is to sync and commit `AGENTS.md` with the guide change.
- f60e65e: `logs --follow` and large `--tail` reads now return records.
  
  - `--follow` is no longer cut off by the ten-second budget of an ordinary read, which made it fail with `EXECUTION_TIMEOUT` and no records. It collects until it is interrupted (exit 130 with the records collected), the container stops, or two hours pass.
  - A read whose output exceeds the 1 MiB limit (64 KiB for stderr) no longer fails with `EXECUTION_STDOUT_LIMIT` and no records. It returns the newest whole records that fit, sets `truncated: true` in the JSON result and warns with `LOGS_TRUNCATED`.
- 4d97b97: `logs` no longer reports RUNTIME_UNMEASURED for failures that have nothing to do with the runtime measurement, and it no longer tells you to run `runtime measure` on a runtime that is already measured.
  
  - A failure to read or parse the logs, such as a record that cannot be redacted safely, now reports `EVIDENCE_UNAVAILABLE` and names the cause.
  - When the runtime itself cannot be used, `logs` now reports the actual refusal, including RUNTIME_UNMEASURED when the runtime really is unmeasured, instead of `log observation is unavailable`.
  
  The `runtime measure` summary names the configuration file you passed instead of always saying `cockpit.toml`.
- 08cf5b7: An MCP approval now binds the reviewed declaration, not only the server name, and the generated wrapper starts in the right directory under any shell setup.
  
  - `[mcp.approved]` maps each server name to the sha256 of its command, arguments, working directory and environment names. A sibling's declaration file is agent-writable, so approving the name alone let a rewritten command start after the next human `sync`. A server whose declaration changed is now generated disabled, and `MCP_NOT_APPROVED` reports the digest to approve once it has been reviewed.
  - The MCP wrapper no longer honours `CDPATH`, which could start the server in another directory and print that path into the JSON-RPC stream, and it resolves a sibling outside the cockpit from the real cockpit directory when the agent was started through a symbolic link.
  
  Upgrade: delete `approved = [...]` under `[mcp]`, run `cockpit sync`, review each server it reports as `MCP_NOT_APPROVED`, then add `name = "<sha256>"` under `[mcp.approved]` for each one to enable and run `cockpit sync` again.
- f855180: `[autonomy] mcp_approve` now defaults to `person`. Under `agent`, `sync` enabled every server a sibling's `derives.mcp_sources` file declared, and that file is one an agent can write, so an agent could have a harness start any command outside the guard. A declared server now stays disabled with `MCP_NOT_APPROVED` until a person records its digest in `[mcp.approved]`, and the guard refuses an agent's edit of `[mcp]` by default. Setting `mcp_approve = "agent"` remains possible; the configuration reference, the safety guide and the block `cockpit init` writes say it lets an agent start processes outside the guard.
- 5a2bb9f: `runtime measure` no longer removes the running probe of a concurrent measure from another worktree or terminal. It decided whether an earlier measure was still running from directories in its own temporary directory, which agent tools set per session, so a second measure could not see the first and force-removed its probe containers. Probe resources now carry a `dev.b0dea.cockpit.probe-owner` label naming the measuring process, and only resources whose process is gone are removed.
- b4bb348: On a busy machine, measuring an explicit native hook's cost no longer times out after 10 seconds and reports `native hook cost execution failed: EXECUTION_TIMEOUT`. The measurement now has 60 seconds, so a hook over its `native-hook-ms` cap is reported as one to move to CI.
- 9b03e49: The launcher now enforces the full Node.js range declared in `engines` and names it in the refusal.
- 75c1e8e: The guard again counts `npx --no cockpit` as the installed cockpit when the root `package.json` has a `directories` entry that declares no commands. `npm init` writes `directories.doc` in a root holding the `docs/` that `sync` creates, and that made every printed `npx --no cockpit` command prompt (and Codex and OpenCode refuse it) while `./node_modules/.bin/cockpit` was allowed. Only `bin` and `directories.bin` still disqualify npx.
- cba1ade: The installed guide keeps one table of diagnostic remedies, at the end of `docs/troubleshooting.md`: a code is listed there when every place that raises it gives the same fix, or a troubleshooting section covers it, and every other code's message is its guidance. The CLI reference no longer lists codes under each command, and the per-family remedies in `docs/environment.md` are gone. Moving an existing setup over to cockpit is now a section of `docs/getting-started.md`, and the package no longer ships the reference-page generator.
- 5eafb68: When `package.json` is not valid JSON, `TEAM_METADATA_UNAVAILABLE` now says where parsing stopped and what shape was expected, the same way the work commands and the browser project check do: `package.json is not valid JSON at line 3, column 1; expected an npm package.json object`. It never quotes the file's contents.
- fc382fb: The package is published as `@b00dea/cockpit`; install it with `npm install --save-dev @b00dea/cockpit`. The repository stays at github.com/b0dea/cockpit.
- 2b6edfe: The guard's policy pin no longer lets a shell command past because its executable is spelled as a path or as `node <script>`. `/usr/bin/sed -i … cockpit.toml`, `/bin/cp x cockpit.toml`, `node script.js cockpit.toml`, a path spelled `git`, an `--option=cockpit.toml` operand and a `cockpit session -- …` command that names `cockpit.toml` are now hard denials like `sed -i … cockpit.toml`; only the `--config` operand of a cockpit command is left to the guard's proof that it starts the installed cockpit.
- 21a2f57: Generated agent surfaces are portable across clones and tolerate the product teams' own edits.
  
  - A projected sibling guide is recorded by sibling and by its path inside that sibling, not by an absolute path, file identity or content digest. Editing, checking out or pulling the sibling's guide, or cloning the workspace to another path, no longer makes `check`, `sync` or `down` refuse with `SURFACE_STATE_CONFLICT`; the agent reads the new guide through the same link. A link replaced by a file or pointed elsewhere is still refused.
  - MCP server configs and wrapper scripts no longer contain absolute paths: every harness starts `.cockpit/mcp/<id>.sh` relative to the cockpit root, and the wrapper finds its sibling from its own location, so a clone's `sync` rewrites nothing. Measured with Claude Code 2.1.316, Codex 0.166.0 and OpenCode 1.19.5; start the agent in the cockpit root, as the guard hooks already require.
  - MCP wrappers pass `PATH` and the same non-secret variables product test stages receive, so `npx` and other `#!/usr/bin/env node` servers start.
  - Sibling grants now reach the sibling. Codex resolves a relative `writable_roots` entry from `.codex/`, so the grant is written relative to that directory. OpenCode matches `external_directory` against absolute paths only, so the committed pattern reads the sibling's directory from a machine-local file that `sync` writes under `.cockpit/local/`; OpenCode refuses to start, naming that file, until `sync` has run on the machine.
  - An MCP server missing from `[mcp].approved` is listed in Claude Code's `disabledMcpjsonServers`, because Claude Code ignores `disabled` in `.mcp.json` and offered the server for one-click approval. `sync` and `check` now print `MCP_NOT_APPROVED` for it.
  - A changed core original under an overlay's `replaces.sha256` pin stops `sync` and `check` with `OVERRIDDEN_CORE_CHANGED`, naming the current digest; `sync --dry-run` and `doctor` still preview it.
  - A rules overlay with Rulesync frontmatter (`root: false`, `globs: ["**/*"]`) no longer fails every sync; a rule that narrows itself with `globs` is refused as `SURFACE_RULE_SCOPE_UNSUPPORTED`, because cockpit writes rules overlays into the always-loaded instruction file. A generator failure now leads with the generator's own error.
  - Going over `cockpit.guide_cap` reports `GUIDE_CAP_EXCEEDED` with the measured lines, the harness and the cap, from `sync`, `check` and `preflight`, including when a linked sibling guide grows past it.
  - `preflight` names why it could not read a running stack (for example `GENERATED_ENVIRONMENT_UNAVAILABLE` for a `cockpit.toml` edit that was not synced) instead of a bare `LIFECYCLE_EVIDENCE_INVALID`.
  - `check` tells you to run `sync --interactive` in a terminal for a formerly generated path, since plain `sync` refuses to remove it without a person's approval.
  - The Claude plugin bundle carries the references its `cockpit-setup` skill tells the agent to read.
  - The guide-cost figures rest on the 2026-11-02 instruction-loading measurements and say, for Claude Code, that linked sibling guides are counted even where Claude Code skips them. The capability data marks the Codex and OpenCode instruction measurements as settled, and the Cursor claim now says its instructions reach it only through the root `AGENTS.md`.
- f416f24: `EXECUTION_PRECONDITION_CHANGED` from `up` and `session` now carries a fix. When `cockpit.toml` or the running stack changes while `up` runs, the refusal says to run `down` and then `up` again.
- 67cec0a: Product test stages can now run real suites under a build tool.
  
  - Each `[testing]` stage takes an optional `timeout_seconds`; the default is far longer than the previous fixed limit. A stage that runs out of time reports that it timed out and names the field to raise.
  - Output past the capture limit no longer makes a stage DEGRADED: cockpit keeps the tail and judges the stage by its exit status. A stage that exits non-zero now reports FAIL instead of DEGRADED.
  - Stages receive `HOME`, `USER`, `LOGNAME`, `TMPDIR`, `LANG`, `LC_ALL`, `LC_CTYPE` and `TZ` from the calling environment, so tools that keep caches under the home directory work. Every other variable is still withheld.
- 0b40913: `init` now proposes `[testing]` from the product's own test entry points, and a cockpit with no test gate says so instead of pointing agents at a gate that does not exist.
  
  - For a runnable product, `init` asks a new `testing` question. It proposes stages and gates from a Bazel workspace, `nx.json`, a `turbo.json` test task, a Makefile `test` target, a `package.json` test script, pytest configuration, `go.mod` or `Cargo.toml`, naming the file each came from. A tool that selects affected tests supplies the targeted gate. Answer `"none"` when the product has no tests yet.
  - With no `[testing]` declared, the generated testing guide tells agents to add a characterization test in the product's existing runner, never to report work as passing, and to ask a person to declare gates.
  - `doctor` warns `TESTING_GATE_UNDECLARED` when a cockpit with a runtime declares no test gate.
  
  Upgrade: unattended `init` runs for a runnable product need a `testing` answer in the answers file (a `[testing]` table, or `testing = "none"`).
- 5cd6fd7: Two warnings about the machine rather than the cockpit now appear only where they apply.
  
  - `check` and `doctor` no longer report `CODEX_HOOK_UNTRUSTED` when Codex has never run as this user (no `CODEX_HOME` or `~/.codex`). With no Codex installed, no Codex session can skip the guard hook.
  - `STATE_RECORD_MALFORMED` for state folders that other cockpits, usually earlier versions, left behind is reported once by `doctor` with its cleanup command, and no longer on every `up` and `session`.
- fca0dcf: Refusals now name their cause the same way everywhere.
  
  - A cause cockpit worded itself is shown in full, including where several commands previously reduced it to `Error`.
  - A parser, library or child-process message is no longer copied into a refusal, since it can quote the file or output being read; the refusal names the error class instead, or the line and column for an invalid JSON or TOML file.
  - The `STATE_RECORD_MALFORMED` warning about other cockpits' unreadable state folders now tells the agent to ask the person who owns the machine before deleting them.
- d79779e: Refusals that come from a caught error now say why. A filesystem or process failure appends its system error, for example `EACCES: permission denied, open '<path>'`. Any other failure appends only its error class, because parser and child-process messages can quote file contents or environment values.
  
  - An unparseable `package.json` is reported as `TEAM_METADATA_UNAVAILABLE` with the parse failure. It was previously reported as `COCKPIT_VERSION_MISMATCH` with a missing pin.
- 52f3020: Refusals no longer repeat a parser's message, which could quote the file's contents. An unparseable `package.json` in team metadata, or a `cockpit.toml` an adoption would leave unparseable, is reported with the line and column where parsing stopped, when the parser gives them. A harness evidence manifest that does not parse is reported with its line, column and expected shape. A state inventory entry that fails for an unexpected reason is reported by its system error or error class only. A `package.json` or `.gitignore` that is not valid UTF-8 is named as such.
  
  Refusals that used to drop the filesystem error now name it. This covers a browser screenshot that fails its postcheck, a screenshot artifact root or seeded storage state that cannot be read, and a work grade whose evaluator source or Codex CLI is unavailable.
- 8d2f923: Several refusals now say what to do in words that work as written:
  
  - A failed `setup` clone reports `SETUP_CLONE_FAILED` with the remote, the target directory, git's own error and the siblings already cloned, plus a fix, instead of a bare `EXECUTION_STEP_FAILED`. Any failed execution step now carries a bounded, redacted tail of its stderr in the refusal evidence.
  - `GENERATED_STALE_APPROVAL_REQUIRED` names `sync --interactive` and the digest to type, and a human `sync --dry-run` prints that digest.
  - `runtime measure` with an image that is not local reports RUNTIME_IMAGE_UNAVAILABLE and says to pull or build it, instead of telling you to start a runtime that is running.
  - A mistyped `--config` in a cockpit checkout no longer suggests restoring the mistyped path from git; it names the configuration the checkout was synced from.
  - `MACHINE_COLD_START_EXCEEDED` and the machine-floor refusals (`MACHINE_MEMORY_BELOW_FLOOR`, `MACHINE_CPU_BELOW_FLOOR`, `MACHINE_DISK_BELOW_FLOOR`) state the measured value, the declared limit and the field to change.
- b8ae534: `registry-resolve` now works on a cockpit installed from a tarball packed from source. It validates the registry and adoption file first, records `COCKPIT_SOURCE_REVISION='development'` with an unstamped-revision warning when the package carries no release commit, and refuses only a malformed revision, with a fix. Adoption-file refusals state the expected five-line format, which the adoption guide now documents.
- 363cb2e: Removed `cockpit.toml` fields that had no effect or could be written only one way. A configuration that still sets one is refused as an unknown key, so delete the line.
  
  - `surfaces.harnesses[].features`. `capabilities` must still hold exactly one row for each surface feature.
  - `sibling[].derives.mcp_sources[].format`. Each source is read as a JSON file with an `mcpServers` object, as before.
  - `browser.authentication.states[].source`. Saved sign-in state should still come from seeded users, but cockpit cannot check where it came from.
  
  `browser.data.isolated` and `browser.data.reaches_production` stay required. They are your statement about the data the browser uses, and `request_preapproval` is refused unless the data is isolated and does not reach production.
- 40e1315: A command run with the same option twice now names the repeated option as the diagnostic's target, and every command words the refusal the same way. `init` accepts a repeated `--json`, as every other command already did.
- 4c782e0: `reset --apply` now decides by the autonomy policy `sync` recorded, as sync and the work commands do: when `cockpit.toml` weakens `[autonomy] reset` (for example from `person` to `agent`) and no person has accepted that weakening at `sync --interactive`, it refuses with POLICY_WEAKENING_UNCONFIRMED and resets nothing. It used to read the edited `cockpit.toml` and apply.
- ac13e35: An applied `reset` now prints what it removed and that the next `up` recreates the volumes and runs `environment.seed` where one is declared; it used to print nothing. `--json` carries the removed targets as `result.targets`.
- 5da286d: A `reset` preview, or a declined `reset --interactive`, of a stack that is down no longer leaves a claim and port lease behind. The kept claim made every later `up` refuse with `EXECUTION_PRECONDITION_CHANGED` and a "rerun up" fix that repeated the refusal. `down` and `reset` now give back the claim they take on a stopped stack whenever they stop before removing anything, and an `up` refused before it starts a service now restores the port reservation it found instead of keeping its family reserved. If an earlier version already left such a claim, `up` now says to run `down` and then `up`, which clears it.
- 5025dc5: `environment.resettable_volumes` now names volumes by their Compose key, and a name that matches no declared volume is refused.
  
  - `reset` matches each entry against the volume's top-level `volumes:` key in the Compose file within the stack's own Compose project. It previously compared the entry with Docker's volume name, which carries a per-checkout project prefix, so a committed `resettable_volumes = ["data"]` reset nothing.
  - A name no declared volume has is refused instead of skipped: `sync`, `check` and every runtime command, `down` included, refuse with `GENERATED_DECLARATION_INVALID` or `GENERATED_ENVIRONMENT_UNAVAILABLE`, naming the declared keys. An `external` volume is refused too, because Compose does not create it and cockpit cannot label it. A declared volume that does not exist yet, or was already removed, is not an error.
  - A data volume created under an earlier `cockpit.toml` is still reset, together with any of the stack's containers from that configuration that hold it. The preview still binds the exact volume, labels and generation, so a volume replaced before the approval is refused.
- 4159978: The bundled surface generator is now Rulesync 43.4.2. OpenCode MCP tool switches in `opencode.jsonc`
  now use the names OpenCode itself gives tools, with every character other than a letter, digit,
  `_` or `-` in the server or tool name replaced by `_`. Before, a `disabledTools` entry on a server
  such as `web.search` was written as `web.search_fetch.page`, which OpenCode never matched, so the
  tool stayed enabled. When two switches reduce to the same name, the one that disables now wins.
  `cockpit check` reports the rewritten `opencode.jsonc` as drift until `cockpit sync` runs. The Claude
  Code and Codex CLI surfaces are unchanged.
- cf02cd3: A test gate that reads the running stack's runtime evidence now captures it. The capture previously refused every time with `EVIDENCE_UNAVAILABLE`.
  
  - The stability capture uses its own output limit instead of the larger limit sized for logs, which the capture refused.
  - The content hash follows `/proc/1/exe`, which is a symlink, instead of finding no files and failing.
- cda8970: `runtime measure` now cleans up after itself and is recorded once per machine.
  
  - A measure killed mid-probe left probe containers, a network, a volume and a temporary directory behind. The next `runtime measure` removes this cockpit's own leftovers (matched by label, Compose project and a dead owner), lists what it removed, leaves anything a live measure may own, and refuses to probe when a leftover cannot be removed.
  - Measurements are stored under the per-user state root instead of beside `cockpit.toml`, so every git worktree of a cockpit reuses them. A different runtime, daemon or engine version still matches no row and still needs its own measurement. Existing `.cockpit/local/runtime-measurements.json` records are not read; measure once more.
- 60db846: A grade answered by the tool running the command now prints a warning naming each tool passed over, its reason and the fix, and a tool absent from PATH is reported as "not on PATH" instead of the last PATH entry tried.
- b27a80b: Commands run inside a sandbox such as Codex's `workspace-write` now pass where they can and say why where they cannot.
  
  - `test-run` no longer reports `DEGRADED` with "repository subject … root is unavailable" inside the sandbox. macOS's `git` warned on stderr because cockpit's Git probes ran without `TMPDIR`; they now pass the temporary directory. When a probe does fail, the reason quotes the command and its first stderr line.
  - `STATE_ROOT_UNAVAILABLE` names the state root, the directory that failed and the error (for example `EPERM`) instead of "requires an absolute usable home directory". A permission failure says to run the command outside the sandbox or let the sandbox write there.
  - `up`, `doctor` and the other lifecycle and health commands forward that refusal instead of reporting `LIFECYCLE_EVIDENCE_INVALID` "state namespace is unavailable" or "doctor observation source is unavailable".
- 2004442: Every configuration field now carries a one-sentence description, shown as hover text in editors that read `cockpit.schema.json` and as a Meaning column in the configuration reference. The editor schema now requires `observed_on` and `confirmed` evidence on every provenance table, including those under `browser.runner_health_measurement` and `surfaces.adopted`.
- 4571f68: `work grade` under `[work] grading = "self"` now runs the order's checks and compares its `scope`, as
  `independent` and `checks` already did, and a failed check or a change outside scope fails the grade.
  Before, an agent's own `met` closed an order whose check failed or whose diff reached files the order
  never allowed.
- f56fb69: `cockpit selftest` no longer asks you to fill probe rows for custom harness cells that it never ran.
  
  - `--write-probe-specifications` writes rows for built-in tools only, and warns SELFTEST_CUSTOM_PROBE_UNSUPPORTED for each custom harness cell it left out, naming the cell and why. Before, it wrote a `{node}` row for each custom cell, and `selftest` recorded that cell `human_needed` whatever you put in the row.
  - `selftest` records each custom cell `human_needed` with `enforcement_probe_required` without a row, and refuses a probe-specification file with a custom row, naming each one.
  - What breaks: a filled probe-specification file that has custom rows is refused. Delete those rows, or write a new file.
- 1d69b51: `cockpit selftest` probes now reach a signed-in tool's sign-in.
  
  - Each probe inherits `PATH`, `HOME`, `USER`, `LOGNAME`, `TMPDIR`, `LANG`, `LC_ALL`, `LC_CTYPE` and `TZ` and nothing else. Before, it ran with an empty environment, so Claude Code, Codex and OpenCode answered "not logged in" and every cell came back `human_needed` with `authentication_required`.
  - Tokens and every other variable still stay out of the probe, so a tool signed in only through an environment variable still reports `authentication_required`.
- 4afca91: Rewriting the `cockpit selftest` probe-specification file after a config change keeps the probes you wrote.
  
  - `selftest --write-probe-specifications <new file> --probe-specifications <earlier file>` copies each complete row from the earlier file whose cell still exists, and reports how many it kept. Rows for new or changed cells, and rows still partly `null`, start over. Before, the only way forward from a stale file was a new file with every row reset to `null`.
  - The refusal for a stale file now names that command.
- 284369d: `cockpit selftest` can now be run: `selftest --config <path> --write-probe-specifications <new file>` writes the probe-specification file it needs for the current `cockpit.toml` and generated manifest.
  
  - The file has one row per cell that needs evidence. cockpit fills what the generated manifest decides, plus the `--version` and `--help` identity commands, and leaves `invocation`, `candidateCode`, `brokenCode` and skill `sample.features` as `null` for you to write. The command prints where each value came from.
  - The file no longer carries `specificationsSha256`, so you can edit the rows; approving the whole file's SHA-256 at the `--interactive` prompt is what binds them.
  - `selftest` refuses a file that still has a `null` and lists the rows. A missing, malformed or stale file is refused with a fix naming the command that writes a new one.
- fb4b328: A hold that `up` re-adds inside a `cockpit session`, after a `sleep` there released it, is now tied to the session wrapper's process. Previously it recorded no process, so a wrapper killed afterwards left a hold that no later command released. The wrapper passes its process ID and start time in `COCKPIT_SESSION_PROCESS`; `up` checks that process again and refuses with `CLI_USAGE_INVALID` when the wrapper has ended.
- b07421c: A `cockpit session` hold now survives a wall-clock step on Linux, and a hold whose start could not be read is released once its process is gone.
  
  - On Linux a session is identified by its start in clock ticks since boot, read from `/proc`, instead of the wall-clock start `ps` derives from the boot time. An NTP correction or a resumed VM no longer makes a running session read as gone, so another session's `down` or `reset` can no longer stop its stack, and an `up` inside the session is no longer refused.
  - A session whose start could not be read (no `ps` or `/proc` access) recorded a hold that was never released after a SIGKILL. It is now released once its process ID is gone.
- eb37dd7: `setup` now refuses with `SETUP_REMOTE_UNRESOLVABLE` when a sibling's declared remote, or an existing checkout's origin, is a relative local path that cannot be resolved (for example it passes through a regular file, loops through symlinks, or is unreadable). The message names the remote and the error code. Previously the error escaped, setup's lifecycle record stayed `started`, and `doctor` and `preflight` lost the cause.
  
  `doctor` and `preflight` now include the underlying error when they cannot issue their observation source.
- e8d3bc8: `setup` now clones a sibling whose `remote` is a relative local path and passes its own check afterwards.
  
  - A relative local `remote` resolves against the siblings root before cloning and before it is compared with the checkout's `origin`. Previously Git recorded the absolute path and `setup` failed with `SETUP_REMOTE_MISMATCH`.
  - URL and `host:path` remotes are unchanged.
- 298f896: `init` now publishes the pre-interview setup skill for every tool in `[surfaces] tools`, not only the first.
- 729103b: The shipped skills now walk an agent through numbered steps that each end on a check, and handle the cases the CLI really reaches: a guard prompt that Codex and OpenCode turn into a denial, a guard that holds every call after `cockpit.toml` changes or cockpit is reinstalled, Codex's sandbox, a resumed or refused `init`, readiness gaps, a missing evaluator, stale and blocked work orders, person gates, and a stack that will not start. Corrected claims: `tool add --dry-run`, `sibling add` and `setup --write-*` are commands the guard asks about; a removed tool's files are deleted by `sync` as `[autonomy] stale_delete` allows, with a digest only when it refuses; after a manual `npm install` of a new release, a person runs `sync` in a terminal; `--instruction-pointer` opts a sibling in before `setup` shows the block. Every procedure invokes cockpit through `./node_modules/.bin/cockpit`, which runs where the guard cannot prove `npx`.
- a3b580f: `sync` now copies each active sibling's guides into cockpit's region of the root `AGENTS.md`, under a heading naming the sibling, instead of linking them through `.sibling-*` symlinks, `CLAUDE.local.md` imports, a "read this file" line for Codex and the `opencode.jsonc` `instructions` list. Measured on 2026-11-03, the copy is the one route Claude Code, Codex and OpenCode all load: Claude Code skipped the linked guide in a workspace it had not trusted and Codex only ever saw the line pointing at it. The capability matrix records the runs.
  
  A copy goes stale when a sibling edits its guide: `check` and `preflight` then report `GENERATED_ARTIFACT_DRIFT` naming each out-of-date `<sibling>/<guide>` until a person runs `sync` and commits `AGENTS.md`, so a guide edit reaches later agent sessions only after review. `GUIDE_CAP_EXCEEDED` now also fires when cockpit's region of `AGENTS.md` passes 32768 bytes, past which Codex silently drops the rest. A guide containing cockpit's own instruction region markers is refused.
- b106b94: `doctor` and `init` now warn when a sibling repository's root instruction files leave some agent tool without its instructions: Codex and OpenCode load `AGENTS.md`, Claude Code loads `CLAUDE.md`, and files such as `.cursorrules` or `GEMINI.md` reach none of them. The warnings are `SIBLING_INSTRUCTIONS_AGENTS_ONLY`, `SIBLING_INSTRUCTIONS_CLAUDE_ONLY`, `SIBLING_INSTRUCTIONS_UNLINKED`, `SIBLING_INSTRUCTIONS_MISSING` and `SIBLING_INSTRUCTIONS_TOOL_ONLY`, grouped under the `sibling-instructions` readiness gap.
  
  `setup` proposes the two fixes that need no judgement and makes them only with the new `--write-instruction-files` flag, which a person runs after reviewing them: a sibling with only `AGENTS.md` gets a `CLAUDE.md` reading `@AGENTS.md`, and a sibling whose lone `CLAUDE.md` imports nothing else has it moved byte for byte into `AGENTS.md` and replaced by that import. The shipped setup procedure walks an agent through the cases that need a person.
- ca95dd5: `test-run` judges a stage by its exit status alone. A stage that exits 0 having printed nothing, such as `tsc --noEmit`, `node --check` or a quiet linter, now passes instead of reporting DEGRADED, so it can satisfy a gate. A run blocked by a stopped stack names only the stack, and the `TEST_GATE_UNSATISFIED` fix says what to do for each verdict: fix the product for FAIL, start the stack, make the stage command runnable, raise its timeout or declare its `select` arguments for DEGRADED, rerun VOID once the checkouts stop changing, and run the complete gate for PARTIAL.
- 851c21c: Each shipped skill now installs only its own procedure (`procedures/setup.md`, `explain.md`, `fix.md` or `work.md`) instead of a full copy of one shared procedure, so a tool's skills directory holds about a third of the lines it did. Bootstrap, secret handling and the other setup steps live in the setup procedure, which the explain and fix procedures point to. The setup procedure gains *Add or remove an agent tool*. The capability matrix says which tools are written by default and which only when listed.
- 9cd2f06: The shipped skills name the shell tool only of the harnesses in `[surfaces] tools`, so a single-tool cockpit no longer mentions the others.
- 202c58f: Running stacks recover from the states that used to wedge them.
  
  - A `cockpit session` killed without its closing `sleep` no longer holds the stack forever: the session records its process ID and start time, and the next `up`, `sleep`, `down` or `reset` releases a hold whose process is gone. `CLAIM_CO_TENANT` names each remaining holder and its process.
  - `cold_start_seconds` is honoured up to 3600 seconds instead of being cut to five minutes; a larger value is refused by the configuration.
  - Editing the machine floor, postures, `resettable_volumes` or entrypoint derivatives no longer forces a `down`, and a second `up` after the first reports `unchanged` instead of a fresh start.
  - A declaration change on a fully started compose-first stack makes `up` refuse with `LIFECYCLE_PROGRESS_INVALID` instead of recreating its healthy containers.
  - Plain `reset` prints its preview, and the recovery messages for a killed service and an ended session say what to run.
- d08215c: `sync`, `check` and `up` no longer fail with "surface staging cleanup did not complete" when the temporary directory is reached through a symbolic link (macOS with `TMPDIR` unset or set to `/tmp`), and no longer leave `cockpit-surfaces-*` directories behind.
- 0001be9: When a state operation fails and its lock then cannot be released, the `STATE_LOCKED` refusal names the operation's error by its class (or by its system error) instead of repeating its message, which could quote the input being parsed.
- f3b2ab4: `sync` re-reads the Compose files named in `environment.compose_files` before it publishes `compose.cockpit.yml`, and refuses with `GENERATED_SOURCE_CHANGED` when one changed after the override was rendered, instead of publishing an override rendered from the old file.
- 6c71ac4: `[surfaces] tools` in cockpit.toml lists the agent tools `sync` writes and `check` compares. It defaults to Claude Code, Codex and OpenCode, the tools whose guard is measured; Cursor and Grok Build are written only when listed. A list names at least one of the guarded tools.
  
  - `npx --no cockpit tool add <tool> --config cockpit.toml` and `tool remove` edit that list (with `--dry-run` to preview). The next sync writes an added tool's files; a removed tool's files go through the stale-removal approval.
  - Doctor and check report Codex hook trust only when Codex is listed, and sibling instruction findings name only layouts that leave a listed tool without instructions.
  - `init --target` takes one tool or a comma-separated list (`--target claudecode,opencode`) and writes it as `[surfaces] tools`; the first tool gets the setup skill before the interview, and the final sync writes every chosen tool. Readiness reports Codex hook trust only for a cockpit that lists Codex.
  - `workorders.evaluators`, left unset, is the listed tools that can evaluate, in their order, so a cockpit that lists only Claude Code grades with Claude Code and doctor does not ask for Codex.
- 5384b25: `SURFACE_GENERATOR_TRUST_WARNING` appears only when `sync` writes `.claude/settings.json`, not on every sync and `check`, and it names what the file grants: the additional directories, the approved MCP servers, and the number of command patterns in `permissions.allow`. An empty server list grants nothing and is no longer reported.
- f240ec6: Git or state read failures no longer leave a check silently clean.
  
  - A repository Git refuses to read, such as one owned by another user (`safe.directory`), is reported as unchecked with the command a person may run to trust it, instead of as committing no secret files or as no Git working tree.
  - `doctor` says when it could not read the machine's cockpit state, instead of silently dropping its check for other cockpits' unreadable state.
  - The Codex hook trust warning names why `config.toml` could not be read, such as a file over the size bound, instead of "unknown error".
- 19c36c4: `cockpit upgrade [<version>] [--dry-run] --config <path>` moves the exact pin in one command: it resolves the latest published release (or the version you name), installs it as an exact dev dependency with the package manager the cockpit root's single lockfile names (npm, pnpm or yarn), runs `sync` in a new process so the new version renders, and prints the `Upgrade:` lines from the installed changelog between the two versions. It refuses with a named code when the registry is unreachable, the version is invalid, the target is not newer than the installed version, or the lockfile is missing or ambiguous. `--dry-run` prints the install and sync commands without running them. An agent may run `upgrade` exactly where `[autonomy] sync` lets it run a writing `sync`, and its sync child decides stale removals by `[autonomy] stale_delete`; `--dry-run` writes nothing and is never gated, for `upgrade` and `sync` alike.
- f70c223: `check` now warns with `COMPOSE_PORT_ALL_INTERFACES` when a Compose file publishes a port without a host interface, which Docker binds on every interface. Writing `127.0.0.1` (or `0.0.0.0`, when the exposure is intended) silences it. The extended example now binds loopback, and the example READMEs reach the stack through its leased port variable instead of a fixed port.
- bab0317: The `work` and `browser` commands are no longer marked experimental in `--help`, the CLI reference and the README. Work orders still require the Codex CLI, on `PATH` and signed in, for the independent reviews and grading.
- 7fcda72: Work-order and browser commands are subcommands, and `cockpit --help` is grouped by stage.
  
  - The work-order commands are `cockpit work <subcommand>` (`work status`, `work accept`, `work check`, `work note`, `work answer`, `work grade`, `work signoff`, `work recover`, `work verify`), and the browser commands are `cockpit browser <subcommand>` (`browser drive`, `browser screenshot`, `browser debugger`). Options are unchanged. A hyphenated spelling such as `work-grade` is refused with `CLI_UNKNOWN_COMMAND`, which names the spelling that runs.
  - `cockpit --help` lists the commands under Set up, Generate and verify, Run the stack, Diagnose, and Test and grade, with `work` and `browser` as one entry each; `cockpit work --help` and `cockpit browser --help` list their subcommands. A group run without a subcommand is refused with `CLI_COMMAND_REQUIRED`, which lists them.

## 0.0.0

The development version. It was never published.
