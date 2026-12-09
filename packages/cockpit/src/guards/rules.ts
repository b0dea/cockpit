/**
 * The built-in rules every guard refusal and deferral is decided by. Each carries today's action as its
 * default; `[guards.rules]` in cockpit.toml moves a rule to `allow`, `approve` (no hook answer, so the agent
 * tool asks the person) or `deny`. A rule whose `allow` is false protects the guard itself or keeps
 * secrets out of an agent's context, so it never switches off: it may only be denied or approved.
 */
export const GUARD_RULE_ACTIONS = ['allow', 'approve', 'deny'] as const
export type GuardRuleAction = typeof GUARD_RULE_ACTIONS[number]

interface GuardRuleDefinition {
    readonly default: Exclude<GuardRuleAction, 'allow'>
    readonly allow: boolean
    readonly covers: string
}

export const GUARD_RULES = Object.freeze({
    'secrets': { default: 'deny', allow: false, covers: 'reading, writing, staging, searching or naming an .env file, a .secrets directory, a declared instance or a [guards] secret_paths entry, and a live secret key written into a command' },
    'credential-stores': { default: 'deny', allow: true, covers: 'reading, printing or sending a credential store or key file, a remote URL or Git configuration that carries a credential, and a recursive search of the home directory' },
    'env-dump': { default: 'deny', allow: true, covers: 'printing the environment or a variable named as a secret' },
    'prod-hosts': { default: 'deny', allow: true, covers: 'any spelled use of a [guards] hosted_db_hosts name' },
    'vendor-hosts': { default: 'deny', allow: true, covers: 'any spelled use of a [guards] vendor_endpoint_hosts name' },
    'protected-push': { default: 'deny', allow: true, covers: 'a push to a protected branch or one whose branch the guard cannot tell, and a GitHub API write to a protected branch or its protection' },
    'force-push': { default: 'deny', allow: true, covers: 'a forced push of any branch' },
    'remote-branch-delete': { default: 'deny', allow: true, covers: 'deleting remote branches with a push (--delete, :branch, --prune, --mirror)' },
    'protected-rewrite': { default: 'deny', allow: true, covers: 'rewriting, moving, resetting or deleting a protected branch locally, a fetch into it, and redirecting an existing remote' },
    'git-clean': { default: 'deny', allow: true, covers: 'git clean that deletes untracked or ignored files' },
    'work-loss': { default: 'deny', allow: true, covers: 'deleting an unmerged branch, overwriting uncommitted changes, git stash clear and git worktree remove --force' },
    'history-expiry': { default: 'deny', allow: true, covers: 'expiring reflog entries or pruning unreachable objects sooner than Git\'s defaults' },
    'hook-bypass': { default: 'deny', allow: true, covers: '--no-verify, a hook manager\'s skip variable and uninstalling a repository\'s hooks' },
    'privilege-escalation': { default: 'deny', allow: true, covers: 'sudo, doas and pkexec' },
    'fetched-code': { default: 'deny', allow: true, covers: 'running downloaded text as code, such as curl piped into a shell' },
    'gh-publish': { default: 'deny', allow: true, covers: 'gh release, secret and variable changes, deletes on the host, and renaming, archiving, deleting or reconfiguring a repository' },
    'gh-merge-admin': { default: 'approve', allow: true, covers: 'gh pr merge --admin and a gh api call that merges a pull request' },
    'outside-write': { default: 'deny', allow: true, covers: 'a write or removal outside the roots that no [guards] write_paths entry covers, and changing a related checkout' },
    'outside-reach': { default: 'approve', allow: true, covers: 'a call that reads or runs something outside the roots' },
    'git-environment': { default: 'deny', allow: true, covers: 'writing Git metadata or configuration, and Git keys and options that choose a program' },
    'unread-shell': { default: 'approve', allow: true, covers: 'shell the guard does not read, such as eval, case or an expanding heredoc, whose words name nothing it refuses' },
    'mcp-tools': { default: 'approve', allow: true, covers: 'an MCP tool call that [mcp] allowed_tools permits' },
    'cockpit-person-commands': { default: 'deny', allow: true, covers: 'cockpit commands only a person runs: approve, adopt, tool remove, init\'s interview, an unseeded reset and an ungranted profile' },
    'cockpit-install': { default: 'deny', allow: true, covers: 'installing or upgrading the cockpit package with a package manager, and an agent\'s cockpit upgrade, which otherwise waits for a person at approve' },
    'guard-integrity': { default: 'deny', allow: false, covers: 'writing, moving or removing the guard, its hook registrations, agent settings, .cockpit, the installed cockpit or a command search path, and any command whose effect on them the guard cannot see, such as Git pointed at another repository or curl reading its options from a file' },
} as const satisfies Readonly<Record<string, GuardRuleDefinition>>)

export type GuardRuleName = keyof typeof GUARD_RULES
export const GUARD_RULE_NAMES = Object.freeze(Object.keys(GUARD_RULES) as GuardRuleName[])
export type GuardRuleOverrides = Readonly<Partial<Record<GuardRuleName, GuardRuleAction>>>

export function isGuardRuleName(value: unknown): value is GuardRuleName {
    return typeof value === 'string' && Object.hasOwn(GUARD_RULES, value)
}

/** The action `rule` takes under `overrides`, its default where none is set. */
export function guardRuleAction(rule: GuardRuleName, overrides: GuardRuleOverrides | undefined): GuardRuleAction {
    return overrides?.[rule] ?? GUARD_RULES[rule].default
}

/** Moving a rule to a higher rank lets agents do more. */
export const GUARD_RULE_RANK: Readonly<Record<GuardRuleAction, number>> = Object.freeze({ deny: 0, approve: 1, allow: 2 })
