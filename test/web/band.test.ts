import { describe, expect, test } from 'vitest'
import type { Moment, Person, SessionState, TakeSummary } from '../../src/shared/protocol.ts'
import { bandFor, momentText } from '../../web/lib/band.ts'
import { Warnings, warningText } from '../../web/lib/warnings.ts'

const person = (name: string, over: Partial<Person> = {}): Person => ({
  id: name, role: name === 'George' ? 'host' : 'guest', name, joined: true, connected: true, ready: true, headphones: true, trouble: null,
  chunks: 0, stored: 0, done: true, storedToMs: null, checked: true, link: name === 'George' ? null : 'abcd', ...over,
})
const moment = (over: Partial<Moment> = {}): Moment => ({
  id: 'm', participantId: 'Sam', kind: 'distorted', startMs: 900, endMs: 1900, seconds: 12, isOpen: true, isSerious: true, isFine: false, ...over,
})
const [george, sam] = [person('George'), person('Sam')]
const take: TakeSummary = { id: 't', status: 'complete', missingSeconds: 0, startedAtMs: 0, durationMs: 42 * 60_000 }
const show = (over: Partial<SessionState> = {}, minutes: number | null = 4) => {
  const state = { take: null, takes: [take], people: [george, sam], moments: [], ...over } as unknown as SessionState
  const band = bandFor(state, () => minutes)
  return band && [band.tone, band.title, band.text]
}

describe('after Stop', () => {
  test('nothing was recorded, or it still is', () => {
    expect(show({ takes: [] })).toBeUndefined()
    expect(show({ take: { id: 'u', startedAtMs: 0 } })).toBeUndefined()
  })

  test('everything is here', () => {
    expect(show()).toEqual(['good', 'You have everything', 'Take 1 is 42 minutes long. You can say goodbye.'])
    expect(show({ people: [george] })).toEqual(['good', 'You have everything', 'Take 1 is 42 minutes long.'])
  })

  test('uploads are still going', () => {
    const late = { done: false }
    const waiting = { takes: [{ ...take, status: 'waiting' as const }] }
    const text = (people: Person[], minutes?: number | null) => show({ ...waiting, people }, minutes)
    expect(text([george, person('Sam', late)])).toEqual(['wait', 'You can say goodbye', 'The recording is good. Sam has to keep their page open for about 4 minutes.'])
    expect(text([george, person('Sam', late)], null)![2]).toBe('The recording is good. Sam has to keep their page open until the upload is done.')
    expect(text([person('George', late), sam], 1)![2]).toBe('The recording is good. Keep this page open for about a minute.')
    expect(text([person('George', late), person('Sam', late)])![2]).toBe('The recording is good. You and Sam have to keep your pages open for about 4 minutes.')
    expect(text([george, person('Sam', late), person('Ana', late)])![2]).toBe('The recording is good. Sam and Ana have to keep their pages open for about 4 minutes.')
    expect(text([person('George', late)])).toEqual(['wait', 'The recording is good', 'Keep this page open for about 4 minutes.'])
  })

  test('somebody’s computer is gone, with part of the recording', () => {
    expect(show({ people: [george, person('Sam', { connected: false, done: false, checked: false })] })).toEqual(['wait', 'Waiting for Sam', 'Part of the recording is still on their computer. Ask them to open their link again, in the same browser.'])
  })

  test('a guest who left when everything was in is no reason to wait', () => {
    expect(show({ people: [george, person('Sam', { connected: false, checked: false })] })![0]).toBe('good')
  })

  test('a computer is still looking at what it recorded', () => {
    expect(show({ people: [george, person('Sam', { checked: false })] })).toEqual(['busy', 'Checking take 1', 'This takes a moment.'])
  })

  test('something needs the host’s ears, until they say it is fine', () => {
    expect(show({ moments: [moment()] })).toEqual(['bad', 'Stay on the call', 'Listen to this before Sam goes.'])
    expect(show({ moments: [moment()], people: [george, sam, person('Ana')] })![2]).toBe('Listen to this before anyone leaves.')
    expect(show({ moments: [moment()], people: [george] })).toEqual(['bad', 'Check this take', 'Listen to this.'])
    expect(show({ moments: [moment({ kind: 'silent' })] })![2]).toBe('Record that part again before Sam goes.')
    expect(show({ moments: [moment({ isFine: true })] })![0]).toBe('good')
  })

  test('part of it is lost', () => {
    expect(show({ takes: [take, { ...take, status: 'partial', missingSeconds: 8 }] })).toEqual(['bad', 'Stay on the call', 'Take 2 is missing 8 seconds. Record that part again before Sam goes.'])
    expect(show({ takes: [{ ...take, status: 'partial' }] })![2]).toBe('A camera or microphone stopped before take 1 was over. Record that part again before Sam goes.')
  })

  test('what is wrong, in words', () => {
    expect(momentText(moment(), sam)).toBe('Sam’s recorded sound is distorted for 12 seconds')
    expect(momentText(moment({ kind: 'quiet', seconds: 180 }), george)).toBe('Your recorded sound is far too quiet for 3 minutes')
    expect(momentText(moment({ kind: 'unreadable', seconds: 4 }), sam)).toBe('Sam’s recorded sound can’t be opened for 4 seconds')
  })
})

describe('warnings during a take', () => {
  const MINUTE = 60_000
  const quiet = moment({ id: 'q', kind: 'quiet' })

  test('one at a time, and the worst first', () => {
    const warnings = new Warnings()
    expect(warnings.pick([quiet, moment()], 0)?.kind).toBe('distorted')
    expect(warnings.pick([quiet], 1000)?.kind).toBe('quiet')
    // Another one doesn't push it away.
    expect(warnings.pick([quiet, moment({ kind: 'silent' })], 2000)?.kind).toBe('quiet')
  })

  test('only what is serious and still going on', () => {
    const warnings = new Warnings()
    expect(warnings.pick([moment({ isSerious: false }), moment({ isOpen: false }), moment({ isFine: true })], 0)).toBeUndefined()
  })

  test('Got it closes it, and the same one doesn’t come back within five minutes', () => {
    const warnings = new Warnings()
    warnings.pick([moment()], 0)
    warnings.close()
    expect(warnings.pick([moment()], 1000)).toBeUndefined()
    expect(warnings.pick([moment({ id: 'n' })], 4.9 * MINUTE)).toBeUndefined()
    expect(warnings.pick([moment({ id: 'n', participantId: 'Ana' })], 4.9 * MINUTE)?.participantId).toBe('Ana')
    expect(warnings.pick([moment({ id: 'n' })], 5.1 * MINUTE)?.id).toBe('n')
  })

  test('one that went away by itself doesn’t come back at once either', () => {
    const warnings = new Warnings()
    warnings.pick([moment()], 0)
    warnings.pick([moment()], 2 * MINUTE)
    expect(warnings.pick([], 3 * MINUTE)).toBeUndefined()
    expect(warnings.pick([moment()], 6 * MINUTE)).toBeUndefined()
    expect(warnings.pick([moment()], 8 * MINUTE)).toBeDefined()
  })

  test('it says what to do', () => {
    expect(warningText(moment(), sam)).toBe('Sam’s microphone is distorting. Ask them to move back a little.')
    expect(warningText(moment(), george)).toBe('Your microphone is distorting. Move back a little.')
    expect(warningText(moment({ kind: 'unreadable' }), george)).toBe('Part of your sound was saved badly. Stop and record a new take.')
  })
})
