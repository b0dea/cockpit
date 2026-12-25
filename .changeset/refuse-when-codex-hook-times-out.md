---
"@b00dea/cockpit": patch
---

Codex now refuses a tool call when the guard hook times out. Until now it ran the call, because only the Claude Code hook set `onFailure: "block"`. Measured with Codex 0.180.0; versions before 0.173.0 ignore the setting and still run the call.

Upgrade: update Codex, run cockpit sync and commit the result, then each person runs `cockpit doctor` and trusts the guard hook once more in the directory it names; until then Codex skips the changed hook. In a linked worktree, Codex reads the hook of the original checkout, so upgrade that one first.
