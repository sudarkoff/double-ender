import { env } from 'cloudflare:workers'
import { exportJWK, generateKeyPair, SignJWT, UnsecuredJWT } from 'jose'
import { beforeAll, beforeEach, expect, test, vi } from 'vitest'
import worker from '../../src/worker/index.ts'
import { HOST } from './client.ts'

const AUD = 'our-application'
let keys: CryptoKeyPair
let strangers: CryptoKeyPair
let certs: () => Response
let good: () => Response
let team: string
beforeAll(async () => {
  keys = (await generateKeyPair('RS256')) as CryptoKeyPair
  strangers = (await generateKeyPair('RS256')) as CryptoKeyPair
  const key = { ...(await exportJWK(keys.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }
  good = () => Response.json({ keys: [key] })
  const real = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) =>
    String(input instanceof Request ? input.url : input) === `${team}/cdn-cgi/access/certs` ? certs() : real(input, init))
})
beforeEach(() => {
  // A new team for each test, because the keys are remembered.
  team = `https://${crypto.randomUUID()}.cloudflareaccess.com`
  certs = good
})

const claims = { email: 'host@example.com' }
const sign = (over: { aud?: string; iss?: string; exp?: string; key?: CryptoKey } = {}) =>
  new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuedAt().setAudience([over.aud ?? AUD]).setIssuer(over.iss ?? team)
    .setExpirationTime(over.exp ?? '1h').sign(over.key ?? keys.privateKey)

async function ask(headers: Record<string, string>, settings: object = { ACCESS_TEAM: team, ACCESS_AUD: AUD }, init: RequestInit = {}) {
  const request = new Request('https://x.test/host/api/sessions', { ...init, headers })
  const response = await worker.fetch(request as Parameters<typeof worker.fetch>[0], { ...env, ...settings })
  await response.text()
  return response.status
}
const withToken = (token: string) => ({ 'Cf-Access-Jwt-Assertion': token })

test('Access lets the host in', async () => {
  expect(await ask(withToken(await sign()))).toBe(200)
})

test('tokens that are not for us, not from our team, too old or not signed by Access are refused', async () => {
  for (const over of [{ aud: 'another' }, { iss: 'https://other.cloudflareaccess.com' }, { exp: '-1h' }, { key: strangers.privateKey }])
    expect(await ask(withToken(await sign(over))), JSON.stringify(over)).toBe(401)
  const unsigned = new UnsecuredJWT(claims).setAudience(AUD).setIssuer(team).setExpirationTime('1h').encode()
  for (const token of [unsigned, 'nonsense', '']) expect(await ask(withToken(token))).toBe(401)
  expect(await ask({})).toBe(401)
})

test('the host token opens nothing once Access is on, or half on', async () => {
  const headers = { Authorization: `Bearer ${HOST}` }
  expect(await ask(headers, {})).toBe(200)
  expect(await ask(headers)).toBe(401)
  expect(await ask(headers, { ACCESS_TEAM: team })).toBe(401)
  expect(await ask(headers, { ACCESS_AUD: AUD })).toBe(401)
  expect(await ask(withToken(await sign()), { ACCESS_TEAM: team })).toBe(401)
})

test('when the keys of Access cannot be fetched, the answer is 503, and later it works', async () => {
  const token = await sign()
  certs = () => new Response('Down', { status: 500 })
  expect(await ask(withToken(token))).toBe(503)
  certs = good
  expect(await ask(withToken(token))).toBe(200)
})

test('another site cannot change anything with the cookie of the host', async () => {
  const token = withToken(await sign())
  const post = { method: 'POST', body: JSON.stringify({ title: 'T', hostName: 'H', guests: [] }) }
  expect(await ask({ ...token, Origin: 'https://evil.test' }, undefined, post)).toBe(403)
  expect(await ask(token, undefined, post)).toBe(403)
  expect(await ask({ ...token, Origin: 'https://x.test' }, undefined, post)).toBe(200)
})
