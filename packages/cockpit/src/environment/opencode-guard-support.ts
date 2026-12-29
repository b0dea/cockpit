// Owns the check of whether the OpenCode on this machine runs cockpit's guard plugin. OpenCode changed the
// plugin API at version 2 while keeping the command name and the plugin directory: a plugin the installed
// version does not load stays in place, looks installed and refuses nothing. The generated plugin serves the
// versions below, so any other is reported.
import { tmpdir } from 'node:os'
import type { ExecuteProbeOutcome } from '../environment-exec/execute.js'
import { GUARD_ADAPTERS } from '../surfaces/restrictions.js'
import type { ENVIRONMENT_CODES, EnvironmentDiagnostic, ExecutionStep } from './contract.js'
import { observationEnvironment, resolveExecutable } from './executable.js'

// Measured at both ends: 1.18.29, the first version 1 documented to load the object the plugin exports, 1.19.5, 2.0.0 and
// 2.6.7. A release between them is taken to load it too.
const supported = (major: number, minor: number, patch: number) => major === 2 || major === 1 && (minor > 18 || minor === 18 && patch >= 29)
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
        fix: 'run this cockpit with OpenCode 2, or 1.18.29 or newer (npm install -g opencode-ai), or remove opencode from [surfaces] tools in cockpit.toml; then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs doctor --config <your cockpit.toml>',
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
    const version = outcome.kind === 'complete' ? /(?<![\d.])(\d+)\.(\d+)\.(\d+)\S*/.exec(outcome.stdout.toString('utf8')) : null
    if (version === null) return warning(`${invocationPath} did not report its version, so cockpit cannot tell whether that OpenCode runs the guard plugin`)
    if (supported(Number(version[1]), Number(version[2]), Number(version[3]))) return []
    return warning(`${invocationPath} is OpenCode ${version[0]}, which cockpit's guard plugin does not support, so treat its tool calls in this cockpit as unguarded`)
}
