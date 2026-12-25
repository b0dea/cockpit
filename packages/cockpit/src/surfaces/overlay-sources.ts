// Owns the text a surface overlay's source files hold: which paths a configuration names, and the one digest that
// says whether text a person approves changed. Overlay text instructs agents and can register hooks, so a change to it
// waits for a person as an edit of cockpit.toml that widens does; cockpit.toml holds only the paths, so the guard
// identity records this digest beside the configuration's. `[guards.rules] agent-instructions = "allow"` leaves plain
// instructions out of it; text that can run something stays in.
import { join } from 'node:path'

import { readBoundedFile } from '../bounded-read.js'
import { hasErrorCode } from '../environment/contract.js'
import { instructionRisk } from '../guards/instruction-frontmatter.js'
import { guardRuleAction, type GuardRuleOverrides } from '../guards/rules.js'
import { sha256Hex } from '../sha256.js'
import { OVERLAY_SOURCE_ROOT, SURFACE_FILE_MAX_BYTES } from './contract.js'

type OverlayDeclarations = Readonly<{ surfaces: Readonly<{ overlays: readonly Readonly<{ sources: readonly Readonly<{ path: string }>[] }>[] }> }>
type OverlaySource = Readonly<{ path: string; bytes: string | Uint8Array }>

export function overlaySourcePaths(config: OverlayDeclarations): readonly string[] {
    return config.surfaces.overlays.flatMap(overlay => overlay.sources.map(source => source.path))
}

/** The file that holds the source declared as `path`, below the cockpit root. */
export const overlaySourceFile = (path: string): string => `${OVERLAY_SOURCE_ROOT}/${path}`

/** Whether `[guards.rules]` lets an agent publish rules, skills and agents that only instruct. */
export const overlayTextOpen = (config: Readonly<{ guards: Readonly<{ rules?: GuardRuleOverrides | undefined }> }>): boolean =>
    guardRuleAction('agent-instructions', config.guards.rules) === 'allow'

/** Whether a source can run something by being loaded: hooks do, and so does a rule, skill or agent that registers or embeds one. */
function runsSomething({ path, bytes }: OverlaySource): boolean {
    return path === 'hooks.jsonc' || instructionRisk(typeof bytes === 'string' ? bytes : new TextDecoder().decode(bytes)) !== undefined
}

/**
 * One digest over the declared path and content of every overlay source a person approves, whatever order they are
 * declared in: all of them, or, where plain instructions are `open` to agents, those that can run something.
 */
export function overlaySourcesSha256(sources: readonly OverlaySource[], open = false): string {
    return sha256Hex(JSON.stringify(sources.filter(source => !open || runsSomething(source))
        .map(({ path, bytes }) => [path, sha256Hex(bytes)]).sort(([left], [right]) => left! < right! ? -1 : 1)))
}

/** The digest of the overlay sources on disk now, or undefined when one cannot be read, which rendering refuses by name. */
export function currentOverlaySourcesSha256(root: string, config: OverlayDeclarations & Parameters<typeof overlayTextOpen>[0]): string | undefined {
    const sources: OverlaySource[] = []
    for (const path of overlaySourcePaths(config)) {
        try {
            const read = readBoundedFile(join(root, overlaySourceFile(path)), SURFACE_FILE_MAX_BYTES)
            if (read.kind !== 'complete') return undefined
            sources.push({ path, bytes: read.bytes })
        } catch (error) {
            if (hasErrorCode(error, 'ENOENT', 'ENOTDIR', 'EISDIR', 'ELOOP', 'EACCES')) return undefined
            throw error
        }
    }
    return overlaySourcesSha256(sources, overlayTextOpen(config))
}
