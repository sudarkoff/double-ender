export type Kind = 'cam' | 'mic'
export type Ended = null | 'stopped' | 'interrupted'

export interface ClockCheck {
  /** Server time minus local time. */
  offsetMs: number
  roundTripMs: number
}

export interface TrackRecord {
  trackId: string
  sessionId: string
  takeId: string
  participantId: string
  kind: Kind
  mimeType: string
  /** Server time in ms, or null until the recorder has started. */
  startedAtMs: number | null
  /** The highest chunk number so far, or -1 before the first chunk. */
  lastSeq: number
  ended: Ended
  /** How this computer's clock compared with the server's at the start. */
  clock: ClockCheck | null
  settings: Record<string, unknown>
}

export interface ChunkMeta {
  trackId: string
  seq: number
  startMs: number
  endMs: number
  size: number
  /** Lowercase hex. */
  sha256: string
  sent: boolean
}

export type UploadResult = 'sent' | 'retry' | 'auth' | 'conflict' | 'refused' | 'gone'

export interface Transport {
  register(track: TrackRecord): Promise<UploadResult>
  putChunk(track: TrackRecord, chunk: ChunkMeta, bytes: ArrayBuffer, signal: AbortSignal): Promise<UploadResult>
  complete(track: TrackRecord): Promise<UploadResult>
}

export type Alert =
  | { type: 'stall' | 'interrupted' | 'disk-full' | 'write-failed' | 'read-failed' | 'cam-dropped' | 'conflict' | 'refused'; trackId: string }
  | { type: 'auth'; sessionId: string }

/** Returns the server's time in ms. */
export type Clock = () => number
