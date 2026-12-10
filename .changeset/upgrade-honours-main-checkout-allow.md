---
'@b00dea/cockpit': patch
---

An agent's `cockpit upgrade <version>` in a linked worktree nobody has synced now honours the `cockpit-install = "allow"` its main checkout synced, instead of waiting for a person. It still waits for `approve` when the worktree's `cockpit.toml` widens anything that sync recorded.

An agent can no longer widen the guard by syncing a fresh linked worktree: the worktree's `cockpit.toml` is compared with what its main checkout last synced, so `sync`, `check`, `reset` and work grading hold a widening there for `approve`. An agent's unattended upgrade compares the package manager files with the default branch as `origin` reports it, not with local `refs/remotes`, which an agent can move.
