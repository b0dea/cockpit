---
"@b00dea/cockpit": patch
---

`up` accepts a job: a service that runs once and exits, such as a migration or a bucket setup. Before, any container
that exited failed the start, even with status 0, so a stack with an init job could not come up at all.

A job is a service another one waits for with `depends_on: { <job>: { condition: service_completed_successfully } }`.
`up` waits for it to finish and counts exit status 0 as ready; any other status refuses with its last log lines.
`preflight`, `doctor` and a later `up` accept the finished job, `restart --service <job>` runs it again, and `check` no
longer asks for a healthcheck on one. A service that exits while nothing waits for it to finish is still refused, and the
refusal now says how to declare a job.
