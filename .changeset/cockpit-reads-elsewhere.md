---
"@b00dea/cockpit": patch
---

A cockpit command that only reads, such as `check`, can start in a directory outside the cockpit's repositories. The guard refused every such call with "Guard policy is incomplete or malformed."
