---
"@b00dea/cockpit": patch
---

A surface overlay names its files instead of repeating their text. `sync` reads each `path` under `[[surfaces.overlays.sources]]` from `cockpit/overlays/` beside `cockpit.toml`, so you review an ordinary Markdown or JSON file and its diff. `check` fails once a file changes, until `sync` publishes it, and a changed file still waits for a person's `npx --no cockpit approve`.

`bytes` and an overlay's `source` are gone: `cockpit.toml` still loads with them, but `sync` refuses until every overlay file exists, and `check` fails until you delete the keys. When each file holds exactly the text its `bytes` held, the next sync needs no approval.

Upgrade: for each overlay source, save the text in `bytes` to `cockpit/overlays/<path>` beside `cockpit.toml`, delete `bytes` and the overlay's `source`, then run cockpit sync.
