import { expect, test, vi } from 'vitest'
import { type ClipSource, cut, loadClip, NotHereYet, playClip } from '../../web/lib/clip.ts'
import type { LiveCall } from '../../web/lib/live.ts'

test('takes the packets from one time to another, and leaves out those without a time', () => {
  const data = new Uint8Array(1)
  const blocks = [undefined, 0, 20, 40, 60].map((ms) => ({ ms, data }))
  expect(cut(blocks, 1000, 1020, 1060).map((b) => b.ms)).toEqual([20, 40])
})

test('asks for patience while a part is missing, but only of the person it is about', async () => {
  const source: ClipSource = {
    tracks: async () => [
      { trackId: 'a', participantId: 'George', startedAtMs: 0, seqs: [0], isComplete: true },
      { trackId: 'b', participantId: 'Sam', startedAtMs: 0, seqs: [0], isComplete: false },
    ],
    piece: async () => {
      throw new Error('Asked for a piece')
    },
  }
  await expect(loadClip(source, 0, 1000, 'Sam')).rejects.toThrow(NotHereYet)
  await expect(loadClip(source, 0, 1000)).rejects.toThrow(NotHereYet)
  await expect(loadClip(source, 0, 1000, 'Ana')).rejects.toThrow(NotHereYet)
})

test('a clip is silent at once when it is stopped, before the microphone is back in the call', async () => {
  const done: string[] = []
  const back = Promise.withResolvers<void>()
  class Node {
    connect = () => {}
    disconnect = () => void done.push('silent')
    start = () => {}
  }
  vi.stubGlobal('AudioBufferSourceNode', Node)
  vi.stubGlobal('MediaStream', class {})
  vi.stubGlobal('AudioContext', class {
    createMediaStreamDestination = () => ({ stream: { getAudioTracks: () => [{}] } })
    createMediaStreamSource = () => new Node()
    close = async () => void done.push('closed')
  })
  const call = { useSound: (sound: object | null) => (sound ? Promise.resolve() : back.promise) } as unknown as LiveCall
  const stop = playClip({} as AudioBuffer, () => done.push('told'), { call, microphone: {} as MediaStreamTrack })
  await Promise.resolve()
  stop()
  expect(done).toEqual(['silent', 'told'])
  back.resolve()
  await expect.poll(() => done).toEqual(['silent', 'told', 'closed'])
  vi.unstubAllGlobals()
})
