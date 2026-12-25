---
"@b00dea/cockpit": patch
---

A Compose service can bind-mount the cockpit's own files, such as a stub's sources, a proxy configuration or an entrypoint
script. List them:

```toml
[environment]
mounted_paths = ["stubs", "proxy/Caddyfile"]
```

Before, the choices were `generated_host_paths`, which `reset` deletes, or a sibling row for the cockpit itself, which in a
linked worktree names another checkout. A listed path may be bound by any service, whole or in part, and need not be; one
that leads out of the cockpit through a symbolic link is refused.
