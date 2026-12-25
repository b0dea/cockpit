---
"@b00dea/cockpit": patch
---

A session an agent tool opens in a worktree inside the cockpit, as `claude --worktree` does, works with the main
checkout's siblings. Before, `../api` named a path among the worktrees: the guard could not be bound, `sync` and `check`
refused, `setup` cloned a second copy there and `up` mounted a directory that did not exist. A checkout beside the worktree
and one `cockpit use` recorded still come first. `doctor` names each sibling served this way
(`SIBLING_FROM_MAIN_CHECKOUT`).

A linked worktree elsewhere that lacks a sibling now uses the main checkout's too, where `setup` cloned it a copy before. Clone
the sibling beside the worktree, or run `cockpit use`, to give it its own.

`sync` now also takes back the Claude Code directory grant cockpit added for a sibling that `cockpit.toml` no longer declares.
