---
"@b00dea/cockpit": patch
---

`up --profile <name>` starts the whole stack after `reset`. It refused before, saying a service was no longer running healthy, although `reset` had removed every container.
