---
"@b00dea/cockpit": patch
---

`setup` recognises a declared repository however a checkout was cloned. It refused an `acquire = "auto"` checkout cloned
over SSH where `cockpit.toml` names the HTTPS address, and rewrote the origin of an `acquire = "manual"` one. An HTTPS
origin that names an account, such as `https://someone@github.com/team/api.git`, now also counts for `use` and the Git
comparison `doctor` reports.
