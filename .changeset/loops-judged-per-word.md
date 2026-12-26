---
"@b00dea/cockpit": patch
---

The guard judges a `for` loop over literal words once per word, so `for d in ../api ../web; do git -C "$d" status; done` runs and
a word that names a secret, a guard file or a protected branch is refused inside the loop too.
