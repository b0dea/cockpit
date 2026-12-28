---
"@b00dea/cockpit": patch
---

`cockpit up` starts a stack whose service has an optional dependency (`required: false`) on a service no active profile starts, as Docker Compose does. A service it cannot read, for a missing dependency or an unnamed volume, is named with what to change; `up` said only that "readiness authority is unavailable".
