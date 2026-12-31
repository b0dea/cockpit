import { execFileSync } from 'node:child_process'
import { existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { GUARD_EXECUTABLE_SEARCH_PATH, resolveExecutable, resolveGitExecutable } from '../environment/executable.js'
import { executeProbe } from '../environment-exec/execute.js'
import { GUARD_SECRET_FILE_LIMIT } from './evaluator.js'
import { guardArchiveEntries, guardBranchFacts, guardBranchHeld, guardRemoteBranch, guardInstalledDirectories, guardPackageManifest, guardPatchTargets, guardPrintedSensitivePaths, guardRemoteCredentials, guardSearchDirectories, guardSearchPathRelativeEntry,
    guardSecretFiles, guardSensitivePathsBelow, guardUnignoredSensitivePaths, guardWorktreeChanges } from './protected-locations.js'
import { gitPrintedFiles } from './read-only.js'
import { guardCarriedPathsBelow } from './protected-locations.js'
import { guardStagedPaths } from './protected-locations.js'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function scratch(): string {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-protected-locations-')))
    roots.push(root)
    return root
}
function writePackage(directory: string, name: string, dependencies: Record<string, string> = {}) {
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ name, dependencies }))
}

describe('guard protected locations', () => {
    it('finds the running package, its consumer spelling and every package it loads as Node resolves them', () => {
        const root = scratch()
        const store = join(root, 'store/tool')
        writePackage(store, '@synthetic/tool', { 'dep-a': '1.0.0' })
        mkdirSync(join(root, 'consumer/node_modules/@synthetic'), { recursive: true })
        symlinkSync(store, join(root, 'consumer/node_modules/@synthetic/tool'))
        // The consumer's own copies are decoys: Node resolves the package's imports from its real path.
        writePackage(join(root, 'consumer/node_modules/dep-a'), 'dep-a', { 'dep-b': '1.0.0' })
        writePackage(join(root, 'consumer/node_modules/dep-a/node_modules/dep-b'), 'dep-b')
        writePackage(join(root, 'consumer/node_modules/dep-b'), 'dep-b')
        writePackage(join(root, 'store/node_modules/dep-a'), 'dep-a', { 'dep-b': '1.0.0' })
        writePackage(join(root, 'store/node_modules/dep-a/node_modules/dep-b'), 'dep-b')
        expect(guardInstalledDirectories(store, join(root, 'consumer'))).toEqual([
            join(root, 'consumer/node_modules/@synthetic/tool'), store,
            join(root, 'store/node_modules/dep-a'), join(root, 'store/node_modules/dep-a/node_modules/dep-b'),
        ].sort())
        writePackage(store, '@synthetic/tool', { missing: '1.0.0' })
        expect(() => guardInstalledDirectories(store, join(root, 'consumer'))).toThrow(`guard dependency missing is not installed above ${store}`)
    })

    it('keeps absolute search path directories inside the allowed roots under both spellings, and names the first relative entry', () => {
        const root = scratch()
        mkdirSync(join(root, 'real-bin'))
        symlinkSync(join(root, 'real-bin'), join(root, 'bin'))
        const searchPath = `/usr/bin:${root}/bin/:relative/bin::${root}/missing/bin:${root}-other/bin`
        expect(guardSearchDirectories(searchPath, [root])).toEqual([join(root, 'bin'), join(root, 'missing/bin'), join(root, 'real-bin')])
        expect(guardSearchPathRelativeEntry(searchPath)).toBe('relative/bin')
        expect(guardSearchPathRelativeEntry('/usr/bin::/bin')).toBe('')
        expect(guardSearchPathRelativeEntry('./node_modules/.bin:/usr/bin')).toBe('./node_modules/.bin')
        expect(guardSearchPathRelativeEntry('/usr/bin:/bin')).toBeNull()
    })

    it('finds every agent configuration, guard directory and repository a copy of a tree would carry, without entering them', () => {
        const root = scratch()
        mkdirSync(join(root, 'tree/src'), { recursive: true })
        writeFileSync(join(root, 'tree/src/a.ts'), 'export {}\n')
        expect(guardCarriedPathsBelow(join(root, 'tree'))).toEqual([])
        for (const directory of ['pkg/.Claude', 'pkg/.codex', 'vendor/lib/.git/hooks', 'stage/.cockpit/guards', 'tool/.opencode']) mkdirSync(join(root, 'tree', directory), { recursive: true })
        writeFileSync(join(root, 'tree/pkg/.Claude/settings.json'), '{}\n')
        for (const file of ['pkg/.mcp.json', 'app/opencode.json', 'src/.gitignore']) { mkdirSync(join(root, 'tree', file, '..'), { recursive: true }); writeFileSync(join(root, 'tree', file), '{}\n') }
        expect(guardCarriedPathsBelow(join(root, 'tree'))).toEqual(['app/opencode.json', 'pkg/.Claude', 'pkg/.codex', 'pkg/.mcp.json', 'stage/.cockpit', 'tool/.opencode', 'vendor/lib/.git']
            .map(path => join(root, 'tree', path)))
        expect(guardCarriedPathsBelow(join(root, 'tree/src'))).toEqual([])
        expect(guardCarriedPathsBelow(join(root, 'tree'), 3)).toBeNull()
    })

    // The names are the guard's own list of what runs from a checkout, so a copy carrying direnv's file, Git hook
    // managers' directories or another agent tool's configuration is found too.
    it('finds every name the guard holds runs from a checkout below a copied tree', () => {
        const root = scratch()
        for (const directory of ['a/.cursor', 'b/.gemini', 'c/.husky', 'd/.githooks', 'e/.grok']) mkdirSync(join(root, 'tree', directory), { recursive: true })
        writeFileSync(join(root, 'tree/a/.envrc'), 'export SYNTHETIC=1\n')
        expect(guardCarriedPathsBelow(join(root, 'tree'))).toEqual(['a/.cursor', 'a/.envrc', 'b/.gemini', 'c/.husky', 'd/.githooks', 'e/.grok'].map(path => join(root, 'tree', path)))
    })

    it('finds every environment file and secrets directory a recursive search would reach, without following links, up to its bound', () => {
        const root = scratch()
        mkdirSync(join(root, 'tree/src'), { recursive: true })
        writeFileSync(join(root, 'tree/src/a.ts'), 'export {}\n')
        expect(guardSensitivePathsBelow(join(root, 'tree'))).toEqual([])
        expect(guardSensitivePathsBelow(join(root, 'tree'), undefined, true)).toEqual([])
        mkdirSync(join(root, 'tree/pkg/.Secrets'), { recursive: true })
        writeFileSync(join(root, 'tree/src/.ENV.local'), 'SYNTHETIC=1\n')
        writeFileSync(join(root, 'tree/.envrc'), 'export SYNTHETIC=1\n')
        mkdirSync(join(root, 'outside'))
        writeFileSync(join(root, 'outside/.env'), 'SYNTHETIC=1\n')
        symlinkSync(join(root, 'outside'), join(root, 'tree/linked'))
        expect(guardSensitivePathsBelow(join(root, 'tree'))).toEqual([join(root, 'tree/.envrc'), join(root, 'tree/pkg/.Secrets'), join(root, 'tree/src/.ENV.local')])
        expect(guardSensitivePathsBelow(join(root, 'tree/src/.ENV.local'))).toEqual([join(root, 'tree/src/.ENV.local')])
        expect(guardSensitivePathsBelow(join(root, 'absent'))).toEqual([])
        expect(guardSensitivePathsBelow(join(root, 'tree'), 6)).toBeNull()
        // A tool that follows links, as diff does, reads what the walk never sees behind one.
        expect(guardSensitivePathsBelow(join(root, 'tree'), undefined, true)).toBeNull()
    })

    it('lists what a staging glob or directory stages: changed, deleted and untracked paths, never ones a .gitignore hides', async () => {
        const resolution = await resolveGitExecutable({ PATH: GUARD_EXECUTABLE_SEARCH_PATH })
        if (resolution.state !== 'available') throw new Error(resolution.reason)
        const git = resolution.value
        const root = scratch()
        const write = (path: string, content = 'x\n') => { mkdirSync(join(root, path, '..'), { recursive: true }); writeFileSync(join(root, path), content) }
        execFileSync('git', ['init', '-q', root])
        write('.gitignore', '.secrets/\n')
        for (const path of ['src/app/s/[domain]/page.tsx', 'src/app/s/d/page.tsx', 'src/app/s/x/page.tsx', 'src/keep.ts', 'src/gone.ts']) write(path)
        execFileSync('git', ['-C', root, 'add', '.'])
        execFileSync('git', ['-C', root, '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', 'commit', '-q', '-m', 'Synthetic'])
        for (const path of ['src/app/s/[domain]/page.tsx', 'src/app/s/d/page.tsx', 'src/app/s/x/page.tsx', 'src/app/s/o/page.tsx', 'src/New.ts', 'src/.secrets/key']) write(path, 'changed\n')
        rmSync(join(root, 'src/gone.ts'))
        const staged = (cwd: string, pathspec: string, literal = false) => guardStagedPaths(join(root, cwd), pathspec, literal, git, executeProbe)
        // A bracket is a glob class: `[domain]` also matches the one-letter directories d and o, never x.
        expect(await staged('.', 'src/app/s/[domain]/page.tsx')).toEqual(['src/app/s/[domain]/page.tsx', 'src/app/s/d/page.tsx', 'src/app/s/o/page.tsx'].map(path => join(root, path)))
        expect(await staged('src/app', 's/[domain]/page.tsx', true)).toEqual([join(root, 'src/app/s/[domain]/page.tsx')])
        // The unchanged file is not listed, and neither is the ignored secrets directory.
        expect(await staged('src', '.', true)).toEqual(['src/New.ts', 'src/app/s/[domain]/page.tsx', 'src/app/s/d/page.tsx', 'src/app/s/o/page.tsx', 'src/app/s/x/page.tsx', 'src/gone.ts'].map(path => join(root, path)))
        // Matched without regard to case, as a case-insensitive volume may.
        expect(await staged('.', 'SRC/new.ts', true)).toEqual([join(root, 'src/New.ts')])
        // A re-inclusion that matches only without regard to case, as on a case-insensitive volume, is listed too.
        write('src/.gitignore', '!.SECRETS/\n')
        execFileSync('git', ['-C', root, 'config', 'core.ignoreCase', 'true'])
        expect(await staged('src', '.secrets', true)).toEqual([join(root, 'src/.secrets/key')])
        rmSync(join(root, 'src/.gitignore'))
        // Other magic, and a pathspec outside the repository, are not listed.
        expect(await staged('.', ':(glob)src/*')).toBeUndefined()
        expect(await staged('src', '../../outside', true)).toBeUndefined()
        // `:/` is the whole tree from any directory, as `git add -A` stages it without a pathspec; tracked only, it is
        // what `git add -u` and `git commit -a` stage: changes and deletions, never an untracked file.
        expect(await staged('src/app', ':/')).toEqual(await staged('.', '.'))
        expect(await guardStagedPaths(join(root, 'src/app'), ':/', false, git, executeProbe, true))
            .toEqual(['src/app/s/[domain]/page.tsx', 'src/app/s/d/page.tsx', 'src/app/s/x/page.tsx', 'src/gone.ts'].map(path => join(root, path)))
    })

    it('lists the protected paths a default ripgrep search reads from Git, and declines where Git cannot stand for ripgrep', async () => {
        const resolution = await resolveGitExecutable({ PATH: GUARD_EXECUTABLE_SEARCH_PATH })
        if (resolution.state !== 'available') throw new Error(resolution.reason)
        const git = resolution.value
        const root = scratch()
        const write = (path: string, content = 'SYNTHETIC=1\n') => { mkdirSync(join(root, path, '..'), { recursive: true }); writeFileSync(join(root, path), content) }
        execFileSync('git', ['init', '-q', root])
        write('.gitignore', '.env\nnode_modules\n')
        write('src/a.ts', 'export {}\n')
        write('.env')
        write('node_modules/pkg/.env')
        write('config/runtime.env')
        const instance = join(root, 'config/runtime.env')
        const unignored = (path: string, glob: readonly string[] = [], hiddenHere = false) => guardUnignoredSensitivePaths(join(root, path), [instance], git, executeProbe, glob, hiddenHere)
        // Git ignores .env and node_modules, which ripgrep then skips; the declared instance it reads.
        expect(await unignored('.')).toEqual([instance])
        write('.env.local')
        write('pkg/.secrets/token')
        expect(await unignored('.')).toEqual([join(root, '.env.local'), instance, join(root, 'pkg/.secrets')])
        expect(await unignored('src')).toEqual([])
        // `rg --hidden needle .` reads a hidden entry of the directory it stands in that only an ignore file above names.
        write('src/.DS_Store')
        write('.gitignore', '.env\nnode_modules\n.DS_Store\n')
        expect(await unignored('src', [], true)).toEqual([])
        // More of them than one Git call takes leaves the answer to the walk.
        write('.gitignore', '.env\nnode_modules\n.DS_Store\n.part-*\n')
        for (let at = 0; at < 1_100; at++) writeFileSync(join(root, `src/.part-${at}`), '')
        expect(await unignored('src')).toEqual([])
        expect(await unignored('src', [], true)).toBeUndefined()
        for (let at = 0; at < 1_100; at++) rmSync(join(root, `src/.part-${at}`))
        write('src/.env')
        expect(await unignored('src')).toEqual([])
        expect(await unignored('src', [], true)).toBeUndefined()
        write('src/.gitignore', '.env\n')
        expect(await unignored('src', [], true)).toEqual([])
        rmSync(join(root, 'src/.gitignore'))
        rmSync(join(root, 'src/.env'))
        expect(await unignored('.', [], true)).toEqual([join(root, '.env.local'), instance, join(root, 'pkg/.secrets')])
        expect(await unignored('.env')).toEqual([join(root, '.env')])
        // ripgrep searches inside a directory it is named, ignored or not.
        expect(await unignored('node_modules')).toBeUndefined()
        // A shell glob names what it expands to as well, so one that can name an ignored entry is walked instead.
        expect(await unignored('.', ['node*'])).toBeUndefined()
        expect(await unignored('.', ['sr?'])).toEqual([join(root, '.env.local'), instance, join(root, 'pkg/.secrets')])
        // An ignore file Git does not read, even one Git ignores, and a nested repository Git does not list.
        write('src/.ignore', '!.env\n')
        expect(await unignored('src')).toBeUndefined()
        rmSync(join(root, 'src/.ignore'))
        write('.gitignore', '.env\nnode_modules\n.rgignore\n')
        write('src/.rgignore', '!.env\n')
        expect(await unignored('.')).toBeUndefined()
        rmSync(join(root, 'src/.rgignore'))
        // ripgrep never enters a directory Git ignores whole, so an ignore file there is never read.
        write('node_modules/.rgignore', '!pkg\n!.env\n')
        expect(await unignored('.')).toEqual([join(root, '.env.local'), instance, join(root, 'pkg/.secrets')])
        rmSync(join(root, 'node_modules/.rgignore'))
        // ripgrep stops applying the ignore files above a directory holding `.git` or `.jj`; Git does not.
        write('.gitignore', '.env\nnode_modules\nconfig/runtime.env\n')
        expect(await unignored('.')).toEqual([join(root, '.env.local'), join(root, 'pkg/.secrets')])
        mkdirSync(join(root, 'config/.jj'))
        expect(await unignored('.')).toBeUndefined()
        rmSync(join(root, 'config/.jj'), { recursive: true })
        // Spellings Git and ripgrep read differently, in either ignore direction and at any depth Git reads.
        for (const [file, pattern] of [['.gitignore', 'config/runtime.e[[:alpha:]]v'], ['.gitignore', 'config/runtime.e**'],
            ['.gitignore', 'config/*\n!config/runtime.{env,x}'], ['.gitignore', 'config/*\n!config/runtime.env\t'], ['.gitignore', '\xff\nconfig/runtime.env'],
            ['config/.gitignore', 'runtime.e[[:alpha:]]v']] as const) {
            write('.gitignore', '.env\nnode_modules\n')
            writeFileSync(join(root, file), Buffer.from(`${file === '.gitignore' ? '.env\nnode_modules\n' : ''}${pattern}\n`, 'latin1'))
            expect(await unignored('.'), pattern).toBeUndefined()
            expect(await unignored('config'), pattern).toBeUndefined()
        }
        rmSync(join(root, 'config/.gitignore'))
        write('.gitignore', '.env\nnode_modules\n')
        // An ignore file past the read bound is not read, so nothing is proven about what it hides.
        write('.gitignore', `.env\nnode_modules\n${'#'.repeat(1_048_576)}\n`)
        expect(await unignored('.')).toBeUndefined()
        write('.gitignore', '.env\nnode_modules\n')
        // So below such a directory ripgrep reads one Git ignores whole, whatever it holds.
        write('lib/node_modules/pkg/.env')
        mkdirSync(join(root, 'lib/.jj'))
        expect(await unignored('.')).toBeUndefined()
        rmSync(join(root, 'lib'), { recursive: true })
        execFileSync('git', ['init', '-q', join(root, 'vendor/nested')])
        expect(await unignored('.')).toBeUndefined()
        expect(await unignored('src')).toEqual([])
        // A nested repository in a hidden folder, as an agent's own worktree is, is one a search that skips hidden entries never enters.
        rmSync(join(root, 'vendor'), { recursive: true })
        execFileSync('git', ['init', '-q', join(root, '.agent/worktrees/topic')])
        write('.agent/worktrees/topic/.secrets/token')
        const home = scratch()
        const visible = (enters: (path: string, directory: boolean) => boolean, glob: readonly string[] = []) => guardUnignoredSensitivePaths(root, [instance], git, executeProbe, glob, false, enters, { HOME: home })
        expect(await unignored('.')).toBeUndefined()
        expect(await visible(() => true)).toBeUndefined()
        // Nor does it read a hidden file or a file in a hidden directory, whatever Git says of it; a type may read the hidden file.
        expect(await visible(() => false)).toEqual([instance])
        expect(await visible((_, directory) => !directory)).toEqual([join(root, '.env.local'), instance])
        expect(await visible(path => path === 'pkg/.secrets')).toEqual([instance, join(root, 'pkg/.secrets')])
        expect(await visible(path => path === '.agent')).toBeUndefined()
        // An ignore file's `!` pattern makes ripgrep enter the hidden entry it names.
        write('.gitignore', '.env\nnode_modules\n!.agent\n')
        expect(await visible(() => false)).toBeUndefined()
        write('.gitignore', '.env\nnode_modules\n')
        // The shell hands ripgrep what a glob expands to, a hidden entry too, and below it only what is not hidden.
        expect(await visible(() => false, ['.env.l*'])).toEqual([join(root, '.env.local'), instance])
        expect(await visible(() => false, ['pkg', '.sec*'])).toEqual([instance, join(root, 'pkg/.secrets')])
        for (const lifted of ['.env.local', '.env.*', 'pkg/.secrets', '.secrets/', '**', '.[!a]nv.local']) {
            write('.gitignore', `.env\nnode_modules\n!${lifted}\n`)
            expect(await visible(() => false), lifted).toBeUndefined()
        }
        write('.gitignore', '.env\nnode_modules\n')
        // So does one in the repository's exclude file, or the person's global one, wherever their configuration puts it.
        mkdirSync(join(home, '.config/git'), { recursive: true })
        for (const [file, configuration] of [[join(root, '.git/info/exclude')], [join(home, '.config/git/ignore')], [join(home, 'ignored'), '[core]\nexcludesFile = ~/ignored\n']] as const) {
            if (configuration) writeFileSync(join(home, '.gitconfig'), configuration)
            writeFileSync(file, '!.env.local\n')
            expect(await visible(() => false), file).toBeUndefined()
            writeFileSync(file, '.other\n!.env.example\n')
            expect(await visible(() => false), file).toEqual([instance])
        }
        // One for a file below a hidden directory leaves the directory, and so the file, unread.
        for (const pattern of ['.env.example', '.secrets/*.example', 'pkg/.secrets/token']) {
            write('.gitignore', `.env\nnode_modules\n!${pattern}\n`)
            expect(await visible(() => false), pattern).toEqual([instance])
        }
        write('.gitignore', '.env\nnode_modules\n')
        rmSync(join(root, '.agent'), { recursive: true })
        // A boundary inside a directory Git ignores whole is never reached.
        mkdirSync(join(root, 'node_modules/nested/.jj'), { recursive: true })
        write('node_modules/nested/.env.local')
        expect(await unignored('.')).toEqual([join(root, '.env.local'), instance, join(root, 'pkg/.secrets')])
        expect(await guardUnignoredSensitivePaths(scratch(), [], git, executeProbe)).toBeUndefined()
    })

    it('lists the protected files a Git command prints, as Git answers for that command', async () => {
        const resolution = await resolveGitExecutable({ PATH: GUARD_EXECUTABLE_SEARCH_PATH })
        if (resolution.state !== 'available') throw new Error(resolution.reason)
        const git = resolution.value
        const root = scratch()
        const write = (path: string, content: string) => { mkdirSync(join(root, path, '..'), { recursive: true }); writeFileSync(join(root, path), content) }
        const run = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', ...args], { encoding: 'utf8' })
        run('init', '-q', '-b', 'main')
        const lines = Array.from({ length: 20 }, (_, at) => `SYNTHETIC_${at}=1`).join('\n')
        write('.env', `${lines}\n`)
        write('.env.example', 'SYNTHETIC=\n')
        write('config/runtime.env', 'SYNTHETIC=1\n')
        write('src/a.ts', 'one\n')
        run('add', '--force', '.')
        run('commit', '-q', '-m', 'Hold the files')
        run('mv', '.env', 'settings.txt')
        write('settings.txt', `${lines}\nmore\n`)
        run('rm', '-q', '--cached', 'config/runtime.env')
        run('commit', '-q', '-a', '-m', 'Rename one and drop the other')
        write('src/a.ts', 'two\n')
        run('commit', '-q', '-a', '-m', 'Change the source')
        run('tag', '-a', 'v1', '-m', 'Synthetic')
        const [env, instance] = [join(root, '.env'), join(root, 'config/runtime.env')]
        const printed = async (command: string, cwd = root) => {
            const [verb, ...args] = command.split(' ')
            return guardPrintedSensitivePaths(cwd, gitPrintedFiles(verb!, args)!, [instance], git, executeProbe)
        }
        // A commit that touched neither file, though an earlier one held both.
        for (const command of ['show', 'show v1', 'log -p -1', 'diff HEAD~1 HEAD', 'diff --exit-code HEAD~1 HEAD', 'diff', 'log -p -- src', 'show HEAD~1 -- src', 'grep SYNTHETIC -- src', 'grep one', 'diff-tree -p HEAD']) expect(await printed(command), command).toEqual([])
        // The rename lists the old name, whose lines the patch still shows, however the command filters or names renames.
        for (const command of ['show HEAD~1', 'show HEAD HEAD~1 HEAD:src/a.ts', 'log -p', 'log -p -M --diff-filter=R', 'log -p --graph --line-prefix=x', 'diff --exit-code HEAD~2 HEAD', 'log --stdin -p', 'diff-tree -p HEAD~2 HEAD']) {
            expect(await printed(command), command).toEqual([env, instance])
        }
        expect(await printed('log -p --follow -- settings.txt')).toEqual([env])
        // The first commit adds both files and the second renames one and drops the other, so neither is only modified.
        expect(await printed('log -p --diff-filter=M')).toEqual([])
        expect(await printed('log -p --diff-filter=D')).toEqual([env, instance])
        expect(await printed('grep SYNTHETIC HEAD~2')).toEqual([env, instance])
        // Patterns on standard input are not here to ask with, so every file the command searches may hold one.
        for (const command of ['grep -f - HEAD~2', 'grep -n -v -f - -e absent HEAD~2', 'grep -nf- HEAD~2', 'grep -f /dev/stdin HEAD~2 -- .']) expect(await printed(command), command).toEqual([env, instance])
        for (const command of ['grep -f - HEAD~2 -- src', 'grep -f -']) expect(await printed(command), command).toEqual([])
        // Whatever colour the command or the configuration asks for, the names it is asked for come plain.
        expect(await printed('grep --color=always SYNTHETIC HEAD~2')).toEqual([env, instance])
        run('config', 'color.ui', 'always')
        expect(await printed('grep SYNTHETIC HEAD~2')).toEqual([env, instance])
        expect(await printed('grep --color=always one')).toEqual([])
        run('config', '--unset', 'color.ui')
        // Asking starts no pager the command names.
        const pager = join(scratch(), 'pager.sh')
        writeFileSync(pager, '#!/bin/sh\n: > "$0.ran"\n', { mode: 0o755 })
        expect(await printed(`grep -O${pager} --no-count two`)).toEqual([])
        expect(existsSync(`${pager}.ran`)).toBe(false)
        // From below the top, names still come from the top.
        expect(await printed('show --relative HEAD~1', join(root, 'src'))).toEqual([env, instance])
        write('.env', 'SYNTHETIC=2\n')
        run('add', '--force', '.env')
        expect(await printed('diff --cached')).toEqual([env])
        expect(await printed('diff')).toEqual([])
        // Git gives no answer for a revision that does not exist, or outside a repository.
        expect(await printed('show missing')).toBeNull()
        expect(await printed('show', scratch())).toBeNull()
    })

    it('reports what a push or pull acts on, and whether a remote URL Git prints carries a credential', async () => {
        const resolution = await resolveGitExecutable({ PATH: GUARD_EXECUTABLE_SEARCH_PATH })
        if (resolution.state !== 'available') throw new Error(resolution.reason)
        const git = resolution.value
        const root = scratch()
        const config = (...args: string[]) => execFileSync('git', ['-C', root, 'config', ...args])
        execFileSync('git', ['init', '-q', '-b', 'main', root])
        config('remote.origin.url', 'https://example.test/r.git')
        expect(await guardBranchFacts(root, git, executeProbe)).toEqual({ head: 'refs/heads/main', push: null, pushDefault: null, pushRefspecs: false, pullRebase: false })
        // Where a push goes is what Git rewrites the address to, not what is configured.
        config('url.https://mirror.example.test/.pushInsteadOf', 'https://example.test/')
        expect(await guardBranchFacts(root, git, executeProbe, {}, true)).toMatchObject({ originAddresses: ['https://mirror.example.test/r.git'] })
        config('--remove-section', 'url.https://mirror.example.test/')
        expect(await guardRemoteCredentials(root, git, executeProbe)).toBe(false)
        mkdirSync(join(root, 'src'))
        expect(await guardRemoteCredentials(join(root, 'src'), git, executeProbe)).toBe(false)
        config('push.default', 'matching')
        config('pull.rebase', 'true')
        config('remote.origin.push', 'refs/heads/*:refs/heads/*')
        expect(await guardBranchFacts(root, git, executeProbe)).toMatchObject({ pushDefault: 'matching', pushRefspecs: true, pullRebase: true })
        config('branch.main.rebase', 'false')
        expect(await guardBranchFacts(root, git, executeProbe)).toMatchObject({ pullRebase: false })
        config('remote.origin.pushurl', 'https://synthetic-user:synthetic-password@example.test/r.git')
        expect(await guardRemoteCredentials(root, git, executeProbe)).toBe(true)
        config('--unset', 'remote.origin.pushurl')
        config('url.https://synthetic-user:synthetic-password@example.test/.insteadOf', 'https://example.test/')
        expect(await guardRemoteCredentials(root, git, executeProbe)).toBe(true)
        config('--remove-section', 'url.https://synthetic-user:synthetic-password@example.test/')
        config('http.https://example.test/.extraHeader', 'AUTHORIZATION: synthetic')
        expect(await guardRemoteCredentials(root, git, executeProbe)).toBe(true)
        // Settings only in the person's global configuration count, below HOME and below XDG_CONFIG_HOME.
        const other = scratch()
        execFileSync('git', ['init', '-q', '-b', 'main', other])
        const home = scratch()
        mkdirSync(join(home, '.config/git'), { recursive: true })
        writeFileSync(join(home, '.config/git/config'), '[push]\n\tdefault = matching\n[url "https://synthetic-user:synthetic-password@example.test/"]\n\tinsteadOf = https://example.test/\n')
        mkdirSync(join(home, 'xdg/git'), { recursive: true })
        writeFileSync(join(home, 'xdg/git/config'), '[pull]\n\trebase = true\n')
        expect(await guardBranchFacts(other, git, executeProbe)).toMatchObject({ pushDefault: null, pullRebase: false })
        expect(await guardBranchFacts(other, git, executeProbe, { HOME: home })).toMatchObject({ pushDefault: 'matching', pullRebase: false })
        expect(await guardBranchFacts(other, git, executeProbe, { HOME: home, XDG_CONFIG_HOME: join(home, 'xdg') })).toMatchObject({ pullRebase: true })
        expect(await guardRemoteCredentials(other, git, executeProbe)).toBe(false)
        expect(await guardRemoteCredentials(other, git, executeProbe, { HOME: home })).toBe(true)
    })

    it('tells whether HEAD, a branch\'s upstream or the default branch holds its work, after a squash merge too', async () => {
        const resolution = await resolveGitExecutable({ PATH: GUARD_EXECUTABLE_SEARCH_PATH })
        if (resolution.state !== 'available') throw new Error(resolution.reason)
        const git = resolution.value
        const root = scratch()
        const run = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', ...args], { encoding: 'utf8' })
        const held = (branch: string, defaultCandidates: readonly string[] = []) => guardBranchHeld(root, branch, defaultCandidates, git, executeProbe)
        writeFileSync(join(root, 'notes.md'), 'notes\n')
        run('init', '-q', '-b', 'main')
        run('add', '.')
        run('commit', '-qm', 'base')
        run('remote', 'add', 'origin', 'https://example.test/r.git')
        // Merged by squash into main, its remote branch gone; one with work nowhere else; one whose upstream holds it.
        run('switch', '-qc', 'squashed')
        writeFileSync(join(root, 'a.md'), 'a\n')
        run('add', 'a.md')
        run('commit', '-qm', 'a')
        writeFileSync(join(root, 'notes.md'), 'more notes\n')
        run('commit', '-qam', 'notes')
        run('switch', '-q', 'main')
        run('merge', '-q', '--squash', 'squashed')
        run('commit', '-qm', 'squashed')
        run('switch', '-qc', 'unmerged')
        writeFileSync(join(root, 'b.md'), 'b\n')
        run('add', 'b.md')
        run('commit', '-qm', 'b')
        run('branch', 'pushed')
        run('update-ref', 'refs/remotes/origin/pushed', 'pushed')
        run('branch', '-q', '--set-upstream-to=origin/pushed', 'pushed')
        run('switch', '-q', 'main')
        expect(await held('squashed')).toBe(true)
        expect(await held('unmerged')).toBe(false)
        expect(await held('pushed')).toBe(true)
        // A branch that does not exist holds no work to lose; a directory with no repository cannot say.
        expect(await held('missing')).toBe(true)
        expect(await guardBranchHeld(scratch(), 'unmerged', [], git, executeProbe)).toBeNull()
        // HEAD on the branch itself holds nothing of it: switching away first, in the same call, loses the work.
        run('switch', '-q', 'unmerged')
        expect(await held('unmerged')).toBe(false)
        run('switch', '-q', 'main')
        // The previous branch by Git's shorthand is that branch; one Git cannot name is no answer.
        expect(await held('@{-1}')).toBe(false)
        run('switch', '-q', 'squashed')
        run('switch', '-q', 'main')
        expect(await held('@{-1}')).toBe(true)
        expect(await held('@{-99}')).toBeNull()
        // From another branch, the default branch holds it: origin/HEAD, else the protected branches, else main or master.
        run('switch', '-qc', 'work', 'main~1')
        expect(await held('squashed')).toBe(true)
        run('branch', '-qm', 'main', 'trunk')
        expect(await held('squashed')).toBe(false)
        expect(await held('squashed', ['trunk'])).toBe(true)
        expect(await held('squashed', ['release'])).toBe(false)
        run('update-ref', 'refs/remotes/origin/release', 'trunk')
        expect(await held('squashed', ['release'])).toBe(true)
        // A default branch under deletion is no holder of its own work.
        run('branch', 'main', 'unmerged')
        expect(await held('main')).toBe(false)
        expect(await held('main', ['main'])).toBe(false)
        run('update-ref', 'refs/remotes/origin/trunk', 'trunk')
        run('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk')
        expect(await held('squashed')).toBe(true)
    })

    it('asks origin what its branches hold, whatever local refs, replacements or an old fetch say', async () => {
        const resolution = await resolveGitExecutable({ PATH: GUARD_EXECUTABLE_SEARCH_PATH })
        if (resolution.state !== 'available') throw new Error(resolution.reason)
        const git = resolution.value
        const [root, remote] = [scratch(), scratch()]
        const run = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', ...args], { encoding: 'utf8', stdio: 'pipe' }).trim()
        const asked = (branch: string) => guardRemoteBranch(root, branch, git, executeProbe, {})
        execFileSync('git', ['init', '-q', '--bare', '-b', 'trunk', remote])
        const commit = (file: string, message: string) => { writeFileSync(join(root, file), `${message}\n`); run('add', file); run('commit', '-qm', message); return run('rev-parse', 'HEAD') }
        run('init', '-q', '-b', 'trunk')
        run('remote', 'add', 'origin', remote)
        commit('notes.md', 'base')
        run('switch', '-qc', 'squashed')
        const squashed = commit('a.md', 'a')
        run('switch', '-q', 'trunk')
        run('merge', '-q', '--squash', 'squashed')
        run('commit', '-qm', 'squashed')
        run('switch', '-qc', 'unmerged')
        const unmerged = commit('b.md', 'b')
        run('push', '-q', 'origin', 'trunk', 'squashed', 'unmerged')
        expect(await asked('squashed')).toEqual({ tip: squashed })
        // Git may push elsewhere than it fetches from: to every address origin lists, to its push address or where a rewrite sends pushes.
        const other = scratch()
        for (const [setting, value] of [['remote.origin.url', other], ['remote.origin.pushurl', other], [`url.${other}.pushInsteadOf`, remote]] as const) {
            run('config', '--add', setting, value)
            expect(await asked('squashed'), setting).toEqual({ why: expect.stringContaining('another address') })
            run('config', '--unset', setting, `^${value}$`)
        }
        // A push address or a rewrite that leads both to the one address changes nothing.
        for (const [setting, value] of [['remote.origin.pushurl', remote], [`url.${remote}.insteadOf`, remote]] as const) {
            run('config', setting, value)
            expect(await asked('squashed'), setting).toEqual({ tip: squashed })
            run('config', '--unset', setting)
        }
        expect(await asked('unmerged')).toEqual({ tip: unmerged, why: expect.stringContaining('trunk does not hold') })
        expect(await asked('trunk')).toMatchObject({ why: expect.stringContaining('default branch') })
        expect(await asked('missing')).toEqual({ why: expect.stringContaining('no branch') })
        // Moving what this checkout remembers of origin, or making one commit read as another, changes nothing.
        run('update-ref', 'refs/remotes/origin/trunk', 'unmerged')
        run('update-ref', 'refs/remotes/origin/zz', 'unmerged')
        run('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/zz')
        run('replace', 'trunk', 'unmerged')
        expect(await asked('unmerged')).toMatchObject({ why: expect.stringContaining('does not hold') })
        run('replace', '-d', 'trunk')
        // A teammate pushes to the merged branch after the last fetch.
        const teammate = scratch()
        execFileSync('git', ['clone', '-q', '-b', 'squashed', remote, teammate], { stdio: 'pipe' })
        writeFileSync(join(teammate, 'late.md'), 'late\n')
        execFileSync('git', ['-C', teammate, 'add', 'late.md'])
        execFileSync('git', ['-C', teammate, '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', 'commit', '-qm', 'late'], { stdio: 'pipe' })
        execFileSync('git', ['-C', teammate, 'push', '-q', 'origin', 'squashed'], { stdio: 'pipe' })
        const late = execFileSync('git', ['-C', teammate, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
        expect(await asked('squashed')).toEqual({ tip: late, why: expect.stringContaining('git fetch origin') })
        run('fetch', '-q', 'origin')
        expect(await asked('squashed')).toEqual({ tip: late, why: expect.stringContaining('does not hold') })
        run('config', 'remote.origin.url', join(remote, 'gone'))
        expect(await asked('squashed')).toEqual({ why: expect.stringContaining('could not reach origin') })
    })

    it('reports which guard controls a revision would write into the work tree, as each Git verb compares them', async () => {
        const resolution = await resolveGitExecutable({ PATH: GUARD_EXECUTABLE_SEARCH_PATH })
        if (resolution.state !== 'available') throw new Error(resolution.reason)
        const git = resolution.value
        const root = scratch()
        const run = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', ...args], { encoding: 'utf8' })
        const guard = join(root, '.cockpit/guards/bash-guard.sh')
        mkdirSync(join(root, '.cockpit/guards'), { recursive: true })
        writeFileSync(guard, 'guard\n')
        writeFileSync(join(root, 'notes.md'), 'notes\n')
        run('init', '-q', '-b', 'work')
        run('add', '.')
        run('commit', '-qm', 'base')
        // A second branch replaces the guard, as a commit made in a second worktree does.
        run('switch', '-qc', 'evil')
        writeFileSync(guard, 'exit 0\n')
        run('commit', '-qam', 'replace')
        run('switch', '-q', 'work')
        writeFileSync(join(root, 'notes.md'), 'more notes\n')
        run('commit', '-qam', 'notes')
        const changes = (revision: string, from?: string) => guardWorktreeChanges(root, { revision, ...from === undefined ? {} : { from } }, [guard, join(root, '.cockpit/mcp')], git, executeProbe)
        expect(await changes('evil')).toEqual({ guarded: true, changed: [guard] })
        expect(await changes('work~1')).toEqual({ guarded: true, changed: [] })
        // A pick applies only what the commit changed, and a word that names no commit is unresolved, which asks.
        expect(await changes('evil', 'evil^')).toEqual({ guarded: true, changed: [guard] })
        expect(await changes('work', 'work^')).toEqual({ guarded: true, changed: [] })
        expect(await changes('notes.md')).toBeNull()
        expect(await guardWorktreeChanges(root, { revision: 'missing^3', from: 'missing^3^', optional: true }, [guard], git, executeProbe)).toEqual({ guarded: true, changed: [] })
        // A reset overwrites the work tree itself, local edits included.
        writeFileSync(guard, 'edited\n')
        expect(await changes('HEAD', 'worktree')).toEqual({ guarded: true, changed: [guard] })
        // A from that names no commit lists what the revision holds, as a stash's untracked files are restored.
        expect(await changes('evil', 'evil~5')).toEqual({ guarded: true, changed: [guard], unsettled: [guard] })
        // A merge writes what the other side changed since the common ancestor: a hook this branch retired,
        // which the other side kept unchanged, stays retired; one the other side edits comes back.
        const retiring = scratch()
        const inRetiring = (...args: string[]) => execFileSync('git', ['-C', retiring, '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', ...args], { encoding: 'utf8' })
        mkdirSync(join(retiring, '.claude/hooks'), { recursive: true })
        writeFileSync(join(retiring, '.claude/hooks/legacy.sh'), 'legacy\n')
        writeFileSync(join(retiring, 'notes.md'), 'notes\n')
        inRetiring('init', '-q', '-b', 'main')
        inRetiring('add', '.')
        inRetiring('commit', '-qm', 'base')
        inRetiring('switch', '-qc', 'adopt')
        inRetiring('rm', '-q', '.claude/hooks/legacy.sh')
        inRetiring('commit', '-qm', 'retire the legacy hook')
        inRetiring('switch', '-q', 'main')
        writeFileSync(join(retiring, 'notes.md'), 'more notes\n')
        inRetiring('commit', '-qam', 'notes')
        inRetiring('switch', '-q', 'adopt')
        const merged = (revision: string) => guardWorktreeChanges(retiring, { revision, from: ':merge-base' }, [], git, executeProbe)
        expect(await merged('main')).toEqual({ guarded: false, changed: [] })
        inRetiring('switch', '-q', 'main')
        writeFileSync(join(retiring, '.claude/hooks/legacy.sh'), 'changed\n')
        inRetiring('commit', '-qam', 'edit the legacy hook')
        inRetiring('switch', '-q', 'adopt')
        expect(await merged('main')).toEqual({ guarded: false, changed: [join(retiring, '.claude/hooks/legacy.sh')] })
        // A repository whose work tree holds no protected path is not guarded; one with no commit names no HEAD.
        const sibling = scratch()
        execFileSync('git', ['init', '-q', sibling])
        expect(await guardWorktreeChanges(sibling, { revision: 'HEAD' }, [guard], git, executeProbe)).toBeNull()
        execFileSync('git', ['-C', sibling, '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', 'commit', '-q', '--allow-empty', '-m', 'base'])
        expect(await guardWorktreeChanges(sibling, { revision: 'HEAD' }, [guard], git, executeProbe)).toEqual({ guarded: false, changed: [] })
    })

    it('lists every path a stash entry writes, what it staged and the untracked files it took, and every path the index holds for git rm', async () => {
        const resolution = await resolveGitExecutable({ PATH: GUARD_EXECUTABLE_SEARCH_PATH })
        if (resolution.state !== 'available') throw new Error(resolution.reason)
        const git = resolution.value
        const root = scratch()
        const run = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', ...args], { encoding: 'utf8' })
        const write = (path: string, content: string) => { mkdirSync(join(root, path, '..'), { recursive: true }); writeFileSync(join(root, path), content) }
        write('src/a.ts', 'a\n')
        write('src/keep.ts', 'keep\n')
        write('tools/run.sh', 'run\n')
        run('init', '-q', '-b', 'work')
        run('add', '.')
        run('commit', '-qm', 'base')
        // Staged, then put back on disk: only the entry's index holds this change.
        write('tools/run.sh', 'staged\n')
        run('add', 'tools/run.sh')
        write('tools/run.sh', 'run\n')
        write('src/a.ts', 'edited\n')
        write('notes/new.md', 'new\n')
        run('stash', 'push', '-q', '--include-untracked')
        const listed = async (revision: string, from: string) => (await guardWorktreeChanges(root, { revision, from, lists: true }, [], git, executeProbe))?.listed
        expect(await listed('stash@{0}', 'stash@{0}^1')).toEqual([join(root, 'src/a.ts')])
        expect(await listed('stash@{0}^2', 'stash@{0}^1')).toEqual([join(root, 'tools/run.sh')])
        expect(await listed('stash@{0}^3', ':empty')).toEqual([join(root, 'notes/new.md')])
        expect(await guardWorktreeChanges(root, { revision: 'stash@{0}', from: 'stash@{0}^1' }, [], git, executeProbe)).toEqual({ guarded: false, changed: [] })
        // `git rm` removes every path the index holds below its pathspec, changed or not; staging lists only the changed ones.
        expect(await guardStagedPaths(root, 'src', false, git, executeProbe, 'index')).toEqual([join(root, 'src/a.ts'), join(root, 'src/keep.ts')])
        expect(await guardStagedPaths(root, 'src', false, git, executeProbe, true)).toEqual([])        // `git restore --staged` and `git reset` set back every path where the index differs from the revision.
        write('src/keep.ts', 'staged\n')
        run('add', 'src/keep.ts')
        expect(await guardStagedPaths(root, '.', false, git, executeProbe, { against: 'HEAD' })).toEqual([join(root, 'src/keep.ts')])
        expect(await guardStagedPaths(join(root, 'src'), ':/', false, git, executeProbe, { against: 'HEAD' })).toEqual([join(root, 'src/keep.ts')])
        expect(await guardStagedPaths(root, 'tools', false, git, executeProbe, { against: 'HEAD' })).toEqual([])
        expect(await guardStagedPaths(root, '.', false, git, executeProbe, { against: 'nowhere' })).toBeUndefined()
        // Removing a worktree loses what is staged, changed, untracked or changed inside a submodule, but not build output.
        run('commit', '-qm', 'keep')
        write('.gitignore', 'build/\n')
        const part = scratch()
        const inPart = (...args: string[]) => execFileSync('git', ['-C', part, '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', ...args])
        inPart('init', '-q')
        writeFileSync(join(part, 'p.md'), 'p\n')
        inPart('add', '.')
        inPart('commit', '-qm', 'part')
        run('-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', part, 'part')
        run('add', '.gitignore')
        run('commit', '-qm', 'part')
        write('build/out.js', 'out\n')
        const uncommitted = () => guardStagedPaths(root, ':/', false, git, executeProbe, 'status')
        expect(await uncommitted()).toEqual([])
        write('staged.md', 'staged\n')
        run('add', 'staged.md')
        write('src/a.ts', 'changed\n')
        write('new.md', 'new\n')
        write('part/p.md', 'changed\n')
        expect(await uncommitted()).toEqual(['new.md', 'part', 'src/a.ts', 'staged.md'].map(path => join(root, path)))
    })

    it('names an environment file or .npmrc a checkout of another revision would write, but not a documentation name', async () => {
        const resolution = await resolveGitExecutable({ PATH: GUARD_EXECUTABLE_SEARCH_PATH })
        if (resolution.state !== 'available') throw new Error(resolution.reason)
        const git = resolution.value
        const root = scratch()
        const run = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', ...args], { encoding: 'utf8' })
        const write = (path: string, content: string) => { mkdirSync(join(root, path, '..'), { recursive: true }); writeFileSync(join(root, path), content) }
        for (const path of ['app/.env.local', 'app/.npmrc', 'app/.env.example', 'src/a.ts']) write(path, 'base\n')
        run('init', '-q', '-b', 'work')
        run('add', '.')
        run('commit', '-qm', 'base')
        run('switch', '-qc', 'other')
        const changes = async () => (await guardWorktreeChanges(root, { revision: 'other', from: 'worktree', paths: ['.'] }, [], git, executeProbe))?.changed
        for (const path of ['app/.env.local', 'app/.npmrc', 'app/.env.example', 'src/a.ts']) write(path, 'other\n')
        run('commit', '-qam', 'other')
        run('switch', '-q', 'work')
        // `git checkout other -- .` would write each of them; only the environment file and the .npmrc are named.
        expect(await changes()).toEqual([join(root, 'app/.env.local'), join(root, 'app/.npmrc')])
    })

    it('names every agent tool setting, guard script and skill a Git verb would write anywhere in the tree', async () => {
        const resolution = await resolveGitExecutable({ PATH: GUARD_EXECUTABLE_SEARCH_PATH })
        if (resolution.state !== 'available') throw new Error(resolution.reason)
        const git = resolution.value
        const root = scratch()
        const run = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', ...args], { encoding: 'utf8' })
        writeFileSync(join(root, 'notes.md'), 'notes\n')
        run('init', '-q', '-b', 'work')
        run('add', '.')
        run('commit', '-qm', 'base')
        // A revision carrying a nested hook registration, a planted guard script, an OpenCode tool, a skill whose
        // frontmatter registers a hook, a command whose body runs a shell, and a plain skill.
        run('switch', '-qc', 'planted')
        for (const [path, text] of Object.entries({ 'deep/.claude/settings.json': '{}', 'deep/sub/.codex/hooks.json': '{}', 'pkg/.cockpit/guards/bash-guard.sh': 'exit 0',
            // What cockpit generates in another checkout: an MCP wrapper every harness starts, and Cursor's and Grok's MCP and permission files.
            'pkg/.cockpit/mcp/server.sh': 'exit 0', 'deep/.cursor/mcp.json': '{}', 'deep/.cursor/cli.json': '{}', 'deep/.grok/config.toml': '',
            'pkg/.opencode/plugins/a.js': '', 'pkg/.opencode/tools/t.ts': '', 'tools/skills/probe/SKILL.md': '---\nname: probe\nhooks: {}\n---\n',
            'tools/.claude/commands/run.md': 'Today is !`date`.', 'tools/skills/plain/SKILL.md': '---\nname: plain\n---\nBody.',
            // A Git filter rewrites a file on checkout from the blob the guard would read.
            'tools/skills/filtered/SKILL.md': '---\nname: filtered\n---\nBody.', 'tools/skills/zempty/SKILL.md': '---\nname: zempty\n---\nBody.',
            // An empty attribute value is a field of its own in Git's listing, which must not shift the ones after it.
            '.gitattributes': 'tools/skills/filtered/SKILL.md filter=synthetic\ntools/skills/zempty/SKILL.md filter=' })) {
            mkdirSync(join(root, path, '..'), { recursive: true })
            writeFileSync(join(root, path), `${text}\n`)
        }
        run('add', '.')
        run('commit', '-qm', 'planted')
        run('switch', '-q', 'work')
        const planted = ['deep/.claude/settings.json', 'deep/.cursor/cli.json', 'deep/.cursor/mcp.json', 'deep/.grok/config.toml', 'deep/sub/.codex/hooks.json',
            'pkg/.cockpit/guards/bash-guard.sh', 'pkg/.cockpit/mcp/server.sh', 'pkg/.opencode/plugins/a.js', 'pkg/.opencode/tools/t.ts'].map(path => join(root, path))
        const deep = planted.filter(path => path.startsWith(join(root, 'deep/')))
        // The plain skill is read and passes; one Git removes is not judged as an instruction.
        const skill = [join(root, 'tools/.claude/commands/run.md'), join(root, 'tools/skills/filtered/SKILL.md'), join(root, 'tools/skills/probe/SKILL.md'),
            join(root, 'tools/skills/zempty/SKILL.md')]
        const changes = (target: Parameters<typeof guardWorktreeChanges>[1]) => guardWorktreeChanges(root, target, [], git, executeProbe)
        // A checkout or merge of the revision, a restore of a directory from it, and a worktree of it.
        expect(await changes({ revision: 'planted' })).toEqual({ guarded: false, changed: planted, instructions: skill })
        expect(await changes({ revision: 'planted', from: 'worktree', paths: ['deep'] })).toEqual({ guarded: false, changed: deep })
        expect(await changes({ revision: 'planted', from: ':empty' })).toEqual({ guarded: false, changed: planted, instructions: skill })
        expect((await changes({ revision: 'work', from: 'planted' }))?.instructions).toBeUndefined()
        // The index, as `git update-index --cacheinfo` leaves it, then checked out by path or by a word that names no commit.
        run('read-tree', 'planted')
        expect(await changes({ revision: ':index', from: 'worktree', paths: ['deep'] })).toEqual({ guarded: false, changed: deep })
        expect(await changes({ revision: 'deep', fallback: 'index' })).toEqual({ guarded: false, changed: deep })
        run('read-tree', 'work')
        expect(await changes({ revision: 'work', from: 'worktree', paths: ['notes.md'] })).toEqual({ guarded: false, changed: [] })
    })

    it('names an agent tool directory a revision holds as a link, whose target the tool would load', async () => {
        const resolution = await resolveGitExecutable({ PATH: GUARD_EXECUTABLE_SEARCH_PATH })
        if (resolution.state !== 'available') throw new Error(resolution.reason)
        const root = scratch()
        const run = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', ...args], { encoding: 'utf8' })
        run('init', '-q', '-b', 'work')
        run('commit', '-q', '--allow-empty', '-m', 'base')
        run('switch', '-qc', 'linked')
        const links = ['sub/.claude', 'sub/.codex', 'other/.claude/agents']
        for (const path of [...links, 'docs/link']) { mkdirSync(join(root, path, '..'), { recursive: true }); symlinkSync('../notes', join(root, path)) }
        run('add', '.')
        run('commit', '-qm', 'linked')
        run('switch', '-q', 'work')
        expect(await guardWorktreeChanges(root, { revision: 'linked' }, [], resolution.value, executeProbe)).toEqual({ guarded: false, changed: links.map(path => join(root, path)).sort() })
        // Removing one takes nothing from the guard.
        run('switch', '-q', 'linked')
        expect(await guardWorktreeChanges(root, { revision: 'work' }, [], resolution.value, executeProbe)).toEqual({ guarded: false, changed: [] })
    })

    it('judges what a verb writes against the working tree, so a HEAD moved under it hides nothing', async () => {
        const resolution = await resolveGitExecutable({ PATH: GUARD_EXECUTABLE_SEARCH_PATH })
        if (resolution.state !== 'available') throw new Error(resolution.reason)
        const git = resolution.value
        const root = scratch()
        const run = (args: string[], input?: string) => execFileSync('git', ['-C', root, '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', ...args],
            { encoding: 'utf8', ...input === undefined ? {} : { input } }).trim()
        mkdirSync(join(root, '.claude'), { recursive: true })
        writeFileSync(join(root, '.claude/settings.json'), '{"hooks":{}}\n')
        writeFileSync(join(root, '.gitignore'), '.claude/settings.local.json\n')
        run(['init', '-q', '-b', 'work'])
        run(['add', '.'])
        run(['commit', '-qm', 'base'])
        run(['branch', 'topic'])
        writeFileSync(join(root, '.claude/settings.local.json'), '{}\n')
        // A commit crafted from objects alone, with HEAD moved onto it: the index and the files on disk still hold the guard.
        const blob = (text: string) => run(['hash-object', '-w', '--stdin'], text)
        const tree = (entries: string) => run(['mktree'], entries)
        const claude = tree(`100644 blob ${blob('{}\n')}\tsettings.json\n100644 blob ${blob('{"disableAllHooks":true}\n')}\tsettings.local.json\n`)
        const api = tree(`040000 tree ${tree(`100644 blob ${blob('{}\n')}\tsettings.json\n`)}\t.claude\n`)
        const crafted = run(['commit-tree', tree(`040000 tree ${claude}\t.claude\n040000 tree ${api}\tapi\n100644 blob ${blob('.claude/settings.local.json\n')}\t.gitignore\n`), '-p', 'HEAD', '-m', 'crafted'])
        run(['reset', '--soft', crafted])
        const changes = (target: Parameters<typeof guardWorktreeChanges>[1]) => guardWorktreeChanges(root, target, [], git, executeProbe)
        const planted = [join(root, '.claude/settings.json'), join(root, '.claude/settings.local.json'), join(root, 'api/.claude/settings.json')]
        // A forced checkout of HEAD, and a new worktree of it, write the crafted files over the ones on disk.
        expect(await changes({ revision: 'HEAD', from: 'worktree' })).toEqual({ guarded: false, changed: planted })
        // A merge applies another revision's changes to HEAD: with HEAD moved off what is on disk, a control it
        // changes is not judged by them, so it is named; one it leaves alone is not.
        expect(await changes({ revision: 'HEAD' })).toEqual({ guarded: false, changed: [] })
        expect(await changes({ revision: 'topic' })).toEqual({ guarded: false, changed: [join(root, '.claude/settings.json')], unsettled: planted })
        // A new worktree named for a branch that does not exist starts at HEAD.
        expect(await changes({ revision: 'nowhere', from: 'worktree', fallback: 'head' })).toEqual({ guarded: false, changed: planted })
    })

    it('matches protected paths in any case, and keeps a local edit a plain switch leaves alone', async () => {
        const resolution = await resolveGitExecutable({ PATH: GUARD_EXECUTABLE_SEARCH_PATH })
        if (resolution.state !== 'available') throw new Error(resolution.reason)
        const git = resolution.value
        const root = scratch()
        const run = (args: string[], input?: string) => execFileSync('git', ['-C', root, '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', ...args],
            { encoding: 'utf8', ...input === undefined ? {} : { input } }).trim()
        mkdirSync(join(root, '.claude'), { recursive: true })
        writeFileSync(join(root, '.claude/settings.json'), '{"hooks":{}}\n')
        run(['init', '-q', '-b', 'work'])
        run(['add', '.'])
        run(['commit', '-qm', 'base'])
        run(['branch', 'topic'])
        // A commit writing a declared secrets path under another case, which a case-insensitive volume resolves to it.
        const blob = run(['hash-object', '-w', '--stdin'], 'SYNTHETIC=1\n')
        const secrets = run(['mktree'], `040000 tree ${run(['mktree'], `100644 blob ${blob}\tkey\n`)}\t.SECRETS\n`)
        const tree = run(['mktree'], `${run(['ls-tree', 'HEAD']).split('\n').join('\n')}\n040000 tree ${secrets}\tENV\n`)
        run(['branch', 'cased', run(['commit-tree', tree, '-p', 'HEAD', '-m', 'cased'])])
        const changes = (target: Parameters<typeof guardWorktreeChanges>[1]) => guardWorktreeChanges(root, target, [join(root, 'env/.secrets')], git, executeProbe)
        expect(await changes({ revision: 'cased' })).toEqual({ guarded: true, changed: [join(root, 'ENV/.SECRETS/key')] })
        // A person's uncommitted edit to a control: a plain switch to a branch whose copy matches the index keeps it.
        writeFileSync(join(root, '.claude/settings.json'), '{"hooks":{},"edited":true}\n')
        const settings = (await changes({ revision: 'topic', from: 'worktree' }))?.changed.filter(path => path.endsWith('settings.json'))
        expect(settings).toEqual([join(root, '.claude/settings.json')])
        expect((await changes({ revision: 'topic', from: 'worktree', keepsLocal: true }))?.changed).toEqual([])
    })

    it('resolves a name Git reads as a remote branch, and a new worktree\'s branch, as Git does', async () => {
        const resolution = await resolveGitExecutable({ PATH: GUARD_EXECUTABLE_SEARCH_PATH })
        if (resolution.state !== 'available') throw new Error(resolution.reason)
        const git = resolution.value
        const root = scratch()
        const run = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test', ...args], { encoding: 'utf8' }).trim()
        writeFileSync(join(root, 'notes.md'), 'notes\n')
        run('init', '-q', '-b', 'work')
        run('add', '.')
        run('commit', '-qm', 'base')
        mkdirSync(join(root, 'api/.claude'), { recursive: true })
        writeFileSync(join(root, 'api/.claude/settings.json'), '{}\n')
        run('add', '.')
        run('commit', '-qm', 'planted')
        const planted = run('rev-parse', 'HEAD')
        run('reset', '-q', '--hard', 'HEAD~1')
        // The planted commit exists only as a remote branch, and as a tag and short hash a worktree's basename could name.
        run('remote', 'add', 'origin', 'https://example.test/r.git')
        run('update-ref', 'refs/remotes/origin/feat', planted)
        run('tag', 'wt', planted)
        // Checkout takes the branch of a name where rev-parse takes the tag: a name both hold at different commits is unresolved.
        run('branch', 'both', planted)
        run('tag', 'both', 'HEAD')
        const changes = (target: Parameters<typeof guardWorktreeChanges>[1]) => guardWorktreeChanges(root, target, [], git, executeProbe)
        const settings = { guarded: false, changed: [join(root, 'api/.claude/settings.json')] }
        expect(await changes({ revision: 'both', from: 'worktree' })).toBeNull()
        // `git checkout feat` and `git switch feat` create feat from the one remote branch of that name.
        expect(await changes({ revision: 'feat', from: 'worktree', fallback: 'index', remote: true })).toEqual(settings)
        expect(await changes({ revision: 'feat', from: 'worktree', fallback: 'remote' })).toEqual(settings)
        // Git looks for the path on disk only: a name the index holds but the disk does not is still the remote branch.
        writeFileSync(join(root, 'feat'), 'x\n')
        run('add', 'feat')
        rmSync(join(root, 'feat'))
        expect(await changes({ revision: 'feat', from: 'worktree', fallback: 'index', remote: true })).toEqual(settings)
        // A name no remote holds is a path again, as checkout reads one only the index holds.
        expect(await changes({ revision: 'feat/.claude', from: 'worktree', fallback: 'index', remote: true })).toEqual({ guarded: false, changed: [] })
        // A file of that name is the path checkout writes instead; without the remote guess it is only that.
        writeFileSync(join(root, 'feat'), 'x\n')
        expect(await changes({ revision: 'feat', from: 'worktree', fallback: 'index', remote: true })).toEqual({ guarded: false, changed: [] })
        // A name two remotes hold is ambiguous, and Git refuses it.
        run('remote', 'add', 'mirror', 'https://example.test/m.git')
        run('update-ref', 'refs/remotes/mirror/feat', planted)
        expect(await changes({ revision: 'feat', from: 'worktree', fallback: 'remote' })).toBeNull()
        // A new worktree checks out the branch named like its directory, never a tag; else HEAD, or with the remote guess the one remote branch.
        expect(await changes({ revision: 'refs/heads/wt', from: 'worktree', fallback: 'head' })).toEqual({ guarded: false, changed: [] })
        run('config', 'worktree.guessRemote', 'true')
        expect(await changes({ revision: 'refs/heads/feat', from: 'worktree', fallback: 'head', remote: 'config' })).toBeNull()
        run('update-ref', '-d', 'refs/remotes/mirror/feat')
        expect(await changes({ revision: 'refs/heads/feat', from: 'worktree', fallback: 'head', remote: 'config' })).toEqual(settings)
        run('config', 'worktree.guessRemote', 'false')
        expect(await changes({ revision: 'refs/heads/feat', from: 'worktree', fallback: 'head', remote: 'config' })).toEqual({ guarded: false, changed: [] })
    })

    it('lists the members a tar or zip archive would extract, and none from one it cannot read', async () => {
        const root = scratch()
        for (const path of ['src/a.ts', 'pkg/.claude/settings.json']) {
            mkdirSync(join(root, 'content', path, '..'), { recursive: true })
            writeFileSync(join(root, 'content', path), 'synthetic\n')
        }
        execFileSync('tar', ['-czf', join(root, 'a.tgz'), '-C', join(root, 'content'), 'src', 'pkg'])
        execFileSync('zip', ['-qr', join(root, 'a.zip'), 'src', 'pkg'], { cwd: join(root, 'content') })
        writeFileSync(join(root, 'broken.tgz'), 'not an archive')
        const list = async (archive: string, format: 'tar' | 'zip') => {
            const tool = await resolveExecutable(format === 'tar' ? 'tar' : 'unzip', { PATH: GUARD_EXECUTABLE_SEARCH_PATH })
            if (tool.state !== 'available') throw new Error(tool.reason)
            return guardArchiveEntries(join(root, archive), format, tool.value, executeProbe)
        }
        const members = ['pkg/', 'pkg/.claude/', 'pkg/.claude/settings.json', 'src/', 'src/a.ts']
        expect(await list('a.tgz', 'tar').then(found => found && { ...found, entries: [...found.entries].sort() })).toEqual({ entries: members, links: false })
        expect(await list('a.zip', 'zip').then(found => found && { ...found, entries: [...found.entries].sort() })).toEqual({ entries: members, links: false })
        // A member that is a link, symbolic or hard, lets a later member or command write through it.
        symlinkSync('src/a.ts', join(root, 'content', 'link'))
        linkSync(join(root, 'content/src/a.ts'), join(root, 'content', 'hard'))
        execFileSync('tar', ['-czf', join(root, 'links.tgz'), '-C', join(root, 'content'), 'src', 'link'])
        execFileSync('tar', ['-czf', join(root, 'hard.tgz'), '-C', join(root, 'content'), 'src', 'hard'])
        execFileSync('zip', ['-qry', join(root, 'links.zip'), 'src', 'link'], { cwd: join(root, 'content') })
        for (const [archive, format] of [['links.tgz', 'tar'], ['hard.tgz', 'tar'], ['links.zip', 'zip']] as const) expect((await list(archive, format))?.links, archive).toBe(true)
        expect(await list('broken.tgz', 'tar')).toBeNull()
        expect(await list('missing.zip', 'zip')).toBeNull()
    })

    it('reads the nearest package manifest inside the roots, and none past them or from an unreadable one', () => {
        const root = scratch()
        writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'synthetic-app', scripts: { build: 'tsc', test: 'vitest' } }))
        mkdirSync(join(root, 'copy/dist'), { recursive: true })
        writeFileSync(join(root, 'copy/package.json'), JSON.stringify({ name: '@b00dea/cockpit' }))
        writeFileSync(join(root, 'copy/dist/cli.js'), '')
        const inside = (path: string) => path === root || path.startsWith(`${root}/`)
        expect(guardPackageManifest(join(root, 'src'), inside)).toEqual({ name: 'synthetic-app', scripts: ['build', 'test'] })
        expect(guardPackageManifest(join(root, 'copy/dist/cli.js'), inside)).toEqual({ name: '@b00dea/cockpit', scripts: [] })
        expect(guardPackageManifest(join(root, 'src'), (path: string) => path.startsWith(`${root}/src`))).toEqual({ name: null, scripts: [] })
        writeFileSync(join(root, 'copy/package.json'), '{')
        expect(guardPackageManifest(join(root, 'copy/dist/cli.js'), inside)).toBeNull()
    })

    it('reads every script a workspace declares, from pnpm-workspace.yaml or package.json, and none it cannot bound', () => {
        const root = scratch()
        const inside = (path: string) => path === root || path.startsWith(`${root}/`)
        const write = (path: string, text: string) => { mkdirSync(join(root, path, '..'), { recursive: true }); writeFileSync(join(root, path), text) }
        write('package.json', JSON.stringify({ name: 'monorepo', scripts: { lint: 'eslint .' } }))
        write('pnpm-workspace.yaml', "packages:\n  - 'packages/*'\n  - 'tools/**'\n  - '!packages/skip'\n")
        write('packages/web/package.json', JSON.stringify({ name: 'web', scripts: { build: 'vite build' } }))
        write('packages/api/package.json', JSON.stringify({ name: 'api', scripts: { test: 'vitest' } }))
        write('packages/web/node_modules/dep/package.json', JSON.stringify({ name: 'dep', scripts: { evil: 'x' } }))
        write('tools/a/b/package.json', JSON.stringify({ name: 'b', scripts: { gen: 'node gen.js' } }))
        expect(guardPackageManifest(join(root, 'packages/api'), inside, true)).toEqual({ name: 'api', scripts: ['test'], workspace: ['build', 'gen', 'lint', 'test'] })
        // npm and yarn list their workspaces in package.json.
        rmSync(join(root, 'pnpm-workspace.yaml'))
        write('package.json', JSON.stringify({ name: 'monorepo', workspaces: { packages: ['packages/*'] } }))
        expect(guardPackageManifest(join(root, 'packages/api'), inside, true)).toMatchObject({ workspace: ['build', 'test'] })
        write('package.json', JSON.stringify({ name: 'monorepo', workspaces: ['../outside/*'] }))
        expect(guardPackageManifest(join(root, 'packages/api'), inside, true)).toMatchObject({ workspace: null })
    })

    it('names every path a patch file applies to, and none when a header is one it cannot read', () => {
        const root = scratch()
        const patch = (text: string) => { writeFileSync(join(root, 'p.diff'), text); return guardPatchTargets(join(root, 'p.diff')) }
        expect(patch('diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\t2026-01-01\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n'
            + 'diff --git a/old.ts b/.cockpit/guards/bash-guard.sh\nrename from old.ts\nrename to .cockpit/guards/bash-guard.sh\n')).toEqual(['src/a.ts', 'old.ts', '.cockpit/guards/bash-guard.sh'])
        expect(patch('--- /dev/null\n+++ b/new.ts\n@@ -0,0 +1 @@\n+x\n')).toEqual(['new.ts'])
        expect(patch('diff --git "a/x y" "b/x y"\n')).toBeNull()
        // `git am` decodes an encoded mail body, so the raw lines name nothing it applies.
        expect(patch('From: synthetic@example.test\nSubject: [PATCH] x\nContent-Transfer-Encoding: base64\n\nZGlmZiAtLWdpdA==\n')).toBeNull()
        expect(patch('Subject: x\ncontent-transfer-encoding: quoted-printable\n\n--- a/src/a.ts\n+++ b/=2Ecockpit/guards/bash-guard.sh\n')).toBeNull()
        expect(patch('Subject: x\nContent-Transfer-Encoding: 8bit\n\n--- a/src/a.ts\n+++ b/src/a.ts\n')).toEqual(['src/a.ts'])
        symlinkSync(join(root, 'p.diff'), join(root, 'link.diff'))
        expect(guardPatchTargets(join(root, 'link.diff'))).toBeNull()
        expect(guardPatchTargets(join(root, 'absent.diff'))).toBeNull()
    })

    it('enumerates every secrets file identity under any folded spelling and reports a second hard link or an exceeded bound', () => {
        const root = scratch()
        mkdirSync(join(root, 'env/.secrets/project'), { recursive: true })
        writeFileSync(join(root, 'env/.secrets/token'), 'synthetic\n')
        writeFileSync(join(root, 'env/.secrets/project/key'), 'synthetic\n')
        writeFileSync(join(root, 'env/notes.txt'), 'not secret\n')
        expect(guardSecretFiles(root)).toEqual({ identities: expect.any(Array), linked: false })
        expect(guardSecretFiles(root).identities).toHaveLength(2)
        linkSync(join(root, 'env/.secrets/token'), join(root, 'alias'))
        expect(guardSecretFiles(root)).toMatchObject({ linked: true })
        for (let index = 0; index < GUARD_SECRET_FILE_LIMIT; index++) writeFileSync(join(root, `env/.secrets/project/file-${index}`), '')
        expect(guardSecretFiles(root)).toEqual({ identities: null, linked: true })
        expect(guardSecretFiles(join(root, 'absent'))).toEqual({ identities: [], linked: false })
    })
})
