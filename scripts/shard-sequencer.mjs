import { readFileSync } from 'node:fs'
import { relative } from 'node:path'
import { BaseSequencer } from 'vitest/node'

// vitest shards by file count in path-hash order, so CI's largest slow files can all land in one
// shard: on one run one Linux shard took 295 s and another 133 s, and the slowest shard is what CI
// waits for. This deals files by measured cost instead, longest first onto the least loaded shard.
// Every shard process computes the same deal from the same files, so the shards still cover the
// suite exactly once. Costs go stale as tests change, which only unbalances the shards; refresh
// them with `node scripts/shard-weights.mjs <vitest json report>...`. A file with no recorded cost
// counts as its tier's median.
const WEIGHTS = new URL('./shard-weights.json', import.meta.url)

const tier = (path) => path.endsWith('.slow.test.ts') ? 'slow' : 'fast'

function median(values) {
    const sorted = [...values].sort((a, b) => a - b)
    return sorted.length === 0 ? 1 : sorted[Math.floor(sorted.length / 2)]
}

/** Which of `paths` shard `index` of `count` runs, given each path's recorded cost in seconds. */
export function dealShard(paths, index, count, weights) {
    const fallback = {
        fast: median(Object.entries(weights).filter(([path]) => tier(path) === 'fast').map(([, cost]) => cost)),
        slow: median(Object.entries(weights).filter(([path]) => tier(path) === 'slow').map(([, cost]) => cost)),
    }
    const cost = (path) => weights[path] ?? fallback[tier(path)]
    const ordered = [...new Set(paths)].sort((a, b) => cost(b) - cost(a) || (a < b ? -1 : a > b ? 1 : 0))
    const loads = new Array(count).fill(0)
    const own = new Set()
    for (const path of ordered) {
        const lightest = loads.indexOf(Math.min(...loads))
        loads[lightest] += cost(path)
        if (lightest === index - 1) own.add(path)
    }
    return own
}

export default class ShardSequencer extends BaseSequencer {
    async shard(files) {
        const { root, shard } = this.ctx.config
        const weights = JSON.parse(readFileSync(WEIGHTS, 'utf8'))
        const path = (spec) => relative(root, spec.moduleId).split('\\').join('/')
        const own = dealShard(files.map(path), shard.index, shard.count, weights)
        return files.filter((spec) => own.has(path(spec)))
    }
}
