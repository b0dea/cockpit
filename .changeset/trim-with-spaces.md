---
"@b00dea/cockpit": patch
---

The guard reads `${name% *}`, `${name/ /_}` and `${name+set}`, whose text it can see runs nothing. A call that held one was judged as a form it could not read, which refused `curl -o /dev/null` and other harmless parts of it.
