import { describe, expect, it } from 'vitest'

import { Docs, Environment, Sibling, Testing, Work } from './schema.js'
import { CockpitConfig, Guards, LoadedSurfaceOverlay, SurfaceDeclaration, SurfaceOverlay } from './schema.js'
import { renderCockpitSchema } from './schema-json.js'
import { compileDraft04Schema } from '../test-support/draft04-validator.js'
import { parse as parseToml, stringify } from 'smol-toml'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadCockpitConfig } from './config/load.js'

const publishedCockpitValidator = compileDraft04Schema(JSON.parse(renderCockpitSchema()))

describe('bounded exact project command declarations', () => {
    it('accepts closed MCP tool lists and rejects wildcard or duplicate capabilities', () => {
        const schema = CockpitConfig.shape.mcp
        expect(schema.parse({ allowed_tools: { reports: [], notes: ['get_record', 'search.v2'] } }).allowed_tools)
            .toEqual({ reports: [], notes: ['get_record', 'search.v2'] })
        for (const tools of [['*'], ['read_*'], ['read', 'read'], [''], ['read record'], Array(257).fill('read')]) {
            expect(schema.safeParse({ allowed_tools: { reports: tools } }).success, JSON.stringify(tools)).toBe(false)
        }
    })

    it('refuses a sibling variable that steers Docker, Compose or the host process', () => {
        const sibling = { slug: 'app', dir: 'app', mount: 'always', acquire: 'none', var: 'APP_DIR', purpose: 'Synthetic source' }
        for (const variable of [
            'GIT_DIR', 'HOME', 'COCKPIT_PROFILE_WORKER', 'COCKPIT_SESSION_ID', 'DOCKER_HOST', 'COMPOSE_PRODUCT_DIR', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'LIBPATH',
            'SHLIB_PATH', 'NODE_OPTIONS', 'NODE_PATH', 'BASH_ENV', 'ENV', 'PATH', 'IFS',
        ]) {
            expect(Sibling.safeParse({ ...sibling, var: variable }).success, variable).toBe(false)
        }
        expect(Sibling.safeParse({ ...sibling, var: 'SIBLING_COMPOSE_PRODUCT_DIR' }).success).toBe(true)
    })
})

describe('declared guard hosts', () => {
    it('defaults vendor authority separately and refuses normalized duplicates in either declaration', () => {
        expect(Guards.parse({})).toEqual({ hosted_db_hosts: [], vendor_endpoint_hosts: [], protected_branches: ['main', 'master'], deny: [], ask: [], rules: {},
            secret_paths: [], write_paths: [] })
        for (const field of ['hosted_db_hosts', 'vendor_endpoint_hosts']) {
            for (const hosts of [['db.example.test', 'db.example.test'], ['db.example.test', '*.db.example.test'], ['*.db.example.test', 'db.example.test'], Array.from({ length: 129 }, (_, index) => `host-${index}.example.test`)]) {
                expect(Guards.safeParse({ [field]: hosts }).success, `${field}: ${hosts}`).toBe(false)
            }
            expect(Guards.safeParse({ [field]: Array.from({ length: 128 }, (_, index) => `host-${index}.example.test`) }).success).toBe(true)
        }
        expect(Guards.parse({ hosted_db_hosts: ['db.example.test'], vendor_endpoint_hosts: ['*.db.example.test'] })).toMatchObject({ hosted_db_hosts: ['db.example.test'], vendor_endpoint_hosts: ['*.db.example.test'] })
    })

    // The guard must not be able to switch itself off, and secrets never reach an agent's context: an approve there defers,
    // which a tool set never to ask runs unprompted. A removed rule says to delete its line.
    it('accepts guard rule actions, and refuses an unknown rule or an action the rule does not take', () => {
        expect(Guards.parse({ rules: { 'work-loss': 'ask' } }).rules).toEqual({ 'work-loss': 'ask' })
        expect(Guards.parse({ rules: { 'force-push': 'approve', 'gh-merge-admin': 'allow', 'guard-integrity': 'deny', secrets: 'deny' } })).toMatchObject({
            rules: { 'force-push': 'approve', 'gh-merge-admin': 'allow', 'guard-integrity': 'deny', secrets: 'deny' } })
        for (const rule of ['guard-integrity', 'secrets']) {
            for (const action of ['allow', 'approve', 'ask']) {
                expect(Guards.safeParse({ rules: { [rule]: action } }).error?.issues, `${rule} ${action}`).toEqual([expect.objectContaining({ path: ['rules', rule],
                    message: expect.stringContaining(`${rule} may only be "deny"`) })])
            }
        }
        expect(Guards.safeParse({ rules: { 'force-pushes': 'allow' } }).error?.issues[0]?.message).toContain('the rules are secrets, credential-stores,')
        expect(Guards.safeParse({ rules: { 'force-push': 'prompt' } }).success).toBe(false)
    })

    it('accepts bounded command deny rules and rejects ambiguous matchers', () => {
        const declared = Guards.parse({
            deny: [
                { prefix: ['make', 'release'], reason: 'Release changes shared state.', fix: 'Run make verify instead.' },
                { contains: ['--environment', 'shared'], reason: 'Shared environments are human-operated.' },
            ],
        })
        expect(declared.deny).toHaveLength(2)
        for (const deny of [
            { reason: 'missing matcher' },
            { prefix: ['make'], contains: ['release'], reason: 'ambiguous matcher' },
            { prefix: [], reason: 'empty matcher' },
            { contains: ['x\n'], reason: 'control word' },
            { prefix: ['make'], reason: '' },
        ]) expect(Guards.safeParse({ deny: [deny] }).success, JSON.stringify(deny)).toBe(false)
    })
})
const stackConfig = {
    cockpit: { name: 'synthetic' },
    sibling: [{ slug: 'app', dir: 'app', mount: 'always', acquire: 'none', var: 'APP_DIR', toolchain: 'node', purpose: 'Synthetic service', environment_files: [{ template: '.env.example', instance: '.env' }],
        derives: { mcp_sources: [{ path: '.mcp.json' }] } }],
    ports: { bases: { WEB_PORT: 4100 } },
    environment: {
        compose_files: ['compose.yml'],
        resettable_volumes: ['product-data'],
        seed: { argv: ['npm', 'run', 'seed'], timeout_seconds: 300 },
        install_policies: [{ toolchain: 'node', lockfile: 'package-lock.json' }],
    },
}

const surfaceDeclaration = {
    name: 'consumer-guide',
    feature: 'rules',
    sources: [{ path: 'rules/consumer-guide.md' }],
}
const loadedDeclaration = { ...surfaceDeclaration, source: 'surfaces/consumer-guide.json', sources: [{ path: 'rules/consumer-guide.md', bytes: '# Consumer guide\n' }] }

describe('consumer surface declarations', () => {
    it('accepts strict overlay sources', () => {
        expect(SurfaceDeclaration.safeParse(loadedDeclaration).success).toBe(true)
        expect(SurfaceOverlay.safeParse(surfaceDeclaration).success).toBe(true)
        const parsed = CockpitConfig.parse({
            cockpit: { name: 'synthetic' },
            sibling: [{ slug: 'app', dir: 'app', mount: 'none', acquire: 'none', var: 'APP_DIR', purpose: 'Synthetic source' }],
            ports: { bases: {} },
            surfaces: { overlays: [surfaceDeclaration] },
        })
        expect(parsed.surfaces).toEqual({ tools: ['claudecode', 'codexcli', 'opencode'], overlays: [surfaceDeclaration] })
    })

    // A cloned repository's cockpit.toml is hostile input: `dir` is resolved under the siblings
    // root and each guide is joined onto it before being projected into the agent-visible tree.
    it.each(['../escape', '/etc', '..', './a', 'a/./b', 'a/../../b', 'a\\b'])('rejects sibling dir %j', (dir) => {
        const sibling = { slug: 'app', dir, mount: 'none', acquire: 'none', var: 'APP_DIR', purpose: 'Synthetic source' }
        expect(CockpitConfig.safeParse({ cockpit: { name: 'synthetic' }, sibling: [sibling], ports: { bases: {} } }).success).toBe(false)
    })

    it('accepts dir "." for a single-repository stack', () => {
        const sibling = { slug: 'app', dir: '.', mount: 'none', acquire: 'none', var: 'APP_DIR', purpose: 'Synthetic source' }
        expect(CockpitConfig.safeParse({ cockpit: { name: 'synthetic' }, sibling: [sibling], ports: { bases: {} } }).success).toBe(true)
    })

    it('accepts [docs] paths in declared repositories only', () => {
        const sibling = { slug: 'app', dir: 'app', mount: 'none', acquire: 'none', var: 'APP_DIR', purpose: 'Synthetic source' }
        const issues = (docs: unknown) => {
            const parsed = CockpitConfig.safeParse({ cockpit: { name: 'synthetic' }, sibling: [sibling], ports: { bases: {} }, docs })
            return parsed.success ? [] : parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`)
        }
        expect(issues({ living: ['README.md', 'app:docs/**/*.md'], decisions: 'app:docs/adr' })).toEqual([])
        expect(issues({ living: ['../outside.md'] })).toEqual([
            'docs.living.0: a relative path, optionally <sibling slug>:path, without .. or a leading /',
        ])
        expect(issues({ living: ['api:README.md'], decisions: 'docs/adr' })).toEqual([
            'docs.living.0: "api:README.md" names sibling "api", which no [[sibling]] declares',
        ])
        expect(issues({})).toEqual([
            'docs: [docs] declares neither living documents nor decisions',
        ])
    })

    it.each(['../../../secret', '/etc/passwd', 'docs/../../secret', 'docs\\..\\secret'])('rejects sibling guide %j', (guide) => {
        const sibling = { slug: 'app', dir: 'app', mount: 'none', acquire: 'none', var: 'APP_DIR', purpose: 'Synthetic source', guides: [guide] }
        expect(CockpitConfig.safeParse({ cockpit: { name: 'synthetic' }, sibling: [sibling], ports: { bases: {} } }).success).toBe(false)
    })

    it.each(['yaml', 'javascript', 'js', 'toml'])('rejects %s-qualified Markdown frontmatter', (language) => {
        expect(LoadedSurfaceOverlay.safeParse({
            name: 'synthetic-agent',
            feature: 'subagents',
            source: 'surfaces/synthetic-agent.json',
            sources: [{
                path: 'subagents/synthetic-agent.md',
                bytes: `---${language}\nname: synthetic-agent\n---\nSynthetic instructions.\n`,
            }],
        }).success).toBe(false)
    })

    it('rejects executable Markdown frontmatter after a byte-order mark', () => {
        expect(LoadedSurfaceOverlay.safeParse({
            name: 'synthetic-agent',
            feature: 'subagents',
            source: 'surfaces/synthetic-agent.json',
            sources: [{
                path: 'subagents/synthetic-agent.md',
                bytes: '\uFEFF---javascript\n({ name: "synthetic-agent" })\n---\nSynthetic instructions.\n',
            }],
        }).success).toBe(false)
    })

    it.each(['mcp', 'permissions'])('keeps %s in the neutral surface vocabulary but out of consumer overlays', (feature) => {
        const declaration = {
            ...surfaceDeclaration,
            feature,
            sources: [{ path: feature === 'mcp' ? 'mcp.jsonc' : 'permissions.jsonc' }],
        }
        expect(SurfaceDeclaration.safeParse({ ...declaration, source: 'surfaces/authority.json', sources: [{ ...declaration.sources[0], bytes: '{}\n' }] }).success).toBe(true)
        expect(SurfaceOverlay.safeParse(declaration).success).toBe(false)
        expect(CockpitConfig.safeParse({
            cockpit: { name: 'synthetic' },
            sibling: [{ slug: 'app', dir: 'app', mount: 'none', acquire: 'none', var: 'APP_DIR', purpose: 'Synthetic source' }],
            ports: { bases: {} },
            surfaces: { overlays: [declaration] },
        }).success).toBe(false)
    })

    it('rejects duplicate surface identities at the config boundary', () => {
        const base = {
            cockpit: { name: 'synthetic' },
            sibling: [{ slug: 'app', dir: 'app', mount: 'none', acquire: 'none', var: 'APP_DIR', purpose: 'Synthetic source' }],
            ports: { bases: {} },
        }
        expect(CockpitConfig.safeParse({ ...base, surfaces: { overlays: [surfaceDeclaration, surfaceDeclaration] } }).success).toBe(false)
    })

    it('defaults to every tool cockpit sets up, keeps a shorter list as written and names those tools when it holds another', () => {
        const base = {
            cockpit: { name: 'synthetic' },
            sibling: [{ slug: 'app', dir: 'app', mount: 'none', acquire: 'none', var: 'APP_DIR', purpose: 'Synthetic source' }],
            ports: { bases: {} },
        }
        expect(CockpitConfig.parse(base).surfaces).toEqual({ tools: ['claudecode', 'codexcli', 'opencode'], overlays: [] })
        expect(CockpitConfig.parse({ ...base, surfaces: { tools: ['opencode', 'claudecode'] } }).surfaces.tools).toEqual(['opencode', 'claudecode'])
        for (const tools of [[], ['claudecode', 'claudecode'], ['claudecode', 'unknown']]) {
            expect(CockpitConfig.safeParse({ ...base, surfaces: { tools } }).success, JSON.stringify(tools)).toBe(false)
        }
        for (const tool of ['cursor', 'grokcli']) {
            expect(CockpitConfig.safeParse({ ...base, surfaces: { tools: ['claudecode', tool] } }).error?.issues).toEqual([expect.objectContaining({
                path: ['surfaces', 'tools', 1], message: 'cockpit sets up claudecode, codexcli, opencode; delete any other tool from the list' })])
        }
    })
})

describe('environment declarations', () => {
    it('declares one repository as an ordinary estate with no scope setting to narrow its surfaces', () => {
        expect(CockpitConfig.parse(stackConfig).sibling).toHaveLength(1)
        const scoped = { ...stackConfig, cockpit: { ...stackConfig.cockpit, scope: 'stack' } }
        expect(CockpitConfig.safeParse(scoped).success).toBe(false)
        expect(publishedCockpitValidator(scoped)).toBe(false)
    })

    it('loads a complete consumer-neutral declaration through runtime and editor schemas', () => {
        const parsed = CockpitConfig.safeParse(stackConfig)
        expect(parsed.success, parsed.success ? '' : parsed.error.message).toBe(true)
        const validate = publishedCockpitValidator
        expect(validate(stackConfig), JSON.stringify(validate.errors)).toBe(true)
    })

    it('round-trips the declaration through the canonical TOML loader', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'cockpit-environment-schema-'))
        try {
            const path = join(directory, 'cockpit.toml')
            await writeFile(path, stringify(stackConfig))
            const loaded = await loadCockpitConfig(path)
            expect(loaded.kind).toBe('complete')
            if (loaded.kind === 'complete') expect(loaded.result.config.environment).toMatchObject(stackConfig.environment)
        } finally {
            await rm(directory, { recursive: true, force: true })
        }
    })

    it.each([
        ['an environment.generated table', (config: typeof stackConfig) => { Reflect.set(config.environment, 'generated', { compose_file: 'compose.generated.yml' }) }],
        ['a sibling derives.generated row', (config: typeof stackConfig) => { Reflect.set(config.sibling[0]!.derives, 'generated', {}) }],
        ['an empty seed command', (config: typeof stackConfig) => { config.environment.seed.argv = [] }],
        ['a seed timeout past one hour', (config: typeof stackConfig) => { config.environment.seed.timeout_seconds = 3601 }],
        ['an unknown seed field', (config: typeof stackConfig) => { Reflect.set(config.environment.seed, 'cwd', 'app') }],
        // A [pull] table without a check would parse and do nothing.
        ['an empty pull table', (config: typeof stackConfig) => { Reflect.set(config, 'pull', {}) }],
        ['an empty pull check command', (config: typeof stackConfig) => { Reflect.set(config, 'pull', { check: { argv: [], timeout_seconds: 60 } }) }],
    ])('rejects %s through runtime and editor schemas', (_name, mutate) => {
        const config = structuredClone(stackConfig)
        mutate(config)
        expect(CockpitConfig.safeParse(config).success).toBe(false)
        const validate = publishedCockpitValidator
        expect(validate(config)).toBe(false)
    })

    it.each([
        ['resettable volume without Compose files', (config: typeof stackConfig) => { Reflect.set(config.environment, 'compose_files', []); Reflect.deleteProperty(config.environment, 'seed') }, 'environment.resettable_volumes[]', 'declared_compose_volume_key'],
        ['seed without resettable volumes', (config: typeof stackConfig) => { config.environment.resettable_volumes = [] }, 'environment.seed', 'requires_resettable_volumes'],
    ])('enforces the runtime-only %s relation without claiming editor enforcement', (_name, mutate, path, rule) => {
        const config = structuredClone(stackConfig)
        mutate(config)
        const parsed = CockpitConfig.safeParse(config)
        expect(parsed.success).toBe(false)
        if (!parsed.success) expect(parsed.error.issues.some((issue) => issue.code === 'custom')).toBe(true)
        const schema = JSON.parse(renderCockpitSchema())
        expect(schema['x-cockpit-runtime-checks']).toContainEqual({ path, rule })
    })

    it.each([
        ['mounted path that reset deletes', { generated_host_paths: ['.cockpit/generated/data'], mounted_paths: ['.cockpit/generated/data/stubs'] }, ['environment', 'mounted_paths', 0]],
        ['mounted path without Compose files', { compose_files: [], resettable_volumes: [], profiles: [], seed: undefined, mounted_paths: ['stubs'] }, ['environment', 'mounted_paths']],
        ['env file without Compose files', { compose_files: [], resettable_volumes: [], profiles: [], seed: undefined, env_files: [{ template: 'env/a.env.example', instance: 'env/a.env' }, 'env/stack.env'] }, ['environment', 'env_files', 1]],
    ])('refuses a %s', (_name, environment, path) => {
        const parsed = CockpitConfig.safeParse({ ...stackConfig, environment: { ...stackConfig.environment, ...environment } })
        expect(parsed.success ? [] : parsed.error.issues.map(issue => issue.path)).toEqual([path])
    })

    it('accepts the minimal example through runtime and editor schemas', async () => {
        const minimal = parseToml(await readFile(fileURLToPath(new URL('../../../examples/minimal/cockpit.toml', import.meta.url)), 'utf8'))
        const validate = publishedCockpitValidator
        const parsed = CockpitConfig.safeParse(minimal)
        expect(parsed.success, parsed.success ? '' : parsed.error.message).toBe(true)
        expect(validate(minimal), JSON.stringify(validate.errors)).toBe(true)
    })
})

describe('work and testing declarations', () => {
    it('takes one work setting, how an order is graded, and names what replaced a removed grading mode', () => {
        expect(Work.parse({})).toEqual({ grading: 'independent' })
        expect(Work.safeParse({ grading: 'vibes' }).success).toBe(false)
        for (const grading of ['subagent', 'self']) {
            expect(Work.safeParse({ grading }).error?.issues).toEqual([expect.objectContaining({ path: ['grading'],
                message: `"${grading}" was removed; use one of "independent", "checks", "off"` })])
        }
    })

    it('accepts only closed product-owned gate declarations', () => {
        const testing = { stages: [{ id: 'unit', command: ['npm', 'test'], requires_stack: false }],
            gates: [{ id: 'focused', tier: 'targeted', stages: ['unit'], changes: 'Isolated behavior' }] }
        expect(Testing.safeParse(testing).success).toBe(true)
        expect(Testing.safeParse({ ...testing, gates: [{ ...testing.gates[0], stages: ['missing'] }] }).success).toBe(false)
        expect(Testing.safeParse({ ...testing, native_hooks: { install: 'inspect' } }).success).toBe(false)
        expect(Testing.safeParse({ ...testing, extra: true }).success).toBe(false)
        const selecting = (select: unknown) => ({ ...testing, stages: [{ ...testing.stages[0], select }] })
        expect(Testing.safeParse(selecting({ file: ['{value}'], test: ['-t', '{value}'] })).success).toBe(true)
        // A selection that never places the value would run the stage unselected under a selected verdict.
        expect(Testing.safeParse(selecting({ test: ['-t'] })).success).toBe(false)
        expect(Testing.safeParse(selecting({ suite: ['{value}'] })).success).toBe(false)
    })
})

it('rejects the superseded stale age control as an unknown key', () => {
    const result = Work.safeParse({ stale_park_days: 14 })
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.issues).toContainEqual(expect.objectContaining({ code: 'unrecognized_keys', keys: ['stale_park_days'] }))
})

describe('[docs]', () => {
    // A path cockpit would refuse at every read is refused when the configuration loads instead.
    it('admits decision directories in the cockpit or a sibling, never a dot segment', () => {
        const config = (decisions: string) => ({ cockpit: { name: 'synthetic' }, sibling: [{ slug: 'app', dir: '.', mount: 'none', acquire: 'none', var: 'APP_DIR', purpose: 'The product' }],
            ports: { bases: {} }, docs: { decisions } })
        for (const decisions of ['docs/adr', 'app:docs/adr', 'docs/.adr']) {
            expect(Docs.safeParse({ decisions }).success, decisions).toBe(true)
            expect(publishedCockpitValidator(config(decisions)), JSON.stringify(publishedCockpitValidator.errors)).toBe(true)
        }
        for (const decisions of ['../adr', 'docs/../adr', './adr', 'docs/.', 'app:../adr', 'app:./adr', 'app:..', 'app:docs/../x', '/adr', 'docs/adr/']) {
            expect(Docs.safeParse({ decisions }).success, decisions).toBe(false)
            expect(publishedCockpitValidator(config(decisions)), decisions).toBe(false)
        }
    })
})
