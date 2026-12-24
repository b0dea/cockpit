---
"@b00dea/cockpit": patch
---

Upgrading cockpit takes one approve and no editing of `cockpit.toml` first.

- Every line that hands a person the approve now gives the one that works there. In a linked worktree the
  guidance named `npx --no cockpit approve`, which approve then refused with `APPROVE_COCKPIT_UNBOUND`; under
  Safe Chain it left out the age exemption.
- A key a release removed no longer stops commands. It is ignored, `sync` warns once with every such key
  (`CONFIG_KEYS_REMOVED`), and `check` fails and names them until you delete them. This covers the
  removed `cockpit-install` guard rule too. A key cockpit never had is still refused.
- An unsynced `cockpit.toml` edit is part of the upgrade's step in approve: you see what it widens and answer
  once. It used to be a second step that failed after the upgrade had already applied the edit.
- `init` says which command to run again when the agent tools changed since the recorded run
  (`INIT_STATE_STALE`).

Queue an upgrade with `upgrade <version>`, then run the approve line it prints, once.
