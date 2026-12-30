import { lockName } from './recorder.ts'
import type { Store } from './store.ts'
import type { TrackRecord } from './types.ts'
import type { Uploader } from './uploader.ts'

/** Takes a track's lock for the life of the page, unless another tab holds it. */
function tryLock(locks: LockManager, trackId: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    locks
      .request(lockName(trackId), { ifAvailable: true }, (lock) => {
        resolve(lock !== null)
        return lock ? new Promise<void>(() => {}) : undefined
      })
      .catch(reject)
  })
}

/** Queues everything an earlier page left unsent. Run it on every page load. */
export async function recover(o: { store: Store; uploader: Uploader; locks: LockManager }): Promise<TrackRecord[]> {
  const recovered: TrackRecord[] = []
  for (const { trackId } of await o.store.tracks()) {
    if (!(await tryLock(o.locks, trackId))) continue
    // Read again: another tab may have changed or deleted it before we got the lock.
    const track = (await o.store.tracks()).find((t) => t.trackId === trackId)
    if (!track) continue
    const chunks = await o.store.chunks(trackId)
    if (track.ended === null) {
      const patch = { ended: 'interrupted', lastSeq: chunks.at(-1)?.seq ?? -1 } as const
      Object.assign(track, patch)
      await o.store.patchTrack(trackId, patch)
    }
    o.uploader.add(track)
    for (const chunk of chunks) if (!chunk.sent) o.uploader.enqueue(track, chunk)
    o.uploader.finish(track)
    recovered.push(track)
  }
  return recovered
}

/** Writes a track into one ordinary file. On failure nothing is kept. */
export async function saveCopy(store: Store, trackId: string, out: WritableStream<Uint8Array>): Promise<void> {
  const writer = out.getWriter()
  try {
    const track = (await store.tracks()).find((t) => t.trackId === trackId)
    const lastOnDisk = (await store.chunks(trackId)).at(-1)?.seq ?? -1
    const lastSeq = Math.max(track?.lastSeq ?? -1, lastOnDisk)
    for (let seq = 0; seq <= lastSeq; seq++) {
      const bytes = await store.bytes(trackId, seq)
      if (!bytes) throw new Error(`Chunk ${seq} is not on this computer`)
      await writer.write(new Uint8Array(bytes))
    }
    await writer.close()
  } catch (error) {
    await writer.abort(error).catch(() => {})
    throw error
  }
}
