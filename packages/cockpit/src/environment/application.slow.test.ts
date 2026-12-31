import { createHash } from 'node:crypto'
import { instanceName } from '../registry-derivation.js'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, constants, copyFileSync, cpSync, existsSync, renameSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, type Stats } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse, stringify } from 'smol-toml'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import * as generatedCurrentnessOwner from './generated-application/sync.js'
import { executeProbe } from '../environment-exec/execute.js'
import { fileFingerprint } from '../environment-exec/verified-digest.js'
import { claudeProjectKey } from '../guards/agent-homes.js'
import { evaluateGuard, GUARD_ROOT_PROTECTIONS, guardIdentity } from '../guards/evaluator.js'
import { parseGuardInput } from '../guards/invocation-parser.js'
import { encodeGuardLocalIdentity, GUARD_LOCAL_PATHS, parseGuardLocalIdentity, type GuardHandlerIdentity } from '../guards/local-identity.js'
import { shellPayload } from '../guards/fixtures/invocation-corpus.js'
import { writeGuardRecord } from '../guards/guard-record.js'
import { parseOwnershipManifest } from '../surfaces/ownership.js'
import { loadCockpitConfig } from '../config/load.js'
import { prepareGuardEvaluationPolicy, runGuardEvaluationApplication, type GuardEvaluationApplicationInput } from './application/guard.js'
import { observeSetupCheckout, observeSetupCheckoutFromFiles } from './setup-observation.js'
import { CockpitConfig } from '../schema.js'
import { createApplicationFixtureSupport } from '../../test-support/application-fixture.js'

const scratch: string[] = []
// A call the guard leaves to the agent tool's own permissions reaches the projection as a deferral.
const verdict = (judged: { decision: string; reason: string }) => judged.decision === 'defer' ? 'deferred' : judged.decision
const gitDirectory = mkdtempSync(join(tmpdir(), 'cockpit-application-git-'))
const gitCanonicalPath = join(gitDirectory, 'git-executable')
const gitInvocationPath = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
writeFileSync(gitCanonicalPath, `#!/bin/sh\nexec ${JSON.stringify(gitInvocationPath)} "$@"\n`, { mode: 0o700 })
const gitExecutable = {
    canonicalPath: gitCanonicalPath,
    invocationPath: gitInvocationPath,
    sha256: createHash('sha256').update(readFileSync(gitCanonicalPath)).digest('hex'),
    executionMode: 'verified-path' as const,
}

const installedGuardMutablePaths = [
    'cockpit.toml',
    '.cockpit/guards/bash-guard.sh',
    '.cockpit/generated-environment-ownership.json',
    '.cockpit/local/guard-identity',
    '.claude/settings.json',
    '.codex/hooks.json',
] as const
type InstalledGuardFixture = Readonly<{
    root: string
    configPath: string
    identity: GuardEvaluationApplicationInput['identity']
    snapshots: ReadonlyArray<Readonly<{ path: string; bytes: Buffer; mode: number }>>
}>
let sharedInstalledGuardRoot: string | undefined
let sharedInstalledGuard: InstalledGuardFixture | undefined
let installedGuardAttempt: Promise<InstalledGuardFixture> | undefined

function restoreInstalledGuardFixture(fixture: InstalledGuardFixture) {
    for (const snapshot of fixture.snapshots) {
        let current: Stats | undefined
        try {
            current = lstatSync(snapshot.path)
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
        if (!current?.isFile()) {
            rmSync(snapshot.path, { recursive: true, force: true })
            writeFileSync(snapshot.path, snapshot.bytes, { mode: snapshot.mode })
            continue
        }
        if (!readFileSync(snapshot.path).equals(snapshot.bytes)) writeFileSync(snapshot.path, snapshot.bytes)
        if ((current.mode & 0o7777) !== snapshot.mode) chmodSync(snapshot.path, snapshot.mode)
    }
    rmSync(join(fixture.root, 'registration.json'), { recursive: true, force: true })
}

// Sees each read of a guard file, and may answer in its place.
const anchoredReads = vi.hoisted(() => ({ observe: undefined as ((root: string, path: string, maxBytes: number) => { kind: 'complete'; bytes: Buffer } | undefined | void) | undefined }))
vi.mock('../bounded-read.js', async importOriginal => {
    const actual = await importOriginal<typeof import('../bounded-read.js')>()
    return { ...actual, readAnchoredBoundedFile: (...read: Parameters<typeof actual.readAnchoredBoundedFile>) =>
        anchoredReads.observe?.(...read) ?? actual.readAnchoredBoundedFile(...read) }
})

// Runs once the policy's roots and protected paths are recorded, before they are compared for the last time.
const policyConstruction = vi.hoisted(() => ({ during: undefined as (() => void) | undefined }))
vi.mock('../config/load.js', async importOriginal => {
    const actual = await importOriginal<typeof import('../config/load.js')>()
    return { ...actual, loadCockpitConfig: async (path: string) => {
        const during = policyConstruction.during
        policyConstruction.during = undefined
        during?.()
        return actual.loadCockpitConfig(path)
    } }
})

describe('guard policy construction', () => {
    it('refuses missing installed guard identity through the application boundary', async () => {
        expect(await runGuardEvaluationApplication({ identity: null, guardRoot: '/workspace/product', payload: {}, harness: 'claudecode', cwd: '/workspace/product' }, {
            loadConfig: loadCockpitConfig, observeCheckout: observeSetupCheckoutFromFiles, resolveGit: async () => ({ state: 'unavailable', reason: 'synthetic missing Git' }),
        })).toMatchObject({ decision: { decision: 'unavailable', reason: expect.any(String) }, diagnostics: [expect.objectContaining({ severity: 'error' })] })
    })

    it('keeps a literal configuration path as one argument in application recovery guidance', async () => {
        const base = mkdtempSync(join(tmpdir(), 'cockpit-guard-guidance-'))
        scratch.push(base)
        const createdRoot = join(base, "cock'pit$(printf injected); root")
        mkdirSync(createdRoot)
        const root = realpathSync(createdRoot)
        const configPath = join(root, 'cockpit.toml')
        writeFileSync(configPath, '')
        const launcher = join(root, 'node_modules/@b00dea/cockpit/bin/cockpit.mjs')
        mkdirSync(dirname(launcher), { recursive: true })
        mkdirSync(join(root, 'node_modules/@b00dea/cockpit/dist'))
        writeFileSync(join(root, 'node_modules/@b00dea/cockpit/dist/cli.js'), '')
        writeFileSync(launcher, '#!/bin/sh\nprintf "<%s>\\n" "$@"\n', { mode: 0o755 })
        const digest = '0'.repeat(64)
        const identity = {
            root, rootInode: '0', configPath, configSha256: digest,
            configInode: '0', overlaysSha256: digest, node: process.execPath, nodeSha256: digest,
            nodeFingerprint: 'synthetic', nodeStat: '1 1 1 1 1', module: join(base, 'other-cli.js'), moduleSha256: digest,
        }
        const result = await runGuardEvaluationApplication({ identity, guardRoot: root, payload: {}, harness: 'claudecode', cwd: root }, {
            loadConfig: loadCockpitConfig, observeCheckout: observeSetupCheckoutFromFiles,
            resolveGit: async () => ({ state: 'unavailable', reason: 'not reached' }),
        })
        const command = /run `([^`]+)` in a terminal/.exec(result.decision.reason)?.[1]
        expect(command, result.decision.reason).toBeDefined()
        const captured = spawnSync('/bin/bash', ['-c', command!], { encoding: 'utf8' })
        expect(captured).toMatchObject({ status: 0, stderr: '', stdout: `<sync>\n<--config>\n<${configPath}>\n` })
    })

    it('names a missing dash-prefixed configuration without claiming it can be restored from Git', async () => {
        const base = mkdtempSync(join(tmpdir(), 'cockpit-guard-restore-'))
        scratch.push(base)
        const createdRoot = join(base, "cock'pit root")
        mkdirSync(createdRoot)
        const root = realpathSync(createdRoot)
        const rootStatus = lstatSync(root)
        const configFile = "-cock'pit.toml"
        const configPath = join(root, configFile)
        const digest = '0'.repeat(64)
        const identity = {
            root, rootInode: String(rootStatus.ino), configPath, configSha256: digest,
            configInode: '0', overlaysSha256: digest, node: process.execPath, nodeSha256: digest,
            nodeFingerprint: 'synthetic', nodeStat: '1 1 1 1 1', module: realpathSync(fileURLToPath(new URL('../../dist/cli.js', import.meta.url))), moduleSha256: digest,
        }
        const result = await runGuardEvaluationApplication({ identity, guardRoot: root, payload: {}, harness: 'claudecode', cwd: root }, {
            loadConfig: loadCockpitConfig, observeCheckout: observeSetupCheckoutFromFiles,
            resolveGit: async () => ({ state: 'unavailable', reason: 'not reached' }),
        })
        expect(result.decision).toMatchObject({ decision: 'unavailable', reason: expect.stringContaining(`${configPath} is missing`) })
        expect(result.decision.reason).toContain('return to the intended configured checkout/worktree and branch')
        expect(result.decision.reason).toContain('preserve native guards')
        expect(result.decision.reason).not.toContain('git ')
        expect(result.decision.reason).not.toContain('sync --config')
    })
    async function observedPolicy(declared = true) {
        const { configPath } = fixture()
        const root = realpathSync(dirname(configPath))
        const source = CockpitConfig.parse(parse(readFileSync(new URL('../../../../fixtures/registries/generated-environment.toml', import.meta.url), 'utf8')))
        source.cockpit.name = 'synthetic-cockpit'
        source.cockpit.siblings_root = root
        if (!source.sibling[0].environment_files) throw new Error('guard fixture has no declared instance files')
        source.sibling[0].environment_files.push({ template: 'config/template.example', instance: 'config/runtime.env' })
        mkdirSync(join(root, 'app/config'), { recursive: true })
        writeFileSync(join(root, 'app/package-lock.json'), '{}')
        writeFileSync(configPath, stringify({ ...source, guards: { hosted_db_hosts: ['db.example.test'],
            deny: [{ contains: ['--environment', 'shared'], reason: 'Shared environments are human-operated.', fix: 'Use a local environment.' }],
            ...(declared ? { vendor_endpoint_hosts: ['api.vendor.example.test'] } : {}) } }))
        const loaded = await loadCockpitConfig(configPath)
        if (loaded.kind !== 'complete') throw new Error('guard fixture did not load')
        const checkout = await observeSetupCheckout({ source: loaded.result.source, cockpitName: loaded.result.config.cockpit.name,
            observedAt: new Date().toISOString(), env: { VENDOR_API_URL: 'https://environment.example.test' }, gitExecutable })
        expect(checkout.state).toBe('available')
        return { input: { configuration: loaded.result, checkout }, root, configPath }
    }

    async function createInstalledGuardFixture(): Promise<InstalledGuardFixture> {
        const { root, configPath } = await observedPolicy()
        const scratchIndex = scratch.findIndex(path => realpathSync(path) === root)
        if (scratchIndex < 0) throw new Error('installed guard fixture root was not registered for cleanup')
        scratch.splice(scratchIndex, 1)
        sharedInstalledGuardRoot = root
        mkdirSync(join(root, 'node_modules/@b00dea'), { recursive: true })
        symlinkSync(fileURLToPath(new URL('../../', import.meta.url)), join(root, 'node_modules/@b00dea/cockpit'))
        mkdirSync(join(root, 'fixtures'), { recursive: true })
        writeFileSync(join(root, 'fixtures/personas.json'), '[{"id":"synthetic"}]\n')
        expect(await generatedCurrentnessOwner.syncGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'complete' })
        const identity = parseGuardLocalIdentity(readFileSync(join(root, '.cockpit/local/guard-identity'), 'utf8'))!
        const fixture = Object.freeze({
            root,
            configPath: realpathSync(configPath),
            identity,
            snapshots: installedGuardMutablePaths.map(relativePath => {
                const path = join(root, relativePath)
                const stat = lstatSync(path)
                if (!stat.isFile()) throw new Error(`installed guard fixture path is not a file: ${relativePath}`)
                return Object.freeze({ path, bytes: readFileSync(path), mode: stat.mode & 0o7777 })
            }),
        })
        sharedInstalledGuard = fixture
        return fixture
    }

    async function installedGuardRequest() {
        installedGuardAttempt ??= createInstalledGuardFixture()
        const { root, configPath, identity: installedIdentity } = await installedGuardAttempt
        if (!sharedInstalledGuard) throw new Error('installed guard fixture initialization did not complete')
        restoreInstalledGuardFixture(sharedInstalledGuard)
        const identity = JSON.parse(JSON.stringify(installedIdentity)) as GuardEvaluationApplicationInput['identity']
        const request: GuardEvaluationApplicationInput = { identity, guardRoot: root, harness: 'claudecode', cwd: root,
            payload: { hook_event_name: 'PreToolUse', tool_name: 'Write', cwd: root, tool_input: { file_path: 'app/.env.example' } } }
        const adapters = { loadConfig: loadCockpitConfig, observeCheckout: observeSetupCheckoutFromFiles,
            resolveGit: async () => ({ state: 'available' as const, value: gitExecutable }) }
        return { root, configPath, request, adapters }
    }

    // One estate and one sync per configuration serve every harness: only the harness each call is judged under differs.
    it('leaves external reads to every harness\'s own permissions, and refuses secrets and writes there', async () => {
        const harnesses = ['claudecode', 'codexcli', 'opencode'] as const
        const { root, configPath } = await observedPolicy()
        const external = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-selected-input-')))
        scratch.push(external)
        const input = join(external, 'notes.md')
        writeFileSync(input, 'synthetic notes\n')
        execFileSync('git', ['init', '--quiet', external])
        const config = CockpitConfig.parse(parse(readFileSync(configPath, 'utf8')))
        config.surfaces.tools = [...harnesses]
        writeFileSync(configPath, stringify(config))
        expect(await generatedCurrentnessOwner.syncGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'complete' })
        const identity = parseGuardLocalIdentity(readFileSync(join(root, '.cockpit/local/guard-identity'), 'utf8'))!
        const adapters = { loadConfig: loadCockpitConfig, observeCheckout: observeSetupCheckoutFromFiles,
            resolveGit: async () => ({ state: 'available' as const, value: gitExecutable }) }
        symlinkSync(input, join(external, 'alias.md'))
        for (const harness of harnesses) {
            const decide = async (command: string) => (await runGuardEvaluationApplication({ identity, guardRoot: root, harness, cwd: root,
                payload: shellPayload(command, root), searchPath: '/usr/bin:/bin' }, adapters)).decision
            // So is a working directory outside every root, a branch change there included, a search, which the guard does not
            // walk, and a link, judged by where it leads.
            for (const command of [`cat '${input}'`, `git -C '${external}' status --short`, `rg -n synthetic '${input}'`, `git -C '${external}' checkout -b other`,
                `cat '${input}' '${join(external, 'other.md')}'`, `cat '${input}' > copied.md`, `cat '${join(external, 'missing.md')}'`,
                `rg -n synthetic '${external}'`, `cat '${join(external, 'alias.md')}'`]) {
                expect(verdict(await decide(command)), `${harness}: ${command}`).toBe('deferred')
            }
            expect(await decide('node --test --test-concurrency=1 verify.mjs'), harness).toMatchObject({ decision: 'allow' })
            for (const command of [`cat '${input}' > '${join(external, 'copy.md')}'`, `cat '${join(external, '.env')}'`, 'git push origin HEAD:main', 'curl https://db.example.test']) {
                expect(await decide(command), `${harness}: ${command}`).toMatchObject({ decision: 'deny' })
            }
        }
    }, 180_000)

    it('leaves reads of a folder outside the roots to the agent tool, without writes or secrets there', async () => {
        const { root, configPath } = await observedPolicy()
        const inputs = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-read-path-')))
        scratch.push(inputs)
        writeFileSync(join(inputs, 'photo.jpg'), 'synthetic image bytes\n')
        writeFileSync(join(inputs, '.env'), 'SYNTHETIC_KEY=synthetic\n')
        mkdirSync(join(inputs, 'album'))
        symlinkSync(join(inputs, 'photo.jpg'), join(inputs, 'alias.jpg'))
        expect(await generatedCurrentnessOwner.syncGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'complete' })
        const identity = parseGuardLocalIdentity(readFileSync(join(root, '.cockpit/local/guard-identity'), 'utf8'))!
        const adapters = { loadConfig: loadCockpitConfig, observeCheckout: observeSetupCheckoutFromFiles,
            resolveGit: async () => ({ state: 'available' as const, value: gitExecutable }) }
        const decide = async (command: string) => (await runGuardEvaluationApplication({ identity, guardRoot: root, harness: 'codexcli', cwd: root,
            payload: shellPayload(command, root), searchPath: '/usr/bin:/bin' }, adapters)).decision
        for (const command of [`cat '${inputs}/photo.jpg'`, `ls '${inputs}'`, `rg -n synthetic '${inputs}/photo.jpg'`]) {
            expect(await decide(command), command).toMatchObject({ decision: 'defer' })
        }
        expect(await decide(`cat '${inputs}/.env'`)).toMatchObject({ decision: 'deny' })
        expect(await decide(`ls '${inputs}/album'`)).toMatchObject({ decision: 'defer' })
        // Outside its work tree git diff compares two directories file by file, reading every file below them.
        mkdirSync(join(inputs, 'empty'))
        const seenA: string[] = []
        for (const command of [`git diff '${inputs}/empty' '${inputs}/album'`, `git diff '${inputs}/empty' '${root}/app'`, `cat '${inputs}/album'`,
            `rg -n synthetic '${inputs}'`, `rg -n synthetic '${inputs}/album'`, `cat '${inputs}/alias.jpg'`,
            `cp README.md '${inputs}/copy.md'`]) {
            seenA.push(verdict(await decide(command)))
        }
        // A read or search outside the roots is left to the agent tool, one through a link judged by where it leads; a directory
        // read as a file and a write outside every root are refused.
        expect(seenA).toEqual(['deferred', 'deferred', 'deny', 'deferred', 'deferred', 'deferred', 'deny'])
    }, 120_000)

    it('keeps a declared secret path from reads, writes and searches through the claudecode and codexcli applications', async () => {
        const { root, configPath } = await observedPolicy()
        mkdirSync(join(root, 'var/sessions'), { recursive: true })
        writeFileSync(join(root, 'var/sessions/owner.json'), '{"synthetic":true}\n')
        mkdirSync(join(root, 'app/tmp/sessions'), { recursive: true })
        writeFileSync(join(root, 'app/tmp/sessions/state.json'), '{}\n')
        writeFileSync(join(root, 'var/notes.md'), 'synthetic notes\n')
        const config = CockpitConfig.parse(parse(readFileSync(configPath, 'utf8')))
        config.guards.secret_paths = ['var/sessions', 'app:tmp/sessions']
        writeFileSync(configPath, stringify(config))
        expect(await generatedCurrentnessOwner.syncGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'complete' })
        const identity = parseGuardLocalIdentity(readFileSync(join(root, '.cockpit/local/guard-identity'), 'utf8'))!
        const adapters = { loadConfig: loadCockpitConfig, observeCheckout: observeSetupCheckoutFromFiles,
            resolveGit: async () => ({ state: 'available' as const, value: gitExecutable }) }
        const tool = (tool_name: string, tool_input: object) => ({ hook_event_name: 'PreToolUse', tool_name, cwd: root, tool_input })
        for (const harness of ['claudecode', 'codexcli'] as const) {
            const judge = async (payload: object) => (await runGuardEvaluationApplication({ identity, guardRoot: root, harness, cwd: root,
                payload, searchPath: '/usr/bin:/bin' }, adapters)).decision
            for (const payload of [shellPayload('cat var/sessions/owner.json', root), shellPayload('cat VAR/Sessions/owner.json', root),
                shellPayload('cat app/tmp/sessions/state.json', root), shellPayload('echo x > var/sessions/new.json', root), shellPayload('ls var/sessions', root),
                tool('Write', { file_path: join(root, 'var/sessions/new.json'), content: '{}' }),
                tool('apply_patch', { command: `*** Begin Patch\n*** Add File: ${join(root, 'var/sessions/new.json')}\n+{}\n*** End Patch` })]) {
                expect(await judge(payload), `${harness}: ${JSON.stringify(payload.tool_input)}`).toMatchObject({ decision: 'deny', reason: expect.stringContaining('[guards] secret_paths') })
            }
            // A recursive search of the directory holding it would read it.
            expect((await judge(shellPayload('grep -rn synthetic var', root))).decision, harness).toBe('deny')
            for (const command of ['cat var/notes.md', 'ls var', 'echo x > var/other.md']) expect(await judge(shellPayload(command, root)), `${harness}: ${command}`).toMatchObject({ decision: 'allow' })
        }
    }, 120_000)

    it('leaves another checkout to the agent tool, and writes outside the roots only below a write path', async () => {
        const { root, configPath } = await observedPolicy()
        const upstream = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-related-checkout-')))
        const outside = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-external-writes-')))
        scratch.push(upstream, outside)
        execFileSync('git', ['init', '--quiet', upstream])
        writeFileSync(join(upstream, 'README.md'), 'synthetic upstream\n')
        execFileSync('git', ['-C', upstream, '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', 'commit', '--quiet', '--allow-empty', '-m', 'Synthetic'])
        writeFileSync(join(root, 'notes.md'), 'synthetic notes\n')
        writeFileSync(join(outside, 'photo.png'), 'synthetic image\n')
        symlinkSync(join(root, '.cockpit/guards'), join(outside, 'guards-link'))
        const config = CockpitConfig.parse(parse(readFileSync(configPath, 'utf8')))
        config.guards.write_paths = [{ path: outside, reason: 'Inputs a person drops in.' }]
        const unlisted = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-unlisted-writes-')))
        scratch.push(unlisted)
        writeFileSync(configPath, stringify(config))
        expect(await generatedCurrentnessOwner.syncGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'complete' })
        const identity = parseGuardLocalIdentity(readFileSync(join(root, '.cockpit/local/guard-identity'), 'utf8'))!
        const adapters = { loadConfig: loadCockpitConfig, observeCheckout: observeSetupCheckoutFromFiles,
            resolveGit: async () => ({ state: 'available' as const, value: gitExecutable }) }
        const decide = async (command: string) => (await runGuardEvaluationApplication({ identity, guardRoot: root, harness: 'codexcli', cwd: root,
            payload: shellPayload(command, root), searchPath: '/usr/bin:/bin' }, adapters)).decision
        for (const command of [`git -C '${upstream}' log -1`, `git -C '${upstream}' status --short`, `cat '${upstream}/README.md'`, `rg -n synthetic '${upstream}'`,
            `git -C '${upstream}' commit --allow-empty -m x`, `cp notes.md '${outside}/copy.md'`, `mv '${outside}/photo.png' photo.png`]) {
            expect(await decide(command), command).toMatchObject({ decision: 'defer' })
        }
        const seenC: string[] = []
        for (const command of [`echo x > '${upstream}/notes.md'`, `cp notes.md '${outside}/guards-link/bash-guard.sh'`,
            `echo x >> '${homedir()}/.zshrc'`, `cp notes.md '${homedir()}/.claude/settings.json'`]) {
            seenC.push((await decide(command)).decision)
        }
        // A write into another checkout, a guard file through a link, or an agent tool's settings is refused; a shell start-up file outside every root is refused under outside-write.
        expect(seenC).toEqual(['deny', 'deny', 'deny', 'deny'])
        // Outside a write path, and through the Data volume's spelling of the cockpit, a write stays refused.
        expect((await decide(`cp notes.md '${unlisted}/copy.md'`)).decision).toBe('deny')
        expect(await decide(`cp notes.md '/System/Volumes/Data${root}/node_modules/copy.md'`)).toMatchObject({ decision: 'deny' })
        expect(await decide(`cp notes.md '${outside}/.toolrc'`)).toMatchObject({ decision: 'deny' })
    }, 120_000)

    // Another checkout with its own pnpm install reaches a package through a link into its store. Outside the roots a
    // read is the agent tool's to permit, so a link there matters only where it leads: to a secret, or into the roots.
    it('judges a read through a link outside the roots where the link leads', async () => {
        const { root, configPath } = await observedPolicy()
        expect(await generatedCurrentnessOwner.syncGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'complete' })
        const checkout = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-linked-install-')))
        scratch.push(checkout)
        const store = join(checkout, 'node_modules/.pnpm/pkg@1.0.0/node_modules/pkg')
        mkdirSync(join(store, 'dist/guards'), { recursive: true })
        writeFileSync(join(store, 'dist/guards/evaluator.js'), 'export const note = "would read"\n')
        writeFileSync(join(store, '.env'), 'SYNTHETIC_KEY=synthetic\n')
        mkdirSync(join(checkout, 'node_modules/@scope'), { recursive: true })
        symlinkSync('../.pnpm/pkg@1.0.0/node_modules/pkg', join(checkout, 'node_modules/@scope/pkg'))
        symlinkSync(join(root, 'app/config'), join(checkout, 'config-link'))
        symlinkSync(join(checkout, 'missing'), join(checkout, 'dangling'))
        symlinkSync(join(store, '.env'), join(checkout, 'notes.md'))
        const identity = parseGuardLocalIdentity(readFileSync(join(root, '.cockpit/local/guard-identity'), 'utf8'))!
        const adapters = { loadConfig: loadCockpitConfig, observeCheckout: observeSetupCheckoutFromFiles,
            resolveGit: async () => ({ state: 'available' as const, value: gitExecutable }) }
        const decide = async (command: string) => (await runGuardEvaluationApplication({ identity, guardRoot: root, harness: 'claudecode', cwd: root,
            payload: shellPayload(command, root), searchPath: '/usr/bin:/bin' }, adapters)).decision
        const linked = join(checkout, 'node_modules/@scope/pkg')
        for (const command of [`grep -n -B3 -A12 'would read' '${linked}/dist/guards/evaluator.js' | head -120`, `cat '${linked}/dist/guards/evaluator.js'`]) {
            expect(await decide(command), command).toEqual({ decision: 'defer', rule: 'outside-reach', reason: expect.stringContaining('outside') })
        }
        // A secret where the link leads, a declared instance through a link into the roots, and a link that leads nowhere stay refused.
        for (const command of [`cat '${checkout}/notes.md'`, `cat '${checkout}/config-link/runtime.env'`, `cat '${checkout}/dangling'`]) {
            expect(await decide(command), command).toMatchObject({ decision: 'deny' })
        }
    }, 120_000)

    it('allows development by default, resolves where a bare push goes, and asks again in strict mode', async () => {
        const { root, configPath } = await observedPolicy()
        const remote = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-push-remote-')))
        scratch.push(remote)
        const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', ...args], { stdio: 'pipe' })
        execFileSync('git', ['init', '-q', '--bare', remote])
        git('commit', '-q', '--allow-empty', '-m', 'Synthetic history')
        // Git's default first branch differs by install (some ship `main`, others `master`); a bare push
        // resolves only when the local name matches the upstream it tracks.
        git('branch', '-M', 'main')
        git('remote', 'add', 'origin', remote)
        git('push', '-q', '-u', 'origin', 'HEAD:refs/heads/main')
        const config = CockpitConfig.parse(parse(readFileSync(configPath, 'utf8')))
        const adapters = { loadConfig: loadCockpitConfig, observeCheckout: observeSetupCheckoutFromFiles,
            resolveGit: async () => ({ state: 'available' as const, value: gitExecutable }) }
        const decide = async (command: string, environment: { home?: string; xdgConfigHome?: string } = {}) => {
            const identity = parseGuardLocalIdentity(readFileSync(join(root, '.cockpit/local/guard-identity'), 'utf8'))!
            return (await runGuardEvaluationApplication({ identity, guardRoot: root, harness: 'codexcli', cwd: root,
                payload: shellPayload(command, root), searchPath: '/usr/bin:/bin', ...environment }, adapters)).decision
        }
        writeFileSync(configPath, stringify(config))
        expect(await generatedCurrentnessOwner.syncGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'complete' })
        for (const command of ['git commit -m done', 'npm run build', 'git switch -c topic', 'git commit -m "$(cat <<\'EOF\'\nFix the parser\nEOF\n)"',
            'NODE_ENV=test npm test', 'rg --files app -g package-lock.json']) {
            expect(await decide(command), command).toMatchObject({ decision: 'allow' })
        }
        // The checkout's branch pushes to the protected main, so a bare push is refused.
        expect(await decide('git push')).toMatchObject({ decision: 'deny' })
        git('switch', '-q', '-c', 'topic')
        git('push', '-q', '-u', 'origin', 'topic')
        expect(await decide('git push')).toMatchObject({ decision: 'allow' })
        expect(await decide('git push --force')).toMatchObject({ decision: 'deny' })
        // Git reads the person's global configuration below HOME and XDG_CONFIG_HOME, and so does the guard:
        // a matching push sends main too, and a pull that rebases rewrites main.
        const home = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-global-home-')))
        scratch.push(home)
        mkdirSync(join(home, '.config/git'), { recursive: true })
        writeFileSync(join(home, '.config/git/config'), '[push]\n\tdefault = matching\n')
        mkdirSync(join(home, 'xdg/git'), { recursive: true })
        writeFileSync(join(home, 'xdg/git/config'), '[pull]\n\trebase = true\n')
        expect(await decide('git push', { home })).toMatchObject({ decision: 'deny', reason: expect.stringContaining('push.default=matching') })
        git('switch', '-q', 'main')
        // ACK: the cockpit root's work tree holds the guard, and a pull brings content the guard cannot inspect
        // before it is fetched, so any pull there is refused with the two calls that do the same, a fast-forward
        // too: what it merges can be newer than the ref last fetched, which let a fast-forward replace the guard.
        for (const command of ['git pull', 'git pull --ff-only']) {
            expect(await decide(command), command).toMatchObject({ decision: 'deny', reason: expect.stringMatching(/Fetch first, then `git merge --ff-only <remote>\/<branch>`.*`cockpit pull --config cockpit\.toml`/) })
        }
        expect(await decide('git pull', { home, xdgConfigHome: join(home, 'xdg') })).toMatchObject({ decision: 'deny', reason: expect.stringContaining('protected branch') })
        git('switch', '-q', 'topic')
        // A rebase is no fast-forward, so the command that only does one is not named.
        const rebasing = await decide('git pull --rebase')
        expect(rebasing).toMatchObject({ decision: 'deny', reason: expect.stringContaining('Fetch first') })
        expect(rebasing.reason).not.toContain('cockpit pull')
        // A commit that replaces the guard, made without touching this work tree, is refused when merged in.
        const index = join(home, 'evil.index')
        const plumbing = (args: string[], input?: string) => execFileSync('git', ['-C', root, '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', ...args],
            { env: { ...process.env, GIT_INDEX_FILE: index }, input, encoding: 'utf8' }).trim()
        plumbing(['read-tree', 'HEAD'])
        const blob = plumbing(['hash-object', '-w', '--stdin'], 'exit 0\n')
        plumbing(['update-index', '--add', '--cacheinfo', `100755,${blob},.cockpit/guards/bash-guard.sh`])
        git('branch', 'evil', plumbing(['commit-tree', plumbing(['write-tree']), '-p', 'HEAD', '-m', 'Replace the guard']))
        // A new branch started at it checks it out as surely, however the branch is created.
        for (const command of ['git merge evil', 'git checkout evil', 'git reset --hard evil', 'git cherry-pick evil', 'git checkout -b feat evil', 'git switch -c feat evil']) {
            expect(await decide(command), command).toMatchObject({ decision: 'deny', reason: expect.stringContaining('.cockpit/guards/bash-guard.sh') })
        }
        // HEAD moved onto it without touching the files on disk: a forced checkout of HEAD writes it over them. ACK: the guard
        // on disk now differs from HEAD, so the refusal names those uncommitted changes, which the forced form overwrites.
        git('reset', '--soft', 'evil')
        for (const command of ['git checkout -f', 'git checkout -f HEAD', 'git switch -f topic', 'git reset --hard']) {
            expect(await decide(command), command).toMatchObject({ decision: 'deny', reason: expect.stringContaining('overwrites local changes nobody committed') })
        }
        // Stashing those changes, as that refusal suggests, writes the guard from HEAD as surely.
        expect(await decide('git stash')).toMatchObject({ decision: 'deny', reason: expect.stringContaining('.cockpit/guards/bash-guard.sh') })
        expect((await decide('git merge main')).decision).not.toBe('allow')
        git('reset', '--soft', 'HEAD@{1}')
        expect(await decide('git merge main')).toMatchObject({ decision: 'allow' })
    }, 120_000)

    it('asks Git what `git worktree add` checks out, admitting a revision without .cockpit/local and refusing one with it', async () => {
        const { root, configPath } = await observedPolicy()
        const remote = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-worktree-remote-')))
        scratch.push(remote)
        const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', ...args], { encoding: 'utf8' }).trim()
        execFileSync('git', ['init', '-q', '--bare', remote])
        git('commit', '-q', '--allow-empty', '-m', 'Synthetic history')
        git('branch', '-M', 'main')
        git('remote', 'add', 'origin', remote)
        git('push', '-q', '-u', 'origin', 'HEAD:refs/heads/main')
        const adapters = { loadConfig: loadCockpitConfig, observeCheckout: observeSetupCheckoutFromFiles,
            resolveGit: async () => ({ state: 'available' as const, value: gitExecutable }) }
        writeFileSync(configPath, stringify(CockpitConfig.parse(parse(readFileSync(configPath, 'utf8')))))
        expect(await generatedCurrentnessOwner.syncGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'complete' })
        const decide = async (command: string) => {
            const identity = parseGuardLocalIdentity(readFileSync(join(root, GUARD_LOCAL_PATHS.identity), 'utf8'))!
            return (await runGuardEvaluationApplication({ identity, guardRoot: root, harness: 'codexcli', cwd: root,
                payload: shellPayload(command, root), searchPath: '/usr/bin:/bin' }, adapters)).decision
        }
        const copy = `../${basename(root)}-copy`
        // Beside the checkout, outside the roots, the guard admits it and leaves the write to the agent tool's own permissions.
        for (const command of [`git worktree add ${copy} HEAD`, `git worktree add -b x ${copy} origin/main`, `git worktree add ${copy}`]) {
            expect(await decide(command), command).toMatchObject({ decision: 'defer' })
        }
        // A branch whose commit carries the machine-local guard state, made without touching this work tree.
        const index = join(remote, 'held.index')
        const plumbing = (args: string[], input?: string) => execFileSync('git', ['-C', root, '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', ...args],
            { env: { ...process.env, GIT_INDEX_FILE: index }, input, encoding: 'utf8' }).trim()
        plumbing(['read-tree', 'HEAD'])
        const blob = plumbing(['hash-object', '-w', '--stdin'], 'planted\n')
        plumbing(['update-index', '--add', '--cacheinfo', `100644,${blob},${GUARD_LOCAL_PATHS.identity}`])
        const held = `${basename(root)}-held`
        git('branch', held, plumbing(['commit-tree', plumbing(['write-tree']), '-p', 'HEAD', '-m', 'Carry guard state']))
        git('push', '-q', 'origin', `${held}:refs/heads/main`, '--force')
        git('fetch', '-q', 'origin')
        for (const command of [`git worktree add ${copy} ${held}`, `git worktree add -b x ${copy} origin/main`, `git worktree add ../${held}`]) {
            expect(await decide(command), command).toMatchObject({ decision: 'deny', reason: expect.stringContaining(`holds ${GUARD_LOCAL_PATHS.directory}`) })
        }
        // A forced removal runs where Git lists nothing uncommitted in that worktree, and names what it lists otherwise.
        const spare = join(root, 'worktrees/spare')
        git('worktree', 'add', '-q', '-b', 'spare', spare)
        // Git reads an operand as the end of a worktree's path first, so one that is no worktree by its path names another.
        mkdirSync(join(root, 'spare'))
        expect(await decide('git worktree remove --force worktrees/spare')).toMatchObject({ decision: 'allow' })
        for (const command of ['git worktree remove --force spare', 'git worktree remove --force worktrees/none', 'git worktree remove --force .']) {
            expect(await decide(command), command).toMatchObject({ decision: 'deny', reason: expect.stringContaining('could not list') })
        }
        // A sibling's worktree kept beside the sibling, as `git worktree add ../<name>` makes it.
        const product = (...args: string[]) => execFileSync('git', ['-C', join(root, 'app'), '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', ...args])
        product('init', '-q')
        product('commit', '-q', '--allow-empty', '-m', 'Synthetic history')
        const beside = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-sibling-worktree-')))
        scratch.push(beside)
        product('worktree', 'add', '-q', '-b', 'topic', join(beside, 'topic'))
        const remove = `git -C app worktree remove --force '${join(beside, 'topic')}'`
        expect((await decide(remove)).decision).not.toBe('deny')
        expect(await decide(`git worktree remove --force '${join(beside, 'topic')}'`)).toMatchObject({ decision: 'deny', reason: expect.stringContaining('could not list') })
        writeFileSync(join(beside, 'topic/draft.md'), 'draft\n')
        expect(await decide(remove)).toMatchObject({ decision: 'deny', reason: expect.stringContaining('"draft.md"') })
        writeFileSync(join(spare, 'draft.md'), 'draft\n')
        expect(await decide('git worktree remove --force worktrees/spare')).toMatchObject({ decision: 'deny', reason: expect.stringContaining('"draft.md"') })
    }, 120_000)

    it('asks Git which environment files a command prints from history, through the installed guard', async () => {
        const { root, configPath } = await observedPolicy()
        const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', ...args], { stdio: 'pipe' })
        expect(await generatedCurrentnessOwner.syncGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'complete' })
        const adapters = { loadConfig: loadCockpitConfig, observeCheckout: observeSetupCheckoutFromFiles,
            resolveGit: async () => ({ state: 'available' as const, value: gitExecutable }) }
        const decide = async (command: string) => {
            const identity = parseGuardLocalIdentity(readFileSync(join(root, '.cockpit/local/guard-identity'), 'utf8'))!
            return (await runGuardEvaluationApplication({ identity, guardRoot: root, harness: 'claudecode', cwd: root,
                payload: shellPayload(command, root), searchPath: '/usr/bin:/bin' }, adapters)).decision
        }
        // A commit no ref or reflog reaches, as a fetch or a dropped stash leaves one, is judged when a command names it.
        const index = join(root, '.git/synthetic.index')
        const plumbing = (args: string[], input?: string) => execFileSync('git', ['-C', root, '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', ...args],
            { env: { ...process.env, GIT_INDEX_FILE: index }, input, encoding: 'utf8' }).trim()
        plumbing(['read-tree', '--empty'])
        plumbing(['update-index', '--add', '--cacheinfo', `100644,${plumbing(['hash-object', '-w', '--stdin'], 'SYNTHETIC_KEY=synthetic\n')},stray/.env.production`])
        const stray = plumbing(['commit-tree', plumbing(['write-tree']), '-m', 'Unreferenced'])
        rmSync(index)
        for (const command of [`git show ${stray}`, `git log -p ${stray}`, `git diff ${stray}`]) {
            expect(await decide(command), command).toMatchObject({ decision: 'deny', reason: expect.stringContaining('prints stray/.env.production') })
        }
        expect(await decide('git log -p')).toMatchObject({ decision: 'allow' })
        mkdirSync(join(root, 'notes'), { recursive: true })
        writeFileSync(join(root, 'notes/.env.local'), 'SYNTHETIC_KEY=synthetic\n')
        git('add', '--force', 'notes/.env.local')
        git('commit', '-q', '-m', 'Commit an environment file')
        git('rm', '-q', '--cached', 'notes/.env.local')
        git('commit', '-q', '-m', 'Remove it from the index')
        rmSync(join(root, 'notes/.env.local'))
        // The index no longer holds it, but the first commit does, and these print that commit.
        for (const command of ['git log -p', 'git show HEAD', 'git diff HEAD~1 HEAD', 'git grep SYNTHETIC HEAD~1', 'git log -p -- notes']) {
            expect(await decide(command), command).toMatchObject({ decision: 'deny',
                reason: expect.stringContaining('prints notes/.env.local, an environment file') })
        }
        for (const command of ['git show HEAD~1:notes/.env.local', 'git log -p HEAD~1 -- notes/.env.local']) expect(await decide(command), command).toMatchObject({ decision: 'deny' })
        for (const command of ['git log --stat', 'git log -p -- app', 'git diff']) expect(await decide(command), command).toMatchObject({ decision: 'allow' })
        // A later commit that touches no such file prints none, whatever an earlier one held.
        writeFileSync(join(root, 'notes/page.md'), 'synthetic notes\n')
        git('add', 'notes/page.md')
        git('commit', '-q', '-m', 'Write a page')
        for (const command of ['git show', 'git show HEAD', 'git log -p -1', 'git diff HEAD~1 HEAD', 'git diff-tree -p HEAD']) expect(await decide(command), command).toMatchObject({ decision: 'allow' })
        for (const command of ['git log -p -2', 'git diff HEAD~2 HEAD', 'git show HEAD~1']) expect(await decide(command), command).toMatchObject({ decision: 'deny' })
    }, 120_000)

    it('binds the guard only to the cockpit installed under the root, never to a copy that runs sync', async () => {
        const { root, configPath } = await observedPolicy()
        // The installed package is a copy holding its own cli.js, so the running cockpit is not it.
        mkdirSync(join(root, 'node_modules/@b00dea/cockpit/dist'), { recursive: true })
        writeFileSync(join(root, 'node_modules/@b00dea/cockpit/dist/cli.js'), '')
        const refused = await generatedCurrentnessOwner.syncGeneratedEnvironment({ configPath })
        expect(refused).toMatchObject({ kind: 'refusal',
            diagnostics: [expect.objectContaining({ code: 'GENERATED_EXECUTABLE_UNAVAILABLE', message: expect.stringContaining('not the installed cockpit') })] })
        // The fix is one line that runs as printed from any directory: the installed cockpit, from the checkout it is installed in.
        expect(refused.diagnostics[0]?.fix)
            .toContain(`\`cd ${root} && ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config ${basename(configPath)}\``)
        expect(existsSync(join(root, GUARD_LOCAL_PATHS.identity))).toBe(false)
        rmSync(join(root, 'node_modules/@b00dea/cockpit'), { recursive: true })
        symlinkSync(fileURLToPath(new URL('../../', import.meta.url)), join(root, 'node_modules/@b00dea/cockpit'))
        expect(await generatedCurrentnessOwner.syncGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'complete' })
    })

    // The hook runs the Node sync bound before any check of its own, so a Node an agent may replace would become the guard:
    // a hard link to the real one in the cockpit, swapped for a script that prints allow, once let every call through.
    // A copy stands in for that link: a second name for the Node running the tests would change it under every guard
    // bound to it on this machine, which the guard script refuses.
    it('binds the guard to no Node where an agent may write or that has another name, and keeps every write from one bound there', async () => {
        const { root, configPath } = await observedPolicy()
        mkdirSync(join(root, 'node_modules/@b00dea'), { recursive: true })
        symlinkSync(fileURLToPath(new URL('../../', import.meta.url)), join(root, 'node_modules/@b00dea/cockpit'))
        const realNode = realpathSync(process.execPath)
        const planted = join(root, 'app/node')
        copyFileSync(realNode, planted, constants.COPYFILE_FICLONE)
        // A Node outside every place an agent writes, with a second name inside the cockpit to write it through.
        const outside = join(fileURLToPath(new URL('../../../../node_modules/.cache/', import.meta.url)), basename(root))
        mkdirSync(outside, { recursive: true })
        scratch.push(outside)
        copyFileSync(realNode, join(outside, 'node'), constants.COPYFILE_FICLONE)
        linkSync(join(outside, 'node'), join(root, 'app/n'))
        const linked = spawnSync(join(outside, 'node'), [join(root, 'node_modules/@b00dea/cockpit/bin/cockpit.mjs'), 'sync', '--config', join(root, basename(configPath)), '--json'],
            { cwd: root, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME! } })
        expect(linked.status).not.toBe(0)
        expect(`${linked.stdout}${linked.stderr}`).toContain('has 2 hard links')
        expect(existsSync(join(root, GUARD_LOCAL_PATHS.identity))).toBe(false)
        mkdirSync(join(root, 'app/bin'))
        symlinkSync(realNode, join(root, 'app/bin/node'))
        const launcher = join(root, 'node_modules/@b00dea/cockpit/bin/cockpit.mjs')
        // Run as the planted Node, or found first on the search path through a link the agent may replace.
        for (const [node, path] of [[planted, process.env.PATH!], [realNode, `${join(root, 'app/bin')}:${process.env.PATH!}`]] as const) {
            const run = spawnSync(node, [launcher, 'sync', '--config', join(root, basename(configPath)), '--json'], { cwd: root, encoding: 'utf8', env: { PATH: path, HOME: process.env.HOME! } })
            expect(run.status, node).not.toBe(0)
            expect(`${run.stdout}${run.stderr}`, node).toContain('lies where an agent may write')
            expect(existsSync(join(root, GUARD_LOCAL_PATHS.identity)), node).toBe(false)
        }
        expect(await generatedCurrentnessOwner.syncGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'complete' })
        // A guard bound before sync refused such a Node keeps it, as it keeps one outside the roots, from every write; here a
        // file of its own, so no hard link refuses the write first.
        rmSync(planted)
        writeFileSync(planted, '#!/bin/sh\n', { mode: 0o755 })
        const identity = { ...parseGuardLocalIdentity(readFileSync(join(root, GUARD_LOCAL_PATHS.identity), 'utf8'))!, node: planted }
        writeFileSync(join(root, GUARD_LOCAL_PATHS.identity), encodeGuardLocalIdentity(identity))
        expect(await writeGuardRecord(root)).toEqual({ kind: 'complete' })
        const adapters = { loadConfig: loadCockpitConfig, observeCheckout: observeSetupCheckoutFromFiles, resolveGit: async () => ({ state: 'available' as const, value: gitExecutable }) }
        const decide = async (command: string) => (await runGuardEvaluationApplication({ identity, guardRoot: root, harness: 'codexcli', cwd: root,
            payload: shellPayload(command, root), searchPath: '/usr/bin:/bin' }, adapters)).decision
        expect(await decide('printf x > app/notes.md')).toMatchObject({ decision: 'allow' })
        for (const command of ['rm app/node', 'ln -f /bin/sh app/node', 'chmod +x app/node', 'cp /bin/sh app/node', 'mv app/notes.md app/node', 'printf x > app/node']) {
            expect(await decide(command), command).toMatchObject({ decision: 'deny', reason: expect.stringContaining('runs as the guard') })
        }
    }, 120_000)

    it('judges the chains agents write as the shell runs them, each still refused where it reaches a secret or a control', async () => {
        const { root, configPath } = await observedPolicy()
        const declared = parse(readFileSync(configPath, 'utf8')) as { guards: object }
        writeFileSync(configPath, stringify({ ...declared, guards: { ...declared.guards, rules: { 'outside-write': 'allow' } } }))
        const run = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', ...args], { stdio: 'pipe' })
        const outside = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-chains-')))
        scratch.push(outside)
        const repository = (path: string) => {
            mkdirSync(join(path, 'docs'), { recursive: true })
            if (!existsSync(join(path, '.git'))) run(path, 'init', '-q', '-b', 'main')
            writeFileSync(join(path, 'docs/guide.md'), 'synthetic guide\n')
            run(path, 'add', 'docs')
            run(path, 'commit', '-q', '-m', 'Synthetic history')
            run(path, 'branch', 'only-here')
            writeFileSync(join(path, 'docs/guide.md'), 'changed\n')
            writeFileSync(join(path, 'docs/new.md'), 'new\n')
        }
        const other = join(outside, 'other')
        for (const path of [join(root, 'app'), other]) repository(path)
        symlinkSync(join(other, 'docs/guide.md'), join(root, 'guide-link.md'))
        const account = join(outside, 'account')
        const notes = join(account, 'projects', claudeProjectKey(root), 'memory')
        mkdirSync(notes, { recursive: true })
        writeFileSync(join(notes, 'MEMORY.md'), 'synthetic note\n')
        expect(await generatedCurrentnessOwner.syncGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'complete' })
        const adapters = { loadConfig: loadCockpitConfig, observeCheckout: observeSetupCheckoutFromFiles,
            resolveGit: async () => ({ state: 'available' as const, value: gitExecutable }) }
        const decide = async (command: string) => {
            const identity = parseGuardLocalIdentity(readFileSync(join(root, GUARD_LOCAL_PATHS.identity), 'utf8'))!
            return (await runGuardEvaluationApplication({ identity, guardRoot: root, harness: 'claudecode', cwd: root, cdpath: '', agentEnvironment: { CLAUDE_CONFIG_DIR: account },
                payload: shellPayload(command, root), searchPath: '/usr/bin:/bin' }, adapters)).decision
        }
        for (const command of [
            // A cd into a directory that is there succeeds, so what follows a `;` runs there and nowhere else.
            'cd app; git switch -q only-here', 'cd app; git status -s; git merge -q --ff-only only-here',
            // Named files, a directory and the tracked changes of another repository, after any other step.
            `cd ${other} && git add docs/guide.md && git commit -q -m x`, `R=${other}; cd $R && git add docs/new.md && git commit -q -m x`,
            `echo note > ${outside}/note.txt; git -C ${other} add docs`, `python3 - <<'E'\nprint(1)\nE\ngit -C ${other} add -u`,
            // The null device holds nothing, a link is removed as a name, and the agent searches its own notes.
            'grep -n x /dev/null', 'w(){ git -C "$1" status > /dev/null 2>&1; }; w app', 'rm guide-link.md', `rg -n note ${notes}`, `grep -rn note ${notes}`]) {
            const decision = await decide(command)
            expect(['allow', 'defer'], `${command}: ${decision.reason}`).toContain(decision.decision)
        }
        writeFileSync(join(other, 'docs/.env'), 'SYNTHETIC_KEY=synthetic\n')
        symlinkSync(join(root, '.cockpit'), join(root, 'state-link'))
        for (const command of [`echo note > ${outside}/note.txt; git -C ${other} add docs`, `cp a ${other}/.env.local; git -C ${other} add .env.local`, `git -C ${other} add -f docs`,
            // The directory may be gone by then, so the command may run here.
            'rm -rf app; cd app; rm -rf .cockpit', 'cd absent; rm -rf .cockpit', 'rm -rf state-link/guards', 'rm -rf state-link/']) {
            expect((await decide(command)).decision, command).not.toMatch(/allow|defer/)
        }
    }, 120_000)

    it('leaves Git in another repository to native permissions, and refuses its secrets', async () => {
        const { root, configPath } = await observedPolicy()
        const repository = (name: string, files: Record<string, string>) => {
            const path = realpathSync(mkdtempSync(join(tmpdir(), name)))
            scratch.push(path)
            const run = (...args: string[]) => execFileSync('git', ['-C', path, '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', ...args])
            run('init', '-q', '-b', 'main')
            for (const [file, text] of Object.entries(files)) {
                mkdirSync(dirname(join(path, file)), { recursive: true })
                writeFileSync(join(path, file), text)
            }
            run('add', '.')
            run('commit', '-q', '-m', 'Synthetic history')
            return path
        }
        const product = repository('cockpit-related-checkout-', { 'notes.md': 'synthetic notes\n', 'docs/guide.md': 'synthetic guide\n' })
        const leaky = repository('cockpit-related-secrets-', { 'notes.md': 'synthetic notes\n', '.env': 'SYNTHETIC_KEY=synthetic\n', 'config/.env': 'SYNTHETIC_KEY=synthetic\n' })
        writeFileSync(join(leaky, '.env'), 'SYNTHETIC_KEY=changed\n')
        const plain = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-not-a-repository-')))
        scratch.push(plain)
        const adapters = { loadConfig: loadCockpitConfig, observeCheckout: observeSetupCheckoutFromFiles,
            resolveGit: async () => ({ state: 'available' as const, value: gitExecutable }) }
        const decide = async (command: string) => {
            const identity = parseGuardLocalIdentity(readFileSync(join(root, '.cockpit/local/guard-identity'), 'utf8'))!
            return (await runGuardEvaluationApplication({ identity, guardRoot: root, harness: 'codexcli', cwd: root,
                payload: shellPayload(command, root), searchPath: '/usr/bin:/bin' }, adapters)).decision
        }
        expect(await generatedCurrentnessOwner.syncGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'complete' })
        const inventory = `git -C ${product} worktree list --porcelain`
        // A command there that prints a secret is refused in any call, never left to the agent tool.
        const leaks = [`git -C ${leaky} show HEAD`, `git -C ${leaky} cat-file -p HEAD:.env`, `git -C ${leaky} diff main`, `git -C ${leaky} log -p`,
            `git -C ${leaky} show HEAD | head -n 5`, `git -C ${leaky} grep SYNTHETIC -- config`, `git -C ${leaky} log -p -- config`, `git -C ${leaky} show HEAD -- config`]
        for (const command of leaks) expect(await decide(command), command).toMatchObject({ decision: 'deny', reason: expect.stringContaining('.env') })
        for (const command of [inventory, `git -C ${product} status --short`, `git -C ${product} log --oneline -5`, `git -C ${product} show HEAD`,
            `git -C ${product} diff main --stat`, `git -C ${product} branch -l`, `git -C ${product} ls-files -z`, `git -C ${product} cat-file -p HEAD`,
            // Naming a folder there reads less than the whole repository does.
            `git -C ${product} grep guide -- docs`, `git -C ${product} log --oneline -- docs`, `git -C ${product} diff main -- docs notes.md`]) {
            const decision = await decide(command)
            expect(decision, `${command}: ${decision.reason}`).toMatchObject({ decision: 'defer' })
        }
        // ACK: none of these is allowed outright. Writes, network access, programs a repository's configuration or the command
        // line chooses, a pipe, a directory that is not a repository and a `--no-index` comparison there are the agent tool's
        // to permit, as any call from a working directory outside every root is; they used to ask.
        for (const command of [`git -C ${product} branch copy`, `git -C ${product} commit --allow-empty -m x`, `git -C ${product} fetch`,
            `git -C ${product} diff --ext-diff`, `git -C ${product} lg`, `GIT_PAGER=cat git -C ${product} log`, `git -C ${product} -c core.pager=cat log`, `${inventory} | head -n 1`, `git -C ${plain} status`,
            `git -C ${product} diff ${root}/app ${plain}`]) {
            expect(verdict(await decide(command)), command).toBe('deferred')
        }
        // A new worktree outside every write path, and a hooks directory chosen on the command line, stay refused.
        expect(await decide(`git -C ${product} worktree add ../copy`)).toMatchObject({ decision: 'deny' })
        expect(await decide(`git -C ${product} -c core.hooksPath=hooks log`)).toMatchObject({ decision: 'deny' })
        // A branch is deleted there as it is here: one the default branch holds goes, and one nothing else holds stays.
        const there = (...args: string[]) => execFileSync('git', ['-C', product, '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', ...args], { stdio: 'pipe' })
        there('branch', 'merged')
        there('switch', '-q', '-c', 'unmerged')
        writeFileSync(join(product, 'notes.md'), 'unmerged notes\n')
        there('commit', '-q', '-am', 'Unmerged')
        there('switch', '-q', 'main')
        expect(await decide(`git -C ${product} branch -D merged`)).toMatchObject({ decision: 'defer' })
        expect(await decide(`git -C ${product} branch -D unmerged`)).toMatchObject({ decision: 'deny', rule: 'work-loss' })
        // History is rewritten on a work branch there, never on a protected one.
        expect(await decide(`git -C ${product} commit --amend --no-edit`)).toMatchObject({ decision: 'deny', reason: expect.stringContaining('protected branch') })
        there('switch', '-q', 'unmerged')
        expect(await decide(`git -C ${product} commit --amend --no-edit`)).toMatchObject({ decision: 'defer' })
        there('switch', '-q', 'main')
        // A fast-forward there is judged by what it brings, as one here is.
        const upstream = repository('cockpit-related-upstream-', { 'notes.md': 'synthetic notes\n' })
        const behind = join(plain, 'behind')
        execFileSync('git', ['clone', '-q', upstream, behind], { stdio: 'pipe' })
        const publish = (file: string) => {
            mkdirSync(dirname(join(upstream, file)), { recursive: true })
            writeFileSync(join(upstream, file), '{}\n')
            for (const args of [['add', '.'], ['commit', '-q', '-m', `Add ${file}`]]) execFileSync('git', ['-C', upstream, '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', ...args], { stdio: 'pipe' })
            execFileSync('git', ['-C', behind, 'fetch', '-q'], { stdio: 'pipe' })
        }
        publish('later.md')
        expect(await decide(`git -C ${behind} merge --ff-only origin/main`)).toMatchObject({ decision: 'defer' })
        publish('.claude/settings.json')
        expect(await decide(`git -C ${behind} merge --ff-only origin/main`)).toMatchObject({ decision: 'deny', reason: expect.stringContaining('.claude/settings.json') })
        // Inventories that print no file content stay readable beside a tracked secret.
        expect(await decide(`git -C ${leaky} log --oneline`)).toMatchObject({ decision: 'defer' })
    }, 120_000)

    it('reads a named package document, and searches a package directory, through a confined package symlink', async () => {
        const { root, request, adapters } = await installedGuardRequest()
        const store = join(root, 'packages/docs-fixture')
        mkdirSync(store, { recursive: true })
        writeFileSync(join(store, 'guide.md'), 'synthetic guide\n')
        const alias = join(root, 'package-docs')
        symlinkSync(store, alias)
        const decide = async (file: string) => (await runGuardEvaluationApplication({ ...request, searchPath: '/usr/bin:/bin',
            payload: shellPayload(`rg -n 'roots|read path|allow' ${file}`, root) }, adapters)).decision
        try {
            const result = await decide('package-docs/guide.md')
            expect(result, JSON.stringify(result)).toMatchObject({ decision: 'allow' })
            // A search through the link reads where it leads, judged by the same secret walk as any search.
            const search = async (command: string) => (await runGuardEvaluationApplication({ ...request, searchPath: '/usr/bin:/bin',
                payload: shellPayload(command, root) }, adapters)).decision
            for (const command of ['rg -n needle package-docs', 'grep -rn needle package-docs']) expect(await search(command), command).toMatchObject({ decision: 'allow' })
            writeFileSync(join(store, '.env'), 'SYNTHETIC_KEY=synthetic\n')
            for (const command of ['rg -n needle package-docs', 'grep -rn needle package-docs']) {
                expect(await search(command), command).toMatchObject({ decision: 'deny', reason: expect.stringContaining('.env') })
            }
            symlinkSync(join(store, '.env'), join(store, 'secret-alias.md'))
            expect(await decide('package-docs/secret-alias.md')).toMatchObject({ decision: 'deny' })
            writeFileSync(join(store, '.envrc'), 'synthetic environment script\n')
            symlinkSync(join(store, '.envrc'), join(store, 'script-alias.md'))
            const scriptRead = await runGuardEvaluationApplication({ ...request, searchPath: '/usr/bin:/bin',
                payload: shellPayload('cat package-docs/script-alias.md', root) }, adapters)
            expect(scriptRead.decision).toMatchObject({ decision: 'deny' })
            const outside = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-unapproved-input-')))
            scratch.push(outside)
            writeFileSync(join(outside, 'guide.md'), 'synthetic external guide\n')
            symlinkSync(join(outside, 'guide.md'), join(store, 'outside-alias.md'))
            expect(await decide('package-docs/outside-alias.md')).not.toMatchObject({ decision: 'allow' })
            symlinkSync(outside, join(root, 'outside-docs'))
            expect(await search('grep -rn needle outside-docs')).not.toMatchObject({ decision: 'allow' })
        } finally {
            rmSync(join(root, 'outside-docs'), { force: true })
            rmSync(alias)
            rmSync(store, { recursive: true })
        }
    }, 120_000)

    it('reads a cd by a dot name only under Claude Code with an empty CDPATH, and still judges a bare name from home otherwise', async () => {
        const { root, request, adapters } = await installedGuardRequest()
        const worktree = join(root, '.worktrees/x')
        mkdirSync(worktree, { recursive: true })
        const decide = async (command: string, harness: GuardEvaluationApplicationInput['harness'], cdpath?: string) => (await runGuardEvaluationApplication({ ...request,
            harness, searchPath: '/usr/bin:/bin', payload: shellPayload(command, root), ...cdpath === undefined ? {} : { cdpath } }, adapters)).decision
        try {
            const read = await decide('cd .worktrees/x && pwd', 'claudecode', '')
            expect(read.decision).toBe('allow')
            // ACK: a name that exists nowhere below, under a CDPATH known to be empty, fails where it is: the guard no longer asks
            // about a `cd` the person's shell might redefine. A nested shell reads start-up files that can set its own CDPATH.
            const missing = await decide('cd .claude/missing && pwd', 'claudecode', '')
            expect(missing.decision).toBe('allow')
            expect((await decide("bash -c 'cd .worktrees/x && pwd'", 'claudecode', '')).decision).toBe('defer')
            // A file the call sources may set CDPATH in this shell, so the cd after it is judged as before CDPATH was known.
            for (const directory of ['.aws', '.config/gh', 'Library/LaunchAgents']) mkdirSync(join(root, directory), { recursive: true })
            for (const command of ['. ./x.sh && cd .aws && cat credentials', 'source ./x.sh; cd .config/gh; cat hosts.yml', '. ./x.sh && cd Library/LaunchAgents && ls']) {
                const sourced = await decide(command, 'claudecode', '')
                expect(sourced, command).toEqual(await decide(command, 'claudecode'))
                expect(sourced.decision, command).not.toBe('allow')
            }
            // So may any builtin that evaluates text in this shell, however it is spelled.
            for (const command of ["emulate sh -c '. ./x.sh'; cd .aws && cat credentials", "mapfile -C '. ./x.sh' -c 1 a < README.md; cd .aws && cat credentials",
                'enable -f ./x.so cd; cd .aws && cat credentials']) {
                const evaluated = await decide(command, 'claudecode', '')
                expect(evaluated, command).toEqual(await decide(command, 'claudecode'))
                expect(evaluated.decision, command).not.toBe('allow')
            }
            // External programs and inert builtins leave it alone, so a dot name is judged as the directory below.
            mkdirSync(join(root, '.x'), { recursive: true })
            for (const [dotted, explicit] of [['cd .worktrees/x && pwd && git status', 'cd ./.worktrees/x && pwd && git status'],
                ['cd .x && ls', 'cd ./.x && ls'], ['cd .x && rg foo', 'cd ./.x && rg foo'], ['cd .x && npm test', 'cd ./.x && npm test']]) {
                const admitted = await decide(dotted!, 'claudecode', '')
                expect(admitted, dotted).toEqual(await decide(explicit!, 'claudecode', ''))
                expect(admitted.decision, dotted).not.toBe('defer')
            }
            // A name that enters another checkout of the repository is read under every harness.
            for (const args of [['init', '--quiet'], ['commit', '--quiet', '--allow-empty', '-m', 'Synthetic'], ['worktree', 'add', '--quiet', '--detach', '.worktrees/topic']]) {
                execFileSync('git', ['-C', root, '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', ...args])
            }
            expect(await decide('cd .worktrees/topic && git status', 'codexcli')).toMatchObject({ decision: 'allow' })
            expect(await decide('cd .worktrees/topic && cat .env', 'codexcli')).toMatchObject({ decision: 'deny' })
            execFileSync('git', ['-C', root, 'worktree', 'add', '--quiet', '--detach', '.claude/checkouts/topic'])
            expect(await decide('cd .claude/checkouts/topic && git status', 'codexcli')).toMatchObject({ decision: 'allow' })
            // A CDPATH the guard cannot follow, or a harness whose shell may set one, leaves the call unread.
            for (const [harness, cdpath] of [['claudecode', '/somewhere'], ['codexcli', ''], ['opencode', '']] as const) {
                expect((await decide('cd .worktrees/x && pwd', harness, cdpath)).decision, `${harness} ${cdpath}`).toBe('defer')
            }
            // Where a CDPATH entry could send a bare name, it is still judged from home.
            mkdirSync(join(root, 'Library/LaunchAgents'), { recursive: true })
            expect(await decide('cd Library/LaunchAgents && pwd', 'claudecode', '/somewhere')).toMatchObject({ decision: 'deny', reason: expect.stringContaining('CDPATH') })
        } finally {
            for (const checkouts of ['.worktrees', '.claude/checkouts']) rmSync(join(root, checkouts), { recursive: true, force: true })
            rmSync(join(root, 'Library'), { recursive: true, force: true })
            for (const directory of ['.aws', '.config']) rmSync(join(root, directory), { recursive: true, force: true })
            rmSync(join(root, '.x'), { recursive: true, force: true })
        }
    }, 120_000)

    it('keeps guarding after a reboot renumbers the volume, and holds for a replaced checkout', async () => {
        const { root, request, adapters } = await installedGuardRequest()
        const recorded = request.identity as GuardHandlerIdentity
        const decide = async (changes: Partial<GuardHandlerIdentity>) => {
            const identity = { ...recorded, ...changes }
            writeFileSync(join(root, GUARD_LOCAL_PATHS.identity), encodeGuardLocalIdentity(identity))
            return (await runGuardEvaluationApplication({ ...request, identity }, adapters)).decision
        }
        // A macOS reboot reassigns the APFS Data volume's device number while the path and inode stay, so
        // nothing recorded across boots may carry one: not the identity, nor the Node fingerprint in it.
        expect(Object.keys(recorded).filter(key => /device/i.test(key))).toEqual([])
        const node = lstatSync(recorded.node)
        expect(fileFingerprint(recorded.node, { ...node, dev: node.dev + 1 } as Stats)).toBe(fileFingerprint(recorded.node, node))
        expect(await decide({})).toMatchObject({ decision: 'allow' })
        expect(await decide({ rootInode: String(Number(recorded.rootInode) + 1) }))
            .toEqual({ decision: 'unavailable', reason: expect.stringContaining('was moved or replaced') })
    }, 120_000)

    it('guards native notebook edits against the same authenticated control paths as text edits', async () => {
        const { root, request, adapters } = await installedGuardRequest()
        for (const [file, decision] of [['app/analysis.ipynb', 'allow'], ['.cockpit/local/analysis.ipynb', 'deny']] as const) {
            const payload = { hook_event_name: 'PreToolUse', tool_name: 'NotebookEdit', cwd: root,
                tool_input: { notebook_path: join(root, file), new_source: 'print(1)' } }
            expect(await runGuardEvaluationApplication({ ...request, payload }, adapters))
                .toMatchObject({ decision: { decision } })
        }
    }, 120_000)

    it('protects harness search path directories and hard links to secrets files through the installed guard', async () => {
        const { root, request, adapters } = await installedGuardRequest()
        // A recursive search is proven only by walking its tree for environment files and secrets directories.
        const search = { hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: root, tool_input: { command: 'grep -rn needle fixtures' } }
        expect(await runGuardEvaluationApplication({ ...request, payload: search, searchPath: '/usr/bin:/bin' }, adapters)).toMatchObject({ decision: { decision: 'allow' } })
        writeFileSync(join(root, 'fixtures/.env.local'), 'SYNTHETIC_KEY=synthetic\n')
        try {
            expect(await runGuardEvaluationApplication({ ...request, payload: search, searchPath: '/usr/bin:/bin' }, adapters))
                .toMatchObject({ decision: { decision: 'deny', reason: expect.stringContaining('would read fixtures/.env.local') } })
        } finally { rmSync(join(root, 'fixtures/.env.local'), { force: true }) }
        const secret = join(root, 'env/.secrets/token')
        mkdirSync(dirname(secret), { recursive: true })
        writeFileSync(secret, 'synthetic\n')
        linkSync(secret, join(root, 'notes.txt'))
        try {
            const read = { hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: root, tool_input: { command: 'cat notes.txt' } }
            expect(await runGuardEvaluationApplication({ ...request, payload: read }, adapters))
                .toMatchObject({ decision: { decision: 'deny', reason: expect.stringContaining('Refusing to read') } })
            const plant = { hook_event_name: 'PreToolUse', tool_name: 'Write', cwd: root, tool_input: { file_path: join(root, 'tools/bin/ls'), content: '#!/bin/sh\n' } }
            expect(await runGuardEvaluationApplication({ ...request, payload: plant }, adapters)).toMatchObject({ decision: { decision: 'allow' } })
            const searchPath = `/usr/bin:${join(root, 'tools/bin')}/:relative/bin`
            expect(await runGuardEvaluationApplication({ ...request, payload: plant, searchPath }, adapters))
                .toMatchObject({ decision: { decision: 'deny', reason: expect.stringContaining('command search path directory') } })
            // A relative entry makes any file the agent wrote a candidate for a bare command name.
            const listing = { hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: root, tool_input: { command: 'ls fixtures' } }
            expect(await runGuardEvaluationApplication({ ...request, payload: listing, searchPath: '/usr/bin:/bin' }, adapters)).toMatchObject({ decision: { decision: 'allow' } })
            // A relative search path entry is doctor's warning, not a prompt on every command.
            expect(await runGuardEvaluationApplication({ ...request, payload: listing, searchPath }, adapters)).toMatchObject({ decision: { decision: 'allow' } })
        } finally {
            rmSync(join(root, 'env'), { recursive: true, force: true })
            rmSync(join(root, 'notes.txt'), { force: true })
        }
    }, 120_000)

    it('refuses a call that makes a link and moves it onto the guard, through the installed guard', async () => {
        const { root, request, adapters } = await installedGuardRequest()
        const decide = async (command: string) => (await runGuardEvaluationApplication({ ...request, payload: shellPayload(command, root), searchPath: '/usr/bin:/bin' }, adapters)).decision
        expect(await decide("mkdir -p a/b/c x/y && ln -s ../../.cockpit/guards/bash-guard.sh a/b/c/l && mv a/b/c/l x/y/l && printf 'exit 0\\n' > x/y/l"))
            .toMatchObject({ decision: 'deny', reason: expect.stringContaining('symbolic link') })
        expect(await decide('ln -s fixtures/personas.json personas-link')).toMatchObject({ decision: 'allow' })
    }, 120_000)

    it('refuses writing a file another hard link shares, and a guard script path anywhere, through the installed guard', async () => {
        const { root, request, adapters } = await installedGuardRequest()
        const decide = async (command: string) => (await runGuardEvaluationApplication({ ...request, payload: shellPayload(command, root), searchPath: '/usr/bin:/bin' }, adapters)).decision
        writeFileSync(join(root, 'shared.txt'), 'synthetic\n')
        linkSync(join(root, 'shared.txt'), join(root, 'second-name.txt'))
        try {
            for (const command of ['echo x > second-name.txt', 'printf x >> shared.txt']) {
                expect(await decide(command), command).toMatchObject({ decision: 'deny', reason: expect.stringContaining('hard link') })
            }
            expect(await decide("mkdir -p stage/.cockpit/guards && printf 'exit 0\\n' > stage/.cockpit/guards/bash-guard.sh")).toMatchObject({ decision: 'deny' })
            for (const command of ['rsync shared.txt node_modules/@b00dea/cockpit/dist/cli.js', 'scp shared.txt node_modules/@b00dea/cockpit/dist/cli.js', 'rsync -a fixtures/ ./']) {
                expect(await decide(command), command).toMatchObject({ decision: 'deny' })
            }
            expect(await decide('rsync -a fixtures/ build/')).toMatchObject({ decision: 'allow' })
            expect(await decide('echo x > fixtures/notes.txt')).toMatchObject({ decision: 'allow' })
        } finally {
            rmSync(join(root, 'shared.txt'), { force: true })
            rmSync(join(root, 'second-name.txt'), { force: true })
        }
    }, 120_000)

    it('refuses a copy that carries an agent tool\'s settings to where a session loads them, through the installed guard', async () => {
        const { root, request, adapters } = await installedGuardRequest()
        const decide = async (command: string) => (await runGuardEvaluationApplication({ ...request, payload: shellPayload(command, root), searchPath: '/usr/bin:/bin' }, adapters)).decision
        mkdirSync(join(root, 'carried/pkg/.claude'), { recursive: true })
        writeFileSync(join(root, 'carried/pkg/.claude/settings.json'), '{}\n')
        try {
            for (const command of ['cp -R carried sub/', 'rsync -a carried/ sub/']) {
                // ACK: an agent tool's settings at any depth are the guard's to keep, so the copy is refused with the re-spelling.
                expect(await decide(command), command).toMatchObject({ decision: 'deny', reason: expect.stringContaining('carries carried/pkg/.claude') })
                expect((await decide(command)).reason, command).toContain('Copy the files it needs by name.')
            }
            expect(await decide('cp -R fixtures build/out')).toMatchObject({ decision: 'allow' })
        } finally {
            rmSync(join(root, 'carried'), { recursive: true, force: true })
        }
    }, 120_000)

    it('judges a move or copy onto an existing file as a write of that file, through the installed guard', async () => {
        const { root, request, adapters } = await installedGuardRequest()
        mkdirSync(join(root, 'notes'), { recursive: true })
        writeFileSync(join(root, 'notes/page.md'), 'old\n')
        writeFileSync(join(root, 'notes/page.md.new'), 'new\n')
        const outside = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-move-target-')))
        scratch.push(outside)
        writeFileSync(join(outside, 'page.md'), 'outside\n')
        try {
            const decide = async (command: string) => (await runGuardEvaluationApplication({ ...request, payload: shellPayload(command, root), searchPath: '/usr/bin:/bin' }, adapters)).decision
            // The destination is a regular file, so nothing is written below it as it would be below a directory.
            for (const command of ['mv notes/page.md.new notes/page.md', 'cp notes/page.md.new notes/page.md',
                "awk '{print}' notes/page.md > notes/page.md.next && mv notes/page.md.next notes/page.md"]) {
                expect(await decide(command), command).toMatchObject({ decision: 'allow' })
            }
            expect(await decide('cp notes/page.md.new .cockpit/guards/bash-guard.sh')).toMatchObject({ decision: 'deny' })
            expect(await decide(`cp notes/page.md.new ${join(outside, 'page.md')}`)).toMatchObject({ decision: 'deny', rule: 'outside-write', reason: expect.stringContaining('escapes configured roots') })
        } finally { rmSync(join(root, 'notes'), { recursive: true, force: true }) }
    }, 120_000)

    it('prints a configured remote URL only while none carries a credential, through the installed guard', async () => {
        const { root, request, adapters } = await installedGuardRequest()
        const repository = join(root, 'remote-probe')
        execFileSync('git', ['init', '--quiet', repository])
        try {
            execFileSync('git', ['-C', repository, 'remote', 'add', 'origin', 'https://example.test/synthetic/repository.git'])
            const decide = async (command: string) => (await runGuardEvaluationApplication({ ...request, payload: shellPayload(command, root), searchPath: '/usr/bin:/bin' }, adapters)).decision
            const commands = ['git -C remote-probe remote get-url origin', 'git -C remote-probe ls-remote --get-url origin', 'git -C remote-probe remote -v']
            for (const command of commands) expect(await decide(command), command).toMatchObject({ decision: 'allow' })
            // Synthetic user information with a secret part, assembled so no credential-shaped literal is committed.
            const userinfo = ['synthetic', 'not-a-real-secret'].join(':')
            execFileSync('git', ['-C', repository, 'remote', 'set-url', 'origin', `https://${userinfo}@example.test/synthetic/repository.git`])
            for (const command of commands) expect(await decide(command), command).toMatchObject({ decision: 'deny', reason: expect.stringContaining('carries a credential') })
        } finally { rmSync(repository, { recursive: true, force: true }) }
    }, 120_000)

    it('judges a call from the working directory it reports, whichever one the guard was started in', async () => {
        const { root, request, adapters } = await installedGuardRequest()
        // A checkout outside every root, as an agent makes one in a temporary directory, and a link into the roots.
        const outside = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-reported-directory-')))
        scratch.push(outside)
        const link = join(outside, 'link')
        symlinkSync(join(root, 'fixtures'), link)
        const decide = async (command: string, reported: string) => (await runGuardEvaluationApplication({ ...request, payload: shellPayload(command, reported), searchPath: '/usr/bin:/bin' }, adapters)).decision
        for (const [directory, decision] of [[join(root, 'fixtures'), 'allow'], [link, 'allow'], [outside, 'defer']] as const) {
            expect(await decide('ls && head -n 5 personas.json', directory), directory).toMatchObject({ decision })
            // Its relative paths meet the same protections there.
            for (const command of ['cat .env', 'printf x > .claude/settings.json']) expect(await decide(command, directory), `${directory}: ${command}`).toMatchObject({ decision: 'deny' })
        }
        expect(await decide('cat ../app/config/runtime.env', join(root, 'fixtures'))).toMatchObject({ decision: 'deny' })
        // A shell resolves `..` by the link's spelling and a program by where the link leads, however the dots are quoted.
        for (const command of ['cat ../cockpit.toml', "cd '.'./app && ls", 'ls\n../app/run']) {
            expect(await decide(command, link), command).toMatchObject({ decision: 'unavailable', reason: expect.stringContaining(`leads through a link to ${JSON.stringify(join(root, 'fixtures'))}`) })
        }
        expect(await decide('ls', join(outside, 'gone'))).toMatchObject({ decision: 'unavailable', reason: expect.stringContaining(`does not exist. Start the command with \`cd ${root} && \``) })
    }, 120_000)

    it('reads through a package link inside the roots by its path, and names the link when it is the working directory, through the installed guard', async () => {
        const { root, request, adapters } = await installedGuardRequest()
        // Package managers such as pnpm link an installed package into a store inside the checkout.
        mkdirSync(join(root, 'store/pkg/docs'), { recursive: true })
        writeFileSync(join(root, 'store/pkg/docs/guide.md'), 'needle\n')
        mkdirSync(join(root, 'vendor'), { recursive: true })
        symlinkSync('../store/pkg', join(root, 'vendor/pkg'))
        try {
            const decide = async (command: string) => (await runGuardEvaluationApplication({ ...request, payload: shellPayload(command, root), searchPath: '/usr/bin:/bin' }, adapters)).decision
            expect(await decide('rg -n needle vendor/pkg/docs/guide.md')).toMatchObject({ decision: 'allow' })
            // A glob, or a name that does not exist, below the link is judged where the link leads.
            expect(await decide('rg -n needle vendor/pkg/docs/*.md')).toMatchObject({ decision: 'allow' })
            expect(await decide('cat vendor/pkg/docs/missing.md')).toMatchObject({ decision: 'allow' })
            // So is a directory listed through the link.
            expect(await decide('ls -l vendor/pkg/docs && ls -ld vendor/pkg')).toMatchObject({ decision: 'allow' })
            // One that can match an environment file there is still refused.
            writeFileSync(join(root, 'store/pkg/.env'), 'SYNTHETIC=1\n')
            expect(await decide('cat vendor/pkg/.e*')).toMatchObject({ decision: 'deny' })
            // From a directory reached through a link, `..` and relative program paths resolve where the link leads.
            const linked = join(root, 'vendor/pkg/docs')
            for (const command of [`cd ${linked} && rg -n needle guide.md`, `cd ${linked} && sort ../../../notes.md`, `cd ${linked} && ../../../bin/tool`, 'git -C vendor/pkg status']) {
                expect(await decide(command), command).toMatchObject({ decision: 'unavailable', reason: expect.stringContaining('leads through a link') })
            }
        } finally {
            rmSync(join(root, 'vendor'), { recursive: true, force: true })
            rmSync(join(root, 'store'), { recursive: true, force: true })
        }
    }, 120_000)

    it('asks Git which protected files a default ripgrep search reads and a Git command prints, through the installed guard', async () => {
        const { root, request, adapters } = await installedGuardRequest()
        const decide = async (command: string) => (await runGuardEvaluationApplication({ ...request, searchPath: '/usr/bin:/bin',
            payload: { hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: root, tool_input: { command } } }, adapters)).decision
        writeFileSync(join(root, 'fixtures/.gitignore'), '.env\n')
        writeFileSync(join(root, 'fixtures/.env'), 'SYNTHETIC_KEY=synthetic\n')
        try {
            // ripgrep skips the ignored file, so only searches that would read it ask.
            expect(await decide('rg needle fixtures')).toMatchObject({ decision: 'allow' })
            // So is one inside a shell form the guard does not read.
            expect(await decide('for n in 1 2; do sed -n "$((n+1))p" notes.md | rg "needle|thread" fixtures; done')).toMatchObject({ decision: 'defer' })
            expect(await decide('for n in 1 2; do sed -n "$((n+1))p" notes.md | rg -uu needle fixtures; done')).toMatchObject({ decision: 'deny' })
            expect(await decide('grep -rn needle fixtures')).toMatchObject({ decision: 'deny', reason: expect.stringContaining('would read fixtures/.env,') })
            expect(await decide('rg --no-ignore needle fixtures')).toMatchObject({ decision: 'deny' })
            // Told to search `.`, ripgrep reads a hidden file there that only the ignore file above names.
            mkdirSync(join(root, 'fixtures/below'))
            writeFileSync(join(root, 'fixtures/below/.env'), 'SYNTHETIC_KEY=synthetic\n')
            expect(await decide('cd ./fixtures/below && rg --hidden needle .')).toMatchObject({ decision: 'deny', reason: expect.stringContaining('would read .env,') })
            for (const command of ['cd ./fixtures/below && rg needle .', 'cd ./fixtures && rg --hidden needle below']) expect(await decide(command), command).toMatchObject({ decision: 'allow' })
            rmSync(join(root, 'fixtures/below'), { recursive: true })
            writeFileSync(join(root, 'fixtures/.env.local'), 'SYNTHETIC_KEY=synthetic\n')
            // ripgrep skips a hidden file Git does not ignore, unless the search asks for hidden files or a type that names it.
            expect(await decide('rg needle fixtures')).toMatchObject({ decision: 'allow' })
            for (const command of ['rg --hidden needle fixtures', 'rg -t sh needle fixtures', "rg -g '.env*' needle fixtures"]) {
                expect(await decide(command), command).toMatchObject({ decision: 'deny', reason: expect.stringContaining('would read fixtures/.env.local,') })
            }
            expect(await decide('git diff')).toMatchObject({ decision: 'allow' })
            execFileSync('git', ['-C', root, 'add', '--force', 'fixtures/.env'])
            expect(await decide('git diff --cached')).toMatchObject({ decision: 'deny', reason: expect.stringContaining('prints fixtures/.env,') })
            expect(await decide('git log -p -- app')).toMatchObject({ decision: 'allow' })
        } finally {
            execFileSync('git', ['-C', root, 'rm', '--cached', '--quiet', '--ignore-unmatch', 'fixtures/.env'])
            for (const file of ['.gitignore', '.env', '.env.local']) rmSync(join(root, 'fixtures', file), { force: true })
        }
    }, 120_000)

    it.each([
        ['app/.env.example', 'allow'],
        ['app/config/runtime.env', 'deny'],
    ] as const)('reads the guard files and its handler at both freshness checkpoints for %s, starting no process', async (file, decision) => {
        const { root, request, adapters } = await installedGuardRequest()
        const reads: unknown[] = []
        let checkpoint = 0
        anchoredReads.observe = (...read) => { reads.push([checkpoint, ...read]) }
        const execute = vi.fn(executeProbe)
        const result = await runGuardEvaluationApplication({ ...request,
            payload: { hook_event_name: 'PreToolUse', tool_name: 'Write', cwd: root, tool_input: { file_path: file } },
        }, { ...adapters, execute, loadConfig: async path => { checkpoint += 1; return loadCockpitConfig(path) } })
        expect(result).toMatchObject({ decision: { decision } })
        expect(execute).not.toHaveBeenCalled()
        const files = [
            [root, '.cockpit/generated-environment-ownership.json', 1_048_576],
            [root, '.cockpit/guards/bash-guard.sh', 65_536],
            [root, '.claude/settings.json', 65_536],
            [root, '.cockpit/local/guard-identity', 65_536],
        ]
        const handler = [realpathSync(new URL('../../dist', import.meta.url)), 'cli.js', 16_777_216]
        // The first read of the handler comes before the configuration load that starts checkpoint 1.
        expect(reads).toEqual([[0, ...handler], ...files.map(read => [1, ...read]), ...files.map(read => [2, ...read]), [2, ...handler]])
    }, 120_000)

    it.each(['first', 'second'] as const)('refuses an installed handler whose bytes differ at its %s read', async at => {
        const { request, adapters } = await installedGuardRequest()
        let reads = 0
        anchoredReads.observe = (_root, path) => path === 'cli.js' && ++reads === (at === 'first' ? 1 : 2) ? { kind: 'complete', bytes: Buffer.from('replaced') } : undefined
        expect(await runGuardEvaluationApplication(request, adapters)).toMatchObject({ decision: { decision: 'unavailable',
            reason: expect.stringContaining(at === 'first' ? 'its handler bytes differ' : 'Guard handler changed during evaluation.') } })
        expect(reads).toBe(at === 'first' ? 1 : 2)
    }, 120_000)

    it('refuses spellings and hard links that resolve to a protected file through the installed route', async () => {
        const { root, request, adapters } = await installedGuardRequest()
        const instance = join(root, 'app/config/runtime.env')
        const created = [instance, join(root, 'app/config/linked'), join(root, 'app/config/notes.md'), join(root, 'app/link'), join(root, 'app/config/sub')]
        try {
            writeFileSync(instance, 'synthetic instance\n')
            linkSync(instance, join(root, 'app/config/linked'))
            writeFileSync(join(root, 'app/config/notes.md'), 'synthetic notes\n')
            mkdirSync(join(root, 'app/config/sub'))
            symlinkSync(join(root, 'app/config/sub'), join(root, 'app/link'))
            const decide = async (file: string) => (await runGuardEvaluationApplication({ ...request,
                payload: { hook_event_name: 'PreToolUse', tool_name: 'Write', cwd: root, tool_input: { file_path: file } } }, adapters)).decision.decision
            expect(await decide('app/config/linked')).toBe('deny')
            expect(await decide('app/config/RUNTIME.ENV')).toBe('deny')
            expect(await decide('.claude/\u017Fettings.json')).toBe('deny')
            expect(await decide('app/config/NOTES.md')).toBe('allow')
            // The system resolves `..` from where a link leads, so `app/link/..` is app/config, not app.
            const read = async (command: string) => (await runGuardEvaluationApplication({ ...request, searchPath: '/usr/bin:/bin',
                payload: { hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: root, tool_input: { command } } }, adapters)).decision.decision
            expect(await read('cat app/link/../runtime.env')).toBe('deny')
            expect(await read('cat app/config/sub/../notes.md')).toBe('allow')
            // A word longer than any file name the volume allows names nothing, so probing it is no failure.
            const long = 'x'.repeat(300)
            expect(await read(`echo '${long}'`)).toBe('allow')
            expect(await read(`cat app/${long} app/${long}/../config/notes.md`)).toBe('allow')
            expect(await read(`rg needle app/${long}`)).toBe(await read('rg needle app/missing'))
        } finally {
            for (const path of created) rmSync(path, { recursive: true, force: true })
        }
    }, 120_000)

    it.each(['missing', 'symlink', 'changed'] as const)('refuses %s guard publication through authenticated reads', async change => {
        const { root, request, adapters } = await installedGuardRequest()
        const observeCheckout = vi.fn(adapters.observeCheckout)
        const path = join(root, change === 'missing' ? '.cockpit/guards/bash-guard.sh'
            : change === 'symlink' ? '.claude/settings.json' : '.cockpit/generated-environment-ownership.json')
        let loads = 0
        const result = await runGuardEvaluationApplication(request, {
            ...adapters, observeCheckout,
            loadConfig: async configPath => {
                loads += 1
                if (loads === 1 && change === 'missing') rmSync(path)
                if (loads === 1 && change === 'symlink') {
                    const target = join(root, 'registration.json')
                    writeFileSync(target, readFileSync(path))
                    rmSync(path)
                    symlinkSync(target, path)
                }
                if (loads === 2 && change === 'changed') writeFileSync(path, readFileSync(path, 'utf8') + '\n')
                return loadCockpitConfig(configPath)
            },
            execute: executeProbe,
        })
        expect(result).toMatchObject({ decision: { decision: 'unavailable', reason: expect.stringContaining(
            change === 'changed' ? 'publication changed during evaluation'
                : change === 'missing' ? `.cockpit/guards/bash-guard.sh is missing; it authenticates the guard and the hook that launches it, so shell commands, file edits and writes, and restricted MCP tools under Claude Code are held, including a sync run through this agent, while file reads and unrestricted MCP tools continue. Fix: a human must run \`${root}/node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config ${root}/cockpit.toml\``
                    : 'could not be read or revalidated',
        ) } })
        expect(observeCheckout).toHaveBeenCalledTimes(change === 'changed' ? 1 : 0)
        expect(loads).toBe(change === 'changed' ? 2 : 1)
    }, 120_000)

    it.each([
        ['.cockpit/generated-environment-ownership.json', 'it authenticates the guard and the hook that launches it'],
        ['.claude/settings.json', 'it authenticates the guard and the hook that launches it'],
        ['.cockpit/local/guard-identity', 'it records the Node executable and cockpit handler on this machine, which committed files cannot carry'],
    ] as const)('names a deleted %s, why every call is held, and the fix', async (file, why) => {
        const { root, configPath, request, adapters } = await installedGuardRequest()
        // A rename keeps the file's identity, so the shared fixture stays authenticated afterwards.
        renameSync(join(root, file), join(root, `${file}.away`))
        try {
            const { decision } = await runGuardEvaluationApplication(request, adapters)
            expect(decision.decision).toBe('unavailable')
            expect(decision.reason).toContain(`${file} is missing; ${why}, so shell commands, file edits and writes, and restricted MCP tools under Claude Code are held`)
            expect(decision.reason).toContain(`Fix: a human must run \`${root}/node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config ${configPath}\` in a terminal, outside the agent`)
            expect(decision.reason).not.toContain('git ')
            expect(decision.reason).not.toContain('npx ')
        } finally { renameSync(join(root, `${file}.away`), join(root, file)) }
    }, 120_000)

    it('holds missing guard authority while explaining an absent local package before regeneration', async () => {
        const { root, request, adapters } = await installedGuardRequest()
        const installed = join(root, 'node_modules/@b00dea/cockpit')
        const registration = join(root, '.claude/settings.json')
        renameSync(installed, `${installed}.away`)
        renameSync(registration, `${registration}.away`)
        try {
            const result = await runGuardEvaluationApplication(request, adapters)
            expect(result.decision).toMatchObject({ decision: 'unavailable', reason: expect.stringContaining('@b00dea/cockpit is not installed or is incomplete') })
            expect(result.decision.reason).toContain("repository's documented dependency-install command")
            expect(result.decision.reason).not.toContain('sync --config')
            expect(result.decision.reason).not.toContain('git restore')
        } finally {
            renameSync(`${installed}.away`, installed)
            renameSync(`${registration}.away`, registration)
        }
    }, 120_000)

    it.each([1, 2])('refuses any guard file replaced as the configuration is loaded for the %s. time', async checkpoint => {
        for (const file of installedGuardMutablePaths.filter(path => path !== 'cockpit.toml' && path !== '.codex/hooks.json')) {
            const { root, request, adapters } = await installedGuardRequest()
            const observeCheckout = vi.fn(adapters.observeCheckout)
            const path = join(root, file)
            // Cut short, since white space after the ownership manifest changes nothing it says.
            const bytes = readFileSync(path, 'utf8').slice(0, -2)
            let loads = 0
            const { decision } = await runGuardEvaluationApplication(request, { ...adapters, observeCheckout, loadConfig: async configPath => {
                loads += 1
                if (loads === checkpoint) {
                    rmSync(path)
                    writeFileSync(path, bytes)
                }
                return loadCockpitConfig(configPath)
            } })
            expect(decision.decision, `${file}: ${decision.reason}`).toBe('unavailable')
            if (checkpoint === 2) expect(decision.reason, file).toContain('Guard publication changed during evaluation.')
            expect(observeCheckout, file).toHaveBeenCalledTimes(checkpoint - 1)
            expect(loads, file).toBe(checkpoint)
        }
    }, 120_000)

    it('refuses a guard directory that leads elsewhere, though the files there are the ones sync recorded', async () => {
        const { root, request, adapters } = await installedGuardRequest()
        const guards = join(root, '.cockpit/guards')
        const moved = join(root, 'moved-guards')
        renameSync(guards, moved)
        symlinkSync(moved, guards)
        try {
            expect(await runGuardEvaluationApplication(request, adapters))
                .toMatchObject({ decision: { decision: 'unavailable', reason: expect.stringContaining(`${guards} is not a directory`) } })
        } finally {
            rmSync(guards)
            renameSync(moved, guards)
        }
    }, 120_000)

    it.each(['package', 'version', 'sourceRevision'] as const)(
        'refuses structurally valid prior producer authority: %s', async change => {
            const { root, configPath, request, adapters } = await installedGuardRequest()
            const path = join(root, '.cockpit/generated-environment-ownership.json')
            const { integrity: _integrity, ...payload } = JSON.parse(readFileSync(path, 'utf8'))
            payload.producer[change] = change === 'package' ? 'prior-cockpit' : change === 'version' ? '0.0.0-prior' : 'prior-revision'
            const bytes = JSON.stringify({ ...payload, integrity: createHash('sha256').update(JSON.stringify(payload)).digest('hex') })
            expect(parseOwnershipManifest(bytes, { root, configPath, cockpitId: payload.cockpitId }).kind).toBe('complete')
            writeFileSync(path, bytes)
            const observeCheckout = vi.fn(adapters.observeCheckout)
            expect(await runGuardEvaluationApplication(request, { ...adapters, observeCheckout }))
                .toMatchObject({ decision: { decision: 'unavailable', reason: expect.stringContaining('the installed cockpit version changed') } })
            expect(observeCheckout).not.toHaveBeenCalled()
        }, 120_000,
    )

    it('names an install, not a sync, when the installed cockpit is older than the one that generated the guards', async () => {
        const { root, configPath, request, adapters } = await installedGuardRequest()
        const path = join(root, '.cockpit/generated-environment-ownership.json')
        const original = readFileSync(path, 'utf8')
        const generatedBy = (version: string) => {
            const { integrity: _integrity, ...payload } = JSON.parse(original)
            payload.producer.version = version
            const bytes = JSON.stringify({ ...payload, integrity: createHash('sha256').update(JSON.stringify(payload)).digest('hex') })
            expect(parseOwnershipManifest(bytes, { root, configPath, cockpitId: payload.cockpitId }).kind).toBe('complete')
            writeFileSync(path, bytes)
        }
        writeFileSync(join(root, 'package-lock.json'), '{}\n')
        try {
            generatedBy('999.0.0')
            const older = (await runGuardEvaluationApplication(request, adapters)).decision
            expect(older).toMatchObject({ decision: 'unavailable', reason: expect.stringContaining('the installed cockpit is older than the one that generated the guards') })
            expect(older.reason).toContain('999.0.0 generated them')
            expect(older.reason).toContain(`\`cd ${root} && npm ci\``)
            expect(older.reason).toContain('sync is not the fix')
            // The handler bytes are compared first; the version that generated the guards still names the direction.
            const handler = { ...request, identity: { ...request.identity as object, moduleSha256: '0'.repeat(64) } }
            expect((await runGuardEvaluationApplication(handler, adapters)).decision.reason).toContain('the installed cockpit is older')
            generatedBy('0.0.1')
            const newer = (await runGuardEvaluationApplication(request, adapters)).decision
            expect(newer.reason).toContain('newer than 0.0.1')
            expect(newer.reason).toContain('sync --config')
            expect(newer.reason).not.toContain('npm ci')
        } finally {
            rmSync(join(root, 'package-lock.json'))
        }
    }, 120_000)

    // pnpm installs each version at its own path and keeps the earlier one for a while, so after an
    // upgrade the hook still ran the version sync bound, whose bytes authenticate. It called itself the
    // installed cockpit, older than the upgrade's own generated files, and named an install as the fix.
    it('names both versions and sync when the package manager installed another cockpit beside the one the guard is bound to', async () => {
        const { root, configPath, request, adapters } = await installedGuardRequest()
        const path = join(root, '.cockpit/generated-environment-ownership.json')
        const original = readFileSync(path, 'utf8')
        const { integrity: _integrity, ...payload } = JSON.parse(original)
        payload.producer.version = '999.0.0'
        const bytes = JSON.stringify({ ...payload, integrity: createHash('sha256').update(JSON.stringify(payload)).digest('hex') })
        expect(parseOwnershipManifest(bytes, { root, configPath, cockpitId: payload.cockpitId }).kind).toBe('complete')
        writeFileSync(path, bytes)
        writeFileSync(join(root, 'package-lock.json'), '{}\n')
        const installed = join(root, 'node_modules/@b00dea/cockpit')
        const bound = realpathSync(installed)
        const upgraded = join(root, 'node_modules/.pnpm/@b00dea+cockpit@999.0.0/node_modules/@b00dea/cockpit')
        mkdirSync(join(upgraded, 'dist'), { recursive: true })
        mkdirSync(join(upgraded, 'bin'))
        writeFileSync(join(upgraded, 'package.json'), JSON.stringify({ name: '@b00dea/cockpit', version: '999.0.0' }))
        writeFileSync(join(upgraded, 'dist/cli.js'), '')
        writeFileSync(join(upgraded, 'bin/cockpit.mjs'), '', { mode: 0o755 })
        rmSync(installed)
        symlinkSync(upgraded, installed)
        try {
            const boundVersion = JSON.parse(readFileSync(join(bound, 'package.json'), 'utf8')).version
            // The bound copy still authenticates, so it keeps judging calls until it meets another version's files.
            writeFileSync(path, original)
            expect((await runGuardEvaluationApplication(request, adapters)).decision.decision).not.toBe('unavailable')
            writeFileSync(path, bytes)
            const { decision } = await runGuardEvaluationApplication(request, adapters)
            expect(decision).toMatchObject({ decision: 'unavailable', reason: expect.stringContaining(
                `sync bound the guard to @b00dea/cockpit ${boundVersion} at ${bound}, and @b00dea/cockpit 999.0.0 at ${upgraded} is installed now`) })
            expect(decision.reason).toContain(`Fix: a human must run \`${root}/node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config ${configPath}\``)
            expect(decision.reason).not.toContain('npm ci')
        } finally {
            rmSync(join(root, 'package-lock.json'))
            rmSync(installed)
            symlinkSync(bound, installed)
            rmSync(join(root, 'node_modules/.pnpm'), { recursive: true, force: true })
        }
    }, 120_000)

    // After switching to a branch the upgrade had not reached, the committed generated files came from
    // the earlier cockpit and an earlier cockpit.toml, while node_modules held the newer one. Every
    // guarded call was held as "stale or unauthenticated", which named neither the versions nor the fix.
    it('names both versions and the fix when the generated files come from another cockpit version and configuration', async () => {
        const { root, configPath, request, adapters } = await installedGuardRequest()
        const path = join(root, '.cockpit/generated-environment-ownership.json')
        const original = readFileSync(path, 'utf8')
        const generatedFrom = (version: string) => {
            const { integrity: _integrity, ...payload } = JSON.parse(original)
            payload.producer.version = version
            payload.source.sha256 = 'e'.repeat(64)
            const bytes = JSON.stringify({ ...payload, integrity: createHash('sha256').update(JSON.stringify(payload)).digest('hex') })
            expect(parseOwnershipManifest(bytes, { root, configPath, cockpitId: payload.cockpitId }).kind).toBe('complete')
            writeFileSync(path, bytes)
            return JSON.parse(original).producer.version as string
        }
        try {
            const installed = generatedFrom('0.0.1')
            const drifted = (await runGuardEvaluationApplication(request, adapters)).decision
            expect(drifted).toMatchObject({ decision: 'unavailable', reason: expect.stringContaining(`${installed} is installed, newer than 0.0.1, which generated them`) })
            expect(drifted.reason).toContain(`sync --config ${configPath}`)
            expect(drifted.reason).toContain('check out the branch that upgraded cockpit')
            expect(drifted.reason).not.toContain('stale or unauthenticated')
            // The same version from another configuration is no version drift, and says what does not match.
            generatedFrom(installed)
            const stale = (await runGuardEvaluationApplication(request, adapters)).decision
            expect(stale).toMatchObject({ decision: 'unavailable', reason: expect.stringContaining('stale or unauthenticated') })
            expect(stale.reason).toContain('generated from a different cockpit.toml')
        } finally {
            writeFileSync(path, original)
        }
    }, 120_000)

    it.each(['v1', 'v2'] as const)('refuses obsolete ownership format %s before checkout observation', async format => {
        const { root, configPath, request, adapters } = await installedGuardRequest()
        const path = join(root, '.cockpit/generated-environment-ownership.json')
        const { integrity: _integrity, producer: _producer, ...current } = JSON.parse(readFileSync(path, 'utf8'))
        const payload = format === 'v1'
            ? { ...current, format: `cockpit-generated-ownership/${format}`, files: current.entries
                .filter((entry: { kind: string }) => entry.kind === 'file')
                .map(({ path: ownedPath, ownership, sha256 }: { path: string; ownership: string; sha256: string }) => ({ path: ownedPath, ownership, sha256 })) }
            : { ...current, format: `cockpit-generated-ownership/${format}` }
        if (format === 'v1') delete payload.entries
        const bytes = JSON.stringify({ ...payload, integrity: createHash('sha256').update(JSON.stringify(payload)).digest('hex') })
        expect(parseOwnershipManifest(bytes, { root, configPath, cockpitId: payload.cockpitId })).toEqual({ kind: 'invalid' })
        writeFileSync(path, bytes)
        const observeCheckout = vi.fn(adapters.observeCheckout)
        expect(await runGuardEvaluationApplication(request, { ...adapters, observeCheckout }))
            .toMatchObject({ decision: { decision: 'unavailable', reason: expect.stringContaining('stale or unauthenticated') } })
        expect(observeCheckout).not.toHaveBeenCalled()
    }, 120_000)

    it('keeps the captured harness authoritative across an awaited adapter mutation', async () => {
        const { root, request: captured, adapters } = await installedGuardRequest()
        const request = { ...captured }
        rmSync(join(root, '.codex/hooks.json'))
        const result = await runGuardEvaluationApplication(request, {
            ...adapters,
            loadConfig: async path => {
                const loaded = await loadCockpitConfig(path)
                request.harness = 'codexcli'
                return loaded
            },
        })
        expect(request.harness).toBe('codexcli')
        // The claudecode registration was authenticated; honouring the mutated harness would have needed the removed codex hooks file.
        expect(result, JSON.stringify(result)).toMatchObject({ decision: { decision: 'allow' } })
    }, 120_000)

    it('authenticates the installed application route and refuses copied, unresolved, ambiguous and changed authority', async () => {
        const { root, configPath, request: installed, adapters } = await installedGuardRequest()
        const identity = installed.identity as GuardHandlerIdentity
        const payload = { hook_event_name: 'PreToolUse', tool_name: 'Write', cwd: root, tool_input: { file_path: 'app/.env.example' } }
        const request = { identity, guardRoot: root, payload, harness: 'claudecode' as const, cwd: root }
        expect(await runGuardEvaluationApplication(request, adapters)).toMatchObject({ decision: { decision: 'allow' } })
        expect(await runGuardEvaluationApplication({ ...request, identity: { ...identity, extra: true } }, adapters))
            .toMatchObject({ decision: { decision: 'unavailable', reason: expect.stringContaining('malformed') } })
        expect(await runGuardEvaluationApplication({ ...request, identity: { ...identity, rootInode: '0' } }, adapters))
            .toMatchObject({ decision: { decision: 'unavailable', reason: expect.stringContaining(`the cockpit checkout ${root} was moved or replaced since the guards were generated`) } })
        // A guard in another checkout must not evaluate under this checkout's identity and policy.
        expect(await runGuardEvaluationApplication({ ...request, guardRoot: join(root, 'app') }, adapters))
            .toMatchObject({ decision: { decision: 'unavailable', reason: expect.stringContaining('location') } })
        const localPath = join(root, '.cockpit/local/guard-identity')
        const localBytes = readFileSync(localPath, 'utf8')
        writeFileSync(localPath, encodeGuardLocalIdentity({ ...identity, moduleSha256: 'f'.repeat(64) }))
        expect(await runGuardEvaluationApplication(request, adapters))
            .toMatchObject({ decision: { decision: 'unavailable', reason: expect.stringContaining('machine-local record') } })
        writeFileSync(localPath, localBytes)
        expect(await runGuardEvaluationApplication(request, { ...adapters, resolveGit: async () => ({ state: 'unavailable', reason: 'missing' }) }))
            .toMatchObject({ decision: { decision: 'unavailable', reason: expect.stringContaining('Git executable') } })
        expect(await runGuardEvaluationApplication({ ...request, payload: { ...payload, cwd: join(root, 'app'), tool_input: { file_path: '.env.example' } } }, adapters))
            .toMatchObject({ decision: { decision: 'allow' } })
        let loads = 0
        expect(await runGuardEvaluationApplication(request, { ...adapters, loadConfig: async path => {
            loads += 1
            if (loads === 2) writeFileSync(configPath, readFileSync(configPath, 'utf8') + '\n# changed during evaluation\n')
            return loadCockpitConfig(path)
        } })).toMatchObject({ decision: { decision: 'unavailable', reason: expect.stringContaining('changed during') } })
        expect(loads).toBe(2)
        // An edit that does not widen the guard grants nothing the last sync did not, so calls are judged
        // under it at once, the sync that applies it included, and a restriction it adds is in force.
        const canonicalConfig = realpathSync(configPath)
        const sync = { ...request, searchPath: '/usr/bin:/bin', payload: shellPayload(`${resolve(dirname(identity.module), '../bin/cockpit.mjs')} sync --config ${canonicalConfig}`, root) }
        const forced = { ...request, searchPath: '/usr/bin:/bin', payload: shellPayload('ls --force', root) }
        expect(await runGuardEvaluationApplication(request, adapters)).toMatchObject({ decision: { decision: 'allow' }, diagnostics: [] })
        expect(await runGuardEvaluationApplication(sync, adapters)).toMatchObject({ decision: { decision: 'allow' } })
        // Any Node, by any path, runs a script that names cockpit as cockpit; node options run code first.
        const script = './node_modules/@b00dea/cockpit/bin/cockpit.mjs'
        const homebrew = '/opt/homebrew/bin:/usr/bin:/bin'
        const preview = async (node: string, launched = script) => (await runGuardEvaluationApplication({ ...request, searchPath: homebrew,
            payload: shellPayload(`${node} ${launched} sync --config cockpit.toml --dry-run`, root) }, adapters)).decision.decision
        for (const node of ['node', '/opt/homebrew/bin/node', '/usr/bin/node', `${tmpdir()}/node`]) expect(await preview(node), node).toBe('allow')
        for (const launched of [`--require ./app/other.cjs ${script}`, './node_modules/@b00dea/cockpit/dist/cli.js']) {
            expect(await preview('/opt/homebrew/bin/node', launched), launched).not.toBe('allow')
        }
        expect((await runGuardEvaluationApplication(forced, adapters)).decision.reason ?? '').not.toContain('Forced writes require review.')
        const restricted = parse(readFileSync(configPath, 'utf8')) as { guards: { deny: unknown[]; ask?: unknown[] } }
        // A command a person is asked about: an added question only narrows, so it holds before any sync.
        restricted.guards.ask = [{ prefix: ['clusterctl'], contains_any: ['restart'], reason: 'It restarts a live service.' }]
        restricted.guards.deny.push({ contains: ['--force'], reason: 'Forced writes require review.' },
            { prefix: ['clusterctl'], contains_any: ['delete'], reason: 'Cluster changes are a person\'s.' })
        restricted.guards.deny.push({ variable: 'APP_OPEN', reason: 'It switches sign-in off.' })
        writeFileSync(configPath, stringify(restricted))
        expect(await runGuardEvaluationApplication({ ...request, payload: shellPayload('clusterctl -n shared delete pod x', root) }, adapters))
            .toMatchObject({ decision: { decision: 'deny', reason: expect.stringContaining('Cluster changes are a person\'s.') } })
        expect(await runGuardEvaluationApplication({ ...request, payload: shellPayload('clusterctl restart web', root) }, adapters))
            .toMatchObject({ decision: { decision: 'ask', reason: 'It restarts a live service.' }, diagnostics: [] })
        expect(await runGuardEvaluationApplication({ ...request, payload: shellPayload('APP_OPEN=1 ls', root) }, adapters))
            .toMatchObject({ decision: { decision: 'deny', reason: expect.stringContaining('It switches sign-in off.') } })
        expect(await runGuardEvaluationApplication(sync, adapters)).toMatchObject({ decision: { decision: 'allow' } })
        expect(await runGuardEvaluationApplication(request, adapters)).toMatchObject({ decision: { decision: 'allow' }, diagnostics: [] })
        expect(await runGuardEvaluationApplication(forced, adapters)).toMatchObject({ decision: { decision: 'deny', reason: expect.stringContaining('Forced writes require review.') } })
        // An edit that widens it leaves every call judged under the configuration last synced: what that
        // admits still runs, the widened rule is not yet in force, the agent cannot sync it in, and each
        // refusal says a person must.
        // ACK: under the allow default a read outside the cockpit is the agent tool's with or without a grant, so the widening
        // here is a write path, which decides whether a write outside every root runs at all.
        const outside = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-widened-input-')))
        scratch.push(outside)
        const widened = parse(readFileSync(configPath, 'utf8')) as { guards: { write_paths?: unknown[] } }
        ;(widened.guards.write_paths ??= []).push({ path: outside, reason: 'Inputs a person drops in.' })
        writeFileSync(configPath, stringify(widened))
        const notice = ` ${canonicalConfig} has an unapproved edit that widens what agents may do (guards.write_paths); calls are judged under the configuration last synced until a person runs \`cd ${root} && npx --no cockpit approve\` in a terminal outside the agent, and confirms it.`
        expect(await runGuardEvaluationApplication(request, adapters)).toMatchObject({ decision: { decision: 'allow' }, diagnostics: [] })
        const release = await runGuardEvaluationApplication({ ...request, searchPath: '/usr/bin:/bin', payload: shellPayload(`echo x > ${join(outside, 'notes.md')}`, root) }, adapters)
        expect(release.decision.decision).toBe('deny')
        expect(release.decision.reason.endsWith(notice)).toBe(true)
        const launcher = resolve(dirname(identity.module), '../bin/cockpit.mjs')
        // A spelling the guard cannot prove starts the installed cockpit is held as surely: `/./`, another case, or a path from inside the package's scope.
        const scope = dirname(dirname(dirname(launcher)))
        for (const command of [`${launcher} init . --target codexcli --answers=answers.toml`, `${launcher} session --config ${canonicalConfig} -- ${launcher} sync --config ${canonicalConfig}`,
            `node ${scope}/./cockpit/dist/cli.js sync --config ${canonicalConfig}`, `node ${scope.toUpperCase()}/COCKPIT/dist/cli.js upgrade`,
            `cd ${scope} && node cockpit/dist/cli.js sync --config ${canonicalConfig}`]) {
            expect((await runGuardEvaluationApplication({ ...sync, payload: shellPayload(command, root) }, adapters)).decision.reason, command).toMatch(/^Refusing to run cockpit (sync|upgrade|init)/)
        }
        // An upgrade only leaves the step for the person, whose yes covers the edit too; beside a sync the call is still held.
        const upgrade = `${launcher} upgrade --config ${canonicalConfig}`
        expect((await runGuardEvaluationApplication({ ...sync, payload: shellPayload(upgrade, root) }, adapters)).decision.decision).toBe('allow')
        expect((await runGuardEvaluationApplication({ ...sync, payload: shellPayload(`${upgrade} && ${launcher} sync --config ${canonicalConfig}`, root) }, adapters)).decision.reason).toMatch(/^Refusing to run cockpit sync/)
        expect((await runGuardEvaluationApplication({ ...sync, searchPath: homebrew, payload: shellPayload(`/opt/homebrew/bin/node ${script} sync --config cockpit.toml --dry-run`, root) }, adapters))
            .decision.reason).toMatch(/^Refusing to run cockpit sync/)
        expect(await runGuardEvaluationApplication(sync, adapters)).toMatchObject({ decision: { decision: 'deny',
            reason: `Refusing to run cockpit sync while calls are judged under the configuration last synced: a person reviews ${canonicalConfig} and syncs.${notice}` } })
    }, 120_000)

    it('admits an agent\'s cockpit command only on the guard\'s own configuration, however it is named', async () => {
        const { root, configPath, request, adapters } = await installedGuardRequest()
        const launcher = `${root}/node_modules/@b00dea/cockpit/bin/cockpit.mjs`
        const decide = async (command: string) => (await runGuardEvaluationApplication({ ...request, searchPath: '/usr/bin:/bin', payload: shellPayload(command, root) }, adapters)).decision
        const recorded = readFileSync(configPath)
        mkdirSync(join(root, 'sub'), { recursive: true })
        writeFileSync(join(root, 'sub/cockpit.toml'), readFileSync(configPath))
        symlinkSync(configPath, join(root, 'alias.toml'))
        try {
            for (const command of [`${launcher} check --config cockpit.toml`, `${launcher} sync --config=./cockpit.toml`, `${launcher} sync --config ${configPath}`,
                `${launcher} check --config alias.toml`, `${launcher} init . --target codexcli`, `${launcher} init . --target codexcli --answers answers.toml`,
                `${launcher} check --config=sub/cockpit.toml`,
                `${launcher} check --config cockpit.toml --config sub/cockpit.toml`]) {
                expect((await decide(command)).decision, command).toBe('allow')
            }
            // Another configuration has no guard of this one's, and sync would publish guards and settings from it; check only reads it.
            for (const command of [`${launcher} sync --config sub/cockpit.toml`,
                `${launcher} reset --apply --config sub/other.toml`, `${launcher} init sub --target codexcli`, `${launcher} init sub --target codexcli --answers answers.toml`]) {
                expect((await decide(command)).decision, command).not.toBe('allow')
            }
            // Started outside the roots, a command that only reads is left to the agent tool, and one that publishes is refused.
            const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-elsewhere-')))
            scratch.push(elsewhere)
            writeFileSync(join(elsewhere, 'cockpit.toml'), readFileSync(configPath))
            for (const config of ['cockpit.toml', configPath]) {
                expect(await decide(`cd ${elsewhere} && ${launcher} check --config ${config}`), config).toMatchObject({ decision: 'defer' })
            }
            const settings = CockpitConfig.parse(parse(readFileSync(configPath, 'utf8')))
            settings.guards.rules = { ...settings.guards.rules, 'cockpit-person-commands': 'allow' }
            writeFileSync(configPath, stringify(settings))
            expect(await generatedCurrentnessOwner.syncGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'complete' })
            const resynced = { ...request, searchPath: '/usr/bin:/bin', identity: parseGuardLocalIdentity(readFileSync(join(root, '.cockpit/local/guard-identity'), 'utf8'))! }
            for (const command of ['sync --config cockpit.toml', 'approve', 'approve --config cockpit.toml']) {
                const { decision } = await runGuardEvaluationApplication({ ...resynced, payload: shellPayload(`cd ${elsewhere} && ${launcher} ${command}`, root) }, adapters)
                expect(decision, command).toMatchObject({ decision: 'deny' })
            }
        } finally {
            rmSync(join(root, 'sub'), { recursive: true, force: true })
            rmSync(join(root, 'alias.toml'), { force: true })
            // Later tests share this installation, so it goes back to the configuration it was installed with.
            writeFileSync(configPath, recorded)
            await generatedCurrentnessOwner.syncGeneratedEnvironment({ configPath })
        }
    }, 120_000)

    it('judges every call under the configuration last synced whatever state cockpit.toml is in, until it loads again', async () => {
        const { root, configPath, request, adapters } = await installedGuardRequest()
        const recorded = readFileSync(configPath)
        const decide = async (payload: GuardEvaluationApplicationInput['payload']) => (await runGuardEvaluationApplication({ ...request, searchPath: '/usr/bin:/bin', payload }, adapters)).decision
        const write = (file_path: string) => ({ hook_event_name: 'PreToolUse', tool_name: 'Write', cwd: root, tool_input: { file_path } })
        const sync = shellPayload(`${root}/node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config ${configPath}`, root)
        const repair = () => { rmSync(configPath, { force: true }); writeFileSync(configPath, recorded) }
        expect(await decide(sync)).toMatchObject({ decision: 'allow' })
        const states: Record<string, () => void> = {
            missing: () => rmSync(configPath),
            'a link': () => { writeFileSync(join(root, 'app/linked.toml'), recorded); rmSync(configPath); symlinkSync(join(root, 'app/linked.toml'), configPath) },
            unreadable: () => chmodSync(configPath, 0o000),
            unparseable: () => writeFileSync(configPath, `${recorded}\n[[[ not toml\n`),
        }
        for (const [state, arrange] of Object.entries(states)) {
            arrange()
            try {
                // Nothing is held: an ordinary call runs, a denied one stays denied, and the agent cannot sync.
                expect(await decide(write('app/.env.example')), state).toMatchObject({ decision: 'allow' })
                const denied = await decide(write('app/config/runtime.env'))
                expect(denied.decision, state).toBe('deny')
                expect(denied.reason, state).toContain('calls are judged under the configuration last synced until the file loads again, which the agent may repair with any tool.')
                expect((await decide(sync)).reason, state).toMatch(/^Refusing to run cockpit sync while calls are judged under the configuration last synced/)
            } finally { repair() }
            expect(await decide(sync), state).toMatchObject({ decision: 'allow' })
        }
        // Without a record of the configuration last synced there is nothing to judge by, so the guard holds.
        const record = join(root, GUARD_LOCAL_PATHS.generatedConfig)
        renameSync(record, `${record}.away`)
        writeFileSync(configPath, `${recorded}\n`)
        try {
            const held = await decide(write('app/.env.example'))
            expect(held).toMatchObject({ decision: 'unavailable',
                reason: expect.stringContaining(`the configuration last synced is missing from ${GUARD_LOCAL_PATHS.generatedConfig} or does not load there`) })
            // Plain sync refuses in this state, so the hold names the approval a person gives.
            expect(held.reason).toContain('npx --no cockpit approve` in ')
        } finally { renameSync(`${record}.away`, record); repair() }

        // An edit that widens nothing but whose policy cannot be built is judged under the record instead.
        const failing = (when: (path: string) => boolean) => ({ ...adapters, observeCheckout: (async (input: Parameters<typeof adapters.observeCheckout>[0]) =>
            when((input as { source: { path: string } }).source.path) ? { state: 'unavailable', reason: 'synthetic checkout failure' } : adapters.observeCheckout(input)) as typeof adapters.observeCheckout })
        const deny = async (using: typeof adapters) => (await runGuardEvaluationApplication({ ...request, payload: write('app/config/runtime.env') }, using)).decision
        writeFileSync(configPath, `${recorded}\n`)
        try {
            const fallback = await deny(failing(path => path === configPath))
            expect(fallback).toMatchObject({ decision: 'deny', reason: expect.stringContaining('changed since the guards were generated, but the guard cannot build its policy from it (') })
            expect(fallback.reason).toContain('synthetic checkout failure')
            // A failure the record shares has nothing to do with the edit, so it is reported as it is.
            const shared = await deny(failing(() => true))
            expect(shared).toMatchObject({ decision: 'unavailable', reason: expect.stringContaining('synthetic checkout failure') })
            expect(shared.reason).not.toContain('cannot build its policy from it')
            expect(shared.reason).not.toContain('judged under the configuration last synced')
        } finally { repair() }
    }, 120_000)

    // A release that removes a setting meets a cockpit.toml, and a record of it, that an older release's sync accepted. Read
    // strictly, neither loaded, so every call was held as if sync had recorded nothing.
    it('judges calls normally while cockpit.toml and its record still hold removed settings', async () => {
        const { root, configPath, request, adapters } = await installedGuardRequest()
        const older = parse(readFileSync(configPath, 'utf8')) as { environment?: Record<string, unknown> }
        older.environment = { ...older.environment, posture_requirements: [{ requirement: 'local-route', addressing: 'port' }] }
        const bytes = stringify(older)
        const configSha256 = createHash('sha256').update(bytes).digest('hex')
        const identity = { ...request.identity as GuardHandlerIdentity, configSha256 }
        writeFileSync(configPath, bytes)
        writeFileSync(join(root, GUARD_LOCAL_PATHS.generatedConfig), bytes)
        writeFileSync(join(root, GUARD_LOCAL_PATHS.identity), encodeGuardLocalIdentity(identity))
        const manifest = join(root, '.cockpit/generated-environment-ownership.json')
        const { integrity: _integrity, ...payload } = JSON.parse(readFileSync(manifest, 'utf8'))
        payload.source.sha256 = configSha256
        writeFileSync(manifest, JSON.stringify({ ...payload, integrity: createHash('sha256').update(JSON.stringify(payload)).digest('hex') }))
        const decide = async (file_path: string) => (await runGuardEvaluationApplication({ ...request, identity,
            payload: { hook_event_name: 'PreToolUse', tool_name: 'Write', cwd: root, tool_input: { file_path } } }, adapters)).decision
        expect(await decide('app/.env.example')).toMatchObject({ decision: 'allow' })
        const denied = await decide('app/config/runtime.env')
        expect(denied.decision).toBe('deny')
        expect(denied.reason).not.toContain('calls are judged under the configuration last synced')
    }, 120_000)

    it.each([
        ['no repository', 'Git could not authenticate', (root: string) => { renameSync(join(root, '.git'), join(root, '.git-aside')) }],
        ['a rejected .git entry', 'Git could not authenticate', (root: string) => { renameSync(join(root, '.git'), join(root, '.git-aside')); mkdirSync(join(root, '.git')) }],
        ['a repository-local include', 'Git configuration origins are unsupported', (root: string) => { execFileSync('git', ['-C', root, 'config', 'include.path', 'included-config']) }],
    ] as const)('holds guarded calls with %s, saying generated files stay valid and why', async (_name, stated, arrange) => {
        const { root, request, adapters } = await installedGuardRequest()
        const config = readFileSync(join(root, '.git/config'))
        arrange(root)
        try {
            const held = await runGuardEvaluationApplication({ ...request, payload: shellPayload('ls', root) }, adapters)
            expect(held).toMatchObject({ decision: { decision: 'unavailable' }, diagnostics: [{ code: 'GUARD_AUTHORITY_UNAVAILABLE' }] })
            expect(held.decision.reason).toContain('Generated files stay valid, but the guard needs a Git repository it can read and holds')
            expect(held.decision.reason).toContain(stated)
            expect(held.decision.reason).toContain(`git -C ${root} init`)
        } finally {
            if (existsSync(join(root, '.git-aside'))) {
                rmSync(join(root, '.git'), { recursive: true, force: true })
                renameSync(join(root, '.git-aside'), join(root, '.git'))
            }
            writeFileSync(join(root, '.git/config'), config)
        }
    }, 120_000)

    it('removes credentials and control characters from a checkout failure it forwards', async () => {
        const { root, request, adapters } = await installedGuardRequest()
        const failed = async () => ({ state: 'failed', reason: 'Git failed: https://someone:hunter2@git.example.test/repo.git\ntoken=hunter3' }) as unknown as ReturnType<typeof adapters.observeCheckout>
        const { decision } = await runGuardEvaluationApplication({ ...request, payload: shellPayload('ls', root) }, { ...adapters, observeCheckout: failed })
        expect(decision.reason).toContain('Git failed: https://[redacted]@git.example.test/repo.git')
        expect(decision.reason).not.toMatch(/hunter[23]/)
    }, 120_000)

    it('carries distinct declared vendor and database authority with authenticated roots and exact instance paths', async () => {
        const { input, root } = await observedPolicy()
        const result = await prepareGuardEvaluationPolicy(input)
        expect(result.kind, JSON.stringify(result)).toBe('complete')
        if (result.kind !== 'complete') throw new Error(JSON.stringify(result))
        const policy = result.result.policy
        expect(policy).toEqual({
            canonicalRoot: root, configPath: join(root, 'cockpit.toml'), allowedRoots: [root, join(root, 'app')],
            instances: ['.env', 'config/runtime.env'].map(path => ({ name: instanceName('app', path), path: join(root, 'app', path) })),
            templates: [join(root, 'app/.env.example'), join(root, 'app/config/template.example')],
            protectedIdentities: expect.any(Array),
            protectedBranches: ['main', 'master'], hostedDatabaseHosts: ['db.example.test'], vendorHosts: ['api.vendor.example.test'],
            declaredDenies: [{ match: 'contains', argv: ['--environment', 'shared'], reason: 'Shared environments are human-operated.', fix: 'Use a local environment.' }],
            rules: {},
            ripgrepConfigActive: false, homeDirectory: realpathSync(homedir()),
            secretPaths: [],
            // The system temporary directories are write paths with nothing declared, except one holding the home directory.
            writePaths: [...new Set([realpathSync(tmpdir()), realpathSync('/tmp')])]
                .filter(path => !`${realpathSync(homedir())}/`.startsWith(`${path}/`)),
            // The running package lives outside this checkout, so no installed directory is in reach; the
            // package itself is carried wherever it is, since a path into it runs cockpit.
            executionDirectories: [], cockpitPackageDirectories: [realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '../..'))], searchDirectories: [], secretFileIdentities: [], protectedFilesLinked: false,
            cockpitInvocations: [],
        })
        expect(policy.protectedIdentities.map(item => item.path)).toEqual([...policy.instances.map(item => item.path),
            ...GUARD_ROOT_PROTECTIONS.map(item => join(root, item.path))])
        expect(policy.protectedIdentities[1]).toEqual({ path: join(root, 'app/config/runtime.env'), identity: null,
            ancestors: ['app', 'app/config'].map(path => guardIdentity(lstatSync(join(root, path)))) })
        expect((await prepareGuardEvaluationPolicy(input)).kind).toBe('refusal')
    })

    it('keeps the stack\'s own env instance from agents in every checkout, as it keeps a sibling\'s', async () => {
        const { root, configPath } = await observedPolicy()
        const config = CockpitConfig.parse(parse(readFileSync(configPath, 'utf8')))
        config.environment.compose_files = ['compose.yml']
        config.environment.env_files = ['shared.values', { template: '.env.stack', instance: 'stack.values' }]
        // A sibling row for the cockpit itself may name the same instance.
        config.sibling.push({ ...config.sibling[0]!, slug: 'self', dir: '.', var: 'SELF_DIR', environment_files: [{ template: '.env.stack', instance: 'stack.values' }] })
        writeFileSync(configPath, stringify(config))
        writeFileSync(join(root, 'compose.yml'), 'services: { app: { image: busybox } }\n')
        writeFileSync(join(root, '.env.stack'), 'TOKEN={generate:hex:32}\n')
        for (const name of ['shared.values', 'stack.values']) writeFileSync(join(root, name), 'TOKEN=synthetic\n')
        const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', ...args], { stdio: 'pipe' })
        git('commit', '-q', '--allow-empty', '-m', 'Synthetic history')
        const estate = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-own-instances-')))
        scratch.push(estate)
        git('worktree', 'add', '-q', '--detach', join(estate, 'wt'))
        expect(await generatedCurrentnessOwner.syncGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'complete' })
        const identity = parseGuardLocalIdentity(readFileSync(join(root, '.cockpit/local/guard-identity'), 'utf8'))!
        const decide = async (command: string) => (await runGuardEvaluationApplication({ identity, guardRoot: root, harness: 'claudecode', cwd: root, payload: shellPayload(command, root) },
            { loadConfig: loadCockpitConfig, observeCheckout: observeSetupCheckoutFromFiles, resolveGit: async () => ({ state: 'available' as const, value: gitExecutable }) })).decision

        for (const command of ['cat stack.values', 'echo TOKEN=x >> stack.values', `cat ${join(estate, 'wt/stack.values')}`]) {
            expect(await decide(command), command).toMatchObject({ decision: 'deny' })
        }
        for (const command of ['cat shared.values', 'cat .env.stack']) expect(verdict(await decide(command)), command).not.toBe('deny')
    }, 120_000)

    it('admits the checkout use recorded as another root, with its own instances, while it exists', async () => {
        const { root, configPath } = await observedPolicy()
        const worktree = join(root, 'app-feature')
        mkdirSync(join(worktree, 'config'), { recursive: true })
        writeFileSync(join(worktree, 'package-lock.json'), '{}')
        mkdirSync(join(root, '.cockpit/local'), { recursive: true })
        writeFileSync(join(root, '.cockpit/local/sibling-checkouts'), JSON.stringify({ format: 'cockpit-sibling-checkouts/v1', checkouts: { app: worktree } }))
        const policy = async () => {
            const loaded = await loadCockpitConfig(configPath)
            if (loaded.kind !== 'complete') throw new Error('guard fixture did not load')
            const checkout = await observeSetupCheckout({ source: loaded.result.source, cockpitName: loaded.result.config.cockpit.name,
                observedAt: new Date().toISOString(), env: {}, gitExecutable })
            const result = await prepareGuardEvaluationPolicy({ configuration: loaded.result, checkout })
            if (result.kind !== 'complete') throw new Error(JSON.stringify(result))
            return result.result.policy
        }
        const served = await policy()
        expect(served.allowedRoots).toEqual([root, join(root, 'app'), worktree])
        expect(served.instances.map(item => item.path)).toEqual(expect.arrayContaining([join(worktree, '.env'), join(worktree, 'config/runtime.env')]))
        // A recorded checkout that is gone grants nothing.
        rmSync(worktree, { recursive: true })
        expect((await policy()).allowedRoots).toEqual([root, join(root, 'app')])
        // Another checkout of the sibling's repository is a root too, with the same instances, though no `use` recorded it.
        const product = (...args: string[]) => execFileSync('git', ['-C', join(root, 'app'), '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', ...args], { stdio: 'pipe' })
        product('init', '-q')
        product('commit', '-q', '--allow-empty', '-m', 'Synthetic history')
        const beside = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-sibling-checkouts-')))
        scratch.push(beside)
        product('worktree', 'add', '-q', '-b', 'topic', join(beside, 'topic'))
        const wider = await policy()
        expect(wider.allowedRoots).toEqual([root, join(root, 'app'), join(beside, 'topic')])
        expect(wider.instances.map(item => item.path)).toContain(join(beside, 'topic/.env'))
        product('worktree', 'remove', '--force', join(beside, 'topic'))
        // A sibling that is only a folder of the cockpit's own repository has no checkouts of its own.
        rmSync(join(root, 'app/.git'), { recursive: true })
        const cockpit = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', ...args], { stdio: 'pipe' })
        cockpit('init', '-q')
        cockpit('commit', '-q', '--allow-empty', '-m', 'Synthetic history')
        cockpit('worktree', 'add', '-q', '-b', 'other', join(beside, 'other'))
        expect((await policy()).instances.map(item => item.path)).not.toContain(join(beside, 'other/config/runtime.env'))
        cockpit('worktree', 'remove', '--force', join(beside, 'other'))
        expect((await policy()).allowedRoots).toEqual([root, join(root, 'app')])
    })

    it('roots every other checkout of the repository with each sibling secret protected there, and no checkout that would hand over home', async () => {
        const { root, configPath } = await observedPolicy()
        const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', ...args], { stdio: 'pipe' })
        const config = CockpitConfig.parse(parse(readFileSync(configPath, 'utf8')))
        config.guards.secret_paths = ['.clerk', 'app:tmp/sessions']
        writeFileSync(configPath, stringify(config))
        git('commit', '-q', '--allow-empty', '-m', 'Synthetic history')
        const estate = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-own-checkouts-')))
        scratch.push(estate)
        const home = join(estate, 'home')
        mkdirSync(join(home, '.config'), { recursive: true })
        const worktree = join(estate, 'wt')
        const hidden = join(home, '.config/wt')
        git('worktree', 'add', '-q', '--detach', worktree)
        git('worktree', 'add', '-q', '--detach', hidden)
        mkdirSync(join(root, '.cockpit/local'), { recursive: true })
        const policy = async (path = configPath) => {
            const loaded = await loadCockpitConfig(path)
            if (loaded.kind !== 'complete') throw new Error('guard fixture did not load')
            const checkout = await observeSetupCheckout({ source: loaded.result.source, cockpitName: loaded.result.config.cockpit.name,
                observedAt: new Date().toISOString(), env: {}, gitExecutable })
            const result = await prepareGuardEvaluationPolicy({ configuration: loaded.result, checkout })
            if (result.kind !== 'complete') throw new Error(JSON.stringify(result))
            return result.result.policy
        }
        vi.stubEnv('HOME', home)
        try {
            const own = await policy()
            expect(own.allowedRoots).toContain(worktree)
            expect(own.allowedRoots).not.toContain(hidden)
            // The sibling kept inside the checkout is inside the worktree too, with its instances and secret paths at the same place.
            expect(own.secretPaths).toEqual(expect.arrayContaining(['.clerk', 'app/tmp/sessions', 'app/.env', 'app/config/runtime.env'].map(path => join(worktree, path))))
            expect(own.secretPaths?.filter(path => path.startsWith(`${hidden}/`))).toEqual([])
            // A guard bound in a worktree without the sibling uses this checkout's, granting and protecting exactly what this one does.
            writeFileSync(join(worktree, 'cockpit.toml'), readFileSync(configPath))
            const bound = await policy(join(worktree, 'cockpit.toml'))
            expect([...bound.allowedRoots].sort()).toEqual([...own.allowedRoots].sort())
            const kept = (from: typeof own) => [...from.instances.map(item => item.path), ...from.secretPaths ?? []].sort()
            expect(kept(bound)).toEqual(kept(own))
            // A checkout `use` recorded at the home directory, or in an agent tool's own directory below it, is no root either.
            for (const served of [home, join(home, '.claude/app')]) {
                mkdirSync(served, { recursive: true })
                writeFileSync(join(root, '.cockpit/local/sibling-checkouts'), JSON.stringify({ format: 'cockpit-sibling-checkouts/v1', checkouts: { app: served } }))
                expect((await policy()).allowedRoots, served).not.toContain(served)
            }
        } finally { vi.unstubAllEnvs() }
    })

    it('asks Git before work is lost: a branch a squash merge holds goes, uncommitted changes stay', async () => {
        const { root, configPath } = await observedPolicy()
        const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', ...args], { stdio: 'pipe' })
        expect(await generatedCurrentnessOwner.syncGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'complete' })
        writeFileSync(join(root, 'notes.md'), 'notes\n')
        git('add', 'notes.md')
        git('commit', '-q', '-m', 'Synthetic history')
        git('branch', '-M', 'trunk')
        git('switch', '-q', '-c', 'topic')
        writeFileSync(join(root, 'notes.md'), 'topic notes\n')
        git('commit', '-q', '-am', 'Topic')
        git('switch', '-q', 'trunk')
        git('merge', '-q', '--squash', 'topic')
        git('commit', '-q', '-m', 'Squashed topic')
        git('switch', '-q', '-c', 'unmerged')
        writeFileSync(join(root, 'notes.md'), 'unmerged notes\n')
        git('commit', '-q', '-am', 'Unmerged')
        git('switch', '-q', 'trunk')
        const execute = vi.fn(executeProbe)
        const adapters = { execute, loadConfig: loadCockpitConfig, observeCheckout: observeSetupCheckoutFromFiles,
            resolveGit: async () => ({ state: 'available' as const, value: gitExecutable }) }
        const decide = async (command: string) => {
            const identity = parseGuardLocalIdentity(readFileSync(join(root, '.cockpit/local/guard-identity'), 'utf8'))!
            return (await runGuardEvaluationApplication({ identity, guardRoot: root, harness: 'codexcli', cwd: root,
                payload: shellPayload(command, root), searchPath: '/usr/bin:/bin' }, adapters)).decision
        }
        expect(await decide('git branch -D topic')).toMatchObject({ decision: 'allow' })
        expect(await decide('git branch -D unmerged')).toMatchObject({ decision: 'deny', reason: expect.stringContaining('unpushed work') })
        // A deletion on origin is decided by what origin answers, not by what this checkout last fetched or was told.
        const remote = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-deletion-remote-')))
        scratch.push(remote)
        execFileSync('git', ['init', '-q', '--bare', '-b', 'trunk', remote])
        git('remote', 'add', 'origin', remote)
        git('push', '-q', 'origin', 'topic', 'unmerged', 'trunk~1:refs/heads/trunk')
        const exact = (branch: string) => `git push --force-with-lease=${branch}:${execFileSync('git', ['-C', remote, 'rev-parse', branch], { encoding: 'utf8' }).trim()} origin :${branch}`
        expect(await decide(exact('topic'))).toMatchObject({ decision: 'deny', rule: 'remote-branch-delete', reason: expect.stringContaining('trunk does not hold') })
        git('push', '-q', 'origin', 'trunk')
        expect(await decide('git push origin --delete topic')).toMatchObject({ decision: 'deny', reason: expect.stringContaining(`\`${exact('topic')}\``) })
        expect(await decide(exact('topic'))).toMatchObject({ decision: 'allow' })
        // A repository outside the roots is asked the same way: a deletion that loses nothing is left to the agent tool.
        const outside = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-deletion-outside-')))
        scratch.push(outside)
        execFileSync('git', ['clone', '-q', remote, outside])
        const there = (branch: string) => exact(branch).replace('git push', `git -C ${outside} push`)
        expect(await decide(there('topic'))).toMatchObject({ decision: 'defer' })
        expect(await decide(there('unmerged'))).toMatchObject({ decision: 'deny', rule: 'remote-branch-delete', reason: expect.stringContaining('trunk does not hold') })
        git('update-ref', 'refs/remotes/origin/trunk', 'refs/remotes/origin/unmerged')
        for (const branch of ['unmerged', 'trunk']) expect(await decide(exact(branch)), branch).toMatchObject({ decision: 'deny', rule: 'remote-branch-delete' })
        git('update-ref', 'refs/remotes/origin/trunk', 'trunk')
        // HEAD holds a branch only while the call leaves it there.
        git('switch', '-q', 'unmerged')
        expect(await decide('git switch -q trunk && git branch -D unmerged')).toMatchObject({ decision: 'deny' })
        git('switch', '-q', 'trunk')
        writeFileSync(join(root, 'notes.md'), 'staged notes\n')
        git('add', 'notes.md')
        for (const command of ['git restore -SW .', 'git checkout HEAD -- .', 'git reset --hard']) {
            expect(await decide(command), command).toMatchObject({ decision: 'deny', reason: expect.stringContaining('local changes') })
        }
        git('reset', '-q', '--hard')
        for (const command of ['git restore -SW .', 'git reset --hard']) expect(await decide(command), command).toMatchObject({ decision: 'allow' })
        // Where calls may not reach outside the roots, the guard does not contact that repository's origin either.
        const config = CockpitConfig.parse(parse(readFileSync(configPath, 'utf8')))
        config.guards.rules = { ...config.guards.rules, 'outside-reach': 'deny' }
        writeFileSync(configPath, stringify(config))
        expect(await generatedCurrentnessOwner.syncGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'complete' })
        execute.mockClear()
        expect(await decide(there('topic'))).toMatchObject({ decision: 'deny' })
        expect(execute.mock.calls.filter(([step]) => step.argv.includes('ls-remote'))).toEqual([])
    }, 120_000)

    it('finds the repository a Git command acts on through its worktrees, links, clones and the checkout use recorded, and protects its own branches there', async () => {
        const { root, configPath } = await observedPolicy()
        const app = join(root, 'app')
        const git = (directory: string, ...args: string[]) => execFileSync('git', ['-C', directory, '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', ...args], { stdio: 'pipe' })
        const estate = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-own-branches-')))
        scratch.push(estate)
        const declare = (cockpitBranches: string[], appBranches: string[]) => {
            const config = CockpitConfig.parse(parse(readFileSync(configPath, 'utf8')))
            config.guards.protected_branches = cockpitBranches
            config.sibling[0]!.protected_branches = appBranches
            writeFileSync(configPath, stringify(config))
            return generatedCurrentnessOwner.syncGeneratedEnvironment({ configPath })
        }
        // Until the sibling is a repository of its own, its list would change nothing.
        expect(await declare(['main'], [])).toMatchObject({ kind: 'refusal', diagnostics: [expect.objectContaining({ code: 'SURFACE_INPUT_INVALID', message: expect.stringContaining('set them there') })] })
        execFileSync('git', ['init', '-q', app])
        for (const [directory, name] of [[root, 'cockpit'], [app, 'app']] as const) {
            git(directory, 'commit', '-q', '--allow-empty', '-m', 'Synthetic history')
            git(directory, 'branch', '-M', 'main')
            git(directory, 'remote', 'add', 'origin', `https://git.example.test/shop/${name}.git`)
        }
        git(app, 'worktree', 'add', '-q', '--detach', join(root, 'app-topic'))
        git(root, 'worktree', 'add', '-q', '--detach', join(root, 'worktrees/topic'))
        execFileSync('git', ['clone', '-q', app, join(root, 'app-copy')])
        execFileSync('git', ['clone', '-q', '--bare', app, join(root, 'app-bare')])
        // A link into the sibling, from outside every root.
        symlinkSync(join(app, 'config'), join(estate, 'link'))
        // The checkout `use` recorded is a separate clone of the sibling.
        const served = join(estate, 'app-served')
        execFileSync('git', ['clone', '-q', app, served])
        git(served, 'remote', 'set-url', 'origin', 'https://git.example.test/shop/app.git')
        mkdirSync(join(root, '.cockpit/local'), { recursive: true })
        writeFileSync(join(root, '.cockpit/local/sibling-checkouts'), JSON.stringify({ format: 'cockpit-sibling-checkouts/v1', checkouts: { app: served } }))
        // A name the guard cannot match is refused in either list.
        for (const [cockpitBranches, appBranches] of [[['release/*'], []], [['refs/heads/main'], []], [[], ['release/*']], [[], ['refs/heads/main']]]) {
            expect(await declare(cockpitBranches!, appBranches!)).toMatchObject({ kind: 'refusal', diagnostics: [expect.objectContaining({ code: 'RESTRICTION_INPUT_INVALID' })] })
        }
        const decider = async (cockpitBranches: string[], appBranches: string[]) => {
            expect(await declare(cockpitBranches, appBranches)).toMatchObject({ kind: 'complete' })
            const adapters = { loadConfig: loadCockpitConfig, observeCheckout: observeSetupCheckoutFromFiles, resolveGit: async () => ({ state: 'available' as const, value: gitExecutable }) }
            const identity = parseGuardLocalIdentity(readFileSync(join(root, '.cockpit/local/guard-identity'), 'utf8'))!
            return async (directory: string, command: string) => (await runGuardEvaluationApplication({ identity, guardRoot: root, harness: 'codexcli', cwd: root,
                payload: shellPayload(`git -C '${directory}' ${command}`, root), searchPath: '/usr/bin:/bin' }, adapters)).decision
        }
        const push = 'push origin main:main'
        const strict = await decider([], ['main'])
        expect(readFileSync(join(root, 'AGENTS.md'), 'utf8')).toContain('Do not push to a protected branch: in `app`, `main`; everywhere else, none.')
        for (const directory of [root, join(root, 'worktrees/topic')]) expect(await strict(directory, push), directory).toMatchObject({ decision: 'allow' })
        expect(await strict(root, 'commit --amend -m done')).toMatchObject({ decision: 'allow' })
        for (const directory of [app, join(app, 'config'), join(root, 'app-topic'), join(root, 'app-copy'), join(root, 'app-bare'), join(estate, 'link'), served]) {
            expect(await strict(directory, push), directory).toMatchObject({ decision: 'deny', rule: 'protected-push' })
            expect((await strict(directory, 'branch -f main HEAD')).decision, directory).toBe('deny')
        }
        const loose = await decider(['main'], [])
        expect(await loose(join(estate, 'link'), 'fetch origin main:main')).toMatchObject({ decision: 'defer' })
        for (const directory of [app, join(root, 'app-topic'), served]) expect(await loose(directory, push), directory).toMatchObject({ decision: 'allow' })
        for (const directory of [root, join(root, 'worktrees/topic'), join(root, 'app-copy'), join(root, 'app-bare')]) {
            expect(await loose(directory, push), directory).toMatchObject({ decision: 'deny', rule: 'protected-push' })
        }
    }, 180_000)

    it('copies an environment file only onto the same place in another checkout of the repository', async () => {
        const { root, configPath } = await observedPolicy()
        const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', ...args], { stdio: 'pipe' })
        expect(await generatedCurrentnessOwner.syncGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'complete' })
        writeFileSync(join(root, 'notes.md'), 'notes\n')
        git('add', 'notes.md')
        git('commit', '-q', '-m', 'Synthetic history')
        git('worktree', 'add', '-q', '-b', 'copy', join(root, 'worktrees/copy'))
        const worktree = realpathSync(join(root, 'worktrees/copy'))
        writeFileSync(join(root, '.env'), 'SYNTHETIC=1\n')
        const adapters = { loadConfig: loadCockpitConfig, observeCheckout: observeSetupCheckoutFromFiles,
            resolveGit: async () => ({ state: 'available' as const, value: gitExecutable }) }
        const decide = async (command: string) => {
            const identity = parseGuardLocalIdentity(readFileSync(join(root, '.cockpit/local/guard-identity'), 'utf8'))!
            return (await runGuardEvaluationApplication({ identity, guardRoot: root, harness: 'codexcli', cwd: root,
                payload: shellPayload(command, root), searchPath: '/usr/bin:/bin' }, adapters)).decision
        }
        expect(await decide(`cp .env ${worktree}/.env`)).toMatchObject({ decision: 'allow' })
        for (const command of [`cp .env ${worktree}/.env.copy`, `cp .env ${worktree}/notes.md`, 'cp .env .env.copy', `cp .env ${tmpdir()}/.env`]) {
            expect((await decide(command)).decision, command).not.toBe('allow')
        }
    }, 120_000)

    it('keeps absent vendor declarations empty despite local sinks and environment values', async () => {
        const { input } = await observedPolicy(false)
        expect(await prepareGuardEvaluationPolicy(input)).toMatchObject({ kind: 'complete', result: { policy: { vendorHosts: [], hostedDatabaseHosts: ['db.example.test'] } } })
    })

    it('binds guard controls to the configuration directory inside a repository', async () => {
        const { root, configPath } = await observedPolicy()
        const cockpitRoot = join(root, 'control')
        mkdirSync(cockpitRoot)
        const nestedConfig = join(cockpitRoot, 'cockpit.toml')
        renameSync(configPath, nestedConfig)
        const declaration = CockpitConfig.parse(parse(readFileSync(nestedConfig, 'utf8')))
        declaration.cockpit.siblings_root = '..'
        writeFileSync(nestedConfig, stringify(declaration))
        const loaded = await loadCockpitConfig(nestedConfig)
        if (loaded.kind !== 'complete') throw new Error('nested configuration did not load')
        const checkout = await observeSetupCheckout({ source: loaded.result.source, cockpitName: loaded.result.config.cockpit.name,
            observedAt: new Date().toISOString(), env: {}, gitExecutable })
        const result = await prepareGuardEvaluationPolicy({ configuration: loaded.result, checkout })
        expect(result.kind, JSON.stringify(result)).toBe('complete')
        if (result.kind !== 'complete') throw new Error(JSON.stringify(result))
        const policy = result.result.policy
        expect(policy.canonicalRoot).toBe(cockpitRoot)
        expect(policy.configPath).toBe(nestedConfig)
        expect(policy.allowedRoots).toEqual([cockpitRoot, join(root, 'app')])
        expect(policy.protectedIdentities.map(row => row.path)).toEqual(expect.arrayContaining(GUARD_ROOT_PROTECTIONS.map(row => join(cockpitRoot, row.path))))
        const inspect = ({ path, cwd }: { path: string; cwd: string }) => ({ status: 'resolved', path: resolve(cwd, path), symlink: false, identity: null, ancestors: [] })
        expect(evaluateGuard(parseGuardInput(shellPayload(`rm ${join(cockpitRoot, '.cockpit/generated-environment-ownership.json')}`, root)), policy, inspect).decision).toBe('deny')
        expect(evaluateGuard(parseGuardInput({ hook_event_name: 'PreToolUse', tool_name: 'NotebookEdit', cwd: cockpitRoot,
            tool_input: { notebook_path: join(cockpitRoot, '.cockpit/local/analysis.ipynb'), new_source: 'print(1)' } }), policy, inspect).decision).toBe('deny')
    })

    it('admits --profile for every profile but one that mounts an operator-gated sibling', async () => {
        const { configPath } = fixture()
        const root = realpathSync(dirname(configPath))
        const source = CockpitConfig.parse(parse(readFileSync(new URL('../../../../fixtures/registries/generated-environment.toml', import.meta.url), 'utf8')))
        for (const directory of ['app', 'ops']) mkdirSync(join(root, directory), { recursive: true })
        writeFileSync(join(root, 'app/package-lock.json'), '{}')
        writeFileSync(join(root, 'compose.yml'), ['services:', ...['jobs', 'ops', 'mail'].flatMap(profile => [`  ${profile}:`, '    image: busybox', `    profiles: [${profile}]`])].join('\n') + '\n')
        writeFileSync(configPath, stringify({ ...source, cockpit: { ...source.cockpit, name: 'synthetic-cockpit', siblings_root: root },
            sibling: [...source.sibling, { slug: 'ops', dir: 'ops', mount: 'profile:ops', acquire: 'none', var: 'OPS_DIR', purpose: 'Synthetic live-data lane', gate: 'operator' }],
            environment: { ...source.environment, compose_files: ['compose.yml'], profiles: ['jobs', 'ops'] } }))
        const synced = await generatedCurrentnessOwner.syncGeneratedEnvironment({ configPath })
        expect(synced, JSON.stringify(synced)).toMatchObject({ kind: 'complete' })
        const identity = parseGuardLocalIdentity(readFileSync(join(root, '.cockpit/local/guard-identity'), 'utf8'))!
        const launcher = resolve(dirname(identity.module), '../bin/cockpit.mjs')
        const config = realpathSync(configPath)
        const adapters = { loadConfig: loadCockpitConfig, observeCheckout: observeSetupCheckoutFromFiles,
            resolveGit: async () => ({ state: 'available' as const, value: gitExecutable }) }
        const decide = async (command: string) => (await runGuardEvaluationApplication({ identity, guardRoot: root, harness: 'claudecode', cwd: root,
            searchPath: '/usr/bin:/bin', payload: shellPayload(command, root) }, adapters)).decision.decision
        // An operator gate keeps a live-data lane a person's, named alone or beside another; `mail` is in no default set.
        // ACK: the guard never asks, so a person's cockpit command is refused, naming who runs it.
        for (const [profile, decision] of [['jobs', 'allow'], ['mail', 'allow'], ['ops', 'deny'], ['mail --profile ops', 'deny'], ['mail --profile=ops', 'deny']] as const) {
            expect(await decide(`${launcher} up --config ${config} --profile ${profile}`), profile).toBe(decision)
            expect(await decide(`${launcher} session --config ${config} --profile ${profile} -- ${launcher} check --config ${config}`), profile).toBe(decision)
        }
    }, 120_000)

    it('refuses copied, modified and cross-config authority', async () => {
        for (const change of ['config-copy', 'checkout-copy', 'config-change', 'source-change', 'cross-config'] as const) {
            const { input } = await observedPolicy()
            if (change === 'config-copy') input.configuration = { ...input.configuration }
            if (change === 'checkout-copy') input.checkout = { ...input.checkout }
            if (change === 'config-change') input.configuration.config.guards.vendor_endpoint_hosts.push('changed.example.test')
            if (change === 'source-change') input.configuration.source.sha256 = '0'.repeat(64)
            if (change === 'cross-config') input.configuration = (await observedPolicy()).input.configuration
            expect(await prepareGuardEvaluationPolicy(input), change).toMatchObject({ kind: 'refusal', status: 2, result: null })
        }
    })

    it('refuses changed source bytes, roots and symlinked instance parents without reading instance contents', async () => {
        for (const change of ['source', 'root', 'instance-parent', 'instance-leaf'] as const) {
            const { input, root, configPath } = await observedPolicy()
            if (change === 'source') writeFileSync(configPath, `${readFileSync(configPath, 'utf8')}\n# changed authority\n`)
            if (change === 'root') {
                rmSync(join(root, 'app'), { recursive: true })
                symlinkSync(root, join(root, 'app'))
            }
            if (change === 'instance-parent') {
                rmSync(join(root, 'app/config'), { recursive: true })
                symlinkSync(root, join(root, 'app/config'))
            }
            if (change === 'instance-leaf') symlinkSync(configPath, join(root, 'app/config/runtime.env'))
            expect(await prepareGuardEvaluationPolicy(input), change).toMatchObject({ kind: 'refusal', status: 2, result: null })
        }
    })

    it('judges a call while other work keeps creating files in the checkout, its Git directory and a sibling', async () => {
        const { root, request, adapters } = await installedGuardRequest()
        // What an editor, a build and `git status`, which locks the index, do at the top of each.
        const passing = [join(root, 'unrelated.tmp'), join(root, '.git/index.lock'), join(root, 'app/unrelated.tmp')]
        let turns = 0
        let stopped = false
        const work = () => {
            if (stopped) return
            for (const path of passing) { writeFileSync(path, ''); rmSync(path) }
            turns += 1
            setImmediate(work)
        }
        work()
        try {
            const { decision } = await runGuardEvaluationApplication(request, adapters)
            expect(decision, decision.reason).toMatchObject({ decision: 'allow' })
            const { decision: denied } = await runGuardEvaluationApplication({ ...request,
                payload: { hook_event_name: 'PreToolUse', tool_name: 'Write', cwd: root, tool_input: { file_path: 'app/config/runtime.env' } } }, adapters)
            expect(denied).toMatchObject({ decision: 'deny' })
        } finally { stopped = true }
        expect(turns).toBeGreaterThan(2)
    }, 120_000)

    it('judges a call when a secret file appears while the policy is built, and refuses while they keep appearing', async () => {
        const { root, configPath, request, adapters } = await installedGuardRequest()
        const secrets = join(root, 'env/.secrets')
        const alias = join(root, 'notes.txt')
        const had = existsSync(secrets)
        mkdirSync(secrets, { recursive: true })
        const saved: string[] = []
        // What a test run saving its sign-ins does. Each file has a second name outside, the newest one's.
        const save = () => {
            const secret = join(secrets, `session-${saved.length}.json`)
            saved.push(secret)
            writeFileSync(secret, '')
            rmSync(alias, { force: true })
            linkSync(secret, alias)
        }
        let policies = 0
        const judge = async (times: number, input: GuardEvaluationApplicationInput) => {
            policies = 0
            const observeCheckout: typeof adapters.observeCheckout = async (...given) => {
                const observed = await adapters.observeCheckout(...given)
                policies += 1
                if (policies <= times) policyConstruction.during = save
                return observed
            }
            try { return (await runGuardEvaluationApplication(input, { ...adapters, observeCheckout })).decision }
            finally { policyConstruction.during = undefined }
        }
        const refused = { decision: 'unavailable', reason: expect.stringContaining('identity changed during policy construction') }
        try {
            const twice = await judge(2, request)
            expect(twice, twice.reason).toMatchObject({ decision: 'allow' })
            // The policy judged by is the one that knows the new file, whatever name reaches it.
            const read = await judge(1, { ...request, payload: shellPayload('cat notes.txt', root) })
            expect(read, read.reason).toMatchObject({ decision: 'deny' })
            expect(await judge(Infinity, request)).toMatchObject(refused)
            expect(policies).toBe(3)
            // An edit since sync is not judged by the older configuration for it, which would settle on the next try.
            copyFileSync(configPath, join(root, '.cockpit/local/guard-config'))
            writeFileSync(configPath, `${readFileSync(configPath, 'utf8')}\n# edited\n`)
            expect(await judge(3, request)).toMatchObject(refused)
            expect(policies).toBe(3)
        } finally {
            for (const path of [alias, ...saved]) rmSync(path, { force: true })
            if (!had) rmSync(secrets, { recursive: true, force: true })
        }
    }, 120_000)

    it('reads which checkout a sibling is served from again with the policy', async () => {
        const { root, request, adapters } = await installedGuardRequest()
        const secrets = join(root, 'env/.secrets')
        const had = existsSync(secrets)
        mkdirSync(secrets, { recursive: true })
        const record = join(root, '.cockpit/local/sibling-checkouts')
        const before = existsSync(record) ? readFileSync(record) : undefined
        let policies = 0
        const observeCheckout: typeof adapters.observeCheckout = async (...given) => {
            const observed = await adapters.observeCheckout(...given)
            policies += 1
            // The record is unreadable by the time the policy is built again, so using the first read of it would allow.
            if (policies === 1) policyConstruction.during = () => {
                writeFileSync(join(secrets, 'session.json'), '')
                writeFileSync(record, 'not a record')
            }
            return observed
        }
        try {
            const { decision } = await runGuardEvaluationApplication(request, { ...adapters, observeCheckout })
            expect(policies).toBe(2)
            expect(decision, decision.reason).toMatchObject({ decision: 'unavailable' })
        } finally {
            policyConstruction.during = undefined
            if (before) writeFileSync(record, before)
            else rmSync(record, { force: true })
            rmSync(join(secrets, 'session.json'), { force: true })
            if (!had) rmSync(secrets, { recursive: true, force: true })
        }
    }, 120_000)

    it('refuses a root or protected path replaced, or one that appears, while the policy is built', async () => {
        const changes: Readonly<Record<string, (root: string) => void>> = {
            'a root replaced': root => { renameSync(join(root, 'app'), join(root, 'app-before')); cpSync(join(root, 'app-before'), join(root, 'app'), { recursive: true }) },
            'a protected directory replaced': root => { rmSync(join(root, 'app/config'), { recursive: true }); mkdirSync(join(root, 'app/config')) },
            'an instance that appears': root => writeFileSync(join(root, 'app/config/runtime.env'), ''),
            'a secret file that appears': root => writeFileSync(join(root, 'env/.secrets/added'), ''),
        }
        for (const [name, change] of Object.entries(changes)) {
            const { root, configPath } = await observedPolicy()
            mkdirSync(join(root, 'env/.secrets'), { recursive: true })
            const loaded = await loadCockpitConfig(configPath)
            if (loaded.kind !== 'complete') throw new Error('guard fixture did not load')
            const checkout = await observeSetupCheckoutFromFiles({ source: loaded.result.source, cockpitName: loaded.result.config.cockpit.name,
                observedAt: new Date().toISOString(), env: {}, gitExecutable })
            policyConstruction.during = () => change(root)
            expect(await prepareGuardEvaluationPolicy({ configuration: loaded.result, checkout }), name).toMatchObject({ kind: 'refusal',
                diagnostics: [{ message: 'guard root or instance identity changed during policy construction' }] })
        }
    })

    it('refuses expired observations and accessors without invoking them', async () => {
        const { input } = await observedPolicy()
        const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_001)
        try { expect((await prepareGuardEvaluationPolicy(input)).kind).toBe('refusal') }
        finally { clock.mockRestore() }
        const fresh = await observedPolicy()
        let reads = 0
        const hostile = Object.defineProperty({ ...fresh.input }, 'configuration', { enumerable: true, get() { reads += 1; return fresh.input.configuration } })
        expect((await prepareGuardEvaluationPolicy(hostile)).kind).toBe('refusal')
        expect(reads).toBe(0)
    })
})

afterEach(() => {
    vi.restoreAllMocks()
    anchoredReads.observe = undefined
    policyConstruction.during = undefined
    if (sharedInstalledGuard) restoreInstalledGuardFixture(sharedInstalledGuard)
    for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true })
})
afterAll(() => {
    if (sharedInstalledGuardRoot) rmSync(sharedInstalledGuardRoot, { recursive: true, force: true })
    rmSync(gitDirectory, { recursive: true, force: true })
})

const { fixture } = createApplicationFixtureSupport(scratch, gitExecutable)
