// Owns the record cockpit keeps of each work order, `.cockpit/work-orders/<id>.json`: what was
// accepted and by whom, the checks cockpit ran, the grade, notes and questions, and how the order
// closed. Records are committed so the `work verify` CI job can read them, and only cockpit writes
// them: the guard denies an agent's write below `.cockpit/work-orders/`, because an unkeyed record
// an agent wrote there would read as cockpit's own. A write holds the order's lock file; one a crashed
// writer left is taken over by the next write once its holder is shown gone.
import { randomUUID } from 'node:crypto'
import { link, lstat, mkdir, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'

import { hasErrorCode, RefusalError } from '../environment/contract.js'
import { judgeLockHolder, lockIdentity } from '../environment/state.js'
import { GRADE_MODES, RETIRED_GRADE_MODES, type RetiredGradeMode } from '../schema.js'
import { DECIDERS, WORK_ORDER_ID, WorkOrderFrontMatter } from './contract.js'

export const WORK_RECORD_DIRECTORY = '.cockpit/work-orders'
const RECORD_LIMIT_BYTES = 1_048_576
const OUTPUT_TAIL_BYTES = 4_096
const at = z.string().datetime()
const by = z.enum(DECIDERS)
const note = z.string().min(1).max(4_096)

const CheckResult = z.object({
    criterion: z.string().max(64),
    kind: z.enum(['argv', 'gate']),
    passed: z.boolean(),
    // How the check ended: an exit status, a gate verdict, or why it could not run.
    outcome: z.string().max(256),
    output: z.string().max(OUTPUT_TAIL_BYTES * 2),
    // The check did not run for a cause that is cockpit's or the machine's, not the product's, so it judged nothing.
    cockpitError: z.literal(true).optional(),
    // The run did not judge the criterion: it never started or was stopped, or its gate ended neither PASS nor FAIL.
    inconclusive: z.literal(true).optional(),
}).strict()
export type CheckResult = z.infer<typeof CheckResult>
const FailedBeforePass = z.object({ criterion: z.string().max(64), at, output: CheckResult.shape.output }).strict()

// The record lists this many paths outside scope; a large migration's full list would not fit its 1 MiB.
export const MAX_RECORDED_OUT_OF_SCOPE = 512
export const MAX_RECORDED_HELD_PATHS = 32
const Verdict = z.object({ id: z.string().max(64), verdict: z.enum(['met', 'unmet', 'unclear']), note: z.string().max(4_096), unquoted: z.literal(true).optional() }).strict()
const Grade = z.object({
    at, digest: z.string().length(64), mode: z.enum([...GRADE_MODES, ...Object.keys(RETIRED_GRADE_MODES) as RetiredGradeMode[]]), passed: z.boolean(),
    criteria: z.array(Verdict).max(64), outOfScope: z.array(z.string().max(1_100)).max(MAX_RECORDED_OUT_OF_SCOPE),
    // How many paths were outside scope, when there were more than the record lists.
    outOfScopeTotal: z.number().int().min(MAX_RECORDED_OUT_OF_SCOPE + 1).optional(),
    // Which evaluator answered and those passed over on the way; absent when no evaluator ran.
    evaluator: z.object({ tool: z.string().max(64), fallbacks: z.array(z.object({ tool: z.string().max(64), code: z.string().max(64), message: z.string().max(8_192) }).strict()).max(8) }).strict().optional(),
    // What accompanied a verdict the agent submitted under a mode an earlier release had.
    note: note.optional(),
    // The open orders whose scope held changes this grade left to them, each with the first paths it left.
    otherOrders: z.record(z.string().regex(WORK_ORDER_ID), z.array(z.string().max(1_100)).min(1).max(MAX_RECORDED_HELD_PATHS)).optional(),
}).strict()

export const WorkRecord = z.object({
    format: z.literal('cockpit-work-order/v1'),
    id: z.string().regex(WORK_ORDER_ID),
    // Nothing writes `checked` any more; it stays so a record an earlier `work check` wrote still reads.
    state: z.enum(['accepted', 'checked', 'graded', 'done', 'partial', 'abandoned']),
    accepted: z.object({
        at, by, digest: z.string().length(64),
        // The accepted contract, so a later amendment can be compared criterion by criterion.
        order: WorkOrderFrontMatter,
        sources: z.record(z.string(), z.string().length(64)),
        base: z.record(z.string(), z.string().regex(/^[a-f0-9]{40,64}$/)),
    }).strict(),
    // `weakened` names what the amendment removed; `review` each change a model, or a person where none grades, judges
    // against the bar, with its text before and after. An agent's amendment is judged at the next grade.
    amendments: z.array(z.object({ at, by, from: z.string().length(64), to: z.string().length(64), weakened: z.array(z.string()).max(64),
        review: z.array(z.object({ field: z.string().max(64), before: z.string().max(131_072), after: z.string().max(131_072) }).strict()).max(128) }).strict()).max(256),
    // An agent's or, where the order's grading needs one, a person's acknowledgement that the change weakened tests:
    // it covers exactly the findings its digest names, so a later weakening needs its own.
    acknowledgements: z.array(z.object({ at, by, digest: z.string().length(64), findings: z.array(z.string().max(1_100)).max(256), note }).strict()).max(256),
    attempts: z.number().int().min(0),
    checks: z.object({ at, digest: z.string().length(64), results: z.array(CheckResult).max(64) }).strict().optional(),
    // The last run cockpit saw each criterion's check fail before it first saw it pass, which `checks` forgets, and the criteria
    // whose check it has seen pass, whose failure is then settled. An amendment keeps both only where it left the check as it was.
    failedBeforePass: z.array(FailedBeforePass).max(64).optional(),
    seenPassing: z.array(z.string().max(64)).max(64).optional(),
    grade: Grade.optional(),
    // A grade found the agent's amendments lowered the bar. It outlives the grade a later check or grade
    // replaces, and only an amendment a person or CI accepts clears it, so the next amendment stays theirs.
    amendmentsFailedReview: z.object({ at, note: z.string().max(4_096) }).strict().optional(),
    // The last grade, when a cockpit or machine error ended it before it reached a verdict on the product. It spent no
    // attempt; the next grade that reaches a verdict clears it.
    interrupted: z.object({ at, code: z.string().max(64), message: z.string().max(4_096) }).strict().optional(),
    // A decision names the record it is written in. Earlier releases recorded that in a later `resolution` note naming the
    // decision in `resolves`, and recorded questions and answers; nothing writes those kinds now.
    notes: z.array(z.object({ at, by, kind: z.enum(['note', 'question', 'answer', 'decision', 'resolution']), text: note,
        answers: z.number().int().min(1).optional(), resolves: z.number().int().min(1).optional(), record: z.string().max(1_100).optional() }).strict()).max(1_024),
    closure: z.object({ at, by, how: z.enum(['graded', 'checks-passed', 'ungraded', 'partial', 'abandoned', ...Object.values(RETIRED_GRADE_MODES)]), note: note.optional() }).strict().optional(),
    // Earlier releases wrote these. Nothing reads them; a record that holds one keeps it.
    retries: z.unknown().optional(),
    recoveries: z.unknown().optional(),
    evaluatorFailed: z.unknown().optional(),
}).strict()
export type WorkRecord = z.infer<typeof WorkRecord>

/** Keeps the end of a command's output, where a runner prints its summary, within the record's bound. */
export function outputTail(value: string): string {
    const bytes = Buffer.from(value)
    return bytes.byteLength <= OUTPUT_TAIL_BYTES ? value : `[...]${bytes.subarray(bytes.byteLength - OUTPUT_TAIL_BYTES).toString('utf8')}`
}

/** The record once `results` count toward what each criterion's check did before it first passed, or the same record when they add nothing. */
export function keepCheckHistory(record: WorkRecord, results: readonly CheckResult[], at: string): WorkRecord {
    const { failedBeforePass = [], seenPassing = [] } = record
    // The order's own gates run beside the criteria's checks and belong to no criterion.
    const unsettled = results.filter(row => !row.inconclusive && !seenPassing.includes(row.criterion)
        && record.accepted.order.criteria.some(criterion => criterion.id === row.criterion))
    if (!unsettled.length) return record
    // The last failure replaces an earlier one: a check run before its test exists fails for the missing file, not on the criterion.
    const failed = unsettled.filter(row => !row.passed).map(row => ({ criterion: row.criterion, at, output: row.output }))
    return { ...record, failedBeforePass: [...failedBeforePass.filter(before => !failed.some(row => row.criterion === before.criterion)), ...failed],
        seenPassing: [...seenPassing, ...unsettled.filter(row => row.passed).map(row => row.criterion)] }
}

/** Another cockpit command holds the order's lock, so nothing about the order can be recorded now. */
export class WorkOrderLockedError extends RefusalError {}

export interface WorkStore {
    readonly read: (id: string) => Promise<WorkRecord | undefined>
    readonly list: () => Promise<readonly WorkRecord[]>
    /** Runs `change` holding the order's lock; it returns the next record, or undefined to write nothing. */
    readonly update: <T>(id: string, change: (current: WorkRecord | undefined) => Promise<{ record?: WorkRecord; value: T }>) => Promise<T>
}

// What a lock says of its writer. `container: false` is what an earlier release wrote beside the host; a lock written
// in a container under that spelling does not name the pid namespace that would let its holder be judged, so it does not parse.
const LockHolder = z.object({ pid: z.number().int().min(1), start: z.string().max(256).optional(), host: z.string().min(1).max(255),
    pidNamespace: z.string().min(1).max(64).optional(), container: z.literal(false).optional() }).strict()

export function createWorkStore(root: string): WorkStore {
    const directory = join(root, WORK_RECORD_DIRECTORY)
    const pathOf = (id: string, suffix: string) => {
        if (!WORK_ORDER_ID.test(id)) throw new RefusalError(`work order id ${JSON.stringify(id)} is not an id`)
        return join(directory, `${id}${suffix}`)
    }
    const read = async (id: string): Promise<WorkRecord | undefined> => {
        const path = pathOf(id, '.json')
        let bytes: Buffer
        try {
            const status = await lstat(path)
            if (!status.isFile() || status.size > RECORD_LIMIT_BYTES) throw new RefusalError(`${WORK_RECORD_DIRECTORY}/${id}.json is not a regular file of at most 1 MiB`)
            bytes = await readFile(path)
        } catch (error) {
            if (hasErrorCode(error, 'ENOENT')) return undefined
            throw error
        }
        let value: unknown
        try { value = JSON.parse(bytes.toString('utf8')) }
        catch (error) { if (!(error instanceof SyntaxError)) throw error; value = undefined }
        const parsed = WorkRecord.safeParse(value)
        if (!parsed.success || parsed.data.id !== id) {
            throw new RefusalError(`${WORK_RECORD_DIRECTORY}/${id}.json is not a cockpit work-order record; restore it with git restore -- ${WORK_RECORD_DIRECTORY}/${id}.json`)
        }
        return parsed.data
    }
    const linked = async (staged: string, path: string): Promise<boolean> => {
        try { await link(staged, path); return true }
        catch (error) { if (hasErrorCode(error, 'EEXIST')) return false; throw error }
    }
    const lock = async (id: string) => {
        await mkdir(directory, { recursive: true })
        const path = pathOf(id, '.lock')
        // The holder is written before the lock appears, by linking a finished file into place, so a
        // crash never leaves a lock that names nobody and so could never be shown gone.
        const staged = `${path}.${randomUUID()}.tmp`
        const { host, pidNamespace, start } = await lockIdentity()
        await writeFile(staged, `${JSON.stringify({ pid: process.pid, host, pidNamespace, start })}\n`, { flag: 'wx', mode: 0o644 })
        try { if (!await linked(staged, path)) await takeOver(id, path, staged) } finally { await rm(staged, { force: true }) }
        return async () => { await rm(path, { force: true }) }
    }
    // Replaces a lock whose holder is shown gone. It is replaced rather than deleted, so no other writer slips in between, and
    // two commands that both judged it gone must not both replace it: each links its holder at the takeover name, which only
    // one can create, and that one replaces the lock only while it still holds what was judged.
    const takeOver = async (id: string, path: string, staged: string): Promise<void> => {
        const name = `${WORK_RECORD_DIRECTORY}/${id}.lock`
        const locked = (why: string) => new WorkOrderLockedError(`work order ${id} is locked by another cockpit command (${name}); ${why}`)
        const current = async () => { try { return await readFile(path, 'utf8') } catch (error) { if (hasErrorCode(error, 'ENOENT')) return undefined; throw error } }
        const judgedText = await current()
        if (judgedText === undefined) throw locked('it has just released the lock, so rerun this command')
        let parsed: unknown
        try { parsed = JSON.parse(judgedText) } catch (error) { if (!(error instanceof SyntaxError)) throw error }
        const holder = LockHolder.safeParse(parsed)
        const { state, reason } = holder.success ? await judgeLockHolder(holder.data) : { state: 'unknown', reason: 'the lock does not name a holder cockpit can check' }
        if (state === 'live') throw locked(`${reason}, so wait for it and rerun this command`)
        if (state !== 'dead') throw locked(`${reason}; once no cockpit command is running on this order, a person removes that file`)
        const takeover = `${path}.takeover`
        if (!await linked(staged, takeover)) throw locked(`its holder is gone and another command is taking the lock over, so rerun this command; if none is running, a person removes ${name}.takeover`)
        try {
            if (await current() !== judgedText) throw locked('another command took the lock over, so rerun this command')
            await rename(takeover, path)
        } catch (error) { await rm(takeover, { force: true }); throw error }
    }
    const write = async (record: WorkRecord) => {
        const checked = WorkRecord.parse(record)
        const bytes = `${JSON.stringify(checked, null, 2)}\n`
        if (Buffer.byteLength(bytes) > RECORD_LIMIT_BYTES) throw new RefusalError(`the ${record.id} record would exceed 1 MiB`)
        const path = pathOf(record.id, '.json')
        const staged = `${path}.${randomUUID()}.tmp`
        const handle = await open(staged, 'wx', 0o644)
        try { await handle.writeFile(bytes); await handle.sync() } finally { await handle.close() }
        try { await rename(staged, path) } catch (error) { await rm(staged, { force: true }); throw error }
    }
    const store: WorkStore = {
        read,
        list: async () => {
            let names: string[]
            try { names = await readdir(directory) } catch (error) { if (hasErrorCode(error, 'ENOENT')) return []; throw error }
            const ids = names.filter(name => name.endsWith('.json')).map(name => name.slice(0, -'.json'.length)).filter(id => WORK_ORDER_ID.test(id)).sort()
            return Promise.all(ids.map(async id => (await read(id))!))
        },
        update: async (id, change) => {
            const release = await lock(id)
            try {
                const result = await change(await read(id))
                if (result.record) await write(result.record)
                return result.value
            } finally { await release() }
        },
    }
    return store
}
