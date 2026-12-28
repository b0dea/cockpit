import { createHash, randomBytes } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { basename, dirname, resolve } from 'node:path'
import { loadCockpitConfig, projectMachineFloorConfig } from '../config/load.js'
import type { ConsumedLoadedConfig } from '../config/load.js'
import { cockpitCommand, oneCommandLine } from '../fix-catalogue.js'
import { bindBounds, redirectedBindSources } from './compose-topology.js'
import { mountVariables, startedServiceVariables } from './compose-variables.js'
import { authenticatedExecutionOutcome, failedStepStderr, type ExecuteProbeOutcome } from '../environment-exec/execute.js'
import { mounted, stackEnvFilePath, type CockpitConfig } from '../schema.js'
import { COMPOSE_OWNERSHIP_FILE, renderComposeOwnership } from './compose-ownership.js'
import {
    issueLifecycleRunContext,
    type LifecycleRunContext,
    type ReadinessRefusal,
    type RuntimeReadinessPurpose,
    type SleepCommandAdapters,
    type UpCommandAdapters,
} from './application/lifecycle-context.js'
import { isProcessStart, observeProcessStart, processHost, releaseDeadSessionHolders, waitForStackTeardown, type HolderProcess } from './claims.js'
import {
    errorCause,
    hasErrorCode,
    RefusalError,
    ENVIRONMENT_CODES,
    snapshotExecutionPlan,
    type EnvironmentCommandOutcome,
    type EnvironmentDiagnostic,
    type ExecutionStep,
} from './contract.js'
import { declaresNothingToRun, runtimeNotDeclared } from './declaration.js'
import { commandPathWithin, resolveDiskCapacityExecutable, resolveDockerExecutable, resolveExecutable, resolveGitExecutable, type ResolvedExecutable } from './executable.js'
import { readSeededAt, recordSeeded, seedDue } from './seed.js'
import { observeHostCapacity } from './host-observation.js'
import { composeProjectName, holderId, stackId } from './identity.js'
import {
    ACTIVE_PROFILES_INPUT,
    decodeLifecycleRecord,
    projectLifecycleStage,
    resolveLifecycleStage,
} from './lifecycle-stage.js'
import { readState } from './state.js'
import {
    acquirePortProjection,
    compensateAcquiredPortHolder,
    type PortLeaseProjection,
    type PortListenerEvidenceInput,
    leaseVariables,
    withoutProfileVariables,
} from './ports.js'
import {
    measureMachineFloor,
    createRuntimeAdapter,
    observeRuntimeTopology,
    issueMachineFloorAuthority,
    OBSERVATION_WINDOW_HEADROOM_MS,
    observeDockerRuntime,
    projectRuntimeLifecycle,
    dockerClientEnvironment,
    readComposeArtifact,
    readComposeArtifacts,
    readComposeEnvFile,
    envFileUnavailable,
    type ComposeEnvFile,
    type ComposeArtifact,
    type MachineFloorAuthority,
    type RuntimeLifecycleProjection,
    type RuntimeMountMismatch,
    type RuntimeTopologyEvidence,
} from './runtime.js'
import {
    consumeSetupCheckoutProjection,
    observeSetupCheckout,
    withSetupCheckoutProjection,
    type SetupCheckoutProjection,
} from './setup-observation.js'
import { selectStateRoot } from './state.js'
import { loadServedSiblings, missingServedCheckout, servedPath, servedSiblingVariables, type ServedSibling } from './sibling-checkouts.js'
import { recordStackInputs } from './stack-inputs.js'

const OWNER = 'lifecycle-adapter-composition'

const CHECKOUT_ATTEMPTS = 3
const CHECKOUT_MOVED = 'the checkout or its Git records changed while cockpit read them, most likely because a Git command was running in this repository or one of its worktrees, such as an editor refreshing its status or an agent at work; retry once it has finished'

const LISTENER_CONCURRENCY = 16

function ownerDiagnostics(code: EnvironmentDiagnostic['code'], message: string, target: string, fix?: string): readonly EnvironmentDiagnostic[] {
    return [{ severity: 'error' as const, code, message, target, ...(fix === undefined ? {} : { fix }) }]
}

function runtimeUnavailable(reason: string, target: string): readonly EnvironmentDiagnostic[] {
    return ownerDiagnostics(ENVIRONMENT_CODES.RUNTIME_UNAVAILABLE, reason, target)
}

/** How a refusal names a bind source Compose resolved: its path, or the variables when an env file's value may be part of it. */
type BindSourceName = Readonly<{ target: (source: string) => string; text: (source: string) => string }>

function bindSourceName(variables: readonly string[]): BindSourceName {
    if (variables.length === 0) return { target: (source) => source, text: (source) => source }
    const names = variables.map((name) => `\${${name}}`).join(', ')
    return { target: () => 'environment.env_files', text: () => `a path cockpit does not print, since the volumes read ${names} from environment.env_files,` }
}

/** Names each mount difference by the row that declared it, so the refusal says what to edit. */
function mountMismatchDiagnostics(
    mismatch: RuntimeMountMismatch,
    config: CockpitConfig,
    served: ReadonlyMap<string, ServedSibling>,
    name: BindSourceName,
): readonly EnvironmentDiagnostic[] {
    const bySource = new Map(config.sibling.map((sibling) => [servedPath(served, sibling.slug), sibling]))
    // After `use` the running stack still mounts the checkout it started with: the sibling's served
    // directory is missing and another one is mounted in its place. Compose is fine; the stack is old.
    const switched = mismatch.unexpected.length === 0 ? undefined
        : config.sibling.find((sibling) => mismatch.missing.includes(servedPath(served, sibling.slug)))
    if (switched) return [{
        severity: 'error' as const, code: ENVIRONMENT_CODES.MOUNT_POSTURE_UNAVAILABLE, target: `sibling:${switched.slug}`,
        message: `sibling ${switched.slug} is served from ${servedPath(served, switched.slug)}, but the running stack mounts ${[...new Set(mismatch.unexpected.map(name.text))].join(', ')} instead`,
        fix: `if the stack started before use changed the checkout, run ${oneCommandLine([cockpitCommand('down'), cockpitCommand('up')])}; `
            + `otherwise bind-mount \${${switched.var}} in a Compose service and run ${cockpitCommand('check')}`,
    }]
    return [
        ...mismatch.missing.map((source) => {
            const sibling = bySource.get(source)
            return {
                severity: 'error' as const, code: ENVIRONMENT_CODES.MOUNT_POSTURE_UNAVAILABLE,
                target: sibling ? `sibling:${sibling.slug}` : source,
                message: sibling
                    ? `sibling ${sibling.slug} is declared mount = "always", but no Compose service bind-mounts ${source} or a directory inside it, so cockpit will not vouch for this stack`
                    : `${source} is declared for the stack to mount, but no Compose service bind-mounts it, so cockpit will not vouch for this stack`,
                fix: sibling
                    ? `bind-mount \${${sibling.var}}, or a directory inside it, in a Compose service, or set mount = "none" on sibling ${sibling.slug} in cockpit.toml; then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml> and ./node_modules/@b00dea/cockpit/bin/cockpit.mjs check --config <your cockpit.toml>`
                    : 'bind-mount it in a Compose service or remove it from environment.generated_host_paths; then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml> and ./node_modules/@b00dea/cockpit/bin/cockpit.mjs check --config <your cockpit.toml>',
            }
        }),
        ...mismatch.unexpected.map((source) => ({
            severity: 'error' as const, code: ENVIRONMENT_CODES.MOUNT_POSTURE_UNAVAILABLE, target: name.target(source),
            message: `a Compose service bind-mounts ${name.text(source)}, which lies inside no sibling mounted under the active profiles and no environment.mounted_paths or environment.generated_host_paths entry, so cockpit will not hand it to a container`,
            fix: 'move the bind inside a mounted sibling, declare the repository as one (mount = "optional" when services of several profiles bind it), list a path of the cockpit itself under environment.mounted_paths, or under environment.generated_host_paths when reset may delete it, or remove the bind mount; then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml> and ./node_modules/@b00dea/cockpit/bin/cockpit.mjs check --config <your cockpit.toml>',
        })),
    ]
}

/** Names the sibling a redirected bind sits in, so the refusal says which checkout holds the link. */
function redirectedMountDiagnostics(
    redirected: readonly Readonly<{ bind: string; holder: string }>[],
    config: CockpitConfig,
    served: ReadonlyMap<string, ServedSibling>,
    name: BindSourceName,
): readonly EnvironmentDiagnostic[] {
    const bySource = new Map(config.sibling.map((sibling) => [servedPath(served, sibling.slug), sibling]))
    return redirected.map(({ bind, holder }) => {
        const sibling = bySource.get(holder)
        return {
            severity: 'error' as const, code: ENVIRONMENT_CODES.MOUNT_POSTURE_UNAVAILABLE, target: name.target(bind),
            message: `a Compose service bind-mounts ${name.text(bind)}, which resolves through a symbolic link to a path outside ${sibling ? `sibling ${sibling.slug}` : holder}, so cockpit will not hand that path to a container`,
            fix: `replace the link with a real directory, or bind the path it points at directly and declare it as a mount = "always" sibling or an environment.generated_host_paths entry; then run ${cockpitCommand('check')}`,
        }
    })
}

// Docker creates a missing bind source as an empty directory, so a service that expects a file there
// fails on a directory, and its refusal named neither the file nor what should have made it. Nothing
// in cockpit.toml creates a bind source, so the fix points at whatever prepares it outside cockpit.
async function missingBindSources(
    services: readonly Readonly<{ id: string; bindMountSources: readonly string[] }>[],
    name: BindSourceName,
): Promise<readonly EnvironmentDiagnostic[]> {
    const observed = await Promise.all(services.flatMap(({ id, bindMountSources }) => bindMountSources.map(async (source) => {
        try {
            await lstat(source)
            return undefined
        } catch (error) {
            // Only absence is reported; a path that cannot be read is Docker's to refuse.
            return hasErrorCode(error, 'ENOENT') ? { service: id, source } : undefined
        }
    })))
    return observed.filter((entry) => entry !== undefined).map(({ service, source }) => ({
        severity: 'error' as const, code: ENVIRONMENT_CODES.BIND_SOURCE_MISSING, target: service,
        message: `service ${service} bind-mounts ${name.text(source)}, which did not exist when up started it; Docker creates a missing bind source as an empty directory, so a service that expects a file there fails`,
        fix: `create ${name.text(source)} before up, as the command environment.prepare declares can do at every setup, remove any empty directory Docker left in its place, then run ${cockpitCommand('up')}`,
    }))
}

// A profile no Compose service declares enables nothing, and Compose accepts it silently, so the
// stack would start without the services the person asked for.
function undefinedProfileDiagnostics(
    profiles: readonly string[],
    config: CockpitConfig,
    requested: readonly string[],
    configPath: string,
): readonly EnvironmentDiagnostic[] {
    return profiles.map((profile) => {
        const source = config.environment.profiles.includes(profile) ? `environment.profiles in ${basename(configPath)}`
            : requested.includes(profile) ? 'up --profile' : 'the profile set the running stack was started with'
        return {
            severity: 'error' as const, code: 'COMPOSE_PROFILE_UNDEFINED' as const satisfies typeof ENVIRONMENT_CODES.COMPOSE_PROFILE_UNDEFINED,
            target: `profile:${profile}`,
            message: `profile ${profile}, from ${source}, is declared by no service in environment.compose_files, so it would start nothing`,
            fix: 'add the profile to the services it should start in the Compose file, or stop requesting it: remove it from environment.profiles or --profile, and for a stack started with it run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs down --config <your cockpit.toml>',
        }
    })
}

interface LifecycleCommandCompositionInput {
    readonly configPath: string
    readonly env: Readonly<Record<string, string | undefined>>
    readonly sessionId: string
    readonly timeoutMs: number
    readonly activeProfiles?: readonly string[]
    // The `cockpit session` wrapper's own process, recorded with its hold so that the hold is
    // released once that process is gone.
    readonly holderProcess?: HolderProcess
}

type LifecycleCommandAdapterComposition = Omit<UpCommandAdapters & SleepCommandAdapters, 'withRuntimeReadiness' | 'seed' | 'recordStackInputs'> & {
    seed: NonNullable<UpCommandAdapters['seed']>
    recordStackInputs: NonNullable<UpCommandAdapters['recordStackInputs']>
    withMachineFloorReadiness<T>(
        context: LifecycleRunContext,
        use: (observations: readonly import('./contract.js').EnvironmentObservation[]) => Promise<T>,
        refuse?: ReadinessRefusal<T>,
    ): Promise<T | undefined>
    withRuntimeReadiness<T>(
        context: LifecycleRunContext,
        use: (runtime: LifecycleRuntimeReadiness) => Promise<T>,
        ports?: PortLeaseProjection,
        refuse?: ReadinessRefusal<T>,
        purpose?: RuntimeReadinessPurpose,
    ): Promise<T | undefined>
}

interface LifecycleRuntimeReadiness {
    readonly topology: RuntimeTopologyEvidence
    readonly lifecycle: RuntimeLifecycleProjection
    readonly hostObservations: readonly import('./contract.js').EnvironmentObservation[]
    readonly runtimeObservations: readonly import('./contract.js').EnvironmentObservation[]
    readonly inputs: Readonly<Record<string, string>>
    readonly activeProfiles: readonly string[]
    readonly missingBindSources?: readonly EnvironmentDiagnostic[]
}

// The runtime input naming the profile set, so `up` refuses to change the set under a running stack
// as it refuses any other change to what the stack was started from.

interface CompositionBinding {
    readonly config: ConsumedLoadedConfig['config']
    readonly checkoutRoot: string
    readonly siblingsRoot: string
    /** The checkout serving each sibling: declared, or recorded by `use` for this cockpit checkout. */
    readonly served: ReadonlyMap<string, ServedSibling>
    readonly machineFloorAuthority?: MachineFloorAuthority
}

function refusal(target: string, message = 'lifecycle composition authority is unavailable',
    code: EnvironmentDiagnostic['code'] = ENVIRONMENT_CODES.LIFECYCLE_EVIDENCE_INVALID): EnvironmentCommandOutcome<LifecycleRunContext> {
    return {
        kind: 'refusal' as const,
        status: 2 as const,
        result: null,
        diagnostics: [{
            severity: 'error' as const,
            code,
            message,
            target,
        }],
    }
}

function captureInput(value: LifecycleCommandCompositionInput): LifecycleCommandCompositionInput | undefined {
    try {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
        const descriptors = Object.getOwnPropertyDescriptors(value)
        const keys = ['configPath', 'env', 'sessionId', 'timeoutMs']
        const actualKeys = Reflect.ownKeys(descriptors)
        const optionalKeys = ['activeProfiles', 'holderProcess'].filter((key) => descriptors[key] !== undefined)
        if (actualKeys.length !== keys.length + optionalKeys.length
            || keys.some((key) => !descriptors[key] || !('value' in descriptors[key]!))
            || optionalKeys.some((key) => !('value' in descriptors[key]!))) return undefined
        const configPath = descriptors.configPath!.value
        const rawEnvironment = descriptors.env!.value
        const sessionId = descriptors.sessionId!.value
        const timeoutMs = descriptors.timeoutMs!.value
        const activeProfiles = descriptors.activeProfiles?.value
        const holderProcess = descriptors.holderProcess?.value as HolderProcess | undefined
        if (typeof configPath !== 'string' || configPath.length === 0 || configPath.includes('\0')
            || typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.includes('\0')
            || typeof timeoutMs !== 'number' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000
            || activeProfiles !== undefined && (!Array.isArray(activeProfiles) || activeProfiles.length > 64
                || new Set(activeProfiles).size !== activeProfiles.length
                || activeProfiles.some((profile) => typeof profile !== 'string' || !/^[a-z0-9][a-z0-9_.-]*$/.test(profile)))
            || holderProcess !== undefined && (!holderProcess || typeof holderProcess !== 'object'
                || !Number.isSafeInteger(holderProcess.pid) || holderProcess.pid! < 1
                || holderProcess.processStart !== undefined && !isProcessStart(holderProcess.processStart))
            || !rawEnvironment || typeof rawEnvironment !== 'object' || Array.isArray(rawEnvironment)) return undefined
        const env: Record<string, string | undefined> = {}
        for (const [name, entry] of Object.entries(rawEnvironment as Record<string, unknown>)) {
            if (name.length === 0 || name.includes('\0') || name.includes('=')
                || entry !== undefined && (typeof entry !== 'string' || entry.includes('\0'))) return undefined
            env[name] = entry
        }
        return { configPath: resolve(configPath), env, sessionId, timeoutMs,
            ...(activeProfiles === undefined ? {} : { activeProfiles: [...activeProfiles].sort() }),
            ...(holderProcess === undefined ? {} : { holderProcess: { pid: holderProcess.pid,
                ...(holderProcess.processStart === undefined ? {} : { processStart: holderProcess.processStart }) } }) }
    } catch {
        // A throwing accessor or proxy trap makes the input malformed, which the caller refuses.
        return undefined
    }
}

// Literals, so the diagnostic inventory captures each fix beside its code.
function seedFailed(context: LifecycleRunContext, message: string) {
    return { kind: 'refusal' as const, diagnostics: [{
        severity: 'error' as const, code: 'DATA_SEED_FAILED' as const satisfies typeof ENVIRONMENT_CODES.DATA_SEED_FAILED,
        message, target: 'environment.seed',
        fix: `correct environment.seed in ${basename(context.source.path)} or the seed it runs, then rerun ./node_modules/@b00dea/cockpit/bin/cockpit.mjs up --config <your cockpit.toml>`,
    }] }
}

function seedUnavailable(context: LifecycleRunContext, message: string) {
    return { kind: 'refusal' as const, diagnostics: [{
        severity: 'error' as const, code: 'DATA_SEED_UNAVAILABLE' as const satisfies typeof ENVIRONMENT_CODES.DATA_SEED_UNAVAILABLE,
        message: `cockpit could not tell whether the seed is due: ${message}`, target: context.stackId,
        fix: 'make sure the Docker daemon this stack runs on answers docker volume ls, then rerun ./node_modules/@b00dea/cockpit/bin/cockpit.mjs up --config <your cockpit.toml>',
    }] }
}

async function occupiedPort(port: number, timeoutMs: number): Promise<boolean | undefined> {
    return new Promise((complete) => {
        const socket = createConnection({ host: '127.0.0.1', port })
        let settled = false
        const finish = (value: boolean | undefined) => {
            if (settled) return
            settled = true
            socket.destroy()
            complete(value)
        }
        socket.setTimeout(timeoutMs, () => finish(undefined))
        socket.once('connect', () => finish(true))
        socket.once('error', (error: NodeJS.ErrnoException) => finish(error.code === 'ECONNREFUSED' ? false : undefined))
    })
}

async function listenerEvidence(
    context: LifecycleRunContext,
    requestedAt: string,
    timeoutMs: number,
): Promise<readonly PortListenerEvidenceInput[]> {
    const deadline = Date.parse(requestedAt) + timeoutMs
    const candidates = Array.from({ length: context.ports.count }, (_, offset) => {
        const ports = Object.values(context.ports.bases).map((base) => base + offset * context.ports.step)
        return { ports: ports }
    })
    const observed = candidates.map(({ ports }) => ports.map(() => undefined as boolean | undefined))
    const tasks = candidates.flatMap(({ ports }, family) => ports.map((port, index) => ({ family, index, port })))
    let cursor = 0
    await Promise.all(Array.from({ length: Math.min(LISTENER_CONCURRENCY, tasks.length) }, async () => {
        while (cursor < tasks.length) {
            const task = tasks[cursor++]!
            const remaining = deadline - Date.now()
            if (remaining <= 0) return
            observed[task.family]![task.index] = Number.isSafeInteger(task.port) && task.port >= 1 && task.port <= 65_535
                ? await occupiedPort(task.port, remaining)
                : undefined
        }
    }))
    const completedAt = Date.now()
    return candidates.map(({ ports }, family) => {
        const familyObservation = observed[family]!
        const unavailable = completedAt > deadline || familyObservation.length !== ports.length
            || familyObservation.some((value) => value === undefined)
        return {
            ports,
            observation: unavailable
                ? {
                    state: 'unavailable' as const,
                    reason: 'bounded loopback listener observation is unavailable',
                    producer: OWNER,
                }
                : {
                    state: 'available' as const,
                    value: ports.filter((_port, index) => familyObservation[index] === true),
                    observedAt: new Date(Math.max(completedAt, Date.parse(requestedAt))).toISOString(),
                    producer: OWNER,
                },
        }
    })
}

export function createLifecycleCommandAdapters(
    rawInput: LifecycleCommandCompositionInput,
    execute: (step: ExecutionStep) => Promise<ExecuteProbeOutcome>,
): LifecycleCommandAdapterComposition {
    const input = captureInput(rawInput)
    const bindings = new WeakMap<LifecycleRunContext, CompositionBinding>()

    const load: LifecycleCommandAdapterComposition['load'] = async (command) => {
        if (!input || typeof execute !== 'function' || command.configPath !== input.configPath) {
            return refusal(typeof command?.configPath === 'string' ? command.configPath : 'lifecycle')
        }
        const loaded = await loadCockpitConfig(input.configPath)
        if (loaded.kind === 'refusal') return loaded
        if (declaresNothingToRun(loaded.result.config.environment)) return { kind: 'refusal' as const,
            status: 2 as const, result: null, diagnostics: [runtimeNotDeclared(loaded.result.source.path)] }
        const served = await loadServedSiblings(dirname(loaded.result.source.path), loaded.result.config)
        if (served.kind === 'refusal') return { kind: 'refusal' as const, status: 2 as const, result: null, diagnostics: [served.diagnostic] }
        const setupEnvironment = Object.fromEntries(Object.entries(input.env)
            .filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
        const git = await resolveGitExecutable(input.env)
        if (git.state !== 'available') return refusal(loaded.result.source.path, git.reason)
        // The evidence must be unchanged when it is used, and a Git command anywhere in the repository
        // (an editor refreshing its status, an agent in another worktree) moves the Git records it
        // binds. Refusing on that sent down and sleep back with "authenticated checkout evidence is
        // unavailable", so a moved checkout is read again, and named when it keeps moving.
        const withCurrentCheckout = async <T>(use: (projection: SetupCheckoutProjection) => T) => {
            for (let attempt = 0; attempt < CHECKOUT_ATTEMPTS; attempt += 1) {
                const observedAt = new Date().toISOString()
                const observation = await observeSetupCheckout({
                    source: loaded.result.source,
                    cockpitName: loaded.result.config.cockpit.name,
                    observedAt,
                    env: setupEnvironment,
                    gitExecutable: git.value,
                })
                if (observation.state === 'failed') return { reason: observation.reason }
                const projected = await withSetupCheckoutProjection(observation, {
                    source: loaded.result.source,
                    cockpitName: loaded.result.config.cockpit.name,
                    evaluatedAt: Date.parse(observedAt),
                }, (projection) => ({ value: use(projection) }))
                if (projected) return projected
            }
            return { reason: CHECKOUT_MOVED }
        }
        const machineConfiguration = projectMachineFloorConfig(loaded.result)
        const projected = await withCurrentCheckout((projection) => machineConfiguration
            ? issueMachineFloorAuthority({ configuration: machineConfiguration, checkout: projection })
            : consumeSetupCheckoutProjection(projection))
        if ('reason' in projected) return refusal(loaded.result.source.path, projected.reason)
        const checkout = projected.value && 'authority' in projected.value ? projected.value.checkout : projected.value
        if (!checkout || process.platform !== 'darwin' && process.platform !== 'linux') {
            return refusal(loaded.result.source.path, 'authenticated checkout evidence is unavailable')
        }
        const namespace = await selectStateRoot({
            platform: process.platform,
            home: input.env.HOME,
            xdgStateHome: input.env.XDG_STATE_HOME,
            checkoutRoots: [checkout.currentCheckoutPath, checkout.mainCheckoutPath],
            cockpitId: checkout.cockpitId,
        })
        // The state root's own refusal names the directory and the failed check; replacing it with a
        // generic one left a sandboxed agent no way to tell why every lifecycle command refused.
        if (namespace.kind === 'refusal') return refusal(namespace.target, namespace.message, namespace.code)
        if (namespace.kind !== 'complete') return refusal(loaded.result.source.path, 'state namespace is unavailable')
        const currentStackId = stackId({
            cockpitId: checkout.cockpitId,
            checkoutId: checkout.checkoutId,
            variant: { kind: 'shared' },
        })
        const currentHolderId = holderId({
            stackId: currentStackId,
            checkoutId: checkout.checkoutId,
            sessionId: input.sessionId,
        })
        const confirmed = await withCurrentCheckout((projection) => issueLifecycleRunContext({
            configPath: input.configPath,
            checkout: projection,
            configuration: loaded.result,
            namespace: namespace.value,
            stackId: currentStackId,
            holderId: currentHolderId,
            sessionId: input.sessionId,
        }))
        if ('reason' in confirmed) return refusal(loaded.result.source.path, confirmed.reason)
        const issued = confirmed.value
        if (!issued || issued.kind !== 'complete') return issued ?? refusal(loaded.result.source.path)
        bindings.set(issued.result, {
            config: loaded.result.config,
            checkoutRoot: dirname(loaded.result.source.path),
            siblingsRoot: resolve(dirname(loaded.result.source.path), loaded.result.config.cockpit.siblings_root),
            served: served.siblings,
            ...(projected.value && 'authority' in projected.value ? { machineFloorAuthority: projected.value.authority } : {}),
        })
        return { ...issued, diagnostics: loaded.diagnostics }
    }

    const hostStep = (id: string, executable: ResolvedExecutable, args: readonly string[], cwd: string,
        env: Readonly<Record<string, string>>, timeoutMs: number, stackId: string) => snapshotExecutionPlan({ steps: [{
        id, argv: [executable.canonicalPath, ...args] as unknown as readonly [string, ...string[]],
        argv0: executable.invocationPath, cwd, env, timeoutMs,
        stdoutLimitBytes: 1_048_576, stderrLimitBytes: 65_536, outputOverflow: 'retain-tail' as const,
        paths: [], ports: [], labels: { stackId }, expected: [],
        consumedFiles: [{ path: executable.canonicalPath, sha256: executable.sha256, maxBytes: 536_870_912,
            argvIndexes: [0], executable: true, executionMode: executable.executionMode }],
        filesystemChecks: [], compensation: [],
    }] })?.steps[0]

    // When each resettable volume of this stack was created, by its Compose key; a volume no service
    // has created yet has no entry. Undefined when Docker could not say.
    const resettableVolumesCreatedAt = async (context: LifecycleRunContext, binding: CompositionBinding): Promise<readonly number[] | undefined> => {
        if (!input) return undefined
        const docker = await resolveDockerExecutable(input.env)
        if (docker.state !== 'available') return undefined
        const env = dockerClientEnvironment(input.env)
        const project = composeProjectName({ cockpitName: binding.config.cockpit.name, stackId: context.stackId })
        const listing = hostStep('seed:volume-list', docker.value, ['volume', 'ls', '--filter', `label=com.docker.compose.project=${project}`,
            '--format', '{{.Name}}\t{{.Label "com.docker.compose.volume"}}'], binding.checkoutRoot, env, input.timeoutMs, context.stackId)
        const listed = listing && authenticatedExecutionOutcome(await execute(listing), listing)
        if (!listed || listed.kind !== 'complete' || listed.execution.exitCode !== 0) return undefined
        const keys = new Set(binding.config.environment.resettable_volumes)
        const names = Buffer.from(listed.stdout).toString('utf8').split('\n').filter(Boolean)
            .map((line) => line.split('\t')).filter(([, key]) => key !== undefined && keys.has(key)).map(([name]) => name!)
        if (names.length === 0) return []
        const inspection = hostStep('seed:volume-created', docker.value, ['volume', 'inspect', '--format', '{{json .CreatedAt}}', ...names],
            binding.checkoutRoot, env, input.timeoutMs, context.stackId)
        const inspected = inspection && authenticatedExecutionOutcome(await execute(inspection), inspection)
        if (!inspected || inspected.kind !== 'complete' || inspected.execution.exitCode !== 0) return undefined
        // `{{json .CreatedAt}}` prints one quoted instant per volume; anything else is unreadable.
        const created = Buffer.from(inspected.stdout).toString('utf8').trim().split('\n')
            .map((line) => /^"[^"\\]+"$/.test(line) ? Date.parse(line.slice(1, -1)) : Number.NaN)
        return created.length === names.length && created.every(Number.isFinite) ? created : undefined
    }

    const seed: LifecycleCommandAdapterComposition['seed'] = async (context, up) => {
        const binding = bindings.get(context)
        const declared = binding?.config.environment.seed
        if (!input || !binding) return seedUnavailable(context, 'the lifecycle binding is unavailable')
        if (!declared) return { kind: 'none' as const }
        const [seededAt, created] = await Promise.all([readSeededAt(context.namespace, context.stackId),
            resettableVolumesCreatedAt(context, binding)])
        if (seededAt === undefined) return seedUnavailable(context, 'the record of the last seed is unreadable')
        if (created === undefined) return seedUnavailable(context, 'Docker did not report when the resettable volumes were created')
        if (!seedDue(seededAt, created)) return { kind: 'current' as const }
        const env = {
            ...withoutProfileVariables(Object.fromEntries(Object.entries(input.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))),
            ...leaseVariables(up),
            ...servedSiblingVariables(binding.config, binding.served),
        }
        const command = commandPathWithin(binding.checkoutRoot, declared.argv[0]!)
        if (command === undefined) return seedFailed(context, `environment.seed names ${declared.argv[0]}, which lies outside the cockpit directory`)
        const executable = await resolveExecutable(command, env)
        if (executable.state !== 'available') return seedFailed(context, `environment.seed names ${declared.argv[0]}, which could not be run: ${executable.reason}`)
        const step = hostStep('seed:run', executable.value, declared.argv.slice(1), binding.checkoutRoot, env,
            declared.timeout_seconds * 1_000, context.stackId)
        if (!step) return seedFailed(context, 'the seed command could not be planned within the execution bounds')
        const ran = authenticatedExecutionOutcome(await execute(step), step)
        if (!ran || ran.kind !== 'complete' || ran.execution.exitCode !== 0) {
            const status = !ran ? 'did not run' : ran.execution.signal ? `was stopped by ${ran.execution.signal}`
                : ran.kind === 'refusal' && ran.code !== ENVIRONMENT_CODES.EXECUTION_STEP_FAILED ? `did not complete (${ran.code})`
                    : `exited with status ${ran.execution.exitCode}`
            // The seed's own last words are usually the only statement of why it failed, such as a
            // database that never answered; without them the refusal said only that it failed.
            const stderr = ran ? failedStepStderr(ran.stderr) : undefined
            return seedFailed(context, `the seed command ${status}; its data may be partly applied, and it runs again on the next up`
                + (stderr === undefined ? '' : `. Its stderr ended: ${stderr}`))
        }
        const recorded = await recordSeeded({ namespace: context.namespace, stackId: context.stackId,
            holderId: context.holderId, seededAt: new Date().toISOString() })
        return recorded ? { kind: 'ran' as const }
            : seedUnavailable(context, 'the seed ran, and its success could not be recorded, so the next up runs it again')
    }

    const withRuntimeReadiness: LifecycleCommandAdapterComposition['withRuntimeReadiness'] = (context, use, ports, refuse, purpose) =>
        runtimeReadiness(context, use, ports, refuse, purpose)

    // `resolvedMounts` is set only on a teardown retry: stopping or removing a stack must not depend
    // on its mounts matching cockpit.toml, or a stack whose declaration drifted could never be retired.
    const runtimeReadiness = async <T>(
        context: LifecycleRunContext,
        use: (runtime: LifecycleRuntimeReadiness) => Promise<T>,
        ports: PortLeaseProjection | undefined,
        refuse: ReadinessRefusal<T> | undefined,
        purpose: RuntimeReadinessPurpose | undefined,
        resolvedMounts?: readonly string[],
        // Set only on a teardown retry, for the same reason: a recorded profile the Compose files no
        // longer declare must not keep down and sleep from retiring the stack.
        droppedProfiles: readonly string[] = [],
    ): Promise<T | undefined> => {
        const binding = bindings.get(context)
        if (!input || !binding) return undefined
        const currentBinding = binding
        // The machine floor bounds cold start and host capacity; without it there is nothing to hold
        // the runtime to, so say which table is missing instead of a generic evidence refusal.
        const machine = currentBinding.config.environment.machine
        if (!machine) {
            return refuse?.(ownerDiagnostics(ENVIRONMENT_CODES.CONFIG_SCHEMA_INVALID,
                'cockpit.toml declares no [environment.machine] table; runtime commands need its runtime_memory_mb, runtime_cpus, free_disk_mb and cold_start_seconds',
                'environment.machine'))
        }
        // Teardown must reach a stack whatever it mounts; anything else would mount a directory that is gone.
        if (purpose !== 'teardown') {
            const gone = await missingServedCheckout(currentBinding.served)
            if (gone) return refuse?.([gone])
        }
        const env = dockerClientEnvironment(input.env)
        const docker = await resolveDockerExecutable(input.env)
        if (docker.state !== 'available') return refuse?.(runtimeUnavailable(docker.reason, context.stackId))
        // Docker answering with a Compose at or above the floor is all a runtime has to show.
        const observed = await observeDockerRuntime({
            executable: docker.value,
            cwd: binding.checkoutRoot,
            env,
            timeoutMs: input.timeoutMs,
        }, execute)
        if (observed.kind !== 'complete') return refuse?.(ownerDiagnostics(observed.code, observed.reason, context.stackId, 'fix' in observed ? observed.fix : undefined))
        let artifacts: readonly ComposeArtifact[] | undefined
        let inputs: Readonly<Record<string, string>> = { [basename(context.source.path)]: context.runtimeSha256 }
        // A running stack keeps the profiles it started with, so every later command, down
        // included, sees the services they enable; the run adds the declared default set and any
        // profiles `up --profile` requested.
        const recorded = await readState(context.namespace.paths.lifecycle(context.stackId))
        if (recorded.kind !== 'complete' && recorded.kind !== 'missing') return refuse?.(ownerDiagnostics(recorded.code, recorded.message, recorded.target))
        const recordedValue = recorded.kind === 'complete' ? decodeLifecycleRecord(recorded.value, context)?.value : undefined
        if (recorded.kind === 'complete' && !recordedValue) return refuse?.(ownerDiagnostics(ENVIRONMENT_CODES.STATE_RECORD_MALFORMED,
            'lifecycle progress record is malformed', context.namespace.paths.lifecycle(context.stackId).path))
        const recordedProfiles = recordedValue?.activeProfiles ?? []
        const activeProfiles = [...new Set([...currentBinding.config.environment.profiles,
            ...purpose === 'recorded' ? [] : input.activeProfiles ?? [], ...recordedProfiles])].filter((profile) => !droppedProfiles.includes(profile)).sort()
        let expectedMountSources: readonly string[]
        const declared = await readComposeArtifacts(currentBinding.checkoutRoot, currentBinding.config.environment.compose_files)
        if (!declared) return undefined
        // The cockpit's own Compose files carry no ownership labels; the override `sync`
        // publishes adds them, and it is admitted only while it equals a fresh render.
        const ownership = renderComposeOwnership({
            sources: declared.map(({ reference, source }) => ({ reference, source })),
            stackId: context.stackId, cockpitId: context.cockpitId, configSha256: context.runtimeSha256,
            resettableVolumes: currentBinding.config.environment.resettable_volumes,
        })
        if (ownership.kind !== 'complete') return refuse?.(ownerDiagnostics(ENVIRONMENT_CODES.GENERATED_ENVIRONMENT_UNAVAILABLE,
            `the ownership override cannot be rendered from environment.compose_files: ${ownership.reason}`, ownership.target))
        const override = await readComposeArtifact(currentBinding.checkoutRoot, COMPOSE_OWNERSHIP_FILE,
            createHash('sha256').update(ownership.bytes).digest('hex'))
        if (!override) return refuse?.(ownerDiagnostics(ENVIRONMENT_CODES.GENERATED_ENVIRONMENT_UNAVAILABLE,
            `${COMPOSE_OWNERSHIP_FILE} is missing or does not match the current Compose files and cockpit.toml; run ${cockpitCommand('sync')}`,
            COMPOSE_OWNERSHIP_FILE))
        const envFiles: ComposeEnvFile[] = []
        // Compose takes a name from the last file that sets it.
        const unfilled = new Map<string, Parameters<typeof envFileUnavailable>[0]>()
        for (const entry of currentBinding.config.environment.env_files ?? []) {
            const reference = stackEnvFilePath(entry)
            const file = await readComposeEnvFile(currentBinding.checkoutRoot, reference)
            if (file.kind === 'complete') {
                envFiles.push(file.file)
                file.file.names.forEach((name) => unfilled.delete(name))
                file.unfilled.forEach((name) => unfilled.set(name, entry))
                inputs = { ...inputs, [reference]: file.file.sha256 }
            } else if (purpose !== 'teardown') return refuse?.([envFileUnavailable(entry, file.reason)])
        }
        const needed = purpose === 'teardown' ? [] : startedServiceVariables(declared.map(({ source }) => source), activeProfiles, [...unfilled.keys()])
        if (needed.length > 0) return refuse?.([...new Set(needed.map((name) => unfilled.get(name)!))].map((entry) => envFileUnavailable(entry,
            `a person still has to replace {fill} in it, for ${needed.filter((name) => unfilled.get(name) === entry).join(', ')}`)))
        artifacts = [...declared, override]
        inputs = { ...inputs, ...Object.fromEntries(declared.map(({ reference, sha256 }) => [reference, sha256])),
            ...(activeProfiles.length === 0 ? {} : {
                [ACTIVE_PROFILES_INPUT]: createHash('sha256').update(activeProfiles.join('\n')).digest('hex') }) }
        expectedMountSources = [...new Set([
            ...mounted(currentBinding.config, activeProfiles)
                .map((sibling) => servedPath(currentBinding.served, sibling.slug)),
            ...currentBinding.config.environment.generated_host_paths
                .map((path) => resolve(currentBinding.checkoutRoot, path)),
        ])].sort()
        if (!artifacts || artifacts.length === 0) return undefined
        if (resolvedMounts) expectedMountSources = resolvedMounts
        const siblingDirectories = servedSiblingVariables(currentBinding.config, currentBinding.served)
        const fromEnvFiles = envFiles.flatMap(({ names }) => names).filter((name) => !Object.hasOwn(siblingDirectories, name))
        const bindSource = bindSourceName([...new Set(declared.flatMap(({ source }) => mountVariables(source, fromEnvFiles)))].sort())
        const own = { root: currentBinding.checkoutRoot,
            paths: (currentBinding.config.environment.mounted_paths ?? []).map((path) => resolve(currentBinding.checkoutRoot, path)) }
        const optional = currentBinding.config.sibling.filter(({ mount }) => mount === 'optional').map(({ slug }) => servedPath(currentBinding.served, slug))
        const permittedMountSources = [...new Set([...own.paths, ...optional])]
        const batchId = randomBytes(32).toString('hex')
        const runtime = createRuntimeAdapter({
            runtime: observed.runtime,
            composeVersion: observed.composeVersion,
            executable: docker.value,
            operation: 'validate',
            cwd: currentBinding.checkoutRoot,
            composeFiles: artifacts,
            projectName: composeProjectName({ cockpitName: currentBinding.config.cockpit.name, stackId: context.stackId }),
            env,
            ports: ports ? Object.values(ports.lease.ports) : [],
            labels: { stackId: context.stackId, cockpitId: context.cockpitId, configSha256: context.runtimeSha256, batchId },
            timeoutMs: input.timeoutMs,
            stackId: context.stackId,
            coldStartLimitMillis: machine.cold_start_seconds * 1_000,
            expectedMountSources,
            activeProfiles,
        // The stack reads its host ports from the [ports.bases] variables and its sibling checkouts
        // from the [[sibling]] var variables, so both reach Compose as those variables instead of the
        // `${VAR:-default}` fallback.
        }, { ownComposeFiles: true as const, cockpitId: context.cockpitId, stackId: context.stackId,
            ...(ports ? { portLeaseProjection: ports } : {}), siblingDirectories,
            ...(envFiles.length > 0 ? { envFiles } : {}), ...(permittedMountSources.length > 0 ? { permittedMountSources } : {}), ...(purpose === 'teardown' ? { teardown: true as const } : {}) })
        if (runtime.kind !== 'preview') return runtime.kind === 'refusal' ? refuse?.(runtime.diagnostics) : undefined
        const startedAt = new Date().toISOString()
        const topology = await observeRuntimeTopology({
            runtimePlan: runtime.plan,
            stackId: context.stackId,
            configSha256: context.runtimeSha256,
            batchId,
            observationWindow: {
                startedAt,
                expiresAt: new Date(Date.parse(startedAt) + machine.cold_start_seconds * 1_000 + OBSERVATION_WINDOW_HEADROOM_MS).toISOString(),
            },
            execute,
        })
        if (topology.kind !== 'complete') {
            if (topology.undefinedProfiles && purpose === 'teardown') {
                return runtimeReadiness(context, use, ports, refuse, purpose, resolvedMounts, [...droppedProfiles, ...topology.undefinedProfiles])
            }
            if (topology.undefinedProfiles) return refuse?.(undefinedProfileDiagnostics(topology.undefinedProfiles,
                currentBinding.config, input.activeProfiles ?? [], context.source.path))
            if (topology.unreadable) return refuse?.(ownerDiagnostics(ENVIRONMENT_CODES.CONFIG_SCHEMA_INVALID, topology.unreadable, 'environment.compose_files'))
            const mismatch = topology.mounts
            if (!mismatch) return undefined
            if (purpose === 'teardown' && !resolvedMounts) {
                const resolved = [...expectedMountSources.filter((source) => !mismatch.missing.includes(source)), ...mismatch.unexpected].sort()
                return runtimeReadiness(context, use, ports, refuse, purpose, resolved, droppedProfiles)
            }
            return refuse?.(mountMismatchDiagnostics(mismatch, currentBinding.config, currentBinding.served, bindSource))
        }
        if (purpose !== 'teardown') {
            const redirected = await redirectedBindSources(
                topology.topology.services.flatMap(({ bindMountSources }) => bindMountSources), bindBounds([...expectedMountSources, ...optional], own))
            if (redirected.length > 0) return refuse?.(redirectedMountDiagnostics(redirected, currentBinding.config, currentBinding.served, bindSource))
        }
        const disk = await resolveDiskCapacityExecutable()
        if (disk.state !== 'available') return undefined
        const floor = await measureMachineFloor({
            runtimePlan: runtime.plan,
            diskExecutable: disk.value,
            timeoutMs: input.timeoutMs,
            authority: currentBinding.machineFloorAuthority!,
        }, execute)
        if (floor.kind !== 'complete') return undefined
        const hostObservations = observeHostCapacity({ evidence: floor.evidence })
        const lifecycle = projectRuntimeLifecycle(topology.topology)
        if (!lifecycle) return undefined
        const readiness = {
            topology: topology.topology,
            lifecycle,
            hostObservations,
            runtimeObservations: [...topology.observations],
            inputs,
            activeProfiles,
            ...purpose === 'teardown' ? {} : { missingBindSources: await missingBindSources(topology.topology.services, bindSource) },
        }
        return use(readiness)
    }

    const withMachineFloorReadiness: LifecycleCommandAdapterComposition['withMachineFloorReadiness'] = async (context, use, refuse) => {
        const binding = bindings.get(context)
        if (!input || !binding?.machineFloorAuthority || !binding.config.environment.machine) return undefined
        const env = dockerClientEnvironment(input.env)
        const [docker, disk] = await Promise.all([
            resolveDockerExecutable(input.env),
            resolveDiskCapacityExecutable(),
        ])
        if (docker.state !== 'available') return refuse?.(runtimeUnavailable(docker.reason, context.stackId))
        if (disk.state !== 'available') return refuse?.(runtimeUnavailable(disk.reason, context.stackId))
        const machine = await measureMachineFloor({
            runtimeExecutable: docker.value,
            diskExecutable: disk.value,
            cwd: binding.checkoutRoot,
            env,
            timeoutMs: input.timeoutMs,
            authority: binding.machineFloorAuthority,
        }, execute)
        if (machine.kind === 'refusal') return refuse?.(machine.diagnostics)
        return machine.kind === 'complete' ? use(observeHostCapacity({ evidence: machine.evidence })) : undefined
    }

    const withLifecycleStage: LifecycleCommandAdapterComposition['withLifecycleStage'] = async (context, use, refuse) => {
        if (!bindings.has(context)) return undefined
        const observedAt = new Date().toISOString()
        const resolved = await resolveLifecycleStage({ namespace: context.namespace, stackId: context.stackId, observedAt })
        if (resolved.kind !== 'complete') return refuse?.(resolved.diagnostics)
        const projection = projectLifecycleStage({
            authority: resolved.authority,
            stackId: context.stackId,
            cockpitId: context.cockpitId,
            earliest: Date.parse(resolved.authority.observedAt),
            latest: Date.parse(resolved.authority.validThrough),
            evaluatedAt: Date.now(),
        })
        return projection ? use(projection) : undefined
    }

    const withAcquiredPorts: LifecycleCommandAdapterComposition['withAcquiredPorts'] = async (context, use, refuse) => {
        if (!bindings.has(context)) return undefined
        const holderProcess = input?.holderProcess
        const acquire = async () => {
            // An up starts a service only after replacing the record down left, so a stack whose record
            // still says down completed runs nothing its dead holders started.
            const recorded = await readState(context.namespace.paths.lifecycle(context.stackId))
            const progress = recorded.kind === 'complete' ? decodeLifecycleRecord(recorded.value, context)?.value : undefined
            const reaped = await releaseDeadSessionHolders({
                namespace: context.namespace, stackId: context.stackId,
                removed: progress?.teardownComplete === true,
                successor: { holderId: context.holderId, checkoutId: context.checkoutId, ...holderProcess },
                now: new Date().toISOString(), observe: (pid) => observeProcessStart(pid, processHost(execute)),
            })
            if (reaped.kind === 'refusal') return reaped
            const now = new Date().toISOString()
            const listenerTimeoutMs = Math.min(input?.timeoutMs ?? 1, 30_000)
            return acquirePortProjection({
                namespace: context.namespace,
                stackId: context.stackId,
                holderId: context.holderId,
                checkoutId: context.checkoutId,
                config: context.ports,
                now,
                listenerTimeoutMs,
                listenerEvidence: await listenerEvidence(context, now, listenerTimeoutMs),
                // Services were started and never stopped (sleep clears them, down marks the teardown),
                // so the containers may still run on the recorded family with no session holding them.
                adoptUnheld: async () => {
                    const now = await readState(context.namespace.paths.lifecycle(context.stackId))
                    const value = now.kind === 'complete' ? decodeLifecycleRecord(now.value, context)?.value : undefined
                    return value !== undefined && value.teardownComplete !== true && value.completedServices.length > 0
                },
                ...(holderProcess === undefined ? {} : { holderProcess }),
            })
        }
        let acquired = await acquire()
        // A sleep, down or reset of this stack refuses the lease while it runs. It ends soon, and the
        // stack it leaves is joined or started as any other, so up waits for it.
        if (acquired.kind === 'refusal' && acquired.diagnostics.some(({ code }) => code === ENVIRONMENT_CODES.STATE_LOCKED)
            && await waitForStackTeardown(context.namespace, context.stackId, context.holderId)) acquired = await acquire()
        if (acquired.kind === 'refusal') return refuse?.(acquired.diagnostics)
        if (acquired.kind !== 'complete') return undefined
        let retainOnFailure = false
        const compensationFailure = (error: unknown, cleanup: unknown) => {
            return new RefusalError(
                `downstream port preparation failed: ${errorCause(error)}; acquired-holder compensation failed: ${errorCause(cleanup)}`,
                { cause: new AggregateError([error, cleanup]) },
            )
        }
        try {
            return await use({
                leaseResult: acquired.leaseResult,
                projection: acquired.projection,
                retainOnFailure: () => { retainOnFailure = true },
            })
        } catch (error) {
            if (!retainOnFailure && acquired.leaseResult.kind === 'complete' && acquired.leaseResult.change === 'acquired') {
                let compensated: Awaited<ReturnType<typeof compensateAcquiredPortHolder>>
                try {
                    compensated = await compensateAcquiredPortHolder({ namespace: context.namespace,
                        leaseResult: acquired.leaseResult, now: new Date().toISOString() })
                } catch (cleanup) {
                    throw compensationFailure(error, cleanup)
                }
                if (compensated.kind !== 'complete') {
                    const cleanup = new RefusalError(compensated.diagnostics
                        .map(({ code, message, target }) => `${code}: ${message}${target ? ` (${target})` : ''}`).join('; '))
                    throw compensationFailure(error, cleanup)
                }
            }
            throw error
        }
    }

    const recordInputs: LifecycleCommandAdapterComposition['recordStackInputs'] = async (context, change) => {
        const binding = bindings.get(context)
        return binding ? recordStackInputs(binding.checkoutRoot, binding.config, binding.served, { keepExisting: change !== 'started' }) : []
    }

    return { load, execute, seed, recordStackInputs: recordInputs, withRuntimeReadiness, withMachineFloorReadiness, withLifecycleStage, withAcquiredPorts }
}
