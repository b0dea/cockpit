// Owns: the variables a command of the product's own finds this checkout's stack and siblings with, read from the retained
// lease without starting, holding or changing anything. `session`, the seed and every test stage get the same ones.
import { dirname } from 'node:path'

import { loadCockpitConfig } from '../config/load.js'
import { executeProbe } from '../environment-exec/execute.js'
import { cockpitCommand } from '../fix-catalogue.js'
import { refusalOutcome } from '../refusal.js'
import { decodeLifecycleRecord } from './application/lifecycle.js'
import { shellQuote } from './application/shared.js'
import { ENVIRONMENT_CODES, errorCause, RefusalError, type Diagnostic } from './contract.js'
import { decodeCoordinationRecord } from './claims.js'
import { composeProjectName } from './identity.js'
import { createLifecycleCommandAdapters } from './lifecycle-composition.js'
import { deriveEntrypoints, leaseVariables, observeRetainedPortFamily } from './ports.js'
import { loadServedSiblings, missingServedCheckout, servedSiblingVariables } from './sibling-checkouts.js'
import { staleStackDiagnostics } from './stack-inputs.js'
import { readState } from './state.js'

type Variables = Readonly<Record<string, string>>
type Environment = Readonly<Record<string, string | undefined>>

/**
 * The leased ports and entrypoints of the stack this checkout holds, or none when it holds no stack. Any other failure to
 * read the lease is raised, because a command that falls back to the base ports can reach another checkout's stack.
 */
export async function leasedStackEnvironment(configPath: string, env: Environment): Promise<Variables> {
    const lifecycle = createLifecycleCommandAdapters({ configPath, env, sessionId: 'cockpit-stack-variables-read-only', timeoutMs: 30_000 }, executeProbe)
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
    // The holder that started the stack may have released it while another session of this checkout still holds it.
    const coordination = await readState(context.namespace.paths.coordination(context.stackId))
    const holders = coordination.kind === 'complete' ? decodeCoordinationRecord(coordination.value, context.stackId)?.holders ?? [] : []
    const holder = holders.find(({ holderId }) => holderId === record.value.holderId) ?? holders.find(({ checkoutId }) => checkoutId === context.checkoutId)
    // The recorded declaration, as sleep reads it: the lease is what the stack started with.
    const retained = await observeRetainedPortFamily({ namespace: context.namespace, stackId: context.stackId,
        holderId: holder?.holderId ?? record.value.holderId, checkoutId: context.checkoutId, config: 'recorded' })
    if (retained.kind !== 'complete') {
        if (retained.diagnostics.some(({ code }) => code === ENVIRONMENT_CODES.CLAIM_CO_TENANT)) return {}
        throw new RefusalError(`the stack lease could not be read: ${retained.diagnostics[0]?.message ?? 'retained ports are unavailable'}`)
    }
    const entrypoints = deriveEntrypoints({ lease: retained.lease })
    if (entrypoints.kind !== 'complete') throw new RefusalError(`the stack lease could not be read: ${entrypoints.diagnostics[0]?.message ?? 'declared entrypoints are unavailable'}`)
    const config = await loadCockpitConfig(configPath)
    if (config.kind !== 'complete') throw new RefusalError(config.diagnostics.map(row => row.message).join('; '))
    return leaseVariables({ project: composeProjectName({ cockpitName: config.result.config.cockpit.name, stackId: context.stackId }),
        ports: retained.lease.ports, entrypoints: entrypoints.values, profiles: record.value.activeProfiles })
}

const exportLines = (variables: Variables): string =>
    Object.entries(variables).map(([name, value]) => `export ${name}=${shellQuote(value)}\n`).join('')

/** Each sibling's variable with the checkout that serves it, as the Compose files get it. */
export async function siblingVariables(configPath: string): Promise<Readonly<{ kind: 'complete'; variables: Variables; stale: () => Promise<readonly Diagnostic[]> }> | Readonly<{ kind: 'refusal'; diagnostics: readonly Diagnostic[] }>> {
    const loaded = await loadCockpitConfig(configPath)
    if (loaded.kind !== 'complete') return { kind: 'refusal', diagnostics: loaded.diagnostics }
    const { config, source } = loaded.result
    const root = dirname(source.path)
    const served = await loadServedSiblings(root, config)
    if (served.kind !== 'complete') return { kind: 'refusal', diagnostics: [served.diagnostic] }
    const gone = await missingServedCheckout(served.siblings)
    if (gone) return { kind: 'refusal', diagnostics: [gone] }
    return { kind: 'complete', variables: servedSiblingVariables(config, served.siblings), stale: () => staleStackDiagnostics(root, served.siblings) }
}

/**
 * `cockpit env stack`: the variables as `export` lines a shell evaluates. It refuses where this checkout holds no stack, so
 * a script that runs `eval "$(...)"` first cannot go on to the base ports.
 */
export async function runEnvStack(input: Readonly<{ configPath: string; env: Environment }>) {
    const siblings = await siblingVariables(input.configPath)
    if (siblings.kind !== 'complete') return { status: 2 as const, result: null, diagnostics: siblings.diagnostics }
    const refused = (message: string) => refusalOutcome(ENVIRONMENT_CODES.EVIDENCE_UNAVAILABLE, message, 'stack',
        `start this checkout's stack with ${cockpitCommand('up', { config: input.configPath })}, then rerun ${cockpitCommand('env stack', { config: input.configPath })}`)
    let leased: Variables
    try { leased = await leasedStackEnvironment(input.configPath, input.env) } catch (error) { return refused(errorCause(error)) }
    if (Object.keys(leased).length === 0) return refused('this checkout holds no stack, so there are no ports to name')
    const variables = { ...leased, ...siblings.variables }
    // A `use` since the stack came up leaves it mounting another checkout than the one named here.
    return { status: 0 as const, diagnostics: await siblings.stale(), destination: null, result: { variables },
        // A shell that evaluated an earlier stack's lines still names the profiles that one ran.
        artifact: Object.keys(input.env).filter(name => name.startsWith('COCKPIT_PROFILE_') && !(name in variables)).map(name => `unset ${name}\n`).join('')
            + exportLines(variables) }
}

/** `cockpit env siblings`: only the checkouts, for a script that works across them and needs no stack. */
export async function runEnvSiblings(input: Readonly<{ configPath: string }>) {
    const siblings = await siblingVariables(input.configPath)
    return siblings.kind === 'complete'
        ? { status: 0 as const, diagnostics: [], destination: null, result: { variables: siblings.variables }, artifact: exportLines(siblings.variables) }
        : { status: 2 as const, result: null, diagnostics: siblings.diagnostics }
}
