// How an order closes: `work signoff` closes it as done, partial or abandoned, and `work verify`, the CI
// job, checks every closure.
import { RefusalError } from '../environment/contract.js'
import { GRADING, isGradeMode, isRetiredGradeMode, RETIRED_GRADE_MODES, type WorkGrading } from '../schema.js'
import type { WorkRecord } from './store.js'
import { complete, now, refusal, TERMINAL, unsatisfied, type WorkApplicationOutcome, type WorkContext, type WorkRequest } from './application-context.js'
import { decisions, openDecisions, recordProblem } from './application-decisions.js'

type RecordedMode = NonNullable<WorkRecord['grade']>['mode']
// The agent being graded answered under the modes an earlier release had, so each ranks below every mode that grades now.
const weakerThanPolicy = (mode: RecordedMode, grading: WorkGrading) => (isRetiredGradeMode(mode) ? 0 : GRADING[mode].rank) < GRADING[grading].rank
const closureOf = (mode: RecordedMode) => isRetiredGradeMode(mode) ? RETIRED_GRADE_MODES[mode] : GRADING[mode].closure

export async function signoff(request: Extract<WorkRequest, { operation: 'work-signoff' }>, context: WorkContext): Promise<WorkApplicationOutcome> {
    const { composition, operation, policy, store, current, gated } = context
    const record = await store.read(request.workOrderId)
    if (!record) return refusal(operation, `${request.workOrderId} is not accepted`)
    if (TERMINAL.has(record.state)) return refusal(operation, `${request.workOrderId} is already closed (${record.state})`)
    let how: NonNullable<WorkRecord['closure']>['how']
    if (request.close === 'done') {
        const { order } = await current(request.workOrderId)
        const grade = record.state === 'graded' && record.grade?.passed === true && record.grade.digest === record.accepted.digest ? record.grade : undefined
        if (!grade && isGradeMode(policy.grading)) {
            return refusal(operation, `${order.id} is ${record.state}, not graded; run ./node_modules/@b00dea/cockpit/bin/cockpit.mjs work grade --config <your cockpit.toml> --work-order ${order.id}`)
        }
        // A grade made under a weaker mode than the one now in force closes nothing as done; off still closes ungraded.
        if (grade && weakerThanPolicy(grade.mode, policy.grading)) return refusal(operation, `${order.id} was graded under ${grade.mode}, weaker than the current [work] grading = "${policy.grading}"; `
            + `grade it again under the current mode with ./node_modules/@b00dea/cockpit/bin/cockpit.mjs work grade --config <your cockpit.toml> --work-order ${order.id}, or close it with --partial or --abandon`)
        const open = await Promise.all(order.depends_on.map(async dependency => (await store.read(dependency))?.state === 'done' ? undefined : dependency))
        if (open.some(Boolean)) return refusal(operation, `${order.id} depends on ${open.filter(Boolean).join(', ')}, which ${open.filter(Boolean).length === 1 ? 'is' : 'are'} not done`)
        // The grade left changes to orders that would judge them; one that closed without a grade never did.
        for (const [id, paths] of Object.entries(grade?.otherOrders ?? {})) {
            const holder = await store.read(id)
            if (holder?.state !== 'done' && (!holder || TERMINAL.has(holder.state))) return refusal(operation, `${order.id}'s grade left ${paths.join(', ')} to ${id}, `
                + `which closed ${holder?.state ?? 'without a record'} without judging it; grade ${order.id} again with ./node_modules/@b00dea/cockpit/bin/cockpit.mjs work grade --config <your cockpit.toml> --work-order ${order.id}`)
        }
        how = grade ? closureOf(grade.mode) : GRADING[policy.grading].closure
    } else {
        if (!request.note) return refusal(operation, `closing ${request.workOrderId} as ${request.close} needs --note saying what was and was not done`)
        how = request.close
    }
    // Every closure, partial and abandoned too, settles the order's decisions: work that stops still made them.
    const open = await openDecisions(record, composition)
    if (open.length) return refusal(operation, `${request.workOrderId} cannot close while ${open.join('; ')}`)
    // A grade found the agent's own amendments lowered the bar; a re-grade must not let it close the order unseen.
    const failedReview = record.amendmentsFailedReview
    // Closing ungraded an order whose scope held changes a done order's grade left to it would leave them judged by no one.
    const leftHere = request.close === 'done' ? [] : (await store.list()).flatMap(row => {
        const paths = row.state === 'done' ? row.grade?.otherOrders?.[request.workOrderId] : undefined
        return paths ? [`${row.id} closed done on a grade that left ${paths.join(', ')} to ${request.workOrderId}; closing it as ${request.close} leaves them ungraded`] : []
    })
    const decider = failedReview || leftHere.length ? 'person' : 'agent'
    return gated(decider, { title: `Close ${request.workOrderId} as ${request.close} (${how})`,
        why: failedReview ? `a grade found the agent's amendments lower the bar: ${failedReview.note}` : 'closing it leaves another order\'s changes ungraded',
        details: leftHere, notes: [...request.note ? [`Note: ${request.note}`] : [],
            ...record.grade ? record.grade.criteria.map(row => `${row.id}: ${row.verdict} — ${row.note}`) : [],
            ...decisions(record).map(row => `Decision "${row.title}"${row.reference ? `: recorded in ${row.reference}` : ''}`)] },
    async by => store.update(request.workOrderId, async existing => {
        if (!existing || existing.state !== record.state || existing.accepted.digest !== record.accepted.digest || existing.notes.length !== record.notes.length) {
            throw new RefusalError(`${request.workOrderId} changed while this step waited`)
        }
        const state: WorkRecord['state'] = request.close
        return { record: { ...existing, state, closure: { at: now(), by, how, ...request.note ? { note: request.note } : {} } },
            value: complete(operation, { id: request.workOrderId, state, closedAs: how, by }) }
    }))
}

export async function verify(context: WorkContext): Promise<WorkApplicationOutcome> {
    const { composition, operation, policy, store, observe } = context
    const problems: string[] = []
    for (const record of await store.list()) {
        const row = await observe(record.id)
        if (!TERMINAL.has(record.state) && row.digest !== record.accepted.digest) problems.push(`${record.id} changed since it was accepted; accept the change or revert it`)
        // An ungraded closure has no grade to check by design; everything else that is done must have passed one.
        if (record.state === 'done' && (!record.closure || record.closure.how !== 'ungraded' && (!record.grade?.passed || record.grade.digest !== record.accepted.digest))) problems.push(`${record.id} is done without a passing grade of its accepted contract`)
        // A closed order cannot be graded again, so a grade under a mode since removed stands as its record says.
        else if (record.state === 'done' && record.closure?.how !== 'ungraded' && record.grade && !isRetiredGradeMode(record.grade.mode) && weakerThanPolicy(record.grade.mode, policy.grading)) {
            problems.push(`${record.id} is done on a ${record.grade.mode} grade, weaker than the current [work] grading = "${policy.grading}"`)
        }
        for (const row of decisions(record)) {
            const problem = row.reference && recordProblem(await composition.readDocsFile(row.reference), row.reference, record.id, false)
            if (problem) problems.push(`${record.id} decision "${row.title}": ${problem}`)
        }
    }
    const value = { problems }
    return problems.length ? unsatisfied(operation, value, problems.join('; ')) : complete(operation, value)
}
