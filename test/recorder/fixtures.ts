import 'fake-indexeddb/auto'
import type { ChunkMeta, TrackRecord } from '../../src/recorder/types.ts'

export const track = (over: Partial<TrackRecord> = {}): TrackRecord => ({
  trackId: 'tr1',
  sessionId: 's1',
  takeId: 't1',
  participantId: 'p1',
  kind: 'mic',
  mimeType: 'audio/webm;codecs=opus',
  startedAtMs: 0,
  lastSeq: -1,
  ended: null,
  clock: null,
  settings: {},
  ...over,
})

export const chunk = (over: Partial<ChunkMeta> = {}): ChunkMeta => ({
  trackId: 'tr1',
  seq: 0,
  startMs: 0,
  endMs: 4000,
  size: 1,
  sha256: 'x',
  sent: false,
  ...over,
})
