---
"@b00dea/cockpit": patch
---

The guard now lets agents finish routine Git work it used to refuse:

- `git push --force-with-lease origin <branch>` runs for a named branch that is not protected, so a rebased work branch can be pushed. `--force`, `-f` and `+<branch>` stay refused.
- `git push origin --delete <branch>` runs, alone in its call, once the default branch, as last fetched, holds the branch's changes, a squash merge included.
- `git worktree remove --force` is refused only when the worktree has uncommitted changes, and the refusal names them.
- `git -c core.pager=…`, `pager.*`, `core.editor` and `sequence.editor` run, as `GIT_PAGER` and `GIT_EDITOR` do.
- `git bisect` runs in a repository that holds no guard files.

Global tool installs such as `npm i -g` and `go install` are still refused by default, now under the `outside-write` rule, so a team can allow them in `[guards.rules]`. A cockpit that already sets `outside-write` to `allow` or `approve` admits them too.

`cockpit pull` no longer fast-forwards the cockpit's own checkout onto a commit that changes guard files or agent settings, which the guard already refused through Git. It says which file and what a person runs.
