/** Into how many columns to put this many 16:9 pictures, so that they come out as large as possible. */
export function bestColumns(count: number, width: number, height: number): number {
  let best = { columns: 1, size: 0 }
  for (let columns = 1; columns <= count; columns++) {
    const size = Math.min(width / columns, ((height / Math.ceil(count / columns)) * 16) / 9)
    if (size > best.size) best = { columns, size }
  }
  return best.columns
}

export const GAP = 4

/** How high the row of this many small pictures below a large one is. */
export function rowHeight(count: number, width: number, height: number): number {
  return Math.max(0, Math.floor(Math.min(height * 0.22, (((width - GAP * (count - 1)) / count) * 9) / 16)))
}
