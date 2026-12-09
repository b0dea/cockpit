---
'@b00dea/cockpit': patch
---

`cockpit upgrade` now leaves the install as it found it when the package manager fails: `package.json` and the lockfile are written back and the previous cockpit is reinstalled from them, so the next run still starts. A 404 for the new release now says npm has not served it yet and to retry in a few minutes.
