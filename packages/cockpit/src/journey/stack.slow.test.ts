import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, expect, it } from 'vitest'
import { cloneProduct, createMachine, createProduct, explain, JOURNEY_TIMEOUT, ok, type Product, PRODUCT_FILES, removeScratch } from '../test-support/journey/harness.js'

afterAll(removeScratch)

// docs/getting-started.md "Bring the product up" and docs/tutorial.md "Bring the stack up".
function bringUp(product: Product) {
    ok(product, ['sync'])
    ok(product, ['check'])
}

const removals = (calls: string[][]) => calls.filter((argv) => argv.includes('rm') || argv.includes('down'))

it('starts the stack, shows it to every later command, resets only declared data and starts it again', async () => {
    const shop = createProduct('shop')
    bringUp(shop)
    const unready = shop.cockpit(['test-run', '--gate', 'all'])
    expect(unready.status, explain(unready)).not.toBe(0)
    expect(unready.json?.result.verdict).toBe('DEGRADED')

    const up = ok(shop, ['up'])
    expect(up.json?.result).toMatchObject({ change: 'started', ports: { APP_PORT: expect.any(Number) } })
    ok(shop, ['preflight'])
    expect(ok(shop, ['ps']).json?.result.services).toEqual([expect.objectContaining({ service: 'app', state: 'running', health: 'healthy' })])
    // Each command is its own process, so a gate that needs the stack must find the one `up` started.
    expect(ok(shop, ['test-run', '--gate', 'all']).json?.result).toMatchObject({ verdict: 'PASS', satisfiesGate: true })
    const logs = shop.cockpit(['logs', '--service', 'app'], { json: false })
    expect(logs.status, explain(logs)).toBe(0)
    expect(logs.stdout).toContain('app listening')

    const volumes = () => shop.docker.state().volumes.map((volume) => volume.Labels['com.docker.compose.volume']).sort()
    expect(volumes()).toEqual(['cache', 'data'])
    const before = shop.docker.calls().length
    ok(shop, ['reset', '--apply'])
    expect(volumes()).toEqual(['cache'])
    expect(removals(shop.docker.calls().slice(before)).filter((argv) => argv.includes('volume'))).toEqual([
        expect.arrayContaining(['volume', 'rm', expect.stringMatching(/_data$/)]),
    ])

    expect(ok(shop, ['up']).json?.result).toMatchObject({ change: 'started', ports: up.json?.result.ports })
    ok(shop, ['preflight'])
    // Containers stopped outside cockpit, as a machine's sleep leaves them, are started again by up.
    shop.docker.stopAll()
    expect(ok(shop, ['up']).json?.result).toMatchObject({ change: 'started', ports: up.json?.result.ports })
    ok(shop, ['preflight'])
    // A port something else took while the stack was stopped fails its start, and up names the
    // port Docker could not bind instead of only an unhealthy service with no logs. Once the port
    // is free, up resumes that start.
    shop.docker.stopAll()
    const squatter = createServer().listen(up.json?.result.ports.APP_PORT, '127.0.0.1')
    await once(squatter, 'listening')
    const blocked = shop.cockpit(['up'])
    squatter.close()
    await once(squatter, 'close')
    expect(blocked.status, explain(blocked)).toBe(2)
    expect(blocked.json?.diagnostics).toContainEqual(expect.objectContaining({ target: 'app',
        message: expect.stringMatching(new RegExp(`^runtime service did not become healthy: \`docker compose up\` failed: .*:${up.json?.result.ports.APP_PORT}\\b`)) }))
    expect(ok(shop, ['up']).json?.result).toMatchObject({ change: 'resumed', ports: up.json?.result.ports })
    // sleep stops the stack and keeps its containers; down then retires it without an up first.
    expect(ok(shop, ['sleep']).json?.result.change).toBe('stopped')
    expect(shop.docker.state().containers.map((container) => container.State.Status)).toEqual(['exited'])
    // A down that stops part way, here after removing the container and before the network, is
    // finished by running it again.
    shop.docker.failRemovalAfter(1)
    const interrupted = shop.cockpit(['down'])
    expect(interrupted.status, explain(interrupted)).toBe(2)
    expect(interrupted.errors).toContain('RECLAIM_ACCOUNTING_MISMATCH')
    expect(shop.docker.state().containers).toEqual([])
    expect(shop.docker.state().networks).not.toEqual([])
    ok(shop, ['down'])
    expect(shop.docker.state().networks).toEqual([])
    expect(volumes()).toEqual(['cache', 'data'])
    expect(ok(shop, ['up']).json?.result.change).toBe('started')
    // Ctrl-C during a teardown step ends that step before cockpit exits, so nothing keeps stopping
    // or deleting behind the next command.
    shop.docker.blockStop()
    const down = spawn('./node_modules/.bin/cockpit', ['down', '--config', 'cockpit.toml', '--json'], { cwd: shop.root, env: shop.env, stdio: 'ignore' })
    const exited = once(down, 'exit')
    while (shop.docker.blockedStopPid() === undefined) await new Promise((resolve) => setTimeout(resolve, 50))
    down.kill('SIGINT')
    const [code] = await exited
    expect(code).toBe(2)
    expect(() => process.kill(shop.docker.blockedStopPid()!, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
    ok(shop, ['down'])
}, JOURNEY_TIMEOUT)

it('gives two checkouts of one product their own ports and stacks, and neither can stop the other', () => {
    const machine = createMachine('laptop')
    const first = createProduct('first', { machine })
    bringUp(first)
    first.git('add', '--all')
    first.git('commit', '--quiet', '--message', 'Adopt cockpit')
    const second = cloneProduct(first, 'second', machine)
    ok(second, ['sync'])

    const firstUp = ok(first, ['up']).json?.result
    const secondUp = ok(second, ['up']).json?.result
    expect(secondUp.stackId).not.toBe(firstUp.stackId)
    expect(secondUp.ports.APP_PORT).not.toBe(firstUp.ports.APP_PORT)
    ok(first, ['preflight'])
    ok(second, ['preflight'])

    const owned = (stackId: string) => new Set(machine.docker.state().containers
        .filter((container) => container.Config.Labels['dev.b0dea.cockpit.stack-id'] === stackId).map((container) => container.Id))
    const firstContainers = owned(firstUp.stackId)
    const secondContainers = owned(secondUp.stackId)
    const before = machine.docker.calls().length
    ok(second, ['down'])
    // Teardown names what it removes by id, and only what carries this stack's label.
    const removed = removals(machine.docker.calls().slice(before)).filter((call) => call.includes('container'))
        .flatMap((call) => call.slice(call.indexOf('rm') + 1).filter((arg) => !arg.startsWith('-')))
    expect([...new Set(removed)].sort()).toEqual([...secondContainers].sort())
    expect(owned(secondUp.stackId).size).toBe(0)
    expect(owned(firstUp.stackId)).toEqual(firstContainers)
    expect(ok(first, ['ps']).json?.result.services).toEqual([expect.objectContaining({ state: 'running' })])
    ok(first, ['preflight'])
    ok(first, ['down'])
}, JOURNEY_TIMEOUT)

it('gives every stage the leased ports of a stack this checkout holds, and leases none for a stage that runs without one', () => {
    const shop = createProduct('lease', { files: { 'test.mjs': "import { writeFileSync } from 'node:fs'\nwriteFileSync(process.env.TMPDIR + '/port.txt', `${process.env.APP_PORT ?? 'unset'} ${process.env.APP_DIR}`)\n" } })
    bringUp(shop)
    // Written outside the checkout, which a stage that changes it would void.
    const recorded = () => readFileSync(join(shop.env.TMPDIR!, 'port.txt'), 'utf8')
    ok(shop, ['test-run', '--gate', 'unit'])
    expect(recorded()).toBe(`unset ${join(shop.root, 'app')}`)
    expect(shop.docker.calls().filter((argv) => argv.includes('up'))).toEqual([])

    const leased = ok(shop, ['up']).json?.result.ports.APP_PORT
    expect(ok(shop, ['test-run', '--gate', 'unit']).json?.result).toMatchObject({ verdict: 'PASS' })
    expect(recorded()).toBe(`${leased} ${join(shop.root, 'app')}`)
    ok(shop, ['sleep'])
}, JOURNEY_TIMEOUT)

it('tells a script the leased ports and the checkout that serves each sibling, and nothing where no stack is held', () => {
    // The script a team already has: it evaluates the lines, and stops where there is no stack rather than reach the base ports.
    const shop = createProduct('script', { files: {
        'scripts/show.sh': 'set -eu\nstack="$(npx --no cockpit env stack --config cockpit.toml)"\neval "$stack"\nprintf "%s %s" "$APP_PORT" "$APP_DIR"\n',
        'compose.yml': PRODUCT_FILES['compose.yml']!.replace('./app:/app', '${APP_DIR}:/app'),
        '.gitignore': 'node_modules/\napp/\n', 'app/AGENTS.md': null, 'app/CLAUDE.md': null } })
    const app = join(shop.root, 'app')
    for (const path of ['app/AGENTS.md', 'app/CLAUDE.md'] as const) shop.write(path, PRODUCT_FILES[path]!)
    shop.git('init', '--quiet', '--initial-branch=main', app)
    shop.git('-C', app, 'add', '--all')
    shop.git('-C', app, 'commit', '--quiet', '--message', 'App')
    // A path no shell reads as one word unless it is quoted.
    const feature = join(app, ".worktrees/it's a feature")
    shop.git('-C', app, 'worktree', 'add', '--quiet', '-b', 'feature', feature)
    bringUp(shop)
    const script = () => spawnSync('sh', ['scripts/show.sh'], { cwd: shop.root, env: shop.env, encoding: 'utf8' })
    expect(shop.cockpit(['env', 'stack']).errors).toEqual(['EVIDENCE_UNAVAILABLE'])
    expect(shop.cockpit(['env', 'siblings'], { json: false }).stdout).toBe(`export APP_DIR='${app}'\n`)
    expect(script()).toMatchObject({ status: 2, stdout: '' })

    ok(shop, ['use', 'app', feature])
    // The session that started the stack ends while an up run beside it still holds the stack, which the script then finds.
    const started = shop.cockpit(['session', '--config', 'cockpit.toml', '--', 'sh', '-c',
        'printf "%s %s" "$APP_PORT" "$APP_DIR"; env -u COCKPIT_SESSION_ID -u COCKPIT_SESSION_PROCESS npx --no cockpit up --config cockpit.toml --json > "$TMPDIR/up.json"'], { json: false, config: false })
    const { result } = JSON.parse(readFileSync(join(shop.env.TMPDIR!, 'up.json'), 'utf8'))
    const leased = result.ports.APP_PORT
    expect(started.stdout).toContain(`${leased} ${feature}`)
    expect(script()).toMatchObject({ status: 0, stdout: `${leased} ${feature}` })
    expect(ok(shop, ['env', 'stack']).json?.result.variables).toMatchObject({ COCKPIT_COMPOSE_PROJECT: result.project, APP_PORT: String(leased), APP_DIR: feature, COCKPIT_ENTRYPOINT_APP_PORT: `http://127.0.0.1:${leased}/` })
    // A shell that evaluated the lines of a stack with more profiles forgets them.
    expect(shop.cockpit(['env', 'stack'], { json: false, env: { COCKPIT_PROFILE_OLD: 'old' } }).stdout).toMatch(/^unset COCKPIT_PROFILE_OLD\nexport /)
    // The running stack still mounts the worktree; the lines stay clean and the warning goes beside them.
    ok(shop, ['use', 'app', '--clear'])
    expect(script()).toMatchObject({ status: 0, stdout: `${leased} ${app}`, stderr: expect.stringContaining('STACK_INPUTS_CHANGED') })
    ok(shop, ['down'])
    expect(script()).toMatchObject({ status: 2, stdout: '' })
}, JOURNEY_TIMEOUT)

it('prepares what no template can hold in the setup of every checkout, and leaves a changed command for a person', () => {
    const shop = createProduct('prepared', { files: {
        // Rerun by every setup: it keeps what is there, reads the sibling and prints a value nothing may repeat.
        'prepare.sh': 'set -eu\necho synthetic-resolved-value\nmkdir -p env/.secrets\ntest -s env/.secrets/derived.env || printf "FROM_SIBLING=%s\\n" "$(cat "$APP_DIR/key.txt")" > env/.secrets/derived.env\n',
        'app/key.txt': 'synthetic-key\n' } })
    const declared = shop.read('cockpit.toml').replace('[environment]\n', '[environment]\nenv_files = ["env/.secrets/derived.env"]\nprepare = { argv = ["sh", "prepare.sh"], timeout_seconds = 30 }\n')
    shop.write('cockpit.toml', declared)
    const missing = shop.cockpit(['up'])
    expect(missing.errors, explain(missing)).not.toEqual([])
    const setup = ok(shop, ['setup'])
    expect(setup.json?.result.prepared).toBe(true)
    expect(setup.stdout + setup.stderr).not.toContain('synthetic-resolved-value')
    expect(shop.read('env/.secrets/derived.env')).toBe('FROM_SIBLING=synthetic-key\n')
    bringUp(shop)
    shop.write('env/.secrets/derived.env', 'FROM_SIBLING=kept\n')
    ok(shop, ['setup'])
    expect(shop.read('env/.secrets/derived.env')).toBe('FROM_SIBLING=kept\n')

    // What it wrote to stderr says why it failed; an agent's edit of the command waits for a person at sync.
    shop.write('prepare.sh', 'echo synthetic-resolved-value; echo "no key pair tool" >&2; exit 3\n')
    const failed = shop.cockpit(['setup'])
    expect(failed.errors).toEqual(['SETUP_PREPARE_FAILED'])
    expect(explain(failed)).toMatch(/exited with status 3\. Its stderr ended: no key pair tool/)
    expect(failed.stdout + failed.stderr).not.toContain('synthetic-resolved-value')
    shop.write('cockpit.toml', declared.replace('"prepare.sh"]', '"other.sh"]'))
    shop.write('other.sh', 'touch ran\n')
    expect(shop.cockpit(['setup']).errors).toEqual(['GUARD_CONFIG_WIDENED'])
    shop.write('cockpit.toml', declared.replace(/^prepare = .*\n/m, ''))
    expect(shop.cockpit(['setup']).errors).toEqual(['GUARD_CONFIG_WIDENED'])
    expect(existsSync(join(shop.root, 'ran'))).toBe(false)
}, JOURNEY_TIMEOUT)

it('names the commit of each repository it tested, and says when the running stack predates what it tests', () => {
    // The app is a repository of its own, as a product of several has them.
    const shop = createProduct('tested', { files: { '.gitignore': 'node_modules/\napp/\n', 'app/AGENTS.md': null, 'app/CLAUDE.md': null } })
    const app = join(shop.root, 'app')
    for (const path of ['app/AGENTS.md', 'app/CLAUDE.md'] as const) shop.write(path, PRODUCT_FILES[path]!)
    shop.write('app/package-lock.json', '{}\n')
    shop.git('init', '--quiet', '--initial-branch=main', app)
    bringUp(shop)
    for (const root of [shop.root, app]) {
        shop.git('-C', root, 'add', '--all')
        shop.git('-C', root, 'commit', '--quiet', '--message', 'Adopt cockpit')
    }
    const head = (root: string) => shop.git('-C', root, 'rev-parse', 'HEAD').trim()
    const gate = (id: string) => ok(shop, ['test-run', '--gate', id]).json
    ok(shop, ['up'])
    expect(gate('all')).toMatchObject({ diagnostics: [], result: { verdict: 'PASS', tested: [
        { repository: 'shop', commit: head(shop.root), uncommittedFiles: 0 }, { repository: 'siblings/app', commit: head(app), uncommittedFiles: 0 }] } })

    // Editing the code a bind mount serves is the normal loop: it is reported and costs nothing.
    shop.write('app/index.js', "console.log('edited')\n")
    expect(gate('all')).toMatchObject({ diagnostics: [], result: { verdict: 'PASS', tested: [{ uncommittedFiles: 0 }, { uncommittedFiles: 1 }] } })

    shop.write('app/package-lock.json', '{"lockfileVersion":3}\n')
    const stale = expect.objectContaining({ severity: 'warning', code: 'STACK_INPUTS_CHANGED', message: expect.stringContaining('package-lock.json') })
    expect(gate('all')).toMatchObject({ diagnostics: [stale], result: { verdict: 'PASS' } })
    // A gate that uses no stack says nothing about one.
    expect(gate('unit')?.diagnostics).toEqual([])

    // Another checkout than the one mounted cannot be tested through this stack, and the warning says why.
    const feature = join(app, '.worktrees', 'feature')
    shop.git('-C', app, 'worktree', 'add', '--quiet', '-b', 'feature', feature)
    ok(shop, ['use', 'app', feature])
    const moved = shop.cockpit(['test-run', '--gate', 'all'])
    expect(moved.json?.result.verdict).toBe('DEGRADED')
    expect(moved.json?.diagnostics).toContainEqual(expect.objectContaining({ code: 'STACK_INPUTS_CHANGED', message: expect.stringContaining('it is now served from') }))
}, JOURNEY_TIMEOUT)

it('saves what a failing stage printed and shows where and its last lines, without dumping a passing one', () => {
    const lines = Array.from({ length: 60 }, (_, index) => `line ${index + 1}`).join('\n')
    const shop = createProduct('failing', { files: { 'test.mjs': `console.log(${JSON.stringify(lines)})\nconsole.error('FAIL lists products')\nprocess.exit(1)\n` } })
    bringUp(shop)
    const failing = shop.cockpit(['test-run', '--gate', 'unit'])
    const output = failing.json?.result.observations[0].output
    expect(output.tail).toHaveLength(40)
    expect(output.tail.at(-1)).toBe('FAIL lists products')
    expect(output.path).toMatch(/\.cockpit\/local\/test-run-unit-unit$/)
    expect(shop.read('.cockpit/local/test-run-unit-unit')).toContain('line 1\n')
    expect(shop.git('status', '--porcelain', '--', '.cockpit/local')).toBe('')
    const human = shop.cockpit(['test-run', '--gate', 'unit'], { json: false })
    expect(human.stdout).toContain(output.path)
    expect(human.stdout).toContain('FAIL lists products')
    expect(human.stdout).not.toContain('line 1\n')

    shop.write('test.mjs', "console.log('1 test passed')\n")
    expect(ok(shop, ['test-run', '--gate', 'unit']).json?.result.observations[0]).not.toHaveProperty('output')
}, JOURNEY_TIMEOUT)

// Ten services whose health checks each take seconds made a sleeping stack a minute's wait, although most depend on nothing.
it('starts services that wait for nothing together, and the ones that depend on them after', () => {
    const service = (name: string, dependsOn = '') => `  ${name}:
    image: node:22-alpine
    command: ["sh", "-c", "echo ${name}; while :; do sleep 3600; done"]
    healthcheck: { test: ["CMD", "true"], interval: 1s }
${dependsOn}`
    const shop = createProduct('together', { files: { 'compose.yml': PRODUCT_FILES['compose.yml']!
        .replace('services:\n', `services:\n${service('db')}${service('mail')}${service('web', '    depends_on: { app: { condition: service_healthy } }\n')}${service('worker', '    depends_on: { db: { condition: service_healthy } }\n')}`) } })
    bringUp(shop)
    const started = () => shop.docker.calls().filter((argv) => argv.includes('up') && !argv.includes('--wait'))
        .map((argv) => argv.slice(argv.indexOf('--no-deps') + 1))
    expect(ok(shop, ['up']).json?.result.change).toBe('started')
    expect(started()).toEqual([['app', 'db', 'mail'], ['web', 'worker']])
    ok(shop, ['preflight'])
    ok(shop, ['sleep'])
    expect(ok(shop, ['up']).json?.result.change).toBe('started')
    expect(started()).toHaveLength(4)
    ok(shop, ['down'])
}, JOURNEY_TIMEOUT)
