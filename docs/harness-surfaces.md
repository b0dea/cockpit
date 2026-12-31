# Harness surfaces

What `cockpit sync` writes for each agent tool (Claude Code, Codex CLI and OpenCode), how
product-specific additions enter, and how far each generated feature is confirmed to work.

## Publish and verify

[Surfaces](concepts.md#surface) are published by `sync` and checked by `check`, which reports
[drift](concepts.md#drift) and never repairs output
([Bring the product up](getting-started.md#bring-the-product-up)).

```text
AGENTS.md  CLAUDE.md                 root instructions, one per tool family
.claude/settings.json                Claude Code hook, permissions and deny rules
.claude/skills/  .agents/skills/     cockpit's own skills for Claude Code and Codex
.codex/config.toml  .codex/hooks.json  Codex sandbox and guard hook
.opencode/plugin/  opencode.jsonc    OpenCode guard plugin and permissions (when listed)
.cockpit/guards/bash-guard.sh        the one guard all three tools call
```

The repository action at `.github/actions/cockpit-check/action.yml` runs only `cockpit check`.
Install the exact cockpit version from your lockfile before calling it; the action does not download
cockpit.

## Ownership and extension

Cockpit owns each generated entry as a whole file or a marked region inside a shared file. The
ownership manifest records the expected type, bytes and sources. Its digest catches accidental
changes; it does not prove who wrote a file in the past. Sync removes a stale entry
it generated before ([Check and sync](environment.md#check-and-sync)). A team's existing `.claude/settings.json`,
`.codex/config.toml` or `.codex/hooks.json` is not overwritten:
[adopt it](getting-started.md#adopt-existing-agent-settings).

**Root instructions** are written once, in the region of **AGENTS.md** cockpit owns; Claude's region
contains only `@AGENTS.md`. When a team's **CLAUDE.md** already has that exact import, cockpit
leaves it alone; removing the import makes `check` report drift. Because which file imports which
decides what every agent session loads, review those changes in the diff `sync` leaves.

**Overlays.** Core declarations and `[surfaces].overlays` merge by name;
[Extending cockpit](extending.md) lists every extension point. An overlay names its
[source files](extending.md#write-an-overlay), which `sync` reads from `cockpit/overlays/`. One reusing a core name must
set `replaces` to that name and the recorded SHA-256 of the original, and cannot replace
`permissions` or `mcp`. When a later version changes an original you overrode,
`OVERRIDDEN_CORE_CHANGED` names the overlay and the current digest, and `sync` and `check` refuse
until you review it and update `replaces.sha256`. `sync --dry-run` and `doctor` list active
overrides and changed originals, and `doctor` says so when its preview cannot run. Markdown
frontmatter must use plain `---` delimiters and valid YAML of reasonable size. A rules overlay is
written into the instruction file every harness loads at start, unless its frontmatter says
[what work it is for](extending.md#rules-read-when-needed); then that file only points to it.

**The generator.** A checked-in, SHA-pinned bundle of
[Rulesync](https://github.com/dyoshikawa/rulesync) only spells the output for each harness.
Packaging verifies it against its source and includes its third-party notices, and cockpit checks
its bytes before loading it. Cockpit itself handles declaration merging, restriction policy, MCP
approval, sibling guide copies, capability state, ownership and publication, and accepts a result
only when the files reported match those read back from the isolated output directory.

## Capability states

The [capability matrix](capability-matrix.md) is the one record of each built-in harness's state,
defines the three states (`enforced`, `instructed`, `unavailable`), and dates each
measurement. Those versions say nothing about the version you have installed. Generating a file
never upgrades a state: a feature moves to `enforced` only after a dated run of the real tool.

The shared guard is generated for Claude Code, Codex and OpenCode. The scripts deny, and fail closed, whenever a harness runs them; whether it does was
established by running the real tool. Codex is `enforced` only after a person
[trusts the hook](#trust-the-codex-hook). Claude's own Read, Grep and Glob tools never reach the
hook; generated `Read` deny rules
[keep them off secrets](safety-and-autonomy.md#reading-secrets-and-instances).

### Choose the tools

`[surfaces] tools` lists the agent tools `sync` writes and `check` compares; it defaults to
all three: `claudecode`, `codexcli` and `opencode`. A tool left out gets no files, and doctor and check give no advice about it.

`init` takes the list from `--target`, comma-separated. Without it, `init` proposes those it
finds on `PATH`, or all three when it finds none, as the `surfaces.tools` answer: `--interactive` asks
you to accept or change it, and an answers file can name others. One tool is a complete setup: the
instructions, skills and guard are written for that tool alone. Grading works with one tool too: a
separate, read-only run of the same tool grades, with a warning where cockpit detects that it also did
the work. With several, another listed tool grades first when the work ran in Claude Code or Codex ([How
grading can run](work-and-grading.md#how-grading-can-run)).

To change tools later, edit that line and run `sync`: it writes an added tool's files and deletes the ones it
wrote for a tool no longer listed. Dropping a tool deletes its guard, so that `sync` waits for a person's
`npx --no cockpit approve`.

### Trust the Codex hook

Codex runs the guard from `.codex/hooks.json` only after a person on that machine has trusted it,
and skips an untrusted hook without saying so: every tool call then runs unguarded. In a linked Git
worktree, Codex
[loads project hooks from the original checkout](https://github.com/openai/codex/pull/21969), at
the same checkout-relative directory, so the worktree's own hooks file is neither run nor what
needs trust. That holds only where the shared Git directory is named `.git`: in a bare repository's
worktree, a submodule, a checkout with a separate Git directory and a cockpit root outside Git, Codex
reads the directory's own hooks file, and doctor checks trust there. Outside Git, Codex reads no
parent directory's hooks, so a session started in a subdirectory of the cockpit root runs without
the guard. `cockpit doctor` and `cockpit check` compare the generated hooks with that source first
and report `CODEX_HOOK_SOURCE_MISMATCH` when it is missing or differs: a person reviews and rolls out
the generated hooks in the original checkout through its normal change process, or validates in an
independent clone instead. Cockpit never writes that checkout. Matching definitions are not native
evidence: the generated commands select the guard of the session's own checkout with `pwd -P`, so
start Codex in the cockpit root and measure the guard with a deliberately broken control, a
harmless rejected operation and a successful permitted companion.

Trust is recorded per user in Codex's own configuration (`~/.codex/config.toml`, or `$CODEX_HOME`),
keyed by the hook source's path and a hash of its command, so it is needed once per machine and again
whenever that source changes. An agent cannot give it:

```sh
codex -C <hook source directory>
```

Start the interactive CLI (not `codex exec`) in the hook source directory `CODEX_HOOK_UNTRUSTED`
names, trust the folder if asked, and choose **Trust all and continue** when Codex shows **Hooks
need review**; `/hooks` inside a session does the same per hook. `cockpit doctor` and `cockpit
check` read Codex's configuration without changing it and report `CODEX_HOOK_UNTRUSTED` until the
source is trusted, or when discovery or trust cannot be verified, but only once Codex has run on the
machine (a Codex home exists); before that, no Codex session can skip the hook.

### OpenCode version

OpenCode 2 [changed how a plugin is written](https://opencode.ai/docs/build/plugins/migrate-v1), and the
generated file serves it and later releases of OpenCode 1. `cockpit doctor` and `cockpit check` ask the
`opencode` on `PATH` for its version. They report [`OPENCODE_GUARD_UNSUPPORTED`](troubleshooting.md), with
the versions to use, for one the guard does not support, or when it does not answer. Without OpenCode
installed they say nothing.

In OpenCode 2 the guard refuses the `cd` tool, which exists only with the `machines` flag on: the plugin
is told the project's directory, not the one a session moved to. Name a directory in `workdir` instead.
OpenCode grades work orders only in version 1, whose `--pure` flag the grader needs.

### Session-start drift check

The generated `.claude/settings.json` and `.codex/hooks.json` register a `SessionStart` hook that
runs the installed package's `node_modules/@b00dea/cockpit/bin/cockpit.mjs` entrypoint with `check`
and the configured file's absolute path, then prints the end of its report. Missing configuration
or dependencies produce recovery guidance before the first tool call. It never blocks a session.
Codex runs it only once a person trusts it. OpenCode gets none: its plugins receive
`session.created`, but no run has shown a plugin putting text in the agent's context.

### Recover a missing guard

A missing guard or machine-local guard identity holds guarded tool calls, including a sync or Git
restore attempted through the agent. Recovery happens in a human terminal, outside that session.
The message names the checkout and configured file it checked:

- If the configuration is absent, return to the intended configured checkout/worktree and branch.
  Local hook changes can survive a branch switch, whether the hook file is tracked or ignored.
  When the intended branch has no cockpit, review the active hook source against that branch,
  preserve a backup and the original native guards, and undo only the reviewed cockpit changes.
  A Git restore is appropriate only for a tracked file whose branch version is the intended one;
  preserve unrelated local hook changes. For Codex worktrees, review the
  [hook source](#trust-the-codex-hook), which can differ from the session checkout.
- If the configuration exists but the installed package is absent or incomplete, restore the
  repository's pinned dependencies using its documented package-manager command and lockfile.
  If that branch declares no cockpit dependency, return to the configured branch first. Retry
  afterwards so the hook can name the installed sync command.
- If the configuration and package entrypoint exist, the message prints the direct package command
  with the exact configuration path. Run it in the human terminal and review regenerated files.

Close and reopen the native agent session after restoring hook definitions or changing its
checkout. An open session can keep a cached hook even after the file on disk is restored. Recovery
does not require changing hook trust or removing native guards.

### Run cockpit outside the Codex sandbox

The generated `.codex/config.toml` runs Codex in its `workspace-write` sandbox with the sibling
checkouts as extra writable roots. Inside it Codex keeps `.git`, `.agents` and `.codex` read-only
and blocks cockpit's per-user state root and the Docker socket, so only `cockpit check`,
`cockpit sync --dry-run` and `--help` work there. Measured on 2026-11-02 with Codex 0.166.0's
`codex sandbox` and its built-in workspace profile, which agreed with a Codex session under the
generated configuration: `doctor`, `preflight`, `logs` and `work status` could not read cockpit's
state and `test-run` reported `DEGRADED`, while outside the sandbox they reported the real state and
the gate passed. `sync --dry-run` after a `cockpit.name` rename on a cockpit with Compose files reads
the state root too, so it also stops with `STATE_ROOT_UNAVAILABLE` there. Granting that one directory, or its nearest
existing parent before it exists, lifts the state limit alone: under Codex 0.166.0's `codex sandbox`
with a permissions profile writing only that directory, every state selector and a real write
succeeded while the home directory stayed read-only, and without the grant they refused (measured
2026-11-06). `/bin/ps` stays refused there, and so does the Docker socket.

Run every other cockpit command, and `git commit` in the cockpit, outside the sandbox: from a
terminal, or by approving Codex's request. An agent runs the command first, reads which access the
failure names, and requests only that access through Codex's own approval, with the command and the
reason; existing grants stay. A sandbox refusal does not show that the product failed. A `codex exec`
run cannot ask, so a person runs those commands.

cockpit grants nothing more on purpose. Docker socket access controls the whole machine, which would
defeat the sandbox; the [state root](troubleshooting.md#clear-cockpit-state) differs by host and
user, so no committed path fits every clone.

### Claude Code command rules

Claude Code's default mode runs no shell command without an allow rule, so the generated
`.claude/settings.json` allows, by prefix, the cockpit commands the shipped skills tell an agent to run
and the [guard admits](safety-and-autonomy.md#cockpit-commands-an-agent-can-run), spelled as
`./node_modules/@b00dea/cockpit/bin/cockpit.mjs <command>`, `npx --no cockpit <command>` or
`./node_modules/.bin/cockpit <command>`. A command with no rule makes Claude Code ask first. A command
the policy decides, such as `sync`, has one: the guard hook still runs first, and its deny wins. Claude
Code ignores a project's allow rules until a person has trusted the workspace by starting Claude Code
there once. Measured with Claude Code 2.1.316 on 2026-11-02 beside a command with no rule. The same file
denies `Edit(...)` on the [guard files](safety-and-autonomy.md#guard-files-and-the-agent-tool); deny
rules apply in an untrusted workspace too.

OpenCode allows shell commands unless configured otherwise, and Codex runs them inside its sandbox
without asking, so cockpit writes no command rules for either.

### OpenCode native reads

OpenCode's native `read`, `grep` and `glob` tools never reach a shell, so the generated plugin
restates each as the shell command that reads at least the same paths (`cat`, a recursive `grep`,
`ls`) and asks the guard about that. A refusal names the restated command, so an agent can narrow a
search. The generated `opencode.jsonc` also denies OpenCode's `read` permission for every `.secrets`
directory and each declared instance, which holds even if the plugin does not load, and its `edit`
permission for the [guard files](safety-and-autonomy.md#guard-files-and-the-agent-tool). OpenCode
merges these patterns into a person's own `read` or `edit` patterns, but they replace a single value:
a personal `"edit": "ask"` is lost, while `"edit": { "*": "ask" }` keeps asking for every other path
(OpenCode 1.19.5's resolved configuration, checked with `opencode debug config` on 2026-11-09). It carries the
`$schema` member OpenCode would otherwise insert at every start, which made later checks report
`SURFACE_STATE_CONFLICT`.

### Guard adapters

[One constant per tool](../packages/cockpit/src/surfaces/restrictions.ts) holds how the guard attaches to
it: the file that registers the hook or plugin, the tool names the hook fires on, and the line that makes
the grading agent read-only. Codex has no such line, because its agent roles ignored edit restrictions when
tried. Only a dated run recorded in
[the harness registry](../packages/cockpit/src/surfaces/harness-registry.ts) changes a matrix state. The
guard prompts only where [`ask`](safety-and-autonomy.md#declared-rules) says so: each other call is [allowed or denied](safety-and-autonomy.md#native-adapter-behavior).

## MCP servers and restrictions

Declare servers in a JSON file with an `mcpServers` object, as agent tools read from `.mcp.json`. Name a file the cockpit
repository keeps under `[mcp]`, and one a sibling keeps on that sibling:

```toml
[mcp]
sources = [{ path = "cockpit/mcp.json" }]

[sibling.derives]
mcp_sources = [{ path = ".mcp.json" }]
```

A server that must reach this checkout's stack reads its port as it starts: declare a script of yours that evaluates
[`env stack`](environment.md#give-your-own-scripts-the-stacks-addresses), since a committed address names one stack only.

A harness starts an MCP server outside the guard, so a server stays disabled until a person approves
it. `[mcp.approved]` maps each approved server name to the sha256 of the declaration the person
reviewed, written `sha256:<hex>` so a secret scanner does not take it for a key:
its command, arguments, working directory relative to the cockpit, and environment names. The
declaration lives in a file an agent can edit, so a server whose declaration
changed is no longer approved. A declared server absent from the list, or whose digest differs, is
rendered disabled for every harness (for Claude Code through `disabledMcpjsonServers`, because it
ignores `disabled` in `.mcp.json`), and `sync` and `check` report `MCP_NOT_APPROVED`. A person approves with the one yes at `npx --no cockpit approve`, which shows each server's
name, what it runs, the environment variable names it is given or the headers it sends (their
references, never values), and where it is declared, and writes the entry; nobody types or copies a hash.
An approval whose name no source declares refuses every sync (`MCP_APPROVAL_UNKNOWN`) until the entry is deleted, so a yes never covers a server it did not show. Cockpit rejects conflicting
commands for one server, credential-like arguments, environment values that are not same-name
references, and working directories outside the repository that declares it.

Each harness starts the generated wrapper as `.cockpit/mcp/<id>.sh` relative to the directory the
agent was launched in, so it runs only when the agent was started in the cockpit root. The wrapper
changes to its sibling by a relative path, resolved physically and never through `CDPATH`. It starts
with an empty environment and passes `PATH`, the non-secret variables product test stages receive
(`HOME`, `USER`, `LOGNAME`, `TMPDIR`, `LANG`, `LC_ALL`, `LC_CTYPE`, `TZ`) and the declared
environment names.

For a local server whose helper has its own defaults, declare optional caller overrides by name:

```json
{ "mcpServers": {
  "local-reader": { "command": "bin/local-reader", "optionalEnv": ["LOCAL_PORT", "LOCAL_CONFIG_FILE"] }
} }
```

`optionalEnv` forwards a variable only when it is set, preserving an explicitly empty value.
Required variables remain in `env`, with same-name references such as `"TOKEN": "${TOKEN}"`; a name
cannot be both. The approval digest covers optional names and whether a variable is required. Doctor
reports missing required variables only.

A server whose command runs `cockpit session` answers its harness only once `up` has started the
stack. Codex gives up on a server after 10 seconds by default, so its generated entry for such a
server sets `startup_timeout_sec` to `environment.machine.cold_start_seconds`, plus the two minutes
`up` may wait for a `sleep` or `down` of the stack to end, plus 30 seconds. A command is recognised
through `npx`, `npm exec`, a path, a pinned package version or a shell line. A script that runs
`cockpit session` inside hides the launch, so declare it in `cockpit.toml`:

```toml
[mcp.starts_stack]
logs = true
```

The server must be a declared local one. Without `[environment.machine]`, `up` refuses at once, so
a detected command gets no timeout and a server marked true is refused until the table is
declared. Marking a server widens nothing, so an agent can sync it. `startup_timeout_sec` is
generated, not measured: it is the one Codex 0.170.0 reads for a server's start, and no run has
checked that Codex waits for it. Claude Code's `.mcp.json` documents no per-server start timeout;
its start timeout is an environment variable for every server, which cockpit does not set.

A harness with no applicable MCP server receives no MCP-only output; its instructions, skills and
permissions still publish.

### Restrict a server's tools

Server approval permits a connection; it does not make the server read-only. Declare a positive list
of reviewed tool names, then run `sync`:

```toml
[mcp.allowed_tools]
reports = ["read_record", "search_records"]
```

Each name is exact. Every other tool from that server, including a newly added one, is denied. An
empty list denies all tools; an absent server has no restriction. The server must be declared, and
overlapping native server namespaces are refused.

Widening the list needs a person's yes at `npx --no cockpit approve`, as other increases in agent
authority do, and so does removing a server's list. Adding a restriction or removing tools narrows
access, so an agent can sync it: when the restriction leaves a listed tool with no servers, `sync`
removes that tool's MCP-only file (`.mcp.json`) as long as its bytes are
still what cockpit generated. A hand-edited file is a conflict.

| Tool | Mechanism |
|---|---|
| Codex | `enabled_tools` in its generated server configuration, which does not depend on hook trust. It matches the raw tool name. |
| Claude Code | An authenticated `PreToolUse` guard scoped to the restricted server namespaces. It denies unlisted tools and defers listed tools to Claude Code's existing permission rules; listing a tool grants no native permission. Start Claude Code from the cockpit checkout and trust the workspace so its project hooks load. Claude Code rewrites a dot in a tool name to an underscore and keeps only the first of two tools that collide, so a listed `read_record` also admits a server tool named `read.record`. |
| OpenCode | None: a restricted server is left out, with `MCP_TRANSPORT_UNAVAILABLE`. |

Unrestricted servers do not pass through this guard.

Review what each allowed tool actually does. A name, a token scope or `readOnlyHint` is not an
enforcement boundary. A generic dispatcher such as `execute_tool` can expose writes through its
arguments; listing it permits all of those operations. Cockpit does not filter tool arguments or
proxy server requests. Claude's guard reads only tool metadata from a bounded native JSON envelope
(at most 1 MiB); larger envelopes are refused.

This policy covers MCP **tool calls**, not resources, resource templates or prompts. It restricts
one declared server namespace, not every route to the service. Review every approved process and
route independently.

### Remote servers

A remote (streamable HTTP) server is declared in the same file, in Claude Code's spelling:

```json
{ "mcpServers": {
  "tracker": { "type": "http", "url": "https://mcp.example.test/mcp",
               "headers": { "Authorization": "Bearer ${TRACKER_TOKEN}" } },
  "docs": { "type": "http", "url": "https://docs.example.test/mcp", "headersHelper": "bin/mcp-headers docs" }
} }
```

The URL must use `https`, or `http` only to a loopback host, and may carry no user information,
credential-named query parameter or `${...}` reference. Each header value is exactly `${NAME}`, or
`Bearer ${NAME}` in `Authorization`; a literal is refused, so no credential enters a tracked file.
`headersHelper` is a command and plain arguments, relative to the sibling, that prints a JSON object
of headers when the tool connects; it runs without a shell. SSE servers are refused because Codex
cannot connect to them. The approval digest covers the URL, the header references and the helper's
command, arguments and directory; like a local server's command, the helper script's content is not
in the digest.

| Tool | Header references | Headers helper |
| --- | --- | --- |
| Claude Code | `headers` in `.mcp.json`, expanded from its environment | `headersHelper` |
| Codex | `bearer_token_env_var` and `env_http_headers` in `.codex/config.toml` | `http_headers_helper` |
| OpenCode | `{env:NAME}` in the `headers` of a `remote` server | none: the server is not written |

A tool that cannot carry a server's credential gets nothing for that server, and `sync` and `check`
report `MCP_TRANSPORT_UNAVAILABLE`. Claude Code runs a `headersHelper` from the project `.mcp.json`
only after a person trusts the workspace; until then it connects without those headers.

A header reference resolves from the environment the agent tool was launched in, so a tool started
from a desktop launcher may not see a variable set in a shell profile. A helper reads the credential
when the tool connects instead. It runs through a generated wrapper, `.cockpit/mcp/<id>.headers.sh`,
started from the cockpit root, which changes to the sibling and passes the same inherited variables,
without the header names.

`doctor` checks each approved server without starting it or using the network: a local server's
command and a remote server's helper must resolve (`MCP_COMMAND_UNRESOLVED`), and every environment
name it reads must be set where doctor runs (`MCP_ENVIRONMENT_UNSET`). It names variables, never
values. A relative entry in the `PATH` doctor runs with stops it looking up a bare command, and the
code then names that entry.

## Sibling projection and standing cost

Cockpit reads each sibling's guides (`sibling.guides`, by default **CLAUDE.md** and **AGENTS.md**)
and copies them into its region of the root **AGENTS.md**, after its own instructions. Every tool
reads that file, Claude Code through the `@AGENTS.md` import. Copying is the one route that loaded
in Claude Code, Codex and OpenCode alike ([capability matrix](capability-matrix.md)). Each copy
starts with a heading naming the sibling and a comment recording the guide and the SHA-256 of the
text. A copy leaves out a **CLAUDE.md** line importing the sibling's own **AGENTS.md** when that file
is copied as well. Sync refuses a guide that changes while it is read, resolves outside its root, or contains cockpit's own
instruction region or owner markers.

A copy goes stale when the guide changes: `check` and `preflight` report `GENERATED_ARTIFACT_DRIFT`
naming each `<sibling>/<guide>`, until `sync` copies it, which an agent may run. Commit **AGENTS.md**
with the guide change, so the new text every later agent loads is reviewed in the diff. A Claude Code
`@` import inside a copied guide would resolve from the cockpit root, and no other tool follows one, so
when it names a file the sibling holds, the copy names that file by its plain path from the cockpit root
instead, in backticks, which every agent can read and none imports. Other `@` tokens, such as package
names and handles, are copied as written.

**Which siblings.** Every declared sibling is granted to each listed tool, whatever its `mount`, as the
guard allows work in each: `mount` says how the stack uses a checkout, not where agents may edit. Only
the guides of the siblings mounted by default are copied, because a copy loads into every session; for
the others the root **AGENTS.md** tells an agent to read the guide before editing there.

**Codex grants** are `sandbox_workspace_write.writable_roots` entries under
`sandbox_mode = "workspace-write"`, written relative to `.codex/` (`../../api` for a sibling at
`../api`) so clones do not drift. Cockpit emits no competing permission profile, because Codex
ignores one when these settings are present. This is generated configuration, not a measured claim
that Codex enforces it.

**OpenCode grants.** `external_directory` matches absolute paths only, so the committed pattern is
`{file:.cockpit/local/opencode-grant-<slug>}/**`: OpenCode substitutes the absolute directory `sync`
writes to that machine-local, ignored file, and refuses to start, naming the file, until `sync` has
run on the machine.

**A checkout `cockpit use` serves** from outside the declared one needs a grant that names a path on
one machine. Measured on 2026-11-04 unless noted, each run writing into the granted directory and an ungranted
control beside it:

- Claude Code 2.1.319, `claude -p --permission-mode acceptEdits` (measured 2026-11-06): a directory
  listed in `.claude/settings.local.json` `permissions.additionalDirectories` was written and the
  control refused, trusted or not. In a trusted workspace the committed list combines with it; in an
  untrusted one Claude Code ignores the committed list. A string-valued list in either file grants
  nothing from that file, with no report, while the other file's list still holds.
- OpenCode 1.19.5, `opencode run`: the grant file holding the worktree path allowed the write, the
  control was denied, and a pattern naming a missing grant file stopped OpenCode at start, naming
  the file.
- Codex 0.166.0, `codex exec`: Codex reads no machine-local project file. `--add-dir <dir>` at start
  made the worktree writable, and without it the same write was refused, so `use` writes nothing for
  Codex and prints that flag.

**Guide cap.** `[cockpit].guide_cap` applies to always-loaded guidance, copied guides included;
going over makes `sync`, `check` and `preflight` report `GUIDE_CAP_EXCEEDED`. The same code reports
cockpit's region of **AGENTS.md** passing 32768 bytes, because Codex silently drops the rest of a
longer project **AGENTS.md**. Cockpit reports the line cost per harness only with a dated test of
how it loads guidance; without one the cost is `unavailable`, not zero. When a harness loads every
rule regardless of scope, scoped text still counts toward the total.

## Skills

`sync` installs the `cockpit-*` skills for the tools `[surfaces] tools` lists. They call cockpit's
own commands, so an agent drives the stack, the tests and the grading the same way in each tool.

| Skill | The agent uses it to |
|---|---|
| `cockpit-fix` | Fix a named bug or failing test: reproduce it with the declared test gate, fix it, prove it with the same gate. Most changes need nothing more. |
| `cockpit-work` | Run a work order: write it, accept it, work inside its scope, record its decisions, check and grade it. |
| `cockpit-explain` | Say what the cockpit does, why it refused something and what to run next, changing nothing. |
| `cockpit-setup` | Add a repository, upgrade, diagnose, clear a stale or orphaned stack, or make a repository's guides reach every tool. |
| `adopt-cockpit` | Set cockpit up in a repository that has none yet. Install it on its own with `npx skills add b0dea/cockpit --skill adopt-cockpit`. |

A skill you add through a `skills` overlay needs only a `name` matching its directory and a
`description` saying when to use it; it may carry any files of its own. The renderer refuses
duplicate names and skill sets over the always-loaded size limit.

What each tool actually loads and enforces is in the [capability matrix](capability-matrix.md),
with the tool version and date of each measurement. The cockpit maintainers measure it by driving
each tool beside a deliberately broken control; nothing on your machine needs to run.

## Upgrade cockpit

1. Queue the release, as an agent or a person. This resolves the version, installs nothing and prints one
   line for the person (`UPGRADE_PERSON_REQUIRED`):

   ```sh
   ./node_modules/@b00dea/cockpit/bin/cockpit.mjs upgrade --config cockpit.toml            # latest published release
   ./node_modules/@b00dea/cockpit/bin/cockpit.mjs upgrade 1.4.0 --config cockpit.toml      # a named, newer version
   ./node_modules/@b00dea/cockpit/bin/cockpit.mjs upgrade --config cockpit.toml --dry-run  # resolve the target, print the commands, queue nothing
   ./node_modules/@b00dea/cockpit/bin/cockpit.mjs upgrade --config cockpit.toml --commit   # also commit exactly the files it changed
   ```

2. A person runs the printed line, once, in a terminal outside the agent, and answers `y`. It is
   `npx --no cockpit approve` in the cockpit root, after the branch to start when one is needed; in a
   linked worktree it names the cockpit the worktree's guard is bound to. That yes installs the release
   and syncs.
3. Follow the `next:` lines it ends with.

`cockpit.toml` needs no edit before the upgrade. Keys the new release removed are ignored: `sync` warns
once, naming each (`CONFIG_KEYS_REMOVED`), and `check` fails until you delete them. An edit already
waiting in `cockpit.toml` is part of the same yes: the screen shows what it widens, and approve applies
it before the install. Where the running version cannot show it, as in a linked worktree that pins another
version than its main checkout runs, the new version's sync asks about it after the install.

`upgrade` refuses a version older than the installed one. On the person's yes, approve detects the
package manager from the one lockfile at the cockpit root, installs the exact version as a dev
dependency, then runs the new package's `sync` in a new process so the new version renders. That sync
binds the guard to the cockpit just installed, in a linked worktree too, so no further sync or
`--bind-worktree` follows the upgrade. Sync's output and exit code pass through, and it removes stale
generated files. The run ends by printing the `Upgrade:`
lines from the installed `CHANGELOG.md` between the two versions (each names a step `sync` does not
do), or the npm page when there is no changelog, and the next steps, one `next:` line each, in order:
start a branch first when the tree was dirty, HEAD is detached, or it is the default branch or one
in `[guards] protected_branches` (`git switch -c cockpit-<version> origin/<default>`, best before the upgrade; a new branch with no
upstream yet is fine); commit exactly the
files the upgrade changed, named by path; then run `check` and `doctor`, as one line joined with `&&`.
Every recovery that hands a person several commands prints them as one line like this, since a pasted block
of lines trips terminal paste guards and keeps running after a line fails.

`--commit` stages exactly those files by path and commits them as `chore: upgrade cockpit to
<version>`, with the repository's own hooks. It refuses before installing while anything else is
staged (`UPGRADE_COMMIT_REFUSED`), and commits nothing when a file the upgrade changed already held
edits (`UPGRADE_COMMIT_FAILED`), naming it for review.

Some machines wrap npm with a supply-chain filter that enforces a minimum package age and answers the
latest lookup with an older version. `upgrade` then refuses with `UPGRADE_LATEST_FILTERED` (exit 2)
instead of calling the install current, names the registry's real latest when it can read it, and
asks you to name that version.

The person's screen names both versions and the install command. On `y`, approve installs with
`SAFE_CHAIN_MINIMUM_PACKAGE_AGE_EXCLUSIONS=@b00dea/cockpit` set for that install alone, so
Safe Chain's minimum package age check skips cockpit and
nothing else; the sync after it, the agent and every later command run without it. Safe Chain's
shell functions run `npx` inside their own process, whose proxy filters every fetch and reads the
exemption only from that process's environment, so the install's own variable never reaches it. When
`safe-chain` is on the search path, the agent's output names the exemption on the person's approve
command, and an install the filter refused says so, keeps the step and gives the line to rerun. After a
successful approve, Safe Chain's wrapper prints its own "Some package versions were suppressed"
summary, about other versions its age check hid; approve's output says in advance that it is not a
failure. The package manager can re-resolve other lockfile entries while it installs cockpit, so
review the lockfile diff before committing and check it with the package manager's frozen-lockfile
install. An agent's
`upgrade --commit` records the commit too: the person's yes installs and syncs, and a second yes on
the exact list of changed files commits them, since anything that wrote during the install would
ride along. The guard admits an agent's `upgrade` while an unsynced widening waits, since that run only
records the step. Until
`sync` finishes, the guard holds every guarded agent tool call, because it trusts only the cockpit
it was generated for. A second Node install does not hold calls, since the hook
runs Node by the path sync found on the search path, but a change to that Node file does, a Node
upgrade included, until a person runs sync. A built-in that one of your overlays replaces and the
release changed is reported as `OVERRIDDEN_CORE_CHANGED`. Then follow the `next:` lines.

Dependabot and Renovate can bump the pin on their own; the `cockpit-check` action then reports drift
until someone runs `./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config cockpit.toml` and commits the result.

By hand: `npm install --save-dev --save-exact @b00dea/cockpit@<version>` (`npm update` does not move
an exact pin), read `./node_modules/@b00dea/cockpit/CHANGELOG.md`, preview with
`./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config cockpit.toml --dry-run`, then run `sync` in a terminal.
