// Which main checkout a linked worktree belongs to, read from Git's own files as the hook's check reads them, so the
// guard that admits a worktree's bind and the sync that performs it agree with the check that chose the guard.
import { readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'

import { readBoundedFile } from '../bounded-read.js'
import { hasErrorCode } from '../environment/contract.js'
import { lstatIfPresentSync } from '../environment/presence.js'
import { cockpitCommand, formatShellCommand, NPX_APPROVE, oneCommandLine } from '../fix-catalogue.js'
import { guardIdentityRecorded } from './guard-record.js'
import { GUARD_LOCAL_PATHS, handlerVersion, installedGuardHandler, parseGuardIdentityBinding, parseGuardLocalIdentity, pinnedCockpitVersion, type GuardHandlerIdentity, type GuardIdentityBinding } from './local-identity.js'

/**
 * The canonical main checkout of the linked worktree at `worktree`, or undefined when its `.git` file, the worktree's
 * Git directory or the shared `.git` directory do not name one. Git's record in the worktree's Git directory must name
 * the worktree back, so a `.git` file written by hand cannot borrow another checkout's record.
 */
function firstLine(path: string): string | undefined {
    const read = readBoundedFile(path, 4096)
    return read.kind === 'complete' ? read.bytes.toString('utf8').split('\n')[0] : undefined
}

export function linkedWorktreeMainCheckout(worktree: string): string | undefined {
    try {
        const pointer = firstLine(join(worktree, '.git'))
        if (!pointer?.startsWith('gitdir: ') || pointer === 'gitdir: ') return undefined
        const gitDirectory = realpathSync(resolve(worktree, pointer.slice('gitdir: '.length)))
        const back = firstLine(join(gitDirectory, 'gitdir'))
        if (!back || basename(back) !== '.git' || realpathSync(dirname(resolve(gitDirectory, back))) !== realpathSync(worktree)) return undefined
        const common = firstLine(join(gitDirectory, 'commondir'))
        if (!common) return undefined
        const shared = realpathSync(resolve(gitDirectory, common))
        return basename(shared) === '.git' && dirname(gitDirectory) === join(shared, 'worktrees') ? dirname(shared) : undefined
    } catch (error) {
        if (hasErrorCode(error, 'ENOENT', 'ENOTDIR', 'ELOOP', 'EISDIR', 'EACCES')) return undefined
        throw error
    }
}

/**
 * Whether one of Git's worktree records in the main checkout at `main` names a worktree that holds `path`. A worktree
 * deleted without `git worktree remove` keeps its record until Git prunes it; `git worktree remove` takes it along.
 */
export function recordedWorktreeHolds(main: string, path: string): boolean {
    const records = join(main, '.git/worktrees')
    let names: string[]
    try { names = readdirSync(records) } catch (error) { if (hasErrorCode(error, 'ENOENT', 'ENOTDIR')) return false; throw error }
    return names.some(name => {
        let line: string | undefined
        try { line = firstLine(join(records, name, 'gitdir')) }
        catch (error) { if (hasErrorCode(error, 'ENOENT', 'ENOTDIR', 'ELOOP', 'EISDIR', 'EACCES')) return false; throw error }
        if (!line || basename(line) !== '.git') return false
        const below = relative(dirname(resolve(records, name, line)), path)
        return below !== '..' && !below.startsWith('../') && !below.startsWith('/')
    })
}

/**
 * The checkout holding the canonical `path`: the nearest directory at or above it with a `.git` entry, and the main
 * checkout of its repository. That is the checkout itself when the entry is a directory, and for a `.git` file the main
 * checkout `linkedWorktreeMainCheckout` verifies; undefined when there is no entry, or a `.git` file names none.
 */
export function checkoutOf(path: string): Readonly<{ top: string; main: string }> | undefined {
    for (let directory = path; ; directory = dirname(directory)) {
        const entry = lstatIfPresentSync(join(directory, '.git'))
        if (entry?.isDirectory()) return { top: directory, main: directory }
        if (entry) {
            const main = entry.isFile() ? linkedWorktreeMainCheckout(directory) : undefined
            return main === undefined ? undefined : { top: directory, main }
        }
        if (directory === dirname(directory)) return undefined
    }
}

/**
 * The Git directory that holds the branches of the repository a Git command run at `path` acts on, found as Git finds it, so
 * every linked worktree of a repository and every link to one answers the same; and whether `path` is, unlinked, the top of
 * that checkout. Undefined where there is none or a `.git` entry does not say.
 */
export function repositoryOf(path: string): Readonly<{ directory: string; top: boolean }> | undefined {
    try {
        const real = realpathSync(path)
        for (let directory = real; ; directory = dirname(directory)) {
            const entry = join(directory, '.git')
            let found: string | undefined
            if (lstatIfPresentSync(entry)) {
                const pointer = statSync(entry).isFile() ? firstLine(entry) : undefined
                if (pointer === undefined && !statSync(entry).isDirectory() || pointer !== undefined && !pointer.startsWith('gitdir: ')) return undefined
                found = realpathSync(pointer === undefined ? entry : resolve(directory, pointer.slice('gitdir: '.length)))
            // A bare repository, or a directory inside a `.git`, is its own Git directory.
            } else if (['HEAD', 'objects', 'refs'].every(name => lstatIfPresentSync(join(directory, name)))) found = directory
            if (found !== undefined) {
                const common = lstatIfPresentSync(join(found, 'commondir')) ? firstLine(join(found, 'commondir')) : undefined
                return { directory: common === undefined ? found : realpathSync(resolve(found, common)), top: directory === path }
            }
            if (directory === dirname(directory)) return undefined
        }
    } catch (error) {
        if (hasErrorCode(error, 'ENOENT', 'ENOTDIR', 'ELOOP', 'EISDIR', 'EACCES')) return undefined
        throw error
    }
}

/**
 * The guard identity the main checkout of the linked worktree at `worktree` recorded for itself, or undefined when
 * `worktree` is no linked worktree or its main checkout has none.
 */
export function mainCheckoutGuardIdentity(worktree: string): GuardHandlerIdentity | undefined {
    return mainCheckoutIdentity(worktree, parseGuardLocalIdentity)
}

function mainCheckoutIdentity<T extends GuardIdentityBinding>(worktree: string, parse: (bytes: string) => T | undefined): T | undefined {
    const main = linkedWorktreeMainCheckout(worktree)
    if (main === undefined || main === worktree) return undefined
    let read
    try { read = readBoundedFile(join(main, GUARD_LOCAL_PATHS.identity), 65_536) }
    catch (error) { if (hasErrorCode(error, 'ENOENT', 'ENOTDIR', 'ELOOP', 'EISDIR')) return undefined; throw error }
    const identity = read.kind === 'complete' ? parse(read.bytes.toString('utf8')) : undefined
    return identity?.root === main ? identity : undefined
}

/**
 * The guard identity of the linked worktree at canonical `root` that says which cockpit is its guard: its own, where a
 * person's sync recorded it, or else its main checkout's, which judges it until then. Undefined for any other checkout.
 * An identity an earlier release wrote counts, since the approve that upgrades past that release reads it.
 */
export function linkedWorktreeBinding(root: string): GuardIdentityBinding | undefined {
    const main = linkedWorktreeMainCheckout(root)
    if (main === undefined || main === root) return undefined
    return recordedOwnIdentity(root, parseGuardIdentityBinding) ?? mainCheckoutIdentity(root, parseGuardIdentityBinding)
}

/** The guard identity at canonical `root` that names `root` and that sync recorded below the home directory, or undefined. */
function recordedOwnIdentity(root: string, parse: (bytes: string) => GuardIdentityBinding | undefined): GuardIdentityBinding | undefined {
    let read
    try { read = readBoundedFile(join(root, GUARD_LOCAL_PATHS.identity), 65_536) }
    catch (error) { if (!hasErrorCode(error, 'ENOENT', 'ENOTDIR', 'ELOOP', 'EISDIR')) throw error }
    const bytes = read?.kind === 'complete' ? read.bytes : undefined
    const own = bytes && parse(bytes.toString('utf8'))
    return own && own.root === root && guardIdentityRecorded(root, bytes) ? own : undefined
}

/**
 * Whether the canonical `root` is a linked worktree with no guard identity sync recorded there, so another checkout's
 * guard judges it and the cockpit installed in it is no guard's package.
 */
export function unboundLinkedWorktree(root: string): boolean {
    const main = linkedWorktreeMainCheckout(root)
    return main !== undefined && main !== root && recordedOwnIdentity(root, parseGuardLocalIdentity) === undefined
}

/**
 * The approve of the canonical `configPath` a person runs in its linked worktree, as argv, when `npx --no cockpit approve`
 * there would run a cockpit other than the one its guard is bound to: the one installed in the worktree, which an agent can
 * write before anything binds it, so a person's approve ran what the agent put there. Undefined where npx runs the bound one.
 */
export function boundApproveArgv(configPath: string): readonly string[] | undefined {
    const root = dirname(configPath)
    const bound = linkedWorktreeBinding(root)
    if (bound === undefined || installedGuardHandler(root) === bound.module) return undefined
    return [bound.node, join(dirname(dirname(bound.module)), 'bin/cockpit.mjs'), 'approve', '--config', configPath]
}

/** The approve of the canonical `configPath` a person runs in its directory: `npx --no cockpit approve`, or the bound cockpit's. */
export function approveCommandFor(configPath: string): string {
    const bound = boundApproveArgv(configPath)
    return bound ? formatShellCommand(bound) : npxApprove(configPath)
}

function npxApprove(configPath: string): string {
    // approve reads cockpit.toml beside it unless told otherwise.
    const name = basename(configPath)
    return name === 'cockpit.toml' ? NPX_APPROVE : `${NPX_APPROVE} --config ${formatShellCommand([name])}`
}

/** Each lockfile and the install that puts exactly what it pins in place. */
export const LOCKFILE_INSTALLS: readonly (readonly [string, string])[] = [['pnpm-lock.yaml', 'pnpm install --frozen-lockfile'], ['package-lock.json', 'npm ci'],
    ['yarn.lock', 'yarn install --immutable'], ['bun.lock', 'bun install --frozen-lockfile'], ['bun.lockb', 'bun install --frozen-lockfile']]

/**
 * The sync a person runs in the linked worktree configured at canonical `configPath`, where the cockpit its guard is bound to
 * cannot sync it: the worktree installs its own cockpit, or pins another version. Sync binds the guard to the installed copy
 * and refuses to run from another, so the bound cockpit's approve failed there whatever the person answered. It starts with
 * the install where the pinned version is not the one in place. Undefined where the bound cockpit's approve works.
 */
export function ownSyncCommand(configPath: string): string | undefined {
    const root = dirname(configPath)
    const bound = linkedWorktreeBinding(root)
    if (bound === undefined) return undefined
    const [installed, pinned] = [installedGuardHandler(root), pinnedCockpitVersion(root)]
    if (installed === bound.module || installed === undefined && (pinned === undefined || pinned === handlerVersion(bound.module))) return undefined
    const install = installed !== undefined && (pinned === undefined || pinned === handlerVersion(installed)) ? []
        : [LOCKFILE_INSTALLS.find(([file]) => lstatIfPresentSync(join(root, file)))?.[1] ?? 'npm install']
    return oneCommandLine([...install, cockpitCommand('sync', { config: basename(configPath) })])
}

/** What a person runs in the directory of the canonical `configPath` to be asked about a cockpit.toml change that waits for them. */
export function personSyncCommand(configPath: string): string {
    return ownSyncCommand(configPath) ?? approveCommandFor(configPath)
}

/** The same for a step that waits behind that change: approve asks about both, or about the step once the checkout's own sync bound it. */
export function personSyncAndApproveCommand(configPath: string): string {
    const own = ownSyncCommand(configPath)
    return own === undefined ? approveCommandFor(configPath) : oneCommandLine([own, npxApprove(configPath)])
}

/** The command, as argv, that binds the guard of the worktree at `root` through the Node and cockpit package the main checkout's `identity` names. */
export function worktreeBindArgv(root: string, identity: GuardHandlerIdentity): readonly string[] {
    // The launcher of the package the guard's own handler belongs to; the handler path is canonical already.
    return [identity.node, join(dirname(dirname(identity.module)), 'bin/cockpit.mjs'), 'sync', '--config', join(root, relative(identity.root, identity.configPath)), '--bind-worktree']
}

/** The bind of the canonical `root` an agent may run, as argv, while it is a linked worktree no sync has bound and its main checkout has a guard identity. */
export function unboundWorktreeBindArgv(root: string): readonly string[] | undefined {
    const main = unboundLinkedWorktree(root) ? mainCheckoutGuardIdentity(root) : undefined
    return main && worktreeBindArgv(root, main)
}

/**
 * Every other checkout of the repository checked out at the canonical `root`: its main checkout and each linked worktree
 * whose Git record names it back, so a `.git` file written by hand cannot enrol a directory.
 */
export function otherCheckoutsOfRepository(root: string): readonly string[] {
    const main = checkoutOf(root)?.main
    if (main === undefined) return []
    const records = join(main, '.git/worktrees')
    let names: string[]
    try { names = readdirSync(records) } catch (error) { if (hasErrorCode(error, 'ENOENT', 'ENOTDIR')) return []; throw error }
    const tops = names.flatMap(name => {
        let line: string | undefined
        try { line = firstLine(join(records, name, 'gitdir')) }
        catch (error) { if (hasErrorCode(error, 'ENOENT', 'ENOTDIR', 'ELOOP', 'EISDIR', 'EACCES')) return []; throw error }
        if (!line || basename(line) !== '.git') return []
        let top: string
        try { top = realpathSync(dirname(resolve(records, name, line))) }
        catch (error) { if (hasErrorCode(error, 'ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES')) return []; throw error }
        return linkedWorktreeMainCheckout(top) === main ? [top] : []
    })
    return [main, ...tops].filter(top => top !== root)
}
