import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dirname } from 'node:path'
import { describe, expect, it } from 'vitest'
import { inspectAgentSettingsHazards, inspectClaudeLocalGuard, writeClaudeLocalGuard } from './served-checkout-grants.js'
import { writeGuardRecord } from '../guards/guard-record.js'
import { encodeGuardLocalIdentity } from '../guards/local-identity.js'

describe('Claude Code local guard registration', () => {
    it('repeats the committed guard hook in the local settings beside a person\'s own, and doctor flags it missing', async () => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), 'claude-local-guard-')))
        try {
            const settingsDirectory = join(root, '.claude')
            mkdirSync(settingsDirectory)
            const committed = (command: string) => ({ matcher: 'Bash|Edit|Write', hooks: [{ type: 'command', command, timeout: 30 }] })
            const guard = '/bin/bash "$HOME/.cockpit/guards/check.sh" "${CLAUDE_PROJECT_DIR:-$(pwd -P)}" --harness claudecode'
            const write = (file: string, value: unknown) => writeFileSync(join(settingsDirectory, file), typeof value === 'string' ? value : `${JSON.stringify(value)}\n`)
            const local = () => JSON.parse(readFileSync(join(settingsDirectory, 'settings.local.json'), 'utf8'))
            write('settings.json', { hooks: { PreToolUse: [committed(guard)], SessionStart: [{ hooks: [{ type: 'command', command: 'check' }] }] } })
            // A person's own settings and hooks stay, and an earlier guard registration, in the shape an older release
            // wrote, is replaced, not repeated.
            const own = { matcher: 'Bash', hooks: [{ type: 'command', command: 'person-hook.sh' }] }
            write('settings.local.json', { permissions: { additionalDirectories: ['/workspace/served'] },
                hooks: { PreToolUse: [own, committed('d=x; H="$r/.cockpit/guards/bash-guard.sh"; /bin/bash "$H" --harness claudecode')], PostToolUse: [own] } })
            expect(inspectClaudeLocalGuard(root)).toEqual([expect.objectContaining({ severity: 'warning', code: 'CLAUDE_LOCAL_HOOK_MISSING' })])
            expect(await writeClaudeLocalGuard(root)).toEqual({ kind: 'complete' })
            expect(local()).toEqual({ permissions: { additionalDirectories: ['/workspace/served'] },
                hooks: { PreToolUse: [own, committed(guard)], PostToolUse: [own] } })
            expect(inspectClaudeLocalGuard(root)).toEqual([])
            // Once nothing commits a guard registration, cockpit's own is taken back and the person's stays.
            write('settings.json', { hooks: {} })
            expect(await writeClaudeLocalGuard(root)).toEqual({ kind: 'complete' })
            expect(local()).toEqual({ permissions: { additionalDirectories: ['/workspace/served'] }, hooks: { PreToolUse: [own], PostToolUse: [own] } })
            // A file Claude Code would drop as unreadable is never rewritten.
            write('settings.json', { hooks: { PreToolUse: [committed(guard)] } })
            write('settings.local.json', '{ "hooks": ')
            expect(await writeClaudeLocalGuard(root)).toMatchObject({ kind: 'refusal', message: expect.stringContaining('settings.local.json') })
            expect(readFileSync(join(settingsDirectory, 'settings.local.json'), 'utf8')).toBe('{ "hooks": ')
            expect(inspectClaudeLocalGuard(root)).toEqual([expect.objectContaining({ code: 'CLAUDE_LOCAL_HOOK_MISSING' })])
        } finally { rmSync(root, { recursive: true, force: true }) }
    })

    it('carries the committed Read and Edit deny rules into the local settings a subdirectory session loads, at the root and the repository top', async () => {
        const top = realpathSync(mkdtempSync(join(tmpdir(), 'claude-local-deny-')))
        const root = join(top, 'ops/cockpit')
        try {
            mkdirSync(join(root, '.claude'), { recursive: true })
            mkdirSync(join(top, '.git'))
            const guard = { matcher: 'Bash', hooks: [{ type: 'command', command: 'H="$r/.cockpit/guards/bash-guard.sh"; /bin/bash "$H" --harness claudecode' }] }
            const committed = ['Read(/var/secret)', 'Read(/var/secret/**)', 'Edit(/.cockpit/guards/bash-guard.sh)', 'Read(//**/.env)', 'Bash(rm -rf:*)']
            writeFileSync(join(root, '.claude/settings.json'), `${JSON.stringify({ permissions: { deny: committed }, hooks: { PreToolUse: [guard] } })}\n`)
            // A person's own rule stays first.
            writeFileSync(join(root, '.claude/settings.local.json'), `${JSON.stringify({ permissions: { deny: ['Read(/notes/private.md)'] } })}\n`)
            const local = (directory: string) => JSON.parse(readFileSync(join(directory, '.claude/settings.local.json'), 'utf8'))
            expect(inspectClaudeLocalGuard(root)).toEqual([expect.objectContaining({ code: 'CLAUDE_LOCAL_HOOK_MISSING' }), expect.objectContaining({ code: 'CLAUDE_LOCAL_HOOK_MISSING' })])
            expect(await writeClaudeLocalGuard(root)).toEqual({ kind: 'complete' })
            // Claude Code 2.1.325 read a `/path` rule in a local file from the session's own directory, so a session started in a
            // subdirectory was not denied the root's files (measured 2026-11-14); an absolute `//path` rule binds every session.
            const absolute = `/${root}`
            expect(local(root).permissions.deny).toEqual(['Read(/notes/private.md)', `Read(${absolute}/var/secret)`, `Read(${absolute}/var/secret/**)`, `Edit(${absolute}/.cockpit/guards/bash-guard.sh)`, 'Read(//**/.env)'])
            // The repository top's file binds every session in the repository, so it names only the cockpit's files.
            expect(local(top).permissions.deny).toEqual([`Read(${absolute}/var/secret)`, `Read(${absolute}/var/secret/**)`, `Edit(${absolute}/.cockpit/guards/bash-guard.sh)`, `Read(${absolute}/**/.env)`])
            expect(inspectClaudeLocalGuard(root)).toEqual([])
            // A rule taken out of the local file is missing again.
            writeFileSync(join(root, '.claude/settings.local.json'), `${JSON.stringify({ ...local(root), permissions: { deny: [`Read(${absolute}/var/secret)`] } })}\n`)
            expect(inspectClaudeLocalGuard(root)).toEqual([expect.objectContaining({ code: 'CLAUDE_LOCAL_HOOK_MISSING', message: expect.stringContaining('deny rules') })])
        } finally { rmSync(top, { recursive: true, force: true }) }
    })

    it('runs the repository top\'s guard registration for a session inside the cockpit however its path is spelled, and only there', async () => {
        const base = realpathSync(mkdtempSync(join(tmpdir(), 'claude-top-gate-')))
        const top = join(base, 'repo')
        const root = join(top, 'ops/cockpit')
        try {
            mkdirSync(join(root, '.claude'), { recursive: true })
            mkdirSync(join(root, 'app'))
            mkdirSync(join(top, 'other'))
            mkdirSync(join(top, '.git'))
            const guard = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo "guard ran: /.cockpit/guards/ --harness claudecode"' }] }
            writeFileSync(join(root, '.claude/settings.json'), `${JSON.stringify({ hooks: { PreToolUse: [guard] } })}\n`)
            expect(await writeClaudeLocalGuard(root)).toEqual({ kind: 'complete' })
            const command = JSON.parse(readFileSync(join(top, '.claude/settings.local.json'), 'utf8')).hooks.PreToolUse[0].hooks[0].command
            // A link outside the repository is another spelling of the cockpit, and the session inside it is still inside the cockpit.
            symlinkSync(root, join(base, 'link'))
            for (const shell of ['/bin/sh', '/bin/dash']) {
                const run = (cwd: string, project?: string) => {
                    const { CLAUDE_PROJECT_DIR: _unset, ...env } = process.env
                    return spawnSync(shell, ['-c', command], { cwd, encoding: 'utf8', env: project === undefined ? env : { ...env, CLAUDE_PROJECT_DIR: project } }).stdout
                }
                for (const project of [join(root, 'app'), join(base, 'link/app')]) expect(run(top, project), `${shell} ${project}`).toContain('guard ran')
                expect(run(join(base, 'link/app')), shell).toContain('guard ran')
                // Elsewhere in the repository, and at the cockpit root, whose own settings register the guard, it does nothing.
                for (const project of [join(top, 'other'), root, join(base, 'link')]) expect(run(top, project), `${shell} ${project}`).toBe('')
            }
        } finally { rmSync(base, { recursive: true, force: true }) }
    })

    it('keeps the repository top\'s local settings, which name the cockpit\'s absolute path, out of Git there', async () => {
        const top = realpathSync(mkdtempSync(join(tmpdir(), 'claude-top-exclude-')))
        const root = join(top, 'ops/cockpit')
        try {
            mkdirSync(join(root, '.claude'), { recursive: true })
            expect(spawnSync('git', ['init', '--quiet', top]).status).toBe(0)
            const guard = { matcher: 'Bash', hooks: [{ type: 'command', command: 'H="$r/.cockpit/guards/bash-guard.sh"; /bin/bash "$H" --harness claudecode' }] }
            writeFileSync(join(root, '.claude/settings.json'), `${JSON.stringify({ hooks: { PreToolUse: [guard] } })}\n`)
            const exclude = join(top, '.git/info/exclude')
            // A person's own lines stay, an unterminated last one included.
            writeFileSync(exclude, '# kept\n*.tmp')
            const ignored = () => spawnSync('git', ['-C', top, 'check-ignore', '-q', '.claude/settings.local.json']).status
            expect(ignored()).toBe(1)
            expect(await writeClaudeLocalGuard(root)).toEqual({ kind: 'complete' })
            expect(ignored()).toBe(0)
            expect(readFileSync(exclude, 'utf8')).toBe('# kept\n*.tmp\n/.claude/settings.local.json\n')
            // Another sync adds nothing.
            expect(await writeClaudeLocalGuard(root)).toEqual({ kind: 'complete' })
            expect(readFileSync(exclude, 'utf8')).toBe('# kept\n*.tmp\n/.claude/settings.local.json\n')
        } finally { rmSync(top, { recursive: true, force: true }) }
    })

    it('flags an agent tool\'s settings below the cockpit root and any settings that switch hooks off', async () => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), 'agent-settings-hazards-')))
        try {
            for (const directory of ['.claude', 'app/.claude', 'app/web/.codex', 'node_modules/pkg/.claude', 'docs', 'cockpit/adopted/.claude', 'cockpit/adopted/.codex']) mkdirSync(join(root, directory), { recursive: true })
            const write = (path: string, value: unknown) => writeFileSync(join(root, path), `${JSON.stringify(value)}\n`)
            write('.claude/settings.json', { hooks: {} })
            write('docs/settings.json', {})
            // The team's own settings, moved aside for sync to merge into the root's, are not settings below the root.
            write('cockpit/adopted/.claude/settings.json', { hooks: {} })
            writeFileSync(join(root, 'cockpit/adopted/.codex/config.toml'), '')
            expect(inspectAgentSettingsHazards(root)).toEqual([])
            write('app/.claude/settings.json', { hooks: {} })
            writeFileSync(join(root, 'app/web/.codex/config.toml'), '')
            // Installed packages are not where a session starts.
            write('node_modules/pkg/.claude/settings.json', {})
            const nested = inspectAgentSettingsHazards(root)
            expect(nested).toEqual([expect.objectContaining({ severity: 'warning', code: 'AGENT_SETTINGS_NESTED', message: expect.stringContaining('app/.claude/settings.json') })])
            expect(nested[0]!.message).toContain('app/web/.codex/config.toml')
            expect(nested[0]!.message).not.toContain('node_modules')
            // disableAllHooks anywhere Claude Code reads it switches the guard off, the local settings included.
            write('.claude/settings.local.json', { disableAllHooks: true })
            expect(inspectAgentSettingsHazards(root)).toContainEqual(expect.objectContaining({ code: 'AGENT_HOOKS_DISABLED', message: expect.stringContaining('.claude/settings.local.json') }))
            write('.claude/settings.json', { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'H="$r/.cockpit/guards/bash-guard.sh"; /bin/bash "$H" --harness claudecode' }] }] } })
            write('.claude/settings.local.json', { disableAllHooks: true, hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'H="$r/.cockpit/guards/bash-guard.sh"; /bin/bash "$H" --harness claudecode' }] }] } })
            expect(inspectClaudeLocalGuard(root)).toEqual([expect.objectContaining({ code: 'CLAUDE_LOCAL_HOOK_MISSING', message: expect.stringContaining('disableAllHooks') })])
        } finally { rmSync(root, { recursive: true, force: true }) }
    })

    it('flags a Git repository below the cockpit root that is neither its worktree nor a declared sibling', async () => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), 'nested-repositories-')))
        try {
            const git = (...args: string[]) => expect(spawnSync('git', ['-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', ...args], { cwd: root }).status).toBe(0)
            git('init', '--quiet')
            git('commit', '--quiet', '--allow-empty', '-m', 'init')
            git('worktree', 'add', '--quiet', 'worktrees/wt')
            mkdirSync(join(root, 'app'))
            git('init', '--quiet', 'app')
            expect(inspectAgentSettingsHazards(root, [join(root, 'app')])).toEqual([])
            mkdirSync(join(root, 'pkg/.git'), { recursive: true })
            writeFileSync(join(root, 'stray'), '')
            mkdirSync(join(root, 'docs'))
            writeFileSync(join(root, 'docs/.git'), 'gitdir: /workspace/nowhere\n')
            const found = inspectAgentSettingsHazards(root, [join(root, 'app')])
            expect(found).toEqual([expect.objectContaining({ severity: 'warning', code: 'AGENT_NESTED_REPOSITORY' })])
            expect(found[0]!.message).toContain('pkg/.git')
            expect(found[0]!.message).toContain('docs/.git')
            expect(found[0]!.message).not.toContain('worktrees/wt')
        } finally { rmSync(root, { recursive: true, force: true }) }
    })

    it('flags a guard script that no longer matches the digest sync recorded, at the root and in a worktree kept below it', async () => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), 'guard-records-')))
        const home = realpathSync(mkdtempSync(join(tmpdir(), 'guard-records-home-')))
        try {
            const git = (...args: string[]) => expect(spawnSync('git', ['-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', ...args], { cwd: root }).status).toBe(0)
            const guard = (checkout: string) => {
                mkdirSync(join(checkout, '.cockpit/guards'), { recursive: true })
                mkdirSync(join(checkout, '.cockpit/local'), { recursive: true })
                writeFileSync(join(checkout, '.cockpit/guards/bash-guard.sh'), 'guard\n')
                writeFileSync(join(checkout, '.cockpit/local/guard-identity'), 'identity\n')
            }
            git('init', '--quiet')
            git('commit', '--quiet', '--allow-empty', '-m', 'init')
            git('worktree', 'add', '--quiet', 'worktrees/wt')
            guard(root)
            const codes = () => inspectAgentSettingsHazards(root, [], home).map(finding => `${finding.code} ${finding.target}`)
            expect(codes()).toEqual(['GUARD_RECORD_MISMATCH .cockpit/guards/bash-guard.sh', 'GUARD_WORKTREE_UNGUARDED worktrees/wt'])
            await writeGuardRecord(root, home)
            guard(join(root, 'worktrees/wt'))
            expect(codes()).toEqual(['GUARD_WORKTREE_UNGUARDED worktrees/wt'])
            await writeGuardRecord(join(root, 'worktrees/wt'), home)
            expect(codes()).toEqual([])
            writeFileSync(join(root, '.cockpit/guards/bash-guard.sh'), 'exit 0\n')
            expect(codes()).toEqual(['GUARD_RECORD_MISMATCH .cockpit/guards/bash-guard.sh'])
        } finally {
            rmSync(root, { recursive: true, force: true })
            rmSync(home, { recursive: true, force: true })
        }
    })

    // pnpm keeps each version at its own path, so an upgrade left the bound version in place and the
    // guard went on running it until a person ran sync, with nothing saying one was needed.
    it('flags a guard still bound to a cockpit the package manager has since replaced, naming both versions', async () => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), 'guard-handler-')))
        const home = realpathSync(mkdtempSync(join(tmpdir(), 'guard-handler-home-')))
        try {
            const release = (version: string) => {
                const directory = join(root, `node_modules/.pnpm/@b00dea+cockpit@${version}/node_modules/@b00dea/cockpit`)
                mkdirSync(join(directory, 'dist'), { recursive: true })
                writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: '@b00dea/cockpit', version }))
                writeFileSync(join(directory, 'dist/cli.js'), '')
                return directory
            }
            const [bound, upgraded] = [release('1.0.0'), release('1.0.1')]
            const link = join(root, 'node_modules/@b00dea/cockpit')
            mkdirSync(dirname(link))
            symlinkSync(bound, link)
            mkdirSync(join(root, '.cockpit/guards'), { recursive: true })
            mkdirSync(join(root, '.cockpit/local'))
            writeFileSync(join(root, '.cockpit/guards/bash-guard.sh'), 'guard\n')
            const digest = '0'.repeat(64)
            writeFileSync(join(root, '.cockpit/local/guard-identity'), encodeGuardLocalIdentity({ root, rootInode: '1', configPath: join(root, 'cockpit.toml'),
                configSha256: digest, configInode: '2', overlaysSha256: digest, node: '/usr/bin/node', nodeSha256: digest, nodeFingerprint: 'synthetic', nodeStat: '1 1 1 1 1',
                module: join(bound, 'dist/cli.js'), moduleSha256: digest }))
            await writeGuardRecord(root, home)
            expect(inspectAgentSettingsHazards(root, [], home)).toEqual([])
            rmSync(link)
            symlinkSync(upgraded, link)
            expect(inspectAgentSettingsHazards(root, [], home)).toEqual([expect.objectContaining({ severity: 'error', code: 'GUARD_HANDLER_SUPERSEDED',
                target: '.cockpit/local/guard-identity', fix: expect.stringContaining('sync --config'),
                message: expect.stringContaining(`sync bound the guard to @b00dea/cockpit 1.0.0 at ${bound}, and @b00dea/cockpit 1.0.1 at ${upgraded} is installed now`) })])
            // A worktree bound to its main checkout's cockpit, outside it, that then installs the same handler bytes has not
            // moved on; other bytes there have.
            const main = join(home, 'main/node_modules/@b00dea/cockpit/dist')
            mkdirSync(main, { recursive: true })
            writeFileSync(join(main, 'cli.js'), '')
            writeFileSync(join(main, '../package.json'), JSON.stringify({ name: '@b00dea/cockpit', version: '1.0.1' }))
            writeFileSync(join(root, '.cockpit/local/guard-identity'), encodeGuardLocalIdentity({ root, rootInode: '1', configPath: join(root, 'cockpit.toml'),
                configSha256: digest, configInode: '2', overlaysSha256: digest, node: '/usr/bin/node', nodeSha256: digest, nodeFingerprint: 'synthetic', nodeStat: '1 1 1 1 1',
                module: join(main, 'cli.js'), moduleSha256: digest }))
            await writeGuardRecord(root, home)
            expect(inspectAgentSettingsHazards(root, [], home)).toEqual([])
            // Another release whose entry module happens to hold the same bytes has moved on too.
            writeFileSync(join(main, '../package.json'), JSON.stringify({ name: '@b00dea/cockpit', version: '1.0.0' }))
            expect(inspectAgentSettingsHazards(root, [], home)).toEqual([expect.objectContaining({ code: 'GUARD_HANDLER_SUPERSEDED' })])
            writeFileSync(join(main, '../package.json'), JSON.stringify({ name: '@b00dea/cockpit', version: '1.0.1' }))
            writeFileSync(join(upgraded, 'dist/cli.js'), '// another release\n')
            expect(inspectAgentSettingsHazards(root, [], home)).toEqual([expect.objectContaining({ code: 'GUARD_HANDLER_SUPERSEDED' })])
        } finally {
            rmSync(root, { recursive: true, force: true })
            rmSync(home, { recursive: true, force: true })
        }
    })
})
