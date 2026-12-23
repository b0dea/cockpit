---
"@b00dea/cockpit": patch
---

The guard answers each call faster, and no longer refuses one because something else is using the checkout
at the same moment.

- It reads its own files and Git's directly instead of starting several Node and Git processes before
  every call. It still asks Git where Git's files do not settle which repository this is.
- `git status` in another terminal, an editor's Git panel or a build writing a temporary file at the top of
  the checkout no longer makes the guard hold a call with "the checkout's Git directory changed" or "root
  or instance identity changed". A replaced guard file, checkout or protected file still does.
