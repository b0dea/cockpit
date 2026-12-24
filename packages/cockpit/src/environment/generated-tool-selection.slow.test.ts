import { createHash } from 'node:crypto'
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { checkGeneratedEnvironment, syncGeneratedEnvironment } from '../generated-environment/command.js'
import { HARNESS_REGISTRY, type SurfaceTarget } from '../surfaces/harness-registry.js'

const fixture = resolve('fixtures/registries/generated-environment.toml')
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const roots: string[] = []

afterEach(async () => {
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function consumer(tools: readonly SurfaceTarget[]): Promise<{ root: string; configPath: string }> {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'cockpit-tool-selection-')))
    roots.push(root)
    const configPath = join(root, 'cockpit.toml')
    await writeFile(configPath, `${(await readFile(fixture, 'utf8')).replace(
        'name = "generated-environment"', 'name = "generated-environment"\nsiblings_root = "."',
    )}\n[surfaces]\ntools = ${JSON.stringify(tools)}\n`)
    await mkdir(join(root, 'app'), { recursive: true })
    await mkdir(join(root, 'fixtures'), { recursive: true })
    await writeFile(join(root, 'fixtures/personas.json'), '[{"id":"first"}]\n')
    return { root, configPath }
}

// The directories only one tool reads; AGENTS.md, .cockpit/ and the environment files are shared.
const TOOL_DIRECTORIES: Readonly<Record<SurfaceTarget, readonly string[]>> = {
    claudecode: ['.claude/', 'CLAUDE.md', '.mcp.json'],
    codexcli: ['.codex/', '.agents/'],
    opencode: ['.opencode/', 'opencode.jsonc'],
}
const owner = (path: string) => (Object.keys(TOOL_DIRECTORIES) as SurfaceTarget[])
    .filter(target => TOOL_DIRECTORIES[target].some(prefix => prefix.endsWith('/') ? path.startsWith(prefix) : path === prefix))

describe('tool selection', () => {
    it.each(['claudecode', 'codexcli', 'opencode'] as const)('renders and checks only %s when it is the one listed tool', async tool => {
        const { configPath } = await consumer([tool])
        const synced = await syncGeneratedEnvironment({ configPath })
        expect(synced, JSON.stringify(synced.diagnostics)).toMatchObject({ kind: 'complete' })
        if (synced.kind !== 'complete') return
        const paths = synced.result.paths
        expect(paths.flatMap(owner).filter(target => target !== tool)).toEqual([])
        expect(paths).toContain('AGENTS.md')
        expect(paths).toContain(`${HARNESS_REGISTRY.find(row => row.target === tool)!.outputs.skills}/cockpit-setup/SKILL.md`)
        expect(paths.includes('CLAUDE.md')).toBe(tool === 'claudecode')
        expect(synced.diagnostics.filter(row => row.target !== undefined && owner(row.target.replace(/^[a-z]+:/, '')).some(target => target !== tool)))
            .toEqual([])
        expect(await checkGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'complete' })
    }, 120_000)

    it('removes the files of a tool taken off the list, and those an earlier release wrote for a tool cockpit no longer sets up', async () => {
        const { root, configPath } = await consumer(['claudecode', 'codexcli'])
        const first = await syncGeneratedEnvironment({ configPath })
        expect(first, JSON.stringify(first.diagnostics)).toMatchObject({ kind: 'complete' })
        if (first.kind !== 'complete') return
        const retired = '.cursor/skills/cockpit-setup/SKILL.md'
        const bytes = 'Written by an earlier release.\n'
        await mkdir(join(root, '.cursor/skills/cockpit-setup'), { recursive: true })
        await writeFile(join(root, retired), bytes)
        const ledger = join(root, '.cockpit/generated-environment-ownership.json')
        const { integrity: _integrity, ...payload } = JSON.parse(await readFile(ledger, 'utf8'))
        payload.entries = [...payload.entries, { kind: 'file', path: retired, harnesses: ['cursor'], scope: 'always', capability: 'instructed',
            writer: 'cockpit', schemaVersion: 1, ownership: 'whole-file', sha256: digest(bytes) }]
            .sort((left, right) => left.path < right.path ? -1 : 1)
        await writeFile(ledger, JSON.stringify({ ...payload, integrity: digest(JSON.stringify(payload)) }))
        await writeFile(configPath, (await readFile(configPath, 'utf8')).replace('["claudecode","codexcli"]', '["claudecode"]'))

        const stale = [...first.result.paths.filter(path => owner(path).includes('codexcli')), retired]
        expect(stale.length).toBeGreaterThan(1)
        // `cockpit sync` gives this approval itself; a caller that does not is refused.
        expect(await syncGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'refusal',
            diagnostics: [expect.objectContaining({ code: 'GENERATED_STALE_APPROVAL_REQUIRED' })] })
        const synced = await syncGeneratedEnvironment({ configPath }, {
            authorizeStaleRemoval: async request => ({ format: 'cockpit-stale-removal-approval/v1', digest: request.digest }) })
        expect(synced, JSON.stringify(synced.diagnostics)).toMatchObject({ kind: 'complete' })
        for (const path of stale) await expect(access(join(root, path)), path).rejects.toMatchObject({ code: 'ENOENT' })
        expect(await checkGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'complete' })
    }, 120_000)
})
