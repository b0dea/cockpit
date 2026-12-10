---
'@b00dea/cockpit': patch
---

Agents no longer install cockpit upgrades. Every `cockpit upgrade` outside `cockpit approve` records the install and stops with `UPGRADE_PERSON_REQUIRED`, whether or not the agent's session marker is set, and a person installs it by running `npx --no cockpit approve` in a terminal. The `[guards.rules] cockpit-install` rule is removed: delete that line from `cockpit.toml`, which now fails to load with a message saying so.

An agent can no longer widen the guard by syncing a fresh linked worktree: the worktree's `cockpit.toml` is compared with what its main checkout last synced, so `sync`, `check`, `reset` and work grading hold a widening there for `approve`.

A `.cockpit/local` record that a branch carries or an agent copied into a checkout no longer counts as the configuration last synced, and the guard refuses `git worktree add` of a revision holding one.

Sync refuses to bind the guard to a Node that lies, or is reached through a link, in the cockpit, a sibling, any checkout of their repositories, a `[guards] write_paths` entry or the temporary directory, and the guard refuses writes to the bound Node inside the cockpit too.

The guard reads assignments after `time`, `time -p` and zsh's `nocorrect` as it does after `env`, so `time X=1 sudo true` is refused, and it refuses `printf -v`, `read`, `typeset +x`, `declare +x`, `export -n` and `local` on the variable that marks an agent's session.
