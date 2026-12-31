import { posix } from 'node:path'
import { repositoryIdentity } from '../environment/repository-identity.js'
import { documentsDotenv, errorCause, snapshotJson, type JsonSnapshot, type JsonSnapshotObject } from '../environment/contract.js'
import { assignedName, foldGuardProgram, foldGuardSpelling, GUARD_INPUT_LIMITS, isParsedGuardInput, namesInterpreter, setsShellState, shownGuardWord, unreadInner, varlockRun, XARGS_INPUT, type ParsedInvocation } from './invocation-parser.js'
import { GUARD_HOST_LIMITS, isGuardHost, normalizeGuardHost } from './host.js'
import { GUARD_VARIABLE, GuardCommandArgv, McpAllowedTools } from '../schema.js'
import { GUARD_LOCAL_PATHS } from './local-identity.js'
import { formatShellCommand, installedSyncLine } from '../fix-catalogue.js'
import { classifyReadOnlyInvocation, cockpitLauncherPrefix, findPrintsOnlyMetadata, gitContentOperands, gitGrepReadsIgnored, gitPrintedFiles, gitRelativePrefix, type ReadOnlyAccess, type SearchGlobs } from './read-only.js'
import { SURFACE_EXECUTION_CONTROL_PATHS } from '../surfaces/harness-registry.js'
import { AGENT_HOME_TOOLS, classifyAgentHomeEntry, type AgentHomeTool } from './agent-homes.js'
import { GUARD_RULES, guardRuleAction, guardRuleActions, isGuardRuleName, type GuardRuleAction, type GuardRuleName, type GuardRuleOverrides } from './rules.js'

/**
 * The cockpit commands that run the words after their `--` as a command of their own, and where it
 * runs: a session's on the host, exec's inside a product container that mounts the checkouts and
 * may hold their credentials. The guard judges that command as an invocation of its own, so
 * wrapping a command never admits more than running it directly.
 */
export const WRAPPING_COMMANDS: ReadonlyMap<string, 'host' | 'container'> = new Map([['session', 'host'], ['exec', 'container']])

/**
 * The command a wrapping cockpit command runs, from its arguments after the launcher: the words
 * after its first `--`, and where they run. Undefined when the command wraps none or names no
 * command after `--`.
 */
export function innerCommand(argv: readonly string[]): Readonly<{ words: readonly string[]; runs: 'host' | 'container' }> | undefined {
    const runs = argv.length ? WRAPPING_COMMANDS.get(argv[0]!) : undefined
    if (!runs) return undefined
    const separator = argv.indexOf('--')
    return separator < 0 || separator === argv.length - 1 ? undefined : { words: argv.slice(separator + 1), runs }
}

export interface GuardInvocationProfile {
    readonly executable: string
    readonly cwd: string
    readonly argv: readonly string[]
}
/** Filesystem identity of a protected path: its own when it exists, and every existing directory above it. */
export interface GuardProtectedIdentity {
    readonly path: string
    readonly identity: string | null
    readonly ancestors: readonly string[]
}
interface GuardDeclaredDeny {
    readonly match: 'prefix' | 'contains' | 'variable'
    /** The words the rule looks for, or for `variable` the one name. */
    readonly argv: readonly string[]
    /** Where given, the rule holds only for a command with one of these words after `argv`. */
    readonly containsAny?: readonly string[]
    readonly reason: string
    readonly fix?: string
    /** A `[[guards.ask]]` entry: the person is asked instead of the call being refused. */
    readonly ask?: true
}
export interface GuardEvaluationPolicy {
    readonly canonicalRoot: string
    /** The configuration every guarded call reads; deleting it strands the agent. */
    readonly configPath: string
    readonly allowedRoots: readonly string[]
    readonly instances: readonly { readonly name: string; readonly path: string }[]
    /** Declared environment templates: `.env*` files that are documentation, not data. */
    readonly templates: readonly string[]
    readonly protectedIdentities: readonly GuardProtectedIdentity[]
    /** Every branch any declared list protects: what holds where the guard cannot tell which repository a command acts on. */
    readonly protectedBranches: readonly string[]
    /** Which of them each repository protects, where a sibling declares a list of its own; absent, one list holds everywhere. */
    readonly repositoryBranches?: readonly GuardRepositoryBranches[]
    readonly hostedDatabaseHosts: readonly string[]
    readonly vendorHosts: readonly string[]
    readonly declaredDenies: readonly GuardDeclaredDeny[]
    /** `[guards.rules]`: the action of each built-in rule a person moved from its default. */
    readonly rules?: GuardRuleOverrides
    readonly ripgrepConfigActive: boolean
    /**
     * Directories whose code runs as the guard: the installed cockpit package and every package it
     * loads. Every allowed root's `node_modules/.bin` is protected beside them without being listed.
     */
    readonly executionDirectories: readonly string[]
    /** Absolute command search path directories inside the allowed roots, where a planted file shadows a permitted command. */
    readonly searchDirectories: readonly string[]
    /** The first command search path entry that is not absolute, where an empty one is the working directory; null when every entry is absolute. */
    /** Identities of every file in the root secrets directory, or null when it held more than the enumeration bound. */
    readonly secretFileIdentities: readonly string[] | null
    /** Some instance or secrets file has another hard link, which a recursive search can read under an unprotected name. */
    readonly protectedFilesLinked: boolean
    /** Cockpit invocations an agent may run unprompted: every one but those that change what agents may do. */
    readonly cockpitInvocations: readonly GuardInvocationProfile[]
    /**
     * Cockpit invocations refused only because a person runs them: on this cockpit's own configuration and
     * not nested in a session, so `[guards.rules] cockpit-person-commands` decides them. Any other refused
     * cockpit invocation, such as one on another configuration, could publish guards from a file an agent wrote.
     */
    readonly personInvocations?: readonly GuardInvocationProfile[]
    readonly mcpAllowedTools?: Readonly<Record<string, readonly string[]>>
    /** The home directory of whoever runs the agent, where the credential stores below it live. */
    readonly homeDirectory?: string
    /** The installed cockpit package's own directory under every spelling, wherever it is installed. */
    readonly cockpitPackageDirectories?: readonly string[]
    /** Canonical files and directories inside the roots that `[guards] secret_paths` keeps from agents. */
    readonly secretPaths?: readonly string[]
    /** Canonical files and directories outside the roots below which agents may write. */
    readonly writePaths?: readonly string[]
    /** Command search path directories outside the roots, where a planted file shadows a command everywhere. */
    readonly externalSearchDirectories?: readonly string[]
    /** The Node executable and install prefix the guard runs with, wherever they are. */
    readonly guardRuntime?: readonly string[]
    /** The running agent tool's own directories, canonical, each classified by the table for its tool. */
    readonly agentHomes?: readonly GuardAgentHome[]
    /** Claude Code project names whose auto memory this cockpit's agents write: the main checkout of each root. */
    readonly agentMemoryKeys?: readonly string[]
    /** The subagent the payload names, whose own memory it writes. */
    readonly agentType?: string
    /** Where the agent works outside the roots: the session's scratchpad and the system temporary directories. */
    readonly agentWorkspaces?: readonly GuardAgentWorkspace[]
    /** Directories the agent reads but does not write: its session's own temp tree. */
    readonly agentReadAreas?: readonly string[]
    /** The cockpit's guard script and identity match the digests the person's last sync recorded. */
    readonly recordedGuardScript?: true
    /** The checkout tops of each repository with more than one checkout among the roots, as Git records them. */
    readonly checkoutGroups?: readonly (readonly string[])[]
}
export interface GuardRepositoryBranches {
    /** The Git directory holding the repository's branches, as `repositoryOf` finds it; null where it could not be told. */
    readonly repository: string | null
    readonly branches: readonly string[]
    /** The remotes cockpit.toml declares for it. */
    readonly remotes: readonly string[]
}
export interface GuardAgentHome { readonly tool: AgentHomeTool; readonly path: string }
export interface GuardAgentWorkspace { readonly kind: 'scratchpad' | 'temporary'; readonly path: string }
interface PathInspectionRequest {
    readonly path: string
    readonly cwd: string
    /**
     * A `search` is a recursive read; its evidence also carries `sensitive`, every existing path at or
     * below it named `.env*` or `.secrets`, or null past the walk's bound. An `unignored-search` reads
     * only what Git does not ignore, as ripgrep does by default; its `sensitive` holds only what such
     * a search reads, and also every declared instance it reads. A `printed` is a Git command run at the path
     * that prints file content; its evidence carries `printed`, every `.env*`, secrets, instance or declared secret
     * path among the files Git's `listing` says it prints. A `branch` is the repository's current branch and push
     * settings; a `repository` names the Git directory holding the branches a Git command run at the path acts on, as
     * `directory`, and whether the path is the `top` of its checkout; a `remote` says whether a remote URL Git prints for the repository carries a credential;
     * a `patch` is a patch file, and its evidence carries `targets`, every path its headers name. A
     * `tree` asks the repository at `cwd` which paths below `paths` would differ between `from` (HEAD
     * when absent, or the work tree itself) and `revision`, as a GitTreeTarget describes them; its
     * evidence carries `guarded`, whether the work tree holds any protected path, `changed`, the
     * protected paths and agent controls that differ at any depth, and `instructions`, when any, the
     * agent instruction files that differ. A
     * `manifest` is the nearest package.json at or above the path: its `name` and its `scripts` names.
     * An `external-write` is a path outside the roots a write may land on; its evidence carries
     * `landsAt`, the path with every existing link on the way resolved. An `archive` is an archive of
     * `format` an extraction reads; its evidence carries `entries`, every member name it lists. A
     * `pathspec` is what a `git add` or `git commit` from `cwd` stages; its evidence carries `matches`, every changed or
     * untracked path Git lists for it, as absolute paths. The pathspec `:/` is the whole tree. A `held` asks whether deleting
     * the local branch `revision` loses no work; its evidence carries `held`, true where HEAD, the branch's upstream or the
     * default branch already holds every change the branch made. With `from`, `revision` is a branch of that remote, asked of
     * the remote itself: the evidence carries `tip`, the commit it is at there, and `why` where deleting it would lose work.
     */
    /** `list` reads names only, so it may name a directory, through a link too, where a `read` names a file. */
    readonly operation: 'cwd' | 'write' | 'stage' | 'read' | 'list' | 'remove' | 'search' | 'unignored-search' | 'printed' | 'branch' | 'repository' | 'remote' | 'patch' | 'tree' | 'manifest' | 'external-write' | 'archive' | 'pathspec' | 'held'
    /** For a `pathspec`, Git reads it as naming one path exactly, as `:(literal)` does; otherwise it is a glob. */
    readonly literal?: true
    /**
     * For a `pathspec`, only tracked paths are staged, as by `git add -u` or `git commit`, so untracked ones are not listed;
     * `index` lists every path the index holds, changed or not, as `git rm` removes them; `against` the paths where the
     * index differs from a revision; `status` every uncommitted change in the worktree `cwd`, submodules' included.
     */
    readonly tracked?: Exclude<GitStagedListing, false>
    readonly format?: 'tar' | 'zip'
    readonly revision?: string
    readonly from?: string
    readonly paths?: readonly string[]
    readonly fallback?: 'index' | 'remote' | 'head'
    readonly remote?: true | 'config'
    readonly optional?: true
    readonly keepsLocal?: true
    /** For a `tree`, its evidence also carries `listed`, every path the two revisions differ at, when Git listed them. */
    readonly lists?: true
    /** For a `manifest`, also the scripts any package of the enclosing workspace declares, as `workspace`. */
    readonly workspace?: true
    /**
     * For an `unignored-search`, the shell glob from which the search takes the entries of the path it names, by its
     * components below the path: it reads those entries even where Git ignores them.
     */
    readonly glob?: string
    /** For an `unignored-search`, it is `rg --hidden <pattern> .` from the path, which reads hidden entries there that only an ignore file above ignores. */
    readonly hiddenHere?: true
    /** For an `unignored-search` that skips hidden entries, the including globs that can still make it read one. */
    readonly entering?: readonly string[]
    /** For an `unignored-search` with `entering`, a file type it names may still make it read a hidden file. */
    readonly typed?: true
    /** For a `search`, the reading tool follows links, so a link below the path leaves its `sensitive` unknown (null). */
    readonly followsLinks?: true
    /**
     * For a `search`, the command copies the tree, so its evidence carries `carried`: every existing path at or below it
     * named as an agent tool's configuration, a guard directory or a repository, or null where the walk could not finish.
     * Evidence for any search may carry it; for one that asked, a null or missing `carried` leaves the copy unknown.
     */
    readonly carries?: true
    /** For a `stage`, Git named the path as one the command stages, rather than the command itself. */
    readonly staged?: true
    /** For a `printed`, the Git words that list the files the command prints, as gitPrintedFiles gives them. */
    readonly listing?: readonly string[]
}
/** The application supplies current, symlink-aware facts; the evaluator performs no I/O. */
export type PathInspection = (request: PathInspectionRequest) => unknown
/**
 * `defer` leaves the call to the agent tool's own permissions: no hook answer, so the tool asks the person.
 * Every `deny` and `defer` a built-in rule produced names it, so `[guards.rules]` can move it; a person's
 * own `[[guards.deny]]` or MCP tool list names none. `ask` has the agent tool put the call to the person whatever its
 * own permissions say, as `[guards.rules]` or `[[guards.ask]]` states.
 */
export interface GuardDecision {
    readonly decision: 'allow' | 'defer' | 'ask' | 'deny' | 'unavailable'
    readonly reason: string
    readonly rule?: GuardRuleName
}

// An agent able to rewrite any of these can switch the guard off, grant itself commands or run code
// when a harness starts: the published guard transport, every harness registration that launches it,
// the manifest that authenticates both, Claude's local settings, where `disableAllHooks` would switch
// the hook off, and every registry-owned native MCP or permission output. These spellings match the
// restriction expansion, the guard application and the generated surface outputs. An adopted copy
// of a registration or configuration file is merged into it on the next sync, so it is a control too.
const GUARD_CONTROL_FILES = [
    '.cockpit/guards/bash-guard.sh', '.cockpit/generated-environment-ownership.json',
    ...SURFACE_EXECUTION_CONTROL_PATHS,
    '.claude/settings.local.json', '.codex/hooks.json', 'opencode.json',
    'cockpit/adopted/.claude/settings.json', 'cockpit/adopted/.codex/hooks.json', 'cockpit/adopted/.codex/config.toml',
] as const
// OpenCode loads every module in its plugin directories at start, and the generated Claude plugin
// bundle carries its own MCP servers and hook registration, so no file below them is data. Every
// harness starts the generated MCP wrapper scripts as the server program, so overwriting one changes
// what runs before the next guarded call. The machine-local guard identity names the handler the
// guard launches, so it is a control as well. The work-order records hold who accepted, answered and
// signed off each order, unkeyed, so a record an agent wrote there would read as a person's or CI's
// to the next `cockpit work` command: only cockpit writes it.
const GUARD_CONTROL_DIRECTORIES = ['.opencode/plugin', '.opencode/plugins', '.cockpit/bundles/claudecode-plugin', '.cockpit/mcp', GUARD_LOCAL_PATHS.directory,
    '.cockpit/work-orders'] as const
const SECRETS_ROOT = 'env/.secrets'
/**
 * Bounds on the locations the policy and the path inspector carry, one per quantity, each set above
 * what an honest checkout holds so that only an unwalkable tree or a broken install reaches it.
 */
export const GUARD_LOCATION_LIMITS = Object.freeze({
    // The running cockpit and its dependency closure, a few dozen packages, under both spellings.
    packageDirectories: 256,
    // Command search path entries inside the allowed roots, under both spellings; a PATH holds tens.
    searchPathDirectories: 256,
    // Declared environment templates, one per environment file; the policy bounds instances alike.
    templates: 256,
    // Environment files and secrets directories one searched tree or repository index holds. Each is
    // compared against every protected target, and a monorepo keeps one or more per package.
    sensitivePaths: 1024,
    // `[guards] secret_paths` holds 64 entries, each in the cockpit or in every checkout of one sibling.
    secretPaths: 1024,
})
export const GUARD_SECRET_FILE_LIMIT = 512
/** Root-relative paths whose identity every policy carries beside each instance's. */
export const GUARD_ROOT_PROTECTIONS: readonly { readonly path: string; readonly type: 'file' | 'directory' }[] = Object.freeze([
    ...GUARD_CONTROL_FILES.map((path) => ({ path, type: 'file' as const })),
    ...[...GUARD_CONTROL_DIRECTORIES, SECRETS_ROOT].map((path) => ({ path, type: 'directory' as const })),
])
/** One spelling of a file's identity, shared by the policy build and the path inspector. */
export function guardIdentity(status: { readonly dev: number; readonly ino: number }): string {
    return `${status.dev}:${status.ino}`
}
const IDENTITY = /^\d+:\d+$/
export { foldGuardSpelling }
const fold = foldGuardSpelling
/** A name the guard treats as an environment file or secrets directory, under any spelling. */
export function isSensitiveGuardName(name: string): boolean {
    const folded = fold(name)
    return folded.startsWith('.env') || folded === '.secrets'
}
/** Every location the guard protects by path: its controls, the secrets root, the configuration and each declared instance. */
export function guardProtectedLocations(input: Readonly<{ canonicalRoot: string; configPath: string; instances: readonly string[] }>): readonly Readonly<{ path: string; type: 'file' | 'directory' }>[] {
    return [...GUARD_ROOT_PROTECTIONS.map(({ path, type }) => ({ path: posix.join(input.canonicalRoot, path), type })),
        { path: input.configPath, type: 'file' as const }, ...input.instances.map((path) => ({ path, type: 'file' as const }))]
}
const unavailable = (reason: string): GuardDecision => ({ decision: 'unavailable', reason })
/** A word as a POSIX shell reads it back: bare when it holds only safe characters, single-quoted otherwise. */
const shellWord = (word: string) => /^[\w./@%+=:,-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`
// The guard refuses only what crosses a boundary it keeps; a form it cannot read runs, as a project script it cannot read
// runs, unless that form is how the boundary would be crossed unseen.
const deny = (reason: string, rule: GuardRuleName): GuardDecision => ({ decision: 'deny', reason, rule })
// What a person declared in cockpit.toml about a command, which no rule moves.
const declaredDecision = (rule: GuardDeclaredDeny): GuardDecision => ({ decision: rule.ask ? 'ask' : 'deny', reason: `${rule.reason}${rule.fix ? ` Fix: ${rule.fix}` : ''}` })
// A refusal names the command it judged, so an agent can tell which part of a chain was refused.
const named = (invocation: ParsedInvocation) => {
    const words = invocation.executable === null ? [] : [invocation.executable, ...invocation.argv]
    const shown: string[] = []
    for (const word of words) {
        if (!/^[\w./@+=:,%^~{}-]+$/.test(word) || [...shown, word].join(' ').length > 80) break
        shown.push(word)
    }
    return shown.length ? `\`${shown.join(' ')}${shown.length < words.length ? ' …' : ''}\`` : 'this command'
}
// A word whose value the guard cannot see, as a refusal names it.
const unseen = (value: string) => value === XARGS_INPUT ? 'the arguments xargs reads from standard input' : shownGuardWord(value)
const allowed: GuardDecision = Object.freeze({ decision: 'allow', reason: 'Every invocation matches an exact permitted profile or bounded data operation.' })
// Calls left to the agent tool's own permissions: a listed MCP tool, a call reaching outside the configured roots,
// shell the guard does not read and an admin merge. The adapter answers them with nothing, so the tool's own prompt applies.
const mcpDeferred = 'MCP tool satisfies the declared tool restrictions.'
const outsideDeferred = 'Nothing the guard checks refuses this call; what it reaches outside the configured roots is left to the agent tool\'s own permissions.'
const unreadDeferred = 'The guard does not read this shell form and its words name nothing it refuses, so the call is left to the agent tool\'s own permissions.'
// `gh pr merge --admin` bypasses the branch protection the host enforces on every other merge, so a person approves it in the agent tool.
const adminMergeDeferred = '`gh pr merge --admin` bypasses branch protection, so the call is left to the agent tool\'s own permissions, where a person approves it.'
const apiMergeDeferred = 'A `gh api` call that merges a pull request or enables auto-merge, or a GraphQL query the guard does not read, can merge past what `gh pr merge` shows, so the call is left to the agent tool\'s own permissions, where a person approves it.'

/**
 * A rule's decision under the person's `[guards.rules]`: a denial or deferral moved to deny, to ask, to approve (a
 * deferral) or to allow (undefined, so evaluation goes on as if the rule had not fired). Anything without a
 * rule, a person's own declaration or a check the guard could not complete, stands as it is.
 */
export function settleGuardDecision(decision: GuardDecision, rules: GuardRuleOverrides | undefined, configPath: string): GuardDecision | undefined {
    if (decision.rule === undefined || decision.decision !== 'deny' && decision.decision !== 'defer') return decision
    const action = guardRuleAction(decision.rule, rules)
    if (action === 'allow') return undefined
    if (action === 'deny') return decision.decision === 'deny' ? decision : { decision: 'deny', rule: decision.rule,
        reason: `Refusing ${GUARD_RULES[decision.rule].covers}: [guards.rules] ${decision.rule} is "deny" in ${posix.basename(configPath)}.` }
    if (action === 'ask') return { decision: 'ask', rule: decision.rule,
        reason: `[guards.rules] ${decision.rule} is "ask" in ${posix.basename(configPath)}, so a person decides: ${decision.reason}` }
    return decision.decision === 'defer' ? decision : { decision: 'defer', rule: decision.rule,
        reason: `[guards.rules] ${decision.rule} is "approve" in ${posix.basename(configPath)}, so the agent tool asks: ${decision.reason}` }
}
function record(value: JsonSnapshot | undefined): value is JsonSnapshotObject {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
}
function keys(value: JsonSnapshotObject, names: string[]): boolean {
    return Object.keys(value).length === names.length && names.every((name) => Object.hasOwn(value, name))
}
function scalar(value: JsonSnapshot | undefined): value is string {
    return typeof value === 'string' && value.length > 0 && !/[\uD800-\uDFFF]/u.test(value) && !/[\x00-\x1f\x7f]/.test(value) && Buffer.byteLength(value) <= GUARD_INPUT_LIMITS.wordBytes
}
function canonical(value: JsonSnapshot | undefined): value is string {
    return scalar(value) && value.startsWith('/') && value !== '/' && posix.normalize(value) === value && !value.endsWith('/')
}
function within(path: string, root: string): boolean { return path === root || path.startsWith(root === '/' ? '/' : root + '/') }
// Why a word the guard would judge as a path, or the working directory it resolves from, is not one: named with the rule it breaks.
function brokenPathRule(value: JsonSnapshot | undefined): string | undefined {
    return typeof value !== 'string' || value.length === 0 ? 'is empty'
        : /[\x00-\x1f\x7f]/.test(value) ? 'holds a control character, such as a newline, which no path the guard judges holds'
        : /[\uD800-\uDFFF]/u.test(value) ? 'holds an unpaired surrogate, which is not text'
        : Buffer.byteLength(value) > GUARD_INPUT_LIMITS.pathBytes ? `is longer than ${GUARD_INPUT_LIMITS.pathBytes} bytes` : undefined
}
const shownJsonWord = (value: JsonSnapshot | undefined) => typeof value === 'string' ? ` ${shownGuardWord(value)}` : ''
function malformedPath(path: JsonSnapshot | undefined): string | undefined {
    const rule = brokenPathRule(path)
    return rule && `Guard path or working directory is malformed: the word${shownJsonWord(path)}, judged as a path, ${rule}.`
}
function malformedDirectory(cwd: JsonSnapshot | undefined): string | undefined {
    const rule = brokenPathRule(cwd) ?? (canonical(cwd) ? undefined : 'is not an absolute, normalised path other than /')
    return rule && `Guard path or working directory is malformed: the working directory${shownJsonWord(cwd)} ${rule}.`
}
function identity(value: JsonSnapshot | undefined): value is string { return typeof value === 'string' && value.length <= 64 && IDENTITY.test(value) }
function strings(value: JsonSnapshot | undefined): value is readonly string[] {
    return Array.isArray(value) && value.every(scalar)
}
function argv(value: JsonSnapshot | undefined): value is readonly string[] {
    return Array.isArray(value) && value.length <= GUARD_INPUT_LIMITS.words && value.every((word) =>
        typeof word === 'string' && !/[\uD800-\uDFFF]/u.test(word) && !/[\x00-\x1f\x7f]/.test(word)
        && Buffer.byteLength(word) <= GUARD_INPUT_LIMITS.wordBytes && word !== '*' && word !== '**')
}
function ruleArgv(value: JsonSnapshot | undefined): value is readonly string[] {
    return Array.isArray(value) && GuardCommandArgv.safeParse(value).success
}
// The agent's own areas are derived per call from what the harness reports; none is the home directory
// or above it, which would admit every shell startup file below.
/** A subagent name as Claude Code reports it in `agent_type` and names its memory directory. */
export const AGENT_TYPE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/
function agentAreas(p: JsonSnapshotObject): boolean {
    const outsideHome = (path: string) => typeof p.homeDirectory !== 'string' || !within(p.homeDirectory, path)
    const located = (value: JsonSnapshot | undefined, kinds: readonly string[], kind: 'tool' | 'kind') => record(value) && keys(value, [kind, 'path'])
        && kinds.includes(String(value[kind])) && canonical(value.path) && outsideHome(value.path)
    return (p.agentHomes === undefined || Array.isArray(p.agentHomes) && p.agentHomes.length <= 8 && p.agentHomes.every(item => located(item, AGENT_HOME_TOOLS, 'tool')))
        && (p.agentWorkspaces === undefined || Array.isArray(p.agentWorkspaces) && p.agentWorkspaces.length <= 16 && p.agentWorkspaces.every(item => located(item, ['scratchpad', 'temporary'], 'kind')))
        && (p.agentReadAreas === undefined || strings(p.agentReadAreas) && p.agentReadAreas.length <= 16 && p.agentReadAreas.every(path => canonical(path) && outsideHome(path)))
        && (p.agentMemoryKeys === undefined || strings(p.agentMemoryKeys) && p.agentMemoryKeys.length <= 512 && p.agentMemoryKeys.every(key => /^[A-Za-z0-9-]{1,255}$/.test(key)))
        && (p.agentType === undefined || typeof p.agentType === 'string' && AGENT_TYPE.test(p.agentType))
}
function capturePolicy(value: unknown): GuardEvaluationPolicy | undefined {
    const p = snapshotJson(value)
    if (!record(p) || !keys(p, ['canonicalRoot', 'configPath', 'allowedRoots', 'instances', 'templates', 'protectedIdentities', 'protectedBranches', 'hostedDatabaseHosts', 'vendorHosts', 'declaredDenies', 'ripgrepConfigActive', 'executionDirectories', 'searchDirectories', 'secretFileIdentities', 'protectedFilesLinked', 'cockpitInvocations', ...p.mcpAllowedTools === undefined ? [] : ['mcpAllowedTools'], ...p.homeDirectory === undefined ? [] : ['homeDirectory'], ...p.cockpitPackageDirectories === undefined ? [] : ['cockpitPackageDirectories'],
        ...['secretPaths', 'writePaths', 'externalSearchDirectories', 'guardRuntime',
            'agentHomes', 'agentMemoryKeys', 'agentType', 'agentWorkspaces', 'agentReadAreas', 'recordedGuardScript', 'checkoutGroups',
            'rules', 'personInvocations', 'repositoryBranches'].filter(key => p[key] !== undefined)])
        // A rule that protects the guard or keeps secrets from agents stays deny, whatever produced the policy.
        || p.rules !== undefined && (!record(p.rules) || Object.entries(p.rules).some(([name, action]) => !isGuardRuleName(name)
            || !guardRuleActions(name).includes(action as never)))
        || p.recordedGuardScript !== undefined && p.recordedGuardScript !== true
        || [p.writePaths, p.guardRuntime].some(list => list !== undefined && (!strings(list) || list.length > 64 * 16 || !list.every(canonical)))
        // A write path or root that is the home directory or above it would admit every shell startup file below.
        || [p.writePaths, p.allowedRoots].some(list => Array.isArray(list) && typeof p.homeDirectory === 'string' && (list as string[]).some(path => within(p.homeDirectory as string, path)))
        || !agentAreas(p)
        || p.secretPaths !== undefined && (!strings(p.secretPaths) || p.secretPaths.length > GUARD_LOCATION_LIMITS.secretPaths || !p.secretPaths.every(canonical))
        || p.externalSearchDirectories !== undefined && (!strings(p.externalSearchDirectories) || p.externalSearchDirectories.length > GUARD_LOCATION_LIMITS.searchPathDirectories
            || !p.externalSearchDirectories.every(canonical))
        || p.homeDirectory !== undefined && (!canonical(p.homeDirectory) || p.homeDirectory === '/')
        || p.cockpitPackageDirectories !== undefined && (!strings(p.cockpitPackageDirectories) || p.cockpitPackageDirectories.length > GUARD_LOCATION_LIMITS.packageDirectories
            || !p.cockpitPackageDirectories.every(canonical))
        || p.mcpAllowedTools !== undefined && !McpAllowedTools.safeParse(p.mcpAllowedTools).success
        || !canonical(p.canonicalRoot) || !canonical(p.configPath) || posix.dirname(p.configPath) !== p.canonicalRoot || !strings(p.allowedRoots) || !p.allowedRoots.includes(p.canonicalRoot) || !p.allowedRoots.every(canonical)
        || !strings(p.protectedBranches) || !strings(p.hostedDatabaseHosts) || !strings(p.vendorHosts)
        || !Array.isArray(p.instances) || !strings(p.templates) || p.templates.length > GUARD_LOCATION_LIMITS.templates || !Array.isArray(p.protectedIdentities) || !Array.isArray(p.declaredDenies)
        || typeof p.ripgrepConfigActive !== 'boolean' || typeof p.protectedFilesLinked !== 'boolean' || !Array.isArray(p.cockpitInvocations)
        || !strings(p.executionDirectories) || p.executionDirectories.length > GUARD_LOCATION_LIMITS.packageDirectories
        || !strings(p.searchDirectories) || p.searchDirectories.length > GUARD_LOCATION_LIMITS.searchPathDirectories
        || p.secretFileIdentities !== null && (!Array.isArray(p.secretFileIdentities) || p.secretFileIdentities.length > GUARD_SECRET_FILE_LIMIT || !p.secretFileIdentities.every(identity))) return undefined
    const roots = p.allowedRoots
    const confined = (value: JsonSnapshot | undefined): value is string => canonical(value) && roots.some((root) => within(value, root))
    if (![...p.executionDirectories, ...p.searchDirectories].every(confined)
        || [p.hostedDatabaseHosts, p.vendorHosts].some((hosts) => hosts.length > GUARD_HOST_LIMITS.rows
        || !hosts.every(isGuardHost) || new Set(hosts.map(normalizeGuardHost)).size !== hosts.length)
        || p.protectedBranches.some((branch) => /[\s:*?\[\\]/.test(branch))
        // A branch only a repository's own list named would be missing where the repository cannot be told.
        || p.repositoryBranches !== undefined && (!Array.isArray(p.repositoryBranches) || p.repositoryBranches.length > 513
            || p.repositoryBranches.some(row => !record(row) || !keys(row, ['repository', 'branches', 'remotes']) || row.repository !== null && !canonical(row.repository)
                || !strings(row.branches) || !row.branches.every(branch => (p.protectedBranches as readonly string[]).includes(branch)) || !strings(row.remotes)))
        || p.instances.some((item) => !record(item) || !keys(item, ['name', 'path']) || !scalar(item.name) || !confined(item.path))
        || p.secretPaths !== undefined && !p.secretPaths.every(confined)
        || p.checkoutGroups !== undefined && (!Array.isArray(p.checkoutGroups) || p.checkoutGroups.length > 256
            || p.checkoutGroups.some(group => !strings(group) || group.length < 2 || new Set(group).size !== group.length || !group.every(top => canonical(top) && roots.includes(top))))
        || !p.templates.every(confined)
        || p.declaredDenies.length > 128 || p.declaredDenies.some((item) => !record(item)
            || !keys(item, ['match', 'argv', 'reason', ...['containsAny', 'fix', 'ask'].filter(key => item[key] !== undefined)])
            || item.ask !== undefined && item.ask !== true
            || item.containsAny !== undefined && (item.match !== 'prefix' || !ruleArgv(item.containsAny))
            || !['prefix', 'contains', 'variable'].includes(String(item.match)) || !ruleArgv(item.argv)
            || item.match === 'variable' && (item.argv.length !== 1 || !GUARD_VARIABLE.test(item.argv[0]!)) || !scalar(item.reason)
            || item.fix !== undefined && !scalar(item.fix))
        || [p.cockpitInvocations, ...p.personInvocations === undefined ? [] : [p.personInvocations]].some(list => !Array.isArray(list) || list.some((item) => !record(item) || !keys(item, ['executable', 'cwd', 'argv'])
            // A command that only reads may start outside the roots, where the rest of the call is judged as any other there.
            || !scalar(item.executable) || item.executable.includes('*') || !canonical(item.cwd) || !argv(item.argv)))
        || p.protectedIdentities.some((item) => !record(item) || !keys(item, ['path', 'identity', 'ancestors']) || !confined(item.path)
            || item.identity !== null && !identity(item.identity) || !Array.isArray(item.ancestors) || !item.ancestors.every(identity))) return undefined
    // A policy that omits an identity would silently fall back to spellings, so coverage is exact.
    const expected = new Set([...p.instances.map((item) => (item as JsonSnapshotObject).path as string), ...p.secretPaths ?? [],
        ...GUARD_ROOT_PROTECTIONS.map((item) => `${p.canonicalRoot}/${item.path}`)])
    const carried = new Set(p.protectedIdentities.map((item) => (item as JsonSnapshotObject).path as string))
    if (carried.size !== p.protectedIdentities.length || carried.size !== expected.size || [...expected].some((path) => !carried.has(path))) return undefined
    // Every field above is captured own data and checked before entering the typed policy core.
    return p as unknown as GuardEvaluationPolicy
}

function hostUsed(value: string, configured: string): boolean {
    const host = normalizeGuardHost(configured)
    // Resolvers apply compatibility normalisation before lookup, so fullwidth letters and the
    // ideographic full stops name the same host as their ASCII spelling.
    const lower = value.normalize('NFKC').replace(/[\u3002\uff0e\uff61]/g, '.').toLowerCase()
    let offset = lower.indexOf(host)
    while (offset >= 0) {
        const before = lower[offset - 1]
        const after = lower[offset + host.length]
        const afterDot = after === '.' ? lower[offset + host.length + 1] : undefined
        if ((before === undefined || !/[a-z0-9_.-]/.test(before) || configured.startsWith('*.') && before === '.')
            && (after === undefined || !/[a-z0-9_.-]/.test(after) || after === '.' && (afterDot === undefined || !/[a-z0-9_.-]/.test(afterDot)))) return true
        offset = lower.indexOf(host, offset + 1)
    }
    return false
}

// Commands whose arguments name files they read, so a rule for one is a rule for reading those files.
const READING_EXECUTABLES = new Set(['cat', 'head', 'tail', 'wc', 'shasum', 'jq', 'sed', 'grep', 'rg', 'fd', 'find', 'ls'])

/** The operands of a Git verb, without the values of the options in `valued`. */
function gitOperands(args: readonly string[], valued: readonly string[]): readonly string[] {
    const operands: string[] = []
    for (let index = 0; index < args.length; index++) {
        const arg = args[index]!
        if (arg === '--') { operands.push(...args.slice(index + 1)); break }
        if (valued.includes(arg)) index++
        else if (!arg.startsWith('-')) operands.push(arg)
    }
    return operands
}

/**
 * Whether a package manager or tool CLI writes the person's own configuration (`configuration`), npm's project-local
 * `.npmrc` (`project`), or installs into their global environment (`install`). npm's node-options and script-shell in
 * either configuration run under every later npm and npx command, a person's own `npx --no cockpit` included; an install
 * writes programs outside the roots and changes no setting.
 */
function toolConfigurationWrite(invocation: ParsedInvocation): 'configuration' | 'install' | 'project' | undefined {
    const name = posix.basename(invocation.executable ?? '')
    const argv = invocation.argv
    const [first, second] = argv.filter(arg => !arg.startsWith('-'))
    // What follows `--` is a script's or a program's, such as a test runner's own `-g`.
    const own = argv.includes('--') ? argv.slice(0, argv.indexOf('--')) : argv
    const global = own.some((arg, at) => /^(?:-[a-zA-Z]*g[a-zA-Z]*|--global)(?:=(?!false$).*)?$|^--location=(?:global|user)$/.test(arg) || arg === '--location' && ['global', 'user'].includes(own[at + 1] ?? ''))
    if (['npm', 'pnpm', 'yarn'].includes(name)) {
        const writesConfig = ['config', 'c'].includes(first ?? '') && ['set', 'delete', 'rm', 'del', 'edit', 'fix'].includes(second ?? '') || name === 'npm' && ['set', 'edit'].includes(first ?? '')
        if (writesConfig) return name === 'npm' && !global && argv.some((arg, at) => arg === '--location=project' || arg === 'project' && argv[at - 1] === '--location') ? 'project' : 'configuration'
        if (global && !['list', 'ls', 'root', 'bin', 'outdated', 'view', 'info', 'prefix', 'config'].includes(first ?? '') || name !== 'pnpm' && ['link', 'ln'].includes(first ?? '')
            || name === 'yarn' && first === 'global') return 'install'
    }
    if (name === 'bun' && global && ['add', 'install', 'i', 'link', 'remove', 'update'].includes(first ?? '')) return 'install'
    if (name === 'go' && first === 'env' && argv.some(arg => /^-[wu]$/.test(arg))) return 'configuration'
    if (['go', 'cargo'].includes(name) && first === 'install') return 'install'
    if (name === 'uv' && first === 'tool' && ['install', 'upgrade'].includes(second ?? '')) return 'install'
    if (['pip', 'pip3'].includes(name) && first === 'install' && argv.includes('--user')) return 'install'
    if (name === 'pipx' && ['install', 'inject', 'upgrade', 'upgrade-all', 'reinstall', 'reinstall-all'].includes(first ?? '')) return 'install'
    if (name === 'gh' && (first === 'config' && second === 'set' || first === 'alias' && ['set', 'import'].includes(second ?? ''))) return 'configuration'
    if (name === 'gh' && ['extension', 'extensions', 'ext'].includes(first ?? '') && ['install', 'upgrade'].includes(second ?? '')) return 'install'
    return undefined
}

// The options that leave a global install where the tool puts it and replace no program another tool installed.
const PLAIN_INSTALL_OPTIONS: ReadonlySet<string> = new Set(['-g', '--global', '--location=global', '--user', '--upgrade', '-U', '--ignore-scripts', '--no-audit', '--no-fund',
    '-q', '--quiet', '--silent', '-v', '--verbose'])
// A pre-release is part of a Python version, as in `2.0rc1`.
const PYTHON_VERSION = /^==\d+(?:\.\d+)*(?:(?:a|b|rc)\d+)?$/
// A name that ends so is a file beside the command to npm, pip, pipx and uv alike.
const ARCHIVE_NAME = /\.(?:t?(?:ar|gz|bz2?|xz|lz)|lzma|zst|zip|whl|egg)$/i
// The installers that take a bare name from the registry the person configured, whatever the working directory holds, and
// how each spells a version. The others read a registry or source from a file an agent may write beside the command.
const REGISTRY_INSTALLERS: Readonly<Record<string, readonly [verb: RegExp, version: RegExp]>> = {
    'npm': [/^(?:install|i|add)$/, /^@(?:\d+(?:\.\d+){0,2}(?:-(?:alpha|beta|rc|next)(?:\.\d+)?)?|latest|next)$/],
    'uv tool': [/^install$/, /^(?:@|==)(?:\d+(?:\.\d+)*|latest)$/],
    'pipx': [/^install$/, PYTHON_VERSION],
    'pip': [/^install$/, PYTHON_VERSION],
    'pip3': [/^install$/, PYTHON_VERSION],
}
/**
 * Whether a global install names only packages by their registry name, optionally at a version. A path, archive, URL, Git
 * source or alias can hold a package an agent wrote under any name, the cockpit's own included.
 */
function installsFromRegistry(invocation: ParsedInvocation): boolean {
    const [first, ...rest] = invocation.argv.filter(arg => !arg.startsWith('-'))
    const nested = invocation.executable === 'uv' && first === 'tool'
    const installer = REGISTRY_INSTALLERS[nested ? 'uv tool' : invocation.executable ?? '']
    const [verb, ...packages] = nested ? rest : [first, ...rest]
    return installer !== undefined && installer[0].test(verb ?? '') && packages.length > 0 && invocation.argv.every(arg => !arg.startsWith('-') || PLAIN_INSTALL_OPTIONS.has(arg))
        && packages.every(word => { const name = /^(?:@[a-z0-9][a-z0-9_-]*\/)?[a-z0-9][a-z0-9._-]*/i.exec(word!)?.[0]; return name !== undefined && !ARCHIVE_NAME.test(word!) && fold(name) !== '@b00dea/cockpit' && (word === name || installer[1].test(word!.slice(name.length))) })
}

// Text the guard does not read as commands: `NAME=`, `NAME+=`, `${NAME:=…}`, `env.NAME = ` or `environ['NAME'] = `, but neither
// `$NAME=`, a comparison nor a URL's query.
const variableSetInText = (name: string) => new RegExp(`(?<![\\w$?&])${name}(?:['"]\\]|\\[[^\\]]*\\])?\\s*(?::{1,2}|\\+)?=(?![=~])`)
// Programs that print, search or record the text they are handed, so an assignment among their words sets nothing.
const HANDLES_TEXT = /^(?:echo|printf|[ef]?grep|rg|ag|ack|sed|awk|git|gh)$/

/**
 * Whether an invocation sets the variable a `variable` rule names: before the command, through a wrapper such as `env`, with a
 * shell builtin or expansion, or handed to a program as an assignment (`make NAME=1`, `docker run -e NAME=1`, `node -e` code).
 */
function setsVariable(invocation: ParsedInvocation, name: string): boolean {
    const program = posix.basename(invocation.executable ?? '')
    // `declare -p NAME` prints it.
    const reads = program === 'unset' || ['declare', 'typeset', 'local', 'export', 'readonly'].includes(program) && invocation.argv.some(arg => /^-[A-Za-z]*p/.test(arg))
    if (reads) return false
    if (invocation.words.some(word => word.role === 'environment-assignment-value' && word.name === name
        || word.dynamic && new RegExp(`\\$\\{${name}:{0,2}=`).test(word.value))) return true
    if (assignsVariable(invocation, name)) return true
    // What a launcher or `find -exec` starts is judged as the program it is; a shell's `-c` text is read as commands of its own.
    const started = program === 'find' ? invocation.argv[invocation.argv.findIndex(arg => /^-(?:exec|ok)(?:dir)?$/.test(arg)) + 1] ?? '' : program
    if (HANDLES_TEXT.test(posix.basename(started))) return false
    const own = invocation.argv.slice(0, invocation.ownWords)
    const operand = new RegExp(`^(?:-[A-Za-z]|--?[\\w-]+=)?${name}(?:\\[.*?\\])?\\+?=`, 's')
    return own.some(word => operand.test(word)) || namesInterpreter(program) && !/sh$/.test(program) && own.some(word => variableSetInText(name).test(word))
}

function ruleMatches(invocation: ParsedInvocation, rule: GuardDeclaredDeny): boolean {
    if (rule.match === 'variable') return setsVariable(invocation, rule.argv[0]!)
    if (invocation.executable === null) return false
    const words = [invocation.executable, ...invocation.argv]
    return rule.match === 'prefix' ? ruleMatchesAt(words, 0, rule) : words.some((_, start) => ruleMatchesAt(words, start, rule))
}

function ruleMatchesAt(words: readonly string[], start: number, rule: GuardDeclaredDeny): boolean {
    return rule.argv.every((_, index) => ruleWordMatches(rule.argv, index, words[start + index]))
        && (rule.containsAny === undefined || words.slice(start + rule.argv.length).some(word => rule.containsAny!.includes(word)))
}

// A rule's first word names a program, and the parser reads a program's name folded, so the rule's is folded too.
// One naming a bare program also matches it run by path, `/usr/bin/make` for `make`, and one naming a path matches it under any case.
function ruleWordMatches(argv: readonly string[], index: number, word: string | undefined): boolean {
    if (word === undefined) return false
    if (index > 0) return argv[index] === word
    const program = foldGuardProgram(argv[0]!), spelled = foldGuardProgram(word)
    return program === spelled || (program.includes('/') ? fold(program) === fold(spelled) : posix.basename(spelled) === program)
}

/**
 * `directories` holds each `-C` operand as spelled, with the directory it resolves from. `literalPathspecs` marks
 * `--literal-pathspecs`, which Git reads as naming each path exactly; it is admitted only where it stages.
 */
export interface GitInvocation { verb: string; args: readonly string[]; cwd: string; directories: readonly { path: string; cwd: string }[]; uncertain: boolean; literalPathspecs?: true }
// Git verbs whose decision depends on the repository's current branch or push destination.
export const GUARD_BRANCH_VERBS: ReadonlySet<string> = new Set(['push', 'commit', 'rebase', 'reset', 'pull', 'filter-branch', 'filter-repo'])
// Options before the verb that change neither the repository nor what Git runs, and those that print about Git and stop there.
const GIT_PLAIN_OPTIONS: ReadonlySet<string> = new Set(['--no-pager', '-P', '--paginate', '-p', '--no-optional-locks'])
const GIT_PRINTS_ONLY: ReadonlySet<string> = new Set(['--version', '-v', '--help', '-h', '--exec-path', '--html-path', '--man-path', '--info-path'])
export function gitInvocation(invocation: ParsedInvocation): GitInvocation | undefined {
    if (invocation.executable === null || posix.basename(invocation.executable) !== 'git') return undefined
    const args = invocation.argv
    let cursor = 0
    let cwd = invocation.cwd
    let uncertain = false
    const directories: { path: string; cwd: string }[] = []
    let literalPathspecs = false
    while (args[cursor]?.startsWith('-')) {
        const option = args[cursor++]!
        if (option === '--') break
        // Git prints about itself and runs nothing after such an option.
        if (GIT_PRINTS_ONLY.has(option)) return { verb: '', args: [], cwd, directories, uncertain: false }
        if (option === '-C') {
            const directory = args[cursor++]
            if (directory === undefined) return { verb: '', args: [], cwd, directories, uncertain: true }
            directories.push({ path: directory, cwd })
            cwd = posix.resolve(cwd, directory)
        } else if (['-c', '--git-dir', '--work-tree', '--namespace', '--config-env'].includes(option)) {
            const value = args[cursor++]
            // A pager or editor changes neither the repository nor what Git answers about it.
            if (option !== '-c' || value === undefined || !GIT_TERMINAL_KEY.test(value.split('=')[0]!)) uncertain = true
        } else if (GIT_PLAIN_OPTIONS.has(option)) {
            continue
        } else if (option === '--literal-pathspecs') {
            literalPathspecs = true
        } else if (/^--(?:git-dir|work-tree|namespace|config-env)=/.test(option)) {
            uncertain = true
        } else return { verb: '', args: [], cwd, directories, uncertain: true }
    }
    const verb = args[cursor++] ?? ''
    // Every other verb's pathspec checks read magic and globs as Git does by default.
    if (literalPathspecs && !GIT_STAGING_VERBS.has(verb)) return { verb: '', args: [], cwd, directories, uncertain: true }
    return { verb, args: splitGitShortOptions(verb, args.slice(cursor)), cwd, directories, uncertain, ...literalPathspecs ? { literalPathspecs: true } : {} }
}

/**
 * Short options split one per word, as Git reads them: `-qb x` is `-q -b x` and `-bx` is `-b x`, for a verb
 * whose options the guard lists, so every later check sees each option. A bundle holding a letter the
 * verb does not take is left whole, which that verb's option check refuses. The word after an option
 * that takes a separate value is that value, kept whole: Git reads `-m -qb` as the message `-qb`.
 */
function splitGitShortOptions(verb: string, args: readonly string[]): readonly string[] {
    const options = GIT_WRITE_OPTIONS[verb === 'worktree' ? 'worktree add' : verb]
    if (!options) return args
    const split: string[] = []
    for (let index = 0; index < args.length; index++) {
        const arg = args[index]!
        if (arg === '--') { split.push(...args.slice(index)); break }
        let words = [arg]
        if (/^-[A-Za-z]{2,}/.test(arg)) {
            const letters: string[] = []
            for (const [at, letter] of [...arg.slice(1)].entries()) {
                if (options.valued.has(`-${letter}`)) { letters.push(`-${letter}`, ...arg.slice(at + 2) ? [arg.slice(at + 2)] : []); break }
                if (!options.plain.has(`-${letter}`)) { letters.length = 0; break }
                letters.push(`-${letter}`)
            }
            if (letters.length) words = letters
        }
        split.push(...words)
        if (options.valued.has(words.at(-1)!) && index + 1 < args.length) split.push(args[++index]!)
    }
    return split
}

// The options each Git verb that writes the work tree, the index or a checkout takes, and those that take a
// value. Any other option, such as `--stdin`, a revision walk (`--all`, `--branches`, `--glob`) or
// `--recurse-submodules`, writes what the guard cannot name before it runs, so it is refused.
const gitOptions = (plain: string, valued: string) => ({ plain: new Set(plain.split(' ')), valued: new Set(valued.split(' ')) })
const GIT_WRITE_OPTIONS: Readonly<Record<string, ReturnType<typeof gitOptions>>> = {
    merge: gitOptions('--abort --continue --quit -e --edit --no-edit --ff --no-ff --ff-only --squash --no-squash --commit --no-commit --stat --no-stat -n --log --no-log '
        + '--signoff --no-signoff --allow-unrelated-histories --autostash --no-autostash --rerere-autoupdate --no-rerere-autoupdate --progress --no-progress -q --quiet -v '
        + '--verbose --verify-signatures --no-verify-signatures --overwrite-ignore --no-overwrite-ignore --summary --no-summary --no-verify -S --gpg-sign', '-m -F -s -X --strategy '
        + '--strategy-option --file --message --into-name --cleanup'),
    checkout: gitOptions('-q --quiet -f --force -m --merge --detach -t --track --no-track --guess --no-guess --ignore-other-worktrees --overwrite-ignore --no-overwrite-ignore '
        + '--progress --no-progress -p --patch --ours --theirs --overlay --no-overlay --ignore-skip-worktree-bits -l --pathspec-file-nul', '-b -B --orphan --conflict --pathspec-from-file'),
    switch: gitOptions('-q --quiet -f --force --discard-changes -m --merge -d --detach -t --track --no-track --guess --no-guess --ignore-other-worktrees --progress --no-progress',
        '-c -C --create --force-create --orphan --conflict'),
    restore: gitOptions('-W --worktree -S --staged -q --quiet -p --patch --ours --theirs -m --merge --overlay --no-overlay --ignore-unmerged --ignore-skip-worktree-bits '
        + '--progress --no-progress --pathspec-file-nul', '-s --source --conflict --pathspec-from-file'),
    'checkout-index': gitOptions('-u --index -q --quiet -f --force -a --all -n --no-create --temp -z --ignore-skip-worktree-bits', '--stage --prefix'),
    reset: gitOptions('--soft --mixed --hard --merge --keep -q --quiet -p --patch -N --intent-to-add --no-refresh --refresh --pathspec-file-nul', '--pathspec-from-file'),
    'cherry-pick': gitOptions('--continue --skip --quit --abort -e --edit --no-edit -n --no-commit -s --signoff -x -r --ff --allow-empty --allow-empty-message '
        + '--keep-redundant-commits --rerere-autoupdate --no-rerere-autoupdate -S --gpg-sign', '-m --mainline -X --strategy --strategy-option --cleanup --empty'),
    revert: gitOptions('--continue --skip --quit --abort -e --edit --no-edit -n --no-commit -s --signoff --reference --rerere-autoupdate --no-rerere-autoupdate -S --gpg-sign',
        '-m --mainline -X --strategy --strategy-option --cleanup'),
    rebase: gitOptions('--continue --skip --abort --quit --edit-todo --show-current-patch -i --interactive -q --quiet -v --verbose --stat -n --no-stat --autosquash '
        + '--no-autosquash --autostash --no-autostash --keep-empty --no-keep-empty --root --fork-point --no-fork-point --keep-base --signoff --committer-date-is-author-date '
        + '--ignore-date --reset-author-date --ignore-whitespace --no-verify --verify --rerere-autoupdate --no-rerere-autoupdate --update-refs --no-update-refs '
        + '--reapply-cherry-picks --no-reapply-cherry-picks -f --force-rebase --no-ff --apply -m --merge -r --rebase-merges --no-rebase-merges -S --gpg-sign', '--onto -s --strategy -X '
        + '--strategy-option -C --whitespace --empty'),
    stash: gitOptions('-p --patch -k --keep-index --no-keep-index -u --include-untracked -a --all -q --quiet -S --staged --pathspec-file-nul --index',
        '-m --message --pathspec-from-file'),
    pull: gitOptions('--ff --no-ff --ff-only -r --rebase --no-rebase --squash --no-squash --commit --no-commit -e --edit --no-edit --stat --no-stat -n --log --no-log '
        + '--autostash --no-autostash --signoff --no-signoff -q --quiet -v --verbose --progress --no-progress --prune --no-tags --tags --no-verify', '-s --strategy -X '
        + '--strategy-option --depth -j --jobs -o --server-option --cleanup'),
    'worktree add': gitOptions('-f --force -d --detach --checkout --lock --track --no-track --guess-remote --no-guess-remote -q --quiet --relative-paths --no-relative-paths',
        '-b -B --reason'),
    'update-index': gitOptions('--add --remove --refresh --really-refresh -q --ignore-submodules --unmerged --ignore-missing --assume-unchanged --no-assume-unchanged '
        + '--skip-worktree --no-skip-worktree --fsmonitor-valid --no-fsmonitor-valid --force-remove --replace --info-only --verbose --chmod --untracked-cache '
        + '--no-untracked-cache -z --again -g', '--cacheinfo'),
}

/**
 * The first option in `args` a verb does not take, alone or bundled, before `--`; or an option given a
 * separate value that starts with `-`, which the checks reading options by their spelling would take for one.
 */
function unknownGitOption(args: readonly string[], known: ReturnType<typeof gitOptions>): string | undefined {
    const value = (index: number) => args[index]?.startsWith('-') ? `${args[index - 1]} ${args[index]}` : undefined
    for (let index = 0; index < args.length; index++) {
        const arg = args[index]!
        if (arg === '--') return undefined
        if (!arg.startsWith('-') || arg === '-') continue
        if (arg.startsWith('--')) {
            const name = arg.split('=')[0]!
            if (known.valued.has(name) && !arg.includes('=')) { if (value(++index)) return value(index) }
            else if (!known.plain.has(name) && !known.valued.has(name)) return arg
            continue
        }
        // A short option bundle: each letter takes no value, until one that takes the rest or the next word.
        for (const [at, letter] of [...arg.slice(1)].entries()) {
            if (known.valued.has(`-${letter}`)) { if (at === arg.length - 2 && value(++index)) return value(index); break }
            if (!known.plain.has(`-${letter}`)) return arg
        }
    }
    return undefined
}

/**
 * A revision whose content a Git verb writes into the working tree, and what it is compared with: HEAD
 * by default, since Git keeps or refuses a local change a merge or checkout would overwrite;
 * `worktree` for a verb that overwrites local changes; or another revision for a verb that applies the
 * difference between two, where a `from` that names no commit means every file `revision` holds.
 */
export interface GitTreeTarget {
    /** A revision, or `:index` for the index. */
    readonly revision: string
    /** What the revision is compared with: a revision (HEAD when absent), `worktree`, or `:merge-base` with HEAD. */
    readonly from?: string
    /** The pathspecs a verb names, as spelled; absent for the whole tree. */
    readonly paths?: readonly string[]
    /**
     * What a revision that names no commit stands for: `index`, which makes it and `paths` pathspecs
     * written from the index, as checkout reads them; `remote`, the one remote branch of that name, as
     * switch reads it; or `head`, as `worktree add` starts a branch there.
     */
    readonly fallback?: 'index' | 'remote' | 'head'
    /**
     * Whether a missing branch is first looked for as the one remote branch of its name: always (`true`),
     * as checkout does before reading a name no file holds as a path, or when `worktree.guessRemote` is set.
     */
    readonly remote?: true | 'config'
    /** A revision that may not exist and then writes nothing, as a stash without untracked files has none. */
    readonly optional?: true
    /** A plain switch, which keeps a local edit where the target matches the index. */
    readonly keepsLocal?: true
    /** Every path the two revisions differ at is listed too, so each is judged as one the verb writes, as a stash it applies. */
    readonly lists?: true
}
/** Whether a command before `at` in the call stashes the working tree of `cwd`, which gitTreeTargets takes as `stashed`. */
export function stashedBefore(invocations: readonly ParsedInvocation[], at: number, cwd: string): boolean {
    return invocations.slice(0, at).some((earlier) => {
        const git = gitInvocation(earlier)
        if (git?.verb !== 'stash' || git.cwd !== cwd) return false
        const [verb] = gitOperands(git.args, ['-m', '--message', '--pathspec-from-file'])
        return verb === undefined || ['push', 'save'].includes(verb)
    })
}

/**
 * What a Git verb writes into the working tree from revisions: `targets` to compare, and `unnamed` when
 * the content arrives only as the command runs (a pull that fetches), so no comparison made first can
 * name it; or `unmodelled`, why the guard cannot name what a form writes. Undefined for a verb that
 * writes no checkout content: a read, or a write of refs, objects or the index from the work tree.
 */
export type GitContentWrite = Readonly<{ targets: readonly GitTreeTarget[]; unnamed: boolean }> | Readonly<{ unmodelled: string }>
export function gitTreeTargets(git: GitInvocation, stashed = false): GitContentWrite | undefined {
    const control = git.args.some(arg => /^--(?:abort|continue|skip|quit|edit-todo|show-current-patch)$/.test(arg))
    const head = (revisions: readonly string[]) => ({ targets: revisions.map(revision => ({ revision })), unnamed: false })
    // A checkout writes the revision's files over what is on disk, which is what it is compared with: HEAD can
    // be moved under them without touching them.
    const onDisk = (revision: string, extra: Partial<GitTreeTarget> = {}) => ({ targets: [{ revision, from: 'worktree', ...extra }], unnamed: false })
    const previous = (revision: string) => revision === '-' ? '@{-1}' : revision
    const unmodelled = (why: string) => ({ unmodelled: why })
    const subcommand = gitOperands(git.args, [])[0]
    const options = GIT_WRITE_OPTIONS[git.verb === 'worktree' && subcommand === 'add' ? 'worktree add' : git.verb]
    const unknown = options && unknownGitOption(git.verb === 'worktree' ? git.args.slice(git.args.indexOf('add') + 1) : git.args, options)
    if (unknown !== undefined) return unmodelled(`takes ${shownGuardWord(unknown)}, an option that can write what the guard cannot name before it runs`)
    // A revision walk or a symmetric range names commits the guard does not list.
    const walked = (operands: readonly string[]) => operands.some(operand => operand.startsWith('^') || operand.includes('...'))
    // Paths read from a file are not named, so the whole tree is judged.
    const named = (paths: readonly string[]) => git.args.some(arg => arg.startsWith('--pathspec-from-file')) ? {} : { paths }
    const index = (target: GitTreeTarget) => ({ targets: [{ from: 'worktree', ...target }], unnamed: false })
    // Aborting a merge resets to HEAD. A sequence continues, skips, aborts or quits what the command that started it
    // set up, and that command was judged when it ran.
    if (git.verb === 'merge' && git.args.includes('--abort')) return onDisk('HEAD')
    if (['rebase', 'cherry-pick', 'revert', 'am'].includes(git.verb) && git.args.some(arg => /^--(?:abort|continue|skip|quit)$/.test(arg))) return undefined
    if (git.verb === 'merge' && !control) {
        const revisions = gitOperands(git.args, ['-m', '-F', '-s', '-X', '--strategy', '--strategy-option', '--file', '--message', '--into-name', '--cleanup'])
        if (walked(revisions)) return unmodelled('names commits by a range the guard does not list')
        return { targets: (revisions.length ? revisions.map(previous) : ['@{upstream}']).map(revision => ({ revision, from: ':merge-base' })), unnamed: false }
    }
    if (git.verb === 'checkout' || git.verb === 'switch') {
        const end = git.verb === 'checkout' ? git.args.indexOf('--') : -1
        const before = end < 0 ? git.args : git.args.slice(0, end)
        const creating = ['-b', '-B', '-c', '-C', '--create', '--force-create', '--orphan']
        const created = before.some(arg => creating.includes(arg))
        if (before.some((arg, at) => creating.includes(arg) && (before[at + 1] === undefined || before[at + 1]!.startsWith('-')))) return unmodelled('names no branch to create')
        const operands = gitOperands(before, [...creating, '--conflict', '--pathspec-from-file'])
        const paths = end < 0 ? undefined : git.args.slice(end + 1)
        const forced = before.some(arg => ['-f', '--force', '--discard-changes'].includes(arg) || /^-[a-zA-Z]*f/.test(arg) && !arg.startsWith('--'))
        // Without force or a merge, Git keeps a local edit where the target matches the index. `--conflict` merges too.
        const plain = forced || before.some(arg => arg === '-m' || arg === '--merge' || arg.startsWith('--conflict')) ? {} : { keepsLocal: true as const }
        // A new branch starts at its start point, checked out; one at HEAD writes nothing.
        if (created) return operands.length > 1 || paths?.length ? unmodelled('names paths beside a new branch') : operands[0] === undefined ? undefined : onDisk(previous(operands[0]), plain)
        // `checkout <rev> --` names no path: it switches to the revision; a forced checkout with none rewrites HEAD's files.
        if (paths !== undefined && !paths.length && !git.args.some(arg => arg.startsWith('--pathspec-from-file'))) {
            return operands.length > 1 ? unmodelled('names more than one revision') : operands[0] === undefined ? (forced ? onDisk('HEAD') : undefined) : onDisk(previous(operands[0]), plain)
        }
        if (paths !== undefined) return operands.length > 1 ? unmodelled('names more than one revision') : index({ revision: operands[0] ?? ':index', ...named(paths) })
        if (git.verb === 'checkout' && operands.length > 1) return index({ revision: operands[0]!, ...named(operands.slice(1)), fallback: 'index' })
        if (operands.length > 1) return unmodelled('names more than one revision')
        if (operands[0] === undefined) return forced ? onDisk('HEAD') : undefined
        // A name that is no branch is the one remote branch of that name, which Git creates a branch from; checkout
        // first reads it as a path. `--no-guess` turns the remote off.
        const guess = git.args.includes('--no-guess') ? {} : git.verb === 'checkout' ? { remote: true as const } : { fallback: 'remote' as const }
        return onDisk(previous(operands[0]), { ...git.verb === 'checkout' ? { fallback: 'index' as const, ...guess } : guess, ...plain })
    }
    if (git.verb === 'restore') {
        const staged = git.args.some(arg => arg === '--staged' || /^-[a-zA-Z]*S/.test(arg) && !arg.startsWith('--'))
        const worktree = git.args.some(arg => arg === '--worktree' || /^-[a-zA-Z]*W/.test(arg) && !arg.startsWith('--'))
        if (staged && !worktree) return undefined
        const at = git.args.findIndex(arg => arg === '-s' || arg === '--source')
        const source = at >= 0 ? git.args[at + 1] : git.args.find(arg => arg.startsWith('--source='))?.slice('--source='.length)
        return index({ revision: source ?? (staged ? 'HEAD' : ':index'), ...named(gitOperands(git.args, ['-s', '--source', '--conflict', '--pathspec-from-file'])) })
    }
    if (git.verb === 'checkout-index') return index({ revision: ':index', ...git.args.includes('--stdin') ? {} : named(gitOperands(git.args, ['--stage', '--prefix'])) })
    if (git.verb === 'reset' && git.args.some(arg => /^--(?:hard|merge|keep)$/.test(arg))) {
        const end = git.args.indexOf('--')
        const revision = (end < 0 ? git.args : git.args.slice(0, end)).find(arg => !arg.startsWith('-')) ?? 'HEAD'
        return { targets: [{ revision, from: 'worktree' }], unnamed: false }
    }
    if ((git.verb === 'cherry-pick' || git.verb === 'revert') && !control) {
        const operands = gitOperands(git.args, ['-m', '--mainline', '-X', '--strategy', '--strategy-option', '--cleanup', '--empty'])
        if (!operands.length || walked(operands)) return unmodelled('names commits by a range the guard does not list')
        const targets = operands.map(operand => {
            const range = /^(.+?)\.\.(.+)$/.exec(operand)
            const [from, to] = range ? [range[1]!, range[2]!] : [`${operand}^`, operand]
            return git.verb === 'revert' ? { revision: from, from: to } : { revision: to, from }
        })
        return { targets, unnamed: false }
    }
    if (git.verb === 'rebase' && !control) {
        const operands = gitOperands(git.args, ['--onto', '-s', '--strategy', '-X', '--strategy-option', '-C', '--whitespace', '--empty'])
        if (walked(operands)) return unmodelled('names commits by a range the guard does not list')
        const onto = git.args[git.args.indexOf('--onto') + 1]
        const base = git.args.includes('--onto') ? onto : operands[0] ?? (git.args.includes('--root') ? undefined : '@{upstream}')
        return head([...base === undefined ? [] : [base], ...operands.slice(1, 2)])
    }
    if (git.verb === 'stash') {
        const [verb, named = '0'] = gitOperands(git.args, ['-m', '--message', '--pathspec-from-file'])
        // Git reads a bare number as that stash entry.
        const stash = /^\d+$/.test(named) ? `stash@{${named}}` : named
        // Applying a stash applies what it changed against its base, and restores the untracked files it took, when it took any.
        // With no stash yet, the newest one is the one this call makes first, from files already on disk.
        // Each lists every path it writes, and `--index` also restores what the entry had staged, its second parent, into the index.
        if (['pop', 'apply'].includes(verb ?? '')) {
            const fresh = stashed && stash === 'stash@{0}' ? { optional: true as const } : {}
            const staged = git.args.includes('--index') ? [{ revision: `${stash}^2`, from: `${stash}^1`, lists: true as const, ...fresh }] : []
            return { targets: [{ revision: stash, from: `${stash}^1`, lists: true, ...fresh }, { revision: `${stash}^3`, from: ':empty', optional: true, lists: true }, ...staged], unnamed: false }
        }
        // Stashing returns the working tree to HEAD.
        if (verb === undefined || ['push', 'save'].includes(verb)) return { targets: [{ revision: 'HEAD', from: 'worktree' }], unnamed: false }
        if (['list', 'show', 'drop', 'clear', 'create', 'store'].includes(verb)) return undefined
        return unmodelled(`runs \`stash ${shownGuardWord(verb).slice(1, -1)}\`, which checks out content the guard does not model`)
    }
    if (git.verb === 'pull') {
        // What a pull merges arrives with its fetch; before it, a configured remote's branch is named by its
        // remote-tracking ref as last fetched, which is judged in a tree that holds no guard control.
        const operands = gitOperands(git.args, ['-s', '--strategy', '-X', '--strategy-option', '--depth', '-j', '--jobs', '-o', '--server-option', '--cleanup'])
        if (operands.length === 0) return { targets: [{ revision: '@{upstream}' }], unnamed: true }
        if (operands.length === 2 && /^[\w.-]+$/.test(operands[0]!) && operands[0] !== '.' && /^[\w./-]+$/.test(operands[1]!)) return { targets: [{ revision: `${operands[0]}/${operands[1]}` }], unnamed: true }
        return unmodelled('names a repository or refspec the guard cannot resolve before the fetch')
    }
    if (git.verb === 'bisect' && !['log', 'visualize', 'view', 'help', 'terms'].includes(subcommand ?? '')) return unmodelled('checks out commits the bisection chooses as it runs')
    if (git.verb === 'read-tree') return unmodelled('replaces the index with a tree that a later checkout writes')
    return undefined
}

/**
 * The revision `git worktree add` checks out into its new directory, compared with no commit so that every protected
 * path it holds is listed; undefined where it starts at HEAD, as `-b`, `-B` or `--detach` with no revision do. With
 * neither a revision nor those options, Git checks out the branch named as the new directory, creating it at HEAD when
 * there is none; a revision that names no branch is the one remote branch of its name.
 */
export function worktreeAddTarget(git: GitInvocation): GitTreeTarget | undefined {
    if (git.verb !== 'worktree' || gitOperands(git.args, [])[0] !== 'add') return undefined
    const args = git.args.slice(git.args.indexOf('add') + 1)
    const [path, revision] = gitOperands(args, ['-b', '-B', '--reason', ...args.filter(arg => /^-[a-zA-Z]+[bB]$/.test(arg))])
    const starting = args.some(arg => arg === '--detach' || /^-[a-zA-Z]*[bBd]/.test(arg) && !arg.startsWith('--'))
    if (revision !== undefined) return { revision, from: ':empty', ...starting ? {} : { fallback: 'remote' as const } }
    return starting || path === undefined ? undefined : { revision: posix.basename(path), from: ':empty', fallback: 'head', remote: 'config' }
}

/** Whether `word` spells the long option `option`, whole or by a prefix at least `shortest` long: Git takes any unambiguous one. */
const abbreviates = (word: string, option: string, shortest: number) => word.length >= shortest && option.startsWith(word)
/** Whether any of `args` spells the long option `option`, before an attached value, by a prefix at least `shortest` long. */
const longOption = (args: readonly string[], option: string, shortest: number) => args.some(arg => abbreviates(arg.split('=')[0]!, option, shortest))

/**
 * The local branches a Git command deletes or overwrites, losing their work unless another branch holds it: a forced
 * `git branch` deletion (`-D`, or `-d` with `-f`), the branch `-f` resets or a forced rename or copy (`-M`, `-C`, or
 * `-m`/`-c` with `-f`) lands on, the branch `checkout -B`, `switch -C` and `worktree add -B` force-create, and a branch
 * `git update-ref -d` deletes. A plain `-d`, `-m` or `-c` refuses such a branch itself, and a remote-tracking branch
 * (`-r`) is the remote's to keep.
 */
export function gitBranchLosses(git: GitInvocation): readonly string[] {
    if (git.verb === 'update-ref') {
        const ref = gitOperands(git.args, ['-m'])[0]
        return git.args.includes('-d') && ref?.startsWith('refs/heads/') ? [ref.slice('refs/heads/'.length)] : []
    }
    if (['checkout', 'switch'].includes(git.verb) || git.verb === 'worktree' && gitOperands(git.args, [])[0] === 'add') {
        const letter = git.verb === 'switch' ? 'C' : 'B'
        for (const [at, arg] of git.args.entries()) {
            if (arg === '--') break
            const next = git.args[at + 1] === undefined ? [] : [git.args[at + 1]!]
            if (git.verb === 'switch' && arg.startsWith('--') && abbreviates(arg.split('=')[0]!, '--force-create', 8)) return arg.includes('=') ? [arg.slice(arg.indexOf('=') + 1)] : next
            const position = /^-[a-zA-Z]+$/.test(arg) ? arg.indexOf(letter) : -1
            if (position > 0) return arg.length > position + 1 ? [arg.slice(position + 1)] : next
        }
        return []
    }
    if (git.verb !== 'branch') return []
    const flags = git.args.filter(arg => /^-[a-zA-Z]+$/.test(arg)).join('')
    if (flags.includes('r') || longOption(git.args, '--remotes', 5)) return []
    const force = flags.includes('f') || longOption(git.args, '--force', 6)
    const operands = gitOperands(git.args, ['-u', '--set-upstream-to', '--contains', '--no-contains', '--merged', '--no-merged', '--points-at', '--sort', '--format'])
    if (flags.includes('D') || (flags.includes('d') || longOption(git.args, '--delete', 3)) && force) return operands
    if (/[MC]/.test(flags) || (/[mc]/.test(flags) || longOption(git.args, '--move', 4) || longOption(git.args, '--copy', 5)) && force) return operands.slice(-1)
    return force ? operands.slice(0, 1) : []
}

/** The worktree a `git worktree remove` with `--force` removes, as an absolute path; undefined for any other command. */
export function gitForcedWorktreeRemoval(git: GitInvocation): string | undefined {
    if (git.verb !== 'worktree') return undefined
    const [subcommand, worktree] = gitOperands(git.args, [])
    return subcommand === 'remove' && worktree !== undefined && git.args.some(arg => abbreviates(arg, '--force', 3) || /^-[a-zA-Z]*f/.test(arg)) ? posix.resolve(git.cwd, worktree) : undefined
}

// Git's defaults, in days, for how long reflog entries and unreachable objects stay: gc.reflogExpire,
// gc.reflogExpireUnreachable and gc.pruneExpire.
const EXPIRY_DAYS = { reflog: 90, unreachable: 30, prune: 14 } as const
const EXPIRY_UNITS: Readonly<Record<string, number>> = { second: 1 / 86_400, minute: 1 / 1440, hour: 1 / 24, day: 1, week: 7, month: 30, year: 365 }
/** Whether an expiry Git reads as an approximate date keeps at least `days` days, as `never` and `90.days.ago` do. Any other spelling does not. */
function keepsDays(value: string | undefined, days: number): boolean {
    if (value !== undefined && /^(?:never|false)$/i.test(value)) return true
    const match = value === undefined ? null : /^(\d+)[. ](second|minute|hour|day|week|month|year)s?(?:[. ]ago)?$/i.exec(value)
    return match !== null && Number(match[1]) * EXPIRY_UNITS[match[2]!.toLowerCase()]! >= days
}

/**
 * Whether a Git command expires reflog entries or prunes unreachable objects sooner than Git's defaults: those keep a
 * dropped stash, a reset and a deleted branch recoverable. `keys` are the call's `-c` keys.
 */
function shortensRecovery(git: GitInvocation, keys: readonly string[]): boolean {
    if (keys.some(key => /^gc\..*expire/i.test(key))) return true
    // The value of an option spelled `--name=value` or `--name value`, by every spelling `matches` accepts.
    const valuesOf = (matches: (name: string) => boolean) => git.args.flatMap((arg, at) => !arg.startsWith('--') || !matches(arg.split('=')[0]!) ? []
        : [arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : git.args[at + 1]])
    const dryRun = git.args.some(arg => /^-[a-zA-Z]*n/.test(arg) && !arg.startsWith('--')) || longOption(git.args, '--dry-run', 3)
    if (git.verb === 'reflog' && git.args.find(arg => !arg.startsWith('-')) === 'expire' && !dryRun) {
        // `--expire` whole is its own option; a longer prefix of `--expire-unreachable` is that one, and a shorter one Git refuses as ambiguous.
        return valuesOf(name => name === '--expire').some(value => !keepsDays(value, EXPIRY_DAYS.reflog))
            || valuesOf(name => name !== '--expire' && abbreviates(name, '--expire-unreachable', 9)).some(value => !keepsDays(value, EXPIRY_DAYS.unreachable))
            || valuesOf(name => name.length > 2 && name.length < 8 && '--expire'.startsWith(name)).length > 0
    }
    if (git.verb === 'gc') return git.args.some(arg => arg.includes('=') && abbreviates(arg.split('=')[0]!, '--prune', 3) && !keepsDays(arg.slice(arg.indexOf('=') + 1), EXPIRY_DAYS.prune))
    // Without --expire, prune removes every unreachable loose object, however new.
    if (git.verb === 'prune' && !dryRun) {
        const expiries = valuesOf(name => abbreviates(name, '--expire', 5))
        return !expiries.length || expiries.some(value => !keepsDays(value, EXPIRY_DAYS.prune))
    }
    return false
}

// Options of `git repack` that take the next word as their value when given without `=`.
const REPACK_VALUED = ['--window', '--window-memory', '--depth', '--threads', '--max-pack-size', '--filter', '--keep-pack', '--geometric', '--expire-to',
    '--filter-to', '--cruft-expiration', '--unpack-unreachable', '--combine-cruft-below-size', '--max-cruft-size', '--name-hash-version']
/**
 * Whether `git repack` packs everything into one (-a) and deletes the packs it replaces (-d) without keeping their
 * unreachable objects: -A loosens them and --cruft packs them apart, both for gc to expire on Git's schedule unless an
 * expiry given here is sooner, and -k keeps them in the new pack.
 */
function repackDropsUnreachable(git: GitInvocation): boolean {
    if (git.verb !== 'repack') return false
    let all = false, loosen = false, cruft = false, keep = false, remove = false
    let unpackExpiry: string | undefined, cruftExpiry: string | undefined
    for (let at = 0; at < git.args.length; at++) {
        const arg = git.args[at]!
        if (arg === '--') break
        if (arg.startsWith('--')) {
            const name = arg.split('=')[0]!
            if (name === '--cruft') cruft = true
            else if (name === '--no-cruft') cruft = false
            else if (abbreviates(name, '--keep-unreachable', 8)) keep = true
            else if (abbreviates(name, '--no-keep-unreachable', 11)) keep = false
            else {
                const valued = REPACK_VALUED.find(option => abbreviates(name, option, 4))
                if (valued === undefined) continue
                const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : git.args[++at]
                if (valued === '--unpack-unreachable') unpackExpiry = value
                if (valued === '--cruft-expiration') cruftExpiry = value
            }
            continue
        }
        if (!/^-[^-]/.test(arg)) continue
        // Short flags bundle up to -g, whose value is the rest of the word or the next one.
        for (const [index, letter] of [...arg.slice(1)].entries()) {
            if (letter === 'g') { if (index === arg.length - 2) at++; break }
            if (letter === 'a') all = true
            else if (letter === 'A') { all = true; loosen = true }
            else if (letter === 'd') remove = true
            else if (letter === 'k') keep = true
        }
    }
    if (!remove) return false
    if (cruft) return cruftExpiry !== undefined && !keepsDays(cruftExpiry, EXPIRY_DAYS.prune)
    if (loosen) return unpackExpiry !== undefined && !keepsDays(unpackExpiry, EXPIRY_DAYS.prune)
    return all && !keep
}

/**
 * Where a Git command overwrites local changes nobody committed, as the pathspec Git lists them under, and whether it
 * overwrites staged ones too: a hard reset and a forced checkout or switch the whole tree, index included; a checkout or
 * restore of the whole tree its work tree, and its index too where it restores the index (`restore --staged`, or a
 * checkout from a revision rather than the index). Undefined for any other command.
 */
export function gitDiscards(git: GitInvocation): Readonly<{ path: string; staged: boolean }> | undefined {
    const short = (letter: string) => git.args.some(arg => /^-[a-zA-Z]+$/.test(arg) && arg.includes(letter))
    const long = (option: string, shortest: number) => longOption(git.args, option, shortest)
    if (git.verb === 'reset' && long('--hard', 3)) return { path: ':/', staged: true }
    // switch's `--force` is whole only, since `--force-create` shares every prefix of it.
    const forced = git.verb === 'checkout' ? long('--force', 3) : git.verb === 'switch' && (git.args.includes('--force') || long('--discard-changes', 4))
    if (['checkout', 'switch'].includes(git.verb) && (short('f') || forced) && !git.args.includes('--')) return { path: ':/', staged: true }
    if (git.verb !== 'restore' && git.verb !== 'checkout') return undefined
    const staged = git.verb === 'restore' && (short('S') || long('--staged', 4))
    if (staged && !short('W') && !long('--worktree', 3)) return undefined
    const operands = gitOperands(git.args, ['-s', '--source', '--conflict', '--pathspec-from-file', '-b', '-B', '--orphan'])
    const whole = operands.find(path => ['.', './', ':/', '*'].includes(path))
    if (whole === undefined) return undefined
    const end = git.args.indexOf('--')
    // `checkout <revision> -- .` and `checkout <revision> .` write the revision into the index as well as the work tree.
    const revision = git.verb === 'checkout' && (end >= 0 ? gitOperands(git.args.slice(0, end), ['-b', '-B', '--orphan', '--conflict', '--pathspec-from-file']).length > 0 : operands.length > 1)
    return { path: whole === ':/' ? ':/' : '.', staged: staged || revision }
}

const REMOVERS = new Set(['rm', 'unlink', 'rmdir', 'shred', 'trash', 'rimraf', 'del-cli'])
// Git's own commands an agent runs in development. Another verb is an alias or a `git-<name>` program.
const GIT_VERBS = new Set(['add', 'am', 'annotate', 'apply', 'archive', 'backfill', 'bisect', 'blame', 'branch', 'bundle', 'cat-file', 'check-attr', 'check-ignore',
    'check-mailmap', 'check-ref-format', 'checkout', 'checkout-index', 'cherry', 'cherry-pick', 'clean', 'clone', 'column', 'commit', 'commit-graph', 'commit-tree',
    'config', 'count-objects', 'describe', 'diff', 'diff-files', 'diff-index', 'diff-tree', 'fetch', 'filter-branch', 'filter-repo', 'fmt-merge-msg', 'for-each-ref',
    'format-patch', 'fsck', 'gc', 'grep', 'hash-object', 'help', 'init', 'interpret-trailers', 'lfs', 'log', 'ls-files', 'ls-remote', 'ls-tree', 'maintenance', 'merge',
    'merge-base', 'merge-file', 'merge-tree', 'mktag', 'mktree', 'mv', 'name-rev', 'notes', 'pack-refs', 'patch-id', 'prune', 'pull', 'push', 'range-diff', 'read-tree',
    'rebase', 'reflog', 'refs', 'remote', 'repack', 'replace', 'rerere', 'reset', 'restore', 'rev-list', 'rev-parse', 'revert', 'rm', 'send-pack', 'shortlog', 'show',
    'show-branch', 'show-ref', 'sparse-checkout', 'stash', 'status', 'stripspace', 'submodule', 'switch', 'symbolic-ref', 'tag', 'update-index', 'update-ref', 'var',
    'verify-commit', 'verify-tag', 'version', 'whatchanged', 'worktree', 'write-tree'])

interface TransferOperands { readonly sources: readonly string[]; readonly writes: readonly string[]; readonly uncertain: boolean }

/** Visible source and destination paths for copy/install/move/link without inferring filesystem state. */
function transferOperands(command: 'cp' | 'install' | 'mv' | 'ln', args: readonly string[]): TransferOperands {
    const operands: string[] = []
    let targetDirectory: string | undefined
    let noTargetDirectory = false
    let installDirectories = false
    let uncertain = false
    let options = true
    const plainShort = command === 'cp' ? 'acfHiLlnPpRrsvXx' : command === 'mv' ? 'fhinuv' : command === 'ln' ? 'bdFfhiLnPrsvw' : 'bCcpSsUv'
    const valueShort = command === 'install' ? new Set(['f', 'g', 'm', 'o', 'M', 'h', 'B', 'l', 'N']) : command === 'ln' ? new Set(['S', 't']) : new Set<string>()
    const plainLong = new Set(command === 'cp' ? ['archive', 'force', 'interactive', 'link', 'no-clobber', 'no-dereference', 'preserve', 'recursive', 'reflink', 'remove-destination', 'sparse', 'symbolic-link', 'update', 'verbose']
        : command === 'mv' ? ['force', 'interactive', 'no-clobber', 'no-target-directory', 'update', 'verbose']
            : command === 'ln' ? ['backup', 'directory', 'force', 'interactive', 'logical', 'no-dereference', 'physical', 'relative', 'symbolic', 'verbose']
                : ['backup', 'compare', 'directory', 'preserve-timestamps', 'strip', 'verbose'])
    const valueLong = new Set(command === 'install' ? ['group', 'mode', 'owner', 'suffix'] : ['suffix'])
    for (let index = 0; index < args.length; index++) {
        const arg = args[index]!
        if (options && arg === '--') { options = false; continue }
        if (options && (arg === '-t' || arg === '--target-directory')) {
            targetDirectory = args[++index]
            if (targetDirectory === undefined) uncertain = true
            continue
        }
        if (options && arg.startsWith('--target-directory=')) {
            targetDirectory = arg.slice('--target-directory='.length)
            if (!targetDirectory) uncertain = true
            continue
        }
        if (options && (arg === '-T' || arg === '--no-target-directory')) { noTargetDirectory = true; continue }
        if (options && command === 'install' && (arg === '-d' || arg === '--directory')) { installDirectories = true; continue }
        if (options && arg.startsWith('--')) {
            const [option, attached] = arg.slice(2).split(/=(.*)/s)
            if (valueLong.has(option!)) {
                if (attached === undefined && args[++index] === undefined) uncertain = true
            } else if (!plainLong.has(option!)) uncertain = true
            continue
        }
        if (options && arg.startsWith('-') && arg !== '-') {
            const letters = arg.slice(1)
            const valueAt = [...letters].findIndex(letter => valueShort.has(letter))
            if (valueAt >= 0) {
                const value = valueAt === letters.length - 1 ? args[++index] : undefined
                if (value === undefined) uncertain = true
                // `ln -sft dir source` names the target directory inside a cluster.
                else if (letters[valueAt] === 't') targetDirectory = value
            } else if ([...letters].some(letter => !plainShort.includes(letter))) uncertain = true
            continue
        }
        operands.push(arg)
    }
    if (installDirectories) return { sources: [], writes: operands, uncertain: uncertain || targetDirectory !== undefined || noTargetDirectory }
    if (targetDirectory !== undefined) return {
        sources: operands,
        writes: [targetDirectory, ...operands.map(source => posix.join(targetDirectory!, posix.basename(source)))],
        uncertain: uncertain || noTargetDirectory,
    }
    // `ln source` links into the working directory under the source's own name.
    if (command === 'ln' && operands.length === 1) return { sources: operands, writes: [posix.basename(operands[0]!)], uncertain: uncertain || noTargetDirectory }
    if (operands.length < 2) return { sources: [], writes: [], uncertain: true }
    const sources = operands.slice(0, -1)
    const destination = operands.at(-1)!
    return {
        sources,
        writes: [destination, ...(!noTargetDirectory ? sources.map(source => posix.join(destination, posix.basename(source))) : [])],
        uncertain,
    }
}

// Git verbs that write files from a revision or a patch into a work tree, where a symbolic link can arrive.
// Git verbs that can change which branch is checked out, which a later push or rewrite rests on.
const BRANCH_SWITCHERS = new Set(['checkout', 'switch', 'rebase', 'bisect', 'pull', 'symbolic-ref', 'update-ref', 'worktree'])
/** Whether a Git command can move HEAD or a branch; removing, pruning, locking or listing worktrees leaves every branch where it is. */
const movesBranches = (git: GitInvocation | undefined) => git !== undefined && ['branch', 'fetch', 'remote', ...BRANCH_SWITCHERS].includes(git.verb)
    && !(git.verb === 'worktree' && ['remove', 'prune', 'list', 'lock', 'unlock'].includes(gitOperands(git.args, [])[0] ?? ''))
/** Whether an invocation can put a repository, or a link to one, where a later command of the call then runs. */
const placesRepository = (invocation: ParsedInvocation) => ['mv', 'ln', 'cp', 'rsync', 'ditto', 'tar', 'unzip', 'gh'].includes(posix.basename(invocation.executable ?? ''))
    || ['clone', 'init', 'worktree', 'submodule'].includes(gitInvocation(invocation)?.verb ?? '')
/** Whether an invocation may change where a remote of the repository leads, which the guard read before the call. */
function changesRemotes(invocation: ParsedInvocation): boolean {
    const git = gitInvocation(invocation)
    if (git?.verb === 'config') return !classifyReadOnlyInvocation(invocation, { ripgrepConfigActive: false })
    const action = git?.verb === 'remote' ? git.args.find(arg => !arg.startsWith('-')) : undefined
    return action !== undefined && !['show', 'get-url'].includes(action)
}
const GIT_TREE_WRITERS = new Set(['checkout', 'switch', 'restore', 'reset', 'merge', 'pull', 'rebase', 'cherry-pick', 'revert', 'stash', 'am', 'apply',
    'clone', 'worktree', 'read-tree', 'checkout-index', 'submodule', 'mv', 'bisect', 'sparse-checkout'])

/**
 * Whether an invocation can create a symbolic link: `ln`, a copy that keeps or makes links, a sync or
 * an extraction that can carry one, or Git writing a revision's files. A link's text resolves where the
 * link lies, so one made or moved in a call can point anywhere once it is moved, and every later path
 * in that call is judged against the filesystem as it was before the call.
 */
function createsLink(invocation: ParsedInvocation, git: GitInvocation | undefined): boolean {
    if (invocation.executable === null) return false
    if (git) {
        if (!GIT_TREE_WRITERS.has(git.verb)) return false
        const operands = git.args.filter(arg => !arg.startsWith('-'))
        // Forms that write only the index or refs leave the work tree, and every link in it, as it was.
        if (['checkout', 'switch'].includes(git.verb) && git.args.some(arg => ['-b', '-B', '-c', '-C', '--create', '--force-create', '--orphan'].includes(arg)) && operands.length <= 1) return false
        if (git.verb === 'restore' && git.args.some(arg => arg === '--staged' || arg === '-S') && !git.args.some(arg => arg === '--worktree' || arg === '-W')) return false
        if (git.verb === 'reset' && !git.args.some(arg => /^--(?:hard|merge|keep)$/.test(arg))) return false
        if (git.verb === 'stash' && ['list', 'show'].includes(operands[0] ?? '')) return false
        if (git.verb === 'worktree' && operands[0] !== 'add') return false
        if (git.verb === 'submodule' && !['update', 'add'].includes(operands[0] ?? '')) return false
        if (git.verb === 'bisect' && ['log', 'visualize', 'view'].includes(operands[0] ?? '')) return false
        // Without --apply, these report on the patch and write nothing.
        if (git.verb === 'apply' && git.args.some(arg => /^--(?:check|stat|numstat|summary)$/.test(arg)) && !git.args.includes('--apply')) return false
        return true
    }
    const name = posix.basename(invocation.executable)
    if (['ln', 'link', 'rsync', 'unzip', 'cpio', 'pax', 'ditto', 'bsdtar', 'gtar', '7z', '7za', '7zz'].includes(name)) return true
    if (name === 'tar') return invocation.argv.some(arg => arg === '--extract' || arg === '--get' || /^-?[A-Za-z]*x/.test(arg) && !arg.startsWith('--'))
    // `cp -l` makes hard links, `-s` symbolic ones, and the rest keep the links they copy.
    if (name === 'cp') return invocation.argv.some(arg => /^--(?:link|symbolic-link|no-dereference|archive|recursive|preserve(?:=.*links.*)?)$/.test(arg)
        || /^-[A-Za-z]*[sPadRrl]/.test(arg))
    // BSD `install -l` makes a hard or symbolic link in place of the copy.
    if (name === 'install') return invocation.argv.some(arg => /^-[A-Za-z]*l/.test(arg) && !arg.startsWith('--'))
    // A clone or a downloaded archive brings whatever links the repository or artifact holds.
    if (name === 'gh') return materialisesRepository(invocation)
    return false
}

/** `gh repo clone`, `gh repo fork --clone`, `gh gist clone`, `gh release download` and `gh run download`. */
function materialisesRepository(invocation: ParsedInvocation): boolean {
    const words = invocation.argv.filter(arg => !arg.startsWith('-'))
    const [group, verb] = words
    return (group === 'repo' || group === 'gist') && verb === 'clone' || group === 'repo' && verb === 'fork' && invocation.argv.some(arg => /^--clone(?:=true)?$/.test(arg))
        || (group === 'release' || group === 'run') && verb === 'download'
}

/**
 * A writer whose member names the guard cannot see: an extraction, a sync of a directory, a recursive
 * copy or a download of an archive. Outside the roots a write path admits only a write that names each
 * file, so none of these writes there. A Git clone or new worktree writes a repository's committed
 * content, which is not such a writer.
 */
function writesUnseenMembers(invocation: ParsedInvocation, git: GitInvocation | undefined): boolean {
    if (invocation.executable === null) return false
    if (git) return ['submodule', 'bundle'].includes(git.verb)
    const name = posix.basename(invocation.executable)
    if (['rsync', 'unzip', 'cpio', 'pax', 'ditto', 'bsdtar', 'gtar', '7z', '7za', '7zz', 'scp'].includes(name)) return true
    if (name === 'tar') return createsLink(invocation, undefined)
    if (name === 'cp') return copiesRecursively(invocation.argv)
    if (name === 'gh') return materialisesRepository(invocation)
    if (name === 'wget') return invocation.argv.some(arg => /^--(?:recursive|mirror|page-requisites)$/.test(arg) || /^-[A-Za-z]*[rmp]/.test(arg))
    return false
}

/** The directory before a path's first globbed component, which holds every tree the glob can match; any other path as it is. */
export function globDirectory(path: string): string {
    const parts = path.split('/')
    const globbed = parts.findIndex(part => /[*?[]/.test(part))
    return globbed < 0 ? path : parts.slice(0, globbed).join('/') || (path.startsWith('/') ? '/' : '.')
}

/** The components of a path from its first globbed one on; none for a path that holds no glob. */
export function globComponents(path: string): readonly string[] {
    const parts = path.split('/')
    const globbed = parts.findIndex(part => /[*?[]/.test(part))
    return globbed < 0 ? [] : parts.slice(globbed).filter(part => part !== '' && part !== '.')
}

/** A word the guard leaves unexpanded that is only a glob in its last component, holding no expansion. */
const plainGlob = (word: { readonly value: string; readonly dynamic?: true }) => word.dynamic === true && /[*?[]/.test(posix.basename(word.value))
    && !/[*?[]/.test(posix.dirname(word.value)) && !/[$`]/.test(word.value)

/**
 * What the command an invocation runs reads, whatever wrapper or assignment comes before it, with each plain glob taken as
 * the pattern it spells; undefined where another expansion leaves the reads unknown or the command is no exact read.
 */
export function spelledAccess(invocation: ParsedInvocation, environment: { readonly ripgrepConfigActive: boolean }): ReadOnlyAccess | undefined {
    const words = invocation.words.filter(word => word.role !== 'environment-assignment-value' && word.role !== 'wrapper-option-value')
    if (words.some(word => word.dynamic && !(word.role === 'argument' && plainGlob(word)))) return undefined
    const { dynamic: _, ...literal } = invocation
    return classifyReadOnlyInvocation({ ...literal, wrapped: false, words: words.map(({ dynamic: __, ...word }) => word) }, environment)
}

/**
 * Whether a shell glob can expand to the path `below`, to a directory above it or to one below it, both given from the
 * directory before the first globbed component. A component quoted as a literal matches itself, a `*` matches no leading
 * dot, and a form not read here counts as a match.
 */
export function globReaches(components: readonly string[], below: readonly string[]): boolean {
    if (components.some(component => component === '..' || component.includes('**') || /[()|^#~]/.test(component))) return true
    return components.slice(0, below.length).every((component, at) => {
        const [pattern, name] = [fold(component), fold(below[at]!)]
        return pattern === name || (pattern.startsWith('.') || !name.startsWith('.')) && globPattern(pattern).test(name)
    })
}

/** Whether a file glob of `rg -g` or `grep --include` may match `path`, given from the search's directory; any form not read here may. */
export function fileGlobMayMatch(glob: string, path: string): boolean {
    if (/[[\]\\]|\.\./.test(glob) || !/^[^{}]*(?:\{[^{}]*\}[^{}]*)*$/.test(glob)) return true
    const source = fold(glob).replace(/^\/|\/$/g, '').split(/(\{[^}]*\})/).map((part, at) => at % 2
        ? `(?:${part.slice(1, -1).split(',').map(globSource).join('|')})` : globSource(part)).join('')
    return new RegExp(`(?:^|/)${source}$`).test(fold(glob.includes('/') ? path : posix.basename(path)))
}

/**
 * Whether a search with these globs never reads the last of `paths`, each directory on the way to it below the searched one
 * and then the path itself, given from the search's directory: it is a file no including glob matches, or an exclusion
 * plain enough to read covers one of them and no including glob may undo it. A path not known to be a `file` may be a
 * directory too, so it must be left out as either.
 */
function searchGlobsSkip({ including, excluding }: SearchGlobs, paths: readonly string[], file: boolean): boolean {
    const last = paths.length - 1
    const undone = including.some(glob => paths.some(path => fileGlobMayMatch(glob, path)))
    const excluded = (kind: 'files' | 'directories') => !undone && excluding.some(({ glob, of }) => /^[\w.*@+-]+$/.test(glob)
        && paths.some((path, at) => globExpression(glob).test(posix.basename(path)) && (of === 'both' || of === (at === last ? kind : 'directories'))))
    const unmatched = including.length > 0 && !including.some(glob => fileGlobMayMatch(glob, paths[last]!))
    return (unmatched || excluded('files')) && (file || excluded('directories'))
}

/** `cp -R`, `-r` or `-a`: a copy of each source directory's whole tree. */
const copiesRecursively = (argv: readonly string[]) => argv.some(arg => /^--(?:archive|recursive)$/.test(arg) || /^-[A-Za-z]*[aRr]/.test(arg))

interface VisibleWrites {
    readonly paths: readonly string[]
    readonly reads?: readonly string[]
    /** Link targets, which must not reach anything protected under a new name. */
    readonly links?: readonly string[]
    /** Each destination is emptied, replaced by a link or made unreadable, so it is checked as a removal too. */
    readonly removes: boolean
    readonly uncertain: boolean
}

/** Git abbreviates long options and bundles short ones, so output recognition must consume every known option value. */
function gitArchiveWrites(args: readonly string[]): VisibleWrites | undefined {
    const longOptions = [
        { name: 'format', valued: true },
        { name: 'prefix', valued: true },
        { name: 'add-file', valued: true },
        { name: 'add-virtual-file', valued: true },
        { name: 'output', valued: true },
        { name: 'worktree-attributes', valued: false },
        { name: 'verbose', valued: false },
        { name: 'mtime', valued: true },
        { name: 'list', valued: false },
        { name: 'remote', valued: true },
        { name: 'exec', valued: true },
    ] as const
    const paths: string[] = []
    let output = false
    let uncertain = false
    for (let index = 0; index < args.length; index++) {
        const arg = args[index]!
        if (arg === '--') break
        if (arg.startsWith('--')) {
            const [spelling, attached] = arg.slice(2).split(/=(.*)/s)
            if (spelling!.startsWith('no-')) {
                const name = spelling!.slice(3)
                const matches = longOptions.filter(option => option.name !== 'mtime' && option.name.startsWith(name))
                if (matches.length !== 1 || attached !== undefined) uncertain = true
                continue
            }
            const matches = longOptions.filter(option => option.name.startsWith(spelling!))
            if (matches.length !== 1) { uncertain = true; continue }
            const option = matches[0]!
            if (!option.valued) {
                if (attached !== undefined) uncertain = true
                continue
            }
            const value = attached ?? args[++index]
            if (!value) uncertain = true
            else if (option.name === 'output') { output = true; paths.push(value) }
            continue
        }
        if (/^-[0-9]+$/.test(arg)) continue
        if (arg.startsWith('-') && arg !== '-') {
            const options = arg.slice(1)
            for (let offset = 0; offset < options.length; offset++) {
                const option = options[offset]!
                if (option === 'v' || option === 'l') continue
                if (option === 'o') {
                    output = true
                    const value = options.slice(offset + 1) || args[++index]
                    if (value) paths.push(value)
                    else uncertain = true
                    break
                }
                uncertain = true
                break
            }
        }
    }
    return output || uncertain ? { paths, removes: true, uncertain } : undefined
}

/**
 * What tar writes: an extraction writes every member below its destination, the working directory or
 * `-C`; a creation or update writes the archive `-f` names; a listing writes nothing. Options bundle as
 * `-czf` or, in the first word, without a dash (`xzf`); `f` and `C` take the next word.
 */
function tarWrites(args: readonly string[]): VisibleWrites & { readonly mode: string | undefined; readonly sources: readonly string[] } {
    let mode: string | undefined
    let destination = '.'
    let archive: string | undefined
    let uncertain = false
    let options = true
    // A creation reads each source from the directory the -C before it names, so `tar -C ~ -cf x .codex` reads ~/.codex.
    const sources: string[] = []
    const source = (arg: string) => sources.push(destination === '.' || posix.isAbsolute(arg) ? arg : posix.join(destination, arg))
    // tar changes directory step by step, so a relative -C is taken from the one before it: `-C / -C home` is /home.
    const changeDirectory = (value: string) => posix.isAbsolute(value) || value.startsWith('~') ? value : posix.join(destination, value)
    const modes: Readonly<Record<string, string>> = { '--extract': 'x', '--get': 'x', '--create': 'c', '--list': 't', '--append': 'r', '--update': 'u' }
    for (let index = 0; index < args.length; index++) {
        const arg = args[index]!
        if (options && arg === '--') { options = false; continue }
        const cluster = options && (/^-[a-zA-Z]+$/.test(arg) || index === 0 && /^[a-zA-Z]+$/.test(arg)) ? arg.replace(/^-/, '') : undefined
        if (cluster !== undefined) {
            for (const letter of cluster) {
                if ('xctru'.includes(letter)) { if (mode && mode !== letter) uncertain = true; mode = letter }
                else if (letter === 'f') { archive = args[++index]; if (archive === undefined) uncertain = true }
                else if (letter === 'C') { const value = args[++index]; if (value === undefined) uncertain = true; else destination = changeDirectory(value) }
                // Compression, verbosity and keeping permissions change nothing about where tar writes.
                else if (!'zjJvpkm'.includes(letter)) uncertain = true
            }
            continue
        }
        if (!options || !arg.startsWith('--')) { source(arg); continue }
        const [option, value] = arg.split(/=(.*)/s)
        if (modes[option!] !== undefined && value === undefined) { if (mode && mode !== modes[option!]) uncertain = true; mode = modes[option!] }
        else if (option === '--file' || option === '--directory') {
            const given = value ?? args[++index]
            if (!given) uncertain = true
            else if (option === '--file') archive = given
            else destination = changeDirectory(given)
        } else if (!['--gzip', '--bzip2', '--xz', '--verbose', '--keep-old-files', '--preserve-permissions'].includes(arg)) uncertain = true
    }
    const writesArchive = mode === 'c' || mode === 'r' || mode === 'u'
    // An archive written to standard output names no file.
    const written = writesArchive ? (archive === undefined || archive === '-' ? [] : [archive]) : mode === 'x' ? [destination] : []
    return { mode, paths: written, reads: mode === 'x' || mode === 't' ? (archive === undefined || archive === '-' ? [] : [archive]) : [], removes: false,
        sources: writesArchive ? sources : [], uncertain: uncertain || mode === undefined || mode === 'x' && archive === undefined }
}

/**
 * What an extraction writes, so its archive can be listed first: the archive, its format and the
 * destination; or `unmodelled` for one whose members the guard cannot list (an archive on standard
 * input, `ditto -x`, `7z`, `cpio -i`, `pax -r`). Undefined for anything that extracts nothing.
 */
export function guardExtraction(invocation: ParsedInvocation): Readonly<{ archive: string; format: 'tar' | 'zip'; destination: string }> | 'unmodelled' | undefined {
    if (invocation.executable === null) return undefined
    const name = posix.basename(invocation.executable)
    const argv = invocation.argv
    if (['tar', 'gtar', 'bsdtar'].includes(name)) {
        const tar = tarWrites(argv)
        if (tar.mode !== 'x') return undefined
        const archive = tar.reads?.[0]
        return archive === undefined ? 'unmodelled' : { archive, format: 'tar', destination: tar.paths[0] ?? '.' }
    }
    if (name === 'unzip') {
        const zip = unzipWrites(argv)
        const archive = zip?.reads?.[0]
        return zip === undefined ? undefined : archive === undefined ? 'unmodelled' : { archive, format: 'zip', destination: zip.paths[0] ?? '.' }
    }
    if (name === 'ditto') return argv.some(arg => /^-[A-Za-z]*x/.test(arg) && !arg.startsWith('--')) ? 'unmodelled' : undefined
    if (['7z', '7za', '7zz'].includes(name)) return ['x', 'e'].includes(argv.find(arg => !arg.startsWith('-')) ?? '') ? 'unmodelled' : undefined
    if (name === 'cpio') return argv.some(arg => arg === '--extract' || /^-[A-Za-z]*i/.test(arg) && !arg.startsWith('--')) ? 'unmodelled' : undefined
    if (name === 'pax') return argv.some(arg => /^-[A-Za-z]*r/.test(arg) && !arg.startsWith('--')) ? 'unmodelled' : undefined
    return undefined
}

/** unzip writes every member below its destination, the working directory or `-d`; listing, testing and printing write nothing. */
function unzipWrites(args: readonly string[]): VisibleWrites | undefined {
    let destination = '.'
    let archive: string | undefined
    let uncertain = false
    for (let index = 0; index < args.length; index++) {
        const arg = args[index]!
        // What follows -x names members to leave out, not paths.
        if (arg === '-x') break
        if (arg === '-d' || arg === '-P') {
            const value = args[++index]
            if (value === undefined) uncertain = true
            else if (arg === '-d') destination = value
        } else if (/^-d./.test(arg)) destination = arg.slice(2)
        else if (/^-[a-zA-Z]+$/.test(arg)) {
            if (/[lptvcZz]/.test(arg)) return undefined
        } else if (arg.startsWith('-')) uncertain = true
        // Words after the archive name its members.
        else archive ??= arg
    }
    return { paths: [destination], reads: archive === undefined ? [] : [archive], removes: false, uncertain: uncertain || archive === undefined }
}

const AGENT_HOME_NAMES: Readonly<Record<AgentHomeTool, string>> = Object.freeze({
    claude: 'Claude Code\'s own directory', codex: 'Codex\'s own directory',
    'opencode-data': 'OpenCode\'s data directory', 'opencode-config': 'OpenCode\'s configuration directory',
})

const CHMOD_CLAUSE = '[ugoa]*(?:[-+=][rwxXstugo]*)+'
const CHMOD_MODE = new RegExp(`^(?:[0-7]{1,4}|${CHMOD_CLAUSE}(?:,${CHMOD_CLAUSE})*)$`)

function keepsOwnerRead(mode: string): boolean {
    if (/^[0-7]+$/.test(mode)) return (Number(mode.padStart(4, '0')[1]) & 4) !== 0
    return mode.split(',').every((clause) => {
        const match = /^([ugoa]*)((?:[-+=][rwxXst]*)+)$/.exec(clause)
        if (!match) return false
        if (match[1] !== '' && !/[ua]/.test(match[1])) return true
        return [...match[2]!.matchAll(/([-+=])([rwxXst]*)/g)].every(([, operator, permissions]) =>
            operator === '+' || operator === '-' && !permissions!.includes('r') || operator === '=' && permissions!.includes('r'))
    })
}

// Whether a mode sets an execute, set-id or sticky bit, or copies one from another class; a mode the
// guard cannot read counts as setting one.
function executableMode(mode: string | undefined): boolean {
    if (mode === undefined || !CHMOD_MODE.test(mode)) return true
    if (/^[0-7]+$/.test(mode)) return (Number.parseInt(mode, 8) & 0o7111) !== 0
    return mode.split(',').some(clause => /[+=][rwxXstugo]*[xXstugo]/.test(clause))
}

/** Whether a writer leaves a file it names executable: `chmod` with such a mode, or `install`, whose default mode is 0755. */
function setsExecutableBit(invocation: ParsedInvocation): boolean {
    const name = posix.basename(invocation.executable ?? '')
    const args = invocation.argv
    if (name === 'chmod') {
        if (args.some(arg => arg.startsWith('--reference'))) return true
        return executableMode(args.find(arg => !/^-[fhvRHLPECNiI]+$/.test(arg) && arg !== '--'))
    }
    if (name !== 'install' || args.some(arg => arg === '-d' || arg === '--directory' || /^-[A-Za-z]*d/.test(arg) && !arg.startsWith('--'))) return false
    const at = args.findIndex(arg => arg === '-m' || arg === '--mode')
    const attached = args.find(arg => /^-m./.test(arg) || arg.startsWith('--mode='))
    return executableMode(at >= 0 ? args[at + 1] : attached?.replace(/^-m|^--mode=/, ''))
}

const GIT_CONFIG_READ_ACTIONS = new Set(['--get', '--get-all', '--get-regexp', '--get-urlmatch', '--get-color', '--get-colorbool', '--list', '-l'])
const GIT_CONFIG_READ_OPTIONS = new Set(['--global', '--system', '--local', '--worktree', '--includes', '--no-includes', '--show-origin',
    '--show-scope', '--name-only', '-z', '--null', '--bool', '--int', '--bool-or-int', '--path', '--expiry-date', '--fixed-value', '--all'])
const GIT_CONFIG_VALUE_OPTIONS = new Set(['-f', '--file', '--blob', '--type', '--default'])

/** Whether a `git config` invocation is a proven read; every other form may write configuration. */
function gitConfigReads(args: readonly string[]): boolean {
    const subcommand = args[0] === 'get' || args[0] === 'list'
    let action = subcommand
    const positionals: string[] = []
    for (let index = subcommand ? 1 : 0; index < args.length; index++) {
        const arg = args[index]!
        if (!arg.startsWith('-')) { positionals.push(arg); continue }
        const name = arg.split('=')[0]!
        if (GIT_CONFIG_READ_ACTIONS.has(name)) action = true
        else if (GIT_CONFIG_VALUE_OPTIONS.has(name)) { if (!arg.includes('=')) index++ }
        else if (!GIT_CONFIG_READ_OPTIONS.has(name)) return false
    }
    // A lone `section.key` reads it; a lone word such as `edit` is a subcommand that writes.
    return action || positionals.length === 1 && positionals[0]!.includes('.')
}

/** Destinations exposed directly by bounded filesystem writer grammars. */
function visibleWrites(invocation: ParsedInvocation): VisibleWrites | undefined {
    if (invocation.executable === null) return undefined
    const name = posix.basename(invocation.executable)
    if (name === 'cp' || name === 'install' || name === 'mv') {
        const transfer = transferOperands(name, invocation.argv)
        // `cp -s` and `cp -l` make each destination a symbolic or hard link to its source, as `ln` does, and so does BSD `install -l`.
        const linking = name === 'cp' && invocation.argv.some(arg => ['--symbolic-link', '--link'].includes(arg) || /^-[A-Za-z]*[sl]/.test(arg))
            || name === 'install' && invocation.argv.some(arg => /^-[A-Za-z]*l/.test(arg) && !arg.startsWith('--'))
        // A recursive copy's sources are trees, which sourceTrees reads.
        return { paths: transfer.writes, reads: name === 'mv' || name === 'cp' && copiesRecursively(invocation.argv) ? [] : transfer.sources, removes: linking, uncertain: transfer.uncertain,
            ...linking ? { links: transfer.sources } : {} }
    }
    // `link <file> <name>` makes a hard link, as `ln` without options does.
    if (name === 'link') {
        const operands = invocation.argv.filter(arg => arg !== '--')
        return { paths: operands.slice(1, 2), links: operands.slice(0, 1), removes: true, uncertain: operands.length !== 2 || invocation.argv.some(arg => arg.startsWith('-') && arg !== '--') }
    }
    if (name === 'ln') {
        const transfer = transferOperands('ln', invocation.argv)
        return { paths: transfer.writes, links: transfer.sources, removes: true, uncertain: transfer.uncertain }
    }
    if (name === 'dd') {
        const paths = invocation.argv.filter(arg => arg.startsWith('of=')).map(arg => arg.slice(3)).filter(Boolean)
        const reads = invocation.argv.filter(arg => arg.startsWith('if=')).map(arg => arg.slice(3)).filter(Boolean)
        const operands = new Set(['if', 'of', 'bs', 'ibs', 'obs', 'cbs', 'count', 'skip', 'seek', 'iseek', 'oseek', 'files', 'fillchar', 'speed', 'status', 'conv', 'iflag', 'oflag'])
        const conversions = new Set(['ascii', 'ebcdic', 'ibm', 'block', 'unblock', 'lcase', 'ucase', 'swab', 'noerror', 'notrunc', 'sync',
            'osync', 'sparse', 'fsync', 'fdatasync', 'excl', 'nocreat', 'oldascii', 'oldebcdic', 'oldibm', 'pareven', 'parnone', 'parodd', 'parset'])
        const flags = new Set(['append', 'binary', 'cio', 'direct', 'directory', 'dsync', 'noatime', 'nocache', 'noctty', 'nofollow',
            'nolinks', 'nonblock', 'sync', 'text', 'fullblock', 'count_bytes', 'skip_bytes', 'seek_bytes', 'fsync'])
        let removes = true
        let uncertain = false
        for (const arg of invocation.argv) {
            const [operand, value] = arg.split(/=(.*)/s)
            if (!operands.has(operand!) || !value) { uncertain = true; continue }
            if (operand === 'conv') {
                const values = value.split(',')
                if (values.some(value => !conversions.has(value))) uncertain = true
                // GNU and BSD accumulate conversions across operands; later conv= cannot undo notrunc.
                if (values.includes('notrunc')) removes = false
            } else if (operand === 'iflag' || operand === 'oflag') {
                if (value.split(',').some(value => !flags.has(value))) uncertain = true
            }
        }
        return { paths, reads, removes, uncertain }
    }
    if (name === 'tar') return tarWrites(invocation.argv)
    if (name === 'unzip') return unzipWrites(invocation.argv)
    const scan = (plain: Set<string>, valued: Set<string>) => {
        const operands: string[] = []
        const optionArguments: string[] = []
        let optionsAfterOperand = false
        let uncertain = false
        let options = true
        for (let index = 0; index < invocation.argv.length; index++) {
            const arg = invocation.argv[index]!
            if (options && arg === '--') { options = false; continue }
            if (options && arg.startsWith('-') && arg !== '-') {
                optionArguments.push(arg)
                if (operands.length) optionsAfterOperand = true
                const option = arg.split('=')[0]!
                if (valued.has(option)) {
                    if (!arg.includes('=') && invocation.argv[++index] === undefined) uncertain = true
                } else if (option.startsWith('--') ? !plain.has(option) : [...option.slice(1)].some(letter => !plain.has(`-${letter}`))) uncertain = true
                continue
            }
            operands.push(arg)
        }
        return { operands, optionArguments, optionsAfterOperand, uncertain }
    }
    if (name === 'tee') {
        const result = scan(new Set(['-a', '-i', '-p', '--append', '--ignore-interrupts', '--output-error']), new Set())
        // BSD stops option parsing at the first filename; GNU may permute later options.
        const append = !result.optionsAfterOperand && result.optionArguments.some(arg => arg === '--append' || /^-[aip]*a[aip]*$/.test(arg))
        return { paths: result.operands, removes: !append, uncertain: result.uncertain || result.optionsAfterOperand
            || result.optionArguments.some(arg => arg.includes('=') && !/^--output-error=(?:warn|warn-nopipe|exit|exit-nopipe)$/.test(arg)) }
    }
    if (name === 'touch') {
        const result = scan(new Set(['-a', '-c', '-h', '-m', '--no-create']), new Set(['-A', '-d', '-r', '-t', '--date', '--reference', '--time']))
        return { paths: result.operands, removes: false, uncertain: result.uncertain }
    }
    if (name === 'mkdir') {
        const result = scan(new Set(['-p', '-v', '--parents', '--verbose']), new Set(['-m', '--mode']))
        return { paths: result.operands, removes: false, uncertain: result.uncertain }
    }
    if (name === 'truncate') {
        const result = scan(new Set(['-c', '--no-create']), new Set(['-r', '-s', '--reference', '--size']))
        return { paths: result.operands, removes: true, uncertain: result.uncertain }
    }
    if (name === 'chmod') {
        const result = scan(new Set(['-f', '-h', '-v', '-R', '-H', '-L', '-P', '-E', '-C', '-N', '-i', '-I']), new Set(['--reference']))
        const reference = result.optionArguments.some(arg => arg.startsWith('--reference'))
        const mode = !reference && result.operands.length > 1 && CHMOD_MODE.test(result.operands[0]!) ? result.operands[0] : undefined
        // A mode taken from another file, or one that drops the owner's read, can leave a file unloadable.
        return { paths: result.operands.slice(mode === undefined ? 0 : 1), removes: mode === undefined || !keepsOwnerRead(mode),
            uncertain: result.uncertain || result.operands.length === 0 }
    }
    return undefined
}

/** Paths an invocation deletes or renames away; undefined when it does neither. */
function removedOperands(invocation: ParsedInvocation, git: GitInvocation | undefined): { readonly cwd: string; readonly paths: readonly string[] } | undefined {
    if (invocation.executable === null) return undefined
    const name = posix.basename(invocation.executable)
    const positionals = (args: readonly string[]) => {
        const end = args.indexOf('--')
        return [...(end < 0 ? args : args.slice(0, end)).filter((arg) => !arg.startsWith('-')), ...(end < 0 ? [] : args.slice(end + 1))]
    }
    if (REMOVERS.has(name)) return { cwd: invocation.cwd, paths: positionals(invocation.argv) }
    if (name === 'mv') return { cwd: invocation.cwd, paths: transferOperands('mv', invocation.argv).sources }
    if (name === 'find' && invocation.argv.includes('-delete')) {
        const roots = []
        for (const arg of invocation.argv) { if (arg.startsWith('-') || arg === '!' || arg === '(') break; roots.push(arg) }
        // Told to, find follows a link it is given, so each root names what a link leads to.
        return { cwd: invocation.cwd, paths: roots.length ? roots.map(root => root.endsWith('/') ? root : `${root}/`) : ['.'] }
    }
    if (git?.verb === 'rm') return { cwd: git.cwd, paths: positionals(git.args) }
    if (git?.verb === 'mv') return { cwd: git.cwd, paths: positionals(git.args).slice(0, -1) }
    return undefined
}

/**
 * The repository's current branch and where a bare `git push` goes, as full ref names, or null when Git
 * could not say; `push.default`, whether a remote has configured push refspecs, and whether `git pull`
 * rebases the current branch.
 */
interface BranchFacts { readonly head: string | null; readonly push: string | null; readonly pushDefault: string | null; readonly pushRefspecs: boolean; readonly pullRebase: boolean
    /** Where a push to `origin` goes; undefined where the evidence does not say. */
    readonly originAddresses: readonly string[] | undefined }

/** The branches protected where a command acts; `unplaced` when that is every declared one, since the guard cannot tell where it acts. */
interface ProtectedList { readonly branches: readonly string[]; readonly unplaced: boolean }
const UNPLACED = 'It is protected in at least one repository of this cockpit, and the guard could not tell which repository this command reaches. '
    + 'Where it is not protected, run the command on its own from that repository\'s checkout, pushing as `git push origin <branch>:<branch>`.'
const protectedReason = (reason: string, list: ProtectedList) => list.unplaced ? `${reason} ${UNPLACED}` : reason

/**
 * The path a remote address names its repository by, which its HTTPS, SSH and SSH host alias spellings share, so the host is
 * left out; the last two segments of an address `repositoryIdentity` does not read, such as one with a port.
 */
const remotePath = (address: string) => {
    const known = repositoryIdentity(address)
    return fold(known.kind === 'known' ? `${known.identity.owner}/${known.identity.repository}` : address.replace(/\/+$/, '').replace(/\.git$/i, '').split(/[/:]/).filter(Boolean).slice(-2).join('/'))
}

// Every long option `git push -h` lists, each also spelled with `no-`. Git takes an unambiguous abbreviation as its
// option; an ambiguous one is judged as every option it may abbreviate, since Git versions differ on which they list.
const PUSH_LONG = ['verbose', 'quiet', 'repo', 'all', 'branches', 'mirror', 'delete', 'tags', 'dry-run', 'porcelain', 'force', 'force-with-lease', 'force-if-includes',
    'recurse-submodules', 'thin', 'receive-pack', 'exec', 'set-upstream', 'progress', 'prune', 'verify', 'follow-tags', 'signed', 'atomic', 'push-option', 'ipv4', 'ipv6']
    .flatMap(name => [name, `no-${name}`])
const pushLongOptions = (spelled: string) => PUSH_LONG.includes(spelled) ? [spelled] : PUSH_LONG.filter(name => name.startsWith(spelled))

const remoteDeletion: GuardDecision = Object.freeze({ decision: 'deny', rule: 'remote-branch-delete', reason: 'Refusing to delete a remote branch, which may hold work nothing else does. '
    + 'Alone in a call, `git push --force-with-lease=<branch>:<commit> origin :<branch>` deletes one unprotected branch whose changes origin\'s default branch holds; `git push origin --delete <branch>` alone is answered with that command filled in.' })

/**
 * The one branch of origin a push does nothing but delete, and the commit its lease states, which only the exact spelling
 * `git push --force-with-lease=<branch>:<commit> origin :<branch>` gives; undefined for any other push.
 */
export function gitRemoteBranchDeletion(git: GitInvocation): Readonly<{ branch: string; expected?: string }> | undefined {
    if (git.verb !== 'push' || git.uncertain) return undefined
    const options = git.args.filter(arg => arg.startsWith('-'))
    const [remote, ref, ...rest] = git.args.filter(arg => !arg.startsWith('-'))
    const spelled = options.some(arg => arg === '-d' || arg === '--delete') ? ref : ref?.startsWith(':') ? ref.slice(1) : undefined
    const branch = spelled?.replace(/^refs\/heads\//, '')
    if (remote !== 'origin' || branch === undefined || !PLAIN_BRANCH.test(branch) || rest.length || !options.every(arg => /^(?:-[dqv]|--delete|--quiet|--verbose|--force-with-lease(?:=.*)?)$/.test(arg))) return undefined
    const expected = git.args.length === 3 && ref === `:${branch}` && git.args[0]!.startsWith(`--force-with-lease=${branch}:`) ? git.args[0]!.slice(`--force-with-lease=${branch}:`.length) : undefined
    return { branch, ...expected === undefined ? {} : { expected } }
}

// A push whose destination the repository decides, which may be a protected branch.
const uncertainPush: GuardDecision = Object.freeze({ decision: 'deny', rule: 'protected-push', reason: 'Refusing a push whose remote branch the guard could not tell, which may be protected. Name it: `git push origin <branch>:<branch>`.' })

// A branch by its plain name: no ref by a longer spelling, no pattern and nothing a shell or Git expands.
const PLAIN_BRANCH = /^(?!(?:refs|heads|tags|remotes)\/|HEAD$)\w[\w.+-]*(?:\/\w[\w.+-]*)*$/
// Beside the two a leased push needs, only what it prints and which upstream it records.
const LEASED_PUSH_OPTIONS: ReadonlySet<string> = new Set(['--force-with-lease', '--force-if-includes', '-u', '--set-upstream', '-q', '--quiet', '-v', '--verbose'])

/**
 * Whether push arguments are the one forced push an agent may make, `--force-with-lease --force-if-includes <remote>
 * <branch>:<branch>`. The lease makes Git reject it when the remote moved since the last fetch, and `--force-if-includes`
 * when what was fetched was never on the local branch. A refspec without a colon goes where the configuration sends it.
 */
function leasesOwnBranch(args: readonly string[]): boolean {
    const options = args.filter(arg => arg.startsWith('-'))
    const [remote, refspec, ...rest] = args.filter(arg => !arg.startsWith('-'))
    const [source, destination, ...more] = refspec?.split(':') ?? []
    return options.every(arg => LEASED_PUSH_OPTIONS.has(arg)) && options.includes('--force-with-lease') && options.includes('--force-if-includes')
        && remote !== undefined && /^[A-Za-z0-9][\w.-]*$/.test(remote) && !rest.length && !more.length && source === destination && PLAIN_BRANCH.test(source ?? '')
}

/**
 * Every rule a push breaks, most specific first: a force push is refused unless it leases the branch it replaces by name,
 * a remote branch deletion unless the caller finds the branch's work held, a protected branch is never a
 * destination, and a destination the command leaves implicit is resolved from the repository instead of being guessed.
 * All are listed, since a rule a person allows must not hide another the same push breaks. `configured` says the command
 * sets Git configuration of its own, which can send a push elsewhere. `protectedFor` gives the branches protected where the
 * push goes, from the remote it names or the one `@{push}` tracks.
 */
function pushDecisions(args: readonly string[], protectedFor: (remote: string | undefined) => ProtectedList, facts: BranchFacts | undefined, configured = false): readonly GuardDecision[] {
    const found: GuardDecision[] = []
    const positionals: string[] = []
    let options = true
    let uncertain = false
    let allBranches = false
    let forced = false
    let leased = false
    let deletes = false
    let repository: string | undefined
    let deleting = false
    for (let i = 0; i < args.length; i++) {
        const value = args[i]!
        if (options && value === '--') { options = false; continue }
        if (options && value.startsWith('--')) {
            const equals = value.indexOf('=')
            const names = pushLongOptions(value.slice(2, equals < 0 ? undefined : equals))
            // A value the option takes in the next word is not a remote or refspec.
            const attached = equals >= 0 ? value.slice(equals + 1)
                : names.some(name => ['repo', 'push-option', 'recurse-submodules', 'receive-pack', 'exec'].includes(name)) ? args[++i] : undefined
            for (const name of names) {
                if (name === 'force') forced = true
                else if (name === 'force-with-lease' || name === 'force-if-includes') leased = true
                else if (name === 'delete' || name === 'prune' || name === 'mirror') { deleting = true; if (name === 'delete') deletes = true; if (name === 'mirror') allBranches = true }
                else if (name === 'all' || name === 'branches') allBranches = true
                else if (name === 'no-verify') found.push(deny('Refusing `--no-verify`: it skips the repository\'s pre-push hook. Push without it.', 'hook-bypass'))
                else if (name === 'receive-pack' || name === 'exec') found.push(deny('Refusing a push that names the program to run on the receiving side. Push without --receive-pack or --exec.', 'git-environment'))
                else if (name === 'repo') { if (attached === undefined) uncertain = true; else repository = attached }
            }
        } else if (options && value.startsWith('-') && value !== '-') {
            // Short flags bundle, `-uf` forcing as `-f` does, until `-o`, which takes the rest or the next word.
            for (const [at, letter] of [...value.slice(1)].entries()) {
                if (letter === 'f') forced = true
                else if (letter === 'd') deleting = deletes = true
                else if (letter === 'o') { if (at === value.length - 2) i++; break }
            }
        } else positionals.push(value)
    }
    // Git reads --repo only where no word names the remote.
    if (repository !== undefined && !positionals.length) positionals.push(repository)
    // A tracked branch with a slash may be a remote's whose own name holds one, so it says no remote.
    const list = protectedFor(positionals[0] ?? /^refs\/remotes\/([^/]+)\/[^/]+$/.exec(facts?.push ?? '')?.[1])
    const { branches } = list
    const protectedDenial = deny(protectedReason('Refusing push to a declared protected branch.', list), 'protected-push')
    if (allBranches && branches.length) found.push(protectedDenial)
    // Git expands a short destination as rev-parse does (`refs/%s`, `refs/heads/%s`), so `heads/main` is main, and a
    // repository on a case-insensitive volume stores MAIN as main.
    const protectedRef = (ref: string) => branches.some((branch) => [branch, `heads/${branch}`, `refs/heads/${branch}`].some(name => name.toLowerCase() === ref.toLowerCase()))
    for (const ref of positionals.slice(1)) {
        if (ref.startsWith('+')) forced = true
        const spec = ref.replace(/^\+/, '')
        const colon = spec.indexOf(':')
        if (colon === 0) deleting = true
        const source = colon < 0 ? spec : spec.slice(0, colon)
        let destination = colon < 0 ? spec : spec.slice(colon + 1)
        // The stash's commits hold the untracked and ignored files `git stash -u` and `-a` took, environment files included.
        if (/^(?:refs\/)?stash(?:@\{|$)/.test(source)) found.push(deny('Refusing to push the stash: its commits can hold untracked and ignored files, environment files included. Push a branch instead.', 'secrets'))
        // `HEAD` and `@` push the current branch to the branch of the same name.
        if (colon < 0 && (source === 'HEAD' || source === '@')) {
            if (!facts?.head) { uncertain = true; continue }
            destination = facts.head
        } else if (colon < 0 && (/(?:^|\/)[A-Z_]+$|[@~^{}]|\.\./.test(source) || /^[a-f0-9]+$/i.test(source)
            || /-\d+-g[a-f0-9]+$/i.test(source) || /^(?:heads|tags|remotes)\//.test(source))) {
            // Other symbolic and abbreviated sources need repository state to name a destination.
            uncertain = true
            continue
        }
        if (protectedRef(destination)) found.push(protectedDenial)
        if (!destination || destination.includes('*')) uncertain = true
        // Without a colon Git sends the branch where a configured refspec or `push.default=upstream` says, which no answer leaves open.
        if (colon < 0 && (configured || !facts || facts.pushRefspecs || /^(?:upstream|tracking)$/i.test(facts.pushDefault ?? ''))) uncertain = true
    }
    // With no refspec Git pushes where `@{push}` points: `refs/remotes/<remote>/<branch>`, whose remote
    // name may hold a slash, so any protected tail counts.
    if (positionals.length < 2) {
        if (facts?.push && branches.some((branch) => facts.push!.endsWith(`/${branch}`))) found.push(deny(protectedReason('Refusing push to a declared protected branch: the current branch pushes to it.', list), 'protected-push'))
        // `matching` pushes every branch whose name the remote also has, and configured refspecs push what they name.
        else if (facts?.pushDefault === 'matching' && branches.length) found.push(deny('Refusing a push without a refspec under push.default=matching: it pushes every branch of the same name, protected ones included. Name the branch: `git push origin <branch>:<branch>`.', 'protected-push'))
        if (!facts?.push || facts.pushRefspecs) uncertain = true
    }
    // A push that only deletes replaces nothing, so its lease is the deletion rule's.
    const onlyDeletes = positionals.length > 1 && (deletes || positionals.slice(1).every(ref => ref.startsWith(':')))
    if (forced || leased && !onlyDeletes && (configured || !leasesOwnBranch(args))) {
        const plain = (ref: string | null | undefined) => { const name = ref?.replace(/^\+/, '').split(':').at(-1)!.replace(/^(?:refs\/)?heads\//, ''); return name !== undefined && PLAIN_BRANCH.test(name) && !protectedRef(name) ? name : undefined }
        const branch = plain(positionals[1]) ?? plain(facts?.head) ?? '<branch>'
        found.push(deny(`Refusing a force push: it can discard a teammate's commits, or reach another branch than the one it names. Rebase onto what you fetched, then run \`git push --force-with-lease --force-if-includes origin ${branch}:${branch}\`, which Git rejects while the remote holds commits the local branch never had.`, 'force-push'))
    }
    if (deleting) found.push(remoteDeletion)
    if (uncertain) found.push(uncertainPush)
    return [...new Set(found)]
}

// Key spellings Git reads as a program to run, or as a place it loads more configuration from: set by
// an agent, they would make the person's later Git commands run agent-written code.
const GIT_PROGRAM_KEY = /^(?:help\.autocorrect|core\.(?:hookspath|fsmonitor|sshcommand|pager|editor|askpass|gitproxy|attributesfile|alternaterefscommand)|sequence\.editor|init\.templatedir|diff\.external|submodule\..*|trailer\..*\.(?:command|cmd)|.*\.helper|alias\..*|filter\..*|diff\..*\.(?:command|textconv)|merge\..*\.driver|gpg\..*|include(?:if)?\..*|protocol\..*|url\..*|remote\..*|credential\..*|uploadpack\..*|receive\..*|ssh\..*|pager\..*|interactive\..*|man\..*|web\..*|difftool\..*|mergetool\..*|instaweb\..*|sendemail\..*)$/i
// The program keys a single command may set with `-c`: GIT_PAGER, GIT_EDITOR and GIT_SEQUENCE_EDITOR name the same programs.
const GIT_TERMINAL_KEY = /^(?:core\.(?:pager|editor)|sequence\.editor|pager\..+)$/i
// A program by name or path and literal arguments, which the shell Git hands it to neither expands nor splits further; empty
// turns the pager or editor off, and `:` is the shell's own no-op.
const LITERAL_PROGRAM = /^(?:|:|[\w./+-]+(?: +[\w./+=:,@%-]+)*)$/
// Configuration writes an agent may make in the checkout's own configuration under the allow default.
const GIT_PLAIN_KEY = /^(?:user\.(?:name|email)|init\.defaultbranch|pull\.(?:rebase|ff)|push\.(?:autosetupremote|followtags)|rebase\.(?:autostash|autosquash|updaterefs)|merge\.(?:ff|conflictstyle)|branch\.[^.\s]+\.rebase|color\.[a-z.]+|advice\.[a-z]+|status\.[a-z]+|log\.[a-z]+|commit\.(?:verbose|cleanup)|fetch\.prune|rerere\.enabled|core\.(?:autocrlf|filemode|ignorecase|quotepath|eol|safecrlf))$/i

/** Whether a `git config` write sets one plain key in the repository's own configuration. */
function gitConfigPlainWrite(args: readonly string[]): boolean {
    const rest = args[0] === 'set' || args[0] === 'unset' ? args.slice(1) : args
    const options = rest.filter(arg => arg.startsWith('-'))
    const [key, ...values] = rest.filter(arg => !arg.startsWith('-'))
    return key !== undefined && GIT_PLAIN_KEY.test(key) && values.length <= 1 && options.every(arg => ['--local', '--unset', '--add', '--replace-all'].includes(arg))
}

// Credential stores outside the managed roots, by their path below the home directory, and key
// files by name anywhere. The guard recognises only these names, so other credential files stay
// the agent tool's own permission to protect.
const HOME_CREDENTIALS = [/^\.ssh\/(?!.*\.pub$|known_hosts$|config$|authorized_keys$)/, /^\.aws\/credentials$/, /^\.aws\/sso\/cache\//, /^\.config\/gh\/hosts\.yml$/,
    /^\.netrc$/, /^\.npmrc$/, /^\.yarnrc(?:\.yml)?$/, /^\.pypirc$/, /^\.docker\/config\.json$/, /^\.kube\/config$/, /^\.codex\/auth\.json$/,
    /^\.claude\/\.credentials\.json$/, /^\.config\/gcloud\//, /^\.azure\//, /^library\/keychains\//, /^\.git-credentials$/,
    /^\.config\/git\/credentials$/, /^\.pgpass$/, /^\.gnupg\//, /^\.vault-token$/, /^\.authinfo(?:\.gpg)?$/, /^\.terraform\.d\/credentials\.tfrc\.json$/,
    /^\.cargo\/credentials(?:\.toml)?$/, /^\.gem\/credentials$/, /^\.m2\/settings\.xml$/, /^\.gradle\/gradle\.properties$/, /^\.config\/op\//,
    // Agent tools and deployment CLIs, each at the path its own source or documentation names; shell
    // histories hold every token a person typed. Matched folded, so `Library` is `library`.
    /^\.local\/share\/opencode\/auth\.json$/, /^\.claude\.json$/, /^\.(?:zsh|bash)_history$/, /^\.local\/share\/fish\/fish_history$/,
    /^\.supabase\/access-token$/, /^\.fly\/config\.yml$/, /^\.config\/configstore\/firebase-tools\.json$/, /^\.sentryclirc$/, /^\.config\/hub$/,
    /^(?:\.config|library\/preferences)\/netlify\/config\.json$/, /^(?:\.config|library\/application support)\/doctl\/config\.yaml$/,
    /^(?:\.config|library\/application support)\/sentry\/sentrycli\.ini$/, /^(?:\.local\/share|library\/application support)\/com\.vercel\.cli\//,
    /^(?:\.config\/|library\/preferences\/)?\.wrangler\//, /^\.config\/stripe\//,
    // Older or alternative locations a tool may no longer write; refusing a path nothing uses costs nothing.
    // GitHub Copilot's editor plugins (apps.json, hosts.json before it), Vercel's `~/.vercel`, Netlify's
    // `~/.netlify` and a Heroku credentials file.
    /^\.config\/github-copilot\//, /^\.vercel\//, /^\.netlify\//, /^\.heroku\//]
// The directories that hold those stores: naming one, or a directory above it, hands a recursive
// tool (`zip -r`, `rsync -a`, `scp -r`) every file below.
const HOME_CREDENTIAL_DIRECTORIES = ['.ssh', '.aws', '.config/gh', '.docker', '.kube', '.codex', '.claude', '.config/gcloud', '.azure', 'library/keychains',
    '.config/git', '.gnupg', '.terraform.d', '.cargo', '.gem', '.m2', '.gradle', '.config/op', '.local/share/opencode', '.local/share/com.vercel.cli',
    'library/application support/com.vercel.cli', '.wrangler', '.config/.wrangler', 'library/preferences/.wrangler', '.config/stripe', '.supabase', '.fly',
    '.config/github-copilot', '.vercel', '.netlify', '.heroku']
const KEY_FILE = /^(?:.*\.(?:pem|p12|pfx|key)|id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?(?!.*\.pub$).*)$/

// macOS reaches the home directory also through the Data volume's firmlink, and through the startup
// disk's own name under /Volumes, a link to `/`. The guard cannot tell which name is the startup disk,
// so a path below any volume is judged as the same path from `/` too.
const unfirmlinked = (folded: string) => folded === '/system/volumes/data' ? '/' : folded.startsWith('/system/volumes/data/') ? folded.slice('/system/volumes/data'.length)
    : /^\/volumes\/[^/]+(?:\/|$)/.test(folded) ? folded.replace(/^\/volumes\/[^/]+/, '') || '/' : folded

/** A path spelled through the Data volume's firmlink or a volume under /Volumes, as the same path from `/`; any other path as it is. */
export function guardFirmlinkStripped(path: string): string {
    const stripped = path.replace(/^\/system\/volumes\/data(?=\/|$)/i, '').replace(/^\/volumes\/[^/]+(?=\/|$)/i, '')
    return stripped === path ? path : stripped || '/'
}

/** A credential by its own name: a key file anywhere, or a store below the home directory, not the directories holding them. */
function credentialName(spelled: string, home: string | undefined): boolean {
    const folded = unfirmlinked(spelled)
    if (KEY_FILE.test(posix.basename(folded))) return true
    if (home === undefined || !within(folded, fold(home)) || folded === fold(home)) return false
    return HOME_CREDENTIALS.some(pattern => pattern.test(folded.slice(fold(home).length + 1)))
}

// Another user's home beside this one, as `~other` names it, holds the same credential stores below it.
function otherUserCredential(spelled: string, home: string | undefined): boolean {
    const folded = unfirmlinked(spelled)
    const users = home === undefined ? '/' : posix.dirname(fold(home))
    if (users === '/' || !folded.startsWith(`${users}/`)) return false
    const below = folded.slice(users.length + 1).split('/').slice(1).join('/')
    return below !== '' && (HOME_CREDENTIALS.some(pattern => pattern.test(below)) || HOME_CREDENTIAL_DIRECTORIES.some(directory => within(directory, below)))
}

function credentialStore(spelled: string, home: string | undefined): boolean {
    const folded = unfirmlinked(spelled)
    if (KEY_FILE.test(posix.basename(folded))) return true
    if (home === undefined) return false
    const foldedHome = fold(home)
    if (within(foldedHome, folded)) return true
    if (!within(folded, foldedHome)) return false
    const below = folded.slice(foldedHome.length + 1)
    return HOME_CREDENTIALS.some(pattern => pattern.test(below)) || HOME_CREDENTIAL_DIRECTORIES.some(directory => within(directory, below))
}

// Under native external writes the agent tool decides a write outside the roots, except where the write
// would change what agents, the shell, Git or the system run later, or reach a credential: those stay
// refused whatever the tool would allow. Matched folded, below the home directory or anywhere.
// The agent tools' own home directories below home.
const AGENT_HOME_DIRECTORIES = ['.claude', '.codex', '.config/opencode', '.local/share/opencode', '.local/state/opencode', '.cursor', '.grok', '.gemini', '.config/claude']
const HOME_RUN_CONFIGURATION: readonly Readonly<{ path: string; what: string }>[] = [
    ...['.claude', '.claude.json', '.codex', '.config/opencode', '.local/share/opencode', '.local/state/opencode', '.cursor', '.grok', '.gemini',
        '.config/claude', '.config/github-copilot', '.agents', '.mcp.json'].map(path => ({ path, what: 'an agent tool\'s own configuration' })),
    ...['.zshrc', '.zprofile', '.zshenv', '.zlogin', '.zlogout', '.bashrc', '.bash_profile', '.bash_login', '.bash_logout', '.profile', '.inputrc',
        '.config/fish', '.oh-my-zsh', '.config/direnv', '.direnvrc'].map(path => ({ path, what: 'a shell startup file' })),
    ...['.gitconfig', '.config/git', '.config/gh', '.npmrc', '.yarnrc', '.yarnrc.yml', '.config/pnpm', '.bunfig.toml', '.config/pip', '.pip',
        '.cargo/config', '.cargo/config.toml', '.docker', '.ssh', '.config/mise', '.tool-versions'].map(path => ({ path, what: 'a tool configuration that chooses the programs it runs' })),
    ...['library/launchagents', '.config/systemd', '.local/share/systemd', '.config/autostart'].map(path => ({ path, what: 'a launch agent or scheduled job' })),
]
const SYSTEM_RUN_CONFIGURATION = ['/etc', '/private/etc', '/library', '/system', '/usr', '/bin', '/sbin', '/var/at', '/private/var/at', '/var/spool', '/private/var/spool',
    '/var/cron', '/private/var/cron']
// Another checkout's agent configuration and generated guard, Git hooks wherever a repository keeps
// them, and direnv's `.envrc`, which runs when a shell enters its directory.
const NAMED_RUN_CONFIGURATION = new Set(['.cockpit', '.claude', '.codex', '.opencode', '.cursor', '.grok', '.gemini', '.git', '.husky', '.githooks'])
const NAMED_RUN_FILES = new Set(['opencode.json', 'opencode.jsonc', '.envrc', '.mcp.json'])
/** A folded name of what runs from a checkout: an agent tool's configuration, a guard, Git hooks or direnv's file. */
export const runsFromCheckout = (name: string) => NAMED_RUN_CONFIGURATION.has(name) || NAMED_RUN_FILES.has(name)
const SECRET_HAZARD = 'an environment file or secrets directory'
// A write into a secret is the secrets rule's; every other hazard changes what runs later, which is guard-integrity's.
const hazardRule = (hazard: string): GuardRuleName => hazard === SECRET_HAZARD ? 'secrets' : 'guard-integrity'
function externalWriteHazard(spelled: string, home: string | undefined, searchDirectories: readonly string[]): string | undefined {
    const folded = unfirmlinked(spelled)
    if (credentialStore(folded, home)) return 'a credential store'
    if (dotenvName(posix.basename(folded)) || folded.split('/').includes('.secrets')) return SECRET_HAZARD
    if (folded.split('/').some(name => NAMED_RUN_CONFIGURATION.has(name)) || NAMED_RUN_FILES.has(posix.basename(folded))) return 'an agent tool\'s configuration, a cockpit\'s guard or a repository\'s Git hooks'
    if (searchDirectories.some(directory => posix.dirname(folded) === fold(directory) || within(fold(directory), folded))) return 'a command search path directory'
    if (SYSTEM_RUN_CONFIGURATION.some(directory => within(folded, directory))) return 'system configuration, launch daemons or scheduled jobs'
    if (home === undefined) return undefined
    const foldedHome = fold(home)
    if (!within(folded, foldedHome)) return undefined
    const below = folded.slice(foldedHome.length + 1)
    return HOME_RUN_CONFIGURATION.find(item => within(below, item.path) || within(item.path, below))?.what
}
/** A folded name an environment file has: `.env` or `.env.*`, except the documentation names, which hold no value. */
const dotenvName = (name: string) => (name === '.env' || name.startsWith('.env.')) && !documentsDotenv(name)

/**
 * Why a checkout may not become an allowed root, or undefined when it may. Every file below a root is the agent's to write,
 * so one at or above the home directory, in a dot-directory directly in it (an agent tool's home, ~/.config, ~/.ssh), or
 * where externalWriteHazard finds a write changes what runs later, would hand the agent all of those. `cockpit use ~`
 * once made the home directory a root.
 */
export function guardRootHazard(path: string, home: string | undefined): string | undefined {
    const folded = unfirmlinked(fold(path))
    if (home !== undefined) {
        const foldedHome = fold(home)
        if (within(foldedHome, folded)) return 'the home directory or a directory above it'
        if (within(folded, foldedHome) && folded.slice(foldedHome.length + 1).startsWith('.')) return 'a dot-directory in the home directory, where agent tools, the shell and Git keep their configuration'
    }
    return externalWriteHazard(folded, home, [])
}

// What an agent tool loads from the directory a session starts in, or one between it and the project
// root, that can register hooks, switch them off or start MCP servers. Claude Code 2.1.323 ran the hook
// in a subdirectory's .claude/settings.json and read its .claude/settings.local.json (measured
// 2026-11-13); Codex loads every .codex/config.toml from the project root down to the working directory
// and hooks beside it (learn.chatgpt.com/docs/config-file/config-advanced); OpenCode searches opencode.json
// and .opencode from the working directory upward (opencode.ai/docs/config). Folded spellings.
export function nestedAgentConfiguration(folded: string, covering: boolean): boolean {
    const parts = folded.split('/')
    const name = parts.at(-1) ?? ''
    const parent = parts.at(-2)
    if (name === '.mcp.json' || name === 'opencode.json' || name === 'opencode.jsonc') return true
    if (parent === '.claude' && (name === 'settings.json' || name === 'settings.local.json')) return true
    if (parent === '.codex' && (name === 'config.toml' || name === 'hooks.json')) return true
    // OpenCode imports `.opencode/tool(s)` at startup as it does its plugins (measured).
    if (parts.some((part, at) => part === '.claude' && parts[at + 1] === 'hooks' || part === '.opencode' && /^(?:plugins?|tools?)$/.test(parts[at + 1] ?? ''))) return true
    // A writer that may place a whole directory, such as a move, carries those files with it.
    return covering && ['.claude', '.codex', '.opencode'].includes(name)
}

// Sync writes a guard script at `.cockpit/guards`, and a Codex session runs the one it finds above it,
// so no agent writes such a path, nor a directory named `.cockpit` that one could be moved into, anywhere.
export function guardScriptLocation(folded: string): boolean {
    const parts = folded.split('/')
    return parts.at(-1) === '.cockpit' || parts.some((part, at) => part === '.cockpit' && parts[at + 1] === 'guards')
}

/** The most members an archive listing may name; a larger archive is not listed, and its members are not judged. */
export const GUARD_ARCHIVE_ENTRIES = 100_000

// What cockpit generates in a checkout and agent tools load from it: everything below a `.cockpit` directory (the MCP
// wrappers every harness starts as the server program, the Claude plugin bundle, the machine-local guard identity, the
// ownership manifest and the work-order records) and Cursor's and Grok's MCP and permission files. Only cockpit writes
// them, from child processes the guard does not judge file by file, so no agent writes, removes or moves one in any
// checkout. With `covering`, a `.cursor` or `.grok` directory a move or removal carries whole. Folded spellings.
const GENERATED_HARNESS_FILES = new Set(['.cursor/mcp.json', '.cursor/cli.json', '.grok/config.toml'])
export function generatedAgentControl(folded: string, covering = false): boolean {
    const parts = folded.split('/')
    return parts.includes('.cockpit') || GENERATED_HARNESS_FILES.has(parts.slice(-2).join('/')) || covering && ['.cursor', '.grok'].includes(parts.at(-1) ?? '')
}

// What no agent places anywhere: agent tool settings, hooks and guard scripts, what cockpit generates, and a `.git` entry,
// which stops the hook walk and starts a repository the guard is not registered in. Folded spellings.
export function plantedAgentControl(folded: string): boolean {
    return nestedAgentConfiguration(folded, false) || guardScriptLocation(folded) || generatedAgentControl(folded) || folded.split('/').includes('.git')
}

// Where a writer that places a whole directory may put instruction files: below `.claude/skills`, `agents` or
// `commands`, or `.agents`. Folded spellings.
function instructionDirectory(folded: string): boolean {
    const parts = folded.split('/')
    return parts.some((part, at) => part === '.agents' || part === '.claude' && ['skills', 'agents', 'commands'].includes(parts[at + 1] ?? ''))
}

// Instructions whose frontmatter can register hooks or MCP servers that run outside the guard: skills
// and commands ran their frontmatter hooks on Claude Code 2.1.323 (measured 2026-11-13); agents are
// documented to, though the probe saw neither their hooks nor their MCP servers start. Folded spellings.
export function agentInstructionFile(folded: string): boolean {
    const parts = folded.split('/')
    return parts.at(-1) === 'skill.md'
        || parts.at(-1)!.endsWith('.md') && parts.some((part, at) => part === '.claude' && ['agents', 'commands'].includes(parts[at + 1] ?? '') && at + 2 < parts.length)
}

/**
 * Files a command writes through an option rather than an operand: Git's patch output, downloads,
 * sorted output and in-place edits. Each is judged as a write, whatever grant admits the command.
 */
/** BSD sed takes the empty word after `-i` as the backup suffix, so the script follows it. GNU sed takes it as an empty script, which changes nothing. */
const inPlaceSuffix = (args: readonly string[], at: number) => args[at] === '' && /^-[a-zA-Z]*i$/.test(args[at - 1] ?? '')
function optionWrites(invocation: ParsedInvocation, git: GitInvocation | undefined): { readonly cwd: string; readonly paths: readonly string[]; readonly covered: readonly string[] } | undefined {
    if (invocation.executable === null) return undefined
    const name = posix.basename(invocation.executable)
    const args = git ? git.args : invocation.argv
    const paths: string[] = []
    // Directories a write lands below under a name the guard cannot read.
    const covered: string[] = []
    // Short options bundle (`curl -sSo out`): in a cluster, the first letter that takes a value takes the
    // rest of the cluster or the next word; `takes` lists every letter that does, writing or not.
    const valued = (short: readonly string[], long: readonly string[], takes = '', into = paths) => {
        for (let index = 0; index < args.length; index++) {
            const arg = args[index]!
            if (arg === '--') break
            const equals = arg.indexOf('=')
            if (arg.startsWith('--') && equals > 0 && long.includes(arg.slice(0, equals))) into.push(arg.slice(equals + 1))
            else if (long.includes(arg) || short.includes(arg)) { if (args[index + 1] !== undefined) into.push(args[++index]!) }
            else if (/^-[^-]/.test(arg)) {
                const letters = arg.slice(1)
                const at = [...letters].findIndex(letter => short.includes(`-${letter}`) || takes.includes(letter))
                if (at < 0 || !short.includes(`-${letters[at]}`)) continue
                const value = letters.slice(at + 1)
                if (value) into.push(value)
                else if (args[index + 1] !== undefined) into.push(args[++index]!)
            }
        }
    }
    if (git && ['diff', 'log', 'show', 'format-patch', 'range-diff', 'shortlog', 'whatchanged', 'rev-list', 'diff-tree', 'diff-index', 'diff-files'].includes(git.verb)) valued(git.verb === 'format-patch' ? ['-o'] : [], ['--output', '--output-directory'])
    else if (name === 'curl') {
        valued(['-o', '-D', '-c'], ['--output', '--output-dir', '--dump-header', '--cookie-jar', '--trace', '--trace-ascii', '--stderr', '--etag-save', '--hsts',
            '--alt-svc', '--libcurl'], 'AbCdeEFHKmQrtTuwxXyYz')
        // `-w '%output{file}'` sends the rest of the write-out text to a file, server content or not.
        const writeOuts: string[] = []
        valued(['-w'], ['--write-out'], 'AbCdeEFHKmoQrtTuxXyYzDc', writeOuts)
        for (const text of writeOuts) for (const match of text.matchAll(/%output\{(?:>>)?([^}]*)\}/g)) paths.push(match[1]!)
        // `#1` takes text from a URL glob, which may hold a slash, so the write lands anywhere below the template's directory.
        const globbed = !args.some(arg => arg === '-g' || arg === '--globoff') && args.some(arg => URL_OPERAND.test(arg) && /[[{]/.test(arg))
        for (const [at, path] of paths.entries()) if (globbed && /#\d/.test(path)) { covered.push(posix.dirname(path.slice(0, path.search(/#\d/)) + 'x')); paths[at] = '' }
    } else if (name === 'wget') valued(['-O', '-o', '-a'], ['--output-document', '--output-file', '--append-output'], 'ABDeiIlPQRtTUwX')
    else if (name === 'sort') valued(['-o'], ['--output'], 'kStT')
    else if (name === 'base64') valued(['-o'], ['--output'], 'biw')
    else if (name === 'sed' || name === 'perl') {
        const inPlace = args.some(arg => /^-[a-zA-Z]*i/.test(arg) && !arg.startsWith('--') || arg.startsWith('--in-place'))
        if (!inPlace) return undefined
        // Every operand after the script is a file edited in place; the script is the first operand
        // unless -e or -f named it, and perl's -e takes the next word.
        const operands: string[] = []
        let scripted = false
        for (let index = 0; index < args.length; index++) {
            const arg = args[index]!
            if (inPlaceSuffix(args, index)) continue
            if (arg === '-e' || arg === '-f' || arg === '--expression' || arg === '--file' || /^-[a-zA-Z]*e$/.test(arg) && name === 'perl') { scripted = true; index++ }
            else if (!arg.startsWith('-')) operands.push(arg)
        }
        paths.push(...scripted ? operands : operands.slice(1))
    } else return undefined
    // Writing to these discards or forwards output, so they name no file.
    const written = paths.filter(path => path && !['/dev/null', '/dev/stdout', '/dev/stderr'].includes(path))
    return written.length || covered.length ? { cwd: git?.cwd ?? invocation.cwd, paths: written, covered } : undefined
}

const URL_OPERAND = /^[a-z][a-z0-9+.-]*:\/\//i

/**
 * Whether curl reads options from a file (`-K`, `--config`) or wget reads URLs (`-i`, `--input-file`) or its settings
 * (`--config`) from one, standard input included, or runs a wgetrc command (`-e`, `--execute`): such a file or command
 * names URLs, output files and uploads the guard never sees.
 * Both take an unambiguous abbreviation of a long option, and a short one bundled after flags, up to the first letter
 * that takes a value.
 */
function readsFetchFile(invocation: ParsedInvocation): boolean {
    const name = posix.basename(invocation.executable ?? '')
    const grammar = name === 'curl' ? { short: 'K', long: [['--config', 6]] as const, takes: 'AbCdeEFHKmoQrtTuwxXyYzDc' }
        : name === 'wget' ? { short: 'ie', long: [['--input-file', 9], ['--config', 6], ['--execute', 5]] as const, takes: 'ABDeiIlPQRtTUwXOoa' } : undefined
    if (!grammar) return false
    for (let index = 0; index < invocation.argv.length; index++) {
        const arg = invocation.argv[index]!
        if (arg === '--') break
        if (grammar.long.some(([option, shortest]) => longOption([arg], option, shortest))) return true
        if (!/^-[^-]/.test(arg)) continue
        const at = [...arg.slice(1)].findIndex(letter => grammar.takes.includes(letter))
        if (at < 0) continue
        if (grammar.short.includes(arg[at + 1]!)) return true
        // A value-taking letter that ends the word takes the next word as its value.
        if (at === arg.length - 2) index++
    }
    return false
}
// A descriptor names no file in a tree: `<(…)` hands its command a pipe whose commands are judged on their own, and any
// other descriptor was opened by a redirect, judged as a read or a write.
const descriptor = (path: string) => /^\/dev\/(?:null|fd\/\d+)$/.test(path)
/**
 * Where a download that names its own file writes: `curl -O` and a `wget` without `-O` use the URL's
 * last path segment in the working directory, curl's `--output-dir` or wget's `-P`. `paths` are those
 * files; `directories` are where a server-chosen name (`-J`, `--content-disposition`, a URL glob) or a
 * recursive download (`wget -r`, `-m`, `-x`) lands anywhere below, judged with what they hold.
 */
function downloadWrites(invocation: ParsedInvocation): { readonly paths: readonly string[]; readonly directories: readonly string[] } | undefined {
    const name = posix.basename(invocation.executable ?? '')
    const args = invocation.argv
    const value = (options: readonly string[]) => {
        for (const [at, arg] of args.entries()) {
            if (options.includes(arg)) return args[at + 1]
            const attached = options.find(option => option.startsWith('--') ? arg.startsWith(`${option}=`) : arg.startsWith(option) && arg.length > option.length)
            if (attached) return arg.slice(attached.length + (attached.startsWith('--') ? 1 : 0))
        }
        return undefined
    }
    const urls = args.filter(arg => URL_OPERAND.test(arg))
    // The last segment of the URL's path, as curl and wget name the file; a glob or an empty one leaves the name to the server.
    const named = (url: string, empty: string | undefined) => {
        const segment = url.replace(/[?#].*$/, '').replace(URL_OPERAND, '').split('/').slice(1).at(-1) ?? ''
        return /[[\]{}]/.test(segment) ? undefined : segment || empty
    }
    if (name === 'curl') {
        const remote = args.some(arg => /^(?:--remote-name(?:-all)?|--remote-header-name)$/.test(arg) || /^-[a-zA-Z]*[OJ][a-zA-Z]*$/.test(arg))
        if (!remote) return undefined
        const directory = value(['--output-dir']) ?? '.'
        const header = args.some(arg => arg === '--remote-header-name' || /^-[a-zA-Z]*J/.test(arg))
        const names = urls.map(url => named(url, undefined))
        return header || !urls.length || names.some(item => item === undefined) ? { paths: [], directories: [directory] }
            : { paths: names.map(item => posix.join(directory, item!)), directories: [] }
    }
    if (name !== 'wget' || value(['-O', '--output-document']) !== undefined || args.some(arg => /^-[a-zA-Z]*O/.test(arg) && !arg.startsWith('-n'))) return undefined
    const directory = value(['-P', '--directory-prefix']) ?? '.'
    const recursive = args.some(arg => ['--recursive', '--mirror', '--force-directories', '--page-requisites', '--content-disposition', '--trust-server-names'].includes(arg)
        || /^-[a-zA-Z]*[rmxp]/.test(arg) && !arg.startsWith('-n'))
    const names = urls.map(url => named(url, 'index.html'))
    return recursive || !urls.length || names.some(item => item === undefined) ? { paths: [], directories: [directory] }
        : { paths: names.map(item => posix.join(directory, item!)), directories: [] }
}

/**
 * A shell glob as regular-expression source: `*` spans any run, `?` one character, `[…]` is a class, and a `**`
 * directory may be no directory at all, as ripgrep, Git's `:(glob)` and zsh read it. A `[` without its `]` is a
 * literal, as in the shell, and a backslash in a class stays one; either once made an invalid expression of a word
 * such as `a[k]["x"],b[` that held every call. A class no expression can hold, as the `n-i` in `[[...sign-in]]` runs
 * backwards, stands for any one character, so a name it may match still counts.
 */
export function globSource(pattern: string): string {
    const classed = (part: string) => { try { new RegExp(part); return part } catch { return '.' } }
    return pattern.split(/((?<![^/])(?:\*{2,}\/)+|\*+|\?|\[[^\]]*\])/).map((part, at) => at % 2
        ? part.endsWith('/') ? '(?:.*/)?' : part.startsWith('*') ? '.*' : part === '?' ? '.' : classed(part.replace(/\\/g, '\\\\'))
        : part.replace(/[.+^${}()|[\]\\]/g, '\\$&')).join('')
}

/** A shell glob as a regular expression over one name: `*` and `?` stay within it, and `[…]` is a class. */
function globExpression(pattern: string): RegExp {
    return new RegExp(`^${globSource(pattern)}$`)
}

/**
 * Where gh writes what it downloads or clones: `gh release download` writes each asset under its own
 * name, or the `-p` patterns', into `-D` (the working directory by default); `gh run download` extracts
 * artifacts anywhere below `-D`; `gh repo clone` and `gh gist clone` create their directory.
 */
function ghDownloads(invocation: ParsedInvocation): { readonly clones: readonly string[]; readonly directory?: { readonly path: string; readonly patterns: readonly string[] | null; readonly recursive: boolean } } | undefined {
    if (posix.basename(invocation.executable ?? '') !== 'gh') return undefined
    const args = invocation.argv
    const valued = ['-R', '--repo', '-D', '--dir', '-p', '--pattern', '-O', '--output', '-n', '--name', '-A', '--archive', '-u', '--upstream-remote-name']
    const values = (options: readonly string[]) => args.flatMap((arg, at) => options.includes(arg) ? [args[at + 1] ?? ''] : options.flatMap(option => arg.startsWith(`${option}=`) ? [arg.slice(option.length + 1)] : []))
    const end = args.indexOf('--')
    const operands = (end < 0 ? args : args.slice(0, end)).filter((arg, at, list) => !arg.startsWith('-') && !valued.includes(list[at - 1] ?? ''))
    const [group, verb, ...rest] = operands
    if ((group === 'repo' || group === 'gist') && verb === 'clone' && rest[0] !== undefined) {
        return { clones: [rest[1] ?? posix.basename(rest[0]).replace(/\.git$/, '')] }
    }
    if (group === 'repo' && verb === 'fork' && args.some(arg => /^--clone(?:=true)?$/.test(arg))) {
        return { clones: [rest[0] === undefined ? '.' : posix.basename(rest[0]).replace(/\.git$/, '')] }
    }
    if (!['release', 'run'].includes(group ?? '') || verb !== 'download') return undefined
    const path = values(['-D', '--dir']).at(-1) ?? '.'
    const patterns = group === 'release' && !values(['-A', '--archive']).length ? values(['-p', '--pattern']) : []
    return { clones: [], directory: { path, patterns: patterns.length ? patterns : null, recursive: group === 'run' } }
}

/** The file `gunzip`, `gzip -d`, `unxz`, `xz -d` or `bunzip2` writes for each compressed operand: its name without the suffix. */
function decompressedWrites(invocation: ParsedInvocation): readonly string[] {
    const name = posix.basename(invocation.executable ?? '')
    const options = invocation.argv.filter(arg => arg.startsWith('-'))
    const decompresses = ['gunzip', 'unxz', 'bunzip2', 'unlzma'].includes(name) || ['gzip', 'xz', 'bzip2'].includes(name)
        && options.some(arg => arg === '--decompress' || arg === '--uncompress' || /^-[a-zA-Z]*d/.test(arg) && !arg.startsWith('--'))
    // `-c` writes to standard output and `-l`/`-t` only list or test.
    if (!decompresses || options.some(arg => /^-[a-zA-Z]*[clt]/.test(arg) && !arg.startsWith('--') || ['--stdout', '--to-stdout', '--list', '--test'].includes(arg))) return []
    return invocation.argv.filter(arg => !arg.startsWith('-')).flatMap(arg => {
        const match = /^(.*?)(?:\.(?:gz|z|xz|lzma|bz2|tbz2?|tgz|txz))$/i.exec(arg)
        return match && match[1] ? [/\.t(?:gz|xz|bz2?)$/i.test(arg) ? `${match[1]}.tar` : match[1]] : []
    })
}

// Git verbs whose output can be committed file content; the read-only profile proves the forms it can.
// The plumbing diffs print patches of commits as `diff` does, and `merge-tree` the files it merges.
const GIT_CONTENT_VERBS = new Set(['grep', 'blame', 'annotate', 'show', 'diff', 'log', 'cat-file', 'archive', 'format-patch', 'whatchanged', 'range-diff',
    'diff-tree', 'diff-index', 'diff-files', 'merge-tree'])

// Git verbs that list names or history matching their pathspecs and write nothing there.
const GIT_PATHSPEC_LISTERS = new Set(['status', 'ls-files', 'ls-tree', 'shortlog', 'rev-list', 'check-ignore', 'check-attr'])
// What makes Git match a pathspec as a glob: a backslash escapes the next character, so `guard\s` matches `guards`.
export const GUARD_UNPROVEN_PATHSPEC = 'Unproven Git staging pathspec grammar. Git did not list what the pattern matches. To name one file whose path holds brackets, put `:(literal)` in front of it inside the quotes; otherwise name the files, or stage them in their own call.'
export const GIT_GLOB = /[*?[\\]/
/**
 * Every path a pathspec can match whose only pattern is a whole name in brackets, as a route's `[id]` or `[[...slug]]` is: the
 * path as spelled, which Git tries first, and one for each character of the brackets. Undefined for any other pattern, a
 * negated or named class among them, and past the bound.
 */
function bracketedPaths(spelled: string): readonly string[] | undefined {
    let paths = ['']
    for (const [at, name] of spelled.split('/').entries()) {
        const names = [name]
        if (GIT_GLOB.test(name)) {
            const [, double, inside] = /^(?:\[(\[))?(?:(?<!\[)\[)?([^[\]*?\\!^:]+)\]\]?$/.exec(name) ?? []
            if (inside === undefined || name !== (double ? `[[${inside}]]` : `[${inside}]`)) return undefined
            // Git reads `a-c` as a range, so its ends are joined by everything between them.
            const characters = new Set(inside)
            for (const range of inside.matchAll(/(?=(.)-(.))/gsu)) {
                for (let code = range[1]!.codePointAt(0)!; code <= range[2]!.codePointAt(0)! && characters.size <= 64; code++) characters.add(String.fromCodePoint(code))
            }
            // Git lists no entry named `.`, so the one character is never a dot alone.
            names.push(...[...characters].map(character => double ? `${character}]` : character).filter(item => item !== '.'))
        }
        paths = paths.flatMap(path => names.map(item => at ? `${path}/${item}` : item))
        if (paths.length > 64) return undefined
    }
    return paths
}
// `git add` and `git commit <paths>` stage what their pathspecs name.
const GIT_STAGING_VERBS: ReadonlySet<string> = new Set(['add', 'commit'])
// The `git add` options the guard judges: the whole-tree forms, force, and ones that only report.
const GIT_ADD_OPTIONS: ReadonlySet<string> = new Set(['-A', '--all', '--no-ignore-removal', '-u', '--update', '-f', '--force', '-v', '--verbose', '-n', '--dry-run',
    '-N', '--intent-to-add', '--chmod=+x', '--chmod=-x', '-q', '--quiet', '--renormalize'])
// `git commit` options whose value is the next word, never a path it stages.
const GIT_COMMIT_VALUED = ['-m', '--message', '-F', '--file', '-C', '--reuse-message', '-c', '--reedit-message', '--author', '--date',
    '--fixup', '--squash', '-t', '--template', '--trailer', '--cleanup', '--pathspec-from-file']
/**
 * What Git lists for a pathspec: the changed and untracked paths a `git add` stages (`false`), only the changed tracked
 * ones (`true`), every path the index holds (`index`), the paths where the index differs from a revision, which
 * `git restore --staged` and `git reset` set back to it (`against`), or every uncommitted change in the whole tree,
 * staged, untracked or inside a submodule, which removing a worktree loses (`status`).
 */
export type GitStagedListing = boolean | 'index' | 'status' | { readonly against: string }
/** A pathspec a staging command names, as spelled, the one path it names exactly where Git reads it literally, and its own listing. */
export interface GitStagingPathspec { readonly spelled: string; readonly literal?: string; readonly listing?: GitStagedListing }
/** Each option a `git add` option word spells: a bundle such as `-Av` is one per letter, since no short option of add takes a value. */
function gitAddOptions(arg: string): readonly string[] {
    return /^-[a-zA-Z]+$/.test(arg) ? [...arg.slice(1)].map(letter => `-${letter}`) : [arg]
}
/**
 * The pathspecs a `git add` or `git commit` stages, or a `git rm` removes, and whether `git add` forces ignored files in.
 * Git reads each literally under `--literal-pathspecs` or GIT_LITERAL_PATHSPECS=1 on the command, and one spelled
 * `:(literal)<path>`. `whole` is a form that stages the whole tree without a pathspec: `git add -A` or `-u`, or
 * `git commit -a`. `tracked` is a form that stages tracked files only: `git add -u` and every commit; `index`, a
 * `git rm`, which removes every path the index holds below its pathspecs, changed or not.
 */
export function gitStagingPathspecs(git: GitInvocation, invocation: ParsedInvocation): Readonly<{ pathspecs: readonly GitStagingPathspec[]; force: boolean; whole: boolean; tracked: GitStagedListing }> | undefined {
    if (git.verb === 'restore' || git.verb === 'reset') return gitIndexResets(git, invocation)
    if (!GIT_STAGING_VERBS.has(git.verb) && git.verb !== 'rm') return undefined
    const operands: string[] = []
    let force = false
    let all = false
    let update = false
    if (git.verb === 'add') {
        let options = true
        for (const arg of git.args) {
            if (options && arg === '--') options = false
            else if (options && arg.startsWith('-')) {
                for (const option of gitAddOptions(arg)) {
                    force ||= option === '-f' || option === '--force'
                    all ||= ['-A', '--all', '--no-ignore-removal'].includes(option)
                    update ||= option === '-u' || option === '--update'
                }
            } else operands.push(arg)
        }
    } else if (git.verb === 'rm') operands.push(...gitOperands(git.args, ['--pathspec-from-file']))
    else {
        for (let index = 0; index < git.args.length; index++) {
            const arg = git.args[index]!
            if (arg === '--') { operands.push(...git.args.slice(index + 1)); break }
            if (GIT_COMMIT_VALUED.includes(arg)) { index++; continue }
            // A bundle such as `-am` ends at the first letter that takes a value: -m, -F, -C, -c and -t take the rest of
            // the word, or the next word when they end it, which is the message, not a path. -S and -u take only the rest.
            const letters = /^-([a-zA-Z]+)$/.exec(arg)?.[1]
            const valued = letters ? [...letters].findIndex(letter => 'mFCctSu'.includes(letter)) : -1
            all ||= arg === '--all' || letters !== undefined && letters.slice(0, valued < 0 ? undefined : valued).includes('a')
            if (letters && valued === letters.length - 1 && 'mFCct'.includes(letters[valued]!)) index++
            else if (!arg.startsWith('-')) operands.push(arg)
        }
    }
    // A commit stages tracked files only, with `-a` or a pathspec.
    const add = git.verb === 'add'
    return { force, whole: (all || add && update) && !operands.length, tracked: git.verb === 'rm' ? 'index' : !add || update && !all,
        pathspecs: operands.map(spelled => gitPathspec(git, invocation, spelled)) }
}
/** A pathspec as Git reads it: literally under `--literal-pathspecs` or GIT_LITERAL_PATHSPECS=1 on the command, or spelled `:(literal)<path>`. */
function gitPathspec(git: GitInvocation, invocation: ParsedInvocation, spelled: string, listing?: GitStagedListing): GitStagingPathspec {
    const assigned = invocation.words.filter(word => word.role === 'environment-assignment-value' && word.name === 'GIT_LITERAL_PATHSPECS').at(-1)
    // A wrapper such as `env -u` or `exec -c` can drop the assignment before Git starts, so only an unwrapped one counts.
    const literal = git.literalPathspecs === true || assigned?.value === '1' && !assigned.dynamic && !invocation.wrapped
    const own = listing === undefined ? {} : { listing }
    return literal ? { spelled, literal: spelled, ...own } : spelled.startsWith(':(literal)') ? { spelled, literal: spelled.slice(':(literal)'.length), ...own } : { spelled, ...own }
}
/**
 * The pathspecs `git restore --staged` and a mixed `git reset` set back to a revision in the index, each listed by where
 * the index differs from it; `:/` stands for the whole tree a reset without a path resets. Without `--`, Git reads
 * reset's first word as a revision where it names one and as a path otherwise, so both readings are listed. Undefined
 * for a form that writes the work tree too, which the tree comparison judges, or that names its paths elsewhere.
 */
function gitIndexResets(git: GitInvocation, invocation: ParsedInvocation): Readonly<{ pathspecs: readonly GitStagingPathspec[]; force: boolean; whole: boolean; tracked: GitStagedListing }> | undefined {
    if (git.args.some(arg => /^--(?:pathspec-from-file|patch)/.test(arg) || arg === '-p')) return undefined
    const whole = (against: string): GitStagingPathspec => ({ spelled: ':/', listing: { against } })
    const pathspecs: GitStagingPathspec[] = []
    if (git.verb === 'restore') {
        const staged = git.args.some(arg => arg === '--staged' || /^-[a-zA-Z]*S/.test(arg) && !arg.startsWith('--'))
        const worktree = git.args.some(arg => arg === '--worktree' || /^-[a-zA-Z]*W/.test(arg) && !arg.startsWith('--'))
        if (!staged || worktree) return undefined
        const at = git.args.findIndex(arg => arg === '-s' || arg === '--source')
        const source = at >= 0 ? git.args[at + 1] : git.args.find(arg => arg.startsWith('--source='))?.slice('--source='.length)
        for (const spelled of gitOperands(git.args, ['-s', '--source', '--conflict'])) pathspecs.push(gitPathspec(git, invocation, spelled, { against: source ?? 'HEAD' }))
    } else {
        if (git.args.some(arg => /^--(?:soft|hard|merge|keep)$/.test(arg))) return undefined
        const end = git.args.indexOf('--')
        const before = gitOperands(end < 0 ? git.args : git.args.slice(0, end), [])
        if (end >= 0) {
            if (before.length > 1) return undefined
            const after = git.args.slice(end + 1)
            const revision = before[0] ?? 'HEAD'
            pathspecs.push(...after.length ? after.map(spelled => gitPathspec(git, invocation, spelled, { against: revision })) : [whole(revision)])
        } else if (!before.length) pathspecs.push(whole('HEAD'))
        else {
            pathspecs.push(...before.map(spelled => gitPathspec(git, invocation, spelled, { against: 'HEAD' })))
            pathspecs.push(...before.length > 1 ? before.slice(1).map(spelled => gitPathspec(git, invocation, spelled, { against: before[0]! })) : [whole(before[0]!)])
        }
    }
    return pathspecs.length ? { pathspecs, force: false, whole: false, tracked: { against: 'HEAD' } } : undefined
}

function gitPrintsContent(git: GitInvocation | undefined): boolean {
    return git !== undefined && (GIT_CONTENT_VERBS.has(git.verb) || git.verb === 'stash' && git.args[0] === 'show')
}

/** The `-c` keys before a Git verb, the pagers and editors they set, and whether any other global option than `-C` and paging appears. */
function gitGlobalOptions(argv: readonly string[]): { readonly keys: readonly string[]; readonly terminal: readonly string[]; readonly other: boolean } {
    const keys: string[] = []
    const terminal: string[] = []
    let other = false
    for (let index = 0; index < argv.length && argv[index]!.startsWith('-'); index++) {
        const option = argv[index]!
        if (option === '--') break
        if (option === '-C') index++
        else if (option === '-c') { const value = argv[++index]; if (value === undefined) { other = true; continue }
            const key = value.split('=')[0]!
            keys.push(key)
            if (GIT_TERMINAL_KEY.test(key)) terminal.push(value.slice(key.length + 1))
        }
        else if (GIT_PRINTS_ONLY.has(option)) break
        else if (!GIT_PLAIN_OPTIONS.has(option)) other = true
    }
    return { keys, terminal, other }
}

/**
 * How many leading words launch cockpit when the invocation names it as the program it runs: `cockpit`,
 * a path to `cockpit` or `cockpit.mjs`, `node` given such a path, or `npx --no cockpit`; undefined for
 * any other invocation. The spelling is enough: whatever it starts runs as any program the guard
 * cannot read does, so it decides only which words are cockpit's own.
 */
export function cockpitLaunch(invocation: Pick<ParsedInvocation, 'executable' | 'argv'>): number | undefined {
    const prefix = invocation.executable === null ? undefined : cockpitLauncherPrefix(invocation.executable, invocation.argv)
    if (prefix === undefined) return undefined
    return ['cockpit', 'cockpit.mjs'].includes(fold(posix.basename(prefix === 0 ? invocation.executable! : invocation.argv[prefix - 1]!))) ? prefix : undefined
}

const DIRECTORY_OPTION_PROGRAMS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'make', 'git'])
const DIRECTORY_OPTIONS = new Set(['--prefix', '-C', '--dir', '--cwd', '--directory'])
/** Whether `argv[0]` is a script of the repository's own, whose later words are its arguments; one from a package may be a launcher. */
function runsOwnScript({ executable, argv: [script] }: ParsedInvocation): boolean {
    return executable !== null && namesInterpreter(executable) && script !== undefined && /^[^-].*\.(?:[cm]?[jt]s|py|rb|sh)$/.test(script)
        && !fold(script).split('/').some(part => part === 'node_modules' || /^(?:npm|npx|pnpm|yarn|bun)/.test(part))
}
/** Whether `argv[at]` is the directory `npm --prefix`, `make -C` and the like work in, which is no program. */
function namesDirectory({ executable, argv }: ParsedInvocation, at: number): boolean {
    const [option, value] = argv[at]!.split('=', 2)
    return DIRECTORY_OPTION_PROGRAMS.has(posix.basename(executable ?? ''))
        && (DIRECTORY_OPTIONS.has(argv[at - 1] ?? '') || value !== undefined && option!.startsWith('--') && DIRECTORY_OPTIONS.has(option!))
}
/**
 * Whether an invocation names the cockpit CLI, however it is launched: by name, or by any path that
 * leads into one of `packages`, the installed package's directories, however it is spelled.
 */
export function cockpitShaped(invocation: ParsedInvocation, packages: readonly string[]): boolean {
    const installed = packages.map(fold)
    const ownScript = runsOwnScript(invocation)
    const isProgram = (word: string, at: number) => !word.endsWith('/') && ['cockpit', 'cockpit.mjs'].includes(fold(posix.basename(word)))
        && !(ownScript && at > 0 && word === 'cockpit') && !(at >= 0 && namesDirectory(invocation, at))
    // Any word: launchers take options before the program (`pnpm --silent exec cockpit`, `node --no-warnings
    // …/cockpit.mjs`), and sync writes `cockpit:*` package scripts that run it by name. A path is resolved and
    // folded, so `@b00dea/./cockpit`, `@B00DEA/cockpit` and `cockpit/dist/cli.js` from `node_modules/@b00dea` count.
    return [invocation.executable ?? '', ...invocation.argv].some((word, index) => isProgram(word, index - 1)
        || word.includes('@b00dea/cockpit') || word.startsWith('cockpit:')
        || [word, word.slice(word.indexOf('=') + 1)].some(path => path.includes('/') && installed.some(directory => within(fold(posix.resolve(invocation.cwd, path)), directory))))
}

// Commands that print a credential without naming a file. Matched by their leading words, after
// Git's own global options.
const CREDENTIAL_PRINTERS: ReadonlyArray<readonly string[]> = [['gh', 'auth', 'token'], ['gh', 'auth', 'git-credential'],
    ['aws', 'configure', 'export-credentials'], ['aws', 'sts', 'get-session-token'], ['aws', 'sts', 'assume-role'], ['aws', 'sts', 'assume-role-with-web-identity'],
    ['aws', 'sts', 'assume-role-with-saml'], ['aws', 'sts', 'get-federation-token'], ['aws', 'sso', 'get-role-credentials'], ['aws', 'ecr', 'get-login-password'],
    ['gcloud', 'auth', 'print-access-token'], ['gcloud', 'auth', 'print-identity-token'], ['gcloud', 'auth', 'application-default', 'print-access-token'],
    ['gcloud', 'config', 'config-helper'], ['az', 'account', 'get-access-token'],
    ['op', 'read'], ['op', 'item', 'get'], ['pass', 'show'], ['docker', 'compose', 'config'], ['docker-compose', 'config']]

/** Whether a `git config` invocation reads exactly one remote's URL, from the repository's own configuration. */
function readsRemoteUrlKey(git: GitInvocation): boolean {
    const args = git.args[0] === 'get' ? git.args.slice(1) : git.args
    const keys = args.filter(arg => !arg.startsWith('-'))
    return git.verb === 'config' && keys.length === 1 && /^remote\..+\.(?:url|pushurl)$/i.test(keys[0]!) && args.every(arg => !arg.startsWith('-') || ['--get', '--get-all', '--all', '--local'].includes(arg))
}

/** Whether an invocation prints a remote URL Git has configured: `git remote -v`, `show` or `get-url`, `git ls-remote --get-url` or `git config --get remote.<name>.url`. */
export function printsRemoteUrl(git: GitInvocation | undefined): boolean {
    // Git takes any unambiguous prefix of a long option: `--verb` is --verbose and `--g` is --get-url.
    return git !== undefined && readsRemoteUrlKey(git) || git?.verb === 'remote' && (['get-url', 'show'].includes(git.args[0] ?? '') || git.args.some(word => /^-v+$/.test(word) || abbreviates(word, '--verbose', 3)))
        || git?.verb === 'ls-remote' && git.args.some(word => abbreviates(word, '--get-url', 3))
}

/** Whether an invocation prints a credential without naming a file. */
function printsCredential(invocation: ParsedInvocation, git: GitInvocation | undefined): boolean {
    if (invocation.executable === null) return false
    const words = git ? ['git', git.verb, ...git.args] : [posix.basename(invocation.executable), ...invocation.argv]
    if (CREDENTIAL_PRINTERS.some(prefix => prefix.every((word, index) => words[index] === word))) return true
    const [program, first, second, ...rest] = words
    // Git's credential helpers, `git credential` and its `git-credential-*` programs, print what they store, as Docker's do.
    if (program === 'git' && first?.startsWith('credential') || /^(?:git|docker)-credential(?:-|$)/.test(program ?? '')) return true
    // `git var -l` prints every configuration value, remote URLs and http headers included.
    if (program === 'git' && first === 'var' && [second, ...rest].includes('-l')) return true
    if (program === 'gh' && first === 'auth' && second === 'status') return rest.some(word => word === '--show-token' || /^-[a-zA-Z]*t/.test(word))
    if (program === 'kubectl' && first === 'config' && second === 'view') return rest.some(word => word === '--raw' || word === '--flatten')
    // `docker compose config` interpolates the environment files it reads.
    if (program === 'docker' && first === 'compose' && invocation.argv.includes('config')) return true
    // Reading a named setting prints it; only the names that hold a secret are refused.
    if (program === 'aws' && first === 'configure' && second === 'get') return rest.some(word => /secret|token|session/i.test(word))
    if (program === 'npm' && first === 'config' && second === 'get') return rest.some(word => /_auth|_password|token/i.test(word))
    // `-g` prints the attributes and the password, `-w` the password alone, also bundled as `-gw` or `-ga`.
    return program === 'security' && /^find-(?:generic|internet)-password$/.test(first ?? '') && [second, ...rest].some(word => word !== undefined && /^-[a-zA-Z]*[gw]/.test(word))
}

/**
 * Whether a call only hands gh's token to the gh commands after it, as `export GH_TOKEN=$(gh auth token)` does: gh reads the
 * variable itself, so nothing else in the call names it, and nothing turns on tracing, which would print the assignment.
 */
function handsGhToken(invocation: ParsedInvocation, invocations: readonly ParsedInvocation[]): boolean {
    const name = invocation.capturedAs
    if (name !== 'GH_TOKEN' && name !== 'GITHUB_TOKEN' || invocation.executable !== 'gh' || invocation.argv[0] !== 'auth' || invocation.argv[1] !== 'token') return false
    return invocations.every(item => !item.words.some(word => word.value.includes(name) && !word.value.startsWith(`${name}=$(gh auth token`) || /xtrace|BASH_XTRACEFD|SHELLOPTS/i.test(word.value) || word.name !== undefined && /^(?:SHELLOPTS|BASH_ENV|BASH_XTRACEFD|PS4)$/.test(word.name))
        && !(item.executable !== null && ['set', 'setopt', 'trap', 'source', '.', 'eval'].includes(item.executable) && item.argv.some(arg => item.executable !== 'set' || /^-[a-z]*[xvk]/.test(arg) || arg === '-o')))
}

// A live payment secret or restricted key, as the payment processor issues it: a pasted one lands in shell
// history and transcripts. Test keys of the same shape reach only test data.
const liveKeyDenial: GuardDecision = Object.freeze({ decision: 'deny', rule: 'secrets', reason: 'Refusing a live secret key written into the command: a command line lands in shell history and agent transcripts. Read the key from the environment the process runs with, for example through `varlock run -- <command>`, and never paste it.' })
const LIVE_SECRET_KEY = /(?<![A-Za-z0-9])[sr]k_live_([A-Za-z0-9]{24,})/g
// A body of one repeated character, such as all zeros, is a placeholder in docs and fixtures, never an issued key.
const holdsLiveKey = (text: string) => [...text.matchAll(LIVE_SECRET_KEY)].some(match => !/^(.)\1*$/.test(match[1]!))

// Names a glob is tried against: a pattern that can match one of them may reach a secret.
// Programs whose arguments or standard-input heredoc can be code.
const INLINE_CODE = /^(?:python[\d.]*|node|nodejs|ruby|perl|php|deno|bun|tsx|osascript|[gmn]?awk|bash|sh|zsh)$/
/** The code an interpreter runs from its own words: a `-c`, `-e`, `-p`, `-r` or `--eval` value, an awk program, or a heredoc. */
function inlineCode(invocation: ParsedInvocation): readonly string[] {
    const name = posix.basename(invocation.executable ?? '')
    if (!INLINE_CODE.test(name)) return []
    const argv = invocation.argv
    const valued = argv.flatMap((arg, at) => /^(?:-[a-zA-Z]*[ceEpr]|--eval|--print|--command)$/.test(arg) && at + 1 < argv.length ? [argv[at + 1]!] : [])
    const program = /awk$/.test(name) && !argv.some(arg => /^-[a-zA-Z]*f/.test(arg)) ? argv.filter(arg => !arg.startsWith('-')).slice(0, 1) : []
    const codes = [...valued, ...program.map(withoutAwkPattern), ...invocation.words.filter(word => word.role === 'heredoc-body').map(word => word.value)]
    return /^(?:bash|sh|zsh)$/.test(name) ? codes : codes.map(withoutKeyFields)
}
/**
 * An awk program without the regular expressions of its leading pattern, which only select lines, where the rest of it
 * opens no file, runs no command and changes no operand, so nothing can use a name they match; otherwise the whole program.
 */
function withoutAwkPattern(program: string): string {
    const rest = program.replace(/^\s*!?\s*\/(?:[^/\\\n]|\\[^\n])*\/(?:\s*,\s*!?\s*\/(?:[^/\\\n]|\\[^\n])*\/)?/, '')
    return /[<>|@]|getline|system|ARG[VC]|ENVIRON/.test(rest) ? program : rest
}
// `row.key`, `rows[0].key` and `find(x)?.key` read a field in a program, though `.key` ends a key file's name: dropped where
// what comes before can only start an expression, so a quoted name and a command line's word, `cat server.key`, stay.
const withoutKeyFields = (code: string) => code.replace(/([\])?])\.key\b(?![\w'"`/.-])/g, '$1')
    .replace(/((?:^|[([{,;=:+!]|=>|&&|\|\||\b(?:return|await|typeof|and|or|not|if|else|yield))\s*(?<![\w'"`])[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\.key\b(?![\w'"`/.-])/gm, '$1')
/**
 * Whether the word at `position` is a program Node, Bun or Python runs, with only options before it, since a script takes
 * its own `-p` or `-c`. Another interpreter's `-p`, or `node -c`, takes a file.
 */
function programText(invocation: ParsedInvocation, position: number): boolean {
    if (invocation.argv.slice(0, position).some(arg => !arg.startsWith('-') || arg === '--')) return false
    const name = posix.basename(invocation.executable ?? '')
    const option = invocation.argv[position - 1] ?? ''
    return /^(?:node|nodejs|bun)$/.test(name) ? /^(?:-e|-p|-pe|--eval|--print)$/.test(option) : /^python[\d.]*$/.test(name) && /^-[bBdEiIOPqsSuvx]*c$/.test(option)
}
// A shell glob as a pattern for one path component. A bracket expression stands for any one character: the shells
// read `[!a]`, `[[:alpha:]]` and a `]` first in the set, `[]s]`, in ways a regular expression does not.
const globPattern = (component: string) => new RegExp(`^${component.split(/(\*+|\?|\[[!^]?\]?(?:\[:[a-z]+:\]|[^\]])*\])/).map((part, at) => at % 2
    ? part.startsWith('*') ? '.*' : '.' : part.replace(/[.+^${}()|\\[\]]/g, '\\$&')).join('')}$`)
const SECRET_SAMPLES = ['.env', '.env.local', '.env.production', '.secrets', 'id_rsa', 'id_ed25519', 'credentials', 'server.pem', 'server.key', '.npmrc', '.netrc',
    '.pgpass', 'auth.json', 'hosts.yml', '.git-credentials', '.vault-token']

// A variable name read as words split at `_`: any of these words marks it as a secret, and so does a
// name holding a password, token or secret anywhere (`PGPASSWORD`). A connection string (`*_DSN`,
// `*_URI`) carries its password. `PATH`, `PWD`, `KEYWORD` and `SSH_AUTH_SOCK` stay readable.
const SECRET_NAME_WORDS = new Set(['TOKEN', 'SECRET', 'SECRETS', 'PASSWORD', 'PASSWD', 'PASS', 'PAT', 'KEY', 'APIKEY', 'CREDENTIAL', 'CREDENTIALS', 'PRIVATE', 'PWD', 'DSN', 'URI'])
const secretVariable = (name: string) => {
    const upper = name.toUpperCase()
    return upper === 'DATABASE_URL' || /PASSWORD|PASSWD|TOKEN|SECRET/.test(upper) || !['PWD', 'OLDPWD'].includes(upper) && upper.split('_').some(word => SECRET_NAME_WORDS.has(word))
}

/** Whether an invocation prints the environment or a secret-named variable. */
// jq's `env` builtin and `$ENV`, not a field or a file name that holds the word, such as `.env.schema`.
const JQ_ENVIRONMENT = /(?<![\w.$-])env\b|\$ENV\b/
// A jq filter's code: string literals are text, as `test("local|env")` searches for the word, so they are
// dropped, except the `\(…)` interpolations they hold, which are code and may read `env`.
function jqCode(filter: string): string {
    let code = ''
    let inString = false
    const depths: number[] = []
    for (let at = 0; at < filter.length; at++) {
        const char = filter[at]!
        if (inString) {
            if (char === '\\' && filter[at + 1] === '(') { depths.push(0); inString = false; code += ' '; at++ }
            else if (char === '\\') at++
            else if (char === '"') { inString = false; code += ' ' }
            continue
        }
        // A comment's text stays as code, so a quote in it opens no string that would hide what follows.
        if (char === '#') {
            const end = filter.indexOf('\n', at)
            code += end < 0 ? filter.slice(at) : filter.slice(at, end)
            at = end < 0 ? filter.length : end - 1
            continue
        }
        if (char === '"') { inString = true; code += ' '; continue }
        if (depths.length && char === '(') depths[depths.length - 1]!++
        if (depths.length && char === ')') {
            if (depths.at(-1) === 0) { depths.pop(); inString = true; code += ' '; continue }
            depths[depths.length - 1]!--
        }
        code += char
    }
    return code
}
const readsJqEnvironment = (filter: string) => JQ_ENVIRONMENT.test(jqCode(filter))
/**
 * Whether Varlock prints resolved values in clear: `printenv`, `reveal`, `load` in a machine format without `--agent`, a
 * plaintext `freeze`, and `run` with its masking switched off. `run` masks what its command prints, and the other commands
 * print names, sources and masked values.
 */
function varlockPrintsValues(invocation: ParsedInvocation): boolean {
    const masking = '_VARLOCK_REDACT_STDOUT'
    if (invocation.words.some(({ name, value }) => name === masking ? !/^(?:1|true)$/i.test(value) : value.startsWith(`${masking}=`) && !/=(?:1|true)$/i.test(value))) return true
    if (posix.basename(invocation.executable ?? '') !== 'varlock') return false
    const own = invocation.argv.slice(0, varlockRun(invocation.argv) ?? invocation.argv.length)
    if (own.some(arg => arg === '--help' || arg === '-h')) return false
    if (own.includes('run')) return own.some(arg => /^--no-redact-stdout/.test(arg))
    if (own.includes('load')) return !own.includes('--agent') && own.some((arg, at) => /^(?:-f|--format)$/.test(arg) ? own[at + 1] !== 'pretty' : /^(?:-f|--format=)(?!=?pretty$)/.test(arg))
    return own.includes('printenv') || own.includes('reveal') || own.includes('--allow-plaintext')
}
function dumpsEnvironment(invocation: ParsedInvocation): boolean {
    const executable = invocation.executable ?? ''
    // A command word holding a slash is a file the shell runs, never a builtin, and one ending in a slash is a directory,
    // which runs nothing: `local/` is not `local`. A path can still name the env or printenv program.
    if (executable.endsWith('/')) return false
    const program = posix.basename(executable)
    const builtin = executable.includes('/') ? undefined : program
    const argv = invocation.argv
    const options = argv.filter(arg => arg.startsWith('-'))
    const names = argv.filter(arg => !arg.startsWith('-'))
    const referenced = (word: string) => [...word.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)].map(match => match[1]!)
    if (program === 'printenv') return names.length === 0 || names.some(secretVariable)
    if (program === 'env' || builtin === 'set') return argv.length === 0
    // Bare, or with only flags that print: `export -p`, `declare -x`, `typeset -p`, `readonly`; and `-p` with a secret's name prints that one.
    if (['export', 'declare', 'typeset', 'readonly', 'local'].includes(builtin ?? '')) return names.length === 0 && options.every(arg => /^-[xprgaAfFi]*$/.test(arg))
        || options.some(arg => /^-[a-zA-Z]*p/.test(arg)) && names.some(secretVariable)
    // npm's built-in `env` script, which yarn and pnpm run as well, prints the whole environment.
    if (['npm', 'yarn', 'pnpm'].includes(program)) return ['run', 'run-script'].includes(argv[0] ?? '') && argv[1] === 'env'
    // `make -p` prints its database, every environment variable included; -C, -f, -I, -j, -l, -o, -W and -E take a value.
    if (program === 'make') return argv.some(arg => arg === '--print-data-base' || /^-[a-zA-Z]+$/.test(arg) && /^[^CfIjloWE]*p/.test(arg.slice(1)))
    if (['awk', 'gawk', 'mawk', 'nawk'].includes(program)) return argv.some(arg => arg.includes('ENVIRON'))
    // A jq filter reads the environment through `env` and `$ENV`, as gh's does with the token in it.
    if (['jq', 'gojq', 'jaq'].includes(program)) return argv.some(readsJqEnvironment)
    // `docker inspect` prints a container's or image's environment unless a format names other fields.
    // A volume, a network and a registry's manifest of an image have none.
    if (program === 'docker' && argv.includes('inspect') && !['volume', 'network', 'manifest', 'imagetools'].includes(argv[argv.indexOf('inspect') - 1] ?? '')) {
        const format = argv.find((arg, at) => ['-f', '--format'].includes(argv[at - 1] ?? '') || /^--format=/.test(arg))
        return format === undefined || /env|\{\{\s*(?:json\s+)?\.\s*\}\}|"config"|\.(?:container)?config\s*\}\}/i.test(format)
    }
    // gh's jq filter reads its own environment, the token included, through `env` and `$ENV`.
    if (program === 'gh') return argv.some((arg, at) => (['-q', '--jq'].includes(argv[at - 1] ?? '') || /^--jq=/.test(arg)) && readsJqEnvironment(arg))
    // BSD `ps e` and macOS `ps -E` print each process's environment.
    // A bare letter cluster is BSD syntax; a word after -o, -p and the like is that option's value.
    if (program === 'ps') return argv.some((arg, at) => /^[A-Za-z]+$/.test(arg) && arg.includes('e') && !/^-[A-Za-z]*[oOpqUuGgtk]$/.test(argv[at - 1] ?? '')
        || /^-[A-Za-z]*E/.test(arg))
    if (['echo', 'printf'].includes(program)) return invocation.words.some(word => word.role === 'argument' && referenced(word.value).some(secretVariable))
    return false
}

// Programs that write their operands, or a destination operand, without the guard modelling which
// one: every operand outside the roots is judged as a write.
const OUTSIDE_WRITERS = new Set(['rsync', 'ditto', 'scp', 'patch', 'uniq', 'split', 'cpio', 'pax', 'sponge', 'zip', 'gzip', 'gunzip', 'bunzip2', 'xz', 'unxz', 'csplit'])
// Git verbs whose operand is a directory or file they create.
const GIT_CREATES = new Set(['clone', 'init', 'worktree', 'bundle'])

/**
 * Local paths an outside writer names: not options, nor for rsync and scp URLs or `host:path` remote spellings. Every
 * other writer, and Git for the path it creates, reads such a word as a local path: `x:/../../elsewhere` is `../elsewhere`.
 */
function writerOperands(invocation: ParsedInvocation, git: GitInvocation | undefined): { readonly cwd: string; readonly paths: readonly string[]; readonly destinations?: readonly string[] } | undefined {
    if (git && GIT_CREATES.has(git.verb)) {
        // A clone's first operand is its source, which may be a remote; the path after it is the one it creates.
        const operands = gitOperands(git.args, git.verb === 'clone' ? ['-b', '--branch', '-o', '--origin', '-u', '--upload-pack', '--template', '-c', '--config', '--depth',
            '--shallow-since', '--shallow-exclude', '--reference', '--reference-if-able', '--separate-git-dir', '-j', '--jobs', '--filter', '--server-option', '--bundle-uri',
            '--ref-format', '--revision'] : git.verb === 'init' ? ['-b', '--initial-branch', '--template', '--separate-git-dir', '--object-format', '--ref-format'] : [])
        // `worktree add -b <branch>` names a branch before the path; `worktree move <worktree> <new-path>` writes its new path,
        // which becomes a checkout of the repository, and so a root, as the path `worktree add` names does.
        const paths = git.verb === 'clone' ? operands.slice(1, 2) : git.verb === 'worktree' ? (operands[0] === 'add' ? gitOperands(git.args.slice(git.args.indexOf('add') + 1), ['-b', '-B', '--reason']).slice(0, 1)
            : operands[0] === 'move' ? gitOperands(git.args.slice(git.args.indexOf('move') + 1), []).slice(1, 2) : [])
            : git.verb === 'bundle' ? (operands[0] === 'create' ? operands.slice(1, 2) : []) : operands.slice(0, 1)
        return { cwd: git.cwd, paths }
    }
    if (invocation.executable === null || !OUTSIDE_WRITERS.has(posix.basename(invocation.executable))) return undefined
    const remote = ['rsync', 'scp'].includes(posix.basename(invocation.executable))
    const elsewhere = (word: string) => remote && (/^[a-z][a-z0-9+.-]*:\/\//i.test(word) || /^[^/]*:/.test(word))
    // scp's options for the connection take a value that is no file it copies.
    const connects = (at: number) => posix.basename(invocation.executable!) === 'scp' && /^-[346ABCOpqRrsTv]*[cDiJloPX]$/.test(invocation.argv[at - 1] ?? '')
    const paths = invocation.argv.filter((word, at) => !word.startsWith('-') && !elsewhere(word) && !connects(at))
    // A copy to another machine only reads what it names here.
    return { cwd: invocation.cwd, paths, destinations: elsewhere(invocation.argv.at(-1) ?? '') ? [] : writerDestinations(posix.basename(invocation.executable), invocation.argv, paths) }
}

/**
 * The operands a writer writes, by its own grammar: a sync or copy's last operand, `uniq`'s output,
 * `zip`'s archive, `split`'s and `csplit`'s prefix, every file a compressor replaces or `sponge`
 * and `patch` rewrite, and the working directory where `patch` reads its targets from the patch or
 * `cpio` extracts members whose names the guard cannot see.
 */
function writerDestinations(name: string, argv: readonly string[], operands: readonly string[]): readonly string[] {
    if (['rsync', 'scp', 'ditto', 'pax'].includes(name)) return operands.length > 1 ? operands.slice(-1) : name === 'pax' && argv.some(arg => /^-[A-Za-z]*r/.test(arg)) ? ['.'] : []
    if (name === 'uniq') return operands.slice(1, 2)
    if (name === 'zip') return operands.slice(0, 1)
    if (name === 'split') return [operands[1] ?? 'x']
    if (name === 'csplit') {
        const prefix = argv.findIndex(arg => arg === '-f' || arg === '--prefix')
        return [prefix >= 0 ? argv[prefix + 1] ?? '.' : 'xx']
    }
    if (name === 'patch') return operands.length ? operands.slice(0, 1) : ['.']
    if (name === 'cpio') return [...operands, ...argv.some(arg => arg === '--extract' || /^-[A-Za-z]*i/.test(arg)) ? ['.'] : []]
    return operands
}

// Options that name a program for Git to run on either side of a transfer.
function gitProgramOption(git: GitInvocation): boolean {
    // A template directory holds hooks the new repository then runs.
    if (['init', 'clone'].includes(git.verb) && git.args.some(arg => /^--template(?:=|$)/.test(arg))) return true
    if (!['fetch', 'pull', 'push', 'send-pack', 'clone', 'ls-remote', 'archive', 'submodule', 'remote'].includes(git.verb)) return false
    return git.args.some(arg => /^--(?:upload-pack|receive-pack|exec)(?:=|$)/.test(arg) || ['clone', 'ls-remote'].includes(git.verb) && arg === '-u')
}

/**
 * Why an assignment is refused, or undefined when it runs. A hook manager's skip variable is `--no-verify` by another
 * name; Git's location variables point it at a repository, index or configuration the guard does not inspect, and so do
 * HOME and XDG_CONFIG_HOME where the assignment reaches a Git command (`reachesGit`), since Git reads its global
 * configuration below them, and so do those and CURL_HOME and WGETRC where one reaches curl or wget (`reachesFetcher`),
 * which read a configuration file there; clearing or setting a session marker hides that an agent runs; and an assignment
 * the guard cannot name may be any of these. Any other variable, HOME for another program and the shell's and terminal
 * multiplexers' among them, runs.
 */
function steers({ name, value }: { readonly name?: string; readonly value: string }, reachesGit: boolean, reachesFetcher = false): Readonly<{ why: string; rule: GuardRuleName }> | undefined {
    if (name === undefined) return { why: 'it sets a variable the guard cannot name. Write the assignment out', rule: 'guard-integrity' }
    if (name === 'SKIP' || /^(?:HUSKY|LEFTHOOK)$/.test(name) && /^(?:0|false)$/i.test(value) || name === 'OVERCOMMIT_DISABLE' && !/^(?:0|false|)$/i.test(value)) {
        return { why: `setting ${name} skips the hooks a commit or push runs, as --no-verify does. Fix what the hook reports instead`, rule: 'hook-bypass' }
    }
    if (/^(?:GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_CONFIG.*|GIT_EXEC_PATH|GIT_COMMON_DIR|GIT_OBJECT_DIRECTORY|GIT_ALTERNATE_.*)$/.test(name)) {
        return { why: `${name} points Git at a repository, index or configuration the guard does not inspect. Run Git from the repository, or with -C <directory>`, rule: 'guard-integrity' }
    }
    if (reachesGit && /^(?:HOME|XDG_CONFIG_HOME)$/.test(name)) return { why: `Git reads its global configuration below ${name}, which can name programs it runs; drop the ${name} override`, rule: 'git-environment' }
    if (reachesFetcher && /^(?:HOME|XDG_CONFIG_HOME|CURL_HOME|WGETRC)$/.test(name)) {
        return { why: `curl and wget read a configuration file through ${name}, which can name where they write, what they send and which hosts they reach; drop the ${name} override, or start curl with -q`, rule: 'guard-integrity' }
    }
    if (/^(?:CLAUDECODE|CODEX_THREAD_ID|OPENCODE)$/.test(name)) return { why: `${name} marks that an agent runs the command. Run it without that assignment`, rule: 'guard-integrity' }
    return undefined
}

// The variables that mark that an agent runs a command.
const SESSION_MARKERS = 'CLAUDECODE|CODEX_THREAD_ID|OPENCODE'
/**
 * Whether a word hands a builtin or wrapper one of `names` to set or remove: bare (`read X`, `env -u X`), attached to an
 * option (`printf -vX`, `env -uX`) or after an option's `=` (`env --unset=X`, any abbreviation getopt takes).
 */
const handsVariable = (names: string) => new RegExp(`^(?:-[A-Za-z]*|--?[\\w-]+=)?(?:${names})(?:[=[+]|$)`)
/**
 * Whether an invocation may set one of `names` in the calling shell: a builtin of bash or zsh handed it, whichever
 * builtin (`read`, `vared`, `print -v`, `zstyle -s`, `sysread` …), since an external program changes none of the shell's
 * variables, or a loop that takes it as its variable.
 */
function assignsVariable(invocation: ParsedInvocation, names: string): boolean {
    const handed = handsVariable(names)
    return setsShellState(invocation) && invocation.argv.some(word => handed.test(word))
        || invocation.words.some(word => word.role === 'definition' && new RegExp(`^(?:${names})$`).test(word.value))
}
// A `${NAME=…}`, `${NAME:=…}` or zsh `${NAME::=…}` expansion assigns a marker.
const SESSION_MARKER_ASSIGNED = new RegExp(`\\$\\{[^}]*(?:${SESSION_MARKERS})(?:\\[[^\\]]*\\])?:{0,2}=`)
// A marker named in text the guard does not read other than read as `$NAME` or `${NAME}`, or assigned by an expansion.
const SESSION_MARKER_NAMED = new RegExp(`(?<![\\w$])(?<!\\$\\{)(?:${SESSION_MARKERS})(?!\\w)|${SESSION_MARKER_ASSIGNED.source}`)

/** The patch files `git apply` or `git am` applies, none for a mode that writes nothing, or null when the targets cannot be read from them. */
function appliedPatches(git: GitInvocation): readonly string[] | null {
    const options = git.args.filter(arg => arg.startsWith('-'))
    if (git.verb === 'am' && options.some(arg => /^--(?:continue|skip|abort|quit|resolved|retry|show-current-patch|allow-empty)/.test(arg))) return []
    if (git.verb === 'apply' && options.some(arg => /^--(?:check|stat|numstat|summary)$/.test(arg)) && !options.some(arg => /^(?:--apply|--index|--cached|--3way|-3)$/.test(arg))) return []
    if (options.some(arg => /^(?:--directory|--unsafe-paths|-p(?!1$))/.test(arg))) return null
    const files = git.args.filter(arg => !arg.startsWith('-'))
    return files.length ? files : null
}

// The letters of pax that take no value, and a cluster of them ending in one that takes the next word (pax(1) on macOS and Linux).
const PAX_FLAGS = '[acdijklnrtuvwzDHLOPXYZ0]'
const PAX_VALUED = new RegExp(`^-${PAX_FLAGS}*[BEGTUbfopsx]$`)

/**
 * The local source trees an archiver, copier or recursive diff reads, or undefined for any other
 * command, and whether it follows a link below them to read what the link names: diff and scp always
 * do (scp(1): "scp follows symbolic links encountered in the tree traversal"), zip unless `-y` stores
 * links as links (zip(1)), rsync with `-L`, `-k` or `--copy-unsafe-links` (rsync(1)). tar's `-h` and
 * `-L` are a form tarWrites does not model, so the command is refused before its sources matter.
 */
function sourceTrees(invocation: ParsedInvocation): { readonly paths: readonly string[]; readonly followsLinks: boolean } | undefined {
    const name = posix.basename(invocation.executable ?? '')
    const local = (word: string) => !/^[a-z][a-z0-9+.-]*:\/\//i.test(word) && !/^[^/]*:/.test(word)
    const operands: string[] = []
    const flags: string[] = []
    const valued = name === 'zip' ? ['-b', '-n', '-t', '-tt', '-P', '-O'] : name === 'diff' ? ['-x', '-X', '-I', '-F', '-L', '-S', '-C', '-U', '-D'] : name === 'rsync' ? ['-e', '--rsh', '--exclude', '--include', '--filter', '-f'] : name === 'scp' ? ['-i', '-o', '-P', '-F', '-c', '-l', '-J', '-S'] : []
    let options = true
    for (let index = 0; index < invocation.argv.length; index++) {
        const arg = invocation.argv[index]!
        if (options && arg === '--') { options = false; continue }
        if (options && arg.startsWith('-')) {
            if (valued.includes(arg) || name === 'scp' && /^-[346ABCOpqRrsTv]+[cDFiJloPSX]$/.test(arg)) { index++; continue }
            flags.push(arg)
            if (name === 'pax' && PAX_VALUED.test(arg)) index++
            continue
        }
        operands.push(arg)
    }
    if (name === 'tar') return { paths: tarWrites(invocation.argv).sources, followsLinks: false }
    // A program find runs on what it finds may read it, through links, whether or not the guard knows the program,
    // unless it prints only facts about the found paths and find's own tests name no secret, as `-name '.env*'` does;
    // a bare `*` names nothing, and a regular expression is not read.
    if (name === 'find') {
        const roots = invocation.argv.slice(0, Math.max(0, invocation.argv.findIndex(arg => arg.startsWith('-') || arg === '!' || arg === '(')))
        const selectsSecret = invocation.argv.some((arg, at) => /^-i?regex$/.test(arg) || /^-i?(?:name|path|wholename)$/.test(arg)
            && (invocation.argv[at + 1] ?? '').split('/').some(component => !/^[*?]*$/.test(component) && SECRET_SAMPLES.some(sample => (arg.startsWith('-i')
                ? globPattern(component.toLowerCase()).test(sample.toLowerCase()) : globPattern(component).test(sample)))))
        const execs = invocation.argv.some((arg, at) => /^-(?:exec|execdir|ok|okdir)$/.test(arg) && invocation.argv.slice(at + 1).some(word => word.includes('{}')))
            && (selectsSecret || !findPrintsOnlyMetadata(invocation.argv))
        return execs ? { paths: roots.length ? roots : ['.'], followsLinks: true } : undefined
    }
    // zip names its archive first; the others name their destination last. A zip flag cluster counts as
    // storing links only when every letter in it is a plain one, so no option word hides a `y`.
    if (name === 'zip') return { paths: operands.slice(1), followsLinks: !flags.some(flag => flag === '--symlinks' || /^-[qrRvyDjX0-9]*y[qrRvyDjX0-9]*$/.test(flag)) }
    if (name === 'rsync') return { paths: operands.slice(0, -1).filter(local),
        followsLinks: flags.some(flag => /^--copy-(?:links|dirlinks|unsafe-links)$/.test(flag) || /^-[a-zA-Z]*[Lk]/.test(flag)) }
    if (['scp', 'ditto'].includes(name)) return { paths: operands.slice(0, -1).filter(local), followsLinks: name === 'scp' }
    // pax archives every operand with `-w` and copies all but the last with `-rw`; otherwise it reads an archive. `-d` takes
    // a folder's own entry without what is below it (pax(1)).
    if (name === 'pax') {
        const set = (letter: string) => flags.some(flag => new RegExp(`^-${PAX_FLAGS}*${letter}`).test(flag))
        return set('w') && !set('d') ? { paths: set('r') ? operands.slice(0, -1) : operands, followsLinks: set('L') } : undefined
    }
    if (name === 'diff') return { paths: operands, followsLinks: true }
    // cp copies a link below a source as a link unless `-L` says to follow it (cp(1) on GNU and macOS); macOS reads `-r`
    // as `-RL` (its cp(1), COMPATIBILITY), and which cp runs is not known, so `-r` follows too.
    if (name === 'cp' && copiesRecursively(invocation.argv)) return { paths: transferOperands('cp', invocation.argv).sources,
        followsLinks: flags.some(flag => flag === '--dereference' || /^-[A-Za-z]*[Lr]/.test(flag)) }
    return undefined
}

// gh commands that publish or change a release, set or delete a secret or variable, or delete or move what the host keeps.
const GH_PUBLISHES = /^(?:release (?:create|upload|edit|delete|delete-asset)|(?:secret|variable) (?:set|delete|remove)|issue (?:delete|transfer)|(?:run|gist|label) delete)$/

/**
 * A `gh api` call's endpoint, method, fields, whether it writes: any method but GET, or a GraphQL mutation or query the
 * guard cannot read, and whether it merges a pull request: a write to its merge endpoint, or a GraphQL query that merges
 * or enables auto-merge, or one the guard cannot read.
 */
function ghApiCall(args: readonly string[]): { readonly endpoint: string; readonly method: string; readonly fields: readonly string[]; readonly writes: boolean; readonly merges: boolean } {
    let method: string | undefined
    let endpoint: string | undefined
    let input = false
    const fields: string[] = []
    for (let index = 0; index < args.length; index++) {
        const arg = args[index]!
        if (arg === '-X' || arg === '--method') method = args[++index]
        else if (/^-X./.test(arg)) method = arg.slice(2)
        else if (arg.startsWith('--method=')) method = arg.slice('--method='.length)
        else if (['-f', '-F', '--field', '--raw-field'].includes(arg)) fields.push(args[++index] ?? '')
        else if (/^-[fF]./.test(arg)) fields.push(arg.slice(2))
        else if (/^--(?:field|raw-field)=/.test(arg)) fields.push(arg.slice(arg.indexOf('=') + 1))
        else if (arg === '--input' || arg.startsWith('--input=')) { input = true; if (arg === '--input') index++ }
        else if (['-H', '--header', '-q', '--jq', '-t', '--template', '--hostname', '--cache', '-p', '--preview'].includes(arg)) index++
        else if (!arg.startsWith('-')) endpoint ??= arg
    }
    const resolved = (method ?? (fields.length || input ? 'POST' : 'GET')).toUpperCase()
    const query = fields.find(field => field.startsWith('query='))
    const unread = input || query === undefined || query.startsWith('query=@')
    const writes = endpoint === 'graphql' ? unread || /\bmutation\b/.test(query!) : !['GET', 'HEAD'].includes(resolved)
    const merges = endpoint === 'graphql' ? unread || /\b(?:mergePullRequest|enablePullRequestAutoMerge)\b/.test(query!)
        : writes && /(?:^|\/)pulls\/[^/]+\/merge\/?(?:[?#]|$)/.test(endpoint ?? '')
    return { endpoint: endpoint ?? '', method: resolved, fields, writes, merges }
}

/** Whether `program` is the command the parser followed `launcher` with: its words end the launcher's. */
function launchedBy(program: ParsedInvocation, launcher: ParsedInvocation): boolean {
    if (program.executable === null || launcher.executable === null) return false
    // yarn and bun run it from the directory their `--cwd` names.
    if (program.cwd !== launcher.cwd && !(/^(?:yarn|yarnpkg|bun|corepack)$/.test(posix.basename(launcher.executable)) && launcher.argv.some(word => /^--cwd(?:=|$)/.test(word)))) return false
    const own = [program.executable, ...program.argv]
    // Corepack takes a version on the package manager it runs, which the parser drops from the program's name.
    const versioned = posix.basename(launcher.executable) === 'corepack'
    const spelled = [launcher.executable, ...launcher.argv.map((word, at) => versioned && at === 0 ? word.replace(/(.)@.*$/, '$1') : word)]
    const ends = (words: readonly string[]) => own.length < words.length && own.every((word, at) => word === words[words.length - own.length + at])
    // npm drops the `--` that ends its options from the program's words.
    const separator = spelled.indexOf('--', spelled.length - own.length)
    return ends(spelled) || separator > 0 && ends(spelled.filter((_, at) => at !== separator))
}

/** The directory a `cd` names without `./`, `../` or `/`, which a shell with CDPATH set may resolve elsewhere. */
function bareDirectory(invocation: ParsedInvocation): string | undefined {
    const word = invocation.executable === null && invocation.words.length === 1 && invocation.words[0]!.role === 'directory' ? invocation.words[0]!.value : undefined
    return word !== undefined && !/^(?:\/|\.\.?(?:\/|$))/.test(word) ? word : undefined
}

/** The shell text after the first `cd` spelling `target`, or the whole text when no spelling the guard reads matches. */
function textAfterCd(text: string, target: string): string {
    for (const phrase of text.matchAll(/(?:^|[\s;&|(`'"])cd\s+(?:--\s+)?/g)) {
        const start = phrase.index + phrase[0].length
        const word = /^(?:[^\s;&|()'"\\]|\\.|'[^']*'|"(?:[^"\\]|\\.)*")+/.exec(text.slice(start))?.[0]
        if (word !== undefined && word.replace(/\\(.)|'([^']*)'|"((?:[^"\\]|\\.)*)"/g, (_, escaped, single, double) => escaped ?? single ?? double.replace(/\\(.)/g, '$1')) === target) {
            return text.slice(start + word.length)
        }
    }
    return text
}

/** Whether a glob segment can match `..`: `?` and `*` match a dot, and a bracket class only when its set holds one. */
function expandsToDots(segment: string): boolean {
    const dot = (body: string) => {
        const negated = /^[!^]/.test(body)
        const set = negated ? body.slice(1) : body
        const holds = set.includes('.') || /\[:(?:punct|print|graph):\]/.test(set) || [...set.matchAll(/(.)-(.)/g)].some(([, from, to]) => from! <= '.' && '.' <= to!)
        return negated !== holds
    }
    const pattern = segment.split(/(\*+|\?|\[[!^]?\]?(?:\[:[a-z]+:\]|[^\]])*\])/).map((part, at) => at % 2 === 0 ? part.replace(/[.+^${}()|\\[\]]/g, '\\$&')
        : part.startsWith('*') ? '.*' : part === '?' ? '.' : dot(part.slice(1, -1)) ? '.' : '(?!)').join('')
    return new RegExp(`^${pattern}$`).test('..')
}

// Parts of the names agent tools, cockpit, Git hooks and direnv load from, folded. A write or removal target an expansion
// builds can splice one back together, as `$(printf .cla)ude` does, past every check that reads names as spelled.
const AGENT_CONTROL_FRAGMENTS = [...new Set(['.claude', '.cockpit', '.codex', '.mcp', 'opencode', 'settings', 'hooks', 'config.toml',
    ...[...NAMED_RUN_CONFIGURATION, ...NAMED_RUN_FILES].filter(name => name !== '.git')])]
/**
 * The first agent control name fragment shell text spells, read as written and with quotes, expansions and the spaces
 * between words taken out, as an expansion splices them. `.git` counts only as a whole name, so a clone URL's `r.git` does not.
 */
function controlFragment(text: string): string | undefined {
    const folded = fold(text)
    const spliced = folded.replace(/[\s'"`$(){}\\]+/g, '')
    return AGENT_CONTROL_FRAGMENTS.find(fragment => folded.includes(fragment) || spliced.includes(fragment)) ?? (/(?<![\w.-])\.git(?![\w.-])/.test(folded) ? '.git' : undefined)
}
// Shell text that writes or removes a target an expansion builds: a redirect to one, or a writer or remover given one.
const EXPANDED_TARGET = [/(?:^|[^<>&\d])\d*>{1,2}\|?\s*["']?[^\s;&|<>'"]*[$`]/, /(?:^|[\s;&|(`])(?:rm|unlink|rmdir|shred|mv|cp|tee|touch|truncate|ln|install|dd|rsync)\s[^;&|\n]*[$`]/]
const expansionTargetReason = (fragment: string) => `the target is built by an expansion, in a call that spells ${shownGuardWord(fragment)}, part of the name of an agent tool's, cockpit's or Git's configuration, which the expansion can splice together. Name the target literally.`

/** Shell text without its single-quoted spans, where `$` and backquotes expand nothing. */
function outsideSingleQuotes(text: string): string {
    let out = ''
    let quote: string | undefined
    for (let at = 0; at < text.length; at++) {
        const character = text[at]!
        if (quote === "'") { if (character === "'") quote = undefined; continue }
        if (character === '\\') { out += text.slice(at, at + 2); at++; continue }
        if (character === "'" && quote !== '"') { quote = "'"; continue }
        if (character === '"') quote = quote === '"' ? undefined : '"'
        out += character
    }
    return out
}

/**
 * The guard's decision for one captured call: allow, deny, or unavailable when its input, policy or evidence is missing.
 * Hard boundaries are independent of grants and are evaluated across the complete capture.
 */
export function evaluateGuard(input: unknown, policy: unknown, inspect: PathInspection): GuardDecision {
    if (!isParsedGuardInput(input)) return unavailable('Guard input is unavailable or was not captured by the invocation parser.')
    const resolved = capturePolicy(policy)
    if (!resolved) return unavailable('Guard policy is incomplete or malformed.')
    // Where a rule a person moved to allow leaves nothing else to say, the call is allowed and names why.
    const settled = (decision: GuardDecision) => settleGuardDecision(decision, resolved.rules, resolved.configPath)
    const ruleAllowed = (rule: GuardRuleName, what: string): GuardDecision => ({ decision: 'allow',
        reason: `${what}, and [guards.rules] ${rule} is "allow" in ${posix.basename(resolved.configPath)}.` })
    if (input.tool.startsWith('mcp__')) {
        if (resolved.mcpAllowedTools === undefined) return unavailable('MCP tool policy is missing from the authenticated guard request.')
        for (const [server, allowed] of Object.entries(resolved.mcpAllowedTools)) {
            const prefix = `mcp__${server}__`
            // Claude Code calls a tool `read.record` by the native name `read_record`, the only name this hook receives.
            if (input.tool.startsWith(prefix) && !allowed.some(tool => input.tool === `${prefix}${tool.replaceAll('.', '_')}`)) {
                return { decision: 'deny', reason: `MCP tool ${shownGuardWord(input.tool)} is outside the exact allowlist for ${server}. Use a listed tool.` }
            }
        }
        return settled({ decision: 'defer', reason: mcpDeferred, rule: 'mcp-tools' }) ?? ruleAllowed('mcp-tools', 'The MCP tool satisfies the declared tool restrictions')
    }
    const absolute = (path: string) => `${resolved.canonicalRoot}/${path}`
    // A word leading into the installed package or a package it loads runs cockpit's own code.
    const cockpitCommand = (invocation: ParsedInvocation) => cockpitShaped(invocation, [...resolved.cockpitPackageDirectories ?? [], ...resolved.executionDirectories])
    // One that runs it, rather than reading or copying what the package holds.
    const launchesCockpit = (invocation: ParsedInvocation) => cockpitCommand(invocation)
        && (['cockpit', 'cockpit.mjs', 'node', 'nodejs', 'npx', 'npm', 'pnpm', 'pnpx', 'yarn', 'bun', 'bunx', 'deno', 'tsx'].includes(posix.basename(invocation.executable ?? '')) || cockpitCommand({ ...invocation, argv: [] }))
    const inRoots = (lexical: string) => resolved.allowedRoots.some(root => within(lexical, root))
    let outside = false
    // Why a merge is left to the agent tool, when the call holds one.
    let mergeDeferred: string | undefined
    const secretRoot = absolute(SECRETS_ROOT)
    const controlFiles = GUARD_CONTROL_FILES.map(absolute)
    const controlDirectories = GUARD_CONTROL_DIRECTORIES.map(absolute)
    const identities = new Map(resolved.protectedIdentities.map((item) => [item.path, item]))
    const identityOf = (path: string) => identities.get(path)!.identity
    const chainOf = (path: string) => { const item = identities.get(path)!; return item.identity === null ? item.ancestors : [...item.ancestors, item.identity] }
    const secretDenial = deny('Refusing mutation or staging below a secrets directory.', 'secrets')
    const instanceDenial = deny('Refusing mutation or staging of a declared environment instance.', 'secrets')
    // Staging a directory, or the whole tree, that Git did not list file by file before the call is judged as everything below it.
    const coveringStageDenial = deny('Refusing to stage a path that contains a secrets directory or a declared environment instance: the guard has no list from Git of the changed files below it, '
        + 'as with `-f`, `git stash -u`, a pipe or an earlier command in the call that writes, so it judges everything below it. Stage the changed files by name instead.', 'secrets')
    const controlDenial = deny('Refusing mutation of the guard, its hook registration or its ownership manifest.', 'guard-integrity')
    const gitMetadataDenial = deny('Refusing direct mutation of Git metadata: its configuration chooses programs that read-only Git commands run.', 'git-environment')
    const readDenial = deny('Refusing to read a declared environment instance or secrets directory into the agent context.', 'secrets')
    // A path `[guards] secret_paths` names is kept from agents as a `.secrets` directory is, at every spelling.
    const secretPaths = (resolved.secretPaths ?? []).map(fold)
    const inSecretPath = (folded: string) => secretPaths.some((path) => within(folded, path))
    const coversSecretPath = (folded: string) => secretPaths.some((path) => within(path, folded))
    const secretPathDenial = deny(`Refusing to read, write, search or stage a path [guards] secret_paths declares secret in ${posix.basename(resolved.configPath)}: it holds data agents are kept from, as an .env file is. Work with the files beside it.`, 'secrets')
    const writePaths = resolved.writePaths ?? []
    // The running agent tool's own directories and workspaces, judged on where a path lands as write paths are.
    const agentHomes = resolved.agentHomes ?? []
    const agentWorkspaces = resolved.agentWorkspaces ?? []
    const agentReadAreas = resolved.agentReadAreas ?? []
    const memoryKeys = new Set((resolved.agentMemoryKeys ?? []).map(fold))
    const agentHomeOf = (path: string) => agentHomes.find(home => within(path, home.path))
    // The scratchpad and the session's own files lie in a temporary directory, so the deepest area holding a path says what
    // the agent may do there. A read area is matched folded: it only ever takes away.
    const agentAreas = [...agentWorkspaces.map(({ path }) => ({ path, workspace: true })), ...agentReadAreas.map(path => ({ path, workspace: false }))]
        .sort((a, b) => b.path.length - a.path.length)
    const agentAreaOf = (path: string) => agentAreas.find(area => area.workspace ? within(path, area.path) : within(fold(path), fold(area.path)))
    const agentWorkspaceOf = (path: string) => { const area = agentAreaOf(path); return area?.workspace ? area : undefined }
    // Set while the invocation being judged makes or moves a link, moves a file or directory, or leaves a file it names executable.
    let linking = false
    let moving = false
    let settingExecutable = false
    const nestedConfigurationDenial = deny('Refusing to write an agent tool\'s settings, hooks or MCP configuration (.claude/settings*.json, .claude/hooks, .mcp.json, .codex/config.toml or hooks.json, opencode.json, .opencode/plugins) at any depth: a session started in that directory loads it, and it can switch the guard off or start code there. Leave it as it is.', 'guard-integrity')
    // A sibling repository's own agent settings are its team's content, which a person may open to agents. The cockpit's, in
    // every checkout of its repository, register the guard, and stay fixed.
    const cockpitCheckouts = [resolved.canonicalRoot, ...(resolved.checkoutGroups ?? []).filter(group => group.includes(resolved.canonicalRoot)).flat()].map(fold)
    const siblingRoots = resolved.allowedRoots.map(fold).filter(root => !cockpitCheckouts.includes(root))
    const siblingSettings = (folded: string, covering = false) => nestedAgentConfiguration(folded, covering) && !guardScriptLocation(folded) && !generatedAgentControl(folded, covering)
        && !folded.split('/').some(part => part === '.git' || part === '.secrets') && !dotenvName(posix.basename(folded)) && !inSecretPath(folded) && !coversSecretPath(folded)
        && !resolved.instances.some(item => within(folded, fold(item.path)) || within(fold(item.path), folded))
        && siblingRoots.some(root => within(folded, root)) && !cockpitCheckouts.some(root => root.length > (siblingRoots.filter(sibling => within(folded, sibling)).sort((a, b) => b.length - a.length)[0]?.length ?? 0) && within(folded, root))
    const settingsDenial = (folded: string): GuardDecision => siblingSettings(folded) ? { ...nestedConfigurationDenial, rule: 'agent-settings' } : nestedConfigurationDenial
    const removalText = 'Refusing to remove or move an agent tool\'s settings, hooks or MCP configuration, or a guard script or .cockpit directory, at any depth: a session started there would run without the guard. Leave them in place.'
    const configurationRemovalDenial = deny(removalText, 'guard-integrity')
    const guardScriptDenial = deny('Refusing to write a path below .cockpit/guards, or a directory named .cockpit: cockpit sync writes the guard script there, and a Codex session runs the one it finds above it. Agents never write one.', 'guard-integrity')
    const generatedControlDenial = deny('Refusing to write, remove or move what cockpit generates in a checkout: anything below a .cockpit directory, .cursor/mcp.json, .cursor/cli.json or .grok/config.toml. Agent tools start those MCP servers and read those permissions, and only cockpit sync writes them. Leave them as they are; to regenerate them, run `./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml>`.', 'guard-integrity')
    // Guard files a call stages, as spelled, which only a person stages unless sync recorded them.
    const stagedControls: string[] = []
    const stagedControlDenial = deny('Refusing to stage a guard file.', 'guard-integrity')
    // A file with another hard link is the same file under a name the guard may not protect: writing it
    // writes that one too, the guard's own code or a control included, however each name is spelled.
    const hardLinkDenial = deny('Refusing to write a file that has another hard link: the write changes every name of the file, and the guard cannot see the others. Write a new file instead.', 'guard-integrity')
    // The invocation being judged writes files whose names it chooses itself, such as an extraction or a clone.
    let unseenMembers = false
    // The new directory of a `git worktree add` beside the checkout it runs in, alone in its call, which the invocation
    // being judged creates.
    let siblingWorktree: string | undefined
    // A path spelled through /System/Volumes/Data or /Volumes reaches the cockpit or a write path
    // under a name every rule here compares against the plain spelling, so it is refused rather than judged twice.
    const aliasedLocation = (lexical: string) => {
        const stripped = guardFirmlinkStripped(lexical)
        if (stripped === lexical) return false
        const folded = fold(stripped)
        return [...resolved.allowedRoots, ...writePaths, ...resolved.secretPaths ?? [],
            ...agentHomes.map(home => home.path), ...agentWorkspaces.map(area => area.path)]
            .some((path) => within(folded, fold(path)))
    }
    const aliasDenial = (path: string) => deny(`Refusing ${shownGuardWord(path)}: it names the cockpit or a write path through /System/Volumes/Data or /Volumes, a second spelling the guard does not judge. Name the path from /, as the cockpit does.`, 'guard-integrity')
    const templates = new Set(resolved.templates.map(fold))
    // Documentation by its name or by the configuration; the guard checks spellings it was given, folded.
    const documentation = (folded: string) => templates.has(folded) || documentsDotenv(posix.basename(folded))
    // An undeclared `.env` or `.env.*` file is where a product keeps the values its schema names, so
    // no tool reads or writes one by default: the guard only asked for `cat .env` and allowed an edit.
    const dotenvSecret = (folded: string) => dotenvName(posix.basename(folded)) && !templates.has(folded)
    const dotenvDenial = deny('Refusing to read or write an environment file: `.env` and `.env.*` hold secrets unless named .env.example, .env.sample, .env.template or .env.schema, or declared as a template. '
        + 'Run the process that needs its values with `varlock run --path <file> -- <command>`, or a declared project command or script that wraps Varlock. List variable names with `./node_modules/@b00dea/cockpit/bin/cockpit.mjs env keys --config <your cockpit.toml>`.', 'secrets')
    const manifestPath = absolute(GUARD_CONTROL_FILES[1])
    // cockpit.toml is not here: the guard judges calls under the configuration last synced whatever state the file is in.
    const structural = [manifestPath]
    const structuralDenial = deny(`Refusing to delete, rename, truncate, relink or make unreadable ${GUARD_CONTROL_FILES[1]}: every later guarded call reads it, so losing it stops every later call.`, 'guard-integrity')
    const executionDenial = deny('Refusing to change the installed cockpit, a node_modules/.bin directory or a command search path directory: code there runs as the guard or in place of a permitted command. To refresh dependencies, reinstall with your package manager\'s clean install instead of removing node_modules.', 'guard-integrity')
    const linkDenial = deny('Refusing to link to a secrets directory, a declared environment instance, a guard control, the installed cockpit or the Node the guard runs: the link would reach it under a name the guard does not protect.', 'guard-integrity')
    // The guard admits `npx --no cockpit` only from a root without an .npmrc, but checks that before
    // the command runs: `printf … > .npmrc && npx --no cockpit …` planted one in between.
    const npmrcDenial = deny('Refusing to write an .npmrc inside the configured roots: npm applies it to `npx --no cockpit`, and its script-shell or node-options would run other code as the cockpit launcher the guard trusts. Pass the setting on the command line instead.', 'guard-integrity')
    // The guard authenticates only its entry point, so every module it loads is as much a control as
    // its hook registration; an edited adapter once turned every hard denial into an allow.
    const installedDirectories = resolved.executionDirectories.map(fold)
    // Code the guard does not read may write as well as read what it names, so naming installed code there is refused
    // with the plain spellings that do the same reads.
    const unreadInstalledCodeDenial = deny('Refusing code the guard does not read, such as a command held in a variable or inline script, that names the installed cockpit, a node_modules/.bin directory or a command search path directory: the guard cannot tell whether it changes code there. Run cockpit as a plain command (npx --no cockpit <command>), get its version with npx --no -- cockpit --version, and read a file there with a plain command such as cat, head or rg.', 'guard-integrity')
    const installedCode = (folded: string, covering: boolean) => installedDirectories.some((directory) => within(folded, directory) || covering && within(directory, folded))
    const binDirectories = resolved.allowedRoots.map((root) => fold(`${root}/node_modules/.bin`))
    const searchDirectories = resolved.searchDirectories.map(fold)
    // A file runs from a search path directory only as its direct child, which shadows a permitted command.
    const executes = (folded: string, covering: boolean) => installedCode(folded, covering) || binDirectories.some((directory) => within(folded, directory))
        || searchDirectories.some((directory) => folded === directory || posix.dirname(folded) === directory || covering && within(directory, folded))
    const secretFiles = resolved.secretFileIdentities === null ? undefined : new Set(resolved.secretFileIdentities)
    // A hard link to a secrets file shares its identity under a spelling no normalisation equates.
    const secretFile = (evidence: JsonSnapshotObject) => evidence.identity !== null && secretFiles?.has(evidence.identity as string) === true
    let authorityUnavailable: GuardDecision | undefined
    let hardDeny: GuardDecision | undefined
    // Denials a person moved to approve or ask, and calls `[[guards.ask]]` names: the call is left to the agent tool, or
    // put to the person, unless something still refuses it.
    const approvals: GuardDecision[] = []
    const opens = (action: GuardRuleAction) => action === 'approve' || action === 'ask'
    // Asking the person outranks leaving the call to the tool, which may run it unprompted.
    const settledApproval = () => { const rows = approvals.flatMap(item => settled(item) ?? []); return rows.find(item => item.decision === 'ask') ?? rows[0] }
    // The action a denial takes under the person's rules; one a person declared, or without a rule, denies.
    const actionOf = (decision: GuardDecision) => decision.rule === undefined ? 'deny' : guardRuleAction(decision.rule, resolved.rules)
    // The first denial that still refuses, else the first a person is asked about, else the first moved to approve: a rule moved to allow
    // never hides another the same words break.
    const pick = (decisions: readonly (GuardDecision | undefined)[]) => decisions.find(item => item && actionOf(item) === 'deny')
        ?? decisions.find(item => item && actionOf(item) === 'ask') ?? decisions.find(item => item && actionOf(item) === 'approve')
    const hold = (decision: GuardDecision) => {
        if (decision.decision === 'deny') {
            const action = actionOf(decision)
            if (action === 'deny') hardDeny = decision
            else if (opens(action)) approvals.push(decision)
        }
        else if (decision.decision === 'unavailable' && !authorityUnavailable) authorityUnavailable = decision
    }
    // Each command's first refusal of a form the guard cannot judge safe, as a push whose branch it cannot tell, reported
    // after every hard denial, which names the stronger boundary.
    const refusals = new Map<ParsedInvocation, GuardDecision>()
    // Holds a denial and says whether it still refuses: one a person moved off deny must not skip the checks after it.
    const stops = (decision: GuardDecision) => { hold(decision); return actionOf(decision) === 'deny' }
    const holdRefusal = (invocation: ParsedInvocation, decision: GuardDecision) => {
        const action = actionOf(decision)
        if (opens(action)) approvals.push(decision)
        else if (action === 'deny' && !refusals.has(invocation)) refusals.set(invocation, decision)
    }
    // In the agent tool's own directories only the credential entries and key-file names are credentials; the
    // directory as a whole is not, or the agent could not read back its own memory and tool output.
    const credential = (folded: string) => {
        const home = agentHomes.find(item => within(folded, fold(item.path)))
        if (home) {
            const relative = posix.relative(fold(home.path), folded)
            return relative !== '' && classifyAgentHomeEntry(home.tool, relative)?.kind === 'credential' || credentialName(folded, resolved.homeDirectory)
        }
        if ([...agentWorkspaces.map(area => area.path), ...agentReadAreas].some(area => within(folded, fold(area)))) return credentialName(folded, resolved.homeDirectory)
        return credentialStore(folded, resolved.homeDirectory) || !inRoots(folded) && otherUserCredential(folded, resolved.homeDirectory)
    }
    const credentialDenial = deny('Refusing to read, print or send a credential store: SSH and cloud keys, token files such as ~/.npmrc, ~/.netrc or ~/.codex/auth.json, agent tool and deployment CLI logins, shell histories, and .pem, .p12 or id_* key files hold credentials. Use the tool that owns the credential instead.', 'credential-stores')
    const sshKeyDenial = deny('Refusing an SSH key as the identity of ssh, scp or sftp: a person set [guards.rules] ssh-keys to deny. Use a host the SSH configuration already gives a key.', 'ssh-keys')
    // The keys this call names only as such an identity: ssh reads and prints none of them, so they are judged by that rule alone.
    const sshKeys = new Set((input.sshKeys ?? []).map(fold))
    // One of those keys as split text spells it: `~/.ssh/id_rsa`, or what is left of `$HOME/.ssh/id_rsa` and `${HOME}/.ssh/id_rsa`.
    const namesIdentity = (token: string) => resolved.homeDirectory !== undefined && sshKeys.has(fold(posix.resolve(resolved.homeDirectory, token.replace(/^(?:~|HOME)?\/(?=\.)/, ''))))
    // A directory at or above the home directory, such as `/` in a regular expression or a URL path, names no store itself.
    const home = resolved.homeDirectory === undefined ? undefined : fold(resolved.homeDirectory)
    const namesCredential = (folded: string) => !(home !== undefined && within(home, folded)) && !sshKeys.has(folded) && credential(folded)
    // A name no agent reads, whichever program names it: an environment file, a secrets directory or declared
    // instance, a declared secret path, or a credential store or key file.
    const secretNameDenial = (folded: string): GuardDecision | undefined => dotenvSecret(folded) ? dotenvDenial
        : folded.split('/').includes('.secrets') || resolved.instances.some(item => within(folded, fold(item.path))) ? readDenial
        : inSecretPath(folded) ? secretPathDenial : namesCredential(folded) ? credentialDenial : undefined
    // `${NAME:-word}` and its kin stand for their default word when NAME is unset, so it names what the command may use.
    const defaultWords = (word: string) => [...word.matchAll(/\$\{[A-Za-z_]\w*:?[-=]([^}]*)\}/g)]
        .map(([, value]) => value!.startsWith('~/') && resolved.homeDirectory !== undefined ? resolved.homeDirectory + value!.slice(1) : value!)
    // Words that spell Git skipping its hooks or pushing by force, deleting or to a protected branch, whatever runs them.
    const gitWords = (words: readonly string[]) => { const git = words.findIndex(word => fold(posix.basename(word)) === 'git'); return git < 0 ? [] : words.slice(git + 1) }
    // Every declared branch, which is what holds until a command's repository is known.
    const everyBranch: ProtectedList = { branches: resolved.protectedBranches, unplaced: resolved.repositoryBranches !== undefined }
    // Git's own push rules, without the repository facts a spelled push lacks.
    const spelledPushes = (words: readonly string[], protectedFor: (remote: string | undefined) => ProtectedList = () => everyBranch): readonly GuardDecision[] => {
        const after = gitWords(words)
        const push = after.indexOf('push')
        return push < 0 ? [] : pushDecisions(after.slice(push + 1), protectedFor, undefined, after.slice(0, push).some(word => /^-c|^--config/.test(word)))
    }
    const noVerifyDenial = deny('Refusing --no-verify: it skips the hooks a commit or push runs.', 'hook-bypass')
    // One refusal per rule a spelled push breaks, each worded alike, so a person's rules decide each on its own.
    const spelledPushText = 'Refusing a forced push, a remote branch deletion or a push that names a protected branch.'
    const spelledPushDenials = new Map<GuardRuleName, Readonly<{ spelled: GuardDecision; code: GuardDecision }>>()
    const spelledPushDenial = (rule: GuardRuleName) => {
        const text = rule === 'force-push' ? `${spelledPushText} \`git push --force-with-lease --force-if-includes origin <branch>:<branch>\` replaces a work branch.`
            : rule === 'protected-push' ? protectedReason(spelledPushText, everyBranch) : spelledPushText
        if (!spelledPushDenials.has(rule)) spelledPushDenials.set(rule, { spelled: deny(text, rule),
            code: deny(`${text} The guard reads inline code as one list of words, so to write prose that mentions a push, use your editor's write tool.`, rule) })
        return spelledPushDenials.get(rule)!
    }
    const gitWordsDenials = (words: readonly string[], protectedFor?: (remote: string | undefined) => ProtectedList): readonly GuardDecision[] => [
        ...gitWords(words).includes('--no-verify') ? [noVerifyDenial] : [],
        ...spelledPushes(words, protectedFor).filter(push => push !== uncertainPush).map(push => spelledPushDenial(push.rule!).spelled)]
    // Text the guard does not read as commands, an unreadable shell form or inline interpreter code, is judged by the
    // names it spells: a secret, a credential, a declared host, a guard control or agent setting, the installed cockpit,
    // a forced or protected-branch push, skipped hooks, privilege, and downloaded code piped into an interpreter.
    // A name of a guard control, an agent tool's settings at any depth, or the installed cockpit.
    const controlNameDenial = (folded: string): GuardDecision | undefined =>
        controlFiles.some(path => folded === fold(path)) || controlDirectories.some(path => within(folded, fold(path))) || guardScriptLocation(folded) ? controlDenial
        : nestedAgentConfiguration(folded, false) ? settingsDenial(folded) : generatedAgentControl(folded) ? generatedControlDenial : installedCode(folded, false) ? unreadInstalledCodeDenial : undefined
    // In an agent tool's home only a login or key file is a credential.
    const agentHomeCredential = (folded: string) => credentialName(folded, resolved.homeDirectory)
        || agentHomes.some(item => within(folded, fold(item.path)) && folded !== fold(item.path)
            && classifyAgentHomeEntry(item.tool, posix.relative(fold(item.path), folded))?.kind === 'credential')
    // Whether the literal rest after an expansion names a credential from home. Below an agent tool's home only its login
    // and key files do, as `$PWD/.claude/settings.json` is the cockpit's own; the home directory itself does.
    const restNamesCredential = (run: string): boolean => {
        if (home === undefined) return false
        // `.aws/` names the directory `.aws` does.
        const below = run.replace(/\/+$/, '')
        const directory = AGENT_HOME_DIRECTORIES.find(item => within(fold(below), item))
        return directory !== undefined && fold(below) !== directory ? agentHomeCredential(fold(posix.join(home, below))) : namesCredential(fold(posix.join(home, below)))
    }
    // Every refusal the text spells, in the order they are reported.
    const textDenials = (text: string, cwd: string, code = false, readNames: readonly string[] = []): readonly GuardDecision[] => {
        const found: GuardDecision[] = []
        // How often only a printing command names each word: naming the installed cockpit there changes nothing.
        const printed = new Map<string, number>()
        for (const name of readNames) printed.set(name, (printed.get(name) ?? 0) + 1)
        if (holdsLiveKey(text)) found.push(liveKeyDenial)
        if (resolved.hostedDatabaseHosts.some(host => hostUsed(text, host))) found.push(deny('Refusing executable use of a declared hosted database host.', 'prod-hosts'))
        if (resolved.vendorHosts.some(host => hostUsed(text, host))) found.push(deny('Refusing executable use of a declared vendor host.', 'vendor-hosts'))
        const tokens = text.split(/[^\w./@~+-]+/).filter(Boolean)
        for (const token of tokens) {
            // In shell text the guard does not read, a bare `.key` or `.pem` is a jq field or a file extension, as in
            // `jq '.[] | .key'`, far more often than a file, so only a named key file refuses it.
            if (!code && /^\.(?:pem|p12|pfx|key)$/i.test(token)) continue
            if (namesIdentity(token)) continue
            const lexical = posix.resolve(cwd, token.startsWith('~/') && home !== undefined ? home + token.slice(1) : token)
            const folded = fold(lexical)
            // A path the text reaches outside the roots is the agent tool's to permit, so the call gets no allow answer.
            if (token.includes('/') && !inRoots(lexical) && !sshKeys.has(folded)) outside = true
            const secret = secretNameDenial(folded)
            if (secret) found.push(secret)
            const control = controlNameDenial(folded)
            const uses = control === unreadInstalledCodeDenial ? printed.get(token) ?? 0 : 0
            if (uses > 0) printed.set(token, uses - 1)
            else if (control) found.push(control)
        }
        // Code finds the home directory in more ways than any list of spellings holds (an environment lookup built from
        // pieces, the password database, a saved directory), and a shell cd reaches it through CDPATH, so every bare name
        // is judged from home, read with and without quotes. A slash before a dot name, as in `d+'/.netrc'`, only joins
        // it to what the code found.
        if (home !== undefined) {
            const runs = [...new Set([...tokens, ...text.replace(/['"\\]/g, '').split(/[^\w./@~+-]+/)])]
                .filter(token => token !== '' && (code || !/^\.(?:pem|p12|pfx|key)$/i.test(token)))
                .map(token => /^\/\.[^./]/.test(token) ? token.slice(1) : token).filter(token => !/^[/~.]\./.test(token) && !token.startsWith('/') && !namesIdentity(token))
            // `.aws/`, as `glob('.aws/*')` leaves it, names the directory `.aws` does. A word with no dot or slash is prose, as
            // `library` is, unless it is a key file's name, though a store lies below a directory of that name.
            if (runs.some(run => { const folded = fold(posix.resolve(home, run)); return /[./]/.test(run) ? namesCredential(folded) : credentialName(folded, resolved.homeDirectory) })) found.push(credentialDenial)
        }
        if (fold(text).split(/[^\w./@~+-]+/).some(token => /^(?:sudo|doas|pkexec)$/.test(posix.basename(token)))) found.push(deny('Refusing privilege escalation: sudo, doas and pkexec run as another user. Work without it.', 'privilege-escalation'))
        // Text the guard does not read can clear a session marker in more ways than any list of spellings holds.
        if (SESSION_MARKER_NAMED.test(text)) found.push(deny('Refusing text the guard does not read that names the variable marking the agent\'s session other than to read it: it may remove it, which hides that an agent runs what follows. Run it without naming that variable.', 'guard-integrity'))
        if (/\b(?:curl|wget)\b[^|;&]*\|\s*\(?\s*(?:\S*\/)?(?:sh|bash|zsh|dash|source|\.|python[\d.]*|node|perl|ruby)(?![\w.-])/.test(fold(text))) found.push(deny('Refusing to run downloaded text as code. Download the file into the cockpit, read it, then run it by path.', 'fetched-code'))
        // Words keep `:` and `-`, so `HEAD:main`, `:topic` and `-uf` reach Git's push rules; an assignment's value, `cmd=git`, is a word.
        // Code splits a push across lines, list items and appended flags, so the whole text is one list of words.
        for (const refusal of gitWordsDenials(text.split(/[\s'"`(),[\]=;&|]+/).filter(Boolean))) {
            found.push(code && refusal.rule !== undefined && refusal === spelledPushDenial(refusal.rule).spelled ? spelledPushDenial(refusal.rule).code : refusal)
        }
        return [...new Set(found)]
    }
    // `[[guards.deny]]` matched against text the guard does not read as commands. A rule whose word may stand anywhere
    // after its program looks no further than that command's end, or `delete` in the next one would refuse this one.
    const declaredInText = (text: string) => {
        const words = (part: string) => part.split(/[\s;&|()<>`"'{}]+/).filter(Boolean)
        const whole = [words(text)], commands = text.replace(/\\\n/g, ' ').split(/[\n;&|()`{}]+/).map(words)
        return resolved.declaredDenies.filter(rule => rule.match === 'variable' ? variableSetInText(rule.argv[0]!).test(text) : (rule.containsAny ? commands : whole).some(run => run.some((_, at) => ruleMatchesAt(run, at, rule))))
    }
    // Shell the parser does not read is judged by the words its text spells: a refused name, host or push, or a person's
    // declared deny, and by the commands inside it the guard can read. Nothing else about it is known, so the rest is
    // left to the agent tool's own permissions, except text that may dump the environment or substitute a download,
    // which a readable call refuses but no name in the text gives away.
    if (input.unreadable) {
        // The body of a heredoc that is only data is left out of what is judged, as a file tool's content is; reasons show the whole text.
        const inner = unreadInner(input)
        const judged = inner.judged ?? input.unreadable.text
        const declared = declaredInText(judged)
        const denied = declared.find(rule => !rule.ask)
        const fragment = EXPANDED_TARGET.some(target => target.test(outsideSingleQuotes(judged))) ? controlFragment(judged) : undefined
        const candidates = [...textDenials(judged, input.cwd, false, inner.readNames), ...fragment === undefined ? []
            : [deny(`Refusing a shell form the guard does not read (${input.unreadable.reason}) that writes or removes a path: ${expansionTargetReason(fragment)}`, 'guard-integrity')],
            ...sshKeys.size ? [sshKeyDenial] : []]
        const refusal = candidates.find(item => actionOf(item) === 'deny')
        approvals.push(...candidates.filter(item => opens(actionOf(item))), ...declared.filter(rule => rule.ask).map(declaredDecision))
        // A refusal a person moved to approve leaves the call to the agent tool; one that still denies is returned.
        const refuse = (decision: GuardDecision) => { if (actionOf(decision) === 'deny') return decision; approvals.push(decision); return undefined }
        // Running cockpit beside a form the guard cannot read is refused for the form; name it, so the fix is plain.
        if (refusal === unreadInstalledCodeDenial) return deny(`${refusal.reason} Here it is a form the guard does not read: ${input.unreadable.reason}`, 'guard-integrity')
        if (refusal) return refusal
        if (denied) return declaredDecision(denied)
        // A command the text runs is judged as written: a secret or the root read or archived through eval, a shell's -c,
        // script or xargs names nothing the text check finds. Only a refusal counts, since a run may be prose, such as a
        // heredoc's body, and a path outside the roots is read every day.
        // A run may be prose no command would hold, so a run the guard fails to judge is refused naming its words.
        const judgeRun = (call: (typeof inner.commands)[number], inspector = inspect): GuardDecision => {
            try {
                return evaluateGuard(call, policy, inspector)
            } catch (error) {
                const first = call.status === 'parsed' ? call.invocations[0] : undefined
                return unavailable(`the guard could not judge ${first ? named(first) : 'a command'} in it (${error instanceof Error ? error.message : String(error)})`)
            }
        }
        // A cd inside the form moves the commands after it to where the guard cannot follow them.
        const leaves = inner.commands.some(call => call.status === 'parsed' && call.invocations.some(item => item.executable === null
            && item.words.some(word => word.role === 'directory') && !inRoots(item.cwd)))
        const left = leaves ? refuse(deny(`Refusing a shell form the guard does not read (${input.unreadable.reason}) that changes directory out of the configured roots, where the guard cannot follow the commands after it. Write it as \`cd <dir> && <command>\`.`, 'unproven')) : undefined
        if (left) return left
        // What a command inside leaves to the agent tool still is, where a person's rules allow unread shell itself.
        let held: GuardDecision | undefined
        let deferred: GuardDecision | undefined
        for (const call of inner.commands) {
            if (held) break
            const judged = judgeRun(call)
            if (judged.decision === 'deny' || judged.decision === 'unavailable') held = judged
            else if (judged.decision === 'ask') approvals.push(judged)
            else if (judged.decision === 'defer') deferred ??= judged
        }
        // A path the text only mentions may be a folder, which holds no text to read: outside the roots, where the inspector
        // answers a read for files alone, one is judged as the listing it can be.
        const mentioned: PathInspection = request => {
            const evidence = inspect(request)
            return request.operation === 'read' && (evidence as { status?: unknown }).status === 'unavailable' ? inspect({ ...request, operation: 'list' }) : evidence
        }
        for (const call of inner.reads) {
            if (held) break
            const judged = judgeRun(call, mentioned)
            if (judged.decision === 'deny') held = judged
        }
        if (held?.decision === 'deny') return { decision: 'deny', reason: `${held.reason} It is inside a shell form the guard does not read (${input.unreadable.reason})`, ...held.rule ? { rule: held.rule } : {} }
        const unjudged = held ? refuse(deny(`Refusing a shell form the guard does not read (${input.unreadable.reason}), since ${held.reason} Write it as plain commands.`, 'unproven')) : undefined
        if (unjudged) return unjudged
        // Printing the environment, or running what a download prints, is refused in any form.
        const dumps = /(?:^|[\s;&|(`{])(?:env|printenv|set|(?:export|declare|typeset)\s+-p)\s*(?:$|[;&|)>`}])/m.test(judged)
        const downloads = /[$<]\(\s*(?:curl|wget)\b/m.test(judged)
        const dumpText = `Refusing a shell form the guard does not read (${input.unreadable.reason}) that may print the environment or run a download. Write it as plain commands joined with &&.`
        const dump = pick([dumps ? deny(dumpText, 'env-dump') : undefined, downloads ? deny(dumpText, 'fetched-code') : undefined])
        const dumped = dump ? refuse(dump) : undefined
        if (dumped) return dumped
        const unread = settled({ decision: 'defer', reason: unreadDeferred, rule: 'unread-shell' })
        const approval = settledApproval()
        if (unread?.decision !== 'deny' && approval?.decision === 'ask') return approval
        if (unread) return unread
        if (approval) return approval
        if (deferred) return deferred
        const reaching = outside ? settled({ decision: 'defer', reason: outsideDeferred, rule: 'outside-reach' }) : undefined
        return reaching ?? ruleAllowed('unread-shell', 'The guard does not read this shell form and its words name nothing it refuses')
    }
    // The current branch and where a bare push goes, for the repository at `cwd`, as Git reports them.
    const branchFacts = (cwd: string): BranchFacts | undefined => {
        let evidence: JsonSnapshot | undefined
        try { evidence = snapshotJson(inspect({ path: '.', cwd, operation: 'branch' })) }
        catch { return undefined } // no answer is an unresolved branch, which never allows a rewrite or push that rests on it
        const ref = (value: unknown) => value === null || typeof value === 'string' && /^refs\/[^\s]+$/.test(value)
        return record(evidence) && evidence.status === 'resolved' && evidence.path === cwd && ref(evidence.head) && ref(evidence.push)
            && (evidence.pushDefault === null || typeof evidence.pushDefault === 'string') && typeof evidence.pushRefspecs === 'boolean' && typeof evidence.pullRebase === 'boolean'
            ? { head: evidence.head as string | null, push: evidence.push as string | null, pushDefault: evidence.pushDefault as string | null,
                pushRefspecs: evidence.pushRefspecs, pullRebase: evidence.pullRebase, originAddresses: strings(evidence.originAddresses) ? evidence.originAddresses : undefined } : undefined
    }
    // The branches protected in the repository a Git command acts on: every declared one unless that repository is known.
    const protectedIn = (invocation: ParsedInvocation, git: GitInvocation): ProtectedList => {
        if (!resolved.repositoryBranches || gitGlobalOptions(invocation.argv).other) return everyBranch
        // Outside the roots no one checks that a spelled `..` leaves a link where its text says.
        if (!inRoots(git.cwd) && [...git.directories.map(({ path }) => path), ...invocations.flatMap(call => call.words.filter(word => word.role === 'directory').map(word => word.value))]
            .some(path => path.split('/').includes('..'))) return everyBranch
        let evidence: JsonSnapshot | undefined
        try { evidence = snapshotJson(inspect({ path: '.', cwd: git.cwd, operation: 'repository' })) } catch { return everyBranch } // no answer leaves the repository unknown
        if (!record(evidence) || evidence.status !== 'resolved' || evidence.path !== git.cwd) return everyBranch
        // The answer is from before the call: a repository an earlier command puts at or above the directory is another one.
        // One at the top of a checkout inside the roots cannot be: its own Git files are refused to every command.
        if (!(evidence.top === true && inRoots(git.cwd)) && invocations.slice(0, invocations.indexOf(invocation)).some(placesRepository)) return everyBranch
        const own = resolved.repositoryBranches.find(row => row.repository !== null && row.repository === evidence.directory)
        return own ? { branches: own.branches, unplaced: false } : everyBranch
    }
    // The same for a push, which also acts on the repository its remote is: only `origin`, as Git has it configured, is taken
    // for the checkout's own, and one that is a declared remote of another repository keeps that one's branches too.
    const protectedForPush = (invocation: ParsedInvocation, git: GitInvocation) => (remote: string | undefined): ProtectedList => {
        const own = protectedIn(invocation, git)
        if (!resolved.repositoryBranches || own.unplaced) return own
        const addresses = branchFacts(git.cwd)?.originAddresses
        if (remote !== 'origin' || git.verb !== 'push' || !addresses?.length || gitGlobalOptions(invocation.argv).keys.some(key => !GIT_TERMINAL_KEY.test(key))
            || invocations.slice(0, invocations.indexOf(invocation)).some(changesRemotes)) return everyBranch
        return { branches: [...new Set([...own.branches, ...resolved.repositoryBranches.filter(row => row.remotes.some(declared => addresses.some(address => remotePath(address) === remotePath(declared)))).flatMap(row => row.branches)])], unplaced: false }
    }
    // Why deleting origin's `branch` is refused, or undefined where origin holds its changes elsewhere and is still at `expected`.
    const remoteDeletionRefusal = (cwd: string, branch: string, expected: string | undefined): GuardDecision | undefined => {
        let evidence: JsonSnapshot | undefined
        try { evidence = snapshotJson(inspect({ path: '.', cwd, operation: 'held', revision: branch, from: 'origin' })) } catch { return remoteDeletion }
        if (!record(evidence) || evidence.status !== 'resolved' || evidence.path !== cwd || evidence.revision !== branch || evidence.from !== 'origin') return remoteDeletion
        if (evidence.why !== undefined || typeof evidence.tip !== 'string' || !/^[0-9a-f]{40,64}$/.test(evidence.tip)) return deny(`Refusing to delete ${shownGuardWord(branch)} on origin: ${scalar(evidence.why) ? evidence.why : 'the guard could not tell what it holds'}.`, 'remote-branch-delete')
        return evidence.tip === expected ? undefined
            : deny(`Refusing to delete ${shownGuardWord(branch)} on origin without the commit it is at now, since a teammate may push to it first. Run \`git push --force-with-lease=${branch}:${evidence.tip} origin :${branch}\` alone.`, 'remote-branch-delete')
    }
    // Which protected paths a Git verb's revision would change in the working tree at `cwd`, and whether it holds any.
    type TreeFacts = { readonly guarded: boolean; readonly changed: readonly string[]; readonly instructions: readonly string[]; readonly unsettled: readonly string[]
        readonly listed?: readonly string[] }
    // Each comparison is asked once, though a directory operand and the verb's own write both read it.
    const treeAnswers = new Map<string, TreeFacts | undefined>()
    const treeFacts = (cwd: string, target: GitTreeTarget): TreeFacts | undefined => {
        const key = JSON.stringify([cwd, target])
        if (!treeAnswers.has(key)) treeAnswers.set(key, askTree(cwd, target))
        return treeAnswers.get(key)
    }
    const askTree = (cwd: string, target: GitTreeTarget): TreeFacts | undefined => {
        let evidence: JsonSnapshot | undefined
        try { evidence = snapshotJson(inspect({ path: '.', cwd, operation: 'tree', ...target })) }
        catch { return undefined } // no answer leaves the content unknown, which is refused
        const paths = (value: JsonSnapshot | undefined): value is readonly string[] => Array.isArray(value) && value.length <= GUARD_LOCATION_LIMITS.sensitivePaths && value.every(canonical)
        return record(evidence) && evidence.status === 'resolved' && evidence.path === cwd && evidence.revision === target.revision && evidence.from === target.from
            && typeof evidence.guarded === 'boolean' && paths(evidence.changed) && (evidence.instructions === undefined || paths(evidence.instructions))
            && (evidence.unsettled === undefined || paths(evidence.unsettled))
            && (evidence.listed === undefined || target.lists && paths(evidence.listed) && evidence.listed.every(inRoots))
            ? { guarded: evidence.guarded, changed: evidence.changed, instructions: evidence.instructions ?? [], unsettled: evidence.unsettled ?? [],
                ...evidence.listed === undefined ? {} : { listed: evidence.listed } } : undefined
    }
    // What Git lists before the call runs is what a command stages, removes or resets only when nothing earlier in the call
    // or beside it in a pipeline can change the files, the index, the ignore rules or the environment Git reads, and `-f`
    // adds ignored files it does not list. An earlier `git add` is judged path by path itself, before a staging. `listed`
    // holds what Git listed for each glob or directory, by spelling: those paths are judged one by one, not the spelling.
    const gitListings = new Map<ParsedInvocation, ReturnType<typeof listGit>>()
    const gitListing = (invocation: ParsedInvocation, git: GitInvocation) => {
        if (!gitListings.has(invocation)) gitListings.set(invocation, listGit(invocation, git))
        return gitListings.get(invocation)!
    }
    const listGit = (invocation: ParsedInvocation, git: GitInvocation) => {
        const listing = gitStagingPathspecs(git, invocation)
        const staging = listing && GIT_STAGING_VERBS.has(git.verb) ? listing : undefined
        const index = invocations.indexOf(invocation)
        // In another repository, where agents may write, Git's list as things stand is enough: each file is judged by its name.
        const elsewhere = writesAnywhere && !inRoots(git.cwd) && !input.loop && !invocation.dynamic && !git.uncertain && listing !== undefined && !listing.force
        const listable = elsewhere || listing !== undefined && !listing.force && !git.uncertain && !invocation.dynamic && !invocation.background && !input.loop
            && invocation.words.every(word => word.role !== 'environment-assignment-value' || word.name === 'GIT_LITERAL_PATHSPECS')
            && !invocation.piped && !invocations[index + 1]?.piped
            && invocations.slice(0, index).every(earlier => readOnly.has(earlier) || staging !== undefined && gitInvocation(earlier)?.verb === 'add'
                || earlier.executable === null && earlier.words.every(word => word.role === 'directory'))
        const listed = new Map<string, readonly string[]>()
        if (listable) for (const pathspec of listing.pathspecs) {
            const matches = pathspecMatches(git.cwd, pathspec.literal ?? pathspec.spelled, pathspec.literal !== undefined, pathspec.listing ?? listing.tracked)
            if (matches) listed.set(pathspec.spelled, [...listed.get(pathspec.spelled) ?? [], ...matches])
        }
        return { listing, staging, listable, listed }
    }
    // A checkout or restore of paths writes only what Git compares before the call runs, path by path, against every
    // guard control and agent setting below them; where Git answered, a directory holding one is judged by that answer.
    // `checkout <name>` is such a form where the name is no revision.
    const pathsJudgedByTree = (invocation: ParsedInvocation, git: GitInvocation): boolean => {
        if (!['checkout', 'restore'].includes(git.verb) || git.uncertain) return false
        const tree = gitTreeTargets(git, stashedBefore(invocations, invocations.indexOf(invocation), git.cwd))
        return tree !== undefined && 'targets' in tree && tree.targets.length > 0
            && tree.targets.every(target => (target.paths !== undefined || target.fallback === 'index') && treeFacts(git.cwd, target) !== undefined)
    }
    // Every member name the archive an extraction reads lists.
    const archiveFacts = (archive: string, cwd: string, format: 'tar' | 'zip'): Readonly<{ entries: readonly string[]; links: boolean }> | undefined => {
        let evidence: JsonSnapshot | undefined
        try { evidence = snapshotJson(inspect({ path: archive, cwd, operation: 'archive', format })) }
        catch { return undefined } // no listing leaves the members unknown, and none is judged
        return record(evidence) && evidence.status === 'resolved' && evidence.path === posix.resolve(cwd, archive) && Array.isArray(evidence.entries)
            && evidence.entries.length <= GUARD_ARCHIVE_ENTRIES && evidence.entries.every(scalar) && typeof evidence.links === 'boolean'
            ? { entries: evidence.entries as readonly string[], links: evidence.links } : undefined
    }
    // The nearest package.json at or above a path: its name and its script names.
    // The nearest package.json at or above a path: its name and its script names, and with `workspace` the
    // scripts any package of the enclosing workspace declares, or null when they could not all be read.
    const manifestFacts = (path: string, cwd: string, workspace = false): { readonly name: string | null; readonly scripts: readonly string[]; readonly workspace: readonly string[] | null } | undefined => {
        let evidence: JsonSnapshot | undefined
        try { evidence = snapshotJson(inspect({ path, cwd, operation: 'manifest', ...workspace ? { workspace: true as const } : {} })) }
        catch { return undefined } // no answer names no package and no script
        const names = (value: JsonSnapshot | undefined): value is readonly string[] => Array.isArray(value) && value.length <= GUARD_INPUT_LIMITS.words && value.every(scalar)
        return record(evidence) && evidence.status === 'resolved' && evidence.path === posix.resolve(cwd, path) && (evidence.name === null || scalar(evidence.name))
            && names(evidence.scripts) && (!workspace || evidence.workspace === null || names(evidence.workspace))
            ? { name: evidence.name, scripts: evidence.scripts, workspace: workspace && names(evidence.workspace) ? evidence.workspace : null } : undefined
    }
    // Whether a remote URL Git would print for the repository at `cwd` carries a credential; no answer counts as yes.
    const remoteCredentials = (cwd: string): boolean => {
        let evidence: JsonSnapshot | undefined
        try { evidence = snapshotJson(inspect({ path: '.', cwd, operation: 'remote' })) }
        catch { return true }
        return !(record(evidence) && evidence.status === 'resolved' && evidence.path === cwd && evidence.credentials === false)
    }
    // A repository's `.git/config` holds its remote URLs, so reading it prints a credential one carries.
    const gitConfigDenial = deny('Refusing to read a Git configuration whose remote URL or http header carries a credential. Read the setting you need with `git config --get <key>`.', 'credential-stores')
    const holdGitConfigRead = (lexical: string) => {
        const folded = fold(lexical)
        if (posix.basename(folded) === 'config' && posix.basename(posix.dirname(folded)) === '.git' && remoteCredentials(posix.dirname(posix.dirname(lexical)))) hold(gitConfigDenial)
    }
    // Identity facts for inspected evidence: the leaf itself, everything above it, and what it covers.
    const evidenceFacts = (evidence: JsonSnapshotObject) => {
        const leaf = evidence.identity as string | null
        const chain = [...evidence.ancestors as string[], ...(leaf === null ? [] : [leaf])]
        return {
            is: (path: string) => leaf !== null && identityOf(path) === leaf,
            below: (path: string) => { const protectedIdentity = identityOf(path); return protectedIdentity !== null && chain.includes(protectedIdentity) },
            covers: (path: string) => leaf !== null && chainOf(path).includes(leaf),
        }
    }
    // A throwing inspector is missing evidence, which every caller treats as unsafe; the cause is
    // kept so the refusal can name it.
    let inspectionFailure: string | undefined
    // The last inspected path leads through a link, which the guard judges only as spelled.
    let inspectedLink = false
    const resolvedEvidence = (request: PathInspectionRequest): JsonSnapshotObject | undefined => {
        let evidence: JsonSnapshot | undefined
        inspectionFailure = undefined
        inspectedLink = false
        try { evidence = snapshotJson(inspect(request)) }
        catch (error) { inspectionFailure = errorCause(error); return undefined }
        inspectedLink = record(evidence) && evidence.symlink === true
        const lexical = posix.resolve(request.cwd, request.path)
        const listed = request.operation === 'search' || request.operation === 'unignored-search'
            ? ['sensitive', ...record(evidence) && Object.hasOwn(evidence, 'carried') ? ['carried'] : []] : []
        const canonicalPath = evidence !== undefined && record(evidence) ? evidence.canonicalPath : undefined
        const observedPath = canonicalPath ?? lexical
        const linkCount = record(evidence) ? evidence.links : undefined
        return record(evidence) && keys(evidence, ['status', 'path', 'symlink', 'identity', 'ancestors', ...listed, ...(canonicalPath === undefined ? [] : ['canonicalPath']),
            ...(linkCount === undefined ? [] : ['links'])]) && evidence.status === 'resolved'
            && (linkCount === undefined || request.operation === 'write' && typeof linkCount === 'number' && Number.isSafeInteger(linkCount) && linkCount >= 1)
            && (canonicalPath === undefined || ['read', 'list', 'search', 'unignored-search'].includes(request.operation) && canonical(canonicalPath)
                && resolved.allowedRoots.some(root => within(lexical, root)) && resolved.allowedRoots.some(root => within(canonicalPath, root)))
            && evidence.path === lexical && evidence.symlink === false && (evidence.identity === null || identity(evidence.identity))
            && Array.isArray(evidence.ancestors) && evidence.ancestors.every(identity)
            && listed.every((key) => { const paths = evidence[key]
                return paths === null || Array.isArray(paths) && paths.length <= GUARD_LOCATION_LIMITS.sensitivePaths
                    && paths.every((path) => canonical(path) && typeof observedPath === 'string' && within(path, observedPath)) }) ? evidence : undefined
    }
    // Where a removal or a move away takes a name from: a link itself goes, not what it leads to, and one name of a file with
    // several leaves the rest, so only the directory's links are followed. A trailing slash names what a link leads to.
    const removalLanding = (path: string, cwd: string): { readonly landsAt: string; readonly links?: number } | undefined => {
        const lexical = posix.resolve(cwd, path)
        if (/(?:^|\/)\.{0,2}$/.test(path)) return externalLanding({ path, cwd, operation: 'write' }, lexical)
        const parent = externalLanding({ path: posix.dirname(path), cwd, operation: 'write' }, posix.dirname(lexical))
        return parent && { landsAt: posix.join(parent.landsAt, posix.basename(lexical)) }
    }
    // Whether a name a command removes, or a repository it names, is in a workspace.
    const workspaceLanding = (path: string, cwd: string): boolean => {
        const landing = agentWorkspaces.length ? removalLanding(path, cwd) : undefined
        return landing !== undefined && !inRoots(landing.landsAt) && agentWorkspaceOf(landing.landsAt) !== undefined
    }
    let pathCount = input.paths.length + input.invocations.reduce((sum, item) => sum + item.redirects.length, 0)
    const externalWriteDenial = (path: string, hazard: string) => deny(`Refusing to write ${shownGuardWord(path)}: [guards] write_paths admits writes below the paths it lists, but never into ${hazard}, which changes what agents, the shell or Git run later, or holds credentials. Write elsewhere below the write path.`, hazardRule(hazard))
    const allowOutside = `To let agents write outside the cockpit, a person sets outside-write = "allow" under [guards.rules] in ${posix.basename(resolved.configPath)}.`
    // A write outside the roots is admitted only where it lands below a write path, judged where its
    // existing links lead (as the system resolves them, and from / for a Data volume spelling). One that
    // lands in the roots is judged there; in a secret path or the code the guard runs,
    // it is refused; below a write path the locations that change what runs later stay refused.
    const outsideWriteRefusal = deny(`Guard path escapes configured roots. This command writes outside every root this cockpit manages, and no [guards] write_paths entry covers it. Write inside the cockpit or a temporary directory. ${allowOutside}`, 'outside-write')
    // A person who moved outside-write off deny lets agents write anywhere outside the roots a write path would admit,
    // so the locations that change what runs later, or hold credentials, are still judged as below a write path.
    const writesAnywhere = guardRuleAction('outside-write', resolved.rules) !== 'deny'
    // Where a write outside the roots lands once existing links are followed, and how many names the file has.
    // `missing` counts the trailing names of the path that do not exist yet.
    const externalLanding = (request: PathInspectionRequest, lexical: string): { readonly landsAt: string; readonly links?: number; readonly missing?: number } | undefined => {
        let evidence: JsonSnapshot | undefined
        try { evidence = snapshotJson(inspect({ path: request.path, cwd: request.cwd, operation: 'external-write' })) } catch (error) { inspectionFailure = errorCause(error) }
        return record(evidence) && evidence.status === 'resolved' && evidence.path === lexical && canonical(evidence.landsAt)
            && (evidence.links === undefined || typeof evidence.links === 'number' && Number.isSafeInteger(evidence.links) && evidence.links >= 1)
            && (evidence.missing === undefined || typeof evidence.missing === 'number' && Number.isSafeInteger(evidence.missing) && evidence.missing >= 1)
            ? { landsAt: guardFirmlinkStripped(evidence.landsAt), ...typeof evidence.links === 'number' ? { links: evidence.links } : {},
                ...typeof evidence.missing === 'number' ? { missing: evidence.missing } : {} } : undefined
    }
    // `git worktree add` names the files it writes itself, as a clone does, but they are the repository's own committed
    // content at a commit, links included, which the guard already lets a checkout inside the roots write; and a session
    // started in the new worktree is judged by the guard that commit carries, or by this one until it is bound. So a
    // new directory beside the checkout is admitted without a write path: one that does not exist yet, in the directory
    // that holds the checkout, reached through no link, and named as nothing a shell, an agent tool or Git loads. Returns
    // false where the write is judged as any other.
    const judgeSiblingWorktree = (request: PathInspectionRequest, lexical: string): boolean => {
        const landing = externalLanding(request, lexical)
        if (landing?.missing !== 1 || landing.landsAt !== lexical) return false
        const folded = fold(lexical)
        if (guardScriptLocation(folded) || agentHomeOf(lexical) || agentAreaOf(lexical)
            || [...resolved.guardRuntime ?? [], ...resolved.cockpitPackageDirectories ?? [], ...resolved.executionDirectories].some((path) => within(folded, fold(path)) || within(fold(path), folded))) return false
        // A resolver, a package manager or a shell walks up to some names beside a project, as Node does to `node_modules`.
        const hazard = externalWriteHazard(folded, resolved.homeDirectory, resolved.externalSearchDirectories ?? [])
            ?? (posix.basename(lexical).startsWith('.') ? 'a dotfile or dot-directory' : ['node_modules', 'bin', 'lib', 'include'].includes(posix.basename(folded)) ? 'a directory a resolver or shell walks up to' : undefined)
        if (hazard) hold(deny(`Refusing ${shownGuardWord(request.path)} as a new worktree: it would be ${hazard}, which changes what agents, the shell or Git run later, or holds credentials. Name it as a plain directory beside the checkout.`, hazardRule(hazard)))
        return true
    }
    // The new directory of `git worktree add [-b <branch> | -B <branch> | --detach] <path> [<commit-ish>]`, or of
    // `git worktree move <worktree> <new-path>`, when it lies beside the checkout the command runs in; any other option,
    // `--force` among them, leaves it judged as any write outside the roots. Nothing else in the call can follow the new
    // tree: a command that makes a link, as `worktree add` does, is refused beside any other.
    const worktreeBeside = (invocation: ParsedInvocation, git: GitInvocation): string | undefined => {
        const moving = git.args[0] === 'move'
        if (git.verb !== 'worktree' || git.args[0] !== 'add' && !moving || git.uncertain || invocation.dynamic || invocation.background || input.loop) return undefined
        const operands: string[] = []
        const rest = git.args.slice(1)
        for (let at = 0; at < rest.length; at++) {
            const arg = rest[at]!
            if (arg === '--') { operands.push(...rest.slice(at + 1)); break }
            if (!moving && (arg === '-b' || arg === '-B')) {
                if (rest[at + 1] === undefined || rest[at + 1]!.startsWith('-')) return undefined
                at++
            } else if (arg.startsWith('-') && (moving || arg !== '-d' && arg !== '--detach')) return undefined
            else if (!arg.startsWith('-')) operands.push(arg)
        }
        if (moving ? operands.length !== 2 : operands.length < 1 || operands.length > 2) return undefined
        const path = posix.resolve(git.cwd, operands[moving ? 1 : 0]!)
        const checkout = resolved.allowedRoots.filter(root => within(git.cwd, root)).sort((a, b) => b.length - a.length)[0]
        return checkout !== undefined && !inRoots(path) && posix.dirname(path) === posix.dirname(checkout) ? path : undefined
    }
    // The agent tool's own home takes named files only: no link, no executable, nothing a tool, a shell or Git loads as
    // configuration, and only the entries its table names as data. Returns whether the write lands there, so no other
    // rule judges it.
    const judgeAgentHomeWrite = (request: PathInspectionRequest, lexical: string, landsAt: string, removing: boolean): boolean => {
        const home = agentHomeOf(landsAt)
        if (!home) return false
        const owner = AGENT_HOME_NAMES[home.tool]
        const refuse = (why: string, rule: GuardRuleName = 'guard-integrity') => stops(deny(`Refusing to write ${shownGuardWord(request.path)}: ${why}. Write it in your scratchpad instead.`, rule))
        if ((linking) && refuse(`the command makes or moves a link in ${owner}, which a later write could follow anywhere`)) return true
        if ((settingExecutable) && refuse(`the command leaves a file in ${owner} executable, which a later command could run in place of a program the guard judges`)) return true
        // A move carries a whole directory, whose files the guard does not see, into or out of an entry it classified by name.
        if (moving && refuse(`the command moves files into or out of ${owner}, and a moved directory carries files the guard does not see`)) return true
        const folded = fold(landsAt)
        for (const spelled of [fold(lexical), folded]) {
            if ((credentialName(spelled, resolved.homeDirectory)) && refuse('it names a credential store or key file', 'credential-stores')) return true
            if ((dotenvName(posix.basename(spelled)) || spelled.split('/').includes('.secrets')) && refuse('it names an environment file or secrets directory', 'secrets')) return true
        }
        if ((resolved.externalSearchDirectories ?? []).some(directory => posix.dirname(folded) === fold(directory) || within(fold(directory), folded))) {
            if (refuse('it lands in a command search path directory, where a file runs in place of a command')) return true
        }
        const relative = fold(posix.relative(home.path, landsAt))
        const segments = relative ? relative.split('/') : []
        if (removing && segments.length <= 1 && refuse(`it removes a whole entry of ${owner}, not the files in it`)) return true
        const entry = segments.length ? classifyAgentHomeEntry(home.tool, relative) : undefined
        if ((entry?.kind === 'control' || entry?.kind === 'credential') && refuse(`it is ${entry.kind === 'credential' ? 'a credential' : 'a control'} in ${owner}: ${entry.why}`, entry.kind === 'credential' ? 'credential-stores' : 'guard-integrity')) return true
        if ((entry?.kind === 'state') && refuse(`${entry.why}, in ${owner}`)) return true
        if (segments.some(name => NAMED_RUN_CONFIGURATION.has(name)) || NAMED_RUN_FILES.has(segments.at(-1) ?? '')) {
            if (refuse(`it is configuration, instructions or Git hooks that an agent tool, a shell or Git loads from ${owner}`)) return true
        }
        // The home directory itself, as `mkdir -p` names it on the way to an entry.
        if (!segments.length) return true
        if (!entry) {
            hold(deny(`Refusing to write ${shownGuardWord(request.path)}: it is in ${owner} under ${segments[0]}, which cockpit does not classify as the tool's data, a control or a credential. Write it in your scratchpad instead.`, 'guard-integrity'))
            return true
        }
        if (home.tool === 'claude') {
            // Claude Code loads a project's MEMORY.md into every session there, so another project's memory steers
            // sessions this cockpit never sees.
            const project = /^projects\/([^/]+)/.exec(relative)?.[1]
            if ((project !== undefined && !memoryKeys.has(project)) && refuse('it is another project\'s Claude Code memory, which loads into that project\'s sessions; agents here write only this cockpit\'s own projects')) return true
            const subagent = /^agent-memory\/([^/]+)/.exec(relative)?.[1]
            if ((subagent !== undefined && subagent !== fold(resolved.agentType ?? '')) && refuse('it is the memory of a subagent other than the one making this call, which loads into that subagent in every project')) return true
        }
        return true
    }
    const judgeExternalWrite = (request: PathInspectionRequest, lexical: string, removing = false) => {
        if (!removing && lexical === siblingWorktree && judgeSiblingWorktree(request, lexical)) return
        if (!writePaths.length && !agentHomes.length && !agentWorkspaces.length && !writesAnywhere) {
            hold(outsideWriteRefusal)
            return
        }
        const landing = removing ? removalLanding(request.path, request.cwd) : externalLanding(request, lexical)
        if (landing === undefined) {
            hold(unavailable(`Guard could not tell where a write outside the configured roots lands, so it cannot rule out a link into a location it protects: ${shownGuardWord(request.path)}. Write to a path that exists up to its parent directory.`))
            return
        }
        const { landsAt } = landing
        const folded = fold(landsAt)
        if (resolved.allowedRoots.some((root) => within(folded, fold(root)))) {
            // Another spelling of a root, such as its folded case, is judged once as that spelling: inspecting
            // it again would find it outside the roots and come back here.
            if (resolved.allowedRoots.some((root) => within(landsAt, root))) inspectPath({ path: landsAt, cwd: posix.dirname(landsAt), operation: 'write' }, true)
            else hold(unavailable(`Refusing ${shownGuardWord(request.path)}: it names a configured root under another spelling, such as another case. Name it as the cockpit does.`))
            return
        }
        if (guardScriptLocation(folded) && stops(guardScriptDenial)) return
        // A workspace is the agent's to fill and clear, with a copy, a clone or an extraction as with a named file.
        const workspace = agentHomeOf(landsAt) ? undefined : agentWorkspaceOf(landsAt)
        if (unseenMembers && !workspace) {
            hold(deny(`Refusing ${shownGuardWord(request.path)}: the command writes files whose names it chooses itself, as an extraction, a sync of a directory, a recursive copy, a clone or a download of an archive does, and outside the roots a write path admits only writes that name each file. Write it inside the cockpit or a temporary directory and copy the files you need by name.`, 'guard-integrity'))
            return
        }
        if (landing.links !== undefined && landing.links > 1 && stops(hardLinkDenial)) return
        if ([...resolved.guardRuntime ?? [], ...resolved.cockpitPackageDirectories ?? [], ...resolved.executionDirectories].some((path) => within(folded, fold(path)))
            && stops(executionDenial)) return
        if (judgeAgentHomeWrite(request, lexical, landsAt, removing)) return
        if (workspace && removing) {
            if (agentAreas.some(area => within(fold(area.path), folded))) hold(deny(`Refusing to remove ${shownGuardWord(request.path)}: it is or holds a whole temporary directory, the scratchpad or the session's own files, which other programs use. Remove what you made in it by name.`, 'outside-write'))
            return
        }
        const declaredArea = workspace?.path ?? writePaths.find((path) => within(landsAt, path))
        if (declaredArea === undefined && !writesAnywhere) { hold(outsideWriteRefusal); return }
        if (declaredArea === undefined) hold(outsideWriteRefusal)
        const area = declaredArea ?? '/'
        const hazard = externalWriteHazard(fold(lexical), resolved.homeDirectory, resolved.externalSearchDirectories ?? [])
            ?? externalWriteHazard(folded, resolved.homeDirectory, resolved.externalSearchDirectories ?? [])
            // A dotfile directly in a write path is how a shell, an editor or an agent tool finds its configuration.
            ?? (!workspace && landsAt !== area && posix.relative(area, landsAt).split('/')[0]!.startsWith('.') ? 'a dotfile or dot-directory directly in a write path' : undefined)
        if (hazard) hold(externalWriteDenial(request.path, hazard))
    }
    const inspectPath = (request: PathInspectionRequest, controlCoverage = false, approvedReadCwd = false): JsonSnapshotObject | undefined => {
        const malformed = malformedPath(request.path) ?? malformedDirectory(request.cwd)
        if (malformed) {
            hold(unavailable(malformed))
            return
        }
        const lexical = posix.resolve(request.cwd, request.path)
        if (!inRoots(lexical)) outside = true
        const mutating = request.operation !== 'cwd'
        const staging = request.operation === 'stage'
        const removing = request.operation === 'remove'
        // Spelling checks run before inspection so a hard denial survives missing evidence; they
        // cover leaves that do not exist yet, which have no identity to compare, and folded
        // spellings of a root that a case-insensitive volume resolves to it.
        const folded = fold(lexical)
        if (mutating && (folded.split('/').includes('.secrets') || (staging || removing) && within(fold(secretRoot), folded))) hold(staging && !folded.split('/').includes('.secrets') ? coveringStageDenial : secretDenial)
        // Held first, so a declared instance's own denial, held after it, is the one reported.
        // Held before the control denials, so a control's own denial is the one reported.
        // Staging the cockpit's own guard script as the person's sync left it stages what they ran sync for.
        if (staging && guardScriptLocation(folded) && !(resolved.recordedGuardScript && lexical === absolute(GUARD_CONTROL_FILES[0]))) {
            stagedControls.push(request.path)
            hold(stagedControlDenial)
        }
        if (request.operation === 'write' && guardScriptLocation(folded)) hold(guardScriptDenial)
        else if (request.operation === 'write' && generatedAgentControl(folded, controlCoverage)) hold(generatedControlDenial)
        // A guard control's own denial, held before or below, names the stronger boundary.
        if (request.operation === 'write' && nestedAgentConfiguration(folded, controlCoverage) && !controlFiles.some(path => folded === fold(path))
            && (hardDeny === undefined || hardDeny.reason === removalText)) hold(settingsDenial(folded))
        // Write, Edit and apply_patch carry the text they leave, which the guard application judges; any other writer,
        // or one that may place a whole directory where agent tools keep instructions, carries none to read.
        if (request.operation === 'write' && !['Write', 'Edit', 'apply_patch'].includes(input.tool)
            && (agentInstructionFile(folded) || controlCoverage && instructionDirectory(folded))) {
            hold(deny(`Refusing to write ${shownGuardWord(request.path)} with a shell command: it is or may hold a skill, command or agent file, whose frontmatter can register hooks or MCP servers that run outside the guard, and the guard reads only an edit tool's text. Use your edit tool.`, 'agent-settings'))
        }
        if (mutating && dotenvSecret(folded)) hold(dotenvDenial)
        if (mutating && (inSecretPath(folded) || (staging || removing) && coversSecretPath(folded))) hold(staging && !inSecretPath(folded) ? coveringStageDenial : secretPathDenial)
        if (mutating && resolved.instances.some((item) => folded === fold(item.path) || (staging || removing) && within(fold(item.path), folded))) hold(staging && !resolved.instances.some((item) => folded === fold(item.path)) ? coveringStageDenial : instanceDenial)
        if (request.operation === 'write' && (controlFiles.some((path) => folded === fold(path) || controlCoverage && within(fold(path), folded))
            || controlDirectories.some((path) => within(folded, fold(path)) || controlCoverage && within(fold(path), folded)))) hold(controlDenial)
        if (request.operation === 'write' && executes(folded, controlCoverage)) hold(executionDenial)
        if (request.operation === 'write' && posix.basename(folded) === '.npmrc') hold(npmrcDenial)
        if (mutating && folded.split('/').includes('.git')) hold(gitMetadataDenial)
        if (aliasedLocation(lexical) && stops(aliasDenial(request.path))) return
        if (!resolved.allowedRoots.some((root) => within(lexical, root)) && !(request.operation === 'cwd' && approvedReadCwd)) {
            if (request.operation === 'write') { judgeExternalWrite(request, lexical); return }
            // A working directory outside the roots, as another repository's for `git -C`, is the agent tool's to permit:
            // what the command names there still meets every rule here.
            if (request.operation === 'cwd') return
            // A named file staged in a repository in a workspace is the agent's own; a directory may hold a secret nobody named.
            // Where agents may write there, each file Git listed is judged as one named on its own.
            if (request.staged && writesAnywhere) {
                outside = true
                const secret = secretNameDenial(folded)
                if (secret) hold(secret)
                else if (guardRuleAction('outside-write', resolved.rules) !== 'allow') hold(deny(`Staging ${shownGuardWord(request.path)} writes to a repository outside the cockpit.`, 'outside-write'))
                return
            }
            const landed = staging && agentWorkspaces.length ? externalLanding(request, lexical) : undefined
            if (landed?.links === 1 && !inRoots(landed.landsAt) && agentWorkspaceOf(landed.landsAt)) return
            if (staging && writesAnywhere) {
                hold(deny('Refusing to stage outside the cockpit without a list from Git of what it stages, as after an earlier command in the call that writes, in a loop or with `-f`. Run `git -C <repository> add` first in its call.', 'unproven'))
                return
            }
            hold(unavailable('Guard path escapes configured roots. A path in this command is outside every root this cockpit manages, which the guard does not judge. Work inside the cockpit.'))
            return
        }
        const evidence = resolvedEvidence(request)
        // Removing a link takes its name away and leaves what it leads to; a trailing slash names that instead.
        if (!evidence && removing && inspectedLink && !/(?:^|\/)\.{0,2}$/.test(request.path)
            && resolvedEvidence({ ...request, path: posix.dirname(lexical) })) return
        if (!evidence) {
            hold(unavailable(request.operation === 'cwd' && inspectedLink
                // A relative path or `..` from such a directory resolves where the link leads, not where it is spelled.
                ? `The working directory ${shownGuardWord(request.path)} leads through a link, and the guard judges paths only as they are spelled. Run the command from the checkout and name the path through the link, as in \`rg <pattern> node_modules/<package>/docs\`.`
                : `Guard path inspection failed, or its evidence is missing, symlinked or mismatched${inspectionFailure === undefined ? '' : ` (${inspectionFailure})`}.`))
            return
        }
        if (!mutating) return evidence
        if (request.operation === 'write' && typeof evidence.links === 'number' && evidence.links > 1) hold(hardLinkDenial)
        // Identity catches every spelling the volume resolves to a protected entry, including ones
        // the shared normalisation does not equate, such as a hard link.
        const { is, below, covers } = evidenceFacts(evidence)
        if (below(secretRoot) || secretFile(evidence)) hold(secretDenial)
        else if ((staging || removing) && covers(secretRoot)) hold(staging ? coveringStageDenial : secretDenial)
        if (resolved.instances.some((item) => is(item.path))) hold(instanceDenial)
        else if ((staging || removing) && resolved.instances.some((item) => covers(item.path))) hold(staging ? coveringStageDenial : instanceDenial)
        if (resolved.secretPaths?.some(below)) hold(secretPathDenial)
        else if ((staging || removing) && resolved.secretPaths?.some(covers)) hold(staging ? coveringStageDenial : secretPathDenial)
        if (request.operation === 'write' && (controlFiles.some(is) || controlDirectories.some(below)
            || controlCoverage && (controlFiles.some(covers) || controlDirectories.some(covers)))) hold(controlDenial)
        return evidence
    }
    // Unlisted, `.`, `-A` and a directory operand stage everything below them, so a secrets directory anywhere
    // in the tree is as much at stake as the root one: `git add services` only asked, and an approved
    // prompt would have staged its contents wherever an ignore rule did not cover them.
    const inspectStage = (invocation: ParsedInvocation, path: string, cwd: string) => {
        if (!inspectPath({ path, cwd, operation: 'stage' })) return
        const walked = resolvedEvidence({ path, cwd, operation: 'search' })
        if (!walked) {
            hold(unavailable(`Guard could not walk ${path} to prove staging it holds no secrets directory${inspectionFailure === undefined ? '' : ` (${inspectionFailure})`}.`))
            return
        }
        const found = walked.sensitive as readonly string[] | null
        if (found === null) holdRefusal(invocation, deny(`Refusing to stage ${path}: it covers more than the guard walks to prove it holds no secrets directory. Stage the changed files by name.`, 'secrets'))
        else if (found.some((item) => fold(item).split('/').includes('.secrets'))) hold(coveringStageDenial)
    }
    // A glob or a directory stages whatever it matches. Where Git listed the changed and untracked paths it matches,
    // each is judged as a path named on its own, a guard script among them included; otherwise a glob is unproven and
    // a directory is walked. `src/[slug]` is a glob that also matches `src/s`, so it is judged by what Git lists.
    // Judges each path Git listed for a pathspec as named on its own; false where Git listed nothing the guard can use.
    // Every path Git listed for a pathspec, or undefined where it listed nothing the guard can use.
    const pathspecMatches = (cwd: string, path: string, literal: boolean, tracked: GitStagedListing): readonly string[] | undefined => {
        let evidence: JsonSnapshot | undefined
        try { evidence = snapshotJson(inspect({ path, cwd, operation: 'pathspec', ...literal ? { literal: true } : {}, ...tracked ? { tracked } : {} })) }
        catch (error) { inspectionFailure = errorCause(error) }
        return record(evidence) && evidence.status === 'resolved' && evidence.path === posix.resolve(cwd, path) && strings(evidence.matches)
            && evidence.matches.every(match => canonical(match) && (inRoots(match) || tracked === 'status' && within(match, cwd) || writesAnywhere && !inRoots(cwd))) ? evidence.matches : undefined
    }
    const stageListed = (cwd: string, path: string, literal: boolean, tracked: GitStagedListing): boolean => {
        const matches = pathspecMatches(cwd, path, literal, tracked)
        for (const match of matches ?? []) {
            // A file below a declared instance is part of it.
            if (resolved.instances.some(item => within(fold(match), fold(item.path)))) hold(instanceDenial)
            inspectPath({ path: posix.relative(cwd, match), cwd, operation: 'stage', staged: true })
        }
        return matches !== undefined
    }
    const stagePathspec = (invocation: ParsedInvocation, cwd: string, pathspec: GitStagingPathspec, listable: boolean, tracked: GitStagedListing, force: boolean) => {
        pathCount++
        const path = pathspec.literal ?? pathspec.spelled
        const glob = pathspec.literal === undefined && (path.startsWith(':') || GIT_GLOB.test(path))
        if (listable && stageListed(cwd, path, pathspec.literal !== undefined, tracked)) {
            // An earlier command in the call may have made the file since Git listed the repository, so its own name counts too.
            if (!glob && !inRoots(cwd)) inspectPath({ path, cwd, operation: 'stage', staged: true })
            return
        }
        // `-f` adds ignored files, which are where secrets lie, so a pattern there is never read for its few matches.
        const paths = !glob ? [path] : force || path.startsWith(':') ? undefined : bracketedPaths(path)
        if (paths) for (const each of paths) inspectStage(invocation, each, cwd)
        else hold(unavailable(GUARD_UNPROVEN_PATHSPEC))
    }
    // Removing a control, anything below a control directory, or a directory containing one can
    // disable the guard before its next invocation. Missing evidence never softens a spelling denial.
    // The return value preserves a prompt for command removals beyond the inspector's authority.
    const inspectRemoval = (path: string, cwd: string): boolean => {
        if (!scalar(path) || Buffer.byteLength(path) > GUARD_INPUT_LIMITS.pathBytes) return false
        const lexical = posix.resolve(cwd, path)
        if (structural.some((target) => within(fold(target), fold(lexical))) && stops(structuralDenial)) return false
        if ((controlFiles.some((target) => within(fold(target), fold(lexical)))
            || controlDirectories.some((target) => within(fold(target), fold(lexical)) || within(fold(lexical), fold(target)))) && stops(controlDenial)) return false
        // Removing or moving away a checkout's hook registration, MCP configuration or guard script, at any depth, leaves a
        // session started there unguarded, as a linked worktree's own copies would be.
        if ((nestedAgentConfiguration(fold(lexical), true) || guardScriptLocation(fold(lexical)))
            && (hardDeny || stops(siblingSettings(fold(lexical), true) ? { ...configurationRemovalDenial, rule: 'agent-settings' } : configurationRemovalDenial))) return false
        if (generatedAgentControl(fold(lexical), true) && (hardDeny || stops(generatedControlDenial))) return false
        if (installedCode(fold(lexical), true) && stops(executionDenial)) return false
        if (aliasedLocation(lexical) && stops(aliasDenial(path))) return false
        if (!resolved.allowedRoots.some((root) => within(lexical, root))) {
            outside = true
            // Removing in the agent's own data or workspaces, or below a write path, as `mv` does to its source, is a
            // write there; anywhere else outside it is refused.
            const landing = agentHomes.length || agentWorkspaces.length ? removalLanding(path, cwd) : undefined
            const agentOwn = landing !== undefined && (agentHomeOf(landing.landsAt) !== undefined || agentAreaOf(landing.landsAt) !== undefined)
            if (!agentOwn && (!writePaths.length || !writePaths.some((area) => within(lexical, area))) && !writesAnywhere) return true
            judgeExternalWrite({ path, cwd, operation: 'write' }, lexical, true)
            return false
        }
        const evidence = inspectPath({ path, cwd, operation: 'remove' })
        if (!evidence) return false
        const { below, covers } = evidenceFacts(evidence)
        if (structural.some(covers) && stops(structuralDenial)) return false
        if (controlFiles.some(covers) || controlDirectories.some((target) => covers(target) || below(target))) hold(controlDenial)
        return false
    }
    // A known tool runs project code that can write anywhere, so a directory operand that merely holds a
    // control (`npx eslint .` at the cockpit root) adds nothing; naming a control itself, or Git's
    // pathspecs, which write the index's or a revision's copy of every file below them, still stops.
    const unclassifiedControl = unavailable('Invocation names a guard control, and the guard does not know whether it writes there. '
        + 'Name the files it needs that are not guard controls, or run it from a subdirectory.')
    const inspectPossibleControlOperand = (invocation: ParsedInvocation, path: string, cwd: string, covering: boolean) => {
        if (!scalar(path) || Buffer.byteLength(path) > GUARD_INPUT_LIMITS.pathBytes) return
        const lexical = posix.resolve(cwd, path)
        if (!resolved.allowedRoots.some((root) => within(lexical, root))) return
        const folded = fold(lexical)
        const holdsControl = () => holdRefusal(invocation, deny(`Refusing ${named(invocation)}: it names ${shownGuardWord(path)}, which holds guard files, and the guard does not know whether it writes them. `
            + 'Name the files it needs that are not guard controls, or run it from a subdirectory.', 'guard-integrity'))
        if (controlFiles.some((target) => folded === fold(target)) || controlDirectories.some((target) => within(folded, fold(target)))) { hold(unclassifiedControl); return }
        if (covering && [...controlFiles, ...controlDirectories].some((target) => within(fold(target), folded))) { holdsControl(); return }
        const evidence = resolvedEvidence({ path, cwd, operation: 'write' })
        if (!evidence) return
        const { is, below, covers } = evidenceFacts(evidence)
        if (controlFiles.some(is) || controlDirectories.some(below)) hold(unclassifiedControl)
        else if (covering && [...controlFiles, ...controlDirectories].some(covers)) holdsControl()
    }
    // A symbolic link's text resolves from the link's own directory and a hard link's from the
    // working directory, so a source is checked from both.
    // Whether a Git pathspec can match a guard control. Git matches a path or any leading directory of
    // it, `*` crosses `/`, and `:(...)`, `:/` and `:!` prefixes are magic; a control directory counts
    // through every file below it.
    const controlPathspec = (spec: string, cwd: string) => {
        // An escaped character matches itself; read unescaped, `\*` is a wildcard, which matches more.
        const pattern = spec.replace(/^:(?:\([^)]*\)|[/!^]*)/, '').replace(/\\(.)/g, '$1')
        const source = fold(posix.resolve(spec.startsWith(':/') ? resolved.canonicalRoot : cwd, pattern))
        const expression = new RegExp(`^${globSource(source)}(?:/.*)?$`)
        return [...controlFiles, ...controlDirectories.map((directory) => `${directory}/x`)].some((target) => expression.test(fold(target)))
    }
    const inspectLinkSource = (invocation: ParsedInvocation, source: string, cwd: string, destinations: readonly string[], symbolic: boolean) => {
        const malformed = malformedPath(source)
        if (malformed) { hold(unavailable(malformed)); return }
        const protectedTargets = [secretRoot, ...resolved.instances.map((item) => item.path), ...resolved.secretPaths ?? [], ...controlFiles, ...controlDirectories,
            ...resolved.guardRuntime ?? []].map(fold)
        const bases = new Set([cwd, ...destinations.flatMap((path) => { const target = posix.resolve(cwd, path); return [target, posix.dirname(target)] })])
        for (const base of bases) {
            const folded = fold(posix.resolve(base, source))
            if ((folded.split('/').includes('.secrets') || executes(folded, true) || dotenvSecret(folded) || credential(folded)
                || protectedTargets.some((target) => within(folded, target) || within(target, folded))) && stops(linkDenial)) return
        }
        // A symbolic link resolves from the directory it is made in, a hard link from the working directory.
        const targets = symbolic ? destinations.map(path => posix.resolve(posix.dirname(posix.resolve(cwd, path)), source)) : [posix.resolve(cwd, source)]
        // A link outside the roots that names no secret or control, as checked above, is the agent's own business.
        if (targets.some(target => !inRoots(target))) return
        pathCount++
        const evidence = resolvedEvidence({ path: source, cwd, operation: 'read' })
        if (!evidence) return
        const { is, below, covers } = evidenceFacts(evidence)
        if (secretFile(evidence) || [secretRoot, ...resolved.secretPaths ?? [], ...controlDirectories].some((path) => is(path) || below(path) || covers(path))
            || [...resolved.instances.map((item) => item.path), ...controlFiles].some((path) => is(path) || covers(path))) hold(linkDenial)
    }
    const searchedProtections = [secretRoot, ...resolved.instances.map((item) => item.path), ...resolved.secretPaths ?? []]
    // Why the last inspected search was not safe, when one protected path is the reason.
    let searchBlocker: GuardDecision | undefined
    // Every reason the last inspected search was not safe, so a rule a person allows never hides another.
    let searchBlockers: GuardDecision[] = []
    const holdSearchBlockers = (invocation: ParsedInvocation) => { for (const blocker of [searchBlocker, ...searchBlockers]) if (blocker) holdRefusal(invocation, blocker) }
    const envLike = (path: string) => deny(`Refusing to read ${shownGuardWord(path)}: an .env-like name, such as .envrc, is not known to hold no secret. Read a documented name such as .env.example.`, 'secrets')
    // A read-only command is allowed only when every path it touches is evidenced inside the
    // configured roots; reading a protected instance is a hard denial, anything doubtful is not safe.
    // `chainReadOnly` says no other command in the call can create a protected path before the
    // search runs, which is what lets an absent one be ignored.
    const environmentGlob = (folded: string) => /^\.env.*[*?[]/.test(posix.basename(folded))
    const inspectReadOnly = (access: ReadOnlyAccess, chainReadOnly = false, matchesNoSecret: (glob: string) => boolean = () => false): boolean => {
        let safe = true
        searchBlocker = undefined
        searchBlockers = []
        const block = (decision: GuardDecision) => { searchBlockers.push(decision); searchBlocker ??= decision }
        const visit = (spelled: string, kind: 'read' | 'tree' | 'listing') => {
            // A glob searches every tree the shell expands it to, which the walk cannot expand: a walk of the literal
            // `src/*` finds nothing, so it walks `src`.
            const path = kind === 'tree' ? globDirectory(spelled) : spelled
            if (descriptor(path)) return
            // Names xargs hands a reader are read, so a listing in such a call names what it reads.
            if (kind === 'listing' && feedsXargs) kind = 'read'
            if (!scalar(path) || Buffer.byteLength(path) > GUARD_INPUT_LIMITS.pathBytes) { safe = false; return }
            const lexical = posix.resolve(access.cwd, path)
            const folded = fold(lexical)
            // A search rooted at or below a protected path reads it as surely as `cat` does; only a
            // listing, which reports names, may name one.
            // A shell glob the walk finds no secret behind names none, though its own spelling, `.env.ex*`, reads like one.
            const harmlessGlob = kind === 'read' && environmentGlob(folded) && matchesNoSecret(spelled)
            const protectedRead = folded.split('/').includes('.secrets') || resolved.instances.some((item) => within(folded, fold(item.path)))
            if (kind !== 'listing' && !harmlessGlob && dotenvSecret(folded)) hold(dotenvDenial)
            if (kind !== 'listing' && credential(folded)) hold(credentialDenial)
            if (kind !== 'listing' && protectedRead) hold(readDenial)
            if (kind !== 'listing' && inSecretPath(folded)) hold(secretPathDenial)
            if (kind === 'read') holdGitConfigRead(lexical)
            const external = !resolved.allowedRoots.some((root) => within(lexical, root))
            if (external) outside = true
            // A named file or listing outside the roots is the agent tool's to permit, its name already judged above, and the
            // application inspects only an existing regular file, or a directory to list, there. A recursive search may
            // reach a credential store under a name no rule here sees.
            const coversHome = home === undefined || within(home, folded)
            const outsideSearch = () => {
                if (!coversHome) return
                safe = false
                block(deny(`Refusing a recursive search of ${shownGuardWord(path)}: it covers the home directory, whose credential stores no name in the command shows. Search a directory below it.`, 'credential-stores'))
            }
            pathCount++
            // Another `.env*` name, such as `.envrc`, is not known to hold secrets, nor to be data.
            if (kind === 'read' && !harmlessGlob && /^\.env/.test(posix.basename(folded)) && !documentation(folded)) { safe = false; block(envLike(path)) }
            // Unenumerated secrets leave every content read unproven, and a second hard link to a
            // protected file leaves every recursive search unproven: either may reach it unnamed.
            if (kind !== 'listing' && !secretFiles || kind === 'tree' && resolved.protectedFilesLinked) safe = false
            const globbed = kind === 'tree' ? globComponents(spelled) : []
            let evidence = resolvedEvidence({ path, cwd: access.cwd, operation: kind === 'tree' ? access.skipsIgnored ? 'unignored-search' : 'search' : kind === 'listing' ? 'list' : 'read',
                ...access.skipsIgnored && globbed.length ? { glob: globbed.join('/') } : {}, ...access.hiddenHere && spelled === '.' ? { hiddenHere: true as const } : {}, ...kind === 'tree' && access.skipsIgnored && access.skipsHidden ? { entering: access.globs?.including ?? [], ...access.skipsHidden === 'directories' ? { typed: true as const } : {} } : {}, ...kind === 'tree' && access.followsLinks ? { followsLinks: true as const } : {}, ...kind === 'tree' && access.carries ? { carries: true as const } : {} })
            // The inspector reads only files outside the roots. A folder a Git command names there limits what it prints of the
            // repository, which is judged as it is with no folder named, so the folder is inspected as a listing.
            if (!evidence && external && kind === 'read' && access.revisionOperands && !inspectedLink) evidence = resolvedEvidence({ path, cwd: access.cwd, operation: 'list' })
            // A read outside the roots is the agent tool's to permit, so a link out of them, as an installed package's into a
            // store elsewhere is, matters only for where it leads, which is judged as named: a secret refuses it, the roots
            // judge it, and elsewhere it is left to the agent tool too. A link the inspector cannot resolve, or one left
            // through `..`, keeps the refusal below.
            if (!evidence && inspectedLink) {
                const landing = externalLanding({ path, cwd: access.cwd, operation: 'read' }, lexical)
                if (landing && landing.landsAt !== lexical) { visit(landing.landsAt, kind); return }
            }
            // The inspector walks no tree outside the roots, so a search there is the agent tool's unless it covers the home
            // directory; one in an agent tool's own home stays refused below.
            if (!evidence && external && kind === 'tree' && !inspectedLink && inspectionFailure === undefined && !agentHomeOf(lexical)) {
                outsideSearch()
                return
            }
            // An earlier command in the call may leave the file in a workspace, as a backup restored later in the call is; a
            // command that makes a link there runs alone, so the name still leads nowhere else.
            if (!evidence || external && evidence.identity === null && !(kind === 'read' && (access.revisionOperands || agentAreaOf(lexical)))) {
                // A spelling that leaves a link through `..`, or a path the inspector could not read, may reach a protected file.
                if (!evidence) block(deny(`Refusing ${shownGuardWord(path)}: it leads through a link the guard does not follow, or could not be inspected${inspectionFailure === undefined ? '' : ` (${inspectionFailure})`}. Name the file it leads to.`, 'secrets'))
                safe = false
                return
            }
            const canonicalName = fold(typeof evidence.canonicalPath === 'string' ? evidence.canonicalPath : lexical)
            if (kind === 'read' && !harmlessGlob && /^\.env/.test(posix.basename(canonicalName)) && !documentation(canonicalName)) { safe = false; block(envLike(path)) }
            if (kind !== 'listing' && !harmlessGlob && dotenvSecret(canonicalName)) hold(dotenvDenial)
            if (kind !== 'listing' && credential(canonicalName)) hold(credentialDenial)
            if (kind !== 'listing' && canonicalName.split('/').includes('.secrets')) hold(readDenial)
            if (kind !== 'listing' && inSecretPath(canonicalName)) hold(secretPathDenial)
            const { is, below, covers } = evidenceFacts(evidence)
            if (kind !== 'listing' && (is(secretRoot) || below(secretRoot) || secretFile(evidence) || resolved.instances.some((item) => is(item.path)))) hold(readDenial)
            if (kind !== 'listing' && resolved.secretPaths?.some(below)) hold(secretPathDenial)
            if (kind !== 'tree') return
            // The search cannot be told which files to skip: ripgrep's hidden-file filter yields to a
            // whitelist in an agent-writable ignore file, and grep has none. So a tree that holds an
            // existing protected path is not safe, and neither is one holding any `.env*` file or
            // `.secrets` directory the inspector's walk found: `grep -r KEY .` once printed an
            // undeclared sibling `.env.local` that `cat` would have stopped at. The walk sees only what
            // exists now, so the search is safe only when nothing else in the call can write first, as
            // `vercel env pull .env.local && rg KEY .` would.
            // A shell glob names only the entries it expands to, and the search's own globs leave out files it never reads, so a
            // protected path neither can reach is no reason to refuse.
            const observed = typeof evidence.canonicalPath === 'string' ? evidence.canonicalPath : lexical
            const stepsBelow = (target: string) => posix.relative(observed, target).split('/')
            const spelledPaths = (target: string) => stepsBelow(target).map((_, at, names) => posix.relative(access.cwd, posix.join(lexical, ...names.slice(0, at + 1))))
            const reaches = (target: string) => !within(target, observed) || target === observed || (globsMatchDots || globReaches(globbed, stepsBelow(target)))
                && !(access.globs && searchGlobsSkip(access.globs, spelledPaths(target), dotenvSecret(fold(target)) || resolved.instances.some(item => item.path === target)))
            // An including glob makes ripgrep read a file or enter a directory it matches though Git ignores it.
            const including = access.skipsIgnored && access.globs ? access.globs.including : []
            const included = (target: string) => within(target, observed) && including.some(glob => spelledPaths(target).some(item => fileGlobMayMatch(glob, item)))
            const walked = including.length ? resolvedEvidence({ path, cwd: access.cwd, operation: 'search' })?.sensitive as readonly string[] | null | undefined : undefined
            const listed = evidence.sensitive as readonly string[] | null
            const sensitive = listed && [...new Set([...listed, ...(walked ?? []).filter(included)])].filter(reaches)
            // A search that skips what Git ignores reads a protected path only where it is listed.
            const read = (target: string) => !access.skipsIgnored || sensitive === null || included(target)
                || sensitive.some((found) => within(fold(target), fold(found)) || within(fold(found), fold(target)))
            const reached = searchedProtections.filter((target) => (within(fold(target), folded) || covers(target)) && reaches(target))
            const present = reached.find((target) => identityOf(target) !== null && read(target))
            const unseen = sensitive?.find((found) => !documentation(fold(found)))
            // A copy carries an agent tool's settings or a guard directory to where a session loads it; a repository's own
            // `.git` it carries is committed content Git already lets a checkout hold. A walk that could not finish, or
            // evidence that does not say, leaves what the copy carries unknown.
            const carries = evidence.carried as readonly string[] | null | undefined
            const carried = access.carries ? carries === null || carries === undefined ? null : carries.find(found => posix.basename(fold(found)) !== '.git') : undefined
            if (present === undefined && sensitive !== null && unseen === undefined && carried === undefined && chainReadOnly) return
            safe = false
            const shown = (target: string) => posix.relative(access.cwd, target) || '.'
            // A protected path that exists now, or one the walk found, is refused by name.
            searchBlocker = present !== undefined || sensitive !== null && unseen !== undefined ? deny(present !== undefined
                ? `A recursive search of ${path} would read ${shown(present)}, ${(resolved.secretPaths ?? []).includes(present) ? 'a path [guards] secret_paths declares secret' : 'a declared environment instance or secrets directory'}. Search a path that does not contain it.`
                : `A recursive search of ${path} would read ${shown(unseen!)}, an environment file or secrets directory that is not a declared template. Search a path that does not contain it.`, 'secrets') : undefined
            if (searchBlocker) searchBlockers.push(searchBlocker)
            if (carried) block(deny(`Refusing to copy ${path}: it carries ${shown(carried)}, an agent tool's configuration, a guard directory, Git hooks or direnv's .envrc, which a session, Git or a shell entering the copy then runs. Copy the files it needs by name.`, 'guard-integrity'))
        }
        for (const path of access.requires ?? []) {
            const evidence = resolvedEvidence({ path, cwd: access.cwd, operation: 'read' })
            if (!evidence || evidence.identity === null) safe = false
        }
        for (const path of access.reads) visit(path, 'read')
        for (const path of access.trees) visit(path, 'tree')
        // Hidden names xargs hands a reader include an environment file's, so the directory is searched for one.
        for (const path of access.listings) visit(path, access.hiddenNames && feedsXargs ? 'tree' : 'listing')
        return safe
    }
    // A shell option or variable that makes `*` match a leading dot, set anywhere in the call.
    const globsMatchDots = input.invocations.some(invocation => invocation.words.some(word => /dotglob|glob_?dots|globignore/i.test(`${word.name ?? ''} ${word.value}`)))
    const feedsXargs = input.invocations.some(invocation => invocation.words.some(word => word.value === XARGS_INPUT))
    const readOnly = new Set<ParsedInvocation>()
    // Launcher words name a package or the launcher, never an operand.
    const cockpitArgs = (invocation: ParsedInvocation): readonly string[] | undefined => {
        const prefix = cockpitLaunch(invocation)
        return prefix === undefined ? undefined : invocation.argv.slice(prefix)
    }
    // A session runs the words after `--` as a command, with no shell, in its own directory, and exec
    // runs them in a product container that mounts the checkouts and may hold their credentials, so
    // that command is judged as one more invocation: neither admits more than the guard would. The
    // name-based denials apply to exec's command as to any other.
    // The command behind `varlock run --` is one more invocation too, run as written, so a launcher in front of it is judged
    // by its own words alone and the command as it would be without them.
    const varlockCommands = new Set<ParsedInvocation>()
    const own = new Map<ParsedInvocation, ParsedInvocation>()
    for (const [at, command] of input.invocations.entries()) {
        const runs = input.invocations[at - 1]
        if (!runs || posix.basename(runs.executable ?? '') !== 'varlock' || varlockRun(runs.argv) === undefined || !command.wrapped || !launchedBy(command, runs)) continue
        varlockCommands.add(command)
        const length = command.argv.length + 1
        for (let index = at - 1; index >= 0 && (index === at - 1 || input.invocations[index + 1]!.wrapped && launchedBy(input.invocations[index + 1]!, input.invocations[index]!)); index--) {
            const { dynamic: _, ...launcher } = input.invocations[index]!
            const last = launcher.words.flatMap((word, position) => word.role === 'argument' ? [position] : []).slice(-length)
            const words = launcher.words.filter((_, position) => !last.includes(position))
            own.set(input.invocations[index]!, { ...launcher, argv: launcher.argv.slice(0, -length), words, ...words.some(word => word.dynamic) ? { dynamic: true as const } : {} })
        }
    }
    const invocations = input.invocations.map(invocation => own.get(invocation) ?? invocation).flatMap((invocation): ParsedInvocation[] => {
        const cockpit = cockpitArgs(invocation)
        const command = cockpit && innerCommand(cockpit)
        if (!command) return [invocation]
        const inner: ParsedInvocation = { executable: command.words[0]!, argv: command.words.slice(1), cwd: invocation.cwd, wrapped: false, redirects: [],
            words: command.words.map((value, index) => ({ role: index ? 'argument' as const : 'executable' as const, value })) }
        return [invocation, inner]
    })
    const accesses = new Map(invocations.map((invocation) => {
        const cockpit = cockpitArgs(invocation)
        return [invocation, classifyReadOnlyInvocation(varlockCommands.has(invocation)
            ? { ...invocation, wrapped: false, words: invocation.words.filter(word => word.role !== 'wrapper-option-value') } : invocation, { ripgrepConfigActive: resolved.ripgrepConfigActive, ...(cockpit ? { cockpit } : {}) })]
    }))
    // A definition or a `cd` runs nothing, so it cannot create a path before a search reads it; a bare redirect writes one.
    const externalGit = (invocation: ParsedInvocation, access: ReadOnlyAccess | undefined) => invocation.executable === 'git' && access !== undefined
        && !resolved.allowedRoots.some(root => within(access.cwd, root))
    // An external Git command is reviewed execution: its repository can configure helpers that write.
    const chainReadOnly = [...accesses].every(([invocation, access]) => access !== undefined && !externalGit(invocation, access)
        || invocation.executable === null && !invocation.redirects.some((redirect) => redirect.write))
    let possibleControlCount = 0
    // A loop variable whose items are all visible inside the roots: their names are judged on the loop itself.
    const visibleLoops = new Map(invocations.filter(item => item.executable === null && item.words[0]?.role === 'definition'
        && item.words.slice(1).every(word => word.role === 'argument' && (!word.dynamic || plainGlob(word)) && inRoots(posix.resolve(item.cwd, word.value))))
        .map(item => [item.words[0]!.value, item.words.slice(1).map(word => word.value)]))
    // Values the call assigns literally, by name, as a standalone assignment.
    const literals = new Map(invocations.flatMap(item => item.executable === null ? item.words.flatMap(word => word.role === 'environment-assignment-value'
        && word.name !== undefined && !/[$`]/.test(word.value) ? [[word.name, word.value] as const] : []) : []))
    const references = (value: string) => [...value.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)].map(match => match[1]!)
    // A glob in a path's last component that a declared secret path, instance or the secrets root could
    // match, where a leading dot is matched only by one, or that lies inside one: `rg KEY var/sess*` searches the secret directory it expands to.
    const globReachesProtected = (word: string, cwd: string) => {
        const folded = fold(posix.resolve(cwd, word))
        if (inSecretPath(posix.dirname(folded))) return true
        // Any bracket expression counts as any one character, so a negated class cannot hide a match.
        const pattern = globExpression(posix.basename(folded).replace(/\[[^\]]*\]/g, '?'))
        const spelled = globsMatchDots || posix.basename(folded).startsWith('.')
        return [...secretPaths, fold(secretRoot), ...resolved.instances.map((item) => fold(item.path))]
            .some((path) => posix.dirname(path) === posix.dirname(folded) && (spelled || !posix.basename(path).startsWith('.')) && pattern.test(posix.basename(path)))
    }
    // A glob anywhere in a path whose leading components could match a declared secret path, an instance or the
    // secrets root, so it names a path at or below one.
    const globNamesProtected = (word: string, cwd: string) => {
        const parts = fold(posix.resolve(cwd, word)).split('/')
        const component = (part: string) => (!globsMatchDots && /^[*?[]/.test(part) ? '(?!\\.)' : '') + part.split(/(\*+|\?|\[[^\]]*\])/).map((piece, at) => at % 2
            ? piece.startsWith('*') ? '[^/]*' : '[^/]' : piece.replace(/[.+^${}()|[\]\\]/g, '\\$&')).join('')
        return [...secretPaths, fold(secretRoot), ...resolved.instances.map((item) => fold(item.path))]
            .some(path => parts.some((_, at) => at > 0 && new RegExp(`^${parts.slice(0, at + 1).map(component).join('/')}$`).test(path)))
    }
    // A written path holding a glob writes whatever the shell expands it to, so one that can match a guard control, or
    // lies in or can match a directory agent tools, Git or a shell load configuration from, is refused. Only a path as
    // the command spells it counts: `cp src/*.ts build/` names `build/`, not the `build/*.ts` its sources make. One
    // holding an expansion, as `$(mktemp)` does, runs, unless a name it spells is one the guard refuses.
    const unseenWrite = (invocation: ParsedInvocation, path: string, spelled = true) => {
        if (!spelled && !invocation.argv.some(word => word === path || word.endsWith(`=${path}`) || word.startsWith('-') && word.endsWith(path))) return
        if (/[*?[]/.test(path)) {
            const components = fold(posix.resolve(invocation.cwd, path)).split('/')
            const loads = (component: string) => NAMED_RUN_CONFIGURATION.has(component)
                || /[*?[]/.test(component) && component.startsWith('.') && [...NAMED_RUN_CONFIGURATION].some(name => globPattern(component).test(name))
            if (controlPathspec(path, invocation.cwd) || components.some(loads) || [...NAMED_RUN_FILES].some(name => globPattern(components.at(-1)!).test(name))) {
                holdRefusal(invocation, deny(`Refusing ${named(invocation)}: it writes to ${shownGuardWord(path)}, a glob that can match a guard control or agent configuration. Write the path out.`, 'unproven'))
            }
        } else if (/[$`]/.test(path)) { const refusal = pick([...textDenials(path, invocation.cwd), expandedTarget(invocation, path)]); if (refusal) hold(refusal) }
    }
    // Whether a command leaves the installed code a variable of the call names as it is: it neither names that code nor holds
    // an expansion that may, or only prints, lists or searches what it names.
    const readsInstalledCode = (invocation: ParsedInvocation) => invocation.executable === null
        || !invocation.dynamic && ![invocation.executable, ...invocation.argv].some(word => installedCode(fold(posix.resolve(invocation.cwd, word)), false))
        || (READING_EXECUTABLES.has(posix.basename(invocation.executable)) || ['echo', 'printf'].includes(invocation.executable)) && !visibleWrites(invocation) && !optionWrites(invocation, undefined)
            && !invocation.argv.some(arg => /^-(?:exec|ok|delete|fprint|fls)|^-[a-zA-Z]*[xX]$|^--(?:exec|pre)/.test(arg)) && invocation.redirects.every(redirect => !redirect.write || !/[$`]/.test(redirect.target))
    // The call's words as one text, each name a standalone assignment holds literally put in for its reference.
    const callText = invocations.flatMap(item => [...item.words.map(word => word.value), ...item.redirects.map(redirect => redirect.target)]).join(' ')
        .replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (spelled, name: string) => literals.get(name) ?? spelled)
    const expandedTarget = (invocation: ParsedInvocation, path: string): GuardDecision | undefined => {
        const fragment = controlFragment(callText)
        return fragment === undefined ? undefined : deny(`Refusing ${named(invocation)}: it writes or removes ${shownGuardWord(path)}, and ${expansionTargetReason(fragment)}`, 'guard-integrity')
    }
    // Whether a command makes a link, or moves or copies an existing one, which a later write could follow.
    // With `carried` false, only a link the command spells itself: `ln`, `cp -s` or `-l`, `install`, `pax` or `cpio -l`, `rsync --link-dest`,
    // or one it moves or copies.
    const makesLink = (invocation: ParsedInvocation, carried = true) => {
        const git = gitInvocation(invocation)
        const name = posix.basename(invocation.executable ?? '')
        if (carried ? createsLink(invocation, git) : !git && (['ln', 'link'].includes(name)
            || name === 'cp' && invocation.argv.some(arg => /^--(?:link|symbolic-link)$/.test(arg) || /^-[A-Za-z]*[sl]/.test(arg))
            || ['install', 'pax', 'cpio'].includes(name) && invocation.argv.some(arg => /^-[A-Za-z]*l/.test(arg))
            || name === 'rsync' && invocation.argv.some(arg => arg.startsWith('--link-dest')))) return true
        const sources = git?.verb === 'mv' ? transferOperands('mv', git.args).sources
            : ['mv', 'cp', 'install'].includes(name) ? transferOperands(name as 'mv' | 'cp' | 'install', invocation.argv).sources : []
        return sources.some(source => {
            if (!scalar(source) || Buffer.byteLength(source) > GUARD_INPUT_LIMITS.pathBytes) return true
            const evidence = resolvedEvidence({ path: source, cwd: git?.cwd ?? invocation.cwd, operation: 'read' })
            return inspectedLink || evidence?.canonicalPath !== undefined
        })
    }
    // A call that makes a symbolic link, or moves or copies an existing one, runs nothing else: its link can be moved to
    // where its text reaches a guard control or a secret, and every other path in the call was judged before the link
    // existed there. Commands in a pipeline or in the background run beside it, so those before it are held too. A copy,
    // sync, extraction or Git write that only carries links its source holds runs beside others: those links are content
    // a commit or archive already holds, and a later call meets each as a link.
    const linkMakers = invocations.filter(invocation => makesLink(invocation, false))
    // Only a command that runs once the link exists can follow it, so one link maker may end a sequential list: not
    // piped or in the background, beside no background job, and in no loop, which runs the commands before it again.
    // `:`, `true` and a bare `wait` after it read no path, unless the call can make one run something else: `enable -n`,
    // zsh's `disable`, `hash -p`, `builtin`, an alias, zsh loading, copying or removing a function (`FPATH=build;
    // autoload -U true` ran build/true), or a new PATH or FPATH. The parser also refuses a name a definition holds.
    const redefines = invocations.some(invocation => ['enable', 'disable', 'hash', 'builtin', 'alias', 'unalias', 'autoload', 'functions', 'zmodload',
        'unfunction'].includes(posix.basename(invocation.executable ?? ''))
        || invocation.words.some(word => word.role === 'environment-assignment-value' && /^(?:PATH|path|FPATH|fpath)$/.test(word.name ?? ''))
        || assignsVariable(invocation, 'PATH|path|FPATH|fpath'))
    const acting = invocations.filter(invocation => invocation.redirects.length || invocation.executable !== null
        && (redefines || !(['true', ':', 'wait'].includes(invocation.executable) && !invocation.argv.length)))
    const last = linkMakers.length === 1 && acting.at(-1) === linkMakers[0] && !linkMakers[0]!.piped && !input.loop
        && !acting.some(invocation => invocation.background)
    if (linkMakers.length && !last && acting.some(invocation => !linkMakers.includes(invocation)) || linkMakers.length > 1) {
        hold(deny(`Refusing ${named(linkMakers[0]!)} with other commands in one call: it makes or moves a symbolic link, which a later command could follow to a guard control or a secret. Make or move the link in its own call.`, 'guard-integrity'))
    }
    // Every path a call names, as a word, an option value, a redirect or a file tool's target, and every
    // directory it runs in, is checked for the Data volume spelling of a location the guard protects.
    for (const [cwd, word] of [[input.cwd, input.cwd] as const, ...input.paths.map(path => [input.cwd, path] as const),
        ...invocations.flatMap(invocation => [invocation.cwd, ...invocation.executable === null ? [] : [invocation.executable], ...invocation.argv,
            ...invocation.redirects.map(redirect => redirect.target)].map(word => [invocation.cwd, word] as const))]) {
        for (const candidate of new Set([word, word.slice(word.indexOf('=') + 1), word.slice(word.lastIndexOf(':') + 1), word.slice(word.lastIndexOf('@') + 1)])) {
            if (candidate && scalar(candidate) && aliasedLocation(posix.resolve(cwd, candidate))) hold(aliasDenial(candidate))
        }
    }
    inspectPath({ path: input.cwd, cwd: input.cwd, operation: 'cwd' })
    for (const path of input.removed) {
        if (inspectRemoval(path, input.cwd)) hold(unavailable('Removal path escapes configured roots.'))
    }
    for (const path of input.paths) inspectPath({ path, cwd: input.cwd, operation: 'write' })
    // What a path below where a `cd` by a name without ./ was named from reaches from home: a credential store, a file
    // that runs programs, or the home directory itself, through every trailing run of its names.
    // A checkout the call enters by name, as `.claude/checkouts/topic`, reads like the home directory's own `.claude`, where
    // no CDPATH entry can lead while nothing by that name is there.
    const homeHazard = (run: string, enters = false): string | undefined => {
        if (resolved.homeDirectory === undefined || run === '') return undefined
        // From a CDPATH entry above home, such as `/`, the whole run may spell the way down to home.
        if (fold(resolved.homeDirectory).endsWith(`/${fold(run)}`)) return 'the home directory itself'
        const names = run.split('/')
        for (let at = 0; at < names.length; at++) {
            const tail = fold(names.slice(at).join('/'))
            if (namesCredential(fold(posix.join(resolved.homeDirectory, tail)))) return 'a credential store'
            const configuration = HOME_RUN_CONFIGURATION.find(item => within(tail, item.path) || within(item.path, tail))
            if (configuration && !(enters && resolvedEvidence({ path: posix.join(resolved.homeDirectory, ...names.slice(at)), cwd: resolved.homeDirectory, operation: 'list' })?.identity === null)) return configuration.what
        }
        return undefined
    }
    // Where a run of names stands in home's own path, short of home, as the directory holding every user's home does: a CDPATH entry
    // above home, such as `/`, puts a cd by that name there, and a word after it can descend into home.
    const homeAncestor = (run: string): string | undefined => {
        if (resolved.homeDirectory === undefined || run === '') return undefined
        const names = resolved.homeDirectory.split('/')
        const wanted = fold(run).split('/')
        for (let at = 1; at + wanted.length < names.length; at++) {
            if (wanted.every((name, offset) => fold(names[at + offset]!) === name)) return names.slice(0, at + wanted.length).join('/')
        }
        return undefined
    }
    // After a `cd` by a name without ./, the shell may stand wherever a CDPATH entry put that name, the home directory
    // included, and only the call's text shows every way back out: here-strings, heredocs, loop lists, glued options
    // and inline code. So the text after the cd is read whole, and a word or a run of `..` that lands on a credential
    // store or a file that runs programs from home is refused.
    invocations.forEach((cd, at) => {
        const spelled = bareDirectory(cd)
        if (spelled === undefined || input.cdByName === undefined) return
        const base = posix.resolve(cd.cwd, ...posix.normalize(spelled).split('/').filter(Boolean).map(() => '..'))
        // The directories the commands after it run in below that base, where a later cd moves them.
        const cwds = [...new Set(invocations.slice(at).map(item => item.cwd).filter(cwd => within(cwd, base) && cwd !== base))]
        const after = textAfterCd(input.cdByName, spelled)
        // Quotes and backslashes join a `..` the raw text splits, as `.\./` and `'.''.'/` do, so both spellings are read.
        const unquoted = (text: string) => text.replace(/['"\\]/g, '')
        const ancestor = homeAncestor(posix.relative(base, cd.cwd))
        if (ancestor !== undefined) {
            for (const word of new Set([after, unquoted(after)].flatMap(text => text.split(/[^\w./@~+-]+/)))) {
                if (word === '' || /^[/~-]/.test(word)) continue
                const reached = posix.join(ancestor, word)
                if (!within(reached, resolved.homeDirectory!)) continue
                const hazard = reached === resolved.homeDirectory ? 'the home directory itself' : homeHazard(posix.relative(resolved.homeDirectory!, reached))
                if (hazard) hold(deny(`Refusing ${shownGuardWord(word)} after cd ${shownGuardWord(spelled)}: a shell with CDPATH set can resolve that name above the home directory, where the path reaches ${hazard}.`, 'guard-integrity'))
            }
        }
        const climbs = [after, unquoted(after)].flatMap(text => [...text.matchAll(/(?<!\.)((?:\.\.(?:\/+|(?![\w.])))+)([^\s'"`;&|<>()]*)/g)])
        const depth = Math.min(...cwds.map(cwd => posix.relative(base, cwd).split('/').length))
        for (const [, climb, rest] of climbs) {
            const hazard = cwds.map(cwd => homeHazard(posix.relative(base, posix.resolve(cwd, climb! + rest!)))).find(Boolean)
            if (hazard) hold(deny(`Refusing ${shownGuardWord(climb! + rest!)} after cd ${shownGuardWord(spelled)}: a shell with CDPATH set can resolve that name from the home directory, where the path reaches ${hazard}.`, 'guard-integrity'))
        }
        // Where the commands after it may climb back to where the cd was named from, or past it, through a run of `..`, an
        // expansion, a value held with `..` or a pattern that expands to `..`, any name they spell may be read from home.
        const climbsOut = climbs.some(([, climb]) => climb!.split('..').length - 1 >= depth) || /[$`]/.test(outsideSingleQuotes(after))
            || [input.cdByName, unquoted(input.cdByName)].some(text => /(?:^|[\s;&|(`'"])[A-Za-z_]\w*=[^\s;&|]*\.\./.test(text))
            || unquoted(after).split(/[\s;&|<>()]+/).flatMap(word => word.split('/')).some(segment => segment.startsWith('.') && /[?*[]/.test(segment) && expandsToDots(segment))
        if (climbsOut) for (const word of new Set([input.cdByName, unquoted(input.cdByName)].flatMap(text => text.split(/[^\w./@~+-]+/)))) {
            const name = word.replace(/^(?:\.{1,2}\/+|\/+)+/, '')
            const hazard = name === '' || name.startsWith('~') ? undefined : homeHazard(name, spelled.startsWith('.') && word === spelled)
            if (hazard) hold(deny(`Refusing ${shownGuardWord(word)} after cd ${shownGuardWord(spelled)}: the commands after it may climb back out of the cockpit, and a shell with CDPATH set can resolve the name from the home directory, where it reaches ${hazard}. Write \`cd ./<dir>\`.`, 'guard-integrity'))
        }
    })
    // A new worktree needs the main checkout's environment files and declared secret paths. A plain `cp`, alone in its call
    // and printing nothing, of one protected secret onto the same place in another of the agent's own checkouts of that
    // repository exposes nothing: the copy lands where the same denials keep it. Wider forms leaked: rsync uploaded to a
    // host as `host:/x/.env`, and a copy to another protected name, `certs/ .env.leak`, put a directory's files where the
    // agent could list them.
    const checkoutGroups = resolved.checkoutGroups ?? []
    const secretCopy = (): boolean => {
        const [copy] = invocations
        if (input.tool !== 'Bash' || invocations.length !== 1 || input.loop || input.paths.length || input.removed.length || !copy || copy.executable !== 'cp' || copy.wrapped
            || copy.dynamic || copy.piped || copy.background || copy.redirects.length || copy.words.some(word => word.role !== 'executable' && word.role !== 'argument')) return false
        const options = copy.argv.filter(arg => arg.startsWith('-'))
        const operands = copy.argv.filter(arg => !arg.startsWith('-'))
        if (!options.every(arg => /^-[Rrpa]+$/.test(arg)) || operands.length !== 2 || operands.some(operand => operand.includes(':'))) return false
        const [source, destination] = operands.map(operand => posix.resolve(copy.cwd, operand)) as [string, string]
        const folded = fold(source)
        if (!inRoots(source) || !(dotenvSecret(folded) || inSecretPath(folded) || resolved.instances.some(item => within(folded, fold(item.path))))) return false
        // The source's own checkout is the deepest one holding it; the destination is the same relative path in another.
        const top = checkoutGroups.flat().filter(checkout => within(source, checkout)).sort((a, b) => b.length - a.length)[0]
        if (top === undefined || source === top) return false
        const relative = posix.relative(top, source)
        if (!checkoutGroups.some(group => group.includes(top) && group.some(peer => peer !== top && posix.join(peer, relative) === destination))) return false
        const target = fold(destination)
        if (controlNameDenial(target) || plantedAgentControl(target) || executes(target, true)) return false
        // Neither is reached through a link, and the destination is no directory, where cp would put the copy inside it,
        // nor a file with another hard link.
        const read = resolvedEvidence({ path: source, cwd: copy.cwd, operation: 'read' })
        const write = resolvedEvidence({ path: destination, cwd: copy.cwd, operation: 'write' })
        return read !== undefined && read.canonicalPath === undefined && write !== undefined
            && (write.identity === null || write.links === 1)
    }
    // Host and live-key use, judged on every invocation, the matching secret copy included.
    const holdHostUse = (invocation: ParsedInvocation) => {
        const fetcher = ['curl', 'wget'].includes(posix.basename(invocation.executable ?? ''))
        if (invocation.words.some(word => ['executable', 'argument', 'environment-assignment-value', 'wrapper-option-value'].includes(word.role) && holdsLiveKey(word.value))) hold(liveKeyDenial)
        for (const word of invocation.words) {
            if (!['executable', 'argument', 'environment-assignment-value', ...fetcher ? ['heredoc-body'] : []].includes(word.role)) continue
            if (resolved.hostedDatabaseHosts.some((host) => hostUsed(word.value, host))) hold(deny('Refusing executable use of a declared hosted database host.', 'prod-hosts'))
            if (resolved.vendorHosts.some((host) => hostUsed(word.value, host))) hold(deny('Refusing executable use of a declared vendor host.', 'vendor-hosts'))
        }
    }
    // Where Varlock's own words of a `varlock run` stand among an invocation's, the launchers it is started through included.
    const varlockWords = (invocation: ParsedInvocation): Readonly<{ from: number; to: number }> => {
        if (posix.basename(invocation.executable ?? '') === 'varlock') return { from: 0, to: varlockRun(invocation.argv) ?? 0 }
        const next = invocations[invocations.indexOf(invocation) + 1]
        if (!next?.wrapped || !launchedBy(next, invocation)) return { from: 0, to: 0 }
        const [own, before] = [varlockWords(next), invocation.argv.length - next.argv.length]
        return { from: own.from + before, to: own.to + before }
    }
    if (secretCopy()) {
        holdHostUse(invocations[0]!)
        return hardDeny ?? authorityUnavailable ?? allowed
    }
    for (const invocation of invocations) {
        // Redirects, heredocs, comments and definitions are not executable host use.
        // A host passed to printf is still an argument and remains a hard denial.
        // `curl -K -` and `wget -i -` read their URLs from a heredoc.
        holdHostUse(invocation)
        // Inline interpreter code can do anything a command can, so its text meets the whole deny list.
        // A shell's string holds commands judged on their own, Varlock's words among them, which may name the file it loads.
        const loads = invocations.flatMap(({ executable, argv }) => posix.basename(executable ?? '') === 'varlock' && varlockRun(argv) !== undefined
            ? [new RegExp(`(?<=varlock\\s+)${argv.slice(0, varlockRun(argv)).map(word => word.replace(/[^\w\s]/g, '\\$&')).join('\\s+')}(?=\\s+--\\s)`, 'g')] : [])
        const codes = inlineCode(invocation).map(code => /^(?:ba|z)?sh$/.test(posix.basename(invocation.executable ?? '')) ? loads.reduce((text, words) => text.replace(words, 'run'), code) : code)
        for (const code of codes) { const refusal = pick(textDenials(code, invocation.cwd, true)); if (refusal) hold(refusal) }
        // An expansion can name the home directory however it likes, as `$(getent passwd $USER | cut -d: -f6)` does, but
        // the literal rest after it still names the file.
        for (const word of invocation.words) {
            if (!word.dynamic || !['argument', 'environment-assignment-value', 'wrapper-option-value'].includes(word.role)) continue
            const rest = /\/[^$`(){}\s]*$/.exec(word.value)
            if (rest && /[$`]/.test(word.value.slice(0, rest.index)) && restNamesCredential(rest[0].slice(1))) hold(credentialDenial)
        }
        const directory = inspectPath({ path: invocation.cwd, cwd: invocation.cwd, operation: 'cwd' })
        // A `cd` by a name without `./` may land in a CDPATH entry instead, such as the home directory or one above it,
        // so no trailing run of the names below the root may reach a credential store or a file that runs programs from
        // home, nor be the home directory itself. Where nothing exists below the root by that name, only a CDPATH entry,
        // or a `cd` the person's shell redefines, can hold it, so that holds even under a CDPATH known to be empty.
        const spelled = bareDirectory(invocation)
        const below = spelled === undefined ? undefined : resolved.allowedRoots.find(root => within(invocation.cwd, root))
        if (spelled !== undefined && below !== undefined && directory !== undefined) {
            const hazard = input.cdByName === undefined ? undefined : homeHazard(posix.relative(below, invocation.cwd), spelled.startsWith('.'))
            if (hazard) hold(deny(`Refusing cd ${shownGuardWord(spelled)}: a shell with CDPATH set can resolve the name from the home directory, where it reaches ${hazard}. Write \`cd ./<dir>\` for the directory in the cockpit.`, 'guard-integrity'))
        }
        // A redirect writes the file it names, whatever the command does to its operands.
        linking = false
        moving = false
        settingExecutable = false
        for (const redirect of invocation.redirects) {
            // A control file's own denial names the stronger boundary, so it is held last.
            if (redirect.truncate) inspectRemoval(redirect.target, invocation.cwd)
            if (redirect.write) { unseenWrite(invocation, redirect.target); inspectPath({ path: redirect.target, cwd: invocation.cwd, operation: 'write' }) }
            // `/dev/tcp/<host>/<port>` opens a connection to that host.
            if (/^\/dev\/(?:tcp|udp)\//.test(redirect.target)) {
                if (resolved.hostedDatabaseHosts.some((host) => hostUsed(redirect.target, host))) hold(deny('Refusing executable use of a declared hosted database host.', 'prod-hosts'))
                if (resolved.vendorHosts.some((host) => hostUsed(redirect.target, host))) hold(deny('Refusing executable use of a declared vendor host.', 'vendor-hosts'))
            }
        }
        const git = gitInvocation(invocation)
        unseenMembers = writesUnseenMembers(invocation, git)
        siblingWorktree = git ? worktreeBeside(invocation, git) : undefined
        linking = makesLink(invocation)
        moving = git?.verb === 'mv' || posix.basename(invocation.executable ?? '') === 'mv'
        // An extraction writes members whose names only its archive holds, so an archive the guard can list has each
        // member judged where it lands, at any depth; tar and unzip themselves refuse a member that climbs out or writes
        // through a link they made. One it cannot list runs, as any program the guard does not read does.
        const extracted = guardExtraction(invocation)
        if (extracted && extracted !== 'unmodelled' && inRoots(posix.resolve(invocation.cwd, extracted.destination))) {
            const destination = posix.resolve(invocation.cwd, extracted.destination)
            for (const entry of archiveFacts(extracted.archive, invocation.cwd, extracted.format)?.entries ?? []) {
                if (entry.startsWith('/') || entry.split('/').includes('..')) continue
                const folded = fold(posix.join(destination, entry))
                if (plantedAgentControl(folded)) hold(guardScriptLocation(folded) ? guardScriptDenial : settingsDenial(folded))
                else if (agentInstructionFile(folded)) holdRefusal(invocation, deny(`Refusing ${named(invocation)}: it extracts ${shownGuardWord(entry)}, a skill, command or agent file whose text the guard cannot read before it lands. Extract the other members, then write that file with your edit tool.`, 'agent-settings'))
            }
        }
        settingExecutable = setsExecutableBit(invocation)
        const executableName = posix.basename(invocation.executable ?? '')
        const removed = removedOperands(invocation, git)
        for (const path of removed?.paths ?? []) {
            const expanded = /[$`]/.test(path) ? expandedTarget(invocation, path) : undefined
            if (expanded) hold(expanded)
            if (inspectRemoval(path, removed!.cwd)) hold(deny(`Refusing to remove ${shownGuardWord(path)}: it is outside the configured roots and no [guards] write_paths entry covers it. Remove paths inside the cockpit or a temporary directory. ${allowOutside}`, 'outside-write'))
        }
        const operands = cockpitArgs(invocation) ?? invocation.argv
        const access = accesses.get(invocation)
        // An input redirect reads its file into the command whatever the command is: `sort < .env` prints it
        // as surely as `cat .env`, and `$(< .env)` with no command at all. The read-only profile inspects a
        // classified command's inputs; any other command's are inspected here.
        const inputs = invocation.redirects.filter((redirect) => !redirect.write).map((redirect) => redirect.target)
        if (!access && inputs.length && !inspectReadOnly({ cwd: invocation.cwd, reads: inputs, trees: [], listings: [] }, chainReadOnly) ) {
            holdSearchBlockers(invocation)
        }
        const writes: VisibleWrites | undefined = git?.verb === 'mv' ? (() => {
            const transfer = transferOperands('mv', git.args)
            return { paths: transfer.writes, reads: [], removes: false, uncertain: transfer.uncertain }
        })() : git?.verb === 'archive' ? gitArchiveWrites(git.args) : visibleWrites(invocation)
        if (writes) {
            const writeCwd = git && ['archive', 'mv'].includes(git.verb) ? git.cwd : invocation.cwd
            for (const path of writes.paths) {
                pathCount++
                unseenWrite(invocation, path, false)
                inspectPath({ path, cwd: writeCwd, operation: 'write' }, true)
                if (writes.removes) inspectRemoval(path, writeCwd)
            }
            const symbolic = posix.basename(invocation.executable ?? '') === 'ln' && invocation.argv.some(arg => arg === '--symbolic' || /^-[a-zA-Z]*s/.test(arg))
            for (const source of writes.links ?? []) inspectLinkSource(invocation, source, writeCwd, writes.paths, symbolic)
            if (writes.reads?.length && !inspectReadOnly({ cwd: invocation.cwd, reads: writes.reads, trees: [], listings: [] })) {
                hold(unavailable('Visible writer source is unavailable or unsafe to read.'))
            }
            // A form of the writer the guard does not model may write over a guard control where the modelled form is refused.
            if (writes.uncertain) holdRefusal(invocation, deny(`Refusing ${named(invocation)}: it uses a form of this writer the guard does not model, so it cannot tell where it writes. `
                + 'Use one it reads: `tar -xf <archive> -C <dir>`, `tar -czf <archive> <paths>` or `tar -tf <archive>`, `cp -R <src> <dst>` or `rsync -a <src>/ <dst>/` for a recursive copy, '
                + 'or `cp`, `mv`, `ln` and `install` with plain operands.', 'unproven'))
        } else if (!access && git?.verb !== 'add' && git?.verb !== 'commit' && !['test', '['].includes(executableName)) {
            // `test` and `[` only ask about a file.
            // Staging writes the index, never the named file, and its operands, and a commit's, are inspected as staged below.
            // A clone made outside the roots only reads its source; one inside them brings the source's guard files there.
            const clonesOut = git?.verb === 'clone' && (writerOperands(invocation, git)?.paths ?? []).some(path => !inRoots(posix.resolve(git.cwd, path)))
            const covering = git ? !clonesOut && !pathsJudgedByTree(invocation, git) : OUTSIDE_WRITERS.has(executableName)
            // A directory Git listed is judged by the paths it lists, below.
            const listed = git ? gitListing(invocation, git).listed : undefined
            for (const arg of git?.args ?? operands) {
                if (++possibleControlCount <= GUARD_INPUT_LIMITS.paths) {
                    inspectPossibleControlOperand(invocation, arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : arg, git?.cwd ?? invocation.cwd, covering && !listed?.has(arg))
                }
            }
            if (possibleControlCount > GUARD_INPUT_LIMITS.paths) hold(unavailable('Potential guard control operand limit exceeded.'))
        }
        // An output or in-place option writes as surely as an operand does, whatever grant admits the command.
        const optioned = optionWrites(invocation, git)
        for (const path of optioned?.paths ?? []) {
            pathCount++
            unseenWrite(invocation, path, false)
            inspectPath({ path, cwd: optioned!.cwd, operation: 'write' }, true)
        }
        // A download that names its own file writes that file, and one whose name the server or a glob
        // chooses, or a recursive one, writes anywhere below its directory.
        const downloads = downloadWrites(invocation)
        for (const path of [...downloads?.paths ?? [], ...decompressedWrites(invocation)]) {
            pathCount++
            unseenWrite(invocation, path, false)
            inspectPath({ path, cwd: invocation.cwd, operation: 'write' }, true)
        }
        const naming = unseenMembers
        unseenMembers = true
        for (const path of [...optioned?.covered ?? [], ...downloads?.directories ?? []]) {
            pathCount++
            inspectPath({ path, cwd: invocation.cwd, operation: 'write' }, true)
        }
        unseenMembers = naming
        // gh writes downloads into a directory and clones into a new one: a clone is judged as a write
        // with what it would hold, and a download by the guard files its names could reach there.
        const ghWrites = ghDownloads(invocation)
        for (const path of ghWrites?.clones ?? []) {
            pathCount++
            inspectPath({ path, cwd: invocation.cwd, operation: 'write' }, true)
        }
        if (ghWrites?.directory) {
            const { path, patterns, recursive } = ghWrites.directory
            pathCount++
            inspectPath({ path, cwd: invocation.cwd, operation: 'write' })
            const folded = fold(posix.resolve(invocation.cwd, path))
            const reached = recursive ? [...controlFiles, ...controlDirectories].filter(target => within(fold(target), folded))
                : controlFiles.filter(target => posix.dirname(fold(target)) === folded)
            if (reached.length && patterns && !recursive) {
                if (reached.some(target => patterns.some(pattern => globExpression(fold(pattern)).test(posix.basename(fold(target)))))) hold(controlDenial)
            }
        }
        // A writer the guard does not model writes some operand: one outside the roots is judged as a
        // write there, and a Git verb's new repository, worktree or bundle is a write wherever it is.
        const created = writerOperands(invocation, git)
        for (const path of created?.paths ?? []) {
            pathCount++
            if (git || !inRoots(posix.resolve(created!.cwd, path))) inspectPath({ path, cwd: created!.cwd, operation: 'write' }, true)
            // Inside the roots the operand is not judged as a write, but a link on its way would carry the write outside them.
            else if (!resolvedEvidence({ path, cwd: created!.cwd, operation: 'write' })) {
                hold(unavailable(`The write in ${named(invocation)} names ${shownGuardWord(path)}, which leads through a link or could not be inspected, so the guard cannot tell where the write lands.`))
            }
        }
        // Inside the roots what the writer writes is a full write, judged with everything it may cover:
        // `rsync x node_modules/@b00dea/cockpit/dist/cli.js` replaced the guard's own code, and
        // `rsync -a stage/ ./` would overwrite its script with whatever stage holds.
        for (const path of !git ? created?.destinations ?? [] : []) {
            if (inRoots(posix.resolve(created!.cwd, path))) inspectPath({ path, cwd: created!.cwd, operation: 'write' }, true)
        }
        // Archivers, copiers and recursive diffs read every file below a source, as a recursive search does.
        const sources = sourceTrees(invocation)
        const othersReadOnly = invocations.every(other => other === invocation || accesses.get(other) !== undefined || other.executable === null && !other.redirects.some(redirect => redirect.write))
        const copies = ['cp', 'rsync', 'ditto', 'scp'].includes(executableName)
        if (sources?.paths.length && !inspectReadOnly({ cwd: invocation.cwd, reads: [], trees: sources.paths, listings: [], ...sources.followsLinks ? { followsLinks: true as const } : {},
            ...copies ? { carries: true as const } : {} }, othersReadOnly)
            ) {
            holdSearchBlockers(invocation)
        }
        // A recursive copy carries everything below a source, so one that covers guard files places them where a
        // session loads them, as rsync's operands are judged; a secret it would read is named first.
        if (executableName === 'cp') for (const path of sources?.paths ?? []) inspectPossibleControlOperand(invocation, globDirectory(path), invocation.cwd, true)
        // A word whose expansion the guard cannot see decides nothing it inspects: a path read, written,
        // removed or pushed, or a cockpit command. Elsewhere it is the program's own business.
        // A reader over a loop's visible items reads names the loop was judged by.
        const loopRead = READING_EXECUTABLES.has(executableName) && !writes && !removed?.paths.length && !optioned && !git && !launchesCockpit(invocation)
            && invocation.words.every(word => !word.dynamic || /^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(word.value) && visibleLoops.has(references(word.value)[0]!))
            && new Set(invocation.words.filter(word => word.dynamic).map(word => word.value)).size <= 1
        // A reader given a glob in its last component inside the roots reads what it matches, judged by the glob's own words.
        const globRead = READING_EXECUTABLES.has(executableName) && invocation.dynamic === true && !writes && !removed?.paths.length && !optioned && !git && !launchesCockpit(invocation)
            && invocation.words.every(word => !word.dynamic || word.role === 'argument' && plainGlob(word) && inRoots(posix.resolve(invocation.cwd, word.value))
                && !globReachesProtected(word.value, invocation.cwd))
        // A word whose value the guard cannot see runs as a program the guard cannot read does; the name-based denials
        // still apply to every word it spells. Only a push, whose branch may be protected, a cockpit command, which may
        // change what agents may do, and a file gh publishes, which may be a secret, are judged by the value.
        // A PATH set on the command decides where programs are found, not what it is told to do.
        const undecided = invocation.words.find(item => item.dynamic && !(item.role === 'environment-assignment-value' && item.name === 'PATH'))
        if (undecided && !loopRead && !globRead && (git?.verb === 'push' || launchesCockpit(invocation)
            || executableName === 'gh' && /^(?:gist (?:create|edit)|release upload|(?:secret|variable) set)$/.test(invocation.argv.slice(0, 2).join(' ')))) {
            holdRefusal(invocation, deny(`Refusing ${named(invocation)}: it holds ${unseen(undecided.value)}, whose value decides which branch is pushed, which cockpit command runs or which file is published. Write the value out.`, 'unproven'))
        }
        const configuration = toolConfigurationWrite(invocation)
        if (configuration === 'configuration') hold(deny(`Refusing ${named(invocation)}: it changes the user's own tool configuration, which every later command then runs with. Pass the setting on the command line instead.`, 'guard-integrity'))
        else if (configuration === 'install') {
            outside = true
            // One sent elsewhere, by `--prefix`, `--root` or a variable such as GOBIN, could land on the installed cockpit.
            const plain = installsFromRegistry(invocation)
                && invocations.every(({ words }) => !words.some(word => word.role === 'environment-assignment-value' || word.role === 'argument' && /^[A-Za-z_]\w*=(?!=)/.test(word.value)))
            hold(deny(`Refusing ${named(invocation)}: it installs outside the configured roots, for every project on the machine. Install into the project instead.`, plain ? 'outside-write' : 'guard-integrity'))
        }
        else if (configuration === 'project') holdRefusal(invocation, npmrcDenial)
        // Printing the environment, or a variable whose name marks it as a secret, prints credentials.
        if (dumpsEnvironment(invocation)) {
            hold(deny('Refusing to print the environment or a variable named as a secret: its value is a credential. Print a non-secret variable by name, or list names with `cockpit env keys`.', 'env-dump'))
        }
        if (varlockPrintsValues(invocation)) {
            hold(deny(`Refusing ${named(invocation)}: it prints the values Varlock resolves in clear. Run the command that needs them with \`varlock run -- <command>\`, which masks them in what it prints, or check them with \`varlock load\`.`, 'env-dump'))
        }
        // Hook managers' uninstall removes the hooks a commit runs, as `--no-verify` skips them.
        if (['pre-commit', 'husky', 'lefthook'].includes(posix.basename(invocation.executable ?? '')) && invocation.argv.includes('uninstall')) {
            hold(deny(`Refusing ${named(invocation)}: it removes the repository's hooks, so later commits skip them. Leave the hooks installed.`, 'hook-bypass'))
        }
        if (readsFetchFile(invocation)) hold(deny(`Refusing ${named(invocation)}: it reads its options or URLs from a file or standard input, or runs a wgetrc command with -e, which the guard does not read and which can name where it writes, what it sends and which hosts it reaches. Name the URL and -o on the command line.`, 'guard-integrity'))
        if (printsCredential(invocation, git) && !handsGhToken(invocation, input.invocations)) hold(deny(`Refusing ${named(invocation)}: it prints a credential or a URL that can carry one. Use the credential through the tool that owns it.`, 'credential-stores'))
        // A remote URL is printed as configured, so it is refused only when one carries a password or token.
        else if (printsRemoteUrl(git) && remoteCredentials(git!.cwd)) {
            hold(deny(`Refusing ${named(invocation)}: a remote URL or http header this repository configures carries a credential, which it would print. Read one key with \`git config --get <key>\` instead.`, 'credential-stores'))
        }
        // A copy of cockpit run by node, or by deno or bun, which run Node's modules as well, is cockpit under another path:
        // its sync would bind the guard to that copy, which the agent can edit, so sync and upgrade run only from the installed package.
        const scriptOperands = ['node', 'nodejs', 'deno', 'bun'].includes(executableName) ? invocation.argv.filter(arg => !arg.startsWith('-')) : []
        const nodeScript = ['deno', 'bun'].includes(executableName) && scriptOperands[0] === 'run' ? scriptOperands[1] : scriptOperands[0]
        const copied = nodeScript !== undefined && inRoots(posix.resolve(invocation.cwd, nodeScript)) && !cockpitCommand(invocation)
            && manifestFacts(nodeScript, invocation.cwd)?.name === '@b00dea/cockpit'
        if (copied && /^(?:sync|upgrade)$/.test(invocation.argv[invocation.argv.indexOf(nodeScript!) + 1] ?? '')) {
            hold(deny(`Refusing ${named(invocation)}: it runs sync or upgrade from a copy of cockpit, which would make the guard run that copy. Run the installed package instead: \`${installedSyncLine(resolved.configPath)}\`.`, 'guard-integrity'))
        }
        // `gh api` writes repository state outside any push the guard sees: a ref, a file committed to a
        // branch, a merge, or branch protection.
        const api = posix.basename(invocation.executable ?? '') === 'gh' && invocation.argv[0] === 'api' ? ghApiCall(invocation.argv.slice(1)) : undefined
        if (api?.merges) mergeDeferred ??= apiMergeDeferred
        if (api?.writes) {
            const protectedBranch = (name: string | undefined) => name !== undefined && resolved.protectedBranches.includes(decodeURIComponent(name))
            const ref = /git\/refs\/heads\/(.+)$/.exec(api.endpoint)?.[1]
            const fieldBranch = api.fields.map(field => /^(?:branch|base)=(.*)$/.exec(field)?.[1]).find(protectedBranch)
            // A name with a query, an escape or a dot segment may be a protected branch's under another spelling.
            const plainRef = ref !== undefined && ref.split('/').every(part => /^(?!\.{1,2}$)[\w.@+-]+$/.test(part))
            if (plainRef && api.method === 'DELETE' && !protectedBranch(ref)) hold(remoteDeletion)
            else if (ref !== undefined && (api.method === 'DELETE' || protectedBranch(ref) || api.fields.some(field => /^force=true$/.test(field)))
                || protectedBranch(/(?:^|\/)branches\/([^/?]+)/.exec(api.endpoint)?.[1]) || fieldBranch !== undefined) {
                hold(deny('Refusing a GitHub API write that moves, forces or deletes a branch, commits or merges into a protected branch, or changes branch protection: push to a work branch instead.', 'protected-push'))
            }
        }
        // gh's own commands that force or delete a repository's branches, or change who may. The host enforces branch
        // protection, required checks and reviews included, on every merge, so a merge runs; one with `--admin`, which
        // bypasses it, is left to the agent tool's own permissions.
        const gh = posix.basename(invocation.executable ?? '') === 'gh' ? invocation.argv.filter((arg, at) => !arg.startsWith('-') && !['-R', '--repo'].includes(invocation.argv[at - 1] ?? '')).slice(0, 2).join(' ') : ''
        if (gh === 'pr merge') {
            if (invocation.argv.some(arg => /^--admin(?:=(?!false$).*)?$/.test(arg))) mergeDeferred = adminMergeDeferred
        } else if (gh === 'repo sync' && invocation.argv.some(arg => arg === '--force' || /^-[a-zA-Z]*f/.test(arg))
            || gh === 'repo delete' || gh === 'repo edit' && invocation.argv.some(arg => /^--(?:default-branch|visibility|enable-|allow-update-branch|delete-branch-on-merge)/.test(arg))) {
            hold(deny(`Refusing ${named(invocation)}: it overwrites or deletes a repository's branches, or changes its default branch, visibility or merge settings.`, 'gh-publish'))
        } else if (['repo rename', 'repo archive', 'repo unarchive'].includes(gh)) {
            holdRefusal(invocation, deny(`Refusing ${named(invocation)}: it renames or archives the repository on its host.`, 'gh-publish'))
        } else if (GH_PUBLISHES.test(gh)) {
            holdRefusal(invocation, deny(`Refusing ${named(invocation)}: it publishes or changes a release, sets or deletes a secret or variable, or deletes from the repository's host.`, 'gh-publish'))
        }
        // Exported variables reach every later command in the call, so they steer it as a prefix assignment does.
        const program = posix.basename(invocation.executable ?? '')
        const assigned = [...invocation.words.filter((word) => word.role === 'environment-assignment-value') as ReadonlyArray<{ readonly value: string; readonly name?: string }>,
            ...['export', 'declare', 'typeset', 'readonly', 'local'].includes(program) ? invocation.argv.filter(arg => /^[A-Za-z_][A-Za-z0-9_]*(?:\[.*?\])?\+?=/s.test(arg))
                .map(arg => ({ name: assignedName(arg), value: arg.slice(arg.indexOf('=') + 1) })) : []]
        // A trace variable holding a path appends Git's trace to that file, on the git command it prefixes or every later one.
        for (const { name, value } of assigned) if (/^GIT_TRACE/.test(name ?? '') && /[/$`]/.test(value)) {
            // A name an earlier assignment in the call holds literally stands for that value.
            const path = value.replace(/^af_unix:(?:stream:|dgram:)?/, '').replace(/\$\{?([A-Za-z_]\w*)\}?/g, (spelled, held: string) => literals.get(held) ?? spelled)
            pathCount++
            unseenWrite(invocation, path)
            inspectPath({ path, cwd: invocation.cwd, operation: 'write' }, true)
        }
        // A value held for a later word names the path that word writes, which the guard then cannot see; a value that is a
        // command line, as an editor or ssh command Git runs is, names each path it writes as a word.
        for (const { value } of assigned) {
            if (!value) continue
            const words = /\s/.test(value) ? value.split(/[^\w./@~+-]+/).filter(Boolean) : /[$`]/.test(value) ? [] : [value]
            for (const word of words) {
                const control = controlNameDenial(fold(posix.resolve(invocation.cwd, word.startsWith('~/') && home !== undefined ? resolved.homeDirectory + word.slice(1) : word)))
                if (control && !(control === unreadInstalledCodeDenial && invocation.executable === null && invocations.every(readsInstalledCode))) hold(control)
            }
        }
        // A prefix assignment reaches only the command it prefixes; an exported or standalone one reaches every later command too.
        const persists = invocation.executable === null || ['export', 'declare', 'typeset', 'readonly', 'local'].includes(program)
        const reachesGit = git !== undefined || persists && invocations.slice(invocations.indexOf(invocation) + 1).some(later => gitInvocation(later) !== undefined)
        // curl reads no configuration file when its first argument is -q.
        const fetches = (item: ParsedInvocation) => posix.basename(item.executable ?? '') === 'wget'
            || posix.basename(item.executable ?? '') === 'curl' && !['-q', '--disable'].includes(item.argv[0] ?? '')
        const reachesFetcher = fetches(invocation) || persists && invocations.slice(invocations.indexOf(invocation) + 1).some(fetches)
        for (const assignment of assigned) {
            const steered = steers(assignment, reachesGit, reachesFetcher)
            if (steered) hold(deny(`Refusing ${named(invocation)}: ${steered.why}.`, steered.rule))
        }
        // Removing a session marker, or every variable with `env -i`, hides that an agent runs what follows: so does any
        // builtin handed one by name (`printf -v`, `read`, `typeset +x`, `export -n`, `vared`, a loop's variable), a wrapper
        // option that removes one (`env -u`, `arch -d`) and an expansion that assigns one (`${CLAUDECODE::=}`).
        if (assignsVariable(invocation, SESSION_MARKERS) || invocation.clearsEnvironment
            || invocation.words.some(word => word.role === 'wrapper-option-value' && handsVariable(SESSION_MARKERS).test(word.value) || SESSION_MARKER_ASSIGNED.test(word.value))) {
            holdRefusal(invocation, deny(`Refusing ${named(invocation)}: it removes the variable that marks the agent's session, or the whole environment. Run it without removing it.`, 'guard-integrity'))
        }
        // Assignment values and loop items are visible even where the words that use them are not:
        // `f=.env; nl "$f"` and `for f in .env; do nl "$f"; done` read the names they hold.
        const held = invocation.words.filter((word) => word.role === 'environment-assignment-value' || invocation.executable === null && word.role === 'argument')
        // An unexpanded glob in a command's own words names whatever it matches.
        const globs = !access ? invocation.words.filter((word) => word.dynamic && word.role === 'argument' && /[*?[]/.test(word.value)) : []
        // A reader's glob in the roots, such as `src/.*`, reads what is there: where the walk finds no secret it matches, none
        // is. Some shells match `..` with it too, which a recursive reader follows, so the directory above is walked then. The
        // walk lists real paths, and a link it meets, which the glob may match, leaves the answer unknown.
        const meetsNoSecret = (value: string): boolean => {
            const [base, parts] = [posix.resolve(invocation.cwd, globDirectory(value)), globComponents(value)]
            const from = expandsToDots(parts[0] ?? '') ? posix.dirname(base) : base
            if (!globRead || parts.length !== 1 || !inRoots(from) || input.loop
                || !invocations.slice(0, invocations.indexOf(invocation)).every(earlier => readOnly.has(earlier) || accesses.get(earlier) !== undefined)) return false
            const evidence = resolvedEvidence({ path: from, cwd: invocation.cwd, operation: 'search', followsLinks: true })
            const [found, walked] = [evidence?.sensitive as readonly string[] | null | undefined, typeof evidence?.canonicalPath === 'string' ? evidence.canonicalPath : from]
            return Array.isArray(found) && inRoots(walked) && !found.some(path => !documentation(fold(path)) && (from !== base || globReaches(parts, posix.relative(walked, path).split('/'))))
        }
        for (const word of [...held, ...held.flatMap(item => defaultWords(item.value).map(value => ({ role: item.role, value }))), ...globs]) {
            // An expansion hides where a path starts, never what its later components can match: `"$PWD"/.se*`
            // still reaches `.secrets`, so only the components after the last expanded one are judged.
            const expanded = globs.includes(word) && word.value.includes('$')
            const parts = word.value.split('/')
            const lexical = expanded ? parts.slice(parts.findLastIndex(part => part.includes('$')) + 1).join('/') : posix.resolve(invocation.cwd, word.value)
            const folded = fold(lexical)
            const glob = globs.includes(word) || held.includes(word) && plainGlob(word)
            // A shell glob matches a leading dot only when it spells one, so `*` reaches no `.env`, in any component:
            // `.se*/creds.json` reads inside `.secrets`. A key file a glob matches inside the roots is the project's,
            // and a credential store is judged by its directory.
            const components = folded.split('/')
            const secret = glob ? !(globs.includes(word) && meetsNoSecret(word.value)) && components.some((component, at) => component.startsWith('.') && /[*?[]/.test(component)
                && SECRET_SAMPLES.some((name) => name.startsWith('.') && (at === components.length - 1 || name === '.secrets') && globPattern(component).test(name)))
                || !expanded && (credential(posix.dirname(folded))
                || plainGlob(word) && globReachesProtected(word.value, invocation.cwd) || globNamesProtected(word.value, invocation.cwd))
                : secretNameDenial(folded) !== undefined
            if (secret) hold(deny(`Refusing ${invocation.executable === null ? 'this command' : named(invocation)}: it holds ${shownGuardWord(word.value)}, which names or can match an environment file, secrets directory, declared instance or credential store. Name the files it needs.`, 'secrets'))
        }
        // Words that spell a forced or protected-branch push, or skipped hooks, through a launcher the guard does not
        // know are refused as the push itself is; Git's own words meet the exact push rules above.
        if (!git) {
            const spelled = [invocation.executable ?? '', ...invocation.argv]
            const launches = invocations[invocations.indexOf(invocation) + 1]
            // The git a launcher runs, through another launcher too, is judged where it acts.
            let run = invocation
            for (let next = launches; next?.wrapped && launchedBy(next, run); next = invocations[invocations.indexOf(next) + 1]) run = next
            const launched = gitInvocation(run)
            const refusal = pick(gitWordsDenials(spelled, launched && protectedForPush(run, launched)))
            if (refusal) hold(refusal)
            // A push whose destination Git would resolve is refused, unless the launched git is judged with the repository's facts.
            if ((!refusal || actionOf(refusal) !== 'deny') && spelledPushes(spelled).includes(uncertainPush) && !(launches?.wrapped && launchedBy(launches, invocation))) {
                holdRefusal(invocation, deny(`Refusing ${named(invocation)}: it spells a push whose destination Git resolves from the repository, which the guard does not read through this program. Name the branch, \`git push origin <branch>:<branch>\`, or run git push itself.`, 'protected-push'))
            }
        }
        // Any program may read, print or send what it names, whatever it is and wherever the word sits, after a
        // launcher, in a substitution or fed through a pipe, so naming a secret refuses it. A declared rule admits
        // a command the profile cannot classify, but never past the secret names or the roots: macOS `cat a .env -x`
        // prints .env before it rejects -x, and `git show HEAD:.env` prints a committed one. Each argument is judged
        // whole, after `=` and after `:`. A visible writer's operands already meet the stronger mutation and link
        // denials above, and a classified read's paths the read checks, so only the roots are judged here for the rest.
        const unclassified = !access && !writes && !removed?.paths.length
        // Words of a nested command, after cockpit's `--` or the program a launcher runs, are judged as
        // that command, so they are not paths this one reads; nor is the cockpit launcher.
        const followed = invocations[invocations.indexOf(invocation) + 1]
        const nestedFrom = cockpitArgs(invocation) ? (invocation.argv.indexOf('--') < 0 ? invocation.argv.length : invocation.argv.indexOf('--'))
            : followed?.wrapped && launchedBy(followed, invocation) ? invocation.argv.length - followed.argv.length - 1 : invocation.argv.length
        // A sed or awk script, or a search pattern, is the program's text, not a path it reads: `rg '\.env' docs` runs.
        const scriptAt = ['sed', 'awk', 'grep', 'rg', 'jq'].includes(executableName) && !invocation.argv.some(arg => /^(?:--expression|--regexp|--file|--from-file)(?:=|$)|^-[a-zA-Z]*[ef]$/.test(arg))
            ? invocation.argv.findIndex((arg, at) => !arg.startsWith('-') && !inPlaceSuffix(invocation.argv, at)) : -1
        // `test`, `[` and Git's listers of paths report whether a path exists, is ignored or is tracked, never what it holds.
        // The shell keeps the last word of a command in `$_`, where a later one could take the name from.
        const namesOnly = (['test', '['].includes(executableName) || git !== undefined && GIT_PATHSPEC_LISTERS.has(git.verb)) && !/\$\{?_(?!\w)|!\$/.test(callText)
        const launch = cockpitLaunch(invocation)
        const launcherPath = (lexical: string) => launch !== undefined && [invocation.executable!, ...invocation.argv.slice(0, launch)]
            .some((spelled) => spelled.includes('/') && posix.resolve(invocation.cwd, spelled) === lexical)
        const varlockOwn = varlockWords(invocation)
        // Removing a file reads nothing, so in a workspace a remover may name any.
        const clears = (lexical: string) => REMOVERS.has(executableName) && removed !== undefined && !inRoots(lexical) && workspaceLanding(lexical, invocation.cwd)
        const harmlessGlobs = new Set(globs.filter(word => plainGlob(word) && environmentGlob(fold(word.value)) && meetsNoSecret(word.value)).map(word => word.value))
        for (const [position, spelled] of invocation.argv.entries()) {
            const word = programText(invocation, position) ? withoutKeyFields(spelled) : spelled
            // `varlock run` loads the environment file or directory it is given and masks its values. A file it cannot parse as
            // one, it quotes in the error, so any other secret stays refused as its input.
            const wordSecret = (folded: string) => {
                const secret = secretNameDenial(folded)
                const loaded = position >= varlockOwn.from && position < varlockOwn.to && secret !== credentialDenial
                    && (/(?:^|\/)\.env\.[^/]*$|\.env$/.test(folded) || word.endsWith('/') || resolved.instances.some(item => folded === fold(item.path)))
                return loaded ? undefined : secret
            }
            // `git log -L <range>:<file>` names its file after the colon; the range may start with `/`, a regular expression.
            const candidates = git && invocation.argv[position - 1] === '-L' ? [word.slice(word.lastIndexOf(':') + 1)] : undefined
            // An attached short option value, as in `sed -f.env`, is a candidate too.
            const attached = /^-[^-]/.test(word) && word.length > 2 ? [word.slice(2)] : []
            // So is one after flags grouped before it, `base64 -di.env`, though only as a name: it may as well be a pattern.
            const grouped = /^-([A-Za-z0-9]+)/.exec(word)?.[1]!.length ?? 0
            for (let at = 3; at <= grouped + 1 && at < word.length; at++) {
                const secret = wordSecret(fold(posix.resolve(git?.cwd ?? invocation.cwd, word.slice(at))))
                if (secret && !hardDeny) hold(secret)
            }
            const defaults = defaultWords(word)
            // `@file` is how curl and gh name a file whose content they send.
            for (const candidate of new Set(candidates ?? [word, word.slice(word.indexOf('=') + 1), word.slice(0, Math.max(word.indexOf(':'), 0)), word.slice(word.lastIndexOf(':') + 1), word.slice(word.lastIndexOf('@') + 1), ...attached, ...defaults])) {
                if (!candidate || candidate.startsWith('-') || !scalar(candidate)) continue
                // Git resolves its operands from the directory -C names.
                const lexical = posix.resolve(git?.cwd ?? invocation.cwd, candidate)
                const folded = fold(lexical)
                // A classified Git, search or script read's words, patterns and option values among them, meet the read checks above instead.
                const secret = namesOnly || position === scriptAt || clears(lexical) || access && (git || ['sed', 'awk', 'grep', 'rg', 'jq'].includes(executableName))
                    || candidate === spelled && harmlessGlobs.has(spelled) ? undefined : wordSecret(folded)
                // A writer's own refusal of the same name says more, so it stands.
                if (secret && !hardDeny) hold(secret)
                if (!unclassified || sshKeys.has(folded)) continue
                // Every spelling counts here, `@file` and attached values included, so an allow answer never covers an outside
                // path. Git resolves its operands from its own directory, which the Git checks above inspect.
                if (position < nestedFrom && position !== scriptAt && !gitInvocation(invocation) && !URL_OPERAND.test(word) && !launcherPath(lexical) && (posix.isAbsolute(candidate) || candidate.split('/').includes('..')) && !lexical.startsWith('/dev/') && !inRoots(lexical)) outside = true
                holdGitConfigRead(lexical)
            }
        }
        const externalAccess = access ?? classifyReadOnlyInvocation({ ...invocation, redirects: invocation.redirects.filter(item => !item.write) }, { ripgrepConfigActive: resolved.ripgrepConfigActive })
        const external = externalAccess && [externalAccess.cwd, ...externalAccess.reads, ...externalAccess.trees, ...externalAccess.listings]
            .some(path => { const lexical = posix.resolve(externalAccess.cwd, path); return !descriptor(lexical) && !inRoots(lexical) })
        // A read-only Git command in a repository outside the roots is left to the agent tool, as a named file is. Its
        // repository's configured helpers run with it, so nothing else in the call may write and change what it prints.
        const outsideGit = externalGit(invocation, access)
        const restReadOnly = invocations.every(other => other === invocation || accesses.get(other) !== undefined || other.executable === null && !other.redirects.some(redirect => redirect.write))
        // A loop body reading `"$f"` is read-only when it is for each item the loop hands it.
        const loopAccesses = loopRead && invocation.dynamic ? (() => {
            const variable = references(invocation.words.find(word => word.dynamic)!.value)[0]!
            const { dynamic: _, ...literal } = invocation
            return visibleLoops.get(variable)!.map(item => classifyReadOnlyInvocation({ ...literal,
                argv: invocation.argv.map(arg => /^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(arg) ? item : arg),
                words: invocation.words.map(word => word.dynamic ? { role: word.role, value: item } : word) },
                { ripgrepConfigActive: resolved.ripgrepConfigActive }))
        })() : undefined
        const globAccess = globRead ? spelledAccess(invocation, { ripgrepConfigActive: resolved.ripgrepConfigActive }) : undefined
        if (loopAccesses?.length && loopAccesses.every(item => item !== undefined && inspectReadOnly(item, chainReadOnly))) readOnly.add(invocation)
        else if (globAccess && inspectReadOnly(globAccess, chainReadOnly, meetsNoSecret)) readOnly.add(invocation)
        else if (access && inspectReadOnly(access, chainReadOnly || outsideGit && restReadOnly)) readOnly.add(invocation)
        // A wrapper, a `sh -c` string or an assignment keeps a command from counting as read-only, but does not
        // change what it reads: a search it runs is refused for a secret it would reach, as the bare command is.
        else if (!access && (invocation.wrapped || invocation.words.some(word => word.role === 'environment-assignment-value'))) {
            const bare = spelledAccess(invocation, { ripgrepConfigActive: resolved.ripgrepConfigActive })
            if (bare && !inspectReadOnly(bare, chainReadOnly)) holdSearchBlockers(invocation)
        }
        else holdSearchBlockers(invocation)
        // A cockpit command its own table does not admit (sync and upgrade publish policy) is refused,
        // however it is spelled and whatever a grant says.
        if (cockpitCommand(invocation) && !readOnly.has(invocation) && !resolved.cockpitInvocations.some((profile) => foldGuardProgram(profile.executable) === invocation.executable
            && profile.cwd === invocation.cwd && profile.argv.length === invocation.argv.length && profile.argv.every((word, at) => word === invocation.argv[at]))) {
            // A word reaching into the installed package without running it reads or copies the guard's own code.
            // A package manager reading the registry about the package, as `npm view @b00dea/cockpit versions`, runs nothing.
            const registryRead = ['npm', 'pnpm', 'yarn', 'bun'].includes(executableName) && /^(?:view|v|info|show|outdated|ls|list|why|explain|search)$/.test(invocation.argv.find(arg => !arg.startsWith('-')) ?? '')
            const launches = !registryRead && launchesCockpit(invocation)
            // A package manager's spelling, as `pnpm exec cockpit check` or `npm run cockpit:check`, is refused with the
            // spelling to use: the launcher takes options of its own, so its words do not say which command runs, and
            // an agent respells it without a person being asked.
            const operands = invocation.argv.filter(word => !word.startsWith('-'))
            const spelled = ['exec', 'x', 'run', 'run-script'].includes(operands[0] ?? '') ? operands[1] : operands[0]
            if (launches && cockpitLaunch(invocation) === undefined && (spelled === 'cockpit' || spelled?.startsWith('cockpit:'))) {
                hold(deny(`Refusing ${named(invocation)}: it runs cockpit through a launcher that takes options of its own, so the guard cannot tell which cockpit command runs. Spell it \`./node_modules/@b00dea/cockpit/bin/cockpit.mjs <command>\` or \`npx --no cockpit <command>\`.`, 'guard-integrity'))
            } else if (launches) {
                // A command only a person runs on this configuration is theirs to approve. A package manager installing or
                // removing cockpit changes the code the guard runs, and reads configuration and environment the guard does
                // not see, so it stays guard-integrity's; anything else, such as a command on
                // another configuration, could publish guards from a file an agent wrote.
                const person = (resolved.personInvocations ?? []).some(profile => foldGuardProgram(profile.executable) === invocation.executable
                    && profile.cwd === invocation.cwd && profile.argv.length === invocation.argv.length && profile.argv.every((word, at) => word === invocation.argv[at]))
                holdRefusal(invocation, deny(`Refusing ${named(invocation)}: only a person runs this cockpit command here. That is \`approve\`, an applied reset with no declared seed, a profile that mounts an operator-gated sibling, or a command on another cockpit's configuration.`,
                    person ? 'cockpit-person-commands' : 'guard-integrity'))
            }
        }
        // What a command reads or runs outside the roots is the agent tool's to permit.
        if (external) outside = true
        if (!git) continue
        // `git apply` and `git am` write the paths a patch's headers name, below the top of the work tree.
        const patchFiles = ['apply', 'am'].includes(git.verb) ? appliedPatches(git) : undefined
        if (patchFiles === null) holdRefusal(invocation, deny(`Refusing ${named(invocation)}: it applies a patch whose target paths the guard cannot read, from standard input or with -p, --directory or --unsafe-paths. Name a patch file and apply it with the default paths.`, 'unproven'))
        for (const file of patchFiles ?? []) {
            let evidence: JsonSnapshot | undefined
            try { evidence = snapshotJson(inspect({ path: file, cwd: git.cwd, operation: 'patch' })) } catch (error) { inspectionFailure = errorCause(error) }
            const targets = record(evidence) && evidence.status === 'resolved' && evidence.path === posix.resolve(git.cwd, file) && strings(evidence.targets) ? evidence.targets : undefined
            // A patch that names no path the guard can read, such as a mail whose body is base64 or
            // quoted-printable, still applies: `git am` decodes it first.
            if (!targets?.length) { holdRefusal(invocation, deny(`Refusing ${named(invocation)}: the guard could not read the target paths of ${shownGuardWord(file)}, an encoded mail body, headers it does not parse, or no diff at all. Apply a patch file inside the cockpit with plain headers.`, 'unproven')); continue }
            // The work tree's top is the working directory or one above it.
            const tops: string[] = []
            for (let directory = git.cwd; inRoots(directory); directory = posix.dirname(directory)) { tops.push(directory); if (directory === '/') break }
            for (const target of targets) for (const top of tops) {
                pathCount++
                inspectPath({ path: target, cwd: top, operation: 'write' })
            }
        }
        // Git changes directory as the system does, resolving `..` from where a link leads, so each
        // directory is inspected as spelled rather than by the path `cwd` names.
        for (const directory of git.directories) inspectPath({ ...directory, operation: 'cwd' }, false, outsideGit && restReadOnly)
        const globals = gitGlobalOptions(invocation.argv)
        // A worktree another repository makes outside the roots is no checkout of this cockpit.
        const elsewhere = (!inRoots(git.cwd) || git.uncertain) && !(created?.paths ?? []).some(path => inRoots(posix.resolve(git.cwd, path)))
        const programKey = globals.keys.find(key => GIT_PROGRAM_KEY.test(key) && (!GIT_TERMINAL_KEY.test(key) || !globals.terminal.every(program => LITERAL_PROGRAM.test(program))))
        if (programKey) hold(deny(`Refusing \`git -c ${programKey}\`: that key chooses a program Git runs or where it loads configuration from, such as the hooks. ${GIT_TERMINAL_KEY.test(programKey) ? `Give it one program with literal arguments: \`git -c ${programKey}=cat\`.` : 'Run the command without it.'}`, 'git-environment'))
        // The shell runs a pager or editor, so what its command line names is judged.
        for (const program of globals.terminal) { const refusal = pick(textDenials(program, git.cwd)); if (refusal) hold(refusal) }
        // Another verb is an alias or a `git-<name>` program, which may push: its words meet the push rules.
        const aliasPush = git.verb && !GIT_VERBS.has(git.verb) ? pick(pushDecisions(git.args, () => everyBranch, undefined, true).filter(push => push !== uncertainPush)) : undefined
        if (aliasPush) {
            hold(deny(`Refusing ${named(invocation)}: \`git ${shownGuardWord(git.verb).slice(1, -1)}\` is not one of Git's own commands, and its words spell a forced push, a remote branch deletion or a push to a protected branch.`, aliasPush.rule!))
        }
        // Listing worktrees reads the repository alone, so --git-dir is another way to name it, as -C is; adding one outside
        // the roots from a repository in a workspace touches nothing but the agent's own.
        const before = invocation.argv.slice(0, invocation.argv.indexOf('worktree'))
        const gitDirectories = before.flatMap((arg, at) => arg.startsWith('--git-dir=') ? [arg.slice('--git-dir='.length)] : arg === '--git-dir' ? [before[at + 1] ?? ''] : [])
        const namesRepository = git.verb === 'worktree' && before.every((arg, at) => arg.startsWith('--git-dir') || before[at - 1] === '--git-dir')
            && (git.args[0] === 'list' || git.args[0] === 'add' && elsewhere && gitDirectories.every(path => workspaceLanding(posix.resolve(git.cwd, path), git.cwd)))
        if (gitDirectories.some(path => !inRoots(posix.resolve(git.cwd, path)))) outside = true
        if (git.uncertain && globals.other && !namesRepository) holdRefusal(invocation, deny('Refusing Git with --git-dir, --work-tree, --namespace or --config-env: they point Git at state the guard does not inspect. Run Git from the repository, or with -C <directory>.', 'guard-integrity'))
        // Git accepts any unambiguous abbreviation of a long option.
        if (git.args.some(arg => /^--no-veri(?:f|fy)?$/.test(arg)) || git.verb === 'commit' && git.args.some(arg => /^-[a-zA-Z]+$/.test(arg) && /^[^mFcCtSu]*n/.test(arg.slice(1)))) {
            hold(deny('Refusing `--no-verify`: it skips the repository\'s hooks. Run the command without it, and fix what a hook reports.', 'hook-bypass'))
        }
        if (gitProgramOption(git)) hold(deny('Refusing a Git transfer that names the program to run on the other side (--upload-pack, --receive-pack or --exec). Run it without that option.', 'git-environment'))
        const protectedHere = protectedIn(invocation, git)
        const protectedName = (name: string | undefined) => name !== undefined && protectedHere.branches.some(branch => name === branch || name === `refs/heads/${branch}`)
        // An earlier command in the call (`git switch main && git push`) can move the branch the facts
        // describe, so a decision that rests on the current branch needs every earlier command to be read-only.
        const index = invocations.indexOf(invocation)
        const headMayMove = invocations.slice(0, index).some((earlier) => BRANCH_SWITCHERS.has(gitInvocation(earlier)?.verb ?? ''))
        // A fetch earlier in the call changes FETCH_HEAD and remote-tracking refs, which the tree checks resolve before it runs.
        const revisionMayMove = headMayMove || invocations.slice(0, index).some((earlier) => gitInvocation(earlier)?.verb === 'fetch')
        const headMoved = (rule: GuardRuleName) => deny(`Refusing ${named(invocation)} after a command that can change the current branch, which this command acts on. Run it in its own call.`, rule)
        if (git.verb === 'push' || git.verb === 'send-pack') {
            const operands = git.args.filter(arg => !arg.startsWith('-'))
            if (headMayMove && (operands.length < 2 || operands.slice(1).some(ref => /^\+?(?:HEAD|@)(?::|$)/.test(ref)))) holdRefusal(invocation, headMoved('protected-push'))
            const deletion = gitRemoteBranchDeletion(git)
            // Alone in its call, so nothing beside it changes what the guard asked.
            const refusal = deletion !== undefined && invocations.length === 1 && !globals.keys.length ? remoteDeletionRefusal(git.cwd, deletion.branch, deletion.expected) : remoteDeletion
            const decision = pick(pushDecisions(git.args, protectedForPush(invocation, git), branchFacts(git.cwd), globals.keys.length > 0 || git.uncertain || git.verb !== 'push').map(found => found === remoteDeletion ? refusal : found))
            // The command one of these refusals fills in acts in the repository this one names, not in the one the call starts in.
            const there = (found: GuardDecision): GuardDecision => (found.rule === 'remote-branch-delete' || found.rule === 'force-push') && git.directories.length
                ? { ...found, reason: found.reason.replaceAll('`git push ', () => `\`git -C ${formatShellCommand([git.cwd])} push `) } : found
            if (decision === uncertainPush) holdRefusal(invocation, decision)
            else if (decision) hold(there(decision))
        }
        // New commits only append; these rewrite the current branch's history, or move a branch outright.
        const positional = git.args.filter(arg => !arg.startsWith('-'))
        const rewritesHead = git.verb === 'commit' && longOption(git.args, '--amend', 4) || git.verb === 'filter-branch' || git.verb === 'filter-repo'
            || git.verb === 'rebase' && !git.args.some(arg => ['--continue', '--abort', '--skip', '--quit', '--edit-todo', '--show-current-patch'].includes(arg))
            // Before `--`, a name with no dot or slash, or a revision spelling, is the commit reset moves to.
            || git.verb === 'reset' && (git.args.indexOf('--') < 0 ? positional : git.args.slice(0, git.args.indexOf('--')).filter(arg => !arg.startsWith('-')))
                .some(arg => !['HEAD', '@'].includes(arg) && (/[~^]|@\{|^[0-9a-f]{7,40}$/i.test(arg) || !/[./]/.test(arg)))
            // With a mode, reset takes no paths: every word before `--` is the commit it moves the branch to.
            || git.verb === 'reset' && ([['--hard', 3], ['--soft', 3], ['--keep', 3], ['--merge', 4], ['--mixed', 4]] as const).some(([mode, shortest]) => longOption(git.args, mode, shortest))
                && (git.args.indexOf('--') < 0 ? positional : git.args.slice(0, git.args.indexOf('--')).filter(arg => !arg.startsWith('-'))).some(arg => !['HEAD', '@'].includes(arg))
            || git.verb === 'pull' && git.args.some(arg => arg === '-r' || arg === '--rebase' || /^--rebase=(?!false$)/.test(arg))
            || git.verb === 'update-ref' && ['HEAD', '@'].includes(positional[0] ?? '')
        // A plain pull rebases where pull.rebase or branch.<name>.rebase says so.
        const configuredRebase = git.verb === 'pull' && !rewritesHead && !git.args.some(arg => /^--(?:no-rebase|ff-only|rebase=false)$/.test(arg))
        if ((rewritesHead || configuredRebase) && headMayMove) holdRefusal(invocation, headMoved('protected-rewrite'))
        if (git.verb === 'update-ref' && git.args.includes('--stdin')) holdRefusal(invocation, deny('Refusing `git update-ref --stdin`: it moves refs the guard cannot see, a protected branch among them. Name the ref on the command line.', 'protected-rewrite'))
        // `git rebase <upstream> <branch>` rewrites that branch.
        if (git.verb === 'rebase' && protectedName(gitOperands(git.args, ['--onto', '-s', '--strategy', '-X', '--strategy-option'])[1])) hold(deny(protectedReason('Refusing to rewrite history on a declared protected branch. Switch to a work branch first.', protectedHere), 'protected-rewrite'))
        // A fetch refspec's destination is a local ref: `git fetch . +topic:main` moves or rewrites main.
        // `git fetch origin main:main` only fast-forwards main to a remote's own main: Git refuses a refspec without `+`
        // that is not a fast-forward, or that names the checked-out branch, unless forced. That is how a person brings
        // a stale main up to date after a merge without switching to it. The remote must be a configured one, which a
        // person set, since Git reads a name no remote holds as a directory; a refmap or refspecs from stdin can force it.
        const branchName = (ref: string) => ref.replace(/^(?:refs\/)?heads\//, '')
        const fetchOperands = git.verb === 'fetch' ? gitOperands(git.args, ['--depth', '--deepen', '--shallow-since', '--shallow-exclude', '--negotiation-tip', '--refmap',
            '-o', '--server-option', '-j', '--jobs', '--filter', '--recurse-submodules-default', '--upload-pack']) : []
        const refsFromElsewhere = git.verb === 'fetch' && git.args.some(arg => /^--(?:refmap|stdin)(?:=|$)/.test(arg))
        const absentHere = (name: string) => [name, `${name}.git`].every(candidate => {
            try { const evidence = snapshotJson(inspect({ path: candidate, cwd: git.cwd, operation: 'read' })); return record(evidence) && evidence.status === 'resolved' && evidence.identity === null }
            catch { return false } // no answer is not proof that Git reads the name as a remote
        })
        // Alone in its call, since an earlier command could create the directory the name is then read as.
        const fastForwardOnly = invocations.length === 1 && fetchOperands.length >= 2 && /^[A-Za-z0-9][\w-]*$/.test(fetchOperands[0]!) && !refsFromElsewhere
            && !git.args.some(arg => /^--(?:force|update-head-ok|refetch)$/.test(arg) || /^-[a-zA-Z]*[fu]/.test(arg) && !arg.startsWith('--'))
            && absentHere(fetchOperands[0]!)
        const mirrorsProtected = (arg: string) => fastForwardOnly && !arg.startsWith('+') && !arg.includes('*') && branchName(arg.slice(0, arg.indexOf(':'))) === branchName(arg.slice(arg.indexOf(':') + 1))
        // A pattern destination, `refs/heads/*`, reaches every branch it matches; on a case-insensitive volume a loose
        // `refs/heads/MAIN` is the file `refs/heads/main`.
        const reachesProtected = (destination: string) => protectedHere.branches.some(branch => [branch, `heads/${branch}`, `refs/heads/${branch}`]
            .some(name => destination.includes('*') ? new RegExp(`^${destination.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i').test(name)
                : name.toLowerCase() === destination.toLowerCase()))
        if (git.verb === 'fetch' && git.args.some(arg => !arg.startsWith('-') && !/^[a-z][a-z0-9+.-]*:\/\//i.test(arg) && arg.includes(':')
            && reachesProtected(arg.slice(arg.indexOf(':') + 1))
            && !(fetchOperands.slice(1).includes(arg) && mirrorsProtected(arg)))) {
            hold(deny(protectedReason('Refusing a fetch into a declared protected branch: its refspec moves or rewrites that branch locally. Fetch into a remote-tracking ref or a work branch.', protectedHere), 'protected-rewrite'))
        }
        if (refsFromElsewhere) holdRefusal(invocation, deny(`Refusing ${named(invocation)}: it takes refspecs from a refmap or stdin, which can move or rewrite a protected branch locally. Name the refspecs on the command line.`, 'protected-rewrite'))
        // A remote's URL and fetch rules decide what a later fetch brings into local branches: a new remote adds a name,
        // while changing an existing one redirects what its branches already trust.
        if (git.verb === 'remote' && ['set-url', 'rename', 'set-branches'].includes(gitOperands(git.args, [])[0] ?? '')) {
            holdRefusal(invocation, deny(`Refusing ${named(invocation)}: it changes where an existing remote fetches from, which a later fetch into a local branch trusts. Add a new remote with \`git remote add\` instead.`, 'protected-rewrite'))
        }
        if (rewritesHead || configuredRebase) {
            const facts = branchFacts(git.cwd)
            if ((rewritesHead || facts?.pullRebase) && protectedName(facts?.head ?? undefined)) hold(deny(protectedReason('Refusing to rewrite history on a declared protected branch. Switch to a work branch first.', protectedHere), 'protected-rewrite'))
            // A detached HEAD is no branch, so it is never a protected one; only no answer at all leaves the branch unknown.
            else if (!facts) holdRefusal(invocation, deny('Refusing a history rewrite on a branch the guard could not read, which may be protected. Retry, or run it on a named work branch.', 'protected-rewrite'))
        }
        const moved = git.verb === 'branch' && git.args.some(arg => /^-[a-zA-Z]*[fDdmMcC]/.test(arg)
            || ([['--force', 6], ['--delete', 3], ['--move', 4], ['--copy', 5]] as const).some(([option, shortest]) => abbreviates(arg, option, shortest)))
            || ['checkout', 'switch'].includes(git.verb) && git.args.some(arg => ['-B', '-C', '--force-create'].includes(arg))
            || git.verb === 'update-ref'
        if (moved && positional.some(arg => protectedName(arg))) hold(deny(protectedReason('Refusing to move, reset or delete a declared protected branch.', protectedHere), 'protected-rewrite'))
        // `worktree add -B` resets the branch it names to the new worktree's start point.
        else if (git.verb === 'worktree' && git.args.some((arg, at) => arg === '-B' && protectedName(git.args[at + 1]))) hold(deny(protectedReason('Refusing to move, reset or delete a declared protected branch.', protectedHere), 'protected-rewrite'))
        // A commit never holds the machine-local guard state sync writes, which ignores itself: one that does carries an
        // identity and configuration that a sync in the new worktree would read as what it last synced there.
        const added = worktreeAddTarget(git)
        const checkedOut = added && !elsewhere && treeFacts(git.cwd, added)
        const localState = fold(`/${GUARD_LOCAL_PATHS.directory}`)
        if (added && !elsewhere && !checkedOut) holdRefusal(invocation, deny(`Refusing ${named(invocation)}: the guard could not tell whether the revision it checks out holds ${GUARD_LOCAL_PATHS.directory}, since the revision does not resolve or Git did not answer. Name a revision that exists, or fetch it first.`, 'unproven'))
        else if (checkedOut && checkedOut.changed.some(path => fold(path).endsWith(localState) || fold(path).includes(`${localState}/`))) {
            hold(deny(`Refusing ${named(invocation)}: the revision it checks out holds ${GUARD_LOCAL_PATHS.directory}, the machine-local guard state only sync writes, which no commit carries. Add the worktree from a revision without it.`, 'guard-integrity'))
        }
        // Merges, checkouts, resets, picks, rebases and stashes write another revision's files into the
        // working tree, where they overwrite a guard control as surely as a write would: a commit made in a
        // second worktree and merged back replaced the guard with every step allowed.
        const tree = gitTreeTargets(git, stashedBefore(invocations, index, git.cwd))
        if (tree && 'unmodelled' in tree) holdRefusal(invocation, deny(`Refusing ${named(invocation)}: it ${tree.unmodelled}, which may overwrite a guard control or agent setting. ${git.verb === 'bisect' ? 'Test a commit you choose instead: \`git worktree add --detach <directory> <commit>\`.' : 'Name the revision and paths plainly, or do it in a new worktree.'}`, 'unproven'))
        else if (tree) {
            const answers = tree.targets.map(target => treeFacts(git.cwd, target))
            const changed = answers.flatMap(answer => answer?.changed ?? [])
            const instructions = answers.flatMap(answer => answer?.instructions ?? [])
            const unsettled = answers.flatMap(answer => answer?.unsettled ?? [])
            const guarded = answers.some(answer => answer?.guarded)
            // A stash applies every path its entry changes, so each is judged as a write, and with `--index` so is each path
            // the entry had staged, which it restores into the index: for a file, a write refuses all that staging does.
            // An instruction file is judged by the text the entry holds instead. Judged before the comparisons below, whose
            // refusal names the revision.
            if (git.verb === 'stash') for (const path of new Set(answers.flatMap(answer => answer?.listed ?? []))) {
                if (!agentInstructionFile(fold(path))) inspectPath({ path: posix.relative(git.cwd, path) || '.', cwd: git.cwd, operation: 'write' })
            }
            if (unsettled.length) holdRefusal(invocation, deny(`Refusing ${named(invocation)}: it applies another revision's changes to HEAD, and HEAD differs from the files on disk at ${shownGuardWord(posix.relative(git.cwd, unsettled[0]!) || unsettled[0]!)}, a guard control or agent setting, so what it writes there cannot be judged. Restore that file first, or do it in a new worktree.`, 'unproven'))
            if (changed.length) {
                const settingsOnly = changed.every(path => siblingSettings(fold(path)))
                // After a squash merge the local protected branch is behind its remote, so switching to it writes the old controls back.
                const stale = ['checkout', 'switch'].includes(git.verb) ? positional.find(arg => protectedName(arg)) : undefined
                hold(deny(`Refusing ${named(invocation)}: it would write ${shownGuardWord(posix.relative(git.cwd, changed[0]!) || changed[0]!)} into the working tree from the index or another revision, and that path is a guard control, an agent tool's settings, hooks or guard script at any depth, a secrets directory, an environment file, an .npmrc or a declared instance. `
                    + (stale ? `If ${stale} is only behind its remote, fast-forward it first with \`git fetch origin ${stale}:${stale}\` (or your remote's name), then switch again.` : 'Do it in a new worktree, which carries its own guard.'), settingsOnly ? 'agent-settings' : 'guard-integrity'))
            }
            if (instructions.length) holdRefusal(invocation, deny(`Refusing ${named(invocation)}: it writes ${shownGuardWord(posix.relative(git.cwd, instructions[0]!) || instructions[0]!)} from the index or another revision, a skill, command or agent file whose frontmatter registers hooks or MCP servers or runs a shell command outside the guard. Do it in a new worktree.`, 'agent-settings'))
            // Judged on its own, since a person may open the rule above and leave this one.
            if (answers.some(answer => answer === undefined)) holdRefusal(invocation, deny(`Refusing ${named(invocation)}: the guard could not tell whether the revision it writes into the working tree changes a guard control, since the revision does not resolve or Git did not answer. Name a revision that exists, or fetch it first.`, 'unproven'))
            else if (guarded && tree.unnamed) holdRefusal(invocation, deny(`Refusing ${named(invocation)}: it brings content into a working tree that holds guard controls before the guard can inspect it. Fetch first, then \`git merge --ff-only <remote>/<branch>\` in a separate call.${git.args.some(arg => arg === '-r' || arg.startsWith('--rebase')) ? '' : ' Where the branch only follows its upstream, \`cockpit pull --config cockpit.toml\` does both, for the cockpit and its siblings.'}`, 'unproven'))
            else if (guarded && revisionMayMove) holdRefusal(invocation, deny(`Refusing ${named(invocation)}: an earlier command in this call can change the revision it writes into a working tree that holds guard controls. Run it in its own call.`, 'unproven'))
        }
        // A glob or magic pathspec matches guard controls its spelling does not name, and `--cacheinfo`
        // stages a path inside one word; both are judged against every control.
        // `--cacheinfo` takes `<mode>,<object>,<path>` or three words.
        const cached = git.args.flatMap((arg, at) => arg === '--cacheinfo' ? [git.args[at + 1]?.includes(',') ? git.args[at + 1]!.split(',')[2] ?? '' : git.args[at + 3] ?? '']
            : arg.startsWith('--cacheinfo=') ? [arg.split(',')[2] ?? ''] : [])
        // A commit's message is text, not a pathspec.
        const { listing, staging, listable, listed } = gitListing(invocation, git)
        const operandWords = staging ? staging.pathspecs.flatMap(pathspec => pathspec.literal === undefined ? [pathspec.spelled] : []) : git.args.filter(arg => !arg.startsWith('-'))
        const pathspecs = [...operandWords.filter(arg => (GIT_GLOB.test(arg) || arg.startsWith(':')) && !listed.has(arg)), ...cached]
        // A verb that prints or lists only selects with its pathspecs, an exclusion included, and writes nothing they
        // match. `git grep -O` opens what it selects in a program the agent names, and a variable set on the command,
        // such as GIT_EXTERNAL_DIFF, can name one too.
        const selectsOnly = (gitPrintsContent(git) || GIT_PATHSPEC_LISTERS.has(git.verb)) && !(git.verb === 'grep' && git.args.some(arg => /^(?:-[a-zA-Z]*O|--op)/.test(arg)))
            && !invocation.words.some(word => word.role === 'environment-assignment-value')
        if (!selectsOnly) for (const spec of pathspecs) if (controlPathspec(spec, git.cwd)) hold(controlDenial)
        // An index entry is checked out by a later command that names only its directory, or none.
        for (const path of cached) if (plantedAgentControl(fold(posix.resolve(git.cwd, path)))) hold(guardScriptLocation(fold(posix.resolve(git.cwd, path))) ? guardScriptDenial : settingsDenial(fold(posix.resolve(git.cwd, path))))
        if (git.verb === 'checkout-index' && git.args.some(arg => arg === '-a' || arg === '--all' || /^-[a-zA-Z]*a/.test(arg))
            || git.verb === 'read-tree' && git.args.some(arg => arg === '-u' || /^-[a-zA-Z]*u/.test(arg))
            || git.verb === 'sparse-checkout' && !['list', 'check-rules'].includes(gitOperands(git.args, [])[0] ?? 'list')) {
            holdRefusal(invocation, deny(`Refusing ${named(invocation)}: it writes every indexed file into the working tree, guard controls included. Check out the files by name.`, 'unproven'))
        }
        if (git.verb === 'checkout-index' && git.args.some(arg => arg.startsWith('--prefix'))) {
            holdRefusal(invocation, deny(`Refusing ${named(invocation)}: it writes indexed files below a prefix, where no path the guard reads names them. Check out the files in place.`, 'unproven'))
        }
        if (git.verb === 'config' && !gitConfigReads(git.args) && !gitConfigPlainWrite(git.args)) hold(gitMetadataDenial)
        else if (git.verb === 'config' && gitConfigReads(git.args) && !externalAccess && !readsRemoteUrlKey(git)) holdRefusal(invocation, deny(`Refusing ${named(invocation)}: a listing, a pattern, another file or a key outside a few sections can print a remote URL, an http header or a credential helper that holds a credential. Read one key with \`git config --get <key>\` from a section such as user, core or init.`, 'credential-stores'))
        // Git metadata decides what read-only Git commands show and run, so agents do not write it.
        // `git clean -x` also deletes what Git ignores: environment files, machine-local guard state and installed packages.
        if (git.verb === 'clean' && !git.args.some(arg => /^-[^-]*n/.test(arg) || abbreviates(arg, '--dry-run', 3))) {
            if (git.args.some(arg => /^-[^-]*[xX]/.test(arg))) hold(deny('Refusing `git clean -x`: it deletes ignored files too, environment files, machine-local guard state and installed packages among them. Clean named paths, or preview with `git clean -n`.', 'git-clean'))
            else if (git.args.some(arg => /^-[^-]*[fd]/.test(arg) || abbreviates(arg, '--force', 3))) holdRefusal(invocation, deny('Refusing `git clean`: it deletes untracked files, which may be work nobody committed. Remove the paths you mean by name.', 'git-clean'))
        }
        const stashVerb = git.args.find(arg => !arg.startsWith('-'))
        // Work nobody pushed or committed is lost to a forced branch deletion, a hard reset or a checkout over local changes,
        // a cleared stash and a forced worktree removal. A branch is kept where HEAD, its upstream or the default branch
        // already holds what it changed, as after a squash or rebase merge whose remote branch was deleted; a reset or
        // checkout is refused only where Git lists local changes it overwrites. A dropped stash entry stays recoverable for
        // a while, and applying then dropping one is everyday work.
        const losses = gitBranchLosses(git)
        // Git answered for HEAD, the upstream and the default branch before the call runs; a command before this one in it can
        // move any of them, as `git switch main && git branch -D topic` loses topic's work.
        if (losses.length && invocations.slice(0, index).some(earlier => !readOnly.has(earlier) && movesBranches(gitInvocation(earlier)))) {
            holdRefusal(invocation, deny(`Refusing ${named(invocation)} after a command that can move HEAD or the branches that hold its work, which the guard reads before the call runs. Run it in its own call, naming every branch in one \`git branch -D <branch> <branch>\`.`, 'work-loss'))
        }
        for (const branch of losses) {
            let evidence: JsonSnapshot | undefined
            try { evidence = snapshotJson(inspect({ path: '.', cwd: git.cwd, operation: 'held', revision: branch })) } catch { evidence = undefined } // no answer refuses the deletion
            const held = record(evidence) && evidence.status === 'resolved' && evidence.path === git.cwd && evidence.revision === branch && evidence.held === true
            if (!held) hold(deny(`Refusing ${named(invocation)}: neither HEAD, its upstream nor the default branch holds what ${shownGuardWord(branch)} changed, so deleting or overwriting it loses unpushed work. Push or merge it first; \`git branch -d\` deletes a merged branch.`, 'work-loss'))
        }
        if (shortensRecovery(git, globals.keys)) {
            hold(deny(`Refusing ${named(invocation)}: it expires reflog entries or prunes unreachable objects sooner than Git's defaults, which keep a dropped stash, a reset or a deleted branch recoverable. Leave expiry to Git's defaults.`, 'history-expiry'))
        }
        if (repackDropsUnreachable(git)) {
            hold(deny(`Refusing ${named(invocation)}: it deletes the packs it replaces and the unreachable objects in them, which keep a dropped stash, a reset or a deleted branch recoverable. Add -A or --cruft so gc expires them on Git's schedule, and leave their expiry to Git's defaults.`, 'history-expiry'))
        }
        // Whether Git lists a change below `path` that the command overwrites: in the work tree, or with `staged` in the index too.
        const localChanges = (path: string, staged: boolean) => ([true, ...staged ? [{ against: 'HEAD' }] : []] as const).some(tracked => {
            let evidence: JsonSnapshot | undefined
            try { evidence = snapshotJson(inspect({ path, cwd: git.cwd, operation: 'pathspec', tracked })) } catch { return false } // no listing shows no change
            return record(evidence) && evidence.status === 'resolved' && (evidence.matches === null || Array.isArray(evidence.matches) && evidence.matches.length > 0)
        })
        const discards = gitDiscards(git)
        if (discards && localChanges(discards.path, discards.staged)) hold(deny(`Refusing ${named(invocation)}: it overwrites local changes nobody committed. Commit or stash them first, or name the files you mean to restore.`, 'work-loss'))
        if (git.verb === 'stash' && stashVerb === 'clear') hold(deny(`Refusing ${named(invocation)}: it deletes every stashed entry nobody committed. Drop the entries you mean one at a time with \`git stash drop\`, or apply them with \`git stash pop\`.`, 'work-loss'))
        const removedWorktree = gitForcedWorktreeRemoval(git)
        const uncommitted = removedWorktree === undefined ? [] : pathspecMatches(removedWorktree, ':/', false, 'status')
        // Git listed the changes before the call runs, and a command beside this one can write more.
        if (removedWorktree !== undefined && invocations.length > 1) {
            hold(deny(`Refusing ${named(invocation)} beside another command, which may write in the worktree after the guard listed its changes. Run \`git worktree remove --force ${shellWord(removedWorktree)}\` alone.`, 'work-loss'))
        } else if (uncommitted === undefined) {
            hold(deny(`Refusing ${named(invocation)}: the guard could not list the uncommitted changes --force would remove. Name one worktree of this repository by its path, as \`git worktree list\` prints it.`, 'work-loss'))
        } else if (uncommitted.length) {
            const files = uncommitted.slice(0, 3).map(path => shownGuardWord(posix.relative(removedWorktree!, path))).join(', ')
            hold(deny(`Refusing ${named(invocation)}: --force removes the worktree with changes nobody committed, ${files}${uncommitted.length > 3 ? ` and ${uncommitted.length - 3} more` : ''}. Commit or stash them there first.`, 'work-loss'))
        }
        // `git stash -u` and `-a` stage untracked, and with `-a` ignored, files into a commit and remove them, as `git add -A` stages them.
        if (git.verb === 'stash' && (stashVerb === undefined || ['push', 'save'].includes(stashVerb))
            && git.args.some(arg => /^--(?:include-untracked|all)$/.test(arg) || /^-[a-zA-Z]*[ua]/.test(arg) && !arg.startsWith('--'))) inspectStage(invocation, '.', git.cwd)
        // A Git command that prints committed content prints a secret its pathspec or `rev:path` names from
        // any commit, tracked now or not, so such a name is refused as a read of the file is, in every form
        // and mode. A `rev:path` and a `:/` pathspec name the path from the work tree's top, which is the
        // working directory or one above it.
        // `git grep --no-index` reads ignored files, environment files among them, so only a form the profile judges as a search runs.
        if (git.verb === 'grep' && !access && gitGrepReadsIgnored(git.args)) {
            holdRefusal(invocation, deny(`Refusing ${named(invocation)}: it searches ignored files, environment files among them, with options the guard does not read as a search. Use \`rg\` or \`grep -r\`.`, 'secrets'))
        }
        // Git says which files the command prints, a committed one the work tree no longer holds included. Without an
        // answer, as for a revision that does not exist yet, nothing is known to be printed, and the command runs.
        const printing = gitPrintedFiles(git.verb, git.args)
        const relative = git.verb === 'grep' ? undefined : gitRelativePrefix(git.args)
        // The work tree's top, which the prefix starts from, is the working directory or one above it.
        const starts = (path: string, prefix: string) => git.cwd.split('/').some((_, at, names) => fold(posix.relative(names.slice(0, at + 1).join('/') || '/', path)).startsWith(fold(prefix)))
        if (printing) {
            let evidence: JsonSnapshot | undefined
            try { evidence = snapshotJson(inspect({ path: '.', cwd: git.cwd, operation: 'printed', listing: printing })) } catch { evidence = undefined }
            const printed = record(evidence) && evidence.status === 'resolved' && evidence.path === git.cwd && strings(evidence.printed)
                ? evidence.printed.find(path => !documentation(fold(path)) && (!relative || (relative.prefix === undefined ? within(fold(path), fold(git.cwd)) : starts(path, relative.prefix)))) : undefined
            if (printed !== undefined) holdRefusal(invocation, deny(`This Git command prints ${posix.relative(git.cwd, printed)}, an environment file, secrets file, declared instance or declared secret path. Limit it with \`-- <path>\` to paths that do not hold one.`, 'secrets'))
        }
        if (gitPrintsContent(git)) {
            const { revisions, pathspecs } = gitContentOperands(git.verb, git.args)
            const tops: string[] = []
            for (let directory = git.cwd; inRoots(directory); directory = posix.dirname(directory)) { tops.push(directory); if (directory === '/') break }
            // An exclusion names what is not printed.
            for (const arg of [...revisions, ...pathspecs ?? []].filter(word => !/^:(?:!|\^|\([^)]*exclude)/.test(word))) {
                const spellings = [arg, arg.slice(arg.lastIndexOf(':') + 1), arg.slice(arg.lastIndexOf(')') + 1)].flatMap(word => [word, word.replace(/^\/+/, '')]).filter(Boolean)
                for (const folded of new Set(spellings.flatMap(word => [git.cwd, ...tops].map(top => fold(posix.resolve(top, word)))))) {
                    if (dotenvSecret(folded)) hold(dotenvDenial)
                    if (credential(folded)) hold(credentialDenial)
                    if (folded.split('/').includes('.secrets') || resolved.instances.some((item) => within(folded, fold(item.path)))) hold(readDenial)
                    if (inSecretPath(folded)) hold(secretPathDenial)
                }
            }
        }
        // A path outside the repository turns a diff into a comparison of files there, which is the agent tool's to permit.
        if (gitPrintsContent(git) && gitContentOperands(git.verb, git.args).revisions
            .some(arg => (posix.isAbsolute(arg) || arg.startsWith('..')) && !inRoots(posix.resolve(git.cwd, arg)))) outside = true
        if (git.verb === 'add') {
            let options = true
            for (const arg of git.args) {
                if (options && arg === '--') { options = false; continue }
                if (options && arg.startsWith('-') && gitAddOptions(arg).some(option => !GIT_ADD_OPTIONS.has(option))) {
                    hold(unavailable('Unsupported Git staging option, which may stage what the guard cannot list. Stage with `git add <paths>`, `-A` or `-u`.'))
                }
            }
        }
        if (git.verb === 'commit' && git.args.some(arg => /^--pathspec-from-file(?:=|$)/.test(arg))) {
            holdRefusal(invocation, deny(`Refusing ${named(invocation)}: it takes the paths it commits from a file, which the guard does not read. Name the paths on the command line.`, 'unproven'))
        }
        // `git rm` removes every path the index holds below a glob or directory it names, so each one Git listed is judged
        // as a removal named on its own; a file below a declared instance is part of it.
        // Git's listing is bounded itself, so its paths do not count toward the call's own.
        if (listing?.tracked === 'index') for (const match of [...listed.values()].flat()) {
            if (resolved.instances.some(item => within(fold(match), fold(item.path)))) hold(instanceDenial)
            inspectRemoval(posix.relative(git.cwd, match) || '.', git.cwd)
        }
        // `git restore --staged` and `git reset` set each listed path's index entry back to the revision: each is judged as
        // staged and as a guard control named on its own, so they run where no control, instance or secret differs.
        if (git.verb === 'restore' || git.verb === 'reset') for (const match of new Set([...listed.values()].flat())) {
            const relative = posix.relative(git.cwd, match) || '.'
            if (resolved.instances.some(item => within(fold(match), fold(item.path)))) hold(instanceDenial)
            inspectPath({ path: relative, cwd: git.cwd, operation: 'stage' })
            inspectPossibleControlOperand(invocation, relative, git.cwd, false)
        }
        if (staging) {
            for (const pathspec of staging.pathspecs) stagePathspec(invocation, git.cwd, pathspec, listable, staging.tracked, staging.force)
            // `git add -A` or `-u`, and `git commit -a`, without a pathspec stage the whole tree from any directory, so Git
            // lists it from the top. Where it cannot, as after a command that writes, each is refused and walked for what it
            // can stage.
            const listed = staging.whole && listable && stageListed(git.cwd, ':/', false, staging.tracked)
            if ((staging.whole || git.verb === 'add' && !staging.pathspecs.length) && !listed) {
                if (staging.whole) inspectStage(invocation, '.', git.cwd)
                holdRefusal(invocation, deny(`Refusing ${named(invocation)}: the guard could not list what it stages, so it cannot rule out a secret or guard file. Stage by name, or stage everything in its own call.`, 'unproven'))
            }
        }
    }
    if (pathCount > GUARD_INPUT_LIMITS.paths) hold(unavailable('Guard path limit exceeded.'))
    // Named as a person pastes it after `!`, which Claude Code runs without the hook.
    if (hardDeny === stagedControlDenial) return deny(`Refusing to stage guard files that differ from what the last cockpit sync recorded. Review them; they are staged from a terminal: ! git add -- ${stagedControls.map(shellWord).join(' ')}`, 'guard-integrity')
    if (sshKeys.size && !hardDeny) hold(sshKeyDenial)
    if (hardDeny) return hardDeny
    for (const invocation of [...input.invocations, ...invocations]) {
        const declared = resolved.declaredDenies.filter(rule => ruleMatches(invocation, rule))
        const denied = declared.find(rule => !rule.ask)
        if (denied) return declaredDecision(denied)
        approvals.push(...declared.map(declaredDecision))
    }
    if (authorityUnavailable) return authorityUnavailable
    for (const invocation of invocations) { const refusal = refusals.get(invocation); if (refusal) return refusal }
    // What the guard leaves to the agent tool by default, as a person's rules settle it: one that still refuses comes
    // first, since a refusal outranks every approval.
    const leftToTool = [mergeDeferred === undefined ? undefined : settled({ decision: 'defer', reason: mergeDeferred, rule: 'gh-merge-admin' }),
        outside ? settled({ decision: 'defer', reason: outsideDeferred, rule: 'outside-reach' }) : undefined]
    const refused = leftToTool.find(item => item?.decision === 'deny')
    if (refused) return refused
    const approval = settledApproval()
    const asked = approval?.decision === 'ask' ? approval : leftToTool.find(item => item?.decision === 'ask')
    if (asked ?? approval) return asked ?? approval!
    const deferred = leftToTool.find(item => item?.decision === 'defer')
    if (deferred) return deferred
    if (mergeDeferred) return ruleAllowed('gh-merge-admin', 'The call merges past branch protection')
    if (outside) return ruleAllowed('outside-reach', 'The call reaches outside the configured roots')
    return allowed
}
