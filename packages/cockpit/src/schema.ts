import { createHash } from 'node:crypto'
import { z } from 'zod'
import { markdownFrontmatter } from './markdown-frontmatter.js'
import { GUARD_HOST_LIMITS, GUARD_HOST_PATTERN, normalizeGuardHost } from './guards/host.js'
import { GUARD_RULE_ACTIONS, GUARD_RULE_NAMES, guardRuleActions, isGuardRuleName, type GuardRuleOverrides } from './guards/rules.js'
import { OVERLAY_SOURCE_ROOT, SURFACE_FEATURES, SURFACE_OUTPUT_MAX_FILES, SURFACE_TARGETS, surfaceSourcesMatchFeature, type SurfaceFeature } from './surfaces/contract.js'
import { DEFAULT_SURFACE_TOOLS } from './surfaces/harness-registry.js'
import { REPOSITORY_FILE, REPOSITORY_PATH, splitRepositoryPath } from './repository-path.js'

export const STRUCTURED_INPUT_ENTRY_LIMIT = 4_096

// A sibling is described on two axes, and keeping them separate is the point.
//
// `mount` is how the STACK USES a checkout: bind-mounted on every bring-up, mounted only
// under a compose profile, driven by a task and never a service, or read but never mounted.
// `acquire` is how the checkout REACHES THE DISK: cloned by setup, cloned by a human, or
// not a repository at all.
//
// Neither derives from the other. A storefront theme can be task-driven yet auto-cloned; a
// booking companion can be profile-gated yet cloned by hand. Collapsing them onto one field
// produces the failure this schema exists to prevent: a preflight that reports healthy
// while the stack mounts the wrong thing, or nothing.
export type Mount = 'always' | 'optional' | 'none' | `profile:${string}`
// Zod cannot reflect a regex in a string type; successful parses satisfy this narrower output.
export const Mount = z.enum(['always', 'optional', 'none'])
    .or(z.string().regex(/^profile:[a-z0-9-]+$/, 'expected "always", "optional", "none" or "profile:<name>"')) as z.ZodType<Mount>

// `auto` clones on setup, `manual` expects a human (setup wires the extra remotes), `none`
// is not a repository at all — a path to local data, referenced and never cloned. A row with
// acquire `none` has no remote, which the refinement below enforces.
export const Acquire = z.enum(['auto', 'manual', 'none'])

// Which lockfile rows a sibling's dependencies are watched by. `none` is a real answer: a directory of data
// has no dependencies, and any other sibling's common lockfile names are watched without one.
const Toolchain = z.enum(['node', 'python', 'ruby', 'go', 'rust', 'dotnet', 'none'])

const SafeRelativePath = z
    .string()
    .regex(
        /^(?!\/)(?![A-Za-z][A-Za-z0-9+.-]*:)(?!.*(?:^|\/)\.{1,2}(?:\/|$))(?!.*\\)(?:[^/\x00-\x1f\x7f]+\/)*[^/\x00-\x1f\x7f]+$/,
        'expected a confined relative path without dot segments or backslashes',
    )

const SurfacePath = SafeRelativePath.and(z.string().max(4096).regex(
    /^(?!.*(?:^|\/)(?:\.git|internal|node_modules)(?:\/|$)).+$/,
    'surface paths cannot enter private or machine-owned directories',
))

const LocalComposePath = SafeRelativePath.regex(/^[^:]+$/, 'expected a local compose file path')
const environmentFile = (instance: typeof SafeRelativePath) => z
    .object({
        template: SafeRelativePath.describe('Tracked template file the instance is created from; {generate:hex:32} or {generate:base64:32} in a value becomes that many fresh random bytes. In a file of environment.env_files, `up` refuses a value a starting service reads that still holds {fill}, which a person replaces.'),
        instance: instance.describe('Machine-local file created from the template and left out of version control.'),
    })
    .strict()
    .refine((file) => file.template !== file.instance, {
        message: 'template and instance must name different files',
        path: ['instance'],
    })
export const EnvironmentFile = environmentFile(SafeRelativePath)
/** An `environment.env_files` entry: a file the project prepares itself, or one `setup` creates from a template. */
const StackEnvFile = z.union([LocalComposePath, environmentFile(LocalComposePath)])
/** The file an `environment.env_files` entry hands to Compose. */
export const stackEnvFilePath = (entry: z.infer<typeof StackEnvFile>): string => typeof entry === 'string' ? entry : entry.instance

// `up` holds one authority window open while every service starts, and each start step runs for
// the declared budget. A budget beyond what that window can hold was silently cut to five minutes,
// so a stack that needed more was killed and reported unhealthy on every retry. An hour covers a
// first start that builds images and installs dependencies; a longer one is refused here.
export const MAX_COLD_START_SECONDS = 3_600

export const MachineFloor = z
    .object({
        runtime_memory_mb: z.number().int().positive().describe('Least memory in megabytes the container runtime must offer before the stack starts.'),
        runtime_cpus: z.number().positive().describe('Least number of CPUs the container runtime must offer before the stack starts.'),
        free_disk_mb: z.number().int().positive().describe('Least free disk space in megabytes the stack needs before it starts.'),
        cold_start_seconds: z.number().int().positive().max(MAX_COLD_START_SECONDS).describe('Seconds a first start may take; start fails and reports unhealthy beyond it. At most one hour.'),
    })
    .strict()

export const ResettableVolumeId = z.string().regex(/^[a-z0-9][a-z0-9_.-]*$/)
/** A Compose profile name, in the lowercase spelling every stack command and state record shares. */
export const ComposeProfileName = z.string().max(64).regex(/^[a-z0-9][a-z0-9_.-]*$/, 'expected a lowercase Compose profile name')
export const GeneratedHostPath = SafeRelativePath

const CommandArgv = z.array(z.string().min(1)).min(1)

// Unicode mode counts scalar values, excluding lone surrogate code units before UTF-8 encoding.
const GUARD_COMMAND_WORD_PATTERN = '^[^\\x00-\\x1f\\x7f-\\x9f\\uD800-\\uDFFF]{1,128}(?![\\s\\S])'
/** The name of one environment variable. */
export const GUARD_VARIABLE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
export const GuardCommandArgv = z.array(z.string().regex(new RegExp(GUARD_COMMAND_WORD_PATTERN, 'u'))).min(1).max(32)

export const InstallPolicy = z
    .object({
        toolchain: Toolchain.exclude(['none']).describe('Toolchain of the siblings whose lockfile this row names.'),
        lockfile: SafeRelativePath.describe('Lockfile, relative to the sibling, whose change leaves a running stack stale.'),
    })
    .strict()

function hasDuplicate(values: readonly string[]): boolean {
    return new Set(values).size !== values.length
}

const DeclarationReason = z.string().min(1).max(4096).regex(/\S/)
export const Environment = z
    .object({
        machine: MachineFloor.optional().describe('Least the container runtime must offer before the stack starts.'),
        resettable_volumes: z.array(ResettableVolumeId).default([]).describe('Compose volumes that reset may delete and recreate, named by their Compose key.'),
        generated_host_paths: z.array(GeneratedHostPath).default([]).describe('Host paths cockpit generates and owns, relative to the cockpit.'),
        mounted_paths: z.array(SafeRelativePath).min(1).max(64).optional().describe('Files and directories of the cockpit itself, relative to it, that a Compose service may bind-mount; cockpit never deletes them.'),
        compose_files: z.array(LocalComposePath).default([]).describe('Compose files, relative to the cockpit, that make up the stack; cockpit runs them as written.'),
        env_files: z.array(StackEnvFile).min(1).max(16).optional().describe('Dotenv files, relative to the cockpit, that set the ${VAR} references of the Compose files, as docker compose --env-file reads them; a later file wins, and a leased port or sibling variable wins over all. Give a template and an instance instead of a path to have setup create the file.'),
        profiles: z.array(ComposeProfileName).max(64).default([]).describe('Compose profiles every up and session activates; up --profile adds more for one run.'),
        install_policies: z.array(InstallPolicy).default([]).describe('Lockfiles watched for each toolchain, beside the common lockfile names, to warn when a running stack is stale.'),
        prepare: z.object({
            argv: CommandArgv.max(256).describe('Command, as an argument list, that writes what only the product can make, such as a key pair or values Varlock resolves; it runs on the host in the cockpit directory with each sibling variable in its environment.'),
            timeout_seconds: z.number().int().min(1).max(3600).describe('Seconds the command may run before it is stopped.'),
        }).strict().optional().describe('Command every setup runs last, after it created the environment files; write it to be rerun.'),
        // Product data lives in the resettable volumes, so the seed reruns exactly when one of them is
        // new: after `reset`, a `docker volume rm`, or the first start.
        seed: z.object({
            argv: CommandArgv.max(256).describe('Command, as an argument list, that fills the resettable volumes; it runs on the host in the cockpit directory with the leased ports in its environment.'),
            timeout_seconds: z.number().int().min(1).max(3600).describe('Seconds the seed may run before it is stopped.'),
        }).strict().optional().describe('Command up runs once the stack is healthy, whenever a resettable volume was created since the last successful seed.'),
    })
    .strict()
    .superRefine((environment, ctx) => {
        const identities = {
            resettable_volumes: environment.resettable_volumes,
            generated_host_paths: environment.generated_host_paths,
            mounted_paths: environment.mounted_paths ?? [],
            compose_files: environment.compose_files,
            env_files: (environment.env_files ?? []).map(stackEnvFilePath),
            profiles: environment.profiles,
        }

        for (const [field, values] of Object.entries(identities)) {
            if (hasDuplicate(values)) {
                ctx.addIssue({ code: 'custom', path: [field], message: `${field} contains a duplicate identity` })
            }
        }

        // `reset` deletes a generated host path whole, and with it whatever is kept inside.
        environment.mounted_paths?.forEach((path, index) => {
            const generated = environment.generated_host_paths.find((entry) => path === entry || path.startsWith(`${entry}/`))
            if (generated !== undefined) ctx.addIssue({ code: 'custom', path: ['mounted_paths', index],
                message: `${JSON.stringify(path)} lies in generated_host_paths entry ${JSON.stringify(generated)}, which reset deletes` })
        })

        // A seed reruns only when a resettable volume is new, so without one it would run once and
        // never again while reading as a control.
        if (environment.seed && environment.resettable_volumes.length === 0) {
            ctx.addIssue({ code: 'custom', path: ['seed'], message: 'seed requires resettable_volumes: it reruns whenever one of those volumes is new' })
        }

        const selectors = environment.install_policies.map((row) => `${row.toolchain}\0${row.lockfile}`)
        if (hasDuplicate(selectors)) {
            ctx.addIssue({
                code: 'custom',
                path: ['install_policies'],
                message: 'install_policies contains a duplicate toolchain and lockfile selector',
            })
        }
    })


const McpSourceReference = z.object({
    // A JSON file with a top-level `mcpServers` object, the shape agent tools read from `.mcp.json`.
    path: SafeRelativePath.max(4096).describe('JSON file in the sibling with a top-level mcpServers object, as agent tools read from .mcp.json.'),
}).strict()

const SiblingDerives = z.object({
    mcp_sources: z.array(McpSourceReference).min(1).max(256).describe('MCP server declaration files this sibling publishes.'),
}).strict().superRefine((derives, ctx) => {
    if (hasDuplicate(derives.mcp_sources.map((source) => source.path))) {
        ctx.addIssue({ code: 'custom', path: ['mcp_sources'], message: 'MCP source references contain a duplicate path' })
    }
})

// A lane that touches live data or local hardware. Never in a default bring-up, never in CI,
// and it asks before it acts.
const Gate = z.enum(['operator'])

// Runtime supplies sibling variables to Compose, so declarations must never overlap variables
// that can change Docker, Compose or the host process before cockpit's authenticated plan runs. Sessions, the seed and
// test stages export them too, so neither may one move Git's repository, the home directory or a cockpit variable.
const SiblingVariable = z.string().regex(
    /^(?!(?:DOCKER_|COMPOSE_|LD_|DYLD_|LIBPATH$|SHLIB_PATH$|NODE_OPTIONS$|NODE_PATH$|BASH_ENV$|ENV$|PATH$|IFS$|HOME$|TMPDIR$|GIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|EXEC_PATH|TEMPLATE_DIR)$|COCKPIT_(?:SESSION|ENTRYPOINT|STACK|OWNER|PROFILE)_))[A-Z][A-Z0-9_]*$/,
    'expected an uppercase environment variable that is not a Docker, Compose, Git, cockpit or host process control',
)

export function deriveSiblingVariable(slug: string): string {
    const candidate = `${slug.toUpperCase().replaceAll('-', '_')}_DIR`
    return SiblingVariable.safeParse(candidate).success ? candidate : `SIBLING_${candidate}`
}

// Most repositories publish one or both of these, so an absent default guide is not an error; any
// other declared name is one the row chose, and an absent one is a typo that would copy nothing.
export const SIBLING_DEFAULT_GUIDES: readonly string[] = Object.freeze(['CLAUDE.md', 'AGENTS.md'])

const ProtectedBranches = z.array(z.string())

export const Sibling = z
    .object({
        // Recorded rather than derived: slug, directory and remote are routinely three different
        // names for one repository, and every one of them is load-bearing somewhere.
        slug: z.string().regex(/^[a-z0-9][a-z0-9-]*$/).describe('Short name of the sibling; also how the root AGENTS.md labels its copied guides.'),
        // Relative to the siblings root and resolved without further checks by several
        // consumers, so the schema is where a hostile cockpit.toml is stopped. `.` is the
        // siblings root itself: a single-repository stack whose one sibling is the cockpit root, or a
        // cockpit started before any product repository exists, which grows with `sibling add`.
        dir: z.union([z.literal('.'), SafeRelativePath]).describe('Checkout directory under the siblings root, or . for the siblings root itself.'),
        // Absent exactly when nothing is cloned. Never derived from `dir`: a directory is
        // named for local convenience, a remote for whatever the org called it.
        remote: z.string().min(1).optional().describe('Git remote to clone from; required when acquire is auto or manual and not allowed when none.'),
        branch: z.string().min(1).optional().describe('Branch to check out when cloning.'),
        mount: Mount.describe('How the stack uses the checkout: always mounted, mounted exactly while a profile is active, mounted by whichever services bind it (optional), or not mounted.'),
        acquire: Acquire.describe('How the checkout reaches disk: cloned by setup, cloned by a person, or not a repository.'),
        // The exported `*_DIR`. Recorded because it does not follow from the slug — a
        // `renderer` sibling may export ENGINE_DIR, and deriving RENDERER_DIR instead would
        // leave every consumer reading an unset variable.
        var: SiblingVariable.describe('Name of the exported *_DIR environment variable that points at the checkout.'),
        toolchain: Toolchain.default('none').describe('Toolchain whose install_policies rows name more lockfiles to watch in the sibling, beside the common lockfile names.'),
        gate: Gate.optional().describe('Set to operator for a lane that touches live data or local hardware; it never runs by default and starts only when a person asks for it.'),
        // Which guide files this repository publishes. Projected into the cockpit as symlinks
        // to the live files — never copies, which are stale the moment the sibling edits its
        // own guide and report nothing. Defaulted rather than required: most repositories use
        // one or both of these, and one that does not is a row that says so.
        guides: z.array(SafeRelativePath).default([...SIBLING_DEFAULT_GUIDES]).describe('Guide files the sibling publishes, copied into the cockpit\'s root AGENTS.md by sync.'),
        // Printed when the checkout is missing, so it says what the absence costs.
        purpose: z.string().min(1).describe('What the sibling is for; printed when its checkout is missing.'),
        // Which branches a push deploys from differs per repository, so one list for all either refuses ordinary work or
        // admits a release. Absent, not empty, takes the cockpit's list: an empty one protects nothing.
        protected_branches: ProtectedBranches.optional().describe('Branches the guards keep agents from pushing to or rewriting in this sibling, in place of [guards] protected_branches; an empty list protects none. Unset, the sibling takes the [guards] list.'),
        environment_files: z.array(EnvironmentFile).optional().describe('Template and instance environment file pairs the sibling needs.'),
        // A running stack keeps the dependencies and schema it started with; a pulled lockfile or a new
        // migration behind it fails like a product bug. Lockfiles are watched without this list.
        rebuild_inputs: z.array(SafeRelativePath).max(64).optional().describe('Files or directories in the sibling, beyond its lockfiles, whose change leaves a running stack stale, such as a migrations directory.'),
        derives: SiblingDerives.optional().describe('Facts about the sibling that cockpit derives rows or MCP servers from.'),
    })
    .strict()
    .refine((s) => (s.acquire === 'none' ? !s.remote : true), {
        message: 'acquire "none" means nothing is ever cloned — remove `remote`',
        path: ['remote'],
    })
    .refine((s) => (s.acquire !== 'none' ? !!s.remote : true), {
        message: 'acquire "auto" or "manual" needs a `remote` to clone from',
        path: ['remote'],
    })
    .refine(
        (s) => !s.environment_files || !hasDuplicate(s.environment_files.map((file) => file.instance)),
        { message: 'environment_files contains a duplicate instance path', path: ['environment_files'] },
    )

// Only host-published ports and browser-facing URLs carry the offset. Container-internal
// DNS and ports never do — that invariant is what lets several stacks run side by side on
// byte-identical service config with only the published edge differing.
/** Number of stacks that can run side by side. */
export const PORT_STACK_COUNT = 27

const Ports = z
    .object({
        step: z.number().int().positive().default(100).describe('Offset between consecutive stacks\' published ports.'),
        bases: z.record(z.string().regex(/^(?!COCKPIT_PROFILE_)[A-Z][A-Z0-9_]*$/), z.number().int().min(1).max(65535)).describe('Base host port for each port variable; stack n publishes base plus n times step.'),
    })
    .strict()
    .superRefine((ports, context) => {
        const memberCount = PORT_STACK_COUNT * Object.keys(ports.bases).length
        if (!Number.isSafeInteger(memberCount) || memberCount > STRUCTURED_INPUT_ENTRY_LIMIT) {
            context.addIssue({
                code: 'custom',
                message: `name at most ${Math.floor(STRUCTURED_INPUT_ENTRY_LIMIT / PORT_STACK_COUNT)} ports`,
                path: ['bases'],
            })
        }
        const reach = (PORT_STACK_COUNT - 1) * ports.step
        for (const [name, base] of Object.entries(ports.bases)) if (base + reach > 65535) context.addIssue({
            code: 'custom',
            path: ['bases', name],
            message: `stack ${PORT_STACK_COUNT - 1} would publish port ${base + reach}, past 65535; `
                + (reach < 65535 ? `lower the base to at most ${65535 - reach}, or lower [ports] step` : 'lower [ports] step'),
        })
        // Stack n publishes each base plus n * step, so two bases whose distance is a multiple of
        // step below count * step hand one port to two stacks. Leasing only refuses that at `up`,
        // after `check` passed; the config is wrong, so the config check names it.
        const entries = Object.entries(ports.bases).sort(([, left], [, right]) => left - right)
        const spread = entries.length === 0 ? 0 : entries.at(-1)![1] - entries[0]![1]
        for (const [index, [lower, lowerBase]] of entries.entries()) {
            for (const [upper, upperBase] of entries.slice(index + 1)) {
                const distance = upperBase - lowerBase
                if (distance % ports.step !== 0 || distance / ports.step >= PORT_STACK_COUNT) continue
                const stacks = distance / ports.step
                context.addIssue({
                    code: 'custom',
                    path: ['bases', upper],
                    message: distance === 0
                        ? `${lower} and ${upper} share base ${lowerBase}; give each variable its own base`
                        : `${lower} (${lowerBase}) and ${upper} (${upperBase}) overlap: stack ${stacks}'s ${lower} is stack 0's ${upper} `
                            + `with step ${ports.step}; set [ports] step above the bases' spread (at least ${spread + 1}) `
                            + 'or move a base so no two differ by a multiple of step',
                })
            }
        }
    })

const GuardHosts = z.array(z.string().regex(GUARD_HOST_PATTERN)).max(GUARD_HOST_LIMITS.rows)
    .superRefine((hosts, ctx) => {
        const seen = new Set<string>()
        for (const [index, host] of hosts.entries()) {
            const normalized = normalizeGuardHost(host)
            if (seen.has(normalized)) ctx.addIssue({ code: 'custom', path: [index], message: 'guard hosts must be unique after removing one leading wildcard' })
            seen.add(normalized)
        }
    })
    .describe('Declared guard hosts; uniqueness after removing one leading wildcard is enforced at runtime.')

const GuardRuleText = z.string().min(1).max(512).regex(/\S/).regex(/^[^\x00-\x1f\x7f-\x9f]+$/u)
const GuardOutsidePath = z.string().max(4096).regex(/^(?:\/|~\/)[^\x00-\x1f\x7f]+$/u)
    .refine(path => !path.endsWith('/') && !path.split('/').slice(1).some(part => ['', '.', '..'].includes(part)), 'write the path without empty, . or .. segments or a trailing slash')
    .describe('File or directory outside the cockpit, absolute or starting with ~/ for the home directory of whoever runs the agent.')
// A location a person lets agents write, such as a folder they collect inputs from.
const GuardWritePath = z.object({
    path: GuardOutsidePath,
    reason: GuardRuleText.describe('Why agents may write there.'),
}).strict()
// A path whose contents agents never read or write, as `.env` files and `.secrets` directories are kept from
// them: `path` in the cockpit's own checkout or `<sibling slug>:path` in each checkout of a sibling.
const GuardSecretPath = z.string().max(1_024).regex(REPOSITORY_FILE,
    'one relative path without wildcards, optionally <sibling slug>:path, without . or .. segments or a leading or trailing /')
// One shape for a command a person names by its words, refused or put to the person as the table it stands in says.
const guardCommand = (does: string, refuse: string, setting: string) => z.union([
    z.object({ prefix: GuardCommandArgv.describe(`Command prefix, as an argument list, that ${does}.`),
        contains_any: GuardCommandArgv.optional().describe(`${refuse} the prefix only when one of these words follows it, wherever options put the word.`), reason: GuardRuleText.describe(`Why the command ${does}.`), fix: GuardRuleText.optional().describe('Safer command or step to suggest instead.') }).strict(),
    z.object({ contains: GuardCommandArgv.describe(`Argument sequence that ${does} wherever it appears in a command.`), reason: GuardRuleText.describe(`Why the command ${does}.`), fix: GuardRuleText.optional().describe('Safer command or step to suggest instead.') }).strict(),
    z.object({ variable: z.string().regex(GUARD_VARIABLE).describe(`Environment variable ${setting}, to any value.`), reason: GuardRuleText.describe(`Why the command ${does}.`), fix: GuardRuleText.optional().describe('Safer command or step to suggest instead.') }).strict(),
])
const GuardDeny = guardCommand('is refused', 'Refuse', 'no command may set')
const GuardAsk = guardCommand('a person is asked about', 'Ask about', 'a person is asked about a command setting')

// Unknown names are refused with the list of known ones, and a rule set to an action it does not take is refused.
// A rule that protects the guard itself or keeps secrets from agents takes only deny: allow would let an agent
// remove its own guard or read a secret, and approve defers, which a tool set never to ask runs unprompted.
const GuardRules = z.record(z.string().regex(new RegExp(`^(?:${GUARD_RULE_NAMES.join('|')})$`)), z.enum(GUARD_RULE_ACTIONS),
    { error: issue => issue.code !== 'invalid_key' ? undefined
        : `not a guard rule; the rules are ${GUARD_RULE_NAMES.join(', ')}` })
    .superRefine((rules, ctx) => {
        for (const [name, action] of Object.entries(rules)) {
            if (!isGuardRuleName(name) || guardRuleActions(name).includes(action)) continue
            const actions = guardRuleActions(name)
            ctx.addIssue({ code: 'custom', path: [name], message: `${name} may only be ${actions.map(item => `"${item}"`).join(' or ')}`
                + ': it protects the guard or keeps secrets from agents, and any other action could let a call run' })
        }
    })
    .transform(rules => rules as GuardRuleOverrides)

export const Guards = z
    .object({
        hosted_db_hosts: GuardHosts.default([]).describe('Hosted database host names the guards keep agents away from.'),
        vendor_endpoint_hosts: GuardHosts.default([]).describe('Real vendor endpoint host names the guards keep agents away from.'),
        protected_branches: ProtectedBranches.default(['main', 'master']).describe('Branches the guards keep agents from pushing to or rewriting, in the cockpit\'s own repository and in every sibling without a protected_branches list of its own.'),
        deny: z.array(GuardDeny).max(64).default([]).describe('Commands refused in addition to the built-in rules, whatever [guards.rules] says.'),
        ask: z.array(GuardAsk).max(64).default([]).describe('Commands a person is asked about before they run: Claude Code prompts, and an agent tool that cannot prompt from a hook refuses them. Anything the guard refuses stays refused.'),
        rules: GuardRules.default({}).describe(`The action of each built-in guard rule: "allow", "approve" (left to the agent tool\'s own permissions), "ask" (put to the person in Claude Code, refused by an agent tool that cannot prompt from a hook) or "deny". Unset rules keep their default. The rules are ${GUARD_RULE_NAMES.join(', ')}; ${GUARD_RULE_NAMES.filter(name => guardRuleActions(name).length === 1).join(' and ')} are fixed at "deny". Moving a rule toward allow waits for a person at approve.`),
        secret_paths: z.array(GuardSecretPath).max(64).default([]).describe('Files and directories, relative to the cockpit or as <sibling slug>:path in a sibling, that agents never read, write, search or stage, as an .env file is kept from them; the guard refuses them on every agent tool and Claude Code\'s own file tools are denied them too.'),
        write_paths: z.array(GuardWritePath).max(64).default([]).describe('Files and directories outside the cockpit where agents may write, create and remove files, such as a drop folder; never a working directory, Git hooks, a guard, an agent tool\'s or the shell\'s configuration, or a secret name.'),
    })
    .strict()

export const McpAllowedTools = z.record(
    z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/).max(128),
    z.array(z.string().regex(/^[a-zA-Z0-9_.-]+$/).max(128)).max(256)
        .refine(names => new Set(names).size === names.length, 'list each exact tool name once'),
).refine(servers => Object.keys(servers).length <= 256, 'at most 256 MCP servers can have tool restrictions')

// THE approval list: each approved server name maps to the digest of the declaration a person
// approved, which `cockpit approve` writes here when the person answers yes. Approving a name
// alone let an agent rewrite the command of an approved server in a sibling's declaration file and
// the next human sync start it. A server absent from it, or changed since, is generated disabled on
// every harness, so the three cannot disagree about what may start.
const Mcp = z
    .object({
        sources: z.array(z.object({
            path: SafeRelativePath.max(4096).refine((path) => path !== '.mcp.json', 'cockpit writes .mcp.json; keep the declarations in a file of their own, such as cockpit/mcp.json')
                .describe('JSON file in the cockpit repository with a top-level mcpServers object, as agent tools read from .mcp.json.'),
        }).strict()).min(1).max(256).refine((sources) => !hasDuplicate(sources.map((source) => source.path)), 'list each MCP source once').optional()
            .describe('MCP server declaration files the cockpit repository itself keeps; a sibling names its own under derives.mcp_sources.'),
        allowed_tools: McpAllowedTools.default({}).describe('Exact tool names permitted per declared MCP server. An empty list denies every tool; an absent server has no tool restriction. Review the tool implementation: names and read-only annotations do not establish read-only behavior. Unsupported harnesses receive no restricted server.'),
        approved: z.record(z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/).max(128), z.string().regex(/^(?:sha256:)?[a-f0-9]{64}$/, 'an approval is the sha256 cockpit approve records for the server'))
            .refine((approved) => Object.keys(approved).length <= 256, 'at most 256 MCP servers can be approved').default({}).describe('Approved MCP servers, each mapped to the sha256 of the declaration a person approved; cockpit approve writes them when a person answers yes. Others stay disabled.'),
        // A script that runs `cockpit session` inside hides the launch from the declared command, so
        // cockpit cannot see that the server answers only once the stack is up.
        starts_stack: z.record(z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/).max(128), z.boolean())
            .refine((servers) => Object.keys(servers).length <= 256, 'at most 256 MCP servers can be marked').default({})
            .describe('Declared local MCP servers whose command brings up the stack through cockpit session, directly or inside a script it runs, each mapped to true, so Codex is given the cold start to wait for it. Needs [environment.machine].'),
    })
    .strict()

// A whole product suite under a build tool runs for minutes, not seconds; the ceiling still bounds
// a hung stage so a gate always returns a verdict.
const TESTING_STAGE_TIMEOUT_DEFAULT_SECONDS = 1_800
export const TESTING_STAGE_TIMEOUT_MAX_SECONDS = 7_200
// The agent tools that can run headless with a read-only mechanism of their own and return output a
// schema constrains, named as the harness registry names them, each with the command it runs as.
export const EVALUATOR_COMMANDS = Object.freeze({ codexcli: 'codex', claudecode: 'claude', opencode: 'opencode' } as const)
export type EvaluatorTool = keyof typeof EVALUATOR_COMMANDS

export function runningEvaluatorTool(env: Readonly<Record<string, string | undefined>>): EvaluatorTool | undefined {
    const claude = (env.CLAUDECODE ?? '') !== ''; const codex = (env.CODEX_THREAD_ID ?? '') !== ''
    return claude === codex ? undefined : claude ? 'claudecode' : 'codexcli'
}

/** The modes a grade is recorded under; off never grades. */
export const GRADE_MODES = ['independent', 'checks'] as const
export type GradeMode = typeof GRADE_MODES[number]
export const WORK_GRADING = [...GRADE_MODES, 'off'] as const
export type WorkGrading = typeof WORK_GRADING[number]
/** Whether work grade grades at all; under off nothing does and nothing blocks on it. */
export const isGradeMode = (grading: WorkGrading): grading is GradeMode => grading !== 'off'

/** Modes an earlier release graded under, each with how an order it graded closed; a record may still hold one. */
export const RETIRED_GRADE_MODES = Object.freeze({ subagent: 'subagent-reported', self: 'self-reported' } as const)
export type RetiredGradeMode = keyof typeof RETIRED_GRADE_MODES
export const isRetiredGradeMode = (mode: unknown): mode is RetiredGradeMode => typeof mode === 'string' && Object.hasOwn(RETIRED_GRADE_MODES, mode)

interface GradingProperties {
    /** Moving to a lower rank weakens the policy. */
    readonly rank: number
    /** How an order closes on a passing grade recorded under this mode, or with none under off. */
    readonly closure: 'graded' | 'checks-passed' | 'ungraded'
    /** An evaluator reads the change and judges each criterion, cockpit's standing criteria and amendments included. */
    readonly judged: boolean
}
export const GRADING: Readonly<Record<WorkGrading, GradingProperties>> = Object.freeze({
    independent: { rank: 2, closure: 'graded', judged: true },
    checks: { rank: 1, closure: 'checks-passed', judged: false },
    off: { rank: 0, closure: 'ungraded', judged: false },
})

export const Work = z
    .object({
        grading: z.enum(WORK_GRADING, { error: ({ input }) => isRetiredGradeMode(input)
            ? `"${input}" was removed; use one of ${WORK_GRADING.map(mode => `"${mode}"`).join(', ')}` : undefined }).default('independent')
            .describe("How an order earns done: independent (a separate agent tool process grades it and cockpit reads that process directly), checks (cockpit ran every criterion's check and all passed) or off (the grader is optional: nothing judges and nothing blocks on grading, and the order closes as ungraded)."),
    })
    .strict()

export const TestingName = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/)
const TestingCommand = z.array(z.string().min(1).max(4096).refine((value) => !/[\x00-\x1f\x7f]/.test(value))).min(1).max(128)
// Stock runners reject an unknown option, so a selection reaches a stage only through arguments the
// stage declares in its tool's own spelling, such as ["-t", "{value}"] for vitest or ["-k", "{value}"] for pytest.
const TestingSelectArguments = z.array(z.string().min(1).max(4096).refine((value) => !/[\x00-\x1f\x7f]/.test(value))).min(1).max(32)
    .refine((values) => values.some((value) => value.includes('{value}')), 'a selection must place {value} in at least one argument')
const TestingSelect = z.object({
    file: TestingSelectArguments.optional().describe('Arguments that select tests by file; {value} becomes the selection.'),
    test: TestingSelectArguments.optional().describe('Arguments that select tests by test name; {value} becomes the selection.'),
}).strict()
export const Testing = z.object({
    test_files: z.array(z.string().min(1).max(512).regex(/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._@+\-/*?]+$/, 'a relative path or glob, without .. or a leading /')).min(1).max(64).optional()
        .describe('Paths and globs, relative to each checkout, that hold tests. Grading fails an order that deletes, skips or loosens what they match. Defaults to common layouts.'),
    stages: z.array(z.object({
        id: TestingName.describe('Name of the stage.'),
        command: TestingCommand.describe('Command to run, as an argument list. It gets PATH, HOME, USER, the locale and the leased port variables, not the caller\'s other variables; set a value it needs at its start, as ["env", "NAME=value", ...].'),
        requires_stack: z.boolean().describe('True when the stage needs the stack running. Every stage gets the leased port variables when this checkout holds a stack, whatever this says.'),
        timeout_seconds: z.number().int().min(1).max(TESTING_STAGE_TIMEOUT_MAX_SECONDS).default(TESTING_STAGE_TIMEOUT_DEFAULT_SECONDS)
            .describe('Seconds the stage may run before it is stopped and the gate reports DEGRADED.'),
        select: TestingSelect.optional()
            .describe('Arguments appended to the command when test-run --select names that kind; {value} becomes the selected value.'),
    }).strict()).min(1).max(128).describe('Commands that make up the test gates.'),
    gates: z.array(z.object({
        id: TestingName.describe('Name of the gate.'),
        tier: z.enum(['targeted', 'full']).describe('Whether the gate covers targeted changes or the full suite.'),
        stages: z.array(TestingName).min(1).max(128).describe('Stages the gate runs, by id.'),
        changes: z.string().min(1).max(4096).refine((value) => !/[\x00-\x1f\x7f]/.test(value)).describe('Kind of change that calls for this gate.'),
    }).strict()).min(1).max(128).describe('Named gates that run stages before handing back changes.'),
}).strict().superRefine((testing, ctx) => {
    const stageIds = testing.stages.map((stage) => stage.id)
    const gateIds = testing.gates.map((gate) => gate.id)
    if (hasDuplicate(stageIds)) ctx.addIssue({ code: 'custom', path: ['stages'], message: 'testing stage identities must be unique' })
    if (hasDuplicate(gateIds)) ctx.addIssue({ code: 'custom', path: ['gates'], message: 'testing gate identities must be unique' })
    for (const [index, gate] of testing.gates.entries()) {
        if (hasDuplicate(gate.stages) || gate.stages.some((stage) => !stageIds.includes(stage))) {
            ctx.addIssue({ code: 'custom', path: ['gates', index, 'stages'], message: 'testing gates require unique declared stages' })
        }
    }
})

// An upstream commit is untrusted until it is read: a dev server, a build or a linter runs what it carries as soon
// as a checkout holds it. `check` is required, so a [pull] table cannot parse and do nothing.
const Pull = z.object({
    check: z.object({
        argv: CommandArgv.max(256).describe('Command, as an argument list. Pull appends the absolute path of the checkout, the full id of its current commit and the full id of the fetched commit it would move to. It runs from the cockpit directory with PATH, HOME, USER and the locale, not the caller\'s other variables. Exit 0 lets the checkout move; anything else leaves it as it was.'),
        timeout_seconds: z.number().int().min(1).max(3600).describe('Seconds the check of one checkout may run before it is stopped and the commit refused.'),
    }).strict().describe('Command pull runs on each fetched commit before a checkout moves to it.'),
}).strict()

const CockpitMeta = z
    .object({
        name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/).describe('Name of this cockpit.'),
        // Resolved from the MAIN checkout, never from the cwd's parent — a nested linked
        // checkout must still find the declared sibling root.
        siblings_root: z.string().default('..').describe('Directory holding the sibling checkouts, relative to the cockpit.'),
        // preflight FAILS over it. A cap that only warns is a cap that is always slightly
        // exceeded; adherence falls as the guide grows.
        guide_cap: z.number().int().positive().default(200).describe('Most lines of always-loaded guidance; preflight fails above it.'),
    })
    .strict()

const SurfaceName = z.string().regex(/^[a-z0-9][a-z0-9-]*$/).max(128)
const SurfaceSha256 = z.string().regex(/^[a-f0-9]{64}$/)
const SurfaceBytes = z.string().max(65_536).refine((bytes) => Buffer.byteLength(bytes) <= 65_536, {
    message: 'surface source bytes exceed the 65536-byte scalar limit',
})

function hasYamlOnlyMarkdownFrontmatter(path: string, bytes: string): boolean {
    if (!path.endsWith('.md')) return true
    return markdownFrontmatter(bytes).kind !== 'invalid'
}

/** One source with its text: a built-in asset, or an overlay's file as sync read it. */
export const SurfaceSource = z.object({
    path: SurfacePath,
    bytes: SurfaceBytes,
}).strict().superRefine((source, ctx) => {
    if (!hasYamlOnlyMarkdownFrontmatter(source.path, source.bytes)) {
        ctx.addIssue({
            code: 'custom',
            path: ['bytes'],
            message: 'Markdown frontmatter must use an unqualified YAML delimiter and valid bounded YAML',
        })
    }
})

const SurfaceOverrideReference = z.object({
    name: SurfaceName.describe('Name of the core declaration being replaced.'),
    sha256: SurfaceSha256.describe('SHA-256 of the original core declaration, recorded so a later change to it is reported.'),
}).strict()

const DECLARATION_FIELDS = {
    name: SurfaceName.describe('Name of the declaration; an overlay that reuses a core name replaces it.'),
    replaces: SurfaceOverrideReference.optional().describe('Core declaration this overlay replaces; required when the name matches a core one.'),
}

function checkSurfaceDeclaration(declaration: Readonly<{
    name: string; feature: SurfaceFeature; sources?: readonly Readonly<{ path: string; bytes?: string }>[] | undefined; replaces?: Readonly<{ name: string }> | undefined
}>, ctx: z.RefinementCtx): void {
    if (declaration.sources && !surfaceSourcesMatchFeature(declaration.sources.map(({ path, bytes = '' }) => ({ path, bytes })), declaration.feature)) {
        ctx.addIssue({ code: 'custom', path: ['sources'], message: 'surface sources must match their feature and include every skill definition' })
    }
    if (declaration.sources && hasDuplicate(declaration.sources.map((source) => source.path))) {
        ctx.addIssue({ code: 'custom', path: ['sources'], message: 'surface source paths must be unique' })
    }
    if (declaration.replaces && declaration.replaces.name !== declaration.name) {
        ctx.addIssue({ code: 'custom', path: ['replaces', 'name'], message: 'an override must name its declaration identity' })
    }
}

/** A declaration with the text of its sources: a built-in one, or an overlay once sync has read its files. */
export const SurfaceDeclaration = z.object({
    ...DECLARATION_FIELDS,
    source: SurfacePath,
    feature: z.enum(SURFACE_FEATURES),
    sources: z.array(SurfaceSource).min(1).max(SURFACE_OUTPUT_MAX_FILES),
}).strict().superRefine(checkSurfaceDeclaration)

const OverlayFeature = z.enum(['rules', 'subagents', 'skills', 'hooks']).describe('Kind of surface the overlay provides.')

export const LoadedSurfaceOverlay = SurfaceDeclaration.safeExtend({ feature: OverlayFeature })

/** An overlay as cockpit.toml declares it: its files are named, never repeated. */
export const SurfaceOverlay = z.object({
    name: DECLARATION_FIELDS.name,
    feature: OverlayFeature,
    sources: z.array(z.object({
        path: SurfacePath.describe(`Path of the source file below ${OVERLAY_SOURCE_ROOT}/ beside cockpit.toml. Sync reads its text there: UTF-8, at most 65536 bytes.`),
    }).strict()).min(1).max(SURFACE_OUTPUT_MAX_FILES).optional()
        .describe('Files that make up the declaration. Left out, it is the one its feature and name place: rules/<name>.md, subagents/<name>.md, skills/<name>/SKILL.md or hooks.jsonc. List them all when a skill has more files.'),
    replaces: DECLARATION_FIELDS.replaces,
}).strict().superRefine(checkSurfaceDeclaration)

const SurfaceTools = z.array(z.enum(SURFACE_TARGETS, { error: `cockpit sets up ${SURFACE_TARGETS.join(', ')}; delete any other tool from the list` }))
    .min(1, 'list at least one tool').max(SURFACE_TARGETS.length)
    .refine(tools => !hasDuplicate(tools), 'each tool is listed once')

/** Reads a tool list given to init the way the [surfaces] tools key is read, or says what is wrong with it. */
export function parseSurfaceTools(value: unknown): { tools: z.infer<typeof SurfaceTools> } | { problem: string } {
    const parsed = SurfaceTools.safeParse(value)
    return parsed.success ? { tools: parsed.data } : { problem: parsed.error.issues.map(issue => issue.message).join('; ') }
}

const Surfaces = z.object({
    tools: SurfaceTools.default([...DEFAULT_SURFACE_TOOLS])
        .describe(`Agent tools whose instructions, skills and settings sync writes and check compares. Defaults to all of them (${DEFAULT_SURFACE_TOOLS.join(', ')}); sync removes the files of a tool taken off the list.`),
    overlays: z.array(SurfaceOverlay).max(256).default([]).describe('Team-owned rules, subagents, skills and hooks added to the generated surfaces.'),
}).strict().superRefine((surfaces, ctx) => {
    if (hasDuplicate(surfaces.overlays.map((overlay) => overlay.name))) {
        ctx.addIssue({ code: 'custom', path: ['overlays'], message: 'overlay names must be unique' })
    }
})

export function configurationDefaults() {
    return {
        cockpit: CockpitMeta.omit({ name: true }).parse({}),
        sibling: {
            toolchain: Sibling.shape.toolchain.parse(undefined),
            guides: Sibling.shape.guides.parse(undefined),
        },
        ports: {
            step: Ports.shape.step.parse(undefined),
        },
        guards: Guards.parse({}),
        mcp: Mcp.parse({}),
        work: Work.parse({}),
        environment: Environment.parse({}),
        surfaces: Surfaces.parse({}),
    }
}


// `path` in the cockpit's own repository, or `<sibling slug>:path` in a sibling, spelt as a work
// order's scope is. Living documents may be globs; the decision paths name one file or directory.
const DocsGlob = z.string().max(1_024).regex(REPOSITORY_PATH, 'a relative path, optionally <sibling slug>:path, without .. or a leading /')
const DocsFile = z.string().max(1_024).regex(REPOSITORY_FILE,
    'one relative path without wildcards, optionally <sibling slug>:path, without . or .. segments or a leading or trailing /')
const repositoryOf = (path: string) => splitRepositoryPath(path).slug ?? '.'
export const Docs = z.object({
    living: z.array(DocsGlob).max(64).default([])
        .describe('Globs of the Markdown documents that must stay true; docs check reports the paths and make targets they cite that the repository has since removed.'),
    decisions: DocsFile.optional().describe('Directory of decision records, such as docs/adr. Work orders record their lasting decisions there, and docs check reports duplicate numbers, missing statuses and broken supersedes links.'),
}).strict().superRefine((docs, ctx) => {
    // A [docs] table that names nothing would parse and do nothing.
    if (docs.living.length === 0 && docs.decisions === undefined) ctx.addIssue({ code: 'custom', path: [], message: '[docs] declares neither living documents nor decisions' })
})

export const CockpitConfig = z
    .object({
        cockpit: CockpitMeta.describe('Identity and layout of this cockpit.'),
        sibling: z.array(Sibling).min(1).describe('Product repositories the cockpit works across.'),
        ports: Ports.describe('Port leasing for running stacks side by side.'),
        guards: Guards.prefault({}).describe('Rules that restrict what agents may run.'),
        mcp: Mcp.prefault({}).describe('Approval of MCP servers and exact per-server tool restrictions.'),
        work: Work.prefault({}).describe('How work orders are accepted, graded and closed.'),
        testing: Testing.optional().describe('Test stages and gates.'),
        environment: Environment.prefault({}).describe('How the stack is built, addressed and kept.'),
        surfaces: Surfaces.prefault({}).describe('Instructions, skills and settings generated for agent tools.'),
        pull: Pull.optional().describe('What cockpit pull runs before it moves a checkout.'),
        docs: Docs.optional().describe('Living documents and decision records: docs check keeps them true, and work orders record their decisions there.'),
    })
    .strict()
    .superRefine((cfg, ctx) => {
        const seen = new Map<string, string>()
        for (const [i, s] of cfg.sibling.entries()) {
            for (const [field, value] of [
                ['slug', s.slug],
                ['dir', s.dir],
                ['var', s.var],
            ] as const) {
                const key = `${field}:${value}`
                const first = seen.get(key)
                if (first !== undefined) {
                    ctx.addIssue({
                        code: 'custom',
                        path: ['sibling', i, field],
                        message: `duplicate ${field} "${value}" — also on sibling "${first}"`,
                    })
                }
                seen.set(key, s.slug)
            }
        }

        // Reset matches each entry against a Compose volume key, so a name no volume declares
        // would reset nothing while reading as a control. A stack's keys live in its Compose files
        // and are checked where `sync`, `check` and `up` read them.
        if (cfg.environment.compose_files.length === 0) {
            cfg.environment.resettable_volumes.forEach((name, index) => {
                ctx.addIssue({
                    code: 'custom', path: ['environment', 'resettable_volumes', index],
                    message: `resettable volume ${JSON.stringify(name)} names no volume: the environment declares no compose_files`,
                })
            })
            cfg.environment.profiles.forEach((name, index) => {
                ctx.addIssue({
                    code: 'custom', path: ['environment', 'profiles', index],
                    message: `profile ${JSON.stringify(name)} activates nothing: the environment declares no compose_files`,
                })
            })
            if (cfg.environment.mounted_paths) ctx.addIssue({
                code: 'custom', path: ['environment', 'mounted_paths'], message: 'mounted_paths serves no Compose file: the environment declares no compose_files',
            })
            // An entry with a template is one setup creates and the guard keeps from agents, whatever reads it.
            cfg.environment.env_files?.forEach((entry, index) => {
                if (typeof entry === 'string') ctx.addIssue({ code: 'custom', path: ['environment', 'env_files', index],
                    message: `env file ${JSON.stringify(entry)} serves no Compose file: the environment declares no compose_files` })
            })
        }
        if (cfg.docs) {
            const paths = [...cfg.docs.living.map((path, index) => ({ path, at: ['docs', 'living', index] })),
                ...cfg.docs.decisions === undefined ? [] : [{ path: cfg.docs.decisions, at: ['docs', 'decisions'] }]]
            for (const { path, at } of paths) {
                const slug = repositoryOf(path)
                if (slug !== '.' && !cfg.sibling.some(row => row.slug === slug)) {
                    ctx.addIssue({ code: 'custom', path: at, message: `${JSON.stringify(path)} names sibling "${slug}", which no [[sibling]] declares` })
                }
            }
        }
        for (const [index, path] of cfg.guards.secret_paths.entries()) {
            const slug = repositoryOf(path)
            if (slug !== '.' && !cfg.sibling.some(row => row.slug === slug)) {
                ctx.addIssue({ code: 'custom', path: ['guards', 'secret_paths', index], message: `${JSON.stringify(path)} names sibling "${slug}", which no [[sibling]] declares` })
            }
        }
        // The startup timeout is the declared cold start plus margins; without one, up refuses at once,
        // so the flag would read as a control and set nothing.
        if (!cfg.environment.machine) {
            for (const [name, starts] of Object.entries(cfg.mcp.starts_stack)) {
                if (starts) ctx.addIssue({ code: 'custom', path: ['mcp', 'starts_stack', name],
                    message: 'starts_stack needs [environment.machine] with cold_start_seconds, the time Codex is given to wait for the stack; declare it, or remove starts_stack' })
            }
        }
        // Not checked here: that `environment.profiles` and each `profile:<name>` mount name a
        // profile the Compose files define. Those names live in the Compose files, which `check`
        // and every stack command read and a schema cannot. A profile mount outside
        // `environment.profiles` is the normal case: it stays off until `up --profile` turns it on.
    })

export type CockpitConfig = z.infer<typeof CockpitConfig>
export type Sibling = z.infer<typeof Sibling>
export type Acquire = z.infer<typeof Acquire>
type Toolchain = z.infer<typeof Toolchain>
export type EnvironmentFile = z.infer<typeof EnvironmentFile>

/** The template and instance pairs `environment.env_files` declares, which `setup` creates in the cockpit itself. */
export function stackEnvironmentFiles(config: Readonly<{ environment: Readonly<{ env_files?: readonly z.infer<typeof StackEnvFile>[] | undefined }> }>): readonly EnvironmentFile[] {
    return (config.environment.env_files ?? []).filter(entry => typeof entry !== 'string')
}
export type MachineFloor = z.infer<typeof MachineFloor>
export type ResettableVolumeId = z.infer<typeof ResettableVolumeId>
export type GeneratedHostPath = z.infer<typeof GeneratedHostPath>
export type InstallPolicy = z.infer<typeof InstallPolicy>
export type Testing = z.infer<typeof Testing>
export type PullCheck = z.infer<typeof Pull>['check']
export type Docs = z.infer<typeof Docs>
type SurfaceSource = z.infer<typeof SurfaceSource>
type SurfaceOverrideReference = z.infer<typeof SurfaceOverrideReference>
export type SurfaceDeclaration = z.infer<typeof SurfaceDeclaration>
export type SurfaceOverlay = z.infer<typeof SurfaceOverlay>
export type Surfaces = z.infer<typeof Surfaces>

/** Rows the stack must bind-mount under the given profile set — the projection's import list. */
export function mounted<Row extends Readonly<Pick<Sibling, 'mount'>>>(cfg: Readonly<{ sibling: readonly Row[] }>, profiles: readonly string[]): Row[] {
    return cfg.sibling.filter(
        (s) => s.mount === 'always' || (s.mount.startsWith('profile:') && profiles.includes(s.mount.slice(8))),
    )
}

// How a sibling is described, fetched, gated for agents, projected into guides or watched for a stale
// stack. None of it reaches a container, so editing it must leave a running stack alone.
const SIBLING_NON_RUNTIME_FIELDS: ReadonlySet<string> = new Set(['purpose', 'guides', 'remote', 'branch', 'acquire', 'gate', 'rebuild_inputs', 'protected_branches'])

// What the host checks or reports around the containers: the machine floor and cold-start budget
// `up` and preflight hold the host to, the volumes `reset` may delete,
// and the host commands that seed them and prepare its files. Hashing them made raising cold_start_seconds strand a
// healthy stack behind a demand to run `down`.
const ENVIRONMENT_NON_RUNTIME_FIELDS: ReadonlySet<string> = new Set([
    'machine', 'resettable_volumes', 'seed', 'prepare',
])

// What a declaration says to its reader: why it is so, what a probe proves, how long a start once
// took. Rendering keeps all of it out of the Compose file and the work a running stack is bound to,
// so rewording a health property left a healthy stack behind a demand to run `down`.
const DESCRIPTIVE_FIELDS: ReadonlySet<string> = new Set(['reason', 'property', 'measurement', 'alternative'])

function canonicalJson(value: unknown): string {
    return JSON.stringify(value, (_key, item: unknown) => item !== null && typeof item === 'object' && !Array.isArray(item)
        ? Object.fromEntries(Object.entries(item).filter(([key]) => !DESCRIPTIVE_FIELDS.has(key))
            .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0))
        : item)
}

/**
 * The SHA-256 that identifies a running stack: ownership labels, the generation, saved progress and
 * data history are keyed by it rather than by the bytes of cockpit.toml. Keying them by the file
 * meant rewording a sibling's purpose stranded the running stack, so `up` and `sibling add` refused
 * until it was torn down.
 *
 * It covers everything except what is known not to reach a container: comments and formatting,
 * guards, MCP, work orders, surfaces, testing, the pull check, the guide settings, the descriptive sibling fields,
 * the host-only environment fields, siblings with mount "none", and descriptive prose anywhere.
 * A new field is therefore counted as runtime until someone decides otherwise: the failure is a needless down, never a stack running
 * an older declaration than the one on disk. The contents of `environment.compose_files` are
 * outside it: only their paths are declared here, and `up` hands the files to Compose as they are.
 */
export function runtimeDeclarationSha256(cfg: CockpitConfig): string {
    const sibling = cfg.sibling
        .filter((row) => row.mount !== 'none' || row.derives !== undefined || row.toolchain !== 'none')
        .map((row) => Object.fromEntries(Object.entries(row).filter(([field]) => !SIBLING_NON_RUNTIME_FIELDS.has(field))))
        .sort((left, right) => String(left.slug) < String(right.slug) ? -1 : 1)
    const environment = Object.fromEntries(Object.entries(cfg.environment).filter(([field]) => !ENVIRONMENT_NON_RUNTIME_FIELDS.has(field)))
    return createHash('sha256').update(canonicalJson({
        cockpit: { name: cfg.cockpit.name, siblings_root: cfg.cockpit.siblings_root },
        sibling,
        ports: cfg.ports,
        environment,
    })).digest('hex')
}
