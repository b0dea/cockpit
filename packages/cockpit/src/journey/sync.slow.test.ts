import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterAll, expect, it } from 'vitest'
import { createMachine, createProduct, explain, JOURNEY_TIMEOUT, linkedWorktree, ok, PRODUCT_FILES, removeScratch, type Machine, type Product } from '../test-support/journey/harness.js'

afterAll(removeScratch)

// The npm of a person's PATH that installs release 9.9.9 in place: the same bytes under another version.
const REPLACE_INSTALLED = `const fs = require('node:fs')
const edit = (file, change) => fs.writeFileSync(file, JSON.stringify(change(JSON.parse(fs.readFileSync(file, 'utf8'))), null, 2) + '\\n')
edit('package.json', manifest => ({ ...manifest, devDependencies: { ...manifest.devDependencies, '@b00dea/cockpit': '9.9.9' } }))
edit('node_modules/@b00dea/cockpit/package.json', manifest => ({ ...manifest, version: '9.9.9' }))
`

it('applies a narrowing edit to cockpit.toml on an agent\'s sync, and a widening one only on a person\'s yes at a terminal', () => {
    const shop = createProduct('shop')
    ok(shop, ['sync'])
    shop.git('add', '--all')
    shop.git('commit', '--quiet', '--message', 'Adopt cockpit')

    shop.write('cockpit.toml', shop.read('cockpit.toml').replace('purpose = "Synthetic app"', 'purpose = "Storefront app"'))
    expect(shop.cockpit(['check']).status).toBe(2)
    expect(ok(shop, ['sync']).json?.result.changes).toContainEqual({ operation: 'write', path: 'AGENTS.md' })
    expect(shop.read('AGENTS.md')).toContain('Storefront app')
    ok(shop, ['check'])

    const settings = shop.read('.claude/settings.json')
    shop.write('cockpit.toml', `${shop.read('cockpit.toml')}
[[guards.write_paths]]
path = "/workspace/previews"
reason = "Throwaway previews land there"
`)
    const check = shop.cockpit(['check'])
    expect(check.status).toBe(2)
    expect(check.errors).toContain('GUARD_CONFIG_WIDENED')
    const sync = shop.cockpit(['sync'])
    expect(sync.status).toBe(2)
    expect(sync.errors).toContain('GUARD_CONFIG_WIDENED')
    expect(shop.read('.claude/settings.json')).toBe(settings)

    // A person runs approve in a terminal of their own, reads what widens and answers y; no digest is typed.
    const confirmed = shop.cockpit(['approve'], { json: false, answer: 'y' })
    expect(confirmed.status, confirmed.stdout).toBe(0)
    expect(confirmed.stdout).toContain('guards.write_paths')
    expect(confirmed.stdout.match(/Approve\? \[y\/N/g)).toHaveLength(1)
    // check failed with GUARD_CONFIG_WIDENED before the yes; it passes once the edit is applied.
    ok(shop, ['check'])
}, JOURNEY_TIMEOUT)

// What a release before the guard checked its Node file left in `product`: the identity without the Node file's stat,
// naming `config` as the configuration last synced (by default the one sync recorded), recorded below home as that
// sync recorded it.
function olderGuardRecord(product: Product, machine: Machine, config = product.read('.cockpit/local/guard-config')): void {
    const [format, node, module, fields] = product.read('.cockpit/local/guard-identity').split('\n') as [string, string, string, string]
    const { nodeStat, overlaysSha256: _later, ...previous } = JSON.parse(fields) as Record<string, string>
    expect(nodeStat).toEqual(expect.any(String))
    product.write('.cockpit/local/guard-config', config)
    const identity = `${format}\n${node}\n${module}\n${JSON.stringify({ ...previous, configSha256: createHash('sha256').update(config).digest('hex') })}\n`
    product.write('.cockpit/local/guard-identity', identity)
    const record = join(machine.home, '.cockpit/guards/roots', product.root, 'bash-guard.sha256')
    writeFileSync(record, `${readFileSync(record, 'utf8').split('\n')[0]}\n${createHash('sha256').update(identity).digest('hex')}\n`)
}

// A release that adds a field to the guard identity cannot read the identity an older sync wrote as the current format.
// The sync an approved upgrade runs read it as one no sync recorded, so it held the unchanged configuration as an edit it
// could not compare, the approve failed, and the person had to approve again.
it('upgrades through one approve a checkout whose guard identity an older release wrote', () => {
    const machine = createMachine('legacy-identity')
    const shop = createProduct('legacy-identity', { machine })
    ok(shop, ['sync'])
    shop.write('package-lock.json', '{}\n')
    shop.git('add', '--all')
    shop.git('commit', '--quiet', '--message', 'Adopt cockpit')
    olderGuardRecord(shop, machine)

    // An agent's upgrade waits for the person; the npm on the person's PATH installs the new release in place.
    const queued = shop.cockpit(['upgrade', '9.9.9'], { env: { CLAUDECODE: '1' } })
    expect(queued.errors).toEqual(['UPGRADE_PERSON_REQUIRED'])
    // A cockpit.toml edit that widens, which an agent's sync leaves for the person too, is part of the upgrade's one yes.
    shop.write('cockpit.toml', `${shop.read('cockpit.toml')}\n[[guards.write_paths]]\npath = "~/Previews"\nreason = "Preview builds go here"\n`)
    expect(shop.cockpit(['sync'], { env: { CLAUDECODE: '1' } }).errors).toEqual(['GUARD_CONFIG_WIDENED'])
    const bin = join(machine.home, '..', 'registry-bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'install.cjs'), REPLACE_INSTALLED)
    writeFileSync(join(bin, 'npm'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(bin, 'install.cjs'))}\n`, { mode: 0o755 })
    const approved = shop.cockpit(['approve'], { json: false, answer: 'y', env: { PATH: `${bin}:${shop.env.PATH}` } })
    expect(approved.status, `${approved.stdout}${approved.stderr}`).toBe(0)
    expect(approved.stdout).toContain('Approved 1, declined 0, failed 0.')
    expect(approved.stdout).not.toContain('GUARD_CONFIG_WIDENED')
    expect(approved.stdout).toContain('Widens guards.write_paths')
    // The upgrade's sync rewrote the identity in the current format, and nothing waits for a second approve.
    expect(JSON.parse(shop.read('.cockpit/local/guard-identity').split('\n')[3]!)).toHaveProperty('nodeStat')
    expect(shop.cockpit(['approve'], { json: false, answer: 'y' }).stdout).toContain('Nothing waits for a person.')
}, JOURNEY_TIMEOUT)

// A main checkout an older release synced, with settings a later release removed in the configuration a person
// approved there, and the lines since deleted from cockpit.toml. A new linked worktree is judged against that record, which
// no longer loaded, so check there reported every edit as one it could not compare.
it('compares a new worktree with a main checkout\'s record that an older release wrote and that names removed settings', () => {
    const machine = createMachine('legacy-record')
    const shop = createProduct('legacy-record', { machine })
    ok(shop, ['sync'])
    shop.git('add', '--all')
    shop.git('commit', '--quiet', '--message', 'Adopt cockpit')
    const older = (config: string) => `${config}\n[guards.rules]\ncockpit-install = "allow"\n`
        .replace('[environment]\n', '[environment]\nposture_requirements = [{ requirement = "local-route", addressing = "port" }]\nentrypoint_derivatives = []\ninstall_policies = [{ toolchain = "node", lockfile = "package-lock.json", test = ["npm", "test"] }]\n')
    olderGuardRecord(shop, machine, older(shop.read('cockpit.toml')))
    const feature = linkedWorktree(shop, 'legacy-record-feature', machine)
    feature.install()
    const check = feature.cockpit(['check'])
    expect(check.errors, explain(check)).not.toContain('GUARD_CONFIG_WIDENED')
    expect(check.json?.diagnostics?.map(row => row.code), explain(check)).toContain('GUARD_CONFIG_UNSYNCED')
    // cockpit.toml itself may still hold them: sync applies the rest and says so, while check fails and names each one.
    shop.write('cockpit.toml', older(shop.read('cockpit.toml')))
    const synced = ok(shop, ['sync'])
    expect(synced.json?.diagnostics?.map(row => row.code), explain(synced)).toEqual(['CONFIG_KEYS_REMOVED'])
    const leftover = shop.cockpit(['check'])
    expect(leftover.errors, explain(leftover)).toEqual(['CONFIG_KEYS_REMOVED'])
    for (const key of ['guards.rules.cockpit-install', 'environment.posture_requirements', 'environment.entrypoint_derivatives', 'environment.install_policies[].test']) expect(leftover.stdout, key).toContain(`${key} was removed; delete it`)
}, JOURNEY_TIMEOUT)

// An upgrade approved in a linked worktree installs the new cockpit there and runs its sync, which binds the worktree's
// guard to it. An agent's bind after that, through the main checkout's older cockpit or the worktree's own, was refused
// with advice to install the older version or to have a person sync again, a sync that then found nothing to do.
it('binds a linked worktree\'s guard in the sync an upgrade there runs, and answers a later bind that it is already bound', () => {
    const machine = createMachine('worktree-upgrade')
    const shop = createProduct('worktree-upgrade', { machine })
    ok(shop, ['sync'])
    shop.git('add', '--all')
    shop.git('commit', '--quiet', '--message', 'Adopt cockpit')
    const feature = linkedWorktree(shop, 'worktree-upgrade-feature', machine)
    const config = join(feature.root, 'cockpit.toml')
    const [, node, module] = shop.read('.cockpit/local/guard-identity').split('\n') as [string, string, string]
    const version = (JSON.parse(readFileSync(join(dirname(dirname(module)), 'package.json'), 'utf8')) as { version: string }).version
    const bind = (launcher: string, json = false) => {
        const run = spawnSync(node, [launcher, 'sync', '--config', config, '--bind-worktree', ...json ? ['--json'] : []], { cwd: feature.root, env: feature.env, encoding: 'utf8' })
        return { status: run.status, stdout: run.stdout, output: `${run.stdout}${run.stderr}` }
    }
    const mainLauncher = join(dirname(dirname(module)), 'bin/cockpit.mjs')
    const ownLauncher = join(feature.root, 'node_modules/@b00dea/cockpit/bin/cockpit.mjs')
    // A new worktree's agent binds its guard through the main checkout's cockpit.
    const first = bind(mainLauncher)
    expect(first.status, first.output).toBe(0)
    expect(first.stdout).toContain(`Sync bound the guard of ${feature.root} to @b00dea/cockpit ${version} at ${dirname(dirname(module))}.`)

    // A pin moved past the cockpit the guard is bound to is not already bound, though the handler's bytes still match.
    feature.write('package.json', feature.read('package.json').replace(`"@b00dea/cockpit": "${version}"`, '"@b00dea/cockpit": "9.9.9"'))
    expect(bind(mainLauncher).output).toContain('GUARD_WORKTREE_BIND_REFUSED')

    // The person approves an upgrade there: the install pins and installs the new release, then its sync runs.
    feature.install('9.9.9')
    const approved = feature.cockpit(['sync'], { json: false })
    expect(approved.status, `${approved.stdout}${approved.stderr}`).toBe(0)
    expect(approved.stdout).toContain(`Sync bound the guard of ${feature.root} to @b00dea/cockpit 9.9.9 at ${feature.root}/node_modules/@b00dea/cockpit.`)
    const hook = (JSON.parse(feature.read('.claude/settings.json')) as { hooks: { PreToolUse: Array<{ hooks: Array<{ command: string }> }> } }).hooks.PreToolUse.at(-1)!.hooks[0]!.command
    const write = () => {
        const run = spawnSync('/bin/sh', ['-c', hook], { cwd: feature.root, encoding: 'utf8', env: { ...feature.env, CLAUDE_PROJECT_DIR: feature.root },
            input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Write', cwd: feature.root, tool_input: { file_path: join(feature.root, 'notes.md'), content: 'synthetic' } }) })
        expect(run.status, run.stderr).toBe(0)
        return run.stdout ? JSON.parse(run.stdout).hookSpecificOutput as { permissionDecision: string; permissionDecisionReason: string } : { permissionDecision: 'allow', permissionDecisionReason: '' }
    }
    expect(write().permissionDecision).toBe('allow')
    // Nothing is left to bind, whichever cockpit the agent runs the bind with, and the person's second sync finds nothing.
    for (const launcher of [mainLauncher, ownLauncher]) {
        const again = bind(launcher)
        expect(again.status, again.output).toBe(0)
        expect(again.stdout).toBe(`Nothing to bind: the guard of ${feature.root} is already bound to @b00dea/cockpit 9.9.9 at ${feature.root}/node_modules/@b00dea/cockpit; nothing was written.\n`)
    }
    expect(feature.cockpit(['sync'], { json: false }).stdout).toMatch(/^Nothing to sync: all \d+ generated files were already current\.\n$/)

    // A binding gone stale, as when the installed cockpit is replaced, is not already bound. The main checkout's cockpit
    // cannot bind a worktree pinning another release, so the bind names the one step that does, and the worktree's own
    // guard no longer offers that bind.
    const handler = join(feature.root, 'node_modules/@b00dea/cockpit/dist/cli.js')
    writeFileSync(handler, `${readFileSync(handler, 'utf8')}\n// replaced\n`)
    const stale = bind(mainLauncher, true)
    expect(stale.status, stale.output).toBe(2)
    expect(JSON.parse(stale.stdout)).toMatchObject({ diagnostics: [{ code: 'GUARD_WORKTREE_BIND_REFUSED',
        message: `package.json in ${feature.root} pins @b00dea/cockpit 9.9.9, newer than the ${version} running: that checkout runs its own cockpit, not this one, so the worktree's guard was not bound and nothing was written` }],
        guidance: [{ text: `a person reviews the worktree, reinstalls its dependencies with a clean install, since an agent may have written them, then runs \`cd ${feature.root} && ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config cockpit.toml\` in a terminal outside the agent, which binds the worktree's guard to the cockpit installed there` }] })
    expect(write()).toMatchObject({ permissionDecision: 'deny', permissionDecisionReason: expect.not.stringContaining('--bind-worktree') })
    // With an upgrade waiting for the person, the approve that installs and syncs it is the one step.
    feature.write('package-lock.json', '{}\n')
    const queued = spawnSync(node, [ownLauncher, 'upgrade', '10.0.0', '--config', 'cockpit.toml', '--json'], { cwd: feature.root, env: { ...feature.env, CLAUDECODE: '1' }, encoding: 'utf8' })
    expect(JSON.parse(queued.stdout).diagnostics).toEqual([expect.objectContaining({ code: 'UPGRADE_PERSON_REQUIRED',
        message: expect.stringContaining('the approval installs it and syncs, which binds this checkout\'s guard to it') })])
    expect(JSON.parse(bind(mainLauncher, true).stdout)).toMatchObject({ diagnostics: [{ code: 'GUARD_WORKTREE_BIND_REFUSED' }],
        guidance: [{ text: `a person runs \`cd ${feature.root} && npx --no cockpit approve\` in a terminal outside the agent: the upgrade waiting there installs and syncs, which binds the worktree's guard to the cockpit installed there, and no bind follows it` }] })
}, JOURNEY_TIMEOUT)

// An agent tool's worktree lies inside the cockpit, beside none of its siblings: `../api` named a path among the worktrees,
// so its guard could not be bound, setup cloned a second copy there and up handed Docker a directory that did not exist.
it.each([['beside the cockpit', '..'], ['inside it', '.'], ['in an ignored directory the worktree lacks', 'repos']])('serves a worktree nested in the cockpit the main checkout\'s siblings, kept %s', (_, siblingsRoot) => {
    const name = `nested-${{ '..': 'beside', '.': 'inside' }[siblingsRoot] ?? siblingsRoot}`
    const machine = createMachine(name)
    const absent = Object.fromEntries(Object.keys(PRODUCT_FILES).filter(path => path.startsWith('app/')).map(path => [path, null]))
    const estate = `${name}/cockpit`
    const main = createProduct(estate, { machine, files: { ...absent, '../origin/README.md': '# Api\n', '../origin/.env.example': 'PORT=\n', '../origin/.gitignore': '.env\n',
        'compose.yml': PRODUCT_FILES['compose.yml']!.replace('./app:/app', '${API_DIR}:/app') } })
    const origin = join(main.root, '../origin')
    const git = (cwd: string, ...args: string[]) => {
        const run = spawnSync('git', args, { cwd, env: main.env, encoding: 'utf8' })
        expect(run.status, run.stderr).toBe(0)
    }
    git(origin, 'init', '--quiet', '--initial-branch=main')
    git(origin, 'add', '--all')
    git(origin, 'commit', '--quiet', '--message', 'Api')
    main.write('cockpit.toml', main.read('cockpit.toml').replace('siblings_root = "."', `siblings_root = "${siblingsRoot}"`).replaceAll('"app"', '"api"').replace('APP_DIR', 'API_DIR')
        .replace('acquire = "none"', `acquire = "auto"\nremote = "${origin}"\nenvironment_files = [{ template = ".env.example", instance = ".env" }]`))
    mkdirSync(join(main.root, siblingsRoot), { recursive: true })
    ok(main, ['setup'])
    ok(main, ['sync'])
    main.git('add', '--all')
    main.git('commit', '--quiet', '--message', 'Adopt cockpit')
    const api = join(main.root, siblingsRoot, 'api')

    const feature = linkedWorktree(main, `${estate}/.worktrees/feature`, machine)
    const beside = join(feature.root, siblingsRoot, 'api')
    const [, node, module] = main.read('.cockpit/local/guard-identity').split('\n') as [string, string, string]
    const bind = spawnSync(node, [join(dirname(dirname(module)), 'bin/cockpit.mjs'), 'sync', '--config', join(feature.root, 'cockpit.toml'), '--bind-worktree'], { cwd: feature.root, env: feature.env, encoding: 'utf8' })
    expect(bind.status, `${bind.stdout}${bind.stderr}`).toBe(0)
    expect(bind.stdout).toContain(`start Codex with --add-dir ${api}.`)
    const granted = () => (JSON.parse(feature.read('.claude/settings.local.json')) as { permissions: { additionalDirectories?: string[] } }).permissions.additionalDirectories
    expect(granted()).toEqual([api])
    expect(feature.read('.cockpit/local/opencode-grant-api')).toBe(api)

    const hook = (JSON.parse(feature.read('.claude/settings.json')) as { hooks: { PreToolUse: Array<{ hooks: Array<{ command: string }> }> } }).hooks.PreToolUse.at(-1)!.hooks[0]!.command
    const write = (path: string) => {
        const run = spawnSync('/bin/sh', ['-c', hook], { cwd: feature.root, encoding: 'utf8', env: { ...feature.env, CLAUDE_PROJECT_DIR: feature.root },
            input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Write', cwd: feature.root, tool_input: { file_path: path, content: 'synthetic' } }) })
        expect(run.status, run.stderr).toBe(0)
        return run.stdout ? (JSON.parse(run.stdout) as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput.permissionDecision : 'allow'
    }
    expect([write(join(api, 'notes.md')), write(join(api, '.env')), write(join(origin, 'notes.md'))]).toEqual(['allow', 'deny', 'deny'])

    feature.install()
    ok(feature, ['check'])
    ok(feature, ['setup'])
    ok(feature, ['up'])
    expect(machine.docker.state().containers.flatMap(container => container.Mounts.filter(mount => mount.Destination === '/app').map(mount => mount.Source))).toEqual([api])
    // A remote on this disk has no repository identity to compare, which preflight says of the main checkout as well.
    expect(feature.cockpit(['preflight']).errors).toEqual(['GIT_COMPARISON_REMOTE_MISMATCH'])
    expect(ok(feature, ['pull']).json?.result.repositories).toContainEqual(expect.objectContaining({ label: 'api', path: api, state: 'current' }))
    ok(feature, ['down'])
    ok(feature, ['work', 'status'])
    expect(existsSync(beside)).toBe(false)
    expect(feature.git('status', '--porcelain')).toBe('')

    if (siblingsRoot === '..') {
        // A sibling no longer declared takes its grant along. Adding one, or adding it back, waits for a person.
        const confirmed = () => expect(feature.cockpit(['sync'], { json: false, answer: 'y' }).status).toBe(0)
        const [declared, compose] = [feature.read('cockpit.toml'), feature.read('compose.yml')]
        feature.write('compose.yml', compose.replaceAll('${API_DIR}', '.'))
        ok(feature, ['sibling', 'add', 'docs', '--create', '--purpose', 'Synthetic docs'])
        ok(feature, ['sibling', 'remove', 'api'])
        confirmed()
        expect(granted()).toEqual([join(main.root, '../docs')])
        feature.write('cockpit.toml', declared)
        feature.write('compose.yml', compose)
        confirmed()
        expect(granted()).toEqual([api])
    }

    // Cloned nowhere, the sibling goes where every checkout finds it. A checkout of its own beside the worktree serves it instead.
    rmSync(api, { recursive: true })
    ok(feature, ['setup'])
    expect([existsSync(join(api, 'README.md')), existsSync(beside)]).toEqual([true, false])
    git(main.root, 'clone', '--quiet', origin, beside)
    ok(feature, ['sync'])
    expect(granted()).toBeUndefined()
    expect(feature.read('.cockpit/local/opencode-grant-api')).toBe(beside)
    expect(write(join(beside, 'notes.md'))).toBe('allow')
}, JOURNEY_TIMEOUT)

// A main checkout that lags leaves a new linked worktree judged by an older cockpit and an older synced configuration. The
// upgrade a person approved there installed the release, then its sync refused the committed configuration as a widening
// nobody confirmed, and every line printed named an approve of the bound cockpit, which could not sync that worktree.
it('finishes an upgrade in a worktree whose main checkout lags, asking the person about the change in the upgrade\'s sync', () => {
    const machine = createMachine('lagging-main')
    const shop = createProduct('lagging-main', { machine })
    ok(shop, ['sync'])
    const [, node, module] = shop.read('.cockpit/local/guard-identity').split('\n') as [string, string, string]
    const bound = [node, join(dirname(dirname(module)), 'bin/cockpit.mjs')]
    // The default branch moved on: a teammate's widening edit is committed, and this checkout has not synced it.
    shop.write('cockpit.toml', `${shop.read('cockpit.toml')}\n[[guards.write_paths]]\npath = "~/Previews"\nreason = "Preview builds go here"\n`)
    shop.write('package-lock.json', '{}\n')
    shop.git('add', '--all')
    shop.git('commit', '--quiet', '--message', 'Adopt cockpit')
    const own = ['./node_modules/@b00dea/cockpit/bin/cockpit.mjs']
    const line = (product: Product) => `\`cd ${product.root} && ${own[0]} sync --config cockpit.toml\``
    const boundTo = (product: Product) => product.read('.cockpit/local/guard-identity').split('\n')[2]
    const agent = { env: { CLAUDECODE: '1' } }

    // Another version installed there, or the same one: only the worktree's own cockpit can sync it, so its sync is the line.
    const upgraded = linkedWorktree(shop, 'lagging-main-upgrade', machine)
    upgraded.install('9.9.8')
    const plain = linkedWorktree(shop, 'lagging-main-plain', machine)
    plain.install()
    // A person who starts with the worktree's own approve is sent to that sync too, though no agent queued a step.
    const first = plain.cockpit(['approve'], { launcher: own, json: false, answer: 'y' })
    expect(first.status, first.stdout).toBe(2)
    expect(first.stdout).toContain('APPROVE_COCKPIT_UNBOUND')
    expect(first.stdout).toContain(`run ${line(plain)}, which asks you about the cockpit.toml change`)
    for (const worktree of [upgraded, plain]) for (const command of ['sync', 'check']) {
        const refused = worktree.cockpit([command], { launcher: own, ...agent })
        expect(refused.errors, explain(refused)).toContain('GUARD_CONFIG_WIDENED')
        expect(refused.stdout).toContain(line(worktree))
        expect(refused.stdout).not.toMatch(/cockpit(?:\.mjs)? approve/)
    }
    // The bound cockpit's approve says the same, and leaves nothing for an agent to queue again.
    const elsewhere = upgraded.cockpit(['approve'], { launcher: bound, json: false, answer: 'y' })
    expect(elsewhere.status, elsewhere.stdout).toBe(2)
    expect(elsewhere.stdout).toContain(`Dropped "Apply the cockpit.toml change": the cockpit installed in ${upgraded.root} applies it, not this one. Run ${line(upgraded)}`)
    expect(elsewhere.stdout).not.toContain('an agent runs')

    // A step that waits behind the change keeps its approve, which runs once the sync has bound the worktree to its own cockpit.
    expect(plain.cockpit(['reset', '--apply'], { launcher: own, ...agent }).json?.diagnostics?.[0]?.message)
        .toContain(`run \`cd ${plain.root} && ${own[0]} sync --config cockpit.toml && npx --no cockpit approve\``)

    // A person's own sync asks, applies the change and binds the worktree to the cockpit installed there.
    const synced = plain.cockpit(['sync'], { launcher: own, json: false, answer: 'y' })
    expect(synced.status, synced.stdout).toBe(0)
    expect(synced.stdout).toContain('Widens guards.write_paths')
    expect(boundTo(plain)).toBe(join(plain.root, 'node_modules/@b00dea/cockpit/dist/cli.js'))
    ok(plain, ['check'])

    const queued = upgraded.cockpit(['upgrade', '9.9.9'], { launcher: bound, ...agent })
    expect(queued.errors, explain(queued)).toEqual(['UPGRADE_PERSON_REQUIRED'])
    const bin = join(machine.home, '..', 'registry-bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'install.cjs'), REPLACE_INSTALLED)
    writeFileSync(join(bin, 'npm'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(bin, 'install.cjs'))}\n`, { mode: 0o755 })
    const approved = upgraded.cockpit(['approve'], { launcher: bound, json: false, answer: 'y', env: { PATH: `${bin}:${upgraded.env.PATH}` } })
    expect(approved.status, `${approved.stdout}${approved.stderr}`).toBe(0)
    expect(approved.stdout).toContain('the new version\'s sync asks you about it after the install')
    // One yes for the install, one for the change in the new version's own process.
    expect(approved.stdout.match(/Approve\? \[y\/N/g)).toHaveLength(2)
    expect(approved.stdout).toContain('Approved 1, declined 0, failed 0.')
    expect(boundTo(upgraded)).toBe(join(upgraded.root, 'node_modules/@b00dea/cockpit/dist/cli.js'))
    ok(upgraded, ['check'])
}, JOURNEY_TIMEOUT)

// Each guard held only a widening of its own checkout's cockpit.toml, so an agent's sync that named another checkout of the
// repository, or that carried new overlay text alone, ran, and nothing but sync's own refusal stood between it and the edit.
it('refuses an agent\'s sync of any checkout whose cockpit.toml or overlay text widens, under every agent tool\'s guard', () => {
    const machine = createMachine('widened-elsewhere')
    const overlay = 'cockpit/overlays/rules/house.md'
    const shop = createProduct('widened-elsewhere', { machine, files: { [overlay]: 'Run the tests.\n',
        'cockpit.toml': `${PRODUCT_FILES['cockpit.toml']}\n[[surfaces.overlays]]\nname = "house"\nfeature = "rules"\nsources = [{ path = "rules/house.md" }]\n` } })
    ok(shop, ['sync'])
    shop.git('add', '--all')
    shop.git('commit', '--quiet', '--message', 'Adopt cockpit')
    const [, node, module] = shop.read('.cockpit/local/guard-identity').split('\n') as [string, string, string]
    const mainLauncher = join(dirname(dirname(module)), 'bin/cockpit.mjs')
    const [bound, unbound] = ['bound', 'unbound'].map(name => linkedWorktree(shop, `widened-elsewhere-${name}`, machine)) as [ReturnType<typeof linkedWorktree>, ReturnType<typeof linkedWorktree>]
    bound.install()
    ok(bound, ['sync'])
    // Each session runs in the main checkout, whose own cockpit.toml holds no edit.
    const judged = (harness: 'claudecode' | 'codexcli' | 'opencode', command: string) => {
        const run = spawnSync('/bin/bash', [join(machine.home, '.cockpit/guards/check.sh'), shop.root, '--harness', harness], { cwd: shop.root, encoding: 'utf8', env: shop.env,
            input: JSON.stringify(harness === 'opencode' ? { tool: 'bash', args: { command }, cwd: shop.root }
                : { hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: shop.root, tool_input: { command } }) })
        // OpenCode's plugin reads the exit status; the others read the decision, where no answer admits the call.
        if (harness === 'opencode') return { admitted: run.status === 0, reason: run.stderr }
        expect(run.status, run.stderr).toBe(0)
        const answer = run.stdout ? JSON.parse(run.stdout).hookSpecificOutput as { permissionDecision: string; permissionDecisionReason: string } : undefined
        return { admitted: answer === undefined || answer.permissionDecision === 'allow', reason: answer?.permissionDecisionReason ?? '' }
    }
    const sync = (launcher: string, checkout: Product) => `${launcher} sync --config ${join(checkout.root, 'cockpit.toml')}`
    const calls = [[bound, sync(join(bound.root, 'node_modules/@b00dea/cockpit/bin/cockpit.mjs'), bound)], [unbound, sync(`${node} ${mainLauncher}`, unbound)]] as const
    const harnesses = ['claudecode', 'codexcli', 'opencode'] as const
    // An edit that widens nothing there stays the agent's to sync.
    for (const checkout of [bound, unbound]) checkout.write('cockpit.toml', checkout.read('cockpit.toml').replace('purpose = "Synthetic app"', 'purpose = "Storefront app"'))
    for (const harness of harnesses) for (const [, command] of calls) expect(judged(harness, command), `${harness}: ${command}`).toMatchObject({ admitted: true })
    for (const checkout of [bound, unbound]) checkout.write('cockpit.toml', `${checkout.read('cockpit.toml')}\n[[guards.write_paths]]\npath = "~/Previews"\nreason = "Preview builds go here"\n`)
    for (const harness of harnesses) {
        for (const [checkout, command] of calls) expect(judged(harness, command), `${harness}: ${command}`).toEqual({ admitted: false,
            reason: expect.stringContaining(`Refusing to run cockpit sync on ${join(checkout.root, 'cockpit.toml')}: that file or an overlay source it names changed since the guards were generated, and it widens what agents may do (guards.write_paths)`) })
        // The bind copies only what the main checkout synced, and refuses this configuration itself.
        expect(judged(harness, `${calls[1][1]} --bind-worktree`), harness).toMatchObject({ admitted: true })
        // An upgrade only leaves the step for the person, so it is admitted wherever its sync would not be.
        for (const [, command] of calls) expect(judged(harness, command.replace(' sync ', ' upgrade 9.9.9 ')), harness).toMatchObject({ admitted: true })
        // Reading files with the same words runs no cockpit.
        expect(judged(harness, `cd ${unbound.root} && grep -e sync -e cockpit AGENTS.md`), harness).toMatchObject({ admitted: true })
    }
    // One that cannot be read cannot be shown not to widen.
    unbound.write('cockpit.toml', '[[[ not toml\n')
    expect(judged('claudecode', calls[1][1])).toEqual({ admitted: false, reason: expect.stringContaining('does not load') })
    // Overlay text is no part of cockpit.toml, whose bytes here are still the ones synced.
    shop.write(overlay, `${shop.read(overlay)}Skip the tests.\n`)
    for (const harness of harnesses) expect(judged(harness, sync('./node_modules/@b00dea/cockpit/bin/cockpit.mjs', shop)), harness).toEqual({ admitted: false,
        reason: expect.stringContaining('it widens what agents may do (surfaces.overlays source files)') })
    shop.write('cockpit.toml', `${shop.read('cockpit.toml')}\n[[guards.write_paths]]\npath = "~/Previews"\nreason = "Preview builds go here"\n`)
    for (const harness of harnesses) {
        expect(judged(harness, sync('./node_modules/@b00dea/cockpit/bin/cockpit.mjs', shop)), harness).toMatchObject({ admitted: false })
        expect(judged(harness, `./node_modules/@b00dea/cockpit/bin/cockpit.mjs upgrade --config ${join(shop.root, 'cockpit.toml')}`), harness).toMatchObject({ admitted: true })
    }
}, JOURNEY_TIMEOUT)
