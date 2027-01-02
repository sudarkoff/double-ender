import { type Block, buildWebm, packetMs, readBlocks } from '../../src/recorder/webm.ts'

const WINDOW_MS = 100
/** As high as it goes. Compression moves a flat top by a little. */
const LIMIT = 0.985

/** A tenth of a second of sound. */
export interface Window {
  /** Of the louder channel. */
  db: number
  /** How many samples were at the limit. */
  over: number
}

export const toDb = (meanSquare: number) => 10 * Math.log10(Math.max(meanSquare, 1e-12))

export function measure(channels: Float32Array[], sampleRate: number): Window[] {
  const size = Math.round((sampleRate * WINDOW_MS) / 1000)
  return Array.from({ length: Math.floor((channels[0]?.length ?? 0) / size) }, (_, n) => {
    const sides = channels.map((samples) => {
      let [sum, over] = [0, 0]
      for (let i = n * size; i < (n + 1) * size; i++) {
        const s = samples[i]!
        sum += s * s
        if (s >= LIMIT || s <= -LIMIT) over++
      }
      return { db: toDb(sum / size), over }
    })
    return { db: Math.max(...sides.map((s) => s.db)), over: Math.max(...sides.map((s) => s.over)) }
  })
}

/** Turns packets into sound. Nothing if the browser can't read them. */
export async function decode(header: Uint8Array, blocks: { ms: number; data: Uint8Array }[]): Promise<AudioBuffer | undefined> {
  // Unlike an AudioContext, this one needs no click and no speaker.
  const context = new OfflineAudioContext(1, 1, 48_000)
  try {
    return await context.decodeAudioData(buildWebm(header, blocks).buffer)
  } catch (error) {
    console.warn(error)
    return undefined
  }
}

/** One packet after the other, for pieces that don't say when they start. */
export function inARow(blocks: Block[]): { ms: number; data: Uint8Array }[] {
  let ms = 0
  return blocks.map(({ data }) => {
    const block = { ms: Math.round(ms), data }
    ms += packetMs(data)
    return block
  })
}

/** Opens a saved piece as a player would. Nothing if that isn't possible. */
export async function openPiece(header: Uint8Array, bytes: ArrayBuffer): Promise<Window[] | undefined> {
  const blocks = readBlocks(new Uint8Array(bytes))
  const sound = blocks.length > 0 ? await decode(header, inARow(blocks)) : undefined
  return sound && measure(Array.from({ length: sound.numberOfChannels }, (_, i) => sound.getChannelData(i)), sound.sampleRate)
}
