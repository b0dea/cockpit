---
"@b00dea/cockpit": patch
---

A plain `rg` search of a repository with a `.secrets` folder or an `.env` file Git does not ignore is no longer refused: ripgrep skips hidden entries. It is still refused where the search asks for them, by `--hidden`, a glob or a file type, or an ignore file's `!` pattern does.
