import { expect, it } from 'vitest'
import { createGateRegistry, runGate } from './gates.js'

it('runs every declared stage of a gate, in order, and passes when each does', async () => {
    const registry = createGateRegistry({
        stages: ['contracts', 'surfaces', 'runtime'].map(id => ({ id, command: ['product-selftest', id] as const, requiresStack: false, timeoutSeconds: 60 })),
        gates: [{ id: 'selftest', tier: 'full', stages: ['contracts', 'surfaces', 'runtime'], changes: 'Harness behavior' }],
    })
    const calls: string[] = []
    const deps = {
        subject: async () => ({ digest: 'a'.repeat(64), repositories: [] }),
        runProductTool: async (invocation: { stage: string }) => {
            calls.push(invocation.stage)
            return { kind: 'executed' as const, exitCode: 0, signal: null, outputBytes: 1, assertion: 'passed' as const }
        },
    }
    expect((await runGate(registry, { gate: 'selftest' }, deps))).toMatchObject({ verdict: 'PASS', satisfiesGate: true, executed: 3 })
    expect(calls).toEqual(['contracts', 'surfaces', 'runtime'])
})
