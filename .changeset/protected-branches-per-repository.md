---
"@b00dea/cockpit": patch
---

A `[[sibling]]` can now declare its own `protected_branches`, which replaces `[guards] protected_branches` in that
repository. A push to `main` can be ordinary work in the cockpit and still be refused in a product repository, where it
deploys. An empty list protects nothing there, and a cockpit that declares no sibling list keeps the guard it has.

- The guard judges each Git command by the repository it acts on, through `git -C`, `cd`, a link, a linked worktree or
  the checkout `cockpit use` chose.
- Where it cannot tell, as for another remote than `origin`, a push by URL, a `gh api` write or an undeclared clone, a
  branch protected in any list is protected, and the refusal names the spelling that works.
- A list that leaves out a branch protected there before waits for a person at `cockpit approve`.

`sync` now refuses a protected branch written as `refs/heads/main`, which protected nothing. `git branch -D main`, where
`main` is not protected, no longer counts `main` itself as a branch that holds its work.

Upgrade: if `[guards] protected_branches` names a branch as `refs/heads/<branch>`, write it as `<branch>`, then run `cockpit sync`.
