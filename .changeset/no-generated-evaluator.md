---
"@b00dea/cockpit": patch
---

`sync` no longer writes an `evaluator` subagent for your agent tools. It served the removed `subagent`
grading mode, and no grade counted its answer. `independent` grading is unchanged: cockpit gives the
evaluator's instructions to the process it starts.

The next `sync` deletes `.claude/agents/evaluator.md`, `.codex/agents/evaluator.toml` and
`.opencode/agents/evaluator.md`. If a `[[surfaces.overlays]]` entry replaces `evaluator`, delete its `replaces`
line to keep your own subagent.
