import {
    CockpitConfig,
    stackEnvironmentFiles,
    type CockpitConfig as CockpitConfigValue,
} from './schema.js'
import { sha256Hex } from './sha256.js'

export interface RegistryMcpSource {
    readonly slug: string
    readonly siblingDir: string
    readonly path: string
}

/** The owner of the cockpit's own instances, from `environment.env_files`; no sibling slug can spell it. */
export const COCKPIT_SLUG = '.'

export interface RegistrySecretPath {
    /** The sibling the instance lives in, or `COCKPIT_SLUG`. */
    readonly slug: string
    readonly siblingDir: string
    readonly path: string
    readonly kind: 'instance'
}

type DeepReadonly<T> = T extends (...args: never[]) => unknown
    ? T
    : T extends readonly (infer Item)[]
        ? readonly DeepReadonly<Item>[]
        : T extends object
            ? { readonly [Key in keyof T]: DeepReadonly<T[Key]> }
            : T

/** The name a guard lists an instance under. The cockpit's own carries no slug, so no sibling's can equal it. */
export function instanceName(slug: string, path: string): string {
    // A restriction name holds 64 characters and a slug may be as long, so the digest covers the slug too.
    const digest = sha256Hex(`${slug}\0${path}`).slice(0, 12)
    return slug === COCKPIT_SLUG ? digest : `${slug.slice(0, 51)}-${digest}`
}

export interface DerivedRegistry {
    readonly config: DeepReadonly<CockpitConfigValue>
    readonly mcpSources: readonly RegistryMcpSource[]
    readonly secretPaths: readonly RegistrySecretPath[]
}

export type RegistryDerivationResult =
    | Readonly<{ kind: 'complete'; result: DerivedRegistry }>
    | Readonly<{
          kind: 'refusal'
          code: 'REGISTRY_INPUT_INVALID'
          message: string
      }>

function refusal(code: Extract<RegistryDerivationResult, { kind: 'refusal' }>['code'], message: string): RegistryDerivationResult {
    return { kind: 'refusal', code, message }
}

function zodMessage(prefix: string, issues: readonly { readonly path: PropertyKey[]; readonly message: string }[]): string {
    const issue = issues[0]
    if (!issue) return prefix
    const path = issue.path.length === 0 ? 'configuration' : issue.path.map(String).join('.')
    return `${prefix} at ${path}: ${issue.message}`
}

export function deriveRegistry(input: unknown): RegistryDerivationResult {
    const parsed = CockpitConfig.safeParse(input)
    if (!parsed.success) {
        return refusal('REGISTRY_INPUT_INVALID', zodMessage('registry derivation input is not a canonical cockpit configuration', parsed.error.issues))
    }
    // The derives facts leave the configuration as the MCP sources below.
    const config = { ...parsed.data, sibling: parsed.data.sibling.map(({ derives: _derives, ...sibling }) => sibling) }

    const mcpSources = [
        ...parsed.data.sibling.flatMap((sibling) => (sibling.derives?.mcp_sources ?? []).map((source) => ({
            slug: sibling.slug, siblingDir: sibling.dir, path: source.path }))),
        ...(parsed.data.mcp.sources ?? []).map((source) => ({ slug: COCKPIT_SLUG, siblingDir: '.', path: source.path })),
    ]
    const secretPaths = [
        ...parsed.data.sibling.map((sibling) => ({ slug: sibling.slug, siblingDir: sibling.dir, files: sibling.environment_files ?? [] })),
        { slug: COCKPIT_SLUG, siblingDir: '.', files: stackEnvironmentFiles(parsed.data) },
    ].flatMap(({ slug, siblingDir, files }) => files.map((file) => ({ slug, siblingDir, path: file.instance, kind: 'instance' as const })))
    return { kind: 'complete', result: { config, mcpSources, secretPaths } }
}
