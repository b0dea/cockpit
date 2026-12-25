import { chmod, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { executeProbe } from '../environment-exec/execute.js'
import { inspectOpenCodeGuardSupport } from './opencode-guard-support.js'

const scratch: string[] = []
afterEach(async () => { await Promise.all(scratch.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

async function inspect(script?: string) {
    const directory = await realpath(await mkdtemp(join(tmpdir(), 'cockpit-opencode-')))
    scratch.push(directory)
    if (script !== undefined) {
        await writeFile(join(directory, 'opencode'), `#!/bin/sh\n${script}\n`)
        await chmod(join(directory, 'opencode'), 0o755)
    }
    return inspectOpenCodeGuardSupport({ env: { PATH: `${directory}:/usr/bin:/bin` }, timeoutMs: 5_000 }, executeProbe)
}

describe('OpenCode guard support', () => {
    it('warns, naming the version, when the installed OpenCode does not run the guard plugin', async () => {
        expect(await inspect('echo 2.6.7')).toEqual([expect.objectContaining({ severity: 'warning', code: 'OPENCODE_GUARD_UNSUPPORTED',
            target: '.opencode/plugin/cockpit-guards.js', message: expect.stringContaining('OpenCode 2.6.7') })])
    })

    it('says nothing for the major version the guard was measured on, or when OpenCode is not installed', async () => {
        expect(await inspect('echo 1.19.6')).toEqual([])
        expect(await inspect()).toEqual([])
    })

    it.each(['exit 3', 'echo unknown'])('warns when OpenCode will not say its version (%s)', async script => {
        expect(await inspect(script)).toEqual([expect.objectContaining({ code: 'OPENCODE_GUARD_UNSUPPORTED',
            message: expect.stringContaining('did not report its version') })])
    })
})
