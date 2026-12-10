import { spawnSync } from 'node:child_process'
import { constants, copyFileSync, mkdirSync, rmSync, symlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterAll, expect, it } from 'vitest'
import { createProduct, explain, JOURNEY_TIMEOUT, type Product, removeScratch, type Run } from '../test-support/journey/harness.js'

afterAll(removeScratch)

const PACKAGE_LAUNCHER = './node_modules/@b00dea/cockpit/bin/cockpit.mjs'

// What a person or CI sees: the exit code and the diagnostic codes, not paths that name the launcher.
const outcome = (run: Run) => ({ status: run.status, codes: run.json?.diagnostics?.map((row) => `${row.severity} ${row.code}`).sort() })

// Claude Code runs the PreToolUse hook sync wrote, with the tool call as JSON on stdin; a refusal
// comes back as a permissionDecision, and silence with exit 0 lets the call run.
function guardDecision(product: Product, command: string, path: string): string {
    const hook = JSON.parse(product.read('.claude/settings.json')).hooks.PreToolUse[0].hooks[0].command
    const result = spawnSync('/bin/sh', ['-c', hook], {
        cwd: product.root, env: { ...product.env, PATH: path, CLAUDE_PROJECT_DIR: product.root }, encoding: 'utf8',
        input: JSON.stringify({ session_id: 'journey', hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: product.root, tool_input: { command } }),
    })
    if (result.status !== 0) return `exit ${result.status}: ${result.stderr}`
    return result.stdout === '' ? 'allow' : JSON.parse(result.stdout).hookSpecificOutput.permissionDecision
}

it('behaves the same through every documented launcher, any Node binary and under the guard', () => {
    const shop = createProduct('npm')
    // The terminal finds Node through a package manager's link, which an upgrade points at a new
    // install before it removes the old one.
    const brew = join(shop.root, '..', 'brew')
    const installNode = (version: string) => {
        const path = join(brew, 'Cellar', version, 'bin', 'node')
        mkdirSync(dirname(path), { recursive: true })
        copyFileSync(process.execPath, path, constants.COPYFILE_FICLONE)
        return path
    }
    const linkedNode = join(brew, 'bin', 'node')
    mkdirSync(dirname(linkedNode), { recursive: true })
    symlinkSync(installNode('a'), linkedNode)
    shop.env.PATH = `${dirname(linkedNode)}:${shop.env.PATH}`
    const sync = shop.cockpit(['sync'])
    expect(sync.status, explain(sync)).toBe(0)
    // A second Node binary first on the agent tool's PATH, as when the terminal that ran sync uses one
    // Node and the agent tool another; the guard admits a `node` the agent's PATH names.
    const otherBin = join(shop.root, '..', 'agent-bin')
    const otherNode = join(otherBin, 'node')
    mkdirSync(otherBin)
    copyFileSync(process.execPath, otherNode, constants.COPYFILE_FICLONE)
    const agentPath = `${otherBin}:${dirname(process.execPath)}:${shop.env.PATH}`
    const launchers = [
        ['./node_modules/.bin/cockpit'],
        ['node', PACKAGE_LAUNCHER],
        [process.execPath, PACKAGE_LAUNCHER],
        [otherNode, PACKAGE_LAUNCHER],
    ]
    const expected = outcome(shop.cockpit(['check']))
    expect(expected.status).toBe(0)
    for (const launcher of launchers) {
        expect(outcome(shop.cockpit(['check'], { launcher })), launcher.join(' ')).toEqual(expected)
        const dryRun = shop.cockpit(['sync', '--dry-run'], { launcher })
        expect(dryRun.status, `${launcher.join(' ')}: ${explain(dryRun)}`).toBe(0)
        expect(guardDecision(shop, `${launcher.join(' ')} sync --config cockpit.toml --dry-run`, agentPath), launcher.join(' ')).toBe('allow')
    }
    // The control: the same hook refuses what it must, so `allow` above is a judgement, not silence.
    expect(guardDecision(shop, 'git push --force origin main', agentPath)).toBe('deny')
    // A package manager's spelling is refused with the spelling to use, whatever the command, and so is changing
    // the installed package outside `cockpit upgrade`.
    for (const spelling of ['pnpm exec cockpit', 'npx cockpit', 'yarn cockpit', 'npm exec cockpit --', 'npm run cockpit:sync --']) {
        expect(guardDecision(shop, `${spelling} check --config cockpit.toml`, agentPath), spelling).toBe('deny')
    }
    for (const install of ['npm i -D @b00dea/cockpit@9.9.9', 'npm uninstall @b00dea/cockpit']) expect(guardDecision(shop, install, agentPath), install).toBe('deny')
    // Process substitution stands a descriptor where a file name goes; no file is behind it to inspect.
    mkdirSync(join(shop.root, 'src'), { recursive: true })
    expect(guardDecision(shop, 'diff <(ls) <(ls src)', agentPath)).toBe('allow')
    // A stash made and popped in one call does not exist yet when the hook looks.
    expect(guardDecision(shop, 'git stash && git stash pop', agentPath)).toBe('allow')
    // The hook runs the Node sync recorded before any check of its own, so a Node upgrade that re-points the link holds
    // every call until a person syncs with the new one: the same link re-pointed by an agent ran its code as the guard.
    const upgraded = installNode('b')
    rmSync(join(brew, 'Cellar', 'a'), { recursive: true })
    rmSync(linkedNode)
    symlinkSync(upgraded, linkedNode)
    expect(guardDecision(shop, `${PACKAGE_LAUNCHER} sync --config cockpit.toml --dry-run`, agentPath)).toContain('changed since sync recorded it')
    const resynced = shop.cockpit(['sync'])
    expect(resynced.status, explain(resynced)).toBe(0)
    expect(guardDecision(shop, `${PACKAGE_LAUNCHER} sync --config cockpit.toml --dry-run`, agentPath)).toBe('allow')
    expect(guardDecision(shop, 'git push --force origin main', agentPath)).toBe('deny')
}, JOURNEY_TIMEOUT)

it('runs under pnpm\'s layout, through its shim and through the package path', () => {
    const shop = createProduct('pnpm', { layout: 'pnpm' })
    const sync = shop.cockpit(['sync'])
    expect(sync.status, explain(sync)).toBe(0)
    for (const launcher of [['./node_modules/.bin/cockpit'], [PACKAGE_LAUNCHER]]) {
        const check = shop.cockpit(['check'], { launcher })
        expect(check.status, `${launcher.join(' ')}: ${explain(check)}`).toBe(0)
    }
}, JOURNEY_TIMEOUT)
