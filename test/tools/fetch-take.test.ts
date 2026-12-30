import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { startBucket } from './bucket.ts'

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
const KEY = 'ready/2026-12-30_s_1_t_1.json'

let bucket: Awaited<ReturnType<typeof startBucket>>
afterEach(() => bucket.close())

async function run(args: string[], env: Record<string, string> = bucket.env) {
  const child = spawn('tools/fetch-take', args, { env: { PATH: process.env.PATH, ...env } })
  let output = ''
  child.stdout.on('data', (text) => (output += text))
  child.stderr.on('data', (text) => (output += text))
  const code = await new Promise((resolve) => child.once('close', resolve))
  return { code, output }
}
const folder = () => mkdtempSync(join(tmpdir(), 'fetch-take-'))

interface TestTrack {
  id: string
  person?: string
  kind?: string
  startedAtMs?: number
  chunks: [number, string][]
  missingSeqs?: number[]
}
/** Puts a take in the bucket. */
function put(objects: Map<string, string>, tracks: TestTrack[], over: object = {}, key = KEY) {
  const manifest = {
    schema: 1, revision: 1, status: 'complete', sessionId: 's_1', takeId: 't_1', recordPressedAtMs: 0,
    participants: [{ id: 'p_h', role: 'host', name: 'Host' }, { id: 'p_g', role: 'guest', name: 'Sam O’Neil' }],
    tracks: tracks.map(({ id, person = 'p_g', kind = 'cam', startedAtMs = 0, chunks, missingSeqs = [] }) => {
      const prefix = `rec/s_1/t_1/${person}/${id}/`
      for (const [seq, text] of chunks) objects.set(prefix + String(seq).padStart(8, '0'), text)
      return {
        id, participantId: person, kind, prefix, startedAtMs, interrupted: false, missingSeqs,
        mimeType: kind === 'cam' ? 'video/mp4;codecs=avc1' : 'audio/webm;codecs=opus',
        chunks: chunks.map(([seq, text]) => ({ seq, bytes: Buffer.byteLength(text), sha256: sha256(text), startMs: 0, endMs: 1 })),
      }
    }),
    ...over,
  }
  objects.set(key, JSON.stringify(manifest))
  return objects
}

test('with no arguments it lists the takes, across pages', async () => {
  const objects = put(new Map(), [])
  put(objects, [], { status: 'partial', revision: 3 }, 'ready/2026-12-31_s_1_t_2.json')
  bucket = await startBucket(objects, 1)
  const { code, output } = await run([])
  expect(code).toBe(0)
  expect(output.trim().split('\n')).toEqual([
    expect.stringMatching(/^ready\/2026-12-30_s_1_t_1\.json\s+complete\s+revision 1/),
    expect.stringMatching(/^ready\/2026-12-31_s_1_t_2\.json\s+partial\s+revision 3/),
  ])
})

test('it joins chunks in order and names files after people', async () => {
  const objects = put(new Map(), [
    { id: 'late', startedAtMs: 9, chunks: [[0, 'second']] },
    { id: 'early', startedAtMs: 5, chunks: [[1, 'B'], [0, 'A'], [2, 'C']] },
    { id: 'mic', person: 'p_h', kind: 'mic', chunks: [[0, 'sound']] },
  ])
  bucket = await startBucket(objects)
  const out = join(folder(), 'new', 'take')
  expect(await run([KEY, '--out', out])).toMatchObject({ code: 0 })
  const files = Object.fromEntries(readdirSync(out).map((name) => [name, readFileSync(join(out, name), 'utf8')]))
  expect(files).toEqual({
    'manifest.json': objects.get(KEY),
    'guest-Sam-O-Neil_cam_1.mp4': 'ABC',
    'guest-Sam-O-Neil_cam_2.mp4': 'second',
    'host-Host_mic_1.webm': 'sound',
  })
})

test('two guests with the same name get separate files, whatever the case', async () => {
  const people = ['p_a', 'p_b'].map((id) => ({ id, role: 'guest', name: id === 'p_a' ? 'Sam' : 'sam' }))
  const tracks = people.map(({ id }) => ({ id: `tr_${id}`, person: id, chunks: [[0, id]] as [number, string][] }))
  bucket = await startBucket(put(new Map(), tracks, { participants: people }))
  const out = folder()
  expect(await run([KEY, '--out', out])).toMatchObject({ code: 0 })
  const videos = readdirSync(out).filter((name) => name.endsWith('.mp4'))
  expect(videos.map((name) => readFileSync(join(out, name), 'utf8')).sort()).toEqual(['p_a', 'p_b'])
})

test('a damaged chunk is fetched once more, then named', async () => {
  const objects = put(new Map(), [{ id: 'tr', chunks: [[0, 'good'], [1, 'good too']] }])
  objects.set('rec/s_1/t_1/p_g/tr/00000001', 'damaged')
  bucket = await startBucket(objects)
  const { code, output } = await run([KEY, '--out', folder()])
  expect(code).toBe(1)
  expect(output).toMatch(/chunk 1 .*hash/)
  expect(bucket.reads.filter((key) => key.endsWith('/00000001'))).toHaveLength(2)
})

test('missing chunks are reported without failing', async () => {
  bucket = await startBucket(put(new Map(), [{ id: 'tr', chunks: [[0, 'a'], [3, 'b']], missingSeqs: [1, 2] }], { status: 'partial' }))
  const { code, output } = await run([KEY, '--out', folder()])
  expect(code).toBe(0)
  expect(output).toContain('missing: 1, 2')
  expect(output).toContain('partial')
})

test('nothing in a manifest can make it write outside its folder', async () => {
  const participants = [{ id: 'p_g', role: 'guest', name: '../../x' }]
  const objects = put(new Map(), [{ id: 'a', chunks: [[0, 'a']] }], { participants })
  put(objects, [{ id: 'a', kind: '/../../escaped', chunks: [[0, 'a']] }], {}, 'ready/bad.json')
  bucket = await startBucket(objects)
  const root = folder()
  expect(await run([KEY, '--out', join(root, 'a', 'out')])).toMatchObject({ code: 0 })
  expect(await run(['ready/bad.json', '--out', join(root, 'a', 'bad')])).toMatchObject({ code: 1 })
  expect(readdirSync(root)).toEqual(['a'])
  expect(readdirSync(join(root, 'a', 'out')).sort()).toEqual(['guest-x_cam_1.mp4', 'manifest.json'])
})

test('help, missing settings and bad arguments', async () => {
  bucket = await startBucket(new Map())
  expect(await run(['--help'], {})).toMatchObject({ code: 0, output: expect.stringContaining('R2_ACCESS_KEY_ID') })
  expect(await run([], {})).toMatchObject({ code: 2, output: expect.stringContaining('R2_ENDPOINT') })
  expect(await run([KEY])).toMatchObject({ code: 2, output: expect.stringContaining('--out') })
  expect(await run(['ready/none.json', '--out', folder()])).toMatchObject({ code: 1, output: expect.stringContaining('404') })
})
