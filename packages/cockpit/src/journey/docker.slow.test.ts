import { execFileSync, spawnSync } from 'node:child_process'
import { afterAll, expect, it } from 'vitest'
import { createMachine, createProduct, explain, JOURNEY_TIMEOUT, ok, PRODUCT_FILES, removeScratch } from '../test-support/journey/harness.js'

afterAll(removeScratch)

// A job the app waits for, as a migration or a bucket setup is: it runs once and exits.
const withJob = (compose: string, image: string) => compose.replace('  app:\n', `  prepare:
    image: ${image}
    command: ["sh", "-c", "echo prepared"]
  app:
    depends_on: { prepare: { condition: service_completed_successfully } }
`).replace('services:\n', `services:
  tools:
    image: ${image}
    profiles: ["tools"]
    command: ["sleep", "600"]
`)

// Keeps the fake docker honest: the same journey against a real daemon. Opt in with
// COCKPIT_JOURNEY_DOCKER=1 and a running daemon; COCKPIT_JOURNEY_IMAGE names a local image with a
// shell (default alpine:3.20), which must already be local so the journey needs no registry. It
// never starts a daemon. Set DOCKER_HOST when the daemon is not on the default socket: each command runs
// with an isolated home, so the Docker CLI does not see the current user's contexts.
it.skipIf(process.env.COCKPIT_JOURNEY_DOCKER !== '1')('brings a tiny stack with a job up and down against the real Docker daemon', () => {
    const image = process.env.COCKPIT_JOURNEY_IMAGE ?? 'alpine:3.20'
    const docker = execFileSync('/bin/sh', ['-c', 'command -v docker'], { encoding: 'utf8' }).trim()
    const info = spawnSync(docker, ['image', 'inspect', image], { encoding: 'utf8' })
    expect(info.status, `docker cannot reach a daemon holding ${image}: ${info.stderr}`).toBe(0)
    const machine = createMachine('real', { realDocker: docker })
    const shop = createProduct('real', { machine, files: { 'compose.yml': withJob(PRODUCT_FILES['compose.yml']!.replace('node:22-alpine', image), image) } })
    for (const name of ['DOCKER_HOST', 'DOCKER_CONTEXT'] as const) if (process.env[name]) shop.env[name] = process.env[name]
    ok(shop, ['sync'])
    ok(shop, ['check'])
    let stackId: string | undefined
    try {
        stackId = ok(shop, ['up']).json?.result.stackId
        expect(ok(shop, ['ps']).json?.result.services).toEqual([
            expect.objectContaining({ service: 'app', state: 'running' }),
            expect.objectContaining({ service: 'prepare', state: 'exited' }),
        ])
        // A finished job is not a stopped service: the next up and preflight find the stack as it was left.
        expect(ok(shop, ['up']).json?.result.change).toBe('unchanged')
        ok(shop, ['preflight'])
        expect(ok(shop, ['restart', '--service', 'prepare']).json?.result.change).toBe('reran')
        // Adding a profile starts its service and leaves the running container alone.
        const container = (service: string) => execFileSync(docker, ['ps', '-q', '--filter', `label=dev.b0dea.cockpit.stack-id=${stackId}`,
            '--filter', `label=com.docker.compose.service=${service}`], { encoding: 'utf8', env: shop.env }).trim()
        const before = container('app')
        ok(shop, ['up', '--profile', 'tools'])
        expect(container('app')).toBe(before)
        expect(container('tools')).not.toBe('')
    } finally {
        const down = shop.cockpit(['down'])
        // down keeps the stack's named volumes by design; the journey removes the ones it made.
        const volumes = stackId === undefined ? [] : execFileSync(docker, ['volume', 'ls', '-q', '--filter', `label=dev.b0dea.cockpit.stack-id=${stackId}`],
            { encoding: 'utf8', env: shop.env }).split('\n').filter(Boolean)
        if (volumes.length > 0) execFileSync(docker, ['volume', 'rm', ...volumes], { env: shop.env })
        expect(down.status, explain(down)).toBe(0)
    }
}, JOURNEY_TIMEOUT)
