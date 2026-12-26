---
"@b00dea/cockpit": patch
---

`cockpit approve` in a linked worktree that installs its own cockpit names that worktree's own `sync` when no step was queued,
as after a person installs a new release or edits `cockpit.toml` there. It named an approve of the older cockpit the guard is
bound to, which cannot sync that worktree or read settings the newer release added.
