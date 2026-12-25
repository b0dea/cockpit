---
"@b00dea/cockpit": patch
---

`test-run` now says which code it tested: `result.tested` lists the commit and the number of uncommitted files of the
cockpit's repository and of every sibling. A gate that needs the stack also warns with `STACK_INPUTS_CHANGED` when a
served checkout, a lockfile or a declared rebuild input changed since the stack came up, as `doctor` already did. No
verdict changes.
