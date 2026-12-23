// Which checkout holds a directory, read from Git's own files without starting Git. It answers only for the layouts it
// reads in full: an ordinary main checkout, or a worktree `git worktree add` made, on a branch with a commit or at an
// object, whose configuration is plain settings. Anything else, a broken repository included, gives no answer, and the
// caller asks Git, which either authenticates the checkout or says what is wrong with it.
import { createHash } from 'node:crypto'
import { accessSync, constants, lstatSync, readdirSync, realpathSync, type Stats } from 'node:fs'
import { basename, dirname, isAbsolute, join, normalize, resolve } from 'node:path'

import { readBoundedFile } from '../bounded-read.js'
import { linkedWorktreeMainCheckout } from '../guards/linked-worktree.js'
import { hasErrorCode } from './contract.js'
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
// What one of the Git commands this stands in for may print; a longer answer is one they refuse.
const LISTED_BYTES = 65_536
// Longer than any setting written by hand, and short enough that no pattern below is slow on one.
const LINE_CHARACTERS = 1_024
// A commit elsewhere in the repository replaces a branch file, perhaps while it is read.
const ATTEMPTS = 3

// A SHA-256 repository declares an extension, so it is Git's to read and an object name here has one length.
const OBJECT = /^[a-f0-9]{40}$/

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
    settled(status.isDirectory() && status.uid === process.geteuid?.() && realpathSync.native(path) === path)
    return status
}

/** What the branches of the repository at `commonDirectory` name, asked once per HEAD in it. */
function branches(commonDirectory: string): (head: string) => string {
    let packed: readonly string[] | undefined
    /** The branch the HEAD file at `path` names, or its object, once either leads to an object name. */
    return path => {
        const head = soleLine(path)
        if (OBJECT.test(head)) return head
        const reference = /^ref: (refs\/heads\/\S+)$/.exec(head)?.[1]
        settled(reference !== undefined && !/\.\.|@\{|[~^:?*\\[]|\/\/|[/.]$/.test(reference)
            && reference.split('/').every(part => !part.startsWith('.') && !part.endsWith('.lock')))
        if (lstatIfPresentSync(join(commonDirectory, reference))) settled(OBJECT.test(soleLine(join(commonDirectory, reference))))
        else {
            packed ??= fileText(join(commonDirectory, 'packed-refs')).split('\n')
            settled(packed.some(line => line.slice(40) === ` ${reference}` && OBJECT.test(line.slice(0, 40))))
        }
        return reference
    }
}

// `file:`, a separator after the origin, the key and the value, and the dots of the key.
const LISTED_SEPARATORS = 16
// The settings cockpit itself passes on the command line, which Git lists too.
const LISTED_OWN_SETTINGS = 512
const SECTION = /^[ \t]*\[([A-Za-z0-9-]+)([ \t]+"(?:[^"\\]|\\.)*")?\][ \t]*(?:[#;].*)?$/
const SETTING = /^[ \t]*([A-Za-z][A-Za-z0-9-]*)[ \t]*=((?:[^"\\#;]|\\[ntb"\\]|"(?:[^"\\]|\\[ntb"\\])*")*)(?:[#;].*)?$/

const SWITCH = /^(?:true|false)$/
// Git stops at a value it cannot read in a setting every command loads. These are the usual ones, each with the plain
// forms Git takes; a value in another form, or another `core` setting, is Git's to judge.
const CORE: Readonly<Record<string, RegExp>> = {
    repositoryformatversion: /^[01]$/, bare: /^false$/, autocrlf: /^(?:true|false|input)$/, eol: /^(?:lf|crlf|native)$/,
    ...Object.fromEntries(['filemode', 'ignorecase', 'precomposeunicode', 'logallrefupdates', 'symlinks', 'protecthfs', 'protectntfs',
        'longpaths', 'sparsecheckout', 'sparsecheckoutcone', 'untrackedcache', 'fsmonitor', 'preloadindex'].map(name => [name, SWITCH])),
    // Git expands a leading `~` or `%(prefix)` and stops when it cannot.
    ...Object.fromEntries(['hookspath', 'excludesfile', 'attributesfile'].map(name => [name, /^[^~%:"\\]+$/])),
    ...Object.fromEntries(['editor', 'pager', 'sshcommand'].map(name => [name, /./])),
}
// The other sections those commands load; only who commits, which is any text, is read here.
const LOADED = /^(?:advice|attr|author|branch|color|commitgraph|committer|feature|fetch|gc|i18n|index|mailmap|pack|pager|push|sparse|user)$/
const PERSON = /^(?:name|email|signingkey)$/

/**
 * How many bytes Git lists a configuration file in at most, naming it `origin` beside each setting, once the file holds
 * one setting or section header to a line, each spelled in full, and none that reads another file or moves the working
 * tree. Git accepts more, such as a header and a setting on one line, a value continued on the next, a key with no value
 * or a dotted section; none of those is read here, so nothing can hide in them.
 */
function plainConfigurationBytes(text: string, origin: string): number {
    settled(!/[\x00-\x08\x0b-\x1f\x7f]/.test(text))
    let section: string | undefined
    let named = false
    let heading = 0
    let listed = 0
    for (const line of text.split('\n')) {
        settled(line.length <= LINE_CHARACTERS)
        if (/^[ \t]*(?:[#;].*)?$/.test(line)) continue
        const header = SECTION.exec(line)
        if (header) {
            section = header[1]!.toLowerCase()
            named = header[2] !== undefined
            heading = Buffer.byteLength(line)
            // A subsection makes another setting of the same name, so where the name decides, none is read here.
            settled(!/^include(?:if)?$/.test(section) && !((section === 'core' || section === 'extensions') && named))
            continue
        }
        const setting = SETTING.exec(line)
        settled(setting && section !== undefined)
        // Git trims spaces and tabs alone; `trim` would also drop a character Git keeps as part of the value.
        const [name, value] = [setting[1]!.toLowerCase(), setting[2]!.replace(/^[ \t]+|[ \t]+$/g, '')]
        if (section === 'core') settled(Object.hasOwn(CORE, name) && CORE[name]!.test(value))
        else if (!named && LOADED.test(section)) settled(section === 'user' && PERSON.test(name))
        // An extension changes how the repository is read, and Git refuses one it does not know.
        if (section === 'extensions') settled(name === 'worktreeconfig' && SWITCH.test(value))
        listed += Buffer.byteLength(origin) + heading + Buffer.byteLength(line) + LISTED_SEPARATORS
    }
    return listed
}

// The words, separators, object name and reasons Git lists beside a worktree's path and branch.
const LISTED_WORKTREE = 192

/** Every worktree path Git's records below the shared directory name, each record a directory of ordinary files. */
function recordedWorktrees(commonDirectory: string, branch: (head: string) => string): readonly string[] {
    const records = join(commonDirectory, 'worktrees')
    const status = lstatIfPresentSync(records)
    if (!status) return []
    settled(status.isDirectory())
    const entries = readdirSync(records, { withFileTypes: true })
    settled(entries.every(entry => entry.isDirectory()))
    let listed = Buffer.byteLength(commonDirectory) + Buffer.byteLength(branch(join(commonDirectory, 'HEAD'))) + LISTED_WORKTREE
    const worktrees = entries.flatMap(({ name }) => {
        const record = join(records, name)
        for (const file of ['commondir', 'locked']) {
            const entry = lstatIfPresentSync(join(record, file))
            settled(!entry || entry.isFile() && entry.nlink === 1)
            // A lock's reason is listed beside the worktree.
            listed += entry?.size ?? 0
        }
        // Git passes over a record that names no worktree.
        if (!lstatIfPresentSync(join(record, 'gitdir'))) return []
        const back = soleLine(join(record, 'gitdir'))
        settled(isAbsolute(back) && normalize(back) === back && basename(back) === '.git')
        const top = dirname(back)
        settled(!lstatIfPresentSync(top) || realpathSync.native(top) === top)
        listed += Buffer.byteLength(top) + Buffer.byteLength(branch(join(record, 'HEAD'))) + LISTED_WORKTREE
        return [top]
    })
    settled(listed <= LISTED_BYTES)
    return worktrees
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
        // Spelled another way, by a relative path, a link or another letter case, Git may name another main checkout.
        gitDirectory = named.slice('gitdir: '.length)
        settled(isAbsolute(gitDirectory) && realpathSync.native(gitDirectory) === gitDirectory
            && dirname(gitDirectory) === join(commonDirectory, 'worktrees')
            && realpathSync.native(resolve(gitDirectory, soleLine(join(gitDirectory, 'commondir')))) === commonDirectory)
        files.push(pointer, join(gitDirectory, 'gitdir'), join(gitDirectory, 'commondir'))
    } else settled(!lstatIfPresentSync(join(commonDirectory, 'commondir')))

    const directories = [...new Set([start, topLevel, gitDirectory, mainCheckoutPath, commonDirectory, join(commonDirectory, 'objects'), join(commonDirectory, 'refs')])]
    const evidence: Record<string, string> = {}
    for (const path of directories) {
        const { dev, ino, birthtimeMs, mode } = ownDirectory(path)
        accessSync(path, constants.X_OK)
        evidence[path] = `${dev}:${ino}:${birthtimeMs}:${mode}`
    }
    const branch = branches(commonDirectory)
    branch(join(gitDirectory, 'HEAD'))
    branch(join(commonDirectory, 'HEAD'))

    files.push(join(commonDirectory, 'config'))
    for (const path of new Set([join(gitDirectory, 'config.worktree'), join(commonDirectory, 'config.worktree')])) {
        if (lstatIfPresentSync(path)) files.push(path)
    }
    let listed = 0
    for (const path of files) {
        const text = fileText(path)
        // Git names the main checkout's configuration from its top directory, and a linked one's in full.
        if (basename(path).startsWith('config')) listed += plainConfigurationBytes(text, linked ? path : `.git/${basename(path)}`)
        evidence[path] = createHash('sha256').update(text).digest('hex')
    }

    settled(listed <= LISTED_BYTES - LISTED_OWN_SETTINGS)

    // A checkout two records name, or a record that names the main checkout, leaves which one this is unsettled.
    const worktrees = [mainCheckoutPath, ...recordedWorktrees(commonDirectory, branch)]
    settled(new Set(worktrees).size === worktrees.length && worktrees.includes(topLevel))
    return { topLevel, mainCheckoutPath, evidence }
}

/**
 * The checkout holding the canonical directory `start`, or undefined when Git's files do not settle it: a layout or a
 * configuration not read here, an entry missing, linked or owned by someone else, or one that changed while it was read.
 */
export function readCheckoutFiles(start: string): CheckoutFiles | undefined {
    for (let attempt = 1; ; attempt += 1) {
        try { return read(start) }
        catch (error) {
            if (attempt < ATTEMPTS && hasErrorCode(error, 'EIO')) continue
            // A filesystem error or bytes that are not UTF-8 leave it unsettled too; Git then names what is wrong.
            if (error instanceof Unsettled || typeof (error as { code?: unknown } | undefined)?.code === 'string') return undefined
            throw error
        }
    }
}
