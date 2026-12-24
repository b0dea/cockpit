---
'@b00dea/cockpit': patch
---

Five `[guards]` keys are gone: `external_reads`, `read_paths`, `related_checkouts`, `[[guards.allow]]` and
`[[guards.approve]]`. A cockpit that set none of them keeps the guard it has. In one that did:

- **`read_paths`:** no answer changes. The agent tool's own permissions already decided those reads.
- **`external_reads = "grant"`:** a read or search through a link that leads outside the cockpit is now left
  to the agent tool, unless the link leads to a secret, which is refused.
- **`related_checkouts`:** a listed checkout is now like any other directory outside the cockpit. Git commands
  and searches there are left to the agent tool's own permissions instead of being refused. Writes there are
  refused unless `write_paths` or the `outside-write` rule admits them. Secrets, agent settings, Git's own
  files and pushes to protected branches are judged there as before.
- **`[[guards.allow]]`:** `git clean` and commands that list credentials, such as `git config --list`, are
  refused again. Set `git-clean` or `credential-stores` to `"allow"` in `[guards.rules]` to admit them.
  Every other command that no rule refuses ran without the entry.
- **`[[guards.approve]]`:** the listed commands now run without a prompt. To stop one, list it in
  `[[guards.deny]]`; to be asked first, add an ask rule to the agent tool's own permissions.

The guard also answers these commands correctly now. It no longer refuses:

- `git diff --relative=<dir>` where only a file outside that directory is protected
- a reader over a glob that can match only environment templates, such as `cat .env.ex*`
- `awk '/\.env/' README.md`, where the pattern only mentions the name
- a command behind `varlock run --`, or `sh -c` around one, when the bare command would run
- `git worktree remove --force` of a sibling's worktree kept beside the sibling, when it holds no uncommitted changes
- `cd` by plain name under Codex into a checkout below `.claude/`

And it now judges as their plain form:

- `git grep -f -`, which could print a protected file
- the program that `yarn --cwd <dir> <program>` or `bun <program>` runs

Upgrade: delete `external_reads`, `read_paths`, `related_checkouts`, `[[guards.allow]]` and `[[guards.approve]]` from `cockpit.toml`, move any `[[guards.approve]]` command that must not run unasked to `[[guards.deny]]` or the agent tool's own ask rules, then run `cockpit sync`.
