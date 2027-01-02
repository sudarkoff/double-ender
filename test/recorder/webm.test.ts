import { describe, expect, test } from 'vitest'
import { buildWebm, packetMs, readBlocks, readHeader } from '../../src/recorder/webm.ts'
import { block, cluster, HEADER, packet } from './webm.ts'

const bytes = (...parts: number[][]) => Uint8Array.from(parts.flat())
const names = (piece: Uint8Array) => readBlocks(piece).map((b) => [b.data[1], b.ms])

describe('readBlocks', () => {
  test('reads the first piece of a recording', () => {
    expect(names(bytes(HEADER, cluster(0), block(0, packet(1)), block(20, packet(2))))).toEqual([[1, 0], [2, 20]])
  })

  test('finds its place in a piece that Chrome cut after the first byte of a block', () => {
    const piece = bytes(block(3980, packet(1)).slice(1), cluster(4000), ...[0, 20, 40].map((t, i) => block(t, packet(2 + i))), [0xa3])
    expect(names(piece)).toEqual([[2, 4000], [3, 4020], [4, 4040]])
  })

  test('reads a piece without a cluster, as Safari makes them, but can’t tell its times', () => {
    expect(names(bytes(...[0, 20, 40, 60, 80].map((t, i) => block(t, packet(i)))))).toEqual([0, 1, 2, 3, 4].map((n) => [n, undefined]))
  })

  test('reads a short last piece', () => {
    expect(names(bytes(cluster(8000), block(0, packet(7))))).toEqual([[7, 8000]])
  })

  test.each([['nothing', bytes()], ['zeros', new Uint8Array(5000)], ['noise', Uint8Array.from({ length: 5000 }, (_, i) => (i * i * 31 + i * 7) % 251)]])('finds nothing in %s', (_, piece) => {
    expect(readBlocks(piece)).toEqual([])
  })

  test('stops where the piece is damaged', () => {
    const blocks = [0, 20, 40, 60, 80, 100].map((t, i) => block(t, packet(i)))
    const piece = bytes(HEADER, cluster(0), ...blocks)
    piece.fill(0, HEADER.length + cluster(0).length + 3 * blocks[0]!.length)
    expect(names(piece).slice(0, 3)).toEqual([[0, 0], [1, 20], [2, 40]])
    expect(names(piece)).toHaveLength(3)
  })
})

describe('buildWebm', () => {
  test('makes a file that starts at zero and keeps the distances', () => {
    const first = bytes(HEADER, cluster(0), block(0, packet(1)))
    const header = readHeader(first)!
    expect([...header]).toEqual(HEADER)
    const blocks = Array.from({ length: 250 }, (_, i) => ({ ms: 50_000 + i * 20, data: Uint8Array.from(packet(i % 256)) }))
    const file = buildWebm(header, blocks)
    expect(file.subarray(0, HEADER.length)).toEqual(Uint8Array.from(HEADER))
    expect(readBlocks(file).map((b) => b.ms)).toEqual(blocks.map((b) => b.ms - 50_000))
    expect(readBlocks(file).map((b) => b.data)).toEqual(blocks.map((b) => b.data))
  })

  test('there is no header in a later piece', () => {
    expect(readHeader(bytes([0x45, 0xa3, 0x81]))).toBeUndefined()
  })
})

test.each([[0xfc, 0, 20], [0xe4, 0, 2.5], [0xfb, 0x03, 60], [0xfd, 0, 40], [0x78, 0, 20], [0x18, 0, 60]])('packet %i, %i lasts %i ms', (toc, count, ms) => {
  expect(packetMs(Uint8Array.from([toc, count]))).toBe(ms)
})
