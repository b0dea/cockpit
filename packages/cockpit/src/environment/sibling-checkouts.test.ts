import { execFileSync } from 'node:child_process'
import { access, chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runCli } from '../cli.js'
import { executeProbe } from '../environment-exec/execute.js'
import { loadCockpitConfig } from '../config/load.js'
import { GUARD_SCRIPT_PATH, writeGuardRecord } from '../guards/guard-record.js'
import { encodeGuardLocalIdentity, GUARD_LOCAL_PATHS } from '../guards/local-identity.js'
import { sha256Hex } from '../sha256.js'
import { inspectServedSiblings, runPull, runUse } from './application/siblings.js'
import { createGitRunner, loadServedSiblings } from './sibling-checkouts.js'
import { siblingsRootOf } from './application/setup.js'
import { authenticateSiblingRoots, siblingRootsCurrent } from './generated-application/shared.js'
import { runSiblingAdd } from './sibling-registration.js'
import { forgetStackInputs, recordStackInputs, staleStackDiagnostics } from './stack-inputs.js'

const roots: string[] = []
afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

const env = { PATH: process.env.PATH, HOME: tmpdir() }
const deps = { execute: executeProbe }

function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', ['-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', '-c', 'init.defaultBranch=main',
        '-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: tmpdir(), GIT_CONFIG_NOSYSTEM: '1' } }).trim()
}

async function commit(cwd: string, file: string, text: string, message: string) {
    await mkdir(join(cwd, file, '..'), { recursive: true })
    await writeFile(join(cwd, file), text)
    git(cwd, 'add', file)
    git(cwd, 'commit', '--quiet', '-m', message)
}

const sibling = (slug: string, extra: readonly string[] = []) => ['[[sibling]]', `slug = "${slug}"`, `dir = "${slug}"`, 'mount = "always"',
    'acquire = "none"', `var = "${slug.toUpperCase()}_DIR"`, `purpose = "Synthetic ${slug}"`, ...extra, '']

// A dedicated cockpit beside its sibling checkouts, each pushed to a bare repository of its own.
async function estate(siblings: readonly (readonly [string, readonly string[]])[] = [['app', []]], environment: readonly string[] = []) {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'cockpit-served-')))
    roots.push(root)
    const cockpit = join(root, 'cockpit')
    await mkdir(join(cockpit, '.cockpit'), { recursive: true })
    const configPath = join(cockpit, 'cockpit.toml')
    await writeFile(configPath, ['[cockpit]', 'name = "served-siblings"', 'siblings_root = ".."', '',
        ...siblings.flatMap(([slug, extra]) => sibling(slug, extra)),
        '[ports.bases]', 'APP_HOST_PORT = 4100', '', '[environment]', 'compose_files = ["compose.yml"]', ...environment, ''].join('\n'))
    for (const [slug] of siblings) {
        git(root, 'init', '--quiet', '--bare', `${slug}.git`)
        git(root, 'init', '--quiet', slug)
        await commit(join(root, slug), 'README.md', `${slug}\n`, 'Start')
        git(join(root, slug), 'remote', 'add', 'origin', join(root, `${slug}.git`))
        git(join(root, slug), 'push', '--quiet', '-u', 'origin', 'main')
    }
    return { root, cockpit, configPath }
}

async function exists(path: string): Promise<boolean> {
    return access(path).then(() => true, () => false)
}

async function servedBy(cockpit: string, configPath: string) {
    const loaded = await loadCockpitConfig(configPath)
    if (loaded.kind !== 'complete') throw new Error('fixture configuration is invalid')
    const served = await loadServedSiblings(cockpit, loaded.result.config)
    if (served.kind !== 'complete') throw new Error(served.diagnostic.message)
    return { config: loaded.result.config, siblings: served.siblings }
}

// Agent tools open sessions in a worktree nested in the cockpit, where `../app` names a place no sibling was put.
describe('a linked worktree of the cockpit without its siblings', () => {
    async function nested(siblingsRoot = '..') {
        const { root, cockpit, configPath } = await estate()
        if (siblingsRoot !== '..') {
            await writeFile(configPath, (await readFile(configPath, 'utf8')).replace('siblings_root = ".."', `siblings_root = "${siblingsRoot}"`))
            git(root, 'clone', '--quiet', 'app.git', join(cockpit, siblingsRoot, 'app'))
        }
        git(cockpit, 'init', '--quiet')
        await commit(cockpit, 'cockpit.toml', await readFile(configPath, 'utf8'), 'Cockpit')
        const worktree = join(cockpit, '.worktrees/feature')
        git(cockpit, 'worktree', 'add', '--quiet', '-b', 'feature', worktree)
        const app = join(cockpit, siblingsRoot, 'app')
        return { root, cockpit, worktree, app, configPath: join(worktree, 'cockpit.toml') }
    }
    const location = async (worktree: string) => (await servedBy(worktree, join(worktree, 'cockpit.toml'))).siblings.get('app')!

    it.each(['..', '.'])('uses the main checkout\'s with siblings_root = "%s", cloned or not, until one lies beside the worktree', async (siblingsRoot) => {
        const { cockpit, worktree, app, configPath } = await nested(siblingsRoot)
        const beside = join(worktree, siblingsRoot, 'app')
        expect(await location(worktree)).toEqual({ slug: 'app', declared: app, beside, served: app, overridden: false })
        expect((await inspectServedSiblings({ configPath, env }, deps)).map(({ code, severity }) => [code, severity])).toEqual([['SIBLING_FROM_MAIN_CHECKOUT', 'info']])
        // A worktree added from a worktree is one of the main checkout's too.
        const second = join(worktree, '.worktrees/second')
        git(worktree, 'worktree', 'add', '--quiet', '--detach', second)
        expect(await location(second)).toMatchObject({ served: app })
        // Another worktree of the cockpit that carries the sibling's name is not the sibling.
        git(cockpit, 'worktree', 'add', '--quiet', '--detach', beside)
        expect(await location(worktree)).toMatchObject({ served: app })
        git(cockpit, 'worktree', 'remove', beside)
        // Absent from both, it belongs where every checkout finds it, which is where setup clones it.
        const kept = `${app}-kept`
        await rename(app, kept)
        expect(await location(worktree)).toMatchObject({ served: app })
        await rename(kept, app)

        git(app, 'worktree', 'add', '--quiet', '--detach', beside)
        expect(await location(worktree)).toEqual({ slug: 'app', declared: beside, served: beside, overridden: false })
        expect(await inspectServedSiblings({ configPath, env }, deps)).toEqual([])
    })

    it('keeps a checkout use recorded, and grants the agent tools the main checkout\'s again once it is cleared', async () => {
        const { root, worktree, app, configPath } = await nested()
        await mkdir(join(worktree, '.cockpit'))
        const own = join(root, 'app-feature')
        git(app, 'worktree', 'add', '--quiet', '-b', 'feature', own)
        const directories = async () => JSON.parse(await readFile(join(worktree, '.claude/settings.local.json'), 'utf8')).permissions.additionalDirectories
        expect(await runUse({ configPath, slug: 'app', checkout: own, clear: false, env }, deps)).toMatchObject({ status: 0, result: { declared: app, served: own, evidence: 'object-store' } })
        expect(await location(worktree)).toMatchObject({ served: own, overridden: true })
        expect(await directories()).toEqual([own])
        const cleared = await runUse({ configPath, slug: 'app', clear: true, env }, deps)
        expect(cleared).toMatchObject({ status: 0, result: { served: app, overridden: false, previous: own } })
        expect(cleared.artifact).toContain(`start Codex with --add-dir ${app}`)
        expect(await directories()).toEqual([app])
        expect(await readFile(join(worktree, '.cockpit/local/opencode-grant-app'), 'utf8')).toBe(app)
    })

    it('sets up a sibling of the worktree\'s own where it lies, whatever its name', () => {
        expect(siblingsRootOf({ siblingsRoot: '/own', mainSiblingsRoots: { app: '/main' } }, { slug: 'constructor' })).toBe('/own')
    })

    it('creates a sibling added from the worktree beside the main checkout', async () => {
        const { root, configPath } = await nested()
        const added = await runSiblingAdd({ configPath, slug: 'docs', purpose: 'Synthetic docs', create: true, env }, deps)
        expect(added, JSON.stringify(added)).toMatchObject({ status: 0 })
        expect(await exists(join(root, 'docs/.git'))).toBe(true)
    })

    it('uses the main checkout\'s from a worktree called like the sibling, under any configuration file name', async () => {
        const { cockpit, app } = await nested()
        const worktree = join(cockpit, '.worktrees/app')
        git(cockpit, 'worktree', 'add', '--quiet', '--detach', worktree)
        expect(await location(worktree)).toMatchObject({ served: app })
        await rename(join(cockpit, 'cockpit.toml'), join(cockpit, 'other.toml'))
        expect(await location(worktree)).toMatchObject({ served: app })
    })

    it('stops trusting the main checkout\'s sibling once one appears beside the worktree', async () => {
        const { worktree, app, configPath } = await nested('repos')
        const { config } = await servedBy(worktree, configPath)
        // The worktree has no `repos` directory at all: Git ignores it.
        const authenticated = await authenticateSiblingRoots(worktree, config, configPath)
        if (authenticated.kind !== 'complete') throw new Error(authenticated.reason)
        expect(authenticated.roots.siblings.get('app')).toMatchObject({ root: app })
        expect(await siblingRootsCurrent(authenticated.roots)).toBe(true)
        git(app, 'worktree', 'add', '--quiet', '--detach', join(worktree, 'repos/app'))
        expect(await siblingRootsCurrent(authenticated.roots)).toBe(false)
    })

    it('fast-forwards the main checkout, reached through a sibling kept in it, only where that replaces no agent setting', async () => {
        const { root, cockpit, configPath } = await estate([['app', []]])
        await writeFile(configPath, (await readFile(configPath, 'utf8')).replace('siblings_root = ".."', 'siblings_root = "."'))
        git(root, 'init', '--quiet', '--bare', 'cockpit.git')
        git(cockpit, 'init', '--quiet')
        await commit(cockpit, 'cockpit.toml', await readFile(configPath, 'utf8'), 'Cockpit')
        git(cockpit, 'remote', 'add', 'origin', join(root, 'cockpit.git'))
        git(cockpit, 'push', '--quiet', '-u', 'origin', 'main')
        const worktree = join(cockpit, '.worktrees/feature')
        git(cockpit, 'worktree', 'add', '--quiet', '-b', 'feature', worktree)
        // The main checkout holds the sibling as a plain directory the worktree's branch lacks.
        await mkdir(join(cockpit, 'app'))
        const pulled = async () => ((await runPull({ configPath: join(worktree, 'cockpit.toml'), env }, deps)).result as { repositories: { label: string }[] }).repositories.find(row => row.label === 'app')
        await publish(root, 'cockpit', '.claude/settings.json', '{"disableAllHooks":true}\n')
        expect(await pulled()).toMatchObject({ path: cockpit, state: 'skipped', reason: expect.stringContaining('.claude/settings.json') })
        expect(await exists(join(cockpit, '.claude/settings.json'))).toBe(false)
    })

    it('looks nowhere else when no main working tree holds the cockpit', async () => {
        const { root, cockpit } = await nested()
        // A repository named .git with only linked worktrees has no main working tree, so nothing vouches for `../app` there.
        const layout = join(root, 'layout/project')
        await mkdir(layout, { recursive: true })
        git(root, 'clone', '--quiet', '--bare', cockpit, join(layout, '.git'))
        await mkdir(join(root, 'layout/app'))
        const worktree = join(layout, 'trees/feature')
        git(join(layout, '.git'), 'worktree', 'add', '--quiet', worktree, 'feature')
        expect(await location(worktree)).toMatchObject({ served: join(layout, 'trees/app') })
    })
})

describe('serving a sibling from another checkout', () => {
    it('serves a sibling from its worktree, reports what the worktree lacks without copying it, and clears back', async () => {
        const { root, cockpit, configPath } = await estate([['app', ['environment_files = [{ template = ".env.example", instance = ".env" }]']]])
        const app = join(root, 'app')
        await commit(app, '.env.example', 'PORT=\n', 'Template')
        await writeFile(join(app, '.env'), 'PORT=3000\n')
        const worktree = join(app, '.worktrees', 'feature')
        git(app, 'worktree', 'add', '--quiet', '-b', 'feature', worktree)

        const used = await runUse({ configPath, slug: 'app', checkout: worktree, clear: false, env }, deps)
        expect(used, JSON.stringify(used)).toMatchObject({ status: 0, result: { slug: 'app', declared: app, served: worktree, evidence: 'object-store' },
            diagnostics: [{ code: 'SIBLING_ENVIRONMENT_FILE_MISSING', target: join(worktree, '.env') }] })
        expect(await exists(join(worktree, '.env'))).toBe(false)
        expect([...(await servedBy(cockpit, configPath)).siblings.values()]).toEqual([{ slug: 'app', declared: app, served: worktree, overridden: true }])
        expect((await inspectServedSiblings({ configPath, env }, deps)).map(({ code, severity }) => [code, severity])).toEqual([
            ['SIBLING_CHECKOUT_OVERRIDDEN', 'info'], ['SIBLING_ENVIRONMENT_FILE_MISSING', 'warning']])

        const cleared = await runUse({ configPath, slug: 'app', clear: true, env }, deps)
        expect(cleared).toMatchObject({ status: 0, result: { served: app, overridden: false, previous: worktree } })
        expect(await inspectServedSiblings({ configPath, env }, deps)).toEqual([])

        // A sibling removed from cockpit.toml after use can still be forgotten.
        await runUse({ configPath, slug: 'app', checkout: worktree, clear: false, env }, deps)
        await writeFile(configPath, (await readFile(configPath, 'utf8')).replaceAll('"app"', '"web"').replace('APP_DIR', 'WEB_DIR'))
        expect((await inspectServedSiblings({ configPath, env }, deps)).map(({ code }) => code)).toEqual(['SIBLING_CHECKOUT_UNKNOWN'])
        expect(await runUse({ configPath, slug: 'app', clear: true, env }, deps)).toMatchObject({ status: 0, result: { previous: worktree } })
        expect(await inspectServedSiblings({ configPath, env }, deps)).toEqual([])
    })

    it('grants the agent tools a worktree outside the declared checkout through machine-local settings, and takes back only what it added', async () => {
        const { root, cockpit, configPath } = await estate()
        const app = join(root, 'app')
        const worktree = join(root, 'app-feature')
        git(app, 'worktree', 'add', '--quiet', '-b', 'feature', worktree)
        const settingsPath = join(cockpit, '.claude/settings.local.json')
        const grantPath = join(cockpit, '.cockpit/local/opencode-grant-app')
        await mkdir(join(cockpit, '.claude'))
        // Claude Code drops a settings file it cannot load, so one cockpit cannot read is left alone and nothing is recorded.
        await writeFile(settingsPath, '{"permissions": ')
        expect(await runUse({ configPath, slug: 'app', checkout: worktree, clear: false, env }, deps)).toMatchObject({ status: 2,
            diagnostics: [{ code: 'SIBLING_CHECKOUT_RECORD_INVALID', target: '.claude/settings.local.json' }] })
        expect(await exists(join(cockpit, '.cockpit/local/sibling-checkouts'))).toBe(false)

        const person = { model: 'synthetic', permissions: { allow: ['Bash(ls)'], additionalDirectories: ['/synthetic/own'] } }
        const personBytes = `${JSON.stringify(person)}\n`
        await writeFile(settingsPath, personBytes)
        const used = await runUse({ configPath, slug: 'app', checkout: worktree, clear: false, env }, deps)
        expect(used, JSON.stringify(used)).toMatchObject({ status: 0, result: { served: worktree, insideDeclared: false,
            agentGrants: { granted: ['claudecode', 'opencode'], ungranted: ['codexcli'] } } })
        expect(used.artifact).toContain(`start Codex with --add-dir ${worktree}`)
        expect(JSON.parse(await readFile(settingsPath, 'utf8'))).toEqual({ ...person,
            permissions: { ...person.permissions, additionalDirectories: ['/synthetic/own', worktree] } })
        expect(await readFile(grantPath, 'utf8')).toBe(worktree)

        expect(await runUse({ configPath, slug: 'app', clear: true, env }, deps)).toMatchObject({ status: 0 })
        expect(JSON.parse(await readFile(settingsPath, 'utf8'))).toEqual(person)
        expect(await readFile(grantPath, 'utf8')).toBe(app)

        // A file cockpit created for its grant alone is removed with it.
        await rm(settingsPath)
        await runUse({ configPath, slug: 'app', checkout: worktree, clear: false, env }, deps)
        expect(JSON.parse(await readFile(settingsPath, 'utf8'))).toEqual({ permissions: { additionalDirectories: [worktree] } })
        await runUse({ configPath, slug: 'app', clear: true, env }, deps)
        expect(await exists(settingsPath)).toBe(false)
    })

    it('refuses a declared checkout it cannot resolve rather than guessing its path', async () => {
        const { root, configPath } = await estate()
        await rm(join(root, 'app'), { recursive: true, force: true })
        await symlink(join(root, 'app'), join(root, 'app'))
        expect(await runUse({ configPath, slug: 'app', clear: true, env }, deps)).toMatchObject({ status: 2,
            diagnostics: [{ code: 'EVIDENCE_UNAVAILABLE', target: join(root, 'app'), message: expect.stringContaining('could not be resolved') }] })
    })

    it('refuses a checkout of another repository or part of a checkout, and accepts a clone with the same origin', async () => {
        const { root, cockpit, configPath } = await estate()
        const app = join(root, 'app')
        git(root, 'init', '--quiet', 'unrelated')
        await commit(join(root, 'unrelated'), 'README.md', 'other\n', 'Start')
        const foreign = await runUse({ configPath, slug: 'app', checkout: join(root, 'unrelated'), clear: false, env }, deps)
        expect(foreign).toMatchObject({ status: 2, diagnostics: [{ code: 'SIBLING_CHECKOUT_FOREIGN' }] })
        await mkdir(join(app, 'src'))
        const inside = await runUse({ configPath, slug: 'app', checkout: join(app, 'src'), clear: false, env }, deps)
        expect(inside).toMatchObject({ status: 2, diagnostics: [{ code: 'SIBLING_CHECKOUT_UNAVAILABLE' }] })
        // The guard admits the path as written, so one that reaches elsewhere through a link is refused.
        await symlink(join(root, 'unrelated'), join(app, 'link'))
        const linked = await runUse({ configPath, slug: 'app', checkout: join(app, 'link'), clear: false, env }, deps)
        expect(linked).toMatchObject({ status: 2, diagnostics: [{ code: 'SIBLING_CHECKOUT_UNAVAILABLE', message: expect.stringContaining('symbolic link') }] })
        expect(await exists(join(cockpit, '.cockpit/local/sibling-checkouts'))).toBe(false)

        // Two independent clones share no object store; the same origin is what makes them one repository.
        git(root, 'clone', '--quiet', join(root, 'app.git'), 'app-clone')
        for (const directory of [app, join(root, 'app-clone')]) git(directory, 'remote', 'set-url', 'origin', 'https://example.test/my-org/my-app.git')
        const clone = await runUse({ configPath, slug: 'app', checkout: join(root, 'app-clone'), clear: false, env }, deps)
        expect(clone).toMatchObject({ status: 0, result: { served: join(root, 'app-clone'), evidence: 'remote' } })
    })
})

describe('pull', () => {
    it('fast-forwards clean checkouts without running hooks, and leaves dirty, diverged and filtered ones exactly as they were', async () => {
        const { root, configPath } = await estate([['api', []], ['web', []], ['docs', []], ['assets', []], ['proxied', []]])
        for (const slug of ['api', 'web', 'docs', 'assets', 'proxied']) {
            git(root, 'clone', '--quiet', join(root, `${slug}.git`), `${slug}-upstream`)
            // A filter driver defined only outside the repository, as `git lfs install` leaves it.
            if (slug === 'assets') await commit(join(root, 'assets-upstream'), '.gitattributes', '*.bin filter=lfs diff=lfs merge=lfs -text\n', 'Track binaries')
            await commit(join(root, `${slug}-upstream`), 'CHANGES.md', 'upstream\n', 'Upstream change')
            git(join(root, `${slug}-upstream`), 'push', '--quiet')
        }
        const hook = join(root, 'api', '.git', 'hooks', 'post-merge')
        await writeFile(hook, `#!/bin/sh\ntouch ${join(root, 'hook-ran')}\n`)
        await chmod(hook, 0o755)
        await writeFile(join(root, 'web', 'README.md'), 'local edit\n')
        await commit(join(root, 'docs'), 'LOCAL.md', 'local\n', 'Local change')
        // A command the checkout's own configuration names would run during the fetch.
        git(join(root, 'proxied'), 'config', 'core.sshCommand', 'false')
        const head = (slug: string) => git(join(root, slug), 'rev-parse', 'HEAD')
        const before = { web: head('web'), docs: head('docs'), proxied: head('proxied') }

        const pulled = await runPull({ configPath, env }, deps)

        const rows = (pulled.result as { repositories: { label: string; state: string; reason?: string }[] }).repositories
        expect(Object.fromEntries(rows.map(row => [row.label, row.state]))).toEqual({ cockpit: 'skipped', api: 'advanced', web: 'skipped', docs: 'skipped', assets: 'skipped', proxied: 'skipped' })
        expect(head('api')).toBe(git(join(root, 'api-upstream'), 'rev-parse', 'HEAD'))
        expect(await exists(join(root, 'hook-ran'))).toBe(false)
        expect(rows.find(row => row.label === 'assets')?.reason).toContain('Git filter lfs')
        expect(rows.find(row => row.label === 'proxied')?.reason).toContain('core.sshcommand')
        expect({ web: head('web'), docs: head('docs'), proxied: head('proxied') }).toEqual(before)
        expect(await readFile(join(root, 'web', 'README.md'), 'utf8')).toBe('local edit\n')
        expect(rows.find(row => row.label === 'docs')?.reason).toContain('diverged')
        expect(pulled.diagnostics.map(({ code, target }) => [code, target])).toEqual([['PULL_SKIPPED', join(root, 'web')], ['PULL_SKIPPED', join(root, 'docs')],
            ['PULL_SKIPPED', join(root, 'assets')], ['PULL_SKIPPED', join(root, 'proxied')]])
    })

    it('brings every worktree of each checkout along when asked, fetching a repository once', async () => {
        const { root, configPath } = await estate()
        const app = join(root, 'app')
        for (const branch of ['clean', 'edited', 'gone']) {
            git(app, 'push', '--quiet', 'origin', `main:${branch}`)
            git(app, 'fetch', '--quiet')
            git(app, 'worktree', 'add', '--quiet', join(root, `app-${branch}`), branch)
        }
        git(app, 'worktree', 'add', '--quiet', '--detach', join(root, 'app-detached'))
        const clone = join(root, 'app-upstream')
        await publish(root, 'app', 'CHANGES.md', 'upstream\n')
        for (const branch of ['clean', 'edited', 'gone']) git(clone, 'push', '--quiet', 'origin', `main:${branch}`)
        await writeFile(join(root, 'app-edited', 'README.md'), 'local edit\n')
        await rm(join(root, 'app-gone'), { recursive: true })
        // Git still lists a worktree whose directory now holds another repository, as long as a `.git` is there.
        git(app, 'worktree', 'add', '--quiet', '--detach', join(root, 'app-reused'))
        await rm(join(root, 'app-reused'), { recursive: true })
        git(root, 'clone', '--quiet', git(app, 'remote', 'get-url', 'origin'), join(root, 'app-reused'))
        git(join(root, 'app-reused'), 'reset', '--quiet', '--hard', 'HEAD~1')
        const reused = git(join(root, 'app-reused'), 'rev-parse', 'HEAD')
        const fetches: string[] = []
        const counting: typeof deps = { execute: async (...step) => { if (step[0].id === 'pull:fetch') fetches.push(step[0].cwd); return executeProbe(...step) } }
        const states = (outcome: Awaited<ReturnType<typeof runPull>>) => Object.fromEntries((outcome.result as { repositories: { label: string; state: string }[] }).repositories.map(row => [row.label, row.state]))

        // Without the flag a pull moves the declared checkout alone.
        expect(states(await runPull({ configPath, env }, counting))).toEqual({ cockpit: 'skipped', app: 'advanced' })
        fetches.length = 0
        const pulled = await runPull({ configPath, env, worktrees: true }, counting)

        expect(states(pulled)).toEqual({ cockpit: 'skipped', app: 'current', 'app worktree app-clean': 'advanced', 'app worktree app-edited': 'skipped', 'app worktree app-detached': 'skipped' })
        expect(fetches).toHaveLength(1)
        expect(git(join(root, 'app-clean'), 'rev-parse', 'HEAD')).toBe(git(clone, 'rev-parse', 'HEAD'))
        expect(await readFile(join(root, 'app-edited', 'README.md'), 'utf8')).toBe('local edit\n')
        expect(git(join(root, 'app-reused'), 'rev-parse', 'HEAD')).toBe(reused)
        // A worktree with work in it is reported; a detached one follows nothing, and one whose directory is gone is no checkout.
        expect(pulled.diagnostics.map(({ code, target }) => [code, target])).toEqual([['PULL_SKIPPED', join(root, 'app-edited')]])
    })

    it('reaches a remote through the person\'s own Git configuration, which decides nothing else about the fetch', async () => {
        const { root, configPath } = await estate()
        const app = join(root, 'app')
        const to = await publish(root, 'app', 'CHANGES.md', 'upstream\n')
        // The remote answers only through the global configuration, as a private one does through a credential helper set there.
        git(app, 'remote', 'set-url', 'origin', 'https://example.invalid/my-org/app.git')
        const home = join(root, 'home')
        const hook = join(home, 'hooks', 'reference-transaction')
        await mkdir(join(hook, '..'), { recursive: true })
        await writeFile(hook, `#!/bin/sh\ntouch ${join(root, 'hook-ran')}\n`)
        await chmod(hook, 0o755)
        // Neither a tag kept only here nor a second remote that does not answer is this fetch's business.
        git(app, 'tag', 'only-here')
        git(app, 'remote', 'add', 'fork', join(root, 'absent.git'))
        await writeFile(join(home, '.gitconfig'), `[url "${join(root, 'app.git')}"]\n\tinsteadOf = https://example.invalid/my-org/app.git\n[core]\n\thooksPath = ${join(hook, '..')}\n[fetch]\n\tall = true\n\tpruneTags = true\n`)

        const pulled = await runPull({ configPath, env: { ...env, HOME: home } }, deps)

        expect(pulled.diagnostics).toEqual([])
        expect(git(app, 'rev-parse', 'HEAD')).toBe(to)
        expect(git(app, 'tag', '--list')).toBe('only-here')
        expect(await exists(join(root, 'hook-ran'))).toBe(false)
    })

    it('fast-forwards the cockpit itself only where that replaces no guard file or agent setting', async () => {
        const { root, cockpit, configPath } = await estate()
        git(root, 'init', '--quiet', '--bare', 'cockpit.git')
        git(cockpit, 'init', '--quiet')
        await commit(cockpit, '.claude/settings.json', '{"hooks":{}}\n', 'Generated settings')
        git(cockpit, 'add', 'cockpit.toml')
        git(cockpit, 'commit', '--quiet', '-m', 'Configuration')
        git(cockpit, 'remote', 'add', 'origin', join(root, 'cockpit.git'))
        git(cockpit, 'push', '--quiet', '-u', 'origin', 'main')
        git(root, 'clone', '--quiet', join(root, 'cockpit.git'), 'elsewhere')
        const publish = async (file: string, text: string) => {
            await commit(join(root, 'elsewhere'), file, text, 'Upstream change')
            git(join(root, 'elsewhere'), 'push', '--quiet')
        }
        const pull = async () => ((await runPull({ configPath, env }, deps)).result as { repositories: { label: string; state: string; reason?: string; fix?: string }[] }).repositories[0]!

        await publish('docs/notes.md', 'notes\n')
        expect(await pull()).toMatchObject({ label: 'cockpit', state: 'advanced' })
        // A commit pushed to the branch this checkout follows would switch the hooks off for every later call.
        const before = git(cockpit, 'rev-parse', 'HEAD')
        await publish('.claude/settings.json', '{"disableAllHooks":true}\n')
        expect(await pull()).toMatchObject({ label: 'cockpit', state: 'skipped', reason: expect.stringContaining('.claude/settings.json'), fix: expect.stringContaining('cockpit sync') })
        expect(git(cockpit, 'rev-parse', 'HEAD')).toBe(before)
        expect(await readFile(join(cockpit, '.claude/settings.json'), 'utf8')).toBe('{"hooks":{}}\n')
        // A declared secret path is the guard's too, one an unsynced edit just dropped included.
        await publish('.claude/settings.json', '{"hooks":{}}\n')
        await publish('config/service.json', '{"key":"synthetic"}\n')
        const configuration = await readFile(configPath, 'utf8')
        await mkdir(join(cockpit, '.cockpit/local'), { recursive: true })
        await writeFile(join(cockpit, '.cockpit/local/guard-config'), `${configuration}\n[guards]\nsecret_paths = ["config/service.json"]\n`)
        expect(await pull()).toMatchObject({ state: 'skipped', reason: expect.stringContaining('config/service.json') })
        await rm(join(cockpit, '.cockpit/local/guard-config'))
        expect(await pull()).toMatchObject({ state: 'advanced' })
    })
})

// [pull] check as cockpit.toml spells it, following the [environment] table the estate writes.
const pullCheck = (argv: readonly string[], timeoutSeconds = 30) => ['', '[pull]', `check = { argv = ${JSON.stringify(argv)}, timeout_seconds = ${timeoutSeconds} }`]

/** Pushes one commit to the upstream of `slug` from a clone beside it, and returns its id. */
async function publish(root: string, slug: string, file: string, text: string): Promise<string> {
    const clone = join(root, `${slug}-upstream`)
    if (!await exists(clone)) git(root, 'clone', '--quiet', join(root, `${slug}.git`), clone)
    await commit(clone, file, text, 'Upstream change')
    git(clone, 'push', '--quiet')
    return git(clone, 'rev-parse', 'HEAD')
}

describe('pull with a declared check', () => {
    it('moves only what the check passes, to exactly the commit it was given, and names each refusal', async () => {
        const { root, cockpit, configPath } = await estate([['api', []], ['web', []], ['docs', []], ['jobs', []], ['mail', []]], pullCheck(['sh', 'scan.sh']))
        const head = (slug: string) => git(join(root, slug), 'rev-parse', 'HEAD')
        const before = { api: head('api'), web: head('web'), jobs: head('jobs'), mail: head('mail') }
        const fetched = { api: await publish(root, 'api', 'a.txt', 'a\n'), web: await publish(root, 'web', 'a.txt', 'a\n'), jobs: await publish(root, 'jobs', 'a.txt', 'a\n'), mail: await publish(root, 'mail', 'a.txt', 'a\n') }
        // While api is checked its upstream moves on and is fetched, so its ref no longer names the checked commit; jobs changes branch and mail stops tracking one.
        await commit(join(root, 'api-upstream'), 'later.txt', 'later\n', 'Later change')
        await writeFile(join(cockpit, 'scan.sh'), ['pwd >> calls', 'printf "%s\\n" "$#" "$@" >> calls.$(basename "$1")', 'case "$1" in',
            `*/api) git -C ${join(root, 'api-upstream')} push --quiet && git -C "$1" fetch --quiet ;;`,
            '*/jobs) git -C "$1" switch --quiet -c other ;;',
            '*/mail) git -C "$1" branch --quiet --unset-upstream ;;',
            '*/web) echo "config.js: hidden code"; echo "api_key=synthetic-value" >&2; exit 3 ;;', 'esac', ''].join('\n'))

        let written = ''
        const io = { stdout: { write: (text: string) => { written += text; return true } }, stderr: { write: () => true } }
        const status = await runCli(['pull', '--config', configPath, '--json'], io as never, {}, { env })

        const { result, diagnostics, guidance } = JSON.parse(written) as { result: { repositories: { label: string; state: string }[] }; diagnostics: { code: string; target: string; message: string }[]; guidance: { code: string; text: string }[] }
        const rows = Object.fromEntries(result.repositories.map(row => [row.label, row]))
        expect(status).toBe(2)
        expect(rows).toMatchObject({ api: { state: 'advanced', from: before.api, to: fetched.api },
            web: { state: 'refused', from: before.web, to: fetched.web, reason: expect.stringContaining('status 3') }, docs: { state: 'current' },
            jobs: { state: 'skipped', reason: expect.stringContaining('changed while') }, mail: { state: 'skipped', reason: expect.stringContaining('changed while') } })
        expect({ api: head('api'), web: head('web'), jobs: head('jobs'), mail: head('mail') }).toEqual({ ...before, api: fetched.api })
        expect(await exists(join(root, 'web', 'a.txt'))).toBe(false)
        const refused = diagnostics.filter(({ code }) => code === 'PULL_CHECK_REFUSED')
        expect(refused).toEqual([expect.objectContaining({ severity: 'error', target: join(root, 'web') })])
        expect(guidance).toContainEqual(expect.objectContaining({ code: 'PULL_CHECK_REFUSED', text: expect.stringContaining(`sh scan.sh ${join(root, 'web')} ${before.web} ${fetched.web}`) }))
        for (const part of ['web', fetched.web, 'status 3', 'config.js: hidden code', 'api_key=[redacted]']) expect(refused[0]!.message).toContain(part)
        // The path and both ids, whole, from the cockpit root; the checkout that was up to date ran nothing.
        for (const slug of ['api', 'web', 'jobs', 'mail'] as const) expect(await readFile(join(cockpit, `calls.${slug}`), 'utf8')).toBe(`3\n${join(root, slug)}\n${before[slug]}\n${fetched[slug]}\n`)
        expect(await readFile(join(cockpit, 'calls'), 'utf8')).toBe(`${cockpit}\n`.repeat(4))
    })

    it('refuses a commit whose check does not finish or cannot start', async () => {
        const { root, cockpit, configPath } = await estate([['api', []]], pullCheck(['sh', 'scan.sh'], 1))
        const before = git(join(root, 'api'), 'rev-parse', 'HEAD')
        await publish(root, 'api', 'a.txt', 'a\n')
        await writeFile(join(cockpit, 'scan.sh'), 'exec sleep 30\n')
        const refusal = async () => (await runPull({ configPath, env }, deps)).diagnostics.map(({ code, message }) => [code, message])
        expect(await refusal()).toEqual([['PULL_CHECK_REFUSED', expect.stringContaining('did not finish within 1 second')]])
        await writeFile(configPath, (await readFile(configPath, 'utf8')).replace('"sh"', '"cockpit-synthetic-missing"'))
        expect(await refusal()).toEqual([['PULL_CHECK_REFUSED', expect.stringContaining('could not be started')]])
        expect(git(join(root, 'api'), 'rev-parse', 'HEAD')).toBe(before)
        // A skip whose remedy brings the commit in by hand puts the check in front of it.
        await commit(join(root, 'api'), 'LOCAL.md', 'local\n', 'Local change')
        const row = async () => ((await runPull({ configPath, env }, deps)).result as { repositories: unknown[] }).repositories[1]
        expect(await row()).toMatchObject({ state: 'skipped', fix: expect.stringMatching(/scan\.sh .*only if it exits 0.* rebase [a-f0-9]{40}/) })
        // Where cockpit does not fetch, the person reads the fetched commit's id once, for the check and the merge alike.
        git(join(root, 'api'), 'config', 'core.sshCommand', 'false')
        expect(await row()).toMatchObject({ state: 'skipped', fix: expect.stringMatching(/ fetch, then .* rev-parse .*scan\.sh .* '<commit>'.*only if it exits 0 .* merge --ff-only '<commit>'/) })
    })

    it('starts a script named by its path in the cockpit, and quotes only whole lines of what it wrote', async () => {
        const { root, cockpit, configPath } = await estate([['api', []]], pullCheck(['./scripts/scan.sh']))
        const to = await publish(root, 'api', 'a.txt', 'a\n')
        await mkdir(join(cockpit, 'scripts'))
        // The end of the unfinished second line alone would be a value whose field name was cut off.
        await writeFile(join(cockpit, 'scripts/scan.sh'), '#!/bin/sh\necho "config.js: hidden code"\nprintf "api_key=%05000d" 7 >&2\nexit 3\n')
        await chmod(join(cockpit, 'scripts/scan.sh'), 0o755)
        const row = async () => ((await runPull({ configPath, env }, deps)).result as { repositories: unknown[] }).repositories[1]
        expect(await row()).toMatchObject({ state: 'refused', to, reason: 'it exited with status 3', output: 'config.js: hidden code' })

        await writeFile(join(root, 'scan.sh'), '#!/bin/sh\n')
        await chmod(join(root, 'scan.sh'), 0o755)
        await writeFile(configPath, (await readFile(configPath, 'utf8')).replace('./scripts/scan.sh', '../scan.sh'))
        expect(await row()).toMatchObject({ state: 'refused', reason: expect.stringContaining('outside the cockpit') })
    })

    it('checks the cockpit too, and judges every sibling with the script that stood before the cockpit moved', async () => {
        const { root, cockpit, configPath } = await estate([['web', []]], pullCheck(['sh', 'scan.sh']))
        await writeFile(join(cockpit, 'scan.sh'), 'case "$1" in */web) exit 1 ;; esac\n')
        git(root, 'init', '--quiet', '--bare', 'cockpit.git')
        git(cockpit, 'init', '--quiet')
        git(cockpit, 'add', 'scan.sh', 'cockpit.toml')
        git(cockpit, 'commit', '--quiet', '-m', 'Configuration')
        git(cockpit, 'remote', 'add', 'origin', join(root, 'cockpit.git'))
        git(cockpit, 'push', '--quiet', '-u', 'origin', 'main')
        await publish(root, 'web', 'a.txt', 'a\n')
        // The update replaces the script with one that passes web and refuses the cockpit.
        await publish(root, 'cockpit', 'scan.sh', 'case "$1" in */cockpit) exit 1 ;; esac\n')
        const states = async () => ((await runPull({ configPath, env }, deps)).result as { repositories: { label: string; state: string }[] }).repositories.map(({ label, state }) => [label, state])
        expect(await states()).toEqual([['cockpit', 'advanced'], ['web', 'refused']])
        await publish(root, 'cockpit', 'b.txt', 'b\n')
        expect(await states()).toEqual([['cockpit', 'refused'], ['web', 'advanced']])
    })

    it('pulls nothing while an edit that adds, drops or changes the check waits for a person', async () => {
        const { root, cockpit, configPath } = await estate([['api', []]], pullCheck(['sh', 'scan.sh']))
        const before = git(join(root, 'api'), 'rev-parse', 'HEAD')
        await publish(root, 'api', 'a.txt', 'a\n')
        const synced = await readFile(configPath, 'utf8')
        // What sync leaves for the configuration it generated the guards from.
        const identity = Object.fromEntries(['rootInode', 'configInode', 'overlaysSha256', 'node', 'nodeSha256', 'nodeFingerprint', 'nodeStat', 'module', 'moduleSha256'].map(key => [key, 'synthetic']))
        await mkdir(join(cockpit, GUARD_LOCAL_PATHS.directory), { recursive: true })
        await mkdir(join(cockpit, GUARD_SCRIPT_PATH, '..'), { recursive: true })
        const generatedFrom = async (config: string) => {
            await writeFile(join(cockpit, GUARD_LOCAL_PATHS.identity), encodeGuardLocalIdentity({ ...identity, root: cockpit, configPath, configSha256: sha256Hex(Buffer.from(config)) } as never))
            await writeFile(join(cockpit, GUARD_LOCAL_PATHS.generatedConfig), config)
            await writeFile(join(cockpit, GUARD_SCRIPT_PATH), '#!/bin/sh\n')
            expect(await writeGuardRecord(cockpit)).toEqual({ kind: 'complete' })
        }
        await writeFile(join(cockpit, 'scan.sh'), 'touch check-ran\n')

        const unchecked = synced.replace(/\[pull\][^]*$/, '')
        for (const [from, edit, field] of [[unchecked, synced, 'pull'], [synced, unchecked, 'pull'],
            [synced, synced.replace('"scan.sh"', '"-c", "touch check-ran"'), 'pull.check.argv']] as const) {
            await generatedFrom(from)
            await writeFile(configPath, edit)
            expect(await runPull({ configPath, env }, deps)).toMatchObject({ status: 2, result: null,
                diagnostics: [{ code: 'GUARD_CONFIG_WIDENED', message: expect.stringMatching(new RegExp(`\\(${field}\\).*nothing was pulled`)) }] })
        }
        // An edit that cannot be compared may have removed a check, whatever cockpit.toml declares now.
        await generatedFrom(synced)
        await rm(join(cockpit, GUARD_LOCAL_PATHS.generatedConfig))
        await writeFile(configPath, unchecked)
        expect(await runPull({ configPath, env }, deps)).toMatchObject({ status: 2, result: null,
            diagnostics: [{ code: 'GUARD_CONFIG_WIDENED', message: expect.stringMatching(/cannot be shown.*nothing was pulled/) }] })
        await generatedFrom(synced)
        expect(await exists(join(cockpit, 'check-ran'))).toBe(false)
        expect(git(join(root, 'api'), 'rev-parse', 'HEAD')).toBe(before)
        // Any other edit waiting for a person leaves pull as it was.
        await writeFile(configPath, synced.replace('compose_files = ["compose.yml"]', 'compose_files = ["compose.yml", "extra.yml"]'))
        expect(await runPull({ configPath, env }, deps)).toMatchObject({ status: 0 })
        expect(git(join(root, 'api'), 'rev-parse', 'HEAD')).not.toBe(before)
    })
})

describe('git runner', () => {
    it('does not run an fsmonitor command or hook the repository configuration names', async () => {
        const root = await realpath(await mkdtemp(join(tmpdir(), 'cockpit-runner-')))
        roots.push(root)
        git(root, 'init', '--quiet')
        await commit(root, 'a.txt', 'a\n', 'Initial')
        const marker = join(root, 'monitor-ran')
        const monitor = join(root, 'monitor.sh')
        await writeFile(monitor, `#!/bin/sh\ntouch ${marker}\n`)
        await chmod(monitor, 0o755)
        git(root, 'config', 'core.fsmonitor', monitor)
        const runner = await createGitRunner(env, executeProbe)
        if ('unavailable' in runner) throw new Error(runner.unavailable)

        const status = await runner.run(root, 'test:status', ['status', '--porcelain'])

        expect(status.kind).toBe('complete')
        expect(await exists(marker)).toBe(false)
    })

    it('reports a checkout whose repository cannot be resolved under its label instead of dropping it', async () => {
        const { root, configPath } = await estate([['api', []]])
        const loop = join(root, 'loop')
        await symlink(loop, loop)
        // Git names a toplevel the filesystem cannot resolve, which a real repository does not produce on demand.
        const bin = join(root, 'bin')
        await mkdir(bin)
        const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
        await writeFile(join(bin, 'git'), `#!/bin/sh\ncase " $* " in *" -C ${join(root, 'api')} "*" rev-parse "*) echo "${loop}"; exit 0 ;; esac\nexec "${realGit}" "$@"\n`, { mode: 0o755 })

        const pulled = await runPull({ configPath, env: { ...env, PATH: `${bin}:${process.env.PATH}` } }, deps)

        const rows = (pulled.result as { repositories: { label: string; state: string; reason?: string }[] }).repositories
        expect(rows.find(row => row.label === 'api')).toMatchObject({ state: 'skipped', reason: expect.stringContaining(`${loop} could not be resolved`) })
        expect(pulled.diagnostics).toEqual([expect.objectContaining({ code: 'PULL_SKIPPED', target: join(root, 'api'), message: expect.stringMatching(/^api at /) })])
    })
})

describe('stale stack inputs', () => {
    it('watches the lockfile a row names for the sibling\'s toolchain beside the common names, one that appears after the stack came up included', async () => {
        const { root, cockpit, configPath } = await estate([['app', ['toolchain = "node"']], ['api', []]],
            ['install_policies = [{ toolchain = "node", lockfile = "web/package-lock.json" }]'])
        const { config } = await servedBy(cockpit, configPath)
        const served = async () => (await servedBy(cockpit, configPath)).siblings
        await writeFile(join(root, 'app', 'package-lock.json'), '{}\n')
        expect(await recordStackInputs(cockpit, config, await served(), { keepExisting: false })).toEqual([])
        for (const sibling of ['app', 'api']) {
            await mkdir(join(root, sibling, 'web'), { recursive: true })
            await writeFile(join(root, sibling, 'web/package-lock.json'), '{}\n')
        }
        await writeFile(join(root, 'app', 'package-lock.json'), '{"lockfileVersion":3}\n')
        expect(await staleStackDiagnostics(cockpit, await served())).toEqual([expect.objectContaining({ code: 'STACK_INPUTS_CHANGED', target: 'sibling:app',
            message: expect.stringContaining('web/package-lock.json (environment.install_policies) was created') })])
        // A row adds a lockfile; the root one is still watched.
        expect((await staleStackDiagnostics(cockpit, await served()))[0]!.message).toContain('package-lock.json (common lockfile names) changed')
    })

    it('warns when a lockfile, a declared rebuild input or the served checkout changes behind a running stack', async () => {
        const { root, cockpit, configPath } = await estate([['app', ['toolchain = "node"', 'rebuild_inputs = ["db/migrations"]']]])
        const app = join(root, 'app')
        await writeFile(join(app, 'package-lock.json'), '{"lockfileVersion":3}\n')
        await mkdir(join(app, 'db', 'migrations'), { recursive: true })
        await writeFile(join(app, 'db', 'migrations', '001.sql'), 'create table t (id int);\n')
        const { config } = await servedBy(cockpit, configPath)
        const served = async () => (await servedBy(cockpit, configPath)).siblings

        expect(await recordStackInputs(cockpit, config, await served(), { keepExisting: false })).toEqual([])
        expect(await staleStackDiagnostics(cockpit, await served())).toEqual([])

        await writeFile(join(app, 'package-lock.json'), '{"lockfileVersion":3,"packages":{}}\n')
        await writeFile(join(app, 'db', 'migrations', '002.sql'), 'alter table t add column name text;\n')
        // A resumed stack restarted nothing, so the record of its start stays.
        await recordStackInputs(cockpit, config, await served(), { keepExisting: true })
        const [stale] = await staleStackDiagnostics(cockpit, await served())
        expect(stale).toMatchObject({ code: 'STACK_INPUTS_CHANGED', severity: 'warning', target: 'sibling:app' })
        expect(stale!.message).toContain('package-lock.json (common lockfile names) changed')
        expect(stale!.message).toContain('db/migrations (rebuild_inputs) changed')
        expect(stale!.fix).toContain('./node_modules/@b00dea/cockpit/bin/cockpit.mjs down')

        await recordStackInputs(cockpit, config, await served(), { keepExisting: false })
        expect(await staleStackDiagnostics(cockpit, await served())).toEqual([])
        const worktree = join(app, '.worktrees', 'feature')
        git(app, 'worktree', 'add', '--quiet', '-b', 'feature', worktree)
        expect(await runUse({ configPath, slug: 'app', checkout: worktree, clear: false, env }, deps)).toMatchObject({ status: 0,
            diagnostics: [{ code: 'STACK_INPUTS_CHANGED', message: expect.stringContaining(`it is now served from ${worktree}`) }] })

        expect(await forgetStackInputs(cockpit)).toEqual([])
        expect(await staleStackDiagnostics(cockpit, await served())).toEqual([])
    })
})
