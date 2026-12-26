---
"@b00dea/cockpit": patch
---

`down` and `sleep` stop a container whose service was removed from the Compose files while the stack ran. Before, both failed because it
was still running, and `up` refused to replace the stack.
