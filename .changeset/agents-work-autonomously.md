---
"@b00dea/cockpit": patch
---

Agents work without handing steps to a person. Every checkout of the repository (the main checkout and each linked worktree, synced or not) is the session's own root, and the system temporary directories are write paths, so an agent creates worktrees and branches, works and runs the stack in them, and runs `cockpit use`, `sibling` and `setup` itself. A working directory outside the roots, including `git -C` and `make -C`, is left to the agent tool's own permissions. The guard still refuses secrets, declared production hosts, forced and protected-branch pushes, hook bypasses and changes to the guard or agent settings at any depth, and now also refuses losing unpushed work: deleting an unmerged branch, `reset --hard` or a forced checkout over local changes, `stash clear` and `worktree remove --force`.
