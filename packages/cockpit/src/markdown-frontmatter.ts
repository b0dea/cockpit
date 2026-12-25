// Owns: telling a Markdown file's YAML frontmatter from its body, one way for every reader of instruction files.
import { parseDocument, type Document } from 'yaml'

export type MarkdownFrontmatter =
    | Readonly<{ kind: 'absent'; body: string }>
    | Readonly<{ kind: 'present'; document: Document; value: unknown; body: string }>
    | Readonly<{ kind: 'invalid' }>

/** A leading byte-order mark and CRLF line ends are accepted; `invalid` is a block that does not close or is not plain YAML. */
export function markdownFrontmatter(text: string): MarkdownFrontmatter {
    const normalized = text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text
    if (!normalized.startsWith('---')) return { kind: 'absent', body: normalized }
    const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(normalized)
    if (!match) return { kind: 'invalid' }
    try {
        const document = parseDocument(match[1]!, { uniqueKeys: true })
        if (document.errors.length > 0 || document.warnings.length > 0) return { kind: 'invalid' }
        return { kind: 'present', document, value: document.toJS({ maxAliasCount: 0 }), body: normalized.slice(match[0].length) }
    } catch { return { kind: 'invalid' } } // The caller reports front matter that is not plain YAML; parser text would quote the file.
}
