import type { TrackRecord, Transport, UploadResult } from '../../src/recorder/index.ts'

const RESULTS: Record<number, UploadResult> = { 200: 'sent', 401: 'auth', 403: 'auth', 409: 'conflict', 410: 'gone' }
/** Asking again gives the same answer. */
const PERMANENT = [400, 404, 411, 413, 423]

interface Options {
  base: string
  /** The secret of the person who recorded a track, if this browser has it. It can be from an earlier session. */
  secret: (track: TrackRecord) => string | undefined
  fetch?: typeof fetch
}

export function httpTransport(o: Options): Transport {
  const send = async (track: TrackRecord, path: string, init: RequestInit): Promise<UploadResult> => {
    const secret = o.secret(track)
    if (!secret) return 'auth'
    const headers = { Authorization: `Bearer ${secret}`, ...init.headers }
    try {
      const response = await (o.fetch ?? fetch)(`${o.base}/api/s/${track.sessionId}/tracks${path}`, { ...init, headers })
      return RESULTS[response.status] ?? (PERMANENT.includes(response.status) ? 'refused' : 'retry')
    } catch {
      return 'retry'
    }
  }

  return {
    register: (t) => send(t, '', { method: 'POST', body: JSON.stringify(t) }),
    complete: (t) => send(t, `/${t.trackId}/complete`, { method: 'POST', body: JSON.stringify(t) }),
    putChunk: (t, c, bytes, signal) =>
      send(t, `/${t.trackId}/chunks/${c.seq}`, {
        method: 'PUT',
        body: bytes,
        signal,
        headers: { 'X-Sha256': c.sha256, 'X-Start-Ms': String(c.startMs), 'X-End-Ms': String(c.endMs) },
      }),
  }
}
