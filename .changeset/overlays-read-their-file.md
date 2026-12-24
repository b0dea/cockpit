---
"@b00dea/cockpit": patch
---

A surface overlay names its files instead of repeating their text. `sync` reads each `path` under `[[surfaces.overlays.sources]]`, relative to `cockpit.toml`, so you review an ordinary Markdown or JSON file and its diff. `check` fails once a file changes, until `sync` publishes it, and a changed file still waits for a person's `npx --no cockpit approve`.

`bytes` is gone, and a `cockpit.toml` that still holds it is refused by name. When each file holds exactly the text its `bytes` held, the next sync needs no approval.

Upgrade: for each overlay source, save the text in `bytes` to the file `path` names below the directory of `cockpit.toml`, delete `bytes`, then run cockpit sync.
