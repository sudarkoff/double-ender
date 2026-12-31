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
  readonly #factory: IDBFactory
  #db: Promise<IDBDatabase>

  private constructor(factory: IDBFactory) {
    this.#factory = factory
    this.#db = this.#connect()
  }

  static async open(factory: IDBFactory = indexedDB): Promise<Store> {
    const store = new Store(factory)
    await store.#db
    return store
  }

  #connect(): Promise<IDBDatabase> {
    const request = this.#factory.open('double-ender', 1)
    request.onupgradeneeded = () => {
      const db = request.result
      db.createObjectStore('tracks', { keyPath: 'trackId' })
      db.createObjectStore('chunks', { keyPath: ['trackId', 'seq'] })
      db.createObjectStore('data')
    }
    return result(request)
  }

  /** Chrome closes the database for good when the disk is full, so it is opened again when needed. */
  async #begin(stores: string[], mode: IDBTransactionMode, options?: IDBTransactionOptions): Promise<IDBTransaction> {
    const connection = this.#db
    try {
      return (await connection).transaction(stores, mode, options)
    } catch (error) {
      console.warn(error)
      // Somebody else may have opened it again meanwhile.
      if (this.#db === connection) this.#db = this.#connect()
      return (await this.#db).transaction(stores, mode, options)
    }
  }

  #read(store: string): Promise<IDBObjectStore> {
    return this.#begin([store], 'readonly').then((tx) => tx.objectStore(store))
  }

  #write(...stores: string[]): Promise<IDBTransaction> {
    return this.#begin(stores, 'readwrite', { durability: 'strict' })
  }

  async putTrack(track: TrackRecord): Promise<void> {
    const tx = await this.#write('tracks')
    tx.objectStore('tracks').put(track)
    await done(tx)
  }

  async patchTrack(trackId: string, patch: Partial<TrackRecord>): Promise<void> {
    const tx = await this.#write('tracks')
    const finished = done(tx)
    const tracks = tx.objectStore('tracks')
    const current = (await result(tracks.get(trackId))) as TrackRecord | undefined
    if (current) tracks.put({ ...current, ...patch })
    await finished
    if (!current) throw new Error('Unknown track')
  }

  async tracks(): Promise<TrackRecord[]> {
    return result((await this.#read('tracks')).getAll())
  }

  /** Pass `track` if its record isn't on disk yet, so that a chunk is never there without it. */
  async putChunk(chunk: ChunkMeta, bytes: ArrayBuffer, track?: TrackRecord): Promise<void> {
    const tx = await this.#write('chunks', 'data', ...(track ? ['tracks'] : []))
    if (track) tx.objectStore('tracks').put(track)
    tx.objectStore('chunks').put(chunk)
    tx.objectStore('data').put(bytes, [chunk.trackId, chunk.seq])
    await done(tx)
  }

  async chunks(trackId: string): Promise<ChunkMeta[]> {
    return result((await this.#read('chunks')).getAll(ofTrack(trackId)))
  }

  async bytes(trackId: string, seq: number): Promise<ArrayBuffer | undefined> {
    return result((await this.#read('data')).get([trackId, seq]))
  }

  async markSent(trackId: string, seq: number): Promise<void> {
    const tx = await this.#write('chunks')
    const finished = done(tx)
    const chunks = tx.objectStore('chunks')
    const chunk = (await result(chunks.get([trackId, seq]))) as ChunkMeta | undefined
    if (chunk) chunks.put({ ...chunk, sent: true })
    await finished
  }

  /** Deletes the bytes of the oldest sent chunk. Returns how many, or 0 if there is nothing to delete. */
  async freeOldestSent(): Promise<number> {
    const tx = await this.#write('chunks', 'data')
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

  async deleteSession(sessionId: string): Promise<void> {
    const takes = (await this.tracks()).filter((t) => t.sessionId === sessionId).map((t) => t.takeId)
    for (const takeId of new Set(takes)) await this.deleteTake(sessionId, takeId, { force: true })
  }

  /** Refuses if a chunk of the take has not been sent, unless forced. */
  async deleteTake(sessionId: string, takeId: string, { force = false } = {}): Promise<void> {
    const tx = await this.#write('tracks', 'chunks', 'data')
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
