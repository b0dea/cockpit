import { createHash, randomUUID } from 'node:crypto'
import { type EvaluatorTool, type WorkGrading } from '../schema.js'
import { sha256Hex } from '../sha256.js'
import {
    closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync, realpathSync, readdirSync,
} from 'node:fs'
import { mkdir, open as openFile, rm, type FileHandle } from 'node:fs/promises'
import { basename, delimiter, dirname, isAbsolute, join, parse as parsePath, relative, resolve, sep } from 'node:path'
import { isProxy } from 'node:util/types'
import { readBoundedFile } from '../bounded-read.js'
import { tmpdir } from 'node:os'
import { loadCockpitConfig, type ConsumedWorkEnvironmentConfig } from '../config/load.js'
import { observeGuardConfigChange } from '../guards/policy-change.js'
import { chainUnavailable, defaultEvaluatorOrder, evaluate, locateEvaluators, type EvaluatorChain } from '../grading/evaluate.js'
import { gradingDocument, gradingSchema, readGradingAnswer, type ChangedFile, type GradingSubject, type Verdict } from '../grading/grade.js'
import { ENVIRONMENT_CODES, errorCause, hasErrorCode, INHERITED_TOOL_ENVIRONMENT, type ConsumedFile, type ExecutionFailureCode, type FilesystemCheck, type SourceProvenance, type ExecutionStep, RefusalError } from '../environment/contract.js'
import { authenticatedExecutionOutcome, executeProbe } from '../environment-exec/execute.js'
import { issueBrowserRoutePolicy, type BrowserCommandInput, type BrowserCommandKind, type BrowserRoutePolicy } from '../browser/commands.js'
import { type BrowserRuntimeProjection } from '../browser/runtime.js'
import { observeBrowserProjectPackage, renderBrowserSurfaces, type BrowserProjectClient } from '../browser/surfaces.js'
import { isGuardSurfaceTarget } from '../surfaces/harness-registry.js'
import { cockpitCommand } from '../fix-catalogue.js'
import { stripDevelopmentMarkers } from '../surfaces/development-markers.js'
import { decodeLifecycleRecord } from '../environment/application/lifecycle.js'
import type { EnvironmentSnapshot, RuntimeEvidence } from '../environment/evidence.js'
import { selectLocalDockerDaemon } from '../environment/docker-daemon.js'
import { GIT_CHILD_CONFIG, resolveDockerExecutable, resolveExecutablePath } from '../environment/executable.js'
import { discoverMachineStacks } from '../environment/reclaim.js'
import {
    consumeWorkApplicationAuthorities,
    prepareWorkApplicationAuthorities,
    projectWorkApplicationAuthorities,
} from '../environment/generated-application/authorities.js'
import { prepareGeneratedEnvironmentCurrentness } from '../environment/generated-application/check.js'
import { writeCockpitLocalFiles } from '../guards/local-identity.js'
import { createLifecycleCommandAdapters } from '../environment/lifecycle-composition.js'
import { createReadCommandAdapters } from '../environment/read-composition.js'
import { deriveEntrypoints, leaseVariables, observeRetainedPortFamily } from '../environment/ports.js'
import { readState } from '../environment/state.js'
import { parseDiff, type DiffFile } from '../testing/test-protection.js'
import { judgedByWeakening, testFilePatterns, weakeningFindings, type RepositoryWeakening, type TestFilePatterns } from '../testing/weakening.js'
import { type StageOutput } from '../testing/verdict.js'
import { runGate, type GateDependencies, type GateRegistry, type GateRequest, type ProductGateInvocation } from '../testing/gates.js'
import { readSiblingCheckouts, missingServedCheckout, servedPath, servedSiblings, type ServedSibling } from '../environment/sibling-checkouts.js'
import { splitRepositoryPath } from '../repository-path.js'
import { parseCriteriaFile, parseWorkOrder, scopeMatcher, WORK_ORDER_ID, type ParsedFile, type WorkOrder, type WorkOrderCheck } from './contract.js'
import { createWorkStore, outputTail, WORK_RECORD_DIRECTORY, type CheckResult, type ContainerEvidence, type WorkStore } from './store.js'

type WorkEnvironmentApplicationConfig = ConsumedWorkEnvironmentConfig

type BrowserAuthority = Readonly<{
    runtime: BrowserRuntimeProjection
    client: BrowserProjectClient
    policy: BrowserRoutePolicy
    state?: BrowserCommandInput['state']
}>

type EvaluatorAuthority = Readonly<{
    path?: string
    bytes: string
    sha256: string
    restriction: 'instructed'
    executableDirectories?: readonly string[]
    chain: EvaluatorChain
    environment?: Readonly<Record<string, string | undefined>>
}>

interface WorkApplicationAuthorities {
    readonly browser?: BrowserAuthority
    readonly resolveBrowser?: () => Promise<BrowserAuthority>
    readonly testing?: Readonly<{
        registry: GateRegistry
        dependencies: GateDependencies
        runtime?: () => Promise<Readonly<{
            stack: NonNullable<GateRequest['stack']>
            evidence?: Readonly<{ snapshot: EnvironmentSnapshot; capture: () => Promise<RuntimeEvidence> }>
        }>>
    }>
    readonly evaluator?: EvaluatorAuthority
    readonly resolveEvaluator?: () => Promise<EvaluatorAuthority>
    readonly executableDirectories?: readonly string[]
    // The non-secret variables a declared check command receives besides PATH.
    readonly declaredEnvironment?: Readonly<Record<string, string>>
    readonly env: Readonly<Record<string, string | undefined>>
}

type GradingRefusal = Readonly<{ code: string; message: string; fix: string }>
type GradingResult = Readonly<{ criteria: readonly Verdict[]; evaluator: Readonly<{ tool: string; fallbacks: readonly Readonly<{ tool: string; code: string; message: string }>[] }> }>
    | Readonly<{ refusal: GradingRefusal }>

export interface WorkApplicationComposition {
    readonly policy: Readonly<{ grading: WorkGrading }>
    readonly caps: Readonly<{ wip: number; attempts: number }>
    readonly env: Readonly<Record<string, string | undefined>>
    readonly store: WorkStore
    /** The [work] fields cockpit.toml widens since the guards were generated, which wait for a person's sync. */
    readonly unsyncedWork: () => Promise<readonly string[]>
    readonly orderIds: () => Promise<readonly string[]>
    readonly readOrder: (id: string) => Promise<ParsedFile<WorkOrder>>
    readonly readCriteriaFile: (path: string) => Promise<ReturnType<typeof parseCriteriaFile>>
    readonly sourceDigests: (order: Pick<WorkOrder, 'criteria'>) => Promise<Readonly<Record<string, string>>>
    readonly heads: () => Promise<Readonly<Record<string, string>>>
    readonly runCheck: (criterion: string, check: WorkOrderCheck) => Promise<CheckResult>
    readonly evaluate: (subject: GradingSubject) => Promise<GradingResult>
    /** Why no evaluator can grade here, found without running one; undefined when one can. */
    readonly evaluatorUnavailable: () => Promise<GradingRefusal | undefined>
    /** Test weakening in each checkout since `base`, over the files this cockpit treats as tests, less what `attribution` gives other orders. */
    readonly testWeakening: (base: Readonly<Record<string, string>>, attribution?: Attribution) => Promise<TestWeakeningObservation>
    /**
     * What changed in each checkout since `base` (committed, staged, unstaged and untracked, each with its diff), and its test weakening,
     * from one listing of untracked files. Files under workorders/ are coordination, except those `scope` names: an order's own work.
     * A change `attribution` gives another order is left out of both and listed under that order.
     */
    readonly review: (base: Readonly<Record<string, string>>, scope: readonly string[], attribution?: Attribution) => Promise<Readonly<{ changes: readonly ChangedFile[]
        weakening: TestWeakeningObservation; otherOrders: Readonly<Record<string, readonly string[]>> }>>
    readonly browser: (kind: BrowserCommandKind, role?: string, route?: string) => Promise<BrowserCommandInput>
    /** The [docs] table as declared; absent when the cockpit declares none. */
    readonly docs?: Readonly<{ decisions?: string; decisionsIndex?: string }>
    /** Each Markdown file in [docs] decisions, by reference, with its text; empty when the directory does not exist yet. */
    readonly decisionRecords: () => Promise<ReadonlyMap<string, string>>
    /** A decision record's or the index's text, or undefined when the file does not exist. */
    readonly readDocsFile: (reference: string) => Promise<string | undefined>
    /** Writes each record, a new one exclusively and an existing one replaced, then appends `indexLine` to [docs] decisions_index. */
    readonly writeDecisionRecords: (writes: readonly Readonly<{ reference: string; text: string; create: boolean }>[], indexLine?: string) => Promise<void>
    readonly gate: (request: WorkApplicationGateRequest) => Promise<Readonly<{ registry: GateRegistry; request: GateRequest; dependencies: GateDependencies }>>
    /** The containers cockpit labels on this machine's local Docker daemon, where a lock's holder may run unseen by a pid probe. */
    readonly containers: () => Promise<ContainerEvidence>
}
type TestWeakeningObservation = Readonly<{ patterns: TestFilePatterns; findings: readonly RepositoryWeakening[] }>
/**
 * The other open orders in the tree, by accepted scope and base. A changed path outside `own` and inside one's scope is
 * that order's work, which its own grade judges, provided that order's diff shows the whole change: its base is this
 * order's or an ancestor of it, or the path is the same at both bases. A path that differs at a later base holds work
 * only this order's diff shows, so it stays this order's.
 */
export type Attribution = Readonly<{ own: readonly string[]; others: readonly Readonly<{ id: string; scope: readonly string[]; base: Readonly<Record<string, string>> }>[] }>
// Who a changed path belongs to when it is not this order's: another order's id, or the default branch it was merged from.
type Holder = (key: string, path: string) => string | undefined
const DEFAULT_BRANCH_WORK = ':default-branch'
interface WorkApplicationGateRequest {
    readonly operation: 'test-run'
    readonly gate: string
    readonly mode: 'canonical' | 'full' | 'staged'
    readonly select?: Readonly<{ kind: 'spec' | 'file' | 'test' | 'route'; value: string }>
}
type VerificationObservation =
    | Readonly<{ kind: 'executed'; exitCode: number; stdout: string; stderr: string; truncated: boolean }>
    // `code` is the execution failure that stopped the command, where the executor named one.
    | Readonly<{ kind: 'error' | 'unavailable'; reason: string; code?: ExecutionFailureCode }>
type RepositorySubject = Readonly<{ path: string; revision: string; worktreeDigest: string }>

const issuedCompositions = new WeakSet<object>()
const MAX_DOCUMENT_BYTES = 8 * 1_048_576
const MAX_REPOSITORY_PATHS = 4_096
const MAX_REPOSITORY_FILE_BYTES = 8 * 1_048_576
const MAX_REPOSITORY_AGGREGATE_BYTES = 64 * 1_048_576
const MAX_DECISION_RECORDS = 4_096
const MAX_DECISION_RECORD_BYTES = 262_144
// What the grader is shown of one changed file, and of the whole change.
const MAX_DIFF_BYTES = 65_536
const MAX_CHANGE_BYTES = 1_048_576
// A probe's answer is a line or a short record; Git's listings and the test diff grow with the change, so a
// large migration needs the bound the guard's and the docs check's Git listings use. Past it, the read refuses.
const PROBE_OUTPUT_BYTES = 65_536
const GIT_CHANGE_OUTPUT_BYTES = 16_777_216
// executeBounded takes at most this many arguments.
const MAX_ARGUMENTS = 128
const VERIFICATION_TIMEOUT_FIELD = 'work.verification_timeout_seconds'
const DEFAULT_EXECUTABLE_DIRECTORIES = Object.freeze(['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'])
// Work-order coordination files change as the work is tracked, not as the product changes: the orders,
// and cockpit's records of them never make a gate's proof stale.
const COORDINATION_PATHS: ReadonlySet<string> = new Set(['workorders/', `${WORK_RECORD_DIRECTORY}/`])
// Nor is anything cockpit writes below .cockpit/ a change an order made.
const COCKPIT_WRITTEN: ReadonlySet<string> = new Set([...COORDINATION_PATHS, '.cockpit/'])

function boundedName(value: unknown): value is string {
    return typeof value === 'string' && WORK_ORDER_ID.test(value)
}

function exactSource(source: SourceProvenance): boolean {
    try {
        const bytes = readExactFile(source.path, source.byteLength)
        return bytes.byteLength === source.byteLength && sha256Hex(bytes) === source.sha256
    } catch { return false } // A source that cannot be read back cannot be shown to be the admitted bytes; callers refuse it as changed.
}

function contained(root: string, relativePath: string, allowAbsent = false): string {
    if (typeof relativePath !== 'string' || !relativePath || isAbsolute(relativePath) || relativePath.includes('\0')
        || relativePath.split(/[\\/]/).some(part => !part || part === '.' || part === '..')) throw new RefusalError('path escapes its admitted root')
    const target = resolve(root, relativePath)
    if (target !== root && !target.startsWith(`${root}${sep}`)) throw new RefusalError('path escapes its admitted root')
    let cursor = root
    for (const part of relativePath.split(/[\\/]/)) {
        cursor = join(cursor, part)
        if (!existsSync(cursor)) {
            if (allowAbsent) break
            throw new RefusalError('contained path is missing')
        }
        const metadata = lstatSync(cursor)
        if (metadata.isSymbolicLink()) throw new RefusalError('contained path cannot traverse a symbolic link')
    }
    if (existsSync(target) && realpathSync(target) !== target) throw new RefusalError('contained path changed identity')
    return target
}

type ReadDirectoryAnchor = Readonly<{
    path: string
    descriptor: number
    trackContents: boolean
    dev: bigint
    ino: bigint
    mtimeNs: bigint
    ctimeNs: bigint
}>

function readAnchorsCurrent(anchors: readonly ReadDirectoryAnchor[]): boolean {
    try {
        return anchors.every(anchor => {
            const opened = fstatSync(anchor.descriptor, { bigint: true })
            const named = lstatSync(anchor.path, { bigint: true })
            return opened.isDirectory() && named.isDirectory() && !named.isSymbolicLink()
                && opened.dev === anchor.dev && opened.ino === anchor.ino
                && named.dev === anchor.dev && named.ino === anchor.ino
                && (!anchor.trackContents || opened.mtimeNs === anchor.mtimeNs && opened.ctimeNs === anchor.ctimeNs
                    && named.mtimeNs === anchor.mtimeNs && named.ctimeNs === anchor.ctimeNs)
        })
    } catch { return false } // An anchor that can no longer be observed is not current; callers refuse the read as changed.
}

function anchoredReadPath(root: string, relativePath: string, allowAbsent = false, contentRoot = root): Readonly<{
    target: string
    anchors: readonly ReadDirectoryAnchor[]
}> | undefined {
    if (constants.O_DIRECTORY === undefined || constants.O_NOFOLLOW === undefined || constants.O_NONBLOCK === undefined
        || !isAbsolute(root) || resolve(root) !== root || typeof relativePath !== 'string' || !relativePath
        || isAbsolute(relativePath) || relativePath.includes('\0')
        || relativePath.split(/[\\/]/).some(part => !part || part === '.' || part === '..')) {
        throw new RefusalError('path escapes its admitted root')
    }
    const target = resolve(root, relativePath)
    const rootPrefix = root.endsWith(sep) ? root : `${root}${sep}`
    if (target === root || !target.startsWith(rootPrefix)) throw new RefusalError('path escapes its admitted root')
    const directories = [root]
    let cursor = root
    for (const part of relativePath.split(/[\\/]/).slice(0, -1)) {
        cursor = join(cursor, part)
        directories.push(cursor)
    }
    const anchors: ReadDirectoryAnchor[] = []
    try {
        for (const path of directories) {
            const trackContents = path === contentRoot || path.startsWith(contentRoot.endsWith(sep) ? contentRoot : `${contentRoot}${sep}`)
            let named
            try { named = lstatSync(path, { bigint: true }) } catch (error) {
                if (allowAbsent && hasErrorCode(error, 'ENOENT')) {
                    if (!readAnchorsCurrent(anchors)) throw new RefusalError('contained file ancestor changed while observing an absent path')
                    closeReadAnchors(anchors)
                    return undefined
                }
                throw error
            }
            if (!named.isDirectory() || named.isSymbolicLink()) throw new RefusalError('contained file ancestor is unsafe')
            const descriptor = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
            try {
                const opened = fstatSync(descriptor, { bigint: true })
                if (!opened.isDirectory() || opened.dev !== named.dev || opened.ino !== named.ino
                    || trackContents && (opened.mtimeNs !== named.mtimeNs || opened.ctimeNs !== named.ctimeNs)) {
                    throw new RefusalError('contained file ancestor changed while anchoring')
                }
                anchors.push({ path, descriptor, trackContents, dev: opened.dev, ino: opened.ino,
                    mtimeNs: opened.mtimeNs, ctimeNs: opened.ctimeNs })
            } catch (error) {
                closeSync(descriptor)
                throw error
            }
        }
        if (!readAnchorsCurrent(anchors)) throw new RefusalError('contained file ancestor changed before leaf admission')
        return { target, anchors }
    } catch (error) {
        for (const anchor of anchors.reverse()) closeSync(anchor.descriptor)
        throw error
    }
}

function anchoredAbsoluteReadPath(path: string): Readonly<{
    target: string
    anchors: readonly ReadDirectoryAnchor[]
}> {
    if (!isAbsolute(path) || resolve(path) !== path) throw new RefusalError('file path is not canonical')
    const root = parsePath(path).root
    // Shared outer directories may gain unrelated entries; the owning directory and leaf stay content-bound.
    const anchored = anchoredReadPath(root, relative(root, path), false, dirname(path))
    if (!anchored) throw new RefusalError('file is missing')
    return anchored
}

function closeReadAnchors(anchors: readonly ReadDirectoryAnchor[]): void {
    let failure: unknown
    for (const anchor of [...anchors].reverse()) try { closeSync(anchor.descriptor) } catch (error) { failure ??= error }
    if (failure !== undefined) throw failure
}

// The leaf is read by the shared no-follow helper; a second link would let an agent-writable name
// alias a file outside the admitted root, so only a single-link file is accepted.
function readAnchoredLeaf(anchored: Readonly<{ target: string; anchors: readonly ReadDirectoryAnchor[] }>, maximum: number, what: string): Buffer {
    try {
        const read = readBoundedFile(anchored.target, maximum)
        if (read.kind !== 'complete') throw new RefusalError(`${what} exceeds its ${maximum}-byte read bound`)
        if (lstatSync(anchored.target).nlink !== 1) throw new RefusalError(`${what} has more than one link`)
        if (!readAnchorsCurrent(anchored.anchors)) throw new RefusalError(`${what} ancestor changed during read`)
        return read.bytes
    } finally { closeReadAnchors(anchored.anchors) }
}

function readBounded(root: string, relativePath: string, maximum = MAX_DOCUMENT_BYTES): Buffer {
    const anchored = anchoredReadPath(root, relativePath)
    if (!anchored) throw new RefusalError('contained file is missing')
    return readAnchoredLeaf(anchored, maximum, 'contained file')
}

// Node has no openat, so a write cannot name its file relative to a directory descriptor. Every ancestor is
// anchored by descriptor instead, the leaf is opened without following a link, and nothing is written until
// the opened file is shown to be the single-link regular file at the confined name, under ancestors that are
// still the anchored directories: one swapped for a link while the file was opened fails that check.
async function openContainedForWrite(root: string, relativePath: string, flags: number): Promise<FileHandle> {
    // No ancestor's contents are bound: the write itself changes the directory that holds the file.
    const anchored = anchoredReadPath(root, relativePath, false, join(root, relativePath))
    if (!anchored) throw new RefusalError('contained path is missing')
    try {
        const handle = await openFile(anchored.target, flags | constants.O_WRONLY | constants.O_NOFOLLOW, 0o644)
        try {
            const opened = await handle.stat({ bigint: true })
            const named = lstatSync(anchored.target, { bigint: true, throwIfNoEntry: false })
            if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== named?.dev || opened.ino !== named.ino || !readAnchorsCurrent(anchored.anchors)) {
                throw new RefusalError('contained file or an ancestor changed while it was opened for writing; nothing was written')
            }
            return handle
        } catch (error) { await handle.close(); throw error }
    } finally { closeReadAnchors(anchored.anchors) }
}

function readExactFile(path: string, maximum: number): Buffer {
    const anchored = anchoredAbsoluteReadPath(path)
    try {
        if (realpathSync(path) !== path) throw new RefusalError('file path is not canonical')
    } catch (error) { closeReadAnchors(anchored.anchors); throw error }
    return readAnchoredLeaf(anchored, maximum, 'file')
}


type WorkExecutable = Readonly<{ path: string; sha256: string; bytes: number }>
type WorkExecutableResolution = Readonly<{ state: 'available'; value: WorkExecutable }>
    | Readonly<{ state: 'unavailable'; reason: string }>

async function executable(directories: readonly string[], name: string): Promise<WorkExecutableResolution> {
    let unavailableReason = `Executable ${name} is unavailable`
    for (const directory of directories) {
        if (!isAbsolute(directory)) continue
        const candidate = join(directory, name)
        const resolved = await resolveExecutablePath(candidate)
        if (resolved.state !== 'available') { unavailableReason = resolved.reason; continue }
        let bytes: number
        try { bytes = lstatSync(resolved.value.canonicalPath).size }
        catch (error) { unavailableReason = `Executable ${name} is unavailable: ${errorCause(error)}`; continue }
        return { state: 'available' as const, value: {
            path: resolved.value.canonicalPath, sha256: resolved.value.sha256, bytes,
        } }
    }
    return { state: 'unavailable', reason: unavailableReason }
}

// Every caller sees the same outcome classes: a process that ran reports its exit status, a timeout says
// so, and only evidence that cannot be tied to the issued step is called unauthenticated. A probe parses
// its output, so it refuses a truncated or non-UTF-8 capture. A declared command (a product test stage or
// a work-order verification row) is judged by its exit status: it runs for its declared timeout, keeps
// the tail of long output and receives the non-secret variables build tools resolve caches from.
type BoundedExecutionMode = (Readonly<{ kind: 'probe' }>
    | Readonly<{ kind: 'declared'; env: Readonly<Record<string, string>>; timeoutField: string }>) & Readonly<{ stdoutLimitBytes?: number; lenientText?: true }>

// A check or gate stage the product stops from running fails: by running too long or printing too much, or by a command
// file in the tree, which the work can remove or break. Anything else that keeps it from running (a command not on
// cockpit's search path, an executor failure) is cockpit's or the machine's, decided by the executor's code and the argv
// the contract or [testing] holds, never by output the product writes, so the work cannot pass a failure of its own off as cockpit's.
const PRODUCT_STOPS: ReadonlySet<string> = new Set([ENVIRONMENT_CODES.EXECUTION_TIMEOUT, ENVIRONMENT_CODES.EXECUTION_STDOUT_LIMIT])
const productFailure = (argv: readonly string[], observed: Extract<VerificationObservation, { kind: 'error' | 'unavailable' }>) =>
    observed.code !== undefined && PRODUCT_STOPS.has(observed.code) || observed.kind === 'unavailable' && argv[0]!.includes('/')

async function executeBounded(root: string, argv: readonly string[], directories = DEFAULT_EXECUTABLE_DIRECTORIES, timeoutMs = 30_000,
    mode: BoundedExecutionMode = { kind: 'probe' }): Promise<VerificationObservation & Readonly<{ observedBytes?: number }>> {
    if (!Array.isArray(argv) || !argv.length || argv.length > MAX_ARGUMENTS || argv.some(value => typeof value !== 'string' || !value || Buffer.byteLength(value) > 4_096)) {
        return { kind: 'error', reason: 'Execution requires bounded argv' }
    }
    if (!Array.isArray(directories) || !directories.length || directories.length > 64
        || directories.some(directory => typeof directory !== 'string' || !isAbsolute(directory) || resolve(directory) !== directory
            || directory.includes('\0') || directory.includes(delimiter) || Buffer.byteLength(directory) > 4_096)
        || Buffer.byteLength(directories.join(delimiter)) > 65_536) {
        return { kind: 'error', reason: 'Execution requires a bounded executable search path' }
    }
    // A command with a slash names a file the way a shell in the cockpit root would find it; a bare name is looked up on PATH.
    const named = argv[0].includes('/') ? resolve(root, argv[0]) : undefined
    const resolution = await (named ? executable([dirname(named)], basename(named)) : executable(directories, argv[0]))
    if (resolution.state !== 'available') return { kind: 'unavailable', reason: resolution.reason }
    const resolved = resolution.value
    const stdoutLimit = mode.stdoutLimitBytes ?? PROBE_OUTPUT_BYTES
    const consumedFile: ConsumedFile = { path: resolved.path, sha256: resolved.sha256, maxBytes: resolved.bytes,
        argvIndexes: [0], executable: true, executionMode: 'verified-path' }
    const filesystemCheck: FilesystemCheck = { path: root, expected: 'directory' }
    const stepArgv: readonly [string, ...string[]] = [resolved.path, ...argv.slice(1)]
    const step: ExecutionStep = { id: `work-${randomUUID()}`, argv: stepArgv, argv0: resolved.path,
        // macOS's /usr/bin/git looks up a temporary directory when TMPDIR is unset, and inside Codex's
        // workspace-write sandbox that lookup fails and git warns on stderr, which fails a probe that
        // requires silence; a probe therefore names the temporary directory Node already resolved.
        cwd: root, env: { ...(mode.kind === 'declared' ? mode.env : { TMPDIR: tmpdir() }), PATH: directories.join(delimiter) }, timeoutMs,
        spawnNotAfter: new Date(Date.now() + timeoutMs).toISOString(), stdoutLimitBytes: stdoutLimit, stderrLimitBytes: PROBE_OUTPUT_BYTES,
        ...(mode.kind === 'declared' ? { outputOverflow: 'retain-tail' as const } : {}),
        paths: [], ports: [], labels: { owner: 'work-application' }, expected: [],
        consumedFiles: [consumedFile], filesystemChecks: [filesystemCheck], compensation: [] }
    const result = authenticatedExecutionOutcome(await executeProbe(step), step)
    if (!result) return { kind: 'error', reason: `the outcome of ${argv[0]} could not be authenticated as the issued step` }
    if (result.kind === 'refusal' && result.code === ENVIRONMENT_CODES.EXECUTION_TIMEOUT) {
        return { kind: 'error', code: result.code, reason: `timed out after ${timeoutMs / 1_000} seconds${mode.kind === 'declared' ? `; raise ${mode.timeoutField}` : ''}` }
    }
    if (result.kind === 'refusal' && result.code === ENVIRONMENT_CODES.EXECUTION_SPAWN_FAILED) return { kind: 'unavailable', code: result.code, reason: `${argv[0]} could not be started` }
    if (result.kind === 'refusal' && result.code === ENVIRONMENT_CODES.EXECUTION_STDOUT_LIMIT) return { kind: 'error', code: result.code, reason: `${argv[0]} printed more than ${stdoutLimit} bytes, so its answer is refused rather than read in part` }
    // A non-zero exit carries a receipt only when the process started and its termination was confirmed.
    const exited = result.kind === 'complete' || result.code === ENVIRONMENT_CODES.EXECUTION_STEP_FAILED && result.receipt !== undefined
    if (!exited) return { kind: 'error', code: result.code, reason: `${argv[0]} did not run to completion: ${result.code}` }
    const truncated = result.execution.stdoutObservedBytes !== result.execution.stdoutRetainedBytes
        || result.execution.stderrObservedBytes !== result.execution.stderrRetainedBytes
    if (truncated && mode.kind === 'probe') return { kind: 'error', reason: `${argv[0]} output exceeded the ${stdoutLimit}-byte probe capture` }
    // A probe parses its output, so it refuses invalid UTF-8; a declared command's output is evidence to read.
    const decode = (bytes: Buffer) => new TextDecoder('utf-8', { fatal: mode.kind === 'probe' && !mode.lenientText }).decode(bytes)
    let stdout: string; let stderr: string
    try {
        stdout = decode(result.stdout)
        stderr = decode(result.stderr)
    }
    catch (error) { return { kind: 'error', reason: `${argv[0]} returned invalid UTF-8: ${errorCause(error)}` } }
    return { kind: 'executed', exitCode: result.execution.exitCode, stdout, stderr, truncated,
        observedBytes: result.execution.stdoutObservedBytes + result.execution.stderrObservedBytes }
}


function admitRepositoryPath(root: string, identity: string, path: string, sensitivePaths: ReadonlySet<string>,
    forbiddenTargets: ReadonlySet<string> = new Set()): string {
    const parts = path.split('/')
    if (!path || Buffer.byteLength(path) > 4_096 || path.includes('\0') || isAbsolute(path)
        || parts.some(part => !part || part === '.' || part === '..')) throw new RefusalError(`repository subject ${identity} contains an unsafe path: ${path}`)
    const foldedPath = path.toLowerCase()
    if ([...sensitivePaths].some(candidate => candidate.toLowerCase() === foldedPath)) {
        throw new RefusalError(`repository subject ${identity} refuses declared environment instance: ${path}`)
    }
    const target = resolve(root, path)
    const foldedTarget = target.toLowerCase()
    if ([...forbiddenTargets].some(candidate => candidate.toLowerCase() === foldedTarget)) {
        throw new RefusalError(`repository subject ${identity} refuses browser authentication state: ${path}`)
    }
    const basename = parts.at(-1) ?? ''
    const safeEnvironmentTemplate = /^\.env(?:\.[A-Za-z0-9_-]+)*\.(?:example|schema|template|sample)$/i.test(basename)
    const universalCredentialShape = parts.some(part => ['.ssh', '.aws', '.gnupg', '.secrets', '.npmrc', '.netrc', '.pypirc'].includes(part.toLowerCase())
        || /^(?:id_rsa|id_dsa|id_ecdsa|id_ed25519)(?:\.pub)?$/i.test(part) || /\.(?:key|pem|p12|pfx)$/i.test(part))
    const environmentCredentialParent = parts.slice(0, -1).some(part => part.toLowerCase() === '.env' || part.toLowerCase().startsWith('.env.'))
    const finalEnvironmentCredential = basename.toLowerCase() === '.env' || basename.toLowerCase().startsWith('.env.')
    if (universalCredentialShape || environmentCredentialParent || finalEnvironmentCredential && !safeEnvironmentTemplate) {
        throw new RefusalError(`repository subject ${identity} refuses credential-shaped path: ${path}`)
    }
    return target
}

function repositoryPathDigest(root: string, identity: string, path: string, aggregate: { bytes: number },
    sensitivePaths: ReadonlySet<string>, forbiddenTargets: ReadonlySet<string> = new Set()): string | null {
    admitRepositoryPath(root, identity, path, sensitivePaths, forbiddenTargets)
    const anchored = anchoredReadPath(root, path, true)
    if (!anchored) return null
    try {
        let stat
        try { stat = lstatSync(anchored.target) } catch (error) {
            if (hasErrorCode(error, 'ENOENT')) {
                if (!readAnchorsCurrent(anchored.anchors)) throw new RefusalError('repository subject ancestor changed while observing an absent file')
                return null
            }
            throw error
        }
        if (stat.isSymbolicLink()) throw new RefusalError(`repository subject ${identity} refuses a symbolic link: ${path}`)
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_REPOSITORY_FILE_BYTES
            || aggregate.bytes + stat.size > MAX_REPOSITORY_AGGREGATE_BYTES) throw new RefusalError('repository subject file exceeds its authenticated bound')
        const descriptor = openSync(anchored.target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        try {
            const opened = fstatSync(descriptor)
            if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.nlink !== 1 || opened.size !== stat.size
                || opened.mtimeMs !== stat.mtimeMs || opened.ctimeMs !== stat.ctimeMs) throw new RefusalError('repository subject file changed before hashing')
            const hash = createHash('sha256'); const chunk = Buffer.allocUnsafe(1_048_576); let total = 0
            while (total < opened.size) {
                const count = readSync(descriptor, chunk, 0, Math.min(chunk.byteLength, opened.size - total), null)
                if (count <= 0) throw new RefusalError('repository subject file ended before its observed size')
                total += count; hash.update(chunk.subarray(0, count))
            }
            const after = fstatSync(descriptor); const linked = lstatSync(anchored.target)
            if (total !== opened.size || after.dev !== opened.dev || after.ino !== opened.ino || after.nlink !== 1 || after.size !== opened.size
                || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs
                || linked.dev !== opened.dev || linked.ino !== opened.ino || linked.nlink !== 1 || linked.size !== opened.size
                || linked.mtimeMs !== opened.mtimeMs || linked.ctimeMs !== opened.ctimeMs
                || !readAnchorsCurrent(anchored.anchors)) throw new RefusalError('repository subject file or ancestor changed while hashing')
            aggregate.bytes += total
            return hash.digest('hex')
        } finally { closeSync(descriptor) }
    } finally { closeReadAnchors(anchored.anchors) }
}

function statusPath(record: string, spaces: number): string {
    let offset = 0
    for (let index = 0; index < spaces; index += 1) {
        offset = record.indexOf(' ', offset)
        if (offset < 0) throw new RefusalError('repository status record is malformed')
        offset += 1
    }
    const path = record.slice(offset)
    if (!path) throw new RefusalError('repository status path is missing')
    return path
}


function excludedRepositoryPath(path: string, excluded: ReadonlySet<string>): boolean {
    return [...excluded].some(candidate => candidate.endsWith('/')
        ? path === candidate.slice(0, -1) || path.startsWith(candidate)
        : path === candidate)
}

function repositoryEnvironmentInstancePaths(repositoryRoot: string,
    siblings: readonly Readonly<{ root: string; environmentFiles: ConsumedWorkEnvironmentConfig['siblings'][number]['environmentFiles'] }>[]): ReadonlySet<string> {
    const paths = new Set<string>()
    for (const sibling of siblings) {
        const prefix = relative(repositoryRoot, sibling.root)
        if (isAbsolute(prefix) || prefix === '..' || prefix.startsWith(`..${sep}`)) continue
        for (const file of sibling.environmentFiles) paths.add(prefix ? join(prefix, file.instance) : file.instance)
    }
    return paths
}

// Why a probe that must exit 0 silently did not, in words a person can act on: the first line of
// what it wrote to stderr is usually the whole story (a sandbox denial, a missing repository).
function probeFailure(command: string, observed: VerificationObservation): string {
    if (observed.kind !== 'executed') return `${command} did not run: ${observed.reason}`
    const stderr = observed.stderr.trim().split('\n', 1)[0]?.slice(0, 240)
    if (observed.exitCode !== 0) return `${command} exited ${observed.exitCode}${stderr ? `: ${stderr}` : ''}`
    if (stderr) return `${command} wrote to stderr: ${stderr}`
    return observed.truncated ? `${command} output exceeded the probe capture` : `${command} printed no newline-terminated answer`
}

async function observeRepositorySubject(repository: Readonly<{ identity: string; root: string }>, excluded: ReadonlySet<string>,
    directories: readonly string[], sensitivePaths: ReadonlySet<string> = new Set(), forbiddenTargets: ReadonlySet<string> = new Set()): Promise<RepositorySubject> {
    const prefixResult = await executeBounded(repository.root, ['git', ...GIT_CHILD_CONFIG, 'rev-parse', '--show-prefix'], directories)
    if (prefixResult.kind !== 'executed' || prefixResult.exitCode !== 0 || prefixResult.stderr || prefixResult.truncated
        || !prefixResult.stdout.endsWith('\n')) {
        throw new RefusalError(`repository subject ${repository.identity} root is unavailable: ${probeFailure('git rev-parse --show-prefix', prefixResult)}`)
    }
    const prefix = prefixResult.stdout.slice(0, -1)
    if (prefix && (!prefix.endsWith('/') || isAbsolute(prefix) || prefix.slice(0, -1).split('/').some(part => !part || part === '.' || part === '..'))) {
        throw new RefusalError(`repository subject ${repository.identity} root prefix is unsafe`)
    }
    const localPath = (path: string) => {
        if (!prefix) return path
        if (!path.startsWith(prefix)) throw new RefusalError(`repository subject ${repository.identity} escaped its declared root: ${path}`)
        return path.slice(prefix.length)
    }
    const status = await executeBounded(repository.root, ['git', ...GIT_CHILD_CONFIG, 'status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all', '--', '.'], directories,
        30_000, { kind: 'probe', stdoutLimitBytes: GIT_CHANGE_OUTPUT_BYTES })
    if (status.kind !== 'executed' || status.exitCode !== 0 || status.stderr || status.truncated) {
        throw new RefusalError(`repository subject ${repository.identity} is unavailable: ${probeFailure('git status', status)}`)
    }
    const parseStatus = (stdout: string) => {
        const records = stdout.split('\0'); if (records.at(-1) !== '') throw new RefusalError('repository status is not NUL terminated')
        records.pop()
        let revision: string | undefined
        const changes: Array<Readonly<{ kind: string; metadata: string; paths: readonly string[] }>> = []
        const normalizedRecords: string[] = []
        const admittedPaths = new Set<string>()
        for (let index = 0; index < records.length; index += 1) {
            const record = records[index]!
            if (record.startsWith('# branch.oid ')) {
                if (revision !== undefined) throw new RefusalError('repository status contains duplicate HEAD identity')
                revision = record.slice('# branch.oid '.length)
                normalizedRecords.push(record)
                continue
            }
            if (record.startsWith('# ')) { normalizedRecords.push(record); continue }
            let kind: string; let metadata: string; let paths: string[]; let pairedRecord: string | undefined
            if (record.startsWith('1 ')) { kind = 'ordinary'; paths = [statusPath(record, 8)]; metadata = record.slice(0, record.length - paths[0]!.length) }
            else if (record.startsWith('2 ')) {
                kind = 'rename'; const destination = statusPath(record, 9); const source = records[++index]
                if (source === undefined) throw new RefusalError('repository rename source is missing')
                paths = [destination, source]; metadata = record.slice(0, record.length - destination.length); pairedRecord = source
            } else if (record.startsWith('u ')) { kind = 'unmerged'; paths = [statusPath(record, 10)]; metadata = record.slice(0, record.length - paths[0]!.length) }
            else if (record.startsWith('? ')) { kind = 'untracked'; paths = [record.slice(2)]; metadata = '? ' }
            else throw new RefusalError('repository status contains an unsupported record')
            const included = paths.map(localPath).filter(path => !excludedRepositoryPath(path, excluded))
            if (!included.length) continue
            if (included.some(path => admittedPaths.has(path))) throw new RefusalError('repository subject contains duplicate paths')
            for (const path of included) admittedPaths.add(path)
            if (admittedPaths.size > MAX_REPOSITORY_PATHS) throw new RefusalError('repository subject exceeds its path bound')
            const change = { kind, metadata, paths: included }
            changes.push(change)
            normalizedRecords.push(record)
            if (pairedRecord !== undefined) normalizedRecords.push(pairedRecord)
        }
        // A repository made by `sibling add --create` has no HEAD until its first commit, and a work
        // order binds every repository's revision, so name where that commit is missing.
        if (revision === '(initial)') {
            throw new RefusalError(`repository ${repository.identity} at ${repository.root} has no commits yet; fix: commit once in ${repository.root}`)
        }
        if (!revision || !/^(?=[a-f0-9]*[1-9a-f])(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision)) {
            throw new RefusalError(`repository revision is unavailable for ${repository.identity} at ${repository.root}`)
        }
        changes.sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)))
        return { revision, changes, normalizedRecords }
    }
    const observedStatus = parseStatus(status.stdout)
    const aggregate = { bytes: 0 }
    const changes = observedStatus.changes.map(change => ({ ...change,
        paths: change.paths.map(path => ({ path,
            sha256: repositoryPathDigest(repository.root, repository.identity, path, aggregate, sensitivePaths, forbiddenTargets) })),
    }))
    const confirmed = await executeBounded(repository.root, ['git', ...GIT_CHILD_CONFIG, 'status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all', '--', '.'], directories,
        30_000, { kind: 'probe', stdoutLimitBytes: GIT_CHANGE_OUTPUT_BYTES })
    const confirmedPrefix = await executeBounded(repository.root, ['git', ...GIT_CHILD_CONFIG, 'rev-parse', '--show-prefix'], directories)
    if (confirmed.kind !== 'executed' || confirmed.exitCode !== 0 || confirmed.stderr || confirmed.truncated
        || confirmedPrefix.kind !== 'executed' || confirmedPrefix.exitCode !== 0 || confirmedPrefix.stdout !== prefixResult.stdout
        || confirmedPrefix.stderr || confirmedPrefix.truncated) {
        throw new RefusalError(`repository subject ${repository.identity} changed during observation`)
    }
    const confirmedStatus = parseStatus(confirmed.stdout)
    if (JSON.stringify(confirmedStatus) !== JSON.stringify(observedStatus)) {
        throw new RefusalError(`repository subject ${repository.identity} changed during observation`)
    }
    const confirmationAggregate = { bytes: 0 }
    for (const change of changes) for (const path of change.paths) {
        if (repositoryPathDigest(repository.root, repository.identity, path.path, confirmationAggregate, sensitivePaths, forbiddenTargets) !== path.sha256) {
            throw new RefusalError(`repository subject ${repository.identity} changed during hashing`)
        }
    }
    return { path: repository.identity, revision: observedStatus.revision,
        worktreeDigest: sha256Hex(JSON.stringify({ revision: observedStatus.revision, changes })) }
}

export function isWorkApplicationComposition(value: unknown): value is WorkApplicationComposition {
    return value !== null && typeof value === 'object' && issuedCompositions.has(value as object)
}


function createWorkApplicationComposition(config: WorkEnvironmentApplicationConfig, authorities: WorkApplicationAuthorities,
    served: ReadonlyMap<string, ServedSibling>): WorkApplicationComposition {
    if (!config || isProxy(config) || !boundedName(config.cockpitName) || !isAbsolute(config.cockpitRoot)
        || realpathSync(config.cockpitRoot) !== config.cockpitRoot || dirname(config.source.path) !== config.cockpitRoot
        || typeof config.siblingsRoot !== 'string' || !config.siblingsRoot || config.siblingsRoot.includes('\0')
        || !Array.isArray(config.siblings) || config.siblings.some(row => !boundedName(row?.slug) || typeof row?.dir !== 'string'
            || isAbsolute(row.dir) || row.dir !== '.' && row.dir.split(/[\\/]/).some((part: string) => !part || part === '.' || part === '..'))
        || config.siblings.some(row => !isAbsolute(served.get(row.slug)?.served ?? ''))
        || !authorities || isProxy(authorities)) throw new RefusalError('work application composition requires admitted source-bound configuration')
    const root = config.cockpitRoot
    const siblingsRoot = resolve(root, config.siblingsRoot)
    if (realpathSync(siblingsRoot) !== siblingsRoot) throw new RefusalError('work application composition requires a canonical siblings root')
    const directories = authorities.executableDirectories ?? DEFAULT_EXECUTABLE_DIRECTORIES
    const browserAuthenticationTargets = new Set((config.browser?.authentication.states ?? []).map(row => resolve(root, row.path)))
    // The cockpit's own repository is `.`; a sibling is named by its slug, and its paths read `<slug>:path`.
    // A sibling is read where it is served, which `cockpit use` may have moved to a worktree, so a grade
    // judges the code the stack runs. One served at the cockpit root is that same repository, under the cockpit's key.
    const servedRoot = (slug: string) => servedPath(served, slug)
    const siblingRoots = config.siblings.map(row => ({ root: servedRoot(row.slug), environmentFiles: row.environmentFiles }))
    const repositories = [{ key: '.', identity: config.cockpitName, root }, ...config.siblings.flatMap(row => servedRoot(row.slug) === root ? []
        : [{ key: row.slug, identity: `siblings/${row.slug}`, root: servedRoot(row.slug) }])]
        .map(repository => ({ ...repository, sensitivePaths: repositoryEnvironmentInstancePaths(repository.root, siblingRoots) }))
    const keyOf = (key: string) => config.siblings.some(row => row.slug === key && servedRoot(row.slug) === root) ? '.' : key
    const qualified = (key: string, path: string) => key === '.' ? path : `${key}:${path}`
    const located = (reference: string) => {
        const { slug, path } = splitRepositoryPath(reference)
        const key = slug === undefined ? '.' : keyOf(slug)
        const repository = repositories.find(row => row.key === key)
        if (!repository) throw new RefusalError(`${reference} names no declared sibling ${key}`)
        admitRepositoryPath(repository.root, repository.identity, path, repository.sensitivePaths, browserAuthenticationTargets)
        return { repository, path }
    }
    const readSource = (reference: string): Buffer => {
        const { repository, path } = located(reference)
        try { return readBounded(repository.root, path, MAX_DOCUMENT_BYTES) }
        catch (error) { if (hasErrorCode(error, 'ENOENT', 'ENOTDIR')) throw new RefusalError(`${reference} does not exist`); throw error }
    }
    const readDocsFile = async (reference: string): Promise<string | undefined> => {
        const { repository, path } = located(reference)
        try { return readBounded(repository.root, path, MAX_DECISION_RECORD_BYTES).toString('utf8') }
        catch (error) { if (hasErrorCode(error, 'ENOENT', 'ENOTDIR')) return undefined; throw error }
    }
    const decisionRecords = async (): Promise<ReadonlyMap<string, string>> => {
        const declared = config.docs?.decisions
        if (!declared) return new Map()
        const { repository, path } = located(declared)
        let names: string[]
        try { names = readdirSync(contained(repository.root, path, true)) }
        catch (error) { if (hasErrorCode(error, 'ENOENT')) return new Map(); throw error }
        const records = names.filter(name => name.endsWith('.md') && lstatSync(join(repository.root, path, name)).isFile()).sort()
        if (records.length > MAX_DECISION_RECORDS) throw new RefusalError(`[docs] decisions ${declared} holds more than ${MAX_DECISION_RECORDS} records, more than cockpit reads`)
        return new Map(records.map(name => [`${declared}/${name}`, readBounded(repository.root, `${path}/${name}`, MAX_DECISION_RECORD_BYTES).toString('utf8')]))
    }
    // The only files cockpit writes outside .cockpit/: a decision record it scaffolds or marks superseded, and the index line.
    // Each is written through a descriptor opened by openContainedForWrite; a replacement is written in place, as a
    // rename would name its target by path again.
    const writeContained = async (repository: typeof repositories[number], path: string, flags: number, text: string, replace = false) => {
        const handle = await openContainedForWrite(repository.root, path, flags)
        try {
            if (replace) await handle.truncate(0)
            await handle.writeFile(text)
        } finally { await handle.close() }
    }
    // A write that fails part way puts back what it changed, so a rerun does not number a second record or mark the old one twice.
    const writeDecisionRecords = async (writes: readonly Readonly<{ reference: string; text: string; create: boolean }>[], indexLine?: string) => {
        const undo: Array<() => Promise<void>> = []
        try {
            for (const { reference, text, create } of writes) {
                const { repository, path } = located(reference)
                await mkdir(dirname(contained(repository.root, path, true)), { recursive: true })
                const target = contained(repository.root, path, true)
                if (create) {
                    try { await writeContained(repository, path, constants.O_CREAT | constants.O_EXCL, text) }
                    catch (error) { if (hasErrorCode(error, 'EEXIST')) throw new RefusalError(`${reference} already exists; rerun work decide, which takes the next free name`); throw error }
                    undo.push(() => rm(target, { force: true }))
                    continue
                }
                const previous = readBounded(repository.root, path, MAX_DECISION_RECORD_BYTES).toString('utf8')
                // Queued before the write: an in-place write that fails after truncating has already changed the record.
                undo.push(() => writeContained(repository, path, 0, previous, true))
                await writeContained(repository, path, 0, text, true)
            }
            if (indexLine === undefined) return
            if (!config.docs?.decisionsIndex) throw new RefusalError('an index line was given but [docs] decisions_index is not declared')
            const index = located(config.docs.decisionsIndex)
            const current = readBounded(index.repository.root, index.path, MAX_DECISION_RECORD_BYTES).toString('utf8')
            await writeContained(index.repository, index.path, constants.O_APPEND, `${current === '' || current.endsWith('\n') ? '' : '\n'}${indexLine}\n`)
        } catch (error) {
            // Every step is tried, so one that fails does not leave the files after it changed.
            const failed: string[] = []
            for (const step of undo.reverse()) {
                try { await step() } catch (undoError) { failed.push(errorCause(undoError)) }
            }
            if (failed.length) throw new RefusalError(`${errorCause(error)}; putting back the decision records also failed (${failed.join('; ')}); `
                + 'compare the [docs] decisions directory with git diff and restore what changed with git restore')
            throw error
        }
    }
    const git = async (repository: typeof repositories[number], args: readonly string[], options: Readonly<{ stdoutLimitBytes?: number; lenientText?: true }> = {}) => {
        const observed = await executeBounded(repository.root, ['git', ...GIT_CHILD_CONFIG, ...args], directories, 30_000, { kind: 'probe', ...options })
        if (observed.kind !== 'executed' || observed.exitCode !== 0 || observed.truncated) throw new RefusalError(`${repository.identity}: ${probeFailure(`git ${args.join(' ')}`, observed)}`)
        return observed.stdout
    }
    // A query whose exit status 1 means "none", as `merge-base` with no common commit or `rev-parse --verify --quiet` of an absent ref.
    const gitIfAny = async (repository: typeof repositories[number], args: readonly string[]) => {
        const observed = await executeBounded(repository.root, ['git', ...GIT_CHILD_CONFIG, ...args], directories, 30_000, { kind: 'probe' })
        if (observed.kind === 'executed' && observed.exitCode === 1 && !observed.truncated) return ''
        if (observed.kind !== 'executed' || observed.exitCode !== 0 || observed.truncated) throw new RefusalError(`${repository.identity}: ${probeFailure(`git ${args.join(' ')}`, observed)}`)
        return observed.stdout.trim()
    }
    // Whether `ancestor` is reachable from `descendant`, as `merge-base --is-ancestor` answers with its exit status.
    const isAncestor = async (repository: typeof repositories[number], ancestor: string, descendant: string) => {
        const observed = await executeBounded(repository.root, ['git', ...GIT_CHILD_CONFIG, 'merge-base', '--is-ancestor', ancestor, descendant], directories, 30_000, { kind: 'probe' })
        if (observed.kind === 'executed' && !observed.truncated && (observed.exitCode === 0 || observed.exitCode === 1)) return observed.exitCode === 0
        throw new RefusalError(`${repository.identity}: ${probeFailure(`git merge-base --is-ancestor ${ancestor} ${descendant}`, observed)}`)
    }
    let evaluatorAuthority: Promise<EvaluatorAuthority> | undefined
    const resolveEvaluator = async (): Promise<EvaluatorAuthority> => {
        evaluatorAuthority ??= authorities.evaluator ? Promise.resolve(authorities.evaluator)
            : authorities.resolveEvaluator ? authorities.resolveEvaluator() : Promise.reject(new RefusalError('Authenticated evaluator surface is unavailable'))
        try { return await evaluatorAuthority }
        catch (error) { evaluatorAuthority = undefined; throw error }
    }
    let browserAuthority: Promise<BrowserAuthority> | undefined
    const resolveBrowser = async (): Promise<BrowserAuthority> => {
        browserAuthority ??= authorities.browser ? Promise.resolve(authorities.browser)
            : authorities.resolveBrowser ? authorities.resolveBrowser() : Promise.reject(new RefusalError('browser application projection is unavailable'))
        try { return await browserAuthority }
        catch (error) { browserAuthority = undefined; throw error }
    }
    const browser = async (kind: BrowserCommandKind, role?: string, route?: string): Promise<BrowserCommandInput> => {
        if (!config.browser) throw new RefusalError('browser application projection is unavailable')
        const authority = await resolveBrowser()
        return { runtime: authority.runtime, client: authority.client, policy: authority.policy, kind,
            ...(authority.state ? { state: authority.state } : {}), ...(role ? { role } : {}), ...(route ? { route } : {}) }
    }
    const gate = async (request: WorkApplicationGateRequest) => {
        if (!authorities.testing || !config.testing) throw new RefusalError('testing gate projection is unavailable')
        const declared = authorities.testing.registry.gates.find(row => row.id === request.gate); const stages = request.mode === 'full' ? declared?.stages : undefined
        const selected = stages ?? declared?.stages ?? []
        const needsStack = selected.some(id => authorities.testing!.registry.stages.find(stage => stage.id === id)?.requiresStack)
        const runtime = needsStack ? await authorities.testing.runtime?.() : undefined
        const stack = needsStack ? runtime?.stack ?? { state: 'unavailable' as const, reason: 'authenticated runtime observation is unavailable' } : undefined
        const dependencies: GateDependencies = runtime?.evidence
            ? { ...authorities.testing.dependencies, runtime: runtime.evidence }
            : authorities.testing.dependencies
        return { registry: authorities.testing.registry, request: { gate: request.gate, ...(stages ? { stages } : {}),
            ...(request.select ? { select: request.select } : {}), staged: request.mode === 'staged', ...(stack ? { stack } : {}) }, dependencies }
    }
    const orderIds = async () => {
        let names: string[]
        try { names = readdirSync(contained(root, 'workorders', true)) }
        catch (error) { if (hasErrorCode(error, 'ENOENT')) return []; throw error }
        return names.filter(name => name.endsWith('.md') && WORK_ORDER_ID.test(name.slice(0, -3))).map(name => name.slice(0, -3)).sort()
    }
    const readOrder = async (id: string): Promise<ParsedFile<WorkOrder>> => {
        let bytes: Buffer
        try { bytes = readBounded(root, `workorders/${id}.md`, 65_536) }
        catch (error) { return { ok: false, problems: [`workorders/${id}.md cannot be read: ${errorCause(error)}`] } }
        return parseWorkOrder(bytes, id)
    }
    const runCheck = async (criterion: string, check: WorkOrderCheck): Promise<CheckResult> => {
        if (Array.isArray(check)) {
            // A check is the product's own test command, so it runs like a product test stage.
            const observed = await executeBounded(root, check, directories, config.verificationTimeoutSeconds * 1_000,
                { kind: 'declared', env: authorities.declaredEnvironment ?? {}, timeoutField: VERIFICATION_TIMEOUT_FIELD })
            return observed.kind === 'executed'
                ? { criterion, kind: 'argv', passed: observed.exitCode === 0, outcome: `exit ${observed.exitCode}${observed.truncated ? ' (output truncated to its end)' : ''}`,
                    output: outputTail(`${observed.stdout}${observed.stderr}`) }
                : { criterion, kind: 'argv', passed: false, outcome: `did not run: ${observed.reason}`.slice(0, 256), output: '', inconclusive: true, ...productFailure(check, observed) ? {} : { cockpitError: true as const } }
        }
        try {
            const prepared = await gate({ operation: 'test-run', gate: check.gate, mode: 'canonical',
                ...check.select ? { select: { kind: check.select.slice(0, check.select.indexOf(':')) as 'spec', value: check.select.slice(check.select.indexOf(':') + 1) } } : {} })
            const run = await runGate(prepared.registry, prepared.request, prepared.dependencies)
            return { criterion, kind: 'gate', passed: run.satisfiesGate, outcome: `gate ${check.gate}: ${run.verdict}`.slice(0, 256), output: outputTail(run.reasons.join('\n') || run.verdict),
                ...run.verdict === 'PASS' || run.verdict === 'FAIL' ? {} : { inconclusive: true as const }, ...run.environmental ? { cockpitError: true as const } : {} }
        } catch (error) {
            return { criterion, kind: 'gate', passed: false, outcome: `gate ${check.gate} did not run`, output: outputTail(errorCause(error)), inconclusive: true, cockpitError: true }
        }
    }
    const heads = async () => Object.fromEntries(await Promise.all(repositories.map(async repository => {
        const head = (await git(repository, ['rev-parse', '--verify', 'HEAD'])).trim()
        if (!/^[a-f0-9]{40,64}$/.test(head)) throw new RefusalError(`${repository.identity} at ${repository.root} has no commit yet; commit once there`)
        return [repository.key, head] as const
    })))
    const untrackedFiles = async (): Promise<ReadonlyMap<string, readonly string[]>> => new Map(await Promise.all(repositories.map(async repository =>
        [repository.key, (await git(repository, ['ls-files', '--others', '--exclude-standard', '-z'], { stdoutLimitBytes: GIT_CHANGE_OUTPUT_BYTES })).split('\0').filter(Boolean)] as const)))
    // What changed since the base: committed, staged, unstaged and untracked files, each with its diff
    // or new content. A credential-shaped or declared-instance path is listed but its content is withheld.
    const changesWith = async (base: Readonly<Record<string, string>>, untrackedPaths: ReadonlyMap<string, readonly string[]>, scope: readonly string[], holder: Holder) => {
        const files: ChangedFile[] = []
        const otherOrders: Record<string, Set<string>> = {}
        // An order may keep its work beside the orders, such as a register; hiding that left the grader nothing to quote.
        // Only workorders/ is reopened this way, never what cockpit writes under .cockpit/.
        const inScope = scopeMatcher(scope)
        const coordination = (path: string) => excludedRepositoryPath(path, COCKPIT_WRITTEN) && !(path.startsWith('workorders/') && inScope(path))
        let budget = MAX_CHANGE_BYTES
        // What sync generates is cockpit's, not the order's: the paths the ownership manifest lists.
        const generated = new Set<string>()
        try {
            const manifest = JSON.parse(readBounded(root, '.cockpit/generated-environment-ownership.json', MAX_DOCUMENT_BYTES).toString('utf8')) as { entries?: unknown }
            if (Array.isArray(manifest.entries)) for (const entry of manifest.entries) if (typeof (entry as { path?: unknown })?.path === 'string') generated.add((entry as { path: string }).path)
        } catch (error) {
            if (error instanceof SyntaxError) throw new RefusalError('.cockpit/generated-environment-ownership.json is not JSON; run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml>')
            if (!hasErrorCode(error, 'ENOENT')) throw error
        }
        for (const repository of repositories) {
            const from = base[repository.key] ?? 'HEAD'
            const tracked = (await git(repository, ['diff', '--name-status', '-z', '--no-renames', from, '--'], { stdoutLimitBytes: GIT_CHANGE_OUTPUT_BYTES })).split('\0').filter(Boolean)
            const rows: [status: string, path: string, untracked: boolean][] = []
            for (let index = 0; index + 1 < tracked.length; index += 2) rows.push([tracked[index]!, tracked[index + 1]!, false])
            for (const path of untrackedPaths.get(repository.key)!) rows.push(['A', path, true])
            const shown = rows.filter(([, path]) => {
                if (repository.key === '.' && (coordination(path) || generated.has(path))) return false
                const held = holder(repository.key, path)
                if (held !== undefined && held !== DEFAULT_BRANCH_WORK) (otherOrders[held] ??= new Set()).add(qualified(repository.key, path))
                return held === undefined
            })
            const declared = { kind: 'declared', env: {}, timeoutField: VERIFICATION_TIMEOUT_FIELD } as const
            const read = async (path: string, untracked: boolean): Promise<string> => {
                try {
                    admitRepositoryPath(repository.root, repository.identity, path, repository.sensitivePaths, browserAuthenticationTargets)
                    if (untracked) return readBounded(repository.root, path, MAX_DIFF_BYTES).toString('utf8')
                } catch (error) {
                    if (!(error instanceof RefusalError)) throw error
                    return `(content withheld: ${error.message})`
                }
                const observed = await executeBounded(repository.root, ['git', ...GIT_CHILD_CONFIG, '--literal-pathspecs', 'diff', '--no-ext-diff', from, '--', path], directories, 30_000, declared)
                if (observed.kind !== 'executed') return `(diff unavailable: ${observed.reason})`
                if (observed.truncated) return `(diff unavailable: longer than ${PROBE_OUTPUT_BYTES} bytes)`
                // A path also matches the files under a directory of that name, which are listed, and admitted, on their own.
                if ((observed.stdout.match(/^diff --git /gm) ?? []).length > 1) return '(diff unavailable: the path also names a directory, whose files are listed separately)'
                return observed.stdout
            }
            // One Git process per file costs seconds per hundred files, so tracked files are diffed together, without
            // pairing renames (one file's diff cannot), and each chunk goes to the path its header names exactly. A chunk no
            // path asked for (a file under a directory that shares a changed file's name) is dropped; a path without
            // exactly one chunk (a quoted name, a typechange) is read on its own; and nothing more is read once the bound
            // is spent, since every further diff is cut to nothing.
            const batched = new Map<string, string>()
            const command = ['git', ...GIT_CHILD_CONFIG, '--literal-pathspecs', 'diff', '--no-ext-diff', '--no-renames', from, '--']
            let prefetched = 0
            const readable = shown.filter(([, path, untracked]) => {
                if (untracked) return false
                try { admitRepositoryPath(repository.root, repository.identity, path, repository.sensitivePaths, browserAuthenticationTargets); return true }
                catch (error) { if (error instanceof RefusalError) return false; throw error }
            }).map(([, path]) => path)
            for (let at = 0; at < readable.length && prefetched < budget; at += MAX_ARGUMENTS - command.length) {
                const batch = readable.slice(at, at + MAX_ARGUMENTS - command.length)
                const observed = await executeBounded(repository.root, [...command, ...batch], directories, 30_000, { ...declared, stdoutLimitBytes: GIT_CHANGE_OUTPUT_BYTES })
                if (observed.kind !== 'executed' || observed.exitCode !== 0 || observed.truncated) continue
                const headers = new Map(batch.map(path => [`diff --git a/${path} b/${path}\n`, path]))
                const found = new Map<string, string[]>()
                for (const chunk of observed.stdout.split(/^(?=diff --git )/m)) {
                    const path = headers.get(chunk.slice(0, chunk.indexOf('\n') + 1))
                    if (path !== undefined) found.set(path, [...found.get(path) ?? [], chunk])
                }
                // A typechange is two chunks under one header; that file, like one with no chunk, is read on its own.
                for (const [path, [chunk, ...more]] of found) if (!more.length) { batched.set(path, chunk!); prefetched += Math.min(Buffer.byteLength(chunk!), MAX_DIFF_BYTES) }
            }
            for (const [status, path, untracked] of shown) {
                const diff = budget === 0 ? '' : (untracked ? undefined : batched.get(path)) ?? await read(path, untracked)
                const bounded = budget === 0 || Buffer.byteLength(diff) > Math.min(MAX_DIFF_BYTES, budget) ? `${Buffer.from(diff).subarray(0, Math.min(MAX_DIFF_BYTES, budget)).toString('utf8')}\n(diff cut at its bound)` : diff
                budget = Math.max(0, budget - Buffer.byteLength(bounded))
                files.push({ path: qualified(repository.key, path), status, diff: bounded })
            }
        }
        return { files, otherOrders: Object.fromEntries(Object.entries(otherOrders).map(([id, paths]) => [id, [...paths]])) }
    }
    // Test weakening since the base, per checkout: committed, staged and unstaged edits of tracked files,
    // and new untracked test files, which a diff against the base does not list.
    const weakeningWith = async (base: Readonly<Record<string, string>>, untracked: ReadonlyMap<string, readonly string[]>, holder: Holder): Promise<TestWeakeningObservation> => {
        const patterns = testFilePatterns(config.testing?.testFiles)
        const isTest = scopeMatcher(patterns.tests)
        const judged = judgedByWeakening(patterns)
        const perRepository = await Promise.all(repositories.map(async repository => {
            const from = base[repository.key] ?? 'HEAD'
            // Only tests and test configuration can earn a finding, so only they are diffed: a large unrelated
            // migration costs a listing, not its content. A rename is diffed with both its sides, so Git can pair it again.
            const listed = (await git(repository, ['diff', '--name-status', '-z', '--find-renames', from, '--'], { stdoutLimitBytes: GIT_CHANGE_OUTPUT_BYTES })).split('\0')
            const changed: string[][] = []
            for (let at = 0; at < listed.length - 1;) {
                const sides = /^[RC]/.test(listed[at]!) ? 2 : 1
                const paths = listed.slice(at + 1, at + 1 + sides)
                // A rename is this order's while either side is.
                if (paths.some(judged) && !paths.every(path => holder(repository.key, path) !== undefined)) changed.push(paths)
                at += 1 + sides
            }
            const command = ['-c', 'core.quotePath=true', '--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--text', '--find-renames', '--unified=0', from, '--']
            const room = MAX_ARGUMENTS - 1 - GIT_CHILD_CONFIG.length - command.length
            const files: DiffFile[] = []
            for (let batch: string[] = []; changed.length || batch.length;) {
                if (changed.length && batch.length + changed[0]!.length <= room) { batch.push(...changed.shift()!); continue }
                // --text reads a binary fixture as bytes, which are scanned, not parsed, so they need not be UTF-8.
                files.push(...parseDiff(await git(repository, [...command, ...batch], { stdoutLimitBytes: GIT_CHANGE_OUTPUT_BYTES, lenientText: true })))
                batch = []
            }
            for (const path of untracked.get(repository.key)!) {
                if (!isTest(path) || holder(repository.key, path) !== undefined) continue
                let content: string
                try {
                    admitRepositoryPath(repository.root, repository.identity, path, repository.sensitivePaths, browserAuthenticationTargets)
                    content = readBounded(repository.root, path, MAX_DIFF_BYTES).toString('utf8')
                } catch (error) { if (error instanceof RefusalError) continue; throw error }
                files.push({ old: '/dev/null', next: path, hunk: true, removed: false, removedLines: [], renamed: false, deleted: false, added: content.split('\n') })
            }
            return weakeningFindings(files, patterns).map(row => ({ ...row, repository: repository.key }))
        }))
        return { patterns, findings: perRepository.flat() }
    }
    // The files a checkout took from its default branch since the base by merging it: changed there since the base,
    // and still exactly as the last merged default-branch commit has them. Such a file is that branch's work, not the
    // order's; one the order also edited differs from it and stays the order's.
    const mergedFromDefault = async (repository: typeof repositories[number], from: string): Promise<ReadonlySet<string>> => {
        const tip = await gitIfAny(repository, ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/HEAD^{commit}'])
        if (!tip) return new Set()
        const merged = await gitIfAny(repository, ['merge-base', 'HEAD', tip])
        const since = merged && await gitIfAny(repository, ['merge-base', from, merged])
        if (!merged || !since || since === merged) return new Set()
        const list = async (args: readonly string[]) => (await git(repository, ['diff', '--name-only', '-z', '--no-renames', ...args, '--'],
            { stdoutLimitBytes: GIT_CHANGE_OUTPUT_BYTES })).split('\0').filter(Boolean)
        const [changedThere, differing] = await Promise.all([list([since, merged]), list([merged])])
        const edited = new Set(differing)
        return new Set(changedThere.filter(path => !edited.has(path)))
    }
    const holderOf = async (base: Readonly<Record<string, string>>, attribution: Attribution | undefined): Promise<Holder> => {
        const own = scopeMatcher(attribution?.own ?? [])
        const others = await Promise.all((attribution?.others ?? []).map(async other => ({ id: other.id, inScope: scopeMatcher(other.scope),
            differing: new Map(await Promise.all(repositories.map(async repository => {
                const [from, to] = [base[repository.key] ?? 'HEAD', other.base[repository.key] ?? 'HEAD']
                // An order accepted first, from a base this one's descends from, diffs from that earlier base: its grade sees
                // every change this one's does, so nothing it holds is hidden by leaving it there.
                if (from === to || await isAncestor(repository, to, from)) return [repository.key, new Set<string>()] as const
                return [repository.key, new Set((await git(repository, ['diff', '--name-only', '-z', '--no-renames', from, to, '--'],
                    { stdoutLimitBytes: GIT_CHANGE_OUTPUT_BYTES })).split('\0').filter(Boolean))] as const
            }))) })))
        const merged = new Map(await Promise.all(repositories.map(async repository =>
            [repository.key, await mergedFromDefault(repository, base[repository.key] ?? 'HEAD')] as const)))
        return (key, path) => {
            if (merged.get(key)?.has(path)) return DEFAULT_BRANCH_WORK
            const named = qualified(key, path)
            return attribution === undefined || own(named) ? undefined : others.find(other => other.inScope(named) && !other.differing.get(key)!.has(path))?.id
        }
    }
    const testWeakening = async (base: Readonly<Record<string, string>>, attribution?: Attribution) => {
        const [untracked, holder] = await Promise.all([untrackedFiles(), holderOf(base, attribution)])
        return weakeningWith(base, untracked, holder)
    }
    const review = async (base: Readonly<Record<string, string>>, scope: readonly string[], attribution?: Attribution) => {
        const [untracked, holder] = await Promise.all([untrackedFiles(), holderOf(base, attribution)])
        const [changed, weakening] = await Promise.all([changesWith(base, untracked, scope, holder), weakeningWith(base, untracked, holder)])
        return { changes: changed.files, weakening, otherOrders: changed.otherOrders }
    }
    const authenticEvaluator = async (): Promise<Readonly<{ evaluator: EvaluatorAuthority }> | Readonly<{ refusal: GradingRefusal }>> => {
        let evaluator: EvaluatorAuthority
        try { evaluator = await resolveEvaluator() }
        catch (error) { return { refusal: { code: 'EVALUATOR_UNAVAILABLE', message: errorCause(error), fix: `run ${cockpitCommand('sync', { config: config.source.path })}` } } }
        if (evaluator.restriction !== 'instructed' || sha256Hex(evaluator.bytes) !== evaluator.sha256) {
            return { refusal: { code: 'EVALUATOR_UNAVAILABLE', message: 'the shipped evaluator instructions could not be authenticated', fix: `run ${cockpitCommand('sync', { config: config.source.path })}` } }
        }
        return { evaluator }
    }
    const evaluatorUnavailable = async (): Promise<GradingRefusal | undefined> => {
        const authentic = await authenticEvaluator()
        return 'refusal' in authentic ? authentic.refusal : chainUnavailable(authentic.evaluator.chain)
    }
    const gradeIndependently = async (subject: GradingSubject): Promise<GradingResult> => {
        const authentic = await authenticEvaluator()
        if ('refusal' in authentic) return authentic
        const { evaluator } = authentic
        // The shipped instructions carry notes to cockpit's maintainers that are not addressed to the grader.
        const result = await evaluate({ chain: evaluator.chain, role: 'grader',
            document: gradingDocument(stripDevelopmentMarkers(evaluator.bytes), root, subject), schema: gradingSchema(subject.criteria),
            repository: root, timeoutMs: config.evaluatorTimeoutSeconds * 1_000, timeoutField: 'work.evaluator_timeout_seconds',
            executableDirectories: evaluator.executableDirectories ?? directories, environment: evaluator.environment ?? authorities.env })
        if (result.kind === 'refusal') return { refusal: { code: result.code, message: result.message, fix: result.fix } }
        const read = readGradingAnswer(result.value, subject)
        if ('problem' in read) return { refusal: { code: ENVIRONMENT_CODES.EVALUATOR_ANSWER_INVALID, message: read.problem, fix: 'rerun the command; if the answer is refused again, list another evaluator first in work.evaluators' } }
        return { criteria: read.criteria, evaluator: { tool: result.tool, fallbacks: result.fallbacks } }
    }
    const containers = async (): Promise<ContainerEvidence> => {
        const env = authorities.env
        const docker = await resolveDockerExecutable(env)
        if (docker.state !== 'available') return { state: 'no-docker', reason: docker.reason }
        const daemon = await selectLocalDockerDaemon(env, 30_000, executeProbe, { command: 'work recover',
            localOnly: 'a lock holder can be looked for only among the containers on this machine' })
        if (daemon.kind === 'refusal') return { state: 'unavailable', reason: daemon.diagnostic.message }
        const listed = await discoverMachineStacks({ executable: docker.value, context: daemon.dockerContext, ...env.DOCKER_HOST === undefined ? {} : { host: env.DOCKER_HOST },
            cwd: root, env: { PATH: env.PATH ?? '' }, timeoutMs: 30_000 }, executeProbe)
        if (!listed) return { state: 'unavailable', reason: `the containers cockpit labels could not be listed on Docker context ${daemon.dockerContext}; start Docker, or select the local context that runs cockpit stacks` }
        return { state: 'listed', context: daemon.dockerContext, containers: listed.resources.filter(row => row.kind === 'container').map(({ id, name, running }) => ({ id, name, running })) }
    }
    const composition: WorkApplicationComposition = {
        policy: { grading: config.grading }, caps: { wip: config.wipCap, attempts: config.attemptCap }, env: authorities.env,
        store: createWorkStore(root), unsyncedWork: async () => {
            const loaded = await loadCockpitConfig(config.source.path)
            if (loaded.kind !== 'complete') throw new RefusalError(loaded.diagnostics[0]?.message ?? 'cockpit.toml could not be loaded')
            const change = await observeGuardConfigChange(loaded.result.source.path, { sha256: loaded.result.source.sha256, config: loaded.result.config })
            // [testing] decides which files count as tests and what each stage runs, so it grades work as [work]
            // does; [browser] decides what a browser command reaches.
            const held = (field: string) => ['work', 'testing', 'browser'].some(table => field === table || field.startsWith(`${table}.`))
            return change?.kind === 'widening' ? change.fields.filter(held) : []
        }, orderIds, readOrder,
        readCriteriaFile: async (path: string) => parseCriteriaFile(readBounded(root, path, 65_536)),
        sourceDigests: async (order: Pick<WorkOrder, 'criteria'>) => Object.fromEntries(order.criteria.flatMap(row => row.source ? [row.source] : [])
            .map(source => [source, sha256Hex(readSource(source))])),
        heads, runCheck, evaluate: gradeIndependently, evaluatorUnavailable, testWeakening, review, browser, gate,
        ...config.docs ? { docs: config.docs } : {}, decisionRecords, readDocsFile, writeDecisionRecords, containers,
    }
    issuedCompositions.add(composition)
    return composition
}

type ConfiguredWorkApplicationCompositionResult =
    | Readonly<{ kind: 'complete'; composition: WorkApplicationComposition }>
    | Readonly<{ kind: 'refusal'; reason: string }>

function sameSource(left: SourceProvenance, right: SourceProvenance): boolean {
    return left.path === right.path && left.byteLength === right.byteLength && left.sha256 === right.sha256
}

function captureConfiguredInput(value: unknown): Readonly<{ configPath: string; env: Readonly<Record<string, string | undefined>> }> | undefined {
    try {
        if (!value || typeof value !== 'object' || Array.isArray(value) || isProxy(value)) return undefined
        const descriptors = Object.getOwnPropertyDescriptors(value)
        if (Reflect.ownKeys(descriptors).some(key => typeof key !== 'string')
            || Object.keys(descriptors).sort().join('\0') !== ['configPath', 'env'].join('\0')
            || Object.values(descriptors).some(row => !('value' in row))) return undefined
        const configPath = descriptors.configPath!.value
        const rawEnvironment = descriptors.env!.value
        if (typeof configPath !== 'string' || !isAbsolute(configPath) || resolve(configPath) !== configPath
            || !rawEnvironment || typeof rawEnvironment !== 'object' || Array.isArray(rawEnvironment) || isProxy(rawEnvironment)) return undefined
        const environmentDescriptors = Object.getOwnPropertyDescriptors(rawEnvironment)
        if (Reflect.ownKeys(environmentDescriptors).some(key => typeof key !== 'string')
            || Object.values(environmentDescriptors).some(row => !('value' in row)
                || row.value !== undefined && typeof row.value !== 'string')) return undefined
        return { configPath, env: Object.fromEntries(Object.entries(environmentDescriptors).map(([key, row]) => [key, row.value])) }
    } catch { return undefined } // A throwing accessor or proxy trap on caller-supplied input is malformed input the caller refuses.
}

function declaredCommandEnvironment(environment: Readonly<Record<string, string | undefined>>): Readonly<Record<string, string>> {
    return Object.fromEntries(INHERITED_TOOL_ENVIRONMENT.flatMap(name => {
        const value = environment[name]
        return typeof value === 'string' && value.length > 0 && !value.includes('\0') && Buffer.byteLength(value) <= 4_096 ? [[name, value]] : []
    }))
}

function productGateDependencies(root: string, source: SourceProvenance,
    repositories: readonly Readonly<{ identity: string; root: string; sensitivePaths: ReadonlySet<string>; forbiddenTargets: ReadonlySet<string> }>[],
    stageEnvironment: Readonly<Record<string, string>>, leaseEnvironment: () => Promise<Readonly<Record<string, string>>>,
    executableDirectories?: readonly string[]): GateDependencies {
    return {
        subject: async () => {
            if (!exactSource(source)) throw new RefusalError('configuration source changed during product gate')
            const observed = []
                        for (const repository of repositories) {
                observed.push(await observeRepositorySubject(repository, repository.root === root ? COORDINATION_PATHS : new Set(),
                    executableDirectories ?? DEFAULT_EXECUTABLE_DIRECTORIES, repository.sensitivePaths, repository.forbiddenTargets))
            }
            return sha256Hex(JSON.stringify({ source: sha256Hex(readBounded(root, relative(root, source.path))), repositories: observed }))
        },
        runProductTool: async (invocation: ProductGateInvocation) => {
            const observed = await executeBounded(root, invocation.command, executableDirectories ?? DEFAULT_EXECUTABLE_DIRECTORIES,
                invocation.timeoutSeconds * 1_000, { kind: 'declared', env: { ...stageEnvironment, ...await leaseEnvironment() }, timeoutField: 'testing.stages[].timeout_seconds' })
            if (observed.kind !== 'executed') return { kind: 'unavailable' as const, reason: observed.reason, ...productFailure(invocation.command, observed) ? {} : { stop: 'command-unavailable' as const } }
            const output = await saveStageOutput(root, invocation, `${observed.stdout}${observed.stderr}`, observed.truncated, observed.exitCode !== 0)
            return { kind: 'executed' as const, exitCode: observed.exitCode, signal: null, outputBytes: observed.observedBytes ?? 0,
                assertion: observed.exitCode === 0 ? 'passed' as const : 'failed' as const, ...output ? { output } : {} }
        },
    }
}

const STAGE_OUTPUT_TAIL_LINES = 40
const STAGE_OUTPUT_LINE_CHARACTERS = 2_000

// A stage's combined output is kept where cockpit keeps machine-local files, which Git ignores, so a
// failing run can be read without running the test command again. The file holds what executeBounded
// retained (the end of long output); a failed stage also reports that file and the last lines.
async function saveStageOutput(root: string, invocation: ProductGateInvocation, text: string, truncated: boolean, failed: boolean): Promise<StageOutput | undefined> {
    const name = `test-run-${invocation.gate}-${invocation.stage}`
    const saved = await writeCockpitLocalFiles(root, [{ name, bytes: `${truncated ? '[output truncated to its end]\n' : ''}${text}` }])
    const lines = text.split('\n')
    if (lines.at(-1) === '') lines.pop()
    const tail = lines.slice(-STAGE_OUTPUT_TAIL_LINES).map(line => line.length > STAGE_OUTPUT_LINE_CHARACTERS ? `${line.slice(0, STAGE_OUTPUT_LINE_CHARACTERS)}[...]` : line)
    if (saved.kind === 'refusal') return { saveError: saved.message, ...failed ? { tail } : {} }
    return failed ? { path: join(root, '.cockpit', 'local', name), tail } : undefined
}

// What `session` would hand a command, for a stack this checkout holds: the leased ports and entrypoints
// the stack was started with. A checkout with no stack or lease gives none, so a stage without the
// stack runs as it would; any other failure to read the lease is raised, because a stage that
// falls back to the base ports can reach another checkout's stack.
async function leasedStackEnvironment(configPath: string, env: Readonly<Record<string, string | undefined>>): Promise<Readonly<Record<string, string>>> {
    const lifecycle = createLifecycleCommandAdapters({ configPath, env, sessionId: 'cockpit-work-application-read-only', timeoutMs: 30_000 }, executeProbe)
    const loaded = await lifecycle.load({ configPath })
    if (loaded.kind !== 'complete') {
        if (loaded.diagnostics.some(({ code }) => code === ENVIRONMENT_CODES.ENVIRONMENT_NOT_DECLARED)) return {}
        throw new RefusalError(`the stack lease could not be read: ${loaded.diagnostics.map(row => row.message).join('; ') || 'lifecycle context is unavailable'}`)
    }
    const context = loaded.result
    const stored = await readState(context.namespace.paths.lifecycle(context.stackId))
    if (stored.kind === 'missing') return {}
    if (stored.kind !== 'complete') throw new RefusalError('the stack lease could not be read: lifecycle state is unavailable')
    const record = decodeLifecycleRecord(stored.value, context)
    if (!record) throw new RefusalError('the stack lease could not be read: lifecycle state is malformed')
    if (record.value.teardownComplete) return {}
    // The recorded declaration, as sleep reads it: the lease is what the stack started with.
    const retained = await observeRetainedPortFamily({ namespace: context.namespace, stackId: context.stackId,
        holderId: record.value.holderId, checkoutId: context.checkoutId, config: 'recorded' })
    if (retained.kind !== 'complete') {
        if (retained.diagnostics.some(({ code }) => code === ENVIRONMENT_CODES.CLAIM_CO_TENANT)) return {}
        throw new RefusalError(`the stack lease could not be read: ${retained.diagnostics[0]?.message ?? 'retained ports are unavailable'}`)
    }
    const entrypoints = deriveEntrypoints({ lease: retained.lease, declarations: context.entrypointDerivatives })
    if (entrypoints.kind !== 'complete') throw new RefusalError(`the stack lease could not be read: ${entrypoints.diagnostics[0]?.message ?? 'declared entrypoints are unavailable'}`)
    return leaseVariables(retained.lease.ports, entrypoints.values)
}

function executableDirectoriesFromEnvironment(environment: Readonly<Record<string, string | undefined>>): readonly string[] {
    const candidates = (environment.PATH ?? '').split(delimiter).filter(Boolean)
    if (!candidates.length || candidates.length > 64) throw new RefusalError('bounded executable search path is unavailable')
    const directories: string[] = []
    for (const candidate of candidates) {
        if (!isAbsolute(candidate) || resolve(candidate) !== candidate) continue
        try {
            const canonical = realpathSync(candidate)
            if (canonical === candidate && lstatSync(candidate).isDirectory() && !directories.includes(candidate)) directories.push(candidate)
        } catch (error) {
            // A PATH entry that is absent or unreachable holds nothing a shell would run, so it is skipped as a shell skips it.
            if (hasErrorCode(error, 'ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP')) continue
            throw error
        }
    }
    if (!directories.length) throw new RefusalError('canonical executable search directories are unavailable')
    return directories
}

export async function createConfiguredWorkApplicationComposition(input: Readonly<{
    configPath: string
    env: Readonly<Record<string, string | undefined>>
}>, options: Readonly<{
    /** Grade with only this tool, with no fallback: the person named the grader for this run. */
    evaluator?: EvaluatorTool
}> = {}): Promise<ConfiguredWorkApplicationCompositionResult> {
    const captured = captureConfiguredInput(input)
    if (!captured) return { kind: 'refusal', reason: 'Configured work application requires a closed canonical config path and environment' }
    try {
        const projection = await prepareWorkApplicationAuthorities({ configPath: captured.configPath })
        if (projection.kind !== 'work-application-authorities') {
            return { kind: 'refusal', reason: projection.diagnostics.map(row => `${row.code}: ${row.message}`).join('; ') }
        }
        const authority = consumeWorkApplicationAuthorities(projection)
        if (!authority || !exactSource(authority.workEnvironment.source)) {
            return { kind: 'refusal', reason: 'Current generated work application authority is unavailable' }
        }
        const config: WorkEnvironmentApplicationConfig = authority.workEnvironment
        if (config.source.path !== captured.configPath || config.cockpitRoot !== dirname(captured.configPath)) {
            return { kind: 'refusal', reason: 'Generated work application authority does not match the selected configuration' }
        }
        const executableDirectories = executableDirectoriesFromEnvironment(captured.env)
        const declaredEnvironment = declaredCommandEnvironment(captured.env)
        const resolveEvaluator = async (): Promise<EvaluatorAuthority> => ({ path: authority.evaluator.path, bytes: authority.evaluator.bytes,
            sha256: authority.evaluator.sha256, restriction: authority.evaluator.restriction, executableDirectories,
            chain: await locateEvaluators(options.evaluator ? [options.evaluator] : config.evaluatorsDeclared ? config.evaluators : defaultEvaluatorOrder(config.evaluators, captured.env), executableDirectories), environment: captured.env })
        const resolveBrowser = async (): Promise<BrowserAuthority> => {
            if (!config.browser) throw new RefusalError('browser application projection is unavailable')
            const current = await prepareGeneratedEnvironmentCurrentness({ configPath: captured.configPath })
            if (current.outcome.kind !== 'complete' || current.outcome.result.dryRun) {
                throw new RefusalError('browser requires a current generated publication and active retained lease')
            }
            const projected = projectWorkApplicationAuthorities(current.outcome.result.application)
            const currentAuthority = projected && consumeWorkApplicationAuthorities(projected)
            const browserAuthority = currentAuthority?.browser
            if (!browserAuthority || currentAuthority.workEnvironment.source.sha256 !== config.source.sha256
                || !exactSource(currentAuthority.workEnvironment.source)) throw new RefusalError('current browser application authority is unavailable')
            if (captured.env.HOME !== process.env.HOME || captured.env.XDG_STATE_HOME !== process.env.XDG_STATE_HOME) {
                throw new RefusalError('browser state environment differs from canonical generated currentness')
            }
            const lifecycle = createLifecycleCommandAdapters({ configPath: captured.configPath, env: captured.env,
                sessionId: 'cockpit-work-application-read-only', timeoutMs: 30_000 }, executeProbe)
            const loaded = await lifecycle.load({ configPath: captured.configPath })
            if (loaded.kind !== 'complete' || !sameSource(loaded.result.source, config.source)
                || loaded.result.namespace.paths.lifecycle(loaded.result.stackId).path
                    !== browserAuthority.namespace.paths.lifecycle(loaded.result.stackId).path) throw new RefusalError('authenticated browser lifecycle authority is unavailable')
            const stored = await readState(browserAuthority.namespace.paths.lifecycle(loaded.result.stackId))
            if (stored.kind !== 'complete') throw new RefusalError('browser lifecycle state is unavailable')
            const record = decodeLifecycleRecord(stored.value, loaded.result)
            if (!record) throw new RefusalError('browser lifecycle state is malformed')
            const retained = await observeRetainedPortFamily({ namespace: browserAuthority.namespace, stackId: loaded.result.stackId,
                holderId: record.value.holderId, checkoutId: loaded.result.checkoutId, config: loaded.result.ports })
            if (retained.kind !== 'complete') throw new RefusalError('retained application ports are unavailable')
            const entrypoints = deriveEntrypoints({ lease: retained.lease, declarations: loaded.result.entrypointDerivatives })
            if (entrypoints.kind !== 'complete') throw new RefusalError('declared application routes are unavailable')
            const runtime = browserAuthority.runtime
            const mcp = browserAuthority.mcp
            const connection = runtime.connection
            if (connection.kind === 'remote' && mcp.args.filter(argument => argument === connection.endpoint).length !== 1) {
                throw new RefusalError('browser MCP declaration does not uniquely bind its current endpoint')
            }
            const origins = entrypoints.values.filter(row => row.kind === 'origin')
            if (origins.length !== 1) throw new RefusalError('browser application requires exactly one declared HTTP origin')
            const originUrl = new URL(origins[0]!.value)
            const declaredNames = new Set(loaded.result.entrypointDerivatives.map(row => row.name))
            const routeNames = new Map<string, string>()
            const routesByUrl = new Map<string, Readonly<{ name: string; path: string }>>()
            for (const row of entrypoints.values) {
                if (!declaredNames.has(row.name)) continue
                let url: URL
                try { url = new URL(row.value) } catch { continue } // A value that is not a URL is no browser route; an empty route set is refused below.
                if (url.origin !== originUrl.origin) continue
                const prior = routeNames.get(row.name)
                if (prior !== undefined && prior !== url.href) throw new RefusalError('browser application routes are missing or ambiguous')
                routeNames.set(row.name, url.href)
                const policyUrl = `${url.origin}${url.pathname}${url.search}`
                if (!routesByUrl.has(policyUrl)) routesByUrl.set(policyUrl, { name: row.name, path: `${url.pathname}${url.search}` })
            }
            const routes = [...routesByUrl.values()]
            if (!routes.length) throw new RefusalError('browser application routes are missing or ambiguous')
            const skillBytes = browserAuthority.skillTemplate.bytes
            if (sha256Hex(skillBytes) !== browserAuthority.skillTemplate.sha256) throw new RefusalError('browser skill template authority is malformed')
            const harnessRows = config.browser.harnesses.flatMap(row => isGuardSurfaceTarget(row.target)
                ? [{ target: row.target, version: row.version }] : [])
            const rendered = renderBrowserSurfaces({ runtime, cockpitDirectory: config.cockpitRoot,
                harnesses: harnessRows, mcp, approved: true,
                testPackage: observeBrowserProjectPackage({ runtime, cockpitDirectory: config.cockpitRoot,
                    artifactRoot: runtime.cliArtifactRoot }), skillTemplate: skillBytes })
            const client = [...rendered.clients].sort((left, right) => left.target.localeCompare(right.target))[0]
            if (!client) {
                throw new RefusalError(`authenticated browser project client is unavailable: no browser.harnesses row names a harness cockpit can drive; `
                    + `add one in ${captured.configPath}, then run ${cockpitCommand('sync', { config: captured.configPath })}`)
            }
            return { runtime, client,
                policy: issueBrowserRoutePolicy(runtime, { origin: originUrl.origin, routes }),
                ...(runtime.authentication.posture === 'real' ? { state: {
                    namespace: browserAuthority.namespace, stackId: loaded.result.stackId, ownerId: record.value.holderId,
                } } : {}) }
        }
        // Work orders and gates read each sibling where `cockpit use` serves it, as the stack does.
        const recorded = await readSiblingCheckouts(config.cockpitRoot)
        if (recorded.kind !== 'complete') return { kind: 'refusal', reason: `${recorded.diagnostic.code}: ${recorded.diagnostic.message}; ${recorded.diagnostic.fix}` }
        const served = servedSiblings(config.cockpitRoot, { cockpit: { siblings_root: config.siblingsRoot }, sibling: config.siblings }, recorded.checkouts)
        const gone = await missingServedCheckout(served)
        if (gone) return { kind: 'refusal', reason: `${gone.code}: ${gone.message}; ${gone.fix}` }
        const siblingRoots = config.siblings.map(row => ({ root: servedPath(served, row.slug), environmentFiles: row.environmentFiles }))
        const gateBrowserAuthenticationTargets = new Set((config.browser?.authentication.states ?? []).map(row => resolve(config.cockpitRoot, row.path)))
        const gateRepositories = [
            { identity: config.cockpitName, root: config.cockpitRoot,
                sensitivePaths: repositoryEnvironmentInstancePaths(config.cockpitRoot, siblingRoots),
                forbiddenTargets: gateBrowserAuthenticationTargets },
            ...siblingRoots.map((row, index) => ({ identity: `siblings/${config.siblings[index]!.slug}`, root: row.root,
                sensitivePaths: repositoryEnvironmentInstancePaths(row.root, siblingRoots),
                forbiddenTargets: gateBrowserAuthenticationTargets })),
        ]
        const reads = createReadCommandAdapters({ configPath: captured.configPath, env: captured.env,
            sessionId: 'cockpit-work-gate-read-only', timeoutMs: 30_000 }, executeProbe)
        const gateRuntime = async (): Promise<Readonly<{
            stack: NonNullable<GateRequest['stack']>
            evidence?: Readonly<{ snapshot: EnvironmentSnapshot; capture: () => Promise<RuntimeEvidence> }>
        }>> => {
            try {
                const initial = await reads.environment.observe({ configPath: captured.configPath })
                return { stack: { state: 'available' as const }, evidence: {
                    snapshot: initial.snapshot,
                    capture: async () => (await reads.environment.observe({ configPath: captured.configPath })).evidence,
                } }
            } catch (error) {
                return { stack: { state: 'unavailable' as const,
                    reason: `authenticated runtime observation failed: ${errorCause(error)}` } }
            }
        }
        const composition = createWorkApplicationComposition(config, {
            env: captured.env, executableDirectories, declaredEnvironment,
            resolveEvaluator,
            ...(config.browser ? { resolveBrowser } : {}),
            testing: { registry: authority.testing.registry,
                dependencies: productGateDependencies(config.cockpitRoot, config.source, gateRepositories,
                    declaredEnvironment, () => leasedStackEnvironment(captured.configPath, captured.env), executableDirectories), runtime: gateRuntime },
        }, served)
        return { kind: 'complete', composition }
    } catch (error) {
        return { kind: 'refusal', reason: `Configured work application is unavailable: ${errorCause(error)}` }
    }
}

