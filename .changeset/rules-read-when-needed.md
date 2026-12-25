---
"@b00dea/cockpit": patch
---

Rules can be read when they are needed instead of loading into every session. Give a rules overlay `paths: ["db/**"]`,
`when: running a migration`, or both in its frontmatter, and **AGENTS.md** holds one line that names the work and the file.
Before, `paths` was ignored and the rule loaded everywhere, `globs` was refused, and a team with many rules passed the
32 KiB of **AGENTS.md** that Codex reads. `paths` is the key Claude Code uses, so files from `.claude/rules` move over as they are.

`agent-instructions = "allow"` under `[guards.rules]` lets agents publish new and changed rules, skills and agents with
`sync` themselves. It stays `deny` until a person sets it. Hooks, and text that registers hooks or runs a command as it loads,
always wait for a person.
