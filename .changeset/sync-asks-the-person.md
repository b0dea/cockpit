---
"@b00dea/cockpit": patch
---

An upgrade no longer gets stuck in a linked worktree whose main checkout runs an older cockpit. When a person runs
`cockpit sync` in a terminal and `cockpit.toml` widens what agents may do, sync now shows the change and applies it on
yes, and so does the sync at the end of an approved upgrade. Where the approve line could not work, the messages print the
worktree's own `sync` line instead.

The guard now also refuses an agent's `sync` or `init --answers` that names another checkout of the repository whose
`cockpit.toml` holds such a change. An agent may queue an `upgrade` while one waits, since that only leaves the step for
you to approve.
