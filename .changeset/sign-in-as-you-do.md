---
"@b00dea/cockpit": patch
---

`pull` and `setup` sign in to private HTTPS repositories with your own Git configuration, such as the credential helper `gh auth setup-git` adds. Before, they ignored it, so `pull` skipped every such checkout with "could not read Username" and `setup` could not clone one. They still never prompt and never run Git hooks.
