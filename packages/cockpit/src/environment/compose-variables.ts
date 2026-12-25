// Which `${VAR}` references of a Compose file nothing gives a value. Compose fills an unset variable
// with an empty string and a warning, so a stack would start with an empty secret or address. The
// file's own spelling decides what counts: a default (`-`), an alternative (`+`) and an escaped `$$`
// are the author's choice, and a comment is no reference at all.
import { parseDocument } from 'yaml'

const NAME = /[A-Za-z_][A-Za-z0-9_]*/y

function nameAt(text: string, index: number): string | undefined {
    NAME.lastIndex = index
    return NAME.exec(text)?.[0]
}

/** The index of the brace that closes the `${` opened before `start`, or the text's end. */
function closingBrace(text: string, start: number): number {
    let depth = 1
    for (let index = start; index < text.length; index += 1) {
        if (text.startsWith('${', index)) { depth += 1; index += 1 }
        else if (text[index] === '}' && (depth -= 1) === 0) return index
    }
    return text.length
}

function scan(text: string, supplied: ReadonlySet<string>, found: Set<string>): void {
    for (let index = text.indexOf('$'); index !== -1; index = text.indexOf('$', index)) {
        if (text[index + 1] === '$') { index += 2; continue }
        const braced = text[index + 1] === '{'
        const name = nameAt(text, index + (braced ? 2 : 1))
        // Compose itself refuses a `$` that starts no reference, and names it.
        if (name === undefined) { index += 1; continue }
        if (!braced) {
            if (!supplied.has(name)) found.add(name)
            index += 1 + name.length
            continue
        }
        const end = closingBrace(text, index + 2)
        const [, operator, word] = /^:?([-+?]?)([\s\S]*)$/.exec(text.slice(index + 2 + name.length, end))!
        if (operator === '-') {
            if (!supplied.has(name)) scan(word!, supplied, found)
        } else if (operator === '+') {
            if (supplied.has(name)) scan(word!, supplied, found)
        } else if (!supplied.has(name)) found.add(name)
        index = end + 1
    }
}

/** The names a Compose file's values read with neither a value in `supplied` nor a fallback of their own, sorted. */
export function unresolvedComposeVariables(source: string, supplied: ReadonlySet<string>): readonly string[] {
    const found = new Set<string>()
    const visit = (value: unknown): void => {
        if (typeof value === 'string') scan(value, supplied, found)
        else if (Array.isArray(value)) value.forEach(visit)
        else if (value !== null && typeof value === 'object') Object.values(value).forEach(visit)
    }
    const document = parseDocument(source, { merge: true })
    // A file that is not YAML has no values to read; the caller refuses it for that.
    if (document.errors.length === 0) visit(document.toJS({ maxAliasCount: 100 }))
    return [...found].sort()
}
