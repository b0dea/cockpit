---
"@b00dea/cockpit": patch
---

`setup` in a linked worktree fills an environment file with what a person already filled in the main checkout's, such as a
vendor's test key. Before, the worktree got the template's placeholder and its stack waited for a person. Values the template
generates are still made fresh.
