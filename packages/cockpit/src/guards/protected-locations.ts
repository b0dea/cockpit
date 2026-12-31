// Owns the machine facts behind the guard protections: the directories holding the code the
// running guard loads, the command search path directories inside the allowed roots, the identity
// of every file in the root secrets directory, the environment and secrets names below a searched
// tree or tracked by a repository, and which launcher spellings start the installed cockpit. It reads
// the filesystem and asks Git, and decides nothing; the guard application filters these facts into the
// policy and the evaluator turns them into hard denials.
import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { readBoundedFile } from '../bounded-read.js'
import { parse as parseYaml } from 'yaml'
import { basename, dirname, join, posix, relative, resolve } from 'node:path'

import { documentsDotenv, ENVIRONMENT_CODES, snapshotExecutionStep, type ExecutionStep, RefusalError } from '../environment/contract.js'
import { GIT_CHILD_CONFIG, GUARD_EXECUTABLE_SEARCH_PATH, type ResolvedExecutable } from '../environment/executable.js'
import { authenticatedExecutionOutcome, type ExecuteProbeOutcome } from '../environment-exec/execute.js'
import { instructionRisk } from './instruction-frontmatter.js'
import { agentInstructionFile, foldGuardSpelling, GUARD_ARCHIVE_ENTRIES, GUARD_LOCATION_LIMITS, GUARD_SECRET_FILE_LIMIT, guardIdentity, isSensitiveGuardName, plantedAgentControl, runsFromCheckout, globReaches, globSource, type GitStagedListing, type GitTreeTarget } from './evaluator.js'

function missing(error: unknown): boolean { return (error as NodeJS.ErrnoException).code === 'ENOENT' }

/** The directory Node loads a bare specifier from: the nearest `node_modules/<name>` above `from`. */
function installedPackage(from: string, name: string): string {
    for (let directory = from; ; directory = dirname(directory)) {
        const candidate = join(directory, 'node_modules', name)
        try {
            if (lstatSync(candidate)) return candidate
        } catch (error) {
            if (!missing(error)) throw error
        }
        if (dirname(directory) === directory) throw new RefusalError(`guard dependency ${name} is not installed above ${from}`)
    }
}

/**
 * The running cockpit package and every package it loads, each under the spelling it was found by
 * and its real path, plus the consumer's `node_modules` spelling of the package when that is a link
 * to it. The guard authenticates only its entry point, so all of these are controls.
 */
export function guardInstalledDirectories(packageRoot: string, consumerRoot: string): readonly string[] {
    const found = new Set<string>()
    const visited = new Set<string>()
    const pending = [packageRoot]
    const { name } = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as { name: string }
    const linked = join(consumerRoot, 'node_modules', name)
    try {
        if (realpathSync(linked) === realpathSync(packageRoot)) pending.push(linked)
    } catch (error) {
        if (!missing(error)) throw error
    }
    while (pending.length) {
        const spelled = pending.pop()!
        const real = realpathSync(spelled)
        found.add(spelled).add(real)
        if (visited.has(real)) continue
        visited.add(real)
        if (found.size > GUARD_LOCATION_LIMITS.packageDirectories) throw new RefusalError(`guard package closure exceeds ${GUARD_LOCATION_LIMITS.packageDirectories} directories`)
        const manifest = JSON.parse(readFileSync(join(real, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> }
        for (const name of Object.keys(manifest.dependencies ?? {})) pending.push(installedPackage(real, name))
    }
    return [...found].sort()
}

/**
 * Absolute search path entries, and their real paths, that lie inside an allowed root. A relative
 * entry resolves against whatever directory a command runs in, so it names no fixed location.
 */
export function guardSearchDirectories(searchPath: string, allowedRoots: readonly string[]): readonly string[] {
    const inside = (path: string) => allowedRoots.some((root) => path === root || path.startsWith(`${root}/`))
    const found = new Set<string>()
    for (const entry of searchPath.split(':')) {
        if (!entry.startsWith('/')) continue
        const spelled = posix.normalize(entry).replace(/(?<=.)\/+$/, '')
        const candidates = [spelled]
        try { candidates.push(realpathSync(spelled)) } catch (error) { if (!missing(error)) throw error }
        for (const candidate of candidates) if (inside(candidate)) found.add(candidate)
    }
    if (found.size > GUARD_LOCATION_LIMITS.searchPathDirectories) throw new RefusalError(`guard search path exceeds ${GUARD_LOCATION_LIMITS.searchPathDirectories} directories inside the allowed roots`)
    return [...found].sort()
}

/** The first entry of `searchPath` that is not absolute, an empty one included, or null when there is none. */
export function guardSearchPathRelativeEntry(searchPath: string): string | null {
    return searchPath.split(':').find((entry) => !entry.startsWith('/')) ?? null
}

/** Directory entries a recursive search may walk before the guard stops proving what it reads. */
const GUARD_SEARCH_ENTRY_LIMIT = 20_000

const sensitiveName = isSensitiveGuardName

/**
 * Every path at or below `path` whose case-folded name starts with `.env` or is `.secrets`, of any
 * type, without following links, as a recursive search would reach it; null once the walk passes
 * `entryLimit` entries or finds more than the sensitive path bound. A missing path has none. With
 * `followsLinks`, for a tool that follows them, null as well once the walk meets a link.
 */
export function guardSensitivePathsBelow(path: string, entryLimit = GUARD_SEARCH_ENTRY_LIMIT, followsLinks = false): readonly string[] | null {
    return namedPathsBelow(path, sensitiveName, true, entryLimit, followsLinks)
}

/**
 * Every path at or below `path` named as what runs from a checkout (an agent tool's configuration, a guard
 * directory, a repository's `.git`, Git hook managers' directories or direnv's `.envrc`), walked as guardSensitivePathsBelow walks, without
 * entering one it found: one found is enough to name, and a repository's objects would spend the walk's bound.
 */
export function guardCarriedPathsBelow(path: string, entryLimit = GUARD_SEARCH_ENTRY_LIMIT, followsLinks = false): readonly string[] | null {
    return namedPathsBelow(path, name => runsFromCheckout(foldGuardSpelling(name)), false, entryLimit, followsLinks)
}

function namedPathsBelow(path: string, named: (name: string) => boolean, entersNamed: boolean, entryLimit: number, followsLinks: boolean): readonly string[] | null {
    let status
    try { status = lstatSync(path) } catch (error) { if (missing(error)) return []; throw error }
    const found = named(basename(path)) ? [path] : []
    const pending = status.isDirectory() && (entersNamed || !found.length) ? [path] : []
    let seen = 0
    while (pending.length) {
        const directory = pending.pop()!
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
            if (++seen > entryLimit || followsLinks && entry.isSymbolicLink()) return null
            const child = join(directory, entry.name)
            const hit = named(entry.name)
            if (hit && found.push(child) > GUARD_LOCATION_LIMITS.sensitivePaths) return null
            if (entry.isDirectory() && (entersNamed || !hit)) pending.push(child)
        }
    }
    return found.sort()
}

export type GuardExecute = (step: ExecutionStep) => Promise<ExecuteProbeOutcome>

// A repository's index and work tree can each list hundreds of thousands of paths.
const GIT_LIST_BYTES = 16_777_216
// What one staging pathspec may list before the guard walks it instead.
const GUARD_STAGED_PATHS = 256
// Ignored entries Git lists below a searched tree, each ignored directory once. Each costs at most a
// check of its not-yet-seen ancestors for a repository boundary, the work of one step of the walk,
// so the walk's budget bounds it.
const GUARD_IGNORED_ENTRY_LIMIT = GUARD_SEARCH_ENTRY_LIMIT

/**
 * The NUL-separated paths `git <args>` prints in `repository`, with an empty answer for exit 1, or
 * null when Git did not answer. The configuration overrides keep Git from running the fsmonitor
 * program or trusting its untracked cache, and match ignore rules case-sensitively, as ripgrep does.
 */
/**
 * Where Git finds the person's global configuration: HOME and XDG_CONFIG_HOME from the environment the
 * hook runs in. Both lie outside the roots, which agents do not write, so the configuration is the person's.
 */
export type GuardGitEnvironment = Readonly<{ HOME?: string; XDG_CONFIG_HOME?: string; GIT_ATTR_SOURCE?: string; PATH?: string; SSH_AUTH_SOCK?: string; GIT_TERMINAL_PROMPT?: string }>
/** The names a tree with no entries has under each object format, which Git resolves without the repository storing it. */
const EMPTY_TREES = ['sha1', 'sha256'].map(format => createHash(format).update('tree 0\0').digest('hex'))

/** Git's NUL-separated output, without empty fields, or with them (`keepEmpty`) where an empty field is a value, as an attribute's is. */
async function gitPaths(git: ResolvedExecutable, repository: string, args: readonly string[], execute: GuardExecute, env: GuardGitEnvironment = {},
    keepEmpty = false, timeoutMs = 10_000): Promise<readonly string[] | null> {
    const step = snapshotExecutionStep({
        id: 'guard-git-paths',
        argv: [git.canonicalPath, '-C', repository, `--work-tree=${repository}`, ...GIT_CHILD_CONFIG, '-c', 'core.untrackedCache=false', '-c', 'core.ignoreCase=false', ...args],
        argv0: git.invocationPath, cwd: repository, env: { ...env }, timeoutMs,
        stdoutLimitBytes: GIT_LIST_BYTES, stderrLimitBytes: 65_536, paths: [repository], ports: [], labels: { action: 'guard-git-paths' },
        expected: [{ kind: 'path', target: repository, state: 'repository' }],
        consumedFiles: [{ path: git.canonicalPath, sha256: git.sha256, maxBytes: 536_870_912, argvIndexes: [0], executable: true, executionMode: git.executionMode }],
        filesystemChecks: [], compensation: [],
    })
    if (!step) throw new RefusalError(`guard Git query could not be planned in ${repository}`)
    const outcome = authenticatedExecutionOutcome(await execute(step), step)
    if (outcome?.kind === 'complete') {
        const fields = outcome.stdout.toString('utf8').split('\0')
        return keepEmpty ? fields.slice(0, fields.at(-1) === '' ? -1 : undefined) : fields.filter(Boolean)
    }
    return outcome?.kind === 'refusal' && outcome.code === ENVIRONMENT_CODES.EXECUTION_STEP_FAILED
        && outcome.execution.exitCode === 1 && outcome.execution.signal === null ? [] : null
}

/**
 * Every member name an archive lists, as `tar -tf` or `unzip -Z1` prints one per line, and whether any
 * member is a link, symbolic or hard, as the long listing marks one (`l` or `h`, or bsdtar's ` link to `);
 * null when the tool cannot read it or it lists more than GUARD_ARCHIVE_ENTRIES. tar detects compression itself.
 */
export async function guardArchiveEntries(archive: string, format: 'tar' | 'zip', tool: ResolvedExecutable, execute: GuardExecute): Promise<Readonly<{ entries: readonly string[]; links: boolean }> | null> {
    const names = await archiveListing(archive, tool, execute, format === 'tar' ? ['-tf', archive] : ['-Z1', archive])
    const long = await archiveListing(archive, tool, execute, format === 'tar' ? ['-tvf', archive] : ['-Z', archive])
    if (names === null || long === null) return null
    const entries = names.split('\n').filter(Boolean)
    return entries.length <= GUARD_ARCHIVE_ENTRIES ? { entries, links: long.split('\n').some(line => /^[lh]/.test(line) || line.includes(' link to ')) } : null
}

async function archiveListing(archive: string, tool: ResolvedExecutable, execute: GuardExecute, args: readonly string[]): Promise<string | null> {
    const step = snapshotExecutionStep({
        id: 'guard-archive-entries',
        argv: [tool.canonicalPath, ...args],
        argv0: tool.invocationPath, cwd: dirname(archive), env: { LC_ALL: 'C' }, timeoutMs: 10_000,
        stdoutLimitBytes: GIT_LIST_BYTES, stderrLimitBytes: 65_536, paths: [], ports: [], labels: { action: 'guard-archive-entries' }, expected: [],
        consumedFiles: [{ path: tool.canonicalPath, sha256: tool.sha256, maxBytes: 536_870_912, argvIndexes: [0], executable: true, executionMode: tool.executionMode }],
        filesystemChecks: [], compensation: [],
    })
    if (!step) throw new RefusalError(`the listing of ${archive} could not be planned`)
    const outcome = authenticatedExecutionOutcome(await execute(step), step)
    return outcome?.kind === 'complete' ? outcome.stdout.toString('utf8') : null
}

// A `.gitignore` is a short list of patterns; one past this is not read.
const IGNORE_FILE_BYTES = 1_048_576

/**
 * Whether Git and ripgrep may disagree on what an ignore line matches. They compile globs with
 * different engines: ripgrep reads `{a,b}` as alternatives where Git matches the braces literally,
 * does not know POSIX classes such as `[[:alpha:]]`, and in older releases refuses a `**` that is not
 * a whole path component, skipping the line. Git trims only trailing spaces where ripgrep trims any
 * trailing whitespace. Each lets Git ignore a file ripgrep reads, so the walk decides instead of
 * Git's list. A backslash escape counts too: no check here proves both engines read every escape alike.
 */
function divergentIgnoreLine(line: string): boolean {
    if (line.startsWith('#')) return false
    const pattern = line.replace(/^!/, '')
    return /[{}\\]|\[[:=.]|\s$/u.test(pattern) || pattern.split('/').some(component => component.includes('**') && component !== '**')
}

function present(path: string): boolean {
    try { lstatSync(path); return true } catch (error) { if (missing(error)) return false; throw error }
}

/** The nearest directory at or above `directory` holding a `.git` entry, or undefined. */
function repositoryAbove(directory: string): string | undefined {
    for (let cursor = directory; ; cursor = dirname(cursor)) {
        if (present(join(cursor, '.git'))) return cursor
        if (dirname(cursor) === cursor) return undefined
    }
}

/**
 * The paths a default ripgrep search of `path` reads that are named `.env*`, lie below a `.secrets`
 * directory or are one of `watched`, each reported at its first such name, as Git lists what the
 * enclosing repository does not ignore; null past the sensitive path bound. Undefined when Git
 * did not answer or its list cannot stand for ripgrep's: outside a repository, through a
 * nested repository or submodule, below an `.ignore` or `.rgignore` file, which ripgrep reads and Git
 * does not, or when the search names an ignored directory, whose children ripgrep may still read.
 *
 * Only `.gitignore` files are applied: ripgrep reads those, the repository's exclude file and the
 * global excludes file, but finds the global one by other rules than Git, so Git applying fewer
 * lists more. Hidden paths are kept where the search may read them: a type such as `rg -t sh` reads `.env`.
 * Undefined as well when a `.gitignore` Git reads holds a line the two may match differently, or when `glob`, the
 * components of a shell glob below `path`, can name an ignored entry, which ripgrep reads as a path it is given.
 * `hiddenHere` says the search is `rg --hidden <pattern> .` from `path`: ripgrep 14.1.1 then reads a hidden entry
 * directly in it that only an ignore file above it ignores, so such an entry that may hold a secret is undefined too.
 * `readsHidden` says whether the search enters the hidden directory, or reads the hidden file, at a path below `path`: one
 * that skips them reads no `.secrets` directory or `.env` file, and no repository nested in one, as an agent's own worktree
 * is, unless an ignore file's `!` pattern names that entry: a `.gitignore`, the repository's exclude file or the person's
 * global one, which `env` locates. A shell glob hands ripgrep the entries it expands to, hidden or not.
 */
export async function guardUnignoredSensitivePaths(path: string, watched: readonly string[], git: ResolvedExecutable, execute: GuardExecute,
    glob: readonly string[] = [], hiddenHere = false, readsHidden: (path: string, directory: boolean) => boolean = () => true, env: GuardGitEnvironment = {}): Promise<readonly string[] | null | undefined> {
    // ripgrep reads a path it is named whatever ignores it, and one such name already decides.
    if (sensitiveName(basename(path))) return [path]
    const status = lstatSync(path)
    // A case-insensitive volume finds `SRC` where Git's pathspec and ignore rules see only `src`.
    if (realpathSync.native(path) !== path) return undefined
    const start = status.isDirectory() ? path : dirname(path)
    for (let cursor = start; ; cursor = dirname(cursor)) {
        if (present(join(cursor, '.ignore')) || present(join(cursor, '.rgignore'))) return undefined
        if (dirname(cursor) === cursor) break
    }
    const repository = repositoryAbove(start)
    if (repository === undefined) return undefined
    const below = relative(repository, path)
    // check-ignore takes no pathspec magic, so a name it would read as magic or a wildcard is walked.
    if (/^:|[*?[\\]/.test(below)) return undefined
    const scope = below === '' ? [] : [`:(literal)${below}`]
    // `--directory` names an ignored directory once instead of reading everything below it, which
    // ripgrep skips as well; listing every ignored entry, not only protected names, keeps each
    // directory Git collapsed in view whatever its name.
    const [named, cached, others, ignored] = await Promise.all([
        below === '' ? [] : gitPaths(git, repository, ['check-ignore', '--no-index', '--', below], execute),
        gitPaths(git, repository, ['ls-files', '-z', '--stage', '--', ...scope], execute),
        gitPaths(git, repository, ['ls-files', '-z', '--others', '--exclude-per-directory=.gitignore', '--', ...scope], execute),
        gitPaths(git, repository, ['ls-files', '-z', '--others', '--ignored', '--directory', '--exclude-per-directory=.gitignore', '--', ...scope], execute),
    ])
    if (named?.length !== 0 || cached === null || others === null || ignored === null || ignored.length > GUARD_IGNORED_ENTRY_LIMIT) return undefined
    const folded = watched.map(foldGuardSpelling)
    // A watched directory, such as a declared secret path, holds every entry below it.
    const isWatched = (absolute: string) => { const spelled = foldGuardSpelling(absolute); return folded.some(path => spelled === path || spelled.startsWith(`${path}/`)) }
    const hidden = hiddenHere && below !== '' ? ignored.filter(entry => /^\.[^/]*\/?$/.test(entry.slice(below.length + 1))) : []
    // An execution step holds at most 1,024 arguments, Git's own among them.
    if (hidden.length > 1_000) return undefined
    // Each line is `<file whose pattern decided>:<line>:<pattern><tab><path>`; a name Git quotes matches none.
    const decided = hidden.length ? await gitPaths(git, repository, ['check-ignore', '--no-index', '-v', '--', ...hidden], execute) : []
    if (decided === null) return undefined
    const here = decided.join('').split('\n').filter(line => line.startsWith(`${below}/.gitignore:`))
    const ignoredHere = (entry: string) => here.some(line => line.endsWith(`\t${entry}`))
    const boundaries = new Map<string, boolean>()
    // ripgrep stops applying the ignore files above a directory holding `.git` or `.jj`, which Git
    // does not, so what Git ignores below such a directory may still be read.
    const belowBoundary = (directory: string): boolean => {
        if (directory === repository) return false
        let known = boundaries.get(directory)
        if (known === undefined) {
            known = ['.git', '.jj'].some(name => present(join(directory, name))) || belowBoundary(dirname(directory))
            boundaries.set(directory, known)
        }
        return known
    }
    for (const entry of ignored) {
        const names = entry.split('/').filter(Boolean)
        if (names.some(name => ['.ignore', '.rgignore'].includes(foldGuardSpelling(name)))) return undefined
        const absolute = join(repository, ...names)
        if (absolute !== path && !absolute.startsWith(`${path}/`)) return undefined
        const below = relative(path, absolute).split('/')
        if (glob.length >= below.length && globReaches(glob, below)) return undefined
        // A collapsed directory may hold anything; a file matters only under a protected name.
        const protectedEntry = entry.endsWith('/') || names.some(sensitiveName) || isWatched(absolute)
        if (protectedEntry && (belowBoundary(dirname(absolute)) || hidden.includes(entry) && !ignoredHere(entry))) return undefined
    }
    const listed: string[] = []
    for (const line of cached) {
        const tab = line.indexOf('\t')
        // A submodule's work tree is ripgrep's to search and absent from this index.
        if (tab < 0 || line.startsWith('160000 ')) return undefined
        listed.push(line.slice(tab + 1))
    }
    // Whether an ignore or shell pattern may name an entry; a class, brace or escape, which engines read differently, may name any.
    const mayName = (pattern: string, name: string) => /[[\]{}\\]/.test(pattern) || new RegExp(`^${globSource(pattern)}$`).test(name)
    // The hidden entries the search skips that hold a protected path or a nested repository.
    const skipped = new Set<string>()
    const skips = (names: readonly string[], directory: boolean) => {
        const at = names.findIndex((name, index) => name.startsWith('.') && !(index < glob.length && mayName(glob[index]!, name)) && !readsHidden(names.slice(0, index + 1).join('/'), directory || index < names.length - 1))
        if (at >= 0) skipped.add(names[at]!)
        return at >= 0
    }
    for (const entry of others) {
        // Git names an untracked nested repository as a directory and lists nothing inside it.
        if (entry.endsWith('/')) {
            if (!skips(relative(path, join(repository, entry)).split('/'), true)) return undefined
            continue
        }
        listed.push(entry)
    }
    const read = listed.filter(entry => {
        const absolute = join(repository, entry)
        const names = relative(path, absolute).split('/')
        return absolute === path || !names.some(sensitiveName) && !isWatched(absolute) || !skips(names, false)
    })
    // Git reads the `.gitignore` in each directory it enters: those from the repository down to the
    // search, and those it lists below it under any status. One that is not a plain file, such as a
    // link Git declines to follow and ripgrep follows, is not proven to say the same to both.
    const ignoreFiles = new Set<string>()
    for (let cursor = start; ; cursor = dirname(cursor)) {
        ignoreFiles.add(join(cursor, '.gitignore'))
        if (cursor === repository) break
    }
    for (const entry of [...listed, ...ignored]) if (foldGuardSpelling(basename(entry)) === '.gitignore') ignoreFiles.add(join(repository, entry))
    // A `!` pattern lifts the entry its last component names; one for files below a hidden directory, as `!.secrets/*.example`
    // is, leaves the directory skipped, and what it names unread.
    const lifts = (text: string) => skipped.size > 0 && text.split('\n').some(line => {
        const last = line.startsWith('!') ? line.slice(1).trimEnd().split('/').filter(Boolean).at(-1) : undefined
        return last !== undefined && [...skipped].some(name => mayName(last, name))
    })
    if (skipped.size) {
        const [exclude, global] = await Promise.all([
            gitPaths(git, repository, ['rev-parse', '--path-format=absolute', '--git-path', 'info/exclude'], execute),
            gitPaths(git, repository, ['config', '--null', '--type=path', '--get-all', 'core.excludesFile'], execute, env),
        ])
        if (exclude?.length !== 1 || global === null) return undefined
        const configuration = env.XDG_CONFIG_HOME || env.HOME && join(env.HOME, '.config')
        for (const file of [exclude[0]!.replace(/\n$/, ''), ...global.map(item => resolve(repository, item)), ...configuration ? [join(configuration, 'git/ignore')] : []]) {
            let content
            // Dotfile managers link the person's file, so it is read where the link leads.
            try { content = readBoundedFile(realpathSync(file), IGNORE_FILE_BYTES) } catch (error) { if (missing(error)) continue; return undefined }
            if (content.kind === 'too-large' || lifts(content.bytes.toString('utf8'))) return undefined
        }
    }
    for (const file of ignoreFiles) {
        // A symbolic link or non-regular file is not proven to say the same to Git and ripgrep, and an oversized one is not read.
        let content
        try { content = readBoundedFile(file, IGNORE_FILE_BYTES) } catch (error) {
            if (missing(error)) continue
            if (['ELOOP', 'EISDIR', 'ENXIO'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined
            throw error
        }
        if (content.kind === 'too-large') return undefined
        // ripgrep stops reading an ignore file at its first line that is not UTF-8; Git reads on.
        let text: string
        try { text = new TextDecoder('utf-8', { fatal: true }).decode(content.bytes) } catch (error) {
            if (error instanceof TypeError && (error as NodeJS.ErrnoException).code === 'ERR_ENCODING_INVALID_ENCODED_DATA') return undefined
            throw error
        }
        if (text.split('\n').some(divergentIgnoreLine)) return undefined
        if (lifts(text)) return undefined
    }
    const found = new Set<string>()
    for (const entry of read) {
        if (entry.split('/').some(name => ['.ignore', '.rgignore'].includes(foldGuardSpelling(name)))) return undefined
        const absolute = join(repository, entry)
        // Every query is scoped to `path`, so an entry outside it is a spelling Git and the volume disagree on.
        if (absolute !== path && !absolute.startsWith(`${path}/`)) return undefined
        const names = absolute === path ? [] : relative(path, absolute).split('/')
        const first = names.findIndex(sensitiveName)
        if (first >= 0) found.add(join(path, ...names.slice(0, first + 1)))
        else if (isWatched(absolute)) found.add(absolute)
        if (found.size > GUARD_LOCATION_LIMITS.sensitivePaths) return null
    }
    return [...found].sort()
}

/**
 * Every changed or untracked path a `git add` of `pathspec` from `cwd` can stage, as absolute paths: what Git lists as
 * modified (deletions included) or untracked below the pathspec, with only the `.gitignore` files applied, so a
 * global or repository exclude, which an agent can set aside for one command, hides nothing. Matched without regard
 * to case, as a case-insensitive volume or GIT_ICASE_PATHSPECS can, with ignore rules applied both with and without regard to case. `literal` names one path exactly, as
 * `:(literal)` does; otherwise the pathspec is a glob, and `:/` is the whole tree, which `git add -A` and `-u` stage
 * without a pathspec. `tracked` lists only modified and deleted paths, which `-u` and `git commit` stage; `index` lists
 * every path the index holds, changed or not, which `git rm` removes; `against` lists every path where the index differs
 * from a revision, which `git restore --staged` and `git reset` set back to it; `status` lists every uncommitted change in
 * the whole tree, staged, untracked or inside a submodule. Undefined when
 * it holds other magic, lies outside the repository, its directory's own spelling holds a glob character, or Git did
 * not answer; null past the path bound.
 */
export async function guardStagedPaths(cwd: string, pathspec: string, literal: boolean, git: ResolvedExecutable, execute: GuardExecute,
    tracked: GitStagedListing = false): Promise<readonly string[] | null | undefined> {
    const whole = !literal && pathspec === ':/'
    if (!literal && !whole && pathspec.startsWith(':')) return undefined
    const repository = repositoryAbove(cwd)
    if (repository === undefined) return undefined
    // Git prefixes a pathspec with the working directory's path as literal text, which a glob from the top cannot spell.
    if (!whole && /[*?[\\]/.test(relative(repository, cwd))) return undefined
    const fromTop = whole ? '' : relative(repository, resolve(cwd, pathspec))
    if (fromTop === '..' || fromTop.startsWith('../') || posix.isAbsolute(fromTop)) return undefined
    const scoped = `:(icase${literal ? ',literal' : ''})${fromTop}`
    if (typeof tracked === 'object') {
        // A revision spelled like an option is never one Git compares with.
        if (tracked.against.startsWith('-')) return undefined
        const differing = await gitPaths(git, repository, ['diff', '--cached', '--no-ext-diff', '--no-renames', '--name-only', '-z', tracked.against, '--', scoped], execute)
        if (differing === null) return undefined
        const unique = [...new Set(differing)]
        return unique.length > GUARD_STAGED_PATHS ? null : unique.map(path => join(repository, path)).sort()
    }
    if (tracked === 'status') {
        // Each entry is a two-letter state, a space and the path.
        const entries = await gitPaths(git, repository, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=normal', '--ignore-submodules=none', '--', scoped], execute)
        return entries === null ? undefined : entries.length > GUARD_STAGED_PATHS ? null : entries.map(entry => join(repository, entry.slice(3))).sort()
    }
    // Ignore patterns, a `!` re-inclusion among them, match by case as core.ignoreCase says, so both answers are listed.
    const listings = await Promise.all(['false', 'true'].map(ignoreCase => gitPaths(git, repository, ['-c', `core.ignoreCase=${ignoreCase}`, 'ls-files', '-z',
        ...tracked === 'index' ? ['--cached'] : ['--modified', ...tracked ? [] : ['--others'], '--exclude-per-directory=.gitignore'], '--', scoped], execute)))
    if (listings.some(listed => listed === null)) return undefined
    const unique = [...new Set(listings.flatMap(listed => listed!))]
    return unique.length > GUARD_STAGED_PATHS ? null : unique.map(path => join(repository, path)).sort()
}

/**
 * Of the files a Git command run from `cwd` prints, each one named `.env*`, lying below a `.secrets` or `.env*` directory, or
 * one of `watched` or below it. `listing` is the command that lists them, as gitPrintedFiles words it. Documentation
 * names are left out. Null outside a repository or when Git did not answer, as for a revision that does not exist.
 */
export async function guardPrintedSensitivePaths(cwd: string, listing: readonly string[], watched: readonly string[], git: ResolvedExecutable, execute: GuardExecute,
    env: GuardGitEnvironment = {}): Promise<readonly string[] | null> {
    const top = repositoryAbove(cwd)
    if (top === undefined) return null
    // Comparing the work tree runs the filters its attributes name, so names are listed as if no file had any.
    // Git fails when the tree's name is not of the repository's object format, so the other one is tried then.
    let printed: readonly string[] | null = null
    for (const tree of EMPTY_TREES) printed ??= await gitPaths(git, top, ['--no-optional-locks', '-C', cwd, ...listing], execute, { ...env, GIT_ATTR_SOURCE: tree })
    const folded = watched.map(foldGuardSpelling)
    const protects = (path: string) => path.split('/').some(sensitiveName) && !documentsDotenv(foldGuardSpelling(basename(path)))
        || folded.some(item => { const spelled = foldGuardSpelling(join(top, path)); return spelled === item || spelled.startsWith(`${item}/`) })
    // A field may hold more than one name where a commit's own text precedes it, and `git grep` puts the revision it searched before the path.
    const found = [...new Set((printed ?? []).flatMap(field => field.split('\n')).flatMap(line => (listing[0] === 'grep'
        ? [line.slice(line.indexOf(':') + 1), line.slice(line.lastIndexOf(':') + 1), line] : [line]).find(protects) ?? []))]
    return printed && found.map(path => join(top, path)).sort().slice(0, GUARD_LOCATION_LIMITS.sensitivePaths)
}

/**
 * The repository's current branch and where a bare `git push` goes from it, as full ref names; null
 * where Git names none (a detached HEAD, a branch with no push destination) or could not answer.
 */
export interface GuardBranchFacts {
    readonly head: string | null
    readonly push: string | null
    /** `push.default`, which decides what a push without a refspec sends; `matching` sends every branch of the same name. */
    readonly pushDefault: string | null
    /** A remote has configured push refspecs, which a push without a refspec sends instead. */
    readonly pushRefspecs: boolean
    /** A plain `git pull` on the current branch rebases it. */
    readonly pullRebase: boolean
    /** Every address a push to `origin` goes to, after Git's own rewrites, where asked; empty where no such remote is, which Git then reads as a directory. */
    readonly originAddresses?: readonly string[]
}

/** Git configuration entries matching `pattern`, as `[key, value]`, or null when Git could not say. */
async function gitConfigEntries(git: ResolvedExecutable, repository: string, pattern: string, execute: GuardExecute, env: GuardGitEnvironment): Promise<readonly (readonly [string, string])[] | null> {
    const entries = await gitPaths(git, repository, ['config', '-z', '--get-regexp', pattern], execute, env)
    return entries && entries.map(entry => { const cut = entry.indexOf('\n'); return cut < 0 ? [entry, ''] as const : [entry.slice(0, cut), entry.slice(cut + 1)] as const })
}

export async function guardBranchFacts(repository: string, git: ResolvedExecutable, execute: GuardExecute, env: GuardGitEnvironment = {}, asksOrigin = false): Promise<GuardBranchFacts | null> {
    const ref = (lines: readonly string[] | null) => {
        const value = lines?.join('').trim()
        return value && /^refs\/\S+$/.test(value) ? value : null
    }
    const [head, push, config, origin] = await Promise.all([gitPaths(git, repository, ['symbolic-ref', '-q', 'HEAD'], execute, env),
        gitPaths(git, repository, ['rev-parse', '--symbolic-full-name', '@{push}'], execute, env),
        gitConfigEntries(git, repository, '^(push\\.default|pull\\.rebase|branch\\..*\\.rebase|remote\\..*\\.push)$', execute, env),
        asksOrigin ? gitPaths(git, repository, ['remote', 'get-url', '--push', '--all', 'origin'], execute, env) : null])
    if (config === null) return null
    const current = ref(head)
    const last = (key: string) => config.filter(([name]) => name === key).at(-1)?.[1]
    const rebase = (current && last(`branch.${current.slice('refs/heads/'.length)}.rebase`)) ?? last('pull.rebase')
    return { head: current, push: ref(push), pushDefault: last('push.default') ?? null,
        pushRefspecs: config.some(([name]) => /^remote\..*\.push$/.test(name)),
        pullRebase: rebase !== undefined && !/^(?:false|no|off|0)$/i.test(rebase),
        ...origin ? { originAddresses: origin.join('').split('\n').filter(Boolean) } : {} }
}

/**
 * Whether deleting or overwriting the local branch `spelled` loses no work: it does not exist, or a holder other than the
 * branch itself has its tip, or already has every path the branch changed since their merge base as the branch has it, as
 * after a squash or rebase merge whose remote branch was deleted. The holders are HEAD, unless HEAD is that branch, the
 * branch's upstream, and the default branch: origin/HEAD, else each of `defaultCandidates`, the declared protected
 * branches, that resolves locally or as origin/<name>, else main or master, and never the branch itself. Null when Git could not say.
 */
export async function guardBranchHeld(cwd: string, spelled: string, defaultCandidates: readonly string[], git: ResolvedExecutable, execute: GuardExecute,
    env: GuardGitEnvironment = {}): Promise<boolean | null> {
    const top = repositoryAbove(cwd)
    if (top === undefined || spelled.startsWith('-')) return null
    const run = (args: readonly string[]) => gitPaths(git, top, ['--no-optional-locks', ...args], execute, env)
    // Git deletes the branch `@{-1}` stands for, the one checked out before.
    const branch = spelled.includes('@{') ? (await run(['check-ref-format', '--branch', spelled]))?.join('').trim() : spelled
    if (!branch) return null
    // A ref that does not resolve, an absent upstream among them, holds nothing.
    const commit = async (revision: string) => (await run(['rev-parse', '--verify', '--quiet', '--end-of-options', `${revision}^{commit}`]))?.join('').trim() || undefined
    const resolvedTip = await run(['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/heads/${branch}^{commit}`])
    if (resolvedTip === null) return null
    const tip = resolvedTip.join('').trim()
    if (!tip) return true
    const head = await run(['symbolic-ref', '-q', 'HEAD'])
    if (head === null) return null
    const configured = (await Promise.all(defaultCandidates.flatMap(name => [`refs/heads/${name}`, `refs/remotes/origin/${name}`])
        .map(async ref => await commit(ref) ? [ref] : []))).flat()
    const defaults = await commit('refs/remotes/origin/HEAD') ? ['refs/remotes/origin/HEAD'] : configured.length ? configured : ['main', 'master']
    for (const ref of [...head.join('').trim() === `refs/heads/${branch}` ? [] : ['HEAD'], `${branch}@{upstream}`, ...defaults.filter(ref => ref !== branch && ref !== `refs/heads/${branch}`)]) {
        const holder = await commit(ref)
        if (holder !== undefined && await holdsChanges(run, holder, tip)) return true
    }
    return false
}

/** Whether the commit `holder` has the commit `tip`, or has every path `tip` changed since their merge base as `tip` has it. */
async function holdsChanges(run: (args: readonly string[]) => Promise<readonly string[] | null>, holder: string, tip: string): Promise<boolean> {
    const base = (await run(['merge-base', holder, tip]))?.join('').trim()
    if (base === tip) return true
    if (!base) return false
    const diff = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z']
    const changed = await run([...diff, base, tip, '--'])
    if (changed === null || changed.length > GUARD_STAGED_PATHS) return false
    return !changed.length || (await run([...diff, tip, holder, '--', ...changed.map(path => `:(literal)${path}`)]))?.length === 0
}

// How long the remote may take to say what its branches hold, well inside the guard's own deadline.
const REMOTE_TIMEOUT_MS = 8_000

/**
 * The commit origin's `branch` is at, asked of origin itself, and why deleting it would lose work: `why` is absent only
 * where the default branch origin names holds every change the branch made. Remote-tracking refs are not read, since any
 * Git command can move them, nor are replacement objects, which can make one commit read as another.
 */
export async function guardRemoteBranch(cwd: string, branch: string, git: ResolvedExecutable, execute: GuardExecute, env: GuardGitEnvironment): Promise<Readonly<{ tip?: string; why?: string }>> {
    const top = repositoryAbove(cwd)
    if (top === undefined) return { why: 'there is no Git repository here' }
    const run = (args: readonly string[], timeoutMs?: number) => gitPaths(git, top, ['--no-optional-locks', '--no-replace-objects', ...args], execute,
        { ...env, PATH: GUARD_EXECUTABLE_SEARCH_PATH, GIT_TERMINAL_PROMPT: '0' }, false, timeoutMs)
    // Git names the addresses after its own rewrites: the one it asks here, and each it would push to.
    const [asks, pushes] = await Promise.all([run(['remote', 'get-url', 'origin']), run(['remote', 'get-url', '--push', '--all', 'origin'])])
    if (!asks?.length || !pushes?.length) return { why: 'the guard could not read where origin fetches from and pushes to' }
    if (pushes.join('') !== asks.join('')) return { why: 'origin is configured to push to another address than it fetches from, or to several, so what it holds cannot be compared' }
    const listed = await run(['ls-remote', '--symref', 'origin', 'HEAD', `refs/heads/${branch}`], REMOTE_TIMEOUT_MS)
    const lines = listed?.join('').split('\n').map(line => line.split('\t')) ?? []
    const of = (name: string) => lines.find(([value, ref]) => ref === name && /^[0-9a-f]{40,64}$/.test(value!))?.[0]
    const defaultRef = lines.find(([value, ref]) => ref === 'HEAD' && value!.startsWith('ref: '))?.[0]?.slice('ref: '.length)
    const [holder, tip] = [of('HEAD'), of(`refs/heads/${branch}`)]
    if (!listed?.length) return { why: 'the guard could not reach origin to ask what its branches hold. Check the network and the sign-in, then retry' }
    if (holder === undefined || defaultRef === undefined) return { why: 'origin does not say which branch is its default' }
    if (tip === undefined) return { why: 'origin has no branch of that name' }
    if (defaultRef === `refs/heads/${branch}`) return { tip, why: 'it is origin\'s default branch' }
    for (const commit of [holder, tip]) {
        if (!(await run(['rev-parse', '--verify', '--quiet', '--end-of-options', `${commit}^{commit}`]))?.length) return { tip, why: 'origin has commits this checkout does not. Run `git fetch origin`, then retry' }
    }
    return await holdsChanges(run, holder, tip) ? { tip } : { tip, why: `origin's default branch ${defaultRef.replace(/^refs\/heads\//, '')} does not hold what it changed. Merge it first` }
}

/** Whether a URL's user information carries a password or a token rather than only a user name. */
function credentialUrl(url: string): boolean {
    const userinfo = /^[a-z][a-z0-9+.-]*:\/\/([^/?#@]*)@/i.exec(url.trim())?.[1]
    return userinfo !== undefined && (userinfo.includes(':') || userinfo.length >= 32
        || /^(?:gh[opsur]_|github_pat_|glpat-|x-access-token|x-token-auth|oauth2?)/i.test(userinfo))
}

/**
 * Whether a remote URL Git prints for `repository` carries a credential: a remote's URL or push URL,
 * the base an `insteadOf` rewrite substitutes, or an `http.extraHeader`, which holds a token. Null when
 * Git could not say.
 */
export async function guardRemoteCredentials(repository: string, git: ResolvedExecutable, execute: GuardExecute, env: GuardGitEnvironment = {}): Promise<boolean | null> {
    const top = repositoryAbove(repository)
    const config = top === undefined ? null : await gitConfigEntries(git, top, '^(remote\\..*\\.(url|pushurl)|url\\..*\\.(insteadof|pushinsteadof)|http\\..*extraheader)$', execute, env)
    return config && config.some(([name, value]) => /extraheader$/.test(name)
        || /^url\./.test(name) && credentialUrl(name.slice(4, name.lastIndexOf('.')))
        || /^remote\./.test(name) && credentialUrl(value))
}

// Where agent tool settings, hooks, guard scripts and instruction files live at any depth, for Git to
// list; which of them matter is decided by plantedAgentControl and agentInstructionFile.
const AGENT_CONTROL_PATHSPECS = ['**/.claude', '**/.codex', '**/.opencode', '**/.cursor', '**/.grok', '**/.claude/**', '**/.codex/**', '**/.opencode/**', '**/.cockpit/**', '**/.cockpit', '**/.mcp.json', '**/opencode.json', '**/opencode.jsonc', '**/SKILL.md',
    '**/.env*', '**/.npmrc', '**/.cursor/mcp.json', '**/.cursor/cli.json', '**/.grok/config.toml'].map(pattern => `:(glob,icase)${pattern}`)
// A directory agent tools load, held as one entry: Git stores a link or a submodule so, and what it leads to is then loaded
// as the settings, hooks or instructions a plain path below it would be. Folded paths.
const LINKED_AGENT_DIRECTORY = /(?:^|\/)(?:\.(?:claude|codex|opencode|cursor|grok)|\.claude\/(?:skills|agents|commands))$/
// Files the guard refuses to write by name at any depth, as the evaluator's own rules do: an environment file other
// than a documentation name, and an `.npmrc`, whose settings npm applies to the cockpit launcher. Folded names.
const writeRefusedName = (folded: string) => {
    const name = basename(folded)
    return (name === '.env' || name.startsWith('.env.')) && !documentsDotenv(name) || name === '.npmrc'
}

/**
 * Which of `protectedPaths` the work tree holding `cwd` contains (`guarded`); which of them, or of the
 * agent controls, environment files and `.npmrc` files at any depth, a Git verb would write or remove (`changed`); which agent instruction
 * files it would write that run, register or grant something, or that a Git filter would rewrite on
 * checkout (`instructions`); and, for a verb that applies another revision's changes to HEAD, which of
 * those paths differ between HEAD and the files on disk (`unsettled`), since its changes are then not
 * judged against what it writes over. A target whose `from` is `worktree` is compared with the files on
 * disk, which is what the verb overwrites: HEAD can be moved without touching them. Null when Git could
 * not answer. A revision that names no commit is unresolved, unless the target falls back to the index
 * or to HEAD as checkout and `worktree add` do, or is optional; a `from` that names none compares with
 * nothing, listing every such path the revision holds. A target that `lists` also names every path two revisions
 * differ at (`listed`), when Git lists them within the staging bound.
 */
export async function guardWorktreeChanges(cwd: string, target: GitTreeTarget, protectedPaths: readonly string[], git: ResolvedExecutable, execute: GuardExecute,
    env: GuardGitEnvironment = {}): Promise<Readonly<{ guarded: boolean; changed: readonly string[]; instructions?: readonly string[]; unsettled?: readonly string[]; listed?: readonly string[] }> | null> {
    const top = repositoryAbove(cwd)
    if (top === undefined) return null
    const inside = protectedPaths.filter(path => path === top || path.startsWith(`${top}/`)).map(path => relative(top, path)).filter(Boolean)
    const guarded = inside.length > 0
    // A diff against the work tree may refresh the index; this query takes no lock.
    const run = (args: readonly string[]) => gitPaths(git, top, ['--no-optional-locks', ...args], execute, env)
    const commit = async (revision: string) => {
        const lines = await run(['rev-parse', '--verify', '--quiet', '--end-of-options', `${revision}^{commit}`])
        return lines === null ? null : lines.join('').trim() || undefined
    }
    const { revision } = target
    let { from, paths } = target
    let to = revision === ':index' ? revision : await commit(revision)
    if (to === null) return null
    // Checkout, switch and `worktree add` take the local branch of a name, where rev-parse takes a tag of it first;
    // a name a branch and another ref hold at different commits is unresolved.
    if (to && /^[^-@~^:{}\s][^~^:{}\s]*$/.test(revision) && !revision.startsWith('refs/')) {
        const branch = await commit(`refs/heads/${revision}`)
        if (branch === null || branch && branch !== to) return null
    }
    if (to === undefined) {
        if (target.optional) return { guarded, changed: [] }
        // The remote branches of the name, one of which Git creates a branch from.
        const name = revision.replace(/^refs\/heads\//, '')
        const remoteBranches = async () => {
            const remotes = await run(['remote'])
            if (remotes === null) return null
            const found: string[] = []
            for (const remote of remotes.join('').split('\n').filter(Boolean)) {
                const tip = await commit(`refs/remotes/${remote}/${name}`)
                if (tip === null) return null
                if (tip) found.push(tip)
            }
            return found
        }
        const guessing = target.fallback === 'remote' || target.remote === true
            || target.remote === 'config' && (await run(['config', '--type=bool', 'worktree.guessRemote']))?.join('').trim() === 'true'
        // Checkout reads the name as a path when the disk holds it (Git's check_filename is an lstat), else as the one
        // remote branch of it; with none it is a path again, which the index may hold. Several is unresolved, since
        // `checkout.defaultRemote` can pick one.
        const onDiskPath = () => {
            try { lstatSync(resolve(cwd, revision)); return true } catch (error) { if (!missing(error)) throw error; return false }
        }
        const branches = target.fallback && guessing && !(target.fallback === 'index' && onDiskPath()) ? await remoteBranches() : []
        if (branches === null) return null
        if (target.fallback === 'index' && !branches.length) {
            paths = [revision, ...paths ?? []]
            to = ':index'
            from = 'worktree'
        } else if (target.fallback === 'head' && !branches.length) to = await commit('HEAD')
        else if (target.fallback && branches.length === 1) to = branches[0]
        if (!to) return null
    }
    // A case-insensitive volume writes a protected path under any case, so Git matches it under any too.
    const pathspecs = ['--', ...inside.map(path => `:(literal,icase)${path}`), ...AGENT_CONTROL_PATHSPECS]
    // Status and name pairs, so a file the verb removes is told from one it writes.
    const diff = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-status', '-z']
    const pairs = (listed: readonly string[]) => Array.from({ length: Math.floor(listed.length / 2) }, (_, at) => [listed[at * 2]!, listed[at * 2 + 1]!] as const)
    let names: readonly string[] | null
    // Against the files on disk a path only they hold is one the verb removes; between revisions, one only the first holds.
    let removed: string
    // The comparison of two revisions, which a target that `lists` names every path of.
    let between: readonly string[] | undefined
    if (to === ':index') { names = await run([...diff, ...pathspecs]); removed = '' }
    else if (from === 'worktree') {
        names = await run([...diff, to, ...pathspecs])
        removed = 'A'
        // A plain switch keeps a local edit where the target matches the index, so only a path the target holds
        // differently from both the index and the files on disk is written.
        if (names && target.keepsLocal) {
            const indexed = await run([...diff, '--cached', to, ...pathspecs])
            if (indexed === null) return null
            const differs = new Set(pairs(indexed).map(([, name]) => name))
            names = pairs(names).filter(([, name]) => differs.has(name)).flat()
        }
    }
    else {
        // A merge writes what the other side changed since the common ancestor, which a branch's own retired files keep out.
        const mergeBase = async () => {
            const lines = await run(['merge-base', 'HEAD', to])
            return lines === null ? null : lines.join('').trim() || undefined
        }
        const base = from === ':merge-base' ? await mergeBase() : await commit(from ?? 'HEAD')
        if (base === null) return null
        const empty = base ?? (await run(['hash-object', '-t', 'tree', '/dev/null']))?.join('').trim()
        between = empty ? [...diff, empty, to] : undefined
        names = between ? await run([...between, ...pathspecs]) : null
        removed = 'D'
    }
    if (names === null) return null
    // Paths spelled as globs or magic, or reaching past the repository, leave the whole tree in scope.
    const scope = paths?.length && paths.every(path => !/^:|[*?[\\]/.test(path)) ? paths.map(path => foldGuardSpelling(relative(top, resolve(cwd, path)))) : undefined
    const inScope = (name: string) => scope === undefined || scope.some(path => path === '' || path === '..' || path.startsWith('../') || name === path || name.startsWith(`${path}/`))
    const protectedName = (name: string) => { const folded = foldGuardSpelling(name); return inside.map(foldGuardSpelling).some(path => folded === path || folded.startsWith(`${path}/`)) }
    const changed: string[] = []
    const written: string[] = []
    for (const [status, name] of pairs(names)) {
        const folded = foldGuardSpelling(name)
        if (!inScope(folded)) continue
        // Removing a nested agent setting or an instruction file takes nothing from the guard; removing a protected path does.
        if (protectedName(name) || writeRefusedName(folded) || (plantedAgentControl(folded) || LINKED_AGENT_DIRECTORY.test(folded)) && status !== removed) changed.push(join(top, name))
        else if (agentInstructionFile(folded) && status !== removed) written.push(name)
    }
    if (changed.length + written.length > GUARD_LOCATION_LIMITS.sensitivePaths) return null
    const unsettled: string[] = []
    if (from !== 'worktree' && to !== ':index') {
        const moved = await run([...diff, 'HEAD', ...pathspecs])
        if (moved === null) return null
        // Only a path the revision itself changes is one the verb writes over what differs from HEAD. For a
        // merge that is any path HEAD and the other side hold differently: where the files on disk differ from
        // HEAD too, Git's merge rules, not the comparison above, decide what lands there.
        const headDiff = from === ':merge-base' ? await run([...diff, 'HEAD', to, ...pathspecs]) : names
        if (headDiff === null) return null
        const touched = new Set(pairs(headDiff).map(([, name]) => name))
        for (const [, name] of pairs(moved)) {
            const folded = foldGuardSpelling(name)
            if (touched.has(name) && inScope(folded) && (protectedName(name) || writeRefusedName(folded) || plantedAgentControl(folded) || agentInstructionFile(folded))) unsettled.push(join(top, name))
        }
    }
    // Each instruction file is read as the verb would write it, and passes when it runs, registers and grants
    // nothing. A Git filter rewrites a file on checkout from the blob read here, so a filtered one is not read.
    const instructions: string[] = []
    // Git before 2.40 has no `check-attr --source`; there the query fails, which asks.
    const filters = written.length ? await gitPaths(git, top, ['--no-optional-locks', 'check-attr', '-z', ...to === ':index' ? ['--cached'] : ['--source', to], 'filter', '--', ...written], execute, env, true) : []
    if (filters === null || filters.length % 3) return null
    const filtered = new Set(Array.from({ length: Math.floor(filters.length / 3) }, (_, at) => filters.slice(at * 3, at * 3 + 3))
        .filter(([, , value]) => value !== 'unspecified' && value !== 'unset').map(([name]) => name))
    for (const name of written) {
        const text = filtered.has(name) ? null : await run(['cat-file', '-p', to === ':index' ? `:${name}` : `${to}:${name}`])
        if (text === null || instructionRisk(text.join('\0')) !== undefined) instructions.push(join(top, name))
    }
    // Every path the revision writes or removes, for a verb judged path by path; left out where Git did not list
    // them within the bound, so the verb is judged as before.
    let listed: readonly string[] | undefined
    if (target.lists && between) {
        const all = await run([...between, '--'])
        const every = all === null ? undefined : [...new Set(pairs(all).map(([, name]) => name))].filter(name => inScope(foldGuardSpelling(name)))
        listed = every && every.length <= GUARD_STAGED_PATHS ? every.map(name => join(top, name)).sort() : undefined
    }
    return { guarded, changed: changed.sort(), ...instructions.length ? { instructions: instructions.sort() } : {}, ...unsettled.length ? { unsettled: unsettled.sort() } : {},
        ...listed ? { listed } : {} }
}

// A package manifest is a few kilobytes; a larger one is not read.
const MANIFEST_BYTES = 1_048_576

type Manifest = { readonly name: string | null; readonly scripts: readonly string[]; readonly workspaces: readonly string[] | undefined }
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

/** A bounded plain file's text, undefined when it is absent, or null when it is a link, not a file or too large. */
function boundedText(path: string, maxBytes: number): string | null | undefined {
    let read
    try { read = readBoundedFile(path, maxBytes) } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? ''
        if (missing(error) || code === 'ENOTDIR') return undefined
        if (['ELOOP', 'EISDIR', 'ENXIO'].includes(code)) return null
        throw error
    }
    return read.kind === 'too-large' ? null : read.bytes.toString('utf8')
}

/** The package.json in `directory`: undefined when there is none, null when it is not a readable JSON object. */
function readManifest(directory: string): Manifest | null | undefined {
    const text = boundedText(join(directory, 'package.json'), MANIFEST_BYTES)
    if (typeof text !== 'string') return text
    let manifest: unknown
    try { manifest = JSON.parse(text) } catch (error) { if (error instanceof SyntaxError) return null; throw error }
    if (!record(manifest)) return null
    // npm and yarn list workspace globs as an array, or under `packages`.
    const listed = Array.isArray(manifest.workspaces) ? manifest.workspaces : record(manifest.workspaces) ? manifest.workspaces.packages : undefined
    return { name: typeof manifest.name === 'string' ? manifest.name : null, scripts: record(manifest.scripts) ? Object.keys(manifest.scripts) : [],
        workspaces: Array.isArray(listed) && listed.every(item => typeof item === 'string') ? listed : undefined }
}

// A workspace's packages, and the directories walked to find them, past which its scripts are not proven.
const WORKSPACE_PACKAGES = 512
const WORKSPACE_DIRECTORIES = 4096

/**
 * The package directories a workspace's globs name below `root`: `*` and other single-segment globs, and
 * `**` to a bounded depth, never into node_modules or a hidden directory. Null when a glob climbs out with
 * `..`, or the walk passes its bound.
 */
function workspacePackages(root: string, globs: readonly string[]): readonly string[] | null {
    const found = new Set<string>()
    let walked = 0
    const children = (directory: string): readonly string[] => {
        let entries
        try { entries = readdirSync(directory, { withFileTypes: true }) } catch (error) { if (missing(error) || (error as NodeJS.ErrnoException).code === 'ENOTDIR') return []; throw error }
        return entries.filter(entry => entry.isDirectory() && entry.name !== 'node_modules' && !entry.name.startsWith('.')).map(entry => join(directory, entry.name))
    }
    const expand = (directory: string, segments: readonly string[], depth: number): boolean => {
        if (++walked > WORKSPACE_DIRECTORIES) return false
        const [segment, ...rest] = segments
        if (segment === undefined) { found.add(directory); return found.size <= WORKSPACE_PACKAGES }
        if (segment === '**') return expand(directory, rest, depth) && (depth >= 4 || children(directory).every(child => expand(child, segments, depth + 1)))
        if (!/[*?[]/.test(segment)) return expand(join(directory, segment), rest, depth)
        const pattern = new RegExp(`^${globSource(segment)}$`)
        return children(directory).filter(child => pattern.test(basename(child))).every(child => expand(child, rest, depth))
    }
    for (const glob of globs) {
        if (glob.startsWith('!')) continue
        const segments = glob.replace(/^\.\//, '').split('/').filter(segment => segment && segment !== '.')
        if (segments.includes('..') || !expand(root, segments, 0)) return null
    }
    return [...found]
}

/**
 * The nearest package.json at or above `path` while `inside` holds: its `name` and the names of its
 * `scripts`, or none when there is no manifest; null when one is not a plain readable JSON file. With
 * `workspace`, also every script name the enclosing workspace's root or any of its packages declares,
 * from pnpm-workspace.yaml or a package.json `workspaces` list, or null when they could not all be read.
 */
export function guardPackageManifest(path: string, inside: (path: string) => boolean, workspace = false): { readonly name: string | null; readonly scripts: readonly string[]; readonly workspace?: readonly string[] | null } | null {
    let nearest: Manifest | undefined
    let start = path
    for (let directory = path; inside(directory); directory = dirname(directory)) {
        const manifest = readManifest(directory)
        if (manifest === null) return null
        if (manifest !== undefined) { nearest = manifest; start = directory; break }
        if (dirname(directory) === directory) break
    }
    const own = { name: nearest?.name ?? null, scripts: nearest?.scripts ?? [] }
    if (!workspace) return own
    const scripts = new Set(own.scripts)
    for (let directory = start; inside(directory); directory = dirname(directory)) {
        const yaml = boundedText(join(directory, 'pnpm-workspace.yaml'), MANIFEST_BYTES)
        let globs: readonly string[] | undefined
        if (yaml === null) return { ...own, workspace: null }
        if (yaml !== undefined) {
            let parsed: unknown
            try { parsed = parseYaml(yaml) } catch { return { ...own, workspace: null } } // an unreadable workspace file proves no script
            const packages = record(parsed) ? parsed.packages : undefined
            if (!Array.isArray(packages) || !packages.every(item => typeof item === 'string')) return { ...own, workspace: null }
            globs = packages
        }
        const manifest = readManifest(directory)
        if (manifest === null) return { ...own, workspace: null }
        globs ??= manifest?.workspaces
        if (globs === undefined) { if (dirname(directory) === directory) break; continue }
        for (const name of manifest?.scripts ?? []) scripts.add(name)
        const packages = workspacePackages(directory, globs)
        if (packages === null) return { ...own, workspace: null }
        for (const item of packages) {
            const member = readManifest(item)
            if (member === null) return { ...own, workspace: null }
            for (const name of member?.scripts ?? []) scripts.add(name)
        }
        break
    }
    return { ...own, workspace: [...scripts].sort() }
}

// A patch an agent applies is a few hundred kilobytes at most; a larger one is not read.
const PATCH_BYTES = 4_194_304

/**
 * Every path a patch file's headers name, relative to the tree it applies to and with Git's `a/` and
 * `b/` prefixes removed, or null when the file is not a regular file inside `root`, is too large,
 * names a path the guard cannot read, such as a quoted one, or is a mail whose body is encoded.
 */
export function guardPatchTargets(path: string): readonly string[] | null {
    let read
    try { read = readBoundedFile(path, PATCH_BYTES) } catch (error) {
        if (missing(error) || ['ELOOP', 'EISDIR', 'ENXIO'].includes((error as NodeJS.ErrnoException).code ?? '')) return null
        throw error
    }
    if (read.kind === 'too-large') return null
    const text = read.bytes.toString('utf8')
    // `git am` decodes a base64 or quoted-printable mail body before it applies the patch inside, whose
    // headers the raw lines then do not show.
    if (/^content-transfer-encoding:(?![ \t]*(?:7bit|8bit)[ \t]*\r?$)/im.test(text)) return null
    const targets = new Set<string>()
    for (const line of text.split('\n')) {
        if (!/^(?:diff --git |--- |\+\+\+ |(?:rename|copy) (?:from|to) )/.test(line)) continue
        // A header the guard cannot read, such as a quoted name or one with spaces, may name any path.
        const header = /^(?:diff --git (\S+) (\S+)|(?:---|\+\+\+) (\S+)(?:\t.*)?|(?:rename|copy) (?:from|to) (\S+))\r?$/.exec(line)
        if (!header || line.includes('"')) return null
        for (const named of [header[1], header[2], header[3]].filter((item): item is string => item !== undefined)) {
            if (named !== '/dev/null') targets.add(named.replace(/^[^/]*\//, ''))
        }
        if (header[4] !== undefined) targets.add(header[4])
        if (targets.size > GUARD_LOCATION_LIMITS.sensitivePaths) return null
    }
    return [...targets]
}

/**
 * Identities of every file in each case-folded spelling of `env/.secrets` below `root`, and whether
 * any has a second hard link; `identities` is null once more than the bound of entries was seen,
 * which leaves every read unproven rather than silently uncovered.
 */
export function guardSecretFiles(root: string): { readonly identities: readonly string[] | null; readonly linked: boolean } {
    const directories = (parent: string, name: string) => {
        let entries: string[]
        try { entries = readdirSync(parent) } catch (error) { if (missing(error)) return []; throw error }
        return entries.filter((entry) => foldGuardSpelling(entry) === name).map((entry) => join(parent, entry))
            .filter((path) => { const status = lstatSync(path); return status.isDirectory() && !status.isSymbolicLink() })
    }
    const pending = directories(root, 'env').flatMap((env) => directories(env, '.secrets'))
    const identities: string[] = []
    let linked = false
    let seen = 0
    while (pending.length) {
        const directory = pending.pop()!
        for (const entry of readdirSync(directory)) {
            if (++seen > GUARD_SECRET_FILE_LIMIT) return { identities: null, linked: true }
            const path = join(directory, entry)
            const status = lstatSync(path)
            if (status.isDirectory()) pending.push(path)
            else if (status.isFile()) {
                identities.push(guardIdentity(status))
                if (status.nlink > 1) linked = true
            }
        }
    }
    return { identities: identities.sort(), linked }
}
