/** The boxes of a recording in pieces, with a sound and a picture track, as Chrome and Safari write them. */
export const u32 = (n: number) => new Uint8Array([n >>> 24, n >>> 16, n >>> 8, n])
const text = (s: string) => new TextEncoder().encode(s)

export function file(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const all = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0))
  let at = 0
  for (const p of parts) {
    all.set(p, at)
    at += p.length
  }
  return all
}
export const box = (type: string, ...parts: Uint8Array[]) => {
  const content = file(...parts)
  return file(u32(content.length + 8), text(type), content)
}

const SCALE = 600
const trak = (id: number, kind: string, scale: number) => box('trak',
  box('tkhd', u32(0), u32(0), u32(0), u32(id), u32(0)),
  box('mdia', box('mdhd', u32(0), u32(0), u32(0), u32(scale), u32(0)), box('hdlr', u32(0), u32(0), text(kind))))
export const header = () => file(box('ftyp', text('isom')), box('moov', trak(1, 'soun', 48000), trak(2, 'vide', SCALE)))

/** The length is either given for each picture, or once for all of them. */
const traf = (id: number, length: number, count: number, isSame: boolean, last = length / count) => {
  const each = u32(Math.round((length - last) / Math.max(1, count - 1)))
  const samples = Array.from({ length: count }, (_, i) => file(...(isSame ? [] : [i === count - 1 ? u32(Math.round(last)) : each]), u32(9)))
  return box('traf',
    box('tfhd', u32(isSame ? 0x20008 : 0x20000), u32(id), ...(isSame ? [each] : [])),
    box('tfdt', u32(0), u32(0)),
    box('trun', u32(isSame ? 0x201 : 0x301), u32(count), u32(0), ...samples))
}
export const fragment = (seconds: number, frames: number, isSame = false, last = seconds / frames) =>
  file(box('moof', traf(1, seconds * 48000, 200, true), traf(2, seconds * SCALE, frames, isSame, last * SCALE)), box('mdat', new Uint8Array(300)))
