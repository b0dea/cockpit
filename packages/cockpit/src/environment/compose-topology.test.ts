import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { assessComposeTopology, composeJobs, type ComposeServiceTopology } from './compose-topology.js'

const scratch: string[] = []
afterEach(() => { for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true }) })

function product(): string {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-topology-')))
    scratch.push(root)
    mkdirSync(join(root, 'api'))
    return root
}

const service = (mountSources: readonly string[]): ComposeServiceTopology =>
    ({ id: 'api', ports: [], healthcheck: true, image: null, build: true, containerName: null, mountSources })

const mountCodes = async (root: string, mountSources: readonly string[], mount = 'always') =>
    (await assessComposeTopology([service(mountSources)], {
        projectDirectory: root, portVariables: [], hostPaths: [],
        siblings: [{ slug: 'shop', var: 'SHOP_DIR', mount, path: root }],
    })).map(row => [row.code, row.target])

describe('compose topology mount posture', () => {
    // up admits a bind inside a mount = "always" checkout as mounting it, so check must too: a
    // brownfield Compose file binds `./api`, never the whole repository.
    it('counts a bind of a directory inside a mount = "always" sibling as mounting it', async () => {
        const root = product()
        expect(await mountCodes(root, [join(root, 'api')])).toEqual([])
        expect(await mountCodes(root, ['${SHOP_DIR}/api'])).toEqual([])
        expect(await mountCodes(root, ['${SHOP_DIR:-.}/api'])).toEqual([])
        expect(await mountCodes(root, ['${SHOP_DIR:-.}'])).toEqual([])
        // Compose reports a long-syntax variable source joined to the project directory.
        expect(await mountCodes(root, [`${root}/\${SHOP_DIR:?run through cockpit}/api`])).toEqual([])
        expect(await mountCodes(root, ['pgdata'])).toEqual([['COMPOSE_SIBLING_NOT_MOUNTED', 'sibling:shop']])
    })

    it('refuses in check every bind up would refuse: outside each sibling, through a link, or unresolvable', async () => {
        const root = product()
        const outside = product()
        symlinkSync(outside, join(root, 'api', 'escape'), 'dir')
        const undeclared = (source: string) => ['COMPOSE_BIND_UNDECLARED', `compose:api:${source}`]
        // A prefix is not containment: `<root>-other` is a different directory.
        expect(await mountCodes(root, [join(root, 'api'), `${root}-other`])).toEqual([undeclared(`${root}-other`)])
        expect(await mountCodes(root, [join(root, 'api'), outside])).toEqual([undeclared(outside)])
        expect(await mountCodes(root, [join(root, 'api'), join(root, 'api', 'escape')])).toEqual([undeclared(join(root, 'api', 'escape'))])
        expect(await mountCodes(root, [join(root, 'api'), '${CACHE_DIR}'])).toEqual([undeclared('${CACHE_DIR}')])
        // A default is the file's own choice and resolves against the project directory, as up resolves it.
        expect(await mountCodes(root, [join(root, 'api'), '${CACHE_DIR:-../elsewhere}'])).toEqual([undeclared('${CACHE_DIR:-../elsewhere}')])
        // A mount = "none" sibling is not handed to containers, so a bind inside it is undeclared too.
        expect(await mountCodes(root, [join(root, 'api')], 'none')).toEqual([undeclared(join(root, 'api'))])
        // A declared generated host path (here relative to a cockpit at `outside`) is admitted exactly
        // where up admits it, and refused, as up refuses it, when no service binds it.
        const withHostPath = async (mountSources: readonly string[]) => (await assessComposeTopology([service(mountSources)], {
            projectDirectory: root, portVariables: [], hostPaths: [{ declared: 'seed.sql', path: join(outside, 'seed.sql') }],
            siblings: [{ slug: 'shop', var: 'SHOP_DIR', mount: 'always', path: root }],
        })).map(row => [row.code, row.target])
        expect(await withHostPath([join(root, 'api'), join(outside, 'seed.sql')])).toEqual([])
        expect(await withHostPath([join(root, 'api')])).toEqual([['GENERATED_HOST_PATH_UNMOUNTED', 'environment.generated_host_paths:seed.sql']])
        // One inside a checkout bound whole reaches the container through that bind.
        expect((await assessComposeTopology([service([root])], {
            projectDirectory: root, portVariables: [], hostPaths: [{ declared: 'api/cache', path: join(root, 'api', 'cache') }],
            siblings: [{ slug: 'shop', var: 'SHOP_DIR', mount: 'always', path: root }],
        })).map(row => row.code)).toEqual([])
    })

    it('admits a bind of the cockpit\'s own declared path, asks for none, and follows no link out of the cockpit', async () => {
        const root = product()
        const cockpit = product()
        mkdirSync(join(cockpit, 'stubs'))
        symlinkSync(product(), join(cockpit, 'linked'), 'dir')
        const withOwn = async (mountSources: readonly string[]) => (await assessComposeTopology([service([root, ...mountSources])], {
            projectDirectory: cockpit, portVariables: [], hostPaths: [], own: { root: cockpit, paths: [join(cockpit, 'stubs'), join(cockpit, 'linked')] },
            siblings: [{ slug: 'shop', var: 'SHOP_DIR', mount: 'always', path: root }],
        })).map(row => [row.code, row.target])
        expect(await withOwn(['./stubs', './stubs/payments'])).toEqual([])
        // Which services use one depends on the active profiles, so an unused one is no finding.
        expect(await withOwn([])).toEqual([])
        expect(await withOwn(['./secrets'])).toEqual([['COMPOSE_BIND_UNDECLARED', 'compose:api:./secrets']])
        expect(await withOwn(['./linked'])).toEqual([['COMPOSE_BIND_UNDECLARED', 'compose:api:./linked']])
    })
})

describe('compose topology port exposure', () => {
    const publishing = (hostIp: string | null, published: string | null = '${API_HOST_PORT}'): ComposeServiceTopology =>
        ({ id: 'api', ports: [{ published, hostIp, target: '3000' }], healthcheck: true, image: null, build: true, containerName: null, mountSources: [] })
    const exposure = async (...ports: ComposeServiceTopology[]) => (await assessComposeTopology(ports, {
        projectDirectory: '/unused', portVariables: ['API_HOST_PORT'], hostPaths: [], siblings: [],
    })).map(row => [row.severity, row.code, row.target])

    // Docker binds every interface when a published port names none; naming one, even 0.0.0.0, is the
    // author saying what they mean.
    it('warns on a published port with no host interface and accepts one that names it', async () => {
        expect(await exposure(publishing(null))).toEqual([['warning', 'COMPOSE_PORT_ALL_INTERFACES', 'compose:api:3000']])
        expect(await exposure(publishing(null, null))).toEqual([['warning', 'COMPOSE_PORT_ALL_INTERFACES', 'compose:api:3000']])
        expect(await exposure(publishing('127.0.0.1'))).toEqual([])
        expect(await exposure(publishing('::1'))).toEqual([])
        expect(await exposure(publishing('0.0.0.0'))).toEqual([])
    })
})

describe('compose topology container names', () => {
    const named = (containerName: string | null): ComposeServiceTopology =>
        ({ id: 'api', ports: [], healthcheck: true, image: null, build: true, containerName, mountSources: [] })
    const findings = async (api: ComposeServiceTopology) => (await assessComposeTopology([api], {
        projectDirectory: '/unused', portVariables: [], hostPaths: [], siblings: [],
    })).map(row => [row.severity, row.code, row.target])

    // Docker refuses a second container of one name, so a second checkout's stack would fail at `up`.
    it('refuses a fixed container_name and accepts a service Compose names itself', async () => {
        expect(await findings(named('fixed-api'))).toEqual([['error', 'COMPOSE_CONTAINER_NAME_FIXED', 'compose:api']])
        expect(await findings(named(null))).toEqual([])
    })
})

describe('compose topology profiles', () => {
    const worker = (mountSources: readonly string[], profiles?: readonly string[]): ComposeServiceTopology =>
        ({ id: 'worker', ports: [], healthcheck: true, image: null, build: true, containerName: null, mountSources, ...profiles ? { profiles } : {} })
    const findings = async (services: readonly ComposeServiceTopology[], root: string, profiles: readonly string[] = []) =>
        (await assessComposeTopology(services, { projectDirectory: root, portVariables: [], hostPaths: [], profiles,
            siblings: [{ slug: 'jobs', var: 'JOBS_DIR', mount: 'profile:jobs', path: join(root, 'api') }] })).map(row => [row.code, row.target])

    // up runs the default set plus any profile `up --profile` adds, and mounts a profile sibling
    // exactly while its profile is active, so check judges the binds under each such set.
    it('admits a profile sibling bound by its own profile\'s services and refuses one bound outside it', async () => {
        const root = product()
        expect(await findings([worker([join(root, 'api')], ['jobs'])], root)).toEqual([])
        // A service with no profile runs under every set, the one without jobs included.
        const runner: ComposeServiceTopology = { id: 'runner', ports: [], healthcheck: true, image: null, build: true, containerName: null, mountSources: [], profiles: ['jobs'] }
        expect(await findings([worker([join(root, 'api')]), runner], root)).toEqual([['COMPOSE_BIND_UNDECLARED', `compose:worker:${join(root, 'api')}`]])
        expect(await findings([worker([join(root, 'api')]), runner], root, ['jobs'])).toEqual([])
        expect(await findings([worker([], ['jobs'])], root)).toEqual([['COMPOSE_SIBLING_NOT_MOUNTED', 'sibling:jobs']])
    })

    it('admits an optional sibling under every profile, bound or not, and holds its binds to its directory', async () => {
        const root = product()
        const optional = async (services: readonly ComposeServiceTopology[]) => (await assessComposeTopology(services, { projectDirectory: root, portVariables: [], hostPaths: [],
            siblings: [{ slug: 'api', var: 'API_DIR', mount: 'optional', path: join(root, 'api') }] })).map(row => [row.code, row.target])
        expect(await optional([worker([])])).toEqual([])
        expect(await optional([worker([join(root, 'api')], ['jobs']), { ...worker([join(root, 'api')], ['web']), id: 'web' }])).toEqual([])
        expect(await optional([worker([join(root, 'elsewhere')])])).toEqual([['COMPOSE_BIND_UNDECLARED', `compose:worker:${join(root, 'elsewhere')}`]])
    })

    // Compose accepts an unknown profile silently, so the stack would start without what was asked for.
    it('refuses a default or mount profile no service declares', async () => {
        const root = product()
        expect(await findings([worker([join(root, 'api')], ['jobs'])], root, ['mail'])).toEqual([['COMPOSE_PROFILE_UNDEFINED', 'profile:mail']])
        expect(await findings([worker([])], root)).toEqual([['COMPOSE_PROFILE_UNDEFINED', 'profile:jobs']])
    })
})

describe('compose topology image pins', () => {
    const digest = `sha256:${'a'.repeat(64)}`
    const pins = async (image: string) => (await assessComposeTopology([{ id: 'api', ports: [], healthcheck: true, image, build: false, containerName: null, mountSources: [] }],
        { projectDirectory: '/unused', portVariables: [], hostPaths: [], siblings: [] })).map(row => [row.code, row.fix])

    it('judges a variable by the image it falls back to, and names that image in the fix', async () => {
        for (const pinned of [`postgres:17@${digest}`, `\${POSTGRES_IMAGE:-postgres:17@${digest}}`, `\${POSTGRES_IMAGE-postgres@${digest}}`]) expect(await pins(pinned), pinned).toEqual([])
        for (const tagged of ['registry.test:5000/postgres:17', '${POSTGRES_IMAGE:-registry.test:5000/postgres:17}']) {
            expect(await pins(tagged), tagged).toEqual([['COMPOSE_IMAGE_UNPINNED', 'pin it by digest, for example registry.test:5000/postgres@sha256:<digest> from docker image inspect']])
        }
    })
})

describe('compose jobs', () => {
    it('are the services another waits for to finish, and those labelled as one', () => {
        expect([...composeJobs({
            api: { depends_on: { migrate: { condition: 'service_completed_successfully' }, db: { condition: 'service_healthy' } } },
            migrate: {}, db: { labels: { 'dev.b0dea.cockpit.job': 'false' } },
            buckets: { labels: { 'dev.b0dea.cockpit.job': 'true' } }, topics: { labels: ['team=core', 'dev.b0dea.cockpit.job=true'] },
        })].sort()).toEqual(['buckets', 'migrate', 'topics'])
    })
})

describe('compose topology build image tags', () => {
    const built = (image: string | null): ComposeServiceTopology =>
        ({ id: 'api', ports: [], healthcheck: true, image, build: true, containerName: null, mountSources: [] })
    const findings = async (api: ComposeServiceTopology) => (await assessComposeTopology([api], {
        projectDirectory: '/unused', portVariables: ['API_HOST_PORT'], hostPaths: [], siblings: [],
    })).map(row => [row.severity, row.code, row.target])

    // One checkout's build would replace the image every other checkout's stack runs.
    it('refuses a fixed tag on a built image and accepts one that differs per stack', async () => {
        expect(await findings(built('my-app:dev'))).toEqual([['error', 'COMPOSE_IMAGE_TAG_SHARED', 'compose:api']])
        expect(await findings(built('my-app:${TAG:-dev}'))).toEqual([['error', 'COMPOSE_IMAGE_TAG_SHARED', 'compose:api']])
        expect(await findings(built(null))).toEqual([])
        expect(await findings(built('my-app:${COMPOSE_PROJECT_NAME:-dev}'))).toEqual([])
        expect(await findings(built('my-app:${API_HOST_PORT}'))).toEqual([])
    })
})
