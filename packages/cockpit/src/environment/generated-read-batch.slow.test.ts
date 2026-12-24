import { appendFile, lstat, readFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { executeProbe } from '../environment-exec/execute.js'
import { syncGeneratedEnvironment } from '../generated-environment/command.js'
import { nodeAuthority, readAnchoredBatches } from '../generated-environment/transaction.js'

const roots: string[] = []

afterEach(async () => {
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})
const fixture = resolve('fixtures/registries/generated-environment.toml')

describe('generated application authenticated read batching', () => {
    async function deepSources() {
        const root = await realpath(await mkdtemp(join(tmpdir(), 'cb-')))
        roots.push(root)
        const configPath = join(root, 'cockpit.toml')
        const directory = Array.from({ length: 450 }, () => 'd').join('/')
        await mkdir(join(root, 'app', directory), { recursive: true })
        await mkdir(join(root, 'fixtures'), { recursive: true })
        await writeFile(join(root, 'fixtures/personas.json'), '[{"id":"first"}]\n')
        const sources = Array.from({ length: 16 }, (_, index) => {
            const bytes = JSON.stringify({ mcpServers: { [`server-${index}`]: { command: '/usr/bin/true' } } }) + '\n'
            return { path: `${directory}/${index}.json`, bytes, maxBytes: Buffer.byteLength(bytes) }
        })
        for (const source of sources) await writeFile(join(root, 'app', source.path), source.bytes)
        const declaration = (await readFile(fixture, 'utf8')).replace(
            'name = "generated-environment"', 'name = "generated-environment"\nsiblings_root = "."',
        ) + `\n[sibling.derives]\nmcp_sources = [${sources.map(source =>
            `{ path = ${JSON.stringify(source.path)} }`,
        ).join(',')}]\n`
        await writeFile(configPath, declaration)
        return { root, configPath, sources }
    }

    async function exerciseLargePrivateReceipt(fixture: Awaited<ReturnType<typeof deepSources>>, tamper: boolean) {
        const node = await nodeAuthority()
        if (!node) throw new Error('Node authority unavailable')
        const receipts: number[] = []
        const batchSizes: number[] = []
        let changed = false
        // Normal MCP revalidation splits four 16 MiB rows per batch. Exact source bounds keep
        // these 16 rows together so receipt size does not depend on device or inode width.
        const result = await readAnchoredBatches(join(fixture.root, 'app'), fixture.sources.map(source => ({
            path: source.path, maxBytes: source.maxBytes, action: 'read-file' as const,
        })), node, {
            execute: async step => {
                const outcome = await executeProbe(step)
                if (step.labels.action === 'read-batch' && outcome.kind === 'complete') {
                    const request = JSON.parse(step.argv[3]!) as { entries: unknown[]; receiptOutput: string }
                    const receiptBytes = (await readFile(request.receiptOutput)).length
                    batchSizes.push(request.entries.length)
                    receipts.push(receiptBytes)
                    if (tamper && receiptBytes > 65_536) {
                        await writeFile(request.receiptOutput, '{}\n')
                        changed = true
                    }
                }
                return outcome
            },
        })
        return { result, receipts, batchSizes, changed }
    }

    it('authenticates a private batch receipt larger than the process frame', async () => {
        const fixture = await deepSources()
        const batch = await exerciseLargePrivateReceipt(fixture, false)
        expect(batch.result).toMatchObject({ kind: 'complete', results: expect.any(Array) })
        expect(batch.batchSizes).toEqual([16])
        expect(batch.receipts).toHaveLength(1)
        expect(batch.receipts[0]).toBeGreaterThan(65_536)
        const synchronized = await syncGeneratedEnvironment({ configPath: fixture.configPath, dryRun: true })
        expect(synchronized, JSON.stringify(synchronized)).toMatchObject({ kind: 'complete', result: { dryRun: true } })
    })

    it('refuses a private batch receipt changed after authenticated execution', async () => {
        const fixture = await deepSources()
        const batch = await exerciseLargePrivateReceipt(fixture, true)
        expect(batch.batchSizes).toEqual([16])
        expect(batch.receipts).toHaveLength(1)
        expect(batch.receipts[0]).toBeGreaterThan(65_536)
        expect(batch.changed).toBe(true)
        expect(batch.result).toBeUndefined()

        // Preparation reads the ledger it is about to render from in the same request list as the declared
        // sources, ledger first. A receipt that cannot be authenticated names no row, so the refusal must
        // name the batch, not claim the ledger or any one source changed.
        let changed = false
        const ledger = '.cockpit/generated-environment-ownership.json'
        const sourcePaths = new Set(fixture.sources.map(source => source.path))
        const result = await syncGeneratedEnvironment({ configPath: fixture.configPath, dryRun: true }, {
            execute: async step => {
                const outcome = await executeProbe(step)
                if (!changed && step.labels.action === 'read-batch' && outcome.kind === 'complete') {
                    const request = JSON.parse(step.argv[3]!) as {
                        entries: Array<{ segments: string[]; name: string }>
                        receiptOutput?: string
                    }
                    const paths = request.entries.map(entry => [...entry.segments, entry.name].join('/'))
                    if (request.receiptOutput && paths[0] === ledger && paths.some(path => sourcePaths.has(path))) {
                        await writeFile(request.receiptOutput, '{}\n')
                        changed = true
                    }
                }
                return outcome
            },
        })
        expect(changed).toBe(true)
        expect(result).toMatchObject({ kind: 'refusal', diagnostics: [expect.objectContaining({
            code: 'GENERATED_READ_FAILED', target: 'generated-environment',
        })] })
    })

    it.each(['missing', 'changed'])('authenticates collection source %s on revalidation', async fault => {
        const { configPath } = await deepSources()
        let seen = 0
        let faulted = false
        const result = await syncGeneratedEnvironment({ configPath, dryRun: true }, {
            execute: async step => {
                if (step.labels.action === 'read-batch') {
                    const request = JSON.parse(step.argv[3]!) as { entries: Array<{ segments: string[]; name: string; output: string }> }
                    const collection = request.entries.find(entry => [...entry.segments, entry.name].join('/') === 'skills/collection.json')
                    if (collection && ++seen === 2) {
                        faulted = true
                        if (fault === 'missing') return executeProbe({ ...step, argv: [step.argv[0], ...step.argv.slice(1).map((value, index) => index === 2
                            ? JSON.stringify({ ...request, entries: request.entries.map(entry => entry === collection ? { ...entry, name: 'missing-collection.json' } : entry) }) : value)] })
                        const outcome = await executeProbe(step)
                        await writeFile(collection.output, '{}\n')
                        return outcome
                    }
                }
                return executeProbe(step)
            },
        })
        expect(faulted).toBe(true)
        expect(seen).toBe(2)
        expect(result).toMatchObject({ kind: 'refusal', diagnostics: [expect.objectContaining({ code: 'GENERATED_SOURCE_CHANGED' })] })
    })

    it('observes absent outputs and current sources through bounded authenticated batches', async () => {
        const root = await realpath(await mkdtemp(join(tmpdir(), 'cockpit-generated-read-batch-')))
        roots.push(root)
        const configPath = join(root, 'cockpit.toml')
        // Each declared server gets a wrapper file, so the surface inventory outgrows one 64-entry batch.
        const servers = Array.from({ length: 24 }, (_value, index) => `synthetic-${index}`)
        const declaration = (await readFile(fixture, 'utf8')).replace(
            'name = "generated-environment"', 'name = "generated-environment"\nsiblings_root = "."',
        ).replace('purpose = "Synthetic application"', 'purpose = "Synthetic application"\nderives = { mcp_sources = [{ path = ".mcp.json" }] }')
        await writeFile(configPath, declaration)
        await mkdir(join(root, 'app'), { recursive: true })
        await writeFile(join(root, 'app/.mcp.json'), JSON.stringify({ mcpServers: Object.fromEntries(servers.map(name => [name, { command: '/usr/bin/true' }])) }))
        await mkdir(join(root, 'fixtures'), { recursive: true })
        await writeFile(join(root, 'fixtures/personas.json'), '[{"id":"first"}]\n')

        const batches: Array<{
            nonce: string
            entries: Array<{
                nonce: string
                action: string
                segments: string[]
                name: string
                maxBytes: number
                output: string
            }>
        }> = []
        const surfaceAssets = new Set([
            'agents/evaluator.agent.md',
            'skills/collection.json',
            'skills/cockpit-setup.skill.md',
            'skills/cockpit-explain.skill.md',
            'skills/cockpit-fix.skill.md',
            'skills/cockpit-work.skill.md',
            'skills/procedures/setup.md',
            'skills/procedures/explain.md',
            'skills/procedures/fix.md',
            'skills/procedures/work.md',
            'references/test-data-and-personas.md',
            'guards/bash-guard.sh',
            'skills/cockpit-browser.skill.md',
            'references/browser.md',
            'references/testing-tiers.md',
        ])
        const individualSurfaceAssets: string[] = []
        const result = await syncGeneratedEnvironment({ configPath }, {
            execute: async (step) => {
                if (step.labels.action === 'read-batch') batches.push(JSON.parse(step.argv[3]!))
                if (step.labels.action === 'read-file') {
                    const request = JSON.parse(step.argv[3]!) as { segments: string[]; name: string }
                    const path = [...request.segments, request.name].join('/')
                    if (surfaceAssets.has(path)) individualSurfaceAssets.push(path)
                }
                return executeProbe(step)
            },
        })

        expect(result, JSON.stringify(result)).toMatchObject({ kind: 'complete' })
        const entries = batches.flatMap(batch => batch.entries)
        expect(batches.length).toBeGreaterThan(0)
        expect(entries.length).toBeGreaterThan(batches.length)
        expect(entries.some(entry => entry.action === 'read-entry')).toBe(true)
        expect(entries.some(entry => entry.action === 'read-file')).toBe(true)
        if (result.kind !== 'complete') return
        const environmentPaths = new Set([
            'app/.env.example',
            'compose.generated.yml',
            'docs/cockpit/environment-decisions.md',
            'env/.secrets/.gitignore',
            'fixtures/personas.generated.ts',
        ])
        const surfacePaths = new Set(result.result.paths.filter(path => !environmentPaths.has(path)))
        const skills = ['cockpit-setup', 'cockpit-explain', 'cockpit-fix', 'cockpit-work']
        const wrappers = [...surfacePaths].filter(path => /^\.cockpit\/mcp\/[a-f0-9]{64}\.sh$/.test(path))
        expect(wrappers).toHaveLength(servers.length)
        const skillRoots = ['.agents/skills', '.claude/skills', '.opencode/skills']
        const expectedSurfacePaths = [
            ...skillRoots.flatMap(prefix => [
                ...skills.flatMap(name => [`${prefix}/${name}/SKILL.md`, `${prefix}/${name}/procedures/${name.slice('cockpit-'.length)}.md`]),
                `${prefix}/cockpit-setup/references/test-data-and-personas.md`,
            ]),
            ...skills.map(name => `.agents/skills/${name}/agents/openai.yaml`),
            '.claude/agents/evaluator.md', '.codex/agents/evaluator.toml', '.opencode/agents/evaluator.md',
            ...wrappers, '.mcp.json',
            '.claude/settings.json', '.cockpit/guards/bash-guard.sh', '.codex/config.toml', '.codex/hooks.json',
            '.opencode/plugin/cockpit-guards.js',
            'AGENTS.md', 'CLAUDE.md', 'opencode.jsonc',
        ].sort()
        expect([...surfacePaths].sort()).toEqual(expectedSurfacePaths)
        // One observation reads the ledger, then every surface at its allocation hint, absent outputs at 1:
        // a full batch of 64 entries, and the rest in the next.
        const ledger = '.cockpit/generated-environment-ownership.json'
        const observationStart = batches.findIndex(batch => batch.entries[0]
            && [...batch.entries[0].segments, batch.entries[0].name].join('/') === ledger
            && batch.entries.slice(1).every(entry => entry.action === 'read-entry' && entry.maxBytes === 1))
        expect(observationStart).toBeGreaterThanOrEqual(0)
        const observation = batches[observationStart]!
        expect(observation.entries.length).toBe(64)
        const observedSurfaceEntries = observation.entries.slice(1).filter(entry => surfacePaths.has([...entry.segments, entry.name].join('/'))
            || [...entry.segments, entry.name].join('/') === 'opencode.json')
        const remainder = batches[observationStart + 1]?.entries ?? []
        const observed = [...observedSurfaceEntries, ...remainder]
        expect(observed.map(entry => [...entry.segments, entry.name].join('/')).sort()).toEqual([...expectedSurfacePaths, 'opencode.json'].sort())
        expect(observed.every(entry => entry.action === 'read-entry' && entry.maxBytes === 1)).toBe(true)
        // The shipped assets are always read together, once while preparing and once at each of the
        // three currentness checkpoints, and never one by one.
        const surfaceAssetBatches = batches.filter(batch => [...surfaceAssets].every(path =>
            batch.entries.some(entry => [...entry.segments, entry.name].join('/') === path)))
        expect(surfaceAssetBatches).toHaveLength(4)
        expect(batches.filter(batch => batch.entries.some(entry => surfaceAssets.has([...entry.segments, entry.name].join('/'))))).toHaveLength(4)
        expect(individualSurfaceAssets).toEqual([])
        for (const batch of batches) {
            expect(batch.nonce).toMatch(/^[a-f0-9]{32}$/)
            expect(batch.entries.length).toBeGreaterThan(0)
            expect(batch.entries.length).toBeLessThanOrEqual(64)
            expect(batch.entries.reduce((total, entry) => total + entry.maxBytes, 0)).toBeLessThanOrEqual(67_108_864)
            expect(new Set(batch.entries.map(entry => entry.nonce)).size).toBe(batch.entries.length)
            expect(new Set(batch.entries.map(entry => `${entry.segments.join('/')}\0${entry.name}`)).size).toBe(batch.entries.length)
            expect(new Set(batch.entries.map(entry => entry.output)).size).toBe(batch.entries.length)
        }
    })

    it('refuses a surface file that grows beyond its allocation hint without retrying', async () => {
        const root = await realpath(await mkdtemp(join(tmpdir(), 'cockpit-generated-read-growth-')))
        roots.push(root)
        const configPath = join(root, 'cockpit.toml')
        const declaration = (await readFile(fixture, 'utf8')).replace(
            'name = "generated-environment"', 'name = "generated-environment"\nsiblings_root = "."',
        )
        await writeFile(configPath, declaration)
        await mkdir(join(root, 'app'), { recursive: true })
        await mkdir(join(root, 'fixtures'), { recursive: true })
        await writeFile(join(root, 'fixtures/personas.json'), '[{"id":"first"}]\n')
        const initial = await syncGeneratedEnvironment({ configPath })
        expect(initial.kind).toBe('complete')
        if (initial.kind !== 'complete') return

        const environmentPaths = new Set([
            'app/.env.example',
            'compose.generated.yml',
            'docs/cockpit/environment-decisions.md',
            'fixtures/personas.generated.ts',
        ])
        const surfacePaths = new Set(initial.result.paths.filter(path => !environmentPaths.has(path)))
        let changed = false
        let targetAttempts = 0
        const result = await syncGeneratedEnvironment({ configPath }, {
            execute: async step => {
                if (step.labels.action === 'read-batch') {
                    const request = JSON.parse(step.argv[3]!) as {
                        entries: Array<{ action: string; segments: string[]; name: string; maxBytes: number }>
                    }
                    // An allocation hint is the target's size when it was observed; a bounded input read of a
                    // surface path, such as the existing Claude guide read before rendering, is not one.
                    const sizes = await Promise.all(request.entries.map(entry => lstat(join(root, ...entry.segments, entry.name))
                        .then(status => status.size, () => 0)))
                    const row = request.entries.find((entry, index) => entry.action === 'read-entry'
                        && surfacePaths.has([...entry.segments, entry.name].join('/'))
                        && entry.maxBytes === Math.max(1, sizes[index]!))
                    if (row) {
                        targetAttempts += 1
                        if (!changed) {
                            await appendFile(join(root, ...row.segments, row.name), '\n')
                            changed = true
                        }
                    }
                }
                return executeProbe(step)
            },
        })

        expect(changed).toBe(true)
        expect(targetAttempts).toBe(1)
        expect(result).toMatchObject({ kind: 'refusal', diagnostics: [expect.objectContaining({
            code: 'SURFACE_STATE_CONFLICT', target: 'surfaces',
        })] })
    })
})
