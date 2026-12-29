// Owns how the guard reads a patch's header lines, which name the files the patch changes.

/** Codex counts U+0085 as a space and JavaScript does not. The scan keeps a long run of spaces linear. */
function trimEnd(line: string): string {
    let end = line.length
    while (end > 0 && /[\s\u0085]/.test(line[end - 1]!)) end--
    return line.slice(0, end)
}

/**
 * The header a patch line is, as Codex 0.180.0 and OpenCode 2.6.7 read it: spaces around the line and its path do not
 * count, except that an indented line inside an update is one of the file's own lines.
 */
export function patchHeader(line: string, inUpdate: boolean): { kind: 'Add File' | 'Update File' | 'Delete File' | 'Move to'; path: string } | undefined {
    const header = (inUpdate ? /^\*\*\* (Add File|Update File|Delete File|Move to): [\s\u0085]*(.+)$/s
        : /^[\s\u0085]*\*\*\* (Add File|Update File|Delete File|Move to): [\s\u0085]*(.+)$/s).exec(line)
    const path = header && trimEnd(header[2]!)
    return path ? { kind: header[1] as 'Add File' | 'Update File' | 'Delete File' | 'Move to', path } : undefined
}
