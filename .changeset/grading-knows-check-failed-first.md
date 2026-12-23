---
"@b00dea/cockpit": patch
---

The evaluator now knows whether each criterion's check was seen failing before it first passed.
`work check` and `work grade` keep the last such failure as `failedBeforePass` in the order's record,
and the evaluator reads it: a check never seen failing is weaker evidence, because it may pass without
the change. Run `work check` once the tests exist and before the code; `work check --json` reports
`failedBeforePass` for each criterion.
