import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { obstructedRefusal, pathObstacle } from './path-obstacle.js'

let root: string

beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'cockpit-path-obstacle-'))
    await mkdir(join(root, 'shared/topics'), { recursive: true })
    await mkdir(join(root, 'shop'), { recursive: true })
})

afterEach(() => rm(root, { recursive: true, force: true }))

describe('destination obstacle', () => {
    it('names the link, at any depth, and says to replace it with a directory', async () => {
        await symlink('../shared/topics', join(root, 'shop/topics'))
        await symlink('shared', join(root, 'linked'))

        expect(await pathObstacle(root, 'shop/topics/one/note.md')).toMatchObject({ path: 'shop/topics',
            problem: expect.stringContaining('shop/topics is a symbolic link'),
            fix: expect.stringMatching(/replace the link shop\/topics with a directory.*overlays/) })
        expect(await pathObstacle(root, 'linked/topics/note.md')).toMatchObject({ path: 'linked' })
    })

    it('names a file where a directory is needed, and a directory or a link in a file\'s place', async () => {
        await writeFile(join(root, 'shop/api'), 'kept\n')
        await mkdir(join(root, 'shop/web'))
        await symlink('api', join(root, 'shop/link.md'))

        expect(await pathObstacle(root, 'shop/api/note.md'))
            .toMatchObject({ path: 'shop/api', problem: 'shop/api is a file where cockpit needs a directory' })
        expect(await pathObstacle(root, 'shop/web'))
            .toMatchObject({ path: 'shop/web', problem: 'shop/web is a directory where cockpit needs a file' })
        expect(await pathObstacle(root, 'shop/link.md'))
            .toMatchObject({ path: 'shop/link.md', fix: expect.stringContaining('with a regular file, or remove it') })
    })

    it('names every link in the way at once, each one time', async () => {
        await symlink('../shared/topics', join(root, 'shop/topics'))
        await symlink('shared', join(root, 'linked'))

        const [diagnostic] = (await obstructedRefusal(root, ['linked/a.md', 'linked/b.md', 'shop/topics/a.md'], 'SYNTHETIC', 'could not be observed', 'surfaces')).diagnostics
        expect(diagnostic!.message.match(/is a symbolic link/g)).toHaveLength(2)
        expect(diagnostic).toMatchObject({ target: 'linked', fix: expect.stringMatching(/replace the link linked .*replace the link shop\/topics /) })
    })

    it('names an entry it cannot read, with the reason', async () => {
        await writeFile(join(root, 'shop/note.md'), 'kept\n', { mode: 0o000 })
        await chmod(join(root, 'shared'), 0o000)
        try {
            expect(await pathObstacle(root, 'shop/note.md'))
                .toMatchObject({ path: 'shop/note.md', problem: expect.stringMatching(/shop\/note\.md could not be read \(.*EACCES/) })
            expect(await pathObstacle(root, 'shared/topics/note.md')).toMatchObject({ path: 'shared' })
        } finally { await chmod(join(root, 'shared'), 0o700) }
    })

    it('finds nothing in the way of a missing or ordinary path, and keeps the refusal as it was', async () => {
        await writeFile(join(root, 'shop/note.md'), 'kept\n')

        expect(await pathObstacle(root, 'shop/note.md')).toBeUndefined()
        expect(await pathObstacle(root, 'shop/absent/note.md')).toBeUndefined()
        expect((await obstructedRefusal(root, ['shop/note.md'], 'SYNTHETIC', 'could not be observed', 'surfaces')).diagnostics)
            .toEqual([{ severity: 'error', code: 'SYNTHETIC', message: 'could not be observed', target: 'surfaces' }])
    })

    it('blames a linked directory before a link in a file\'s place, which some destinations accept', async () => {
        await writeFile(join(root, 'shop/guide.md'), 'kept\n')
        await symlink('guide.md', join(root, 'shop/alias.md'))
        await symlink('../shared', join(root, 'shop/shared'))

        const refusal = await obstructedRefusal(root, ['shop/alias.md', 'shop/shared/note.md'], 'SYNTHETIC', 'could not be observed', 'surfaces')

        expect(refusal.diagnostics[0]).toMatchObject({ target: 'shop/shared',
            message: expect.stringContaining('could not be observed: shop/shared is a symbolic link') })
    })
})
