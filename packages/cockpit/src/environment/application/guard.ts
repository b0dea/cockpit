import { createHash } from 'node:crypto'
import { lstatIfPresentSync } from '../presence.js'
import { accessSync, constants, lstatSync, realpathSync, statSync, type Stats } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { executeProbe, type ExecuteProbeOutcome } from '../../environment-exec/execute.js'
import {
    hasErrorCode,
    RefusalError,
    ENVIRONMENT_CODES,
    errorCause,
    type EnvironmentCommandOutcome,
    type ExecutionStep,
    snapshotJson,
    tryParseJson,
} from '../contract.js'
import { GUARD_EXECUTABLE_SEARCH_PATH, resolveExecutable, type ResolvedExecutable } from '../executable.js'
import { CockpitConfig, stackEnvironmentFiles, type EnvironmentFile } from '../../schema.js'
import { instructionFrontmatterDenial } from '../../guards/instruction-frontmatter.js'
import { readAnchoredBoundedFile, readBoundedFile } from '../../bounded-read.js'
import { guardConfigHeldReason, observeGuardConfigChange, policyChange } from '../../guards/policy-change.js'
import { currentOverlayDigests } from '../../surfaces/overlay-sources.js'
import { guardRuleAction } from '../../guards/rules.js'
import { guardTemporaryDirectories } from '../../guards/agent-writable.js'
import {
    evaluateGuard,
    settleGuardDecision,
    cockpitLaunch,
    stashedBefore,
    cockpitShaped,
    innerCommand,
    gitInvocation,
    gitStagingPathspecs,
    type GitStagedListing,
    GIT_GLOB,
    globComponents,
    fileGlobMayMatch,
    globDirectory,
    GUARD_BRANCH_VERBS,
    printsRemoteUrl,
    spelledAccess,
    gitTreeTargets,
    worktreeAddTarget,
    foldGuardSpelling,
    GUARD_LOCATION_LIMITS,
    GUARD_ROOT_PROTECTIONS,
    guardIdentity,
    type GuardDecision,
    type GuardEvaluationPolicy,
    type GuardRepositoryBranches,
    type GuardProtectedIdentity,
    type GuardInvocationProfile,
    type GitTreeTarget,
    guardExtraction,
    gitBranchLosses,
    gitDiscards,
    gitForcedWorktreeRemoval,
    gitRemoteBranchDeletion,
    guardRootHazard,
} from '../../guards/evaluator.js'
import { agentMayRun, commandConfiguration, commandOnlyReads, commandSpelling, type OrdinaryGrant } from '../../command-table.js'
import { GUARD_INPUT_LIMITS, leavesCdpathAlone, parseGuardInput, unreadInner } from '../../guards/invocation-parser.js'
import { nodeAuthority } from '../../generated-environment/transaction.js'
import { parseOwnershipManifest } from '../../surfaces/ownership.js'
import { installedPackageMetadata } from '../../package-metadata.js'
import { GUARD_IDENTITY_KEYS, GUARD_LOCAL_PATHS, guardHandlerSuperseded, handlerVersion, parseGuardLocalIdentity, pinnedCockpitVersion, type GuardHandlerIdentity } from '../../guards/local-identity.js'
import { checkoutOf, LOCKFILE_INSTALLS, mainCheckoutGuardIdentity, otherCheckoutsOfRepository, personSyncCommand, recordedWorktreeHolds, repositoryOf, unboundLinkedWorktree, worktreeBindArgv } from '../../guards/linked-worktree.js'
import { inspectGuardRecord } from '../../guards/guard-record.js'
import {
    guardInstalledDirectories,
    guardSearchDirectories,
    guardSecretFiles,
    guardSensitivePathsBelow,
    guardCarriedPathsBelow,
    guardBranchFacts,
    guardBranchHeld,
    guardRemoteBranch,
    guardPackageManifest,
    guardPatchTargets,
    guardRemoteCredentials,
    guardWorktreeChanges,
    guardArchiveEntries,
    guardPrintedSensitivePaths,
    guardUnignoredSensitivePaths,
    guardStagedPaths,
} from '../../guards/protected-locations.js'
import { classifyReadOnlyInvocation, gitPrintedFiles } from '../../guards/read-only.js'
import { fileFingerprint, recordVerifiedDigest } from '../../environment-exec/verified-digest.js'
import { GUARD_HELD_CALLS, GUARD_UNHELD_CALLS, isSurfaceTarget, type SurfaceTarget } from '../../surfaces/harness-registry.js'
import { formatShellCommand, oneCommandLine, type FixContext } from '../../fix-catalogue.js'
import { guardRecovery, installedSyncCommand } from '../../surfaces/guard-recovery.js'
import { redactSensitiveMessage } from '../sensitive.js'
import { publicationCockpitId } from '../identity.js'
import {
    consumeSetupCheckoutProjection,
    observeSetupCheckout,
    withSetupCheckoutProjection,
    type SetupCheckoutObservation,
} from '../setup-observation.js'
import { loadCockpitConfig, consumeLoadedConfigProjection, type LoadedConfigProjection } from '../../config/load.js'
import { COCKPIT_SLUG, deriveRegistry, instanceName } from '../../registry-derivation.js'
import { confinedPath, lifecycleRefusal, ownDataValues, sameSource } from './shared.js'
import { splitRepositoryPath } from '../../repository-path.js'
import { GUARD_AGENT_VARIABLES, guardAgentAreas, type GuardAgentEnvironment, type GuardAgentSession } from '../../guards/agent-workspaces.js'
import { readSiblingCheckouts, servedSiblings, siblingLocation, type ServedSibling, type SiblingCheckoutRecordRead } from '../sibling-checkouts.js'

export interface GuardEvaluationApplicationInput {
    readonly identity: unknown
    /** The checkout the invoked guard script resolved from its own location. */
    readonly guardRoot: string
    readonly payload: unknown
    readonly harness: SurfaceTarget
    readonly cwd: string
    readonly ripgrepConfigActive?: boolean
    /** The harness's command search path, whose directories inside the allowed roots the guard protects. */
    readonly searchPath?: string
    /** HOME and XDG_CONFIG_HOME of the harness, where Git reads the person's global configuration. */
    readonly home?: string
    /** CDPATH of the hook's process, empty when unset; only Claude Code's is the one its shell has. */
    readonly cdpath?: string
    readonly xdgConfigHome?: string
    /** What the hook payload says about the agent's session, which locates its own files. */
    readonly agentSession?: GuardAgentSession
    /** The harness's variables that move the agent tool's own files. */
    readonly agentEnvironment?: GuardAgentEnvironment
}

interface GuardEvaluationApplicationAdapters {
    readonly loadConfig: typeof loadCockpitConfig
    readonly observeCheckout: typeof observeSetupCheckout
    readonly resolveGit: () => Promise<import('../executable.js').ExecutableResolution>
    readonly execute?: (step: ExecutionStep) => Promise<ExecuteProbeOutcome>
}

interface GuardEvaluationApplicationResult {
    readonly decision: GuardDecision
    readonly diagnostics: readonly import('../contract.js').Diagnostic[]
    readonly fixContext?: FixContext
}

// Every refusal below holds all of the agent's guarded calls, `git restore` included, so each says what
// failed, why that blocks everything, and the action that clears it. Regeneration there is a human step
// on purpose: guard policy comes from the configuration sync recorded, and an agent able to record its
// own edit could loosen its guard. The two holds an agent clears itself, a worktree's bind and the sync
// of a pulled configuration that widens nothing, admit that one command alone.
function recoveryFile(path: string, mode: number): boolean {
    try {
        if (!statSync(path).isFile()) return false
        accessSync(path, mode)
        return true
    } catch (error) {
        if (['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP'].some(code => hasErrorCode(error, code))) return false
        throw error
    }
}

function recoveryState(identity: GuardHandlerIdentity): Readonly<{ config: boolean; package: boolean }> {
    const installed = join(identity.root, 'node_modules/@b00dea/cockpit')
    return {
        config: recoveryFile(identity.configPath, constants.R_OK),
        package: recoveryFile(join(installed, 'bin/cockpit.mjs'), constants.X_OK)
            && recoveryFile(join(installed, 'dist/cli.js'), constants.R_OK),
    }
}

function guardHeld(identity: GuardHandlerIdentity, what: string, why: string, fix = guardRecovery(identity.root, identity.configPath, recoveryState(identity))): string {
    return `${what}; ${why}, so ${GUARD_HELD_CALLS} are held, including a sync run through this agent, while ${GUARD_UNHELD_CALLS} continue. ${fix}`
}

// Which way the installed cockpit moved from the one that generated the guards decides the fix: an
// older one installed, as after switching to a branch whose lockfile pins it, is fixed by installing
// the dependencies again, and sync would only regenerate the guards with the older version.
function versionOrder(left: string, right: string): number | undefined {
    const parts = (version: string) => /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(version)?.slice(1).map(Number)
    const [a, b] = [parts(left), parts(right)]
    if (!a || !b) return undefined
    for (let index = 0; index < 3; index++) if (a[index] !== b[index]) return a[index]! - b[index]!
    return undefined
}

/** Whether `cd` to the directory succeeds as things stand. */
function entersDirectory(path: string): boolean {
    try {
        accessSync(path, constants.X_OK)
        return statSync(path).isDirectory()
    } catch { return false } // whatever stops the look would stop the cd, whose failure the parse then allows for
}

/** The hold for guards a different cockpit version generated, naming the direction and the command that fixes it. */
function versionDrift(identity: GuardHandlerIdentity, generated: string | undefined): string {
    const installed = installedPackageMetadata.version
    const order = generated === undefined ? undefined : versionOrder(installed, generated)
    const why = 'the guard trusts only the cockpit and configuration it was generated for'
    // A package manager that keeps each version at its own path, as pnpm does, leaves the bound handler in place after
    // an upgrade. It still authenticates and keeps judging calls, but its own version is not the installed one, so a
    // drift it meets is named by both copies, and sync is the fix. While nothing drifts, it runs on unheld.
    const superseded = guardHandlerSuperseded(identity.root, identity.module)
    if (superseded) return guardHeld(identity, superseded, why)
    if (order === undefined || order > 0) {
        const what = generated === undefined || generated === installed
            ? 'the installed cockpit version changed (its handler bytes differ) since the guards were generated'
            : `the installed cockpit version changed since the guards were generated: ${installedPackageMetadata.name} ${installed} is installed, newer than ${generated}, which generated them`
        // A newer cockpit installed over generated files from an older one is what a branch the upgrade
        // has not reached looks like, so that branch is named beside the sync.
        return generated === undefined || generated === installed ? guardHeld(identity, what, why)
            : guardHeld(identity, what, why, `${guardRecovery(identity.root, identity.configPath, recoveryState(identity))} Or check out the branch that upgraded cockpit, whose generated files the installed version made.`)
    }
    const lockfile = LOCKFILE_INSTALLS.find(([file]) => recoveryFile(join(identity.root, file), constants.R_OK))
    const install = lockfile ? `with \`${oneCommandLine([lockfile[1]], identity.root)}\`` : `with the repository's documented dependency install in ${formatShellCommand([identity.root])}`
    return guardHeld(identity,
        `the installed cockpit is older than the one that generated the guards: ${installedPackageMetadata.name} ${installed} is installed, and ${generated} generated them, as after switching to a branch or checkout whose dependencies were installed earlier`,
        why, `Fix: install the dependencies the lockfile pins, ${install}, outside the agent; sync is not the fix, since it would regenerate the guards with the older version. If the older version is intended, a human runs \`${installedSyncCommand(identity.root, identity.configPath)}\` in a terminal instead.`)
}

// A new linked worktree carries the committed cockpit files but not the machine-local identity sync binds, so every
// worktree waited for a person to sync there, though that sync wrote nothing but the identity. Its bind runs with this
// checkout's own Node and cockpit, named by absolute path, and checks for itself that it grants nothing this checkout's
// sync did not, so the agent runs it. Nothing from the worktree runs before its guard is bound: an install there runs
// the worktree's own package scripts and settings, and its node_modules can hold any launcher.
type GuardBootstrap = Readonly<{
    root: string
    /** The one command a hold admits, as argv: a worktree's bind, or the guard's own sync. */
    command: readonly string[]
    /** Why the command is not admitted, when it is not. */
    refused?: string
}>

/**
 * Whether the missing `cwd`, outside every root, was a linked worktree of the repository checked out at `root`: Git's
 * record still names one holding it, or its nearest existing ancestor is the directory holding the main checkout.
 */
function removedWorktreeOfRepository(cwd: string, root: string): boolean {
    const main = checkoutOf(root)?.main
    if (main === undefined) return false
    if (recordedWorktreeHolds(main, cwd)) return true
    // `git worktree remove` deletes Git's record with the directory, so a worktree kept beside the main checkout, as
    // `git worktree add ../name` places it, leaves only a missing path there. That place alone is accepted without a
    // record, and it is enough: the call is judged from the session's checkout only when it names no `..`, so what it
    // reaches by a relative path lies below the removed directory, where nothing is left (macOS still resolves `..` from a
    // removed directory to its former parent, measured 2026-11-25). A directory moved rather than removed keeps its
    // entries; beside the main checkout, under this guard, the shell reached it as a worktree of this repository, laid
    // out as the checkout that judges the call, so a relative path meets the same protections there.
    let ancestor = dirname(cwd)
    while (lstatIfPresentSync(ancestor) === undefined) ancestor = dirname(ancestor)
    return ancestor === dirname(main)
}

/**
 * The bind of a worktree's own guard when its binding went stale: a rebase onto a main checkout that upgraded cockpit,
 * or an install that replaced the cockpit it ran. Only a linked worktree whose main checkout has its own identity has
 * one; the main checkout's upgrade is a person's sync, since binding new cockpit code is that approval.
 */
function worktreeRebind(identity: GuardHandlerIdentity): GuardBootstrap | undefined {
    const mainIdentity = mainCheckoutGuardIdentity(identity.root)
    return mainIdentity ? worktreeBind(identity.root, mainIdentity) : undefined
}

/** The bind of the worktree at `root` through the Node and cockpit package the main checkout's `identity` names. */
function worktreeBind(root: string, identity: GuardHandlerIdentity): GuardBootstrap {
    return guardBootstrap(root, worktreeBindArgv(root, identity), identity)
}

/**
 * The sync of the checkout this guard is bound to, through the Node and cockpit package its `identity` names. After a pull
 * brings a cockpit.toml another checkout synced, that sync is the agent's: it runs the cockpit the guard already
 * authenticated and itself refuses a configuration that widens what this checkout last synced.
 */
function ownSync(identity: GuardHandlerIdentity): GuardBootstrap {
    return guardBootstrap(identity.root, [identity.node, join(dirname(dirname(identity.module)), 'bin/cockpit.mjs'), 'sync', '--config', identity.configPath], identity)
}

function guardBootstrap(root: string, command: readonly string[], identity: GuardHandlerIdentity): GuardBootstrap {
    const packageRoot = dirname(dirname(identity.module))
    const launcher = command[1]!
    let refused: string | undefined
    try {
        if (!confinedPath(packageRoot, realpathSync(launcher))) refused = `${launcher} leads out of the cockpit package at ${packageRoot}`
    } catch (error) {
        if (!hasErrorCode(error, 'ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES')) throw error
        refused = `${launcher} could not be resolved (${forwardedReason(errorCause(error))})`
    }
    return { root, command, ...refused === undefined ? {} : { refused } }
}

/**
 * Why the bind through the main checkout's cockpit, which `identity` names, would refuse the worktree at `root`: it pins
 * another cockpit version, as after an upgrade approved there, and the bind runs only the main checkout's. Offering it
 * sent the agent into that refusal; the worktree's own sync, a person's, binds it. The handler's own bytes do not tell
 * two releases apart, since its entry module rarely changes between them.
 */
function pinsOtherCockpit(root: string, identity: GuardHandlerIdentity): string | undefined {
    const [pinned, running] = [pinnedCockpitVersion(root), handlerVersion(identity.module)]
    return pinned !== undefined && running !== undefined && pinned !== running
        ? `${root} pins @b00dea/cockpit ${pinned}, not ${running}, the cockpit the guard of ${identity.root} runs` : undefined
}

/**
 * Whether what `before` described is another entry now, or a file that changed. A directory's times move with every file
 * created in it, by an editor or another Git command, so only its replacement or a change of mode counts.
 * Linux gives a freed inode number to the next directory made, so the number alone passed a directory removed and made
 * again. Its creation time tells them apart; where the filesystem records none, its other times must hold as well.
 */
function replaced(before: Stats, after: Stats): boolean {
    if (before.dev !== after.dev || before.ino !== after.ino || before.mode !== after.mode) return true
    const timesMoved = before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs
    if (before.isFile()) return timesMoved || before.size !== after.size
    return before.birthtimeMs !== after.birthtimeMs || before.birthtimeMs === 0 && timesMoved
}

/** The real path of the directory at `path`, or undefined when there is none the guard can reach. */
function existingDirectory(path: string): string | undefined {
    try {
        const real = realpathSync(path)
        return lstatSync(real).isDirectory() ? real : undefined
    } catch (error) {
        if (['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES'].some(code => hasErrorCode(error, code))) return undefined
        throw error
    }
}

/** Whether the call is exactly the command, alone and from the checkout's root. */
function bootstrapAdmits(parsed: Extract<ReturnType<typeof parseGuardInput>, { status: 'parsed' }>, bootstrap: GuardBootstrap): boolean {
    const call = parsed.invocations[0]
    if (bootstrap.refused !== undefined || parsed.tool !== 'Bash' || parsed.background || parsed.unreadable || parsed.loop || parsed.cdByName !== undefined
        || parsed.invocations.length !== 1 || !call || call.cwd !== bootstrap.root || call.executable === null || call.wrapped || call.dynamic || call.piped
        || call.background || call.expandsStatus || call.redirects.length || call.words.length !== call.argv.length + 1 || call.words.some(word => word.dynamic)) return false
    const spelled = [call.executable, ...call.argv]
    return spelled.length === bootstrap.command.length && spelled.every((word, index) => word === bootstrap.command[index])
}

/** `path` with its longest existing leading part resolved, as the system resolves it, and the missing rest kept as spelled. */
function canonicalAsFarAsExists(path: string): string {
    const rest: string[] = []
    for (let at = path; ; at = dirname(at)) {
        try { return join(realpathSync(at), ...rest) }
        catch (error) { if (!hasErrorCode(error, 'ENOENT', 'ENOTDIR') || at === dirname(at)) throw error; rest.unshift(basename(at)) }
    }
}

/** The cockpit command `args` spell when it syncs, or undefined: an init given its answers finishes with a sync. */
function syncingCommand(args: readonly string[]): string | undefined {
    const { name, rest } = commandSpelling(args)
    return name === 'sync' || name === 'upgrade' || name === 'init' && rest.some(word => /^--(?:answers|interactive)(?:=|$)/.test(word)) ? name : undefined
}

/**
 * The cockpit command `args` spell when an agent's run of it would apply cockpit.toml, or undefined. An upgrade is none: run
 * outside a person's approve it installs and syncs nothing, whatever terminal it has, and only leaves the step for them.
 */
function applyingCommand(args: readonly string[]): string | undefined {
    const command = syncingCommand(args)
    return command === 'upgrade' ? undefined : command
}

/**
 * The refusal of a command that syncs, launched as `entry` spells it, that could bind the guard of a linked worktree no sync
 * has recorded a guard for to code an agent can write; undefined for any other call. Such a worktree is judged by another
 * checkout's guard, so the cockpit installed in it is no guard's package: an agent may install it and write into it, and
 * a sync run from it would bind the worktree's guard there, so every later call in the worktree ran the agent's code. The
 * copy that runs cannot be trusted to refuse itself. The worktree counts when the call runs in it, configures it or
 * launches cockpit from it, and only a launcher inside the package its main checkout's guard runs is admitted.
 */
function unboundWorktreeBind(entry: Readonly<{ executable: string; cwd: string; argv: readonly string[]; prefix: number }>, identity: GuardHandlerIdentity): string | undefined {
    const command = syncingCommand(entry.argv.slice(entry.prefix))
    if (command === undefined) return undefined
    const word = entry.prefix === 0 ? entry.executable : entry.argv[entry.prefix - 1]!
    // A bare name runs whatever npx or the search path finds, which may be the worktree's own install.
    const launcher = word.includes('/') ? canonicalAsFarAsExists(resolve(entry.cwd, word)) : undefined
    const target = commandConfiguration(entry.argv.slice(entry.prefix), entry.cwd)
    // The package the running guard runs is guard code wherever it lies, as in a cockpit developed in a linked worktree.
    const launchedFrom = launcher !== undefined && !confinedPath(dirname(dirname(identity.module)), launcher) ? launcher : undefined
    for (const place of [entry.cwd, launchedFrom, target === undefined || target === 'unclear' ? undefined : dirname(target)]) {
        const top = place === undefined ? undefined : checkoutOf(canonicalAsFarAsExists(place))?.top
        if (top === undefined || !unboundLinkedWorktree(top)) continue
        const main = mainCheckoutGuardIdentity(top)
        if (main !== undefined && launcher !== undefined && confinedPath(dirname(dirname(main.module)), launcher)) continue
        const bind = main && worktreeBind(top, main)
        const fix = bind && bind.refused === undefined && !pinsOtherCockpit(top, main)
            ? `Bind its guard to the cockpit and configuration its main checkout synced instead, which an agent may run: \`${formatShellCommand(bind.command)}\`.`
            : `A person reviews the worktree, reinstalls its dependencies with a clean install, and runs \`${installedSyncCommand(top, join(top, relative(identity.root, identity.configPath)))}\` in a terminal outside the agent.`
        return `Refusing cockpit ${command} in the linked worktree ${top}: no sync has recorded a guard there, so another checkout's guard judges it and the cockpit installed in it is code an agent can write; ${command} run from that copy would bind the worktree's guard to it. ${fix}`
    }
    return undefined
}

/**
 * The refusal of a command that syncs one of `configurations`, this checkout's cockpit.toml or the same file in another
 * checkout of its repository, while that file or an overlay source it names holds an edit a person must confirm; undefined
 * for any other call. The hold over a widening reads only this checkout's cockpit.toml, so an agent's sync of another
 * checkout, or of new overlay text alone, met no guard at all, only the person test sync makes itself.
 * The bind is left out: it refuses a configuration that differs from the one the main checkout synced.
 */
async function unconfirmedEdit(entry: Readonly<{ cwd: string; args: readonly string[] }>, configurations: readonly string[],
    loadConfig: typeof loadCockpitConfig): Promise<string | undefined> {
    const command = applyingCommand(entry.args)
    if (command === undefined || command === 'sync' && entry.args.includes('--bind-worktree')) return undefined
    const spelled = commandConfiguration(entry.args, entry.cwd)
    if (spelled === undefined || spelled === 'unclear') return undefined
    const configPath = join(canonicalAsFarAsExists(dirname(spelled)), basename(spelled))
    const judged = [configPath, canonicalAsFarAsExists(spelled)].find(path => configurations.includes(path))
    if (judged === undefined) return undefined
    const loaded = await loadConfig(judged)
    let held: string
    if (loaded.kind !== 'complete') held = `it does not load (${forwardedReason(loaded.diagnostics[0]?.message ?? 'no reason given')})`
    else if (loaded.result.source.path !== judged) held = 'it is a link'
    else {
        const { config, source } = loaded.result
        const change = await observeGuardConfigChange(judged, { sha256: source.sha256, config, overlays: currentOverlayDigests(dirname(judged), config) })
        if (change === undefined || change.kind === 'unchanged' || change.kind === 'non-widening') return undefined
        held = guardConfigHeldReason(change)
    }
    return `Refusing to run cockpit ${command} on ${judged}: that file or an overlay source it names changed since the guards were generated, and ${held}. `
        + `A person reviews it and runs \`${oneCommandLine([personSyncCommand(judged)], dirname(judged))}\` in a terminal outside the agent, or the change is reverted.`
}

// A guard message reaches the agent and the harness's log: text it forwards from a failure stays one
// bounded line with credential-shaped values removed.
function forwardedReason(reason: string): string {
    return redactSensitiveMessage(reason.replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').replace(/(\w+:\/\/)[^/@\s]+@/g, '$1[redacted]@').slice(0, 512)) ?? 'the reason was withheld because it could not be redacted'
}

/** Installed bytes are authority only while their source, roots and publication still match. */
export async function runGuardEvaluationApplication(
    input: GuardEvaluationApplicationInput,
    adapters: GuardEvaluationApplicationAdapters,
): Promise<GuardEvaluationApplicationResult> {
    // Set once the configuration on disk is known to carry a widening edit; every refusal after that ends with it.
    let notice = ''
    const unavailable = (stated: string): GuardEvaluationApplicationResult => {
        const reason = stated + notice
        return { decision: { decision: 'unavailable', reason }, diagnostics: [{ severity: 'error', code: 'GUARD_AUTHORITY_UNAVAILABLE', message: reason, target: 'guard' }] }
    }
    const refused = (decision: GuardDecision): GuardEvaluationApplicationResult => {
        if (decision.decision === 'allow' || decision.decision === 'defer' || decision.decision === 'ask') return { decision, diagnostics: [] }
        const reason = decision.reason + notice
        return { decision: { ...decision, reason }, diagnostics: [{ severity: 'error', code: 'GUARD_REFUSED', message: reason, target: 'guard' }] }
    }
    try {
        const data = ownDataValues(snapshotJson(input), ['cwd', 'guardRoot', 'harness', 'identity', 'payload'], ['ripgrepConfigActive', 'searchPath', 'home', 'cdpath', 'xdgConfigHome', 'agentSession', 'agentEnvironment'])
        const directory = (value: unknown) => value === undefined || typeof value === 'string' && isAbsolute(value) && !/[\x00-\x1f\x7f]/.test(value)
            && Buffer.byteLength(value) <= GUARD_INPUT_LIMITS.pathBytes
        if (!data || !directory(data.home) || !directory(data.xdgConfigHome)
            || data.searchPath !== undefined && (typeof data.searchPath !== 'string' || /[\x00-\x1f\x7f]/.test(data.searchPath) || Buffer.byteLength(data.searchPath) > GUARD_INPUT_LIMITS.inputBytes)
            || data.cdpath !== undefined && typeof data.cdpath !== 'string'
            || data.ripgrepConfigActive !== undefined && typeof data.ripgrepConfigActive !== 'boolean'
            || !isSurfaceTarget(data.harness)) return unavailable('Guard request is malformed.')
        const agentSession = data.agentSession === undefined ? {} : ownDataValues(data.agentSession, [], ['transcriptPath', 'sessionId', 'scratchpadDir', 'agentType'])
        const agentEnvironment = data.agentEnvironment === undefined ? {} : ownDataValues(data.agentEnvironment, [], GUARD_AGENT_VARIABLES)
        if (!agentSession || !agentEnvironment || ![...Object.values(agentSession), ...Object.values(agentEnvironment)]
            .every(value => typeof value === 'string' && !/[\x00-\x1f\x7f]/.test(value) && Buffer.byteLength(value) <= GUARD_INPUT_LIMITS.pathBytes)) return unavailable('Guard request is malformed.')
        const harness = data.harness
        // Claude Code runs each Bash command in a shell that first sources its shell snapshot, and the snapshot exports
        // only PATH and sets neither CDPATH nor zsh's cdpath (measured 2026-11-25), so that shell's CDPATH is the one Claude
        // Code's own process has, which its hooks inherit. When the hook's is empty, `cd name` resolves from the working
        // directory alone, a dot-leading name included. The hook passes no CDPATH when a start-up file the shell reads,
        // .zshenv, BASH_ENV's or CLAUDE_ENV_FILE's, mentions cdpath or cannot be read; a file sourced from those stays
        // unseen. Codex and OpenCode shells may source a profile, so a bare name there, as under a non-empty CDPATH, stays
        // one a CDPATH entry could send elsewhere.
        const knownEmpty = harness === 'claudecode' && data.cdpath === ''
        // Shell text that runs in this shell can set CDPATH unseen: a sourced file, as `. ./x.sh && cd .aws` after a write
        // of x.sh, `eval`, zsh's `emulate -c`, a `mapfile` callback or a loaded builtin. So the empty CDPATH holds only for
        // a call whose every command, nested ones included, is an external program or a builtin that evaluates nothing;
        // any other call is read with CDPATH unknown, from its first command.
        let checkouts: readonly string[] = []
        const parseCall = (payload: unknown) => {
            const parsed = parseGuardInput(payload, { home: homedir(), checkouts, enters: entersDirectory, ...knownEmpty ? { cdpath: '' } : {} })
            return knownEmpty && parsed.status === 'parsed' && (parsed.unreadable || !parsed.invocations.every(leavesCdpathAlone))
                ? parseGuardInput(payload, { home: homedir(), checkouts, enters: entersDirectory }) : parsed
        }
        const captured = ownDataValues(snapshotJson(data.identity), GUARD_IDENTITY_KEYS)
        if (!captured
            || !Object.values(captured).every(value => typeof value === 'string')
            || !['configSha256', 'overlaysSha256', 'nodeSha256', 'moduleSha256'].every(key => /^[a-f0-9]{64}$/.test(String(captured[key])))
            || !/^[0-9]+(?: [0-9]+){4}$/.test(String(captured.nodeStat))) return unavailable('Installed guard identity is missing or malformed.')
        const identity = captured as unknown as GuardHandlerIdentity
        if ([identity.root, identity.configPath, identity.node, identity.module].some(path => !isAbsolute(path) || resolve(path) !== path || /[\x00-\x1f\x7f-\x9f]/.test(path))
            || dirname(identity.configPath) !== identity.root || typeof data.cwd !== 'string' || realpathSync(data.cwd) !== data.cwd
            // A local identity copied from another checkout would evaluate this one under that one's policy.
            || data.guardRoot !== identity.root
            ) return unavailable('Installed guard location does not match this application.')
        // A hold over a stale binding in a linked worktree admits exactly the bind through its main checkout's cockpit, and
        // names it; a hold over a pulled configuration in any other checkout admits exactly its own sync. Every other hold
        // stays a person's.
        const rebind = worktreeRebind(identity)
        const callIs = (bootstrap: GuardBootstrap) => {
            const early = parseCall(data.payload)
            return early.status === 'parsed' && bootstrapAdmits(early, bootstrap)
        }
        const stale = (held: GuardEvaluationApplicationResult): GuardEvaluationApplicationResult => {
            if (!rebind) return held
            if (callIs(rebind)) {
                return { decision: { decision: 'allow', reason: `Binds the guard of the linked worktree ${rebind.root} to the cockpit and configuration its main checkout synced.` }, diagnostics: [] }
            }
            const main = rebind.refused === undefined ? mainCheckoutGuardIdentity(rebind.root) : undefined
            return !main || pinsOtherCockpit(rebind.root, main) ? held : unavailable(`${held.decision.reason} Or, since this is a linked worktree, run alone from ${rebind.root} the command that binds its guard `
                + `to its main checkout's cockpit and configuration: \`${formatShellCommand(rebind.command)}\`.`)
        }
        const changed = (what: string) => unavailable(guardHeld(identity, `${what} since the guards were generated`,
            'the guard trusts only the cockpit and configuration it was generated for'))
        if (realpathSync(fileURLToPath(new URL('../../../dist/cli.js', import.meta.url))) !== identity.module) return stale(changed('a different cockpit installation is running'))
        const roots = new Map<string, Stats>()
        const rootStatus = lstatSync(identity.root)
        if (!rootStatus.isDirectory() || String(rootStatus.ino) !== identity.rootInode || realpathSync(identity.root) !== identity.root) {
            return changed(`the cockpit checkout ${identity.root} was moved or replaced`)
        }
        roots.set(identity.root, rootStatus)
        // Whichever Node the hook ran: the record pins its path, not the binary behind it. Re-hashing a
        // 100 MB Node binary dominated each call, so the Node file sync hashed, unchanged by path, inode,
        // size, mode and timestamps, keeps the digest sync recorded.
        const running = realpathSync(process.execPath)
        if (fileFingerprint(running, lstatSync(running)) === identity.nodeFingerprint) recordVerifiedDigest(identity.nodeFingerprint, identity.nodeSha256)
        const node = await nodeAuthority()
        if (!node) return unavailable(`The Node executable ${process.execPath} could not be read.`)
        const read = (root: string, path: string, maxBytes: number) => {
            const result = readAnchoredBoundedFile(root, path, maxBytes)
            if (result.kind === 'missing') throw new GuardFileMissing(path)
            if (result.kind === 'too-large') throw new RefusalError(`${join(root, path)} is larger than ${maxBytes} bytes, more than cockpit writes there`)
            return { bytes: result.bytes, sha256: createHash('sha256').update(result.bytes).digest('hex') }
        }
        const manifestPath = '.cockpit/generated-environment-ownership.json'
        const registration = { claudecode: '.claude/settings.json', codexcli: '.codex/hooks.json', opencode: '.opencode/plugin/cockpit-guards.js' }[harness]
        const publicationPaths = [manifestPath, '.cockpit/guards/bash-guard.sh', registration, GUARD_LOCAL_PATHS.identity]
        const readPublication = async () => new Map(publicationPaths.map(path => [path, read(identity.root, path, path === manifestPath ? 1_048_576 : 65_536)] as const))
        const readModule = async () => read(dirname(identity.module), basename(identity.module), 16_777_216)
        // The module, configuration and publication are independent, so a failure in one is kept until the checks below,
        // which run in the order that names the first cause.
        const settle = <T>(work: Promise<T>) => work.then(value => ({ value }), (error: unknown) => ({ error }))
        const unwrap = <T>(settled: { value: T } | { error: unknown }): T => { if ('error' in settled) throw settled.error; return settled.value }
        const modulePending = settle(readModule())
        const configPending = settle(adapters.loadConfig(identity.configPath))
        const publicationPending = settle(readPublication())
        const checkoutsPending = settle(readSiblingCheckouts(identity.root))
        const module = unwrap(await modulePending)
        if (module.sha256 !== identity.moduleSha256) {
            // The manifest names the version that generated the guards; it is read here only to word the fix.
            const settled = await publicationPending
            const manifest = 'value' in settled ? tryParseJson(settled.value.get(manifestPath)!.bytes.toString('utf8')) : undefined
            const producer = manifest && typeof manifest === 'object' ? (manifest as { producer?: { version?: unknown } }).producer?.version : undefined
            return stale(unavailable(versionDrift(identity, typeof producer === 'string' ? producer : undefined)))
        }
        // What an admitted call rests on besides the configuration: the bytes sync published, for this
        // machine and this cockpit.
        const authenticatePublication = async (pending: typeof publicationPending, cockpitName: string) => {
            let publication: Awaited<ReturnType<typeof readPublication>>
            try { publication = unwrap(await pending) }
            catch (error) {
                if (!(error instanceof GuardFileMissing)) throw error
                return { held: unavailable(guardHeld(identity, `${error.path} is missing`, error.path === GUARD_LOCAL_PATHS.identity
                    ? 'it records the Node executable and cockpit handler on this machine, which committed files cannot carry'
                    : 'it authenticates the guard and the hook that launches it')) }
            }
            const local = parseGuardLocalIdentity(publication.get(GUARD_LOCAL_PATHS.identity)!.bytes.toString('utf8'))
            if (!local || !isDeepStrictEqual(local, identity)) return { held: unavailable('Installed guard identity does not match its machine-local record.') }
            const manifestRead = publication.get(manifestPath)!
            const ownership = parseOwnershipManifest(manifestRead.bytes.toString('utf8'), {
                root: identity.root, configPath: identity.configPath,
                cockpitId: publicationCockpitId({ name: cockpitName }),
            })
            if (ownership.kind !== 'complete' || ownership.manifest.source.sha256 !== identity.configSha256) {
                // A branch the upgrade has not reached carries generated files from the earlier cockpit
                // and cockpit.toml. Held only as stale, nothing named the versions or the fix; the
                // producer is read here only to word that, and authorizes nothing.
                const manifest = tryParseJson(manifestRead.bytes.toString('utf8'))
                const producer = manifest && typeof manifest === 'object' ? (manifest as { producer?: { package?: unknown; version?: unknown } }).producer : undefined
                if (producer?.package === installedPackageMetadata.name && typeof producer.version === 'string' && producer.version !== installedPackageMetadata.version) {
                    return { held: stale(unavailable(versionDrift(identity, producer.version))) }
                }
                if (ownership.kind !== 'complete') return { held: unavailable('Installed guard publication is stale or unauthenticated: its ownership manifest does not parse or does not authenticate.') }
                const elsewhere = 'Installed guard publication is stale or unauthenticated: it was generated from a different cockpit.toml than the one the guard identity records.'
                // With an edit that widens, or does not load, the way out is the person's approval the notice names.
                const sync = rebind || notice !== '' ? undefined : ownSync(identity)
                if (sync === undefined || sync.refused !== undefined) return { held: stale(unavailable(elsewhere)) }
                const admitted: GuardEvaluationApplicationResult = { decision: { decision: 'allow', reason: `Syncs ${identity.configPath}, which widens nothing the last sync here granted.` }, diagnostics: [] }
                return { held: callIs(sync) ? admitted
                    : unavailable(`${elsewhere} An agent may run this sync, alone and from ${identity.root}: \`${formatShellCommand(sync.command)}\`.`) }
            }
            const producer = ownership.manifest.producer
            if (producer.package !== installedPackageMetadata.name
                || producer.version !== installedPackageMetadata.version
                || producer.sourceRevision !== installedPackageMetadata.cockpitSourceRevision) {
                if (producer.package === installedPackageMetadata.name && producer.version !== installedPackageMetadata.version) return { held: stale(unavailable(versionDrift(identity, producer.version))) }
                return { held: stale(changed(`the installed cockpit version changed (the guards were generated by ${producer.package} ${producer.version}, ${installedPackageMetadata.name} ${installedPackageMetadata.version} is installed)`)) }
            }
            const published = new Map<string, string>()
            for (const path of ['.cockpit/guards/bash-guard.sh', registration]) {
                const entry = ownership.manifest.entries.find(entry => entry.path === path)
                const actual = publication.get(path)!
                if (!entry || entry.kind !== 'file' || entry.sha256 !== actual.sha256) return { held: unavailable('Installed guard registration or launcher bytes drifted.') }
                published.set(path, actual.sha256)
            }
            return { publication, manifestRead, published }
        }
        // The guard's authority is the configuration last synced, which sync recorded beside the guard's
        // identity. cockpit.toml is judged as written only while it loads and widens nothing that record
        // grants; otherwise calls are judged under the record, so no state of the file holds the agent,
        // which repairs it with any tool. Holding instead left the agent stranded by every spelling that
        // could delete, link or empty the file, until a person repaired it.
        const recordPath = join(identity.root, GUARD_LOCAL_PATHS.generatedConfig)
        const lastSynced = async () => {
            const recorded = await adapters.loadConfig(recordPath)
            return recorded.kind === 'complete' && recorded.result.source.path === recordPath && recorded.result.source.sha256 === identity.configSha256
                ? recorded.result : undefined
        }
        const personSyncs = () => `a person runs \`${oneCommandLine([personSyncCommand(identity.configPath)], identity.root)}\` in a terminal outside the agent, and confirms it`
        // Plain sync refuses a configuration it cannot compare with the last one, so the fix names the sync
        // that asks a person; one with no cockpit.toml to read keeps the recovery for a missing file.
        const unrecorded = (why: string) => unavailable(guardHeld(identity, `${why}, and the configuration last synced is missing from ${GUARD_LOCAL_PATHS.generatedConfig} or does not load there`,
            'guard policy comes from that record', recoveryState(identity).config ? `Fix: ${personSyncs()}.` : undefined))
        const underRecord = (why: string, until: string) => ` ${why}; calls are judged under the configuration last synced until ${until}.`
        const loaded = unwrap(await configPending)
        let declared: LoadedConfigProjection
        if (loaded.kind !== 'complete' || loaded.result.source.path !== identity.configPath) {
            const why = `${identity.configPath} ${loaded.kind === 'complete' ? 'is a link' : `does not load (${forwardedReason(loaded.diagnostics[0]?.message ?? 'no reason given')})`}`
            const recorded = await lastSynced()
            if (!recorded) return unrecorded(why)
            declared = recorded
            notice = underRecord(why, 'the file loads again, which the agent may repair with any tool')
        } else if (loaded.result.source.sha256 === identity.configSha256) declared = loaded.result
        else {
            // An edit since sync that does not widen the configuration last synced grants nothing that sync
            // did not, so calls are judged under it at once.
            const recorded = await lastSynced()
            if (!recorded) return unrecorded(`${identity.configPath} changed since the guards were generated`)
            const change = policyChange(recorded.config, loaded.result.config)
            declared = change.kind === 'widening' ? recorded : loaded.result
            if (change.kind === 'widening') notice = underRecord(`${identity.configPath} has an unapproved edit that widens what agents may do (${change.fields.join(', ')})`, personSyncs())
        }
        const authenticated = await authenticatePublication(publicationPending, declared.config.cockpit.name)
        if (authenticated.held) return authenticated.held
        const { publication, manifestRead, published } = authenticated
        const git = await adapters.resolveGit()
        if (git.state !== 'available') return unavailable('Guard checkout observation requires an authenticated Git executable.')
        const buildOnce = async (from: LoadedConfigProjection, siblings?: Promise<SiblingCheckoutRecordRead>) => {
            const observed = await adapters.observeCheckout({ source: from.source, cockpitName: from.config.cockpit.name,
                observedAt: new Date().toISOString(), env: {}, gitExecutable: git.value })
            return { checkout: observed, config: from.config, source: { path: from.source.path, sha256: from.source.sha256 },
                prepared: await prepareGuardEvaluationPolicy({ configuration: from, checkout: observed, configPath: identity.configPath }, siblings) }
        }
        // Work beside the call changes what the policy was built from, as a test run saving a sign-in below env/.secrets
        // does. That says nothing about the call, so the policy is built again from the start, from the same configuration;
        // files that change every time leave the call refused.
        const build = async (from: LoadedConfigProjection) => {
            let built = await buildOnce(from, checkoutsPending.then(unwrap))
            for (let again = 0; again < 2 && evidenceChanged(built.prepared); again += 1) {
                const reloaded = await adapters.loadConfig(from.source.path)
                if (reloaded.kind !== 'complete' || reloaded.result.source.path !== from.source.path || reloaded.result.source.sha256 !== from.source.sha256) break
                built = await buildOnce(reloaded.result)
            }
            return built
        }
        let built = await build(declared)
        // An edit that widens nothing but whose policy cannot be built, such as a sibling that escapes its
        // root, leaves the configuration last synced to judge by, as an edit that does not load does.
        // Files that keep changing are not the edit's doing, and the configuration last synced may lack a rule it adds.
        if (built.prepared.kind !== 'complete' && !evidenceChanged(built.prepared) && declared === loaded.result && loaded.result.source.sha256 !== identity.configSha256) {
            // Only a record that builds is a way out: a failure it shares, such as an unreadable checkout, has
            // nothing to do with the edit and is reported as it is.
            const recorded = await lastSynced()
            const fallback = recorded && await build(recorded)
            if (fallback && fallback.prepared.kind === 'complete') {
                notice = underRecord(`${identity.configPath} changed since the guards were generated, but the guard cannot build its policy from it (${forwardedReason(built.prepared.diagnostics[0]?.message ?? 'no reason given')})`, 'it is corrected or reverted')
                built = fallback
            }
        }
        const { checkout, config, prepared } = built
        // What the policy is built from, checked unchanged once the call is judged.
        const policySource = built.source
        const widening = notice !== ''
        // A word the guard cannot expand is marked, not refused: the evaluator refuses it only where it
        // decides what is read, written or pushed.
        if (prepared.kind === 'complete') checkouts = prepared.result.policy.allowedRoots
        const reported = parseCall(data.payload)
        if (reported.status !== 'parsed') return unavailable(reported.reason)
        // A shell left in a directory that was removed, such as a linked worktree kept inside the checkout, reaches nothing
        // by a physical relative path, and the agent tool then starts the guard in the session's own directory. Refused
        // for that, every call failed, the cd back out and absolute paths included. Such a directory inside a managed
        // root is judged as reported: the shell resolves `cd ..` and `cd name` from it by its spelling, as the guard does.
        const outsideRoots = prepared.kind !== 'complete' || !prepared.result.policy.allowedRoots.some(root => confinedPath(root, reported.cwd))
        const removedCwd = reported.cwd !== data.cwd && !outsideRoots && lstatIfPresentSync(reported.cwd) === undefined
        // The call runs in the directory the harness reports, which need not be the one it starts the guard in: a tool
        // call can name its own working directory, as Codex's `workdir` does. So a directory that exists is where the
        // call's paths are judged from, whatever root or temporary checkout it lies in. One spelled through a link is
        // judged from where the link leads, unless the call holds a `..`, which a shell resolves by the spelling and a
        // program by where the link leads.
        const standing = existingDirectory(reported.cwd)
        // Read without quotes and escapes, which join the two dots `'.'.` splits.
        const climbs = typeof data.payload === 'object' && data.payload !== null && 'tool_input' in data.payload
            && /(^|[^\w.])\.\.($|[^\w.])/.test(JSON.stringify(data.payload.tool_input ?? null).replace(/\\[nrt]/g, ' ').replace(/['"\\]/g, ''))
        // Any other call reports a directory that is gone, outside every root, such as a worktree kept beside the checkout,
        // or climbs out of one reached through a link. One that runs nothing where the shell is, but changes to a directory
        // it names in full or is a file tool given full paths, means the same from anywhere, and is judged from the guard's
        // directory; so is any call from a removed worktree of this repository that names no `..`, the one relative
        // spelling that reaches past the removed directory, from where it was.
        const guardCwd = data.cwd
        const relocated = (): typeof reported | string | undefined => {
            if (prepared.kind !== 'complete' || typeof data.payload !== 'object' || data.payload === null || Array.isArray(data.payload)) return undefined
            const payload = data.payload as Readonly<Record<string, unknown>>
            const moved = parseCall({ ...payload, cwd: data.cwd })
            if (moved.status !== 'parsed' || moved.invocations.length !== reported.invocations.length || reported.invocations.some((invocation, index) =>
                moved.invocations[index]!.cwd !== (invocation.cwd === reported.cwd ? data.cwd : invocation.cwd))) return undefined
            if (![...reported.paths, ...reported.removed].every(path => isAbsolute(path))) return undefined
            const leaves = reported.tool === 'Bash'
                ? !reported.unreadable && reported.invocations.filter(invocation => invocation.cwd === reported.cwd).every(({ executable, words, redirects, background }) =>
                    executable === null && !background && redirects.length === 0 && words.length === 1 && words[0]!.role === 'directory'
                    && !words[0]!.dynamic && isAbsolute(words[0]!.value))
                : reported.tool === 'Edit' || reported.tool === 'Write' || reported.tool === 'NotebookEdit'
            if (leaves) return moved
            if (!outsideRoots || lstatIfPresentSync(reported.cwd) !== undefined || !removedWorktreeOfRepository(reported.cwd, identity.root) || climbs) return undefined
            // A worktree moved rather than removed, by `git worktree move` or `mv`, keeps its checked-out branch, which a
            // push, commit, reset or rebase acts on while the guard would read the branch of the checkout it runs in. So a
            // Git command whose decision turns on the branch runs only where it names an existing directory in full, as with
            // `git -C <path>` or after a `cd` to one; shell text the guard does not read, or a `git` it does not see as a
            // command, could be such a command, and is refused with it.
            const text = JSON.stringify(payload.tool_input ?? null)
            const gits = reported.invocations.map(invocation => gitInvocation(invocation)).filter(git => git !== undefined)
            const branchDependent = reported.unreadable !== undefined
                || gits.some(git => (git.uncertain || git.verb === '' || GUARD_BRANCH_VERBS.has(git.verb)) && !lstatIfPresentSync(git.cwd)?.isDirectory())
                || (text.match(/(^|[^\w-])git($|[^\w-])/g)?.length ?? 0) > gits.length
                    && [...GUARD_BRANCH_VERBS].some(verb => new RegExp(`(^|[^\\w-])${verb}($|[^\\w-])`).test(text))
            return branchDependent ? `A Git command that acts on the checked-out branch is not judged from ${JSON.stringify(reported.cwd)}: that worktree may have `
                + `been moved rather than removed, and still hold another branch than ${JSON.stringify(guardCwd)}. Start the command with `
                + `\`cd ${formatShellCommand([guardCwd])} && \`, or name an existing checkout in full with \`git -C\`.` : moved
        }
        const landed = standing !== undefined && standing !== reported.cwd && !climbs ? parseCall({ ...data.payload as object, cwd: standing }) : undefined
        const judgedFrom = reported.cwd === standing || removedCwd ? reported : landed ?? relocated()
        if (typeof judgedFrom === 'string') return unavailable(judgedFrom)
        const parsed = judgedFrom
        if (parsed === undefined) {
            const from = reported.tool === 'Bash' || reported.tool === 'Monitor'
                ? `Start the command with \`cd ${formatShellCommand([standing ?? data.cwd])} && \` so it runs from there.` : 'Name every path in full, from /.'
            return unavailable(`The call reports the working directory ${JSON.stringify(reported.cwd)}, which ${standing === undefined ? 'does not exist'
                : `leads through a link to ${JSON.stringify(standing)}, so its \`..\` can lead to two places`}. ${from}`)
        }
        if (parsed.status !== 'parsed') return unavailable(parsed.reason)
        if (prepared.kind !== 'complete') {
            return unavailable(checkout.state === 'available'
                ? `Guard policy authority could not be authenticated: ${prepared.diagnostics[0]?.message ?? 'no reason given'}`
                : prepared.diagnostics[0]?.message ?? 'Guard checkout observation failed without a reason.')
        }
        // The inspector answers synchronously, so what only Git can say is asked first: which protected
        // paths a default ripgrep search reads, and which a repository's index holds for a Git command
        // that prints committed content. A request not asked here gets the walk, or no answer.
        const policy = prepared.result.policy
        // The agent tool's own files, located from this call's payload and the harness's variables.
        const agentAreas = harness === 'claudecode' || harness === 'codexcli' || harness === 'opencode'
            ? guardAgentAreas(harness, agentSession as GuardAgentSession, { home: realpathSync(homedir()), uid: process.getuid?.() ?? -1, env: agentEnvironment as GuardAgentEnvironment }, policy.allowedRoots)
            : undefined
        const agentRoots = agentAreas ? [...agentAreas.agentHomes.map(home => home.path), ...agentAreas.agentWorkspaces.map(area => area.path), ...agentAreas.agentReadAreas] : []
        // The agent's own notes, which it may search as it reads them one by one.
        const notes = agentAreas ? agentAreas.agentHomes.filter(home => home.tool === 'claude').flatMap(home => agentAreas.agentMemoryKeys.map(key => join(home.path, 'projects', key, 'memory'))) : []
        const instancePaths = policy.instances.map(item => item.path)
        // What Git is asked to list beside environment and secrets names: every declared instance and secret path.
        const watchedPaths = [...instancePaths, ...policy.secretPaths ?? []]
        const present = (path: string) => { try { lstatSync(path); return true } catch (error) { if (hasErrorCode(error, 'ENOENT', 'ENAMETOOLONG')) return false; throw error } }
        const allowed = (path: string) => policy.allowedRoots.some(root => confinedPath(root, path))
        // The branches protected in the repository at a directory, where siblings declare lists of their own and it is known.
        const ownBranches = (cwd: string) => {
            const repository = policy.repositoryBranches && repositoryOf(cwd)?.directory
            return repository === undefined ? undefined : policy.repositoryBranches!.find(row => row.repository === repository)?.branches
        }
        // The directories outside the roots a read-only Git command runs in, inspected as its working directory only.
        const approvedDirectories = new Set<string>()
        // A Git command requires its repository directory, which it reads through Git, not as content.
        const approvedRequirements = new Set<string>()
        // A read-only Git command outside the roots is the agent tool's to permit, so its repository there is inspected.
        for (const invocation of parsed.invocations) {
            const access = invocation.executable === 'git' ? classifyReadOnlyInvocation(invocation, { ripgrepConfigActive: data.ripgrepConfigActive === true }) : undefined
            if (!access || allowed(access.cwd)) continue
            approvedDirectories.add(access.cwd)
            for (const path of access.requires ?? []) approvedRequirements.add(resolve(access.cwd, path))
        }
        // Each entry starts as the answer for Git not answering and is replaced by Git's.
        const unignored = new Map<string, readonly string[] | null | undefined>()
        const searchKey = (path: string, glob: string, hiddenHere: boolean, entering: readonly string[] | undefined, typed: boolean) => `${path}\0${glob}\0${hiddenHere}\0${typed}\0${JSON.stringify(entering ?? null)}`
        const printed = new Map<string, readonly string[] | null>()
        const printedKey = (cwd: string, listing: readonly string[]) => JSON.stringify([cwd, listing])
        const queries: Array<() => Promise<void>> = []
        // Which branch a push or a history rewrite acts on is Git's to say, in a repository inside the roots.
        // Git's answers rest on the person's global configuration too, as the agent's own Git commands do.
        const gitEnvironment = { ...typeof data.home === 'string' ? { HOME: data.home } : {}, ...typeof data.xdgConfigHome === 'string' ? { XDG_CONFIG_HOME: data.xdgConfigHome } : {} }
        const branches = new Map<string, Awaited<ReturnType<typeof guardBranchFacts>>>()
        // Whether a remote URL Git prints carries a credential, for `git remote -v` and a read of `.git/config`.
        const remotes = new Map<string, boolean | null>()
        const askRemotes = (repository: string) => {
            if (remotes.has(repository)) return
            remotes.set(repository, null)
            queries.push(async () => { remotes.set(repository, await guardRemoteCredentials(repository, git.value, adapters.execute ?? executeProbe, gitEnvironment)) })
        }
        // What a merge, checkout, reset, pick, rebase, stash or pull writes into a work tree holding a
        // guard control: Git compares the revisions before the command runs.
        const protectedPaths = guardProtectedPaths(policy)
        const trees = new Map<string, Awaited<ReturnType<typeof guardWorktreeChanges>>>()
        const treeKey = (cwd: string, target: GitTreeTarget) => `${cwd}\0${JSON.stringify([target.revision, target.from ?? null, target.paths ?? null, target.fallback ?? null, target.remote ?? null, target.optional ?? null, target.keepsLocal ?? null])}`
        for (const [at, invocation] of parsed.invocations.entries()) {
            const command = gitInvocation(invocation)
            // Asked wherever the repository lies: a fast-forward in another one is judged by what it brings too.
            const written = command && !command.uncertain ? gitTreeTargets(command, stashedBefore(parsed.invocations, at, command.cwd)) : undefined
            // What `git worktree add` checks out into its new directory is asked as a tree too.
            const added = command && !command.uncertain && allowed(command.cwd) ? worktreeAddTarget(command) : undefined
            for (const target of [...written && 'targets' in written ? written.targets : [], ...added ? [added] : []]) {
                const key = treeKey(command!.cwd, target)
                if (trees.has(key)) continue
                trees.set(key, null)
                queries.push(async () => { trees.set(key, await guardWorktreeChanges(command!.cwd, target, protectedPaths, git.value, adapters.execute ?? executeProbe, gitEnvironment)) })
            }
        }
        // What an extraction into the roots writes: its archive, inside the roots, is listed before the call is judged.
        const archives = new Map<string, Awaited<ReturnType<typeof guardArchiveEntries>>>()
        const archiveKey = (path: string, format: string) => `${path}\0${format}`
        for (const invocation of parsed.invocations) {
            const extracted = guardExtraction(invocation)
            if (!extracted || extracted === 'unmodelled') continue
            const path = resolve(invocation.cwd, extracted.archive)
            const key = archiveKey(path, extracted.format)
            if (!allowed(path) || archives.has(key)) continue
            archives.set(key, null)
            queries.push(async () => {
                const tool = await resolveExecutable(extracted.format === 'tar' ? 'tar' : 'unzip', { PATH: GUARD_EXECUTABLE_SEARCH_PATH })
                if (tool.state === 'available') archives.set(key, await guardArchiveEntries(path, extracted.format, tool.value, adapters.execute ?? executeProbe))
            })
        }
        // What a `git add` or `git commit` naming a glob or a directory, or the whole tree with none, stages: Git lists
        // the changed and untracked paths it matches, or only the changed ones where the command stages tracked files;
        // what a `git rm` naming one removes: every path the index holds there; and what `git restore --staged` or
        // `git reset` sets back: every path where the index differs from the revision, the whole tree for `:/`.
        const staged = new Map<string, readonly string[] | null | undefined>()
        const stagedKey = (cwd: string, path: string, literal: boolean, tracked: GitStagedListing) => `${cwd}\0${literal}\0${JSON.stringify(tracked)}\0${path}`
        for (const invocation of parsed.invocations) {
            const command = gitInvocation(invocation)
            // Another repository's changes are listed too where agents may write there, so each file is judged by its name.
            const staging = command && !command.uncertain && (allowed(command.cwd) || guardRuleAction('outside-write', config.guards.rules) !== 'deny')
                ? gitStagingPathspecs(command, invocation) : undefined
            if (!staging || staging.force) continue
            const list = (path: string, literal: boolean, tracked = staging.tracked) => {
                const key = stagedKey(command!.cwd, path, literal, tracked)
                if (staged.has(key)) return
                staged.set(key, undefined)
                queries.push(async () => { staged.set(key, await guardStagedPaths(command!.cwd, path, literal, git.value, adapters.execute ?? executeProbe, tracked)) })
            }
            if (staging.whole) list(':/', false)
            for (const pathspec of staging.pathspecs) {
                const path = pathspec.literal ?? pathspec.spelled
                const literal = pathspec.literal !== undefined
                const target = resolve(command!.cwd, path)
                if (!literal && path === ':/' || !allowed(command!.cwd) || allowed(target) && (!literal && GIT_GLOB.test(path) || lstatIfPresentSync(target)?.isDirectory())) list(path, literal, pathspec.listing)
            }
        }
        // What a hard reset, a forced checkout or a restore of the whole tree overwrites: the changed tracked paths, and with
        // the index the staged ones; and whether HEAD, its upstream or the default branch holds what a deleted branch changed.
        // Branches, here and on origin, are asked about wherever the repository lies; the rest is refused outside the roots without an answer.
        const held = new Map<string, boolean | null>()
        const heldKey = (cwd: string, branch: string) => `${cwd}\0${branch}`
        // What origin itself says of the branch a push deletes, asked only where the answer decides the call.
        const remoteBranches = new Map<string, Awaited<ReturnType<typeof guardRemoteBranch>>>()
        for (const invocation of parsed.invocations) {
            const command = gitInvocation(invocation)
            if (!command || command.uncertain) continue
            for (const branch of gitBranchLosses(command)) {
                const key = heldKey(command.cwd, branch)
                if (held.has(key)) continue
                held.set(key, null)
                queries.push(async () => { held.set(key, await guardBranchHeld(command.cwd, branch, ownBranches(command.cwd) ?? policy.protectedBranches, git.value, adapters.execute ?? executeProbe, gitEnvironment)) })
            }
            const deletion = parsed.invocations.length === 1 && guardRuleAction('remote-branch-delete', config.guards.rules) !== 'allow' ? gitRemoteBranchDeletion(command) : undefined
            if (deletion && (allowed(command.cwd) || guardRuleAction('outside-reach', config.guards.rules) !== 'deny') && !(ownBranches(command.cwd) ?? policy.protectedBranches).some(name => name.toLowerCase() === deletion.branch.toLowerCase())) {
                const { SSH_AUTH_SOCK } = process.env
                queries.push(async () => { remoteBranches.set(heldKey(command.cwd, deletion.branch), await guardRemoteBranch(command.cwd, deletion.branch, git.value, adapters.execute ?? executeProbe,
                    { ...gitEnvironment, ...SSH_AUTH_SOCK === undefined ? {} : { SSH_AUTH_SOCK } })) })
            }
            if (!allowed(command.cwd)) continue
            const discards = gitDiscards(command)
            for (const tracked of discards ? [true, ...discards.staged ? [{ against: 'HEAD' }] : []] as const : []) {
                const key = stagedKey(command.cwd, discards!.path, false, tracked)
                if (staged.has(key)) continue
                staged.set(key, undefined)
                queries.push(async () => { staged.set(key, await guardStagedPaths(command.cwd, discards!.path, false, git.value, adapters.execute ?? executeProbe, tracked)) })
            }
            // Git takes the operand as the end of a worktree's path before it reads it as a path, so only an operand that is
            // the top of a linked worktree of this repository says which one goes. A sibling's may lie beside it, outside the roots.
            const worktree = gitForcedWorktreeRemoval(command)
            const linked = worktree !== undefined && (allowed(worktree) || allowed(command.cwd)) && lstatIfPresentSync(worktree)?.isDirectory() && realpathSync(worktree) === worktree ? checkoutOf(worktree) : undefined
            if (linked && linked.top === worktree && linked.main !== worktree && linked.main === checkoutOf(command.cwd)?.main) {
                const key = stagedKey(worktree, ':/', false, 'status')
                if (!staged.has(key)) {
                    staged.set(key, undefined)
                    queries.push(async () => { staged.set(key, await guardStagedPaths(worktree, ':/', false, git.value, adapters.execute ?? executeProbe, 'status')) })
                }
            }
        }
        for (const invocation of parsed.invocations) {
            const command = gitInvocation(invocation)
            if (command && printsRemoteUrl(command)) askRemotes(command.cwd)
            for (const path of classifyReadOnlyInvocation(invocation, { ripgrepConfigActive: data.ripgrepConfigActive === true })?.reads ?? []) {
                const read = resolve(invocation.cwd, path)
                if (foldGuardSpelling(basename(read)) === 'config' && foldGuardSpelling(basename(dirname(read))) === '.git') askRemotes(dirname(dirname(read)))
            }
            if (!command || !GUARD_BRANCH_VERBS.has(command.verb) || command.uncertain || branches.has(command.cwd)) continue
            branches.set(command.cwd, null)
            queries.push(async () => { branches.set(command.cwd, await guardBranchFacts(command.cwd, git.value, adapters.execute ?? executeProbe, gitEnvironment, policy.repositoryBranches !== undefined)) })
        }
        for (const invocation of parsed.invocations) {
            // Git lists the protected files a command that prints content prints, wherever its repository lies: one outside the
            // roots is the agent tool's to permit, and a secret found there refuses the call all the same.
            const command = gitInvocation(invocation)
            const listing = command && gitPrintedFiles(command.verb, command.args)
            if (listing && !printed.has(printedKey(command.cwd, listing))) {
                printed.set(printedKey(command.cwd, listing), null)
                queries.push(async () => { printed.set(printedKey(command.cwd, listing), await guardPrintedSensitivePaths(command.cwd, listing, watchedPaths, git.value, adapters.execute ?? executeProbe, gitEnvironment)) })
            }
        }
        // Which files a search reads is Git's to say wherever the search is spelled, inside a shell form the guard does not read too.
        const inner = parsed.unreadable ? unreadInner(parsed).commands.flatMap(call => call.status === 'parsed' ? call.invocations : []) : []
        for (const invocation of [...parsed.invocations, ...inner]) {
            const search = spelledAccess(invocation, { ripgrepConfigActive: data.ripgrepConfigActive === true })
            for (const tree of search?.skipsIgnored ? search.trees : []) {
                const path = resolve(search!.cwd, globDirectory(tree))
                const glob = globComponents(tree)
                const hiddenHere = search!.hiddenHere === true && tree === '.'
                const entering = search!.skipsHidden ? search!.globs?.including ?? [] : undefined
                const typed = search!.skipsHidden === 'directories'
                const key = searchKey(path, glob.join('/'), hiddenHere, entering, typed)
                if (!allowed(path) || unignored.has(key) || !present(path) || realpathSync(path) !== path) continue
                unignored.set(key, undefined)
                queries.push(async () => { unignored.set(key, await guardUnignoredSensitivePaths(path, watchedPaths, git.value, adapters.execute ?? executeProbe, glob, hiddenHere,
                    (below, directory) => entering === undefined || typed && !directory || entering.some(item => fileGlobMayMatch(item, below)), gitEnvironment)) })
            }
        }
        // A query starts up to four Git processes, so a command naming many trees is asked about a few
        // at a time, and a failed one stops the rest from starting.
        const worker = async () => {
            for (let query = queries.shift(); query; query = queries.shift()) await query().catch((error: unknown) => { queries.length = 0; throw error })
        }
        await Promise.all([worker(), worker(), worker(), worker()])
        const walks = new Map<string, readonly string[] | null>()
        const searched = (path: string, unignoredOnly: boolean, followsLinks: boolean, glob: string, hiddenHere: boolean, entering: readonly string[] | undefined, typed: boolean): readonly string[] | null => {
            const listed = unignoredOnly ? unignored.get(searchKey(path, glob, hiddenHere, entering, typed)) : undefined
            if (listed !== undefined) return listed
            const key = `${followsLinks}\0${path}`
            let walked = walks.get(key)
            if (walked === undefined) walks.set(key, walked = guardSensitivePathsBelow(path, undefined, followsLinks))
            // The walk names environment and secrets names; an ignore-aware search also needs the instances it reads.
            if (!unignoredOnly || walked === null) return walked
            const found = [...new Set([...walked, ...watchedPaths.filter(item => confinedPath(path, item) && present(item))])].sort()
            return found.length > GUARD_LOCATION_LIMITS.sensitivePaths ? null : found
        }
        const inspected = new Map<string, Stats>()
        const readLinks = new Map<string, string>()
        // The system resolves `..` from where a link leads, so `link/../x` names a sibling of the link's
        // target, not of the link: a spelling that leaves a link through `..` is not its lexical path.
        const leavesLink = (cwd: string, spelled: string) => {
            let cursor = isAbsolute(spelled) ? '/' : cwd
            for (const component of spelled.split('/')) {
                if (component === '..') {
                    try {
                        const status = lstatSync(cursor)
                        if (status.isSymbolicLink()) return true
                        inspected.set(cursor, status)
                    } catch (error) {
                        // A missing, non-directory or overlong component fails the system's lookup before `..` applies.
                        if (!hasErrorCode(error, 'ENOENT', 'ENOTDIR', 'ENAMETOOLONG')) throw error
                    }
                    cursor = dirname(cursor)
                } else if (component && component !== '.') cursor = join(cursor, component)
            }
            return false
        }
        const inspect: import('../../guards/evaluator.js').PathInspection = request => {
            const path = resolve(request.cwd, request.path)
            if (request.operation === 'branch') {
                const facts = branches.get(path)
                return facts ? { status: 'resolved', path, ...facts } : { status: 'unavailable', path, symlink: false }
            }
            if (request.operation === 'repository') {
                const found = repositoryOf(path)
                return found ? { status: 'resolved', path, ...found } : { status: 'unavailable', path, symlink: false }
            }
            if (request.operation === 'held') {
                const key = request.revision === undefined ? undefined : heldKey(path, request.revision)
                if (request.from !== undefined) {
                    const remote = key === undefined ? undefined : remoteBranches.get(key)
                    return remote ? { status: 'resolved', path, revision: request.revision, from: request.from, ...remote } : { status: 'unavailable', path, symlink: false }
                }
                const answer = key === undefined ? undefined : held.get(key)
                return typeof answer === 'boolean' ? { status: 'resolved', path, revision: request.revision, held: answer } : { status: 'unavailable', path, symlink: false }
            }
            if (request.operation === 'remote') {
                const credentials = remotes.get(path)
                return typeof credentials === 'boolean' ? { status: 'resolved', path, credentials } : { status: 'unavailable', path, symlink: false }
            }
            if (request.operation === 'printed') {
                const found = printed.get(printedKey(path, request.listing ?? []))
                return found ? { status: 'resolved', path, printed: found } : { status: 'unavailable', path, symlink: false }
            }
            if (request.operation === 'patch') {
                const targets = allowed(path) ? guardPatchTargets(path) : null
                return targets ? { status: 'resolved', path, targets } : { status: 'unavailable', path, symlink: false }
            }
            if (request.operation === 'tree') {
                const facts = request.revision === undefined ? null : trees.get(treeKey(path, { ...request, revision: request.revision }))
                return facts ? { status: 'resolved', path, revision: request.revision, ...request.from === undefined ? {} : { from: request.from }, ...facts }
                    : { status: 'unavailable', path, symlink: false }
            }
            if (request.operation === 'archive') {
                const listed = request.format === undefined ? undefined : archives.get(archiveKey(path, request.format))
                return listed ? { status: 'resolved', path, ...listed } : { status: 'unavailable', path, symlink: false }
            }
            if (request.operation === 'external-write') {
                // The system resolves `link/..` from where the link leads, so such a spelling lands somewhere its
                // lexical path does not say: no landing is reported, and the write is refused.
                if (leavesLink(request.cwd, request.path)) return { status: 'unavailable', path, symlink: true }
                // Where a write outside the roots lands: the deepest existing ancestor through its links, then the rest as spelled.
                let cursor = path
                const rest: string[] = []
                for (;;) {
                    try { lstatSync(cursor); break }
                    catch (error) {
                        if (!hasErrorCode(error, 'ENOENT', 'ENOTDIR') || cursor === '/') throw error
                        rest.unshift(basename(cursor))
                        cursor = dirname(cursor)
                    }
                }
                const landsAt = join(realpathSync(cursor), ...rest)
                // An existing file with another hard link is reported, since writing it writes every name it has.
                const target = rest.length ? undefined : lstatIfPresentSync(landsAt)
                return { status: 'resolved', path, landsAt, ...target?.isFile() ? { links: target.nlink } : {}, ...rest.length ? { missing: rest.length } : {} }
            }
            if (request.operation === 'pathspec') {
                const matches = staged.get(stagedKey(request.cwd, request.path, request.literal === true, request.tracked ?? false))
                return matches ? { status: 'resolved', path, matches } : { status: 'unavailable', path, symlink: false }
            }
            if (request.operation === 'manifest') {
                const manifest = allowed(path) ? guardPackageManifest(path, allowed, request.workspace === true) : null
                return manifest ? { status: 'resolved', path, ...manifest } : { status: 'unavailable', path, symlink: false }
            }
            const managedRoot = policy.allowedRoots.filter(root => confinedPath(root, path)).sort((a, b) => b.length - a.length)[0]
            const reading = ['read', 'list', 'search', 'unignored-search'].includes(request.operation)
            // The agent's own files are read from the area that holds them, through the spelling that leads there,
            // such as /tmp; the evaluator decides which of them may be read.
            const agentRoot = !managedRoot && reading ? agentRoots.filter(root => confinedPath(root, path) && present(root)).sort((a, b) => b.length - a.length)[0] : undefined
            // The agent tool's own permission decides a read outside the roots.
            const externalRead = !managedRoot && reading || request.operation === 'cwd' && approvedDirectories.has(path)
            const root = managedRoot ?? agentRoot ?? (externalRead ? '/' : undefined)
            if (!root) return { status: 'unavailable', path, symlink: false }
            if (leavesLink(request.cwd, request.path)) return { status: 'resolved', path, symlink: true }
            let cursor = root
            const rootStatus = lstatSync(root)
            inspected.set(root, rootStatus)
            // Identities let the evaluator recognise a protected entry under any spelling the volume
            // resolves to it; a missing leaf reports its nearest existing ancestors only.
            const chain = [guardIdentity(rootStatus)]
            let exists = true
            for (const component of relative(root, path).split(sep).filter(Boolean)) {
                cursor = join(cursor, component)
                let status: Stats
                try { status = lstatSync(cursor) }
                catch (error) {
                    // A component longer than the volume allows names nothing, as a missing one does, and
                    // neither does one below a file: `mv a docs/page.md` names `docs/page.md/a` only in case
                    // the destination were a directory.
                    if (hasErrorCode(error, 'ENOENT', 'ENAMETOOLONG', 'ENOTDIR')) { exists = false; break }
                    throw error
                }
                if (status.isSymbolicLink()) {
                    // Package managers link installed packages into a store inside the checkout. A named
                    // file read, or a listing or search of a file or directory, follows that link to a target
                    // inside the roots and is judged there, a search by the same secret walk as any other. A working
                    // directory does not: its relative paths and program paths resolve where the link leads.
                    // A link met outside the roots is not followed here; the evaluator judges where it leads.
                    if (managedRoot && ['read', 'list', 'search', 'unignored-search'].includes(request.operation)) {
                        inspected.set(cursor, status)
                        // The link is resolved, not the whole path: a name below it that does not exist, as a
                        // glob's pattern does not, is judged as missing where the link leads.
                        const leadsTo = realpathSync(cursor)
                        const target = join(leadsTo, relative(cursor, path))
                        const leads = allowed(target) ? lstatIfPresentSync(target) ?? 'missing' : undefined
                        if (leads === 'missing' || leads && (leads.isFile() || request.operation !== 'read' && leads.isDirectory())) {
                            readLinks.set(cursor, leadsTo)
                            const evidence = inspect({ ...request, path: target })
                            if (evidence && typeof evidence === 'object') return { ...evidence, path, canonicalPath: target }
                        }
                    }
                    return { status: 'resolved', path, symlink: true }
                }
                inspected.set(cursor, status)
                chain.push(guardIdentity(status))
            }
            // Outside the managed roots the walk recognises only `.env*` and `.secrets` names, not other
            // credential files, so a read or search there names a regular file, never a tree.
            if (!managedRoot && request.operation !== 'cwd' && !approvedRequirements.has(path) && exists && !inspected.get(path)!.isFile()
                && !(inspected.get(path)!.isDirectory() && (request.operation === 'list' || reading && notes.some(area => confinedPath(area, path))))) return { status: 'unavailable', path, symlink: false }
            const search = request.operation === 'search' || request.operation === 'unignored-search'
            return { status: 'resolved', path, symlink: false, identity: exists ? chain.at(-1)! : null, ancestors: exists ? chain.slice(0, -1) : chain,
                ...(search ? { sensitive: exists ? searched(path, request.operation === 'unignored-search', request.followsLinks === true, request.glob ?? '', request.hiddenHere === true, request.entering, request.typed === true) : [] } : {}),
                ...(search && request.carries ? { carried: exists ? guardCarriedPathsBelow(path, undefined, request.followsLinks === true) : [] } : {}),
                ...(request.operation === 'write' && exists && inspected.get(path)!.isFile() ? { links: inspected.get(path)!.nlink } : {}) }
        }
        const searchPath = data.searchPath ?? ''
        // Every spelling that names cockpit counts as cockpit, and with it the command a session or exec runs
        // after `--`, which the evaluator judges as one more invocation.
        type Launched = { readonly executable: string; readonly cwd: string; readonly argv: readonly string[]; readonly prefix: number; readonly nested?: true }
        const launched: Launched[] = []
        for (const invocation of parsed.invocations) {
            const prefix = cockpitLaunch(invocation)
            if (prefix === undefined) continue
            launched.push({ executable: invocation.executable!, cwd: invocation.cwd, argv: invocation.argv, prefix })
            const inner = innerCommand(invocation.argv.slice(prefix))
            const nested = inner && { executable: inner.words[0]!, argv: inner.words.slice(1) }
            const nestedPrefix = nested && cockpitLaunch(nested)
            if (nested && nestedPrefix !== undefined) launched.push({ ...nested, cwd: invocation.cwd, prefix: nestedPrefix, nested: true })
        }
        // A command that syncs would apply what the configuration last synced does not grant, and a person reviews it first.
        const applying = widening ? launched.find(entry => applyingCommand(entry.argv.slice(entry.prefix)) !== undefined) : undefined
        // The widening hold protects the guard itself, so it is guard-integrity's, which no rule setting moves.
        if (applying) return refused({ decision: 'deny', rule: 'guard-integrity', reason: `Refusing to run cockpit ${applyingCommand(applying.argv.slice(applying.prefix))} while calls are judged under the configuration last synced: a person reviews ${identity.configPath} and syncs.` })
        // A spelling that does not name cockpit, such as a path into the package through `/./` or another
        // case, still runs it: any cockpit-shaped command naming sync or upgrade is held too, but an upgrade spelled provably.
        const packages = [...policy.cockpitPackageDirectories ?? [], ...policy.executionDirectories]
        const upgrades = (invocation: (typeof parsed.invocations)[number]) => {
            const prefix = cockpitLaunch(invocation)
            return prefix !== undefined && commandSpelling(invocation.argv.slice(prefix)).name === 'upgrade'
        }
        const unproven = widening ? parsed.invocations.find(invocation => cockpitShaped(invocation, packages) && !upgrades(invocation)
            && [invocation.executable ?? '', ...invocation.argv].some(word => /(?:^|:)(?:sync|upgrade)$/.test(word))) : undefined
        if (unproven) return refused({ decision: 'deny', rule: 'guard-integrity', reason: `Refusing to run cockpit ${[unproven.executable ?? '', ...unproven.argv].find(word => /(?:^|:)upgrade$/.test(word)) ? 'upgrade' : 'sync'} while calls are judged under the configuration last synced: a person reviews ${identity.configPath} and syncs.` })
        const unbound = launched.map(entry => unboundWorktreeBind(entry, identity)).find(reason => reason !== undefined)
        if (unbound) return refused({ decision: 'deny', rule: 'guard-integrity', reason: unbound })
        // The same configuration in another checkout of this repository, such as the agent's own worktree, is this one's.
        const ownConfigurations = otherCheckoutsOfRepository(identity.root).filter(top => policy.allowedRoots.includes(top))
            .map(top => join(top, relative(identity.root, identity.configPath)))
        // One that names cockpit unprovably is read from its sync word on, as the hold above matches it.
        for (const entry of [...launched.map(({ cwd, argv, prefix }) => ({ cwd, args: argv.slice(prefix) })),
            ...parsed.invocations.filter(invocation => cockpitShaped(invocation, packages)).flatMap(({ cwd, argv }) => {
                const at = argv.findIndex(word => /(?:^|:)sync$/.test(word))
                return at < 0 ? [] : [{ cwd, args: [argv[at]!.slice(argv[at]!.lastIndexOf(':') + 1), ...argv.slice(at + 1)] }]
            })]) {
            const unconfirmed = await unconfirmedEdit(entry, [identity.configPath, ...ownConfigurations], adapters.loadConfig)
            if (unconfirmed) return refused({ decision: 'deny', rule: 'guard-integrity', reason: unconfirmed })
        }
        const authority = { grants: ordinaryGrants(config), operatorProfiles: operatorProfiles(config) }
        // A cockpit command acts on the configuration it loads, so an agent's runs only on this guard's own,
        // resolved as the CLI resolves it, links included. Another has no guard of this one's to judge an
        // edit against, and sync would publish guards and settings from a file the agent wrote.
        const unsettledConfiguration = 'a configuration its words do not settle'
        const foreignConfiguration = (entry: Launched): string | undefined => {
            const target = commandConfiguration(entry.argv.slice(entry.prefix), entry.cwd)
            if (target === undefined) return undefined
            if (target === 'unclear') return unsettledConfiguration
            let loads = target
            try { loads = realpathSync(target) } catch (error) { if (!hasErrorCode(error, 'ENOENT', 'ENOTDIR')) return target }
            return loads === identity.configPath || ownConfigurations.includes(loads) ? undefined : target
        }
        // A session inside a session would run a command the evaluator never sees.
        const ownCockpit = launched.filter(entry => foreignConfiguration(entry) === undefined && !(entry.nested && innerCommand(entry.argv.slice(entry.prefix))))
        // One that only reads runs on any cockpit: the program and the paths it names are still judged as another's are.
        const otherReads = launched.filter(entry => !ownCockpit.includes(entry) && !entry.nested && foreignConfiguration(entry) !== unsettledConfiguration
            && commandOnlyReads(entry.argv.slice(entry.prefix)))
        const cockpitInvocations: GuardInvocationProfile[] = [...ownCockpit, ...otherReads].filter(entry => agentMayRun(entry.argv.slice(entry.prefix), authority))
            .map(({ executable, cwd, argv }) => ({ executable, cwd, argv }))
        // What only a person runs here, which `[guards.rules] cockpit-person-commands` decides. Started outside the roots,
        // `approve` without --config takes the cockpit.toml there, so none of them is this cockpit's.
        const personInvocations: GuardInvocationProfile[] = ownCockpit.filter(entry => allowed(entry.cwd) && !agentMayRun(entry.argv.slice(entry.prefix), authority))
            .map(({ executable, cwd, argv }) => ({ executable, cwd, argv }))
        if (cockpitInvocations.length > GUARD_INPUT_LIMITS.invocations) return unavailable('Guard candidates exceed the invocation bound.')
        // The Node the hook runs is guard code wherever it lies: inside the roots too, where a sync older than its refusal may have bound it.
        const boundNode = [identity.node, node.canonicalPath].filter(path => prepared.result.policy.allowedRoots.some(root => confinedPath(root, path)))
        const decision = evaluateGuard(parsed, { ...prepared.result.policy, cockpitInvocations, ...personInvocations.length ? { personInvocations } : {},
            executionDirectories: [...new Set([...prepared.result.policy.executionDirectories, ...boundNode])],
            mcpAllowedTools: config.mcp.allowed_tools,
            searchDirectories: guardSearchDirectories(searchPath, prepared.result.policy.allowedRoots),
            // A write path still never takes a program planted in a search path directory, nor the Node the guard runs.
            ...agentAreas,
            ...policy.writePaths?.length || agentRoots.length || guardRuleAction('outside-write', config.guards.rules) !== 'deny' ? { externalSearchDirectories: externalSearchDirectories(searchPath, policy.allowedRoots) } : {},
            // Wherever it lies: a hard link to it made inside the roots is another name to write it through.
            guardRuntime: [...new Set([identity.node, node.canonicalPath, dirname(dirname(node.canonicalPath))])].filter(path => path !== '/'),
            // The guard script on disk is the one the person's sync recorded, so staging it stages what a person ran sync for.
            ...inspectGuardRecord(identity.root) === 'match' ? { recordedGuardScript: true } : {},
            ripgrepConfigActive: data.ripgrepConfigActive === true }, inspect)
        // A Write or Edit of a skill, command or agent file is judged by the frontmatter it leaves; a file
        // too large to read leaves no text an edit can be proven against.
        const instruction = decision.decision !== 'deny' && decision.decision !== 'unavailable' ? instructionFrontmatterDenial(parsed, path => {
            try { const read = readBoundedFile(path, 1_048_576); return read.kind === 'complete' ? read.bytes.toString('utf8') : undefined }
            catch (error) { if (hasErrorCode(error, 'ENOENT')) return undefined; throw new CallPathUnreadable(path, error) }
        }) : undefined
        const current = await adapters.loadConfig(policySource.path)
        if (current.kind !== 'complete' || current.result.source.sha256 !== policySource.sha256) return unavailable('Guard configuration changed during evaluation.')
        for (const [path, before] of [...roots, ...inspected]) {
            if (replaced(before, lstatSync(path))) return unavailable('Guard filesystem authority changed during evaluation.')
        }
        for (const [link, target] of readLinks) if (realpathSync(link) !== target) return unavailable('Guard read link target changed during evaluation.')
        // Read last, once the call is judged, so nothing the decision rested on was replaced meanwhile.
        const currentPublication = await readPublication()
        for (const [path, hash] of [[manifestPath, manifestRead.sha256], [GUARD_LOCAL_PATHS.identity, publication.get(GUARD_LOCAL_PATHS.identity)!.sha256], ...published] as const) {
            if (currentPublication.get(path)!.sha256 !== hash) return unavailable('Guard publication changed during evaluation.')
        }
        if ((await readModule()).sha256 !== identity.moduleSha256) return unavailable('Guard handler changed during evaluation.')
        const judged = instruction ? settleGuardDecision(instruction, config.guards.rules, identity.configPath) ?? decision : decision
        // A call a person is asked about anyway stays one unless its frontmatter is refused.
        return refused(decision.decision === 'ask' && judged.decision !== 'deny' ? decision : judged)
    } catch (error) {
        if (error instanceof CallPathUnreadable) return unavailable(error.message)
        return unavailable(`Guard authority could not be read or revalidated: ${errorCause(error)}`)
    }
}

/**
 * Read and write paths as the guard holds them: `~/` is the home directory of whoever runs the agent, a
 * missing location grants nothing, a linked one is held to where it leads, and neither `/` nor the home
 * directory itself is ever granted.
 */
function canonicalOutsidePaths(paths: readonly string[]): readonly string[] {
    const home = realpathSync(homedir())
    return paths.flatMap(path => {
        const spelled = path.startsWith('~/') ? join(homedir(), path.slice(2)) : path
        try { return [realpathSync(spelled)] } catch (error) { if (hasErrorCode(error, 'ENOENT')) return []; throw error }
    }).filter(path => path !== '/' && path !== home)
}

/** Absolute command search path directories, as spelled and as resolved, that lie outside every managed root. */
function externalSearchDirectories(searchPath: string, roots: readonly string[]): readonly string[] {
    const found = new Set<string>()
    for (const entry of searchPath.split(':')) {
        if (!entry.startsWith('/')) continue
        const spelled = resolve(entry)
        const candidates = [spelled]
        try { candidates.push(realpathSync(spelled)) } catch (error) { if (!hasErrorCode(error, 'ENOENT', 'ENOTDIR')) throw error }
        for (const candidate of candidates) if (candidate !== '/' && !roots.some(root => confinedPath(root, candidate))) found.add(candidate)
    }
    if (found.size > 256) throw new RefusalError('guard search path exceeds 256 directories outside the allowed roots')
    return [...found].sort()
}

// The guard runs against the configuration sync generated it from, or one that does not widen it, so
// the policy read here grants nothing the last sync did not. An agent resets only where a declared seed
// refills the data a reset deletes.
function ordinaryGrants(config: CockpitConfig): readonly OrdinaryGrant[] {
    return config.environment.seed ? ['seeded-reset'] : []
}

// `up --profile` and `session --profile` start that profile's services for one run. One that mounts an
// operator-gated sibling, which touches live data or local hardware, never starts without a person.
function operatorProfiles(config: CockpitConfig): readonly string[] {
    return config.sibling.flatMap(row => row.gate === 'operator' && row.mount.startsWith('profile:') ? [row.mount.slice('profile:'.length)] : [])
}

type SiblingRoot = Readonly<{ sibling: CockpitConfig['sibling'][number]; root: string }>

/**
 * Every checkout the guard grants for a sibling: each declared directory, which in a linked worktree without the
 * sibling is the one its main checkout's guard grants too, then each checkout `use` recorded and every other checkout of
 * the same repository, which is where the agent works on that sibling. A recorded checkout that is gone grants nothing.
 * Allowed roots and instance protection both come from this one list.
 */
function siblingRoots(config: CockpitConfig, cockpitRoot: string, directory: (path: string) => string, served: ReadonlyMap<string, ServedSibling>, rootable: (path: string, trusted: readonly string[]) => boolean): readonly SiblingRoot[] {
    const declared = config.sibling.map(sibling => {
        const { siblingsRoot, directory: root } = siblingLocation(cockpitRoot, config.cockpit.siblings_root, sibling.dir)
        if (!confinedPath(directory(siblingsRoot), root)) throw new RefusalError('guard policy sibling escapes its declared root')
        return { sibling, root }
    })
    const recorded = declared.flatMap(({ sibling }) => {
        const entry = served.get(sibling.slug)
        if (!entry?.overridden) return []
        if (!lstatIfPresentSync(entry.served)?.isDirectory() || !rootable(entry.served, declared.map(row => row.root))) return []
        return [{ sibling, root: entry.served }]
    })
    const known = new Set([...declared, ...recorded].map(row => row.root))
    // A sibling that is a folder of a larger repository has no checkout of its own.
    const worktrees = declared.filter(({ root }) => lstatIfPresentSync(join(root, '.git'))).flatMap(({ sibling, root }) => otherCheckoutsOfRepository(root)
        .filter(top => !known.has(top) && !confinedPath(top, cockpitRoot) && rootable(top, declared.map(row => row.root))).map(top => { known.add(top); return { sibling, root: top } }))
        // Past this many, the rest stay outside paths: the guard refuses a policy of more than 256 roots.
        .slice(0, 128)
    return [...declared, ...recorded, ...worktrees]
}

// A path the call names that cannot be inspected says nothing about the installed guard, so the hold
// names that path rather than the guard's own authority.
class CallPathUnreadable extends RefusalError {
    constructor(path: string, cause: unknown) {
        super(`Guard could not inspect ${forwardedReason(path)}, which this call names, so the call is held: ${errorCause(cause)}. Name a path the agent can read, or a person runs the command in a terminal.`)
    }
}

class GuardFileMissing extends RefusalError {
    constructor(readonly path: string) { super(`${path} is missing`) }
}

/** What a Git update may not change: the guard's own files, every declared instance and every secret path. */
function guardProtectedPaths(policy: GuardEvaluationPolicy): readonly string[] {
    return [...GUARD_ROOT_PROTECTIONS.map(item => join(policy.canonicalRoot, item.path)), ...policy.instances.map(item => item.path), ...policy.secretPaths ?? []]
}

/**
 * The same paths for the cockpit configured at the canonical `configPath`, which `cockpit pull` compares its own update
 * with: under cockpit.toml as written and as last synced, since an edit that drops a path waits for a person there too.
 */
export async function configuredGuardProtectedPaths(configPath: string, gitExecutable: ResolvedExecutable,
    adapters: Pick<GuardEvaluationApplicationAdapters, 'loadConfig' | 'observeCheckout'>): Promise<readonly string[] | Readonly<{ reason: string }>> {
    const recorded = join(dirname(configPath), GUARD_LOCAL_PATHS.generatedConfig)
    const paths = new Set<string>()
    for (const source of [configPath, ...lstatIfPresentSync(recorded) ? [recorded] : []]) {
        const loaded = await adapters.loadConfig(source)
        if (loaded.kind !== 'complete') return { reason: `${source} does not load` }
        const checkout = await adapters.observeCheckout({ source: loaded.result.source, cockpitName: loaded.result.config.cockpit.name, observedAt: new Date().toISOString(), env: {}, gitExecutable })
        const prepared = await prepareGuardEvaluationPolicy({ configuration: loaded.result, checkout, configPath })
        if (prepared.kind !== 'complete') return { reason: prepared.diagnostics[0]?.message ?? 'the guard\'s policy could not be built' }
        for (const path of guardProtectedPaths(prepared.result.policy)) paths.add(path)
    }
    return [...paths]
}

interface PreparedGuardEvaluationPolicy {
    readonly policy: GuardEvaluationPolicy
}

interface GuardEvaluationPolicyInput {
    readonly configuration: LoadedConfigProjection
    readonly checkout: SetupCheckoutObservation
    /** The cockpit.toml the policy speaks for, when the configuration was read from the record of it sync keeps. */
    readonly configPath?: string
}

const GUARD_EVIDENCE_CHANGED = 'guard root or instance identity changed during policy construction'

function guardPolicyRefusal(message: string): EnvironmentCommandOutcome<PreparedGuardEvaluationPolicy> {
    return lifecycleRefusal(ENVIRONMENT_CODES.LIFECYCLE_EVIDENCE_INVALID, message, 'guard-policy')
}

function evidenceChanged(prepared: EnvironmentCommandOutcome<PreparedGuardEvaluationPolicy>): boolean {
    return prepared.kind !== 'complete' && prepared.diagnostics[0]?.message === GUARD_EVIDENCE_CHANGED
}

/**
 * Source projections share authenticated authority; installed consumption is admitted separately.
 * `siblingCheckouts` is the configuration directory's sibling checkout record, when the caller
 * started reading it already; it is read here otherwise.
 */
export async function prepareGuardEvaluationPolicy(
    input: GuardEvaluationPolicyInput,
    siblingCheckouts?: Promise<SiblingCheckoutRecordRead>,
): Promise<EnvironmentCommandOutcome<PreparedGuardEvaluationPolicy>> {
    const inputData = ownDataValues(input, ['configuration', 'checkout'], ['configPath'])
    const data = inputData && Object.hasOwn(inputData, 'configuration') && Object.hasOwn(inputData, 'checkout') ? inputData : undefined
    if (!data || data.configPath !== undefined && (typeof data.configPath !== 'string' || !isAbsolute(data.configPath))) {
        return guardPolicyRefusal('guard policy requires own-data configuration and checkout observations')
    }
    const configuration = data.configuration as LoadedConfigProjection
    const exposed = snapshotJson(configuration)
    const loaded = consumeLoadedConfigProjection(configuration)
    if (!loaded || !exposed || !isDeepStrictEqual(exposed, snapshotJson(loaded))) {
        return guardPolicyRefusal('guard policy configuration authority is copied, changed or already consumed')
    }
    const configPath = (data.configPath as string | undefined) ?? loaded.source.path
    const cockpitRoot = dirname(configPath)
    const derived = deriveRegistry(loaded.config)
    if (derived.kind !== 'complete') return guardPolicyRefusal(`guard policy registry refused (${derived.code}): ${derived.message}`)
    const guardConfig = CockpitConfig.parse(derived.result.config)
    const recorded = await (siblingCheckouts ?? readSiblingCheckouts(cockpitRoot))
    if (recorded.kind === 'refusal') return guardPolicyRefusal(recorded.diagnostic.message)
    const served = servedSiblings(cockpitRoot, guardConfig, recorded.checkouts)
    const observed = snapshotJson(data.checkout) as SetupCheckoutObservation | undefined
    if (observed?.state !== 'available') {
        const root = cockpitRoot
        return guardPolicyRefusal(`Generated files stay valid, but the guard needs a Git repository it can read and holds ${GUARD_HELD_CALLS} until it has one, while ${GUARD_UNHELD_CALLS} continue: ${forwardedReason(observed?.reason ?? 'no reason given')}. Fix: in a terminal, outside the agent, run \`${formatShellCommand(['git', '-C', root, 'init'])}\` if ${root} has no repository, remove a stale .git entry or repair it with git worktree repair, and remove any include.path or includeIf entry from the repository's Git configuration; held calls then continue without a sync.`)
    }
    try {
        const identities = new Map<string, Stats>()
        // A protected entry that is not there is protected by name alone, so one that appears was missed by identity.
        const absent = new Set<string>()
        let secretFiles: ReturnType<typeof guardSecretFiles> | undefined
        const evidenceHolds = () => [...identities].every(([path, before]) => !replaced(before, lstatSync(path)))
            && [...absent].every(path => lstatIfPresentSync(path) === undefined)
            && isDeepStrictEqual(guardSecretFiles(cockpitRoot), secretFiles)
        let checkoutRoots: readonly SiblingRoot[] | undefined
        const result = await withSetupCheckoutProjection(data.checkout, {
            source: loaded.source, cockpitName: loaded.config.cockpit.name, evaluatedAt: Date.parse(observed.observedAt),
        }, (projection) => {
            const checkout = consumeSetupCheckoutProjection(projection)
            if (!checkout || !sameSource(checkout.source, loaded.source)) {
                return guardPolicyRefusal('guard policy checkout does not match configuration authority')
            }
            const config = guardConfig
            const protectedIdentities = new Map<string, GuardProtectedIdentity>()
            // Records the identity of every existing component so the evaluator can match a protected
            // entry by inode rather than by spelling.
            const protect = (root: string, path: string, leaf: 'file' | 'directory' | 'any', label: string) => {
                const segments = relative(root, path).split(sep)
                const chain = [guardIdentity(identities.get(root)!)]
                let cursor = root
                let exists = true
                for (const [index, segment] of segments.entries()) {
                    cursor = join(cursor, segment)
                    let status: Stats
                    try { status = lstatSync(cursor) }
                    catch (error) {
                        if (hasErrorCode(error, 'ENOENT')) { exists = false; absent.add(cursor); break }
                        throw error
                    }
                    const last = index === segments.length - 1
                    if (status.isSymbolicLink() || (!last || leaf === 'directory' ? !status.isDirectory() : leaf === 'file' && !status.isFile())) {
                        throw new RefusalError(`guard policy ${label} path has a symlink or unexpected file type`)
                    }
                    identities.set(cursor, status)
                    chain.push(guardIdentity(status))
                }
                protectedIdentities.set(path, { path, identity: exists ? chain.at(-1)! : null,
                    ancestors: exists ? chain.slice(0, -1) : chain })
            }
            const directory = (path: string) => {
                const before = lstatSync(path)
                if (!before.isDirectory() || before.isSymbolicLink() || realpathSync(path) !== path
                    || !isAbsolute(path) || path === '/' || /[\x00-\x1f\x7f]/.test(path)) {
                    throw new RefusalError('guard policy requires canonical directory authority')
                }
                identities.set(path, before)
                return path
            }
            const canonicalRoot = directory(cockpitRoot)
            // The agent's own worktrees, and the main checkout from one, are its work as much as this checkout is: each is a
            // root, its declared secret paths re-anchored there; guard controls and agent settings are refused by name at any depth.
            // Every file below a root is the agent's to write, so a checkout another command placed at or above home, in an
            // agent tool's home or where a write changes what runs later is no root, unless a trusted root already holds it.
            const home = realpathSync(homedir())
            const rootable = (path: string, trusted: readonly string[]) => trusted.some(root => confinedPath(root, path)) || guardRootHazard(path, home) === undefined
            const ownCheckouts: string[] = []
            for (const top of [...otherCheckoutsOfRepository(canonicalRoot)].sort((a, b) => a.length - b.length)) {
                if (rootable(top, [canonicalRoot, ...ownCheckouts])) ownCheckouts.push(directory(top))
            }
            checkoutRoots = siblingRoots(config, canonicalRoot, directory, served,
                (path, declared) => rootable(path, [canonicalRoot, ...ownCheckouts, ...declared]))
            const allowedRoots = new Set([canonicalRoot, ...ownCheckouts])
            const instances: Array<{ readonly name: string; readonly path: string }> = []
            const templates: string[] = []
            const protectEnvironmentFiles = (slug: string, root: string, files: readonly EnvironmentFile[]) => {
                for (const file of files) {
                    const path = resolve(root, file.instance)
                    if (!confinedPath(root, path) || path === root) throw new RefusalError('guard policy instance escapes its root')
                    if (!instances.some(item => item.path === path)) {
                        protect(root, path, 'file', 'instance')
                        instances.push({ name: instanceName(slug, file.instance), path })
                    }
                    const template = resolve(root, file.template)
                    if (!confinedPath(root, template) || template === root) throw new RefusalError('guard policy environment template escapes its root')
                    templates.push(template)
                }
            }
            for (const { sibling, root } of checkoutRoots) {
                allowedRoots.add(directory(root))
                protectEnvironmentFiles(sibling.slug, root, sibling.environment_files ?? [])
            }
            for (const root of [canonicalRoot, ...ownCheckouts]) protectEnvironmentFiles(COCKPIT_SLUG, root, stackEnvironmentFiles(config))
            if (allowedRoots.size > 256 || instances.length > 256) throw new RefusalError('guard policy exceeds restriction root or instance bounds')
            // A declared secret path lies in the cockpit, or in every checkout of the sibling it names.
            const secretPaths: string[] = []
            for (const declared of config.guards.secret_paths) {
                const { slug, path: spelled } = splitRepositoryPath(declared)
                const roots = slug === undefined ? [canonicalRoot, ...ownCheckouts] : checkoutRoots.filter(row => row.sibling.slug === slug).map(row => row.root)
                if (!roots.length) throw new RefusalError(`guard policy secret path ${declared} names an undeclared sibling`)
                for (const root of roots) {
                    const path = resolve(root, spelled)
                    if (!confinedPath(root, path) || path === root) throw new RefusalError('guard policy secret path escapes its root')
                    if (secretPaths.includes(path)) continue
                    protect(root, path, 'any', 'secret')
                    secretPaths.push(path)
                }
            }
            // A sibling kept inside the checkout lies inside every other checkout too, with its instances and secret paths at
            // the same place, which the guard keeps there as it keeps them here. The checkout holding one is the innermost: a
            // worktree may lie inside its main checkout, whose sibling it uses while it has none of its own.
            const tops = [canonicalRoot, ...ownCheckouts]
            for (const path of [...instances.map(item => item.path), ...secretPaths]) {
                const holder = tops.filter(top => confinedPath(top, path)).sort((a, b) => b.length - a.length)[0]
                if (holder === undefined) continue
                for (const top of tops) {
                    const anchored = join(top, relative(holder, path))
                    if (secretPaths.includes(anchored) || instances.some(item => item.path === anchored)) continue
                    protect(top, anchored, 'any', 'secret')
                    secretPaths.push(anchored)
                }
            }
            for (const { path, type } of GUARD_ROOT_PROTECTIONS) protect(canonicalRoot, join(canonicalRoot, path), type, 'guard control or secrets')
            // This module runs from dist/environment, so two levels up is the running cockpit package.
            const packageRoot = resolve(fileURLToPath(new URL('../../..', import.meta.url)))
            const installed = guardInstalledDirectories(packageRoot, canonicalRoot)
            const executionDirectories = installed.filter(path => [...allowedRoots].some(root => confinedPath(root, path)))
            // Every spelling of the package itself, inside the roots or not, is how a command reaches cockpit's own code.
            const cockpitPackageDirectories = installed.filter(path => realpathSync(path) === realpathSync(packageRoot))
            secretFiles = guardSecretFiles(canonicalRoot)
            const protectedFilesLinked = secretFiles.linked || instances.some(item => (identities.get(item.path)?.nlink ?? 1) > 1)
            if (!evidenceHolds()) return guardPolicyRefusal(GUARD_EVIDENCE_CHANGED)
            // Each repository's checkouts among the roots, as Git records them: a secret copied to the same place in another
            // lands where the same denials keep it.
            const checkoutGroups = [...new Map([...allowedRoots].flatMap(top => {
                if (checkoutOf(top)?.top !== top) return []
                const group = [top, ...otherCheckoutsOfRepository(top).filter(other => allowedRoots.has(other))].sort()
                return group.length > 1 ? [[group.join('\0'), group] as const] : []
            })).values()]
            // Which branches each repository protects, once a sibling declares its own. A repository that serves several
            // entries, as a sibling kept in the cockpit's own does, keeps every branch any of them protects.
            const repositoryBranches = new Map<string, GuardRepositoryBranches>()
            const unlocated: GuardRepositoryBranches[] = []
            if (config.sibling.some(row => row.protected_branches !== undefined)) {
                for (const { root, branches, remote } of [{ root: canonicalRoot, branches: config.guards.protected_branches, remote: undefined },
                    ...checkoutRoots.map(row => ({ root: row.root, branches: row.sibling.protected_branches ?? config.guards.protected_branches, remote: row.sibling.remote }))]) {
                    const repository = repositoryOf(root)?.directory ?? null
                    const known = repository === null ? undefined : repositoryBranches.get(repository)
                    const row = { repository, branches: [...new Set([...known?.branches ?? [], ...branches])], remotes: [...new Set([...known?.remotes ?? [], ...remote === undefined ? [] : [remote]])] }
                    if (repository === null) unlocated.push(row)
                    else repositoryBranches.set(repository, row)
                }
            }
            const policy = { canonicalRoot, configPath,
                allowedRoots: [...allowedRoots], instances, templates,
                protectedIdentities: [...protectedIdentities.values()],
                protectedBranches: [...new Set([config.guards, ...config.sibling].flatMap(row => row.protected_branches ?? []))],
                ...repositoryBranches.size + unlocated.length ? { repositoryBranches: [...repositoryBranches.values(), ...unlocated] } : {},
                hostedDatabaseHosts: [...config.guards.hosted_db_hosts],
                vendorHosts: [...config.guards.vendor_endpoint_hosts],
                declaredDenies: [...config.guards.deny.map(rule => ({ rule, ask: false })), ...config.guards.ask.map(rule => ({ rule, ask: true }))].map(({ rule, ask }) => ({
                    match: 'prefix' in rule ? 'prefix' as const : 'contains' in rule ? 'contains' as const : 'variable' as const,
                    argv: 'prefix' in rule ? [...rule.prefix] : 'contains' in rule ? [...rule.contains] : [rule.variable], reason: rule.reason,
                    ...('prefix' in rule && rule.contains_any ? { containsAny: [...rule.contains_any] } : {}),
                    ...(rule.fix === undefined ? {} : { fix: rule.fix }),
                    ...(ask ? { ask: true as const } : {}),
                })),
                rules: { ...config.guards.rules },
                ripgrepConfigActive: false,
                homeDirectory: realpathSync(homedir()),
                // One holding the home directory would admit every shell startup file below it.
                // The system temporary directories are scratch space every agent tool's own sandbox already lets it write.
                writePaths: [...new Set(canonicalOutsidePaths([...config.guards.write_paths.map(({ path }) => path), ...guardTemporaryDirectories()]))]
                    .filter(path => !confinedPath(path, realpathSync(homedir()))),
                secretPaths,
                executionDirectories, cockpitPackageDirectories, searchDirectories: [],
                secretFileIdentities: secretFiles.identities && [...secretFiles.identities], protectedFilesLinked,
                cockpitInvocations: [],
                ...checkoutGroups.length ? { checkoutGroups } : {},
            }
            return { kind: 'complete' as const, status: 0 as const, diagnostics: [],
                result: { policy } }
        })
        if (!result || result.kind !== 'complete' || !checkoutRoots) {
            return result ?? guardPolicyRefusal('guard policy checkout authority is copied, changed, expired or already consumed')
        }
        const current = await loadCockpitConfig(loaded.source.path)
        const revalidated = current.kind === 'complete' ? consumeLoadedConfigProjection(current.result) : undefined
        if (!revalidated || !sameSource(revalidated.source, loaded.source)) return guardPolicyRefusal('guard configuration source changed during policy construction')
        if (!evidenceHolds()) return guardPolicyRefusal(GUARD_EVIDENCE_CHANGED)
        return { kind: 'complete', status: 0, diagnostics: [], result: { policy: result.result.policy } }
    } catch (error) {
        return guardPolicyRefusal(`guard policy construction failed: ${errorCause(error)}`)
    }
}
