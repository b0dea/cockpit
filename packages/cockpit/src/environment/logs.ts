import { randomBytes } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { composeProjectDirectory } from './compose-topology.js'
import { authenticatedExecutionOutcome, type ExecuteProbeOutcome } from '../environment-exec/execute.js'
import { snapshotExecutionStep, type ExecutionFailureCode, type ExecutionStep, type StackId, RefusalError } from './contract.js'
import { consumeRuntimeServiceFailureForLogs, consumeRuntimeServiceObservationForFailureLogs, type RuntimeServiceFailureEvidence, type RuntimeServiceFailureLogContext, type RuntimeServiceObservation } from './runtime.js'
import { redactSensitiveMessage } from './sensitive.js'
import { exactKeys } from '../exact-keys.js'

const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/

function validInstant(value: string): boolean {
    const match = RFC3339.exec(value)
    if (match === null) return false
    const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number)
    const calendar = new Date(`${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}Z`)
    if (Number.isNaN(calendar.valueOf()) || calendar.getUTCFullYear() !== year || calendar.getUTCMonth() + 1 !== month
        || calendar.getUTCDate() !== day || calendar.getUTCHours() !== hour || calendar.getUTCMinutes() !== minute
        || calendar.getUTCSeconds() !== second) return false
    if (match[8] !== 'Z') {
        const offsetHour = Number(match[10]); const offsetMinute = Number(match[11])
        if (offsetHour > 14 || offsetMinute > 59 || (offsetHour === 14 && offsetMinute !== 0)) return false
    }
    return Number.isFinite(Date.parse(value))
}

function captureOwnValues(value: unknown, keys: readonly string[]): Readonly<Record<string, unknown>> | undefined {
    if (value === null || typeof value !== 'object' || Array.isArray(value) || !exactKeys(value, keys)) return undefined
    const captured: Record<string, unknown> = {}
    for (const key of keys) captured[key] = (value as Record<string, unknown>)[key]
    return captured
}

export interface FailureLogRequest {
    readonly evidence: RuntimeServiceObservation | RuntimeServiceFailureEvidence
    readonly tail: number
    readonly timeoutMs: number
    readonly outputLimitBytes: number
}

export type FailureLogPlan = {
    readonly kind: 'planned'
    readonly step: ExecutionStep
    /** The service evidence the logs are read for; its observation window bounds every admitted record. */
    readonly evidence: RuntimeServiceObservation | RuntimeServiceFailureLogContext
    /** Read for a service that failed before it was observed running. */
    readonly early: boolean
}
    | { readonly kind: 'unavailable'; readonly reason: string }

function unavailableFailurePlan(): FailureLogPlan {
    return { kind: 'unavailable', reason: 'failure logs are unavailable' }
}

function composeFailurePrefix(context: RuntimeServiceFailureLogContext): readonly string[] | undefined {
    const prefix = context.composeArgvPrefix
    if (!Array.isArray(prefix) || prefix.length < 7 || prefix[0] !== 'compose'
        || prefix[1] !== '--project-directory'
        // A rendered stack runs from the cockpit root, a cockpit's own files from the first one's directory.
        || prefix[2] !== context.cwd && (context.paths.length === 0 || prefix[2] !== composeProjectDirectory(context.cwd, context.paths))) return undefined
    const options: (readonly [string, string])[] = []
    for (let index = 3; index < prefix.length; index += 2) options.push([prefix[index]!, prefix[index + 1]!])
    // As composeArgv writes them: every Compose file, then the env files, the project and the active profiles.
    const files = options.filter(([option]) => option === '--file' || option === '--env-file')
    if (!isDeepStrictEqual(files.map(([, path]) => path), [...context.paths])) return undefined
    const [project, ...profiles] = options.slice(files.length)
    return isDeepStrictEqual(project, ['--project-name', context.projectName]) && profiles.every(([option]) => option === '--profile') ? prefix : undefined
}

export function planFailureLogs(input: FailureLogRequest): FailureLogPlan {
    try {
        const captured = captureOwnValues(input, ['evidence', 'tail', 'timeoutMs', 'outputLimitBytes'])
        const evidenceInput = captured?.evidence as RuntimeServiceObservation | RuntimeServiceFailureEvidence | undefined
        const tail = captured?.tail
        const timeoutMs = captured?.timeoutMs
        const outputLimitBytes = captured?.outputLimitBytes
        if (!Number.isInteger(tail) || (tail as number) < 0 || (tail as number) > 100_000
            || !Number.isInteger(timeoutMs) || (timeoutMs as number) <= 0 || (timeoutMs as number) > 300_000
            || !Number.isInteger(outputLimitBytes) || (outputLimitBytes as number) <= 0 || (outputLimitBytes as number) > 16_777_216) {
            return unavailableFailurePlan()
        }
        const failureContext = evidenceInput ? consumeRuntimeServiceFailureForLogs(evidenceInput as RuntimeServiceFailureEvidence) : undefined
        const observationContext = failureContext || !evidenceInput
            ? undefined
            : consumeRuntimeServiceObservationForFailureLogs(evidenceInput as RuntimeServiceObservation)
        const context = failureContext ?? observationContext
        if (!context) return unavailableFailurePlan()
        const evidence = failureContext ?? observationContext!.observation
        const containerId = evidence.containerId
        const composePrefix = failureContext && containerId === null ? composeFailurePrefix(failureContext) : undefined
        if (failureContext && containerId === null && !composePrefix) return unavailableFailurePlan()
        const argv = containerId === null ? [
            context.executable.canonicalPath,
            ...composePrefix!,
            'logs',
            '--no-color',
            '--no-log-prefix',
            '--timestamps',
            '--since',
            evidence.observationWindow.startedAt,
            '--until',
            evidence.observationWindow.expiresAt,
            '--tail',
            String(tail),
            '--follow=false',
            '--',
            evidence.service,
        ] : [
            context.executable.canonicalPath,
            'container',
            'logs',
            '--follow=false',
            '--timestamps',
            '--since',
            evidence.observationWindow.startedAt,
            '--until',
            evidence.observationWindow.expiresAt,
            '--tail',
            String(tail),
            evidence.containerId,
        ] as readonly [string, ...string[]]
        const executableConsumedFile = {
            path: context.executable.canonicalPath,
            sha256: context.executable.sha256,
            maxBytes: 536_870_912,
            argvIndexes: [0],
            executable: true,
            executionMode: context.executable.executionMode,
        }
        const inheritedConsumedFiles = failureContext && containerId === null
            ? failureContext.consumedFiles
            : []
        const consumedFiles = inheritedConsumedFiles.some(({ path }) => path === context.executable.canonicalPath)
            ? inheritedConsumedFiles
            : [executableConsumedFile, ...inheritedConsumedFiles]
        const step = snapshotExecutionStep({
            id: `runtime:failure-logs:${containerId ?? `${evidence.projectName}:${evidence.service}`}`,
            argv,
            argv0: context.executable.invocationPath,
            cwd: context.cwd,
            env: context.env,
            timeoutMs: timeoutMs as number,
            stdoutLimitBytes: outputLimitBytes as number,
            stderrLimitBytes: Math.min(outputLimitBytes as number, 65_536),
            paths: failureContext && containerId === null ? failureContext.paths : [],
            ports: [],
            labels: {
                stackId: evidence.stackId,
                configSha256: evidence.configSha256,
                batchId: evidence.batchId,
                ...(containerId === null ? {} : { containerId }),
                service: evidence.service,
                runtimeVersion: evidence.runtimeVersion,
                composeVersion: evidence.composeVersion,
                executableSha256: evidence.executableSha256,
                projectName: evidence.projectName,
                since: evidence.observationWindow.startedAt,
                until: evidence.observationWindow.expiresAt,
                follow: 'false',
                issuanceId: randomBytes(32).toString('hex'),
            },
            expected: [],
            consumedFiles,
            filesystemChecks: failureContext && containerId === null ? failureContext.filesystemChecks : [],
            compensation: [],
        })
        if (!step) return unavailableFailurePlan()
        return { kind: 'planned', step, evidence, early: failureContext !== undefined }
    } catch {
        // Any throw while building the plan yields the unavailable plan; log content and executor errors can echo secrets.
        return unavailableFailurePlan()
    }
}

export type LogExecution = ExecuteProbeOutcome
export type LogRecord = Readonly<{
    stackId: StackId
    configSha256: string
    batchId: string
    containerId: string
    service: string
    runtimeVersion: string
    executableSha256: string
    timestamp: string
    message: string
    stream: 'stdout' | 'stderr'
}>

// Early-failure logs come from `docker compose logs`, which writes a container's stdout and stderr
// to one stream, so which one a line came from is not observable and is not claimed.
export type EarlyFailureLogRecord = Readonly<Omit<LogRecord, 'containerId' | 'stream'> & { containerId: null; stream: 'combined' }>
export type FailureLogRecord = LogRecord | EarlyFailureLogRecord

export type FailureLogAdmission =
    | { readonly kind: 'complete'; readonly records: readonly FailureLogRecord[] }
    | { readonly kind: 'unavailable'; readonly records: readonly FailureLogRecord[] }
    | { readonly kind: 'unavailable'; readonly code: ExecutionFailureCode; readonly service: string; readonly records: readonly FailureLogRecord[] }

export function admitFailureLogs(input: {
    readonly plan: FailureLogPlan
    readonly outcome: ExecuteProbeOutcome
}): FailureLogAdmission {
    const unavailable = () => ({ kind: 'unavailable' as const, records: [] as readonly FailureLogRecord[] })
    try {
        const captured = captureOwnValues(input, ['plan', 'outcome'])
        const plan = captured?.plan as FailureLogPlan | undefined
        const suppliedOutcome = captured?.outcome as ExecuteProbeOutcome | undefined
        if (!plan || plan.kind !== 'planned') return unavailable()
        const contract = plan
        const outcome = suppliedOutcome ? authenticatedExecutionOutcome(suppliedOutcome, contract.step) : undefined
        if (!outcome) return unavailable()
        if (outcome.kind !== 'complete') {
            if (contract.early) return {
                kind: 'unavailable' as const,
                code: outcome.code,
                service: contract.evidence.service,
                records: [] as readonly FailureLogRecord[],
            }
            return unavailable()
        }
        if (outcome.stdout.byteLength + outcome.stderr.byteLength > contract.step.stdoutLimitBytes) return unavailable()
        const windowStart = Date.parse(contract.evidence.observationWindow.startedAt)
        const windowEnd = Date.parse(contract.evidence.observationWindow.expiresAt)
        const windowStartNanoseconds = instantNanoseconds(contract.evidence.observationWindow.startedAt)
        const windowEndNanoseconds = instantNanoseconds(contract.evidence.observationWindow.expiresAt)
        const receiptStart = Date.parse(outcome.receipt.startedAt)
        const receiptEnd = Date.parse(outcome.receipt.finishedAt)
        const now = Date.now()
        if (!validInstant(outcome.receipt.startedAt) || !validInstant(outcome.receipt.finishedAt)
            || windowStart > receiptStart || receiptStart > receiptEnd || receiptEnd > now || receiptEnd > windowEnd
            || now < windowStart || now > windowEnd) return unavailable()
        const records: FailureLogRecord[] = []
        for (const [stream, output] of [['stdout', outcome.stdout], ['stderr', outcome.stderr]] as const) {
            const text = new TextDecoder('utf-8', { fatal: true }).decode(output)
            for (const line of text.split('\n').filter(Boolean)) {
                const match = line.match(/^(\S+)\s+(.*)$/)
                if (!match || !validInstant(match[1])) return unavailable()
                const timestamp = instantNanoseconds(match[1])
                if (timestamp < windowStartNanoseconds || timestamp > windowEndNanoseconds) return unavailable()
                const message = redactSensitiveMessage(match[2])
                if (message === undefined) return unavailable()
                records.push({
                    stackId: contract.evidence.stackId,
                    configSha256: contract.evidence.configSha256,
                    batchId: contract.evidence.batchId,
                    containerId: contract.evidence.containerId,
                    service: contract.evidence.service,
                    runtimeVersion: contract.evidence.runtimeVersion,
                    executableSha256: contract.evidence.executableSha256,
                    timestamp: match[1],
                    message,
                    stream: contract.evidence.containerId === null ? 'combined' : stream,
                } as FailureLogRecord)
            }
        }
        records.sort((left, right) => compareInstants(left.timestamp, right.timestamp)
            || (left.stream === right.stream ? 0 : left.stream === 'stdout' ? -1 : 1))
        return { kind: 'complete', records }
    } catch {
        // Any throw while parsing yields unavailable; log content and parser errors can echo secrets.
        return unavailable()
    }
}

const FAILURE_LOG_EXCERPT_LINES = 10
const FAILURE_LOG_LINE_CHARACTERS = 240

/**
 * The bounded message a failed service's diagnostic carries. A restart policy replays the same crash
 * on every start, which filled the excerpt with one line repeated; each distinct line is shown once,
 * where it last occurred, with its count. A line is labelled with its stream only when the runtime
 * reported which stream it was.
 */
export function failureLogExcerpt(service: string, records: readonly FailureLogRecord[]): string {
    const distinct = new Map<string, { stream: FailureLogRecord['stream']; message: string; count: number }>()
    for (const { stream, message } of records) {
        const key = `${stream}\0${message}`
        const seen = distinct.get(key)
        distinct.delete(key)
        distinct.set(key, { stream, message, count: (seen?.count ?? 0) + 1 })
    }
    const lines = [...distinct.values()]
    const shown = lines.slice(-FAILURE_LOG_EXCERPT_LINES).map(({ stream, message, count }) => {
        const characters = [...message]
        const text = `${characters.slice(0, FAILURE_LOG_LINE_CHARACTERS).join('')}${characters.length > FAILURE_LOG_LINE_CHARACTERS ? '…' : ''}`
        return `${stream === 'combined' ? '' : `${stream}: `}${text}${count > 1 ? ` (${count} times)` : ''}`
    })
    const count = `${records.length} log line${records.length === 1 ? '' : 's'}`
    return `service ${service} wrote ${count} before it failed${lines.length > shown.length ? `; the last ${shown.length} distinct` : ''}: ${shown.join(' | ')}`
}

function instantNanoseconds(value: string): bigint {
    const match = RFC3339.exec(value)
    if (match === null) throw new RefusalError('invalid timestamp')
    const baseMilliseconds = Date.parse(`${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}Z`)
    if (!Number.isFinite(baseMilliseconds)) throw new RefusalError('invalid timestamp')
    const fraction = BigInt((match[7] ?? '').padEnd(9, '0') || '0')
    const offsetMagnitude = match[8] === 'Z' ? 0n : BigInt((Number(match[10]) * 60 + Number(match[11])) * 60)
    const offsetSeconds = match[9] === '-' ? -offsetMagnitude : offsetMagnitude
    return (BigInt(baseMilliseconds / 1_000) - offsetSeconds) * 1_000_000_000n + fraction
}

function compareInstants(left: string, right: string): number {
    const leftNanoseconds = instantNanoseconds(left)
    const rightNanoseconds = instantNanoseconds(right)
    return leftNanoseconds < rightNanoseconds ? -1 : leftNanoseconds > rightNanoseconds ? 1 : 0
}
