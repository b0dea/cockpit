import { sha256Hex } from '../sha256.js'

import { snapshotGeneratedJson, type JsonSnapshot, type JsonSnapshotObject } from '../environment/contract.js'
import { ADOPTABLE_SURFACE_PATHS, OWNED_FILES_MAX, safeSurfacePath as safePath } from './contract.js'
import {
    classifySurfaceOwnership,
    removeSharedOwnership,
    renderSharedPostimage,
    SURFACE_HAND_EDIT_FIX,
    SURFACE_UNRECORDED_FIX,
    type SurfaceDesiredEntry,
    type SurfaceDiagnostic,
    type SurfacePriorOwnedEntry,
} from './ownership.js'
import { exactKeys } from '../exact-keys.js'

export type SurfaceObservedEntry =
    | Readonly<{ path: string; kind: 'missing' }>
    | Readonly<{ path: string; kind: 'file'; bytes: string; sha256: string; identity: string }>
    | Readonly<{ path: string; kind: 'symlink'; target: string; identity: string }>
    | Readonly<{ path: string; kind: 'other'; identity: string }>

export type SurfaceChange =
    | Readonly<{ kind: 'write'; path: string; desired: SurfaceDesiredEntry; postimage?: string; preimage?: Readonly<{ identity: string; sha256?: string }> }>
    | Readonly<{ kind: 'remove'; path: string; priorOwned: SurfacePriorOwnedEntry; postimage?: string; preimage?: Readonly<{ identity: string; sha256?: string }> }>
    | Readonly<{ kind: 'already-absent'; path: string; priorOwned: SurfacePriorOwnedEntry }>

export type SurfaceChangePlanResult =
    | Readonly<{ kind: 'complete'; actions: readonly SurfaceChange[] }>
    | Readonly<{ kind: 'refusal'; diagnostic: SurfaceDiagnostic }>

export interface SurfaceChangeInput {
    readonly configuredHarnesses: readonly string[]
    readonly desired: readonly SurfaceDesiredEntry[]
    readonly priorOwned: readonly SurfacePriorOwnedEntry[]
    readonly observed: readonly SurfaceObservedEntry[]
}

const SHA256 = /^[a-f0-9]{64}$/

function object(value: JsonSnapshot | undefined): value is JsonSnapshotObject {
    return value !== undefined && value !== null && typeof value === 'object' && !Array.isArray(value)
}

function refuse(message: string, target?: string, fix?: string): SurfaceChangePlanResult {
    return { kind: 'refusal', diagnostic: { code: 'SURFACE_STATE_CONFLICT', message,
        ...(target === undefined ? {} : { target }), ...(fix === undefined ? {} : { fix }) } }
}

// A prior row may name a tool that left the list, or one only an earlier release set up.
function base(value: JsonSnapshotObject): boolean {
    const harnesses = value.harnesses
    return typeof value.path === 'string' && safePath(value.path) && Array.isArray(harnesses) && harnesses.length > 0
        && harnesses.every((harness, index) => typeof harness === 'string' && (index === 0 || harnesses[index - 1]! < harness))
        && (value.scope === 'always' || value.scope === 'scoped') && (value.capability === 'enforced' || value.capability === 'instructed')
        && value.writer === 'cockpit' && value.schemaVersion === 1
}

function priorEntry(value: JsonSnapshot): SurfacePriorOwnedEntry | undefined {
    if (!object(value) || !base(value) || typeof value.kind !== 'string' || typeof value.ownership !== 'string') return undefined
    if (value.kind === 'file') {
        return exactKeys(value, ['kind', 'path', 'harnesses', 'scope', 'capability', 'writer', 'schemaVersion', 'ownership', 'sha256'])
            && value.ownership === 'whole-file' && typeof value.sha256 === 'string' && SHA256.test(value.sha256)
            ? value as unknown as SurfacePriorOwnedEntry : undefined
    }
    if (value.kind !== 'shared-region' || value.ownership !== 'shared-region'
        || !exactKeys(value, ['kind', 'path', 'harnesses', 'scope', 'capability', 'writer', 'schemaVersion', 'ownership', 'regionId', 'region'])
        || typeof value.regionId !== 'string' || !object(value.region) || typeof value.region.sha256 !== 'string' || !SHA256.test(value.region.sha256)) return undefined
    if (value.region.format === 'markdown-delimited') {
        return exactKeys(value.region, ['format', 'begin', 'end', 'sha256']) && typeof value.region.begin === 'string' && typeof value.region.end === 'string'
            ? value as unknown as SurfacePriorOwnedEntry : undefined
    }
    const keys = value.region.keys
    return value.region.format === 'opencode-json-root-properties' && exactKeys(value.region, ['format', 'keys', 'sha256'])
        && Array.isArray(keys) && keys.length > 0 && keys.every((key, index) => typeof key === 'string' && (index === 0 || keys[index - 1]! < key))
        ? value as unknown as SurfacePriorOwnedEntry : undefined
}

function observedEntry(value: JsonSnapshot): SurfaceObservedEntry | undefined {
    if (!object(value) || typeof value.path !== 'string' || !safePath(value.path) || typeof value.kind !== 'string') return undefined
    if (value.kind === 'missing') return exactKeys(value, ['path', 'kind']) ? value as unknown as SurfaceObservedEntry : undefined
    if (value.kind === 'file') return exactKeys(value, ['path', 'kind', 'bytes', 'sha256', 'identity']) && typeof value.bytes === 'string'
        && typeof value.sha256 === 'string' && value.sha256 === sha256Hex(value.bytes) && typeof value.identity === 'string' && value.identity.length > 0
        ? value as unknown as SurfaceObservedEntry : undefined
    if (value.kind === 'symlink') return exactKeys(value, ['path', 'kind', 'target', 'identity']) && typeof value.target === 'string'
        && typeof value.identity === 'string' && value.identity.length > 0 ? value as unknown as SurfaceObservedEntry : undefined
    return value.kind === 'other' && exactKeys(value, ['path', 'kind', 'identity']) && typeof value.identity === 'string' && value.identity.length > 0
        ? value as unknown as SurfaceObservedEntry : undefined
}

function priorMatchesObserved(prior: SurfacePriorOwnedEntry, observed: SurfaceObservedEntry): boolean {
    if (prior.kind === 'file') return observed.kind === 'file' && observed.sha256 === prior.sha256
    return observed.kind === 'file'
}

const RENAME_OPENCODE = 'rename opencode.json to opencode.jsonc, the file cockpit writes for OpenCode, which keeps your other settings'
const MERGE_OPENCODE = 'have a person move the settings they want kept from opencode.json into opencode.jsonc, which already exists, and then remove opencode.json'
const RERUN_SYNC = 'then rerun ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml>'
const LISTED_PATHS_MAX = 40

// A team that already has agent files meets every one of these on its first sync, so they are named together:
// one refusal per run made it move a file, sync, and be refused for the next.
function refuseUnrecorded(paths: readonly string[], alternate: string | undefined): SurfaceChangePlanResult {
    const settings = paths.filter(path => (ADOPTABLE_SURFACE_PATHS as readonly string[]).includes(path))
    const others = paths.filter(path => !settings.includes(path))
    const all = [...paths, ...alternate ? ['opencode.json'] : []]
    const shown = [...all.slice(0, LISTED_PATHS_MAX), ...all.length > LISTED_PATHS_MAX ? [`${all.length - LISTED_PATHS_MAX} more`] : []]
    return refuse(`cockpit has no record of writing ${all.length} files that sync would replace: ${shown.join(', ')}`, all[0], [
        ...settings.length ? [`to keep the settings in ${settings.join(' and ')}, have a person move each to the same path below cockpit/adopted/, which sync merges`] : [],
        ...alternate ? [alternate] : [],
        ...others.length ? [`for ${settings.length || alternate ? 'the others' : 'all of them'}, ask the person who owns the cockpit; move what they want kept into a surface overlay, and only with their approval move the files away or delete them`] : [],
        RERUN_SYNC].join('; '))
}

export function planSurfaceChanges(input: unknown): SurfaceChangePlanResult {
    const captured = snapshotGeneratedJson(input)
    if (!object(captured) || !exactKeys(captured, ['configuredHarnesses', 'desired', 'priorOwned', 'observed'])
        || !Array.isArray(captured.configuredHarnesses) || !Array.isArray(captured.desired)
        || !Array.isArray(captured.priorOwned) || captured.priorOwned.length > OWNED_FILES_MAX
        || !Array.isArray(captured.observed) || captured.observed.length > OWNED_FILES_MAX + 1) return refuse('surface change input must be bounded exact data')
    const ownership = classifySurfaceOwnership({ configuredHarnesses: captured.configuredHarnesses, entries: captured.desired })
    if (ownership.kind === 'refusal') return ownership
    const prior: SurfacePriorOwnedEntry[] = []
    const observed: SurfaceObservedEntry[] = []
    let priorPath = ''
    for (const candidate of captured.priorOwned) {
        const entry = priorEntry(candidate)
        if (!entry || entry.path <= priorPath) return refuse('prior ownership rows must be valid, unique and sorted')
        priorPath = entry.path
        prior.push(entry)
    }
    let observedPath = ''
    for (const candidate of captured.observed) {
        const entry = observedEntry(candidate)
        if (!entry || entry.path <= observedPath) return refuse('observed rows must be valid, unique and sorted')
        observedPath = entry.path
        observed.push(entry)
    }
    const desiredByPath = new Map(ownership.entries.map(entry => [entry.path, entry]))
    const priorByPath = new Map(prior.map(entry => [entry.path, entry]))
    const observedByPath = new Map(observed.map(entry => [entry.path, entry]))
    const present = (path: string) => !priorByPath.has(path) && (observedByPath.get(path)?.kind ?? 'missing') !== 'missing'
    const alternate = !desiredByPath.has('opencode.jsonc') || !present('opencode.json') ? undefined
        : (observedByPath.get('opencode.jsonc')?.kind ?? 'missing') === 'missing' ? RENAME_OPENCODE : MERGE_OPENCODE
    const unrecorded = ownership.entries.filter(entry => entry.kind === 'file' && present(entry.path)).map(entry => entry.path)
    if (unrecorded.length + (alternate ? 1 : 0) > 1) return refuseUnrecorded(unrecorded, alternate)
    if (alternate) return refuse('OpenCode would read this file beside the opencode.jsonc cockpit writes', 'opencode.json', `${alternate}; ${RERUN_SYNC}`)
    const writes: SurfaceChange[] = []
    for (const desired of ownership.entries) {
        const current = observedByPath.get(desired.path) ?? { path: desired.path, kind: 'missing' as const }
        const previous = priorByPath.get(desired.path)
        if (desired.kind === 'file' && current.kind === 'file' && current.sha256 === desired.sha256) {
            if (!previous || !priorMatchesObserved(previous, current)) return refuse('this path already holds exactly what sync would write, but no ownership record names it, so sync cannot tell whether cockpit or a person put it there', desired.path, SURFACE_UNRECORDED_FIX)
            continue
        }
        if (desired.kind === 'shared-region') {
            if (current.kind === 'missing') {
                const baseBytes = desired.region.format === 'opencode-json-root-properties' ? '{}' : ''
                const rendered = renderSharedPostimage(baseBytes, desired)
                if (rendered.kind === 'refusal') return rendered
                writes.push({ kind: 'write', path: desired.path, desired, postimage: rendered.bytes })
                continue
            }
            if (current.kind !== 'file') return refuse('shared surface path is not a regular file', desired.path)
            const rendered = renderSharedPostimage(current.bytes, desired, previous)
            if (rendered.kind === 'refusal') return rendered
            if (rendered.bytes !== current.bytes) writes.push({ kind: 'write', path: desired.path, desired, postimage: rendered.bytes,
                preimage: { identity: current.identity, sha256: current.sha256 } })
            continue
        }
        if (current.kind !== 'missing' && !previous && (ADOPTABLE_SURFACE_PATHS as readonly string[]).includes(desired.path)) {
            return refuse('this harness settings file exists but cockpit has no record of writing it', desired.path,
                `to keep the settings it holds, have a person move it to cockpit/adopted/${desired.path} and rerun ./node_modules/@b00dea/cockpit/bin/cockpit.mjs sync --config <your cockpit.toml>, which merges it`)
        }
        if (current.kind !== 'missing' && !previous) return refuse('this path holds a file cockpit has no record of writing', desired.path, SURFACE_UNRECORDED_FIX)
        if (current.kind !== 'missing' && previous && !priorMatchesObserved(previous, current)) {
            return refuse('this generated file was edited by hand since cockpit last wrote it, and sync does not overwrite hand edits', desired.path, SURFACE_HAND_EDIT_FIX)
        }
        writes.push({ kind: 'write', path: desired.path, desired,
            ...(current.kind === 'missing' ? {} : { preimage: { identity: current.identity, ...(current.kind === 'file' ? { sha256: current.sha256 } : {}) } }) })
    }
    const removals: SurfaceChange[] = []
    for (const stale of prior) {
        if (desiredByPath.has(stale.path)) continue
        const current = observedByPath.get(stale.path) ?? { path: stale.path, kind: 'missing' as const }
        if (current.kind === 'missing') {
            removals.push({ kind: 'already-absent', path: stale.path, priorOwned: stale })
            continue
        }
        if (stale.kind === 'shared-region') {
            if (current.kind !== 'file') return refuse('stale shared surface changed kind', stale.path)
            const rendered = removeSharedOwnership(current.bytes, stale)
            if (rendered.kind === 'refusal') return rendered
            removals.push({ kind: 'remove', path: stale.path, priorOwned: stale, postimage: rendered.bytes,
                preimage: { identity: current.identity, sha256: current.sha256 } })
            continue
        }
        if (!priorMatchesObserved(stale, current)) return refuse('stale owned surface changed', stale.path, SURFACE_HAND_EDIT_FIX)
        removals.push({ kind: 'remove', path: stale.path, priorOwned: stale,
            preimage: { identity: current.identity, ...(current.kind === 'file' ? { sha256: current.sha256 } : {}) } })
    }
    const result = snapshotGeneratedJson({ kind: 'complete', actions: [...writes, ...removals] })
    return result ? result as unknown as SurfaceChangePlanResult : refuse('surface change plan exceeds the captured bounds')
}
