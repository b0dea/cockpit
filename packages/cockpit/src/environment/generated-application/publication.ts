import { initCommand } from '../../fix-catalogue.js'
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { SURFACE_PUBLICATION_ANCHORS } from '../../surfaces/harness-registry.js'
import { ADOPTED_SURFACE_ROOT } from '../../surfaces/contract.js'
import {
    classifyGeneratedPaths,
    encodeOwnershipManifest,
    projectGeneratedPathFacts,
    type GeneratedPathFact,
    type GeneratedPathClassificationResult,
    type EnvironmentOwnershipEntry,
    type OwnershipManifest,
    type SurfaceDiagnostic,
    type SurfacePriorOwnedEntry,
} from '../../surfaces/ownership.js'
import { observeSiblingGuides } from '../../surfaces/projection.js'
import type { SurfaceInputEvidence } from '../../surfaces/render.js'
import { planSurfaceChanges, type SurfaceChange, type SurfaceObservedEntry, type SurfaceChangePlanResult } from '../../surfaces/sync.js'
import {
    readAnchoredRoots,
    expectedState,
    admitPublicationPlan,
    observePublicationTargets,
    type AnchoredEntry,
    type AnchoredBatchReadResult,
    type AnchoredBatchOutcome,
    type AnchoredRootedReadRequest,
    type PublicationMutation,
    type PublicationPlan,
} from '../../generated-environment/transaction.js'
import { RefusalError, hasErrorCode } from '../contract.js'
import { cockpitId } from '../identity.js'
import { revalidateGeneratedCheckoutIdentity } from '../setup-observation.js'
import { refusalOutcome as refuse } from '../../refusal.js'
import {
    COMPOSE_SOURCE_BYTES,
    type GeneratedEnvironmentCommandAdapters,
    type GeneratedEnvironmentSyncInput,
    MAX_GENERATED_BYTES,
    MAX_OWNED_FILES,
    MAX_OWNERSHIP_BYTES,
    MAX_SURFACE_FILE_BYTES,
    OWNERSHIP_PATH,
    type PreparedEnvironment,
    type RefusalOutcome,
    SURFACE_ROOT,
    compareCodeUnits,
    confined,
    generatedPathFacts,
    mergedAdapters,
    sha256,
    siblingRootsCurrent,
    sourceIdentity,
    unplacedReadRefusal,
} from './shared.js'
import { type OwnershipState, expectedOutputExists, ownershipFrom, prepare, readOwnership, renamedStackRefusal, safePath, syncCommandInput } from './prepare.js'
import { type UnfinishedInit, authenticatedBootstrapPriorSurfaces, unfinishedInitSurfaces } from './bootstrap-skill.js'
import { prepareSurfaces, type SurfacePreflight } from './surfaces.js'
import { obstructedRefusal } from './path-obstacle.js'

// The declared MCP and overlay source files; a guide is observed again by its own reader.
const fileEvidence = (prepared: PreparedEnvironment): readonly SurfaceInputEvidence[] => prepared.sourceEvidence.filter(row => row.kind !== 'guide')

/** The anchored reads that show a prepared environment's inputs are still the ones it was rendered from. */
export function inputSourceReads(prepared: PreparedEnvironment): readonly AnchoredRootedReadRequest[] {
    const handler = prepared.guardHandler
    return [
        ...handler ? [{ root: dirname(handler.module), path: basename(handler.module), maxBytes: MAX_GENERATED_BYTES, action: 'read-file' as const }] : [],
        // A batch is bounded by the bytes its rows may hold, so an overlay source asks for no more than
        // it was admitted at; at the generated bound, a few share a helper process and hundreds take seconds.
        ...fileEvidence(prepared).map(row => ({ root: row.root, path: row.path,
            maxBytes: row.kind === 'overlay' ? MAX_SURFACE_FILE_BYTES : MAX_GENERATED_BYTES, action: 'read-file' as const })),
        { root: prepared.root, path: prepared.configSource.path, maxBytes: MAX_GENERATED_BYTES, action: 'read-file' as const },
        ...prepared.adoptedSources.map(source => ({ root: prepared.root, path: source.path, maxBytes: MAX_SURFACE_FILE_BYTES, action: 'read-file' as const })),
        ...prepared.composeSources.map(source => ({ root: prepared.root, path: source.path, maxBytes: COMPOSE_SOURCE_BYTES, action: 'read-file' as const })),
        ...prepared.surfaceAssets.map(asset => ({ root: SURFACE_ROOT, path: asset.path, maxBytes: MAX_SURFACE_FILE_BYTES, action: 'read-file' as const })),
    ]
}

/**
 * Whether every input is still the one the environment was prepared from. Its anchored reads, across
 * the checkout, its siblings and cockpit's own package, go through `read` in one request list, so a
 * currentness checkpoint can share their helper process with the plan's own rows.
 */
export async function inputSourcesCurrent(
    prepared: PreparedEnvironment,
    adapters: GeneratedEnvironmentCommandAdapters,
    deadline?: number,
    read?: (requests: readonly AnchoredRootedReadRequest[]) => Promise<AnchoredBatchOutcome | undefined>,
): Promise<boolean> {
    try {
        if (deadline !== undefined && Date.now() >= deadline) return false
        if (!await revalidateGeneratedCheckoutIdentity(prepared.checkoutIdentity)) return false
        if (!await siblingRootsCurrent(prepared.siblingRoots)) return false
        if (prepared.guardHandler) {
            const handler = prepared.guardHandler
            const root = await lstat(prepared.root)
            const config = await lstat(prepared.configPath)
            if (String(root.ino) !== handler.rootInode || config.isSymbolicLink() || String(config.ino) !== handler.configInode) return false
        }
        const target = await safePath(prepared.root, prepared.configSource.path, false)
        if (!target) return false
        for (const expected of prepared.sourceRoots) {
            const status = await lstat(expected.root)
            if (!status.isDirectory() || status.isSymbolicLink() || status.dev !== expected.identity.dev || status.ino !== expected.identity.ino) return false
            if (deadline !== undefined && Date.now() >= deadline) return false
        }
        if (prepared.guideSources.requests.length > 0) {
            const current = await observeSiblingGuides({
                allowedRoots: [...new Set(prepared.guideSources.requests.map(row => row.root))],
                requests: prepared.guideSources.requests,
            })
            const observations = current.kind === 'complete'
                ? [...current.observations].sort((left, right) => compareCodeUnits(left.sourcePath, right.sourcePath)) : []
            const missing = current.kind === 'complete' ? [...current.missing].sort(compareCodeUnits) : []
            if ((deadline !== undefined && Date.now() >= deadline) || current.kind !== 'complete'
                || missing.length !== prepared.guideSources.missing.length
                || missing.some((path, index) => path !== prepared.guideSources.missing[index])
                || observations.length !== prepared.guideSources.observations.length
                || observations.some((row, index) => {
                    const expected = prepared.guideSources.observations[index]
                    return !expected || row.slug !== expected.slug || row.sourcePath !== expected.sourcePath
                        || row.sourceEntryType !== expected.sourceEntryType || row.sourceLinkTarget !== expected.sourceLinkTarget
                        || row.contentPath !== expected.contentPath || row.content !== expected.content
                        || row.contentBytes !== expected.contentBytes || row.contentSha256 !== expected.contentSha256
                        || row.contentIdentity !== expected.contentIdentity
                        || JSON.stringify(row.importTargets ?? []) !== JSON.stringify(expected.importTargets ?? [])
                })) return false
        }
        const requests = inputSourceReads(prepared)
        const reads = read ? await read(requests) : await readAnchoredRoots(requests, prepared.node, adapters, deadline)
        if ((deadline !== undefined && Date.now() >= deadline) || !reads || reads.kind !== 'complete'
            || reads.results.length !== requests.length) return false
        const results = [...reads.results]
        const take = (count: number) => results.splice(0, count)
        const sameSource = (read: AnchoredBatchReadResult | undefined, sha256: string, identity: string) =>
            read?.kind === 'complete' && read.sha256 === sha256 && sourceIdentity(read.identity) === identity
        if (prepared.guardHandler) {
            const [module] = take(1)
            if (module?.kind !== 'complete' || module.sha256 !== prepared.guardHandler.moduleSha256) return false
        }
        const files = fileEvidence(prepared)
        if (!take(files.length).every((read, index) => sameSource(read, files[index]!.sha256, files[index]!.identity))) return false
        const [source] = take(1)
        const expected = prepared.configSourceIdentity
        if (source?.kind !== 'complete' || source.sha256 !== prepared.configSource.sha256
            || sourceIdentity(source.identity) !== sourceIdentity(expected)) return false
        if (!take(prepared.adoptedSources.length).every((read, index) =>
            sameSource(read, prepared.adoptedSources[index]!.sha256, sourceIdentity(prepared.adoptedSources[index]!.identity)))) return false
        if (!take(prepared.composeSources.length).every((read, index) =>
            sameSource(read, prepared.composeSources[index]!.sha256, sourceIdentity(prepared.composeSources[index]!.identity)))) return false
        return take(prepared.surfaceAssets.length).every((read, index) =>
            sameSource(read, prepared.surfaceAssets[index]!.sha256, sourceIdentity(prepared.surfaceAssets[index]!.identity)))
    } catch { /* a failed re-observation means the inputs changed; the caller refuses. */ return false }
}

function publicationInputPath(root: string, path: string): string | undefined {
    const offset = relative(root, isAbsolute(path) ? path : resolve(root, path))
    return offset !== '' && offset !== '..' && !offset.startsWith(`..${sep}`) && !isAbsolute(offset)
        ? offset : undefined
}

export async function ownedInputOverlap(
    prepared: PreparedEnvironment,
    prior: readonly Readonly<{ path: string }>[],
): Promise<Readonly<{ kind: 'complete'; path?: string }> | Readonly<{ kind: 'invalid' }>> {
    const presentInputPaths = [
        prepared.configPath,
        resolve(prepared.root, prepared.configSource.path),
        ...prepared.guideSources.observations.flatMap(observation => [observation.sourcePath, observation.contentPath]),
        ...fileEvidence(prepared)
            .map(evidence => resolve(evidence.root, evidence.path)),
        ...prepared.adoptedSources.map(source => resolve(prepared.root, source.path)),
    ]
    const requiredPresentPaths = new Set(presentInputPaths)
    const missingGuidePaths = new Set(prepared.guideSources.missing)
    const inputPaths = [...presentInputPaths, ...missingGuidePaths]
    const pathsUnderRoot = [...inputPaths, ...prior.map(row => resolve(prepared.root, row.path))]
        .map(path => publicationInputPath(prepared.root, path))
        .filter((path): path is string => path !== undefined)
    const directories = new Set([prepared.root])
    for (const path of pathsUnderRoot) {
        const segments = path.split(sep).slice(0, -1)
        let directory = prepared.root
        for (const segment of segments) {
            directory = resolve(directory, segment)
            directories.add(directory)
        }
    }
    if (directories.size > MAX_OWNED_FILES * 4 || constants.O_DIRECTORY === undefined || constants.O_NOFOLLOW === undefined) {
        return { kind: 'invalid' }
    }
    type DirectoryWatch = Readonly<{
        path: string
        handle: Awaited<ReturnType<typeof open>>
        dev: bigint
        ino: bigint
        mtimeNs: bigint
        ctimeNs: bigint
    }>
    const handles: Array<Awaited<ReturnType<typeof open>>> = []
    const watches: DirectoryWatch[] = []
    let outcome: Readonly<{ kind: 'complete'; path?: string }> | Readonly<{ kind: 'invalid' }> = { kind: 'invalid' }
    let closeFailed = false
    const stable = async (watch: DirectoryWatch): Promise<boolean> => {
        const opened = await watch.handle.stat({ bigint: true })
        const named = await lstat(watch.path, { bigint: true })
        return opened.isDirectory() && named.isDirectory() && !named.isSymbolicLink()
            && opened.dev === watch.dev && opened.ino === watch.ino
            && opened.mtimeNs === watch.mtimeNs && opened.ctimeNs === watch.ctimeNs
            && named.dev === watch.dev && named.ino === watch.ino
            && named.mtimeNs === watch.mtimeNs && named.ctimeNs === watch.ctimeNs
    }
    try {
        for (const path of [...directories].sort(compareCodeUnits)) {
            let handle: Awaited<ReturnType<typeof open>>
            try {
                handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
            } catch (error) {
                if (hasErrorCode(error, 'ENOENT') && path !== prepared.root) continue
                throw error
            }
            handles.push(handle)
            const opened = await handle.stat({ bigint: true })
            const named = await lstat(path, { bigint: true })
            if (!opened.isDirectory() || !named.isDirectory() || named.isSymbolicLink()
                || opened.dev !== named.dev || opened.ino !== named.ino) throw new RefusalError('directory identity changed')
            if (path === prepared.root && (opened.dev !== BigInt(prepared.configSourceIdentity.root.dev)
                || opened.ino !== BigInt(prepared.configSourceIdentity.root.ino))) throw new RefusalError('publication root identity changed')
            watches.push({ path, handle, dev: opened.dev, ino: opened.ino,
                mtimeNs: opened.mtimeNs, ctimeNs: opened.ctimeNs })
        }
        if (!(await Promise.all(watches.map(stable))).every(Boolean)) throw new RefusalError('directory namespace changed')
        const exact = new Set<string>()
        const physical: Array<Readonly<{ dev: number; ino: number }>> = []
        for (const path of [...new Set(inputPaths)].sort(compareCodeUnits)) {
            const input = publicationInputPath(prepared.root, path)
            if (input) exact.add(input)
            let status: Awaited<ReturnType<typeof lstat>>
            try {
                status = await lstat(path)
            } catch (error) {
                if (hasErrorCode(error, 'ENOENT')
                    && missingGuidePaths.has(path) && !requiredPresentPaths.has(path)) continue
                throw error
            }
            physical.push({ dev: status.dev, ino: status.ino })
        }
        for (const row of [...prior].sort((left, right) => compareCodeUnits(left.path, right.path))) {
            if (exact.has(row.path)) {
                outcome = { kind: 'complete', path: row.path }
                break
            }
            const path = resolve(prepared.root, row.path)
            let status: Awaited<ReturnType<typeof lstat>>
            try {
                status = await lstat(path)
            } catch (error) {
                if (hasErrorCode(error, 'ENOENT')) continue
                throw error
            }
            if (physical.some(input => input.dev === status.dev && input.ino === status.ino)) {
                outcome = { kind: 'complete', path: row.path }
                break
            }
        }
        if (outcome.kind === 'invalid') outcome = { kind: 'complete' }
        if (!(await Promise.all(watches.map(stable))).every(Boolean)) outcome = { kind: 'invalid' }
    } catch {
        // an unobservable directory is reported as an invalid read.
        outcome = { kind: 'invalid' }
    } finally {
        for (const handle of handles.reverse()) try { await handle.close() } catch { /* an unobservable directory is reported as an invalid read. */ closeFailed = true }
    }
    return closeFailed ? { kind: 'invalid' } : outcome
}

async function surfaceObservationMaxBytes(root: string, path: string): Promise<number | undefined> {
    const target = confined(root, path)
    if (!target) return undefined
    try {
        const status = await lstat(target)
        if (!status.isFile() || status.isSymbolicLink()) return 1
        if (!Number.isSafeInteger(status.size) || status.size < 0) return undefined
        return Math.min(MAX_GENERATED_BYTES, Math.max(1, status.size))
    } catch (error) {
        return hasErrorCode(error, 'ENOENT') ? 1 : undefined
    }
}

export type SurfaceState = Readonly<{ observed: readonly SurfaceObservedEntry[]; raw: ReadonlyMap<string, AnchoredEntry>; opaque: ReadonlySet<string> }>

/** The ledger and surfaces one observation read together, for a check to judge as they were then. */
export type PublicationObservedState = Readonly<{ ownership: OwnershipState; surfaceState: SurfaceState }>

/** The entry reads that observe every surface path this environment declares or its prior ledger owned, in path order. */
export async function surfaceObservationReads(
    prepared: PreparedEnvironment,
    prior: readonly Readonly<{ path: string }>[],
): Promise<Readonly<{ paths: readonly string[]; requests: readonly AnchoredRootedReadRequest[] }> | undefined> {
    const paths = new Set([...prepared.surfaces.map(row => row.path), ...prior.map(row => row.path)])
    if (prepared.surfaces.some(row => row.path === 'opencode.jsonc')) paths.add('opencode.json')
    const orderedPaths = [...paths].sort(compareCodeUnits)
    const maxBytes = await Promise.all(orderedPaths.map(path => surfaceObservationMaxBytes(prepared.root, path)))
    if (maxBytes.some(limit => limit === undefined)) return undefined
    return { paths: orderedPaths, requests: orderedPaths.map((path, index) => ({
        root: prepared.root, path, maxBytes: maxBytes[index]!, action: 'read-entry' as const,
    })) }
}

export function surfaceStateFrom(paths: readonly string[], results: readonly AnchoredBatchReadResult[]): SurfaceState | undefined {
    if (results.length !== paths.length) return undefined
    const raw = new Map<string, AnchoredEntry>()
    const observed: SurfaceObservedEntry[] = []
    const opaque = new Set<string>()
    for (const [index, path] of paths.entries()) {
        const entry = results[index]!
        if (entry.kind === 'invalid') return undefined
        if (entry.kind === 'complete') return undefined
        raw.set(path, entry)
        if (entry.kind === 'missing') observed.push({ path, kind: 'missing' })
        else if (entry.kind === 'file') {
            let bytes: string
            try { bytes = new TextDecoder('utf-8', { fatal: true }).decode(entry.bytes) } catch {
                // undecodable bytes make the path opaque, never owned.
                opaque.add(path)
                continue
            }
            observed.push({ path, kind: 'file', bytes, sha256: entry.sha256, identity: sourceIdentity(entry.identity) })
        } else if (entry.kind === 'symlink') observed.push({ path, kind: 'symlink', target: entry.target, identity: JSON.stringify(entry.identity) })
        else observed.push({ path, kind: 'other', identity: 'other' })
    }
    return { observed, raw, opaque }
}

export async function observeSurfaceState(
    prepared: PreparedEnvironment,
    prior: readonly SurfacePriorOwnedEntry[],
    adapters: GeneratedEnvironmentCommandAdapters,
): Promise<SurfaceState | undefined> {
    const reads = await surfaceObservationReads(prepared, prior)
    if (!reads) return undefined
    const entries = await readAnchoredRoots(reads.requests, prepared.node, adapters)
    if (!entries || entries.kind !== 'complete') return undefined
    return surfaceStateFrom(reads.paths, entries.results)
}

/** Names the surface destination that kept the surfaces from being read, when the disk shows one. */
export function surfaceStateRefusal(prepared: PreparedEnvironment, prior: readonly Readonly<{ path: string }>[]): Promise<RefusalOutcome> {
    const paths = [...new Set([...prepared.surfaces.map(row => row.path), ...prior.map(row => row.path)])].sort(compareCodeUnits)
    return obstructedRefusal(prepared.root, paths, 'SURFACE_STATE_CONFLICT', 'surface state could not be observed safely', 'surfaces')
}

export async function classifyOwnedState(
    prepared: PreparedEnvironment,
    manifest: OwnershipManifest | undefined,
    raw: ReadonlyMap<string, AnchoredBatchReadResult>,
): Promise<GeneratedPathClassificationResult> {
    const current = generatedPathFacts(prepared, 'declared-before-sync')
    if (current.kind !== 'complete') return current
    const historical = manifest ? projectGeneratedPathFacts(manifest, { root: prepared.root, cockpitId: prepared.cockpitId, configPath: prepared.configPath }, []) : { kind: 'complete' as const, facts: [] }
    if (historical.kind !== 'complete') return historical
    const previous = new Map(historical.facts.map(fact => [fact.path, fact]))
    const desired = new Map(current.facts.map(fact => [fact.path, fact]))
    const facts: GeneratedPathFact[] = []
    const observations: Array<Record<string, unknown>> = []
    for (const [path, observed] of raw) {
        const fact = observed.kind === 'missing'
            ? desired.get(path) ?? previous.get(path) : previous.get(path) ?? desired.get(path)
        if (!fact) continue
        facts.push(fact)
        if (observed.kind === 'file') observations.push({ path, kind: 'file', bytes: observed.bytes, confinement: 'confined', identity: sourceIdentity(observed.identity) })
        else observations.push({ path, kind: observed.kind, confinement: observed.kind === 'missing' ? 'confined' : 'unknown' })
    }
    return classifyGeneratedPaths(facts, observations)
}

export function planObservedSurfaces(
    prepared: PreparedEnvironment,
    priorOwned: readonly SurfacePriorOwnedEntry[],
    state: SurfaceState,
): SurfaceChangePlanResult {
    const plan = planSurfaceChanges({ configuredHarnesses: [...prepared.configuredHarnesses].sort(),
        desired: prepared.surfaces.filter(row => !state.opaque.has(row.path)),
        priorOwned: priorOwned.filter(row => !state.opaque.has(row.path)), observed: state.observed })
    if (plan.kind !== 'complete') return plan
    const extra: SurfaceChange[] = []
    for (const path of state.opaque) {
        const prior = priorOwned.find(row => row.path === path)
        const desired = prepared.surfaces.find(row => row.path === path)
        const raw = state.raw.get(path)
        if (!prior || prior.kind !== 'file' || raw?.kind !== 'file' || prior.sha256 !== raw.sha256
            || desired && desired.kind !== 'file') return { kind: 'refusal', diagnostic: { code: 'SURFACE_STATE_CONFLICT', message: 'opaque surface bytes do not match authenticated whole-file ownership', target: path } }
        extra.push(desired ? { kind: 'write', path, desired } : { kind: 'remove', path, priorOwned: prior })
    }
    const actions = [...plan.actions, ...extra].sort((a, b) => (a.kind === 'write' ? 0 : 1) - (b.kind === 'write' ? 0 : 1) || compareCodeUnits(a.path, b.path))
    return { kind: 'complete', actions }
}

/** A hand edit to a merged adopted file belongs in its adopted copy; say so where the conflict is reported. */
export function surfacePlanRefusal(prepared: PreparedEnvironment, diagnostic: SurfaceDiagnostic, unfinishedInit?: UnfinishedInit): RefusalOutcome {
    const adopted = diagnostic.code === 'SURFACE_STATE_CONFLICT'
        ? prepared.adoptedSources.find(source => source.path === `${ADOPTED_SURFACE_ROOT}/${diagnostic.target}`) : undefined
    // Plain sync met a setup file an unfinished init published and can no longer vouch for; the
    // person needs to hear about that init, not only that the file is unrecorded.
    if (diagnostic.code === 'SURFACE_STATE_CONFLICT' && unfinishedInit && !unfinishedInit.surfaces
        && diagnostic.target !== undefined && unfinishedInit.published.includes(diagnostic.target)) {
        return refuse(diagnostic.code, `${diagnostic.message}; an unfinished init for this root (--target ${unfinishedInit.target}) published it, and it no longer holds the bytes that init recorded or the installed cockpit package changed since`,
            diagnostic.target, `resume that init with ${initCommand({ root: unfinishedInit.root, target: unfinishedInit.target })} and the options you started it with, which shows its current preview; or ask the person who ran init before you remove cockpit.toml and the files it published so init starts again`)
    }
    return adopted
        ? refuse(diagnostic.code, `${diagnostic.message}; ${diagnostic.target} is merged from ${adopted.path}`, diagnostic.target,
            `make the change in ${adopted.path}, then ask the person who owns the cockpit before you delete ${adopted.path}, and run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml>`)
        : refuse(diagnostic.code, diagnostic.message, diagnostic.target, diagnostic.fix)
}

function surfaceMutations(
    actions: readonly SurfaceChange[],
    raw: ReadonlyMap<string, AnchoredEntry>,
    compactSurfacePaths: ReadonlySet<string>,
): readonly PublicationMutation[] | undefined {
    const compactAnchorFor = (path: string): string | undefined => {
        return SURFACE_PUBLICATION_ANCHORS.find(anchor => path.startsWith(`${anchor}/`))
    }
    const result: PublicationMutation[] = []
    for (const action of actions) {
        if (action.kind === 'already-absent') continue
        const current = raw.get(action.path) ?? { kind: 'missing' as const }
        const expected = expectedState(current)
        if (!expected) return undefined
        // Removals pack under the same anchors as writes: taking a tool off the list removes as
        // many directories as adding it wrote.
        if (action.kind === 'remove' && action.postimage === undefined) {
            const compactAnchor = compactAnchorFor(action.path)
            result.push({ path: action.path, phase: 'stale', operation: 'remove-file', expected,
                ...(compactAnchor ? { compactAnchor } : {}) })
        } else if (action.kind === 'write') {
            const compactAnchor = compactSurfacePaths.has(action.path) ? compactAnchorFor(action.path) : undefined
            const bytes = action.desired.kind === 'file' ? action.desired.bytes : action.postimage
            if (bytes === undefined) return undefined
            result.push({ path: action.path, phase: 'desired', operation: 'write-file', bytes, sha256: sha256(bytes), expected,
                ...(compactAnchor ? { compactAnchor } : {}) })
        } else if (action.postimage !== undefined) result.push({ path: action.path, phase: 'stale', operation: 'write-file', bytes: action.postimage,
            sha256: sha256(action.postimage), expected })
    }
    return result
}

/** Every whole-file environment output this environment declares or its prior ledger owned, in path order. */
function environmentTargets(prepared: PreparedEnvironment, manifest: OwnershipManifest | undefined): readonly string[] {
    const surfacePaths = new Set(prepared.surfaces.map(row => row.path))
    const prior = (manifest?.entries ?? []).filter(row => !('harnesses' in row) && !surfacePaths.has(row.path)).map(row => row.path)
    return [...new Set([...prior, ...prepared.owned.map(row => row.path)])].sort(compareCodeUnits)
}

async function environmentMutations(
    prepared: PreparedEnvironment,
    manifest: OwnershipManifest | undefined,
    paths: readonly string[],
    entries: AnchoredBatchOutcome | undefined,
): Promise<Readonly<{ kind: 'complete'; mutations: readonly PublicationMutation[] }> | Readonly<{ kind: 'invalid'; path: string }>> {
    const prior = manifest?.entries ?? []
    const surfacePaths = new Set(prepared.surfaces.map(row => row.path))
    const priorEnvironment = new Map(prior.filter((row): row is EnvironmentOwnershipEntry => !('harnesses' in row) && !surfacePaths.has(row.path)).map(row => [row.path, row]))
    const desired = new Map(prepared.owned.map(row => [row.path, row]))
    const mutations: PublicationMutation[] = []
    if (!entries) return { kind: 'invalid', path: paths[0] ?? 'generated-environment' }
    if (entries.kind === 'invalid') return { kind: 'invalid', path: paths[entries.index] ?? paths[0] ?? 'generated-environment' }
    if (entries.results.length !== paths.length) return { kind: 'invalid', path: paths[0] ?? 'generated-environment' }
    const classified = await classifyOwnedState(prepared, manifest, new Map(paths.map((path, index) => [path, entries.results[index]!])))
    if (classified.kind !== 'complete') return { kind: 'invalid', path: classified.diagnostic.target ?? 'generated-environment' }
    const unknown = classified.paths.find(row => row.state === 'unknown')
    if (unknown) return { kind: 'invalid', path: unknown.fact.path }
    for (const [index, path] of paths.entries()) {
        const current = entries.results[index]!
        if (current.kind === 'complete') return { kind: 'invalid', path }
        const expected = expectedState(current)
        if (!expected) return { kind: 'invalid', path }
        const owned = priorEnvironment.get(path)
        const next = desired.get(path)
        if (current.kind !== 'missing' && (!owned || current.kind !== 'file'
            || current.sha256 !== owned.sha256 && next?.sha256 !== owned.sha256)) {
            return { kind: 'invalid', path }
        }
        if (next) {
            if (current.kind === 'file' && current.sha256 === next.sha256) continue
            mutations.push({ path, phase: 'desired', operation: 'write-file', bytes: next.bytes, sha256: next.sha256, expected })
        } else if (current.kind === 'file') mutations.push({ path, phase: 'stale', operation: 'remove-file', expected })
    }
    return { kind: 'complete', mutations }
}

export async function preparePublication(
    input: GeneratedEnvironmentSyncInput,
    adapterOverrides: Partial<GeneratedEnvironmentCommandAdapters> = {},
    seed?: PreparedEnvironment,
    knownOwnership?: OwnershipState,
): Promise<RefusalOutcome | Readonly<{
    prepared: PreparedEnvironment; ownership: OwnershipState; observed?: PublicationObservedState; plan: PublicationPlan
}> | Readonly<{
    prepared: PreparedEnvironment; ownership: OwnershipState; observed?: PublicationObservedState; refusal: RefusalOutcome
}>> {
    const request = syncCommandInput(input)
    if (!request) return refuse('GENERATED_INPUT_INVALID', 'generated environment command input is invalid', 'generated-environment')
    const adapters = mergedAdapters(adapterOverrides)
    const base = seed ?? await prepare({ configPath: request.configPath }, adapters)
    if ('status' in base) return base
    const ownership = knownOwnership ?? await readOwnership(base, adapters)
    if (ownership.kind === 'unsupported') return refuse(
        'GENERATED_OWNERSHIP_FORMAT_UNSUPPORTED', `generated ownership format ${ownership.format} is not supported`, OWNERSHIP_PATH,
    )
    if (ownership.kind === 'invalid') return obstructedRefusal(base.root, [OWNERSHIP_PATH],
        'GENERATED_OWNERSHIP_INVALID', 'generated ownership metadata is malformed or unsafe', OWNERSHIP_PATH,
        'restore the last trusted ownership metadata before syncing',
    )
    if (ownership.kind === 'complete' && ownership.manifest.cockpitId !== base.cockpitId) {
        const recorded = await renamedStackRefusal(base)
        if (recorded) return recorded
    }
    const unfinishedInit = ownership.kind === 'missing' && !request.bootstrapState
        ? await unfinishedInitSurfaces(base.root, base.node, adapters) : undefined
    const adoptedBootstrap = ownership.kind !== 'missing' ? undefined : request.bootstrapState
        ? await authenticatedBootstrapPriorSurfaces(base.root, request.bootstrapState, base.node, adapters)
        : unfinishedInit?.surfaces
    if (ownership.kind === 'missing' && request.bootstrapState && !adoptedBootstrap) return refuse(
        'GENERATED_OWNERSHIP_INVALID', 'the setup skill files init published no longer hold the bytes it recorded, or the installed cockpit package changed since init published them, so sync cannot take them over as cockpit\'s own', 'bootstrap',
        `if the cockpit package was upgraded, run ${initCommand({ args: '--json' })} and accept its fresh preview; otherwise restore the setup skill files init published (its --json preview lists them under result.files), or ask the person who ran init before you remove cockpit.toml and those files so init starts again`,
    )
    if (ownership.kind !== 'missing' && request.bootstrapState) return refuse(
        'GENERATED_OWNERSHIP_INVALID', 'bootstrap adoption is only valid before the first ownership manifest', 'bootstrap',
    )
    if (ownership.kind === 'missing' && await expectedOutputExists(base)) return refuse(
        'GENERATED_OWNERSHIP_MISSING', 'generated outputs exist without durable ownership metadata', OWNERSHIP_PATH,
        'restore the last trusted ownership metadata before syncing',
    )
    // The ledger must still be the one observed before anything is rendered from it.
    const ledgerUnchanged: SurfacePreflight = {
        read: { root: base.root, path: OWNERSHIP_PATH, maxBytes: MAX_OWNERSHIP_BYTES, action: 'read-entry' },
        refusal: current => (ownership.kind === 'missing' ? current.kind !== 'missing'
            : current.kind !== 'file' || current.sha256 !== ownership.sha256
                || sourceIdentity(current.identity) !== sourceIdentity(ownership.identity)) ? refuse(
            'GENERATED_OWNERSHIP_INVALID', 'generated ownership metadata changed after observation', OWNERSHIP_PATH,
        ) : undefined,
    }
    const priorEntries = ownership.kind === 'complete' ? ownership.manifest.entries : []
    const priorSurfaces = [...priorEntries.filter((row): row is SurfacePriorOwnedEntry => 'harnesses' in row), ...(adoptedBootstrap ?? [])]
        .sort((left, right) => compareCodeUnits(left.path, right.path))
    const prepared = await prepareSurfaces(base, priorSurfaces, adapters, request.approveDeclaredMcp === true, request.bindWorktree === true, ledgerUnchanged)
    if ('status' in prepared) return prepared
    const ownedInput = await ownedInputOverlap(prepared, priorEntries)
    if (ownedInput.kind === 'invalid') return obstructedRefusal(prepared.root, priorEntries.map(row => row.path),
        'GENERATED_OWNERSHIP_INVALID', 'authenticated input identity could not be compared with generated ownership metadata', OWNERSHIP_PATH,
        'restore the last trusted ownership metadata before syncing',
    )
    if (ownedInput.path) return refuse(
        'GENERATED_OWNERSHIP_INVALID', 'generated ownership metadata overlaps an authenticated input', ownedInput.path,
        'restore the last trusted ownership metadata before syncing',
    )
    // One read observes the ledger, every surface and every environment output, for this
    // classification and for admission, which adopts these rows instead of reading them again.
    const manifest = ownership.kind === 'complete' ? ownership.manifest : undefined
    const surfaceRefusal = () => surfaceStateRefusal(prepared, priorSurfaces)
    const surfaceReads = await surfaceObservationReads(prepared, priorSurfaces)
    if (!surfaceReads) return surfaceRefusal()
    const environmentPaths = environmentTargets(prepared, manifest)
    const observed = await observePublicationTargets(prepared.root, [
        { path: OWNERSHIP_PATH, maxBytes: MAX_OWNERSHIP_BYTES },
        ...surfaceReads.requests.map(({ path, maxBytes }) => ({ path, maxBytes })),
        ...environmentPaths.map(path => ({ path, maxBytes: MAX_GENERATED_BYTES })),
    ], prepared.node, adapters)
    const surfaceEnd = 1 + surfaceReads.paths.length
    const failed = observed.reads?.kind === 'invalid' ? observed.reads.index : undefined
    // The ledger read cleanly twice before this; one that no longer reads is one that changed.
    if (failed === 0) return refuse('GENERATED_OWNERSHIP_INVALID', 'generated ownership metadata changed after observation', OWNERSHIP_PATH)
    // A failure that names no row blames none of the ledger, surfaces and outputs it covered.
    if (!observed.reads) return unplacedReadRefusal()
    // A surface whose read failed, for growing past its hint or anything else, is refused, never read again.
    if (failed !== undefined && failed < surfaceEnd) return surfaceRefusal()
    // An environment output that failed dropped the surface rows read before it, so those alone are
    // read again: the surfaces are judged first, and the failed output is refused without a retry.
    const surfaceState = failed === undefined && observed.reads.kind === 'complete'
        ? surfaceStateFrom(surfaceReads.paths, observed.reads.results.slice(1, surfaceEnd))
        : await observeSurfaceState(prepared, priorSurfaces, adapters)
    if (!surfaceState) return surfaceRefusal()
    const classified = await classifyOwnedState(prepared, manifest, surfaceState.raw)
    if (classified.kind !== 'complete') return refuse(classified.diagnostic.code, classified.diagnostic.message, classified.diagnostic.target)
    const unknown = classified.paths.filter(row => row.state === 'unknown').flatMap(row => row.diagnostics)
    if (unknown.length) {
        // The plan finds the team's whole files, so both are reported together: a first sync meets them all at once.
        const plan = planObservedSurfaces(prepared, priorSurfaces, surfaceState)
        const planned = plan.kind === 'refusal' && !unknown.some(row => row.target === plan.diagnostic.target)
            ? surfacePlanRefusal(prepared, plan.diagnostic, unfinishedInit).diagnostics : []
        return { ...refuse('SURFACE_STATE_CONFLICT', unknown[0]!.message),
            diagnostics: [...unknown.map(row => ({ severity: 'error' as const, ...row })), ...planned] }
    }
    // The ledger this read saw, beside the surfaces it saw. The ownership above was read before
    // rendering, so a ledger changed since then shows here, and admission refuses it.
    const seen = failed === undefined && observed.reads.kind === 'complete'
        ? { ownership: ownershipFrom(prepared, observed.reads.results[0]!), surfaceState } : undefined
    const effectivePriorSurfaces = priorSurfaces
    const environment = await environmentMutations(prepared, manifest, environmentPaths, observed.reads.kind === 'complete'
        ? { kind: 'complete', results: observed.reads.results.slice(surfaceEnd) } : { kind: 'invalid', index: observed.reads.index - surfaceEnd })
    if (environment.kind === 'invalid') return { prepared, ownership, ...(seen ? { observed: seen } : {}), refusal: await obstructedRefusal(
        prepared.root, [environment.path], 'GENERATED_STALE_ARTIFACT_DRIFT', 'a generated whole-file path is unmanaged, changed, or unsafe', environment.path,
    ) }
    const plan = planObservedSurfaces(prepared, effectivePriorSurfaces, surfaceState)
    if (plan.kind !== 'complete') return surfacePlanRefusal(prepared, plan.diagnostic, unfinishedInit)
    const surface = surfaceMutations(plan.actions, surfaceState.raw, prepared.compactSurfacePaths)
    if (!surface) return refuse('SURFACE_STATE_CONFLICT', 'surface change plan could not be admitted', 'surfaces')
    const all = [...environment.mutations, ...surface]
    if (new Set(all.map(row => row.path)).size !== all.length) return refuse('SURFACE_PATH_CONFLICT', 'generated output estates overlap', 'generated-environment')
    const publication = await admitPublicationPlan({
        authority: { root: prepared.root, cockpitId: prepared.cockpitId, configPath: prepared.configPath },
        generation: prepared.generation,
        sourceSha256: prepared.sourceSha256,
        rootIdentity: prepared.configSourceIdentity.root,
        node: prepared.node,
        mode: 'sync',
        ledgerExpected: ownership.kind === 'missing' ? { kind: 'missing' }
            : { kind: 'file', sha256: ownership.sha256, identity: ownership.identity.file },
        nextLedgerBytes: encodeOwnershipManifest(prepared).bytes,
        mutations: all,
        surfaceActions: plan.actions,
        ...(observed.observation ? { observation: observed.observation } : {}),
    }, adapters)
    if (publication.kind === 'refusal') return { prepared, ownership, ...(seen ? { observed: seen } : {}), refusal: publication }
    return { prepared, ownership, ...(seen ? { observed: seen } : {}), plan: publication.plan }
}
