import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { lstat, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { dirname, join, posix, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// The surfaces a consumer's cockpit renders send agents to the user guide. They run after cockpit
// is installed, possibly offline and possibly before the repository is reachable, so the guide
// travels in the package. Contributor pages describe this repository, not an installation.
const GUIDE = 'docs'
const CONTRIBUTOR_PAGES = 'docs/contributing'
const PUBLIC_SOURCE = 'https://github.com/b0dea/cockpit/blob/main/'

async function canonicalPackageRoot(packageRoot: string): Promise<string> {
    const requestedRoot = resolve(packageRoot)
    const rootStat = await lstat(requestedRoot)
    const root = await realpath(requestedRoot)
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || root !== requestedRoot) {
        throw new Error('[PACKAGE_ROOT_INVALID] build root is not one canonical directory')
    }
    const manifestPath = join(root, 'package.json')
    const manifestStat = await lstat(manifestPath)
    if (!manifestStat.isFile() || manifestStat.isSymbolicLink()) {
        throw new Error('[PACKAGE_ROOT_INVALID] package.json is not one owned regular file')
    }
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
    if (manifest.name !== '@b00dea/cockpit') {
        throw new Error('[PACKAGE_ROOT_INVALID] build root is not the cockpit package')
    }
    return root
}

async function removeOwnedDirectory(root: string, name: string, code: string): Promise<void> {
    const directory = join(root, name)
    let stat
    try {
        stat = await lstat(directory)
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
        throw error
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new Error(`[${code}] ${name} is not one owned directory`)
    }
    await rm(directory, { recursive: true })
}

export async function cleanOwnedPackageDist(packageRoot: string): Promise<void> {
    await removeOwnedDirectory(await canonicalPackageRoot(packageRoot), 'dist', 'PACKAGE_DIST_INVALID')
}

/** Repository paths of the guide pages the package ships, in code-unit order. */
export function packagedDocumentationPages(repositoryRoot: string): string[] {
    const pages: string[] = []
    const visit = (directory: string) => {
        for (const entry of readdirSync(join(repositoryRoot, directory), { withFileTypes: true })) {
            const path = posix.join(directory, entry.name)
            if (path === CONTRIBUTOR_PAGES) continue
            if (entry.isDirectory()) visit(path)
            else if (entry.isFile()) pages.push(path)
            else throw new Error(`[PACKAGE_DOCS_INVALID] ${path} is not a regular file or directory`)
        }
    }
    visit(GUIDE)
    return pages.sort((left, right) => left < right ? -1 : left > right ? 1 : 0)
}

/**
 * A relative link that resolves outside the shipped guide would dangle in the installation, so it
 * is redirected to the public source. Fenced blocks and code spans are left alone: the
 * configuration reference quotes schema patterns shaped like link destinations.
 */
function packagedPageText(repositoryRoot: string, page: string, body: string, shipped: ReadonlySet<string>): string {
    const redirect = (link: string, target: string) => {
        if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('#')) return link
        const [path, fragment] = target.split('#', 2) as [string, string | undefined]
        const resolved = posix.normalize(posix.join(posix.dirname(page), path))
        if (shipped.has(resolved)) return link
        if (resolved === '..' || resolved.startsWith('../') || !existsSync(join(repositoryRoot, resolved))) {
            throw new Error(`[PACKAGE_DOCS_LINK_INVALID] ${page} links to ${target}, which is not in the repository`)
        }
        return `](${PUBLIC_SOURCE}${resolved}${fragment === undefined ? '' : `#${fragment}`})`
    }
    let fence: string | null = null
    return body.split('\n').map(line => {
        const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line)
        if (fence !== null) {
            if (marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && marker[2]!.trim() === '') fence = null
            return line
        }
        if (marker) {
            fence = marker[1]!
            return line
        }
        let codeSpan: string | null = null
        return line.split(/(`+)/).map(part => {
            if (/^`+$/.test(part)) {
                if (codeSpan === null) codeSpan = part
                else if (codeSpan === part) codeSpan = null
                return part
            }
            return codeSpan === null ? part.replace(/\]\(([^)\s]+)\)/g, redirect) : part
        }).join('')
    }).join('\n')
}

export async function writePackagedDocumentation(repositoryRoot: string, packageRoot: string): Promise<void> {
    const root = await canonicalPackageRoot(packageRoot)
    await removeOwnedDirectory(root, GUIDE, 'PACKAGE_DOCS_INVALID')
    const pages = packagedDocumentationPages(repositoryRoot)
    if (pages.length === 0) throw new Error(`[PACKAGE_DOCS_INVALID] ${GUIDE} holds no guide page to ship`)
    const shipped = new Set(pages)
    for (const page of pages) {
        const destination = join(root, page)
        await mkdir(dirname(destination), { recursive: true })
        const bytes = await readFile(join(repositoryRoot, page))
        await writeFile(destination, page.endsWith('.md') ? packagedPageText(repositoryRoot, page, bytes.toString('utf8'), shipped) : bytes)
    }
}

// The guard runs dist/cli.js, and a bare import there resolves through every node_modules directory above the package,
// which a cockpit's agent can write: a planted `node_modules/@b00dea/node_modules/zod` ran as the guard on every call.
// So each runtime dependency is bundled into dist/vendor, inside the package the guard keeps every write from, and every
// import of it in dist names that copy. The package's own declarations keep the bare names, for its types.
const VENDOR = 'dist/vendor'
const VENDOR_NOTICE = `${VENDOR}/NOTICE.md`

function runtimeDependencies(packageRoot: string): readonly string[] {
    const manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> }
    return Object.keys(manifest.dependencies ?? {}).sort()
}

/** Package paths of the bundled runtime dependencies and their licence notice, as the package ships them. */
export function vendoredPackageFiles(packageRoot: string): string[] {
    const names = runtimeDependencies(packageRoot)
    return names.length ? [...names.map(name => `${VENDOR}/${name}.js`), VENDOR_NOTICE] : []
}

export async function vendorRuntimeDependencies(packageRoot: string): Promise<void> {
    const root = await canonicalPackageRoot(packageRoot)
    const names = runtimeDependencies(root)
    if (!names.length) return
    const files: string[] = []
    const visit = (directory: string): void => {
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
            const path = join(directory, entry.name)
            if (entry.isDirectory()) { if (path !== join(root, VENDOR)) visit(path) } else if (entry.name.endsWith('.js')) files.push(path)
        }
    }
    visit(join(root, 'dist'))
    const alternatives = names.map(name => name.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&')).join('|')
    // Only named imports are rewritten, so the copy exports exactly what dist uses: a CommonJS package's names are not
    // known to the bundler, and any other form of import is refused below rather than left loading from node_modules.
    const named = new RegExp(`(^|\\n)((?:import|export)\\s*\\{([^}]*)\\}\\s*from\\s*)(['"])(${alternatives})\\4`, 'g')
    const used = new Map<string, Set<string>>(names.map(name => [name, new Set<string>()]))
    const sources = new Map(await Promise.all(files.map(async path => [path, await readFile(path, 'utf8')] as const)))
    for (const text of sources.values()) {
        for (const match of text.matchAll(named)) {
            for (const item of match[3]!.split(',').map(part => part.trim()).filter(part => part && !part.startsWith('type '))) used.get(match[5]!)!.add(item.split(/\s+as\s+/)[0]!)
        }
    }
    const { build: bundle } = await import('esbuild')
    const notices: string[] = []
    for (const name of names) {
        const exported = [...used.get(name)!].sort()
        if (!exported.length) throw new Error(`[PACKAGE_VENDOR_INVALID] dist imports nothing from the runtime dependency ${name}; remove it from dependencies`)
        await bundle({ stdin: { contents: `export { ${exported.join(', ')} } from ${JSON.stringify(name)}\n`, resolveDir: root, sourcefile: `${name}.js` },
            bundle: true, format: 'esm', platform: 'node', target: 'node22', outfile: join(root, VENDOR, `${name}.js`), legalComments: 'inline', logLevel: 'warning',
            // A CommonJS package bundled as a module still requires Node's builtins, which only a real require loads.
            banner: { js: "import { createRequire as vendorRequire } from 'node:module';\nconst require = vendorRequire(import.meta.url);" } })
        // A package need not export its package.json, so its directory is the nearest above its entry that names it.
        let directory = dirname(fileURLToPath(import.meta.resolve(name)))
        while (!existsSync(join(directory, 'package.json')) || (JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as { name?: string }).name !== name) {
            if (directory === dirname(directory)) throw new Error(`[PACKAGE_VENDOR_INVALID] the package directory of ${name} was not found`)
            directory = dirname(directory)
        }
        const licence = readdirSync(directory).find(entry => /^licen[cs]e(?:\.|$)/i.test(entry))
        if (licence === undefined) throw new Error(`[PACKAGE_VENDOR_INVALID] ${name} ships no licence file`)
        const { version } = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8')) as { version: string }
        notices.push(`## ${name} ${version}\n\n\`\`\`text\n${(await readFile(join(directory, licence), 'utf8')).trimEnd()}\n\`\`\`\n`)
    }
    await writeFile(join(root, VENDOR_NOTICE), `# Bundled runtime dependencies\n\nThese packages are bundled into ${VENDOR}, each under its own licence.\n\n${notices.join('\n')}`)
    const left = new RegExp(`['"](?:${alternatives})(?:/[^'"]*)?['"]`)
    for (const [path, text] of sources) {
        const rewritten = text.replace(named, (_, start: string, head: string, _names: string, quote: string, name: string) => {
            const target = relative(dirname(path), join(root, VENDOR, `${name}.js`))
            return `${start}${head}${quote}${target.startsWith('.') ? target : `./${target}`}${quote}`
        })
        // Any other spelling would still load the dependency from whichever node_modules directory Node finds first.
        const stray = rewritten.split('\n').find(line => /\b(?:import|from|require)\b/.test(line) && left.test(line))
        if (stray !== undefined) throw new Error(`[PACKAGE_VENDOR_INVALID] ${relative(root, path)} loads a runtime dependency other than by a named import: ${stray.trim()}`)
        if (rewritten !== text) await writeFile(path, rewritten)
    }
}

async function build() {
    const repositoryRoot = fileURLToPath(new URL('..', import.meta.url))
    const packageRoot = join(repositoryRoot, 'packages/cockpit')
    await cleanOwnedPackageDist(packageRoot)
    await writePackagedDocumentation(repositoryRoot, packageRoot)
    const compiler = join(repositoryRoot, 'node_modules/typescript/bin/tsc')
    const result = spawnSync(process.execPath, [
        compiler,
        '--project', 'tsconfig.build.json',
        '--declaration',
        '--singleThreaded',
    ], { cwd: packageRoot, stdio: 'inherit' })
    if (result.error) throw new Error(`[PACKAGE_BUILD_FAILED] TypeScript did not start: ${result.error.message}`, { cause: result.error })
    if (result.signal) throw new Error(`[PACKAGE_BUILD_FAILED] TypeScript ended on signal ${result.signal}`)
    if (result.status !== 0) { process.exitCode = result.status ?? 1; return }
    await vendorRuntimeDependencies(packageRoot)
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
    build().catch(error => {
        console.error(error instanceof Error ? error.message : '[PACKAGE_BUILD_FAILED] unknown build failure')
        process.exitCode = 1
    })
}
