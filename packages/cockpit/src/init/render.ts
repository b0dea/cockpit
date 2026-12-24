import type { CockpitConfig, configurationDefaults } from '../schema.js'
import { emitGaps, emitToml, toSiblingRows } from '../emit.js'
import type { DocumentedSibling, Gap } from '../documented-sibling.js'

/**
 * How an interview answer was given: stated, in the answers file or at the terminal, or the setup agent
 * accepting the value init read from exact sources, which init checks against what it reads and names
 * with its source in cockpit.toml.
 */
export const ANSWER_PROVENANCES = ['answered', 'derived'] as const
export type AnswerProvenance = typeof ANSWER_PROVENANCES[number]
/** The interview answers a cockpit.toml records. */
export const INTERVIEW_ANSWERS = ['cockpit.name', 'sibling', 'estate.runnable', 'ports.bases', 'environment.install_policies',
    'environment.test_data', 'environment.compose_files', 'environment.machine', 'environment.posture',
    'testing', 'guards', 'outside_write', 'work.grading'] as const
/** An answer accepted as read: the field and the file, as file:line where one line holds it, it was read from. */
export type DerivedAnswer = Readonly<{ field: typeof INTERVIEW_ANSWERS[number]; source: string }>

function renderDerived(rows: readonly DerivedAnswer[]): string {
    return rows.map(row => `# Derived: ${row.field} was read from ${row.source} and accepted by the setup agent; bring-up proves it.\n`).join('')
}

export interface Attribution {
    target: string
    value: unknown
    from: 'inferred' | 'default'
    because: string
}

// A wrong value in one of these widens what an agent may do or delete, so a person confirms it.
const PERSON_CONFIRMED_TARGETS: ReadonlySet<string> = new Set(['guards.protected_branches', 'guards.allow', 'guards.deny',
    'mcp.approved', 'environment.resettable_volumes', 'environment.generated_host_paths'])

/**
 * Who confirms a surfaced value: the setup agent for a schema default or the cockpit's own layout,
 * which bring-up proves, and a person for a security boundary or a value left
 * to a guess.
 */
export function confirmedBy(attribution: Attribution): 'agent' | 'person' {
    if (PERSON_CONFIRMED_TARGETS.has(attribution.target)) return 'person'
    return attribution.from === 'default' || attribution.target === 'cockpit.siblings_root' ? 'agent' : 'person'
}

export interface DocumentModel {
    name?: string
    defaults: ReturnType<typeof configurationDefaults>
    siblings: readonly DocumentedSibling[]
    attributions: readonly Attribution[]
    gaps: readonly Gap[]
    /** Values read from the cockpit root's own files, keyed by their target. */
    inferred?: Readonly<Partial<Record<'ports.bases' | 'environment.compose_files', unknown>>>
}

function renderAttributions(attributions: readonly Attribution[]): string {
    if (attributions.length === 0) return ''
    const lines = ['# Provenance — every unread value names its source and reason.']
    for (const [by, heading] of [['agent', '# The setup agent accepts these: schema defaults and the cockpit\'s own layout, which bring-up proves.'],
        ['person', '# A person reviews these in the diff: each bounds what an agent may do.']] as const) {
        const rows = attributions.filter(row => confirmedBy(row) === by)
        if (rows.length === 0) continue
        lines.push(heading, ...rows.map(row => `# [${row.from}] ${row.target} = ${JSON.stringify(row.value)}: ${row.because}`))
    }
    return `${lines.join('\n')}\n`
}

function draftConfig(model: DocumentModel): Record<string, unknown> {
    // Written, the guard hosts read as a decision that none exists, even as the schema default [].
    const { hosted_db_hosts: _hosted, vendor_endpoint_hosts: _vendors, ...guards } = model.defaults.guards
    // No source records the work-order time budgets, grading or evaluator tools, so a draft that
    // wrote the schema's values would present them as this product's decisions; left out, the
    // loader applies the same defaults.
    const defaults = model.defaults
    const work = { attempt_cap: model.defaults.work.attempt_cap, wip_cap: model.defaults.work.wip_cap }
    const bases = model.inferred?.['ports.bases']
    const composeFiles = model.inferred?.['environment.compose_files']
    return {
        ...defaults,
        cockpit: {
            ...model.defaults.cockpit,
            ...(model.name ? { name: model.name } : {}),
        },
        sibling: toSiblingRows(model.siblings).map((sibling) => ({
            ...sibling,
            ...model.defaults.sibling,
        })),
        ports: { ...model.defaults.ports, ...(bases === undefined ? {} : { bases }) },
        guards,
        work,
        environment: { ...model.defaults.environment, ...(composeFiles === undefined ? {} : { compose_files: composeFiles }) },
    }
}

export function renderIncompleteDocument(
    model: DocumentModel, schemaDirective: string, configuration?: CockpitConfig,
): string {
    const config = configuration ?? draftConfig(model)
    return [
        `#:schema ${schemaDirective}\n`,
        configuration || !model.gaps.some(gap => gap.blocking)
            ? '# COCKPIT DOCUMENT: REVIEW DRAFT — confirm the inferred and default values before publication.\n'
            : '# COCKPIT DOCUMENT: INCOMPLETE DRAFT — this file intentionally fails validation.\n',
        renderAttributions(model.attributions),
        emitGaps(model.gaps),
        emitToml(config as CockpitConfig),
    ].join('')
}

/** Decisions are comments: the schema has no field for them, and the reader of the file needs them. */
export function renderCompleteDocument(
    config: CockpitConfig, schemaDirective: string, decisions: readonly string[] = [], derived: readonly DerivedAnswer[] = [],
): string {
    return `#:schema ${schemaDirective}\n${decisions.map(decision => `# Decision: ${decision}\n`).join('')}${renderDerived(derived)}${emitToml(config)}`
}
