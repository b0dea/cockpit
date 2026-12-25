/**
 * Owns `[environment] prepare`: the product's own command that `setup` runs last, for files no template can hold, such as
 * a key pair whose halves must match or values Varlock resolves. It runs on every setup, so it is written to be rerun.
 */
import { dirname } from 'node:path'
import { loadCockpitConfig } from '../config/load.js'
import type { ExecuteProbeOutcome } from '../environment-exec/execute.js'
import { cockpitCommand } from '../fix-catalogue.js'
import { configChangedDiagnostic, type SetupApplicationOutcome } from './application/setup.js'
import { unconfirmedCommandEdit } from './application/siblings.js'
import { ENVIRONMENT_CODES, type EnvironmentDiagnostic, type ExecutionStep } from './contract.js'
import { runDeclaredCommand } from './declared-command.js'
import { siblingVariables } from './stack-variables.js'

type CompletedSetup = Extract<SetupApplicationOutcome, { kind: 'complete' }>

export async function runPrepare(setup: CompletedSetup, input: Readonly<{
    configPath: string
    env: Readonly<Record<string, string | undefined>>
    execute: (step: ExecutionStep) => Promise<ExecuteProbeOutcome>
}>): Promise<SetupApplicationOutcome> {
    const refused = (...diagnostics: readonly EnvironmentDiagnostic[]): SetupApplicationOutcome =>
        ({ kind: 'refusal', status: 2, result: null, diagnostics: [...setup.diagnostics, ...diagnostics] })
    const loaded = await loadCockpitConfig(input.configPath)
    if (loaded.kind !== 'complete') return refused(...loaded.diagnostics)
    const { config, source } = loaded.result
    const declared = config.environment.prepare
    const changed = refused(configChangedDiagnostic(setup.result.source))
    if (source.sha256 !== setup.result.source.sha256) return changed
    const unconfirmed = await unconfirmedCommandEdit(loaded.result, 'environment.prepare', 'the command was not run')
    if (unconfirmed) return refused(unconfirmed)
    if (!declared) return setup
    const siblings = await siblingVariables(source.path)
    if (siblings.kind !== 'complete') return refused(...siblings.diagnostics as readonly EnvironmentDiagnostic[])
    const callerEnv = Object.fromEntries(Object.entries(input.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
    // Its stdout is not repeated: a command that resolves values may print them there.
    const failure = await runDeclaredCommand({ id: 'setup:prepare', argv: declared.argv, seconds: declared.timeout_seconds,
        cockpitRoot: dirname(source.path), env: { ...callerEnv, ...siblings.variables }, execute: input.execute, stderrOnly: true })
    if (failure) return refused({ severity: 'error', code: ENVIRONMENT_CODES.SETUP_PREPARE_FAILED, target: 'environment.prepare',
        message: `setup created what it declares, but the prepare command failed: ${failure.reason}${failure.output === undefined ? '' : `. Its stderr ended: ${failure.output}`}`,
        fix: `correct environment.prepare in cockpit.toml or the command it runs, then rerun ${cockpitCommand('setup', { config: source.path })}` })
    const after = await loadCockpitConfig(input.configPath)
    if (after.kind !== 'complete' || after.result.source.sha256 !== source.sha256) return changed
    return { ...setup, result: { ...setup.result, prepared: true } }
}
