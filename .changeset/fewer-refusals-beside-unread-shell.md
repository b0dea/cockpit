---
"@b00dea/cockpit": patch
---

The guard refuses fewer harmless commands beside shell it cannot read: a quoted `grep` or `rg` pattern is text, not commands, and
`cat`, `grep` or `ls` may name the installed cockpit. `bash -n <file>` and `[ -f <file> ]` run, and the word `cockpit` after a
script of yours is that script's argument, as a folder of that name after `npm --prefix` is only a folder.
