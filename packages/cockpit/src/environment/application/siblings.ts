/**
 * Sequences the commands that choose and refresh the checkouts a stack serves: `use` points a
 * sibling at another checkout of its repository for this cockpit checkout, `pull` fast-forwards
 * every checkout to its upstream, and doctor and preflight read the findings both leave behind.
 * The decisions live in `sibling-checkouts.ts`, `sibling-pull.ts` and `stack-inputs.ts`.
 */
import { realpath } from 'node:fs/promises'
import { basename, dirname, join, relative } from 'node:path'
import type { ExecuteProbeOutcome } from '../../environment-exec/execute.js'
import { loadCockpitConfig, type LoadedCockpitConfig } from '../../config/load.js'
import { cockpitCommand, formatShellCommand } from '../../fix-catalogue.js'
import { guardWideningUnconfirmedDiagnostic, observeGuardConfigChange } from '../../guards/policy-change.js'
import { repositoryOf } from '../../guards/linked-worktree.js'
import { guardWorktreeChanges } from '../../guards/protected-locations.js'
import { refusalOutcome } from '../../refusal.js'
import { mounted } from '../../schema.js'
import { listedSurfaceTargets } from '../../surfaces/harness-registry.js'
import { grantedSiblings } from '../../surfaces/projection.js'
import { ENVIRONMENT_CODES, errorCause, isMissing, type Diagnostic, type EnvironmentDiagnostic, type ExecutionStep } from '../contract.js'
import {
    createGitRunner, inspectSiblingCheckout, loadServedSiblings, missingEnvironmentFileDiagnostics, missingEnvironmentFiles,
    readSiblingCheckouts, SIBLING_CHECKOUTS_PATH, servedSiblings, vanishedServedCheckouts, writeSiblingCheckouts, type GitRunner,
} from '../sibling-checkouts.js'
import { declaredPullCheck } from '../pull-check.js'
import { prepareFastForward, sharedFetches, worktreesOf, type PullRow } from '../sibling-pull.js'
import { mapLimit } from '../map-limit.js'
import { applyAgentGrants, inside, planAgentGrants } from '../served-checkout-grants.js'
import { observeSetupCheckout } from '../setup-observation.js'
import { configuredGuardProtectedPaths } from './guard.js'
import type { LoadedCockpitConfigResult } from './health.js'
import { staleStackDiagnostics } from '../stack-inputs.js'

type Execute = (step: ExecutionStep) => Promise<ExecuteProbeOutcome>

interface SiblingCommandOutcome {
    readonly status: number
    readonly diagnostics: readonly Diagnostic[]
    readonly result: unknown
    readonly artifact?: string | null
    readonly destination?: null
}

export interface UseCommandInput {
    readonly configPath: string
    readonly slug: string
    /** Absolute; absent with `clear`. */
    readonly checkout?: string
    readonly clear: boolean
    readonly env: Readonly<Record<string, string | undefined>>
}

async function gitOrRefusal(env: UseCommandInput['env'], execute: Execute): Promise<GitRunner | SiblingCommandOutcome> {
    const git = await createGitRunner(env, execute)
    return 'unavailable' in git
        ? refusalOutcome(ENVIRONMENT_CODES.EVIDENCE_UNAVAILABLE, `Git is needed to read the checkouts and is unavailable: ${git.unavailable}`, 'git',
            'install Git and put it on PATH, then rerun this command')
        : git
}

export async function runUse(input: UseCommandInput, dependencies: Readonly<{ execute: Execute }>): Promise<SiblingCommandOutcome> {
    const loaded = await loadCockpitConfig(input.configPath)
    if (loaded.kind !== 'complete') return { status: 2, result: null, diagnostics: loaded.diagnostics }
    const configPath = loaded.result.source.path
    const config = loaded.result.config
    const root = dirname(configPath)
    const recorded = await readSiblingCheckouts(root)
    if (recorded.kind !== 'complete') return { status: 2, result: null, diagnostics: [recorded.diagnostic] }
    const sibling = config.sibling.find(row => row.slug === input.slug)
    // A sibling removed from cockpit.toml can still be forgotten, or doctor would name it forever.
    if (!sibling && input.clear && Object.hasOwn(recorded.checkouts, input.slug)) {
        const { [input.slug]: forgotten, ...others } = recorded.checkouts
        const grants = await planAgentGrants({ root, slug: input.slug, declared: undefined, served: undefined, targets: [] })
        if (grants.kind !== 'complete') return { status: 2, result: null, diagnostics: [grants.diagnostic] }
        const written = await writeSiblingCheckouts(root, others)
        if (written.kind !== 'complete') return recordUnwritable(configPath, root, written.message)
        const granted = await applyAgentGrants(root, grants.plan)
        if (granted.kind !== 'complete') return { status: 2, result: null, diagnostics: [granted.diagnostic] }
        return { status: 0, diagnostics: [], destination: null, artifact: `Forgot the checkout recorded for ${input.slug}, which cockpit.toml no longer declares.\n`,
            result: { slug: input.slug, overridden: false, previous: forgotten } }
    }
    if (!sibling) {
        return refusalOutcome(ENVIRONMENT_CODES.SIBLING_CHECKOUT_UNKNOWN,
            `cockpit.toml declares no sibling ${input.slug}; it declares ${config.sibling.map(row => row.slug).join(', ')}`, input.slug,
            `name a declared sibling, or declare this one with ${cockpitCommand('sibling add', { operand: input.slug, config: configPath })}`)
    }
    const { declared: declaredPath, beside } = servedSiblings(root, config, {}).get(sibling.slug)!
    // Compared with a resolved candidate, so a siblings root reached through a link still matches. A
    // declared checkout not cloned yet stays as declared; one that cannot be resolved is not guessed at.
    let declared = declaredPath
    try {
        declared = await realpath(declaredPath)
    } catch (error) {
        if (!isMissing(error)) return refusalOutcome(ENVIRONMENT_CODES.EVIDENCE_UNAVAILABLE,
            `the declared checkout of sibling ${sibling.slug}, ${declaredPath}, could not be resolved: ${errorCause(error)}`, declaredPath,
            'make that directory and every directory above it readable, or correct sibling.dir in cockpit.toml, then run this command again')
    }
    const previous = recorded.checkouts[sibling.slug]
    let served = declared
    let evidence: 'object-store' | 'remote' | undefined
    if (!input.clear) {
        const git = await gitOrRefusal(input.env, dependencies.execute)
        if ('status' in git) return git
        const inspected = await inspectSiblingCheckout({ sibling, declared, candidate: input.checkout!, git })
        if (inspected.kind === 'refusal') return { status: 2, result: null, diagnostics: [inspected.diagnostic] }
        served = inspected.directory
        evidence = inspected.evidence
    }
    const { [sibling.slug]: _cleared, ...others } = recorded.checkouts
    // Naming the declared checkout is the same as clearing: it is what serves the sibling by default.
    const checkouts = served === declared ? others : { ...others, [sibling.slug]: served }
    // The tools that hold a committed grant for this sibling, as sync writes them.
    const active = new Set(mounted(config, config.environment.profiles).map(row => row.slug))
    const targets = grantedSiblings([sibling], active, () => declared, root).length > 0 ? listedSurfaceTargets(config.surfaces.tools) : []
    // The committed grants name the path beside this checkout, which reaches nothing where the main checkout's sibling is used.
    const granted = beside ?? declared
    const grants = await planAgentGrants({ root, slug: sibling.slug, declared: granted, served, targets })
    if (grants.kind !== 'complete') return { status: 2, result: null, diagnostics: [grants.diagnostic] }
    const written = previous === checkouts[sibling.slug] ? { kind: 'complete' as const } : await writeSiblingCheckouts(root, checkouts)
    if (written.kind !== 'complete') return recordUnwritable(configPath, root, written.message)
    const applied = await applyAgentGrants(root, grants.plan)
    if (applied.kind !== 'complete') return { status: 2, result: null, diagnostics: [{ ...applied.diagnostic,
        message: `${served} was recorded for sibling ${sibling.slug}, but ${applied.diagnostic.message}` }] }
    const current = servedSiblings(root, config, checkouts)
    const entry = current.get(sibling.slug)!
    const diagnostics = [
        ...missingEnvironmentFileDiagnostics(entry, entry.overridden ? await missingEnvironmentFiles(entry, sibling) : []),
        // A running stack keeps the checkout it mounted until it is brought down and up again.
        ...await staleStackDiagnostics(root, current),
    ]
    const covered = inside(served, granted)
    const artifact = [
        entry.overridden ? `Sibling ${sibling.slug} is now served from ${served} (${evidence === 'object-store' ? 'a worktree of' : 'a clone with the same origin as'} ${declared}).`
            : `Sibling ${sibling.slug} is served from its declared checkout ${declared}${previous === undefined ? '' : ` again, no longer from ${previous}`}.`,
        `Recorded for this cockpit checkout only, in ${SIBLING_CHECKOUTS_PATH}; up, the guard, doctor and preflight read it.`,
        ...(grants.plan.lines.length > 0 ? [`${served} lies outside ${granted}, which the committed directory grants name:`, ...grants.plan.lines.map(line => `  ${line}`)] : []),
        '',
    ].join('\n')
    return { status: 0, diagnostics, destination: null, artifact,
        result: { slug: sibling.slug, declared, served, overridden: entry.overridden, ...(evidence ? { evidence } : {}),
            ...(previous === undefined ? {} : { previous }), insideDeclared: covered, ...(grants.plan.report ? { agentGrants: grants.plan.report } : {}) } }
}

function recordUnwritable(configPath: string, root: string, reason: string): SiblingCommandOutcome {
    return refusalOutcome(ENVIRONMENT_CODES.SIBLING_CHECKOUT_RECORD_INVALID, `the sibling checkout record could not be written: ${reason}`,
        SIBLING_CHECKOUTS_PATH, `run ${cockpitCommand('sync', { config: configPath })} first if ${root}/.cockpit does not exist yet, or make it a plain directory you can write; then run this command again`)
}

export interface PullCommandInput {
    readonly configPath: string
    /** Brings every linked worktree of each checkout along. */
    readonly worktrees?: boolean
    readonly env: Readonly<Record<string, string | undefined>>
}

const PULL_CONCURRENCY = 4

// An agent may edit cockpit.toml and run pull or setup unprompted, so an edit that adds, drops or replaces the command it runs,
// or one that cannot be shown not to, waits for a person here as it does at sync. A cockpit with no guard record has
// nothing to compare: it was never synced.
export async function unconfirmedCommandEdit(loaded: LoadedCockpitConfig, command: 'pull' | 'environment.prepare', kept: string): Promise<EnvironmentDiagnostic | undefined> {
    const { source, config } = loaded
    const change = await observeGuardConfigChange(source.path, { sha256: source.sha256, config, overlays: undefined })
    const fields = change?.kind === 'widening' ? change.fields.filter(field => field === command || field.startsWith(`${command}.`)) : []
    if (fields.length === 0 && change?.kind !== 'unrecorded') return undefined
    const diagnostic = guardWideningUnconfirmedDiagnostic(fields.length ? fields : 'unrecorded', source.path)
    return { ...diagnostic, message: `${diagnostic.message}; ${kept}` }
}

type PullTarget = Readonly<{ label: string; path: string; expected: boolean }>

export async function runPull(input: PullCommandInput, dependencies: Readonly<{ execute: Execute }>): Promise<SiblingCommandOutcome> {
    const loaded = await loadCockpitConfig(input.configPath)
    if (loaded.kind !== 'complete') return { status: 2, result: null, diagnostics: loaded.diagnostics }
    const config = loaded.result.config
    const root = dirname(loaded.result.source.path)
    const unconfirmed = await unconfirmedCommandEdit(loaded.result, 'pull', 'nothing was pulled')
    if (unconfirmed) return { status: 2, result: null, diagnostics: [unconfirmed] }
    const served = await loadServedSiblings(root, config)
    if (served.kind !== 'complete') return { status: 2, result: null, diagnostics: [served.diagnostic] }
    const git = await gitOrRefusal(input.env, dependencies.execute)
    if ('status' in git) return git
    // The cockpit root first, then each sibling's declared checkout and any checkout `use` put in its
    // place. A sibling that is not a repository (acquire = "none") is expected to have no Git history,
    // and a cockpit root outside Git is doctor's readiness finding, not pull's.
    const targets: PullTarget[] = [{ label: 'cockpit', path: root, expected: false }]
    for (const sibling of config.sibling) {
        const entry = served.siblings.get(sibling.slug)!
        targets.push({ label: sibling.slug, path: entry.declared, expected: sibling.acquire !== 'none' })
        if (entry.overridden) targets.push({ label: `${sibling.slug} (served)`, path: entry.served, expected: true })
    }
    if (input.worktrees) {
        // Git keeps listing a removed worktree whose directory another repository has taken since.
        const linked = await mapLimit([...targets], PULL_CONCURRENCY, async ({ label, path }) =>
            (await worktreesOf(git, path)).filter(worktree => repositoryOf(worktree)?.directory === repositoryOf(path)?.directory)
                .map(worktree => ({ label: `${label} worktree ${basename(worktree)}`, path: worktree, expected: true })))
        targets.push(...linked.flat())
    }
    // Where Git puts each target's repository: a string, nothing when there is no checkout there, or
    // why a toplevel Git named could not be resolved, which is reported against the target's label.
    const located = await Promise.all(targets.map(async (target): Promise<string | undefined | Readonly<{ unresolved: string }>> => {
        const output = await git.run(target.path, 'pull:root', ['rev-parse', '--show-toplevel'])
        if (output.kind !== 'complete') return undefined
        try {
            return await realpath(output.stdout)
        } catch (error) {
            return isMissing(error) ? undefined : { unresolved: `its repository at ${output.stdout} could not be resolved: ${errorCause(error)}` }
        }
    }))
    // Two targets in one repository (an in-repo cockpit is its own sibling) move once, under the first one's label.
    const distinct = new Map<string, PullTarget>()
    located.forEach((toplevel, index) => { if (typeof toplevel === 'string' && !distinct.has(toplevel)) distinct.set(toplevel, targets[index]!) })
    // A checkout of the cockpit's repository holds a guard: this one, or the main checkout a linked worktree reaches through
    // a sibling kept inside it. An agent may push a work branch and run pull unprompted, so a fast-forward that replaces the
    // guard's files, which the guard refuses through Git, is refused here by the same comparison.
    const cockpitTop = typeof located[0] === 'string' ? located[0] : undefined
    const holdsGuard = (toplevel: string) => cockpitTop !== undefined && (toplevel === cockpitTop
        || repositoryOf(toplevel)?.directory === repositoryOf(cockpitTop)?.directory)
    const guardFiles = (toplevel: string) => async (commit: string) => {
        const configPath = join(await realpath(root), basename(loaded.result.source.path))
        const paths = await configuredGuardProtectedPaths(join(toplevel, relative(cockpitTop!, configPath)), git.executable, { loadConfig: loadCockpitConfig, observeCheckout: observeSetupCheckout })
        if ('reason' in paths) return { reason: `the guard's protected files could not be listed: ${paths.reason}` }
        const facts = await guardWorktreeChanges(toplevel, { revision: commit }, paths, git.executable, dependencies.execute)
        return facts ? [...facts.changed, ...facts.instructions ?? []].map(path => relative(toplevel, path)) : { reason: 'Git did not say whether its upstream changes the guard\'s files' }
    }
    const check = config.pull && declaredPullCheck(config.pull.check, root, input.env, dependencies.execute)
    // Every checkout is judged before the first one moves: the check runs from the work tree, so an update of the cockpit,
    // or of the sibling that holds the script, would otherwise replace the judge of the checkouts after it.
    const fetch = sharedFetches(git, path => repositoryOf(path)?.directory ?? path)
    const prepared = await mapLimit([...distinct], PULL_CONCURRENCY, async ([toplevel, target]) =>
        [toplevel, target.label, await prepareFastForward(git, toplevel, { fetch, guardFiles: holdsGuard(toplevel) ? guardFiles(toplevel) : undefined, check })] as const)
    const pulled = new Map(await mapLimit(prepared, PULL_CONCURRENCY, async ([toplevel, label, outcome]) =>
        [toplevel, { label, ...outcome.state === 'pending' ? await outcome.fastForward() : outcome }] as const))
    const rows: (PullRow & { readonly label: string })[] = []
    const diagnostics: EnvironmentDiagnostic[] = []
    const reported = new Set<string>()
    located.forEach((toplevel, index) => {
        const target = targets[index]!
        if (toplevel === undefined) {
            const row = { label: target.label, state: 'skipped' as const, path: target.path, reason: 'there is no Git checkout there',
                fix: `run ${cockpitCommand('setup', { config: loaded.result.source.path })} to clone it`, blocked: target.expected }
            rows.push(row)
            if (row.blocked) diagnostics.push(skippedDiagnostic(row))
            return
        }
        if (typeof toplevel !== 'string') {
            const row = { label: target.label, state: 'skipped' as const, path: target.path, reason: toplevel.unresolved,
                fix: 'make that directory and every directory above it readable, then run pull again', blocked: true }
            rows.push(row)
            diagnostics.push(skippedDiagnostic(row))
            return
        }
        if (reported.has(toplevel)) return
        reported.add(toplevel)
        const row = pulled.get(toplevel)!
        rows.push(row)
        if (row.state === 'skipped' && row.blocked) diagnostics.push(skippedDiagnostic(row))
        if (row.state === 'refused') diagnostics.push(refusedDiagnostic(row))
    })
    // A pulled lockfile or migration behind a running stack is the next thing to go wrong.
    if (rows.some(row => row.state === 'advanced')) diagnostics.push(...await staleStackDiagnostics(root, served.siblings))
    const line = (row: (typeof rows)[number]) => row.state === 'advanced'
        ? `${row.label}: ${row.branch} fast-forwarded ${row.from.slice(0, 12)} -> ${row.to.slice(0, 12)} (${row.commits} commit${row.commits === 1 ? '' : 's'} from ${row.upstream})`
        : row.state === 'current' ? `${row.label}: ${row.branch} is up to date with ${row.upstream}${row.ahead > 0 ? ` (${row.ahead} ahead)` : ''}`
        : row.state === 'refused' ? `${row.label}: ${row.branch} left at ${row.from.slice(0, 12)}, the declared check refused ${row.to.slice(0, 12)} from ${row.upstream}: ${row.reason}`
        : `${row.label}: skipped, ${row.reason}`
    return { status: rows.some(row => row.state === 'refused') ? 2 : 0, diagnostics, destination: null, artifact: `${rows.map(line).join('\n')}\n`, result: { repositories: rows } }
}

function skippedDiagnostic(row: Extract<PullRow, { state: 'skipped' }> & { readonly label: string }): EnvironmentDiagnostic {
    return {
        severity: 'warning',
        code: 'PULL_SKIPPED' satisfies typeof ENVIRONMENT_CODES.PULL_SKIPPED,
        message: `${row.label} at ${row.path} was left as it was: ${row.reason}`,
        target: row.path,
        fix: row.fix,
    }
}

function refusedDiagnostic(row: Extract<PullRow, { state: 'refused' }> & { readonly label: string }): EnvironmentDiagnostic {
    return {
        severity: 'error',
        code: 'PULL_CHECK_REFUSED' satisfies typeof ENVIRONMENT_CODES.PULL_CHECK_REFUSED,
        message: `${row.label} at ${row.path} was left as it was: the check in [pull] did not pass commit ${row.to} from ${row.upstream}, ${row.reason}`
            + (row.output === undefined ? '' : `. Its output ended: ${row.output}`),
        target: row.path,
        fix: row.fix,
    }
}

/**
 * What doctor and preflight report about the served checkouts: each override and where it came
 * from, an override that no longer names a checkout of its sibling, the environment files a worktree
 * lacks, and a running stack whose siblings' dependencies or migrations moved since it came up.
 */
export async function inspectServedSiblings(input: Readonly<{
    configPath: string
    env: Readonly<Record<string, string | undefined>>
    /** The configuration the command already loaded; read again from `configPath` when absent. */
    loaded?: LoadedCockpitConfigResult
}>, dependencies: Readonly<{ execute: Execute }>): Promise<readonly EnvironmentDiagnostic[]> {
    try {
        return await servedSiblingFindings(input, dependencies)
    } catch (error) {
        return [{ severity: 'warning', code: ENVIRONMENT_CODES.EVIDENCE_UNAVAILABLE,
            message: `the checkouts serving the siblings could not be inspected: ${errorCause(error)}`, target: SIBLING_CHECKOUTS_PATH,
            fix: 'rerun this command; if it persists, check that the sibling checkouts and .cockpit/local are readable' }]
    }
}

async function servedSiblingFindings(input: Parameters<typeof inspectServedSiblings>[0],
    dependencies: Readonly<{ execute: Execute }>): Promise<readonly EnvironmentDiagnostic[]> {
    const loaded = input.loaded ?? await loadCockpitConfig(input.configPath)
    // An unloadable cockpit.toml is reported by the command itself.
    if (loaded.kind !== 'complete') return []
    const config = loaded.result.config
    const root = dirname(loaded.result.source.path)
    const recorded = await readSiblingCheckouts(root)
    // `up` refuses an unreadable record, so the served-checkouts row fails on it too; this says why.
    if (recorded.kind !== 'complete') return [recorded.diagnostic]
    const served = servedSiblings(root, config, recorded.checkouts)
    const findings: EnvironmentDiagnostic[] = []
    for (const slug of Object.keys(recorded.checkouts).filter(slug => !served.has(slug))) findings.push({
        severity: 'warning', code: 'SIBLING_CHECKOUT_UNKNOWN' satisfies typeof ENVIRONMENT_CODES.SIBLING_CHECKOUT_UNKNOWN,
        message: `${SIBLING_CHECKOUTS_PATH} names a checkout for ${slug}, which cockpit.toml no longer declares, so nothing serves it`,
        target: SIBLING_CHECKOUTS_PATH,
        fix: `forget it with ${cockpitCommand('use', { operand: slug, args: '--clear' })}`,
    })
    for (const entry of served.values()) if (entry.beside !== undefined && !entry.overridden) findings.push({
        severity: 'info', code: 'SIBLING_FROM_MAIN_CHECKOUT' satisfies typeof ENVIRONMENT_CODES.SIBLING_FROM_MAIN_CHECKOUT,
        message: `sibling ${entry.slug} is served from the main checkout's ${entry.declared}, since this linked worktree has none at ${entry.beside}; an edit there reaches every checkout that serves it`,
        target: `sibling:${entry.slug}`,
        fix: `to work on ${entry.slug} apart from the main checkout, create a worktree of it with ${formatShellCommand(['git', '-C', entry.declared, 'worktree', 'add'])} <path> <branch>, then run ${cockpitCommand('use', { operand: entry.slug, args: '<path>' })}`,
    })
    // A directory that is gone is the served-checkouts row's finding, which `up` refuses as well; it is not repeated here.
    const gone = new Set((await vanishedServedCheckouts(served)).map(entry => entry.slug))
    const overridden = [...served.values()].filter(entry => entry.overridden && !gone.has(entry.slug))
    const git = overridden.length === 0 ? undefined : await createGitRunner(input.env, dependencies.execute)
    const perEntry = await Promise.all(overridden.map(async (entry): Promise<EnvironmentDiagnostic[]> => {
        const sibling = config.sibling.find(row => row.slug === entry.slug)!
        const rows: EnvironmentDiagnostic[] = [{
            severity: 'info', code: 'SIBLING_CHECKOUT_OVERRIDDEN' satisfies typeof ENVIRONMENT_CODES.SIBLING_CHECKOUT_OVERRIDDEN,
            message: `sibling ${entry.slug} is served from ${entry.served}, recorded by use in ${SIBLING_CHECKOUTS_PATH}, instead of its declared checkout ${entry.declared}`,
            target: `sibling:${entry.slug}`,
            fix: `serve the declared checkout again with ${cockpitCommand('use', { operand: entry.slug, args: '--clear' })}`,
        }]
        if (git === undefined) return rows
        if ('unavailable' in git) {
            rows.push({ severity: 'warning', code: ENVIRONMENT_CODES.EVIDENCE_UNAVAILABLE,
                message: `whether ${entry.served} is still a checkout of sibling ${entry.slug} could not be checked: ${git.unavailable}`,
                target: entry.served, fix: 'install Git and put it on PATH, then rerun this command' })
            return rows
        }
        const inspected = await inspectSiblingCheckout({ sibling, declared: entry.declared, candidate: entry.served, git })
        // `up` does not refuse a checkout of another repository, so these commands report it as a warning.
        if (inspected.kind === 'refusal') rows.push({ ...inspected.diagnostic, severity: 'warning' })
        else rows.push(...missingEnvironmentFileDiagnostics(entry, await missingEnvironmentFiles(entry, sibling)))
        return rows
    }))
    findings.push(...perEntry.flat())
    findings.push(...await staleStackDiagnostics(root, served))
    return findings
}
