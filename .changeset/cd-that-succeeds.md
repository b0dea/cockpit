---
"@b00dea/cockpit": patch
---

The guard reads what follows `cd repo;` as running in that directory when it is there and nothing earlier in the call may have removed it. It also judged the command where the shell had been, so `cd app; git switch develop` was refused for a branch the cockpit itself does not have.
