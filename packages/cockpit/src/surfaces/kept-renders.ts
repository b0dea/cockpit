import { createHash } from 'node:crypto'

const LIMIT = 8

function deepFreeze<T>(value: T): T {
    if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
        for (const child of Object.values(value)) deepFreeze(child)
        Object.freeze(value)
    }
    return value
}

/**
 * The complete renders this process already made, by the digest of everything each was made from.
 * A render is a pure function of its inputs and the pinned generator, whose two passes already hold
 * it to that, yet one process can ask for the same one again and again: init checks its setup skill
 * on every answer and then syncs and checks the cockpit, each rendering what it compares. A kept
 * render is frozen, because callers prove what they hold by the identity of the result it came from.
 */
export function keptRenders<T extends Readonly<{ kind: string }>>(): (inputs: unknown, render: () => Promise<T>) => Promise<T> {
    const kept = new Map<string, T>()
    return async (inputs, render) => {
        const key = createHash('sha256').update(JSON.stringify(inputs)).digest('hex')
        const known = kept.get(key)
        if (known) return known
        const result = await render()
        if (result.kind === 'complete') {
            if (kept.size >= LIMIT) kept.delete(kept.keys().next().value!)
            kept.set(key, deepFreeze(result))
        }
        return result
    }
}
