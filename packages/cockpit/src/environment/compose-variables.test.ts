import { describe, expect, it } from 'vitest'
import { unresolvedComposeVariables } from './compose-variables.js'

describe('unresolved Compose variables', () => {
    it.each([
        ['a reference nothing sets', 'TOKEN: ${TOKEN}', ['TOKEN']],
        ['the unbraced spelling', 'TOKEN: $TOKEN', ['TOKEN']],
        ['a required reference', 'TOKEN: "${TOKEN:?set it}"', ['TOKEN']],
        ['a default that reads another unset name', 'URL: "${URL:-http://${HOST}/}"', ['HOST']],
        ['every name in one value', 'URL: "http://${HOST}:${PORT}/${PORT}"', ['HOST', 'PORT']],
        ['a leased port', 'PORT: "${API_PORT}"', []],
        ['a default, empty or nested', 'A: "${A:-}${B-x}${C:-${D:-y}}"', []],
        ['an alternative for an unset name', 'KEY: "${FLAG:+sk_test_stub}"', []],
        ['an escaped dollar', 'CMD: "echo $${HOME} $$PATH"', []],
        ['a template Compose does not read', "CMD: docker ps --format '{{.Names}}'", []],
        ['a comment', 'A: b # reads ${TOKEN} and ${a || b.c}', []],
    ])('judges %s', (_name, line, expected) => {
        expect(unresolvedComposeVariables(`services:\n  api:\n    environment:\n      ${line}\n`, new Set(['API_PORT']))).toEqual(expected)
    })
})
