/** One part of an MP4 file. */
export interface Box {
  type: string
  data: DataView
}

export function boxes(view: DataView): Box[] {
  const found: Box[] = []
  for (let at = 0; at + 8 <= view.byteLength; ) {
    const size = view.getUint32(at)
    if (size < 8 || at + size > view.byteLength) break
    found.push({ type: typeAt(view, at + 4), data: new DataView(view.buffer, view.byteOffset + at + 8, size - 8) })
    at += size
  }
  return found
}
export const typeAt = (view: DataView, at: number) => String.fromCharCode(...[0, 1, 2, 3].map((i) => view.getUint8(at + i)))
export const inside = (view: DataView, type: string) => boxes(view).find((b) => b.type === type)?.data

/** Version 1 of these boxes has two longer dates first. */
export const afterDates = (view: DataView) => view.getUint32(view.getUint8(0) === 1 ? 20 : 12)
