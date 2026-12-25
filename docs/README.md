# Cockpit documentation

Every page for people using cockpit on their own products. New here: read
[Getting started](getting-started.md) chapter 1, which needs one repository and no Docker. To work
on cockpit itself, start with [CONTRIBUTING.md](../CONTRIBUTING.md).

## Learn

- [Tutorial](tutorial.md): run the Compose-first example end to end.
- [Getting started](getting-started.md): one repository first, then more repositories and a Compose
  stack; includes the safety contract for an AI agent setting cockpit up.
- [Concepts](concepts.md): the glossary and the terms diagnostics use.
- [FAQ](faq.md): short answers, including when not to use cockpit.

## Guides

- [Joining a team's cockpit](joining-a-team.md): install and verify a cockpit from a fresh clone.
- [Migrating an existing setup](migrating-an-existing-setup.md): carry a PreToolUse guard and
  a Makefile-driven Compose stack over to cockpit.
- [Environment lifecycle](environment.md): setup, bring-up, health, logs, reset and seeding;
  worktrees, Compose profiles, one-service commands and pruning stacks across the machine.
- [Compose patterns](compose-patterns.md): vendor stubs, TLS and data restore in plain Compose.
- [Give agents a browser](browser.md): a clean browser per checkout, test users, and keeping your own
  sign-ins out of reach.
- [Harness surfaces](harness-surfaces.md): what `sync` writes for each agent tool, and overlays.
- [Extending cockpit](extending.md): supported extension points, what an upgrade replaces and the
  build-beside pattern.
- [Safety and autonomy](safety-and-autonomy.md): what guards allow, deny and cannot evaluate.
- [Work, grading and testing](work-and-grading.md): work orders, grading, test protection,
  decisions and test tiers.
- [Living documents and decision records](docs-check.md): find documents that cite removed paths or
  make targets, and decision records whose numbers, index or statuses disagree.

## Reference

The command list, CLI reference, configuration reference and capability matrix are generated from
the source.

- [Configuration essentials](configuration-essentials.md): the tables a typical `cockpit.toml` sets,
  each linked to its full reference entry.
- [Command list](command-list.md)
- [CLI reference](cli-reference.md)
- [Configuration reference](configuration-reference.md)
- [Capability matrix](capability-matrix.md)
- [Troubleshooting](troubleshooting.md): hand-written remedies followed by the generated table of
  codes with a fixed remedy.

## Examples

Each example is a cockpit you can copy and run; its README gives the exact commands.

- [examples/minimal](../examples/minimal/README.md): one service, one port and one health check in a
  plain `compose.yml`, for a running stack.
- [examples/compose-first](../examples/compose-first/README.md): a cockpit that keeps its own
  `compose.yml`.
- [examples/docs-only](../examples/docs-only/README.md): no environment, for a repository of
  documents or a product not yet built.
- [examples/extended](../examples/extended/README.md): a custom Compose service and product-specific
  checks kept beside cockpit.

## Background

- [Architecture and design](architecture.md): why cockpit is shaped this way, non-goals, and
  extension seams.
- [Release policy](release-policy.md): supported runtimes, deprecation and migration.
