import { dirname, join, resolve } from 'node:path'
import type { ExecutePlanOutcome } from '../../environment-exec/execute.js'
import {
    ENVIRONMENT_CODES,
    errorCause,
    isCanonicalTimestamp,
    type CheckoutId,
    type ConfigSourceSnapshot,
    type EnvironmentCommandOutcome,
    type ExecutionPlan,
    type EnvironmentDiagnostic,
    type HolderId,
    type SetupExecutionEvidence,
    type SetupRefusalEvidence,
    type SourceProvenance,
    type StackId,
    snapshotJson,
} from '../contract.js'
import { gitEnvironment, resolveLocalRemote, sameRepository, type SetupObservation, type SetupResult } from '../setup.js'
import type { SiblingInstructionFilesResult } from '../sibling-instructions.js'
import { resolvedGitExecutable, type ResolvedExecutable } from '../executable.js'
import { stackEnvironmentFiles, type EnvironmentFile, type Sibling } from '../../schema.js'
import { authenticateStateNamespace, type StateNamespace } from '../state.js'
import { mainCheckoutInstance, type EnvironmentSeedPlan, type EnvironmentSeedRefusal, type EnvironmentSeedResult } from '../templates.js'
import { holderId as deriveHolderId, stackId as deriveStackId } from '../identity.js'
import {
    consumeSetupCheckoutProjection,
    type EnvironmentIgnoreRefusal,
    type ConsumedSetupCheckoutObservation,
    type SetupCheckoutProjection,
} from '../setup-observation.js'
import type { LoadedConfigProjection } from '../../config/load.js'
import { observeGit } from '../git-observation.js'
import { siblingLocation } from '../sibling-checkouts.js'
import { exactEnvironment, ownerDiagnostic, sameSource, uniqueDiagnostics } from './shared.js'
import { consumeEffectiveConfiguration, registryRefusalMessage } from './lifecycle-context.js'

export interface SetupCommandInput {
    configPath: string
    writeInstructionFiles?: boolean
    env?: Readonly<Record<string, string | undefined>>
    gitExecutable?: ResolvedExecutable
}

type EnvironmentSeedReport = Extract<EnvironmentSeedResult, { kind: 'created' | 'unchanged' | 'appended' }>

export interface SetupCommandResult {
    source: SourceProvenance
    siblings: readonly SetupResult[]
    environmentFiles?: readonly EnvironmentSeedReport[]
}

export interface SetupRunContext {
    readonly source: SourceProvenance
    readonly mainCheckoutPath: string
    readonly siblingsRoot: string
    /** The siblings root of each sibling the main checkout holds for this linked worktree, by slug. */
    readonly mainSiblingsRoots?: Readonly<Record<string, string>>
    readonly siblings: readonly Sibling[]
    /** The cockpit's own instances, from `environment.env_files`. */
    readonly environmentFiles: readonly EnvironmentFile[]
    readonly env: Readonly<Record<string, string>>
    readonly gitExecutable: ResolvedExecutable
    readonly namespace: StateNamespace
    readonly stackId: StackId
    readonly holderId: HolderId
    readonly writeInstructionFiles: boolean
}

export interface SetupRunContextInput {
    readonly checkout: SetupCheckoutProjection
    readonly configuration: LoadedConfigProjection
    readonly env: Readonly<Record<string, string>>
    readonly gitExecutable: ResolvedExecutable
    readonly namespace: StateNamespace
    readonly observedAt: string
    readonly currentCheckoutPath: string
    readonly mainCheckoutPath: string
    readonly cockpitId: ConsumedSetupCheckoutObservation['cockpitId']
    readonly checkoutId: CheckoutId
    readonly stackId: StackId
    readonly holderId: HolderId
    readonly sessionId: string
    readonly writeInstructionFiles?: boolean
}

/** The siblings root `sibling` lies under, and is cloned into. */
export function siblingsRootOf(context: Pick<SetupRunContext, 'siblingsRoot' | 'mainSiblingsRoots'>, sibling: Pick<Sibling, 'slug'>): string {
    const roots = context.mainSiblingsRoots ?? {}
    return Object.hasOwn(roots, sibling.slug) ? roots[sibling.slug]! : context.siblingsRoot
}

function contextRefusal(
    target = 'setup',
    message = 'setup run authority is unavailable or does not match the loaded configuration',
): Extract<EnvironmentCommandOutcome<SetupRunContext>, { kind: 'refusal' }> {
    return {
        kind: 'refusal', status: 2, result: null,
        diagnostics: [ownerDiagnostic(
            ENVIRONMENT_CODES.SETUP_PATH_TYPE_INVALID,
            message,
            target,
        )],
    }
}

export function issueSetupRunContext(input: SetupRunContextInput): EnvironmentCommandOutcome<SetupRunContext> {
    try {
        const checkout = consumeSetupCheckoutProjection(input.checkout)
        const loaded = consumeEffectiveConfiguration(input.configuration)
        const env = exactEnvironment(input.env)
        const executable = resolvedGitExecutable(input.gitExecutable)
        const namespace = authenticateStateNamespace(input.namespace)
        if (loaded.kind === 'refusal') return contextRefusal(undefined, registryRefusalMessage(loaded))
        if (!checkout || loaded.kind !== 'complete' || !env || !executable || !namespace) return contextRefusal()
        const expectedStackId = deriveStackId({
            cockpitId: checkout.cockpitId,
            checkoutId: checkout.checkoutId,
            variant: { kind: 'shared' },
        })
        const expectedHolderId = deriveHolderId({
            stackId: expectedStackId,
            checkoutId: checkout.checkoutId,
            sessionId: input.sessionId,
        })
        const expectedSiblingsRoot = resolve(dirname(loaded.source.path), loaded.config.cockpit.siblings_root)
        if (!sameSource(checkout.source, loaded.source)
            || loaded.config.cockpit.name !== checkout.cockpitName
            || input.observedAt !== checkout.observedAt
            || Date.now() > Date.parse(checkout.validThrough)
            || input.currentCheckoutPath !== checkout.currentCheckoutPath
            || input.mainCheckoutPath !== checkout.mainCheckoutPath
            || input.cockpitId !== checkout.cockpitId
            || input.checkoutId !== checkout.checkoutId
            || input.stackId !== expectedStackId
            || input.holderId !== expectedHolderId
            || namespace.paths.lifecycle(expectedStackId).cockpitId !== checkout.cockpitId) {
            return contextRefusal(checkout.source.path)
        }
        const config = loaded.config
        const fromMain = config.sibling.flatMap(sibling => {
            const { siblingsRoot, beside } = siblingLocation(dirname(loaded.source.path), config.cockpit.siblings_root, sibling.dir)
            return beside === undefined ? [] : [[sibling.slug, siblingsRoot] as const]
        })
        const context = {
            source: {
                path: checkout.source.path,
                byteLength: checkout.source.byteLength,
                sha256: checkout.source.sha256,
            },
            mainCheckoutPath: checkout.mainCheckoutPath,
            siblingsRoot: expectedSiblingsRoot,
            ...fromMain.length ? { mainSiblingsRoots: Object.fromEntries(fromMain) } : {},
            siblings: config.sibling,
            environmentFiles: stackEnvironmentFiles(config),
            env,
            gitExecutable: executable,
            namespace,
            stackId: expectedStackId,
            holderId: expectedHolderId,
            writeInstructionFiles: input.writeInstructionFiles === true,
        }
        return { kind: 'complete', status: 0, diagnostics: [], result: context }
    } catch (error) {
        return contextRefusal('setup', `setup run authority could not be read: ${errorCause(error)}`)
    }
}

interface SiblingOperationInput {
    readonly context: SetupRunContext
    readonly siblingIndex: number
    readonly sibling: Sibling
}

/** One declared environment file and the directory it lives in: a sibling's checkout, or the cockpit root when `sibling` is null. */
interface EnvironmentFileInput {
    readonly context: SetupRunContext
    readonly siblingIndex: number | null
    readonly sibling: Sibling | null
    readonly root: string
    readonly environmentFileIndex: number
    readonly environmentFile: EnvironmentFile
}

export interface SetupCommandAdapters {
    load(input: SetupCommandInput): Promise<EnvironmentCommandOutcome<SetupRunContext>>
    observedAt(): string
    observeGit(input: SiblingOperationInput): Promise<SetupObservation>
    planGit(input: SiblingOperationInput & { readonly observation: SetupObservation }): Promise<EnvironmentCommandOutcome<SetupResult>>
    syncInstructionFiles(input: Readonly<{ siblingRoot: string; write: boolean }>): Promise<SiblingInstructionFilesResult>
    execute(plan: ExecutionPlan): Promise<ExecutePlanOutcome>
    observeSource(path: string): Promise<ConfigSourceSnapshot>
    withIgnore<T>(
        input: EnvironmentFileInput & { readonly observedAt: string },
        use: () => T extends PromiseLike<unknown> ? never : T,
    ): Promise<(T extends PromiseLike<unknown> ? never : T) | EnvironmentIgnoreRefusal | undefined>
    planSeed(input: EnvironmentFileInput): Promise<EnvironmentSeedPlan>
    seed(plan: EnvironmentSeedPlan): EnvironmentSeedResult
}

export interface SetupApplicationResult extends SetupCommandResult {
    execution?: SetupExecutionEvidence
    /** Set when `[environment] prepare` ran. */
    prepared?: true
}

export type SetupApplicationOutcome =
    | Exclude<EnvironmentCommandOutcome<SetupApplicationResult>, { kind: 'refusal' }>
    | {
          kind: 'refusal'
          status: 2
          diagnostics: readonly EnvironmentDiagnostic[]
          result: null
          evidence?: SetupRefusalEvidence
          plan?: never
      }

export function setupEnvironment(
    input?: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string>> | undefined {
    let projected: Readonly<Record<string, string>>
    try {
        const source = input === undefined
            ? process.env
            : input
        const git = gitEnvironment(source)
        const xdgStateHome = source.XDG_STATE_HOME
        projected = {
            ...git,
            ...(xdgStateHome === undefined ? {} : { XDG_STATE_HOME: xdgStateHome }),
        }
    } catch {
        // Only reading a caller-supplied environment can throw; the caller refuses it as invalid data.
        return undefined
    }
    return exactEnvironment(projected)
}

function snapshotMatches(source: SourceProvenance, snapshot: ConfigSourceSnapshot): boolean {
    return snapshot.state === 'available' && sameSource(source, snapshot)
}

function exactSeedReport(
    value: unknown,
    kind: 'created' | 'unchanged',
    siblingRoot: string,
    destination: string,
): Extract<EnvironmentSeedResult, { kind: 'created' | 'unchanged' }> | undefined {
    const snapshot = snapshotJson(value)
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return undefined
    const report = snapshot as Record<string, unknown>
    if (Object.keys(report).sort().join('\0') !== ['destination', 'kind', 'siblingRoot'].join('\0')
        || report.kind !== kind || report.siblingRoot !== siblingRoot || report.destination !== destination) return undefined
    return { kind, siblingRoot, destination }
}

function exactSetupResult(
    value: unknown,
    sibling: Sibling,
    siblingsRoot: string,
    outcomeKind: 'complete' | 'preview',
    precedingObservation: SetupObservation,
): SetupResult | undefined {
    const snapshot = snapshotJson(value)
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return undefined
    const result = snapshot as Record<string, unknown>
    const observed = result.observed
    const action = result.action
    const observation = snapshotJson(precedingObservation)
    if (!observation || typeof observation !== 'object' || Array.isArray(observation)) return undefined
    const observedSnapshot = observation as Record<string, unknown>
    if (observedSnapshot.state !== 'available'
        || !observedSnapshot.value || typeof observedSnapshot.value !== 'object'
        || Array.isArray(observedSnapshot.value)) return undefined
    const evidence = observedSnapshot.value as Record<string, unknown>
    const observedKind = evidence.kind
    const origin = evidence.remotes && typeof evidence.remotes === 'object' && !Array.isArray(evidence.remotes)
        ? (evidence.remotes as Record<string, unknown>).origin
        : undefined
    const originResolution = typeof origin === 'string' ? resolveLocalRemote(origin, siblingsRoot) : undefined
    const declaredResolution = sibling.remote === undefined ? undefined : resolveLocalRemote(sibling.remote, siblingsRoot)
    const remoteMatches = originResolution?.kind === 'resolved' && declaredResolution?.kind === 'resolved'
        && sameRepository(declaredResolution.remote, originResolution.remote)
    const allowed = outcomeKind === 'complete' && action === 'report' && (
        sibling.acquire === 'none' && ['absent', 'directory', 'repository'].includes(observedKind as string)
        || sibling.acquire === 'manual' && observedKind === 'absent'
        || observedKind === 'repository' && remoteMatches
    ) || outcomeKind === 'preview' && (
        action === 'clone' && sibling.acquire === 'auto' && observedKind === 'absent' && evidence.missingParent === undefined
        || action === 'wire-remote' && sibling.acquire === 'manual' && observedKind === 'repository' && !remoteMatches
    )
    if (Object.keys(result).sort().join('\0') !== ['action', 'changed', 'observed', 'sibling', 'target'].join('\0')
        || result.sibling !== sibling.slug || result.target !== resolve(siblingsRoot, sibling.dir)
        || result.observed !== observedKind || !allowed
        || !['absent', 'directory', 'repository', 'symlink'].includes(observed as string)
        || !['clone', 'wire-remote', 'report'].includes(action as string)
        || typeof result.changed !== 'boolean'
        || result.changed !== (action !== 'report')
        || outcomeKind === 'complete' && action !== 'report'
        || outcomeKind === 'preview' && !(
            action === 'clone' && observed === 'absent'
            || action === 'wire-remote' && observed === 'repository'
        )) return undefined
    return {
        sibling: sibling.slug,
        target: result.target as string,
        observed: observed as SetupResult['observed'],
        action: action as SetupResult['action'],
        changed: result.changed,
    }
}

function exactInstructionFilesResult(value: unknown, siblingRoot: string): SiblingInstructionFilesResult | undefined {
    const snapshot = snapshotJson(value)
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return undefined
    const result = snapshot as Record<string, unknown>
    const keys = Object.keys(result).sort().join('\0')
    if (result.root !== siblingRoot) return undefined
    if (result.kind === 'none' && keys === ['kind', 'root'].join('\0')) return { kind: 'none', root: siblingRoot }
    if (result.kind === 'refusal') {
        if (keys !== ['kind', 'reason', 'root'].join('\0') || typeof result.reason !== 'string' || result.reason.length === 0
            || Buffer.byteLength(result.reason) > 4_096 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(result.reason)) return undefined
        return { kind: 'refusal', root: siblingRoot, reason: result.reason }
    }
    if (keys !== ['change', 'kind', 'root'].join('\0') || (result.kind !== 'offered' && result.kind !== 'written')
        || (result.change !== 'claude-import' && result.change !== 'move-to-agents')) return undefined
    return { kind: result.kind, root: siblingRoot, change: result.change }
}

type EnvironmentSeedIdentity = Extract<EnvironmentSeedPlan, { kind: 'ready' }>['rootIdentity']

function exactSeedIdentity(value: unknown): EnvironmentSeedIdentity | undefined {
    const snapshot = snapshotJson(value)
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)
        || Object.keys(snapshot).sort().join('\0') !== ['ctimeNs', 'dev', 'ino', 'mode', 'mtimeNs', 'size'].join('\0')) {
        return undefined
    }
    const identity = snapshot as Record<string, unknown>
    if (Object.values(identity).some((field) => typeof field !== 'string' || !/^\d+$/.test(field))) return undefined
    return {
        dev: identity.dev as string,
        ino: identity.ino as string,
        mode: identity.mode as string,
        size: identity.size as string,
        mtimeNs: identity.mtimeNs as string,
        ctimeNs: identity.ctimeNs as string,
    }
}

const ENVIRONMENT_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/

function exactKeyNames(value: unknown): readonly string[] | undefined {
    return Array.isArray(value) && value.length > 0 && value.every((key) => typeof key === 'string' && ENVIRONMENT_KEY.test(key))
        ? value as readonly string[]
        : undefined
}

const isBlockedParent = (code: unknown) => code === ENVIRONMENT_CODES.SETUP_PATH_SYMLINK || code === ENVIRONMENT_CODES.SETUP_PATH_TYPE_INVALID

function exactSeedRefusal(
    refusal: Record<string, unknown>,
    authentic: (code: unknown, path: unknown) => boolean,
): EnvironmentSeedRefusal | undefined {
    const { kind, code, path, line, key, ...rest } = refusal
    return kind === 'refusal' && typeof path === 'string' && Object.keys(rest).length === 0 && authentic(code, path)
        && (line === undefined || code === ENVIRONMENT_CODES.ENVIRONMENT_FILE_MALFORMED && Number.isSafeInteger(line) && (line as number) > 0)
        && (key === undefined || line !== undefined && typeof key === 'string' && ENVIRONMENT_KEY.test(key))
        ? {
              kind, code: code as EnvironmentSeedRefusal['code'], path,
              ...(line === undefined ? {} : { line: line as number }), ...(key === undefined ? {} : { key }),
          }
        : undefined
}

function pathRefusalDiagnostic(refusal: EnvironmentSeedRefusal | EnvironmentIgnoreRefusal, message: string): EnvironmentDiagnostic {
    if (refusal.code === ENVIRONMENT_CODES.SECRET_FILE_TRACKED) {
        return ownerDiagnostic(refusal.code, `${message}: Git tracks ${refusal.path}, so an ignore rule does not keep its values out of a commit`, refusal.path,
            'a person stops tracking that file with git rm --cached <file>, which leaves it on disk, commits that and rotates any credential it held, then runs ./node_modules/@b00dea/cockpit/bin/cockpit.mjs setup --config <your cockpit.toml> again')
    }
    if (refusal.code === ENVIRONMENT_CODES.ENVIRONMENT_FILE_TOO_LARGE) {
        return ownerDiagnostic(refusal.code, `${message}: ${refusal.path} is larger than cockpit reads, or would be with its values filled in`, refusal.path,
            'a person makes that file smaller, then runs ./node_modules/@b00dea/cockpit/bin/cockpit.mjs setup --config <your cockpit.toml> again')
    }
    if (refusal.code === ENVIRONMENT_CODES.ENVIRONMENT_FILE_UNREADABLE) {
        return ownerDiagnostic(refusal.code, `${message}: ${refusal.path} could not be read`, refusal.path,
            'a person makes that file readable for the user who runs setup, then runs ./node_modules/@b00dea/cockpit/bin/cockpit.mjs setup --config <your cockpit.toml> again')
    }
    if (refusal.code !== ENVIRONMENT_CODES.SETUP_PATH_SYMLINK && refusal.code !== ENVIRONMENT_CODES.SETUP_PATH_TYPE_INVALID) {
        return ownerDiagnostic(refusal.code, message, refusal.path)
    }
    return ownerDiagnostic(refusal.code, `${message}: ${refusal.path}, a directory it needs, ${refusal.code === ENVIRONMENT_CODES.SETUP_PATH_SYMLINK
        ? 'is a symbolic link' : 'exists and is not a directory'}`, refusal.path,
        'a person replaces it with a directory, or moves it away so setup creates one, then runs ./node_modules/@b00dea/cockpit/bin/cockpit.mjs setup --config <your cockpit.toml> again')
}

function seedRefusalDiagnostic(refusal: EnvironmentSeedRefusal, template: string, message: string): EnvironmentDiagnostic {
    if (refusal.line === undefined) return pathRefusalDiagnostic(refusal, message)
    const place = `${refusal.path} line ${refusal.line}${refusal.key === undefined ? '' : `, key ${refusal.key}`}`
    return refusal.path !== template
        ? ownerDiagnostic(refusal.code, `${message}: ${place} is not a single KEY=value assignment, or repeats a key, so cockpit cannot tell which keys its template added`, refusal.path,
              'a person writes each key of that file once, on one line, as KEY=value, then runs ./node_modules/@b00dea/cockpit/bin/cockpit.mjs setup --config <your cockpit.toml> again')
        : ownerDiagnostic(refusal.code, `${message}: ${place} holds a {generate:...} token that cockpit cannot fill`, refusal.path,
              'write the token inside a value as {generate:hex:32} or {generate:base64:32}, with a byte count from 16 to 64, then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs setup --config <your cockpit.toml> again')
}

function exactSeedPlan(
    value: unknown,
    siblingRoot: string,
    environmentFile: EnvironmentFile,
): Exclude<EnvironmentSeedPlan, { kind: 'none' }> | undefined {
    const snapshot = snapshotJson(value)
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return undefined
    const plan = snapshot as Record<string, unknown>
    const source = resolve(siblingRoot, environmentFile.template)
    const destination = resolve(siblingRoot, environmentFile.instance)
    const main = mainCheckoutInstance(siblingRoot, environmentFile.instance)
    const mainInstance = main && join(main.checkout, main.path)
    const instances = [destination, ...mainInstance === undefined ? [] : [mainInstance]]
    if (plan.kind === 'unchanged') {
        return Object.keys(plan).sort().join('\0') === ['destination', 'kind', 'siblingRoot'].join('\0')
            && plan.siblingRoot === siblingRoot && plan.destination === destination
            ? { kind: 'unchanged', siblingRoot, destination }
            : undefined
    }
    if (plan.kind === 'refusal') {
        return exactSeedRefusal(plan, (code, path) => code === ENVIRONMENT_CODES.TEMPLATE_NOT_FOUND
            ? path === source
            : code === ENVIRONMENT_CODES.TEMPLATE_PATH_OUTSIDE_ROOT
                ? [siblingRoot, source, ...instances].includes(path as string)
                : isBlockedParent(code) ? typeof path === 'string' && destination.startsWith(`${path}/`) && path.startsWith(`${siblingRoot}/`)
                : code === ENVIRONMENT_CODES.ENVIRONMENT_FILE_UNREADABLE || code === ENVIRONMENT_CODES.ENVIRONMENT_FILE_TOO_LARGE
                    ? path === source || instances.includes(path as string)
                    : code === ENVIRONMENT_CODES.ENVIRONMENT_FILE_MALFORMED && instances.includes(path as string))
    }
    if (plan.kind !== 'ready' && plan.kind !== 'append'
        || Object.keys(plan).sort().join('\0') !== [
            'canonicalRoot', 'destination', ...(plan.kind === 'append' ? ['destinationIdentity'] : []), 'destinationParentIdentity', 'kind', ...(plan.mainInstance === undefined ? [] : ['mainInstance']),
            ...(plan.missingDirectories === undefined ? [] : ['missingDirectories']), ...(plan.kind === 'append' ? ['missingKeys'] : []), 'rootIdentity', 'siblingRoot', 'source', 'sourceIdentity',
        ].join('\0')
        || plan.siblingRoot !== siblingRoot || plan.canonicalRoot !== siblingRoot
        || plan.source !== source || plan.destination !== destination
        || plan.mainInstance !== undefined && plan.mainInstance !== mainInstance) return undefined
    const rootIdentity = exactSeedIdentity(plan.rootIdentity)
    const sourceIdentity = exactSeedIdentity(plan.sourceIdentity)
    const destinationParentIdentity = exactSeedIdentity(plan.destinationParentIdentity)
    if (!rootIdentity || !sourceIdentity || !destinationParentIdentity) return undefined
    const authority = { siblingRoot, canonicalRoot: siblingRoot, source, destination, rootIdentity, sourceIdentity, destinationParentIdentity,
        ...(plan.mainInstance === undefined ? {} : { mainInstance }) }
    if (plan.kind === 'ready') {
        if (plan.missingDirectories === undefined) return { kind: 'ready', ...authority }
        const missing = plan.missingDirectories
        const needed = environmentFile.instance.split('/').slice(0, -1)
        // Only the innermost directories the declaration names can be missing.
        return Array.isArray(missing) && missing.length > 0 && missing.length <= needed.length
            && missing.every((name, index) => name === needed[needed.length - missing.length + index])
            ? { kind: 'ready', ...authority, missingDirectories: missing as readonly string[] }
            : undefined
    }
    if (plan.missingDirectories !== undefined) return undefined
    const destinationIdentity = exactSeedIdentity(plan.destinationIdentity)
    const missingKeys = exactKeyNames(plan.missingKeys)
    return destinationIdentity && missingKeys ? { kind: 'append', ...authority, destinationIdentity, missingKeys } : undefined
}

function exactSeedOutcome(
    value: unknown,
    siblingRoot: string,
    source: string,
    destination: string,
): Exclude<EnvironmentSeedResult, { kind: 'none' }> | undefined {
    const snapshot = snapshotJson(value)
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return undefined
    const result = snapshot as Record<string, unknown>
    if (result.kind === 'created' || result.kind === 'unchanged') {
        return exactSeedReport(result, result.kind, siblingRoot, destination)
    }
    if (result.kind === 'appended') {
        const { addedKeys, ...report } = result
        const added = exactKeyNames(addedKeys)
        return added && exactSeedReport({ ...report, kind: 'unchanged' }, 'unchanged', siblingRoot, destination)
            ? { kind: 'appended', siblingRoot, destination, addedKeys: added }
            : undefined
    }
    return exactSeedRefusal(result, (code, path) => code === ENVIRONMENT_CODES.TEMPLATE_PATH_OUTSIDE_ROOT
        || code === ENVIRONMENT_CODES.ENVIRONMENT_SEED_PRECONDITION_CHANGED
        || code === ENVIRONMENT_CODES.ENVIRONMENT_FILE_TOO_LARGE
        ? [source, destination].includes(path as string)
        : code === ENVIRONMENT_CODES.ENVIRONMENT_FILE_MALFORMED
            ? path === source
            : code === ENVIRONMENT_CODES.ENVIRONMENT_SEED_FAILED && path === destination)
}

// A failed clone is the step a person most often has to fix by hand, and the executor's generic
// step failure named neither the remote nor git's reason, nor that earlier clones had succeeded.
function cloneFailureDiagnostics(
    failed: Extract<ExecutePlanOutcome, { kind: 'refusal' }>,
    sibling: Sibling,
    siblingsRoot: string,
    completedStepIds: readonly string[],
): readonly EnvironmentDiagnostic[] {
    const { id, started, stderr } = failed.execution.failedStep
    // Only a git that ran and exited non-zero failed to clone; a timeout, an abort or an unconfirmed
    // termination keeps the executor's own code, because cloning by hand could race a live git.
    const own = failed.diagnostics.find(diagnostic => diagnostic.target === id)
    if (id !== `setup:${sibling.slug}:clone` || !started || own?.code !== ENVIRONMENT_CODES.EXECUTION_STEP_FAILED) return failed.diagnostics
    const cloned = completedStepIds.flatMap(step => /^setup:(.+):clone$/.exec(step)?.[1] ?? [])
    const target = resolve(siblingsRoot, sibling.dir)
    return [
        {
            severity: 'error',
            code: ENVIRONMENT_CODES.SETUP_CLONE_FAILED,
            message: `git could not clone ${sibling.remote?.replace(/(\w+:\/\/)[^/@\s]+@/, '$1[redacted]@')} into ${target}: ${stderr ?? 'git reported no error text'}`
                + (cloned.length === 0 ? '' : `; already cloned and left in place: ${cloned.join(', ')}`),
            target,
            fix: 'check that this machine can reach the remote (git ls-remote <remote>) and that the sibling remote in cockpit.toml is right, or clone it into the named directory yourself; then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs setup --config <your cockpit.toml> again',
        },
        ...failed.diagnostics.filter(diagnostic => diagnostic.target !== id),
    ]
}

export function configChangedDiagnostic(source: SourceProvenance): EnvironmentDiagnostic {
    return {
        severity: 'error',
        code: ENVIRONMENT_CODES.CONFIG_CHANGED_DURING_EXECUTION,
        message: 'cockpit configuration changed during setup execution',
        target: source.path,
    }
}

function refusal(
    diagnostics: readonly EnvironmentDiagnostic[],
    evidence: SetupRefusalEvidence,
): SetupApplicationOutcome {
    return { kind: 'refusal', status: 2, diagnostics: uniqueDiagnostics(diagnostics), result: null, evidence }
}

function executionEvidence(
    completedStepIds: readonly string[],
    mutationMayHaveOccurred: boolean,
    failed?: Extract<ExecutePlanOutcome, { kind: 'refusal' }>,
): SetupExecutionEvidence {
    return failed
        ? {
              mutationMayHaveOccurred: mutationMayHaveOccurred
                  || failed.execution.failedStep.started
                  || completedStepIds.length > 0,
              completedStepIds,
              failedStep: { id: failed.execution.failedStep.id, started: failed.execution.failedStep.started },
              compensation: failed.execution.compensation,
          }
        : {
              mutationMayHaveOccurred,
              completedStepIds,
              compensation: { attemptedStepIds: [], completedStepIds: [], failed: [] },
          }
}

async function sequenceRefusal(
    context: SetupRunContext,
    adapters: SetupCommandAdapters,
    diagnostics: readonly EnvironmentDiagnostic[],
    evidence: SetupExecutionEvidence,
): Promise<SetupApplicationOutcome> {
    const after = await adapters.observeSource(context.source.path)
    const allDiagnostics = [...diagnostics]
    if (!snapshotMatches(context.source, after)) allDiagnostics.push(configChangedDiagnostic(context.source))
    return refusal(allDiagnostics, { execution: evidence, source: { before: context.source, after } })
}

function attributePlannerDiagnostics(
    diagnostics: readonly EnvironmentDiagnostic[],
    sourcePath: string,
): readonly EnvironmentDiagnostic[] {
    return diagnostics.map((diagnostic) => {
        const originalTarget = diagnostic.target
        const suffix = originalTarget && originalTarget !== sourcePath ? ` (${originalTarget})` : ''
        return {
            ...diagnostic,
            message: suffix && !diagnostic.message.endsWith(suffix)
                ? `${diagnostic.message}${suffix}`
                : diagnostic.message,
            target: sourcePath,
        }
    })
}

function exactIgnoreRefusal(
    value: unknown,
    environmentFile: EnvironmentFile,
): EnvironmentIgnoreRefusal | undefined {
    const snapshot = snapshotJson(value)
    if (snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)
        && Object.keys(snapshot).sort().join('\0') === ['code', 'kind', 'path'].join('\0')) {
        const refusal = snapshot as Record<string, unknown>
        if (refusal.kind === 'refusal'
            && [
                ENVIRONMENT_CODES.TEMPLATE_NOT_TRACKED,
                ENVIRONMENT_CODES.TEMPLATE_IGNORED,
                ENVIRONMENT_CODES.INSTANCE_NOT_IGNORED,
                ENVIRONMENT_CODES.SECRET_FILE_TRACKED,
                ENVIRONMENT_CODES.SETUP_PATH_SYMLINK,
                ENVIRONMENT_CODES.SETUP_PATH_TYPE_INVALID,
            ].includes(refusal.code as never)
            && typeof refusal.path === 'string'
            && (isBlockedParent(refusal.code)
                ? environmentFile.instance.startsWith(`${refusal.path}/`)
                : refusal.path === (refusal.code === ENVIRONMENT_CODES.INSTANCE_NOT_IGNORED || refusal.code === ENVIRONMENT_CODES.SECRET_FILE_TRACKED
                    ? environmentFile.instance
                    : environmentFile.template))) {
            return {
                kind: 'refusal',
                code: refusal.code as EnvironmentIgnoreRefusal['code'],
                path: refusal.path,
            }
        }
    }
    return undefined
}

function ignoreDiagnostic(
    value: unknown,
    environmentFile: EnvironmentFile,
    unavailableTarget: string,
    refusalMessage: string,
): EnvironmentDiagnostic | undefined {
    if (value === true) return undefined
    const refusal = exactIgnoreRefusal(value, environmentFile)
    if (refusal) return pathRefusalDiagnostic(refusal, refusalMessage)
    return ownerDiagnostic(
        ENVIRONMENT_CODES.SETUP_PATH_TYPE_INVALID,
        'environment ignore evidence is unavailable',
        unavailableTarget,
    )
}

export async function runSetup(
    input: SetupCommandInput,
    adapters: SetupCommandAdapters,
): Promise<SetupApplicationOutcome> {
    const loaded = await adapters.load(input)
    if (loaded.kind === 'refusal') return loaded
    if (loaded.kind === 'preview') {
        return {
            kind: 'refusal', status: 2, result: null,
            diagnostics: [ownerDiagnostic(
                ENVIRONMENT_CODES.SETUP_PATH_TYPE_INVALID,
                'setup context was not fully resolved',
                input.configPath,
            )],
        }
    }
    const context = loaded.result
    const diagnostics: EnvironmentDiagnostic[] = [...loaded.diagnostics]
    const siblings: SetupResult[] = []
    const environmentFiles: EnvironmentSeedReport[] = []
    const completedStepIds: string[] = []
    let mutationMayHaveOccurred = false

    const refuseSourceDrift = async (): Promise<SetupApplicationOutcome | undefined> => {
        const after = await adapters.observeSource(context.source.path)
        return snapshotMatches(context.source, after)
            ? undefined
            : refusal(
                  [...diagnostics, configChangedDiagnostic(context.source)],
                  {
                      execution: executionEvidence(completedStepIds, mutationMayHaveOccurred),
                      source: {
                          before: context.source,
                          after,
                          ...(after.state === 'available'
                              ? { postcheck: { path: after.path, byteLength: after.byteLength, sha256: after.sha256 } }
                              : {}),
                      },
                  },
              )
    }

    const nextOperationTimestamp = async (): Promise<string | SetupApplicationOutcome> => {
        let observedAt: unknown
        let cause = ''
        try {
            observedAt = adapters.observedAt()
        } catch (error) {
            cause = `: ${errorCause(error)}`
        }
        return isCanonicalTimestamp(observedAt)
            ? observedAt
            : sequenceRefusal(
                  context,
                  adapters,
                  [...diagnostics, ownerDiagnostic(
                      ENVIRONMENT_CODES.SETUP_PATH_TYPE_INVALID,
                      `setup operation timestamp is unavailable${cause}`,
                      context.source.path,
                  )],
                  executionEvidence(completedStepIds, mutationMayHaveOccurred),
              )
    }

    const seedEnvironmentFile = async (input: EnvironmentFileInput): Promise<SetupApplicationOutcome | undefined> => {
        const { environmentFile, root } = input
        const destination = resolve(root, environmentFile.instance)
        const initialObservedAt = await nextOperationTimestamp()
        if (typeof initialObservedAt !== 'string') return initialObservedAt
        const initialAuthority = await adapters.withIgnore({
            ...input,
            observedAt: initialObservedAt,
        }, () => true)
        const initialAuthorityDiagnostic = ignoreDiagnostic(
            initialAuthority,
            environmentFile,
            root,
            'environment instance could not be seeded',
        )
        if (initialAuthorityDiagnostic) {
            return sequenceRefusal(
                context,
                adapters,
                [...diagnostics, initialAuthorityDiagnostic],
                executionEvidence(completedStepIds, mutationMayHaveOccurred),
            )
        }
        let seedPlan = exactSeedPlan(
            await adapters.planSeed(input),
            root,
            environmentFile,
        )
        if (!seedPlan) {
            return sequenceRefusal(
                context,
                adapters,
                [...diagnostics, ownerDiagnostic(
                    ENVIRONMENT_CODES.SETUP_POSTCHECK_FAILED,
                    'environment instance plan did not match the declared state',
                    root,
                )],
                executionEvidence(completedStepIds, mutationMayHaveOccurred),
            )
        }
        if (seedPlan.kind === 'refusal') {
            return sequenceRefusal(
                context,
                adapters,
                [...diagnostics, seedRefusalDiagnostic(seedPlan, resolve(root, environmentFile.template), 'environment instance could not be seeded')],
                executionEvidence(completedStepIds, mutationMayHaveOccurred),
            )
        }
        if (seedPlan.kind === 'unchanged') {
            const report = exactSeedReport(
                seedPlan,
                'unchanged',
                root,
                destination,
            )
            if (!report) {
                return sequenceRefusal(
                    context,
                    adapters,
                    [...diagnostics, ownerDiagnostic(
                        ENVIRONMENT_CODES.SETUP_POSTCHECK_FAILED,
                        'environment instance report did not match the declared state',
                        root,
                    )],
                    executionEvidence(completedStepIds, mutationMayHaveOccurred),
                )
            }
            const finalObservedAt = await nextOperationTimestamp()
            if (typeof finalObservedAt !== 'string') return finalObservedAt
            const finalAuthority = await adapters.withIgnore({
                ...input,
                observedAt: finalObservedAt,
            }, () => true)
            const finalAuthorityDiagnostic = ignoreDiagnostic(
                finalAuthority,
                environmentFile,
                root,
                'environment instance could not be verified',
            )
            if (finalAuthorityDiagnostic) {
                return sequenceRefusal(
                    context,
                    adapters,
                    [...diagnostics, finalAuthorityDiagnostic],
                    executionEvidence(completedStepIds, mutationMayHaveOccurred),
                )
            }
            environmentFiles.push(report)
        }
        if (seedPlan.kind === 'ready' || seedPlan.kind === 'append') {
            const pendingPlan = seedPlan
            const sourceFailure = await refuseSourceDrift()
            if (sourceFailure) return sourceFailure
            const seedObservedAt = await nextOperationTimestamp()
            if (typeof seedObservedAt !== 'string') return seedObservedAt
            const seededValue = await adapters.withIgnore({
                ...input,
                observedAt: seedObservedAt,
            }, () => adapters.seed(pendingPlan))
            if (seededValue === undefined) {
                return sequenceRefusal(
                    context,
                    adapters,
                    [...diagnostics, ownerDiagnostic(
                        ENVIRONMENT_CODES.SETUP_PATH_TYPE_INVALID,
                        'environment ignore evidence is unavailable',
                        root,
                    )],
                    executionEvidence(completedStepIds, mutationMayHaveOccurred),
                )
            }
            const ignoreRefusal = exactIgnoreRefusal(seededValue, environmentFile)
            if (ignoreRefusal) {
                return sequenceRefusal(
                    context,
                    adapters,
                    [...diagnostics, pathRefusalDiagnostic(ignoreRefusal, 'environment instance seed failed')],
                    executionEvidence(completedStepIds, true),
                )
            }
            const seeded = exactSeedOutcome(
                seededValue,
                root,
                pendingPlan.source,
                destination,
            )
            if (!seeded) {
                return sequenceRefusal(
                    context,
                    adapters,
                    [...diagnostics, ownerDiagnostic(
                        ENVIRONMENT_CODES.SETUP_POSTCHECK_FAILED,
                        'environment instance seed returned an invalid report',
                        root,
                    )],
                    executionEvidence(completedStepIds, true),
                )
            }
            if (seeded.kind === 'refusal') {
                return sequenceRefusal(
                    context,
                    adapters,
                    [...diagnostics, seedRefusalDiagnostic(seeded, resolve(root, environmentFile.template), 'environment instance seed failed')],
                    executionEvidence(completedStepIds, true),
                )
            }
            mutationMayHaveOccurred ||= seeded.kind !== 'unchanged'
            seedPlan = exactSeedPlan(
                await adapters.planSeed(input),
                root,
                environmentFile,
            )
            const postcheckReport = seedPlan?.kind === 'unchanged'
                ? exactSeedReport(seedPlan, 'unchanged', root, destination)
                : undefined
            const finalObservedAt = await nextOperationTimestamp()
            if (typeof finalObservedAt !== 'string') return finalObservedAt
            const finalAuthority = await adapters.withIgnore({
                ...input,
                observedAt: finalObservedAt,
            }, () => true)
            const afterSeed = await adapters.observeSource(context.source.path)
            if (!snapshotMatches(context.source, afterSeed) || !postcheckReport
                || finalAuthority !== true) {
                const authorityDiagnostic = ignoreDiagnostic(
                    finalAuthority,
                    environmentFile,
                    root,
                    'environment instance could not be verified',
                )
                return sequenceRefusal(
                    context,
                    adapters,
                    [
                        ...diagnostics,
                        ...(authorityDiagnostic ? [authorityDiagnostic] : []),
                        ...(!snapshotMatches(context.source, afterSeed)
                            ? [configChangedDiagnostic(context.source)]
                            : []),
                        ...(!postcheckReport
                            ? [ownerDiagnostic(
                                  ENVIRONMENT_CODES.SETUP_POSTCHECK_FAILED,
                                  'environment instance postcheck did not verify the declared state',
                                  root,
                              )]
                            : []),
                    ],
                    executionEvidence(completedStepIds, mutationMayHaveOccurred),
                )
            }
            environmentFiles.push(seeded)
            if (seeded.kind === 'appended') diagnostics.push({
                severity: 'info',
                code: ENVIRONMENT_CODES.SETUP_ENVIRONMENT_KEYS_ADDED,
                message: `setup added the keys ${environmentFile.template} has and ${environmentFile.instance} lacked: ${seeded.addedKeys.join(', ')}`,
                target: destination,
                fix: 'a person fills in any added key whose template value is empty or a placeholder; a running stack reads the file only after down and up',
            })
        }
        return undefined
    }

    for (const [siblingIndex, sibling] of context.siblings.entries()) {
        const siblingInput = { context, siblingIndex, sibling }
        const siblingsRoot = siblingsRootOf(context, sibling)
        const observation = await adapters.observeGit(siblingInput)
        const planned = await adapters.planGit({ ...siblingInput, observation })
        if (planned.kind === 'refusal') {
            return sequenceRefusal(
                context,
                adapters,
                [...diagnostics, ...attributePlannerDiagnostics(planned.diagnostics, context.source.path)],
                executionEvidence(completedStepIds, mutationMayHaveOccurred),
            )
        }
        const plannedResult = exactSetupResult(planned.result, sibling, siblingsRoot, planned.kind, observation)
        if (!plannedResult) {
            return sequenceRefusal(
                context,
                adapters,
                [...diagnostics, ownerDiagnostic(
                    ENVIRONMENT_CODES.SETUP_POSTCHECK_FAILED,
                    'setup plan returned an invalid repository report',
                    resolve(siblingsRoot, sibling.dir),
                )],
                executionEvidence(completedStepIds, mutationMayHaveOccurred),
            )
        }
        diagnostics.push(...planned.diagnostics)
        let siblingResult = plannedResult
        if (planned.kind === 'preview') {
            const sourceFailure = await refuseSourceDrift()
            if (sourceFailure) return sourceFailure
            const execution = await adapters.execute(planned.plan)
            if (execution.kind === 'refusal') {
                return sequenceRefusal(
                    context,
                    adapters,
                    [...diagnostics, ...cloneFailureDiagnostics(execution, sibling, siblingsRoot, completedStepIds)],
                    executionEvidence(
                        [...completedStepIds, ...execution.execution.completedStepIds],
                        mutationMayHaveOccurred,
                        execution,
                    ),
                )
            }
            const stepIds = execution.result.steps.map(({ id }) => id)
            completedStepIds.push(...stepIds)
            mutationMayHaveOccurred ||= stepIds.length > 0
            const checkedObservation = await adapters.observeGit(siblingInput)
            const checked = await adapters.planGit({ ...siblingInput, observation: checkedObservation })
            const after = await adapters.observeSource(context.source.path)
            const checkedResult = checked.kind === 'complete'
                ? exactSetupResult(checked.result, sibling, siblingsRoot, 'complete', checkedObservation)
                : undefined
            if (!snapshotMatches(context.source, after) || !checkedResult) {
                const checkedDiagnostics = checked.kind === 'refusal'
                    ? attributePlannerDiagnostics(checked.diagnostics, context.source.path)
                    : checked.diagnostics
                return refusal(
                    uniqueDiagnostics([
                        ...diagnostics,
                        ...checkedDiagnostics,
                        !snapshotMatches(context.source, after)
                            ? configChangedDiagnostic(context.source)
                            : ownerDiagnostic(
                                  ENVIRONMENT_CODES.SETUP_POSTCHECK_FAILED,
                                  'setup execution completed but its postcheck did not verify the declared state',
                                  context.source.path,
                              ),
                    ]),
                    {
                        execution: executionEvidence(completedStepIds, mutationMayHaveOccurred),
                        source: {
                            before: context.source,
                            after,
                            ...(checked.kind !== 'refusal' && after.state === 'available'
                                ? { postcheck: { path: after.path, byteLength: after.byteLength, sha256: after.sha256 } }
                                : {}),
                        },
                    },
                )
            }
            diagnostics.push(...checked.diagnostics)
            siblingResult = checkedResult
        }

        // The cockpit's own directory gets its AGENTS.md and CLAUDE.md from sync, not from setup, and a
        // checkout setup leaves absent (acquire = "none") has no files to change.
        if (siblingResult.target !== dirname(context.source.path) && siblingResult.observed !== 'absent') {
            if (context.writeInstructionFiles) {
                const sourceFailure = await refuseSourceDrift()
                if (sourceFailure) return sourceFailure
            }
            const files = exactInstructionFilesResult(await adapters.syncInstructionFiles({
                siblingRoot: siblingResult.target,
                write: context.writeInstructionFiles,
            }), siblingResult.target)
            if (!files || files.kind === 'refusal') {
                return sequenceRefusal(context, adapters, [...diagnostics, ownerDiagnostic(
                    ENVIRONMENT_CODES.SETUP_INSTRUCTION_FILES_INVALID,
                    files ? files.reason : 'sibling instruction file result was not bound to the declared sibling',
                    siblingResult.target,
                )], executionEvidence(completedStepIds, mutationMayHaveOccurred))
            }
            if (files.kind === 'offered') diagnostics.push({
                severity: 'info',
                code: ENVIRONMENT_CODES.SETUP_INSTRUCTION_FILES_OFFERED,
                message: files.change === 'claude-import'
                    ? `sibling ${sibling.slug} has AGENTS.md but no CLAUDE.md; setup would create CLAUDE.md holding the single line @AGENTS.md, so Claude Code loads the same instructions as Codex and OpenCode`
                    : `sibling ${sibling.slug} has CLAUDE.md but no AGENTS.md; setup would copy CLAUDE.md byte for byte to AGENTS.md and replace CLAUDE.md with the single line @AGENTS.md, so Codex and OpenCode load the same instructions as Claude Code`,
                target: siblingResult.target,
                fix: 'review the proposed change with a person, then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs setup --config <your cockpit.toml> --write-instruction-files',
            })
            mutationMayHaveOccurred ||= files.kind === 'written'
        }

        for (const [environmentFileIndex, environmentFile] of (sibling.environment_files ?? []).entries()) {
            const failure = await seedEnvironmentFile({ ...siblingInput, root: siblingResult.target, environmentFileIndex, environmentFile })
            if (failure) return failure
        }

        siblings.push(siblingResult)
    }

    for (const [environmentFileIndex, environmentFile] of context.environmentFiles.entries()) {
        const failure = await seedEnvironmentFile({
            context, siblingIndex: null, sibling: null, root: dirname(context.source.path), environmentFileIndex, environmentFile,
        })
        if (failure) return failure
    }

    const sourceFailure = await refuseSourceDrift()
    if (sourceFailure) return sourceFailure

    return {
        kind: 'complete',
        status: 0,
        diagnostics: uniqueDiagnostics(diagnostics),
        result: {
            source: context.source,
            siblings,
            ...(environmentFiles.length > 0 ? { environmentFiles } : {}),
            ...(mutationMayHaveOccurred
                ? { execution: executionEvidence(completedStepIds, mutationMayHaveOccurred) }
                : {}),
        },
    }
}
