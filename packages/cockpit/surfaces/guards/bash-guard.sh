#!/usr/bin/env bash
# These bytes are committed and identical on every clone. This machine's handler identity lives in
# the ignored file `cockpit sync` writes beside them; the application authenticates it before
# resolving policy, so a missing, foreign or stale file refuses every guarded call.
set -fuo pipefail
config='__COCKPIT_GUARD_CONFIG__'
__COCKPIT_GUARD_RECOVERY__
source_path="${BASH_SOURCE[0]:-}"
case "$source_path" in
    */*) guards="${source_path%/*}" ;;
    *) guards=. ;;
esac
# The hook's check passes the root it verified, which a linked directory cannot move.
if [ -n "${COCKPIT_GUARD_CHECKED_ROOT:-}" ]; then
    # One check serves every cockpit on the machine; one from another release may hand this script other values.
    # 2 marks a linked worktree judged by its main checkout's guard, which judges it as it judges every checkout of its repository.
    if [ "${COCKPIT_GUARD_CHECK_PROTOCOL:-}" != 1 ] && [ "${COCKPIT_GUARD_CHECK_PROTOCOL:-}" != 2 ]; then
        printf 'cockpit guard: the check below ~/.cockpit/guards is from another cockpit release than this guard script, so shell commands, file edits and writes, and restricted MCP tools under Claude Code are refused. A person runs cockpit sync in this cockpit in a terminal.\n' >&2
        exit 2
    fi
    root=$COCKPIT_GUARD_CHECKED_ROOT
elif ! root=$(cd -P -- "$guards/../.." && pwd -P); then
    printf 'cockpit guard: cannot resolve the cockpit checkout above %s, so shell commands, file edits and writes, and restricted MCP tools under Claude Code are refused. ' "$guards" >&2
    cockpit_guard_recovery '' "$config"
    exit 2
fi
local_file="$root/.cockpit/local/guard-identity"
# A checked run is handed the identity text the hook's check hashed, and never reads the file again: one
# created after the check would be unchecked.
if [ -n "${COCKPIT_GUARD_CHECKED_ROOT:-}" ]; then identity_text=${COCKPIT_GUARD_CHECKED_IDENTITY-}
else { identity_text=$(< "$local_file"); } 2>/dev/null || identity_text=''
fi
format='' node='' handler='' identity=''
if ! { IFS= read -r format && IFS= read -r node && IFS= read -r handler && IFS= read -r identity; } <<< "$identity_text" \
    || [ "$format" != 'cockpit-guard-local/v1' ] || [ -z "$node" ] || [ -z "$handler" ] || [ -z "$identity" ]; then
    printf 'cockpit guard: %s is missing, unreadable or from another cockpit version. It records the Node executable and cockpit handler on this machine, which committed files cannot carry, so shell commands, file edits and writes, and restricted MCP tools under Claude Code are refused until it exists. ' "$local_file" >&2
    cockpit_guard_recovery "$root" "$config"
    exit 2
fi
if [ ! -x "$node" ] || [ ! -r "$handler" ]; then
    printf 'cockpit guard: the Node executable %s or cockpit handler %s recorded in %s is gone (Node or cockpit was moved or reinstalled), so shell commands, file edits and writes, and restricted MCP tools under Claude Code are refused. ' "$node" "$handler" "$local_file" >&2
    cockpit_guard_recovery "$root" "$config"
    exit 2
fi
# Node runs before any check of the application's, so code written into it runs as the guard: an agent rewrote the
# Node sync bound through a hard link it made inside the roots, and a package manager can re-point the link sync named.
# The file must still be the one sync recorded: same inode, size and link count, and the same modification and change
# times, which a write, a new name or a replacement moves. stat comes from the system's own directories, not the session's
# search path.
pattern='"nodeStat":"([0-9]+( [0-9]+){4})"'
recorded=''
[[ $identity =~ $pattern ]] && recorded=${BASH_REMATCH[1]}
case ${OSTYPE:-} in
    darwin*) current=$(/usr/bin/stat -L -f '%i %z %l %m %c' -- "$node" 2>/dev/null) || current='' ;;
    *) current=$(command -p stat -L -c '%i %s %h %Y %Z' -- "$node" 2>/dev/null) || current='' ;;
esac
if [ -z "$recorded" ]; then
    printf 'cockpit guard: %s records no fingerprint of the Node it runs, as one another cockpit version wrote does not, so shell commands, file edits and writes, and restricted MCP tools under Claude Code are refused. ' "$local_file" >&2
    cockpit_guard_recovery "$root" "$config"
    exit 2
fi
if [ "$current" != "$recorded" ]; then
    printf 'cockpit guard: the Node the guard runs, %s, changed since sync recorded it (rewritten, replaced, upgraded or given another name), so shell commands, file edits and writes, and restricted MCP tools under Claude Code are refused. ' "$node" >&2
    cockpit_guard_recovery "$root" "$config"
    exit 2
fi
export COCKPIT_GUARD_IDENTITY="$identity" COCKPIT_GUARD_ROOT="$root"
# Ambient Node options can execute code before the authenticated application starts.
unset NODE_OPTIONS NODE_PATH
exec "$node" "$handler" guard-evaluate "$@"
