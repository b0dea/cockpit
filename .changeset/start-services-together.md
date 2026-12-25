---
"@b00dea/cockpit": patch
---

`up` starts services that wait for nothing side by side, so their health checks run at the same time. It started each one
only after the one before it was healthy, which made waking a sleeping stack of ten services take about a minute.
