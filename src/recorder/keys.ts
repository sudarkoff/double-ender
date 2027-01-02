import { afterDates, type Box, boxes, inside, typeAt } from './boxes.ts'

/** More than this is not a piece of a recording as we know it. */
const MAX_REST = 32 * 1024 * 1024
/** What comes before the other boxes in the description of a picture track. */
const ENTRY_BYTES = 78

/** What a decoder needs to know about a track. */
export interface PictureConfig {
  codec: string
  description: Uint8Array<ArrayBuffer>
}

export interface KeyPicture {
  config: PictureConfig
  data: Uint8Array<ArrayBuffer>
}

/** Takes the first key picture out of each piece of an MP4 file with H.264, while it is being recorded. */
export class KeyPictures {
  /** The start of a box that isn't here in full yet. */
  #rest = new Uint8Array(0)
  #track: { id: number; config: PictureConfig } | undefined
  #isLost = false

  /** Takes the next bytes of the file. None may be left out. */
  add(bytes: ArrayBuffer): KeyPicture | undefined {
    if (this.#isLost) return undefined
    const data = new Uint8Array(this.#rest.length + bytes.byteLength)
    data.set(this.#rest)
    data.set(new Uint8Array(bytes), this.#rest.length)
    const view = new DataView(data.buffer)
    let key: Uint8Array<ArrayBuffer> | undefined
    let end = 0
    for (let at = 0; at + 8 <= data.length; ) {
      const size = sizeAt(view, at)
      if (size === undefined || at + size > data.length) break
      const type = typeAt(view, at + 4)
      const next = at + size
      if (type === 'moov') this.#track = findTrack(new DataView(data.buffer, at + 8, size - 8))
      if (type === 'moof') {
        // Its pictures are in the box after it.
        const more = next + 8 <= data.length ? sizeAt(view, next) : undefined
        if (more === undefined || next + more > data.length) break
        key ??= this.#firstKey(new DataView(data.buffer, at + 8, size - 8), data, at)
      }
      at = end = next
    }
    this.#rest = data.slice(end)
    // It isn't a file that can be read here, and there is no point in keeping all of it.
    if (this.#rest.length > MAX_REST) {
      this.#isLost = true
      this.#rest = new Uint8Array(0)
    }
    return key && this.#track && { config: this.#track.config, data: key }
  }

  #firstKey(moof: DataView, data: Uint8Array<ArrayBuffer>, moofAt: number): Uint8Array<ArrayBuffer> | undefined {
    for (const { type, data: traf } of boxes(moof)) {
      const head = type === 'traf' ? inside(traf, 'tfhd') : undefined
      const run = head && inside(traf, 'trun')
      if (!this.#track || !run || head.getUint32(4) !== this.#track.id) continue
      const [has, hasRun] = [head.getUint32(0), run.getUint32(0)]
      // Only positions that count from the start of the fragment are known here.
      if (has & 0x1 || !(hasRun & 0x1) || run.getUint32(4) === 0) return undefined
      const sameSize = has & 0x10 ? head.getUint32(8 + (has & 0x2 ? 4 : 0) + (has & 0x8 ? 4 : 0)) : 0
      const first = 12 + (hasRun & 0x4 ? 4 : 0) + (hasRun & 0x100 ? 4 : 0)
      const size = hasRun & 0x200 ? run.getUint32(first) : sameSize
      const from = moofAt + run.getInt32(8)
      const picture = data.slice(from, from + size)
      return isKey(picture, (this.#track.config.description[4]! & 3) + 1) ? picture : undefined
    }
    return undefined
  }
}

function sizeAt(view: DataView, at: number): number | undefined {
  const size = view.getUint32(at)
  if (size !== 1) return size >= 8 ? size : undefined
  const large = at + 16 <= view.byteLength ? Number(view.getBigUint64(at + 8)) : 0
  return large >= 16 ? large : undefined
}

function findTrack(moov: DataView): { id: number; config: PictureConfig } | undefined {
  for (const { type, data } of boxes(moov)) {
    const media = type === 'trak' ? inside(data, 'mdia') : undefined
    const [head, kind] = [inside(data, 'tkhd'), media && inside(media, 'hdlr')]
    if (!media || !head || !kind || typeAt(kind, 8) !== 'vide') continue
    const avcC = findAvcC(media)
    if (!avcC) return undefined
    const description = new Uint8Array(avcC.buffer as ArrayBuffer, avcC.byteOffset, avcC.byteLength).slice()
    const codec = `avc1.${[...description.slice(1, 4)].map((b) => b.toString(16).padStart(2, '0')).join('')}`
    return { id: afterDates(head), config: { codec, description } }
  }
  return undefined
}

function findAvcC(media: DataView): DataView | undefined {
  const table = ['minf', 'stbl', 'stsd'].reduce<DataView | undefined>((v, type) => v && inside(v, type), media)
  const entry: Box | undefined = table && boxes(new DataView(table.buffer, table.byteOffset + 8, table.byteLength - 8))[0]
  if (!entry || entry.data.byteLength < ENTRY_BYTES) return undefined
  return inside(new DataView(entry.data.buffer, entry.data.byteOffset + ENTRY_BYTES, entry.data.byteLength - ENTRY_BYTES), 'avcC')
}

function isKey(picture: Uint8Array, lengthBytes: number): boolean {
  for (let at = 0; at + lengthBytes < picture.length; ) {
    let size = 0
    for (let i = 0; i < lengthBytes; i++) size = size * 256 + picture[at + i]!
    if ((picture[at + lengthBytes]! & 31) === 5) return true
    at += lengthBytes + size
  }
  return false
}
