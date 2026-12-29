import { describe, expect, it } from 'vitest'

import { instructionFrontmatterDenial } from './instruction-frontmatter.js'

const root = '/synthetic/cockpit'
const skill = `${root}/.claude/skills/probe/SKILL.md`
const write = (path: string, content: string) => ({ tool: 'Write', cwd: root, paths: [path], content: { kind: 'write' as const, path, content } })
const edit = (path: string, old: string, replacement: string) => ({ tool: 'Edit', cwd: root, paths: [path], content: { kind: 'replace' as const, path, old, new: replacement, all: false } })
const patch = (path: string, text: string) => ({ tool: 'apply_patch', cwd: root, paths: [path], content: { kind: 'patch' as const, text } })

describe('instruction frontmatter', () => {
    it('refuses a Write, Edit or apply_patch that leaves a skill, command or agent registering hooks or MCP servers, and allows any other text', () => {
        const current = '---\nname: probe\ndescription: Probe the hooks of a repository.\n---\nBody.\n'
        const read = (path: string) => path === skill ? current : undefined
        const decide = (input: Parameters<typeof instructionFrontmatterDenial>[0]) => instructionFrontmatterDenial(input, read)?.decision ?? 'allow'
        for (const [input, decision] of [
            [write(skill, current), 'allow'],
            [write(skill, '---\nname: probe\nhooks:\n  PreToolUse: []\n---\n'), 'deny'],
            [write(`${root}/pkg/.claude/commands/deep/run.md`, '\n---\nmcpServers:\n  x: {}\n---\n'), 'deny'],
            [write(`${root}/.claude/agents/reviewer.md`, '---\n"\\u0068ooks": {}\n---\n'), 'deny'],
            [write(skill, '---\nbase: &b {hooks: {}}\n<<: *b\n---\n'), 'deny'],
            // Frontmatter Claude Code may read differently from the guard is not proven safe.
            [write(skill, '---\nname: probe\nname: twice\n---\n'), 'deny'],
            [write(skill, 'No frontmatter.\nhooks: {}\n'), 'allow'],
            // A body that runs a shell command as the skill loads is refused too; granting the shell tool is not.
            [write(skill, '---\nname: probe\n---\nThe date is !`date`.\n'), 'deny'],
            [write(skill, '---\nname: probe\n---\n```!\ndate\n```\n'), 'deny'],
            [write(skill, '---\nname: probe\nallowed-tools: Read, Bash(git status:*)\n---\n'), 'allow'],
            [write(skill, '---\nname: probe\nallowed-tools: [Read, Grep]\n---\nRun `npm test`.\n'), 'allow'],
            // An edit or a patch is judged by the text it leaves; one that does not apply leaves the file as it is.
            [edit(skill, 'name: probe\n', 'name: probe\nhooks: {}\n'), 'deny'],
            [edit(skill, 'Body.', 'Another body.'), 'allow'],
            [edit(skill, 'absent text', 'hooks: {}'), 'allow'],
            [patch(skill, `*** Begin Patch\n*** Update File: ${skill}\n@@\n-Body.\n+Another body.\n*** End Patch\n`), 'allow'],
            [patch(skill, `*** Begin Patch\n*** Update File: ${skill}\n@@\n name: probe\n+hooks: {}\n*** End Patch\n`), 'deny'],
            // Codex and OpenCode ignore spaces around a header.
            [patch(skill, `*** Begin Patch\n*** Add File: notes.md\n+note\n *** Add File:  ${skill} \n+---\n+hooks: {}\n+---\n*** End Patch\n`), 'deny'],
            // Any other file, and any other tool, is not this check's.
            [write(`${root}/docs/hooks.md`, '---\nhooks: {}\n---\n'), 'allow'],
            [{ ...write(skill, current), tool: 'Bash' }, 'allow'],
        ] as const) expect(decide(input), JSON.stringify(input.content)).toBe(decision)
    })
})
