---
"@b00dea/cockpit": patch
---

With `outside-write = "allow"`, the guard stages files in another repository after any earlier step of the call, judging each file Git lists and each name given. `R=../other; cd $R && git add notes.md` was refused where `cd ../other && git add notes.md` was not.
