import { snapshotJson, type Diagnostic, type SetupRefusalEvidence } from './environment/contract.js'
import type { InvocationRecord } from './invocation.js'
import { admitDiagnosticFix, bindConfigPath, cockpitCommand, initCommand, NPX_APPROVE, type FixContext } from './fix-catalogue.js'

export type { Diagnostic } from './environment/contract.js'

const COMMON_REFUSAL_GUIDANCE: Readonly<Record<string, Readonly<{ why: string; fix: string }>>> = Object.freeze({
    INIT_CANONICAL_OWNERSHIP_MISSING: Object.freeze({
        why: 'init cannot safely resume when its recorded bootstrap state and generated ownership disagree',
        fix: `restore the committed ownership metadata, then rerun ${initCommand()} with the root, target and options you ran it with`,
    }),
    SURFACE_SOURCE_UNAVAILABLE: Object.freeze({
        why: 'generated instructions cannot be trusted without the declared sibling or overlay source',
        fix: `restore the named sibling checkout or overlay source file at its declared path, then rerun ${cockpitCommand('sync')}`,
    }),
    SURFACE_OWNERSHIP_INVALID: Object.freeze({
        why: 'cockpit cannot prove which generated settings it is allowed to replace',
        fix: `restore the last committed generated ownership metadata, then rerun ${cockpitCommand('sync')}`,
    }),
    SURFACE_STATE_CONFLICT: Object.freeze({
        why: 'sync would overwrite content that cockpit did not write',
        fix: `for a generated file you edited, move the change into cockpit.toml or a surface overlay, then ask the person who owns the cockpit before you undo the edit or delete the file, and rerun ${cockpitCommand('sync')}; for the team's own .claude/settings.json, .codex/config.toml or .codex/hooks.json, have a person move it to cockpit/adopted/<the same path> and rerun ${cockpitCommand('sync')}, which merges it`,
    }),
    GENERATED_ARTIFACT_DRIFT: Object.freeze({
        why: 'generated files no longer match the canonical cockpit configuration',
        fix: `run ${cockpitCommand('sync')}, then retry`,
    }),
    GENERATED_OWNERSHIP_INVALID: Object.freeze({
        why: 'publication cannot safely update files without authenticated ownership metadata',
        fix: `restore the committed ownership metadata and rerun ${cockpitCommand('sync')}`,
    }),
    GUARD_AUTHORITY_UNAVAILABLE: Object.freeze({
        why: 'the guard cannot make a safe allow or deny decision without current generated authority',
        fix: `restore cockpit.toml and the generated guard files, then have a human run ${cockpitCommand('sync')}`,
    }),
    GUARD_REFUSED: Object.freeze({
        why: 'the requested command is outside the current cockpit guard policy',
        fix: `follow the refusal reason or ask a human to change cockpit.toml and run ${cockpitCommand('sync')}`,
    }),
    RUNTIME_UNAVAILABLE: Object.freeze({
        why: 'cockpit cannot start or inspect the declared environment without a container runtime it can reach and identify',
        fix: 'start the configured container runtime and verify docker info succeeds, then retry',
    }),
    CLAIM_CO_TENANT: Object.freeze({
        why: 'another holder still owns or is using the same stack',
        fix: `for a failed up attempt, run ${cockpitCommand('up')} to resume or ${cockpitCommand('down')} to release; otherwise end each cockpit session the message names (let its command finish, or stop the named process), then retry; a session whose process is gone is released by the next up, sleep, down or reset`,
    }),
    PORT_FAMILY_COLLISION: Object.freeze({
        why: 'one or more ports selected for this stack are already in use',
        fix: 'stop the named listener or release the inactive stack, then retry; a host process meant to serve a leased port must be started by the cockpit session holding the stack',
    }),
    PORT_LEASE_EXHAUSTED: Object.freeze({
        why: 'every declared port family is leased or occupied',
        fix: 'release an inactive stack, or free the ports another program holds',
    }),
    SETUP_MANUAL_MISSING: Object.freeze({
        why: 'a manually managed sibling must already exist before cockpit can wire it',
        fix: `create the named checkout at its declared path, then run ${cockpitCommand('setup')} again`,
    }),
    SETUP_REMOTE_MISMATCH: Object.freeze({
        why: 'rewiring an existing checkout to a different repository could replace the wrong source',
        fix: `correct the checkout remote or the sibling declaration, then run ${cockpitCommand('setup')} again`,
    }),
    SETUP_REMOTE_UNRESOLVABLE: Object.freeze({
        why: 'a relative local remote that cannot be resolved cannot be compared with, or cloned into, a checkout',
        fix: `make the remote path readable or declare an absolute path or URL, then run ${cockpitCommand('setup')} again`,
    }),
})

interface HumanReviewOutcome {
    readonly status: number
    readonly result: unknown
    readonly diagnostics?: readonly Diagnostic[]
}

interface HumanReviewContext {
    readonly command: string | undefined
    readonly outcome: HumanReviewOutcome
}

// Command-line mistakes (as opposed to failed work) get a pointer to the relevant --help.
const USAGE_ERROR_CODE = /^CLI_(?:USAGE_INVALID|UNKNOWN_COMMAND|COMMAND_REQUIRED)$|_(?:DUPLICATE|UNSUPPORTED)$/

function escapeForTerminal(value: string): string {
    return value.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, (character) => {
        if (/[\u0080-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/.test(character)) {
            return `\\u${character.codePointAt(0)!.toString(16).padStart(4, '0')}`
        }
        const escaped = JSON.stringify(character)
        return escaped.slice(1, -1)
    })
}

function terminalSafeJson(value: unknown, space?: number): string {
    // JSON already escapes C0; the remaining terminal controls must retain their JSON value.
    return JSON.stringify(value, null, space).replace(/[\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g,
        (character) => `\\u${character.codePointAt(0)!.toString(16).padStart(4, '0')}`)
}

function humanLines(value: import('./environment/contract.js').JsonSnapshot, depth: number): string[] {
    const indent = '  '.repeat(depth)
    if (value === null) return [`${indent}none`]
    if (typeof value === 'string') return [`${indent}${escapeForTerminal(value)}`]
    if (typeof value === 'boolean' || typeof value === 'number') return [`${indent}${String(value)}`]
    if (Array.isArray(value)) {
        if (value.length === 0) return [`${indent}(none)`]
        return value.flatMap((item) => {
            if (item === null || typeof item !== 'object') {
                const [line] = humanLines(item, 0)
                return [`${indent}- ${line}`]
            }
            return [`${indent}-`, ...humanLines(item, depth + 1)]
        })
    }
    const entries = Object.entries(value)
    if (entries.length === 0) return [`${indent}(none)`]
    return entries.flatMap(([key, item]) => {
        const label = `${indent}${escapeForTerminal(key)}:`
        if (item === null || typeof item !== 'object') {
            const [line] = humanLines(item, 0)
            return [`${label} ${line}`]
        }
        return [label, ...humanLines(item, depth + 1)]
    })
}

export function renderHumanValue(value: unknown): string {
    const captured = snapshotJson(value)
    return captured === undefined ? 'Result is not available as bounded human-readable text.\n'
        : `${humanLines(captured, 0).join('\n')}\n`
}

interface Guidance {
    readonly code: string
    readonly target?: string
    readonly text: string
}

function projectDiagnostics(input: readonly Diagnostic[], context?: FixContext): {
    diagnostics: readonly Diagnostic[]
    guidance: readonly Guidance[]
} {
    const diagnostics = new Map<string, Diagnostic>()
    const guidance = new Map<string, Guidance>()
    for (const source of input) {
        const { severity, code, target, fix } = source
        const admitted = admitDiagnosticFix(source, context)
        const identity = { code, ...(target === undefined ? {} : { target }) }
        const message = bindConfigPath(source.message, context)
        const diagnostic = { severity, ...identity, message, ...(admitted ? { fix: admitted.command } : {}) }
        diagnostics.set(JSON.stringify(diagnostic), diagnostic)
        if (fix !== undefined && !admitted) {
            const row = { ...identity, text: bindConfigPath(fix, context) }
            guidance.set(JSON.stringify(row), row)
        } else if (fix === undefined && Object.prototype.hasOwnProperty.call(COMMON_REFUSAL_GUIDANCE, code)) {
            const row = { ...identity, text: bindConfigPath(COMMON_REFUSAL_GUIDANCE[code]!.fix, context) }
            guidance.set(JSON.stringify(row), row)
        }
    }
    return { diagnostics: [...diagnostics.values()], guidance: [...guidance.values()] }
}

// What each lifecycle `change` means to the person who ran the command; `--json` keeps the raw value.
const LIFECYCLE_CHANGES: Readonly<Record<string, Readonly<Record<string, string>>>> = Object.freeze({
    up: Object.freeze({ started: 'Stack started', resumed: 'Stack resumed', unchanged: 'Stack already running' }),
    sleep: Object.freeze({
        stopped: 'Stack stopped',
        retained: "Released this checkout's hold; another holder keeps the stack running",
        unchanged: 'Nothing to stop: no session holds the stack',
        'not-held': 'Nothing released: this command held none of the stack, and another holder keeps it running',
    }),
    down: Object.freeze({ removed: 'Stack removed' }),
    reset: Object.freeze({ unchanged: 'Nothing to reset' }),
})

function resetTargetLines(targets: readonly { kind?: unknown; identity?: unknown; declaration?: unknown }[]): string {
    return targets.map(({ kind, identity, declaration }) =>
        `  ${escapeForTerminal(`${String(kind)} ${String(identity)}${declaration === identity ? '' : ` (${String(declaration)})`}`)}\n`).join('')
}

// A successful up, sleep, down or preflight printed nothing in human mode, so a person could not
// tell success from a command that never ran. One line says what happened; anything outside the
// known result shape prints nothing rather than a guess.
function lifecycleSummary(command: string, result: Readonly<Record<string, unknown>>): string {
    if (command === 'preflight') {
        if (typeof result.verdict !== 'string' || !Array.isArray(result.checks)) return ''
        const counts = new Map<string, number>()
        for (const check of result.checks as readonly { verdict?: unknown }[]) {
            const verdict = String(check?.verdict).replaceAll('-', ' ')
            counts.set(verdict, (counts.get(verdict) ?? 0) + 1)
        }
        const tally = [...counts].map(([verdict, count]) => `${count} ${verdict === 'pass' ? count === 1 ? 'check passes' : 'checks pass' : verdict}`)
        return escapeForTerminal(`Preflight ${result.verdict === 'pass' ? 'passed' : result.verdict}: ${tally.join(', ') || 'no checks'}.`) + '\n'
    }
    // A plain reset only previews; printing nothing left a person unable to tell an empty plan from
    // one that would delete their data volume.
    if (command === 'reset' && typeof result.planDigest === 'string' && Array.isArray(result.targets)) {
        if (typeof result.stackId !== 'string') return ''
        const targets = result.targets as readonly { kind?: unknown; identity?: unknown; declaration?: unknown }[]
        if (targets.length === 0) return `${escapeForTerminal(`Nothing to reset (${result.stackId}).`)}\n`
        return `${escapeForTerminal(`Reset would remove ${targets.length} ${targets.length === 1 ? 'target' : 'targets'} (${result.stackId}); plan ${result.planDigest}:`)}\n`
            + `${resetTargetLines(targets)}Nothing was changed. To apply it, run the same command with --apply; without a declared seed it waits for a person, who runs \`cd <the cockpit root> && ${NPX_APPROVE}\`.\n`
    }
    // An applied reset printed nothing, so a person could not tell that their data was gone.
    if (command === 'reset' && result.change === 'reset' && Array.isArray(result.targets)) {
        if (typeof result.stackId !== 'string') return ''
        const targets = result.targets as readonly { kind?: unknown; identity?: unknown; declaration?: unknown }[]
        return `${escapeForTerminal(`Reset removed ${targets.length} ${targets.length === 1 ? 'target' : 'targets'} (${result.stackId}):`)}\n`
            + resetTargetLines(targets)
            + 'The next up recreates the removed volumes and, where environment.seed is declared, runs the seed to fill them.\n'
    }
    if (command === 'ps' && Array.isArray(result.services)) {
        return (result.services as readonly { service?: unknown; state?: unknown; status?: unknown }[])
            .map(row => `${escapeForTerminal(`${String(row.service)}  ${String(row.state)}${typeof row.status === 'string' ? `  ${row.status}` : ''}`)}\n`).join('')
    }
    if ((command === 'restart' || command === 'rebuild') && typeof result.service === 'string' && typeof result.change === 'string') {
        return `${escapeForTerminal(result.change === 'reran' ? `Job ${result.service} ran again and finished.`
            : `Service ${result.service} ${result.change} and healthy.`)}\n`
    }
    const headline = Object.hasOwn(LIFECYCLE_CHANGES, command) && typeof result.change === 'string'
        && Object.hasOwn(LIFECYCLE_CHANGES[command]!, result.change) ? LIFECYCLE_CHANGES[command]![result.change] : undefined
    if (headline === undefined || typeof result.stackId !== 'string') return ''
    const cold = result.coldStart as Readonly<{ measuredMillis?: unknown; limitMillis?: unknown }> | undefined
    const timing = typeof cold?.measuredMillis === 'number' && typeof cold.limitMillis === 'number'
        ? `; cold start ${(cold.measuredMillis / 1000).toFixed(1)}s of the ${Math.round(cold.limitMillis / 1000)}s limit` : ''
    const entrypoints = Array.isArray(result.entrypoints) ? (result.entrypoints as readonly { name?: unknown; value?: unknown }[])
        .filter(({ name, value }) => typeof name === 'string' && typeof value === 'string')
        .map(({ name, value }) => `  ${escapeForTerminal(String(name))}: ${escapeForTerminal(String(value))}\n`) : []
    return `${escapeForTerminal(`${headline} (${result.stackId})${timing}.`)}\n${entrypoints.join('')}`
}

function plural(count: number, one: string, many = `${one}s`): string {
    return `${count} ${count === 1 ? one : many}`
}

// Doctor's full result is a structured report for scripts; printed whole it buried the findings
// under thousands of lines. A person gets one line per area and the commands that show the detail.
function doctorSummary(
    result: Readonly<Record<string, unknown>>,
    diagnostics: readonly Diagnostic[],
    fixContext?: FixContext,
): string {
    if (typeof result.verdict !== 'string' || !Array.isArray(result.checks)) return renderHumanValue(result)
    const lines: string[] = []
    const errors = diagnostics.filter(({ severity }) => severity === 'error').length
    const warnings = diagnostics.filter(({ severity }) => severity === 'warning').length
    const findings = [errors > 0 ? plural(errors, 'error') : '', warnings > 0 ? plural(warnings, 'warning') : ''].filter(Boolean)
    lines.push(`Doctor: ${result.verdict}. ${findings.length === 0 ? 'No findings.' : `Findings: ${findings.join(' and ')}, listed below.`}`)
    // A script that gated on the exit code read every failing report as a pass. Said only when the
    // verdict is not pass, where it changes what the reader does.
    if (result.verdict !== 'pass') {
        lines.push('Exit code: 0 for every verdict that produced a report. To gate a script, read .result.verdict from doctor --json, '
            + 'or run preflight (the stack) or check (generated files), which exit nonzero on a failure.')
    }
    const tally = new Map<string, number>()
    for (const check of result.checks as readonly { verdict?: unknown }[]) {
        const verdict = String(check?.verdict).replaceAll('-', ' ')
        tally.set(verdict, (tally.get(verdict) ?? 0) + 1)
    }
    lines.push(`Checks: ${[...tally].map(([verdict, count]) => `${count} ${verdict}`).join(', ') || 'none ran'}.`)
    if (Array.isArray(result.comparisons) && result.comparisons.length > 0) lines.push(`Remote comparisons: ${result.comparisons.length}.`)
    const freshness = result.freshness as Readonly<{
        local?: { kind?: unknown; diagnostics?: unknown }; changes?: unknown; release?: Readonly<Record<string, unknown>>
    }> | undefined
    if (freshness?.local) {
        const changes = Array.isArray(freshness.changes) ? freshness.changes.length : 0
        const refused = freshness.local.kind !== 'complete' && Array.isArray(freshness.local.diagnostics)
            ? (freshness.local.diagnostics as readonly { code?: unknown }[]).map(({ code }) => String(code)) : []
        lines.push(`Generated files: ${refused.length > 0 ? `check refused (${refused.join(', ')})`
            : changes === 0 ? 'current' : `${plural(changes, 'change')} pending`}.`)
    }
    const overrides = result.surfaceOverrides as Readonly<{ kind?: unknown; activeOverrides?: unknown; changedOverrideOriginals?: unknown; code?: unknown }> | undefined
    if (overrides?.kind === 'complete' && Array.isArray(overrides.activeOverrides) && Array.isArray(overrides.changedOverrideOriginals)) {
        const active = (overrides.activeOverrides as readonly { name?: unknown }[]).map(({ name }) => String(name))
        const changed = (overrides.changedOverrideOriginals as readonly { name?: unknown }[]).map(({ name }) => String(name))
        lines.push(`Surface overrides: ${active.length === 0 ? 'none' : `${active.length} active (${active.join(', ')})`}`
            + `${changed.length === 0 ? '' : `; ${changed.length} changed upstream (${changed.join(', ')})`}.`)
    } else if (overrides) lines.push(`Surface overrides: not inspected (${String(overrides.code)}).`)
    if (Array.isArray(result.declarations) && result.declarations.length > 0) {
        const rows = result.declarations as readonly { subject?: unknown; state?: unknown }[]
        const named = (state: string) => rows.filter(row => row.state === state).map(row => String(row.subject).replaceAll('-', ' '))
        const declared = named('declared')
        const absent = named('not-declared')
        lines.push(`Declared: ${declared.join(', ') || 'nothing'}${absent.length === 0 ? '' : `; not declared: ${absent.join(', ')}`}.`)
        if (declared.includes('docs')) lines.push(`Documents: ${bindConfigPath(cockpitCommand('docs check'), fixContext)} checks them; doctor does not.`)
    }
    const readiness = result.readiness as Readonly<{ gaps?: unknown; noFinding?: unknown }> | undefined
    if (readiness && Array.isArray(readiness.gaps)) {
        const gaps = readiness.gaps as readonly { id?: unknown; level?: unknown; needs?: unknown; findings?: unknown }[]
        const clear = Array.isArray(readiness.noFinding) ? readiness.noFinding.length : 0
        lines.push(`Readiness: ${gaps.length === 0 ? 'no gaps' : plural(gaps.length, 'gap')}; ${plural(clear, 'other prerequisite')} with no finding.`)
        for (const gap of gaps) {
            const codes = Array.isArray(gap.findings) ? [...new Set((gap.findings as readonly { code?: unknown }[]).map(({ code }) => String(code)))] : []
            lines.push(`  ${String(gap.level)} ${String(gap.id)}: ${String(gap.needs)} (${codes.join(', ')})`)
        }
    }
    const release = freshness?.release
    if (release?.kind === 'known') {
        lines.push(`Release: ${release.currency === 'same-version' ? `${String(release.installedVersion)} is the latest`
            : `${String(release.latestVersion)} is published; ${String(release.installedVersion)} is installed`}.`)
    } else if (release?.kind === 'unknown') lines.push(`Release: unknown (${String(release.reason)}).`)
    lines.push(`Full report: ${bindConfigPath(cockpitCommand('doctor', { args: '--json' }), fixContext)}`)
    lines.push(`Generated file detail: ${bindConfigPath(cockpitCommand('check'), fixContext)}`)
    return `${lines.map(escapeForTerminal).join('\n')}\n${renderDiagnosticList(diagnostics, fixContext)}`
}

// Doctor exits 0 with a report whatever it finds, so its findings are the report: they print under
// its summary, where "listed below" points. On stderr, a reader of stdout alone (a pipe, or a tool
// that captures the streams apart) saw the count and only the findings a readiness gap names.
export function reportListsDiagnostics(command: string | undefined, outcome: Readonly<{ status: number; result: unknown }>): boolean {
    const result = outcome.result as Readonly<Record<string, unknown>> | null
    return command === 'doctor' && outcome.status === 0 && result !== null && typeof result === 'object'
        && typeof result.verdict === 'string' && Array.isArray(result.checks)
}

function renderDiagnosticList(diagnostics: readonly Diagnostic[], fixContext?: FixContext): string {
    if (diagnostics.length === 0) return ''
    const projected = projectDiagnostics(diagnostics, fixContext)
    return `${projected.diagnostics
        .map((diagnostic) => {
            const target = diagnostic.target ? ` [${escapeForTerminal(diagnostic.target)}]` : ''
            const guidance = projected.guidance.filter(row => row.code === diagnostic.code && row.target === diagnostic.target)
            const common = Object.prototype.hasOwnProperty.call(COMMON_REFUSAL_GUIDANCE, diagnostic.code)
                ? COMMON_REFUSAL_GUIDANCE[diagnostic.code]
                : undefined
            if (common) {
                const fix = diagnostic.fix ?? guidance[0]?.text ?? bindConfigPath(common.fix, fixContext)
                return `${diagnostic.severity.toUpperCase()} ${escapeForTerminal(diagnostic.code)}${target}\n`
                    + `What failed: ${escapeForTerminal(diagnostic.message)}\n`
                    + `Why it matters: ${escapeForTerminal(common.why)}\n`
                    + `Fix: ${escapeForTerminal(fix)}`
            }
            const fix = diagnostic.fix ? ` Fix: ${escapeForTerminal(diagnostic.fix)}` : ''
            const renderedGuidance = guidance.map(row => ` Guidance: ${escapeForTerminal(row.text)}`).join('')
            return `${diagnostic.severity.toUpperCase()} ${escapeForTerminal(diagnostic.code)}${target}: ${escapeForTerminal(diagnostic.message)}${fix}${renderedGuidance}`
        })
        .join('\n')}\n`
}

export function renderHumanDiagnostics(
    diagnostics: readonly Diagnostic[],
    review?: HumanReviewContext,
    fixContext?: FixContext,
    usageHint?: string,
): string {
    if (review) {
        const { command, outcome } = review
        if (outcome.result === null || typeof outcome.result !== 'object') return ''
        // The file's own lines, which JSON output carries exactly; only what could steer a terminal is escaped.
        if (command === 'env schema' && 'text' in outcome.result && typeof outcome.result.text === 'string') {
            return outcome.result.text.replace(/[^\t\r\n]+/g, escapeForTerminal)
        }
        // Work, grade, env and test commands return their whole result as the answer, and an unmet
        // gate, grade, step or unreadable source returns one with a failing status: the person needs that
        // evidence either way.
        if (command !== undefined && /^(?:work |env (?:keys|schema)$|test-run$|grade$)/.test(command)) return renderHumanValue(outcome.result)
        if (outcome.status !== 0) return ''
        if (command === 'sync' && 'dryRun' in outcome.result && outcome.result.dryRun === true
            && 'changes' in outcome.result && Array.isArray(outcome.result.changes)) {
            const changes = outcome.result.changes as readonly { operation: unknown; path: unknown }[]
            if (!changes.every((change) => change && (change.operation === 'write' || change.operation === 'remove')
                && typeof change.path === 'string')) return ''
            return changes.length === 0 ? 'No generated changes.\n'
                : `${changes.map((change) => `${change.operation} ${terminalSafeJson(change.path)}`).join('\n')}\n`
        }
        // A worktree bind that found the guard already bound wrote nothing.
        const guard = command === 'sync' && 'guard' in outcome.result ? outcome.result.guard as { root?: unknown; cockpit?: unknown; state?: unknown } | undefined : undefined
        const named = guard && typeof guard.root === 'string' && typeof guard.cockpit === 'string'
            ? { root: escapeForTerminal(guard.root), cockpit: escapeForTerminal(guard.cockpit) } : undefined
        if (named && guard?.state === 'already-bound') return `Nothing to bind: the guard of ${named.root} is already bound to ${named.cockpit}; nothing was written.\n`
        const bound = named && `the guard of ${named.root} to ${named.cockpit}`
        // An applied sync printed nothing, so a person at a terminal could not tell that it ran, or that
        // it left files to commit. One that changed no generated file but bound the guard, or wrote local
        // settings, said only "Nothing to sync" while the guard started working.
        if (command === 'sync' && 'dryRun' in outcome.result && outcome.result.dryRun === false
            && 'changes' in outcome.result && Array.isArray(outcome.result.changes)
            && 'paths' in outcome.result && Array.isArray(outcome.result.paths)) {
            const changes = outcome.result.changes as readonly { operation: unknown; path: unknown }[]
            if (!changes.every((change) => change && (change.operation === 'write' || change.operation === 'remove')
                && typeof change.path === 'string')) return ''
            const texts = (value: unknown) => Array.isArray(value) ? value.filter((text): text is string => typeof text === 'string') : []
            const local = texts('local' in outcome.result ? outcome.result.local : undefined)
            const grants = texts('agentGrants' in outcome.result ? outcome.result.agentGrants : undefined)
            const also = [bound && `Sync bound ${bound}.`,
                local.length ? `Sync updated files Git does not track: ${local.map(path => terminalSafeJson(path)).join(', ')}.` : undefined, ...grants.map(escapeForTerminal)]
                .filter(Boolean).map(line => `${line}\n`).join('')
            const changed = new Set(changes.map(change => change.path))
            const current = (outcome.result.paths as readonly unknown[]).filter(path => !changed.has(path)).length
            const files = (count: number) => `${count} ${count === 1 ? 'file' : 'files'}`
            const unchanged = `${current} generated ${current === 1 ? 'file was' : 'files were'} already current`
            if (changes.length === 0) return `${also ? 'No generated file changed' : 'Nothing to sync'}: all ${unchanged}.\n${also}`
            const written = changes.filter(change => change.operation === 'write').length
            const removed = changes.length - written
            return `${changes.map((change) => `${change.operation} ${terminalSafeJson(change.path)}`).join('\n')}\n`
                + `Sync ${[written ? `wrote ${files(written)}` : '', removed ? `removed ${files(removed)}` : ''].filter(Boolean).join(' and ')}; ${unchanged}. `
                + `Review them with git status --short and commit them so teammates get the same files.\n${also}`
        }
        if (command === 'logs' && 'lines' in outcome.result && Array.isArray(outcome.result.lines)) {
            return outcome.result.lines.length === 0 ? 'No log records.\n'
                : `${outcome.result.lines.map(line => escapeForTerminal(String(line))).join('\n')}\n`
        }
        if (command === 'doctor') {
            return doctorSummary(outcome.result as Readonly<Record<string, unknown>>, outcome.diagnostics ?? [], fixContext)
        }
        // An upgrade's next steps are a checklist, one line each, in the order a person takes them.
        if (command === 'upgrade' && 'next' in outcome.result && typeof outcome.result.next === 'string') {
            const { next, ...rest } = outcome.result
            return renderHumanValue(rest) + next.split('\n').map(line => `next: ${escapeForTerminal(line)}\n`).join('')
        }
        if (command === 'upgrade' || command === 'init' || command === 'stacks') {
            return renderHumanValue(outcome.result)
        }
        return command === undefined ? '' : bindConfigPath(lifecycleSummary(command, outcome.result as Readonly<Record<string, unknown>>), fixContext)
    }
    if (diagnostics.length === 0) return ''
    const hint = usageHint !== undefined && diagnostics.some(({ code }) => USAGE_ERROR_CODE.test(code)) ? usageHint : ''
    return `${renderDiagnosticList(diagnostics, fixContext)}${hint}`
}

export function renderJsonResponse(outcome: {
    result: unknown
    diagnostics: readonly Diagnostic[]
    evidence?: SetupRefusalEvidence
    invocation?: InvocationRecord
    progress?: Readonly<{ applied: readonly string[]; notApplied: readonly string[]; attempted?: readonly string[] }>
}, fixContext?: FixContext): string {
    const { result, diagnostics, evidence, progress, invocation } = outcome
    const projected = projectDiagnostics(diagnostics, fixContext)
    return `${terminalSafeJson({ result, diagnostics: projected.diagnostics,
        ...(projected.guidance.length === 0 ? {} : { guidance: projected.guidance }), ...(evidence === undefined ? {} : { evidence }),
        ...(progress === undefined ? {} : { progress }), ...(invocation === undefined ? {} : { invocation }) })}\n`
}
