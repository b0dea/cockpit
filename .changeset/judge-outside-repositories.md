---
"@b00dea/cockpit": patch
---

An agent can delete a merged branch in a repository outside the cockpit with `git branch -D`, as after a squash merge. The guard
never looked there, and refused every such deletion as unpushed work.
