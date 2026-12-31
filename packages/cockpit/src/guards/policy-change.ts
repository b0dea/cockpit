// Owns whether an edit of cockpit.toml widens what agents may do. Once the configuration differs from
// the one the guards were generated from, this classification decides whether only a sync an agent may
// run is needed (the edit does not widen, and the guard judges calls under it at once) or a person must
// confirm it at sync (it widens, and the guard keeps judging calls under the configuration last synced).
// It is the one rule for who may change what agents may do: an agent may apply everything else, and
// a widening waits for a person's yes, at `cockpit approve` or at a sync they run in a terminal.
// It fails closed: a field with no rule here widens whenever it changes, so a field added to the
// schema later is a person's decision until someone writes down why it is not. A rule exists only
// for a field that cannot widen the guard's trust inputs (the commands agents run unprompted, the
// roots they write, the secrets they are kept from, what grades their work) in the direction it
// admits. Command fields remain person-held, and so do the work and testing fields that
// decide what runs or what grades the work. Guard and MCP changes are admitted only in the restrictive
// directions named below.
// The rules read the configuration rather than compare the guard policy each side would build: most
// of what they judge (Compose files and profiles, resettable volumes, the tools guarded, a sibling's
// operator gate) never reaches that policy, and building it observes the checkouts on disk.
import { realpathSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { parseRecordedCockpitConfigBytes, readBoundedInput, recordedOverlayText } from '../config/load.js'
import type { ENVIRONMENT_CODES, EnvironmentDiagnostic } from '../environment/contract.js'
import { hasErrorCode } from '../environment/contract.js'
import { cockpitCommand, formatShellCommand, oneCommandLine } from '../fix-catalogue.js'
import { McpAllowedTools, type CockpitConfig } from '../schema.js'
import { sha256Hex } from '../sha256.js'
import { GUARD_HELD_CALLS, GUARD_UNHELD_CALLS } from '../surfaces/harness-registry.js'
import { currentOverlayDigests, overlaySourcesSha256, overlayTextOpen, type OverlayDigests } from '../surfaces/overlay-sources.js'
import { guardIdentityRecorded } from './guard-record.js'
import { boundApproveArgv, checkoutOf, ownSyncCommand, unboundLinkedWorktree, unboundWorktreeBindArgv } from './linked-worktree.js'
import { GUARD_LOCAL_PATHS, parseGuardIdentityConfig, type GuardIdentityConfig } from './local-identity.js'
import { GUARD_RULE_NAMES, GUARD_RULE_RANK, guardRuleAction, type GuardRuleOverrides } from './rules.js'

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
    // Only the stale-stack warning reads these.
    rebuild_inputs: safe,
    toolchain: safe,
    // Agents may already edit every declared sibling; `mount` only says which containers see it. The gate below reads it.
    mount: safe,
    protected_branches: onlyAdds,
    // An operator gate keeps a sibling out of default runs; adding one narrows, removing one widens.
    gate: (before, after, at) => before !== undefined && after === undefined ? [at] : [],
}

// A new sibling is a new root the agent may write, wherever its directory is, so only a removed or
// described one is compared field by field.
const siblings: Rule = (before: CockpitConfig['sibling'], after: CockpitConfig['sibling'], at: string) => [
    ...before.flatMap(row => {
        const now = after.find(candidate => candidate.slug === row.slug)
        // A removed sibling takes its instance protection with it, and its directory leaves the guard's view.
        if (!now) return [`${at}.${row.slug}`]
        // An operator gate holds the profile the sibling is mounted under, so moving it to another opens the gate.
        const ungated = row.gate !== undefined && row.mount !== now.mount ? [`${at}.${row.slug}.mount`] : []
        return [...walk(row, now, SIBLING_RULES, `${at}.${row.slug}`), ...ungated]
    }),
    ...after.filter(row => !before.some(candidate => candidate.slug === row.slug)).map(row => `${at}.${row.slug}`),
]

// A sibling's own list replaces the cockpit's, so where either side declares one, the branches that were protected there are
// compared with those that will be: a list added, shortened or removed widens when it leaves a branch out. A sibling with a
// list on neither side follows the cockpit's, which its own rule judges.
function withEffectiveBranches(config: CockpitConfig, other: CockpitConfig): CockpitConfig {
    const lists = (row: CockpitConfig['sibling'][number]) => row.protected_branches !== undefined
        || other.sibling.some(peer => peer.slug === row.slug && peer.protected_branches !== undefined)
    return { ...config, sibling: config.sibling.map(row => lists(row) ? { ...row, protected_branches: row.protected_branches ?? config.guards.protected_branches } : row) }
}

// A built-in rule moved toward allow (deny to ask, ask to approve, approve to allow) lets agents do more; removing a setting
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
    'guards.deny': onlyAdds,
    // A command a person is asked about: removing the entry lets the agent tool decide alone.
    'guards.ask': onlyAdds,
    'guards.rules': guardRules,
    // A secret path keeps agents out of it; removing one hands its contents back to them.
    'guards.secret_paths': onlyAdds,
    // A write path is a location outside the roots agents may write.
    'guards.write_paths': onlyRemoves,
    'guards.hosted_db_hosts': onlyAdds,
    'guards.vendor_endpoint_hosts': onlyAdds,
    'guards.protected_branches': onlyAdds,
    mcp: mcpPolicyWideningFields,
    sibling: siblings,
    ports: safe,
    'environment.compose_files': onlyRemoves,
    // Files of the cockpit a service may mount.
    'environment.mounted_paths': onlyRemoves,
    // A profile starts more of the Compose files' services, as a new Compose file does.
    'environment.profiles': onlyRemoves,
    // Only the stale-stack warning reads these.
    'environment.install_policies': safe,
    // Reset deletes exactly these volumes.
    'environment.resettable_volumes': onlyRemoves,
    // Addresses derived from leased ports, and the floor the host is held to: neither reaches the guard.
    'environment.machine': safe,
    // Removing a tool deletes its guard registration.
    'surfaces.tools': onlyAdds,
    // A stage that times out never passes, so no timeout lets work through.
    'testing.stages': sameRows(STAGE_RULES),
    'testing.gates': sameRows(GATE_RULES),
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

/**
 * Whether `after` lets agents do anything `before` did not, over the loaded configurations. Only a
 * difference a rule above proves safe is non-widening; every other difference widens.
 */
export function policyChange(before: CockpitConfig, after: CockpitConfig): PolicyChange {
    const fields = walk(withEffectiveBranches(before, after), withEffectiveBranches(after, before), CHANGE_RULES, '')
    return fields.length ? { kind: 'widening', fields: [...new Set(fields)] } : { kind: 'non-widening' }
}

type GuardConfigChange = Readonly<{ kind: 'unchanged' | 'unrecorded' }> | PolicyChange

/**
 * A configuration and the digests of the overlay source files it names, which cockpit.toml itself does not hold;
 * undefined where the caller does not judge them, or one cannot be read, which rendering refuses by name.
 */
type JudgedConfig = Readonly<{ sha256: string; config: CockpitConfig; overlays: OverlayDigests | undefined }>
type RecordedConfig = Readonly<{ configSha256: string; overlaysSha256: string | undefined; config: Uint8Array | undefined }>

// Overlay text instructs agents and can register hooks, so new text widens whatever it says, unless plain instructions are open to agents.
const OVERLAY_TEXT = 'surfaces.overlays source files'

/** `config` without the overlays that only add rules, skills or agents: hooks run something, and a replacement changes cockpit's own text. */
const withoutPlainOverlays = (config: CockpitConfig): CockpitConfig => ({ ...config, surfaces: { ...config.surfaces,
    overlays: config.surfaces.overlays.filter(overlay => overlay.feature === 'hooks' || overlay.replaces !== undefined) } })

/**
 * How the current configuration differs from the one the guards were generated from. `recorded.config` is
 * the copy sync kept of that configuration; one missing, or not the configuration `recorded.configSha256`
 * names, cannot show the edit is safe.
 */
function guardConfigChange(recorded: RecordedConfig, current: JudgedConfig): GuardConfigChange {
    const config = recorded.config && sha256Hex(recorded.config) === recorded.configSha256 ? recorded.config : undefined
    // An identity without the digest is from a release whose cockpit.toml held the text itself. That file still loads, so its
    // overlays are compared even where cockpit.toml did not change.
    const text = recorded.overlaysSha256
        ?? overlaySourcesSha256(config ? recordedOverlayText(config) : [])
    const before = config && parseRecordedCockpitConfigBytes(config)
    // The recorded digest leaves plain instructions out where the rule was open then, so closing it is no edit of them.
    const judged = before && overlayTextOpen(before) ? current.overlays?.running : current.overlays?.approved
    const overlays = judged !== undefined && judged !== text ? [OVERLAY_TEXT] : []
    if (current.sha256 === recorded.configSha256) return overlays.length > 0 ? { kind: 'widening', fields: overlays } : { kind: 'unchanged' }
    if (!before) return { kind: 'unrecorded' }
    // Where plain instructions are open to agents under both, so is declaring the file that holds them; its text is judged above.
    const open = overlayTextOpen(before) && overlayTextOpen(current.config)
    const change = policyChange(...open ? [withoutPlainOverlays(before), withoutPlainOverlays(current.config)] as const : [before, current.config] as const)
    return overlays.length > 0 ? { kind: 'widening', fields: [...change.kind === 'widening' ? change.fields : [], ...overlays] } : change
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
    return guardConfigChange(recorded, current)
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
 * The line a person runs to be asked about a waiting change of the cockpit.toml at `configPath`: approve, which in a linked
 * worktree is that of the cockpit its guard is bound to when npx would run one installed there that an agent may have
 * written, or the worktree's own sync where that approve cannot sync it.
 */
export function wideningLine(configPath: string): string {
    const root = configuredRoot(configPath)
    const own = ownSyncCommand(join(root, basename(configPath)))
    if (own !== undefined) return `\`${oneCommandLine([own], root)}\``
    const bound = boundApproveArgv(join(root, basename(configPath)))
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
        fix: `this needs a person: they run ${wideningLine(configPath)} in a terminal outside the agent, or the change is reverted` }
}

/** What `check` reports about an edit the guards were not regenerated for, or nothing. */
export async function inspectGuardConfigChange(configPath: string,
    current: Readonly<{ sha256: string; config: CockpitConfig }>): Promise<readonly EnvironmentDiagnostic[]> {
    const change = await observeGuardConfigChange(configPath, { ...current, overlays: currentOverlayDigests(dirname(configPath), current.config) })
    if (!change || change.kind === 'unchanged') return []
    if (change.kind === 'non-widening') return [{ severity: 'warning' as const, target: 'guard',
        code: 'GUARD_CONFIG_UNSYNCED' as const satisfies typeof ENVIRONMENT_CODES.GUARD_CONFIG_UNSYNCED,
        message: 'cockpit.toml changed since the guards were generated without widening what agents may do; the guard judges agent calls under it, while the generated files still follow the configuration last synced until it is synced',
        // The guard refuses an agent's sync in a linked worktree no sync has bound; there the agent's route is the bind,
        // which copies only the configuration its main checkout synced.
        fix: unboundLinkedWorktree(configuredRoot(configPath))
            ? `a person runs ${cockpitCommand('sync', { config: configPath })} in a terminal outside the agent, since the guard refuses an agent's sync in a linked worktree no sync has bound; or correct or revert the edit${
                bindLine(configuredRoot(configPath))}`
            : `run ${cockpitCommand('sync', { config: configPath })}; an agent may run it while the guard can build its policy from the edit. Where it cannot, calls are judged under the configuration last synced and an agent's sync is refused: correct or revert the edit, or a person runs ${wideningLine(configPath)} in a terminal outside the agent` }]
    return [{ severity: 'error' as const, target: 'guard',
        code: 'GUARD_CONFIG_WIDENED' as const satisfies typeof ENVIRONMENT_CODES.GUARD_CONFIG_WIDENED,
        message: `${change.kind === 'widening' ? editedInput(change.fields) : 'cockpit.toml'} changed since the guards were generated and ${guardConfigHeldReason(change)}; ${change.kind === 'widening'
            ? 'the guard judges agent calls under the configuration last synced, and refuses an agent\'s sync, until a person syncs'
            : `the guard holds ${GUARD_HELD_CALLS} until a person syncs, while ${GUARD_UNHELD_CALLS} continue`}`,
        fix: change.kind === 'widening'
            ? `this needs a person: they run ${wideningLine(configPath)} in a terminal outside the agent, or the change is reverted`
            : `a person reads the change and runs ${cockpitCommand('sync', { config: configPath })} in a terminal outside the agent, or the change is reverted` }]
}
