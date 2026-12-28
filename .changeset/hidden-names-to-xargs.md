---
"@b00dea/cockpit": patch
---

The guard refuses `ls -A | xargs cat` where the directory holds an environment file or a secrets directory. `ls -A` names hidden files, and it let the reader open each one. A plain `ls | xargs cat`, which names none, stays allowed.
