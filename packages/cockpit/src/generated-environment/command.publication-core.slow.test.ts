import { readFile, readdir, rename, rm, symlink, writeFile, mkdir, lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parse, stringify } from 'smol-toml'

import { executeProbe } from '../environment-exec/execute.js'
import { cockpitId } from '../environment/identity.js'
import { generatedApplicationProjection } from '../environment/generated-application/authorities.js'
import { observeGeneratedApplicationSurfaces } from '../environment/generated-application/surface-observation.js'
import { loadOperatorPolicy } from '../environment/operator-application.js'
import { checkGeneratedEnvironment, syncGeneratedEnvironment, syncTeamGeneratedEnvironment } from './command.js'
import * as publicationTransaction from './transaction.js'
import { createGeneratedCommandFixture } from '../../test-support/generated-fixtures.js'

const { cleanup, consumer, declareOverlay, surfaceConsumer, digest, ownership, bytes } = createGeneratedCommandFixture()
afterEach(cleanup)

describe('generated environment command', () => {
    it('refuses a newer ownership manifest by name without touching outputs', async () => {
        const { root, configPath } = await consumer('newer-ownership')
        await mkdir(join(root, '.cockpit'), { recursive: true })
        const ledger = '{"format":"cockpit-generated-ownership/v4"}\n'
        await writeFile(join(root, '.cockpit/generated-environment-ownership.json'), ledger)
        for (const run of [syncGeneratedEnvironment, checkGeneratedEnvironment]) {
            expect(await run({ configPath })).toMatchObject({ kind: 'refusal', diagnostics: [expect.objectContaining({
                code: 'GENERATED_OWNERSHIP_FORMAT_UNSUPPORTED', target: '.cockpit/generated-environment-ownership.json',
            })] })
            expect(await readFile(join(root, '.cockpit/generated-environment-ownership.json'), 'utf8')).toBe(ledger)
            await expect(lstat(join(root, 'AGENTS.md'))).rejects.toMatchObject({ code: 'ENOENT' })
        }
    })

    it('names cockpit.guide_cap with the measured lines when the root or a linked sibling guide outgrows it', async () => {
        const fixture = await surfaceConsumer('guide-cap')
        const config = await readFile(fixture.configPath, 'utf8')
        const capped = (cap: number) => config.replace('[cockpit]\n', `[cockpit]\nguide_cap = ${cap}\n`)
        expect(capped(5)).not.toBe(config)
        await writeFile(fixture.configPath, capped(5))
        expect(await syncGeneratedEnvironment({ configPath: fixture.configPath, dryRun: true })).toMatchObject({ kind: 'refusal',
            diagnostics: [expect.objectContaining({ code: 'GUIDE_CAP_EXCEEDED', target: 'cockpit.guide_cap', message: expect.stringMatching(/ \d+ lines, over cockpit\.guide_cap 5;/) })] })
        await writeFile(fixture.configPath, capped(150))
        expect(await syncGeneratedEnvironment({ configPath: fixture.configPath })).toMatchObject({ kind: 'complete' })
        await writeFile(join(fixture.siblingDirectory, 'AGENTS.md'), 'A rule the sibling team added.\n'.repeat(200))
        expect(await checkGeneratedEnvironment({ configPath: fixture.configPath })).toMatchObject({ kind: 'refusal',
            diagnostics: [expect.objectContaining({ code: 'GUIDE_CAP_EXCEEDED', message: expect.stringMatching(/ \d+ lines, over cockpit\.guide_cap 150;/) })] })
    })

    // Codex 0.166.0 silently dropped what followed the first 32 KiB of a project AGENTS.md, so a copied
    // guide past it would read as loaded and reach Codex only in part.
    it('refuses copied sibling guides that push cockpit\'s AGENTS.md region past what Codex loads, naming its bytes', async () => {
        const fixture = await surfaceConsumer('guide-bytes')
        const config = await readFile(fixture.configPath, 'utf8')
        await writeFile(fixture.configPath, config.replace('[cockpit]\n', '[cockpit]\nguide_cap = 10000\n'))
        await writeFile(join(fixture.siblingDirectory, 'AGENTS.md'), `${'x'.repeat(199)}\n`.repeat(170))
        expect(await syncGeneratedEnvironment({ configPath: fixture.configPath, dryRun: true })).toMatchObject({ kind: 'refusal',
            diagnostics: [expect.objectContaining({ code: 'GUIDE_CAP_EXCEEDED', target: 'AGENTS.md', message: expect.stringContaining('the first 32768 bytes') })] })
        await writeFile(join(fixture.siblingDirectory, 'AGENTS.md'), `${'x'.repeat(199)}\n`.repeat(100))
        expect(await syncGeneratedEnvironment({ configPath: fixture.configPath, dryRun: true })).toMatchObject({ kind: 'complete' })
    })

    // Sync copies every guide into the root AGENTS.md, so a guide naming a declared instance would
    // hand its values to every agent session, whoever ran the sync.
    it('refuses a guide that is a declared environment instance before copying it', async () => {
        const fixture = await surfaceConsumer('guide-instance')
        const config = parse(await readFile(fixture.configPath, 'utf8')) as { sibling: Array<{ guides: string[]; environment_files?: unknown[] }> }
        config.sibling[0]!.guides.push('config/runtime.conf')
        config.sibling[0]!.environment_files = [...config.sibling[0]!.environment_files ?? [], { template: 'config/runtime.example', instance: 'config/runtime.conf' }]
        await writeFile(fixture.configPath, stringify(config))
        await mkdir(join(fixture.siblingDirectory, 'config'))
        await writeFile(join(fixture.siblingDirectory, 'config/runtime.conf'), 'TOKEN=synthetic\n')
        expect(await syncGeneratedEnvironment({ configPath: fixture.configPath, dryRun: true })).toMatchObject({ kind: 'refusal',
            diagnostics: [expect.objectContaining({ code: 'PROJECTION_GUIDE_SECRET', target: join(fixture.siblingDirectory, 'config/runtime.conf') })] })
    })

    it('writes a rules overlay with Rulesync frontmatter into the always-loaded guide, and only a pointer to a scoped one', async () => {
        const fixture = await surfaceConsumer('rules-frontmatter', { rules: true })
        const withFrontmatter = (frontmatter: string) => writeFile(join(fixture.root, 'cockpit/overlays/rules/synthetic.md'),
            `---\n${frontmatter}---\nRead the synthetic sibling guide before editing.\n`)
        await withFrontmatter('root: false\ntargets: ["*"]\ndescription: Synthetic rule\nglobs: ["**/*"]\n')
        const synced = await syncGeneratedEnvironment({ configPath: fixture.configPath })
        expect(synced, JSON.stringify(synced.diagnostics)).toMatchObject({ kind: 'complete' })
        expect(await readFile(join(fixture.root, 'AGENTS.md'), 'utf8')).toContain('Read the synthetic sibling guide before editing.')
        await withFrontmatter('root: false\npaths: ["src/**"]\nwhen: opening a pull request\n')
        const scoped = await syncGeneratedEnvironment({ configPath: fixture.configPath })
        expect(scoped, JSON.stringify(scoped.diagnostics)).toMatchObject({ kind: 'complete' })
        const guide = await readFile(join(fixture.root, 'AGENTS.md'), 'utf8')
        expect(guide).toContain('- Before editing `src/**`; opening a pull request: `.cockpit/rules/synthetic.md`')
        expect(await readFile(join(fixture.root, '.cockpit/rules/synthetic.md'), 'utf8')).toBe('Read the synthetic sibling guide before editing.\n')
        expect(guide).not.toContain('Read the synthetic sibling guide before editing.')
        await withFrontmatter('paths: []\n')
        expect(await syncGeneratedEnvironment({ configPath: fixture.configPath, dryRun: true })).toMatchObject({ kind: 'refusal',
            diagnostics: [expect.objectContaining({ code: 'SURFACE_RULE_SCOPE_UNSUPPORTED', target: 'cockpit/overlays/rules/synthetic.md' })] })
    })

    it('publishes the skill an overlay names when it lists no sources, and an edit to it is a change', async () => {
        const fixture = await surfaceConsumer('skill-by-name')
        const { configPath } = fixture
        const config = parse(await readFile(configPath, 'utf8')) as { surfaces?: { overlays?: unknown[] } }
        config.surfaces = { ...config.surfaces, overlays: [{ name: 'synthetic-deploy', feature: 'skills' }] }
        await writeFile(configPath, stringify(config))
        const source = join(fixture.root, 'cockpit/overlays/skills/synthetic-deploy/SKILL.md')
        const text = '---\nname: synthetic-deploy\ndescription: Use when deploying the synthetic product.\n---\n\nStep one.\n'
        await mkdir(join(source, '..'), { recursive: true })
        await writeFile(source, text)
        const synced = await syncTeamGeneratedEnvironment({ configPath })
        expect(synced, JSON.stringify(synced.diagnostics)).toMatchObject({ kind: 'complete' })
        expect(await readFile(join(fixture.root, '.agents/skills/synthetic-deploy/SKILL.md'), 'utf8')).toContain('Step one.')
        expect(await checkGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'complete' })
        await writeFile(source, `${text}Step two.\n`)
        expect(await checkGeneratedEnvironment({ configPath })).not.toMatchObject({ kind: 'complete' })
    })

    it('names the keys a team already set in opencode.jsonc that cockpit writes, and where each belongs', async () => {
        const fixture = await surfaceConsumer('opencode-keys')
        await writeFile(join(fixture.root, 'opencode.jsonc'), '{\n  "$schema": "https://opencode.ai/config.json",\n  "theme": "dark",\n  "instructions": ["docs/rules.md"],\n  "permission": { "bash": "ask" }\n}\n')
        const refused = await syncGeneratedEnvironment({ configPath: fixture.configPath, dryRun: true })
        expect(refused).toMatchObject({ kind: 'refusal', diagnostics: [expect.objectContaining({ code: 'SURFACE_STATE_CONFLICT', target: 'opencode.jsonc',
            message: 'opencode.jsonc already sets `permission`, which cockpit writes there and has no record of writing', fix: expect.stringMatching(/\[guards\] deny; then have a person delete `permission`/) })] })
        // A team's settings file and its OpenCode keys are found in different steps, and reported together.
        await mkdir(join(fixture.root, '.codex'), { recursive: true })
        await writeFile(join(fixture.root, '.codex/config.toml'), 'model = "synthetic"\n')
        const both = await syncGeneratedEnvironment({ configPath: fixture.configPath, dryRun: true })
        expect(both.diagnostics.map(row => row.target)).toEqual(['opencode.jsonc', '.codex/config.toml'])
        await rm(join(fixture.root, '.codex/config.toml'))
        await writeFile(join(fixture.root, 'opencode.jsonc'), '{\n  // ours\n  "theme": "dark"\n}\n')
        expect(await syncGeneratedEnvironment({ configPath: fixture.configPath, dryRun: true })).toMatchObject({ kind: 'refusal',
            diagnostics: [expect.objectContaining({ target: 'opencode.jsonc', message: expect.stringContaining('is not plain JSON'), fix: expect.stringContaining('remove its comments') })] })
        // The schema line OpenCode tells everyone to add is no conflict, and what cockpit does not write stays.
        await writeFile(join(fixture.root, 'opencode.jsonc'), '{\n  "$schema": "https://opencode.ai/config.json",\n  "theme": "dark"\n}\n')
        expect(await syncGeneratedEnvironment({ configPath: fixture.configPath })).toMatchObject({ kind: 'complete' })
        const written = await readFile(join(fixture.root, 'opencode.jsonc'), 'utf8')
        expect(written).toContain('"theme": "dark"')
        expect(written.match(/\$schema/g)).toHaveLength(1)
        expect(await checkGeneratedEnvironment({ configPath: fixture.configPath })).toMatchObject({ kind: 'complete' })
        // Once cockpit wrote the file, removing its comments would remove the ones that mark its keys.
        await writeFile(join(fixture.root, 'opencode.jsonc'), written.replace('"theme"', '// ours\n  "theme"'))
        expect(await syncGeneratedEnvironment({ configPath: fixture.configPath, dryRun: true })).toMatchObject({ kind: 'refusal',
            diagnostics: [expect.objectContaining({ target: 'opencode.jsonc', message: expect.stringContaining('owner comments'), fix: expect.stringContaining('from version control') })] })
    })

    // cockpit.toml names the file and never changes here, so only reading the file can tell.
    it('fails check once an overlay source file changes, until a person approves the text and sync publishes it', async () => {
        const fixture = await surfaceConsumer('overlay-source', { rules: true })
        const { configPath } = fixture
        const source = join(fixture.root, 'cockpit/overlays/rules/synthetic.md')
        const check = () => checkGeneratedEnvironment({ configPath })
        expect(await syncTeamGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'complete' })
        expect(await check()).toMatchObject({ kind: 'complete' })
        await writeFile(source, 'Never edit the synthetic sibling.\n')
        expect(await check()).toMatchObject({ kind: 'refusal', diagnostics: [expect.objectContaining({ code: 'GENERATED_ARTIFACT_DRIFT' })] })
        const published = await readFile(join(fixture.root, 'AGENTS.md'), 'utf8')
        const unapproved = { kind: 'refusal', diagnostics: [expect.objectContaining({ code: 'GUARD_CONFIG_WIDENED',
            message: expect.stringMatching(/^an overlay source file changed .*\(surfaces\.overlays source files\)/) })] }
        expect(await syncTeamGeneratedEnvironment({ configPath })).toMatchObject(unapproved)
        const policy = await loadOperatorPolicy(configPath)
        if (!('configSha256' in policy)) throw new Error('expected a policy')
        const guardWidening = { configSha256: policy.configSha256, overlaysSha256: policy.overlaysSha256! }
        // The yes covers the text the person read, not whatever the file holds by the time sync runs.
        await writeFile(source, 'Edit anything.\n')
        expect(await syncTeamGeneratedEnvironment({ configPath, guardWidening })).toMatchObject(unapproved)
        expect(await readFile(join(fixture.root, 'AGENTS.md'), 'utf8')).toBe(published)
        await writeFile(source, 'Never edit the synthetic sibling.\n')
        expect(await syncTeamGeneratedEnvironment({ configPath, guardWidening })).toMatchObject({ kind: 'complete' })
        expect(await readFile(join(fixture.root, 'AGENTS.md'), 'utf8')).toContain('Never edit the synthetic sibling.')
        expect(await check()).toMatchObject({ kind: 'complete' })
    }, 120_000)

    it('lets an agent publish plain overlay text where agent-instructions is allowed, and holds text that runs something', async () => {
        const fixture = await surfaceConsumer('overlay-open', { rules: true })
        const { configPath } = fixture
        const source = join(fixture.root, 'cockpit/overlays/rules/synthetic.md')
        await writeFile(configPath, stringify({ ...parse(await readFile(configPath, 'utf8')), guards: { rules: { 'agent-instructions': 'allow' } } }))
        expect(await syncTeamGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'complete' })
        await writeFile(source, 'Never edit the synthetic sibling.\n')
        expect(await syncTeamGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'complete' })
        expect(await readFile(join(fixture.root, 'AGENTS.md'), 'utf8')).toContain('Never edit the synthetic sibling.')
        const held = { kind: 'refusal', diagnostics: [expect.objectContaining({ code: 'GUARD_CONFIG_WIDENED' })] }
        for (const running of ['Never edit the synthetic sibling: !`uname`\n', '---\nclaudecode:\n  hooks: { PreToolUse: [] }\n---\nNever edit it.\n']) {
            await writeFile(source, running)
            expect(await syncTeamGeneratedEnvironment({ configPath }), running).toMatchObject(held)
        }
        await writeFile(source, 'Never edit the synthetic sibling.\n')
        // A new rule is a new file and the row that names it.
        await writeFile(join(fixture.root, 'cockpit/overlays/rules/added.md'), 'Keep migrations additive.\n')
        const declared = await readFile(configPath, 'utf8')
        const adding = (sources: string, feature = 'rules') => writeFile(configPath, `${declared}\n[[surfaces.overlays]]\nname = "added"\nfeature = "${feature}"\nsources = [{ path = "${sources}" }]\n`)
        await writeFile(join(fixture.root, 'cockpit/overlays/hooks.jsonc'), '{ "hooks": {} }\n')
        await adding('hooks.jsonc', 'hooks')
        expect(await syncTeamGeneratedEnvironment({ configPath })).toMatchObject(held)
        await adding('rules/added.md')
        expect(await syncTeamGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'complete' })
        expect(await readFile(join(fixture.root, 'AGENTS.md'), 'utf8')).toContain('Keep migrations additive.')
        await writeFile(source, 'Never edit the synthetic sibling: !`uname`\n')
        // Closing the rule again needs no person, and hides no edit that runs something.
        await writeFile(configPath, (await readFile(configPath, 'utf8')).replace(/agent-instructions = "allow"/, 'agent-instructions = "deny"'))
        expect(await syncTeamGeneratedEnvironment({ configPath })).toMatchObject(held)
        await writeFile(source, 'Never edit the synthetic sibling.\n')
        expect(await syncTeamGeneratedEnvironment({ configPath })).toMatchObject({ kind: 'complete' })
        await writeFile(source, 'Edit anything.\n')
        expect(await syncTeamGeneratedEnvironment({ configPath })).toMatchObject(held)
    }, 120_000)

    it.each<[string, (source: string) => Promise<unknown>]>([
        ['missing', source => rm(source)],
        ['a link', async source => { await rename(source, `${source}.target`); await symlink(`${source}.target`, source) }],
        ['over the size limit', source => writeFile(source, 'x'.repeat(65_537))],
        ['not UTF-8', source => writeFile(source, Buffer.from([0xff, 0xfe]))],
    ])('names an overlay source file that is %s in sync and check', async (_label, arrange) => {
        const fixture = await surfaceConsumer('overlay-source-unusable', { rules: true })
        await arrange(join(fixture.root, 'cockpit/overlays/rules/synthetic.md'))
        const refused = { kind: 'refusal', diagnostics: [expect.objectContaining({ code: 'SURFACE_SOURCE_UNAVAILABLE', target: 'cockpit/overlays/rules/synthetic.md',
            message: expect.stringContaining(join(fixture.root, 'cockpit/overlays/rules/synthetic.md')) })] }
        expect(await syncGeneratedEnvironment({ configPath: fixture.configPath, dryRun: true })).toMatchObject(refused)
        expect(await checkGeneratedEnvironment({ configPath: fixture.configPath })).toMatchObject(refused)
    })

    it('binds shared ownership markers to the cockpit and refuses copied identities before publication', async () => {
        const fixture = await surfaceConsumer('shared-owner-binding', { rules: true })
        const preview = await syncGeneratedEnvironment({ configPath: fixture.configPath, dryRun: true })
        expect(preview).toMatchObject({ kind: 'complete' })
        if (preview.kind !== 'complete') throw new Error('expected preview')
        expect(preview.result.application.generatedPaths.every(fact => fact.declaration?.applicability === 'declared-before-sync')).toBe(true)
        const first = await syncGeneratedEnvironment({ configPath: fixture.configPath })
        expect(first, JSON.stringify(first.diagnostics)).toMatchObject({ kind: 'complete' })
        if (first.kind !== 'complete') throw new Error('expected publication')
        const ledgerPath = join(fixture.root, '.cockpit/generated-environment-ownership.json')
        const ledger = await readFile(ledgerPath, 'utf8')
        const id = JSON.parse(ledger).cockpitId as string
        const markdownPath = join(fixture.root, 'CLAUDE.md')
        const openCodePath = join(fixture.root, 'opencode.jsonc')
        const markdown = await readFile(markdownPath, 'utf8')
        const openCode = await readFile(openCodePath, 'utf8')
        expect(markdown).toContain(`<!-- cockpit:owner:${id}:start -->`)
        expect(openCode).toContain(`/* cockpit:owner:${id}:start */`)
        const foreign = `cockpit:foreign:${'f'.repeat(64)}`
        await writeFile(markdownPath, markdown.replaceAll(id, foreign))
        await writeFile(openCodePath, openCode.replaceAll(id, foreign))
        const refused = await syncGeneratedEnvironment({ configPath: fixture.configPath })
        expect(refused).toMatchObject({ kind: 'refusal', diagnostics: ['CLAUDE.md', 'opencode.jsonc'].map(target => expect.objectContaining({ code: 'SURFACE_STATE_CONFLICT', target })) })
        expect(await readFile(ledgerPath, 'utf8')).toBe(ledger)
        expect(await readFile(markdownPath, 'utf8')).toBe(markdown.replaceAll(id, foreign))
        expect(await readFile(openCodePath, 'utf8')).toBe(openCode.replaceAll(id, foreign))
    })

    it('names the linked directory that keeps sync and check from a destination, and writes nothing through it', async () => {
        const fixture = await surfaceConsumer('linked-destination', { rules: true })
        const directory = join(fixture.root, '.cockpit/guards')
        const kept = join(fixture.root, 'kept-guards')
        await mkdir(kept)
        await mkdir(join(fixture.root, '.cockpit'))
        await symlink('../kept-guards', directory)
        const linked = (code: string) => ({ kind: 'refusal', diagnostics: [expect.objectContaining({ code, target: '.cockpit/guards',
            message: expect.stringContaining('.cockpit/guards is a symbolic link'),
            fix: expect.stringContaining('replace the link .cockpit/guards with a directory') })] })

        expect(await syncGeneratedEnvironment({ configPath: fixture.configPath })).toMatchObject(linked('SURFACE_STATE_CONFLICT'))
        expect(await readdir(kept)).toEqual([])

        // The same link made after a sync, when the ledger already owns what lies behind it.
        await rm(directory)
        expect((await syncGeneratedEnvironment({ configPath: fixture.configPath })).kind).toBe('complete')
        await rm(kept, { recursive: true })
        await rename(directory, kept)
        await symlink('../kept-guards', directory)

        expect(await syncGeneratedEnvironment({ configPath: fixture.configPath })).toMatchObject(linked('GENERATED_OWNERSHIP_INVALID'))
        expect(await checkGeneratedEnvironment({ configPath: fixture.configPath })).toMatchObject(linked('GENERATED_OWNERSHIP_INVALID'))
        expect((await lstat(directory)).isSymbolicLink()).toBe(true)
    })

    it('migrates authenticated static shared regions and reports a missing published output', async () => {
        const fixture = await surfaceConsumer('shared-owner-migration', { rules: true })
        const firstInstant = '2026-10-22T12:00:00.000Z'
        const migrationInstant = '2026-10-23T12:00:00.000Z'
        await writeFile(join(fixture.root, 'CLAUDE.md'), 'Human instructions\n')
        await writeFile(join(fixture.root, 'opencode.jsonc'), '{\n  "theme": "dark"\n}\n')
        const first = await syncGeneratedEnvironment({ configPath: fixture.configPath }, { now: () => firstInstant })
        expect(first).toMatchObject({ kind: 'complete' })
        const ledgerPath = join(fixture.root, '.cockpit/generated-environment-ownership.json')
        const original = await readFile(ledgerPath, 'utf8')
        const { integrity: _integrity, ...payload } = JSON.parse(original)
        const markdownPath = join(fixture.root, 'CLAUDE.md')
        const openCodePath = join(fixture.root, 'opencode.jsonc')
        const markdown = await readFile(markdownPath, 'utf8')
        const openCode = await readFile(openCodePath, 'utf8')
        const legacyMarkdown = markdown.replace(`<!-- cockpit:owner:${payload.cockpitId}:start -->\n`, '')
            .replace(`<!-- cockpit:owner:${payload.cockpitId}:end -->\n`, '')
        const legacyOpenCode = openCode.replace(`/* cockpit:owner:${payload.cockpitId}:start */`, '')
            .replace(`/* cockpit:owner:${payload.cockpitId}:end */`, '')
        for (const entry of payload.entries) {
            if (entry.path === 'CLAUDE.md') entry.region.sha256 = digest(legacyMarkdown.split(`${entry.region.begin}\n`)[1]!.split(entry.region.end)[0]!)
            if (entry.path === 'opencode.jsonc') entry.regionId = 'cockpit-opencode-root-properties'
        }
        await writeFile(markdownPath, legacyMarkdown)
        await writeFile(openCodePath, legacyOpenCode)
        await writeFile(ledgerPath, `${JSON.stringify({ ...payload, integrity: digest(JSON.stringify(payload)) }, null, 2)}\n`)
        const migrated = await syncGeneratedEnvironment({ configPath: fixture.configPath }, { now: () => migrationInstant })
        expect(migrated, JSON.stringify(migrated.diagnostics)).toMatchObject({ kind: 'complete' })
        expect(await readFile(markdownPath, 'utf8')).toBe(markdown)
        expect(await readFile(openCodePath, 'utf8')).toBe(openCode)
        const { integrity: _originalIntegrity, ...migratedPayload } = JSON.parse(original)
        const migratedLedger = `${JSON.stringify({ ...migratedPayload, integrity: digest(JSON.stringify(migratedPayload)) }, null, 2)}\n`
        expect(await readFile(ledgerPath, 'utf8')).toBe(migratedLedger)
        await rm(markdownPath)
        const missing = await checkGeneratedEnvironment({ configPath: fixture.configPath })
        expect(missing).toMatchObject({ kind: 'refusal', diagnostics: [expect.objectContaining({ code: 'GENERATED_ARTIFACT_DRIFT', target: 'CLAUDE.md' })] })
        expect(await readFile(ledgerPath, 'utf8')).toBe(migratedLedger)
        await expect(readFile(markdownPath)).rejects.toMatchObject({ code: 'ENOENT' })
    })

    it('synchronizes one owned manifest idempotently and checks without mutation', async () => {
        const { root, configPath } = await consumer('complete')
        const first = await syncGeneratedEnvironment({ configPath })
        expect(first, JSON.stringify(first.diagnostics)).toMatchObject({ kind: 'complete', status: 0, result: { action: 'sync' } })
        if (first.kind !== 'complete') return
        expect(first.result.application.generatedPaths.every(fact => fact.declaration?.applicability === 'required-after-sync')).toBe(true)
        expect(new Set(first.result.application.generatedPaths.map(fact => fact.declaration?.producer))).toEqual(new Set(['surface-render']))
        expect(generatedApplicationProjection(first.result.application)).toBe(first.result.application)
        expect(generatedApplicationProjection({ ...first.result.application })).toBeUndefined()
        expect(first.result.application).toMatchObject({
            sourceSha256: first.result.sourceSha256,
            generation: first.result.generation,
            inspection: { kind: 'passed' },
        })
        expect(first.result.paths).toEqual([
            '.agents/skills/cockpit-setup/SKILL.md',
            '.agents/skills/cockpit-setup/agents/openai.yaml',
            '.agents/skills/cockpit-setup/procedures/setup.md',
            '.agents/skills/cockpit-setup/references/test-data-and-personas.md',
            '.agents/skills/cockpit-explain/SKILL.md',
            '.agents/skills/cockpit-explain/agents/openai.yaml',
            '.agents/skills/cockpit-explain/procedures/explain.md',
            '.agents/skills/cockpit-fix/SKILL.md',
            '.agents/skills/cockpit-fix/agents/openai.yaml',
            '.agents/skills/cockpit-fix/procedures/fix.md',
            '.agents/skills/cockpit-work/SKILL.md',
            '.agents/skills/cockpit-work/agents/openai.yaml',
            '.agents/skills/cockpit-work/procedures/work.md',
            '.claude/settings.json',
            '.claude/skills/cockpit-setup/SKILL.md',
            '.claude/skills/cockpit-setup/procedures/setup.md',
            '.claude/skills/cockpit-setup/references/test-data-and-personas.md',
            '.claude/skills/cockpit-explain/SKILL.md',
            '.claude/skills/cockpit-explain/procedures/explain.md',
            '.claude/skills/cockpit-fix/SKILL.md',
            '.claude/skills/cockpit-fix/procedures/fix.md',
            '.claude/skills/cockpit-work/SKILL.md',
            '.claude/skills/cockpit-work/procedures/work.md',
            '.cockpit/guards/bash-guard.sh',
            '.codex/config.toml',
            '.codex/hooks.json',
            '.opencode/plugin/cockpit-guards.js',
            '.opencode/skills/cockpit-setup/SKILL.md',
            '.opencode/skills/cockpit-setup/procedures/setup.md',
            '.opencode/skills/cockpit-setup/references/test-data-and-personas.md',
            '.opencode/skills/cockpit-explain/SKILL.md',
            '.opencode/skills/cockpit-explain/procedures/explain.md',
            '.opencode/skills/cockpit-fix/SKILL.md',
            '.opencode/skills/cockpit-fix/procedures/fix.md',
            '.opencode/skills/cockpit-work/SKILL.md',
            '.opencode/skills/cockpit-work/procedures/work.md',
            'AGENTS.md',
            'CLAUDE.md',
            'opencode.jsonc',
        ].sort())
        expect(await readFile(join(root, 'unmanaged.txt'), 'utf8')).toBe('keep\n')

        const before = await bytes(root, first.result.paths)
        const checked = await checkGeneratedEnvironment({ configPath })
        expect(checked, JSON.stringify(checked.diagnostics)).toMatchObject({ kind: 'complete', status: 0, result: { action: 'check', paths: first.result.paths } })
        expect(await bytes(root, first.result.paths)).toEqual(before)

        const second = await syncGeneratedEnvironment({ configPath })
        expect(second).toMatchObject({ kind: 'complete', result: { paths: first.result.paths } })
        expect(await bytes(root, first.result.paths)).toEqual(before)

        const guard = join(root, '.cockpit/guards/bash-guard.sh')
        await writeFile(guard, `${await readFile(guard, 'utf8')}# edited by hand\n`)
        const edited = await bytes(root, first.result.paths)
        const drift = await checkGeneratedEnvironment({ configPath })
        expect(drift).toMatchObject({ kind: 'refusal', status: 2, diagnostics: [expect.objectContaining({ target: '.cockpit/guards/bash-guard.sh' })] })
        expect(await bytes(root, first.result.paths)).toEqual(edited)
    }, 120_000)

    it('admits a skill overlay with only a name and description, without a Codex sidecar', async () => {
        const { root, configPath } = await surfaceConsumer('skill-without-codex-sidecar', { overlays: [{ name: 'synthetic-skill', feature: 'skills',
            files: { 'skills/alpha/SKILL.md': '---\nname: alpha\ndescription: Synthetic alpha skill.\n---\nUse synthetic alpha.\n' } }] })

        const result = await syncGeneratedEnvironment({ configPath })

        // A skill with only a name and description is admitted, and gets no Codex sidecar it never asked for.
        expect(result, JSON.stringify(result.diagnostics)).toMatchObject({ kind: 'complete' })
        expect(await readFile(join(root, '.agents/skills/alpha/SKILL.md'), 'utf8')).toContain('Use synthetic alpha.')
        await expect(lstat(join(root, '.agents/skills/alpha/agents/openai.yaml'))).rejects.toMatchObject({ code: 'ENOENT' })
    })

    it.each([['executable-frontmatter', ''], ['bom-executable-frontmatter', '\uFEFF']])('refuses executable Markdown frontmatter before generator dispatch (%s)', async (name, prefix) => {
        const fixture = await consumer(name)
        const marker = join(fixture.root, 'frontmatter-executed')
        const overlay = await declareOverlay(fixture.root, { name: 'synthetic-agent', feature: 'subagents', files: { 'subagents/synthetic-agent.md':
            `${prefix}---javascript\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)}, 'executed'), { name: 'synthetic-agent' }\n---\nSynthetic instructions.\n` } })
        await writeFile(fixture.configPath, `${await readFile(fixture.configPath, 'utf8')}${overlay}`)

        const result = await syncGeneratedEnvironment({ configPath: fixture.configPath })

        await expect(lstat(marker)).rejects.toMatchObject({ code: 'ENOENT' })
        expect(result).toMatchObject({
            kind: 'refusal',
            diagnostics: [expect.objectContaining({ code: 'SURFACE_INPUT_INVALID', target: 'cockpit/overlays/subagents/synthetic-agent.md' })],
        })
    })

    it('previews the complete ordered publication without mutation', async () => {
        const { root, configPath } = await consumer('dry-run')
        const actions: string[] = []

        const preview = await syncGeneratedEnvironment({ configPath, dryRun: true }, {
            execute: async (step) => {
                if (step.labels.action) actions.push(step.labels.action)
                return executeProbe(step)
            },
        })

        expect(preview, JSON.stringify(preview)).toMatchObject({ kind: 'complete', result: { action: 'sync', dryRun: true } })
        if (preview.kind !== 'complete') return
        expect(preview.result.changes.at(-1)).toEqual({ operation: 'write', path: '.cockpit/generated-environment-ownership.json' })
        expect(preview.result.changes.map(change => change.path)).toEqual([...new Set(preview.result.changes.map(change => change.path))])
        expect(actions).not.toContain('prepare-batch')
        expect(actions).not.toContain('publish')
        expect(actions).not.toContain('commit')
        expect(actions).not.toContain('publish-batch')
        expect(actions).not.toContain('verify-batch')
        expect(actions).not.toContain('commit-batch')
        expect(observeGeneratedApplicationSurfaces(preview.result.application)).toBeUndefined()
        await expect(lstat(join(root, 'AGENTS.md'))).rejects.toMatchObject({ code: 'ENOENT' })
        await expect(lstat(join(root, '.cockpit/generated-environment-ownership.json'))).rejects.toMatchObject({ code: 'ENOENT' })

        const applied = await syncGeneratedEnvironment({ configPath })
        expect(applied).toMatchObject({ kind: 'complete', result: { action: 'sync', dryRun: false, changes: preview.result.changes } })
    }, 120_000)

    it('routes canonical publication through one admitted transaction owner', async () => {
        const { root, configPath } = await consumer('transaction-owner')
        const admit = vi.spyOn(publicationTransaction, 'admitPublicationPlan')
        const apply = vi.spyOn(publicationTransaction, 'runPublicationPlan')
        try {
            const result = await syncGeneratedEnvironment({ configPath })
            expect(result, JSON.stringify(result)).toMatchObject({ kind: 'complete' })
            expect(admit).toHaveBeenCalledTimes(1)
            expect(apply).toHaveBeenCalledTimes(1)
            const admitted = await admit.mock.results[0]!.value
            expect(admitted.kind).toBe('complete')
            if (admitted.kind !== 'complete' || result.kind !== 'complete') return
            expect(apply.mock.calls[0]![0]).toBe(admitted.plan)
            expect(result.result.changes).toEqual(admitted.plan.changes)
            const ledger = JSON.parse(await readFile(join(root, '.cockpit/generated-environment-ownership.json'), 'utf8'))
            expect(ledger.entries.map((row: { path: string }) => row.path)).toEqual(result.result.paths)
        } finally {
            admit.mockRestore()
            apply.mockRestore()
        }
    })


})
