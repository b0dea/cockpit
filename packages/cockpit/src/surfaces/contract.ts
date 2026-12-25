import { createHash } from 'node:crypto'

import { snapshotGeneratedJson, snapshotJson, type JsonSnapshot, type JsonSnapshotObject } from '../environment/contract.js'
import { SURFACE_TARGETS, harnessFact, type SurfaceTarget } from './harness-registry.js'
import { exactKeys } from '../exact-keys.js'

export { SURFACE_TARGETS, type SurfaceTarget } from './harness-registry.js'

export const SURFACE_FEATURES = Object.freeze(['rules', 'mcp', 'subagents', 'skills', 'hooks', 'permissions'] as const)
export const SURFACE_FILE_MAX_BYTES = 65_536
// The harness settings files cockpit renders whole and a team may already keep its own copy of.
// Adoption moves the team's bytes under ADOPTED_SURFACE_ROOT and renders a merge of both; every
// other surface path is either cockpit's alone or already shares a marked region.
export const ADOPTABLE_SURFACE_PATHS = Object.freeze(['.claude/settings.json', '.codex/config.toml', '.codex/hooks.json'] as const)
export type AdoptableSurfacePath = typeof ADOPTABLE_SURFACE_PATHS[number]
export const ADOPTED_SURFACE_ROOT = 'cockpit/adopted'
/** Where the team keeps overlay source files, beside cockpit.toml: apart from the generated files and the product's own folders. */
export const OVERLAY_SOURCE_ROOT = 'cockpit/overlays'
export const SURFACE_OUTPUT_MAX_BYTES = 4_194_304
/**
 * How many files one set of surfaces may hold: every tool's copy of every skill file counts, and
 * sync writes, records and removes each. Generation bounds by this number, and planning, the
 * ownership ledger and publication by OWNED_FILES_MAX derived from it, so none refuses a set an
 * earlier step admitted.
 */
export const SURFACE_OUTPUT_MAX_FILES = 1_024
/**
 * The entries one publication and its ledger hold: the surface files, and the files cockpit writes
 * beside them, such as the guard, the MCP declarations and the Compose file.
 */
export const OWNED_FILES_MAX = SURFACE_OUTPUT_MAX_FILES + 64
export const SURFACE_OUTPUT_FIX = 'declare fewer overlay files or list fewer tools in [surfaces] tools'

export function surfaceFileCountProblem(count: number): string {
    return `surfaces would hold ${count} files, one for each tool's copy, more than the ${SURFACE_OUTPUT_MAX_FILES} cockpit writes; ${SURFACE_OUTPUT_FIX}`
}
export type SurfaceFeature = typeof SURFACE_FEATURES[number]

/**
 * Where sync writes these tools' surfaces, at the top of the cockpit root: a file, or a directory
 * ending in "/" that holds the tool's skills, subagents, hooks and settings.
 */
export function surfaceOutputRoots(tools: readonly SurfaceTarget[]): readonly string[] {
    return [...new Set(tools.flatMap(tool => {
        const { instruction, skills, mcp, permissions } = harnessFact(tool).outputs
        return [instruction, skills, mcp, ...permissions].map(path => path.includes('/') ? `${path.split('/')[0]}/` : path)
    }))]
}

export interface SurfaceSourceFile {
    readonly path: string
    readonly bytes: string
}

export interface SurfaceBatch {
    readonly targets: readonly SurfaceTarget[]
    readonly features: readonly SurfaceFeature[]
    readonly sources: readonly SurfaceSourceFile[]
    readonly expectedOutputs: Readonly<Partial<Record<SurfaceTarget, readonly string[]>>>
}

export interface RenderedSurfaceFile {
    readonly target: SurfaceTarget
    readonly path: string
    readonly bytes: string
    readonly sha256: string
}

const TARGETS = new Set<SurfaceTarget>(SURFACE_TARGETS)
const FEATURES = new Set<SurfaceFeature>(SURFACE_FEATURES)
const SHA256 = /^[a-f0-9]{64}$/
const RULE_PATH = /^rules\/[^/]+\.md$/
const SUBAGENT_PATH = /^subagents\/[^/]+\.md$/
const SKILL_PATH = /^skills\/([a-z0-9][a-z0-9-]*)\/(.+)$/
// A generated file under Git's directory could install a hook; one under node_modules would be
// shadowed or wiped by the next install. Folded because the default macOS and Windows filesystems
// resolve `.GIT` and `Node_Modules` to the same directories. Upper-casing also folds characters
// such as `ſ`, which lower-casing leaves alone but case-insensitive filesystems treat as `s`.
const RESERVED_SEGMENTS = new Set(['.GIT', 'NODE_MODULES'])

/** Whether a path segment names a directory no surface may read or write through. */
export function reservedPathSegment(segment: string): boolean {
    return RESERVED_SEGMENTS.has(segment.normalize('NFC').toUpperCase())
}

/** A bounded relative POSIX path with no empty, dot, parent or reserved segment. */
export function safeSurfacePath(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && value.length <= 4096 && !value.startsWith('/')
        && !/^[a-z]:[/\\]/i.test(value) && !/[\\\x00-\x1f\x7f]/.test(value)
        && value.split('/').every(part => part !== '' && part !== '.' && part !== '..' && !reservedPathSegment(part))
}

function isObject(value: JsonSnapshot | undefined): value is JsonSnapshotObject {
    return value !== undefined && value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stringArray(value: JsonSnapshot | undefined): readonly string[] | undefined {
    return Array.isArray(value) && value.length > 0 && value.every(item => typeof item === 'string')
        ? value as readonly string[]
        : undefined
}

function uniqueValues<T>(values: readonly T[]): boolean {
    return new Set(values).size === values.length
}

function sourceFeature(path: string): SurfaceFeature | undefined {
    if (RULE_PATH.test(path)) return 'rules'
    if (path === 'mcp.jsonc') return 'mcp'
    if (SUBAGENT_PATH.test(path)) return 'subagents'
    if (SKILL_PATH.test(path)) return 'skills'
    if (path === 'hooks.jsonc') return 'hooks'
    if (path === 'permissions.jsonc') return 'permissions'
    return undefined
}

function validSourceFiles(value: JsonSnapshot | undefined, requested: ReadonlySet<SurfaceFeature>): boolean {
    if (!Array.isArray(value) || value.length === 0) return false
    const paths = new Set<string>()
    const supplied = new Set<SurfaceFeature>()
    const skillRoots = new Set<string>()
    const skillDefinitions = new Set<string>()

    for (const item of value) {
        if (!isObject(item) || !exactKeys(item, ['path', 'bytes'])
            || typeof item.path !== 'string' || typeof item.bytes !== 'string'
            || Buffer.byteLength(item.bytes) > SURFACE_FILE_MAX_BYTES
            || !safeSurfacePath(item.path) || paths.has(item.path)) return false
        const feature = sourceFeature(item.path)
        if (!feature || !requested.has(feature)) return false
        paths.add(item.path)
        supplied.add(feature)
        const skill = SKILL_PATH.exec(item.path)
        if (skill) {
            const root = skill[1]!
            skillRoots.add(root)
            if (skill[2] === 'SKILL.md') skillDefinitions.add(root)
        }
    }

    return [...requested].every(feature => supplied.has(feature))
        && [...skillRoots].every(root => skillDefinitions.has(root))
}

export function surfaceSourcesMatchFeature(input: unknown, feature: SurfaceFeature): boolean {
    return FEATURES.has(feature) && validSourceFiles(snapshotJson(input), new Set([feature]))
}

function validExpectedOutputs(
    value: JsonSnapshot | undefined,
    targets: readonly SurfaceTarget[],
): boolean {
    if (!isObject(value) || !exactKeys(value, targets)) return false
    for (const target of targets) {
        const paths = stringArray(value[target])
        if (!paths || !uniqueValues(paths) || paths.some(path => !safeSurfacePath(path))) return false
    }
    return true
}

export function captureSurfaceBatch(input: unknown): SurfaceBatch | undefined {
    const snapshot = snapshotJson(input)
    if (!isObject(snapshot) || !exactKeys(snapshot, ['targets', 'features', 'sources', 'expectedOutputs'])) return undefined
    const targets = stringArray(snapshot.targets)
    const features = stringArray(snapshot.features)
    if (!targets || !uniqueValues(targets) || !targets.every(target => TARGETS.has(target as SurfaceTarget))
        || !features || !uniqueValues(features) || !features.every(feature => FEATURES.has(feature as SurfaceFeature))) return undefined

    const admittedTargets = targets as readonly SurfaceTarget[]
    const admittedFeatures = features as readonly SurfaceFeature[]
    if (!validSourceFiles(snapshot.sources, new Set(admittedFeatures))
        || !validExpectedOutputs(snapshot.expectedOutputs, admittedTargets)) return undefined
    return snapshot as unknown as SurfaceBatch
}

function renderedFile(value: JsonSnapshot): RenderedSurfaceFile | undefined {
    if (!isObject(value) || !exactKeys(value, ['target', 'path', 'bytes', 'sha256'])
        || typeof value.target !== 'string' || !TARGETS.has(value.target as SurfaceTarget)
        || typeof value.path !== 'string' || !safeSurfacePath(value.path)
        || typeof value.bytes !== 'string' || Buffer.byteLength(value.bytes) > SURFACE_FILE_MAX_BYTES
        || typeof value.sha256 !== 'string' || !SHA256.test(value.sha256)
        || createHash('sha256').update(value.bytes).digest('hex') !== value.sha256) return undefined
    return value as unknown as RenderedSurfaceFile
}

type SurfaceBundle = Readonly<{ files: readonly SurfaceSourceFile[] }> | Readonly<{ problem: string }>

function bundle(input: readonly RenderedSurfaceFile[]): SurfaceBundle {
    // Counted before the snapshot, whose own entry limit is higher and names nothing.
    if (Array.isArray(input) && input.length > SURFACE_OUTPUT_MAX_FILES) return { problem: surfaceFileCountProblem(input.length) }
    const snapshot = snapshotGeneratedJson(input)
    if (!Array.isArray(snapshot)) return { problem: 'surface output is not bounded plain data' }
    if (snapshot.length === 0) return { problem: 'surface output holds no files' }
    const paths = new Set<string>()
    const bundled: SurfaceSourceFile[] = []
    let totalBytes = 0
    for (const [index, item] of snapshot.entries()) {
        const admitted = renderedFile(item)
        if (!admitted) {
            const named = isObject(item) && typeof item.path === 'string' ? `${String(item.target)}/${item.path}` : `number ${index + 1}`
            return { problem: `surface output file ${named} is not one tool's file of at most ${SURFACE_FILE_MAX_BYTES} bytes with its own digest` }
        }
        const path = `${admitted.target}/${admitted.path}`
        if (paths.has(path)) return { problem: `surface output names ${path} twice` }
        totalBytes += Buffer.byteLength(admitted.bytes)
        paths.add(path)
        bundled.push({ path, bytes: admitted.bytes })
    }
    if (totalBytes > SURFACE_OUTPUT_MAX_BYTES) {
        return { problem: `surface output holds ${totalBytes} bytes in ${bundled.length} files, more than the ${SURFACE_OUTPUT_MAX_BYTES} cockpit writes; ${SURFACE_OUTPUT_FIX}` }
    }
    bundled.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0)
    const bounded = snapshotGeneratedJson(bundled)
    return Array.isArray(bounded) ? { files: bounded as unknown as readonly SurfaceSourceFile[] }
        : { problem: 'surface output is not bounded plain data' }
}

export function bundleSurfaceFiles(input: readonly RenderedSurfaceFile[]): readonly SurfaceSourceFile[] | undefined {
    const result = bundle(input)
    return 'files' in result ? result.files : undefined
}

/** Why a set of rendered files is not admitted, or nothing when it is. */
export function surfaceBundleProblem(input: readonly RenderedSurfaceFile[]): string | undefined {
    const result = bundle(input)
    return 'problem' in result ? result.problem : undefined
}
