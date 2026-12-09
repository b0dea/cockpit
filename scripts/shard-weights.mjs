import { readFileSync, writeFileSync } from 'node:fs'
import { relative } from 'node:path'
import { fileURLToPath } from 'node:url'

// Records each test file's measured duration, in whole seconds, for scripts/shard-sequencer.mjs.
// Usage: npx vitest run --reporter=json --outputFile=report.json, then
// node scripts/shard-weights.mjs report.json [more reports...]. Later reports override earlier ones.
const root = fileURLToPath(new URL('..', import.meta.url))
const reports = process.argv.slice(2)
if (reports.length === 0) {
    process.stderr.write('usage: node scripts/shard-weights.mjs <vitest json report>...\n')
    process.exit(2)
}
const weights = {}
for (const report of reports) {
    for (const file of JSON.parse(readFileSync(report, 'utf8')).testResults) {
        weights[relative(root, file.name).split('\\').join('/')] = Math.max(1, Math.round((file.endTime - file.startTime) / 1000))
    }
}
const sorted = Object.fromEntries(Object.entries(weights).sort(([a], [b]) => (a < b ? -1 : 1)))
writeFileSync(new URL('./shard-weights.json', import.meta.url), `${JSON.stringify(sorted, null, 2)}\n`)
