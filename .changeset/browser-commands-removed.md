---
"@b00dea/cockpit": patch
---

cockpit no longer drives a browser. `browser drive`, `browser screenshot`, the `cockpit-browser` skill and
the `[browser]` table are gone, and so are `environment.addressing` and `environment.authentication`, which
only those commands read.

- **Prove work in a browser** with the product's own browser tests, declared as a `[testing]` gate.
- **Let agents drive a browser** through your own MCP server, listed in a sibling's `derives.mcp_sources`, or
  a skill added as a surface overlay. An approved `playwright` server is now published as declared, like any
  other server.
- The evaluator subagent in Claude Code is offered `Read`, `Grep` and `Glob`, and no browser tools.
- `init` no longer asks how the product is reached and signed in to, and `environment.test_data` takes
  `seeded_data` alone.

Upgrade: delete `[browser]`, `environment.addressing` and `environment.authentication` from cockpit.toml, with each `environment.generated_host_paths` entry only the browser used, then run `cockpit sync`. Take a stack that was running before the upgrade down and up again, because its recorded identity changes. Remove `posture` and `signed_in_users` from any init answers file, and `browser drive` and `browser screenshot` from scripts and work-order checks.
