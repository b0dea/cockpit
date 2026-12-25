// Verbs on this checkout's own running stack: `ps`, `logs`, `restart`, `rebuild` and `exec`. Each
// reaches the stack through the topology its runtime readiness authenticated, so the agent never names
// the hashed Compose project, its files or its profiles, and every step is one the runtime owner plans.
import { constants as osConstants } from 'node:os'
import type { ExecuteProbeOutcome, ForegroundProcessInput, ForegroundProcessOutcome } from '../../environment-exec/execute.js'
import { cockpitCommand } from '../../fix-catalogue.js'
import { ENVIRONMENT_CODES, errorCause, forwardedRefusal, type EnvironmentCommandOutcome, type EnvironmentDiagnostic, type ExecutionStep, type LifecycleProgress } from '../contract.js'
import { DeclarationRefusalError, serviceNotDeclared } from '../declaration.js'
import {
    admitRuntimeServiceHealth,
    observeRuntimeServiceStates,
    planRuntimeServiceExec,
    planRuntimeServiceLogs,
    restartRuntimeService,
    runtimeServiceHealthShortfall,
    startRuntimeService,
    type RuntimeServiceState,
    type RuntimeTopologyEvidence,
} from '../runtime.js'
import { redactSensitiveMessage } from '../sensitive.js'
import { collectFailureLogs } from './lifecycle.js'
import { lifecycleRefusal } from './shared.js'

export interface ServiceObservation {
    readonly topology: RuntimeTopologyEvidence
    readonly completedServices: LifecycleProgress['completedServices']
    /** The `environment.env_files` whose content differs from what the stack started with. */
    readonly changedEnvFiles: readonly string[]
    /** Records the container a rebuild put in place of the one the stack was started with. */
    readonly recordContainer: (service: string, containerId: string) => Promise<readonly EnvironmentDiagnostic[]>
}

export interface ServiceCommandAdapters {
    readonly observe: (input: { readonly configPath: string }) => Promise<ServiceObservation>
    readonly execute: (step: ExecutionStep) => Promise<ExecuteProbeOutcome>
    readonly executeForeground: (input: ForegroundProcessInput) => Promise<ForegroundProcessOutcome>
}

async function observeStack(verb: string, configPath: string, adapters: ServiceCommandAdapters,
    service?: string): Promise<ServiceObservation | Extract<EnvironmentCommandOutcome<never>, { kind: 'refusal' }>> {
    let observed: ServiceObservation
    try {
        observed = await adapters.observe({ configPath })
    } catch (error) {
        if (error instanceof DeclarationRefusalError) return forwardedRefusal([error.diagnostic])
        return lifecycleRefusal(ENVIRONMENT_CODES.EVIDENCE_UNAVAILABLE,
            `${verb} could not reach this checkout's running stack: ${errorCause(error)}`, verb,
            `start the stack with ${cockpitCommand('up', { config: configPath })}, then rerun ${verb}`)
    }
    const declared = observed.topology.services.map(({ id }) => id)
    if (service !== undefined && !declared.includes(service)) {
        return forwardedRefusal([serviceNotDeclared(service, declared)])
    }
    return observed
}

export async function runServicePs(
    input: Readonly<{ configPath: string }>,
    adapters: ServiceCommandAdapters,
): Promise<EnvironmentCommandOutcome<Readonly<{ services: readonly RuntimeServiceState[] }>>> {
    const observed = await observeStack('ps', input.configPath, adapters)
    if ('kind' in observed) return observed
    const states = await observeRuntimeServiceStates({ topology: observed.topology, execute: adapters.execute })
    if (states.kind !== 'complete') return lifecycleRefusal(ENVIRONMENT_CODES.EVIDENCE_UNAVAILABLE,
        `the stack's service states are unavailable: ${states.reason}`, 'ps')
    return { kind: 'complete', status: 0, diagnostics: [], result: { services: states.services } }
}

/** `compose logs` for one service, with secrets redacted from each line. */
export async function runServiceLogs(
    input: Readonly<{ configPath: string; service: string; since: string; tail: number }>,
    adapters: ServiceCommandAdapters,
): Promise<EnvironmentCommandOutcome<Readonly<{ service: string; lines: readonly string[] }>>> {
    const observed = await observeStack('logs', input.configPath, adapters, input.service)
    if ('kind' in observed) return observed
    const unavailable = (reason: string) => lifecycleRefusal(ENVIRONMENT_CODES.EVIDENCE_UNAVAILABLE,
        `the logs of service ${input.service} are unavailable: ${reason}`, 'logs')
    const step = planRuntimeServiceLogs({ topology: observed.topology, service: input.service, since: input.since, tail: input.tail })
    if (!step) return unavailable('the stack topology is no longer current')
    const outcome = await adapters.execute(step)
    if (outcome.kind !== 'complete') return unavailable(`docker compose logs failed (${outcome.code}); --since takes a duration such as 15m or a timestamp, and a lower --tail reads less`)
    const rows: { timestamp: string; text: string }[] = []
    for (const line of [outcome.stdout, outcome.stderr].flatMap(output => new TextDecoder().decode(output).split('\n')).filter(Boolean)) {
        const [, timestamp = '', message = line] = /^(\d{4}-\S+) (.*)$/.exec(line) ?? []
        const redacted = redactSensitiveMessage(message)
        if (redacted === undefined) return unavailable('a line could not be redacted, so none are shown')
        rows.push({ timestamp, text: timestamp ? `${timestamp} ${redacted}` : redacted })
    }
    // Timestamps sort as text, which puts the two streams back in the order they were written; equal ones keep the order read.
    rows.sort((left, right) => left.timestamp < right.timestamp ? -1 : left.timestamp > right.timestamp ? 1 : 0)
    return { kind: 'complete', status: 0, diagnostics: [], result: { service: input.service, lines: rows.map(row => row.text) } }
}

/**
 * `restart` restarts the container in place; `rebuild` builds the service's image and replaces its
 * container, for a change baked into the image. Both then wait for the service as `up` does and
 * report its logs when it does not become healthy.
 */
export async function runServiceRestart(
    input: Readonly<{ configPath: string; service: string; verb: 'restart' | 'rebuild' }>,
    adapters: ServiceCommandAdapters,
): Promise<EnvironmentCommandOutcome<Readonly<{ service: string; containerId: string; change: 'restarted' | 'rebuilt' | 'reran' }>>> {
    const observed = await observeStack(input.verb, input.configPath, adapters, input.service)
    if ('kind' in observed) return observed
    if (observed.changedEnvFiles.length > 0) return forwardedRefusal([{
        severity: 'error', code: 'LIFECYCLE_PROGRESS_INVALID' satisfies typeof ENVIRONMENT_CODES.LIFECYCLE_PROGRESS_INVALID, target: observed.changedEnvFiles[0]!,
        message: `${observed.changedEnvFiles.join(', ')} changed since the stack started, so ${input.verb} would leave service ${input.service} and the others on different values`,
        fix: 'run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs down --config <your cockpit.toml>, then ./node_modules/@b00dea/cockpit/bin/cockpit.mjs up --config <your cockpit.toml>, so every service reads the file as it is now',
    }])
    const run = { topology: observed.topology, service: input.service, execute: adapters.execute }
    const outcome = input.verb === 'rebuild' ? await startRuntimeService({ ...run, rebuild: true }) : await restartRuntimeService(run)
    const evidence = outcome.kind === 'observed' ? admitRuntimeServiceHealth(outcome.observation) : undefined
    if (!evidence) {
        const reason = outcome.kind === 'observed' ? runtimeServiceHealthShortfall(outcome.observation)
            : outcome.kind === 'failure' ? outcome.reason : undefined
        const logs = await collectFailureLogs(outcome.kind === 'observed' ? outcome.observation
            : outcome.kind === 'failure' ? outcome.logs : undefined, input.service, adapters, input.configPath)
        return forwardedRefusal([
            { severity: 'error', code: ENVIRONMENT_CODES.LIFECYCLE_EVIDENCE_INVALID, target: input.service,
                message: `service ${input.service} did not become healthy after ${input.verb}${reason ? `: ${reason}` : ''}`,
                fix: `fix the error in the log excerpt, then rerun ${input.verb}` },
            ...logs])
    }
    const recorded = observed.completedServices.find(({ service }) => service === input.service)
    if (recorded && recorded.containerId !== evidence.containerId) {
        const refused = await observed.recordContainer(input.service, evidence.containerId)
        if (refused.length > 0) return forwardedRefusal(refused)
    }
    return { kind: 'complete', status: 0, diagnostics: [],
        result: { service: input.service, containerId: evidence.containerId, change: input.verb === 'rebuild' ? 'rebuilt' : evidence.state === 'exited' ? 'reran' : 'restarted' } }
}

// Like a session, a completed exec exits with its command's own status (128 plus the signal number
// when a signal ended it); a refused one exits 2, or 130 when cancelled.
type ServiceExecResult =
    | Readonly<{ kind: 'complete'; status: number; diagnostics: readonly EnvironmentDiagnostic[]; result: Readonly<{ exitCode: number; signal: NodeJS.Signals | null }> }>
    | Readonly<{ kind: 'refusal'; status: number; diagnostics: readonly EnvironmentDiagnostic[]; result: null }>

/**
 * Runs a command inside one service's container in the foreground. A command that exits nonzero
 * is the command's answer, not a cockpit failure, so its status passes through as `session` does.
 */
export async function runServiceExec(
    input: Readonly<{ configPath: string; service: string; argv: readonly [string, ...string[]]; tty: boolean }>,
    adapters: ServiceCommandAdapters,
): Promise<ServiceExecResult> {
    const observed = await observeStack('exec', input.configPath, adapters, input.service)
    if ('kind' in observed) return observed
    const planned = planRuntimeServiceExec({ topology: observed.topology, service: input.service, argv: input.argv, tty: input.tty })
    if (!planned) return lifecycleRefusal(ENVIRONMENT_CODES.EVIDENCE_UNAVAILABLE,
        `the command for service ${input.service} could not be planned from the stack's topology`, input.service)
    const child = await adapters.executeForeground(planned)
    if (child.kind === 'refusal') return { kind: 'refusal', status: child.code === ENVIRONMENT_CODES.EXECUTION_ABORTED ? 130 : 2, result: null,
        diagnostics: [{ severity: 'error', code: child.code, target: input.service,
            message: `the command in service ${input.service} could not be run to completion` }] }
    const signalNumber = child.signal ? osConstants.signals[child.signal] : undefined
    const status = signalNumber !== undefined ? 128 + signalNumber : child.exitCode
    return { kind: 'complete', status, diagnostics: status === 0 ? [] : [{
        severity: 'error', code: ENVIRONMENT_CODES.EXECUTION_STEP_FAILED, target: input.service,
        message: `the command in service ${input.service} ${child.signal ? `was terminated by ${child.signal}` : `exited with status ${child.exitCode}`}`,
    }], result: { exitCode: child.exitCode, signal: child.signal } }
}
