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
    it.each([['echo 3.0.0', '3.0.0'], ['echo opencode v3.1.4', '3.1.4'], ['echo 1.18.28', '1.18.28']])('warns, naming the version, when the guard plugin does not support the installed OpenCode (%s)', async (script, version) => {
        expect(await inspect(script)).toEqual([expect.objectContaining({ severity: 'warning', code: 'OPENCODE_GUARD_UNSUPPORTED',
            target: '.opencode/plugin/cockpit-guards.js', message: expect.stringContaining(`OpenCode ${version},`) })])
    })

    it('says nothing for a version the guard plugin supports, or when OpenCode is not installed', async () => {
        for (const version of ['1.19.6', '1.18.29', '2.6.7', 'opencode v2.6.7']) expect(await inspect(`echo ${version}`), version).toEqual([])
        expect(await inspect()).toEqual([])
    })

    it.each(['exit 3', 'echo unknown'])('warns when OpenCode will not say its version (%s)', async script => {
        expect(await inspect(script)).toEqual([expect.objectContaining({ code: 'OPENCODE_GUARD_UNSUPPORTED',
            message: expect.stringContaining('did not report its version') })])
    })
})
