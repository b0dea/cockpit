import { claudeActiveLines } from '../../surfaces/claude-imports.js'
import { cockpitCommand, type FixContext } from '../../fix-catalogue.js'
import { proposeGeneratedEnvironmentRepair } from '../../repair.js'
import { createHash } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isProxy } from 'node:util/types'
import { parseDocument } from 'yaml'
import { observeConfigSource, type ConsumedWorkEnvironmentConfig } from '../../config/load.js'
import type { Diagnostic } from '../../diagnostics.js'
import { executeProbe, type ExecuteProbeOutcome } from '../../environment-exec/execute.js'
import type { DerivedRegistry } from '../../registry-derivation.js'
import { OWNED_FILES_MAX, type SurfaceTarget } from '../../surfaces/contract.js'
import type { SurfaceGenerationWarning } from '../../surfaces/generator-adapter.js'
import type { ActiveSurfaceOverride, SurfaceUpgradeFinding } from '../../surfaces/merge.js'
import { CORE_EVALUATOR_ASSET as EVALUATOR_ASSET, CORE_SKILL_ASSETS as SKILL_ASSETS } from '../../surfaces/core-declarations.js'
import type { McpDiagnostic, McpServer } from '../../surfaces/mcp.js'
import {
    encodeOwnershipManifest,
    projectGeneratedPathFacts,
    type GeneratedPathFact,
    type GeneratedPathDeclaration,
    type GeneratedProducer,
    type SurfaceDesiredEntry,
} from '../../surfaces/ownership.js'
import type { DirectoryGrant, GuideObservation, GuideObservationRequest, StandingCost } from '../../surfaces/projection.js'
import type { NativeFragmentSet, SurfaceInputEvidence } from '../../surfaces/render.js'
import type { GuardHandlerIdentity } from '../../guards/local-identity.js'
import type { InspectedBootstrapOutputs, SkillStandingCost } from '../../surfaces/skill-contract.js'
import type {
    AnchoredBatchReadResult,
    DirectoryIdentity,
    FileIdentity,
    GeneratedStaleRemovalApprovalRequest,
    GeneratedStaleRemovalApproval,
    PublicationPlan,
} from '../../generated-environment/transaction.js'
import { ENVIRONMENT_CODES, errorCause, type ExecutionStep, type CockpitId, hasErrorCode } from '../contract.js'
import type { ResolvedExecutable } from '../executable.js'
import { cockpitId, stackId } from '../identity.js'
import type { BootstrapStateAddress, BootstrapStateRecord, StateResult } from '../state.js'
import type { GateRegistry } from '../../testing/gates.js'
import type { GeneratedCheckoutIdentity } from '../setup-observation.js'
import { siblingLocation } from '../sibling-checkouts.js'
import { refusalOutcome as refuse } from '../../refusal.js'
import { GUARD_HELD_CALLS } from '../../surfaces/harness-registry.js'
import type { OverlayDigests } from '../../surfaces/overlay-sources.js'

export const OWNER = 'generated-environment-application'

export const surfaceObservationDeclarations = Object.freeze([
    { id: 'harness-surfaces', owner: OWNER, postures: ['environment'], stages: [{ stage: 'bootstrap', disposition: 'required' }, { stage: 'steady', disposition: 'required' }], code: ENVIRONMENT_CODES.HARNESS_SURFACE_UNAVAILABLE },
    { id: 'directory-grants', owner: OWNER, postures: ['directory-grants'], stages: [{ stage: 'bootstrap', disposition: 'required' }, { stage: 'steady', disposition: 'required' }], code: ENVIRONMENT_CODES.DIRECTORY_GRANTS_UNAVAILABLE },
    { id: 'guide-budget', owner: OWNER, postures: ['environment'], stages: [{ stage: 'bootstrap', disposition: 'required' }, { stage: 'steady', disposition: 'required' }], code: ENVIRONMENT_CODES.GUIDE_CAP_EXCEEDED },
    { id: 'skill-budget', owner: OWNER, postures: ['environment'], stages: [{ stage: 'bootstrap', disposition: 'required' }, { stage: 'steady', disposition: 'required' }], code: ENVIRONMENT_CODES.SKILL_BUDGET_UNAVAILABLE },
] as const)


export interface GeneratedEnvironmentCommandInput {
    readonly configPath: string
}

/**
 * What a team sync may publish that widens the guards this machine was generated from: exactly the
 * configuration bytes, and the text of the overlay source files they name, that a person confirmed.
 */
export type GuardWideningApproval = Readonly<{ configSha256: string; overlaysSha256: string }>

export interface GeneratedEnvironmentSyncInput extends GeneratedEnvironmentCommandInput {
    readonly dryRun?: boolean
    /** Bind a linked worktree's guard to its main checkout's cockpit and configuration, publishing nothing tracked. */
    readonly bindWorktree?: boolean
    readonly guardWidening?: GuardWideningApproval
    /** With dryRun: preview every declared MCP server as approved, and report the ones cockpit.toml does not approve yet. */
    readonly approveDeclaredMcp?: boolean
    readonly bootstrapState?: Readonly<{
        readonly publication: StateResult<BootstrapStateRecord>
        readonly address: BootstrapStateAddress
    }>
}

export interface SelectedBootstrapSurfaceInput {
    readonly root: string
    readonly target: SurfaceTarget
    /** Every tool in `[surfaces] tools`, `target` first; each gets the setup skill before the interview. */
    readonly tools: readonly SurfaceTarget[]
}

export interface SelectedBootstrapPublicationAuthority {
    readonly kind: 'selected-bootstrap-publication-authority'
}

export interface SelectedBootstrapSurfaceResult {
    readonly root: string
    readonly target: SurfaceTarget
    readonly sources: readonly Readonly<{ path: string; sha256: string }>[]
    readonly files: readonly Readonly<{ path: string; sha256: string }>[]
    readonly previewSha256: string
    readonly changes: readonly GeneratedEnvironmentChange[]
}

export type SelectedBootstrapSurfaceOutcome = RefusalOutcome | Readonly<{
    kind: 'complete'
    artifact: null
    destination: null
    diagnostics: readonly Diagnostic[]
    result: SelectedBootstrapSurfaceResult
    authority: SelectedBootstrapPublicationAuthority
    status: 0
}>

export interface SelectedBootstrapResumeInput extends SelectedBootstrapSurfaceInput {
    readonly address: BootstrapStateAddress
    readonly expectedRevision?: number
    readonly expectedCommandSha256?: string
}

export type SelectedBootstrapResumeOutcome = RefusalOutcome
    | Readonly<{ kind: 'pending'; status: 0; diagnostics: readonly Diagnostic[]; result: null; canonicalOwnership: false }>
    | Readonly<{ kind: 'refresh'; status: 0; diagnostics: readonly Diagnostic[];
        result: SelectedBootstrapSurfaceResult; authority: SelectedBootstrapPublicationAuthority; canonicalOwnership: false }>
    | Readonly<{ kind: 'complete'; status: 0; diagnostics: readonly Diagnostic[];
        result: SelectedBootstrapSurfaceResult; canonicalOwnership: true }>

export interface GeneratedEnvironmentChange {
    readonly operation: 'write' | 'remove'
    readonly path: string
}

export interface GeneratedEnvironmentCommandAdapters {
    /** Observation callers select their tool search path without replacing the process environment. */
    readonly observationEnv?: Readonly<Record<string, string | undefined>>
    readonly now?: () => string
    readonly observeSource: typeof observeConfigSource
    readonly execute: (step: ExecutionStep) => Promise<ExecuteProbeOutcome>
    readonly authorizeStaleRemoval?: (
        request: GeneratedStaleRemovalApprovalRequest,
    ) => Promise<GeneratedStaleRemovalApproval | undefined>
}

export type { GeneratedStaleRemovalApprovalEntry, GeneratedStaleRemovalApprovalRequest, GeneratedStaleRemovalApproval } from '../../generated-environment/transaction.js'

export interface OwnedBytes {
    readonly path: string
    readonly bytes: string
    readonly sha256: string
}

export interface PreparedEnvironment {
    readonly root: string
    readonly cockpitId: CockpitId
    readonly stackId: ReturnType<typeof stackId>
    readonly checkoutIdentity: GeneratedCheckoutIdentity
    readonly configPath: string
    // What reading cockpit.toml warned about, such as keys a release removed.
    readonly configDiagnostics: readonly Diagnostic[]
    readonly sourceSha256: string
    readonly runtimeSha256: string
    readonly configSource: Readonly<{ path: string; sha256: string }>
    readonly configSourceIdentity: FileIdentity
    readonly generation: string
    readonly generated: readonly OwnedBytes[]
    readonly owned: readonly OwnedBytes[]
    readonly surfaces: readonly SurfaceDesiredEntry[]
    readonly compactSurfacePaths: ReadonlySet<string>
    readonly configuredHarnesses: readonly string[]
    readonly activeSurfaceOverrides: readonly ActiveSurfaceOverride[]
    readonly changedOverrideOriginals: readonly SurfaceUpgradeFinding[]
    readonly surfaceManifest?: GeneratedSurfaceManifestProjection
    readonly surfaceHealth?: GeneratedSurfaceHealthEvidence
    readonly guideSources: Readonly<{
        readonly requests: readonly GuideObservationRequest[]
        readonly observations: readonly GuideObservation[]
        readonly missing: readonly string[]
    }>
    readonly sourceEvidence: readonly SurfaceInputEvidence[]
    readonly sourceRoots: readonly SourceRootIdentity[]
    // The team's adopted harness settings copies a merged surface was rendered from.
    readonly adoptedSources: readonly AdoptedSourceIdentity[]
    // The declared Compose files the ownership override was rendered from, re-read before publication.
    readonly composeSources: readonly Readonly<{ path: string; sha256: string; identity: FileIdentity }>[]
    readonly surfaceAssets: readonly SurfaceAssetIdentity[]
    readonly warnings: readonly SurfaceGenerationWarning[]
    // Declared MCP servers left out of `[mcp].approved`: rendered disabled, and said so on every sync and check.
    readonly unapprovedMcpServers: readonly Readonly<{ name: string; sources: readonly string[]; sha256: string }>[]
    // Every server a preview with approveDeclaredMcp rendered approved, and whether `[mcp].approved` already approves it.
    readonly mcpApprovals: readonly Readonly<{ name: string; sha256: string; approved: boolean; sources: readonly string[]; runs: string; environment: readonly string[]; headers: readonly string[] }>[]
    // Declared remote servers a listed tool cannot carry the credential of: left out of that tool's file.
    readonly mcpTransportGaps: readonly Readonly<{ name: string; targets: readonly string[]; reason: string }>[]
    // Every declared MCP server as rendered, so doctor can check what each one needs to start.
    readonly mcpServers: readonly McpServer[]
    readonly registry: DerivedRegistry
    readonly siblingRoots: AuthenticatedSiblingRoots
    readonly workEnvironment: ConsumedWorkEnvironmentConfig
    readonly node: ResolvedExecutable
    readonly guardHandler?: GuardHandlerIdentity
    // Each granted sibling's absolute directory and the path the committed grants name it by, for the machine-local
    // grants `sync` writes: the directory the OpenCode grant reads (see openCodeExternalDirectories), and Claude Code's
    // where the committed path does not reach the checkout.
    readonly agentGrantRoots: readonly Readonly<{ slug: string; root: string; spelled: string }>[]
    /** The digests of the overlay text this render read; `guardHandler` records the approved one. */
    readonly overlays?: OverlayDigests
    readonly now: string
    readonly producedAt: string
}

function containedPath(root: string, candidate: string): boolean {
    const fromRoot = relative(root, candidate)
    return fromRoot === '' || fromRoot !== '..' && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot)
}

interface AuthenticatedSiblingRoots {
    readonly declaredRoot: string
    readonly canonicalRoot: string
    readonly rootIdentity: DirectoryIdentity
    /**
     * `root` is the checkout read from; `spelled` the path the generated files name it by. They differ where a linked worktree
     * uses the main checkout's sibling: the files are committed, so they name it as every other checkout's copy does.
     */
    readonly siblings: ReadonlyMap<string, Readonly<{ root: string; spelled: string; siblingsRoot: string; identity: DirectoryIdentity }>>
    /** The directory chosen for each sibling, chosen again: a checkout that appears beside a linked worktree takes over from the main one's. */
    readonly locate: () => readonly string[]
    readonly located: readonly string[]
}

export function activeClaudeImports(bytes: string): readonly number[] {
    return claudeActiveLines(bytes).filter(row => row.line === '@AGENTS.md').map(row => row.index)
}

export async function siblingRootsCurrent(authority: AuthenticatedSiblingRoots): Promise<boolean> {
    try {
        if (await realpath(authority.declaredRoot) !== authority.canonicalRoot) return false
        const root = await lstat(authority.canonicalRoot)
        if (!root.isDirectory() || root.isSymbolicLink()
            || root.dev !== authority.rootIdentity.dev || root.ino !== authority.rootIdentity.ino) return false
        if (JSON.stringify(authority.locate()) !== JSON.stringify(authority.located)) return false
        for (const sibling of authority.siblings.values()) {
            const canonical = await realpath(sibling.root)
            const status = await lstat(canonical)
            if (canonical !== sibling.root || !containedPath(sibling.siblingsRoot, canonical)
                || !status.isDirectory() || status.isSymbolicLink()
                || status.dev !== sibling.identity.dev || status.ino !== sibling.identity.ino) return false
        }
        return true
    } catch {
        // a failed re-observation means the root is no longer authenticated; the caller refuses.
        return false
    }
}

// A teammate's clone of a cockpit has none of its siblings until setup clones them; a sibling
// setup cannot clone was reported as a bare realpath ENOENT with nothing to do about it.
function absentSibling(sibling: DerivedRegistry['config']['sibling'][number], path: string, configPath: string) {
    const setup = cockpitCommand('setup', { config: configPath })
    const fix = sibling.acquire === 'auto' ? `run ${setup}, which clones ${sibling.remote} there, then rerun this command`
        : sibling.acquire === 'manual' ? `clone ${sibling.remote} into ${path}, then rerun this command`
            : `clone or create the repository at ${path}, then rerun this command; cockpit.toml records no remote for it (acquire = "none"), so setup cannot clone it: whoever has the checkout records one with ${cockpitCommand('sibling add', { operand: sibling.slug, config: configPath, args: '--remote <url>' })} and commits cockpit.toml, and every later ${setup} clones it`
    return {
        kind: 'refusal' as const,
        // A literal, so the diagnostic inventory captures the fix beside the code.
        code: 'SIBLING_MISSING' satisfies typeof ENVIRONMENT_CODES.SIBLING_MISSING,
        reason: `sibling ${sibling.slug} is declared at ${path}, and nothing is there`,
        target: `sibling:${sibling.slug}`,
        fix,
    }
}

export async function authenticateSiblingRoots(
    root: string,
    config: DerivedRegistry['config'],
    configPath: string,
): Promise<Readonly<{ kind: 'complete'; roots: AuthenticatedSiblingRoots }>
    | Readonly<{ kind: 'refusal'; reason: string; code?: string; target?: string; fix?: string }>> {
    try {
        const locate = () => config.sibling.map(sibling => siblingLocation(root, config.cockpit.siblings_root, sibling.dir))
        const locations = locate()
        // A linked worktree that takes every sibling from the main checkout may lack the directory they lie in.
        const declaredRoot = locations.length > 0 && locations.every(location => location.beside !== undefined)
            ? locations[0]!.siblingsRoot : resolve(root, config.cockpit.siblings_root)
        const canonicalRoot = await realpath(declaredRoot)
        const rootStatus = await lstat(canonicalRoot)
        if (!rootStatus.isDirectory() || rootStatus.isSymbolicLink()) {
            return { kind: 'refusal', reason: 'the declared sibling root is not an ordinary directory' }
        }
        const siblings = new Map<string, Readonly<{ root: string; spelled: string; siblingsRoot: string; identity: DirectoryIdentity }>>()
        for (const [index, sibling] of config.sibling.entries()) {
            const location = locations[index]!
            const declared = location.directory
            if (!containedPath(location.siblingsRoot, declared)) {
                return { kind: 'refusal', reason: `sibling ${sibling.slug} escapes the declared sibling root` }
            }
            const present = await lstat(declared).then(() => true, (error: unknown) => {
                if (hasErrorCode(error, 'ENOENT')) return false
                throw error
            })
            if (!present) return absentSibling(sibling, declared, configPath)
            const canonical = await realpath(declared)
            const status = await lstat(canonical)
            const siblingsRoot = location.beside === undefined ? canonicalRoot : await realpath(location.siblingsRoot)
            if (!containedPath(siblingsRoot, canonical)) {
                return { kind: 'refusal', reason: `sibling ${sibling.slug} resolves outside the declared sibling root` }
            }
            if (!status.isDirectory() || status.isSymbolicLink()) {
                return { kind: 'refusal', reason: `sibling ${sibling.slug} is not an ordinary directory` }
            }
            siblings.set(sibling.slug, { root: canonical, spelled: location.beside ?? canonical, siblingsRoot, identity: { dev: status.dev, ino: status.ino } })
        }
        return { kind: 'complete', roots: {
            declaredRoot, canonicalRoot, rootIdentity: { dev: rootStatus.dev, ino: rootStatus.ino }, siblings,
            locate: () => locate().map(location => location.directory), located: locations.map(location => location.directory),
        } }
    } catch (error) {
        const reason = errorCause(error)
        return { kind: 'refusal', reason: `could not verify the sibling root (${reason})` }
    }
}

export interface SourceRootIdentity {
    readonly slug: string
    readonly root: string
    readonly identity: DirectoryIdentity
}

export interface AdoptedSourceIdentity {
    readonly path: string
    readonly sha256: string
    readonly identity: FileIdentity
}

interface SurfaceAssetIdentity {
    readonly path: SurfaceAssetPath
    readonly sha256: string
    readonly identity: FileIdentity
}

interface CommandResult {
    readonly action: 'sync' | 'check'
    readonly dryRun: boolean
    readonly changes: readonly GeneratedEnvironmentChange[]
    readonly generation: string
    readonly sourceSha256: string
    readonly paths: readonly string[]
    readonly application: GeneratedApplicationProjection
    readonly staleRemoval?: GeneratedStaleRemovalApprovalRequest
    /** Set when sync bound the guard to another cockpit or identity than the one the hook ran before it. */
    readonly guard?: Readonly<{ root: string; cockpit: string; state: 'bound' }>
    /** Machine-local files Git does not track whose bytes sync changed, other than the guard's own. */
    readonly local?: readonly string[]
    /** What each tool can reach of the sibling checkouts the committed grants miss, one line each, as `use` prints it. */
    readonly agentGrants?: readonly string[]
}

export interface GeneratedApplicationProjection {
    readonly generatedPaths: readonly GeneratedPathFact[]
    readonly sourceSha256: string
    /** The stack identity the generated files were rendered for; see `runtimeDeclarationSha256`. */
    readonly runtimeSha256: string
    readonly generation: string
    readonly activeSurfaceOverrides: readonly ActiveSurfaceOverride[]
    readonly changedOverrideOriginals: readonly SurfaceUpgradeFinding[]
    readonly inspection: Readonly<{
        readonly kind: 'passed'
        readonly files: readonly Readonly<{ path: string; sha256: string; ownership: 'whole-file' }>[]
    }>
    readonly surfaceManifest: GeneratedSurfaceManifestProjection
}

export interface WorkApplicationAuthoritiesProjection {
    readonly kind: 'work-application-authorities'
}

export interface ConsumedWorkApplicationAuthorities {
    readonly workEnvironment: ConsumedWorkEnvironmentConfig
    readonly evaluator: Readonly<{
        readonly path: string
        readonly bytes: string
        readonly sha256: string
        readonly identity: FileIdentity
        readonly restriction: 'instructed'
    }>
    readonly testing: Readonly<{ readonly registry: GateRegistry }>
}

export interface GeneratedSurfaceManifestProjection {
    readonly schema: 'cockpit-generated-surface-manifest/v1'
    readonly configuredHarnesses: readonly string[]
    readonly entries: readonly SurfaceDesiredEntry[]
    readonly manifestSha256: string
}

export interface GeneratedSurfaceHealthEvidence {
    readonly observedAt: string
    readonly grants: readonly DirectoryGrant[]
    readonly nativeGrants: NativeFragmentSet
    readonly guideCosts: readonly StandingCost[]
    readonly skillCosts: readonly SkillStandingCost[]
    readonly skillCollectionSha256: string
    readonly skillInventorySha256: string
    readonly skillInventory: readonly Readonly<{ target: string; path: string; sha256: string }>[]
    readonly skills: readonly string[]
}

interface CompleteOutcome {
    readonly kind: 'complete'
    readonly artifact: null
    readonly destination: null
    readonly diagnostics: readonly Diagnostic[]
    readonly result: CommandResult
    readonly status: 0
}

export interface RefusalOutcome {
    readonly kind: 'refusal'
    readonly artifact: null
    readonly destination: null
    readonly diagnostics: readonly Diagnostic[]
    readonly result: null
    readonly status: 2
}

export type GeneratedEnvironmentCommandOutcome = (CompleteOutcome | RefusalOutcome) & Readonly<{
    fixContext?: FixContext
    report?: Readonly<{
        storedProducer: GeneratedProducer | null
        currentProducer: GeneratedEnvironmentCurrentness['currentProducer']
        repair: ReturnType<typeof proposeGeneratedEnvironmentRepair>
    }>
}>

export const defaultAdapters: GeneratedEnvironmentCommandAdapters = { observeSource: observeConfigSource, execute: executeProbe }
export const OWNERSHIP_PATH = '.cockpit/generated-environment-ownership.json'
export const SHA256 = /^[a-f0-9]{64}$/
export const MAX_OWNERSHIP_BYTES = 1_048_576
export const COMPOSE_SOURCE_BYTES = 1_048_576
export const MAX_OWNED_FILES = OWNED_FILES_MAX
export const MAX_EXECUTABLE_BYTES = 536_870_912
export const MAX_GENERATED_BYTES = 16_777_216
export const MAX_SURFACE_FILE_BYTES = 65_536
const MAX_SURFACE_BYTES = 4_194_304
export const HELPER_TIMEOUT_MS = 10_000
export const SURFACE_ROOT = fileURLToPath(new URL('../../../surfaces', import.meta.url))
export const GUARD_ASSET = 'guards/bash-guard.sh' as const
// Shipped beside the setup skill, outside the skill contract: the skill set admits only entry points and the
// shared procedure, and these are pulled on demand.
export const REFERENCE_ASSETS = Object.freeze([
    'references/test-data-and-personas.md',
] as const)
export const WORK_ASSETS = Object.freeze([
    'references/testing-tiers.md',
] as const)
export type SurfaceAssetPath = typeof GUARD_ASSET | typeof EVALUATOR_ASSET | typeof SKILL_ASSETS[number] | typeof REFERENCE_ASSETS[number] | typeof WORK_ASSETS[number]
interface GeneratedApplicationRecord {
    readonly root: string
    readonly stackId: ReturnType<typeof stackId>
    readonly currentPublication: true | false
    readonly siblingRoots: AuthenticatedSiblingRoots
    readonly node: ResolvedExecutable
    readonly surfaceManifest: GeneratedSurfaceManifestProjection
    readonly surfaceHealth: GeneratedSurfaceHealthEvidence
}

export const issuedApplicationProjections = new WeakMap<object, GeneratedApplicationRecord>()
export const issuedWorkApplicationAuthorities = new WeakMap<object, ConsumedWorkApplicationAuthorities>()

export interface SelectedBootstrapRecord {
    readonly root: string
    readonly rootIdentity: DirectoryIdentity
    readonly target: SurfaceTarget
    readonly node: ResolvedExecutable
    readonly assets: readonly SurfaceAssetIdentity[]
    readonly inspected: InspectedBootstrapOutputs
    readonly result: SelectedBootstrapSurfaceResult
    readonly plan: PublicationPlan
    readonly adapters: GeneratedEnvironmentCommandAdapters
    readonly bootstrapState?: Readonly<{ address: BootstrapStateAddress; record: BootstrapStateRecord }>
}

export const issuedSelectedBootstrapAuthorities = new WeakMap<object, SelectedBootstrapRecord>()
export const consumedBootstrapStatePublications = new WeakSet<object>()

export function skillDescription(bytes: string): string | undefined {
    const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(bytes)?.[1]
    if (front === undefined) return undefined
    const description = (parseDocument(front).toJS({ maxAliasCount: 0 }) as { description?: unknown } | null)?.description
    return typeof description === 'string' ? description : undefined
}

export const compareCodeUnits = (left: string, right: string): number => left < right ? -1 : left > right ? 1 : 0

export function sha256(value: string | Uint8Array): string {
    return createHash('sha256').update(value).digest('hex')
}

export function ownRecord(value: unknown): Record<string, unknown> | undefined {
    try {
        if (value === null || typeof value !== 'object' || Array.isArray(value) || isProxy(value)
            || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return undefined
        const descriptors = Object.getOwnPropertyDescriptors(value)
        if (Object.getOwnPropertySymbols(value).length > 0
            || Object.values(descriptors).some((descriptor) => descriptor.get || descriptor.set || !descriptor.enumerable)) return undefined
        return Object.fromEntries(Object.entries(descriptors).map(([key, descriptor]) => [key, descriptor.value]))
    } catch {
        // a guard over caller-supplied values; a throwing accessor or proxy trap is malformed input the caller refuses.
        return undefined
    }
}

export function guideLines(bytes: string): number {
    return bytes.trimEnd().split('\n').length
}

// An overlay pins the digest of the built-in it replaces, so a cockpit upgrade that changes that
// built-in is reviewed before the override keeps shadowing it.
function overrideChanged(finding: SurfaceUpgradeFinding, severity: 'error' | 'warning') {
    return {
        severity, code: 'OVERRIDDEN_CORE_CHANGED' as const satisfies SurfaceUpgradeFinding['code'], target: finding.overlaySource,
        message: `overlay ${finding.name} replaces the built-in ${finding.name} recorded as sha256 ${finding.recordedSha256}, but this cockpit version's built-in is sha256 ${finding.currentSha256}`,
        fix: 'review the new built-in against your override, set the overlay\'s replaces.sha256 to the current digest this message names, then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml>',
    }
}

// Copied sibling guides count toward the cap, so a sibling's own edit can push it over.
export function guideCapExceeded(cost: Readonly<{ target: string; value: number; cap: number }>): RefusalOutcome {
    return { kind: 'refusal', artifact: null, destination: null, result: null, status: 2,
        diagnostics: [{
            severity: 'error' as const, code: ENVIRONMENT_CODES.GUIDE_CAP_EXCEEDED, target: 'cockpit.guide_cap',
            message: `the instructions ${cost.target} loads at start are ${cost.value} lines, over cockpit.guide_cap ${cost.cap}; the count includes each sibling guide copied into the root AGENTS.md`,
            fix: 'shorten the root or sibling guides, or move conditional guidance into a skill, or raise cockpit.guide_cap in cockpit.toml, then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml>',
        }] }
}

// Codex 0.166.0 dropped the end of a project AGENTS.md past 32 KiB without saying so (measured
// 2026-11-03), and the copied sibling guides sit at the end of cockpit's region. The team's own text
// outside the region counts too, so this is the least the file holds.
export const CODEX_PROJECT_DOC_BYTES = 32_768

export function guideBytesExceeded(bytes: number): RefusalOutcome {
    return { kind: 'refusal', artifact: null, destination: null, result: null, status: 2,
        diagnostics: [{
            severity: 'error' as const,
            // A literal, so the diagnostic inventory captures the fix beside the code.
            code: 'GUIDE_CAP_EXCEEDED' as const satisfies typeof ENVIRONMENT_CODES.GUIDE_CAP_EXCEEDED,
            target: 'AGENTS.md',
            message: `cockpit's part of the root AGENTS.md, with the sibling guides it copies, is ${bytes} bytes; Codex drops whatever follows the first 32768 bytes of a project AGENTS.md without saying so`,
            fix: 'give a rules overlay that only some work needs a `paths` or `when` in its frontmatter, so agents read it then; or shorten the root or sibling guides, or name fewer guides in sibling.guides; then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml>',
        }] }
}

// The projection skips an absent guide, so a misspelled name otherwise copies nothing and says nothing.
export function siblingGuideMissing(slug: string, guide: string, sourcePath: string): RefusalOutcome {
    return { kind: 'refusal', artifact: null, destination: null, result: null, status: 2,
        diagnostics: [{
            severity: 'error' as const,
            code: 'SIBLING_GUIDE_MISSING' as const satisfies typeof ENVIRONMENT_CODES.SIBLING_GUIDE_MISSING,
            target: `sibling.${slug}.guides`,
            message: `sibling ${slug} declares the guide ${guide}, but ${sourcePath} does not exist, so no harness would load it`,
            fix: 'correct or remove the guide name in that sibling\'s guides list in cockpit.toml, then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml>',
        }] }
}

/**
 * A batch of anchored reads failed without naming the read that failed: the helper timed out, crashed or
 * returned an answer that could not be authenticated. Its rows are unrelated inputs and outputs, so
 * the refusal names the batch, never whichever row happened to come first.
 */
export function unplacedReadRefusal(): RefusalOutcome {
    return refuse('GENERATED_READ_FAILED', 'a batch of authenticated reads failed without naming the file it failed on: '
        + 'the filesystem helper timed out, stopped or returned an answer that could not be authenticated; retry the command', 'generated-environment')
}

export function overrideChangedRefusal(finding: SurfaceUpgradeFinding): RefusalOutcome {
    return { kind: 'refusal', artifact: null, destination: null, result: null, status: 2,
        diagnostics: [overrideChanged(finding, 'error')] }
}

export function complete(
    action: CommandResult['action'],
    prepared: PreparedEnvironment,
    dryRun = false,
    changes: readonly GeneratedEnvironmentChange[] = [],
    staleRemoval?: GeneratedStaleRemovalApprovalRequest,
): CompleteOutcome | RefusalOutcome {
    if (!prepared.surfaceManifest || !prepared.surfaceHealth) return refuse('SURFACE_INPUT_INVALID', 'authenticated surface health inputs are missing', 'surfaces')
    const generatedPaths = generatedPathFacts(prepared, dryRun ? 'declared-before-sync' : 'required-after-sync')
    if (generatedPaths.kind !== 'complete') return refuse(generatedPaths.diagnostic.code, generatedPaths.diagnostic.message, generatedPaths.diagnostic.target)
    const application = {
        generatedPaths: generatedPaths.facts,
        sourceSha256: prepared.sourceSha256,
        runtimeSha256: prepared.runtimeSha256,
        generation: prepared.generation,
        surfaceManifest: prepared.surfaceManifest,
        activeSurfaceOverrides: prepared.activeSurfaceOverrides,
        changedOverrideOriginals: prepared.changedOverrideOriginals,
        inspection: {
            kind: 'passed' as const,
            files: prepared.owned.map(({ path, sha256: digest }) => ({ path, sha256: digest, ownership: 'whole-file' as const })),
        },
    }
    issuedApplicationProjections.set(application, Object.freeze({
        root: prepared.root, stackId: prepared.stackId, currentPublication: !dryRun,
        siblingRoots: prepared.siblingRoots,
        node: prepared.node, surfaceManifest: prepared.surfaceManifest, surfaceHealth: prepared.surfaceHealth,
    }))
    return {
        kind: 'complete', artifact: null, destination: null,
        diagnostics: [
            // check reports these itself, as errors, whether or not the generated files are current.
            ...action === 'sync' ? prepared.configDiagnostics : [],
            ...prepared.checkoutIdentity.standaloneReason ? [{
                severity: 'warning' as const, code: 'GENERATED_CHECKOUT_STANDALONE' as const, target: prepared.configPath,
                message: `this directory was treated as standalone, not as a Git checkout, because ${prepared.checkoutIdentity.standaloneReason}; generated files stay valid, but the guard needs a Git repository it can read and holds ${GUARD_HELD_CALLS} until it has one`,
                fix: 'in a terminal, outside the agent, run git init if this directory has no repository, remove a stale .git entry or repair it with git worktree repair, and install Git on an absolute PATH entry if it is missing; held calls then continue without a sync',
            }] : [],
            // A trust warning is a review prompt for settings being written; repeating it for an
            // unchanged file on every sync and check trained people to ignore it.
            ...prepared.warnings.filter(warning => changes.some(change => change.operation === 'write' && change.path === warning.path))
                .map(({ severity, code, target, path, message }) => ({
                    severity, code, target: `${target}:${path}`, message,
                })),
            // One row for them all: one yes approves them, and a row each buried what else sync said.
            ...(prepared.unapprovedMcpServers.length === 0 ? [] : [prepared.unapprovedMcpServers]).map(servers => ({
                severity: 'warning' as const, code: 'MCP_NOT_APPROVED' as const satisfies McpDiagnostic['code'], target: servers.map(({ name }) => name).join(', '),
                message: `${servers.length === 1 ? 'an MCP server' : `${servers.length} MCP servers`} declared in ${[...new Set(servers.flatMap(({ sources }) => sources))].join(', ')} ${servers.length === 1 ? 'has' : 'have'} no approval in [mcp.approved] for the current declaration (command, arguments, working directory and environment names for a local server; URL, header references and headers helper for a remote one), so every harness keeps ${servers.length === 1 ? 'it' : 'them'} disabled`,
                fix: 'to enable one, a person runs `cd <the cockpit root> && npx --no cockpit approve` in a terminal outside the agent, reviews the declaration it shows and answers yes, which records the approval. A sync an agent runs keeps it off; to keep it off at that yes too, which approves every server it lists, remove it from the file that declares it',
            })),
            ...prepared.mcpTransportGaps.map(gap => ({
                severity: 'warning' as const, code: 'MCP_TRANSPORT_UNAVAILABLE' as const satisfies McpDiagnostic['code'], target: gap.name,
                message: `${gap.reason}, so sync writes nothing for it there and the server is unavailable in those tools`,
                fix: 'nothing is needed if the server is not wanted in those tools; otherwise declare it with credentials the tool can carry (an environment reference in headers rather than a headersHelper for OpenCode), or remove those tools from [surfaces] tools, then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml>',
            })),
            // Real sync and check refuse a changed original; a preview reports it so it can be reviewed.
            ...prepared.changedOverrideOriginals.map(finding => overrideChanged(finding, 'warning')),
        ],
        status: 0,
        result: {
            action,
            dryRun,
            changes,
            generation: prepared.generation,
            sourceSha256: prepared.sourceSha256,
            paths: [...prepared.owned.map(({ path }) => path), ...prepared.surfaces.map(({ path }) => path)].sort(compareCodeUnits),
            application,
            ...(staleRemoval ? { staleRemoval } : {}),
            ...(prepared.mcpApprovals.length ? { mcpApprovals: prepared.mcpApprovals } : {}),
        },
    }
}

export function generatedPathFacts(prepared: PreparedEnvironment, applicability: 'declared-before-sync' | 'required-after-sync') {
    const manifest = encodeOwnershipManifest(prepared).manifest
    const declarations: GeneratedPathDeclaration[] = [
        ...prepared.generated.map(file => ({ producer: 'generated-environment' as const, applicability,
            entry: manifest.entries.find(entry => entry.path === file.path)! })),
        ...prepared.surfaces.map(file => ({ producer: 'surface-render' as const, applicability,
            entry: manifest.entries.find(entry => entry.path === file.path)! })),
    ]
    return projectGeneratedPathFacts(manifest, { root: prepared.root, cockpitId: prepared.cockpitId, configPath: prepared.configPath }, declarations)
}

export function confined(root: string, path: string): string | undefined {
    if (typeof path !== 'string' || path.length === 0 || path.includes('\0') || isAbsolute(path)) return undefined
    const target = resolve(root, path)
    const offset = relative(root, target)
    return offset !== '' && offset !== '..' && !offset.startsWith(`..${sep}`) && !isAbsolute(offset) ? target : undefined
}

export function sourceIdentity(identity: FileIdentity): string {
    return JSON.stringify({ root: identity.root, chain: identity.chain, file: identity.file })
}

export function readSurfaceAsset(
    path: SurfaceAssetPath,
    read: AnchoredBatchReadResult,
): Readonly<{ path: SurfaceAssetPath; bytes: string; sha256: string; identity: FileIdentity }> | undefined {
    if (read.kind !== 'complete') return undefined
    try {
        return { path, bytes: new TextDecoder('utf-8', { fatal: true }).decode(read.bytes),
            sha256: read.sha256, identity: read.identity }
    } catch { /* undecodable bytes are malformed input the caller refuses. */ return undefined }
}

export function mergedAdapters(overrides: Partial<GeneratedEnvironmentCommandAdapters>): GeneratedEnvironmentCommandAdapters {
    return { ...defaultAdapters, ...overrides }
}

export interface GeneratedEnvironmentRepairAuthority {
    readonly kind: 'generated-environment-repair'
}

export interface GeneratedEnvironmentCurrentness {
    readonly outcome: GeneratedEnvironmentCommandOutcome
    readonly changes: readonly GeneratedEnvironmentChange[]
    readonly storedProducer: GeneratedProducer | null
    readonly currentProducer: Readonly<{ package: string; version: string; sourceRevision: string }>
    readonly fixContext: FixContext
    readonly repairAuthority?: GeneratedEnvironmentRepairAuthority
    readonly repairRefusal?: RefusalOutcome
    /** Every declared MCP server as rendered; empty when the environment could not be prepared. */
    readonly mcpServers: readonly McpServer[]
}
