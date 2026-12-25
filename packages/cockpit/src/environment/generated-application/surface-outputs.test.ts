import { describe, expect, it } from 'vitest'
import { readRuleOverlay } from './surface-outputs.js'

const rule = (frontmatter: string) => readRuleOverlay(`---\n${frontmatter}---\nKeep migrations additive.\n`)

describe('a rules overlay', () => {
    it('loads in every session unless it says what work it is for', () => {
        for (const everywhere of ['root: false\n', 'globs: ["**/*"]\n', 'paths: "**"\n', 'description: Migrations\n']) {
            expect(rule(everywhere), everywhere).toMatchObject({ kind: 'always', bytes: expect.stringContaining('Keep migrations additive.') })
        }
        expect(readRuleOverlay('Keep migrations additive.\n')).toMatchObject({ kind: 'always' })
        // Rulesync takes `globs` only as a list, and a rule for every file needs none.
        expect(rule('globs: "**/*"\n')).toMatchObject({ kind: 'always', bytes: expect.not.stringContaining('globs') })
    })

    it('is read when needed once it names files or work', () => {
        expect(rule('paths:\n  - "db/**"\n  - "*.sql"\n')).toEqual({ kind: 'when-needed', before: 'editing `db/**` or `*.sql`', bytes: 'Keep migrations additive.\n' })
        expect(rule('globs: "db/**"\n')).toMatchObject({ kind: 'when-needed', before: 'editing `db/**`' })
        expect(rule('when: pushing a branch or opening a pull request\n')).toMatchObject({ kind: 'when-needed', before: 'pushing a branch or opening a pull request' })
        expect(rule('paths: db/**\nwhen: running a migration\n')).toMatchObject({ kind: 'when-needed', before: 'editing `db/**`; running a migration' })
        // Editors on Windows write these; the scope must not disappear with them.
        expect(readRuleOverlay('\uFEFF---\r\npaths: db/**\r\n---\r\nKeep migrations additive.\r\n')).toMatchObject({ kind: 'when-needed', before: 'editing `db/**`' })
    })

    it('is refused where its scope cannot be read, rather than loaded everywhere', () => {
        for (const [frontmatter, reason] of [['paths: []\n', '`paths`'], ['paths: [3]\n', '`paths`'], ['globs: ["a`b"]\n', '`globs`'], ['when: ""\n', '`when`'],
            ['when: |\n  two\n  lines\n', '`when`'], ['when: [push]\n', '`when`'], ['- a list\n', 'mapping']] as const) {
            expect(rule(frontmatter), frontmatter).toMatchObject({ kind: 'refusal', reason: expect.stringContaining(reason) })
        }
    })
})
