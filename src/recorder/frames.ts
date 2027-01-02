/** Some cameras go down to 5 in a dark room. Below that, something is wrong. */
const SLOW_FPS = 5
const SLOW_SECONDS = 3
/** A picture that lasts longer than this is the last one before the computer went to sleep. */
const LONGEST_SECONDS = 2
/** The boxes read here are small. A larger one means that this isn't the kind of file we know. */
const MAX_BOX = 1024 * 1024

interface Box {
  type: string
  data: DataView
}

function boxes(view: DataView): Box[] {
  const found: Box[] = []
  for (let at = 0; at + 8 <= view.byteLength; ) {
    const size = view.getUint32(at)
    if (size < 8 || at + size > view.byteLength) break
    found.push({ type: typeAt(view, at + 4), data: new DataView(view.buffer, view.byteOffset + at + 8, size - 8) })
    at += size
  }
  return found
}
const typeAt = (view: DataView, at: number) => String.fromCharCode(...[0, 1, 2, 3].map((i) => view.getUint8(at + i)))
const inside = (view: DataView, type: string) => boxes(view).find((b) => b.type === type)?.data
/** Version 1 of these boxes has two longer dates first. */
const afterDates = (view: DataView) => view.getUint32(view.getUint8(0) === 1 ? 20 : 12)

/** How long each picture is, if a fragment says it once for all of them. */
function sameLength(tfhd: DataView): number {
  const flags = tfhd.getUint32(0)
  return flags & 0x8 ? tfhd.getUint32(8 + (flags & 0x1 ? 8 : 0) + (flags & 0x2 ? 4 : 0)) : 0
}

/** How long the pictures of one run are together, in the units of the track. None counts for more than `longest`. */
function lengthOf(trun: DataView, count: number, same: number, longest: number): number {
  const flags = trun.getUint32(0)
  if (!(flags & 0x100)) return count * Math.min(same, longest)
  const first = 8 + (flags & 0x1 ? 4 : 0) + (flags & 0x4 ? 4 : 0)
  const step = 4 * [0x100, 0x200, 0x400, 0x800].filter((flag) => flags & flag).length
  let sum = 0
  for (let i = 0; i < count; i++) sum += Math.min(trun.getUint32(first + i * step), longest)
  return sum
}

/**
 * Reads from an MP4 file, while it is being recorded, how many pictures a second really are in it.
 * What the camera says about itself stays at 30 even when hardly any arrive.
 */
export class FrameRate {
  /** The start of a box that isn't here in full yet. */
  #rest = new Uint8Array(0)
  /** Bytes of a box to pass over. */
  #skip = 0
  #track: { id: number; scale: number } | undefined
  #slowSeconds = 0
  #isLost = false
  #frames = 0
  #seconds = 0

  /** Takes the next bytes of the file. Returns whether the picture is far too slow at the moment. */
  add(bytes: ArrayBuffer): boolean {
    this.#frames = this.#seconds = 0
    if (!this.#isLost) {
      try {
        this.#read(new Uint8Array(bytes))
      } catch (error) {
        // This is only a check, so it must never get in the way of the recording.
        console.warn(error)
        this.#lose()
      }
    }
    return this.#slowSeconds >= SLOW_SECONDS
  }

  /** Of the bytes that were added last. Undefined if they don't tell. */
  get perSecond(): number | undefined {
    return this.#seconds > 1 ? this.#frames / this.#seconds : undefined
  }

  #lose(): void {
    this.#isLost = true
    this.#slowSeconds = 0
    this.#rest = new Uint8Array(0)
  }

  #read(bytes: Uint8Array): void {
    const skipped = Math.min(this.#skip, bytes.length)
    this.#skip -= skipped
    const data = new Uint8Array(this.#rest.length + bytes.length - skipped)
    data.set(this.#rest)
    data.set(bytes.subarray(skipped), this.#rest.length)
    const view = new DataView(data.buffer)
    let at = 0
    while (at + 8 <= data.length) {
      const type = typeAt(view, at + 4)
      let size = view.getUint32(at)
      if (size === 1) {
        if (at + 16 > data.length) break
        size = Number(view.getBigUint64(at + 8))
      }
      if (size < 8) return this.#lose()
      if (type === 'moov' || type === 'moof') {
        if (size > MAX_BOX) return this.#lose()
        if (at + size > data.length) break
        const content = new DataView(data.buffer, at + 8, size - 8)
        if (type === 'moov') this.#findTrack(content)
        else this.#onFragment(content)
      } else if (at + size > data.length) {
        this.#skip = at + size - data.length
      }
      at = Math.min(at + size, data.length)
    }
    this.#rest = data.slice(at)
  }

  #findTrack(moov: DataView): void {
    for (const { type, data } of boxes(moov)) {
      const media = type === 'trak' && inside(data, 'mdia')
      if (!media) continue
      const [head, kind, time] = [inside(data, 'tkhd'), inside(media, 'hdlr'), inside(media, 'mdhd')]
      if (head && kind && time && typeAt(kind, 8) === 'vide') this.#track = { id: afterDates(head), scale: afterDates(time) }
    }
  }

  #onFragment(moof: DataView): void {
    for (const { type, data } of boxes(moof)) {
      const head = type === 'traf' && inside(data, 'tfhd')
      if (!this.#track || !head || head.getUint32(4) !== this.#track.id) continue
      let [frames, length] = [0, 0]
      for (const run of boxes(data)) {
        if (run.type !== 'trun') continue
        const count = run.data.getUint32(4)
        frames += count
        length += lengthOf(run.data, count, sameLength(head), LONGEST_SECONDS * this.#track.scale)
      }
      const seconds = length / this.#track.scale
      this.#frames += frames
      this.#seconds += seconds
      this.#slowSeconds = frames < seconds * SLOW_FPS ? this.#slowSeconds + seconds : 0
    }
  }
}
