---
"@b00dea/cockpit": patch
---

`cockpit up --profile <name>` adds a Compose profile to a running stack. It starts the profile's services and leaves the
running containers alone. Before, it refused and asked for `down` first, which stopped every other service to start one
more. It still refuses when another session holds the stack or when anything the stack started from has changed.
