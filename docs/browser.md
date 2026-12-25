# Give agents a browser

cockpit does not drive a browser. This recipe gives agents one with settings cockpit already has: each
checkout gets its own clean browser, agents sign in as test users, and a person's own browser stays out
of reach. It uses [agent-browser](https://agent-browser.dev), a command-line tool that works the same in
every agent tool.

## 1. Install the tool

```sh
npm install -g agent-browser
agent-browser install
```

Every session starts signed out and shares nothing with another, like a private window. By default each
one is a full Chrome. To use several at once, set `AGENT_BROWSER_EXECUTABLE_PATH=<path>` to the headless
Chromium that `npx playwright install chromium` downloads, which needs far less memory and has no window.
The same variable takes Brave or another Chromium browser.

## 2. Open it as a test user

Have the product's own script sign each seeded test user in and save the state to an ignored folder, as
in `.auth/admin.json` ([test users](environment.md#demo-data-test-users-and-roles)). Agents then open the
browser through a script, so none of them reads a saved sign-in. This one is `scripts/browser-as.sh`, for
a product that declares `bases = { WEB_PORT = 3000 }` under `[ports]`:

```sh
#!/bin/sh
# Opens this checkout's browser signed in as a test user: scripts/browser-as.sh <user> [path]
set -eu
state="$PWD/.auth/$1.json"
test -f "$state" || { echo "no saved sign-in for $1: run the product's own sign-in script" >&2; exit 1; }
url="${COCKPIT_ENTRYPOINT_WEB_PORT:?start the agent with cockpit session}"
session="$(agent-browser session id --scope worktree --prefix "$1")"
agent-browser --session "$session" --state "$state" open "${url%/}${2:-/}"
echo "next: agent-browser --session $session snapshot -i"
```

The session name comes from the worktree and the user, so parallel agents, and two users in one test,
never share a browser.

## 3. Keep sign-ins and your own browser out of reach

```toml
[guards]
secret_paths = [".auth"]
deny = [
  { contains = ["--auto-connect"], reason = "It opens a person's own signed-in browser", fix = "scripts/browser-as.sh <test user>" },
  { contains = ["--profile", "Default"], reason = "It copies a person's own browser profile", fix = "scripts/browser-as.sh <test user>" },
  { contains = ["--profile=Default"], reason = "It copies a person's own browser profile", fix = "scripts/browser-as.sh <test user>" },
  { contains = ["--extension=chrome"], reason = "It opens a person's own signed-in browser", fix = "scripts/browser-as.sh <test user>" },
]
```

The guard then refuses a command that names a saved sign-in or attaches to your browser, and allows the
rest. List each of your browser profiles by name. The guard reads the command, not what a script does
inside, so review `browser-as.sh` as you would a hook. A browser extension that an agent tool brings
itself is that tool's setting, not a command the guard sees.

## 4. Tell agents about it

Add a skill as an [overlay](extending.md#write-an-overlay), in
`cockpit/overlays/skills/use-the-browser/SKILL.md`:

```markdown
---
name: use-the-browser
description: Use when a change has a visible effect, or a page must be opened, clicked through or inspected.
---

1. Run `scripts/browser-as.sh <test user> <path>`; it prints the session name.
2. Read the page with `agent-browser --session <name> snapshot -i`, act, and read it again.
3. Check `agent-browser --session <name> errors` and `console` before calling a page good.
4. Finish with `agent-browser --session <name> close`.

Run `agent-browser skills get core` once for the full command guide.
```

## Borrow a real sign-in for one site

For a page only a real account can open, a person makes the copy; an agent is refused. Turn on remote
debugging at `chrome://inspect/#remote-debugging`, then keep one site's cookies and drop the rest:

```sh human-only: reads the person's own signed-in browser
agent-browser --auto-connect state save .auth/all.json
jq --arg h example.com '.cookies |= map(select(.domain | ltrimstr(".") | . == $h or endswith("." + $h))) | .origins |= map(select(.origin | sub("^https?://"; "") | . == $h or endswith("." + $h)))' .auth/all.json > .auth/borrowed.json
rm .auth/all.json
```

`scripts/browser-as.sh` opens only the product, so open the site with `agent-browser --state` yourself, and
delete `.auth/borrowed.json` when done. A site can tie a sign-in to the device it was made on, as Google
does in Chrome on Windows; a copy of one stops working.

## Prove a change

What an agent saw is evidence, not proof. Put the journeys that matter in the product's Playwright tests
and declare them as a [`[testing]` gate](work-and-grading.md#choose-the-proving-test-tier). Run those in
more than one engine:

| Playwright project | Stands for |
|---|---|
| `chromium` | Chrome, Edge, Brave and other Chromium browsers |
| `webkit` | Safari, closely; Playwright drives its own WebKit build, not Safari |
| `firefox` | Firefox |

Use a real engine for this. Lightweight ones such as Obscura and Kitesurf are quick at reading pages, but
both clicked a button that an open dialog covered when tried on 2026-12-25, so a test can pass on a page
nobody can use.
