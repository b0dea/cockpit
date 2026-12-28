/**
 * Owns bringing one checkout up to its upstream, the way a careful person would: fetch, then
 * fast-forward the branch that is checked out, and nothing else. It never merges, rebases,
 * stashes, switches branch or touches a modified file; a checkout it cannot fast-forward cleanly
 * is left exactly as it was and reported with the reason. That is what makes it safe to run
 * unprompted: the only change it can make is one `git merge --ff-only` would make, and in the cockpit
 * itself, one the guard would let an agent make with it. Judging a checkout and moving it are two steps, so a
 * caller can judge every checkout before the first one moves.
 */
import { formatShellCommand } from '../fix-catalogue.js'
import { parseGitBranchStatus, type GitBranchStatus } from './git-observation.js'
import type { DeclaredPullCheck, PullCheckRefusal } from './pull-check.js'
import type { GitRun, GitRunner } from './sibling-checkouts.js'

export type PullRow =
    | Readonly<{ state: 'advanced'; path: string; branch: string; upstream: string; from: string; to: string; commits: number }>
    | Readonly<{ state: 'current'; path: string; branch: string; upstream: string; ahead: number }>
    // `blocked` when something stands in the way; a branch that follows nothing is a choice, not a problem.
    | Readonly<{ state: 'skipped'; path: string; reason: string; fix: string; blocked: boolean }>
    // The declared check did not pass `to`, so the checkout still stands at `from`.
    | Readonly<{ state: 'refused'; path: string; branch: string; upstream: string; from: string; to: string; fix: string }> & PullCheckRefusal

/** A checkout that would move, and the move itself. */
type PendingMove = Readonly<{ state: 'pending'; fastForward: () => Promise<PullRow> }>

// Keys that make fetch or merge spawn a command the repository's own configuration names. Agents cannot
// write under `.git`, so this is defence in depth. Git lower-cases section and variable names in its output.
const COMMAND_KEYS = /^(?:core\.(?:sshcommand|askpass|gitproxy)|credential\.(?:.+\.)?helper|remote\..+\.(?:uploadpack|receivepack))$/

async function commandBearingKey(git: GitRunner, path: string): Promise<string | undefined | Readonly<{ reason: string }>> {
    const listed = await git.run(path, 'pull:config', ['config', '--list', '--name-only'])
    if (listed.kind !== 'complete') return { reason: `its Git configuration could not be read (${listed.detail})` }
    return listed.stdout.split('\n').find(key => COMMAND_KEYS.test(key))
}

async function branchStatus(git: GitRunner, path: string): Promise<GitBranchStatus | Readonly<{ reason: string }>> {
    const status = await git.run(path, 'pull:status', ['status', '--porcelain=v2', '--branch', '--untracked-files=no'])
    if (status.kind !== 'complete') return { reason: `git status failed (${status.detail})` }
    const parsed = parseGitBranchStatus(status.stdout)
    return parsed.kind === 'complete' ? parsed : { reason: parsed.reason }
}

/**
 * The filter drivers the upstream's attributes name that the repository's own configuration does
 * not define. cockpit's Git reads no global configuration, where `git lfs install` puts its driver,
 * and a checkout through an undefined filter writes the stored pointer silently, with no error.
 */
async function unconfiguredFilters(git: GitRunner, path: string, commit: string): Promise<readonly string[] | Readonly<{ reason: string }>> {
    const named = await git.run(path, 'pull:filters', ['grep', '-h', '-o', '-I', '-E', 'filter=[^[:space:]]+', commit, '--', ':(glob)**/.gitattributes'])
    // grep exits 1 when nothing matches.
    if (named.kind !== 'complete') return named.exitCode === 1 ? [] : { reason: `its attributes could not be read (${named.detail})` }
    const drivers = [...new Set(named.stdout.split('\n').map(line => line.trim().slice('filter='.length)).filter(Boolean))]
    // One call lists every filter variable; git exits 1 when there are none. Section and variable
    // names are lower-cased in the output, the driver (subsection) keeps its case.
    const configured = await git.run(path, 'pull:filter-drivers', ['config', '--get-regexp', '^filter\\.'])
    if (configured.kind !== 'complete' && configured.exitCode !== 1) return { reason: `its Git configuration could not be read (${configured.detail})` }
    const defined = new Set<string>()
    for (const line of configured.kind === 'complete' ? configured.stdout.split('\n') : []) {
        const match = /^filter\.(.+)\.(smudge|process)(?:\s|$)/.exec(line)
        if (match) defined.add(match[1]!)
    }
    return drivers.filter(driver => !defined.has(driver))
}

/**
 * The linked worktrees of the repository at `path`, the main checkout among them, whose directory is still there; none
 * where there is no repository.
 */
export async function worktreesOf(git: GitRunner, path: string): Promise<readonly string[]> {
    const listed = await git.run(path, 'pull:worktrees', ['worktree', 'list', '--porcelain', '-z'], { stdoutLimitBytes: 1_048_576 })
    if (listed.kind !== 'complete') return []
    return listed.stdout.split('\0\0').map(entry => entry.split('\0').filter(Boolean))
        .filter(fields => !fields.some(field => field === 'bare' || /^prunable(?: |$)/.test(field)))
        .flatMap(fields => fields[0]?.startsWith('worktree ') ? [fields[0].slice('worktree '.length)] : [])
}

/** Fetches for one pull: checkouts that share an object store and a remote share the fetch, and one store runs one at a time. */
export function sharedFetches(git: GitRunner, storeOf: (path: string) => string): (path: string, branch: string) => Promise<GitRun> {
    const fetched = new Map<string, Promise<GitRun>>()
    const last = new Map<string, Promise<unknown>>()
    return async (path, branch) => {
        const remote = await git.run(path, 'pull:remote', ['config', '--get', `branch.${branch}.remote`])
        const store = storeOf(path)
        const key = JSON.stringify([store, remote.kind === 'complete' ? remote.stdout : path])
        if (!fetched.has(key)) {
            const run = () => git.run(path, 'pull:fetch', ['fetch', '--quiet', '--prune'], { timeoutMs: 120_000, remote: true })
            const next = (last.get(store) ?? Promise.resolve()).then(run, run)
            last.set(store, next)
            fetched.set(key, next)
        }
        return fetched.get(key)!
    }
}

/**
 * Fetches the checkout at `path` and decides whether it may fast-forward, moving nothing. `guardFiles` lists the guard files
 * and agent settings a commit would change there, or says why it could not; a fast-forward that changes any is left to a
 * person, as the guard leaves the same `git merge`. `check` is the project's own judgement of the commit, asked last.
 */
export async function prepareFastForward(git: GitRunner, path: string, { fetch, guardFiles, check }: Readonly<{
    fetch: (path: string, branch: string) => Promise<GitRun>
    guardFiles?: ((commit: string) => Promise<readonly string[] | Readonly<{ reason: string }>>) | undefined
    check?: DeclaredPullCheck | undefined
}>): Promise<PullRow | PendingMove> {
    const shell = (...args: string[]) => formatShellCommand(['git', '-C', path, ...args])
    const skipped = (reason: string, fix: string, blocked = true): PullRow => ({ state: 'skipped', path, reason, fix, blocked })
    const before = await branchStatus(git, path)
    if ('reason' in before) return skipped(`it is not a readable Git checkout: ${before.reason}`, `inspect it with ${shell('status')}`)
    if (before.revision === '(initial)') return skipped('it has no commits yet', `commit in it, or ignore it until it has a history`)
    if (before.branch === '(detached)') return skipped('HEAD is detached, so there is no branch to move', `check out a branch with ${shell('switch', '<branch>')} if it should follow one`, false)
    if (before.upstream === null) return skipped(`branch ${before.branch} tracks no upstream`, `set one with ${shell('branch', '--set-upstream-to', '<remote>/<branch>')} if it should follow one`, false)
    const command = await commandBearingKey(git, path)
    if (typeof command === 'object') return skipped(command.reason, `inspect it with ${shell('config', '--list')}`)
    if (command !== undefined) return skipped(`its Git configuration sets ${command}, which would run a command during the fetch`,
        `review ${shell('config', '--list', '--show-origin')}; if you trust the setting, run ${shell('fetch')}, then ${check
            // The upstream can move between the check and the merge, so both name the commit read once.
            ? `${shell('rev-parse', '--verify', '@{upstream}^{commit}')} for the id of the commit it fetched, and with that id as <commit> run ${
                check.line(path, before.revision, '<commit>')}, and only if it exits 0 ${shell('merge', '--ff-only', '<commit>')}`
            : shell('merge', '--ff-only', '@{upstream}')} in a call of its own`)
    const fetched = await fetch(path, before.branch)
    if (fetched.kind !== 'complete') {
        return skipped(`fetching ${before.upstream} failed (${fetched.detail})`,
            `run ${shell('fetch')} yourself to see why; cockpit signs in with your own Git configuration but never prompts, so a remote that asks for a password needs a credential helper, for example gh auth setup-git`)
    }
    const after = await branchStatus(git, path)
    if ('reason' in after) return skipped(`it could not be read after fetching: ${after.reason}`, `inspect it with ${shell('status')}`)
    const upstream = after.upstream ?? before.upstream
    if (!after.adjacencyReported) return skipped(`${upstream}, which ${after.branch} tracks, no longer exists`,
        `push the branch to recreate it, or stop tracking it with ${shell('branch', '--unset-upstream')}`)
    if (after.behind === 0) return { state: 'current', path, branch: after.branch, upstream, ahead: after.ahead }
    // The commit is named once, so what is merged is what was judged.
    const target = await git.run(path, 'pull:target', ['rev-parse', '--verify', '@{upstream}^{commit}'])
    if (target.kind !== 'complete') return skipped(`${upstream} could not be read (${target.detail})`, `inspect it with ${shell('log', '-1', '@{upstream}')}`)
    const to = target.stdout
    // A remedy that brings the commit in by hand passes the declared check first, and then names the commit it passed.
    const checkFirst = check ? `run ${check.line(path, after.revision, to)}, and only if it exits 0: ` : ''
    const fetchFirst = check ? checkFirst : `run ${shell('fetch')}, then `
    const merge = shell('merge', '--ff-only', check ? to : '@{upstream}')
    if (after.ahead > 0) return skipped(`${after.branch} has diverged from ${upstream} (${after.behind} behind, ${after.ahead} ahead)`,
        `${checkFirst}reconcile it by hand, for example with ${shell('rebase', check ? to : upstream)}; cockpit only fast-forwards`)
    if (after.trackedDirtyCount > 0) return skipped(`${after.branch} is ${after.behind} behind ${upstream}, but ${after.trackedDirtyCount} tracked file(s) are modified`,
        `commit or stash the changes (see ${shell('status', '--short')}), then run pull again; cockpit never moves a checkout with work in it`)
    const filters = await unconfiguredFilters(git, path, to)
    if ('reason' in filters) return skipped(filters.reason, `inspect it with ${shell('check-attr', '-a', '--', '<path>')}`)
    if (filters.length > 0) return skipped(`it uses the Git filter ${filters.join(', ')} (Git LFS, for one), which is configured only outside the repository, `
        + 'so a fast-forward here would check out its placeholder files instead of their content', `${fetchFirst}${merge} in a call of its own`)
    const guarded = await guardFiles?.(to) ?? []
    if ('reason' in guarded) return skipped(guarded.reason, `${checkFirst}run ${merge} yourself after reviewing it`)
    if (guarded.length > 0) return skipped(`${upstream} changes ${guarded.length} guard file(s) or agent setting(s) here, ${guarded[0]} among them, which every guarded call rests on`,
        `${checkFirst}a person reviews them, runs ${merge} and then cockpit sync, in a terminal outside the agent`)
    const refusal = await check?.run(path, after.revision, to)
    if (check && refusal) return { state: 'refused', path, branch: after.branch, upstream, from: after.revision, to, ...refusal,
        fix: `do not merge, build or lint that commit: read it where it is with ${shell('log', '-p', `${after.revision}..${to}`)}, have ${upstream} corrected, then run pull again; `
            + `where the check itself is at fault, correct it, trying it with ${check.line(path, after.revision, to)}` }
    return { state: 'pending', fastForward: async () => {
        // Other checkouts were fetched and checked since this one was read, long enough for someone to work in it.
        const now = await branchStatus(git, path)
        if ('reason' in now || now.branch !== after.branch || now.upstream !== after.upstream || now.revision !== after.revision || now.trackedDirtyCount > 0) {
            return skipped('it changed while the checkouts were fetched and checked', `see ${shell('status')}, then run pull again`)
        }
        const merged = await git.run(path, 'pull:fast-forward', ['merge', '--ff-only', '--quiet', to], { timeoutMs: 120_000 })
        if (merged.kind !== 'complete') return skipped(`fast-forwarding ${after.branch} to ${upstream} failed (${merged.detail})`,
            `run ${merge} yourself to see what is in the way`)
        const head = await git.run(path, 'pull:head', ['rev-parse', 'HEAD'])
        return { state: 'advanced', path, branch: after.branch, upstream, from: after.revision,
            to: head.kind === 'complete' ? head.stdout : 'unknown', commits: after.behind }
    } }
}
