---
"@b00dea/cockpit": patch
---

The guard now judges the local command `ssh`, `scp` and `sftp` run from `-o ProxyCommand=…` or `-o LocalCommand=…` as it judges `sh -c` text, so `scp` and `sftp` no longer run such a command unjudged; one holding an ssh `%` token, a `-F` configuration file, or an `-o` value built from an expansion is left to the agent tool's own permissions.
