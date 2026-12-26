---
"@b00dea/cockpit": patch
---

The guard reads the branches of a repository outside the cockpit before it judges them. There an agent can now delete a merged
branch with `git branch -D`, as after a squash merge, and amend a commit on a work branch; every such call was refused as unpushed
work or an unreadable branch. `git branch -D @{-1}` is judged as the branch it stands for, where the guard took it for one that does
not exist and let it go.
