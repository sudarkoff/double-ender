/** The longer side of a picture when it is measured. Most of what focus changes is still there. */
export const LONG_SIDE = 960
const STEP = 4
const [COLUMNS, ROWS] = [12, 7]
const SHARPEST = 8

/** How much detail a part of the picture has. */
export interface Detail {
  fine: number
  /** Fine detail compared with coarse detail. Blur takes the fine one first. */
  share: number
}

/** What one picture is like. Light goes from 0 to 255. */
export interface Look {
  light: number
  /** How much light and dark there is in it. */
  spread: number
  /** How much is different from the picture before, if there was one. */
  change: number | undefined
  /** Of the parts with the most detail, wherever they are. */
  sharpest: Detail
  /** Of the middle, where people usually sit. */
  middle: Detail
}

export interface Gray {
  width: number
  height: number
  data: Float32Array
}

export function toGray(rgba: Uint8ClampedArray, width: number, height: number): Gray {
  const data = new Float32Array(width * height)
  for (let i = 0; i < data.length; i++) data[i] = 0.3 * rgba[4 * i]! + 0.59 * rgba[4 * i + 1]! + 0.11 * rgba[4 * i + 2]!
  return { width, height, data }
}

export function shrink(gray: Gray): Gray {
  const [width, height] = [Math.floor(gray.width / STEP), Math.floor(gray.height / STEP)]
  const data = new Float32Array(width * height)
  for (let y = 0; y < height * STEP; y++) {
    for (let x = 0; x < width * STEP; x++) data[Math.floor(y / STEP) * width + Math.floor(x / STEP)]! += gray.data[y * gray.width + x]! / STEP ** 2
  }
  return { width, height, data }
}

/** How much each part differs from what is right next to it, in parts of equal size and in the middle. */
function detail({ width, height, data }: Gray): { parts: number[]; middle: number } {
  const [sums, counts] = [new Float64Array(COLUMNS * ROWS), new Float64Array(COLUMNS * ROWS)]
  let [middle, inMiddle] = [0, 0]
  for (let y = 1; y < height - 1; y++) {
    const isHigh = y >= height * 0.15 && y < height * 0.85
    const row = Math.floor((y * ROWS) / height) * COLUMNS
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x
      const d = 4 * data[i]! - data[i - 1]! - data[i + 1]! - data[i - width]! - data[i + width]!
      const part = row + Math.floor((x * COLUMNS) / width)
      sums[part]! += d * d
      counts[part]!++
      if (isHigh && x >= width * 0.3 && x < width * 0.7) {
        middle += d * d
        inMiddle++
      }
    }
  }
  return { parts: [...sums].map((s, i) => s / Math.max(1, counts[i]!)), middle: middle / Math.max(1, inMiddle) }
}

const average = (values: number[]) => values.reduce((a, b) => a + b, 0) / Math.max(1, values.length)
const share = (fine: number, coarse: number): Detail => ({ fine, share: fine / Math.max(coarse, 0.01) })

/** `small` is this picture shrunk, and `before` the one before it. */
export function look(gray: Gray, small: Gray, before?: Gray): Look {
  const light = average([...small.data])
  const isSameSize = before?.width === small.width && before.height === small.height
  const [fine, coarse] = [detail(gray), detail(small)]
  const best = fine.parts.map((_, i) => i).sort((a, b) => fine.parts[b]! - fine.parts[a]!).slice(0, SHARPEST)
  return {
    light,
    spread: Math.sqrt(average([...small.data].map((v) => (v - light) ** 2))),
    change: isSameSize ? average([...small.data].map((v, i) => Math.abs(v - before.data[i]!))) : undefined,
    sharpest: share(average(best.map((i) => fine.parts[i]!)), average(best.map((i) => coarse.parts[i]!))),
    middle: share(fine.middle, coarse.middle),
  }
}
