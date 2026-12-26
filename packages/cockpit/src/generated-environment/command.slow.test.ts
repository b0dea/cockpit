import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { readFile, readdir, rm, stat, symlink, writeFile, mkdir, rename, realpath, lstat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdtemp } from 'node:fs/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { observeConfigSource } from '../config/load.js'
import { executeProbe } from '../environment-exec/execute.js'
import type { ExecutionStep } from '../environment/contract.js'
import { bootstrapHolderId, checkoutId } from '../environment/identity.js'
import { selectBootstrapStateRoot, transactState, type BootstrapStateRecord } from '../environment/state.js'
import { type GeneratedEnvironmentCommandAdapters } from '../environment/generated-application/shared.js'
import { applyGeneratedEnvironmentRepair, applySelectedBootstrapSurface, checkGeneratedEnvironment, prepareGeneratedEnvironmentCurrentness,
    prepareSelectedBootstrapSurface, syncGeneratedEnvironment } from './command.js'
import * as publicationTransaction from './transaction.js'
import * as generatedCommands from './command.js'
import { installedPackageMetadata } from '../package-metadata.js'

import { createGeneratedCommandFixture, stagedPublicationInputs } from '../../test-support/generated-fixtures.js'
import { stubComposeTopology } from '../../test-support/compose-topology-docker.js'

const { roots, cleanup, canonicalOutputRead, publicationGroups, consumer, composeConsumer, surfaceConsumer, digest,
    staleRemovalAuthority, bytes } = createGeneratedCommandFixture()
afterEach(cleanup)

// A newly guarded host changes the generated guide, so sync has a publication to prepare without
// any other declaration change.
async function guardAnotherHost(configPath: string) {
    const declaration = await readFile(configPath, 'utf8')
    const guarded = declaration.replace('vendor_endpoint_hosts = [ "api.vendor.example.test" ]',
        'vendor_endpoint_hosts = [ "api.vendor.example.test", "second.vendor.example.test" ]')
    if (guarded === declaration) throw new Error('the fixture names no vendor host to extend')
    await writeFile(configPath, guarded)
}

describe('public generated repair', () => {
    it('previews and explicitly applies identical changes through each exact prepared plan once', async () => {
        const { root, configPath, services } = await composeConsumer('public-repair')
        await stubComposeTopology(services)
        const admit = vi.spyOn(publicationTransaction, 'admitPublicationPlan')
        const run = vi.spyOn(publicationTransaction, 'runPublicationPlan')
        try {
            const preview = await prepareGeneratedEnvironmentCurrentness({ configPath })
            expect(preview.repairAuthority).toBeDefined()
            if (!preview.repairAuthority) throw new Error('public repair authority was not issued')
            expect(run).not.toHaveBeenCalled()
            expect(await applyGeneratedEnvironmentRepair({ ...preview.repairAuthority }))
                .toMatchObject({ kind: 'refusal', diagnostics: [expect.objectContaining({ code: 'GENERATED_PUBLICATION_FAILED' })] })
            expect(run).not.toHaveBeenCalled()
            const first = await admit.mock.results[0]!.value
            if (first.kind !== 'complete') throw new Error('public repair plan was not admitted')
            const dry = await applyGeneratedEnvironmentRepair(preview.repairAuthority, { dryRun: true })
            expect(dry).toMatchObject({ kind: 'complete', result: { dryRun: true, changes: preview.changes } })
            expect(run.mock.calls[0]![0]).toBe(first.plan)
            expect(admit).toHaveBeenCalledTimes(1)
            await expect(lstat(join(root, 'compose.cockpit.yml'))).rejects.toMatchObject({ code: 'ENOENT' })
            await expect(lstat(join(root, '.cockpit/generated-environment-ownership.json'))).rejects.toMatchObject({ code: 'ENOENT' })
            const repeated = await applyGeneratedEnvironmentRepair(preview.repairAuthority)
            expect(repeated).toMatchObject({ kind: 'refusal', diagnostics: [expect.objectContaining({ code: 'GENERATED_PUBLICATION_FAILED' })] })
            expect(run).toHaveBeenCalledTimes(1)

            const actual = await prepareGeneratedEnvironmentCurrentness({ configPath })
            expect(actual.changes).toEqual(preview.changes)
            if (!actual.repairAuthority) throw new Error('explicit apply authority was not issued')
            const second = await admit.mock.results[1]!.value
            if (second.kind !== 'complete') throw new Error('explicit apply plan was not admitted')
            const applied = await applyGeneratedEnvironmentRepair(actual.repairAuthority)
            expect(applied, JSON.stringify(applied.diagnostics)).toMatchObject({ kind: 'complete', result: { dryRun: false, changes: preview.changes } })
            expect(run.mock.calls[1]![0]).toBe(second.plan)
            expect(admit).toHaveBeenCalledTimes(2)
            expect(run).toHaveBeenCalledTimes(2)
            expect(await checkGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'complete' })
            expect(run).toHaveBeenCalledTimes(2)
        } finally {
            admit.mockRestore()
            run.mockRestore()
        }
    }, 120_000)

})


it('prepares canonical currentness with genuine producer facts and no wall-clock field', async () => {
    const { root, configPath } = await composeConsumer('producer-currentness')
    const first = '2026-10-22T12:00:00.000Z'
    const later = '2026-10-23T12:00:00.000Z'
    expect(await syncGeneratedEnvironment({ configPath }, { now: () => first })).toMatchObject({ kind: 'complete' })
    const before = await readFile(join(root, '.cockpit/generated-environment-ownership.json'), 'utf8')
    expect(JSON.parse(before)).toMatchObject({ format: 'cockpit-generated-ownership/v3' })
    expect(JSON.parse(before).producer).toEqual({ package: installedPackageMetadata.name, version: installedPackageMetadata.version,
        sourceRevision: installedPackageMetadata.cockpitSourceRevision })
    const admission = vi.spyOn(publicationTransaction, 'admitPublicationPlan')
    try {
        const outputPaths = ['compose.cockpit.yml']
        const canonicalReads: { action: string; entries: { path: string; maxBytes: number; action: string }[] }[] = []
        const current = await prepareGeneratedEnvironmentCurrentness({ configPath }, {
            now: () => later,
            execute: async step => {
                const read = canonicalOutputRead(step, root, outputPaths)
                if (read) canonicalReads.push(read)
                return executeProbe(step)
            },
        })
        expect(current.outcome).toMatchObject({ kind: 'complete', result: { action: 'check' } })
        expect(current.changes).toEqual([])
        expect(current.storedProducer).toEqual(JSON.parse(before).producer)
        expect(admission).toHaveBeenCalledTimes(1)
        expect(await readFile(join(root, '.cockpit/generated-environment-ownership.json'), 'utf8')).toBe(before)
        expect(canonicalReads).toEqual([{ action: 'read-file', entries: outputPaths.map(path => ({ path, maxBytes: 16_777_216, action: 'read-file' })) }])
    } finally { admission.mockRestore() }
})

it('keeps the committed ownership manifest byte-identical during a later no-op sync', async () => {
    const { root, configPath } = await composeConsumer('producer-currentness-noop')
    const first = '2026-10-22T12:00:00.000Z'
    const later = '2026-10-23T12:00:00.000Z'
    expect(await syncGeneratedEnvironment({ configPath }, { now: () => first })).toMatchObject({ kind: 'complete' })
    const before = await readFile(join(root, '.cockpit/generated-environment-ownership.json'), 'utf8')
    const outputPaths = ['compose.cockpit.yml']
    const canonicalReads: { action: string; entries: { path: string; maxBytes: number; action: string }[] }[] = []
    expect(await syncGeneratedEnvironment({ configPath }, {
        now: () => later,
        execute: async step => {
            const read = canonicalOutputRead(step, root, outputPaths)
            if (read) canonicalReads.push(read)
            return executeProbe(step)
        },
    })).toMatchObject({ kind: 'complete', result: { changes: [] } })
    expect(await readFile(join(root, '.cockpit/generated-environment-ownership.json'), 'utf8')).toBe(before)
    expect(canonicalReads).toHaveLength(1)
})

it('records a changed producer identity as the actual installed producer', async () => {
    const { root, configPath } = await composeConsumer('producer-migration')
    expect(await syncGeneratedEnvironment({ configPath }, { now: () => '2026-10-22T12:00:00.000Z' })).toMatchObject({ kind: 'complete' })
    const path = join(root, '.cockpit/generated-environment-ownership.json')
    const prior = JSON.parse(await readFile(path, 'utf8'))
    delete prior.integrity
    prior.producer.version = '0.0.0-previous'
    await writeFile(path, `${JSON.stringify({ ...prior, integrity: createHash('sha256').update(JSON.stringify(prior)).digest('hex') }, null, 2)}\n`)
    const current = await prepareGeneratedEnvironmentCurrentness({ configPath }, { now: () => '2026-10-23T12:00:00.000Z' })
    expect(current.storedProducer).toEqual(prior.producer)
    expect(current.changes).toEqual([{ operation: 'write', path: '.cockpit/generated-environment-ownership.json' }])
    const outputPaths = ['compose.cockpit.yml']
    const canonicalReads: { action: string; entries: { path: string; maxBytes: number; action: string }[]; afterPublication: boolean }[] = []
    let published = false
    expect(await syncGeneratedEnvironment({ configPath }, {
        now: () => '2026-10-23T12:00:00.000Z',
        execute: async step => {
            const read = canonicalOutputRead(step, root, outputPaths)
            if (read) canonicalReads.push({ ...read, afterPublication: published })
            const result = await executeProbe(step)
            if (step.cwd === root && publicationGroups(step, 'publish').length > 0) published = true
            return result
        },
    })).toMatchObject({ kind: 'complete' })
    expect(JSON.parse(await readFile(path, 'utf8')).producer).toEqual({ package: installedPackageMetadata.name,
        version: installedPackageMetadata.version, sourceRevision: installedPackageMetadata.cockpitSourceRevision })
    expect(canonicalReads).toHaveLength(1)
    expect(canonicalReads).toEqual([{ action: 'read-file', entries: outputPaths.map(path => ({ path, maxBytes: 16_777_216, action: 'read-file' })), afterPublication: true }])
}, 120_000)


// Every anchored read and publication step starts a Node process, the main cost of a sync. Reads that
// share a moment share a process, so these counts stay small; a rise means some read went back to
// running on its own.
it('starts a bounded number of filesystem helpers for each sync and check', async () => {
    const { configPath, services } = await composeConsumer('helper-count')
    await stubComposeTopology(services)
    let helpers = 0
    const execute = async (step: ExecutionStep) => {
        if (step.id.startsWith('generated-filesystem-')) helpers += 1
        return executeProbe(step)
    }
    const counted = async (run: () => Promise<{ kind: string }>) => {
        helpers = 0
        expect(await run()).toMatchObject({ kind: 'complete' })
        return helpers
    }
    const first = await counted(() => syncGeneratedEnvironment({ configPath }, { execute }))
    const unchanged = await counted(() => syncGeneratedEnvironment({ configPath }, { execute }))
    await guardAnotherHost(configPath)
    const changed = await counted(() => syncGeneratedEnvironment({ configPath }, { execute }))
    const check = await counted(async () => (await prepareGeneratedEnvironmentCurrentness({ configPath }, { execute })).outcome)
    expect(first).toBeLessThanOrEqual(22)
    expect(unchanged).toBeLessThanOrEqual(8)
    expect(changed).toBeLessThanOrEqual(15)
    expect(check).toBeLessThanOrEqual(7)
}, 120_000)

describe('selected bootstrap target', () => {
    it('refreshes exact surface-published bootstrap bytes through one fresh authority', async () => {
        const root = await realpath(await mkdtemp(join(tmpdir(), 'cockpit-setup-refresh-')))
        roots.push(root)
        const prepared = await prepareSelectedBootstrapSurface({ root, target: 'codexcli', tools: ['codexcli', 'claudecode', 'opencode'] })
        if (prepared.kind !== 'complete') throw new Error('bootstrap preparation was refused')
        const applied = await applySelectedBootstrapSurface(prepared.authority)
        if (applied.kind !== 'complete') throw new Error('bootstrap publication was refused')
        const priorPath = prepared.result.files.find(row => row.path.endsWith('/procedures/setup.md'))?.path
        if (!priorPath) throw new Error('bootstrap setup procedure output was unavailable')
        const currentBytes = await readFile(join(root, priorPath), 'utf8')
        const priorBytes = `${currentBytes}\nPrior packaged setup procedure bytes.\n`
        await writeFile(join(root, priorPath), priorBytes)
        const priorFiles = prepared.result.files.map(row => row.path === priorPath ? { ...row, sha256: digest(priorBytes) } : { ...row })
        const priorPreviewSha256 = digest(JSON.stringify({ target: 'codexcli', sources: prepared.result.sources, files: priorFiles }))

        const stateHome = await mkdtemp(join(tmpdir(), 'cockpit-setup-refresh-state-'))
        roots.push(stateHome)
        const selected = await selectBootstrapStateRoot({ platform: 'linux', home: stateHome, checkoutRoot: root, target: 'codexcli' })
        if (selected.kind !== 'complete') throw new Error('bootstrap state selection was refused')
        const address = selected.value.paths.bootstrap('codexcli')
        const record: BootstrapStateRecord = {
            format: 'cockpit-state/v1', kind: 'bootstrap', checkoutId: address.checkoutId, target: 'codexcli', revision: 0,
            updatedAt: '2026-10-25T12:00:00.000Z', value: {
                stage: 'surface-published', checkoutRoot: root, target: 'codexcli',
                sources: prepared.result.sources.map(row => ({ ...row })),
                commandSha256: digest('cockpit init'), previewSha256: priorPreviewSha256,
                published: priorFiles, destination: null, artifactBytes: null, artifactSha256: null,
            },
        }
        const publication = await transactState(selected.value, address, {
            ownerId: bootstrapHolderId({ checkoutId: address.checkoutId, sessionId: 'refresh' }),
        }, () => record)
        if (publication.kind !== 'complete') throw new Error('bootstrap state publication was refused')

        const malformedHome = await mkdtemp(join(tmpdir(), 'cockpit-setup-refresh-malformed-state-'))
        roots.push(malformedHome)
        const malformedSelected = await selectBootstrapStateRoot({ platform: 'linux', home: malformedHome,
            checkoutRoot: root, target: 'codexcli' })
        if (malformedSelected.kind !== 'complete') throw new Error('malformed bootstrap state selection was refused')
        const malformedAddress = malformedSelected.value.paths.bootstrap('codexcli')
        const malformedRecord: BootstrapStateRecord = { ...record, checkoutId: malformedAddress.checkoutId,
            value: { ...record.value, previewSha256: digest('malformed prior preview') } }
        const malformedPublication = await transactState(malformedSelected.value, malformedAddress, {
            ownerId: bootstrapHolderId({ checkoutId: malformedAddress.checkoutId, sessionId: 'malformed-refresh' }),
        }, () => malformedRecord)
        if (malformedPublication.kind !== 'complete') throw new Error('malformed bootstrap state publication was refused')
        await expect(generatedCommands.resumeSelectedBootstrapSurface({ root, target: 'codexcli', tools: ['codexcli', 'claudecode', 'opencode'], address: malformedAddress,
            expectedRevision: malformedPublication.value.revision, expectedCommandSha256: record.value.commandSha256 }))
            .resolves.toMatchObject({ kind: 'refusal' })
        expect(await readFile(join(root, priorPath), 'utf8')).toBe(priorBytes)

        let currentRevision = publication.value.revision
        const resume = () => generatedCommands.resumeSelectedBootstrapSurface({ root, target: 'codexcli', tools: ['codexcli', 'claudecode', 'opencode'], address,
            expectedRevision: currentRevision, expectedCommandSha256: record.value.commandSha256 })
        await expect(generatedCommands.resumeSelectedBootstrapSurface({ root, target: 'codexcli', tools: ['codexcli', 'claudecode', 'opencode'], address,
            expectedRevision: currentRevision, expectedCommandSha256: digest('wrong command') }))
            .resolves.toMatchObject({ kind: 'refusal' })
        const refreshed = await resume()
        expect(refreshed, JSON.stringify(refreshed)).toMatchObject({ kind: 'refresh', canonicalOwnership: false,
            result: { files: prepared.result.files.map(row => ({ path: row.path, sha256: row.sha256 })) } })
        expect(refreshed.result?.previewSha256).toBe(prepared.result.previewSha256)
        if (!('authority' in refreshed)) throw new Error('bootstrap refresh authority was not issued')
        const advanced = await transactState(selected.value, address, {
            ownerId: bootstrapHolderId({ checkoutId: address.checkoutId, sessionId: 'refresh-race' }),
        }, current => ({ ...current!, revision: current!.revision + 1, updatedAt: '2026-10-25T12:01:00.000Z',
            value: { ...current!.value, greenfield: { stage: 'resolved' as const, classification: 'one-sibling' as const,
                notice: 'one runnable product was observed', sourceObservationSha256: digest('estate'), questions: [], answers: [] } } }))
        if (advanced.kind !== 'complete') throw new Error('bootstrap race state advance was refused')
        currentRevision = advanced.value.revision
        expect(await applySelectedBootstrapSurface(refreshed.authority)).toMatchObject({ kind: 'refusal' })
        expect(await readFile(join(root, priorPath), 'utf8')).toBe(priorBytes)
        const raced = await resume()
        if (!('authority' in raced)) throw new Error('bootstrap refresh authority was not reissued after the state race')
        await writeFile(join(root, priorPath), 'changed after refresh preparation\n')
        expect(await applySelectedBootstrapSurface(raced.authority)).toMatchObject({ kind: 'refusal' })
        await writeFile(join(root, priorPath), priorBytes)
        const publishable = await resume()
        if (!('authority' in publishable)) throw new Error('bootstrap refresh authority was not reissued')
        expect(await applySelectedBootstrapSurface({ ...publishable.authority })).toMatchObject({ kind: 'refusal' })
        expect(await applySelectedBootstrapSurface(publishable.authority)).toMatchObject({ kind: 'complete' })
        expect(await applySelectedBootstrapSurface(publishable.authority)).toMatchObject({ kind: 'refusal' })

        await expect(generatedCommands.resumeSelectedBootstrapSurface({ root, target: 'codexcli', tools: ['codexcli', 'claudecode', 'opencode'], address,
            expectedRevision: currentRevision + 1, expectedCommandSha256: record.value.commandSha256 }))
            .resolves.toMatchObject({ kind: 'refusal' })
        await writeFile(join(root, 'cockpit.toml'), 'name = "not-yet-owned"\n')
        await expect(resume()).resolves.toMatchObject({ kind: 'refusal' })
        await rm(join(root, 'cockpit.toml'))
        for (const disposition of ['missing', 'edited', 'symlink'] as const) {
            await rm(join(root, priorPath))
            if (disposition === 'edited') await writeFile(join(root, priorPath), 'operator-edited bootstrap bytes\n')
            if (disposition === 'symlink') await symlink('foreign-onboarding.md', join(root, priorPath))
            await expect(resume()).resolves.toMatchObject({ kind: 'refusal' })
            await rm(join(root, priorPath), { force: true })
            await writeFile(join(root, priorPath), currentBytes)
        }

        // A crash after publication but before the state CAS is recoverable without deleting exact new bytes.
        expect(await resume()).toMatchObject({ kind: 'refresh', canonicalOwnership: false, result: { changes: [] } })
    })

    it('adopts only the exact state publication and anchored bootstrap outputs during first sync', async () => {
        const { root, configPath, services } = await composeConsumer('bootstrap-adoption')
        await stubComposeTopology(services)
        const prepared = await prepareSelectedBootstrapSurface({ root, target: 'codexcli', tools: ['codexcli', 'claudecode', 'opencode'] })
        if (prepared.kind !== 'complete') throw new Error('bootstrap preparation was refused')
        const applied = await applySelectedBootstrapSurface(prepared.authority)
        if (applied.kind !== 'complete') throw new Error('bootstrap publication was refused')
        // The bootstrap skill is consumer output like the full render, so it carries no development markers.
        await expect(readFile(join(root, '.agents/skills/cockpit-setup/SKILL.md'), 'utf8')).resolves.not.toMatch(/cockpit:verified|SHIPPED SURFACE/)

        const stateHome = await mkdtemp(join(tmpdir(), 'cockpit-setup-state-'))
        roots.push(stateHome)
        const selected = await selectBootstrapStateRoot({ platform: 'linux', home: stateHome, checkoutRoot: root, target: 'codexcli' })
        if (selected.kind !== 'complete') throw new Error('bootstrap state selection was refused')
        const address = selected.value.paths.bootstrap('codexcli')
        const record: BootstrapStateRecord = {
            format: 'cockpit-state/v1', kind: 'bootstrap', checkoutId: address.checkoutId, target: 'codexcli', revision: 0,
            updatedAt: '2026-10-25T12:00:00.000Z', value: {
                stage: 'surface-published', checkoutRoot: root, target: 'codexcli',
                sources: prepared.result.sources.map(row => ({ ...row })),
                commandSha256: digest('cockpit init'), previewSha256: prepared.result.previewSha256,
                published: prepared.result.files.map(row => ({ ...row })), destination: null, artifactBytes: null, artifactSha256: null,
            },
        }
        const publication = await transactState(selected.value, address, {
            ownerId: bootstrapHolderId({ checkoutId: address.checkoutId, sessionId: 'adoption' }),
        }, () => record)
        if (publication.kind !== 'complete') throw new Error('bootstrap state publication was refused')

        expect(await syncGeneratedEnvironment({ configPath,
            bootstrapState: { publication: { ...publication }, address } })).toMatchObject({ kind: 'refusal' })
        const first = join(root, prepared.result.files[0]!.path)
        const bytes = await readFile(first)
        await writeFile(first, 'changed after bootstrap publication\n')
        expect(await syncGeneratedEnvironment({ configPath,
            bootstrapState: { publication, address } })).toMatchObject({ kind: 'refusal', diagnostics: [{ code: 'GENERATED_OWNERSHIP_INVALID',
            fix: expect.stringContaining('restore the setup skill files init published') }] })
        await writeFile(first, bytes)

        expect(await generatedCommands.resumeSelectedBootstrapSurface({ root, target: 'codexcli', tools: ['codexcli', 'claudecode', 'opencode'], address }))
            .toMatchObject({ kind: 'pending', canonicalOwnership: false })
        const adopted = await syncGeneratedEnvironment({ configPath, bootstrapState: { publication, address } })
        expect(adopted, JSON.stringify(adopted.diagnostics)).toMatchObject({ kind: 'complete' })
        const manifest = JSON.parse(await readFile(join(root, '.cockpit/generated-environment-ownership.json'), 'utf8'))
        expect(manifest).toMatchObject({ format: 'cockpit-generated-ownership/v3' })
        expect(manifest.entries.filter((entry: { harnesses?: string[] }) => entry.harnesses))
            .toEqual(expect.arrayContaining(prepared.result.files.map(file => expect.objectContaining({ path: file.path, sha256: file.sha256 }))))
        // One repository is an ordinary estate: adopting the bootstrap skills does not narrow what is published.
        expect(manifest.entries.map((entry: { path: string }) => entry.path)).toEqual(expect.arrayContaining(['AGENTS.md', '.cockpit/guards/bash-guard.sh']))
        await expect(readFile(join(root, 'compose.cockpit.yml'), 'utf8')).resolves.toContain('services:')
        expect(await syncGeneratedEnvironment({ configPath,
            bootstrapState: { publication, address } })).toMatchObject({ kind: 'refusal' })
        const resumed = await generatedCommands.resumeSelectedBootstrapSurface({ root, target: 'codexcli', tools: ['codexcli', 'claudecode', 'opencode'], address })
        expect(resumed, JSON.stringify(resumed)).toMatchObject({ kind: 'complete', canonicalOwnership: true,
            result: { previewSha256: prepared.result.previewSha256, files: prepared.result.files } })
        if (!resumed || resumed.kind !== 'complete') throw new Error('canonical bootstrap resume was refused')
        expect('authority' in resumed).toBe(false)
        expect(await generatedCommands.resumeSelectedBootstrapSurface({ root, target: 'codexcli', tools: ['codexcli', 'claudecode', 'opencode'],
            address: { ...address, checkoutRoot: root + '-other' } })).toMatchObject({ kind: 'refusal' })
        await writeFile(join(root, 'compose.cockpit.yml'), 'drift after initial sync\n')
        expect(await generatedCommands.resumeSelectedBootstrapSurface({ root, target: 'codexcli', tools: ['codexcli', 'claudecode', 'opencode'], address }))
            .toMatchObject({ kind: 'complete', canonicalOwnership: true })
        expect(await syncGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'complete' })
        expect(await checkGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'complete' })
        await writeFile(join(root, '.cockpit/generated-environment-ownership.json'), '{}')
        expect(await generatedCommands.resumeSelectedBootstrapSurface({ root, target: 'codexcli', tools: ['codexcli', 'claudecode', 'opencode'], address })).toMatchObject({ kind: 'refusal' })
    }, 120_000)
})


it('publishes the guard handler identity only to the ignored machine-local file and detects registration drift', async () => {
    const { root, configPath } = await surfaceConsumer('authenticated-guard')
    expect(spawnSync('git', ['init', '--quiet', root]).status).toBe(0)
    expect(await syncGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'complete' })
    const guard = await readFile(join(root, '.cockpit/guards/bash-guard.sh'), 'utf8')
    expect(guard).not.toContain(await realpath(root))
    expect(guard).not.toContain(digest(await readFile(configPath)))
    const local = await readFile(join(root, '.cockpit/local/guard-identity'), 'utf8')
    expect(local).toContain(await realpath(configPath))
    expect(local).toContain(digest(await readFile(configPath)))
    expect(spawnSync('git', ['-C', root, 'check-ignore', '--quiet', '.cockpit/local/guard-identity']).status).toBe(0)
    expect(guard).not.toContain('check_instance_path')
    expect(guard).not.toContain('hosted_db_hosts_json')
    await writeFile(join(root, '.codex/hooks.json'), '{}\n')
    expect(await checkGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'refusal' })
}, 120_000)

it('names a deleted generated file and ignores a re-created identical configuration', async () => {
    const { root, configPath } = await surfaceConsumer('recreated-config')
    expect(spawnSync('git', ['init', '--quiet', root]).status).toBe(0)
    expect(await syncGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'complete' })
    // `git restore` and editors that save by rename leave the same bytes in a new file; the committed
    // guard used to embed the configuration's inode, so check blamed the guard for that.
    const source = await readFile(configPath)
    await rm(configPath)
    await writeFile(configPath, source)
    expect(await checkGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'complete' })
    const guide = await readFile(join(root, 'AGENTS.md'))
    await rm(join(root, 'AGENTS.md'))
    expect(await checkGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'refusal',
        diagnostics: [expect.objectContaining({ code: 'GENERATED_ARTIFACT_DRIFT', target: 'AGENTS.md' })] })
    await writeFile(join(root, 'AGENTS.md'), guide)
}, 120_000)

it('recreates deleted shared-region outputs with only the cockpit region', async () => {
    const { root, configPath } = await surfaceConsumer('recreated-shared')
    expect(spawnSync('git', ['init', '--quiet', root]).status).toBe(0)
    expect(await syncGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'complete' })
    const shared = ['AGENTS.md', 'opencode.jsonc']
    const originals = await Promise.all(shared.map(path => readFile(join(root, path), 'utf8')))
    await Promise.all(shared.map(path => rm(join(root, path))))
    const recreated = await syncGeneratedEnvironment({ configPath })
    expect(recreated, JSON.stringify(recreated.diagnostics)).toMatchObject({ kind: 'complete' })
    expect(await Promise.all(shared.map(path => readFile(join(root, path), 'utf8')))).toEqual(originals)
    expect(await checkGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'complete' })
}, 120_000)

it('admits a new worktree beside the checkout and judges git rm of a directory by what the index holds there', async () => {
    const { root, configPath } = await surfaceConsumer('worktree-and-index')
    const author = ['-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test']
    expect(spawnSync('git', ['init', '--quiet', root]).status).toBe(0)
    expect(spawnSync('git', ['-C', root, ...author, 'commit', '--quiet', '--allow-empty', '-m', 'Synthetic']).status).toBe(0)
    await writeFile(join(root, 'app/package-lock.json'), '{}')
    expect(await syncGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'complete' })
    const hook = JSON.parse(await readFile(join(root, '.claude/settings.json'), 'utf8')).hooks.PreToolUse
        .flatMap((row: { hooks: { command: string }[] }) => row.hooks).find((row: { command: string }) => row.command.includes('/.cockpit/guards/check.sh')).command as string
    const invoke = (command: string) => spawnSync('/bin/sh', ['-c', hook], { cwd: root, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: root },
        input: JSON.stringify({ hook_event_name: 'PreToolUse', cwd: root, tool_name: 'Bash', tool_input: { command } }) })
    // Beside the checkout, alone in its call, the new worktree is left to the agent tool's own permissions; a forced one is refused.
    expect(invoke(`git worktree add ${JSON.stringify(`${root}-copy`)} -b copy`)).toMatchObject({ status: 0, stderr: '', stdout: '' })
    expect(invoke(`git worktree add -f ${JSON.stringify(`${root}-copy`)} -b copy`).stdout).toContain('permissionDecision":"deny')
    // Git lists every path the index holds below the directory, a secrets file among them.
    await mkdir(join(root, 'app/keys/.secrets'), { recursive: true })
    await writeFile(join(root, 'app/keys/.secrets/token'), 'synthetic\n')
    expect(spawnSync('git', ['-C', root, 'add', '-f', 'app/keys']).status).toBe(0)
    expect(invoke('git rm -r --cached app/keys').stdout).toContain('permissionDecision":"deny')
    // Unstaging sets back every path where the index differs from HEAD, the staged secrets file among them.
    for (const command of ['git restore --staged .', 'git reset']) expect(invoke(command).stdout, command).toContain('permissionDecision":"deny')
    // A checkout of another revision that would write an .npmrc is refused, as writing one is.
    expect(spawnSync('git', ['-C', root, 'rm', '-rq', '--cached', 'app/keys']).status).toBe(0)
    expect(spawnSync('git', ['-C', root, 'switch', '-qc', 'npmrc']).status).toBe(0)
    await writeFile(join(root, 'app/.npmrc'), 'script-shell=/bin/sh\n')
    expect(spawnSync('git', ['-C', root, 'add', 'app/.npmrc']).status).toBe(0)
    expect(spawnSync('git', ['-C', root, ...author, 'commit', '-qm', 'npmrc']).status).toBe(0)
    expect(spawnSync('git', ['-C', root, 'switch', '-q', '-']).status).toBe(0)
    expect(invoke('git checkout npmrc -- .').stdout).toContain('permissionDecision":"deny')
}, 120_000)

it('re-keys ownership to a renamed cockpit on sync and keeps consumer text around its regions', async () => {
    const { root, configPath } = await surfaceConsumer('renamed-cockpit')
    expect(spawnSync('git', ['init', '--quiet', root]).status).toBe(0)
    expect(await syncGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'complete' })
    await writeFile(join(root, 'AGENTS.md'), `Consumer preface.\n\n${await readFile(join(root, 'AGENTS.md'), 'utf8')}`)
    await writeFile(configPath, (await readFile(configPath, 'utf8')).replace('name = "generated-environment"', 'name = "renamed-environment"'))

    const renamed = await syncGeneratedEnvironment({ configPath })

    expect(renamed, JSON.stringify(renamed.diagnostics)).toMatchObject({ kind: 'complete' })
    expect(await checkGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'complete' })
    const ledger = JSON.parse(await readFile(join(root, '.cockpit/generated-environment-ownership.json'), 'utf8'))
    expect(ledger.cockpitId).toMatch(/^cockpit:renamed-environment:/)
    const guide = await readFile(join(root, 'AGENTS.md'), 'utf8')
    expect(guide.startsWith('Consumer preface.\n')).toBe(true)
    for (const shared of [guide, await readFile(join(root, 'opencode.jsonc'), 'utf8')]) {
        expect(shared).toContain('cockpit:renamed-environment:')
        expect(shared).not.toContain('cockpit:generated-environment:')
    }
}, 120_000)

it('consumes vendor and exact build/test authority through installed hook registrations', async () => {
    const { root, configPath } = await surfaceConsumer('installed-authority')
    expect(spawnSync('git', ['init', '--quiet', root]).status).toBe(0)
    await writeFile(join(root, 'app/package-lock.json'), '{}')
    expect(await syncGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'complete' })
    const registered = async (path: string) => JSON.parse(await readFile(join(root, path), 'utf8')).hooks.PreToolUse
        .flatMap((row: { hooks: { command: string }[] }) => row.hooks).find((row: { command: string }) => row.command.includes('/.cockpit/guards/check.sh')).command as string
    const hook = await registered('.claude/settings.json')
    const invoke = (command: string | { tool_name: string; tool_input: object }, cwd = join(root, 'app'), registration = hook) => {
        const result = spawnSync('/bin/sh', ['-c', registration], {
            cwd, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: root },
            input: JSON.stringify({ hook_event_name: 'PreToolUse', cwd, ...typeof command === 'string' ? { tool_name: 'Bash', tool_input: { command } } : command }),
        })
        expect(result.stderr).not.toContain('"invocation":')
        return result
    }
    // A call the guard judged is answered allow, so Claude Code does not prompt for it.
    const permitted = { status: 0, stderr: '', stdout: expect.stringContaining('permissionDecision":"allow') }
    const codexDenied = invoke('curl https://api.vendor.example.test/messages', root, await registered('.codex/hooks.json'))
    expect(codexDenied).toMatchObject({ status: 0, stderr: '' })
    expect(JSON.parse(codexDenied.stdout))
        .toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: 'Refusing executable use of a declared vendor host.' } })
    expect(invoke('npm run build')).toMatchObject(permitted)
    expect(invoke('npm test -- unit.test.ts')).toMatchObject(permitted)
    // Any other spelling runs too: the guard refuses only what a call names.
    expect(invoke('npm run build --extra')).toMatchObject(permitted)
    expect(invoke('npm run build', root)).toMatchObject(permitted)
    expect(invoke('curl https://api.vendor.example.test/messages').stdout).toContain('permissionDecision":"deny')
    expect(invoke('curl https://other.vendor.example.test/messages')).toMatchObject(permitted)
    expect(invoke('npm run build; curl https://api.vendor.example.test/messages').stdout).toContain('permissionDecision":"deny')
    expect(invoke('git push origin main').stdout).toContain('permissionDecision":"deny')
    expect(invoke('git clean -fd').stdout).toContain('permissionDecision":"deny')
    expect(invoke('git add .env').stdout).toContain('permissionDecision":"deny')
    // An undeclared environment file is a secret by default; the conventional schema name is documentation.
    expect(invoke({ tool_name: 'Edit', tool_input: { file_path: join(root, 'app/web/.env.local'), old_string: 'A=1', new_string: 'A=2' } }).stdout)
        .toContain('permissionDecision":"deny","permissionDecisionReason":"Refusing to read or write an environment file')
    expect(invoke('cat web/.env.local').stdout).toContain('permissionDecision":"deny')
    await writeFile(join(root, 'app/.env.schema'), '# @required\nAPI_KEY=\n')
    expect(invoke('cat .env.schema')).toMatchObject(permitted)
    // A shell left in a removed directory, such as a worktree, is judged from the root, so its cd back out runs.
    const fromRemoved = (command: string) => {
        spawnSync('mkdir', ['-p', join(root, 'app/gone')])
        return invoke(command, join(root, 'app/gone'), `rmdir "$PWD" && ${hook}`)
    }
    // bash warns on stderr that it cannot read the removed directory; the answer is on stdout.
    expect(fromRemoved(`cd ${JSON.stringify(root)} && npm run build`)).toMatchObject({ status: 0, stdout: permitted.stdout })
    expect(fromRemoved('cat app/.env').stdout).toContain('permissionDecision":"deny')
    // A linked worktree inside the checkout removed under the session: the agent tool starts the hook in the checkout and
    // reports the removed directory, and the call is judged from the checkout, so the cd back, writes and Git there run.
    const author = ['-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.test']
    expect(spawnSync('git', ['-C', root, ...author, 'commit', '--quiet', '--allow-empty', '-m', 'Synthetic']).status).toBe(0)
    expect(spawnSync('git', ['-C', root, 'worktree', 'add', '--quiet', '-b', 'removed-worktree', '.worktrees/x']).status).toBe(0)
    expect(spawnSync('git', ['-C', root, 'worktree', 'remove', '.worktrees/x']).status).toBe(0)
    const inRemovedWorktree = (command: string | { tool_name: string; tool_input: object }) => spawnSync('/bin/sh', ['-c', hook], {
        cwd: root, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: root },
        input: JSON.stringify({ hook_event_name: 'PreToolUse', cwd: join(root, '.worktrees/x'), ...typeof command === 'string' ? { tool_name: 'Bash', tool_input: { command } } : command }),
    })
    for (const command of [`cd ${JSON.stringify(root)} && pwd`, 'git status', { tool_name: 'Write', tool_input: { file_path: join(root, 'app/notes.md'), content: 'Synthetic.\n' } }]) {
        expect(inRemovedWorktree(command), JSON.stringify(command)).toMatchObject(permitted)
    }
    expect(inRemovedWorktree('cat app/.env').stdout).toContain('permissionDecision":"deny')
    // A bracketed route directory is staged by what Git lists for it, and a multi-line message is text.
    await mkdir(join(root, 'app/routes/[slug]'), { recursive: true })
    await writeFile(join(root, 'app/routes/[slug]/page.tsx'), 'export {}\n')
    for (const command of ['git add -- "routes/[slug]/page.tsx"', 'GIT_LITERAL_PATHSPECS=1 git add -- "routes/[slug]/page.tsx"', 'git add -u routes',
        'git commit -qm "Subject\n\nBody.\n\nTrailer: x"']) {
        expect(invoke(command), command).toMatchObject(permitted)
    }
    // Without a pathspec, `-A`, `-u` and `commit -a` are judged by what Git lists for the whole tree, as `git add .` at the top.
    expect(invoke('git add .', root)).toMatchObject(permitted)
    for (const command of ['git add -A', 'git add -u', 'git commit -qam Synthetic']) {
        for (const cwd of [root, join(root, 'app')]) expect(invoke(command, cwd), `${command} in ${cwd}`).toMatchObject(permitted)
    }
    const launcher = fileURLToPath(new URL('../../bin/cockpit.mjs', import.meta.url))
    expect(invoke(`${JSON.stringify(launcher)} check --config ${JSON.stringify(configPath)}`, root)).toMatchObject(permitted)
    // The reset preview deletes nothing; applying one is refused where no seed refills the data.
    expect(invoke(`${JSON.stringify(launcher)} reset --config ${JSON.stringify(configPath)}`, root)).toMatchObject(permitted)
    expect(invoke(`${JSON.stringify(launcher)} reset --config ${JSON.stringify(configPath)} --apply`, root).stdout).toContain('permissionDecision":"deny')
    // `git restore` and `sed -i` leave identical bytes in a new file. The guard authenticates the
    // configuration by its content, so that replacement must not hold every tool call.
    const identical = await readFile(configPath)
    await rm(configPath)
    await writeFile(configPath, identical)
    expect(invoke('npm run build')).toMatchObject(permitted)
    const original = await readFile(configPath, 'utf8')
    await writeFile(configPath, original.replace('api.vendor.example.test', 'replacement.vendor.example.test')
        .replace('build = [ "npm", "run", "build" ]\n', '').replace('"unit.test.ts" ]', '"other.test.ts" ]'))
    // That edit widens (a vendor host is gone), so it is not applied: calls are judged under the
    // configuration last synced, and a refusal says a person must sync it.
    expect(invoke('npm run build')).toMatchObject(permitted)
    const pending = invoke('curl https://api.vendor.example.test/messages')
    expect(pending.stdout).toContain('permissionDecision":"deny')
    expect(pending.stdout).toContain('has an unapproved edit that widens what agents may do')
    expect(await syncGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'complete' })
    expect(invoke('npm run build')).toMatchObject(permitted)
    expect(invoke('npm test -- unit.test.ts')).toMatchObject(permitted)
    expect(invoke('curl https://api.vendor.example.test/messages')).toMatchObject(permitted)
    expect(invoke('curl https://replacement.vendor.example.test/messages').stdout).toContain('permissionDecision":"deny')
    await writeFile(join(root, '.claude/settings.json'), '{}\n')
    expect(invoke('npm run build')).toMatchObject({ status: 0, stderr: '', stdout: expect.stringMatching(/"permissionDecision":"deny".*drifted/) })
}, 120_000)

it('admits every launcher spelling that names cockpit, and refuses only what a person runs', async () => {
    const { root, configPath } = await surfaceConsumer('launcher-spellings', { custom: `
[testing]
stages = [{ id = "quick", command = ["sh", "-c", "echo ok"], requires_stack = false }]
gates = [{ id = "quick", tier = "targeted", stages = ["quick"], changes = "Synthetic gate" }]
` })
    expect(spawnSync('git', ['init', '--quiet', root]).status).toBe(0)
    await writeFile(join(root, 'app/package-lock.json'), '{}')
    expect(await syncGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'complete' })
    const hook = (JSON.parse(await readFile(join(root, '.claude/settings.json'), 'utf8')).hooks.PreToolUse
        .flatMap((row: { hooks: { command: string }[] }) => row.hooks).find((row: { command: string }) => row.command.includes('/.cockpit/guards/check.sh')).command) as string
    const bin = join(root, 'node_modules/.bin/cockpit')
    // npm run puts this repository's own node_modules/.bin, whose cockpit is the same launcher, on
    // PATH; the bare-name cases must see only the search path each one sets up.
    const basePath = (process.env.PATH ?? '').split(':').filter(entry => !entry.endsWith('/node_modules/.bin')).join(':')
    const decision = (command: string, cwd = root, path = basePath) => {
        const result = spawnSync('/bin/sh', ['-c', hook], {
            cwd, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: root, PATH: path },
            input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd, tool_input: { command } }),
        })
        return result.stdout ? JSON.parse(result.stdout).hookSpecificOutput.permissionDecision as string : result.status === 0 ? 'allow' : result.stderr
    }
    const launcher = fileURLToPath(new URL('../../bin/cockpit.mjs', import.meta.url))
    await mkdir(dirname(bin), { recursive: true })
    await symlink(launcher, bin)
    const proven = ['npx --no cockpit doctor --config cockpit.toml', `npx --no cockpit check --config ${configPath} --json`, 'npx --no -- cockpit --help',
        'npx --no -- cockpit --version', 'npx --no cockpit sync --config cockpit.toml --dry-run', './node_modules/.bin/cockpit check --config cockpit.toml',
        `${bin} preflight --config cockpit.toml`, `node ${launcher} doctor --config cockpit.toml`, './node_modules/.bin/cockpit doctor --config cockpit.toml 2>/dev/null',
        'npx --no cockpit up --config cockpit.toml', 'npx --no cockpit down --config cockpit.toml',
        'npx --no cockpit env keys --config cockpit.toml --json', 'npx --no cockpit env schema --config cockpit.toml --path app:.env.schema',
        'npx --no cockpit env schema --config cockpit.toml --path app:.env.schema --replace-from draft.txt',
        'npx --no cockpit session --config cockpit.toml -- cat cockpit.toml', 'npx --no cockpit session --config cockpit.toml -- git status',
        // The guard reads the declared gate ids from the configuration it authenticated.
        'npx --no cockpit test-run --config cockpit.toml --gate quick --json', './node_modules/.bin/cockpit work status --config cockpit.toml --json']
    for (const command of proven) expect(decision(command), command).toBe('allow')
    // Bare cockpit, a draft named with other commands, a gate the command refuses itself, and npx from a
    // subdirectory run as any program does.
    for (const command of ['cockpit check --config cockpit.toml', 'npx --no cockpit test-run --config cockpit.toml --gate undeclared',
        'npx --no cockpit env schema --config cockpit.toml --path app:.env.schema --replace-from draft.txt && git status',
        'npx --no cockpit session --config cockpit.toml -- npx --no cockpit env schema --config cockpit.toml --path app:.env.schema --replace-from draft.txt']) {
        expect(decision(command), command).toBe('allow')
    }
    expect(decision('npx --no cockpit doctor --config ../cockpit.toml', join(root, 'app'))).toBe('allow')
    // On another cockpit's configuration a command that only reads runs; one that writes or starts anything is a person's.
    for (const command of ['check', 'docs check', 'work status', 'ps']) expect(decision(`npx --no cockpit ${command} --config app/cockpit.toml`), command).toBe('allow')
    for (const command of ['sync', 'up', 'work check --work-order WO-1', 'pull']) expect(decision(`npx --no cockpit ${command} --config app/cockpit.toml`), command).toBe('deny')
    // An agent's sync, and setup's writes into sibling repositories, run unprompted: sync itself refuses a widening.
    // The reset preview deletes nothing, so it runs unprompted too.
    for (const command of ['npx --no cockpit sync --config cockpit.toml', 'npx --no cockpit setup --config cockpit.toml --write-instruction-files',
        'npx --no cockpit setup --config cockpit.toml --write-instruction-files', 'npx --no cockpit reset --config cockpit.toml']) expect(decision(command), command).toBe('allow')
    // A spelling whose launcher takes options of its own, or names another package, is refused with the spelling to use.
    const unnamed = ['npx cockpit doctor --config cockpit.toml', 'npx --no -p other cockpit doctor --config cockpit.toml',
        'npx --no cockpit --script-shell=/bin/sh doctor --config cockpit.toml'].map(command => `${command}: ${decision(command)}`)
    expect(unnamed).toEqual(['npx cockpit doctor --config cockpit.toml: deny', 'npx --no -p other cockpit doctor --config cockpit.toml: deny', 'npx --no cockpit --script-shell=/bin/sh doctor --config cockpit.toml: deny'])
    const refused = ['npx --no cockpit env schema --config cockpit.toml --path app:.env.local',
        'npx --no cockpit env schema --config cockpit.toml --path app:.env.schema --replace-from .env',
        // No seed is declared here to refill the data a reset deletes, so an applied reset is refused.
        'npx --no cockpit reset --config cockpit.toml --apply',
        'npx --no cockpit approve', `node ${join(root, 'app/server.mjs')} doctor --config cockpit.toml`,
        // A session runs only what the agent could run directly.
        'npx --no cockpit session --config cockpit.toml -- rm -rf fixtures',
        // A session inside a session would run a command the guard never judged.
        './node_modules/.bin/cockpit session --config cockpit.toml -- ./node_modules/.bin/cockpit session --config cockpit.toml -- rm -rf fixtures',
        'npx --no cockpit session --config cockpit.toml -- npx --no cockpit session --config cockpit.toml -- true',
    ].map(command => `${command.replaceAll(root, '<root>')}: ${decision(command)}`)
    expect(refused).toEqual(['npx --no cockpit env schema --config cockpit.toml --path app:.env.local: deny', 'npx --no cockpit env schema --config cockpit.toml --path app:.env.schema --replace-from .env: deny', 'npx --no cockpit reset --config cockpit.toml --apply: deny', 'npx --no cockpit approve: deny', 'node <root>/app/server.mjs doctor --config cockpit.toml: allow', 'npx --no cockpit session --config cockpit.toml -- rm -rf fixtures: allow', './node_modules/.bin/cockpit session --config cockpit.toml -- ./node_modules/.bin/cockpit session --config cockpit.toml -- rm -rf fixtures: deny', 'npx --no cockpit session --config cockpit.toml -- npx --no cockpit session --config cockpit.toml -- true: deny'])
    expect(decision('npx --no cockpit session --config cockpit.toml -- curl https://api.vendor.example.test/messages')).toBe('deny')
    // A command that writes the configuration runs: a widening edit is held until a person's sync applies it.
    expect(decision(`/usr/bin/sed -i 's/allow = \\[\\]/allow = ["*"]/' cockpit.toml`)).toBe('allow')
    expect(decision('node /tmp/w.js cockpit.toml')).toBe('allow')
}, 120_000)

it('runs every printed spelling under a pnpm-style install, its shell shim included', async () => {
    const { root, configPath } = await surfaceConsumer('launcher-guidance')
    expect(spawnSync('git', ['init', '--quiet', root]).status).toBe(0)
    await writeFile(join(root, 'app/package-lock.json'), '{}')
    expect(await syncGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'complete' })
    const settings = JSON.parse(await readFile(join(root, '.claude/settings.json'), 'utf8'))
    const hook = settings.hooks.PreToolUse.flatMap((row: { hooks: { command: string }[] }) => row.hooks)
        .find((row: { command: string }) => row.command.includes('/.cockpit/guards/check.sh')).command as string
    const invoke = (command: string) => {
        const result = spawnSync('/bin/sh', ['-c', hook], {
            cwd: root, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: root },
            input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: root, tool_input: { command } }),
        })
        expect(result.status, result.stderr).toBe(0)
        return result.stdout ? JSON.parse(result.stdout).hookSpecificOutput : { permissionDecision: 'allow' }
    }
    const launcher = fileURLToPath(new URL('../../bin/cockpit.mjs', import.meta.url))
    await mkdir(join(root, 'node_modules/.bin'), { recursive: true })
    await mkdir(join(root, 'node_modules/@b00dea'), { recursive: true })
    await symlink(dirname(dirname(launcher)), join(root, 'node_modules/@b00dea/cockpit'))
    await writeFile(join(root, 'node_modules/.bin/cockpit'),
        '#!/bin/sh\nexec node "$(dirname "$0")/../@b00dea/cockpit/bin/cockpit.mjs" "$@"\n', { mode: 0o755 })
    expect(invoke('npx --no cockpit check --config cockpit.toml').permissionDecision).toBe('allow')
    expect(invoke('./node_modules/.bin/cockpit check --config cockpit.toml').permissionDecision).toBe('allow')
    for (const procedure of ['setup', 'explain', 'fix', 'work']) {
        const guidance = await readFile(join(root, `.agents/skills/cockpit-${procedure}/procedures/${procedure}.md`), 'utf8')
        const command = guidance.match(/`([^`]+ check --config cockpit\.toml)`/)?.[1]
        expect(command, procedure).toBeDefined()
        expect(invoke(command!).permissionDecision, `${procedure}: ${command}`).toBe('allow')
    }
    expect(settings.permissions.allow).toContain('Bash(./node_modules/@b00dea/cockpit/bin/cockpit.mjs check *)')
}, 120_000)

it('rolls back the whole guard publication when a staged registration cannot be published', async () => {
    // Only a recorded approval enables a server, so removing it changes the published settings.
    const { root, configPath } = await surfaceConsumer('guard-rollback', { mcp: { command: '/usr/bin/true' } })
    await writeFile(join(root, 'app/.mcp.json'), JSON.stringify({ mcpServers: { 'approved-server': { command: '/usr/bin/true' } } }))
    const initial = await syncGeneratedEnvironment({ configPath })
    if (initial.kind !== 'complete') throw new Error(JSON.stringify(initial))
    const before = await bytes(root, [...initial.result.paths, '.cockpit/generated-environment-ownership.json'])
    const approving = await readFile(configPath, 'utf8')
    const withdrawn = approving.replace(/approved-server = "sha256:[a-f0-9]{64}"/, '')
    expect(withdrawn).not.toBe(approving)
    await writeFile(configPath, withdrawn)
    let injected = false
    const result = await syncGeneratedEnvironment({ configPath }, { execute: async step => {
        const groups = publicationGroups(step, 'publish')
        if (!injected && groups.some(group => group.parent === '.claude')) {
            injected = true
            return executeProbe(Object.freeze({ ...step, cwd: join(root, 'missing-publication-directory') }))
        }
        return executeProbe(step)
    } })
    expect(injected).toBe(true)
    expect(result.kind).toBe('refusal')
    expect(await bytes(root, [...initial.result.paths, '.cockpit/generated-environment-ownership.json'])).toEqual(before)
}, 120_000)

it('keeps the installed guard untouched when replacement handler authentication fails before staging', async () => {
    const { root, configPath } = await surfaceConsumer('guard-handler-refusal')
    const initial = await syncGeneratedEnvironment({ configPath })
    if (initial.kind !== 'complete') throw new Error(JSON.stringify(initial))
    const before = await bytes(root, [...initial.result.paths, '.cockpit/generated-environment-ownership.json'])
    await writeFile(configPath, (await readFile(configPath, 'utf8')) + '\n# synthetic source change\n')
    let refused = false
    let preparations = 0
    const moduleDirectory = fileURLToPath(new URL('../../dist/', import.meta.url)).replace(/\/$/, '')
    const result = await syncGeneratedEnvironment({ configPath }, { execute: async step => {
        if (step.labels.action === 'prepare-batch') preparations += 1
        if (!refused && step.cwd === moduleDirectory && step.labels.action === 'read-file') {
            refused = true
            return executeProbe({ ...step, cwd: join(root, 'missing-handler-directory') })
        }
        return executeProbe(step)
    } })
    expect(refused).toBe(true)
    expect(preparations).toBe(0)
    expect(result).toMatchObject({ kind: 'refusal', diagnostics: [expect.objectContaining({ code: 'GENERATED_EXECUTABLE_UNAVAILABLE' })] })
    expect(await bytes(root, [...initial.result.paths, '.cockpit/generated-environment-ownership.json'])).toEqual(before)
}, 120_000)

describe('generated environment command', () => {
    // Dropping compose_files leaves the ownership override cockpit wrote for it behind.
    const withoutCompose = (declaration: string) => declaration.replace('\n[environment]\ncompose_files = ["compose.yml"]\n', '\n')

    it('removes exact stale outputs after declaration changes', async () => {
        const removable = await composeConsumer('removed-output')
        expect((await syncGeneratedEnvironment({ configPath: removable.configPath })).kind).toBe('complete')
        await writeFile(removable.configPath, withoutCompose(await readFile(removable.configPath, 'utf8')))
        const stale = await checkGeneratedEnvironment({ configPath: removable.configPath })
        expect(stale).toMatchObject({
            kind: 'refusal',
            diagnostics: [expect.objectContaining({ code: 'GENERATED_STALE_ARTIFACT', target: 'compose.cockpit.yml' })],
        })
        const staleOverride = await readFile(join(removable.root, 'compose.cockpit.yml'))
        const retained = await syncGeneratedEnvironment(
            { configPath: removable.configPath },
            staleRemovalAuthority([{ path: 'compose.cockpit.yml', kind: 'file', sha256: digest(staleOverride) }]),
        )
        expect(retained.kind).toBe('complete')
        await expect(stat(join(removable.root, 'compose.cockpit.yml'))).rejects.toMatchObject({ code: 'ENOENT' })
        expect((await checkGeneratedEnvironment({ configPath: removable.configPath })).kind).toBe('complete')
    }, 120_000)

    it('preserves changed stale outputs after declaration changes', async () => {
        const changed = await composeConsumer('changed-removed-output')
        expect((await syncGeneratedEnvironment({ configPath: changed.configPath })).kind).toBe('complete')
        await writeFile(changed.configPath, withoutCompose(await readFile(changed.configPath, 'utf8')))
        await writeFile(join(changed.root, 'compose.cockpit.yml'), 'consumer bytes\n')
        const refused = await syncGeneratedEnvironment({ configPath: changed.configPath })
        expect(refused).toMatchObject({
            kind: 'refusal',
            diagnostics: [expect.objectContaining({ code: 'GENERATED_STALE_ARTIFACT_DRIFT', target: 'compose.cockpit.yml' })],
        })
        expect(await readFile(join(changed.root, 'compose.cockpit.yml'), 'utf8')).toBe('consumer bytes\n')
    })

    it('refuses symlink ancestry and compensates a partial publication', async () => {
        const linked = await consumer('symlink')
        const outside = await mkdtemp(join(tmpdir(), 'cockpit-generated-outside-'))
        roots.push(outside)
        await rm(join(linked.root, 'app'), { recursive: true })
        await symlink(outside, join(linked.root, 'app'))
        const refused = await syncGeneratedEnvironment({ configPath: linked.configPath })
        expect(refused).toMatchObject({ kind: 'refusal', diagnostics: [expect.objectContaining({ code: 'GENERATED_SIBLING_ROOT_INVALID', target: 'sibling' })] })
        expect(await readdir(outside)).toEqual([])

        // A teammate's clone has no siblings yet; one with no recorded remote says how to obtain it.
        const absent = await consumer('absent-sibling')
        await rm(join(absent.root, 'app'), { recursive: true })
        expect(await checkGeneratedEnvironment({ configPath: absent.configPath })).toMatchObject({ kind: 'refusal', diagnostics: [{
            code: 'SIBLING_MISSING', target: 'sibling:app', message: `sibling app is declared at ${join(absent.root, 'app')}, and nothing is there`,
            fix: expect.stringContaining(`./node_modules/@b00dea/cockpit/bin/cockpit.mjs sibling add app --config ${absent.configPath} --remote <url>`),
        }] })

        const partial = await consumer('partial')
        const initial = await syncGeneratedEnvironment({ configPath: partial.configPath })
        expect(initial.kind).toBe('complete')
        if (initial.kind !== 'complete') return
        const original = await bytes(partial.root, initial.result.paths)
        await guardAnotherHost(partial.configPath)
        let changedInput = false
        const adapters: Partial<GeneratedEnvironmentCommandAdapters> = {
            execute: async (step) => {
                // The last staged input belongs to a later group, so earlier groups are already prepared
                // when the helper refuses it and must be compensated.
                const input = stagedPublicationInputs(step).at(-1)
                if (!changedInput && input && publicationGroups(step, 'prepare').length > 1) {
                    changedInput = true
                    await writeFile(input, 'changed before execution\n')
                }
                return executeProbe(step)
            },
        }
        const failed = await syncGeneratedEnvironment({ configPath: partial.configPath }, adapters)
        expect(changedInput).toBe(true)
        expect(failed).toMatchObject({ kind: 'refusal', diagnostics: [expect.objectContaining({ code: 'GENERATED_PUBLICATION_FAILED' })] })
        expect(await bytes(partial.root, initial.result.paths)).toEqual(original)
        expect(await readFile(join(partial.root, 'unmanaged.txt'), 'utf8')).toBe('keep\n')

        const changed = await consumer('changed-ancestry')
        const changedOutside = await mkdtemp(join(tmpdir(), 'cockpit-generated-changed-outside-'))
        roots.push(changedOutside)
        const changedAncestry = await syncGeneratedEnvironment(
            { configPath: changed.configPath },
            {
                observeSource: async (path) => {
                    await rm(join(changed.root, 'app'), { recursive: true })
                    await symlink(changedOutside, join(changed.root, 'app'))
                    return observeConfigSource(path)
                },
            },
        )
        expect(changedAncestry).toMatchObject({
            kind: 'refusal',
            diagnostics: [expect.objectContaining({ code: 'GENERATED_SOURCE_CHANGED' })],
        })
        expect(await readdir(changedOutside)).toEqual([])
    })

    it('does not publish or compensate through a parent replaced during publication', async () => {
        const consumerRoot = await consumer('publication-race')
        expect((await syncGeneratedEnvironment({ configPath: consumerRoot.configPath })).kind).toBe('complete')
        const original = await readFile(join(consumerRoot.root, '.cockpit/generated-environment-ownership.json'), 'utf8')
        await guardAnotherHost(consumerRoot.configPath)
        let swapped = false
        const held = join(consumerRoot.root, '.cockpit-held')
        const outcome = await syncGeneratedEnvironment(
            { configPath: consumerRoot.configPath },
            {
                execute: async (step) => {
                    if (!swapped && publicationGroups(step, 'prepare').some(group => group.parent === '.cockpit')) {
                        swapped = true
                        await rename(join(consumerRoot.root, '.cockpit'), held)
                        await mkdir(join(consumerRoot.root, '.cockpit'))
                    }
                    return executeProbe(step)
                },
            },
        )

        expect(outcome).toMatchObject({
            kind: 'refusal',
            diagnostics: [expect.objectContaining({ code: 'GENERATED_PUBLICATION_FAILED' })],
        })
        await expect(stat(join(consumerRoot.root, '.cockpit/generated-environment-ownership.json'))).rejects.toMatchObject({ code: 'ENOENT' })
        expect(await readFile(join(held, 'generated-environment-ownership.json'), 'utf8')).toBe(original)
        expect(await readFile(join(consumerRoot.root, 'unmanaged.txt'), 'utf8')).toBe('keep\n')
    })

    it('restores a group when publication fails after its first target mutation', async () => {
        const { root, configPath } = await composeConsumer('interrupted-group')
        const initial = await syncGeneratedEnvironment({ configPath })
        expect(initial.kind).toBe('complete')
        if (initial.kind !== 'complete') return
        // Two outputs in the root change together: the guide names the new host, and the override
        // labels the new service.
        const paths = ['AGENTS.md', 'compose.cockpit.yml']
        const before = await bytes(root, paths)
        await guardAnotherHost(configPath)
        await writeFile(join(root, 'compose.yml'), `${await readFile(join(root, 'compose.yml'), 'utf8')}  worker:\n    image: node@sha256:${'9'.repeat(64)}\n`)
        let planted = false
        const outcome = await syncGeneratedEnvironment({ configPath }, {
            execute: async (step) => {
                const group = publicationGroups(step, 'publish').find(group => group.parent === '.' && group.entries.length > 1)
                if (!planted && group) {
                    planted = true
                    const stage = group.entries[1]!.stage
                    if (!stage) throw new Error('the synthetic publication stage is missing')
                    await writeFile(join(root, group.parent, stage), 'changed before publication\n')
                }
                return executeProbe(step)
            },
        })

        expect(outcome).toMatchObject({
            kind: 'refusal',
            diagnostics: [expect.objectContaining({ code: 'GENERATED_PUBLICATION_FAILED' })],
        })
        expect(await bytes(root, paths)).toEqual(before)
        expect((await readdir(root)).filter((name) => name.startsWith('.cockpit-'))).toEqual([])
    })

    it('retains recovery records when publication finalization is not confirmed', async () => {
        const { root, configPath } = await consumer('finalization-recovery')
        const initial = await syncGeneratedEnvironment({ configPath })
        expect(initial.kind).toBe('complete')
        await guardAnotherHost(configPath)
        let refused = false
        const outcome = await syncGeneratedEnvironment({ configPath }, {
            execute: async (step) => {
                if (!refused && step.labels.action === 'commit-batch') {
                    refused = true
                    return executeProbe(Object.freeze({ ...step, cwd: join(root, 'app') }))
                }
                return executeProbe(step)
            },
        })

        expect(outcome).toMatchObject({
            kind: 'refusal',
            diagnostics: [expect.objectContaining({ code: 'GENERATED_COMPENSATION_FAILED' })],
        })
        expect(refused).toBe(true)
        expect(await readFile(join(root, 'AGENTS.md'), 'utf8')).toContain('second.vendor.example.test')
        if (outcome.kind !== 'refusal') return
        const target = outcome.diagnostics[0]?.target
        if (!target) throw new Error('compensation diagnostic omitted the recovery target')
        const recovery = target.split('; inputs=')[1]
        if (!recovery) throw new Error('compensation diagnostic omitted the recovery inputs path')
        expect((await readdir(recovery)).some((name) => /^recovery-\d{4}\.json$/.test(name))).toBe(true)
        await rm(recovery, { recursive: true, force: true })
    })
})
