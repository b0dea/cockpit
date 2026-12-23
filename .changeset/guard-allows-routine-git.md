---
"@b00dea/cockpit": patch
---

The guard now lets agents finish routine Git work it used to refuse. Each refusal prints the command that works:

- **Push a rebased branch:** `git push --force-with-lease --force-if-includes origin <branch>:<branch>`, for a branch that is not protected. Git rejects it when the remote holds commits the local branch never had.
- **Delete a merged remote branch:** `git push --force-with-lease=<branch>:<commit> origin :<branch>`, alone in its call. The guard asks origin whether its default branch holds the changes, a squash merge included. `git push origin --delete <branch>` prints this command filled in.
- **Remove a worktree:** `git worktree remove --force`, alone in its call, unless the worktree has uncommitted changes, which the refusal names.
- **Set a pager or editor for one command:** `git -c` with `core.pager`, `pager.*`, `core.editor` or `sequence.editor`, naming one program with literal arguments.

A push that names a branch once (`git push origin <branch>`) is now refused where `push.default=upstream`, a configured push refspec or a `-c` setting can send it to another branch.

A team can allow `npm i -g`, `uv tool install`, `pipx install` and `pip install --user` of a registry package by name with the `outside-write` rule in `[guards.rules]`. They stay refused by default, and other global installs always are. A cockpit that already sets the rule to `allow` or `approve` admits them.

`cockpit pull` no longer fast-forwards the cockpit's own checkout onto a commit that changes guard files, agent settings or declared secret paths, which the guard already refused through Git. It says which file and what a person runs. Both also see an agent tool's directory committed as a link.

`cockpit approve` drops a waiting `work retry` recorded by an earlier release instead of rejecting the whole list.
