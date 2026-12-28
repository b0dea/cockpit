---
"@b00dea/cockpit": patch
---

`[[guards.deny]]` takes `variable`, the name of an environment variable no command may set, such as one that switches sign-in off. `prefix` and `contains` see a program and its arguments, so neither could refuse `APP_OPEN=1 npm run dev`.
