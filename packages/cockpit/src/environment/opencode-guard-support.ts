// Owns the check of whether the OpenCode on this machine runs cockpit's guard plugin. OpenCode 2 changed
// the plugin API and its migration guide says a version 1 plugin does not run there, while it keeps the
// command name and the plugin directory: the generated plugin stays in place, looks installed and refuses
// nothing. The guard was only ever measured on version 1, so any other major version is reported.
import { tmpdir } from 'node:os'
import type { ExecuteProbeOutcome } from '../environment-exec/execute.js'
import { GUARD_ADAPTERS } from '../surfaces/restrictions.js'
import type { ENVIRONMENT_CODES, EnvironmentDiagnostic, ExecutionStep } from './contract.js'
import { observationEnvironment, resolveExecutable } from './executable.js'

const MEASURED_MAJOR = '1'
const VERSION_OUTPUT_LIMIT_BYTES = 4_096

export interface OpenCodeGuardSupportInput {
    readonly env: Readonly<Record<string, string | undefined>>
    readonly timeoutMs: number
}

function warning(message: string): readonly EnvironmentDiagnostic[] {
    return [{
        severity: 'warning',
        code: 'OPENCODE_GUARD_UNSUPPORTED' satisfies typeof ENVIRONMENT_CODES.OPENCODE_GUARD_UNSUPPORTED,
        message,
        target: GUARD_ADAPTERS.opencode.path,
        fix: 'run this cockpit with OpenCode 1 (npm install -g opencode-ai), or remove opencode from [surfaces] tools in cockpit.toml; then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs doctor --config <your cockpit.toml>',
    }]
}

/** A warning when the installed OpenCode is not a version whose guard was measured, or will not say; nothing when none is installed. */
export async function inspectOpenCodeGuardSupport(input: OpenCodeGuardSupportInput,
    execute: (step: ExecutionStep) => Promise<ExecuteProbeOutcome>): Promise<readonly EnvironmentDiagnostic[]> {
    const search = observationEnvironment(input.env)
    if (search.state !== 'available') return []
    const executable = await resolveExecutable('opencode', search.env)
    if (executable.state !== 'available') return []
    const { invocationPath, canonicalPath, sha256, executionMode } = executable.value
    const outcome = await execute({
        id: 'opencode-version', argv: [canonicalPath, '--version'], argv0: invocationPath,
        // Outside the cockpit, so asking for the version loads no project plugin.
        cwd: tmpdir(),
        env: Object.fromEntries(Object.entries(search.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
        timeoutMs: input.timeoutMs, stdoutLimitBytes: VERSION_OUTPUT_LIMIT_BYTES, stderrLimitBytes: VERSION_OUTPUT_LIMIT_BYTES,
        paths: [], ports: [], labels: { producer: 'opencode-guard-support' }, expected: [],
        consumedFiles: [{ path: canonicalPath, sha256, maxBytes: 536_870_912, argvIndexes: [0], executable: true, executionMode }],
        filesystemChecks: [], compensation: [],
    })
    const version = outcome.kind === 'complete' ? /\b(\d+)\.\d+\.\d+\S*/.exec(outcome.stdout.toString('utf8')) : null
    if (version === null) return warning(`${invocationPath} did not report its version, so cockpit cannot tell whether that OpenCode runs the guard plugin`)
    if (version[1] === MEASURED_MAJOR) return []
    return warning(`${invocationPath} is OpenCode ${version[0]}, and cockpit's guard plugin is written for OpenCode ${MEASURED_MAJOR}; OpenCode 2 does not run version 1 plugins, so treat its tool calls in this cockpit as unguarded`)
}
