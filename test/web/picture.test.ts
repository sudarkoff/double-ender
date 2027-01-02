import { expect, test } from 'vitest'
import { type Gray, type Look, look, shrink } from '../../web/lib/look.ts'
import { PictureJudge } from '../../web/lib/picture-judge.ts'

const [W, H] = [480, 272]
/** Something like a face and a room: soft shapes everywhere, and fine lines where `hasDetail` says so. */
const draw = (hasDetail: (x: number, y: number) => boolean, light = 1): Gray => ({
  width: W,
  height: H,
  data: Float32Array.from({ length: W * H }, (_, i) => {
    const [x, y] = [i % W, Math.floor(i / W)]
    return light * (110 + 50 * Math.sin(x / 9) * Math.cos(y / 11) + (hasDetail(x, y) ? 40 * (((x >> 1) + (y >> 1)) % 2) : 0))
  }),
})
function blur({ width, height, data }: Gray, r = 3): Gray {
  const at = (x: number, y: number) => data[Math.min(height - 1, Math.max(0, y)) * width + Math.min(width - 1, Math.max(0, x))]!
  const around = Array.from({ length: (2 * r + 1) ** 2 }, (_, i) => [(i % (2 * r + 1)) - r, Math.floor(i / (2 * r + 1)) - r] as const)
  return { width, height, data: data.map((_, i) => around.reduce((sum, [dx, dy]) => sum + at((i % width) + dx, Math.floor(i / width) + dy), 0) / around.length) }
}
const see = (gray: Gray, before?: Gray) => look(gray, shrink(gray), before && shrink(before))
const everywhere = draw(() => true)
/** As if something moved since the last one. */
const moving = (l: Look): Look => ({ ...l, change: 5 })
const [good, soft, dim] = [see(everywhere), see(blur(everywhere)), see(draw(() => true, 0.3))].map(moving) as [Look, Look, Look]
const nothing = see({ width: W, height: H, data: new Float32Array(W * H) })

/** Looks at pieces of four seconds, and tells what was found. */
function judge(...parts: [number, Look][]) {
  const it = new PictureJudge()
  let at = 0
  for (const [count, seen] of parts) for (let i = 0; i < count; i++) it.add(at++ * 4000, at * 4000, seen)
  return it.found.map((f) => [f.kind, f.startMs / 1000, f.seconds, f.isOpen, f.isSerious])
}

test('a good picture is fine, and so is a short trouble', () => {
  expect(judge([100, good])).toEqual([])
  expect(judge([10, good], [1, nothing], [5, good], [5, soft], [5, good], [5, dim], [5, good])).toEqual([])
})

test('a black picture interrupts after two looks, also from the start', () => {
  expect(nothing).toMatchObject({ light: 0, spread: 0 })
  expect(judge([2, nothing])).toEqual([['black', 0, 8, true, true]])
  expect(judge([3, good], [3, nothing], [1, good])).toEqual([['black', 12, 12, false, true]])
})

test('a dark room isn’t black', () => {
  expect(judge([20, moving(see(draw(() => true, 0.1)))])).toEqual([])
})

test('pictures that are all the same are frozen', () => {
  const same = see(everywhere, everywhere)
  expect(same.change).toBe(0)
  expect(judge([3, good], [2, same])).toEqual([])
  expect(judge([3, good], [3, same])).toEqual([['frozen', 12, 12, true, true]])
  // The first picture has none before it.
  expect(see(everywhere).change).toBeUndefined()
})

test('a logo or a slide in place of a camera is neither frozen nor the measure for the rest', () => {
  const slide = { ...see(everywhere, everywhere), light: 250 }
  expect(judge([1, { ...slide, change: undefined }], [20, slide])).toEqual([])
  expect(judge([20, slide], [20, good])).toEqual([])
  expect(judge([20, slide], [3, good], [3, slide])).toMatchObject([['frozen', 92, 12, true, true]])
})

test('a picture out of focus waits until after Stop', () => {
  expect(judge([8, good], [6, soft])).toEqual([['blurred', 32, 24, true, false]])
})

test('it isn’t out of focus when someone moves to the side, or leaves', () => {
  const sits = moving(see(draw((x) => x > W * 0.3 && x < W * 0.7)))
  const aside = moving(see(draw((x) => x < W * 0.28)))
  expect(aside.middle.fine).toBeLessThan(sits.middle.fine / 3)
  expect(judge([8, sits], [20, aside])).toEqual([])
  // What stays has little detail, but it has it in the fine lines.
  const empty = { ...sits, sharpest: { fine: sits.sharpest.fine / 50, share: sits.sharpest.share / 3 }, middle: { fine: sits.middle.fine / 50, share: sits.middle.share * 0.9 } }
  expect(judge([8, sits], [20, empty])).toEqual([])
})

test('a picture that gets much darker than at the start', () => {
  expect(judge([8, good], [6, dim], [1, good])).toEqual([['dark', 32, 24, false, false]])
  expect(judge([20, dim])).toEqual([])
})

test('a hole in the looks doesn’t end what goes on', () => {
  const it = new PictureJudge()
  for (const at of [0, 16, 32]) it.add(at * 1000, (at + 4) * 1000, nothing)
  expect(it.found).toMatchObject([{ kind: 'black', startMs: 0, seconds: 36 }])
})

test('with very many, the longest and the newest are told', () => {
  const parts = Array.from({ length: 12 }, (_, i): [number, Look][] => [[1, good], [i === 3 ? 9 : 2, nothing]]).flat()
  const found = judge(...parts)
  expect(found).toHaveLength(5)
  expect(found.some(([, , seconds]) => seconds === 36)).toBe(true)
  expect(found.at(-1)![3]).toBe(true)
})
