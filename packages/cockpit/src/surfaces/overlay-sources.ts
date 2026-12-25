// Owns the text a surface overlay's source files hold: which paths a configuration names, and the one digest that
// says whether text a person approves changed. An overlay that lists no sources takes the one file its feature and name
// place; a skill's further files are listed, so that a file nobody declared is never published. Overlay text instructs
// agents and can register hooks, so a change to it waits for a person as an edit of cockpit.toml that widens does;
// cockpit.toml holds only the paths, so the guard identity records this digest beside the configuration's.
// `[guards.rules] agent-instructions = "allow"` leaves plain instructions out of it; text that can run something stays in.
import { join } from 'node:path'

import { readBoundedFile } from '../bounded-read.js'
import { hasErrorCode } from '../environment/contract.js'
import { instructionRisk } from '../guards/instruction-frontmatter.js'
import { guardRuleAction, type GuardRuleOverrides } from '../guards/rules.js'
import { markdownFrontmatter } from '../markdown-frontmatter.js'
import { sha256Hex } from '../sha256.js'
import { OVERLAY_SOURCE_ROOT, SURFACE_FILE_MAX_BYTES, type SurfaceFeature } from './contract.js'

type OverlayDeclaration = Readonly<{ name: string; feature: SurfaceFeature; sources?: readonly Readonly<{ path: string }>[] | undefined }>
type OverlayDeclarations = Readonly<{ surfaces: Readonly<{ overlays: readonly OverlayDeclaration[] }> }>
type OverlaySource = Readonly<{ path: string; bytes: string | Uint8Array }>

/** Each overlay with its source files, the one its feature and name place where it lists none. */
export function resolveOverlays<Overlay extends OverlayDeclaration>(config: Readonly<{ surfaces: Readonly<{ overlays: readonly Overlay[] }> }>) {
    return config.surfaces.overlays.map(overlay => ({ ...overlay, sources: overlay.sources ?? [{ path: overlay.feature === 'hooks' ? 'hooks.jsonc'
        : overlay.feature === 'skills' ? `skills/${overlay.name}/SKILL.md` : `${overlay.feature}/${overlay.name}.md` }] }))
}

/** The file that holds the source declared as `path`, below the cockpit root. */
export const overlaySourceFile = (path: string): string => `${OVERLAY_SOURCE_ROOT}/${path}`

/** Whether `[guards.rules]` lets an agent publish rules, skills and agents that only instruct. */
export const overlayTextOpen = (config: Readonly<{ guards: Readonly<{ rules?: GuardRuleOverrides | undefined }> }>): boolean =>
    guardRuleAction('agent-instructions', config.guards.rules) === 'allow'

// What runs something, or runs it without asking, wherever a frontmatter sets it: a section such as `claudecode:` reaches
// that tool's own frontmatter.
const RUNNING_KEY = /^(?:hooks|mcp-?servers|permission-?mode)$/i

function setsRunningKey(value: unknown): boolean {
    return value !== null && typeof value === 'object'
        && Object.entries(value).some(([key, item]) => RUNNING_KEY.test(key.trim()) || setsRunningKey(item))
}

/** Whether a source can run something by being loaded: hooks do, and so does a rule, skill or agent that registers or embeds one. */
function runsSomething({ path, bytes }: OverlaySource): boolean {
    if (path === 'hooks.jsonc') return true
    const text = typeof bytes === 'string' ? bytes : new TextDecoder().decode(bytes)
    if (instructionRisk(text) !== undefined) return true
    const frontmatter = markdownFrontmatter(text)
    return frontmatter.kind === 'invalid' || frontmatter.kind === 'present' && setsRunningKey(frontmatter.value)
}

/** One digest over the declared path and content of overlay sources, whatever order they are declared in. */
export function overlaySourcesSha256(sources: readonly OverlaySource[]): string {
    return sha256Hex(JSON.stringify(sources.map(({ path, bytes }) => [path, sha256Hex(bytes)]).sort(([left], [right]) => left! < right! ? -1 : 1)))
}

/**
 * The digest of the sources a person approves under `config`: every one, or, with plain instructions open to agents, those
 * that can run something. `running` is always of the latter, for judging a configuration that has just closed the rule.
 */
export interface OverlayDigests { readonly approved: string; readonly running: string }

export function overlayDigests(sources: readonly OverlaySource[], open: boolean): OverlayDigests {
    const running = overlaySourcesSha256(sources.filter(runsSomething))
    return { approved: open ? running : overlaySourcesSha256(sources), running }
}

/** The digests of the overlay sources on disk now, or undefined when one cannot be read, which rendering refuses by name. */
export function currentOverlayDigests(root: string, config: OverlayDeclarations & Parameters<typeof overlayTextOpen>[0]): OverlayDigests | undefined {
    const sources: OverlaySource[] = []
    for (const { path } of resolveOverlays(config).flatMap(overlay => overlay.sources)) {
        try {
            const read = readBoundedFile(join(root, overlaySourceFile(path)), SURFACE_FILE_MAX_BYTES)
            if (read.kind !== 'complete') return undefined
            sources.push({ path, bytes: read.bytes })
        } catch (error) {
            if (hasErrorCode(error, 'ENOENT', 'ENOTDIR', 'EISDIR', 'ELOOP', 'EACCES')) return undefined
            throw error
        }
    }
    return overlayDigests(sources, overlayTextOpen(config))
}
