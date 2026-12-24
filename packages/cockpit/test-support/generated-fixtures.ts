import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { readFile, rm, writeFile, mkdir, realpath, lstat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { mkdtemp } from 'node:fs/promises'
import { expect } from 'vitest'

import type { ExecutionStep } from '../src/environment/contract.js'
import {
    type GeneratedEnvironmentCommandAdapters,
    type GeneratedStaleRemovalApprovalRequest,
} from '../src/environment/generated-application/shared.js'
import { syncGeneratedEnvironment } from '../src/generated-environment/command.js'
import { mcpApprovalDigest } from '../src/surfaces/mcp.js'

/** The groups one publication helper step carries; empty for any other step. */
export function publicationRequestGroups(step: ExecutionStep, action: 'prepare' | 'publish' | 'commit'): readonly {
    readonly parent: string
    readonly entries: readonly Record<string, unknown>[]
}[] {
    if (step.labels.action !== `${action}-batch`) return []
    return (JSON.parse(step.argv[3]!) as { groups: readonly { parent: string; entries: readonly Record<string, unknown>[] }[] }).groups
}

/** The staged input files a prepare step copies into its stages, in request input order. */
export function stagedPublicationInputs(step: ExecutionStep): readonly string[] {
    return step.labels.action === 'prepare-batch' ? step.argv.slice(4) : []
}

export function createGeneratedCommandFixture() {
    const fixture = resolve('fixtures/registries/generated-environment.toml')
    const roots: string[] = []

    function canonicalOutputRead(step: ExecutionStep, root: string, outputPaths: readonly string[]) {
        if (step.cwd === root && ['read-batch', 'read-file'].includes(step.labels.action)) {
            const request = JSON.parse(step.argv[3]!) as {
                action: string
                entries?: { action: string; segments: string[]; name: string; maxBytes: number }[]
                segments: string[]; name: string; maxBytes: number
            }
            const entries = (request.action === 'read-batch' ? request.entries! : [request])
                .filter(entry => entry.action === 'read-file')
                .map(entry => ({ path: [...entry.segments, entry.name].join('/'), maxBytes: entry.maxBytes, action: entry.action }))
                .filter(entry => outputPaths.includes(entry.path))
            if (entries.length > 0) return { action: request.action, entries }
        }
        return undefined
    }

    function publicationGroups(step: ExecutionStep, action: 'prepare' | 'publish' | 'commit'): readonly {
        parent: string
        entries: readonly { stage: string | null }[]
    }[] {
        return publicationRequestGroups(step, action) as readonly { parent: string; entries: readonly { stage: string | null }[] }[]
    }

    async function cleanup() {
        await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
    }

    async function consumer(name: string, parentDirectory?: string) {
        const root = await realpath(await mkdtemp(join(parentDirectory ?? tmpdir(), `cockpit-generated-${name}-`)))
        // A supplied parent owns cleanup for its nested fixture estate.
        if (parentDirectory === undefined) roots.push(root)
        const configPath = join(root, 'cockpit.toml')
        const declaration = (await readFile(fixture, 'utf8')).replace(
            'name = "generated-environment"', 'name = "generated-environment"\nsiblings_root = "."',
        )
        await writeFile(configPath, declaration)
        await mkdir(join(root, 'app'), { recursive: true })
        await writeFile(join(root, 'unmanaged.txt'), 'keep\n')
        return { root, configPath }
    }

    // The same cockpit running its own compose.yml, so sync also owns compose.cockpit.yml. Sync and
    // its ownership render read the Compose file directly; only check needs a Docker CLI, and
    // `services` is what Compose reports for that file, for a check run against stubComposeTopology.
    async function composeConsumer(name: string, parentDirectory?: string) {
        const result = await consumer(name, parentDirectory)
        await writeFile(result.configPath, `${await readFile(result.configPath, 'utf8')}\n[environment]\ncompose_files = ["compose.yml"]\n`)
        const image = `node@sha256:${'8'.repeat(64)}`
        const port = '127.0.0.1:${APP_HOST_PORT:-4100}:3000'
        await writeFile(join(result.root, 'compose.yml'), [
            'services:', '  app:', `    image: ${image}`, `    ports: ["${port}"]`, '    volumes: ["./app:/app"]', '',
        ].join('\n'))
        const services = { app: { image, ports: [port], volumes: [{ type: 'bind', source: join(result.root, 'app'), target: '/app' }] } }
        return { ...result, services }
    }

    /** An overlay with its source files' text, by their path below the cockpit root. */
    interface OverlayFixture {
        readonly name: string
        readonly feature: 'rules' | 'subagents' | 'skills' | 'hooks'
        readonly files: Readonly<Record<string, string>>
    }

    /** Writes the overlay's files below `root` and returns the declaration that names them. */
    async function declareOverlay(root: string, { name, feature, files }: OverlayFixture, extra = ''): Promise<string> {
        for (const [path, text] of Object.entries(files)) {
            await mkdir(dirname(join(root, path)), { recursive: true })
            await writeFile(join(root, path), text)
        }
        return `
    [[surfaces.overlays]]
    name = ${JSON.stringify(name)}
    feature = ${JSON.stringify(feature)}
    source = ${JSON.stringify(`surfaces/${name}.json`)}
    ${extra}
    sources = [${Object.keys(files).map(path => `{ path = ${JSON.stringify(path)} }`).join(', ')}]
    `
    }

    const RULES_OVERLAY: OverlayFixture = { name: 'synthetic-rules', feature: 'rules',
        files: { 'rules/synthetic.md': 'Read the synthetic sibling guide before editing.\n' } }

    async function skillOverlays(names: readonly string[]): Promise<readonly OverlayFixture[]> {
        const entryPoint = await readFile(resolve('packages/cockpit/surfaces/skills/cockpit-setup.skill.md'), 'utf8')
        const procedure = '---\nloading: pull\nbudget: uncapped\n---\n\nInspect the synthetic product-owned verification target.\n'
        return names.map(name => ({ name: `synthetic-${name}`, feature: 'skills', files: {
            [`skills/${name}/SKILL.md`]: entryPoint.replace('{{tool-equivalence}}', 'Use `Bash` in Claude Code, `shell` in Codex CLI, or `bash` in OpenCode.').replace('name: cockpit-setup', `name: ${name}`),
            [`skills/${name}/procedures/setup.md`]: procedure,
        } }))
    }

    async function surfaceConsumer(name: string, options: {
        readonly rules?: boolean
        readonly overlays?: readonly OverlayFixture[]
        /** The declaration of `approved-server` in the sibling's `.mcp.json`, which the configuration approves. */
        readonly mcp?: { readonly command: string; readonly envNames?: readonly string[] }
        readonly custom?: string
        readonly siblingDirectory?: string
        readonly parentDirectory?: string
    } = {}) {
        const result = await consumer(name, options.parentDirectory)
        const siblingDirectory = options.siblingDirectory ?? join(result.root, 'app')
        await mkdir(siblingDirectory, { recursive: true })
        await writeFile(join(siblingDirectory, 'AGENTS.md'), 'Synthetic sibling guide.\n')
        let declaration = (await readFile(result.configPath, 'utf8'))
            .replace('purpose = "Synthetic application"', 'purpose = "Synthetic application"\nguides = ["AGENTS.md"]')
        // `dir` must be relative, so the caller sets `siblings_root` to the parent of `siblingDirectory`.
        if (options.siblingDirectory) declaration += `
    [[sibling]]
    slug = "external"
    dir = ${JSON.stringify(basename(siblingDirectory))}
    mount = "always"
    acquire = "none"
    var = "EXTERNAL_DIR"
    purpose = "Synthetic external checkout"
    guides = ["AGENTS.md"]
    environment_files = [{ template = ".env.example", instance = ".env" }]
    `
        if (options.mcp) {
            declaration += `
    [sibling.derives]
    mcp_sources = [{ path = ".mcp.json" }]

    [mcp.approved]
    approved-server = "${mcpApprovalDigest({ command: options.mcp.command, args: [], cwd: siblingDirectory, envNames: [...options.mcp.envNames ?? []] }, result.root)}"
    `
        }
        for (const overlay of [...options.rules ? [RULES_OVERLAY] : [], ...options.overlays ?? []]) declaration += await declareOverlay(result.root, overlay)
        if (options.custom) declaration += options.custom
        await writeFile(result.configPath, declaration)
        return { ...result, siblingDirectory }
    }

    function digest(bytes: string | Uint8Array) {
        return createHash('sha256').update(bytes).digest('hex')
    }


    function staleRemovalAuthority(expected: readonly Readonly<{
        path: string
        kind: 'file' | 'symlink'
        sha256?: string
        target?: string
    }>[]): Pick<GeneratedEnvironmentCommandAdapters, 'authorizeStaleRemoval'> {
        return {
            authorizeStaleRemoval: async (request: GeneratedStaleRemovalApprovalRequest) => {
                expect(request).toMatchObject({
                    format: 'cockpit-stale-removal-request/v1',
                    entries: expected.map(entry => ({
                        path: entry.path,
                        current: {
                            kind: entry.kind,
                            ...(entry.sha256 ? { sha256: entry.sha256 } : {}),
                            ...(entry.target ? { target: entry.target } : {}),
                        },
                    })),
                })
                expect(request.digest).toMatch(/^[a-f0-9]{64}$/)
                return Object.freeze({ format: 'cockpit-stale-removal-approval/v1', digest: request.digest })
            },
        }
    }

    async function ownership(root: string) {
        return JSON.parse(await readFile(join(root, '.cockpit/generated-environment-ownership.json'), 'utf8')) as Record<string, unknown>
    }

    function runGeneratedGuard(root: string, path: string) {
        return spawnSync('/bin/bash', [join(root, '.cockpit/guards/bash-guard.sh'), '--harness', 'claudecode'], {
            cwd: root,
            input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Write', cwd: root,
                tool_input: { file_path: path, content: 'synthetic replacement' } }),
            encoding: 'utf8',
        })
    }

    async function bytes(root: string, paths: readonly string[]) {
        return Object.fromEntries(await Promise.all(paths.map(async (path) => [path, await readFile(join(root, path), 'utf8')])))
    }

    return { roots, cleanup, canonicalOutputRead, publicationGroups, consumer, composeConsumer, declareOverlay, skillOverlays, surfaceConsumer, digest, staleRemovalAuthority, ownership, runGeneratedGuard, bytes }
}
