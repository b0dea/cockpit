import { describe, expect, it } from 'vitest'
import { sharedVolumeNames, standInValues, startedServiceVariables, suppliedVariables, unresolvedComposeVariables } from './compose-variables.js'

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
        expect(unresolvedComposeVariables(`services:\n  api:\n    environment:\n      ${line}\n`, suppliedVariables(['API_PORT'], []))).toEqual(expected)
    })

    it('reads a name an env file leaves empty as Compose does, and lets a later file and cockpit fill it', () => {
        const unresolved = (value: string, ...files: Parameters<typeof suppliedVariables>[1]) =>
            unresolvedComposeVariables(`services:\n  api:\n    command: "${value}"\n`, suppliedVariables(['API_PORT'], files))
        const empty = { names: ['FLAG', 'API_PORT'], empty: ['FLAG', 'API_PORT'] }
        expect(unresolved('${FLAG:+${TOKEN}}', empty)).toEqual([])
        expect(unresolved('${FLAG:-${TOKEN}}', empty)).toEqual(['TOKEN'])
        expect(unresolved('${FLAG+${TOKEN}}${FLAG}', empty)).toEqual(['TOKEN'])
        expect(unresolved('${FLAG:?}', empty)).toEqual(['FLAG'])
        expect(unresolved('${FLAG:?}${API_PORT:?}', empty, { names: ['FLAG'], empty: [] })).toEqual([])
    })
})

describe('stand-in values for removing a stack', () => {
    it('gives each variable a value of the kind Compose wants where the file uses it', () => {
        const source = ['services:', '  api:', '    cpus: ${CPUS}', '    init: ${INIT}', '    stop_grace_period: ${GRACE}', '    volumes: ["${DATA}:/data", "cache:${INSIDE}", "${FROM}:/x:${MODE}", { type: volume, source: cache, target: "${LONG}" }]',
            '    healthcheck: { interval: "${EVERY}" }', ''].join('\n')
        expect(standInValues(source, ['CPUS', 'INIT', 'GRACE', 'DATA', 'INSIDE', 'FROM', 'MODE', 'LONG', 'EVERY']))
            .toEqual({ CPUS: '1', INIT: 'false', GRACE: '1s', DATA: '/unset', INSIDE: '/unset', FROM: '/unset', MODE: 'rw', LONG: '/unset', EVERY: '1s' })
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

describe('variables of the services up starts', () => {
    it('leaves out what only an inactive profile reads, wherever the profile is declared', () => {
        const sources = [
            'x-billing: &billing\n  KEY: ${BILLING_KEY}\nservices:\n  api:\n    environment:\n      KEY: $API_KEY\n  billing:\n    environment:\n      <<: *billing\n',
            'services:\n  billing:\n    profiles: [billing]\n',
        ]
        const names = ['API_KEY', 'API', 'BILLING_KEY', 'UNUSED']
        expect(startedServiceVariables(sources, [], names)).toEqual(['API_KEY'])
        expect(startedServiceVariables(sources, ['billing'], names)).toEqual(['API_KEY', 'BILLING_KEY'])
    })
})
