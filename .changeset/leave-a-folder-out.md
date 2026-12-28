---
"@b00dea/cockpit": patch
---

The guard lets a read-only Git command search the whole checkout with something left out, as in `git grep word -- . ':!docs'`. It refused the `.` because an exclusion beside it was not read.
