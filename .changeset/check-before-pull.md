---
'@b00dea/cockpit': patch
---

`cockpit pull` can check a fetched commit before a checkout moves to it. Declare a command:

```toml
[pull]
check = { argv = ["bash", "scripts/scan-revision.sh"], timeout_seconds = 60 }
```

It runs after the fetch, for the cockpit and each sibling that would move, with the checkout's path, its current
commit and the fetched commit as arguments. Exit 0 fast-forwards to exactly that commit. Anything else, a timeout
included, leaves that checkout as it was, reports `PULL_CHECK_REFUSED` and makes `pull` exit nonzero, while the other
checkouts still move. Adding, changing or removing the check waits for a person. Without a `[pull]` table, `pull` moves
the same checkouts as before, except that it refuses with `GUARD_CONFIG_WIDENED` when it cannot compare `cockpit.toml`
with the configuration last synced, since the edit may have removed a check.

A failed command's quoted output now leaves out a line that was cut, instead of printing the rest of it: that rest could
be a secret whose field name was cut off.

`environment.seed` takes a program by a path relative to the cockpit, such as `./scripts/seed.sh`, as the check does.
