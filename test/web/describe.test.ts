import { expect, test } from 'vitest'
import type { Person, SessionState, Summary } from '../../src/shared/protocol.ts'
import { describePerson, describeSession, guestScreen, joinNames, minutesText, mustSignIn } from '../../web/lib/describe.ts'

const sam: Person = {
  id: 'p', role: 'guest', name: 'Sam', joined: true, connected: true, ready: true, headphones: true, trouble: null,
  chunks: 0, stored: 0, done: true, storedToMs: null, link: 'abcd1234',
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
  expect(line({ connected: false, ready: false, storedToMs: 5000 }, 1000)).toBe('Lost contact. Their computer goes on recording | Uploaded to 0:04')
})

test('the badge of a session', () => {
  const take = (status: Summary['takes'][0]['status'], missingSeconds = 0) => ({ id: 't', status, missingSeconds })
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
