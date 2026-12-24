# Extended cockpit

For a team that keeps its own tooling beside cockpit: a custom `compose.yml` service, a `Makefile`
and `scripts/verify.mjs` stay team-owned, while cockpit publishes the shared agent surfaces, an
overlay skill and a pre-write hook, whose text is in `cockpit/overlays/`. The guard allows the exact
local verification target and denies commands aimed at a shared environment, and repeated `sync`
leaves the team's files alone.
[Install cockpit as an exact project-local dependency](../../docs/getting-started.md#install-cockpit)
before running the example.

```sh executable
./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config cockpit.toml --json
make verify
./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config cockpit.toml --json
```
