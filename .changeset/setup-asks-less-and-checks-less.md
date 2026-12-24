---
"@b00dea/cockpit": patch
---

Setup is smaller: commands and settings nobody used are gone, and a changed `init` answer simply counts.

Delete each of these from `cockpit.toml`; until then every command that reads it refuses with one message that names them all:

- **`cases` under `[guards]`:** only `guard prove` read it.
- **`decisions_index` under `[docs]`:** `work decide --record` no longer appends to an index, and `docs check` no longer compares one with the records. Link a new record from your index yourself. The codes `DECISION_UNINDEXED` and `DECISION_INDEX_ENTRY_MISSING` are gone.
- **`spec` and `route` in a testing stage's `select`:** use `file` or `test`. `test-run --select` and a work order's `check` take only those two kinds.

Deleting the keys does not widen what agents may do, so `sync` applies it without a second approval.

Delete these commands from scripts:

- **`cockpit guard prove`:** `cockpit check` still reports a changed guard file. Reports under `.cockpit/local/guard-prove/` can be deleted.
- **`cockpit adopt --import-guard`:** declare what your older hook refused as `[[guards.deny]]` entries. Settings kept under `cockpit/adopted/` work as before.
- **`cockpit init --reset-answer` and `--accept-reset`:** change the value in the answers file and rerun `init --answers <file>`. Until `cockpit.toml` is written, the file's value replaces the recorded one, and the answers after it are taken from the file again. After that, change the value in `cockpit.toml` itself.

In an `init` answers file, `"derived"` is the only mark `[provenance]` takes. Delete `"human"` and `"agent-default"` marks. `cockpit.toml` no longer gets a `# Not stated by a person` comment: review the answers in its diff.

An `init` that an older version started and did not finish cannot be resumed by this one. Finish it before upgrading.

Upgrade: delete `cases` under `[guards]`, `decisions_index` under `[docs]`, and `spec` and `route` under `select` in `[testing]` stages from `cockpit.toml`, then run `cockpit sync`.
