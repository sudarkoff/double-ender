import type { TrackRecord, Transport, UploadResult } from '../src/recorder/index.ts'

const RESULTS: Record<number, UploadResult> = { 200: 'sent', 401: 'auth', 403: 'auth', 409: 'conflict', 410: 'gone' }

interface Options {
  base: string
  /** This browser's secret for a session. Uploads of an earlier session may still be going on. */
  secret: (sessionId: string) => string
  fetch?: typeof fetch
}

export function httpTransport(o: Options): Transport {
  const send = async (track: TrackRecord, path: string, init: RequestInit): Promise<UploadResult> => {
    const headers = { Authorization: `Bearer ${o.secret(track.sessionId)}`, ...init.headers }
    try {
      const response = await (o.fetch ?? fetch)(`${o.base}/api/s/${track.sessionId}/tracks${path}`, { ...init, headers })
      return RESULTS[response.status] ?? 'retry'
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
