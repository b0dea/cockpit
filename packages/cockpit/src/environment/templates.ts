import {
    closeSync,
    constants,
    fchmodSync,
    fstatSync,
    fsyncSync,
    ftruncateSync,
    linkSync,
    lstatSync,
    mkdirSync,
    openSync,
    readFileSync,
    readSync,
    realpathSync,
    unlinkSync,
    writeSync,
    type BigIntStats,
} from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { randomBytes, randomUUID } from 'node:crypto'
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path'
import { EnvironmentFile, Sibling, type EnvironmentFile as EnvironmentFileDeclaration } from '../schema.js'
import { readAnchoredBoundedFile } from '../bounded-read.js'
import { checkoutOf } from '../guards/linked-worktree.js'
import { ENVIRONMENT_CODES, OBSERVATION_REASON_BYTE_LIMIT, isCanonicalTimestamp, snapshotJson, type EnvironmentObservation, type JsonSnapshot, type StackId, RefusalError, hasErrorCode } from './contract.js'

const OWNER = 'environment-template-seeding'

export const observationDeclarations = Object.freeze([
    { id: 'environment-key-freshness', owner: OWNER, postures: ['environment'], stages: [{ stage: 'bootstrap', disposition: 'required' }, { stage: 'steady', disposition: 'required' }], code: ENVIRONMENT_CODES.ENVIRONMENT_KEYS_STALE },
    { id: 'secret-file-presence', owner: OWNER, postures: ['environment'], stages: [{ stage: 'bootstrap', disposition: 'required' }, { stage: 'steady', disposition: 'required' }], code: ENVIRONMENT_CODES.ENVIRONMENT_FILE_NOT_FOUND },
    { id: 'sibling-presence', owner: OWNER, postures: ['environment'], stages: [{ stage: 'bootstrap', disposition: 'required' }, { stage: 'steady', disposition: 'required' }], code: ENVIRONMENT_CODES.SIBLING_MISSING },
] as const)

export async function observeSiblingPresence(input: { readonly stackId: StackId; readonly observedAt: string; readonly siblingRoot: string; readonly sibling: unknown }): Promise<EnvironmentObservation> {
    const snapshot = snapshotJson(input)
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) throw new RefusalError('sibling presence input is malformed')
    const owned = snapshot as Readonly<Record<string, JsonSnapshot>>
    const sibling = Sibling.safeParse(owned.sibling)
    if (typeof owned.stackId !== 'string' || !/^stack:[a-f0-9]{64}$/.test(owned.stackId)
        || typeof owned.observedAt !== 'string' || !isCanonicalTimestamp(owned.observedAt)
        || typeof owned.siblingRoot !== 'string' || !isAbsolute(owned.siblingRoot)
        || normalize(owned.siblingRoot) !== owned.siblingRoot || !sibling.success) throw new RefusalError('sibling presence input is malformed')
    const path = resolve(owned.siblingRoot, sibling.data.dir)
    const confined = relative(owned.siblingRoot, path)
    if (confined === '..' || confined.startsWith(`..${sep}`) || isAbsolute(confined)) throw new RefusalError('sibling presence input is malformed')
    let present = false
    try {
        const status = await lstat(path)
        present = status.isDirectory() && !status.isSymbolicLink()
    } catch (error) {
        if (!hasErrorCode(error, 'ENOENT')) throw new RefusalError('sibling presence could not be observed')
    }
    return { code: ENVIRONMENT_CODES.SIBLING_MISSING, owner: OWNER, stackId: owned.stackId as StackId, source: path,
        observed: { state: 'available', value: present, observedAt: owned.observedAt }, expectation: { kind: 'equal', value: true },
        applicability: { state: 'required', posture: 'environment' }, freshness: { state: 'current' }, remedy: 'restore the declared sibling checkout' }
}

const KEYS_REMEDY = 'run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs setup --config <your cockpit.toml> to add the keys the template gained'
const FILE_REMEDY = 'run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs setup --config <your cockpit.toml> to create the missing environment instance from its tracked template'
const DEFAULT_MAX_BYTES = 1024 * 1024
const ENVIRONMENT_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/
const QUOTE_BYTES: ReadonlySet<number> = new Set(Buffer.from('"\'`'))

type EnvironmentFileSide = 'template' | 'instance'
type InspectionCode =
    | typeof ENVIRONMENT_CODES.ENVIRONMENT_FILE_NOT_FOUND
    | typeof ENVIRONMENT_CODES.ENVIRONMENT_FILE_UNREADABLE
    | typeof ENVIRONMENT_CODES.ENVIRONMENT_FILE_TOO_LARGE
    | typeof ENVIRONMENT_CODES.ENVIRONMENT_FILE_MALFORMED
    | typeof ENVIRONMENT_CODES.TEMPLATE_PATH_OUTSIDE_ROOT

export type EnvironmentKeyInspection =
    | {
          kind: 'fresh' | 'stale' | 'absent'
          templatePath: string
          instancePath: string
          requiredKeys: readonly string[]
          presentKeys: readonly string[]
          missingKeys: readonly string[]
          unexpectedKeys: readonly string[]
      }
    | {
          kind: 'unreadable'
          file: EnvironmentFileSide
          path: string
          code: Exclude<InspectionCode, typeof ENVIRONMENT_CODES.ENVIRONMENT_FILE_MALFORMED>
      }
    | {
          kind: 'malformed'
          file: EnvironmentFileSide
          path: string
          line: number
          code: typeof ENVIRONMENT_CODES.ENVIRONMENT_FILE_MALFORMED
      }

interface KeyProjection {
    kind: 'keys'
    keys: readonly string[]
}

type ProjectionFailure =
    | {
          kind: 'unreadable'
          code: Exclude<InspectionCode, typeof ENVIRONMENT_CODES.ENVIRONMENT_FILE_MALFORMED>
      }
    | {
          kind: 'malformed'
          code: typeof ENVIRONMENT_CODES.ENVIRONMENT_FILE_MALFORMED
          line: number
      }

function projectAssignment(leftHandSide: string): string | null {
    let candidate = leftHandSide.trim()
    if (candidate.startsWith('export ')) candidate = candidate.slice('export '.length).trim()
    return ENVIRONMENT_KEY.test(candidate) ? candidate : null
}

// `repeats` accepts a key set twice, as in a file a person adds overrides to: every reader takes the last line. In a
// template it stays an error, since `setup` could generate two values for one key.
async function projectKeys(root: string, path: string, maxBytes: number, repeats: boolean): Promise<KeyProjection | ProjectionFailure> {
    const keys = new Set<string>()
    let bytesRead = 0
    let line = 1
    let leftHandSide = ''
    let assignment = false
    let ignoredLine = false
    // A quoted value may span lines, and a line inside it can look like an assignment of its own. A quote that directly
    // follows a closed one opens again, which also covers triple quotes. A backslash escapes in every style, as the
    // key reader in env-keys.ts has it.
    let beforeValue = true
    let openQuote: number | undefined
    let escaped = false

    function finishLine(): ProjectionFailure | undefined {
        const candidate = leftHandSide.endsWith('\r') ? leftHandSide.slice(0, -1) : leftHandSide
        const trimmed = candidate.trim()
        if (!assignment && !ignoredLine && trimmed !== '' && !trimmed.startsWith('#')) {
            return { kind: 'malformed', code: ENVIRONMENT_CODES.ENVIRONMENT_FILE_MALFORMED, line }
        }
        if (assignment) {
            const key = projectAssignment(candidate)
            if (key === null || !repeats && keys.has(key) || openQuote !== undefined) {
                return { kind: 'malformed', code: ENVIRONMENT_CODES.ENVIRONMENT_FILE_MALFORMED, line }
            }
            keys.add(key)
        }
        line += 1
        leftHandSide = ''
        assignment = false
        ignoredLine = false
        beforeValue = true
        escaped = false
        return undefined
    }

    let handle: Awaited<ReturnType<typeof open>>
    try {
        handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        return {
            kind: 'unreadable',
            code:
                code === 'ENOENT'
                    ? ENVIRONMENT_CODES.ENVIRONMENT_FILE_NOT_FOUND
                    : ENVIRONMENT_CODES.ENVIRONMENT_FILE_UNREADABLE,
        }
    }

    try {
        const opened = await handle.stat({ bigint: true })
        if (!opened.isFile()) return { kind: 'unreadable', code: ENVIRONMENT_CODES.ENVIRONMENT_FILE_UNREADABLE }
        if (opened.size > BigInt(maxBytes)) {
            return { kind: 'unreadable', code: ENVIRONMENT_CODES.ENVIRONMENT_FILE_TOO_LARGE }
        }
        const canonicalPath = await realpath(path)
        const named = await lstat(path, { bigint: true })
        if (
            named.isSymbolicLink() ||
            named.dev !== opened.dev ||
            named.ino !== opened.ino ||
            !isContained(root, canonicalPath)
        ) {
            return { kind: 'unreadable', code: ENVIRONMENT_CODES.TEMPLATE_PATH_OUTSIDE_ROOT }
        }

        const buffer = Buffer.allocUnsafe(64 * 1024)
        while (true) {
            const { bytesRead: count } = await handle.read(buffer, 0, buffer.byteLength, null)
            if (count === 0) break
            bytesRead += count
            if (bytesRead > maxBytes) {
                return { kind: 'unreadable', code: ENVIRONMENT_CODES.ENVIRONMENT_FILE_TOO_LARGE }
            }
            for (let index = 0; index < count; index += 1) {
                const byte = buffer[index]!
                if (byte === 0x0a) {
                    const failure = finishLine()
                    if (failure) return failure
                } else if (!assignment && !ignoredLine && byte === 0x3d) {
                    if (leftHandSide.trim().startsWith('#')) ignoredLine = true
                    else assignment = true
                } else if (!assignment && !ignoredLine) {
                    leftHandSide += String.fromCharCode(byte)
                } else if (openQuote !== undefined) {
                    if (escaped) escaped = false
                    else if (byte === 0x5c) escaped = true
                    else if (byte === openQuote) openQuote = undefined
                } else if (assignment && beforeValue && byte !== 0x20 && byte !== 0x09) {
                    if (QUOTE_BYTES.has(byte)) openQuote = byte
                    else beforeValue = false
                }
            }
        }
    } catch (error) {
        // The unreadable result carries a code, not a cause, because read errors echo environment-file paths.
        return { kind: 'unreadable', code: ENVIRONMENT_CODES.ENVIRONMENT_FILE_UNREADABLE }
    } finally {
        await handle.close()
    }

    if (leftHandSide !== '' || assignment || ignoredLine) {
        const failure = finishLine()
        if (failure) return failure
    }
    return { kind: 'keys', keys: [...keys].sort() }
}

export async function inspectEnvironmentKeys(input: {
    siblingRoot: string
    templatePath: string
    instancePath: string
    maxBytes?: number
}): Promise<EnvironmentKeyInspection> {
    const maxBytes = input.maxBytes ?? DEFAULT_MAX_BYTES
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
        return {
            kind: 'unreadable',
            file: 'template',
            path: input.templatePath,
            code: ENVIRONMENT_CODES.ENVIRONMENT_FILE_TOO_LARGE,
        }
    }

    let canonicalRoot: string
    try {
        const root = await lstat(input.siblingRoot, { bigint: true })
        if (root.isSymbolicLink() || !root.isDirectory()) throw new RefusalError('invalid root')
        canonicalRoot = await realpath(input.siblingRoot)
    } catch {
        // The unreadable result carries the template-path code, not a cause.
        return {
            kind: 'unreadable',
            file: 'template',
            path: input.templatePath,
            code: ENVIRONMENT_CODES.TEMPLATE_PATH_OUTSIDE_ROOT,
        }
    }

    const template = await projectKeys(canonicalRoot, input.templatePath, maxBytes, false)
    if (template.kind !== 'keys') {
        return template.kind === 'malformed'
            ? {
                  kind: 'malformed',
                  file: 'template',
                  path: input.templatePath,
                  line: template.line,
                  code: template.code,
              }
            : { kind: 'unreadable', file: 'template', path: input.templatePath, code: template.code }
    }

    const instance = await projectKeys(canonicalRoot, input.instancePath, maxBytes, true)
    if (instance.kind === 'unreadable' && instance.code === ENVIRONMENT_CODES.ENVIRONMENT_FILE_NOT_FOUND) {
        return {
            kind: 'absent',
            templatePath: input.templatePath,
            instancePath: input.instancePath,
            requiredKeys: template.keys,
            presentKeys: [],
            missingKeys: template.keys,
            unexpectedKeys: [],
        }
    }
    if (instance.kind !== 'keys') {
        return instance.kind === 'malformed'
            ? {
                  kind: 'malformed',
                  file: 'instance',
                  path: input.instancePath,
                  line: instance.line,
                  code: instance.code,
              }
            : { kind: 'unreadable', file: 'instance', path: input.instancePath, code: instance.code }
    }

    const present = new Set(instance.keys)
    const required = new Set(template.keys)
    const missingKeys = template.keys.filter((key) => !present.has(key))
    const unexpectedKeys = instance.keys.filter((key) => !required.has(key))
    return {
        // A key only the instance has is a person's own, such as a tool's token, and nothing here reads it.
        kind: missingKeys.length === 0 ? 'fresh' : 'stale',
        templatePath: input.templatePath,
        instancePath: input.instancePath,
        requiredKeys: template.keys,
        presentKeys: instance.keys,
        missingKeys,
        unexpectedKeys,
    }
}

export async function observeEnvironmentKeys(input: {
    readonly stackId: StackId
    readonly observedAt: string
    readonly siblingRoot: string
    readonly declaration: unknown
}): Promise<readonly EnvironmentObservation[]> {
    const snapshot = snapshotJson(input)
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) throw new RefusalError('environment-key observation input is malformed')
    const owned = snapshot as Readonly<Record<string, JsonSnapshot>>
    const declaration = EnvironmentFile.safeParse(owned.declaration)
    if (!declaration.success || typeof owned.stackId !== 'string' || !/^stack:[a-f0-9]{64}$/.test(owned.stackId)
        || typeof owned.observedAt !== 'string' || !isCanonicalTimestamp(owned.observedAt) || typeof owned.siblingRoot !== 'string') {
        throw new RefusalError('environment-key observation input is malformed')
    }
    const inspection = await inspectEnvironmentKeys({
        siblingRoot: owned.siblingRoot,
        templatePath: resolve(owned.siblingRoot, declaration.data.template),
        instancePath: resolve(owned.siblingRoot, declaration.data.instance),
    })
    const source = inspection.kind === 'unreadable' || inspection.kind === 'malformed' ? inspection.path : inspection.instancePath
    const presence = inspection.kind !== 'absent' && !(inspection.kind === 'unreadable' && inspection.file === 'instance')
    const fresh = inspection.kind === 'fresh'
    return [
        {
            code: ENVIRONMENT_CODES.ENVIRONMENT_KEYS_STALE, owner: OWNER, stackId: owned.stackId as StackId, source,
            observed: inspection.kind === 'unreadable' || inspection.kind === 'malformed'
                ? { state: 'failed', reason: `${inspection.file} environment file could not be projected`, observedAt: owned.observedAt }
                : { state: 'available', value: fresh, observedAt: owned.observedAt },
            expectation: { kind: 'equal', value: true }, applicability: { state: 'required', posture: 'environment' }, freshness: { state: 'current' },
            remedy: KEYS_REMEDY,
        },
        {
            code: ENVIRONMENT_CODES.ENVIRONMENT_FILE_NOT_FOUND, owner: OWNER, stackId: owned.stackId as StackId, source,
            observed: { state: 'available', value: presence, observedAt: owned.observedAt }, expectation: { kind: 'equal', value: true },
            applicability: { state: 'required', posture: 'environment' }, freshness: { state: 'current' }, remedy: FILE_REMEDY,
        },
    ]
}

/** Health admits one row per code; aggregate here so every declaration retains owner-issued evidence. */
export async function observeTemplateHealth(input: {
    readonly stackId: StackId
    readonly observedAt: string
    readonly siblingRoot: string
    /** The siblings root of one sibling, where it lies under another than `siblingRoot`. */
    readonly siblingRootOf?: (dir: string) => string
    readonly siblings: readonly unknown[]
    /** The cockpit's own instances, from `environment.env_files`. */
    readonly cockpit?: Readonly<{ root: string; environmentFiles: readonly EnvironmentFileDeclaration[] }>
}): Promise<readonly EnvironmentObservation[]> {
    const groups = new Map<string, EnvironmentObservation[]>()
    let environmentFileCount = 0
    const add = (observation: EnvironmentObservation) => {
        const group = groups.get(observation.code) ?? []
        group.push(observation)
        groups.set(observation.code, group)
    }
    const addEnvironmentFiles = async (root: string, declarations: readonly EnvironmentFileDeclaration[]) => {
        for (const declaration of declarations) {
            environmentFileCount += 1
            const observations = await observeEnvironmentKeys({ stackId: input.stackId, observedAt: input.observedAt, siblingRoot: root, declaration })
            observations.forEach(add)
        }
    }
    for (const value of input.siblings) {
        const sibling = Sibling.parse(value)
        const siblingRoot = input.siblingRootOf?.(sibling.dir) ?? input.siblingRoot
        add(await observeSiblingPresence({ stackId: input.stackId, observedAt: input.observedAt, siblingRoot, sibling }))
        await addEnvironmentFiles(resolve(siblingRoot, sibling.dir), sibling.environment_files ?? [])
    }
    if (input.cockpit) await addEnvironmentFiles(input.cockpit.root, input.cockpit.environmentFiles)
    if (environmentFileCount === 0) {
        add({
            code: ENVIRONMENT_CODES.ENVIRONMENT_KEYS_STALE, owner: OWNER, stackId: input.stackId,
            source: input.siblingRoot, observed: { state: 'available', value: true, observedAt: input.observedAt },
            expectation: { kind: 'equal', value: true }, applicability: { state: 'required', posture: 'environment' },
            freshness: { state: 'current' }, remedy: KEYS_REMEDY,
        })
        add({
            code: ENVIRONMENT_CODES.ENVIRONMENT_FILE_NOT_FOUND, owner: OWNER, stackId: input.stackId,
            source: input.siblingRoot, observed: { state: 'available', value: true, observedAt: input.observedAt },
            expectation: { kind: 'equal', value: true }, applicability: { state: 'required', posture: 'environment' },
            freshness: { state: 'current' }, remedy: FILE_REMEDY,
        })
    }
    return [...groups.values()].map(group => {
        if (group.length === 1) return group[0]!
        const failures = group.filter(row => row.observed.state !== 'available' || row.observed.value !== true)
        const unreadable = failures.filter(row => row.observed.state !== 'available')
        const bounded = (value: string) => Buffer.byteLength(value) <= OBSERVATION_REASON_BYTE_LIMIT ? value
            : `${Buffer.from(value).subarray(0, OBSERVATION_REASON_BYTE_LIMIT - 3).toString('utf8').replace(/�$/, '')}...`
        return {
            ...group[0]!,
            source: bounded((failures.length > 0 ? failures : group).map(row => row.source).join('; ')),
            observed: unreadable.length > 0
                ? { state: 'failed', reason: bounded(unreadable.map(row => `${row.source}: ${row.observed.state === 'available' ? '' : row.observed.reason}`).join('; ')), observedAt: input.observedAt }
                : { state: 'available', value: failures.length === 0, observedAt: input.observedAt },
        }
    })
}

interface FileIdentity {
    dev: string
    ino: string
    mode: string
    size: string
    mtimeNs: string
    ctimeNs: string
}

interface SeedAuthority {
    siblingRoot: string
    canonicalRoot: string
    source: string
    destination: string
    rootIdentity: FileIdentity
    sourceIdentity: FileIdentity
    /** The instance's directory, or the deepest one above it that exists. */
    destinationParentIdentity: FileIdentity
    /** The directories below that one which the instance needs, outermost first. */
    missingDirectories?: readonly string[]
    /** The main checkout's own instance, where the root lies in a linked worktree and that file exists. */
    mainInstance?: string
}

/** Why a file could not be seeded; `line` and `key` place a fault inside the file, never its text. */
export type EnvironmentSeedRefusal = { kind: 'refusal'; code: SeedRefusalCode; path: string; line?: number; key?: string }

export type EnvironmentSeedPlan =
    | { kind: 'none' }
    | { kind: 'unchanged'; siblingRoot: string; destination: string }
    | EnvironmentSeedRefusal
    | ({ kind: 'ready' } & SeedAuthority)
    /** The instance exists and lacks `missingKeys`, which its template has. */
    | ({ kind: 'append'; destinationIdentity: FileIdentity; missingKeys: readonly string[] } & SeedAuthority)

type InstanceParentCode = typeof ENVIRONMENT_CODES.SETUP_PATH_SYMLINK | typeof ENVIRONMENT_CODES.SETUP_PATH_TYPE_INVALID

type SeedRefusalCode =
    | InspectionCode
    | InstanceParentCode
    | typeof ENVIRONMENT_CODES.TEMPLATE_NOT_FOUND
    | typeof ENVIRONMENT_CODES.TEMPLATE_NOT_TRACKED
    | typeof ENVIRONMENT_CODES.TEMPLATE_IGNORED
    | typeof ENVIRONMENT_CODES.INSTANCE_NOT_IGNORED
    | typeof ENVIRONMENT_CODES.ENVIRONMENT_SEED_PRECONDITION_CHANGED
    | typeof ENVIRONMENT_CODES.ENVIRONMENT_SEED_FAILED

export type EnvironmentSeedResult =
    | { kind: 'none' }
    | { kind: 'created' | 'unchanged'; siblingRoot: string; destination: string }
    | { kind: 'appended'; siblingRoot: string; destination: string; addedKeys: readonly string[] }
    | EnvironmentSeedRefusal

function identityOf(stat: BigIntStats): FileIdentity {
    return {
        dev: stat.dev.toString(),
        ino: stat.ino.toString(),
        mode: stat.mode.toString(),
        size: stat.size.toString(),
        mtimeNs: stat.mtimeNs.toString(),
        ctimeNs: stat.ctimeNs.toString(),
    }
}

function identitiesMatch(left: FileIdentity, right: FileIdentity): boolean {
    return (
        left.dev === right.dev &&
        left.ino === right.ino &&
        left.mode === right.mode &&
        left.size === right.size &&
        left.mtimeNs === right.mtimeNs &&
        left.ctimeNs === right.ctimeNs
    )
}

function sameNode(left: FileIdentity, right: FileIdentity): boolean {
    return left.dev === right.dev && left.ino === right.ino && left.mode === right.mode
}

function isContained(root: string, candidate: string): boolean {
    const path = relative(root, candidate)
    return path === '' || (!path.startsWith(`..${sep}`) && path !== '..' && !isAbsolute(path))
}

async function secureIdentity(path: string): Promise<{
    identity: FileIdentity
    directory: boolean
    file: boolean
    symbolicLink: boolean
}> {
    const stat = await lstat(path, { bigint: true })
    return {
        identity: identityOf(stat),
        directory: stat.isDirectory(),
        file: stat.isFile(),
        symbolicLink: stat.isSymbolicLink(),
    }
}

async function hasSafeComponents(root: string, relativePath: string): Promise<boolean> {
    const parts = relativePath.split('/')
    let current = root
    for (let index = 0; index < parts.length; index += 1) {
        current = join(current, parts[index]!)
        try {
            const component = await secureIdentity(current)
            if (component.symbolicLink || (index < parts.length - 1 && !component.directory)) return false
            const canonical = await realpath(current)
            if (!isContained(root, canonical)) return false
        } catch {
            // Any filesystem failure on a component means it is not safely contained; the caller refuses the path.
            return false
        }
    }
    return true
}

/**
 * The deepest existing directory above `instance` and the names still missing below it, or the first component that is a
 * link or not a directory, by its path below `root`. A gitignored directory is never in a fresh clone.
 */
export async function observeInstanceParent(root: string, instance: string): Promise<
    | { kind: 'directory'; path: string; identity: FileIdentity; missing: readonly string[] }
    | { kind: 'refusal'; code: InstanceParentCode; path: string }
> {
    const names = instance.split('/').slice(0, -1)
    let path = root
    let { identity } = await secureIdentity(root)
    for (const [index, name] of names.entries()) {
        let component: Awaited<ReturnType<typeof secureIdentity>>
        try {
            component = await secureIdentity(join(path, name))
        } catch (error) {
            if (hasErrorCode(error, 'ENOENT')) return { kind: 'directory', path, identity, missing: names.slice(index) }
            throw error
        }
        if (component.symbolicLink || !component.directory) {
            return {
                kind: 'refusal',
                code: component.symbolicLink ? ENVIRONMENT_CODES.SETUP_PATH_SYMLINK : ENVIRONMENT_CODES.SETUP_PATH_TYPE_INVALID,
                path: names.slice(0, index + 1).join('/'),
            }
        }
        path = join(path, name)
        identity = component.identity
    }
    return { kind: 'directory', path, identity, missing: [] }
}

/** The directory whose identity the plan holds. */
function existingParent(plan: SeedAuthority): string {
    return (plan.missingDirectories ?? []).reduce((path) => dirname(path), dirname(plan.destination))
}

/** Creates `name` in the working directory and enters it; undefined when what is entered is not that directory. */
function enterNewDirectory(name: string, parent: string): { path: string; identity: FileIdentity } | undefined {
    try {
        mkdirSync(name, { mode: 0o700 })
    } catch (error) {
        // Another setup may have created it since the plan; the checks below hold for its directory too.
        if (!hasErrorCode(error, 'EEXIST')) throw error
    }
    const created = lstatSync(name, { bigint: true })
    if (!created.isDirectory()) return undefined
    process.chdir(name)
    const path = join(parent, name)
    const identity = identityOf(lstatSync('.', { bigint: true }))
    return realpathSync('.') === path && sameNode(identity, identityOf(created)) ? { path, identity } : undefined
}

function refusal(code: SeedRefusalCode, path: string): EnvironmentSeedRefusal {
    return { kind: 'refusal', code, path }
}

// Whole only as `{generate:<encoding>:<two digits>}`; a match without the groups is a token that is not. `${generate:-x}` is a
// Compose reference to a variable of that name, so a `$` before the brace leaves the text alone.
const GENERATE_TOKEN = /(?<!\$)\{generate:(?:(hex|base64):(\d\d)\})?/g
const QUOTED_VALUE = /^\s*(?:"(?:\\.|[^"\\])*"|'[^']*')?/

interface TemplateLine { readonly key: string | null; readonly text: string; readonly inherited: boolean }

/** The assignments of the main checkout's instance, which the plan found to hold one whole assignment per line. */
function mainCheckoutAssignments(plan: SeedAuthority): ReadonlyMap<string, string> {
    const main = plan.mainInstance === undefined ? undefined : mainCheckoutInstance(plan.canonicalRoot, plan.destination)
    if (main === undefined) return new Map()
    const read = readAnchoredBoundedFile(main.checkout, main.path, DEFAULT_MAX_BYTES)
    if (read.kind !== 'complete') throw new RefusalError(`${plan.mainInstance} changed since setup read its keys`)
    return new Map(read.bytes.toString('latin1').split('\n').flatMap(line => {
        const key = projectAssignment(line.slice(0, Math.max(0, line.indexOf('='))))
        return key === null ? [] : [[key, line]]
    }))
}

/**
 * A template's lines with every generation token in a value replaced by fresh random bytes, and any other assignment the
 * main checkout's instance holds (`filled`) as it stands there. The text is read as latin1, one
 * character per byte, so a template without a token comes back byte for byte. A token is shorter than what replaces it, so
 * a template within the limit can still render an instance that no later read accepts.
 */
function renderTemplate(bytes: Buffer, path: string, filled: ReadonlyMap<string, string>): readonly TemplateLine[] | EnvironmentSeedRefusal {
    const rendered: TemplateLine[] = []
    // One newline fewer than there are lines.
    let size = -1
    for (const [index, line] of bytes.toString('latin1').split('\n').entries()) {
        const equal = line.indexOf('=')
        const key = equal < 0 ? null : projectAssignment(line.slice(0, equal))
        const valueStart = key === null ? 0 : equal + 1
        const quoted = key === null ? 0 : QUOTED_VALUE.exec(line.slice(valueStart))![0].length
        const comment = line.slice(valueStart + quoted).search(/(?:^|\s)#/)
        const end = comment < 0 ? line.length : valueStart + quoted + comment
        let malformed = false
        const value = line.slice(valueStart, end).replace(GENERATE_TOKEN, (token: string, encoding?: 'hex' | 'base64', size?: string) => {
            const count = Number(size)
            // A token outside a value would reach the instance as its own text.
            if (key === null || encoding === undefined || count < 16 || count > 64) {
                malformed = true
                return token
            }
            return randomBytes(count).toString(encoding)
        })
        if (malformed) {
            return { ...refusal(ENVIRONMENT_CODES.ENVIRONMENT_FILE_MALFORMED, path), line: index + 1, ...(key === null ? {} : { key }) }
        }
        const inherited = key === null || value !== line.slice(valueStart, end) ? undefined : filled.get(key)
        const text = inherited ?? line.slice(0, valueStart) + value + line.slice(end)
        size += text.length + 1
        if (size > DEFAULT_MAX_BYTES) return refusal(ENVIRONMENT_CODES.ENVIRONMENT_FILE_TOO_LARGE, path)
        rendered.push({ key, text, inherited: inherited !== undefined })
    }
    return rendered
}

/** The template's lines, only while it is still the file the plan observed. */
function renderPlannedTemplate(plan: SeedAuthority): readonly TemplateLine[] | EnvironmentSeedRefusal {
    const changed = refusal(ENVIRONMENT_CODES.ENVIRONMENT_SEED_PRECONDITION_CHANGED, plan.source)
    const descriptor = openSync(plan.source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
        const named = lstatSync(plan.source, { bigint: true })
        if (
            !identitiesMatch(identityOf(fstatSync(descriptor, { bigint: true })), plan.sourceIdentity) ||
            named.isSymbolicLink() ||
            !named.isFile() ||
            named.dev !== BigInt(plan.sourceIdentity.dev) ||
            named.ino !== BigInt(plan.sourceIdentity.ino) ||
            !isContained(plan.canonicalRoot, realpathSync(plan.source))
        ) return changed
        const bytes = readFileSync(descriptor)
        return identitiesMatch(identityOf(fstatSync(descriptor, { bigint: true })), plan.sourceIdentity)
            ? renderTemplate(bytes, plan.source, mainCheckoutAssignments(plan))
            : changed
    } finally {
        closeSync(descriptor)
    }
}

function writeAll(descriptor: number, bytes: Buffer): void {
    let offset = 0
    while (offset < bytes.length) offset += writeSync(descriptor, bytes, offset)
}

/**
 * Where the instance at `path` stands in the main checkout, when the canonical `root` lies in a linked worktree. What a
 * person filled in there, such as a vendor's test key, no template holds, and an agent that takes a worktree cannot supply.
 */
export function mainCheckoutInstance(root: string, path: string): Readonly<{ checkout: string; path: string }> | undefined {
    const checkout = checkoutOf(root)
    return checkout === undefined || checkout.main === checkout.top ? undefined
        : { checkout: checkout.main, path: relative(checkout.top, resolve(root, path)) }
}

export async function planEnvironmentSeed(input: {
    siblingRoot: string
    environmentFile?: EnvironmentFileDeclaration
}): Promise<EnvironmentSeedPlan> {
    if (input.environmentFile === undefined) return { kind: 'none' }

    const declaration = EnvironmentFile.safeParse(input.environmentFile)
    if (!declaration.success) return refusal(ENVIRONMENT_CODES.TEMPLATE_PATH_OUTSIDE_ROOT, input.siblingRoot)
    let root: Awaited<ReturnType<typeof secureIdentity>>
    let canonicalRoot: string
    try {
        root = await secureIdentity(input.siblingRoot)
        canonicalRoot = await realpath(input.siblingRoot)
    } catch {
        // The refusal carries a code and path, not a cause.
        return refusal(ENVIRONMENT_CODES.TEMPLATE_PATH_OUTSIDE_ROOT, input.siblingRoot)
    }
    if (root.symbolicLink || !root.directory) {
        return refusal(ENVIRONMENT_CODES.TEMPLATE_PATH_OUTSIDE_ROOT, input.siblingRoot)
    }
    if (typeof process.getuid === 'function') {
        const rootStat = await lstat(input.siblingRoot, { bigint: true })
        if (rootStat.uid !== BigInt(process.getuid())) {
            return refusal(ENVIRONMENT_CODES.TEMPLATE_PATH_OUTSIDE_ROOT, input.siblingRoot)
        }
    }

    const source = resolve(canonicalRoot, declaration.data.template)
    const destination = resolve(canonicalRoot, declaration.data.instance)
    if (!isContained(canonicalRoot, source) || !isContained(canonicalRoot, destination) || source === destination) {
        return refusal(ENVIRONMENT_CODES.TEMPLATE_PATH_OUTSIDE_ROOT, destination)
    }
    if (!(await hasSafeComponents(canonicalRoot, declaration.data.template))) {
        return refusal(ENVIRONMENT_CODES.TEMPLATE_PATH_OUTSIDE_ROOT, source)
    }
    let parent: Awaited<ReturnType<typeof observeInstanceParent>>
    try {
        parent = await observeInstanceParent(canonicalRoot, declaration.data.instance)
    } catch {
        // The refusal carries a code and path, not a cause.
        return refusal(ENVIRONMENT_CODES.TEMPLATE_PATH_OUTSIDE_ROOT, destination)
    }
    if (parent.kind === 'refusal') return refusal(parent.code, join(canonicalRoot, parent.path))

    let sourceState: Awaited<ReturnType<typeof secureIdentity>>
    try {
        sourceState = await secureIdentity(source)
    } catch {
        // The refusal carries a code and path, not a cause.
        return refusal(ENVIRONMENT_CODES.TEMPLATE_NOT_FOUND, source)
    }
    if (sourceState.symbolicLink || !sourceState.file) {
        return refusal(ENVIRONMENT_CODES.TEMPLATE_PATH_OUTSIDE_ROOT, source)
    }
    try {
        if (
            !isContained(canonicalRoot, await realpath(source)) ||
            !isContained(canonicalRoot, await realpath(parent.path))
        ) {
            return refusal(ENVIRONMENT_CODES.TEMPLATE_PATH_OUTSIDE_ROOT, source)
        }
    } catch {
        // The refusal carries a code and path, not a cause.
        return refusal(ENVIRONMENT_CODES.TEMPLATE_PATH_OUTSIDE_ROOT, source)
    }

    const authority: SeedAuthority = {
        siblingRoot: input.siblingRoot,
        canonicalRoot,
        source,
        destination,
        rootIdentity: root.identity,
        sourceIdentity: sourceState.identity,
        destinationParentIdentity: parent.identity,
        ...(parent.missing.length === 0 ? {} : { missingDirectories: parent.missing }),
    }
    let destinationIdentity: FileIdentity | undefined
    try {
        const destinationState = await secureIdentity(destination)
        if (destinationState.symbolicLink || !destinationState.file) {
            return refusal(ENVIRONMENT_CODES.TEMPLATE_PATH_OUTSIDE_ROOT, destination)
        }
        if (
            destinationState.identity.dev === sourceState.identity.dev &&
            destinationState.identity.ino === sourceState.identity.ino
        ) {
            return refusal(ENVIRONMENT_CODES.TEMPLATE_PATH_OUTSIDE_ROOT, destination)
        }
        destinationIdentity = destinationState.identity
    } catch (error) {
        if (!hasErrorCode(error, 'ENOENT')) return refusal(ENVIRONMENT_CODES.TEMPLATE_PATH_OUTSIDE_ROOT, destination)
    }

    // The reader health uses decides what is missing, so an instance setup completed is one doctor accepts.
    const inspection = await inspectEnvironmentKeys({ siblingRoot: input.siblingRoot, templatePath: source, instancePath: destination })
    // Judged before the instance is, so a missing one is never seeded from a template no later read would accept.
    if (inspection.kind === 'unreadable' && inspection.file === 'template') return refusal(inspection.code, source)
    const main = 'missingKeys' in inspection && inspection.missingKeys.length > 0 ? mainCheckoutInstance(canonicalRoot, destination) : undefined
    if (main !== undefined) {
        const mainInstance = join(main.checkout, main.path)
        const filled = await projectKeys(main.checkout, mainInstance, DEFAULT_MAX_BYTES, true)
        if (filled.kind === 'keys') authority.mainInstance = mainInstance
        else if (filled.code !== ENVIRONMENT_CODES.ENVIRONMENT_FILE_NOT_FOUND) {
            return { ...refusal(filled.code, mainInstance), ...(filled.kind === 'malformed' ? { line: filled.line } : {}) }
        }
    }
    if (destinationIdentity === undefined) return { kind: 'ready', ...authority }
    if (inspection.kind === 'unreadable' || inspection.kind === 'malformed') {
        // A template that is not one assignment per line can still seed an instance, but says nothing about one that exists.
        return inspection.file === 'template'
            ? { kind: 'unchanged', siblingRoot: input.siblingRoot, destination }
            : { ...refusal(inspection.code, destination), ...(inspection.kind === 'malformed' ? { line: inspection.line } : {}) }
    }
    return inspection.missingKeys.length === 0
        ? { kind: 'unchanged', siblingRoot: input.siblingRoot, destination }
        : { kind: 'append', ...authority, destinationIdentity, missingKeys: inspection.missingKeys }
}

function revalidatePlan(
    plan: SeedAuthority,
):
    | typeof ENVIRONMENT_CODES.TEMPLATE_PATH_OUTSIDE_ROOT
    | typeof ENVIRONMENT_CODES.ENVIRONMENT_SEED_PRECONDITION_CHANGED
    | undefined
{
    try {
        const rootStat = lstatSync(plan.canonicalRoot, { bigint: true })
        const sourceStat = lstatSync(plan.source, { bigint: true })
        const parentStat = lstatSync(existingParent(plan), { bigint: true })
        const root = { identity: identityOf(rootStat), directory: rootStat.isDirectory(), symbolicLink: rootStat.isSymbolicLink() }
        const source = { identity: identityOf(sourceStat), file: sourceStat.isFile(), symbolicLink: sourceStat.isSymbolicLink() }
        const parent = { identity: identityOf(parentStat), directory: parentStat.isDirectory(), symbolicLink: parentStat.isSymbolicLink() }
        const structurallySafe =
            !root.symbolicLink &&
            root.directory &&
            !source.symbolicLink &&
            source.file &&
            !parent.symbolicLink &&
            parent.directory &&
            sameNode(root.identity, plan.rootIdentity) &&
            sameNode(parent.identity, plan.destinationParentIdentity) &&
            isContained(plan.canonicalRoot, realpathSync(plan.source)) &&
            isContained(plan.canonicalRoot, realpathSync(existingParent(plan)))
        if (!structurallySafe) return ENVIRONMENT_CODES.TEMPLATE_PATH_OUTSIDE_ROOT
        // A regular template replaced inside the root is a changed precondition like an in-place
        // rewrite, whatever inode it lands on: ext4 often reuses the one just freed, APFS does not.
        return identitiesMatch(source.identity, plan.sourceIdentity)
            ? undefined
            : ENVIRONMENT_CODES.ENVIRONMENT_SEED_PRECONDITION_CHANGED
    } catch {
        // Any filesystem failure while rechecking means the paths are no longer provably inside the root.
        return ENVIRONMENT_CODES.TEMPLATE_PATH_OUTSIDE_ROOT
    }
}

function seedFromPinnedDirectory(plan: SeedAuthority): EnvironmentSeedResult {
    const destinationDirectory = dirname(plan.destination)
    const destinationName = basename(plan.destination)
    const temporaryName = `.${destinationName}.cockpit-seed-${randomUUID()}`
    const originalDirectory = process.cwd()
    let temporaryDescriptor: number | undefined
    let temporaryCreated = false
    let result: EnvironmentSeedResult = {
        kind: 'refusal',
        code: ENVIRONMENT_CODES.ENVIRONMENT_SEED_FAILED,
        path: plan.destination,
    }

    try {
        process.chdir(existingParent(plan))
        const pinnedDirectory = realpathSync('.')
        const declaredDirectory = realpathSync(existingParent(plan))
        const pinnedState = lstatSync('.', { bigint: true })
        if (
            pinnedDirectory !== declaredDirectory ||
            !isContained(plan.canonicalRoot, pinnedDirectory) ||
            !pinnedState.isDirectory() ||
            !sameNode(identityOf(pinnedState), plan.destinationParentIdentity)
        ) {
            result = {
                kind: 'refusal',
                code: ENVIRONMENT_CODES.TEMPLATE_PATH_OUTSIDE_ROOT,
                path: plan.destination,
            }
        } else {
            // Read only once the directory is pinned, so nothing swapped since the plan reaches the instance.
            const lines = renderPlannedTemplate(plan)
            let parent: { path: string; identity: FileIdentity } | undefined = { path: pinnedDirectory, identity: plan.destinationParentIdentity }
            if (!('kind' in lines)) for (const name of plan.missingDirectories ?? []) parent &&= enterNewDirectory(name, parent.path)
            if ('kind' in lines) {
                result = lines
            } else if (parent === undefined) {
                result = refusal(ENVIRONMENT_CODES.TEMPLATE_PATH_OUTSIDE_ROOT, plan.destination)
            } else {
                temporaryDescriptor = openSync(
                    temporaryName,
                    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
                    0o600,
                )
                temporaryCreated = true
                writeAll(temporaryDescriptor, Buffer.from(lines.map(({ text }) => text).join('\n'), 'latin1'))
                fchmodSync(temporaryDescriptor, 0o600)
                fsyncSync(temporaryDescriptor)

                if (
                    realpathSync(destinationDirectory) !== parent.path ||
                    !sameNode(identityOf(lstatSync('.', { bigint: true })), parent.identity)
                ) {
                    result = {
                        kind: 'refusal',
                        code: ENVIRONMENT_CODES.TEMPLATE_PATH_OUTSIDE_ROOT,
                        path: plan.destination,
                    }
                } else {
                    try {
                        linkSync(temporaryName, destinationName)
                        const temporaryState = lstatSync(temporaryName, { bigint: true })
                        const destinationState = lstatSync(destinationName, { bigint: true })
                        result =
                            destinationState.isFile() &&
                            destinationState.dev === temporaryState.dev &&
                            destinationState.ino === temporaryState.ino
                                ? { kind: 'created', siblingRoot: plan.siblingRoot, destination: plan.destination }
                                : {
                                      kind: 'refusal',
                                      code: ENVIRONMENT_CODES.ENVIRONMENT_SEED_FAILED,
                                      path: plan.destination,
                                  }
                    } catch (error) {
                        if (!hasErrorCode(error, 'EEXIST')) {
                            result = {
                                kind: 'refusal',
                                code: ENVIRONMENT_CODES.ENVIRONMENT_SEED_FAILED,
                                path: plan.destination,
                            }
                        } else {
                            let destinationDescriptor: number | undefined
                            try {
                                const namedDestination = lstatSync(destinationName, { bigint: true })
                                destinationDescriptor = openSync(
                                    destinationName,
                                    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
                                )
                                const openedDestination = fstatSync(destinationDescriptor, { bigint: true })
                                const sameDestination =
                                    namedDestination.dev === openedDestination.dev &&
                                    namedDestination.ino === openedDestination.ino
                                const aliasesSource =
                                    openedDestination.dev === BigInt(plan.sourceIdentity.dev) &&
                                    openedDestination.ino === BigInt(plan.sourceIdentity.ino)
                                result =
                                    namedDestination.isFile() &&
                                    openedDestination.isFile() &&
                                    sameDestination &&
                                    !aliasesSource
                                        ? {
                                              kind: 'unchanged',
                                              siblingRoot: plan.siblingRoot,
                                              destination: plan.destination,
                                          }
                                        : {
                                              kind: 'refusal',
                                              code: ENVIRONMENT_CODES.TEMPLATE_PATH_OUTSIDE_ROOT,
                                              path: plan.destination,
                                          }
                            } catch {
                                // The refusal carries a code and path, not a cause.
                                result = {
                                    kind: 'refusal',
                                    code: ENVIRONMENT_CODES.TEMPLATE_PATH_OUTSIDE_ROOT,
                                    path: plan.destination,
                                }
                            } finally {
                                if (destinationDescriptor !== undefined) closeSync(destinationDescriptor)
                            }
                        }
                    }
                }
            }
        }
    } catch {
        // The refusal carries a code and path, not a cause.
        result = {
            kind: 'refusal',
            code: ENVIRONMENT_CODES.ENVIRONMENT_SEED_FAILED,
            path: plan.destination,
        }
    } finally {
        if (temporaryDescriptor !== undefined) closeSync(temporaryDescriptor)
        if (temporaryCreated) {
            try {
                unlinkSync(temporaryName)
            } catch (error) {
                if (!hasErrorCode(error, 'ENOENT')) {
                    result = {
                        kind: 'refusal',
                        code: ENVIRONMENT_CODES.ENVIRONMENT_SEED_FAILED,
                        path: plan.destination,
                    }
                }
            }
        }
        process.chdir(originalDirectory)
    }
    return result
}

// Appended in place, never replaced: a container may bind-mount this file, and nothing already in it is rewritten.
function appendMissingKeys(plan: EnvironmentSeedPlan & { kind: 'append' }): EnvironmentSeedResult {
    const lines = renderPlannedTemplate(plan)
    if ('kind' in lines) return lines
    const missing = new Set(plan.missingKeys)
    const added = lines.filter(({ key }) => key !== null && missing.has(key))
    const descriptor = openSync(plan.destination, constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
        const opened = fstatSync(descriptor, { bigint: true })
        if (!identitiesMatch(identityOf(opened), plan.destinationIdentity)) {
            return refusal(ENVIRONMENT_CODES.ENVIRONMENT_SEED_PRECONDITION_CHANGED, plan.destination)
        }
        // Another name for the file may lie where nothing proved it ignored.
        if (opened.nlink !== 1n) return refusal(ENVIRONMENT_CODES.TEMPLATE_PATH_OUTSIDE_ROOT, plan.destination)
        const size = Number(opened.size)
        const last = Buffer.alloc(1)
        const continues = size > 0 && readSync(descriptor, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a
        const addition = Buffer.from(`${continues ? '\n' : ''}${added.map(({ text }) => text).join('\n')}\n`, 'latin1')
        if (size + addition.length > DEFAULT_MAX_BYTES) return refusal(ENVIRONMENT_CODES.ENVIRONMENT_FILE_TOO_LARGE, plan.destination)
        try {
            // The main checkout's file is private, and this one may have been made by hand.
            if (added.some(({ inherited }) => inherited)) fchmodSync(descriptor, 0o600)
            writeAll(descriptor, addition)
            fsyncSync(descriptor)
        } catch (error) {
            // A value cut short would read as a key that is present.
            ftruncateSync(descriptor, size)
            throw error
        }
    } finally {
        closeSync(descriptor)
    }
    return { kind: 'appended', siblingRoot: plan.siblingRoot, destination: plan.destination, addedKeys: added.map(({ key }) => key!) }
}

export function seedEnvironmentInstanceSync(plan: EnvironmentSeedPlan): EnvironmentSeedResult {
    if (plan.kind !== 'ready' && plan.kind !== 'append') return plan
    const invalidPlan = revalidatePlan(plan)
    if (invalidPlan !== undefined) {
        return {
            kind: 'refusal',
            code: invalidPlan,
            path: invalidPlan === ENVIRONMENT_CODES.ENVIRONMENT_SEED_PRECONDITION_CHANGED
                ? plan.source
                : plan.destination,
        }
    }
    if (plan.kind === 'ready') return seedFromPinnedDirectory(plan)
    try {
        return appendMissingKeys(plan)
    } catch {
        // The refusal carries a code and path, not a cause.
        return refusal(ENVIRONMENT_CODES.ENVIRONMENT_SEED_FAILED, plan.destination)
    }
}
