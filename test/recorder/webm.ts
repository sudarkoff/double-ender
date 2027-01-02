/** Makes WebM recordings like those of the browsers, with unknown sizes for what is still being written. */
const open = (id: number[]) => [...id, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]
export const HEADER = [0x1a, 0x45, 0xdf, 0xa3, 0x82, 0x42, 0x86, ...open([0x18, 0x53, 0x80, 0x67]), 0x16, 0x54, 0xae, 0x6b, 0x83, 1, 2, 3]
export const cluster = (ms: number) => [...open([0x1f, 0x43, 0xb6, 0x75]), 0xe7, 0x83, ms >> 16, (ms >> 8) & 255, ms & 255]
/** The size takes two bytes, as it does for real packets. */
export const block = (offsetMs: number, data: number[]) => [0xa3, 0x40 | ((data.length + 4) >> 8), (data.length + 4) & 255, 0x81, offsetMs >> 8, offsetMs & 255, 0x80, ...data]
/** An Opus packet of 20 ms, told apart by `n`. */
export const packet = (n: number, size = 200) => [0xfc, n, ...Array.from({ length: size - 2 }, (_, i) => (i * 7 + n) % 256)]
