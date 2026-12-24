import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile, realpath } from 'node:fs/promises'
import { lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { stringify } from 'smol-toml'
import { GUARD_HELD_CALLS, GUARD_UNHELD_CALLS } from './harness-registry.js'
import { encodeOwnershipManifest } from './ownership.js'
import { publicationCockpitId } from '../environment/identity.js'
import { spawn, spawnSync } from 'node:child_process'
import { encodeGuardLocalIdentity, nodeStatLine, type GuardHandlerIdentity } from '../guards/local-identity.js'
import { overlaySourcesSha256 } from './overlay-sources.js'
import { fileFingerprint } from '../environment-exec/verified-digest.js'
import { GUARD_RECOVERY_SHELL } from './guard-recovery.js'
import { GUARD_INPUT_LIMITS, parseGuardInput } from '../guards/invocation-parser.js'
import { recordTestGuard } from '../test-support/guard-record.js'
import { GUARD_CHECK_PROTOCOL } from '../guards/guard-record.js'

import { afterAll, describe, expect, it } from 'vitest'

import {
    compareRestrictionOutputs,
    expandRestrictions,
    inspectShippedRestrictionCapabilities,
    RESTRICTION_OUTPUT_LIMITS,
    validateGuardRegistration,
    type RestrictionExpansionComplete,
    type RestrictionExpansionInput,
} from './restrictions.js'

const root = new URL('../../', import.meta.url)
// The registered guard commands, byte for byte: changing one makes every Codex user trust the hook again.
const STABLE_GUARD_COMMANDS = {
    claudecode: '/bin/bash "$HOME/.cockpit/guards/check.sh" "${CLAUDE_PROJECT_DIR:-$(pwd -P)}" --harness claudecode; s=$?; case $s in 0|2) exit $s;; esac; echo "cockpit guard failed ($s); a person runs cockpit sync in a terminal" >&2; exit 2',
    codexcli: 'COCKPIT_ASK_IS_DENY=1 /bin/bash "$HOME/.cockpit/guards/check.sh" "$(pwd -P)" --harness codexcli; s=$?; case $s in 0|2) exit $s;; esac; echo "cockpit guard failed ($s); a person runs cockpit sync in a terminal" >&2; exit 2',
}
interface GuardContext { root: string; alias: string; api: string; source: string; configPath: string; handler: GuardHandlerIdentity }
// Rendered bytes no longer name their checkout, so the next completed expansion is bound to the
// checkout the most recent fixture input prepared.
let pendingContext: GuardContext | undefined
const renderedContexts = new WeakMap<RestrictionExpansionComplete, GuardContext>()
const scratch: string[] = []
afterAll(() => scratch.forEach(path => rmSync(path, { recursive: true, force: true })))

async function isolatedProjectRoot(prefix: string): Promise<string> {
    const estate = await realpath(await mkdtemp(join(tmpdir(), prefix)))
    scratch.push(estate)
    const project = join(estate, 'product')
    await mkdir(project)
    return project
}

async function fixture(name: string): Promise<string> {
    return readFile(new URL(`surfaces/guards/${name}`, root), 'utf8')
}

async function shippedInputs() {
    return {
        guardTemplate: await fixture('bash-guard.sh'),
        adapters: await Promise.all(['claude', 'codex', 'opencode'].map(async (name) =>
            JSON.parse(await fixture(`${name}.adapter.json`)) as unknown)),
    }
}

function pureInput(shipped: Awaited<ReturnType<typeof shippedInputs>>): RestrictionExpansionInput {
    pendingContext = undefined
    return {
        canonicalProjectRoot: '/workspace/product',
        guardTemplate: shipped.guardTemplate,
        guardPath: '.cockpit/guards/bash-guard.sh',
        instances: [{ kind: 'instance', name: 'service-instance', path: 'env/service.env' }],
        policy: {
            hosted_db_hosts: ['db.example.test'], protected_branches: ['main'],
            readonly: { kind: 'agent', name: 'evaluator' },
        },
        adapters: shipped.adapters,
        configFile: 'cockpit.toml',
    }
}

async function input(overrides: Partial<RestrictionExpansionInput> = {}): Promise<RestrictionExpansionInput> {
    const parent = await realpath(await mkdtemp(join(tmpdir(), 'cockpit-restriction-estate-')))
    scratch.push(parent)
    const product = join(parent, 'product')
    const api = join(parent, 'api')
    const mapped = (value: string) => value.replaceAll('/workspace/product', product).replaceAll('/workspace/api', api)
    const value: RestrictionExpansionInput = {
        canonicalProjectRoot: '/workspace/product',
        guardTemplate: await fixture('bash-guard.sh'),
        guardPath: '.cockpit/guards/bash-guard.sh',
        instances: [{ kind: 'instance', name: 'service-instance', path: 'env/service.env' }],
        policy: {
            hosted_db_hosts: ['db.example.test'],
            protected_branches: ['main'],
            readonly: { kind: 'agent', name: 'evaluator' },
        },
        adapters: await Promise.all(['claude', 'codex', 'opencode'].map(async (name) =>
            JSON.parse(await fixture(`${name}.adapter.json`)) as unknown)),
        configFile: 'cockpit.toml',
        ...overrides,
    }
    let canonical = mapped(value.canonicalProjectRoot)
    let roots = (value.allowedProjectRoots ?? [canonical]).map(mapped)
    const instances = value.instances.map(row => ({ ...row, ...(row.root ? { root: mapped(row.root) } : {}) }))
    // Invalid expansion inputs remain pure capture controls, without filesystem effects.
    if (!canonical.startsWith('/') || canonical.endsWith('/') || canonical.length > 4096
        || !roots.every(path => path.startsWith(parent) || path.startsWith(tmpdir()) || path.startsWith('/private/var/'))) {
        pendingContext = undefined
        return { ...value, canonicalProjectRoot: canonical, allowedProjectRoots: roots, instances }
    }
    await mkdir(canonical, { recursive: true })
    for (const path of roots) await mkdir(path, { recursive: true })
    const alias = canonical
    canonical = await realpath(canonical)
    roots = roots.map(path => path === alias ? canonical : path)
    // The branch is named so the protected-branch rows do not depend on the machine's init.defaultBranch.
    expect(spawnSync('git', ['init', '--quiet', '--initial-branch=main', canonical]).status).toBe(0)
    const source = stringify({ cockpit: { name: 'synthetic-restrictions', siblings_root: dirname(canonical) },
        sibling: roots.map((path, index) => {
            const files = instances.filter(row => (row.root ?? canonical) === path).map(row => ({ template: `${row.path}.example`, instance: row.path }))
            return { slug: `repo-${index}`, dir: relative(dirname(canonical), path), mount: 'always', acquire: 'none', var: `REPO_${index}_DIR`, purpose: 'Synthetic checkout',
                ...(files.length ? { environment_files: files } : {}) }
        }),
        guards: { hosted_db_hosts: [...value.policy.hosted_db_hosts], protected_branches: [...value.policy.protected_branches] },
        ports: { bases: { APP_PORT: 4100 } },
    })
    const configPath = join(canonical, 'cockpit.toml')
    await writeFile(configPath, source)
    const node = realpathSync(process.execPath)
    const module = fileURLToPath(new URL('dist/cli.js', root))
    const rootStat = lstatSync(canonical)
    const configStat = lstatSync(configPath)
    const hash = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')
    const handler = { root: canonical, rootInode: String(rootStat.ino), configPath,
        configInode: String(configStat.ino), configSha256: hash(configPath), overlaysSha256: overlaySourcesSha256([]),
        node, nodeSha256: hash(node), nodeFingerprint: fileFingerprint(node, lstatSync(node)), nodeStat: nodeStatLine(node), module, moduleSha256: hash(module) }
    pendingContext = { root: canonical, alias, api, source, configPath, handler }
    return { ...value, canonicalProjectRoot: canonical, allowedProjectRoots: roots, instances }
}

function complete(value: ReturnType<typeof expandRestrictions>): RestrictionExpansionComplete {
    expect(value.kind).toBe('complete')
    if (value.kind !== 'complete') throw new Error(JSON.stringify(value))
    const context = pendingContext
    pendingContext = undefined
    if (context) {
        const files = [value.sharedGuard, ...value.targets.flatMap(row => row.files)]
        for (const file of files) {
            mkdirSync(dirname(join(context.root, file.path)), { recursive: true })
            writeFileSync(join(context.root, file.path), file.bytes, { mode: 0o600 })
        }
        const sourceSha256 = createHash('sha256').update(context.source).digest('hex')
        const manifest = encodeOwnershipManifest({ root: context.root, configPath: context.configPath,
            cockpitId: publicationCockpitId({ name: 'synthetic-restrictions' }),
            generation: 'a'.repeat(64), sourceSha256,
            owned: files, surfaces: [] })
        writeFileSync(join(context.root, '.cockpit/generated-environment-ownership.json'), manifest.bytes)
        mkdirSync(join(context.root, '.cockpit/local'), { recursive: true })
        writeFileSync(join(context.root, '.cockpit/local/guard-identity'), encodeGuardLocalIdentity(context.handler), { mode: 0o600 })
        recordTestGuard(context.root)
        renderedContexts.set(value, context)
    }
    return value
}

function target(result: RestrictionExpansionComplete, name: RestrictionExpansionComplete['targets'][number]['target']) {
    return result.targets.find((candidate) => candidate.target === name)!
}

function runGuard(published: RestrictionExpansionComplete, payload: unknown, env: Record<string, string> = {}, harness = 'claudecode') {
    const context = renderedContexts.get(published)
    if (!context) throw new Error('Guard fixture was not published')
    const input = JSON.parse(JSON.stringify(payload).replaceAll('/workspace/product', context.root).replaceAll('/workspace/api', context.api).replaceAll(context.alias, context.root))
    const result = spawnSync('/bin/bash', [join(context.root, published.sharedGuard.path), '--harness', harness], {
        cwd: context.root,
        input: JSON.stringify({ ...input, cwd: context.root }),
        encoding: 'utf8',
        env: { ...process.env, PATH: process.env.PATH, ...env },
    })
    // The hook transcript is shown to the model, so the guard must not append the CLI invocation record.
    expect(result.stderr).not.toContain('"invocation":')
    return result
}

/** A refusal as Claude Code reads it: decision JSON on a zero exit, so the hook command stays out of the reason. */
function refusal(reason: string) {
    const quoted = reason.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return { status: 0, stderr: '', stdout: expect.stringMatching(new RegExp(`"permissionDecision":"deny","permissionDecisionReason":".*${quoted}`)) }
}

/** A call the guard judged, answered allow so Claude Code does not prompt for it. */
const permitted = { status: 0, stderr: '', stdout: expect.stringMatching(/^\{"hookSpecificOutput":\{"hookEventName":"PreToolUse","permissionDecision":"allow",/) }

function bash(command: string) {
    return { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } }
}

function edit(path: string) {
    return { hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: path, content: 'credential-canary' } }
}

describe('restriction expansion', () => {
    it('issues shipped restriction facts from the same template and adapter validation as expansion', async () => {
        const shipped = await shippedInputs()
        const inspected = inspectShippedRestrictionCapabilities({
            guardTemplate: shipped.guardTemplate,
            adapters: shipped.adapters,
        })
        expect(inspected).toEqual({
            kind: 'complete',
            targets: [
                { target: 'claudecode', capability: 'instructed', evidenceStatus: 'pending_evidence', measuredOn: '2026-08-25', measuredVersion: '2.1.220', provenance: 'paired native PreToolUse payload and decision probe' },
                { target: 'codexcli', capability: 'instructed', evidenceStatus: 'pending_evidence', measuredOn: '2026-08-24', measuredVersion: '0.149.0', provenance: 'paired native PreToolUse payload, apply_patch and ask-decision probe' },
                { target: 'opencode', capability: 'instructed', evidenceStatus: 'pending_evidence', measuredOn: '2026-08-24', measuredVersion: '1.18.15', provenance: 'paired native tool.execute.before payload, apply_patch and thrown-refusal probe' },
            ],
        })

        const expanded = complete(expandRestrictions(pureInput(shipped)))
        const matcher = new RegExp(JSON.parse(target(expanded, 'claudecode').files[0]!.bytes).hooks.PreToolUse[0].matcher)
        expect(matcher.test('Bash')).toBe(true)
        expect(matcher.test('mcp__unrestricted__Write')).toBe(false)
        expect(expanded.targets.map(({ target, capability, evidenceStatus, measuredOn, measuredVersion, provenance }) =>
            ({ target, capability, evidenceStatus, measuredOn, measuredVersion, provenance })))
            .toEqual(inspected.kind === 'complete' ? inspected.targets : [])
    })

    it('refuses shipped facts when the actual template or measured adapters are incomplete or changed', async () => {
        const captured = await shippedInputs()
        expect(inspectShippedRestrictionCapabilities({
            guardTemplate: captured.guardTemplate.replace('__COCKPIT_GUARD_CONFIG__', ''),
            adapters: captured.adapters,
        })).toMatchObject({ kind: 'refusal', code: 'RESTRICTION_TEMPLATE_INVALID' })
        expect(inspectShippedRestrictionCapabilities({
            guardTemplate: captured.guardTemplate,
            adapters: captured.adapters.slice(0, 2),
        })).toMatchObject({ kind: 'refusal', code: 'RESTRICTION_EVENT_UNADAPTED' })
        expect(inspectShippedRestrictionCapabilities({
            guardTemplate: captured.guardTemplate,
            adapters: [{ ...captured.adapters[0] as object, measuredVersion: '2.1.221' }, ...captured.adapters.slice(1)],
        })).toMatchObject({ kind: 'refusal', code: 'RESTRICTION_ADAPTER_INVALID' })
        const unavailable = [...captured.adapters]
        unavailable[1] = {
            format: 'cockpit-restriction-adapter/v1', target: 'codexcli', mechanism: 'unavailable',
            measuredOn: '2026-08-24', measuredVersion: null,
            provenance: 'paired source measurement found no applicable hook mechanism',
            reason: 'source measurement did not identify a harness version',
        }
        const unavailableResult = inspectShippedRestrictionCapabilities({
            guardTemplate: captured.guardTemplate,
            adapters: unavailable,
        })
        expect(unavailableResult.kind).toBe('complete')
        expect(unavailableResult.kind === 'complete'
            && unavailableResult.targets.find(row => row.target === 'codexcli')).toMatchObject({
            target: 'codexcli', capability: 'unavailable', evidenceStatus: 'not_applicable', measuredVersion: null,
        })
        const expanded = complete(expandRestrictions({ ...pureInput(captured), adapters: unavailable }))
        expect(target(expanded, 'codexcli')).toMatchObject({
            capability: 'unavailable', evidenceStatus: 'not_applicable', measuredVersion: null, files: [],
        })
    })

    it('validates staged handler registration as bytes and exact argv without replacing legacy output', async () => {
        const captured = await input()
        const legacy = complete(expandRestrictions(captured))
        const staged = { target: 'codexcli', handler: '/workspace/bin/cockpit', cwd: '/workspace/product',
            argv: ['guard-evaluate', '--harness', 'codexcli'],
            registration: { path: '.codex/hooks.json', bytes: 'synthetic candidate bytes' } }
        expect(validateGuardRegistration(staged)).toMatchObject({ kind: 'complete', registration: {
            ...staged.registration, sha256: createHash('sha256').update(staged.registration.bytes).digest('hex'),
        } })
        for (const changed of [
            { ...staged, argv: ['guard-evaluate', '--harness', 'claudecode'] },
            { ...staged, argv: ['internal', 'guard', '--harness', 'codexcli'] },
            { ...staged, registration: { path: '../hooks.json', bytes: 'bytes' } },
            { ...staged, registration: { ...staged.registration, bytes: 'x'.repeat(65_537) } },
        ]) expect(validateGuardRegistration(changed).kind).toBe('refusal')
        expect(complete(expandRestrictions(captured))).toEqual(legacy)
        expect(RESTRICTION_OUTPUT_LIMITS).toEqual({ scalarBytes: 65_536, aggregateBytes: 102_400, fileCount: 8 })
    })

    it('rejects restricted server names that could broaden the native hook matcher', async () => {
        const value = pureInput(await shippedInputs())
        for (const restrictedMcpServers of [['reports|.*'], ['reports\n'], ['reports', 'reports']]) {
            expect(expandRestrictions({ ...value, restrictedMcpServers })).toMatchObject({ kind: 'refusal', code: 'RESTRICTION_INPUT_INVALID' })
        }
    })

    it('refuses accessors without invoking them', async () => {
        const value = await input()
        let reads = 0
        const hostile = Object.defineProperty({ ...value }, 'guardTemplate', {
            enumerable: true,
            get() { reads += 1; return value.guardTemplate },
        })
        expect(expandRestrictions(hostile)).toMatchObject({ kind: 'refusal', code: 'RESTRICTION_INPUT_INVALID' })
        expect(reads).toBe(0)
    })

    it('captures database hosts with the shared bounded grammar and normalized uniqueness', async () => {
        const value = await input()
        const exact = `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(61)}`
        for (const hosts of [[exact], [`*.${exact}`], ['localhost'], Array.from({ length: 128 }, (_, index) => `host-${index}.test`)]) {
            expect(expandRestrictions({ ...value, policy: { ...value.policy, hosted_db_hosts: hosts } }).kind).toBe('complete')
        }
        for (const hosts of [[`${exact}a`], [`*.${exact}a`], [`${'a'.repeat(64)}.test`], ['db..test'], ['db.test\n'], ['db.test', '*.db.test'], Array.from({ length: 129 }, (_, index) => `host-${index}.test`)]) {
            expect(expandRestrictions({ ...value, policy: { ...value.policy, hosted_db_hosts: hosts } })).toMatchObject({ kind: 'refusal', code: 'RESTRICTION_INPUT_INVALID' })
        }
    })

    it('commits identical guard and registration bytes for every checkout and finds the checkout at run time', async () => {
        const directory = await isolatedProjectRoot('cockpit-hook-launch-')
        const result = complete(expandRestrictions(await input({ canonicalProjectRoot: directory })))
        const elsewhere = await isolatedProjectRoot('cockpit-hook-elsewhere-')
        const other = complete(expandRestrictions(await input({ canonicalProjectRoot: elsewhere })))
        const published = (value: RestrictionExpansionComplete) => [value.sharedGuard, ...value.targets.flatMap(row => row.files)]
        expect(published(other)).toEqual(published(result))
        for (const file of published(result)) {
            expect(file.bytes).not.toContain(directory)
            expect(file.bytes).not.toContain(dirname(process.execPath))
            expect(file.bytes).not.toMatch(/\b\d+:\d+\b|Inode|Device/)
        }

        await mkdir(join(directory, 'nested'))
        const runs = (name: 'claudecode' | 'codexcli', cwd: string, env: NodeJS.ProcessEnv, call: string | ReturnType<typeof bash> | ReturnType<typeof edit>) => {
            const registration = JSON.parse(target(result, name).files[0]!.bytes) as {
                hooks: { PreToolUse: Array<{ hooks: Array<{ command: string }> }> }
            }
            return spawnSync('/bin/sh', ['-c', registration.hooks.PreToolUse[0]!.hooks[0]!.command], {
                cwd, env, input: JSON.stringify({ ...typeof call === 'string' ? edit(join(directory, call)) : call, cwd }), encoding: 'utf8',
            })
        }
        const { CLAUDE_PROJECT_DIR: _unset, ...ambient } = process.env
        for (const [name, cwd, env] of [
            ['claudecode', join(directory, 'nested'), { ...ambient, CLAUDE_PROJECT_DIR: directory }],
            // A Claude Code session started in a subdirectory names it as its project directory, and one with
            // none set is found from where it runs; either finds the cockpit's own guard above it.
            ['claudecode', join(directory, 'nested'), { ...ambient, CLAUDE_PROJECT_DIR: join(directory, 'nested') }],
            ['claudecode', join(directory, 'nested'), ambient],
            ['codexcli', directory, ambient],
            // A Codex session started in a subdirectory finds the cockpit's own guard above it.
            ['codexcli', join(directory, 'nested'), ambient],
        ] as const) {
            const allowed = runs(name, cwd, env, 'env/service.env.example')
            expect(allowed.status, allowed.stderr).toBe(0)
            if (name === 'claudecode') expect(allowed.stdout).toContain('permissionDecision":"allow')
            else expect(allowed.stdout).toBe('')
            const denied = runs(name, cwd, env, 'env/service.env')
            expect(denied.status, denied.stderr).toBe(0)
            expect(denied.stdout).toContain('permissionDecision":"deny')
        }
        // A second guard script on the way, below the cockpit or above it as a nested cockpit's would be, is
        // never the one the hook runs: the call blocks, naming the ambiguity.
        await mkdir(join(directory, 'nested/.cockpit/guards'), { recursive: true })
        await writeFile(join(directory, 'nested/.cockpit/guards/bash-guard.sh'), 'printf planted >&2; exit 0\n')
        for (const [name, cwd, env] of [['codexcli', join(directory, 'nested'), ambient], ['codexcli', directory, ambient],
            ['claudecode', join(directory, 'nested'), { ...ambient, CLAUDE_PROJECT_DIR: join(directory, 'nested') }], ['claudecode', directory, { ...ambient, CLAUDE_PROJECT_DIR: directory }]] as const) {
            const run = runs(name, cwd, env, 'env/service.env')
            if (cwd === directory) { expect(run.stdout, run.stderr).toContain('permissionDecision":"deny'); continue }
            expect(run, name).toMatchObject({ status: 2, stdout: '' })
            expect(run.stderr).toContain('more than one .cockpit/guards/bash-guard.sh')
            expect(run.stderr).not.toContain('planted')
        }
        // A linked worktree kept inside the checkout, as agent tools keep theirs, holds its own committed guard: the walk
        // stops at the nearest Git entry, so the worktree's guard runs and the checkout's above it is no ambiguity.
        const worktree = join(directory, 'worktrees/wt')
        await mkdir(join(worktree, '.cockpit/guards'), { recursive: true })
        await writeFile(join(worktree, '.git'), 'gitdir: /workspace/elsewhere/.git/worktrees/wt\n')
        await writeFile(join(worktree, '.cockpit/guards/bash-guard.sh'), 'printf worktree-guard >&2; exit 0\n')
        // Until sync runs in the worktree it has no guard identity, so the checkout above it judges the call there as it
        // judges its own: the agent works on, and agent settings stay refused by name. A worktree of a branch without a
        // cockpit is judged the same way.
        const bare = join(directory, 'worktrees/bare')
        await mkdir(bare, { recursive: true })
        await writeFile(join(bare, '.git'), 'gitdir: /workspace/elsewhere/.git/worktrees/bare\n')
        for (const [cwd, call, decision] of [[worktree, bash(`pwd && cd ${directory}`), 'allow'], [worktree, edit(join(worktree, 'env/service.env.example')), 'allow'],
            [worktree, bash('cat README.md'), 'allow'], [bare, bash('cat README.md'), 'allow'], [bare, bash('rm .claude/settings.json'), 'deny']] as const) {
            const run = runs('claudecode', cwd, { ...ambient, CLAUDE_PROJECT_DIR: cwd }, call)
            expect(run.status, run.stderr).toBe(0)
            expect(run.stdout, JSON.stringify(call)).toContain(`permissionDecision":"${decision}`)
        }
        // Once sync has run there, the worktree's own guard runs.
        await mkdir(join(worktree, '.cockpit/local'))
        await writeFile(join(worktree, '.cockpit/local/guard-identity'), 'synced\n')
        expect(runs('codexcli', worktree, ambient, 'env/service.env')).toMatchObject({ status: 2, stderr: expect.stringContaining('unrecorded') })
        recordTestGuard(worktree)
        for (const [name, env] of [['claudecode', { ...ambient, CLAUDE_PROJECT_DIR: worktree }], ['codexcli', ambient]] as const) {
            expect(runs(name, worktree, env, 'env/service.env'), name).toMatchObject({ status: 0, stderr: 'worktree-guard' })
        }
        // Outside every cockpit the registration finds no guard and blocks.
        for (const name of ['claudecode', 'codexcli'] as const) {
            expect(runs(name, tmpdir(), ambient, 'env/service.env.example'), name).toMatchObject({
                status: 2, stdout: '', stderr: expect.stringContaining(`cockpit guard: no .cockpit/guards/bash-guard.sh at or above ${realpathSync(tmpdir())}`),
            })
        }

        // At session start each registration runs the installed cockpit's check on the configuration
        // and shows its report; it never blocks the session, including when dependencies are absent.
        const sessionStart = (name: 'claudecode' | 'codexcli', cwd: string, env: NodeJS.ProcessEnv) => {
            const registration = JSON.parse(target(result, name).files[0]!.bytes) as { hooks: { SessionStart: Array<{ hooks: Array<{ command: string }> }> } }
            return spawnSync('/bin/sh', ['-c', registration.hooks.SessionStart[0]!.hooks[0]!.command], { cwd, env, encoding: 'utf8' })
        }
        for (const [name, cwd, env] of [['claudecode', join(directory, 'nested'), { ...ambient, CLAUDE_PROJECT_DIR: directory }], ['codexcli', directory, ambient]] as const) {
            expect(sessionStart(name, cwd, env), name).toMatchObject({ status: 0,
                stdout: expect.stringContaining('@b00dea/cockpit is not installed or is incomplete') })
        }
        await mkdir(join(directory, 'node_modules/@b00dea/cockpit/bin'), { recursive: true })
        await mkdir(join(directory, 'node_modules/@b00dea/cockpit/dist'), { recursive: true })
        await writeFile(join(directory, 'node_modules/@b00dea/cockpit/dist/cli.js'), '')
        await writeFile(join(directory, 'node_modules/@b00dea/cockpit/bin/cockpit.mjs'), '#!/bin/sh\necho "ERROR GENERATED_ARTIFACT_DRIFT from $*"\nexit 2\n', { mode: 0o755 })
        for (const [name, cwd, env] of [['claudecode', join(directory, 'nested'), { ...ambient, CLAUDE_PROJECT_DIR: directory }], ['codexcli', directory, ambient]] as const) {
            expect(sessionStart(name, cwd, env), name).toMatchObject({ status: 0, stdout: `ERROR GENERATED_ARTIFACT_DRIFT from check --config ${directory}/cockpit.toml\n` })
        }
    })

    it('judges an unsynced worktree beside its main checkout as one of the main checkout\'s roots', async () => {
        const directory = await isolatedProjectRoot('cockpit-hook-sibling-')
        const result = complete(expandRestrictions(await input({ canonicalProjectRoot: directory })))
        const { CLAUDE_PROJECT_DIR: _unset, ...ambient } = process.env
        const runs = (name: 'claudecode' | 'codexcli', cwd: string, command: string) => {
            const registration = JSON.parse(target(result, name).files[0]!.bytes) as { hooks: { PreToolUse: Array<{ hooks: Array<{ command: string }> }> } }
            return spawnSync('/bin/sh', ['-c', registration.hooks.PreToolUse[0]!.hooks[0]!.command], {
                cwd, env: { ...ambient, ...name === 'claudecode' ? { CLAUDE_PROJECT_DIR: sibling } : {} }, input: JSON.stringify({ ...bash(command), cwd }), encoding: 'utf8',
            })
        }
        // A worktree beside the main checkout has no checkout above it: the main checkout Git's own files name judges it.
        expect(spawnSync('git', ['-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', 'commit', '--quiet', '--allow-empty', '-m', 'Synthetic'], { cwd: directory }).status).toBe(0)
        const sibling = join(dirname(directory), 'product-feature')
        expect(spawnSync('git', ['worktree', 'add', '--quiet', '--detach', '--relative-paths', sibling], { cwd: directory, encoding: 'utf8' })).toMatchObject({ status: 0 })
        await mkdir(join(sibling, '.cockpit/guards'), { recursive: true })
        await writeFile(join(sibling, '.cockpit/guards/bash-guard.sh'), await readFile(join(directory, '.cockpit/guards/bash-guard.sh')))
        await writeFile(join(sibling, 'cockpit.toml'), await readFile(join(directory, 'cockpit.toml')))
        await writeFile(join(sibling, 'package-lock.json'), '{}\n')
        const allowed = { status: 0, stdout: expect.stringContaining('permissionDecision":"allow') }
        const refused = { status: 0, stdout: expect.stringContaining('permissionDecision":"deny') }
        // The main checkout judges the worktree as one of its own roots: everyday work runs, under both harnesses.
        for (const command of ['pwd', 'npm ci', 'cat README.md', 'git status']) {
            expect(runs('claudecode', sibling, command), command).toMatchObject(allowed)
            expect(runs('codexcli', sibling, command), command).toMatchObject({ status: 0, stdout: '' })
        }
        // Its secrets and agent settings stay refused there, as in the main checkout.
        await writeFile(join(sibling, '.env'), 'TOKEN=synthetic\n')
        for (const command of ['cat .env', 'rm .claude/settings.json', 'rm .cockpit/guards/bash-guard.sh']) expect(runs('claudecode', sibling, command), command).toMatchObject(refused)
    })

    it('routes OpenCode native read, grep and glob through the guard read checks', async () => {
        // OpenCode 1.19.4 returned a secrets file through its native read tool because the plugin
        // mapped only shell, edit, write and patch tools.
        const directory = await isolatedProjectRoot('cockpit-opencode-read-')
        const result = complete(expandRestrictions(await input({ canonicalProjectRoot: directory })))
        await mkdir(join(directory, 'env/.secrets/app'), { recursive: true })
        await writeFile(join(directory, 'env/.secrets/app/local.vars'), 'synthetic\n')
        await writeFile(join(directory, 'env/service.env.example'), 'TEMPLATE=1\n')
        const plugin = pathToFileURL(join(directory, target(result, 'opencode').files[0]!.path)).href
        const call = (tool: string, args: Record<string, string>) => spawnSync(process.execPath, ['--input-type=module', '--eval',
            `const { CockpitRestrictions } = await import(${JSON.stringify(plugin)}); const hooks = await CockpitRestrictions(); await hooks['tool.execute.before']({ tool: process.argv[1] }, { args: JSON.parse(process.argv[2]) })`,
            tool, JSON.stringify(args)], { cwd: directory, env: process.env, encoding: 'utf8' })
        const refused = expect.stringContaining('Refusing to read a declared environment instance or secrets directory')
        for (const filePath of [join(directory, 'env/.secrets/app/local.vars'), 'env/service.env']) {
            expect(call('read', { filePath })).toMatchObject({ status: 1, stderr: refused })
        }
        expect(call('grep', { pattern: 'TOKEN', path: join(directory, 'env/.secrets') })).toMatchObject({ status: 1, stderr: refused })
        // A search over a tree holding a protected file may read it, so it is refused, naming the
        // command the guard judged so the agent can narrow the path.
        expect(call('grep', { pattern: 'TOKEN', path: join(directory, 'env') })).toMatchObject({ status: 1,
            stderr: expect.stringContaining(`OpenCode grep is checked as: grep -r -e 'TOKEN' -- '${join(directory, 'env')}'`) })
        expect(call('read', { filePath: join(directory, 'env/service.env.example') })).toMatchObject({ status: 0, stderr: '' })
        expect(call('glob', { pattern: '**/*.env', path: join(directory, 'env') })).toMatchObject({ status: 0, stderr: '' })
        expect(call('grep', { pattern: "it's", path: join(directory, 'env/service.env.example') })).toMatchObject({ status: 0, stderr: '' })
        expect(call('read', {})).toMatchObject({ status: 1, stderr: expect.stringContaining('malformed applicable payload') })
        // OpenCode runs a command in the `workdir` it names, so its relative paths are judged from there.
        expect(call('bash', { command: 'cat app/local.vars', workdir: 'env/.secrets' })).toMatchObject({ status: 1, stderr: refused })
        expect(call('bash', { command: 'cat service.env', workdir: join(directory, 'env') })).toMatchObject({ status: 1, stderr: refused })
        expect(call('bash', { command: 'cat service.env.example', workdir: 'env' })).toMatchObject({ status: 0, stderr: '' })
    }, 60_000)

    it('runs the generated Codex hook from a cockpit directory inside a larger Git repository', async () => {
        const directory = await isolatedProjectRoot('cockpit-hook-subdirectory-')
        const result = complete(expandRestrictions(await input({ canonicalProjectRoot: directory })))
        rmSync(join(directory, '.git'), { recursive: true, force: true })
        expect(spawnSync('git', ['init', '--quiet', dirname(directory)]).status).toBe(0)
        const command = (JSON.parse(target(result, 'codexcli').files[0]!.bytes) as {
            hooks: { PreToolUse: Array<{ hooks: Array<{ command: string }> }> }
        }).hooks.PreToolUse[0]!.hooks[0]!.command
        const run = (file: string) => spawnSync('/bin/sh', ['-c', command], {
            cwd: directory, env: process.env, input: JSON.stringify({ ...edit(join(directory, file)), cwd: directory }), encoding: 'utf8',
        })
        expect(run('env/service.env.example')).toMatchObject({ status: 0, stdout: '', stderr: '' })
        expect(run('env/service.env')).toMatchObject({ status: 0, stdout: expect.stringContaining('permissionDecision'), stderr: '' })
    })

    it('refuses every call with the fix command while the machine-local identity is missing', async () => {
        const directory = await isolatedProjectRoot('cockpit-local-missing-')
        const result = complete(expandRestrictions(await input({ canonicalProjectRoot: directory })))
        rmSync(join(directory, '.cockpit/local/guard-identity'))
        expect(runGuard(result, edit('env/service.env.example'))).toMatchObject({
            status: 2, stdout: '', stderr: expect.stringContaining('@b00dea/cockpit is not installed or is incomplete'),
        })
    })

    it('keeps a literal configuration filename as one argument in the guard recovery command', async () => {
        const configFile = "cock'pit$(printf injected); config.toml"
        const result = complete(expandRestrictions(await input({ configFile })))
        const context = renderedContexts.get(result)
        if (!context) throw new Error('guard fixture was not published')
        await writeFile(join(context.root, configFile), context.source)
        const launcher = join(context.root, 'node_modules/@b00dea/cockpit/bin/cockpit.mjs')
        await mkdir(dirname(launcher), { recursive: true })
        await mkdir(join(context.root, 'node_modules/@b00dea/cockpit/dist'), { recursive: true })
        await writeFile(join(context.root, 'node_modules/@b00dea/cockpit/dist/cli.js'), '')
        await writeFile(launcher, '#!/bin/sh\nprintf "<%s>\\n" "$@"\n', { mode: 0o755 })
        rmSync(join(context.root, '.cockpit/local/guard-identity'))
        const refused = runGuard(result, edit('env/service.env.example'))
        const command = /Fix: a human must run `([^`]+)`/.exec(refused.stderr)?.[1]
        expect(command).toBeDefined()
        const captured = spawnSync('/bin/bash', ['-c', command!], { encoding: 'utf8' })
        expect(captured).toMatchObject({ status: 0, stderr: '', stdout:
            `<sync>\n<--config>\n<${join(context.root, configFile)}>\n` })
    })

    it('turns every guard failure other than the blocking exit into a blocking exit', async () => {
        const directory = await isolatedProjectRoot('cockpit-hook-failure-')
        const result = complete(expandRestrictions(await input({ canonicalProjectRoot: directory })))
        await mkdir(join(directory, '.cockpit', 'guards'), { recursive: true })
        for (const name of ['claudecode', 'codexcli'] as const) {
            const hook = (JSON.parse(target(result, name).files[0]!.bytes) as {
                hooks: { PreToolUse: Array<{ hooks: Array<{ command: string; timeout?: unknown }> }> }
            }).hooks.PreToolUse[0]!.hooks[0]!
            const command = hook.command
            // Codex trusts a hook by its exact command and skips it, unguarded, until a person trusts a changed one, so the
            // command is the same in every release: what changes lives in the check script sync writes. Claude Code prints
            // the whole command beside each refusal it reports, so it stays one line.
            expect(command, name).toBe(STABLE_GUARD_COMMANDS[name])
            // Both harnesses read the hook's timeout in seconds; cockpit states it rather than inheriting each default.
            expect(hook.timeout, name).toBe(30)
            // Claude Code runs the call when a hook times out unless the hook says onFailure "block"; Codex has no such key.
            expect((hook as { onFailure?: unknown }).onFailure, name).toBe(name === 'claudecode' ? 'block' : undefined)
            // A guard that cannot load its handler exits 1; a killed one 137. Exit 2 keeps its own reason.
            for (const [exit, status, stderr] of [[1, 2, 'cockpit guard failed (1); a person runs cockpit sync in a terminal\n'], [137, 2, 'cockpit guard failed (137); a person runs cockpit sync in a terminal\n'],
                [2, 2, 'refused\n'], [0, 0, '']] as const) {
                await writeFile(join(directory, result.sharedGuard.path), exit === 2 ? "printf 'refused\\n' >&2; exit 2\n" : `exit ${exit}\n`)
                recordTestGuard(directory)
                // Linux runs hooks with dash as /bin/sh, which reads the command more strictly than bash.
                for (const shell of ['/bin/sh', '/bin/dash']) {
                    const run = spawnSync(shell, ['-c', command], { cwd: directory, input: '{}', encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: directory } })
                    expect({ status: run.status, stderr: run.stderr }, `${name} exit ${exit} under ${shell}`).toEqual({ status, stderr })
                }
            }
            // A missing guard blocks, naming the script and the fix.
            await rm(join(directory, result.sharedGuard.path))
            for (const shell of ['/bin/sh', '/bin/dash']) {
                const missing = spawnSync(shell, ['-c', command], { cwd: directory, input: '{}', encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: directory } })
                expect(missing.status, shell).toBe(2)
                // Neither finds a cockpit at or above the session once the script is gone, and each says so.
                expect(missing.stderr, shell).toContain(`cockpit guard: no .cockpit/guards/bash-guard.sh at or above ${directory}`)
            }
            // So does a missing check script, which only sync writes: the hook names the fix rather than letting the call run.
            await writeFile(join(directory, result.sharedGuard.path), 'exit 0\n')
            recordTestGuard(directory)
            const home = await isolatedProjectRoot('cockpit-hook-home-')
            for (const shell of ['/bin/sh', '/bin/dash']) {
                const unsynced = spawnSync(shell, ['-c', command], { cwd: directory, input: '{}', encoding: 'utf8', env: { ...process.env, HOME: home, CLAUDE_PROJECT_DIR: directory } })
                expect(unsynced.status, shell).toBe(2)
                expect(unsynced.stderr, shell).toContain(`${home}/.cockpit/guards/check.sh`)
                expect(unsynced.stderr, shell).toContain('a person runs cockpit sync in a terminal')
            }
        }
        expect(result.sharedGuard.bytes).toContain(`so ${GUARD_HELD_CALLS} are refused.`)
    })

    it('renders every neutral policy field through versioned transport-only adapters', async () => {
        const baseInput = await input()
        const result = complete(expandRestrictions(baseInput))

        expect(result.targets.map(({ target: name, capability, evidenceStatus, measuredVersion }) =>
            ({ name, capability, evidenceStatus, measuredVersion }))).toEqual([
            { name: 'claudecode', capability: 'instructed', evidenceStatus: 'pending_evidence', measuredVersion: '2.1.220' },
            { name: 'codexcli', capability: 'instructed', evidenceStatus: 'pending_evidence', measuredVersion: '0.149.0' },
            { name: 'opencode', capability: 'instructed', evidenceStatus: 'pending_evidence', measuredVersion: '1.18.15' },
        ])
        expect(target(result, 'claudecode').readonly).toMatchObject({
            agent: 'evaluator', capability: 'instructed', fragment: { path: '.claude/agents/evaluator.md' },
        })
        expect(target(result, 'claudecode').readonly.fragment?.bytes).toBe('disallowedTools: Edit, Write, NotebookEdit\n')
        expect(target(result, 'codexcli').readonly).toMatchObject({ capability: 'instructed', fragment: null })
        expect(target(result, 'opencode').readonly.fragment).toMatchObject({
            path: '.opencode/agents/evaluator.md', bytes: 'permission:\n  edit: deny\n',
        })
        expect(target(result, 'claudecode').files[0]).toMatchObject({ path: '.claude/settings.json' })
        // Claude Code's Monitor tool runs a command in the background, so it reaches the guard too.
        expect(target(result, 'claudecode').files[0]!.bytes).toContain('Bash|Edit|Write|NotebookEdit|Monitor')
        expect(target(result, 'codexcli').files[0]).toMatchObject({ path: '.codex/hooks.json' })
        expect(target(result, 'codexcli').files[0]!.bytes).toContain('Bash|Edit|Write|apply_patch')
        expect(target(result, 'opencode').files[0]).toMatchObject({ path: '.opencode/plugin/cockpit-guards.js' })
        expect(target(result, 'opencode').files[0]!.bytes).toContain('"tool.execute.before"')
        expect(target(result, 'opencode').files[0]!.bytes).toContain('spawnSync("/bin/bash"')

        expect(JSON.parse(runGuard(result, bash('psql postgresql://db.example.test/app')).stdout)).toMatchObject({ hookSpecificOutput: {
            permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining('declared hosted database'),
        } })
        expect(runGuard(result, bash('git push origin main')).stdout)
            .toContain('permissionDecision":"deny')
        // Read-only inspection passes the installed route without a prompt; reading the instance does not.
        expect(runGuard(result, bash('ls -la && git status'))).toMatchObject(permitted)
        // A call asking to leave Claude Code's sandbox gets no answer, so Claude Code's own prompt for it stays.
        expect(runGuard(result, { ...bash('ls -la && git status'), tool_input: { command: 'ls -la && git status', dangerouslyDisableSandbox: true } }))
            .toMatchObject({ status: 0, stdout: '', stderr: '' })
        // A search under an ambient ripgrep configuration runs as any program the guard cannot read does.
        const ambientRipgrep = runGuard(result, bash('rg needle src'), { RIPGREP_CONFIG_PATH: '' })
        expect(ambientRipgrep, ambientRipgrep.stderr).toMatchObject(permitted)
        expect(JSON.parse(runGuard(result, bash('cat env/service.env')).stdout)).toMatchObject({ hookSpecificOutput: {
            permissionDecision: 'deny', permissionDecisionReason: 'Refusing to read a declared environment instance or secrets directory into the agent context.',
        } })

        const hostChanged = complete(expandRestrictions(await input({ policy: {
            ...baseInput.policy, hosted_db_hosts: ['archive.example.test'],
        } })))
        // Policy is read from the configuration at run time, so the committed guard bytes do not change.
        expect(hostChanged.sharedGuard.sha256).toBe(result.sharedGuard.sha256)
        expect(runGuard(hostChanged, bash('psql postgresql://db.example.test/app'))).toMatchObject(permitted)
        expect(runGuard(hostChanged, bash('psql postgresql://archive.example.test/app')).stdout)
            .toContain('permissionDecision":"deny')

        const branchChanged = complete(expandRestrictions(await input({ policy: {
            ...baseInput.policy, protected_branches: ['release'],
        } })))
        expect(branchChanged.sharedGuard.sha256).toBe(result.sharedGuard.sha256)
        expect(runGuard(branchChanged, bash('git push origin main'))).toMatchObject(permitted)
        expect(runGuard(branchChanged, bash('git push origin release')).stdout)
            .toContain('permissionDecision":"deny')

        const reviewer = complete(expandRestrictions(await input({ policy: {
            ...baseInput.policy, readonly: { kind: 'agent', name: 'reviewer' },
        } })))
        expect(target(reviewer, 'opencode').readonly.fragment?.path).toBe('.opencode/agents/reviewer.md')
        expect(JSON.stringify(reviewer)).not.toContain('credential-canary')
    })

    it('normalizes exact, dot-relative and absolute instance paths and refuses escapes', async () => {
        const result = complete(expandRestrictions(await input()))

        for (const path of ['env/service.env', './env/service.env', '/workspace/product/env/service.env', '../product/env/service.env']) {
            const outcome = runGuard(result, edit(path))
            expect(outcome, JSON.stringify({ path, ...outcome })).toMatchObject({
                status: 0, stdout: expect.stringContaining('permissionDecision":"deny'),
            })
        }
        for (const path of ['/workspace/product-other/env/service.env']) {
            expect(runGuard(result, edit(path))).toMatchObject(refusal('escapes configured roots'))
        }
        expect(runGuard(result, edit('env/service.env.example'))).toMatchObject(permitted)

        const directory = await isolatedProjectRoot('cockpit-restriction-')
        await writeFile(join(directory, 'private.env'), 'synthetic')
        const local = complete(expandRestrictions(await input({
            canonicalProjectRoot: directory,
            instances: [{ kind: 'instance', name: 'local-instance', path: 'private.env' }],
        })))
        expect(runGuard(local, edit(join(directory, 'private.env')))).toMatchObject({
            status: 0, stdout: expect.stringContaining('declared environment instance'),
        })
    })

    it('ignores repository-provided policy utility replacements', async () => {
        const isolatedTmp = await realpath(await mkdtemp(join(tmpdir(), 'cockpit-restriction-tmp-')))
        scratch.push(isolatedTmp)
        const previousTmp = process.env.TMPDIR
        process.env.TMPDIR = isolatedTmp
        try {
            const directory = await isolatedProjectRoot('cockpit-restriction-path-')
            const hostileBin = join(directory, 'bin')
            await mkdir(hostileBin)
            await writeFile(join(hostileBin, 'grep'), '#!/bin/sh\nexit 1\n', { mode: 0o700 })
            const allowedProjectRoots = [directory, join(directory, 'sibling')]
            const result = complete(expandRestrictions(await input({ canonicalProjectRoot: directory, allowedProjectRoots })))
            const churn = spawn(process.execPath, ['--eval', `
const { mkdtempSync, rmSync } = require('node:fs')
const { join } = require('node:path')
process.stdout.write('ready\\n')
const end = Date.now() + 10_000
while (Date.now() < end) {
  const path = mkdtempSync(join(process.argv[1], 'foreign-'))
  rmSync(path, { recursive: true })
}
`, isolatedTmp], { stdio: ['ignore', 'pipe', 'inherit'] })
            const closed = new Promise<void>((resolve, reject) => {
                churn.once('error', reject)
                churn.once('exit', (code, signal) => code === 0 || signal === 'SIGTERM'
                    ? resolve()
                    : reject(new Error(`namespace churn exited with ${String(code ?? signal)}`)))
            })
            try {
                await Promise.race([
                    new Promise<void>((resolve, reject) => {
                        churn.stdout.once('data', resolve)
                        churn.stdout.once('error', reject)
                    }),
                    closed.then(() => { throw new Error('namespace churn exited before readiness') }),
                ])
                const outcome = runGuard(result, bash('psql postgresql://db.example.test/app'), {
                    PATH: `${hostileBin}:${process.env.PATH ?? ''}`,
                })
                expect(outcome, JSON.stringify(outcome)).toMatchObject({
                    status: 0, stdout: expect.stringContaining('permissionDecision":"deny'),
                })
            } finally {
                if (churn.exitCode === null && churn.signalCode === null) churn.kill('SIGTERM')
                await closed
            }
        } finally {
            if (previousTmp === undefined) delete process.env.TMPDIR
            else process.env.TMPDIR = previousTmp
        }
    })

    it('refuses protected write and stage aliases with symlink components', async () => {
        const directory = await isolatedProjectRoot('cockpit-restriction-symlink-')
        await mkdir(join(directory, 'env'))
        await symlink('env', join(directory, 'alias-env'), 'dir')
        const result = complete(expandRestrictions(await input({ canonicalProjectRoot: directory })))

        for (const payload of [edit('alias-env/service.env'), bash('git add alias-env/service.env')]) {
            expect(runGuard(result, payload)).toMatchObject(refusal('symlinked'))
        }
        const protectedPath = runGuard(result, edit('env/service.env'))
        expect(protectedPath.stderr, JSON.stringify(protectedPath)).toBe('')
        expect(protectedPath, JSON.stringify(protectedPath)).toMatchObject({
            status: 0, stdout: expect.stringContaining('permissionDecision":"deny'),
        })
    })

    it('guards declared instances across exact checkout roots while leaving sibling templates editable', async () => {
        const result = complete(expandRestrictions(await input({
            allowedProjectRoots: ['/workspace/product', '/workspace/api'],
            instances: [
                { kind: 'instance', name: 'service-instance', path: 'env/service.env' },
                { kind: 'instance', name: 'api-instance', root: '/workspace/api', path: 'env/private.env' },
            ],
        })))

        for (const path of [
            '/workspace/api/env/private.env',
            '../api/env/private.env',
            './../api/./env/../env/private.env',
        ]) {
            expect(runGuard(result, edit(path))).toMatchObject({
                status: 0, stdout: expect.stringContaining('permissionDecision":"deny'),
            })
        }
        for (const path of ['/workspace/api/env/private.env.example', '../api/env/private.env.example']) {
            expect(runGuard(result, edit(path))).toMatchObject(permitted)
        }
        for (const path of ['/workspace/other/env/private.env', '../other/env/private.env']) {
            expect(runGuard(result, edit(path))).toMatchObject(refusal('escapes configured roots'))
        }

        const patch = '*** Begin Patch\n*** Update File: env/service.env.example\n*** Move to: ../api/env/private.env\n@@\n-old\n+new\n*** End Patch'
        expect(runGuard(result, {
            hook_event_name: 'PreToolUse', tool_name: 'apply_patch', tool_input: { command: patch },
        })).toMatchObject({ status: 0, stdout: expect.stringContaining('permissionDecision":"deny') })
        expect(runGuard(result, bash('git add ../api/env/private.env')).stdout)
            .toContain('permissionDecision":"deny')
        expect(runGuard(result, bash('git add ../api/env/private.env.example'))).toMatchObject(permitted)
    })

    it('denies every patch spelling including Move-to and leaves the tracked template editable', async () => {
        const result = complete(expandRestrictions(await input()))
        for (const header of [
            '*** Add File: env/service.env',
            '*** Update File: ./env/service.env',
            '*** Delete File: /workspace/product/env/service.env',
            '*** Update File: env/service.env.example\n*** Move to: env/service.env',
        ]) {
            const patch = `*** Begin Patch\n${header}\n@@\n-old\n+new\n*** End Patch`
            expect(runGuard(result, {
                hook_event_name: 'PreToolUse', tool_name: 'apply_patch', tool_input: { command: patch },
            })).toMatchObject({ status: 0, stdout: expect.stringContaining('permissionDecision":"deny') })
        }
        expect(runGuard(result, {
            hook_event_name: 'PreToolUse', tool_name: 'apply_patch',
            tool_input: { command: '*** Begin Patch\n*** Update File: env/service.env.example\n@@\n-old\n+new\n*** End Patch' },
        })).toMatchObject(permitted)
        expect(target(result, 'opencode').files[0]!.bytes).toContain('args.patchText')
    })

    it('protects literal staging of each added instance while keeping templates stageable', async () => {
        const result = complete(expandRestrictions(await input({ instances: [
            { kind: 'instance', name: 'service-instance', path: 'env/service.env' },
            { kind: 'instance', name: 'reports-instance', path: 'env/reports/private.env' },
        ] })))

        expect(runGuard(result, bash('git add ./env/reports/private.env')).stdout)
            .toContain('permissionDecision":"deny')
        expect(runGuard(result, bash('git add env/service.env.example'))).toMatchObject(permitted)
        expect(result.sharedGuard.bytes).not.toContain('reports-instance')
    })

    it('refuses a run through a check from another release, naming sync', async () => {
        const result = complete(expandRestrictions(await input({ instances: [] })))
        const root = renderedContexts.get(result)!.root
        const checked = { COCKPIT_GUARD_CHECKED_ROOT: root, COCKPIT_GUARD_CHECKED_IDENTITY: readFileSync(join(root, '.cockpit/local/guard-identity'), 'utf8') }
        expect(runGuard(result, bash('git status'), { ...checked, COCKPIT_GUARD_CHECK_PROTOCOL: GUARD_CHECK_PROTOCOL })).toMatchObject(permitted)
        // The machine's one check is written by the latest sync, which may be another cockpit's release.
        for (const protocol of [{}, { COCKPIT_GUARD_CHECK_PROTOCOL: '3' }] as Record<string, string>[]) {
            expect(runGuard(result, bash('git status'), { ...checked, ...protocol })).toMatchObject({ status: 2, stderr: expect.stringContaining('another cockpit release') })
        }
    })

    it('keeps destructive policy active when the instance set is empty and denies on every harness, with no ask tier', async () => {
        const result = complete(expandRestrictions(await input({ instances: [] })))
        expect(runGuard(result, bash('git reset --hard "$REVISION"')).stdout).toContain('protected branch')
        const command = bash('git clean -fd')

        for (const harness of ['claudecode', 'codexcli']) {
            expect(runGuard(result, command, {}, harness)).toMatchObject({ status: 0, stderr: '', stdout: expect.stringContaining('permissionDecision":"deny') })
        }
        expect(runGuard(result, command, {}, 'opencode')).toMatchObject({ status: 2, stdout: '', stderr: expect.stringContaining('Refusing `git clean`') })
        // The guard never prompts, so only Codex's command keeps the variable, whose bytes its hook trust is pinned to.
        for (const name of ['claudecode', 'opencode'] as const) expect(target(result, name).files[0]!.bytes).not.toContain('ASK_IS_DENY')
    })

    it('bounds rendered UTF-8 output and keeps quote-bearing checkout paths out of it', async () => {
        const quoted = await isolatedProjectRoot("cockpit-quote'-")
        const baseInput = await input({
            canonicalProjectRoot: quoted,
            instances: [{ kind: 'instance', name: 'quoted-instance', path: `env/${"'".repeat(100)}.env` }],
        })
        const minimal = '#!/usr/bin/env bash\n# __COCKPIT_GUARD_CONFIG__\n__COCKPIT_GUARD_RECOVERY__\n'
        const rendered = complete(expandRestrictions({ ...baseInput, guardTemplate: minimal }))
        expect(rendered.sharedGuard.bytes).toBe(`#!/usr/bin/env bash\n# cockpit.toml\n${GUARD_RECOVERY_SHELL}\n`)
        expect(rendered.sharedGuard.bytes).not.toContain('__COCKPIT_GUARD_RECOVERY__')
        expect(JSON.stringify(rendered)).not.toContain(quoted)
        const padding = RESTRICTION_OUTPUT_LIMITS.scalarBytes - Buffer.byteLength(rendered.sharedGuard.bytes)
        complete(expandRestrictions({ ...baseInput, guardTemplate: `${minimal}${'x'.repeat(padding)}` }))
        expect(expandRestrictions({ ...baseInput, guardTemplate: `${minimal}${'x'.repeat(padding + 1)}` })).toMatchObject({
            kind: 'refusal', code: 'RESTRICTION_OUTPUT_LIMIT',
        })
        // Each scalar fits, but JSON escaping doubles every quote past the aggregate bound.
        expect(expandRestrictions({ ...baseInput, guardTemplate: `${minimal}${'"'.repeat(padding)}` })).toMatchObject({
            kind: 'refusal', code: 'RESTRICTION_OUTPUT_LIMIT',
        })
        for (const configFile of ['../cockpit.toml', '/cockpit.toml']) {
            expect(expandRestrictions({ ...baseInput, configFile })).toMatchObject({ kind: 'refusal', code: 'RESTRICTION_INPUT_INVALID' })
        }
    })

    it('preserves shell and replacement metacharacters in literal configuration paths', async () => {
        const shipped = await shippedInputs()
        for (const configFile of ["cock'pit.toml", 'cockpit$(false);.toml', 'cockpit$&.toml', 'cockpit$`.toml', "cockpit$'.toml"]) {
            const expanded = expandRestrictions({ ...pureInput(shipped), configFile })
            expect(expanded.kind, JSON.stringify(expanded)).toBe('complete')
            if (expanded.kind !== 'complete') return
            const assignment = expanded.sharedGuard.bytes.split('\n').find(line => line.startsWith('config='))
            expect(assignment).toBeDefined()
            const captured = spawnSync('/bin/bash', ['-c', `${assignment}\nprintf '%s' "$config"`], {
                encoding: 'utf8', env: { PATH: '/usr/bin:/bin' },
            })
            expect(captured.status, captured.stderr).toBe(0)
            expect(captured.stdout).toBe(configFile)
        }
    })

    it('refuses unsupported policy, malformed payloads, foreign adapters and policy-bearing adapters', async () => {
        const value = await input()
        expect(expandRestrictions({ ...value, policy: { ...value.policy, ask_is_deny_on: ['codex'] } })).toMatchObject({
            kind: 'refusal', code: 'RESTRICTION_INPUT_INVALID',
        })
        expect(expandRestrictions({ ...value, instances: [{ kind: 'template', name: 'template', path: 'env/service.env.example' }] })).toMatchObject({
            kind: 'refusal', code: 'RESTRICTION_INPUT_INVALID',
        })
        expect(expandRestrictions({ ...value, instances: [{ kind: 'instance', name: 'outside', path: '../outside.env' }] })).toMatchObject({
            kind: 'refusal', code: 'RESTRICTION_INPUT_INVALID',
        })
        for (const candidate of [
            { ...value, canonicalProjectRoot: '/workspace/product/' },
            { ...value, allowedProjectRoots: ['/workspace/product', '/workspace/product'] },
            { ...value, allowedProjectRoots: ['/workspace/product', '../api'] },
            { ...value, allowedProjectRoots: ['/workspace/product', '/workspace/api/'] },
            { ...value, allowedProjectRoots: ['/workspace/api'] },
            {
                ...value,
                allowedProjectRoots: ['/workspace/product', '/workspace/api'],
                instances: [{ kind: 'instance', name: 'outside', root: '/workspace/other', path: 'private.env' }],
            },
        ]) {
            expect(expandRestrictions(candidate)).toMatchObject({ kind: 'refusal', code: 'RESTRICTION_INPUT_INVALID' })
        }
        expect(expandRestrictions({ ...value, adapters: [{ ...value.adapters[0] as object, policy: { decision: 'allow' } }, ...value.adapters.slice(1)] })).toMatchObject({
            kind: 'refusal', code: 'RESTRICTION_ADAPTER_INVALID',
        })
        expect(expandRestrictions({ ...value, adapters: [{ ...value.adapters[0] as object, credential: 'credential-canary' }, ...value.adapters.slice(1)] })).toMatchObject({
            kind: 'refusal', code: 'RESTRICTION_ADAPTER_INVALID',
        })
        expect(expandRestrictions({ ...value, adapters: [...value.adapters.slice(0, 2), {
            ...value.adapters[2] as object, payload: { kind: 'claude-pre-tool-use' },
        }] })).toMatchObject({ kind: 'refusal', code: 'RESTRICTION_ADAPTER_INVALID' })
        expect(expandRestrictions({ ...value, adapters: value.adapters.slice(0, 2) })).toMatchObject({
            kind: 'refusal', code: 'RESTRICTION_EVENT_UNADAPTED',
        })

        const result = complete(expandRestrictions(value))
        expect(runGuard(result, { hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: {} }))
            .toMatchObject(refusal('Malformed file payload'))
        expect(runGuard(result, {
            hook_event_name: 'tool.execute.before', input: { tool: 'bash' }, args: { command: 'git reset --hard' },
        })).toMatchObject(refusal('Guard request is malformed'))
    })

    it('emits no apparent control when a measured source supplies no mechanism version', async () => {
        const value = await input()
        const adapters = [...value.adapters]
        adapters[0] = {
            format: 'cockpit-restriction-adapter/v1', target: 'claudecode', mechanism: 'unavailable',
            measuredOn: '2026-08-25', measuredVersion: null,
            provenance: 'paired source measurement found no applicable hook mechanism',
            reason: 'source measurement did not identify a harness version',
        }
        const result = complete(expandRestrictions({ ...value, adapters }))

        expect(target(result, 'claudecode')).toMatchObject({
            capability: 'unavailable', evidenceStatus: 'not_applicable', measuredVersion: null, files: [],
            readonly: { capability: 'unavailable', evidenceStatus: 'not_applicable', fragment: null },
        })
    })

    it('reports one stale harness while the other outputs remain current', async () => {
        const expected = complete(expandRestrictions(await input()))
        const actual = structuredClone(expected) as unknown as {
            targets: Array<{ files: Array<{ bytes: string, sha256: string }> }>
        }
        actual.targets[1]!.files[0]!.bytes += '\n'
        actual.targets[1]!.files[0]!.sha256 = createHash('sha256').update(actual.targets[1]!.files[0]!.bytes).digest('hex')

        expect(compareRestrictionOutputs(expected, actual)).toEqual({
            kind: 'complete', currentTargets: ['claudecode', 'opencode'], staleTargets: ['codexcli'], sharedGuardCurrent: true,
        })
    })

    it('frames scalar and escaping commands through emitted hook registrations and OpenCode serialization', async () => {
        const directory = await isolatedProjectRoot('cockpit-hook-framing-')
        const guardPath = '.cockpit/guards/bash-guard.sh'
        const capturePath = join(directory, 'captured-input.json')
        const expansion = expandRestrictions({
            canonicalProjectRoot: directory, guardPath, configFile: 'cockpit.toml',
            ...await shippedInputs(), instances: [],
            policy: { hosted_db_hosts: ['db.example.test'], protected_branches: ['main'],
                readonly: { kind: 'agent', name: 'evaluator' } },
        })
        expect(expansion.kind).toBe('complete')
        if (expansion.kind !== 'complete') throw new Error(JSON.stringify(expansion))
        await mkdir(join(directory, '.cockpit/guards'), { recursive: true })
        // The subprocess boundary captures the actual registration's stdin, without executing the candidate command.
        await writeFile(join(directory, guardPath), 'cat > "$COCKPIT_TEST_CAPTURE"\nprintf \'{}\'\n', { mode: 0o600 })
        // Recorded as sync records it, so the hook runs this stand-in guard.
        recordTestGuard(directory)
        const framedBytes: Record<string, number> = {}
        for (const [name, word] of [['astral', '😀'.repeat(128)], ['escaping', "'".repeat(128)]] as const) {
            const argv = Array(32).fill(word)
            expect(Buffer.byteLength(word)).toBeLessThanOrEqual(512)
            expect(argv.reduce((bytes, value) => bytes + Buffer.byteLength(value), 0)).toBeLessThanOrEqual(16_384)
            const command = argv.map(value => `'${value.replaceAll("'", "'\\''")}'`).join(' ')
            for (const row of expansion.targets) {
                const registration = row.files[0]!
                let nativeInput: Buffer | undefined
                let execution
                if (row.target === 'opencode') {
                    const pluginPath = join(directory, registration.path)
                    await mkdir(dirname(pluginPath), { recursive: true })
                    await writeFile(pluginPath, registration.bytes)
                    const pluginUrl = pathToFileURL(pluginPath).href
                    const runner = `const { CockpitRestrictions } = await import(${JSON.stringify(pluginUrl)}); const hooks = await CockpitRestrictions(); await hooks['tool.execute.before']({ tool: 'bash', sessionID: 'synthetic-session', callID: 'synthetic-call' }, { args: JSON.parse(process.argv[1]) });`
                    execution = spawnSync(process.execPath, ['--input-type=module', '--eval', runner, JSON.stringify({ command })], {
                        cwd: directory, env: { ...process.env, COCKPIT_TEST_CAPTURE: capturePath }, encoding: 'utf8',
                    })
                } else {
                    nativeInput = Buffer.from(JSON.stringify({
                        session_id: `synthetic-${row.target}`, transcript_path: `/workspace/project/${row.target}.jsonl`,
                        cwd: '/workspace/project', permission_mode: 'default', hook_event_name: 'PreToolUse',
                        tool_name: 'Bash', tool_use_id: 'synthetic-call', tool_input: { command },
                    }, null, row.target === 'claudecode' ? 2 : undefined) + '\n')
                    const registrationCommand = JSON.parse(registration.bytes).hooks.PreToolUse[0].hooks[0].command
                    const { CLAUDE_PROJECT_DIR: _ambientProjectRoot, ...environment } = process.env
                    execution = spawnSync('/bin/sh', ['-c', registrationCommand], {
                        cwd: directory, input: nativeInput,
                        env: { ...environment, COCKPIT_TEST_CAPTURE: capturePath,
                            ...(row.target === 'claudecode' ? { CLAUDE_PROJECT_DIR: directory } : {}) },
                        encoding: 'utf8',
                    })
                }
                expect(execution.error).toBeUndefined()
                expect(execution.status, execution.stderr).toBe(0)
                const captured = await readFile(capturePath)
                if (nativeInput) expect(captured.equals(nativeInput), `${row.target} exact stdin bytes`).toBe(true)
                framedBytes[`${name}-${row.target}`] = captured.byteLength
                expect(captured.byteLength).toBeLessThan(GUARD_INPUT_LIMITS.inputBytes)
                const envelope = JSON.parse(captured.toString('utf8'))
                expect(envelope).toMatchObject({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } })
                if (row.target === 'opencode') expect(Object.keys(envelope).sort()).toEqual(['hook_event_name', 'tool_input', 'tool_name'])
                // The parser consumes closed fields; native metadata is framing evidence, and the plugin relies on process cwd.
                const stdin = JSON.stringify({ hook_event_name: envelope.hook_event_name, tool_name: envelope.tool_name,
                    tool_input: envelope.tool_input, cwd: envelope.cwd ?? '/workspace/project' })
                const parsed = parseGuardInput(stdin)
                expect(parsed.status).toBe('parsed')
                if (parsed.status !== 'parsed') throw new Error(JSON.stringify(parsed))
                expect(parsed.invocations[0]?.executable).toBe(argv[0])
                expect(parsed.invocations[0]?.argv).toEqual(argv.slice(1))
            }
        }
        expect(Object.keys(framedBytes)).toHaveLength(6)
        expect(framedBytes['astral-claudecode']).toBeGreaterThan(framedBytes['astral-codexcli']!)
        expect(framedBytes['astral-codexcli']).toBeGreaterThan(framedBytes['astral-opencode']!)
    })
})
