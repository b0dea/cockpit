---
"@b00dea/cockpit": patch
---

More of what a team's own launcher worked out can move into the declaration.

- `[environment] prepare` is a command `setup` runs last, for files a template cannot hold: a key pair, a test key from a
  sibling, or values Varlock resolves. A new worktree then needs only `setup` and `up`. A person confirms the declaration.
- Compose files can tell which profiles are active: `${COCKPIT_PROFILE_BILLING:+http://billing:3000}` has a value only while
  the `billing` profile runs.
