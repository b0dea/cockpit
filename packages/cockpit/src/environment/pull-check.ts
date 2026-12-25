/**
 * Owns the `[pull] check` of cockpit.toml: the project's own command that judges a fetched commit before `pull` moves
 * a checkout to it. A fetch only writes objects; the work tree is where a dev server, a build or a linter loads a file
 * and runs what it carries, so the commit is judged while it is still only an object. Only a command that ran and
 * exited 0 passes: one that fails, is stopped, outlives its limit, writes too much or cannot start refuses the commit.
 */
import type { ExecuteProbeOutcome } from '../environment-exec/execute.js'
import { formatShellCommand, oneCommandLine } from '../fix-catalogue.js'
import type { PullCheck } from '../schema.js'
import { INHERITED_TOOL_ENVIRONMENT, type ExecutionStep } from './contract.js'
import { runDeclaredCommand, type DeclaredCommandFailure } from './declared-command.js'

/** Why a commit was refused, and the end of what the command wrote, bounded and redacted. */
export type PullCheckRefusal = DeclaredCommandFailure

export interface DeclaredPullCheck {
    /** The check of moving `path` from commit `from` to `to`, as one line a person can run. */
    line(path: string, from: string, to: string): string
    /** Nothing when the commit passed. */
    run(path: string, from: string, to: string): Promise<PullCheckRefusal | undefined>
}

export function declaredPullCheck(declared: PullCheck, cockpitRoot: string, callerEnv: Readonly<Record<string, string | undefined>>,
    execute: (step: ExecutionStep) => Promise<ExecuteProbeOutcome>): DeclaredPullCheck {
    // What a test stage gets, for the same reason: an agent session's environment holds tokens, and a GIT_DIR in it
    // would point the command's Git at another repository.
    const env = Object.fromEntries(['PATH', ...INHERITED_TOOL_ENVIRONMENT].flatMap(name => callerEnv[name] === undefined ? [] : [[name, callerEnv[name]]]))
    const { argv, timeout_seconds: seconds } = declared
    return {
        line: (path, from, to) => oneCommandLine([formatShellCommand([...argv, path, from, to])], cockpitRoot),
        run: (path, from, to) => runDeclaredCommand({ id: 'pull:check', argv: [...argv, path, from, to], seconds, cockpitRoot, env, execute }),
    }
}
