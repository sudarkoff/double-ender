import { expect, test } from 'vitest'
import {
  buildManifest, manifestKey, missingSeqs, type Participant, type StoredTrack, type Take, takeStatus,
} from '../../src/worker/manifest.ts'

const chunks = (...seqs: number[]) => seqs.map((seq) => ({ seq, bytes: 1, sha256: 'x', startMs: seq, endMs: seq + 1 }))
const person = (id: string, over: Partial<Participant> = {}): Participant => ({
  id, role: 'guest', name: id, consentAtMs: null, consentTextVersion: null, headphones: true, ...over,
})
const track = (participantId: string, kind: 'cam' | 'mic', over: Partial<StoredTrack> = {}): StoredTrack => ({
  id: `${participantId}-${kind}`, participantId, kind, mimeType: 'video/mp4', startedAtMs: 0,
  reportedSeq: 1, lastSeq: 1, ended: 'stopped', clock: null, settings: {}, chunks: chunks(0, 1), ...over,
})
const take = (over: Partial<Take> = {}): Take => ({
  sessionId: 's', takeId: 't', recordPressedAtMs: 0, stoppedAtMs: 1, finished: false,
  participants: [person('a'), person('b')],
  tracks: [track('a', 'cam'), track('a', 'mic'), track('b', 'cam'), track('b', 'mic')],
  ...over,
})
/** The full take with b's mic replaced. */
const withLast = (...last: StoredTrack[]) => take({ tracks: [...take().tracks.slice(0, 3), ...last] })

test('missingSeqs covers gaps, the final report and numbers heard live', () => {
  expect(missingSeqs(track('a', 'cam', { chunks: chunks(0, 1, 3), lastSeq: 3, reportedSeq: 5 }))).toEqual([2, 4, 5])
  expect(missingSeqs(track('a', 'cam'))).toEqual([])
})

test('a take is complete once it is stopped and everything is in', () => {
  expect(takeStatus(take())).toBe('complete')
})

test('it waits for Stop, and for every track to end', () => {
  expect(takeStatus(take({ stoppedAtMs: null }))).toBe('waiting')
  expect(takeStatus(withLast(track('b', 'mic', { ended: null })))).toBe('waiting')
})

test('chunks lost for good make it partial, once every other track has ended', () => {
  const lostTail = track('a', 'cam', { ended: 'interrupted', reportedSeq: 2 })
  const rest = take().tracks.slice(1)
  expect(takeStatus(take({ tracks: [lostTail, ...rest] }))).toBe('partial')
  expect(takeStatus(take({ tracks: [lostTail, ...rest.slice(1), track('a', 'mic', { ended: null })] }))).toBe('waiting')
})

test('someone with no camera track holds it up until Finish', () => {
  const tracks = take().tracks.filter((t) => t.id !== 'b-cam')
  expect(takeStatus(take({ tracks }))).toBe('waiting')
  expect(takeStatus(take({ tracks, finished: true }))).toBe('partial')
})

test('Finish on a full take is complete, and on an unfinished track partial', () => {
  expect(takeStatus(take({ finished: true }))).toBe('complete')
  expect(takeStatus({ ...withLast(track('b', 'mic', { ended: null })), finished: true })).toBe('partial')
})

test('a take is partial when someone\'s last camera or mic track was cut off', () => {
  const cut = track('b', 'mic', { id: 'cut', ended: 'interrupted', startedAtMs: 5 })
  const resumed = track('b', 'mic', { startedAtMs: 9 })
  expect(takeStatus(withLast(cut))).toBe('partial')
  expect(takeStatus(withLast(resumed, cut))).toBe('complete')
  expect(takeStatus(withLast(resumed, { ...cut, startedAtMs: 10 }))).toBe('partial')
})

test('a track that died before its first chunk is ignored', () => {
  const empty = { ended: 'interrupted', reportedSeq: -1, lastSeq: -1, chunks: [] } as const
  const full = withLast(track('b', 'mic'), track('b', 'mic', { ...empty, chunks: [], id: 'empty' }))
  expect(takeStatus(full)).toBe('complete')
  expect(JSON.stringify(buildManifest(full, 'complete', 1))).not.toContain('empty')
  expect(takeStatus(withLast(track('b', 'mic', { ...empty, chunks: [] })))).toBe('waiting')
})

test('the manifest matches the spec', () => {
  const chunk = { seq: 0, bytes: 3012448, sha256: '…', startMs: 1800000000180, endMs: 1800000004185 }
  const settings = { width: 1920, height: 1080, frameRate: 30, sampleRate: 48000, channelCount: 1, echoCancellation: false }
  const sam = person('p_guest', { name: 'Sam', consentAtMs: 1799999400000, consentTextVersion: 1 })
  const spec = take({
    sessionId: 's_8f2c', takeId: 't_01', recordPressedAtMs: 1800000000000, participants: [sam],
    tracks: [
      track('p_guest', 'cam', {
        id: 'tr_7a', mimeType: 'video/mp4;codecs=avc1,mp4a.40.2', startedAtMs: 1800000000180, lastSeq: 0, reportedSeq: 0,
        clock: { offsetMs: -412, roundTripMs: 38 }, settings, chunks: [chunk],
      }),
    ],
  })
  expect(manifestKey(spec)).toBe('ready/2027-01-15_s_8f2c_t_01.json')
  expect(buildManifest(spec, 'complete', 1)).toEqual({
    schema: 1, revision: 1, status: 'complete', sessionId: 's_8f2c', takeId: 't_01', recordPressedAtMs: 1800000000000,
    participants: [
      { id: 'p_guest', role: 'guest', name: 'Sam', consentAtMs: 1799999400000, consentTextVersion: 1, headphones: true },
    ],
    tracks: [
      {
        id: 'tr_7a', participantId: 'p_guest', kind: 'cam', mimeType: 'video/mp4;codecs=avc1,mp4a.40.2',
        prefix: 'rec/s_8f2c/t_01/p_guest/tr_7a/', startedAtMs: 1800000000180, interrupted: false,
        clock: { offsetMs: -412, roundTripMs: 38 }, settings, missingSeqs: [], chunks: [chunk],
      },
    ],
  })
})
