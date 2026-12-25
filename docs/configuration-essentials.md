# Configuration essentials

The tables a typical `cockpit.toml` sets, each with a minimal snippet and a link to its entry in the generated
[configuration reference](configuration-reference.md). Optional areas are listed at the end.

## `[cockpit]`

The cockpit's name, which scopes its Compose projects, state and generated files
([Rename a cockpit](getting-started.md#rename-a-cockpit)), and where the product's repositories live.
`siblings_root` is relative to the cockpit directory and defaults to `..`. Full entry: [`[cockpit]`](configuration-reference.md#cockpit).

```toml
[cockpit]
name = "shop"
siblings_root = ".."
```

## `[[sibling]]`

One table per product repository. `mount` says how the stack uses the checkout: `always`
bind-mounts it, `profile:<name>` mounts it only while that Compose profile is active
([Compose profiles](environment.md#compose-profiles)), `optional` lets any service mount it, and `none`
leaves it read but never mounted.
`acquire` says how it reaches disk: `auto` clones `remote` during `setup`, `manual` expects a
person to clone it, and `none` never clones it, so it must already be there. The two are
[independent](architecture.md#two-axes-mount-and-acquire). `var` carries the checkout's path, and
`toolchain` is needed only for a [lockfile row](#environmentinstall_policies). `protected_branches`
is for a repository whose branches need another answer than the rest
([Protected branches](safety-and-autonomy.md#protected-branches)). `cockpit sibling add`
writes these tables for you. Full entries: [`[[sibling]]`](configuration-reference.md#sibling) and
[`[[sibling.environment_files]]`](configuration-reference.md#siblingenvironment_files).

```toml
[[sibling]]
slug = "api"
dir = "api"
mount = "always"
acquire = "auto"
remote = "git@example.com:team/api.git"
var = "API_DIR"
purpose = "HTTP API for orders"
protected_branches = ["main", "release"]   # optional: replaces the [guards] list in this repository

[[sibling.environment_files]]
template = ".env.example"   # tracked in the sibling
instance = ".env"           # created from it by setup
```

A template can ask `setup` for
[random values](environment.md#create-environment-files-from-templates), such as `SESSION_KEY={generate:hex:32}`.

## `[ports]`

The base host port of every published port, by variable name. Each parallel stack publishes the
bases plus a multiple of `step`, as
[Local URLs and port families](environment.md#local-urls-and-port-families) explains. An empty
`[ports.bases]` table records that nothing is published. Full entry:
[`[ports]`](configuration-reference.md#ports).

```toml
[ports.bases]
API_HOST_PORT = 4100
```

## `[environment.machine]`: the machine floor

The least the container runtime must offer. Runtime commands refuse to start on a machine below the
floor. Full entry: [`[environment.machine]`](configuration-reference.md#environmentmachine).

```toml
[environment.machine]
runtime_memory_mb = 512
runtime_cpus = 1
free_disk_mb = 1024
cold_start_seconds = 60
```

## The stack: `compose_files`

A product that runs as a stack lists its Compose files under `[environment]`, and cockpit runs them
as written ([Compose-first stacks](environment.md#compose-first-stacks)). A small app with no
Compose file gets a starting one from `cockpit init --scaffold-compose`
([Scaffold a Compose file](environment.md#scaffold-a-compose-file)). `resettable_volumes` names the
Compose volumes `reset` may delete, and `seed` the command `up` runs to fill them
([Demo data, test users and roles](environment.md#demo-data-test-users-and-roles)). `prepare` is the command
`setup` runs to write what a template cannot hold ([the script](environment.md#write-what-a-template-cannot-hold)). `profiles`
names the Compose profiles every `up` activates; `up --profile <name>` adds one for a run
([Compose profiles](environment.md#compose-profiles)). Full entry:
[`[environment]`](configuration-reference.md#environment).

```toml
[environment]
compose_files = ["compose.yml"]
profiles = ["workers"]
resettable_volumes = ["postgres-data"]
seed = { argv = ["npm", "run", "db:seed"], timeout_seconds = 300 }
```

## `[[environment.install_policies]]`

A lockfile `doctor` and `preflight` watch behind a running stack
([When a sibling changes](environment.md#when-a-sibling-changes-under-a-running-stack)), for each
sibling with the same `toolchain`. A sibling without a row has the common lockfile names at its root
watched, so only a lockfile elsewhere needs one. Full entry: the
[`install_policies` shape](configuration-reference.md#environmentinstall_policies).

```toml
[[environment.install_policies]]
toolchain = "node"
lockfile = "web/package-lock.json"
```

## `[testing]`

The product's test commands as stages, grouped into a targeted gate agents run while iterating and
a full gate they run before handing back shared changes. A stage command is an argument list run
without a shell; [Choose the proving test tier](work-and-grading.md#choose-the-proving-test-tier)
explains the tiers. Full entries: [`[testing]`](configuration-reference.md#testing),
[`[[testing.stages]]`](configuration-reference.md#testingstages) and
[`[[testing.gates]]`](configuration-reference.md#testinggates).

```toml
[testing]
stages = [
  { id = "changed", command = ["npx", "vitest", "run", "--changed", "origin/main"], requires_stack = false },
  { id = "all", command = ["npx", "vitest", "run"], requires_stack = false },
]
gates = [
  { id = "changed", tier = "targeted", stages = ["changed"], changes = "Isolated behaviour" },
  { id = "all", tier = "full", stages = ["all"], changes = "Shared or cross-project behaviour" },
]
```

## `[guards]`

The database and live vendor API hosts of every non-local environment; the guard denies agent
commands that reach them ([Safety and autonomy](safety-and-autonomy.md)). Empty lists record that
none exists. Full entry: [`[guards]`](configuration-reference.md#guards).

```toml
[guards]
hosted_db_hosts = ["db.prod.example.com"]
vendor_endpoint_hosts = ["api.payments.example.com"]
```

## Everything else

The reference also lists the [defaults](configuration-reference.md#defaults) and the
[checks beyond the schema](configuration-reference.md#checks-beyond-the-schema).

| Area | Tables | Guide |
|---|---|---|
| Vendor stubs, TLS, restores | your Compose files | [Compose patterns](compose-patterns.md) |
| Work orders | [`[work]`](configuration-reference.md#work) | [Work, grading and testing](work-and-grading.md) |
| Who decides | no table: one fixed rule | [Who decides](safety-and-autonomy.md#who-decides) |
| Guard rules | [`[guards]`](configuration-reference.md#guards): `deny`, `rules`, `write_paths`, `secret_paths` | [Safety and autonomy](safety-and-autonomy.md) |
| MCP approvals and tool restrictions | [`[mcp]`](configuration-reference.md#mcp) | [MCP servers and restrictions](harness-surfaces.md#mcp-servers-and-restrictions) |
| Surface overlays | [`[[surfaces.overlays]]`](configuration-reference.md#surfacesoverlays) | [Ownership and extension](harness-surfaces.md#ownership-and-extension) |
| A check of fetched commits before `pull` moves a checkout | [`[pull]`](configuration-reference.md#pull) | [Check fetched commits before they land](environment.md#check-fetched-commits-before-they-land) |
| Living documents and decision records | [`[docs]`](configuration-reference.md#docs) | [Check living documents and decision records](docs-check.md) |
