import { expect, test } from 'vitest'
import { bestColumns, rowHeight } from '../../web/lib/layout.ts'

test('pictures are arranged so that they come out as large as possible', () => {
  // A MacBook window: two beside each other, three or four in two rows.
  expect([1, 2, 3, 4, 5].map((count) => bestColumns(count, 1470, 728))).toEqual([1, 2, 2, 2, 3])
  // A tall window: one under the other.
  expect(bestColumns(2, 700, 900)).toBe(1)
  // A very wide one: all in a row.
  expect(bestColumns(3, 2400, 450)).toBe(3)
  // Before the page is laid out.
  expect(bestColumns(2, 0, 0)).toBe(1)
  expect(bestColumns(0, 1000, 500)).toBe(1)
})

test('the row below the speaker is small, and never wider than the window', () => {
  expect(rowHeight(3, 1280, 728)).toBe(160)
  // A narrow window: three pictures and the gaps between them.
  const narrow = rowHeight(3, 600, 820)
  expect(narrow).toBeLessThan(120)
  expect((narrow * 16) / 9 * 3 + 8).toBeLessThanOrEqual(600)
  // Before the page is laid out.
  expect(rowHeight(2, 0, 0)).toBe(0)
})
