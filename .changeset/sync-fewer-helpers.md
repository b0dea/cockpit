---
'@b00dea/cockpit': patch
---

sync and check start fewer helper processes. Reads that happen at the same point now share one process, even when they span the checkout, its siblings and cockpit's own package, so a sync that changes nothing and a check each start about half as many as before and finish faster. A shared read that fails without naming the file it failed on is refused as `GENERATED_READ_FAILED`, rather than blamed on whichever file the batch read first.
