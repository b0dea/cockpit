---
"@b00dea/cockpit": patch
---

A call is no longer refused because a file appeared below `env/.secrets` while the guard was starting, as when a test run beside it saves a sign-in. The guard reads its files again, up to twice, and refuses only while they keep changing.
