import { createRemoteJWKSet, errors, jwtVerify } from 'jose'
import type { Env } from './env.ts'
import { bearer, HttpError, isToken } from './http.ts'

/** Failures to get the keys, as opposed to a bad token. */
const NO_KEYS = ['ERR_JOSE_GENERIC', 'ERR_JWKS_TIMEOUT', 'ERR_JWKS_INVALID']

/** jose remembers the keys and fetches them again when they change. */
const keySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>()

/**
 * Lets only the host through. Cloudflare Access signs each request that it lets pass. Its `ctx.access`
 * would tell the same, but isn't there in Workers with static assets.
 * Without Access there is a host token, for running this locally.
 */
export async function requireHost(request: Request, env: Env): Promise<void> {
  const { ACCESS_TEAM: team, ACCESS_AUD: audience } = env
  if (!team && !audience) {
    if (await isToken(bearer(request), env.HOST_TOKEN)) return
    throw new HttpError(401, 'Bad token')
  }
  const token = request.headers.get('Cf-Access-Jwt-Assertion')
  if (!team || !audience || !token) throw new HttpError(401, 'Not signed in')
  let keys = keySets.get(team)
  if (!keys) keySets.set(team, (keys = createRemoteJWKSet(new URL('/cdn-cgi/access/certs', team))))
  try {
    await jwtVerify(token, keys, { issuer: team, audience, algorithms: ['RS256'], requiredClaims: ['exp'] })
  } catch (error) {
    if (error instanceof errors.JOSEError && !NO_KEYS.includes(error.code)) throw new HttpError(401, 'Not signed in')
    console.error(error)
    throw new HttpError(503, 'The sign-in can’t be checked')
  }
  // The browser sends the sign-in along with requests from any site.
  if (!['GET', 'HEAD'].includes(request.method) && request.headers.get('Origin') !== new URL(request.url).origin)
    throw new HttpError(403, 'Wrong origin')
}
