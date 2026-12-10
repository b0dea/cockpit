---
'@b00dea/cockpit': patch
---

Agents no longer install cockpit upgrades. Every `cockpit upgrade` outside `cockpit approve` records the install and stops with `UPGRADE_PERSON_REQUIRED`, whether or not the agent's session marker is set, and a person installs it by running `npx --no cockpit approve` in a terminal. The `[guards.rules] cockpit-install` rule is removed: delete that line from `cockpit.toml`, which now fails to load with a message saying so.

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
