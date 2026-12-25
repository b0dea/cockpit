// Owns: reading the key names and declared attributes of one dotenv-format text.
// Must not: let a value, a default, a resolver expression or a comment's text leave this module.

const KEY_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
const TYPE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const CALL_START = /[A-Za-z_][A-Za-z0-9_-]*\(/y
const DECORATOR_NAME = /[A-Za-z][A-Za-z0-9_]*/y

export interface EnvKey {
    readonly name: string
    readonly required?: boolean
    readonly sensitive?: boolean
    readonly type?: string
    /** The schema writes no value for the name, so only the shell or a provider can supply it. */
    readonly valueless?: true
    /** `KEY=""` or `KEY=''`, which declares an empty value where `KEY=` may declare none. Compose reads both as empty. */
    readonly quotedEmpty?: true
}
type DecoratorValue =
    | Readonly<{ kind: 'none' }>
    | Readonly<{ kind: 'word'; text: string }>
    | Readonly<{ kind: 'call'; callee: string }>
    | Readonly<{ kind: 'opaque' }>
type Decorator = Readonly<{ name: string; value: DecoratorValue }>

function quoteAt(text: string, index: number): string | undefined {
    const character = text[index]
    if (character !== '"' && character !== "'" && character !== '`') return undefined
    return text.startsWith(character.repeat(3), index) ? character.repeat(3) : character
}

// A backslash escapes in every quote style. Reading `\'` as a closing quote could end a value early
// and show its remaining lines as keys; reading it as an escape can only swallow keys, which are
// then counted as unparsed.
function afterQuote(text: string, index: number, quote: string): number {
    for (let cursor = index + quote.length; cursor < text.length; cursor++) {
        if (text[cursor] === '\\') cursor++
        else if (text.startsWith(quote, cursor)) return cursor + quote.length
    }
    return -1
}

function afterBrackets(text: string, open: number): number {
    let depth = 0
    for (let cursor = open; cursor < text.length; cursor++) {
        const quote = quoteAt(text, cursor)
        if (quote !== undefined) {
            const end = afterQuote(text, cursor, quote)
            if (end < 0) return -1
            cursor = end - 1
        } else if ('([{'.includes(text[cursor]!)) depth++
        else if (')]}'.includes(text[cursor]!) && --depth === 0) return cursor + 1
    }
    return -1
}

function callAt(text: string, index: number): string | undefined {
    CALL_START.lastIndex = index
    return CALL_START.exec(text)?.[0].slice(0, -1)
}

// Reads the decorators of one comment line, keeping only each one's name and the shape of its value.
function parseDecorators(line: string): Readonly<{ decorators: readonly Decorator[]; complete: boolean }> {
    const decorators: Decorator[] = []
    let cursor = 0
    while (cursor < line.length) {
        if (line[cursor] === '#') return { decorators, complete: true }
        if (line[cursor] !== '@') return { decorators, complete: false }
        DECORATOR_NAME.lastIndex = cursor + 1
        const name = DECORATOR_NAME.exec(line)?.[0]
        if (name === undefined) return { decorators, complete: false }
        cursor += 1 + name.length
        let value: DecoratorValue = { kind: 'none' }
        if (line[cursor] === '(') {
            cursor = afterBrackets(line, cursor)
            if (cursor < 0) return { decorators, complete: false }
            value = { kind: 'opaque' }
        } else if (line[cursor] === '=') {
            cursor++
            const quote = quoteAt(line, cursor)
            const callee = callAt(line, cursor)
            if (quote !== undefined || callee !== undefined || line[cursor] === '{' || line[cursor] === '[') {
                cursor = quote === undefined ? afterBrackets(line, cursor + (callee?.length ?? 0)) : afterQuote(line, cursor, quote)
                if (cursor < 0) return { decorators, complete: false }
                value = callee === undefined ? { kind: 'opaque' } : { kind: 'call', callee }
            } else {
                const word = /[^\s#]*/y
                word.lastIndex = cursor
                const text = word.exec(line)![0]
                if (text === '') return { decorators, complete: false }
                cursor += text.length
                value = { kind: 'word', text }
            }
        }
        decorators.push({ name, value })
        const before = cursor
        while (line[cursor] === ' ' || line[cursor] === '\t') cursor++
        if (cursor === before && cursor < line.length && line[cursor] !== '#') return { decorators, complete: false }
    }
    return { decorators, complete: true }
}

function literal(value: DecoratorValue): boolean | undefined {
    if (value.kind === 'none') return true
    if (value.kind !== 'word') return undefined
    return value.text === 'true' ? true : value.text === 'false' ? false : undefined
}
const negated = (value: boolean | undefined) => value === undefined ? undefined : !value

type Declared = { required?: boolean | undefined; sensitive?: boolean | undefined; type?: string | undefined }

// A condition such as `@required=forEnv(prod)` is declared but has no static answer, so it overrides
// a default and states nothing: the key `in` the result distinguishes it from no decorator at all.
function itemDeclarations(decorators: readonly Decorator[]): Declared {
    const declared: Declared = {}
    for (const { name, value } of decorators) {
        if (name === 'required') declared.required = literal(value)
        else if (name === 'optional') declared.required = negated(literal(value))
        else if (name === 'sensitive') declared.sensitive = literal(value)
        else if (name === 'public') declared.sensitive = negated(literal(value))
        else if (name === 'type') {
            const text = value.kind === 'word' ? value.text : value.kind === 'call' ? value.callee : undefined
            declared.type = text !== undefined && TYPE_NAME.test(text) ? text : undefined
        }
    }
    return declared
}

function rootDefaults(decorators: readonly Decorator[]): Declared {
    const defaults: Declared = {}
    for (const { name, value } of decorators) {
        if (name === 'defaultRequired') defaults.required = literal(value)
        else if (name === 'defaultSensitive') defaults.sensitive = literal(value)
    }
    return defaults
}

// Where the value that starts at `start` stops, across lines when a quote or a call stays open, so no
// line inside a value is read as a key. `rest` is what follows the value on its last line.
function valueEnd(text: string, start: number): Readonly<{ rest: number }> | undefined {
    let cursor = start
    while (text[cursor] === ' ' || text[cursor] === '\t') cursor++
    const quote = quoteAt(text, cursor)
    if (quote !== undefined) {
        const end = afterQuote(text, cursor, quote)
        return end < 0 ? undefined : { rest: end }
    }
    const callee = callAt(text, cursor)
    if (callee !== undefined) {
        const end = afterBrackets(text, cursor + callee.length)
        return end < 0 ? undefined : { rest: end }
    }
    return { rest: cursor }
}

const nextLine = (text: string, from: number) => { const end = text.indexOf('\n', from); return end < 0 ? text.length : end }

/** The key names and declared attributes of one schema or template, read statically; `unassigned` counts the lines that are no `KEY=value`. */
export function parseEnvKeys(text: string): Readonly<{ keys: readonly EnvKey[]; unparsed: number; unassigned: number }> {
    const keys = new Map<string, EnvKey>()
    let unparsed = 0
    let unassigned = 0
    let cursor = 0
    let attached: Decorator[] = []
    let header: Decorator[] = []
    let defaults: Declared = {}
    let headerOpen = true
    while (cursor < text.length) {
        const end = nextLine(text, cursor)
        const line = text.slice(cursor, end).trim()
        if (line === '') {
            attached = []
            cursor = end + 1
            continue
        }
        if (line.startsWith('#')) {
            const body = line.slice(1).trim()
            if (/^-{3,}$/.test(body)) {
                if (headerOpen) defaults = rootDefaults(header)
                headerOpen = false
                attached = []
            } else if (body.startsWith('@')) {
                // Only a comment that starts with a decorator declares one: Varlock reads the same line
                // with a decorator in the middle of its prose as a description.
                const parsed = parseDecorators(body)
                if (!parsed.complete) unparsed++
                attached.push(...parsed.decorators)
                if (headerOpen) header.push(...parsed.decorators)
            }
            cursor = end + 1
            continue
        }
        headerOpen = false
        header = []
        const equal = line.indexOf('=')
        const lineStart = cursor + text.slice(cursor, end).indexOf(line)
        const valueStart = equal < 0 ? lineStart : lineStart + equal + 1
        const value = valueEnd(text, valueStart)
        if (value === undefined) {
            // A value that never closes leaves no way to tell keys from its content, so reading stops.
            unparsed++
            unassigned++
            break
        }
        const name = /^(?:export[ \t]+)?(.*?)[ \t]*$/.exec(equal < 0 ? '' : line.slice(0, equal))?.[1] ?? ''
        const lastEnd = nextLine(text, value.rest)
        if (equal < 0 || !KEY_NAME.test(name)) {
            unparsed++
            unassigned++
        } else {
            const own = itemDeclarations(attached)
            // Varlock also honours a decorator after the value. Those are not read, so a default may be
            // overridden there and is not stated for such a key.
            const inline = /(?:^|\s)#\s*@/.test(text.slice(value.rest, lastEnd))
            const required = 'required' in own ? own.required : inline ? undefined : defaults.required
            const sensitive = 'sensitive' in own ? own.sensitive : inline ? undefined : defaults.sensitive
            // Only whether a value is written is kept, never what it says.
            let valueAt = valueStart
            while (text[valueAt] === ' ' || text[valueAt] === '\t') valueAt++
            const valueless = value.rest === valueAt && (valueAt >= text.length || '\r\n#'.includes(text[valueAt]!))
            keys.set(name, { name, ...required === undefined ? {} : { required }, ...sensitive === undefined ? {} : { sensitive },
                ...own.type === undefined ? {} : { type: own.type }, ...valueless ? { valueless: true as const } : {},
                ...!valueless && /^(?:""|'')$/.test(text.slice(valueAt, value.rest)) ? { quotedEmpty: true as const } : {} })
        }
        attached = []
        cursor = lastEnd + 1
    }
    return { keys: [...keys.values()], unparsed, unassigned }
}
