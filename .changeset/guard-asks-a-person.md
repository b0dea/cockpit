---
"@b00dea/cockpit": patch
---

A project can have the guard ask a person instead of refusing. `[[guards.ask]]` takes the same entries as `[[guards.deny]]`, and
`[guards.rules]` takes `ask` for every rule but the fixed ones. Claude Code prompts with the reason; Codex and OpenCode, which cannot
prompt from a hook, refuse the call. Nothing changes for a project that sets neither.
