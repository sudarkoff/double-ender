#!/usr/bin/env node
// Downloads one take, checks every chunk against its hash and joins each track into one file.
import { createHash } from 'node:crypto'
import { mkdir, open, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseArgs } from 'node:util'

const { values } = parseArgs({
  options: { url: { type: 'string' }, session: { type: 'string' }, take: { type: 'string' }, out: { type: 'string' } },
})
const { url, session, take, out } = values
const token = process.env.DOUBLE_ENDER_TOKEN
if (!url || !session || !take || !out || !token) {
  console.error('Usage: DOUBLE_ENDER_TOKEN=... node tools/fetch-take.mjs --url URL --session S --take T --out DIR')
  process.exit(2)
}

async function get(path) {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(new URL(path, url), { headers: { Authorization: `Bearer ${token}` } })
      if (response.ok) return Buffer.from(await response.arrayBuffer())
      throw Object.assign(new Error(`${response.status} for ${path}`), { fatal: response.status < 500 && response.status !== 429 })
    } catch (error) {
      if (error.fatal || attempt === 5) throw error
      await new Promise((resolve) => setTimeout(resolve, 1000 * attempt))
    }
  }
}

const { tracks } = JSON.parse(await get(`/api/s/${session}/takes/${take}`))
if (tracks.length === 0) {
  console.error('This take has no tracks')
  process.exit(1)
}
// These end up in file names, so a bad server must not choose where we write.
const isId = (value) => /^[A-Za-z0-9_-]{1,64}$/.test(value)
if (!tracks.every((t) => isId(t.participantId) && isId(t.trackId) && ['cam', 'mic'].includes(t.kind))) {
  console.error('Invalid track record')
  process.exit(1)
}
await mkdir(out, { recursive: true })
await writeFile(join(out, 'take.json'), JSON.stringify({ session, take, tracks }, null, 2))

let bad = 0
for (const track of tracks) {
  const name = `${track.participantId}_${track.kind}_${track.trackId}.${track.mimeType.includes('mp4') ? 'mp4' : 'webm'}`
  const have = new Set(track.chunks.map((c) => c.seq))
  const lastSeq = Math.max(track.lastSeq, ...have)
  const missing = Array.from({ length: lastSeq + 1 }, (_, seq) => seq).filter((seq) => !have.has(seq))
  const file = await open(join(out, name), 'w')
  try {
    for (const chunk of [...track.chunks].sort((a, b) => a.seq - b.seq)) {
      const bytes = await get(`/api/object?key=${encodeURIComponent(chunk.key)}`)
      if (createHash('sha256').update(bytes).digest('hex') !== chunk.sha256) {
        console.error(`${name}: chunk ${chunk.seq} does not match its hash`)
        bad++
      }
      await file.write(bytes)
    }
  } finally {
    await file.close()
  }
  console.log(`${name}: ${track.chunks.length} chunks, ${track.ended ?? 'unfinished'}, missing: ${missing.join(', ') || 'none'}`)
}
process.exit(bad ? 1 : 0)
