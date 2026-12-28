---
"@b00dea/cockpit": patch
---

The guard lets a read-only Git command name a folder in another repository, as in `git -C ../other grep word -- docs` or `git -C ../other log -- src`. It refused the folder while allowing the same command over the whole repository. One that would print a tracked secret stays refused.
