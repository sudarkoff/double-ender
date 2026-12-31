import { beforeEach, expect, test } from 'vitest'
import { CallHealth } from '../../web/lib/health.ts'

let holds: boolean[]
let health: CallHealth
beforeEach(() => {
  holds = []
  health = new CallHealth((hold) => holds.push(hold))
})
const good = { kind: 'video', score: 10, lossPercent: 0 }
const at = (score: Partial<typeof good>, ...seconds: number[]) => {
  for (const s of seconds) health.add({ ...good, ...score }, s * 1000)
}

test.each([{ score: 4.9 }, { lossPercent: 5.1 }])('holds after 5 bad seconds: %o', (bad) => {
  at(bad, 0, 2, 4.9)
  expect(holds).toEqual([])
  at(bad, 5, 6, 7)
  expect(holds).toEqual([true])
})

test('a shorter dip changes nothing, and neither do scores at the limit', () => {
  at({ score: 1 }, 0, 4)
  at({}, 4.5)
  at({ score: 1 }, 5, 9)
  at({ score: 5, lossPercent: 5 }, 10, 20)
  expect(holds).toEqual([])
})

test('lets go after 10 good seconds in a row', () => {
  at({ score: 1 }, 0, 5)
  at({}, 6, 15)
  at({ score: 1 }, 15.5)
  at({}, 16, 25)
  expect(holds).toEqual([true])
  at({}, 26)
  expect(holds).toEqual([true, false])
})

test('lets go when no score has come for 15 seconds', () => {
  at({ score: 1 }, 0, 5)
  health.tick(19_000)
  expect(holds).toEqual([true])
  health.tick(20_000)
  expect(holds).toEqual([true, false])
  // Bad seconds from before the silence don't count.
  at({ score: 1 }, 40)
  expect(holds).toEqual([true, false])
})

test('good sound does not hide a bad picture', () => {
  for (const s of [0, 1, 2, 3, 4, 5]) {
    at({ score: 1 }, s)
    at({ kind: 'audio' }, s + 0.5)
  }
  expect(holds).toEqual([true])
})

test('lets go when all scores stop while it was getting better', () => {
  at({ score: 1 }, 0, 5)
  at({}, 6)
  health.tick(21_000)
  expect(holds).toEqual([true, false])
})

test('a kind whose scores stop no longer counts, although others go on', () => {
  at({ score: 1 }, 0, 5)
  for (let s = 6; s < 20; s++) at({ kind: 'audio' }, s)
  expect(holds).toEqual([true])
  at({ kind: 'audio' }, 20)
  expect(holds).toEqual([true, false])
})

test('reset lets go, and says so only once', () => {
  at({ score: 1 }, 0, 5)
  health.reset()
  health.reset()
  expect(holds).toEqual([true, false])
})
