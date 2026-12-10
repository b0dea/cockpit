import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { expect } from 'vitest'
import { parseNpmPackJson } from '../npm-pack-json.js'

// Adopter journeys drive cockpit the way an adopter does: the packed tarball installed into a fresh
// product repository, every command a separate process of the installed launcher, against a fake
// `docker` first on PATH. They import nothing from cockpit's source, so they keep passing while its
// internals are rewritten, and they assert only what a user sees: exit codes, diagnostic codes,
// files and the Docker calls made. The tarball packs dist as built, so run `npm run build` first.

const repositoryRoot = fileURLToPath(new URL('../../../../../', import.meta.url))
const fakeDocker = fileURLToPath(new URL('./fake-docker.mjs', import.meta.url))
const yamlParser = pathToFileURL(join(repositoryRoot, 'node_modules/yaml/dist/index.js')).href

// One scratch directory per test file holds every product, home and fake daemon.
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'cockpit-journey-')))

// Each machine has its own fake daemon, but the ports its containers publish are this host's, and
// test files run in parallel workers, often beside another checkout's suite. When every product
// leased the same family, one journey's listener took a port another had just probed free, before
// that one's `up` bound it, and its stack failed to start. A harness instance owns one slot: it
// holds 127.0.0.1:19900+slot, which the kernel grants one process at a time and frees when that
// process ends, and its products lease from 20000+slot upward in steps of 100, which no other slot's
// family reaches.
async function reservePortSlot(): Promise<{ base: number; release: () => void }> {
    for (let slot = 1; slot < 100; slot += 1) {
        const holder = createServer()
        const held = await new Promise<boolean>((resolveHeld, rejectHeld) => {
            holder.once('error', (error: NodeJS.ErrnoException) => error.code === 'EADDRINUSE' ? resolveHeld(false) : rejectHeld(error))
            holder.listen(19_900 + slot, '127.0.0.1', () => resolveHeld(true))
        })
        if (!held) continue
        // Holding the slot must not keep a worker alive once its file is done.
        holder.unref()
        return { base: 20_000 + slot, release: () => holder.close() }
    }
    throw new Error('every journey port slot, 127.0.0.1:19901-19999, is held by another process; let other journey runs finish')
}
const portSlot = await reservePortSlot()

/** Removes the scratch tree; a fake container's port listener ends itself once its daemon's state is gone. */
export function removeScratch(): void {
    portSlot.release()
    rmSync(scratch, { recursive: true, force: true })
}

let tarball: string | undefined
function packedTarball(): string {
    if (tarball) return tarball
    // The tarball packs dist as built; a source edit since the build would be silently untested.
    const source = join(repositoryRoot, 'packages/cockpit/src')
    const built = statSync(join(repositoryRoot, 'packages/cockpit/dist/cli.js')).mtimeMs
    const stale = readdirSync(source, { recursive: true, encoding: 'utf8' })
        .find((path) => /(?<!\.test)\.ts$/.test(path) && !path.startsWith('test-support') && statSync(join(source, path)).mtimeMs > built)
    if (stale) throw new Error(`packages/cockpit/src/${stale} changed after the last build; run npm run build before the journeys`)
    const destination = join(scratch, 'pack')
    mkdirSync(destination)
    const output = execFileSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', destination], {
        cwd: join(repositoryRoot, 'packages/cockpit'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, npm_config_cache: join(scratch, 'npm-cache') },
    })
    tarball = join(destination, parseNpmPackJson(output).filename)
    return tarball
}

// What `npm install --save-dev --save-exact` lays out, without the registry: the tarball's bytes,
// its declared dependencies beside it and the .bin link. Under pnpm the package lives in
// node_modules/.pnpm behind a symlink, .bin holds a shell shim, and a pnpm lockfile is present.
// `version` stands for another release: the same bytes, whose manifest names that version.
function install(root: string, layout: 'npm' | 'pnpm', version?: string): void {
    const modules = join(root, 'node_modules')
    const store = layout === 'npm' ? modules : join(modules, '.pnpm/@b00dea+cockpit/node_modules')
    const installed = join(store, '@b00dea/cockpit')
    mkdirSync(installed, { recursive: true })
    execFileSync('tar', ['-xzf', packedTarball(), '-C', installed, '--strip-components=1'])
    const manifest = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8')) as { version: string; dependencies: Record<string, string> }
    if (version !== undefined) {
        manifest.version = version
        writeFileSync(join(installed, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
    }
    for (const dependency of Object.keys(manifest.dependencies)) {
        cpSync(join(repositoryRoot, 'node_modules', dependency), join(store, dependency), { recursive: true })
    }
    mkdirSync(join(modules, '.bin'), { recursive: true })
    if (layout === 'npm') {
        symlinkSync('../@b00dea/cockpit/bin/cockpit.mjs', join(modules, '.bin/cockpit'))
    } else {
        mkdirSync(join(modules, '@b00dea'))
        symlinkSync('../.pnpm/@b00dea+cockpit/node_modules/@b00dea/cockpit', join(modules, '@b00dea/cockpit'))
        writeFileSync(join(modules, '.bin/cockpit'), [
            '#!/bin/sh', 'basedir=$(dirname "$0")',
            'exec node "$basedir/../.pnpm/@b00dea+cockpit/node_modules/@b00dea/cockpit/bin/cockpit.mjs" "$@"', '',
        ].join('\n'), { mode: 0o755 })
        writeFileSync(join(root, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n")
    }
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    pkg.devDependencies = { '@b00dea/cockpit': manifest.version }
    writeFileSync(join(root, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`)
}

// A synthetic product: one app directory bind-mounted into one service, a resettable volume beside
// one that is not, with a seed that refills it, so an agent may apply a reset, a unit stage and a
// stage that needs the running stack, and team instructions.
export const PRODUCT_FILES: Readonly<Record<string, string>> = {
    'compose.yml': `services:
  app:
    image: node:22-alpine
    command: ["sh", "-c", "echo app listening; while :; do sleep 3600; done"]
    ports: ["127.0.0.1:\${APP_PORT:-4100}:3000"]
    volumes: ["./app:/app", "data:/data", "cache:/cache"]
    healthcheck:
      test: ["CMD", "true"]
      interval: 1s
volumes:
  data: {}
  cache: {}
`,
    'cockpit.toml': `[cockpit]
name = "shop"
siblings_root = "."

[[sibling]]
slug = "app"
dir = "app"
mount = "always"
acquire = "none"
var = "APP_DIR"
purpose = "Synthetic app"

[ports.bases]
APP_PORT = 4100

[environment]
compose_files = ["compose.yml"]
addressing = "port"
authentication = "none"
posture_requirements = [{ requirement = "leased-localhost-ports", addressing = "port" }]
resettable_volumes = ["data"]
seed = { argv = ["node", "seed.mjs"], timeout_seconds = 60 }

[environment.machine]
runtime_memory_mb = 512
runtime_cpus = 1
free_disk_mb = 1024
cold_start_seconds = 120

[testing]
stages = [
  { id = "unit", command = ["npm", "test"], requires_stack = false, select = { test = ["--", "{value}"] } },
  { id = "smoke", command = ["node", "smoke.mjs"], requires_stack = true },
]
gates = [
  { id = "unit", tier = "targeted", stages = ["unit"], changes = "Isolated behaviour of the app" },
  { id = "all", tier = "full", stages = ["unit", "smoke"], changes = "Shared behaviour of the running app" },
]

[work]
grading = "checks"
`,
    'package.json': `${JSON.stringify({ name: 'shop', private: true, scripts: { test: 'node test.mjs' } }, null, 2)}\n`,
    'test.mjs': "console.log('1 test passed')\n",
    'smoke.mjs': "console.log('smoke passed')\n",
    'seed.mjs': "console.log('seeded')\n",
    'AGENTS.md': '# Shop\n\nTeam notes stay outside the regions cockpit writes.\n',
    'app/AGENTS.md': '# App\n',
    'app/CLAUDE.md': '@AGENTS.md\n',
    '.gitignore': 'node_modules/\n',
}

export interface Run {
    readonly status: number | null
    readonly stdout: string
    readonly stderr: string
    readonly json: { result?: any; diagnostics?: { severity: string; code: string; message: string }[] } | undefined
    /** Codes of the error diagnostics, the ones that fail a command. */
    readonly errors: string[]
}

export interface FakeDocker {
    /** Every argv cockpit gave docker, oldest first. */
    calls(): string[][]
    /** Lets `succeeding` more removals through, then fails the next one before it removes anything. */
    failRemovalAfter(succeeding: number): void
    /** Holds the next `compose stop` open until it is killed. */
    blockStop(): void
    /** The pid of the stop `blockStop` held, once it started. */
    blockedStopPid(): number | undefined
    /** Stops every running container outside cockpit, as a machine's sleep or `docker stop` does. */
    stopAll(): void
    /** What the daemon holds now, in the shape `docker inspect` reports it. */
    state(): {
        containers: { Id: string; project: string; service: string; State: { Status: string }; Config: { Labels: Record<string, string> } }[]
        volumes: { Name: string; Labels: Record<string, string> }[]
        networks: { ID: string; Name: string; Labels: Record<string, string> }[]
    }
}

/** One developer machine: its own home, temporary directory and Docker daemon. */
export interface Machine { readonly home: string; readonly tmp: string; readonly path: string; readonly docker: FakeDocker }

export function createMachine(name: string, options: { realDocker?: string } = {}): Machine {
    const root = join(scratch, 'machines', name)
    const home = join(root, 'home')
    const tmp = join(root, 'tmp')
    const bin = join(root, 'bin')
    const state = join(root, 'docker')
    for (const directory of [home, tmp, bin, state]) mkdirSync(directory, { recursive: true, mode: 0o700 })
    // npm checks the registry for a newer npm and appends `npm notice` lines to a stage's output when it finds
    // one, so a stage's last lines depended on what had been published that day.
    writeFileSync(join(home, '.npmrc'), 'update-notifier=false\n')
    writeFileSync(join(state, 'calls.jsonl'), '')
    writeFileSync(join(state, 'state.json'), JSON.stringify({
        serverVersion: '29.0.0', composeVersion: '2.40.0', memTotal: 8 * 1024 ** 3, cpus: 4, sequence: 1,
        containers: [], volumes: [], networks: [],
    }))
    if (options.realDocker) symlinkSync(options.realDocker, join(bin, 'docker'))
    else writeFileSync(join(bin, 'docker'), `#!/bin/sh\nexec ${[process.execPath, fakeDocker, state, yamlParser].map((arg) => JSON.stringify(arg)).join(' ')} "$@"\n`, { mode: 0o755 })
    // node, npm and npx of the runtime running the suite, but not the rest of its directory: a global
    // agent tool installed there would answer as a real evaluator.
    for (const tool of ['node', 'npm', 'npx']) symlinkSync(join(dirname(process.execPath), tool), join(bin, tool))
    return {
        home, tmp,
        path: [bin, '/usr/bin', '/bin'].join(delimiter),
        docker: {
            calls: () => readFileSync(join(state, 'calls.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)),
            failRemovalAfter: (succeeding) => writeFileSync(join(state, 'fail-removal'), String(succeeding)),
            blockStop: () => writeFileSync(join(state, 'block-stop'), ''),
            blockedStopPid: () => existsSync(join(state, 'blocked-stop.pid')) ? Number(readFileSync(join(state, 'blocked-stop.pid'), 'utf8')) : undefined,
            state: () => JSON.parse(readFileSync(join(state, 'state.json'), 'utf8')),
            stopAll: () => {
                const daemon = JSON.parse(readFileSync(join(state, 'state.json'), 'utf8'))
                for (const container of daemon.containers) {
                    for (const pid of container.listeners ?? []) {
                        try { process.kill(pid) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; continue }
                        while ((() => { try { process.kill(pid, 0); return true } catch { return false } })()) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)
                    }
                    container.listeners = []
                    container.State = { Status: 'exited', Running: false }
                }
                writeFileSync(join(state, 'state.json'), `${JSON.stringify(daemon, null, 2)}\n`)
            },
        },
    }
}

export interface Product {
    readonly root: string
    readonly env: NodeJS.ProcessEnv
    readonly docker: FakeDocker
    /**
     * Runs one installed-cockpit command as its own process, with `--config cockpit.toml --json` unless told otherwise.
     * `answer` runs it on a pseudo-terminal, as a person's shell does, and types that line once it asks `Approve?`.
     * `env` adds to or replaces variables of the developer's shell for that one command.
     */
    cockpit(args: readonly string[], options?: { launcher?: readonly string[]; json?: boolean; config?: boolean; answer?: string; env?: NodeJS.ProcessEnv }): Run
    write(path: string, text: string): void
    read(path: string): string
    git(...args: string[]): string
}

export function createProduct(name: string, options: {
    machine?: Machine
    files?: Readonly<Record<string, string | null>>
    layout?: 'npm' | 'pnpm'
} = {}): Product {
    const product = productAt(join(scratch, 'products', name), options.machine ?? createMachine(name))
    for (const [path, text] of Object.entries({ ...PRODUCT_FILES, ...options.files })) if (text !== null) product.write(path, text)
    // The shared default port is swapped for this harness's own slot (see reservePortSlot).
    if (exists(product, 'cockpit.toml')) product.write('cockpit.toml', product.read('cockpit.toml').replace('APP_PORT = 4100', `APP_PORT = ${portSlot.base}`))
    product.git('init', '--quiet', '--initial-branch=main')
    product.git('add', '--all')
    product.git('commit', '--quiet', '--message', 'Initial product')
    install(product.root, options.layout ?? 'npm')
    return product
}

/** A second checkout of the same product on the same machine, as `git clone` makes one. */
export function cloneProduct(source: Product, name: string, machine: Machine): Product {
    const root = join(scratch, 'products', name)
    execFileSync('git', ['clone', '--quiet', source.root, root], { env: source.env })
    cpSync(join(source.root, 'node_modules'), join(root, 'node_modules'), { recursive: true, verbatimSymlinks: true })
    return productAt(root, machine)
}

/**
 * A linked worktree of `source` beside it, as `git worktree add` makes one: the committed files and nothing installed.
 * `install` puts cockpit there, of another `version` when given, as an upgrade approved in the worktree leaves it.
 */
export function linkedWorktree(source: Product, name: string, machine: Machine): Product & { install(version?: string): void } {
    const root = join(scratch, 'products', name)
    execFileSync('git', ['worktree', 'add', '--quiet', '--detach', root], { cwd: source.root, env: source.env })
    return { ...productAt(root, machine), install: (version?: string) => install(root, 'npm', version) }
}

// script(1) gives the command a pseudo-terminal, which BSD and util-linux spell differently. The
// answer goes in only once the prompt shows, and script's input stays open until the command ends:
// script turns the end of its input into an end-of-file the prompt would read before the answer.
const ANSWER_AT_PROMPT = `
answer=$1; shift
out=$(mktemp); done="$out.done"
if [ "$(uname)" = Darwin ]; then set -- script -q /dev/null "$@"
else command=$(for word in "$@"; do printf "'%s' " "$(printf %s "$word" | sed "s/'/'\\\\\\\\''/g")"; done); set -- script -qec "$command" /dev/null; fi
(until grep -q 'Approve? \\[y/N' "$out" || [ -e "$done" ]; do sleep 0.2; done
 printf '%s\\n' "$answer"
 until [ -e "$done" ]; do sleep 0.2; done) | { "$@" > "$out"; echo $? > "$done"; }
cat "$out"; status=$(cat "$done"); rm -f "$out" "$done"; exit "$status"
`

// Run as a script file, not `sh -c`, so no part of the command line is parsed as shell source.
const ANSWER_SCRIPT = join(scratch, 'answer-at-prompt.sh')
writeFileSync(ANSWER_SCRIPT, ANSWER_AT_PROMPT)

function productAt(root: string, machine: Machine): Product {
    // Only what a developer's shell carries: no inherited DOCKER_HOST, CI flag or agent session.
    const env: NodeJS.ProcessEnv = {
        PATH: machine.path, HOME: machine.home, TMPDIR: machine.tmp, LANG: 'C.UTF-8', GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 'Journey', GIT_AUTHOR_EMAIL: 'journey@example.invalid',
        GIT_COMMITTER_NAME: 'Journey', GIT_COMMITTER_EMAIL: 'journey@example.invalid',
    }
    return {
        root, env, docker: machine.docker,
        cockpit(args, { launcher = ['./node_modules/.bin/cockpit'], json = true, config = true, answer, env: extra = {} } = {}) {
            const argv = [...launcher, ...args, ...config ? ['--config', 'cockpit.toml'] : [], ...json ? ['--json'] : []]
            const runEnv = { ...env, ...extra }
            const result = answer === undefined
                ? spawnSync(argv[0]!, argv.slice(1), { cwd: root, env: runEnv, encoding: 'utf8', timeout: 120_000 })
                : spawnSync('sh', [ANSWER_SCRIPT, answer, ...argv], { cwd: root, env: runEnv, encoding: 'utf8', timeout: 120_000 })
            if (result.error) throw result.error
            const parsed = json && result.stdout.trim() !== '' ? JSON.parse(result.stdout) as Run['json'] : undefined
            return {
                status: result.status, stdout: result.stdout, stderr: result.stderr, json: parsed,
                errors: (parsed?.diagnostics ?? []).filter((row) => row.severity === 'error').map((row) => row.code),
            }
        },
        write: (path, text) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text) },
        read: (path) => readFileSync(join(root, path), 'utf8'),
        git: (...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8' }),
    }
}

// Every command is a fresh process and the stack journeys run dozens, so a journey takes a minute
// on a quiet machine and several on a loaded one; the suite default of one minute is too short.
export const JOURNEY_TIMEOUT = 300_000

/** A failure message naming the exit code and every diagnostic. */
export function explain(run: Run): string {
    const diagnostics = run.json?.diagnostics?.map((row) => `${row.severity} ${row.code}: ${row.message}`).join('\n')
    return `exit ${run.status}\n${diagnostics ?? run.stdout}\n${run.stderr}`
}

/** Runs one command and expects it to succeed, naming every diagnostic when it does not. */
export function ok(product: Product, args: readonly string[]): Run {
    const run = product.cockpit(args)
    expect(run.status, `${args.join(' ')}: ${explain(run)}`).toBe(0)
    return run
}

export function exists(product: Product, path: string): boolean {
    return existsSync(join(product.root, path))
}
