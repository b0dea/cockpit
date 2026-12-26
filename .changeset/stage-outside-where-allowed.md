---
"@b00dea/cockpit": patch
---

Where a person set `outside-write = "allow"`, an agent may also stage and commit in a repository outside the cockpit. Every file Git
lists for the command is judged by its name, so an environment file or a secrets directory there still stops it.
