# Environment lifecycle

The reference for cockpit's environment commands: what each does, what it refuses, and how to
recover. For the order to run them in, follow
[Bring the product up](getting-started.md#bring-the-product-up); every flag is in the
[CLI reference](cli-reference.md).

Add `--json` to get the result and any diagnostics as one JSON document on stdout; otherwise the
result is text and diagnostics go to stderr, except that `doctor` lists its findings under its
report on stdout. Every refusal exits nonzero with a named diagnostic code, and unknown flags are
refused.

## Input limits

cockpit checks the size of configuration files before parsing them, against
the limit in [`config/load.ts`](../packages/cockpit/src/config/load.ts). A file that cannot be read,
is not a regular file, is too large, or changes while cockpit reads it is refused. Make the file
smaller; raising an output or subprocess limit does not change this one.

## Environment modes

`[environment]` is optional. What it declares decides which commands have anything to run.

| Declares | Mode | `sync` and `check` | Runtime commands |
|---|---|---|---|
| no `compose_files` | surfaces only | write and drift-check the harness surfaces | refuse with `ENVIRONMENT_NOT_DECLARED` |
| `environment.compose_files` | compose first | the surfaces, plus `check` reads the Compose topology | run the declared Compose files |

The runtime commands are `up`, `sleep`, `session`, `down`, `reset`, `preflight`, `logs`, `ps`,
`restart`, `rebuild` and `exec`. Every mode writes the harness
[surfaces](concepts.md#surface) and checks them for [drift](concepts.md#drift).
[`examples/docs-only`](../examples/docs-only/README.md) and
[`examples/compose-first`](../examples/compose-first/README.md) show the two modes.

- A cockpit that declares only `[environment.machine]` still gets the machine-capacity checks in
  `preflight`, so it is not refused as surfaces only.
- `doctor` reports an undeclared runtime as not declared, not as healthy, and also works from linked
  worktrees and configurations below the checkout root.
- A passing surface check verifies generated files, not running services, hook enforcement or MCP
  startup; those need separate harness checks.

**With no runtime declared,** `sync` and `check` only ask Git which checkout holds the
configuration. No repository, a `.git` entry Git rejects, or Git absent from `PATH` makes the
directory standalone, with a `GENERATED_CHECKOUT_STANDALONE` warning stating why. The generated
files stay valid, but the guard needs a Git repository it can read and holds
[guarded calls](safety-and-autonomy.md#edits-the-guard-has-not-applied) until it has one; held calls
continue without a `sync` once the repository is readable. The guard reads a repository more
strictly than `sync` and `check` do, so a repository-local `include.path` in Git's configuration
raises nothing from them, and the first sign is the guard's refusal or the same reason from
`doctor`. A declared runtime still needs setup's stricter view of the checkout.

### Compose-first stacks

`environment.compose_files` lists paths relative to the cockpit root, and each must stay inside it.
Compose resolves every relative path in those files against the directory of the first listed file,
exactly as `docker compose -f <first> -f <second>` does, so `compose_files = ["shop/compose.yml"]`
runs a product repository's own file unchanged. List files from two directories only when the later
ones name no relative paths.

`check` reads your topology with `docker compose config`, without interpolation, and refuses with
`COMPOSE_TOPOLOGY_UNAVAILABLE` if Docker cannot produce it. It also checks:

| Finding | Level | Why, and the fix |
|---|---|---|
| `COMPOSE_PORT_NOT_LEASED` | fails | A host port not written as a `[ports.bases]` variable, such as `"127.0.0.1:4200:3000"`, collides across worktrees. Write `"127.0.0.1:${API_HOST_PORT}:3000"`. |
| `COMPOSE_PORT_ALL_INTERFACES` | warns | With no host interface, as in `"${API_HOST_PORT}:3000"`, Docker binds every interface and the service is reachable from the network. Name `127.0.0.1`, or `0.0.0.0` when you mean the wider exposure. |
| `COMPOSE_CONTAINER_NAME_FIXED` | fails | Docker allows one container of a name, so a second checkout's stack would fail to start. Remove `container_name` and address the service by its Compose name. |
| `COMPOSE_IMAGE_TAG_SHARED` | fails | With `build` and a fixed `image`, one checkout's build replaces the image another's stack runs. Remove `image`. |
| `COMPOSE_VOLUME_NAME_SHARED` | warns | A volume with a fixed `name` belongs to the first stack that creates it, and a second stack fails to start on it. Remove `name`, or declare a volume you share on purpose `external: true` and create it yourself. |
| `COMPOSE_PROFILE_UNDEFINED` | fails | A profile in `environment.profiles` or a `profile:<name>` mount that no service declares: Compose would accept it and start nothing. |
| `COMPOSE_HEALTHCHECK_MISSING` | warns | Without a healthcheck, running is treated as ready. A [job](#jobs-that-run-once) needs none. |
| `COMPOSE_IMAGE_UNPINNED` | warns | An image referenced by tag rather than digest. |
| `COMPOSE_VARIABLE_UNRESOLVED` | fails | A `${VAR}` that nothing sets, which Compose would replace with an empty string. [Set it](#set-the-variables-your-compose-files-read) or write a default. |

`doctor` reports a refusal from this check as itself, with its fix. `init` shows the port, container
name, shared image tag and healthcheck findings beside the drafted `cockpit.toml` as warnings; it
never edits a Compose file.

cockpit never edits your Compose files. `sync` writes `compose.cockpit.yml`, an override cockpit
owns that adds ownership labels to every service, the default network and every named volume that is
not `external`. Runtime commands pass it after your files only while it matches what cockpit would
generate now. A Compose `include` is refused with `GENERATED_DECLARATION_INVALID`, because Compose
reads an included file from disk, outside the verified snapshot, and cockpit could not label its
services; list the file in `environment.compose_files` instead.

Runtime commands give Compose only the leased `[ports.bases]` variables, each `[[sibling]] var` set
to that sibling's absolute directory, cockpit's own stack and holder identities, and the
[env files you declare](#set-the-variables-your-compose-files-read). The caller's shell is not read. The
topology check does not read service `env_file` contents either, so service secrets never enter
cockpit's records; Compose still passes those files to the containers.

Mounts must match the declaration in both directions:

- Each `mount = "always"` sibling must be bind-mounted, whole or a directory inside it, through its
  variable (`"${WORKER_DIR}:/srv/worker"`) or a path relative to the first Compose file. Otherwise
  `check` fails with `COMPOSE_SIBLING_NOT_MOUNTED` and `up` refuses; or set `mount = "none"`.
- A `mount = "optional"` sibling may be bind-mounted by any service and need not be. Use it for a checkout
  that services of several profiles share, such as an app and its worker, beside a base stack without it.
- Each `environment.generated_host_paths` entry must reach a container: bound itself, through a
  directory inside it, or inside a bound directory. Otherwise `check` fails with
  `GENERATED_HOST_PATH_UNMOUNTED`.
- List a path of the cockpit itself that a service bind-mounts, such as a stub's sources or a proxy's
  configuration, in `environment.mounted_paths`: `mounted_paths = ["stubs", "proxy/Caddyfile"]`. A
  service may bind one or anything inside it, no service has to, and `reset` never deletes one, so it
  cannot lie inside a `generated_host_paths` entry. Use
  `generated_host_paths` for output the stack writes and `reset` may delete.
- A container gets only what `cockpit.toml` declares. A bind outside those, or one that leaves its
  sibling or the cockpit through a symbolic link, fails `check` with `COMPOSE_BIND_UNDECLARED`, and
  `up` refuses it.
- Docker creates a missing bind source as an empty directory, so a service that expects a file
  there fails. When a service fails to start, `up` adds `BIND_SOURCE_MISSING` for each of its bind
  sources that did not exist beforehand. `cockpit.toml` has no step that creates one: create it with
  the project's own preparation before `up`.

### Set the variables your Compose files read

Keep the values your Compose files interpolate in dotenv files and declare them, in the order
`docker compose --env-file` would take them:

```toml
[environment]
compose_files = ["compose.yml"]
env_files = [
  "env/.env.shared",
  { template = "env/stack.env.example", instance = "env/.env.local" },
]
```

- A path names a file the project prepares itself. A `template` and an `instance` name a file `setup`
  [creates from the tracked template](#create-environment-files-from-templates).
- A later file wins over an earlier one. A leased port or a sibling variable wins over every file, so
  a file that also serves plain `docker compose` cannot move a stack onto another checkout's port.
- cockpit reads the names and a digest. It records no value, prints none, and hands Compose the path.
- `up` and `check` refuse with `COMPOSE_ENV_FILE_UNAVAILABLE` a file that is a symbolic link, holds a
  line that is not `KEY=value`, or sets a variable that steers Docker itself (`COMPOSE_*`, `DOCKER_*`).
  `up` refuses a missing one too; `check` accepts it, because a fresh clone and a CI job have none.
  `down` and `reset` need no file. Where the entry has a template, the refusal says to run `setup`.
- A build context cannot come from an env file: cockpit never reads the value, and it could name a
  remote repository.
- A changed file changes the stack's inputs: run `down`, then `up`. `restart` and `rebuild` refuse until
  then, since one service would get values the others do not have.

A `${VAR}` that neither cockpit nor a declared file sets, and that has no default, is refused with
`COMPOSE_VARIABLE_UNRESOLVED`. Write `${VAR:-}` where empty is what you mean. Compose does not load a
project's `.env` by itself here: declare that file if the stack needs it.

An untracked file that holds secrets belongs where the guard keeps agents out: a name starting
`.env`, a `.secrets` directory, or a path listed in [`[guards] secret_paths`](configuration-reference.md#guards).
The guard keeps agents out of an `instance` whatever its name.

### Create environment files from templates

`setup` creates each missing instance from its tracked template, for a sibling's
[`environment_files`](configuration-reference.md#siblingenvironment_files) and for the stack's own `env_files`.
The template must be tracked, the instance must be ignored by the repository, and only you can read the new file.
A directory the instance needs and a fresh clone lacks, such as an ignored `env/.secrets`, is created for you alone.
`setup` refuses one that is a symbolic link or a file, and names it.
An ignore rule does not cover a file Git already tracks, so `setup` refuses a tracked instance with
`SECRET_FILE_TRACKED`: stop tracking it with `git rm --cached <file>`, which leaves it on disk, and commit that.

Let `setup` make the throwaway secrets a local stack needs. In the template, write a token where the
random part of a value goes:

```dotenv
SESSION_KEY={generate:hex:32}
WEBHOOK_SECRET=whsec_{generate:base64:32}
DATABASE_URL=postgres://shop:{generate:hex:16}@db/shop
```

- Each token becomes that many fresh random bytes, from 16 to 64, written as `hex` or `base64`. Use `hex`
  inside a URL. Every token gets its own value, so write a secret two services share under one name.
- The rest of the template is copied as it is. A token in a comment stays text.
- Write `{fill}` for a value only a person has, such as a vendor's test key: `API_KEY={fill} # the test key, from the
  vendor's dashboard`. `up` stops before it starts anything while a service it would start reads one, and names the file and
  the keys, so a key only an opt-in profile needs holds up only that profile. Leave a value the stack runs without empty
  instead. This covers the stack's own `env_files`, not a sibling's.
- `setup` refuses a token it cannot fill with `ENVIRONMENT_FILE_MALFORMED`, naming the template, line and key,
  and writes nothing.
- In a linked worktree, a key a person filled in the main checkout's instance keeps that value, so an agent that takes a
  worktree has the vendor keys no template can hold. A key the template generates still gets a value of its own. `setup`
  refuses, naming the main checkout's file, when that file is not one it could add a key to.
- When a template gains keys, the next `setup` appends them to the existing instance, generated values
  included, and lists their names under `SETUP_ENVIRONMENT_KEYS_ADDED`. It never changes, reorders or removes
  a line that is there. Delete a line to have its value generated again.
- `setup` compares key names line by line, so it refuses to append to an instance that spreads a quoted value over
  several lines. Where an instance sets a key twice, the last line counts, as it does for Compose. `setup` leaves the instance alone where the template does.
- `setup` writes nothing and names the file when it cannot read the template (`ENVIRONMENT_FILE_UNREADABLE`), or
  when the template, or the instance with its values filled in, is larger than cockpit reads
  (`ENVIRONMENT_FILE_TOO_LARGE`). The limit is in
  [`environment/templates.ts`](../packages/cockpit/src/environment/templates.ts).
- No generated value is printed, logged or recorded outside the instance.

### Write what a template cannot hold

Some files only the product can make: a key pair whose halves must match, a test key a sibling already has, or
values Varlock resolves from a password manager. Declare the command that writes them, and `setup` runs it
last, in every checkout and worktree:

```toml
[environment]
env_files = ["env/.secrets/derived.env"]
prepare = { argv = ["sh", "scripts/prepare-env.sh"], timeout_seconds = 60 }
```

```sh
# scripts/prepare-env.sh
set -eu
umask 077
mkdir -p env/.secrets
test -s env/.secrets/derived.env || varlock load --path env/ --format env > env/.secrets/derived.env
```

- It runs from the cockpit directory with the caller's environment and each sibling's variable, so
  `"$API_DIR"` is the checkout `use` recorded.
- It runs on every `setup`: keep what is already there, as `test -s` does.
- Write secrets where the guard keeps agents out, such as `env/.secrets/`, and leave them out of Git.
- When it fails or outlives `timeout_seconds`, `setup` refuses with `SETUP_PREPARE_FAILED` and the end of its
  stderr. Its stdout is never repeated, because a resolver may print values there.
- A person confirms the declaration, and any edit of it, at `sync`.

### Jobs that run once

A migration, a bucket setup or a replica-set initiation runs, finishes and exits. Declare it the way
Compose does, by having each service that needs it wait for it to finish:

```yaml
services:
  api:
    depends_on:
      migrate:
        condition: service_completed_successfully
  migrate:
    build: ${API_DIR:-./api}
    command: ["npm", "run", "db:migrate"]
```

`up` then waits until the job exits, counts exit status 0 as ready, and refuses any other status with
the job's last log lines. `cold_start_seconds` covers the wait. A later `up` of a stack that is already
up does not run the job again; one that starts a stopped stack does, as Compose would, so write the
job to be rerun. `restart --service <job>` runs it again and `preflight` accepts it as finished.

`up` starts services in dependency order, those whose dependencies are up side by side, and waits for each to be
healthy. Docker runs the first check only after one `interval`, so give each healthcheck `start_interval: 1s` and a
`start_period` that covers its start: the stack is then ready about when its services are.

A healthcheck must not wait for what a later job does. A database whose healthcheck passes only once its replica set exists,
initiated by a job that depends on it, never becomes healthy: let the healthcheck say the server
answers, and let the services that need the replica set wait for the job.

A service that exits while nothing waits for it to finish is refused, whatever its status, because
cockpit cannot tell a finished job from a server that quit. Where no service needs the job, as when it
only creates a bucket, say so with a label:

```yaml
services:
  create-bucket:
    labels:
      dev.b0dea.cockpit.job: "true"
```

### Scaffold a Compose file

A small app with no Compose file can get a starting one, once:

```sh
npx --no cockpit init . --scaffold-compose api --port 3000 --with postgres,redis
```

`--scaffold-compose` names the app directory relative to the cockpit root and `--port` the port the
app listens on inside its container. The app builds from its Dockerfile; without one, a directory
with a `package.json` runs on `node:22-alpine` and needs `--command "npm start"` or whatever starts
it. `--with` adds `postgres` or `redis`, each on a pinned major version with a healthcheck, a named
volume and its URL in the app's environment. The command prints the `[ports.bases]` variable and
`resettable_volumes` entries to declare.

`check` then warns that the app service has no healthcheck and that the images are pinned by tag.
The file is yours from then on, and the scaffold refuses with `INIT_SCAFFOLD_COMPOSE_EXISTS` when
the cockpit root already holds any Compose file.

### Compose profiles

`environment.profiles` lists the profiles every `up` and `session` activates, and
`--profile <name>`, repeated for several, adds more for that run. A sibling declared
`mount = "profile:<name>"` is mounted, and checked as mounted, exactly while its profile is active;
the generated agent files follow `environment.profiles`.

The stack records the profiles it started with, and every later command on it activates the same
set, so `down` removes the profile services too. `up --profile <name>` adds a profile to a running
stack: it starts that profile's services and leaves the containers already there alone. It needs this
checkout to be the stack's only holder and nothing else the stack started from to have changed, a
checkout chosen with `use` included; otherwise `up` refuses with `LIFECYCLE_PROGRESS_INVALID`: run
`down`, then `up --profile <name>`. When one of the added services fails, fix it and run `up` again: it
continues without rerunning a finished job. Only `down` drops a profile. `check` judges each service's bind mounts under the default set and under the
default set plus each other profile.

A Compose file can tell which profiles are active: each sets `COCKPIT_PROFILE_` plus its upper-case name, with
any other character as an underscore. Use it where a service depends on a product only some stacks run:

```yaml
services:
  api:
    environment:
      BILLING_URL: ${COCKPIT_PROFILE_BILLING:+http://billing:3000}
```

A service already running keeps what it started with when `up --profile` adds a profile: run `down`, then
`up --profile <name>`, to change it.

## Local URLs and port families

Write each published port with an explicit loopback binding, as in
`"127.0.0.1:${API_HOST_PORT}:3000"`; use `::1` for IPv6, or `0.0.0.0` only when you intend that
exposure. cockpit does not rewrite your published interfaces.

Stack *n* publishes each `[ports.bases]` value plus *n* × `ports.step`, for up to 27 stacks
(`ports.step` defaults to 100). `up` leases a whole port family under one lock shared by
every cockpit your user account runs with the same canonical
[state root](troubleshooting.md#clear-cockpit-state). It skips any family holding a port another
cockpit's active lease holds, then checks that no other program is listening. An overlap costs a
candidate family, never a shared port. A retained lease keeps its family. Other user accounts and
separate state roots, including different Linux `XDG_STATE_HOME` settings, are not coordinated; only
the listener check separates them.

The listener check looks on IPv4 loopback when ports are first allocated. It does not reserve the
port, does not see a listener bound only to IPv6, and cannot stop another process binding the port
afterwards. If startup reports a bind failure, resolve the conflicting process and rerun
`cockpit up --config cockpit.toml`. The lease stays reserved until cockpit has confirmed its
cleanup, even when its holder is no longer running.

## Sibling and template paths

`sync` and `check` require each declared [sibling](concepts.md#sibling-repository) directory to
exist inside the siblings root, both as written and after following links. Get missing checkouts
onto disk, for example with `cockpit setup`, before `sync`.

`doctor` and `preflight` inspect every declared environment file in every sibling, and each `env_files`
entry with a template, and list all failing paths, so one healthy file cannot hide another's missing
instance or missing key names. Restore the checkout, or run `setup` to
[create the instance or add the missing keys](#create-environment-files-from-templates). A key only
the instance has, such as a token for a person's own tool, is left alone and is no failure. When nothing declares an environment file with a template, these
checks pass.

## Work on a feature in its own worktree

Give a feature its own checkout and its own running stack while the first one keeps going. From the
cockpit root, for a feature that changes the `api` repository:

```sh
git worktree add ../my-app-feature -b feature
git -C ../api worktree add ../api-feature -b feature
cd ../my-app-feature
npm ci
npx --no cockpit setup --config cockpit.toml                    # creates env files from their templates
npx --no cockpit use api ../api-feature --config cockpit.toml   # serves the feature's api
npx --no cockpit sync --config cockpit.toml
npx --no cockpit up --config cockpit.toml                       # its own ports and containers
```

A worktree holds only what Git tracks, so commit the files `sync` writes. If `up` refuses because
`compose.cockpit.yml` is missing, a broad ignore rule such as `/*.yml` covers it: add
`!/compose.cockpit.yml` below that rule and commit the file.

An agent runs the same steps. In a new worktree the guard first asks it to bind that worktree, and its
refusal prints the command.

A linked worktree that has no checkout of a sibling where `siblings_root` points uses the main
checkout's. That is the usual case for a worktree an agent tool opens inside the cockpit, such as
`claude --worktree` does: `../api` names nothing there. The stack mounts the main checkout's sibling,
the guard and `pull` act on it, and `setup` clones a missing one there, never among the worktrees.
`doctor` and `preflight` name each such sibling (`SIBLING_FROM_MAIN_CHECKOUT`). An edit there reaches
every checkout that serves it, so give a feature that changes the sibling its own worktree of it and
run `use`, as above. A checkout of the sibling beside the worktree is used without `use`.

`sync` in such a worktree grants Claude Code and OpenCode the main checkout's siblings in the
machine-local settings [`use` writes](#serve-a-sibling-from-a-worktree), and prints the `--add-dir`
flag Codex needs. Compose files must name a sibling by its variable (`${API_DIR}`), because `../api` in
one still points beside the worktree; `check` reports it. An MCP server a sibling declares also starts
from the committed `../api`, so it does not start there.

When the work is merged, run `down` there and remove both worktrees.

## Serve a sibling from a worktree

Point a sibling at another checkout of its repository, usually a linked worktree, for this cockpit
checkout:

```sh
npx --no cockpit use api /path/to/api/.worktrees/feature --config cockpit.toml
npx --no cockpit use api --clear --config cockpit.toml
```

`use` accepts the root of a checkout that shares the declared checkout's object store, or whose
`origin` names the same repository as the declared checkout or its `remote`; anything else is
refused with `SIBLING_CHECKOUT_FOREIGN`. A path reaching it through a symbolic link is refused. The
choice is recorded in `.cockpit/local/sibling-checkouts`, never in `cockpit.toml`.

`up`, `logs`, the guard's allowed roots and protected instance files, `doctor`, `preflight`, work
orders and `docs check` all use the recorded checkout, and each refuses with
`SIBLING_CHECKOUT_UNAVAILABLE` once it is gone. `doctor` and `preflight` name each one
(`SIBLING_CHECKOUT_OVERRIDDEN`) and warn with `SIBLING_ENVIRONMENT_FILE_MISSING` for every declared
environment file the worktree lacks: cockpit never copies ignored files from another checkout. An agent
may copy one to the same place in the worktree: `cp <declared checkout>/.env <worktree>/.env`, alone in
its call.

A running stack keeps the checkout it mounted: run `down` and `up` after `use`. An agent may run `use`
for any checkout it accepts. A worktree inside the declared checkout stays reachable through the
committed grants. For one outside it, `use` grants the tools that read a machine-local setting, and
`--clear` takes that back:

- **Claude Code**: `use` adds the checkout to `permissions.additionalDirectories` in
  `.claude/settings.local.json` and removes only that entry later. It refuses a file it cannot
  parse, because Claude Code ignores such a file entirely.
- **OpenCode**: `use` writes the checkout to the machine-local grant file `sync` writes for the
  sibling.
- **Codex** has no machine-local setting for extra writable roots: start it with
  `--add-dir <checkout>`.

`use` lists which tools got the grant (`agentGrants` with `--json`). Restart a running agent so it
reads the new grant. [Harness surfaces](harness-surfaces.md#sibling-projection-and-standing-cost)
records what was measured.

## Bring checkouts up to date

`cockpit pull --config cockpit.toml` fetches and fast-forwards the cockpit and every sibling
checkout, including one `use` recorded, to the upstream of its branch. It never merges, rebases,
stashes or switches branch, and runs no Git hooks, so an agent may run it without asking, and uses it in
the cockpit's own checkout, where the guard refuses `git pull`. It leaves that checkout as it is when the
update would change a guard file, an agent setting or a declared secret path, and says what a person
runs instead. The same holds for the main checkout, where a linked worktree uses a sibling kept in it.

`--worktrees` brings every linked worktree of each checkout along, each to the upstream of its own branch, and fetches
a repository once however many it has. A worktree whose directory is gone is left out.

A checkout with modified tracked files, a diverged branch, a missing upstream or a failed fetch is left
as it was and reported with `PULL_SKIPPED` and the command that resolves it; a detached HEAD or a branch
tracking nothing is listed and skipped without a warning. The fetch, like the clone `setup` makes, signs in
with your own Git configuration, such as the credential helper `gh auth setup-git` adds, and never prompts.
Everything else reads only each repository's own configuration, so a repository whose attributes
name a filter defined only globally, such as Git LFS, is skipped rather than checked out as placeholder
files; run `git fetch` in it, then `git merge --ff-only '@{upstream}'` in a call of its own.

### Check fetched commits before they land

A fetch only stores commits. A dev server, a build or a linter runs what a commit carries once a
checkout holds it, so a team that wants to look first declares a command:

```toml
[pull]
check = { argv = ["bash", "scripts/scan-revision.sh"], timeout_seconds = 60 }
```

After the fetch, for each checkout that would move and no other, `pull` runs the command from the cockpit
directory with three arguments added: the checkout's absolute path, the full id of its current commit and
the full id of the fetched commit. Read the commit as Git objects, never by checking it out. This script
refuses a configuration file with text pushed out of sight by a long run of blanks, and a Git error too:

```bash
status=0
git -C "$1" grep -lIE '[[:blank:]]{100}[^[:blank:]]' "$3" -- '*.config.*' || status=$?
[ "$status" -eq 1 ] # git grep exits 1 when nothing matches
```

- **Exit 0** fast-forwards the checkout to exactly the commit that was checked.
- **Anything else** leaves the checkout as it was: another status, a signal, no answer within
  `timeout_seconds`, more than 1 MiB on either output stream, or a command that cannot start. The row is
  `refused` in `--json`, where an ordinary skip is `skipped`; `PULL_CHECK_REFUSED` names the commit, the
  exit status and the last whole lines of the output, up to 2 KiB of each stream, with secret-looking
  assignments redacted. The other checkouts still move, and `pull` exits nonzero.

A relative path to the command, such as `./scripts/scan-revision.sh`, is taken from the cockpit directory and
must stay inside it. Have the script print file names rather than the lines it found: a line over 2 KiB is left out.
Where `pull` skips a checkout and leaves the update to a person, the fix it prints names one commit for both the
check and the merge.

The cockpit's own checkout is checked too. Every check runs before any checkout moves, so the script that
judges is the one in the work tree when `pull` started; an update to it counts from the next `pull`.
Checks of several checkouts run at once. The command gets `PATH`, `HOME`, `USER` and the locale, not the
caller's other variables, so tokens in an agent's session do not reach it.

An agent may run `pull` without asking, so an edit of `cockpit.toml` that adds, changes or removes the check
waits for a person, and until then `pull` refuses with `GUARD_CONFIG_WIDENED` and fetches nothing. It refuses
the same way, with or without a check, when it cannot compare `cockpit.toml` with the configuration last
synced, since an edit may have removed one. The script is an ordinary file of the cockpit: review changes to
it as you would the check itself.

The check covers `pull` only: `setup` clones a missing sibling without running it, and a `git pull` or
`git merge` run by hand does not run it either.

## Lifecycle and ownership

`setup` gets the declared sibling checkouts onto disk and wires them up. `mount` controls how the
stack uses a checkout and `acquire` how it gets onto disk; the two are independent. It also
[creates the declared environment files from their templates](#create-environment-files-from-templates).

**Instruction files.** An agent started inside a sibling loads only what its own tool reads: Codex
and OpenCode read **AGENTS.md**, Claude Code reads **CLAUDE.md**, as runs of each tool beside a
decoy file showed. Every tool gets the same instructions only when AGENTS.md holds them and
CLAUDE.md imports it with `@AGENTS.md`. `doctor` warns for every sibling laid out otherwise:

| Code | Layout |
|---|---|
| `SIBLING_INSTRUCTIONS_AGENTS_ONLY` | only AGENTS.md |
| `SIBLING_INSTRUCTIONS_CLAUDE_ONLY` | only CLAUDE.md |
| `SIBLING_INSTRUCTIONS_UNLINKED` | both, with no import |
| `SIBLING_INSTRUCTIONS_MISSING` | neither |
| `SIBLING_INSTRUCTIONS_TOOL_ONLY` | files such as **.cursorrules** or **GEMINI.md**, which none of those tools load |

Setup proposes the two changes that need no judgement, and makes them only with
`cockpit setup --config cockpit.toml --write-instruction-files`, which an agent may run once the team
has agreed to them: a sibling with only AGENTS.md gets a CLAUDE.md holding `@AGENTS.md`, and one with
only CLAUDE.md has it copied byte for byte to AGENTS.md and replaced by `@AGENTS.md`. It proposes no
move when CLAUDE.md imports other files with `@`, because only Claude Code would follow those imports
from AGENTS.md. It writes only ordinary files, never through a link, and refuses a file that changed
after it was read. Merging two diverging files, or writing a first AGENTS.md, needs judgement, so setup
leaves it.

### Start or resume the stack

`up` starts the selected stack, or resumes it. It records a holder it newly adds separately from an
existing one, so if the start fails, cockpit undoes only the holder that attempt added. Before
resuming, it checks that the saved progress still matches the current lifecycle record, runtime and
port lease. If so, it rechecks the services that completed and resumes the rest; if not, it discards
that progress before touching containers left by the earlier attempt.

When a service `up` started does not become healthy, cockpit reports its last log lines as one
diagnostic, then stops its container and keeps it, so a restart policy cannot leave it restarting.
Failure logs are limited to that service and time window, and never follow the process that failed.
The holder and lease stay, so the next `up` resumes and `down` removes the stack. A `session` does
not refuse this way; [Release the stack](#release-the-stack) says what it does instead.

One `up` of a stack runs at a time. Another, such as each MCP server an agent tool starts at once
through `session`, waits for it holding nothing, then joins the stack it started, or starts the
stack itself when that `up` refused. It waits at most as long as the longest `cold_start_seconds`
allowed, then refuses with `STATE_LOCKED`. An `up` that refuses before starting a service gives back
the hold it took, even when another holder joined or left meanwhile.

`up` times the start, from the earliest recorded service start to the moment the last newly started
service reports healthy. Over `cold_start_seconds` it refuses with `MACHINE_COLD_START_EXCEEDED`;
the configuration refuses a budget above 3600 seconds, the longest `up` holds one start open. A
result reports `coldStart.measuredMillis`, `limitMillis` and `headroomMillis`. A partial resume
times only the services that run started, and joining a running stack reports no duration rather
than an invented one.

### Release the stack

`sleep` removes the current holder and stops the shared runtime only when no other holder remains,
so one holder cannot stop another's environment. Stopping also releases the port lease; the next
`up` may land on a different family, so read the ports and entrypoints it returns. `stackId` names
the shared runtime and `checkoutId` one checkout; two checkouts with the same stack ID are still not
interchangeable.

`session` runs `up`, keeps that holder while one foreground command runs, and runs `sleep` only
after confirming the command's process group stopped. A command that prints nothing still counts as
running. Interrupting the wrapper stops only the process group it started, then sleeps. If cockpit
cannot confirm the group stopped, it keeps the holder so you can clean up explicitly. Lifecycle
commands run inside the wrapper use the same private identity, and a second `session` wrapper is
refused. Once cleanup completes, `session` exits with the command's own status, or 128 plus the
signal number when a signal ended it. It exits 2 when cleanup fails and 130 when you cancel it.

A session cannot know which services its command needs, so a service that is not running healthy
does not refuse it. Its `up` starts every service that does not depend on that one, and the command
runs with a `SESSION_SERVICES_UNHEALTHY` warning naming each service it runs without; a command
that needs one of them fails on its own. Only a stack with no healthy service at all is refused, as
`up` refuses it. Joining a stack another session holds works the same way,
and restarts nothing there. Such a start does not mark the stack as having come up, and a seed that
is due waits, with a `DATA_SEED_DEFERRED` warning, for the next `up` that brings every service up. A
plain `up` still refuses until every service is healthy.

The command gets the stack's addresses in its environment:

- each `[ports.bases]` name holds the leased port, as in `API_HOST_PORT=4210`;
- each entrypoint `up --json` returns is under `COCKPIT_ENTRYPOINT_` plus its upper-case name with
  hyphens as underscores, as in `COCKPIT_ENTRYPOINT_API_HOST_PORT=http://127.0.0.1:4210/`;
- each `[[sibling]] var` holds the checkout that serves the sibling, the one `use` recorded included, as in
  `API_DIR=/work/api`;
- each active Compose profile sets [its `COCKPIT_PROFILE_` variable](#compose-profiles).

These replace a value of the same name in the calling shell, are read once at start, and do not
follow a later `down` and `up`. When the command ends, the session releases only its own hold, and
`SESSION_STACK_RETAINED` says what keeps the stack running: another session, by process ID, which
stops it when it ends; or an `up` run outside any session from this checkout, with the `sleep` that
releases it. A stack another checkout holds is not this checkout's to release, so the session adds no
such guidance. A session whose `up` refused gives its hold back, except the last hold on a stack whose
services may be running, which its closing `sleep` then stops, so the stack does not keep running with no
holder. An `up` or `sleep` that meets a `sleep`, `down` or `reset` of the stack waits for it, up to
two minutes, then acts on the stack it leaves. A `sleep` run where this checkout's command holds none
of the stack releases nothing, reports `not-held`, and names the sessions that hold it. If a running stack has no holder anyway, the next `up` takes it over on
the ports it runs on.

A wrapper that dies without its closing `sleep`, from SIGKILL, a crash or a closed terminal, leaves
its hold behind. A session records its wrapper's process ID and start identity (on Linux the start
in clock ticks since boot from `/proc`, which a wall-clock step does not move; elsewhere the start
time `ps` reports), so the next `up`, `sleep`, `down` or `reset` from the checkout sees the process
is gone, or its ID now belongs to another process, and releases the hold. When it was the last hold,
the command's own hold takes the running stack over. A hold whose process still runs is kept, and so
is one whose start could not be read while its process ID is in use: the `CLAIM_CO_TENANT` refusal
names each holder and process ID, so you can confirm with `ps -o pid,ppid,command -p <pid>` that it
is that session and not one your own agent started, such as an MCP server, then end it and retry. A process ID can be reused, so a hold standing on one alone may name another process.

A session killed while it was starting the stack, as an agent tool does to an MCP server it stopped
waiting for, leaves the stack partly started. Doctor reports that with `STACK_NOT_RUNNING`, saying
how many of its services run; `up` finishes starting it and `down` removes it. `stacks` counts such
holds under `state.endedHolders`.

The wrapper passes this identity to its command in `COCKPIT_SESSION_PROCESS`, so a hold that a
`sleep` and then an `up` inside the session re-add stays tied to the wrapper. `up` refuses with
`CLI_USAGE_INVALID` when the wrapper has ended, the value is malformed, or it names a process that
is not `up` itself or one of its ancestors.

Docker sends SIGTERM and waits ten seconds before killing. A service whose PID 1 ignores SIGTERM, as
`node` does unless the program handles it, pays the whole grace at every stop: add `init: true` to
it in your Compose file, or handle SIGTERM.

### Give your own scripts the stack's addresses

A script that seeds, tests or opens the running product needs the same variables. `env stack` prints them
as lines a shell evaluates, without starting or holding anything:

```sh
stack="$(npx --no cockpit env stack --config cockpit.toml)" || exit
eval "$stack"
curl --fail "http://127.0.0.1:$API_HOST_PORT/health"
```

Keep these lines in the script. Where this checkout holds no stack, `env stack` prints nothing and exits 2, so
the script stops instead of reaching another checkout's stack on the base ports. The guard refuses `eval` of a
command it cannot read, so an agent runs such a script, or `session -- <command>`. The seed and each
`test-run` stage already have the variables.

`COCKPIT_COMPOSE_PROJECT` names the stack's Compose project, for a script that needs its network, a volume or a
container. A script that works across the repositories and needs no stack evaluates `env siblings` the same
way, which prints only each sibling's variable.

### Host processes on leased ports

A product can keep some processes on the host, such as a dev server or a fixture server, and give
them leased ports that no Compose service publishes. Start them through the session's command, as in
`npx --no cockpit session --config cockpit.toml -- npm run dev`, and read the port from its
`[ports.bases]` name. `preflight` and `doctor` accept a listener on such a port as the stack's when
cockpit can show the session started it:

- a session holding this checkout's stack is recorded with its process ID and start identity, and a
  process with that ID and identity still runs;
- every process listening on the port, as `lsof` lists it on macOS and `ss -ltnp` on Linux, has
  that session's wrapper among its ancestors in one `ps` listing;
- every loopback address that answered the probe is covered by one of those sockets, either the
  address itself or a wildcard, and no socket on the port belongs to a process the listing cannot
  name: `lsof` leaves out other users' processes, and `ss` lists their sockets without the process.

Any other listener on such a port is reported as a `PORT_FAMILY_COLLISION` warning that names the
port and why, and the check still passes, since the stack runs without that port: a server started
from another terminal or after a plain `up`, one another session or checkout started, one another
user runs, and one that outlived its session. While a session holds the stack, a session or listener
whose process cannot be read, because `lsof`, `ss` (from iproute2) or `ps` is missing or a sandbox
refuses it, leaves the check unavailable; it never passes. A declared address or sibling placement grants
nothing here, and a leased port nothing listens on passes.

Each is read once, so a listener that exits and whose process ID is reused between those reads is
judged by the process that took the ID; at worst a warning is shown or left out wrongly. Three more cases are
not told apart. On macOS the start identity is read to the second, so a process ID
reused within the same second as the session started looks like the session. On macOS, where `lsof`
does not show other users' sockets, a wildcard socket is taken as dual-stack, so another user's
listener on a specific loopback address beside the session's wildcard socket, or beside an IPv6-only
one, looks like the session's. And these checks catch mistakes, not a deliberate forger: a process
that sets `COCKPIT_SESSION_ID` and `COCKPIT_SESSION_PROCESS` to name one of its own ancestors, such
as its shell, before running `up` is recorded as a session, and that ancestor's other children then
count as the session's, much as editing cockpit's state records directly would.

### Remove the stack and its data

`down` removes only containers, networks and images carrying this stack's ownership label, and
reports and keeps anything it cannot show is this stack's. Ownership is the stack's identity, not
the configuration, so a container or network an earlier `cockpit.toml` started is removed too. An
image the stack built is removed unless it has a second tag. Volumes stay, because only `reset`
deletes data.

When one of the stack's own resources has to stay, `down` refuses with `DOWN_RESOURCES_KEPT` and
names each and the reason. It clears startup progress only after confirming the removals. It also
retires a stack that `sleep` or an ended `session` left stopped, with no need to run `up` first.
While another session holds the stack, it refuses with `CLAIM_CO_TENANT` and names that holder and
process.

`reset` first shows an exact preview of the declared volumes and generated host paths it would
delete. Plain and `--json` calls delete nothing. Interactive reset needs a person at a terminal
outside CI; the approval stays with the process that showed the preview, which checks everything
again before it acts. `down` and `reset` delete only from a local Docker daemon
([Choose the Docker daemon](#choose-the-docker-daemon)).

Name each `environment.resettable_volumes` entry by its top-level `volumes:` key in the Compose
file, not Docker's prefixed name. `sync`, `check` and every runtime command refuse a name no
declared volume has, and an `external` volume, because cockpit cannot label it. A declared volume
that does not exist yet is left out of the preview. A volume an earlier `cockpit.toml` created is
still this stack's data, and `reset` deletes it.

`sleep`, `down` and `reset` each take a lock on the stack, then stop it, read what Docker reports
now, and remove what the ownership labels show is this stack's, one resource at a time by its id.
They read Docker again after the removals, refuse when a removed resource is still listed, and
refuse when a container of the stack appeared meanwhile, keeping the stack and its ports. Ctrl-C or
SIGTERM ends the step running and waits for it before the command exits; only SIGKILL leaves a step
running. If one is interrupted, run the same command again: stopping is a no-op on a stopped stack,
and it removes only what is still there. A lock left by a command that was killed is taken over by
the next one. While one of them runs, another refuses with `STATE_LOCKED`, and `up` refuses to lease
the stack's ports.

### List and prune stacks across the machine

Deleting a worktree leaves its containers, network, volumes and lease behind with no checkout left
to run `down` from. `stacks` lists every stack this machine knows about, whichever cockpit started
it, and changes nothing:

```sh
npx --no cockpit stacks --config cockpit.toml --json
```

It attributes a resource to a stack only when all of cockpit's ownership labels are present and well
formed; nothing is attributed by its name. Each row gives the cockpit, stack, Compose project,
checkout, state record, containers, networks, volumes, port lease, last activity, and a verdict with
the reason.

A stack's checkout is proven, never guessed: Compose's label for the directory each container ran
from, or the checkouts Git records for the cockpit's main checkout. `checkout.source` says which.
The checkout is `present`, `missing`, `replaced` (the path is no longer a checkout of that cockpit)
or `unknown`. A worktree whose path does not exist while Git still registers it, or marks it locked,
is `unknown`: an unmounted drive or a checkout moved without `git worktree repair` looks exactly
like that. Once it is really gone, `git worktree prune` in its main checkout (after
`git worktree unlock` for a locked one) lets `stacks prune` remove its stack.

A stack is `orphaned` only when its checkout is proven `missing`. Every other stack is kept: one
whose checkout exists or cannot be found, the current checkout's own, and one whose state this
version cannot read, because a newer version may still use it. A state folder this version cannot
read is listed; one in the colon spelling an earlier build used is orphaned once none of its stacks
is kept, and one named as current versions name their state is kept.

`stacks prune` shows exactly what it would remove and a digest of it, and removes nothing:

```sh
npx --no cockpit stacks prune --config cockpit.toml
npx --no cockpit stacks prune --config cockpit.toml --apply
```

`--apply` observes the machine again and removes only while the plan still has the previewed digest:
each orphan's containers, networks and labelled volumes, then the state records holding its lease,
then the orphaned state folders. State is removed only while every file still holds the bytes the
preview read, under the lock `up` takes to lease ports. A failed step stops with
`STACKS_PRUNE_INCOMPLETE`, and running `--apply` again resumes. The result is reported only once a
fresh inventory no longer lists what was removed.

Removing an orphan is housekeeping, so `--apply` runs for an agent. A prune that deletes volumes
deletes data and follows the reset rule: it runs for an agent only where `[environment] seed` is
declared and no widening is unsynced, and otherwise the command records the step and a person runs
`npx --no cockpit approve` in a terminal outside the agent and answers `y`. That rule is this cockpit's own policy, so `--apply` removes only this cockpit's orphans and the
state folders an earlier build left. The preview lists every orphan, marks each with `thisCockpit`,
and warns with `STACKS_PRUNE_UNCONFIRMED` that another cockpit's are left to that cockpit, where
`stacks prune --apply` removes them. A prune that waits for a person covers the whole machine once
they answer yes at `npx --no cockpit approve`. `doctor` warns with `STACKS_ORPHANED`
when a stack of this cockpit has lost its checkout or a state record cannot be read, without asking
Docker.

### Change a running stack

A stack's identity is a digest of the Compose files and of the `cockpit.toml` declarations that
reach its containers, not of the bytes of `cockpit.toml`. Editing a sibling's `purpose`, the guards,
MCP, skills, surfaces, comments or formatting leaves a running stack alone. So do the fields the
host checks rather than the containers receive: `[environment.machine]` (including
`cold_start_seconds`), `resettable_volumes` and `seed`. Those need only `sync`.

A change to a Compose file, ports, mounts or anything else the containers receive gives the stack a
new identity, and `up` refuses with `LIFECYCLE_PROGRESS_INVALID` rather than replace the running
stack in place. To apply one, for example a `[ports.bases]` edit:

1. Edit `cockpit.toml`. This can happen while the stack runs.
2. Run `cockpit sync --config cockpit.toml`. Until then, `sleep` and `down` refuse because they
   read the Compose files `sync` publishes, and the guard judges
   [agent calls](safety-and-autonomy.md#edits-the-guard-has-not-applied) under the edited file, or
   under the one last synced while the edit widens what agents may do. An agent may run
   it where the edit does not widen what agents may do, as a `[ports.bases]` edit does not;
   otherwise it records the step and a person runs `npx --no cockpit approve` in a terminal outside the agent and
   answers yes to the change it shows.
3. Run `cockpit down --config cockpit.toml`. It finds the stack and its lease by the stack, not by
   the edited declaration, and refuses with `CLAIM_CO_TENANT` while another holder remains.
4. Run `cockpit up --config cockpit.toml --json` and use the newly returned ports and entrypoints.

Restoring `cockpit.toml` to the exact bytes `sync` last saw, for example with
`git restore cockpit.toml`, needs no `sync`.

### When a sibling changes under a running stack

A bind mount follows a sibling's files at once, but installed dependencies usually live in an image
or volume built earlier, and the database keeps the schema it was migrated to. When `up` starts a
stack it records a digest of each mounted sibling's lockfiles and of its `rebuild_inputs`, such as a
migrations directory. Lockfiles come from the `environment.install_policies` rows for the sibling's
toolchain, or, without one, from the common lockfile names present; each finding names its source.
`doctor` and `preflight` warn with `STACK_INPUTS_CHANGED` when any of them, or the checkout serving
the sibling, changed since, and `pull` warns after moving one.

Run `down` and then `up`, rebuilding first an image that installs the dependencies. A resumed `up`
keeps the record; `down`, or a `sleep` that stops the stack, drops it. `test-run` gives the same
warning for a gate that needs the stack. It is a warning, not a refusal: whether a changed lockfile
matters is the product's call, and it changes no verdict.

## Choose the Docker daemon

Every command uses the daemon Docker itself would select: `DOCKER_HOST` when set, otherwise the
context `DOCKER_CONTEXT` names, otherwise the active context. Three commands fix that daemon once,
before their first step, and address only it:

| Command | Why it fixes the daemon |
|---|---|
| `down`, `reset` | they delete; reading the context per step could list one daemon and delete from another if `docker context use` ran mid-command |
| `stacks` | `stacks prune` deletes, for the same reason |

None of them needs a prefix, so they run as printed:

```sh
npx --no cockpit down --config cockpit.toml
```

The daemon's endpoint must be an absolute `unix://` socket path. TCP, SSH and other transports are
refused, because a remote daemon could receive a deletion and its behaviour says nothing about this
machine. A `DOCKER_HOST` that is not local is refused with `CLI_USAGE_INVALID`; a context that is
not local, or whose endpoint cannot be read, with `RUNTIME_UNAVAILABLE`, naming the context and
endpoint. For `down` and `reset`, conflicting selections and a TLS override are refused too.

## Compose project name

Every Compose command passes `--project-name <cockpit.name>-<stack>`, where `<stack>` is the first
12 hex digits of the stack ID. The stack ID comes from the cockpit's main checkout and the current
checkout, so two cockpits sharing a name, or two checkouts of one cockpit, get separate projects on
one daemon. It never depends on the bytes of `cockpit.toml`.

Containers, networks and named volumes carry that name, such as `shop-cockpit-3f2b3aead733-api-1`;
your own file's `name:` is overridden. To look at the stack with Docker directly, find the project
with `docker compose ls`: `docker compose --project-name shop-cockpit-3f2b3aead733 ps`. Renaming
addresses a different stack, so [run `down` first](getting-started.md#rename-a-cockpit).

## Docker and Compose

Every command that runs the stack, `up` and `session` included, first checks that Docker answers
and that its Compose is 2.35.0 or later, the first release with `config --no-env-resolution`, which
cockpit reads the topology with. Either failing refuses with one `RUNTIME_UNAVAILABLE` naming the
cause and the fix. `doctor` and
`preflight` report the same before the first `up`. Any runtime that provides the Docker CLI and
Compose works, such as Docker Desktop, OrbStack, Colima or Docker Engine on Linux.

## Secret sources and environment schemas

**Where things live.** Keep each component's `.env.schema` tracked beside its application; if its
ignore rules match `.env.*`, explicitly allow `.env.schema`. The schema declares variable names,
validation and how a provider resolves each value, so review its resolver code and dependency lock
as you would product code. Put encrypted resolver expressions or external-provider references in
`env/.secrets/<cockpit-project>/<component>`, which the generated guards keep agents from changing
or staging.

Let `sync` write the generated ignore block in the cockpit's `.gitignore` before any secret material
exists, and leave it as generated: ignoring the `env/.secrets/` directory itself would defeat its
exception for `env/.secrets/.gitignore`. Create the directories with mode 0700 and no symbolic
links, and resolver files with mode 0600 through your own approved provisioning. cockpit does not
create those files or their values.

**Adopting [Varlock](https://varlock.dev).** Inspect environment filenames and declared commands
without reading plaintext values. Existing dotenv files or templates trigger an adoption decision
even without a schema; record it or the reason for deferring. `init` and `doctor` recommend adoption
with `ENV_SCHEMA_UNDECLARED` when an immediate cockpit or sibling root contains `.env`, `.env.*` or
`env.template` without `.env.schema`; discovery reads file names and types only, and does not make
Varlock a prerequisite. The shipped setup procedure explains adoption through the product's pinned
dependency and an existing declared command or script.

An agent runs what needs secrets with `varlock run --path <file or directory> -- <command>`, or with the
product's declared command that wraps it, and never sees the values ([what the guard
allows](safety-and-autonomy.md#instances-secrets-and-hosted-endpoints)). Give both paths as absolute
repeated `--path`: the component schema root first, then its central resolver directory, ending in `/`;
the later path wins. `varlock load --path <schema directory>` checks a schema with its values masked.
Varlock refuses the explicit `--redact-stdout` flag on an interactive terminal, so a person leaves it
out there. Installation, initialization, provider login, encryption and migration need explicit
permission from whoever owns the product and the provider. See the
[Varlock CLI reference](https://varlock.dev/reference/cli/load-and-run/) and
[AI tools guide](https://varlock.dev/guides/ai-tools/).

`--redact-stdout` redacts the spawned process's output, not Varlock's own diagnostics. With that flag
set, a parse error printed the offending source line and a failing `exec()` printed its command and
stderr, all on Varlock's stderr (measured with synthetic values on Varlock 1.23.0, 2026-11-06). Keep
those diagnostics with the operator. Cockpit's schema probes read only Varlock's report, and keep key
names and status.

**Moving an existing dotenv file.** Varlock evaluates env files, including gitignored ones such as
`.env.local`, so a copied file is not inert data. In the same measurement, a bare `exec(...)` and a
`$(...)` that was bare, embedded in a bare value or inside double quotes each ran the command when
the file loaded. Only single quotes kept `$(...)` literal, and `\'` kept a single quote inside one.
A password holding `$(` can therefore run a command on the next `preflight` or `doctor`, so
single-quote every migrated value and review resolver expressions as code.

**What the probe does.** `cockpit preflight` and `cockpit doctor` look at every `.env.schema` a
sibling tracks (`git ls-files`), plus a sibling's root schema whether tracked or not and the cockpit
root's own, and load each one that is [committed](#a-schema-runs-only-once-committed). In a sibling
that is not a Git repository only the root is looked at; Git failing otherwise, or more than 64
tracked schemas, makes that sibling unavailable. On a cockpit with no runtime, `preflight` refuses,
so `doctor` reports schema status.

Each schema runs `varlock load --agent --format json-full --path <schema directory>` with
`VARLOCK_TELEMETRY_DISABLED=true`, a timeout, a 256 KiB output cap and every `_VARLOCK_*` variable
removed, adding `--path <cockpit root>/env/.secrets/<cockpit name>/<slug>[/<relative dir>]` when
that directory exists (`env/.secrets/<cockpit name>` for the cockpit root's own schema). That
directory is checked with file metadata only; a symbolic link on the way to it, or a failure other
than its absence, makes the schema unavailable. A sibling is read from the checkout `cockpit use`
serves. A linked worktree of the cockpit with no store uses its main checkout's, at the same place;
a repository laid out any other way, or Git failing, leaves the schema with no store.

Only key names and a category are kept; values and Varlock's messages are discarded. Each finding
below is an `ENV_SCHEMA_UNHEALTHY` warning, with schemas labelled `<slug> (<relative dir>)`. The
product's environment is the product's to fix, so a finding warns and never fails `preflight` or
`doctor`.

| Varlock reports | Named as |
| --- | --- |
| The required-empty message for a key | `missing required <keys>` |
| Any other key error, such as a failed resolver or a value that does not coerce | `could not validate or resolve <keys>` |
| An error at the root of the report, such as a bad plugin | `schema could not be loaded` |
| A timeout, or an exit without a readable report | the cause |

A key that could not be resolved is not called invalid: the provider may be signed out or unreachable.
Sign in and rerun. To diagnose, run
`VARLOCK_TELEMETRY_DISABLED=true varlock load --path <schema directory>`. Where a central directory
exists, a person adds `--path <central directory>`, which the guard refuses an agent.
`ENV_SCHEMA_OVERRIDDEN` warns without failing the row when a key is satisfied by the shell that ran the
command rather than the schema's own sources; unset it and rerun.

### A schema runs only once committed

Loading a schema runs its resolvers, including `exec()`, with the caller's environment, and a schema
is exempt from the secret-file denial, so an edited one could otherwise run commands through an
unprompted `doctor`. Before loading, the probe asks Git in the schema's directory, with
`git status --porcelain=v1 -z` and `git ls-files -v`, whether the file is tracked and identical to
HEAD, because a commit is a guarded, visible step and an edit is not.

A schema that is edited, staged, untracked, ignored, hidden behind Git's assume-unchanged or
skip-worktree flag, a symbolic link or outside a repository is not run. Its row keeps passing, and
`ENV_SCHEMA_UNCOMMITTED` warns, naming the schema and the fix: commit it to have it validated, or
have a person review it and run the `VARLOCK_TELEMETRY_DISABLED=true varlock load` the warning
prints. While another schema fails or cannot be checked, the row reports that instead, and this
warning appears once it clears. Git failing for any other reason makes the schema unavailable, again
without running Varlock.

**The limit.** This does not cover an agent's commit that a person approves, local plugin or
`@import` files beside a schema, or declared test commands, which also run edited code. It checks
the schema alone: gitignored env files beside it and the central store load unchecked, and what
keeps agents out of those is the guard's secret-file denial. An agent
that can get a schema committed can have commands run, with your environment, by a `doctor` or
`preflight` it may run unprompted. Cockpit is not a sandbox: review schema changes as you review
code, and run `doctor` with a provider sign-in only on schemas you trust. This was reasoned from
Varlock's documented resolver behaviour plus a failing `exec()` measured with a synthetic schema.

### Varlock on PATH

The probe uses `varlock` from your `PATH`, not the product's locked copy, so a product with only a
local install sees `ENV_SCHEMA_TOOL_MISSING`, a warning rather than a failure.

Secret-manager resolvers, such as vault or 1Password, may need their own sign-in and environment.
The probe passes your environment through, never prompts because its stdin is closed, and reports a
timeout as unavailable. This was measured only with a failing synthetic resolver, not a real
provider.

Set `VARLOCK_TELEMETRY_DISABLED=true` in product-owned Varlock wrappers too. Cockpit's probes always
disable telemetry but do not modify global Varlock settings; see
[Varlock's privacy documentation](https://varlock.dev/privacy/).

Report only variable names, validation state, exit status and where each value came from. Raw
resolver output, resolved values and browser state do not belong in work-order results. Git ignore
rules, filesystem permissions, encryption and output redaction do not protect secrets from malicious
code running as the same user, and trusted product child processes receive plaintext variables. A
stronger boundary needs a separately tested sandbox and provider policy. What the guard refuses, and
which native tools it reaches, is in
[Reading secrets and instances](safety-and-autonomy.md#reading-secrets-and-instances).

### Read variable names and schemas

Native rules can refuse an agent these documentation files
([measured](safety-and-autonomy.md#reading-secrets-and-instances)), so two commands read them. Both
find the same directories as the probe, in the checkout `cockpit use` serves, run no Varlock and no
resolver, never follow a symbolic or hard link, and run without a prompt.

`npx --no cockpit env keys --config cockpit.toml` is the narrower choice when only names are needed.
For each `.env.schema`, or a directory's `.env.example`, `.env.sample` and `.env.template` where it
has none, it prints the path, whether it is a `schema` or `template` source, and each key's `name`.
A key shows `required`, `sensitive` and a bare `type` only when a decorator directly above it
declares them, or `@defaultRequired` or `@defaultSensitive` above the `# ---` divider does; a
missing field means the file states no static answer, not false. `valueless: true` marks a key the
file writes no value for, such as `API_KEY=`: only the shell or a provider can supply it, so a required
key marked so is where to look first when `ENV_SCHEMA_UNHEALTHY` reports a missing required name.
Whether a value is written is the only thing read about it. A value, default, resolver
expression, comment's text or unparsed line is never shown: `unparsed` counts those lines, which
include any key name that is not a plain identifier. A symbolic or hard link is reported by name and
warns with `ENV_KEYS_SOURCE_SKIPPED`. No source at all exits 0 and names what was looked for; a file
or sibling that could not be read exits 2 naming why, beside what could be read. Output is bounded,
and `truncated` says what was left out. Varlock also honours a decorator after a value, measured on
2026-11-05 with Varlock 1.23.0; `env keys` does not read those, so it states no default for such a
key.

`npx --no cockpit env schema --config cockpit.toml --path api:services/web/.env.schema` prints one
schema's text verbatim, including every resolver expression and comment (in human output, a control
character is shown escaped). A schema must hold no secret values: the guard treats this name as
documentation and Git already reaches a committed copy. `--path` is the `reference` `env keys`
prints: `<slug>:<relative directory>/.env.schema` in a sibling, or `.env.schema` in the cockpit
root. The directory alone names the same file (`api:services/web`, `api:` for the sibling's root,
`.` for the cockpit root), for agent tools whose secret guard refuses any command containing `.env`.
It refuses with `ENV_SCHEMA_READ_REFUSED` any other file name (matched exactly, including
case), a symbolic or hard link, a non-regular file, a directory the probe does not discover and an
oversized file.

To change one, write a draft with your normal tools and add `--replace-from <draft>`, with the draft
relative to the cockpit root. The same command creates a sibling component's first schema, such as
`--path api:services/web/.env.schema`, when Git tracks a regular product file directly in that
existing directory of the served checkout; a descendant, a link, an environment file or a
guard-protected file does not establish the component. It does not stage the new schema: `env keys`
and `env schema` find it after `git add`, and it runs only once committed.
[What it refuses](safety-and-autonomy.md#editing-a-schema-under-claude-code) is what stops a secret
being laundered through a draft.

## Check and sync

`check` works out what the generated files should contain now and compares that with every whole
file and shared-file region in the ownership manifest (see
[generated ownership](concepts.md#cockpit-generated-ownership)). It reports drift and never changes
an output. `sync --dry-run` lists the writes and removals, in order, without changing anything.
`sync` writes the full set as one recoverable filesystem transaction.

Team package metadata is prepared separately: a known surface conflict or an input overlap
leaves it unchanged. A later I/O failure or concurrent input change
can still leave those metadata updates in place while the transaction reports its own recovery
result.

`sync` removes a file it generated before and no longer generates, as the dry run listed it, after
a final recheck: an unchanged whole file, or its own region in a shared file. Files cockpit did not
write, and bytes outside its regions, are kept. A stale path that changed or is unsafe needs manual
reconciliation.

Generated content for a shared Markdown region is rejected if it contains either region delimiter,
and shared JSON updates keep the whitespace outside cockpit's property group. If cockpit cannot
confirm that writing or rollback finished, it keeps the recovery inputs and refuses to report
success.

## Bring-up order

`up` keeps one lifecycle record per stack. It checks the runtime, starts the Compose stack, waits for
every service to report healthy, marks the stack as having come up, and only then runs
`environment.seed` when it is due, recording when the seed last succeeded. A refusal keeps the
progress so the next `up` resumes. A record written by an earlier cockpit is read as a stack that has
not come up yet: the next `up` brings it up as usual and runs the seed once more. Fix the named
prerequisite; never edit lifecycle state by hand.

## Result words

`enforced` and `unavailable` mean what they mean for harness features
([Capability states](harness-surfaces.md#capability-states)); for the environment:

- **enforced**: cockpit refuses a declaration, file, ownership record, identity, mount or operation
  that does not match.
- **measured**: a probe produced the stated result. Repository tests run mounted candidates next to
  unmounted and incompatible controls, but those synthetic controls say nothing about your local
  runtime.
- **unavailable**: cockpit could not get or verify the required result, and it counts as not
  passing.
- **human_needed**: product or vendor behavior a maintainer still has to review; no check has
  established it.

## Demo data, test users and roles

cockpit runs the product's own seed command and records when it last succeeded. It never writes rows
or creates identities itself: the product's writers already encode its invariants, and a second
writer in cockpit would drift from them.

```toml
[environment]
compose_files = ["compose.yml"]
resettable_volumes = ["postgres-data"]
seed = { argv = ["npm", "run", "db:seed"], timeout_seconds = 300 }
```

`up` runs the seed once every service is healthy, whenever no successful seed is recorded for the
stack or one of the `resettable_volumes` was created after the last one. It runs on the host from
the cockpit directory, with the leased `[ports.bases]` variables, each `COCKPIT_ENTRYPOINT_*`
address and each sibling's variable added to the caller's environment. `up --json` reports `seed` as `ran` or `current`.

A seed that exits nonzero, or outlives `timeout_seconds`, refuses with `DATA_SEED_FAILED`: the stack
stays up, its data may be partly applied, and the next `up` runs it again, so write it to be rerun.
The refusal names the exit status and ends with the last of the seed's stderr, bounded and with
secret-looking assignments redacted.
When Docker cannot say when the volumes were created, `up` refuses with `DATA_SEED_UNAVAILABLE`
rather than guess. `seed` requires `resettable_volumes`, because those volumes tell cockpit the data
is gone. To seed from inside the stack, see
[Compose patterns](compose-patterns.md#seed-or-restore-data).

Applying a reset wipes data. An agent may run `reset --apply` where `[environment] seed` is declared
and no widening is unsynced; otherwise it is refused (`RESET_CONFIRMATION_REQUIRED`) and a person
runs `reset --apply` (which records the step), then `npx --no cockpit approve` in a terminal outside the agent and
answers y. The plain `reset` preview still deletes nothing. The next `up` seeds again.

```sh human-only: resets data and requires the declared local stack
./node_modules/@b00dea/cockpit/bin/cockpit.mjs up --config cockpit.toml
./node_modules/@b00dea/cockpit/bin/cockpit.mjs reset --config cockpit.toml --json
./node_modules/@b00dea/cockpit/bin/cockpit.mjs reset --config cockpit.toml --apply
npx --no cockpit approve
./node_modules/@b00dea/cockpit/bin/cockpit.mjs up --config cockpit.toml
```

**Test users.** cockpit has no user model; the product's seed creates them. Give each a stable
synthetic ID such as `auth-admin`, a role, one operation it must be allowed and one it must be
denied. Stable IDs let a re-seed update the same rows, and the pair proves the roles work, not only
that a sign-in succeeded. The shipped `cockpit-setup` skill carries an on-demand reference
(`references/test-data-and-personas.md`).

**Fixture hygiene.** These rules come from seeders that broke in real use:

- Seed through the product's own writers, not raw inserts, so derived fields and constraints hold.
- A re-seed restores only the fields a fixture names. Name every field a test changes, or the next
  run fails its own precondition. Unset fields rather than writing null.
- Seed the settled state a test needs. Default column values can read as work in flight and disable
  the interface.
- Before a seed writer runs, assert that every database and service target is local. A development
  fixture is no permission to reach a shared or non-local environment.
- Resolve a sibling fixture path by probing the declared sibling root and a documented fallback;
  never embed one checkout layout as a constant.
- Clean up by ownership, never by time window.

## Health and evidence

`preflight` is the blocking gate; `doctor` reports the same checks. Neither repairs anything, runs
`sync`, seeds data or advances lifecycle progress. Before the first bring-up (`STATE_UNSEEDED`),
while the stack sleeps, when every session that held it has ended, or when a session holds it but it
cannot be read (`STACK_NOT_RUNNING`), when Docker cannot be reached or cannot list the stack's services
(`RUNTIME_UNAVAILABLE`; the machine-floor checks, which Docker measures, then do not apply either), and for a cockpit with no runtime (`ENVIRONMENT_NOT_DECLARED`, `doctor`
only), both still run every check that needs no running stack and report the rest as not
applicable, named on one `CHECKS_NEED_RUNNING_STACK` info line rather than as errors; `preflight`
never passes in those states. A check can pass,
fail, be unavailable, or not apply, and an unavailable required check never becomes a pass because
another succeeded. Host capacity and runtime health need complete results from processes cockpit
itself ran.

`doctor` exits 0 with a report whenever it can read `cockpit.toml`, whatever the verdict, and 2 when
the configuration is missing or invalid. A script gates on `.result.verdict` from `doctor --json`,
or runs `preflight` or `check`, which exit nonzero on a failure; doctor's summary says so whenever
the verdict is not pass. `--json` carries the checks, declarations, override
inspection and whether the generated files are current.

What the checks compare:

- **Git remotes.** A declared sibling remote is compared with the remote selected by that checkout's
  branch upstream; cockpit does not rewrite remotes. With no upstream there is nothing to compare,
  and the result says so. A missing or diverged upstream blocks the gate. A `remote` that is a local
  path is still cloned by `setup`, but `preflight` refuses it: declare the hosted https or ssh
  remote, or remove `remote` and set `acquire = "none"`.
- **Surfaces.** Generated files must match the ownership manifest and stay within the guide line cap
  and the built-in skill caps; missing or edited ones block health. Whether each harness
  enforces the files is in the [capability matrix](capability-matrix.md).
- **Grants.** Directory grants are checked when a sibling other than the cockpit's own directory is declared.
- **Mounts and ports.** Declared binds must match the current mounts exactly; no bind mounts passes
  as an exact empty comparison. Health on a running stack rechecks the retained lease, container
  identities, mounts and published listeners without reserving sockets. Compose reports a `::`
  publication beside each `0.0.0.0` one, and some runtimes forward only IPv4 loopback, so the `::`
  row need not listen while its `0.0.0.0` twin does; a listener on a leased port nothing publishes
  is the stack's when the session holding the stack started it, and a warning otherwise
  ([Host processes on leased ports](#host-processes-on-leased-ports)).
- **Capacity.** Cold-start timing applies only to services `up` actually started. The disk floor
  compares current free space with an explicitly declared machine floor; without that declaration,
  host-floor checks do not apply.

**Logs.** `logs` shows `docker compose logs` for one declared service of this checkout's stack, with
secrets redacted, defaulting to `--tail 100 --since 15m`.

### Work on one service

`ps`, `restart`, `rebuild` and `exec` act on one service of this checkout's own running stack,
started by `up` from this checkout; after `down` they refuse and name `up`.

- `ps` lists every service with its container state, health and status; a service with no container
  is `absent`.
- `restart --service <name>` restarts the container in place, without its dependents, then waits for
  it as `up` does and reports its last log lines when it does not become healthy. A
  [job](#jobs-that-run-once) runs again.
- `rebuild --service <name>` builds the image, replaces the container and waits the same way, for a
  change baked into the image. It also works on a stack whose start stopped at that service, and
  records the new container so `preflight` follows it.
- `exec --service <name> -- <command> [args...]` runs the command inside the container and exits
  with its status. It gets a terminal only when cockpit runs in one.

What the guard admits for these is in
[Cockpit commands an agent can run](safety-and-autonomy.md#cockpit-commands-an-agent-can-run).
