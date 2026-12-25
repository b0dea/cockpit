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
the same checkouts as before.
