import { randomBytes } from 'node:crypto'
import { constants as osConstants } from 'node:os'
import { isDeepStrictEqual } from 'node:util'
import { basename, dirname, resolve } from 'node:path'
import {
    ENVIRONMENT_CODES,
    type EnvironmentCommandOutcome,
    type EnvironmentDiagnostic,
    type EnvironmentObservation,
    type ExecutionStep,
    type LifecycleProgress,
    forwardedRefusal,
} from '../contract.js'
import { cockpitCommand, formatShellCommand } from '../../fix-catalogue.js'
import { commandPathWithin } from '../executable.js'
import {
    decodeLifecycleRecord,
    earlierNameRefusalMessage,
    findStackUnderEarlierName,
    recordLifecycleSeeded,
    type CurrentLifecycleRecord,
    type LifecycleRecordValue,
    type RuntimeInputs,
    ACTIVE_PROFILES_INPUT,
    type StartedWith,
    type LifecycleStageProjection,
} from '../lifecycle-stage.js'
import {
    compensateAcquiredPortHolder,
    deriveEntrypoints,
    inspectPortLeaseProjection,
    revalidatePortLeaseProjection,
    observeRetainedPortFamily,
    inspectRecordedPortDeclaration,
    projectRetainedPortFamilyResult,
    releasePortFamily,
    type LeasePortFamilyResult,
    type PortLeaseProjection,
    leaseVariables,
    withoutProfileVariables,
} from '../ports.js'
import { consumeLifecycleIssuance, admitUpProgress, planAdmittedUp, recordedForWork } from '../lifecycle.js'
import {
    admitRuntimeServiceHealth,
    runtimeServiceSettled,
    revalidateRuntimeService,
    startRuntimeService,
    startRuntimeServicesTogether,
    observeRuntimeServiceColdStart,
    observeRuntimeServiceStates,
    resolveRuntimeServiceOrder,
    runtimeServiceHealthShortfall,
    stopRuntime,
    type RuntimeServiceEvidence,
    type RuntimeServiceFailureEvidence,
    type RuntimeServiceOutcome,
    type RuntimeServiceObservation,
    type RuntimeTopologyEvidence,
} from '../runtime.js'
import { admitFailureLogs, failureLogExcerpt, planFailureLogs } from '../logs.js'
import {
    observeProcessStart,
    processHost,
    releaseDeadSessionHolders,
    releaseStoppedStack,
    decodeCoordinationRecord,
    liveHolderMessage,
    waitForStackTeardown,
    withStackBringUp,
    withStackTeardown,
} from '../claims.js'
import { readState } from '../state.js'
import { observationSatisfiesExpectation } from '../observations.js'
import {
    type AcquiredPorts,
    type LifecycleRunContext,
    type ReadinessRefusal,
    type RuntimeReadiness,
    type SessionCommandAdapters,
    type SessionCommandInput,
    type SessionCommandResult,
    type SleepCommandAdapters,
    type SleepCommandInput,
    type SleepCommandResult,
    type UpCommandAdapters,
    type UpCommandInput,
    type UpCommandResult,
    lifecycleContextRefusal,
    withLifecycleConfiguration,
    withLifecycleRunNotices,
} from './lifecycle-context.js'
import {
    exactCommandConfigPath,
    invalidateCompletedLifecycle,
    lifecycleSuggestion,
    publishLifecycleRecord,
    readLifecycleRecord,
    unheldStack,
} from './lifecycle-state.js'
import { lifecycleRefusal, ownerDiagnostic, uniqueDiagnostics } from './shared.js'
import { forgetStackInputs } from '../stack-inputs.js'

function seconds(millis: number): string {
    return String(millis / 1_000)
}

// A floor refusal is acted on by changing the machine or the declared field, so it states both
// numbers in the unit that field is written in.
function machineFloorRefusal(failed: EnvironmentObservation): Extract<EnvironmentCommandOutcome<never>, { kind: 'refusal' }> {
    const observed = failed.observed.state === 'available' ? Number(failed.observed.value) : Number.NaN
    const floor = failed.expectation.kind === 'minimum' ? failed.expectation.value : Number.NaN
    const mb = (bytes: number) => `${Math.floor(bytes / 1_048_576)} MB`
    const cpu = failed.code === ENVIRONMENT_CODES.MACHINE_CPU_BELOW_FLOOR
    const disk = failed.code === ENVIRONMENT_CODES.MACHINE_DISK_BELOW_FLOOR
    const [measured, field, declared] = cpu ? [`${observed / 1_000} CPUs`, 'runtime_cpus', `${floor / 1_000} CPUs`]
        : disk ? [`${mb(observed)} of free disk`, 'free_disk_mb', mb(floor)]
            : [`${mb(observed)} of memory`, 'runtime_memory_mb', mb(floor)]
    return { kind: 'refusal', status: 2, result: null, diagnostics: [{
        severity: 'error',
        // Literals, so the diagnostic inventory captures the fix beside each code.
        code: cpu ? 'MACHINE_CPU_BELOW_FLOOR' satisfies typeof ENVIRONMENT_CODES.MACHINE_CPU_BELOW_FLOOR
            : disk ? 'MACHINE_DISK_BELOW_FLOOR' satisfies typeof ENVIRONMENT_CODES.MACHINE_DISK_BELOW_FLOOR
                : 'MACHINE_MEMORY_BELOW_FLOOR' satisfies typeof ENVIRONMENT_CODES.MACHINE_MEMORY_BELOW_FLOOR,
        message: `the container runtime has ${measured}, below the ${declared} that environment.machine.${field} declares`,
        target: failed.source,
        fix: 'give the container runtime more resources (its VM or Docker Desktop settings) or lower the declared environment.machine floor in cockpit.toml deliberately and run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml>, then retry',
    }] }
}

// A compose-first stack starts from its Compose files as well as cockpit.toml; naming only
// cockpit.toml sent a person who had edited compose.yml looking for a change that was not there.
function runtimeChangedRefusal(context: LifecycleRunContext, changed: string): ReturnType<typeof lifecycleRefusal> {
    return lifecycleRefusal(
        ENVIRONMENT_CODES.LIFECYCLE_PROGRESS_INVALID,
        `the recorded stack runs an earlier version of the services, ports, mounts or images: ${changed}, and up does not replace a running stack — fix: run \`${lifecycleSuggestion(context, 'down')}\`, then \`${lifecycleSuggestion(context, 'up')}\``,
        context.stackId)
}

function changedRuntimeInputs(recorded: RuntimeInputs | undefined, current: RuntimeInputs | undefined, fallback: string,
    started?: Readonly<{ recorded: StartedWith | undefined; current: StartedWith }>): string {
    const names = (values: readonly string[], conjunction: string) => values.length <= 1 ? values.join('')
        : `${values.slice(0, -1).join(', ')} ${conjunction} ${values.at(-1)}`
    if (recorded && current) {
        const changed = [...new Set([...Object.keys(recorded), ...Object.keys(current)])]
            .filter((name) => recorded[name] !== current[name]).sort()
        // A file added to or dropped from environment.compose_files read as one that "changed", which
        // sent the reader looking for an edit inside a file the stack never started from.
        const file = (name: string) => name !== ACTIVE_PROFILES_INPUT
        const added = changed.filter((name) => file(name) && !Object.hasOwn(recorded, name))
        const removed = changed.filter((name) => file(name) && !Object.hasOwn(current, name))
        const edited = changed.filter((name) => !added.includes(name) && !removed.includes(name))
        const was = (values: readonly string[]) => values.length === 1 ? 'was' : 'were'
        const parts = [
            ...edited.length > 0 ? [`${names(edited, 'and')} changed`] : [],
            ...added.length > 0 ? [`${names(added, 'and')} ${was(added)} added to environment.compose_files`] : [],
            ...removed.length > 0 ? [`${names(removed, 'and')} ${was(removed)} dropped from environment.compose_files`] : [],
        ]
        if (parts.length > 0) return `${parts.join(' and ')} since it started`
        // The files and profiles are the ones it started from, so what differs is what it runs under.
        if (started) {
            const before = started.recorded
            const now = started.current
            const ports = (value: StartedWith['ports']) => Object.entries(value).sort(([left], [right]) => left.localeCompare(right))
                .map(([name, port]) => `${name}=${port}`).join(', ')
            const differences = before === undefined ? [] : [
                ...before.composeVersion === now.composeVersion ? [] : [`Docker Compose ${before.composeVersion}, now ${now.composeVersion}`],
                ...before.runtimeVersion === now.runtimeVersion ? [] : [`Docker Engine ${before.runtimeVersion}, now ${now.runtimeVersion}`],
                ...before.executableSha256 === now.executableSha256 ? [] : ['the docker command, which an update replaced'],
                ...ports(before.ports) === ports(now.ports) ? [] : [`its ports ${ports(before.ports)}, now leased as ${ports(now.ports)}`],
            ]
            const files = names(Object.keys(current).sort(), 'and')
            if (differences.length > 0) return `what it runs under changed since it started (${differences.join('; ')}), while ${files} did not`
            // The work up resumes also covers each service's bind-mount sources and the commands that
            // start and check it, which the record does not keep, so they are named as candidates.
            return before === undefined
                ? `${files} did not change, so something else it starts from did: the Docker or Compose version, the docker command, the ports, a bind-mount source or a command that starts or checks a service`
                : `${files} are as it started with, and so are the Docker and Compose versions, the docker command and the ports, so something the stack starts from, other than these files, changed since it started: up also compares each service's bind-mount sources and the commands that start and check it`
        }
    }
    // Without a recorded digest per file, name every file the stack is started from.
    const candidates = current ? Object.keys(current).sort() : [fallback]
    return `${names(candidates, 'or')} changed since it started`
}

/** Whether only the profile set differs from what the stack started from. A recorded profile stays until `down`, so the set only gains. */
function onlyAddsProfiles(stored: LifecycleRecordValue, runtime: RuntimeReadiness): boolean {
    if (!stored.runtimeInputs) return false
    const files = (inputs: RuntimeInputs) => Object.fromEntries(Object.entries(inputs).filter(([name]) => name !== ACTIVE_PROFILES_INPUT))
    return stored.runtimeInputs[ACTIVE_PROFILES_INPUT] !== runtime.inputs[ACTIVE_PROFILES_INPUT]
        && isDeepStrictEqual(files(stored.runtimeInputs), files(runtime.inputs))
}

export { decodeLifecycleRecord } from '../lifecycle-stage.js'

type ServiceAdmission =
    | { readonly kind: 'complete'; readonly evidence: RuntimeServiceEvidence }
    | { readonly kind: 'stale' }
    | { readonly kind: 'failure'; readonly logs?: RuntimeServiceFailureEvidence | RuntimeServiceObservation; readonly reason?: string }

type ServiceStart = Exclude<ServiceAdmission, { readonly kind: 'failure' }>
    /** `stop` is present once Compose was asked to start the service. */
    | (Extract<ServiceAdmission, { readonly kind: 'failure' }> & { readonly stop?: ExecutionStep })

function serviceAdmission(outcome: RuntimeServiceOutcome): ServiceStart {
    if (outcome.kind !== 'observed') return outcome
    const evidence = admitRuntimeServiceHealth(outcome.observation)
    return evidence ? { kind: 'complete', evidence }
        : { kind: 'failure', logs: outcome.observation, reason: runtimeServiceHealthShortfall(outcome.observation),
            ...outcome.stop ? { stop: outcome.stop } : {} }
}

export async function revalidateService(
    topology: RuntimeTopologyEvidence,
    completed: LifecycleProgress['completedServices'][number],
    adapters: Pick<UpCommandAdapters, 'execute'>,
): Promise<ServiceAdmission> {
    return serviceAdmission(await revalidateRuntimeService({
        topology, service: completed.service, expectedContainerId: completed.containerId,
        execute: (step) => adapters.execute(step),
    }))
}

async function startService(
    topology: RuntimeTopologyEvidence,
    service: string,
    adapters: UpCommandAdapters,
): Promise<ServiceStart> {
    return serviceAdmission(await startRuntimeService({ topology, service, execute: (step) => adapters.execute(step) }))
}

// Failure evidence for a service that did not become healthy: its bounded logs as one diagnostic,
// read before anything else touches the container. When this `up` started the service, `stop` then
// stops it: under a restart policy a failed service otherwise restarted until `down`. The
// container is kept, with its logs, and the next `up` starts it again.
async function reportFailedService(
    evidence: RuntimeServiceFailureEvidence | RuntimeServiceObservation | undefined,
    service: string,
    context: LifecycleRunContext,
    adapters: UpCommandAdapters,
    stop?: ExecutionStep,
): Promise<readonly EnvironmentDiagnostic[]> {
    const logs = await collectFailureLogs(evidence, service, adapters, context.source.path)
    const stopped = stop ? (await adapters.execute(stop)).kind === 'complete' : undefined
    const next = `fix the error in the log excerpt, then run \`${lifecycleSuggestion(context, 'up')}\` to resume, or \`${lifecycleSuggestion(context, 'down')}\` to remove the stack`
    const fix = stopped ? `cockpit stopped the failed container and kept it with its logs; ${next}` : next
    return [
        ...logs.map((diagnostic) => diagnostic.code === ENVIRONMENT_CODES.EXECUTION_STEP_FAILED ? { ...diagnostic, fix } : diagnostic),
        ...(stopped === false ? [ownerDiagnostic(ENVIRONMENT_CODES.EXECUTION_COMPENSATION_STEP_FAILED,
            `the failed service ${service} could not be stopped, so it may keep restarting; run \`${lifecycleSuggestion(context, 'down')}\` to remove it`,
            service)] : []),
    ]
}

// A literal fix, so the diagnostic inventory captures it.
function seedDeferred(services: readonly string[]): EnvironmentDiagnostic {
    return {
        severity: 'warning',
        code: 'DATA_SEED_DEFERRED' satisfies typeof ENVIRONMENT_CODES.DATA_SEED_DEFERRED,
        message: `the seed did not run, because ${services.join(', ')} ${services.length === 1 ? 'is' : 'are'} not running healthy; the stack's data may be missing until it does`,
        target: 'environment.seed',
        fix: 'fix the services named in the SESSION_SERVICES_UNHEALTHY warnings, then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs up --config <your cockpit.toml>, which runs the seed once every service is healthy',
    }
}

// A literal fix, so the diagnostic inventory captures it.
function unhealthyForSession(service: string, why: Readonly<{ dependency: string } | { unread: string }> | undefined): EnvironmentDiagnostic {
    return {
        severity: 'warning',
        code: 'SESSION_SERVICES_UNHEALTHY' satisfies typeof ENVIRONMENT_CODES.SESSION_SERVICES_UNHEALTHY,
        message: why === undefined ? `${service} is not running healthy, so the session runs its command without it`
            : 'dependency' in why ? `${service} was not started because it depends on ${why.dependency}, which is not running healthy, so the session runs its command without it`
                : `${service} could not be confirmed healthy (${why.unread}), so the session runs its command without waiting for it`,
        target: service,
        fix: 'fix the cause its logs show (./node_modules/@b00dea/cockpit/bin/cockpit.mjs logs --config <your cockpit.toml> --service <service>), then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs restart --config <your cockpit.toml> --service <service>',
    }
}

export async function collectFailureLogs(
    evidence: RuntimeServiceFailureEvidence | RuntimeServiceObservation | undefined,
    service: string,
    adapters: Pick<UpCommandAdapters, 'execute'>,
    configPath: string,
): Promise<readonly EnvironmentDiagnostic[]> {
    // The excerpt is bounded and read once; the service's own log command reads what it left.
    const readLogs = cockpitCommand('logs', { config: configPath, args: `--service ${formatShellCommand([service])}` })
    if (!evidence) return [ownerDiagnostic(
        ENVIRONMENT_CODES.LIFECYCLE_EVIDENCE_INVALID,
        'bounded failure logs are unavailable',
        service,
        readLogs,
    )]
    const plan = planFailureLogs({ evidence, tail: 200, timeoutMs: 10_000, outputLimitBytes: 1_048_576 })
    if (plan.kind !== 'planned') return [ownerDiagnostic(
        ENVIRONMENT_CODES.LIFECYCLE_EVIDENCE_INVALID,
        plan.reason,
        service,
        readLogs,
    )]
    const outcome = await adapters.execute(plan.step)
    const admitted = admitFailureLogs({ plan, outcome })
    if (admitted.kind === 'complete') {
        // One diagnostic per log line buried the cause under dozens of near-identical errors.
        const { records } = admitted
        if (records.length === 0) return [ownerDiagnostic(
            ENVIRONMENT_CODES.LIFECYCLE_EVIDENCE_INVALID,
            `${service} wrote no log lines before it failed`,
            service,
            readLogs,
        )]
        return [ownerDiagnostic(ENVIRONMENT_CODES.EXECUTION_STEP_FAILED, failureLogExcerpt(service, records), service)]
    }
    return [ownerDiagnostic(
        'code' in admitted ? admitted.code : ENVIRONMENT_CODES.LIFECYCLE_EVIDENCE_INVALID,
        'code' in admitted ? 'failure log collection failed' : 'failure log output could not be admitted',
        'service' in admitted ? admitted.service : service,
        readLogs,
    )]
}

// Only what was read is recorded: a record naming a value nobody observed would blame it later.
function startedWith(runtime: RuntimeReadiness, ports: AcquiredPorts): StartedWith | undefined {
    const { runtimeVersion, composeVersion, executableSha256 } = runtime.topology
    return typeof runtimeVersion === 'string' && typeof composeVersion === 'string' && typeof executableSha256 === 'string'
        ? { runtimeVersion, composeVersion, executableSha256, ports: { ...ports.projection.lease.ports } } : undefined
}

function progressValueForPlan(value: LifecycleRecordValue): LifecycleProgress {
    return {
        workBasisSha256: value.workBasisSha256,
        operationGeneration: value.operationGeneration,
        completedServices: value.completedServices,
    }
}

type UpRoundResult =
    | { readonly kind: 'retry'; readonly forceReset: boolean }
    | { readonly kind: 'complete'; readonly result: UpCommandResult }

function matchesPortAcquisition(
    context: LifecycleRunContext,
    leaseResult: LeasePortFamilyResult,
    projection: PortLeaseProjection,
): leaseResult is Extract<LeasePortFamilyResult, { kind: 'complete' }> {
    try {
        return leaseResult.kind === 'complete'
            && leaseResult.lease.stackId === context.stackId
            && projection.lease.stackId === context.stackId
            && leaseResult.holderId === context.holderId
            && projection.ownership.holderId === context.holderId
            && leaseResult.change === projection.ownership.change
            && leaseResult.recordRevision === projection.ownership.recordRevision
            && JSON.stringify(leaseResult.lease) === JSON.stringify(projection.lease)
    } catch {
        // A throwing accessor in the lease result is a mismatch, which the caller refuses.
        return false
    }
}

function orderedRuntimeServices(topology: RuntimeTopologyEvidence): RuntimeTopologyEvidence['services'] | undefined {
    const order = resolveRuntimeServiceOrder(topology)
    const services = topology.services
    if (order.length === 0 || order.length !== services.length || new Set(order).size !== order.length) return undefined
    const byId = new Map(services.map((service) => [service.id, service] as const))
    if (byId.size !== services.length || order.some((serviceId) => !byId.has(serviceId))) return undefined
    return order.map((serviceId) => byId.get(serviceId)!)
}

async function executeUpRound(
    context: LifecycleRunContext,
    adapters: UpCommandAdapters,
    forceReset: boolean,
    rememberAcquisition: (value: LeasePortFamilyResult, projection: PortLeaseProjection) => void,
    rememberRuntimeStart: () => void,
    initialAcquisition: PortLeaseProjection | undefined,
    tolerate: boolean,
): Promise<UpRoundResult> {
    const operate = async (runtime: RuntimeReadiness, stage: LifecycleStageProjection, ports: AcquiredPorts): Promise<UpRoundResult> => {
        const started = startedWith(runtime, ports)
        // The floor is measured with the runtime readiness, so a machine below it is refused
        // before any service starts rather than discovered as a slow or failed start.
        const belowFloor = runtime.hostObservations.find((observation) => !observationSatisfiesExpectation(observation))
        if (belowFloor) return { kind: 'complete' as const, result: machineFloorRefusal(belowFloor) }
        const current = await readLifecycleRecord(context)
        if (current !== null && 'kind' in current && current.kind !== 'complete') {
            return { kind: 'complete' as const, result: current }
        }
        const stored = current as CurrentLifecycleRecord | null
        const teardownComplete = stored?.value.teardownComplete === true
        // The recorded inputs name what the stack was started from, and sleep keeps them, so a
        // stopped stack whose Compose files or runtime declarations changed is refused as a running
        // one is: `up` never recreates a recorded stack in place, and `down` removes it by its
        // ownership labels whatever the configuration says now.
        // Without the added profiles the stack must be exactly the work it was recorded for: mounts, Docker and the
        // commands included, which the inputs above do not name.
        const addsProfiles = stored !== null && !teardownComplete && onlyAddsProfiles(stored.value, runtime)
            && stored.value.holderId === context.holderId && ports.projection.ownership.holderIds.length === 1
            && ports.projection.ownership.holderIds[0] === context.holderId
            && await adapters.withRuntimeReadiness(context, async (recorded) => recordedForWork(recorded.lifecycle, ports.projection, stored.value),
                ports.projection, undefined, 'recorded') === true
        // Compose would replace a running container whose image tag moved, so the ones already there are only read.
        const kept = new Map<string, RuntimeServiceEvidence>()
        const recorded = addsProfiles ? stored.value.completedServices : []
        const unready: { readonly service: string; readonly removed: boolean }[] = []
        for (const completed of recorded) {
            const running = await revalidateService(runtime.topology, completed, adapters)
            if (running.kind === 'complete') kept.set(completed.service, running.evidence)
            else unready.push({ service: completed.service, removed: running.kind === 'stale' })
        }
        // `reset` removes every container and keeps the record, so there is none to leave as it is and the whole stack starts.
        const allRemoved = unready.length === recorded.length && unready.every(({ removed }) => removed)
        const [first] = unready
        if (first && !allRemoved) return { kind: 'complete' as const, result: lifecycleRefusal(
            ENVIRONMENT_CODES.LIFECYCLE_EVIDENCE_INVALID,
            `${first.service} is no longer running healthy, so no profile was added; run \`${lifecycleSuggestion(context, 'up')}\` without --profile to bring it back first`,
            first.service,
        ) }
        // An earlier addition that failed left these running past its progress. One that has stopped since is started again.
        const left = !teardownComplete && !forceReset ? stored?.value.carriedServices ?? [] : []
        for (const completed of left) {
            if (kept.has(completed.service) || stored?.value.completedServices.some(({ service }) => service === completed.service)) continue
            const running = await revalidateService(runtime.topology, completed, adapters)
            if (running.kind === 'complete') kept.set(completed.service, running.evidence)
        }
        const carriedServices = [...kept.values()].map(({ service, containerId }) => ({ service, containerId }))
        if (stored && !teardownComplete && !addsProfiles && stored.value.runtimeInputs !== undefined
            && !isDeepStrictEqual(stored.value.runtimeInputs, runtime.inputs)) {
            return { kind: 'complete' as const, result: runtimeChangedRefusal(context,
                changedRuntimeInputs(stored.value.runtimeInputs, runtime.inputs, basename(context.source.path),
                    started && { recorded: stored.value.startedWith, current: started })) }
        }
        if (teardownComplete) {
            const acquisition = initialAcquisition ?? (ports.leaseResult.kind === 'complete' && ports.leaseResult.change === 'acquired'
                ? inspectPortLeaseProjection(ports.projection, context.namespace) : undefined)
            const freshSoleHolder = acquisition !== undefined
                && inspectPortLeaseProjection(acquisition, context.namespace) === acquisition
                && acquisition.ownership.change === 'acquired'
                && acquisition.ownership.holderId === context.holderId
                && acquisition.ownership.holderCount === 1
                && acquisition.ownership.holderIds[0] === context.holderId
                && acquisition.ownership.recordRevision === ports.projection.ownership.recordRevision
                && ports.projection.ownership.holderCount === 1
                && ports.projection.ownership.holderIds[0] === context.holderId
                && await revalidatePortLeaseProjection({ projection: acquisition, namespace: context.namespace })
            const sourceCurrent = await withLifecycleConfiguration(context, async () => true)
            const currentProgress = await readLifecycleRecord(context)
            // This checkout already held the torn-down stack before this up claimed anything: a claim an
            // interrupted command left. Rerunning up meets the same claim, so only down releases it.
            const leftClaim = acquisition === undefined && ports.leaseResult.kind === 'complete' && ports.leaseResult.change !== 'acquired'
                && ports.projection.ownership.holderCount === 1 && ports.projection.ownership.holderIds[0] === context.holderId
            if (leftClaim) {
                return { kind: 'complete', result: lifecycleRefusal(ENVIRONMENT_CODES.EXECUTION_PRECONDITION_CHANGED,
                    `this checkout still holds a claim on the stack down removed, left by an earlier command, so up cannot start it afresh; run \`${lifecycleSuggestion(context, 'down')}\` to release the claim, then \`${lifecycleSuggestion(context, 'up')}\``, context.stackId,
                    'run `cd <the cockpit root> && ./node_modules/@b00dea/cockpit/bin/cockpit.mjs down --config <your cockpit.toml> && ./node_modules/@b00dea/cockpit/bin/cockpit.mjs up --config <your cockpit.toml>`, which releases the claim and starts the stack afresh') }
            }
            const coHolders = freshSoleHolder ? [] : await otherLeaseHolders(context, ports.projection.ownership.holderIds)
            if (coHolders.length > 0) return { kind: 'complete', result: lifecycleRefusal(ENVIRONMENT_CODES.CLAIM_CO_TENANT,
                `up cannot start the stack down removed while another session holds it: ${liveHolderMessage(coHolders)}`, context.stackId) }
            if (!freshSoleHolder || !sourceCurrent || !currentProgress || 'status' in currentProgress
                || !isDeepStrictEqual(currentProgress.record, stored.record)
                || !await revalidatePortLeaseProjection({ projection: ports.projection, namespace: context.namespace })) {
                return { kind: 'complete', result: lifecycleRefusal(ENVIRONMENT_CODES.EXECUTION_PRECONDITION_CHANGED,
                    `completed teardown requires unchanged configuration, lifecycle progress and a fresh sole-holder claim; rerun \`${lifecycleSuggestion(context, 'up')}\``, context.stackId,
                    'rerun ./node_modules/@b00dea/cockpit/bin/cockpit.mjs up --config <your cockpit.toml> once nothing else is changing cockpit.toml or bringing the stack up') }
            }
        }
        const resetProgress = forceReset || teardownComplete || addsProfiles
        const completedServiceIds = stored ? new Set(stored.value.completedServices.map(({ service }) => service)) : undefined
        const progressComplete = stored !== null && completedServiceIds?.size === runtime.topology.services.length
            && runtime.topology.services.every(({ id }) => completedServiceIds.has(id))
        const previousHolderActive = stored !== null
            && ports.projection.ownership.holderIds.includes(stored.value.holderId)
        const currentHolderActive = ports.projection.ownership.holderIds.includes(context.holderId)
        const completedCoTenant = stored !== null && stored.value.holderId !== context.holderId && progressComplete
            && previousHolderActive && currentHolderActive
        // Another holder's start that stopped short, as one does at a service that never became healthy.
        // One up of a stack runs at a time, so that start has ended; a session joins what it left running.
        const stalledCoTenant = tolerate && stored !== null && !resetProgress && stored.value.holderId !== context.holderId
            && !progressComplete && previousHolderActive && currentHolderActive
        if (stored && stored.value.holderId !== context.holderId
            && (previousHolderActive || !currentHolderActive) && !completedCoTenant && !stalledCoTenant) {
            const others = await otherLeaseHolders(context, ports.projection.ownership.holderIds)
            return { kind: 'complete' as const, result: lifecycleRefusal(
                ENVIRONMENT_CODES.CLAIM_CO_TENANT,
                others.length > 0 ? `lifecycle progress belongs to another active session: ${liveHolderMessage(others)}`
                    : `lifecycle progress belongs to another active session; run \`${lifecycleSuggestion(context, 'up')}\` to resume it or \`${lifecycleSuggestion(context, 'down')}\` to release it`,
                context.stackId,
            ) }
        }

        const operationGeneration = stored && !resetProgress
            ? stored.value.operationGeneration
            : randomBytes(32).toString('hex')
        // What a session runs its command without, and why.
        const unhealthy: string[] = []
        const unhealthyDiagnostics: EnvironmentDiagnostic[] = []
        const setAside = (service: string, logs: readonly EnvironmentDiagnostic[], why?: Parameters<typeof unhealthyForSession>[1]) => {
            unhealthy.push(service)
            unhealthyDiagnostics.push(unhealthyForSession(service, why), ...logs.map((diagnostic) => ({ ...diagnostic, severity: 'warning' as const })))
        }
        // A stack with no healthy service has nothing a command could use, so it is refused as up refuses it.
        const nothingHealthy = (): UpRoundResult => {
            const primary = lifecycleRefusal(ENVIRONMENT_CODES.LIFECYCLE_EVIDENCE_INVALID,
                'no service of the stack is running healthy, so the session has nothing to run its command against', context.stackId)
            return { kind: 'complete', result: { ...primary, diagnostics: uniqueDiagnostics([...primary.diagnostics, ...unhealthyDiagnostics]) } }
        }
        const revalidateCompletedServices = async (tolerant = false): Promise<
            | Readonly<{ kind: 'complete'; evidence: readonly RuntimeServiceEvidence[] }>
            | Readonly<{ kind: 'retry' }>
            | Readonly<{ kind: 'refusal'; result: UpCommandResult }>
        > => {
            const evidence: RuntimeServiceEvidence[] = []
            if (!stored || resetProgress) return { kind: 'complete', evidence }
            for (const completed of stored.value.completedServices) {
                let admitted = await revalidateService(runtime.topology, completed, adapters)
                if (admitted.kind === 'stale') return { kind: 'retry' }
                // A container that stopped outside cockpit, as a machine's sleep leaves it, is started again
                // from scratch when the progress is this checkout's and nobody else holds the stack.
                const soleHolder = stored.value.holderId === context.holderId && ports.projection.ownership.holderIds.length === 1
                    && ports.projection.ownership.holderIds[0] === context.holderId
                if (admitted.kind !== 'complete' && soleHolder) return { kind: 'retry' }
                // Another session's stack is refused rather than restarted, so a failed read is taken once more first:
                // on a loaded machine the Docker reads themselves fail or run late while the container stays healthy.
                if (admitted.kind !== 'complete') {
                    admitted = await revalidateService(runtime.topology, completed, adapters)
                    if (admitted.kind === 'stale') return { kind: 'retry' }
                }
                if (admitted.kind !== 'complete') {
                    const logDiagnostics = await reportFailedService(admitted.logs, completed.service, context, adapters)
                    if (tolerant) {
                        setAside(completed.service, logDiagnostics)
                        continue
                    }
                    const primary = lifecycleRefusal(
                        ENVIRONMENT_CODES.LIFECYCLE_EVIDENCE_INVALID,
                        `completed runtime service could not be revalidated: its recorded container is no longer running and healthy, for example after it was killed — fix: run \`${cockpitCommand('sleep', { config: context.source.path })}\`, then \`${lifecycleSuggestion(context, 'up')}\` to start the stack again`,
                        completed.service,
                    )
                    return { kind: 'refusal', result: {
                        ...primary,
                        diagnostics: uniqueDiagnostics([...primary.diagnostics, ...logDiagnostics]),
                    } }
                }
                evidence.push(admitted.evidence)
            }
            return { kind: 'complete', evidence }
        }
        if (completedCoTenant || stalledCoTenant) {
            const revalidated = await revalidateCompletedServices(tolerate)
            if (revalidated.kind === 'retry') return { kind: 'complete', result: lifecycleRefusal(
                ENVIRONMENT_CODES.CLAIM_CO_TENANT,
                'completed lifecycle progress belongs to an active holder but its runtime evidence is stale',
                context.stackId,
            ) }
            if (revalidated.kind === 'refusal') return { kind: 'complete', result: revalidated.result }
            // The services past the recorded prefix have no recorded container to check, so Compose's
            // own report says which run healthy. Nothing in another holder's stack is restarted.
            const recorded = new Set(stored.value.completedServices.map(({ service }) => service))
            const unrecorded = runtime.topology.services.filter(({ id }) => !recorded.has(id))
            if (unrecorded.length > 0) {
                const states = await observeRuntimeServiceStates({ topology: runtime.topology, execute: (step) => adapters.execute(step) })
                for (const service of unrecorded) {
                    if (states.kind !== 'complete') setAside(service.id, [], { unread: states.reason })
                    else {
                        const state = states.services.find(({ service: name }) => name === service.id)
                        if (!state || !runtimeServiceSettled(service, state)) setAside(service.id, [])
                    }
                }
            }
            if (unhealthy.length > 0 && !runtime.topology.services.some(({ id, runsOnce }) => !runsOnce && !unhealthy.includes(id))) return nothingHealthy()
            return { kind: 'complete' as const, result: {
                kind: 'complete', status: 0, diagnostics: unhealthyDiagnostics,
                result: { stackId: context.stackId, change: 'unchanged', ...stackAddresses(ports.projection, runtime),
                    ...unhealthy.length > 0 ? { unhealthy } : {} },
            } }
        }

        const admission = admitUpProgress({
            lifecycleStage: stage,
            runtime: runtime.lifecycle,
            ports: ports.projection,
            progress: stored && !resetProgress ? progressValueForPlan(stored.value) : null,
            operationGeneration,
        })
        if (admission.kind === 'refusal') {
            // A declaration edit shows only as changed work. Restarting it from scratch recreated
            // healthy containers under the new declaration, and stopped them when their labels no
            // longer matched; a fully started stack is refused instead. `up` never recreates a
            // running stack in place; `down` removes it by its ownership labels whatever the
            // configuration says now.
            if (stored && !resetProgress && progressComplete) {
                // Only a progress mismatch is changed work. Evidence admission refused, as readings that
                // outlast their observation window on a loaded machine leave it, is said as itself.
                if (!admission.diagnostics.some(({ code }) => code === ENVIRONMENT_CODES.LIFECYCLE_PROGRESS_INVALID)) {
                    return { kind: 'complete' as const, result: forwardedRefusal(admission.diagnostics) }
                }
                return { kind: 'complete' as const, result: runtimeChangedRefusal(context,
                    changedRuntimeInputs(stored.value.runtimeInputs, runtime.inputs, basename(context.source.path),
                    started && { recorded: stored.value.startedWith, current: started })) }
            }
            return stored && !resetProgress
                ? { kind: 'retry' as const, forceReset: true }
                : { kind: 'complete' as const, result: forwardedRefusal(admission.diagnostics) }
        }

        const revalidated = await revalidateCompletedServices()
        if (revalidated.kind === 'retry') return { kind: 'retry', forceReset: true }
        if (revalidated.kind === 'refusal') return { kind: 'complete', result: revalidated.result }
        let completedEvidence = [...revalidated.evidence]

        const planned = planAdmittedUp({ authority: admission.authority, completedServices: completedEvidence })
        if (planned.kind === 'refusal') {
            return stored && !resetProgress
                ? { kind: 'retry' as const, forceReset: true }
                : { kind: 'complete' as const, result: lifecycleRefusal(
                      ENVIRONMENT_CODES.LIFECYCLE_EVIDENCE_INVALID,
                      'current lifecycle work could not be planned',
                      context.stackId,
                  ) }
        }
        const issuance = consumeLifecycleIssuance(planned.plan)
        if (!issuance) {
            return { kind: 'complete' as const, result: lifecycleRefusal(
                ENVIRONMENT_CODES.LIFECYCLE_EVIDENCE_INVALID,
                'lifecycle plan authority is unavailable',
                context.stackId,
            ) }
        }
        const orderedServices = orderedRuntimeServices(issuance.topology)
        if (!orderedServices || issuance.firstIncompleteServiceIndex < 0
            || issuance.firstIncompleteServiceIndex > orderedServices.length) {
            return { kind: 'complete' as const, result: lifecycleRefusal(
                ENVIRONMENT_CODES.LIFECYCLE_EVIDENCE_INVALID,
                'runtime service dependency order is unavailable',
                context.stackId,
            ) }
        }
        let published = stored
        const startedEvidence: RuntimeServiceEvidence[] = []
        const plannedValue: LifecycleRecordValue = {
            holderId: context.holderId,
            ...planned.plan.progress,
            runtimeInputs: runtime.inputs,
            ...(started ? { startedWith: started } : {}),
            ...(runtime.activeProfiles.length > 0 ? { activeProfiles: runtime.activeProfiles } : {}),
            ...(carriedServices.length > 0 ? { carriedServices } : {}),
        }
        if (!stored || resetProgress || stored.value.holderId !== context.holderId && !completedCoTenant) {
            const transfer = stored && stored.value.holderId !== context.holderId
                ? { previousHolderId: stored.value.holderId, projection: ports.projection }
                : undefined
            const publication = await publishLifecycleRecord(
                context,
                stored?.record ?? null,
                plannedValue,
                transfer,
                teardownComplete ? ports.projection : undefined,
            )
            // Taking the progress over requires the holders this round read; another session joining
            // or leaving since only dated that read, so the round reads them again rather than refuse.
            // A previous holder that holds the stack again is a session at work, which is refused.
            if ('status' in publication && transfer
                && publication.diagnostics.some(({ code }) => code === ENVIRONMENT_CODES.CLAIM_CO_TENANT)
                && !(await coordinationHolders(context))?.some(({ holderId }) => holderId === transfer.previousHolderId)) return { kind: 'retry' as const, forceReset }
            if ('status' in publication) return { kind: 'complete' as const, result: publication }
            if (publication.kind === 'indeterminate') return { kind: 'complete' as const, result: lifecycleRefusal(
                ENVIRONMENT_CODES.STATE_DURABILITY_INDETERMINATE,
                publication.message,
                publication.target,
            ) }
            if (publication.kind !== 'complete') return { kind: 'complete' as const, result: lifecycleRefusal(
                ENVIRONMENT_CODES.STATE_RECORD_MALFORMED,
                'lifecycle progress publication returned no record',
                context.stackId,
            ) }
            published = decodeLifecycleRecord(publication.value, context) ?? null
            if (!published) return { kind: 'complete' as const, result: lifecycleRefusal(
                ENVIRONMENT_CODES.STATE_RECORD_MALFORMED,
                'published lifecycle progress is malformed',
                context.stackId,
            ) }
        }
        if (planned.kind === 'noop') {
            return { kind: 'complete' as const, result: {
                kind: 'complete', status: 0, diagnostics: planned.plan.diagnostics,
                result: { stackId: context.stackId, change: 'unchanged', ...stackAddresses(ports.projection, runtime) },
            } satisfies UpCommandResult }
        }
        // The durable progress is a dependency prefix, so it stops at the first service set aside; the
        // next up starts that service again, and finds the ones after it already running.
        let recording = true
        // Services started side by side, before the walk reaches and confirms them, and when the first of them was.
        const startedTogether = new Set<string>()
        let firstStart: string | undefined
        for (let index = issuance.firstIncompleteServiceIndex; index < orderedServices.length; index += 1) {
            const service = orderedServices[index]!
            const blocked = unhealthy.length > 0 ? service.dependsOn.find((dependency) => unhealthy.includes(dependency)) : undefined
            if (blocked !== undefined) {
                setAside(service.id, [], { dependency: blocked })
                continue
            }
            const running = kept.get(service.id)
            if (!running) {
                ports.retainOnFailure()
                rememberRuntimeStart()
                // One health check after another made a stack of ten services wait for all ten in turn.
                const confirmed = new Set<string>(completedEvidence.map(({ service: name }) => name))
                const ready = startedTogether.has(service.id) ? [] : orderedServices.slice(index).filter(({ id, dependsOn, runsOnce }) =>
                    !runsOnce && !kept.has(id) && !startedTogether.has(id) && dependsOn.every((dependency) => confirmed.has(dependency)))
                if (ready.length > 1) {
                    const began = await startRuntimeServicesTogether({ topology: issuance.topology, services: ready.map(({ id }) => id),
                        execute: (step) => adapters.execute(step) })
                    for (const { id } of ready) startedTogether.add(id)
                    firstStart ??= began
                }
            }
            const admitted: ServiceStart = running ? { kind: 'complete', evidence: running } : await startService(issuance.topology, service.id, adapters)
            if (admitted.kind !== 'complete') {
                const logDiagnostics = [...await reportFailedService(
                    admitted.kind === 'failure' ? admitted.logs : undefined,
                    service.id,
                    context,
                    adapters,
                    admitted.kind === 'failure' ? admitted.stop : undefined,
                ), ...(runtime.missingBindSources ?? []).filter(({ target }) => target === service.id)]
                if (tolerate) {
                    setAside(service.id, logDiagnostics)
                    recording = false
                    continue
                }
                const primary = lifecycleRefusal(
                    ENVIRONMENT_CODES.LIFECYCLE_EVIDENCE_INVALID,
                    `runtime service did not become healthy${admitted.kind === 'failure' && admitted.reason ? `: ${admitted.reason}` : ''}`,
                    service.id,
                )
                return { kind: 'complete' as const, result: {
                    ...primary,
                    diagnostics: uniqueDiagnostics([...primary.diagnostics, ...logDiagnostics]),
                } }
            }
            completedEvidence.push(admitted.evidence)
            if (!running) startedEvidence.push(admitted.evidence)
            if (!recording) continue
            const { carriedServices: carried, ...recordedValue } = plannedValue
            const nextValue: LifecycleRecordValue = {
                ...recordedValue,
                ...(carried && index + 1 < orderedServices.length ? { carriedServices: carried } : {}),
                completedServices: [
                    ...published!.value.completedServices,
                    { service: admitted.evidence.service, containerId: admitted.evidence.containerId },
                ],
            }
            const publication = await publishLifecycleRecord(context, published!.record, nextValue)
            if ('status' in publication) return { kind: 'complete' as const, result: publication }
            if (publication.kind === 'indeterminate') return { kind: 'complete' as const, result: lifecycleRefusal(
                ENVIRONMENT_CODES.STATE_DURABILITY_INDETERMINATE,
                publication.message,
                publication.target,
            ) }
            if (publication.kind !== 'complete') return { kind: 'complete' as const, result: lifecycleRefusal(
                ENVIRONMENT_CODES.STATE_RECORD_MALFORMED,
                'lifecycle progress publication returned no record',
                context.stackId,
            ) }
            published = decodeLifecycleRecord(publication.value, context) ?? null
            if (!published) return { kind: 'complete' as const, result: lifecycleRefusal(
                ENVIRONMENT_CODES.STATE_RECORD_MALFORMED,
                'published lifecycle progress is malformed',
                context.stackId,
            ) }
        }
        // A finished job serves nothing a command could use.
        if (unhealthy.length > 0 && !completedEvidence.some(({ service }) => !orderedServices.find(({ id }) => id === service)?.runsOnce)) return nothingHealthy()
        const unhealthyResult = unhealthy.length > 0 ? { unhealthy } : {}
        // Every service this run started was set aside, so there is no start to time.
        if (startedEvidence.length === 0) return { kind: 'complete' as const, result: {
            kind: 'complete', status: 0, diagnostics: [...planned.plan.diagnostics, ...unhealthyDiagnostics],
            result: { stackId: context.stackId, change: planned.mode === 'start' && !addsProfiles ? 'started' : 'resumed',
                ...stackAddresses(ports.projection, runtime), ...unhealthyResult },
        } satisfies UpCommandResult }
        const coldStartObservation = observeRuntimeServiceColdStart({ services: startedEvidence, ...firstStart === undefined ? {} : { since: firstStart } })
        if (coldStartObservation.observed.state !== 'available'
            || typeof coldStartObservation.observed.value !== 'number'
            || coldStartObservation.expectation.kind !== 'maximum') {
            return { kind: 'complete' as const, result: lifecycleRefusal(
                ENVIRONMENT_CODES.LIFECYCLE_EVIDENCE_INVALID,
                'runtime cold-start evidence is unavailable',
                context.stackId,
            ) }
        }
        if (!observationSatisfiesExpectation(coldStartObservation)) {
            return { kind: 'complete' as const, result: { kind: 'refusal', status: 2, result: null, diagnostics: [{
                severity: 'error',
                code: 'MACHINE_COLD_START_EXCEEDED' satisfies typeof ENVIRONMENT_CODES.MACHINE_COLD_START_EXCEEDED,
                message: `the runtime took ${seconds(coldStartObservation.observed.value)} s to start its services, over the `
                    + `${seconds(coldStartObservation.expectation.value)} s that environment.machine.cold_start_seconds allows`,
                target: coldStartObservation.source,
                fix: 'make the services start faster, or raise environment.machine.cold_start_seconds in cockpit.toml above the measured time and run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml>; then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs down --config <your cockpit.toml> and ./node_modules/@b00dea/cockpit/bin/cockpit.mjs up --config <your cockpit.toml>',
            }] } }
        }
        const coldStart = {
            measuredMillis: coldStartObservation.observed.value,
            limitMillis: coldStartObservation.expectation.value,
            headroomMillis: coldStartObservation.expectation.value - coldStartObservation.observed.value,
        }
        return { kind: 'complete' as const, result: {
            kind: 'complete', status: 0, diagnostics: [...planned.plan.diagnostics, ...unhealthyDiagnostics],
            result: {
                stackId: context.stackId,
                change: planned.mode === 'start' && !addsProfiles ? 'started' : 'resumed',
                ...stackAddresses(ports.projection, runtime),
                coldStart,
                ...unhealthyResult,
            },
        } satisfies UpCommandResult }
    }
    const unavailable = () => ({ kind: 'complete' as const, result: lifecycleRefusal(
        ENVIRONMENT_CODES.LIFECYCLE_EVIDENCE_INVALID,
        'lifecycle, port or runtime readiness authority is unavailable', context.stackId,
    ) })
    const refused: ReadinessRefusal<UpRoundResult> = (diagnostics) => ({
        kind: 'complete',
        result: forwardedRefusal(diagnostics.map((diagnostic) => diagnostic.code === ENVIRONMENT_CODES.CLAIM_CO_TENANT
            ? ownerDiagnostic(diagnostic.code,
                `lifecycle progress belongs to another active session; run \`${lifecycleSuggestion(context, 'up')}\` to resume it or \`${lifecycleSuggestion(context, 'down')}\` to release it`,
                diagnostic.target ?? context.stackId)
            : diagnostic)),
    })
    return await adapters.withLifecycleStage(context, async (stage) => await adapters.withAcquiredPorts(context, async (ports) => {
            if (!matchesPortAcquisition(context, ports.leaseResult, ports.projection)) {
                return { kind: 'complete' as const, result: lifecycleRefusal(
                    ENVIRONMENT_CODES.LIFECYCLE_EVIDENCE_INVALID,
                    'port acquisition does not match the current lifecycle authority',
                    context.stackId,
                ) }
            }
            const outcome = await adapters.withRuntimeReadiness(context,
                (runtime) => operate(runtime, stage, ports), ports.projection, refused) ?? unavailable()
            rememberAcquisition(ports.leaseResult, ports.projection)
            return outcome
        }, refused) ?? unavailable(), refused) ?? unavailable()
}

export async function runUp(
    input: UpCommandInput,
    adapters: UpCommandAdapters,
): Promise<UpCommandResult> {
    const configPath = exactCommandConfigPath(input, ['tolerateUnhealthy'])
    if (!configPath) return lifecycleContextRefusal()
    const loaded = await adapters.load({ configPath })
    if (loaded.kind === 'refusal') return loaded
    if (loaded.kind === 'preview') return lifecycleRefusal(
        ENVIRONMENT_CODES.LIFECYCLE_EVIDENCE_INVALID,
        'lifecycle run context was not fully resolved',
        input.configPath,
    )
    if (loaded.result.configPath !== configPath) {
        return lifecycleRefusal(
            ENVIRONMENT_CODES.LIFECYCLE_EVIDENCE_INVALID,
            'lifecycle run context names another configuration',
            configPath,
        )
    }
    const context = loaded.result
    const locked = await withStackBringUp(context.namespace, context.stackId, context.holderId,
        () => upWithContext(context, adapters, input.tolerateUnhealthy === true))
    return withLifecycleRunNotices(context, 'status' in locked ? locked : forwardedRefusal(locked.diagnostics))
}

// A refused up gives back the hold it took before starting anything. Compensation restores the
// record only while it is exactly as the acquisition wrote it; once another holder joined or left,
// this holder's own entry is released instead, with the lease when no other holder remains. Without
// that, every up that refused beside another kept its hold, and its session ended still holding the stack.
// When the stack it held may run, from services another session started and nothing stopped, the
// last hold is kept instead: dropping it left the containers running with no holder, and the
// session's closing sleep then had nothing to stop. It runs under the teardown lock, so a sleep
// cannot leave this holder alone between its read and its release.
async function giveBackAcquiredHold(context: LifecycleRunContext, leaseResult: LeasePortFamilyResult): Promise<readonly EnvironmentDiagnostic[]> {
    // Without services that may run, the hold is given back as the acquisition took it.
    const giveBack = async (): Promise<readonly EnvironmentDiagnostic[]> => {
        const compensation = await compensateAcquiredPortHolder({ namespace: context.namespace, leaseResult, now: new Date().toISOString() })
        if (compensation.kind === 'complete') return []
        const left = await coordinationHolders(context)
        if (!left?.some(({ holderId }) => holderId === context.holderId)) return compensation.diagnostics
        const released = left.length > 1 ? await releaseOwnHold(context)
            : await releaseStoppedStack({ namespace: context.namespace, stackId: context.stackId, holderId: context.holderId })
        return released.kind === 'complete' ? [] : uniqueDiagnostics([...compensation.diagnostics, ...released.diagnostics])
    }
    const servicesMayRun = async () => {
        const current = await readLifecycleRecord(context)
        const progress = current !== null && 'value' in current ? current.value : undefined
        // An unreadable record may name running services, so the hold stays.
        return progress === undefined ? current !== null : progress.teardownComplete !== true && progress.completedServices.length > 0
    }
    const given = await withStackTeardown(context.namespace, context.stackId, context.holderId, async () => {
        if (!await servicesMayRun()) return { diagnostics: await giveBack() }
        const left = await coordinationHolders(context)
        if (!left?.some(({ holderId }) => holderId === context.holderId) || left.length === 1) return { diagnostics: [] }
        const released = await releaseOwnHold(context)
        return { diagnostics: released.kind === 'complete' ? [] : released.diagnostics }
    })
    if (!('kind' in given) || !given.diagnostics.some(({ code }) => code === ENVIRONMENT_CODES.STATE_LOCKED)) return given.diagnostics
    // A sleep, down or reset holds the lock. With nothing that may run, no teardown can need this
    // hold, so it is given back without the lock; a hold kept with nothing running would outlive
    // every command, since nothing removes a hold up took outside a session.
    if (!await servicesMayRun()) return giveBack()
    return [ownerDiagnostic(ENVIRONMENT_CODES.STATE_LOCKED,
        `this up kept its hold on the stack, because a sleep, down or reset of it was running while the stack may run; run \`${cockpitCommand('sleep', { config: context.source.path })}\` once it ends to release the hold`,
        context.stackId)]
}

async function coordinationHolders(context: LifecycleRunContext) {
    const stored = await readState(context.namespace.paths.coordination(context.stackId))
    return stored.kind === 'complete' ? decodeCoordinationRecord(stored.value, context.stackId)?.holders : undefined
}

// The other sessions this round's lease names as holders, with their processes from the coordination
// record. A refusal over another session's hold that named no session left the reader rerunning up
// into the same hold, with no process to look up.
async function otherLeaseHolders(context: LifecycleRunContext, holderIds: readonly string[]) {
    return (await coordinationHolders(context) ?? [])
        .filter(({ holderId }) => holderId !== context.holderId && holderIds.includes(holderId))
}

function releaseOwnHold(context: LifecycleRunContext) {
    return releasePortFamily({ namespace: context.namespace, stackId: context.stackId, requesterId: context.holderId,
        holderId: context.holderId, now: new Date().toISOString() })
}

async function upWithContext(context: LifecycleRunContext, adapters: UpCommandAdapters, tolerate: boolean): Promise<UpCommandResult> {
    type AcquiredLeaseResult = Extract<LeasePortFamilyResult, { kind: 'complete' }> & { readonly change: 'acquired' }
    let acquired: AcquiredLeaseResult | undefined
    let initialAcquisition: PortLeaseProjection | undefined
    const rememberAcquisition = (lease: LeasePortFamilyResult, projection: PortLeaseProjection) => {
        if (!acquired && lease.kind === 'complete' && lease.change === 'acquired') {
            acquired = lease as AcquiredLeaseResult
            initialAcquisition = inspectPortLeaseProjection(projection, context.namespace)
        }
    }
    // The holder claim and its lease are what own the stack's runtime: `down` and `reset` act only
    // for a holder, and the next `up` resumes from the holder's durable progress. Once this `up`
    // has asked Compose to start a service, containers may exist on the leased ports, so a refusal
    // keeps the claim rather than compensating it. Releasing it orphaned those containers: the
    // next `up` leased the same family and collided with its own ports, and `down` had no holder.
    let runtimeStarted = false
    const rememberRuntimeStart = () => { runtimeStarted = true }
    const releasable = () => acquired !== undefined && !runtimeStarted
    const declaration = await inspectRecordedPortDeclaration({ namespace: context.namespace, stackId: context.stackId, config: context.ports })
    if (declaration.kind === 'refusal') return forwardedRefusal(declaration.diagnostics)
    if (declaration.changed) return runtimeChangedRefusal(context, `[ports] in ${basename(context.source.path)} changed since it started`)
    // Starting under the new name beside a stack recorded under the old one would run two stacks for
    // one checkout, the old one beyond the reach of down.
    const earlier = await findStackUnderEarlierName({ namespace: context.namespace, cockpitId: context.cockpitId, checkoutId: context.checkoutId })
    if (earlier.kind === 'refusal') return lifecycleRefusal(earlier.code, earlier.message, earlier.target)
    if (earlier.name !== undefined) return lifecycleRefusal(ENVIRONMENT_CODES.STACK_RECORDED_UNDER_EARLIER_NAME,
        earlierNameRefusalMessage(context.source.path, earlier.name), context.stackId)
    let forceReset = false
    for (let attempt = 0; attempt < 3; attempt += 1) {
        const round = await executeUpRound(context, adapters, forceReset, rememberAcquisition, rememberRuntimeStart, initialAcquisition, tolerate)
        if (round.kind === 'retry') {
            forceReset = round.forceReset
            continue
        }
        let result = round.result
        if (result.kind === 'complete') {
            // A stack with a service set aside has not come up; the up that starts it records that.
            const seeded = result.result.unhealthy ? undefined : await recordLifecycleSeeded({ namespace: context.namespace,
                stackId: context.stackId, holderId: context.holderId })
            if (seeded?.kind === 'refusal') return forwardedRefusal(seeded.diagnostics)
            // The stack stays up when its seed fails: the containers are healthy, and the next up
            // runs the seed again because no success was recorded. A session that set a service aside
            // defers it: a seed run then waited for the missing service, failed, and ended the session.
            const setAside = result.result.unhealthy ?? []
            if (setAside.length > 0 && adapters.seed) result = { ...result,
                diagnostics: uniqueDiagnostics([...result.diagnostics, seedDeferred(setAside)]) }
            const data = setAside.length > 0 ? undefined : await adapters.seed?.(context, result.result)
            if (data?.kind === 'refusal') return { kind: 'refusal', status: 2, result: null,
                diagnostics: uniqueDiagnostics([...result.diagnostics, ...data.diagnostics]) }
            if (data?.kind === 'ran' || data?.kind === 'current') result = { ...result, result: { ...result.result, seed: data.kind } }
            const unrecorded = await adapters.recordStackInputs?.(context, result.result.change) ?? []
            if (unrecorded.length > 0) result = { ...result, diagnostics: uniqueDiagnostics([...result.diagnostics, ...unrecorded]) }
        }
        if (result.kind === 'refusal' && releasable()) {
            const unreleased = await giveBackAcquiredHold(context, acquired!)
            if (unreleased.length > 0) return {
                ...result,
                diagnostics: uniqueDiagnostics([...result.diagnostics, ...unreleased]),
            }
        }
        return result
    }
    if (releasable()) {
        const unreleased = await giveBackAcquiredHold(context, acquired!)
        if (unreleased.length > 0) {
            const primary = lifecycleRefusal(
                ENVIRONMENT_CODES.LIFECYCLE_PROGRESS_INVALID,
                'lifecycle progress could not be reset from fresh evidence',
                context.stackId,
            )
            return {
                ...primary,
                diagnostics: uniqueDiagnostics([...primary.diagnostics, ...unreleased]),
            }
        }
    }
    return lifecycleRefusal(
        ENVIRONMENT_CODES.LIFECYCLE_PROGRESS_INVALID,
        'lifecycle progress could not be reset from fresh evidence',
        context.stackId,
    )
}

/** What `up` reports of how to reach the stack. */
function stackAddresses({ lease, entrypoints }: PortLeaseProjection, { topology, activeProfiles: profiles }: RuntimeReadiness) {
    return { project: topology.projectName, ports: lease.ports, entrypoints, ...profiles.length > 0 ? { profiles } : {} }
}

// The wrapped agent reaches the stack the way its Compose files do: each `[ports.bases]` name holds
// the leased port, and each entrypoint `up --json` reports is under COCKPIT_ENTRYPOINT_<NAME>.
// Without them a command such as `curl "http://127.0.0.1:$API_HOST_PORT/"` falls back to port 80.
// The lease is the truth for this stack, so it replaces a value the caller's shell already set.
function sessionChildEnvironment(
    env: Readonly<Record<string, string>>,
    up: Extract<UpCommandResult, { kind: 'complete' }>['result'],
): Readonly<Record<string, string>> {
    return { ...withoutProfileVariables(env), ...leaseVariables(up) }
}

// A session over a stack something else still holds ends with the containers running, which read as
// a failed release when nothing said why. Each message names what holds it. Only this checkout's own
// hold, one an up outside any session took, is the reader's to release: told to sleep while another
// session or checkout holds the stack, an agent would chase a hold it cannot clear.
// Literals, so the diagnostic inventory captures each fix.
function sessionStackRetained(sleep: Extract<SleepCommandResult, { kind: 'complete' }>['result']) {
    const base = { severity: 'info' as const, code: 'SESSION_STACK_RETAINED' as const satisfies typeof ENVIRONMENT_CODES.SESSION_STACK_RETAINED,
        target: sleep.stackId }
    const processes = sleep.remainingProcesses ?? []
    if (sleep.remainingHolders === 'none') return [{ ...base,
        message: 'the session released its hold while another holder kept the stack running, and nothing holds it now',
        fix: 'run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs up --config <your cockpit.toml> to hold the running stack again, or ./node_modules/@b00dea/cockpit/bin/cockpit.mjs down --config <your cockpit.toml> to remove it' }]
    if (sleep.remainingHolders !== 'this-checkout') return []
    // A hold up took outside any session has no process, so no session's end releases it.
    if (processes.length > 0 && (sleep.remainingWithoutProcess ?? 0) > 0) return [{ ...base,
        message: `the session released its hold, and the stack keeps running because another session (process ${processes.join(', ')}) and an up run outside any session from this checkout hold it; that up's hold stays after the sessions end, and \`ps -o pid,ppid,command -p ${processes.join(',')}\` shows which session that is`,
        fix: 'run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sleep --config <your cockpit.toml> or ./node_modules/@b00dea/cockpit/bin/cockpit.mjs down --config <your cockpit.toml> from this checkout once the sessions end to release it' }]
    if (processes.length > 0) return [{ ...base,
        // The command a session runs is not repeated here: its arguments can carry credentials.
        message: `the session released its hold, and the stack keeps running because another session holds it (process ${processes.join(', ')}); it stops once the last session holding it ends, and \`ps -o pid,ppid,command -p ${processes.join(',')}\` shows which session that is` }]
    return [{ ...base,
        message: 'the session released its hold, and the stack keeps running because an up run outside any session from this checkout still holds it',
        fix: 'run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sleep --config <your cockpit.toml> to release this checkout\'s remaining hold' }]
}

export async function runSession(
    input: SessionCommandInput,
    adapters: SessionCommandAdapters,
): Promise<SessionCommandResult> {
    if (adapters.signal?.aborted) return {
        kind: 'refusal' as const, status: 130 as const, result: null,
        diagnostics: [{ severity: 'error' as const, code: ENVIRONMENT_CODES.EXECUTION_ABORTED,
            message: 'the supervised session was cancelled before environment bring-up', target: input.argv[0] }],
    }
    const argv0 = input.argv[0]
    const commandPath = commandPathWithin(input.cwd, argv0)
    if (commandPath === undefined) return lifecycleRefusal(
        ENVIRONMENT_CODES.EXECUTION_PRECONDITION_CHANGED,
        `the command path resolves to ${resolve(input.cwd, argv0)}, outside the session working directory ${input.cwd}; give an absolute path or a PATH entry name`,
        argv0,
        'name the command after -- by an absolute path, a path inside the session working directory, or a name found on PATH',
    )
    const executable = await adapters.resolveExecutable(commandPath, input.env)
    if (executable.state === 'unavailable') return lifecycleRefusal(
        ENVIRONMENT_CODES.EXECUTION_PRECONDITION_CHANGED,
        executable.reason,
        input.argv[0],
        'name the command after -- by an absolute path, a path inside the session working directory, or a name found on PATH',
    )
    const up = await adapters.up({ configPath: input.configPath, tolerateUnhealthy: true })
    if (up.kind === 'refusal') {
        // An up that refused once a service had started keeps its hold, so down can still remove what
        // it started. The session ends here, so it releases that hold as its closing sleep would, and
        // reports the release only when it did something or failed.
        const sleep = await adapters.sleep({ configPath: input.configPath })
        return sleep.kind === 'complete' && (sleep.result.change === 'unchanged' || sleep.result.change === 'not-held') ? up
            : { ...up, diagnostics: uniqueDiagnostics([...up.diagnostics, ...sleep.diagnostics]) }
    }
    if (up.kind !== 'complete') return lifecycleRefusal(
        ENVIRONMENT_CODES.LIFECYCLE_EVIDENCE_INVALID,
        'session bring-up did not reach a terminal result',
        input.configPath,
    )

    const child = await adapters.executeForeground({
        executable: executable.value,
        argv: input.argv.slice(1),
        cwd: input.cwd,
        env: sessionChildEnvironment(input.env, up.result),
    }, { ...(adapters.signal ? { signal: adapters.signal } : {}) })
    if (!child.terminationConfirmed) return lifecycleRefusal(
        ENVIRONMENT_CODES.EXECUTION_TERMINATION_UNCONFIRMED,
        'the owned session process group could not be confirmed stopped; lifecycle ownership was preserved',
        input.argv[0],
    )

    const sleep = await adapters.sleep({ configPath: input.configPath })
    // The sleep change names what happened to the stack, not to the session's hold, which every
    // completed cleanup released; "cleanup retained" read as the hold having been kept.
    const cleanup = sleep.kind !== 'complete' ? ''
        : sleep.result.change === 'stopped' ? '; its hold was released and the stack stopped'
            : sleep.result.change === 'retained' ? '; its hold was released and another holder keeps the stack running'
                : '; its hold was released'
    // A command that exits nonzero is a normal end of the session, not a cockpit failure: a wrapper
    // that exits 2 for it hides the command's own status from the scripts and agents that branch on
    // it. So a completed cleanup passes that status through, with the shell convention of 128 plus
    // the signal number for a signalled command, and only a failed cleanup exits 2.
    const signalNumber = child.kind === 'complete' && child.signal ? osConstants.signals[child.signal] : undefined
    const childStatus = child.kind !== 'complete' ? 2
        : signalNumber !== undefined ? 128 + signalNumber : child.exitCode
    const childDiagnostic = child.kind === 'refusal'
        ? { severity: 'error' as const, code: child.code,
            message: `the supervised session process failed${cleanup}`, target: input.argv[0] }
        : childStatus === 0 ? undefined : {
            severity: 'error' as const, code: ENVIRONMENT_CODES.EXECUTION_STEP_FAILED,
            message: `the supervised session process ${child.signal ? `was terminated by ${child.signal}` : `exited with status ${child.exitCode}`}${cleanup}`,
            target: input.argv[0],
        }
    if (sleep.kind !== 'complete' || child.kind === 'refusal') return {
        kind: 'refusal', status: sleep.kind === 'complete' && child.kind === 'refusal'
            && child.code === ENVIRONMENT_CODES.EXECUTION_ABORTED ? 130 : 2, result: null,
        diagnostics: [
            ...(childDiagnostic ? [childDiagnostic] : []),
            ...sleep.diagnostics,
        ],
    }
    const retained = sleep.result.change === 'retained' ? sessionStackRetained(sleep.result) : []
    return {
        kind: 'complete' as const,
        status: childStatus,
        diagnostics: uniqueDiagnostics([...up.diagnostics, ...sleep.diagnostics, ...retained]),
        result: {
            child: { exitCode: child.exitCode, signal: child.signal },
            sleep: sleep.result,
        },
    }
}

export async function runSleep(
    input: SleepCommandInput,
    adapters: SleepCommandAdapters,
): Promise<SleepCommandResult> {
    const configPath = exactCommandConfigPath(input)
    if (!configPath) return lifecycleContextRefusal()
    const loaded = await adapters.load({ configPath })
    if (loaded.kind === 'refusal') return loaded
    if (loaded.kind === 'preview') return lifecycleRefusal(
        ENVIRONMENT_CODES.LIFECYCLE_EVIDENCE_INVALID,
        'lifecycle run context was not fully resolved',
        input.configPath,
    )
    if (loaded.result.configPath !== configPath) {
        return lifecycleRefusal(
            ENVIRONMENT_CODES.LIFECYCLE_EVIDENCE_INVALID,
            'lifecycle run context names another configuration',
            configPath,
        )
    }
    const context = loaded.result
    const sleepLocked = () => withStackTeardown(context.namespace, context.stackId, context.holderId, () => sleepWithContext(context, adapters))
    let locked = await sleepLocked()
    // Sessions end together, so their closing sleeps queue on the teardown lock, and stopping a stack
    // outlasts the lock's short wait. Each waits its turn and then reads the stack afresh: one that
    // another sleep already stopped, or a hold already released, then needs nothing more.
    if (!('status' in locked) && locked.diagnostics.some(({ code }) => code === ENVIRONMENT_CODES.STATE_LOCKED)
        && await waitForStackTeardown(context.namespace, context.stackId, context.holderId)) locked = await sleepLocked()
    const outcome: SleepCommandResult = 'status' in locked ? locked : forwardedRefusal(locked.diagnostics)
    // A stopped stack runs nothing a later doctor could call stale.
    const forgotten = outcome.kind === 'complete' && outcome.result.change === 'stopped' ? await forgetStackInputs(dirname(context.source.path)) : []
    return withLifecycleRunNotices(context, forgotten.length === 0 ? outcome : { ...outcome, diagnostics: uniqueDiagnostics([...outcome.diagnostics, ...forgotten]) })
}

// Read after the release, so the holders left are the ones that keep the stack. An unreadable record
// says nothing rather than guessing, since the answer decides whether an agent is told to run sleep.
async function remainingHolders(context: LifecycleRunContext): Promise<Pick<Extract<SleepCommandResult, { kind: 'complete' }>['result'], 'remainingHolders' | 'remainingProcesses' | 'remainingWithoutProcess'>> {
    const holders = await coordinationHolders(context)
    if (!holders) return {}
    if (holders.length === 0) return { remainingHolders: 'none' }
    const processes = holders.flatMap(({ pid }) => pid === undefined ? [] : [pid])
    const unattributed = holders.length - processes.length
    return { remainingHolders: holders.every((holder) => holder.checkoutId === context.checkoutId) ? 'this-checkout' : 'other-checkouts',
        ...(processes.length > 0 ? { remainingProcesses: processes } : {}),
        ...(processes.length > 0 && unattributed > 0 ? { remainingWithoutProcess: unattributed } : {}) }
}

// Sleep stops the stack only when this checkout is its last holder; otherwise it gives up this
// checkout's hold and leaves the stack running for the others. Every step reads the stack as it is
// now, so a sleep that was interrupted is finished by running it again.
async function sleepWithContext(context: LifecycleRunContext, adapters: SleepCommandAdapters): Promise<SleepCommandResult> {
    const reaped = await releaseDeadSessionHolders({
        namespace: context.namespace, stackId: context.stackId,
        successor: { holderId: context.holderId, checkoutId: context.checkoutId },
        now: new Date().toISOString(), observe: (pid) => observeProcessStart(pid, processHost(adapters.execute)),
    })
    if (reaped.kind === 'refusal') return forwardedRefusal(reaped.diagnostics)
    const unheld = await unheldStack(context)
    if (unheld) return unheld
    const retained = await observeRetainedPortFamily({
        namespace: context.namespace,
        stackId: context.stackId,
        holderId: context.holderId,
        checkoutId: context.checkoutId,
        config: 'recorded',
    })
    // A session whose up refused gave its hold back already; its closing sleep has nothing of its
    // own to release, and refusing it read as a conflict with the sessions that do hold the stack.
    // Run from a terminal, the same sleep must still say who keeps the stack running.
    const holders = retained.kind === 'complete' ? undefined : await coordinationHolders(context)
    if (holders && holders.length > 0 && !holders.some(({ holderId }) => holderId === context.holderId)) return {
        kind: 'complete', status: 0,
        diagnostics: [{ severity: 'warning', code: ENVIRONMENT_CODES.CLAIM_CO_TENANT, message: liveHolderMessage(holders), target: context.stackId }],
        result: { stackId: context.stackId, change: 'not-held' },
    }
    if (retained.kind !== 'complete') return lifecycleRefusal(
        retained.diagnostics[0]?.code ?? ENVIRONMENT_CODES.LIFECYCLE_EVIDENCE_INVALID,
        retained.diagnostics[0]?.message ?? 'retained port authority is unavailable',
        retained.diagnostics[0]?.target ?? context.stackId,
    )
    const entrypoints = deriveEntrypoints({
        lease: retained.lease,
    })
    if (entrypoints.kind !== 'complete') return lifecycleRefusal(
        entrypoints.diagnostics[0]?.code ?? ENVIRONMENT_CODES.LIFECYCLE_EVIDENCE_INVALID,
        entrypoints.diagnostics[0]?.message ?? 'entrypoint authority is unavailable',
        entrypoints.diagnostics[0]?.target ?? context.stackId,
    )
    const ports = await projectRetainedPortFamilyResult({ retainedResult: retained, entrypointResult: entrypoints })
    if (!ports) return lifecycleRefusal(
        ENVIRONMENT_CODES.LIFECYCLE_EVIDENCE_INVALID,
        'retained port projection is unavailable',
        context.stackId,
    )
    const result = await adapters.withRuntimeReadiness(context, async (runtime): Promise<SleepCommandResult> => {
        if (ports.ownership.holderCount > 1) {
            const released = await releasePortFamily({
                namespace: context.namespace,
                stackId: context.stackId,
                requesterId: context.holderId,
                holderId: context.holderId,
                now: new Date().toISOString(),
            })
            if (released.kind !== 'complete' || released.change !== 'retained') return lifecycleRefusal(
                ENVIRONMENT_CODES.CLAIM_CO_TENANT,
                'shared lifecycle ownership changed before release',
                context.stackId,
            )
            return {
                kind: 'complete', status: 0, diagnostics: [],
                result: { stackId: context.stackId, change: 'retained', ...await remainingHolders(context) },
            }
        }
        const stopped = await stopRuntime({ topology: runtime.topology, execute: (step) => adapters.execute(step) })
        if (stopped.kind !== 'stopped') return lifecycleRefusal(ENVIRONMENT_CODES.EXECUTION_STEP_FAILED,
            `the stack could not be stopped: ${stopped.reason}`, context.stackId,
            `fix what the message names, then run \`${cockpitCommand('sleep', { config: context.source.path })}\` again`)
        const invalidated = await invalidateCompletedLifecycle(context, 'sleep')
        if (invalidated) return invalidated
        const released = await releaseStoppedStack({ namespace: context.namespace, stackId: context.stackId, holderId: context.holderId })
        if (released.kind !== 'complete') return forwardedRefusal(released.diagnostics)
        return {
            kind: 'complete', status: 0, diagnostics: [],
            result: { stackId: context.stackId, change: 'stopped' },
        }
    }, ports, forwardedRefusal, 'teardown')
    return result ?? lifecycleRefusal(
        ENVIRONMENT_CODES.LIFECYCLE_EVIDENCE_INVALID,
        'runtime readiness authority is unavailable',
        context.stackId,
    )
}
