---
"@b00dea/cockpit": patch
---

A state change whose lock owner is not a valid holder is refused at once, instead of after waiting out the ten-second lock contention bound.
