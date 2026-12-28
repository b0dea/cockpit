import { createHash, randomBytes } from 'node:crypto'
import { dirname, isAbsolute, normalize, relative, resolve, sep } from 'node:path'
import { lstat, realpath } from 'node:fs/promises'
import { parseDocument } from 'yaml'
import { readBoundedFile } from '../bounded-read.js'
import { authenticatedExecutionOutcome, failedStepStderr, type ExecuteProbeOutcome } from '../environment-exec/execute.js'
import { MAX_COLD_START_SECONDS, stackEnvFilePath } from '../schema.js'
import { consumeMachineFloorConfigProjection, type MachineFloorConfigProjection } from '../config/load.js'
import {
    RefusalError,
    DOCKER_CLIENT_ENVIRONMENT,
    ENVIRONMENT_CODES,
    errorCause,
    hasErrorCode,
    isCanonicalTimestamp,
    HOST_PROCESS_CONTROL_ENV,
    snapshotExecutionPlan,
    snapshotExecutionStep,
    snapshotJson,
    OBSERVATION_REASON_BYTE_LIMIT,
    type EnvironmentCommandOutcome,
    type EnvironmentDiagnostic,
    type EnvironmentObservation,
    type ExecutionPlan,
    type ExecutionStep,
    type RefusalCode,
    type CockpitId,
    type StackId,
} from './contract.js'
import { compareBindSources, composeJobs, composeProjectDirectory } from './compose-topology.js'
import { isResolvedDockerExecutable, resolvedDockerExecutable, resolvedExecutable, type ResolvedExecutable } from './executable.js'
import {
    isIssuedListenerHost,
    observeSessionListeners,
    type ListenerHost,
} from './claims.js'
import { stackId as deriveStackId } from './identity.js'
import {
    inspectPortLeaseProjection,
    observePortListeners,
    readPortLeaseHolders,
    revalidatePortLeaseProjection,
    type PortLeaseProjection,
    type PortListenerBinding,
    profileVariables,
} from './ports.js'
import type { StateNamespace } from './state.js'
import { consumeSetupCheckoutProjection, type ConsumedSetupCheckoutObservation, type SetupCheckoutProjection } from './setup-observation.js'
import { composeProcessEnvironment } from './compose-environment.js'
import { standInValues, suppliedVariables, unresolvedComposeVariables } from './compose-variables.js'
import { parseEnvKeys } from './env-keys.js'
import { exactOwnKeys } from '../exact-keys.js'

const OWNER = 'runtime-planning'

export const observationDeclarations = Object.freeze([
    { id: 'runtime-availability', owner: OWNER, postures: ['mounted'], stages: [{ stage: 'bootstrap', disposition: 'required' }, { stage: 'steady', disposition: 'required' }], code: ENVIRONMENT_CODES.RUNTIME_UNAVAILABLE },
    { id: 'mount-posture', owner: OWNER, postures: ['mounted'], stages: [{ stage: 'bootstrap', disposition: 'required' }, { stage: 'steady', disposition: 'required' }], code: ENVIRONMENT_CODES.MOUNT_POSTURE_UNAVAILABLE },
] as const)

export const runtimeHealthObservationDeclarations = Object.freeze([
    { id: 'runtime-mount-materialization', owner: OWNER, postures: ['running-stack'], stages: [{ stage: 'bootstrap', disposition: 'required' }, { stage: 'steady', disposition: 'required' }], code: ENVIRONMENT_CODES.MOUNT_MATERIALIZATION_UNAVAILABLE },
    { id: 'runtime-port-family', owner: OWNER, postures: ['running-stack'], stages: [{ stage: 'bootstrap', disposition: 'not-applicable', reason: 'ports are leased after the first seed' }, { stage: 'steady', disposition: 'required' }], code: ENVIRONMENT_CODES.PORT_FAMILY_COLLISION },
] as const)

interface RuntimeObservationContract {
    readonly operation: RuntimeOperation
    readonly stackId: StackId
    readonly coldStartLimitMillis: number
    readonly expectedMountSources: readonly string[]
    readonly permittedMountSources: readonly string[]
    readonly runtimeExecutable: ResolvedExecutable
    readonly cwd: string
    readonly env: Readonly<Record<string, string>>
    readonly runtimeVersion: string
    readonly composeVersion: string
    readonly projectName: string
    readonly activeProfiles: readonly string[]
    readonly configSha256: string
    readonly interpolatedNames: readonly string[]
    readonly portLeaseProjection?: PortLeaseProjection
}
const issuedRuntimePlans = new WeakMap<object, RuntimeObservationContract>()

type RuntimeOperation = 'validate' | 'up' | 'down'

interface RuntimeAdapterInput {
    runtime: { name: 'docker'; version: string; executableSha256: string }
    composeVersion: string
    executable: ResolvedExecutable
    operation: RuntimeOperation
    cwd: string
    composeFiles: readonly ComposeArtifact[]
    projectName: string
    env: Readonly<Record<string, string>>
    ports: readonly number[]
    labels: Readonly<Record<string, string>>
    timeoutMs: number
    activeProfiles?: readonly string[]
    stackId?: StackId
    coldStartLimitMillis?: number
    expectedMountSources?: readonly string[]
}

interface RuntimePlanResult {
    runtime: 'docker'
    operation: RuntimeOperation
    projectName: string
}

export interface ComposeArtifact {
    reference: string
    canonicalPath: string
    source: string
    sha256: string
}

const COMPOSE_BYTE_LIMIT = 1_048_576

/** The caller's variables the Docker client reads, and nothing else. */
export function dockerClientEnvironment(env: Readonly<Record<string, string | undefined>>): Readonly<Record<string, string>> {
    return Object.fromEntries(Object.entries(env)
        .filter((entry): entry is [string, string] => DOCKER_CLIENT_ENVIRONMENT.has(entry[0]) && typeof entry[1] === 'string'))
}

/** A Compose file inside `root`, read once by its canonical path; undefined when it escapes, moved, or does not hold `expectedSha256`. */
export async function readComposeArtifact(root: string, reference: string, expectedSha256?: string): Promise<ComposeArtifact | undefined> {
    if (typeof reference !== 'string' || reference.length === 0 || reference.includes('\0')) return undefined
    const expected = resolve(root, reference)
    const relation = relative(root, expected)
    if (relation === '..' || relation.startsWith(`..${sep}`) || isAbsolute(relation)) return undefined
    try {
        const canonicalPath = await realpath(expected)
        if (canonicalPath !== expected) return undefined
        const read = readBoundedFile(canonicalPath, COMPOSE_BYTE_LIMIT)
        if (read.kind !== 'complete') return undefined
        const source = new TextDecoder('utf-8', { fatal: true }).decode(read.bytes)
        const sha256 = createHash('sha256').update(read.bytes).digest('hex')
        return expectedSha256 === undefined || sha256 === expectedSha256 ? { reference, canonicalPath, source, sha256 } : undefined
    } catch {
        // Callers treat any unreadable or changed artifact as no file authority and refuse or report unavailable.
        return undefined
    }
}

// `KEY={fill}`, which a template writes for a value only a person has. A trailing comment and Compose's `${fill}` are not one.
const UNFILLED_VALUE = /^[^=]*=(?:(?!\s#).)*(?<!\$)\{fill\}/

/** An `environment.env_files` entry inside `root`: the names it sets, those still `{fill}`, and its digest. Its values stay in the file. */
export async function readComposeEnvFile(root: string, reference: string): Promise<
    Readonly<{ kind: 'complete'; file: ComposeEnvFile; unfilled: readonly string[] }> | Readonly<{ kind: 'missing' | 'unavailable'; reason: string }>> {
    const artifact = await readComposeArtifact(root, reference)
    if (!artifact) {
        const absent = await lstat(resolve(root, reference)).then(() => false, (error: unknown) => hasErrorCode(error, 'ENOENT'))
        return absent ? { kind: 'missing', reason: 'it does not exist' }
            : { kind: 'unavailable', reason: 'it is larger than 1 MiB, not UTF-8 text, or reached through a symbolic link' }
    }
    // Compose reads some lines cockpit does not, such as KEY: value and a value in backticks, so a control variable is
    // looked for on every line, and a file with a line that is no plain assignment is not vouched for.
    const control = artifact.source.split('\n').map((line) => /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*[=:]/.exec(line)?.[1])
        .find((name) => name !== undefined && HOST_PROCESS_CONTROL_ENV.test(name))
    if (control !== undefined) return { kind: 'unavailable', reason: `it sets ${control}, which ${control.startsWith('COCKPIT_') ? 'cockpit sets for each active profile' : 'would change how Docker Compose itself runs'}` }
    const { keys, unassigned } = parseEnvKeys(artifact.source)
    if (unassigned > 0) return { kind: 'unavailable', reason: 'it holds a line that is not KEY=value' }
    // Compose takes the last line that sets a name.
    const last = new Map(artifact.source.split('\n').flatMap((line) => {
        const name = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line)?.[1]
        return name === undefined ? [] : [[name, UNFILLED_VALUE.test(line)] as const]
    }))
    const unfilled = [...last].flatMap(([name, open]) => open ? [name] : [])
    return { kind: 'complete', unfilled, file: { path: artifact.canonicalPath, sha256: artifact.sha256, names: keys.map(({ name }) => name).sort(),
        empty: keys.filter(({ valueless, quotedEmpty }) => valueless || quotedEmpty).map(({ name }) => name).sort() } }
}

// A literal fix, so the diagnostic inventory captures it.
export function envFileUnavailable(entry: Parameters<typeof stackEnvFilePath>[0], reason: string): EnvironmentDiagnostic {
    const reference = stackEnvFilePath(entry)
    return {
        severity: 'error',
        code: 'COMPOSE_ENV_FILE_UNAVAILABLE' satisfies typeof ENVIRONMENT_CODES.COMPOSE_ENV_FILE_UNAVAILABLE,
        target: reference,
        message: `environment.env_files lists ${reference}, which cockpit cannot hand to Compose: ${reason}`,
        fix: typeof entry === 'string'
            ? 'create the file with the project\'s own preparation, which environment.prepare can run in every checkout, or in a linked worktree copy it from the checkout that has it, or remove it from environment.env_files in cockpit.toml'
            : 'run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs setup --config <your cockpit.toml>, which creates a missing file from its template; correct one that is there but cannot be used',
    }
}

export async function readComposeArtifacts(root: string, references: readonly string[]): Promise<readonly ComposeArtifact[] | undefined> {
    const artifacts: ComposeArtifact[] = []
    for (const reference of references) {
        const artifact = await readComposeArtifact(root, reference)
        if (!artifact) return undefined
        artifacts.push(artifact)
    }
    return artifacts
}

/** Each `[[sibling]] var` and the absolute sibling directory it names. */
type SiblingDirectoryVariables = Readonly<Record<string, string>>

export type RuntimeAdapterAuthority =
    /** A stack's own Compose files, which interpolate the lease, the sibling directories and their own defaults. */
    Readonly<{ ownComposeFiles: true; cockpitId: CockpitId; stackId: StackId; portLeaseProjection?: PortLeaseProjection; siblingDirectories?: SiblingDirectoryVariables
        envFiles?: readonly ComposeEnvFile[]
        /** The cockpit's own `environment.mounted_paths`, which a service may bind but need not. */
        permittedMountSources?: readonly string[]
        /** Removing a stack needs none of its values, so a variable nothing sets does not hold it up. */
        teardown?: true }>

/** An `environment.env_files` entry as Compose is handed it: the names it sets, never their values. */
export interface ComposeEnvFile { readonly path: string; readonly sha256: string; readonly names: readonly string[]; readonly empty: readonly string[] }

const RUNTIME_AUTHORITY_OPTIONS = ['portLeaseProjection', 'siblingDirectories', 'envFiles', 'permittedMountSources', 'teardown'] as const

function composeEnvFiles(value: unknown): readonly ComposeEnvFile[] | undefined {
    if (value === undefined) return []
    if (!Array.isArray(value) || value.length > 16 || value.some((file) => file === null || typeof file !== 'object'
        || !exactOwnKeys(file, ['path', 'sha256', 'names', 'empty']) || typeof file.path !== 'string' || !isAbsolute(file.path)
        || normalize(file.path) !== file.path || !SHA256.test(file.sha256)
        || !Array.isArray(file.names) || file.names.some((name: unknown) => typeof name !== 'string' || HOST_PROCESS_CONTROL_ENV.test(name))
        || !Array.isArray(file.empty) || file.empty.some((name: unknown) => !file.names.includes(name)))) return undefined
    return value as readonly ComposeEnvFile[]
}

const UNRESOLVED_TOKEN = /(?<!\$)\$(?:\{[^}]*\}|[A-Za-z_][A-Za-z0-9_]*)|\{\{[^}]*\}\}/

const PROJECT_NAME = /^[a-z0-9][a-z0-9_-]*$/
const REMOTE_REFERENCE = /^[A-Za-z][A-Za-z0-9+.-]*:/
const MAX_TIMEOUT_MS = 300_000
const OUTPUT_LIMIT_BYTES = 65_536
const LOG_OUTPUT_LIMIT_BYTES = 1_048_576
const RUNTIME_OPERATIONS = ['validate', 'up', 'down'] as const
const SHA256 = /^[a-f0-9]{64}$/
const VERSION = /^\d+\.\d+\.\d+$/
// What Docker and Compose print: a numeric core and an optional vendor suffix, such as Docker
// Desktop's `2.29.7-desktop.1`. Accepting only the bare core refused every Docker Desktop runtime.
// Floors and comparisons use the core; the full string stays as evidence.
const OBSERVED_VERSION = /^(\d+\.\d+\.\d+)(?:[-+][0-9A-Za-z.-]+)?$/

/** The numeric core of a version Docker or Compose printed, or undefined when it has none. */
export function observedVersionCore(value: string): string | undefined {
    return value.match(OBSERVED_VERSION)?.[1]
}

function captureOwnValues(value: unknown, keys: readonly string[]): Readonly<Record<string, unknown>> | undefined {
    try {
        if (value === null || typeof value !== 'object' || Array.isArray(value) || !exactOwnKeys(value, keys)) return undefined
        const descriptors = Object.getOwnPropertyDescriptors(value)
        const captured: Record<string, unknown> = {}
        for (const key of keys) {
            const descriptor = descriptors[key]
            if (!descriptor || !('value' in descriptor)) return undefined
            captured[key] = descriptor.value
        }
        return captured
    } catch {
        // A throwing accessor or proxy trap makes the input unreadable, which the caller refuses.
        return undefined
    }
}

function isMountSources(value: unknown): value is readonly string[] {
    return Array.isArray(value) && value.length <= 4_096 && new Set(value).size === value.length
        && value.every((path) => typeof path === 'string' && isAbsolute(path) && normalize(path) === path && !path.includes('\0'))
}

function runtimeAdapterInput(value: unknown): RuntimeAdapterInput | undefined {
    const baseKeys = ['runtime', 'composeVersion', 'executable', 'operation', 'cwd', 'composeFiles', 'projectName', 'env', 'ports', 'labels', 'timeoutMs']
    const ownedKeys = [...baseKeys, 'stackId', 'coldStartLimitMillis', 'expectedMountSources']
    if (value === null || typeof value !== 'object' || Array.isArray(value)
        || !([baseKeys, [...baseKeys, 'activeProfiles'], ownedKeys, [...ownedKeys, 'activeProfiles']]
            .some((keys) => exactOwnKeys(value, keys)))) return undefined
    const input = value as Partial<RuntimeAdapterInput>
    if (input.runtime === null || typeof input.runtime !== 'object' || !exactOwnKeys(input.runtime, ['name', 'version', 'executableSha256'])
        || Object.values(input.runtime).some((part) => typeof part !== 'string')
        || !isResolvedDockerExecutable(input.executable)
        || !Array.isArray(input.composeFiles) || !Array.isArray(input.ports)
        || input.env === null || typeof input.env !== 'object' || Array.isArray(input.env)
        || input.labels === null || typeof input.labels !== 'object' || Array.isArray(input.labels)
        || Object.entries(input.env).some(([key, part]) => key.length === 0 || typeof part !== 'string')
        || Object.entries(input.labels).some(([key, part]) => key.length === 0 || typeof part !== 'string')
        || input.ports.some((port) => typeof port !== 'number')
        || typeof input.composeVersion !== 'string' || typeof input.operation !== 'string' || typeof input.cwd !== 'string'
        || typeof input.projectName !== 'string' || typeof input.timeoutMs !== 'number'
        || input.stackId !== undefined && (typeof input.stackId !== 'string' || !/^stack:[a-f0-9]{64}$/.test(input.stackId))
        || input.coldStartLimitMillis !== undefined && (!Number.isSafeInteger(input.coldStartLimitMillis) || input.coldStartLimitMillis < 1)
        || input.expectedMountSources !== undefined && !isMountSources(input.expectedMountSources)
        || input.activeProfiles !== undefined && (!Array.isArray(input.activeProfiles)
            || input.activeProfiles.length > 64 || new Set(input.activeProfiles).size !== input.activeProfiles.length
            || input.activeProfiles.some((profile) => typeof profile !== 'string' || !SERVICE_ID.test(profile)))
        || input.composeFiles.some((artifact) => artifact === null || typeof artifact !== 'object'
            || !exactOwnKeys(artifact, ['reference', 'canonicalPath', 'source', 'sha256'])
            || Object.values(artifact).some((part) => typeof part !== 'string'))) return undefined
    return {
        ...input,
        ...(input.expectedMountSources === undefined
            ? {}
            : { expectedMountSources: [...input.expectedMountSources].sort() }),
        ...(input.activeProfiles === undefined ? {} : { activeProfiles: [...input.activeProfiles].sort() }),
    } as RuntimeAdapterInput
}

export function classifyResolvedRuntimeLiterals(values: readonly string[]): 'resolved' | 'unresolved' | 'unsafe' {
    let captured: unknown[]
    try {
        if (!Array.isArray(values)) return 'unsafe'
        const length = values.length
        const keys = Object.keys(values)
        if (!Number.isSafeInteger(length) || length < 0 || length > 4_096
            || keys.length !== length || keys.some((key, index) => key !== String(index))) return 'unsafe'
        captured = keys.map((key) => (values as unknown as Record<string, unknown>)[key])
    } catch {
        // A throwing accessor or proxy trap makes the list unsafe, which the caller refuses.
        return 'unsafe'
    }
    const owned = snapshotJson(captured)
    if (!Array.isArray(owned) || owned.some((value) => typeof value !== 'string')) return 'unsafe'
    if (owned.some((value) => UNRESOLVED_TOKEN.test(value as string))) return 'unresolved'
    if (owned.some((value) => (value as string).includes('\0'))) return 'unsafe'
    return 'resolved'
}

function refusal<T = RuntimePlanResult>(
    code: RefusalCode,
    message: string,
    target: string,
): EnvironmentCommandOutcome<T> {
    return {
        kind: 'refusal',
        status: 2,
        diagnostics: [{ severity: 'error', code, message, target }],
        result: null,
    }
}

type MachineFloorPlanInput = {
    readonly runtimeExecutable: ResolvedExecutable
    readonly diskExecutable: ResolvedExecutable
    readonly cwd: string
    readonly env: Readonly<Record<string, string>>
    readonly timeoutMs: number
    readonly authority?: MachineFloorAuthority
} | {
    readonly runtimePlan: ExecutionPlan
    readonly diskExecutable: ResolvedExecutable
    readonly timeoutMs: number
    readonly authority?: MachineFloorAuthority
}
interface MachineFloorThresholds {
    readonly memoryBytes: number
    readonly cpuMillis: number
    readonly freeDiskBytes: number
}

declare const machineFloorEvidenceBrand: unique symbol
export interface MachineFloorEvidence {
    readonly [machineFloorEvidenceBrand]: true
    readonly memoryBytes: number
    readonly cpuMillis: number
    readonly freeDiskBytes: number
    readonly observedAt: string
    readonly stackId?: StackId
    readonly floor?: MachineFloorThresholds
}

const issuedMachineFloorEvidence = new WeakSet<object>()

export interface MachineFloorAuthority { readonly kind: 'machine-floor-authority' }
const issuedMachineFloorAuthorities = new WeakMap<object, Readonly<{
    stackId: StackId
    checkoutPath: string
    configSha256: string
    floor: MachineFloorThresholds
}>>()

export function issueMachineFloorAuthority(input: {
    readonly configuration: MachineFloorConfigProjection
    readonly checkout: SetupCheckoutProjection
}): Readonly<{ authority: MachineFloorAuthority; checkout: ConsumedSetupCheckoutObservation }> | undefined {
    if (input === null || typeof input !== 'object' || Array.isArray(input)
        || !exactOwnKeys(input, ['configuration', 'checkout'])) return undefined
    const configurationDescriptor = Object.getOwnPropertyDescriptor(input, 'configuration')
    const checkoutDescriptor = Object.getOwnPropertyDescriptor(input, 'checkout')
    if (!configurationDescriptor || !('value' in configurationDescriptor)
        || !checkoutDescriptor || !('value' in checkoutDescriptor)) return undefined
    const configuration = consumeMachineFloorConfigProjection(configurationDescriptor.value)
    const checkout = consumeSetupCheckoutProjection(checkoutDescriptor.value)
    if (!configuration || !checkout || configuration.cockpitName !== checkout.cockpitName
        || configuration.source.path !== checkout.source.path
        || configuration.source.sha256 !== checkout.source.sha256
        || configuration.source.byteLength !== checkout.source.byteLength) return undefined
    const floor = {
        memoryBytes: configuration.floor.runtimeMemoryMb * 1_024 * 1_024,
        cpuMillis: configuration.floor.runtimeCpus * 1_000,
        freeDiskBytes: configuration.floor.freeDiskMb * 1_024 * 1_024,
    }
    if (Object.values(floor).some((value) => !Number.isSafeInteger(value) || value < 1)) return undefined
    const authority = { kind: 'machine-floor-authority' as const }
    issuedMachineFloorAuthorities.set(authority, Object.freeze({
        stackId: deriveStackId({ cockpitId: checkout.cockpitId, checkoutId: checkout.checkoutId, variant: { kind: 'shared' } }),
        checkoutPath: dirname(configuration.source.path),
        configSha256: configuration.runtimeSha256,
        floor: Object.freeze(floor),
    }))
    return { authority, checkout }
}

export function isMachineFloorEvidence(value: unknown): value is MachineFloorEvidence {
    return value !== null && typeof value === 'object' && issuedMachineFloorEvidence.has(value)
}

type OwnedMachineFloorPlanInput = {
    readonly runtimeExecutable: ResolvedExecutable
    readonly diskExecutable: ResolvedExecutable
    readonly cwd: string
    readonly env: Readonly<Record<string, string>>
    readonly timeoutMs: number
    readonly stackId?: StackId
    readonly floor?: MachineFloorThresholds
}

const MACHINE_FLOOR_ENV = new Set(['PATH', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH'])

// Keep the filesystem query inside the bounded executor; a filesystem stall must not hold the CLI.
const DISK_CAPACITY_COLLECTOR = `
import { statfsSync } from 'node:fs'
if (process.argv.length !== 2) throw new RefusalError('Disk capacity requires one filesystem path')
const status = statfsSync(process.argv[1], { bigint: true })
const bytes = status.bsize * status.bavail
if (status.bsize <= 0n || status.bavail < 0n || bytes > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RefusalError('Available filesystem capacity is outside the supported byte range')
}
process.stdout.write(bytes.toString() + '\\n')
`

function safeMachineFloorEnvironment(value: unknown): value is Readonly<Record<string, string>> {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        && Object.entries(value).every(([name, item]) => MACHINE_FLOOR_ENV.has(name) && typeof item === 'string' && !item.includes('\0'))
}

function machineFloorEnvironment(value: Readonly<Record<string, string>>): Readonly<Record<string, string>> {
    return Object.fromEntries(
        Object.entries(value).filter(([name]) => MACHINE_FLOOR_ENV.has(name)),
    )
}

interface DockerRuntimeObservationInput {
    readonly executable: ResolvedExecutable
    readonly cwd: string
    readonly env: Readonly<Record<string, string>>
    readonly timeoutMs: number
}

type DockerRuntimeObservation =
    | Readonly<{
        kind: 'complete'
        runtime: { readonly name: 'docker'; readonly version: string; readonly executableSha256: string }
        composeVersion: string
        observedAt: string
    }>
    | Readonly<{ kind: 'unavailable'; code: typeof ENVIRONMENT_CODES.RUNTIME_UNAVAILABLE; reason: string; fix?: string }>

// A probe that ran out of time reached a runtime that answered too slowly, so starting it is the wrong remedy.
function runtimeVersionUnavailable(reason: string, timedOut = false): DockerRuntimeObservation {
    return timedOut
        ? { kind: 'unavailable', code: ENVIRONMENT_CODES.RUNTIME_UNAVAILABLE, reason,
            fix: 'the machine may be too busy for the runtime to answer in time; rerun this command once the load drops' }
        : { kind: 'unavailable', code: ENVIRONMENT_CODES.RUNTIME_UNAVAILABLE, reason }
}

// The runtime answered, so starting it is the wrong remedy: the installed tool prints a version
// that floors and measurements cannot compare.
function runtimeVersionUnparseable(tool: string, command: string, printed: string): DockerRuntimeObservation {
    return {
        kind: 'unavailable',
        code: ENVIRONMENT_CODES.RUNTIME_UNAVAILABLE,
        reason: `${tool} reported version ${JSON.stringify(printed.slice(0, 64))} from \`${command}\`, which has no numeric X.Y.Z core`,
        fix: 'install a Docker Engine and Docker Compose release whose `docker version --format {{.Server.Version}}` and `docker compose version --short` print X.Y.Z (a suffix such as -desktop.1 is fine), then retry',
    }
}

/**
 * The oldest Compose cockpit runs: the topology read passes `config --no-env-resolution`, which
 * Compose added in v2.35.0. An older Compose rejects that flag, so `up` would fail on its first read.
 */
export const MINIMUM_COMPOSE_VERSION = '2.35.0'

/** Whether a version Docker or Compose printed is at least `floor`; false when either is malformed. */
function versionAtLeast(actual: string, floor: string): boolean {
    const core = observedVersionCore(actual)
    if (core === undefined || !VERSION.test(floor)) return false
    const left = core.split('.').map(Number)
    const right = floor.split('.').map(Number)
    for (let index = 0; index < left.length; index += 1) {
        if (left[index] !== right[index]) return left[index]! > right[index]!
    }
    return true
}

export async function observeDockerRuntime(
    rawInput: DockerRuntimeObservationInput,
    execute: (step: ExecutionStep) => Promise<ExecuteProbeOutcome>,
): Promise<DockerRuntimeObservation> {
    let input: DockerRuntimeObservationInput
    try {
        const captured = snapshotJson(rawInput)
        if (!captured || typeof captured !== 'object' || Array.isArray(captured)
            || !exactOwnKeys(captured, ['executable', 'cwd', 'env', 'timeoutMs'])) {
            return runtimeVersionUnavailable('Docker runtime version input is malformed')
        }
        const candidate = captured as unknown as DockerRuntimeObservationInput
        const executable = resolvedDockerExecutable(candidate.executable)
        if (!executable || typeof candidate.cwd !== 'string' || !isAbsolute(candidate.cwd)
            || normalize(candidate.cwd) !== candidate.cwd || candidate.cwd.includes('\0')
            || !safeMachineFloorEnvironment(candidate.env)
            || !Number.isSafeInteger(candidate.timeoutMs) || candidate.timeoutMs < 1 || candidate.timeoutMs > 30_000
            || typeof execute !== 'function') {
            return runtimeVersionUnavailable('Docker runtime version input needs a resolved executable, local working directory, and bounded environment')
        }
        input = { ...candidate, executable, env: { ...candidate.env } }
    } catch (error) {
        return runtimeVersionUnavailable(`Docker runtime version input is unreadable: ${errorCause(error)}`)
    }

    const batchId = randomBytes(16).toString('hex')
    const step = (id: string, args: readonly string[], stdoutLimitBytes = 128): ExecutionStep => ({
        id,
        argv: [input.executable.canonicalPath, ...args] as [string, ...string[]],
        argv0: input.executable.invocationPath,
        cwd: input.cwd,
        env: input.env,
        timeoutMs: input.timeoutMs,
        stdoutLimitBytes,
        stderrLimitBytes: 512,
        paths: [],
        ports: [],
        labels: { purpose: id, batchId },
        expected: [],
        consumedFiles: [{
            path: input.executable.canonicalPath, sha256: input.executable.sha256,
            maxBytes: 536_870_912, argvIndexes: [0], executable: true as const,
            executionMode: input.executable.executionMode,
        }],
        filesystemChecks: [],
        compensation: [],
    })
    const versionStep = step('runtime:docker-server-version', ['version', '--format', '{{.Server.Version}}'])
    const composeStep = step('runtime:docker-compose-version', ['compose', 'version', '--short'])
    // Set only by the probe that threw or ran out of time; every later step returns as soon as a probe fails.
    let probeCause = ''
    let timedOut = false
    const readText = async (probe: ExecutionStep): Promise<{ value: string; observedAt: string } | undefined> => {
        let raw: ExecuteProbeOutcome
        try { raw = await execute(probe) } catch (error) { probeCause = `: ${errorCause(error)}`; return undefined }
        const outcome = authenticatedExecutionOutcome(raw, probe)
        if (outcome?.kind === 'refusal' && outcome.code === ENVIRONMENT_CODES.EXECUTION_TIMEOUT) {
            timedOut = true
            probeCause = `: it timed out after ${Math.ceil(probe.timeoutMs / 1000)} s`
        }
        if (!outcome || outcome.kind !== 'complete' || outcome.stderr.byteLength !== 0) return undefined
        try {
            const value = new TextDecoder('utf-8', { fatal: true }).decode(outcome.stdout).trim()
            return value.length > 0 && value.length <= 128 && !value.includes('\0')
                ? { value, observedAt: outcome.receipt.finishedAt } : undefined
        } catch {
            // Undecodable output yields no reading; the caller reports the probe as unauthenticated output.
            return undefined
        }
    }
    const server = await readText(versionStep)
    if (!server) return runtimeVersionUnavailable('Docker server version probe failed or returned unauthenticated output' + probeCause, timedOut)
    if (!OBSERVED_VERSION.test(server.value)) return runtimeVersionUnparseable('Docker Engine', 'docker version --format {{.Server.Version}}', server.value)
    const compose = await readText(composeStep)
    if (!compose) return runtimeVersionUnavailable('Docker Compose version probe failed or returned unauthenticated output' + probeCause, timedOut)
    if (!OBSERVED_VERSION.test(compose.value)) return runtimeVersionUnparseable('Docker Compose', 'docker compose version --short', compose.value)
    if (!versionAtLeast(compose.value, MINIMUM_COMPOSE_VERSION)) {
        return {
            kind: 'unavailable',
            code: ENVIRONMENT_CODES.RUNTIME_UNAVAILABLE,
            reason: `Docker Compose ${compose.value} is older than ${MINIMUM_COMPOSE_VERSION}, the oldest Compose cockpit runs`,
            fix: `upgrade Docker Compose (or the Docker Desktop, OrbStack or Colima release that bundles it) to ${MINIMUM_COMPOSE_VERSION} or later, then retry`,
        }
    }
    return {
        kind: 'complete',
        runtime: { name: 'docker', version: server.value, executableSha256: input.executable.sha256 },
        composeVersion: compose.value,
        observedAt: [server.observedAt, compose.observedAt].sort().at(-1)!,
    }
}

function machineFloorPlanInput(value: unknown): OwnedMachineFloorPlanInput | undefined {
    try {
        if (value !== null && typeof value === 'object' && !Array.isArray(value)
            && exactOwnKeys(value, ['runtimePlan', 'diskExecutable', 'timeoutMs', 'authority'])) {
            const runtimeDescriptor = Object.getOwnPropertyDescriptor(value, 'runtimePlan')
            if (!runtimeDescriptor || !('value' in runtimeDescriptor)) return undefined
            const runtime = issuedRuntimePlans.get(runtimeDescriptor.value as object)
            const snapshot = snapshotJson({
                diskExecutable: (value as { diskExecutable?: unknown }).diskExecutable,
                timeoutMs: (value as { timeoutMs?: unknown }).timeoutMs,
            })
            const authorityDescriptor = Object.getOwnPropertyDescriptor(value, 'authority')
            const authority = authorityDescriptor && 'value' in authorityDescriptor
                ? issuedMachineFloorAuthorities.get(authorityDescriptor.value as object) : undefined
            if (!runtime || !snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return undefined
            const candidate = snapshot as unknown as { diskExecutable?: unknown; timeoutMs?: unknown }
            const diskExecutable = resolvedExecutable(candidate.diskExecutable)
            const env = machineFloorEnvironment(runtime.env)
            if (!diskExecutable || !safeMachineFloorEnvironment(env)
                || !authority || authority.stackId !== runtime.stackId || authority.configSha256 !== runtime.configSha256
                || !Number.isSafeInteger(candidate.timeoutMs) || (candidate.timeoutMs as number) < 1 || (candidate.timeoutMs as number) > 30_000) return undefined
            return {
                runtimeExecutable: runtime.runtimeExecutable, diskExecutable, cwd: runtime.cwd,
                env, timeoutMs: candidate.timeoutMs as number, stackId: runtime.stackId,
                floor: authority.floor,
            }
        }
        const snapshot = snapshotJson(value)
        if (snapshot === undefined || snapshot === null || typeof snapshot !== 'object' || Array.isArray(snapshot)
            || !([['runtimeExecutable', 'diskExecutable', 'cwd', 'env', 'timeoutMs'],
                ['runtimeExecutable', 'diskExecutable', 'cwd', 'env', 'timeoutMs', 'authority']]
                .some((keys) => exactOwnKeys(value as object, keys)))) return undefined
        const candidate = snapshot as unknown as Extract<MachineFloorPlanInput, { runtimeExecutable: ResolvedExecutable }>
        const runtimeExecutable = resolvedDockerExecutable(candidate.runtimeExecutable)
        const diskExecutable = resolvedExecutable(candidate.diskExecutable)
        if (runtimeExecutable === undefined || diskExecutable === undefined || typeof candidate.cwd !== 'string'
            || !isAbsolute(candidate.cwd) || normalize(candidate.cwd) !== candidate.cwd || candidate.cwd.includes('\0')
            || !safeMachineFloorEnvironment(candidate.env)
            || !Number.isInteger(candidate.timeoutMs) || (candidate.timeoutMs as number) <= 0 || (candidate.timeoutMs as number) > 30_000) return undefined
        const authorityDescriptor = Object.getOwnPropertyDescriptor(value as object, 'authority')
        const authority = authorityDescriptor && 'value' in authorityDescriptor
            ? issuedMachineFloorAuthorities.get(authorityDescriptor.value as object) : undefined
        if (authorityDescriptor && (!authority || candidate.cwd !== authority.checkoutPath)) return undefined
        return {
            runtimeExecutable, diskExecutable, cwd: candidate.cwd,
            env: { ...candidate.env }, timeoutMs: candidate.timeoutMs as number,
            ...(authority ? { stackId: authority.stackId, floor: authority.floor } : {}),
        }
    } catch {
        // A throwing accessor or proxy trap makes the input malformed, which the caller refuses.
        return undefined
    }
}

type MachineFloorMeasurement =
    | { readonly kind: 'complete'; readonly evidence: MachineFloorEvidence }
    | MachineFloorRefusal
    | { readonly kind: 'unavailable' }

type MachineFloorRefusal = Extract<EnvironmentCommandOutcome<null>, { kind: 'refusal' }>

function machineFloorRefusal(code: RefusalCode, message: string, target: string): MachineFloorRefusal {
    return refusal<null>(code, message, target) as MachineFloorRefusal
}

/** Measures the container runtime's memory and CPU and the checkout's free disk. */
export async function measureMachineFloor(
    rawInput: MachineFloorPlanInput,
    execute: (step: ExecutionStep) => Promise<ExecuteProbeOutcome>,
): Promise<MachineFloorMeasurement> {
    const planned = machineFloorPlan(rawInput)
    if (planned.kind !== 'preview') return planned
    const [resources, disk] = planned.plan.steps as unknown as [ExecutionStep, ExecutionStep]
    const evidence = machineFloorEvidence(planned.contract, await execute(resources), await execute(disk))
    return evidence ? { kind: 'complete', evidence } : { kind: 'unavailable' }
}

function machineFloorPlan(rawInput: MachineFloorPlanInput): MachineFloorRefusal | { readonly kind: 'preview'; readonly plan: ExecutionPlan; readonly contract: { readonly stackId?: StackId; readonly floor?: MachineFloorThresholds } } {
    const input = machineFloorPlanInput(rawInput)
    if (input === undefined) {
        return machineFloorRefusal(ENVIRONMENT_CODES.RUNTIME_UNAVAILABLE, 'machine-floor collectors require canonical digest-bound executables and a bounded timeout', 'machine-floor')
    }
    const { runtimeExecutable, diskExecutable } = input
    const makeStep = (id: string, argv: readonly [string, ...string[]], executable: ResolvedExecutable): ExecutionStep => ({
        id, argv: [...argv] as unknown as [string, ...string[]], argv0: executable.invocationPath, cwd: input.cwd,
        env: { ...input.env }, timeoutMs: input.timeoutMs, stdoutLimitBytes: 4096, stderrLimitBytes: 4096,
        paths: [], ports: [], labels: { collector: id }, expected: [],
        consumedFiles: [{ path: executable.canonicalPath, sha256: executable.sha256, maxBytes: 536_870_912, argvIndexes: [0], executable: true, executionMode: executable.executionMode }],
        filesystemChecks: [],
        compensation: [],
    })
    const steps = [
        makeStep('runtime:measure:resources', [runtimeExecutable.canonicalPath, 'info', '--format', '{{json .MemTotal}}|{{json .NCPU}}'], runtimeExecutable),
        makeStep('runtime:measure:free-disk', [diskExecutable.canonicalPath, '--input-type=module', '-e', DISK_CAPACITY_COLLECTOR, input.cwd], diskExecutable),
    ]
    const plan = snapshotExecutionPlan({ steps })
    if (plan === undefined) return machineFloorRefusal(ENVIRONMENT_CODES.RUNTIME_UNAVAILABLE, 'machine-floor collectors did not produce a valid execution plan', input.cwd)
    return { kind: 'preview', plan, contract: {
        ...(input.stackId ? { stackId: input.stackId } : {}),
        ...(input.floor ? { floor: input.floor } : {}),
    } }
}

function machineFloorEvidence(
    contract: { readonly stackId?: StackId; readonly floor?: MachineFloorThresholds },
    resources: ExecuteProbeOutcome,
    disk: ExecuteProbeOutcome,
): MachineFloorEvidence | undefined {
    if (resources.kind !== 'complete' || disk.kind !== 'complete') return undefined
    let resourceText: string
    let diskText: string
    try {
        resourceText = new TextDecoder('utf-8', { fatal: true }).decode(resources.stdout).trim()
        diskText = new TextDecoder('utf-8', { fatal: true }).decode(disk.stdout)
    } catch {
        // Undecodable output yields no measurement, which the caller reports as unavailable.
        return undefined
    }
    const resourceMatch = resourceText.match(/^(\d+)\|(\d+(?:\.\d{1,3})?)$/)
    if (!resourceMatch || !/^(?:0|[1-9]\d{0,15})\n$/.test(diskText) || disk.stderr.byteLength !== 0) return undefined
    const memoryBytes = Number(resourceMatch[1])
    const cpuMillis = Number(resourceMatch[2]) * 1_000
    const freeDiskBytes = Number(diskText)
    if (![memoryBytes, cpuMillis, freeDiskBytes].every((value) => Number.isSafeInteger(value) && value >= 0)) return undefined
    const evidence = {
        memoryBytes, cpuMillis, freeDiskBytes,
        observedAt: resources.receipt.finishedAt > disk.receipt.finishedAt ? resources.receipt.finishedAt : disk.receipt.finishedAt,
        ...(contract.stackId ? { stackId: contract.stackId } : {}),
        ...(contract.floor ? { floor: contract.floor } : {}),
    } as MachineFloorEvidence
    issuedMachineFloorEvidence.add(evidence)
    return evidence
}

function localComposePath(cwd: string, source: ComposeArtifact): string | undefined {
    if (
        source.reference.length === 0
        || isAbsolute(source.reference)
        || REMOTE_REFERENCE.test(source.reference)
        || source.reference.includes('\\')
        || source.reference.includes('\0')
    ) return undefined
    const target = resolve(cwd, source.reference)
    const fromCwd = relative(cwd, source.canonicalPath)
    if (target !== source.canonicalPath || fromCwd === '..' || fromCwd.startsWith(`..${sep}`) || isAbsolute(fromCwd)) return undefined
    return source.canonicalPath
}

function composeArgv(
    command: readonly [string, ...string[]],
    files: readonly string[],
    projectDirectory: string,
    projectName: string,
    operation: RuntimeOperation,
    activeProfiles: readonly string[],
    envFiles: readonly ComposeEnvFile[],
): readonly [string, ...string[]] {
    // Compose gives its process environment precedence over these files, so none can move a leased port.
    const fileArgs = [...files.flatMap((file) => ['--file', file]), ...envFiles.flatMap(({ path }) => ['--env-file', path])]
    const profileArgs = activeProfiles.flatMap((profile) => ['--profile', profile])
    const operationArgs = operation === 'validate'
        ? ['config', '--quiet']
        : operation === 'up'
            ? ['up', '--detach', '--wait']
            : ['down', '--remove-orphans']
    return [...command, '--project-directory', projectDirectory, ...fileArgs, '--project-name', projectName, ...profileArgs, ...operationArgs]
}

function composeStep(
    input: RuntimeAdapterInput,
    files: readonly string[],
    projectDirectory: string,
    operation: RuntimeOperation,
    compensation: readonly ExecutionStep[],
    envFiles: readonly ComposeEnvFile[],
): ExecutionStep {
    const step: ExecutionStep = {
        id: `runtime:docker-compose:${operation}:${input.projectName}`,
        argv: [...composeArgv([input.executable.canonicalPath, 'compose'], files, projectDirectory, input.projectName, operation, input.activeProfiles ?? [], envFiles)] as unknown as [string, ...string[]],
        argv0: input.executable.invocationPath,
        cwd: input.cwd,
        env: { ...input.env },
        timeoutMs: input.timeoutMs,
        stdoutLimitBytes: OUTPUT_LIMIT_BYTES,
        stderrLimitBytes: OUTPUT_LIMIT_BYTES,
        paths: [...files, ...envFiles.map(({ path }) => path)],
        ports: [...input.ports],
        labels: { ...input.labels, operation, runtime: input.runtime.name, composeVersion: input.composeVersion },
        expected: [],
        consumedFiles: [
        { path: input.executable.canonicalPath, sha256: input.executable.sha256, maxBytes: 536_870_912, argvIndexes: [0], executable: true, executionMode: input.executable.executionMode },
            ...input.composeFiles.map(({ canonicalPath: path, sha256 }, index) => ({ path, sha256, maxBytes: 1_048_576, argvIndexes: [5 + index * 2], executable: false as const })),
            ...envFiles.map(({ path, sha256 }, index) => ({ path, sha256, maxBytes: 1_048_576, argvIndexes: [5 + (files.length + index) * 2], executable: false as const })),
        ],
        filesystemChecks: [],
        compensation: [...compensation],
    }
    return step
}

function exactInputValues(input: RuntimeAdapterInput): readonly string[] {
    return [
        input.executable.canonicalPath,
        input.executable.invocationPath,
        input.cwd,
        input.projectName,
        ...Object.keys(input.env),
        ...Object.values(input.env),
        ...Object.keys(input.labels),
        ...Object.values(input.labels),
        ...(input.activeProfiles ?? []),
    ]
}

// A literal fix, so the diagnostic inventory captures it.
export function unresolvedVariables(reference: string, names: readonly string[]): EnvironmentDiagnostic {
    return {
        severity: 'error',
        code: 'COMPOSE_VARIABLE_UNRESOLVED' satisfies typeof ENVIRONMENT_CODES.COMPOSE_VARIABLE_UNRESOLVED,
        target: reference,
        message: `${reference} reads ${names.map((name) => `\${${name}}`).join(', ')}, which nothing sets, so Compose would fill ${names.length === 1 ? 'it' : 'them'} with an empty string; `
            + 'cockpit gives Compose the [ports.bases] variables, each [[sibling]] var and what environment.env_files sets',
        fix: 'write a default in the Compose file, as in ${NAME:-value}, or set the variable in a file listed under environment.env_files in cockpit.toml, then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml>',
    }
}

function hasUnresolvedInput(input: RuntimeAdapterInput): boolean {
    return classifyResolvedRuntimeLiterals(exactInputValues(input)) === 'unresolved'
}

function localBuildContext(value: unknown): boolean {
    return typeof value === 'string' && value.length > 0 && !value.includes('\0')
        && !/^[a-z][a-z0-9+.-]*:/i.test(value) && !/^[^/\s]+@[^:]+:/i.test(value)
}

function composeBuildContextsSafe(source: string, unread: ReadonlySet<string>): boolean {
    // A context an env file decides could name a remote repository, and cockpit never reads the value.
    const local = (value: unknown) => localBuildContext(value) && ![...(value as string).matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)].some(([, name]) => unread.has(name!))
    try {
        if (Buffer.byteLength(source) > 1_048_576) return false
        const document = parseDocument(source, { merge: true })
        if (document.errors.length > 0 || document.warnings.length > 0) return false
        const root = document.toJS({ maxAliasCount: 100 }) as unknown
        if (root === null || typeof root !== 'object' || Array.isArray(root)) return false
        const rootRecord = root as Record<string, unknown>
        if (rootRecord.include !== undefined) return false
        const services = rootRecord.services
        if (services === undefined) return true
        if (services === null || typeof services !== 'object' || Array.isArray(services)) return false
        for (const service of Object.values(services as Record<string, unknown>)) {
            if (service === null || typeof service !== 'object' || Array.isArray(service)) return false
            const serviceRecord = service as Record<string, unknown>
            if (serviceRecord.extends !== undefined) return false
            const build = serviceRecord.build
            if (build === undefined) continue
            if (typeof build === 'string') {
                if (!local(build)) return false
                continue
            }
            if (build === null || typeof build !== 'object' || Array.isArray(build)) return false
            const buildRecord = build as Record<string, unknown>
            if (buildRecord.context !== undefined && !local(buildRecord.context)) return false
            const additional = buildRecord.additional_contexts
            if (additional === undefined) continue
            if (Array.isArray(additional)) {
                if (additional.some((entry) => typeof entry !== 'string' || !entry.includes('=') || !local(entry.slice(entry.indexOf('=') + 1)))) return false
            } else if (additional !== null && typeof additional === 'object') {
                if (Object.values(additional as Record<string, unknown>).some((entry) => !local(entry))) return false
            } else return false
        }
        return true
    } catch {
        // Unparsable Compose source is not a local-build declaration; the caller refuses it.
        return false
    }
}

export function createRuntimeAdapter(
    rawInput: RuntimeAdapterInput,
    authority?: RuntimeAdapterAuthority,
): EnvironmentCommandOutcome<RuntimePlanResult> {
    let input = runtimeAdapterInput(snapshotJson(rawInput))
    if (input === undefined) return refusal(ENVIRONMENT_CODES.RUNTIME_UNAVAILABLE, 'runtime input must be bounded readable JSON data', 'runtime-input')
    const capturedAuthority = authority === undefined ? undefined
        : captureOwnValues(authority, ['ownComposeFiles', 'cockpitId', 'stackId',
            ...RUNTIME_AUTHORITY_OPTIONS.filter((option) => Object.hasOwn(authority, option))])
    const envFiles = composeEnvFiles(snapshotJson(capturedAuthority?.envFiles))
    const permittedMountSources = capturedAuthority?.permittedMountSources === undefined ? [] : snapshotJson(capturedAuthority.permittedMountSources)
    const ownComposeFiles = capturedAuthority?.ownComposeFiles === true
    const suppliedPortProjection = capturedAuthority?.portLeaseProjection as PortLeaseProjection | undefined
    const portProjection = suppliedPortProjection === undefined ? undefined : inspectPortLeaseProjection(suppliedPortProjection)
    if ((authority !== undefined && (!capturedAuthority || !ownComposeFiles)) || envFiles === undefined
        || !isMountSources(permittedMountSources)
        || (suppliedPortProjection !== undefined && portProjection === undefined)) {
        return refusal(ENVIRONMENT_CODES.RUNTIME_UNAVAILABLE, 'runtime artifact authority is malformed', 'runtime-input')
    }
    let interpolatedNames: readonly string[] = []
    if (portProjection !== undefined) {
        const originalEnv = input.env
        const entries = Object.entries(portProjection.lease.ports).sort(([left], [right]) => left.localeCompare(right))
        const projectedPorts = entries.map(([, port]) => port).sort((left, right) => left - right)
        const requestedPorts = [...input.ports].sort((left, right) => left - right)
        if (input.stackId !== undefined && input.stackId !== portProjection.lease.stackId
            || entries.length === 0 || entries.some(([name]) => !/^[A-Z][A-Z0-9_]*$/.test(name)
                || HOST_PROCESS_CONTROL_ENV.test(name) || Object.hasOwn(originalEnv, name))
            || JSON.stringify(projectedPorts) !== JSON.stringify(requestedPorts)) {
            return refusal(ENVIRONMENT_CODES.RUNTIME_UNAVAILABLE, 'runtime port authority does not match the stack', input.projectName)
        }
        interpolatedNames = entries.map(([name]) => name)
        input = {
            ...input,
            env: { ...originalEnv, ...Object.fromEntries(entries.map(([name, port]) => [name, String(port)])) },
        }
    }
    // Sibling directories reach Compose the way the lease does: as named variables every derived
    // step keeps, so `${API_DIR}` in a cockpit's own file resolves instead of falling back.
    const suppliedSiblings = snapshotJson(capturedAuthority?.siblingDirectories)
    if (suppliedSiblings !== undefined) {
        const originalEnv = input.env
        const entries = suppliedSiblings !== null && typeof suppliedSiblings === 'object' && !Array.isArray(suppliedSiblings)
            ? Object.entries(suppliedSiblings as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)) : undefined
        if (entries === undefined || entries.some(([name, path]) => !/^[A-Z][A-Z0-9_]*$/.test(name)
            || HOST_PROCESS_CONTROL_ENV.test(name) || Object.hasOwn(originalEnv, name)
            || typeof path !== 'string' || !isAbsolute(path) || normalize(path) !== path || path.includes('\0'))) {
            return refusal(ENVIRONMENT_CODES.RUNTIME_UNAVAILABLE, 'runtime sibling directory authority is malformed', input.projectName)
        }
        interpolatedNames = [...interpolatedNames, ...entries.map(([name]) => name)]
        input = { ...input, env: { ...originalEnv, ...Object.fromEntries(entries) as Record<string, string> } }
    }
    if (ownComposeFiles) {
        const runtimeStackId = capturedAuthority?.stackId
        const runtimeCockpitId = capturedAuthority?.cockpitId
        if (typeof runtimeStackId !== 'string' || !/^stack:[a-f0-9]{64}$/.test(runtimeStackId)
            || typeof runtimeCockpitId !== 'string' || !/^cockpit:[a-z0-9][a-z0-9-]*:[a-f0-9]{64}$/.test(runtimeCockpitId)) {
            return refusal(ENVIRONMENT_CODES.RUNTIME_UNAVAILABLE, 'runtime identity labels are unavailable', input.projectName)
        }
        const profiles = profileVariables(input.activeProfiles ?? [])
        interpolatedNames = [...interpolatedNames, 'COCKPIT_OWNER_ID', 'COCKPIT_STACK_ID', ...Object.keys(profiles)]
        input = { ...input, env: { ...input.env, ...profiles,
            COCKPIT_OWNER_ID: runtimeCockpitId, COCKPIT_STACK_ID: runtimeStackId } }
    }
    // Compose sets its project name itself, from the --project-name cockpit passes.
    let supplied = suppliedVariables([...interpolatedNames, 'COMPOSE_PROJECT_NAME'], envFiles)
    if (capturedAuthority?.teardown === true) {
        // Removing a stack uses none of these values, but Compose warns about an unset variable and
        // refuses a required one, so an env file deleted before `down` would leave the stack behind.
        const standIns = Object.assign({}, ...input.composeFiles.map(({ source }) => standInValues(source,
            unresolvedComposeVariables(source, supplied).filter((name) => !HOST_PROCESS_CONTROL_ENV.test(name))))) as Record<string, string>
        interpolatedNames = [...interpolatedNames, ...Object.keys(standIns)]
        supplied = suppliedVariables([...interpolatedNames, 'COMPOSE_PROJECT_NAME'], envFiles)
        input = { ...input, env: { ...input.env, ...standIns } }
    }
    if (hasUnresolvedInput(input)) {
        return refusal(
            ENVIRONMENT_CODES.RUNTIME_UNAVAILABLE,
            'runtime plan contains an unresolved placeholder',
            'runtime-input',
        )
    }
    if (
        classifyResolvedRuntimeLiterals(exactInputValues(input)) === 'unsafe'
        || Object.keys(input.env).some((name) => name.startsWith('COMPOSE_'))
    ) {
        return refusal(
            ENVIRONMENT_CODES.RUNTIME_UNAVAILABLE,
            'runtime plan contains an unsafe literal or a compose environment override',
            'runtime-input',
        )
    }
    input = { ...input, env: composeProcessEnvironment(input.env) }
    if (!isAbsolute(input.cwd)) {
        return refusal(ENVIRONMENT_CODES.RUNTIME_UNAVAILABLE, 'runtime working directory must be absolute', input.cwd)
    }
    if (input.runtime.name !== 'docker' || !RUNTIME_OPERATIONS.includes(input.operation)) {
        return refusal(
            ENVIRONMENT_CODES.RUNTIME_UNAVAILABLE,
            'runtime and operation must be explicitly supported',
            `${input.runtime.name}:${input.operation}`,
        )
    }
    if (
        !isResolvedDockerExecutable(input.executable)
        || input.executable.sha256 !== input.runtime.executableSha256
        || !OBSERVED_VERSION.test(input.runtime.version)
        || !OBSERVED_VERSION.test(input.composeVersion)
        || !PROJECT_NAME.test(input.projectName)
    ) {
        return refusal(ENVIRONMENT_CODES.RUNTIME_UNAVAILABLE, 'runtime command or project name is invalid', input.projectName)
    }
    if (!Number.isInteger(input.timeoutMs) || input.timeoutMs <= 0 || input.timeoutMs > MAX_TIMEOUT_MS) {
        return refusal(ENVIRONMENT_CODES.RUNTIME_UNAVAILABLE, 'runtime timeout must be bounded to at most five minutes', String(input.timeoutMs))
    }
    if (input.ports.some((port) => !Number.isInteger(port) || port < 1 || port > 65_535)
        || new Set(input.ports).size !== input.ports.length) {
        return refusal(ENVIRONMENT_CODES.RUNTIME_UNAVAILABLE, 'runtime ports must be unique resolved host ports', input.projectName)
    }
    if (input.composeFiles.length === 0) {
        return refusal(ENVIRONMENT_CODES.RUNTIME_UNAVAILABLE, 'runtime plan needs at least one local compose file', input.cwd)
    }
    const unresolvedCompose = input.composeFiles.find((source) => UNRESOLVED_TOKEN.test(source.reference))
    if (unresolvedCompose !== undefined) {
        return refusal(ENVIRONMENT_CODES.RUNTIME_UNAVAILABLE, 'compose reference contains an unresolved placeholder', unresolvedCompose.reference)
    }
    const files: string[] = []
    const unreadNames = new Set(envFiles.flatMap(({ names }) => names).filter((name) => !interpolatedNames.includes(name)))
    for (const source of input.composeFiles) {
        // Only the cockpit's own Compose files, declared as such by readiness, interpolate.
        const unset = ownComposeFiles ? unresolvedComposeVariables(source.source, supplied) : []
        if (unset.length > 0) return { kind: 'refusal' as const, status: 2 as const, result: null,
            diagnostics: [unresolvedVariables(source.reference, unset)] }
        if ((UNRESOLVED_TOKEN.test(source.source) && !ownComposeFiles) || source.source.includes('\0')) {
            return refusal(ENVIRONMENT_CODES.RUNTIME_UNAVAILABLE, 'compose artifact contains unresolved or unsafe data', source.reference)
        }
        if (createHash('sha256').update(source.source).digest('hex') !== source.sha256) {
            return refusal(ENVIRONMENT_CODES.RUNTIME_UNAVAILABLE, 'compose artifact digest does not match its source', source.reference)
        }
        if (!composeBuildContextsSafe(source.source, unreadNames)) {
            return refusal(ENVIRONMENT_CODES.RUNTIME_COMPOSE_REMOTE, 'compose build contexts must be local, parseable, structurally supported and named without a variable from an env file', source.reference)
        }
        const local = localComposePath(input.cwd, source)
        if (local === undefined) {
            return refusal(
                ENVIRONMENT_CODES.RUNTIME_COMPOSE_REMOTE,
                'compose references must be confined local files; remote and escaped references are refused',
                source.reference,
            )
        }
        files.push(local)
    }

    // A cockpit's own files resolve their relative paths as Compose does for the first file it is
    // given; without that authority the plan runs from the given directory.
    const projectDirectory = ownComposeFiles ? composeProjectDirectory(input.cwd, files) : input.cwd
    const compensation = input.operation === 'up'
        ? [composeStep(input, files, projectDirectory, 'down', [], envFiles)]
        : []
    const step = composeStep(input, files, projectDirectory, input.operation, compensation, envFiles)
    const plan = snapshotExecutionPlan({ steps: [step] })
    if (plan === undefined) return refusal(ENVIRONMENT_CODES.RUNTIME_UNAVAILABLE, 'runtime input did not produce a valid execution plan', input.projectName)
    if (input.stackId && input.coldStartLimitMillis && input.expectedMountSources) {
        issuedRuntimePlans.set(plan, Object.freeze({
            operation: input.operation,
            stackId: input.stackId,
            coldStartLimitMillis: input.coldStartLimitMillis,
            expectedMountSources: Object.freeze([...input.expectedMountSources]),
            permittedMountSources: Object.freeze([...permittedMountSources]),
            runtimeExecutable: Object.freeze({ ...input.executable }),
            cwd: input.cwd,
            env: Object.freeze({ ...input.env }),
            runtimeVersion: input.runtime.version,
            composeVersion: input.composeVersion,
            projectName: input.projectName,
            activeProfiles: Object.freeze([...(input.activeProfiles ?? [])]),
            configSha256: input.labels.configSha256 ?? '',
            interpolatedNames,
            ...(portProjection === undefined ? {} : { portLeaseProjection: portProjection }),
        }))
    }
    return {
        kind: 'preview',
        status: 0,
        diagnostics: [],
        result: { runtime: input.runtime.name, operation: input.operation, projectName: input.projectName },
        plan,
    }
}

export interface RuntimeObservationWindow {
    readonly startedAt: string
    readonly expiresAt: string
}

interface RuntimeTopologyService {
    readonly id: string
    readonly dependsOn: readonly string[]
    readonly bindMountSources: readonly string[]
    readonly namedVolumeMounts?: readonly Readonly<{ readonly source: string; readonly name: string; readonly target: string }>[]
    readonly healthcheck: boolean
    /** A job, as `composeJobs` tells one: it is done once it exits 0. */
    readonly runsOnce?: true
}

export interface RuntimeTopologyEvidence {
    readonly stackId: StackId
    readonly configSha256: string
    readonly batchId: string
    readonly runtimeVersion: string
    readonly composeVersion: string
    readonly executableSha256: string
    readonly projectName: string
    readonly cwd: string
    readonly observationWindow: RuntimeObservationWindow
    readonly services: readonly RuntimeTopologyService[]
}

type RuntimeTopologyObservation =
    | { readonly kind: 'complete'; readonly step: ExecutionStep; readonly topology: RuntimeTopologyEvidence; readonly observations: readonly EnvironmentObservation[] }
    | { readonly kind: 'unavailable'; readonly reason: string; readonly mounts?: RuntimeMountMismatch; readonly undefinedProfiles?: readonly string[]
        /** What about one service keeps it from being read, for the person who wrote it. */
        readonly unreadable?: string }

interface TopologyPlanContract {
    readonly runtimePlan: ExecutionPlan
    readonly runtime: RuntimeObservationContract
    readonly stackId: StackId
    readonly configSha256: string
    readonly batchId: string
    readonly observationWindow: RuntimeObservationWindow
}

interface TopologyEvidenceContract extends TopologyPlanContract {
    readonly step: ExecutionStep
    readonly order: readonly string[]
    readonly services: ReadonlyMap<string, RuntimeTopologyService>
    readonly runtimeHealth: ReadonlyMap<string, RuntimeHealthServiceExpectation>
}

interface RuntimeBindMount {
    readonly source: string
    readonly target: string
}

interface RuntimePublishedPort {
    readonly hostIp: '127.0.0.1' | '::1' | '0.0.0.0' | '::'
    readonly target: number
    readonly published: number
    readonly protocol: 'tcp'
}

interface RuntimeHealthServiceExpectation {
    readonly bindMounts: readonly RuntimeBindMount[]
    readonly publishedPorts: readonly RuntimePublishedPort[]
}

const issuedTopologyEvidence = new WeakMap<object, TopologyEvidenceContract>()
const MAX_TOPOLOGY_BYTES = 1_048_576
const MAX_TOPOLOGY_SERVICES = 4_096
const MAX_TOPOLOGY_EDGES = 16_384
// One `up` starts every service inside a single observation window: the declared cold start plus
// headroom for stop graces and the ordinary probes around each start.
export const OBSERVATION_WINDOW_HEADROOM_MS = 300_000
const MAX_OBSERVATION_WINDOW_MS = MAX_COLD_START_SECONDS * 1_000 + OBSERVATION_WINDOW_HEADROOM_MS
// `compose stop` waits up to each service's stop grace (Compose default 10s) before it kills a
// process that ignores SIGTERM, which a shell or Node.js running as PID 1 does. It stops dependents
// before their dependencies, one dependency level at a time, so the grace is paid once per level. A
// stop held to the ordinary 10s command budget timed out on such a service and failed the teardown;
// one grace for a two-level stack timed out the same way.
const COMPOSE_STOP_GRACE_MS = 10_000

function dependencyLevels(services: ReadonlyMap<string, RuntimeTopologyService>): number {
    const levels = new Map<string, number>()
    const level = (id: string): number => {
        const known = levels.get(id)
        if (known !== undefined) return known
        const value = 1 + Math.max(0, ...(services.get(id)?.dependsOn ?? []).map(level))
        levels.set(id, value)
        return value
    }
    return Math.max(1, ...[...services.keys()].map(level))
}
const SERVICE_ID = /^[a-z0-9][a-z0-9_.-]*$/
const CONTAINER_ID = /^[a-f0-9]{64}$/
const SHORT_CONTAINER_ID = /^[a-f0-9]{12}$/

function unavailableReason(base: string, error?: unknown): string {
    return error === undefined ? base : `${base}: ${errorCause(error)}`
}

function unavailableTopology(reason = 'runtime topology is unavailable'): Extract<RuntimeTopologyObservation, { kind: 'unavailable' }> {
    return { kind: 'unavailable', reason }
}

function canonicalWindow(value: RuntimeObservationWindow): RuntimeObservationWindow | undefined {
    try {
        const captured = captureOwnValues(value, ['startedAt', 'expiresAt'])
        const startedAtValue = captured?.startedAt
        const expiresAtValue = captured?.expiresAt
        if (typeof startedAtValue !== 'string' || typeof expiresAtValue !== 'string'
            || !isCanonicalTimestamp(startedAtValue) || !isCanonicalTimestamp(expiresAtValue)) return undefined
        const startedAt = Date.parse(startedAtValue)
        const expiresAt = Date.parse(expiresAtValue)
        if (!Number.isFinite(startedAt) || !Number.isFinite(expiresAt)
            || Math.abs(expiresAt - startedAt) > MAX_OBSERVATION_WINDOW_MS) return undefined
        return { startedAt: startedAtValue, expiresAt: expiresAtValue }
    } catch {
        // A throwing accessor or proxy trap makes the window malformed, which the caller refuses.
        return undefined
    }
}

function runtimeCommandEnvironment(
    env: Readonly<Record<string, string>>,
    interpolatedNames: readonly string[],
): Readonly<Record<string, string>> {
    const allowed = new Set([...DOCKER_CLIENT_ENVIRONMENT, ...interpolatedNames])
    return Object.fromEntries(Object.entries(env).filter(([name]) => allowed.has(name)))
}

function runtimeComposeEnvironment(
    env: Readonly<Record<string, string>>,
    interpolatedNames: readonly string[],
): Readonly<Record<string, string>> {
    return composeProcessEnvironment(runtimeCommandEnvironment(env, interpolatedNames))
}

function derivedComposeStep(base: ExecutionStep, id: string, operation: string, operationArgs: readonly string[], stdoutLimitBytes: number, issuanceId: string, timeoutLimitMs = MAX_OBSERVATION_WINDOW_MS, spawnNotAfter?: string, interpolatedNames: readonly string[] = []): ExecutionStep | undefined {
    const configIndex = base.argv.lastIndexOf('config')
    const suffix = base.argv.slice(configIndex)
    if (configIndex < 1 || !(suffix.length === 2 && suffix[1] === '--quiet')
        && !(suffix.length === 4 && suffix[1] === '--format' && suffix[2] === 'json'
            && suffix[3] === '--no-env-resolution')) return undefined
    const env = runtimeComposeEnvironment(base.env, interpolatedNames)
    const step: ExecutionStep = {
        ...base,
        id,
        argv: [...base.argv.slice(0, configIndex), ...operationArgs] as [string, ...string[]],
        env,
        timeoutMs: Math.min(base.timeoutMs, MAX_OBSERVATION_WINDOW_MS, timeoutLimitMs),
        ...(spawnNotAfter === undefined ? {} : { spawnNotAfter }),
        stdoutLimitBytes,
        stderrLimitBytes: OUTPUT_LIMIT_BYTES,
        ports: [],
        labels: { ...base.labels, operation, issuanceId },
        compensation: [],
    }
    return snapshotExecutionPlan({ steps: [step] })?.steps[0]
}

/**
 * Reads the stack's services through `compose config` from a validated runtime plan, and binds the
 * topology to that plan, the observation window and the declared bind sources.
 */
export async function observeRuntimeTopology(input: {
    readonly runtimePlan: ExecutionPlan
    readonly stackId: StackId
    readonly configSha256: string
    readonly batchId: string
    readonly observationWindow: RuntimeObservationWindow
    readonly execute: (step: ExecutionStep) => Promise<ExecuteProbeOutcome>
}): Promise<RuntimeTopologyObservation> {
    const { runtimePlan, stackId, configSha256, batchId } = input
    const runtime = issuedRuntimePlans.get(runtimePlan)
    const base = runtimePlan.steps[0]
    const window = canonicalWindow(input.observationWindow)
    if (!runtime || runtime.operation !== 'validate' || !base || !window
        || stackId !== runtime.stackId || !SHA256.test(configSha256) || !SHA256.test(batchId)
        || base.labels.stackId !== stackId || base.labels.configSha256 !== configSha256
        || base.labels.batchId !== batchId || base.labels.composeVersion !== runtime.composeVersion
        || base.cwd !== runtime.cwd || base.argv0 !== runtime.runtimeExecutable.invocationPath) return unavailableTopology()
    const issuanceId = randomBytes(32).toString('hex')
    const step = derivedComposeStep(
        base,
        `runtime:docker-compose:topology:${runtime.projectName}`,
        'config',
        ['config', '--format', 'json', '--no-env-resolution'],
        MAX_TOPOLOGY_BYTES,
        issuanceId,
        MAX_OBSERVATION_WINDOW_MS,
        undefined,
        runtime.interpolatedNames,
    )
    if (!step) return unavailableTopology()
    const contract: TopologyPlanContract = { runtimePlan, runtime, stackId, configSha256, batchId, observationWindow: window }
    return admitRuntimeTopology(contract, step, await input.execute(step))
}

function healthcheckEnabled(value: unknown): boolean | undefined {
    if (value === undefined) return false
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
    const healthcheck = value as Record<string, unknown>
    if (Object.prototype.hasOwnProperty.call(healthcheck, 'disable') && typeof healthcheck.disable !== 'boolean') return undefined
    if (Object.prototype.hasOwnProperty.call(healthcheck, 'test')) {
        if (!Array.isArray(healthcheck.test) || healthcheck.test.length > MAX_TOPOLOGY_SERVICES
            || healthcheck.test.some((part) => !(typeof part === 'string' && part.length <= OUTPUT_LIMIT_BYTES)
                && typeof part !== 'boolean' && !(typeof part === 'number' && Number.isFinite(part)))) return undefined
    }
    return healthcheck.disable !== true && !(Array.isArray(healthcheck.test) && healthcheck.test[0] === 'NONE')
}

/** The services one waits for. As Compose does, an optional one (`required: false`) that is not in `started` is left out. */
function dependencyNames(value: unknown, started: ReadonlySet<string>): readonly string[] | undefined {
    if (value === undefined) return []
    if (Array.isArray(value)) {
        if (value.some((item) => typeof item !== 'string' || !SERVICE_ID.test(item))) return undefined
        return [...new Set(value)].sort()
    }
    if (value === null || typeof value !== 'object') return undefined
    const names = Object.keys(value)
    if (names.some((name) => !SERVICE_ID.test(name))) return undefined
    return names.filter((name) => started.has(name) || (value as Record<string, { required?: unknown } | null>)[name]?.required !== false).sort()
}

function profileNames(value: unknown): readonly string[] | undefined {
    if (value === undefined) return []
    if (!Array.isArray(value) || value.length > MAX_TOPOLOGY_SERVICES
        || value.some((name) => typeof name !== 'string' || !SERVICE_ID.test(name))) return undefined
    return [...new Set(value)].sort()
}

function bindMountSources(value: unknown): readonly string[] | undefined {
    if (value === undefined) return []
    if (!Array.isArray(value) || value.length > MAX_TOPOLOGY_EDGES) return undefined
    const sources: string[] = []
    for (const item of value) {
        if (item === null || typeof item !== 'object' || Array.isArray(item)) return undefined
        const volume = item as Record<string, unknown>
        if (volume.type !== 'bind') continue
        if (typeof volume.source !== 'string' || !isAbsolute(volume.source)
            || normalize(volume.source) !== volume.source || volume.source.includes('\0')) return undefined
        sources.push(volume.source)
    }
    return [...new Set(sources)].sort()
}

function bindMounts(value: unknown): readonly RuntimeBindMount[] | undefined {
    if (value === undefined) return []
    if (!Array.isArray(value) || value.length > MAX_TOPOLOGY_EDGES) return undefined
    const mounts: RuntimeBindMount[] = []
    for (const item of value) {
        if (item === null || typeof item !== 'object' || Array.isArray(item)) return undefined
        const volume = item as Record<string, unknown>
        if (volume.type !== 'bind') continue
        if (typeof volume.source !== 'string' || !isAbsolute(volume.source)
            || normalize(volume.source) !== volume.source || volume.source.includes('\0')
            || typeof volume.target !== 'string' || !CONTAINER_PATH.test(volume.target)) return undefined
        mounts.push({ source: volume.source, target: volume.target })
    }
    const identities = mounts.map(({ source, target }) => `${source}\0${target}`)
    if (new Set(identities).size !== identities.length) return undefined
    return [...mounts].sort((left, right) => `${left.source}\0${left.target}`.localeCompare(`${right.source}\0${right.target}`))
}

const PUBLISHED_HOSTS = new Set(['127.0.0.1', '::1', '0.0.0.0', '::'])

function composePublishedPorts(value: unknown): readonly RuntimePublishedPort[] | undefined {
    if (value === undefined) return []
    if (!Array.isArray(value) || value.length > MAX_TOPOLOGY_EDGES) return undefined
    const ports: RuntimePublishedPort[] = []
    for (const item of value) {
        if (item === null || typeof item !== 'object' || Array.isArray(item)) return undefined
        const row = item as Record<string, unknown>
        const target = row.target
        const rawPublished = row.published
        const published = typeof rawPublished === 'string' && /^[1-9]\d{0,4}$/.test(rawPublished)
            ? Number(rawPublished) : rawPublished
        const hostIp = row.host_ip ?? '0.0.0.0'
        const protocol = row.protocol ?? 'tcp'
        if (!Number.isSafeInteger(target) || (target as number) < 1 || (target as number) > 65_535
            || !Number.isSafeInteger(published) || (published as number) < 1 || (published as number) > 65_535
            || typeof hostIp !== 'string' || !PUBLISHED_HOSTS.has(hostIp) || protocol !== 'tcp') return undefined
        ports.push({
            hostIp: hostIp as RuntimePublishedPort['hostIp'],
            target: target as number,
            published: published as number,
            protocol: 'tcp',
        })
    }
    const identities = ports.map(({ hostIp, target, published, protocol }) => `${hostIp}\0${published}\0${target}\0${protocol}`)
    if (new Set(identities).size !== identities.length) return undefined
    return [...ports].sort((left, right) =>
        `${left.hostIp}\0${left.published}\0${left.target}`.localeCompare(`${right.hostIp}\0${right.published}\0${right.target}`))
}

const RUNTIME_VOLUME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/
const CONTAINER_PATH = /^\/(?!.*(?:^|\/)\.\.?(?:\/|$))(?!.*[\\\x00-\x1f\x7f])\S+$/

function runtimeVolumeNames(value: unknown): ReadonlyMap<string, string> | undefined {
    if (value === undefined) return new Map()
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
    const entries = Object.entries(value)
    if (entries.length > MAX_TOPOLOGY_EDGES) return undefined
    const names = new Map<string, string>()
    for (const [source, candidate] of entries) {
        if (!SERVICE_ID.test(source) || candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) return undefined
        const name = (candidate as Record<string, unknown>).name
        if (typeof name !== 'string' || !RUNTIME_VOLUME.test(name)) return undefined
        names.set(source, name)
    }
    return names
}

const hasUnnamedVolume = (volumes: unknown) => Array.isArray(volumes)
    && volumes.some((item) => item !== null && typeof item === 'object' && (item as Record<string, unknown>).type === 'volume' && (item as Record<string, unknown>).source === undefined)

function namedVolumeMounts(
    value: unknown,
    volumeNames: ReadonlyMap<string, string>,
): readonly Readonly<{ readonly source: string; readonly name: string; readonly target: string }>[] | undefined {
    if (value === undefined) return []
    if (!Array.isArray(value) || value.length > MAX_TOPOLOGY_EDGES) return undefined
    const mounts: Readonly<{ readonly source: string; readonly name: string; readonly target: string }>[] = []
    for (const item of value) {
        if (item === null || typeof item !== 'object' || Array.isArray(item)) return undefined
        const volume = item as Record<string, unknown>
        if (volume.type !== 'volume') continue
        const source = volume.source
        const target = volume.target
        const name = typeof source === 'string' ? volumeNames.get(source) : undefined
        if (typeof source !== 'string' || !SERVICE_ID.test(source) || !name
            || typeof target !== 'string' || !CONTAINER_PATH.test(target)) return undefined
        mounts.push({ source, name, target })
    }
    const identities = mounts.map(({ source, target }) => `${source}\0${target}`)
    if (new Set(identities).size !== identities.length) return undefined
    return [...mounts].sort((left, right) => `${left.source}\0${left.target}`.localeCompare(`${right.source}\0${right.target}`))
}

// Compose prints labels as a mapping, but as a `KEY=VALUE` list once an override merges labels into
// a service that already has some; reading only the mapping refused every such merged service.
function composeLabels(value: unknown): Readonly<Record<string, unknown>> | null | undefined {
    if (!Array.isArray(value)) return value as Readonly<Record<string, unknown>> | null | undefined
    const entries: [string, string][] = []
    for (const item of value) {
        if (typeof item !== 'string' || !item.includes('=')) return null
        entries.push([item.slice(0, item.indexOf('=')), item.slice(item.indexOf('=') + 1)])
    }
    const labels = Object.fromEntries(entries)
    return Object.keys(labels).length === entries.length ? labels : null
}

function parseTopology(stdout: Buffer, stackId: StackId, configSha256: string, activeProfiles: readonly string[]): {
    readonly services: readonly RuntimeTopologyService[]
    readonly order: readonly string[]
    readonly byId: ReadonlyMap<string, RuntimeTopologyService>
    readonly runtimeHealth: ReadonlyMap<string, RuntimeHealthServiceExpectation>
} | { readonly undefinedProfiles: readonly string[] } | { readonly unreadable: string } | undefined {
    try {
        const source = new TextDecoder('utf-8', { fatal: true }).decode(stdout)
        const parsed: unknown = JSON.parse(source)
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
        const rawServices = (parsed as Record<string, unknown>).services
        if (rawServices === null || typeof rawServices !== 'object' || Array.isArray(rawServices)) return undefined
        const volumeNames = runtimeVolumeNames((parsed as Record<string, unknown>).volumes)
        if (!volumeNames) return undefined
        const declaredNames = Object.keys(rawServices)
        if (declaredNames.length === 0 || declaredNames.length > MAX_TOPOLOGY_SERVICES || declaredNames.some((name) => !SERVICE_ID.test(name))) return undefined
        const profiles = new Map<string, readonly string[]>()
        for (const name of declaredNames) {
            const raw = (rawServices as Record<string, unknown>)[name]
            if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
            const selected = profileNames((raw as Record<string, unknown>).profiles)
            if (!selected) return undefined
            profiles.set(name, selected)
        }
        const active = new Set(activeProfiles)
        // Compose reports only the services of active profiles, so an active profile no reported
        // service carries is one no service declares; Compose itself accepts it silently.
        const declaredProfiles = new Set([...profiles.values()].flat())
        const undefinedProfiles = activeProfiles.filter((profile) => !declaredProfiles.has(profile))
        if (undefinedProfiles.length > 0) return { undefinedProfiles }
        const names = declaredNames.filter((name) => {
            const serviceProfiles = profiles.get(name) ?? []
            return serviceProfiles.length === 0 || serviceProfiles.some((profile) => active.has(profile))
        })
        if (names.length === 0) return undefined
        names.sort()
        const known = new Set(names)
        const jobs = composeJobs(Object.fromEntries(names.map((name) => [name, (rawServices as Record<string, unknown>)[name]])))
        const byId = new Map<string, RuntimeTopologyService>()
        const runtimeHealth = new Map<string, RuntimeHealthServiceExpectation>()
        let edgeCount = 0
        for (const id of names) {
            const raw = (rawServices as Record<string, unknown>)[id]
            if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
            const service = raw as Record<string, unknown>
            const dependsOn = dependencyNames(service.depends_on, known)
            const mounts = bindMountSources(service.volumes)
            const exactBindMounts = bindMounts(service.volumes)
            const namedMounts = namedVolumeMounts(service.volumes, volumeNames)
            const publishedPorts = composePublishedPorts(service.ports)
            const healthcheck = healthcheckEnabled(service.healthcheck)
            const labels = composeLabels(service.labels)
            const missing = dependsOn?.find((name) => !known.has(name))
            if (missing !== undefined) return { unreadable: `service ${id} depends on ${missing}, which no active profile starts; give both a profile that starts together, or set \`required: false\` on the dependency` }
            if (hasUnnamedVolume(service.volumes)) return { unreadable: `service ${id} mounts an unnamed volume; give it a name under \`volumes:\`, so that down and reset know it` }
            if (!dependsOn || !mounts || !exactBindMounts || !namedMounts || !publishedPorts || healthcheck === undefined || dependsOn.includes(id)
                || labels === null || typeof labels !== 'object' || Array.isArray(labels)
                || (labels as Record<string, unknown>)['dev.b0dea.cockpit.stack-id'] !== stackId
                || (labels as Record<string, unknown>)['dev.b0dea.cockpit.config-sha256'] !== configSha256) return undefined
            edgeCount += dependsOn.length + mounts.length + namedMounts.length + publishedPorts.length
            if (edgeCount > MAX_TOPOLOGY_EDGES) return undefined
            byId.set(id, {
                id,
                dependsOn,
                bindMountSources: mounts,
                namedVolumeMounts: namedMounts,
                healthcheck,
                ...jobs.has(id) ? { runsOnce: true as const } : {},
            })
            runtimeHealth.set(id, { bindMounts: exactBindMounts, publishedPorts })
        }
        const indegree = new Map(names.map((name) => [name, byId.get(name)?.dependsOn.length ?? 0]))
        const dependents = new Map(names.map((name) => [name, [] as string[]]))
        for (const service of byId.values()) for (const dependency of service.dependsOn) dependents.get(dependency)?.push(service.id)
        for (const values of dependents.values()) values.sort()
        const ready = names.filter((name) => indegree.get(name) === 0)
        const order: string[] = []
        while (ready.length > 0) {
            const next = ready.shift()
            if (next === undefined) return undefined
            order.push(next)
            for (const dependent of dependents.get(next) ?? []) {
                const remaining = (indegree.get(dependent) ?? 0) - 1
                indegree.set(dependent, remaining)
                if (remaining === 0) {
                    ready.push(dependent)
                    ready.sort()
                }
            }
        }
        if (order.length !== names.length) return undefined
        return { services: names.map((name) => byId.get(name) as RuntimeTopologyService), order, byId, runtimeHealth }
    } catch {
        // A malformed declaration shape yields no topology, which the caller reports as unavailable.
        return undefined
    }
}

/** Declared mount sources no service binds inside, and bind sources inside no declared one. */
export type RuntimeMountMismatch = Readonly<{ missing: readonly string[]; unexpected: readonly string[] }>

function admitRuntimeTopology(contract: TopologyPlanContract, step: ExecutionStep, outcome: ExecuteProbeOutcome): RuntimeTopologyObservation {
    const unavailable = () => unavailableTopology()
    if (outcome.kind !== 'complete' || outcome.stderr.byteLength !== 0 || !outcome.receipt) return unavailable()
    const { startedAt, finishedAt } = outcome.receipt
    const windowStart = Date.parse(contract.observationWindow.startedAt)
    const windowEnd = Date.parse(contract.observationWindow.expiresAt)
    const receiptStart = Date.parse(startedAt)
    const receiptEnd = Date.parse(finishedAt)
    const now = Date.now()
    if (!isCanonicalTimestamp(startedAt) || !isCanonicalTimestamp(finishedAt)
        || windowStart > receiptStart || receiptStart > receiptEnd || receiptEnd > now || receiptEnd > windowEnd
        || now < windowStart || now > windowEnd) return unavailable()
    const projected = parseTopology(outcome.stdout, contract.stackId, contract.configSha256, contract.runtime.activeProfiles)
    if (!projected) return unavailable()
    if ('unreadable' in projected) return { ...unavailableTopology(projected.unreadable), unreadable: projected.unreadable }
    if ('undefinedProfiles' in projected) return {
        kind: 'unavailable' as const,
        reason: `no Compose service declares profile ${projected.undefinedProfiles.join(', ')}`,
        undefinedProfiles: projected.undefinedProfiles,
    }
    const mounts = compareBindSources(projected.services.flatMap(({ bindMountSources }) => bindMountSources),
        contract.runtime.expectedMountSources, contract.runtime.permittedMountSources)
    // The caller can name the sibling or host path behind each difference; a bare refusal here
    // left `up` reporting only that readiness authority was unavailable.
    if (mounts.missing.length > 0 || mounts.unexpected.length > 0) return {
        kind: 'unavailable' as const,
        reason: 'the bind mounts Compose resolves differ from the declared mount sources',
        mounts,
    }
    const topology = {
        stackId: contract.stackId,
        configSha256: contract.configSha256,
        batchId: contract.batchId,
        runtimeVersion: contract.runtime.runtimeVersion,
        composeVersion: contract.runtime.composeVersion,
        executableSha256: contract.runtime.runtimeExecutable.sha256,
        projectName: contract.runtime.projectName,
        cwd: contract.runtime.cwd,
        observationWindow: contract.observationWindow,
        services: projected.services,
    }
    issuedTopologyEvidence.set(topology, {
        ...contract,
        step,
        order: projected.order,
        services: projected.byId,
        runtimeHealth: projected.runtimeHealth,
    })
    const observations: EnvironmentObservation[] = [
        {
            code: ENVIRONMENT_CODES.RUNTIME_UNAVAILABLE,
            owner: OWNER,
            stackId: contract.stackId,
            source: step.argv0,
            observed: { state: 'available', value: true, observedAt: finishedAt },
            expectation: { kind: 'equal', value: true },
            applicability: { state: 'required', posture: 'mounted' },
            freshness: { state: 'current' },
            remedy: 'restore the declared runtime executable and retry the bounded probe',
        },
        {
            code: ENVIRONMENT_CODES.MOUNT_POSTURE_UNAVAILABLE,
            owner: OWNER,
            stackId: contract.stackId,
            source: step.id,
            observed: { state: 'available', value: true, observedAt: finishedAt },
            expectation: { kind: 'equal', value: true },
            applicability: { state: 'required', posture: 'mounted' },
            freshness: { state: 'current' },
            remedy: 'restore every declared bind source and refuse undeclared host binds',
        },
    ]
    return { kind: 'complete', step, topology, observations }
}

export function isRuntimeTopologyEvidence(value: unknown): value is RuntimeTopologyEvidence {
    if (value === null || typeof value !== 'object') return false
    const contract = issuedTopologyEvidence.get(value)
    const now = Date.now()
    return contract !== undefined && Date.parse(contract.observationWindow.startedAt) <= now
        && now <= Date.parse(contract.observationWindow.expiresAt)
}

export function resolveRuntimeServiceOrder(topology: RuntimeTopologyEvidence): readonly string[] {
    const contract = topology !== null && typeof topology === 'object' ? issuedTopologyEvidence.get(topology) : undefined
    const now = Date.now()
    return contract && Date.parse(contract.observationWindow.startedAt) <= now
        && now <= Date.parse(contract.observationWindow.expiresAt) ? [...contract.order] : []
}

type RuntimeContainerIdSlot = Readonly<{ kind: 'runtime-container-id'; service: string }>

export interface RuntimeLifecycleExecutionSemantics {
    readonly argv: readonly [string | RuntimeContainerIdSlot, ...(string | RuntimeContainerIdSlot)[]]
    readonly argv0: string
    readonly cwd: string
    readonly env: Readonly<Record<string, string>>
    readonly timeoutCeilingMs: number
    readonly stdoutLimitBytes: number
    readonly stderrLimitBytes: number
    readonly paths: readonly string[]
    readonly ports: readonly number[]
    readonly expected: ExecutionStep['expected']
    readonly consumedFiles: ExecutionStep['consumedFiles']
    readonly filesystemChecks: ExecutionStep['filesystemChecks']
    readonly compensation: readonly RuntimeLifecycleExecutionSemantics[]
}

interface RuntimeLifecycleServiceSemantics {
    readonly id: string
    readonly start: RuntimeLifecycleExecutionSemantics
    readonly status: RuntimeLifecycleExecutionSemantics
    readonly identity: RuntimeLifecycleExecutionSemantics
    readonly inspect: RuntimeLifecycleExecutionSemantics
    readonly healthAcceptance: Readonly<{ state: 'running' | 'exited'; health: 'healthy' | null }>
}

export interface RuntimeLifecycleSemantics {
    readonly stackId: StackId
    readonly configSha256: string
    readonly runtimeVersion: string
    readonly composeVersion: string
    readonly projectName: string
    readonly topology: Readonly<{
        order: readonly string[]
        services: readonly RuntimeTopologyService[]
    }>
    readonly runtimeChecks: Readonly<{
        coldStartLimitMillis: number
        expectedMountSources: readonly string[]
    }>
    readonly services: readonly RuntimeLifecycleServiceSemantics[]
}

/** The stable work a topology describes, which lifecycle planning digests; valid while its topology is. */
export interface RuntimeLifecycleProjection {
    readonly topology: RuntimeTopologyEvidence
    readonly semantics: RuntimeLifecycleSemantics
}

function projectRuntimeExecutionStep(step: ExecutionStep, slot?: Readonly<{ index: number; service: string }>): RuntimeLifecycleExecutionSemantics | undefined {
    const argv = step.argv.map((value, index) => slot?.index === index
        ? { kind: 'runtime-container-id' as const, service: slot.service }
        : value)
    if (argv.length === 0 || slot && (slot.index < 0 || slot.index >= argv.length)) return undefined
    const compensation = step.compensation.map((item) => projectRuntimeExecutionStep(item))
    if (compensation.some((item) => item === undefined)) return undefined
    return {
        argv: argv as [string | RuntimeContainerIdSlot, ...(string | RuntimeContainerIdSlot)[]],
        argv0: step.argv0,
        cwd: step.cwd,
        env: { ...step.env },
        timeoutCeilingMs: step.timeoutMs,
        stdoutLimitBytes: step.stdoutLimitBytes,
        stderrLimitBytes: step.stderrLimitBytes,
        paths: [...step.paths],
        ports: [...step.ports],
        expected: step.expected.map((item) => ({ ...item })),
        consumedFiles: step.consumedFiles.map((item) => ({ ...item, argvIndexes: [...item.argvIndexes] })),
        filesystemChecks: step.filesystemChecks.map((item) => ({ ...item })),
        compensation: compensation as RuntimeLifecycleExecutionSemantics[],
    }
}

declare const runtimeServiceFailureEvidenceBrand: unique symbol
export interface RuntimeServiceFailureEvidence {
    readonly [runtimeServiceFailureEvidenceBrand]: true
}

export interface RuntimeServiceEvidence {
    readonly stackId: StackId
    readonly configSha256: string
    readonly batchId: string
    readonly runtimeVersion: string
    readonly composeVersion: string
    readonly executableSha256: string
    readonly projectName: string
    readonly service: string
    readonly containerId: string
    /** `exited` only for a job that finished with status 0. */
    readonly state: 'running' | 'exited'
    readonly health: 'healthy' | null
    readonly observedAt: string
    readonly observationWindow: RuntimeObservationWindow
}

export interface RuntimeServiceObservation {
    readonly stackId: StackId
    readonly configSha256: string
    readonly batchId: string
    readonly runtimeVersion: string
    readonly composeVersion: string
    readonly executableSha256: string
    readonly projectName: string
    readonly service: string
    readonly containerId: string
    readonly state: 'created' | 'running' | 'restarting' | 'paused' | 'exited' | 'dead' | 'removing'
    readonly health: 'healthy' | 'starting' | 'unhealthy' | null
    /** The exit status of a job's container; absent for a service that keeps running. */
    readonly exitCode?: number
    readonly observedAt: string
    readonly observationWindow: RuntimeObservationWindow
}

interface RuntimeServicePlanContract {
    readonly topology: RuntimeTopologyEvidence
    readonly topologyContract: TopologyEvidenceContract
    readonly service: RuntimeTopologyService
}

interface RuntimeServiceHealthPlanContract extends RuntimeServicePlanContract {
    readonly containerId: string
    readonly startStartedAt?: string
    readonly identityFinishedAt: string
}

// Observations, evidence and failures a service step produced, which failure logs, the lifecycle
// planner and the health readers take back by identity.
const issuedRuntimeServiceObservations = new WeakMap<object, RuntimeServiceEvidenceContract>()
const consumedRuntimeServiceFailureObservations = new WeakSet<object>()
const issuedRuntimeServiceEvidence = new WeakMap<object, RuntimeServiceEvidenceContract>()
const issuedRuntimeServiceFailures = new WeakMap<object, RuntimeServiceFailureLogContext>()

/** What a service start or revalidation observed; `stop` stops, without removing, a service this run started. */
export type RuntimeServiceOutcome =
    | { readonly kind: 'observed'; readonly observation: RuntimeServiceObservation; readonly stop?: ExecutionStep }
    | { readonly kind: 'stale' }
    /** `reason` says what failed, in Docker's words when it gave any. */
    | { readonly kind: 'failure'; readonly logs?: RuntimeServiceFailureEvidence; readonly stop?: ExecutionStep; readonly reason?: string }

type Execute = (step: ExecutionStep) => Promise<ExecuteProbeOutcome>

interface RuntimeServiceInitialSteps {
    readonly start: ExecutionStep
    readonly stop: ExecutionStep
    readonly status: ExecutionStep
    readonly identity: ExecutionStep
}

interface RuntimeServiceLookupSteps {
    readonly status: ExecutionStep
    readonly identity: ExecutionStep
}

function runtimeServiceLookupSteps(
    topologyContract: TopologyEvidenceContract,
    service: RuntimeTopologyService,
    issuanceId: string,
): RuntimeServiceLookupSteps | undefined {
    const status = derivedComposeStep(
        topologyContract.step,
        `runtime:docker-compose:status:${service.id}`,
        'ps',
        ['ps', '--format', 'json', '--all', service.id],
        OUTPUT_LIMIT_BYTES,
        issuanceId,
        MAX_OBSERVATION_WINDOW_MS,
        undefined,
        topologyContract.runtime.interpolatedNames,
    )
    const identity = derivedComposeStep(
        topologyContract.step,
        `runtime:docker-compose:identity:${service.id}`,
        'ps',
        ['ps', '--quiet', '--all', service.id],
        128,
        issuanceId,
        MAX_OBSERVATION_WINDOW_MS,
        undefined,
        topologyContract.runtime.interpolatedNames,
    )
    return status && identity ? { status, identity } : undefined
}

function runtimeServiceInitialSteps(
    topologyContract: TopologyEvidenceContract,
    service: RuntimeTopologyService,
    issuanceId: string,
    rebuild = false,
): RuntimeServiceInitialSteps | undefined {
    // `up --wait` returns only once the service runs and its healthcheck passes, after Compose has
    // built or pulled its image, and the declared cold_start_seconds bounds exactly that. The
    // ordinary command budget does not: a first `up` was killed and reported "did not become
    // healthy" seconds before its container turned healthy. When the service's configuration
    // changed since its container was created, `up` first stops that container and pays its stop
    // grace; a start without that grace was killed mid-recreate, leaving the replacement container
    // created but never started.
    const start = derivedComposeStep(
        { ...topologyContract.step, timeoutMs: COMPOSE_STOP_GRACE_MS
            + Math.max(topologyContract.step.timeoutMs, topologyContract.runtime.coldStartLimitMillis) },
        `runtime:docker-compose:start:${service.id}`,
        'up',
        // `up --wait` fails on a job, because its container exits; `docker container wait` follows instead.
        ['--progress', 'quiet', 'up', '--detach', ...service.runsOnce ? [] : ['--wait'], '--no-deps', ...rebuild ? ['--build', '--force-recreate'] : [], service.id],
        OUTPUT_LIMIT_BYTES,
        issuanceId,
        MAX_OBSERVATION_WINDOW_MS,
        undefined,
        topologyContract.runtime.interpolatedNames,
    )
    // A service that failed its start under a restart policy restarts forever until `down`. The
    // failed `up` stops it and keeps the container, so its logs stay readable and the next `up`
    // starts it again.
    const stop = derivedComposeStep(
        { ...topologyContract.step, timeoutMs: COMPOSE_STOP_GRACE_MS + topologyContract.step.timeoutMs },
        `runtime:docker-compose:stop:${service.id}`,
        'stop',
        ['--progress', 'quiet', 'stop', service.id],
        OUTPUT_LIMIT_BYTES,
        issuanceId,
        MAX_OBSERVATION_WINDOW_MS,
        undefined,
        topologyContract.runtime.interpolatedNames,
    )
    const lookup = runtimeServiceLookupSteps(topologyContract, service, issuanceId)
    return start && stop && lookup ? { start, stop, ...lookup } : undefined
}

function runtimeServiceContract(topology: RuntimeTopologyEvidence, serviceId: string): RuntimeServicePlanContract | undefined {
    const topologyContract = issuedTopologyEvidence.get(topology)
    const service = topologyContract?.services.get(serviceId)
    const now = Date.now()
    return topologyContract && service && SERVICE_ID.test(serviceId)
        && now >= Date.parse(topologyContract.observationWindow.startedAt)
        && now <= Date.parse(topologyContract.observationWindow.expiresAt)
        ? { topology, topologyContract, service } : undefined
}

type RuntimeServiceOutput<Value> =
    | { readonly kind: 'empty' }
    | { readonly kind: 'valid'; readonly value: Value }
    | { readonly kind: 'malformed' }

function classifyComposeStatus(stdout: Buffer, projectName: string, service: string): RuntimeServiceOutput<string> {
    if (stdout.byteLength === 0) return { kind: 'empty' }
    try {
        const source = new TextDecoder('utf-8', { fatal: true }).decode(stdout)
        const lines = source.split('\n')
        if (lines.at(-1) === '') lines.pop()
        if (lines.length !== 1 || lines[0]?.length === 0) return { kind: 'malformed' }
        const parsed: unknown = JSON.parse(lines[0] as string)
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { kind: 'malformed' }
        const value = parsed as Record<string, unknown>
        if (typeof value.ID !== 'string' || !SHORT_CONTAINER_ID.test(value.ID)
            || value.Project !== projectName || value.Service !== service) return { kind: 'malformed' }
        return { kind: 'valid', value: value.ID }
    } catch {
        // Unparsable output is the malformed verdict.
        return { kind: 'malformed' }
    }
}

function parseComposeStatus(stdout: Buffer, projectName: string, service: string): string | undefined {
    const result = classifyComposeStatus(stdout, projectName, service)
    return result.kind === 'valid' ? result.value : undefined
}

function classifyContainerIdentity(stdout: Buffer, shortId: string): RuntimeServiceOutput<string> {
    if (stdout.byteLength === 0) return { kind: 'empty' }
    try {
        const source = new TextDecoder('utf-8', { fatal: true }).decode(stdout)
        const lines = source.split('\n')
        if (lines.at(-1) === '') lines.pop()
        if (lines.length !== 1 || !CONTAINER_ID.test(lines[0] ?? '') || !lines[0]?.startsWith(shortId)) return { kind: 'malformed' }
        return { kind: 'valid', value: lines[0] as string }
    } catch {
        // Undecodable output is the malformed verdict.
        return { kind: 'malformed' }
    }
}

function parseContainerIdentity(stdout: Buffer, shortId: string): string | undefined {
    const result = classifyContainerIdentity(stdout, shortId)
    return result.kind === 'valid' ? result.value : undefined
}

type RuntimeServiceLookupObservation =
    | { readonly kind: 'missing' }
    | { readonly kind: 'present'; readonly shortId: string; readonly containerId: string }

function parseRuntimeServiceLookup(
    status: Buffer,
    identity: Buffer,
    projectName: string,
    service: string,
): RuntimeServiceLookupObservation | undefined {
    if (status.byteLength === 0) return identity.byteLength === 0 ? { kind: 'missing' } : undefined
    const shortId = parseComposeStatus(status, projectName, service)
    const containerId = shortId ? parseContainerIdentity(identity, shortId) : undefined
    return shortId && containerId ? { kind: 'present', shortId, containerId } : undefined
}

function receiptWithinWindow(outcome: Extract<ExecuteProbeOutcome, { kind: 'complete' }>, window: RuntimeObservationWindow, now: number): boolean {
    const startedAt = outcome.receipt.startedAt
    const finishedAt = outcome.receipt.finishedAt
    const windowStart = Date.parse(window.startedAt)
    const windowEnd = Date.parse(window.expiresAt)
    const receiptStart = Date.parse(startedAt)
    const receiptEnd = Date.parse(finishedAt)
    return isCanonicalTimestamp(startedAt) && isCanonicalTimestamp(finishedAt)
        && windowStart <= receiptStart && receiptStart <= receiptEnd && receiptEnd <= now
        && receiptEnd <= windowEnd && windowStart <= now && now <= windowEnd
}

// `.Id` is a key of the inspect JSON, not of Docker's typed result, so Docker runs this template on
// the raw JSON. There a container without a healthcheck has no State.Health key, and a field access
// on a missing key fails the whole inspect; `index` yields nothing instead.
const CONTAINER_INSPECT_FORMAT = '{"ID":{{json .Id}},"State":{{json .State.Status}},"Health":{{with index .State "Health"}}{{json .Status}}{{else}}""{{end}},"Labels":{"dev.b0dea.cockpit.stack-id":{{json (index .Config.Labels "dev.b0dea.cockpit.stack-id")}},"dev.b0dea.cockpit.config-sha256":{{json (index .Config.Labels "dev.b0dea.cockpit.config-sha256")}},"com.docker.compose.project":{{json (index .Config.Labels "com.docker.compose.project")}},"com.docker.compose.service":{{json (index .Config.Labels "com.docker.compose.service")}}},"Mounts":{{json .Mounts}},"Ports":{{json .NetworkSettings.Ports}}}'
// A job's inspection carries its exit status. Every other service keeps the format above, which is
// part of the work basis a running stack recorded.
const JOB_INSPECT_FORMAT = CONTAINER_INSPECT_FORMAT.replace('"Health":', '"ExitCode":{{json .State.ExitCode}},"Health":')

function runtimeServiceInspectStep(
    topologyContract: TopologyEvidenceContract,
    service: RuntimeTopologyService,
    containerId: string,
    issuanceId: string,
    timeoutMs: number,
): ExecutionStep | undefined {
    return runtimeContainerStep(topologyContract, service, 'health',
        ['inspect', '--format', service.runsOnce ? JOB_INSPECT_FORMAT : CONTAINER_INSPECT_FORMAT, containerId], containerId, issuanceId, timeoutMs)
}

/** `docker container wait`: returns once the job's container has exited, at once when it already has. */
function runtimeJobWaitStep(
    topologyContract: TopologyEvidenceContract,
    service: RuntimeTopologyService,
    containerId: string,
    issuanceId: string,
): ExecutionStep | undefined {
    return runtimeContainerStep(topologyContract, service, 'wait', ['wait', containerId], containerId, issuanceId,
        Math.max(topologyContract.step.timeoutMs, topologyContract.runtime.coldStartLimitMillis))
}

function runtimeContainerStep(
    topologyContract: TopologyEvidenceContract,
    service: RuntimeTopologyService,
    operation: 'health' | 'wait',
    args: readonly string[],
    containerId: string,
    issuanceId: string,
    timeoutMs: number,
): ExecutionStep | undefined {
    const executable = topologyContract.runtime.runtimeExecutable
    return snapshotExecutionPlan({ steps: [{
        id: `runtime:docker-container:${operation}:${service.id}`,
        argv: [executable.canonicalPath, 'container', ...args] as [string, ...string[]],
        argv0: executable.invocationPath,
        cwd: topologyContract.runtime.cwd,
        env: runtimeCommandEnvironment(topologyContract.runtime.env, topologyContract.runtime.interpolatedNames),
        timeoutMs,
        stdoutLimitBytes: OUTPUT_LIMIT_BYTES,
        stderrLimitBytes: OUTPUT_LIMIT_BYTES,
        paths: [],
        ports: [],
        labels: {
            stackId: topologyContract.stackId,
            configSha256: topologyContract.configSha256,
            batchId: topologyContract.batchId,
            service: service.id,
            containerId,
            runtimeVersion: topologyContract.runtime.runtimeVersion,
            composeVersion: topologyContract.runtime.composeVersion,
            executableSha256: executable.sha256,
            projectName: topologyContract.runtime.projectName,
            issuanceId,
        },
        expected: [],
        consumedFiles: [{
            path: executable.canonicalPath,
            sha256: executable.sha256,
            maxBytes: 536_870_912,
            argvIndexes: [0],
            executable: true,
            executionMode: executable.executionMode,
        }],
        filesystemChecks: [],
        compensation: [],
    }] })?.steps[0]
}

export function projectRuntimeLifecycle(topology: RuntimeTopologyEvidence): RuntimeLifecycleProjection | undefined {
    const contract = issuedTopologyEvidence.get(topology)
    const now = Date.now()
    if (!contract || now < Date.parse(contract.observationWindow.startedAt)
        || now > Date.parse(contract.observationWindow.expiresAt)) return undefined
    const services: RuntimeLifecycleServiceSemantics[] = []
    for (const serviceId of contract.order) {
        const service = contract.services.get(serviceId)
        if (!service) return undefined
        const initial = runtimeServiceInitialSteps(contract, service, randomBytes(32).toString('hex'))
        const inspect = runtimeServiceInspectStep(
            contract,
            service,
            '0'.repeat(64),
            randomBytes(32).toString('hex'),
            Math.min(contract.step.timeoutMs, MAX_OBSERVATION_WINDOW_MS),
        )
        if (!initial || !inspect) return undefined
        const start = projectRuntimeExecutionStep(initial.start)
        const status = projectRuntimeExecutionStep(initial.status)
        const identity = projectRuntimeExecutionStep(initial.identity)
        const projectedInspect = projectRuntimeExecutionStep(inspect, { index: inspect.argv.length - 1, service: service.id })
        if (!start || !status || !identity || !projectedInspect) return undefined
        services.push({
            id: service.id,
            start,
            status,
            identity,
            inspect: projectedInspect,
            healthAcceptance: service.runsOnce ? { state: 'exited' as const, health: null }
                : { state: 'running' as const, health: service.healthcheck ? 'healthy' as const : null },
        })
    }
    const semantics = {
        stackId: contract.stackId,
        configSha256: contract.configSha256,
        runtimeVersion: contract.runtime.runtimeVersion,
        composeVersion: contract.runtime.composeVersion,
        projectName: contract.runtime.projectName,
        topology: {
            order: [...contract.order],
            services: topology.services.map((service) => ({
                id: service.id,
                dependsOn: [...service.dependsOn],
                bindMountSources: [...service.bindMountSources],
                namedVolumeMounts: service.namedVolumeMounts?.map((mount) => ({ ...mount })) ?? [],
                healthcheck: service.healthcheck,
                ...service.runsOnce ? { runsOnce: service.runsOnce } : {},
            })),
        },
        runtimeChecks: {
            coldStartLimitMillis: contract.runtime.coldStartLimitMillis,
            expectedMountSources: [...contract.runtime.expectedMountSources],
        },
        services,
    } satisfies RuntimeLifecycleSemantics
    if (Buffer.byteLength(JSON.stringify(semantics), 'utf8') > MAX_TOPOLOGY_BYTES) return undefined
    return { topology, semantics }
}

const CONTAINER_STATES = new Set(['created', 'running', 'restarting', 'paused', 'exited', 'dead', 'removing'])
const CONTAINER_HEALTH = new Set(['', 'healthy', 'starting', 'unhealthy'])

interface RuntimeServiceInspection {
    readonly containerId: string
    readonly state: RuntimeServiceObservation['state']
    readonly health: RuntimeServiceObservation['health']
    readonly exitCode?: number
    readonly bindMounts: readonly RuntimeBindMount[]
    readonly publishedPorts: readonly RuntimePublishedPort[]
}

interface RuntimeServiceEvidenceContract extends RuntimeServiceHealthPlanContract {
    readonly inspection: RuntimeServiceInspection
}

function inspectedBindMounts(value: unknown): readonly RuntimeBindMount[] | undefined {
    if (!Array.isArray(value) || value.length > MAX_TOPOLOGY_EDGES) return undefined
    const mounts: RuntimeBindMount[] = []
    for (const item of value) {
        if (item === null || typeof item !== 'object' || Array.isArray(item)) return undefined
        const row = item as Record<string, unknown>
        if (row.Type !== 'bind') continue
        if (typeof row.Source !== 'string' || !isAbsolute(row.Source) || normalize(row.Source) !== row.Source
            || row.Source.includes('\0') || typeof row.Destination !== 'string' || !CONTAINER_PATH.test(row.Destination)) return undefined
        mounts.push({ source: row.Source, target: row.Destination })
    }
    const identities = mounts.map(({ source, target }) => `${source}\0${target}`)
    if (new Set(identities).size !== identities.length) return undefined
    return [...mounts].sort((left, right) =>
        `${left.source}\0${left.target}`.localeCompare(`${right.source}\0${right.target}`))
}

function inspectedPublishedPorts(value: unknown): readonly RuntimePublishedPort[] | undefined {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
    const entries = Object.entries(value as Record<string, unknown>)
    if (entries.length > MAX_TOPOLOGY_EDGES) return undefined
    const ports: RuntimePublishedPort[] = []
    for (const [key, bindings] of entries) {
        const match = key.match(/^([1-9]\d{0,4})\/(tcp|udp)$/)
        if (!match || Number(match[1]) > 65_535) return undefined
        if (bindings === null) continue
        if (!Array.isArray(bindings) || bindings.length > MAX_TOPOLOGY_EDGES) return undefined
        if (match[2] !== 'tcp') return undefined
        for (const binding of bindings) {
            if (binding === null || typeof binding !== 'object' || Array.isArray(binding)) return undefined
            const row = binding as Record<string, unknown>
            const published = typeof row.HostPort === 'string' && /^[1-9]\d{0,4}$/.test(row.HostPort)
                ? Number(row.HostPort) : undefined
            if (typeof row.HostIp !== 'string' || !PUBLISHED_HOSTS.has(row.HostIp)
                || published === undefined || published > 65_535) return undefined
            ports.push({
                hostIp: row.HostIp as RuntimePublishedPort['hostIp'],
                target: Number(match[1]),
                published,
                protocol: 'tcp',
            })
        }
    }
    const identities = ports.map(({ hostIp, target, published }) => `${hostIp}\0${published}\0${target}`)
    if (new Set(identities).size !== identities.length) return undefined
    return [...ports].sort((left, right) =>
        `${left.hostIp}\0${left.published}\0${left.target}`.localeCompare(`${right.hostIp}\0${right.published}\0${right.target}`))
}

function parseRuntimeServiceInspection(stdout: Buffer, contract: RuntimeServiceHealthPlanContract): RuntimeServiceInspection | undefined {
    try {
        const source = new TextDecoder('utf-8', { fatal: true }).decode(stdout)
        const parsed: unknown = JSON.parse(source)
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
        const value = parsed as Record<string, unknown>
        const labels = value.Labels as Record<string, unknown> | null | undefined
        const mounts = inspectedBindMounts(value.Mounts)
        const ports = inspectedPublishedPorts(value.Ports)
        if (value.ID !== contract.containerId || typeof value.State !== 'string' || typeof value.Health !== 'string'
            || !CONTAINER_STATES.has(value.State) || !CONTAINER_HEALTH.has(value.Health)
            || labels === null || typeof labels !== 'object' || Array.isArray(labels)
            || labels['com.docker.compose.project'] !== contract.topologyContract.runtime.projectName
            || labels['com.docker.compose.service'] !== contract.service.id
            || labels['dev.b0dea.cockpit.config-sha256'] !== contract.topologyContract.configSha256
            || labels['dev.b0dea.cockpit.stack-id'] !== contract.topologyContract.stackId
            // A job is judged by its exit status, whatever health check its image carries for the service it also runs.
            || !contract.service.healthcheck && !contract.service.runsOnce && value.Health !== '' || !mounts || !ports
            || contract.service.runsOnce && !Number.isSafeInteger(value.ExitCode)) return undefined
        return {
            containerId: value.ID,
            state: value.State as RuntimeServiceObservation['state'],
            health: value.Health === '' ? null : value.Health as Exclude<RuntimeServiceObservation['health'], null>,
            ...contract.service.runsOnce ? { exitCode: value.ExitCode as number } : {},
            bindMounts: mounts,
            publishedPorts: ports,
        }
    } catch {
        // A malformed inspection shape yields no observation, which the caller reports as unavailable.
        return undefined
    }
}

async function inspectRuntimeService(contract: RuntimeServiceHealthPlanContract, execute: Execute): Promise<RuntimeServiceOutcome> {
    const window = contract.topologyContract.observationWindow
    const step = runtimeServiceInspectStep(
        contract.topologyContract,
        contract.service,
        contract.containerId,
        randomBytes(32).toString('hex'),
        Math.min(contract.topologyContract.step.timeoutMs, Math.max(1, Date.parse(window.expiresAt) - Date.now())),
    )
    if (!step) return { kind: 'failure' }
    const outcome = await execute(step)
    const value = outcome.kind === 'complete' && outcome.stderr.byteLength === 0
        ? parseRuntimeServiceInspection(outcome.stdout, contract) : undefined
    if (!value) return runtimeServiceFailure(contract, 'inspect', outcome, contract.identityFinishedAt, contract.containerId)
    if (!receiptWithinWindow(outcome as Extract<ExecuteProbeOutcome, { kind: 'complete' }>, window, Date.now())
        || Date.parse(contract.identityFinishedAt) > Date.parse(outcome.receipt!.startedAt)) return { kind: 'failure', reason: OUTSIDE_WINDOW }
    const observation = {
        stackId: contract.topologyContract.stackId,
        configSha256: contract.topologyContract.configSha256,
        batchId: contract.topologyContract.batchId,
        runtimeVersion: contract.topologyContract.runtime.runtimeVersion,
        composeVersion: contract.topologyContract.runtime.composeVersion,
        executableSha256: contract.topologyContract.runtime.runtimeExecutable.sha256,
        projectName: contract.topologyContract.runtime.projectName,
        service: contract.service.id,
        containerId: value.containerId,
        state: value.state,
        health: value.health,
        ...value.exitCode === undefined ? {} : { exitCode: value.exitCode },
        observedAt: outcome.receipt!.finishedAt,
        observationWindow: window,
    }
    issuedRuntimeServiceObservations.set(observation, { ...contract, inspection: value })
    return { kind: 'observed', observation }
}

/** The step's failure as log evidence, or a failure without logs when its timing cannot be placed. */
function runtimeServiceFailure(
    contract: RuntimeServicePlanContract,
    stage: RuntimeServiceFailureLogContext['stage'],
    outcome: ExecuteProbeOutcome,
    previousFinishedAt: string | undefined,
    containerId: string | null,
    stop?: ExecutionStep,
): RuntimeServiceOutcome {
    const observedAt = failedBoundaryObservedAt(outcome, contract.topologyContract.observationWindow, previousFinishedAt)
    const context = observedAt ? runtimeServiceFailureContext(contract, stage, observedAt, containerId) : undefined
    const reason = failedStageReason(stage, outcome)
    if (!context) return { kind: 'failure', reason, ...stop ? { stop } : {} }
    const logs = {} as RuntimeServiceFailureEvidence
    issuedRuntimeServiceFailures.set(logs, context)
    return { kind: 'failure', logs, reason, ...stop ? { stop } : {} }
}

const STAGE_COMMANDS = {
    start: '`docker compose up`',
    status: '`docker compose ps`',
    identity: '`docker compose ps`',
    wait: '`docker container wait`',
    inspect: '`docker container inspect`',
} as const

// A failed start's own last words are its cause, such as a port another process holds. Without
// them up reported only that the service did not become healthy and that its logs were empty: a
// container that never started writes none.
function failedStageReason(stage: RuntimeServiceFailureLogContext['stage'], outcome: ExecuteProbeOutcome): string {
    const command = STAGE_COMMANDS[stage]
    const stderr = failedStepStderr(outcome.stderr)
    // Compose says a container exited with status 0 when a service that should keep running finished,
    // which is what a job does; only a waiting dependent tells the two apart.
    const finished = stage === 'start' && stderr !== undefined && /\bexited \(0\)/.test(stderr)
        ? '. If this service is a job that runs once, have a service that needs it wait for it with `depends_on: { <job>: { condition: service_completed_successfully } }`, or, when nothing needs it, give it the label `dev.b0dea.cockpit.job: "true"`' : ''
    if (stderr !== undefined) return `${command} failed: ${stderr}${finished}`
    if (outcome.kind === 'refusal') return `${command} failed (${outcome.code})`
    if (outcome.stdout.byteLength > 0) return `${command} printed output cockpit could not read`
    return stage === 'inspect' ? `${command} printed nothing` : 'Compose listed no container for the service'
}

const OUTSIDE_WINDOW = 'Docker answered outside the window in which cockpit observes the start'

/**
 * Starts several services at once and waits for none, so their health checks run side by side. `--no-deps` looks at no
 * dependency, so name only services whose dependencies are up. It judges nothing: `startRuntimeService` then confirms each
 * service, starts one this could not, and reports that one's failure as its own. Returns when the start began.
 */
export async function startRuntimeServicesTogether(input: {
    readonly topology: RuntimeTopologyEvidence
    readonly services: readonly string[]
    readonly execute: Execute
}): Promise<string | undefined> {
    const contracts = input.services.map(service => runtimeServiceContract(input.topology, service))
    const contract = contracts[0]?.topologyContract
    if (!contract || contracts.some(row => row === undefined || row.service.runsOnce)) return undefined
    const step = derivedComposeStep(
        { ...contract.step, timeoutMs: COMPOSE_STOP_GRACE_MS + Math.max(contract.step.timeoutMs, contract.runtime.coldStartLimitMillis) },
        `runtime:docker-compose:start-together:${contract.runtime.projectName}`,
        'up',
        ['--progress', 'quiet', 'up', '--detach', '--no-deps', ...input.services],
        OUTPUT_LIMIT_BYTES,
        randomBytes(32).toString('hex'),
        MAX_OBSERVATION_WINDOW_MS,
        undefined,
        contract.runtime.interpolatedNames,
    )
    const outcome = step && await input.execute(step)
    return outcome?.kind === 'complete' ? outcome.receipt.startedAt : undefined
}

/**
 * Starts one service with `up --wait`, finds its container through Compose and inspects it. A job is
 * waited for until its container exits. Each step must finish inside the topology's observation
 * window and after the one before it.
 */
export async function startRuntimeService(input: {
    readonly topology: RuntimeTopologyEvidence
    readonly service: string
    readonly execute: Execute
    /** Build the service's image and replace its container, as `rebuild` does after its code changed. */
    readonly rebuild?: true
}): Promise<RuntimeServiceOutcome> {
    const contract = runtimeServiceContract(input.topology, input.service)
    const steps = contract && runtimeServiceInitialSteps(contract.topologyContract, contract.service, randomBytes(32).toString('hex'),
        input.rebuild === true)
    if (!contract || !steps) return { kind: 'failure' }
    const { projectName } = contract.topologyContract.runtime
    const window = contract.topologyContract.observationWindow
    const clean = (outcome: ExecuteProbeOutcome, after?: string): outcome is Extract<ExecuteProbeOutcome, { kind: 'complete' }> =>
        outcome.kind === 'complete' && outcome.stderr.byteLength === 0 && receiptWithinWindow(outcome, window, Date.now())
        && (after === undefined || Date.parse(after) <= Date.parse(outcome.receipt.startedAt))
    const failed = (stage: 'start' | 'status' | 'identity', outcome: ExecuteProbeOutcome, after?: string) =>
        runtimeServiceFailure(contract, stage, outcome, after, null, steps.stop)
    const start = await input.execute(steps.start)
    if (start.kind === 'refusal' || start.stderr.byteLength !== 0) return failed('start', start)
    if (!clean(start)) return { kind: 'failure', stop: steps.stop, reason: OUTSIDE_WINDOW }
    const status = await input.execute(steps.status)
    const shortId = status.kind === 'complete' && status.stderr.byteLength === 0
        ? classifyComposeStatus(status.stdout, projectName, contract.service.id) : { kind: 'empty' as const }
    if (shortId.kind === 'empty') return failed('status', status, start.receipt.finishedAt)
    if (shortId.kind === 'malformed' || !clean(status, start.receipt.finishedAt)) return { kind: 'failure', stop: steps.stop,
        reason: shortId.kind === 'malformed' ? `${STAGE_COMMANDS.status} printed output cockpit could not read` : OUTSIDE_WINDOW }
    const identity = await input.execute(steps.identity)
    const containerId = identity.kind === 'complete' && identity.stderr.byteLength === 0
        ? classifyContainerIdentity(identity.stdout, shortId.value) : { kind: 'empty' as const }
    if (containerId.kind === 'empty') return failed('identity', identity, status.receipt.finishedAt)
    if (containerId.kind === 'malformed' || !clean(identity, status.receipt.finishedAt)) return { kind: 'failure', stop: steps.stop,
        reason: containerId.kind === 'malformed' ? `${STAGE_COMMANDS.identity} printed output cockpit could not read` : OUTSIDE_WINDOW }
    let locatedAt = identity.receipt.finishedAt
    if (contract.service.runsOnce) {
        const step = runtimeJobWaitStep(contract.topologyContract, contract.service, containerId.value, randomBytes(32).toString('hex'))
        if (!step) return { kind: 'failure', stop: steps.stop }
        const waited = await input.execute(step)
        if (waited.kind !== 'complete' || waited.stderr.byteLength !== 0) {
            return runtimeServiceFailure(contract, 'wait', waited, locatedAt, containerId.value, steps.stop)
        }
        if (!clean(waited, locatedAt)) return { kind: 'failure', stop: steps.stop, reason: OUTSIDE_WINDOW }
        locatedAt = waited.receipt.finishedAt
    }
    const inspected = await inspectRuntimeService({
        ...contract, containerId: containerId.value,
        startStartedAt: start.receipt.startedAt, identityFinishedAt: locatedAt,
    }, input.execute)
    return inspected.kind === 'stale' ? inspected : { ...inspected, stop: steps.stop }
}

/**
 * Re-reads a service an earlier run started: stale when Compose no longer has the recorded
 * container, otherwise the container's current inspection.
 */
export async function revalidateRuntimeService(input: {
    readonly topology: RuntimeTopologyEvidence
    readonly service: string
    readonly expectedContainerId: string
    readonly execute: Execute
}): Promise<RuntimeServiceOutcome> {
    const contract = runtimeServiceContract(input.topology, input.service)
    const steps = contract && CONTAINER_ID.test(input.expectedContainerId)
        ? runtimeServiceLookupSteps(contract.topologyContract, contract.service, randomBytes(32).toString('hex')) : undefined
    if (!contract || !steps) return { kind: 'failure' }
    const { projectName } = contract.topologyContract.runtime
    const window = contract.topologyContract.observationWindow
    const status = await input.execute(steps.status)
    if (status.kind !== 'complete' || status.stderr.byteLength !== 0 || !receiptWithinWindow(status, window, Date.now())) return { kind: 'failure' }
    const shortId = classifyComposeStatus(status.stdout, projectName, contract.service.id)
    if (shortId.kind === 'malformed') return { kind: 'failure' }
    if (shortId.kind === 'empty' || !input.expectedContainerId.startsWith(shortId.value)) return { kind: 'stale' }
    const identity = await input.execute(steps.identity)
    if (identity.kind !== 'complete' || identity.stderr.byteLength !== 0 || !receiptWithinWindow(identity, window, Date.now())
        || Date.parse(status.receipt.finishedAt) > Date.parse(identity.receipt.startedAt)) return { kind: 'failure' }
    const observed = parseRuntimeServiceLookup(status.stdout, identity.stdout, projectName, contract.service.id)
    if (!observed) return { kind: 'failure' }
    if (observed.kind === 'missing' || observed.containerId !== input.expectedContainerId) return { kind: 'stale' }
    return inspectRuntimeService({ ...contract, containerId: observed.containerId, identityFinishedAt: identity.receipt.finishedAt }, input.execute)
}

/**
 * Restarts one service's container in place with `compose restart`, then waits for it as `up` does
 * and inspects it, so the outcome is the same healthy-or-failed evidence a start gives. A job is
 * started again as `up` starts it, since a restart followed by that start would run it twice.
 */
export async function restartRuntimeService(input: {
    readonly topology: RuntimeTopologyEvidence
    readonly service: string
    readonly execute: Execute
}): Promise<RuntimeServiceOutcome> {
    const contract = runtimeServiceContract(input.topology, input.service)
    if (contract?.service.runsOnce) return startRuntimeService(input)
    const step = contract && derivedComposeStep(
        { ...contract.topologyContract.step, timeoutMs: COMPOSE_STOP_GRACE_MS + contract.topologyContract.step.timeoutMs },
        `runtime:docker-compose:restart:${contract.service.id}`,
        'restart',
        ['--progress', 'quiet', 'restart', '--no-deps', contract.service.id],
        OUTPUT_LIMIT_BYTES,
        randomBytes(32).toString('hex'),
        MAX_OBSERVATION_WINDOW_MS,
        undefined,
        contract.topologyContract.runtime.interpolatedNames,
    )
    if (!contract || !step) return { kind: 'failure' }
    const restarted = await input.execute(step)
    if (restarted.kind !== 'complete' || restarted.stderr.byteLength !== 0) {
        return runtimeServiceFailure(contract, 'start', restarted, undefined, null)
    }
    return startRuntimeService(input)
}

/** One service of the stack as Compose reports it; `state` is `absent` when it has no container. */
export interface RuntimeServiceState {
    readonly service: string
    readonly state: string
    readonly health: string | null
    readonly status: string | null
    readonly exitCode: number | null
}

/** Lists every service of the stack with its container's state and health through `compose ps`. */
export async function observeRuntimeServiceStates(input: {
    readonly topology: RuntimeTopologyEvidence
    readonly execute: Execute
}): Promise<Readonly<{ kind: 'complete'; services: readonly RuntimeServiceState[] }> | Readonly<{ kind: 'unavailable'; reason: string }>> {
    const contract = issuedTopologyEvidence.get(input.topology)
    const step = contract && derivedComposeStep(contract.step, `runtime:docker-compose:ps:${contract.runtime.projectName}`, 'ps',
        ['ps', '--format', 'json', '--all'], OUTPUT_LIMIT_BYTES, randomBytes(32).toString('hex'),
        MAX_OBSERVATION_WINDOW_MS, undefined, contract.runtime.interpolatedNames)
    if (!contract || !step) return { kind: 'unavailable', reason: 'the stack topology is no longer current' }
    const outcome = await input.execute(step)
    if (outcome.kind !== 'complete') return { kind: 'unavailable', reason: `docker compose ps failed (${outcome.code})` }
    const reported = new Map<string, RuntimeServiceState>()
    try {
        for (const line of new TextDecoder('utf-8', { fatal: true }).decode(outcome.stdout).split('\n')) {
            if (line.trim() === '') continue
            const row = JSON.parse(line) as Record<string, unknown>
            if (row.Project !== contract.runtime.projectName || typeof row.Service !== 'string' || typeof row.State !== 'string') {
                return { kind: 'unavailable', reason: 'docker compose ps reported a container outside this stack or without a state' }
            }
            reported.set(row.Service, {
                service: row.Service, state: row.State,
                health: typeof row.Health === 'string' && row.Health !== '' ? row.Health : null,
                status: typeof row.Status === 'string' ? row.Status : null,
                exitCode: typeof row.ExitCode === 'number' ? row.ExitCode : null,
            })
        }
    } catch (error) {
        return { kind: 'unavailable', reason: unavailableReason('docker compose ps output is not JSON lines', error) }
    }
    return { kind: 'complete', services: [...contract.services.keys()].sort().map(service => reported.get(service)
        ?? { service, state: 'absent', health: null, status: null, exitCode: null }) }
}

/**
 * The foreground command that runs `argv` inside one service's container, under the stack's own
 * project, files and profiles, so the caller never names the derived project.
 */
export function planRuntimeServiceExec(input: {
    readonly topology: RuntimeTopologyEvidence
    readonly service: string
    readonly argv: readonly [string, ...string[]]
    readonly tty: boolean
}): Readonly<{ executable: ResolvedExecutable; argv: readonly string[]; cwd: string; env: Readonly<Record<string, string>> }> | undefined {
    const contract = runtimeServiceContract(input.topology, input.service)
    const step = contract && derivedComposeStep(contract.topologyContract.step, `runtime:docker-compose:exec:${contract.service.id}`, 'exec',
        ['exec', ...input.tty ? [] : ['--no-tty'], contract.service.id, ...input.argv], OUTPUT_LIMIT_BYTES,
        randomBytes(32).toString('hex'), MAX_OBSERVATION_WINDOW_MS, undefined, contract.topologyContract.runtime.interpolatedNames)
    if (!contract || !step) return undefined
    return { executable: contract.topologyContract.runtime.runtimeExecutable, argv: step.argv.slice(1), cwd: step.cwd, env: step.env }
}

/** `compose logs` for one service of the stack: its newest `tail` lines per container since `since`. */
export function planRuntimeServiceLogs(input: {
    readonly topology: RuntimeTopologyEvidence
    readonly service: string
    readonly since: string
    readonly tail: number
}): ExecutionStep | undefined {
    const contract = runtimeServiceContract(input.topology, input.service)
    const step = contract && derivedComposeStep(contract.topologyContract.step, `runtime:docker-compose:logs:${contract.service.id}`, 'logs',
        ['logs', '--no-color', '--no-log-prefix', '--timestamps', '--since', input.since, '--tail', String(input.tail), '--', contract.service.id],
        LOG_OUTPUT_LIMIT_BYTES, randomBytes(32).toString('hex'), MAX_OBSERVATION_WINDOW_MS, undefined,
        contract.topologyContract.runtime.interpolatedNames)
    // A service that logs to stderr needs the same room there.
    return step && snapshotExecutionPlan({ steps: [{ ...step, stderrLimitBytes: LOG_OUTPUT_LIMIT_BYTES }] })?.steps[0]
}

/** Whether a service is as `up` leaves it: a job finished with status 0, any other service running and healthy. */
export function runtimeServiceSettled(
    service: Readonly<{ healthcheck: boolean; runsOnce?: true }>,
    observed: Readonly<{ state: string; health: string | null; exitCode?: number | null }>,
): boolean {
    if (service.runsOnce) return observed.state === 'exited' && observed.exitCode === 0
    return observed.state === 'running' && observed.health === (service.healthcheck ? 'healthy' : null)
}

/** The observation as evidence that the service is as `up` leaves it, or undefined when it is not. */
export function admitRuntimeServiceHealth(observation: RuntimeServiceObservation): RuntimeServiceEvidence | undefined {
    const contract = issuedRuntimeServiceObservations.get(observation)
    const now = Date.now()
    if (!contract || now < Date.parse(contract.topologyContract.observationWindow.startedAt)
        || now > Date.parse(contract.topologyContract.observationWindow.expiresAt)
        || !runtimeServiceSettled(contract.service, observation)) return undefined
    const evidence = {
        stackId: observation.stackId,
        configSha256: observation.configSha256,
        batchId: observation.batchId,
        runtimeVersion: observation.runtimeVersion,
        composeVersion: observation.composeVersion,
        executableSha256: observation.executableSha256,
        projectName: observation.projectName,
        service: observation.service,
        containerId: observation.containerId,
        state: contract.service.runsOnce ? 'exited' as const : 'running' as const,
        health: !contract.service.runsOnce && observation.health === 'healthy' ? 'healthy' as const : null,
        observedAt: observation.observedAt,
        observationWindow: observation.observationWindow,
    }
    issuedRuntimeServiceEvidence.set(evidence, contract)
    return evidence
}

/** Why `admitRuntimeServiceHealth` refused an observation, in the terms Docker reported. */
export function runtimeServiceHealthShortfall(observation: RuntimeServiceObservation): string {
    const service = issuedRuntimeServiceObservations.get(observation)?.service
    if (service?.runsOnce) {
        if (runtimeServiceSettled(service, observation)) return OUTSIDE_WINDOW
        return observation.state === 'exited' ? `the job exited with status ${observation.exitCode}`
            : `Docker reported the job's container ${observation.state}, not exited`
    }
    const expected = service?.healthcheck ? 'healthy' : null
    if (observation.state === 'running' && observation.health === expected) return OUTSIDE_WINDOW
    const health = observation.health ?? (expected ? 'no health status yet' : undefined)
    return `Docker reported its container ${observation.state}${health ? `, ${health}` : ''}`
}

export function isRuntimeServiceEvidence(value: unknown): value is RuntimeServiceEvidence {
    if (value === null || typeof value !== 'object') return false
    const contract = issuedRuntimeServiceEvidence.get(value)
    const now = Date.now()
    return contract !== undefined && Date.parse(contract.topologyContract.observationWindow.startedAt) <= now
        && now <= Date.parse(contract.topologyContract.observationWindow.expiresAt)
}

export function observeRuntimeMountMaterialization(input: {
    readonly topology: RuntimeTopologyEvidence
    readonly services: readonly RuntimeServiceEvidence[]
    readonly observedAt: string
}): EnvironmentObservation {
    const captured = captureOwnValues(input, ['topology', 'services', 'observedAt'])
    const topologyValue = captured?.topology as RuntimeTopologyEvidence | undefined
    const topology = topologyValue && typeof topologyValue === 'object' ? issuedTopologyEvidence.get(topologyValue) : undefined
    const observedAt = captured?.observedAt
    if (!topology) throw new RefusalError('runtime mount evidence is not authentic')
    const fail = (reason: string): EnvironmentObservation => ({
        code: ENVIRONMENT_CODES.MOUNT_MATERIALIZATION_UNAVAILABLE,
        owner: OWNER,
        stackId: topology.stackId,
        source: topology.runtime.projectName,
        observed: { state: 'unavailable', reason, observedAt: typeof observedAt === 'string' && isCanonicalTimestamp(observedAt) ? observedAt : new Date().toISOString() },
        expectation: { kind: 'equal', value: true },
        applicability: { state: 'required', posture: 'running-stack' },
        freshness: { state: 'current' },
        remedy: 'restore the exact declared bind mounts and re-observe every runtime service',
    })
    if (!Array.isArray(captured?.services) || captured.services.length !== topology.services.size
        || typeof observedAt !== 'string' || !isCanonicalTimestamp(observedAt)) {
        return fail('runtime mount evidence is incomplete or unauthenticated')
    }
    const now = Date.now()
    if (now < Date.parse(topology.observationWindow.startedAt) || now > Date.parse(topology.observationWindow.expiresAt)
        || Date.parse(observedAt) < Date.parse(topology.observationWindow.startedAt)
        || Date.parse(observedAt) > Math.min(now, Date.parse(topology.observationWindow.expiresAt))) {
        return fail('runtime mount evidence is outside its current observation window')
    }
    const seen = new Set<string>()
    for (const evidence of captured.services as readonly RuntimeServiceEvidence[]) {
        const contract = evidence && typeof evidence === 'object' ? issuedRuntimeServiceEvidence.get(evidence) : undefined
        if (!contract || contract.topologyContract !== topology || seen.has(contract.service.id)
            || evidence.observedAt > observedAt || !isRuntimeServiceEvidence(evidence)) {
            return fail('runtime mount evidence is incomplete or unauthenticated')
        }
        seen.add(contract.service.id)
        const expected = topology.runtimeHealth.get(contract.service.id)?.bindMounts
        if (!expected || JSON.stringify(expected) !== JSON.stringify(contract.inspection.bindMounts)) {
            return {
                code: ENVIRONMENT_CODES.MOUNT_MATERIALIZATION_UNAVAILABLE,
                owner: OWNER,
                stackId: topology.stackId,
                source: `${topology.runtime.projectName}:${contract.service.id}`,
                observed: { state: 'available', value: false, observedAt },
                expectation: { kind: 'equal', value: true },
                applicability: { state: 'required', posture: 'running-stack' },
                freshness: { state: 'current' },
                remedy: 'restore the exact declared bind mounts and recreate the affected service',
            }
        }
    }
    if (seen.size !== topology.services.size) return fail('runtime mount evidence is incomplete or unauthenticated')
    return {
        code: ENVIRONMENT_CODES.MOUNT_MATERIALIZATION_UNAVAILABLE,
        owner: OWNER,
        stackId: topology.stackId,
        source: `${topology.runtime.projectName}:runtime-mounts`,
        observed: { state: 'available', value: true, observedAt },
        expectation: { kind: 'equal', value: true },
        applicability: { state: 'required', posture: 'running-stack' },
        freshness: { state: 'current' },
        remedy: 'restore the exact declared bind mounts and recreate the affected service',
    }
}

function currentRuntimeServices(
    topology: TopologyEvidenceContract,
    values: unknown,
): ReadonlyMap<string, { readonly evidence: RuntimeServiceEvidence; readonly contract: RuntimeServiceEvidenceContract }> | undefined {
    if (!Array.isArray(values) || values.length !== topology.services.size) return undefined
    const services = new Map<string, { evidence: RuntimeServiceEvidence; contract: RuntimeServiceEvidenceContract }>()
    for (const evidence of values as readonly RuntimeServiceEvidence[]) {
        const contract = evidence && typeof evidence === 'object' ? issuedRuntimeServiceEvidence.get(evidence) : undefined
        if (!contract || contract.topologyContract !== topology || services.has(contract.service.id)
            || !isRuntimeServiceEvidence(evidence)) return undefined
        services.set(contract.service.id, { evidence, contract })
    }
    return services.size === topology.services.size ? services : undefined
}

function exactRuntimePorts(
    expected: readonly RuntimePublishedPort[],
    actual: readonly RuntimePublishedPort[],
): boolean {
    const remaining = new Set(actual.map(({ hostIp, target, published }) => `${hostIp}\0${published}\0${target}`))
    for (const row of expected) {
        const identity = `${row.hostIp}\0${row.published}\0${row.target}`
        if (row.hostIp !== '0.0.0.0') {
            if (!remaining.delete(identity)) return false
            continue
        }
        if (!remaining.delete(identity)) return false
        remaining.delete(`::\0${row.published}\0${row.target}`)
    }
    return remaining.size === 0
}

const PORT_MISMATCH_GUIDANCE = 'stop the process holding a leased port (find it with `lsof -nP -iTCP:<port> -sTCP:LISTEN`), '
    + 'or restart the stack with `./node_modules/@b00dea/cockpit/bin/cockpit.mjs up --config <your cockpit.toml>` to restore a missing listener'

/**
 * Names up to eight mismatched listeners, fewer when their text would pass the observation's remedy
 * limit: four leased ports held by another program on both loopbacks, each with its owner, ran past it.
 */
export function portMismatchRemedy(mismatches: readonly string[]): string {
    const remedy = (count: number): string => {
        const rest = mismatches.length - count
        const named = count === 0 ? `${rest} leased-port listeners do not match the stack`
            : `${mismatches.slice(0, count).join('; ')}${rest > 0 ? `; and ${rest} more` : ''}`
        return `${named}: ${PORT_MISMATCH_GUIDANCE}`
    }
    let count = Math.min(8, mismatches.length)
    while (count > 0 && Buffer.byteLength(remedy(count)) > OBSERVATION_REASON_BYTE_LIMIT) count -= 1
    return remedy(count)
}

/** The listeners on unpublished leased ports that a passing port check found no cockpit session started. */
export function portListenersOutsideStack(check: {
    readonly code: string
    readonly owner: string
    readonly verdict: string
    readonly measured?: unknown
}): readonly string[] {
    if (check.owner !== OWNER || check.code !== ENVIRONMENT_CODES.PORT_FAMILY_COLLISION || check.verdict !== 'pass') return []
    const outside = (check.measured as { listenersOutsideStack?: unknown } | null | undefined)?.listenersOutsideStack
    return Array.isArray(outside) ? outside.filter((line): line is string => typeof line === 'string') : []
}

export async function observeRuntimePortFamily(input: {
    readonly topology: RuntimeTopologyEvidence
    readonly services: readonly RuntimeServiceEvidence[]
    readonly namespace: StateNamespace
    readonly listenerTimeoutMs: number
    readonly revalidate: () => Promise<readonly RuntimeServiceEvidence[]>
    // Without it, every leased port Compose does not publish must be free.
    readonly sessionListeners?: ListenerHost
}): Promise<EnvironmentObservation> {
    const keys = ['topology', 'services', 'namespace', 'listenerTimeoutMs', 'revalidate']
    const captured = captureOwnValues(input, input && typeof input === 'object' && Object.hasOwn(input, 'sessionListeners')
        ? [...keys, 'sessionListeners'] : keys)
    const topologyValue = captured?.topology as RuntimeTopologyEvidence | undefined
    const topology = topologyValue && typeof topologyValue === 'object' ? issuedTopologyEvidence.get(topologyValue) : undefined
    if (!topology) throw new RefusalError('runtime port evidence is not authentic')
    const now = new Date().toISOString()
    const unavailable = (reason: string, observedAt = now): EnvironmentObservation => ({
        code: ENVIRONMENT_CODES.PORT_FAMILY_COLLISION,
        owner: OWNER,
        stackId: topology.stackId,
        source: topology.runtime.projectName,
        observed: { state: 'unavailable', reason, observedAt },
        expectation: { kind: 'equal', value: true },
        applicability: { state: 'required', posture: 'running-stack' },
        freshness: { state: 'current' },
        remedy: 'restore the retained port lease and the exact declared runtime publication',
    })
    try {
        const services = currentRuntimeServices(topology, captured?.services)
        const namespace = captured?.namespace as StateNamespace | undefined
        const timeoutMs = captured?.listenerTimeoutMs
        const revalidate = captured?.revalidate
        const projection = topology.runtime.portLeaseProjection
        const lease = projection && namespace ? inspectPortLeaseProjection(projection, namespace) : undefined
        if (!services || !namespace || !lease || typeof revalidate !== 'function'
            || !Number.isSafeInteger(timeoutMs) || (timeoutMs as number) < 1 || (timeoutMs as number) > 30_000
            || !await revalidatePortLeaseProjection({ projection: lease, namespace })) {
            return unavailable('runtime port evidence is incomplete or unauthenticated')
        }
        const leased = new Set(Object.values(lease.lease.ports))
        const published = new Set<number>()
        const listeners: PortListenerBinding[] = []
        const listenerKeys = new Set<string>()
        for (const [serviceId, current] of services) {
            // A finished job publishes nothing: Docker releases its ports when the container exits.
            if (current.contract.service.runsOnce) continue
            const expected = topology.runtimeHealth.get(serviceId)?.publishedPorts
            if (!expected || !exactRuntimePorts(expected, current.contract.inspection.publishedPorts)) {
                return unavailable(`runtime port publication differs from the declared topology for ${serviceId}`)
            }
            const rows = current.contract.inspection.publishedPorts
            for (const row of rows) {
                if (!leased.has(row.published)) return unavailable(`runtime published port ${row.published} is outside the retained lease`)
                published.add(row.published)
                const key = `${row.hostIp}\0${row.published}`
                if (listenerKeys.has(key)) return unavailable('runtime publication contains a duplicate host address')
                listenerKeys.add(key)
                // Compose reports a `::` companion beside every 0.0.0.0 publication, but some
                // runtimes forward only IPv4 loopback, so requiring ::1 to listen failed healthy
                // stacks. The IPv4 row still proves the listener; a companion is not required.
                if (row.hostIp === '::' && rows.some((other) => other.hostIp === '0.0.0.0'
                    && other.published === row.published && other.target === row.target)) continue
                listeners.push({ hostIp: row.hostIp, port: row.published, expected: 'listening' })
            }
        }
        for (const port of leased) {
            if (published.has(port)) continue
            listeners.push({ hostIp: '127.0.0.1', port, expected: 'free' })
            listeners.push({ hostIp: '::1', port, expected: 'free' })
        }
        if (listeners.length === 0) return unavailable('retained port lease contains no observable ports')
        const observed = await observePortListeners({ bindings: listeners, timeoutMs: timeoutMs as number })
        if (observed.kind !== 'complete') return unavailable(observed.reason)
        let mismatched = observed.rows.filter((row, index) => row.listening !== (listeners[index]?.expected === 'listening'))
        // A listener on an unpublished leased port is the stack's own when the session holding the
        // stack started it. One that no such session started may be the person's own program, and the
        // stack runs without that port, so it is reported beside a passing check rather than failed.
        const hostListener = captured?.sessionListeners as ListenerHost | undefined
        if (hostListener !== undefined && !isIssuedListenerHost(hostListener)) return unavailable('session listener observation is not authentic')
        const hosted = mismatched.filter(({ listening }) => listening).map(({ port, probeHost }) => ({ port, address: probeHost }))
        const outside: string[] = []
        if (hosted.length > 0 && hostListener) {
            const holders = await readPortLeaseHolders({ projection: lease, namespace })
            if (!holders) return unavailable('retained port lease changed during listener ownership observation', observed.observedAt)
            const owners = await observeSessionListeners({ listeners: hosted, holders, host: hostListener })
            if (owners.kind === 'unavailable') return unavailable(owners.reason, observed.observedAt)
            for (const { port, address } of hosted) {
                const foreign = owners.ports.find((owner) => owner.port === port && !owner.owned)
                if (foreign) outside.push(`${address === '::1' ? '[::1]' : address}:${port} has a listener no cockpit session started (${foreign.reason})`)
            }
            mismatched = mismatched.filter(({ listening }) => !listening)
        }
        if (mismatched.length > 0) {
            const named = mismatched.map(({ probeHost, port, listening }) => listening
                ? `${probeHost === '::1' ? `[${probeHost}]` : probeHost}:${port} has a listener outside the stack`
                : `${probeHost === '::1' ? `[${probeHost}]` : probeHost}:${port} has no stack listener`)
            return {
                code: ENVIRONMENT_CODES.PORT_FAMILY_COLLISION, owner: OWNER, stackId: topology.stackId,
                source: `${topology.runtime.projectName}:runtime-ports`,
                observed: { state: 'available', value: false, observedAt: observed.observedAt },
                expectation: { kind: 'equal', value: true }, applicability: { state: 'required', posture: 'running-stack' },
                freshness: { state: 'current' },
                remedy: portMismatchRemedy(named),
            }
        }
        if (!await revalidatePortLeaseProjection({ projection: lease, namespace })) {
            return unavailable('retained port lease changed during listener observation', observed.observedAt)
        }
        const afterValues = await revalidate()
        const after = currentRuntimeServices(topology, afterValues)
        if (!after || after.size !== services.size) return unavailable('runtime service identity changed during listener observation', observed.observedAt)
        for (const [serviceId, before] of services) {
            const current = after.get(serviceId)
            if (!current || current.evidence === before.evidence || current.evidence.containerId !== before.evidence.containerId
                || Date.parse(current.evidence.observedAt) < Date.parse(observed.observedAt)
                || JSON.stringify(current.contract.inspection.bindMounts) !== JSON.stringify(before.contract.inspection.bindMounts)
                || JSON.stringify(current.contract.inspection.publishedPorts) !== JSON.stringify(before.contract.inspection.publishedPorts)) {
                return unavailable('runtime service identity changed during listener observation', observed.observedAt)
            }
        }
        if (!await revalidatePortLeaseProjection({ projection: lease, namespace })) {
            return unavailable('retained port lease changed during service revalidation', observed.observedAt)
        }
        const value = outside.length > 0 ? { listenersOutsideStack: outside } : true
        return {
            code: ENVIRONMENT_CODES.PORT_FAMILY_COLLISION, owner: OWNER, stackId: topology.stackId,
            source: `${topology.runtime.projectName}:runtime-ports`, observed: { state: 'available', value, observedAt: observed.observedAt },
            expectation: { kind: 'equal', value }, applicability: { state: 'required', posture: 'running-stack' },
            freshness: { state: 'current' }, remedy: 'restore the retained port lease and the exact declared runtime publication',
        }
    } catch (error) {
        return unavailable(unavailableReason('runtime port observation failed closed', error))
    }
}

export function observeRuntimeServiceColdStart(input: {
    readonly services: readonly RuntimeServiceEvidence[]
    /** When these services were first started, where that was before the first of them was confirmed. */
    readonly since?: string
}): EnvironmentObservation {
    try {
        const captured = captureOwnValues(input, 'since' in input ? ['services', 'since'] : ['services'])
        const services = captured?.services
        const since = captured?.since
        if (since !== undefined && (typeof since !== 'string' || !isCanonicalTimestamp(since))) throw new RefusalError('runtime cold-start evidence is not authentic')
        if (!Array.isArray(services) || services.length < 1 || services.length > MAX_TOPOLOGY_SERVICES) {
            throw new RefusalError('runtime cold-start evidence is not authentic')
        }
        let topology: TopologyEvidenceContract | undefined
        let startedAt = Number.POSITIVE_INFINITY
        let finishedAt = Number.NEGATIVE_INFINITY
        let source = ''
        const observedServices = new Set<string>()
        for (const evidence of services) {
            const contract = evidence !== null && typeof evidence === 'object'
                ? issuedRuntimeServiceEvidence.get(evidence)
                : undefined
            if (!contract || topology && contract.topologyContract !== topology
                || observedServices.has(evidence.service)
                || !isRuntimeServiceEvidence(evidence)
                || !isCanonicalTimestamp(contract.startStartedAt)
                || !isCanonicalTimestamp(evidence.observedAt)) {
                throw new RefusalError('runtime cold-start evidence is not authentic')
            }
            topology ??= contract.topologyContract
            observedServices.add(evidence.service)
            const serviceStart = Date.parse(contract.startStartedAt)
            const serviceFinish = Date.parse(evidence.observedAt)
            if (serviceStart > serviceFinish) throw new RefusalError('runtime cold-start evidence is not authentic')
            if (serviceStart < startedAt) {
                startedAt = serviceStart
                source = evidence.service
            }
            finishedAt = Math.max(finishedAt, serviceFinish)
        }
        if (!topology) throw new RefusalError('runtime cold-start evidence is not authentic')
        if (since !== undefined) startedAt = Math.min(startedAt, Date.parse(since))
        const duration = finishedAt - startedAt
        const observedAt = new Date(finishedAt).toISOString()
        return {
            code: ENVIRONMENT_CODES.MACHINE_COLD_START_EXCEEDED,
            owner: OWNER,
            stackId: topology.stackId,
            source,
            observed: Number.isSafeInteger(duration) && duration >= 0
                ? { state: 'available', value: duration, observedAt }
                : { state: 'failed', reason: 'runtime receipt timestamps are incoherent', observedAt },
            expectation: { kind: 'maximum', value: topology.runtime.coldStartLimitMillis },
            applicability: { state: 'required', posture: 'environment' },
            freshness: { state: 'current' },
            remedy: 'restore the declared cold-start budget',
        }
    } catch (error) {
        if (error instanceof RefusalError && error.message === 'runtime cold-start evidence is not authentic') throw error
        throw new RefusalError('runtime cold-start evidence is not authentic')
    }
}

export interface RuntimeServiceFailureLogContext {
    readonly stage: 'start' | 'status' | 'identity' | 'wait' | 'inspect'
    readonly stackId: StackId
    readonly configSha256: string
    readonly batchId: string
    readonly runtimeVersion: string
    readonly composeVersion: string
    readonly executableSha256: string
    readonly projectName: string
    readonly service: string
    readonly containerId: string | null
    readonly observedAt: string
    readonly observationWindow: RuntimeObservationWindow
    readonly executable: ResolvedExecutable
    readonly cwd: string
    readonly env: Readonly<Record<string, string>>
    readonly composeArgvPrefix: readonly string[]
    readonly paths: ExecutionStep['paths']
    readonly consumedFiles: ExecutionStep['consumedFiles']
    readonly filesystemChecks: ExecutionStep['filesystemChecks']
}

function runtimeServiceFailureContext(
    contract: RuntimeServicePlanContract,
    stage: RuntimeServiceFailureLogContext['stage'],
    observedAt: string,
    containerId: string | null,
): RuntimeServiceFailureLogContext | undefined {
    const topology = contract.topologyContract
    const step = snapshotExecutionPlan({ steps: [topology.step] })?.steps[0]
    const configIndex = step?.argv.lastIndexOf('config') ?? -1
    const suffix = step?.argv.slice(configIndex)
    if (!step || configIndex < 2 || step.argv[1] !== 'compose'
        || !(suffix?.length === 4 && suffix[1] === '--format' && suffix[2] === 'json'
            && suffix[3] === '--no-env-resolution')) return undefined
    return {
        stage,
        stackId: topology.stackId,
        configSha256: topology.configSha256,
        batchId: topology.batchId,
        runtimeVersion: topology.runtime.runtimeVersion,
        composeVersion: topology.runtime.composeVersion,
        executableSha256: topology.runtime.runtimeExecutable.sha256,
        projectName: topology.runtime.projectName,
        service: contract.service.id,
        containerId,
        observedAt,
        observationWindow: topology.observationWindow,
        executable: { ...topology.runtime.runtimeExecutable },
        cwd: topology.runtime.cwd,
        env: runtimeComposeEnvironment(topology.runtime.env, topology.runtime.interpolatedNames),
        composeArgvPrefix: step.argv.slice(1, configIndex),
        paths: step.paths,
        consumedFiles: step.consumedFiles,
        filesystemChecks: step.filesystemChecks,
    }
}

function failedBoundaryObservedAt(
    outcome: ExecuteProbeOutcome,
    window: RuntimeObservationWindow,
    previousFinishedAt?: string,
): string | undefined {
    const now = Date.now()
    const windowStart = Date.parse(window.startedAt)
    const windowEnd = Date.parse(window.expiresAt)
    if (now < windowStart || now > windowEnd) return undefined
    if (!outcome.receipt) return outcome.kind === 'refusal' && !outcome.execution.started && outcome.execution.signal === null
        && (!previousFinishedAt || Date.parse(previousFinishedAt) <= now)
        ? new Date(now).toISOString()
        : undefined
    const startedAt = outcome.receipt.startedAt
    const finishedAt = outcome.receipt.finishedAt
    if (!isCanonicalTimestamp(startedAt) || !isCanonicalTimestamp(finishedAt)
        || Date.parse(startedAt) < windowStart || Date.parse(startedAt) > Date.parse(finishedAt)
        || Date.parse(finishedAt) > now || Date.parse(finishedAt) > windowEnd
        || previousFinishedAt && Date.parse(previousFinishedAt) > Date.parse(startedAt)) return undefined
    return finishedAt
}

export function consumeRuntimeServiceFailureForLogs(evidence: RuntimeServiceFailureEvidence): RuntimeServiceFailureLogContext | undefined {
    if (!evidence || typeof evidence !== 'object') return undefined
    const context = issuedRuntimeServiceFailures.get(evidence)
    if (!context) return undefined
    issuedRuntimeServiceFailures.delete(evidence)
    return context
}

interface RuntimeServiceFailureContext {
    readonly observation: RuntimeServiceObservation
    readonly executable: ResolvedExecutable
    readonly cwd: string
    readonly env: Readonly<Record<string, string>>
}

export function consumeRuntimeServiceObservationForFailureLogs(value: RuntimeServiceObservation): RuntimeServiceFailureContext | undefined {
    try {
        const contract = value !== null && typeof value === 'object' ? issuedRuntimeServiceObservations.get(value) : undefined
        const now = Date.now()
        if (!contract || consumedRuntimeServiceFailureObservations.has(value)
            || now < Date.parse(contract.topologyContract.observationWindow.startedAt)
            || now > Date.parse(contract.topologyContract.observationWindow.expiresAt)) return undefined
        const env = runtimeCommandEnvironment(
            contract.topologyContract.runtime.env,
            contract.topologyContract.runtime.interpolatedNames,
        )
        const context = {
            observation: value,
            executable: { ...contract.topologyContract.runtime.runtimeExecutable },
            cwd: contract.topologyContract.runtime.cwd,
            env,
        }
        consumedRuntimeServiceFailureObservations.add(value)
        return context
    } catch {
        // A throwing accessor or proxy trap makes the failure observation unusable, which the caller refuses.
        return undefined
    }
}

export type RuntimeStopOutcome =
    | { readonly kind: 'stopped' }
    | { readonly kind: 'refusal'; readonly reason: string }

/** The container IDs `compose ps --format json` printed, one object a line, or undefined for output that holds anything else. */
function runningContainerIds(stdout: Uint8Array): readonly string[] | undefined {
    try {
        const ids = new TextDecoder('utf-8', { fatal: true }).decode(stdout).split('\n').filter(Boolean).map((line) => (JSON.parse(line) as { ID?: unknown }).ID)
        return ids.every((id): id is string => typeof id === 'string' && /^[a-f0-9]{12,64}$/.test(id)) ? ids : undefined
    } catch {
        // Output that is not one JSON object a line names no container to stop, which the caller refuses.
        return undefined
    }
}

/**
 * `compose stop`, then a fresh `ps` that must find nothing running. Compose stops only the services its files declare,
 * so a container of this project whose service has left them is stopped by its ID. Stopping a stopped stack is a
 * no-op, so a teardown that was interrupted simply stops it again.
 */
export async function stopRuntime(input: {
    readonly topology: RuntimeTopologyEvidence
    readonly execute: (step: ExecutionStep) => Promise<ExecuteProbeOutcome>
}): Promise<RuntimeStopOutcome> {
    const topology = issuedTopologyEvidence.get(input.topology)
    if (!topology) return { kind: 'refusal', reason: 'the stack topology is no longer current' }
    const issuanceId = randomBytes(32).toString('hex')
    const step = derivedComposeStep(
        { ...topology.step, timeoutMs: topology.step.timeoutMs + COMPOSE_STOP_GRACE_MS * dependencyLevels(topology.services) },
        `runtime:docker-compose:stop:${topology.runtime.projectName}`,
        'stop',
        ['--progress', 'quiet', 'stop'],
        OUTPUT_LIMIT_BYTES,
        issuanceId,
        undefined,
        undefined,
        topology.runtime.interpolatedNames,
    )
    if (!step) return { kind: 'refusal', reason: 'the compose stop step could not be built' }
    const stopped = await input.execute(step)
    if (stopped.kind !== 'complete') return { kind: 'refusal', reason: `docker compose stop failed (${stopped.code})` }
    const observationStep = derivedComposeStep(
        topology.step,
        `runtime:docker-compose:stopped:${topology.runtime.projectName}`,
        'ps-stopped',
        ['ps', '--format', 'json', '--status', 'running'],
        OUTPUT_LIMIT_BYTES,
        issuanceId,
        MAX_OBSERVATION_WINDOW_MS,
        undefined,
        topology.runtime.interpolatedNames,
    )
    if (!observationStep) return { kind: 'refusal', reason: 'the compose ps step could not be built' }
    const observed = await input.execute(observationStep)
    if (observed.kind !== 'complete') return { kind: 'refusal', reason: `docker compose ps failed (${observed.code})` }
    if (observed.stdout.byteLength === 0) return { kind: 'stopped' }
    const stillRunning = { kind: 'refusal', reason: 'docker compose ps still lists running services after the stop' } as const
    const leftovers = runningContainerIds(observed.stdout)
    const leftoverStep = leftovers?.length ? snapshotExecutionPlan({ steps: [{ ...observationStep, id: `runtime:docker:stop-leftovers:${topology.runtime.projectName}`,
        argv: [observationStep.argv[0], 'stop', ...leftovers], consumedFiles: [], timeoutMs: topology.step.timeoutMs + COMPOSE_STOP_GRACE_MS }] })?.steps[0] : undefined
    if (!leftoverStep) return stillRunning
    const leftoverStopped = await input.execute(leftoverStep)
    if (leftoverStopped.kind !== 'complete') return { kind: 'refusal', reason: `docker stop failed for containers whose service left the Compose files (${leftoverStopped.code})` }
    const checked = await input.execute(observationStep)
    if (checked.kind !== 'complete') return { kind: 'refusal', reason: `docker compose ps failed (${checked.code})` }
    return checked.stdout.byteLength === 0 ? { kind: 'stopped' } : stillRunning
}
