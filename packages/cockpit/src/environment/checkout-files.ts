// Which checkout holds a directory, read from Git's own files without starting Git. It answers only for the layouts it
// reads in full: an ordinary main checkout, or a worktree `git worktree add` made, whose configuration is plain
// settings. Anything else, a broken repository included, gives no answer, and the caller asks Git, which either
// authenticates the checkout or says what is wrong with it.
import { createHash } from 'node:crypto'
import { accessSync, constants, lstatSync, readdirSync, realpathSync, type Stats } from 'node:fs'
import { basename, dirname, isAbsolute, join, normalize, resolve } from 'node:path'

import { readBoundedFile } from '../bounded-read.js'
import { linkedWorktreeMainCheckout } from '../guards/linked-worktree.js'
import { lstatIfPresentSync } from './presence.js'

export interface CheckoutFiles {
    readonly topLevel: string
    readonly mainCheckoutPath: string
    /**
     * What makes it the same repository when it is read again: each directory by device, inode, birth time and mode, and
     * each file that says where the repository is or configures it by digest. Directory times are left out, since any Git
     * command or new file moves them.
     */
    readonly evidence: Readonly<Record<string, string>>
}

const FILE_BYTES = 1_048_576
const MAX_WORKTREES = 4_096

const HEAD = /^(?:ref: (refs\/\S+)|[a-f0-9]{40}(?:[a-f0-9]{24})?)$/

/** Raised where the files do not settle it; only `readCheckoutFiles` catches it. */
class Unsettled extends Error {}

function settled(condition: unknown): asserts condition {
    if (!condition) throw new Unsettled()
}

/** The text of a regular file nothing else links to, so no other name is a way to write it. */
function fileText(path: string): string {
    const status = lstatSync(path)
    settled(status.isFile() && status.nlink === 1)
    const read = readBoundedFile(path, FILE_BYTES)
    settled(read.kind === 'complete')
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(read.bytes)
}

/** The one line of a file Git keeps a path or a reference in. */
function soleLine(path: string): string {
    const text = fileText(path)
    const line = text.endsWith('\n') ? text.slice(0, -1) : text
    settled(line !== '' && !/[\x00-\x1f\x7f]/.test(line))
    return line
}

/** A canonical directory of this user's: Git refuses a repository someone else owns. */
function ownDirectory(path: string): Stats {
    const status = lstatSync(path)
    settled(status.isDirectory() && status.uid === process.geteuid?.() && realpathSync(path) === path)
    return status
}

function validHead(path: string): void {
    const head = HEAD.exec(soleLine(path))
    settled(head)
    const reference = head[1]
    settled(reference === undefined || !/\.\.|@\{|[~^:?*\\[]|\/\/|[/.]$/.test(reference)
        && reference.split('/').every(part => !part.startsWith('.') && !part.endsWith('.lock')))
}

const SECTION = /^[ \t]*\[([A-Za-z0-9.-]+)(?:[ \t]+"(?:[^"\\]|\\.)*")?\][ \t]*(?:[#;].*)?$/
const SETTING = /^[ \t]*([A-Za-z][A-Za-z0-9-]*)[ \t]*=((?:[^"\\#;]|\\[ntb"\\]|"(?:[^"\\]|\\[ntb"\\])*")*)(?:[#;].*)?$/

/**
 * Whether a Git configuration file holds one setting or section header to a line, each spelled in full, and none that
 * reads another file or moves the working tree. Git accepts more, such as a header and a setting on one line, a value
 * continued on the next or a key with no value; none of those is read here, so nothing can hide in them.
 */
function plainConfiguration(text: string): boolean {
    if (/[\x00-\x08\x0b-\x1f\x7f]/.test(text)) return false
    let section: string | undefined
    for (const line of text.split('\n')) {
        if (/^[ \t]*(?:[#;].*)?$/.test(line)) continue
        const header = SECTION.exec(line)
        if (header) {
            section = header[1]!.toLowerCase()
            if (/^include(?:if)?(?:\.|$)/.test(section)) return false
            continue
        }
        const setting = SETTING.exec(line)
        if (!setting || section === undefined) return false
        // Git trims spaces and tabs alone; `trim` would also drop a character Git keeps as part of the value.
        const [name, value] = [setting[1]!.toLowerCase(), setting[2]!.replace(/^[ \t]+|[ \t]+$/g, '')]
        if (section === 'core' && (name === 'worktree' || name === 'bare' && value !== 'false'
            || name === 'repositoryformatversion' && value !== '0' && value !== '1')) return false
        // An extension changes how the repository is read, and Git refuses one it does not know.
        if (/^extensions(?:\.|$)/.test(section) && !(name === 'worktreeconfig' && (value === 'true' || value === 'false'))) return false
    }
    return true
}

/** Every worktree path Git's records below the shared directory name, each record a directory of ordinary files. */
function recordedWorktrees(commonDirectory: string): readonly string[] {
    const records = join(commonDirectory, 'worktrees')
    const status = lstatIfPresentSync(records)
    if (!status) return []
    settled(status.isDirectory())
    const entries = readdirSync(records, { withFileTypes: true })
    settled(entries.length <= MAX_WORKTREES && entries.every(entry => entry.isDirectory()))
    return entries.flatMap(({ name }) => {
        const record = join(records, name)
        for (const file of ['commondir', 'locked']) {
            const entry = lstatIfPresentSync(join(record, file))
            settled(!entry || entry.isFile() && entry.nlink === 1 && entry.size <= FILE_BYTES)
        }
        // Git passes over a record that names no worktree.
        if (!lstatIfPresentSync(join(record, 'gitdir'))) return []
        const back = soleLine(join(record, 'gitdir'))
        settled(isAbsolute(back) && normalize(back) === back && basename(back) === '.git')
        validHead(join(record, 'HEAD'))
        return [dirname(back)]
    })
}

function read(start: string): CheckoutFiles {
    let topLevel = start
    let entry = lstatIfPresentSync(join(topLevel, '.git'))
    while (!entry) {
        // Git takes a directory holding a HEAD as a repository of its own when the rest is there too, and stops looking
        // where another volume begins.
        settled(!lstatIfPresentSync(join(topLevel, 'HEAD')) && topLevel !== '/' && lstatSync(topLevel).dev === lstatSync(dirname(topLevel)).dev)
        topLevel = dirname(topLevel)
        entry = lstatIfPresentSync(join(topLevel, '.git'))
    }
    settled(entry.uid === process.geteuid?.())
    const linked = entry.isFile()
    const mainCheckoutPath = linked ? linkedWorktreeMainCheckout(topLevel) : topLevel
    settled(mainCheckoutPath !== undefined && mainCheckoutPath !== '/')
    const commonDirectory = join(mainCheckoutPath, '.git')
    let gitDirectory = commonDirectory
    const files: string[] = []
    if (linked) {
        const pointer = join(topLevel, '.git')
        const named = soleLine(pointer)
        settled(named.startsWith('gitdir: '))
        gitDirectory = realpathSync(resolve(topLevel, named.slice('gitdir: '.length)))
        settled(dirname(gitDirectory) === join(commonDirectory, 'worktrees')
            && realpathSync(resolve(gitDirectory, soleLine(join(gitDirectory, 'commondir')))) === commonDirectory)
        files.push(pointer, join(gitDirectory, 'gitdir'), join(gitDirectory, 'commondir'))
    } else settled(!lstatIfPresentSync(join(commonDirectory, 'commondir')))

    const directories = [...new Set([start, topLevel, gitDirectory, mainCheckoutPath, commonDirectory, join(commonDirectory, 'objects'), join(commonDirectory, 'refs')])]
    const evidence: Record<string, string> = {}
    for (const path of directories) {
        const { dev, ino, birthtimeMs, mode } = ownDirectory(path)
        accessSync(path, constants.X_OK)
        evidence[path] = `${dev}:${ino}:${birthtimeMs}:${mode}`
    }
    validHead(join(gitDirectory, 'HEAD'))
    validHead(join(commonDirectory, 'HEAD'))

    files.push(join(commonDirectory, 'config'))
    for (const path of new Set([join(gitDirectory, 'config.worktree'), join(commonDirectory, 'config.worktree')])) {
        if (lstatIfPresentSync(path)) files.push(path)
    }
    for (const path of files) {
        const text = fileText(path)
        if (basename(path).startsWith('config')) settled(plainConfiguration(text))
        evidence[path] = createHash('sha256').update(text).digest('hex')
    }

    // A checkout two records name, or a record that names the main checkout, leaves which one this is unsettled.
    const worktrees = [mainCheckoutPath, ...recordedWorktrees(commonDirectory)]
    settled(new Set(worktrees).size === worktrees.length && worktrees.includes(topLevel))
    return { topLevel, mainCheckoutPath, evidence }
}

/**
 * The checkout holding the canonical directory `start`, or undefined when Git's files do not settle it: a layout or a
 * configuration not read here, an entry missing, linked or owned by someone else, or one that changed while it was read.
 */
export function readCheckoutFiles(start: string): CheckoutFiles | undefined {
    try { return read(start) }
    catch (error) {
        // A filesystem error or bytes that are not UTF-8 leave it unsettled too; Git then names what is wrong.
        if (error instanceof Unsettled || typeof (error as { code?: unknown } | undefined)?.code === 'string') return undefined
        throw error
    }
}
