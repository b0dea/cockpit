---
"@b00dea/cockpit": patch
---

The skills, the generated instructions and the docs now say what the guard allows, and are shorter. Agents were still told to stop and hand a person steps they may run themselves: the first commit of a new cockpit, `work retry`, `sibling add`, `adopt`, a sync after a harmless edit, copying an environment file into a worktree. A refusal now has one rule: run the command it names, and report the refusal when it names none. The getting-started page and the FAQ show the setting that lets agents write outside the cockpit. Claude Code no longer asks before an agent runs `init`, `adopt` or `tool remove`.

`init` without `--target` now proposes the agent tools it finds on your `PATH`, instead of setting up Claude Code, Codex and OpenCode whichever you have. When it finds none it still proposes all three. Change the proposal at the `--interactive` prompt or with `surfaces.tools` in the answers file.
