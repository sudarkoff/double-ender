import type { ChunkMeta, TrackRecord } from './types.ts'

function result<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onabort = () => reject(tx.error ?? new DOMException('Aborted', 'AbortError'))
  })
}

/** Every chunk key of one track. An array sorts after any number. */
const ofTrack = (trackId: string) => IDBKeyRange.bound([trackId], [trackId, []])

/** The copy of the recording on this computer. */
export class Store {
  readonly #db: IDBDatabase

  private constructor(db: IDBDatabase) {
    this.#db = db
  }

  static async open(factory: IDBFactory = indexedDB): Promise<Store> {
    const request = factory.open('double-ender', 1)
    request.onupgradeneeded = () => {
      const db = request.result
      db.createObjectStore('tracks', { keyPath: 'trackId' })
      db.createObjectStore('chunks', { keyPath: ['trackId', 'seq'] })
      db.createObjectStore('data')
    }
    return new Store(await result(request))
  }

  #write(...stores: string[]): IDBTransaction {
    return this.#db.transaction(stores, 'readwrite', { durability: 'strict' })
  }

  async putTrack(track: TrackRecord): Promise<void> {
    const tx = this.#write('tracks')
    tx.objectStore('tracks').put(track)
    await done(tx)
  }

  async patchTrack(trackId: string, patch: Partial<TrackRecord>): Promise<void> {
    const tx = this.#write('tracks')
    const finished = done(tx)
    const tracks = tx.objectStore('tracks')
    const current = (await result(tracks.get(trackId))) as TrackRecord | undefined
    if (current) tracks.put({ ...current, ...patch })
    await finished
    if (!current) throw new Error('Unknown track')
  }

  tracks(): Promise<TrackRecord[]> {
    return result(this.#db.transaction('tracks').objectStore('tracks').getAll())
  }

  /** Pass `track` if its record isn't on disk yet, so that a chunk is never there without it. */
  async putChunk(chunk: ChunkMeta, bytes: ArrayBuffer, track?: TrackRecord): Promise<void> {
    const tx = this.#write('chunks', 'data', ...(track ? ['tracks'] : []))
    if (track) tx.objectStore('tracks').put(track)
    tx.objectStore('chunks').put(chunk)
    tx.objectStore('data').put(bytes, [chunk.trackId, chunk.seq])
    await done(tx)
  }

  chunks(trackId: string): Promise<ChunkMeta[]> {
    return result(this.#db.transaction('chunks').objectStore('chunks').getAll(ofTrack(trackId)))
  }

  bytes(trackId: string, seq: number): Promise<ArrayBuffer | undefined> {
    return result(this.#db.transaction('data').objectStore('data').get([trackId, seq]))
  }

  async markSent(trackId: string, seq: number): Promise<void> {
    const tx = this.#write('chunks')
    const finished = done(tx)
    const chunks = tx.objectStore('chunks')
    const chunk = (await result(chunks.get([trackId, seq]))) as ChunkMeta | undefined
    if (chunk) chunks.put({ ...chunk, sent: true })
    await finished
  }

  /** Deletes the bytes of the oldest sent chunk. Returns how many, or 0 if there is nothing to delete. */
  async freeOldestSent(): Promise<number> {
    const tx = this.#write('chunks', 'data')
    const finished = done(tx)
    const data = tx.objectStore('data')
    const [keys, chunks] = await Promise.all([
      result(data.getAllKeys()) as Promise<[string, number][]>,
      result(tx.objectStore('chunks').getAll()) as Promise<ChunkMeta[]>,
    ])
    const onDisk = new Set(keys.map((key) => JSON.stringify(key)))
    const oldest = chunks
      .filter((c) => c.sent && onDisk.has(JSON.stringify([c.trackId, c.seq])))
      .reduce<ChunkMeta | undefined>((a, b) => (a && a.endMs <= b.endMs ? a : b), undefined)
    if (oldest) data.delete([oldest.trackId, oldest.seq])
    await finished
    return oldest?.size ?? 0
  }

  /** Refuses if a chunk of the take has not been sent, unless forced. */
  async deleteTake(sessionId: string, takeId: string, { force = false } = {}): Promise<void> {
    const tx = this.#write('tracks', 'chunks', 'data')
    const finished = done(tx)
    const tracks = (await result(tx.objectStore('tracks').getAll())) as TrackRecord[]
    const inTake = tracks.filter((t) => t.sessionId === sessionId && t.takeId === takeId)
    for (const { trackId } of force ? [] : inTake) {
      const chunks = (await result(tx.objectStore('chunks').getAll(ofTrack(trackId)))) as ChunkMeta[]
      if (chunks.every((c) => c.sent)) continue
      tx.abort()
      await finished.catch(() => {})
      throw new Error('This take has unsent chunks')
    }
    for (const { trackId } of inTake) {
      tx.objectStore('tracks').delete(trackId)
      tx.objectStore('chunks').delete(ofTrack(trackId))
      tx.objectStore('data').delete(ofTrack(trackId))
    }
    await finished
  }
}
