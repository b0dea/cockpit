---
"@b00dea/cockpit": patch
---

cockpit sets up Claude Code, Codex and OpenCode, and three little-used commands and flags are gone.

- Cursor and Grok Build are no longer set up: neither ever had a guard, and nobody had confirmed they load
  the files. Delete `cursor` and `grokcli` from `[surfaces] tools`; `cockpit.toml` is refused until you do.
  The next `sync` deletes the files cockpit wrote for them.
- `tool add` and `tool remove` are gone. Edit the `[surfaces] tools` list and run `sync`, which writes an
  added tool's files and deletes a removed tool's. Dropping a tool still waits for `approve`.
- The sibling instruction pointer is gone. Delete `instruction_pointer` from every `[[sibling]]`, and drop
  `--instruction-pointer` from `sibling add` and `--write-instruction-pointers` from `setup`. `sync` still
  copies sibling guides into the root `AGENTS.md`, and `setup --write-instruction-files` still makes a
  sibling's own guide load in every tool. If `setup` wrote a block between
  `<!-- cockpit:instruction-pointer:start -->` and `<!-- cockpit:instruction-pointer:end -->` in a
  sibling's `AGENTS.md`, delete it by hand.

The Codex hook is unchanged, so Codex does not ask you to trust it again.
