import { randomUUID } from 'node:crypto'
import { initCommand } from '../fix-catalogue.js'
import { canonicalJson } from '../canonical-json.js'
import { SURFACE_TARGETS, type SurfaceTarget } from '../surfaces/contract.js'
import {
    isTrustDecision,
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
    readonly resetAnswer?: InitApplicationInput['resetAnswer']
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
 * The answers file's optional [provenance] table says who chose an answer: "human" (the default, except
 * for a trust decision, which a file cannot show a person made),
 * "agent-default" when the setup agent picked it because the person let it choose, or "derived" when
 * the setup agent accepts the value init read from exact sources. Without it, every value an agent
 * invented was written into cockpit.toml as something the operator stated. A derived field needs no
 * value in the file: init answers it with what it read, and the document owner checks it either way.
 */
const PROVENANCE_TABLE = 'provenance'
const PROVENANCE_VALUES: Readonly<Record<string, AnswerProvenance>> = { human: 'operator-confirmed', 'agent-default': 'agent-default', derived: 'derived' }
// cockpit proposes at most part of the machine floor, since free disk and the cold start time have no
// source; an answers file that does not attribute one is recorded as unattributed rather than as the person's.
const UNATTRIBUTED_UNLESS_MARKED: readonly string[] = ['environment.machine']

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

/** Reads the [provenance] table into field -> provenance, or names what is wrong with it. */
function answerProvenance(answers: Readonly<Record<string, unknown>>, answered: ReadonlyMap<string, unknown>):
    { marks: Map<string, AnswerProvenance> } | { refusal: InitApplicationOutcome } {
    const marks = new Map<string, AnswerProvenance>()
    const table = answers[PROVENANCE_TABLE]
    if (table === undefined) return { marks }
    if (!isTable(table)) return { refusal: refusal('INIT_ANSWER_INVALID', `${PROVENANCE_TABLE} must be a table of answer field = "human", "agent-default" or "derived"`) }
    const problems: string[] = []
    const walk = (current: Record<string, unknown>, prefix: string) => {
        for (const [key, value] of Object.entries(current)) {
            const path = prefix === '' ? key : `${prefix}.${key}`
            if (isTable(value)) { walk(value, path); continue }
            if (!(ANSWER_FIELDS as readonly string[]).includes(path) || path === 'cockpit.root' || path === TOOLS_FIELD && value !== 'derived') {
                problems.push(`provenance names no recorded interview answer: ${path}`)
            } else if (typeof value !== 'string' || PROVENANCE_VALUES[value] === undefined) {
                problems.push(`provenance.${path} must be "human", "agent-default" or "derived"`)
            } else if (!answered.has(path) && value !== 'derived') {
                problems.push(`provenance names ${path}, which the answers file does not answer`)
            } else marks.set(path, PROVENANCE_VALUES[value]!)
        }
    }
    walk(table, '')
    return problems.length === 0 ? { marks }
        : { refusal: refusal('INIT_ANSWER_INVALID', `${problems.join('; ')}; the [provenance] table says who chose each answer and is optional`) }
}

/**
 * Who chose the answer to one question, as the answers file records it. An agent can write that file,
 * so its word is not evidence a person decided: a trust decision it supplies is never recorded as the
 * operator's, whatever its [provenance] says, and cockpit.toml names it in a comment for the person reviewing the diff.
 */
function provenanceFor(field: string, marks: ReadonlyMap<string, AnswerProvenance>): AnswerProvenance {
    if (field === 'configuration.defaults') return 'operator-confirmed'
    const marked = marks.get(field)
    // One marked derived is still checked against what init read, and refused where it read nothing.
    if (isTrustDecision(field)) return marked === 'agent-default' || marked === 'derived' ? marked : 'unattributed'
    return marked ?? (UNATTRIBUTED_UNLESS_MARKED.includes(field) ? 'unattributed' : 'operator-confirmed')
}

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
    marks: ReadonlyMap<string, AnswerProvenance>): InitApplicationOutcome {
    const interview = outcome.result?.interview
    if (!interview) return outcome
    const stopped = outcome.result?.question?.field
    // The document owner asks for the machine floor and posture only when Compose files are declared.
    const compose = supplied.get('environment.compose_files')
    const runtimeDeferred = Array.isArray(compose) && compose.length === 0
    const answered = (field: string) => field === 'configuration.defaults' || supplied.has(field) || marks.get(field) === 'derived'
            || runtimeDeferred && (field === 'environment.machine' || field === 'environment.posture')
    return { ...outcome, result: { ...outcome.result!, interview: { ...interview,
        outstanding: interview.outstanding.filter(row => row.field === stopped || !answered(row.field)) } } }
}

type UnattendedAnswer = { kind: 'answer'; bytes: string } | { kind: 'missing' } | { kind: 'refusal'; outcome: InitApplicationOutcome }

/**
 * The value init read for a field from exact sources, as the pending run proposed it; "answered"
 * when an earlier run already recorded the field, whose recorded answer stays in force.
 */
function derivedProposal(field: string, pending: InitApplicationOutcome): { value: unknown } | 'answered' | undefined {
    const interview = pending.result?.interview
    if (interview?.answered.includes(field)) return 'answered'
    const proposal = interview?.outstanding.find(row => row.field === field)?.proposals
        .find(row => row.target === field && row.provenance.kind === 'derived')
    return proposal && { value: proposal.value }
}

function unattendedAnswer(
    field: string,
    supplied: ReadonlyMap<string, unknown>,
    marks: ReadonlyMap<string, AnswerProvenance>,
    pending: InitApplicationOutcome,
): UnattendedAnswer {
    let value = supplied.get(field)
    if (value === undefined && marks.get(field) === 'derived') {
        const derived = derivedProposal(field, pending)
        if (derived === 'answered') return { kind: 'missing' }
        if (derived === undefined) return { kind: 'refusal', outcome: refusal('INIT_ANSWER_INVALID',
            `provenance.${field} is "derived", but init read no complete value for ${field} from an exact source; answer it in the answers file and mark it "human" once a person states it, or "agent-default" when you chose it`) }
        value = derived.value
    }
    if (value === undefined) return { kind: 'missing' }
    try { return { kind: 'answer', bytes: JSON.stringify(value) } }
    catch (error) {
        return { kind: 'refusal', outcome: refusal('INIT_ANSWER_INVALID',
            `the answer for ${field} cannot be written as JSON (${error instanceof Error ? error.message : 'unknown error'})`) }
    }
}

/**
 * An answer an earlier run recorded stays in force, so a different value in the file must not be
 * accepted quietly: the person approved the file's bytes, not the recorded ones.
 */
function recordedAnswerConflict(
    input: Pick<InitApplicationInput, 'root' | 'tools'>,
    preview: InitApplicationOutcome,
    supplied: ReadonlyMap<string, unknown>,
    marks: ReadonlyMap<string, AnswerProvenance>,
): InitApplicationOutcome | undefined {
    const placement = preview.result?.interview?.cockpitRoot
    const suppliedPlacement = supplied.get('cockpit.root')
    if (placement !== undefined && suppliedPlacement !== undefined && suppliedPlacement !== placement) return refusal('INIT_ANSWER_CONFLICT',
        `the answers file gives cockpit.root = ${JSON.stringify(suppliedPlacement)}, but this cockpit was created ${placement === 'in-repo' ? 'inside the product repository' : 'in a dedicated folder'}; init does not move an existing cockpit, so drop cockpit.root from the answers file or set it to ${JSON.stringify(placement)}`)
    const answered = preview.result?.interview?.answered ?? []
    const recorded = preview.result?.estate?.answers ?? []
    for (const [index, field] of answered.entries()) {
        // The defaults are written as drafted, not taken from the answers file.
        if (field === 'configuration.defaults') continue
        const now = unattendedAnswer(field, supplied, marks, preview)
        if (now.kind === 'refusal') return now.outcome
        if (now.kind !== 'answer' || recorded[index] === undefined) continue
        let same = false
        // A recorded or supplied answer that is not JSON cannot match, which the conflict refusal below reports.
        try { same = canonicalJson(JSON.parse(now.bytes)) === canonicalJson(JSON.parse(recorded[index]!.bytes)) } catch { same = false }
        if (same && provenanceFor(field, marks) !== recorded[index]!.provenance) same = false
        if (!same) return refusal('INIT_ANSWER_CONFLICT',
            `the answers file gives a different value for ${field} than the answer an earlier run recorded; drop ${field} from the answers file to keep the recorded answer, or, before cockpit.toml is prepared, preview a reset with ${initCommand({ root: input.root, target: input.tools.join(','), args: `--reset-answer ${field} --json` })}`)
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
    const provenance = unattended && supplied ? answerProvenance(unattended.answers, supplied.fields) : { marks: new Map<string, AnswerProvenance>() }
    if ('refusal' in provenance) return provenance.refusal
    const { marks } = provenance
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
        ...(input.resetAnswer === undefined ? {} : { resetAnswer: input.resetAnswer }),
    }
    if (input.resetAnswer !== undefined) {
        const resetPreview = { field: input.resetAnswer.field }
        const direct = await application({ ...shared, resetAnswer: resetPreview, accepted: false })
        if (direct.kind === 'pending' && direct.result?.resetAnswer?.field === input.resetAnswer.field) {
            if (input.resetAnswer.acceptedPreviewSha256 === undefined) return direct
            return application({ ...shared, accepted: false })
        }
        if (direct.kind !== 'refusal' || direct.diagnostics.length !== 1
            || direct.diagnostics[0]?.code !== 'INIT_ANSWER_RESET_UNAVAILABLE') return direct
        const { resetAnswer: _resetAnswer, ...discoveryInput } = shared
        const discovery = await application({ ...discoveryInput, accepted: false })
        const option = discovery.result?.cockpitRoot?.options.find(row => row.answer === 'dedicated')
        if (!option || option.unavailable !== undefined) return direct
        const routed = { ...shared, root: option.root,
            cockpitRoot: { kind: 'dedicated' as const, firstSibling: option.firstSibling } }
        const preview = await application({ ...routed, resetAnswer: resetPreview, accepted: false })
        if (input.resetAnswer.acceptedPreviewSha256 === undefined || preview.kind !== 'pending'
            || preview.result?.resetAnswer?.field !== input.resetAnswer.field) return preview
        return application({ ...routed, accepted: false })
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
    if (unattended && supplied) {
        const conflict = recordedAnswerConflict(shared, preview, supplied.fields, marks)
        if (conflict) return conflict
    }
    let outcome = preview.result?.question === undefined ? await application(accepted) : preview
    for (let answered = 0; outcome.kind === 'pending' && outcome.result?.question !== undefined; answered += 1) {
        if (answered >= MAX_INTERVIEW_ANSWERS) return refusal('INIT_INTERVIEW_LIMIT_EXCEEDED',
            `the interview still asks questions after ${MAX_INTERVIEW_ANSWERS} answers; rerun ${initCommand({ root: input.root, target: shared.tools.join(',') })} with the same options to resume from the persisted answers`)
        const question = outcome.result.question
        let bytes: string | undefined
        // A person typing at the terminal states their own answer.
        let answerProvenanceValue: AnswerProvenance = 'operator-confirmed'
        if (question.field === 'configuration.defaults') {
            // The defaults are written into cockpit.toml as drafted; the person reviews them in the diff.
            bytes = JSON.stringify({ confirmed: true, sha256: question.expectedSha256 })
        } else if (unattended && supplied) {
            const resolved = unattendedAnswer(question.field, supplied.fields, marks, outcome)
            if (resolved.kind === 'refusal') return resolved.outcome
            // An unanswered field is not a failure: the pending result lists what is still outstanding.
            if (resolved.kind === 'missing') return leftOutstanding(outcome, supplied.fields, marks)
            bytes = resolved.bytes
            answerProvenanceValue = provenanceFor(question.field, marks)
        } else {
            if (!io.answerQuestion) return outcome
            bytes = await io.answerQuestion(question)
            if (bytes === undefined) return refusal('GREENFIELD_ANSWER_REQUIRED', 'greenfield init requires an explicit answer to the named question')
        }
        outcome = await application({ ...accepted, greenfieldAnswer: {
            questionId: question.id, bytes, provenance: answerProvenanceValue,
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
