import { expect, it } from 'vitest'
import { keptRenders } from './kept-renders.js'

it('renders the same inputs once, keeps no refusal, and renders other inputs again', async () => {
    const kept = keptRenders<{ kind: string; files: { path: string }[] }>()
    let renders = 0
    const render = (kind: string) => async () => { renders += 1; return { kind, files: [{ path: `file-${renders}` }] } }

    const first = await kept({ sources: ['a'] }, render('complete'))
    expect(await kept({ sources: ['a'] }, render('complete'))).toBe(first)
    expect(renders).toBe(1)
    expect(Object.isFrozen(first.files[0])).toBe(true)

    expect(await kept({ sources: ['b'] }, render('refusal'))).toMatchObject({ kind: 'refusal' })
    expect(await kept({ sources: ['b'] }, render('complete'))).toMatchObject({ kind: 'complete' })
    expect(renders).toBe(3)
})
