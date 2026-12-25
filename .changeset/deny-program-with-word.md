---
"@b00dea/cockpit": patch
---

A `[[guards.deny]]` rule can refuse a program given one of several words, wherever its options put them:
`prefix = ["kubectl"]` with `contains_any = ["delete", "apply"]` refuses `kubectl -n shared delete pod x`, which
`prefix = ["kubectl", "delete"]` lets through. Rules without `contains_any` work as before.
