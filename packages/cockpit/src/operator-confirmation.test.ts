import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { runCli, type CliIo } from './cli.js'
import type { OperatorPolicy } from './environment/operator-application.js'
import { PENDING_APPROVALS_PATH, recordPendingApproval } from './pending-approvals.js'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

// A cockpit root that sync has run in, so `.cockpit` exists for the pending list.
function cockpitRoot() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-approve-')))
    roots.push(root)
    mkdirSync(join(root, '.cockpit'))
    const path = join(root, PENDING_APPROVALS_PATH)
    return { root, config: join(root, 'cockpit.toml'),
        pending: () => existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')).items as { argv: string[] }[] : [] }
}

const quietPolicy = async (): Promise<OperatorPolicy> => ({ configSha256: 'a'.repeat(64), overlaysSha256: 'b'.repeat(64), widened: [], unrecorded: false, seeded: false, approveMcp: async () => 'a'.repeat(64) })

// A person's terminal: it answers each prompt with the next of `answers`, where null ends the input as
// Ctrl-D does, and keeps what it showed.
function terminal(answers: (string | null)[]) {
    const stdin = Object.assign(new PassThrough(), { isTTY: true })
    let shown = ''
    const stderr = Object.assign(new Writable({ write: (bytes, _encoding, done) => {
        const text = String(bytes)
        shown += text
        if (text.includes('Approve? [y/N, d = details]')) setImmediate(() => {
            const answer = answers.shift()
            if (answer === null) stdin.end()
            else stdin.write(`${answer ?? ''}\n`)
        })
        done()
    } }), { isTTY: true })
    let stdout = ''
    const io = { stdin, stderr, stdout: { write: (text: string) => ((stdout += text), true) } } as unknown as CliIo
    return { io, shown: () => shown, stdout: () => stdout, close: () => stdin.destroy() }
}

// A step only a person may take: its screen, and what a yes applies.
function acknowledgeStep(details: readonly string[] = [], notes: readonly string[] = ['Reason given: the fixture moved']) {
    const apply = vi.fn(async () => ({ status: 0, diagnostics: [], result: { acknowledged: [] } }))
    const begin = vi.fn(async (input: { request: object }) => {
        const note = 'note' in input.request ? String(input.request.note) : undefined
        return { approval: { title: 'Accept weakened tests in WO-1', why: 'nothing else judges whether these test changes are legitimate',
            details, notes: note ? [`Reason given: ${note}`] : notes }, approve: apply }
    })
    return { apply, begin }
}

// What an agent's run of a person's step leaves behind.
async function agentRuns(argv: readonly string[], overrides: Parameters<typeof runCli>[2]) {
    let stdout = ''
    const status = await runCli([...argv, '--json'], { stdout: { write: text => ((stdout += text), true) }, stderr: { write: () => true } },
        overrides, { env: { CLAUDECODE: '1' } })
    return { status, envelope: JSON.parse(stdout) }
}

const approve = (config: string, io: CliIo, overrides: Parameters<typeof runCli>[2]) =>
    runCli(['approve', '--config', config], io, { loadPolicy: quietPolicy, ...overrides }, { env: {} })

it('refuses without a person at a terminal outside an agent, and says where to run it', async () => {
    const { root, config } = cockpitRoot()
    const begin = vi.fn()
    // An agent's pseudo-terminal passes for a person's, so its session variable refuses on its own.
    for (const [env, terminalStderr, args, reason] of [[{ CLAUDECODE: '1' }, true, [], 'CLAUDECODE is set'], [{ CODEX_THREAD_ID: 'synthetic' }, true, [], 'CODEX_THREAD_ID is set'],
        [{ OPENCODE: '1' }, true, [], 'OPENCODE is set'], [{ CI: '1' }, true, [], 'CI is set'],
        // A yes typed while the screen is redirected away approves something nobody saw.
        [{}, false, [], 'not both a terminal'], [{}, true, ['--json'], '--json']] as const) {
        let stdout = '', stderr = ''
        const io = { stdin: Object.assign(new PassThrough(), { isTTY: true }), stdout: { write: (text: string) => ((stdout += text), true) },
            stderr: { write: (text: string) => ((stderr += text), true), isTTY: terminalStderr } } as unknown as CliIo
        expect(await runCli(['approve', '--config', config, ...args], io, { beginOperatorWorkApplication: begin, loadPolicy: quietPolicy }, { env }), reason).toBe(2)
        const printed = args.length ? JSON.stringify(JSON.parse(stdout)) : stderr
        expect(printed, reason).toContain('APPROVE_TERMINAL_REQUIRED')
        expect(printed, reason).toContain(reason)
        expect(printed, reason).toContain(`run \`cd ${root} && npx --no cockpit approve\` in a terminal outside the agent`)
    }
    expect(begin).not.toHaveBeenCalled()
})

it('hands the person one copyable line for a step it leaves waiting, and approve refused in an agent session says the same', async () => {
    const { root, config } = cockpitRoot()
    const handOff = `cd ${root} && npx --no cockpit approve`
    const notHere = 'in a terminal outside the agent, not with `!` in this session, which can\'t take your answer'
    const { begin } = acknowledgeStep()
    const agent = await agentRuns(['work', 'acknowledge', '--work-order', 'WO-1', '--note', 'the fixture moved', '--config', config], { beginOperatorWorkApplication: begin })
    expect(agent.envelope.diagnostics[0].message).toContain(`run \`${handOff}\` ${notHere}`)
    let stderr = ''
    const io = { stdin: Object.assign(new PassThrough(), { isTTY: true }), stdout: { write: () => true },
        stderr: { write: (text: string) => ((stderr += text), true), isTTY: true } } as unknown as CliIo
    expect(await runCli(['approve', '--config', config], io, { loadPolicy: quietPolicy }, { env: { CLAUDECODE: '1' } })).toBe(2)
    expect(stderr).toContain(`run \`${handOff}\` ${notHere}`)
})

it('leaves an agent\'s person step for approve, which shows it briefly and applies it on y', async () => {
    const { root, config, pending } = cockpitRoot()
    const { apply, begin } = acknowledgeStep()
    const agent = await agentRuns(['work', 'acknowledge', '--work-order', 'WO-1', '--note', 'the fixture moved', '--config', config], { beginOperatorWorkApplication: begin })
    expect(agent.status).toBe(2)
    expect(agent.envelope.diagnostics[0].code).toBe('WORK_PERSON_REQUIRED')
    expect(agent.envelope.guidance[0].text).toContain(`cd ${root} && npx --no cockpit approve`)
    expect(apply).not.toHaveBeenCalled()
    expect(pending()).toEqual([expect.objectContaining({ argv: ['work', 'acknowledge', '--work-order', 'WO-1', '--note', 'the fixture moved', '--config', config] })])

    begin.mockClear()
    const person = terminal(['y'])
    expect(await approve(config, person.io, { beginOperatorWorkApplication: begin })).toBe(0)
    // The step runs again against the current state, with the person answering.
    expect(begin).toHaveBeenCalledExactlyOnceWith({ configPath: config, request: { operation: 'work-acknowledge', workOrderId: 'WO-1', note: 'the fixture moved' } })
    expect(apply).toHaveBeenCalledOnce()
    expect(person.shown()).toContain('1 of 1  Accept weakened tests in WO-1\nWhy you: nothing else judges whether these test changes are legitimate\n  Reason given: the fixture moved\n')
    expect(pending()).toEqual([])
    person.close()
})

it('keeps a note that spans lines, and never records what approve could not read back', async () => {
    const { root, config, pending } = cockpitRoot()
    const { apply, begin } = acknowledgeStep()
    await agentRuns(['work', 'acknowledge', '--work-order', 'WO-1', '--note', 'the clock\ndrifted\tby an hour', '--config', config], { beginOperatorWorkApplication: begin })
    expect(pending()).toHaveLength(1)
    // A word over the bound is refused before it is written, and the list stays readable.
    expect(await recordPendingApproval(root, { argv: ['work', 'acknowledge', '--note', 'x'.repeat(5_000), '--config', config], config, title: 'Accept weakened tests in WO-2', at: 'now' }))
        .toMatch(/cannot be kept for a person: a word is over 4096 characters/)
    begin.mockClear()
    const person = terminal(['y'])
    expect(await approve(config, person.io, { beginOperatorWorkApplication: begin })).toBe(0)
    expect(begin).toHaveBeenCalledExactlyOnceWith({ configPath: config, request: { operation: 'work-acknowledge', workOrderId: 'WO-1', note: 'the clock\ndrifted\tby an hour' } })
    expect(person.shown()).toContain('  Reason given: the clock\\ndrifted\\tby an hour\n')
    expect(apply).toHaveBeenCalledOnce()
    person.close()
})

it('removes a step only on n, and stops on Ctrl-D keeping this step and the rest', async () => {
    const { config, pending } = cockpitRoot()
    const { apply, begin } = acknowledgeStep()
    for (const id of ['WO-1', 'WO-2']) await agentRuns(['work', 'acknowledge', '--config', config, '--work-order', id, '--note', 'the fixture moved'], { beginOperatorWorkApplication: begin })
    const stopped = terminal(['n', null])
    expect(await approve(config, stopped.io, { beginOperatorWorkApplication: begin })).toBe(130)
    expect(apply).not.toHaveBeenCalled()
    expect(pending().map(item => item.argv[3])).toEqual(['WO-2'])
    expect(stopped.stdout()).toContain('Stopped; 1 step still waits')
    stopped.close()
})

it('shows what runs or changes in full, and cuts an explanatory note to one line until d', async () => {
    const { config } = cockpitRoot()
    const command = `MCP server docs runs node ${'tools/'.repeat(20)}docs-server.mjs --port 4000`
    const note = `Failed AC1: ${'the checkout page renders the wrong total '.repeat(4)}`
    const apply = vi.fn(async () => ({ status: 0, diagnostics: [], result: {} }))
    const begin = vi.fn(async () => ({ approval: { title: 'Accept weakened tests in WO-1', why: 'nothing else judges them', details: [command], notes: [note] }, approve: apply }))
    await agentRuns(['work', 'acknowledge', '--config', config, '--work-order', 'WO-1', '--note', 'the fixture moved'], { beginOperatorWorkApplication: begin })
    const person = terminal(['d', 'y'])
    expect(await approve(config, person.io, { beginOperatorWorkApplication: begin })).toBe(0)
    const [screen, ...rest] = person.shown().split('Approve? [y/N, d = details]')
    expect(screen).toContain(`  ${command}\n`)
    expect(screen).toContain(`  ${note.slice(0, 89)}…\n`)
    expect(screen).not.toContain(note)
    expect(rest.join('')).toContain(`  ${note}\n`)
    expect(apply).toHaveBeenCalledOnce()
    person.close()
})

it('finds a step recorded through a linked path to the cockpit root', async () => {
    const { root, config } = cockpitRoot()
    const link = `${root}-link`
    symlinkSync(root, link)
    roots.push(link)
    const { apply, begin } = acknowledgeStep()
    await agentRuns(['work', 'acknowledge', '--config', join(link, 'cockpit.toml'), '--work-order', 'WO-1', '--note', 'the fixture moved'], { beginOperatorWorkApplication: begin })
    const person = terminal(['y'])
    expect(await approve(config, person.io, { beginOperatorWorkApplication: begin })).toBe(0)
    expect(apply).toHaveBeenCalledOnce()
    person.close()
})

// Orphans of a cockpit whose checkout is gone have no other owner to prune them, so a person's machine-wide prune waits for them.
it('queues a machine-wide prune for a person when an agent\'s preview finds other cockpits\' orphans', async () => {
    const { config, pending } = cockpitRoot()
    const preview = { status: 0, result: { dryRun: true }, diagnostics: [{ severity: 'warning' as const, code: 'STACKS_PRUNE_UNCONFIRMED', message: 'other cockpits' }] }
    const beginStacksPrune = async () => ({ preview, digest: 'b'.repeat(64), empty: false, deletesData: false, apply: async () => preview })
    expect((await agentRuns(['stacks', 'prune', '--config', config], { beginStacksPrune })).status).toBe(0)
    expect(pending()).toEqual([expect.objectContaining({ argv: ['stacks', 'prune', '--config', config] })])
})

it('asks about an unsynced widening of cockpit.toml that nothing recorded', async () => {
    const { config } = cockpitRoot()
    const sync = vi.fn(async (input: { dryRun?: boolean }) => ({ status: 0, diagnostics: [],
        result: { action: 'sync', dryRun: input.dryRun === true, sourceSha256: 'a'.repeat(64), changes: [] } }))
    const person = terminal(['y'])
    expect(await runCli(['approve', '--config', config], person.io, { sync, loadPolicy: async () => ({ ...await quietPolicy(), widened: ['guards.write_paths'] }) }, { env: {} })).toBe(0)
    expect(person.shown()).toContain('1 of 1  Apply the cockpit.toml change\nWhy you: these changes widen what agents may do: guards.write_paths\n')
    expect(sync).toHaveBeenLastCalledWith(expect.objectContaining({ configPath: config, guardWidening: { configSha256: 'a'.repeat(64), overlaysSha256: 'b'.repeat(64) } }))
    person.close()
})

it('asks a person at a terminal about a widening their own sync meets, and leaves every other run and a no the refusal', async () => {
    const { config, pending } = cockpitRoot()
    const widened = { severity: 'error' as const, code: 'GUARD_CONFIG_WIDENED', target: 'guard', message: 'cockpit.toml widens (guards.write_paths); nothing was written', fix: 'a person applies it, or the change is reverted' }
    const sync = vi.fn(async (input: { dryRun?: boolean; guardWidening?: object }) => input.dryRun || input.guardWidening
        ? { status: 0, diagnostics: [], result: { action: 'sync', dryRun: input.dryRun === true, sourceSha256: 'a'.repeat(64), changes: [] } }
        : { status: 2, diagnostics: [widened], result: null })
    const overrides = { sync, loadPolicy: async () => ({ ...await quietPolicy(), widened: ['guards.write_paths'] }) }
    const applied = () => sync.mock.calls.filter(([input]) => input.guardWidening !== undefined)
    // A terminal an agent opened, one in CI, a redirected screen and --json have no person, by the test approve uses.
    for (const [env, redirected, args] of [[{ CLAUDECODE: '1' }, false, []], [{ CI: '1' }, false, []], [{}, true, []], [{}, false, ['--json']]] as const) {
        const run = terminal(['y'])
        if (redirected) Object.assign(run.io.stderr, { isTTY: false })
        expect(await runCli(['sync', '--config', config, ...args], run.io, overrides, { env })).toBe(2)
        expect(run.shown()).not.toContain('Approve?')
        expect(args.length ? run.stdout() : run.shown()).toContain(widened.message)
        run.close()
    }
    expect(sync.mock.calls.every(([input]) => input.dryRun !== true)).toBe(true)
    expect(pending()).toHaveLength(1)

    const declined = terminal(['n'])
    expect(await runCli(['sync', '--config', config], declined.io, overrides, { env: {} })).toBe(2)
    expect(declined.shown()).toContain('1 of 1  Apply the cockpit.toml change\nWhy you: these changes widen what agents may do: guards.write_paths\n')
    expect(declined.shown()).toContain(`ERROR GUARD_CONFIG_WIDENED [guard]: ${widened.message}`)
    expect(applied()).toEqual([])
    declined.close()

    const agreed = terminal(['y'])
    expect(await runCli(['sync', '--config', config], agreed.io, overrides, { env: {} })).toBe(0)
    expect(applied()).toEqual([[expect.objectContaining({ guardWidening: { configSha256: 'a'.repeat(64), overlaysSha256: 'b'.repeat(64) } })]])
    expect(agreed.shown()).not.toContain('GUARD_CONFIG_WIDENED')
    // The step the refused runs left for approve is answered with it.
    expect(pending()).toEqual([])
    agreed.close()
})

it('drops a waiting work retry an earlier release recorded, says so once, and keeps every other step', async () => {
    const { root, config, pending } = cockpitRoot()
    const entry = (argv: string[]) => ({ argv: [...argv, '--config', config], config, title: 'Synthetic', at: '2026-01-01T00:00:00.000Z' })
    const { apply, begin } = acknowledgeStep()
    expect(await recordPendingApproval(root, entry(['work', 'acknowledge', '--work-order', 'WO-1', '--note', 'moved']))).toBeUndefined()
    const [kept] = pending()
    writeFileSync(join(root, PENDING_APPROVALS_PATH), `${JSON.stringify({ format: 'cockpit-pending-approvals/v1', items: [entry(['work', 'retry', '--work-order', 'WO-2', '--note', 'again']), kept] })}\n`)
    const first = terminal(['y'])
    expect(await approve(config, first.io, { beginOperatorWorkApplication: begin })).toBe(0)
    first.close()
    expect(first.shown()).toContain('Dropped the waiting `cockpit work retry`')
    expect(apply).toHaveBeenCalledOnce()
    expect(pending()).toEqual([])
    const second = terminal([])
    await approve(config, second.io, {})
    second.close()
    expect(second.shown()).not.toContain('Dropped')
    // Nothing records one again.
    expect(await recordPendingApproval(root, entry(['work', 'retry', '--work-order', 'WO-2', '--note', 'again']))).toContain('not one approve runs')
})
