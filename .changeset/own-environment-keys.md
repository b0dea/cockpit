---
"@b00dea/cockpit": patch
---

`doctor` and `preflight` no longer fail on a key an environment file holds and its template lacks, such as a token for a
person's own tool. They still fail on a key the file is missing, which `setup` adds.
