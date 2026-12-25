---
"@b00dea/cockpit": patch
---

A stack whose Compose files read variables from a dotenv file can start. `environment.env_files` lists the files that
`docker compose --env-file` would take:

```toml
[environment]
env_files = ["env/.env.shared", "env/.env.local"]
```

A leased port or a sibling variable still wins over a file. cockpit records the names and a digest, never a value. `down`
works after a file is gone.

A `${VAR}` that nothing sets is now named: `check` and `up` report `COMPOSE_VARIABLE_UNRESOLVED` with the variable and the
Compose file, where `up` used to say only that the plan held unresolved data. A variable in a comment, or written with
`${VAR-default}` or `${VAR:+value}`, no longer counts as unresolved.

When a service fails to start while a Compose profile is active, `up` shows its last log lines again instead of `failure
logs are unavailable`.
