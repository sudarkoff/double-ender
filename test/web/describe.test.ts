import { expect, test } from 'vitest'
import type { Person, SessionState, Summary } from '../../src/shared/protocol.ts'
import { describePerson, describeSession, guestScreen, joinNames, lengthText, minutesText, mustSignIn, opensOnLinks, pictureText, sessionDate, sizeText, takeLength, takeStatus } from '../../web/lib/describe.ts'

const sam: Person = {
  id: 'p', role: 'guest', name: 'Sam', joined: true, connected: true, ready: true, headphones: true, trouble: null,
  chunks: 0, stored: 0, done: true, storedToMs: null, checked: true, cutOff: false, recorded: false, link: 'abcd1234',
}
const line = (over: Partial<Person>, startedAtMs?: number) => {
  const { what, upload } = describePerson({ ...sam, ...over }, { take: startedAtMs === undefined ? null : { id: 't', startedAtMs } } as SessionState)
  return [what, upload].filter(Boolean).join(' | ')
}

test('what the host reads about a person', () => {
  expect(line({ joined: false, connected: false, ready: false })).toBe('Hasn’t opened the link yet')
  expect(line({ connected: false, ready: false })).toBe('Not here')
  expect(line({ ready: false })).toBe('Setting up')
  expect(line({ link: null, connected: false, ready: false })).toBe('Removed')
  expect(line({})).toBe('Ready')
  expect(line({ headphones: false })).toBe('Ready, but without headphones, so expect some echo')
  expect(line({ done: false, chunks: 200, stored: 125 })).toBe('Ready | 62% uploaded')
  expect(line({ storedToMs: 1_301_000 }, 1000)).toBe('Sound and picture are being saved | Uploaded to 21:40')
  expect(line({}, 1000)).toBe('Sound and picture are being saved')
  expect(line({ trouble: 'cam-dropped' }, 1000)).toBe('Memory is full, so the picture stopped. Sound goes on')
  expect(line({ trouble: 'slow-camera' }, 1000)).toBe('Sam’s camera has slowed down. Ask them to reload the page')
  expect(line({ trouble: 'slow-camera', role: 'host', name: 'George' }, 1000)).toBe('Your camera has slowed down. Reload this page to fix it')
  expect(line({ connected: false, ready: false, storedToMs: 5000 }, 1000)).toBe('Lost contact. Their computer goes on recording | Uploaded to 0:04')
})

test('a trouble that this page doesn’t know yet breaks nothing', () => {
  expect(line({ trouble: 'aliens' as never }, 1000)).toBe('Something is wrong. Reload this page to read what it is')
})

test('during a take the host reads one line, and problems apart from it', () => {
  const george: Person = { ...sam, id: 'h', role: 'host', name: 'George', link: null }
  const kim: Person = { ...sam, id: 'k', name: 'Kim' }
  const status = (...people: Person[]) => takeStatus({ take: { id: 't', startedAtMs: 1000 }, people } as SessionState, 301_000)
  expect(status(george)).toEqual({ line: 'Sound and picture are being saved', problems: [] })
  expect(status(george, sam)).toEqual({ line: 'Everyone is being saved', problems: [] })
  expect(status(george, { ...sam, joined: false, connected: false, ready: false }))
    .toEqual({ line: 'George is being saved. Sam: Hasn’t opened the link yet', problems: [] })
  expect(status(george, sam, { ...kim, ready: false })).toEqual({ line: 'George and Sam are being saved. Kim: Setting up', problems: [] })
  // Somebody who was removed is not waited for.
  expect(status(george, { ...sam, link: null, connected: false })).toEqual({ line: 'Sound and picture are being saved', problems: [] })
  expect(status(george, { ...sam, connected: false, storedToMs: 5000 }))
    .toEqual({ line: 'George is being saved', problems: ['Sam: Lost contact. Their computer goes on recording. Uploaded to 0:04'] })
  // An upload that can't keep up is fine, but the host should know that it will take longer.
  expect(status(george, { ...sam, storedToMs: 250_000 }).line).toBe('Everyone is being saved')
  expect(status(george, { ...sam, storedToMs: 121_000 })).toEqual({ line: 'Everyone is being saved. Sam’s upload is 3 minutes behind and catches up later', problems: [] })
  expect(status(george, { ...sam, trouble: 'interrupted' }, kim))
    .toEqual({ line: 'George and Kim are being saved', problems: ['Sam: A camera or microphone stopped. Stop and record a new take'] })
  expect(status(george, { ...sam, trouble: 'slow-camera' }).problems).toEqual(['Sam’s camera has slowed down. Ask them to reload the page'])
  expect(status({ ...george, trouble: 'stall' })).toEqual({ line: '', problems: ['George: No recording for 12 seconds. Stop and record a new take'] })
  // The page itself tells the host about their own camera.
  expect(status(george, { ...sam, trouble: 'struggling' })).toEqual({ line: 'Everyone is being saved', problems: [] })
  expect(status({ ...george, trouble: 'slow-camera' }, sam)).toEqual({ line: 'Sam is being saved', problems: [] })
})

test('the badge of a session', () => {
  const take = (status: Summary['takes'][0]['status'], missingSeconds = 0) => ({ id: 't', status, missingSeconds, startedAtMs: 0, durationMs: 0 })
  const badge = (over: Partial<Summary>) =>
    describeSession({ sessionId: 's', title: 't', createdAtMs: 0, ended: false, takes: [], chunks: 0, stored: 0, ...over }).text
  expect(badge({})).toBe('Ready to record')
  expect(badge({ ended: true })).toBe('Nothing recorded')
  expect(badge({ takes: [take('complete'), take('waiting')], chunks: 100, stored: 71 })).toBe('Uploading 71%')
  expect(badge({ takes: [take('complete'), take('partial', 8)] })).toBe('Missing 8 seconds')
  expect(badge({ takes: [take('partial', 600)] })).toBe('Missing 10 minutes')
  expect(badge({ takes: [take('partial')] })).toBe('Incomplete')
  expect(badge({ takes: [take('complete')] })).toBe('Complete')
})

test('small texts', () => {
  expect(joinNames(['Sam', 'Tom', 'Ana'])).toBe('Sam, Tom, and Ana')
  expect([null, 0, 1, 18, 59, 70, 130].map(minutesText)).toEqual([
    '', 'About a minute left', 'About a minute left', 'About 18 minutes left', 'About 59 minutes left', 'About an hour left', 'About 2 hours left',
  ])
})

test('which screen the guest sees', () => {
  const view = { member: true, joined: true, recording: false, pending: 0, unsaved: 0, saved: 0, ended: false, wasOver: false, me: { chunks: 5, done: true }, closed: undefined, link: undefined }
  const screen = (over: Partial<Parameters<typeof guestScreen>[0]>) => guestScreen({ ...view, ...over })
  expect(screen({ member: false })).toBe('consent')
  expect(screen({ member: false, ended: true })).toBe('over')
  expect(screen({ me: undefined })).toBe('connecting')
  expect(screen({ joined: false })).toBe('setup')
  expect(screen({ recording: true, pending: 3 })).toBe('recording')
  // Between two takes nobody is told that they can leave.
  expect(screen({ pending: 3 })).toBe('waiting')
  expect(screen({})).toBe('waiting')
  expect(screen({ ended: true, pending: 1 })).toBe('uploading')
  expect(screen({ ended: true })).toBe('done')
  expect(screen({ ended: true, me: { chunks: 0, done: true } })).toBe('over')
  // Another window or computer still has some of it.
  expect(screen({ ended: true, me: { chunks: 5, done: false } })).toBe('rest-elsewhere')
  expect(screen({ ended: true, me: { chunks: 0, done: false } })).toBe('rest-elsewhere')
  // The server refused some of it.
  expect(screen({ ended: true, unsaved: 1 })).toBe('save')
  expect(screen({ ended: true, saved: 1, me: { chunks: 5, done: false } })).toBe('done')
  // The call was over and the host opened it again. The camera waits for a click.
  expect(screen({ joined: false, wasOver: true })).toBe('again')
  expect(screen({ closed: 'taken-over' })).toBe('elsewhere')
  expect(screen({ closed: 'taken-over', recording: true })).toBe('recording')
  expect(screen({ closed: 'deleted' })).toBe('deleted')
  // The host put them out. What they recorded still counts.
  const out = (over: object) => screen({ closed: 'refused', link: 'dead', ...over })
  expect(out({})).toBe('bad-link')
  expect(out({ pending: 2 })).toBe('uploading')
  expect(out({ unsaved: 1 })).toBe('save')
  expect(out({ saved: 1 })).toBe('done')
  expect(out({ link: undefined })).toBe('connecting')
  // They have a new link, and need not wait for the old uploads.
  expect(out({ link: 'works', pending: 2 })).toBe('consent')
  expect(out({ link: 'works', unsaved: 1 })).toBe('consent')
  expect(out({ link: 'works', ended: true })).toBe('over')
  expect(out({ link: 'works', ended: true, pending: 2 })).toBe('uploading')
})

test('signing in again waits for whatever must not be hidden', () => {
  const state = (over: object) => ({ take: null, ended: false, ...over }) as SessionState
  const calm = { isSignedOut: true, takeId: null, pending: 0, state: state({}) }
  expect(mustSignIn(calm)).toBe(true)
  expect(mustSignIn({ ...calm, state: undefined })).toBe(true)
  expect(mustSignIn({ ...calm, isSignedOut: false })).toBe(false)
  expect(mustSignIn({ ...calm, takeId: 't' })).toBe(false)
  // The host's own computer isn't recording, but the others are, and Stop must stay in reach.
  expect(mustSignIn({ ...calm, state: state({ take: { id: 't', startedAtMs: 0 } }) })).toBe(false)
  expect(mustSignIn({ ...calm, state: state({ ended: true }), pending: 3 })).toBe(false)
  expect(mustSignIn({ ...calm, state: state({ ended: true }) })).toBe(true)
})

test('lengths and sizes', () => {
  expect([0, 1000, 6400, 59_900, 60_000, 89_000, 2_530_000, 3_580_000, 3_600_000, 7_260_000, 7_320_000].map(lengthText)).toEqual([
    '0 seconds', '1 second', '6 seconds', '1 minute', '1 minute', '1 minute', '42 minutes', '1 hour', '1 hour', '2 hours 1 minute', '2 hours 2 minutes',
  ])
  expect([0, 400_000, 12_400_000, 999_600_000, 1_900_000_000, 23_000_000_000].map(sizeText)).toEqual(['1 MB', '1 MB', '12 MB', '1.0 GB', '1.9 GB', '23.0 GB'])
  expect(pictureText({ width: 1920, height: 1080, frameRate: 29.97 })).toBe('1080p, 30 fps')
  expect(pictureText({ width: 640, height: 480, frameRate: 0 })).toBe('480p')
  // A phone held upright, used as a camera.
  expect(pictureText({ width: 1080, height: 1920, frameRate: 30 })).toBe('1080p, 30 fps')
  expect(pictureText(null)).toBe('')
})

test('the length of a take says what is missing', () => {
  const take = { id: 't', startedAtMs: 0, durationMs: 1_074_000, status: 'complete' as const, missingSeconds: 0 }
  expect(takeLength(take)).toBe('17:54')
  expect(takeLength({ ...take, status: 'partial', missingSeconds: 8 })).toBe('17:54, missing 8 seconds')
  expect(takeLength({ ...take, status: 'partial', missingSeconds: 1 })).toBe('17:54, missing 1 second')
  expect(takeLength({ ...take, status: 'partial' })).toBe('17:54, incomplete')
})

test('the list says when a session was recorded, or that it was only created', () => {
  const day = (n: number) => new Date(2026, 11, n, 12).getTime()
  const summary = { createdAtMs: day(30), takes: [] as { startedAtMs: number }[] } as Summary
  expect(sessionDate(summary)).toBe('Created December 30')
  expect(sessionDate({ ...summary, takes: [{ startedAtMs: day(31) }, { startedAtMs: day(32) }] as Summary['takes'] })).toBe('December 31')
})

test('the host first sees the links, unless there is something more urgent or nobody to send one to', () => {
  const state = { take: null, ended: false, people: [{ ...sam, role: 'host' }, sam] } as unknown as SessionState
  expect(opensOnLinks(state)).toBe(true)
  expect(opensOnLinks({ ...state, people: state.people.slice(0, 1) })).toBe(false)
  // Stop must stay in reach.
  expect(opensOnLinks({ ...state, take: { id: 't', startedAtMs: 0 } })).toBe(false)
  expect(opensOnLinks({ ...state, ended: true })).toBe(false)
})
