---
"@b00dea/cockpit": patch
---

Upgrading from 0.1.49 or earlier through `cockpit approve` finishes in one approve again: the new release's sync reads the guard identity an older sync wrote, where it held the unchanged `cockpit.toml` as an edit it could not compare and queued a second approve.
A new linked worktree whose main checkout last synced a `cockpit.toml` naming the removed `cockpit-install` rule is compared with that record again, instead of `check` reporting GUARD_CONFIG_WIDENED; a `cockpit.toml` that still names the rule is refused as before, with the line to delete.
