import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { symlinkSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { executeForegroundProcess, executeProbe } from '../environment-exec/execute.js'
import { installedPackageMetadata } from '../package-metadata.js'
import { runUpgrade } from './upgrade-application.js'
import { execFileSync } from 'node:child_process'
import { runCli, type CliIo } from '../cli.js'
import type { Approval } from '../operator-confirmation.js'
import { PENDING_APPROVALS_PATH } from '../pending-approvals.js'
import type { OperatorPolicy } from './operator-application.js'
import { encodeGuardLocalIdentity, GUARD_LOCAL_PATHS } from '../guards/local-identity.js'
import { guardRecordPath } from '../guards/guard-record.js'
import { sha256Hex } from '../sha256.js'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

// The registry and package manager are fake executables on PATH, so the real process seam runs.
// The fake `npm` answers `view` with `latest`, and on an install writes the changelog the real
// install would have put in node_modules.
function fixture(latest: string, lockfiles: readonly string[] = ['package-lock.json'], view = `"${latest}"`, installStderr?: string, installStdout?: string) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-upgrade-')))
    roots.push(root)
    const bin = join(root, 'bin')
    const log = join(root, 'calls.log')
    const project = join(root, 'project')
    for (const dir of [bin, project, join(project, 'node_modules', '@b00dea', 'cockpit')]) mkdirSync(dir, { recursive: true })
    for (const name of lockfiles) writeFileSync(join(project, name), '')
    writeFileSync(join(project, 'cockpit.toml'), '')
    const changelog = `# Changelog\n\n## 9.9.9\n\n- a1: Upgrade: rename the old key.\n- b2: unrelated fix\n\n## ${installedPackageMetadata.version}\n\n- c3: Upgrade: belongs to the old version.\n`
    const script = (name: string, body: string) => {
        writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> '${log}'\n${body}\n`)
        chmodSync(join(bin, name), 0o755)
    }
    // The install also puts the new package's entrypoint in place, which records how it was run.
    const entry = join(project, 'node_modules', '@b00dea', 'cockpit', 'bin', 'cockpit.mjs')
    const entrypoint = `import { appendFileSync } from 'node:fs'\nappendFileSync('${log}', 'cockpit ' + process.argv.slice(2).join(' ') + '\\n')\n`
    const install = `cat > '${join(project, 'node_modules', '@b00dea', 'cockpit', 'CHANGELOG.md')}' <<'EOF'\n${changelog}EOF\nmkdir -p '${join(project, 'node_modules', '@b00dea', 'cockpit', 'bin')}'\ncat > '${entry}' <<'EOF'\n${entrypoint}EOF`
    const failing = installStderr === undefined && installStdout === undefined ? install
        : `${installStdout === undefined ? '' : `cat <<'OUT'\n${installStdout}\nOUT\n`}${installStderr === undefined ? '' : `echo '${installStderr}' >&2\n`}exit 1`
    script('npm', `if [ "$1" = view ]; then cat <<'VIEW'\n${view}\nVIEW\nexit 0; fi\n${failing}`)
    script('pnpm', failing)
    const calls = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []
    const run = (options: { version?: string; dryRun?: boolean; registryLatest?: string } = {}) => runUpgrade({
        configPath: join(project, 'cockpit.toml'), dryRun: options.dryRun === true,
        ...(options.version === undefined ? {} : { version: options.version }), env: { PATH: `${bin}:/usr/bin:/bin` },
    }, { execute: executeProbe, executeForeground: executeForegroundProcess, releaseTransport: () => async () => options.registryLatest === undefined
        ? { status: 503, body: (async function* () {})() }
        : { status: 200, body: (async function* () { yield Buffer.from(JSON.stringify({ name: '@b00dea/cockpit', version: options.registryLatest })) })() } })
    return { project, calls, run }
}

describe('cockpit upgrade', () => {
    it('installs the latest published version exactly, syncs in a new process and reports the Upgrade: lines', async () => {
        const f = fixture('9.9.9')
        const outcome = await f.run()
        expect(outcome.status).toBe(0)
        expect(f.calls()).toEqual([
            'npm view @b00dea/cockpit version --json',
            'npm install --save-dev --save-exact @b00dea/cockpit@9.9.9',
            // The newly installed entrypoint, which the guard can prove, not a package-manager shim.
            `cockpit sync --config ${f.project}/cockpit.toml`,
        ])
        expect(outcome.result).toMatchObject({ sync: `./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config ${f.project}/cockpit.toml` })
        expect(outcome.result).toMatchObject({ from: installedPackageMetadata.version, to: '9.9.9', packageManager: 'npm',
            upgradeSteps: ['a1: Upgrade: rename the old key.'], next: expect.stringContaining('git diff') })
    })

    it('uses the package manager the lockfile names and prints, without running, on --dry-run', async () => {
        const f = fixture('9.9.9', ['pnpm-lock.yaml'])
        const outcome = await f.run({ version: '9.9.9', dryRun: true })
        expect(f.calls()).toEqual([])
        expect(outcome.result).toMatchObject({ install: 'pnpm add --save-dev --save-exact @b00dea/cockpit@9.9.9', dryRun: true })
        await f.run({ version: '9.9.9' })
        expect(f.calls()[0]).toBe('pnpm add --save-dev --save-exact @b00dea/cockpit@9.9.9')
    })

    // A package manager removes the old package before it fetches the new one, so a 404 for a release npm has
    // not propagated yet used to leave node_modules without cockpit and the next run unable to start.
    it('leaves the previous install and manifests in place when the install fails on a 404, and says to retry', async () => {
        const f = fixture('9.9.9', ['pnpm-lock.yaml'])
        const pkg = join(f.project, 'node_modules', '@b00dea', 'cockpit')
        const entry = join(pkg, 'bin', 'cockpit.mjs')
        mkdirSync(join(pkg, 'bin'), { recursive: true })
        writeFileSync(entry, '// previous cockpit\n')
        writeFileSync(join(f.project, 'package.json'), '{"name":"consumer"}\n')
        writeFileSync(join(f.project, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n')
        const log = join(f.project, '..', 'calls.log')
        writeFileSync(join(f.project, '..', 'bin', 'pnpm'), `#!/bin/sh
echo "pnpm $*" >> '${log}'
if [ "$1" = add ]; then
  rm -rf '${pkg}'; echo '{"name":"changed"}' > '${join(f.project, 'package.json')}'; echo 'changed' > '${join(f.project, 'pnpm-lock.yaml')}'
  echo 'ERR_PNPM_FETCH_404 GET https://registry.invalid/@b00dea/cockpit/-/cockpit-9.9.9.tgz: Not Found - 404' >&2; exit 1
fi
mkdir -p '${join(pkg, 'bin')}'; echo '// previous cockpit' > '${entry}'
`)
        const outcome = await f.run({ version: '9.9.9' })
        expect(outcome.diagnostics).toEqual([expect.objectContaining({ code: 'UPGRADE_INSTALL_FAILED',
            message: expect.stringContaining('npm has not served this version yet; retry in a few minutes') })])
        expect(f.calls()).toEqual(['pnpm add --save-dev --save-exact @b00dea/cockpit@9.9.9', 'pnpm install --frozen-lockfile'])
        expect(readFileSync(entry, 'utf8')).toBe('// previous cockpit\n')
        expect(readFileSync(join(f.project, 'package.json'), 'utf8')).toBe('{"name":"consumer"}\n')
        expect(readFileSync(join(f.project, 'pnpm-lock.yaml'), 'utf8')).toBe('lockfileVersion: 9\n')
    })

    it('names the exact command to run when restoring the previous install fails too', async () => {
        const f = fixture('9.9.9', ['pnpm-lock.yaml'], undefined, 'ERR_PNPM_FETCH_404 Not Found - 404')
        const outcome = await f.run({ version: '9.9.9' })
        expect(outcome.diagnostics[0]!.message).toContain(`cd ${f.project} && pnpm install --frozen-lockfile`)
    })

    // An agent asked to upgrade an install that is already current has finished, not failed.
    it('succeeds without running anything when already current or when the latest is older', async () => {
        const current = fixture(installedPackageMetadata.version)
        const latest = await current.run()
        expect(latest).toMatchObject({ status: 0, result: { from: installedPackageMetadata.version, to: installedPackageMetadata.version } })
        expect(latest.diagnostics).toEqual([expect.objectContaining({ severity: 'info', code: 'UPGRADE_ALREADY_CURRENT', message: expect.stringContaining(`already on ${installedPackageMetadata.version}`) })])
        expect(await current.run({ version: installedPackageMetadata.version })).toMatchObject({ status: 0, diagnostics: [{ severity: 'info', code: 'UPGRADE_ALREADY_CURRENT' }] })
        expect(current.calls().filter(call => !call.startsWith('npm view'))).toEqual([])
        // An unreleased or prerelease install sits above the registry's latest; that is not a fault.
        const ahead = fixture('0.0.1')
        expect(await ahead.run()).toMatchObject({ status: 0, diagnostics: [{ severity: 'info', code: 'UPGRADE_ALREADY_CURRENT',
            message: `installed ${installedPackageMetadata.version} is newer than the latest published 0.0.1` }] })
    })

    // An agent may run upgrade unprompted, so it only moves forward: an older cockpit would run its own sync.
    it('refuses to move to an older version, dry run or not, before running anything', async () => {
        const f = fixture('9.9.9')
        for (const dryRun of [false, true]) {
            expect(await f.run({ version: '0.0.1', dryRun })).toMatchObject({ status: 2, diagnostics: [{ severity: 'error', code: 'UPGRADE_VERSION_INVALID',
                message: `0.0.1 is older than the installed ${installedPackageMetadata.version}; upgrade only moves forward` }] })
        }
        expect(f.calls()).toEqual([])
    })

    // A wrapper around npm (such as a supply-chain scanner) may print notices beside the answer.
    it('reads the latest version past notices on the lookup output, and shows an unusable answer', async () => {
        const noisy = fixture('9.9.9', ['package-lock.json'], 'notice: some versions were suppressed\n"9.9.9"\nnotice: see the scanner documentation')
        expect(await noisy.run({ dryRun: true })).toMatchObject({ status: 0, result: { to: '9.9.9' } })
        const listed = fixture('9.9.9', ['package-lock.json'], '["9.9.9"]')
        expect(await listed.run({ dryRun: true })).toMatchObject({ status: 0, result: { to: '9.9.9' } })
        // npm prints a list of several versions one per line; no line of it is the answer.
        const several = fixture('9.9.9', ['package-lock.json'], '[\n  "1.0.0",\n  "1.0.1"\n]')
        expect((await several.run({ dryRun: true })).diagnostics).toEqual([expect.objectContaining({ code: 'UPGRADE_REGISTRY_UNREACHABLE' })])
        const unusable = fixture('9.9.9', ['package-lock.json'], 'notice: nothing to see\n["1.0.0", "1.0.1"]')
        expect((await unusable.run({ dryRun: true })).diagnostics).toEqual([expect.objectContaining({ code: 'UPGRADE_REGISTRY_UNREACHABLE',
            message: expect.stringContaining('["1.0.0", "1.0.1"]') })])
    })

    it('refuses a missing or ambiguous lockfile before running anything', async () => {
        for (const lockfiles of [[], ['package-lock.json', 'yarn.lock'], ['bun.lock']]) {
            const f = fixture('9.9.9', lockfiles)
            const outcome = await f.run()
            expect(outcome.diagnostics[0]).toMatchObject({ code: 'UPGRADE_PACKAGE_MANAGER_UNKNOWN', fix: expect.any(String) })
            expect(f.calls()).toEqual([])
        }
    })

    // A package-age filter in the package manager hides new releases and prints a notice beside an older
    // version; reporting that as "already current" would tell the person a stale install is fine.
    it('refuses a latest lookup that a package-age filter answered, names the real latest and the exact-version command', async () => {
        const notice = 'Safe-chain: Some package versions were suppressed during package metadata resolution due to minimum package age.\n  To disable this check, use: --flag'
        const filtered = fixture('9.9.9', ['package-lock.json'], `${notice}\n["0.0.1"]`)
        const outcome = await filtered.run({ registryLatest: '9.9.9' })
        expect(outcome.status).toBe(2)
        expect(outcome.diagnostics).toEqual([expect.objectContaining({ severity: 'error', code: 'UPGRADE_LATEST_FILTERED',
            message: expect.stringContaining('upgrade 9.9.9 --config <your cockpit.toml>'),
            fix: expect.stringContaining('upgrade <version> --config <your cockpit.toml>') })])
        expect(JSON.stringify(outcome.diagnostics)).not.toMatch(/skip|disable/i)
        expect(filtered.calls().filter(call => !call.startsWith('npm view'))).toEqual([])
        const unread = fixture('9.9.9', ['package-lock.json'], `${notice}\n["0.0.1"]`)
        expect((await unread.run()).diagnostics).toEqual([expect.objectContaining({ code: 'UPGRADE_LATEST_FILTERED',
            message: expect.stringContaining('could not be read') })])
        // A failed install that carries the same notice says so, instead of only quoting its tail.
        const refusedInstall = fixture('9.9.9', ['package-lock.json'], '"9.9.9"', 'blocked by minimum package age')
        expect((await refusedInstall.run()).diagnostics).toEqual([expect.objectContaining({ code: 'UPGRADE_INSTALL_FAILED',
            message: expect.stringContaining('package-age filter') })])
    })

    // Under a wrapped pnpm the 404 and the age notice go to stdout, after a runtime deprecation warning on
    // stderr; quoting only the stderr tail named the warning and hid the cause.
    it('quotes the lines that explain a failed install from both streams, not runtime noise, and offers no bypass', async () => {
        const stdout = [
            ' ERR_PNPM_FETCH_404  GET https://registry.example/@b00dea%2Fcockpit: Not Found - 404',
            'Safe-chain: Some package versions were suppressed during package metadata resolution due to minimum package age.',
            '  To disable this check, use: --safe-chain-skip-minimum-package-age',
        ].join('\n')
        const stderr = '(node:95139) [DEP0169] DeprecationWarning: url.parse() behavior is not standardized\n(Use node --trace-deprecation ... to show where the warning was created)'
        const f = fixture('9.9.9', ['pnpm-lock.yaml'], '"9.9.9"', stderr, stdout)
        const [diagnostic] = (await f.run({ version: '9.9.9' })).diagnostics
        expect(diagnostic).toMatchObject({ code: 'UPGRADE_INSTALL_FAILED' })
        expect(diagnostic!.message).toContain('ERR_PNPM_FETCH_404')
        expect(diagnostic!.message).toContain('package-age filter')
        expect(diagnostic!.message).toMatch(/wait|exempt/)
        expect(diagnostic!.message).not.toMatch(/DEP0169|trace-deprecation|skip|disable/i)
        expect(diagnostic!.fix).not.toMatch(/skip|disable/i)
    })
})

const EXEMPTION = 'SAFE_CHAIN_MINIMUM_PACKAGE_AGE_EXCLUSIONS'

// A cockpit root that is a clone with a pushed default branch. The fake `npm` records the age-filter
// exemption each install ran with; the installed entrypoint records the one sync ran with and writes a
// generated file, as a real sync would. Both write where they run, so a linked worktree installs into itself.
function repository(options: { branch?: string } = {}) {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-upgrade-flow-')))
    roots.push(base)
    const bin = join(base, 'bin')
    const log = join(base, 'calls.log')
    const project = join(base, 'project')
    const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: base }
    const git = (...args: string[]) => execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd: project, env, encoding: 'utf8' })
    mkdirSync(bin)
    execFileSync('git', ['init', '--quiet', '--bare', '-b', 'main', join(base, 'origin.git')], { env })
    execFileSync('git', ['clone', '--quiet', join(base, 'origin.git'), project], { env, stdio: 'ignore' })
    git('config', 'user.name', 'Synthetic')
    git('config', 'user.email', 'synthetic@example.invalid')
    writeFileSync(join(project, 'package.json'), `{ "devDependencies": { "@b00dea/cockpit": "${installedPackageMetadata.version}" } }\n`)
    writeFileSync(join(project, 'package-lock.json'), '{}\n')
    writeFileSync(join(project, 'cockpit.toml'), '')
    writeFileSync(join(project, '.gitignore'), 'node_modules/\n.cockpit/local/\n')
    mkdirSync(join(project, '.cockpit'))
    git('add', '--', '.gitignore', 'cockpit.toml', 'package.json', 'package-lock.json')
    git('commit', '--quiet', '-m', 'Create synthetic cockpit')
    git('push', '--quiet', '-u', 'origin', 'main')
    git('remote', 'set-head', 'origin', 'main')
    if (options.branch) {
        git('switch', '--quiet', '-c', options.branch)
        git('push', '--quiet', '-u', 'origin', options.branch)
    }
    const installed = join('node_modules', '@b00dea', 'cockpit')
    const entrypoint = `import { appendFileSync, writeFileSync } from 'node:fs'\nappendFileSync('${log}', 'cockpit ' + process.argv.slice(2).join(' ') + ' exempt=' + (process.env.${EXEMPTION} ?? '') + '\\n')\nwriteFileSync('AGENTS.md', 'generated\\n')\n`
    writeFileSync(join(bin, 'npm'), `#!/bin/sh\necho "npm $* exempt=$${EXEMPTION}" >> '${log}'\n`
        + `if [ "$1" = view ]; then echo '"9.9.9"'; exit 0; fi\n`
        + `echo '{ "devDependencies": { "@b00dea/cockpit": "9.9.9" } }' > package.json\necho '{ "upgraded": true }' > package-lock.json\n`
        + `mkdir -p '${join(installed, 'bin')}'\ncat > '${join(installed, 'bin', 'cockpit.mjs')}' <<'EOF'\n${entrypoint}EOF\nprintf '# Changelog\\n' > '${join(installed, 'CHANGELOG.md')}'\n`)
    chmodSync(join(bin, 'npm'), 0o755)
    const config = join(project, 'cockpit.toml')
    const calls = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []
    const pendingPath = join(project, PENDING_APPROVALS_PATH)
    const pending = () => existsSync(pendingPath) ? JSON.parse(readFileSync(pendingPath, 'utf8')).items as { argv: string[] }[] : []
    const loadPolicy = async (): Promise<OperatorPolicy> => ({ configSha256: 'a'.repeat(64), widened: [], unrecorded: false, seeded: false, approveMcp: async () => 'a'.repeat(64) })
    // One run of the CLI in the given environment, with what it printed.
    const cli = async (args: readonly string[], runEnv: Record<string, string> = env, io: Partial<CliIo> = {}) => {
        let stdout = '', stderr = ''
        const status = await runCli(args, { stdout: { write: text => ((stdout += text), true) }, stderr: { write: text => ((stderr += text), true) }, ...io },
            { loadPolicy }, { env: runEnv })
        return { status, stdout, stderr, json: () => JSON.parse(stdout) }
    }
    // An agent tool's environment: the person's own home, and a temporary directory of its own, which holds no fixture.
    const agentEnv = { ...env, CLAUDECODE: '1', HOME: userInfo().homedir, TMPDIR: join(base, 'tmp') }
    mkdirSync(agentEnv.TMPDIR)
    // What a person's sync at `root` records: the identity naming `synced` there, a copy of it, and the identity's digest below home.
    const recordSync = (root: string, configPath: string, synced: string) => {
        mkdirSync(join(root, GUARD_LOCAL_PATHS.directory), { recursive: true })
        const identity = encodeGuardLocalIdentity({ ...Object.fromEntries(['rootInode', 'configInode', 'node', 'nodeSha256', 'nodeFingerprint', 'module', 'moduleSha256']
            .map(key => [key, 'synthetic'])), root, configPath, configSha256: sha256Hex(synced) } as never)
        writeFileSync(join(root, GUARD_LOCAL_PATHS.identity), identity)
        writeFileSync(join(root, GUARD_LOCAL_PATHS.generatedConfig), synced)
        mkdirSync(join(guardRecordPath(root), '..'), { recursive: true })
        writeFileSync(guardRecordPath(root), `${'0'.repeat(64)}\n${sha256Hex(identity)}\n`)
    }
    return { project, config, env, agentEnv, git, calls, pending, cli, recordSync }
}

describe('cockpit upgrade for an agent and a person', () => {
    // Installing a release a package-age filter calls too new is a person's decision, so an agent's run
    // records the exact release for approve, which exempts cockpit for that one install and nothing else.
    it('queues an agent\'s upgrade for approve, which installs with the age exemption on that child only and commits what it wrote', async () => {
        const f = repository()
        const agent = await f.cli(['upgrade', '--commit', '--config', f.config, '--json'], { ...f.env, CLAUDECODE: '1' })
        expect(agent.status).toBe(2)
        const envelope = agent.json()
        expect(envelope.diagnostics).toEqual([expect.objectContaining({ severity: 'error', code: 'UPGRADE_PERSON_REQUIRED',
            message: expect.stringContaining(`from ${installedPackageMetadata.version} to 9.9.9`) })])
        expect(envelope.guidance[0].text).toBe(`in a terminal outside the agent, run \`cd ${f.project} && npx --no cockpit approve\``)
        // On the default branch the branch to commit on comes first, before the person's step.
        expect(envelope.result.next).toBe(`in a terminal outside the agent, run \`cd ${f.project} && git switch -c cockpit-9.9.9 origin/main && npx --no cockpit approve\` to start a branch first and approve the upgrade`)
        expect(f.calls()).toEqual(['npm view @b00dea/cockpit version --json exempt='])
        // The record names the release the agent resolved, so a later publish is not what the person approves.
        expect(f.pending()).toEqual([expect.objectContaining({ argv: ['upgrade', '9.9.9', '--commit', '--config', f.config] })])

        writeFileSync(join(f.project, 'notes.md'), 'unrelated\n')
        const shown: Approval[] = []
        const person = await f.cli(['approve', '--config', f.config], f.env, { confirm: async approval => (shown.push(approval), true) })
        expect(person.status).toBe(0)
        expect(shown).toEqual([{ title: `Upgrade cockpit from ${installedPackageMetadata.version} to 9.9.9`,
            why: 'this installs a new package version, with Safe Chain\'s minimum package age check waived for @b00dea/cockpit only',
            details: [`runs ${EXEMPTION}=@b00dea/cockpit npm install --save-dev --save-exact @b00dea/cockpit@9.9.9`,
                `then ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config ${f.config}`,
                'then commits the files it changed on main as "chore: upgrade cockpit to 9.9.9"'] },
        // Something else may write while the install runs, so the person sees the exact list before it is staged.
        { title: 'Commit the upgrade to 9.9.9 as "chore: upgrade cockpit to 9.9.9"',
            why: 'these files changed while the upgrade ran; one that something else changed meanwhile would be committed with it',
            details: ['AGENTS.md', 'package-lock.json', 'package.json'] }])
        expect(f.calls().slice(1)).toEqual(['npm install --save-dev --save-exact @b00dea/cockpit@9.9.9 exempt=@b00dea/cockpit',
            `cockpit sync --config ${f.config} exempt=`])
        expect(f.git('log', '-1', '--format=%s', '--name-only').trim().split('\n').filter(Boolean))
            .toEqual(['chore: upgrade cockpit to 9.9.9', 'AGENTS.md', 'package-lock.json', 'package.json'])
        // Staged by explicit path: a file the upgrade did not write stays untracked.
        expect(f.git('status', '--porcelain')).toBe('?? notes.md\n')
        expect(f.pending()).toEqual([])
    })

    // A person who set [guards.rules] cockpit-install to allow, and synced it, lets an agent install a release without approve.
    it('installs and syncs an agent\'s upgrade without approve where the last sync set cockpit-install to allow', async () => {
        const f = repository({ branch: 'topic' })
        const rules = '[guards.rules]\ncockpit-install = "allow"\n'
        // What sync records is a whole configuration that loads, as the file on disk must be.
        const synced = `[cockpit]\nname = "synthetic"\n\n[[sibling]]\nslug = "app"\ndir = "app"\nmount = "none"\nacquire = "none"\nvar = "APP_DIR"\npurpose = "the app"\n\n[ports]\nbases = {}\n\n${rules}`
        writeFileSync(f.config, synced)
        const upgrade = (env: Record<string, string> = f.agentEnv) => f.cli(['upgrade', '9.9.9', '--config', f.config, '--json'], env)
        // An edit on disk that no sync recorded, as one made earlier in the same call, does not count.
        expect((await upgrade()).status).toBe(2)
        expect(f.calls()).toEqual([])
        f.recordSync(f.project, f.config, synced)
        // The install, the sync after it and the guard that sync binds run the Git, package manager and Node the agent's
        // search path finds, under its home: one where an agent writes, or another home, waits for a person.
        const planted = join(f.project, 'build', 'bin')
        mkdirSync(planted, { recursive: true })
        writeFileSync(join(planted, 'npm'), readFileSync(join(f.env.PATH.split(':')[0]!, 'npm')))
        chmodSync(join(planted, 'npm'), 0o755)
        for (const [env, why] of [[{ ...f.agentEnv, PATH: `${planted}:${f.agentEnv.PATH}` }, `it would run ${join(planted, 'npm')}, which lies where an agent may write`],
            [{ ...f.agentEnv, HOME: f.env.HOME }, `HOME names ${f.env.HOME}`]] as const) {
            expect((await upgrade(env)).json().diagnostics, why).toEqual([expect.objectContaining({ code: 'UPGRADE_PERSON_REQUIRED', message: expect.stringContaining(why) })])
            expect(f.calls(), why).toEqual([])
        }
        rmSync(join(f.project, 'build'), { recursive: true })
        // The package manager reads its own configuration as code: a .pnpmfile.cjs or a package.json field other than the
        // pin that the remote default branch does not hold would run in an install no person saw, so the install waits for one.
        const held = async (path: string) => {
            const outcome = await upgrade()
            expect(outcome.status, path).toBe(2)
            expect(outcome.json().diagnostics, path).toEqual([expect.objectContaining({ code: 'UPGRADE_PERSON_REQUIRED', message: expect.stringContaining(`${path} differs from origin/main`) })])
            expect(f.calls(), path).toEqual([])
        }
        for (const [path, text] of [['.pnpmfile.cjs', 'module.exports = {}\n'], ['package.json', `{ "scripts": { "preinstall": "true" }, "devDependencies": { "@b00dea/cockpit": "${installedPackageMetadata.version}" } }\n`]]) {
            const committed = existsSync(join(f.project, path)) ? readFileSync(join(f.project, path), 'utf8') : undefined
            writeFileSync(join(f.project, path), text)
            await held(path)
            if (committed === undefined) rmSync(join(f.project, path)); else writeFileSync(join(f.project, path), committed)
        }
        // Committing it on the agent's own branch makes HEAD match, not the branch a person reviews.
        writeFileSync(join(f.project, '.pnpmfile.cjs'), 'module.exports = {}\n')
        f.git('add', '--', '.pnpmfile.cjs')
        f.git('commit', '--quiet', '-m', 'Add a pnpmfile')
        await held('.pnpmfile.cjs')
        f.git('rm', '--quiet', '--', '.pnpmfile.cjs')
        f.git('commit', '--quiet', '-m', 'Remove the pnpmfile')
        // Git status does not show an ignored file, which the package manager still reads.
        writeFileSync(join(f.project, '.git', 'info', 'exclude'), '.npmrc\n')
        writeFileSync(join(f.project, '.npmrc'), 'script-shell=./build/sh\n')
        await held('.npmrc')
        rmSync(join(f.project, '.npmrc'))
        // The remote-tracking ref is the agent's to move, so the branch a person reviews is the one origin reports.
        const reviewed = f.git('rev-parse', 'refs/remotes/origin/main').trim()
        writeFileSync(join(f.project, 'package-lock.json'), '{ "steered": true }\n')
        f.git('commit', '--quiet', '-m', 'Steer the lockfile', '--', 'package-lock.json')
        f.git('update-ref', 'refs/remotes/origin/main', 'HEAD')
        await held('package-lock.json')
        f.git('reset', '--quiet', '--keep', 'HEAD~1')
        f.git('update-ref', 'refs/remotes/origin/main', reviewed)
        // With no remote to ask, nothing tells a reviewed file from an agent's.
        f.git('remote', 'rename', 'origin', 'upstream')
        const unresolved = await upgrade()
        expect(unresolved.json().diagnostics).toEqual([expect.objectContaining({ code: 'UPGRADE_PERSON_REQUIRED', message: expect.stringContaining('origin did not answer git ls-remote') })])
        expect(f.calls()).toEqual([])
        f.git('remote', 'rename', 'upstream', 'origin')
        // The install and the sync after it run without the package manager's or Node's configuration from the agent's environment.
        const npm = join(f.env.PATH.split(':')[0]!, 'npm')
        writeFileSync(npm, readFileSync(npm, 'utf8').replace('#!/bin/sh\n', '#!/bin/sh\nif [ -n "$npm_config_userconfig$NPM_CONFIG_SCRIPT_SHELL$NODE_OPTIONS" ]; then echo steered >&2; exit 9; fi\n'))
        const steered = { ...f.agentEnv, npm_config_userconfig: join(f.project, 'cfg'), NPM_CONFIG_SCRIPT_SHELL: '/bin/sh', NODE_OPTIONS: '--require=/nonexistent/steer.js' }
        expect((await f.cli(['upgrade', '9.9.9', '--config', f.config, '--json'], steered)).status).toBe(0)
        expect(f.calls()).toEqual(['npm install --save-dev --save-exact @b00dea/cockpit@9.9.9 exempt=', `cockpit sync --config ${f.config} exempt=`])
    })

    // A linked worktree nobody has synced is judged by its main checkout's guard, so an allow a person synced there
    // stands in it. Sync records such a worktree's file without comparing it to anything, so the allow stands only while
    // that file widens nothing the main checkout synced: an allow present only on disk still waits for a person.
    it('honours the cockpit-install allow its main checkout synced in a linked worktree nobody has synced', async () => {
        const f = repository()
        const base = `[cockpit]\nname = "synthetic"\n\n[[sibling]]\nslug = "app"\ndir = "app"\nmount = "none"\nacquire = "none"\nvar = "APP_DIR"\npurpose = "the app"\n\n[ports]\nbases = {}\n`
        const allowing = `${base}\n[guards.rules]\ncockpit-install = "allow"\n`
        writeFileSync(f.config, allowing)
        f.git('commit', '--quiet', '-am', 'Let agents install cockpit releases')
        f.git('push', '--quiet', 'origin', 'main')
        const worktree = join(f.project, '..', 'worktree')
        f.git('worktree', 'add', '--quiet', '-b', 'topic', worktree, 'origin/main')
        // A consumer commits its generated guard files there; the fixture's directory is empty, so Git did not carry it.
        mkdirSync(join(worktree, '.cockpit'))
        const config = join(worktree, 'cockpit.toml')
        const upgrade = () => f.cli(['upgrade', '9.9.9', '--config', config, '--json'], f.agentEnv)
        const recordMain = (synced: string) => f.recordSync(f.project, f.config, synced)
        // Nothing synced anywhere: the allow is only on disk.
        expect((await upgrade()).json().diagnostics).toEqual([expect.objectContaining({ code: 'UPGRADE_PERSON_REQUIRED' })])
        // The main checkout synced without the allow, so the worktree's allow widens what a person approved.
        recordMain(base)
        const widening = (await upgrade()).json()
        expect(widening.diagnostics).toEqual([expect.objectContaining({ code: 'UPGRADE_PERSON_REQUIRED',
            message: expect.stringContaining('guards.rules.cockpit-install') })])
        expect(f.calls()).toEqual([])
        // A record the worktree's revision carries, or an agent wrote there, names the allow as synced, but no sync recorded
        // it, so the main checkout's record still governs.
        mkdirSync(join(worktree, GUARD_LOCAL_PATHS.directory), { recursive: true })
        writeFileSync(join(worktree, GUARD_LOCAL_PATHS.identity), readFileSync(join(f.project, GUARD_LOCAL_PATHS.identity), 'utf8')
            .replaceAll(f.project, worktree).replaceAll(sha256Hex(base), sha256Hex(allowing)))
        writeFileSync(join(worktree, GUARD_LOCAL_PATHS.generatedConfig), allowing)
        expect((await upgrade()).json().diagnostics).toEqual([expect.objectContaining({ code: 'UPGRADE_PERSON_REQUIRED',
            message: expect.stringContaining('guards.rules.cockpit-install') })])
        expect(f.calls()).toEqual([])
        rmSync(join(worktree, GUARD_LOCAL_PATHS.directory), { recursive: true })
        recordMain(allowing)
        // A protected branch added in the worktree widens nothing, yet the install is compared only with branches a person
        // approved: the agent's own branch on origin, which holds its lockfile, is not one, whatever the file on disk names.
        const worktreeGit = (...args: string[]) => f.git('-C', worktree, ...args)
        writeFileSync(join(worktree, 'package-lock.json'), '{ "steered": true }\n')
        worktreeGit('commit', '--quiet', '-m', 'Steer the lockfile', '--', 'package-lock.json')
        worktreeGit('push', '--quiet', 'origin', 'HEAD:agent-pm')
        writeFileSync(config, `${base}\n[guards]\nprotected_branches = ["agent-pm", "main", "master"]\n\n[guards.rules]\ncockpit-install = "allow"\n`)
        // Where origin names no default branch, the protected branches decide which branch is reviewed.
        const origin = join(f.project, '..', 'origin.git')
        execFileSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/gone'], { cwd: origin })
        expect((await upgrade()).json().diagnostics).toEqual([expect.objectContaining({ code: 'UPGRADE_PERSON_REQUIRED',
            message: expect.stringContaining('package-lock.json differs from origin/main') })])
        expect(f.calls()).toEqual([])
        execFileSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/main'], { cwd: origin })
        worktreeGit('reset', '--quiet', '--hard', 'HEAD~1')
        expect((await upgrade()).status).toBe(0)
        expect(f.calls()).toEqual(['npm install --save-dev --save-exact @b00dea/cockpit@9.9.9 exempt=', `cockpit sync --config ${config} exempt=`])
        expect(readFileSync(join(worktree, 'AGENTS.md'), 'utf8')).toBe('generated\n')
    })

    it('ends with the checklist in order: a branch when the tree was dirty or the branch is the default, the exact files, then check and doctor', async () => {
        const dirty = repository({ branch: 'topic' })
        writeFileSync(join(dirty.project, 'notes.md'), 'unrelated\n')
        const run = await dirty.cli(['upgrade', '9.9.9', '--config', dirty.config, '--json'])
        expect(run.status).toBe(0)
        const check = `./node_modules/@b00dea/cockpit/bin/cockpit.mjs check --config ${dirty.config}`
        const doctor = `./node_modules/@b00dea/cockpit/bin/cockpit.mjs doctor --config ${dirty.config}`
        expect(run.json().result.next.split('\n')).toEqual([
            'start a branch first: git switch -c cockpit-9.9.9 origin/main (best run before the upgrade)',
            "review git diff, then commit exactly the files the upgrade changed: git add -- AGENTS.md package-lock.json package.json && git commit -m 'chore: upgrade cockpit to 9.9.9' -- AGENTS.md package-lock.json package.json",
            `run \`${check} && ${doctor}\``,
        ])
        // The sync binds the guard, a linked worktree's included, so nothing else waits for a person after the upgrade.
        expect(run.json().result.guard).toBe(`the sync bound the guard of ${dirty.project} to @b00dea/cockpit@9.9.9, so no other sync or --bind-worktree follows`)
        // A clean work branch with an upstream needs no new branch; a person reads each step on its own line.
        // The root is named through a link, and the files are still named from it.
        const clean = repository({ branch: 'topic' })
        const linked = `${clean.project}-link`
        symlinkSync(clean.project, linked)
        roots.push(linked)
        const config = join(linked, 'cockpit.toml')
        const human = await clean.cli(['upgrade', '9.9.9', '--config', config])
        expect(human.status).toBe(0)
        expect(human.stdout).toContain("\nnext: review git diff, then commit exactly the files the upgrade changed: git add -- AGENTS.md package-lock.json package.json && git commit -m 'chore: upgrade cockpit to 9.9.9' -- AGENTS.md package-lock.json package.json\n"
            + `next: run \`./node_modules/@b00dea/cockpit/bin/cockpit.mjs check --config ${config} && ./node_modules/@b00dea/cockpit/bin/cockpit.mjs doctor --config ${config}\`\n`)
        expect(human.stdout).not.toContain('git switch')
    })

    it('refuses --commit before installing while anything is staged, and commits nothing when a file it changed held edits', async () => {
        const staged = repository({ branch: 'topic' })
        writeFileSync(join(staged.project, 'notes.md'), 'unrelated\n')
        staged.git('add', '--', 'notes.md')
        const refused = await staged.cli(['upgrade', '9.9.9', '--commit', '--config', staged.config, '--json'])
        expect(refused.status).toBe(2)
        expect(refused.json().diagnostics).toEqual([expect.objectContaining({ code: 'UPGRADE_COMMIT_REFUSED', message: expect.stringContaining('notes.md') })])
        expect(staged.calls()).toEqual([])
        // Edits already in package.json would ride along under the upgrade's message, so nothing is committed.
        const edited = repository({ branch: 'topic' })
        writeFileSync(join(edited.project, 'package.json'), '{ "edited": true }\n')
        const kept = await edited.cli(['upgrade', '9.9.9', '--commit', '--config', edited.config, '--json'])
        expect(kept.status).toBe(2)
        expect(kept.json().diagnostics).toEqual([expect.objectContaining({ code: 'UPGRADE_COMMIT_FAILED', message: expect.stringContaining('package.json') })])
        expect(edited.git('log', '-1', '--format=%s').trim()).toBe('Create synthetic cockpit')
        expect(edited.git('diff', '--cached', '--name-only')).toBe('')
    })

    // A branch made with `git switch -c` has no upstream until its first push; it is still a branch to commit on.
    it('asks for no new branch on a clean named branch that has no upstream yet', async () => {
        const f = repository()
        f.git('switch', '--quiet', '-c', 'fresh-topic')
        const agent = await f.cli(['upgrade', '--config', f.config, '--json'], { ...f.env, CLAUDECODE: '1' })
        expect(agent.json().result.next).toBe(`in a terminal outside the agent, run \`cd ${f.project} && npx --no cockpit approve\` to approve the upgrade`)
        expect(JSON.stringify(agent.json().diagnostics)).not.toContain('start a branch')
    })

    // Without origin's HEAD the default branch is unknown, so a local protected branch is what says one is needed.
    it('asks for a new branch on a protected branch when origin names no default branch', async () => {
        const f = repository()
        f.git('remote', 'set-head', 'origin', '--delete')
        f.git('switch', '--quiet', '-c', 'release-line')
        writeFileSync(f.config, '[guards]\nprotected_branches = ["release-line"]\n')
        f.git('commit', '--quiet', '-am', 'Protect the release line')
        const agent = (await f.cli(['upgrade', '--config', f.config, '--json'], { ...f.env, CLAUDECODE: '1' })).json()
        expect(agent.result.next).toContain('git switch -c cockpit-9.9.9 origin/<default branch> && npx --no cockpit approve')
        // The schema's own default protects main when the configuration names none.
        const plain = repository()
        plain.git('remote', 'set-head', 'origin', '--delete')
        const onMain = (await plain.cli(['upgrade', '--config', plain.config, '--json'], { ...plain.env, CLAUDECODE: '1' })).json()
        expect(onMain.result.next).toContain('start a branch first')
    })

    // Safe Chain wraps the person's `npx` in a process whose own proxy filters every fetch, so the exemption
    // approve sets on the install it starts never reaches the filter. The person's line names it instead, a
    // failed install says so, and the step stays queued for the rerun.
    it('names the age exemption on the approve line under Safe Chain, keeps a failed install queued and applies it on a later approve', async () => {
        const f = repository({ branch: 'topic' })
        const wrapped = join(f.project, '..', 'wrapped-bin')
        mkdirSync(wrapped)
        writeFileSync(join(wrapped, 'safe-chain'), '#!/bin/sh\nexit 0\n')
        chmodSync(join(wrapped, 'safe-chain'), 0o755)
        const underSafeChain = { ...f.env, PATH: `${wrapped}:${f.env.PATH}` }
        const line = `cd ${f.project} && ${EXEMPTION}=@b00dea/cockpit npx --no cockpit approve`
        const agent = (await f.cli(['upgrade', '--config', f.config, '--json'], { ...underSafeChain, CLAUDECODE: '1' })).json()
        expect(agent.result.next).toBe(`in a terminal outside the agent, run \`cd ${f.project} && ${EXEMPTION}=@b00dea/cockpit npx --no cockpit approve\` to approve the upgrade`)
        expect(agent.diagnostics[0].message).toContain(`For the person: run \`${line}\` in a terminal outside the agent`)
        // An agent that runs approve itself is told the same line to hand over.
        const refusedApprove = await f.cli(['approve', '--config', f.config, '--json'], { ...underSafeChain, CLAUDECODE: '1' })
        expect(refusedApprove.json().diagnostics[0]).toMatchObject({ code: 'APPROVE_TERMINAL_REQUIRED', message: expect.stringContaining(line) })

        // The filter hides the new release, so the package manager finds no matching version.
        writeFileSync(join(wrapped, 'npm'), '#!/bin/sh\necho "npm error code ETARGET" >&2\necho "npm error notarget No matching version found for @b00dea/cockpit@9.9.9." >&2\nexit 1\n')
        chmodSync(join(wrapped, 'npm'), 0o755)
        const failed = await f.cli(['approve', '--config', f.config], underSafeChain, { confirm: async () => true })
        expect(failed.status).toBe(2)
        expect(failed.stderr).toContain('UPGRADE_INSTALL_FAILED')
        expect(failed.stderr).toContain(`Safe Chain's minimum package age check refused @b00dea/cockpit@9.9.9`)
        expect(failed.stderr).toContain(line)
        expect(f.pending()).toEqual([expect.objectContaining({ argv: ['upgrade', '9.9.9', '--config', f.config] })])
        expect(failed.stdout + failed.stderr).toContain('still waits')

        const retried = await f.cli(['approve', '--config', f.config], f.env, { confirm: async () => true })
        expect(retried.status).toBe(0)
        expect(f.calls().at(-2)).toBe('npm install --save-dev --save-exact @b00dea/cockpit@9.9.9 exempt=@b00dea/cockpit')
        expect(f.pending()).toEqual([])
    })

    // Safe Chain prints its own summary after approve exits, which reads like the install failed.
    it('says after an approve under Safe Chain that its suppressed-versions notice is not a failure', async () => {
        const f = repository({ branch: 'topic' })
        await f.cli(['upgrade', '--config', f.config, '--json'], { ...f.env, CLAUDECODE: '1' })
        const wrapped = join(f.project, '..', 'wrapped-bin')
        mkdirSync(wrapped)
        writeFileSync(join(wrapped, 'safe-chain'), '#!/bin/sh\nexit 0\n')
        chmodSync(join(wrapped, 'safe-chain'), 0o755)
        const run = await f.cli(['approve', '--config', f.config], { ...f.env, PATH: `${wrapped}:${f.env.PATH}` }, { confirm: async () => true })
        expect(run.status).toBe(0)
        expect(run.stdout).toContain('Some package versions were suppressed" after this')
        const plain = repository({ branch: 'topic' })
        await plain.cli(['upgrade', '--config', plain.config, '--json'], { ...plain.env, CLAUDECODE: '1' })
        expect((await plain.cli(['approve', '--config', plain.config], plain.env, { confirm: async () => true })).stdout).not.toContain('Safe Chain')
    })

    // Once the release is installed, a rerun finds it current and would rerun nothing, so a failed sync is
    // not kept as a retry; its own message says to run sync.
    it('does not keep an upgrade whose install finished and whose sync failed', async () => {
        const f = repository({ branch: 'topic' })
        await f.cli(['upgrade', '--config', f.config, '--json'], { ...f.env, CLAUDECODE: '1' })
        const broken = join(f.project, '..', 'broken-sync-bin')
        const entry = join(f.project, 'node_modules', '@b00dea', 'cockpit', 'bin')
        mkdirSync(broken)
        writeFileSync(join(broken, 'npm'), `#!/bin/sh\nmkdir -p '${entry}'\necho 'process.exit(1)' > '${join(entry, 'cockpit.mjs')}'\n`)
        chmodSync(join(broken, 'npm'), 0o755)
        const run = await f.cli(['approve', '--config', f.config], { ...f.env, PATH: `${broken}:${f.env.PATH}` }, { confirm: async () => true })
        expect(run.status).toBe(2)
        expect(run.stderr).toContain('UPGRADE_SYNC_FAILED')
        expect(f.pending()).toEqual([])
        expect(run.stdout).not.toMatch(/still waits|Dropped/)
    })

    // A step that fails before the person is asked would fail the same way on every approve, so it is
    // dropped, and the summary says how to queue it again.
    it('drops a step that failed before asking and names the command that queues it again', async () => {
        const f = repository({ branch: 'topic' })
        await f.cli(['upgrade', '--config', f.config, '--json'], { ...f.env, CLAUDECODE: '1' })
        writeFileSync(join(f.project, 'yarn.lock'), '')
        const asked: Approval[] = []
        const run = await f.cli(['approve', '--config', f.config], f.env, { confirm: async approval => (asked.push(approval), true) })
        expect(run.status).toBe(2)
        expect(asked).toEqual([])
        expect(f.pending()).toEqual([])
        expect(run.stdout).toContain(`Dropped "Upgrade cockpit": it failed before asking you; to queue it again, an agent runs ./node_modules/@b00dea/cockpit/bin/cockpit.mjs upgrade 9.9.9 --config ${f.config}`)
    })
})
