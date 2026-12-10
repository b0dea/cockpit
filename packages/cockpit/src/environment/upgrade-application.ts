/**
 * Owns `cockpit upgrade`: move the exact pin of the installed package, then re-run `sync` in a new
 * process so the new version renders the generated files (this process holds the old code).
 *
 * The pin is exact because `check` refuses a running version that differs from it, so the install
 * must be exact too. The package manager comes from the single lockfile at the cockpit root. Every
 * child process crosses the supplied `execute` / `executeForeground`, which production binds to
 * `environment-exec/execute.ts`; sync's own refusals and exit code pass through unchanged.
 *
 * Installing a release is a person's step: an agent's run stops before the install and leaves it for
 * `cockpit approve`, unless the configuration last synced sets `[guards.rules] cockpit-install` to "allow" (in a linked
 * worktree nobody has synced, the one its main checkout last synced, while the worktree's file widens nothing in it). Then
 * the agent's run installs only from the package manager files the remote default branch holds, and without the
 * package manager's or Node's settings from its environment.
 * Comparing the Git tree before and after names the files the upgrade wrote, which the next steps list and
 * `--commit` stages by path.
 */
import { lstat, readFile, readlink, realpath, stat, writeFile } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { parse as parseToml, TomlError } from 'smol-toml'
import { readBoundedInput } from '../config/load.js'
import { Guards, type CockpitConfig } from '../schema.js'
import { guardRuleAction, PACKAGE_MANAGER_ENVIRONMENT } from '../guards/rules.js'
import { checkoutOf, otherCheckoutsOfRepository } from '../guards/linked-worktree.js'
import { readApprovedGuardConfig } from '../guards/policy-change.js'
import type { ExecuteProbeOutcome, ForegroundProcessInput, ForegroundProcessOutcome } from '../environment-exec/execute.js'
import { authenticatedExecutionOutcome } from '../environment-exec/execute.js'
import { readLatestRelease, type ReleaseMetadataTransport } from '../freshness.js'
import { cockpitCommand, formatShellCommand, oneCommandLine } from '../fix-catalogue.js'
import { EXACT_DEV_INSTALL } from '../init/derive.js'
import type { Diagnostic } from '../diagnostics.js'
import { EXIT_CODES } from '../invocation.js'
import type { Approval } from '../operator-confirmation.js'
import { compareVersions, EXACT_VERSION, installedPackageMetadata } from '../package-metadata.js'
import { sha256Hex } from '../sha256.js'
import { ENVIRONMENT_CODES, errorCause, hasErrorCode, tryParseJson, type ExecutionStep } from './contract.js'
import { GIT_CHILD_CONFIG, locateExecutable, resolveExecutable, resolveExecutablePath, type ResolvedExecutable } from './executable.js'

export interface UpgradeInput {
    readonly configPath: string
    readonly version?: string
    readonly dryRun: boolean
    /** Stage exactly the files the upgrade changed, by path, and commit them. */
    readonly commit?: boolean
    readonly env: Readonly<Record<string, string>>
    /** An agent tool's run: the install waits for a person, so it is described and left for approve. */
    readonly agent?: boolean
    /** The run `cockpit approve` makes for a person: they answer this before anything is installed. */
    readonly confirm?: (approval: Approval) => Promise<boolean>
}

export interface UpgradeDependencies {
    readonly execute: (step: ExecutionStep) => Promise<ExecuteProbeOutcome>
    readonly executeForeground: (input: ForegroundProcessInput) => Promise<ForegroundProcessOutcome>
    readonly releaseTransport?: () => ReleaseMetadataTransport
}

export interface UpgradeOutcome {
    readonly status: number
    readonly result: unknown
    readonly diagnostics: readonly Diagnostic[]
}

const LOCKFILES = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'npm-shrinkwrap.json', 'bun.lock', 'bun.lockb'] as const
// What a package manager's minimum-package-age filter (a supply-chain wrapper around npm) prints when it
// hid releases; its answer is then an older version, not the registry's latest.
const AGE_FILTER_NOTICE = /minimum package age/i
// Lines of package-manager output that say why an install failed. Runtime warnings are noise, and a
// wrapper's "to disable this check" hint is a bypass cockpit never repeats.
const INSTALL_CAUSE = /ERR_PNPM_|npm error|npm ERR!|\b404\b|E404|No matching version|minimum package age|\berror\b/i
const INSTALL_NOISE = /\(node:\d+\)|DeprecationWarning|--trace-deprecation|disable this check|--[a-z-]*skip[a-z-]*/i
// Safe Chain's list of packages its minimum package age check skips.
const AGE_EXEMPTION = 'SAFE_CHAIN_MINIMUM_PACKAGE_AGE_EXCLUSIONS'
// What npm and pnpm print when no published version satisfies the request, which is how a release an
// age filter hid looks to the package manager when the filter's notice went to another process's output.
const NO_MATCHING_VERSION = /ERR_PNPM_NO_MATCHING_VERSION|ETARGET|No matching version/i
// A 404 for the tarball right after a publish is the registry's CDN not having it yet.
const TARBALL_NOT_SERVED = /ERR_PNPM_FETCH_404|E404|\b404\b/
// What puts back the tree the lockfile describes; each manager's install without a lockfile change.
const FROZEN_INSTALL: Readonly<Record<string, readonly string[]>> = { npm: ['ci'], pnpm: ['install', '--frozen-lockfile'], yarn: ['install', '--immutable'] }
const LOOKUP_TIMEOUT_MS = 60_000
const INSTALL_TIMEOUT_MS = 600_000

// Each call site writes its code and fix as literals so the troubleshooting index captures them.
function refused(diagnostic: Diagnostic, status = 2): UpgradeOutcome {
    return { status, result: null, diagnostics: [diagnostic] }
}

// `whole`: a read that is parsed, so output past the bound fails the step instead of losing its start.
function step(executable: ResolvedExecutable, cwd: string, env: Readonly<Record<string, string>>, id: string,
    args: readonly string[], timeoutMs: number, output: 'tail' | 'whole' = 'tail'): ExecutionStep {
    return {
        id, argv: [executable.canonicalPath, ...args] as readonly [string, ...string[]],
        argv0: executable.invocationPath, cwd, env, timeoutMs,
        stdoutLimitBytes: output === 'whole' ? 4_194_304 : 65_536, stderrLimitBytes: 65_536,
        ...output === 'whole' ? {} : { outputOverflow: 'retain-tail' as const }, failureOutput: 'stderr-tail' as const,
        paths: [], ports: [], labels: { purpose: id }, expected: [],
        consumedFiles: [{ path: executable.canonicalPath, sha256: executable.sha256,
            maxBytes: 536_870_912, argvIndexes: [0], executable: true as const, executionMode: executable.executionMode }],
        filesystemChecks: [], compensation: [],
    }
}

async function lockfilesAt(root: string): Promise<string[]> {
    const found: string[] = []
    for (const name of LOCKFILES) {
        try { await stat(join(root, name)); found.push(name) }
        catch (error) { if (!hasErrorCode(error, 'ENOENT')) throw error }
    }
    return found
}

// What a package manager reads from the cockpit root, and from the directories above it, as configuration or as the
// code it runs during an install: a settings file can name a script shell, a pnpmfile is code, a lockfile names the
// tarballs whose install scripts run.
const PACKAGE_MANAGER_FILES = new Set(['.npmrc', '.pnpmfile.cjs', 'pnpm-workspace.yaml', '.yarnrc', '.yarnrc.yml', 'bunfig.toml', 'package.json', ...LOCKFILES])

// Variables beyond a tool's own that choose what Git and the package manager read: the XDG directories hold their user
// configuration, where a URL rewrite makes another repository answer for origin, and a proxy can answer for origin or
// the registry. The home directory is the person's own, whatever the agent's environment names.
const AGENT_STEERING_ENVIRONMENT = /^(?:XDG_\w+|(?:https?|all|no|ftp)_proxy)$/i

/**
 * Where an agent may write, as the guard lets it: every checkout of the cockpit's repository and of each sibling's, the
 * declared write paths and the temporary directory. A program found there may be one an agent put there.
 */
async function agentWritableDirectories(root: string, config: CockpitConfig, env: Readonly<Record<string, string>>): Promise<readonly string[]> {
    const real = async (path: string) => {
        try { return [await realpath(path)] } catch (error) { if (hasErrorCode(error, 'ENOENT', 'ENOTDIR')) return []; throw error }
    }
    const siblings = resolve(root, config.cockpit.siblings_root)
    const roots = (await Promise.all([root, ...config.sibling.map(sibling => resolve(siblings, sibling.dir))].map(real))).flat()
    const checkouts = roots.flatMap(path => {
        const top = checkoutOf(path)?.top
        return top === undefined ? [path] : [path, top, ...otherCheckoutsOfRepository(top)]
    })
    const outside = await Promise.all([env.TMPDIR || '/tmp', ...config.guards.write_paths.map(({ path }) => path.startsWith('~/') ? join(userInfo().homedir, path.slice(2)) : path)].map(real))
    return [...new Set([...checkouts, ...outside.flat()])]
}

/**
 * The commit a person reviews, as origin reports it now: its default branch, else the first of the protected branches the
 * approved configuration names, main and master that origin holds. Origin is asked rather than the remote-tracking refs,
 * which an agent moves at will (`git update-ref`, a forced fetch into them, `git remote set-head`), while the guard keeps
 * it from changing where origin points. The commit is fetched without moving any ref when it is not here yet. A string
 * says why none could be read, which no local ref stands in for.
 */
async function reviewedCommit(tree: Tree, root: string, env: Readonly<Record<string, string>>, execute: UpgradeDependencies['execute'],
    guardedNames: readonly string[]): Promise<Readonly<{ name: string; commit: string }> | string> {
    const git = (id: string, args: readonly string[]) => readGit(tree.git, root, env, execute, id, args)
    const names = [...new Set([...guardedNames, 'main', 'master'].filter(name => PLAIN_REF.test(name)))]
    const listed = await git('upgrade:git-remote-heads', ['ls-remote', '--symref', 'origin', 'HEAD', ...names.map(name => `refs/heads/${name}`)])
    if (listed === undefined) return 'origin did not answer git ls-remote, so the branch a person reviews could not be read from it'
    // A pattern matches any ref ending in it, so only the exact names count.
    const refs = new Map<string, string>()
    let head: string | undefined
    for (const line of listed.split('\n')) {
        const symbolic = /^ref: refs\/heads\/(\S+)\tHEAD$/.exec(line)
        if (symbolic) head = symbolic[1]
        const named = /^([0-9a-f]{40}|[0-9a-f]{64})\t(HEAD|refs\/heads\/\S+)$/.exec(line)
        if (named) refs.set(named[2]!, named[1]!)
    }
    const fallback = names.find(name => refs.has(`refs/heads/${name}`))
    const reviewed = head !== undefined && PLAIN_REF.test(head) && refs.has('HEAD') ? { name: head, commit: refs.get('HEAD')! }
        : fallback === undefined ? undefined : { name: fallback, commit: refs.get(`refs/heads/${fallback}`)! }
    if (reviewed === undefined) return 'origin reports none of a default branch, a protected branch, main or master'
    const present = () => git('upgrade:git-reviewed-commit', ['cat-file', '-e', `${reviewed.commit}^{commit}`])
    if (await present() === undefined) {
        // By name, which every server serves, into no ref; a branch that moved since it was listed leaves the commit missing.
        await git('upgrade:git-fetch-reviewed', ['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--refmap=', 'origin', `refs/heads/${reviewed.name}`])
        if (await present() === undefined) return `the commit origin reports for ${reviewed.name}, ${reviewed.commit}, could not be fetched`
    }
    return reviewed
}

/**
 * The package manager files at or above `root`, up to the top of the work tree, whose bytes on disk differ from
 * `ref`, named from `root`, or why they could not be compared. A file is judged on disk whether Git tracks, ignores
 * or has never seen it, and one absent both there and on `ref` is no difference. package.json counts only where a
 * field other than the cockpit pin differs, the one change upgrade itself makes there.
 */
async function packageManagerFilesDiffering(tree: Tree, root: string, env: Readonly<Record<string, string>>,
    execute: UpgradeDependencies['execute'], ref: string): Promise<readonly string[] | string> {
    let real: string
    try { real = await realpath(root) } catch (error) { return `${root} could not be resolved: ${errorCause(error)}` }
    const fromTop = relative(tree.top, real)
    if (fromTop.startsWith('..')) return `${root} is not below the work tree's top ${tree.top}`
    const directories = fromTop === '' ? [''] : fromTop.split('/').map((_, at, parts) => parts.slice(0, parts.length - at).join('/')).concat('')
    const candidates = directories.flatMap(directory => [...PACKAGE_MANAGER_FILES].map(name => {
        const path = directory === '' ? name : `${directory}/${name}`
        return { path, shown: relative(real, join(tree.top, path)) }
    }))
    const git = (id: string, args: readonly string[]) => readGit(tree.git, root, env, execute, id, args)
    const listed = await git('upgrade:git-reviewed-files', ['--literal-pathspecs', 'ls-tree', '-z', '--full-tree', ref, '--', ...candidates.map(item => item.path)])
    if (listed === undefined) return `git ls-tree did not answer for ${ref}`
    const onRef = new Map(listed.split('\0').filter(Boolean).map(record => {
        const [mode, type, oid] = record.slice(0, record.indexOf('\t')).split(' ')
        return [record.slice(record.indexOf('\t') + 1), type === 'blob' && /^100(?:644|755)$/.test(mode ?? '') ? oid : 'not-a-file'] as const
    }))
    const onDisk = new Map<string, string>()
    const hashed: string[] = []
    for (const { path } of candidates) {
        try { onDisk.set(path, (await lstat(join(tree.top, path))).isFile() ? 'file' : 'not-a-file') } catch (error) { if (!hasErrorCode(error, 'ENOENT', 'ENOTDIR')) throw error }
        if (onDisk.get(path) === 'file') hashed.push(path)
    }
    if (hashed.length) {
        const oids = (await git('upgrade:git-hash-files', ['hash-object', '--no-filters', '--', ...hashed.map(path => join(tree.top, path))]))?.trim().split('\n')
        if (oids?.length !== hashed.length) return 'git hash-object did not answer for the package manager files'
        hashed.forEach((path, at) => onDisk.set(path, oids[at]!))
    }
    const unpinned = (text: string | undefined) => {
        const parsed = text === undefined ? undefined : tryParseJson(text)
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
        for (const field of ['dependencies', 'devDependencies']) {
            const pins = (parsed as Record<string, unknown>)[field]
            if (pins !== null && typeof pins === 'object' && !Array.isArray(pins)) delete (pins as Record<string, unknown>)[installedPackageMetadata.name]
        }
        return JSON.stringify(parsed)
    }
    const differing: string[] = []
    for (const { path, shown } of candidates) {
        const disk = onDisk.get(path)
        const reviewed = onRef.get(path)
        if (disk === reviewed && disk !== 'not-a-file') continue
        if (shown === 'package.json' && disk !== undefined && disk !== 'not-a-file' && reviewed !== undefined && reviewed !== 'not-a-file') {
            const before = unpinned(await git('upgrade:git-reviewed-package', ['cat-file', 'blob', reviewed]))
            if (before !== undefined && before === unpinned(await readFile(join(tree.top, path), 'utf8'))) continue
        }
        differing.push(shown)
    }
    return differing
}

/** The `Upgrade:` lines of every changelog entry after `from` up to and including `to`. */
function upgradeNotes(changelog: string, from: string, to: string): string[] {
    const notes: string[] = []
    let inRange = false
    for (const line of changelog.split('\n')) {
        const heading = /^## (\S+)\s*$/.exec(line)
        if (heading) inRange = EXACT_VERSION.test(heading[1]!) && compareVersions(heading[1]!, from) > 0 && compareVersions(heading[1]!, to) <= 0
        else if (inRange && /\bUpgrade:/.test(line)) notes.push(line.trim().replace(/^[-*]\s+/, ''))
    }
    return notes
}

/**
 * The one version `npm view <name> version --json` answered. A wrapper around npm may print notices on
 * the same stream, so the answer is found among them: a whole-line JSON value, or a list npm spread
 * over lines from `[` to `]`. A one-element list is the same answer; several versions are none.
 */
function publishedVersion(stdout: string): string | undefined {
    const values: unknown[] = []
    const lines = stdout.split('\n').map(line => line.trim())
    for (let index = 0; index < lines.length; index++) {
        if (lines[index] === '[') {
            const end = lines.indexOf(']', index)
            if (end < 0) return undefined
            values.push(tryParseJson(lines.slice(index, end + 1).join('')))
            index = end
        } else values.push(tryParseJson(lines[index]!))
    }
    const versions = values.flatMap(parsed => {
        const value = Array.isArray(parsed) && parsed.length === 1 ? parsed[0] : parsed
        return typeof value === 'string' && EXACT_VERSION.test(value) ? [value] : []
    })
    return versions.length === 1 ? versions[0] : undefined
}

/**
 * The Git state an upgrade is judged against: the branch, origin's default branch, what
 * is staged, and a digest of every changed or untracked file, keyed by its path from the cockpit root.
 * Comparing two of these names exactly the files the upgrade wrote.
 */
type Tree = Readonly<{ git: ResolvedExecutable; top: string; branch: string | null; defaultRef: string | undefined
    staged: readonly string[]; files: ReadonlyMap<string, string> }>

const MAX_HASHED_BYTES = 16_777_216
// A ref printed into a command a person pastes stays plain; anything else is named as a placeholder.
const PLAIN_REF = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/

/** What a Git read printed, or undefined where it failed; reads run with repository hooks and fsmonitor off. */
async function readGit(git: ResolvedExecutable, cwd: string, env: Readonly<Record<string, string>>, execute: UpgradeDependencies['execute'],
    id: string, args: readonly string[]): Promise<string | undefined> {
    const read = step(git, cwd, env, id, [...GIT_CHILD_CONFIG, ...args], LOOKUP_TIMEOUT_MS, 'whole')
    const outcome = authenticatedExecutionOutcome(await execute(read), read)
    return outcome?.kind === 'complete' ? outcome.stdout.toString('utf8') : undefined
}

/** The tree at `root`, or why it cannot be read. */
async function observeTree(root: string, env: Readonly<Record<string, string>>,
    execute: UpgradeDependencies['execute']): Promise<Tree | string> {
    const git = await resolveExecutable('git', env)
    if (git.state !== 'available') return `git is not on PATH: ${git.reason}`
    const run = (id: string, args: readonly string[], cwd: string) => readGit(git.value, cwd, env, execute, id, args)
    const top = (await run('upgrade:git-top', ['rev-parse', '--show-toplevel'], root))?.trim()
    if (!top) return `${root} is not in a Git repository`
    const status = await run('upgrade:git-status', ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'], top)
    if (status === undefined) return `git status did not answer in ${top}`
    let branch: string | null = null
    const staged: string[] = []
    const paths: string[] = []
    const records = status.split('\0')
    for (let index = 0; index < records.length; index++) {
        const record = records[index]!
        const fields = record.split(' ')
        if (record.startsWith('# branch.head ')) branch = record === '# branch.head (detached)' ? null : record.slice(14)
        // Ordinary, renamed (its source follows in the next record), unmerged and untracked entries.
        else if (/^[12u] /.test(record)) {
            const path = fields.slice({ 1: 8, 2: 9, u: 10 }[fields[0] as '1' | '2' | 'u']).join(' ')
            const moved = fields[0] === '2' ? [records[++index]!] : []
            paths.push(path, ...moved)
            if (fields[1]![0] !== '.' || fields[0] === 'u') staged.push(path, ...moved)
        } else if (record.startsWith('? ')) paths.push(record.slice(2))
        else if (record !== '' && !record.startsWith('# ')) return `git status printed a record cockpit does not read: ${record.slice(0, 64)}`
    }
    // Git names the top by its real path, so paths are made relative to the root's real path, which a
    // linked spelling of the root would otherwise turn into a walk out of the repository.
    let real: string
    try { real = await realpath(root) } catch (error) { return `${root} could not be resolved: ${errorCause(error)}` }
    const files = new Map<string, string>()
    for (const path of paths) {
        const absolute = join(top, path)
        let digest: string
        // A link is its target's spelling and a large file its size and time: neither is followed or read whole.
        try {
            const facts = await lstat(absolute)
            digest = facts.isSymbolicLink() ? `link:${await readlink(absolute)}`
                : !facts.isFile() ? 'not-a-file' : facts.size > MAX_HASHED_BYTES ? `size:${facts.size}:${facts.mtimeMs}` : sha256Hex(await readFile(absolute))
        } catch (error) {
            if (!hasErrorCode(error, 'ENOENT')) return `${absolute} could not be read: ${errorCause(error)}`
            digest = 'missing'
        }
        files.set(relative(real, absolute), digest)
    }
    const origin = (await run('upgrade:git-default', ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], top))?.trim()
    return { git: git.value, top, branch, defaultRef: origin && PLAIN_REF.test(origin) ? origin : undefined,
        staged: staged.map(path => relative(real, join(top, path))), files }
}

/**
 * The command a person runs to approve a queued upgrade. Safe Chain's shell functions run `npx` inside
 * a safe-chain process that filters every package fetch through its own local proxy, configured from
 * that process's environment; the install approve starts reaches the registry through that proxy, so an
 * exemption set on the install alone is never read. The functions wrap only while `safe-chain` is on
 * PATH, so the same lookup decides when the person's command must carry the exemption itself.
 */
/**
 * The branches `[guards] protected_branches` names, with the schema's default when it names none. The field
 * is read alone, so a configuration this version would refuse elsewhere still answers; undefined when the
 * file or the field cannot be read.
 */
async function branchesNotToCommitOn(configPath: string): Promise<readonly string[] | undefined> {
    let parsed: unknown
    try {
        const read = await readBoundedInput(configPath)
        if (read.kind === 'too-large') return undefined
        parsed = parseToml(read.bytes.toString('utf8'))
    } catch (error) {
        if (error instanceof TomlError || hasErrorCode(error, 'ENOENT', 'EISDIR')) return undefined
        throw error
    }
    const guards = (parsed as { guards?: unknown }).guards
    const field = Guards.shape.protected_branches.safeParse(guards !== null && typeof guards === 'object' ? (guards as { protected_branches?: unknown }).protected_branches : undefined)
    return field.success ? field.data : undefined
}

export async function personApproveCommand(env: Readonly<Record<string, string | undefined>>, root: string): Promise<string> {
    const safeChain = await locateExecutable('safe-chain', env, root)
    return `${safeChain.state === 'present' ? `${AGE_EXEMPTION}=${installedPackageMetadata.name} ` : ''}npx --no cockpit approve`
}

export async function runUpgrade(input: UpgradeInput, dependencies: UpgradeDependencies): Promise<UpgradeOutcome> {
    const { name, version: installed } = installedPackageMetadata
    const configPath = resolve(input.configPath)
    const root = dirname(configPath)
    const npmPage = (version: string) => `https://www.npmjs.com/package/${name}/v/${version}`

    const found = await lockfilesAt(root)
    const lockfile = found.length === 1 ? EXACT_DEV_INSTALL[found[0]!] : undefined
    if (!lockfile) return refused({ severity: 'error' as const, code: 'UPGRADE_PACKAGE_MANAGER_UNKNOWN' as const satisfies typeof ENVIRONMENT_CODES.UPGRADE_PACKAGE_MANAGER_UNKNOWN,
        message: found.length === 0 ? `no lockfile in ${root}, so the package manager is unknown`
            : `${found.join(', ')} in ${root} ${found.length > 1 ? 'name more than one package manager' : 'is not a lockfile upgrade supports'}`,
        fix: 'keep exactly one of package-lock.json, pnpm-lock.yaml or yarn.lock at the cockpit root and put its package manager (npm, pnpm or yarn) on PATH, then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs upgrade --config <your cockpit.toml>' })
    const manager = await resolveExecutable(lockfile.manager, input.env)
    if (manager.state !== 'available') return refused({ severity: 'error' as const, code: 'UPGRADE_PACKAGE_MANAGER_UNKNOWN' as const satisfies typeof ENVIRONMENT_CODES.UPGRADE_PACKAGE_MANAGER_UNKNOWN,
        message: `${lockfile.manager} is not on PATH: ${manager.reason}`, fix: 'keep exactly one of package-lock.json, pnpm-lock.yaml or yarn.lock at the cockpit root and put its package manager (npm, pnpm or yarn) on PATH, then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs upgrade --config <your cockpit.toml>' })

    let target = input.version
    if (target === undefined) {
        const npm = await resolveExecutable('npm', input.env)
        if (npm.state !== 'available') return refused({ severity: 'error' as const, code: 'UPGRADE_REGISTRY_UNREACHABLE' as const satisfies typeof ENVIRONMENT_CODES.UPGRADE_REGISTRY_UNREACHABLE,
            message: `npm is needed to look up the latest ${name} and is not on PATH: ${npm.reason}`, fix: 'check the network, the registry login and that npm is on PATH, or name the version: ./node_modules/@b00dea/cockpit/bin/cockpit.mjs upgrade --config <your cockpit.toml> <version>' })
        const lookup = step(npm.value, root, input.env, 'upgrade:latest', ['view', name, 'version', '--json'], LOOKUP_TIMEOUT_MS)
        const outcome = authenticatedExecutionOutcome(await dependencies.execute(lookup), lookup)
        const answer = outcome?.kind === 'complete' ? outcome.stdout.toString('utf8') : ''
        const published = outcome?.kind === 'complete' ? publishedVersion(answer) : undefined
        if (published === undefined) return refused({ severity: 'error' as const, code: 'UPGRADE_REGISTRY_UNREACHABLE' as const satisfies typeof ENVIRONMENT_CODES.UPGRADE_REGISTRY_UNREACHABLE,
            message: `the registry did not give the latest ${name} version (${outcome?.kind === 'complete' ? `the answer was not one version: ${answer.trim().split('\n').slice(0, 3).join(' | ').slice(0, 256)}` : outcome ? `${outcome.code}: ${outcome.stderr.toString('utf8').trim().split('\n').slice(0, 2).join(' | ').slice(0, 256)}` : 'the lookup could not be authenticated'})`,
            fix: 'check the network, the registry login and that npm is on PATH, or name the version: ./node_modules/@b00dea/cockpit/bin/cockpit.mjs upgrade --config <your cockpit.toml> <version>' })
        if (AGE_FILTER_NOTICE.test(answer) && compareVersions(published, installed) <= 0) {
            const real = await readLatestRelease(dependencies.releaseTransport)
            const latest = real.kind === 'known' && EXACT_VERSION.test(real.latestVersion) ? real.latestVersion : undefined
            return refused({ severity: 'error' as const, code: 'UPGRADE_LATEST_FILTERED' as const satisfies typeof ENVIRONMENT_CODES.UPGRADE_LATEST_FILTERED,
                message: `the package manager's minimum package age filter hid newer ${name} releases, so its latest answer (${published}) says nothing about whether installed ${installed} is current; `
                    + (latest ? `the registry's latest is ${latest}, so run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs upgrade ${latest} --config <your cockpit.toml>` : `the registry's latest could not be read (${real.kind === 'unknown' ? real.reason : 'unexpected answer'})`),
                fix: 'name the latest version the message gives (or look it up on the registry) instead of asking the package manager: ./node_modules/@b00dea/cockpit/bin/cockpit.mjs upgrade <version> --config <your cockpit.toml>' })
        }
        target = published
    } else if (!EXACT_VERSION.test(target)) return refused({ severity: 'error' as const, code: 'UPGRADE_VERSION_INVALID' as const satisfies typeof ENVIRONMENT_CODES.UPGRADE_VERSION_INVALID, target: '<version>',
        message: `"${target}" is not an exact version`, fix: 'give a full version such as 1.2.3, not a range or tag' })

    const order = compareVersions(target, installed)
    // Already at the requested or latest version is a finished upgrade, not a failure: it runs nothing
    // and exits 0, so an agent asked to upgrade does not treat a current install as broken.
    if (order === 0 || order < 0 && input.version === undefined) return { status: 0, result: { from: installed, to: installed, packageManager: lockfile.manager, dryRun: input.dryRun },
        diagnostics: [{ severity: 'info' as const, code: 'UPGRADE_ALREADY_CURRENT' as const satisfies typeof ENVIRONMENT_CODES.UPGRADE_ALREADY_CURRENT,
            message: order === 0 ? `already on ${installed}` : `installed ${installed} is newer than the latest published ${target}`,
            fix: 'nothing to upgrade; to move to another version name it: ./node_modules/@b00dea/cockpit/bin/cockpit.mjs upgrade --config <your cockpit.toml> <version>' }] }

    // An agent runs upgrade unprompted, so it never installs an older cockpit, whose sync would then run;
    // going back is a package-manager install, which the guard asks a person about.
    if (order < 0) return refused({ severity: 'error' as const, code: 'UPGRADE_VERSION_INVALID' as const satisfies typeof ENVIRONMENT_CODES.UPGRADE_VERSION_INVALID, target: '<version>',
        message: `${target} is older than the installed ${installed}; upgrade only moves forward`,
        fix: `to go back, a person installs it with the package manager, such as ${formatShellCommand([lockfile.manager, lockfile.verb, ...lockfile.flags, `${name}@${target}`])}, and confirms that version's sync the way it asks: \`${oneCommandLine(['npx --no cockpit approve'], root)}\` where that version has approve, otherwise ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml> --interactive in a terminal outside the agent` })
    const spec = `${name}@${target}`
    const installArgv = [lockfile.manager, lockfile.verb, ...lockfile.flags, spec]
    // Sync runs from the newly installed package's own entrypoint with this Node: a package manager's
    // shim (npx, pnpm's .bin script) is a launcher the guard cannot prove, so printing it would send an
    // agent to a command that is asked about or refused.
    const syncArgv = [`./node_modules/${name}/bin/cockpit.mjs`, 'sync', '--config', configPath]
    const result = { from: installed, to: target, packageManager: lockfile.manager,
        install: formatShellCommand(installArgv), sync: formatShellCommand(syncArgv), dryRun: input.dryRun }
    if (input.dryRun) return { status: 0, diagnostics: [],
        result: { ...result, next: 'nothing was run; drop --dry-run to install and sync' } }

    // A person who set cockpit-install to allow lets an agent install a release unprompted. The rule, and the branches
    // the install is compared with, are read from the configuration a person approved, the one last synced: the file
    // on disk may hold an edit made in the same call.
    const approved = input.agent ? await readApprovedGuardConfig(configPath) : undefined
    const approvedConfig = typeof approved === 'string' ? undefined : approved
    const agentInstalls = input.agent === true && guardRuleAction('cockpit-install', approvedConfig?.guards.rules) === 'allow'
    // Unattended, Git and the package manager run with the person's home and without variables that steer what they read.
    const env = agentInstalls ? { ...Object.fromEntries(Object.entries(input.env).filter(([name]) => !AGENT_STEERING_ENVIRONMENT.test(name))), HOME: userInfo().homedir } : input.env
    const before = await observeTree(root, env, dependencies.execute)
    const message = `chore: upgrade cockpit to ${target}`
    if (input.commit && typeof before === 'string') return refused({ severity: 'error' as const, code: 'UPGRADE_COMMIT_REFUSED' as const satisfies typeof ENVIRONMENT_CODES.UPGRADE_COMMIT_REFUSED,
        message: `--commit needs the cockpit root's Git state, and ${before}; nothing was installed`,
        fix: 'unstage what the upgrade does not write, by path, or run it where Git reads the cockpit root, then run the upgrade again; or drop --commit and commit the files its next steps name' })
    if (input.commit && typeof before !== 'string' && before.staged.length) return refused({ severity: 'error' as const, code: 'UPGRADE_COMMIT_REFUSED' as const satisfies typeof ENVIRONMENT_CODES.UPGRADE_COMMIT_REFUSED,
        message: `--commit commits only what the upgrade writes, and ${before.staged.join(', ')} ${before.staged.length === 1 ? 'is' : 'are'} already staged; nothing was installed`,
        fix: 'unstage what the upgrade does not write, by path, or run it where Git reads the cockpit root, then run the upgrade again; or drop --commit and commit the files its next steps name' })
    // The consumer's branch is made before the upgrade: once its files are dirty, switching to a branch
    // from the default branch refuses wherever a changed file also differs there.
    // A branch with no upstream yet is still a branch: one made with `git switch -c` has none until it is pushed.
    // A protected branch counts as the default does, which covers a local main when origin names no default;
    // one whose protection cannot be read is treated as protected.
    const guarded = typeof before !== 'string' && before.branch !== null ? await branchesNotToCommitOn(configPath) : undefined
    const branch = typeof before !== 'string' && (before.branch === null || before.files.size > 0
        || before.defaultRef !== undefined && `origin/${before.branch}` === before.defaultRef
        || guarded === undefined || guarded.includes(before.branch))
        ? `start a branch first: git switch -c cockpit-${target} ${typeof before !== 'string' && before.defaultRef || 'origin/<default branch>'}` : undefined

    // The install and its age exemption are a person's: an agent's run leaves them for approve.
    const approveCommand = await personApproveCommand(input.env, root)
    const branchCommand = branch && `git switch -c cockpit-${target} ${typeof before !== 'string' && before.defaultRef || 'origin/<default branch>'}`
    const approve = branchCommand
        ? `in a terminal outside the agent, run \`${oneCommandLine([branchCommand, approveCommand], root)}\` to start a branch first and approve the upgrade`
        : `in a terminal outside the agent, run \`${oneCommandLine([approveCommand], root)}\` to approve the upgrade`
    const personRequired = (why: string): UpgradeOutcome => ({ status: 2, result: { ...result, approve: approveCommand, next: approve },
        diagnostics: [{ severity: 'error' as const, code: 'UPGRADE_PERSON_REQUIRED' as const satisfies typeof ENVIRONMENT_CODES.UPGRADE_PERSON_REQUIRED,
            message: `upgrading cockpit from ${installed} to ${target} installs a new package version, which ${why}; nothing was installed${branch ? `; ${branch}` : ''}; `
                + 'the approval installs it and syncs, which binds this checkout\'s guard to it, a linked worktree\'s included, so no other sync or --bind-worktree follows',
            fix: 'in a terminal outside the agent, run `cd <the cockpit root> && npx --no cockpit approve`' }] })
    if (input.agent && !agentInstalls) return personRequired(typeof approved === 'string' ? `a person approves, since ${approved}` : 'a person approves')
    // Unattended, the install reads only package manager files the remote default branch holds: an agent's edit to
    // them, or to the lockfile, would run in an install no person saw, and a commit on its own branch, or an ignored
    // file, is still its edit.
    if (agentInstalls) {
        const unattended = 'a person approves here, since an agent\'s install reads only package manager files the remote default branch holds'
        // An agent that names another home would run the sync after the install, and the guard it binds, under it.
        if (input.env.HOME !== userInfo().homedir) return personRequired(`${unattended}, and HOME names ${input.env.HOME ?? 'nothing'}, not ${userInfo().homedir}, the home its settings come from`)
        if (typeof before === 'string') return personRequired(`${unattended} and ${before}`)
        // The search path is the agent's, and the install, the sync and the guard it binds run what it finds.
        const writable = await agentWritableDirectories(root, approvedConfig!, input.env)
        const planted = [manager.value.canonicalPath, before.git.canonicalPath, await realpath(process.execPath)]
            .find(path => writable.some(directory => { const below = relative(directory, path); return below !== '..' && !below.startsWith('../') }))
        if (planted) return personRequired(`${unattended}, and it would run ${planted}, which lies where an agent may write`)
        // Git's own variables can point it at another repository, configuration or transport, which would answer for origin.
        const gitEnv = Object.fromEntries(Object.entries(env).filter(([name]) => !/^GIT_/i.test(name)))
        const reviewed = await reviewedCommit(before, root, gitEnv, dependencies.execute, approvedConfig?.guards.protected_branches ?? [])
        if (typeof reviewed === 'string') return personRequired(`${unattended}, and ${reviewed}`)
        const differing = await packageManagerFilesDiffering(before, root, gitEnv, dependencies.execute, reviewed.commit)
        if (typeof differing === 'string') return personRequired(`${unattended} and ${differing}`)
        if (differing.length) return personRequired(`${unattended}, and ${differing.join(', ')} ${differing.length === 1 ? 'differs' : 'differ'} from origin/${reviewed.name}`)
    }
    // Nor does it take the package manager's or Node's settings from the agent's environment.
    const installEnv = agentInstalls ? Object.fromEntries(Object.entries(env).filter(([name]) => !PACKAGE_MANAGER_ENVIRONMENT.test(name))) : input.env
    // A person at approve installs past Safe Chain's minimum package age for cockpit alone, and only in
    // the install's own environment: the sync after it and every later command run without it.
    const exemption = { [AGE_EXEMPTION]: name }
    if (input.confirm && !await input.confirm({ title: `Upgrade cockpit from ${installed} to ${target}`,
        why: `this installs a new package version, with Safe Chain's minimum package age check waived for ${name} only`,
        details: [`runs ${formatShellCommand([`${AGE_EXEMPTION}=${name}`, ...installArgv])}`, `then ${result.sync}`,
            ...input.commit && typeof before !== 'string' ? [`then commits the files it changed on ${before.branch ?? 'a detached HEAD'} as "${message}"`] : []] })) {
        return { status: EXIT_CODES.cancelled, diagnostics: [], result: null }
    }

    // A package manager may remove the installed package before it fails to fetch the new one, so the
    // manifests are kept to be written back and the previous tree is reinstalled from them.
    const manifests = await Promise.all(['package.json', found[0]!].map(async file => {
        try { return { path: join(root, file), bytes: await readFile(join(root, file)) } }
        catch (error) { if (hasErrorCode(error, 'ENOENT')) return undefined; throw error }
    }))
    const install = step(manager.value, root, input.confirm ? { ...input.env, ...exemption } : installEnv, 'upgrade:install', installArgv.slice(1), INSTALL_TIMEOUT_MS)
    const installOutcome = authenticatedExecutionOutcome(await dependencies.execute(install), install)
    const installOutput = installOutcome?.kind === 'complete' ? '' : installOutcome ? `${installOutcome.stdout.toString('utf8')}\n${installOutcome.stderr.toString('utf8')}` : ''
    const installLines = installOutput.split('\n').map(line => line.trim()).filter(line => line !== '' && !INSTALL_NOISE.test(line))
    const installCause = (installLines.some(line => INSTALL_CAUSE.test(line)) ? installLines.filter(line => INSTALL_CAUSE.test(line)) : installLines).slice(-4)
    if (installOutcome?.kind !== 'complete') {
        // Under Safe Chain the age notice may print in the process wrapping approve, outside this output, so a
        // missing release while Safe Chain is on PATH is read as its refusal too.
        const safeChain = (await locateExecutable('safe-chain', input.env, root)).state === 'present'
        const ageRefused = AGE_FILTER_NOTICE.test(installOutput) || safeChain && NO_MATCHING_VERSION.test(installOutput)
        // Approve keeps the step after a failed install, so its rerun carries the exemption to the wrapper's filter.
        const rerun = `cd ${formatShellCommand([root])} && ${AGE_EXEMPTION}=${name} `
            + (input.confirm ? 'npx --no cockpit approve' : formatShellCommand([`./node_modules/${name}/bin/cockpit.mjs`, 'upgrade', target, '--config', configPath]))
        const restoreCommand = `cd ${formatShellCommand([root])} && ${formatShellCommand([lockfile.manager, ...FROZEN_INSTALL[lockfile.manager]!])}`
        let restored: string
        try {
            for (const manifest of manifests) if (manifest) await writeFile(manifest.path, manifest.bytes)
            const present = await stat(join(root, 'node_modules', name, 'bin', 'cockpit.mjs')).then(() => true, error => { if (hasErrorCode(error, 'ENOENT')) return false; throw error })
            if (present) restored = `; package.json, ${found[0]} and the installed ${installed} are as they were`
            else {
                const reinstall = step(manager.value, root, installEnv, 'upgrade:restore', FROZEN_INSTALL[lockfile.manager]!, INSTALL_TIMEOUT_MS)
                const done = authenticatedExecutionOutcome(await dependencies.execute(reinstall), reinstall)
                restored = done?.kind === 'complete' ? `; package.json, ${found[0]} and the installed ${installed} were restored`
                    : `; restoring the installed ${installed} failed too, so run: ${restoreCommand}`
            }
        } catch (error) {
            restored = `; restoring package.json and ${found[0]} failed (${errorCause(error)}), so put them back from Git and run: ${restoreCommand}`
        }
        return refused({ severity: 'error' as const, code: 'UPGRADE_INSTALL_FAILED' as const satisfies typeof ENVIRONMENT_CODES.UPGRADE_INSTALL_FAILED,
            message: `${result.install} failed (${installOutcome ? `${installOutcome.code}, exit ${installOutcome.execution.exitCode}: ${installCause.join(' | ').slice(0, 512)}` : 'the outcome could not be authenticated'})`
                + (TARBALL_NOT_SERVED.test(installOutput) ? `; npm has not served this version yet; retry in a few minutes` : '') + restored
                + (safeChain && ageRefused ? `; Safe Chain's minimum package age check refused ${spec}, a release younger than its minimum age. It reads the exemption only from the command it wraps, so ${input.confirm ? 'the step still waits; ' : ''}${input.agent ? 'a person runs it again in a terminal outside the agent' : 'run it again'} as: ${rerun}`
                    : ageRefused ? `; the package manager's package-age filter refused ${spec}, a release that is too new: wait until it is older than the filter's minimum age, or exempt ${name} in your package manager's age-filter settings` : ''),
            fix: 'fix what the package manager reported (is the version published?), then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs upgrade --config <your cockpit.toml> <version>' })
    }

    const node = await resolveExecutablePath(process.execPath)
    if (node.state !== 'available') return refused({ severity: 'error' as const, code: 'UPGRADE_SYNC_FAILED' as const satisfies typeof ENVIRONMENT_CODES.UPGRADE_SYNC_FAILED,
        message: `${spec} is installed but the running Node could not be resolved: ${node.reason}`, fix: 'act on what sync reported above, then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml>' })
    const synced = await dependencies.executeForeground({ executable: node.value,
        argv: [join(root, 'node_modules', name, 'bin', 'cockpit.mjs'), ...syncArgv.slice(1)], cwd: root, env: installEnv })
    if (synced.kind !== 'complete' || synced.exitCode !== 0) return refused({ severity: 'error' as const, code: 'UPGRADE_SYNC_FAILED' as const satisfies typeof ENVIRONMENT_CODES.UPGRADE_SYNC_FAILED,
        message: `${spec} is installed but sync did not finish (${synced.kind === 'refusal' ? synced.code : `exit ${synced.exitCode}`}); the generated files are still those of ${installed}`,
        fix: 'act on what sync reported above, then run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml>' }, synced.exitCode === 0 ? 1 : synced.exitCode)

    let upgradeSteps: string | string[]
    try {
        const notes = upgradeNotes(await readFile(join(root, 'node_modules', name, 'CHANGELOG.md'), 'utf8'), installed, target)
        upgradeSteps = notes.length === 0 ? 'the changelog lists no Upgrade: steps between these versions' : notes
    } catch (error) {
        upgradeSteps = `the installed package's CHANGELOG.md could not be read (${hasErrorCode(error, 'ENOENT') ? 'missing' : errorCause(error)}); release notes: ${npmPage(target)}`
    }

    // The files the upgrade wrote are those whose content differs from before it ran. One that already
    // held edits would carry them into the upgrade's commit, so it is named for review instead.
    const after = typeof before === 'string' ? before : await observeTree(root, env, dependencies.execute)
    const changed = typeof before === 'string' || typeof after === 'string' ? undefined
        : [...after.files].filter(([path, digest]) => before.files.get(path) !== digest).map(([path]) => path).sort()
    const held = changed?.filter(path => typeof before !== 'string' && before.files.has(path)) ?? []
    // The commit names its paths, so whatever else is staged stays out of it.
    const commitCommand = changed && `${formatShellCommand(['git', 'add', '--', ...changed])} && ${formatShellCommand(['git', 'commit', '-m', message, '--', ...changed])}`
    const checks = `run \`${oneCommandLine([cockpitCommand('check', { config: configPath }), cockpitCommand('doctor', { config: configPath })])}\``
    // Safe Chain's wrapper prints its own summary once approve exits, which reads like a failure of the install.
    const safeChainNote = input.confirm && (await locateExecutable('safe-chain', input.env, root)).state === 'present'
        ? 'Safe Chain may print "Some package versions were suppressed" after this: that is its notice about other versions its age check hid; this install finished' : undefined
    const next = (committed: boolean) => [
        safeChainNote,
        committed ? undefined : branch && `${branch} (best run before the upgrade)`,
        committed ? `committed exactly the files the upgrade changed as "${message}": ${changed!.join(' ')}`
            : !changed ? 'review git diff, then commit package.json, the lockfile and the regenerated files together'
                : !changed.length ? 'the upgrade changed no file in the Git tree, so there is nothing to commit'
                    : `${held.length ? `review ${held.join(', ')} first, which held changes before the upgrade; then ` : ''}review git diff, then commit exactly the files the upgrade changed: ${commitCommand}`,
        checks,
    ].filter(Boolean).join('\n')
    // The sync binds the guard to the cockpit it runs, the one just installed, so a worktree upgraded here needs no bind after it.
    const finished = { ...result, upgradeSteps, guard: `the sync bound the guard of ${root} to ${spec}, so no other sync or --bind-worktree follows` }
    if (!input.commit) return { status: 0, diagnostics: [], result: { ...finished, next: next(false) } }

    const uncommitted = (reason: string): UpgradeOutcome => ({ status: 2, result: { ...finished, next: next(false) },
        diagnostics: [{ severity: 'error' as const, code: 'UPGRADE_COMMIT_FAILED' as const satisfies typeof ENVIRONMENT_CODES.UPGRADE_COMMIT_FAILED,
            message: `${spec} is installed and synced, but ${reason}`,
            fix: 'review the files the message names, then commit exactly the files the upgrade changed by path, as the next steps say' }] })
    if (typeof after === 'string') return uncommitted(`its Git state could not be read again (${after}), so nothing was committed`)
    if (!changed?.length) return uncommitted('it changed no file in the Git tree, so nothing was committed')
    if (held.length) return uncommitted(`${held.join(', ')} held changes before the upgrade, so nothing was committed`)
    // Anything else that wrote while the install ran would ride along, so the person at approve sees the
    // exact list before it is staged.
    if (input.confirm && !await input.confirm({ title: `Commit the upgrade to ${target} as "${message}"`,
        why: 'these files changed while the upgrade ran; one that something else changed meanwhile would be committed with it',
        details: changed })) return uncommitted('the person declined the commit, so nothing was committed')
    // Staged by explicit literal path, never by directory, glob or `-A`, and committed with the repository's own hooks.
    for (const [id, args] of [['upgrade:git-add', ['--literal-pathspecs', 'add', '--', ...changed]],
        ['upgrade:git-commit', ['--literal-pathspecs', 'commit', '-m', message, '--', ...changed]]] as const) {
        const write = step(after.git, root, input.env, id, args, INSTALL_TIMEOUT_MS)
        const outcome = authenticatedExecutionOutcome(await dependencies.execute(write), write)
        if (outcome?.kind !== 'complete') {
            const output = outcome ? `${outcome.stdout.toString('utf8')}\n${outcome.stderr.toString('utf8')}`.trim().split('\n').slice(-4).join(' | ').slice(0, 512) : 'the outcome could not be authenticated'
            return uncommitted(`git ${args[1]} failed (${output})${id === 'upgrade:git-commit' ? `; ${changed.join(', ')} ${changed.length === 1 ? 'stays' : 'stay'} staged` : ''}`)
        }
    }
    return { status: 0, diagnostics: [], result: { ...finished, committed: changed, next: next(true) } }
}
