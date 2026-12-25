// Owns the text a surface overlay's source files hold: which paths a configuration names, and the one digest that
// says whether any of that text changed. An overlay that lists no sources takes the one file its feature and name
// place; a skill's further files are listed, so that a file nobody declared is never published. Overlay text
// instructs agents and can register hooks, so a change to it waits for a person as an edit of cockpit.toml that
// widens does; cockpit.toml holds only the paths, so the guard identity records this digest beside the configuration's.
import { join } from 'node:path'

import { readBoundedFile } from '../bounded-read.js'
import { hasErrorCode } from '../environment/contract.js'
import { sha256Hex } from '../sha256.js'
import { OVERLAY_SOURCE_ROOT, SURFACE_FILE_MAX_BYTES, type SurfaceFeature } from './contract.js'

type OverlayDeclaration = Readonly<{ name: string; feature: SurfaceFeature; sources?: readonly Readonly<{ path: string }>[] | undefined }>
type OverlayDeclarations = Readonly<{ surfaces: Readonly<{ overlays: readonly OverlayDeclaration[] }> }>
type OverlaySourceDigest = Readonly<{ path: string; sha256: string }>

/** Each overlay with its source files, the one its feature and name place where it lists none. */
export function resolveOverlays<Overlay extends OverlayDeclaration>(config: Readonly<{ surfaces: Readonly<{ overlays: readonly Overlay[] }> }>) {
    return config.surfaces.overlays.map(overlay => ({ ...overlay, sources: overlay.sources ?? [{ path: overlay.feature === 'hooks' ? 'hooks.jsonc'
        : overlay.feature === 'skills' ? `skills/${overlay.name}/SKILL.md` : `${overlay.feature}/${overlay.name}.md` }] }))
}

/** The file that holds the source declared as `path`, below the cockpit root. */
export const overlaySourceFile = (path: string): string => `${OVERLAY_SOURCE_ROOT}/${path}`

/** One digest over the declared path and content of every overlay source, whatever order they are declared in. */
export function overlaySourcesSha256(sources: readonly OverlaySourceDigest[]): string {
    return sha256Hex(JSON.stringify(sources.map(({ path, sha256 }) => [path, sha256]).sort(([left], [right]) => left! < right! ? -1 : 1)))
}

/** The digest of the overlay sources on disk now, or undefined when one cannot be read, which rendering refuses by name. */
export function currentOverlaySourcesSha256(root: string, config: OverlayDeclarations): string | undefined {
    const sources: OverlaySourceDigest[] = []
    for (const { path } of resolveOverlays(config).flatMap(overlay => overlay.sources)) {
        try {
            const read = readBoundedFile(join(root, overlaySourceFile(path)), SURFACE_FILE_MAX_BYTES)
            if (read.kind !== 'complete') return undefined
            sources.push({ path, sha256: sha256Hex(read.bytes) })
        } catch (error) {
            if (hasErrorCode(error, 'ENOENT', 'ENOTDIR', 'EISDIR', 'ELOOP', 'EACCES')) return undefined
            throw error
        }
    }
    return overlaySourcesSha256(sources)
}
