import { describe, expect, it } from 'vitest'
import { readRuleOverlay } from './surface-outputs.js'

const rule = (frontmatter: string) => readRuleOverlay(`---\n${frontmatter}---\nKeep migrations additive.\n`)

describe('a rules overlay', () => {
    it('loads in every session unless it says what work it is for', () => {
        for (const everywhere of ['root: false\n', 'globs: ["**/*"]\n', 'paths: "**"\n', 'description: Migrations\n']) {
            expect(rule(everywhere), everywhere).toMatchObject({ kind: 'always', bytes: expect.stringContaining('Keep migrations additive.') })
        }
        expect(readRuleOverlay('Keep migrations additive.\n')).toMatchObject({ kind: 'always' })
    })

    it('is read when needed once it names files or work', () => {
        expect(rule('paths:\n  - "db/**"\n  - "*.sql"\n')).toEqual({ kind: 'when-needed', before: 'editing `db/**` or `*.sql`' })
        expect(rule('globs: "db/**"\n')).toEqual({ kind: 'when-needed', before: 'editing `db/**`' })
        expect(rule('when: pushing a branch or opening a pull request\n')).toEqual({ kind: 'when-needed', before: 'pushing a branch or opening a pull request' })
        expect(rule('paths: db/**\nwhen: running a migration\n')).toEqual({ kind: 'when-needed', before: 'editing `db/**`; running a migration' })
    })

    it('is refused where its scope cannot be read, rather than loaded everywhere', () => {
        for (const [frontmatter, reason] of [['paths: []\n', '`paths`'], ['paths: [3]\n', '`paths`'], ['globs: ["a`b"]\n', '`globs`'], ['when: ""\n', '`when`'],
            ['when: |\n  two\n  lines\n', '`when`'], ['when: [push]\n', '`when`'], ['- a list\n', 'mapping']] as const) {
            expect(rule(frontmatter), frontmatter).toMatchObject({ kind: 'refusal', reason: expect.stringContaining(reason) })
        }
    })
})
