import {
    chmodSync,
    existsSync,
    linkSync,
    lstatSync,
    mkdtempSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    realpathSync,
    renameSync,
    rmSync,
    statSync,
    symlinkSync,
    utimesSync,
    writeFileSync,
} from 'node:fs'
import { execFileSync, spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { inspect } from 'node:util'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { inspectEnvironmentKeys, observeTemplateHealth, planEnvironmentSeed, seedEnvironmentInstanceSync } from './templates.js'

const scratch: string[] = []
/** The most bytes the key reader accepts in one environment file. */
const LIMIT = 1024 * 1024

function workspace(): string {
    const path = mkdtempSync(join(tmpdir(), 'cockpit-environment-template-'))
    scratch.push(path)
    return path
}

function delayedFifoWriter(path: string) {
    return spawn(
        process.execPath,
        [
            '-e',
            "setTimeout(() => { const fs = require('node:fs'); try { fs.closeSync(fs.openSync(process.argv[1], fs.constants.O_WRONLY | fs.constants.O_NONBLOCK)) } catch {} }, 500)",
            path,
        ],
        { stdio: 'ignore' },
    )
}

async function beforeDelayedFifoWriter<T>(path: string, operation: () => T): Promise<Awaited<T>> {
    const writer = delayedFifoWriter(path)
    const started = performance.now()
    try {
        const result = await operation()
        expect(performance.now() - started).toBeLessThan(250)
        return result
    } finally {
        writer.kill()
    }
}

afterEach(() => {
    for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true })
})

describe('environment template keys', () => {
    it('derives required keys only from the template and reports a fresh instance by key name', async () => {
        const root = workspace()
        const templatePath = join(root, '.env.example')
        const instancePath = join(root, '.env')
        writeFileSync(templatePath, '# public declarations\nAPI_ORIGIN=http://example.invalid\nEMPTY=\n')
        writeFileSync(instancePath, 'EMPTY=private\nAPI_ORIGIN=http://local.invalid\n')

        await expect(inspectEnvironmentKeys({ siblingRoot: root, templatePath, instancePath })).resolves.toEqual({
            kind: 'fresh',
            templatePath,
            instancePath,
            requiredKeys: ['API_ORIGIN', 'EMPTY'],
            presentKeys: ['API_ORIGIN', 'EMPTY'],
            missingKeys: [],
            unexpectedKeys: [],
        })
    })

    it('ignores comments containing equals signs', async () => {
        const root = workspace()
        const templatePath = join(root, '.env.example')
        const instancePath = join(root, '.env')
        writeFileSync(templatePath, '# documentation=https://example.invalid\nKEY=public\n')
        writeFileSync(instancePath, '  # local note=not-an-assignment\nKEY=private\n')

        await expect(inspectEnvironmentKeys({ siblingRoot: root, templatePath, instancePath })).resolves.toMatchObject({
            kind: 'fresh',
            requiredKeys: ['KEY'],
            presentKeys: ['KEY'],
        })
    })

    it('reports stale keys without retaining or rendering any secret values', async () => {
        const root = workspace()
        const templatePath = join(root, '.env.example')
        const instancePath = join(root, '.env')
        const canaries = [
            'credential-canary-9f42',
            'https://private.invalid/path?token=url-canary',
            'registry-token-canary',
            'first-line\\nsecond-line-canary',
        ]
        writeFileSync(templatePath, `REQUIRED=${canaries[0]}\nURL=${canaries[1]}\nMULTILINE="${canaries[3]}"\n`)
        writeFileSync(instancePath, `URL=${canaries[1]}\nEXTRA=${canaries[2]}\nMULTILINE="${canaries[3]}"\n`)
        const before = statSync(instancePath)

        const result = await inspectEnvironmentKeys({ siblingRoot: root, templatePath, instancePath })
        expect(result).toEqual({
            kind: 'stale',
            templatePath,
            instancePath,
            requiredKeys: ['MULTILINE', 'REQUIRED', 'URL'],
            presentKeys: ['EXTRA', 'MULTILINE', 'URL'],
            missingKeys: ['REQUIRED'],
            unexpectedKeys: ['EXTRA'],
        })
        const rendered = [JSON.stringify(result), inspect(result), String(result)].join('\n')
        for (const canary of canaries) expect(rendered).not.toContain(canary)
        expect(statSync(instancePath).mtimeMs).toBe(before.mtimeMs)
        expect(readFileSync(instancePath, 'utf8')).toContain(canaries[2])
    })

    it('names an absent instance without inventing its keys or value', async () => {
        const root = workspace()
        const templatePath = join(root, '.env.example')
        const instancePath = join(root, '.env')
        writeFileSync(templatePath, 'FIRST=discard-me\nSECOND=discard-this-too\n')

        await expect(inspectEnvironmentKeys({ siblingRoot: root, templatePath, instancePath })).resolves.toEqual({
            kind: 'absent',
            templatePath,
            instancePath,
            requiredKeys: ['FIRST', 'SECOND'],
            presentKeys: [],
            missingKeys: ['FIRST', 'SECOND'],
            unexpectedKeys: [],
        })
    })

    it('distinguishes unreadable files without embedding their content in the failure', async () => {
        const root = workspace()
        const templatePath = join(root, '.env.example')
        const instancePath = join(root, '.env')
        writeFileSync(templatePath, 'REQUIRED=template-secret-canary\n')
        mkdirSync(instancePath)

        const result = await inspectEnvironmentKeys({ siblingRoot: root, templatePath, instancePath })
        expect(result).toEqual({
            kind: 'unreadable',
            file: 'instance',
            path: instancePath,
            code: 'ENVIRONMENT_FILE_UNREADABLE',
        })
        expect(JSON.stringify(result)).not.toContain('template-secret-canary')
    })

    it('reports malformed template and instance lines using location rather than content', async () => {
        const root = workspace()
        const templatePath = join(root, '.env.example')
        const instancePath = join(root, '.env')
        writeFileSync(templatePath, 'VALID=discard\nnot valid = malformed-value-canary\n')
        writeFileSync(instancePath, 'VALID=instance-value-canary\n')

        const malformedTemplate = await inspectEnvironmentKeys({ siblingRoot: root, templatePath, instancePath })
        expect(malformedTemplate).toEqual({
            kind: 'malformed',
            file: 'template',
            path: templatePath,
            line: 2,
            code: 'ENVIRONMENT_FILE_MALFORMED',
        })
        expect(JSON.stringify(malformedTemplate)).not.toContain('malformed-value-canary')

        writeFileSync(templatePath, 'VALID=discard\n')
        writeFileSync(instancePath, 'VALID=instance-value-canary\nno equals instance-secret-canary\n')
        const malformedInstance = await inspectEnvironmentKeys({ siblingRoot: root, templatePath, instancePath })
        expect(malformedInstance).toEqual({
            kind: 'malformed',
            file: 'instance',
            path: instancePath,
            line: 2,
            code: 'ENVIRONMENT_FILE_MALFORMED',
        })
        expect(JSON.stringify(malformedInstance)).not.toContain('instance-secret-canary')
    })

    it('fails closed when either file exceeds the bounded parser limit', async () => {
        const root = workspace()
        const templatePath = join(root, '.env.example')
        const instancePath = join(root, '.env')
        writeFileSync(templatePath, 'KEY=discarded-value\n')
        writeFileSync(instancePath, 'KEY=secret-value\n')

        await expect(inspectEnvironmentKeys({ siblingRoot: root, templatePath, instancePath, maxBytes: 4 })).resolves.toEqual({
            kind: 'unreadable',
            file: 'template',
            path: templatePath,
            code: 'ENVIRONMENT_FILE_TOO_LARGE',
        })
    })

    it('does not turn read errors into thrown messages containing file bytes', async () => {
        const root = workspace()
        const templatePath = join(root, '.env.example')
        const instancePath = join(root, '.env')
        writeFileSync(templatePath, 'KEY=template-canary\n')
        writeFileSync(instancePath, 'KEY=instance-canary\n')
        chmodSync(templatePath, 0)

        try {
            const result = await inspectEnvironmentKeys({ siblingRoot: root, templatePath, instancePath })
            expect(JSON.stringify(result)).not.toContain('template-canary')
            expect(JSON.stringify(result)).not.toContain('instance-canary')
        } catch (error) {
            expect(String(error)).not.toContain('template-canary')
            expect(String(error)).not.toContain('instance-canary')
            throw error
        } finally {
            chmodSync(templatePath, 0o600)
        }
    })

    it('refuses final and ancestor symlinks before projecting outside key names', async () => {
        const root = workspace()
        const outside = workspace()
        const outsideTemplate = join(outside, '.env.example')
        const instancePath = join(root, '.env')
        writeFileSync(outsideTemplate, 'OUTSIDE_KEY=outside-value-canary\n')
        writeFileSync(instancePath, 'OUTSIDE_KEY=instance-value-canary\n')
        symlinkSync(outsideTemplate, join(root, '.env.example'))

        const finalLink = await inspectEnvironmentKeys({
            siblingRoot: root,
            templatePath: join(root, '.env.example'),
            instancePath,
        })
        expect(finalLink).toMatchObject({ kind: 'unreadable', file: 'template' })
        expect(JSON.stringify(finalLink)).not.toContain('OUTSIDE_KEY')

        rmSync(join(root, '.env.example'))
        symlinkSync(outside, join(root, 'linked'))
        const ancestorLink = await inspectEnvironmentKeys({
            siblingRoot: root,
            templatePath: join(root, 'linked/.env.example'),
            instancePath,
        })
        expect(ancestorLink).toMatchObject({ kind: 'unreadable', file: 'template' })
        expect(JSON.stringify(ancestorLink)).not.toContain('OUTSIDE_KEY')
    })

    it('refuses a template FIFO without waiting for a writer', async () => {
        const root = workspace()
        const templatePath = join(root, '.env.example')
        execFileSync('mkfifo', [templatePath])
        await expect(
            beforeDelayedFifoWriter(templatePath, () =>
                inspectEnvironmentKeys({
                    siblingRoot: root,
                    templatePath,
                    instancePath: join(root, '.env'),
                }),
            ),
        ).resolves.toMatchObject({
            kind: 'unreadable',
            file: 'template',
            code: 'ENVIRONMENT_FILE_UNREADABLE',
        })
    })

    it('accepts opaque non-UTF-8 RHS bytes but rejects invalid key encoding', async () => {
        const root = workspace()
        const templatePath = join(root, '.env.example')
        const instancePath = join(root, '.env')
        writeFileSync(templatePath, Buffer.from([0x4b, 0x45, 0x59, 0x3d, 0xff, 0xfe, 0x0a]))
        writeFileSync(instancePath, Buffer.from([0x4b, 0x45, 0x59, 0x3d, 0x80, 0x0a]))

        await expect(inspectEnvironmentKeys({ siblingRoot: root, templatePath, instancePath })).resolves.toMatchObject({
            kind: 'fresh',
            requiredKeys: ['KEY'],
            presentKeys: ['KEY'],
        })

        writeFileSync(templatePath, Buffer.from([0xff, 0x4b, 0x45, 0x59, 0x3d, 0x76, 0x0a]))
        await expect(inspectEnvironmentKeys({ siblingRoot: root, templatePath, instancePath })).resolves.toMatchObject({
            kind: 'malformed',
            file: 'template',
            line: 1,
        })
    })
})

describe('environment template health', () => {
    it('judges the cockpit\'s own instances beside the siblings\'', async () => {
        const root = workspace()
        const environmentFiles = [{ template: 'stack.env.example', instance: '.env.stack' }]
        const verdicts = async () => Object.fromEntries((await observeTemplateHealth({
            stackId: `stack:${'0'.repeat(64)}` as never, observedAt: new Date().toISOString(), siblingRoot: root, siblings: [], cockpit: { root, environmentFiles },
        })).map(row => [row.code, row.observed]))
        writeFileSync(join(root, 'stack.env.example'), 'TOKEN={generate:hex:32}\n')

        expect(await verdicts()).toMatchObject({ ENVIRONMENT_FILE_NOT_FOUND: { value: false } })
        writeFileSync(join(root, '.env.stack'), 'OWN_TOOL_TOKEN=private\n')
        expect(await verdicts()).toMatchObject({ ENVIRONMENT_FILE_NOT_FOUND: { value: true }, ENVIRONMENT_KEYS_STALE: { value: false } })
        // A person overrides a key by adding it again further down.
        writeFileSync(join(root, '.env.stack'), 'TOKEN=\nTOKEN=private\n')
        expect(await verdicts()).toMatchObject({ ENVIRONMENT_KEYS_STALE: { value: true } })
        // A key of the person's own stays theirs: only one the template has and the file lacks is a failure.
        writeFileSync(join(root, '.env.stack'), 'OWN_TOOL_TOKEN=private\nTOKEN=private\n')
        expect(await verdicts()).toMatchObject({ ENVIRONMENT_FILE_NOT_FOUND: { value: true }, ENVIRONMENT_KEYS_STALE: { value: true } })
    })
})

describe('environment instance seeding', () => {
    it('publishes exact template bytes once with a private mode and confined report', async () => {
        const root = workspace()
        const template = 'config/.env.example'
        const instance = 'private/.env'
        mkdirSync(join(root, 'config'))
        mkdirSync(join(root, 'private'))
        const bytes = Buffer.from('LABEL=Grüße\nFINAL=no-newline', 'utf8')
        writeFileSync(join(root, template), bytes)
        chmodSync(join(root, template), 0o644)

        const plan = await planEnvironmentSeed({
            siblingRoot: root,
            environmentFile: { template, instance },
        })
        expect(plan.kind).toBe('ready')
        const result = seedEnvironmentInstanceSync(plan)

        expect(result).toEqual({
            kind: 'created',
            siblingRoot: root,
            destination: join(realpathSync(root), instance),
        })
        expect(readFileSync(join(root, instance))).toEqual(bytes)
        expect(statSync(join(root, instance)).mode & 0o777).toBe(0o600)
        expect(JSON.stringify(result)).not.toContain('Grüße')
        expect(JSON.stringify(result)).not.toContain('no-newline')
    })

    it('does nothing for an empty environment declaration', async () => {
        const root = workspace()
        const before = statSync(root).mtimeMs
        const plan = await planEnvironmentSeed({ siblingRoot: root })

        expect(plan).toEqual({ kind: 'none' })
        expect(seedEnvironmentInstanceSync(plan)).toEqual({ kind: 'none' })
        expect(statSync(root).mtimeMs).toBe(before)
    })

    it('fills each generation token with fresh bytes and leaves the rest of the template as it is', async () => {
        const root = workspace()
        const literal = [
            '# SESSION_KEY={generate:hex:32}',
            'PLAIN=value',
            'NOTED=value # was {generate:hex:32}',
            'REFERENCE=${generate:-fallback}',
        ]
        writeFileSync(join(root, '.env.example'), [
            ...literal,
            'SESSION_KEY={generate:hex:32}',
            'WEBHOOK_SECRET=whsec_{generate:base64:24}',
            'DATABASE_URL="postgres://shop:{generate:hex:16}@db/shop#{generate:hex:16}" # local',
            '',
        ].join('\n'))
        const plan = await planEnvironmentSeed({ siblingRoot: root, environmentFile: { template: '.env.example', instance: '.env' } })

        const result = seedEnvironmentInstanceSync(plan)

        const lines = readFileSync(join(root, '.env'), 'utf8').split('\n')
        expect(lines.slice(0, 4)).toEqual(literal)
        const session = /^SESSION_KEY=([0-9a-f]{64})$/.exec(lines[4]!)?.[1]
        const webhook = /^WEBHOOK_SECRET=whsec_([A-Za-z0-9+/]{32})$/.exec(lines[5]!)?.[1]
        const database = /^DATABASE_URL="postgres:\/\/shop:([0-9a-f]{32})@db\/shop#([0-9a-f]{32})" # local$/.exec(lines[6]!)
        expect([session, webhook, database?.[1], database?.[2]]).not.toContain(undefined)
        expect(database![1]).not.toBe(database![2])
        expect(statSync(join(root, '.env')).mode & 0o777).toBe(0o600)
        expect(result).toEqual({ kind: 'created', siblingRoot: root, destination: join(realpathSync(root), '.env') })
    })

    // An agent that takes a worktree cannot supply a vendor's key, so its stack would wait for a person to fill the same line twice.
    it('gives a linked worktree what a person filled in the main checkout, and values of its own for the rest', async () => {
        const main = join(workspace(), 'main')
        const worktree = join(main, '..', 'worktree')
        const git = (...args: string[]) => execFileSync('git', ['-C', main, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args])
        execFileSync('git', ['init', '--quiet', main])
        const template = ['VENDOR_KEY="[fill in]"', 'PLAIN=value', 'UNFILLED=', 'SESSION_KEY={generate:hex:16}', '']
        writeFileSync(join(main, '.env.example'), template.join('\n'))
        git('add', '.env.example')
        git('commit', '--quiet', '-m', 'template')
        git('worktree', 'add', '--quiet', '--detach', worktree)
        const environmentFile = { template: '.env.example', instance: '.env' }
        const seed = async () => seedEnvironmentInstanceSync(await planEnvironmentSeed({ siblingRoot: worktree, environmentFile }))

        expect((await seed()).kind).toBe('created')
        expect(readFileSync(join(worktree, '.env'), 'utf8')).toMatch(/^VENDOR_KEY="\[fill in\]"\nPLAIN=value\n/)
        rmSync(join(worktree, '.env'))

        const kept = 'a'.repeat(32)
        writeFileSync(join(main, '.env'), `VENDOR_KEY="filled" # mine\nPLAIN=value\nSESSION_KEY=${kept}\nEXTRA=1\n`)
        const result = await seed()

        expect(result.kind).toBe('created')
        expect(JSON.stringify(result)).not.toContain('filled')
        const lines = readFileSync(join(worktree, '.env'), 'utf8').split('\n')
        expect(lines.slice(0, 3)).toEqual(['VENDOR_KEY="filled" # mine', 'PLAIN=value', 'UNFILLED='])
        expect(lines[3]).toMatch(/^SESSION_KEY=[0-9a-f]{32}$/)
        expect(lines[3]).not.toContain(kept)
        expect(lines.slice(4)).toEqual([''])

        writeFileSync(join(worktree, '.env.example'), [...template.slice(0, -1), 'EXTRA=', ''].join('\n'))
        chmodSync(join(worktree, '.env'), 0o644)
        expect(await seed()).toMatchObject({ kind: 'appended', addedKeys: ['EXTRA'] })
        expect(readFileSync(join(worktree, '.env'), 'utf8').endsWith('\nEXTRA=1\n')).toBe(true)
        expect(statSync(join(worktree, '.env')).mode & 0o777).toBe(0o600)

        // A file setup would not add a key to itself is not one to take values from, and a placeholder would hide that.
        rmSync(join(worktree, '.env'))
        writeFileSync(join(main, '.env'), 'VENDOR_KEY="one\ntwo"\n')
        expect(await seed()).toMatchObject({ kind: 'refusal', code: 'ENVIRONMENT_FILE_MALFORMED', path: join(realpathSync(main), '.env') })
        expect(existsSync(join(worktree, '.env'))).toBe(false)

        writeFileSync(join(main, '.env'), 'VENDOR_KEY=\nVENDOR_KEY=override\n')
        expect((await seed()).kind).toBe('created')
        expect(readFileSync(join(worktree, '.env'), 'utf8').split('\n')[0]).toBe('VENDOR_KEY=override')
    })

    it('finds the main checkout of a cockpit kept below the top of a worktree, and follows no link out of it', async () => {
        const main = join(workspace(), 'main')
        const worktree = join(main, '..', 'worktree')
        const git = (...args: string[]) => execFileSync('git', ['-C', main, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args])
        execFileSync('git', ['init', '--quiet', main])
        mkdirSync(join(main, 'tools/env'), { recursive: true })
        writeFileSync(join(main, 'tools/.env.example'), 'VENDOR_KEY=\n')
        git('add', '.')
        git('commit', '--quiet', '-m', 'template')
        git('worktree', 'add', '--quiet', '--detach', worktree)
        const environmentFile = { template: '.env.example', instance: 'env/.env' }
        const seed = async () => seedEnvironmentInstanceSync(await planEnvironmentSeed({ siblingRoot: join(worktree, 'tools'), environmentFile }))
        writeFileSync(join(main, 'tools/env/.env'), 'VENDOR_KEY=filled\n')

        expect((await seed()).kind).toBe('created')
        expect(readFileSync(join(worktree, 'tools/env/.env'), 'utf8')).toBe('VENDOR_KEY=filled\n')

        rmSync(join(worktree, 'tools/env/.env'))
        renameSync(join(main, 'tools/env'), join(main, '../elsewhere'))
        symlinkSync(join(main, '../elsewhere'), join(main, 'tools/env'))
        expect((await seed()).kind).toBe('refusal')
        expect(existsSync(join(worktree, 'tools/env/.env'))).toBe(false)
    })

    it.each([
        ['an unknown encoding', 'TOKEN={generate:base58:32}', 'TOKEN'],
        ['too few bytes', 'TOKEN={generate:hex:15}', 'TOKEN'],
        ['too many bytes', 'TOKEN=prefix-{generate:base64:65}', 'TOKEN'],
        ['no byte count', 'TOKEN={generate:hex}', 'TOKEN'],
        ['a token outside a value', '{generate:hex:32}', undefined],
    ])('refuses a generation token with %s by line and key, and writes nothing', async (_label, line, key) => {
        const root = workspace()
        writeFileSync(join(root, '.env.example'), `GOOD={generate:hex:32}\n${line}\n`)
        const plan = await planEnvironmentSeed({ siblingRoot: root, environmentFile: { template: '.env.example', instance: '.env' } })

        expect(seedEnvironmentInstanceSync(plan)).toEqual({
            kind: 'refusal', code: 'ENVIRONMENT_FILE_MALFORMED', path: join(realpathSync(root), '.env.example'), line: 2, ...(key ? { key } : {}),
        })
        expect(readdirSync(root)).toEqual(['.env.example'])
    })

    it('creates the instance\'s missing directories for the owner alone, and none when the template is refused', async () => {
        const root = workspace()
        const environmentFile = { template: '.env.example', instance: 'env/.secrets/stack/.env' }
        mkdirSync(join(root, 'env'))
        writeFileSync(join(root, '.env.example'), 'TOKEN={generate:hex:8}\n')
        expect(seedEnvironmentInstanceSync(await planEnvironmentSeed({ siblingRoot: root, environmentFile }))).toMatchObject({ code: 'ENVIRONMENT_FILE_MALFORMED' })
        expect(readdirSync(join(root, 'env'))).toEqual([])

        writeFileSync(join(root, '.env.example'), 'TOKEN={generate:hex:32}\n')
        const result = seedEnvironmentInstanceSync(await planEnvironmentSeed({ siblingRoot: root, environmentFile }))

        expect(result).toEqual({ kind: 'created', siblingRoot: root, destination: join(realpathSync(root), environmentFile.instance) })
        expect(readFileSync(join(root, environmentFile.instance), 'utf8')).toMatch(/^TOKEN=[0-9a-f]{64}\n$/)
        for (const path of ['env/.secrets', 'env/.secrets/stack']) expect(statSync(join(root, path)).mode & 0o777).toBe(0o700)
        expect((await planEnvironmentSeed({ siblingRoot: root, environmentFile })).kind).toBe('unchanged')
    })

    it.each([
        ['a link', 'SETUP_PATH_SYMLINK', (path: string, outside: string) => symlinkSync(outside, path)],
        ['a file', 'SETUP_PATH_TYPE_INVALID', (path: string) => writeFileSync(path, '')],
    ])('names %s in place of a directory the instance needs, before the plan and after it', async (_label, code, block) => {
        const root = workspace()
        const outside = workspace()
        const plan = () => planEnvironmentSeed({ siblingRoot: root, environmentFile: { template: '.env.example', instance: 'env/.secrets/.env' } })
        writeFileSync(join(root, '.env.example'), 'TOKEN=\n')
        mkdirSync(join(root, 'env'))
        const early = await plan()
        block(join(root, 'env/.secrets'), outside)

        expect(await plan()).toEqual({ kind: 'refusal', code, path: join(realpathSync(root), 'env/.secrets') })
        expect(seedEnvironmentInstanceSync(early)).toMatchObject({ kind: 'refusal', code: 'TEMPLATE_PATH_OUTSIDE_ROOT' })
        expect(readdirSync(outside)).toEqual([])
    })

    it('appends exactly the keys a template gained and leaves every existing byte in place', async () => {
        const root = workspace()
        const environmentFile = { template: '.env.example', instance: '.env' }
        const instancePath = join(root, '.env')
        writeFileSync(join(root, '.env.example'), 'PRESENT=public\nADDED=plain # kept\nMISSING={generate:hex:32}\n')
        const original = 'OWN=private-canary\nPRESENT=private-secret'
        writeFileSync(instancePath, original, { mode: 0o640 })
        const before = statSync(instancePath)

        const plan = await planEnvironmentSeed({ siblingRoot: root, environmentFile })
        const result = seedEnvironmentInstanceSync(plan)

        expect(result).toEqual({ kind: 'appended', siblingRoot: root, destination: join(realpathSync(root), '.env'), addedKeys: ['ADDED', 'MISSING'] })
        const written = readFileSync(instancePath, 'utf8')
        expect(written.startsWith(`${original}\nADDED=plain # kept\nMISSING=`)).toBe(true)
        expect(written.slice(`${original}\nADDED=plain # kept\n`.length)).toMatch(/^MISSING=[0-9a-f]{64}\n$/)
        expect(statSync(instancePath)).toMatchObject({ ino: before.ino, mode: before.mode })
        // The next run finds nothing missing, so a generated value is never replaced.
        const again = await planEnvironmentSeed({ siblingRoot: root, environmentFile })
        expect(again.kind).toBe('unchanged')
        seedEnvironmentInstanceSync(again)
        expect(readFileSync(instancePath, 'utf8')).toBe(written)
    })

    it('leaves an instance alone where its template is not one assignment per line', async () => {
        const root = workspace()
        const environmentFile = { template: '.env.example', instance: '.env' }
        writeFileSync(join(root, '.env.example'), 'CERTIFICATE="first\nsecond"\n')

        expect(seedEnvironmentInstanceSync(await planEnvironmentSeed({ siblingRoot: root, environmentFile })).kind).toBe('created')

        expect((await planEnvironmentSeed({ siblingRoot: root, environmentFile })).kind).toBe('unchanged')
    })

    it.each([
        ['a double-quoted value', 'CERT="first\nPART=last"\n'],
        ['a single-quoted value', "CERT= 'first\nPART=last'\n"],
        ['a backquoted value', 'CERT=`first\nPART=last`\n'],
        ['a triple-quoted value', 'CERT="""first\nPART=last"""\n'],
        ['an escaped quote', 'CERT="first\\"\nPART=last"\n'],
    ])('reads no key inside %s that spans lines, in the template or the instance', async (_label, spanning) => {
        const root = workspace()
        const instancePath = join(root, '.env')
        const plan = () => planEnvironmentSeed({ siblingRoot: root, environmentFile: { template: '.env.example', instance: '.env' } })
        writeFileSync(join(root, '.env.example'), spanning)
        writeFileSync(instancePath, 'PART=own\n')
        expect(seedEnvironmentInstanceSync(await plan())).toMatchObject({ kind: 'unchanged' })
        expect(readFileSync(instancePath, 'utf8')).toBe('PART=own\n')

        writeFileSync(join(root, '.env.example'), 'CERT=\nPART=\nADDED=\n')
        writeFileSync(instancePath, `OWN=\n${spanning}`)
        expect(await plan()).toEqual({ kind: 'refusal', code: 'ENVIRONMENT_FILE_MALFORMED', path: join(realpathSync(root), '.env'), line: 2 })
    })

    it('appends beside values whose quotes close on their own line', async () => {
        const root = workspace()
        const original = 'A="it\'s" # don\'t\nB=\'say "hi"\'\nC="a\\"b"\nD="""x"""\nE=it\'s\nF=""\n'
        writeFileSync(join(root, '.env.example'), 'A=\nB=\nC=\nD=\nE=\nF=\nADDED="one"\n')
        writeFileSync(join(root, '.env'), original)

        const result = seedEnvironmentInstanceSync(await planEnvironmentSeed({ siblingRoot: root, environmentFile: { template: '.env.example', instance: '.env' } }))

        expect(result).toMatchObject({ kind: 'appended', addedKeys: ['ADDED'] })
        expect(readFileSync(join(root, '.env'), 'utf8')).toBe(`${original}ADDED="one"\n`)
    })

    it.each([['no instance', undefined], ['an instance', 'KEY=own\n']])('names a template it cannot read, or that is too large, with %s', async (_label, existing) => {
        const root = workspace()
        const templatePath = join(root, '.env.example')
        const files = existing === undefined ? ['.env.example'] : ['.env', '.env.example']
        const plan = () => planEnvironmentSeed({ siblingRoot: root, environmentFile: { template: '.env.example', instance: '.env' } })
        if (existing !== undefined) writeFileSync(join(root, '.env'), existing)
        writeFileSync(templatePath, `KEY=${'x'.repeat(LIMIT)}\n`)
        expect(await plan()).toEqual({ kind: 'refusal', code: 'ENVIRONMENT_FILE_TOO_LARGE', path: join(realpathSync(root), '.env.example') })

        writeFileSync(templatePath, 'KEY=\nADDED=\n')
        chmodSync(templatePath, 0)
        // Root reads a file whatever its mode.
        if (process.getuid?.() !== 0) expect(await plan()).toEqual({ kind: 'refusal', code: 'ENVIRONMENT_FILE_UNREADABLE', path: join(realpathSync(root), '.env.example') })
        expect(readdirSync(root).sort()).toEqual(files)
    })

    it('writes nothing when the filled-in instance would pass the limit its readers keep', async () => {
        const root = workspace()
        const templatePath = join(root, '.env.example')
        const instancePath = join(root, '.env')
        const environmentFile = { template: '.env.example', instance: '.env' }
        const token = 'TOKEN={generate:hex:64}\n'
        const seed = async () => seedEnvironmentInstanceSync(await planEnvironmentSeed({ siblingRoot: root, environmentFile }))
        const generatedLine = 'TOKEN=\n'.length + 128
        const padded = (length: number) => `PAD=${'x'.repeat(length - 'PAD=\n'.length)}\n`

        writeFileSync(templatePath, padded(LIMIT - generatedLine + 1) + token)
        expect(await seed()).toEqual({ kind: 'refusal', code: 'ENVIRONMENT_FILE_TOO_LARGE', path: join(realpathSync(root), '.env.example') })
        expect(readdirSync(root)).toEqual(['.env.example'])

        // One byte less is exactly the limit, which the next run still reads.
        writeFileSync(templatePath, padded(LIMIT - generatedLine) + token)
        expect(await seed()).toMatchObject({ kind: 'created' })
        expect(statSync(instancePath).size).toBe(LIMIT)
        expect(await seed()).toMatchObject({ kind: 'unchanged' })

        writeFileSync(templatePath, `PAD=\n${token}`)
        const own = padded(LIMIT - generatedLine + 1)
        writeFileSync(instancePath, own)
        expect(await seed()).toEqual({ kind: 'refusal', code: 'ENVIRONMENT_FILE_TOO_LARGE', path: join(realpathSync(root), '.env') })
        expect(readFileSync(instancePath, 'utf8') === own).toBe(true)
    })

    it('refuses to append to an instance it cannot read key by key, that changed since the plan, or that has another name', async () => {
        const root = workspace()
        const instancePath = join(root, '.env')
        const destination = join(realpathSync(root), '.env')
        const plan = () => planEnvironmentSeed({ siblingRoot: root, environmentFile: { template: '.env.example', instance: '.env' } })
        writeFileSync(join(root, '.env.example'), 'PRESENT=\nMISSING=\n')
        writeFileSync(instancePath, 'PRESENT=one\nprivate-canary\n')
        expect(await plan()).toEqual({ kind: 'refusal', code: 'ENVIRONMENT_FILE_MALFORMED', path: destination, line: 2 })
        writeFileSync(instancePath, 'PRESENT=one\nPRESENT=two\n')
        expect(await plan()).toMatchObject({ kind: 'append', missingKeys: ['MISSING'] })

        writeFileSync(instancePath, 'PRESENT=one\n')
        const stale = await plan()
        writeFileSync(instancePath, 'PRESENT=one\nMISSING=two\n')
        expect(seedEnvironmentInstanceSync(stale)).toEqual({ kind: 'refusal', code: 'ENVIRONMENT_SEED_PRECONDITION_CHANGED', path: destination })
        expect(readFileSync(instancePath, 'utf8')).toBe('PRESENT=one\nMISSING=two\n')

        writeFileSync(instancePath, 'PRESENT=one\n')
        linkSync(instancePath, join(root, 'other-name'))
        expect(seedEnvironmentInstanceSync(await plan())).toEqual({ kind: 'refusal', code: 'TEMPLATE_PATH_OUTSIDE_ROOT', path: destination })
        expect(readFileSync(instancePath, 'utf8')).toBe('PRESENT=one\n')
    })

    it('lets exactly one racing creator publish and never exposes a partial file', async () => {
        const root = workspace()
        const template = '.env.example'
        const instance = '.env'
        const bytes = Buffer.alloc(512 * 1024, 0x61)
        writeFileSync(join(root, template), bytes)
        const plan = await planEnvironmentSeed({
            siblingRoot: root,
            environmentFile: { template, instance },
        })
        expect(plan.kind).toBe('ready')

        const observedLengths: number[] = []
        const observer = setInterval(() => {
            if (existsSync(join(root, instance))) observedLengths.push(statSync(join(root, instance)).size)
        }, 0)
        const results = [seedEnvironmentInstanceSync(plan), seedEnvironmentInstanceSync(plan)]
        clearInterval(observer)
        observedLengths.push(statSync(join(root, instance)).size)

        expect(results.map((result) => result.kind).sort()).toEqual(['created', 'unchanged'])
        expect(readFileSync(join(root, instance))).toEqual(bytes)
        expect(observedLengths.every((length) => length === bytes.length)).toBe(true)
        expect(readdirSync(root).filter((name) => name.includes('.cockpit-seed-'))).toEqual([])
    })

    it('preserves unrelated bytes created by a racer after planning', async () => {
        const root = workspace()
        writeFileSync(join(root, '.env.example'), 'KEY=template\n')
        const plan = await planEnvironmentSeed({
            siblingRoot: root,
            environmentFile: { template: '.env.example', instance: '.env' },
        })
        expect(plan.kind).toBe('ready')
        const raced = Buffer.from('KEY=racer-secret\n')
        writeFileSync(join(root, '.env'), raced)

        expect(seedEnvironmentInstanceSync(plan)).toMatchObject({ kind: 'unchanged' })
        expect(readFileSync(join(root, '.env'))).toEqual(raced)
        expect(readdirSync(root).filter((name) => name.includes('.cockpit-seed-'))).toEqual([])
    })

    it.each(['source hard-link', 'symbolic link', 'directory'] as const)(
        'refuses a racing %s at the destination',
        async (racer) => {
            const root = workspace()
            const template = join(root, '.env.example')
            const destination = join(root, '.env')
            writeFileSync(template, 'KEY=template\n')
            const plan = await planEnvironmentSeed({
                siblingRoot: root,
                environmentFile: { template: '.env.example', instance: '.env' },
            })
            expect(plan.kind).toBe('ready')

            if (racer === 'source hard-link') linkSync(template, destination)
            else if (racer === 'symbolic link') symlinkSync(template, destination)
            else mkdirSync(destination)
            const racedIdentity = lstatSync(destination, { bigint: true })

            expect(seedEnvironmentInstanceSync(plan)).toMatchObject({
                kind: 'refusal',
                code:
                    racer === 'source hard-link'
                        ? 'ENVIRONMENT_SEED_PRECONDITION_CHANGED'
                        : 'TEMPLATE_PATH_OUTSIDE_ROOT',
            })
            const preservedIdentity = lstatSync(destination, { bigint: true })
            expect([preservedIdentity.dev, preservedIdentity.ino, preservedIdentity.mode]).toEqual([
                racedIdentity.dev,
                racedIdentity.ino,
                racedIdentity.mode,
            ])
            expect(readdirSync(root).filter((name) => name.includes('.cockpit-seed-'))).toEqual([])
        },
    )

    it('refuses a racing destination FIFO without waiting for a writer', async () => {
        const root = workspace()
        const destination = join(root, '.env')
        writeFileSync(join(root, '.env.example'), 'KEY=template\n')
        const plan = await planEnvironmentSeed({
            siblingRoot: root,
            environmentFile: { template: '.env.example', instance: '.env' },
        })
        expect(plan.kind).toBe('ready')
        execFileSync('mkfifo', [destination])
        await expect(
            beforeDelayedFifoWriter(destination, () => seedEnvironmentInstanceSync(plan)),
        ).resolves.toMatchObject({ kind: 'refusal', code: 'TEMPLATE_PATH_OUTSIDE_ROOT' })
    })

    it.each([
        { template: '../outside.example', instance: '.env' },
        { template: '.env.example', instance: '../outside.env' },
        { template: '/absolute.example', instance: '.env' },
        { template: '.env.example', instance: '/absolute.env' },
        { template: '.env.example', instance: '.env.example' },
    ])('refuses traversal, absolute paths, and lexical aliasing: %o', async (environmentFile) => {
        const root = workspace()
        writeFileSync(join(root, '.env.example'), 'KEY=value\n')
        const result = await planEnvironmentSeed({ siblingRoot: root, environmentFile })
        expect(result).toMatchObject({ kind: 'refusal', code: 'TEMPLATE_PATH_OUTSIDE_ROOT' })
        expect(existsSync(join(root, '.env'))).toBe(false)
    })

    it('refuses symlink components and a hard-link alias before writing', async () => {
        const root = workspace()
        const outside = workspace()
        writeFileSync(join(outside, '.env.example'), 'KEY=outside\n')
        symlinkSync(outside, join(root, 'linked'))

        await expect(planEnvironmentSeed({
            siblingRoot: root,
            environmentFile: { template: 'linked/.env.example', instance: '.env' },
        })).resolves.toMatchObject({ kind: 'refusal', code: 'TEMPLATE_PATH_OUTSIDE_ROOT' })

        rmSync(join(root, 'linked'))
        writeFileSync(join(root, '.env.example'), 'KEY=value\n')
        linkSync(join(root, '.env.example'), join(root, '.env'))
        await expect(planEnvironmentSeed({
            siblingRoot: root,
            environmentFile: { template: '.env.example', instance: '.env' },
        })).resolves.toMatchObject({ kind: 'refusal', code: 'TEMPLATE_PATH_OUTSIDE_ROOT' })

        rmSync(join(root, '.env'))
        symlinkSync(join(outside, '.env.example'), join(root, '.env'))
        await expect(planEnvironmentSeed({
            siblingRoot: root,
            environmentFile: { template: '.env.example', instance: '.env' },
        })).resolves.toMatchObject({ kind: 'refusal', code: 'TEMPLATE_PATH_OUTSIDE_ROOT' })
    })

    it('revalidates the resolved plan and refuses a parent swapped for a symlink', async () => {
        const root = workspace()
        const outside = workspace()
        mkdirSync(join(root, 'config'))
        mkdirSync(join(root, 'private'))
        writeFileSync(join(root, 'config/.env.example'), 'KEY=value\n')
        const plan = await planEnvironmentSeed({
            siblingRoot: root,
            environmentFile: { template: 'config/.env.example', instance: 'private/.env' },
        })
        expect(plan.kind).toBe('ready')
        rmSync(join(root, 'private'), { recursive: true })
        symlinkSync(outside, join(root, 'private'))

        expect(seedEnvironmentInstanceSync(plan)).toMatchObject({
            kind: 'refusal',
            code: 'TEMPLATE_PATH_OUTSIDE_ROOT',
        })
        expect(existsSync(join(outside, '.env'))).toBe(false)
    })

    it('pins the destination directory before a parent-name swap can redirect publication or cleanup', async () => {
        const root = workspace()
        const outside = workspace()
        const parent = join(root, 'private')
        const movedParent = join(root, 'private-moved')
        mkdirSync(parent)
        writeFileSync(join(root, '.env.example'), 'KEY=value\n')
        writeFileSync(join(outside, '.env'), 'KEY=unrelated\n')
        const plan = await planEnvironmentSeed({
            siblingRoot: root,
            environmentFile: { template: '.env.example', instance: 'private/.env' },
        })
        expect(plan.kind).toBe('ready')

        const changeDirectory = process.chdir.bind(process)
        let swapped = false
        const chdir = vi.spyOn(process, 'chdir').mockImplementation((path) => {
            changeDirectory(path)
            if (!swapped && realpathSync('.') === realpathSync(parent)) {
                renameSync(parent, movedParent)
                symlinkSync(outside, parent)
                swapped = true
            }
        })
        try {
            expect(seedEnvironmentInstanceSync(plan)).toMatchObject({
                kind: 'refusal',
                code: 'TEMPLATE_PATH_OUTSIDE_ROOT',
            })
        } finally {
            chdir.mockRestore()
        }

        expect(swapped).toBe(true)
        expect(existsSync(join(movedParent, '.env'))).toBe(false)
        expect(readFileSync(join(outside, '.env'), 'utf8')).toBe('KEY=unrelated\n')
    })

    it('refuses a source ancestor swapped to an outside hard-link alias after planning', async () => {
        const root = workspace()
        const outside = workspace()
        mkdirSync(join(root, 'config'))
        writeFileSync(join(root, 'config/.env.example'), 'KEY=value\n')
        linkSync(join(root, 'config/.env.example'), join(outside, '.env.example'))
        const plan = await planEnvironmentSeed({
            siblingRoot: root,
            environmentFile: { template: 'config/.env.example', instance: '.env' },
        })
        expect(plan.kind).toBe('ready')
        rmSync(join(root, 'config'), { recursive: true })
        symlinkSync(outside, join(root, 'config'))

        expect(seedEnvironmentInstanceSync(plan)).toMatchObject({
            kind: 'refusal',
            code: 'TEMPLATE_PATH_OUTSIDE_ROOT',
        })
        expect(existsSync(join(root, '.env'))).toBe(false)
    })

    it('refuses a racing source FIFO without waiting for a writer', async () => {
        const root = workspace()
        const template = join(root, '.env.example')
        writeFileSync(template, 'KEY=template\n')
        const plan = await planEnvironmentSeed({
            siblingRoot: root,
            environmentFile: { template: '.env.example', instance: '.env' },
        })
        expect(plan.kind).toBe('ready')

        const changeDirectory = process.chdir.bind(process)
        let swapped = false
        const chdir = vi.spyOn(process, 'chdir').mockImplementation((path) => {
            changeDirectory(path)
            if (!swapped && realpathSync('.') === realpathSync(root)) {
                rmSync(template)
                execFileSync('mkfifo', [template])
                swapped = true
            }
        })
        try {
            await expect(
                beforeDelayedFifoWriter(template, () => seedEnvironmentInstanceSync(plan)),
            ).resolves.toMatchObject({ kind: 'refusal', code: 'ENVIRONMENT_SEED_PRECONDITION_CHANGED' })
        } finally {
            chdir.mockRestore()
        }
        expect(swapped).toBe(true)
        expect(existsSync(join(root, '.env'))).toBe(false)
    })

    it('refuses a template replaced after planning without publishing bytes', async () => {
        const root = workspace()
        writeFileSync(join(root, '.env.example'), 'KEY=first\n')
        const plan = await planEnvironmentSeed({
            siblingRoot: root,
            environmentFile: { template: '.env.example', instance: '.env' },
        })
        expect(plan.kind).toBe('ready')
        rmSync(join(root, '.env.example'))
        writeFileSync(join(root, '.env.example'), 'KEY=second\n')

        expect(seedEnvironmentInstanceSync(plan)).toMatchObject({
            kind: 'refusal',
            code: 'ENVIRONMENT_SEED_PRECONDITION_CHANGED',
        })
        expect(existsSync(join(root, '.env'))).toBe(false)
    })

    it('refuses a same-size in-place template rewrite even when its modification time is restored', async () => {
        const root = workspace()
        const template = join(root, '.env.example')
        const fixedTime = 1_700_000_000
        writeFileSync(template, 'KEY=alpha\n')
        utimesSync(template, fixedTime, fixedTime)
        const plan = await planEnvironmentSeed({
            siblingRoot: root,
            environmentFile: { template: '.env.example', instance: '.env' },
        })
        expect(plan.kind).toBe('ready')

        writeFileSync(template, 'KEY=omega\n')
        utimesSync(template, fixedTime, fixedTime)

        expect(seedEnvironmentInstanceSync(plan)).toMatchObject({
            kind: 'refusal',
            code: 'ENVIRONMENT_SEED_PRECONDITION_CHANGED',
        })
        expect(existsSync(join(root, '.env'))).toBe(false)
    })
})
