---
"@b00dea/cockpit": patch
---

A product's own scripts can find this checkout's stack and siblings.

- `cockpit env stack` prints the leased ports, the local URLs and each sibling's checkout as lines a shell evaluates, in
  about half a second and without starting or holding the stack. It exits 2 where this checkout holds no stack, so a
  script cannot fall back to the base ports and reach another checkout's.
- `cockpit env siblings` prints only the checkouts, for a script that needs no stack.
- `session`, the seed and every `test-run` stage also get each `[[sibling]] var`, naming the checkout `cockpit use` serves.
  Before, a script had to guess it and could read the main checkout's code.
- A `[[sibling]] var` may no longer be a name that steers Git, the home directory or cockpit itself, such as `GIT_DIR`.
  `sibling add` picks another name for a repository called `git`.
