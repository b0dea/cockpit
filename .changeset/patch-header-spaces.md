---
"@b00dea/cockpit": patch
---

The guard reads a patch header with spaces around the line or its path, as Codex and OpenCode do. It took ` *** Delete File: .env` after an added file for that file's text, and a trailing space for part of the name, so the patch reached a file the guard refuses.
