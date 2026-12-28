---
"@b00dea/cockpit": patch
---

`cockpit pull --worktrees` fast-forwards every linked worktree of the cockpit and its siblings too, each to the upstream of its own branch, under the same checks as the checkouts themselves. A repository is fetched once however many worktrees it has.
