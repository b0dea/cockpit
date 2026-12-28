import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runCli, type CliIo } from '../cli.js'
import { encodeGuardLocalIdentity, GUARD_LOCAL_PATHS } from '../guards/local-identity.js'
import { guardRecordPath } from '../guards/guard-record.js'
import { sha256Hex } from '../sha256.js'

// The filesystem is the boundary: a case swaps a directory for a link around one open, as a concurrent writer could.
const opening = vi.hoisted(() => ({ around: undefined as undefined | ((path: string) => (() => void) | undefined) }))
vi.mock('node:fs/promises', async importOriginal => {
    const real = await importOriginal<typeof import('node:fs/promises')>()
    return { ...real, open: async (...args: Parameters<typeof real.open>) => {
        const after = opening.around?.(String(args[0]))
        try { return await real.open(...args) } finally { after?.() }
    } }
})

// Each case is a real cockpit in a throwaway Git repository, and the checks run as real processes.
// Only the person is simulated, by the answer `asPerson` gives to each step approve shows.
const roots: string[] = []
afterEach(() => { opening.around = undefined; for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

const git = (root: string, ...args: string[]) => execFileSync('git', ['-c', 'user.email=fixture@example.invalid', '-c', 'user.name=fixture', ...args], { cwd: root, stdio: 'pipe' })
const order = (id: string, criteria = '  - id: AC1\n    text: add(2, 3) returns 5.\n    check: [node, test/add.test.mjs]') =>
    `---\nid: ${id}\nobjective: add sums two numbers.\nscope: [src/, test/]\ncriteria:\n${criteria}\n---\n\nNotes.\n`
const scopedOrder = (id: string, scope: string) =>
    `---\nid: ${id}\nobjective: Retire the legacy helper.\nscope: [${scope}]\ncriteria:\n  - id: AC1\n    text: node runs.\n    check: [node, --version]\n---\n`

async function cockpit(policy: string): Promise<string> {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-work-lifecycle-')))
    roots.push(root)
    mkdirSync(join(root, 'src')); mkdirSync(join(root, 'test')); mkdirSync(join(root, 'workorders'))
    writeFileSync(join(root, 'cockpit.toml'), ['[cockpit]', 'name = "lifecycle"', 'siblings_root = "."', '', '[[sibling]]', 'slug = "app"', 'dir = "."',
        'mount = "none"', 'acquire = "none"', 'var = "APP_DIR"', 'purpose = "The product"', '', '[ports]', 'bases = {}', '', policy, ''].join('\n'))
    writeFileSync(join(root, 'src/add.mjs'), 'export const add = (a, b) => a + b\n')
    writeFileSync(join(root, 'test/add.test.mjs'), "import { add } from '../src/add.mjs'\nif (add(2, 3) !== 5) process.exit(1)\nconsole.log('add(2, 3) returned 5')\n")
    git(root, 'init', '-q', '-b', 'main')
    git(root, 'add', '-A'); git(root, 'commit', '-qm', 'cockpit')
    return root
}

async function work(root: string, args: readonly string[], env: NodeJS.ProcessEnv = process.env) {
    let stdout = ''
    const io: CliIo = { stdout: { write: text => ((stdout += text), true) }, stderr: { write: () => true } }
    const status = await runCli([...args, '--config', join(root, 'cockpit.toml'), '--json'], io, {}, { env })
    return { status, ...JSON.parse(stdout) as { result: Record<string, unknown> | null; diagnostics: readonly { code: string; message: string }[];
        guidance?: readonly { code: string; text: string }[] } }
}

// A synthetic Claude Code on PATH, so a grade runs end to end without a model. It answers every
// criterion with the verdict in the `verdict` file beside it (`unclear` unless a case writes another),
// quoting the first changed file's whole diff, which occurs exactly once there, as a `met`'s evidence.
function syntheticEvaluator(): string {
    const tools = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-work-evaluator-')))
    roots.push(tools)
    symlinkSync(process.execPath, join(tools, 'node'))
    writeFileSync(join(tools, 'claude'), `#!/usr/bin/env node
const fs = require('node:fs'); const argv = process.argv.slice(2)
if (argv[0] === '--version') { process.stdout.write('claude 1.0.0\\n'); process.exit(0) }
if (argv.at(-1) === '--help') { process.stdout.write('--print --output-format --json-schema --no-session-persistence --safe-mode --strict-mcp-config --tools --permission-mode --add-dir\\n'); process.exit(0) }
const request = JSON.parse(fs.readFileSync(/request JSON at (\\S+) with SHA-256/.exec(argv.at(-1))[1], 'utf8'))
fs.writeFileSync(__dirname + '/request.json', JSON.stringify(request))
const verdict = fs.existsSync(__dirname + '/verdict') ? fs.readFileSync(__dirname + '/verdict', 'utf8').trim() : 'unclear'
const paraphrase = fs.existsSync(__dirname + '/paraphrase')
const evidence = verdict === 'met' && request.changes.length ? [{ source: request.changes[0].path, quote: paraphrase ? 'a summary of what the change does' : request.changes[0].diff }] : []
const answer = { criteria: request.order.criteria.map(row => ({ id: row.id, verdict, note: 'synthetic: ' + row.text, evidence })) }
process.stdout.write(JSON.stringify({ type: 'result', is_error: false, session_id: require('node:crypto').randomUUID(), result: JSON.stringify(answer), structured_output: answer }))
`)
    chmodSync(join(tools, 'claude'), 0o700)
    return tools
}
// A person at a terminal outside any agent runs approve, and answers each step by the screen it shows.
async function asPerson(root: string, answer: (screen: string) => boolean): Promise<number> {
    const io: CliIo = { stdout: { write: () => true }, stderr: { write: () => true },
        confirm: async ({ title, why, details, notes = [] }) => answer([title, `Why you: ${why}`, ...details, ...notes].join('\n')) }
    return runCli(['approve', '--config', join(root, 'cockpit.toml')], io, {}, { env: { ...process.env, CI: '', CLAUDECODE: '', CODEX_THREAD_ID: '', OPENCODE: '' } })
}
const record = (root: string, id: string) => JSON.parse(readFileSync(join(root, `.cockpit/work-orders/${id}.json`), 'utf8')) as Record<string, any>

describe('work-order lifecycle', () => {
    it('grades a criteria file against the uncommitted change without counting the file itself as outside scope', async () => {
        const root = await cockpit('[surfaces]\ntools = ["claudecode", "codexcli"]')
        // Only the synthetic Claude Code answers: a Codex installed on this machine is left off PATH.
        const tools = syntheticEvaluator()
        const env = { ...process.env, CLAUDECODE: undefined, CODEX_THREAD_ID: undefined, PATH: [tools, ...(process.env.PATH ?? '').split(':').filter(dir => dir && !existsSync(join(dir, 'codex')))].join(':') }
        writeFileSync(join(root, 'src/add.mjs'), 'export const add = (a, b) => b + a\n')
        writeFileSync(join(root, 'criteria.md'), '---\nscope: [src/]\ncriteria:\n  - id: AC1\n    text: add(2, 3) returns 5.\n    check: [node, test/add.test.mjs]\n---\n')
        const graded = await work(root, ['grade', '--criteria', 'criteria.md'], env)
        expect(graded).toMatchObject({ status: 2, diagnostics: [{ code: 'WORK_GRADE_UNSATISFIED' }],
            result: { outOfScope: [], checks: [{ criterion: 'AC1', passed: true }], criteria: [{ id: 'AC1', verdict: 'unclear' }], evaluator: { tool: 'claudecode' } } })
        // An absolute path inside the repository is the same file; one outside it is refused by name.
        expect(await work(root, ['grade', '--criteria', join(root, 'criteria.md')], env)).toMatchObject({ status: 2, diagnostics: [{ code: 'WORK_GRADE_UNSATISFIED' }], result: { checks: [{ passed: true }] } })
        for (const outside of ['../criteria.md', join(root, '..', 'criteria.md')]) {
            expect(await work(root, ['grade', '--criteria', outside], env)).toMatchObject({ status: 2, diagnostics: [{ code: 'CLI_USAGE_INVALID', message: expect.stringContaining('--criteria') }] })
        }
        // Graded by the tool running the command only because the other was passed over: a warning says so and how to change it.
        const sameTool = await work(root, ['grade', '--criteria', 'criteria.md'], { ...env, CLAUDECODE: '1' })
        expect(sameTool.result).toMatchObject({ evaluator: { tool: 'claudecode', fallbacks: [{ tool: 'codexcli' }] } })
        expect(sameTool.diagnostics).toContainEqual(expect.objectContaining({ severity: 'warning', code: 'EVALUATOR_FELL_BACK_TO_RUNNING_TOOL',
            message: expect.stringContaining('the Codex CLI (codex) is not on PATH') }))
        expect(graded.diagnostics.map(row => row.code)).not.toContain('EVALUATOR_FELL_BACK_TO_RUNNING_TOOL')
        // The fix names the command that was run, not an order this grade does not have.
        expect(graded.guidance?.[0]?.text).toContain(`./node_modules/@b00dea/cockpit/bin/cockpit.mjs grade --config ${join(root, 'cockpit.toml')} --criteria <file>`)
        // A person who names the grader gets that tool or a refusal, never another listed tool that is available.
        const named = await work(root, ['grade', '--criteria', 'criteria.md', '--evaluator', 'codexcli'], env)
        expect(named).toMatchObject({ status: 2, result: null, diagnostics: [{ message: expect.stringMatching(/^EVALUATOR_UNAVAILABLE: the Codex CLI \(codex\) is not on PATH/) }] })
        // A change outside scope is the evaluator's to judge, not a failure by itself.
        writeFileSync(join(root, 'README.md'), 'add sums two numbers\n')
        writeFileSync(join(tools, 'verdict'), 'met')
        expect(await work(root, ['grade', '--criteria', 'criteria.md'], env)).toMatchObject({ status: 0,
            result: { outOfScope: ['README.md'], criteria: [{ id: 'AC1', verdict: 'met' }, { id: 'scope-changes-necessary', verdict: 'met' }] } })
        expect(existsSync(join(root, '.cockpit/work-orders'))).toBe(false)
    })

    it('runs no fsmonitor the repository configures while it observes an order', async () => {
        const root = await cockpit('[work]\ngrading = "checks"')
        const tools = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-work-monitor-')))
        roots.push(tools)
        writeFileSync(join(tools, 'monitor.sh'), `#!/bin/sh\ntouch ${join(tools, 'monitor-ran')}\n`, { mode: 0o755 })
        git(root, 'config', 'core.fsmonitor', join(tools, 'monitor.sh'))
        writeFileSync(join(root, 'workorders/WO-1.md'), order('WO-1'))
        expect((await work(root, ['work', 'accept', '--work-order', 'WO-1'])).result).toMatchObject({ state: 'accepted' })
        expect(await work(root, ['work', 'check', '--work-order', 'WO-1'])).toMatchObject({ status: 0 })
        expect(await work(root, ['work', 'grade', '--work-order', 'WO-1'])).toMatchObject({ status: 0, result: { state: 'graded' } })
        expect(existsSync(join(tools, 'monitor-ran'))).toBe(false)
    })

    it('runs a check whose command is a path relative to the cockpit root, as a shell there would', async () => {
        const root = await cockpit('[work]\ngrading = "checks"')
        mkdirSync(join(root, 'bin'))
        writeFileSync(join(root, 'bin/check.mjs'), "#!/usr/bin/env node\nimport '../test/add.test.mjs'\n", { mode: 0o755 })
        writeFileSync(join(root, 'workorders/WO-1.md'), order('WO-1', '  - id: AC1\n    text: add(2, 3) returns 5.\n    check: [./bin/check.mjs]'))
        expect((await work(root, ['work', 'accept', '--work-order', 'WO-1'])).result).toMatchObject({ state: 'accepted' })
        expect(await work(root, ['work', 'check', '--work-order', 'WO-1'])).toMatchObject({ status: 0, result: { results: [{ criterion: 'AC1', passed: true }] } })
    })

    it('closes an order as checks-passed only after cockpit ran every check, failing changes outside scope and stale contracts', async () => {
        const root = await cockpit('[work]\ngrading = "checks"')
        writeFileSync(join(root, 'workorders/WO-1.md'), order('WO-1'))
        expect((await work(root, ['work', 'status'])).result).toMatchObject({ orders: [{ id: 'WO-1', state: 'draft' }], wip: { open: 0, cap: 3 } })
        expect((await work(root, ['work', 'accept', '--work-order', 'WO-1'])).result).toMatchObject({ state: 'accepted', by: 'agent' })
        expect(record(root, 'WO-1')).toMatchObject({ state: 'accepted', accepted: { by: 'agent', base: { '.': expect.stringMatching(/^[a-f0-9]{40}$/) } } })
        expect(await work(root, ['work', 'check', '--work-order', 'WO-1'])).toMatchObject({ status: 0, result: { state: 'accepted', results: [{ criterion: 'AC1', passed: true }] } })

        writeFileSync(join(root, 'README.md'), 'outside the scope\n')
        // More changes outside scope than the record lists: the grade fails on all of them, and records the first ones and the count.
        mkdirSync(join(root, 'docs'))
        for (let at = 0; at < 513; at += 1) writeFileSync(join(root, `docs/page-${String(at).padStart(3, '0')}.md`), 'page\n')
        const outside = await work(root, ['work', 'grade', '--work-order', 'WO-1'])
        expect(outside).toMatchObject({ status: 2, diagnostics: [{ code: 'WORK_GRADE_UNSATISFIED', message: expect.stringMatching(/changed outside scope: README\.md, docs\/page-000\.md, .* \(cut; 514 in all\)/) }],
            result: { outOfScope: expect.arrayContaining(['README.md', 'docs/page-512.md']), state: 'accepted' } })
        expect(outside.result?.outOfScope).toHaveLength(514)
        expect(record(root, 'WO-1').grade).toMatchObject({ outOfScope: expect.arrayContaining(['README.md', 'docs/page-510.md']), outOfScopeTotal: 514 })
        expect(record(root, 'WO-1').grade.outOfScope).toHaveLength(512)
        rmSync(join(root, 'README.md')); rmSync(join(root, 'docs'), { recursive: true })

        // An edited contract is stale until its change is accepted; adding a criterion raises the bar, so the agent accepts it.
        writeFileSync(join(root, 'workorders/WO-1.md'), order('WO-1', '  - id: AC1\n    text: add(2, 3) returns 5.\n    check: [node, test/add.test.mjs]\n  - id: AC2\n    text: add is exported.\n    check: [node, test/add.test.mjs]'))
        expect((await work(root, ['work', 'status'])).result).toMatchObject({ orders: [{ id: 'WO-1', state: 'stale' }] })
        expect((await work(root, ['work', 'check', '--work-order', 'WO-1'])).diagnostics[0]?.message).toMatch(/changed since it was accepted/)
        expect((await work(root, ['work', 'accept', '--work-order', 'WO-1'])).result).toMatchObject({ amended: true, by: 'agent' })
        expect(record(root, 'WO-1').amendments).toEqual([expect.objectContaining({ by: 'agent', weakened: [] })])

        expect(await work(root, ['work', 'grade', '--work-order', 'WO-1'])).toMatchObject({ status: 0, result: { state: 'graded', mode: 'checks', outOfScope: [] } })
        expect((await work(root, ['work', 'signoff', '--work-order', 'WO-1'])).result).toMatchObject({ state: 'done', closedAs: 'checks-passed', by: 'agent' })
        expect((await work(root, ['work', 'status'])).result).toMatchObject({ orders: [{ id: 'WO-1', state: 'done', closedAs: 'checks-passed', closedBy: 'agent' }], wip: { open: 0 } })
        expect((await work(root, ['work', 'verify'])).status).toBe(0)
    }, 120_000)

    it('leaves the default branch\'s work merged into the order\'s branch out of its grade, unless the order edited it too', async () => {
        const root = await cockpit('[work]\ngrading = "checks"')
        git(root, 'switch', '-qc', 'feature')
        writeFileSync(join(root, 'workorders/WO-1.md'), order('WO-1'))
        expect((await work(root, ['work', 'accept', '--work-order', 'WO-1'])).status).toBe(0)
        // The default branch moves on, and the order's branch merges it.
        git(root, 'switch', '-q', 'main')
        writeFileSync(join(root, 'README.md'), 'from the default branch\n')
        git(root, 'add', 'README.md'); git(root, 'commit', '-qm', 'default branch work')
        git(root, 'update-ref', 'refs/remotes/origin/HEAD', 'main')
        git(root, 'switch', '-q', 'feature')
        git(root, 'merge', '-q', '--no-edit', 'main')
        expect(await work(root, ['work', 'grade', '--work-order', 'WO-1'])).toMatchObject({ status: 0, result: { state: 'graded', outOfScope: [] } })
        // An edit the order makes on top of it is the order's.
        writeFileSync(join(root, 'README.md'), 'from the default branch, edited by the order\n')
        expect(await work(root, ['work', 'grade', '--work-order', 'WO-1'])).toMatchObject({ status: 2, result: { outOfScope: ['README.md'] } })
    }, 120_000)

    it('leaves a change to an order accepted from an earlier base, whose grade sees all of it, even when it came before this order', async () => {
        const root = await cockpit('[work]\ngrading = "checks"')
        mkdirSync(join(root, 'lib'))
        writeFileSync(join(root, 'workorders/WO-40.md'), scopedOrder('WO-40', 'lib/'))
        expect((await work(root, ['work', 'accept', '--work-order', 'WO-40'])).status).toBe(0)
        writeFileSync(join(root, 'lib/helper.mjs'), 'export const helper = 1\n')
        git(root, 'add', 'lib'); git(root, 'commit', '-qm', 'helper')
        // A narrower order accepted later: the helper changed before its base, and after it too.
        writeFileSync(join(root, 'workorders/WO-41.md'), order('WO-41'))
        expect((await work(root, ['work', 'accept', '--work-order', 'WO-41'])).status).toBe(0)
        writeFileSync(join(root, 'lib/helper.mjs'), 'export const helper = 2\n')
        expect(await work(root, ['work', 'grade', '--work-order', 'WO-41'])).toMatchObject({ status: 0,
            result: { state: 'graded', outOfScope: [], otherOrders: { 'WO-40': ['lib/helper.mjs'] } } })
    }, 120_000)

    it('closes no order as done on a grade weaker than the mode now in force, and names each evaluator that cannot run', async () => {
        const root = await cockpit('[work]\ngrading = "checks"\n\n[surfaces]\ntools = ["claudecode"]')
        for (const id of ['WO-2', 'WO-3']) {
            writeFileSync(join(root, `workorders/${id}.md`), order(id))
            expect((await work(root, ['work', 'accept', '--work-order', id])).status).toBe(0)
            expect((await work(root, ['work', 'grade', '--work-order', id])).result).toMatchObject({ state: 'graded', mode: 'checks' })
        }
        expect((await work(root, ['work', 'signoff', '--work-order', 'WO-2'])).result).toMatchObject({ closedAs: 'checks-passed' })
        const toml = readFileSync(join(root, 'cockpit.toml'), 'utf8')
        writeFileSync(join(root, 'cockpit.toml'), toml.replace('grading = "checks"', 'grading = "independent"'))
        expect((await work(root, ['work', 'signoff', '--work-order', 'WO-3'])).diagnostics[0]?.message)
            .toMatch(/WO-3 was graded under checks, weaker than the current \[work\] grading = "independent"; grade it again under the current mode/)
        expect(await work(root, ['work', 'verify'])).toMatchObject({ status: 2,
            result: { problems: [expect.stringMatching(/^WO-2 is done on a checks grade, weaker than the current \[work\] grading = "independent"/)] } })
        const unavailable = await work(root, ['work', 'grade', '--work-order', 'WO-3'], { ...process.env, PATH: '/usr/bin:/bin' })
        expect(unavailable).toMatchObject({ status: 2, result: null })
        expect(unavailable.diagnostics[0]?.message).toMatch(/^EVALUATOR_UNAVAILABLE: Claude Code \(claude\) is not on PATH.*sign in.*--evaluator <tool>; or have a person move \[work\] grading to checks or off/)
        // Moving to off leaves a grade already made standing: the order closes as what it was.
        writeFileSync(join(root, 'cockpit.toml'), toml.replace('grading = "checks"', 'grading = "off"'))
        expect((await work(root, ['work', 'signoff', '--work-order', 'WO-3'])).result).toMatchObject({ closedAs: 'checks-passed' })
    }, 120_000)

    it('shows a later session where an open order stands: its plan and its latest notes', async () => {
        const root = await cockpit('[work]\ngrading = "off"')
        const file = join(root, 'workorders/WO-1.md')
        writeFileSync(file, `${order('WO-1')}\n## Plan\n\n- [x] Write the failing test\n- [ ] Make it pass\n`)
        expect((await work(root, ['work', 'status'])).result).toMatchObject({ orders: [{ id: 'WO-1', state: 'draft', plan: { done: 1, total: 2, next: 'Make it pass' } }] })
        await work(root, ['work', 'accept', '--work-order', 'WO-1'])
        for (let at = 1; at <= 6; at++) await work(root, ['work', 'note', '--work-order', 'WO-1', '--text', `note ${at}`])
        // Ticking a step is no amendment: the plan is not part of the contract.
        writeFileSync(file, readFileSync(file, 'utf8').replace('- [ ] Make', '- [x] Make'))
        const status = await work(root, ['work', 'status'])
        expect(status.result).toMatchObject({ orders: [{ id: 'WO-1', state: 'accepted', plan: { done: 2, total: 2 },
            notes: ['note 2', 'note 3', 'note 4', 'note 5', 'note 6'].map(text => ({ by: 'agent', text })) }] })
        await work(root, ['work', 'signoff', '--work-order', 'WO-1'])
        const closed = (await work(root, ['work', 'status'])).result as { orders: readonly object[] }
        expect(closed.orders[0]).not.toHaveProperty('plan')
        expect(closed.orders[0]).not.toHaveProperty('notes')
    }, 120_000)

    it('reads the records earlier releases wrote, reports each by what it says, and lets an open one go on', async () => {
        const root = await cockpit('[surfaces]\ntools = ["claudecode"]\n\n[docs]\ndecisions = "docs/adr"')
        const tools = syntheticEvaluator()
        const env = { ...process.env, CLAUDECODE: undefined, CODEX_THREAD_ID: undefined, PATH: [tools, process.env.PATH].join(':') }
        const run = (...args: string[]) => work(root, args, env)
        mkdirSync(join(root, 'docs/adr'), { recursive: true })
        writeFileSync(join(root, 'docs/adr/0001-sum.md'), '# 0001. Sum\n\nStatus: accepted\nWork order: WO-70\n')
        const at = '2026-11-10T10:00:00.000Z'
        const earlier = async (id: string, fields: (digest: string) => Record<string, unknown>) => {
            writeFileSync(join(root, `workorders/${id}.md`), order(id))
            expect((await run('work', 'accept', '--work-order', id)).status).toBe(0)
            const accepted = record(root, id)
            writeFileSync(join(root, `.cockpit/work-orders/${id}.json`), JSON.stringify({ ...accepted, ...fields(accepted.accepted.digest) }))
        }
        const grade = (digest: string, mode: string) => ({ at, digest, mode, passed: true, criteria: [{ id: 'AC1', verdict: 'met', note: 'read the diff' }], outOfScope: [], note: 'read the diff' })
        const retries = [{ at, by: 'agent', attempts: 2, note: 'the sum was a difference', failed: [{ id: 'AC1', text: 'unmet: add subtracts' }] }]
        await earlier('WO-70', () => ({ state: 'partial', attempts: 2, retries, recoveries: [{ at, holder: '{}', checked: ['process 1 is gone'] }], evaluatorFailed: { at },
            notes: [{ at, by: 'agent', kind: 'question', text: 'Which operator?' }, { at, by: 'agent', kind: 'answer', text: 'plus', answers: 1 },
                { at, by: 'agent', kind: 'decision', text: 'Sum with +' }, { at, by: 'agent', kind: 'resolution', text: 'recorded', resolves: 3, record: 'docs/adr/0001-sum.md' }],
            closure: { at, by: 'agent', how: 'partial', note: 'the rest is later work' } }))
        await earlier('WO-71', digest => ({ state: 'done', grade: grade(digest, 'subagent'), closure: { at, by: 'agent', how: 'subagent-reported' } }))
        // Still open: an unanswered question, a decision nobody resolved, attempts past the old cap and a grade the agent gave itself.
        await earlier('WO-72', digest => ({ state: 'graded', attempts: 2, retries, grade: grade(digest, 'self'),
            notes: [{ at, by: 'agent', kind: 'question', text: 'Which operator?' }, { at, by: 'agent', kind: 'decision', text: 'Sum with +' }] }))

        expect(await run('work', 'status')).toMatchObject({ status: 0, result: { orders: [{ id: 'WO-70', state: 'partial', closedAs: 'partial' },
            { id: 'WO-71', state: 'done', closedAs: 'subagent-reported', grade: { mode: 'subagent', passed: true } },
            { id: 'WO-72', state: 'graded', attempts: 2, openDecisions: [], grade: { mode: 'self', passed: true } }] } })
        expect((await run('doctor')).diagnostics).toEqual(expect.arrayContaining([
            expect.objectContaining({ code: 'WORK_ORDER_CLOSED', message: 'WO-70 closed as partial, signed off by agent: the rest is later work' }),
            expect.objectContaining({ code: 'WORK_ORDER_CLOSED', message: 'WO-71 closed as subagent-reported, signed off by agent' })]))
        expect(await run('work', 'verify')).toMatchObject({ status: 0, result: { problems: [] } })

        expect((await run('work', 'signoff', '--work-order', 'WO-72')).diagnostics[0]?.message).toMatch(/was graded under self, weaker than the current .* grade it again/)
        expect((await run('work', 'note', '--work-order', 'WO-72', '--text', 'going on')).result).toMatchObject({ note: 3 })
        expect(record(root, 'WO-72')).toMatchObject({ retries })
        writeFileSync(join(root, 'src/add.mjs'), 'export const add = (a, b) => b + a\n')
        writeFileSync(join(tools, 'verdict'), 'met')
        expect((await run('work', 'grade', '--work-order', 'WO-72')).result).toMatchObject({ state: 'graded', mode: 'independent' })
        expect((await run('work', 'signoff', '--work-order', 'WO-72')).result).toMatchObject({ closedAs: 'graded' })

        // A check that selects by a kind this release dropped: the record still reads, and an open order says what to amend.
        const selecting = (select: string) => ({ criteria: [{ id: 'AC1', text: 'add(2, 3) returns 5.', check: { gate: 'unit', select } }] })
        await earlier('WO-73', () => ({ state: 'done', closure: { at, by: 'agent', how: 'ungraded' } }))
        await earlier('WO-74', () => ({}))
        for (const [id, select] of [['WO-73', 'route:/sum'], ['WO-74', 'spec:sum']] as const) {
            const stored = record(root, id)
            writeFileSync(join(root, `.cockpit/work-orders/${id}.json`), JSON.stringify({ ...stored, accepted: { ...stored.accepted, order: { ...stored.accepted.order, ...selecting(select) } } }))
            writeFileSync(join(root, `workorders/${id}.md`), order(id, `  - id: AC1\n    text: add(2, 3) returns 5.\n    check: { gate: unit, select: "${select}" }`))
        }
        expect((await run('work', 'status')).result).toMatchObject({ orders: expect.arrayContaining([expect.objectContaining({ id: 'WO-73', state: 'done' }), expect.objectContaining({ id: 'WO-74', state: 'stale' })]) })
        for (const step of ['check', 'grade']) {
            expect((await run('work', step, '--work-order', 'WO-74')).diagnostics[0]?.message, step).toMatch(/AC1 selects spec:sum.*amend workorders\/WO-74\.md to select file:<path> or test:<name>.*work accept/)
        }
        writeFileSync(join(root, 'workorders/WO-74.md'), order('WO-74', '  - id: AC1\n    text: add(2, 3) returns 5.\n    check: { gate: unit, select: "file:test/add.test.mjs" }'))
        expect((await run('work', 'accept', '--work-order', 'WO-74')).result).toMatchObject({ amended: true })
    }, 120_000)

    it('warns when the only evaluator is the tool running the command, as a separate process cockpit read', async () => {
        const root = await cockpit('[surfaces]\ntools = ["claudecode"]')
        const tools = syntheticEvaluator()
        const env = { ...process.env, CLAUDECODE: undefined, CODEX_THREAD_ID: undefined, PATH: [tools, process.env.PATH].join(':') }
        writeFileSync(join(root, 'src/add.mjs'), 'export const add = (a, b) => b + a\n')
        writeFileSync(join(root, 'criteria.md'), '---\nscope: [src/]\ncriteria:\n  - id: AC1\n    text: add(2, 3) returns 5.\n---\n')
        const grade = (extra: NodeJS.ProcessEnv) => work(root, ['grade', '--criteria', 'criteria.md'], { ...env, ...extra })
        const sameTool = await grade({ CLAUDECODE: '1' })
        expect(sameTool.diagnostics).toContainEqual(expect.objectContaining({ severity: 'warning', code: 'EVALUATOR_IS_RUNNING_TOOL', message: expect.stringContaining('as a separate process') }))
        expect(sameTool.guidance).toContainEqual(expect.objectContaining({ code: 'EVALUATOR_IS_RUNNING_TOOL', text: expect.stringContaining('grade with another agent tool through --evaluator <tool>') }))
        expect((await grade({})).diagnostics.map(row => row.code)).not.toContain('EVALUATOR_IS_RUNNING_TOOL')
    }, 120_000)

    it('tracks an order with the grader off: it closes as ungraded whatever its checks showed, and says so', async () => {
        const root = await cockpit('[work]\ngrading = "off"')
        const criteria = '  - id: AC1\n    text: The change reads well.\n  - id: AC2\n    text: add(2, 3) returns 5.\n    check: [node, test/add.test.mjs]'
        writeFileSync(join(root, 'workorders/WO-8.md'), order('WO-8', criteria))
        expect((await work(root, ['work', 'accept', '--work-order', 'WO-8'])).status).toBe(0)
        expect((await work(root, ['work', 'note', '--work-order', 'WO-8', '--text', 'started'])).status).toBe(0)
        expect((await work(root, ['work', 'grade', '--work-order', 'WO-8'])).diagnostics[0]?.message).toMatch(/grading = "off": nothing grades an order; close it with .*work signoff/)
        // A criterion with no check and a check never run hold nothing up.
        const closed = await work(root, ['work', 'signoff', '--work-order', 'WO-8'])
        expect(closed).toMatchObject({ status: 0, result: { state: 'done', closedAs: 'ungraded' } })
        expect(record(root, 'WO-8')).toMatchObject({ state: 'done', closure: { how: 'ungraded', by: 'agent' } })
        expect(record(root, 'WO-8').grade).toBeUndefined()
        expect((await work(root, ['work', 'status'])).result).toMatchObject({ grading: 'off', orders: [{ id: 'WO-8', state: 'done', closedAs: 'ungraded' }] })
        expect((await work(root, ['work', 'verify'])).status).toBe(0)

        // A check that failed does not block.
        writeFileSync(join(root, 'src/add.mjs'), 'export const add = (a, b) => a - b\n')
        writeFileSync(join(root, 'workorders/WO-9.md'), order('WO-9'))
        await work(root, ['work', 'accept', '--work-order', 'WO-9'])
        expect(await work(root, ['work', 'check', '--work-order', 'WO-9'])).toMatchObject({ status: 2, diagnostics: [{ code: 'WORK_CHECK_FAILED' }] })
        expect((await work(root, ['work', 'status', '--work-order', 'WO-9'])).result).toMatchObject({ orders: [{ id: 'WO-9', state: 'accepted', attempts: 0 }] })
        // Nor does it once a stronger mode is in force.
        const offToml = readFileSync(join(root, 'cockpit.toml'), 'utf8')
        writeFileSync(join(root, 'cockpit.toml'), offToml.replace('grading = "off"', 'grading = "checks"'))
        expect((await work(root, ['work', 'status', '--work-order', 'WO-9'])).result).toMatchObject({ orders: [{ id: 'WO-9', state: 'accepted' }] })
        writeFileSync(join(root, 'cockpit.toml'), offToml)
        const failed = await work(root, ['work', 'signoff', '--work-order', 'WO-9', '--note', 'shipped with the failure known'])
        expect(failed.result).toMatchObject({ state: 'done', closedAs: 'ungraded' })
        expect(record(root, 'WO-9')).toMatchObject({ closure: { how: 'ungraded', note: 'shipped with the failure known' } })

        for (const close of ['--partial', '--abandon']) {
            const id = close === '--partial' ? 'WO-10' : 'WO-11'
            writeFileSync(join(root, `workorders/${id}.md`), order(id))
            await work(root, ['work', 'accept', '--work-order', id])
            expect((await work(root, ['work', 'signoff', '--work-order', id, close, '--note', 'stopped'])).result).toMatchObject({ closedAs: close === '--partial' ? 'partial' : 'abandoned' })
        }
        expect((await work(root, ['work', 'verify'])).status).toBe(0)

        // A [work] edit that widens what agents may do waits for a person's sync where a guard was
        // generated: here the guards were generated from a configuration that graded with checks.
        const checksToml = offToml.replace('grading = "off"', 'grading = "checks"')
        mkdirSync(join(root, GUARD_LOCAL_PATHS.directory), { recursive: true })
        const identity = Object.fromEntries(['rootInode', 'configInode', 'node', 'nodeSha256',
            'nodeFingerprint', 'nodeStat', 'module', 'moduleSha256'].map(key => [key, 'synthetic']))
        const identityText = encodeGuardLocalIdentity({ ...identity, root, configPath: join(root, 'cockpit.toml'), configSha256: sha256Hex(checksToml) } as never)
        writeFileSync(join(root, GUARD_LOCAL_PATHS.identity), identityText)
        // Sync records the identity it writes below the home directory.
        mkdirSync(join(guardRecordPath(root), '..'), { recursive: true })
        writeFileSync(guardRecordPath(root), `${'0'.repeat(64)}\n${sha256Hex(identityText)}\n`)
        writeFileSync(join(root, GUARD_LOCAL_PATHS.generatedConfig), checksToml)
        expect((await work(root, ['work', 'status'])).diagnostics[0]?.message)
            .toMatch(/cockpit\.toml changes work\.grading since the guards were generated, which widens what agents may do; this needs a person: they run `cd .+ && npx --no cockpit approve` in a terminal outside the agent/)
        // test-run reads the grading to judge test weakening, so it waits for that sync too.
        expect((await work(root, ['test-run', '--gate', 'quick'])).diagnostics[0]?.message).toMatch(/changes work\.grading since the guards were generated/)
        // [testing] says which files hold tests and what each stage runs, so an edit of it waits as well.
        writeFileSync(join(root, 'cockpit.toml'), `${checksToml}\n[testing]\ntest_files = ["nothing/**"]\n\n[[testing.stages]]\nid = "unit"\ncommand = ["node", "--version"]\nrequires_stack = false\n\n[[testing.gates]]\nid = "quick"\ntier = "targeted"\nstages = ["unit"]\nchanges = "any change"\n`)
        for (const args of [['work', 'status'], ['test-run', '--gate', 'quick']]) {
            expect((await work(root, args)).diagnostics[0]?.message, args.join(' ')).toMatch(/cockpit\.toml changes testing\S* since the guards were generated/)
        }
        writeFileSync(join(root, 'cockpit.toml'), checksToml)
        expect((await work(root, ['work', 'status'])).result).toMatchObject({ grading: 'checks' })
    }, 120_000)

    it('never counts one surviving or renumbered record for two distinct citations on a closed order', async () => {
        const root = await cockpit('[work]\ngrading = "off"\n\n[docs]\ndecisions = "docs/adr"')
        writeFileSync(join(root, 'workorders/WO-6.md'), order('WO-6'))
        mkdirSync(join(root, 'docs/adr'), { recursive: true })
        const file = (number: string) => join(root, 'docs/adr', number + '-keep-addition-pure.md')
        const body = (number: string) => '# ' + number + '. Keep addition pure\n\nStatus: accepted\nWork order: WO-6\n'
        expect((await work(root, ['work', 'accept', '--work-order', 'WO-6'])).status).toBe(0)
        for (const number of ['0001', '0002']) {
            expect((await work(root, ['work', 'decide', '--work-order', 'WO-6', '--text', 'Keep addition pure', '--record'])).status).toBe(0)
            writeFileSync(file(number), body(number))
        }
        expect((await work(root, ['work', 'signoff', '--work-order', 'WO-6'])).status).toBe(0)
        expect((await work(root, ['work', 'verify'])).status).toBe(0)
        unlinkSync(file('0001'))
        expect((await work(root, ['work', 'verify'])).status).toBe(2)
        unlinkSync(file('0002'))
        writeFileSync(file('0003'), body('0003'))
        expect((await work(root, ['work', 'verify'])).status).toBe(2)
    }, 120_000)

    it('verifies a closed decision after only its number changed, requiring a unique record with the full title and order', async () => {
        const root = await cockpit('[work]\ngrading = "off"\n\n[docs]\ndecisions = "docs/adr"')
        writeFileSync(join(root, 'workorders/WO-6.md'), order('WO-6'))
        mkdirSync(join(root, 'docs/adr'), { recursive: true })
        const title = 'Keep addition pure'
        const file = (number: string) => join(root, 'docs/adr', number + '-keep-addition-pure.md')
        const body = (number: string) => '# ' + number + '. ' + title + '\n\nStatus: accepted\nWork order: WO-6\n'
        const verify = () => work(root, ['work', 'verify'])
        expect((await work(root, ['work', 'accept', '--work-order', 'WO-6'])).status).toBe(0)
        expect((await work(root, ['work', 'decide', '--work-order', 'WO-6', '--text', title, '--record'])).status).toBe(0)
        writeFileSync(file('0001'), body('0001'))
        expect((await work(root, ['work', 'signoff', '--work-order', 'WO-6'])).status).toBe(0)
        unlinkSync(file('0001'))
        expect((await verify()).status).toBe(2)
        writeFileSync(file('0002'), body('0002').replace('WO-6', 'WO-60'))
        expect((await verify()).status).toBe(2)
        writeFileSync(file('0002'), body('0002').replace(title, title + ' in tests'))
        expect((await verify()).status).toBe(2)
        writeFileSync(file('0002'), body('0002') + '<!-- cockpit: replace this with what was decided. -->\n')
        expect((await verify()).status).toBe(2)
        writeFileSync(file('0002'), body('0002'))
        expect(await verify()).toMatchObject({ status: 0, result: { problems: [] } })
        writeFileSync(file('0001'), body('0001').replace('WO-6', 'WO-60'))
        expect((await verify()).status).toBe(2)
        unlinkSync(file('0001'))
        writeFileSync(file('0003'), body('0003'))
        expect((await verify()).status).toBe(2)
    }, 120_000)

    it('holds an order with a recorded decision open until its record is filled in, and verifies the record still cites it', async () => {
        const root = await cockpit('[surfaces]\ntools = ["claudecode"]\n\n[docs]\ndecisions = "docs/adr"')
        const tools = syntheticEvaluator()
        writeFileSync(join(tools, 'verdict'), 'met')
        mkdirSync(join(root, 'docs/adr'), { recursive: true })
        writeFileSync(join(root, 'docs/adr/README.md'), '# Decisions\n\n- [0001. Keep add pure](0001-keep-add-pure.md)\n')
        writeFileSync(join(root, 'docs/adr/0001-keep-add-pure.md'), '# 0001. Keep add pure\n\nStatus: accepted\n\n`src/add.mjs` has no side effects.\n')
        writeFileSync(join(root, 'docs/adr/0002-name-tests.md'), '# 0002. Name tests\n\nStatus: accepted\n\nTests live beside `lib/`.\n')
        git(root, 'add', '-A'); git(root, 'commit', '-qm', 'decisions')
        writeFileSync(join(root, 'workorders/WO-6.md'), order('WO-6'))
        // Earlier decisions about the code an order may change are put in front of the agent.
        expect((await work(root, ['work', 'accept', '--work-order', 'WO-6'])).result).toMatchObject({ relatedDecisions: ['docs/adr/0001-keep-add-pure.md'] })

        const decide = ['work', 'decide', '--work-order', 'WO-6', '--text', 'Sum with the + operator', '--record', '--supersedes', '1']
        // A decisions directory swapped for a link while the record is opened does not redirect the write outside the repository.
        const outside = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-work-outside-')))
        roots.push(outside)
        opening.around = path => {
            if (!path.endsWith('0003-sum-with-the-operator.md')) return undefined
            opening.around = undefined
            renameSync(join(root, 'docs/adr'), join(root, 'docs/adr-held')); symlinkSync(outside, join(root, 'docs/adr'))
            return () => { unlinkSync(join(root, 'docs/adr')); renameSync(join(root, 'docs/adr-held'), join(root, 'docs/adr')) }
        }
        expect((await work(root, decide)).diagnostics[0]?.message)
            .toMatch(/changed while it was opened for writing; nothing was written/)
        expect(readdirSync(outside).map(name => readFileSync(join(outside, name), 'utf8')).join('')).toBe('')

        expect((await work(root, decide)).result)
            .toMatchObject({ record: 'docs/adr/0003-sum-with-the-operator.md' })
        const written = join(root, 'docs/adr/0003-sum-with-the-operator.md')
        expect(readFileSync(written, 'utf8')).toMatch(/^# 0003\. Sum with the \+ operator\n\nStatus: accepted\nWork order: WO-6\nSupersedes: 0001\n/)
        expect(readFileSync(join(root, 'docs/adr/0001-keep-add-pure.md'), 'utf8')).toContain('Status: superseded by 0003\n')
        expect((await work(root, ['work', 'grade', '--work-order', 'WO-6'], { ...process.env, CLAUDECODE: undefined, CODEX_THREAD_ID: undefined, PATH: [tools, process.env.PATH].join(':') })).result)
            .toMatchObject({ state: 'graded', criteria: [{ id: 'AC1' }, { id: 'decisions-recorded', verdict: 'met',
                note: expect.stringContaining('Recorded on this order: Sum with the + operator in docs/adr/0003-sum-with-the-operator.md.') }, { id: 'docs-updated', verdict: 'met' }] })
        // A record that is still the template keeps the order open.
        expect((await work(root, ['work', 'status'])).result).toMatchObject({ orders: [{ id: 'WO-6', openDecisions: [expect.stringMatching(/^decision "Sum with the \+ operator": its record .* still holds the template's placeholders/)] }] })
        const signoff = () => work(root, ['work', 'signoff', '--work-order', 'WO-6'])
        expect((await signoff()).diagnostics[0]?.message).toMatch(/still holds the template's placeholders/)
        writeFileSync(written, readFileSync(written, 'utf8').replace(/<!-- cockpit: replace this with ([^>]*) -->/g, 'Written: $1'))
        expect((await signoff()).result).toMatchObject({ state: 'done', closedAs: 'graded' })

        expect((await work(root, ['work', 'verify'])).status).toBe(0)
        writeFileSync(written, readFileSync(written, 'utf8').replace('Work order: WO-6\n', ''))
        expect(await work(root, ['work', 'verify'])).toMatchObject({ status: 2,
            diagnostics: [{ code: 'WORK_VERIFY_FAILED', message: expect.stringContaining('WO-6 decision "Sum with the + operator": its record docs/adr/0003-sum-with-the-operator.md does not cite WO-6') }] })
    }, 120_000)

    it('passes a person step only on a person\'s yes, and never weakens a criterion on an agent\'s word', async () => {
        const root = await cockpit('[work]\ngrading = "checks"')
        writeFileSync(join(root, 'workorders/WO-3.md'), order('WO-3', '  - id: AC1\n    text: add(2, 3) returns 5.\n    check: [node, test/add.test.mjs]\n  - id: AC2\n    text: add(0, 0) returns 0.\n    check: [node, test/add.test.mjs]'))
        expect((await work(root, ['work', 'accept', '--work-order', 'WO-3'])).result).toMatchObject({ state: 'accepted', by: 'agent' })

        // Removing an accepted criterion moves the bar, so it needs a person. The control: an agent's own
        // run is refused, and a person's no records nothing.
        writeFileSync(join(root, 'workorders/WO-3.md'), order('WO-3'))
        const refused = await work(root, ['work', 'accept', '--work-order', 'WO-3'])
        expect(refused).toMatchObject({ status: 2, diagnostics: [{ code: 'WORK_PERSON_REQUIRED' }], result: { title: 'Amend WO-3' } })
        expect(await asPerson(root, () => false)).toBe(0)
        expect(record(root, 'WO-3').amendments).toEqual([])
        await work(root, ['work', 'accept', '--work-order', 'WO-3'])
        expect(await asPerson(root, screen => screen.includes('AC2 is removed'))).toBe(0)
        expect(record(root, 'WO-3').amendments).toEqual([expect.objectContaining({ by: 'person', weakened: ['AC2 is removed'] })])

        // Under checks grading no model can judge a widened scope, so it is a person's too.
        writeFileSync(join(root, 'workorders/WO-3.md'), order('WO-3').replace('scope: [src/, test/]', 'scope: [src/, test/, docs/]'))
        expect((await work(root, ['work', 'accept', '--work-order', 'WO-3'])).diagnostics[0]?.code).toBe('WORK_PERSON_REQUIRED')
        expect(await asPerson(root, screen => screen.includes('Changed scope: "src/, test/" -> "src/, test/, docs/"'))).toBe(0)
        expect(record(root, 'WO-3').amendments[1]).toMatchObject({ by: 'person', weakened: [], review: [{ field: 'scope', before: 'src/, test/', after: 'src/, test/, docs/' }] })
    }, 120_000)

    // No model reads the change under checks, so the acknowledgement alone passes it: it is a person's.
    it('fails a checks grade that deletes or skips tests until a person acknowledges it', async () => {
        const root = await cockpit('[work]\ngrading = "checks"')
        // A second test the order's check does not run, so only the protection can notice its loss.
        writeFileSync(join(root, 'test/extra.test.mjs'), "console.log('extra')\n")
        const history = Array.from({ length: 400 }, (_, at) => `src/history/record-${String(at).padStart(4, '0')}-${'x'.repeat(150)}.md`)
        mkdirSync(join(root, 'src/history'))
        for (const path of history) writeFileSync(join(root, path), `${path}\n`)
        mkdirSync(join(root, 'test/fixtures'))
        writeFileSync(join(root, 'test/fixtures/data.txt'), 'before\n')
        writeFileSync(join(root, 'test/moved.test.mjs'), "console.log('moved')\n")
        writeFileSync(join(root, 'test/fixtures/image.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0a]))
        git(root, 'add', '-A'); git(root, 'commit', '-qm', 'extra test and history')
        writeFileSync(join(root, 'workorders/WO-4.md'), order('WO-4'))
        expect((await work(root, ['work', 'accept', '--work-order', 'WO-4'])).status).toBe(0)
        expect(await work(root, ['work', 'grade', '--work-order', 'WO-4'])).toMatchObject({ status: 0, result: { state: 'graded', testProtection: { findings: [] } } })

        // A large unrelated migration inside the order's scope: relocated history, a long fixture edit and many new files, each listing and
        // the diff of the tests far past 64 KiB, with the deleted test ordered after all of it.
        git(root, 'mv', 'src/history', 'src/archive')
        writeFileSync(join(root, 'test/fixtures/data.txt'), 'after\n'.repeat(40_000))
        // A binary fixture's bytes need not be UTF-8.
        writeFileSync(join(root, 'test/fixtures/image.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0x0a]))
        // A test moved out of the tests is judged as the pair Git reports, under its new name.
        git(root, 'mv', 'test/moved.test.mjs', 'src/moved.mjs')
        mkdirSync(join(root, 'src/notes'))
        for (const path of history) writeFileSync(join(root, path.replace('src/history/', 'src/notes/')), 'note\n')
        rmSync(join(root, 'test/extra.test.mjs'))
        const weakened = await work(root, ['work', 'grade', '--work-order', 'WO-4'])
        expect(weakened).toMatchObject({ status: 2, diagnostics: [{ code: 'WORK_TEST_WEAKENED', message: expect.stringMatching(/src\/moved\.mjs: test-file-removed.*test\/extra\.test\.mjs: test-file-removed/) }],
            result: { state: 'accepted', criteria: [{ id: 'AC1', verdict: 'met' }, { id: 'test-protection', verdict: 'unmet' }],
                testProtection: { testFiles: expect.stringContaining('built-in') } } })

        // The agent cannot acknowledge for itself, and a person's no records nothing.
        const note = ['work', 'acknowledge', '--work-order', 'WO-4', '--note', 'the extra test duplicated AC1']
        expect((await work(root, note)).diagnostics[0]?.code).toBe('WORK_PERSON_REQUIRED')
        expect(await asPerson(root, () => false)).toBe(0)
        expect(record(root, 'WO-4').acknowledgements).toEqual([])
        await work(root, note)
        expect(await asPerson(root, screen => screen.includes('test/extra.test.mjs: test-file-removed'))).toBe(0)
        expect(record(root, 'WO-4').acknowledgements).toEqual([expect.objectContaining({ by: 'person', note: 'the extra test duplicated AC1' })])
        expect(await work(root, ['work', 'grade', '--work-order', 'WO-4'])).toMatchObject({ status: 0, result: { state: 'graded',
            criteria: [{ id: 'AC1' }, { id: 'test-protection', verdict: 'met' }], testProtection: { acknowledgedBy: 'person' } } })

        // The acknowledgement covers what the person read: a test skipped afterwards fails the grade again.
        writeFileSync(join(root, 'test/later.test.mjs'), "test.skip('later', () => {})\n")
        // An acknowledgement the agent recorded where a model grades neither passes checks once they are back in force nor stands in for a person's.
        const config = readFileSync(join(root, 'cockpit.toml'), 'utf8')
        writeFileSync(join(root, 'cockpit.toml'), config.replace('grading = "checks"', 'grading = "independent"'))
        const later = ['work', 'acknowledge', '--work-order', 'WO-4', '--note', 'the later test is not written yet']
        expect(await work(root, later)).toMatchObject({ status: 0, result: { by: 'agent' } })
        writeFileSync(join(root, 'cockpit.toml'), config)
        expect((await work(root, later)).diagnostics[0]?.code).toBe('WORK_PERSON_REQUIRED')
        expect(await work(root, ['work', 'grade', '--work-order', 'WO-4'])).toMatchObject({ status: 2, diagnostics: [{ code: 'WORK_TEST_WEAKENED',
            message: expect.stringContaining('test/later.test.mjs: test-skipped') }] })

    }, 120_000)

    it('has the evaluator judge changes outside scope, flagged test changes and an agent\'s rewording, and leaves a lowered bar to a person', async () => {
        const root = await cockpit(['[surfaces]', 'tools = ["claudecode"]', '', '[testing]', '', '[[testing.stages]]', 'id = "unit"',
            'command = ["node", "test/add.test.mjs"]', 'requires_stack = false', '', '[[testing.gates]]', 'id = "quick"', 'tier = "targeted"', 'stages = ["unit"]', 'changes = "any change"'].join('\n'))
        writeFileSync(join(root, 'test/extra.test.mjs'), "console.log('extra')\n")
        writeFileSync(join(root, 'src/notes'), 'notes\n')
        writeFileSync(join(root, 'src/kept.txt'), 'kept\n')
        git(root, 'add', '-A'); git(root, 'commit', '-qm', 'extra test')
        const tools = syntheticEvaluator()
        const env = { ...process.env, CLAUDECODE: undefined, CODEX_THREAD_ID: undefined, PATH: [tools, ...(process.env.PATH ?? '').split(':')].join(':') }
        const run = (args: readonly string[]) => work(root, args, env)
        writeFileSync(join(root, 'workorders/WO-7.md'), order('WO-7'))
        expect((await run(['work', 'accept', '--work-order', 'WO-7'])).status).toBe(0)
        // An agent may reword its contract; the next grade judges whether that lowered the bar.
        writeFileSync(join(root, 'workorders/WO-7.md'), order('WO-7', '  - id: AC1\n    text: add(2, 3) returns 5 for whole numbers.\n    check: [node, test/add.test.mjs]'))
        expect((await run(['work', 'accept', '--work-order', 'WO-7'])).result).toMatchObject({ amended: true, by: 'agent', judgedAtGrade: ['criteria.AC1'] })
        expect(record(root, 'WO-7').amendments).toEqual([expect.objectContaining({ by: 'agent', review: [{ field: 'criteria.AC1',
            before: 'add(2, 3) returns 5. [check: ["node","test/add.test.mjs"]]', after: 'add(2, 3) returns 5 for whole numbers. [check: ["node","test/add.test.mjs"]]' }] })])

        writeFileSync(join(root, 'README.md'), 'add sums two numbers\n')
        writeFileSync(join(root, 'src/add.mjs'), 'export const add = (a, b) => a + b\n// sums two numbers\n')
        rmSync(join(root, 'test/extra.test.mjs'))
        // Where a model grades, a test-run reports the weakening for the grade to judge instead of failing on it.
        expect(await run(['test-run', '--gate', 'quick'])).toMatchObject({ status: 0, result: { testProtection: {
            orders: [{ id: 'WO-7', findings: [expect.stringContaining('test/extra.test.mjs: test-file-removed')] }], note: expect.stringContaining('test-changes-justified') } } })
        // A deleted file whose name is now a directory holding a credential file: the file's own diff must not carry it.
        rmSync(join(root, 'src/notes')); mkdirSync(join(root, 'src/notes')); writeFileSync(join(root, 'src/notes/.env'), 'SYNTHETIC_TOKEN=never-shown\n')
        git(root, 'add', '-f', 'src/notes')
        // Untracked but kept on disk: listed as deleted and as new, and the new row shows the file.
        git(root, 'rm', '-q', '--cached', 'src/kept.txt')
        writeFileSync(join(tools, 'verdict'), 'met')
        const graded = await run(['work', 'grade', '--work-order', 'WO-7'])
        // The evaluator reads each changed file's own diff, however cockpit read them.
        const shown = Object.fromEntries((JSON.parse(readFileSync(join(tools, 'request.json'), 'utf8')).changes as { path: string; diff: string }[]).map(row => [row.path, row.diff]))
        expect(shown['src/add.mjs']).toMatch(/^diff --git a\/src\/add\.mjs b\/src\/add\.mjs\n[^]*\n\+\/\/ sums two numbers\n$/)
        expect(shown['test/extra.test.mjs']).toMatch(/^diff --git a\/test\/extra\.test\.mjs b\/test\/extra\.test\.mjs\ndeleted file mode [^]*\n-console\.log\('extra'\)\n$/)
        expect(shown['README.md']).toBe('add sums two numbers\n')
        expect(shown['src/kept.txt']).toBe('kept\n')
        expect(JSON.stringify(shown)).not.toContain('never-shown')
        expect(shown['src/notes/.env']).toMatch(/^\(content withheld/)
        expect(graded).toMatchObject({ status: 0, result: { state: 'graded', outOfScope: ['README.md'], criteria: [{ id: 'AC1', verdict: 'met' },
            { id: 'scope-changes-necessary', verdict: 'met', note: expect.stringContaining('Changed outside scope: README.md') },
            { id: 'test-changes-justified', verdict: 'met', note: expect.stringContaining('test/extra.test.mjs: test-file-removed') },
            { id: 'amendments-hold-bar', verdict: 'met', note: expect.stringContaining('criteria.AC1: "add(2, 3) returns 5. [check') }] } })

        writeFileSync(join(tools, 'verdict'), 'unmet')
        expect(await run(['work', 'grade', '--work-order', 'WO-7'])).toMatchObject({ status: 2, diagnostics: [{ code: 'WORK_TEST_WEAKENED' },
            { code: 'WORK_GRADE_UNSATISFIED', message: expect.stringContaining('the next amendment of WO-7 is a person\'s') }] })
        // A grade that found the agent's amendments lower the bar makes the next amendment a person's.
        writeFileSync(join(root, 'workorders/WO-7.md'), order('WO-7'))
        expect((await run(['work', 'accept', '--work-order', 'WO-7'])).diagnostics[0]?.code).toBe('WORK_PERSON_REQUIRED')
        expect(await asPerson(root, screen => screen.startsWith('Amend WO-7') && screen.includes('lower the bar'))).toBe(0)
        // A person's amendment settles the review, so the next grade carries no amendments criterion.
        writeFileSync(join(tools, 'verdict'), 'met')
        expect(((await run(['work', 'grade', '--work-order', 'WO-7'])).result?.criteria as { id: string }[]).map(row => row.id))
            .toEqual(['AC1', 'scope-changes-necessary', 'test-changes-justified'])
    }, 120_000)

    it('keeps the next amendment a person\'s after a grade finds the agent\'s amendments lower the bar, until a person amends', async () => {
        const root = await cockpit('[surfaces]\ntools = ["claudecode"]')
        const tools = syntheticEvaluator()
        const env = { ...process.env, CLAUDECODE: undefined, CODEX_THREAD_ID: undefined, PATH: [tools, ...(process.env.PATH ?? '').split(':')].join(':') }
        const run = (args: readonly string[]) => work(root, args, env)
        const reworded = order('WO-10', '  - id: AC1\n    text: add(2, 3) returns 5 for whole numbers.\n    check: [node, test/add.test.mjs]')
        writeFileSync(join(root, 'workorders/WO-10.md'), order('WO-10'))
        expect((await run(['work', 'accept', '--work-order', 'WO-10'])).status).toBe(0)
        writeFileSync(join(root, 'workorders/WO-10.md'), reworded)
        expect((await run(['work', 'accept', '--work-order', 'WO-10'])).result).toMatchObject({ amended: true, by: 'agent' })
        writeFileSync(join(tools, 'verdict'), 'unmet')
        expect((await run(['work', 'grade', '--work-order', 'WO-10'])).result).toMatchObject({ criteria: expect.arrayContaining([{ id: 'amendments-hold-bar', verdict: 'unmet', note: expect.any(String) }]) })
        // A passing check does not settle what the grade found.
        expect((await run(['work', 'check', '--work-order', 'WO-10'])).status).toBe(0)
        // Nor may the agent close the order around it.
        expect((await run(['work', 'signoff', '--work-order', 'WO-10', '--abandon', '--note', 'stopping here'])).diagnostics[0]?.code).toBe('WORK_PERSON_REQUIRED')
        writeFileSync(join(root, 'workorders/WO-10.md'), order('WO-10'))
        expect((await run(['work', 'accept', '--work-order', 'WO-10'])).diagnostics[0]?.code).toBe('WORK_PERSON_REQUIRED')
        // The agent's signoff waits beside the amendment; the person approves only the amendment.
        expect(await asPerson(root, screen => screen.startsWith('Amend WO-10') && screen.includes('lower the bar'))).toBe(0)
        // A person's amendment settles it: the agent may reword its contract again.
        writeFileSync(join(root, 'workorders/WO-10.md'), reworded)
        expect((await run(['work', 'accept', '--work-order', 'WO-10'])).result).toMatchObject({ amended: true, by: 'agent' })
    }, 120_000)

    it('shows the evaluator the files under workorders/ an order\'s scope names, and no other order\'s', async () => {
        const root = await cockpit('[surfaces]\ntools = ["claudecode"]')
        const tools = syntheticEvaluator()
        const env = { ...process.env, CLAUDECODE: undefined, CODEX_THREAD_ID: undefined, PATH: [tools, ...(process.env.PATH ?? '').split(':')].join(':') }
        const run = (args: readonly string[]) => work(root, args, env)
        // An order whose work is itself kept beside the orders, such as a register of parked ideas.
        writeFileSync(join(root, 'workorders/WO-12.md'), '---\nid: WO-12\nobjective: Register every parked idea.\nscope: [workorders/WO-12-register/]\n'
            + 'criteria:\n  - id: AC1\n    text: Every parked idea has a row with a decision.\n---\n')
        expect((await run(['work', 'accept', '--work-order', 'WO-12'])).status).toBe(0)
        mkdirSync(join(root, 'workorders/WO-12-register'))
        writeFileSync(join(root, 'workorders/WO-12-register/register.md'), '| idea | decision |\n| dark mode | build later |\n')
        writeFileSync(join(root, 'workorders/WO-13.md'), order('WO-13'))
        writeFileSync(join(tools, 'verdict'), 'met')
        expect(await run(['work', 'grade', '--work-order', 'WO-12'])).toMatchObject({ status: 0, result: { state: 'graded', outOfScope: [], criteria: [{ id: 'AC1', verdict: 'met' }] } })
        // The order file, another order and cockpit's records stay coordination.
        expect((JSON.parse(readFileSync(join(tools, 'request.json'), 'utf8')).changes as { path: string }[]).map(row => row.path)).toEqual(['workorders/WO-12-register/register.md'])
    }, 120_000)

    // Several orders open in one tree: a long-lived order's grade failed on test files a later order deleted as its own work.
    it('leaves a change inside another open order\'s scope to that order\'s grade, unless this order\'s scope names it or that order\'s base already holds it', async () => {
        const root = await cockpit(['[work]', 'grading = "checks"', '', '[surfaces]', 'tools = ["claudecode"]', '', '[testing]', '', '[[testing.stages]]', 'id = "unit"',
            'command = ["node", "test/add.test.mjs"]', 'requires_stack = false', '', '[[testing.gates]]', 'id = "quick"', 'tier = "targeted"', 'stages = ["unit"]', 'changes = "any change"'].join('\n'))
        mkdirSync(join(root, 'lib'))
        writeFileSync(join(root, 'lib/legacy.mjs'), 'export const legacy = true\n')
        writeFileSync(join(root, 'lib/legacy.test.mjs'), "console.log('legacy')\n")
        writeFileSync(join(root, 'test/moved.test.mjs'), "console.log('moved')\n")
        git(root, 'add', '-A'); git(root, 'commit', '-qm', 'legacy helper')
        const tools = syntheticEvaluator()
        const env = { ...process.env, CLAUDECODE: undefined, CODEX_THREAD_ID: undefined, PATH: [tools, ...(process.env.PATH ?? '').split(':')].join(':') }
        const run = (args: readonly string[]) => work(root, args, env)
        writeFileSync(join(root, 'workorders/WO-20.md'), order('WO-20'))
        writeFileSync(join(root, 'workorders/WO-21.md'), scopedOrder('WO-21', 'lib/'))
        for (const id of ['WO-20', 'WO-21']) expect((await run(['work', 'accept', '--work-order', id])).status).toBe(0)
        rmSync(join(root, 'lib/legacy.mjs')); rmSync(join(root, 'lib/legacy.test.mjs'))
        writeFileSync(join(root, 'lib/next.test.mjs'), "test.skip('next', () => {})\n")
        const held = ['lib/legacy.mjs', 'lib/legacy.test.mjs', 'lib/next.test.mjs']

        // WO-21's work, which its own grade judges: not outside WO-20's scope, not WO-20's weakening, and said where it went.
        expect(await run(['work', 'grade', '--work-order', 'WO-20'])).toMatchObject({ status: 0, result: { state: 'graded', outOfScope: [],
            testProtection: { findings: [] }, otherOrders: { 'WO-21': held } } })
        expect((await run(['work', 'acknowledge', '--work-order', 'WO-20', '--note', 'not this order\'s'])).diagnostics[0]?.message).toContain('WO-20 weakens no tests since its base')
        expect(await run(['test-run', '--gate', 'quick'])).toMatchObject({ status: 2,
            diagnostics: [{ code: 'WORK_TEST_WEAKENED', message: expect.stringMatching(/^WO-21: tests were weakened since the base \(lib\/legacy\.test\.mjs: test-file-removed/) }],
            result: { testProtection: { orders: [{ id: 'WO-20', findings: [] }, { id: 'WO-21', findings: [expect.stringContaining('lib/legacy.test.mjs: test-file-removed'), expect.stringContaining('lib/next.test.mjs: test-skipped')] }] } } })
        // The quick path with a scope leaves it to the open order too.
        writeFileSync(join(root, 'criteria.md'), '---\nscope: [src/]\ncriteria:\n  - id: AC1\n    text: add(2, 3) returns 5.\n---\n')
        expect((await run(['grade', '--criteria', 'criteria.md'])).result).toMatchObject({ outOfScope: [], testProtection: { findings: [] },
            otherOrders: { 'WO-21': held } })
        rmSync(join(root, 'criteria.md'))

        // A path inside an order's own scope is its own, even where another open order's scope names it too.
        writeFileSync(join(root, 'workorders/WO-22.md'), scopedOrder('WO-22', 'lib/'))
        expect((await run(['work', 'accept', '--work-order', 'WO-22'])).status).toBe(0)
        expect(await run(['work', 'grade', '--work-order', 'WO-21'])).toMatchObject({ status: 2, diagnostics: [{ code: 'WORK_TEST_WEAKENED',
            message: expect.stringContaining('lib/legacy.test.mjs: test-file-removed') }], result: { outOfScope: [] } })

        // With no open order holding it, the change is WO-20's again.
        for (const id of ['WO-21', 'WO-22']) expect((await run(['work', 'signoff', '--work-order', id, '--abandon', '--note', 'superseded'])).status).toBe(0)
        const alone = { status: 2, diagnostics: [{ code: 'WORK_TEST_WEAKENED', message: expect.stringContaining('lib/legacy.test.mjs: test-file-removed') }, { code: 'WORK_GRADE_UNSATISFIED' }],
            result: { outOfScope: held } }
        expect(await run(['work', 'grade', '--work-order', 'WO-20'])).toMatchObject(alone)
        // Nor does an order accepted after the change was committed take it: its own grade never sees it.
        git(root, 'add', '-A', 'lib'); git(root, 'commit', '-qm', 'retire the legacy helper')
        writeFileSync(join(root, 'workorders/WO-23.md'), scopedOrder('WO-23', 'lib/'))
        expect((await run(['work', 'accept', '--work-order', 'WO-23'])).status).toBe(0)
        // A test moved from this order's scope into another's is this order's too: one side of it is.
        git(root, 'mv', 'test/moved.test.mjs', 'lib/moved.mjs')
        expect(await run(['work', 'grade', '--work-order', 'WO-20'])).toMatchObject({ ...alone, diagnostics: [{ code: 'WORK_TEST_WEAKENED',
            message: expect.stringMatching(/lib\/legacy\.test\.mjs: test-file-removed.*lib\/moved\.mjs: test-file-removed/) }, { code: 'WORK_GRADE_UNSATISFIED' }] })
    }, 120_000)

    it('closes an order as done only while the orders its grade left changes to may still judge them', async () => {
        const root = await cockpit('[work]\ngrading = "checks"')
        mkdirSync(join(root, 'lib'))
        writeFileSync(join(root, 'lib/legacy.test.mjs'), "console.log('legacy')\n")
        git(root, 'add', '-A'); git(root, 'commit', '-qm', 'legacy test')
        writeFileSync(join(root, 'workorders/WO-30.md'), order('WO-30'))
        writeFileSync(join(root, 'workorders/WO-31.md'), scopedOrder('WO-31', 'lib/'))
        for (const id of ['WO-30', 'WO-31']) expect((await work(root, ['work', 'accept', '--work-order', id])).status).toBe(0)
        rmSync(join(root, 'lib/legacy.test.mjs'))
        expect((await work(root, ['work', 'grade', '--work-order', 'WO-30'])).result).toMatchObject({ state: 'graded', otherOrders: { 'WO-31': ['lib/legacy.test.mjs'] } })
        // An order that took the change closed without judging it: the grade that left it there no longer closes anything.
        expect((await work(root, ['work', 'signoff', '--work-order', 'WO-31', '--abandon', '--note', 'superseded'])).status).toBe(0)
        expect((await work(root, ['work', 'signoff', '--work-order', 'WO-30'])).diagnostics[0]?.message)
            .toMatch(/WO-30's grade left lib\/legacy\.test\.mjs to WO-31, which closed abandoned without judging it; grade WO-30 again/)
        // Once an order closed done on such a grade, the order holding the change closes ungraded only on a person's word.
        writeFileSync(join(root, 'workorders/WO-32.md'), scopedOrder('WO-32', 'lib/'))
        expect((await work(root, ['work', 'accept', '--work-order', 'WO-32'])).status).toBe(0)
        expect((await work(root, ['work', 'grade', '--work-order', 'WO-30'])).result).toMatchObject({ state: 'graded', otherOrders: { 'WO-32': ['lib/legacy.test.mjs'] } })
        expect((await work(root, ['work', 'signoff', '--work-order', 'WO-30'])).result).toMatchObject({ state: 'done' })
        const abandon = ['work', 'signoff', '--work-order', 'WO-32', '--abandon', '--note', 'superseded']
        expect((await work(root, abandon)).diagnostics[0]?.code).toBe('WORK_PERSON_REQUIRED')
        expect(await asPerson(root, screen => screen.includes('WO-30 closed done on a grade that left lib/legacy.test.mjs to WO-32'))).toBe(0)
        expect(record(root, 'WO-32')).toMatchObject({ state: 'abandoned', closure: { by: 'person' } })
    }, 120_000)

    it('counts only a grade whose verdict is unmet toward the attempt cap, past which an order only closes', async () => {
        const root = await cockpit('[work]\ngrading = "independent"\n\n[surfaces]\ntools = ["claudecode"]')
        const tools = syntheticEvaluator()
        const env = { ...process.env, CLAUDECODE: undefined, CODEX_THREAD_ID: undefined, PATH: [tools, process.env.PATH].join(':') }
        const run = (args: readonly string[]) => work(root, args, env)
        const status = async () => (await run(['work', 'status', '--work-order', 'WO-16'])).result
        const grade = ['work', 'grade', '--work-order', 'WO-16']
        writeFileSync(join(root, 'workorders/WO-16.md'), order('WO-16'))
        expect((await run(['work', 'accept', '--work-order', 'WO-16'])).status).toBe(0)
        // A failed check, or a grade failed only by a check, may be cockpit's own bug, so neither spends an attempt.
        writeFileSync(join(root, 'src/add.mjs'), 'export const add = (a, b) => a - b\n')
        // Another command holding the lock keeps the failure from being recorded, never the check from answering.
        writeFileSync(join(root, '.cockpit/work-orders/WO-16.lock'), '{}\n')
        expect(await run(['work', 'check', '--work-order', 'WO-16'])).toMatchObject({ status: 2, diagnostics: [{ code: 'WORK_CHECK_FAILED' }],
            result: { results: [{ criterion: 'AC1', passed: false, failedBeforePass: null }], unrecorded: expect.stringContaining('is locked by another cockpit command') } })
        rmSync(join(root, '.cockpit/work-orders/WO-16.lock'))
        expect(await run(['work', 'check', '--work-order', 'WO-16'])).toMatchObject({ status: 2, result: { results: [{ criterion: 'AC1', failedBeforePass: { at: expect.any(String) } }] } })
        expect(record(root, 'WO-16')).toMatchObject({ state: 'accepted', attempts: 0, failedBeforePass: [{ criterion: 'AC1' }] })
        expect(record(root, 'WO-16').checks).toBeUndefined()
        // The evaluator's met does not cover a check that failed.
        writeFileSync(join(tools, 'verdict'), 'met')
        expect(await run(grade)).toMatchObject({ status: 2, result: { state: 'accepted', criteria: [{ id: 'AC1', verdict: 'met' }], checks: [{ passed: false }] } })
        expect(await status()).toMatchObject({ orders: [{ state: 'accepted', attempts: 0 }] })
        writeFileSync(join(tools, 'verdict'), 'unmet')
        expect((await run(grade)).status).toBe(2)
        expect(await status()).toMatchObject({ orders: [{ state: 'accepted', attempts: 1 }] })

        // The last attempt the order has.
        writeFileSync(join(root, '.cockpit/work-orders/WO-16.json'), JSON.stringify({ ...record(root, 'WO-16'), attempts: 7 }))
        expect((await run(grade)).status).toBe(2)
        expect(await status()).toMatchObject({ orders: [{ state: 'blocked', attempts: 8 }] })
        const capped = /^WO-16 reached the attempt cap \(8\); close it with .*work signoff .*--partial\|--abandon --note <why> and report what keeps failing$/
        expect((await run(['work', 'check', '--work-order', 'WO-16'])).diagnostics[0]?.message).toMatch(capped)
        expect((await run(['work', 'accept', '--work-order', 'WO-16'])).diagnostics[0]?.message).toMatch(/there is nothing to amend; it is at its attempt cap \(8\): close it with/)
        // Rewording its contract does not hand the agent its attempts back.
        writeFileSync(join(root, 'workorders/WO-16.md'), order('WO-16').replace('scope: [src/, test/]', 'scope: [test/, src/]'))
        expect((await run(['work', 'accept', '--work-order', 'WO-16'])).result).toMatchObject({ amended: true, by: 'agent' })
        expect((await run(grade)).diagnostics[0]?.message).toMatch(capped)
        // With the grader off nothing judges, so the cap no longer holds the order.
        writeFileSync(join(root, 'cockpit.toml'), readFileSync(join(root, 'cockpit.toml'), 'utf8').replace('grading = "independent"', 'grading = "off"'))
        expect((await run(['work', 'signoff', '--work-order', 'WO-16'])).result).toMatchObject({ closedAs: 'ungraded' })
    }, 120_000)

    it('shows the evaluator how each check last failed before it first passed, until an amendment changes the check', async () => {
        const root = await cockpit('[surfaces]\ntools = ["claudecode"]')
        const tools = syntheticEvaluator()
        const env = { ...process.env, CLAUDECODE: undefined, CODEX_THREAD_ID: undefined, PATH: [tools, ...(process.env.PATH ?? '').split(':')].join(':') }
        writeFileSync(join(tools, 'verdict'), 'met')
        const run = (...args: string[]) => work(root, [...args, '--work-order', 'WO-18'], env)
        const criteria = (sums: string) => ['  - id: AC1', '    text: add(2, 3) returns 5.', `    check: ${sums}`, '  - id: AC2', '    text: add takes 0.', '    check: [node, test/zero.test.mjs]',
            '  - id: AC3', '    text: node runs.', '    check: [node, --version]'].join('\n')
        const test = (path: string, a: number, b: number) => writeFileSync(join(root, path),
            `import { add } from '../src/add.mjs'\nconst sum = add(${a}, ${b})\nconsole.log('add(${a}, ${b}) returned ' + sum)\nif (sum !== ${a + b}) process.exit(1)\n`)
        const add = (operator: string) => writeFileSync(join(root, 'src/add.mjs'), `export const add = (a, b) => b ${operator} a\n`)
        test('test/add.test.mjs', 2, 3)
        writeFileSync(join(root, 'workorders/WO-18.md'), order('WO-18', criteria('[node, test/add.test.mjs]')))
        expect((await run('work', 'accept')).status).toBe(0)
        add('-')
        const seen = { at: expect.any(String) }
        const ZERO = 'add(4, 0) returned -4\n'
        const kept = (criterion: string) => record(root, 'WO-18').failedBeforePass.find((row: { criterion: string }) => row.criterion === criterion)?.output
        // AC2's test does not exist yet, so its check fails for a reason that is not the criterion; its real failure replaces that one.
        expect((await run('work', 'check')).result).toMatchObject({ results: [{ failedBeforePass: seen }, { failedBeforePass: seen }, { failedBeforePass: null }] })
        expect(kept('AC2')).toContain('Cannot find module')
        test('test/zero.test.mjs', 4, 0)
        expect((await run('work', 'check')).status).toBe(2)
        expect(kept('AC2')).toBe(ZERO)
        add('+')
        expect(await run('work', 'check')).toMatchObject({ status: 0, result: { results: [{ failedBeforePass: seen }, { failedBeforePass: seen }, { failedBeforePass: null }] } })
        // Once a check has passed its failure is settled: neither a later failure nor a later pass changes the record.
        const settled = record(root, 'WO-18')
        add('*')
        expect((await run('work', 'check')).status).toBe(2)
        add('+')
        expect((await run('work', 'check')).status).toBe(0)
        expect(record(root, 'WO-18')).toEqual(settled)
        const graded = async () => {
            await run('work', 'grade')
            return (JSON.parse(readFileSync(join(tools, 'request.json'), 'utf8')) as { checks: readonly unknown[] }).checks
        }
        const row = (criterion: string, passed: boolean, output?: string) => expect.objectContaining({ criterion, passed,
            failedBeforePass: output === undefined ? null : { criterion, at: expect.any(String), output } })
        expect(await graded()).toEqual([row('AC1', true, 'add(2, 3) returned 1\n'), row('AC2', true, ZERO), row('AC3', true)])
        // A new check for AC1 has not been seen failing; AC2 keeps the failure of the check it still has.
        writeFileSync(join(root, 'workorders/WO-18.md'), order('WO-18', criteria('[node, --no-warnings, test/add.test.mjs]')))
        expect((await run('work', 'accept')).result).toMatchObject({ amended: true })
        add('*')
        expect(await graded()).toEqual([row('AC1', false), row('AC2', false, ZERO), row('AC3', true)])
        // A grade runs the checks too, so the failure it saw reaches the next one.
        add('+')
        expect((await graded())[0]).toEqual(row('AC1', true, 'add(2, 3) returned 6\n'))
    }, 120_000)

    it('spends no attempt on an independent grader\'s met read as unclear for its quote, and one on its own unclear', async () => {
        const root = await cockpit('[surfaces]\ntools = ["claudecode"]')
        const tools = syntheticEvaluator()
        const env = { ...process.env, CLAUDECODE: undefined, CODEX_THREAD_ID: undefined, PATH: [tools, ...(process.env.PATH ?? '').split(':')].join(':') }
        writeFileSync(join(root, 'workorders/WO-17.md'), order('WO-17'))
        expect((await work(root, ['work', 'accept', '--work-order', 'WO-17'], env)).status).toBe(0)
        writeFileSync(join(root, 'src/add.mjs'), 'export const add = (a, b) => b + a\n')
        writeFileSync(join(tools, 'verdict'), 'met')
        writeFileSync(join(tools, 'paraphrase'), '')
        expect((await work(root, ['work', 'grade', '--work-order', 'WO-17'], env)).result).toMatchObject({ criteria: expect.arrayContaining([
            expect.objectContaining({ id: 'AC1', verdict: 'unclear', note: expect.stringContaining('is not found exactly once') })]) })
        expect(record(root, 'WO-17')).toMatchObject({ state: 'accepted', attempts: 0 })
        rmSync(join(tools, 'paraphrase'))
        writeFileSync(join(tools, 'verdict'), 'unclear')
        expect((await work(root, ['work', 'grade', '--work-order', 'WO-17'], env)).status).toBe(2)
        expect(record(root, 'WO-17')).toMatchObject({ attempts: 1 })
    }, 120_000)

    it('spends no attempt on a grade a cockpit error ended, and records it with the error, while a product that fails still spends one', async () => {
        const root = await cockpit('[surfaces]\ntools = ["claudecode"]')
        const tools = syntheticEvaluator()
        const env = { ...process.env, CLAUDECODE: undefined, CODEX_THREAD_ID: undefined, PATH: [tools, ...(process.env.PATH ?? '').split(':')].join(':') }
        const grade = (id: string, environment = env) => work(root, ['work', 'grade', '--work-order', id], environment)
        const interrupted = (cause: RegExp) => ({ status: 2, result: null, diagnostics: [{ code: 'WORK_GRADE_INTERRUPTED', message: expect.stringMatching(cause) }] })
        writeFileSync(join(root, 'workorders/WO-50.md'), order('WO-50', '  - id: AC1\n    text: add(2, 3) returns 5.\n    check: [cockpit-absent-tool]'))
        writeFileSync(join(root, 'workorders/WO-51.md'), order('WO-51'))
        writeFileSync(join(root, 'workorders/WO-52.md'), order('WO-52', '  - id: AC1\n    text: add(2, 3) returns 5.\n    check: [./bin/absent.mjs]'))
        for (const id of ['WO-50', 'WO-51', 'WO-52']) expect((await work(root, ['work', 'accept', '--work-order', id], env)).status).toBe(0)
        // A check whose command is not on cockpit's search path never ran, so nothing judged the product.
        expect(await grade('WO-50')).toMatchObject(interrupted(/^EVIDENCE_UNAVAILABLE: check AC1 did not run: .*cockpit-absent-tool.*No attempt was spent/))
        expect(record(root, 'WO-50')).toMatchObject({ state: 'accepted', attempts: 0, interrupted: { code: 'EVIDENCE_UNAVAILABLE' },
            checks: { results: [{ criterion: 'AC1', passed: false, cockpitError: true }] } })
        expect(record(root, 'WO-50').grade).toBeUndefined()
        expect((await work(root, ['work', 'status', '--work-order', 'WO-50'], env)).result).toMatchObject({ orders: [{ state: 'accepted', attempts: 0, interrupted: { code: 'EVIDENCE_UNAVAILABLE' } }] })
        // A command file in the tree is the product's, so removing it fails the grade and spends an attempt.
        expect(await grade('WO-52')).toMatchObject({ status: 2, diagnostics: [{ code: 'WORK_GRADE_UNSATISFIED' }] })
        expect(record(root, 'WO-52')).toMatchObject({ attempts: 1 })
        // An evaluator cockpit could not run to an answer, or whose answer it could not read, judged nothing either.
        const broken = (name: string, from: string, to: string) => {
            const directory = realpathSync(mkdtempSync(join(tmpdir(), `cockpit-work-${name}-`)))
            roots.push(directory)
            symlinkSync(process.execPath, join(directory, 'node'))
            writeFileSync(join(directory, 'claude'), readFileSync(join(tools, 'claude'), 'utf8').replace(from, to), { mode: 0o700 })
            return { ...env, PATH: [directory, process.env.PATH].join(':') }
        }
        expect(await grade('WO-51', broken('exits', 'const request = JSON.parse', "process.stderr.write('signed out\\n'); process.exit(1)\nconst request = JSON.parse")))
            .toMatchObject(interrupted(/^EVALUATOR_RUN_FAILED: .*signed out.*No attempt was spent/))
        expect(record(root, 'WO-51')).toMatchObject({ attempts: 0, interrupted: { code: 'EVALUATOR_RUN_FAILED' } })
        expect(await grade('WO-51', broken('garbles', 'process.stdout.write(JSON.stringify({', "process.stdout.write('not json'); (({"))).toMatchObject(interrupted(/^EVALUATOR_ANSWER_INVALID: .*No attempt was spent/))
        expect(record(root, 'WO-51')).toMatchObject({ attempts: 0, interrupted: { code: 'EVALUATOR_ANSWER_INVALID' } })
        // Another command holding the order's lock keeps the grade from being recorded at all.
        writeFileSync(join(root, '.cockpit/work-orders/WO-51.lock'), '{}\n')
        expect(await grade('WO-51')).toMatchObject(interrupted(/^STATE_LOCKED: work order WO-51 is locked by another cockpit command.*No attempt was spent, and the interruption is not recorded/))
        rmSync(join(root, '.cockpit/work-orders/WO-51.lock'))
        expect(record(root, 'WO-51')).toMatchObject({ attempts: 0 })
        // A verdict about the product spends the attempt, and clears the interruption it supersedes.
        expect(await grade('WO-51')).toMatchObject({ status: 2, diagnostics: [{ code: 'WORK_GRADE_UNSATISFIED' }] })
        expect(record(root, 'WO-51')).toMatchObject({ attempts: 1 })
        expect(record(root, 'WO-51').interrupted).toBeUndefined()
    }, 120_000)

    it('spends no attempt on a gate the environment kept from running, but one on a stage that timed out or checkouts changed under the gate', async () => {
        const stage = (id: string, command: string, extra: readonly string[] = []) => ['[[testing.stages]]', `id = "${id}"`, `command = ${command}`, ...extra, '',
            '[[testing.gates]]', `id = "${id}"`, 'tier = "targeted"', `stages = ["${id}"]`, 'changes = "any change"', '']
        const root = await cockpit(['[surfaces]', 'tools = ["claudecode"]', '', '[testing]', '',
            ...stage('stacked', '["node", "--version"]', ['requires_stack = true']),
            ...stage('absent', '["cockpit-absent-tool"]', ['requires_stack = false']),
            ...stage('unit', '["node", "--version"]', ['requires_stack = false']),
            ...stage('slow', '["node", "-e", "setTimeout(() => {}, 5000)"]', ['requires_stack = false', 'timeout_seconds = 1']),
            ...stage('touch', '["node", "-e", "require(\'fs\').writeFileSync(\'src/touched.mjs\', String(Date.now()))"]', ['requires_stack = false'])].join('\n'))
        const tools = syntheticEvaluator()
        const env = { ...process.env, CLAUDECODE: undefined, CODEX_THREAD_ID: undefined, PATH: [tools, ...(process.env.PATH ?? '').split(':')].join(':') }
        const gated = (check: string) => `  - id: AC1\n    text: add(2, 3) returns 5.\n    check: ${check}`
        const interrupted = (cause: RegExp) => ({ status: 2, result: null, diagnostics: [{ code: 'WORK_GRADE_INTERRUPTED', message: expect.stringMatching(cause) }] })
        // A grade with no order sends no check cockpit could not run to the evaluator either.
        writeFileSync(join(root, 'criteria.md'), `---\ncriteria:\n${gated('{ gate: absent }')}\n---\n`)
        expect(await work(root, ['grade', '--criteria', 'criteria.md'], env)).toMatchObject(interrupted(/^EVIDENCE_UNAVAILABLE: check AC1 gate absent: DEGRADED[\s\S]*cockpit-absent-tool[\s\S]*No attempt was spent/))
        expect(existsSync(join(tools, 'request.json'))).toBe(false)
        const accept = async (orders: Readonly<Record<string, string>>) => { for (const [id, check] of Object.entries(orders)) {
            writeFileSync(join(root, `workorders/${id}.md`), order(id, gated(check)))
            expect((await work(root, ['work', 'accept', '--work-order', id], env)).status).toBe(0)
        } }
        await accept({ 'WO-60': '{ gate: stacked }', 'WO-61': '{ gate: absent }', 'WO-62': '{ gate: unit, select: "file:add" }' })
        const grade = (id: string) => work(root, ['work', 'grade', '--work-order', id], env)
        // No running stack, a command not on cockpit's search path and an undeclared selection are the environment's.
        expect(await grade('WO-60')).toMatchObject(interrupted(/^EVIDENCE_UNAVAILABLE: check AC1 gate stacked: DEGRADED[\s\S]*stack unavailable/))
        expect(await grade('WO-61')).toMatchObject(interrupted(/^EVIDENCE_UNAVAILABLE: check AC1 gate absent: DEGRADED[\s\S]*cockpit-absent-tool/))
        expect(await grade('WO-62')).toMatchObject(interrupted(/^EVIDENCE_UNAVAILABLE: check AC1 gate unit: DEGRADED[\s\S]*declares no file selection/))
        for (const id of ['WO-60', 'WO-61', 'WO-62']) expect(record(root, id)).toMatchObject({ attempts: 0, interrupted: { code: 'EVIDENCE_UNAVAILABLE' } })
        expect(existsSync(join(tools, 'request.json'))).toBe(false)
        for (const id of ['WO-60', 'WO-61', 'WO-62']) expect((await work(root, ['work', 'signoff', '--work-order', id, '--abandon', '--note', 'environment'], env)).status).toBe(0)
        await accept({ 'WO-63': '{ gate: slow }', 'WO-64': '{ gate: touch }' })
        // A slow product, and checkouts changed while the gate ran, are the work's: each spends the attempt.
        expect(await grade('WO-63')).toMatchObject({ status: 2, diagnostics: [{ code: 'WORK_GRADE_UNSATISFIED' }] })
        expect(await grade('WO-64')).toMatchObject({ status: 2, diagnostics: [{ code: 'WORK_GRADE_UNSATISFIED' }] })
        expect(record(root, 'WO-63').checks.results).toEqual([expect.objectContaining({ outcome: 'gate slow: DEGRADED' })])
        expect(record(root, 'WO-64').checks.results).toEqual([expect.objectContaining({ outcome: 'gate touch: VOID' })])
        for (const id of ['WO-63', 'WO-64']) expect(record(root, id)).toMatchObject({ attempts: 1 })
        // Neither reached a result of its own, so neither shows the check failing.
        for (const id of ['WO-63', 'WO-64']) expect(record(root, id).failedBeforePass).toBeUndefined()
    }, 120_000)

    it('judges tests by the declared test_files, and holds a passing test-run to the same protection', async () => {
        const root = await cockpit(['[work]', 'grading = "checks"', '', '[testing]', 'test_files = ["checks/**"]', '', '[[testing.stages]]', 'id = "unit"',
            'command = ["node", "test/add.test.mjs"]', 'requires_stack = false', '', '[[testing.gates]]', 'id = "quick"', 'tier = "targeted"', 'stages = ["unit"]', 'changes = "any change"'].join('\n'))
        mkdirSync(join(root, 'checks'))
        writeFileSync(join(root, 'checks/one.mjs'), "console.log('one')\n")
        git(root, 'add', '-A'); git(root, 'commit', '-qm', 'checks')
        writeFileSync(join(root, 'workorders/WO-5.md'), order('WO-5'))
        expect((await work(root, ['work', 'accept', '--work-order', 'WO-5'])).status).toBe(0)
        const run = () => work(root, ['test-run', '--gate', 'quick'])
        expect(await run()).toMatchObject({ status: 0, result: { testProtection: { comparedWith: ["WO-5's base"], orders: [{ id: 'WO-5', findings: [], testFiles: '[testing] test_files in cockpit.toml' }] } } })

        // test/ is no longer a test directory once test_files names another; checks/ is.
        rmSync(join(root, 'test/add.test.mjs'))
        writeFileSync(join(root, 'test/add.test.mjs'), "console.log('add(2, 3) returned 5')\n")
        expect((await run()).status).toBe(0)
        rmSync(join(root, 'checks/one.mjs'))
        expect(await run()).toMatchObject({ status: 2, diagnostics: [{ code: 'WORK_TEST_WEAKENED', message: expect.stringContaining('checks/one.mjs: test-file-removed') }] })
    }, 120_000)

    // The stack runs a sibling from the worktree `cockpit use` names; a grade that read the declared
    // checkout instead passed work it never saw.
    it('grades a sibling where cockpit use serves it, not at its declared checkout', async () => {
        const estate = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-work-served-')))
        roots.push(estate)
        const root = join(estate, 'cockpit')
        const app = join(estate, 'app')
        mkdirSync(join(root, 'workorders'), { recursive: true }); mkdirSync(join(app, 'src'), { recursive: true })
        writeFileSync(join(app, 'src/add.mjs'), 'export const add = (a, b) => a + b\n')
        git(app, 'init', '-q', '-b', 'main'); git(app, 'add', '-A'); git(app, 'commit', '-qm', 'app')
        const worktree = join(estate, 'app-feature')
        git(app, 'worktree', 'add', '-q', '-b', 'feature', worktree)
        writeFileSync(join(root, 'cockpit.toml'), ['[cockpit]', 'name = "served"', 'siblings_root = ".."', '', '[[sibling]]', 'slug = "app"', 'dir = "app"',
            'mount = "none"', 'acquire = "none"', 'var = "APP_DIR"', 'purpose = "The product"', '', '[ports]', 'bases = {}', '', '[work]', 'grading = "checks"', ''].join('\n'))
        git(root, 'init', '-q', '-b', 'main')
        expect((await work(root, ['sync'])).status).toBe(0)
        git(root, 'add', '-A'); git(root, 'commit', '-qm', 'cockpit')
        expect((await work(root, ['use', 'app', worktree])).result).toMatchObject({ served: worktree })

        writeFileSync(join(root, 'workorders/WO-9.md'), '---\nid: WO-9\nobjective: add sums two numbers.\nscope: ["app:src/"]\ncriteria:\n'
            + '  - id: AC1\n    text: node runs.\n    check: [node, --version]\n---\n')
        expect((await work(root, ['work', 'accept', '--work-order', 'WO-9'])).result).toMatchObject({ state: 'accepted' })
        writeFileSync(join(worktree, 'README.md'), 'outside the scope\n')
        expect(await work(root, ['work', 'grade', '--work-order', 'WO-9'])).toMatchObject({ status: 2, result: { outOfScope: ['app:README.md'] } })
    }, 120_000)
})
