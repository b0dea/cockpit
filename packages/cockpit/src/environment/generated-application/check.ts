import { installedPackageMetadata } from '../../package-metadata.js'
import { proposeGeneratedEnvironmentRepair } from '../../repair.js'
import { dirname, join, resolve } from 'node:path'
import { loadCockpitConfig, observeConfigSource } from '../../config/load.js'
import type { Diagnostic } from '../../diagnostics.js'
import { stackEnvFilePath } from '../../schema.js'
import { classifyGeneratedPaths, encodeOwnershipManifest, type SurfacePriorOwnedEntry } from '../../surfaces/ownership.js'
import { SIBLING_GUIDE_MARKER } from '../../surfaces/projection.js'
import type { SurfaceObservedEntry } from '../../surfaces/sync.js'
import { nodeAuthority, readAnchoredFile, readAnchoredBatches, readAnchoredRoots, type AnchoredBatchOutcome, type PublicationCurrentnessRead,
    type PublicationPlan } from '../../generated-environment/transaction.js'
import { errorCause, RefusalError } from '../contract.js'
import { observationEnvironment, resolveDockerExecutable } from '../executable.js'
import { assessComposeTopology, composeProjectDirectory, observeComposeTopology } from '../compose-topology.js'
import { sharedVolumeNames, suppliedVariables, unresolvedComposeVariables } from '../compose-variables.js'
import { envFileUnavailable, readComposeArtifacts, readComposeEnvFile, unresolvedVariables } from '../runtime.js'
import { declaredRuntime } from '../declaration.js'
import { profileVariables } from '../ports.js'
import { siblingLocation } from '../sibling-checkouts.js'
import { refusalOutcome as refuse } from '../../refusal.js'
import {
    type GeneratedEnvironmentCommandAdapters,
    type GeneratedEnvironmentCommandInput,
    type GeneratedEnvironmentCommandOutcome,
    type GeneratedEnvironmentCurrentness,
    type GeneratedEnvironmentRepairAuthority,
    MAX_GENERATED_BYTES,
    MAX_OWNERSHIP_BYTES,
    OWNERSHIP_PATH,
    type PreparedEnvironment,
    compareCodeUnits,
    complete,
    defaultAdapters,
    generatedPathFacts,
    mergedAdapters,
    overrideChangedRefusal,
    sha256,
    sourceIdentity,
} from './shared.js'
import { type OwnershipState, ownershipFrom, prepare, readOwnership } from './prepare.js'
import {
    classifyOwnedState,
    inputSourceReads,
    inputSourcesCurrent,
    observeSurfaceState,
    ownedInputOverlap,
    planObservedSurfaces,
    preparePublication,
    surfaceObservationReads,
    surfacePlanRefusal,
    surfaceStateFrom,
    type SurfaceState, surfaceStateRefusal
} from './publication.js'
import { obstructedRefusal } from './path-obstacle.js'
import { prepareSurfaces } from './surfaces.js'

interface RepairRecord {
    readonly prepared: PreparedEnvironment
    readonly plan: PublicationPlan
    readonly adapters: GeneratedEnvironmentCommandAdapters
}
export const issuedRepairs = new WeakMap<GeneratedEnvironmentRepairAuthority, RepairRecord>()

export function issueRepairAuthority(record: RepairRecord): GeneratedEnvironmentRepairAuthority {
    const authority: GeneratedEnvironmentRepairAuthority = { kind: 'generated-environment-repair' }
    issuedRepairs.set(authority, record)
    return authority
}

export async function prepareGeneratedEnvironmentCurrentness(
    input: GeneratedEnvironmentCommandInput,
    adapterOverrides: Partial<GeneratedEnvironmentCommandAdapters> = {},
): Promise<GeneratedEnvironmentCurrentness> {
    const adapters = mergedAdapters(adapterOverrides)
    const base = await prepare(input, adapters)
    const ownership = 'status' in base ? undefined : await readOwnership(base, adapters)
    const publication = 'status' in base ? base : await preparePublication(input, adapters, base, ownership)
    const prepared = 'prepared' in publication ? publication.prepared : undefined
    // Check judges the ledger and outputs this preparation observed together, or observes them itself when
    // that read did not complete; its inputs are read again at the end.
    const outcome = 'status' in publication ? publication : await checkCanonicalGeneratedEnvironment(input, prepared, adapters,
        publication.observed ? { observed: publication.observed } : {})
    const authority = prepared && 'plan' in publication
        ? issueRepairAuthority({ prepared, plan: publication.plan, adapters }) : undefined
    return {
        outcome,
        changes: 'plan' in publication ? publication.plan.changes : [],
        storedProducer: ownership?.kind === 'complete' ? ownership.manifest.producer : null,
        currentProducer: { package: installedPackageMetadata.name, version: installedPackageMetadata.version,
            sourceRevision: installedPackageMetadata.cockpitSourceRevision },
        fixContext: { resolvedConfigPath: prepared?.configPath ?? null,
            generatedTargets: prepared ? [...prepared.owned, ...prepared.surfaces].map(row => row.path) : [] },
        mcpServers: prepared?.mcpServers ?? [],
        ...(authority ? { repairAuthority: authority } : {}),
        ...('status' in publication ? { repairRefusal: publication }
            : 'refusal' in publication ? { repairRefusal: publication.refusal } : {}),
    }
}

// Each copied guide carries a marker naming its sibling, path and digest, so the guides whose copy in
// the AGENTS.md on disk differs from the one sync would write can be named rather than the file alone.
function staleSiblingGuides(prepared: PreparedEnvironment, observed: readonly SurfaceObservedEntry[]): readonly string[] {
    const desired = prepared.surfaces.find(entry => entry.path === 'AGENTS.md')
    const current = observed.find(entry => entry.path === 'AGENTS.md')
    const markers = (text: string) => new Map([...text.matchAll(SIBLING_GUIDE_MARKER)].map(match => [`${match[1]}/${match[2]}`, match[3]]))
    const want = markers(desired?.kind === 'shared-region' && desired.region.format === 'markdown-delimited' ? desired.region.bytes : '')
    const have = markers(current?.kind === 'file' ? current.bytes : '')
    return [...new Set([...want.keys(), ...have.keys()])].filter(key => want.get(key) !== have.get(key)).sort(compareCodeUnits)
}

/** Ownership and surface state already observed for this exact preparation. */
interface CanonicalObservation {
    readonly ownership: OwnershipState
    readonly surfaceState: SurfaceState
}

/**
 * Observes the ledger, every surface and every input in one request list, outputs before inputs, so
 * no verdict rests on an input read before the output it is judged against. The surfaces are the
 * ones this preparation declares; a ledger that still owns another path, or any failed read, leaves
 * the observation to the step-by-step reads, which name the first failure.
 */
async function observeCanonical(
    prepared: PreparedEnvironment,
    adapters: GeneratedEnvironmentCommandAdapters,
    read: PublicationCurrentnessRead | undefined,
): Promise<(CanonicalObservation & { readonly inputs?: AnchoredBatchOutcome }) | undefined> {
    const surfaces = await surfaceObservationReads(prepared, [])
    if (!surfaces) return undefined
    const inputs = inputSourceReads(prepared)
    const requests = [{ root: prepared.root, path: OWNERSHIP_PATH, maxBytes: MAX_OWNERSHIP_BYTES, action: 'read-entry' as const },
        ...surfaces.requests, ...inputs]
    const reads = read ? await read(requests) : await readAnchoredRoots(requests, prepared.node, adapters)
    if (reads?.kind !== 'complete' || reads.results.length !== requests.length) return undefined
    const ownership = ownershipFrom(prepared, reads.results[0]!)
    const prior = ownership.kind === 'complete' ? ownership.manifest.entries.filter((row): row is SurfacePriorOwnedEntry => 'harnesses' in row) : []
    if (prior.some(row => !surfaces.paths.includes(row.path))) return undefined
    const surfaceState = surfaceStateFrom(surfaces.paths, reads.results.slice(1, 1 + surfaces.paths.length))
    return surfaceState && { ownership, surfaceState, inputs: { kind: 'complete', results: reads.results.slice(1 + surfaces.paths.length) } }
}

export async function checkCanonicalGeneratedEnvironment(
    input: GeneratedEnvironmentCommandInput,
    seed?: PreparedEnvironment,
    adapters: GeneratedEnvironmentCommandAdapters = defaultAdapters,
    options: Readonly<{ observed?: CanonicalObservation; read?: PublicationCurrentnessRead }> = {},
): Promise<GeneratedEnvironmentCommandOutcome> {
    const base = seed ?? await prepare(input, adapters)
    if ('status' in base) return base
    const seeded = base.surfaceManifest ? base : undefined
    // Owned outputs are read before inputs; see observeCanonical.
    const canonicalReads = seeded && await readCanonical(seeded, adapters)
    const observation: (CanonicalObservation & { readonly inputs?: AnchoredBatchOutcome }) | undefined
        = options.observed ?? (seeded && await observeCanonical(seeded, adapters, options.read))
    const ownership = observation?.ownership ?? await readOwnership(base, adapters)
    if (ownership.kind === 'unsupported') return refuse(
        'GENERATED_OWNERSHIP_FORMAT_UNSUPPORTED', `generated ownership format ${ownership.format} is not supported`, OWNERSHIP_PATH,
    )
    if (ownership.kind !== 'complete') return obstructedRefusal(base.root, [OWNERSHIP_PATH],
        ownership.kind === 'missing' ? 'GENERATED_OWNERSHIP_MISSING' : 'GENERATED_OWNERSHIP_INVALID',
        'durable generated ownership metadata is missing or invalid', OWNERSHIP_PATH,
        'restore trusted ownership metadata or run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml>',
    )
    const priorSurfaces = ownership.manifest.entries.filter((row): row is SurfacePriorOwnedEntry => 'harnesses' in row)
    const prepared = seeded ?? await prepareSurfaces(base, priorSurfaces, adapters)
    if ('status' in prepared) return prepared
    if (prepared.changedOverrideOriginals[0]) return overrideChangedRefusal(prepared.changedOverrideOriginals[0])
    const ownedInput = await ownedInputOverlap(prepared, ownership.manifest.entries)
    if (ownedInput.kind === 'invalid') return obstructedRefusal(prepared.root, ownership.manifest.entries.map(row => row.path),
        'GENERATED_OWNERSHIP_INVALID', 'authenticated input identity could not be compared with generated ownership metadata', OWNERSHIP_PATH,
        'restore trusted ownership metadata or run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml>',
    )
    if (ownedInput.path) return refuse(
        'GENERATED_OWNERSHIP_INVALID', 'generated ownership metadata overlaps an authenticated input', ownedInput.path,
        'restore trusted ownership metadata or run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml>',
    )
    const surfaceState = observation?.surfaceState ?? await observeSurfaceState(prepared, priorSurfaces, adapters)
    if (!surfaceState) return surfaceStateRefusal(prepared, priorSurfaces)
    const classified = await classifyOwnedState(prepared, ownership.manifest, surfaceState.raw)
    if (classified.kind !== 'complete') return refuse(classified.diagnostic.code, classified.diagnostic.message, classified.diagnostic.target)
    const unknown = classified.paths.find(row => row.state === 'unknown')
    if (unknown) return refuse('SURFACE_STATE_CONFLICT', unknown.diagnostics[0]!.message, unknown.fact.path, unknown.diagnostics[0]!.fix)
    const effectivePriorSurfaces = priorSurfaces
    const surfacePaths = new Set(prepared.surfaces.map(row => row.path))
    const staleEnvironment = ownership.manifest.entries.filter(row => !('harnesses' in row) && !surfacePaths.has(row.path)
        && !prepared.owned.some(file => file.path === row.path))
    if (staleEnvironment.length > 0) return refuse('GENERATED_STALE_ARTIFACT', 'a formerly owned generated artifact remains in durable ownership metadata', staleEnvironment[0]!.path,
        'run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml>, which removes it')
    const required = generatedPathFacts(prepared, 'required-after-sync')
    if (required.kind !== 'complete') return refuse(required.diagnostic.code, required.diagnostic.message, required.diagnostic.target)
    // A seeded check already read the outputs; a read that failed is judged, never repeated.
    const reads = seeded ? canonicalReads : await readCanonical(prepared, adapters)
    // An indexed refusal omits the prefix receipts. Reobserve only that prefix to retain
    // first-failure ordering; the failed row remains fatal even if a later read could succeed.
    for (const [index, file] of prepared.generated.entries()) {
        try {
            const read = reads?.kind === 'complete' ? reads.results[index]
                : reads?.kind === 'invalid' && index < reads.index
                    ? await readAnchoredFile(prepared.root, file.path, MAX_GENERATED_BYTES, prepared.node, adapters)
                    : undefined
            if (!read || read.kind !== 'complete') throw new RefusalError('generated artifact unavailable')
            const fact = required.facts.find(fact => fact.path === file.path)!
            const classification = classifyGeneratedPaths([fact], [{ path: file.path, kind: 'file', bytes: read.bytes,
                confinement: 'confined', identity: sourceIdentity(read.identity) }])
            if (classification.kind !== 'complete' || classification.paths[0]?.state === 'unknown') return refuse(
                'GENERATED_ARTIFACT_MISSING', 'owned generated artifact could not be classified safely', file.path, 'run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml>',
            )
            if (classification.paths[0]?.state !== 'unchanged') return refuse(
                'GENERATED_ARTIFACT_DRIFT', 'owned generated artifact differs from canonical bytes', file.path, 'run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml>',
            )
        } catch (error) {
            return refuse('GENERATED_ARTIFACT_MISSING', `owned generated artifact became unreadable: ${errorCause(error)}`, file.path, 'run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml>')
        }
    }
    const comparison = planObservedSurfaces(prepared, effectivePriorSurfaces, surfaceState)
    if (comparison.kind !== 'complete') return surfacePlanRefusal(prepared, comparison.diagnostic)
    const drift = comparison.actions.map(action => action.path)
    const stale = comparison.actions.find(action => action.kind === 'remove')
    if (stale) return refuse('GENERATED_ARTIFACT_DRIFT', 'a formerly generated path is still on disk and in the ownership record', stale.path, 'run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml>')
    const staleGuides = drift.includes('AGENTS.md') ? staleSiblingGuides(prepared, surfaceState.observed) : []
    if (staleGuides.length > 0) return refuse('GENERATED_ARTIFACT_DRIFT',
        `AGENTS.md holds an out-of-date copy of ${staleGuides.join(', ')}: the guide changed in its sibling, or the declared guides changed, since the last sync`,
        'AGENTS.md', 'run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml>, then commit AGENTS.md together with the guide change')
    if (drift.length > 0) return refuse('GENERATED_ARTIFACT_DRIFT', 'owned surface state differs from the canonical model', drift[0]!, 'run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml>')
    if (ownership.bytes !== encodeOwnershipManifest(prepared).bytes) return refuse(
        'GENERATED_OWNERSHIP_DRIFT', 'generated ownership metadata differs from the current canonical manifest', OWNERSHIP_PATH,
        'run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml>',
    )
    const observedInputs = observation?.inputs
    const source = await observeConfigSource(prepared.configPath)
    if (source.state !== 'available' || source.sha256 !== prepared.sourceSha256
        || !await inputSourcesCurrent(prepared, adapters, undefined, observedInputs ? async () => observedInputs : options.read)) {
        return refuse('GENERATED_SOURCE_CHANGED', 'a generated input changed during generated environment checking', 'generated-environment')
    }
    return complete('check', prepared)
}

function readCanonical(prepared: PreparedEnvironment, adapters: GeneratedEnvironmentCommandAdapters) {
    return readAnchoredBatches(prepared.root, prepared.generated.map(file => ({
        path: file.path, maxBytes: MAX_GENERATED_BYTES, action: 'read-file' as const,
    })), prepared.node, adapters)
}

// A cockpit running its own Compose files owns that topology, so check reads it as Compose resolves
// it and reports what would break parallel stacks.
async function composeTopologyDiagnostics(
    configPath: string,
    sourceSha256: string,
    adapters: GeneratedEnvironmentCommandAdapters,
    inherited: Readonly<Record<string, string | undefined>>,
): Promise<readonly Diagnostic[]> {
    const loaded = await loadCockpitConfig(configPath)
    if (loaded.kind !== 'complete' || loaded.result.source.sha256 !== sourceSha256) return [{ severity: 'error' as const,
        code: 'GENERATED_SOURCE_CHANGED', message: 'the configuration changed while check was reading the Compose topology', target: configPath }]
    const config = loaded.result.config
    if (declaredRuntime(config.environment) !== 'compose') return []
    // Reading the topology changes nothing, so it searches like every other observation, whichever
    // caller reached it: a package manager's relative bin must not select or refuse Docker here.
    const search = observationEnvironment(inherited)
    const environment = search.state === 'available' ? search.env : inherited
    const env = { PATH: environment.PATH, DOCKER_HOST: environment.DOCKER_HOST, DOCKER_CONTEXT: environment.DOCKER_CONTEXT,
        DOCKER_TLS_VERIFY: environment.DOCKER_TLS_VERIFY, DOCKER_CERT_PATH: environment.DOCKER_CERT_PATH }
    const [docker, node] = await Promise.all([search.state === 'available' ? resolveDockerExecutable(environment) : search, nodeAuthority()])
    const observed = docker.state !== 'available' ? { kind: 'unavailable' as const, reason: docker.reason }
        : !node ? { kind: 'unavailable' as const, reason: 'the current Node executable could not be authenticated' }
            : await observeComposeTopology({ root: dirname(loaded.result.source.path), references: config.environment.compose_files,
                projectName: config.cockpit.name, docker: docker.value, node, env }, adapters.execute)
    if (observed.kind !== 'complete') return [{ severity: 'error' as const, code: 'COMPOSE_TOPOLOGY_UNAVAILABLE',
        message: `check could not read the declared Compose topology, so its ports, healthchecks and images are unverified: ${observed.reason}`,
        target: config.environment.compose_files.join(', '),
        fix: 'install Docker with the Compose plugin on PATH and make `docker compose config` succeed for environment.compose_files' }]
    const root = dirname(loaded.result.source.path)
    const [files, envFiles] = await Promise.all([readComposeArtifacts(root, config.environment.compose_files),
        Promise.all((config.environment.env_files ?? []).map(entry => readComposeEnvFile(root, stackEnvFilePath(entry))))])
    // An env file is often untracked, so a fresh clone or a CI job lacks it; what it would set is unknown there, and `up` judges it.
    const refused = envFiles.flatMap((file, index) => file.kind === 'unavailable' ? [envFileUnavailable(config.environment.env_files![index]!, file.reason)] : [])
    const supplied = suppliedVariables([...Object.keys(config.ports.bases), ...config.sibling.map(sibling => sibling.var), 'COCKPIT_OWNER_ID', 'COCKPIT_STACK_ID', 'COMPOSE_PROJECT_NAME',
        ...Object.keys(profileVariables(config.environment.profiles))],
        envFiles.flatMap(file => file.kind === 'complete' ? [file.file] : []))
    const unset = envFiles.some(file => file.kind !== 'complete') ? [] : (files ?? []).flatMap(({ reference, source }) => {
        const variables = unresolvedComposeVariables(source, supplied)
        return variables.length > 0 ? [unresolvedVariables(reference, variables)] : []
    })
    const shared = (files ?? []).flatMap(({ source }) => sharedVolumeNames(source, Object.keys(config.ports.bases)))
    return [...refused, ...unset, ...shared, ...await assessComposeTopology(observed.services, {
        projectDirectory: composeProjectDirectory(root, config.environment.compose_files),
        portVariables: Object.keys(config.ports.bases),
        siblings: config.sibling.map(sibling => ({
            slug: sibling.slug, var: sibling.var, mount: sibling.mount, path: siblingLocation(root, config.cockpit.siblings_root, sibling.dir).directory })),
        hostPaths: config.environment.generated_host_paths.map(declared => ({ declared, path: resolve(root, declared) })),
        own: { root, paths: (config.environment.mounted_paths ?? []).map(path => resolve(root, path)) },
        profiles: config.environment.profiles,
    })]
}

export async function checkGeneratedEnvironment(
    input: GeneratedEnvironmentCommandInput,
    adapterOverrides: Partial<GeneratedEnvironmentCommandAdapters> = {},
): Promise<GeneratedEnvironmentCommandOutcome> {
    const adapters = mergedAdapters(adapterOverrides)
    const currentness = await prepareGeneratedEnvironmentCurrentness(input, adapters)
    const findings = currentness.outcome.kind === 'complete'
        ? await composeTopologyDiagnostics(input.configPath, currentness.outcome.result.sourceSha256, adapters, adapters.observationEnv ?? process.env) : []
    const diagnostics = [...currentness.outcome.diagnostics, ...findings]
    const outcome = findings.some(row => row.severity === 'error')
        ? { kind: 'refusal' as const, artifact: null, destination: null, result: null, status: 2 as const, diagnostics }
        : { ...currentness.outcome, diagnostics }
    return { ...outcome, fixContext: currentness.fixContext, report: {
        storedProducer: currentness.storedProducer, currentProducer: currentness.currentProducer,
        repair: proposeGeneratedEnvironmentRepair(currentness),
    } }
}
