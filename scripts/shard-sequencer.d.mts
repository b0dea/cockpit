import type { BaseSequencer } from 'vitest/node'

export function dealShard(paths: readonly string[], index: number, count: number, weights: Readonly<Record<string, number>>): Set<string>
export default class ShardSequencer extends BaseSequencer {}
