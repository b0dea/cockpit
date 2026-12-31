import { existsSync, realpathSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { EXIT_CODES } from './invocation.js'
import { GUARD_INPUT_LIMITS } from './guards/invocation-parser.js'
import { adaptGuardDecision, normalizeOpenCodeInput } from './guards/harness-adapter.js'
import { isSurfaceTarget, type SurfaceTarget } from './surfaces/harness-registry.js'
import { renderJsonResponse } from './diagnostics.js'
import { RefusalError, errorCause, hasErrorCode } from './environment/contract.js'
import { readBoundedFile } from './bounded-read.js'
import { runGuardEvaluationApplication } from './environment/application/guard.js'
import { observeSetupCheckoutFromFiles } from './environment/setup-observation.js'
import { GUARD_EXECUTABLE_SEARCH_PATH, resolveGitExecutable } from './environment/executable.js'
import { executeProbe, runUntilDeadline } from './environment-exec/execute.js'
import { loadCockpitConfig } from './config/load.js'
import { GUARD_AGENT_VARIABLES } from './guards/agent-workspaces.js'

/**
 * Whether a file Claude Code's non-interactive shell reads before each command may set CDPATH where the hook cannot see
 * it: zsh's .zshenv, the file BASH_ENV names, or the one CLAUDE_ENV_FILE names. One that mentions cdpath, in any case,
 * or that exists but cannot be read whole within a small bound, leaves CDPATH unknown. A file sourced from one of these
 * stays unseen.
 */
function startupMayChangeCdpath(env: Readonly<Record<string, string | undefined>>): boolean {
    const zdotdir = env.ZDOTDIR || env.HOME
    // Without a home there is no telling which .zshenv the shell reads.
    if (!zdotdir) return true
    return [join(zdotdir, '.zshenv'), env.BASH_ENV, env.CLAUDE_ENV_FILE].some(path => {
        if (!path) return false
        // A relative name resolves from wherever the shell starts, which the hook does not know.
        if (!isAbsolute(path)) return true
        // Dotfile managers link these files, so the link is followed and the file it leads to is read. A missing file sets
        // nothing; any other failure to read it leaves CDPATH unknown, which keeps the refusal.
        try {
            const read = readBoundedFile(realpathSync(path), 65_536)
            return read.kind !== 'complete' || /cdpath/i.test(read.bytes.toString('utf8'))
        } catch (error) {
            return !hasErrorCode(error, 'ENOENT', 'ENOTDIR')
        }
    })
}

// MCP arguments are opaque to a tool-name policy; bound the native envelope before parsing it.
const NATIVE_INPUT_BYTES = 1_048_576

// The generated hook registrations give each guard call 30 seconds, and what a harness does when that
// fires is unmeasured, so the guard refuses on its own first. The deadline counts from this process's
// start, as the harness's timeout does; a synchronous stall still meets the harness's.
const GUARD_DEADLINE_MS = 25_000

// The text a file tool leaves. The guard judges these calls by their paths and reads the text only to judge the
// frontmatter of a skill, command or agent file, which asks when it is not given. Bounding the whole call at the
// parser's limit refused every write of a file larger than it, so a call past that limit is judged without its text.
const CALL_TEXT_FIELDS: Readonly<Record<string, readonly string[]>> = { Write: ['content'], Edit: ['old_string', 'new_string'], NotebookEdit: ['new_source'] }

// The guard runs before every agent tool call, so this module imports only what a guard decision needs;
// the rest of the CLI loads only for the other commands.
export async function runGuardCommand(
    commandArgs: readonly string[],
    io: { stdout: Pick<NodeJS.WriteStream, 'write'>; stderr: Pick<NodeJS.WriteStream, 'write'>; stdin?: NodeJS.ReadStream },
    env: Readonly<Record<string, string | undefined>>,
    deadlineMs = GUARD_DEADLINE_MS,
): Promise<number> {
    let harness: SurfaceTarget | undefined
    let leavesSandbox = false
    let bypassesPermissions = false
    type Response = Awaited<ReturnType<typeof runGuardEvaluationApplication>>
    const evaluate = async (): Promise<Response> => {
        try {
            if (commandArgs.length !== 2 || commandArgs[0] !== '--harness'
                || !isSurfaceTarget(commandArgs[1])) throw new RefusalError('Invalid private guard arguments.')
            harness = commandArgs[1]
            if (!io.stdin) throw new RefusalError('Guard input stream is missing.')
            const chunks: Buffer[] = []
            let bytes = 0
            for await (const chunk of io.stdin) {
                const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
                bytes += buffer.length
                if (bytes > NATIVE_INPUT_BYTES) throw new RefusalError('Guard input exceeds its byte bound.')
                chunks.push(buffer)
            }
            const raw = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes))
            const native = JSON.parse(raw)
            leavesSandbox = native?.tool_input?.dangerouslyDisableSandbox === true
            bypassesPermissions = native?.permission_mode === 'bypassPermissions'
            const mcp = harness === 'claudecode' && typeof native?.tool_name === 'string' && native.tool_name.startsWith('mcp__')
            const textFields = typeof native?.tool_name === 'string' && Object.hasOwn(CALL_TEXT_FIELDS, native.tool_name) ? CALL_TEXT_FIELDS[native.tool_name] : undefined
            const withoutText = !mcp && textFields !== undefined && bytes > GUARD_INPUT_LIMITS.inputBytes
                && native.tool_input !== null && typeof native.tool_input === 'object' && !Array.isArray(native.tool_input)
            if (!mcp && !withoutText && bytes > GUARD_INPUT_LIMITS.inputBytes) throw new RefusalError('Guard input exceeds its byte bound.')
            if (mcp && (native.tool_input === null || typeof native.tool_input !== 'object' || Array.isArray(native.tool_input))) {
                throw new RefusalError('Malformed MCP tool input.')
            }
            const identityBytes = env.COCKPIT_GUARD_IDENTITY
            if (!identityBytes || Buffer.byteLength(identityBytes) > GUARD_INPUT_LIMITS.inputBytes) throw new RefusalError('Installed guard identity is missing or oversized.')
            const guardRoot = env.COCKPIT_GUARD_ROOT
            if (!guardRoot) throw new RefusalError('Installed guard root is missing.')
            // A shell left in a directory that was removed, such as a worktree, reaches nothing by a relative path, and
            // the only way out is a cd; judged from there, every call failed, that cd included. It is judged from the root.
            let cwd: string
            let removed = false
            try { cwd = process.cwd() }
            catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
                process.chdir(guardRoot)
                cwd = process.cwd()
                removed = typeof native?.cwd !== 'string' || !existsSync(native.cwd)
            }
            const payload = harness === 'opencode' && native?.tool !== undefined
                ? normalizeOpenCodeInput(removed ? { ...native, cwd } : native)
                : { hook_event_name: native?.hook_event_name, tool_name: native?.tool_name,
                    // Only the bounded metadata reaches the own-data parser and authenticated evaluator.
                    tool_input: mcp ? {} : withoutText ? Object.fromEntries(Object.entries(native.tool_input as object).filter(([key]) => !textFields!.includes(key))) : native?.tool_input, cwd: removed ? cwd : native?.cwd ?? cwd }
            const guardEnvironment = env
            // Claude Code and Codex name the session's transcript and id, and Claude Code its scratchpad and the subagent making the call; they locate the agent's own files.
            const reported = (key: string) => typeof native?.[key] === 'string' ? native[key] as string : undefined
            const agentSession = Object.fromEntries(([['transcriptPath', 'transcript_path'], ['sessionId', 'session_id'], ['scratchpadDir', 'scratchpad_dir'], ['agentType', 'agent_type']] as const)
                .flatMap(([name, key]) => reported(key) === undefined ? [] : [[name, reported(key)]]))
            const agentEnvironment = Object.fromEntries(GUARD_AGENT_VARIABLES.flatMap(name => guardEnvironment[name] ? [[name, guardEnvironment[name]]] : []))
            return await runGuardEvaluationApplication({ identity: JSON.parse(identityBytes), guardRoot, payload, harness, cwd,
                ripgrepConfigActive: Object.hasOwn(guardEnvironment, 'RIPGREP_CONFIG_PATH') || guardEnvironment.COCKPIT_RIPGREP_CONFIG_ACTIVE === '1',
                searchPath: guardEnvironment.PATH ?? '', agentSession, agentEnvironment,
                ...harness === 'claudecode' && !startupMayChangeCdpath(guardEnvironment) ? { cdpath: guardEnvironment.CDPATH ?? '' } : {},
                ...guardEnvironment.HOME ? { home: guardEnvironment.HOME } : {}, ...guardEnvironment.XDG_CONFIG_HOME ? { xdgConfigHome: guardEnvironment.XDG_CONFIG_HOME } : {} }, {
                loadConfig: loadCockpitConfig, observeCheckout: observeSetupCheckoutFromFiles,
                resolveGit: () => resolveGitExecutable({ PATH: GUARD_EXECUTABLE_SEARCH_PATH }),
                execute: executeProbe,
            })
        } catch (error) {
            const reason = `Guard input, arguments or installed identity are unavailable or malformed: ${errorCause(error)}`
            return { decision: { decision: 'unavailable', reason },
                diagnostics: [{ severity: 'error', code: 'GUARD_INPUT_UNAVAILABLE', message: reason, target: 'guard' }] }
        }
    }
    // Past the deadline every process the evaluation started ends and none starts; closing the input
    // ends a read the harness never finished. Either would keep this process from exiting.
    const response = await runUntilDeadline(deadlineMs, evaluate, (): Response => {
        io.stdin?.destroy()
        const reason = `The guard ran out of time: it did not decide within ${GUARD_DEADLINE_MS / 1000} seconds, so this call is refused before the agent tool's own hook timeout. Retry it; a heavily loaded machine slows the guard.`
        return { decision: { decision: 'unavailable', reason },
            diagnostics: [{ severity: 'error', code: 'GUARD_TIMED_OUT', message: reason, target: 'guard' }] }
    })
    // Project once at the publication boundary; adapters only spell the closed decision.
    const projected = JSON.parse(renderJsonResponse({ result: response.decision, diagnostics: response.diagnostics }, response.fixContext)) as { result: typeof response.decision }
    const output = adaptGuardDecision(harness, projected.result, { leavesSandbox, bypassesPermissions })
    io.stdout.write(output.stdout)
    io.stderr.write(output.stderr)
    const status: number = output.exitCode
    return status === EXIT_CODES.success ? EXIT_CODES.success
        : status === EXIT_CODES.cancelled ? EXIT_CODES.cancelled : EXIT_CODES.failure
}
