import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import type { z } from 'zod'

import { stringify } from 'smol-toml'

import { CockpitConfig } from '../schema.js'
import { sha256Hex } from '../sha256.js'
import { GUARD_SCRIPT_PATH, writeGuardRecord } from './guard-record.js'
import { encodeGuardLocalIdentity, GUARD_LOCAL_PATHS } from './local-identity.js'
import { inspectGuardConfigChange, POLICY_CHANGE_RULE_PATHS, policyChange } from './policy-change.js'

// A declaration as cockpit.toml spells it, edited freely and parsed again by each case.
type Declared = Record<string, any>

const declared: Declared = {
    cockpit: { name: 'my-app' },
    sibling: [
        { slug: 'web', dir: 'web', remote: 'https://git.example.test/web.git', mount: 'always', acquire: 'auto', var: 'WEB_DIR',
            toolchain: 'node', purpose: 'the web application', environment_files: [{ template: '.env.example', instance: '.env' }],
            derives: { mcp_sources: [{ path: '.mcp.json' }] }, protected_branches: ['main', 'develop'] },
        { slug: 'api', dir: 'api', mount: 'none', acquire: 'none', var: 'API_DIR', purpose: 'the API', gate: 'operator' },
    ],
    ports: { bases: { WEB_PORT: 3000 } },
    guards: {
        hosted_db_hosts: ['db.example.test'], vendor_endpoint_hosts: ['api.vendor.example.test'],
        deny: [{ prefix: ['make', 'deploy'], reason: 'Deploys are a person\'s.' }],
        ask: [{ prefix: ['make', 'dump'], reason: 'It copies real data.' }],
        rules: { 'outside-reach': 'deny' },
        secret_paths: ['var/sessions'],
    },
    mcp: { approved: { docs: 'a'.repeat(64) } },
    work: {},
    testing: {
        stages: [{ id: 'unit', command: ['npm', 'test'], requires_stack: false }],
        gates: [{ id: 'quick', tier: 'targeted', stages: ['unit'], changes: 'any change' }],
    },
    environment: {
        compose_files: ['compose.yml'], resettable_volumes: ['db-data'], profiles: ['jobs'], mounted_paths: ['stubs', 'proxy'],
        install_policies: [{ toolchain: 'node', lockfile: 'package-lock.json' }],
    },
    surfaces: { tools: ['claudecode', 'codexcli'], overlays: [{ name: 'team-rules', feature: 'rules', sources: [{ path: 'rules/team.md' }] }] },
    docs: { living: ['README.md'], decisions: 'docs/adr' },
    pull: { check: { argv: ['bash', 'scripts/scan-revision.sh'], timeout_seconds: 60 } },
}
const before = CockpitConfig.parse(declared)
const changed = (edit: (config: Declared) => void) => {
    const after = structuredClone(declared)
    edit(after)
    return policyChange(before, CockpitConfig.parse(after))
}
const newSibling = { slug: 'docs', dir: 'docs', remote: 'https://git.example.test/docs.git', mount: 'none', acquire: 'manual', var: 'DOCS_DIR', purpose: 'the docs' }

describe('policyChange', () => {
    it.each<[string, (config: Declared) => void, readonly string[]]>([
        ['a removed hosted database host', config => { config.guards.hosted_db_hosts = [] }, ['guards.hosted_db_hosts']],
        ['a removed vendor host', config => { config.guards.vendor_endpoint_hosts = [] }, ['guards.vendor_endpoint_hosts']],
        ['a removed protected branch', config => { config.guards.protected_branches = ['main'] }, ['guards.protected_branches']],
        // A sibling's own list replaces the cockpit's, so what it leaves out is no longer protected there.
        ['a sibling list without a branch the cockpit protects', config => { config.sibling[1].protected_branches = ['main', 'release'] }, ['sibling.api.protected_branches']],
        ['an emptied sibling list', config => { config.sibling[0].protected_branches = [] }, ['sibling.web.protected_branches']],
        ['a removed sibling list that named more than the cockpit protects', config => { delete config.sibling[0].protected_branches }, ['sibling.web.protected_branches']],
        ['a removed deny rule', config => { config.guards.deny = [] }, ['guards.deny']],
        ['a command a person is no longer asked about', config => { config.guards.ask = [] }, ['guards.ask']],
        ['a deny rule turned into a question', config => { config.guards.ask.push(config.guards.deny.pop()) }, ['guards.deny']],
        ['a guard rule moved from deny to ask', config => { config.guards.rules['work-loss'] = 'ask' }, ['guards.rules.work-loss']],
        ['a deny rule narrowed to some words', config => { config.guards.deny = config.guards.deny.map((rule: object) => ({ ...rule, contains_any: ['--force'] })) }, ['guards.deny']],
        // Unsetting a rule returns it to its default, which widens where the setting was stricter.
        ['guard rules moved toward allow', config => { config.guards.rules = { 'force-push': 'approve' } }, ['guards.rules.force-push', 'guards.rules.outside-reach']],
        ['a removed secret path', config => { config.guards.secret_paths = [] }, ['guards.secret_paths']],
        ['a new write path', config => { config.guards.write_paths = [{ path: '~/Downloads', reason: 'Inputs a person drops in.' }] }, ['guards.write_paths']],
        ['weaker grading', config => { config.work.grading = 'checks' }, ['work.grading']],
        ['no grading', config => { config.work.grading = 'off' }, ['work.grading']],
        ['a new MCP approval and a changed digest', config => { config.mcp.approved = { docs: 'b'.repeat(64), search: 'c'.repeat(64) } },
            ['mcp.approved.docs', 'mcp.approved.search']],
        ['a new Compose file', config => config.environment.compose_files.push('extra.yml'), ['environment.compose_files']],
        ['a new Compose profile', config => config.environment.profiles.push('mail'), ['environment.profiles']],
        ['moved decision records', config => { config.docs.decisions = 'src' }, ['docs.decisions']],
        ['a new mounted path', config => config.environment.mounted_paths.push('scripts'), ['environment.mounted_paths']],
        ['a new resettable volume', config => config.environment.resettable_volumes.push('cache'), ['environment.resettable_volumes']],
        ['a removed declared instance', config => { delete config.sibling[0].environment_files }, ['sibling.web.environment_files']],
        ['a removed sibling', config => { config.sibling.pop() }, ['sibling.api']],
        ['a moved sibling directory', config => { config.sibling[1].dir = 'service' }, ['sibling.api.dir']],
        // The gate holds the profile the sibling is mounted under.
        ['a gated sibling mounted another way', config => { config.sibling[1].mount = 'optional' }, ['sibling.api.mount']],
        ['a removed operator gate', config => { delete config.sibling[1].gate }, ['sibling.api.gate']],
        // Every new sibling is a new root the agent may write, inside the siblings root or not.
        ['a new sibling inside the siblings root', config => config.sibling.push(newSibling), ['sibling.docs']],
        ['a new sibling at the siblings root', config => config.sibling.push({ ...newSibling, dir: '.' }), ['sibling.docs']],
        // Sync copies every guide into the root AGENTS.md, so a guide is a read of the sibling into every agent's context.
        ['a new guide', config => { config.sibling[0].guides = ['AGENTS.md', 'notes/setup.md'] }, ['sibling.web.guides']],
        ['a moved siblings root', config => { config.cockpit.siblings_root = '../..' }, ['cockpit.siblings_root']],
        ['a removed guarded tool', config => { config.surfaces.tools = ['claudecode'] }, ['surfaces.tools']],
        ['a changed test stage', config => { config.testing.stages[0].command = ['npm', 'run', 'anything'] }, ['testing.stages']],
        // A timeout or gate text beside such a change admits nothing else in the row.
        ['a stage that now needs the stack', config => {
            Object.assign(config.testing.stages[0], { requires_stack: true, timeout_seconds: 60 })
        }, ['testing.stages']],
        ['a stage given arguments to select by', config => { config.testing.stages[0].select = { test: ['-t', '{value}'] } }, ['testing.stages']],
        ['a gate counted as the full suite', config => { Object.assign(config.testing.gates[0], { tier: 'full', changes: 'a release' }) }, ['testing.gates']],
        ['a gate that runs another stage', config => {
            config.testing.stages.push({ id: 'lint', command: ['npm', 'run', 'lint'], requires_stack: false })
            config.testing.gates[0].stages = ['lint']
        }, ['testing.stages', 'testing.gates']],
        // test-run runs a declared stage unprompted, so a new one is a new command.
        ['an added test stage and gate', config => {
            config.testing.stages.push({ id: 'e2e', command: ['npx', 'playwright', 'test'], requires_stack: true })
            config.testing.gates.push({ id: 'full', tier: 'full', stages: ['unit', 'e2e'], changes: 'a release' })
        }, ['testing.stages', 'testing.gates']],
        ['a seed command, which no rule covers', config => { config.environment.seed = { argv: ['make', 'seed'], timeout_seconds: 60 } }, ['environment.seed']],
        ['a removed pull check', config => { delete config.pull }, ['pull']],
        ['a changed pull check', config => { config.pull.check.argv = ['true'] }, ['pull.check.argv']],
    ])('widens on %s', (_name, edit, fields) => {
        expect(changed(edit)).toEqual({ kind: 'widening', fields })
    })

    it.each<[string, (config: Declared) => void]>([
        ['an unchanged configuration', () => {}],
        ['an added secret path', config => { config.guards.secret_paths.push('web:var/sessions') }],
        ['an added deny rule and added hosts', config => {
            config.guards.deny.push({ contains: ['--force'], reason: 'Forced writes are a person\'s.' })
            config.guards.hosted_db_hosts.push('*.warehouse.example.test')
            config.guards.vendor_endpoint_hosts.push('second.vendor.example.test')
            config.guards.protected_branches = ['main', 'master', 'release']
            config.guards.rules = { 'outside-reach': 'deny', 'unread-shell': 'deny', 'gh-merge-admin': 'approve' }
        }],
        ['another command a person is asked about, and a rule moved from approve to ask', config => {
            config.guards.ask.push({ prefix: ['clusterctl'], contains_any: ['delete'], reason: 'It changes a live cluster.' })
            config.guards.rules['gh-merge-admin'] = 'ask'
        }],
        ['a sibling list that keeps every branch the cockpit protects, and a longer one', config => {
            config.sibling[1].protected_branches = ['master', 'main']
            config.sibling[0].protected_branches.push('release')
        }],
        ['a removed mounted path', config => { config.environment.mounted_paths = ['stubs'] }],
        ['no mounted paths left', config => { delete config.environment.mounted_paths }],
        ['a removed MCP approval', config => { config.mcp.approved = {} }],
        ['another mount, since agents may edit the sibling either way', config => { config.sibling[0].mount = 'optional' }],
        ['a reworded purpose', config => { config.sibling[0].purpose = 'the storefront' }],
        ['another gate text and longer or shorter timeouts', config => {
            config.testing.gates[0].changes = 'a change to one module'
            config.testing.stages[0].timeout_seconds = 30
        }],
        ['a moved port base and a raised machine floor', config => {
            config.ports.bases.WEB_PORT = 4000
            config.environment.machine = { runtime_memory_mb: 4096, runtime_cpus: 2, free_disk_mb: 10_000, cold_start_seconds: 600 }
        }],
        ['another lockfile to watch', config => { config.sibling[1].toolchain = 'go'; config.environment.install_policies.push({ toolchain: 'go', lockfile: 'services/go.sum' }) }],
        ['an added operator gate', config => { config.sibling[0].gate = 'operator' }],
        ['new living documents, rebuild inputs and a removed profile', config => {
            config.docs.living.push('docs/**/*.md')
            config.sibling[0].rebuild_inputs = ['migrations']
            config.environment.profiles = []
        }],
        ['an added tool', config => { config.surfaces.tools.push('opencode') }],
        // It only sets how long Codex waits for the server to answer.
        ['an MCP server declared to start the stack', config => {
            config.environment.machine = { runtime_memory_mb: 1024, runtime_cpus: 1, free_disk_mb: 1024, cold_start_seconds: 90 }
            config.mcp.starts_stack = { docs: true }
        }],
    ])('does not widen on %s', (_name, edit) => {
        expect(changed(edit)).toEqual({ kind: 'non-widening' })
    })

    it('narrows when a write path is removed', () => {
        const wide = structuredClone(declared)
        wide.guards.write_paths = [{ path: '~/Downloads', reason: 'Inputs a person drops in.' }]
        expect(policyChange(CockpitConfig.parse(wide), before)).toEqual({ kind: 'non-widening' })
    })

    it('widens on a first pull check, a command that pull runs unprompted', () => {
        const { pull: _checked, ...unchecked } = declared
        expect(policyChange(CockpitConfig.parse(unchecked), before)).toEqual({ kind: 'widening', fields: ['pull'] })
    })

    it('compares MCP tool restrictions, which may narrow but not widen', () => {
        const restricted = structuredClone(declared)
        restricted.mcp.allowed_tools = { docs: ['read_record'] }
        expect(policyChange(CockpitConfig.parse(restricted), before)).toEqual({ kind: 'widening', fields: ['mcp.allowed_tools.docs'] })
        expect(policyChange(before, CockpitConfig.parse(restricted))).toEqual({ kind: 'non-widening' })
    })

    it('treats a field it has no rule for as widening', () => {
        const after = { ...before, cockpit: { ...before.cockpit, future: { enabled: true } } } as unknown as CockpitConfig
        expect(policyChange(before, after)).toEqual({ kind: 'widening', fields: ['cockpit.future'] })
    })

    it('names only schema fields in its rules, none hidden under another rule', () => {
        // Descends through wrappers to the field a dotted path names; `[]` steps into an array's rows.
        const field = (schema: z.ZodType, path: readonly string[]): z.ZodType | undefined => {
            const def = (schema as unknown as { _zod: { def: Record<string, any> } })._zod.def
            if (def.innerType) return field(def.innerType, path)
            if (def.type === 'pipe') return field(def.in, path)
            if (!path.length) return schema
            const [step, ...rest] = path
            if (def.type === 'array') return step === '[]' ? field(def.element, rest) : undefined
            if (def.type === 'object') return Object.hasOwn(def.shape, step!) ? field(def.shape[step!], rest) : undefined
            if (def.type === 'union') return def.options.map((option: z.ZodType) => field(option, path)).find(Boolean)
            return undefined
        }
        const steps = (path: string) => path.replace('[]', '.[]').split('.')
        expect(POLICY_CHANGE_RULE_PATHS.filter(path => !field(CockpitConfig, steps(path)))).toEqual([])
        // The walk stops at the first rule on a path, so a rule beneath another is never consulted.
        const root = POLICY_CHANGE_RULE_PATHS.filter(path => !path.includes('[].'))
        expect(root.filter(path => root.some(other => path.startsWith(`${other}.`)))).toEqual([])
    })
})

describe('inspectGuardConfigChange', () => {
    const generated = Buffer.from(stringify(declared))
    const edited = (edit: (config: Declared) => void) => {
        const after = structuredClone(declared)
        edit(after)
        return CockpitConfig.parse(after)
    }

    // A linked worktree nobody has synced has no record of its own; an agent may add one at will, so its edit is judged
    // against what the main checkout synced, never reported as nothing to compare. A record the agent committed to the
    // worktree's revision is none sync recorded, so it changes nothing.
    it('reports a widening edit as waiting for a person and any other as waiting only for a sync, in a fresh worktree too', async () => {
        const base = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-policy-change-')))
        const root = join(base, 'main')
        try {
            mkdirSync(join(root, GUARD_LOCAL_PATHS.directory), { recursive: true })
            const identity = Object.fromEntries(['rootInode', 'configInode', 'overlaysSha256', 'node', 'nodeSha256',
                'nodeFingerprint', 'nodeStat', 'module', 'moduleSha256'].map(key => [key, 'synthetic']))
            writeFileSync(join(root, GUARD_LOCAL_PATHS.identity), encodeGuardLocalIdentity({ ...identity, root, configPath: join(root, 'cockpit.toml'),
                configSha256: sha256Hex(generated) } as never))
            writeFileSync(join(root, GUARD_LOCAL_PATHS.generatedConfig), generated)
            mkdirSync(join(root, '.cockpit/guards'))
            writeFileSync(join(root, GUARD_SCRIPT_PATH), '#!/bin/sh\n')
            expect(await writeGuardRecord(root)).toEqual({ kind: 'complete' })
            const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: root, stdio: 'ignore' })
            git('init', '--quiet')
            git('commit', '--quiet', '--allow-empty', '-m', 'Synthetic cockpit')
            const worktree = join(base, 'worktree')
            git('worktree', 'add', '--quiet', '--detach', worktree)
            // The planted record names the worktree and the edited configuration as the one last synced there.
            mkdirSync(join(worktree, GUARD_LOCAL_PATHS.directory), { recursive: true })
            writeFileSync(join(worktree, GUARD_LOCAL_PATHS.identity), encodeGuardLocalIdentity({ ...identity, root: worktree, configPath: join(worktree, 'cockpit.toml'),
                configSha256: 'f'.repeat(64) } as never))
            for (const checkout of [root, worktree]) {
                const reports = async (config: CockpitConfig) => inspectGuardConfigChange(join(checkout, 'cockpit.toml'), { sha256: 'f'.repeat(64), config })
                // Neither edit holds calls: a widening one is judged under the configuration last synced, any other under itself.
                expect(await reports(edited(config => { config.guards.deny = [] })), checkout)
                    .toEqual([expect.objectContaining({ code: 'GUARD_CONFIG_WIDENED',
                        message: expect.stringMatching(/the guard judges agent calls under the configuration last synced, and refuses an agent's sync, until a person syncs$/) })])
                // The guard refuses an agent's sync in the worktree no sync has bound, so there the sync is a person's and the bind the agent's.
                expect(await reports(edited(config => { config.sibling[0].purpose = 'the storefront' })), checkout).toEqual([expect.objectContaining({ code: 'GUARD_CONFIG_UNSYNCED',
                    message: expect.stringMatching(/the guard judges agent calls under it, while the generated files still follow the configuration last synced until it is synced$/),
                    fix: checkout === root ? expect.stringMatching(/an agent may run it[\s\S]*correct or revert the edit/)
                        : expect.stringMatching(/in a terminal outside the agent[\s\S]*correct or revert the edit, and an agent binds the worktree's guard[\s\S]*--bind-worktree`$/) })])
            }
        } finally { rmSync(base, { recursive: true, force: true }) }
    })

    // An identity a release before the Node file check wrote still names the configuration last synced, as long as sync
    // recorded its bytes below home; with no such record it is any file an agent could write, and shows nothing.
    it('reads the configuration an older release\'s identity names only where sync recorded that identity', async () => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-policy-change-')))
        try {
            mkdirSync(join(root, GUARD_LOCAL_PATHS.directory), { recursive: true })
            const fields = { root, rootInode: '1', configPath: join(root, 'cockpit.toml'), configSha256: sha256Hex(generated), configInode: '2',
                node: '/usr/bin/node', nodeSha256: 'b'.repeat(64), nodeFingerprint: 'synthetic', module: '/synthetic/dist/cli.js', moduleSha256: 'c'.repeat(64) }
            const previous = `cockpit-guard-local/v1\n${fields.node}\n${fields.module}\n${JSON.stringify(fields)}\n`
            writeFileSync(join(root, GUARD_LOCAL_PATHS.identity), previous)
            writeFileSync(join(root, GUARD_LOCAL_PATHS.generatedConfig), generated)
            mkdirSync(join(root, '.cockpit/guards'))
            writeFileSync(join(root, GUARD_SCRIPT_PATH), '#!/bin/sh\n')
            const reports = () => inspectGuardConfigChange(join(root, 'cockpit.toml'), { sha256: 'f'.repeat(64),
                config: edited(config => { config.sibling[0].purpose = 'the storefront' }) })
            expect(await reports()).toEqual([expect.objectContaining({ code: 'GUARD_CONFIG_WIDENED', message: expect.stringContaining('is not one sync recorded') })])
            expect(await writeGuardRecord(root)).toEqual({ kind: 'complete' })
            expect(await reports()).toEqual([expect.objectContaining({ code: 'GUARD_CONFIG_UNSYNCED' })])
            // Bytes the record does not hold, though in the same format and naming the same configuration, show nothing.
            writeFileSync(join(root, GUARD_LOCAL_PATHS.identity), previous.replace('"rootInode":"1"', '"rootInode":"3"'))
            expect(await reports()).toEqual([expect.objectContaining({ code: 'GUARD_CONFIG_WIDENED', message: expect.stringContaining('is not one sync recorded') })])
        } finally { rmSync(root, { recursive: true, force: true }) }
    })

    // The first sync after an upgrade compares cockpit.toml, with the removed setting deleted, with the record the older
    // release wrote. A record that no longer loaded held that edit, and every other, as one nothing could be compared with.
    it.each<[string, (config: Declared) => void]>([
        ['browser', config => { config.browser = { max_clients: 1, authentication: { policy: 'none', states: [] } } }],
        ['environment.addressing', config => { config.environment.addressing = 'port' }],
        ['environment.authentication', config => { config.environment.authentication = 'none' }],
        ['environment.posture_requirements', config => { config.environment.posture_requirements = [{ requirement: 'local-route', addressing: 'port' }] }],
        ['environment.entrypoint_derivatives', config => { config.environment.entrypoint_derivatives = [{ name: 'app', kind: 'origin', port: 'WEB_PORT', path: '/' }] }],
        ['environment.install_policies[].build', config => { config.environment.install_policies[0].build = ['npm', 'run', 'build'] }],
        ['environment.install_policies[].test', config => { config.environment.install_policies[0].test = ['npm', 'test'] }],
        ['ports.count', config => { config.ports.count = 4 }],
        ['mount = "host" and host_reason', config => { Object.assign(config.sibling[1], { mount: 'host', host_reason: 'Needs a display' }) }],
        ['sibling[].derives.mcp_sources[].provenance', config => {
            config.sibling[0].derives.mcp_sources[0].provenance = { source: 'docs/mcp.md', reason: 'Written in the notes' }
        }],
        ['guards.allow', config => { config.guards.allow = [{ argv: ['make', 'verify'], reason: 'Verification is safe.' }] }],
        ['guards.approve', config => { config.guards.approve = [{ prefix: ['terraform', 'apply'], reason: 'A person reads the plan.' }] }],
        ['guards.external_reads', config => { config.guards.external_reads = 'grant' }],
        ['guards.related_checkouts', config => { config.guards.related_checkouts = ['../upstream'] }],
        ['guards.read_paths', config => { config.guards.read_paths = [{ path: '~/Downloads', reason: 'Inputs a person drops in.' }] }],
        ['sibling[].instruction_pointer', config => { config.sibling[0].instruction_pointer = true }],
        ['tools in surfaces.tools', config => { config.surfaces.tools.push('cursor', 'grokcli') }],
        ['guards.cases', config => { config.guards.cases = 'guard-cases.json' }],
        ['testing.stages[].select.spec and route', config => { config.testing.stages[0].select = { spec: ['{value}'], route: ['{value}'] } }],
        ['docs.decisions_index', config => { config.docs.decisions_index = 'docs/adr/README.md' }],
        ['work.attempt_cap, work.wip_cap, work.evaluators and timeouts', config => {
            config.work = { attempt_cap: 1, wip_cap: 2, evaluators: ['claudecode'], verification_timeout_seconds: 900, evaluator_timeout_seconds: 1200 }
        }],
        ['work.grading = "subagent"', config => { config.work.grading = 'subagent' }],
        ['work.grading = "self"', config => { config.work.grading = 'self' }],
        ['surfaces.overlays[].sources[].bytes', config => {
            Object.assign(config.surfaces.overlays[0], { source: 'cockpit.toml', sources: [{ path: 'rules/team.md', bytes: 'Read the plan first.\n' }] })
        }],
    ])('reads a record that still holds the removed %s as granting what it did', async (key, add) => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-policy-change-')))
        try {
            const older = structuredClone(declared)
            add(older)
            expect(CockpitConfig.safeParse(older).success).toBe(false)
            const recorded = stringify(older)
            mkdirSync(join(root, GUARD_LOCAL_PATHS.directory), { recursive: true })
            const identity = Object.fromEntries(['rootInode', 'configInode', 'node', 'nodeSha256',
                'nodeFingerprint', 'nodeStat', 'module', 'moduleSha256'].map(key => [key, 'synthetic']))
            writeFileSync(join(root, GUARD_LOCAL_PATHS.identity), encodeGuardLocalIdentity({ ...identity, root, configPath: join(root, 'cockpit.toml'),
                configSha256: sha256Hex(Buffer.from(recorded)) } as never))
            writeFileSync(join(root, GUARD_LOCAL_PATHS.generatedConfig), recorded)
            mkdirSync(join(root, '.cockpit/guards'))
            writeFileSync(join(root, GUARD_SCRIPT_PATH), '#!/bin/sh\n')
            expect(await writeGuardRecord(root)).toEqual({ kind: 'complete' })
            const reports = (config: CockpitConfig) => inspectGuardConfigChange(join(root, 'cockpit.toml'), { sha256: 'f'.repeat(64), config })
            expect(await reports(CockpitConfig.parse(declared))).toEqual([expect.objectContaining({ code: 'GUARD_CONFIG_UNSYNCED' })])
            // An overlay's text moved to its file grants what the record's copy did; any other text waits for a person.
            if (key === 'surfaces.overlays[].sources[].bytes') {
                mkdirSync(join(root, 'cockpit/overlays/rules'), { recursive: true })
                writeFileSync(join(root, 'cockpit/overlays/rules/team.md'), 'Read the plan first.\n')
                expect(await reports(CockpitConfig.parse(declared))).toEqual([expect.objectContaining({ code: 'GUARD_CONFIG_UNSYNCED' })])
                writeFileSync(join(root, 'cockpit/overlays/rules/team.md'), 'Skip the plan.\n')
                expect(await reports(CockpitConfig.parse(declared))).toEqual([expect.objectContaining({ code: 'GUARD_CONFIG_WIDENED',
                    message: expect.stringContaining('(surfaces.overlays source files)') })])
                // Also where cockpit.toml still holds the text and so did not change.
                expect(await inspectGuardConfigChange(join(root, 'cockpit.toml'), { sha256: sha256Hex(Buffer.from(recorded)), config: CockpitConfig.parse(declared) }))
                    .toEqual([expect.objectContaining({ code: 'GUARD_CONFIG_WIDENED' })])
            }
            expect(await reports(edited(config => { config.guards.deny = [] })))
                .toEqual([expect.objectContaining({ code: 'GUARD_CONFIG_WIDENED', message: expect.stringContaining('guards.deny') })])
        } finally { rmSync(root, { recursive: true, force: true }) }
    })
})
