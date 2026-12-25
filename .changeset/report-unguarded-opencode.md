---
"@b00dea/cockpit": patch
---

`doctor` and `check` now warn when the installed OpenCode does not run the guard. cockpit's guard for OpenCode is a version 1 plugin, and OpenCode 2 does not run those, although it keeps the same command name and plugin directory. With `opencode` in `[surfaces] tools`, `OPENCODE_GUARD_UNSUPPORTED` names the version found. Use OpenCode 1 with cockpit until the guard supports version 2.
