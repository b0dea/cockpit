import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createWorkStore, WorkOrderLockedError } from './store.js'

// The filesystem is the boundary: a rename is held open so a second command runs inside the first one's takeover.
const hook = vi.hoisted(() => ({ beforeRename: undefined as undefined | ((to: string) => Promise<void>) }))
vi.mock('node:fs/promises', async importOriginal => {
    const real = await importOriginal<typeof import('node:fs/promises')>()
    return { ...real, rename: async (from: string, to: string) => { await hook.beforeRename?.(to); return real.rename(from, to) } }
})

const roots: string[] = []
afterEach(() => { hook.beforeRename = undefined; for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

const exited = () => Number(execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']).toString())
const here = process.platform === 'linux' ? { host: hostname(), pidNamespace: readlinkSync('/proc/self/ns/pid') } : { host: hostname() }
function locked(holder: unknown) {
    const root = mkdtempSync(join(tmpdir(), 'cockpit-work-store-'))
    roots.push(root)
    const directory = join(root, '.cockpit/work-orders')
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'WO-1.lock'), JSON.stringify(holder))
    return { store: createWorkStore(root), directory }
}
const nothing = async () => ({ value: 'done' })

describe('work store', () => {
    it('takes over a lock whose holder is gone, and never one whose holder runs or cannot be checked', async () => {
        const dead = locked({ pid: exited(), ...here })
        expect(await dead.store.update('WO-1', nothing)).toBe('done')
        expect(readdirSync(dead.directory)).toEqual([])
        for (const [holder, why] of [
            [{ pid: process.pid, ...here }, /is still running, so wait for it/],
            // A pid that has exited here says nothing about a process on another host, or in a container.
            [{ pid: exited(), ...here, host: 'elsewhere.example.test' }, /written on host elsewhere\.example\.test.*a person removes that file/],
            [{ pid: exited(), ...here, pidNamespace: 'pid:[1]' }, /another pid namespace.*a person removes that file/],
            [{ pid: exited(), host: hostname(), container: true }, /does not name a holder cockpit can check/],
            [{}, /does not name a holder cockpit can check/],
        ] as const) {
            const held = locked(holder)
            await expect(held.store.update('WO-1', nothing)).rejects.toThrow(why)
            expect(existsSync(join(held.directory, 'WO-1.lock'))).toBe(true)
        }
    })

    it('lets only one of two concurrent commands take over a dead lock', async () => {
        const { store, directory } = locked({ pid: exited(), ...here })
        let reached!: () => void
        let release!: () => void
        const atTakeover = new Promise<void>(resolve => { reached = resolve })
        const released = new Promise<void>(resolve => { release = resolve })
        hook.beforeRename = async to => {
            if (!to.endsWith('WO-1.lock')) return
            hook.beforeRename = undefined
            reached()
            await released
        }
        const first = store.update('WO-1', nothing)
        await atTakeover
        const second = await store.update('WO-1', nothing).catch((error: unknown) => error)
        release()
        expect(await first).toBe('done')
        expect(second).toBeInstanceOf(WorkOrderLockedError)
        expect(second).toMatchObject({ message: expect.stringContaining('another command is taking the lock over') })
        expect(readdirSync(directory)).toEqual([])
    })
})
