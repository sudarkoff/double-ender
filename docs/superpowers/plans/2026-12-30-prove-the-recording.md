# Prove the Recording: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Prove that a browser can record 60 minutes of camera and mic, survive a crash, and upload every byte to R2, before anything else is built.

**Architecture:** `src/recorder/` is a standalone TypeScript library: capture → IndexedDB → uploader, plus recovery on page load. A minimal Worker stores one R2 object per chunk. One throwaway page drives it. There is no call, no Durable Object and no manifest yet.

**Tech Stack:** TypeScript, Vite, Wrangler, Vitest 4 with `@cloudflare/vitest-pool-workers`, `fake-indexeddb`, Playwright driving installed Chrome, ffmpeg.

**Spec:** https://claude.ai/artifact/CsSdrWgkwsG2JgVHbxQe8H (step 1 of "Build order"). Read "The recorder", "Recording settings" and "Upload and storage" before starting.

**This is plan 1 of 6.** Steps 2 to 6 of the build order each get their own plan, written after this one passes its gate (Task 8).

## Global Constraints

- Desktop Chrome and Edge only.
- `src/recorder/` has no runtime dependencies and imports nothing from outside its folder.
- Every chunk is saved to disk before it is uploaded.
- Chunks are 4 seconds long. Key frames come every 2 seconds.
- cam: 1080p, 30 fps, 6 Mbps video, 192 kbps audio. mic: Opus, 192 kbps.
- Never apply constraints to a track after recording starts.
- R2 keys: `rec/{sessionId}/{takeId}/{participantId}/{trackId}/{seq, 8 digits}`.
- MIT. Copy no code from Tapry, and don't open its source.
- The repo is public: commit no keys, account IDs or email addresses.

## Review Focus

1. The page dies before the first chunk → recovery reports the track with `lastSeq: -1` and clears it. It must not retry forever. (Task 5)
2. The server stores a chunk but its reply is lost → the retry gets 200, and nothing is stored twice. (Task 6)
3. The computer sleeps mid-take → on waking there is a stall alert, and chunk numbers stay continuous. (Task 3)
4. The camera is unplugged → cam is marked interrupted, and mic keeps recording. (Task 3)
5. A disk write fails for a reason other than lack of space → the chunk is still uploaded from memory, and an alert fires. (Task 4)

## Files

| File | Responsibility |
|---|---|
| `src/recorder/types.ts` | Shared types and interfaces |
| `src/recorder/store.ts` | IndexedDB |
| `src/recorder/capture.ts` | One MediaRecorder → numbered, hashed chunks |
| `src/recorder/uploader.ts` | Two lanes, retries, server answers |
| `src/recorder/recorder.ts` | Joins the parts: disk-full handling, memory cap |
| `src/recorder/recovery.ts` | Unfinished tracks on page load |
| `src/recorder/index.ts` | Public exports |
| `src/worker/index.ts` | Minimal upload API |
| `web/index.html`, `web/main.ts`, `web/transport.ts` | Throwaway test page and its HTTP transport |
| `tools/fetch-take.mjs` | Download, check hashes, join |
| `test/recorder/*`, `test/worker/*`, `test/e2e/*` | Tests |

---

### Task 1: Project setup and types

**Files:** Create `package.json`, `tsconfig.json`, `vite.config.ts`, `vitest.config.ts`, `.gitignore`, `src/recorder/types.ts`, `test/recorder/mime.test.ts`, `src/recorder/mime.ts`

**Interfaces — Produces:**

```ts
type Kind = 'cam' | 'mic'
type Ended = null | 'stopped' | 'interrupted'
interface TrackRecord {
  trackId: string; sessionId: string; takeId: string; participantId: string
  kind: Kind; mimeType: string; startedAtMs: number | null
  lastSeq: number            // -1 before the first chunk
  ended: Ended; settings: Record<string, unknown>
}
interface ChunkMeta {
  trackId: string; seq: number; startMs: number; endMs: number
  size: number; sha256: string; sent: boolean   // sha256 is lowercase hex
}
type UploadResult = 'sent' | 'retry' | 'auth' | 'conflict' | 'gone'
interface Transport {
  register(t: TrackRecord): Promise<UploadResult>
  putChunk(t: TrackRecord, c: ChunkMeta, bytes: ArrayBuffer, signal: AbortSignal): Promise<UploadResult>
  complete(t: TrackRecord): Promise<UploadResult>
}
type Alert =
  | { type: 'stall' | 'interrupted' | 'disk-full' | 'write-failed' | 'cam-dropped' | 'conflict'; trackId: string }
  | { type: 'auth' }
type Clock = () => number     // server time in ms; step 1 uses performance.timeOrigin + performance.now()
function pickMimeType(kind: Kind, isSupported: (t: string) => boolean): string
```

- [ ] **Step 1:** Install dev dependencies at exact versions: `typescript`, `vite`, `wrangler`, `vitest@4`, `@cloudflare/vitest-pool-workers`, `fake-indexeddb`, `@playwright/test`. Two Vitest projects: `recorder` (Node) and `worker` (Workers pool). Scripts: `test`, `typecheck`, `build`, `dev`, `e2e`. Ignore `node_modules`, `dist`, `.wrangler`, `.dev.vars`, `takes`.
- [ ] **Step 2: Failing test** for `pickMimeType`:

```ts
const only = (...ok: string[]) => (t: string) => ok.includes(t)
expect(pickMimeType('cam', () => true)).toBe('video/mp4;codecs="avc1.640028,mp4a.40.2"')
expect(pickMimeType('cam', only('video/mp4;codecs="avc1.640028,opus"', 'video/mp4'))).toBe('video/mp4;codecs="avc1.640028,opus"')
expect(pickMimeType('cam', only('video/mp4', 'video/webm;codecs="vp9,opus"'))).toBe('video/mp4')
expect(pickMimeType('cam', only('video/webm;codecs="vp9,opus"'))).toBe('video/webm;codecs="vp9,opus"')
expect(pickMimeType('mic', () => true)).toBe('audio/webm;codecs=opus')
expect(() => pickMimeType('cam', () => false)).toThrow('No supported recording format')
```

- [ ] **Step 3:** `npm test` → FAIL, module not found. Implement. `npm test && npm run typecheck` → PASS.
- [ ] **Step 4:** Commit `chore: set up project and recorder types`.

### Task 2: Local store

**Files:** Create `src/recorder/store.ts`, `test/recorder/store.test.ts`

**Interfaces — Produces:**

```ts
class Store {
  static open(factory?: IDBFactory): Promise<Store>
  putTrack(t: TrackRecord): Promise<void>
  patchTrack(trackId: string, patch: Partial<TrackRecord>): Promise<void>
  tracks(): Promise<TrackRecord[]>
  putChunk(c: ChunkMeta, bytes: ArrayBuffer): Promise<void>
  chunks(trackId: string): Promise<ChunkMeta[]>            // by seq
  bytes(trackId: string, seq: number): Promise<ArrayBuffer | undefined>
  markSent(trackId: string, seq: number): Promise<void>
  freeOldestSent(): Promise<number>                        // bytes freed, 0 if none
  deleteTake(sessionId: string, takeId: string): Promise<void>
}
```

Database `double-ender`, version 1. Stores: `tracks` (key `trackId`), `chunks` and `data` (key `[trackId, seq]`).

- [ ] **Step 1: Failing tests** (fresh `IDBFactory` each):
  - `putChunk` then `chunks` and `bytes` return equal values, and `putChunk` opens one transaction over `chunks` and `data` with `{ durability: 'strict' }` (spy on `IDBDatabase.prototype.transaction`).
  - Chunks written as 2, 0, 1 come back as 0, 1, 2.
  - `freeOldestSent` with sent chunks ending at 100 and 200 and an unsent one at 50 removes the bytes of the one ending at 100, keeps its `chunks` row, and returns its size. With nothing sent it returns 0.
  - `deleteTake` removes that take from all three stores and leaves another take alone.
  - `patchTrack` on an unknown ID rejects with `Unknown track`.
- [ ] **Step 2:** Run → FAIL. Implement. Run → PASS.
- [ ] **Step 3:** Commit `feat: add recorder store`.

### Task 3: Capture

**Files:** Create `src/recorder/capture.ts`, `test/recorder/capture.test.ts`, `test/recorder/fakes.ts` (`FakeMediaRecorder`)

**Interfaces — Consumes:** Task 1 types. **Produces:**

```ts
interface CaptureOptions {
  track: TrackRecord; stream: MediaStream; clock: Clock
  makeRecorder(stream: MediaStream, options: MediaRecorderOptions): MediaRecorder
  onStart(startedAtMs: number, mimeType: string): Promise<void>
  onSeq(seq: number): void                                  // before hashing and saving
  onChunk(c: ChunkMeta, bytes: ArrayBuffer): Promise<void>  // one at a time, in order
  onEnd(ended: 'stopped' | 'interrupted', lastSeq: number): Promise<void>
  onAlert(a: Alert): void
}
class Capture { constructor(o: CaptureOptions); start(): void; stop(): Promise<void> }
```

`stop()` resolves after `onEnd`. `onEnd` runs after the last `onChunk`.

- [ ] **Step 1: Failing tests** (fake timers):
  - cam options are `{ mimeType, videoBitsPerSecond: 6_000_000, audioBitsPerSecond: 192_000, videoKeyFrameIntervalDuration: 2000 }`, and `start` is called with `4000`. mic has only `mimeType` and `audioBitsPerSecond`.
  - `startedAtMs` is the clock at the `start` event, not at the `start()` call. The reported `mimeType` is the recorder's own.
  - Blobs of 10, 0 and 20 bytes give seqs 0 and 1. The second chunk's `startMs` equals the first one's `endMs`.
  - `onSeq(0)` fires before `onChunk` for 0. With a slow `onChunk(0)`, `onChunk(1)` doesn't start until it resolves.
  - The SHA-256 of `abc` is `ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad`.
  - A `stop` event without `stop()` gives `onEnd('interrupted', lastSeq)` and an `interrupted` alert. With `stop()` it gives `'stopped'` and no alert.
  - 12 seconds without a chunk gives one `stall` alert. The next chunk re-arms it, and seqs stay continuous.
  - A chunk whose `endMs` is more than 12 seconds after its `startMs` (the computer slept) also gives a `stall` alert.
  - Two captures, one interrupted: the other keeps delivering chunks.
- [ ] **Step 2:** Run → FAIL. Implement. Run → PASS.
- [ ] **Step 3:** Commit `feat: add capture`.

### Task 4: Uploader and recorder

**Files:** Create `src/recorder/uploader.ts`, `src/recorder/recorder.ts`, `test/recorder/uploader.test.ts`, `test/recorder/recorder.test.ts`

**Interfaces — Consumes:** `Store`, `Capture`, `Transport`. **Produces:**

```ts
class Uploader {
  constructor(o: { store: Store; transport: Transport; onAlert(a: Alert): void
                onTakeDone(sessionId: string, takeId: string): void; random?: () => number })
  add(t: TrackRecord): void                                  // registers before its first chunk
  enqueue(t: TrackRecord, c: ChunkMeta, bytes?: ArrayBuffer): void  // bytes only if not on disk
  finish(t: TrackRecord): void                               // complete() after its last chunk
  holdCam(hold: boolean): void
  setCamParallel(n: number): void                            // 1 in a take, 3 after
  resume(): void                                             // after 'auth'
  idle(): Promise<void>
  readonly memoryBytes: number
  readonly pending: number
}
interface RecorderOptions {
  store: Store; transport: Transport; clock: Clock; locks: LockManager
  onSeq(trackId: string, seq: number): void
  onAlert(a: Alert): void
  onTakeDone(sessionId: string, takeId: string): void
}
class Recorder {
  constructor(o: RecorderOptions)
  start(ids: { sessionId: string; takeId: string; participantId: string }, media: MediaStream): Promise<void>
  stop(): Promise<void>                                      // chunks are saved, not yet uploaded
  readonly uploader: Uploader
}
```

- [ ] **Step 1: Failing uploader tests** (fake timers, scripted transport, `random: () => 0.5`):
  - Order is `register`, chunks by seq, `complete`. `complete` waits for every chunk.
  - mic and cam upload at the same time. `holdCam(true)` stops new cam uploads only.
  - `retry` waits 1, 2, 4, 8, 16, 30, 30 seconds, each multiplied by `0.5 + random()`. A window `online` event retries at once.
  - An upload with no answer is aborted after 120 seconds and retried.
  - `auth` pauses both lanes and alerts once, and `resume()` continues. `conflict` stops that track only, keeps its bytes and alerts. `gone` deletes the take locally and stops.
  - `onTakeDone` fires once, after `complete` is `sent` for every track of the take in the store.
  - `sent` calls `markSent`. A chunk enqueued with bytes lowers `memoryBytes` once it is sent.
- [ ] **Step 2: Failing recorder tests:**
  - `start` creates one cam capture (video and audio) and one mic capture (the same audio track), writes both track records first, and holds a lock named `double-ender:{trackId}` for each.
  - `putChunk` fails with `QuotaExceededError` → `freeOldestSent`, then a retry. If nothing can be freed, the chunk is enqueued with bytes and one `disk-full` alert fires.
  - `putChunk` fails with another error → the chunk is enqueued with bytes and a `write-failed` alert fires.
  - `memoryBytes` over `200 * 1024 * 1024` stops cam, alerts `cam-dropped`, and leaves mic recording.
- [ ] **Step 3:** Run → FAIL. Implement. Run → PASS.
- [ ] **Step 4:** Commit `feat: add uploader and recorder`.

### Task 5: Recovery and Save a copy

**Files:** Create `src/recorder/recovery.ts`, `src/recorder/index.ts`, `test/recorder/recovery.test.ts`

**Interfaces — Produces:**

```ts
function recover(o: { store: Store; uploader: Uploader; locks: LockManager }): Promise<TrackRecord[]>
function saveCopy(store: Store, trackId: string, out: WritableStream<Uint8Array>): Promise<void>
```

- [ ] **Step 1: Failing tests:**
  - A track with `ended: null` and chunks 0 to 4, of which 0 to 2 are sent: becomes `interrupted` with `lastSeq: 4`, uploads 3 and 4, then completes.
  - A track whose lock is held elsewhere is untouched and not returned. Locks are requested with `{ ifAvailable: true }`.
  - A `stopped` track with everything sent only calls `complete`.
  - A track with no chunks completes with `lastSeq: -1`, and once that is `sent` nothing is pending and `onTakeDone` fires.
  - `saveCopy` writes the bytes in seq order. If a chunk's bytes are gone, it rejects with `Chunk 3 is not on this computer`, naming the first missing one.
- [ ] **Step 2:** Run → FAIL. Implement. Run → PASS.
- [ ] **Step 3:** Commit `feat: add crash recovery`.

### Task 6: Upload Worker

**Files:** Create `wrangler.jsonc`, `src/worker/index.ts`, `test/worker/upload.test.ts`

Bindings: R2 `BUCKET`, static assets from `dist`, and the secret `DEV_TOKEN`. Every `/api` route needs `Authorization: Bearer {DEV_TOKEN}`. Track info is stored at `rec/{s}/{take}/{participant}/{track}.json`. This Worker is replaced in plan 2, but the chunk route and headers stay.

**Interfaces — Produces:**

| Route | Body and headers |
|---|---|
| `POST /api/s/:s/tracks` | `TrackRecord` |
| `PUT /api/s/:s/tracks/:t/chunks/:seq` | bytes; `X-Sha256`, `X-Start-Ms`, `X-End-Ms`, `X-Take`, `X-Participant` |
| `POST /api/s/:s/tracks/:t/complete` | `TrackRecord` |
| `GET /api/s/:s/takes/:take` | JSON: each track with its chunks, step 1 only |
| `GET /api/object?key=` | one object under `rec/`, step 1 only |

- [ ] **Step 1: Failing tests:**
  - A chunk lands at `rec/s1/t1/p1/tr1/00000000` with its hash and times in custom metadata.
  - The same chunk again gives 200 and the object's `uploaded` time doesn't change. Different bytes for the same number give 409.
  - A body that doesn't match `X-Sha256` gives 400 and stores nothing.
  - A wrong or missing token gives 401. A body over 20 MB gives 413. A missing `Content-Length` gives 411.
  - IDs that don't match `^[A-Za-z0-9_-]{1,64}$` and a seq that isn't a whole number give 400. `GET /api/object` for a key outside `rec/` gives 400.
- [ ] **Step 2:** Run → FAIL. Implement, streaming the body to `R2.put()` with its `sha256`. Run → PASS.
- [ ] **Step 3:** Commit `feat: add minimal upload worker`.

### Task 7: Test page, fetch tool and a real-Chrome test

**Files:** Create `web/index.html`, `web/main.ts`, `web/transport.ts`, `tools/fetch-take.mjs`, `test/recorder/transport.test.ts`, `playwright.config.ts`, `test/e2e/record.spec.ts`

**Interfaces — Produces:** `httpTransport(o: { base: string; token: string; fetch?: typeof fetch }): Transport`. Command: `node tools/fetch-take.mjs --url URL --session S --take T --out DIR`, with the token in `DOUBLE_ENDER_TOKEN`.

The page has a token field (kept in `localStorage`), camera and mic pickers, Record, Stop, a level meter, Save a copy, and a live log of seqs, pending uploads, alerts and actual track settings. It asks for 1920×1080 at 30 fps, and audio with `echoCancellation`, `noiseSuppression` and `autoGainControl` off, `channelCount: 2` and 48 kHz. On load it calls `navigator.storage.persist()` and `recover`. It warns before closing while anything is unsent, and holds a wake lock. On `onTakeDone` it calls `deleteTake`; from plan 2 on, that waits for the manifest.

- [ ] **Step 1: Failing transport test:** 200 → `sent`; 429, 500 and a network error → `retry`; 401 and 403 → `auth`; 409 → `conflict`; 410 → `gone`; 400 → `retry`.
- [ ] **Step 2:** Implement the transport, page and fetch tool. The tool checks every hash, joins chunks in order into `{participantId}_{kind}_{trackId}.{mp4|webm}`, prints missing seqs, and exits with 1 if a hash is wrong.
- [ ] **Step 3: End-to-end tests** in installed Chrome (`channel: 'chrome'`, `--use-fake-device-for-media-stream`, `--use-fake-ui-for-media-stream`) against `wrangler dev`:
  - Record 30 seconds and stop. The fetched files have no missing seqs. `ffprobe` finds H.264 video and an audio stream in cam and Opus in mic, and both last 30 ± 2 seconds.
  - Record, close the page without warning at 15 seconds, and reopen it in the same profile. Everything on disk uploads, and at most the last 4 seconds of mic are missing.
  - Go offline for 20 seconds mid-take. Nothing is missing afterwards.
- [ ] **Step 4:** Run the ffmpeg conversions from the spec on the fetched files. Both exit with 0.
- [ ] **Step 5:** Record in `docs/findings.md`: the MIME type Chrome chose, measured bitrates, key frame spacing, fragment length and frame-rate variation (from `ffprobe`).
- [ ] **Step 6:** Commit `feat: add test page, fetch tool and Chrome tests`.

### Task 8: Deploy and the real test (the gate)

**Files:** Create `docs/step-1-checklist.md`; modify `docs/findings.md`

- [ ] **Step 1:** With the owner's approval, create the R2 bucket, set `DEV_TOKEN` and deploy. Repeat the 30-second recording against the live Worker, using fake devices.
- [ ] **Step 2:** Write the owner's checklist:
  1. On a Mac, in Chrome, with a real camera and mic, clap on camera at the start. Record 60 minutes. At minute 30, close the tab from Chrome's Task Manager, then reopen it and press Record again. Clap at the end of both parts.
  2. Do the same on Windows.
  3. On the Vocaster, check that the log shows two audio channels. If the optional Resolve setup matters, record inputs 5, 6 and 11 in it at the same time.
- [ ] **Step 3:** After each recording, fetch and convert it. Measure the sync between sound and picture at each clap. Import the files into Resolve with the owner.
- [ ] **Step 4:** Write the results in `docs/findings.md`.

**Gate:** go on to plan 2 only if sound and picture match within one frame (33 ms) at the start and end of both parts, no chunk is missing except the last 4 seconds before the crash, and Resolve opens the converted files. If it fails, stop and reconsider WebCodecs, as the spec says.
