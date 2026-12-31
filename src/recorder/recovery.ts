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

interface RecoverOptions {
  store: Store
  uploader: Uploader
  locks: LockManager
}

async function recoverTrack({ store, uploader, locks }: RecoverOptions, trackId: string): Promise<TrackRecord | undefined> {
  if (!(await tryLock(locks, trackId))) return undefined
  // Read again: another tab may have changed or deleted it before we got the lock.
  const track = (await store.tracks()).find((t) => t.trackId === trackId)
  if (!track) return undefined
  const chunks = await store.chunks(trackId)
  if (track.ended === null) {
    const patch = { ended: 'interrupted', lastSeq: chunks.at(-1)?.seq ?? -1 } as const
    Object.assign(track, patch)
    // A full disk must not stop the upload. The next page load would patch it again.
    await store.patchTrack(trackId, patch).catch(console.error)
  }
  uploader.add(track)
  for (const chunk of chunks) if (!chunk.sent) uploader.enqueue(track, chunk)
  uploader.finish(track)
  return track
}

/** Queues everything an earlier page left unsent. Run it on every page load. */
export async function recover(o: RecoverOptions): Promise<TrackRecord[]> {
  const recovered: TrackRecord[] = []
  for (const { trackId } of await o.store.tracks()) {
    try {
      const track = await recoverTrack(o, trackId)
      if (track) recovered.push(track)
    } catch (error) {
      console.error(error)
    }
  }
  return recovered
}

/**
 * Writes what this computer has of a track into one ordinary file. `inMemory` holds chunks that the disk had no room for.
 * Returns the numbers of the chunks that are missing from it.
 */
export async function saveCopy(store: Store, trackId: string, out: WritableStream<Uint8Array>, inMemory: ReadonlyMap<number, ArrayBuffer> = new Map()): Promise<number[]> {
  const missing: number[] = []
  const writer = out.getWriter()
  try {
    const track = (await store.tracks()).find((t) => t.trackId === trackId)
    const lastOnDisk = (await store.chunks(trackId)).at(-1)?.seq ?? -1
    const lastSeq = Math.max(track?.lastSeq ?? -1, lastOnDisk, ...inMemory.keys())
    for (let seq = 0; seq <= lastSeq; seq++) {
      const bytes = inMemory.get(seq) ?? await store.bytes(trackId, seq).catch(() => undefined)
      if (bytes) await writer.write(new Uint8Array(bytes))
      else missing.push(seq)
    }
    await writer.close()
    return missing
  } catch (error) {
    await writer.abort(error).catch(() => {})
    throw error
  }
}
