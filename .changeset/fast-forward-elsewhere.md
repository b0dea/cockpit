---
"@b00dea/cockpit": patch
---

The guard judges a merge, checkout or reset in a repository outside the cockpit and its siblings by what it would write there, as it does inside them. It refused every one of them, a plain `git merge --ff-only origin/main` included.
