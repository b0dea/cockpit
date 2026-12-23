import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readAnchoredBoundedFile, readBoundedFile } from './bounded-read.js'

const during = vi.hoisted(() => ({ open: undefined as (() => unknown) | undefined, read: undefined as (() => unknown) | undefined, close: undefined as (() => unknown) | undefined }))

// Runs `during.open` as a file is about to be opened, `during.read` as it is about to be read, and `during.close` once it
// is closed again.
vi.mock('node:fs', async importOriginal => {
    const actual = await importOriginal<typeof import('node:fs')>()
    return { ...actual,
        openSync: (...args: Parameters<typeof actual.openSync>) => { during.open?.(); return actual.openSync(...args) },
        readSync: ((...args: Parameters<typeof actual.readSync>) => { during.read?.(); return actual.readSync(...args) }) as typeof actual.readSync,
        closeSync: (descriptor: number) => { actual.closeSync(descriptor); during.close?.() } }
})

const roots: string[] = []
afterEach(() => { during.open = during.read = during.close = undefined; for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function root(): string {
    const path = mkdtempSync(join(tmpdir(), 'cockpit-bounded-read-'))
    roots.push(path)
    return path
}

describe('bounded file read', () => {
    it('reads a regular file up to its bound and reports one past it as too large', () => {
        const path = join(root(), 'input.toml')
        writeFileSync(path, 'name = "x"\n')
        expect(readBoundedFile(path, 11)).toEqual({ kind: 'complete', bytes: Buffer.from('name = "x"\n') })
        expect(readBoundedFile(path, 10)).toEqual({ kind: 'too-large' })
    })

    it('refuses a symbolic link and a FIFO without following or blocking on them', () => {
        const directory = root()
        writeFileSync(join(directory, 'target'), 'secret\n')
        symlinkSync(join(directory, 'target'), join(directory, 'link'))
        expect(() => readBoundedFile(join(directory, 'link'), 64)).toThrow(expect.objectContaining({ code: 'ELOOP' }))
        execFileSync('mkfifo', [join(directory, 'pipe')])
        expect(() => readBoundedFile(join(directory, 'pipe'), 64)).toThrow(expect.objectContaining({ code: 'EISDIR' }))
    })
})

describe('bounded file read while the file changes', () => {
    const once = (change: () => void) => { during.read = () => { during.read = undefined; change() } }
    function recorded(): string {
        const path = join(root(), 'guard.sh')
        writeFileSync(path, 'recorded')
        return path
    }
    const changed = expect.objectContaining({ code: 'EIO' })

    it('refuses a file rewritten with the same length, or longer, during the read', () => {
        for (const text of ['replaced', 'recorded and more']) {
            const path = recorded()
            once(() => writeFileSync(path, text))
            expect(() => readBoundedFile(path, 64), text).toThrow(changed)
        }
    })

    it('refuses a file whose name moved to another file, or to a link back to it, during the read', () => {
        const path = recorded()
        writeFileSync(`${path}.new`, 'recorded')
        once(() => renameSync(`${path}.new`, path))
        expect(() => readBoundedFile(path, 64)).toThrow(changed)
        once(() => { renameSync(path, `${path}.kept`); symlinkSync(`${path}.kept`, path) })
        expect(() => readBoundedFile(path, 64)).toThrow(changed)
    })
})

describe('bounded file read below a directory', () => {
    function guarded(): string {
        const path = realpathSync(root())
        for (const [directory, text] of [['guards', 'recorded'], ['other', 'planted']] as const) {
            mkdirSync(join(path, directory))
            writeFileSync(join(path, directory, 'guard.sh'), text)
        }
        return path
    }
    const recorded = { kind: 'complete', bytes: Buffer.from('recorded') }

    it('reads a file only through real directories below its root', () => {
        const path = guarded()
        symlinkSync('guards', join(path, 'linked'))
        expect(readAnchoredBoundedFile(path, 'guards/guard.sh', 64)).toEqual(recorded)
        expect(readAnchoredBoundedFile(path, 'guards/guard.sh', 4)).toEqual({ kind: 'too-large' })
        expect(readAnchoredBoundedFile(path, 'guards/absent.sh', 64)).toEqual({ kind: 'missing' })
        expect(readAnchoredBoundedFile(path, 'absent/guard.sh', 64)).toEqual({ kind: 'missing' })
        expect(() => readAnchoredBoundedFile(path, 'linked/guard.sh', 64)).toThrow(expect.objectContaining({ code: 'ENOTDIR' }))
        expect(() => readAnchoredBoundedFile(join(path, 'guards'), '../other/guard.sh', 64)).toThrow('is not below')
    })

    it('refuses a directory replaced while the file is read, and reads again when one was swapped away and back', () => {
        const path = guarded()
        const swap = (from: string, to: string) => renameSync(join(path, from), join(path, to))
        const plant = () => { swap('guards', 'held'); swap('other', 'guards') }
        const restore = () => { swap('guards', 'other'); swap('held', 'guards') }
        let opened = 0
        during.open = () => { if (opened++ === 0) plant() }
        during.close = () => { during.close = undefined; restore() }
        expect(readAnchoredBoundedFile(path, 'guards/guard.sh', 64)).toEqual(recorded)
        expect(opened).toBe(2)
        during.open = () => { during.open = undefined; plant() }
        expect(() => readAnchoredBoundedFile(path, 'guards/guard.sh', 64)).toThrow(expect.objectContaining({ code: 'EIO' }))
    })

    it('reads through unrelated files coming and going, and refuses once that never stops', () => {
        const path = guarded()
        let opened = 0
        during.open = () => { if (opened++ < 3) writeFileSync(join(path, `unrelated-${opened}`), '') }
        expect(readAnchoredBoundedFile(path, 'guards/guard.sh', 64)).toEqual(recorded)
        during.open = () => writeFileSync(join(path, `unrelated-${opened++}`), '')
        expect(() => readAnchoredBoundedFile(path, 'guards/guard.sh', 64)).toThrow(expect.objectContaining({ code: 'EIO' }))
    })
})
