---
"@b00dea/cockpit": patch
---

More existing Compose stacks start without being rearranged.

- `mount = "optional"` on a `[[sibling]]` lets any service bind-mount the checkout and requires none to. `profile:<name>`
  names one profile, so a checkout shared by an app, its worker and its admin site, each under its own profile, was
  refused in two of them.
- A job no other service waits for, such as one that creates a bucket, is declared with the label
  `dev.b0dea.cockpit.job: "true"`. Before, `up` refused it after it had finished successfully, unless some service was made to wait for it.
- `check` no longer reports `${IMAGE:-name@sha256:...}` as unpinned, and the image it suggests for a tagged default is one
  you can copy.
- Changing a sibling's `mount` no longer waits for a person: agents may edit every declared sibling whatever its mount. A
  sibling with `gate = "operator"` still does.
