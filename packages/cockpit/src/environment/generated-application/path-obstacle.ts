import { constants } from 'node:fs'
import { access, lstat } from 'node:fs/promises'
import { join } from 'node:path'

import { refusalOutcome } from '../../refusal.js'
import { errorCause, hasErrorCode } from '../contract.js'

/**
 * Why cockpit will not read or write a destination below a root: a link, a file or directory in the
 * other's place, or an entry it cannot read. The anchored reads refuse these without saying which,
 * so this is asked after one has refused, only to word the refusal; it admits nothing.
 */
export interface PathObstacle {
    /** The part of the path at fault, relative to the root. */
    readonly path: string
    readonly problem: string
    readonly fix: string
    /** A link in the last place, which some destinations accept and so explains a refusal last. */
    readonly finalLink: boolean
}

export async function pathObstacle(root: string, path: string): Promise<PathObstacle | undefined> {
    const segments = path.split('/')
    for (const [index, _segment] of segments.entries()) {
        const current = segments.slice(0, index + 1).join('/')
        const final = index === segments.length - 1
        const found = (problem: string, fix: string): PathObstacle => ({ path: current, problem, fix, finalLink: false })
        try {
            const status = await lstat(join(root, current))
            if (status.isSymbolicLink()) return final
                ? { ...found(`${current} is a symbolic link, which cockpit does not follow`, `replace the link ${current} with a regular file, or remove it`), finalLink: true }
                : found(`${current} is a symbolic link, which cockpit does not follow`,
                    `replace the link ${current} with a directory; declare skills that several tools share as overlays in cockpit.toml, and sync writes each tool's copy`)
            if (!final && !status.isDirectory()) return found(`${current} is a file where cockpit needs a directory`, `move ${current} out of the way`)
            if (final && status.isDirectory()) return found(`${current} is a directory where cockpit needs a file`, `move ${current} out of the way`)
            if (!status.isDirectory() && !status.isFile()) return found(`${current} is neither a regular file nor a directory`, `move ${current} out of the way`)
            await access(join(root, current), status.isDirectory() ? constants.R_OK | constants.X_OK : constants.R_OK)
        } catch (error) {
            if (hasErrorCode(error, 'ENOENT')) return undefined
            return found(`${current} could not be read (${errorCause(error)})`, `give yourself permission to read ${current}`)
        }
    }
    return undefined
}

/**
 * A refusal that names every destination at fault and why. When none of `paths` shows a cause,
 * the message stands as it is, against `target`.
 */
export async function obstructedRefusal(
    root: string,
    paths: readonly string[],
    code: string,
    message: string,
    target: string,
    fix?: string,
): Promise<ReturnType<typeof refusalOutcome>> {
    const found = new Map<string, PathObstacle>()
    for (const path of paths) {
        const obstacle = await pathObstacle(root, path)
        if (obstacle && !found.has(obstacle.path)) found.set(obstacle.path, obstacle)
    }
    const certain = [...found.values()].filter(obstacle => !obstacle.finalLink)
    const named = certain.length ? certain : [...found.values()].slice(0, 1)
    if (!named[0]) return refusalOutcome(code, message, target, fix)
    return refusalOutcome(code, `${message}: ${named.map(obstacle => obstacle.problem).join('; ')}`, named[0].path,
        `${[...new Set(named.map(obstacle => obstacle.fix))].join('; ')}, then run the command again`)
}
