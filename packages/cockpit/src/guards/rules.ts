/**
 * The built-in rules every guard refusal and deferral is decided by. Each carries today's action as its
 * default; `[guards.rules]` in cockpit.toml moves a rule to `allow`, `approve` (no hook answer, so the agent
 * tool asks the person) or `deny`, among the actions the rule takes.
 */
export const GUARD_RULE_ACTIONS = ['allow', 'approve', 'deny'] as const
export type GuardRuleAction = typeof GUARD_RULE_ACTIONS[number]

interface GuardRuleDefinition {
    readonly default: Exclude<GuardRuleAction, 'allow'>
    /** The actions the rule takes, where not all three. */
    readonly actions?: readonly GuardRuleAction[]
    readonly covers: string
}

// A rule that protects the guard itself or keeps secrets out of an agent's context stays deny: approve leaves the
// call to the agent tool, and OpenCode, a bypass mode or a never-ask approval policy runs a deferred call unprompted.
const FIXED = ['deny'] as const

const DEFINITIONS = {
    'secrets': { default: 'deny', actions: FIXED, covers: 'reading, writing, staging, searching or naming an .env file, a .secrets directory, a declared instance or a [guards] secret_paths entry, and a live secret key written into a command' },
    'credential-stores': { default: 'deny', covers: 'reading, printing or sending a credential store or key file, a remote URL or Git configuration that carries a credential, and a recursive search of the home directory' },
    'env-dump': { default: 'deny', covers: 'printing the environment or a variable named as a secret' },
    'prod-hosts': { default: 'deny', covers: 'any spelled use of a [guards] hosted_db_hosts name' },
    'vendor-hosts': { default: 'deny', covers: 'any spelled use of a [guards] vendor_endpoint_hosts name' },
    'protected-push': { default: 'deny', covers: 'a push to a protected branch or one whose branch the guard cannot tell, and a GitHub API write to a protected branch or its protection' },
    'force-push': { default: 'deny', covers: 'a forced push of any branch' },
    'remote-branch-delete': { default: 'deny', covers: 'deleting remote branches with a push (--delete, :branch, --prune, --mirror)' },
    'protected-rewrite': { default: 'deny', covers: 'rewriting, moving, resetting or deleting a protected branch locally, a fetch into it, and redirecting an existing remote' },
    'git-clean': { default: 'deny', covers: 'git clean that deletes untracked or ignored files' },
    'work-loss': { default: 'deny', covers: 'deleting an unmerged branch, overwriting uncommitted changes, git stash clear and git worktree remove --force' },
    'history-expiry': { default: 'deny', covers: 'expiring reflog entries or pruning unreachable objects sooner than Git\'s defaults' },
    'hook-bypass': { default: 'deny', covers: '--no-verify, a hook manager\'s skip variable and uninstalling a repository\'s hooks' },
    'privilege-escalation': { default: 'deny', covers: 'sudo, doas and pkexec' },
    'fetched-code': { default: 'deny', covers: 'running downloaded text as code, such as curl piped into a shell' },
    'gh-publish': { default: 'deny', covers: 'gh release, secret and variable changes, deletes on the host, and renaming, archiving, deleting or reconfiguring a repository' },
    'gh-merge-admin': { default: 'approve', covers: 'gh pr merge --admin and a gh api call that merges a pull request' },
    'outside-write': { default: 'deny', covers: 'a write or removal outside the roots that no [guards] write_paths entry covers, and changing a related checkout' },
    'outside-reach': { default: 'approve', covers: 'a call that reads or runs something outside the roots' },
    'git-environment': { default: 'deny', covers: 'writing Git metadata or configuration, and Git keys and options that choose a program' },
    'unread-shell': { default: 'approve', covers: 'shell the guard does not read, such as eval, case or an expanding heredoc, whose words name nothing it refuses' },
    'mcp-tools': { default: 'approve', covers: 'an MCP tool call that [mcp] allowed_tools permits' },
    'cockpit-person-commands': { default: 'deny', covers: 'cockpit commands only a person runs: approve, adopt, tool remove, init\'s interview, an unseeded reset and an ungranted profile' },
    // An agent's cockpit upgrade either installs or waits for a person at approve; no agent tool can be asked in between.
    'cockpit-install': { default: 'deny', actions: ['allow', 'deny'], covers: 'an agent\'s cockpit upgrade <version> installing the release and syncing, which otherwise waits for a person at approve; a package manager installing or removing the cockpit package stays under guard-integrity' },
    'guard-integrity': { default: 'deny', actions: FIXED, covers: 'writing, moving or removing the guard, its hook registrations, agent settings, .cockpit, the installed cockpit or a command search path, and any command whose effect on them the guard cannot see, such as Git pointed at another repository or curl reading its options from a file' },
} as const satisfies Readonly<Record<string, GuardRuleDefinition>>

export const GUARD_RULES: Readonly<Record<keyof typeof DEFINITIONS, GuardRuleDefinition>> = Object.freeze(DEFINITIONS)

export type GuardRuleName = keyof typeof GUARD_RULES
export const GUARD_RULE_NAMES = Object.freeze(Object.keys(GUARD_RULES) as GuardRuleName[])
export type GuardRuleOverrides = Readonly<Partial<Record<GuardRuleName, GuardRuleAction>>>

export function isGuardRuleName(value: unknown): value is GuardRuleName {
    return typeof value === 'string' && Object.hasOwn(GUARD_RULES, value)
}

/** The actions `[guards.rules]` may set `rule` to. */
export function guardRuleActions(rule: GuardRuleName): readonly GuardRuleAction[] {
    return GUARD_RULES[rule].actions ?? GUARD_RULE_ACTIONS
}

/** The action `rule` takes under `overrides`: its default where none is set, or where the setting is one the rule does not take. */
export function guardRuleAction(rule: GuardRuleName, overrides: GuardRuleOverrides | undefined): GuardRuleAction {
    const set = overrides?.[rule]
    return set !== undefined && guardRuleActions(rule).includes(set) ? set : GUARD_RULES[rule].default
}

/**
 * Environment variables a package manager or Node reads as configuration, which can name a configuration file,
 * a script shell, a registry or code to preload. An agent's unattended `cockpit upgrade` installs without them.
 */
export const PACKAGE_MANAGER_ENVIRONMENT = /^(?:npm_config_|yarn_|bun_|pnpm_|corepack_)|^node_options$/i

/** Moving a rule to a higher rank lets agents do more. */
export const GUARD_RULE_RANK: Readonly<Record<GuardRuleAction, number>> = Object.freeze({ deny: 0, approve: 1, allow: 2 })
