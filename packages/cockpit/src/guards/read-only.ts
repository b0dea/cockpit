// Owns the built-in read-only invocation profile: which exact argument shapes of a few inspection
// commands only read, and which paths each one reads, searches or lists. Agents run these
// constantly, and an ask that Codex and OpenCode turn into a deny strands them. It performs no I/O
// and grants nothing alone: the evaluator inspects every returned path, applies every hard denial
// first, and allows a whole command only when every segment is classified here.
import { posix } from 'node:path'
import type { ParsedInvocation } from './invocation-parser.js'

/** Paths are as written; `cwd` is where they resolve, after any `git -C`. */
export interface ReadOnlyAccess {
    readonly cwd: string
    /** Files whose content the command prints or counts. */
    readonly reads: readonly string[]
    /** Directories whose files' content the command searches recursively. */
    readonly trees: readonly string[]
    /** Paths whose names or metadata the command reports, never their content. */
    readonly listings: readonly string[]
    /** The `listings` report hidden names too, an environment file's among them. */
    readonly hiddenNames?: true
    /** Paths that must exist, relative to `cwd`, for the command to be read-only. */
    readonly requires?: readonly string[]
    /** The `trees` are searched as ripgrep searches by default: what Git ignores below them is not read. */
    readonly skipsIgnored?: boolean
    /** ripgrep is given `.` itself with hidden files, and then reads some that only an ignore file above it ignores. */
    readonly hiddenHere?: true
    /**
     * ripgrep keeps its rule of skipping hidden entries, which only a glob or an ignore file's `!` pattern then lifts; with a
     * file type, as in `rg -t sh`, only hidden directories are sure to be skipped.
     */
    readonly skipsHidden?: 'entries' | 'directories'
    /** The file globs that choose which files below the `trees` are read. */
    readonly globs?: SearchGlobs
    /** A `reads` operand may name a revision instead, so one that names no existing path reads nothing. */
    readonly revisionOperands?: boolean
    /** The command follows links below its `trees`, which a walk that does not follow them cannot vouch for. */
    readonly followsLinks?: true
    /** The command copies its `trees`, so what they carry to the destination is judged too. */
    readonly carries?: true
}

/**
 * The globs of a search as spelled: with any `including`, only a file one matches is read, a hidden or ignored one too
 * (`rg -g`, `grep --include`); an `excluding` one leaves out the files, directories or both it matches.
 */
export interface SearchGlobs {
    readonly including: readonly string[]
    readonly excluding: readonly Readonly<{ glob: string; of: 'files' | 'directories' | 'both' }>[]
}

type Classified = Omit<ReadOnlyAccess, 'cwd'> | undefined

// One table of option shapes per command. Anything absent is not read-only, so an unknown or
// newly added option (`rg --pre`, `find -exec`, `fd --exec`, `git diff --output`) falls back to
// the ordinary rules instead of being allowed.
interface OptionTable {
    readonly flags: ReadonlySet<string>
    readonly values: ReadonlySet<string>
    /** Value options whose operand is a file the command reads. */
    readonly fileValues?: ReadonlySet<string>
    /** Long options whose value is optional and therefore only ever attached with `=`. */
    readonly attachedOnly?: ReadonlySet<string>
    /** Value options whose operand must be a count, so it cannot smuggle a path or a program. */
    readonly countValues?: ReadonlySet<string>
    /** Value options whose operand is a glob that chooses which files are read. */
    readonly globValues?: ReadonlySet<string>
    /** Short flags that may be clustered, as in `-in`. */
    readonly cluster?: RegExp
    /** A short option whose count is optional and only ever attached, as in `-C3`. */
    readonly optionalCount?: RegExp
}

const set = (...values: string[]) => new Set(values)

/** `terminator` is the index of the `--` that ends the options, or -1; a `--` taken as an option's value is not one. */
interface Options { readonly positionals: string[]; readonly present: Set<string>; readonly files: string[]; readonly globs: readonly (readonly [string, string])[]; readonly terminator: number }

function parseOptions(argv: readonly string[], table: OptionTable): Options | undefined {
    const positionals: string[] = []
    const present = new Set<string>()
    const files: string[] = []
    const globs: Array<readonly [string, string]> = []
    let options = true
    let terminator = -1
    for (let index = 0; index < argv.length; index++) {
        const word = argv[index]!
        if (!options || word === '-' || !word.startsWith('-')) { positionals.push(word); continue }
        if (word === '--') { options = false; terminator = index; continue }
        const long = word.startsWith('--')
        const equals = long ? word.indexOf('=') : -1
        // `-n5` attaches a short option's value; `--lines=5` attaches a long one's.
        const name = long ? (equals < 0 ? word : word.slice(0, equals)) : table.values.has(word.slice(0, 2)) ? word.slice(0, 2) : word
        if (table.values.has(name)) {
            const value = long ? (equals < 0 ? argv[++index] : word.slice(equals + 1)) : word.length > 2 ? word.slice(2) : argv[++index]
            if (value === undefined || table.countValues?.has(name) && !/^[+-]?\d+[bkKmMgG]?$/.test(value)) return undefined
            if (table.fileValues?.has(name)) files.push(value)
            if (table.globValues?.has(name)) globs.push([name, value])
            present.add(name)
        } else if (long && table.attachedOnly?.has(name)) present.add(name)
        // BSD grep's `-C` takes an optional count, only ever attached, so a bare `-C` never takes the next word.
        else if (table.optionalCount?.test(word)) present.add(word.slice(0, 2))
        else if (equals < 0 && table.flags.has(word)) present.add(word)
        else if (equals < 0 && table.cluster?.test(word)) for (const flag of word.slice(1)) present.add(`-${flag}`)
        else return undefined
    }
    return { positionals, present, files, globs, terminator }
}

const LS: OptionTable = { flags: set('--all', '--almost-all', '--classify', '--human-readable', '--recursive', '--reverse'), values: set(), attachedOnly: set('--color'), cluster: /^-[1aAbBcCdFfghiklLmnopqrRsStTuUvwxX@]+$/ }
const CAT: OptionTable = { flags: set('--number', '--number-nonblank', '--show-all', '--show-ends', '--show-tabs', '--squeeze-blank'), values: set(), cluster: /^-[AbeEnstTuv]+$/ }
// `head -5` is the legacy count spelling.
const HEAD_TAIL: OptionTable = { flags: set('-q', '-v', '--quiet', '--silent', '--verbose'), values: set('-n', '-c', '--lines', '--bytes'),
    countValues: set('-n', '-c', '--lines', '--bytes'), cluster: /^-\d+$/ }
// `tail -f` keeps reading the files it names, and nothing else.
const TAIL: OptionTable = { ...HEAD_TAIL, flags: new Set([...HEAD_TAIL.flags, '-f', '-F', '--follow', '--retry']), attachedOnly: set('--follow') }
// Only output-shaping flags: `-f`/`--from-file` and `-L` read programs and modules, so neither is listed;
// `--arg`-style pairs are read before this table, with `--rawfile` and `--slurpfile` files inspected as reads.
const JQ: OptionTable = { flags: set('--raw-output', '--compact-output', '--sort-keys', '--slurp', '--exit-status', '--tab', '--join-output', '--ascii-output', '--monochrome-output'),
    values: set(), cluster: /^-[rcSseCMjan]+$/ }
// `env`, `$ENV` and `$__prog_args` expose the environment, and `import`/`include` read module files.
const JQ_UNSAFE_FILTER = /\benv\b|\$ENV\b|\$__prog|\b(?:import|include|input_filename|getpath_file)\b/
const WC: OptionTable = { flags: set('--bytes', '--chars', '--lines', '--words', '--max-line-length'), values: set(), cluster: /^-[clmwL]+$/ }
const GREP: OptionTable = {
    flags: set('--recursive', '--dereference-recursive', '--ignore-case', '--invert-match', '--word-regexp', '--line-regexp', '--count',
        '--files-with-matches', '--files-without-match', '--line-number', '--no-filename', '--with-filename', '--only-matching', '--quiet', '--silent',
        '--no-messages', '--fixed-strings', '--extended-regexp', '--basic-regexp', '--perl-regexp', '--null', '--text'),
    values: set('-e', '--regexp', '-f', '--file', '-A', '-B', '--after-context', '--before-context', '-m', '--max-count',
        '--include', '--exclude', '--exclude-dir'),
    fileValues: set('-f', '--file'),
    globValues: set('--include', '--exclude', '--exclude-dir'),
    countValues: set('-A', '-B', '--after-context', '--before-context', '-m', '--max-count'),
    // A misread optional value would swallow the next word, so a file operand would go uninspected.
    // BSD grep, the macOS default, takes `-C` and `--context` values only attached, unlike GNU grep.
    attachedOnly: set('--color', '--colour', '--context'),
    cluster: /^-[iIvwxclLnhHoqsrRFEGPaZz]+$/,
    optionalCount: /^-C\d*$/,
}
// Compressed and symlink-following searches read past what the declared protections can see, and `--pre` and
// `--hostname-bin` run programs, so none is listed. A search that reads what Git ignores (`-u`, `--no-ignore`) has its
// whole tree walked for secrets instead of only what Git leaves unignored.
const RG: OptionTable = {
    flags: set('--ignore-case', '--smart-case', '--case-sensitive', '--word-regexp', '--line-regexp', '--invert-match', '--line-number',
        '--no-line-number', '--files-with-matches', '--files-without-match', '--count', '--count-matches', '--fixed-strings', '--with-filename',
        '--no-filename', '--only-matching', '--quiet', '--files', '--no-heading', '--heading', '--vimgrep', '--json', '--column', '--trim', '--stats',
        '--hidden', '--unrestricted', '--no-ignore', '--no-ignore-vcs', '--no-ignore-dot', '--no-ignore-parent', '--no-ignore-global', '--multiline', '--pcre2'),
    values: set('-e', '--regexp', '-f', '--file', '-g', '--glob', '--iglob', '-t', '--type', '-T', '--type-not', '-A', '-B', '-C',
        '--after-context', '--before-context', '--context', '-m', '--max-count', '-d', '--max-depth', '--max-filesize', '-M', '--max-columns',
        '--sort', '--sortr', '--color', '--colors'),
    fileValues: set('-f', '--file'),
    countValues: set('-A', '-B', '-C', '--after-context', '--before-context', '--context', '-m', '--max-count', '-d', '--max-depth'),
    globValues: set('-g', '--glob', '--iglob'),
    cluster: /^-[iSswxvnNlcFHIoqpuU.P]+$/,
}
const FD: OptionTable = {
    flags: set('--hidden', '--no-ignore', '--case-sensitive', '--ignore-case', '--glob', '--regex', '--fixed-strings', '--absolute-path', '--print0', '--full-path'),
    values: set('-t', '--type', '-e', '--extension', '-d', '--max-depth', '--min-depth', '-E', '--exclude', '--max-results', '--color'),
    cluster: /^-[HIsigFap01]+$/,
}
// File metadata only. BSD `-f` and `-t` take a format; GNU reads them as flags, so the word after one is a file whose metadata alone is printed.
const STAT: OptionTable = { flags: set('--dereference', '--terse', '--file-system'), values: set('-f', '-t', '-c', '--format', '--printf'), cluster: /^-[LFnqrsxlH]+$/ }
// Byte comparison of two files: `-i` and `-n` take only counts, and the skips after the files are counts too.
const CMP: OptionTable = { flags: set('-b', '-l', '-s', '--print-bytes', '--verbose', '--quiet', '--silent'), values: set('-i', '-n', '--ignore-initial', '--bytes'),
    countValues: set('-i', '-n', '--ignore-initial', '--bytes'), cluster: /^-[bls]+$/ }
// Output and comparison shaping only: `-X` and `--from-file`/`--to-file` read more files, and BSD's `-l` pipes the output through pr.
const DIFF: OptionTable = {
    flags: set('--brief', '--report-identical-files', '--recursive', '--new-file', '--unidirectional-new-file', '--ignore-case', '--ignore-all-space',
        '--ignore-space-change', '--ignore-blank-lines', '--ignore-tab-expansion', '--ignore-trailing-space', '--strip-trailing-cr', '--text', '--expand-tabs',
        '--side-by-side', '--suppress-common-lines', '--left-column', '--normal', '--show-c-function', '--minimal', '--speed-large-files', '--initial-tab'),
    values: set('-U', '-C', '-I', '-L', '-W', '-x', '--ignore-matching-lines', '--label', '--width', '--exclude', '--show-function-line'),
    countValues: set('-U', '-C', '-W', '--width'),
    attachedOnly: set('--color', '--unified', '--context'),
    cluster: /^-[uqsrNPiwbBEZTatycpd]+$/,
}
const FIND_VALUE = set('-name', '-iname', '-path', '-ipath', '-wholename', '-iwholename', '-regex', '-iregex', '-type', '-maxdepth', '-mindepth',
    '-mtime', '-mmin', '-atime', '-amin', '-ctime', '-cmin', '-size', '-user', '-group', '-perm', '-newer')
const FIND_FLAG = set('-print', '-print0', '-prune', '-empty', '-not', '!', '-a', '-and', '-o', '-or', '(', ')', '-depth', '-xdev', '-mount', '-true', '-false', '-quit')

// Each runs a command on the paths find selects, up to a `;` or a `{} +`.
const FIND_EXEC = set('-exec', '-execdir', '-ok', '-okdir')
// What a found path becomes in the command find runs: never a path of the tree, so its place in the access is plain.
const FOUND = '\0found'
// Programs that print only the names, sizes, counts, types or link targets of the paths find hands them, never their
// text, so what find finds is not searched for secrets as a reader's tree is. Each pattern admits the words that keep
// it so: `--files0-from` and `file -f` read a found file as a list of names and echo the ones they cannot open, and
// `file -z` and `-Z` look inside compressed files. `file` may still quote a few bytes some formats' magic describes.
// GNU tools take any unique prefix of a long option, so `--files0-fr` and `--fi` are `--files0-from` too.
const ANY_BUT_NAME_LIST = { test: (word: string) => !abbreviates(word.split('=')[0]!, '--files0-from', 3) }
const FOUND_METADATA: ReadonlyMap<string, { test(word: string): boolean }> = new Map([
    ['wc', /^(?:-[clmwL]+|--(?:lines|words|bytes|chars|max-line-length))$/],
    ['file', /^(?:-[bhiIkLnN0]+|--(?:brief|mime|mime-type|mime-encoding|extension|dereference|no-dereference|no-pad|no-buffer|keep-going|print0))$/],
    ...['ls', 'stat', 'du', 'basename', 'dirname', 'realpath', 'readlink'].map(name => [name, ANY_BUT_NAME_LIST] as const),
])

/** Whether every program `find` runs on what it finds prints only facts about the found paths, never their text. */
export function findPrintsOnlyMetadata(argv: readonly string[]): boolean {
    let clauses = 0
    for (let index = 0; index < argv.length; index++) {
        if (!FIND_EXEC.has(argv[index]!)) continue
        const end = argv.findIndex((item, at) => at > index && (item === ';' || item === '+' && argv[at - 1] === '{}'))
        const [program, ...args] = argv.slice(index + 1, end < 0 ? undefined : end)
        const allowed = program === undefined ? undefined : FOUND_METADATA.get(program)
        if (end < 0 || !allowed || args.some(arg => arg !== '{}' && (arg.includes('{}') || !allowed.test(arg)))) return false
        clauses++
        index = end
    }
    return clauses > 0
}

/**
 * find lists its roots; a command it runs on each found path is read-only only when the profile classifies it so with
 * that path in place of `{}`, and then whatever it does with the path, reading or listing, reaches every path below the roots.
 */
function find(argv: readonly string[], cwd: string, environment: { readonly ripgrepConfigActive: boolean }): Classified {
    let index = 0
    const roots: string[] = []
    while (index < argv.length && !argv[index]!.startsWith('-') && argv[index] !== '!' && argv[index] !== '(') roots.push(argv[index++]!)
    const tree = roots.length ? [...roots] : ['.']
    const access: { reads: string[]; trees: string[]; listings: string[]; followsLinks?: true } = { reads: [], trees: [], listings: [...tree] }
    for (; index < argv.length; index++) {
        const word = argv[index]!
        if (FIND_FLAG.has(word)) continue
        if (FIND_EXEC.has(word)) {
            const end = argv.findIndex((item, at) => at > index && (item === ';' || item === '+' && argv[at - 1] === '{}'))
            const [program, ...args] = argv.slice(index + 1, end)
            if (end < 0 || program === undefined || program.includes('{}') || args.some(arg => arg !== '{}' && arg.includes('{}'))) return undefined
            const ran = classifyReadOnlyInvocation({ executable: program, argv: args.map(arg => arg === '{}' ? FOUND : arg), cwd, wrapped: false, words: [], redirects: [] },
                { ripgrepConfigActive: environment.ripgrepConfigActive })
            const found = (paths: readonly string[]) => paths.filter(path => path !== FOUND)
            // `-execdir` runs in each found path's directory, where any other path the command names resolves.
            if (!ran || ran.requires || ran.followsLinks || word.endsWith('dir') && found([...ran.reads, ...ran.trees, ...ran.listings]).length) return undefined
            access.reads.push(...found(ran.reads))
            access.trees.push(...found(ran.trees))
            // find lists a link without following it, but the program it hands the link to reads what it names.
            if ([...ran.reads, ...ran.trees].includes(FOUND) && !findPrintsOnlyMetadata(argv)) { access.trees.push(...tree); access.followsLinks = true }
            access.listings.push(...found(ran.listings))
            index = end
            continue
        }
        if (!FIND_VALUE.has(word) || argv[index + 1] === undefined) return undefined
        if (word === '-newer') access.listings.push(argv[index + 1]!)
        index++
    }
    return access
}

function searchGlobs(options: Options): SearchGlobs | undefined {
    if (!options.globs.length) return undefined
    // grep names what a glob is for in its option; ripgrep marks an exclusion with `!`, and one for directories with a last `/`.
    const excluded = (name: string, value: string) => name === '--exclude' ? { glob: value, of: 'files' as const } : name === '--exclude-dir' ? { glob: value, of: 'directories' as const }
        : name !== '--include' && value.startsWith('!') ? { glob: value.slice(1).replace(/^\*\*\//, '').replace(/\/$/, ''), of: value.endsWith('/') ? 'directories' as const : 'both' as const } : undefined
    return { including: options.globs.flatMap(([name, value]) => excluded(name, value) ? [] : [value]),
        excluding: options.globs.flatMap(([name, value]) => excluded(name, value) ?? []) }
}

function search(argv: readonly string[], table: OptionTable, recursiveByDefault: boolean, piped = false): Classified {
    const parsed = parseOptions(argv, table)
    if (!parsed) return undefined
    const listOnly = parsed.present.has('--files')
    const explicitPattern = ['-e', '--regexp', '-f', '--file'].some(name => parsed.present.has(name))
    const operands = listOnly || explicitPattern ? parsed.positionals : parsed.positionals.slice(1)
    if (!listOnly && !explicitPattern && parsed.positionals.length === 0) return undefined
    const recursive = recursiveByDefault || ['-r', '-R', '--recursive', '--dereference-recursive'].some(name => parsed.present.has(name))
    // grep follows symlinks with -R, so its walk is judged through every link it would follow.
    const followsLinks = parsed.present.has('-R') || parsed.present.has('--dereference-recursive')
    // ripgrep given no path searches its standard input when that is a pipe, not the working directory.
    const paths = operands.length ? operands : recursive && !(recursiveByDefault && piped) ? ['.'] : []
    if (listOnly) return { reads: parsed.files, trees: [], listings: paths }
    const globs = searchGlobs(parsed)
    // ripgrep keeps its ignore rules until an option such as `-u` or `--no-ignore-vcs` drops one.
    const skipsIgnored = recursiveByDefault && ![...parsed.present].some(name => name === '-u' || name === '--unrestricted' || name.startsWith('--no-ignore'))
    const hiddenHere = operands.includes('.') && ['--hidden', '-.'].some(name => parsed.present.has(name))
    return recursive ? { reads: parsed.files, trees: paths, listings: [], ...followsLinks ? { followsLinks: true as const } : {},
        ...skipsIgnored ? { skipsIgnored, ...['--hidden', '-.'].some(name => parsed.present.has(name)) ? {} : { skipsHidden: ['-t', '--type'].some(name => parsed.present.has(name)) ? 'directories' as const : 'entries' as const }, ...hiddenHere ? { hiddenHere: true as const } : {} } : {}, ...globs ? { globs } : {} } : { reads: [...parsed.files, ...paths], trees: [], listings: [] }
}

// Only `p` and `d` commands on line-number, last-line or pattern addresses, and `s` substitutions whose
// flags neither write (`w`) nor run the result (GNU `e`): any other sed command can write (`w`), read
// another file (`r`), run a program (GNU `e`) or edit in place (`-i`).
const SED_ADDRESS = String.raw`(?:\d+|\$|/(?:[^/\\]|\\.)*/I?)`
const SED_COMMAND = String.raw`(?:${SED_ADDRESS}(?:,${SED_ADDRESS})?[pd]|s/(?:[^/\\]|\\.)*/(?:[^/\\]|\\.)*/[gpiI0-9]*)`
const SED_PRINT = new RegExp(String.raw`^${SED_COMMAND}(?:;${SED_COMMAND})*$`)

function sed(argv: readonly string[]): Classified {
    const scripts: string[] = []
    const operands: string[] = []
    let options = true
    for (let index = 0; index < argv.length; index++) {
        const word = argv[index]!
        if (options && word === '--') options = false
        else if (!options || word === '-' || !word.startsWith('-')) operands.push(word)
        else if (word === '-e' || word === '--expression') {
            const script = argv[++index]
            if (script === undefined) return undefined
            scripts.push(script)
        } else if (word.startsWith('--expression=')) scripts.push(word.slice('--expression='.length))
        else if (!['-n', '--quiet', '--silent'].includes(word)) return undefined
    }
    // Without -e the first operand is the script.
    if (!scripts.length && operands.length) scripts.push(operands.shift()!)
    return scripts.length && scripts.every(script => SED_PRINT.test(script)) ? { reads: operands, trees: [], listings: [] } : undefined
}

/** cmp reads its one or two files; the words after them are byte counts to skip. */
function cmp(argv: readonly string[]): Classified {
    const parsed = parseOptions(argv, CMP)
    if (!parsed || !parsed.positionals.length || parsed.positionals.length > 4 || parsed.positionals.slice(2).some(skip => !/^\d+[kKmMgG]?$/.test(skip))) return undefined
    return { reads: parsed.positionals.slice(0, 2), trees: [], listings: [] }
}

/**
 * diff compares two files, or the files directly inside two directories and with -r everything below them, so each
 * operand is judged as a tree: what lies below it may be printed. It follows links there, which the evaluator's
 * source-tree check judges.
 */
function diff(argv: readonly string[]): Classified {
    const parsed = parseOptions(argv, DIFF)
    return parsed && parsed.positionals.length === 2 ? { reads: [], trees: parsed.positionals, listings: [] } : undefined
}

function files(argv: readonly string[], table: OptionTable): Classified {
    const parsed = parseOptions(argv, table)
    return parsed && { reads: parsed.positionals, trees: [], listings: [] }
}

// `--arg` and `--argjson` bind a name to a value, `--rawfile` and `--slurpfile` to a file's content.
const JQ_PAIRS = set('--arg', '--argjson', '--rawfile', '--slurpfile')

function jq(argv: readonly string[]): Classified {
    const words: string[] = []
    const files: string[] = []
    for (let index = 0; index < argv.length; index++) {
        const word = argv[index]!
        if (word === '--') { words.push(...argv.slice(index)); break }
        if (JQ_PAIRS.has(word)) {
            const value = argv[index + 2]
            if (argv[index + 1] === undefined || value === undefined) return undefined
            if (word === '--rawfile' || word === '--slurpfile') files.push(value)
            index += 2
        } else if (word === '--indent') {
            if (!/^\d$/.test(argv[++index] ?? '')) return undefined
        } else words.push(word)
    }
    const classified = jqWords(words)
    return classified && { ...classified, reads: [...files, ...classified.reads] }
}

function jqWords(argv: readonly string[]): Classified {
    const parsed = parseOptions(argv, JQ)
    const [filter, ...operands] = parsed?.positionals ?? []
    // `-n` reads no input, so a file operand with it is still just a read; the filter alone must be inert.
    return parsed && filter !== undefined && !JQ_UNSAFE_FILTER.test(filter) ? { reads: operands, trees: [], listings: [] } : undefined
}

const GIT_READ_VERBS = set('status', 'diff', 'log', 'show')
// Git takes a long option by any unique prefix.
const abbreviates = (word: string, option: string, shortest: number) => word.length >= shortest && option.startsWith(word)
const GIT_GREP_IGNORED = (word: string) => abbreviates(word, '--no-index', 8) || abbreviates(word, '--untracked', 3) || abbreviates(word, '--no-exclude-standard', 8)
/** Whether git grep reads files Git ignores: `--no-index`, or `--untracked` with `--no-exclude-standard`. */
export function gitGrepReadsIgnored(args: readonly string[]): boolean {
    const { options } = gitGrepOptions(args)
    return options.some(arg => abbreviates(arg, '--no-index', 8)) || options.some(arg => abbreviates(arg, '--untracked', 3)) && options.some(arg => abbreviates(arg, '--no-exclude-standard', 8))
}
const GIT_GREP: OptionTable = {
    flags: set('--line-number', '--ignore-case', '--word-regexp', '--invert-match', '--count', '--files-with-matches', '--name-only', '--files-without-match',
        '--extended-regexp', '--fixed-strings', '--basic-regexp', '--perl-regexp', '--full-name', '--heading', '--break', '--show-function', '--column', '--only-matching',
        '--quiet', '--null', '--all-match', '--and', '--or', '--not', '--cached', '-I', '--recursive'),
    values: set('-e', '-f', '-A', '-B', '-C', '--after-context', '--before-context', '--context', '-m', '--max-count', '--max-depth'),
    fileValues: set('-f'),
    countValues: set('-A', '-B', '-C', '--after-context', '--before-context', '--context', '-m', '--max-count', '--max-depth'),
    attachedOnly: set('--color', '--colour'),
    cluster: /^-[nivwclLhHEFGPzqoW]+$/,
}
const GIT_BLAME: OptionTable = {
    flags: set('-w', '-s', '-l', '-t', '-n', '-f', '-e', '-p', '-c', '-b', '--porcelain', '--line-porcelain', '--incremental', '--root', '--show-name', '--show-number',
        '--show-email', '--show-stats', '--minimal', '-M', '-C'),
    values: set('-L', '--date', '--since'),
    attachedOnly: set('--abbrev', '--color-lines', '--color-by-age'),
}
const GIT_BRANCH_LIST = set('--list', '-l', '-a', '--all', '-r', '--remotes', '-v', '-vv', '--verbose', '--show-current')
const GIT_CONFIG_SECTIONS = set('user', 'core', 'init', 'pull', 'push', 'merge', 'rebase', 'commit', 'tag', 'fetch', 'status', 'log', 'diff', 'color', 'advice', 'safe', 'gpg')
// Scope and display only: `--file` and `--blob` read other input, and the rest write or list.
const GIT_CONFIG_READ = set('--global', '--system', '--local', '--worktree', '--includes', '--no-includes', '--show-origin', '--show-scope', '-z', '--null',
    '--bool', '--int', '--bool-or-int', '--path')
const GIT_MERGE_BASE = set('--all', '-a', '--is-ancestor', '--independent', '--octopus', '--fork-point')
// Names, modes and object names only: `--eol` reads file content, `--with-tree` and `--exclude-from` name more input.
const GIT_LS_FILES = set('-z', '-c', '--cached', '-d', '--deleted', '-m', '--modified', '-o', '--others', '-s', '--stage', '-u', '--unmerged',
    '--exclude-standard', '--directory', '--no-empty-directory', '--full-name', '--error-unmatch')
// Diff output that names files or counts lines; any other diff output prints file content.
const GIT_NAME_ONLY = set('--stat', '--compact-summary', '--numstat', '--shortstat', '--name-only', '--name-status', '--summary', '--raw', '--dirstat', '-s', '--no-patch', '--quiet')
// Options that print changed lines: patch output, and `--check`, which quotes each line it flags. Git
// also accepts some short options bundled, so any single-dash word holding one of their letters counts. `-m`, `-W` and
// `--word-diff` only shape a patch another option asks for (measured with Git 2.54).
const GIT_PATCH = /^(?:--patch(?:-with-(?:stat|raw))?|--cc|--dd|--remerge-diff|--diff-merges|--unified|--binary|--check)$/

// Options of `git diff`, `log` and `show` that take the next word as their value, a pattern, date,
// count or object name and never a path; measured with Git 2.54, where each left that word out of the
// revisions. Options that take only an attached value, such as `-U3` or `--relative=dir`, are not listed.
const GIT_SEPARATE_VALUES = set('--grep', '--author', '--committer', '--since', '--until', '--after', '--before', '--max-count', '--skip', '--date', '--encoding',
    '--diff-filter', '--word-diff-regex', '--stat-width', '--anchored', '--output-indicator-new', '--output-indicator-old', '--output-indicator-context', '--find-object',
    '-I', '-S', '-G', '-n', '-l', '-L')
// The same for `git grep`, whose `-f` value is a file it reads, so it is not listed.
const GIT_GREP_SEPARATE_VALUES = set('-e', '--regexp', '-A', '-B', '-C', '--after-context', '--before-context', '--context', '-m', '--max-count', '--max-depth', '--threads')

/** The options of `git grep`, without the values they take in the next word, and where they end: Git reads none after its first operand. */
function gitGrepOptions(args: readonly string[]): { readonly options: readonly string[]; readonly end: number } {
    const options: string[] = []
    let at = 0
    for (; at < args.length && (/^-(?!-$|-end-of-options$)./.test(args[at]!) || ['(', ')'].includes(args[at]!)); at++) {
        const arg = args[at]!
        options.push(arg)
        // A cluster ends in the short option that takes the next word, and Git takes a long option by any unique prefix.
        if (/^-[^-efABCmO]*[efABCm]$/.test(arg) || [...GIT_GREP_SEPARATE_VALUES].some(option => option.startsWith('--') && abbreviates(arg, option, 4))) at++
    }
    return { options, end: Math.min(at, args.length) }
}

/**
 * The words of a Git command that prints content which can name a revision or a path: before the
 * first `--`, every word that is neither an option nor an option's value, and for `grep` not its
 * pattern; after it, every pathspec. An archive's or patch series' output option takes a path that is
 * written, judged as a write elsewhere.
 */
export function gitContentOperands(verb: string, args: readonly string[]): { readonly revisions: readonly string[]; readonly pathspecs: readonly string[] | null } {
    const values = verb === 'grep' ? GIT_GREP_SEPARATE_VALUES : GIT_SEPARATE_VALUES
    const revisions: string[] = []
    let explicitPattern = false
    let at = 0
    for (; at < args.length && args[at] !== '--'; at++) {
        const arg = args[at]!
        if (!arg.startsWith('-')) { revisions.push(arg); continue }
        if (verb === 'grep' && /^(?:-[a-zA-Z]*[ef]|--(?:regexp|file))(?:=|$)/.test(arg)) explicitPattern = true
        if (values.has(arg) || ['archive', 'format-patch'].includes(verb) && /^(?:-[a-zA-Z]*o|--o[a-z-]*)$/.test(arg)) at++
    }
    return { revisions: verb === 'grep' && !explicitPattern ? revisions.slice(1) : revisions, pathspecs: at < args.length ? args.slice(at + 1) : null }
}

/**
 * The path a `rev:path` object name names, from the work tree's top, which `requires` makes the
 * working directory; '' for the revision's whole tree. Undefined for a form the inspection cannot
 * place: `:path` and `:N:path` name the index, `:/text` a commit, `./` and `../` are relative to a
 * directory the guard does not know, and a stash's commits hold untracked files.
 */
function committedPath(object: string): string | undefined {
    const at = object.indexOf(':')
    const file = object.slice(at + 1)
    if (at <= 0 || object.startsWith('-') || file.includes(':') || /^\.\.?(?:\/|$)/.test(file) || file.startsWith('/') || /[*?[\\]/.test(file)
        || /(?:^|[^\w])stash(?:@|$|\^|~)/.test(object.slice(0, at))) return undefined
    return file
}

// Options of the verbs below that choose what a listing of names looks like, or keep a printed file out of it: how each
// file is shown, a filter that hides a renamed file's old name, and rename detection, which lists only the new one.
const GIT_LISTING_DROPS = /^(?:-[pusWq]|-U\d*|-[MCB][\d%/]*|--(?:patch|patch-with-stat|patch-with-raw|unified|function-context|binary|full-index|check|no-patch|name-only|name-status|raw|stat|numstat|shortstat|summary|compact-summary|dirstat|cumulative|graph|quiet|exit-code|ext-diff|textconv|color|color-words|word-diff|color-moved|find-renames|find-copies|find-copies-harder|break-rewrites|relative|line-prefix|show-signature|format|pretty|oneline|output|diff-filter|i-still-use-this)(?:=.*)?)$/s
const GIT_LISTING = ['--name-only', '-z', '--format=', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-relative', '--no-color', '--no-show-signature', '--ignore-submodules']

/**
 * The Git words that list the files whose content `git <verb> <args>` prints, by asking the same command for names: the
 * same revisions, limits and pathspecs, for `git grep` the files it matches. Undefined for a command that prints no file
 * content, or only a file it names, which is judged by that name: a blob, a blame or a line-range log. Run beside Git's
 * own configuration, it starts no program: no external diff, text conversion, signature check or pager.
 */
export function gitPrintedFiles(verb: string, args: readonly string[]): readonly string[] | undefined {
    const end = args.indexOf('--')
    const options = end < 0 ? args : args.slice(0, end)
    const name = (arg: string) => arg.split('=')[0]!
    if (verb === 'grep') {
        const { options: chosen, end: operands } = gitGrepOptions(args)
        // `-O` opens a pager on every file it finds, whatever else is asked. `-l`, `-L`, `-c` and `-q` print no line unless a
        // later option undoes them, and `--no-index` is judged as a search of its trees.
        if (gitGrepReadsIgnored(args) || !chosen.some(arg => /^-[^-efABCm]*O|^--(?:no-(?:files|na|cou|q)|op)/.test(arg))
            && chosen.some(arg => /^-[^-efABCmO]*[lLcq]/.test(arg) || /^--(?:files-with|name-only|count|quiet)/.test(arg))) return undefined
        // Patterns the command reads from standard input or a descriptor are not here to ask with, so it is asked for every file
        // it searches, which an empty pattern matches.
        const words = args.slice(0, operands)
        if (words.some((arg, at) => { const value = /^-[^-efABCmO]*f(.*)$/s.exec(arg)?.[1]; return value !== undefined && /^(?:-$|\/dev\/|<\()/.test(value || (words[at + 1] ?? '')) })) {
            const where = chosen.filter(arg => abbreviates(arg, '--cached', 4) || abbreviates(arg, '--untracked', 3) || abbreviates(arg, '--recurse-submodules', 9))
            return ['grep', ...where, '-l', '-z', '--full-name', '--no-color', '--no-textconv', '-e', '', ...args.slice(operands)]
        }
        // The last of two options that disagree wins, so these follow the command's own, and no pager or filter starts.
        return ['grep', ...args.slice(0, operands), '-l', '-z', '--full-name', '--no-color', '--no-textconv', '--no-open-files-in-pager', ...args.slice(operands)]
    }
    const stash = verb === 'stash' && args[0] === 'show'
    if (!stash && !['diff', 'log', 'show', 'whatchanged', 'diff-tree', 'diff-index', 'diff-files'].includes(verb)
        || options.some(arg => /^-L|^--no-index$/.test(arg))) return undefined
    // The rest of a word after `-S`, `-G`, `-O` or `-I` is that option's value.
    const patch = options.some(arg => GIT_PATCH.test(name(arg)) || /^-[^-SGOI]*[pucU]/.test(arg))
    // `diff` and `show` print a patch unless told to print something else, as `stash show` does given any option of theirs;
    // the others only when asked for one.
    const prints = stash ? options.some(arg => arg.startsWith('-') && !/^--(?:include|only)-untracked$/.test(arg)) : ['diff', 'show'].includes(verb)
    if (!patch && (!prints || options.some(arg => GIT_NAME_ONLY.has(name(arg))))) return undefined
    // Only `--diff-filter=M` means the same without rename detection: such a file has one name on both sides.
    const kept = (stash ? options.slice(1) : options).filter((arg, at, all) => (arg === '--diff-filter=M' || !GIT_LISTING_DROPS.test(arg)) && !['--output', '--diff-filter', '--line-prefix'].includes(all[at - 1] ?? ''))
    // Revisions a command reads from standard input are not here to list, so every ref stands for them.
    const piped = ['log', 'show', 'whatchanged'].includes(verb) && kept.includes('--stdin')
    // `show` prints each commit it names as `log --cc` does; given a blob, it would print the content itself.
    const listing = stash ? ['stash', 'show'] : verb === 'show' && !piped ? ['log', '--no-walk=unsorted', '--cc'] : ['show', 'whatchanged'].includes(verb) ? ['log'] : verb === 'diff-tree' ? ['diff-tree', '-r'] : [verb]
    return [...listing, ...GIT_LISTING, ...kept.map(arg => piped && arg === '--stdin' ? '--all' : arg), ...end < 0 ? [] : args.slice(end)]
}

/**
 * What a diff's one `--relative` option leaves of the files it prints: those whose path from the work tree's top starts
 * with `prefix`, or without one those below the working directory. Undefined where the options do not say so plainly:
 * another spelling of the option, or one that may be the value of the option before it.
 */
export function gitRelativePrefix(args: readonly string[]): Readonly<{ prefix?: string }> | undefined {
    const end = args.indexOf('--')
    const options = end < 0 ? args : args.slice(0, end)
    const [at, ...more] = options.flatMap((arg, index) => /^--(?:no-)?r(?:e|el.*)?(?:=|$)/s.test(arg) ? [index] : [])
    if (at === undefined || more.length) return undefined
    const [name, prefix] = options[at]!.split(/=(.*)/s)
    const before = options[at - 1] ?? ''
    if (name !== '--relative' || prefix === '' || before.startsWith('-') && !/^(?:-[pubw]|-U\d+|--(?:patch|cached|staged|stat|color|no-color|no-renames|no-ext-diff)|--.*=.*)$/s.test(before)) return undefined
    return prefix === undefined ? {} : { prefix }
}

// Git discovers an implicit bare repository in any directory holding HEAD, objects and refs, and runs
// programs its config names, so read-only Git runs only where `.git` exists: discovery takes it before
// the directory itself, and nothing under `.git` is agent-writable.
function git(argv: readonly string[], cwd: string): ReadOnlyAccess | undefined {
    let index = 0
    let directory = cwd
    // `-c`, `--git-dir` and friends change which configuration runs; only -C and paging are exact.
    while (argv[index]?.startsWith('-')) {
        const option = argv[index++]!
        if (option === '-C' && argv[index] !== undefined) directory = posix.resolve(directory, argv[index++]!)
        else if (option !== '--no-pager') return undefined
    }
    const verb = argv[index++]
    const given = argv.slice(index)
    // An exclusion only leaves out what the rest of the command would print, so the command is judged without it.
    const end = given.indexOf('--')
    const args = end < 0 ? given : given.filter((arg, at) => at <= end || !/^:(?:[!^]|\(exclude\))/.test(arg))
    const requires = ['.git']
    if (verb === 'worktree') return args[0] === 'list' && args.slice(1).every(arg => ['--porcelain', '-z', '-v', '--verbose'].includes(arg))
        ? { cwd: directory, reads: [], trees: [], listings: [], requires } : undefined
    // Branch names are positional only when creating, renaming or deleting, so flags alone only list.
    if (verb === 'branch') return args.every(arg => GIT_BRANCH_LIST.has(arg)) ? { cwd: directory, reads: [], trees: [], listings: [], requires } : undefined
    // rev-parse prints object names, refs and repository paths, never file content.
    if (verb === 'rev-parse') return args.some(arg => /^--(?:git-path|resolve-git-dir|parseopt|sq-quote)(?:=|$)/.test(arg)) ? undefined : { cwd: directory, reads: [], trees: [], listings: [], requires }
    // One key, from a section whose values name no remote, URL, header or credential helper, any of
    // which can hold a credential; listings and patterns print them all. Reading runs no helper.
    if (verb === 'config') {
        const modern = args[0] === 'get'
        const rest = modern ? args.slice(1) : args
        const actions: string[] = rest.filter(arg => arg === '--get' || arg === '--get-all')
        const [key, ...more] = rest.filter(arg => !arg.startsWith('-'))
        return (modern ? actions.length === 0 : actions.length <= 1) && key !== undefined && more.length === 0 && /^[a-z][a-z0-9-]*\..*[a-z0-9-]$/i.test(key)
            && GIT_CONFIG_SECTIONS.has(key.slice(0, key.indexOf('.')).toLowerCase())
            && rest.every(arg => !arg.startsWith('-') || actions.includes(arg) || GIT_CONFIG_READ.has(arg) || modern && arg === '--all')
            ? { cwd: directory, reads: [], trees: [], listings: [], requires } : undefined
    }
    // Remote names only: `-v`, `show` and `get-url` print URLs, which can carry a credential.
    if (verb === 'remote') return args.length === 0 ? { cwd: directory, reads: [], trees: [], listings: [], requires } : undefined
    // merge-base prints commit names; its operands are always revisions.
    if (verb === 'merge-base') return args.every(arg => !arg.startsWith('-') || GIT_MERGE_BASE.has(arg)) ? { cwd: directory, reads: [], trees: [], listings: [], requires } : undefined
    // ls-files prints index names, modes and object names; its operands are pathspecs it lists.
    if (verb === 'ls-files') {
        const end = args.indexOf('--')
        const options = end < 0 ? args : args.slice(0, end)
        const listings = [...options.filter(arg => !arg.startsWith('-')), ...end < 0 ? [] : args.slice(end + 1)]
        return options.every(arg => !arg.startsWith('-') || GIT_LS_FILES.has(arg)) ? { cwd: directory, reads: [], trees: [], listings, requires } : undefined
    }
    // One object, by type, size, existence or pretty-printed content. A `rev:path` blob name prints that
    // committed file, judged by its path as `git show rev:path` is, and HEAD and its ancestors are
    // commits. Any other object printed may be a blob nothing names, such as an environment file staged
    // once and unstaged, or a tag pointing at one, so it is not read-only. `--batch`, `--filters` and
    // `--textconv` are absent.
    if (verb === 'cat-file') {
        const [mode, object, ...rest] = args
        if (!['-t', '-s', '-e', '-p'].includes(mode ?? '') || object === undefined || object.startsWith('-') || rest.length) return undefined
        if (!object.includes(':')) {
            return mode !== '-p' || /^(?:HEAD|@)(?:[~^]\d*)*$/.test(object) ? { cwd: directory, reads: [], trees: [], listings: [], requires } : undefined
        }
        const file = committedPath(object)
        return !file ? undefined : { cwd: directory, reads: [file], trees: [], listings: [], requires, revisionOperands: true }
    }
    // grep prints matching lines of tracked files, and blame one tracked file's lines: committed content,
    // limited to the pathspecs after `--` or the blamed file. `--untracked` and `--no-index` read files
    // the index does not hold, and `-O` and `--textconv` run programs, so neither table lists them.
    // Without `-e` or `-f` the first operand is the pattern. Every other operand names a path, or before
    // `--` a revision it searches, whose `rev:path` names a path in it; each is inspected as a read.
    if (verb === 'grep') {
        // Reading ignored files, it searches below the working directory as `grep -r` does, so its pathspecs are judged
        // as the trees it searches, and the whole directory when one is a pattern.
        if (gitGrepReadsIgnored(args)) {
            const parsed = parseOptions(args.filter(arg => !GIT_GREP_IGNORED(arg)), GIT_GREP)
            if (!parsed) return undefined
            const operands = parsed.positionals.slice(parsed.present.has('-e') || parsed.present.has('-f') ? 0 : 1)
            return { cwd: directory, reads: parsed.files, trees: !operands.length || operands.some(spec => spec.startsWith(':') || /[*?[\\]/.test(spec)) ? ['.'] : operands, listings: [] }
        }
        const parsed = parseOptions(args, GIT_GREP)
        if (!parsed) return undefined
        const operands = parsed.positionals.slice(parsed.present.has('-e') || parsed.present.has('-f') ? 0 : 1)
        if (operands.some(spec => spec.startsWith(':') || /[*?[\\]/.test(spec))) return undefined
        const reads = operands.map(word => word.includes(':') ? committedPath(word) : word)
        if (reads.some(read => read === undefined)) return undefined
        const searched = reads.filter(read => read !== '') as string[]
        return { cwd: directory, reads: [...parsed.files, ...searched], trees: [], listings: [], requires, revisionOperands: true }
    }
    if (verb === 'blame') {
        const parsed = parseOptions(args, GIT_BLAME)
        const file = parsed?.positionals.at(-1)
        if (!parsed || file === undefined || parsed.positionals.length > 2 || file.includes(':')) return undefined
        return { cwd: directory, reads: [file], trees: [], listings: [], requires, revisionOperands: true }
    }
    // `git show REV:PATH` prints one committed file, judged by its path; the work tree's top is the
    // working directory, which `requires` proves, so the path resolves from there.
    if (verb === 'show' && args.length === 1 && /^[^-:][^:]*:[^:/]/.test(args[0]!) && !/(?:^|[^\w])stash(?:@|$|\^|~|:)/.test(args[0]!)) {
        const file = committedPath(args[0]!)
        if (file === undefined) return undefined
        return { cwd: directory, reads: [file], trees: [], listings: [], requires, revisionOperands: true }
    }
    if (verb === undefined || !GIT_READ_VERBS.has(verb)) return undefined
    // --output writes a file, an external diff driver runs a program, and --no-index prints any file.
    if (args.some(arg => /^--(?:output|ext-diff|textconv|no-index)(?:=|$)/.test(arg))) return undefined
    // An option's value, such as a `--grep` pattern, names nothing; every other word may.
    const { revisions, pathspecs } = gitContentOperands(verb, args)
    const operands = [...revisions, ...pathspecs ?? []]
    // Revision operands that name a blob (`HEAD:path`) print content the path inspection cannot see, and
    // so does `git log -L<range>:<path>`, whose path is attached to the option.
    if (operands.some(arg => arg.includes(':')) || args.some(arg => /^-L/.test(arg))) return undefined
    // A path outside the repository turns `git diff` into a `--no-index` comparison that prints whole
    // trees, and `requires` makes the directory the repository's top, so no operand may leave it.
    if (operands.some(arg => /^\.\.(?:\/|$)/.test(posix.relative(directory, posix.resolve(directory, arg))))) return undefined
    // Operands may be pathspecs whose content is printed, so every operand is inspected as a read.
    return { cwd: directory, reads: operands, trees: [], listings: [], requires, revisionOperands: true }
}

/**
 * How many leading words of `argv` belong to the launcher when `executable` may start cockpit, or
 * undefined when it cannot: the bare `cockpit` name, a path, `node <path>` with `node` bare or a path
 * named `node`, and `npx --no [--] cockpit`. Every spelling is a candidate only; the evaluator counts one
 * as cockpit when its launcher word names it.
 */
export function cockpitLauncherPrefix(executable: string, argv: readonly string[]): number | undefined {
    // `node --require … launcher` would run other code first, so the script must come first. Node named
    // by its absolute path takes its script the same way.
    if (executable === 'node' || executable.includes('/') && posix.basename(executable) === 'node') {
        return argv[0]?.includes('/') && !argv[0].startsWith('-') ? 1 : undefined
    }
    if (executable === 'cockpit' || executable.includes('/')) return 0
    // Without --no, npx downloads and runs a missing package; any other npx option chooses the
    // package, the command or the shell, so only `npx --no cockpit <command>` is read as cockpit's words.
    if (executable !== 'npx' || argv[0] !== '--no') return undefined
    if (argv[1] === '--') return argv[2] === 'cockpit' ? 3 : undefined
    return argv[1] === 'cockpit' && argv[2] !== undefined && !argv[2].startsWith('-') ? 2 : undefined
}

// gh commands that only read the repository's host. Every option they take formats or selects what is printed; `--web`
// starts a browser instead, so it is left out.
const GH_READS = new Set(['pr view', 'pr list', 'pr checks', 'pr status', 'pr diff', 'run view', 'run list', 'run watch', 'issue view', 'issue list', 'issue status', 'repo view', 'auth status'])
// gh's options that take the next word, as they appear on its read commands.
const GH_VALUES = new Set(['-R', '--repo', '-q', '--jq', '-t', '--template', '--json', '-s', '--state', '-L', '--limit', '-A', '--author', '-a', '--assignee', '--color', '--exclude',
    '-l', '--label', '-B', '--base', '-H', '--head', '--search', '-S', '-b', '--branch', '-u', '--user', '-w', '--workflow', '-e', '--event', '-c', '--commit',
    '-j', '--job', '-i', '--interval', '--created', '--status', '--app', '--milestone', '--mention'])

/**
 * gh's words as its parser reads them: the operands, each option's name, and whether every option has
 * a known shape. A value option takes the next word whatever it is, so `-e --name-only` excludes the
 * glob `--name-only` and is no `--name-only` flag.
 */
export function ghWords(argv: readonly string[]): { readonly operands: readonly string[]; readonly flags: readonly string[]; readonly exact: boolean } {
    const operands: string[] = []
    const flags: string[] = []
    let exact = true
    for (let index = 0; index < argv.length; index++) {
        const word = argv[index]!
        if (!word.startsWith('-') || word === '-') { operands.push(word); continue }
        const [name, attached] = word.split(/=(.*)/s)
        flags.push(name!)
        if (GH_VALUES.has(name!)) {
            if (attached === undefined && argv[++index] === undefined) exact = false
        } else if (attached !== undefined || !/^--[a-z][a-z-]*$|^-[a-zA-Z]$/.test(word)) exact = false
    }
    return { operands, flags, exact }
}

/**
 * gh reading its host: one of the read commands above, or `gh auth status` without the token. `gh api` is left out: a GET
 * returns any file the repository holds, under any spelling of its name, as a blob, a commit, a compare or an archive.
 */
function gh(argv: readonly string[]): Classified {
    const { operands, flags, exact } = ghWords(argv)
    // `--web` starts a browser and `--show-token` prints the token.
    if (!exact || flags.some(flag => /^--(?:web|show-token)$/.test(flag))) return undefined
    const command = operands.slice(0, 2).join(' ')
    // `-w` names a workflow on `run list` and starts a browser everywhere else.
    if (!GH_READS.has(command) || flags.includes('-w') && command !== 'run list') return undefined
    if (command === 'auth status' && argv.some((word) => /^-[a-zA-Z]*t/.test(word) && !word.startsWith('--'))) return undefined
    return { reads: [], trees: [], listings: [] }
}

const COCKPIT_READ_VERBS = set('check', 'doctor')

// Help and version print and exit before any command runs; `<verb> --help` and, for a command
// group, `<group> <subcommand> --help` do the same.
function cockpit(argv: readonly string[]): Classified {
    if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '--version')
        || argv.length >= 2 && argv.length <= 3 && argv.at(-1) === '--help' && argv.slice(0, -1).every(word => /^[a-z][a-z-]*$/.test(word))) {
        return { reads: [], trees: [], listings: [] }
    }
    const [verb, ...rest] = argv
    if (verb === undefined || !COCKPIT_READ_VERBS.has(verb)) return undefined
    const parsed = parseOptions(rest, { flags: set('--json'), values: set('--config'), fileValues: set('--config') })
    return parsed && parsed.positionals.length === 0 ? { reads: parsed.files, trees: [], listings: [] } : undefined
}

/**
 * The paths an exact read-only invocation touches, or undefined when it is not one. `cockpit` holds
 * the cockpit arguments only when the application proved the invocation starts the installed cockpit.
 */
export function classifyReadOnlyInvocation(invocation: ParsedInvocation, environment: { readonly ripgrepConfigActive: boolean; readonly cockpit?: readonly string[] } = { ripgrepConfigActive: false }): ReadOnlyAccess | undefined {
    if (invocation.executable === null || invocation.wrapped || invocation.redirects.some(redirect => redirect.write)
        || invocation.words.some(word => word.role === 'environment-assignment-value')
        // A word whose expansion the guard cannot see names no path it can inspect; echo and printf name none.
        || invocation.dynamic && !['echo', 'printf'].includes(invocation.executable)) return undefined
    const argv = invocation.argv
    const inputs = invocation.redirects.map(redirect => redirect.target)
    const shape = (classified: Classified): ReadOnlyAccess | undefined =>
        classified && { cwd: invocation.cwd, ...classified, reads: [...classified.reads, ...inputs] }
    const access = classify(invocation, environment, shape, inputs)
    // `$?` expands to digits the guard cannot see, so a path holding it is unproven.
    return invocation.expandsStatus && access && [access.cwd, ...access.reads, ...access.trees, ...access.listings, ...access.requires ?? []].some(path => path.includes('$?'))
        ? undefined : access
}

function classify(invocation: ParsedInvocation, environment: { readonly ripgrepConfigActive: boolean; readonly cockpit?: readonly string[] },
    shape: (classified: Classified) => ReadOnlyAccess | undefined, inputs: readonly string[]): ReadOnlyAccess | undefined {
    const argv = invocation.argv
    if (environment.cockpit) return shape(cockpit(environment.cockpit))
    switch (invocation.executable) {
        // Both print their arguments and touch no file. `printf -v` assigns any variable, PATH and HOME
        // included, and evaluates an array subscript, so printf is read-only only without options.
        case 'echo': return shape({ reads: [], trees: [], listings: [] })
        case 'printf': return argv[0] !== undefined && !argv[0].startsWith('-') ? shape({ reads: [], trees: [], listings: [] }) : undefined
        case 'sed': return shape(sed(argv))
        case 'pwd': return argv.length === 0 || argv.length === 1 && ['-L', '-P'].includes(argv[0]!) ? shape({ reads: [], trees: [], listings: [] }) : undefined
        case 'ls': {
            const parsed = parseOptions(argv, LS)
            // BSD `ls -f` turns on `-a`.
            return parsed && shape({ reads: [], trees: [], listings: parsed.positionals.length ? parsed.positionals : ['.'],
                ...['-a', '-A', '-f', '--all', '--almost-all'].some(flag => parsed.present.has(flag)) ? { hiddenNames: true as const } : {} })
        }
        case 'cat': return shape(files(argv, CAT))
        case 'head': return shape(files(argv, HEAD_TAIL))
        case 'tail': return shape(files(argv, TAIL))
        case 'jq': return shape(jq(argv))
        case 'wc': return shape(files(argv, WC))
        case 'cmp': return shape(cmp(argv))
        case 'stat': {
            const parsed = parseOptions(argv, STAT)
            return parsed && parsed.positionals.length ? shape({ reads: [], trees: [], listings: parsed.positionals }) : undefined
        }
        case 'diff': return shape(diff(argv))
        case 'shasum': {
            // Check mode reads filenames from a manifest, so only direct file hashing is classified.
            // shasum is Perl, whose option parser also takes `+` as a prefix: `shasum +c` checks.
            const end = argv.indexOf('--')
            if ((end < 0 ? argv : argv.slice(0, end)).some(arg => arg.startsWith('+'))) return undefined
            const parsed = parseOptions(argv, { flags: set('-b', '--binary', '-t', '--text'), values: set('-a', '--algorithm'), countValues: set('-a', '--algorithm') })
            return parsed && shape({ reads: parsed.positionals, trees: [], listings: [] })
        }
        case 'grep': return shape(search(argv, GREP, false))
        case 'rg': return environment.ripgrepConfigActive ? undefined : shape(search(argv, RG, true, invocation.piped === true))
        case 'fd': {
            const parsed = parseOptions(argv, FD)
            return parsed && shape({ reads: [], trees: [], listings: parsed.positionals.length > 1 ? parsed.positionals.slice(1) : ['.'] })
        }
        case 'find': return shape(find(argv, invocation.cwd, environment))
        case 'gh': return shape(gh(argv))
        case 'git': {
            const access = git(argv, invocation.cwd)
            return access && inputs.length === 0 ? access : undefined
        }
        default: return undefined
    }
}
