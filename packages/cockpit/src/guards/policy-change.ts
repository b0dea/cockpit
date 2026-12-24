// Owns whether an edit of cockpit.toml widens what agents may do. Once the configuration differs from
// the one the guards were generated from, this classification decides whether only a sync an agent may
// run is needed (the edit does not widen, and the guard judges calls under it at once) or a person must
// confirm it at sync (it widens, and the guard keeps judging calls under the configuration last synced).
// It is the one rule for who may change what agents may do: an agent may apply everything else, and
// a widening waits for a person's yes at `cockpit approve`.
// It fails closed: a field with no rule here widens whenever it changes, so a field added to the
// schema later is a person's decision until someone writes down why it is not. A rule exists only
// for a field that cannot widen the guard's trust inputs (the commands agents run unprompted, the
// roots they write, the secrets they are kept from, what grades their work) in the direction it
// admits. Browser and command fields remain person-held, and so do the work and testing fields that
// decide what runs or what grades the work. Guard and MCP changes are admitted only in the restrictive
// directions named below.
// The rules read the configuration rather than compare the guard policy each side would build: most
// of what they judge (Compose files and profiles, resettable volumes, the tools guarded, a sibling's
// operator gate) never reaches that policy, and building it observes the checkouts on disk.
import { realpathSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { parseRecordedCockpitConfigBytes, readBoundedInput, recordedOverlayText } from '../config/load.js'
import type { ENVIRONMENT_CODES, EnvironmentDiagnostic } from '../environment/contract.js'
import { hasErrorCode } from '../environment/contract.js'
import { cockpitCommand, formatShellCommand, oneCommandLine } from '../fix-catalogue.js'
import { McpAllowedTools, type CockpitConfig } from '../schema.js'
import { sha256Hex } from '../sha256.js'
import { GUARD_HELD_CALLS, GUARD_UNHELD_CALLS } from '../surfaces/harness-registry.js'
import { currentOverlaySourcesSha256, overlaySourcesSha256 } from '../surfaces/overlay-sources.js'
import { guardIdentityRecorded } from './guard-record.js'
import { boundApproveArgv, checkoutOf, unboundLinkedWorktree, unboundWorktreeBindArgv } from './linked-worktree.js'
import { GUARD_LOCAL_PATHS, parseGuardIdentityConfig, type GuardIdentityConfig } from './local-identity.js'
import { GUARD_RULE_NAMES, GUARD_RULE_RANK, guardRuleAction, type GuardRuleOverrides } from './rules.js'
import { relatedCheckoutHoldsRoot, relatedCheckoutPath } from './related-checkouts.js'

type PolicyChange = Readonly<{ kind: 'non-widening' }> | Readonly<{ kind: 'widening'; fields: readonly string[] }>

// Each rule returns the field paths that widen; `at` is the path as cockpit.toml spells it. A rule
// declares the shape it reads, and the walk hands it the values found at its path.
type Rule = (before: never, after: never, at: string) => readonly string[]
type Rules = Readonly<Record<string, Rule>>

const safe: Rule = () => []
const gains = (from: readonly unknown[], to: readonly unknown[]) => to.some(row => !from.some(was => isDeepStrictEqual(was, row)))
/** A list that may lose rows but not gain one. */
const onlyRemoves: Rule = (before: readonly unknown[] = [], after: readonly unknown[] = [], at: string) => gains(before, after) ? [at] : []
/** A list that may gain rows but not lose one. */
const onlyAdds: Rule = (before: readonly unknown[] = [], after: readonly unknown[] = [], at: string) => gains(after, before) ? [at] : []

/** A number that may fall but not rise. */
const onlyLowers: Rule = (before: unknown, after: unknown, at: string) => typeof before === 'number' && typeof after === 'number' && after <= before ? [] : [at]

function plainObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** The paths under `at` that differ in a way no rule admits; a rule is looked up by its path from the walk's root. */
function walk(before: unknown, after: unknown, rules: Rules, at: string, key = ''): string[] {
    const rule = rules[key]
    if (rule) return [...rule(before as never, after as never, at)]
    if (plainObject(before) && plainObject(after)) {
        return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap(name =>
            walk(before[name], after[name], rules, at ? `${at}.${name}` : name, key ? `${key}.${name}` : name))
    }
    return isDeepStrictEqual(before, after) ? [] : [at]
}

/** A list of rows named by `id`, the same rows in the same order, that may differ only where `rules` admits. */
const sameRows = (rules: Rules): Rule => (before: readonly Readonly<{ id: string }>[] = [], after: readonly Readonly<{ id: string }>[] = [], at: string) =>
    before.length === after.length && before.every((row, index) => row.id === after[index]!.id && walk(row, after[index], rules, at).length === 0) ? [] : [at]

// Removing an unchanged approval disables a server; a changed digest or new name admits a new process.
const approvalRemovals: Rule = (before: unknown, after: unknown, at: string) => {
    const from = before ?? {}
    const to = after ?? {}
    if (!plainObject(from) || !plainObject(to)) return [at]
    return Object.keys(to).filter(name => !Object.hasOwn(from, name) || !isDeepStrictEqual(from[name], to[name]))
        .map(name => `${at}.${name}`)
}

// Absence permits every tool; an explicit list may only retain or lose names.
const toolRestrictionNarrowing: Rule = (before: unknown, after: unknown, at: string) => {
    const from = McpAllowedTools.safeParse(before === undefined ? {} : before)
    const to = McpAllowedTools.safeParse(after === undefined ? {} : after)
    if (!from.success || !to.success) return [at]
    return Object.keys(from.data).filter(name => !Object.hasOwn(to.data, name)
        || gains(from.data[name]!, to.data[name]!)).map(name => `${at}.${name}`)
}

// Revoking an approval or narrowing a tool list never needs a person; starts_stack only sets how long
// Codex waits for a server to answer.
const mcpPolicyWideningFields: Rule = (before: unknown, after: unknown, at: string) =>
    walk(before ?? {}, after ?? {}, { approved: approvalRemovals, allowed_tools: toolRestrictionNarrowing, starts_stack: safe }, at)

// The fields of an existing sibling that say what it is for. Everything else about a sibling decides
// what the agent may write or read: its directory is a writable root, its environment files are the
// instances the guard protects, its guides are copied into every agent's instructions, and its derived
// MCP sources start processes outside the guard.
const SIBLING_RULES: Rules = {
    purpose: safe,
    host_reason: safe,
    // Only the stale-stack warning reads these.
    rebuild_inputs: safe,
    toolchain: safe,
    // Setup offers the pointer only where its command line asks too, and an agent may write that guide itself.
    instruction_pointer: safe,
    // An operator gate keeps a sibling out of default runs; adding one narrows, removing one widens.
    gate: (before, after, at) => before !== undefined && after === undefined ? [at] : [],
}

// A new sibling is a new root the agent may write, wherever its directory is, so only a removed or
// described one is compared field by field.
const siblings: Rule = (before: CockpitConfig['sibling'], after: CockpitConfig['sibling'], at: string) => [
    ...before.flatMap(row => {
        const now = after.find(candidate => candidate.slug === row.slug)
        // A removed sibling takes its instance protection with it, and its directory leaves the guard's view.
        return now ? walk(row, now, SIBLING_RULES, `${at}.${row.slug}`) : [`${at}.${row.slug}`]
    }),
    ...after.filter(row => !before.some(candidate => candidate.slug === row.slug)).map(row => `${at}.${row.slug}`),
]

// A built-in rule moved toward allow (deny to approve, approve to allow) lets agents do more; removing a setting
// returns the rule to its default, which widens where the setting was stricter.
const guardRules: Rule = (before: GuardRuleOverrides = {}, after: GuardRuleOverrides = {}, at: string) => GUARD_RULE_NAMES
    .filter(name => GUARD_RULE_RANK[guardRuleAction(name, after)] > GUARD_RULE_RANK[guardRuleAction(name, before)]).map(name => `${at}.${name}`)

// What a stage runs, and which stages a gate runs, stay a person's: test-run runs them unprompted.
const STAGE_RULES: Rules = { timeout_seconds: safe }
// The text that says which kind of change calls for the gate.
const GATE_RULES: Rules = { changes: safe }

// Keyed by schema path from the configuration's root.
const CHANGE_RULES: Rules = {
    'cockpit.guide_cap': safe,
    'guards.allow': onlyRemoves,
    'guards.deny': onlyAdds,
    // An approval only asks a person about what would otherwise run; a denial still refuses it.
    'guards.approve': onlyAdds,
    'guards.rules': guardRules,
    'guards.read_paths': onlyRemoves,
    // Handing named external reads to the agent tool's own permissions widens; returning to grants narrows.
    'guards.external_reads': (before: string | undefined, after: string | undefined, at: string) => after === 'native' && before !== 'native' ? [at] : [],
    // A secret path keeps agents out of it; removing one hands its contents back to them.
    'guards.secret_paths': onlyAdds,
    // A related checkout is a location agents may read.
    'guards.related_checkouts': onlyRemoves,
    // A write path is a location outside the roots agents may write.
    'guards.write_paths': onlyRemoves,
    'guards.hosted_db_hosts': onlyAdds,
    'guards.vendor_endpoint_hosts': onlyAdds,
    'guards.protected_branches': onlyAdds,
    // Only guard prove reads it, to check the guard's answers; it changes none of them.
    'guards.cases': safe,
    mcp: mcpPolicyWideningFields,
    sibling: siblings,
    ports: safe,
    'environment.compose_files': onlyRemoves,
    // A profile starts more of the Compose files' services, as a new Compose file does.
    'environment.profiles': onlyRemoves,
    // Only the stale-stack warning reads these.
    'environment.install_policies': safe,
    // Reset deletes exactly these volumes.
    'environment.resettable_volumes': onlyRemoves,
    // Addresses derived from leased ports, and the floor the host is held to: neither reaches the guard.
    'environment.entrypoint_derivatives': safe,
    'environment.machine': safe,
    // Removing a tool deletes its guard registration.
    'surfaces.tools': onlyAdds,
    // A stage, check or evaluator that times out never passes, so no timeout lets work through.
    'testing.stages': sameRows(STAGE_RULES),
    'testing.gates': sameRows(GATE_RULES),
    'work.verification_timeout_seconds': safe,
    'work.evaluator_timeout_seconds': safe,
    'work.attempt_cap': onlyLowers,
    'work.wip_cap': onlyLowers,
    // Only docs check reads living documents. The decision paths stay a person's: work orders
    // never count changes under them as out of scope.
    'docs.living': safe,
}

/**
 * Every schema path a rule names, so a test can hold each to a field the schema still has: a rule
 * whose path was renamed away never matches, and its field silently falls back to the default.
 * A path with `[]` names a field of a row.
 */
export const POLICY_CHANGE_RULE_PATHS: readonly string[] = Object.freeze([...Object.keys(CHANGE_RULES),
    ...Object.entries({ sibling: SIBLING_RULES, 'testing.stages': STAGE_RULES, 'testing.gates': GATE_RULES })
        .flatMap(([list, rules]) => Object.keys(rules).map(field => `${list}[].${field}`))])

/** Where the configuration applies: the cockpit root and the home directory its paths resolve from. */
export type PolicyChangeContext = Readonly<{ root: string; home: string }>

/**
 * The related checkouts as the guard resolves them for `context`, without an entry that is or holds the cockpit root
 * or a declared sibling's, which the guard drops. A sibling a checkout serves from elsewhere is left out of the
 * roots, so an entry naming it still counts.
 */
function relatedCheckouts(config: CockpitConfig, { root, home }: PolicyChangeContext): readonly string[] {
    const siblings = resolve(root, config.cockpit.siblings_root)
    const roots = [root, ...config.sibling.map(sibling => resolve(siblings, sibling.dir))]
    return [...new Set(config.guards.related_checkouts.map(spelled => relatedCheckoutPath(spelled, root, home)))]
        .filter(path => !relatedCheckoutHoldsRoot(path, roots))
}

/**
 * Whether `after` lets agents do anything `before` did not, over the loaded configurations. Only a
 * difference a rule above proves safe is non-widening; every other difference widens. With `context`,
 * related checkouts are compared as the guard resolves them there; without it, as spelled.
 */
export function policyChange(before: CockpitConfig, after: CockpitConfig, context?: PolicyChangeContext): PolicyChange {
    const resolved = (config: CockpitConfig) => context
        ? { ...config, guards: { ...config.guards, related_checkouts: relatedCheckouts(config, context) } } : config
    const fields = walk(resolved(before), resolved(after), CHANGE_RULES, '')
    return fields.length ? { kind: 'widening', fields: [...new Set(fields)] } : { kind: 'non-widening' }
}

type GuardConfigChange = Readonly<{ kind: 'unchanged' | 'unrecorded' }> | PolicyChange

/**
 * A configuration and the digest of the overlay source files it names, which cockpit.toml itself does not hold;
 * undefined where the caller does not judge them, or one cannot be read, which rendering refuses by name.
 */
type JudgedConfig = Readonly<{ sha256: string; config: CockpitConfig; overlaysSha256: string | undefined }>
type RecordedConfig = Readonly<{ configSha256: string; overlaysSha256: string | undefined; config: Uint8Array | undefined }>

// Overlay text instructs agents and can register hooks, so new text widens whatever it says.
const OVERLAY_TEXT = 'surfaces.overlays source files'

/**
 * How the current configuration differs from the one the guards were generated from. `recorded.config` is
 * the copy sync kept of that configuration; one missing, or not the configuration `recorded.configSha256`
 * names, cannot show the edit is safe.
 */
function guardConfigChange(recorded: RecordedConfig, current: JudgedConfig, context: PolicyChangeContext): GuardConfigChange {
    const newText = (was: string) => current.overlaysSha256 !== undefined && current.overlaysSha256 !== was
    if (current.sha256 === recorded.configSha256) {
        // An unchanged file recorded without the digest still loads, so it names no overlay.
        return recorded.overlaysSha256 !== undefined && newText(recorded.overlaysSha256) ? { kind: 'widening', fields: [OVERLAY_TEXT] } : { kind: 'unchanged' }
    }
    const before = recorded.config && sha256Hex(recorded.config) === recorded.configSha256 ? parseRecordedCockpitConfigBytes(recorded.config) : undefined
    if (!before) return { kind: 'unrecorded' }
    const change = policyChange(before, current.config, context)
    const text = recorded.overlaysSha256 ?? overlaySourcesSha256(recordedOverlayText(recorded.config!).map(({ path, bytes }) => ({ path, sha256: sha256Hex(bytes) })))
    return newText(text) ? { kind: 'widening', fields: [...change.kind === 'widening' ? change.fields : [], OVERLAY_TEXT] } : change
}

/** What changed, for a message: the file a person or agent edited. */
const editedInput = (fields: readonly string[]) => fields.length === 1 && fields[0] === OVERLAY_TEXT ? 'an overlay source file' : 'cockpit.toml'

/** Why a changed configuration needs a person before the guard applies it, for a hold or a check. */
export function guardConfigHeldReason(change: Exclude<GuardConfigChange, Readonly<{ kind: 'unchanged' | 'non-widening' }>>): string {
    return change.kind === 'widening'
        ? `it widens what agents may do (${change.fields.join(', ')})`
        : `the configuration they were generated from is missing from ${GUARD_LOCAL_PATHS.generatedConfig}, no longer loads there or is not one sync recorded, so the edit cannot be shown not to widen what agents may do`
}


/**
 * How the configuration at `configPath` differs from the one its guard record holds (see `readGuardRecord`), or
 * undefined where no guard was generated for it: nothing holds an agent there, as on a first sync.
 */
export async function observeGuardConfigChange(configPath: string, current: JudgedConfig): Promise<GuardConfigChange | undefined> {
    const recorded = await readGuardRecord(configPath)
    if (!recorded) return undefined
    if ('unauthenticated' in recorded) return { kind: 'unrecorded' }
    // The guard resolves related checkouts from the real cockpit root and the home directory.
    const context = { root: await realpath(dirname(configPath)), home: homedir() }
    return guardConfigChange(recorded, current, context)
}

type GuardRecord = RecordedConfig | Readonly<{ unauthenticated: string }>

/**
 * The record sync kept at the canonical `root` for the configuration at canonical `configPath`, with the identity it
 * names; a reason where an identity file is there but is not one sync recorded for that root and file; undefined where
 * there is none. Sync records each identity it writes below the home directory, which no agent writes: an identity
 * committed to a branch and checked out with a new worktree, or copied into one, would otherwise name a configuration
 * of the agent's choosing as the one last synced.
 */
async function readOwnGuardRecord(root: string, configPath: string): Promise<Readonly<{ identity: GuardIdentityConfig; config: Uint8Array | undefined }> | string | undefined> {
    const local = async (path: string) => {
        try {
            const read = await readBoundedInput(join(root, path))
            return read.kind === 'complete' ? read.bytes : undefined
        } catch (error) {
            if (hasErrorCode(error, 'ENOENT')) return undefined
            throw error
        }
    }
    let identityBytes
    try { identityBytes = await readBoundedInput(join(root, GUARD_LOCAL_PATHS.identity)) }
    catch (error) { if (hasErrorCode(error, 'ENOENT')) return undefined; throw error }
    const identity = identityBytes.kind === 'complete' ? parseGuardIdentityConfig(identityBytes.bytes.toString('utf8')) : undefined
    if (identityBytes.kind !== 'complete' || identity?.root !== root || identity.configPath !== configPath || !guardIdentityRecorded(root, identityBytes.bytes)) {
        return `${join(root, GUARD_LOCAL_PATHS.identity)} is not the guard identity sync recorded for ${configPath}`
    }
    return { identity, config: await local(GUARD_LOCAL_PATHS.generatedConfig) }
}

/**
 * The record of the configuration last synced that governs the cockpit configured at `configPath`: the one sync kept
 * there, or, in a linked worktree whose own record is missing or not one sync recorded there, the one its main
 * checkout's sync kept at the same place. That checkout's guard judges calls in such a worktree, and an agent may add the
 * worktree at will, so its first sync is compared with what the main checkout synced: compared with nothing, it would
 * record a widening as on a first sync. A reason, which holds a change as unrecorded, where a record is there that sync
 * did not record for this file and none that it did governs; undefined where neither checkout holds one.
 */
async function readGuardRecord(configPath: string): Promise<GuardRecord | undefined> {
    const real = await realpath(dirname(configPath))
    let file: string
    try { file = await realpath(configPath) }
    catch (error) { if (!hasErrorCode(error, 'ENOENT')) throw error; file = join(real, basename(configPath)) }
    const own = await readOwnGuardRecord(real, file)
    if (own !== undefined && typeof own !== 'string') return { ...own.identity, config: own.config }
    const checkout = checkoutOf(real)
    const mainRoot = checkout === undefined || checkout.top === checkout.main ? undefined : join(checkout.main, relative(checkout.top, real))
    const main = mainRoot === undefined ? undefined : await readOwnGuardRecord(mainRoot, join(mainRoot, basename(configPath)))
    if (main !== undefined && typeof main !== 'string') return { ...main.identity, config: main.config }
    const unauthenticated = own ?? main
    return unauthenticated === undefined ? undefined : { unauthenticated }
}

function configuredRoot(configPath: string): string {
    const root = dirname(resolve(configPath))
    try { return realpathSync(root) } catch (error) { if (!hasErrorCode(error, 'ENOENT', 'ENOTDIR')) throw error; return root }
}

/** How an agent binds the guard of the unbound linked worktree at canonical `root`, after a comma, or nothing where its main checkout has no guard. */
function bindLine(root: string): string {
    const bind = unboundWorktreeBindArgv(root)
    return bind ? `, and an agent binds the worktree's guard to what its main checkout synced: \`${formatShellCommand(bind)}\`` : ''
}

/**
 * The approve line for the cockpit configured at `configPath`: in a linked worktree, the cockpit its guard is bound to,
 * when npx would run one installed there that an agent may have written.
 */
function approveLine(configPath: string): string {
    const root = configuredRoot(configPath)
    const bound = boundApproveArgv(root)
    return `\`${bound ? oneCommandLine([formatShellCommand(bound)], root) : 'cd <the cockpit root> && npx --no cockpit approve'}\``
}

/**
 * Sync's refusal of an edit that widens the guard, or of one it cannot compare because the record of the
 * configuration last synced is missing or no longer loads, until a person confirms it.
 */
export function guardWideningUnconfirmedDiagnostic(fields: readonly string[] | 'unrecorded', configPath: string): EnvironmentDiagnostic {
    const reason = fields === 'unrecorded' ? guardConfigHeldReason({ kind: 'unrecorded' }) : `widens what agents may do (${fields.join(', ')})`
    return { severity: 'error' as const, target: 'guard',
        code: 'GUARD_CONFIG_WIDENED' as const satisfies typeof ENVIRONMENT_CODES.GUARD_CONFIG_WIDENED,
        message: `${fields === 'unrecorded' ? 'cockpit.toml' : editedInput(fields)} changed since the guards were generated and ${reason}; nothing was written, as sync applies it only once a person confirms it`,
        fix: `this needs a person: they run ${approveLine(configPath)} in a terminal outside the agent, or the change is reverted` }
}

/** What `check` reports about an edit the guards were not regenerated for, or nothing. */
export async function inspectGuardConfigChange(configPath: string,
    current: Readonly<{ sha256: string; config: CockpitConfig }>): Promise<readonly EnvironmentDiagnostic[]> {
    const change = await observeGuardConfigChange(configPath, { ...current, overlaysSha256: currentOverlaySourcesSha256(dirname(configPath), current.config) })
    if (!change || change.kind === 'unchanged') return []
    if (change.kind === 'non-widening') return [{ severity: 'warning' as const, target: 'guard',
        code: 'GUARD_CONFIG_UNSYNCED' as const satisfies typeof ENVIRONMENT_CODES.GUARD_CONFIG_UNSYNCED,
        message: 'cockpit.toml changed since the guards were generated without widening what agents may do; the guard judges agent calls under it, while the generated files still follow the configuration last synced until it is synced',
        // The guard refuses an agent's sync in a linked worktree no sync has bound; there the agent's route is the bind,
        // which copies only the configuration its main checkout synced.
        fix: unboundLinkedWorktree(configuredRoot(configPath))
            ? `a person runs ${cockpitCommand('sync', { config: configPath })} in a terminal outside the agent, since the guard refuses an agent's sync in a linked worktree no sync has bound; or correct or revert the edit${
                bindLine(configuredRoot(configPath))}`
            : `run ${cockpitCommand('sync', { config: configPath })}; an agent may run it while the guard can build its policy from the edit. Where it cannot, calls are judged under the configuration last synced and an agent's sync is refused: correct or revert the edit, or a person runs ${approveLine(configPath)} in a terminal outside the agent` }]
    return [{ severity: 'error' as const, target: 'guard',
        code: 'GUARD_CONFIG_WIDENED' as const satisfies typeof ENVIRONMENT_CODES.GUARD_CONFIG_WIDENED,
        message: `${change.kind === 'widening' ? editedInput(change.fields) : 'cockpit.toml'} changed since the guards were generated and ${guardConfigHeldReason(change)}; ${change.kind === 'widening'
            ? 'the guard judges agent calls under the configuration last synced, and refuses an agent\'s sync or upgrade, until a person syncs'
            : `the guard holds ${GUARD_HELD_CALLS} until a person syncs, while ${GUARD_UNHELD_CALLS} continue`}`,
        fix: change.kind === 'widening'
            ? `this needs a person: they run ${approveLine(configPath)} in a terminal outside the agent, or the change is reverted`
            : `a person reads the change and runs ${cockpitCommand('sync', { config: configPath })} in a terminal outside the agent, or the change is reverted` }]
}
