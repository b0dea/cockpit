---
'@b00dea/cockpit': patch
---

`sync` now writes up to 1024 surface files, counting each tool's copy of every skill file, so a team with many
skills and reference files is no longer refused. A set past a limit is refused with the count, the limit and what
to shorten.

Where a destination is a symbolic link or runs through one, has a file where a directory is needed, or cannot be
read, `sync`, `check` and `init` now name that path, say why and how to fix it. cockpit still follows no link.
