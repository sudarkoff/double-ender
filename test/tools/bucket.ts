import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

const xml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;')

/** A tiny stand-in for R2's S3 address. It lists `pageSize` keys at a time and counts reads. */
export async function startBucket(objects: Map<string, Buffer | string>, pageSize = 1000) {
  const reads: string[] = []
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://x')
    if (!req.headers.authorization?.startsWith('AWS4-HMAC-SHA256 Credential=key-id/')) return res.writeHead(403).end()
    const key = decodeURIComponent(url.pathname.replace(/^\/bucket\/?/, ''))
    if (key) {
      reads.push(key)
      const body = objects.get(key)
      return body === undefined ? res.writeHead(404).end() : res.end(body)
    }
    const all = [...objects.keys()].filter((k) => k.startsWith(url.searchParams.get('prefix') ?? '')).sort()
    const start = Number((url.searchParams.get('continuation-token') ?? 'a&0').split('&')[1])
    const next = start + pageSize
    const more = next < all.length ? `<NextContinuationToken>${xml(`a&${next}`)}</NextContinuationToken>` : ''
    const items = all.slice(start, next).map((k) => `<Contents><Key>${xml(k)}</Key></Contents>`)
    res.end(`<?xml version="1.0"?><ListBucketResult>${items.join('')}${more}</ListBucketResult>`)
  })
  await new Promise<void>((resolve) => server.listen(0, resolve))
  const env = {
    R2_ENDPOINT: `http://localhost:${(server.address() as AddressInfo).port}`,
    R2_BUCKET: 'bucket',
    R2_ACCESS_KEY_ID: 'key-id',
    R2_SECRET_ACCESS_KEY: 'key',
  }
  return { env, reads, close: () => server.close() }
}
