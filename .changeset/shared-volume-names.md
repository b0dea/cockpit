---
"@b00dea/cockpit": patch
---

`check` warns with `COMPOSE_VOLUME_NAME_SHARED` about a Compose volume with a fixed `name`. The first stack to create it owns
it, and `up` failed in a second worktree with only Compose's warning to go by.
