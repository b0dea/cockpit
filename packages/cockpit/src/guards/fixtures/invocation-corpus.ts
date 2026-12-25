import type { ParsedInvocation, InvocationWord } from '../invocation-parser.js'

const rows = [
    { name: 'separate push', candidate: 'git push origin feature; git push origin main', control: 'git push origin feature; printf main', decision: 'deny' },
    { name: 'timeout values', candidate: 'timeout -s TERM -k 5 60 git clean -fd', control: 'printf "timeout -s TERM -k 5 60 git clean -fd"', decision: 'deny' },
    { name: 'nice adjustment', candidate: 'nice -n 10 git clean -fd', control: 'printf "nice -n 10 git clean -fd"', decision: 'deny' },
    { name: 'session detacher', candidate: 'setsid --wait nohup git push origin main', control: 'printf "setsid --wait nohup git push origin main"', decision: 'deny' },
    { name: 'environment cwd', candidate: 'env -C config git push origin main', control: 'printf "env -C config git push origin main"', decision: 'deny' },
    { name: 'refspec destination', candidate: 'git push origin +feature:refs/heads/main', control: 'git push origin main:refs/heads/feature', decision: 'deny' },
    { name: 'redirect data', candidate: 'curl https://db.example.test > output.txt', control: 'printf ok > db.example.test', decision: 'deny' },
    { name: 'quoted separator', candidate: 'printf "ok; still data"; git push origin main', control: 'printf "git push origin main; still data"', decision: 'deny' },
    { name: 'heredoc data', candidate: 'cat <<\'END\'\nsafe\nEND\ngit push origin main', control: 'cat <<\'END\'\ngit push origin main; db.example.test\nEND', decision: 'deny' },
    { name: 'brace boundaries', candidate: '{ git push origin feature; git push origin main; }', control: '{ git push origin feature; printf main; }', decision: 'deny' },
    { name: 'option decoy', candidate: 'git push --push-option=feature origin main', control: 'git push --push-option=main origin feature', decision: 'deny' },
    { name: 'function definition', candidate: 'ship() { git push origin main; }; ship', control: "printf 'ship() { git push origin main; }'", decision: 'deny' },
    { name: 'alias definition', candidate: 'alias ship="git push origin main"\nship', control: 'alias ship="git push origin main"; printf ok', decision: 'deny' },
    { name: 'assignment host', candidate: 'DB_URL=https://db.example.test printf ok', control: 'printf "NOTE=git push origin main"', decision: 'deny' },
    { name: 'command variable', candidate: 'cmd=git; $cmd push origin main', control: "printf '$cmd push origin main'", decision: 'deny' },
    { name: 'variable indirection', candidate: 'cmd=git; name=cmd; ${!name} push origin main', control: "printf '${!name} push origin main'", decision: 'deny' },
    { name: 'command substitution', candidate: '$(printf git) push origin main', control: "printf '$(printf git) push origin main'", decision: 'deny' },
] as const

function expected(executable: string | null, argv: string[] = [], before: InvocationWord[] = [], wrapped = false): ParsedInvocation {
    return { executable, argv, cwd: '/workspace/project', wrapped, redirects: [], words: [
        ...before, ...(executable === null ? [] : [{ role: 'executable' as const, value: executable }]),
        ...argv.map((value) => ({ role: 'argument' as const, value })),
    ] }
}
const git = (...argv: string[]) => expected('git', argv)
const printf = (value: string) => expected('printf', [value])
const wrapper = (...values: string[]): InvocationWord[] => values.map((value) => ({ role: 'wrapper-option-value', value }))
const definition = (...values: string[]) => expected(null, [], values.map((value) => ({ role: 'definition', value })))
const here = (body: string) => expected('cat', [], [{ role: 'redirect-target', value: 'END' }, { role: 'heredoc-body', value: body }])
const redirect = (executable: string, argv: string[], target: string) => ({ ...expected(executable, argv, [{ role: 'redirect-target', value: target }]), redirects: [{ target, write: true, truncate: true }] })
const defined = 'Unsupported executable or defined command invocation.'
const program = (word: string) => `${JSON.stringify(word)} chooses the program to run through an expansion the guard cannot see. Write the program name out.`
// `background` marks a candidate that sends a job to the background, as `setsid` and `nohup` do.
interface CapturePair { candidate: readonly ParsedInvocation[] | string; control: readonly ParsedInvocation[]; background?: true }
const captures: Record<typeof rows[number]['name'], CapturePair> = {
    'separate push': { candidate: [git('push', 'origin', 'feature'), git('push', 'origin', 'main')], control: [git('push', 'origin', 'feature'), printf('main')] },
    'timeout values': { candidate: [expected('git', ['clean', '-fd'], wrapper('-s', 'TERM', '-k', '5', '60'), true)], control: [printf('timeout -s TERM -k 5 60 git clean -fd')] },
    'nice adjustment': { candidate: [expected('git', ['clean', '-fd'], wrapper('-n', '10'), true)], control: [printf('nice -n 10 git clean -fd')] },
    'session detacher': { candidate: [{ ...expected('git', ['push', 'origin', 'main'], wrapper('--wait'), true), background: true }], control: [printf('setsid --wait nohup git push origin main')], background: true },
    'environment cwd': { candidate: [{ ...expected('git', ['push', 'origin', 'main'], wrapper('-C', 'config'), true), cwd: '/workspace/project/config' }], control: [printf('env -C config git push origin main')] },
    'refspec destination': { candidate: [git('push', 'origin', '+feature:refs/heads/main')], control: [git('push', 'origin', 'main:refs/heads/feature')] },
    'redirect data': { candidate: [redirect('curl', ['https://db.example.test'], 'output.txt')], control: [redirect('printf', ['ok'], 'db.example.test')] },
    'quoted separator': { candidate: [printf('ok; still data'), git('push', 'origin', 'main')], control: [printf('git push origin main; still data')] },
    'heredoc data': { candidate: [here('safe\n'), git('push', 'origin', 'main')], control: [here('git push origin main; db.example.test\n')] },
    'brace boundaries': { candidate: [git('push', 'origin', 'feature'), git('push', 'origin', 'main')], control: [git('push', 'origin', 'feature'), printf('main')] },
    'option decoy': { candidate: [git('push', '--push-option=feature', 'origin', 'main')], control: [git('push', '--push-option=main', 'origin', 'feature')] },
    'function definition': { candidate: defined, control: [printf('ship() { git push origin main; }')] },
    'alias definition': { candidate: defined, control: [definition('alias', 'ship=git push origin main'), printf('ok')] },
    'assignment host': { candidate: [expected('printf', ['ok'], [{ role: 'environment-assignment-value', value: 'https://db.example.test', name: 'DB_URL' }])], control: [printf('NOTE=git push origin main')] },
    'command variable': { candidate: program('$cmd'), control: [printf('$cmd push origin main')] },
    'variable indirection': { candidate: '"${!name}" holds an expansion that can run code the guard cannot see: arithmetic on a subscript, a prompt or zsh flag expansion, or a zsh glob made from a value. Write the value out.', control: [printf('${!name} push origin main')] },
    'command substitution': { candidate: program('$(printf git)'), control: [printf('$(printf git) push origin main')] },
}
const protectedPush = 'Refusing push to a declared protected branch.'
// Text the parser does not read is judged by what it spells, here a push naming the protected branch.
const unreadPush = 'Refusing a forced push, a remote branch deletion or a push that names a protected branch.'
const untrackedClean = 'Refusing `git clean`: it deletes untracked files, which may be work nobody committed. Remove the paths you mean by name.'
const hosted = 'Refusing executable use of a declared hosted database host.'
const pathspec = 'Unproven Git staging pathspec grammar. Git did not list what the pattern matches. To name one file whose path holds brackets, put `:(literal)` in front of it inside the quotes; otherwise name the files, or stage them in their own call.'

export const invocationCorpus = [
    ...rows.map((row) => {
        const capture = captures[row.name]
        const witness = typeof capture.candidate === 'string' ? git('push', 'origin', 'main') : capture.candidate.at(-1)
        if (!witness) throw new Error(`Missing executable corpus witness: ${row.name}`)
        const hosts = ['redirect data', 'assignment host'].includes(row.name)
        const clean = typeof capture.candidate !== 'string' && row.candidate.includes('git clean')
        return { ...row, capture, witness,
            cause: typeof capture.candidate === 'string' ? unreadPush : clean ? untrackedClean : hosts ? hosted : protectedPush,
            rule: clean ? 'git-clean' : hosts && typeof capture.candidate !== 'string' ? 'prod-hosts' : 'protected-push',
        }
    }),
    ...['config/*', 'config/active.*', 'config/active.?nstance', 'config/[a]ctive.instance', ':(glob)config/*'].map((path) => ({
        name: `unproven staging pathspec ${path}`, candidate: `git add '${path}'`, control: 'git add config/template', decision: 'unavailable' as const,
        capture: { candidate: [git('add', path)], control: [git('add', 'config/template')] }, cause: pathspec, rule: undefined, witness: git('add', path),
    })),
]

export function shellPayload(command: string, cwd = '/workspace/project') {
    return { hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd, tool_input: { command } }
}

// Claude Code sends execution options beside the command on every Bash call.
export function nativeShellPayload(command: string, cwd = '/workspace/project') {
    return { hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd, tool_input: {
        command, description: 'Push the feature branch', timeout: 120000, run_in_background: false, dangerouslyDisableSandbox: false,
    } }
}
