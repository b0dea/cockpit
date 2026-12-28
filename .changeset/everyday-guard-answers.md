---
"@b00dea/cockpit": patch
---

The guard stops refusing everyday commands that read no secret and lose no work.

- An SSH key named only as the identity `ssh`, `scp` or `sftp` signs in with follows a new rule, `ssh-keys`, left to the agent tool's own permissions by default; a person sets it to `allow` or `deny` under `[guards.rules]`. Reading, copying or printing the key stays refused.
- A lone `//`, a comment or jq's alternative operator, is no longer read as the root directory in shell text the guard does not parse.
- A command `ssh` runs on another machine is no longer judged as if its paths were on this one.
- Every linked worktree of a sibling is a root, as the documentation says, not only the checkout `cockpit use` recorded, and the sibling's instances and secret paths are protected there too.
- `rg` without `--hidden` is not refused for a secret inside a repository nested in a hidden directory, such as an agent's own worktree.
- A merged branch can be deleted in the call that removes its worktree.
- `git add 'src/app/[id]/page.tsx'` works after another command in the call: the guard judges each path the brackets can match. `git add -f` with a pattern stays refused.
- `docker manifest inspect`, a folder outside the roots named beside shell the guard does not read, a quoted `sed` script, `scp` of several files to another machine, and `.env.test.example` and its like are answered for what they are.
- A folder name such as `[[...slug]]` no longer fails the call with `SyntaxError`.
