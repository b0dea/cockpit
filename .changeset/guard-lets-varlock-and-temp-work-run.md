---
"@b00dea/cockpit": patch
---

Agents can run a command with secrets they never see, work freely in temporary directories, and write outside the cockpit where you say so:

- `varlock run -- <command>` runs with any of Varlock's options, `--path <environment file>` included, and the command is judged as if it ran on its own. What prints values in clear is refused: `varlock printenv`, `reveal`, `load --format json` without `--agent`, and `run --no-redact-stdout`.
- `init` asks one more question, `outside_write`: may agents write outside this cockpit? Yes writes `outside-write = "allow"` under `[guards.rules]`. An answers file needs the new `outside_write = true` or `false`. A refused write outside the cockpit now names that setting.
- In the system temporary directories and Claude Code's scratchpad an agent copies, extracts, clones, links, makes files executable, adds worktrees of this or another repository, stages a named file, and removes what it made. Writing a secret, agent settings or Git hooks there by name stays refused.
- `.env.schema`, `.env.example`, `.env.sample` and `.env.template` can be written outside the cockpit too, wherever a write there is allowed.
- `git --git-dir=<repository>/.git worktree list`, `git --version` and `git -P log` run.
- Fewer words are taken for secrets: `row.key` and the word "library" in inline code, `count(*)`, `rg <pattern> src/.*` where nothing secret is there, and a `sed -i ''` script.
- On OpenCode, a command that names its `workdir` is judged from that directory. Run `cockpit sync` to update the plugin.
