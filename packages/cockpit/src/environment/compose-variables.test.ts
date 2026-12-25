import { describe, expect, it } from 'vitest'
import { sharedVolumeNames, unresolvedComposeVariables } from './compose-variables.js'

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

describe('compose volume names', () => {
    it('flags a fixed name every stack would share, and not an external volume or a name that varies per stack', () => {
        const flagged = (volume: string) => sharedVolumeNames(`services: {}\nvolumes:\n  modules: ${volume}\n`, ['API_HOST_PORT']).map(row => [row.code, row.target])
        expect(flagged('{ name: api-modules }')).toEqual([['COMPOSE_VOLUME_NAME_SHARED', 'compose:volumes.modules']])
        expect(flagged('{ name: "${MODULES_VOLUME:-api-modules}" }')).toHaveLength(1)
        for (const own of ['{}', '{ name: api-modules, external: true }', '{ name: "${COMPOSE_PROJECT_NAME}-modules" }', '{ name: "modules-${API_HOST_PORT}" }']) expect(flagged(own), own).toEqual([])
    })
})
