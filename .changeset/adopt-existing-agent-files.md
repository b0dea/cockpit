---
"@b00dea/cockpit": patch
---

Adopting a repository that already has agent files takes fewer rounds.

- The first `sync` names every file and every link in its way in one refusal, each with what to do about it, instead of one
  per run.
- `init` lists the skills and subagents a team already has, and an `opencode.json` that needs renaming, before it writes
  anything.
- An `opencode.jsonc` that sets `$schema` no longer stops `sync`. One that sets `permission`, `mcp` or `instructions`, or
  holds comments, is refused with the keys named and where their content belongs.
- A `[[surfaces.overlays]]` entry may leave out `sources` when its text is the one file its feature and name place, such as
  `rules/<name>.md` or `skills/<name>/SKILL.md`.
