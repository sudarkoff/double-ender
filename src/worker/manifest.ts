export interface Participant {
  id: string
  role: 'host' | 'guest'
  name: string
  consentAtMs: number | null
  consentTextVersion: number | null
  headphones: boolean
}

export interface StoredChunk {
  seq: number
  bytes: number
  sha256: string
  startMs: number
  endMs: number
}

export interface StoredTrack {
  id: string
  participantId: string
  kind: 'cam' | 'mic'
  mimeType: string
  startedAtMs: number | null
  /** The highest chunk number heard live, or -1. */
  reportedSeq: number
  /** The last chunk number in the browser's final report, or -1. */
  lastSeq: number
  ended: null | 'stopped' | 'interrupted'
  clock: { offsetMs: number; roundTripMs: number } | null
  settings: Record<string, unknown>
  /** In number order. */
  chunks: StoredChunk[]
}

export interface Take {
  sessionId: string
  takeId: string
  recordPressedAtMs: number
  stoppedAtMs: number | null
  /** The host pressed Finish. */
  finished: boolean
  /** Everyone who was in the take. */
  participants: Participant[]
  tracks: StoredTrack[]
}

export type TakeStatus = 'waiting' | 'complete' | 'partial'

export const trackPrefix = (sessionId: string, takeId: string, participantId: string, trackId: string) =>
  `rec/${sessionId}/${takeId}/${participantId}/${trackId}/`

/** False for a track whose browser died before its first chunk. */
export const hasContent = (t: StoredTrack) => t.ended === null || t.chunks.length > 0 || t.lastSeq >= 0 || t.reportedSeq >= 0

export function manifestKey(take: Take): string {
  const day = new Date(take.recordPressedAtMs).toISOString().slice(0, 10)
  return `ready/${day}_${take.sessionId}_${take.takeId}.json`
}

export function missingSeqs(track: StoredTrack): number[] {
  const stored = new Set(track.chunks.map((c) => c.seq))
  const missing: number[] = []
  for (let seq = 0; seq <= Math.max(track.lastSeq, track.reportedSeq); seq++) if (!stored.has(seq)) missing.push(seq)
  return missing
}

/** False when a camera or microphone stopped for good before the take did. A later track makes up for an earlier one. */
export const keptGoing = (tracks: Pick<StoredTrack, 'ended' | 'participantId' | 'kind' | 'startedAtMs'>[]) =>
  tracks.every(
    (t) =>
      t.ended === 'stopped' ||
      tracks.some(
        (later) =>
          later.participantId === t.participantId && later.kind === t.kind && (later.startedAtMs ?? 0) > (t.startedAtMs ?? 0),
      ),
  )

export function takeStatus(take: Take): TakeStatus {
  const tracks = take.tracks.filter(hasContent)
  const everyoneIsIn = take.participants.every(({ id }) =>
    (['cam', 'mic'] as const).every((kind) => tracks.some((t) => t.participantId === id && t.kind === kind)),
  )
  // A browser reports a track ended only after sending all it has, so what is missing then is lost.
  const settled = take.stoppedAtMs !== null && everyoneIsIn && tracks.every((t) => t.ended !== null)
  if (!settled) return take.finished ? 'partial' : 'waiting'
  return keptGoing(tracks) && tracks.every((t) => missingSeqs(t).length === 0) ? 'complete' : 'partial'
}

export function buildManifest(take: Take, status: Exclude<TakeStatus, 'waiting'>, revision: number) {
  return {
    schema: 1,
    revision,
    status,
    sessionId: take.sessionId,
    takeId: take.takeId,
    recordPressedAtMs: take.recordPressedAtMs,
    participants: take.participants,
    tracks: take.tracks.filter(hasContent).map((t) => ({
      id: t.id,
      participantId: t.participantId,
      kind: t.kind,
      mimeType: t.mimeType,
      prefix: trackPrefix(take.sessionId, take.takeId, t.participantId, t.id),
      startedAtMs: t.startedAtMs,
      interrupted: t.ended !== 'stopped',
      clock: t.clock,
      settings: t.settings,
      missingSeqs: missingSeqs(t),
      chunks: t.chunks,
    })),
  }
}
