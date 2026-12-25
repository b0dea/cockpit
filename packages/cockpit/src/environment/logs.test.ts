import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { executeProbe } from '../environment-exec/execute.js'
import type { ExecutionStep } from './contract.js'
import { runServiceLogs } from './application/services.js'
import { stackId, cockpitId, checkoutId } from './identity.js'
import { admitFailureLogs, failureLogExcerpt, planFailureLogs, type FailureLogRecord } from './logs.js'
import {
    admitRuntimeServiceHealth,
    startRuntimeService,
    createRuntimeAdapter,
    observeRuntimeTopology,
    type RuntimeAdapterAuthority,
    type RuntimeObservationWindow,
    type RuntimeServiceFailureEvidence,
    type RuntimeServiceObservation,
    type RuntimeTopologyEvidence,
} from './runtime.js'

const sha = (value: string) => createHash('sha256').update(value).digest('hex')
const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
const stack = stackId({ cockpitId: cockpitId({ name: 'synthetic', mainCheckoutPath: '/tmp/main' }), checkoutId: checkoutId({ checkoutPath: '/tmp/work' }), variant: { kind: 'shared' } })
const configSha256 = sha('config')
const failureBatchId = sha('failure log batch')
const failureContainerId = sha('failure log container')
const composeSource = 'services: {}'
const runtimeDirectory = mkdtempSync(join(tmpdir(), 'cockpit-log-runtime-'))
const runtimeInvocationPath = join(runtimeDirectory, 'docker')
const composePath = join(runtimeDirectory, 'compose.yml')
const composeOverridePath = join(runtimeDirectory, 'compose.override.yml')
const composeOverrideSource = 'services:\n  api: {}'
writeFileSync(composePath, composeSource)
writeFileSync(composeOverridePath, composeOverrideSource)
afterAll(() => rmSync(runtimeDirectory, { recursive: true, force: true }))
const input = {
    runtimeVersion: '27.1.2', composeVersion: '2.29.2',
    composeFiles: [{ reference: 'compose.yml', canonicalPath: composePath, source: composeSource, sha256: sha(composeSource) }],
}

let failureRuntimeIndex = 0
let observedTopology: RuntimeTopologyEvidence
async function failureEvidence(logTimestamp = new Date().toISOString(), logOutput?: string, errorOutput = '', state = 'running', health = '', fixture?: {
    readonly path: string
    readonly observationWindow: RuntimeObservationWindow
}): Promise<RuntimeServiceObservation> {
    const observationWindow: RuntimeObservationWindow = fixture?.observationWindow ?? {
        startedAt: new Date(Date.now() - 10_000).toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }
    const path = fixture?.path ?? join(runtimeDirectory, `failure-runtime-${failureRuntimeIndex++}`)
    const topology = JSON.stringify({ services: { api: { ...(health === '' ? {} : { healthcheck: { test: ['CMD', 'true'] } }), labels: {
        'dev.b0dea.cockpit.stack-id': stack,
        'dev.b0dea.cockpit.config-sha256': configSha256,
    } } } })
    const container = {
        ID: failureContainerId,
        Name: 'synthetic-api-1',
        Project: 'synthetic',
        Service: 'api',
        State: state,
        Health: health,
        ExitCode: 0,
        Labels: `com.docker.compose.project=synthetic,com.docker.compose.service=api,dev.b0dea.cockpit.config-sha256=${configSha256},dev.b0dea.cockpit.stack-id=${stack}`,
    }
    const status = JSON.stringify({ ...Object.fromEntries(Object.entries(container).filter(([name]) => name !== 'Labels')), ID: container.ID.slice(0, 12) })
    const inspected = JSON.stringify({
        ID: container.ID,
        State: container.State,
        Health: container.Health,
        Labels: Object.fromEntries(container.Labels.split(',').map((item) => item.split('='))),
        Mounts: [],
        Ports: {},
    })
    const source = `#!/bin/sh
has_argument() {
  expected=$1
  shift
  [ "$0" = "$expected" ] && return 0
  for argument do
    [ "$argument" = "$expected" ] && return 0
  done
  return 1
}
if has_argument config "$@"; then printf '%s' ${shellQuote(topology)}
elif has_argument up "$@"; then :
elif has_argument --quiet "$@"; then printf '%s' ${shellQuote(`${failureContainerId}\n`)}
elif has_argument ps "$@"; then printf '%s' ${shellQuote(status)}
elif has_argument inspect "$@"; then printf '%s' ${shellQuote(inspected)}
elif has_argument logs "$@"; then
  printf '%s' ${shellQuote(logOutput ?? `${logTimestamp} password=failure-canary\n`)}
  printf '%s' ${shellQuote(errorOutput)} >&2
else exit 7
fi
`
    writeFileSync(path, source)
    chmodSync(path, 0o755)
    const executable = { canonicalPath: path, invocationPath: runtimeInvocationPath, sha256: sha(source), executionMode: 'verified-path' as const }
    const runtime = createRuntimeAdapter({
        runtime: { name: 'docker', version: input.runtimeVersion, executableSha256: executable.sha256 },
        composeVersion: input.composeVersion,
        executable,
        operation: 'validate',
        cwd: runtimeDirectory,
        composeFiles: input.composeFiles,
        projectName: 'synthetic',
        env: { PATH: process.env.PATH ?? '/usr/bin' },
        ports: [],
        labels: { stackId: stack, configSha256, batchId: failureBatchId },
        timeoutMs: 10_000,
        stackId: stack,
        coldStartLimitMillis: 60_000,
        expectedMountSources: [],
    })
    if (runtime.kind !== 'preview') throw new Error(runtime.diagnostics[0]?.message ?? 'runtime fixture refused')
    const topologyResult = await observeRuntimeTopology({ runtimePlan: runtime.plan, stackId: stack, configSha256, batchId: failureBatchId, observationWindow, execute: executeProbe })
    if (topologyResult.kind !== 'complete') throw new Error(topologyResult.reason)
    observedTopology = topologyResult.topology
    const observed = await startRuntimeService({ topology: topologyResult.topology, service: 'api', execute: executeProbe })
    if (observed.kind !== 'observed') throw new Error('failure log fixture service observation failed')
    return observed.observation
}

async function earlyFailureEvidence(
    logOutput: string,
    logsExit = 0,
    composeFiles = input.composeFiles,
    authority?: RuntimeAdapterAuthority,
    activeProfiles?: readonly string[],
): Promise<RuntimeServiceFailureEvidence> {
    const observationWindow: RuntimeObservationWindow = {
        startedAt: new Date(Date.now() - 10_000).toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }
    const path = join(runtimeDirectory, `early-failure-runtime-${failureRuntimeIndex++}`)
    const topology = JSON.stringify({ services: { api: { ...activeProfiles ? { profiles: activeProfiles } : {}, labels: {
        'dev.b0dea.cockpit.stack-id': stack,
        'dev.b0dea.cockpit.config-sha256': configSha256,
    } } } })
    const source = `#!/bin/sh
has_argument() {
  expected=$1
  shift
  [ "$0" = "$expected" ] && return 0
  for argument do
    [ "$argument" = "$expected" ] && return 0
  done
  return 1
}
if has_argument config "$@"; then printf '%s' ${shellQuote(topology)}
elif has_argument up "$@"; then exit 7
elif has_argument logs "$@"; then
  printf '%s' ${shellQuote(logOutput)}
  exit ${logsExit}
else exit 7
fi
`
    writeFileSync(path, source)
    chmodSync(path, 0o755)
    const executable = { canonicalPath: path, invocationPath: runtimeInvocationPath, sha256: sha(source), executionMode: 'verified-path' as const }
    const runtime = createRuntimeAdapter({
        runtime: { name: 'docker', version: input.runtimeVersion, executableSha256: executable.sha256 },
        composeVersion: input.composeVersion,
        executable,
        operation: 'validate',
        cwd: runtimeDirectory,
        composeFiles,
        projectName: 'synthetic',
        env: { PATH: process.env.PATH ?? '/usr/bin' },
        ports: [],
        labels: { stackId: stack, configSha256, batchId: failureBatchId },
        timeoutMs: 10_000,
        stackId: stack,
        coldStartLimitMillis: 60_000,
        expectedMountSources: [],
        ...activeProfiles ? { activeProfiles } : {},
    }, authority)
    if (runtime.kind !== 'preview') throw new Error(runtime.diagnostics[0]?.message ?? 'runtime fixture refused')
    const topologyResult = await observeRuntimeTopology({ runtimePlan: runtime.plan, stackId: stack, configSha256, batchId: failureBatchId, observationWindow, execute: executeProbe })
    if (topologyResult.kind !== 'complete') throw new Error(topologyResult.reason)
    const failure = await startRuntimeService({ topology: topologyResult.topology, service: 'api', execute: executeProbe })
    if (failure.kind !== 'failure' || !failure.logs) throw new Error('failure log fixture start failure has no evidence')
    return failure.logs
}

describe('authenticated failure logs', () => {
    // A restart policy replays one crash per start: the excerpt showed the same line four times, and
    // labelled Compose's merged output as stdout.
    it('shows each distinct failure line once with its count and claims a stream only when one was observed', () => {
        const line = (stream: FailureLogRecord['stream'], message: string) => ({ stream, message }) as FailureLogRecord
        const crash = [line('stdout', 'listening'), ...Array.from({ length: 4 }, () => line('stderr', 'Error: boom'))]
        expect(failureLogExcerpt('api', crash)).toBe('service api wrote 5 log lines before it failed: stdout: listening | stderr: Error: boom (4 times)')
        expect(failureLogExcerpt('api', [line('combined', 'Error: boom'), line('combined', 'Error: boom')]))
            .toBe('service api wrote 2 log lines before it failed: Error: boom (2 times)')
    })

    const bounds = { tail: 50, timeoutMs: 5_000, outputLimitBytes: 4_096 }

    it('targets one full admitted container with explicit finite bounds', async () => {
        const evidence = await failureEvidence()
        const plan = planFailureLogs({ evidence, ...bounds })
        expect(plan.kind).toBe('planned')
        if (plan.kind !== 'planned') throw new Error(`expected a log plan: ${JSON.stringify(plan)}`)
        expect(plan.step.argv).toEqual([
            plan.step.argv[0],
            'container',
            'logs',
            '--follow=false',
            '--timestamps',
            '--since',
            evidence.observationWindow.startedAt,
            '--until',
            evidence.observationWindow.expiresAt,
            '--tail',
            '50',
            failureContainerId,
        ])
        expect(plan.step).toEqual(expect.objectContaining({ timeoutMs: 5_000, stdoutLimitBytes: 4_096 }))
        expect(plan.step.argv.join(' ')).not.toContain('api')

        const outcome = await executeProbe(plan.step)
        const admitted = admitFailureLogs({ plan, outcome })
        expect(admitted).toEqual({
            kind: 'complete',
            records: [expect.objectContaining({ containerId: failureContainerId, service: 'api', stream: 'stdout', message: 'password=[redacted]' })],
        })
        expect(JSON.stringify(admitted)).not.toContain('failure-canary')
        expect(planFailureLogs({ evidence, ...bounds }).kind).toBe('unavailable')
    })

    it('targets an authenticated service when startup failed before a container identity existed', async () => {
        const timestamp = new Date().toISOString()
        const composeFiles = [
            ...input.composeFiles,
            { reference: 'compose.override.yml', canonicalPath: composeOverridePath, source: composeOverrideSource, sha256: sha(composeOverrideSource) },
        ]
        const evidence = await earlyFailureEvidence(`${timestamp} startup failed\n`, 0, composeFiles)
        const plan = planFailureLogs({ evidence, ...bounds })
        expect(plan.kind).toBe('planned')
        if (plan.kind !== 'planned') throw new Error(`expected a log plan: ${JSON.stringify(plan)}`)
        expect(plan.step.argv).toEqual([
            plan.step.argv[0],
            'compose',
            '--project-directory',
            runtimeDirectory,
            '--file',
            composePath,
            '--file',
            composeOverridePath,
            '--project-name',
            'synthetic',
            'logs',
            '--no-color',
            '--no-log-prefix',
            '--timestamps',
            '--since',
            plan.step.labels.since,
            '--until',
            plan.step.labels.until,
            '--tail',
            '50',
            '--follow=false',
            '--',
            'api',
        ])
        expect(plan.step.argv.slice(-2)).toEqual(['--', 'api'])
        expect(plan.step.argv).not.toContain('container')
        expect(plan.step.env.COMPOSE_DISABLE_ENV_FILE).toBe('1')
        expect(plan.step.paths).toEqual([composePath, composeOverridePath])
        expect(plan.step.consumedFiles.map(({ path, argvIndexes }) => [path, argvIndexes])).toEqual([
            [plan.step.argv[0], [0]],
            [composePath, [5]],
            [composeOverridePath, [7]],
        ])
        expect(plan.step.filesystemChecks).toEqual([])

        const admitted = admitFailureLogs({ plan, outcome: await executeProbe(plan.step) })
        expect(admitted).toEqual({
            kind: 'complete',
            records: [expect.objectContaining({ containerId: null, service: 'api', stream: 'combined', message: 'startup failed' })],
        })

        // A cockpit's own Compose file inside a product repository runs from that repository.
        mkdirSync(join(runtimeDirectory, 'shop'), { recursive: true })
        const productPath = join(runtimeDirectory, 'shop', 'compose.yml')
        writeFileSync(productPath, composeSource)
        const product = await earlyFailureEvidence(`${timestamp} startup failed\n`, 0,
            [{ reference: 'shop/compose.yml', canonicalPath: productPath, source: composeSource, sha256: sha(composeSource) }],
            { ownComposeFiles: true, cockpitId: cockpitId({ name: 'synthetic', mainCheckoutPath: '/tmp/main' }), stackId: stack })
        const productPlan = planFailureLogs({ evidence: product, ...bounds })
        expect(productPlan.kind).toBe('planned')
        if (productPlan.kind !== 'planned') throw new Error(`expected a log plan: ${JSON.stringify(productPlan)}`)
        expect(productPlan.step.argv.slice(2, 4)).toEqual(['--project-directory', join(runtimeDirectory, 'shop')])
    })

    it('treats authenticated empty early-failure output as complete', async () => {
        const evidence = await earlyFailureEvidence('')
        const plan = planFailureLogs({ evidence, ...bounds })
        if (plan.kind !== 'planned') throw new Error(plan.reason)
        expect(admitFailureLogs({ plan, outcome: await executeProbe(plan.step) })).toEqual({ kind: 'complete', records: [] })
    })

    it('retains the authenticated Compose-file preconditions for early-failure logs', async () => {
        const composeFiles = [
            ...input.composeFiles,
            { reference: 'compose.override.yml', canonicalPath: composeOverridePath, source: composeOverrideSource, sha256: sha(composeOverrideSource) },
        ]
        const evidence = await earlyFailureEvidence('', 0, composeFiles)
        const plan = planFailureLogs({ evidence, ...bounds })
        if (plan.kind !== 'planned') throw new Error(plan.reason)
        writeFileSync(composeOverridePath, `${composeOverrideSource}\n# changed`)
        try {
            expect(admitFailureLogs({ plan, outcome: await executeProbe(plan.step) })).toEqual({
                kind: 'unavailable',
                code: 'EXECUTION_PRECONDITION_CHANGED',
                service: 'api',
                records: [],
            })
        } finally {
            writeFileSync(composeOverridePath, composeOverrideSource)
        }
    })

    it('reads the logs of a failed start under active profiles and declared env files', async () => {
        const envPath = join(runtimeDirectory, 'stack.env')
        const envSource = 'TOKEN=synthetic-value\n'
        writeFileSync(envPath, envSource)
        const evidence = await earlyFailureEvidence(`${new Date().toISOString()} it broke\n`, 0, input.composeFiles, {
            ownComposeFiles: true, cockpitId: cockpitId({ name: 'synthetic', mainCheckoutPath: '/tmp/main' }), stackId: stack,
            envFiles: [{ path: envPath, sha256: sha(envSource), names: ['TOKEN'], empty: [] }],
        }, ['jobs', 'mail'])
        const plan = planFailureLogs({ evidence, ...bounds })
        if (plan.kind !== 'planned') throw new Error(plan.reason)
        expect(plan.step.argv).toEqual(expect.arrayContaining(['--env-file', envPath, '--profile', 'jobs', '--profile', 'mail', 'logs']))
        expect(admitFailureLogs({ plan, outcome: await executeProbe(plan.step) })).toMatchObject({ kind: 'complete', records: [{ message: 'it broke' }] })
    })

    it('keeps early-failure log execution refusal named and service-scoped', async () => {
        const evidence = await earlyFailureEvidence('', 9)
        const plan = planFailureLogs({ evidence, ...bounds })
        if (plan.kind !== 'planned') throw new Error(plan.reason)
        expect(admitFailureLogs({ plan, outcome: await executeProbe(plan.step) })).toEqual({
            kind: 'unavailable',
            code: 'EXECUTION_STEP_FAILED',
            service: 'api',
            records: [],
        })
    })

    it('consumes early-failure evidence once and rejects copied evidence', async () => {
        const evidence = await earlyFailureEvidence('')
        expect(planFailureLogs({ evidence: { ...evidence } as never, ...bounds }).kind).toBe('unavailable')
        expect(planFailureLogs({ evidence, ...bounds }).kind).toBe('planned')
        expect(planFailureLogs({ evidence, ...bounds }).kind).toBe('unavailable')
    })

    it('accepts no caller-authored runtime, batch, service, or container identity', async () => {
        const evidence = await failureEvidence()
        for (const candidate of [
            structuredClone(evidence),
            { ...evidence, batchId: sha('caller batch') },
            { ...evidence, service: 'worker' },
            { ...evidence, containerId: sha('caller container') },
        ]) {
            expect(planFailureLogs({ evidence: candidate as never, ...bounds }).kind).toBe('unavailable')
        }
        expect(planFailureLogs({ evidence, ...bounds, follow: true } as never).kind).toBe('unavailable')
    })

    it.each([
        { tail: -1 },
        { tail: 100_001 },
        { timeoutMs: 0 },
        { timeoutMs: 300_001 },
        { outputLimitBytes: 0 },
        { outputLimitBytes: 16_777_217 },
    ])('rejects a missing or excessive finite bound %#', async (patch) => {
        const evidence = await failureEvidence()
        expect(planFailureLogs({ evidence, ...bounds, ...patch }).kind).toBe('unavailable')
    })

    it('admits only the outcome of the plan it was executed for', async () => {
        const first = planFailureLogs({ evidence: await failureEvidence(), ...bounds })
        const second = planFailureLogs({ evidence: await failureEvidence(), ...bounds })
        if (first.kind !== 'planned' || second.kind !== 'planned') throw new Error('failure log fixture refused')
        const outcome = await executeProbe(first.step)
        expect(admitFailureLogs({ plan: second, outcome }).kind).toBe('unavailable')
        expect(admitFailureLogs({
            plan: first,
            outcome: { kind: 'complete', stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) } as never,
        }).kind).toBe('unavailable')
    })

    it('binds same-window failure-log plans to distinct producer issuance', async () => {
        const timestamp = new Date().toISOString()
        const fixture = {
            path: join(runtimeDirectory, `failure-runtime-shared-${failureRuntimeIndex++}`),
            observationWindow: {
                startedAt: new Date(Date.now() - 10_000).toISOString(),
                expiresAt: new Date(Date.now() + 60_000).toISOString(),
            },
        }
        const first = planFailureLogs({ evidence: await failureEvidence(timestamp, undefined, '', 'running', '', fixture), ...bounds })
        const second = planFailureLogs({ evidence: await failureEvidence(timestamp, undefined, '', 'running', '', fixture), ...bounds })
        if (first.kind !== 'planned' || second.kind !== 'planned') throw new Error('failure log fixture refused')
        expect(first.step.labels.issuanceId).not.toBe(second.step.labels.issuanceId)
        const firstOutcome = await executeProbe(first.step)
        expect(admitFailureLogs({ plan: second, outcome: firstOutcome }).kind).toBe('unavailable')
        expect(admitFailureLogs({ plan: first, outcome: firstOutcome }).kind).toBe('complete')
        expect(admitFailureLogs({ plan: second, outcome: await executeProbe(second.step) }).kind).toBe('complete')
    })

    it('captures failure-log caller envelopes once', async () => {
        const evidence = await failureEvidence()
        const reads = { evidence: 0, tail: 0, timeout: 0, output: 0 }
        const plan = planFailureLogs({
            get evidence() { reads.evidence++; return evidence },
            get tail() { reads.tail++; return bounds.tail },
            get timeoutMs() { reads.timeout++; return bounds.timeoutMs },
            get outputLimitBytes() { reads.output++; return bounds.outputLimitBytes },
        })
        expect(plan.kind).toBe('planned')
        expect(reads).toEqual({ evidence: 1, tail: 1, timeout: 1, output: 1 })
        if (plan.kind !== 'planned') throw new Error(`expected a log plan: ${JSON.stringify(plan)}`)
        const outcome = await executeProbe(plan.step)
        let planReads = 0
        let outcomeReads = 0
        expect(admitFailureLogs({
            get plan() { planReads++; return plan },
            get outcome() { outcomeReads++; return outcome },
        }).kind).toBe('complete')
        expect({ planReads, outcomeReads }).toEqual({ planReads: 1, outcomeReads: 1 })
    })

    it('rejects a failure-log receipt completed in the future', async () => {
        const plan = planFailureLogs({ evidence: await failureEvidence(), ...bounds })
        if (plan.kind !== 'planned') throw new Error(plan.reason)
        const outcome = await executeProbe(plan.step)
        vi.useFakeTimers()
        vi.setSystemTime(Date.now() - 5_000)
        try {
            expect(admitFailureLogs({ plan, outcome }).kind).toBe('unavailable')
        } finally {
            vi.useRealTimers()
        }
    })

    it.each([
        ['outside window', '1970-01-01T00:00:00.000Z'],
        ['malformed timestamp prefix', 'not-a-timestamp'],
    ])('rejects %s records', async (_case, timestamp) => {
        const plan = planFailureLogs({ evidence: await failureEvidence(timestamp), ...bounds })
        if (plan.kind !== 'planned') throw new Error(plan.reason)
        expect(admitFailureLogs({ plan, outcome: await executeProbe(plan.step) }).kind).toBe('unavailable')
    })

    it('accepts separately timestamped multiline output and rejects an unframed continuation', async () => {
        const first = new Date().toISOString()
        const second = new Date(Date.now() + 1).toISOString()
        const framed = await failureEvidence(first, `${first} first line\n${second} second line\n`)
        const framedPlan = planFailureLogs({ evidence: framed, ...bounds })
        if (framedPlan.kind !== 'planned') throw new Error(framedPlan.reason)
        const admitted = admitFailureLogs({ plan: framedPlan, outcome: await executeProbe(framedPlan.step) })
        expect(admitted.kind === 'complete' && admitted.records.map(({ message }) => message)).toEqual(['first line', 'second line'])

        const unframed = await failureEvidence(first, `${first} first line\ncontinuation without timestamp\n`)
        const unframedPlan = planFailureLogs({ evidence: unframed, ...bounds })
        if (unframedPlan.kind !== 'planned') throw new Error(unframedPlan.reason)
        expect(admitFailureLogs({ plan: unframedPlan, outcome: await executeProbe(unframedPlan.step) }).kind).toBe('unavailable')
    })

    it('admits timestamped stderr-only logs with stream provenance', async () => {
        const timestamp = new Date().toISOString()
        const evidence = await failureEvidence(timestamp, '', `${timestamp} token=stderr-canary\n`)
        const plan = planFailureLogs({ evidence, ...bounds })
        if (plan.kind !== 'planned') throw new Error(plan.reason)
        expect(admitFailureLogs({ plan, outcome: await executeProbe(plan.step) })).toEqual({
            kind: 'complete',
            records: [expect.objectContaining({ stream: 'stderr', message: 'token=[redacted]' })],
        })
    })

    it('deterministically merges timestamped stdout and stderr records', async () => {
        const timestamp = new Date().toISOString()
        const evidence = await failureEvidence(timestamp, `${timestamp} stdout line\n`, `${timestamp} stderr line\n`)
        const plan = planFailureLogs({ evidence, ...bounds })
        if (plan.kind !== 'planned') throw new Error(plan.reason)
        const admitted = admitFailureLogs({ plan, outcome: await executeProbe(plan.step) })
        expect(admitted.kind === 'complete' && admitted.records.map(({ stream, message }) => [stream, message])).toEqual([
            ['stdout', 'stdout line'],
            ['stderr', 'stderr line'],
        ])
    })

    it('orders RFC3339Nano records at full precision before message text', async () => {
        const prefix = new Date().toISOString().slice(0, 19)
        const earlier = `${prefix}.000000001Z`
        const later = `${prefix}.000000009Z`
        const evidence = await failureEvidence(earlier, `${later} a-later\n${earlier} z-earlier\n`)
        const plan = planFailureLogs({ evidence, ...bounds })
        if (plan.kind !== 'planned') throw new Error(plan.reason)
        const admitted = admitFailureLogs({ plan, outcome: await executeProbe(plan.step) })
        expect(admitted.kind === 'complete' && admitted.records.map(({ message }) => message)).toEqual(['z-earlier', 'a-later'])
    })

    it('preserves source order for equal timestamps from the same stream', async () => {
        const timestamp = new Date().toISOString()
        const evidence = await failureEvidence(timestamp, `${timestamp} z-first\n${timestamp} a-second\n`)
        const plan = planFailureLogs({ evidence, ...bounds })
        if (plan.kind !== 'planned') throw new Error(plan.reason)
        const admitted = admitFailureLogs({ plan, outcome: await executeProbe(plan.step) })
        expect(admitted.kind === 'complete' && admitted.records.map(({ message }) => message)).toEqual(['z-first', 'a-second'])
    })

    it('rejects stdout and stderr that exceed the combined output cap', async () => {
        const timestamp = new Date().toISOString()
        const evidence = await failureEvidence(timestamp, `${timestamp} stdout\n`, `${timestamp} stderr\n`)
        const plan = planFailureLogs({ evidence, ...bounds, outputLimitBytes: 60 })
        if (plan.kind !== 'planned') throw new Error(plan.reason)
        expect(admitFailureLogs({ plan, outcome: await executeProbe(plan.step) }).kind).toBe('unavailable')
    })

    it('rejects malformed stderr framing', async () => {
        const timestamp = new Date().toISOString()
        const evidence = await failureEvidence(timestamp, `${timestamp} stdout line\n`, 'stderr without timestamp\n')
        const plan = planFailureLogs({ evidence, ...bounds })
        if (plan.kind !== 'planned') throw new Error(plan.reason)
        expect(admitFailureLogs({ plan, outcome: await executeProbe(plan.step) }).kind).toBe('unavailable')
    })

    it.each([
        ['unhealthy', 'running', 'unhealthy'],
        ['restarting', 'restarting', ''],
        ['exited', 'exited', ''],
    ])('plans authenticated failure logs for an observed %s container', async (_case, state, health) => {
        const observation = await failureEvidence(new Date().toISOString(), undefined, '', state, health)
        expect(planFailureLogs({ evidence: observation, ...bounds }).kind).toBe('planned')
    })

    it('does not accept copied or health-only evidence for the failure-log purpose', async () => {
        const observation = await failureEvidence()
        expect(planFailureLogs({ evidence: { ...observation } as never, ...bounds }).kind).toBe('unavailable')
        const health = admitRuntimeServiceHealth(observation)
        expect(health).toBeDefined()
        expect(planFailureLogs({ evidence: health as never, ...bounds }).kind).toBe('unavailable')
        expect(planFailureLogs({ evidence: observation, ...bounds }).kind).toBe('planned')

        const reverseOrder = await failureEvidence()
        expect(planFailureLogs({ evidence: reverseOrder, ...bounds }).kind).toBe('planned')
        expect(admitRuntimeServiceHealth(reverseOrder)).toBeDefined()
    })
})

describe('logs of one service', () => {
    const logs = async (output: string, errorOutput = '') => {
        await failureEvidence(undefined, output, errorOutput)
        const steps: ExecutionStep[] = []
        const outcome = await runServiceLogs({ configPath: '/synthetic/cockpit.toml', service: 'api', since: '15m', tail: 20 }, {
            observe: async () => ({ topology: observedTopology, completedServices: [], changedEnvFiles: [], recordContainer: async () => [] }),
            execute: async step => { steps.push(step); return executeProbe(step) },
            executeForeground: async () => { throw new Error('logs runs no foreground command') },
        })
        return { outcome, steps }
    }

    it('reads both streams of one Compose service in time order with secrets redacted', async () => {
        // Two lines of one instant keep the order they were written in, whatever they say.
        const { outcome, steps } = await logs('2026-09-07T00:00:02Z password=canary\n2026-09-07T00:00:02Z done\n', '2026-09-07T00:00:01Z listening\n')

        expect(outcome).toEqual({ kind: 'complete', status: 0, diagnostics: [], result: { service: 'api',
            lines: ['2026-09-07T00:00:01Z listening', '2026-09-07T00:00:02Z password=[redacted]', '2026-09-07T00:00:02Z done'] } })
        expect(steps.map(step => step.argv.slice(step.argv.indexOf('logs')))).toEqual(
            [['logs', '--no-color', '--no-log-prefix', '--timestamps', '--since', '15m', '--tail', '20', '--', 'api']])
    })

    it('shows nothing when one line cannot be redacted', async () => {
        const { outcome } = await logs('2026-09-07T00:00:01Z "credentials": {\n2026-09-07T00:00:02Z "value":"pretty-canary"\n')

        expect(outcome).toMatchObject({ kind: 'refusal', diagnostics: [{ code: 'EVIDENCE_UNAVAILABLE' }] })
        expect(JSON.stringify(outcome)).not.toContain('pretty-canary')
    })
})
