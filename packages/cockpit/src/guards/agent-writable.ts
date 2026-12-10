import { realpathSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { hasErrorCode } from '../environment/contract.js'
import { checkoutOf, otherCheckoutsOfRepository } from './linked-worktree.js'

/** The system temporary directories the guard lets an agent write, as every agent tool's own sandbox does. */
export function guardTemporaryDirectories(): readonly string[] {
    return [tmpdir(), '/tmp']
}

/**
 * Where the guard lets an agent write, canonical: every checkout of the repository of each of `roots` (the cockpit and its
 * siblings), each declared write path (a `~/` one below the home directory) and the temporary directories, as the guard
 * takes them. A place that does not exist is left out, since nothing found later can lie in it.
 */
export function agentWritablePlaces(roots: readonly string[], writePaths: readonly string[]): readonly string[] {
    const real = (path: string) => {
        try { return [realpathSync(path)] } catch (error) { if (hasErrorCode(error, 'ENOENT', 'ENOTDIR')) return []; throw error }
    }
    const checkouts = roots.flatMap(real).flatMap(path => {
        const top = checkoutOf(path)?.top
        return top === undefined ? [path] : [path, top, ...otherCheckoutsOfRepository(top)]
    })
    // The guard takes no write path that holds the home directory, the filesystem root included.
    const home = realpathSync(homedir())
    const outside = [...writePaths.map(path => path.startsWith('~/') ? join(homedir(), path.slice(2)) : path), ...guardTemporaryDirectories()].flatMap(real)
        .filter(path => { const below = relative(path, home); return isAbsolute(below) || below === '..' || below.startsWith('../') })
    return [...new Set([...checkouts, ...outside])]
}

/**
 * The first of `paths` that lies in one of `places`, judged by where it is reached: the path as spelled, its directory's
 * real path and its own real path. A symbolic link there can be replaced by anything an agent writes. A hard link's other
 * names are not found from its path, so a caller that binds a file refuses one with more than one name.
 */
export function agentWritablePath(paths: readonly string[], places: readonly string[]): string | undefined {
    const inside = (path: string) => places.some(place => { const below = relative(place, path); return !isAbsolute(below) && below !== '..' && !below.startsWith('../') })
    return paths.find(path => {
        const spellings = [path]
        try { spellings.push(join(realpathSync(dirname(path)), path.slice(dirname(path).length + 1)), realpathSync(path)) }
        catch (error) { if (!hasErrorCode(error, 'ENOENT', 'ENOTDIR')) throw error }
        return spellings.some(inside)
    })
}
