---
"@b00dea/cockpit": patch
---

The guard stops refusing reading and searching that reaches no secret:

- A call runs from the working directory the agent tool reports: another worktree, a temporary checkout
  or a directory outside the roots. Only a directory that is gone, or one reached through a link in a
  call that also uses `..`, still asks for a `cd` first.
- A search is refused only for a secret it would read. A glob such as `next.config.*`, `rg -g '*.ts'` or
  `grep --include='*.ts'` is judged by what it matches, and `-g '!.env*'` or `--exclude` leaves out what
  it names.
- `git diff`, `show`, `log -p`, `grep`, `stash show -p` and the plumbing diffs are refused only when that
  command prints an environment file, a secrets file, a declared instance or a declared secret path. What
  other commits hold no longer matters, so the guard no longer walks the history. `gh pr diff` runs, and
  `git remote -v` and `git remote show` run while no remote URL carries a credential.
- The installed cockpit can be read, listed and searched, through a package manager's link and through a
  variable too. Changing, removing or linking to it stays refused.
- `cd .worktrees/<name>` into another checkout of the repository is read, and a `PATH=<dir>:$PATH` prefix
  no longer refuses a push or a cockpit command.
