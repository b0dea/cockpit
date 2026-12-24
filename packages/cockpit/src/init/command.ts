import { randomUUID } from 'node:crypto'
import { initCommand } from '../fix-catalogue.js'
import { canonicalJson } from '../canonical-json.js'
import { SURFACE_TARGETS, type SurfaceTarget } from '../surfaces/contract.js'
import {
    runInitApplication,
    unsupportedInitPlatformOutcome,
    type CockpitRootQuestion,
    type InitApplicationInput,
    type InitApplicationOutcome,
} from '../environment/init-application.js'
import { refusalOutcome as refusal } from '../refusal.js'

type ToolsProposal = Readonly<{ value: readonly SurfaceTarget[]; source: string; reason: string }>

interface InitCommandInput {
    readonly root: string
    /** Absent when --target named no tool: the answers file, or what is on PATH, then settles it. */
    readonly target?: SurfaceTarget
    /** Every chosen tool, target first; just the target when only one was given. */
    readonly tools?: readonly SurfaceTarget[]
    readonly sessionId?: string
    readonly platform?: 'darwin' | 'linux'
    readonly home?: string
    readonly xdgStateHome?: string
}

/**
 * Answers supplied as a file by a caller with no terminal. init writes inside the cockpit root, and
 * the person reviews what it wrote in the diff.
 */
export interface UnattendedInit {
    /** The parsed answers file, keyed by interview field (nested tables spell the dotted field names). */
    readonly answers: Readonly<Record<string, unknown>>
}

interface InitCommandOptions {
    readonly interactive: boolean
    readonly json: boolean
    readonly unattended?: UnattendedInit
}

export interface InitCommandIo {
    readonly terminal: boolean
    readonly writeArtifact: (destination: string, artifact: string) => Promise<void>
    readonly answerQuestion?: (question: NonNullable<NonNullable<InitApplicationOutcome['result']>['question']>) => Promise<string | undefined>
    readonly chooseCockpitRoot?: (question: CockpitRootQuestion) => Promise<string | undefined>
    /** Settles the agent tools when --target names none: what to propose, and whether a list is one [surfaces] tools accepts. */
    readonly tools?: Readonly<{
        propose: () => Promise<ToolsProposal>
        parse: (value: unknown) => { tools: readonly SurfaceTarget[] } | { problem: string }
    }>
    /** Creates and initialises one repository beside the product, or initialises its existing plain directory; it never creates parents. */
    readonly createCockpitRoot?: (path: string) => Promise<void>
}

type AnswerProvenance = NonNullable<InitApplicationInput['greenfieldAnswer']>['provenance']

type InitApplicationHandler = (input: InitApplicationInput) => Promise<InitApplicationOutcome>

// Real interviews ask up to fourteen questions; the bound only stops an application that never converges from looping forever.
const MAX_INTERVIEW_ANSWERS = 64

// Settled before the interview, since bootstrap state is kept per target; cockpit.toml records the value, not who chose it.
const TOOLS_FIELD = 'surfaces.tools'
const TOOLS_WHY = `which agent tools do you use? each one listed gets the instructions, skills and settings: any of ${SURFACE_TARGETS.join(', ')}; edit surfaces.tools later to change them`

const ANSWER_FIELDS = ['cockpit.root', TOOLS_FIELD, 'cockpit.name', 'sibling', 'estate.runnable', 'ports.bases',
    'environment.install_policies', 'environment.test_data', 'environment.compose_files',
    'environment.machine', 'environment.posture', 'testing', 'guards', 'outside_write', 'work.grading'] as const

/**
 * The answers file's optional [provenance] table marks a field "derived" when the setup agent accepts the
 * value init read from exact sources. Such a field needs no value in the file: init answers it with what it
 * read, and the document owner checks it either way. Every other answer is the file's own, which the person
 * reviews in the cockpit.toml diff.
 */
const PROVENANCE_TABLE = 'provenance'

const isTable = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date)

/** Flattens the answers file to field -> value, naming any key that matches no interview field. */
function answersByField(answers: Readonly<Record<string, unknown>>): { fields: Map<string, unknown>; unknown: string[] } {
    const fields = new Map<string, unknown>()
    const unknown: string[] = []
    const walk = (table: Record<string, unknown>, prefix: string) => {
        for (const [key, value] of Object.entries(table)) {
            const path = prefix === '' ? key : `${prefix}.${key}`
            if (path === PROVENANCE_TABLE) continue
            if ((ANSWER_FIELDS as readonly string[]).includes(path)) fields.set(path, value)
            else if (isTable(value) && ANSWER_FIELDS.some(field => field.startsWith(`${path}.`))) walk(value, path)
            else unknown.push(path)
        }
    }
    walk(answers, '')
    return { fields, unknown }
}

/** The fields the [provenance] table marks derived, or what is wrong with the table. */
function derivedFields(answers: Readonly<Record<string, unknown>>): { derived: ReadonlySet<string> } | { refusal: InitApplicationOutcome } {
    const derived = new Set<string>()
    const table = answers[PROVENANCE_TABLE]
    if (table === undefined) return { derived }
    if (!isTable(table)) return { refusal: refusal('INIT_ANSWER_INVALID', `${PROVENANCE_TABLE} must be a table of answer field = "derived"`) }
    const problems: string[] = []
    const walk = (current: Record<string, unknown>, prefix: string) => {
        for (const [key, value] of Object.entries(current)) {
            const path = prefix === '' ? key : `${prefix}.${key}`
            if (isTable(value)) { walk(value, path); continue }
            if (!(ANSWER_FIELDS as readonly string[]).includes(path) || path === 'cockpit.root') {
                problems.push(`provenance names no recorded interview answer: ${path}`)
            } else if (value !== 'derived') problems.push(`provenance.${path} can only be "derived"; delete any other mark`)
            else derived.add(path)
        }
    }
    walk(table, '')
    return problems.length === 0 ? { derived }
        : { refusal: refusal('INIT_ANSWER_INVALID', `${problems.join('; ')}; the [provenance] table is optional`) }
}

const provenanceFor = (field: string, derived: ReadonlySet<string>): AnswerProvenance => derived.has(field) ? 'derived' : 'answered'

/** The defaults are written as drafted, so no caller has them to answer; listing them read as one more question. */
function writtenAsDrafted(outcome: InitApplicationOutcome): InitApplicationOutcome {
    const interview = outcome.result?.interview
    if (!interview?.outstanding.some(row => row.field === 'configuration.defaults')) return outcome
    return { ...outcome, result: { ...outcome.result!, interview: { ...interview,
        outstanding: interview.outstanding.filter(row => row.field !== 'configuration.defaults') } } }
}

/** Lists the tools proposal first in a preview nothing was accepted from yet, beside the fields the interview will ask. */
function withToolsProposal(outcome: InitApplicationOutcome, proposal: ToolsProposal | undefined): InitApplicationOutcome {
    if (proposal === undefined || outcome.result?.stage !== 'surface-previewed') return outcome
    const interview = outcome.result.interview ?? { answered: [], outstanding: [], inferenceSkipped: [] }
    const { value, source, reason } = proposal
    return { ...outcome, result: { ...outcome.result, interview: { ...interview, outstanding: [
        { field: TOOLS_FIELD, why: TOOLS_WHY, confirmedBy: 'agent', proposals: [{ target: TOOLS_FIELD, value, provenance: { kind: 'derived', source, reason } }] },
        ...interview.outstanding] } } }
}

function toolsRefusal(problem: string): InitApplicationOutcome {
    return refusal('INIT_ANSWER_INVALID', `the answer for ${TOOLS_FIELD} must be a list of tools, such as ["codexcli"]: ${problem}`)
}

/** Future questions can disappear after an answer; only actual questions and recorded answers count as used. */
function noteInterview(asked: Set<string>, outcome: InitApplicationOutcome): void {
    const interview = outcome.result?.interview
    if (!interview) return
    if (interview.cockpitRoot !== undefined) asked.add('cockpit.root')
    for (const field of interview.answered) asked.add(field)
    if (outcome.result?.question !== undefined) asked.add(outcome.result.question.field)
}

/**
 * The run stops at the first field the answers file leaves out, so the fields after it that the file
 * does answer, or makes irrelevant, are not recorded yet. They are applied once that one is answered,
 * so they are not outstanding: listing them read as if init had ignored them.
 */
function leftOutstanding(outcome: InitApplicationOutcome, supplied: ReadonlyMap<string, unknown>,
    derived: ReadonlySet<string>): InitApplicationOutcome {
    const interview = outcome.result?.interview
    if (!interview) return outcome
    const stopped = outcome.result?.question?.field
    // The document owner asks for the machine floor and posture only when Compose files are declared.
    const compose = supplied.get('environment.compose_files')
    const runtimeDeferred = Array.isArray(compose) && compose.length === 0
    const answered = (field: string) => field === 'configuration.defaults' || supplied.has(field) || derived.has(field)
            || runtimeDeferred && (field === 'environment.machine' || field === 'environment.posture')
    return { ...outcome, result: { ...outcome.result!, interview: { ...interview,
        outstanding: interview.outstanding.filter(row => row.field === stopped || !answered(row.field)) } } }
}

type UnattendedAnswer = { kind: 'answer'; bytes: string } | { kind: 'missing' } | { kind: 'refusal'; outcome: InitApplicationOutcome }

function unattendedAnswer(
    field: string,
    supplied: ReadonlyMap<string, unknown>,
    derived: ReadonlySet<string>,
    pending: InitApplicationOutcome,
): UnattendedAnswer {
    let value = supplied.get(field)
    if (value === undefined && derived.has(field)) {
        const proposal = pending.result?.interview?.outstanding.find(row => row.field === field)?.proposals
            .find(row => row.target === field && row.provenance.kind === 'derived')
        if (proposal === undefined) return { kind: 'refusal', outcome: refusal('INIT_ANSWER_INVALID',
            `provenance.${field} is "derived", but init read no complete value for ${field} from an exact source; answer it in the answers file and delete the mark`) }
        value = proposal.value
    }
    if (value === undefined) return { kind: 'missing' }
    try { return { kind: 'answer', bytes: JSON.stringify(value) } }
    catch (error) {
        return { kind: 'refusal', outcome: refusal('INIT_ANSWER_INVALID',
            `the answer for ${field} cannot be written as JSON (${error instanceof Error ? error.message : 'unknown error'})`) }
    }
}

/** init does not move a cockpit it already created, so a different placement in the file is refused rather than ignored. */
function placementConflict(preview: InitApplicationOutcome, supplied: ReadonlyMap<string, unknown>): InitApplicationOutcome | undefined {
    const placement = preview.result?.interview?.cockpitRoot
    const suppliedPlacement = supplied.get('cockpit.root')
    if (placement === undefined || suppliedPlacement === undefined || suppliedPlacement === placement) return undefined
    return refusal('INIT_ANSWER_CONFLICT',
        `the answers file gives cockpit.root = ${JSON.stringify(suppliedPlacement)}, but this cockpit was created ${placement === 'in-repo' ? 'inside the product repository' : 'in a dedicated folder'}; init does not move an existing cockpit, so drop cockpit.root from the answers file or set it to ${JSON.stringify(placement)}`)
}

/** The first field an earlier run recorded with another answer than the file gives now; the file's answer replaces it. */
function changedAnswer(
    pending: InitApplicationOutcome,
    supplied: ReadonlyMap<string, unknown>,
    derived: ReadonlySet<string>,
): string | undefined {
    const answered = pending.result?.interview?.answered ?? []
    const recorded = pending.result?.estate?.answers ?? []
    for (const [index, field] of answered.entries()) {
        const before = recorded[index]
        // A field marked derived with no value takes what init reads now, so only the mark is compared.
        if (before === undefined || !supplied.has(field) && !derived.has(field)) continue
        if (provenanceFor(field, derived) !== before.provenance) return field
        if (supplied.has(field) && canonicalJson(supplied.get(field)) !== canonicalJson(JSON.parse(before.bytes))) return field
    }
    return undefined
}

export async function runInitOperatorCommand(
    input: InitCommandInput,
    options: InitCommandOptions,
    io: InitCommandIo,
    application: InitApplicationHandler,
): Promise<InitApplicationOutcome> {
    const platform = input.platform ?? process.platform
    if (platform !== 'darwin' && platform !== 'linux') return unsupportedInitPlatformOutcome(platform)
    const asked = new Set<string>()
    const outcome = writtenAsDrafted(await drive({ ...input, platform }, options, io, application, asked))
    if (!options.unattended || outcome.kind !== 'complete' || asked.size === 0) return outcome
    // A finished run that ignored part of the file would otherwise look like it honoured all of it.
    const ignored = [...answersByField(options.unattended.answers).fields.keys()]
        .filter(field => !asked.has(field))
    if (ignored.length === 0) return outcome
    return { ...outcome, diagnostics: [...outcome.diagnostics, { severity: 'warning', code: 'INIT_ANSWER_UNUSED',
        message: `the answers file gave ${ignored.join(', ')}, which the interview never asked for` }] }
}

async function drive(
    input: InitCommandInput & Required<Pick<InitCommandInput, 'platform'>>,
    options: InitCommandOptions,
    io: InitCommandIo,
    application: InitApplicationHandler,
    asked: Set<string>,
): Promise<InitApplicationOutcome> {
    const unattended = options.unattended
    const supplied = unattended ? answersByField(unattended.answers) : undefined
    if (supplied && supplied.unknown.length > 0) return refusal('INIT_ANSWER_FIELD_UNKNOWN',
        `the answers file names no interview field: ${supplied.unknown.join(', ')}; valid fields are ${ANSWER_FIELDS.join(', ')}, plus the optional [${PROVENANCE_TABLE}] table`)
    const marks = unattended ? derivedFields(unattended.answers) : { derived: new Set<string>() }
    if ('refusal' in marks) return marks.refusal
    const { derived } = marks
    let tools = input.tools ?? (input.target === undefined ? undefined : [input.target])
    let proposal: ToolsProposal | undefined
    if (tools === undefined) {
        if (!io.tools) return refusal('CLI_USAGE_INVALID', 'name the agent tools to set up with --target')
        if (supplied?.fields.has(TOOLS_FIELD)) {
            const parsed = io.tools.parse(supplied.fields.get(TOOLS_FIELD))
            if ('problem' in parsed) return toolsRefusal(parsed.problem)
            tools = parsed.tools
            asked.add(TOOLS_FIELD)
        } else {
            proposal = await io.tools.propose()
            tools = proposal.value
        }
    }
    let shared: Omit<InitApplicationInput, 'accepted'> = {
        root: input.root,
        target: tools[0]!,
        tools,
        sessionId: input.sessionId ?? randomUUID(),
        platform: input.platform,
        home: input.home ?? process.env.HOME,
        ...(input.xdgStateHome === undefined ? {} : { xdgStateHome: input.xdgStateHome }),
    }
    let preview = await application({ ...shared, accepted: false })
    noteInterview(asked, preview)
    if (preview.kind !== 'pending' || preview.status !== 0) return preview
    if (!unattended && (!options.interactive || options.json)) return withToolsProposal(preview, proposal)
    if (!unattended && !io.terminal) return refusal('INIT_TERMINAL_REQUIRED',
        'interactive init requires an attached terminal; an agent without one passes --answers instead')
    if (proposal && io.tools && !unattended && preview.result?.stage === 'surface-previewed') {
        const bytes = await io.answerQuestion?.({ id: `question:${TOOLS_FIELD}`, field: TOOLS_FIELD, source: proposal.source,
            why: `${TOOLS_WHY}. Proposed: ${JSON.stringify(proposal.value)}, ${proposal.reason}. Press Enter to accept it` })
        if (bytes === undefined) return refusal('GREENFIELD_ANSWER_REQUIRED', 'greenfield init requires an explicit answer to the named question')
        if (bytes.trim() !== '') {
            let value: unknown
            try { value = JSON.parse(bytes) } catch { value = bytes } // Text that is not JSON is no list, which parse refuses.
            const parsed = io.tools.parse(value)
            if ('problem' in parsed) return toolsRefusal(parsed.problem)
            shared = { ...shared, target: parsed.tools[0]!, tools: parsed.tools }
            preview = await application({ ...shared, accepted: false })
            noteInterview(asked, preview)
            if (preview.kind !== 'pending' || preview.status !== 0) return preview
        }
    }
    const rootQuestion = preview.result?.cockpitRoot
    if (rootQuestion) {
        asked.add(rootQuestion.field)
        const answer = unattended ? supplied!.fields.get(rootQuestion.field) : await io.chooseCockpitRoot?.(rootQuestion)
        // No answer leaves the choice to the application, which refuses acceptance and names the key.
        const option = rootQuestion.options.find(row => row.answer === answer)
        if (answer !== undefined && !option) return refusal('INIT_ANSWER_INVALID',
            `cockpit.root must be one of ${rootQuestion.options.map(row => JSON.stringify(row.answer)).join(' or ')}`)
        if (option?.unavailable !== undefined) return refusal('INIT_COCKPIT_ROOT_UNAVAILABLE',
            `cockpit.root = ${JSON.stringify(option.answer)} cannot be used here: ${option.unavailable}`)
        if (option?.answer === 'dedicated') {
            try {
                if (!io.createCockpitRoot) throw new Error('this caller cannot create directories')
                await io.createCockpitRoot(option.root)
            }
            catch (error) {
                return refusal('INIT_COCKPIT_ROOT_CREATE_FAILED', `the dedicated cockpit folder ${option.root} could not be created (${error instanceof Error ? error.message : 'unknown error'}); create it yourself or answer cockpit.root = "in-repo"`)
            }
            shared = { ...shared, root: option.root, cockpitRoot: { kind: 'dedicated', firstSibling: option.firstSibling } }
        } else if (option) shared = { ...shared, cockpitRoot: { kind: 'in-repo' } }
        if (option) {
            preview = await application({ ...shared, accepted: false })
            noteInterview(asked, preview)
            if (preview.kind !== 'pending' || preview.status !== 0) return preview
        }
    }
    // init writes only inside the cockpit root, and the person reviews what it wrote in the diff, so
    // asking for the preview runs, or with an answers file or at a terminal, writes it.
    const accepted = { ...shared, accepted: true, acceptedPreviewSha256: preview.result!.previewSha256 } as const
    const conflict = supplied && placementConflict(preview, supplied.fields)
    if (conflict) return conflict
    let changed = supplied && changedAnswer(preview, supplied.fields, derived)
    let outcome: InitApplicationOutcome = preview
    if (changed === undefined && preview.result?.question === undefined) {
        outcome = await application(accepted)
        // A preview that republishes the setup skill lists no recorded answers, so they are first seen here.
        changed = supplied && changedAnswer(outcome, supplied.fields, derived)
    }
    if (changed !== undefined) outcome = await application({ ...accepted, replaceAnswersFrom: changed })
    for (let answered = 0; outcome.kind === 'pending' && outcome.result?.question !== undefined; answered += 1) {
        if (answered >= MAX_INTERVIEW_ANSWERS) return refusal('INIT_INTERVIEW_LIMIT_EXCEEDED',
            `the interview still asks questions after ${MAX_INTERVIEW_ANSWERS} answers; rerun ${initCommand({ root: input.root, target: shared.tools.join(',') })} with the same options to resume from the persisted answers`)
        const question = outcome.result.question
        let bytes: string | undefined
        let provenance: AnswerProvenance = 'answered'
        if (question.field === 'configuration.defaults') {
            // The defaults are written into cockpit.toml as drafted; the person reviews them in the diff.
            bytes = JSON.stringify({ confirmed: true, sha256: question.expectedSha256 })
        } else if (unattended && supplied) {
            const resolved = unattendedAnswer(question.field, supplied.fields, derived, outcome)
            if (resolved.kind === 'refusal') return resolved.outcome
            // An unanswered field is not a failure: the pending result lists what is still outstanding.
            if (resolved.kind === 'missing') return leftOutstanding(outcome, supplied.fields, derived)
            bytes = resolved.bytes
            provenance = provenanceFor(question.field, derived)
        } else {
            if (!io.answerQuestion) return outcome
            bytes = await io.answerQuestion(question)
            if (bytes === undefined) return refusal('GREENFIELD_ANSWER_REQUIRED', 'greenfield init requires an explicit answer to the named question')
        }
        outcome = await application({ ...accepted, greenfieldAnswer: {
            questionId: question.id, bytes, provenance,
        } })
        noteInterview(asked, outcome)
    }
    if (outcome.kind !== 'artifact' || outcome.artifact === null || outcome.destination === null) return outcome
    try {
        await io.writeArtifact(outcome.destination, outcome.artifact)
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
            return refusal('INIT_ARTIFACT_WRITE_FAILED', `cockpit.toml could not be written (${(error as NodeJS.ErrnoException).code ?? 'unknown I/O error'})`)
        }
    }
    outcome = await application(accepted)
    return outcome
}
