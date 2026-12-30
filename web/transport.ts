import type { TrackRecord, Transport, UploadResult } from '../src/recorder/index.ts'

const RESULTS: Record<number, UploadResult> = { 200: 'sent', 401: 'auth', 403: 'auth', 409: 'conflict', 410: 'gone' }

export function httpTransport(o: { base: string; token: () => string; fetch?: typeof fetch }): Transport {
  const send = async (path: string, init: RequestInit): Promise<UploadResult> => {
    const headers = { Authorization: `Bearer ${o.token()}`, ...init.headers }
    try {
      const response = await (o.fetch ?? fetch)(`${o.base}/api/s/${path}`, { ...init, headers })
      return RESULTS[response.status] ?? 'retry'
    } catch {
      return 'retry'
    }
  }
  const post = (path: string, track: TrackRecord) => send(path, { method: 'POST', body: JSON.stringify(track) })

  return {
    register: (t) => post(`${t.sessionId}/tracks`, t),
    complete: (t) => post(`${t.sessionId}/tracks/${t.trackId}/complete`, t),
    putChunk: (t, c, bytes, signal) =>
      send(`${t.sessionId}/tracks/${t.trackId}/chunks/${c.seq}`, {
        method: 'PUT',
        body: bytes,
        signal,
        headers: {
          'X-Sha256': c.sha256,
          'X-Start-Ms': String(c.startMs),
          'X-End-Ms': String(c.endMs),
          'X-Take': t.takeId,
          'X-Participant': t.participantId,
        },
      }),
  }
}
