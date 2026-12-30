import { spawn } from 'node:child_process'
import { mkdtempSync, readdirSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'

test('a track record cannot make the tool write outside its folder', async () => {
  const track = { trackId: 'tr1', participantId: 'p1', kind: '/../../escaped', mimeType: 'video/mp4', lastSeq: -1, chunks: [] }
  const server = createServer((_req, res) => res.end(JSON.stringify({ tracks: [track] }))).listen(0)
  await new Promise((resolve) => server.once('listening', resolve))
  const root = mkdtempSync(join(tmpdir(), 'fetch-take-'))
  const url = `http://localhost:${(server.address() as AddressInfo).port}`
  const args = ['tools/fetch-take.mjs', '--url', url, '--session', 's', '--take', 't', '--out', join(root, 'a', 'out')]
  const child = spawn('node', args, { env: { ...process.env, DOUBLE_ENDER_TOKEN: 'x' }, stdio: ['ignore', 'ignore', 'pipe'] })
  let stderr = ''
  child.stderr.on('data', (text) => (stderr += text))
  const code = await new Promise((resolve) => child.once('close', resolve))
  server.close()
  expect(code).toBe(1)
  expect(stderr).toContain('Invalid track record')
  expect(readdirSync(root, { recursive: true }).filter((name) => String(name).includes('escaped'))).toEqual([])
})
