/** Into how many columns to put this many 16:9 pictures, so that they come out as large as possible. */
export function bestColumns(count: number, width: number, height: number): number {
  let best = { columns: 1, size: 0 }
  for (let columns = 1; columns <= count; columns++) {
    const size = Math.min(width / columns, ((height / Math.ceil(count / columns)) * 16) / 9)
    if (size > best.size) best = { columns, size }
  }
  return best.columns
}
