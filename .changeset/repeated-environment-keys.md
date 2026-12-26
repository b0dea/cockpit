---
"@b00dea/cockpit": patch
---

`setup`, `doctor` and `up` accept an environment file that sets a key twice, as when a person adds an override further down,
and take the last line, as Compose does. A key repeated in a template is still refused.
