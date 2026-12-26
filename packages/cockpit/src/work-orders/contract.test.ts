import { describe, expect, it } from 'vitest'
import { contractAmendment, parseCriteriaFile, parseWorkOrder, planProgress, scopeMatcher, workOrderDigest } from './contract.js'

const order = (frontMatter: string, body = '\nNotes cockpit never reads.\n') => Buffer.from(`---\n${frontMatter}\n---\n${body}`)
const valid = [
    'id: WO-1', 'objective: Expired sessions return to the requested page.',
    'scope: [src/auth/, "tests/**", "web:src/routes/login.ts"]',
    'criteria:', '  - id: AC1', '    text: The person returns to the page they asked for.', '    check: { gate: unit, select: "test:returns" }',
    '  - id: AC2', '    text: The target is never another origin.', '    check: [npm, test]', '    source: docs/redirects.md',
].join('\n')

describe('work-order file', () => {
    it('reads the front-matter as the whole contract and never the body', () => {
        const parsed = parseWorkOrder(order(valid), 'WO-1')
        expect(parsed).toEqual({ ok: true, value: expect.objectContaining({ id: 'WO-1', depends_on: [], gates: [], non_goals: [],
            criteria: [expect.objectContaining({ id: 'AC1', check: { gate: 'unit', select: 'test:returns' } }), expect.objectContaining({ id: 'AC2', check: ['npm', 'test'], source: 'docs/redirects.md' })] }) })
        const other = parseWorkOrder(order(valid, '\n## Anything at all\n\nfree text\n'), 'WO-1')
        expect(other.ok && parsed.ok && workOrderDigest(other.value, {}, {}) === workOrderDigest(parsed.value, {}, {})).toBe(true)
    })

    it('counts the checklist in the body as the plan, and names the first open step', () => {
        const plan = (body: string) => planProgress(order(valid, body))
        expect(plan('\n## Plan\n\n- [x] Write the failing test\n- [X] Make it pass\n  - [ ] Cover the   empty case\n* [ ] Update the docs\n'))
            .toEqual({ done: 2, total: 4, next: 'Cover the empty case' })
        expect(plan('\n- [x] All of it\n')).toEqual({ done: 1, total: 1 })
        // An example in a code block is no step, and neither is a link or a plain list.
        expect(plan('\n```md\n- [ ] an example\n```\n- [a link](x.md)\n- plain\n')).toBeUndefined()
        expect(planProgress(Buffer.from('- [ ] not an order\n'))).toBeUndefined()
    })

    it('names each field it refuses', () => {
        const problems = (text: string, id = 'WO-1') => { const parsed = parseWorkOrder(order(text), id); return parsed.ok ? [] : parsed.problems }
        expect(problems(valid, 'WO-2')).toEqual([expect.stringMatching(/^id: the file workorders\/WO-2.md declares id WO-1/)])
        expect(problems(`${valid}\nowner: someone`)).toEqual([expect.stringMatching(/unrecognized key/i)])
        for (const outside of ['../outside', 'web:../outside', 'web:..', 'web:src/../../outside']) {
            expect(problems(valid.replace('scope: [src/auth/, "tests/**", "web:src/routes/login.ts"]', `scope: ["${outside}"]`)), outside).toEqual([expect.stringMatching(/^scope\.0: /)])
        }
        expect(problems(valid.replace('    check: [npm, test]', '    check: []'))).toEqual([expect.stringMatching(/^criteria\.1\.check/)])
        expect(problems(valid.replace('id: AC2', 'id: AC1'))).toEqual([expect.stringMatching(/each criterion id is used once/)])
        expect(problems(`${valid}\nid: WO-1`)).toEqual([expect.stringMatching(/^front-matter is not YAML/)])
        expect(parseWorkOrder(Buffer.from('id: WO-1\n'), 'WO-1')).toEqual({ ok: false, problems: [expect.stringMatching(/between two --- lines/)] })
        expect(parseCriteriaFile(order('criteria: [{ id: AC1, text: It works. }]'))).toMatchObject({ ok: true, value: { scope: [], gates: [] } })
    })

    it('binds the digest to the contract, each cited source and the base commits', () => {
        const parsed = parseWorkOrder(order(valid), 'WO-1')
        if (!parsed.ok) throw new Error(parsed.problems.join('; '))
        const digest = workOrderDigest(parsed.value, { 'docs/redirects.md': 'a'.repeat(64) }, { '.': 'b'.repeat(40) })
        expect(workOrderDigest(parsed.value, { 'docs/redirects.md': 'c'.repeat(64) }, { '.': 'b'.repeat(40) })).not.toBe(digest)
        expect(workOrderDigest(parsed.value, { 'docs/redirects.md': 'a'.repeat(64) }, { '.': 'd'.repeat(40) })).not.toBe(digest)
    })

    it('calls removing a criterion or gate a weakening, returns rewrites, widened scope and dropped non-goals for review, and adding none of them', () => {
        const parse = (text: string) => { const parsed = parseWorkOrder(order(text), 'WO-1'); if (!parsed.ok) throw new Error(parsed.problems.join('; ')); return parsed.value }
        const accepted = parse(`${valid}\ngates: [unit]\nnon_goals: [Changing sessions.]`)
        const changed = (from: string, to: string) => contractAmendment(accepted, parse(`${valid}\ngates: [unit]\nnon_goals: [Changing sessions.]`.replace(from, to)))
        expect(changed('criteria:', 'criteria:\n  - id: AC3\n    text: A third thing holds.')).toEqual({ removed: [], review: [] })
        expect(changed('scope: [src/auth/, ', 'scope: [')).toEqual({ removed: [], review: [] })
        expect(changed('non_goals: [Changing sessions.]', 'non_goals: [Changing sessions., Changing cookies.]')).toEqual({ removed: [], review: [] })
        expect(changed('never another origin', 'rarely another origin').review).toEqual([{ field: 'criteria.AC2',
            before: 'The target is never another origin. [check: ["npm","test"]] [source: docs/redirects.md]', after: 'The target is rarely another origin. [check: ["npm","test"]] [source: docs/redirects.md]' }])
        expect(changed('    check: [npm, test]\n', '').review.map(row => row.field)).toEqual(['criteria.AC2'])
        expect(changed('scope: [', 'scope: [docs/, ').review).toEqual([{ field: 'scope', before: 'src/auth/, tests/**, web:src/routes/login.ts', after: 'docs/, src/auth/, tests/**, web:src/routes/login.ts' }])
        expect(changed('non_goals: [Changing sessions.]', 'non_goals: []').review.map(row => row.field)).toEqual(['non_goals'])
        expect(changed('Expired sessions', 'Some sessions').review.map(row => row.field)).toEqual(['objective'])
        expect(changed('gates: [unit]', 'gates: []')).toEqual({ removed: ['gate unit is removed'], review: [] })
        expect(contractAmendment(accepted, parse(`${valid.split('\n  - id: AC2')[0]!}\ngates: [unit]\nnon_goals: [Changing sessions.]`)).removed).toEqual(['AC2 is removed'])
    })

    it('matches scope entries as directories, single-segment and recursive globs', () => {
        const matches = scopeMatcher(['src/auth', 'tests/**', 'docs/*.md', 'web:src/routes/login.ts'])
        expect(['src/auth/login.ts', 'tests/a/b/c.test.ts', 'docs/x.md', 'web:src/routes/login.ts'].every(matches)).toBe(true)
        expect(['src/authz/login.ts', 'docs/a/x.md', 'web:src/routes/other.ts', 'src/routes/login.ts'].some(matches)).toBe(false)
    })
})
