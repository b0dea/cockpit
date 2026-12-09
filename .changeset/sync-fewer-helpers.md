---
'@b00dea/cockpit': patch
---

sync and check start fewer helper processes. Reads that happen at the same point now share one process, even when they span the checkout, its siblings and cockpit's own package, so a sync that changes nothing and a check each start about half as many as before and finish faster.
