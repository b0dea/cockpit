---
"@b00dea/cockpit": patch
---

Work orders are smaller: a contract, a check, a grade and a close. Order records written by earlier
releases still read as they are.

- **Grading has three modes: `independent`, `checks` and `off`.** `subagent` and `self` are gone, with
  `work grade --from-subagent`, `--verdict` and `--note`. If `cockpit.toml` names either, choose one of the
  three; `independent` still works with one agent tool, as a separate run of it. An order already closed
  under a removed mode stays closed as its record says. One still open is graded again before it closes as done.
- **Delete these from `[work]`:** `attempt_cap`, `wip_cap`, `verification_timeout_seconds`,
  `evaluator_timeout_seconds` and `evaluators`. An order may be graded unmet 8 times, 3 accepted orders may
  be open at once, a criterion's check command may run for 30 minutes and a grading run for 15. The tools
  `[surfaces] tools` lists grade, one other than the tool doing the work first; `--evaluator <tool>` picks one.
- **`work retry` is gone.** The 8 attempts are what an order could reach with it.
- **`work recover` is gone.** The next `work` command takes over the lock a crashed one left, once its
  holder is shown gone from this machine. When that cannot be checked, the refusal names the file to remove.
- **A decision takes one command:** `work decide --work-order <id> --text "<title>" --record`, or
  `--record-file <path>` to cite a record that exists. `work note --decision`, and `work decide` with
  `--decision`, `--none` or `--reason`, are gone; a decision that does not last is a plain note.
- **A question is a plain `work note`.** `work note --ask` and `work answer` are gone, and a question no
  longer blocks an order.
