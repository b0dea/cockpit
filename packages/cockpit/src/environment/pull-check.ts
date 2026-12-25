/**
 * Owns the `[pull] check` of cockpit.toml: the project's own command that judges a fetched commit before `pull` moves
 * a checkout to it. A fetch only writes objects; the work tree is where a dev server, a build or a linter loads a file
 * and runs what it carries, so the commit is judged while it is still only an object. Only a command that ran and
 * exited 0 passes: one that fails, is stopped, outlives its limit, writes too much or cannot start refuses the commit.
 */
import { isAbsolute, resolve, sep } from 'node:path'
import { authenticatedExecutionOutcome, failedStepStderr, type ExecuteProbeOutcome } from '../environment-exec/execute.js'
import { formatShellCommand, oneCommandLine } from '../fix-catalogue.js'
import type { PullCheck } from '../schema.js'
import { ENVIRONMENT_CODES, INHERITED_TOOL_ENVIRONMENT, type ExecutionStep } from './contract.js'
import { resolveExecutable } from './executable.js'

/** Why a commit was refused, and the end of what the command wrote, bounded and redacted. */
export type PullCheckRefusal = Readonly<{ reason: string; output?: string }>

export interface DeclaredPullCheck {
    /** The check of moving `path` from commit `from` to `to`, as one line a person can run. */
    line(path: string, from: string, to: string): string
    /** Nothing when the commit passed. */
    run(path: string, from: string, to: string): Promise<PullCheckRefusal | undefined>
}

const OUTPUT_LIMIT_BYTES = 1_048_576

export function declaredPullCheck(declared: PullCheck, cockpitRoot: string, callerEnv: Readonly<Record<string, string | undefined>>,
    execute: (step: ExecutionStep) => Promise<ExecuteProbeOutcome>): DeclaredPullCheck {
    // What a test stage gets, for the same reason: an agent session's environment holds tokens, and a GIT_DIR in it
    // would point the command's Git at another repository.
    const env = Object.fromEntries(['PATH', ...INHERITED_TOOL_ENVIRONMENT].flatMap(name => callerEnv[name] === undefined ? [] : [[name, callerEnv[name]]]))
    const { argv, timeout_seconds: seconds } = declared
    return {
        line: (path, from, to) => oneCommandLine([formatShellCommand([...argv, path, from, to])], cockpitRoot),
        async run(path, from, to) {
            // As in `session`: a relative path names a file under the directory the command runs in, and none outside it.
            const relativePath = !isAbsolute(argv[0]!) && argv[0]!.includes('/')
            const command = relativePath ? resolve(cockpitRoot, argv[0]!) : argv[0]!
            if (relativePath && !command.startsWith(`${cockpitRoot}${sep}`)) {
                return { reason: `it could not be started: ${argv[0]} resolves to ${command}, outside the cockpit directory; give an absolute path, a path inside the cockpit or a PATH entry name` }
            }
            const executable = await resolveExecutable(command, env)
            if (executable.state !== 'available') return { reason: `it could not be started: ${executable.reason}` }
            const { canonicalPath, invocationPath, sha256, executionMode } = executable.value
            // No outputOverflow: output past the limit stops the command, which refuses the commit.
            const step: ExecutionStep = {
                id: 'pull:check', argv: [canonicalPath, ...argv.slice(1), path, from, to], argv0: invocationPath, cwd: cockpitRoot, env,
                timeoutMs: seconds * 1_000, stdoutLimitBytes: OUTPUT_LIMIT_BYTES, stderrLimitBytes: OUTPUT_LIMIT_BYTES,
                paths: [], ports: [], labels: { purpose: 'pull:check' }, expected: [],
                consumedFiles: [{ path: canonicalPath, sha256, maxBytes: 536_870_912, argvIndexes: [0], executable: true, executionMode }],
                filesystemChecks: [], compensation: [],
            }
            const ran = authenticatedExecutionOutcome(await execute(step), step)
            if (!ran) return { reason: 'its outcome could not be authenticated' }
            if (ran.kind === 'complete' && ran.execution.exitCode === 0 && ran.execution.signal === null) return undefined
            const code = ran.kind === 'refusal' ? ran.code : ENVIRONMENT_CODES.EXECUTION_STEP_FAILED
            const reason = code === ENVIRONMENT_CODES.EXECUTION_TIMEOUT ? `it did not finish within ${seconds} second${seconds === 1 ? '' : 's'}`
                : code === ENVIRONMENT_CODES.EXECUTION_STDOUT_LIMIT || code === ENVIRONMENT_CODES.EXECUTION_STDERR_LIMIT ? `it wrote more than ${OUTPUT_LIMIT_BYTES} bytes`
                : code !== ENVIRONMENT_CODES.EXECUTION_STEP_FAILED ? `it did not complete (${code})`
                : ran.execution.signal ? `it was stopped by ${ran.execution.signal}` : `it exited with status ${ran.execution.exitCode}`
            // A scanner reports on either stream, and a flood on one does not hide the other.
            const output = [ran.stdout, ran.stderr].flatMap(stream => failedStepStderr(stream) ?? []).join(' ')
            return { reason, ...output === '' ? {} : { output } }
        },
    }
}
