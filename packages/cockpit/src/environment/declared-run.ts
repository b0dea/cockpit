/**
 * Owns how a command cockpit.toml declares runs on the host outside a stack: `[pull] check` and `[environment] prepare`.
 * It starts without a shell from the cockpit directory, and only a run that exits 0 within its time and output limits
 * succeeds; anything else gives the reason and the end of what it wrote, bounded and redacted.
 */
import { resolve } from 'node:path'
import { authenticatedExecutionOutcome, failedStepStderr, type ExecuteProbeOutcome } from '../environment-exec/execute.js'
import { ENVIRONMENT_CODES, type ExecutionStep } from './contract.js'
import { commandPathWithin, resolveExecutable } from './executable.js'

const OUTPUT_LIMIT_BYTES = 1_048_576

export type DeclaredCommandFailure = Readonly<{ reason: string; output?: string }>

export async function runDeclaredCommand(input: Readonly<{
    /** Names the run in its step, as in `pull:check`. */
    id: string
    argv: readonly string[]
    seconds: number
    cockpitRoot: string
    env: Readonly<Record<string, string>>
    execute: (step: ExecutionStep) => Promise<ExecuteProbeOutcome>
    /** Set where stdout can hold what the command resolved. */
    stderrOnly?: true
}>): Promise<DeclaredCommandFailure | undefined> {
    const { id, argv, seconds, cockpitRoot, env } = input
    const command = commandPathWithin(cockpitRoot, argv[0]!)
    if (command === undefined) {
        return { reason: `it could not be started: ${argv[0]} resolves to ${resolve(cockpitRoot, argv[0]!)}, outside the cockpit directory; give an absolute path, a path inside the cockpit or a PATH entry name` }
    }
    const executable = await resolveExecutable(command, env)
    if (executable.state !== 'available') return { reason: `it could not be started: ${executable.reason}` }
    const { canonicalPath, invocationPath, sha256, executionMode } = executable.value
    // No outputOverflow: output past the limit stops the command, which fails it.
    const step: ExecutionStep = {
        id, argv: [canonicalPath, ...argv.slice(1)], argv0: invocationPath, cwd: cockpitRoot, env,
        timeoutMs: seconds * 1_000, stdoutLimitBytes: OUTPUT_LIMIT_BYTES, stderrLimitBytes: OUTPUT_LIMIT_BYTES,
        paths: [], ports: [], labels: { purpose: id }, expected: [],
        consumedFiles: [{ path: canonicalPath, sha256, maxBytes: 536_870_912, argvIndexes: [0], executable: true, executionMode }],
        filesystemChecks: [], compensation: [],
    }
    const ran = authenticatedExecutionOutcome(await input.execute(step), step)
    if (!ran) return { reason: 'its outcome could not be authenticated' }
    if (ran.kind === 'complete' && ran.execution.exitCode === 0 && ran.execution.signal === null) return undefined
    const code = ran.kind === 'refusal' ? ran.code : ENVIRONMENT_CODES.EXECUTION_STEP_FAILED
    const reason = code === ENVIRONMENT_CODES.EXECUTION_TIMEOUT ? `it did not finish within ${seconds} second${seconds === 1 ? '' : 's'}`
        : code === ENVIRONMENT_CODES.EXECUTION_STDOUT_LIMIT || code === ENVIRONMENT_CODES.EXECUTION_STDERR_LIMIT ? `it wrote more than ${OUTPUT_LIMIT_BYTES} bytes`
        : code !== ENVIRONMENT_CODES.EXECUTION_STEP_FAILED ? `it did not complete (${code})`
        : ran.execution.signal ? `it was stopped by ${ran.execution.signal}` : `it exited with status ${ran.execution.exitCode}`
    // A command reports on either stream, and a flood on one does not hide the other.
    const output = [...input.stderrOnly ? [] : [ran.stdout], ran.stderr].flatMap(stream => failedStepStderr(stream) ?? []).join(' ')
    return { reason, ...output === '' ? {} : { output } }
}
