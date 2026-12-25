import { prepareTeamMetadata, applyTeamMetadata, type TeamMetadataChange } from '../../team-metadata.js'
import { createHash } from 'node:crypto'
import { constants, lstatSync } from 'node:fs'
import { access, lstat, readFile, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describeHandler, GUARD_LOCAL_PATHS, handlerVersion, installedGuardHandler, parseGuardLocalIdentity, pinnedCockpitVersion, writeGuardLocalIdentity, type GuardHandlerIdentity } from '../../guards/local-identity.js'
import { linkedWorktreeMainCheckout, ownSyncCommand } from '../../guards/linked-worktree.js'
import { ENVIRONMENT_CODES, errorCause, hasErrorCode } from '../contract.js'
import { readBoundedFile } from '../../bounded-read.js'
import { ADOPTABLE_SURFACE_PATHS, SURFACE_TARGETS } from '../../surfaces/contract.js'
import { classifyGeneratedPaths, parseOwnershipManifest, projectGeneratedPathFacts } from '../../surfaces/ownership.js'
import { publicationCockpitId } from '../identity.js'
import { adoptedCopyPath } from '../../surfaces/adoption.js'
import { GUARD_HELD_CALLS } from '../../surfaces/harness-registry.js'
import { portablePublicationPaths, authorizePublicationPlan, runPublicationPlan } from '../../generated-environment/transaction.js'
import { refusalOutcome as refuse } from '../../refusal.js'
import { parseCockpitConfigBytes, readBoundedInput } from '../../config/load.js'
import { guardWideningUnconfirmedDiagnostic, observeGuardConfigChange } from '../../guards/policy-change.js'
import {
    type GeneratedEnvironmentCommandAdapters,
    type GeneratedEnvironmentCommandOutcome,
    type GeneratedEnvironmentRepairAuthority,
    type GeneratedEnvironmentSyncInput,
    type GuardWideningApproval,
    type PreparedEnvironment,
    type RefusalOutcome,
    OWNERSHIP_PATH,
    authenticateSiblingRoots,
    complete,
    mergedAdapters,
    overrideChangedRefusal,
    ownRecord,
    sha256,
} from './shared.js'
import { syncCommandInput } from './prepare.js'
import { inputSourcesCurrent, ownedInputOverlap, preparePublication } from './publication.js'
import { checkCanonicalGeneratedEnvironment, issueRepairAuthority, issuedRepairs } from './check.js'
import { staleMcpOutputsOnly } from './surface-outputs.js'
import { readSiblingCheckouts } from '../sibling-checkouts.js'
import { applyAgentGrants, claudeLocalSettingsPaths, locallyGrantedSiblings, planAgentGrants, writeClaudeLocalGuard } from '../served-checkout-grants.js'
import { GUARD_SCRIPT_PATH, inspectGuardRecord, writeGuardRecord } from '../../guards/guard-record.js'
import { formatShellCommand, installedSyncLine } from '../../fix-catalogue.js'
import { readPendingApprovals } from '../../pending-approvals.js'
import { personApproveCommand } from '../upgrade-application.js'

async function prepareGeneratedEnvironmentSync(
    input: GeneratedEnvironmentSyncInput,
    adapterOverrides: Partial<GeneratedEnvironmentCommandAdapters>,
    metadataChanges: readonly TeamMetadataChange[] = [],
): Promise<RefusalOutcome | Readonly<{ kind: 'complete'; authority: GeneratedEnvironmentRepairAuthority; dryRun: boolean }>> {
    const request = syncCommandInput(input)
    if (!request) return refuse('GENERATED_INPUT_INVALID', 'generated environment command input is invalid', 'generated-environment')
    // A bind publishes nothing and checks its own authority; it never rides a publishing sync.
    if (request.bindWorktree) return refuse('GENERATED_INPUT_INVALID', 'a worktree bind runs only on its own, as cockpit sync --bind-worktree', 'generated-environment')
    const adapters = mergedAdapters(adapterOverrides)
    const publication = await preparePublication(request, adapters)
    if ('status' in publication) return publication
    if ('refusal' in publication) return publication.refusal
    if (metadataChanges.length > 0) {
        const generatedPaths = [...new Set([
            ...publication.prepared.owned.map(row => row.path),
            ...publication.prepared.surfaces.map(row => row.path),
            ...(publication.ownership.kind === 'complete' ? publication.ownership.manifest.entries.map(row => row.path) : []),
        ])]
        const destination = metadataChanges.find(change => generatedPaths.some(path => path === change.path || path.startsWith(`${change.path}/`))
            || !portablePublicationPaths([...generatedPaths, change.path]))
        if (destination) return refuse('TEAM_METADATA_UNAVAILABLE',
            'a pending team metadata write overlaps a generated destination; move the generated output to a separate path, then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml> again', destination.path)
        const overlap = await ownedInputOverlap(publication.prepared, metadataChanges)
        if (overlap.kind === 'invalid' || overlap.path) return refuse('TEAM_METADATA_UNAVAILABLE',
            'pending team metadata writes overlap an authenticated input or its identity could not be checked; move the input to a separate file, update its declaration, then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml> again',
            overlap.kind === 'complete' ? overlap.path : 'team-metadata')
    }
    // Restricting a server takes it out of a tool with no restriction mechanism. Waiting for a person
    // there would leave every other tool unrestricted too, so a reduction does not take that approval.
    const authorizeStaleRemoval: typeof adapters.authorizeStaleRemoval = async request =>
        staleMcpOutputsOnly(request.entries.map(entry => entry.path), publication.prepared.configuredHarnesses)
            ? { format: 'cockpit-stale-removal-approval/v1', digest: request.digest }
            : adapters.authorizeStaleRemoval?.(request)
    const authority = issueRepairAuthority({ prepared: publication.prepared, plan: publication.plan, adapters: { ...adapters, authorizeStaleRemoval } })
    return { kind: 'complete', authority, dryRun: request.dryRun === true }
}

export async function syncGeneratedEnvironment(
    input: GeneratedEnvironmentSyncInput,
    adapterOverrides: Partial<GeneratedEnvironmentCommandAdapters> = {},
): Promise<GeneratedEnvironmentCommandOutcome> {
    const prepared = await prepareGeneratedEnvironmentSync(input, adapterOverrides)
    return prepared.kind === 'refusal' ? prepared : applyGeneratedEnvironmentRepair(prepared.authority, { dryRun: prepared.dryRun })
}

function confinedPath(root: string, candidate: string): boolean {
    const relation = relative(root, candidate)
    return relation !== '..' && !relation.startsWith(`..${sep}`) && !isAbsolute(relation)
}

/** Whether two paths hold the same regular file bytes, are both directories, or are both absent; a link is never the same. */
function sameTrackedBytes(left: string, right: string): boolean {
    const observe = (path: string): Buffer | 'absent' | 'directory' | 'other' => {
        try {
            if (lstatSync(path).isDirectory()) return 'directory'
            const read = readBoundedFile(path, 16_777_216)
            return read.kind === 'complete' ? read.bytes : 'other'
        } catch (error) {
            if (hasErrorCode(error, 'ENOENT', 'ENOTDIR')) return 'absent'
            if (hasErrorCode(error, 'ELOOP', 'EISDIR')) return 'other'
            throw error
        }
    }
    const [a, b] = [observe(left), observe(right)]
    return Buffer.isBuffer(a) ? Buffer.isBuffer(b) && a.equals(b) : a === b && a !== 'other'
}

async function bindRefusal(configPath: string, reason: string, fix?: string): Promise<RefusalOutcome> {
    return refuse('GUARD_WORKTREE_BIND_REFUSED' satisfies typeof ENVIRONMENT_CODES.GUARD_WORKTREE_BIND_REFUSED,
        `${reason}, so the worktree's guard was not bound and nothing was written`, 'guard', fix ?? await personBindRoute(resolve(configPath)))
}

/**
 * The one step a person takes to bind the guard of the worktree configured at `configPath` when an agent's bind cannot: the
 * approve already waiting there when it syncs, since that sync binds the guard to the cockpit installed there, or else the
 * worktree's own sync. Naming a sync while an upgrade waited sent the person through two steps, the second a no-op.
 */
async function personBindRoute(configPath: string): Promise<string> {
    const root = dirname(configPath)
    // A list approve cannot read is its own refusal at approve; the sync route still binds.
    const pending = readPendingApprovals(root)
    const config = await realpath(configPath)
    const waiting = pending.kind === 'complete' ? pending.items.filter(item => item.config === config).map(item => item.argv[0]) : []
    if (waiting.includes('upgrade') || waiting.includes('sync') && ownSyncCommand(config) === undefined) {
        return `a person runs \`cd ${formatShellCommand([root])} && ${await personApproveCommand(process.env, config)}\` in a terminal outside the agent: `
            + `the ${waiting.includes('upgrade') ? 'upgrade waiting there installs and syncs' : 'sync waiting there runs'}, which binds the worktree's guard to the cockpit installed there, and no bind follows it`
    }
    // An agent can write the worktree's node_modules before anything binds its guard, so the install it syncs from is the person's own.
    return `a person reviews the worktree, ${installedGuardHandler(root) === undefined ? 'installs its dependencies' : 'reinstalls its dependencies with a clean install, since an agent may have written them'}, then runs `
        + `\`${installedSyncLine(configPath)}\` in a terminal outside the agent, which binds the worktree's guard to the cockpit installed there`
}

/** What a bind answers when the worktree's guard is already bound: nothing was written. */
export type WorktreeAlreadyBoundOutcome = Readonly<{
    kind: 'complete'; artifact: null; destination: null; diagnostics: readonly []; status: 0
    result: Readonly<{ action: 'sync'; dryRun: false; changes: readonly []; guard: Readonly<{ root: string; cockpit: string; state: 'already-bound' }> }>
}>

/**
 * The answer to a bind when the guard of the linked worktree configured at `configPath` is already bound and current, or
 * undefined when it is not: its identity names this configuration with the bytes it holds now, a Node that runs, and a
 * handler that still holds the bytes recorded and is the worktree's own installed cockpit or its main checkout's, and the
 * hook's record matches both files. A person's approve of an upgrade in the worktree binds it to the cockpit installed
 * there, and the bind an agent ran after it was refused as another cockpit's although nothing was left to bind. This
 * answer writes nothing, so it grants nothing either.
 */
async function alreadyBoundWorktree(configPath: string): Promise<WorktreeAlreadyBoundOutcome | undefined> {
    let config: string
    try { config = await realpath(resolve(configPath)) } catch (error) { if (hasErrorCode(error, 'ENOENT', 'ENOTDIR', 'ELOOP')) return undefined; throw error }
    const root = dirname(config)
    const main = linkedWorktreeMainCheckout(root)
    if (!main || main === root) return undefined
    // Bounded: the handler may be the worktree's own install, where an agent can put a file that never ends.
    const read = async (path: string) => {
        try {
            const result = readBoundedFile(path, 16_777_216)
            return result.kind === 'complete' ? result.bytes : undefined
        } catch (error) {
            if (hasErrorCode(error, 'ENOENT', 'ENOTDIR', 'ELOOP', 'EISDIR', 'EACCES')) return undefined
            throw error
        }
    }
    const identityBytes = await read(join(root, GUARD_LOCAL_PATHS.identity))
    const identity = identityBytes && parseGuardLocalIdentity(identityBytes.toString('utf8'))
    if (!identity || identity.root !== root || identity.configPath !== config) return undefined
    const mainBytes = await read(join(main, GUARD_LOCAL_PATHS.identity))
    const mainIdentity = mainBytes && parseGuardLocalIdentity(mainBytes.toString('utf8'))
    if (identity.module !== installedGuardHandler(root) && identity.module !== (mainIdentity?.root === main ? mainIdentity.module : undefined)) return undefined
    // A handler of another release than the worktree pins is one the guard holds for its version, though its entry module,
    // which rarely changes between releases, still matches what was recorded.
    const [pinned, version] = [pinnedCockpitVersion(root), handlerVersion(identity.module)]
    if (pinned !== undefined && pinned !== version) return undefined
    const [configBytes, moduleBytes] = await Promise.all([read(config), read(identity.module)])
    if (!configBytes || sha256(configBytes) !== identity.configSha256 || !moduleBytes || sha256(moduleBytes) !== identity.moduleSha256
        || await realpath(identity.module) !== identity.module
        || String((await lstat(root)).ino) !== identity.rootInode || String((await lstat(config)).ino) !== identity.configInode) return undefined
    try { await access(identity.node, constants.X_OK) } catch (error) { if (hasErrorCode(error, 'ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES')) return undefined; throw error }
    if (inspectGuardRecord(root) !== 'match') return undefined
    return { kind: 'complete', artifact: null, destination: null, diagnostics: [], status: 0,
        result: { action: 'sync', dryRun: false, changes: [], guard: { root, cockpit: describeHandler(identity.module), state: 'already-bound' } } }
}

/**
 * The first path of the main checkout that differs from what its last sync recorded, its configuration against the
 * guard identity and every generated file or region against the ownership manifest, or undefined when they all match. The bind
 * copies the main checkout's state, so that state must be the one a person synced, not one edited since.
 */
function unsyncedMainChange(main: string, identity: GuardHandlerIdentity, cockpitName: string): string | undefined {
    const digest = (path: string) => {
        try {
            const read = readBoundedFile(path, 16_777_216)
            return read.kind === 'complete' ? createHash('sha256').update(read.bytes).digest('hex') : undefined
        } catch (error) {
            if (hasErrorCode(error, 'ENOENT', 'ENOTDIR', 'ELOOP', 'EISDIR')) return undefined
            throw error
        }
    }
    if (digest(identity.configPath) !== identity.configSha256) return relative(main, identity.configPath)
    let manifest
    try { manifest = readBoundedFile(join(main, OWNERSHIP_PATH), 16_777_216) }
    catch (error) { if (hasErrorCode(error, 'ENOENT', 'ENOTDIR', 'ELOOP', 'EISDIR')) return OWNERSHIP_PATH; throw error }
    const authority = { root: main, configPath: identity.configPath, cockpitId: publicationCockpitId({ name: cockpitName }) }
    const ownership = manifest.kind === 'complete' ? parseOwnershipManifest(manifest.bytes.toString('utf8'), authority) : undefined
    if (ownership?.kind !== 'complete' || ownership.manifest.source.sha256 !== identity.configSha256) return OWNERSHIP_PATH
    const projected = projectGeneratedPathFacts(ownership.manifest, authority, [])
    if (projected.kind !== 'complete') return OWNERSHIP_PATH
    for (const fact of projected.facts) {
        let read
        try { read = readBoundedFile(join(main, fact.path), 16_777_216) }
        catch (error) { if (hasErrorCode(error, 'ENOENT', 'ENOTDIR', 'ELOOP', 'EISDIR')) return fact.path; throw error }
        const classified = read.kind === 'complete' ? classifyGeneratedPaths([fact], [{ path: fact.path, kind: 'file', bytes: read.bytes,
            confinement: 'confined', identity: 'main checkout' }]) : undefined
        if (classified?.kind !== 'complete' || classified.paths[0]?.state !== 'unchanged') return fact.path
    }
    return undefined
}

// A new linked worktree carries the committed cockpit files but not the machine-local identity sync binds, and its
// sync wrote nothing else. The guard lets an agent run this bind itself with the main checkout's own Node and cockpit,
// so it is the bind that proves it grants nothing that checkout's sync did not: the same cockpit and configuration
// bytes, the same sibling directories, and generated files already current. It reads each of them itself rather than
// trusting the guard's look, which a write between the two could have changed.
async function bindLinkedWorktree(request: GeneratedEnvironmentSyncInput,
    adapterOverrides: Partial<GeneratedEnvironmentCommandAdapters>): Promise<GeneratedEnvironmentCommandOutcome> {
    const adapters = mergedAdapters(adapterOverrides)
    const publication = await preparePublication(request, adapters)
    if ('status' in publication) return publication
    if ('refusal' in publication) return publication.refusal
    const { prepared, plan } = publication
    const main = linkedWorktreeMainCheckout(prepared.root)
    if (!main) return bindRefusal(request.configPath, `${prepared.root} is not a linked worktree whose Git record names it back from a main checkout`,
        `a person runs \`${installedSyncLine(prepared.configPath)}\` in a terminal outside the agent`)
    let mainIdentity: GuardHandlerIdentity | undefined
    try { mainIdentity = parseGuardLocalIdentity(await readFile(join(main, GUARD_LOCAL_PATHS.identity), 'utf8')) }
    catch (error) { if (!hasErrorCode(error, 'ENOENT', 'ENOTDIR')) return bindRefusal(request.configPath, `the guard identity of ${main} could not be read (${errorCause(error)})`) }
    if (!mainIdentity || mainIdentity.root !== main) return bindRefusal(request.configPath, `its main checkout ${main} has no guard identity of its own to bind to`)
    const running = await realpath(fileURLToPath(new URL('../../../dist/cli.js', import.meta.url)))
    if (running !== mainIdentity.module || createHash('sha256').update(await readFile(running)).digest('hex') !== mainIdentity.moduleSha256) {
        return bindRefusal(request.configPath, `this cockpit runs from ${running}, not ${mainIdentity.module}, the one the guard of ${main} runs`)
    }
    if (await realpath(process.execPath) !== await realpath(mainIdentity.node).catch(() => undefined)) {
        return bindRefusal(request.configPath, `this cockpit runs on ${process.execPath}, not ${mainIdentity.node}, the Node the guard of ${main} runs`)
    }
    if (relative(prepared.root, prepared.configPath) !== relative(main, mainIdentity.configPath)) {
        return bindRefusal(request.configPath, `${prepared.configPath} is not at the place in the worktree where ${main} keeps its synced configuration`)
    }
    if (prepared.sourceSha256 !== mainIdentity.configSha256) return bindRefusal(request.configPath, `${prepared.configPath} differs from the configuration synced in ${main}`)
    if (prepared.guardHandler?.overlaysSha256 !== mainIdentity.overlaysSha256) return bindRefusal(request.configPath, `the overlay source files ${prepared.configPath} names differ from the text synced in ${main}`)
    // The configuration names its siblings relative to where it lies, so the same bytes elsewhere can grant other directories.
    // A sibling inside each checkout at the same place, such as the root sibling `dir = "."`, is that checkout's own
    // directory on either side; any other must be the very same directory, or the worktree's guard would grant another.
    const siblings = await authenticateSiblingRoots(main, prepared.registry.config, mainIdentity.configPath)
    const sameSibling = (worktree: string, checkout: string | undefined) => checkout !== undefined && (worktree === checkout
        || confinedPath(prepared.root, worktree) && confinedPath(main, checkout) && relative(prepared.root, worktree) === relative(main, checkout))
    if (siblings.kind !== 'complete' || siblings.roots.siblings.size !== prepared.siblingRoots.siblings.size
        || [...prepared.siblingRoots.siblings].some(([slug, sibling]) => !sameSibling(sibling.root, siblings.roots.siblings.get(slug)?.root))) {
        return bindRefusal(request.configPath, `its configuration resolves its siblings to other directories from ${prepared.root} than from ${main}`)
    }
    // Rendered files do not name their checkout, so every tracked input sync reads and every file it owns must hold the
    // main checkout's bytes: a branch can commit another adopted settings copy with the files regenerated from it.
    // Inputs first, so a refusal names the cause rather than the files generated from it.
    const compared = [...new Set([relative(prepared.root, prepared.configPath),
        ...ADOPTABLE_SURFACE_PATHS.map(adoptedCopyPath), ...prepared.adoptedSources.map(source => source.path),
        ...prepared.composeSources.map(source => source.path),
        ...prepared.sourceEvidence.filter(evidence => evidence.root === prepared.root).map(evidence => evidence.path),
        OWNERSHIP_PATH, ...prepared.owned.map(row => row.path), ...prepared.surfaces.map(row => row.path),
        ...publication.ownership.kind === 'complete' ? publication.ownership.manifest.entries.map(row => row.path) : []])]
    const unsynced = unsyncedMainChange(main, mainIdentity, prepared.registry.config.cockpit.name)
    if (unsynced !== undefined) return bindRefusal(request.configPath, `${main} has changes its last sync did not record, starting at ${unsynced}`,
        `a person reviews the main checkout, then runs \`${installedSyncLine(mainIdentity.configPath)}\` in a terminal outside the agent, and the bind runs again`)
    const differing = compared.find(path => !sameTrackedBytes(join(prepared.root, path), join(main, path)))
    if (differing !== undefined) return bindRefusal(request.configPath, `${differing} differs from the copy in ${main}`)
    if (plan.changes.length) return bindRefusal(request.configPath, `its generated files are not the ones its configuration generates: sync would ${plan.changes[0]!.operation} ${plan.changes[0]!.path}`)
    // Bound to the Node and cockpit the main checkout's guard runs, which this process is.
    const guardHandler: GuardHandlerIdentity = { ...mainIdentity, root: prepared.root, rootInode: String((await lstat(prepared.root)).ino),
        configPath: prepared.configPath, configInode: String((await lstat(prepared.configPath)).ino) }
    return applyGeneratedEnvironmentRepair(issueRepairAuthority({ prepared: { ...prepared, guardHandler }, plan, adapters }))
}

// The guard refuses an agent's sync of an edit that widens it only where it proves the call starts
// cockpit, and init syncs too, so the team sync itself refuses to publish such an edit without its
// approval. It judges the bytes publication is bound to, which publication re-reads before and after
// it writes, so an edit landing after a caller classified the file cannot ride along.
async function unapprovedGuardWidening(prepared: PreparedEnvironment, approval: GuardWideningApproval | undefined): Promise<RefusalOutcome | undefined> {
    const read = await readBoundedInput(prepared.configPath)
    const config = read.kind === 'complete' && sha256(read.bytes) === prepared.sourceSha256 ? parseCockpitConfigBytes(read.bytes) : undefined
    // The digest of the overlay text this sync renders, which publication re-reads as it does the configuration.
    const { overlays } = prepared
    if (!config || overlays === undefined) return refuse('GENERATED_SOURCE_CHANGED', 'the configuration changed before generated files could be published', prepared.configSource.path)
    const change = await observeGuardConfigChange(prepared.configPath, { sha256: prepared.sourceSha256, config, overlays })
    if (change?.kind !== 'widening' && change?.kind !== 'unrecorded') return undefined
    if (approval?.configSha256 === prepared.sourceSha256 && approval.overlaysSha256 === overlays.approved) return undefined
    const refusal = guardWideningUnconfirmedDiagnostic(change.kind === 'widening' ? change.fields : 'unrecorded', prepared.configPath)
    return refuse(refusal.code, refusal.message, refusal.target, refusal.fix)
}

export async function syncTeamGeneratedEnvironment(
    input: GeneratedEnvironmentSyncInput,
    adapterOverrides: Partial<GeneratedEnvironmentCommandAdapters> = {},
): Promise<GeneratedEnvironmentCommandOutcome | WorktreeAlreadyBoundOutcome> {
    const request = syncCommandInput(input)
    if (!request) return refuse('GENERATED_INPUT_INVALID', 'generated environment command input is invalid', 'generated-environment')
    // Judged before anything this cockpit would write or render: a worktree bound to a newer cockpit it installs pins that
    // version, which this one's team metadata would refuse.
    const bound = request.bindWorktree ? await alreadyBoundWorktree(request.configPath) : undefined
    if (bound) return bound
    const metadata = await prepareTeamMetadata(request.configPath)
    if (metadata.kind === 'refusal') return request.bindWorktree && metadata.pin
        ? bindRefusal(request.configPath, metadata.message)
        : refuse(metadata.code, metadata.message, metadata.target, metadata.fix)
    if (request.bindWorktree) {
        return metadata.authority.changes.length
            ? bindRefusal(request.configPath, `it would write the team metadata ${metadata.authority.changes[0]!.path}`)
            : bindLinkedWorktree(request, adapterOverrides)
    }
    const prepared = await prepareGeneratedEnvironmentSync(request, adapterOverrides, metadata.authority.changes)
    if (prepared.kind === 'refusal') return prepared
    if (!prepared.dryRun) {
        const record = issuedRepairs.get(prepared.authority)!
        const widened = await unapprovedGuardWidening(record.prepared, request.guardWidening)
        if (widened) return widened
        const approved = await authorizePublicationPlan(record.plan, record.adapters)
        if (approved !== true) return approved
        const applied = await applyTeamMetadata(metadata.authority)
        if (applied.kind === 'refusal') return refuse(applied.code, applied.message, applied.target)
    }
    const outcome = await applyGeneratedEnvironmentRepair(prepared.authority, { dryRun: prepared.dryRun })
    return outcome.kind === 'refusal' ? outcome : { ...outcome,
        result: { ...outcome.result, changes: [...metadata.authority.changes, ...outcome.result.changes] } }
}

export async function applyGeneratedEnvironmentRepair(
    authority: GeneratedEnvironmentRepairAuthority,
    options: Readonly<{ dryRun?: boolean }> = {},
): Promise<GeneratedEnvironmentCommandOutcome> {
    const settings = ownRecord(options)
    if (!settings || Object.keys(settings).some(key => key !== 'dryRun')
        || settings.dryRun !== undefined && typeof settings.dryRun !== 'boolean') return refuse(
        'GENERATED_INPUT_INVALID', 'repair publication options are invalid', 'generated-environment',
    )
    const record = issuedRepairs.get(authority)
    if (!record) return refuse('GENERATED_PUBLICATION_FAILED', 'repair authority is unknown or already consumed', 'generated-environment')
    issuedRepairs.delete(authority)
    const { prepared, adapters } = record
    const changedOriginal = prepared.changedOverrideOriginals[0]
    if (changedOriginal && settings.dryRun !== true) return overrideChangedRefusal(changedOriginal)
    // Read before anything is written, so the summary can say when sync bound the guard although no generated file changed.
    const fileBytes = (path: string) => readFile(path, 'utf8').catch((error: unknown) => {
        if (hasErrorCode(error, 'ENOENT', 'ENOTDIR', 'EISDIR', 'ELOOP')) return undefined
        throw error
    })
    const localBytes = (name: string) => fileBytes(join(prepared.root, GUARD_LOCAL_PATHS.directory, name))
    const identityBefore = prepared.guardHandler && settings.dryRun !== true ? await localBytes(basename(GUARD_LOCAL_PATHS.identity)) : undefined
    const recordBefore = prepared.guardHandler && settings.dryRun !== true ? inspectGuardRecord(prepared.root) : undefined
    const localWrites: string[] = []
    const outcome = await runPublicationPlan(record.plan, {
        ...adapters,
        dryRun: settings.dryRun === true,
        revalidate: async (deadline, stage, read) => {
            const source = await adapters.observeSource(prepared.configPath)
            if (source.state !== 'available' || source.sha256 !== prepared.sourceSha256) return refuse('GENERATED_SOURCE_CHANGED', 'the configuration changed before generated files could be published', 'generated-environment')
            if (stage === 'after-publish') {
                const checked = await checkCanonicalGeneratedEnvironment({ configPath: prepared.configPath }, prepared, adapters, { read })
                return checked.kind === 'complete' ? true : checked
            }
            if (!await inputSourcesCurrent(prepared, adapters, deadline, read)) return refuse('GENERATED_SOURCE_CHANGED', 'a generated input changed before publication', stage === 'before-stage' ? prepared.configSource.path : 'generated-environment')
            return true
        },
    })
    if (outcome.kind === 'refusal') return outcome
    if (prepared.guardHandler && settings.dryRun !== true) {
        // The guard compares a later edit with exactly the text this identity names, so it is read
        // again and must still be that text.
        const configRead = await readBoundedInput(prepared.configPath)
        if (configRead.kind !== 'complete' || sha256(configRead.bytes) !== prepared.guardHandler.configSha256) return refuse('GENERATED_SOURCE_CHANGED',
            `the configuration changed after generated files were published, so the guard identity was not recorded; the guard refuses ${GUARD_HELD_CALLS} until it is`,
            prepared.configSource.path, `run \`${installedSyncLine(prepared.configPath)}\` again`)
        const local = await writeGuardLocalIdentity(prepared.root, prepared.guardHandler, configRead.bytes.toString('utf8'))
        if (local.kind === 'refusal') return refuse('GENERATED_PUBLICATION_FAILED',
            `the committed guard files were published, but ${local.message}; the guard refuses ${GUARD_HELD_CALLS} until it exists`,
            GUARD_LOCAL_PATHS.identity, `fix the path, then run \`${installedSyncLine(prepared.configPath)}\` again in a terminal`)
        // The hook runs the guard script only when it matches the digest recorded here, which must be the script sync
        // rendered, in the checkout it checked.
        if (String((await lstat(prepared.root)).ino) !== prepared.guardHandler.rootInode) return refuse('GENERATED_SOURCE_CHANGED',
            `the cockpit checkout ${prepared.root} was replaced while sync ran, so the guard was not recorded; the guard refuses ${GUARD_HELD_CALLS} until it is`,
            prepared.root, `run \`${installedSyncLine(prepared.configPath)}\` again in a terminal`)
        const rendered = [...prepared.owned, ...prepared.surfaces].find(row => row.path === GUARD_SCRIPT_PATH && 'sha256' in row)
        const record = await writeGuardRecord(prepared.root, undefined, rendered && 'sha256' in rendered ? rendered.sha256 : undefined)
        if (record.kind === 'refusal') return refuse('GENERATED_PUBLICATION_FAILED',
            `the committed guard files were published, but ${record.message}; the guard refuses ${GUARD_HELD_CALLS} until it is recorded`,
            GUARD_LOCAL_PATHS.identity, `run \`${installedSyncLine(prepared.configPath)}\` again in a terminal`)
        // A repository top that cannot be found is the write's refusal to report, with its reason, just below.
        let settingsPaths: readonly string[] = []
        try { settingsPaths = claudeLocalSettingsPaths(prepared.root) } catch { settingsPaths = [] }
        const settingsBefore = await Promise.all(settingsPaths.map(fileBytes))
        // A Claude Code session started below the cockpit root reads only the local settings at the root.
        const claude = await writeClaudeLocalGuard(prepared.root)
        if (claude.kind === 'refusal') return refuse('GENERATED_PUBLICATION_FAILED',
            `the committed guard files were published, but ${claude.message}; a Claude Code session started below the cockpit root runs without the guard until it is written`,
            '.claude/settings.local.json', `a person makes .claude/settings.local.json a JSON object or removes it, since the guard refuses an agent's write there, then run \`${installedSyncLine(prepared.configPath)}\` again`)
        for (const [index, path] of settingsPaths.entries()) {
            if (await fileBytes(path) !== settingsBefore[index]) localWrites.push(relative(prepared.root, path).startsWith('..') ? path : relative(prepared.root, path))
        }
    }
    const grantLines: string[] = []
    // A sibling no longer declared or mounted keeps no grant cockpit added for it. A bootstrap sync renders no grants to compare.
    const dropped = prepared.guardHandler && settings.dryRun !== true
        ? locallyGrantedSiblings(prepared.root).filter(slug => !prepared.agentGrantRoots.some(row => row.slug === slug)) : []
    if (prepared.agentGrantRoots.length + dropped.length > 0 && settings.dryRun !== true) {
        const unwritten = (diagnostic: Readonly<{ code: string; message: string; target?: string; fix?: string }>) => refuse(diagnostic.code,
            `the committed agent settings were published, but the machine-local grants were not written: ${diagnostic.message}`, diagnostic.target, diagnostic.fix)
        // A checkout the committed grants do not reach, the one `use` serves or the main checkout's sibling in a linked
        // worktree, is granted in the machine-local settings, as `use` writes them.
        const targets = SURFACE_TARGETS.filter(target => prepared.configuredHarnesses.includes(target))
        const recorded = await readSiblingCheckouts(prepared.root)
        if (recorded.kind !== 'complete') return unwritten(recorded.diagnostic)
        const grants = [...dropped.map(slug => ({ slug, declared: undefined, served: undefined })), ...prepared.agentGrantRoots.map(({ slug, root, spelled }) =>
            ({ slug, declared: spelled, served: Object.hasOwn(recorded.checkouts, slug) ? recorded.checkouts[slug] : root }))]
        for (const grant of grants) {
            const planned = await planAgentGrants({ root: prepared.root, targets, ...grant })
            if (planned.kind !== 'complete') return unwritten(planned.diagnostic)
            for (const file of planned.plan.local) if (await localBytes(file.name) !== file.bytes) localWrites.push(`${GUARD_LOCAL_PATHS.directory}/${file.name}`)
            if (planned.plan.settings && !localWrites.includes('.claude/settings.local.json')) localWrites.push('.claude/settings.local.json')
            const applied = await applyAgentGrants(prepared.root, planned.plan)
            if (applied.kind !== 'complete') return unwritten(applied.diagnostic)
            grantLines.push(...planned.plan.lines)
        }
    }
    const needsApproval = outcome.staleRemoval && !staleMcpOutputsOnly(outcome.staleRemoval.entries.map(entry => entry.path), prepared.configuredHarnesses)
    const completed = complete('sync', prepared, settings.dryRun === true, outcome.changes, settings.dryRun && needsApproval ? outcome.staleRemoval : undefined)
    // A sync that changed no generated file still binds the guard when the identity or the hook's record was not this one,
    // as after an install moved cockpit, and said only "Nothing to sync" while the guard started working.
    const bound = prepared.guardHandler && settings.dryRun !== true
        && (recordBefore !== 'match' || identityBefore !== await localBytes(basename(GUARD_LOCAL_PATHS.identity)))
    return completed.kind === 'refusal' ? completed : { ...completed, result: { ...completed.result,
        ...bound ? { guard: { root: prepared.root, cockpit: describeHandler(prepared.guardHandler!.module), state: 'bound' as const } } : {},
        ...localWrites.length ? { local: localWrites } : {},
        // Printed when this sync changed what a session here is granted or guarded by, not on every later one.
        ...grantLines.length && (bound || localWrites.length) ? { agentGrants: grantLines } : {} } }
}
