---
"@b00dea/cockpit": patch
---

The guard no longer refuses the command it names for deleting a merged remote branch when the repository lies outside the cockpit: it asks that repository's origin, then leaves the call to the agent tool. A refused deletion or force push run with `git -C <directory>` now names that directory in the command it suggests.
