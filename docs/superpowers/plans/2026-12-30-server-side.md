# Server Side: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The server knows every session, take, track and chunk, and writes a manifest once a take is all there.

**Architecture:** One Worker checks requests and streams chunks to R2. One SQLite Durable Object per session keeps the records and decides when a take is complete or partial. That decision is a pure function, tested on its own. `tools/fetch-take` finds takes through `ready/` with a read-only R2 token.

**Tech Stack:** As in plan 1, plus Durable Objects with SQLite and `aws4fetch` (dev dependency, for signing R2 requests in the tool).

**Spec:** https://claude.ai/artifact/CsSdrWgkwsG2JgVHbxQe8H, sections "Session and take rules", "Upload and storage", "Manifest and sync" and "Handoff to the editing agent".

**This is plan 2 of 6.** Plan 1's 60-minute test on a Mac runs alongside it, and Windows and the Vocaster come later. If one of them changes the recorder, this plan is adjusted.

## Global Constraints

- Everything in plan 1's Global Constraints still holds, and `src/recorder/` stays unchanged unless a test shows a bug.
- Hibernation clears a Durable Object's memory, so every fact lives in SQLite.
- Secrets are 128-bit random values, stored only as SHA-256 hashes.
- Only the host can start, stop, finish or delete. The Durable Object enforces it.
- The step 1 test page stays deployed until its Mac test is done. This plan runs locally until then.

## Not in this plan

Invite links, consent, the WebSocket and the clock (plan 3), RealtimeKit and the backup recording (plan 4), Cloudflare Access and 90-day deletion (plan 5). Until plan 5, the host API uses a shared `HOST_TOKEN` secret. Until plan 3, takes start and stop over HTTP.

## Review Focus

1. A chunk is in R2 but the Durable Object never recorded it → the retry records it and returns 200. (Task 3)
2. A chunk is still uploading while the host deletes the session → its object is removed too, and the browser gets 410. (Task 3)
3. A browser crashed before its first chunk, then recorded a second track → the empty track doesn't block or appear in the manifest. (Task 1)
4. The last chunks before a crash were announced but never saved → the manifest is partial and lists them, with no need for Finish. (Task 1)
5. Someone in the take never uploaded anything → no manifest until Finish. (Task 1)

## Files

| File | Responsibility |
|---|---|
| `src/worker/manifest.ts` | Pure: is a take done, and its manifest |
| `src/worker/session.ts` | The Durable Object |
| `src/worker/http.ts` | Input checks, errors, tokens (moved out of `index.ts`) |
| `src/worker/index.ts` | Routes |
| `web/main.ts`, `web/transport.ts` | Test page, moved to the new API |
| `tools/fetch-take.mjs` | Lists `ready/`, downloads, checks, joins |

---

### Task 1: Manifest rules

**Files:** Create `src/worker/manifest.ts`, `test/worker/manifest.test.ts`

**Interfaces — Produces:**

```ts
interface Participant { id: string; role: 'host' | 'guest'; name: string; consentAtMs: number | null; consentTextVersion: number | null; headphones: boolean }
interface StoredChunk { seq: number; bytes: number; sha256: string; startMs: number; endMs: number }
interface StoredTrack {
  id: string; participantId: string; kind: 'cam' | 'mic'; mimeType: string; startedAtMs: number | null
  reportedSeq: number              // highest number heard live, or -1
  lastSeq: number                  // from the browser's final report, or -1
  ended: null | 'stopped' | 'interrupted'
  clock: { offsetMs: number; roundTripMs: number } | null
  settings: Record<string, unknown>; chunks: StoredChunk[]
}
interface Take {
  sessionId: string; takeId: string; recordPressedAtMs: number; stoppedAtMs: number | null
  finished: boolean; participants: Participant[]; tracks: StoredTrack[]
}
type TakeStatus = 'waiting' | 'complete' | 'partial'
function missingSeqs(t: StoredTrack): number[]
function takeStatus(t: Take): TakeStatus
function buildManifest(t: Take, status: 'complete' | 'partial', revision: number): object
function manifestKey(t: Take): string   // ready/{YYYY-MM-DD, UTC, of recordPressedAtMs}_{sessionId}_{takeId}.json
```

A track that has ended with no chunks and nothing reported is ignored everywhere.

- [ ] **Step 1: Failing tests:**
  - `missingSeqs` with chunks 0, 1, 3, `lastSeq` 3 and `reportedSeq` 5 is `[2, 4, 5]`.
  - Not stopped → `waiting`, even with every chunk stored. A track with `ended: null` → `waiting`.
  - Two people with cam and mic, all ended and stored → `complete`.
  - All ended, but one track has missing numbers → `partial`. Same, but another track hasn't ended → `waiting`.
  - A person with no cam → `waiting`. Same with `finished: true` → `partial`.
  - An empty interrupted track beside a full one of the same kind → `complete`, and it isn't in the manifest.
  - `finished: true` with everything stored → `complete`.
  - `buildManifest` equals the spec's example, field for field, for matching input.
- [ ] **Step 2:** Run → FAIL. Implement. Run → PASS.
- [ ] **Step 3:** Commit `feat: add manifest rules`.

### Task 2: Session Durable Object

**Files:** Create `src/worker/session.ts`, `test/worker/session.test.ts`; modify `wrangler.jsonc` (binding `SESSIONS`, `new_sqlite_classes: ["Session"]`)

**Interfaces — Consumes:** Task 1. **Produces:**

```ts
type Caller = { secret: string }
type Answer<T = {}> = ({ ok: true } & T) | { ok: false; status: 400 | 401 | 403 | 404 | 409 | 410 }
class Session extends DurableObject<Env> {
  create(sessionId: string): Promise<void>
  addParticipant(p: { role: 'host' | 'guest'; name: string }): Promise<Answer<{ participantId: string; secret: string }>>
  startTake(): Promise<Answer<{ takeId: string }>>         // everyone added so far is in it
  stopTake(takeId: string): Promise<Answer>
  finish(): Promise<Answer>                                // every unfinished take
  registerTrack(c: Caller, t: TrackRecord): Promise<Answer>
  reportSeq(c: Caller, trackId: string, seq: number): Promise<Answer>
  checkChunk(c: Caller, trackId: string, seq: number, sha256: string): Promise<Answer<{ key: string; have: boolean }>>
  recordChunk(c: Caller, trackId: string, chunk: StoredChunk): Promise<Answer>
  completeTrack(c: Caller, t: TrackRecord): Promise<Answer>
  remove(): Promise<Answer>                                // deletes objects under rec/ and ready/
}
```

SQLite tables: `session`, `participants`, `takes`, `take_people`, `tracks`, `chunks`. The manifest is written after `completeTrack`, `stopTake`, `finish` and, once a take has a manifest, `recordChunk`. After a partial manifest, late chunks are gathered for 10 seconds with an alarm before it is rewritten.

- [ ] **Step 1: Failing tests:**
  - A take goes from start through register, chunks, stop and complete to one manifest in R2 with `revision: 1`. It isn't there one chunk earlier.
  - Unknown secret → 401. Another person's track → 403. An unknown take → 404. A never-created session → 404.
  - `checkChunk` with the same hash → `have: true`, and a different hash → 409.
  - `registerTrack` twice is fine, and so is `completeTrack` twice. Neither raises `revision`.
  - `finish` writes `partial`. A late chunk plus the alarm rewrites it with `revision: 2`, and `complete` if nothing is missing.
  - A second `startTake` while one is running → 409.
  - After `remove`, every method answers 410, and no object under `rec/{s}/` or `ready/` for that session is left. More than 1,000 objects are all removed.
  - Records survive eviction of the object (`evictDurableObject` or a fresh stub after abort).
- [ ] **Step 2:** Run → FAIL. Implement. Run → PASS.
- [ ] **Step 3:** Commit `feat: add session object`.

### Task 3: Routes

**Files:** Create `src/worker/http.ts`; modify `src/worker/index.ts`, `test/worker/upload.test.ts`

| Route | Auth | Calls |
|---|---|---|
| `POST /host/api/sessions` | `HOST_TOKEN` | `create`, then `addParticipant` for the host. Returns `{ sessionId, participantId, secret }` |
| `POST /host/api/sessions/:s/takes` | `HOST_TOKEN` | `startTake` |
| `POST /host/api/sessions/:s/takes/:t/stop` | `HOST_TOKEN` | `stopTake` |
| `POST /host/api/sessions/:s/finish` | `HOST_TOKEN` | `finish` |
| `DELETE /host/api/sessions/:s` | `HOST_TOKEN` | `remove` |
| `POST /api/s/:s/tracks` | secret | `registerTrack` |
| `PUT /api/s/:s/tracks/:t/chunks/:seq` | secret | `checkChunk`, `R2.put`, `recordChunk` |
| `POST /api/s/:s/tracks/:t/complete` | secret | `completeTrack` |

Step 1's `GET` routes go away. The key comes from the Durable Object, never from request headers, so `X-Take` and `X-Participant` go too.

- [ ] **Step 1: Failing tests:** plan 1's chunk tests, moved to a real session, plus:
  - A chunk put straight into R2 and then uploaded → 200, and it is recorded.
  - A session removed between `checkChunk` and `recordChunk` → 410, and the object is gone.
  - A guest's secret on any `/host/api` route → 401. The host token on `/api` → 401.
- [ ] **Step 2:** Run → FAIL. Implement. Run → PASS.
- [ ] **Step 3:** Commit `feat: move uploads to sessions`.

### Task 4: fetch-take from ready/

**Files:** Modify `tools/fetch-take.mjs`; create `test/tools/fetch-take.test.ts`

`node tools/fetch-take.mjs` lists takes in `ready/`. `node tools/fetch-take.mjs KEY --out DIR` downloads one. Settings come from `R2_ENDPOINT`, `R2_BUCKET`, `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`. File names are `{role}-{name}_{kind}_{n}.{mp4|webm}`, with anything outside letters, digits and `-` replaced, and `n` counting a person's tracks of that kind by start time. `manifest.json` is saved beside them.

- [ ] **Step 1: Failing tests** against a small local HTTP server that acts as the bucket:
  - Lists two takes with their status. Follows a second page of results.
  - Joins chunks in order. Two cam tracks from one person become `_1` and `_2`.
  - A wrong hash is fetched once more, then the tool exits with 1 and names the chunk.
  - Missing numbers are printed, and the exit code stays 0.
  - A guest named `../../x` can't write outside `--out`.
- [ ] **Step 2:** Run → FAIL. Implement. Run → PASS. Update `docs/editor-agent-prompt.md` on its branch if a command or name differs.
- [ ] **Step 3:** Commit `feat: fetch takes from ready/`.

### Task 5: Test page and Chrome tests

**Files:** Modify `web/main.ts`, `web/transport.ts`, `web/index.html`, `test/e2e/record.spec.ts`

The page keeps `{ sessionId, participantId, secret }` in `localStorage`, creates a session when there is none, and has New session, Finish and Delete buttons. The local copy of a take is deleted only once every one of its tracks is reported complete, as now. The spec waits for the manifest, which needs plan 3's WebSocket.

- [ ] **Step 1:** Move the three Chrome tests to the new API, reading results from the manifest in the local bucket. Add one: Finish during an offline upload writes `partial`, and going online again ends with `complete` and a higher `revision`.
- [ ] **Step 2:** Run → FAIL. Implement. Run → PASS.
- [ ] **Step 3:** Commit `feat: move test page to sessions`.

### Task 6: Deploy and measure

- [ ] After the Mac test is done, set `HOST_TOKEN`, deploy, and record 2 minutes with fake devices.
- [ ] Measure Worker CPU time per chunk upload, and write in `docs/findings.md` whether the free plan's 10 ms is enough.
- [ ] Create an Object Read only R2 token for the bucket (the owner does this) and run `fetch-take` against it.
