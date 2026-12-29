---
"@b00dea/cockpit": patch
---

The guard runs in OpenCode 2. The generated plugin was written for OpenCode 1, which version 2 does not load, so its tool calls went unjudged; one file now serves version 2 and 1.18.29 or newer. `cockpit doctor` also reads a version printed as `opencode v2.6.7`.
