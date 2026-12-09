---
"@b00dea/cockpit": patch
---

Every guard decision is adjustable in `cockpit.toml`. Each refusal and each call left to the agent tool names a built-in rule, and `[guards.rules]` sets a rule to `allow`, `approve` (the agent tool asks the person) or `deny`; unset rules keep today's behaviour, and `secrets` and `guard-integrity` are never `allow`. `[[guards.approve]]` leaves a matching command to the agent tool's approval unless a denial also matches. `cockpit-install = "allow"` lets an agent's `cockpit upgrade` install and sync without `approve`. Moving a rule toward `allow` waits for a person at `approve`. A call the guard leaves to the agent tool is now the `defer` decision, and a write outside the roots that no write path covers is refused under `outside-write` instead of reported as unavailable.
