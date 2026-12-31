import { expect, test } from 'vitest'
import { bestColumns } from '../../web/lib/layout.ts'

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
