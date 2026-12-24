import { askApproval, personAbsence, type Approval } from './operator-confirmation.js'
import { dropRetiredApprovals, readPendingApprovals, recordPendingApproval, removePendingApproval, type PendingApproval } from './pending-approvals.js'
import { randomUUID } from 'node:crypto'
import { ComposeProfileName, EVALUATOR_COMMANDS, parseSurfaceTools, runningEvaluatorTool, type EvaluatorTool } from './schema.js'
import { installedPackageMetadata } from './package-metadata.js'
import { validateTeamMetadata, type TeamMetadataResult } from './team-metadata.js'
import { renderComposeScaffold, SCAFFOLD_BACKING_SERVICES, writeComposeScaffold, type ScaffoldBackingService } from './init/scaffold.js'
import { discoverReleaseFreshness, type ReleaseMetadataTransport } from './freshness.js'
import { observeMcpStartup } from './environment/mcp-observation.js'
import { realpathSync } from 'node:fs'
import { lstat, mkdir, realpath, writeFile } from 'node:fs/promises'
import { parse as parseToml, TomlError } from 'smol-toml'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline/promises'
import { parseArgs } from 'node:util'
import { createInvocationRecord, EXIT_CODES } from './invocation.js'
import { commandGroups, commandSpelling, commandStages, commands, describePublicOption, internalCommands, isWorkHandler, isRecordedAnswerField, schemaFileReference, type CommandDefinition, type HandlerIdentifier, type WorkHandlerIdentifier } from './command-table.js'
import { SURFACE_TARGETS, type SurfaceTarget } from './surfaces/contract.js'
import { DEFAULT_SURFACE_TOOLS, GUARD_SURFACE_TARGETS, isGuardSurfaceTarget } from './surfaces/harness-registry.js'
import { cockpitCommand, formatShellCommand, initCommand, NPX_APPROVE, oneCommandLine, type FixContext } from './fix-catalogue.js'
import { boundApproveArgv, linkedWorktreeBinding } from './guards/linked-worktree.js'
import { type Diagnostic, renderHumanDiagnostics, renderHumanValue, renderJsonResponse, reportListsDiagnostics } from './diagnostics.js'
import { classifyEstateObservation, draftFromEstate, observeCockpitRoot, observePublicEstate } from './init/draft.js'
import { runInitOperatorCommand, type UnattendedInit } from './init/command.js'
import { composeFindings, deriveInferredFacts } from './init/derive.js'
import { observeTakeover } from './init/takeover.js'
import { runInitApplication, type InitApplicationInput, type InitApplicationOutcome, type InitResult } from './environment/init-application.js'
import { nodeAuthority, readAnchoredBatches } from './generated-environment/transaction.js'
import { setupCommand, type SetupCommandInput } from './setup/command.js'
import {
    beginOperatorReset as beginOperatorResetApplication,
    runDown as runDownApplication,
    runReset as runResetApplication,
} from './environment/application/destructive.js'
import { type DoctorCommandInput, runDoctor as runDoctorApplication } from './environment/application/doctor.js'
import { runGuardCommand } from './cli-guard.js'
import { type PreflightCommandInput, runPreflight as runPreflightApplication } from './environment/application/health.js'
import {
    runSession as runSessionApplication,
    runSleep as runSleepApplication,
    runUp as runUpApplication,
} from './environment/application/lifecycle.js'
import {
    type DownCommandInput,
    type ResetCommandInput,
    type SleepCommandInput,
    type UpCommandInput,
    stateLockReclaimed,
} from './environment/application/lifecycle-context.js'
import { takeAllStateLockReclaims } from './environment/state.js'
import { runLogs as runLogsApplication } from './environment/application/logs.js'
import { runDocsCheck } from './docs/check.js'
import { runGuardProve } from './environment/application/guard-prove.js'
import { runEnvKeys, runEnvSchema } from './environment/env-sources.js'
import { runServiceExec, runServicePs, runServiceRestart } from './environment/application/services.js'
import { executeForegroundProcess, executePlan, executeProbe, foregroundTerminal, withExecutionSignal } from './environment-exec/execute.js'
import { createDestructiveCommandAdapters, selectDestructiveDaemon } from './environment/destructive-composition.js'
import { createHealthCommandAdapters } from './environment/health-composition.js'
import { inspectInitReadiness, measureInitMachine, proposeInitGrading, proposeInitTools } from './environment/readiness-composition.js'
import { createLifecycleCommandAdapters } from './environment/lifecycle-composition.js'
import { isProcessStart, listenerHost, observeProcessAncestry, observeProcessStart, processHost, type HolderProcess } from './environment/claims.js'
import { createReadCommandAdapters } from './environment/read-composition.js'
import { initializeLocalGitRepository, runSiblingAdd, runSiblingRemove, type SiblingAddInput, type SiblingRemoveInput } from './environment/sibling-registration.js'
import { runToolChange, type ToolChangeInput } from './environment/tool-registration.js'
import { runPull, runUse, type PullCommandInput, type UseCommandInput } from './environment/application/siblings.js'
import { issueSetupRunContext, setupEnvironment, type SetupCommandAdapters, type SetupRunContext } from './environment/application/setup.js'
import {
    consumeSetupCheckoutProjection,
    observeEnvironmentIgnore,
    observeSetupCheckout,
    observeSetupPath,
    withSetupCheckoutProjection,
} from './environment/setup-observation.js'
import {
    RefusalError,
    ENVIRONMENT_CODES,
    errorCause,
    hasErrorCode,
    isCanonicalTimestamp,
    type EnvironmentCommandOutcome,
    type EnvironmentDiagnostic,
    type SetupRefusalEvidence,
} from './environment/contract.js'
import { refusalOutcome } from './refusal.js'
import { loadCockpitConfig, observeConfigSource, readBoundedInput } from './config/load.js'
import { inspectGuardConfigChange } from './guards/policy-change.js'
import { gitEnvironment, planSetup } from './environment/setup.js'
import { synchronizeInstructionPointer } from './environment/instruction-pointer.js'
import { synchronizeSiblingInstructionFiles } from './environment/sibling-instructions.js'
import { resolvedGitExecutable, resolveExecutable, resolveGitExecutable } from './environment/executable.js'
import { checkoutId, holderId, stackId } from './environment/identity.js'
import { selectStateRoot } from './environment/state.js'
import { planEnvironmentSeed, seedEnvironmentInstanceSync } from './environment/templates.js'
import {
    prepareSelectedBootstrapSurface, resumeSelectedBootstrapSurface, applySelectedBootstrapSurface,
    checkGeneratedEnvironment,
    syncTeamGeneratedEnvironment,
    runSyncOperatorCommand,
    type GeneratedEnvironmentCommandInput,
    type GeneratedEnvironmentCommandOutcome,
} from './generated-environment/command.js'
import type { GeneratedStaleRemovalApproval, GeneratedStaleRemovalApprovalRequest } from './environment/generated-application/shared.js'
import { personApproveCommand, runUpgrade } from './environment/upgrade-application.js'
import { inspectCodexHookTrust } from './environment/codex-hook-trust.js'
import { loadOperatorPolicy, runResetOperatorApplication, runStacksPruneOperatorApplication, type StacksPruneOperatorSession } from './environment/operator-application.js'
import { beginStacksPrune, type StacksPruneScope } from './environment/stack-inventory-prune.js'
import { runStacksInventory } from './environment/stack-inventory-report.js'
import { runGuardImportApplication } from './environment/application/adopt.js'

import type { WorkApplicationOutcome, WorkApplicationRequest } from './work-orders/application.js'

export interface CliIo {
    stdout: Pick<NodeJS.WriteStream, 'write'>
    stderr: Pick<NodeJS.WriteStream, 'write'>
    stdin?: NodeJS.ReadStream
    answerInitQuestion?: (question: NonNullable<InitResult['question']>) => Promise<string | undefined>
    /** Answers for the person at `cockpit approve` in place of the terminal; undefined stops approve. */
    confirm?: (approval: Approval) => Promise<boolean | undefined>
}

export interface CliRuntime {
    readonly env?: Readonly<Record<string, string | undefined>>
    readonly signal?: AbortSignal
    readonly createReleaseMetadataTransport?: () => ReleaseMetadataTransport
    /** Set only by `cockpit approve` on the step it runs for the person. */
    readonly approving?: Approving
}

export interface CommandOutcome {
    artifact?: string | null
    destination?: string | null
    diagnostics: readonly Diagnostic[]
    evidence?: SetupRefusalEvidence
    result: unknown
    status: number
    fixContext?: FixContext
}

interface WorkCommandInput { readonly configPath: string; readonly request: WorkApplicationRequest; readonly evaluator?: EvaluatorTool }

interface HandlerInputById extends Record<WorkHandlerIdentifier, WorkCommandInput> {
    adopt: Readonly<{ configPath: string; hookScript: string; casesFile: string }>
    approve: Readonly<{ configPath: string }>
    check: GeneratedEnvironmentCommandInput
    'docs-check': Readonly<{ configPath: string }>
    'env-keys': Readonly<{ configPath: string }>
    'guard-prove': Readonly<{ configPath: string; casesPath?: string; realSessions: boolean }>
    'env-schema': Readonly<{ configPath: string; reference: string; replaceFrom?: string }>
    init: InitApplicationInput
    doctor: DoctorCommandInput
    down: DownCommandInput
    exec: Readonly<{ configPath: string; service: string; argv: readonly [string, ...string[]] }>
    ps: Readonly<{ configPath: string }>
    restart: Readonly<{ configPath: string; service: string }>
    rebuild: Readonly<{ configPath: string; service: string }>
    logs: Readonly<{
        configPath: string
        service: string
        since: string
        tail: number
        follow: boolean
        json: boolean
    }>
    preflight: PreflightCommandInput
    reset: ResetCommandInput
    sibling: Readonly<{ operation: 'add'; input: Omit<SiblingAddInput, 'env'> }> | Readonly<{ operation: 'remove'; input: Omit<SiblingRemoveInput, 'env'> }>
    tool: ToolChangeInput
    setup: SetupCommandInput
    session: Readonly<{ configPath: string; argv: readonly [string, ...string[]]; sessionId: string; profiles: readonly string[] }>
    sleep: SleepCommandInput
    stacks: Readonly<{ configPath: string; operation: 'list' | 'prune' }>
    sync: GeneratedEnvironmentCommandInput & Readonly<{
        dryRun?: boolean
        authorizeStaleRemoval?: (
            request: GeneratedStaleRemovalApprovalRequest,
        ) => Promise<GeneratedStaleRemovalApproval | undefined>
    }>
    up: UpCommandInput & Readonly<{ profiles: readonly string[] }>
    upgrade: Readonly<{ configPath: string; version?: string; dryRun: boolean; commit?: boolean; agent?: boolean
        confirm?: (approval: Approval) => Promise<boolean> }>
    use: Omit<UseCommandInput, 'env'>
    pull: Omit<PullCommandInput, 'env'>
}

export type CommandHandlers = {
    [Identifier in HandlerIdentifier]: (
        input: HandlerInputById[Identifier],
    ) => Promise<Identifier extends 'init' ? InitApplicationOutcome : CommandOutcome>
}

interface OperatorResetBinding {
    readonly preview: CommandOutcome
    decide(decision: 'approve' | 'decline'): Promise<CommandOutcome>
}

/**
 * Where `cockpit approve` stands, as "1 of 3", whether the person stopped it on this step, whether they said
 * yes in it, and whether it got far enough that running it again would not redo it. `withConfigChange` marks the
 * upgrade whose yes also covers a waiting cockpit.toml change.
 */
type Approving = { readonly progress: string; readonly withConfigChange?: boolean; stopped: boolean; approved?: boolean; applied?: boolean }

interface OperatorWorkBinding { readonly approval: Approval; approve(): Promise<CommandOutcome> }

export type CliHandlerOverrides = Partial<CommandHandlers> & Readonly<{
    beginOperatorWorkApplication?: (input: WorkCommandInput) => Promise<OperatorWorkBinding | CommandOutcome>
    beginOperatorReset?: (input: ResetCommandInput) => Promise<OperatorResetBinding | CommandOutcome>
    beginStacksPrune?: (input: Readonly<{ configPath: string; scope: StacksPruneScope }>) => Promise<StacksPruneOperatorSession | CommandOutcome>
    // What sync, reset and prune decide by under the one fixed rule, read from cockpit.toml.
    loadPolicy?: typeof loadOperatorPolicy
    scaffoldCompose?: (input: ComposeScaffoldRequest) => Promise<CommandOutcome>
}>

/** A validated `init --scaffold-compose` request: the canonical cockpit root and what to write there. */
export interface ComposeScaffoldRequest {
    readonly root: string
    readonly dir: string
    readonly port: number
    readonly command?: readonly string[]
    readonly with: readonly ScaffoldBackingService[]
}

type OperatorHandlers = Pick<CliHandlerOverrides, 'beginOperatorReset' | 'beginOperatorWorkApplication' | 'beginStacksPrune' | 'loadPolicy'>

// The init command settles the tools a request without --target leaves out before the application runs.
type InitRequestInput = Omit<InitApplicationInput, 'target' | 'tools'> & Partial<Pick<InitApplicationInput, 'target' | 'tools'>>
    & Readonly<{ unattended?: UnattendedInit }>

type HandlerRequest = {
    [Identifier in HandlerIdentifier]: {
        handler: Identifier
        input: Identifier extends 'init' ? InitRequestInput : HandlerInputById[Identifier]
    }
}[HandlerIdentifier]

interface ParsedCommandArguments {
    values: Record<string, string | boolean | (string | boolean)[] | undefined>
    positionals: string[]
}

function setupDiagnostic(code: EnvironmentDiagnostic['code'], message: string, target: string): EnvironmentDiagnostic {
    return { severity: 'error', code, message, target }
}

function setupRefusal(
    code: EnvironmentDiagnostic['code'],
    message: string,
    target: string,
): EnvironmentCommandOutcome<SetupRunContext> {
    return { kind: 'refusal', status: 2, diagnostics: [setupDiagnostic(code, message, target)], result: null }
}

async function loadSetupContext(input: SetupCommandInput): Promise<EnvironmentCommandOutcome<SetupRunContext>> {
    let configPath: string
    let searchEnvironment: Readonly<Record<string, string | undefined>>
    let suppliedExecutable: unknown
    try {
        configPath = input.configPath
        const suppliedEnvironment = input.env
        searchEnvironment = suppliedEnvironment === undefined ? process.env : suppliedEnvironment
        suppliedExecutable = input.gitExecutable
    } catch { // A throwing accessor on caller-supplied input makes it unreadable, which is the refusal's whole cause.
        return setupRefusal(ENVIRONMENT_CODES.SETUP_PATH_TYPE_INVALID, 'setup input is not readable', 'setup')
    }
    const ambient = setupEnvironment(searchEnvironment)
    if (!ambient) {
        return setupRefusal(
            ENVIRONMENT_CODES.SETUP_PATH_TYPE_INVALID,
            'setup environment is not valid bounded data',
            'setup-environment',
        )
    }
    const loaded = await loadCockpitConfig(configPath)
    if (loaded.kind === 'refusal') return loaded
    const supplied = suppliedExecutable === undefined ? undefined : resolvedGitExecutable(suppliedExecutable)
    const executable = suppliedExecutable === undefined
        ? await resolveGitExecutable(searchEnvironment)
        : supplied
            ? { state: 'available' as const, value: supplied }
            : { state: 'unavailable' as const, reason: 'Git executable identity is invalid' }
    if (executable.state === 'unavailable') {
        return setupRefusal(ENVIRONMENT_CODES.SETUP_PATH_TYPE_INVALID, executable.reason, loaded.result.source.path)
    }

    const observedAt = new Date().toISOString()
    const setupCheckout = await observeSetupCheckout({
        source: loaded.result.source,
        cockpitName: loaded.result.config.cockpit.name,
        observedAt,
        env: ambient,
        gitExecutable: executable.value,
    })
    const checkout = await withSetupCheckoutProjection(
        setupCheckout,
        {
            source: loaded.result.source,
            cockpitName: loaded.result.config.cockpit.name,
            evaluatedAt: Date.parse(observedAt),
        },
        consumeSetupCheckoutProjection,
    )
    if (!checkout) {
        const reason = setupCheckout.state === 'failed'
            ? setupCheckout.reason
            : 'setup checkout evidence is unavailable'
        return setupRefusal(ENVIRONMENT_CODES.SETUP_PATH_TYPE_INVALID, reason, loaded.result.source.path)
    }
    if (process.platform !== 'darwin' && process.platform !== 'linux') {
        return setupRefusal(
            ENVIRONMENT_CODES.STATE_ROOT_UNAVAILABLE,
            'state root is unavailable on this platform',
            process.platform,
        )
    }
    const selected = await selectStateRoot({
        platform: process.platform,
        home: ambient.HOME,
        xdgStateHome: ambient.XDG_STATE_HOME,
        checkoutRoots: [checkout.currentCheckoutPath, checkout.mainCheckoutPath],
        cockpitId: checkout.cockpitId,
    })
    if (selected.kind !== 'complete') {
        return setupRefusal(
            selected.kind === 'refusal' ? selected.code : ENVIRONMENT_CODES.STATE_ROOT_UNAVAILABLE,
            selected.kind === 'refusal' ? selected.message : 'state root is unavailable',
            selected.kind === 'refusal' ? selected.target : loaded.result.source.path,
        )
    }
    const currentStackId = stackId({
        cockpitId: checkout.cockpitId,
        checkoutId: checkout.checkoutId,
        variant: { kind: 'shared' },
    })
    const sessionId = randomUUID()
    const confirmedSetupCheckout = await observeSetupCheckout({
        source: loaded.result.source,
        cockpitName: loaded.result.config.cockpit.name,
        observedAt,
        env: ambient,
        gitExecutable: executable.value,
    })
    const issued = await withSetupCheckoutProjection(
        confirmedSetupCheckout,
        {
            source: loaded.result.source,
            cockpitName: loaded.result.config.cockpit.name,
            evaluatedAt: Date.parse(observedAt),
        },
        (projection) => issueSetupRunContext({
            checkout: projection,
            configuration: loaded.result,
            env: gitEnvironment(ambient),
            gitExecutable: executable.value,
            namespace: selected.value,
            observedAt,
            currentCheckoutPath: checkout.currentCheckoutPath,
            mainCheckoutPath: checkout.mainCheckoutPath,
            cockpitId: checkout.cockpitId,
            checkoutId: checkout.checkoutId,
            stackId: currentStackId,
            holderId: holderId({ stackId: currentStackId, checkoutId: checkout.checkoutId, sessionId }),
            sessionId,
            writeInstructionPointers: input.writeInstructionPointers === true,
            writeInstructionFiles: input.writeInstructionFiles === true,
        }),
    )
    if (!issued) {
        const reason = confirmedSetupCheckout.state === 'failed'
            ? confirmedSetupCheckout.reason
            : 'confirmed setup checkout evidence is unavailable'
        return setupRefusal(ENVIRONMENT_CODES.SETUP_PATH_TYPE_INVALID, reason, loaded.result.source.path)
    }
    return issued.kind === 'complete' ? { ...issued, diagnostics: loaded.diagnostics } : issued
}

const defaultSetupAdapters: SetupCommandAdapters = {
    load: loadSetupContext,
    observedAt: () => new Date().toISOString(),
    observeGit: ({ context, sibling }) => observeSetupPath(
        resolve(context.siblingsRoot, sibling.dir),
        context.siblingsRoot,
        context.env,
        context.gitExecutable,
    ),
    planGit: ({ context, sibling, observation }) => planSetup({
        siblingsRoot: context.siblingsRoot,
        sibling,
        observation,
        env: context.env,
        gitExecutable: context.gitExecutable,
    }),
    syncInstructionPointer: synchronizeInstructionPointer,
    syncInstructionFiles: synchronizeSiblingInstructionFiles,
    execute: executePlan,
    observeSource: observeConfigSource,
    withIgnore: async ({ context, siblingIndex, sibling, environmentFileIndex, environmentFile, observedAt }, use) => {
        const siblingRoot = resolve(context.siblingsRoot, sibling.dir)
        const siblingCheckoutId = checkoutId({ checkoutPath: siblingRoot })
        return observeEnvironmentIgnore({
            source: context.source,
            siblingIndex,
            siblingSlug: sibling.slug,
            mainCheckoutPath: context.mainCheckoutPath,
            siblingsRoot: context.siblingsRoot,
            siblingRoot,
            checkoutId: siblingCheckoutId,
            environmentFileIndex,
            environmentFile,
            observedAt,
            env: context.env,
            gitExecutable: context.gitExecutable,
        }, use)
    },
    planSeed: ({ context, sibling, environmentFile }) => planEnvironmentSeed({
        siblingRoot: resolve(context.siblingsRoot, sibling.dir),
        environmentFile,
    }),
    seed: seedEnvironmentInstanceSync,
}

// The budget for one runtime query or command step (a Docker listing, an inspection, a Compose
// config read). Scoped to the stack's own resources, those finish in well under a second even on
// a daemon running a hundred other containers, so ten seconds is ample headroom while a hung
// daemon still fails the step closed quickly. Service starts are bounded by cold_start_seconds instead.
const RUNTIME_STEP_TIMEOUT_MS = 10_000

// down and reset delete, so the daemon is fixed once, before any adapter exists, and every step of
// the command addresses that one daemon.
async function destructiveAdapters(configPath: string, runtime: CliRuntime, sessionId: string) {
    const env = runtime.env ?? process.env
    const daemon = await selectDestructiveDaemon(env, RUNTIME_STEP_TIMEOUT_MS, executeProbe)
    return daemon.kind === 'refusal' ? daemon.adapters : createDestructiveCommandAdapters({
        configPath,
        env,
        sessionId,
        timeoutMs: RUNTIME_STEP_TIMEOUT_MS,
        dockerContext: daemon.dockerContext,
    }, executeProbe)
}

function readAdapters(configPath: string, runtime: CliRuntime, sessionId: string) {
    return createReadCommandAdapters({
        configPath,
        env: runtime.env ?? process.env,
        sessionId,
        timeoutMs: RUNTIME_STEP_TIMEOUT_MS,
        ...(runtime.signal ? { signal: runtime.signal } : {}),
    }, executeProbe, executeForegroundProcess)
}

const STOPPING_HANDLERS: ReadonlySet<string> = new Set(['sleep', 'down', 'reset'])

// Each return is a literal, so the diagnostic inventory captures the fix beside its code.
function unsatisfiedWorkDiagnostic(operation: WorkApplicationRequest['operation'], message: string): Diagnostic {
    if (operation === 'test-run') return { severity: 'error', message,
        code: 'TEST_GATE_UNSATISFIED' satisfies typeof ENVIRONMENT_CODES.TEST_GATE_UNSATISFIED,
        fix: 'the message gives the verdict and its reasons. FAIL: a check a stage ran failed, so fix the product. DEGRADED: start the stack with ./node_modules/@b00dea/cockpit/bin/cockpit.mjs up --config <your cockpit.toml> for a stage that needs it, make a stage command that could not start runnable from the cockpit root, raise testing.stages[].timeout_seconds for a stage that timed out, or declare testing.stages[].select.<kind> for a --select a stage lacks. VOID: stop changing the checkouts and run the gate again. PARTIAL: only the complete gate can PASS, so run it without --select' }
    if (operation === 'browser-drive') return { severity: 'error', message,
        code: 'BROWSER_ROUTE_FINDINGS' satisfies typeof ENVIRONMENT_CODES.BROWSER_ROUTE_FINDINGS,
        fix: 'this run asked for a clean route (--fail-on-findings). Read result.receipt.surfaces[].diagnostics, including excerpt.messages where present: fix the product for each console error, uncaught page error and failed request that matters, then rerun ./node_modules/@b00dea/cockpit/bin/cockpit.mjs browser drive --config <your cockpit.toml> --route <name> --fail-on-findings; third-party traffic never counts' }
    if (operation === 'work-check') return { severity: 'error', message,
        code: 'WORK_CHECK_FAILED' satisfies typeof ENVIRONMENT_CODES.WORK_CHECK_FAILED,
        fix: 'read result.results: fix the product for a check that failed, make one that did not run runnable from the cockpit root, then rerun ./node_modules/@b00dea/cockpit/bin/cockpit.mjs work check --config <your cockpit.toml> --work-order <id>' }
    if (operation === 'work-verify') return { severity: 'error', message,
        code: 'WORK_VERIFY_FAILED' satisfies typeof ENVIRONMENT_CODES.WORK_VERIFY_FAILED,
        fix: 'for an order changed since acceptance, run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs work accept --config <your cockpit.toml> --work-order <id> or revert the change; for a done order without a passing grade, regrade it with work grade; for a decision record that is missing or no longer cites its order, restore it from git or put back its "Work order: <id>" line' }
    return { severity: 'error', message,
        code: 'WORK_GRADE_UNSATISFIED' satisfies typeof ENVIRONMENT_CODES.WORK_GRADE_UNSATISFIED,
        fix: operation === 'grade-criteria'
            ? 'read result.criteria and result.checks: fix the product for an unmet or unclear criterion, make a failed check pass, revert each change outside scope the scope-changes-necessary verdict calls unneeded, then grade again with ./node_modules/@b00dea/cockpit/bin/cockpit.mjs grade --config <your cockpit.toml> --criteria <file>'
            : 'read result.criteria, result.checks and result.outOfScope: fix the product for an unmet or unclear criterion, make a failed check pass, revert each change outside scope the scope-changes-necessary verdict calls unneeded (under [work] grading = "checks", every change outside scope), have a person amend the order when amendments-hold-bar is unmet, then grade again with ./node_modules/@b00dea/cockpit/bin/cockpit.mjs work grade --config <your cockpit.toml> --work-order <id>' }
}

function weakenedTestsDiagnostic(operation: WorkApplicationRequest['operation'], message: string): Diagnostic {
    return { severity: 'error', message,
        code: 'WORK_TEST_WEAKENED' satisfies typeof ENVIRONMENT_CODES.WORK_TEST_WEAKENED,
        fix: operation === 'work-grade'
            ? 'read result.testProtection.findings and the verdict on them: restore each test weakened to make the change pass. Under [work] grading = "independent" the evaluator judged the test changes unjustified in the diff; under "self" or "subagent" your --note names each flagged file and why; under "checks" run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs work acknowledge --config <your cockpit.toml> --work-order <id> --note <why it is not a weakening> for a legitimate change, and a person approves it with `cd <the cockpit root> && npx --no cockpit approve` in a terminal outside the agent; never answer it for them'
            : 'read result.testProtection: restore each deleted, skipped, suppressed or loosened test. A grade without an order has the evaluator judge the test changes; an order records the base they are compared with, and under [work] grading = "checks" a legitimate change is acknowledged with ./node_modules/@b00dea/cockpit/bin/cockpit.mjs work acknowledge --config <your cockpit.toml> --work-order <id> --note <why>, which a person approves with `cd <the cockpit root> && npx --no cockpit approve` in a terminal outside the agent' }
}

type PersonHandler = 'work-accept' | 'work-signoff' | 'work-acknowledge'
const PERSON_HANDLERS: ReadonlySet<string> = new Set<PersonHandler>(['work-accept', 'work-signoff', 'work-acknowledge'])
const isPersonHandler = (handler: string): handler is PersonHandler => PERSON_HANDLERS.has(handler)

// A person's step never completes for an agent: the run records it, and `cockpit approve` asks a person.
function personRequired(handler: PersonHandler, title: string): CommandOutcome {
    return { artifact: null, destination: null, result: { title }, status: 2, diagnostics: [{ severity: 'error', message: `${handler.slice('work-'.length)} is a person's step here, as it would let the agent lower the bar its own work is held to; nothing changed`,
        code: 'WORK_PERSON_REQUIRED' satisfies typeof ENVIRONMENT_CODES.WORK_PERSON_REQUIRED,
        fix: 'this needs a person: they run `cd <the cockpit root> && npx --no cockpit approve` in a terminal outside the agent, which shows the step and asks them; never answer it for them' }] }
}

// A grade by the same tool that did the work is weaker than one by another tool, so it is never silent.
// Only Claude Code and Codex are detected, so a run from any other tool cannot warn.
function sameToolGradeWarnings(value: unknown, env: Readonly<Record<string, string | undefined>>): Diagnostic[] {
    const evaluator = (value as { evaluator?: { tool?: unknown; fallbacks?: readonly { tool: string; message: string }[] } } | null)?.evaluator
    if (!evaluator || evaluator.tool !== runningEvaluatorTool(env)) return []
    if (!evaluator.fallbacks?.length) return [{ severity: 'warning', code: 'EVALUATOR_IS_RUNNING_TOOL' satisfies typeof ENVIRONMENT_CODES.EVALUATOR_IS_RUNNING_TOOL,
        message: `graded by ${EVALUATOR_COMMANDS[evaluator.tool as EvaluatorTool]}, the tool running this command, as a separate process: cockpit read its answer directly, but one tool is judging its own kind of work`,
        fix: 'list a second tool in work.evaluators so another tool grades the work, or accept this as the grade you chose' }]
    return [{ severity: 'warning', code: 'EVALUATOR_FELL_BACK_TO_RUNNING_TOOL' satisfies typeof ENVIRONMENT_CODES.EVALUATOR_FELL_BACK_TO_RUNNING_TOOL,
        message: `graded by ${EVALUATOR_COMMANDS[evaluator.tool as EvaluatorTool]}, the tool running this command, because the others were passed over: ${evaluator.fallbacks.map(row => `${row.tool}: ${row.message}`).join('; ')}`,
        fix: 'install and sign in to the passed-over tool so another tool grades the work, or name the grader you accept with --evaluator <tool>' }]
}

function workCommandOutcome(outcome: WorkApplicationOutcome, env: Readonly<Record<string, string | undefined>>): CommandOutcome {
    if (outcome.kind === 'complete') return { status: 0, result: outcome.value, diagnostics: sameToolGradeWarnings(outcome.value, env) }
    if (outcome.kind === 'unsatisfied') {
        const weakened = outcome.weakening ? [weakenedTestsDiagnostic(outcome.operation, outcome.weakening)] : []
        // A failure that is only test weakening is already stated by its own diagnostic.
        const unsatisfied = weakened.length === 0 || outcome.reason !== '' ? [unsatisfiedWorkDiagnostic(outcome.operation, outcome.reason)] : []
        return { status: 2, result: outcome.value, diagnostics: [...weakened, ...unsatisfied, ...sameToolGradeWarnings(outcome.value, env)] }
    }
    if (outcome.kind === 'interrupted') return { status: 2, result: null, diagnostics: [{ severity: 'error', message: outcome.reason,
        code: 'WORK_GRADE_INTERRUPTED' satisfies typeof ENVIRONMENT_CODES.WORK_GRADE_INTERRUPTED,
        fix: 'a cockpit or machine error ended the grade before it judged the product, so no attempt was spent. The message names that error\'s code and its own fix; follow it, then rerun ./node_modules/@b00dea/cockpit/bin/cockpit.mjs work grade --config <your cockpit.toml> --work-order <id>, or grade --criteria <file> for a grade without an order, and report it if the same error returns' }] }
    return usageOutcome('WORK_APPLICATION_REFUSED', outcome.kind === 'refusal' ? outcome.reason : 'this step needs a person at a terminal')
}

async function configuredWorkApplication(input: WorkCommandInput, runtime: CliRuntime): Promise<WorkApplicationOutcome> {
    const { createConfiguredWorkApplicationComposition } = await import('./work-orders/composition.js')
    const { runWorkApplication } = await import('./work-orders/application.js')
    const configured = await createConfiguredWorkApplicationComposition({ configPath: resolve(input.configPath), env: runtime.env ?? process.env },
        input.evaluator ? { evaluator: input.evaluator } : {})
    return configured.kind === 'refusal' ? { kind: 'refusal', operation: input.request.operation, reason: configured.reason }
        : runWorkApplication(input.request, configured.composition)
}

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

function inheritedSessionId(env: Readonly<Record<string, string | undefined>>): string | null | undefined {
    const value = env.COCKPIT_SESSION_ID
    return value === undefined ? undefined : SESSION_ID.test(value) ? value : null
}

const SESSION_PROCESS = /^([1-9][0-9]{0,9})@(\S+)$/

// A `cockpit session` wrapper exports its own pid and start identity so that an `up` run inside it,
// after a `sleep` there dropped the session's hold, ties the hold it re-adds to the wrapper and
// not to itself. The variable only names a process: the child reads that process's start identity
// again and records the hold only when it matches, so a stale or invented value cannot tie a hold
// to a process the wrapper is not. A hold carries only its own holder's process, and dead-holder
// release removes only the holder whose recorded process is gone, so a forged value cannot end
// another session's hold; reaching that needs its session ID, which already allows `sleep` on it.
// A recorded session also vouches for listeners its descendants hold on the stack's leased ports,
// so the named process must be an ancestor of this command. A forged value naming one of the
// caller's own ancestors, such as its shell, still passes: nothing here tells a wrapper from such
// a process, and the caller could equally write the coordination record.
async function sessionChildHolderProcess(
    env: Readonly<Record<string, string | undefined>>,
): Promise<{ readonly refusal: CommandOutcome } | { readonly refusal?: never; readonly holderProcess?: HolderProcess }> {
    const value = env.COCKPIT_SESSION_PROCESS
    if (value === undefined) return {}
    if (env.COCKPIT_SESSION_ID === undefined) return { refusal: usageOutcome('CLI_USAGE_INVALID',
        'COCKPIT_SESSION_PROCESS is set without COCKPIT_SESSION_ID; only a cockpit session wrapper sets it', 'COCKPIT_SESSION_PROCESS') }
    const match = SESSION_PROCESS.exec(value)
    const pid = Number(match?.[1])
    if (!match || pid > 2_147_483_647 || !isProcessStart(match[2])) return { refusal: usageOutcome('CLI_USAGE_INVALID',
        'COCKPIT_SESSION_PROCESS must be <pid>@<start identity> as a cockpit session wrapper sets it', 'COCKPIT_SESSION_PROCESS') }
    const host = listenerHost(executeProbe)
    const observed = await observeProcessStart(pid, host.process)
    // As for the wrapper's own hold, a start that cannot be confirmed leaves a pid-only hold, which
    // is released only once that pid is gone and never vouches for a listener.
    if (observed.state === 'unknown') return { holderProcess: { pid } }
    if (observed.state === 'absent' || observed.start !== match[2]) return { refusal: usageOutcome('CLI_USAGE_INVALID',
        `the cockpit session that set COCKPIT_SESSION_ID has ended (its process ${pid} is gone); start a new cockpit session or run this outside it`,
        'COCKPIT_SESSION_PROCESS') }
    // A recorded session vouches for its descendants' listeners, so the named process must be one
    // this command runs under. Unreadable ancestry keeps the pid-only hold, which vouches for nothing.
    const ancestry = await observeProcessAncestry({ pid: process.pid, ancestor: { pid, processStart: match[2] }, host })
    if (ancestry === 'unrelated') return { refusal: usageOutcome('CLI_USAGE_INVALID',
        `COCKPIT_SESSION_PROCESS names process ${pid}, which this command does not run under; only a cockpit session wrapper sets it, for the commands it starts`,
        'COCKPIT_SESSION_PROCESS') }
    if (ancestry !== 'ancestor') return { holderProcess: { pid } }
    return { holderProcess: { pid, processStart: match[2] } }
}

function concreteEnvironment(env: Readonly<Record<string, string | undefined>>): Readonly<Record<string, string>> {
    return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined))
}

function teamMetadataOutcome(result: Extract<TeamMetadataResult, { kind: 'refusal' }>): GeneratedEnvironmentCommandOutcome
function teamMetadataOutcome(result: TeamMetadataResult): GeneratedEnvironmentCommandOutcome | undefined
function teamMetadataOutcome(result: TeamMetadataResult): GeneratedEnvironmentCommandOutcome | undefined {
    if (result.kind === 'complete') return undefined
    return refusalOutcome(result.code, result.message, result.target, result.fix)
}

function defaultHandlers(runtime: CliRuntime): Partial<CommandHandlers> {
    const env = runtime.env ?? process.env
    const inherited = inheritedSessionId(env)
    const ordinarySessionId = inherited === undefined ? 'cockpit-cli' : inherited
    const lifecycleAdapters = (configPath: string, sessionId: string, holderProcess?: HolderProcess, profiles: readonly string[] = []) => createLifecycleCommandAdapters({
        configPath,
        env,
        sessionId,
        timeoutMs: RUNTIME_STEP_TIMEOUT_MS,
        ...(holderProcess === undefined ? {} : { holderProcess }),
        activeProfiles: profiles,
    }, executeProbe)
    const healthAdapters = (configPath: string) => createHealthCommandAdapters({
        configPath,
        env,
        timeoutMs: RUNTIME_STEP_TIMEOUT_MS,
    }, executeProbe)
    // The ordinary (non-session) verbs all need a valid session identity and an absolute config path.
    const withSession = <Input extends Readonly<{ configPath: string }>>(
        run: (input: Input, configPath: string, sessionId: string) => Promise<CommandOutcome>,
    ) => async (input: Input): Promise<CommandOutcome> => ordinarySessionId === null
        ? usageOutcome('CLI_USAGE_INVALID', 'COCKPIT_SESSION_ID must be a canonical UUID', 'COCKPIT_SESSION_ID')
        : run(input, resolve(input.configPath), ordinarySessionId)
    const workHandlers: Partial<Pick<CommandHandlers, WorkHandlerIdentifier>> = {}
    for (const command of commands) if (isWorkHandler(command.handler)) {
        workHandlers[command.handler] = async input => workCommandOutcome(await configuredWorkApplication(input, runtime), runtime.env ?? process.env)
    }
    return {
        ...workHandlers,
        init: input => runInitApplication(input, {
            now: () => new Date().toISOString(),
            prepareBootstrap: prepareSelectedBootstrapSurface,
            resumeBootstrap: resumeSelectedBootstrapSurface,
            applyBootstrap: applySelectedBootstrapSurface,
            document: draftFromEstate,
            classifyEstate: input => classifyEstateObservation(input, { observe: observePublicEstate }),
            observeRoot: observeCockpitRoot,
            infer: deriveInferredFacts,
            observeTakeover,
            composeFindings,
            inspectReadiness: input => inspectInitReadiness(input, { env, timeoutMs: RUNTIME_STEP_TIMEOUT_MS, execute: executeProbe }),
            measureMachine: input => measureInitMachine(input, { env, timeoutMs: RUNTIME_STEP_TIMEOUT_MS, execute: executeProbe }),
            proposeGrading: tools => proposeInitGrading(tools, env),
            observeDestination: async ({ path, byteLimit }) => {
                const node = await nodeAuthority()
                const read = node ? await readAnchoredBatches(dirname(path), [
                    { path: basename(path), action: 'read-entry', maxBytes: byteLimit },
                ], node, { execute: executeProbe }) : undefined
                const entry = read?.kind === 'complete' ? read.results[0] : undefined
                if (entry?.kind === 'missing') return { kind: 'absent' }
                if (entry?.kind === 'file') return { kind: 'available', sha256: entry.sha256 }
                return { kind: 'refusal', diagnostics: [{ severity: 'error', code: 'INIT_DESTINATION_UNAVAILABLE',
                    message: 'cockpit.toml could not be authenticated as an absent or bounded regular file', target: path }] }
            },
            validateConfig: loadCockpitConfig,
            synchronize: syncTeamGeneratedEnvironment,
            check: async input => {
                const metadata = teamMetadataOutcome(await validateTeamMetadata(input.configPath))
                return metadata ?? checkGeneratedEnvironment(input)
            },
            preflight: ({ configPath }) => runPreflightApplication({ configPath }, healthAdapters(configPath)),
        }),
        setup: (input) => setupCommand({ ...input, env }, defaultSetupAdapters),
        sync: async ({ authorizeStaleRemoval, ...input }) => {
            return syncTeamGeneratedEnvironment(input, authorizeStaleRemoval ? { authorizeStaleRemoval } : {})
        },
        check: async input => {
            const loaded = await loadCockpitConfig(input.configPath)
            if (loaded.kind !== 'complete') return loaded
            const metadata = teamMetadataOutcome(await validateTeamMetadata(input.configPath))
            if (metadata) return metadata
            // An edit the guards were not regenerated for holds the agent; one that widens them waits for a person.
            const guardChange = await inspectGuardConfigChange(loaded.result.source.path,
                { sha256: loaded.result.source.sha256, config: loaded.result.config })
            // Codex hook trust concerns a Codex user only; a leftover hooks.json of an unlisted Codex is stale, which check reports.
            const [outcome, hookTrust] = await Promise.all([checkGeneratedEnvironment(input),
                loaded.result.config.surfaces.tools.includes('codexcli')
                    ? inspectCodexHookTrust({ root: dirname(resolve(input.configPath)), env, timeoutMs: RUNTIME_STEP_TIMEOUT_MS }, executeProbe) : Promise.resolve([])])
            // Every other command only warns about keys a release removed; check fails, so CI and an upgrade's last step catch them.
            const leftover = loaded.diagnostics.map(row => ({ ...row, severity: 'error' as const }))
            if (leftover.length || guardChange.some(row => row.severity === 'error')) return { kind: 'refusal', status: 2, result: null,
                diagnostics: [...leftover, ...guardChange, ...outcome.diagnostics, ...hookTrust] }
            return { ...outcome, diagnostics: [...guardChange, ...outcome.diagnostics, ...hookTrust], result: outcome.report
                ? outcome.kind === 'complete' ? { ...outcome.result, currentness: outcome.report } : outcome.report
                : outcome.result }
        },
        upgrade: input => runUpgrade({ ...input, env: concreteEnvironment(env) }, { execute: executeProbe, executeForeground: executeForegroundProcess }),
        up: withSession(async (input, configPath, sessionId) => {
            const wrapper = await sessionChildHolderProcess(env)
            if (wrapper.refusal) return wrapper.refusal
            return runUpApplication({ configPath }, lifecycleAdapters(configPath, sessionId, wrapper.holderProcess, input.profiles))
        }),
        sleep: withSession((_input, configPath, sessionId) => runSleepApplication({ configPath }, lifecycleAdapters(configPath, sessionId))),
        session: async (input) => {
            if (inherited === null) return usageOutcome(
                'CLI_USAGE_INVALID', 'COCKPIT_SESSION_ID must be a canonical UUID', 'COCKPIT_SESSION_ID')
            const configPath = resolve(input.configPath)
            const sessionId = input.sessionId
            // Without its start identity the hold is released only once the pid is gone: while the
            // pid runs it may since name another process, so the session runs with that weaker hold.
            const started = await observeProcessStart(process.pid, processHost(executeProbe))
            const sessionEnvironment = { ...env, COCKPIT_SESSION_ID: sessionId,
                COCKPIT_SESSION_PROCESS: started.state === 'present' ? `${process.pid}@${started.start}` : undefined }
            const childEnv = concreteEnvironment(sessionEnvironment)
            const adapters = createLifecycleCommandAdapters({
                configPath,
                env: sessionEnvironment,
                sessionId,
                timeoutMs: RUNTIME_STEP_TIMEOUT_MS,
                holderProcess: { pid: process.pid, ...(started.state === 'present' ? { processStart: started.start } : {}) },
                activeProfiles: input.profiles,
            }, executeProbe)
            return runSessionApplication({ configPath, argv: input.argv, cwd: process.cwd(), env: childEnv }, {
                up: (request) => runUpApplication(request, adapters),
                sleep: (request) => runSleepApplication(request, adapters),
                resolveExecutable: (name) => resolveExecutable(name, sessionEnvironment),
                executeForeground: executeForegroundProcess,
                ...(runtime.signal ? { signal: runtime.signal } : {}),
            })
        },
        down: withSession(async (_input, configPath, sessionId) => runDownApplication({ configPath }, await destructiveAdapters(configPath, runtime, sessionId))),
        reset: withSession(async (_input, configPath, sessionId) => runResetApplication({ configPath }, await destructiveAdapters(configPath, runtime, sessionId))),
        preflight: (input) => {
            const configPath = resolve(input.configPath)
            return runPreflightApplication({ configPath }, healthAdapters(configPath))
        },
        doctor: (input) => {
            const configPath = resolve(input.configPath)
            return runDoctorApplication({ configPath }, {
                ...createHealthCommandAdapters({ configPath, env, timeoutMs: RUNTIME_STEP_TIMEOUT_MS }, executeProbe),
                discoverReleaseFreshness: () => discoverReleaseFreshness({ verb: 'doctor', env,
                    ...(runtime.createReleaseMetadataTransport ? { createTransport: runtime.createReleaseMetadataTransport } : {}) }),
                inspectMcpStartup: servers => observeMcpStartup(servers, env),
            })
        },
        stacks: (input) => runStacksInventory({ configPath: resolve(input.configPath), env }, { execute: executeProbe }),
        'docs-check': (input) => runDocsCheck({ configPath: resolve(input.configPath), env }, { execute: executeProbe }),
        adopt: (input) => runGuardImportApplication({ ...input, configPath: resolve(input.configPath), env }, { execute: executeProbe }),
        'env-keys': (input) => runEnvKeys({ configPath: resolve(input.configPath), env }, { execute: executeProbe }),
        'guard-prove': (input) => runGuardProve({ configPath: resolve(input.configPath), realSessions: input.realSessions, env,
            ...input.casesPath === undefined ? {} : { casesPath: resolve(input.casesPath) } }, { execute: executeProbe }),
        'env-schema': (input) => runEnvSchema({ configPath: resolve(input.configPath), reference: input.reference, ...input.replaceFrom === undefined ? {} : { replaceFrom: input.replaceFrom }, env }, { execute: executeProbe }),
        sibling: (request) => request.operation === 'add'
            ? runSiblingAdd({ ...request.input, env }, { execute: executeProbe })
            : runSiblingRemove({ ...request.input, env }),
        tool: runToolChange,
        use: (input) => runUse({ ...input, env }, { execute: executeProbe }),
        pull: (input) => runPull({ ...input, env }, { execute: executeProbe }),
        logs: withSession((input, configPath, sessionId) => runLogsApplication({ ...input, configPath }, readAdapters(configPath, runtime, sessionId).logs)),
        ps: withSession((_input, configPath, sessionId) => runServicePs({ configPath }, readAdapters(configPath, runtime, sessionId).services)),
        restart: withSession((input, configPath, sessionId) =>
            runServiceRestart({ configPath, service: input.service, verb: 'restart' }, readAdapters(configPath, runtime, sessionId).services)),
        rebuild: withSession((input, configPath, sessionId) =>
            runServiceRestart({ configPath, service: input.service, verb: 'rebuild' }, readAdapters(configPath, runtime, sessionId).services)),
        // A terminal on both ends gets an interactive shell or client; anything else, an agent's
        // captured output included, gets plain streams.
        exec: withSession((input, configPath, sessionId) =>
            runServiceExec({ configPath, service: input.service, argv: input.argv, tty: foregroundTerminal() }, readAdapters(configPath, runtime, sessionId).services)),
    }
}


function commandLines(rows: readonly Readonly<{ name: string; summary: string }>[],
    width = Math.max(...rows.map(row => row.name.length))): string[] {
    return rows.map(row => `  ${row.name.padEnd(width)}  ${row.summary}`)
}

function groupMembers(group: string): readonly CommandDefinition[] {
    return commands.filter(command => command.name.startsWith(`${group} `))
}

// Grouped by stage, with each group as one entry, so a newcomer reads the entry points rather than
// every subcommand; `cockpit <group> --help` lists the rest.
function renderHelp(): string {
    const entries = commands.flatMap(command => {
        const group = commandGroups.find(row => command.name.startsWith(`${row.name} `))
        if (!group) return [{ stage: command.stage, name: command.name, summary: command.summary }]
        if (groupMembers(group.name)[0] !== command) return []
        return [{ stage: command.stage, name: group.name, summary: group.summary }]
    })
    const width = Math.max(...entries.map(entry => entry.name.length))
    const sections = commandStages.map(stage => [`${stage.title}:`,
        ...commandLines(entries.filter(entry => entry.stage === stage.id), width)].join('\n'))
    const groups = commandGroups.map(group => `'cockpit ${group.name} --help'`)
    return ['Usage: cockpit <command> [options]', '', sections.join('\n\n'), '',
        `Run 'cockpit <command> --help' for its options, and ${[groups.slice(0, -1).join(', '), ...groups.slice(-1)].filter(Boolean).join(' or ')} for its subcommands.`, ''].join('\n')
}

function renderGroupHelp(group: Readonly<{ name: string; summary: string }>): string {
    const members = groupMembers(group.name)
    return [`Usage: cockpit ${group.name} <subcommand> [options]`, '', group.summary,
        '', 'Subcommands:', ...commandLines(members.map(member => ({ name: member.name.slice(group.name.length + 1), summary: member.summary }))), '',
        `Run 'cockpit ${group.name} <subcommand> --help' for its options.`, ''].join('\n')
}

function renderCommandHelp(definition: CommandDefinition): string {
    const optionLines = Object.entries(definition.options).map(([name, option]) => {
        const usage = option.type === 'string' ? `--${name} <value>` : `--${name}`
        const fallback = option.default === undefined || option.default === false ? '' : ` (default: ${String(option.default)})`
        return [usage, `${describePublicOption(name)}${fallback}`] as const
    })
    const width = Math.max(...optionLines.map(([usage]) => usage.length), '-h, --help'.length)
    return [`Usage: cockpit ${definition.name} ${definition.usage ?? '[options]'}`, '', definition.summary,
        '', 'Options:',
        ...optionLines.map(([usage, note]) => `  ${usage.padEnd(width)}  ${note}`.trimEnd()),
        `  ${'-h, --help'.padEnd(width)}  Show this help`, ''].join('\n')
}

function renderVersion(): string {
    return `${installedPackageMetadata.name} ${installedPackageMetadata.version} (Node ${installedPackageMetadata.engines.node}; source ${installedPackageMetadata.cockpitSourceRevision})\n`
}

// Repeated --profile values, each in the spelling environment.profiles accepts, or why not.
function composeProfiles(values: readonly string[] | undefined): Readonly<{ profiles: readonly string[] } | { error: string }> {
    const profiles = values ?? []
    const invalid = profiles.find(profile => !ComposeProfileName.safeParse(profile).success)
    if (invalid !== undefined) return { error: `--profile ${JSON.stringify(invalid)} must be a lowercase Compose profile name: letters, digits, '.', '_' and '-', starting with a letter or digit` }
    return { profiles: [...new Set(profiles)] }
}

const namedOnly = (handler: string, positionals: readonly string[]): CommandOutcome | undefined =>
    positionals.length > 0 ? usageOutcome('CLI_USAGE_INVALID', `${handler} accepts named inputs only`) : undefined

const missingConfig = (): CommandOutcome => usageOutcome('CLI_USAGE_INVALID', 'provide --config <file>', '--config')

function usageOutcome(code: string, message: string, target?: string): CommandOutcome {
    return {
        artifact: null,
        destination: null,
        diagnostics: [{ severity: 'error', code, message, target }],
        result: null,
        status: 2,
    }
}

async function executeOutcome(outcome: CommandOutcome): Promise<CommandOutcome> {
    if (!outcome.artifact || !outcome.destination) return outcome
    try {
        await writeFile(outcome.destination, outcome.artifact, { encoding: 'utf8', flag: 'wx' })
        return outcome
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        const diagnostic: Diagnostic = code === 'EEXIST'
            ? {
                severity: 'error',
                code: 'OUTPUT_EXISTS',
                message: 'the output path already exists and was not changed',
                target: outcome.destination,
                fix: 'choose a new path, or move the existing file aside, then retry',
            }
            : {
                severity: 'error',
                code: 'OUTPUT_WRITE_FAILED',
                message: `the resolved output could not be created (${code ?? 'unknown I/O error'})`,
                target: outcome.destination,
            }
        return {
            artifact: null,
            destination: null,
            diagnostics: [...outcome.diagnostics, diagnostic],
            result: null,
            status: 2,
        }
    }
}

function optionCount(args: readonly string[], name: string): number {
    const option = `--${name}`
    return args.filter((arg) => arg === option || arg.startsWith(`${option}=`)).length
}

const ANSWERS_FILE_BYTE_LIMIT = 262_144
const PARSE_ARGS_CODES = ['ERR_PARSE_ARGS_UNKNOWN_OPTION', 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE', 'ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL'] as const

/** The only path init creates outside its root: the previewed dedicated repository, never its parents. */
async function createDedicatedCockpitRoot(path: string, env: Readonly<Record<string, string | undefined>>): Promise<void> {
    try { await mkdir(path, { mode: 0o755 }) }
    catch (error) {
        if (!hasErrorCode(error, 'EEXIST')) throw error
    }
    const status = await lstat(path)
    if (!status.isDirectory() || status.isSymbolicLink() || await realpath(path) !== path) {
        throw new RefusalError(`${path} exists and is not a plain directory`)
    }
    const initialised = await initializeLocalGitRepository({ path, env }, { execute: executeProbe })
    if (initialised.kind === 'refusal') throw new RefusalError(initialised.reason)
}

/** Reads the answers file of an unattended init; without one, init previews or asks at a terminal. */
async function decodeUnattendedInit(values: {
    interactive?: boolean; answers?: string
}): Promise<{ value?: UnattendedInit } | CommandOutcome> {
    const { answers: answersPath } = values
    if (answersPath === undefined) return {}
    if (values.interactive) return usageOutcome('CLI_USAGE_INVALID',
        'init --interactive asks a person; --answers is for a caller without a terminal', '--interactive')
    let answers: Record<string, unknown>
    {
        const path = resolve(answersPath)
        try {
            const read = await readBoundedInput(path)
            if (read.kind === 'too-large' || read.bytes.byteLength > ANSWERS_FILE_BYTE_LIMIT) return usageOutcome('CLI_USAGE_INVALID',
                `--answers file exceeds ${ANSWERS_FILE_BYTE_LIMIT} bytes; replace it with a plain TOML file within that limit and retry`, '--answers')
            let text: string
            try { text = new TextDecoder('utf-8', { fatal: true }).decode(read.bytes) }
            catch { // Fatal decoding throws only for invalid UTF-8, which the message names.
                return usageOutcome('CLI_USAGE_INVALID',
                    `--answers ${path} is not valid UTF-8; replace it with a plain UTF-8 TOML file and retry`, '--answers')
            }
            answers = parseToml(text)
        } catch (error) {
            const cause = error instanceof TomlError ? `invalid TOML at line ${error.line}, column ${error.column}` : errorCause(error)
            return usageOutcome('CLI_USAGE_INVALID',
                `--answers ${path} could not be read as one bounded regular TOML file (${cause}); replace it with a plain TOML file and retry`, '--answers')
        }
    }
    return { value: { answers } }
}

// A one-time write of a plain compose.yml the user then owns; it is not part of the init interview.
async function decodeComposeScaffold(root: string | undefined, extraRoots: readonly string[],
    values: ParsedCommandArguments['values']): Promise<Readonly<{ scaffold: ComposeScaffoldRequest }> | CommandOutcome> {
    const allowed = new Set(['scaffold-compose', 'command', 'port', 'with', 'json'])
    const stray = Object.keys(values).find(name => !allowed.has(name) && values[name] !== undefined && values[name] !== false)
    if (!root || extraRoots.length || stray) return usageOutcome('CLI_USAGE_INVALID',
        `init --scaffold-compose takes one root and only --command, --port, --with and --json${stray ? `, not --${stray}` : ''}`)
    const port = Number(values.port)
    if (typeof values.port !== 'string' || !/^\d{1,5}$/.test(values.port)) return usageOutcome('CLI_USAGE_INVALID',
        'init --scaffold-compose needs --port, the port the app listens on inside its container', '--port')
    const backing = typeof values.with === 'string' ? values.with.split(',').map(name => name.trim()).filter(Boolean) : []
    const unknown = backing.find(name => !Object.hasOwn(SCAFFOLD_BACKING_SERVICES, name))
    if (unknown) return usageOutcome('CLI_USAGE_INVALID',
        `--with names ${JSON.stringify(unknown)}; the scaffold adds only ${Object.keys(SCAFFOLD_BACKING_SERVICES).join(' and ')}`, '--with')
    const command = typeof values.command === 'string' ? values.command.trim().split(/\s+/).filter(Boolean) : undefined
    let absoluteRoot: string
    try { absoluteRoot = await realpath(resolve(root)) }
    catch (error) { return usageOutcome('CLI_USAGE_INVALID', `init root must be an existing directory: ${errorCause(error)}`) }
    return { scaffold: { root: absoluteRoot, dir: String(values['scaffold-compose']), port,
        ...(command?.length ? { command: command } : {}), with: backing as ScaffoldBackingService[] } }
}

async function runComposeScaffold(request: ComposeScaffoldRequest): Promise<CommandOutcome> {
    const { root: absoluteRoot, dir, port, command } = request
    const present = async (name: string) => {
        try { return (await lstat(join(absoluteRoot, dir, name))).isFile() } catch (error) {
            if (hasErrorCode(error, 'ENOENT') || hasErrorCode(error, 'ENOTDIR')) return false
            throw error
        }
    }
    const rendered = renderComposeScaffold({ dir, dockerfile: await present('Dockerfile'), packageJson: await present('package.json'),
        ...(command ? { command } : {}), port, with: request.with })
    if (rendered.kind === 'refusal') return { artifact: null, destination: null, result: null, status: 2,
        diagnostics: [{ severity: 'error', code: 'INIT_SCAFFOLD_INVALID', message: rendered.message, target: '--scaffold-compose', fix: rendered.fix }] }
    const written = await writeComposeScaffold(absoluteRoot, rendered.bytes)
    if (written.kind === 'exists') return { artifact: null, destination: null, result: null, status: 2,
        diagnostics: [{ severity: 'error', code: 'INIT_SCAFFOLD_COMPOSE_EXISTS', target: written.path,
            message: `${written.path} already exists, and the scaffold never replaces a Compose file`,
            fix: 'run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs init <cockpit root> --target <tool>, which proposes the existing Compose file for environment.compose_files' }] }
    const next = `declare ${rendered.portVariable} under [ports.bases]${rendered.volumes.length ? ` and resettable_volumes = ${JSON.stringify(rendered.volumes)} under [environment]` : ''}; ${initCommand({ root: absoluteRoot, target: '<tool>' })} proposes compose_files = ["compose.yml"]`
    return { artifact: `wrote ${written.path}; it is yours to edit, and cockpit never rewrites it. Next: ${next}.\n`, destination: null,
        diagnostics: [], status: 0,
        result: { action: 'scaffolded', path: written.path, service: rendered.service, portVariable: rendered.portVariable, volumes: rendered.volumes } }
}

async function decodeRequest(
    handler: HandlerIdentifier,
    parsed: ParsedCommandArguments,
    runtimeEnv: Readonly<Record<string, string | undefined>>,
): Promise<HandlerRequest | Readonly<{ scaffold: ComposeScaffoldRequest }> | CommandOutcome> {
    if (isWorkHandler(handler)) {
        const values = parsed.values
        if (parsed.positionals.length || typeof values.config !== 'string' || !values.config) {
            return usageOutcome('CLI_USAGE_INVALID', 'work, browser and testing commands require --config and named selectors only')
        }
        const text = (key: string): string | undefined => typeof values[key] === 'string' ? values[key] as string : undefined
        const workOrderId = text('work-order')
        let request: WorkApplicationRequest
        if (handler.startsWith('work-') && handler !== 'work-status' && handler !== 'work-verify' && !workOrderId) {
            return usageOutcome('CLI_USAGE_INVALID', 'provide --work-order <id>', '--work-order')
        }
        if (handler === 'work-status') {
            if (values['work-order'] !== undefined && !workOrderId) return usageOutcome('CLI_USAGE_INVALID', '--work-order requires a bounded identifier')
            request = { operation: handler, ...(workOrderId ? { workOrderId } : {}) }
        } else if (handler === 'work-accept' || handler === 'work-check') request = { operation: handler, workOrderId: workOrderId! }
        else if (handler === 'work-verify') request = { operation: handler }
        else if (handler === 'work-recover') request = { operation: handler, workOrderId: workOrderId!, apply: values.apply === true }
        else if (handler === 'work-note') {
            const note = text('text')
            if (!note) return usageOutcome('CLI_USAGE_INVALID', 'provide --text <note>', '--text')
            if (values.ask === true && values.decision === true) return usageOutcome('CLI_USAGE_INVALID', 'pass at most one of --ask and --decision')
            request = { operation: handler, workOrderId: workOrderId!, text: note, kind: values.ask === true ? 'question' : values.decision === true ? 'decision' : 'note' }
        } else if (handler === 'work-decide') {
            const decision = Number(text('decision')), file = text('record-file'), supersedes = text('supersedes'), reason = text('reason')
            const record = values.record === true || file !== undefined
            if (!Number.isSafeInteger(decision) || decision < 1 || record === (values.none === true)) {
                return usageOutcome('CLI_USAGE_INVALID', 'provide --decision <number> and one of --record, --record-file <path> or --none --reason <why>')
            }
            if (values.record === true && file !== undefined) return usageOutcome('CLI_USAGE_INVALID', 'pass --record to write a new record or --record-file <path> to cite one, not both')
            if (values.none === true && (!reason || supersedes !== undefined)) return usageOutcome('CLI_USAGE_INVALID', '--none needs --reason <why the decision is not lasting> and takes no --supersedes', '--reason')
            if (record && reason !== undefined) return usageOutcome('CLI_USAGE_INVALID', '--reason goes with --none', '--reason')
            request = { operation: handler, workOrderId: workOrderId!, decision, resolution: values.none === true ? { kind: 'none', reason: reason! }
                : { kind: 'record', ...file !== undefined ? { path: file } : {}, ...supersedes !== undefined ? { supersedes } : {} } }
        } else if (handler === 'work-answer') {
            const answer = text('text'), question = Number(text('question'))
            if (!answer || !Number.isSafeInteger(question) || question < 1) return usageOutcome('CLI_USAGE_INVALID', 'provide --question <number> and --text <answer>')
            request = { operation: handler, workOrderId: workOrderId!, question, text: answer }
        } else if (handler === 'work-acknowledge' || handler === 'work-retry') {
            const note = text('note')
            if (!note) return usageOutcome('CLI_USAGE_INVALID', handler === 'work-retry' ? 'provide --note <the root cause of the failed attempts>' : 'provide --note <why this change to the tests is not a weakening>', '--note')
            request = { operation: handler, workOrderId: workOrderId!, note }
        } else if (handler === 'work-grade') {
            const verdict = text('verdict'), note = text('note')
            if (verdict !== undefined && verdict !== 'met' && verdict !== 'unmet') return usageOutcome('CLI_USAGE_INVALID', '--verdict is met or unmet', '--verdict')
            if (verdict !== undefined && text('evaluator') !== undefined) return usageOutcome('CLI_USAGE_INVALID', '--evaluator picks the process cockpit starts to grade, so it cannot accompany a submitted --verdict', '--evaluator')
            request = { operation: handler, workOrderId: workOrderId!, ...(verdict ? { verdict } : {}), ...(note ? { note } : {}), ...(values['from-subagent'] === true ? { fromSubagent: true } : {}) }
        } else if (handler === 'work-signoff') {
            if (values.partial === true && values.abandon === true) return usageOutcome('CLI_USAGE_INVALID', 'pass at most one of --partial and --abandon')
            const note = text('note')
            request = { operation: handler, workOrderId: workOrderId!, close: values.partial === true ? 'partial' : values.abandon === true ? 'abandoned' : 'done', ...(note ? { note } : {}) }
        } else if (handler === 'grade-criteria') {
            const criteriaFile = text('criteria')
            if (!criteriaFile) return usageOutcome('CLI_USAGE_INVALID', 'provide --criteria <file inside the repository>', '--criteria')
            // A path is read from the cockpit root; an absolute path inside it is the same file spelled differently.
            const inside = relative(dirname(resolve(values.config)), resolve(dirname(resolve(values.config)), criteriaFile))
            if (inside === '' || inside === '..' || inside.startsWith('../') || isAbsolute(inside)) return usageOutcome('CLI_USAGE_INVALID',
                `--criteria ${JSON.stringify(criteriaFile)} must be a file inside the repository; pass a path under ${dirname(resolve(values.config))}`, '--criteria')
            request = { operation: handler, criteriaFile: inside }
        } else if (handler === 'test-run') {
            const gate = text('gate')
            if (!gate) return usageOutcome('CLI_USAGE_INVALID', 'provide --gate <gate id>', '--gate')
            let select: Extract<WorkApplicationRequest, { operation: 'test-run' }>['select']
            if (values.select !== undefined) {
                const selector = text('select'), separator = selector?.indexOf(':') ?? -1
                const kind = selector?.slice(0, separator), value = selector?.slice(separator + 1)
                if (!value || kind !== 'spec' && kind !== 'file' && kind !== 'test' && kind !== 'route') return usageOutcome('CLI_USAGE_INVALID', '--select requires spec|file|test|route:<value>')
                select = { kind, value }
            }
            request = { operation: handler, gate, ...(select ? { select } : {}) }
        } else {
            const role = text('role')
            if (values.role !== undefined && !role) return usageOutcome('CLI_USAGE_INVALID', '--role requires a bounded identifier')
            const route = text('route')
            if (values.route !== undefined && !route) return usageOutcome('CLI_USAGE_INVALID', '--route requires a declared route name or path', '--route')
            request = { operation: handler as 'browser-drive' | 'browser-screenshot', ...(role ? { role } : {}), ...(route ? { route } : {}), ...(values['fail-on-findings'] === true ? { failOnFindings: true } : {}) }
        }
        const { captureWorkApplicationRequest } = await import('./work-orders/application.js')
        const captured = captureWorkApplicationRequest(request)
        if (!captured) return usageOutcome('CLI_USAGE_INVALID', 'work, browser and testing commands require bounded selectors of the declared kind')
        const evaluator = text('evaluator')
        if (evaluator !== undefined && !Object.hasOwn(EVALUATOR_COMMANDS, evaluator)) {
            return usageOutcome('CLI_USAGE_INVALID', `--evaluator is one of ${Object.keys(EVALUATOR_COMMANDS).join(', ')}`, '--evaluator')
        }
        return { handler, input: { configPath: values.config, request: captured, ...(evaluator ? { evaluator: evaluator as EvaluatorTool } : {}) } }
    }
    if (handler === 'init') {
        const [explicitRoot, ...extraRoots] = parsed.positionals
        if (parsed.values['scaffold-compose'] !== undefined) return decodeComposeScaffold(explicitRoot, extraRoots, parsed.values)
        // A bare `cockpit init` sets up the current directory; without --target the init command settles the tools.
        const root = explicitRoot ?? '.'
        const scaffoldOnly = ['command', 'port', 'with'].find(name => parsed.values[name] !== undefined)
        if (scaffoldOnly) return usageOutcome('CLI_USAGE_INVALID', `--${scaffoldOnly} belongs to --scaffold-compose`, `--${scaffoldOnly}`)
        // `--target a,b` chooses several tools; the first is the one whose setup skill init publishes
        // before the interview. One comma list rather than a repeated flag keeps the guard's
        // single-value grammar for --target.
        const tools = typeof parsed.values.target === 'string' ? parsed.values.target.split(',') : undefined
        if (extraRoots.length || tools === undefined && parsed.values.target !== undefined || tools && (!tools.every(tool => SURFACE_TARGETS.some(value => value === tool))
            || new Set(tools).size !== tools.length)) {
            return usageOutcome('CLI_USAGE_INVALID', `init takes at most one root (default: the current directory) and --target with one or more distinct tools, comma-separated: ${SURFACE_TARGETS.join('|')} (default: those of ${DEFAULT_SURFACE_TOOLS.join(',')} on PATH)`)
        }
        if (tools && !tools.some(tool => isGuardSurfaceTarget(tool))) {
            return usageOutcome('CLI_USAGE_INVALID', `--target must include a tool cockpit has a guard for (${GUARD_SURFACE_TARGETS.join(', ')})`, '--target')
        }
        const named = tools ? { target: tools[0] as SurfaceTarget, tools: tools as SurfaceTarget[] } : {}
        const absoluteRoot = resolve(root)
        try {
            if (await realpath(absoluteRoot) !== absoluteRoot) return usageOutcome('CLI_USAGE_INVALID', 'init root must name its canonical directory')
        } catch (error) { return usageOutcome('CLI_USAGE_INVALID', `init root must be an existing canonical directory: ${errorCause(error)}`) }
        if (process.platform !== 'darwin' && process.platform !== 'linux') {
            return usageOutcome('CLI_USAGE_INVALID', 'init supports macOS and Linux state ownership')
        }
        const resetField = parsed.values['reset-answer']
        const acceptedReset = parsed.values['accept-reset']
        if (resetField !== undefined || acceptedReset !== undefined) {
            if (typeof resetField !== 'string' || !isRecordedAnswerField(resetField) || acceptedReset !== undefined
                    && (typeof acceptedReset !== 'string' || !/^[a-f0-9]{64}$/.test(acceptedReset))) {
                return usageOutcome('CLI_USAGE_INVALID', '--reset-answer requires one recorded field; --accept-reset requires its printed sha256 digest')
            }
            if (parsed.values.interactive || parsed.values.answers !== undefined) {
                return usageOutcome('CLI_USAGE_INVALID', '--reset-answer is a standalone preview or exact acceptance operation')
            }
            return { handler, input: { root: absoluteRoot, ...named,
                accepted: false, sessionId: randomUUID(), platform: process.platform, home: runtimeEnv.HOME,
                ...(runtimeEnv.XDG_STATE_HOME ? { xdgStateHome: runtimeEnv.XDG_STATE_HOME } : {}),
                resetAnswer: { field: resetField, ...(typeof acceptedReset === 'string'
                    ? { acceptedPreviewSha256: acceptedReset } : {}) } } }
        }
        const unattended = await decodeUnattendedInit(parsed.values as { interactive?: boolean; answers?: string })
        if ('status' in unattended) return unattended
        return { handler, input: { root: absoluteRoot, ...named,
            accepted: false, sessionId: randomUUID(), platform: process.platform, home: runtimeEnv.HOME,
            ...(runtimeEnv.XDG_STATE_HOME ? { xdgStateHome: runtimeEnv.XDG_STATE_HOME } : {}),
            ...(unattended.value ? { unattended: unattended.value } : {}) } }
    }
    if (handler === 'setup') {
        const values = parsed.values as { config?: string; json?: boolean; 'write-instruction-pointers'?: boolean; 'write-instruction-files'?: boolean }
        if (parsed.positionals.length > 0) {
            return usageOutcome(ENVIRONMENT_CODES.SETUP_POSITIONAL_UNSUPPORTED, 'setup accepts named inputs only')
        }
        if (!values.config) return usageOutcome(ENVIRONMENT_CODES.SETUP_CONFIG_REQUIRED, 'provide --config <file>', '--config')
        return { handler, input: { configPath: values.config,
            ...(values['write-instruction-pointers'] === true ? { writeInstructionPointers: true } : {}),
            ...(values['write-instruction-files'] === true ? { writeInstructionFiles: true } : {}) } }
    }

    if (handler === 'sync') {
        const values = parsed.values as { config?: string; 'dry-run'?: boolean; 'bind-worktree'?: boolean }
        if (parsed.positionals.length > 0) return usageOutcome('CLI_USAGE_INVALID', 'sync accepts named inputs only')
        if (!values.config) return missingConfig()
        if (values['bind-worktree'] === true && values['dry-run'] === true) return usageOutcome('CLI_USAGE_INVALID', 'sync --bind-worktree writes no tracked file, so it has no dry run')
        return { handler, input: { configPath: values.config, ...(values['dry-run'] === true ? { dryRun: true } : {}),
            ...(values['bind-worktree'] === true ? { bindWorktree: true } : {}) } }
    }

    if (handler === 'approve') {
        const values = parsed.values as { config?: string }
        return namedOnly(handler, parsed.positionals) ?? { handler, input: { configPath: values.config ?? 'cockpit.toml' } }
    }

    if (handler === 'upgrade') {
        const values = parsed.values as { config?: string; 'dry-run'?: boolean; commit?: boolean }
        if (parsed.positionals.length > 1) return usageOutcome('CLI_USAGE_INVALID', 'upgrade accepts at most one version')
        if (!values.config) return missingConfig()
        return { handler, input: { configPath: values.config, dryRun: values['dry-run'] === true, ...values.commit === true ? { commit: true } : {},
            ...(parsed.positionals[0] === undefined ? {} : { version: parsed.positionals[0] }) } }
    }

    if (handler === 'session') {
        const values = parsed.values as { config?: string; profile?: string[] }
        const [command, ...argv] = parsed.positionals
        if (!values.config) return missingConfig()
        const composed = composeProfiles(values.profile)
        if ('error' in composed) return usageOutcome('CLI_USAGE_INVALID', composed.error, '--profile')
        const { profiles } = composed
        if (!command) return usageOutcome('CLI_USAGE_INVALID', 'session requires a command after --', 'session')
        const inherited = inheritedSessionId(runtimeEnv)
        if (inherited === null) return usageOutcome(
            'CLI_USAGE_INVALID', 'COCKPIT_SESSION_ID must be a canonical UUID', 'COCKPIT_SESSION_ID')
        if (inherited !== undefined) return usageOutcome(
            'CLI_USAGE_INVALID', 'session cannot be nested inside another supervised session', 'session')
        return { handler, input: { configPath: values.config, argv: [command, ...argv], sessionId: randomUUID(), profiles } }
    }

    if (handler === 'up') {
        const values = parsed.values as { config?: string; profile?: string[] }
        if (parsed.positionals.length > 0) return usageOutcome('CLI_USAGE_INVALID', 'up accepts named inputs only')
        if (!values.config) return missingConfig()
        const composed = composeProfiles(values.profile)
        if ('error' in composed) return usageOutcome('CLI_USAGE_INVALID', composed.error, '--profile')
        const { profiles } = composed
        return { handler, input: { configPath: values.config, profiles } }
    }

    if (handler === 'ps' || handler === 'restart' || handler === 'rebuild' || handler === 'exec') {
        const values = parsed.values as { config?: string; service?: string }
        if (!values.config) return missingConfig()
        if (handler === 'ps') return namedOnly(handler, parsed.positionals) ?? { handler, input: { configPath: values.config } }
        if (!values.service) return usageOutcome('CLI_USAGE_INVALID', 'provide --service <name>', '--service')
        if (handler === 'exec') {
            const [command, ...argv] = parsed.positionals
            if (!command) return usageOutcome('CLI_USAGE_INVALID', 'exec requires a command after --', 'exec')
            return { handler, input: { configPath: values.config, service: values.service, argv: [command, ...argv] } }
        }
        return namedOnly(handler, parsed.positionals) ?? { handler, input: { configPath: values.config, service: values.service } }
    }

    if (handler === 'check' || handler === 'sleep' || handler === 'down' || handler === 'reset'
        || handler === 'preflight' || handler === 'doctor' || handler === 'docs-check' || handler === 'env-keys') {
        const values = parsed.values as { config?: string; json?: boolean }
        return namedOnly(handler, parsed.positionals) ?? (values.config ? { handler, input: { configPath: values.config } } as HandlerRequest : missingConfig())
    }

    if (handler === 'adopt') {
        const values = parsed.values as { config?: string; 'import-guard'?: string; cases?: string }
        if (!values.config) return missingConfig()
        if (!values['import-guard'] || !values.cases) return usageOutcome('CLI_USAGE_INVALID', 'provide --import-guard <hook program> and --cases <file>', '--import-guard')
        return namedOnly(handler, parsed.positionals) ?? { handler, input: { configPath: values.config, hookScript: resolve(values['import-guard']), casesFile: resolve(values.cases) } }
    }

    if (handler === 'guard-prove') {
        const values = parsed.values as { config?: string; cases?: string; 'real-sessions'?: boolean }
        if (!values.config) return missingConfig()
        return namedOnly(handler, parsed.positionals) ?? { handler, input: { configPath: values.config, realSessions: values['real-sessions'] === true,
            ...values.cases === undefined ? {} : { casesPath: values.cases } } }
    }

    if (handler === 'env-schema') {
        const values = parsed.values as { config?: string; path?: string; 'replace-from'?: string }
        if (!values.config) return missingConfig()
        if (!values.path) return usageOutcome('CLI_USAGE_INVALID', 'provide --path <slug>:<relative directory> for a sibling\'s schema, or --path . for the cockpit root\'s; the file name .env.schema may be appended', '--path')
        // A reference that names no schema passes through as written, and env schema refuses it by name.
        const reference = schemaFileReference(values.path) ?? values.path
        return namedOnly(handler, parsed.positionals) ?? { handler, input: { configPath: values.config, reference, ...values['replace-from'] === undefined ? {} : { replaceFrom: values['replace-from'] } } }
    }

    if (handler === 'logs') {
        const values = parsed.values as {
            config?: string
            service?: string
            tail?: string
            since?: string
            follow?: boolean
            json?: boolean
        }
        if (parsed.positionals.length > 0) return usageOutcome('CLI_USAGE_INVALID', 'logs accepts named inputs only')
        if (!values.config) return missingConfig()
        if (!values.service) return usageOutcome('CLI_USAGE_INVALID', 'provide --service <name>', '--service')
        const tail = Number(values.tail)
        if (!Number.isSafeInteger(tail) || tail < 1 || tail > 10_000) {
            return usageOutcome('CLI_USAGE_INVALID', '--tail must be an integer from 1 through 10000', '--tail')
        }
        if (!values.since) return usageOutcome('CLI_USAGE_INVALID', '--since requires a non-empty value', '--since')
        return {
            handler,
            input: {
                configPath: values.config,
                service: values.service,
                tail,
                since: values.since,
                follow: values.follow === true,
                json: values.json === true,
            },
        }
    }

    if (handler === 'stacks') {
        const values = parsed.values as { config?: string; apply?: boolean }
        const [operation, ...extra] = parsed.positionals
        if (operation !== undefined && operation !== 'prune' || extra.length > 0) {
            return usageOutcome('CLI_USAGE_INVALID', `stacks takes no operation, or prune: ${cockpitCommand('stacks')}, or ${cockpitCommand('stacks prune', { args: '[--apply]' })}`)
        }
        if (operation === undefined && values.apply) {
            return usageOutcome('CLI_USAGE_INVALID', '--apply belongs to stacks prune; stacks alone only lists', '--apply')
        }
        if (!values.config) return missingConfig()
        return { handler, input: { configPath: values.config, operation: operation === 'prune' ? 'prune' : 'list' } }
    }

    if (handler === 'sibling') {
        const values = parsed.values as { config?: string; create?: boolean; from?: string; remote?: string; dir?: string; var?: string; purpose?: string; mount?: string; 'instruction-pointer'?: boolean }
        const [operation, slug, ...extra] = parsed.positionals
        const shape = './node_modules/@b00dea/cockpit/bin/cockpit.mjs sibling add <slug> --config <your cockpit.toml> [--create | --from <path> | --remote <url>] [--dir <relative dir>] [--var <NAME>] [--purpose "<text>"] [--mount <always|none|profile:NAME>] [--instruction-pointer], or ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sibling remove <slug> --config <your cockpit.toml>'
        if ((operation !== 'add' && operation !== 'remove') || !slug || extra.length > 0) {
            return usageOutcome('CLI_USAGE_INVALID', `sibling requires an operation and one slug: ${shape}`)
        }
        if (!values.config) return missingConfig()
        if (operation === 'remove') {
            const stray = ['create', 'from', 'remote', 'dir', 'var', 'purpose', 'mount', 'instruction-pointer'].find((name) => (values as Record<string, unknown>)[name] !== undefined && (values as Record<string, unknown>)[name] !== false)
            if (stray) return usageOutcome('CLI_USAGE_INVALID', `sibling remove takes only --config and --json; --${stray} belongs to sibling add`, `--${stray}`)
            return { handler, input: { operation, input: { configPath: values.config, slug } } }
        }
        return { handler, input: { operation, input: {
            configPath: values.config, slug, create: values.create === true,
            ...(values.from === undefined ? {} : { from: values.from }), ...(values.remote === undefined ? {} : { remote: values.remote }),
            ...(values.dir === undefined ? {} : { dir: values.dir }), ...(values.var === undefined ? {} : { varName: values.var }),
            ...(values.purpose === undefined ? {} : { purpose: values.purpose }),
            ...(values.mount === undefined ? {} : { mount: values.mount }),
            ...(values['instruction-pointer'] === true ? { instructionPointer: true } : {}),
        } } }
    }

    if (handler === 'use') {
        const values = parsed.values as { config?: string; clear?: boolean }
        const [slug, checkout, ...extra] = parsed.positionals
        const shape = './node_modules/@b00dea/cockpit/bin/cockpit.mjs use <slug> <checkout> --config <your cockpit.toml>, or ./node_modules/@b00dea/cockpit/bin/cockpit.mjs use <slug> --clear --config <your cockpit.toml>'
        if (!slug || extra.length > 0 || (checkout === undefined) === (values.clear !== true)) {
            return usageOutcome('CLI_USAGE_INVALID', `use takes a sibling slug and either one checkout directory or --clear: ${shape}`)
        }
        if (!values.config) return missingConfig()
        return { handler, input: { configPath: values.config, slug, clear: values.clear === true,
            ...(checkout === undefined ? {} : { checkout: resolve(checkout) }) } }
    }

    if (handler === 'pull') {
        const values = parsed.values as { config?: string }
        if (parsed.positionals.length > 0) return usageOutcome('CLI_USAGE_INVALID', 'pull accepts named inputs only')
        if (!values.config) return missingConfig()
        return { handler, input: { configPath: values.config } }
    }

    const values = parsed.values as { config?: string; 'dry-run'?: boolean }
    const [operation, tool, ...extra] = parsed.positionals
    if ((operation !== 'add' && operation !== 'remove') || !tool || extra.length > 0) {
        return usageOutcome('CLI_USAGE_INVALID', `tool requires an operation and one tool: ./node_modules/@b00dea/cockpit/bin/cockpit.mjs tool add|remove <${SURFACE_TARGETS.join('|')}> --config <your cockpit.toml> [--dry-run]`)
    }
    if (!values.config) return missingConfig()
    return { handler, input: { operation, configPath: values.config, tool, dryRun: values['dry-run'] === true } }
}

type InvocationOptions = { readonly interactive: boolean; readonly apply?: boolean; readonly json: boolean; readonly ci: string | undefined;
    readonly env: Readonly<Record<string, string | undefined>>; readonly argv: readonly string[]
    /** Where `cockpit approve` stands, on the run it makes for a person; absent on every other run. */
    readonly approving?: Approving }

// `sibling` nests its arguments under the operation it runs; every other configured command carries
// configPath at the top of its input.
function requestConfigPath(request: HandlerRequest): string | undefined {
    const input: unknown = request.handler === 'sibling' ? request.input.input : request.input
    return input !== null && typeof input === 'object' && 'configPath' in input && typeof input.configPath === 'string' ? input.configPath : undefined
}

// Printed remedies name a configuration placeholder; every outcome of a configured command binds it
// to the path this invocation was given, not only the outcomes whose handler built a fix context.
async function invokeHandler(
    request: HandlerRequest,
    handlers: Partial<CommandHandlers>,
    operators: OperatorHandlers,
    options: InvocationOptions,
    io: CliIo,
): Promise<CommandOutcome> {
    const outcome = await dispatchHandler(request, handlers, operators, options, io)
    const configured = requestConfigPath(request)
    if (configured === undefined) return outcome
    const configPath = resolve(configured)
    return { ...outcome, fixContext: outcome.fixContext
        ? { ...outcome.fixContext, resolvedConfigPath: outcome.fixContext.resolvedConfigPath ?? configPath }
        : { resolvedConfigPath: configPath, generatedTargets: [] } }
}

async function dispatchHandler(
    request: HandlerRequest,
    handlers: Partial<CommandHandlers>,
    operators: OperatorHandlers,
    options: InvocationOptions,
    io: CliIo,
): Promise<CommandOutcome> {
    const unavailable = (): CommandOutcome => usageOutcome(
        'CLI_INTERNAL_ERROR',
        `the "${request.handler}" command is unavailable`,
        request.handler,
    )
    // Only a run `cockpit approve` makes for a person asks; every other run leaves the step waiting.
    const approving = options.approving
    const confirm = approving === undefined ? undefined : async (approval: Approval) => {
        const answer = io.confirm ? await io.confirm(approval) : await askApproval(io, approval, approving.progress)
        // A stop declines this step, so nothing is applied, and tells approve to keep it and the rest.
        if (answer === undefined) approving.stopped = true
        if (answer === true) approving.approved = true
        return answer === true
    }
    if (isWorkHandler(request.handler) && 'request' in request.input) {
        if (isPersonHandler(request.handler)) {
            const opened = await operators.beginOperatorWorkApplication?.(request.input)
            if (!opened) return unavailable()
            if (!('approve' in opened)) return opened
            if (!confirm) return personRequired(request.handler, opened.approval.title)
            return await confirm(opened.approval) ? opened.approve() : { status: EXIT_CODES.cancelled, diagnostics: [], result: null }
        }
        const handler = handlers[request.handler]
        return handler?.(request.input) ?? unavailable()
    }
    if (request.handler === 'init') return runInitOperatorCommand(request.input, { ...options, unattended: request.input.unattended }, {
        terminal: io.answerInitQuestion !== undefined
            || io.stdin?.isTTY === true && 'isTTY' in io.stdout && io.stdout.isTTY === true,
        writeArtifact: (destination, artifact) => writeFile(destination, artifact, { flag: 'wx', mode: 0o600 }),
        createCockpitRoot: path => createDedicatedCockpitRoot(path, options.env),
        tools: { propose: () => proposeInitTools(options.env), parse: parseSurfaceTools },
        chooseCockpitRoot: async question => {
            if (!io.stdin) return undefined
            io.stderr.write(renderHumanValue(question))
            const prompt = createInterface({ input: io.stdin, output: io.stderr as NodeJS.WritableStream, terminal: true })
            try { return (await prompt.question(`Where does the cockpit live? Type ${question.options.map(row => row.answer === question.recommended ? `${row.answer} (recommended)` : row.answer).join(' or ')}: `)).trim().replace(/ \(recommended\)$/, '') } finally { prompt.close() }
        },
        answerQuestion: async question => {
            if (io.answerInitQuestion) return io.answerInitQuestion(question)
            if (!io.stdin) return undefined
            io.stderr.write(renderHumanValue(question))
            const prompt = createInterface({ input: io.stdin, output: io.stderr as NodeJS.WritableStream, terminal: true })
            try { return await prompt.question(`Enter a JSON value for ${question.field} (strings need quotes): `) } finally { prompt.close() }
        },
    }, handlers.init ?? (async () => refusalOutcome('INIT_UNAVAILABLE', 'init application is unavailable')))
    if (request.handler === 'setup') return handlers.setup?.(request.input) ?? unavailable()
    if (request.handler === 'sync') return runSyncOperatorCommand(request.input, confirm, handlers.sync ?? (async () => unavailable()), operators.loadPolicy ?? loadOperatorPolicy)
    if (request.handler === 'check') return handlers.check?.(request.input) ?? unavailable()
    if (request.handler === 'docs-check') return handlers['docs-check']?.(request.input) ?? unavailable()
    if (request.handler === 'env-keys') return handlers['env-keys']?.(request.input) ?? unavailable()
    if (request.handler === 'adopt') return handlers.adopt?.(request.input) ?? unavailable()
    if (request.handler === 'guard-prove') return handlers['guard-prove']?.(request.input) ?? unavailable()
    if (request.handler === 'env-schema') return handlers['env-schema']?.(request.input) ?? unavailable()
    // A person at approve answers the install; every other run, a person's or an agent's, leaves it for them.
    if (request.handler === 'upgrade') {
        let failed: CommandOutcome | undefined
        // A --commit asks a second time, after the install; the cockpit.toml change belongs to the first yes.
        let changeWaits = approving?.withConfigChange === true
        const ask = confirm && (async (approval: Approval) => {
            if (!changeWaits) return confirm(approval)
            changeWaits = false
            const answer = await confirmUpgradeWithConfigChange(request.input.configPath, approval, confirm,
                handlers.sync ?? (async () => unavailable()), operators.loadPolicy ?? loadOperatorPolicy)
            if (typeof answer === 'boolean') return answer
            failed = answer
            return false
        })
        const outcome = await handlers.upgrade?.({ ...request.input, ...ask ? { confirm: ask } : {} })
        if (failed) return failed
        // Past the install, a rerun finds the release current and reruns nothing, so only a failed install is worth retrying.
        if (approving && outcome && !outcome.diagnostics.some(row => row.code === ENVIRONMENT_CODES.UPGRADE_INSTALL_FAILED)) approving.applied = true
        return outcome ?? unavailable()
    }
    if (request.handler === 'up') return handlers.up?.(request.input) ?? unavailable()
    if (request.handler === 'sleep') return handlers.sleep?.(request.input) ?? unavailable()
    if (request.handler === 'session') return handlers.session?.(request.input) ?? unavailable()
    if (request.handler === 'down') return handlers.down?.(request.input) ?? unavailable()
    if (request.handler === 'reset') return runResetOperatorApplication(request.input, { person: confirm !== undefined, apply: options.apply }, {
        policy: operators.loadPolicy ?? loadOperatorPolicy,
        preview: handlers.reset ?? (async () => unavailable()),
        begin: operators.beginOperatorReset ?? (async () => operatorRefusal('a person\'s reset is unavailable')),
        confirm: async preview => confirm !== undefined && confirm(resetApproval(preview)),
    })
    if (request.handler === 'preflight') return handlers.preflight?.(request.input) ?? unavailable()
    if (request.handler === 'doctor') return handlers.doctor?.(request.input) ?? unavailable()
    if (request.handler === 'logs') return handlers.logs?.(request.input) ?? unavailable()
    if (request.handler === 'ps') return handlers.ps?.(request.input) ?? unavailable()
    if (request.handler === 'restart') return handlers.restart?.(request.input) ?? unavailable()
    if (request.handler === 'rebuild') return handlers.rebuild?.(request.input) ?? unavailable()
    if (request.handler === 'exec') return handlers.exec?.(request.input) ?? unavailable()
    if (request.handler === 'stacks') {
        if (request.input.operation === 'list') return handlers.stacks?.(request.input) ?? unavailable()
        return runStacksPruneOperatorApplication({ configPath: request.input.configPath }, { person: confirm !== undefined, apply: options.apply }, {
            policy: operators.loadPolicy ?? loadOperatorPolicy,
            begin: operators.beginStacksPrune ?? (async () => unavailable()),
            confirm: async preview => confirm !== undefined && confirm({ title: 'Remove orphaned stacks',
                why: 'this removes these stacks and their data, and it cannot be undone',
                details: humanDetails({ stacks: (preview.result as { stacks?: unknown } | null)?.stacks, stateFolders: (preview.result as { stateFolders?: unknown } | null)?.stateFolders }) }),
        })
    }
    if (request.handler === 'sibling') return handlers.sibling?.(request.input) ?? unavailable()
    if (request.handler === 'tool') return handlers.tool?.(request.input) ?? unavailable()
    if (request.handler === 'use') return handlers.use?.(request.input) ?? unavailable()
    if (request.handler === 'pull') return handlers.pull?.(request.input) ?? unavailable()
    return unavailable()
}

/**
 * A person's one yes to an upgrade and to the cockpit.toml change waiting beside it, or why this version could not apply
 * that change after the yes. The sync an upgrade ends with runs in the new version's process, which asks nobody and
 * refuses a change that widens what agents may do, so this version's sync applies what the person read before the install.
 * A change that needs no yes, or that this version cannot show, is left to the upgrade's sync.
 */
async function confirmUpgradeWithConfigChange(configPath: string, upgrade: Approval, confirm: (approval: Approval) => Promise<boolean>,
    sync: Parameters<typeof runSyncOperatorCommand>[2], policy: typeof loadOperatorPolicy): Promise<boolean | CommandOutcome> {
    let answer: boolean | undefined
    const outcome = await runSyncOperatorCommand({ configPath, dryRun: false },
        async change => answer = await confirm({ ...upgrade, details: [...upgrade.details, `first applies the cockpit.toml change: ${change.why}`, ...change.details] }),
        async input => input.dryRun !== true && answer === undefined ? { status: 0, diagnostics: [], result: null } : sync(input), policy)
    if (answer !== undefined) return answer && outcome.status !== 0 ? { artifact: null, destination: null, ...outcome } : answer
    const reason = outcome.status === 0 ? undefined : outcome.diagnostics.find(row => row.severity === 'error')?.message ?? 'its sync gave no reason'
    return confirm(reason === undefined ? upgrade : { ...upgrade, details: [...upgrade.details,
        `the installed version cannot show the waiting cockpit.toml change (${reason}); the new version's sync applies it, or leaves it for the next approve if it widens what agents may do`] })
}

function operatorRefusal(message: string): CommandOutcome {
    return usageOutcome(ENVIRONMENT_CODES.RESET_CONFIRMATION_MISMATCH, message, 'reset')
}

const humanDetails = (value: unknown) => renderHumanValue(value).split('\n').filter(line => line.trim() !== '')

function resetApproval(preview: CommandOutcome): Approval {
    const result = preview.result as { stackId?: unknown; targets?: unknown } | null
    const targets = Array.isArray(result?.targets) ? result.targets as readonly { kind?: unknown; identity?: unknown; declaration?: unknown }[] : []
    return { title: `Reset ${typeof result?.stackId === 'string' ? result.stackId : 'the stack'}`,
        why: 'this deletes the stack\'s data, and it cannot be undone',
        details: targets.map(({ kind, identity, declaration }) => `${String(kind)} ${String(identity)}${declaration === undefined || declaration === identity ? '' : ` (${String(declaration)})`}`) }
}

// What an agent's run leaves for a person: an error that says a person's step waits, a declared MCP
// server that stays off until one approves it, or other cockpits' orphans only a person's machine-wide
// prune removes, since their checkouts are gone. Other warnings ask nothing of a person.
const PERSON_CODES: ReadonlySet<string> = new Set([ENVIRONMENT_CODES.GUARD_CONFIG_WIDENED, ENVIRONMENT_CODES.RESET_CONFIRMATION_REQUIRED,
    ENVIRONMENT_CODES.WORK_PERSON_REQUIRED, ENVIRONMENT_CODES.UPGRADE_PERSON_REQUIRED])
const waitsForPerson = (row: Diagnostic) => row.severity === 'error' && PERSON_CODES.has(row.code) || row.code === 'MCP_NOT_APPROVED'
    || row.code === ENVIRONMENT_CODES.STACKS_PRUNE_UNCONFIRMED
const PERSON_TITLES: Partial<Record<HandlerIdentifier, string>> = { sync: 'Apply the cockpit.toml change', reset: 'Reset the stack', stacks: 'Remove orphaned stacks',
    upgrade: 'Upgrade cockpit' }

// A step is recorded and found under one spelling of its configuration, whatever links led to it.
async function canonicalConfig(configPath: string): Promise<string> {
    const resolved = resolve(configPath)
    try { return join(await realpath(dirname(resolved)), basename(resolved)) }
    catch (error) {
        // A directory that cannot be reached is reported by the command that reads the configuration.
        if (hasErrorCode(error, 'ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'ENAMETOOLONG')) return resolved
        throw error
    }
}

// What an agent hands the person for a step left waiting: one line to copy, and where it runs. Claude Code's `!` runs a
// command inside the agent's session, where approve finds no person to answer it.
const APPROVE_HAND_OFF = `run \`cd <the cockpit root> && ${NPX_APPROVE}\` in a terminal outside the agent, not with \`!\` in this session, which can't take your answer`
// A person who ran the step at their own terminal is already outside any agent, so the guidance does not tell them to leave one.
const forPresentPerson = (text: string) => text.replace(/ in a terminal outside the agent(?:, not with `!` in this session, which can't take your answer)?/g, '')
    .replace(/in a terminal outside the agent, /g, '')

/** The approve a person runs at the canonical `root`, a waiting upgrade's included, as cockpit prints it. */
async function approveCommandAt(root: string, env: Readonly<Record<string, string | undefined>>, upgradeWaits: boolean): Promise<string> {
    if (upgradeWaits) return personApproveCommand(env, root)
    const bound = boundApproveArgv(root)
    return bound ? formatShellCommand(bound) : NPX_APPROVE
}

/** `outcome` with the approve that works at its root, for every line that names one. */
async function withApproveCommand(outcome: CommandOutcome, env: Readonly<Record<string, string | undefined>>): Promise<CommandOutcome> {
    const context = outcome.fixContext
    if (!context?.resolvedConfigPath || context.approveCommand !== undefined) return outcome
    const upgradeWaits = outcome.diagnostics.some(row => row.code === ENVIRONMENT_CODES.UPGRADE_PERSON_REQUIRED)
    return { ...outcome, fixContext: { ...context, approveCommand: await approveCommandAt(dirname(await canonicalConfig(context.resolvedConfigPath)), env, upgradeWaits) } }
}

/**
 * Records a step that waits for a person, as the command to run again, with its configuration made canonical. `present`
 * says the run is a person's at a terminal, as approve's own check finds.
 */
async function recordForPerson(handler: HandlerIdentifier, configured: string, args: readonly string[], outcome: CommandOutcome, present = false): Promise<CommandOutcome> {
    const title = isPersonHandler(handler) ? (outcome.result as { title?: unknown } | null)?.title : PERSON_TITLES[handler]
    if (typeof title !== 'string' || args.includes('--dry-run') || !outcome.diagnostics.some(waitsForPerson)) return outcome
    const config = await canonicalConfig(configured)
    const words = args.filter((word, index) => word !== '--json' && word !== '--config' && args[index - 1] !== '--config' && !word.startsWith('--config='))
    // An upgrade is recorded with the release the agent's run resolved, so a later publish is not what the person approves.
    const resolved = (outcome.result as { to?: unknown } | null)?.to
    const argv = handler === 'upgrade' && typeof resolved === 'string' && words.slice(1).every(word => word.startsWith('-'))
        ? [words[0]!, resolved, ...words.slice(1)] : words
    const failed = await recordPendingApproval(dirname(config), { argv: [...argv, '--config', config], config, title, at: new Date().toISOString() })
    if (failed === undefined && present) {
        const next = (outcome.result as { next?: unknown } | null)?.next
        return { ...outcome, ...typeof next === 'string' ? { result: { ...outcome.result as object, next: forPresentPerson(next) } } : {},
            diagnostics: outcome.diagnostics.map(row => waitsForPerson(row) ? { ...row, message: `${forPresentPerson(row.message)}. Next: ${forPresentPerson(APPROVE_HAND_OFF)}`,
                ...row.fix === undefined ? {} : { fix: forPresentPerson(row.fix) } } : row) }
    }
    return failed === undefined ? { ...outcome, diagnostics: outcome.diagnostics.map(row => waitsForPerson(row) ? { ...row, message: `${row.message}. For the person: ${APPROVE_HAND_OFF}` } : row) }
        : { ...outcome, diagnostics: [...outcome.diagnostics, { severity: 'error', target: 'approve',
        code: 'APPROVAL_NOT_RECORDED', message: `this step could not be left for a person to approve: ${failed}`,
        fix: 'make .cockpit/local in the cockpit root a plain directory you can write and the command\'s words shorter, then run it again' }] }
}

/**
 * `cockpit approve`: a person, at a terminal outside any agent, answers each step that waits for them.
 * Each runs again against the current state, so the person reads what it does now, not what was recorded.
 */
async function runApprove(configPath: string, io: CliIo, overrides: CliHandlerOverrides, runtime: CliRuntime, json: boolean,
    loadPolicy: typeof loadOperatorPolicy): Promise<CommandOutcome> {
    const config = await canonicalConfig(configPath)
    const root = dirname(config)
    const refused = (code: string, message: string, fix: string, result: unknown = null): CommandOutcome => ({ artifact: null, destination: null, result, status: 2,
        diagnostics: [{ severity: 'error', target: 'approve', code, message, fix }], fixContext: { resolvedConfigPath: config, generatedTargets: [], approveCommand } })
    const read = readPendingApprovals(root)
    const upgradeWaits = read.kind === 'complete' && read.items.some(item => item.config === config && item.argv[0] === 'upgrade')
    const approveCommand = await approveCommandAt(root, runtime.env ?? process.env, upgradeWaits)
    const approveLine = oneCommandLine([approveCommand], root)
    // A test answers through io.confirm in place of a terminal; it still must not be an agent, CI or JSON run.
    const absent = personAbsence(io.confirm ? undefined : io, runtime.env ?? process.env, json)
    if (absent) return refused('APPROVE_TERMINAL_REQUIRED', `approve asks a person, and this run has none: ${absent}`,
        'run `cd <the cockpit root> && npx --no cockpit approve` in a terminal outside the agent, not with `!` in this session, which can\'t take your answer')
    // In a linked worktree, npx runs the cockpit installed there, which an agent can write before anything binds the
    // worktree's guard; a person's approve then ran what the agent put there. So approve runs only from the cockpit the
    // worktree's guard is bound to. A copy the agent changed decides for itself whether to look; this stops the rest.
    const binding = linkedWorktreeBinding(root)
    const running = binding && realpathSync(fileURLToPath(new URL('../dist/cli.js', import.meta.url)))
    if (binding !== undefined && running !== binding.module) {
        return refused('APPROVE_COCKPIT_UNBOUND', `this approve runs the cockpit at ${dirname(dirname(running!))}, not ${dirname(dirname(binding.module))}, the one the guard of this linked worktree is bound to; `
            + 'an agent can write a worktree\'s own install before its guard is bound, so nothing was approved',
            `run \`${approveLine}\`, which runs the cockpit the guard is bound to`)
    }
    if (read.kind === 'refusal') return refused('PENDING_APPROVALS_INVALID', read.message,
        'delete that file; each step an agent runs again that needs a person is recorded again')
    if (read.retired) {
        const kept = await dropRetiredApprovals(root)
        io.stderr.write(`Dropped the waiting \`cockpit work retry\`: an agent runs it without a person now.${kept === undefined ? '' : ` It stays listed: ${kept}`}\n`)
    }
    const policy = await loadPolicy(config)
    if (!('configSha256' in policy)) return { artifact: null, destination: null, ...policy }
    // A step recorded under another configuration in this root is that configuration's to approve.
    const waiting = read.items.filter(item => item.config === config)
    const syncs = waiting.filter(item => item.argv[0] === 'sync')
    // The guard refuses an agent's sync while a widening waits, so an edit nobody synced may have no record.
    const configChanged = policy.widened.length > 0 || policy.unrecorded || syncs.length > 0
    // An upgrade syncs cockpit.toml itself, so its step covers the change. Its install moves the version package.json
    // pins, and a sync step this process ran after that was refused for the pin, which read as a failed approval.
    const items: PendingApproval[] = upgradeWaits ? waiting.filter(item => !syncs.includes(item))
        : configChanged && !syncs.length ? [{ argv: ['sync', '--config', config], config, title: PERSON_TITLES.sync!, at: new Date().toISOString() }, ...waiting] : waiting
    let covered = upgradeWaits ? syncs : []
    if (!items.length) return { artifact: 'Nothing waits for a person.\n', destination: null, status: 0, diagnostics: [], result: { steps: [] } }
    const steps: { title: string; outcome: 'approved' | 'declined' | 'failed'; kept?: true }[] = []
    const dropped: string[] = []
    for (const [index, item] of items.entries()) {
        const approving: Approving = { progress: `${index + 1} of ${items.length}`, stopped: false,
            withConfigChange: configChanged && item === items.find(row => row.argv[0] === 'upgrade') }
        const status = await runCli(item.argv, io, overrides, { ...runtime, approving })
        // Ctrl-C or the end of input keeps this step and the rest for the next approve.
        if (approving.stopped) {
            const left = items.length - index
            return { artifact: `\nStopped; ${left} ${left === 1 ? 'step still waits' : 'steps still wait'} for \`${approveLine}\`.\n`, destination: null,
                diagnostics: [], result: { steps, stopped: true }, status: EXIT_CODES.cancelled }
        }
        const outcome = status === EXIT_CODES.success ? 'approved' : status === EXIT_CODES.cancelled ? 'declined' : 'failed'
        // A step the person said yes to and that then failed stays, so the next approve retries it. One that
        // failed before asking would fail the same way each time, so it goes, with the command that records it again.
        const kept = outcome === 'failed' && approving.approved === true && approving.applied !== true
        if (outcome === 'failed' && approving.approved !== true) dropped.push(`Dropped ${JSON.stringify(item.title)}: it failed before asking you; to queue it again, an agent runs ${formatShellCommand([`./node_modules/${installedPackageMetadata.name}/bin/cockpit.mjs`, ...item.argv])}`)
        // Answered: a declined step is not asked again until an agent's run records it anew.
        let removed = read.items.includes(item) && !kept ? await removePendingApproval(root, item.argv) : undefined
        if (item.argv[0] === 'upgrade' && outcome === 'approved') {
            for (const sync of covered) removed ??= await removePendingApproval(root, sync.argv)
            covered = []
        }
        if (removed) return refused('PENDING_APPROVALS_INVALID', `the answered step could not be removed: ${removed}`,
            'make .cockpit/local in the cockpit root a plain directory you can write, then run `cd <the cockpit root> && npx --no cockpit approve` again in a terminal outside the agent', { steps })
        steps.push({ title: item.title, outcome, ...kept ? { kept: true as const } : {} })
    }
    const count = (outcome: string) => steps.filter(step => step.outcome === outcome).length
    const kept = steps.filter(step => step.kept).length
    const after = [...kept ? [`${kept} failed ${kept === 1 ? 'step still waits' : 'steps still wait'}: fix what ${kept === 1 ? 'it' : 'they'} reported, then run \`${approveLine}\` again, or answer n there to drop ${kept === 1 ? 'it' : 'them'}.`] : [], ...dropped]
    return { artifact: `\nApproved ${count('approved')}, declined ${count('declined')}, failed ${count('failed')}.\n${after.map(line => `${line}\n`).join('')}`, destination: null, diagnostics: [],
        result: { steps }, status: count('failed') ? 2 : 0 }
}

function defaultOperatorHandlers(runtime: CliRuntime): OperatorHandlers {
    const inherited = inheritedSessionId(runtime.env ?? process.env)
    const sessionId = inherited === undefined ? 'cockpit-cli' : inherited
    return {
        beginOperatorWorkApplication: async input => {
            const outcome = await configuredWorkApplication(input, runtime)
            if (outcome.kind !== 'human-needed') return workCommandOutcome(outcome, runtime.env ?? process.env)
            return { approval: outcome.continuation.approval,
                approve: async () => workCommandOutcome(await outcome.continuation.approve(), runtime.env ?? process.env) }
        },
        beginStacksPrune: (input) => beginStacksPrune({ configPath: resolve(input.configPath), env: runtime.env ?? process.env }, input.scope, { execute: executeProbe }),
        beginOperatorReset: async (input) => {
            if (sessionId === null) return operatorRefusal('COCKPIT_SESSION_ID must be a canonical UUID')
            const configPath = resolve(input.configPath)
            return beginOperatorResetApplication({ configPath }, await destructiveAdapters(configPath, runtime, sessionId))
        },
    }
}

export async function runCli(
    args: readonly string[],
    io: CliIo = process,
    handlerOverrides: CliHandlerOverrides = {},
    runtime: CliRuntime = {},
): Promise<number> {
    const startedAt = performance.now()
    const { name: commandName, group, rest: commandArgs } = commandSpelling(args)
    const internal = internalCommands.find(command => command.name === commandName)
    const definition = commands.find(command => command.name === commandName)
    const verb = internal?.name ?? definition?.name ?? (commandName === undefined ? group : undefined)
        ?? (commandArgs.length === 0 && commandName === '--help' ? 'help'
            : commandArgs.length === 0 && commandName === '--version' ? 'version' : 'unknown')
    let resolvedConfigPath: string | null = null
    // The invocation record is part of the --json envelope on stdout; human-mode runs publish no record.
    // session has no JSON mode and exits with its supervised command's own status, which scripts branch on.
    const finish = (status: number, outcome?: CommandOutcome): number => {
        const exitCode = status === EXIT_CODES.success ? EXIT_CODES.success
            : status === EXIT_CODES.cancelled ? EXIT_CODES.cancelled : EXIT_CODES.failure
        if (outcome) {
            const invocation = createInvocationRecord({ verb, durationMs: Math.floor(performance.now() - startedAt),
                exitCode, resolvedConfigPath })
            io.stdout.write(renderJsonResponse({ ...outcome, invocation }, outcome.fixContext))
        }
        return (verb === 'session' || verb === 'exec') && Number.isInteger(status) && status > 0 && status < 256 ? status : exitCode
    }
    // One refusal here instead of per-command checks: process ownership, filesystem publication and
    // the shell guards assume POSIX semantics, so a native Windows run could fail part-way through a
    // mutation rather than up front.
    if (process.platform === 'win32') {
        const outcome = usageOutcome('CLI_PLATFORM_UNSUPPORTED',
            'cockpit does not run on native Windows because its process, filesystem and guard controls assume macOS or Linux; fix: run cockpit on a macOS or Linux host')
        if (args.includes('--json')) return finish(outcome.status, outcome)
        io.stderr.write(renderHumanDiagnostics(outcome.diagnostics))
        return finish(outcome.status)
    }
    if (internal) return runGuardCommand(commandArgs, io, runtime.env ?? process.env)
    if (commandName === '--help' && commandArgs.length === 0) {
        io.stdout.write(renderHelp())
        return finish(EXIT_CODES.success)
    }
    if (commandName === '--version' && commandArgs.length === 0) {
        io.stdout.write(renderVersion())
        return finish(EXIT_CODES.success)
    }

    const handlers: Partial<CommandHandlers> = { ...defaultHandlers(runtime), ...handlerOverrides }
    const operators: OperatorHandlers = { ...defaultOperatorHandlers(runtime), ...handlerOverrides }
    const optionTerminator = commandArgs.indexOf('--')
    const optionArgs = commandArgs.slice(0, optionTerminator === -1 ? commandArgs.length : optionTerminator)
    const helpRequested = optionArgs.some(arg => arg === '--help' || arg === '-h')
    if (definition && helpRequested) {
        io.stdout.write(renderCommandHelp(definition))
        return finish(EXIT_CODES.success)
    }
    const groupDefinition = commandName === undefined ? commandGroups.find(row => row.name === group) : undefined
    if (groupDefinition && helpRequested) {
        io.stdout.write(renderGroupHelp(groupDefinition))
        return finish(EXIT_CODES.success)
    }
    // A hyphen where a subcommand's space belongs is the likeliest slip, so name the spelling that runs.
    const respelled = definition || !commandName ? undefined : commands.find(command => command.name === commandName.replace('-', ' '))
    // Resolved before dispatch: the publication tail below may only forward outcomes, not decide anything.
    const helpTarget = definition ?? respelled
    const usageHint = helpTarget ? `Run './node_modules/@b00dea/cockpit/bin/cockpit.mjs ${helpTarget.name} --help' for usage.\n`
        : group ? `Run './node_modules/@b00dea/cockpit/bin/cockpit.mjs ${group} --help' for its subcommands.\n`
        : commandName ? `Run './node_modules/@b00dea/cockpit/bin/cockpit.mjs --help' for the command list.\n` : renderHelp()
    let jsonRequested = optionArgs.includes('--json')
    let outcome: CommandOutcome
    // parseArgs keeps the last of a repeated option, so a repeat is refused before it can be dropped.
    const duplicateOption = definition && Object.entries(definition.options).find(([name, option]) =>
        name !== 'json' && !('multiple' in option && option.multiple === true) && optionCount(optionArgs, name) > 1)?.[0]

    if (!commandName) {
        outcome = usageOutcome('CLI_COMMAND_REQUIRED', group === undefined ? 'a command is required'
            : `${group} requires a subcommand: ${groupMembers(group).map(member => member.name.slice(group.length + 1)).join(', ')}`)
    } else if (!definition) {
        outcome = usageOutcome('CLI_UNKNOWN_COMMAND', `unknown command "${commandName}"${respelled ? `; did you mean "${respelled.name}"?` : ''}`)
    } else if (duplicateOption !== undefined) {
        // Each code is a literal in its own arm so the diagnostic inventory lists it under its command only.
        const message = `each ${definition.name} option may be supplied only once`
        outcome = definition.handler === 'setup' ? usageOutcome(ENVIRONMENT_CODES.SETUP_OPTION_DUPLICATE, message, `--${duplicateOption}`)
            : usageOutcome('CLI_USAGE_INVALID', message, `--${duplicateOption}`)
    } else {
        let parsed: ParsedCommandArguments | undefined
        try {
            parsed = parseArgs({
                args: commandArgs,
                strict: true,
                allowPositionals: true,
                options: definition.options,
            }) as ParsedCommandArguments
        } catch (error) {
            // parseArgs words its refusal from the command line the person typed; anything else is unexpected.
            const message = hasErrorCode(error, ...PARSE_ARGS_CODES) ? (error as Error).message : errorCause(error)
            outcome = usageOutcome('CLI_USAGE_INVALID', message)
        }

        if (parsed) {
            jsonRequested = parsed.values.json === true
            let decoded = await decodeRequest(definition.handler, parsed, runtime.env ?? process.env)
            const configured = 'handler' in decoded ? requestConfigPath(decoded) : undefined
            if (configured !== undefined) {
                try {
                    resolvedConfigPath = createInvocationRecord({ verb, durationMs: 0, exitCode: EXIT_CODES.success,
                        resolvedConfigPath: resolve(configured) }).resolvedConfigPath
                } catch { // createInvocationRecord throws only for control characters, which the message names.
                    decoded = usageOutcome('CLI_USAGE_INVALID', 'config path must be recordable without control characters', '--config')
                }
            }
            if ('scaffold' in decoded) {
                try { outcome = await (handlerOverrides.scaffoldCompose ?? runComposeScaffold)(decoded.scaffold) }
                catch (error) { outcome = usageOutcome('CLI_INTERNAL_ERROR', `the scaffold failed unexpectedly (${errorCause(error)})`, '--scaffold-compose') }
            } else if (!('handler' in decoded)) {
                outcome = decoded
            } else if (decoded.handler === 'logs' && decoded.input.follow && !runtime.signal) {
                outcome = usageOutcome('CLI_USAGE_INVALID', '--follow requires a cancellation signal', '--follow')
            } else {
                try {
                    const invoke = () => decoded.handler === 'approve'
                        ? runApprove(decoded.input.configPath, io, handlerOverrides, runtime, parsed.values.json === true, operators.loadPolicy ?? loadOperatorPolicy)
                        : invokeHandler(decoded, handlers, operators, {
                        interactive: parsed.values.interactive === true,
                        apply: parsed.values.apply === true,
                        json: parsed.values.json === true,
                        ci: (runtime.env ?? process.env).CI,
                        env: runtime.env ?? process.env,
                        argv: args,
                        ...runtime.approving === undefined ? {} : { approving: runtime.approving },
                    }, io)
                    // Every step runs in its own process group, which an interrupted cockpit would leave
                    // running; a stopping stack's interruption ends each step it started and waits for it.
                    outcome = await (runtime.signal && STOPPING_HANDLERS.has(decoded.handler) ? withExecutionSignal(runtime.signal, invoke) : invoke())
                } catch (error) {
                    outcome = usageOutcome(
                        'CLI_INTERNAL_ERROR',
                        `the "${definition.handler}" command failed unexpectedly (${errorCause(error)})`,
                        definition.handler,
                    )
                }
            }
            // The run approve makes for a person never records itself again.
            if (runtime.approving === undefined && typeof parsed.values.config === 'string') {
                outcome = await recordForPerson(definition.handler, parsed.values.config, args, outcome!,
                    personAbsence(io, runtime.env ?? process.env, parsed.values.json === true) === undefined)
            }
            if (!parsed.values.json) {
                try {
                    outcome = await executeOutcome(outcome)
                } catch (error) {
                    outcome = usageOutcome(
                        'CLI_INTERNAL_ERROR',
                        `the "${definition.handler}:output" operation failed unexpectedly (${errorCause(error)})`,
                        `${definition.handler}:output`,
                    )
                }
            }
        }
    }

    // Every command that takes the state lock may take it over from a killed one, so the outcome says
    // so here rather than each command remembering to; lifecycle commands have already reported theirs.
    const reclaimed = takeAllStateLockReclaims().map(stateLockReclaimed)
    if (reclaimed.length > 0) outcome = { ...outcome!, diagnostics: [...outcome!.diagnostics, ...reclaimed] }

    outcome = await withApproveCommand(outcome!, runtime.env ?? process.env)
    if (jsonRequested) {
        return finish(outcome!.status, outcome!)
    }
    if (outcome!.artifact && !outcome!.destination) io.stdout.write(outcome!.artifact)
    io.stdout.write(renderHumanDiagnostics([], { command: commandName, outcome: outcome! }, outcome!.fixContext))
    if (!reportListsDiagnostics(commandName, outcome!)) io.stderr.write(renderHumanDiagnostics(outcome!.diagnostics, undefined, outcome!.fixContext, usageHint))
    return finish(outcome!.status)
}

