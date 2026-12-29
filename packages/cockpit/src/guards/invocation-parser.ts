import { posix } from 'node:path'
import { isProxy, isUint8Array } from 'node:util/types'
import { hasErrorCode, RefusalError, snapshotJson, type JsonSnapshot, type JsonSnapshotObject } from '../environment/contract.js'
import { exactKeys } from '../exact-keys.js'
import { patchHeader } from './patch-header.js'

export const GUARD_INPUT_LIMITS = Object.freeze({ inputBytes: 65_536, invocations: 256, words: 4_096, wordBytes: 4_096, paths: 256, pathBytes: 4_096 })

export type InvocationRole = 'executable' | 'argument' | 'environment-assignment-value' | 'wrapper-option-value'
    | 'redirect-target' | 'heredoc-body' | 'comment' | 'definition' | 'directory'
export interface InvocationWord {
    readonly role: InvocationRole
    /** The word after quote removal; for a dynamic word, its expansions as the command spells them. */
    readonly value: string
    /** The word holds a variable, command substitution, glob, tilde or zsh `=command` the guard cannot expand. */
    readonly dynamic?: true
    /** The variable an environment assignment sets, on `environment-assignment-value` words. */
    readonly name?: string
}
export interface GuardParseOptions {
    /** HOME of the process that runs the command: a leading `~` or `~/`, `$HOME` and `${HOME}` expand to it. */
    readonly home?: string
    /** CDPATH of that process; when empty, `cd name` resolves from the working directory. */
    readonly cdpath?: string
    /** The agent's own checkouts: a `cd` that enters one is read, whatever its name starts with. */
    readonly checkouts?: readonly string[]
    /** Whether a `cd` to the directory succeeds as things stand; without it, what follows a `cd` may also run where the shell was. */
    readonly enters?: (directory: string) => boolean
}
export interface ParsedInvocation {
    readonly executable: string | null
    readonly argv: readonly string[]
    readonly cwd: string
    readonly wrapped: boolean
    readonly words: readonly InvocationWord[]
    /** `truncate` marks `>` and `>|`, which empty an existing file before anything is written. */
    readonly redirects: readonly { readonly target: string; readonly write: boolean; readonly truncate: boolean }[]
    /**
     * An argument, assignment or wrapper option holds `$?`, the previous command's exit status. It expands to digits the guard
     * cannot see, so a word holding it is never proven to name a path.
     */
    readonly expandsStatus?: true
    /** A word of this invocation holds an expansion the guard cannot see. */
    readonly dynamic?: true
    /** It reads its standard input from the pipeline stage before it. */
    readonly piped?: true
    /** It runs as a background job, which outlives the call: its list ends in `&`, or `nohup` or `setsid` detaches it. */
    readonly background?: true
    /** All it prints becomes the value of this variable: it is the whole of `NAME=$(…)`, alone or after `export`. */
    readonly capturedAs?: string
    /** A wrapper starts it with an empty environment: `env -i`, `env -`, `exec -c` or `arch -c`. */
    readonly clearsEnvironment?: true
    /** On a launcher such as `pnpm exec`, how many of `argv`'s words are its own: the rest are the command that follows as its own invocation. */
    readonly ownWords?: number
}
/** The new text a file tool call carries, as the payload spells it, kept so the guard can judge the text an instruction file would hold. */
export type GuardFileContent =
    | Readonly<{ kind: 'replace'; path: string; old: string; new: string; all: boolean }>
    | Readonly<{ kind: 'write'; path: string; content: string }>
    | Readonly<{ kind: 'patch'; text: string }>
export type GuardParseResult = {
    readonly status: 'parsed'
    readonly tool: 'Bash' | 'Monitor' | 'Edit' | 'Write' | 'NotebookEdit' | 'apply_patch' | `mcp__${string}`
    readonly cwd: string
    readonly invocations: readonly ParsedInvocation[]
    readonly paths: readonly string[]
    /** Targets deleted, moved away from or emptied, as opposed to edited in place. */
    readonly removed: readonly string[]
    readonly content?: GuardFileContent
    /** Part of the command runs as a background job (`&`, `nohup`, `setsid`, the Bash tool's `run_in_background` or the Monitor tool), which outlives the call the guard judged. */
    readonly background?: true
    /** The command runs a `for`, `while` or `until` loop. */
    readonly loop?: true
    /**
     * The shell text holds a construct the parser does not read, such as `$((…))`, `if` or `eval`, so no invocation
     * was captured from it: the evaluator judges the text by the names it spells.
     */
    readonly unreadable?: Readonly<{ text: string; reason: string; outlives?: true }>
    /** Key files, by absolute path, the call names only as the identity ssh, scp or sftp signs in with. */
    readonly sshKeys?: readonly string[]
    /** The shell text of a call that changes directory by a name without `./`, judged as text after that cd. */
    readonly cdByName?: string
} | { readonly status: 'unavailable'; readonly reason: string }

const parsedInputs = new WeakSet<object>()
// The commands that may run inside a call's unread shell, each parsed as a call of its own, and the words it may read.
// `judged` is the unread text without the bodies of heredocs that are only data, when it leaves any out.
// `readNames` holds each path-like word a command that only prints was given, once per use.
type UnreadInner = Readonly<{ commands: readonly GuardParseResult[]; reads: readonly GuardParseResult[]; judged?: string; readNames?: readonly string[] }>
const innerOfInputs = new WeakMap<object, UnreadInner>()
/** What shell text the parser does not read may run and read, for the evaluator to judge as calls of their own. */
export function unreadInner(input: object): UnreadInner {
    return innerOfInputs.get(input) ?? { commands: [], reads: [] }
}
export function isParsedGuardInput(value: unknown): value is Extract<GuardParseResult, { status: 'parsed' }> {
    return typeof value === 'object' && value !== null && parsedInputs.has(value)
}

const shown = (word: string) => shownGuardWord(word)
function refuse(reason: string): never { throw new RefusalError(reason) }
// A construct that is itself the danger, not one the parser merely cannot read: privilege escalation, downloaded
// code run as code, and a dump of the environment; or input past the parser's bounds. It refuses the whole call.
class ForbiddenConstruct extends RefusalError {}
function forbid(reason: string): never { throw new ForbiddenConstruct(reason) }
// Shell text a session, job or terminal runs, often after the call ends and outside the agent tool's own permissions.
class OutlivingShell extends RefusalError {}
/** A word as a refusal quotes it: JSON-escaped, with the controls a harness rejects in a reason escaped too, and bounded. */
export function shownGuardWord(word: string): string {
    const characters = [...word]
    const quoted = JSON.stringify(characters.length > 80 ? `${characters.slice(0, 80).join('')}…` : word)
    return quoted.replace(/[\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
}
function record(value: JsonSnapshot | undefined): value is JsonSnapshotObject {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
}
function text(value: JsonSnapshot | undefined): value is string {
    return typeof value === 'string' && !/[\uD800-\uDFFF]/u.test(value) && !value.includes('\0')
}
function mcpTool(value: JsonSnapshot | undefined): value is `mcp__${string}` {
    return typeof value === 'string' && value.length <= 263 && /^mcp__[a-zA-Z0-9][a-zA-Z0-9_-]*__[a-zA-Z0-9_.-]+$/.test(value)
}
function path(value: string): string {
    if (!value || /[\x00-\x1f\x7f]/.test(value) || Buffer.byteLength(value) > GUARD_INPUT_LIMITS.pathBytes) refuse('Invalid or oversized guard path.')
    return value
}

interface Token {
    kind: 'word' | 'op' | 'comment' | 'body' | 'descriptor'
    value: string
    quoted?: boolean
    dynamic?: boolean
    status?: boolean
    /** Command text of each `$(…)` or backquote substitution in the word, run where the command runs. */
    substitutions?: string[]
    /** One of several words a brace expansion produced. */
    braced?: boolean
    /** An expansion that can itself run code: arithmetic on a subscript, a prompt or zsh flag expansion, a zsh glob from a value. */
    evaluates?: boolean
    /** Each plain `$NAME` or `${NAME}` the shell expands in the word, by its place in `value`: quoting is gone from the value. */
    references?: readonly { readonly at: number; readonly end: number; readonly name: string; readonly quoted: boolean; readonly change?: PlainChange }[]
    /** A word's offsets in the text lexed, quotes included; or a heredoc body's, before its terminator line, and whether its delimiter was quoted. */
    span?: readonly [number, number]
    literal?: boolean
}
/** The file a process substitution `<(…)` hands its command: a pipe the shell opens, never a file in the tree. */
export const PROCESS_SUBSTITUTION = '/dev/fd/63'
/** The word xargs appends to the command it runs: whatever it reads from standard input, which the guard cannot see. */
export const XARGS_INPUT = '$(xargs input)'

// Substitutions, `bash -c` strings and loop bodies nest; past this depth the guard stops reading.
const NESTING_LIMIT = 8
// The most words one numeric brace range may produce.
const BRACE_RANGE_LIMIT = 256
const FETCHERS = new Set(['curl', 'wget', 'fetch', 'http', 'aria2c'])
// awk runs what it reads through system(), and each of the others runs a script read from standard input.
const INTERPRETERS = /^(?:sh|bash|zsh|dash|ksh|fish|csh|tcsh|source|python[\d.]*|node|nodejs|bun|deno|perl|ruby|php|osascript|[gmn]?awk|tclsh[\d.]*|lua[\d.]*|rscript)$/
// Matched against a folded name, so `SH`, `ſh` and `Rscript` all count.
export const namesInterpreter = (word: string) => INTERPRETERS.test(foldGuardSpelling(posix.basename(word)))
const FETCHED_CODE = 'Refusing to run downloaded text as code: a download feeds a shell or interpreter, so what runs is whatever the server sends. '
    + 'Download the file into the cockpit, read it, then run it by path.'
// A URL, or a package spelled as a Git source, runs code no registry name or path the guard can read stands for.
const REMOTE_SOURCE = /:\/\/|^(?:git\+|github:|gitlab:|bitbucket:|gist:)/i
const fetchedSource = (word: string): never => forbid(`${shown(word)} runs code fetched from a URL or a Git host, which the guard cannot read. Download it into the cockpit, read it, then run it by path.`)

/** Whether a command list starts a fetcher anywhere a command starts, judged from its words alone. */
function startsFetcher(tokens: readonly Token[]): boolean {
    let start = true
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i]!
        if (token.kind === 'op') { start = separators.has(token.value); continue }
        if (token.kind !== 'word' || !start) continue
        if (ASSIGNMENT.test(token.value)) continue
        const name = posix.basename(token.value)
        if (FETCHERS.has(name) || name === 'gh' && tokens[i + 1]?.value === 'api') return true
        start = false
    }
    return false
}

const ANSI_ESCAPES: Readonly<Record<string, string>> = { a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?' }

/** The text of a `$'…'` word part from `start`, just after its opening quote, as bash decodes it, and where it ends. */
function ansiQuoted(command: string, start: number): { text: string; end: number } {
    let text = ''
    for (let index = start; index < command.length;) {
        const c = command[index]!
        if (c === "'") return { text, end: index + 1 }
        if (c !== '\\') { text += c; index++; continue }
        const next = command[index + 1]
        if (next === undefined) break
        const numeric = /^(?:x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8})|([0-7]{1,3}))/.exec(command.slice(index + 1))
        if (numeric) {
            const code = numeric[4] !== undefined ? parseInt(numeric[4], 8) : parseInt(numeric[1] ?? numeric[2] ?? numeric[3]!, 16)
            if (code === 0 || code > 0x10ffff || code >= 0xd800 && code <= 0xdfff) refuse(`Unsupported escape in ${shown(command.slice(start - 2, index + 1 + numeric[0].length))}. Write the text out.`)
            text += String.fromCodePoint(code)
            index += 1 + numeric[0].length
        } else if (Object.hasOwn(ANSI_ESCAPES, next)) {
            text += ANSI_ESCAPES[next]
            index += 2
        } else if (next === 'c') refuse(`Unsupported control escape in ${shown(command.slice(start - 2, index + 3))}. Write the text out.`)
        else {
            // bash keeps an unknown escape as written.
            text += `\\${next}`
            index += 2
        }
    }
    refuse('Unterminated shell quote.')
}

/** The user name a tilde at the start of `rest` names, empty for the running user, or undefined when it names none. */
const tildeUser = (rest: string) => /^[A-Za-z0-9._-]*(?=[/ \t\n;&|<>()]|$)/.exec(rest)?.[0]
const tildeHome = (home: string, user: string) => user ? posix.join(posix.dirname(home), user) : home

function evaluatingReference(command: string, at: number): boolean {
    const pattern = /[~=[]|[A-Za-z_][A-Za-z0-9_]*\[/y
    pattern.lastIndex = at
    return pattern.test(command)
}

/** The text `$(cat <<'EOF' … EOF)` prints: a quoted delimiter keeps the body literal, and the shell drops trailing newlines. */
function literalHeredoc(tokens: readonly Token[]): string | undefined {
    const [cat, operator, delimiter, body, ...rest] = tokens
    if (cat?.kind !== 'word' || cat.value !== 'cat' || cat.dynamic || operator?.kind !== 'op' || !operator.value.startsWith('<<')
        || delimiter?.kind !== 'word' || !delimiter.quoted || body?.kind !== 'body' || rest.some((token) => token.kind !== 'op' || token.value !== '\n')) return undefined
    return body.value.replace(/\n+$/, '')
}

function lex(command: string, options: GuardParseOptions, start = 0, depth = 0): { tokens: Token[]; end: number } {
    if (depth > NESTING_LIMIT) forbid(`Commands nested more than ${NESTING_LIMIT} levels deep are unsupported.`)
    // A substitution is a slice of the command already checked.
    if (!depth && /[\x00-\x08\x0b-\x1f\x7f]/.test(command)) refuse('Unsupported shell control character.')
    const nested = depth > 0
    const home = options.home
    // Unquoted, a parameter's value is split on whitespace and globbed in bash, so only a plain HOME expands there exactly.
    const plainHome = home !== undefined && !/[\s*?[\]{}]/.test(home)
    const tokens: Token[] = []
    const documents: { delimiter: string; quoted: boolean; tabs: boolean }[] = []
    let awaitingDocument: boolean | undefined
    let words = 0
    let parens = 0
    let index = start
    while (index < command.length) {
        const char = command[index]
        if (char === ' ' || char === '\t') { index++; continue }
        if (char === '\n') {
            index++
            for (const document of documents) {
                let body = ''
                let closed = false
                const from = index
                let to = index
                while (index <= command.length) {
                    const end = command.indexOf('\n', index)
                    const line = command.slice(index, end < 0 ? command.length : end)
                    const content = document.tabs ? line.replace(/^\t+/, '') : line
                    to = index
                    index = end < 0 ? command.length + 1 : end + 1
                    if (content === document.delimiter) { closed = true; break }
                    body += content + (end < 0 ? '' : '\n')
                }
                if (!closed) refuse('Unterminated heredoc.')
                if (!document.quoted && /[$`\\]/.test(body)) {
                    refuse("Dynamic heredoc expansion is unsupported: an unquoted delimiter expands $, ` and \\ in the body. Quote the delimiter (<<'EOF') so the body is literal; "
                        + "for a commit message, pass it on standard input with git commit -F - <<'EOF'.")
                }
                tokens.push({ kind: 'body', value: body, span: [from, to], literal: document.quoted })
            }
            documents.length = 0
            tokens.push({ kind: 'op', value: '\n' })
            continue
        }
        if (char === '#') {
            const end = command.indexOf('\n', index)
            tokens.push({ kind: 'comment', value: command.slice(index + 1, end < 0 ? command.length : end) })
            index = end < 0 ? command.length : end
            continue
        }
        const descriptor = /^\d+(?=[<>])/.exec(command.slice(index))?.[0]
        if (descriptor) {
            tokens.push({ kind: 'descriptor', value: descriptor })
            index += descriptor.length
            continue
        }
        if (/^[<>]\(/.test(command.slice(index, index + 2))) {
            const inner = lex(command, options, index + 2, depth + 1)
            if (startsFetcher(inner.tokens)) forbid(FETCHED_CODE)
            // `<(…)` is a word naming a pipe the command reads; its commands are judged where it runs. Joined to other text
            // it names a path the guard does not spell, and `>(…)` runs a command on what the program writes.
            if (command[index] === '>' || awaitingDocument !== undefined || index > start && !/[ \t\n;&|<>(]/.test(command[index - 1]!)
                || inner.end < command.length && !/[ \t\n;&|<>)]/.test(command[inner.end]!)) {
                refuse('Process substitution is read only as a whole word `<(…)`, which a command reads as a file. Write the output to a file inside the cockpit first, or pipe it.')
            }
            if (++words > GUARD_INPUT_LIMITS.words) forbid('Guard word limit exceeded.')
            tokens.push({ kind: 'word', value: PROCESS_SUBSTITUTION, quoted: false, dynamic: false, status: false, substitutions: [command.slice(index + 2, inner.end - 1)] })
            index = inner.end
            continue
        }
        // A brace is a group delimiter only as a word of its own; inside a word it is literal text
        // unless it forms a brace expansion, which the word loop expands.
        const operator = /^(?:&&|\|\||<<-|<<|>>|>&|<&|<>|>\||[;&|<>()]|[{}](?=[ \t\n;&|<>()]|$))/.exec(command.slice(index))?.[0]
        if (operator) {
            if (awaitingDocument !== undefined) refuse('Missing heredoc delimiter.')
            // A here-string's word is the command's input text, as a heredoc body is.
            if (command.startsWith('<<<', index)) {
                index += 3
                tokens.push({ kind: 'op', value: '<<<' })
                continue
            }
            index += operator.length
            if (nested && operator === ')' && !parens--) {
                if (documents.length) refuse('Unterminated heredoc.')
                return { tokens, end: index }
            }
            if (operator === '(') parens++
            tokens.push({ kind: 'op', value: operator })
            if (operator === '<<' || operator === '<<-') awaitingDocument = operator === '<<-'
            continue
        }
        // zsh, the default macOS shell, expands an unquoted word starting with `=` to a command's path.
        const equals = command[index] === '='
        const wordStart = index
        let value = ''
        let quote = ''
        let quoted = false
        let dynamic = false
        let status = false
        let evaluates = false
        const substitutions: string[] = []
        const references: { at: number; end: number; name: string; quoted: boolean; change?: PlainChange }[] = []
        // Open braces by position in `value`, with the unquoted commas directly inside each and whether any of it was quoted.
        const braces: { at: number; commas: number[]; quoted: boolean }[] = []
        let expansion: { at: number; end: number; items: string[] } | undefined
        while (index < command.length) {
            const c = command[index]
            if (!quote && /[ \t\n;&|<>()]/.test(c)) break
            if (c === "'" && quote !== '"' || c === '"' && quote !== "'") {
                quoted = true
                quote = quote ? '' : c
                for (const brace of braces) brace.quoted = true
                index++
                continue
            }
            if (c === '\\' && quote !== "'") {
                const next = command[++index]
                if (next === undefined) refuse('Incomplete shell escape.')
                if (next === '\n') { index++; continue }
                if (quote === '"' && !['$', '`', '"', '\\'].includes(next)) value += '\\'
                for (const brace of braces) brace.quoted = true
                value += next
                index++
                continue
            }
            // `$?` is the previous command's exit status: digits, never a word, glob or command.
            if (quote !== "'" && c === '$' && command[index + 1] === '?') {
                status = true
                value += '$?'
                index += 2
                continue
            }
            // bash drops a backslash-newline before it reads `$(`, so `$\` and a newline still opens a substitution.
            if (quote !== "'" && c === '$' && command.startsWith('\\\n', index + 1)) refuse('A line continuation inside an expansion is unsupported. Write the expansion on one line.')
            if (quote !== "'" && c === '$' && command[index + 1] === '(') {
                if (command[index + 2] === '(') {
                    const close = command.indexOf('))', index + 3)
                    const body = close < 0 ? '' : command.slice(index + 3, close)
                    // Bash evaluates a name's value as arithmetic too, which can run a command in a subscript, so only numbers
                    // and operators are read.
                    if (close < 0 || !/^[\d\s+\-*/%<>=!&|^~?:,()]*$/.test(body)) {
                        refuse('Arithmetic expansion $((…)) is read only over numbers and operators: bash evaluates a name\'s value as code. Compute the number and write it out.')
                    }
                    dynamic = true
                    value += `$((${body}))`
                    index = close + 2
                    continue
                }
                const inner = lex(command, options, index + 2, depth + 1)
                const text = command.slice(index + 2, inner.end - 1)
                // A heredoc opened before the substitution would take its body from inside it.
                if (documents.length && text.includes('\n')) refuse('A heredoc whose body starts inside a command substitution is unsupported.')
                substitutions.push(text)
                // Unquoted, the output is split into words and globbed, so only a double-quoted one is exactly the text.
                const literal = quote === '"' ? literalHeredoc(inner.tokens) : undefined
                if (literal !== undefined) value += literal
                else {
                    dynamic = true
                    value += `$(${text})`
                }
                index = inner.end
                continue
            }
            if (quote !== "'" && c === '`') {
                let inner = ''
                let end = index + 1
                while (end < command.length && command[end] !== '`') {
                    const escaped = command[end] === '\\' && ['$', '`', '\\', ...quote === '"' ? ['"'] : []].includes(command[end + 1] ?? '')
                    inner += command[escaped ? end + 1 : end]
                    end += escaped ? 2 : 1
                }
                if (end >= command.length) refuse('Unterminated command substitution.')
                substitutions.push(inner)
                dynamic = true
                value += command.slice(index, end + 1)
                index = end + 1
                continue
            }
            if (quote !== "'" && c === '$' && command[index + 1] === '{') {
                const close = command.indexOf('}', index)
                const name = close < 0 ? '' : command.slice(index + 2, close)
                // `${x% *}`, `${x/ /_}` and `${x+set}` trim, replace or test with text that nothing here expands, spaces included.
                const plainText = /^([A-Za-z_][A-Za-z0-9_]*)(##?|%%?|\/\/?|:?\+)([^{$`'"\\\n()[\]<>]*)$/.exec(name)
                // A default or replacement can hold a command substitution; only a plain parameter reference is read.
                if (!name || !plainText && /[{$`'"\\\s]/.test(name)) refuse(`Unsupported parameter expansion in ${shown(command.slice(index, close < 0 ? undefined : close + 1))}. Write the value out.`)
                // Anything but a plain reference can evaluate: `${x:y}`, `${a[i]}` and `${!y}` do arithmetic, `${x@P}` and zsh `${(e)x}` substitute commands.
                // A literal index or `@`, as in `${PIPESTATUS[0]}`, is no arithmetic that can run anything.
                if (!/^(?:[A-Za-z_][A-Za-z0-9_]*(?:\[(?:\d+|[@*])\])?|\d+|[@*#?$!-]|[A-Za-z_][A-Za-z0-9_]*:?[-=][^[\]]*)$/.test(name) && !plainText) evaluates = true
                if (name === 'HOME' && home !== undefined && (quote || plainHome)) value += home
                else {
                    dynamic = true
                    if (plainText || /^[A-Za-z_]\w*$/.test(name)) references.push({ at: value.length, end: value.length + name.length + 3, name: plainText?.[1] ?? name, quoted: quote === '"',
                        ...plainText ? { change: { operator: plainText[2]!, text: plainText[3]! } } : {} })
                    value += `\${${name}}`
                }
                index = close + 1
                continue
            }
            // zsh applies `$HOME:h` modifiers and `$HOME[1]` subscripts, so only a bare reference expands.
            if (quote !== "'" && c === '$' && /^HOME(?![A-Za-z0-9_:[])/.test(command.slice(index + 1, index + 7)) && home !== undefined && (quote || plainHome)) {
                value += home
                index += 5
                continue
            }
            // `~` or `~/` where a word starts names HOME, and `~name` the home directory named `name` beside it:
            // a user's own name reaches their credential stores as `~` does.
            const user = !quote && c === '~' && index === wordStart && home !== undefined ? tildeUser(command.slice(index + 1)) : undefined
            if (user !== undefined) {
                value += tildeHome(home!, user)
                index += 1 + user.length
                continue
            }
            // `$'…'` is quoted text whose backslash escapes bash and zsh decode, so `$'\x2e'env` names `.env`.
            if (!quote && c === '$' && command[index + 1] === "'") {
                const decoded = ansiQuoted(command, index + 2)
                quoted = true
                for (const brace of braces) brace.quoted = true
                value += decoded.text
                index = decoded.end
                continue
            }
            // Bash and zsh expand `{a,b}` and `{1..3}` only; `@{u}` and `HEAD@{1}` stay literal.
            if (!quote && c === '{') braces.push({ at: value.length, commas: [], quoted: false })
            if (!quote && c === ',' && braces.length) braces.at(-1)!.commas.push(value.length)
            if (!quote && c === '}' && braces.length) {
                const open = braces.pop()!
                const content = value.slice(open.at + 1)
                if (open.commas.length || content.includes('..')) {
                    const unsupported = () => refuse(`Unsupported brace expansion in ${shown(value + c)}: the guard expands one comma list or bounded numeric range per word, unnested. Write each word out.`)
                    const range = open.quoted || open.commas.length ? null : /^(-?(?:0|[1-9]\d*))\.\.(-?(?:0|[1-9]\d*))$/.exec(content)
                    if (braces.length || expansion || /[{}]/.test(content) || !open.commas.length && !range) unsupported()
                    let items: string[]
                    if (range) {
                        const [from, to] = [Number(range[1]), Number(range[2])]
                        if (Math.abs(to - from) >= BRACE_RANGE_LIMIT) unsupported()
                        items = Array.from({ length: Math.abs(to - from) + 1 }, (_, i) => String(from + (to >= from ? i : -i)))
                    } else {
                        const cuts = [open.at, ...open.commas, value.length]
                        items = cuts.slice(1).map((cut, i) => value.slice(cuts[i]! + 1, cut))
                    }
                    // A tilde or zsh `=` at the start of an item expands after the braces do.
                    if (!open.at && items.some((item) => /^[~=]/.test(item))) unsupported()
                    expansion = { at: open.at, end: value.length, items }
                }
            }
            // zsh reads `$~x` and `$=x` as glob and split flags, `$[…]` is arithmetic, and `$x[…]` a subscript evaluated as arithmetic.
            if (quote !== "'" && c === '$' && evaluatingReference(command, index + 1)) evaluates = true
            const referenced = quote !== "'" && c === '$' ? /^[A-Za-z_]\w*/.exec(command.slice(index + 1, index + 257))?.[0] : undefined
            if (referenced !== undefined) references.push({ at: value.length, end: value.length + referenced.length + 1, name: referenced, quoted: quote === '"' })
            // A tilde expands only where a word starts, or after `=` or `:` in an assignment; `HEAD~1` stays literal.
            if (quote !== "'" && (c === '$' || !quote && (/[*?]/.test(c) || c === '[' && /^[^\s;&|<>()]*\]/.test(command.slice(index + 1)) || c === '~' && (value === '' && !quoted || /[=:]$/.test(value))))) dynamic = true
            value += c
            index++
        }
        if (quote) refuse('Unterminated shell quote.')
        if (equals && value.length > 1) dynamic = true
        const values = expansion
            ? expansion.items.map((item) => value.slice(0, expansion!.at) + item + value.slice(expansion!.end + 1))
            : [value]
        // Bash drops a word an expansion leaves empty, and a quoted one it keeps.
        if (expansion && values.some((item) => !item)) refuse(`Unsupported brace expansion in ${shown(value)}: it leaves an empty word. Write each word out.`)
        for (const [i, item] of values.entries()) {
            if (++words > GUARD_INPUT_LIMITS.words || Buffer.byteLength(item) > GUARD_INPUT_LIMITS.wordBytes) forbid('Guard word limit exceeded.')
            tokens.push({ kind: 'word', value: item, quoted, dynamic, status, span: [wordStart, index], ...evaluates ? { evaluates } : {},
                ...substitutions.length && !i ? { substitutions } : {}, ...expansion ? { braced: true } : {}, ...references.length ? { references } : {} })
        }
        if (awaitingDocument !== undefined) {
            if (dynamic || status || !value || expansion || substitutions.length) refuse('Unsupported heredoc delimiter.')
            // Any quoting in the delimiter, a backslash included, keeps the body literal.
            documents.push({ delimiter: value, quoted: quoted || command.slice(wordStart, index).includes('\\'), tabs: awaitingDocument })
            awaitingDocument = undefined
        }
    }
    if (nested) refuse('Unterminated command substitution.')
    if (documents.length || awaitingDocument !== undefined) refuse('Unterminated heredoc.')
    return { tokens, end: index }
}

// The one normalisation applied to both sides of every spelling comparison: NFC plus full case
// folding. A case-insensitive volume resolves `.ENV` or `.ſecrets` to the protected entry, and
// neither byte equality nor toLowerCase() equates those spellings.
export function foldGuardSpelling(path: string): string {
    return path.normalize('NFC').toUpperCase().toLowerCase().normalize('NFC')
}

/**
 * A program's name folded, its directory as written. A case-insensitive volume runs `GIT` or `/usr/bin/Git` as git,
 * so every rule keyed on a program's name sees the folded one; on a case-sensitive volume such a file is some other
 * program, which no rule names, so judging it as git refuses no less.
 */
// Homebrew installs GNU coreutils, findutils, sed, grep, tar, time, patch and make with a `g` prefix (`grm`, `gcp`,
// `gtar`), and each runs as the command it names: `grm -rf .cockpit/guards` deleted the guard as an unknown program.
// gawk is judged under its own name already.
const GNU_PREFIXED = new Set(['base64', 'basename', 'cat', 'chgrp', 'chmod', 'chown', 'cp', 'csplit', 'cut', 'date', 'dd', 'df', 'dirname', 'du',
    'echo', 'env', 'expand', 'false', 'head', 'install', 'link', 'ln', 'ls', 'md5sum', 'mkdir', 'mkfifo', 'mktemp', 'mv', 'nice', 'nl', 'nohup', 'od',
    'printenv', 'printf', 'readlink', 'realpath', 'rm', 'rmdir', 'sha1sum', 'sha256sum', 'sha512sum', 'shred', 'sleep', 'sort', 'split', 'stat',
    'stdbuf', 'tac', 'tail', 'tee', 'test', 'timeout', 'touch', 'tr', 'true', 'truncate', 'uniq', 'unlink', 'wc', 'find', 'xargs', 'sed', 'grep',
    'egrep', 'fgrep', 'tar', 'time', 'patch', 'make'])

/** A program as the guard judges it: its folded name, and a g-prefixed GNU tool under the name of the command it is. */
export function foldGuardProgram(word: string): string {
    const at = word.lastIndexOf('/') + 1
    const name = foldGuardSpelling(word.slice(at))
    return word.slice(0, at) + (name.startsWith('g') && GNU_PREFIXED.has(name.slice(1)) ? name.slice(1) : name)
}

const separators = new Set([';', '\n', '&&', '||', '|', '&'])
const redirects = new Set(['<', '>', '>>', '<<', '<<-', '>&', '<&', '<>', '>|'])
// `-` is zsh's precommand modifier that runs the command as a login shell would name it.
// xargs runs its command with words read from standard input appended, which the command is judged with as a word it cannot see.
// macOS's arch runs its command under another architecture, and xcrun runs a developer tool by name: each runs the rest of its
// command line, which went unjudged while they were read as programs of their own.
const wrappers = new Set(['timeout', 'nice', 'nohup', 'setsid', 'env', 'command', 'exec', 'time', 'caffeinate', 'stdbuf', 'ionice', 'noglob', 'nocorrect', '-', 'xargs',
    'arch', 'xcrun'])
// arch names the architecture as an option of its own (`-arm64`), besides `-arch <name>`.
const ARCH_NAMES = ['-32', '-64', '-arm64', '-arm64e', '-x86_64', '-x86_64h', '-i386']
// Each runs a command or code from its arguments that the guard does not follow: an evaluating builtin, a shell it does
// not read, or a program that runs the rest of its command line in a form the guard does not read as a wrapper.
const dynamicExecutables = new Set(['eval', 'dash', 'ksh', 'fish', 'csh', 'tcsh', 'mksh', 'yash', 'busybox', 'pwsh', 'builtin',
    'trap', 'let', 'chrt', 'taskset', 'unbuffer', 'watch', 'script', 'flock', 'parallel', 'entr',
    // Each runs the command after its own options in a namespace, sandbox, tracer or altered environment.
    'unshare', 'nsenter', 'setpriv', 'bwrap', 'firejail', 'chroot', 'runcon', 'cgexec', 'numactl', 'prlimit', 'cpulimit', 'strace', 'ltrace',
    'valgrind', 'eatmydata', 'faketime', 'torsocks', 'proxychains', 'proxychains4', 'xvfb-run', 'dbus-launch', 'expect', 'dtach', 'abduco'])
// tmux commands that list, attach, capture or end sessions, which run no shell text.
const TMUX_PLAIN = new Set(['ls', 'list-sessions', 'attach', 'attach-session', 'a', 'has-session', 'has', 'kill-session', 'kill-server', 'list-windows',
    'lsw', 'list-panes', 'lsp', 'list-clients', 'lsc', 'capture-pane', 'capturep', 'detach-client', 'detach'])
// Terminal emulators, each of which runs a command given after `-e`, `--`, `--command` or as an operand.
// kitten drives a running kitty (`kitten @ launch`, `kitten @ send-text`).
const TERMINALS = new Set(['xterm', 'uxterm', 'lxterm', 'rxvt', 'urxvt', 'alacritty', 'kitty', 'kitten', 'wezterm', 'konsole', 'gnome-terminal', 'foot', 'st',
    'ghostty', 'terminator', 'tilix', 'xfce4-terminal', 'x-terminal-emulator', 'lxterminal', 'mate-terminal'])
/**
 * Whether a program runs shell text from its arguments or standard input, often in a session or job that outlives the
 * call: tmux (any command but a listing or attaching one, a command list joined by `;`, a format's `#(…)`, which tmux
 * runs through /bin/sh, or `detach -E`, which replaces the client with a shell command), screen (any form but `-ls`,
 * `-r` or `-x`), `at` (but `-l` and `-r`, which list and remove jobs) and `batch`, a crontab it installs (from a file,
 * `-e`, or standard input whenever it neither lists nor removes, as some crontabs read it bare), `systemd-run`, a
 * terminal given anything but its help or version, `open --args`, which hands an application its command line, and
 * AppleScript's `do shell script`.
 */
function launchesShellText(name: string, args: readonly string[]): boolean {
    if (name === 'tmux') {
        let at = 0
        while (args[at] === '-L' || args[at] === '-S') at += 2
        return !TMUX_PLAIN.has(args[at] ?? '') || args.some(arg => arg.endsWith(';') || arg.includes('#('))
            || ['detach', 'detach-client'].includes(args[at]!) && args.some(arg => /^-[a-zA-Z]*E/.test(arg))
    }
    if (name === 'screen') return !['-ls', '-list', '-r', '-x', '-wipe'].includes(args[0] ?? '') || args.length > 2 || args.slice(1).some(arg => arg.startsWith('-'))
    if (name === 'at') return !['-l', '-r', '-d'].includes(args[0] ?? '')
    if (name === 'batch' || name === 'systemd-run') return true
    // `-u` names a user; any other operand, or `-`, is the table it installs, and without `-l` or `-r` it reads one.
    if (name === 'crontab') return !args.some(arg => arg === '-l' || arg === '-r')
        || args.some((arg, at) => arg === '-' || arg === '-e' || !arg.startsWith('-') && args[at - 1] !== '-u')
    if (name === 'open') return args.includes('--args')
    if (TERMINALS.has(name)) return args.some(arg => !['-h', '-help', '--help', '-v', '-V', '-version', '--version'].includes(arg))
    if (name === 'osascript') return args.some(arg => /do\s+shell\s+script/i.test(arg))
    // launchd runs a submitted job after the call returns, and again whenever it exits.
    if (name === 'launchctl') return args[0] === 'submit'
    return false
}
// The options of ssh, scp and sftp that take the next word.
const SSH_VALUES: Readonly<Record<string, ReadonlySet<string>>> = {
    ssh: new Set(['-B', '-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J', '-L', '-l', '-m', '-O', '-o', '-P', '-p', '-Q', '-R', '-S', '-W', '-w']),
    scp: new Set(['-c', '-D', '-F', '-i', '-J', '-l', '-o', '-P', '-S', '-X']),
    sftp: new Set(['-B', '-b', '-c', '-D', '-F', '-i', '-J', '-l', '-o', '-P', '-R', '-S', '-X']),
}
// An option ssh reads as a command it runs on this machine through the user's shell: the rest of the value after the
// keyword and any spaces or `=`, as ssh's own configuration reader takes it.
const SSH_LOCAL_COMMAND = /^(proxycommand|localcommand)[\s=]+([\s\S]*)$/i
// Options that run a command the guard cannot read from the call, or that let a configuration file's LocalCommand run.
const SSH_UNREAD_OPTION = /^(?:proxycommand|localcommand|permitlocalcommand|knownhostscommand|remotecommand|match)/i
/**
 * The shell text ssh, scp or sftp runs on this machine from `-o ProxyCommand=…` and `-o LocalCommand=…`, which the guard
 * judges as it judges `sh -c` text, or undefined where it runs a command the guard does not read: ssh given a command
 * after its destination (a shell on the far side runs it, localhost included), a configuration file (`-F`), another
 * option that runs a command, PermitLocalCommand with no LocalCommand on the line, an option built from an expansion,
 * or a command holding a %-token other than `%%`. ssh replaces each such token, `%h` with the destination for one,
 * before the shell reads the text, so what the shell runs is not what the call spells.
 */
function sshLocalCommands(name: string, args: readonly Token[]): string[] | undefined {
    const values = SSH_VALUES[name]!
    const commands: string[] = []
    let operands = 0
    let local = false
    let permitsLocal = false
    for (let at = 0; at < args.length; at++) {
        const arg = args[at]!.value
        if (operands || !arg.startsWith('-') || arg === '-') { operands++; continue }
        if (arg === '--') { operands += args.length - at - 1; break }
        // As getopt reads a group: flags until one that takes a value, which is the rest of the word or the next word.
        const taking = [...arg.slice(1)].findIndex(letter => values.has(`-${letter}`))
        if (taking < 0) continue
        const letter = arg[taking + 1]
        const token = taking + 2 < arg.length ? args[at]! : args[++at]
        const value = taking + 2 < arg.length ? arg.slice(taking + 2) : token?.value ?? ''
        if (letter === 'F') return undefined
        if (letter !== 'o') continue
        // An expansion can spell any option, a command one included.
        if (token?.dynamic || token?.status) return undefined
        const command = SSH_LOCAL_COMMAND.exec(value)
        if (command) {
            const text = command[2]!.replaceAll('%%', '\0')
            if (text.includes('%')) return undefined
            if (command[1]!.toLowerCase() === 'localcommand') local = true
            if (!/^\s*none\s*$/i.test(text)) commands.push(text.replaceAll('\0', '%'))
        } else if (/^permitlocalcommand[\s=]/i.test(value)) permitsLocal = true
        else if (SSH_UNREAD_OPTION.test(value)) return undefined
    }
    return name === 'ssh' && operands > 1 || permitsLocal && !local ? undefined : commands
}
/**
 * Whether a program runs a command from its arguments in a form the guard does not read as a wrapper: launchctl's
 * `asuser` and `bsexec`, and sandbox-exec. ssh's are {@link sshLocalCommands}.
 */
function runsUnreadCommand(name: string, args: readonly string[]): boolean {
    if (name === 'launchctl') return ['asuser', 'bsexec'].includes(args[0] ?? '')
    return name === 'sandbox-exec'
}
/**
 * Whether unread shell text may start something that outlives the call: the parser stops at the first construct it
 * does not read, so a later `&` or launcher is found in the text itself. A bare `at` or `batch` is too common a word
 * in prose to count unless a time or option follows it.
 */
function textOutlives(text: string): boolean {
    if (/(?:^|[^&>|])&(?![&>])/.test(text)) return true
    const words = text.split(/[\s;&|()<>`"'{}]+/).filter(Boolean).map((word) => posix.basename(word))
    return words.some((word, at) => ['tmux', 'screen', 'crontab', 'systemd-run', 'nohup', 'setsid', 'disown', 'osascript'].includes(word) || TERMINALS.has(word)
        || word === 'launchctl' && words[at + 1] === 'submit'
        || ['at', 'batch'].includes(word) && /^(?:-|now$|noon$|midnight$|tomorrow$|\d)/.test(words[at + 1] ?? ''))
}
// Enough runs to cover an eval or a shell's -c beside a few other commands; a call past it is judged by its first ones.
const INNER_COMMAND_LIMIT = 48
// Words that may make `grep` another program.
const REDEFINES_COMMANDS = /(?<![\w-])(?:alias|function|hash|enable|autoload|zmodload)(?![\w-])|(?:^|[\s;&|(])[\w-]+[ \t]*\([ \t]*\)|\b(?:PATH|path|BASH_ENV|ENV|aliases|functions|commands)\+?=/
// A quoted sed script of substitutions and printed or deleted lines only: no `e` that runs what it made, and no file it writes.
const SED_TEXT = /^'\s*(?:(?:s([|/#,:@!])(?:(?!\1)[^\\\n]|\\.)*\1(?:(?!\1)[^\\\n]|\\.)*\1[gpI\d]*|(?:\$|\d+)(?:,(?:\$|\d+))?[pdq])\s*(?:;\s*|(?=')))+'$/
/**
 * Whether the text may make one of `programs`, a pattern, another program: a changed search path, any alias, or a function whose
 * name is one of them or is written with quotes, a backslash or a variable, so it cannot be told.
 */
const redefines = (text: string, programs: string) => /(?<![\w-])(?:alias|hash|enable|autoload|zmodload)(?![\w-])|\b(?:PATH|path|BASH_ENV|ENV|aliases|functions|commands)\+?=|["'\\$}][\w-]*[ \t]*\([ \t]*\)/.test(text)
    || new RegExp(`(?<![\\w-])(?:function[ \\t](?:[^;&|(){}\\n]*(?:["'\\\\$]|[ \\t]))?(?:${programs})(?![\\w-])|(?:${programs})[ \\t]*\\([ \\t]*\\))`).test(text)
    || /(?<![\w-])function[ \t][^;&|(){}\n]*["'\\$]/.test(text)
/**
 * `text` with each quoted pattern of a grep or rg, and each quoted sed script that only edits text, written as `x`: its `|`,
 * `(` and `;` are the pattern's own, never commands.
 * Only a quote outside every other one counts, and text whose quotes may nest, or that may make grep another program, is
 * kept whole.
 */
function patternsLeftOut(text: string): string {
    if (redefines(text, '[ef]?grep|rg|sed')) return text
    let kept = ''
    for (let at = 0; at < text.length;) {
        const char = text[at]!
        if (char === '\\') { kept += text.slice(at, at + 2); at += 2; continue }
        if (char !== "'" && char !== '"') { kept += char; at++; continue }
        const quoted = (char === "'" ? /'[^']*'/y : /"(?:[^"\\]|\\[^])*"/y)
        quoted.lastIndex = at
        const found = quoted.exec(text)?.[0]
        if (found === undefined || char === '"' && /\$\(|`/.test(found) || kept.endsWith('$')) return text
        // Text right after the closing quote belongs to the same word, so only a pattern that ends there is left out.
        const pattern = /(?:^|[;&|(\n])[ \t]*(?:(?:do|then|else)[ \t]+)?(?:[ef]?grep(?:[ \t]+-[cEFGHIhiLlnoPqRrsvwxz]+)*(?:[ \t]+-[cEFGHIhiLlnoPqRrsvwxz]*e)?|rg(?:[ \t]+-[cFHIiLlNnoPqSsUuvwx]+)*)[ \t]+$/.test(kept)
            && !(char === '"' && found.includes('$'))
            && /^(?:$|[\s;&|)])/.test(text.slice(at + found.length, at + found.length + 1))
        const script = SED_TEXT.test(found) && /(?:^|[;&|(\n])[ \t]*(?:(?:do|then|else)[ \t]+)?sed(?:[ \t]+-[Enr]+)*(?:[ \t]+-[Enr]*e)?[ \t]+$/.test(kept)
        kept += pattern || script ? 'x' : found
        at += found.length
    }
    return kept
}
/**
 * The runs of words in shell text the parser does not read that may themselves be commands: each part between
 * separators, quoting removed, from every word that can start a command on. eval, a shell's -c, script, an unknown
 * wrapper or xargs runs one of them, which no name in the text gives away, so each is judged as a command of its own.
 */
function innerCommands(text: string): { commands: string[]; reads: string[] } {
    const commands = new Set<string>()
    const reads = new Set<string>()
    const redefined = REDEFINES_COMMANDS.test(text)
    // Where a substitution opened, so a command that holds one is not taken for one that only prints.
    const opened = '\u0001'
    for (const marked of patternsLeftOut(text).replace(/\\\n/g, ' ').replace(/[$<>]\(|`/g, ` ${opened} `).replace(/["'()]/g, ' ').split(/[;&|\n]+/)) {
        // A `//` on its own is a comment or jq's alternative operator once the quotes are gone, never the root directory.
        const words = marked.trim().split(/\s+/).filter(word => word && word !== opened && !/^\/{2,}$/.test(word))
        // What follows a printing program is what it prints, so only the command itself is judged, not each word as one.
        // ripgrep only prints too, unless an option names a program for it to run.
        const prints = !redefined && (PRINTERS.has(words[0] ?? '') || words[0] === 'rg' && !words.some(word => /^--(?:pre|hostname-bin)/.test(word))) && !marked.includes(opened)
        for (let at = 0; at < words.length && commands.size < INNER_COMMAND_LIMIT; at++) {
            if ((at === 0 || !prints) && /^[\w./~]/.test(words[at]!) && !words[at]!.includes('=')) commands.add(words.slice(at).join(' '))
            // A path the text names may be one a command reads, as `xargs -a` does its argument file; `/` alone is no file.
            if (words[at]!.includes('/') && words[at] !== '/' && /^[\w./~*?[-]+$/.test(words[at]!) && reads.size < INNER_COMMAND_LIMIT) reads.add(`cat -- ${words[at]}`)
            // xargs -I or find -exec puts each name where `{}` stands, so `dir/{}` may be every file below dir.
            const below = /^([\w./~-]+)\/\{\}$/.exec(words[at]!)
            if (below && reads.size < INNER_COMMAND_LIMIT) reads.add(`grep -r -- x ${below[1]}`)
        }
    }
    return { commands: [...commands], reads: [...reads] }
}
// What ends a simple command at the top level of shell text; a pipe, a group or a subshell does not, so it stays inside one.
const LIST_SEPARATORS = new Set(['\n', ';', '&&', '||', '&'])
/**
 * Unread shell text without the body of each heredoc that is only data: its delimiter is quoted, so nothing in it expands,
 * and the simple command it feeds is `cat` or `tee` after any assignments, with plain `>` or `>>` redirects to a word and no
 * pipe, group, subshell or substitution. Such a body reaches only a file, as a file tool's content does. Text that does not
 * lex, or that may make `cat` or `tee` another program, is kept whole, and so is everything outside the bodies.
 */
function dataHeredocsLeftOut(command: string, options: GuardParseOptions): string {
    let tokens: Token[]
    try { tokens = lex(command, options).tokens }
    catch (error) {
        if (error instanceof RefusalError) return command
        throw error
    }
    // A function, alias, sourced file or search path may turn `cat` or `tee` into a program that runs its input, as may
    // zsh's functions, aliases and commands arrays and its lower-case path. A substitution that spans lines while a body
    // is pending may hold the start of that body, where the shell and this reading can disagree.
    if (tokens.some((token) => token.kind === 'word' && (['alias', 'function', 'hash', 'enable', 'source', '.', 'eval', 'autoload', 'zmodload'].includes(token.value)
        || /^(?:functions|aliases|galiases|saliases|commands|builtins|path|fpath|PATH|FPATH|BASH_ENV|ENV)(?:$|\[|\+?=)/.test(token.value)
        || token.substitutions?.some((text) => text.includes('\n'))))) return command
    // Before the heredoc, a group, subshell, function body or compound command may enclose it and pipe its output on,
    // so only a command at the top level of the text counts.
    const enclosing = (at: number) => tokens.slice(0, at).some((token) => token.kind === 'op' && ['(', ')', '{', '}'].includes(token.value)
        || token.kind === 'word' && !token.quoted && (reserved.has(token.value) || ['elif', 'function', 'foreach', 'end'].includes(token.value)))
    const data = (operator: number): boolean => {
        if (enclosing(operator)) return false
        let start = operator
        while (start > 0 && !(tokens[start - 1]!.kind === 'op' && LIST_SEPARATORS.has(tokens[start - 1]!.value))) start--
        let end = operator
        while (end < tokens.length && !(tokens[end]!.kind === 'op' && LIST_SEPARATORS.has(tokens[end]!.value)) && tokens[end]!.kind !== 'body') end++
        let at = start
        while (tokens[at]?.kind === 'word' && ASSIGNMENT.test(tokens[at]!.value)) at++
        const program = tokens[at]
        if (program?.kind !== 'word' || !['cat', 'tee'].includes(program.value) || program.dynamic) return false
        for (let i = start; i < end; i++) {
            const token = tokens[i]!
            if (token.kind === 'word' && (token.substitutions?.length || token.evaluates)) return false
            if (token.kind === 'descriptor' || token.kind === 'comment') return false
            if (token.kind === 'op') {
                if (!(i === operator || token.value === '>' || token.value === '>>') || tokens[i + 1]?.kind !== 'word') return false
                i++
            }
        }
        return true
    }
    const spans: (readonly [number, number])[] = []
    let pending: number[] = []
    for (const [at, token] of tokens.entries()) {
        if (token.kind === 'op' && (token.value === '<<' || token.value === '<<-')) pending.push(at)
        else if (token.kind === 'op' && token.value === '\n') pending = []
        else if (token.kind === 'body') {
            const operator = pending.shift()
            if (operator !== undefined && token.literal && token.span && data(operator)) spans.push(token.span)
        }
    }
    return spans.reduceRight((text, [from, to]) => text.slice(0, from) + text.slice(to), command)
}
// The words that may stand before a command's own name without changing which program runs, a duration `timeout` takes among them.
const BEFORE_PROGRAM = /^(?:if|then|else|elif|do|while|until|time|!|\{|\(|exec|command|nohup|timeout|--?[a-z-]+(?:=\S*)?|\d+[smhd]?)$/
// What ssh keeps beside its keys: configuration, host lists and a socket, none of them an identity.
const NOT_AN_IDENTITY = /^(?:config|known_hosts|authorized_keys|environment|rc|agent)/i
/**
 * What the ssh, scp and sftp commands of a call name, read from its words: the key files that are only ever the identity one
 * of them signs in with, and `local`, the text without those names and without the command each ssh hands to another machine. A key counts only
 * where every mention of it in the text is such an identity or a test for the file, or sets a variable whose every use is one, so a key the call
 * also reads, copies or prints is no identity. A substitution in a remote command runs here before ssh does, so a word
 * holding one stays, as does every word for this machine itself. Text that does not lex, or that may make ssh another
 * program, names no key and is kept whole.
 */
function sshUses(command: string, cwd: string, options: GuardParseOptions): { readonly keys: readonly string[]; readonly local: string } {
    const none = { keys: [], local: command }
    if (!/\b(?:ssh|scp|sftp)\b/.test(command) || redefines(command, 'ssh|scp|sftp')) return none
    const identities: string[] = []
    const variables: string[] = []
    const remote: (readonly [number, number])[] = []
    const assigned = new Map<string, string[]>()
    const read = (text: string, offset: number, depth: number): void => {
        const tokens = lex(text, options).tokens
        let start = 0
        for (let end = 0; end <= tokens.length; end++) {
            const closing = tokens[end]
            if (closing && !(closing.kind === 'op' && !redirects.has(closing.value))) continue
            const words = tokens.slice(start, end).filter((token, at, all) => token.kind === 'word' && !(all[at - 1]?.kind === 'op'))
            start = end + 1
            let at = 0
            for (; at < words.length && (ASSIGNMENT.test(words[at]!.value) || BEFORE_PROGRAM.test(words[at]!.value)); at++) {
                const [name, value] = [words[at]!.value.slice(0, words[at]!.value.indexOf('=')), words[at]!.value.slice(words[at]!.value.indexOf('=') + 1)]
                if (ASSIGNMENT.test(words[at]!.value) && !words[at]!.dynamic) assigned.set(name, [...assigned.get(name) ?? [], value])
            }
            const name = words[at] && !words[at]!.dynamic ? words[at]!.value : ''
            const values = Object.hasOwn(SSH_VALUES, name) ? SSH_VALUES[name]! : undefined
            const identity = (token: Token | undefined, value: string) => {
                const reference = /^\$\{?([A-Za-z_]\w*)\}?$/.exec(value)?.[1]
                if (token && reference) variables.push(reference)
                // `IdentityFile=~/…` counts as an expansion too, since a shell expands a tilde there only in an assignment; ssh expands it itself.
                else if (token && !token.references && !token.substitutions && !token.evaluates) identities.push(posix.resolve(cwd, value))
            }
            // `[ -f "$KEY" ]` only asks about the file.
            if (['[', '[[', 'test'].includes(words[at]?.value ?? '')) {
                const asked = words[at + 1]?.value === '!' ? at + 2 : at + 1
                if (/^-[efnrsz]$/.test(words[asked]?.value ?? '')) identity(words[asked + 1], words[asked + 1]?.value ?? '')
            }
            let destination: string | undefined
            for (at++; values && at < words.length; at++) {
                const word = words[at]!
                if (destination !== undefined) {
                    if (name === 'ssh' && !/^(?:.*@)?(?:localhost|127\.[\d.]+|::1|0\.0\.0\.0)$/i.test(destination) && !word.substitutions && !word.evaluates && word.span) remote.push([word.span[0] + offset, word.span[1] + offset])
                    continue
                }
                if (!word.value.startsWith('-') || word.value === '-') { destination = word.value; continue }
                const taking = [...word.value.slice(1)].findIndex(letter => values.has(`-${letter}`))
                if (taking < 0) continue
                const attached = taking + 2 < word.value.length
                const token = attached ? word : words[++at]
                const value = attached ? word.value.slice(taking + 2) : token?.value ?? ''
                if (word.value[taking + 1] === 'i') identity(token, value)
                const option = word.value[taking + 1] === 'o' ? /^identityfile[\s=]+([\s\S]+)$/i.exec(value)?.[1] : undefined
                if (option !== undefined) identity(token, option.startsWith('~/') && options.home !== undefined ? options.home + option.slice(1) : option)
            }
            for (const word of depth < 3 ? words : []) for (const inner of word.substitutions ?? []) {
                const found = word.span ? text.indexOf(inner, word.span[0]) : -1
                if (found >= 0) read(inner, offset + found, depth + 1)
            }
        }
    }
    try { read(command, 0, 0) }
    catch (error) { if (error instanceof RefusalError) return none; throw error }
    // Where a text spells a key's own name, whatever its case: in the key's folder, or in one the text does not name, such as
    // `./`, a variable's or a pattern's. The same name in another folder is another file. A `.pem` counts without a folder too.
    const mentions = (path: string, text: string): readonly (readonly [number, number])[] => {
        const spelled = new RegExp(`(?<![\\w.@-])([^\\s"'=]*/)${path.endsWith('.pem') ? '?' : ''}${posix.basename(path).replace(/[\\^$.|+*?()[\]{}]/g, '\\$&')}(?![\\w.@-])`, 'giu')
        return [...text.matchAll(spelled)].flatMap(match => {
            const folder = /^(?:[\w.@~/-]*\/)?(?!\.{1,2}\/)([\w.@-]+)\/$/.exec(match[1] ?? '')?.[1]
            return folder !== undefined && folder.toLowerCase() !== posix.basename(posix.dirname(path)).toLowerCase() ? [] : [[match.index, match.index + match[0].length] as const]
        })
    }
    // The shell joins what quotes and backslashes split.
    const joined = command.replace(/["'\\]/g, '')
    // Each variable that holds a key is used only as an identity: every `$NAME` in the text is one of those read above.
    const held = [...new Set(variables)].filter(name => assigned.has(name)
        && [...command.matchAll(new RegExp(`\\$\\{?${name}(?!\\w)`, 'g'))].length === variables.filter(used => used === name).length)
    const uses = [...identities, ...held.flatMap(name => assigned.get(name)!)]
    const keys = [...new Set(uses)].filter(path => {
        const below = options.home !== undefined && path.startsWith(`${options.home}/.ssh/`) ? path.slice(options.home.length + 6) : undefined
        const key = /^[\w./@-]+$/.test(path) && (below !== undefined ? !below.split('/').some(name => NOT_AN_IDENTITY.test(name)) && !below.endsWith('.pub') : path.endsWith('.pem'))
        const used = uses.filter(use => use === path).length
        return key && mentions(path, command).length === used && mentions(path, joined).length === used
    })
    const here = remote.sort((a, b) => b[0] - a[0]).reduce((text, [from, to]) => `${text.slice(0, from)} ${text.slice(to)}`, command)
    return { keys, local: keys.reduce((text, path) => mentions(path, text).reduceRight((rest, [from, to]) => `${rest.slice(0, from)}identity${rest.slice(to)}`, text), here) }
}
// Programs that print or list what they name and have no option that writes or runs anything else.
const PRINTERS = new Set(['cat', 'head', 'tail', 'wc', 'ls', 'grep', 'egrep', 'fgrep', 'stat', 'file', 'nl', 'cut', 'tr'])
/**
 * The words of unread shell text that only a printing command names: every stage of its pipeline is a printer, and it
 * writes to no file. Wherever such a command runs, naming a file there changes nothing.
 */
function printedNames(text: string, options: GuardParseOptions): string[] {
    if (REDEFINES_COMMANDS.test(text)) return []
    let tokens: Token[]
    try { tokens = lex(text, options).tokens }
    catch (error) {
        if (error instanceof RefusalError) return []
        throw error
    }
    const names: string[] = []
    let pipeline: string[] = []
    let printing = true
    let program: string | undefined
    const close = () => { if (printing) names.push(...pipeline); pipeline = []; printing = true }
    for (const [at, token] of tokens.entries()) {
        if (token.kind === 'word') {
            const before = tokens[at - 1]
            if (before?.kind === 'op' && redirects.has(before.value)) printing &&= DEVICE_SINKS.has(token.value) || /^\d$/.test(token.value)
            else if (program === undefined) {
                program = token.value
                printing &&= !token.dynamic && PRINTERS.has(program)
            } else if (token.substitutions || token.evaluates) printing = false
            else pipeline.push(token.value)
        } else if (token.kind === 'body') printing = false
        else if (token.kind === 'op' && !redirects.has(token.value)) { program = undefined; if (token.value !== '|') close() }
    }
    close()
    return names
}
// tmux commands that open a session, window or pane running a shell command. Without -c, spawn.c starts one in
// server_client_get_cwd of the command client, which has no session, so in the invoking shell's directory; respawn-pane
// reuses the pane's own directory instead, so it asks.
const TMUX_OPENERS = new Set(['new-session', 'new', 'new-window', 'neww', 'split-window', 'splitw'])
/**
 * The one literal command string a tmux opener runs, with the directory its `-c` names, or undefined for any other form:
 * `-e` sets its environment, a format's `#(…)` and a command list joined by `;` run more, `-k` destroys the window or
 * pane already there, a `-c` format names a directory the guard cannot see, and several words are run without a shell,
 * so those ask. With no command the session runs the person's shell and nothing of the agent's.
 */
function tmuxSessionCommand(tokens: readonly Token[], cwd: string): { readonly text: string; readonly cwd: string } | undefined {
    if (!TMUX_OPENERS.has(tokens[0]?.value ?? '') || tokens.some((token) => token.dynamic || token.status || token.value.includes('#(') || token.value.endsWith(';'))) return undefined
    let directory = cwd
    let at = 1
    while (tokens[at]?.value.startsWith('-')) {
        const option = tokens[at]!.value
        if (['-c', '-n', '-s', '-t', '-F', '-x', '-y', '-l', '-f'].includes(option)) {
            const value = tokens[at + 1]?.value
            if (value === undefined) return undefined
            if (option === '-c') {
                if (climbsOutOfName(value) || value.includes('#')) return undefined
                directory = path(posix.resolve(cwd, value))
            }
            at += 2
        } else if (/^-[AbdDEhIPvXZ]+$/.test(option)) at++
        else return undefined
    }
    const rest = tokens.slice(at)
    return rest.length <= 1 ? { text: rest[0]?.value ?? '', cwd: directory } : undefined
}
/** The command line `screen -dm` starts, after options that name the session or title only; any other form asks. */
function detachedScreenCommand(tokens: readonly Token[]): { readonly command: Token[] } | undefined {
    let at = 0
    const flags = new Set<string>()
    while (tokens[at]?.value.startsWith('-')) {
        const option = tokens[at]!.value
        if (['-S', '-t'].includes(option)) { if (tokens[at + 1] === undefined) return undefined; at += 2; continue }
        const named = /^-([dm]+)(S)?$/.exec(option)
        if (!named) return undefined
        for (const letter of named[1]!) flags.add(letter)
        if (named[2]) { if (tokens[at + 1] === undefined) return undefined; at += 2 } else at++
    }
    return flags.has('d') && flags.has('m') && at < tokens.length ? { command: tokens.slice(at) } : undefined
}
/**
 * Package and environment managers that run a program named on their line, by their words before it. Only the options
 * listed are read: any other may pick a shell, a directory, an environment file or another package. npm and yarn read an
 * option anywhere on the line before `--`, so a command after them takes options only behind `--`. A launcher that fetches
 * resolves `owner/repo` from a Git host.
 */
type Launcher = Readonly<{ plain?: readonly string[]; values?: readonly string[]; anywhere?: true; fetches?: true; separatesAfter?: true }>
// npm ends its own options at the first `--`, wherever it falls, and drops it, so the program gets every word after it.
const npmExec: Launcher = { plain: ['--no', '--yes', '-y'], values: ['--package'], anywhere: true, fetches: true, separatesAfter: true }
const bunx: Launcher = { plain: ['--bun'], values: ['-p', '--package'], fetches: true }
const launchers: Readonly<Record<string, Launcher>> = {
    npx: { plain: ['--no', '--yes', '-y'], values: ['-p', '--package'], fetches: true }, 'npm exec': npmExec, 'npm x': npmExec,
    'pnpm exec': {}, 'pnpm dlx': { values: ['--package'], fetches: true }, pnpx: { fetches: true },
    'yarn exec': { anywhere: true }, 'yarn dlx': { anywhere: true, fetches: true }, bunx, 'bun x': bunx, 'bun run': { plain: ['--bun', '-b', '--silent'] },
    uvx: { values: ['--from'] }, 'uv tool run': { values: ['--from'] }, 'uv run': {}, 'poetry run': {}, 'pipenv run': {}, 'bundle exec': {},
}
// The subcommand words of each manager above that launch a program.
const launcherVerbs = new Map<string, Set<string>>()
for (const spelling of Object.keys(launchers)) {
    const [manager, verb] = spelling.split(' ')
    if (verb) launcherVerbs.set(manager!, new Set([...launcherVerbs.get(manager!) ?? [], verb]))
}
// pnpm runs a word that names none of its own commands as `pnpm exec` would. Only long-standing commands count, so a
// pnpm older than one of its newer commands never has that word read as its own while it runs the program of that name.
const pnpmCommands = new Set(['add', 'audit', 'bin', 'config', 'c', 'create', 'dedupe', 'deploy', 'doctor', 'env', 'fetch', 'help', 'import', 'init',
    'install', 'i', 'install-test', 'it', 'licenses', 'link', 'ln', 'list', 'ls', 'outdated', 'pack', 'patch', 'patch-commit', 'prune', 'publish',
    'rebuild', 'rb', 'remove', 'rm', 'uninstall', 'un', 'root', 'run', 'server', 'setup', 'start', 'stop', 'restart', 'store', 'test', 't', 'tst',
    'unlink', 'update', 'up', 'upgrade', 'why', 'access', 'adduser', 'bugs', 'deprecate', 'dist-tag', 'docs', 'edit', 'info', 'login', 'logout',
    'owner', 'ping', 'prefix', 'profile', 'pkg', 'repo', 's', 'search', 'set-script', 'star', 'stars', 'team', 'token', 'unpublish', 'unstar', 'v',
    'view', 'whoami', 'xmas'])
// pnpm's options before its command, as its help lists them, and the older -s and --silent; recursive, multi and m run the
// command in every package as -r does.
const pnpmValueOptions = new Set(['-C', '--dir', '-F', '--filter', '--filter-prod', '--reporter', '--loglevel', '--workspace-concurrency'])
const pnpmFlags = new Set(['-r', '--recursive', 'recursive', 'multi', 'm', '-w', '--workspace-root', '--stream', '--parallel', '--aggregate-output',
    '--sort', '--no-sort', '--reverse', '--fail-if-no-match', '--include-workspace-root', '--ignore-workspace', '-y', '--yes', '--color',
    '-s', '--silent', '-v', '--version', '-h', '--help'])
// Options of git itself, ahead of its subcommand, that take the next word.
const gitValueOptions = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--attr-source'])
// Builtins that take a variable name, whose array subscript bash evaluates as arithmetic, and arithmetic runs `$(…)`.
// A word without the bodies of its `$(…)` substitutions, which are judged as the commands they run: a `[` and `$` inside
// one, as `$(sed -n '/^[a-z]/p' f | rg "$p")` holds, are that command's text, not a subscript of the word.
const outsideSubstitutions = (token: Token) => (token.substitutions ?? []).reduce((value, text) => value.replace(`$(${text})`, '$()'), token.value)
const subscriptEvaluators = new Set(['unset', 'read', 'declare', 'typeset', 'local', 'export', 'readonly', 'printf', 'mapfile', 'readarray', 'test', '['])
// A shell reads a script by path or a literal `-c` string, both of which the guard follows.
const scriptShells = new Set(['sh', 'bash', 'zsh'])
const privileged = new Set(['sudo', 'sudoedit', 'doas', 'su', 'pkexec', 'run0', 'runuser'])
// Builtins that move the shell as `cd` does, which only `cd` is judged as.
const directoryChangers = new Set(['cd', 'pushd', 'popd', 'chdir'])
const CD_REFUSAL = 'cd is judged only as `cd <dir> && <command>` (or `;`), alone in its command, with one literal directory that is absolute or starts '
    + 'with ./ or ../, or a name that starts with no dot in a call that leaves CDPATH alone. Otherwise a name such as `cd .api` may resolve through CDPATH, which the guard cannot see: write `cd ./.api`, or `git -C .api` for Git.'
const LOOP_REFUSAL = 'A for loop is parsed only as `for NAME in WORDS; do COMMANDS; done`, followed by redirects, a separator or the end of the command.'
const WHILE_REFUSAL = 'A while or until loop is parsed only as `while COMMANDS; do COMMANDS; done`, followed by redirects, a separator or the end of the command.'
const SUBSHELL_REFUSAL = 'A subshell is parsed only as `( COMMANDS )`, followed by redirects, a separator or the end of the command; `((` is arithmetic, which the guard does not read.'
const XARGS_REFUSAL = 'xargs is read only with -0, -r, -t, -x, -o, -p, -n, -L, -P, -s, -d and -E before its command: -I and -J place its input inside the command\'s words, '
    + 'and -a reads it from a file. Run the command on each file by name.'
// Writing to these discards or forwards output and reading /dev/null yields nothing, so they touch
// no file; only these exact spellings qualify.
const DEVICE_SINKS = new Set(['/dev/null', '/dev/stdout', '/dev/stderr'])
const reserved = new Set(['if', 'then', 'else', 'fi', 'for', 'while', 'until', 'do', 'done', 'case', 'esac', 'select', 'time', '!', 'coproc', 'repeat', '[['])
// The builtins of bash and zsh, which run in the shell itself and so may change its state, CDPATH included.
const SHELL_BUILTINS = new Set(['.', ':', '[', '-', 'alias', 'autoload', 'bg', 'bind', 'bindkey', 'break', 'builtin', 'bye', 'caller', 'cd', 'chdir',
    'command', 'compadd', 'comparguments', 'compcall', 'compctl', 'compdescribe', 'compfiles', 'compgen', 'complete', 'compgroups', 'compopt',
    'compquote', 'compset', 'comptags', 'comptry', 'compvalues', 'continue', 'declare', 'dirs', 'disable', 'disown', 'echo', 'echotc', 'echoti',
    'emulate', 'enable', 'eval', 'exec', 'exit', 'export', 'false', 'fc', 'fg', 'float', 'functions', 'getln', 'getopts', 'hash', 'help', 'history',
    'integer', 'jobs', 'kill', 'let', 'limit', 'local', 'log', 'logout', 'mapfile', 'noglob', 'popd', 'print', 'printf', 'private', 'pushd', 'pushln',
    'pwd', 'r', 'read', 'readarray', 'readonly', 'rehash', 'return', 'sched', 'set', 'setopt', 'shift', 'shopt', 'source', 'suspend', 'test', 'times',
    'trap', 'true', 'ttyctl', 'type', 'typeset', 'ulimit', 'umask', 'unalias', 'unfunction', 'unhash', 'unlimit', 'unset', 'unsetopt', 'vared', 'wait',
    'whence', 'where', 'which', 'zcompile', 'zformat', 'zle', 'zmodload', 'zparseopts', 'zregexparse', 'zsocket', 'zstat', 'zstyle', 'ztcp',
    // zsh's loadable modules' builtins, several of which set a variable they are handed by name.
    'sysread', 'sysopen', 'syswrite', 'sysseek', 'zselect', 'strftime', 'zsystem', 'ztie', 'zuntie', 'zgdbmpath', 'zpty'])
// Builtins that neither evaluate text nor set a variable they are handed by name.
const INERT_BUILTINS = new Set(['cd', 'pwd', 'echo', 'test', '[', 'true', 'false', ':', 'exit', 'return', 'printf'])
// Builtins that set no variable of the shell a command may read, beside the inert ones.
const LEAVES_VARIABLES = new Set([...INERT_BUILTINS, 'break', 'continue', 'kill', 'type', 'umask', 'jobs', 'command', 'exec', 'set', 'log', 'help', 'history'].filter(name => !['printf', 'set'].includes(name)))

/**
 * Whether a parsed invocation leaves the calling shell's CDPATH as it found it: an external program, which runs in a
 * child process, or a builtin that evaluates no text and sets no variable by name. Every other builtin, reserved word or
 * definition, and a command the guard read only in part, may set CDPATH where the guard cannot see it.
 */
export function leavesCdpathAlone(item: ParsedInvocation): boolean {
    if (item.executable === null) return item.words.every((entry) => ['directory', 'redirect-target', 'heredoc-body', 'comment'].includes(entry.role))
    return !reserved.has(item.executable) && !setsShellState(item)
}

/**
 * Whether a parsed invocation is a builtin of bash or zsh that may evaluate text or set a variable it is handed by name,
 * in the calling shell itself; an external program runs in a child process and changes none of the shell's variables.
 */
export function setsShellState(item: ParsedInvocation): boolean {
    if (item.executable === null || item.executable.includes('/') || !SHELL_BUILTINS.has(item.executable)) return false
    return !INERT_BUILTINS.has(item.executable) || item.executable === 'printf' && item.argv.some((arg) => /^-[^-]*v/.test(arg))
}

function evaluationRefusal(token: Token): never {
    refuse(`${shown(token.value)} holds an expansion that can run code the guard cannot see: arithmetic on a subscript, a prompt or zsh flag expansion, or a zsh glob made from a value. Write the value out.`)
}
const word = (role: InvocationRole, token: Token): InvocationWord => token.dynamic ? { role, value: token.value, dynamic: true } : { role, value: token.value }
const fetches = (item: ParsedInvocation) => item.executable !== null && (FETCHERS.has(posix.basename(item.executable))
    || posix.basename(item.executable) === 'gh' && item.argv.find((value) => !value.startsWith('-')) === 'api')
// Python an inline program may hold and still only read what it is given: imports of these modules, and none of the words
// that run text, start a program or reach one by a name the guard cannot see.
const PLAIN_MODULES = new Set(['json', 'sys', 're', 'collections', 'csv', 'math', 'datetime', 'itertools', 'functools', 'textwrap', 'html', 'statistics', 'string', 'base64', 'hashlib', 'time', 'pathlib', 'os'])
const PYTHON_RUNS = /\b(?:eval|\w*exec\w*|compile|getattr|setattr|globals|locals|vars|builtins|modules|import_module|system|\w*popen\w*|\w*spawn\w*|fork\w*|startfile|_os|pickle|marshal|runpy|code|ctypes)\b|__/i
function readsOnly(python: string): boolean {
    if (PYTHON_RUNS.test(python)) return false
    const imports = [...python.matchAll(/\bimport\b/g)].length
    const read = [...python.matchAll(/(?:^|[;\n])[ \t]*(?:from[ \t]+([\w.]+)[ \t]+import[ \t]+[\w, \t*]+|import[ \t]+([\w., \t]+))/g)]
    return read.length === imports && read.every(([, from, named]) => (from ?? named!).split(',').every(name => PLAIN_MODULES.has(name.trim().split(/[.\s]/)[0]!)))
}
/**
 * Whether an interpreter's program is written in the command or in a script it names, so that a download piped to it, or
 * passed as an argument, is the data that program reads. Of inline programs only awk's and Python's are read, and one
 * that may run text does not count; any other form stays code.
 */
function bringsItsProgram(words: readonly { readonly value: string; readonly dynamic?: boolean }[], heredoc: string | undefined): boolean {
    const [program, ...args] = words
    if (!program || program.dynamic) return false
    const name = foldGuardSpelling(posix.basename(program.value))
    const literal = (word: (typeof args)[number] | undefined) => word !== undefined && !word.dynamic
    if (/^[gmn]?awk$/.test(name)) {
        let at = 0
        while (args[at] && /^-[Fv]/.test(args[at]!.value)) at += args[at]!.value.length === 2 ? 2 : 1
        return literal(args[at]) && !/^-|system|getline|@/i.test(args[at]!.value) && !args[at]!.value.replaceAll('||', '').includes('|')
    }
    const python = /^python[\d.]*$/.test(name)
    if (!python && !/^(?:sh|bash|zsh|dash|ksh|node(?:js)?|ruby|perl|php)$/.test(name)) return false
    let at = 0
    while (python && args[at] && /^-[BEIOSsu]+$/.test(args[at]!.value)) at++
    if (python && args[at]?.value === '-c') return literal(args[at + 1]) && readsOnly(args[at + 1]!.value)
    // With no script, or `-`, the program is standard input: a quoted heredoc on the command replaces the pipe.
    if (python && (args[at] === undefined || args[at]!.value === '-')) return heredoc !== undefined && readsOnly(heredoc)
    return literal(args[at]) && !/^-|^\/dev\//.test(args[at]!.value)
}
const itemBringsItsProgram = (item: ParsedInvocation) => {
    const bodies = item.words.filter((entry) => entry.role === 'heredoc-body')
    return bringsItsProgram([{ value: item.executable! }, ...item.words.filter((entry) => entry.role === 'argument')], bodies.length === 1 && !bodies[0]!.dynamic ? bodies[0]!.value : undefined)
}
/** The same for a simple command's own words, before it is read. */
function wordsBringTheirProgram(tokens: readonly Token[]): boolean {
    const words = tokens.filter((token, at) => token.kind === 'word' && !(tokens[at - 1]?.kind === 'op' && redirects.has(tokens[at - 1]!.value)))
    const bodies = tokens.filter((token) => token.kind === 'body')
    return bringsItsProgram(words, bodies.length === 1 && bodies[0]!.literal && !tokens.some((token) => token.kind === 'op' && ['<', '<<<'].includes(token.value)) ? bodies[0]!.value : undefined)
}
// `.` sources what a pipe feeds it as `source` does; as any other word, such as jq's filter, it is only a word.
const interprets = (item: ParsedInvocation) => item.executable !== null && (namesInterpreter(item.executable) || item.executable === '.')

/** Where the `--` before the command of a `varlock run`, or `varlock proxy run`, stands in Varlock's own words. */
export function varlockRun(argv: readonly string[]): number | undefined {
    const separator = argv.indexOf('--')
    return separator >= 0 && argv.slice(0, separator).includes('run') ? separator : undefined
}

// The commands of yarn's own, classic and modern, and the scripts it runs by a lifecycle name. As pnpm does, yarn runs
// any other word, and any word after `run`, as the package's script or program of that name.
const yarnCommands = new Set(['access', 'add', 'audit', 'autoclean', 'bin', 'cache', 'check', 'config', 'constraints', 'create', 'dedupe', 'explain',
    'generate-lock-entry', 'global', 'help', 'import', 'info', 'init', 'install', 'licenses', 'link', 'list', 'login', 'logout', 'outdated', 'owner', 'pack',
    'patch', 'patch-commit', 'plugin', 'policies', 'prune', 'publish', 'rebuild', 'remove', 'restart', 'search', 'set', 'stage', 'start', 'stop', 'tag', 'team',
    'test', 'unlink', 'unplug', 'up', 'upgrade', 'upgrade-interactive', 'version', 'versions', 'why', 'workspace', 'workspaces'])
// The commands of bun's own, long-standing ones only, as with pnpm's. It runs any other word as yarn does.
const bunCommands = new Set(['add', 'a', 'audit', 'build', 'completions', 'create', 'c', 'discord', 'exec', 'help', 'info', 'init', 'install', 'i', 'link', 'outdated',
    'patch', 'patch-commit', 'pm', 'publish', 'remove', 'rm', 'repl', 'test', 'unlink', 'update', 'upgrade', 'why'])
// The package manager binaries Corepack runs by name, at a version or not.
const COREPACK = /^(npm|npx|pnpm|pnpx|yarn|yarnpkg)(?:@.+)?$/

/** Where a Python run as `python -m <installer>` names pip, pipx or uv, which it then runs as the command of that name. */
function pythonInstaller(words: readonly string[], at: number): { readonly index: number; readonly program: string } | undefined {
    for (let index = at + 1; index < words.length; index++) {
        // Flags group until an option that takes the rest of its word, or the next one. `-c` holds the program, and a word
        // that is no short option is a script.
        const [option, letter, attached] = /^-[a-zA-Z]*?(?:([cmWX])(.*))?$/s.exec(words[index]!) ?? []
        if (option === undefined || option === '-' || letter === 'c') return undefined
        if (letter !== undefined && !attached) index++
        if (letter !== 'm') continue
        const program = attached || words[index]
        return program !== undefined && ['pip', 'pipx', 'uv'].includes(program) ? { index, program } : undefined
    }
    return undefined
}

/**
 * Where the program a launcher at `at` runs starts, or undefined when the words there launch nothing the guard unwraps;
 * `program` is its name where the word there spells more. A cockpit launcher stays whole: the evaluator reads which of its
 * words are cockpit's own. `directory` is where the launcher moves before it runs the program.
 */
function launchedCommand(args: readonly Token[], at: number): { readonly index: number; readonly dropped?: number; readonly program?: string; readonly directory?: string } | undefined {
    const words = args.map((token) => token.value)
    const manager = posix.basename(words[at]!).replace(/^yarnpkg$/, 'yarn')
    let index = at + 1
    if (manager === 'yarn') while (['-s', '--silent'].includes(words[index]!)) index++
    let movedTo: string | undefined
    // Another option before `exec`, `dlx`, `x` or bun's `run` is refused with every manager's.
    const launches = (word: string | undefined) => word !== undefined && launcherVerbs.get(manager)?.has(word) === true
    if (manager === 'corepack') {
        const program = COREPACK.exec(words[index] ?? '')?.[1]
        return program === undefined ? undefined : { index, program }
    }
    if (/^python[\d.]*$/.test(manager)) return pythonInstaller(words, at)
    let spelling = Object.hasOwn(launchers, manager) ? manager : undefined
    if (manager === 'varlock') {
        // `varlock run <options> -- <command>` takes no command without the `--`, so every word before it is Varlock's own.
        const separator = varlockRun(words.slice(index))
        return separator === undefined || index + separator + 1 >= words.length ? undefined : { index: index + separator + 1 }
    }
    if (manager === 'pnpm') {
        let directory = false
        while (index < words.length && (words[index]!.startsWith('-') || pnpmFlags.has(words[index]!))) {
            const [flag, attached] = words[index]!.split(/=(.*)/s)
            if (pnpmValueOptions.has(flag!)) index += attached === undefined ? 2 : 1
            else if (pnpmFlags.has(words[index]!)) index++
            else refuse(`Unsupported pnpm option ${shown(words[index]!)} before its command. Write it after the command, or run the program itself.`)
            if (['-C', '--dir'].includes(flag!)) directory = true
        }
        const verb = words[index]
        if (verb === undefined || pnpmCommands.has(verb)) return undefined
        if (verb === 'with') refuse('pnpm with runs another pnpm version on the rest of its line, which the guard does not read. Run the command with the installed pnpm.')
        // `-r` and `--filter` run the program in workspace packages below the workspace root, so a path it names
        // resolves below there too, except one that climbs with `..`; `-C` moves to a directory of its own.
        if (directory || words.slice(index).some((word) => word.split('/').includes('..'))) {
            refuse(`pnpm with ${directory ? '-C or --dir' : 'workspace selection and a path that climbs with ..'} before ${shown(verb)} runs a program in a directory or workspace packages where the guard cannot resolve its paths. `
                + 'Use pnpm <options> run <script> for a script, or run the program from its own directory.')
        }
        if (verb === 'exec' || verb === 'dlx') spelling = `pnpm ${verb}`
        // Any other word is the program itself.
        if (spelling) index++
    } else if ((manager === 'yarn' || manager === 'bun') && !launches(words[index]) && !(words[index]?.startsWith('-') && words.slice(index).some(launches))) {
        for (; words[index]?.startsWith('-'); index++) {
            const [flag, attached] = words[index]!.split(/=(.*)/s)
            if (flag === '--cwd') movedTo = attached ?? words[++index]
            else if (!(manager === 'yarn' ? ['-s', '--silent'] : launchers['bun run']!.plain!).includes(words[index]!)) return undefined
        }
        if (words[index] === 'run') index++
        const name = words[index]
        // A name such as `watch` or `export` is a script's, not the program or shell word the guard does not read. A bare
        // `yarn run env` stays whole: with no script of that name yarn prints its environment itself.
        if (manager === 'yarn' && name === 'env' && index === words.length - 1) return undefined
        // bun runs a word that names a file as that script.
        if (manager === 'bun' && /[./]/.test(name ?? '')) return undefined
        if (name === undefined || name.startsWith('-') || args[index]!.dynamic || [manager === 'yarn' ? yarnCommands : bunCommands, dynamicExecutables, reserved, SHELL_BUILTINS].some(names => names.has(name))) return undefined
    } else if (spelling === undefined) {
        const verbs = launcherVerbs.get(manager)
        if (!verbs) return undefined
        const verb = words.slice(index).find((word) => verbs.has(word))
        if (words[index]?.startsWith('-') && verb) refuse(`${manager} options before its ${verb} subcommand can change the directory or the program it runs. Write \`${manager} ${verb}\` first, or run the program itself.`)
        spelling = [`${manager} ${words[index]} ${words[index + 1]}`, `${manager} ${words[index]}`].find((candidate) => Object.hasOwn(launchers, candidate))
        if (spelling === undefined) return undefined
        index += spelling.split(' ').length - 1
    }
    const name = spelling ?? manager
    const launcher: Launcher = spelling === undefined ? {} : launchers[spelling]!
    const sources: string[] = []
    let separated = false
    while (words[index]?.startsWith('-')) {
        const option = words[index++]!
        if (option === '--') { separated = true; break }
        const [flag, attached] = option.split(/=(.*)/s)
        if (launcher.values?.includes(flag!)) {
            const value = attached ?? words[index++]
            if (value === undefined) refuse(`Missing ${name} ${flag} value.`)
            sources.push(value)
        } else if (!launcher.plain?.includes(option)) {
            const known = [...launcher.plain ?? [], ...launcher.values ?? []]
            refuse(`Unsupported ${name} option ${shown(option)}: the guard reads ${name} only with ${known.length ? known.join(', ') : 'no options'} before the program it runs. Run the program itself.`)
        }
    }
    const command = args[index]
    if (command === undefined) return undefined
    const hidden = args.slice(at + 1, index).find((token) => token.dynamic || token.status)
    if (hidden) refuse(`${name} option ${shown(hidden.value)} holds an expansion the guard cannot see. Write it out.`)
    if (movedTo !== undefined && climbsOutOfName(movedTo)) refuse(`${name} --cwd ${shown(movedTo)} climbs out of a named directory with .., which resolves from wherever a link there leads. Write the directory without it.`)
    // A program named through an expansion is refused where the executable is read.
    if (command.dynamic) return { index }
    if (posix.basename(command.value.replace(/(.)@[^/]*$/, '$1')) === 'cockpit') return undefined
    for (const source of [command.value, ...sources]) if (REMOTE_SOURCE.test(source) || launcher.fetches && /^[^@./][^/]*\/[^/]/.test(source)) fetchedSource(source)
    // yarn and pnpm's shell mode run the program's name as shell code.
    if (/[^\w@%+=:,./^~-]/.test(command.value)) refuse(`${name} runs ${shown(command.value)}, which holds shell syntax the guard does not read as a program name. Run the command itself.`)
    // npm takes an option anywhere before its `--`, so only one between the program and that `--` is ambiguous.
    const after = words.slice(index + 1)
    const separator = launcher.separatesAfter && !separated && after.includes('--') ? index + 1 + after.indexOf('--') : undefined
    if (launcher.anywhere && !separated && words.slice(index + 1, separator).some((word) => word.startsWith('-'))) {
        refuse(`${name} reads an option anywhere before \`--\`, so the guard cannot tell its options from the program's. Write \`${name} -- ${command.value} …\`.`)
    }
    return { index, ...separator === undefined ? {} : { dropped: separator }, ...movedTo === undefined ? {} : { directory: movedTo } }
}

/** Why git refuses here: these run a shell command from the top of the working tree or in each submodule, not where git runs. */
function gitShellRefusal(argv: readonly string[]): string | undefined {
    let at = 0
    while (argv[at]?.startsWith('-')) at += gitValueOptions.has(argv[at]!) ? 2 : 1
    const [verb, ...rest] = argv.slice(at)
    const options = rest.includes('--') ? rest.slice(0, rest.indexOf('--')) : rest
    // git accepts a long option by any unique prefix, and a short one bundled after others.
    if (verb === 'rebase' && options.some((word) => /^--ex(?:ec?)?(?:=|$)/.test(word) || /^-[^-]*x/.test(word))) {
        return 'git rebase --exec runs its command with a shell from the top of the working tree after each commit, which the guard does not follow. Rebase without --exec, then run the command yourself.'
    }
    if (verb === 'bisect' && rest[0] === 'run') {
        return 'git bisect run runs its command from the top of the working tree at each step, which the guard does not follow. Run the command yourself on a commit you choose: `git worktree add --detach <directory> <commit>`.'
    }
    if (verb === 'submodule' && rest.includes('foreach')) {
        return 'git submodule foreach runs its command with a shell inside each submodule, which the guard does not follow. Run it in each submodule with git -C <path>, or cd ./<path> && <command>.'
    }
    return undefined
}

/** Whether a command leaves every directory where it is, so a `cd` after it finds what is there now. */
function keepsDirectories({ executable, argv, wrapped }: ParsedInvocation): boolean {
    if (executable === null) return true
    if (wrapped) return false
    if (executable !== 'git') return ['echo', 'printf', 'pwd', 'date', 'sleep', 'true', 'test', '[', 'ls', 'cat', 'head', 'tail', 'wc', 'grep', 'rg', 'cut', 'sort', 'uniq'].includes(executable)
    const verb = argv.find((word, at) => !word.startsWith('-') && argv[at - 1] !== '-C')
    return verb !== undefined && ['status', 'log', 'show', 'diff', 'fetch', 'rev-parse', 'ls-files', 'add', 'commit'].includes(verb)
}

// What the whole command does beside its invocations: a job in the background, or a loop.
interface Seen { background: boolean; loop: boolean; /** A command so far may remove or replace a directory. */ directories?: true; fetchedValue?: true; cdByName?: true }
// A word that sets a variable before the command it precedes, as `NAME=value cmd`, `NAME+=value cmd` or `NAME[0]=value cmd`.
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(?:\[.*?\])?\+?=/s
// env takes every word holding `=` as one, whatever the name.
const ENV_ASSIGNMENT = /^[^=]+=/
/** The variable an assignment sets, without the `+` or index before its `=`. */
export const assignedName = (assignment: string): string => /^[A-Za-z_]\w*(?=(?:\[.*?\])?\+?=)/s.exec(assignment)?.[0] ?? assignment.slice(0, assignment.indexOf('='))
/**
 * The plain variables of the shell the commands run in whose value the text shows: each was last set by `NAME=value` on
 * its own, with a value that is literal or built from other held ones. `untraceable` once a command may set a variable
 * the text does not show, as `read`, `declare -n`, `eval`, a sourced file or a hook function can under any spelling.
 */
interface Variables { readonly held: Map<string, string>; untraceable: boolean
    /** Names held only until the and-or list ends, since the assignment ran only if the command before it succeeded. */
    readonly gated: Set<string> }
interface Context { readonly options: GuardParseOptions; readonly definitions: Set<string>; readonly depth: number; readonly seen: Seen; readonly variables?: Variables
    /** The call sets or names CDPATH, or a shell option that changes cd, so a cd by name may go anywhere. */
    readonly cdSteered?: true }
// Names the shell itself sets as commands run, whatever the list assigned them.
// They include zsh's names tied to another, as `path` is to PATH, and the ones it reads as numbers.
const SHELL_SET = /^(?:_|REPLY|OPTARG|OPTIND|MAPFILE|BASH_\w*|PWD|OLDPWD|IFS|HOME|RANDOM|SECONDS|LINENO|COLUMNS|LINES|SHLVL|E?[UG]ID|reply|match|MATCH|path|cdpath|fpath|mailpath|manpath|module_path|psvar|watch|argv|status|pipestatus)$/

/** What `${NAME% *}` and its like do to a value: the operator, and the text after it, which holds no expansion. */
interface PlainChange { readonly operator: string; readonly text: string }
/** `value` as bash and zsh both change it, or undefined for a form they may read differently. */
function changedValue(value: string, { operator, text }: PlainChange): string | undefined {
    if (operator.endsWith('+')) return text
    const [pattern, ...rest] = operator.startsWith('/') ? text.split('/') : [text]
    const replacement = rest.join('/')
    // `/#` and `/%` anchor, bash expands `&` in a replacement, and many wildcards cost more than a path is worth.
    if (!pattern || operator.startsWith('/') && (/^[#%]/.test(pattern) || replacement.includes('&')) || pattern.split('*').length > 3) return undefined
    const source = pattern.replace(/[\\^$.|+()[\]{}]/g, '\\$&').replace(/\*/g, '[^]*').replace(/\?/g, '[^]')
    if (operator.startsWith('/')) return value.replace(new RegExp(source, operator === '//' ? 'g' : ''), () => replacement)
    const whole = new RegExp(`^(?:${source})$`)
    const front = operator.startsWith('#')
    // One sign takes the shortest match off, two the longest.
    const lengths = Array.from({ length: value.length + 1 }, (_, length) => operator.length === 1 ? length : value.length - length)
    const matched = lengths.find(length => whole.test(front ? value.slice(0, length) : value.slice(value.length - length)))
    return matched === undefined ? value : front ? value.slice(matched) : value.slice(0, value.length - matched)
}

/**
 * The word `target` stands for where every expansion in it is a plain `$NAME` or `${NAME}`, or trims one, whose value the call shows:
 * the path is then judged as if it were written out. Undefined where the word would pass the limit one word may reach.
 */
function heldWord(target: Token, context: Context): string | undefined {
    const { variables } = context
    if (!variables || variables.untraceable || target.status || target.braced || target.evaluates || target.substitutions || !target.references) return undefined
    let value = ''
    let from = 0
    for (const { at, end, name, quoted, change } of [...target.references, { at: target.value.length, end: target.value.length, name: undefined, quoted: true, change: undefined }]) {
        // The text between holds no glob, tilde or `$` the shell was given quoted.
        const literal = target.value.slice(from, at)
        if (!/^[\w.@+%,:=/-]*$/.test(literal)) return undefined
        const set = name === undefined ? '' : SHELL_SET.test(name) ? undefined : variables.held.get(name)
        const held = set && change ? changedValue(set, change) : set
        // Unquoted, a value is split on whitespace and globbed, and an empty one drops the word.
        if (held === undefined || name !== undefined && (!held || !quoted && /[\s*?[\]{}~]/.test(held))) return undefined
        value += literal + held
        if (Buffer.byteLength(value) > GUARD_INPUT_LIMITS.wordBytes) return undefined
        from = end
    }
    return value
}

/** `tokens` with each argument and redirect target the call's own assignments decide written out. */
function writtenOut(tokens: readonly Token[], context: Context): Token[] {
    if (!context.variables?.held.size || context.variables.untraceable) return [...tokens]
    // An assignment on the command itself may run before its redirect, and bash's `{NAME}>` sets NAME to a descriptor.
    const reassigns = tokens.some(token => token.kind === 'word' && (ASSIGNMENT.test(token.value) || /^\{\w+\}$/.test(token.value)))
    let program = false
    return tokens.map((token, at) => {
        if (token.kind !== 'word') return token
        const redirected = tokens[at - 1]?.kind === 'op' && redirects.has(tokens[at - 1]!.value)
        const first = !redirected && !program && !ASSIGNMENT.test(token.value)
        if (first) program = true
        // The program's own name stays as spelled: one an expansion chooses is refused as such.
        if (!token.dynamic || first || redirected && reassigns || ['<<', '<<-'].includes(tokens[at - 1]?.value ?? '')) return token
        const value = heldWord(token, context)
        return value === undefined ? token : { ...token, value, dynamic: false }
    })
}

/** An assignment word with a leading tilde in its value written out, as bash and zsh expand it there. */
function assignmentWord(token: Token, options: GuardParseOptions): Token {
    const at = token.value.indexOf('=')
    const raw = token.value.slice(at + 1)
    const user = !token.quoted && token.dynamic && options.home !== undefined && raw.startsWith('~') ? tildeUser(raw.slice(1)) : undefined
    const rest = user === undefined ? '' : raw.slice(1 + user.length)
    return user === undefined || /[$`*?[~]/.test(rest) ? token : { ...token, value: `${token.value.slice(0, at + 1)}${tildeHome(options.home!, user)}${rest}`, dynamic: false }
}

/** The variables as a subshell, substitution or branch starts with them: what it sets does not reach the shell around it unseen. */
const forked = (variables: Variables | undefined): Variables | undefined =>
    variables && { held: new Map(variables.held), untraceable: variables.untraceable, gated: new Set() }

/** Take every name a compound command's text may set out of `variables`: a later pass or a branch not taken leaves it unknown. */
function forgetAssigned(tokens: readonly Token[], variables: Variables): void {
    let start = true
    for (const [at, token] of tokens.entries()) {
        if (token.kind === 'op') start ||= !redirects.has(token.value)
        if (token.kind !== 'word') continue
        const end = tokens.findIndex((item, index) => index > at && item.kind !== 'word')
        const rest = tokens.slice(at + 1, end < 0 ? undefined : end)
        if (ASSIGNMENT.test(token.value)) {
            variables.held.delete(assignedName(token.value))
            // How an unquoted value splits changes with IFS; `IFS= read` sets it for `read` alone.
            if (token.value.startsWith('IFS=') && start && rest.every(item => ASSIGNMENT.test(item.value))) variables.untraceable = true
        } else if (start && token.value === 'for') { variables.held.delete(rest[0]?.value ?? ''); start = false }
        // A wrapper, with its options, or a reserved word is followed by the command it runs.
        else if (start && !reserved.has(token.value) && token.value !== 'builtin' && !wrappers.has(token.value) && !token.value.startsWith('-')) {
            start = false
            if (token.value === 'read' && !rest.some(item => item.dynamic)) rest.forEach(item => variables.held.delete(item.value))
            else if (token.dynamic || SHELL_BUILTINS.has(token.value) && !LEAVES_VARIABLES.has(token.value)
                && !(token.value === 'printf' && !rest.some(item => item.dynamic || /^-[^-]*v/.test(item.value)))) variables.untraceable = true
        }
    }
}
/** The same for a whole compound command, part by part, so the first word of each part is read as the command it is. */
function forgetCompound(compound: Compound, variables: Variables): void {
    if (compound.kind === 'for') variables.held.delete(compound.name)
    for (const part of compound.kind === 'if' ? compound.parts : compound.kind === 'while' ? [compound.condition, compound.body] : [compound.body]) forgetAssigned(part, variables)
}

/**
 * What a command that ran leaves in `variables`. `current` is its words, or the compound command, and `items` what it was
 * parsed to. `sure` is false where the shell may have skipped it or run it in a subshell; `gated` where it ran only
 * if the command before it succeeded.
 */
function recordVariables(variables: Variables, current: readonly Token[] | Compound, tokens: readonly Token[], items: readonly ParsedInvocation[],
    context: Context, { sure, gated }: { sure: boolean; gated: boolean }): void {
    // `${NAME:=value}` sets NAME wherever it stands, bash's `{NAME}>` a descriptor, and a hook function anything at any time.
    if (context.definitions.size || tokens.some(token => token.kind === 'word' && (/\$\{\w+:?=/.test(token.value) || /^\{\w+\}$/.test(token.value)
        || /^\w+(?:\[.*\])?\+=|^\w+\[.*\]=/s.test(token.value)))) { variables.untraceable = true; return }
    if ('kind' in current) { forgetCompound(current, variables); return }
    // `time NAME=value` assigns in this shell too, so a word of that shape is never taken as harmless.
    const forget = () => current.forEach((token) => { if (token.kind === 'word' && ASSIGNMENT.test(token.value)) variables.held.delete(assignedName(token.value)) })
    const words = current.filter(token => token.kind !== 'comment')
    const exported = words[0]?.value === 'export' && words.length > 1
    const assigning = exported ? words.slice(1) : words
    if (assigning.length && assigning.every(token => token.kind === 'word' && (ASSIGNMENT.test(token.value) || exported && /^[A-Za-z_]\w*$/.test(token.value) && !token.dynamic))) {
        // Plain assignments run left to right; `export` expands every argument before it sets one.
        const before = exported ? { ...variables, held: new Map(variables.held) } : variables
        for (const token of assigning) {
            const at = token.value.indexOf('=')
            if (at < 0) continue
            const name = token.value.slice(0, at)
            const written = assignmentWord(token, context.options)
            const value = written.dynamic || written.status || written.braced || written.substitutions ? heldWord(written, { ...context, variables: before }) : written.value
            if (name === 'IFS') variables.untraceable = true
            if (sure && value !== undefined) { variables.held.set(name, value.slice(at + 1)); if (gated) variables.gated.add(name) } else variables.held.delete(name)
        }
        return
    }
    forget()
    for (const item of items) {
        if (!setsShellState(item) || LEAVES_VARIABLES.has(item.executable!)) continue
        // `set -euo pipefail` names no variable, and `read` with plain names sets only those.
        if (item.executable === 'set' && item.argv.every(arg => /^[-+][a-z]+$/.test(arg) || ['pipefail', 'errexit', 'nounset', 'xtrace'].includes(arg))) continue
        if (item.executable === 'read' && !item.dynamic && item.argv.every(arg => /^(?:-r|[A-Za-z_]\w*)$/.test(arg))) { item.argv.forEach(arg => variables.held.delete(arg)); continue }
        variables.untraceable = true
    }
}

function invocation(written: readonly Token[], cwd: string, context: Context): ParsedInvocation[] {
    const { definitions, options } = context
    const tokens = writtenOut(written, context)
    const words: InvocationWord[] = []
    const redirectPaths: { target: string; write: boolean; truncate: boolean }[] = []
    const args: Token[] = []
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i]
        if (token.kind === 'comment' || token.kind === 'body') {
            words.push({ role: token.kind === 'body' ? 'heredoc-body' : 'comment', value: token.value })
        } else if (token.kind === 'op' && token.value === '<<<') {
            const text = tokens[++i]
            if (text?.kind !== 'word') refuse('Missing here-string text.')
            words.push(word('heredoc-body', text))
        } else if (token.kind === 'descriptor') {
            if (tokens[i + 1]?.kind !== 'op' || !redirects.has(tokens[i + 1].value)) refuse('Descriptor lacks a redirect.')
        } else if (token.kind === 'op' && redirects.has(token.value)) {
            const target = tokens[++i]
            if (!target || target.kind !== 'word' || target.dynamic || target.status || target.braced) {
                refuse('Missing or dynamic redirect target. Write the path out, or set it as `NAME=path` on its own earlier in the call: the guard follows no other variable into a redirect.')
            }
            const { value } = target
            words.push({ role: 'redirect-target', value })
            if (!token.value.startsWith('<<') && !['>&', '<&'].includes(token.value)
                && !(token.value === '<' ? value === '/dev/null' : DEVICE_SINKS.has(value))) {
                redirectPaths.push({ target: path(value), write: token.value !== '<', truncate: token.value === '>' || token.value === '>|' })
            } else if (['>&', '<&'].includes(token.value) && !/^(?:\d+|-)$/.test(value)) refuse('Unsupported descriptor redirect.')
        } else if (token.kind !== 'word') refuse('Unsupported shell operator.')
        else args.push(token)
    }
    // Definitions are data until invoked. Never guess the shell's alias expansion mode.
    if (args[0]?.value === 'alias') {
        for (const item of args.slice(1)) {
            const match = /^([A-Za-z_][A-Za-z0-9_-]*)=(.*)$/s.exec(item.value)
            if (!match || item.dynamic || item.braced) refuse('Unsupported alias definition.')
            definitions.add(foldGuardSpelling(match[1]))
        }
        return [{ executable: null, argv: [], cwd, wrapped: false, words: [...words, ...args.map(({ value }) => ({ role: 'definition' as const, value }))], redirects: redirectPaths }]
    }
    const evaluating = args.find((token) => token.evaluates)
    if (evaluating) evaluationRefusal(evaluating)
    let cursor = 0
    // The program a launcher runs inherits these, the second as words because only env takes such a name.
    const assigned: Token[] = []
    const named: InvocationWord[] = []
    const assignments = (form = ASSIGNMENT) => {
        while (form.test(args[cursor]?.value ?? '')) {
            const token = args[cursor++]
            // Bash and zsh do not brace-expand an assignment, so the expanded words misstate it.
            if (token.braced) refuse(`Unsupported brace expansion in the assignment ${shown(token.value)}. Write the value out.`)
            const at = token.value.indexOf('=')
            const expanded = assignmentWord(token, options)
            // env takes `NAME+` and `NAME[0]` for the name itself, as a shell does not.
            const name = form === ENV_ASSIGNMENT ? token.value.slice(0, at) : assignedName(token.value)
            const setting = { ...word('environment-assignment-value', { ...expanded, value: expanded.value.slice(at + 1) }), name }
            words.push(setting)
            if (assignedName(token.value) === name && /^\w+$/.test(name) && !/^\d/.test(name)) assigned.push(expanded)
            else named.push(setting)
        }
    }
    assignments()
    let wrapped = false
    let detached = false
    // `env` sets or clears variables the program starts with.
    let environment = false
    let clearsEnvironment = false
    // The word in command position, a wrapper's or the program's, is read under its folded name.
    const commandWord = () => {
        const token = args[cursor]
        if (token && !token.dynamic) args[cursor] = { ...token, value: foldGuardProgram(token.value) }
        return args[cursor]
    }
    while (commandWord() && wrappers.has(posix.basename(args[cursor].value)) && !args[cursor].dynamic) {
        // `command -v NAME` and `command -V NAME` only print where a command is.
        if (posix.basename(args[cursor].value) === 'command' && /^-[vV]$/.test(args[cursor + 1]?.value ?? '')
            && args.length > cursor + 2 && args.slice(cursor + 2).every((token) => !token.value.startsWith('-'))) break
        // Bare `arch` prints the architecture, and xcrun with options alone prints a path or version: neither runs a command.
        if (['arch', 'xcrun'].includes(posix.basename(args[cursor].value)) && args.slice(cursor + 1).every((token) => token.value.startsWith('-'))) break
        const wrapper = posix.basename(args[cursor++].value)
        wrapped = true
        if (wrapper === 'env' || wrapper === 'arch') environment = true
        if (wrapper === 'nohup' || wrapper === 'setsid') { context.seen.background = true; detached = true }
        const take = () => {
            const token = args[cursor++]
            if (!token) refuse(`Missing ${wrapper} operand.`)
            if (token.dynamic) refuse(`${wrapper} option ${shown(token.value)} holds an expansion the guard cannot see. Write it out.`)
            words.push({ role: 'wrapper-option-value', value: token.value })
            return token
        }
        while (args[cursor]?.value.startsWith('-')) {
            const optionToken = take()
            const option = optionToken.value
            if (option === '--') break
            let [flag, attached] = option.split(/=(.*)/s)
            const valueFlags = wrapper === 'timeout' ? ['-s', '--signal', '-k', '--kill-after']
                : wrapper === 'nice' ? ['-n', '--adjustment']
                : wrapper === 'env' ? ['-C', '--chdir', '-u', '--unset']
                : wrapper === 'exec' ? ['-a']
                : wrapper === 'caffeinate' ? ['-t', '-w']
                : wrapper === 'stdbuf' ? ['-i', '-o', '-e', '--input', '--output', '--error']
                : wrapper === 'ionice' ? ['-c', '-n', '--class', '--classdata']
                : wrapper === 'arch' ? ['-arch', '-d', '-e']
                : wrapper === 'xcrun' ? ['-sdk', '--sdk', '-toolchain', '--toolchain']
                : wrapper === 'xargs' ? ['-n', '-L', '-P', '-s', '-d', '-E', '--max-args', '--max-lines', '--max-procs', '--max-chars', '--delimiter', '--eof'] : []
            const plainFlags = wrapper === 'timeout' ? ['--foreground', '--preserve-status', '-v', '--verbose']
                : wrapper === 'env' ? ['-i', '--ignore-environment', '-']
                : wrapper === 'setsid' ? ['-f', '--fork', '-w', '--wait']
                : wrapper === 'command' || wrapper === 'time' ? ['-p'] : wrapper === 'exec' ? ['-c', '-l']
                : wrapper === 'caffeinate' ? ['-d', '-i', '-m', '-s', '-u']
                : wrapper === 'ionice' ? ['-t', '--ignore']
                : wrapper === 'arch' ? [...ARCH_NAMES, '-c', '-h']
                : wrapper === 'xcrun' ? ['-l', '--log', '-v', '--verbose', '-n', '--no-cache', '-k', '--kill-cache', '-r', '--run', '-f', '--find']
                : wrapper === 'xargs' ? ['-0', '--null', '-r', '--no-run-if-empty', '-t', '--verbose', '-x', '--exit', '-o', '--open-tty', '-p', '--interactive'] : []
            // As getopt reads them: a short option's value may be attached (`-oL`), and plain short flags may be grouped (`-dims`).
            // arch's and xcrun's single-dash words are whole options, never letters run together.
            const whole = wrapper === 'arch' || wrapper === 'xcrun'
            if (!whole && attached === undefined && /^-[^-]./.test(flag) && valueFlags.includes(flag.slice(0, 2))) [flag, attached] = [flag.slice(0, 2), flag.slice(2)]
            const grouped = !whole && attached === undefined && /^-[^-]{2,}$/.test(flag) && [...flag.slice(1)].every((letter) => plainFlags.includes(`-${letter}`))
            if (attached === undefined && (wrapper === 'env' && ['-i', '--ignore-environment', '-'].includes(flag) || grouped && wrapper === 'env' && flag.includes('i')
                || wrapper === 'exec' && (flag === '-c' || grouped && flag.includes('c')) || wrapper === 'arch' && flag === '-c')) clearsEnvironment = true
            if (valueFlags.includes(flag)) {
                const valueToken = attached === undefined ? take() : optionToken
                const value = attached === undefined ? valueToken.value : attached
                if (!value) refuse(`Empty ${wrapper} option value.`)
                if (wrapper === 'env' && ['-C', '--chdir'].includes(flag)) {
                    // Every path the command names resolves from this directory, so it must be known.
                    if (valueToken.status) refuse(`env ${flag} holding $? runs the command in a directory the guard cannot see. Write the directory out.`)
                    // env changes directory as the system does, resolving `..` from where a link leads.
                    if (climbsOutOfName(value)) refuse(`env ${flag} ${shown(value)} climbs out of a named directory with .., which resolves from wherever a link there leads. Write the directory without it.`)
                    cwd = path(posix.resolve(cwd, value))
                }
                // arch -e sets a variable the program starts with, as an assignment before it does.
                if (wrapper === 'arch' && flag === '-e' && value.indexOf('=') > 0) {
                    words.push({ role: 'environment-assignment-value', value: value.slice(value.indexOf('=') + 1), name: value.slice(0, value.indexOf('=')) })
                }
            } else if (!(attached === undefined && (plainFlags.includes(flag) || grouped || wrapper === 'nice' && /^-\d+$/.test(flag)))) {
                refuse(wrapper === 'command'
                    ? 'command is parsed only as `command -v NAME` or `command -V NAME`, which print where a command is, and as `command [-p] <command>`. Run the command itself.'
                    : wrapper === 'xargs' ? XARGS_REFUSAL : `Unsupported ${wrapper} option.`)
            }
        }
        if (wrapper === 'timeout' && !/^\d+(?:\.\d+)?[smhd]?$/.test(take().value)) refuse('Invalid timeout duration.')
        // The time reserved word (bash, zsh) and zsh's nocorrect read assignments before the command as env does;
        // measured: every other wrapper here runs `X=1` as the program.
        if (wrapper === 'env' || wrapper === 'time' || wrapper === 'nocorrect') assignments(wrapper === 'env' ? ENV_ASSIGNMENT : ASSIGNMENT)
        if (cursor >= args.length) {
            if (wrapper === 'env') forbid('env without a command prints the whole environment, which can hold credentials. Print one named variable that holds no secret instead, such as printenv PATH.')
            refuse(`Missing ${wrapper} executable.`)
        }
        if (wrapper === 'xargs') {
            const input: Token = { kind: 'word', value: XARGS_INPUT, quoted: false, dynamic: true, status: false }
            args.push(input)
        }
    }
    const executableToken = args[cursor]
    const executable = executableToken?.value ?? null
    let nested: ParsedInvocation[] = []
    // The launcher stays an invocation of its own, so a rule naming its spelling still applies, and the program it runs
    // follows it as a wrapped invocation carrying the launcher's words, as a `sh -c` string's commands do.
    const launched = executableToken && !executableToken.dynamic ? launchedCommand(args, cursor) : undefined
    if (launched !== undefined) {
        const [first, ...operands] = args.slice(launched.index).filter((_, at) => launched.index + at !== launched.dropped)
        const [program, ...rest] = invocation([...assigned, { ...first!, value: launched.program ?? first!.value }, ...operands],
            launched.directory === undefined ? cwd : path(posix.resolve(cwd, launched.directory)), context)
        const launcherWords = args.slice(cursor + 1, launched.index).map((token) => ({ role: 'wrapper-option-value' as const, value: token.value }))
        nested = [{ ...program!, wrapped: true, words: [...launcherWords, ...named, ...program!.words],
            ...named.some(({ dynamic }) => dynamic) ? { dynamic: true as const } : {} }, ...rest]
    }
    if (executable !== null) {
        if (executableToken!.dynamic) refuse(`${shown(executable)} chooses the program to run through an expansion the guard cannot see. Write the program name out.`)
        if (!executable || executableToken!.status || definitions.has(executable)) refuse('Unsupported executable or defined command invocation.')
        if (directoryChangers.has(executable)) refuse(CD_REFUSAL)
        const name = posix.basename(executable)
        if (privileged.has(name) || name === 'osascript' && args.slice(cursor + 1).some((token) => /administrator\s+privileges/i.test(token.value))) forbid(`${shown(executable)} runs a command with another user's privileges. Privilege escalation is a person's action: ask them to run it in their own terminal.`)
        // The string runs in a child shell: its commands are judged as these are, and its `cd` moves only that shell.
        // A child shell reads its own start-up files, and a tmux one the server's environment, so the hook's CDPATH is not its.
        const childShell = (text: string, directory: string) => parseShell(text, directory, { ...context, options: { ...context.options, cdpath: undefined }, depth: context.depth + 1, variables: undefined })
            .map((item) => ({ ...item, wrapped: true }))
        // An assignment on the program is in the environment of every command its string runs, as one on a launcher is in its program's.
        const inherited = words.filter((item) => item.role === 'environment-assignment-value')
        const inheriting = (items: ParsedInvocation[]) => items.map((item) => item.executable === null || !inherited.length ? item
            : { ...item, words: [...inherited, ...item.words], ...inherited.some((assignment) => assignment.dynamic) ? { dynamic: true as const } : {} })
        if (scriptShells.has(name)) {
            const [first, script, ...rest] = args.slice(cursor + 1)
            if (first?.value === '-c') {
                if (!script || rest.length || script.dynamic || script.status) refuse(`${shown(executable)} -c is parsed only with one literal command string and nothing after it. Write the string in single quotes, or run the command itself.`)
                nested = inheriting(childShell(script.value, cwd))
            } else if (first?.value === '-n' && script && !rest.length && !script.dynamic && !script.status && !/^[-+]/.test(script.value)) {
                // `bash -n FILE` checks the file's syntax and runs nothing in it, so the file is an argument like any other.
            } else if (!first || /^[-+]/.test(first.value) || first.dynamic) {
                refuse(`${shown(executable)} is parsed only as \`${name} SCRIPT [ARGUMENTS]\` or \`${name} -c '<command>'\` with a literal command string: with no script it runs whatever it reads. Run the command itself.`)
            }
        }
        const gitRefusal = name === 'git' ? gitShellRefusal(args.slice(cursor + 1).map((token) => token.value)) : undefined
        if (gitRefusal) refuse(gitRefusal)
        const remote = name === 'deno' ? args.slice(cursor + 1).find((token) => !token.value.startsWith('-') && REMOTE_SOURCE.test(token.value)) : undefined
        if (remote) fetchedSource(remote.value)
        if (subscriptEvaluators.has(name) && args.slice(cursor + 1).some((token) => /\[.*[$`]/s.test(outsideSubstitutions(token)))) {
            refuse(`${shown(executable)} evaluates an array subscript as arithmetic, which runs any command substitution in it. Write the index as a number.`)
        }
        // A tmux session, window or pane runs its one command string through a shell, and a detached screen runs its
        // command line, after the call returns: each is judged as `sh -c` text or a launched command, in the background.
        // Both read their configuration and socket from the environment, so one started with any change to it asks.
        const changed = assigned.length > 0 || environment
        const session = changed ? undefined : name === 'tmux' ? tmuxSessionCommand(args.slice(cursor + 1), cwd)
            : name === 'screen' ? detachedScreenCommand(args.slice(cursor + 1)) : undefined
        if (session) {
            context.seen.background = true
            const started = 'text' in session ? session.text ? childShell(session.text, session.cwd) : []
                : (([program, ...rest]) => [{ ...program!, wrapped: true }, ...rest])(invocation(session.command, cwd, context))
            nested = started.map((item) => ({ ...item, background: true as const }))
        }
        const built = `${shown(executable)} runs a command or script built from its arguments, which the guard does not parse. Run the command itself.`
        if (!session && launchesShellText(name, args.slice(cursor + 1).map((token) => token.value))) throw new OutlivingShell(built)
        const sshCommands = Object.hasOwn(SSH_VALUES, name) ? sshLocalCommands(name, args.slice(cursor + 1)) : []
        if (dynamicExecutables.has(name) || runsUnreadCommand(name, args.slice(cursor + 1).map((token) => token.value)) || !sshCommands) refuse(built)
        if (sshCommands.length) nested = inheriting(sshCommands.flatMap((text) => childShell(text, cwd)))
        if (reserved.has(executable)) refuse(`Shell control flow (${executable}) is not parsed by the guard. Run each command on its own.`)
        words.push({ role: 'executable', value: executable })
        cursor++
    }
    const operands = args.slice(cursor)
    const ownWords = launched === undefined ? undefined : launched.index - cursor
    words.push(...operands.map((token) => word('argument', token)))
    return [{ executable, argv: operands.map(({ value }) => value), cwd, wrapped, words, redirects: redirectPaths,
        ...args.some((token) => token.status) ? { expandsStatus: true as const } : {},
        ...words.some((item) => item.dynamic) ? { dynamic: true as const } : {}, ...detached ? { background: true as const } : {},
        ...clearsEnvironment ? { clearsEnvironment: true as const } : {}, ...ownWords === undefined ? {} : { ownWords } },
    ...detached ? nested.map((item) => ({ ...item, background: true as const })) : nested]
}

/**
 * Whether `..` follows a named component, as in `a/../b`. The system resolves such a `..` from where
 * a link named `a` leads, which the spelling cannot show; only a leading `..` leaves a directory the
 * guard has already inspected as the working directory.
 */
function climbsOutOfName(directory: string): boolean {
    return directory.split('/').some((name, index, names) => name === '..' && names.slice(0, index).some((before) => !['', '.', '..'].includes(before)))
}

/** The directory a command that is exactly `cd <dir>` moves to, as written, from each of `directories`, or undefined for any other command. */
function changedDirectory(tokens: readonly Token[], context: Context, directories: readonly string[]): string | undefined {
    if (tokens[0]?.kind !== 'word' || tokens[0].value !== 'cd' || context.definitions.has('cd')) return undefined
    const operands = tokens.slice(1).filter((token) => token.kind !== 'comment')
    if (operands[0]?.kind === 'word' && operands[0].value === '--') operands.shift()
    // A substitution in the directory runs a command that the cd alone would hide.
    const target = operands.length === 1 && operands[0]!.kind === 'word' && !operands[0]!.dynamic && !operands[0]!.status && !operands[0]!.substitutions ? operands[0]!.value : undefined
    // Both shells search CDPATH before the working directory for any other relative spelling; an empty one leaves only the working directory.
    // `cd -` goes to OLDPWD, and `-P`, `-L` and zsh's `+N` and `-N` are options or stack entries, never a directory.
    if (target === undefined || /^[-+]/.test(target)) refuse(CD_REFUSAL)
    // Agents write `cd sub/dir` and `cd sub` constantly. With CDPATH unseen but not set by the call, a path of names that
    // starts with no dot is judged as the directory below; the evaluator holds it to one that exists there and whose
    // names reach no credential store from the home directory, which is where a CDPATH entry could send it instead.
    // What it reads after the cd holds a single name to the same climb, expansion and trailing-run checks as several.
    // A name such as `.worktrees/topic` that enters another of the agent's checkouts from here is read the same way, since a
    // CDPATH entry holding the same path would send it elsewhere.
    const inside = (path: string, root: string) => path === root || path.startsWith(`${root}/`)
    const enters = !context.cdSteered && directories.length > 0 && directories.every((from) => context.options.checkouts?.some((checkout) => !inside(from, checkout) && inside(posix.resolve(from, target), checkout)))
    const byName = context.options.cdpath === undefined && !context.cdSteered && (enters || !target.startsWith('.'))
    const explicit = /^(?:\/|\.\.?(?:\/|$))/.test(target)
    if (context.options.cdpath !== '' && !explicit && !byName) refuse(CD_REFUSAL)
    // Both shells resolve `cd` by spelling unless set to follow links (`set -P`, zsh's chase_links),
    // which the guard cannot see, as it cannot see CDPATH.
    if (climbsOutOfName(target)) refuse(`${CD_REFUSAL} A .. after a directory name is not: a shell set to follow links resolves it from wherever a link there leads.`)
    // With CDPATH known to be empty, and not set by the call, no CDPATH entry can send a relative name to the home
    // directory, so it is not marked as one; the evaluator still holds a name that exists nowhere below the working
    // directory, where a `cd` the person's shell redefines, as zoxide's does, may take it anywhere.
    if (!explicit && context.options.cdpath !== '') context.seen.cdByName = true
    return target
}

/**
 * A compound command the guard reads whole: a `for` loop, its BODY judged with `$NAME` as a dynamic word; a `while` or
 * `until` loop, its condition and BODY judged as the commands they are; an `if`, each condition and branch judged
 * as the commands they are; or a subshell `( … )`. `redirects` are the
 * redirect tokens after it, which apply to every command inside.
 */
type Compound = (
    | { readonly kind: 'for'; readonly name: string; readonly items: readonly Token[]; readonly body: Token[] }
    | { readonly kind: 'while'; readonly condition: Token[]; readonly body: Token[] }
    | { readonly kind: 'subshell'; readonly body: Token[] }
    | { readonly kind: 'if'; readonly parts: readonly Token[][] }
) & { readonly redirects: Token[] }
const keyword = (tokens: readonly Token[], index: number, value: string) => tokens[index]?.kind === 'word' && tokens[index]!.value === value && !tokens[index]!.quoted
/** Where a command starts: at `start`, or after a separator or brace. */
const commandStart = (tokens: readonly Token[], index: number, start: number) => index === start
    || tokens[index - 1]!.kind === 'op' && [...separators, '{', '}'].includes(tokens[index - 1]!.value)

/** The loop body from `start`, just after its `do`, to the `done` that closes it. */
function loopBody(tokens: readonly Token[], start: number, refusal: string): { body: Token[]; end: number } {
    // `do` and `done` count only where a command starts, as `echo done` shows.
    for (let depth = 0, index = start; index < tokens.length; index++) {
        if (commandStart(tokens, index, start) && keyword(tokens, index, 'do')) depth++
        if (commandStart(tokens, index, start) && keyword(tokens, index, 'done') && !depth--) return { body: tokens.slice(start, index), end: index }
    }
    refuse(refusal)
}

function readLoop(tokens: readonly Token[], at: number): { compound: Compound; end: number } {
    const name = tokens[at + 1]
    if (name?.kind !== 'word' || name.quoted || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name.value) || !keyword(tokens, at + 2, 'in')) refuse(LOOP_REFUSAL)
    let index = at + 3
    const items: Token[] = []
    while (tokens[index]?.kind === 'word') items.push(tokens[index++]!)
    if (tokens[index]?.kind !== 'op' || ![';', '\n'].includes(tokens[index]!.value)) refuse(LOOP_REFUSAL)
    while (tokens[++index]?.kind === 'op' && tokens[index]!.value === '\n');
    if (!keyword(tokens, index, 'do')) refuse(LOOP_REFUSAL)
    const { body, end } = loopBody(tokens, index + 1, 'Unterminated for loop.')
    return { compound: { kind: 'for', name: name.value, items, body, redirects: [] }, end }
}

function readWhile(tokens: readonly Token[], at: number): { compound: Compound; end: number } {
    const start = at + 1
    let index = start
    // The condition ends at the first `do` where a command starts; a loop inside the condition is not read.
    for (; index < tokens.length && !(commandStart(tokens, index, start) && keyword(tokens, index, 'do')); index++) {
        if (commandStart(tokens, index, start) && ['for', 'while', 'until', 'do', 'done'].some((word) => keyword(tokens, index, word))) refuse(WHILE_REFUSAL)
    }
    const condition = tokens.slice(start, index)
    if (index === tokens.length || !condition.some((token) => token.kind === 'word')) refuse(WHILE_REFUSAL)
    const { body, end } = loopBody(tokens, index + 1, 'Unterminated while loop.')
    return { compound: { kind: 'while', condition, body, redirects: [] }, end }
}

const IF_REFUSAL = 'An if is parsed only as `if COMMANDS; then COMMANDS; [elif COMMANDS; then COMMANDS;] [else COMMANDS;] fi`, followed by redirects, a separator or the end of the command.'

/** `if` from `at` to the `fi` that closes it: its conditions and branches in order, each holding at least one word. */
function readIf(tokens: readonly Token[], at: number): { compound: Compound; end: number } {
    const parts: Token[][] = []
    let start = at + 1
    // `then` closes a condition; `elif`, `else` and `fi` close a branch, and only `fi` follows `else`.
    let closes = ['then']
    for (let depth = 0, index = start; index < tokens.length; index++) {
        if (!commandStart(tokens, index, start)) continue
        if (keyword(tokens, index, 'if')) { depth++; continue }
        if (depth) { if (keyword(tokens, index, 'fi')) depth--; continue }
        const word = ['then', 'elif', 'else', 'fi'].find(item => keyword(tokens, index, item))
        if (word === undefined) continue
        const part = tokens.slice(start, index)
        if (!closes.includes(word) || !part.some(token => token.kind === 'word')) refuse(IF_REFUSAL)
        parts.push(part)
        if (word === 'fi') return { compound: { kind: 'if', parts, redirects: [] }, end: index }
        closes = word === 'then' ? ['elif', 'else', 'fi'] : word === 'else' ? ['fi'] : ['then']
        start = index + 1
    }
    refuse('Unterminated if.')
}

function readSubshell(tokens: readonly Token[], at: number): { compound: Compound; end: number } {
    for (let depth = 0, index = at + 1; index < tokens.length; index++) {
        const token = tokens[index]!
        if (token.kind === 'op' && token.value === '(') depth++
        if (token.kind === 'op' && token.value === ')' && !depth--) {
            const body = tokens.slice(at + 1, index)
            // `((` opens arithmetic, which the shell evaluates rather than runs.
            if (!body.some((item) => item.kind === 'word') || body[0]!.kind === 'op' && body[0]!.value === '(') refuse(SUBSHELL_REFUSAL)
            return { compound: { kind: 'subshell', body, redirects: [] }, end: index }
        }
    }
    refuse('Unterminated subshell.')
}

/** Every token a compound command holds, for the checks that read a command's words. */
function compoundTokens(compound: Compound): readonly Token[] {
    if (compound.kind === 'if') return [...compound.parts.flat(), ...compound.redirects]
    return [...compound.kind === 'for' ? compound.items : compound.kind === 'while' ? compound.condition : [], ...compound.body, ...compound.redirects]
}

// Builtins that set a variable they are handed by name, which may be HOME or CDPATH when the guard cannot see the name.
const variableSetters = new Set(['export', 'declare', 'typeset', 'readonly', 'local', 'read', 'unset', 'getopts', 'mapfile', 'readarray', 'printf'])
const NAMES_HOME = /(?<!\$\{?)\bHOME\b/
const CHANGES_CD = /cdpath|cdable|shopt|setopt/i

// Enough for the few repositories or files a call names, and few enough to leave room for other commands.
const LOOP_PASS_LIMIT = 8
/**
 * The value `$NAME` holds in each pass of a `for` loop whose words are all literal, so its commands are judged on the paths
 * they reach, or undefined where a word is unseen or the body may set the name itself.
 */
function literalPasses(items: readonly Token[], compound: Extract<Compound, { kind: 'for' }>, context: Context): readonly string[] | undefined {
    if (!context.variables || context.variables.untraceable || SHELL_SET.test(compound.name) || !items.length || items.length > LOOP_PASS_LIMIT) return undefined
    if (items.some((item) => item.kind !== 'word' || item.dynamic || item.status || item.substitutions || !item.value)) return undefined
    if (compound.body.some((token) => token.kind === 'word' && (token.value === 'for' || token.value.startsWith(`${compound.name}=`) || token.value.startsWith(`${compound.name}+=`)))) return undefined
    return items.map((item) => item.value)
}

/** Whether a command in the list hands a variable-setting builtin a word the guard cannot see. */
function setsHiddenName(tokens: readonly Token[]): boolean {
    let command: Token[] = []
    for (const token of [...tokens, undefined]) {
        if (token?.kind === 'word') command.push(token)
        else if (!token || token.kind === 'op' && !redirects.has(token.value)) {
            if (command.some((item) => variableSetters.has(item.value)) && command.some((item) => item.dynamic)) return true
            command = []
        }
    }
    return false
}

function parseShell(command: string, cwd: string, context: Context): ParsedInvocation[] {
    let { options } = context
    // A command that sets or names HOME or CDPATH, or a shell option that changes cd, makes the hook's values wrong for it.
    // The shell reads a name after quote removal, so `export HO''ME=x` sets HOME too, as may a setter handed a variable.
    const tokens = lex(command, { ...options, home: undefined }).tokens
    const hidden = setsHiddenName(tokens)
    const names = (pattern: RegExp) => hidden || pattern.test(command) || tokens.some((token) => token.kind === 'word' && pattern.test(token.value))
    const cdSteered = context.cdSteered || names(CHANGES_CD)
    options = { ...options, ...names(NAMES_HOME) ? { home: undefined } : {}, ...cdSteered ? { cdpath: undefined } : {} }
    return parseTokens(lex(command, options).tokens, cwd, { ...context, options, ...cdSteered ? { cdSteered: true as const } : {},
        ...context.depth === 0 ? { variables: { held: new Map(), untraceable: false, gated: new Set<string>() } } : {} }, true)
}

function parseTokens(tokens: readonly Token[], cwd: string, context: Context, cdAllowed: boolean): ParsedInvocation[] {
    const { definitions, options } = context
    if (context.depth > NESTING_LIMIT) forbid(`Commands nested more than ${NESTING_LIMIT} levels deep are unsupported.`)
    // A child shell and a function body start with variables of their own; a compound command and a substitution read these.
    const deeper = { ...context, depth: context.depth + 1, variables: undefined }
    const inside = (repeated?: Compound) => {
        const variables = forked(context.variables)
        if (repeated && variables) forgetCompound(repeated, variables)
        return { ...deeper, variables }
    }
    const result: ParsedInvocation[] = []
    let current: Token[] = []
    let compound: Compound | undefined
    // Where each open brace group's commands start in `result`, and where the and-or list holding the group starts:
    // the group's own separators end no list outside it.
    const groups: Array<{ readonly start: number; readonly listStart: number }> = []
    // A group just closed, so a separator may follow it; `piped` holds its commands when it feeds a pipeline.
    let closed: { piped?: readonly ParsedInvocation[] } | undefined
    let needsCommand = false
    // The current command follows `!`.
    let negated = false
    // The commands of each function the list defines.
    const functions: Token[][] = []
    // Every directory the shell may be in, each with whether the last command there may have
    // succeeded or failed. `&&` and `||` have equal precedence and group left to right, so a command
    // after one runs only where the status allows it; a command it skips, a `cd` included, leaves
    // directory and status as they were for the rest of the list. Nothing here assumes a command,
    // `cd` included, succeeds.
    type State = { readonly directory: string; readonly ok: boolean }
    let states: readonly State[] = [{ directory: cwd, ok: true }]
    // The operator before the current command: `&&`, `||`, `|`, or undefined where it always runs.
    let gate: string | undefined
    // Where the previous command ran, which is where a pipeline's next stage runs.
    let ran: readonly string[] = [cwd]
    // A list ending in `&` runs in a background subshell, so its cd moves nothing after it.
    let list = states
    // The variables held where that list starts.
    let listHeld = context.variables && new Map(context.variables.held)
    // Where the current and-or list starts in `result`: a list ending in `&` runs all of it in the background.
    let listStart = 0
    // An earlier stage of the current pipeline downloads.
    let fetched = false
    const append = (item: ParsedInvocation) => {
        if (result.length === GUARD_INPUT_LIMITS.invocations) forbid('Guard invocation limit exceeded.')
        if (!keepsDirectories(item)) context.seen.directories = true
        result.push(item)
    }
    // A substitution runs before its command, in the same directory. A download's text that becomes the command, or a
    // word of an interpreter's, is code from the network; held in a value or printed, it is data, unless the call also
    // runs an interpreter or a command named by a value, which the parse checks once the whole call is read.
    const substituted = (items: readonly Token[], directory: string, command = false) => items.flatMap((token) => {
        const parsed = (token.substitutions ?? []).flatMap((text) => parseShell(text, directory, inside()))
        const name = parsed.length === 1 && !parsed[0]!.redirects.length && (items.length === 1 || items.length === 2 && items[0]!.value === 'export')
            ? /^([A-Za-z_]\w*)=/.exec(token.value)?.[1] : undefined
        const inner = name !== undefined && token.value === `${name}=$(${token.substitutions![0]})` ? [{ ...parsed[0]!, capturedAs: name }] : parsed
        if (!inner.some(fetches)) return inner
        const first = items.find((item) => item.kind === 'word' && !ASSIGNMENT.test(item.value))
        if (command && (token === first || items.some((item) => item.kind === 'word' && namesInterpreter(item.value)) && !wordsBringTheirProgram(items))) forbid(FETCHED_CODE)
        context.seen.fetchedValue = true
        return inner
    })
    const stage = (directory: string): ParsedInvocation[] => {
        if (!compound) return [...substituted(current, directory, true), ...invocation(current, directory, context)]
        // Redirects after a compound command apply to every command inside, so they are judged once as a bare redirect.
        const redirected = compound.redirects.length ? [...substituted(compound.redirects, directory), ...invocation(compound.redirects, directory, context)] : []
        if (compound.kind === 'subshell') return [...parseTokens(compound.body, directory, inside(), true), ...redirected]
        // A cd in a branch moves the commands after the if only when that branch runs, so it is refused as in a loop.
        if (compound.kind === 'if') return [...compound.parts.flatMap(part => parseTokens(part, directory, inside(compound), false)), ...redirected]
        // A cd in a loop would move every later pass, so its commands are judged once only without one.
        if (compound.kind === 'while') return [...parseTokens(compound.condition, directory, inside(compound), false), ...parseTokens(compound.body, directory, inside(compound), false), ...redirected]
        const evaluating = compound.items.find((token) => token.evaluates)
        if (evaluating) evaluationRefusal(evaluating)
        // Written out behind the keyword, since the first word of a command is left as spelled.
        const passes = literalPasses(writtenOut([{ kind: 'word', value: 'for' }, ...compound.items], context).slice(1), compound, context)
        const header: ParsedInvocation = { executable: null, argv: [], cwd: directory, wrapped: false, redirects: [],
            words: [{ role: 'definition', value: compound.name }, ...compound.items.map((token) => word('argument', token))],
            ...compound.items.some((token) => token.status) ? { expandsStatus: true as const } : {},
            ...compound.items.some((token) => token.dynamic) ? { dynamic: true as const } : {} }
        const loop = compound
        const body = passes ? passes.flatMap((value) => {
            const pass = inside(loop)
            pass.variables!.held.set(loop.name, value)
            return parseTokens(loop.body, directory, pass, false)
        }) : parseTokens(loop.body, directory, inside(loop), false)
        return [...substituted(loop.items, directory), header, ...body, ...redirected]
    }
    const flush = (separator?: string) => {
        // Any word naming an interpreter counts, so a program that runs the rest of its line cannot hide one, and it is
        // named before the stage is read, so a bare `| bash` is refused for what it runs.
        const words = compound ? compoundTokens(compound) : current
        if (gate === '|' && fetched && words.some((token) => token.kind === 'word' && namesInterpreter(token.value))
            && !(!compound && wordsBringTheirProgram(current))) forbid(FETCHED_CODE)
        const target = current.length ? changedDirectory(writtenOut(current, context), context, states.filter((state) => gate === undefined || state.ok === (gate === '&&')).map((state) => state.directory)) : undefined
        if (target !== undefined && !cdAllowed) refuse(`${CD_REFUSAL} A cd inside a loop or an if is not.`)
        // Every directory state assumes a cd's own status, which `!` flips.
        if (target !== undefined && negated) refuse(`${CD_REFUSAL} A cd after ! is not.`)
        negated = false
        // A pipeline or background job runs `cd` in a subshell in bash, and the last stage of a pipeline in the current shell in zsh.
        if (target !== undefined && (gate === '|' || separator === '|' || separator === '&')) refuse(`${CD_REFUSAL} A cd in a pipeline or background job is not.`)
        // Appended as produced, so the invocation limit bounds the work.
        const first = result.length
        const emit = (...items: ParsedInvocation[]) => items.forEach(append)
        // A stage's own command is the last it emits, after the substitutions that run before it.
        if ((current.length || compound) && gate === '|') for (const directory of ran) emit(...stage(directory).map((item, at, all) => at === all.length - 1 && item.executable !== null ? { ...item, piped: true as const } : item))
        else if (current.length || compound) {
            const runs = states.filter((state) => gate === undefined || state.ok === (gate === '&&'))
            ran = [...new Set(runs.map((state) => state.directory))]
            const next = states.filter((state) => !runs.includes(state))
            if (target !== undefined) {
                const moved = [...new Set(ran.map((directory) => path(posix.resolve(directory, target))))]
                // The directory itself is inspected as each later command's working directory is.
                for (const directory of moved) emit({ executable: null, argv: [], cwd: directory, wrapped: false, words: [{ role: 'directory', value: target }], redirects: [] })
                // A directory that is there is entered, unless an earlier command may have taken it away.
                const sure = !context.seen.directories && !context.seen.background && moved.every((directory) => context.options.enters?.(directory))
                next.push(...sure ? [] : ran.map((directory) => ({ directory, ok: false })), ...moved.map((directory) => ({ directory, ok: true })))
            } else {
                for (const directory of ran) emit(...stage(directory))
                next.push(...ran.flatMap((directory) => [{ directory, ok: true }, { directory, ok: false }]))
            }
            states = [...new Map(next.map((state) => [`${state.ok}\0${state.directory}`, state])).values()]
        }
        if (context.variables && (current.length || compound)) {
            recordVariables(context.variables, compound ?? current, words, result.slice(first), context, {
                sure: !groups.length && (gate === undefined || gate === '&&') && separator !== '|' && separator !== '&', gated: gate === '&&' })
        }
        if (context.variables && separator !== '&&') {
            const { held, gated } = context.variables
            gated.forEach(name => held.delete(name))
            gated.clear()
            // A list ending in `&` ran in a subshell, whichever of its commands assigned.
            if (separator === '&') for (const [name, value] of [...held]) if (listHeld?.get(name) !== value) held.delete(name)
            if (separator !== '||' && separator !== '|') listHeld = new Map(held)
        }
        // A group that feeds a pipeline is that pipeline's stage, with any redirect after it.
        const stageItems = [...closed?.piped ?? [], ...result.slice(first)]
        if (gate === '|' && fetched && stageItems.some((item) => interprets(item) && !itemBringsItsProgram(item))) forbid(FETCHED_CODE)
        fetched = (gate === '|' && fetched) || stageItems.some(fetches)
        current = []
        compound = undefined
        closed = undefined
        if (separator === '&') {
            states = list
            context.seen.background = true
            for (let at = listStart; at < result.length; at++) result[at] = { ...result[at]!, background: true }
        }
        if (separator === '&&' || separator === '||' || separator === '|') gate = separator
        else {
            gate = undefined
            list = states
            listStart = result.length
        }
    }
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i]
        if (compound && !(token.kind === 'op' && separators.has(token.value))) {
            if (token.kind === 'comment') continue
            // Only redirects may follow a compound command before its separator; a redirect's target is the word after it.
            const last = compound.redirects.at(-1)
            if (token.kind === 'descriptor' || token.kind === 'body' || token.kind === 'op' && redirects.has(token.value)
                || token.kind === 'word' && last?.kind === 'op' && redirects.has(last.value)) {
                compound.redirects.push(token)
                continue
            }
            refuse(compound.kind === 'for' ? LOOP_REFUSAL : compound.kind === 'while' ? WHILE_REFUSAL : compound.kind === 'if' ? IF_REFUSAL : SUBSHELL_REFUSAL)
        }
        if (!current.length && !compound && token.kind === 'word' && !token.quoted && (token.value === 'for' || token.value === 'while' || token.value === 'until')) {
            ({ compound, end: i } = token.value === 'for' ? readLoop(tokens, i) : readWhile(tokens, i))
            context.seen.loop = true
            needsCommand = false
            closed = undefined
            continue
        }
        // `!` inverts a pipeline's status and runs it as it is.
        if (!current.length && !compound && token.kind === 'word' && !token.quoted && token.value === '!') { negated = true; continue }
        // `time [-p]` where a pipeline starts is a reserved word that times what follows and runs it as it is; before a
        // command it is read as a wrapper, and before a subshell or group it is dropped so the body is read as written.
        if (!current.length && !compound && gate !== '|' && token.kind === 'word' && !token.quoted && token.value === 'time') {
            const after = tokens[i + 1]?.kind === 'word' && tokens[i + 1]!.value === '-p' && !tokens[i + 1]!.quoted ? i + 2 : i + 1
            if (tokens[after]?.kind === 'op' && ['(', '{'].includes(tokens[after]!.value)) { i = after - 1; continue }
        }
        if (!current.length && !compound && token.kind === 'word' && !token.quoted && token.value === 'if') {
            ({ compound, end: i } = readIf(tokens, i))
            needsCommand = false
            closed = undefined
            continue
        }
        if (!current.length && !compound && token.kind === 'op' && token.value === '(') {
            ({ compound, end: i } = readSubshell(tokens, i))
            needsCommand = false
            closed = undefined
            continue
        }
        const functionStyle = token.value === 'function' && token.kind === 'word'
        if (!current.length && token.kind === 'word' && (functionStyle || tokens[i + 1]?.value === '(' && tokens[i + 2]?.value === ')')) {
            const name = functionStyle ? tokens[++i]?.value : token.value
            if (!name || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) refuse('Invalid function definition.')
            if (tokens[i + 1]?.value === '(' && tokens[i + 2]?.value === ')') i += 2
            if (tokens[++i]?.value !== '{') refuse('Unsupported function body.')
            // A function defined in a loop outlives the pass that defined it, wherever the shell goes next.
            if (!cdAllowed) refuse('A function defined inside a loop is not read. Define it before the loop.')
            const body: InvocationWord[] = [{ role: 'definition', value: name }]
            const commands: Token[] = []
            let depth = 1
            while (++i < tokens.length && depth) {
                const item = tokens[i]
                // A brace is a reserved word only where a command starts; elsewhere bash reads it as an
                // argument, so counting it would hide the commands after the body inside it.
                if (item.kind === 'op' && ['{', '}'].includes(item.value)
                    && !(tokens[i - 1]?.kind === 'op' && ['{', '}', ';', '\n', '&&', '||', '|', '&'].includes(tokens[i - 1]!.value))) refuse('Unsupported function body.')
                if (item.kind === 'op' && item.value === '{') depth++
                if (item.kind === 'op' && item.value === '}') depth--
                body.push({ role: 'definition', value: item.value })
                if (depth) commands.push(item)
            }
            if (depth) refuse('Unterminated function definition.')
            i--
            definitions.add(foldGuardSpelling(name))
            // zsh runs a hook such as TRAPDEBUG before the next command, which can set any name.
            if (context.variables) context.variables.untraceable = true
            functions.push(commands)
            append({ executable: null, argv: [], cwd: states[0]!.directory, wrapped: false, words: body, redirects: [] })
            needsCommand = false
            continue
        }
        if (token.kind === 'op' && separators.has(token.value)) {
            // A newline after `&&`, `||` or `|` continues the list, as a line continuation would.
            if (token.value === '\n' && needsCommand) continue
            if (['&&', '||', '|', '&'].includes(token.value) && !current.length && !compound && !closed) refuse('Missing shell command before separator.')
            flush(token.value)
            if (token.value !== '\n') needsCommand = ['&&', '||', '|'].includes(token.value)
        } else if (token.kind === 'op' && token.value === '{') {
            if (current.length) refuse('A standalone { is parsed only where it opens a command group, `{ command; }`. Quote a literal brace.')
            // Every command in the group reads the download, past the separators that end a pipeline stage.
            if (gate === '|' && fetched) forbid(FETCHED_CODE)
            groups.push({ start: result.length, listStart })
            closed = undefined
        } else if (token.kind === 'op' && token.value === '}') {
            if (!groups.length || current.length || needsCommand) refuse('Malformed brace group.')
            const group = groups.pop()!
            const start = group.start
            listStart = group.listStart
            // The separator after the group and any redirects on it.
            let next = i + 1
            for (let item = tokens[next]; item; item = tokens[next]) {
                if (item.kind === 'op' && redirects.has(item.value)) next += 2
                else if (['descriptor', 'body', 'comment'].includes(item.kind)) next++
                else break
            }
            const after = tokens[next]
            // A group feeding a pipeline, or run in the background, runs in a subshell: a cd there moves nothing after it.
            if (after?.kind === 'op' && ['|', '&'].includes(after.value)) {
                const items = result.slice(start)
                if (items.some((item) => item.words[0]?.role === 'directory')) refuse(`${CD_REFUSAL} A cd in a group that feeds a pipeline or runs in the background is not.`)
                closed = { piped: items }
            } else closed = {}
        } else {
            // A redirect on a closed group keeps the group as the stage it ends.
            const previous = current.at(-1)
            const redirecting = token.kind === 'descriptor' || token.kind === 'body' || token.kind === 'op' && redirects.has(token.value)
                || token.kind === 'word' && previous?.kind === 'op' && redirects.has(previous.value)
            current.push(token)
            if (!redirecting) closed = undefined
            if (token.kind === 'word') needsCommand = false
        }
    }
    if (groups.length || needsCommand) refuse('Incomplete shell command.')
    flush()
    if (!result.length) refuse('Empty shell command.')
    // zsh runs TRAPEXIT, zshexit, precmd and the like without being asked, at any point the shell reaches, so each body is
    // judged as if it ran in every directory the list visits.
    const visited = [...new Set([cwd, ...result.map((item) => item.cwd), ...states.map((state) => state.directory)])]
    for (const commands of functions) for (const directory of visited) parseTokens(commands, directory, deeper, false).forEach(append)
    // Definitions can affect commands regardless of textual order in compound forms.
    if (result.some((item) => item.executable !== null && definitions.has(item.executable) || definitions.has('cd') && item.words[0]?.role === 'directory')) {
        refuse('Defined command invocation is unsupported.')
    }
    return result
}

function patchPaths(command: string): { paths: string[]; removed: string[] } {
    const lines = command.trimEnd().split('\n')
    if (lines.shift() !== '*** Begin Patch' || lines.pop() !== '*** End Patch') refuse('Malformed patch envelope.')
    const paths: string[] = []
    const removed: string[] = []
    let previous: string | undefined
    for (const line of lines) {
        const header = patchHeader(line, previous === 'Update File' || previous === 'Move to')
        if (header) {
            if (header.kind === 'Move to' && previous !== 'Update File') refuse('Patch move lacks an update source.')
            if (header.kind === 'Move to') removed.push(paths.at(-1)!)
            if (header.kind === 'Delete File') removed.push(path(header.path))
            paths.push(path(header.path))
            previous = header.kind
        } else if (!paths.length || !(line.startsWith('+') || line.startsWith('-') || line.startsWith(' ') || line.startsWith('@@') || line === '*** End of File' || line === '')) {
            refuse('Unsupported patch structure.')
        }
    }
    if (!paths.length) refuse('Patch has no targets.')
    return { paths, removed }
}

function captureBytes(input: Uint8Array): Uint8Array {
    const prototype = Object.getPrototypeOf(input)
    if (prototype !== Uint8Array.prototype && prototype !== Buffer.prototype) refuse('Foreign guard byte prototype.')
    // Native accessors bypass shadow properties; copying happens only after own-shape validation.
    const length = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!.call(input) as number
    if (length > GUARD_INPUT_LIMITS.inputBytes) refuse('Guard input byte limit exceeded.')
    const descriptors = Object.getOwnPropertyDescriptors(input)
    const ownKeys = Reflect.ownKeys(descriptors)
    if (ownKeys.length !== length || ownKeys.some((key) => typeof key !== 'string' || !/^(?:0|[1-9]\d*)$/.test(key)
        || Number(key) >= length || !('value' in descriptors[key]))) refuse('Guard bytes must have only native indexed data.')
    const copy = new Uint8Array(length)
    Uint8Array.prototype.set.call(copy, input)
    return copy
}

/** Capture once: the evaluator never consumes native payloads or reparses shell text. */
export function parseGuardInput(input: unknown, options: GuardParseOptions = {}): GuardParseResult {
    try {
        if (options.home !== undefined && !posix.isAbsolute(path(options.home))) refuse('The guard was given a HOME that is not an absolute path.')
        let decoded = input
        if (typeof input === 'object' && input !== null && isProxy(input)) refuse('Guard input must be own data.')
        if (isUint8Array(input)) {
            const bytes = captureBytes(input)
            try { decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
            catch (error) {
                if (!hasErrorCode(error, 'ERR_ENCODING_INVALID_ENCODED_DATA')) throw error
                refuse('Guard input is not valid UTF-8.')
            }
        }
        if (typeof decoded === 'string') {
            if (/[\uD800-\uDFFF]/u.test(decoded) || Buffer.byteLength(decoded) > GUARD_INPUT_LIMITS.inputBytes) refuse('Invalid or oversized guard input.')
            try { decoded = JSON.parse(decoded) }
            catch (error) {
                if (!(error instanceof SyntaxError)) throw error
                refuse('Guard input is not valid JSON.')
            }
        }
        const captured = snapshotJson(decoded)
        if (!record(captured) || Buffer.byteLength(JSON.stringify(captured)) > GUARD_INPUT_LIMITS.inputBytes) refuse('Guard input must be bounded own data.')
        if (!exactKeys(captured, ['hook_event_name', 'tool_name', 'tool_input', 'cwd']) || captured.hook_event_name !== 'PreToolUse'
            || !text(captured.cwd) || !posix.isAbsolute(path(captured.cwd)) || !record(captured.tool_input)) refuse('Malformed normalized guard payload.')
        const cwd = captured.cwd
        const tool = captured.tool_name
        const fields = captured.tool_input
        let paths: string[] = []
        let removed: string[] = []
        let invocations: ParsedInvocation[] = []
        let content: GuardFileContent | undefined
        const seen: Seen = { background: false, loop: false }
        let unreadable: { text: string; reason: string; outlives?: true } | undefined
        let innerRuns: UnreadInner | undefined
        let sshKeys: readonly string[] = []
        const frozen = (items: ParsedInvocation[]) => {
            for (const item of items) {
                Object.freeze(item.argv)
                item.words.forEach(Object.freeze)
                Object.freeze(item.words)
                item.redirects.forEach(Object.freeze)
                Object.freeze(item.redirects)
                Object.freeze(item)
            }
            return items
        }
        // Each inner run the parser reads becomes a call of its own for the evaluator; one it does not read adds nothing.
        const asCalls = (texts: readonly string[]): GuardParseResult[] => texts.flatMap((text) => {
            try {
                const parsed = frozen(parseShell(text, cwd, { options, definitions: new Set(), depth: 0, seen: { background: false, loop: false } }))
                if (parsed.length === 0) return []
                const result: GuardParseResult = { status: 'parsed', tool: 'Bash', cwd, paths: [], removed: [], invocations: parsed }
                parsedInputs.add(result)
                return [result]
            } catch (error) {
                if (error instanceof RefusalError) return []
                throw error
            }
        })
        const shell = (command: string): ParsedInvocation[] => {
            const uses = sshUses(command, cwd, options)
            sshKeys = uses.keys
            try {
                const parsed = parseShell(command, cwd, { options, definitions: new Set(), depth: 0, seen })
                if (seen.fetchedValue && parsed.some((item) => interprets(item) && !itemBringsItsProgram(item) || item.words.some((word) => word.role === 'executable' && word.dynamic))) forbid(FETCHED_CODE)
                return parsed
            }
            catch (error) {
                if (!(error instanceof RefusalError) || error instanceof ForbiddenConstruct) throw error
                const judged = dataHeredocsLeftOut(command, options)
                // What ssh runs on another machine names no path here, so it is left out of the commands judged as run here.
                const runs = innerCommands(uses.local === command ? judged : dataHeredocsLeftOut(uses.local, options))
                innerRuns = { commands: asCalls(runs.commands), reads: asCalls(runs.reads), ...judged === command ? {} : { judged }, readNames: printedNames(judged, options) }
                unreadable = { text: command, reason: error.message,
                    ...error instanceof OutlivingShell || seen.background || textOutlives(judged) ? { outlives: true as const } : {} }
                return []
            }
        }
        if (tool === 'Monitor') {
            // Claude Code's Monitor tool runs its command in the background, or watches a WebSocket and runs nothing.
            if (!exactKeys(fields, ['description'], ['command', 'timeout_ms', 'ws', 'persistent']) || !text(fields.description)
                || fields.command !== undefined && (!text(fields.command) || !fields.command) || fields.timeout_ms !== undefined && typeof fields.timeout_ms !== 'number'
                || fields.command === undefined && fields.ws === undefined) refuse('Malformed monitor payload.')
            seen.background = true
            if (typeof fields.command === 'string') invocations = shell(fields.command)
        } else if (tool === 'Bash' || tool === 'apply_patch') {
            // Native Bash calls carry execution options beside the command; they are type-checked
            // and otherwise ignored, because the command text alone decides what runs.
            const fieldChecks: Record<string, (value: JsonSnapshot | undefined) => boolean> = tool === 'Bash' ? {
                description: text, timeout: (value) => typeof value === 'number' && Number.isFinite(value),
                run_in_background: (value) => typeof value === 'boolean', dangerouslyDisableSandbox: (value) => typeof value === 'boolean',
            } : {}
            if (!exactKeys(fields, ['command'], Object.keys(fieldChecks)) || !text(fields.command) || !fields.command
                || Object.entries(fieldChecks).some(([key, valid]) => Object.hasOwn(fields, key) && !valid(fields[key]))) refuse('Malformed command payload.')
            if (fields.run_in_background === true) seen.background = true
            if (tool === 'Bash') invocations = shell(fields.command)
            else {
                ({ paths, removed } = patchPaths(fields.command))
                content = { kind: 'patch', text: fields.command }
            }
        } else if (tool === 'NotebookEdit') {
            // The hook judges an oversized call without its new source, which the guard never reads.
            if (!exactKeys(fields, ['notebook_path'], ['new_source', 'cell_id', 'cell_type', 'edit_mode'])
                || !text(fields.notebook_path) || !posix.isAbsolute(fields.notebook_path)
                || Object.values(fields).some(value => !text(value))
                || fields.cell_type !== undefined && !['code', 'markdown'].includes(String(fields.cell_type))
                || fields.edit_mode !== undefined && !['replace', 'insert', 'delete'].includes(String(fields.edit_mode))) refuse('Malformed notebook payload.')
            paths = [path(fields.notebook_path)]
        } else if (tool === 'Edit' || tool === 'Write') {
            if (!exactKeys(fields, ['file_path'], tool === 'Edit' ? ['old_string', 'new_string', 'replace_all'] : ['content'])
                || !text(fields.file_path)) refuse('Malformed file payload.')
            if (Object.entries(fields).some(([key, value]) => key === 'replace_all' ? typeof value !== 'boolean' : !text(value))) refuse('Malformed file field.')
            paths = [path(fields.file_path)]
            // Writing nothing empties the file, which is the shell's `: > file`.
            if (tool === 'Write' && fields.content === '') removed = [...paths]
            // OpenCode's plugin passes new text only for the configuration file, so a payload may lack it.
            if (tool === 'Write' && typeof fields.content === 'string') content = { kind: 'write', path: paths[0]!, content: fields.content }
            if (tool === 'Edit' && typeof fields.old_string === 'string' && typeof fields.new_string === 'string') {
                content = { kind: 'replace', path: paths[0]!, old: fields.old_string, new: fields.new_string, all: fields.replace_all === true }
            }
        } else if (!mcpTool(tool)) refuse('Unsupported guard tool.')
        // The Bash tool's `run_in_background` and the Monitor tool run the whole command as a background job.
        if (tool === 'Monitor' || tool === 'Bash' && fields.run_in_background === true) invocations = invocations.map((item) => ({ ...item, background: true as const }))
        if (paths.length + invocations.reduce((sum, item) => sum + item.redirects.length, 0) > GUARD_INPUT_LIMITS.paths) refuse('Guard path limit exceeded.')
        for (const item of invocations) {
            Object.freeze(item.argv)
            item.words.forEach(Object.freeze)
            Object.freeze(item.words)
            item.redirects.forEach(Object.freeze)
            Object.freeze(item.redirects)
            Object.freeze(item)
        }
        const result: GuardParseResult = { status: 'parsed', tool, cwd, paths, removed, invocations,
            ...content ? { content } : {}, ...sshKeys.length ? { sshKeys } : {}, ...seen.cdByName && typeof fields.command === 'string' ? { cdByName: fields.command } : {}, ...seen.background ? { background: true as const } : {}, ...seen.loop ? { loop: true as const } : {}, ...unreadable ? { unreadable } : {} }
        parsedInputs.add(result)
        if (innerRuns) innerOfInputs.set(result, innerRuns)
        return result
    } catch (error) {
        return { status: 'unavailable', reason: error instanceof RefusalError ? error.message : 'Guard input capture failed.' }
    }
}
