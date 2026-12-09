import { describe, expect, it } from 'vitest'
import { dealShard } from '../../../../scripts/shard-sequencer.mjs'

describe('CI shard deal', () => {
    it('runs every file in exactly one shard, keeping the costliest apart and pricing an unrecorded file at its tier median', () => {
        const weights = { 'a.slow.test.ts': 100, 'b.slow.test.ts': 90, 'c.slow.test.ts': 10, 'd.test.ts': 5, 'e.test.ts': 3, 'f.test.ts': 1 }
        const paths = [...Object.keys(weights), 'new.slow.test.ts', 'new.test.ts']
        const shards = [1, 2, 3].map(index => dealShard(paths, index, 3, weights))

        expect(shards.flatMap(shard => [...shard]).sort()).toEqual([...paths].sort())
        // Longest first onto the lightest shard: the unrecorded slow file costs the slow median, 90, so it opens the
        // third shard beside the two costliest, and each cheaper file then evens the loads out.
        expect(shards.map(shard => [...shard].sort())).toEqual([
            ['a.slow.test.ts', 'f.test.ts'],
            ['b.slow.test.ts', 'c.slow.test.ts'],
            ['d.test.ts', 'e.test.ts', 'new.slow.test.ts', 'new.test.ts'],
        ])
    })
})
