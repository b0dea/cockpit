import { posix } from 'node:path'
import { exactKeys } from '../exact-keys.js'
import { snapshotJson, type JsonSnapshot, type JsonSnapshotObject } from '../environment/contract.js'
import { SURFACE_TARGETS, type SurfaceTarget } from '../surfaces/harness-registry.js'
import type { GuardDecision } from './evaluator.js'
import { GUARD_INPUT_LIMITS } from './invocation-parser.js'
import { isGuardRuleName } from './rules.js'

export const GUARD_HANDLER_ARGV = Object.freeze(['guard-evaluate'] as const)
export interface NativeGuardOutput {
    readonly target: SurfaceTarget | null
    readonly capability: 'instructed'
    readonly decision: GuardDecision['decision']
    readonly exitCode: 0 | 2
    readonly stdout: string
    readonly stderr: string
}

function target(value: unknown): value is SurfaceTarget { return typeof value === 'string' && SURFACE_TARGETS.some((item) => item === value) }
function record(value: JsonSnapshot | undefined): value is JsonSnapshotObject { return value !== null && typeof value === 'object' && !Array.isArray(value) }
function text(value: unknown, limit: number): value is string { return typeof value === 'string' && Buffer.byteLength(value) <= limit && !/[\uD800-\uDFFF]/u.test(value) }
function absolute(value: unknown): value is string {
    return text(value, GUARD_INPUT_LIMITS.pathBytes) && value.startsWith('/') && value !== '/' && !value.endsWith('/')
        && posix.normalize(value) === value && !/[\x00-\x1f\x7f\\]/.test(value)
}
function decision(value: unknown): GuardDecision | undefined {
    const captured = snapshotJson(value)
    if (!record(captured) || !exactKeys(captured, captured.rule === undefined ? ['decision', 'reason'] : ['decision', 'reason', 'rule'])
        || captured.rule !== undefined && !isGuardRuleName(captured.rule) || !['allow', 'defer', 'ask', 'deny', 'unavailable'].includes(String(captured.decision))
        || !text(captured.reason, 4096) || !captured.reason.trim() || /[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/.test(captured.reason)) return undefined
    return captured as unknown as GuardDecision
}

const answer = (permissionDecision: 'allow' | 'ask' | 'deny', permissionDecisionReason: string) =>
    JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision, permissionDecisionReason } }) + '\n'

/** Native spelling cannot add grants or change the evaluator's hard boundaries. */
export function adaptGuardDecision(harness: unknown, input: unknown, call: Readonly<{ leavesSandbox?: boolean; bypassesPermissions?: boolean }> = {}): NativeGuardOutput {
    const resolved = decision(input)
    const native = target(harness) ? harness : null
    const selected = resolved && native ? resolved : { decision: 'unavailable' as const, reason: 'Guard adapter received an invalid harness or closed decision.' }
    const verdict = selected.decision
    // Only Claude Code prompts from a hook. Its bypass mode is a person's choice not to be asked, and a hook's ask would prompt there too.
    const asks = verdict === 'ask' && native === 'claudecode'
    const reason = verdict === 'ask' && !asks ? `${selected.reason} This agent tool cannot ask a person from a hook, so a person runs it.` : selected.reason
    let stdout = ''
    let stderr = ''
    let exitCode: 0 | 2 = 0
    // A call the guard defers to the tool's own permissions gets no answer anywhere, so the tool asks the person.
    if (verdict === 'allow') {
        // Claude Code prompts for a call the hook leaves unanswered, so a call the guard judged is answered
        // allow; Claude Code's own deny rules still refuse it (measured). Codex rejects an allow answer. Nor
        // does a call asking to leave Claude Code's sandbox get one: an allow rule approves that retry without
        // a prompt, and an allow answer may too.
        if (native === 'claudecode' && !call.leavesSandbox) stdout = answer('allow', selected.reason)
    } else if (asks) {
        if (!call.bypassesPermissions) stdout = answer('ask', reason)
    } else if (verdict !== 'defer' && (native === null || native === 'opencode')) {
        // Claude Code prints the whole hook command before the reason of a refusal that exits 2, so a
        // refusal goes out as decision JSON wherever the harness reads it. OpenCode's plugin only throws on
        // a nonzero status, and an unknown harness has no spelling to trust.
        exitCode = 2
        stderr = `cockpit guard: ${reason}\n`
    } else if (verdict !== 'defer') {
        stdout = answer('deny', reason)
    }
    return { target: native, capability: 'instructed', decision: verdict, exitCode, stdout, stderr }
}

/** Only measured field-name normalization; shell and patch grammar belong to the parser. */
export function normalizeOpenCodeInput(input: unknown): JsonSnapshotObject | undefined {
    const value = snapshotJson(input)
    if (!record(value) || !exactKeys(value, ['tool', 'args', 'cwd']) || typeof value.tool !== 'string' || !record(value.args) || !absolute(value.cwd)) return undefined
    const tools: Record<string, string> = { bash: 'Bash', shell: 'Bash', edit: 'Edit', write: 'Write', apply_patch: 'apply_patch', patch: 'apply_patch' }
    const tool = Object.hasOwn(tools, value.tool) ? tools[value.tool] : undefined
    if (!tool) return undefined
    const field = tool === 'Bash' ? value.args.command : tool === 'apply_patch' ? value.args.patchText : value.args.filePath ?? value.args.path ?? value.args.file
    if (typeof field !== 'string') return undefined
    const result = snapshotJson({ hook_event_name: 'PreToolUse', tool_name: tool, cwd: value.cwd,
        tool_input: tool === 'Bash' || tool === 'apply_patch' ? { command: field } : { file_path: field } })
    return record(result) && Buffer.byteLength(JSON.stringify(result)) <= GUARD_INPUT_LIMITS.inputBytes ? result : undefined
}

/** The application binds this data to the shared process executor; no handler is installed here. */
