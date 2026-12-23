---
"@b00dea/cockpit": patch
---

Fewer steps wait for a person. A person still approves a cockpit release and any `cockpit.toml` change
that widens what agents may do.

- After a pull brings a `cockpit.toml` another checkout synced, an agent can run the sync the guard
  prints, as long as the change widens nothing. The guard used to hold every call until a person synced.
- An agent can start any Compose profile with `up --profile` or `session --profile`, except one that
  mounts a sibling with `gate = "operator"`.
- An agent can run `tool remove`, `adopt`, and `init` with `--answers` and its other flags. Removing a
  tool still waits for `approve` before sync applies it.
- These `cockpit.toml` edits no longer need `approve`: a sibling's `instruction_pointer`, a gate's
  `changes` text, a stage's `timeout_seconds`, `work.verification_timeout_seconds`,
  `work.evaluator_timeout_seconds`, and a lower `work.attempt_cap` or `work.wip_cap`.
- An agent runs `work retry` itself, and `--note` with the root cause is now required. An order can be
  retried 3 times, down from 16; the record names each retry, who made it and why.
