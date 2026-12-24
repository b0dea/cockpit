import { describe, expect, it } from 'vitest'
import { redactSensitiveMessage } from './sensitive.js'

describe('redactSensitiveMessage', () => {
    it.each(['{"token":"canary"}', '{"nested":{"credential":"canary"}}', '{"nested":{"private_key":"canary"}}', '{"Authorization":"Bearer canary"}', '{"PASSWD":"canary"}', 'private-key=canary', '{"message":"token=canary"}', '"token=canary"', 'secret="two words"', 'Authorization: Bearer canary', 'passwd=canary'])('redacts structured and scalar secret form %s', message => {
        const redacted = redactSensitiveMessage(message)

        expect(redacted).not.toContain('canary')
        expect(redacted).not.toContain('two words')
    })

    it.each([
        ['password=correct-horse battery-staple', ['correct-horse', 'battery-staple']],
        ['Authorization: Bearer auth-alpha auth-beta', ['auth-alpha', 'auth-beta']],
        ['token=comma-alpha,comma-beta', ['comma-alpha', 'comma-beta']],
        ['secret=semi-alpha;semi-beta', ['semi-alpha', 'semi-beta']],
        ['credential=multi-alpha multi-beta,multi-gamma;multi-delta', ['multi-alpha', 'multi-beta', 'multi-gamma', 'multi-delta']],
    ])('redacts the full unstructured secret-bearing remainder: %s', (message, canaries) => {
        const redacted = redactSensitiveMessage(message)

        for (const canary of canaries) expect(redacted).not.toContain(canary)
        expect(redacted).toContain('[redacted]')
    })

    it('gives up on a structure nested past its bound', () => {
        expect(redactSensitiveMessage(`${'['.repeat(100)}{"token":"deep-canary"}${']'.repeat(100)}`)).toBeUndefined()
    })
})
