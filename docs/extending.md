# Extending cockpit

Which declaration to use for each need, and how to keep your own build logic beside cockpit. Cockpit
is not a plugin host: an extension stays ordinary version-controlled product code, and cockpit
manages only the generated files in its ownership manifest.

## Choose the seam

| Need | Declare | How |
| --- | --- | --- |
| Product instructions, skills, agents or hooks | `[[surfaces.overlays]]` | Give the overlay a stable name and feature, and put its text in the file they name (below). Use `replaces` only for an intentional core replacement. |
| Existing Compose stack | `[environment].compose_files` | Declare its paths and port variables; cockpit writes only its label override. |
| Starting Compose file | `cockpit init --scaffold-compose` | Run it once; the written `compose.yml` is yours. |
| Service health | a Compose `healthcheck` | Give every service one except a [job](environment.md#jobs-that-run-once); `check` warns on one without. |
| Demo data | `environment.seed` with `resettable_volumes` | Point it at the product's own seed or restore command, written to be rerun. |
| A look at fetched commits before a checkout holds them | `[pull].check` | Name a script that reads the commit as Git objects and exits nonzero to refuse it ([Check fetched commits](environment.md#check-fetched-commits-before-they-land)). |
| Vendor stubs, TLS | services in your Compose file, and `environment.mounted_paths` for files they bind-mount | Follow [Compose patterns](compose-patterns.md). |
| External tool server | `[mcp] sources` and `sibling[].derives.mcp_sources` | Point the cockpit or a sibling at its MCP declaration file (a JSON `mcpServers` object) and a person approves the server at `npx --no cockpit approve`; keep credentials outside tracked files. |
| Extra guard policy | `[[guards.deny]]`, `[[guards.ask]]` | Match a command by its program and words, state the reason and name a safe fix when a known alternative exists. `ask` has a person decide instead of refusing. |
| Your own automation | files beside `cockpit.toml` | Put scripts and task-runner files outside generated paths, then refer to them from declarations and overlays. |

## Write an overlay

Keep each text in its own file under `cockpit/overlays/` beside `cockpit.toml`, and declare its name and
feature. This one is `cockpit/overlays/skills/verify-workflow/SKILL.md`:

```toml
[[surfaces.overlays]]
name = "verify-workflow"
feature = "skills"
```

The feature and name set the path: `rules/<name>.md`, `subagents/<name>.md`, `skills/<name>/SKILL.md` or
`hooks.jsonc`. Each is a regular UTF-8 file of at most 64 KiB, not a link. When a skill has more files
beside its `SKILL.md`, list every one, `SKILL.md` included:

```toml
sources = [
  { path = "skills/verify-workflow/SKILL.md" },
  { path = "skills/verify-workflow/references/steps.md" },
]
```

`sync` reads the files and `check` fails once one changes, until `sync` publishes the new text. That
sync waits for a person's yes, as a widening edit of `cockpit.toml` does. To let agents publish changed
rules, skills and agents themselves, set [`agent-instructions`](safety-and-autonomy.md#rule-overrides) to `allow`.

### Rules read when needed

Text in **AGENTS.md** costs every session, and Codex drops what passes 32 KiB. Give a rule that only
some work needs a scope in its frontmatter, as files, in words or both:

```markdown
---
paths: ["db/**"]
when: running a migration
---

Keep migrations additive.
```

**AGENTS.md** then holds one line, telling agents to read the file before editing `db/**` or running a
migration, and `sync` publishes the text under `.cockpit/rules/`. `paths` is the key Claude Code uses in
`.claude/rules`, so those files move over as they are.

## Build beside cockpit

Keep the product's `Makefile`, task runner or scripts your own, so people and CI can run them
without cockpit:

1. Expose a narrow target, such as `make verify`.
2. Add a skill overlay with a `name` and a `description` that tells agents when to use it. Put the
   procedure in its own file beside it, so agents load it only when needed.
3. Add an exact guard allow for the target, with a reason.

The [extended example](../examples/extended/README.md) shows this pattern.

Generated ownership is the upgrade boundary. A later `sync` may replace files cockpit generated, but
never adopts or overwrites the files beside them. Preview `cockpit sync --dry-run` after changing
the installed version.

Give generated outputs portable relative names. Avoid reserved device names, stream syntax, trailing
dots or spaces, and directory names that differ only by case or Unicode normalization, and keep
every path component within 255 UTF-16 code units and 255 UTF-8 bytes.
