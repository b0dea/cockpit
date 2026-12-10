---
'@b00dea/cockpit': patch
---

An agent's `cockpit upgrade <version>` in a linked worktree nobody has synced now honours the `cockpit-install = "allow"` its main checkout synced, instead of waiting for a person. It still waits for `approve` when the worktree's `cockpit.toml` widens anything that sync recorded.
