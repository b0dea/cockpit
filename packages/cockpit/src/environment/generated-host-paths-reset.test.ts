import { execFile } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, expect, it } from 'vitest'
import { executeProbe } from '../environment-exec/execute.js'
import { beginOperatorReset, runReset } from './application/destructive.js'
import { createDestructiveCommandAdapters } from './destructive-composition.js'
import { createLifecycleCommandAdapters } from './lifecycle-composition.js'
import { publishComposeOwnership } from '../../test-support/compose-ownership-fixture.js'

const roots: string[] = []
const run = promisify(execFile)
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))) })

// The operator reset runs end to end through dozens of real process steps: 13 s at a load average
// of 18, so the 30 s bound it had failed whenever a full suite shared the machine.
it('wipes every generated host path through operator reset and preserves an undeclared output that fails registration', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'cockpit-host-paths-reset-')))
    const stateHome = await realpath(await mkdtemp(join(tmpdir(), 'cockpit-host-paths-home-')))
    roots.push(root, stateHome)
    await run('git', ['init', '--quiet', root])
    const declarations = ['reports', 'generated/session', 'generated/auth']
    const configPath = join(root, 'cockpit.toml')
    await writeFile(configPath, [
        '[cockpit]', 'name = "synthetic-host-paths"', 'siblings_root = "siblings"',
        '[[sibling]]', 'slug = "web"', 'dir = "web"', 'mount = "always"', 'acquire = "none"', 'var = "WEB_DIR"', 'toolchain = "none"', 'purpose = "Synthetic web"',
        '[ports]', 'step = 10', 'count = 1', 'bases = { WEB_PORT = 61350 }',
        '[environment]',
        'compose_files = ["compose.yml"]', 'resettable_volumes = []',
        `generated_host_paths = ${JSON.stringify(declarations)}`,
        'install_policies = [{ toolchain = "node", lockfile = "package-lock.json" }]',
        '[environment.machine]', 'runtime_memory_mb = 1024', 'runtime_cpus = 1', 'free_disk_mb = 1024', 'cold_start_seconds = 30', '',
    ].join('\n'))
    const siblingPath = join(root, 'siblings', 'web')
    const mounts = [
        { type: 'bind', source: siblingPath, target: '/web' },
        ...declarations.map((path, index) => ({ type: 'bind', source: join(root, path), target: `/artifacts/${index}` })),
    ]
    await writeFile(join(root, 'compose.yml'), `services:\n  web:\n    image: synthetic.invalid/web\n    volumes:\n${mounts.map((mount) => `      - type: bind\n        source: ${JSON.stringify(mount.source)}\n        target: ${mount.target}\n`).join('')}`)
    await writeFile(join(root, 'docker'), [
        '#!/bin/sh',
        'if [ "$1" = "version" ]; then printf "27.1.2\\n"; exit 0; fi',
        'if [ "$1" = "compose" ] && [ "$2" = "version" ]; then printf "2.39.2\\n"; exit 0; fi',
        'if [ "$1" = "info" ]; then printf "2147483648|2\\n"; exit 0; fi',
        'if [ "$1" = "compose" ]; then',
        '  case " $*" in',
        '    *" config --format json --no-env-resolution") /bin/cat "$PWD/topology.json"; exit 0;;',
        '    *" stop"|*" ps --format json --status running") exit 0;;',
        '    *) exit 64;;',
        '  esac',
        'fi',
        'if [ "$1" = "context" ]; then /bin/cat "$PWD/selection.json"; exit 0; fi',
        'if [ "$1" = "--host" ]; then exit 0; fi',
        'exit 64', '',
    ].join('\n'), { mode: 0o700 })
    await writeFile(join(root, 'selection.json'), '{"context":"default","endpoint":"unix:///tmp/synthetic.sock"}\n')
    const input = { configPath, env: { PATH: `${root}:/usr/bin:/bin`, HOME: stateHome }, sessionId: 'host-paths-test', timeoutMs: 5_000, dockerContext: 'default' }
    const lifecycle = createLifecycleCommandAdapters({ configPath, env: input.env, sessionId: input.sessionId, timeoutMs: input.timeoutMs }, executeProbe)
    const loaded = await lifecycle.load({ configPath })
    if (loaded.kind !== 'complete') throw Error(`fixture lifecycle refused: ${JSON.stringify(loaded)}`)
    await publishComposeOwnership(root, loaded.result)
    await writeFile(join(root, 'topology.json'), JSON.stringify({ services: { web: {
        labels: { 'dev.b0dea.cockpit.stack-id': loaded.result.stackId, 'dev.b0dea.cockpit.config-sha256': loaded.result.runtimeSha256 },
        volumes: mounts,
    } } }))
    expect(await lifecycle.withAcquiredPorts(loaded.result, async (value) => value)).toBeDefined()
    const produced: string[] = []
    for (const declaration of declarations) {
        await mkdir(join(root, declaration), { recursive: true })
        const path = `${declaration}/output.json`
        await writeFile(join(root, path), '{"synthetic":"rendered artifact"}', { mode: 0o600 })
        produced.push(path)
    }
    const control = 'unregistered-output.json'
    await writeFile(join(root, control), '{"synthetic":"undeclared control"}')

    const adapters = createDestructiveCommandAdapters(input, executeProbe)
    const preview = await runReset({ configPath }, adapters)
    expect(preview.kind, JSON.stringify(preview)).toBe('preview')
    if (preview.kind !== 'preview') throw Error('public reset preview refused')
    expect(preview.result.targets).toHaveLength(declarations.length)
    expect(preview.result.targets.map(({ declaration }) => declaration).sort()).toEqual([...declarations].sort())
    for (const path of produced) await expect(access(join(root, path))).resolves.toBeUndefined()
    const session = await beginOperatorReset({ configPath }, adapters)
    if (!('decide' in session)) throw Error(`operator reset refused: ${JSON.stringify(session)}`)
    const result = await session.decide('approve')
    expect(result, JSON.stringify(result)).toMatchObject({ kind: 'complete', result: { change: 'reset' } })
    for (const declaration of declarations) await expect(access(join(root, declaration))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(join(root, control), 'utf8')).toBe('{"synthetic":"undeclared control"}')
    await expect(session.decide('approve')).resolves.toMatchObject({ kind: 'refusal' })
}, 120_000)
