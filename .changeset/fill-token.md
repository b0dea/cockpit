---
"@b00dea/cockpit": patch
---

A template can mark a value only a person has with `{fill}`, as in `API_KEY={fill}`. `up` then names the keys still to fill
in before it starts anything, instead of starting a service that can never become healthy. A key only an opt-in profile
reads holds up only that profile.
