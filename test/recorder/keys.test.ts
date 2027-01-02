import { expect, test } from 'vitest'
import { KeyPictures } from '../../src/recorder/keys.ts'
import { box, file, u32 } from './mp4.ts'

const text = (s: string) => new TextEncoder().encode(s)
const AVCC = Uint8Array.of(1, 0x64, 0, 0x28, 0xff, 0xe1)
const trak = (id: number, kind: string, ...entry: Uint8Array[]) => box('trak',
  box('tkhd', u32(0), u32(0), u32(0), u32(id)),
  box('mdia', box('hdlr', u32(0), u32(0), text(kind)), box('minf', box('stbl', box('stsd', u32(0), u32(1), ...entry)))))
const header = (...entry: Uint8Array[]) => file(box('ftyp', text('isom')), box('moov', trak(1, 'soun'), trak(2, 'vide', ...entry)))
const avc = box('avc1', new Uint8Array(78), box('avcC', AVCC))

/** One picture, with something before it that isn't part of it. */
const picture = (type: number, ...rest: number[]) => file(u32(2), Uint8Array.of(6, 1), u32(1 + rest.length), Uint8Array.of(type, ...rest))
function fragment(data: Uint8Array, hasSize = true): Uint8Array {
  const make = (offset: number) => box('moof',
    box('traf', box('tfhd', u32(0x20000), u32(1)), box('trun', u32(0x201), u32(1), u32(0), u32(3))),
    hasSize
      ? box('traf', box('tfhd', u32(0x20000), u32(2)), box('trun', u32(0x301), u32(2), u32(offset), u32(20), u32(data.length), u32(20), u32(9)))
      : box('traf', box('tfhd', u32(0x20010), u32(2), u32(data.length)), box('trun', u32(0x1), u32(1), u32(offset))))
  // The pictures come after the sound.
  return file(make(make(0).length + 8 + 3), box('mdat', Uint8Array.of(9, 9, 9), data, new Uint8Array(9)))
}
const [key, other] = [picture(5, 1, 2, 3), picture(1, 4)]
const buffer = (...parts: Uint8Array[]) => file(...parts).buffer

test('it takes the first key picture out of each piece, with what a decoder needs', () => {
  const keys = new KeyPictures()
  expect(keys.add(buffer(header(avc), fragment(key), fragment(picture(5, 8))))).toEqual({ config: { codec: 'avc1.640028', description: AVCC }, data: key })
  expect(keys.add(buffer(fragment(other), fragment(picture(5, 7), false)))?.data).toEqual(picture(5, 7))
  expect(keys.add(buffer(fragment(other)))).toBeUndefined()
})

test('pieces may end anywhere', () => {
  const all = file(header(avc), fragment(other), fragment(key), fragment(other))
  for (let size = 1; size < all.length; size += 7) {
    const keys = new KeyPictures()
    const found = []
    for (let at = 0; at < all.length; at += size) found.push(keys.add(all.slice(at, at + size).buffer))
    expect(found.filter(Boolean).map((k) => k!.data)).toEqual([key])
  }
})

test('other kinds of files give nothing', () => {
  expect(new KeyPictures().add(buffer(header(box('vp09', new Uint8Array(78))), fragment(key)))).toBeUndefined()
  expect(new KeyPictures().add(buffer(fragment(key)))).toBeUndefined()
  // Boxes that say they have no length.
  expect(new KeyPictures().add(buffer(u32(1), text('free'), u32(0), u32(0), u32(0), text('free')))).toBeUndefined()
  const webm = new KeyPictures()
  for (let i = 0; i < 5; i++) expect(webm.add(Uint8Array.from({ length: 1000 }, (_, n) => (n * 31 + i) % 256).buffer)).toBeUndefined()
})
