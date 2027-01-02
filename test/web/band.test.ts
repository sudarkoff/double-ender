import { describe, expect, test } from 'vitest'
import type { Moment, Person, SessionState, TakeSummary } from '../../src/shared/protocol.ts'
import { bandFor, momentText } from '../../web/lib/band.ts'
import { struggling, Warnings, warningText } from '../../web/lib/warnings.ts'

const person = (name: string, over: Partial<Person> = {}): Person => ({
  id: name, role: name === 'George' ? 'host' : 'guest', name, joined: true, connected: true, ready: true, headphones: true, trouble: null,
  chunks: 0, stored: 0, done: true, storedToMs: null, checked: true, cutOff: false, recorded: false, link: name === 'George' ? null : 'abcd', ...over,
})
const moment = (over: Partial<Moment> = {}): Moment => ({
  id: 'm', takeId: 't', participantId: 'Sam', kind: 'distorted', startMs: 900, endMs: 1900, seconds: 12, isOpen: true, isSerious: true, isFine: false, ...over,
})
const [george, sam] = [person('George'), person('Sam')]
const take: TakeSummary = { id: 't', status: 'complete', missingSeconds: 0, startedAtMs: 0, durationMs: 42 * 60_000 }
const show = (over: Partial<SessionState> = {}, minutes: number | null = 4, isLate = false) => {
  const state = { take: null, takes: [take], people: [george, sam], moments: [], ...over } as unknown as SessionState
  const band = bandFor(state, () => minutes, isLate)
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
    expect(show({ people: [george, person('Sam', { connected: false })] })![0]).toBe('good')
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

  test('a camera or microphone that died is not good, though uploads still go on', () => {
    const waiting = { takes: [{ ...take, status: 'waiting' as const }] }
    const gone = 'Part of Sam’s recording is missing from take 1. Record that part again before Sam goes.'
    for (const over of [{ trouble: 'interrupted', done: false }, { trouble: 'refused', done: false }, { cutOff: true, done: false }, { cutOff: true }] as const)
      expect(show({ ...waiting, people: [george, person('Sam', over)] })).toEqual(['bad', 'Stay on the call', gone])
    // The uploads of an earlier recording, or a disk that is full, lose nothing.
    for (const trouble of ['auth', 'disk-full', 'slow-camera', 'struggling'] as const)
      expect(show({ ...waiting, people: [george, person('Sam', { trouble, done: false })] })![0]).toBe('wait')
    expect(show({ people: [george, person('Sam', { trouble: 'interrupted' })] })![0]).toBe('good')
  })

  test('an earlier take that isn’t good is not forgotten', () => {
    const first: TakeSummary = { ...take, id: 's', status: 'partial', missingSeconds: 1200 }
    const text = 'Take 2 is 42 minutes long. There is still a problem in take 1. You can say goodbye.'
    expect(show({ takes: [first, take] })).toEqual(['good', 'You have all of take 2', text])
    expect(show({ takes: [{ ...take, id: 's' }, take], moments: [moment({ takeId: 's' })] })).toEqual(['good', 'You have all of take 2', text])
    expect(show({ takes: [first, { ...take, status: 'waiting' }], people: [george, person('Sam', { done: false })] })![2]).toBe(
      'Take 2 is good. There is still a problem in take 1. Sam has to keep their page open for about 4 minutes.')
  })

  test('a removed guest with something left is not good', () => {
    expect(show({ people: [george, person('Sam', { link: null, connected: false, done: false })] })!.slice(0, 2)).toEqual(['wait', 'Waiting for Sam'])
  })

  test('sound that nobody looked at is not called good', () => {
    expect(show({ people: [george, person('Sam', { connected: false, checked: false })] })![2]).toBe('Take 1 is 42 minutes long. Nobody has checked Sam’s sound. You can say goodbye.')
    expect(show({ people: [george, person('Sam', { checked: false })] }, 4, true)![0]).toBe('good')
    expect(show({ people: [george, person('Sam', { checked: false, done: false })] }, 4, true)![2]).toBe('Nobody has checked Sam’s sound. Sam has to keep their page open for about 4 minutes.')
  })

  test('a server from before this existed breaks nothing', () => {
    const old = person('Sam') as Partial<Person>
    delete old.checked
    expect(show({ moments: undefined, people: [george, old as Person] })![0]).toBe('good')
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
    expect(warnings.pick([quiet, moment()], 2000)?.kind).toBe('quiet')
    // Unless nothing is being saved.
    expect(warnings.pick([quiet, moment({ kind: 'silent' })], 3000)?.kind).toBe('silent')
    expect(warnings.pick([quiet, moment({ kind: 'silent' })], 4000)?.kind).toBe('silent')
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
    expect(warnings.pick([moment({ id: 'n' })], 5.1 * MINUTE)).toMatchObject({ id: 'n' })
  })

  test('one that went away by itself doesn’t come back at once either', () => {
    const warnings = new Warnings()
    warnings.pick([moment()], 0)
    warnings.pick([moment()], 2 * MINUTE)
    expect(warnings.pick([], 3 * MINUTE)).toBeUndefined()
    expect(warnings.pick([moment()], 6 * MINUTE)).toBeUndefined()
    expect(warnings.pick([moment()], 8 * MINUTE)).toBeDefined()
  })

  test('a struggling computer comes last, and never hides what is wrong with the sound', () => {
    const warnings = new Warnings()
    const slow = struggling([george, person('Sam', { trouble: 'struggling' })])
    expect(warnings.pick(slow, 0)).toMatchObject({ kind: 'struggling', participantId: 'Sam' })
    expect(warnings.pick([...slow, quiet], 1000)?.kind).toBe('quiet')
    expect(warningText({ kind: 'struggling' }, sam)).toBe('Sam’s computer is struggling. Ask them to close other apps or plug in the charger.')
    expect(warningText({ kind: 'struggling' }, george)).toBe('Your computer is struggling. Close other apps or plug in the charger.')
  })

  test('a lost picture comes before sound that is only bad', () => {
    const warnings = new Warnings()
    expect(warnings.pick([quiet], 0)?.kind).toBe('quiet')
    expect(warnings.pick([quiet, moment({ id: 'b', kind: 'black', isOpen: true })], 1000)?.kind).toBe('black')
    expect(warningText({ kind: 'black' }, sam)).toBe('Sam’s picture is black. Ask them to check their camera.')
    expect(warningText({ kind: 'frozen' }, george)).toBe('Your picture is frozen. Reload this page.')
  })

  test('what this page doesn’t know yet hides nothing', () => {
    const unknown = moment({ id: 'u', kind: 'aliens' as never, isOpen: true })
    expect(new Warnings().pick([unknown, quiet], 0)?.kind).toBe('quiet')
    expect(momentText(unknown, sam)).toBe('Something is wrong with Sam’s recording. Reload this page to read what it is')
  })

  test('it says what to do', () => {
    expect(warningText(moment(), sam)).toBe('Sam’s microphone is distorting. Ask them to move back a little.')
    expect(warningText(moment(), george)).toBe('Your microphone is distorting. Move back a little.')
    expect(warningText(moment({ kind: 'unreadable' }), george)).toBe('Part of your sound was saved badly. Stop and record a new take.')
  })
})

test.each([
  [['distorted'], 'Listen to this before Sam goes.'],
  [['distorted', 'black'], 'Record that part again before Sam goes.'],
  [['blurred', 'dark'], 'Check this before Sam goes.'],
] as const)('with %s, the band says what to do', (kinds, text) => {
  expect(show({ moments: kinds.map((kind, i) => moment({ id: `${i}`, kind })) })).toContain(text)
})
