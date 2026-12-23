---
"@b00dea/cockpit": patch
---

The evaluator now grades a criterion unmet when the change makes its check pass without building the
behaviour: code that recognises a test's inputs, returns the values it expects or branches on a test
run. The work and fix procedures tell the working agent the same, and the work page says test
protection cannot see this, so `checks` grading does not catch it.
