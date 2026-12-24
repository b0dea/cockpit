import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { parse, TomlError } from 'smol-toml'
import { z } from 'zod'
import {
    RefusalError,
    ENVIRONMENT_CODES,
    type ConfigSourceSnapshot,
    type EnvironmentCommandOutcome,
    type EnvironmentDiagnostic,
    type RefusalCode,
    type SourceProvenance,
    snapshotJson,
} from '../environment/contract.js'
import { browserDataQualifies, CockpitConfig, EVALUATOR_COMMANDS, isRetiredGradeMode, runtimeDeclarationSha256, type EvaluatorTool, type WorkGrading } from '../schema.js'

/** An explicit request_preapproval wins; otherwise preapproval follows the declared data posture. */
export const browserPreapprovalRequested = (browser: Readonly<{ request_preapproval?: boolean | undefined; data: Parameters<typeof browserDataQualifies>[0] }>): boolean =>
    browser.request_preapproval ?? browserDataQualifies(browser.data)
import { formatShellCommand } from '../fix-catalogue.js'
import { readBoundedFile, type BoundedRead } from '../bounded-read.js'
import { OVERLAY_SOURCE_ROOT } from '../surfaces/contract.js'

export const STRUCTURED_INPUT_BYTE_LIMIT = 1_048_576

type BoundedInputRead = BoundedRead

export async function readBoundedInput(path: string): Promise<BoundedInputRead> {
    return readBoundedFile(path, STRUCTURED_INPUT_BYTE_LIMIT)
}

declare const loadedConfigProjectionBrand: unique symbol
export type LoadedConfigProjection = LoadedCockpitConfig

export interface ConsumedLoadedConfig {
    readonly config: CockpitConfig
    readonly source: SourceProvenance
    /** Identifies the stack this configuration runs; `source.sha256` identifies the file that was read. */
    readonly runtimeSha256: string
    readonly guardHostsStated: boolean
    readonly gradingStated: boolean
}

export interface LoadedCockpitConfig {
    readonly config: CockpitConfig
    readonly source: SourceProvenance
    /** Identifies the stack this configuration runs; `source.sha256` identifies the file that was read. */
    readonly runtimeSha256: string
    /**
     * Both guard host keys are written in the file. The schema defaults an absent key to the same
     * empty list, so only the parsed source can tell "none exists" from "never answered".
     */
    readonly guardHostsStated: boolean
    /** [work] grading is written in the file, rather than left to its default. */
    readonly gradingStated: boolean
    readonly [loadedConfigProjectionBrand]: never
}

const issuedConfigProjections = new WeakMap<object, ConsumedLoadedConfig>()

export interface MachineFloorConfigProjection { readonly kind: 'machine-floor-config-projection' }
interface ConsumedMachineFloorConfig {
    readonly cockpitName: string
    readonly source: SourceProvenance
    readonly runtimeSha256: string
    readonly floor: Readonly<{ runtimeMemoryMb: number; runtimeCpus: number; freeDiskMb: number }>
}
const issuedMachineFloorConfigProjections = new WeakMap<object, ConsumedMachineFloorConfig>()

interface WorkEnvironmentConfigProjection { readonly kind: 'work-environment-config-projection' }
export interface ConsumedWorkEnvironmentConfig {
    readonly cockpitName: string
    readonly cockpitRoot: string
    readonly siblingsRoot: string
    readonly source: SourceProvenance
    readonly siblings: readonly Readonly<{ slug: string; dir: string; environmentFiles: readonly Readonly<{ template: string; instance: string }>[] }>[]
    readonly grading: WorkGrading
    readonly evaluators: readonly EvaluatorTool[]
    readonly generatedHostPaths: readonly string[]
    readonly browser?: ReturnType<typeof projectBrowserConfig>
    readonly testing?: ReturnType<typeof projectTestingConfig>
    readonly docs?: Readonly<{ decisions?: string }>
}
const issuedWorkEnvironmentConfigProjections = new WeakMap<object, ConsumedWorkEnvironmentConfig>()

function projectBrowserConfig(declaredBrowser: NonNullable<CockpitConfig['browser']>) {
    return {
        engine: declaredBrowser.engine,
        networkExposure: declaredBrowser.network_exposure,
        ...(declaredBrowser.network_exposure_reason === undefined ? {} : { networkExposureReason: declaredBrowser.network_exposure_reason }),
        harnesses: declaredBrowser.harnesses.map((row) => ({ ...row })),
        images: { mcp: { reference: declaredBrowser.images.mcp.reference, driverVersion: declaredBrowser.images.mcp.driver_version } },
        project: { lockfile: declaredBrowser.project.lockfile, sha256: declaredBrowser.project.sha256, driverVersion: declaredBrowser.project.driver_version,
            ...(declaredBrowser.project.manifest === undefined ? {} : { manifest: declaredBrowser.project.manifest, manifestSha256: declaredBrowser.project.manifest_sha256! }) },
        ...(declaredBrowser.endpoint === undefined ? {} : { endpoint: declaredBrowser.endpoint }),
        maxClients: declaredBrowser.max_clients,
        proxy: {
            ...(declaredBrowser.proxy.host_variable === undefined ? {} : { hostVariable: declaredBrowser.proxy.host_variable }),
            serverPort: declaredBrowser.proxy.server_port,
            proxyPort: declaredBrowser.proxy.proxy_port,
            allowedHosts: [...declaredBrowser.proxy.allowed_hosts],
            bind: declaredBrowser.proxy.bind,
        },
        resolver: declaredBrowser.resolver.map((row) => ({ ...row })),
        authentication: {
            policy: declaredBrowser.authentication.policy,
            states: declaredBrowser.authentication.states.map((row) => ({ ...row })),
        },
        data: {
            mode: declaredBrowser.data.mode,
            isolated: declaredBrowser.data.isolated,
            reachesProduction: declaredBrowser.data.reaches_production,
        },
        requestPreapproval: browserPreapprovalRequested(declaredBrowser),
        artifacts: { ...declaredBrowser.artifacts },
    }
}

function projectTestingConfig(declaredTesting: NonNullable<CockpitConfig['testing']>) {
    return {
        declarations: {
            stages: declaredTesting.stages.map((stage) => ({
                id: stage.id,
                command: [...stage.command] as [string, ...string[]],
                requiresStack: stage.requires_stack,
                timeoutSeconds: stage.timeout_seconds,
                ...(stage.select === undefined ? {} : { select: Object.fromEntries(Object.entries(stage.select)
                    .map(([kind, argv]) => [kind, [...argv]])) }),
            })),
            gates: declaredTesting.gates.map((gate) => ({
                id: gate.id,
                tier: gate.tier,
                stages: [...gate.stages],
                changes: gate.changes,
            })),
        },
        ...(declaredTesting.test_files === undefined ? {} : { testFiles: [...declaredTesting.test_files] }),
    }
}

export function projectWorkEnvironmentConfig(
    configuration: LoadedConfigProjection,
): WorkEnvironmentConfigProjection | undefined {
    const loaded = configuration && typeof configuration === 'object' ? issuedConfigProjections.get(configuration) : undefined
    if (!loaded) return undefined
    const declaredBrowser = loaded.config.browser
    const browser = declaredBrowser === undefined ? undefined : projectBrowserConfig(declaredBrowser)
    if (browser && (new Set(Object.values(browser.artifacts)).size !== loaded.config.environment.generated_host_paths.length
        || loaded.config.environment.generated_host_paths.some((path) => !Object.values(browser.artifacts).includes(path)))) return undefined
    const testing = loaded.config.testing === undefined ? undefined : projectTestingConfig(loaded.config.testing)
    const result = { kind: 'work-environment-config-projection' as const }
    issuedWorkEnvironmentConfigProjections.set(result, Object.freeze({
        cockpitName: loaded.config.cockpit.name,
        cockpitRoot: dirname(loaded.source.path),
        siblingsRoot: loaded.config.cockpit.siblings_root,
        source: Object.freeze({ ...loaded.source }),
        siblings: Object.freeze(loaded.config.sibling.map(({ slug, dir, environment_files }) => ({ slug, dir,
            environmentFiles: (environment_files ?? []).map(row => ({ template: row.template, instance: row.instance })),
        }))),
        grading: loaded.config.work.grading,
        evaluators: Object.freeze([...evaluatorTools(loaded.config)]),
        generatedHostPaths: Object.freeze([...loaded.config.environment.generated_host_paths]),
        ...(browser === undefined ? {} : { browser }),
        ...(testing === undefined ? {} : { testing }),
        ...(loaded.config.docs === undefined ? {} : { docs: Object.freeze(
            loaded.config.docs.decisions === undefined ? {} : { decisions: loaded.config.docs.decisions }) }),
    }))
    return result
}

export function consumeWorkEnvironmentConfigProjection(
    projection: WorkEnvironmentConfigProjection,
): ConsumedWorkEnvironmentConfig | undefined {
    if (!projection || typeof projection !== 'object') return undefined
    const loaded = issuedWorkEnvironmentConfigProjections.get(projection)
    issuedWorkEnvironmentConfigProjections.delete(projection)
    return loaded
}

export function projectMachineFloorConfig(projection: LoadedConfigProjection): MachineFloorConfigProjection | undefined {
    const loaded = projection && typeof projection === 'object' ? issuedConfigProjections.get(projection) : undefined
    const machine = loaded?.config.environment.machine
    if (!loaded || !machine) return undefined
    const result = { kind: 'machine-floor-config-projection' as const }
    issuedMachineFloorConfigProjections.set(result, Object.freeze({
        cockpitName: loaded.config.cockpit.name,
        source: Object.freeze({ ...loaded.source }),
        runtimeSha256: loaded.runtimeSha256,
        floor: Object.freeze({
            runtimeMemoryMb: machine.runtime_memory_mb,
            runtimeCpus: machine.runtime_cpus,
            freeDiskMb: machine.free_disk_mb,
        }),
    }))
    return result
}

export function consumeMachineFloorConfigProjection(
    projection: MachineFloorConfigProjection,
): ConsumedMachineFloorConfig | undefined {
    if (!projection || typeof projection !== 'object') return undefined
    const loaded = issuedMachineFloorConfigProjections.get(projection)
    issuedMachineFloorConfigProjections.delete(projection)
    return loaded
}

export function consumeLoadedConfigProjection(projection: LoadedConfigProjection): ConsumedLoadedConfig | undefined {
    try {
        if (projection === null || typeof projection !== 'object') return undefined
        const loaded = issuedConfigProjections.get(projection)
        issuedConfigProjections.delete(projection)
        return loaded
    } catch { // A throwing accessor or proxy trap makes the projection malformed; the caller refuses it.
        return undefined
    }
}

type ConfigSourceRead =
    | { kind: 'available'; source: SourceProvenance; bytes: Buffer }
    | { kind: 'unavailable'; source: Extract<ConfigSourceSnapshot, { state: 'unavailable' }>; tooLarge?: boolean }

async function readConfigSource(inputPath: string): Promise<ConfigSourceRead> {
    const requestedPath = resolve(inputPath)
    let path: string
    try {
        path = await realpath(requestedPath)
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        return {
            kind: 'unavailable',
            source: {
                state: 'unavailable',
                path: requestedPath,
                code: code === 'ENOENT' ? ENVIRONMENT_CODES.CONFIG_NOT_FOUND : ENVIRONMENT_CODES.CONFIG_UNREADABLE,
            },
        }
    }
    try {
        const read = await readBoundedInput(path)
        if (read.kind === 'too-large') return {
            kind: 'unavailable', tooLarge: true,
            source: { state: 'unavailable', path, code: ENVIRONMENT_CODES.CONFIG_UNREADABLE },
        }
        const bytes = read.bytes
        return {
            kind: 'available',
            bytes,
            source: {
                path,
                byteLength: bytes.length,
                sha256: createHash('sha256').update(bytes).digest('hex'),
            },
        }
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        return {
            kind: 'unavailable',
            source: {
                state: 'unavailable',
                path,
                code: code === 'ENOENT' ? ENVIRONMENT_CODES.CONFIG_NOT_FOUND : ENVIRONMENT_CODES.CONFIG_UNREADABLE,
            },
        }
    }
}

export async function observeConfigSource(inputPath: string): Promise<ConfigSourceSnapshot> {
    const observed = await readConfigSource(inputPath)
    return observed.kind === 'available'
        ? { state: 'available', ...observed.source }
        : observed.source
}

// smol-toml's message embeds a source excerpt; keep only the reason and position so file content is not echoed.
function tomlErrorSummary(error: unknown): string {
    if (!(error instanceof Error)) return 'unknown parse failure'
    const reason = error.message.split('\n', 1)[0]!
    const { line, column } = error as Error & { line?: unknown; column?: unknown }
    return typeof line === 'number' && typeof column === 'number' ? `${reason} (line ${line}, column ${column})` : reason
}

const SCHEMA_ISSUES_SHOWN = 3

// Keys a release removed, by where they sit, with what replaced them; `*` stands for any one row of a list. Reading
// cockpit.toml, or the record of it a guard was generated from, drops them, so an upgrade works with the file as the older
// release needed it. Both are read alike, so dropping one never shows as a change to what agents may do.
const REMOVED_KEYS: Readonly<Record<string, string>> = {
    autonomy: 'an agent may do everything except apply a change that widens what agents may do, which a person approves with `cd <the cockpit root> && npx --no cockpit approve` in a terminal outside the agent; declare [environment] seed to let an agent reset',
    'work.attempt_cap': 'every order may be graded unmet 8 times before it only closes',
    'work.wip_cap': 'at most 3 accepted orders may be open at once',
    'work.verification_timeout_seconds': 'a criterion\'s check command may run for 30 minutes; for another limit, have the criterion check a [testing] gate, whose stages set timeout_seconds',
    'work.evaluator_timeout_seconds': 'one grading run may take 15 minutes',
    'work.evaluators': 'the tools [surfaces] tools lists grade, one other than the tool doing the work first; --evaluator <tool> names one for a run',
    'work.gates': 'work-order steps are the agent\'s, except the few fixed ones that would let it lower the bar its own work is held to',
    unconfirmed: 'a person reviews the answers init wrote in the cockpit.toml diff',
    'environment.posture_requirements': 'addressing and authentication say how the product is reached and signed in to',
    'ports.count': '27 stacks can always run side by side',
    'environment.entrypoint_derivatives': 'every leased [ports.bases] port already has its local URL as COCKPIT_ENTRYPOINT_<NAME>',
    'environment.install_policies.*.build': 'cockpit never ran it, and the guard allows the command without it',
    'environment.install_policies.*.test': 'cockpit never ran it, and the guard allows the command without it; [testing] stages declare what test-run runs',
    'guards.rules.cockpit-install': 'only a person installs a cockpit release, at approve',
    'sibling.*.instruction_pointer': 'sync copies a sibling guide into the root AGENTS.md, and setup --write-instruction-files makes the sibling\'s own guide load in every tool',
    'testing.stages.*.select.spec': 'select by file or test',
    'testing.stages.*.select.route': 'select by file or test',
    'docs.decisions_index': 'a link checker covers the index, and the agent that records a decision links it there',
    'guards.cases': 'guard prove, the only command that read it, was removed; check still reports a changed guard file',
    'sibling.*.host_reason': 'nothing read it; a comment beside the row says why the sibling stays out of the stack',
    'sibling.*.derives.mcp_sources.*.provenance': 'nothing read it; a comment beside the row says where it came from',
    'guards.allow': 'a command runs unless a rule of the guard refuses it, and a person moves a whole rule under [guards.rules], such as git-clean = "allow"',
    'guards.approve': 'have the agent tool ask with its own permission rules, or refuse the command with [[guards.deny]]',
    'guards.external_reads': 'the agent tool\'s own permissions decide every read outside the cockpit',
    'guards.read_paths': 'the agent tool\'s own permissions decide every read outside the cockpit, listed or not',
    'guards.related_checkouts': 'the agent tool\'s own permissions decide reads and Git in another checkout, and a write there stays refused unless write_paths lists it or outside-write is "allow" under [guards.rules]',
    'surfaces.overlays.*.sources.*.bytes': `sync reads the text from ${OVERLAY_SOURCE_ROOT}/<path> beside cockpit.toml, so save it there first`,
    'surfaces.overlays.*.source': 'the overlay is named by its source files',
}

/** Whether `path` lies where `pattern` says, `*` standing for any one segment. */
const matches = (pattern: string, path: readonly string[]) => {
    const parts = pattern.split('.')
    return parts.length === path.length && parts.every((part, index) => part === '*' || part === path[index])
}

const removedKeyLine = (pattern: string) =>
    `${pattern.replaceAll('.*', '[]')} was removed; delete it${pattern.includes('*') ? ' from every row' : ''}: ${REMOVED_KEYS[pattern]}`

/**
 * Deletes every removed key from `parsed`, in place, and returns where each sat, once however many rows held it. A table left
 * empty goes too, as a person deleting the key would delete it, so the file and its record still read alike.
 */
function dropRemovedKeys(parsed: unknown): readonly string[] {
    const drop = (node: unknown, [segment, ...rest]: readonly string[]): boolean => {
        if (node === null || typeof node !== 'object' || segment === undefined) return false
        const record = node as Record<string, unknown>
        if (rest.length === 0) return Object.hasOwn(record, segment) && delete record[segment]
        return (segment === '*' ? Object.keys(record) : [segment]).filter(name => {
            const child = record[name]
            if (!drop(child, rest)) return false
            if (!Array.isArray(record) && Object.keys(child as object).length === 0) delete record[name]
            return true
        }).length > 0
    }
    return Object.keys(REMOVED_KEYS).filter(pattern => drop(parsed, pattern.split('.')))
}

export function schemaIssueSummary(
    issues: readonly { path: readonly PropertyKey[]; message: string; code?: string; keys?: readonly string[] }[],
    limit = SCHEMA_ISSUES_SHOWN,
): string {
    // A key the schema used to have is named with what replaced it, once however many rows hold it, and all of them
    // before any other issue: cut off by the limit, each one deleted only uncovered the next.
    const removed = new Set<string>()
    const others = issues.filter(issue => {
        if (issue.code !== 'unrecognized_keys' || !issue.keys) return true
        const patterns = issue.keys.map(key => Object.keys(REMOVED_KEYS).find(pattern => matches(pattern, [...issue.path.map(String), key])))
        for (const pattern of patterns) if (pattern !== undefined) removed.add(pattern)
        return patterns.includes(undefined)
    })
    const shown = [...[...removed].map(removedKeyLine),
        ...others.slice(0, limit).map(issue => `${issue.path.length === 0 ? '(root)' : issue.path.map(String).join('.')}: ${issue.message}`)]
    const more = others.length - limit
    return `${shown.join('; ')}${more > 0 ? `; and ${more} more` : ''}`
}

function refusal(code: RefusalCode, message: string, target: string, fix?: string): EnvironmentCommandOutcome<LoadedCockpitConfig> {
    const diagnostic: EnvironmentDiagnostic = { severity: 'error', code, message, target, ...(fix ? { fix } : {}) }
    return { kind: 'refusal', status: 2, diagnostics: [diagnostic], result: null }
}

// A `.cockpit/` directory beside the missing file means it was deleted from a cockpit checkout
// rather than mistyped, and every cockpit command and guarded agent call is stranded until it
// comes back; the committed copy is the fastest way back.
// sync records the configuration it read in the ownership manifest, and only that file is known to
// be committed. A mistyped --config beside it was never tracked, so restoring it from git fails.
// The manifest only chooses which remedy to print: one that cannot be read gives the plain refusal,
// and sync and check report the manifest itself.
async function syncedConfigName(directory: string): Promise<string | undefined> {
    let manifest: unknown
    try {
        const read = await readBoundedInput(join(directory, '.cockpit', 'generated-environment-ownership.json'))
        if (read.kind !== 'complete') return undefined
        manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(read.bytes))
    } catch (error) {
        // Absent, unreadable, changing under a concurrent sync, or not JSON: no remedy can be chosen.
        if (error instanceof Error) return undefined
        throw error
    }
    const record = manifest as { format?: unknown; source?: { path?: unknown } } | null
    const name = record?.format === 'cockpit-generated-ownership/v3' ? record.source?.path : undefined
    return typeof name === 'string' && name !== '' && basename(name) === name ? name : undefined
}

/** Where sync keeps the configuration the guards were generated from, below the cockpit root. */
export const RECORDED_CONFIG_PATH = '.cockpit/local/guard-config'

/**
 * Reads each value a release removed from a guard record as the nearest one left, in place. Nobody edits the record, and it
 * grants no more read this way; cockpit.toml is refused instead, because there a person picks the value that takes its place.
 */
function replaceRemovedRecordValues(parsed: unknown): void {
    const { sibling, surfaces, work } = parsed as { sibling?: unknown; surfaces?: { tools?: unknown }; work?: { grading?: unknown } }
    // Neither tool ever had a guard, so a record without them guards the same tools.
    if (Array.isArray(surfaces?.tools)) surfaces.tools = surfaces.tools.filter(tool => tool !== 'cursor' && tool !== 'grokcli')
    // Without its removed grading mode the record reads as the default, which is the strictest one.
    if (isRetiredGradeMode(work?.grading)) delete work!.grading
    // The mount value "host" behaved as "none" does.
    for (const row of Array.isArray(sibling) ? sibling : []) if (row?.mount === 'host') row.mount = 'none'
}

/** Parses cockpit.toml text against the schema without the keys a release removed; text that is not TOML throws a `TomlError`. */
export function parseCockpitConfigText(text: string, recorded = false) {
    const parsed: unknown = parse(text)
    dropRemovedKeys(parsed)
    if (recorded) replaceRemovedRecordValues(parsed)
    return CockpitConfig.safeParse(parsed)
}

function parseConfigBytes(bytes: Uint8Array, recorded: boolean): CockpitConfig | undefined {
    try { return parseCockpitConfigText(new TextDecoder('utf-8', { fatal: true }).decode(bytes), recorded).data }
    catch (error) {
        // Invalid UTF-8 or TOML is the answer; anything else is a fault to surface.
        if (error instanceof TypeError || error instanceof TomlError) return undefined
        throw error
    }
}

/** The configuration `bytes` declare without the keys a release removed, or undefined when they are not UTF-8 TOML the schema accepts. */
export function parseCockpitConfigBytes(bytes: Uint8Array): CockpitConfig | undefined {
    return parseConfigBytes(bytes, false)
}

/** The configuration a guard record holds, read as {@link parseCockpitConfigBytes} reads cockpit.toml but for the values a release removed. */
export function parseRecordedCockpitConfigBytes(bytes: Uint8Array): CockpitConfig | undefined {
    return parseConfigBytes(bytes, true)
}

const RecordedOverlayText = z.object({ surfaces: z.object({ overlays: z.array(
    z.object({ sources: z.array(z.object({ path: z.string(), bytes: z.string() })) })) }) })

/**
 * The overlay text in a guard record written by a release whose cockpit.toml repeated each source file's text, for a
 * record that {@link parseRecordedCockpitConfigBytes} reads. Its first sync after the upgrade compares the files with it.
 */
export function recordedOverlayText(bytes: Uint8Array): readonly Readonly<{ path: string; bytes: string }>[] {
    const recorded = RecordedOverlayText.safeParse(parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)))
    return recorded.success ? recorded.data.surfaces.overlays.flatMap(overlay => overlay.sources) : []
}

function issueLoadedConfig(parsed: unknown, config: CockpitConfig, provenance: SourceProvenance): LoadedCockpitConfig | undefined {
    const reconstructed = CockpitConfig.safeParse(snapshotJson(config))
    if (!reconstructed.success) return undefined
    const writtenGuards = (parsed as { guards?: unknown }).guards
    const guardHostsStated = writtenGuards !== null && typeof writtenGuards === 'object'
        && Object.hasOwn(writtenGuards, 'hosted_db_hosts') && Object.hasOwn(writtenGuards, 'vendor_endpoint_hosts')
    const writtenWork = (parsed as { work?: unknown }).work
    const gradingStated = writtenWork !== null && typeof writtenWork === 'object' && Object.hasOwn(writtenWork, 'grading')
    const immutableConfig = snapshotJson(reconstructed.data) as unknown as CockpitConfig
    const runtimeSha256 = runtimeDeclarationSha256(immutableConfig)
    const bound = {
        config: immutableConfig,
        source: { ...provenance },
        runtimeSha256,
        guardHostsStated,
        gradingStated,
    }
    const result = { config, source: provenance, runtimeSha256, guardHostsStated, gradingStated } as LoadedCockpitConfig
    issuedConfigProjections.set(result, bound)
    return result
}

/** The configuration at `inputPath`, without the keys a release removed, which one warning names unless it is the record a guard judges by. */
export async function loadCockpitConfig(
    inputPath: string,
): Promise<EnvironmentCommandOutcome<LoadedCockpitConfig>> {
    const observed = await readConfigSource(inputPath)
    if (observed.kind === 'unavailable') {
        // Each branch names its code literally so the diagnostic index reads the fix beside it.
        const synced = observed.source.code === ENVIRONMENT_CODES.CONFIG_NOT_FOUND
            ? await syncedConfigName(dirname(observed.source.path)) : undefined
        if (synced === basename(observed.source.path)) {
            return refusal(ENVIRONMENT_CODES.CONFIG_NOT_FOUND,
                `${basename(observed.source.path)} is missing from a cockpit checkout (.cockpit/ is present); every cockpit command and guarded agent call reads it`,
                observed.source.path, `${formatShellCommand(['git', '-C', dirname(observed.source.path), 'restore', '--', basename(observed.source.path)])} (it is committed), then retry`)
        }
        if (synced !== undefined) {
            return refusal(ENVIRONMENT_CODES.CONFIG_NOT_FOUND,
                `${basename(observed.source.path)} does not exist; this cockpit checkout was synced from ${join(dirname(observed.source.path), synced)}`,
                observed.source.path, 'check the --config path, then retry')
        }
        if (observed.source.code === ENVIRONMENT_CODES.CONFIG_NOT_FOUND) {
            return refusal(ENVIRONMENT_CODES.CONFIG_NOT_FOUND, 'cockpit configuration was not found', observed.source.path,
                'pass --config the path of an existing cockpit.toml, or create one with ./node_modules/@b00dea/cockpit/bin/cockpit.mjs init <cockpit root> --target <target>')
        }
        if (observed.tooLarge) {
            return refusal(ENVIRONMENT_CODES.CONFIG_UNREADABLE, `cockpit configuration exceeds the ${STRUCTURED_INPUT_BYTE_LIMIT}-byte input limit`, observed.source.path,
                'cut the configuration below the input limit; it holds declarations, so move any embedded data into the files it names, then retry')
        }
        return refusal(ENVIRONMENT_CODES.CONFIG_UNREADABLE, 'cockpit configuration could not be read', observed.source.path,
            'make --config name a regular file the user running cockpit can read, then retry')
    }
    const { bytes, source: provenance } = observed
    const { path } = provenance

    let source: string
    try {
        source = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch { // Fatal decoding throws only for invalid UTF-8, which the refusal names.
        return refusal(ENVIRONMENT_CODES.CONFIG_ENCODING_INVALID, 'cockpit configuration is not valid UTF-8', path,
            'save the configuration as UTF-8, then retry')
    }

    let parsed: unknown
    try {
        parsed = parse(source)
    } catch (error) {
        return refusal(ENVIRONMENT_CODES.CONFIG_PARSE_INVALID, `cockpit configuration is not valid TOML: ${tomlErrorSummary(error)}`, path,
            'correct the TOML at the line and column named, then retry')
    }

    const removed = dropRemovedKeys(parsed)
    const recorded = path.endsWith(`/${RECORDED_CONFIG_PATH}`)
    if (recorded) replaceRemovedRecordValues(parsed)
    const validated = CockpitConfig.safeParse(parsed)
    if (!validated.success) {
        return refusal(ENVIRONMENT_CODES.CONFIG_SCHEMA_INVALID,
            `cockpit configuration does not match the schema: ${schemaIssueSummary(validated.error.issues)}`, path,
            'correct each named key to the shape and values ./node_modules/@b00dea/cockpit/docs/configuration-reference.md gives for it, then retry')
    }

    const result = issueLoadedConfig(parsed, validated.data, provenance)
    if (!result) {
        return refusal(ENVIRONMENT_CODES.CONFIG_SCHEMA_INVALID, 'cockpit configuration does not match the schema', path,
            'correct each named key to the shape and values ./node_modules/@b00dea/cockpit/docs/configuration-reference.md gives for it, then retry')
    }
    return {
        kind: 'complete',
        status: 0,
        // Nobody edits the record, so what it still holds is nobody's to delete.
        diagnostics: removed.length === 0 || recorded ? [] : [{ severity: 'warning' as const,
            code: ENVIRONMENT_CODES.CONFIG_KEYS_REMOVED, target: path,
            message: `the configuration holds keys this release ignores: ${removed.map(removedKeyLine).join('; ')}`,
            fix: 'delete each key the message names from cockpit.toml, then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml>' }],
        result,
    }
}

/**
 * The evaluators work grade and cockpit grade may try: the listed agent tools that can evaluate, so a
 * team on one tool is never told to install another to grade.
 */
export function evaluatorTools(config: Pick<CockpitConfig, 'surfaces'>): readonly EvaluatorTool[] {
    return config.surfaces.tools.filter((tool): tool is EvaluatorTool => Object.hasOwn(EVALUATOR_COMMANDS, tool))
}
