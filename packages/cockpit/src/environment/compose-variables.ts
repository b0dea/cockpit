// What a Compose file's own text settles that Compose's resolution of it no longer shows: the names it
// fixes for volumes, and which `${VAR}` references nothing gives a value. Compose fills an unset variable
// with an empty string and a warning, so a stack would start with an empty secret or address. The
// file's own spelling decides what counts: a default (`-`), an alternative (`+`) and an escaped `$$`
// are the author's choice, and a comment is no reference at all.
import { parseDocument } from 'yaml'
import { record, variesPerStack } from './compose-topology.js'
import type { Diagnostic } from './contract.js'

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

/** The names a set of env files gives Compose, and those of them it leaves empty, which `:-`, `:+` and `:?` read as unset. */
export interface SuppliedVariables { readonly names: ReadonlySet<string>; readonly empty: ReadonlySet<string> }

/** What Compose reads: the last file that sets a name wins, and a variable cockpit itself supplies wins over every file. */
export function suppliedVariables(own: readonly string[], envFiles: readonly Readonly<{ names: readonly string[]; empty: readonly string[] }>[]): SuppliedVariables {
    const empty = new Set<string>()
    for (const file of envFiles) for (const name of file.names) {
        if (file.empty.includes(name)) empty.add(name)
        else empty.delete(name)
    }
    own.forEach((name) => empty.delete(name))
    return { names: new Set([...own, ...envFiles.flatMap(({ names }) => names)]), empty }
}

function scan(text: string, supplied: SuppliedVariables, found: Set<string>): void {
    for (let index = text.indexOf('$'); index !== -1; index = text.indexOf('$', index)) {
        if (text[index + 1] === '$') { index += 2; continue }
        const braced = text[index + 1] === '{'
        const name = nameAt(text, index + (braced ? 2 : 1))
        // Compose itself refuses a `$` that starts no reference, and names it.
        if (name === undefined) { index += 1; continue }
        if (!braced) {
            if (!supplied.names.has(name)) found.add(name)
            index += 1 + name.length
            continue
        }
        const end = closingBrace(text, index + 2)
        const [, colon, operator, word] = /^(:?)([-+?]?)([\s\S]*)$/.exec(text.slice(index + 2 + name.length, end))!
        const set = supplied.names.has(name) && !(colon && supplied.empty.has(name))
        if (operator === '-') {
            if (!set) scan(word!, supplied, found)
        } else if (operator === '+') {
            if (set) scan(word!, supplied, found)
        } else if (!set) found.add(name)
        index = end + 1
    }
}

/** The names a Compose file's values read with neither a value in `supplied` nor a fallback of their own, sorted. */
export function unresolvedComposeVariables(source: string, supplied: SuppliedVariables): readonly string[] {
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

/** Those of `names` that a service `up` starts reads: one without a profile, or with one of `activeProfiles` in any file. */
export function startedServiceVariables(sources: readonly string[], activeProfiles: readonly string[], names: readonly string[]): readonly string[] {
    const services = sources.flatMap((source) => {
        const document = parseDocument(source, { merge: true })
        // Compose's own resolution of a file that is not YAML names what is wrong with it.
        return document.errors.length > 0 ? [] : Object.entries(record(record(document.toJS({ maxAliasCount: 100 }))?.services) ?? {})
    })
    const profiles = new Map<string, readonly unknown[]>()
    for (const [id, service] of services) {
        const own = record(service)?.profiles
        profiles.set(id, [...profiles.get(id) ?? [], ...Array.isArray(own) ? own : []])
    }
    const started = JSON.stringify(services.filter(([id]) => profiles.get(id)!.length === 0
        || profiles.get(id)!.some((profile) => activeProfiles.includes(String(profile)))))
    return names.filter((name) => new RegExp(`\\$\\{?${name}(?![A-Za-z0-9_])`).test(started))
}

/** Those of `names` that a service's `volumes` read, so a path Compose resolved may hold one of their values. */
export function mountVariables(source: string, names: readonly string[]): readonly string[] {
    const document = parseDocument(source, { merge: true })
    if (document.errors.length > 0) return [] // Compose's own resolution of the file names what is wrong with it.
    const services = record(record(document.toJS({ maxAliasCount: 100 }))?.services) ?? {}
    const volumes = JSON.stringify(Object.values(services).map((service) => record(service)?.volumes ?? null))
    return names.filter((name) => new RegExp(`\\$\\{?${name}(?![A-Za-z0-9_])`).test(volumes))
}

const BOOLEAN_KEYS = new Set(['init', 'privileged', 'read_only', 'tty', 'stdin_open', 'oom_kill_disable', 'disable', 'external', 'internal',
    'attachable', 'enable_ipv4', 'enable_ipv6', 'nocopy', 'create_host_path', 'attach', 'no_cache'])
const DURATION_KEYS = new Set(['interval', 'timeout', 'start_period', 'start_interval', 'stop_grace_period', 'delay', 'monitor', 'window'])

/**
 * A value for each of `names` that Compose accepts where this file uses it, for removing a stack whose env file is gone:
 * Compose reads the whole file again to do that, and refuses text where it wants a number, a duration or a path.
 * A volume is `source:target:mode`, and cockpit itself wants an absolute target.
 */
export function standInValues(source: string, names: readonly string[]): Readonly<Record<string, string>> {
    const values: Record<string, string> = Object.fromEntries(names.map((name) => [name, '1']))
    const visit = (value: unknown, key: string): void => {
        if (Array.isArray(value)) value.forEach((item) => visit(item, key))
        else if (value !== null && typeof value === 'object') Object.entries(value).forEach(([child, item]) => visit(item, key === 'volumes' && child === 'target' ? 'volumes' : child))
        else if (typeof value === 'string') for (const name of names) {
            const at = value.search(new RegExp(`\\$\\{?${name}(?![A-Za-z0-9_])`))
            if (at < 0) continue
            if (BOOLEAN_KEYS.has(key)) values[name] = 'false'
            else if (DURATION_KEYS.has(key)) values[name] = '1s'
            else if (key === 'volumes') {
                const before = value.slice(0, at).replace(/\$\{[^}]*\}/g, '')
                if (before.split(':').length > 2) values[name] = 'rw'
                else if (before === '' || before.endsWith(':')) values[name] = '/unset'
            } else if (at === 0 && key === 'source') values[name] = '/unset'
        }
    }
    const document = parseDocument(source, { merge: true })
    if (document.errors.length === 0) visit(document.toJS({ maxAliasCount: 100 }), '')
    return values
}

/**
 * The volumes of one Compose file whose fixed `name` every stack shares. cockpit labels a stack's volumes as its own, so
 * Compose warns about one another stack made, and `up` accepts no start that Compose warned about.
 */
export function sharedVolumeNames(source: string, portVariables: readonly string[]): readonly Diagnostic[] {
    const document = parseDocument(source, { merge: true })
    if (document.errors.length > 0) return [] // Compose's own resolution of the file names what is wrong with it.
    const leased = new Set(portVariables)
    return Object.entries(record(record(document.toJS({ maxAliasCount: 100 }))?.volumes) ?? {}).flatMap(([key, value]) => {
        const volume = record(value)
        return typeof volume?.name !== 'string' || volume.external || variesPerStack(volume.name, leased) ? [] : [{
            severity: 'warning' as const, code: 'COMPOSE_VOLUME_NAME_SHARED', target: `compose:volumes.${key}`,
            message: `volume ${key} has the fixed name ${JSON.stringify(volume.name)}, which is the same in every worktree and parallel stack, so a second stack that uses it fails to start`,
            fix: `remove name from volume ${key}, so each stack has its own; or to share one on purpose, create it with docker volume create and declare it external: true`,
        }]
    })
}
