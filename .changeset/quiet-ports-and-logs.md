---
'@b00dea/cockpit': patch
---

Removed settings nobody set, and made `logs` a plain read of Compose's logs.

- `environment.entrypoint_derivatives` is gone. Each leased port still has its local URL as `COCKPIT_ENTRYPOINT_<NAME>`;
  set any other address, such as a callback URL, in your own product configuration.
- `mount = "host"` and `host_reason` are gone. Use `mount = "none"`; a comment can say why the sibling stays out.
- `ports.count` is gone: 27 stacks can always run side by side. `ports.step` stays.
  A base too high for 27 stacks is refused when `cockpit.toml` loads; lower the base or the step.
- `logs` shows `docker compose logs` for one service, with secrets redacted. `--follow` is gone. `--json` returns
  `service` and `lines`. Output past 1 MiB is refused; lower `--tail`.

Upgrade: delete `environment.entrypoint_derivatives`, `ports.count` and `host_reason` from `cockpit.toml`, change
`mount = "host"` to `mount = "none"`, drop `logs --follow` from scripts, then run `cockpit sync`.
