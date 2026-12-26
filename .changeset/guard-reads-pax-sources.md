---
"@b00dea/cockpit": patch
---

The guard refuses `pax` archiving or copying a folder that holds an environment file or a secrets directory, as it does `tar`,
`ditto` and `rsync`. It judged only the file `pax` wrote.
