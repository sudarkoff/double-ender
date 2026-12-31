import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { Capture, type CaptureOptions } from '../../src/recorder/capture.ts'
import type { Alert, ChunkMeta, Kind } from '../../src/recorder/types.ts'
import { FakeMediaRecorder, FakeStream, settle } from './fakes.ts'
import { track } from './fixtures.ts'

beforeEach(() => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }))
afterEach(() => void vi.useRealTimers())

function setup(kind: Kind = 'cam', over: Partial<CaptureOptions> = {}) {
  const log: string[] = []
  const chunks: ChunkMeta[] = []
  const alerts: Alert[] = []
  const time = { now: 1000 }
  const stream = new FakeStream()
  let recorder!: FakeMediaRecorder
  const capture = new Capture({
    track: track({ kind, mimeType: 'type' }),
    stream: stream as unknown as MediaStream,
    clock: () => time.now,
    makeRecorder: (s, o) => (recorder = new FakeMediaRecorder(s, o)) as unknown as MediaRecorder,
    onStart: async (at, mimeType) => void log.push(`start ${at} ${mimeType}`),
    onSeq: (seq) => log.push(`seq ${seq}`),
    onChunk: async (c) => {
      log.push(`chunk ${c.seq}`)
      chunks.push(c)
    },
    onEnd: async (ended, lastSeq) => void log.push(`end ${ended} ${lastSeq}`),
    onAlert: (a) => alerts.push(a),
    ...over,
  })
  capture.start()
  return { capture, recorder, stream, log, chunks, alerts, time }
}

test('cam asks for the spec bitrates, key frames and 4-second slices', () => {
  const { recorder } = setup('cam')
  expect(recorder.options).toEqual({
    mimeType: 'type',
    videoBitsPerSecond: 6_000_000,
    audioBitsPerSecond: 192_000,
    videoKeyFrameIntervalDuration: 2000,
  })
  expect(recorder.timeslice).toBe(4000)
})

test('mic sets only the audio bitrate', () => {
  expect(setup('mic').recorder.options).toEqual({ mimeType: 'type', audioBitsPerSecond: 192_000 })
})

test('the start time is when the recorder was told to start, not when its event came, with the type actually used', async () => {
  const { recorder, log, time } = setup()
  time.now = 1500
  recorder.begin()
  time.now = 9999
  await settle()
  expect(log).toEqual(['start 1000 type;actual'])
})

test('empty chunks are skipped and times join up', async () => {
  const { recorder, chunks, time } = setup()
  recorder.begin()
  for (const [now, text] of [[5000, 'x'.repeat(10)], [5001, ''], [9000, 'x'.repeat(20)]] as const) {
    time.now = now
    recorder.data(text)
  }
  await settle()
  expect(chunks.map(({ seq, startMs, endMs, size }) => ({ seq, startMs, endMs, size }))).toEqual([
    { seq: 0, startMs: 1000, endMs: 5000, size: 10 },
    { seq: 1, startMs: 5000, endMs: 9000, size: 20 },
  ])
})

test('numbers are reported at once, and chunks are handled one at a time', async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  const seen: string[] = []
  const { recorder } = setup('cam', {
    onSeq: (seq) => seen.push(`seq ${seq}`),
    onChunk: async (c) => {
      seen.push(`begin ${c.seq}`)
      if (c.seq === 0) await gate
      seen.push(`end ${c.seq}`)
    },
  })
  recorder.begin()
  recorder.data('a')
  recorder.data('b')
  expect(seen).toEqual(['seq 0', 'seq 1'])
  await settle()
  expect(seen).toEqual(['seq 0', 'seq 1', 'begin 0'])
  release()
  await settle()
  expect(seen).toEqual(['seq 0', 'seq 1', 'begin 0', 'end 0', 'begin 1', 'end 1'])
})

test('chunks carry their SHA-256', async () => {
  const { recorder, chunks } = setup()
  recorder.begin()
  recorder.data('abc')
  await settle()
  expect(chunks[0]?.sha256).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
})

test('stop() saves the last slice before it resolves', async () => {
  const { capture, recorder, log, alerts } = setup()
  recorder.begin()
  recorder.data('a')
  recorder.tail = 'last'
  await capture.stop()
  expect(log.slice(-2)).toEqual(['chunk 1', 'end stopped 1'])
  expect(alerts).toEqual([])
})

test('a recorder that stops by itself is interrupted, and stop() afterwards is harmless', async () => {
  const { capture, recorder, log, alerts } = setup()
  recorder.begin()
  recorder.data('a')
  recorder.die()
  await settle()
  await capture.stop()
  expect(log.filter((l) => l.startsWith('end'))).toEqual(['end interrupted 0'])
  expect(alerts).toEqual([{ type: 'interrupted', trackId: 'tr1' }])
})

test('unplugging the camera interrupts cam even though the mic is still live', async () => {
  const { recorder, stream, log } = setup()
  recorder.begin()
  recorder.data('a')
  stream.getVideoTracks()[0]!.unplug()
  await settle()
  expect(log.at(-1)).toBe('end interrupted 0')
})

test('one interrupted capture leaves another recording', async () => {
  const cam = setup('cam')
  const mic = setup('mic')
  cam.recorder.begin()
  mic.recorder.begin()
  cam.recorder.die()
  mic.recorder.data('still here')
  await settle()
  expect(mic.chunks).toHaveLength(1)
  expect(mic.alerts).toEqual([])
})

test('12 seconds without a chunk alerts once, and the next chunk re-arms it', async () => {
  const { recorder, alerts, chunks, time } = setup()
  recorder.begin()
  vi.advanceTimersByTime(11_999)
  expect(alerts).toHaveLength(0)
  vi.advanceTimersByTime(30_000)
  expect(alerts).toEqual([{ type: 'stall', trackId: 'tr1' }])
  time.now = 43_000
  recorder.data('a')
  expect(alerts).toHaveLength(1)
  vi.advanceTimersByTime(12_000)
  expect(alerts).toHaveLength(2)
  recorder.data('b')
  await settle()
  expect(chunks.map((c) => c.seq)).toEqual([0, 1])
})

test('a long gap the timer missed, such as sleep, still alerts', async () => {
  const { recorder, alerts, time } = setup()
  recorder.begin()
  time.now += 12_001
  recorder.data('a')
  expect(alerts).toEqual([{ type: 'stall', trackId: 'tr1' }])
})

test('a sleep that pauses both the timer and the clock still alerts', async () => {
  const wall = { now: 0 }
  const { recorder, alerts } = setup('cam', { wallClock: () => wall.now })
  recorder.begin()
  wall.now = 60_000
  recorder.data('a')
  expect(alerts).toEqual([{ type: 'stall', trackId: 'tr1' }])
})

test('no stall alert after the end', async () => {
  const { capture, recorder, alerts } = setup()
  recorder.begin()
  await capture.stop()
  vi.advanceTimersByTime(60_000)
  expect(alerts).toEqual([])
})
