---
"@b00dea/cockpit": patch
---

Settings that changed nothing are gone. Delete each of these from `cockpit.toml`; until then every command that reads it refuses with one message that names them all:

- **`posture_requirements` under `[environment]`:** it only had to repeat `addressing` and `authentication`, and `preflight` failed until it did.
- **`build` and `test` in `[[environment.install_policies]]` rows:** nothing ran them, and the guard allows those commands anyway. Declare tests as `[testing]` stages. A lockfile that did not match a row made the guard hold every call and `setup` refuse; neither looks for one any more.
- **`provenance` in `derives.mcp_sources` rows:** nothing read it. Use a TOML comment.

`toolchain` and the rest of an `install_policies` row stay: they name a lockfile to watch behind a running stack when it is not a common lockfile name at the sibling root. A row now adds to the common names; before, one row stopped the root lockfile of that toolchain being watched. Editing them no longer waits for a person's approval.

Deleting the keys does not widen what agents may do, so `sync` applies it without a second approval. A stack started under a row with `build` or `test` counts as changed: run `cockpit down`, then `cockpit up`.

Delete `--mode` from `cockpit test-run` in scripts: `canonical` and `full` ran the same stages, and that is what `test-run` does. `--mode staged` ran them too and only lowered a pass to PARTIAL.

Fixed: a sibling whose `purpose` holds the word live, production, hardware or simulator, such as "Live chat widget", no longer needs `gate = "operator"` to load.
