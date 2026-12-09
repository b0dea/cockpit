// Claude Code runs the hooks a skill's or a command's frontmatter registers, outside the guard
// (measured on 2.1.323, 2026-11-13), and its documentation says an agent's frontmatter registers hooks
// and MCP servers too. A skill or command body can also run a shell command as it loads (`!` before a
// backtick span). A Write, Edit or apply_patch of such a file, or a Git verb that checks one out, is
// admitted only when the text it leaves does neither; the evaluator refuses any other writer, which
// carries no text to read.
import { posix } from 'node:path'

import { parse } from 'yaml'

import { agentInstructionFile, foldGuardSpelling, type GuardDecision } from './evaluator.js'
import type { GuardFileContent } from './invocation-parser.js'
import { proposedText } from './proposed-text.js'

/**
 * Why an instruction file's `text` may run something outside the guard, or undefined when it cannot: a
 * shell expansion anywhere in it, or frontmatter that registers hooks or MCP servers. Text that does not
 * open with `---` has no frontmatter; frontmatter that does not parse as YAML, with merge keys and unique
 * keys, is not proven to do neither.
 */
export function instructionRisk(text: string): string | undefined {
    // Claude Code 2.1.323 runs both `!` before a backtick span and a fence opened with `!`.
    if (text.includes('!`') || /`{3,}!/.test(text)) return 'it runs a shell command as it loads (`!` before a backtick span, or a fence opened with `!`)'
    const lines = text.replace(/^﻿/, '').split(/\r?\n/)
    const start = lines.findIndex(line => line.trim() !== '')
    if (start < 0 || lines[start]!.trim() !== '---') return undefined
    const end = lines.findIndex((line, at) => at > start && /^(?:---|\.\.\.)\s*$/.test(line))
    let data: unknown
    try { data = parse(lines.slice(start + 1, end < 0 ? undefined : end).join('\n'), { merge: true, uniqueKeys: true }) }
    catch (error) { return `its frontmatter does not parse (${error instanceof Error ? error.message.split('\n')[0] : String(error)})` }
    const keys = data !== null && typeof data === 'object' && !Array.isArray(data) ? Object.keys(data) : []
    const registering = keys.find(key => /^(?:hooks|mcpservers)$/i.test(key.trim()))
    return registering === undefined ? undefined : `its frontmatter sets ${registering}`
}

/**
 * The refusal of a Write, Edit or apply_patch of an agent instruction file whose resulting text may register hooks or MCP
 * servers or run a shell command. An edit that does not apply leaves the file as it is, so it is not refused.
 */
export function instructionFrontmatterDenial(input: Readonly<{ tool: string; cwd: string; paths: readonly string[]; content?: GuardFileContent }>,
    read: (path: string) => string | undefined): GuardDecision | undefined {
    if (!['Write', 'Edit', 'apply_patch'].includes(input.tool)) return undefined
    const targets = input.paths.map(path => posix.resolve(input.cwd, path)).filter(path => agentInstructionFile(foldGuardSpelling(path)))
    for (const target of targets) {
        const shown = posix.relative(input.cwd, target) || target
        if (!input.content) return { decision: 'deny', rule: 'guard-integrity', reason: `Refusing to write ${shown}: it is a skill, command or agent file, and the guard was not given the text the change leaves. Write it with an edit tool that passes its text.` }
        const proposed = proposedText(input.content, path => posix.resolve(input.cwd, path) === target, read(target) ?? '')
        const why = proposed === undefined || proposed === 'untouched' ? undefined : instructionRisk(proposed)
        if (why !== undefined) return { decision: 'deny', rule: 'guard-integrity', reason: `Refusing to write ${shown}: it is a skill, command or agent file, and ${why}, which Claude Code runs outside the guard. Leave that out.` }
    }
    return undefined
}
