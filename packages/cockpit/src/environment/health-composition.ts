import { lstat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { loadCockpitConfig } from '../config/load.js'
import { evaluatorSearchDirectories, evaluatorUnavailable, findEvaluators } from '../grading/evaluate.js'
import { GRADING } from '../schema.js'
import { createWorkStore } from '../work-orders/store.js'
import { cockpitCommand } from '../fix-catalogue.js'
import type { ExecuteProbeOutcome } from '../environment-exec/execute.js'
import { type DoctorCommandAdapters, type WorkGradingInspection } from './application/doctor.js'
import { ObservationProducerRefusal, type HealthObservationProducers, type LoadedCockpitConfigResult, type PreflightCommandAdapters } from './application/health.js'
import { decodeLifecycleRecord, revalidateService } from './application/lifecycle.js'
import { type RuntimeReadiness } from './application/lifecycle-context.js'
import { decodeCoordinationRecord, isProcessGone, listenerHost, observeClaimState, observeProcessStart, processHost, readRootPortInventory } from './claims.js'
import { inspectCodexHookTrust } from './codex-hook-trust.js'
import { observeEnvSchemas } from './env-schema-observation.js'
import {
    hasErrorCode,
    RefusalError,
    ENVIRONMENT_CODES,
    errorCause,
    type EnvironmentDiagnostic,
    type ExecutionStep,
} from './contract.js'
import { declaresNothingToRun, runtimeNotDeclared } from './declaration.js'
import { observationEnvironment, resolveDockerExecutable, resolveGitExecutable } from './executable.js'
import { inspectMachineStacksForDoctor, type OwnCheckout } from './stack-inventory.js'
import { createGitObservationStep, observeGit, observeRunningCheckout } from './git-observation.js'
import { inspectProjectReadiness } from './readiness-composition.js'
import { stackId } from './identity.js'
import { createLifecycleCommandAdapters } from './lifecycle-composition.js'
import { observeStateSeed, resolveLifecycleStage } from './lifecycle-stage.js'
import { refreshObservationPostures, resolveObservationPostures, type PreflightContext } from './observations.js'
import {
    deriveEntrypoints,
    observeRetainedPortFamily,
    projectRetainedPortFamilyResult,
    revalidatePortLeaseProjection,
} from './ports.js'
import { generatedApplicationProjection } from './generated-application/authorities.js'
import { checkGeneratedEnvironment, prepareGeneratedEnvironmentCurrentness } from './generated-application/check.js'
import { observeGeneratedApplicationSurfaces } from './generated-application/surface-observation.js'
import { syncGeneratedEnvironment } from './generated-application/sync.js'
import {
    observeDockerRuntime,
    observeRuntimeMountMaterialization,
    observeRuntimeServiceStates,
    observeRuntimePortFamily,
    type RuntimeServiceEvidence,
} from './runtime.js'
import {
    consumeSetupCheckoutProjection,
    observeSetupCheckout,
    withSetupCheckoutProjection,
    type ConsumedSetupCheckoutObservation,
} from './setup-observation.js'
import { observeConfiguration, readState, selectStateRoot, type StateNamespace } from './state.js'
import { observeTemplateHealth } from './templates.js'
import { inspectServedSiblings } from './application/siblings.js'
import { loadServedSiblings, servedPath } from './sibling-checkouts.js'
import { observeServedCheckouts } from './sibling-observation.js'

interface HealthCommandCompositionInput {
    readonly configPath: string
    readonly env: Readonly<Record<string, string | undefined>>
    readonly timeoutMs: number
}

type HealthCommandAdapterComposition = PreflightCommandAdapters & DoctorCommandAdapters

interface CapturedInput {
    readonly configPath: string
    readonly env: Readonly<Record<string, string | undefined>>
    readonly timeoutMs: number
}

function captureInput(value: HealthCommandCompositionInput): CapturedInput | undefined {
    try {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
        const descriptors = Object.getOwnPropertyDescriptors(value)
        const keys = ['configPath', 'env', 'timeoutMs']
        if (Reflect.ownKeys(descriptors).length !== keys.length
            || keys.some((key) => !descriptors[key] || !('value' in descriptors[key]!))) return undefined
        const configPath = descriptors.configPath!.value
        const rawEnvironment = descriptors.env!.value
        const timeoutMs = descriptors.timeoutMs!.value
        if (typeof configPath !== 'string' || configPath.length === 0 || configPath.includes('\0')
            || typeof timeoutMs !== 'number' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000
            || !rawEnvironment || typeof rawEnvironment !== 'object' || Array.isArray(rawEnvironment)) return undefined
        const env: Record<string, string | undefined> = {}
        for (const [name, entry] of Object.entries(rawEnvironment as Record<string, unknown>)) {
            if (name.length === 0 || name.includes('\0') || name.includes('=')
                || entry !== undefined && (typeof entry !== 'string' || entry.includes('\0'))) return undefined
            env[name] = entry
        }
        return { configPath: resolve(configPath), env, timeoutMs }
    } catch {
        // A throwing accessor or proxy trap makes the input malformed, which the caller refuses.
        return undefined
    }
}

function gitObservationEnvironment(env: Readonly<Record<string, string | undefined>>): Readonly<Record<string, string>> {
    return Object.fromEntries(Object.entries(env)
        .filter((entry): entry is [string, string] =>
            (entry[0] === 'LANG' || entry[0] === 'LC_ALL' || entry[0] === 'TZ') && typeof entry[1] === 'string'))
}

function checkoutObservationEnvironment(env: Readonly<Record<string, string | undefined>>): Readonly<Record<string, string>> {
    return Object.fromEntries(Object.entries(env)
        .filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
}

function commandConfigPath(value: unknown): string | undefined {
    try {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
        const descriptors = Object.getOwnPropertyDescriptors(value)
        const descriptor = descriptors.configPath
        return Reflect.ownKeys(descriptors).length === 1 && descriptor && 'value' in descriptor
            && typeof descriptor.value === 'string'
            ? descriptor.value
            : undefined
    } catch {
        // A throwing accessor or proxy trap makes the command malformed, which the caller refuses.
        return undefined
    }
}

// `sleep` releases the last holder and stops the services, so every runtime probe after it fails;
// reporting that as missing observation evidence hid the one command that brings the stack back.
async function sleepingStack(
    namespace: Extract<Awaited<ReturnType<typeof selectStateRoot>>, { readonly kind: 'complete' }>['value'],
    stack: ReturnType<typeof stackId>,
    configPath: string,
): Promise<EnvironmentDiagnostic | undefined> {
    const stored = await readState(namespace.paths.coordination(stack))
    if (stored.kind !== 'complete') return undefined
    const coordination = decodeCoordinationRecord(stored.value, stack)
    if (!coordination || coordination.holders.length > 0) return undefined
    return asleep(stack, configPath, 'no session holds it and its services are stopped')
}

function asleep(stack: ReturnType<typeof stackId>, configPath: string, why: string): EnvironmentDiagnostic {
    return {
        severity: 'error' as const, code: ENVIRONMENT_CODES.STACK_NOT_RUNNING, target: stack,
        message: `the stack is asleep: ${why}, so there is nothing running to check; run up to start it, then rerun this command`,
        fix: cockpitCommand('up', { config: configPath }),
    }
}

// A session killed before its closing sleep, or one whose up refused, leaves its hold behind. A hold
// counts as ended only once its process is confirmed gone: one without a process, or whose process
// cannot be read (a sandbox can refuse ps), may still be running.
async function heldOnlyByEndedSessions(
    namespace: Extract<Awaited<ReturnType<typeof selectStateRoot>>, { readonly kind: 'complete' }>['value'],
    stack: ReturnType<typeof stackId>,
    execute: (step: ExecutionStep) => Promise<ExecuteProbeOutcome>,
): Promise<boolean> {
    const stored = await readState(namespace.paths.coordination(stack))
    const coordination = stored.kind === 'complete' ? decodeCoordinationRecord(stored.value, stack) : undefined
    if (!coordination || coordination.holders.length === 0) return false
    for (const { pid, processStart } of coordination.holders) {
        if (pid === undefined || !isProcessGone(processStart, await observeProcessStart(pid, processHost(execute)))) return false
    }
    return true
}

// A session killed during a cold start, as an agent tool does to a server it gave up waiting for,
// leaves its hold and a stack only partly started. Read as running, every check reported missing
// evidence, and the missing runtime row read as an unusable Docker. One none of whose services runs
// is asleep. Deciding that only after the running-stack reads failed left about a dozen checks
// reported as missing evidence, the machine floors and the agent surfaces among them, though none
// of them needs a running stack. Services Docker still lists are returned as 'present', so a stack
// whose reads then fail is not called asleep.
async function endedSessionsStack(
    namespace: Extract<Awaited<ReturnType<typeof selectStateRoot>>, { readonly kind: 'complete' }>['value'],
    stack: ReturnType<typeof stackId>,
    input: Readonly<{ configPath: string; env: Readonly<Record<string, string | undefined>>; timeoutMs: number }>,
    execute: (step: ExecutionStep) => Promise<ExecuteProbeOutcome>,
): Promise<EnvironmentDiagnostic | 'present' | undefined> {
    if (!await heldOnlyByEndedSessions(namespace, stack, execute)) return undefined
    const adapters = createLifecycleCommandAdapters({ ...input, sessionId: 'cockpit-health-read-only' }, execute)
    const loaded = await adapters.load({ configPath: input.configPath })
    if (loaded.kind !== 'complete' || loaded.result.stackId !== stack) return undefined
    const stored = await readState(namespace.paths.lifecycle(stack))
    const progress = stored.kind === 'complete' ? decodeLifecycleRecord(stored.value, loaded.result)?.value : undefined
    if (!progress || progress.teardownComplete) return undefined
    const started = new Set(progress.completedServices.map(({ service }) => service))
    const states = await adapters.withRuntimeReadiness(loaded.result, async (runtime) => {
        let unanswered = false
        const observed = await observeRuntimeServiceStates({ topology: runtime.topology, execute: async (step) => {
            const outcome = await execute(step)
            unanswered ||= outcome.kind !== 'complete'
            return outcome
        } })
        return { observed, unanswered, complete: runtime.topology.services.every(({ id }) => started.has(id)) }
    })
    // Docker that could not be asked what runs leaves containers that may still run, so the stack is
    // not called asleep.
    if (states?.observed.kind === 'unavailable' && states.unanswered) {
        return runtimeUnavailable(`Docker could not list this stack's services, so whether any of them runs is unknown (${states.observed.reason})`, stack)
    }
    // Docker answered with something else, so the reads of a running stack get their chance.
    if (!states || states.observed.kind !== 'complete') return undefined
    const running = states.observed.services.filter(({ state }) => state === 'running').length
    // A restarting or paused container is still there, so only a stack with none left is asleep.
    const present = states.observed.services.filter(({ state }) => !['absent', 'created', 'exited', 'dead'].includes(state)).length
    if (present === 0) return asleep(stack, input.configPath, 'every session that held it has ended and none of its services is running')
    // A finished start whose sessions ended still runs; it is observed like any running stack.
    if (states.complete || running === 0) return 'present'
    return {
        severity: 'error' as const, code: ENVIRONMENT_CODES.STACK_NOT_RUNNING, target: stack,
        message: `the session that was starting this stack ended before it finished (${running} of ${states.observed.services.length} services running), so the stack is only partly running; run up to finish starting it, or down to remove it`,
        fix: cockpitCommand('up', { config: input.configPath }),
    }
}

// Before the first `up` doctor still measures the machine, so a missing runtime is named there
// rather than first at bring-up.
function runtimeUnavailable(reason: string, target: string, fix = 'install or start Docker so that docker info succeeds, then rerun this command'): EnvironmentDiagnostic {
    return {
        severity: 'error' as const,
        code: ENVIRONMENT_CODES.RUNTIME_UNAVAILABLE,
        message: `the container runtime that runs this stack is not usable on this machine: ${reason}`,
        target,
        fix,
    }
}

// Why Docker cannot be used here, if it cannot; `installed` is false when no docker is on PATH at all.
async function dockerProblem(
    input: Readonly<{ env: Readonly<Record<string, string | undefined>>; cwd: string; timeoutMs: number; stack: ReturnType<typeof stackId> }>,
    execute: (step: ExecutionStep) => Promise<ExecuteProbeOutcome>,
): Promise<Readonly<{ diagnostic: EnvironmentDiagnostic; installed: boolean }> | undefined> {
    const docker = await resolveDockerExecutable(input.env)
    if (docker.state !== 'available') return { diagnostic: runtimeUnavailable(docker.reason, input.stack), installed: false }
    const observed = await observeDockerRuntime({
        executable: docker.value,
        cwd: input.cwd,
        env: Object.fromEntries(Object.entries(input.env).filter((entry): entry is [string, string] =>
            ['PATH', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH'].includes(entry[0])
            && typeof entry[1] === 'string',
        )),
        timeoutMs: input.timeoutMs,
    }, execute)
    return observed.kind === 'complete' ? undefined
        : { diagnostic: runtimeUnavailable(observed.reason, input.stack, observed.fix), installed: true }
}

function probeTimedOut(step: ExecutionStep): EnvironmentDiagnostic {
    return {
        severity: 'warning' as const,
        code: ENVIRONMENT_CODES.EXECUTION_TIMEOUT,
        message: `the ${step.id} probe timed out after ${Math.ceil(step.timeoutMs / 1000)} s, so the checks it answers were not observed`,
        target: step.id,
        fix: 'the machine may be too busy for its probes to finish in time; rerun this command once the load drops',
    }
}

// The running stack's lifecycle, lease and runtime, read before any check is committed to it.
async function readRunningStack(input: {
    readonly config: Awaited<ReturnType<typeof loadCockpitConfig>> & { readonly kind: 'complete' }
    readonly stack: ReturnType<typeof stackId>
    readonly env: Readonly<Record<string, string | undefined>>
    readonly timeoutMs: number
    readonly execute: (step: ExecutionStep) => Promise<ExecuteProbeOutcome>
    readonly refuse?: (diagnostics: readonly EnvironmentDiagnostic[]) => undefined
}) {
    const adapters = createLifecycleCommandAdapters({
        configPath: input.config.result.source.path,
        env: input.env,
        sessionId: 'cockpit-health-read-only',
        timeoutMs: input.timeoutMs,
    }, input.execute)
    const loaded = await adapters.load({ configPath: input.config.result.source.path })
    if (loaded.kind === 'refusal') return input.refuse?.(loaded.diagnostics)
    if (loaded.kind !== 'complete' || loaded.result.stackId !== input.stack) return undefined
    const stored = await readState(loaded.result.namespace.paths.lifecycle(loaded.result.stackId))
    if (stored.kind !== 'complete') return undefined
    const lifecycle = decodeLifecycleRecord(stored.value, loaded.result)
    if (!lifecycle) return undefined
    const retained = await observeRetainedPortFamily({
        namespace: loaded.result.namespace,
        stackId: loaded.result.stackId,
        holderId: lifecycle.value.holderId,
        checkoutId: loaded.result.checkoutId,
        config: loaded.result.ports,
    })
    if (retained.kind !== 'complete') return undefined
    const entrypoints = deriveEntrypoints({ lease: retained.lease, declarations: loaded.result.entrypointDerivatives })
    if (entrypoints.kind !== 'complete') return undefined
    const ports = await projectRetainedPortFamilyResult({ retainedResult: retained, entrypointResult: entrypoints })
    if (!ports) return undefined
    const readiness = await adapters.withRuntimeReadiness<RuntimeReadiness | undefined>(loaded.result, async (value) => value, ports,
        (diagnostics) => input.refuse?.(diagnostics))
    return readiness ? { adapters, context: loaded.result, readiness, lifecycle, ports,
        lifecycleSnapshot: JSON.stringify(stored.value) } : undefined
}

type RunningStack = NonNullable<Awaited<ReturnType<typeof readRunningStack>>>

// A stack that could not be read was taken as running, so every check was committed to it and
// each one that needs no stack (the Git working tree, the machine floors, the agent surfaces)
// failed as missing evidence beside the one stack finding. Whatever kept it from being read, it is
// now the one finding and those checks run.
async function unreadStack(
    namespace: Extract<Awaited<ReturnType<typeof selectStateRoot>>, { readonly kind: 'complete' }>['value'],
    input: Readonly<{ stack: ReturnType<typeof stackId>; configPath: string; servicesPresent: boolean
        docker: Awaited<ReturnType<typeof dockerProblem>> }>,
    execute: (step: ExecutionStep) => Promise<ExecuteProbeOutcome>,
): Promise<EnvironmentDiagnostic> {
    const { stack, configPath } = input
    if (input.docker) return input.docker.diagnostic
    if (!await heldOnlyByEndedSessions(namespace, stack, execute)) return {
        severity: 'error', code: ENVIRONMENT_CODES.STACK_NOT_RUNNING, target: stack,
        message: 'a session holds this stack, but its running services could not be read, so the checks that need a running stack were not run; run up to resume it, or down to release it if the session that holds it has ended',
        fix: cockpitCommand('up', { config: configPath }),
    }
    if (!input.servicesPresent) return asleep(stack, configPath, 'every session that held it has ended and none of its services could be read')
    return {
        severity: 'error' as const, code: ENVIRONMENT_CODES.STACK_NOT_RUNNING, target: stack,
        message: 'every session that held this stack has ended, and Docker still lists its services, but they could not be read as this stack, so the checks that need a running stack were not run; run up to take the stack over, or down to remove it',
        fix: cockpitCommand('up', { config: configPath }),
    }
}

function once<T>(start: () => Promise<T>): () => Promise<T> {
    let started: Promise<T> | undefined
    return () => started ??= start()
}

function producers(input: {
    readonly checkout: ConsumedSetupCheckoutObservation
    readonly config: Awaited<ReturnType<typeof loadCockpitConfig>> & { readonly kind: 'complete' }
    readonly namespace: Extract<Awaited<ReturnType<typeof selectStateRoot>>, { readonly kind: 'complete' }>['value']
    readonly stack: ReturnType<typeof stackId>
    readonly git: Extract<Awaited<ReturnType<typeof resolveGitExecutable>>, { readonly state: 'available' }>['value']
    readonly env: Readonly<Record<string, string | undefined>>
    readonly timeoutMs: number
    readonly execute: (step: ExecutionStep) => Promise<ExecuteProbeOutcome>
    // The stack as read before the checks were committed to it; undefined when it could not be read.
    readonly running: RunningStack | undefined
    // No stack runs (never brought up, asleep, unreadable, or no runtime declared): every row that needs
    // none is still observed, from the declaration and the machine, and the rest are left to the evaluation.
    readonly stopped: boolean
    // Why Docker is not usable, read once before the checks start, when no running stack is read.
    readonly runtimeProblem: Awaited<ReturnType<typeof dockerProblem>>
    // Refusals met on the way that explain missing evidence (no container runtime, for one).
    readonly notice: (diagnostics: readonly EnvironmentDiagnostic[]) => void
}): Readonly<{ observations: HealthObservationProducers; revalidate: () => Promise<boolean> }> {
    const { execute } = input
    const observedAt = () => new Date().toISOString()
    const siblingRoot = resolve(dirname(input.config.result.source.path), input.config.result.config.cockpit.siblings_root)
    const declaresStack = input.config.result.config.environment.compose_files.length > 0
    const runningStack = declaresStack && !input.stopped
    // Only doctor reaches here for a cockpit that declares nothing to run; a mounted sibling there
    // gives Docker nothing to do, so a missing runtime must not be reported as a gap.
    const configuredRuntime = !declaresNothingToRun(input.config.result.config.environment)
    // Before the first `up` there are no runtime rows to observe, but an unusable Docker or a Compose
    // below the floor is still named here rather than first at bring-up.
    if (configuredRuntime && !runningStack && input.runtimeProblem && (input.runtimeProblem.installed || input.stopped)) {
        input.notice([input.runtimeProblem.diagnostic])
    }
    const runtimeSession = runningStack ? Promise.resolve(input.running) : undefined
    const stableSession = async () => {
        const session = await runtimeSession
        if (!session) return undefined
        const [configuration, stored, leaseCurrent] = await Promise.all([
            loadCockpitConfig(input.config.result.source.path),
            readState(session.context.namespace.paths.lifecycle(session.context.stackId)),
            revalidatePortLeaseProjection({ projection: session.ports, namespace: session.context.namespace }),
        ])
        return configuration.kind === 'complete' && configuration.result.source.sha256 === input.config.result.source.sha256
            && stored.kind === 'complete' && JSON.stringify(stored.value) === session.lifecycleSnapshot && leaseCurrent
            ? session : undefined
    }
    // What stood in the way when the generated publication could not be checked: check's own errors.
    // Their codes belong to check's owners (GENERATED_*, COMPOSE_*), which the environment registry does not list.
    let checkRefusal: readonly EnvironmentDiagnostic[] = []
    // Started by the first producer that needs it: a command that returns before any producer runs
    // otherwise left a check reading the checkout after its result was out.
    const checkedApplication = once(async () => {
        const session = await runtimeSession
        if (runningStack && !session) return undefined
        const checked = await checkGeneratedEnvironment({ configPath: input.config.result.source.path },
            { execute, observationEnv: input.env })
        if (checked.kind !== 'complete') checkRefusal = checked.diagnostics.filter(({ severity }) => severity === 'error') as readonly EnvironmentDiagnostic[]
        return checked.kind === 'complete' ? generatedApplicationProjection(checked.result.application) : undefined
    })
    const machineFloor = !runningStack && input.config.result.config.environment.machine ? once(async () => {
            const adapters = createLifecycleCommandAdapters({
                configPath: input.config.result.source.path,
                env: input.env,
                sessionId: 'cockpit-health-machine-floor',
                timeoutMs: input.timeoutMs,
            }, execute)
            const loaded = await adapters.load({ configPath: input.config.result.source.path })
            if (loaded.kind !== 'complete' || loaded.result.stackId !== input.stack) return undefined
            return adapters.withMachineFloorReadiness(loaded.result, async (value) => value,
                (diagnostics) => { input.notice(diagnostics); return undefined })
        }) : undefined
    const inspectCurrentServices = async () => {
        const session = await stableSession()
        const completed = session?.lifecycle.value.completedServices
        if (!session || !completed
            || completed.length !== session.readiness.topology.services.length
            || JSON.stringify(completed.map(({ service }) => service).sort())
                !== JSON.stringify(session.readiness.topology.services.map(({ id }) => id).sort())) return undefined
        const values = new Map<string, RuntimeServiceEvidence>()
        for (const service of completed) {
            const admitted = await revalidateService(session.readiness.topology, service, { execute: execute })
            if (admitted.kind !== 'complete') return undefined
            values.set(service.service, admitted.evidence)
        }
        return await stableSession() ? values : undefined
    }
    const currentServices = runningStack ? inspectCurrentServices() : undefined
    const observations: HealthObservationProducers = {
        surfaces: async () => {
            const application = await checkedApplication()
            const observations = application && observeGeneratedApplicationSurfaces(application)
            if (!observations && checkRefusal.length > 0) throw new ObservationProducerRefusal('surface health needs a checked generated publication, and check refused it', checkRefusal)
            if (!observations) throw new RefusalError('surface health needs a current checked generated publication; run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml>')
            return observations
        },
        claims: async () => [await observeClaimState({
            namespace: input.namespace, stackId: input.stack, observedAt: observedAt(),
        })],
        git: async () => {
            // Git status may refresh its index while checked publication authenticates checkout authority.
            await machineFloor?.()
            await checkedApplication()
            const step = createGitObservationStep({
                executable: input.git,
                checkoutRoot: input.checkout.currentCheckoutPath,
                env: gitObservationEnvironment(input.env),
                timeoutMs: input.timeoutMs,
                stackId: input.stack,
                source: input.config.result.source.path,
                checkoutId: input.checkout.checkoutId,
            })
            if (!step) throw new RefusalError('Git health observation could not be planned')
            const result = observeGit(step, await execute(step), {
                stackId: input.stack,
                checkoutId: input.checkout.checkoutId,
                source: input.config.result.source.path,
            })
            if (result.kind !== 'complete') throw new RefusalError('Git health observation is unavailable')
            if (!runningStack) return result.observations
            const session = await stableSession()
            if (!session) throw new RefusalError('running checkout health needs unchanged runtime and lifecycle authority')
            const time = observedAt()
            const setup = await observeSetupCheckout({ source: input.config.result.source,
                cockpitName: input.config.result.config.cockpit.name, observedAt: time,
                env: checkoutObservationEnvironment(input.env), gitExecutable: input.git })
            const running = await withSetupCheckoutProjection(setup, { source: input.config.result.source,
                cockpitName: input.config.result.config.cockpit.name, evaluatedAt: Date.parse(time) },
            (projection) => observeRunningCheckout(session.readiness.topology, projection, session.context.runtimeSha256, time))
            if (running?.kind !== 'complete') throw new RefusalError('running checkout identity observation is unavailable')
            return [...result.observations, running.observation]
        },
        host: async () => {
            if (input.config.result.config.environment.machine) {
                if (machineFloor) {
                    const current = await machineFloor()
                    // A stopped stack's unusable runtime is already a notice that names why.
                    if (!current && input.stopped) return []
                    if (!current) throw new RefusalError('configured host capacity needs authenticated machine-floor execution evidence')
                    return current
                }
                const current = await runtimeSession
                if (!current) throw new RefusalError('configured host capacity needs authenticated machine-floor execution evidence')
                return current.readiness.hostObservations
            }
            return []
        },
        lifecycle: async () => [await observeStateSeed({
            namespace: input.namespace, stackId: input.stack, observedAt: observedAt(),
        })],
        ports: async () => {
            if (!runningStack) return []
            const [session, services] = await Promise.all([stableSession(), currentServices])
            if (!session || !services) throw new RefusalError('runtime port health needs current lifecycle, lease and service identities')
            const observation = await observeRuntimePortFamily({ topology: session.readiness.topology,
                services: [...services.values()], namespace: session.context.namespace,
                listenerTimeoutMs: input.timeoutMs,
                sessionListeners: listenerHost(execute),
                revalidate: async () => {
                    const fresh = await inspectCurrentServices()
                    if (!fresh) throw new RefusalError('runtime services or lifecycle changed during port observation')
                    return [...fresh.values()]
                } })
            return [observation]
        },
        runtime: async () => {
            if (!configuredRuntime) return []
            if (!runningStack) {
                // An unusable runtime is already a notice; the rows that need a running stack are left unobserved.
                return []
            }
            const [session, services] = await Promise.all([stableSession(), currentServices])
            if (!session || !services) throw new RefusalError('configured runtime health needs current runtime execution evidence')
            return [...session.readiness.runtimeObservations,
                observeRuntimeMountMaterialization({ topology: session.readiness.topology,
                    services: [...services.values()], observedAt: observedAt() })]
        },
        envSchema: async () => {
            const cockpitRoot = dirname(input.config.result.source.path)
            const config = input.config.result.config
            // The schema that counts is in the checkout `cockpit use` serves: the stack runs from it.
            const served = await loadServedSiblings(cockpitRoot, config)
            if (served.kind === 'refusal') throw new RefusalError(served.diagnostic.message)
            return await observeEnvSchemas({
                stackId: input.stack,
                cockpit: { root: cockpitRoot, name: config.cockpit.name },
                siblings: config.sibling.map((sibling) => ({ slug: sibling.slug, root: servedPath(served.siblings, sibling.slug) })),
                git: input.git,
                env: input.env,
                timeoutMs: input.timeoutMs,
            }, { execute: execute })
        },
        state: async () => observeConfiguration({
            path: input.config.result.source.path, stackId: input.stack, observedAt: observedAt(),
        }),
        siblings: async () => observeServedCheckouts({
            stackId: input.stack, observedAt: observedAt(), configPath: input.config.result.source.path,
            config: input.config.result.config,
        }),
        templates: async () => observeTemplateHealth({
            stackId: input.stack, observedAt: observedAt(), siblingRoot,
            siblings: input.config.result.config.sibling,
        }),
    }
    // A running stack that could never be read, as one a live session holds, gave no check its evidence;
    // those checks already say so, and there is nothing that could have moved under the rest.
    return { observations, revalidate: async () => !runningStack || input.running === undefined || await stableSession() !== undefined }
}

async function checkoutProjection(
    input: CapturedInput,
    loaded: Extract<Awaited<ReturnType<typeof loadCockpitConfig>>, { readonly kind: 'complete' }>,
    git: Extract<Awaited<ReturnType<typeof resolveGitExecutable>>, { readonly state: 'available' }>['value'],
): Promise<ConsumedSetupCheckoutObservation | Readonly<{ failed: EnvironmentDiagnostic }> | undefined> {
    const observedAt = new Date().toISOString()
    const observed = await observeSetupCheckout({
        source: loaded.result.source,
        cockpitName: loaded.result.config.cockpit.name,
        observedAt,
        env: checkoutObservationEnvironment(input.env),
        gitExecutable: git,
    })
    // The owner's reason (for example, a cockpit root that is not a Git checkout) says what to do; dropping
    // it left preflight with only "observation source is unavailable".
    if (observed.state === 'failed') return { failed: { severity: 'error' as const,
        code: observed.code, message: observed.reason, target: loaded.result.source.path } }
    return withSetupCheckoutProjection(observed, {
        source: loaded.result.source,
        cockpitName: loaded.result.config.cockpit.name,
        evaluatedAt: Date.parse(observedAt),
    }, consumeSetupCheckoutProjection)
}

async function hasWorkOrders(root: string): Promise<boolean> {
    try { return (await lstat(join(root, 'workorders'))).isDirectory() }
    catch (error) {
        if (hasErrorCode(error, 'ENOENT')) return false
        throw error
    }
}

// Whether the configured grading can run here, before a grade fails on it, and how each closed order closed.
// Only PATH and the listed tools are observed: sign-in, network and a sandbox refusing a nested run show
// only when a grade runs, and whether an agent can spawn a subagent shows only when it tries.
async function inspectWorkEvaluator(root: string, env: Readonly<Record<string, string | undefined>>, work: WorkGradingInspection): Promise<readonly EnvironmentDiagnostic[]> {
    const closed = (await createWorkStore(root).list()).flatMap(record => record.closure ? [{ severity: 'info' as const,
        code: ENVIRONMENT_CODES.WORK_ORDER_CLOSED, target: `workorders/${record.id}.md`,
        message: `${record.id} closed as ${record.closure.how}, signed off by ${record.closure.by}${record.closure.note ? `: ${record.closure.note}` : ''}` }] : [])
    // Self, checks and off start no evaluator, so its absence is no finding there. Nor is it on the default
    // mode in a cockpit that has no work orders and never chose a mode, such as one used only for docs.
    if (!GRADING[work.grading].evaluator || !work.stated && !await hasWorkOrders(root)) return closed
    const { found, missing } = await findEvaluators(work.evaluators, await evaluatorSearchDirectories(env))
    const missingCause = `no evaluator work.evaluators lists is on PATH: ${missing.map(row => row.message).join('; ')}`
    if (work.grading === 'independent') return found.length ? closed : [{ severity: 'warning' as const, target: 'work.grading',
        ...evaluatorUnavailable(`[work] grading = "independent" runs work grade and cockpit grade in a separate agent tool process, but ${missingCause}`) }, ...closed]
    return [found.length ? { severity: 'info' as const, target: 'work.grading', code: ENVIRONMENT_CODES.SUBAGENT_AVAILABILITY_UNOBSERVED,
        message: `[work] grading = "subagent": cockpit cannot observe ahead of time whether the working agent can spawn a subagent, so this was not checked; if it cannot, work grade with nothing submitted runs ${found.join(', ')} as a separate process, which is stronger` }
        : { severity: 'warning' as const, target: 'work.grading',
            ...evaluatorUnavailable(`[work] grading = "subagent" has no stronger path if the working agent cannot spawn a subagent, which cockpit cannot observe ahead of time, because ${missingCause}`) }, ...closed]
}

/** Doctor's and preflight's observations only read, so their subprocesses exclude relative bins without changing harness or evaluator discovery. */
export function createHealthCommandAdapters(
    rawInput: HealthCommandCompositionInput,
    execute: (step: ExecutionStep) => Promise<ExecuteProbeOutcome>,
): HealthCommandAdapterComposition {
    const inherited = captureInput(rawInput)
    const search = inherited ? observationEnvironment(inherited.env) : undefined
    const input = inherited && search?.state === 'available' ? { ...inherited, env: search.env } : undefined
    const searchRefusal = search?.state === 'unavailable' ? search.reason : undefined
    let selectedNamespace: StateNamespace | undefined
    let loadedConfig: LoadedCockpitConfigResult | undefined
    let selectedOwn: (OwnCheckout & Readonly<{ configPath: string }>) | undefined
    const load: HealthCommandAdapterComposition['load'] = async (command, issue, refuse, purpose) => {
        const requestedPath = commandConfigPath(command)
        const sourceInput = input ?? inherited
        if (!sourceInput || typeof execute !== 'function' || typeof issue !== 'function'
            || requestedPath !== sourceInput.configPath) return undefined
        const loaded = await loadCockpitConfig(sourceInput.configPath)
        // The configuration's own error comes first; an invalid PATH cannot make a missing file less specific.
        if (loaded.kind === 'refusal') return refuse?.(loaded.diagnostics)
        if (loaded.kind !== 'complete') return undefined
        // Health is about a running stack or a machine floor; with neither declared it is not declared,
        // never healthy, and preflight refuses, whatever PATH holds, because it observes nothing and
        // a standalone init continues on that answer. Doctor still checks what such a cockpit does
        // depend on: its Git working tree, its siblings and its surfaces.
        const notDeclared = declaresNothingToRun(loaded.result.config.environment)
            ? runtimeNotDeclared(loaded.result.source.path) : undefined
        if (notDeclared && purpose !== 'doctor') return refuse?.([notDeclared])
        if (searchRefusal) return refuse?.([{
            severity: 'error', code: ENVIRONMENT_CODES.EVIDENCE_UNAVAILABLE,
            message: `${purpose}'s observation tools cannot be selected: ${searchRefusal}`, target: 'PATH',
            fix: `put the required observation tools in absolute PATH directories and remove noncanonical absolute entries, then rerun ${purpose}`,
        }])
        if (!input) return undefined
        loadedConfig = loaded
        const git = await resolveGitExecutable(input.env)
        if (git.state !== 'available') return refuse?.([{
            severity: 'error', code: ENVIRONMENT_CODES.EVIDENCE_UNAVAILABLE,
            message: `${purpose} cannot find Git to observe the checkout: ${git.reason}`, target: 'PATH',
            fix: `put Git in an absolute PATH directory, then rerun ${purpose}`,
        }])
        const checkout = await checkoutProjection(input, loaded, git.value)
        if (checkout && 'failed' in checkout) return refuse?.([...notDeclared ? [notDeclared] : [], checkout.failed])
        if (!checkout || process.platform !== 'darwin' && process.platform !== 'linux') return undefined
        const namespace = await selectStateRoot({
            platform: process.platform,
            home: input.env.HOME,
            xdgStateHome: input.env.XDG_STATE_HOME,
            checkoutRoots: [checkout.currentCheckoutPath, checkout.mainCheckoutPath],
            cockpitId: checkout.cockpitId,
        })
        // Without the state root's own refusal, doctor reported only that its observation source
        // was unavailable, which named neither the directory nor why it could not be used.
        if (namespace.kind === 'refusal') return refuse?.([{ severity: 'error' as const,
            code: namespace.code, message: namespace.message, target: namespace.target }])
        if (namespace.kind !== 'complete') return undefined
        selectedNamespace = namespace.value
        const currentStack = stackId({
            cockpitId: checkout.cockpitId,
            checkoutId: checkout.checkoutId,
            variant: { kind: 'shared' },
        })
        selectedOwn = { cockpitId: checkout.cockpitId, stackId: currentStack, mainCheckoutPath: checkout.mainCheckoutPath,
            configPath: loaded.result.source.path }
        let stopped: EnvironmentDiagnostic | null = notDeclared ?? null
        let servicesPresent = false
        const refreshPreflight = async (previous?: PreflightContext): Promise<PreflightContext | undefined> => {
            const observedAt = new Date().toISOString()
            const configuration = (await observeConfiguration({
                path: loaded.result.source.path,
                stackId: currentStack,
                observedAt,
            })).find(({ code }) => code === ENVIRONMENT_CODES.CONFIG_STALE)
            if (!configuration) return undefined
            try {
                const authorityInput = {
                    configuration, cockpitId: checkout.cockpitId,
                    checkoutPath: checkout.currentCheckoutPath, variant: { kind: 'shared' as const },
                }
                const authority = previous === undefined
                    ? await resolveObservationPostures(authorityInput)
                    : previous.authorities.length === 1
                        ? await refreshObservationPostures({ ...authorityInput, previous: previous.authorities[0]! })
                        : undefined
                if (!authority) return undefined
                const stage = await resolveLifecycleStage({
                    namespace: namespace.value,
                    stackId: currentStack,
                    observedAt,
                })
                if (stage.kind !== 'complete') return refuse?.(stage.diagnostics)
                if (previous === undefined && !notDeclared) {
                    if (stage.authority.stage !== 'steady') {
                        const fix = cockpitCommand('up', { config: loaded.result.source.path })
                        stopped = {
                            severity: 'error' as const, code: ENVIRONMENT_CODES.STATE_UNSEEDED, target: loaded.result.source.path,
                            message: `no completed bring-up is recorded for this stack (a stack started by an earlier cockpit release counts as not yet up), so only the checks that need no running stack ran; fix: ${fix}; then retry the command that stopped`,
                            fix,
                        }
                    } else {
                        const ended = await sleepingStack(namespace.value, currentStack, loaded.result.source.path)
                            ?? await endedSessionsStack(namespace.value, currentStack,
                                { configPath: loaded.result.source.path, env: input.env, timeoutMs: input.timeoutMs }, execute)
                        servicesPresent = ended === 'present'
                        stopped = ended === 'present' ? null : ended ?? null
                    }
                }
                return {
                authorities: [authority],
                stages: [stage.authority],
            }
            } catch (error) {
                return refuse?.([{
                    severity: 'error' as const, code: ENVIRONMENT_CODES.EVIDENCE_UNAVAILABLE,
                    message: `preflight evidence could not be read: ${errorCause(error)}`, target: loaded.result.source.path,
                }])
            }
        }
        const preflight = await refreshPreflight()
        if (!preflight) return undefined
        const notices: EnvironmentDiagnostic[] = []
        // The stack finding is already the one that names a problem, so a probe repeating it is dropped.
        const notice = (diagnostics: readonly EnvironmentDiagnostic[]) => {
            for (const diagnostic of diagnostics) {
                if (stopped?.code === diagnostic.code && stopped.target === diagnostic.target) continue
                if (!notices.some(({ code, target }) => code === diagnostic.code && target === diagnostic.target)) notices.push(diagnostic)
            }
        }
        // On a busy machine a probe can run out of time. Without naming it, the rows it would have
        // answered read as a missing runtime or a broken stack.
        const observe = async (step: ExecutionStep): Promise<ExecuteProbeOutcome> => {
            const outcome = await execute(step)
            if (outcome.kind === 'refusal' && outcome.code === ENVIRONMENT_CODES.EXECUTION_TIMEOUT) notice([probeTimedOut(step)])
            return outcome
        }
        // Why the running stack could not be read (a configuration edited since `up`, say) reaches the
        // command through here instead of surfacing only as missing evidence.
        const refuseRead = refuse ? (diagnostics: readonly EnvironmentDiagnostic[]) => refuse(diagnostics) : undefined
        const declaresStack = loaded.result.config.environment.compose_files.length > 0
        const readsStack = stopped === null && declaresStack
        const running = readsStack
            ? await readRunningStack({ config: loaded, stack: currentStack, env: input.env, timeoutMs: input.timeoutMs, execute: observe,
                ...(refuseRead ? { refuse: refuseRead } : {}) })
            : undefined
        const runtimeProblem = running === undefined && !notDeclared
            ? await dockerProblem({ env: input.env, cwd: checkout.currentCheckoutPath, timeoutMs: input.timeoutMs, stack: currentStack }, observe)
            : undefined
        if (readsStack && !running) {
            stopped = await unreadStack(namespace.value, { stack: currentStack, configPath: loaded.result.source.path, servicesPresent,
                docker: runtimeProblem }, observe)
        }
        const sourceProducers = producers({
            checkout,
            config: loaded,
            namespace: namespace.value,
            stack: currentStack,
            git: git.value,
            env: input.env,
            timeoutMs: input.timeoutMs,
            execute: observe,
            running,
            stopped: stopped !== null,
            runtimeProblem,
            notice,
        })
        const secondObservedAt = new Date().toISOString()
        const secondObservation = await observeSetupCheckout({
            source: loaded.result.source,
            cockpitName: loaded.result.config.cockpit.name,
            observedAt: secondObservedAt,
            env: checkoutObservationEnvironment(input.env),
            gitExecutable: git.value,
        })
        return withSetupCheckoutProjection(secondObservation, {
            source: loaded.result.source,
            cockpitName: loaded.result.config.cockpit.name,
            evaluatedAt: Date.parse(secondObservedAt),
        }, (projection) => issue({
            checkout: projection,
            configuration: loaded.result,
            preflight,
            env: gitObservationEnvironment(input.env),
            gitExecutable: git.value,
            timeoutMs: input.timeoutMs,
            producers: sourceProducers.observations,
            refreshPreflight: async (previous) => await sourceProducers.revalidate() ? refreshPreflight(previous) : undefined,
            stopped,
            runtimeUnusable: runtimeProblem !== undefined,
            notices: () => [...notices],
        }))
    }
    const inspectSurfaceOverrides: NonNullable<HealthCommandAdapterComposition['inspectSurfaceOverrides']> = async (configPath) => {
        if (!input) {
            return {
                kind: 'unavailable',
                code: 'SURFACE_OVERRIDE_INSPECTION_UNAVAILABLE',
                reason: 'surface override inspection needs valid command composition input',
            }
        }
        if (configPath !== input.configPath) {
            return {
                kind: 'refusal',
                code: 'SURFACE_OVERRIDE_INSPECTION_PATH_MISMATCH',
                reason: 'surface override inspection is bound to the configured cockpit source',
            }
        }
        try {
            const outcome = await syncGeneratedEnvironment(
                { configPath: input.configPath, dryRun: true },
                { execute, observationEnv: input.env },
            )
            if (outcome.kind !== 'complete') {
                const diagnostic = outcome.diagnostics[0]
                return {
                    kind: 'refusal',
                    code: diagnostic?.code || 'SURFACE_OVERRIDE_INSPECTION_REFUSED',
                    reason: diagnostic?.message || 'generated surface override inspection was refused',
                }
            }
            const application = generatedApplicationProjection(outcome.result.application)
            if (!application
                || application.sourceSha256 !== outcome.result.sourceSha256
                || application.generation !== outcome.result.generation) {
                return {
                    kind: 'refusal',
                    code: 'SURFACE_OVERRIDE_INSPECTION_INVALID',
                    reason: 'generated surface override inspection did not return an authenticated application projection',
                }
            }
            return {
                kind: 'complete',
                activeOverrides: application.activeSurfaceOverrides,
                changedOverrideOriginals: application.changedOverrideOriginals,
            }
        } catch (error) {
            return {
                kind: 'unavailable',
                code: 'SURFACE_OVERRIDE_INSPECTION_UNAVAILABLE',
                reason: `authenticated generated surface override inspection is unavailable: ${errorCause(error)}`,
            }
        }
    }
    // Codex skips a project hook nobody on this machine has trusted, so doctor says so.
    const inspectHookTrust = inherited ? () => inspectCodexHookTrust({ root: dirname(inherited.configPath), env: inherited.env, timeoutMs: inherited.timeoutMs }, execute)
        : undefined
    const inspectEvaluator = inherited ? (work: WorkGradingInspection) => inspectWorkEvaluator(dirname(inherited.configPath), inherited.env, work) : undefined
    const inspectReadiness = inherited ? () => inspectProjectReadiness({ root: dirname(inherited.configPath), configPath: inherited.configPath,
        checkRoot: false, env: inherited.env, ...(input ? { observationEnv: input.env } : {}), timeoutMs: inherited.timeoutMs }, execute) : undefined
    // Read after load, which selects this cockpit's state namespace; before that there is no state root to read.
    const readUnreadableState: NonNullable<HealthCommandAdapterComposition['readUnreadableState']> = async () => {
        if (!selectedNamespace) return { kind: 'complete', skipped: [] }
        const inventory = await readRootPortInventory(selectedNamespace)
        return inventory.kind === 'complete' ? { kind: 'complete', skipped: inventory.skipped } : inventory
    }
    const inspectStacks: NonNullable<HealthCommandAdapterComposition['inspectStacks']> = async () =>
        selectedNamespace && selectedOwn ? inspectMachineStacksForDoctor({ namespace: selectedNamespace, own: selectedOwn, configPath: selectedOwn.configPath }) : []
    const inspectServed = input ? (loaded?: LoadedCockpitConfigResult) => {
        const reuse = loaded ?? loadedConfig
        return inspectServedSiblings({ configPath: input.configPath, env: input.env, ...(reuse ? { loaded: reuse } : {}) }, { execute })
    } : undefined
    const inspectGeneratedCurrentness = input ? () => prepareGeneratedEnvironmentCurrentness({ configPath: input.configPath },
        { execute, observationEnv: input.env }) : undefined
    return { load, inspectSurfaceOverrides, ...(inspectHookTrust ? { inspectHookTrust } : {}), ...(inspectServed ? { inspectServedSiblings: inspectServed } : {}),
        ...(inspectGeneratedCurrentness ? { inspectGeneratedCurrentness } : {}),
        ...(inspectEvaluator ? { inspectEvaluator } : {}), ...(inspectReadiness ? { inspectReadiness } : {}), readUnreadableState, inspectStacks,
        execute: (step: ExecutionStep) => execute(step) }
}
