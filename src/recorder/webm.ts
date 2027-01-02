/** One packet of sound. */
export interface Block {
  /** Since the start of the file. Undefined before the first cluster of these bytes, because only that says it. */
  ms: number | undefined
  data: Uint8Array
}

const [HEADER, SEGMENT, CLUSTER, TIME, BLOCK, GROUP, GROUP_BLOCK] = [0x1a45dfa3, 0x18538067, 0x1f43b675, 0xe7, 0xa3, 0xa0, 0xa1]
/** These are entered, and everything else is read or skipped as a whole. */
const ENTERED = [SEGMENT, CLUSTER, GROUP]
const IN_CLUSTERS = [CLUSTER, TIME, BLOCK, GROUP]
/** So many elements in a row make it certain that this is where one starts. */
const SURE = 4

interface Element {
  id: number
  start: number
  /** Where its content starts and ends. */
  from: number
  to: number
}

/** The element at this position, or nothing if it isn't there in full. */
function elementAt(bytes: Uint8Array, start: number): Element | undefined {
  const width = Math.clz32(bytes[start] ?? 0) - 23
  const sizeAt = start + width
  const sizeWidth = Math.clz32(bytes[sizeAt] ?? 0) - 23
  const from = sizeAt + sizeWidth
  if (width > 4 || sizeWidth > 8 || from > bytes.length) return undefined
  let id = 0
  for (let i = start; i < sizeAt; i++) id = id * 256 + bytes[i]!
  let size = bytes[sizeAt]! & (0xff >> sizeWidth)
  for (let i = sizeAt + 1; i < from; i++) size = size * 256 + bytes[i]!
  // Recorders don't know how long the whole will be, so they leave its size open.
  const to = ENTERED.includes(id) ? from : from + size
  return to > bytes.length ? undefined : { id, start, from, to }
}

/** Chrome cuts its pieces anywhere, even inside a block. This is where the first whole element starts. */
function firstElement(bytes: Uint8Array): number {
  for (let start = 0; start < bytes.length; start++) {
    let at = start
    for (let n = 0; ; n++) {
      if (n === SURE) return start
      const element = elementAt(bytes, at)
      // A short last piece can end sooner. A byte or two may be left of an element that goes on in the next piece.
      if (!element) {
        if (n > 0 && bytes.length - at < 12) return start
        break
      }
      if (!IN_CLUSTERS.includes(element.id)) break
      at = element.to
    }
  }
  return bytes.length
}

/** The sound packets in a piece of a WebM file with one track, wherever it was cut. */
export function readBlocks(bytes: Uint8Array): Block[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const blocks: Block[] = []
  let clusterMs: number | undefined
  let at = bytes.length >= 4 && view.getUint32(0) === HEADER ? 0 : firstElement(bytes)
  for (let element; (element = elementAt(bytes, at)); at = element.to) {
    const { id, from, to } = element
    if (id === TIME) clusterMs = bytes.subarray(from, to).reduce((n, b) => n * 256 + b, 0)
    // The track's number takes one byte, the time two and the flags one.
    if ((id === BLOCK || id === GROUP_BLOCK) && to - from > 4)
      blocks.push({ ms: clusterMs === undefined ? undefined : clusterMs + view.getInt16(from + 1), data: bytes.subarray(from + 4, to) })
  }
  return blocks
}

/** What comes before the first sound in a file: its kind and its track. */
export function readHeader(first: Uint8Array): Uint8Array | undefined {
  let at = 0
  for (let element; (element = elementAt(first, at)); at = element.to) if (element.id === CLUSTER) return first.slice(0, element.start)
  return undefined
}

const PACKETS_PER_CLUSTER = 100

function concat(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const all = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0))
  let at = 0
  for (const part of parts) {
    all.set(part, at)
    at += part.length
  }
  return all
}

const sized = (id: number[], ...content: Uint8Array[]) => {
  const body = concat(content)
  const size = new Uint8Array(8)
  new DataView(size.buffer).setUint32(4, body.length)
  size[0] = 1
  return concat([Uint8Array.from(id), size, body])
}

/** A file of its own with these packets. It starts at zero, and its times come from the packets. */
export function buildWebm(header: Uint8Array, blocks: { ms: number; data: Uint8Array }[]): Uint8Array<ArrayBuffer> {
  const clusters: Uint8Array[] = []
  const zero = blocks[0]?.ms ?? 0
  for (let i = 0; i < blocks.length; i += PACKETS_PER_CLUSTER) {
    const group = blocks.slice(i, i + PACKETS_PER_CLUSTER)
    const start = group[0]!.ms - zero
    const time = new Uint8Array(4)
    new DataView(time.buffer).setUint32(0, start)
    clusters.push(sized([0x1f, 0x43, 0xb6, 0x75], sized([TIME], time), ...group.map(({ ms, data }) => {
      const head = new Uint8Array(4)
      head[0] = 0x81
      new DataView(head.buffer).setInt16(1, ms - zero - start)
      head[3] = 0x80
      return sized([BLOCK], head, data)
    })))
  }
  return concat([header, ...clusters])
}

/** How long the sound in an Opus packet is, from its first two bytes (RFC 6716, section 3.1). */
export function packetMs(data: Uint8Array): number {
  const [toc = 0, count = 0] = data
  const config = toc >> 3
  const frame = config < 12 ? [10, 20, 40, 60][config % 4]! : config < 16 ? [10, 20][config % 2]! : [2.5, 5, 10, 20][config % 4]!
  return frame * [1, 2, 2, count & 63][toc & 3]!
}
