import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, type BigIntStats, type Stats } from 'node:fs'
import { dirname, join } from 'node:path'
import { hasErrorCode, RefusalError } from './environment/contract.js'

export type BoundedRead = Readonly<{ kind: 'complete'; bytes: Buffer }> | Readonly<{ kind: 'too-large' }>

function sameFile(left: Stats, right: Stats): boolean {
    return left.dev === right.dev && left.ino === right.ino && left.size === right.size
        && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs
}

/**
 * Reads a whole regular file without following a symbolic link at its last component and without
 * blocking on a FIFO, so an agent-writable path cannot redirect or stall the read. A file larger
 * than maxBytes is `too-large`. One that is not regular is refused with code EISDIR; one whose
 * identity, size or times change while it is read, or whose name stops naming the opened file, with
 * code EIO. Open errors such as ENOENT or ELOOP propagate.
 */
export function readBoundedFile(path: string, maxBytes: number): BoundedRead {
    const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
        const opened = fstatSync(descriptor)
        if (!opened.isFile()) throw Object.assign(new RefusalError(`${path} is not a regular file`), { code: 'EISDIR' })
        if (opened.size > maxBytes) return { kind: 'too-large' }
        // One byte past the observed size shows a file that grew while it was read.
        const buffer = Buffer.alloc(opened.size + 1)
        let length = 0
        while (length < buffer.length) {
            const read = readSync(descriptor, buffer, length, buffer.length - length, null)
            if (read === 0) break
            length += read
        }
        if (length > maxBytes) return { kind: 'too-large' }
        const named = lstatSync(path)
        if (length !== opened.size || !sameFile(opened, fstatSync(descriptor)) || named.isSymbolicLink() || !sameFile(opened, named)) {
            throw Object.assign(new RefusalError(`${path} changed while it was read`), { code: 'EIO' })
        }
        return { kind: 'complete', bytes: buffer.subarray(0, length) }
    } finally {
        closeSync(descriptor)
    }
}

// An attempt takes well under a millisecond, so the files other work creates seldom meet two in a row. Only something
// creating them without a pause outlasts these.
const ANCHORED_ATTEMPTS = 32

/** The directory at `path` and every one above it, none of them a link. */
function directoryChain(path: string): readonly BigIntStats[] {
    const status = lstatSync(path, { bigint: true })
    if (!status.isDirectory()) throw Object.assign(new RefusalError(`${path} is not a directory`), { code: 'ENOTDIR' })
    return path === dirname(path) ? [status] : [status, ...directoryChain(dirname(path))]
}

/**
 * Reads the file at `path` below the canonical directory `root` as `readBoundedFile` does, or says it is missing, and
 * only through real directories that stayed the same for the whole read. Node cannot open a file relative to a directory
 * it holds open, so the directories are compared before and after: one that is another by then is refused with code EIO.
 * One swapped away and back would look the same, but no entry leaves or enters a directory without moving the times of
 * the directory holding it, so while any of those move, as they also do for an unrelated file, the read starts over.
 */
export function readAnchoredBoundedFile(root: string, path: string, maxBytes: number): BoundedRead | Readonly<{ kind: 'missing' }> {
    const target = join(root, path)
    const changed = () => Object.assign(new RefusalError(`${target} was reached through directories that kept changing`), { code: 'EIO' })
    if (!target.startsWith(root === '/' ? root : `${root}/`)) throw new RefusalError(`${target} is not below ${root}`)
    for (let attempt = 0; attempt < ANCHORED_ATTEMPTS; attempt++) {
        let before: readonly BigIntStats[]
        try { before = directoryChain(dirname(target)) }
        catch (error) { if (hasErrorCode(error, 'ENOENT')) return { kind: 'missing' }; throw error }
        let read: ReturnType<typeof readAnchoredBoundedFile>
        try { read = readBoundedFile(target, maxBytes) }
        catch (error) { if (!hasErrorCode(error, 'ENOENT')) throw error; read = { kind: 'missing' } }
        const after = directoryChain(dirname(target))
        if (before.some((status, index) => status.dev !== after[index]!.dev || status.ino !== after[index]!.ino || status.mode !== after[index]!.mode)) throw changed()
        if (before.every((status, index) => status.mtimeNs === after[index]!.mtimeNs && status.ctimeNs === after[index]!.ctimeNs)) return read
    }
    throw changed()
}
