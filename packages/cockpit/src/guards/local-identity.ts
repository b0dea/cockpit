// Owns the machine-local guard identity file: its path, its bytes, how `sync` writes it and which
// installed cockpit it may name.
// Tracked guard bytes must be identical on every clone, so everything that names this machine
// (the Node path, the installed cockpit module, root and configuration inode numbers) lives here,
// in a directory that ignores itself. It decides nothing: the guard application authenticates the
// file against the running process and the published surfaces before any policy is resolved.
import { exactKeys } from '../exact-keys.js'
import { createHash, randomBytes } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { lstat, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'

import { readBoundedFile } from '../bounded-read.js'
import { readBoundedInput, RECORDED_CONFIG_PATH } from '../config/load.js'
import { errorCause, hasErrorCode } from '../environment/contract.js'

export interface GuardHandlerIdentity {
    readonly root: string
    // No device number: macOS reassigns the APFS Data volume's on every boot, which held every agent
    // until a person ran sync. The canonical path and inode still tell a replaced checkout apart.
    readonly rootInode: string
    readonly configPath: string
    readonly configSha256: string
    readonly configInode: string
    /** The digest of the overlay source files that configuration names, whose text it does not hold. */
    readonly overlaysSha256: string
    /**
     * The Node the hook runs, by the path the search path of the sync that wrote this names it, so the same path serves
     * a terminal and an agent tool whatever their own search paths hold.
     */
    readonly node: string
    /** The digest of the Node file sync ran, only to spare the guard re-hashing it while its fingerprint holds. */
    readonly nodeSha256: string
    readonly nodeFingerprint: string
    /**
     * The Node file as the guard script checks it before running it, from {@link nodeStatLine}. The script runs Node before
     * any check of the application's, so a Node rewritten through a hard link an agent made, or a link a package manager
     * re-pointed, ran agent code as the guard; one that changed in any way holds every call until a person syncs.
     */
    readonly nodeStat: string
    readonly module: string
    readonly moduleSha256: string
}

export const GUARD_LOCAL_PATHS = Object.freeze({
    directory: '.cockpit/local',
    identity: '.cockpit/local/guard-identity',
    // The exact configuration the guards were generated from, so a later edit can be compared with it.
    generatedConfig: RECORDED_CONFIG_PATH,
    ignore: '.cockpit/local/.gitignore',
} as const)

// The guard script reads this file with `read` one line at a time, so the layout is lines rather
// than JSON: a format line, the two executables it launches, then the identity the application checks.
export const GUARD_LOCAL_FORMAT = 'cockpit-guard-local/v1'
const FORMAT = GUARD_LOCAL_FORMAT
const LOCAL_FILE_MAX_BYTES = 65_536
export const GUARD_IDENTITY_KEYS = ['root', 'rootInode', 'configPath', 'configSha256', 'configInode', 'overlaysSha256',
    'node', 'nodeSha256', 'nodeFingerprint', 'nodeStat', 'module', 'moduleSha256'] as const satisfies readonly (keyof GuardHandlerIdentity)[]
// The keys a sync wrote before cockpit.toml named overlay files instead of holding their text, and before the guard
// script checked its Node file. An upgrade from such a release first runs the new release's sync against that identity,
// which read it as one no sync recorded and held the unchanged configuration for a person; only the configuration and
// the cockpit it names are read from it (see {@link parseGuardIdentityConfig} and {@link parseGuardIdentityBinding}).
const PREVIOUS_KEYS = [GUARD_IDENTITY_KEYS.filter(key => key !== 'overlaysSha256'), GUARD_IDENTITY_KEYS.filter(key => key !== 'overlaysSha256' && key !== 'nodeStat')]
const IGNORE_BYTES = '# cockpit-owned: machine-local files, written by `cockpit sync`, never committed\n*\n'
const INSTALLED_HANDLER = 'node_modules/@b00dea/cockpit/dist/cli.js'

/**
 * The file at canonical `path` as `stat` prints it on macOS and Linux: inode, size, link count, and modification and
 * change times in whole seconds. A write, a new name or a replacement changes one of them; a change time can only move
 * forward, and the Node's was set when it was installed.
 */
export function nodeStatLine(path: string): string {
    const status = lstatSync(path, { bigint: true })
    return `${status.ino} ${status.size} ${status.nlink} ${status.mtimeNs / 1_000_000_000n} ${status.ctimeNs / 1_000_000_000n}`
}

/** The canonical handler of the cockpit installed under `root`, or undefined when none is installed there. */
export function installedGuardHandler(root: string): string | undefined {
    try { return realpathSync(join(root, INSTALLED_HANDLER)) }
    catch (error) {
        if (hasErrorCode(error, 'ENOENT', 'ENOTDIR')) return undefined
        throw error
    }
}

/** A string field of the package.json at `path`, or undefined when it is unreadable or holds none. */
function packageField(path: string, read: (manifest: Record<string, unknown>) => unknown): string | undefined {
    let value: unknown
    try {
        const bytes = readBoundedFile(path, LOCAL_FILE_MAX_BYTES)
        const manifest = bytes.kind === 'complete' ? JSON.parse(bytes.bytes.toString('utf8')) as unknown : undefined
        if (manifest !== null && typeof manifest === 'object' && !Array.isArray(manifest)) value = read(manifest as Record<string, unknown>)
    } catch (error) {
        // The value only words a message or a hint; without it the caller says less.
        if (!(error instanceof SyntaxError) && !hasErrorCode(error, 'ENOENT', 'ENOTDIR', 'EISDIR', 'EACCES', 'ELOOP', 'EIO')) throw error
    }
    return typeof value === 'string' && /^[0-9A-Za-z.+-]{1,64}$/.test(value) ? value : undefined
}

/** The version of the cockpit copy that holds the handler `handler`, when its package names one. */
export function handlerVersion(handler: string): string | undefined {
    return packageField(join(dirname(dirname(handler)), 'package.json'), manifest => manifest.version)
}

/** The exact cockpit version package.json in `root` pins as a development dependency, when it pins one. */
export function pinnedCockpitVersion(root: string): string | undefined {
    return packageField(join(root, 'package.json'), manifest => {
        const dependencies = manifest.devDependencies
        return dependencies !== null && typeof dependencies === 'object' ? (dependencies as Record<string, unknown>)['@b00dea/cockpit'] : undefined
    })
}

/** The cockpit copy that holds the handler `handler`, named by its version when its package says one. */
export function describeHandler(handler: string): string {
    const version = handlerVersion(handler)
    return version !== undefined ? `@b00dea/cockpit ${version} at ${dirname(dirname(handler))}` : `the cockpit at ${dirname(dirname(handler))}`
}

/**
 * What changed when the cockpit installed under `root` is no longer the handler sync bound the guard to,
 * or undefined while it is, or while none is installed there. A package manager that keeps each version
 * at its own path, as pnpm does, leaves the bound one in place after an upgrade, so its bytes still
 * authenticate and nothing else shows that the install moved on.
 */
export function guardHandlerSuperseded(root: string, bound: string): string | undefined {
    const installed = installedGuardHandler(root)
    if (installed === undefined || installed === bound) return undefined
    // A worktree bound to its main checkout's cockpit, outside the worktree, that later installs the same release
    // itself has not moved on: its guard still runs the cockpit it was bound to. The handler is a small entry module
    // that rarely changes between releases, so its bytes alone do not tell two releases apart; the versions must match too.
    const digest = (path: string) => {
        const read = readBoundedFile(path, 16_777_216)
        return read.kind === 'complete' ? createHash('sha256').update(read.bytes).digest('hex') : undefined
    }
    const outside = relative(root, bound).startsWith('..') || isAbsolute(relative(root, bound))
    try { if (outside && handlerVersion(installed) === handlerVersion(bound) && digest(installed) === digest(bound)) return undefined }
    catch (error) { if (!hasErrorCode(error, 'ENOENT', 'ENOTDIR', 'ELOOP', 'EISDIR')) throw error }
    return `the installed cockpit changed since the guards were generated: sync bound the guard to ${describeHandler(bound)}, and ${describeHandler(installed)} is installed now`
}

function encodeIdentity(identity: object, keys: readonly string[]): string {
    const fields = identity as Readonly<Record<string, string>>
    const ordered = Object.fromEntries(keys.map(key => [key, fields[key]]))
    return `${FORMAT}\n${fields.node}\n${fields.module}\n${JSON.stringify(ordered)}\n`
}

export function encodeGuardLocalIdentity(identity: GuardHandlerIdentity): string {
    return encodeIdentity(identity, GUARD_IDENTITY_KEYS)
}

/** The fields the bytes carry when they are a complete file of exactly `keys`, written as sync writes it, else undefined. */
function parseIdentity(bytes: string, keys: readonly string[]): Readonly<Record<string, string>> | undefined {
    const lines = bytes.split('\n')
    if (lines.length !== 5 || lines[0] !== FORMAT || lines[4] !== '') return undefined
    let value: unknown
    try { value = JSON.parse(lines[3]!) }
    catch (error) {
        if (error instanceof SyntaxError) return undefined // not the format
        throw error
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
    const record = value as Record<string, unknown>
    if (!exactKeys(record, keys) || !keys.every(key => typeof record[key] === 'string')) return undefined
    const fields = record as Record<string, string>
    return fields.node === lines[1] && fields.module === lines[2] && encodeIdentity(fields, keys) === bytes ? fields : undefined
}

/** The exact identity the bytes carry, or undefined when they are not a complete current-format file. */
export function parseGuardLocalIdentity(bytes: string): GuardHandlerIdentity | undefined {
    return parseIdentity(bytes, GUARD_IDENTITY_KEYS) as GuardHandlerIdentity | undefined
}

/** The fields of a file of the current format or one an earlier release wrote, or undefined. */
function parseAnyIdentity(bytes: string): Readonly<Record<string, string>> | undefined {
    let identity: ReturnType<typeof parseIdentity>
    for (const keys of [GUARD_IDENTITY_KEYS, ...PREVIOUS_KEYS]) identity ??= parseIdentity(bytes, keys)
    return identity
}

/** Which cockpit a guard identity binds a root to. */
export type GuardIdentityBinding = Pick<GuardHandlerIdentity, 'root' | 'node' | 'module'>

/**
 * The binding the bytes name, from a current-format file or one an earlier release wrote, or undefined. It says which
 * cockpit a person's approve must run; an agent's bind needs a current-format file, whose digests the guard checks.
 */
export function parseGuardIdentityBinding(bytes: string): GuardIdentityBinding | undefined {
    const identity = parseAnyIdentity(bytes)
    return identity && { root: identity.root!, node: identity.node!, module: identity.module! }
}

/** Which configuration, at which root, a guard identity says was last synced. */
export type GuardIdentityConfig = Pick<GuardHandlerIdentity, 'root' | 'configPath' | 'configSha256'>
    // Undefined from a release that recorded the overlay text in the configuration itself.
    & Readonly<{ overlaysSha256: string | undefined }>

/**
 * The configuration the bytes name, from a current-format file or one an earlier release wrote, or undefined.
 * It says only which configuration was last synced: nothing here binds or runs the Node or handler the file
 * names, which only a current-format file may do. The caller authenticates the bytes against the record sync kept.
 */
export function parseGuardIdentityConfig(bytes: string): GuardIdentityConfig | undefined {
    const identity = parseAnyIdentity(bytes)
    return identity && { root: identity.root!, configPath: identity.configPath!, configSha256: identity.configSha256!, overlaysSha256: identity.overlaysSha256 }
}

type LocalFileObservation = Readonly<{ kind: 'complete'; status: Awaited<ReturnType<typeof lstat>>; bytes: Buffer }>
    | Readonly<{ kind: 'absent' | 'invalid' }>

async function observeLocalFile(path: string): Promise<LocalFileObservation> {
    try {
        const before = await lstat(path)
        if (!before.isFile() || before.isSymbolicLink() || before.size > LOCAL_FILE_MAX_BYTES) return { kind: 'invalid' }
        const read = await readBoundedInput(path)
        if (read.kind !== 'complete' || read.bytes.length > LOCAL_FILE_MAX_BYTES) return { kind: 'invalid' }
        const after = await lstat(path)
        if (!after.isFile() || after.isSymbolicLink() || after.dev !== before.dev || after.ino !== before.ino
            || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) return { kind: 'invalid' }
        return { kind: 'complete', status: after, bytes: read.bytes }
    } catch (error) {
        return hasErrorCode(error, 'ENOENT') ? { kind: 'absent' } : { kind: 'invalid' }
    }
}

async function directoryAt(path: string, create: boolean): Promise<string | undefined> {
    try {
        const status = await lstat(path)
        return status.isDirectory() && !status.isSymbolicLink() ? undefined : `${path} is not a plain directory`
    } catch (error) {
        if (!hasErrorCode(error, 'ENOENT') || !create) return `${path} is unavailable (${(error as NodeJS.ErrnoException).code ?? 'unknown error'})`
    }
    await mkdir(path, { mode: 0o700 })
    return directoryAt(path, false)
}

// Rename replaces a planted symlink at the destination instead of writing through it.
async function replaceFile(directory: string, name: string, bytes: string): Promise<void> {
    const temporary = join(directory, `.${name}.${randomBytes(8).toString('hex')}.tmp`)
    try {
        await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 })
        await rename(temporary, join(directory, name))
    } finally {
        await rm(temporary, { force: true })
    }
}

/**
 * Publish the identity after the tracked surfaces it authenticates, with the configuration text it
 * names written first; the reason names what failed.
 */
export async function writeGuardLocalIdentity(root: string, identity: GuardHandlerIdentity, configText: string): Promise<{ readonly kind: 'complete' } | { readonly kind: 'refusal'; readonly message: string }> {
    return writeCockpitLocalFiles(root, [{ name: basename(GUARD_LOCAL_PATHS.generatedConfig), bytes: configText },
        { name: basename(GUARD_LOCAL_PATHS.identity), bytes: encodeGuardLocalIdentity(identity) }])
}

/** Replace machine-local files under `.cockpit/local`, a directory that ignores itself; the reason names what failed. */
export async function writeCockpitLocalFiles(root: string, files: readonly Readonly<{ name: string; bytes: string }>[]): Promise<{ readonly kind: 'complete' } | { readonly kind: 'refusal'; readonly message: string }> {
    let current: string = GUARD_LOCAL_PATHS.directory
    try {
        const parent = await directoryAt(join(root, '.cockpit'), false)
        if (parent) return { kind: 'refusal', message: parent }
        const directory = join(root, GUARD_LOCAL_PATHS.directory)
        const local = await directoryAt(directory, true)
        if (local) return { kind: 'refusal', message: local }
        current = GUARD_LOCAL_PATHS.ignore
        const ignore = join(root, GUARD_LOCAL_PATHS.ignore)
        const currentIgnore = await observeLocalFile(ignore)
        if (currentIgnore.kind !== 'complete' || currentIgnore.bytes.toString('utf8') !== IGNORE_BYTES) {
            await replaceFile(directory, '.gitignore', IGNORE_BYTES)
        }
        for (const file of files) {
            current = `${GUARD_LOCAL_PATHS.directory}/${file.name}`
            if (!/^[a-z0-9][a-z0-9-]*$/.test(file.name)) return { kind: 'refusal', message: `${current} is not a plain local file name` }
            await replaceFile(directory, file.name, file.bytes)
        }
        return { kind: 'complete' }
    } catch (error) {
        return { kind: 'refusal', message: `${current} could not be written (${errorCause(error)})` }
    }
}
