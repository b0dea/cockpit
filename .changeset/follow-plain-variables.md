---
"@b00dea/cockpit": patch
---

The guard refuses fewer everyday commands, and sees through more disguised ones.

- It follows a plain variable for the whole call, so `S=build; npm test > $S/log.txt` and `W=app; cd "$W" && ls` are judged
  by the path they name. Before, such a call was unread shell, and a word elsewhere in it could refuse it. A secret spelled
  in two parts, such as `F=app/.e; xxd "${F}nv"`, is now refused.
- `export GH_TOKEN=$(gh auth token)` runs where only `gh` uses the variable. Naming it again in the call is refused.
- Downloaded text can feed a program the command holds: an `awk` or `python3 -c` program written out, or a script by path.
- A refused `git add 'src/[id]/page.tsx'` names the spelling that works, `':(literal)src/[id]/page.tsx'`.

Two rules in `[guards.rules]` open what was fixed. `unproven` covers commands refused only because the guard could not tell
their effect, such as merging a branch the same call fetched. `agent-settings` covers agent tool settings and hooks in a
sibling repository. Both stay `deny` until a person sets them. The cockpit's own settings and the guard stay refused.
