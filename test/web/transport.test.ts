import { expect, test } from 'vitest'
import { httpTransport } from '../../web/lib/transport.ts'
import { chunk, track } from '../recorder/fixtures.ts'

function setup(answer: () => Promise<Response>) {
  const requests: { url: string; init: RequestInit }[] = []
  const transport = httpTransport({
    base: 'https://x.test',
    secret: (t) => `secret of ${t.participantId}`,
    fetch: (url, init) => {
      requests.push({ url: String(url), init: init! })
      return answer()
    },
  })
  return { transport, requests }
}
const status = (code: number) => async () => new Response('', { status: code })

test.each([
  [200, 'sent'], [400, 'refused'], [404, 'refused'], [413, 'refused'], [423, 'refused'], [408, 'retry'], [401, 'auth'], [403, 'auth'], [409, 'conflict'], [410, 'gone'], [429, 'retry'], [500, 'retry'],
])('HTTP %i means %s', async (code, result) => {
  const { transport } = setup(status(code))
  expect(await transport.register(track())).toBe(result)
  expect(await transport.complete(track())).toBe(result)
  expect(await transport.putChunk(track(), chunk(), new ArrayBuffer(1), new AbortController().signal)).toBe(result)
})

test('a network error means retry', async () => {
  const { transport } = setup(() => Promise.reject(new TypeError('Failed to fetch')))
  expect(await transport.register(track())).toBe('retry')
})

test('a chunk is sent to its address with its details', async () => {
  const { transport, requests } = setup(status(200))
  const { signal } = new AbortController()
  await transport.putChunk(track(), chunk({ seq: 3, startMs: 1, endMs: 2, sha256: 'ab' }), new ArrayBuffer(1), signal)
  expect(requests[0]?.url).toBe('https://x.test/api/s/s1/tracks/tr1/chunks/3')
  expect(requests[0]?.init).toMatchObject({
    method: 'PUT',
    signal,
    headers: {
      Authorization: 'Bearer secret of p1', 'X-Sha256': 'ab', 'X-Start-Ms': '1', 'X-End-Ms': '2',
    },
  })
})

test('without a secret for the session nothing is sent', async () => {
  const requests: string[] = []
  const transport = httpTransport({
    base: '',
    secret: () => undefined,
    fetch: async (url) => (requests.push(String(url)), new Response('')),
  })
  expect(await transport.register(track())).toBe('auth')
  expect(requests).toEqual([])
})
