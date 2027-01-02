import { expect, test } from 'vitest'
import { inARow, measure } from '../../web/lib/sound.ts'

const tone = (gain: number, seconds = 1) => Float32Array.from({ length: 48_000 * seconds }, (_, i) => Math.max(-1, Math.min(1, gain * Math.sin((i * 2 * Math.PI * 220) / 48_000))))

test('measures each tenth of a second', () => {
  const windows = measure([tone(0.1)], 48_000)
  expect(windows).toHaveLength(10)
  for (const w of windows) {
    expect(w.db).toBeCloseTo(-23, 0)
    expect(w.over).toBe(0)
  }
})

test('takes the louder channel, and finds a limit in either', () => {
  const [window] = measure([tone(0.001), tone(4)], 48_000)
  expect(window!.db).toBeGreaterThan(-3)
  expect(window!.over).toBeGreaterThan(1000)
})

test('silence is very low and not minus infinity', () => {
  expect(measure([new Float32Array(4800)], 48_000)).toEqual([{ db: -120, over: 0 }])
})

test('puts packets one after the other', () => {
  const data = Uint8Array.from([0xfc, 0])
  expect(inARow([{ ms: undefined, data }, { ms: 8000, data }, { ms: 8040, data }]).map((b) => b.ms)).toEqual([0, 20, 40])
})
