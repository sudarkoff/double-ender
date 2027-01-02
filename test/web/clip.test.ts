import { expect, test } from 'vitest'
import { type ClipSource, cut, loadClip, NotHereYet } from '../../web/lib/clip.ts'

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
