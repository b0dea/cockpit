import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { executeForegroundProcess, executeProbe } from '../environment-exec/execute.js'
import { installedPackageMetadata } from '../package-metadata.js'
import { runUpgrade } from './upgrade-application.js'
import { execFileSync } from 'node:child_process'
import { runCli, type CliIo } from '../cli.js'
import type { Approval } from '../operator-confirmation.js'
import { PENDING_APPROVALS_PATH, recordPendingApproval } from '../pending-approvals.js'
import { encodeGuardLocalIdentity, GUARD_LOCAL_PATHS } from '../guards/local-identity.js'
import type { OperatorPolicy } from './operator-application.js'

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
        ...(options.version === undefined ? {} : { version: options.version }), env: { PATH: `${bin}:/usr/bin:/bin` }, confirm: async () => true,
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
    const loadPolicy = async (): Promise<OperatorPolicy> => ({ configSha256: 'a'.repeat(64), overlaysSha256: 'b'.repeat(64), widened: [], unrecorded: false, seeded: false, approveMcp: async () => 'a'.repeat(64) })
    // One run of the CLI in the given environment, with what it printed.
    const cli = async (args: readonly string[], runEnv: Record<string, string> = env, io: Partial<CliIo> = {}, overrides: Parameters<typeof runCli>[2] = {}) => {
        let stdout = '', stderr = ''
        const status = await runCli(args, { stdout: { write: text => ((stdout += text), true) }, stderr: { write: text => ((stderr += text), true) }, ...io },
            { loadPolicy, ...overrides }, { env: runEnv })
        return { status, stdout, stderr, json: () => JSON.parse(stdout) }
    }
    // A person's upgrade: the run that queues it, then approve, which installs it once they answer yes.
    const approved = async (args: readonly string[], runEnv: Record<string, string> = env) => {
        const queued = await cli(args, runEnv)
        if (queued.status !== 2) return queued
        return cli(['approve', '--config', args[args.indexOf('--config') + 1]!], runEnv, { confirm: async () => true })
    }
    return { project, config, env, git, calls, pending, cli, approved }
}

describe('cockpit upgrade for an agent and a person', () => {
    // Installing a release a package-age filter calls too new is a person's decision, so an agent's run
    // records the exact release for approve, which exempts cockpit for that one install and nothing else.
    it('queues an agent\'s upgrade for approve, which installs with the age exemption on that child only and commits what it wrote', async () => {
        const f = repository()
        // A run outside approve never installs, whatever marks it as an agent's: a person's terminal, or an agent that
        // cleared its session marker, is asked for approve the same way.
        for (const env of [f.env, { ...f.env, CLAUDECODE: '' }]) {
            const unmarked = await f.cli(['upgrade', '--commit', '--config', f.config, '--json'], env)
            expect(unmarked.status).toBe(2)
            expect(unmarked.json().diagnostics).toEqual([expect.objectContaining({ code: 'UPGRADE_PERSON_REQUIRED' })])
        }
        expect(f.calls()).toEqual(Array(2).fill('npm view @b00dea/cockpit version --json exempt='))
        writeFileSync(join(f.project, '..', 'calls.log'), '')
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

    // The guard admits an agent's upgrade while a cockpit.toml change waits for a person, because this is all it can do.
    it('writes nothing but the waiting step outside approve, whatever terminal it has', async () => {
        const f = repository({ branch: 'topic' })
        const files = () => {
            const root = join(f.project, '..')
            return new Map(readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(path => !path.endsWith('calls.log') && lstatSync(join(root, path)).isFile())
                .map(path => [path, readFileSync(join(root, path), 'utf8')]))
        }
        const before = files()
        const confirm = vi.fn(async () => true)
        // A person's terminal, one an agent opened after clearing its marker, and an agent's own run, each ready to answer yes.
        for (const env of [f.env, { ...f.env, CLAUDECODE: '' }, { ...f.env, CLAUDECODE: '1' }, { ...f.env, CI: '1' }]) for (const args of [[], ['9.9.9'], ['--commit'], ['--json']]) {
            const run = await f.cli(['upgrade', ...args, '--config', f.config], env, { confirm, stdin: { isTTY: true }, stderr: { write: () => true, isTTY: true } } as unknown as Partial<CliIo>)
            expect(run.status, args.join(' ')).toBe(2)
        }
        expect(confirm).not.toHaveBeenCalled()
        expect(new Set(f.calls())).toEqual(new Set(['npm view @b00dea/cockpit version --json exempt=']))
        const after = files()
        expect([...after].filter(([path, text]) => before.get(path) !== text).map(([path]) => path).sort())
            // The ignore file keeps the machine-local list out of Git.
            .toEqual(['.cockpit/local/.gitignore', PENDING_APPROVALS_PATH].map(path => join('project', path)))
        expect([...before.keys()].filter(path => !after.has(path))).toEqual([])
    })

    it('ends with the checklist in order: a branch when the tree was dirty or the branch is the default, the exact files, then check and doctor', async () => {
        const dirty = repository({ branch: 'topic' })
        writeFileSync(join(dirty.project, 'notes.md'), 'unrelated\n')
        const run = await dirty.approved(['upgrade', '9.9.9', '--config', dirty.config, '--json'])
        expect(run.status).toBe(0)
        const check = `./node_modules/@b00dea/cockpit/bin/cockpit.mjs check --config ${dirty.config}`
        const doctor = `./node_modules/@b00dea/cockpit/bin/cockpit.mjs doctor --config ${dirty.config}`
        expect(run.stdout).toContain([
            'start a branch first: git switch -c cockpit-9.9.9 origin/main (best run before the upgrade)',
            "review git diff, then commit exactly the files the upgrade changed: git add -- AGENTS.md package-lock.json package.json && git commit -m 'chore: upgrade cockpit to 9.9.9' -- AGENTS.md package-lock.json package.json",
            `run \`${check} && ${doctor}\``,
        ].map(line => `next: ${line}\n`).join(''))
        // The sync binds the guard, a linked worktree's included, so nothing else waits for a person after the upgrade.
        expect(run.stdout).toContain(`guard: the sync bound the guard of ${dirty.project} to @b00dea/cockpit@9.9.9, so no other sync or --bind-worktree follows\n`)
        // A clean work branch with an upstream needs no new branch; a person reads each step on its own line.
        // The root is named through a link, which approve records by its real path, and the files are still named from it.
        const clean = repository({ branch: 'topic' })
        const linked = `${clean.project}-link`
        symlinkSync(clean.project, linked)
        roots.push(linked)
        const human = await clean.approved(['upgrade', '9.9.9', '--config', join(linked, 'cockpit.toml')])
        const config = clean.config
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
        const kept = await edited.approved(['upgrade', '9.9.9', '--commit', '--config', edited.config, '--json'])
        expect(kept.status).toBe(2)
        expect(kept.stderr).toMatch(/UPGRADE_COMMIT_FAILED.*package\.json/)
        expect(edited.git('log', '-1', '--format=%s').trim()).toBe('Create synthetic cockpit')
        expect(edited.git('diff', '--cached', '--name-only')).toBe('')
    })

    // In a linked worktree npx runs the cockpit installed there, which an agent can write before anything binds the
    // worktree's guard: a person's approve, run as the guidance said, ran what the agent had put there.
    it('sends a linked worktree\'s person to the cockpit its guard is bound to, and refuses an approve run from another', async () => {
        const f = repository({ branch: 'topic' })
        const bound = join(f.project, '..', 'bound-cockpit')
        mkdirSync(join(bound, 'dist'), { recursive: true })
        writeFileSync(join(bound, 'dist/cli.js'), '')
        mkdirSync(join(f.project, GUARD_LOCAL_PATHS.directory), { recursive: true })
        writeFileSync(join(f.project, GUARD_LOCAL_PATHS.identity), encodeGuardLocalIdentity({ root: f.project, rootInode: '1', configPath: f.config,
            configSha256: 'a'.repeat(64), configInode: '1', overlaysSha256: 'a'.repeat(64), node: '/opt/sdk/node/bin/node', nodeSha256: 'a'.repeat(64), nodeFingerprint: 'synthetic',
            nodeStat: '1 1 1 1 1', module: join(bound, 'dist/cli.js'), moduleSha256: 'a'.repeat(64) }))
        const worktree = join(f.project, '..', 'project-feature')
        f.git('worktree', 'add', '--quiet', worktree)
        // A cockpit commits its guards under .cockpit, so a worktree holds the directory its approvals are recorded in.
        mkdirSync(join(worktree, '.cockpit'))
        const config = join(worktree, 'cockpit.toml')
        const line = `cd ${worktree} && /opt/sdk/node/bin/node ${join(bound, 'bin/cockpit.mjs')} approve --config ${config}`
        const agent = (await f.cli(['upgrade', '--config', config, '--json'], { ...f.env, CLAUDECODE: '1' })).json()
        expect(agent.result.next).toContain(line)
        expect(agent.diagnostics[0].message).toContain(`For the person: run \`${line}\``)
        // Every line that names the approve names that one, an approve the agent tried itself included.
        expect(agent.guidance[0].text).toBe(`in a terminal outside the agent, run \`${line}\``)
        const tried = (await f.cli(['approve', '--config', config, '--json'], { ...f.env, CLAUDECODE: '1' })).json()
        expect(tried.guidance[0].text).toContain(line)
        expect(JSON.stringify([agent, tried])).not.toContain('npx --no cockpit approve')
        const person = await f.cli(['approve', '--config', config], f.env, { confirm: async () => true })
        expect(person.status).toBe(2)
        expect(person.stderr).toContain('APPROVE_COCKPIT_UNBOUND')
        expect(person.stderr).toContain(line)
        // The line names the configuration the command was given, not the one the main checkout's guard was synced from.
        const other = join(worktree, 'other.toml')
        writeFileSync(other, '')
        const otherLine = line.replace(config, other)
        expect((await f.cli(['upgrade', '--config', other, '--json'], { ...f.env, CLAUDECODE: '1' })).json().guidance[0].text).toBe(`in a terminal outside the agent, run \`${otherLine}\``)
        expect((await f.cli(['approve', '--config', other], f.env, { confirm: async () => true })).stderr).toContain(otherLine)
        // An identity the previous release wrote, without the digest of the overlay text, binds the worktree the same.
        const identity = join(f.project, GUARD_LOCAL_PATHS.identity)
        const lines = readFileSync(identity, 'utf8').split('\n')
        const { overlaysSha256: _, ...previous } = JSON.parse(lines[3]!) as Record<string, string>
        writeFileSync(identity, [...lines.slice(0, 3), JSON.stringify(previous), ''].join('\n'))
        const upgrading = await f.cli(['approve', '--config', config], f.env, { confirm: async () => true })
        expect(upgrading.stderr).toContain('APPROVE_COCKPIT_UNBOUND')
        expect(upgrading.stderr).toContain(line)
        expect(f.calls().filter(call => call.startsWith('npm install'))).toEqual([])
        // The main checkout's own approve runs its installed cockpit, as before.
        const main = async (path: string) => (await f.cli(['upgrade', '--config', path, '--json'], { ...f.env, CLAUDECODE: '1' })).json()
        expect((await main(f.config)).result.next).toContain(`cd ${f.project} && npx --no cockpit approve\``)
        writeFileSync(join(f.project, 'other.toml'), '')
        const named = await main(join(f.project, 'other.toml'))
        for (const text of [named.result.next, named.diagnostics[0].message, named.guidance[0].text]) expect(text).toContain('&& npx --no cockpit approve --config other.toml`')
    })

    // A person who ran the step at their own terminal is told what to run, not to leave an agent they are not in.
    it('drops "outside the agent" from the guidance when a person runs the step at a terminal', async () => {
        const f = repository({ branch: 'topic' })
        let printed = ''
        const write = (text: string) => ((printed += text), true)
        const status = await runCli(['upgrade', '--config', f.config], { stdout: { write }, stderr: { write, isTTY: true }, stdin: { isTTY: true } } as unknown as CliIo, {}, { env: f.env })
        expect(status).toBe(2)
        expect(printed).toContain(`run \`cd ${f.project} && npx --no cockpit approve\``)
        expect(printed).not.toContain('outside the agent')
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
        expect(refusedApprove.json().diagnostics[0]).toMatchObject({ code: 'APPROVE_TERMINAL_REQUIRED' })
        expect(refusedApprove.json().guidance[0].text).toContain(`run \`${line}\``)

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

    // A sync step left beside the upgrade ran in the old version's process after the install moved the pin, so it was
    // refused before asking, and a finished upgrade read as a failed approval.
    it('covers a waiting cockpit.toml change with the upgrade\'s one yes', async () => {
        const f = repository({ branch: 'topic' })
        const upgraded = () => f.calls().some(call => call.startsWith('npm install'))
        const applied: unknown[] = []
        const sync = async (input: { dryRun?: boolean }) => {
            if (upgraded()) return { status: 2, result: null, diagnostics: [{ severity: 'error' as const, code: 'COCKPIT_VERSION_MISMATCH', message: 'package.json pins 9.9.9' }] }
            if (!input.dryRun) applied.push(input)
            return { status: 0, diagnostics: [], result: { action: 'sync', dryRun: input.dryRun === true, sourceSha256: 'a'.repeat(64), changes: [] } }
        }
        const policy = (widened: string[]) => async (): Promise<OperatorPolicy> =>
            ({ configSha256: 'a'.repeat(64), overlaysSha256: 'b'.repeat(64), widened, unrecorded: false, seeded: false, approveMcp: async () => 'a'.repeat(64) })
        const queue = async () => {
            await f.cli(['upgrade', '--config', f.config, '--json'], { ...f.env, CLAUDECODE: '1' })
            await recordPendingApproval(f.project, { argv: ['sync', '--config', f.config], config: f.config, title: 'Apply the cockpit.toml change', at: 'now' })
        }
        const person = async (widened: string[], answer: boolean) => {
            const shown: Approval[] = []
            const run = await f.cli(['approve', '--config', f.config], f.env, { confirm: async approval => (shown.push(approval), answer) }, { sync, loadPolicy: policy(widened) })
            return { run, shown }
        }
        await queue()
        // A no applies neither, and the change still waits on its own.
        const declined = await person(['guards.write_paths'], false)
        expect(declined.shown).toHaveLength(1)
        expect(applied).toEqual([])
        expect(f.pending().map(item => item.argv[0])).toEqual(['sync'])

        await queue()
        const widening = await person(['guards.write_paths'], true)
        expect(widening.run.stdout).toContain('Approved 1, declined 0, failed 0.\n')
        expect(widening.shown).toHaveLength(1)
        expect(widening.shown[0]).toMatchObject({ title: `Upgrade cockpit from ${installedPackageMetadata.version} to 9.9.9`, details: expect.arrayContaining(['Widens guards.write_paths']) })
        // What the person read is applied before the install, so the upgrade's own sync has nothing left to ask.
        expect(applied).toEqual([expect.objectContaining({ guardWidening: { configSha256: 'a'.repeat(64), overlaysSha256: 'b'.repeat(64) } })])
        expect(f.pending()).toEqual([])

        // An edit that widens nothing is left to the upgrade's sync, with nothing more to read.
        writeFileSync(join(f.project, '..', 'calls.log'), '')
        applied.length = 0
        await queue()
        const plain = await person([], true)
        expect(plain.run.stdout).toContain('Approved 1, declined 0, failed 0.\n')
        expect(plain.shown[0]!.details).toHaveLength(2)
        expect(applied).toEqual([])
        expect(f.pending()).toEqual([])

        // A release already installed syncs nothing, so the change it would have covered is asked and applied on its own.
        writeFileSync(join(f.project, '..', 'calls.log'), '')
        await recordPendingApproval(f.project, { argv: ['upgrade', installedPackageMetadata.version, '--config', f.config], config: f.config, title: 'Upgrade cockpit', at: 'now' })
        await recordPendingApproval(f.project, { argv: ['sync', '--config', f.config], config: f.config, title: 'Apply the cockpit.toml change', at: 'now' })
        const current = await person(['guards.write_paths'], true)
        expect(current.run.stdout).toContain('Approved 2, declined 0, failed 0.\n')
        expect(current.shown).toHaveLength(1)
        expect(applied).toHaveLength(1)
        expect(f.pending()).toEqual([])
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
