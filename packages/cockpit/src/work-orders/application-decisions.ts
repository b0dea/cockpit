// The decisions an order records: whether each one's record still stands for it, the records that bear
// on an order's scope, and `work decide`, which records a decision with the record it writes or cites.

import { RefusalError } from '../environment/contract.js'
import { recordNumber, withStatus } from '../docs/decision-record.js'
import { splitRepositoryPath } from '../repository-path.js'
import type { WorkOrder } from './contract.js'
import { citedOrders, holdsPlaceholders, namesScope, nextRecordName, recordTitle, scaffoldRecord } from './decisions.js'
import type { WorkRecord } from './store.js'
import type { WorkApplicationComposition } from './composition.js'
import { complete, now, refusal, TERMINAL, type WorkApplicationOutcome, type WorkContext, type WorkRequest } from './application-context.js'

const DECISIONS_UNDECLARED = 'decision records need a directory: declare one in cockpit.toml, for example [docs] decisions = "docs/adr"'
// Decisions recorded on an order, each with the record it is written in. One an earlier release recorded and never
// resolved, or resolved as not lasting, has none.
export function decisions(record: WorkRecord): readonly Readonly<{ title: string; reference?: string }>[] {
    return record.notes.flatMap((row, index) => {
        if (row.kind !== 'decision') return []
        const reference = row.record ?? record.notes.findLast(note => note.kind === 'resolution' && note.resolves === index + 1)?.record
        return [{ title: recordTitle(row.text), ...reference === undefined ? {} : { reference } }]
    })
}
// Why a cited record no longer stands for its decision; `filled` also requires that the template's placeholders are gone.
function recordProblem(text: string | undefined, reference: string, orderId: string, filled: boolean): string | undefined {
    if (text === undefined) return `its record ${reference} does not exist`
    if (!citedOrders(text).includes(orderId)) return `its record ${reference} does not cite ${orderId}; add the line "Work order: ${orderId}"`
    return filled && holdsPlaceholders(text) ? `its record ${reference} still holds the template's placeholders; replace each "<!-- cockpit: replace this ... -->" comment` : undefined
}
// Closed orders retain their original notes when a merge forces a record to take a new number.
// The slug can be truncated, so the complete heading must identify the same decision too.
export async function verifyDecision(context: WorkContext, record: WorkRecord, title: string, reference: string): Promise<string | undefined> {
    const text = await context.composition.readDocsFile(reference)
    const problem = recordProblem(text, reference, record.id, false)
    const directory = context.composition.docs?.decisions
    if (text !== undefined || !TERMINAL.has(record.state) || !directory || !reference.startsWith(`${directory}/`)) return problem
    const name = reference.slice(directory.length + 1)
    const number = recordNumber(name)
    if (!number || !/^-[-a-z0-9]+\.md$/.test(name.slice(number.length))) return problem
    const sameName = (path: string) => {
        if (!path.startsWith(`${directory}/`)) return false
        const candidate = path.slice(directory.length + 1)
        const next = recordNumber(candidate)
        return next && candidate.slice(next.length) === name.slice(number.length)
    }
    if (decisions(record).some(row => row.reference && row.reference !== reference && sameName(row.reference))) {
        return `${problem} and the order cited distinct records with this name. Restore the original records.`
    }
    const matches = [...await context.decisionRecords()].filter(([path]) => sameName(path))
    if (matches.length > 1) return `${problem} and several records share its name: ${matches.map(([path]) => path).join(', ')}`
    if (!matches.length) return problem
    const [path, body] = matches[0]!
    const next = recordNumber(path.slice(directory.length + 1))
    if (body.split(/\r?\n/, 1)[0] !== `# ${next}. ${title}`) return `${problem} and ${path} has a different heading`
    return recordProblem(body, path, record.id, true)
}

/** What still keeps each recorded decision open: its record is missing, no longer cites the order or is not filled in. */
export async function openDecisions(record: WorkRecord, composition: WorkApplicationComposition): Promise<readonly string[]> {
    const rows = await Promise.all(decisions(record).map(async ({ title, reference }) => {
        const problem = reference && recordProblem(await composition.readDocsFile(reference), reference, record.id, true)
        return problem ? [`decision "${title}": ${problem}`] : []
    }))
    return rows.flat()
}

// Decision records whose text names a path the order may change, so earlier decisions about that code are in front of the agent.
export async function relatedDecisions(context: WorkContext, order: WorkOrder): Promise<Readonly<{ relatedDecisions?: readonly string[]; relatedDecisionsUnavailable?: string }>> {
    const { composition } = context
    const directory = composition.docs?.decisions
    if (!directory) return {}
    const { slug } = splitRepositoryPath(directory)
    const prefix = slug === undefined ? '' : `${slug}:`
    let read: ReadonlyMap<string, string>
    // The listing is advice, so a directory cockpit cannot read is reported here and refused where a record is written.
    try { read = await context.decisionRecords() }
    catch (error) { if (!(error instanceof RefusalError)) throw error; return { relatedDecisionsUnavailable: error.message } }
    return { relatedDecisions: [...read.entries()]
        .filter(([, text]) => namesScope(text, order.scope, prefix)).map(([reference]) => reference) }
}

export async function decideOrder(request: Extract<WorkRequest, { operation: 'work-decide' }>, context: WorkContext): Promise<WorkApplicationOutcome> {
    const { composition, operation, store } = context
    const directory = composition.docs?.decisions
    if (!directory) return refusal(operation, DECISIONS_UNDECLARED)
    const orderId = request.workOrderId
    const record = await store.read(orderId)
    if (!record || TERMINAL.has(record.state)) return refusal(operation, `${orderId} has no open record to record a decision on`)
    const title = recordTitle(request.text)
    const keep = (reference: string, writes?: () => Promise<void>) => store.update(orderId, async existing => {
        if (!existing || TERMINAL.has(existing.state)) throw new RefusalError(`${orderId} closed while its decision was being recorded`)
        await writes?.()
        return { record: { ...existing, notes: [...existing.notes, { at: now(), by: 'agent', kind: 'decision', text: request.text, record: reference }] }, value: undefined }
    })
    const cited = request.recordFile
    if (cited !== undefined) {
        if (!cited.startsWith(`${directory}/`)) return refusal(operation, `${cited} is not inside [docs] decisions ${directory}; write the record there`)
        const problem = recordProblem(await composition.readDocsFile(cited), cited, orderId, false)
        if (problem) return refusal(operation, `${cited} cannot stand for this decision: ${problem}`)
        await keep(cited)
        return complete(operation, { id: orderId, decision: title, record: cited })
    }
    // Scaffold the record; the agent fills in its body, and signoff refuses while the template's placeholders remain.
    const existing = await context.decisionRecords()
    const names = [...existing.keys()].map(reference => reference.slice(directory.length + 1))
    const named = nextRecordName(names, title, now().slice(0, 10))
    const reference = `${directory}/${named.name}`
    const writes = [{ reference, create: true, text: '' }]
    let supersedes: string | undefined
    if (request.supersedes) {
        if (!named.number) return refusal(operation, `the records in ${directory} are named by date, so none has a number to supersede`)
        const old = names.filter(name => Number(recordNumber(name)) === Number(request.supersedes))
        if (old.length !== 1) return refusal(operation, `${directory} has ${old.length ? `${old.length} records` : 'no record'} numbered ${request.supersedes}; pass the number of exactly one`)
        supersedes = recordNumber(old[0]!)!
        const marked = withStatus(existing.get(`${directory}/${old[0]}`)!, `superseded by ${named.number}`)
        if (marked === undefined) return refusal(operation, `${directory}/${old[0]} has no Status line to mark superseded; add "Status: accepted" to it`)
        writes.push({ reference: `${directory}/${old[0]}`, create: false, text: marked })
    }
    writes[0]!.text = scaffoldRecord({ title, workOrder: orderId, ...named.number ? { number: named.number } : {}, ...supersedes ? { supersedes } : {} })
    await keep(reference, () => composition.writeDecisionRecords(writes))
    return complete(operation, { id: orderId, decision: title, record: reference, written: writes.map(row => row.reference),
        next: `fill in ${reference}: signoff refuses while its "cockpit: replace this" placeholders remain` })
}
