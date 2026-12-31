# Two People Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A host and a guest open the real pages in two browsers, the host presses Record and Stop, and both recordings end up in one complete manifest on one shared clock.

**Architecture:** The session object gains invites, consent and hibernating WebSockets. Over the socket each browser measures the server's clock, hears the full session state on every change, and starts or stops its recorder to match it. Two plain pages, `/host` and `/guest/:token`, replace the test page and follow the approved mockups. A small second Durable Object, `Library`, lists the sessions.

**Tech Stack:** TypeScript, Vite, Wrangler, Durable Objects (SQLite, WebSocket hibernation), Vitest, Playwright. No UI framework.

**Spec:** the double-ender Claude Doc, build step 3. **Design:** the approved "double-ender pages" mockups.

## Global Constraints

- Only the host can start, stop, end or finish. The Durable Object enforces it.
- A guest's camera and mic turn on only after they agree. The server stores the time and the text version.
- Consent text, word for word: "I agree to be recorded. My audio and video will be saved on this computer, uploaded to the host, and may also be recorded from the call as a backup. It may be edited and published as part of a podcast."
- Invite tokens and browser secrets are 128-bit random and stored only as SHA-256.
- Clock: 8 pings on joining, then one every 30 seconds. Offset = server time minus the midpoint of send and receive, from the shortest round trip among the last 10. All times in a track are server time.
- On every connection the server sends the full session state.
- In a take: the host, and every guest who has agreed and is connected when Record is pressed. Whoever joins later starts then.
- No mute button. Chrome or Edge on a computer only.
- Colors: mist `#DDE6E8`, ink `#14262E`, recording `#B3261E`, uploading `#F4C63D`, done `#1C6650`. Font: Schibsted Grotesk, served from our own site.
- Public repo: no keys, account IDs or email addresses. Copy no code from Tapry.

## Decisions beyond the mockups

- **End the call.** The spec ends a session when the host ends it. So after Stop both people are back on the calm screen, where another take can start, and "End the call" leads to the yellow and green screens. A guest must not read "you can close this" between two takes.
- **New session form:** title, guest names, and the host's own name, which is remembered.
- **Links:** only the hash is on the server, so the host's browser remembers each link. On another computer the button makes a new link, and the old one stops working.
- **One person, several browsers:** a participant can hold several secrets, so an old browser can still upload. The newest connection takes over, and the older page says so.

## Not in this plan

Video and sound of the other person (plan 4), Cloudflare Access, restarting a track when a device returns, storage checks, the 12-hour end and 90-day deletion (plan 5). Until plan 5 the host page asks for `HOST_TOKEN` once.

## Review Focus

1. A guest reloads in the middle of a take → they are back in it by themselves, with a second track, and the first one uploads. (Tasks 4, 6)
2. The network is down when the host presses Stop → the guest stops when it returns, and the take completes. (Tasks 2, 4)
3. The same link opens in a second browser during a call → the newer one takes over, and the older one stops recording and says so. (Tasks 2, 5)
4. The host reloads during a take → the take goes on, and the host is recorded again. (Tasks 2, 6)
5. Someone's socket drops just as Record is pressed → they are not in the take until they are back, and the take doesn't wait for them if they never come. (Task 2)

## Files

| File | Responsibility |
|---|---|
| `src/shared/protocol.ts` | Socket messages, session state, consent text and version |
| `src/worker/session.ts` | Adds invites, joining, sockets, state |
| `src/worker/library.ts` | The list of sessions |
| `src/worker/index.ts` | Adds host, guest, socket and page routes |
| `src/recorder/clock.ts` | Adds `ServerClock` |
| `web/lib/socket.ts` | A socket that reconnects, pings and reports chunk numbers |
| `web/lib/follower.ts` | Makes the recorder match the session state |
| `web/lib/{media,progress,membership,ui}.ts` | Devices and level, time left, what this browser remembers, small DOM helpers |
| `web/{host,guest}.html`, `web/{host,guest}.ts`, `web/style.css` | The pages |

---

### Task 1: Joining

**Files:** Create `src/shared/protocol.ts`, `src/worker/library.ts`, `test/worker/join.test.ts`. Modify `src/worker/{session,index,env}.ts`, `wrangler.jsonc`, `test/worker/{session,upload}.test.ts`

**Interfaces — Produces:**

```ts
// Session
create(sessionId: string, title: string, hostName: string): Promise<void>       // also makes the host participant
joinHost(): Promise<Answer<{ participantId: string; secret: string }>>
invite(name: string): Promise<Answer<{ participantId: string; token: string }>>
renewInvite(participantId: string): Promise<Answer<{ token: string }>>          // the old link stops working
revokeInvite(participantId: string): Promise<Answer>
lookUp(token: string): Promise<Answer<{ hostName: string; guestName: string; ended: boolean }>>
joinGuest(token: string, consentTextVersion: number): Promise<Answer<{ participantId: string; secret: string }>>
// Library
add(id: string): Promise<void>; list(): Promise<string[]>; remove(id: string): Promise<void>   // newest first
```

| Route | Body → answer |
|---|---|
| `POST /host/api/sessions` | `{title, hostName, guests: string[]}` → `{sessionId, invites: {participantId, name, token}[]}` |
| `GET /host/api/sessions` | → `Summary[]` |
| `POST /host/api/sessions/:s/join` | → `{participantId, secret}` |
| `POST /host/api/sessions/:s/invites` | `{name}` → `{participantId, token}` |
| `POST`, `DELETE /host/api/sessions/:s/invites/:p` | → `{token}`, `{}` |
| `GET /guest/api/:token` | → `{sessionId, hostName, guestName, ended}` |
| `POST /guest/api/:token/join` | `{consentTextVersion}` → `{sessionId, participantId, secret}` |

A link's token is `{sessionId}.{32 hex digits}`. The routes that started and stopped takes over HTTP go away in Task 2.

- [ ] Tests: joining stores the consent time and version, and they reach the manifest; joining without the current text version is 400; a revoked, renewed or made-up token is 404; a second join gives a second secret for the same participant and both can upload; no raw token or secret is in the database; joining an ended or deleted session is 410; names are 1–80 characters after trimming, titles 1–200; the list is newest first and drops deleted sessions; guest tokens and browser secrets open no host route.
- [ ] See them fail, build, see them pass, commit `feat: add invites and joining`.

### Task 2: Sockets and session state

**Files:** Modify `src/shared/protocol.ts`, `src/worker/{session,index}.ts`. Create `test/worker/socket.test.ts`

**Interfaces — Produces:**

```ts
type ToServer =
  | { type: 'ping'; sentAt: number }
  | { type: 'ready'; ready: boolean; headphones: boolean }
  | { type: 'seq'; trackId: string; seq: number }
  | { type: 'trouble'; trouble: Alert['type'] | null }
  | { type: 'start' } | { type: 'stop' } | { type: 'end' } | { type: 'reopen' }   // host only
type ToBrowser = { type: 'pong'; sentAt: number; serverMs: number } | { type: 'state'; state: SessionState } | { type: 'refused'; what: string }

interface SessionState {
  sessionId: string; title: string; you: string; ended: boolean
  take: { id: string; startedAtMs: number } | null
  takes: { id: string; status: 'waiting' | 'complete' | 'partial'; missingSeconds: number }[]
  people: Person[]
}
interface Person {
  id: string; role: 'host' | 'guest'; name: string; joined: boolean; connected: boolean; ready: boolean; headphones: boolean
  trouble: Alert['type'] | null
  /** Chunks of video that exist and that have arrived, over all takes. */
  chunks: number; stored: number
  /** Everything of theirs is in. */
  done: boolean
  /** Server time up to which the running take has arrived. */
  storedToMs: number | null
}
type Summary = Pick<SessionState, 'sessionId' | 'title' | 'ended' | 'takes'> & { createdAtMs: number; chunks: number; stored: number }
```

- Address `GET /api/s/:s/ws`, with subprotocols `double-ender` and the secret. A bad secret is 401 before the upgrade.
- Close codes: 4001 another browser took over, 4010 session deleted.
- Everyone gets the state after a change in people, take or end. Only the host gets it after each stored chunk. Per-track counters make that cheap.
- `trouble` and `ready` live in the socket's attachment, so they survive hibernation.
- `start` while a take runs changes nothing. `finish` while one runs is 409.

- [ ] Tests: the full state arrives on connecting, also after an eviction; pong returns `sentAt` and a server time; start by a guest is refused; start needs a ready host; a guest who isn't ready or connected is not in the take, and one who joins later is; the newest socket takes over; stop, end and reopen reach everyone; deletion closes sockets with 4010; `seq` makes a chunk that never arrives show as missing with no Finish; malformed or oversized (over 4 KB) messages are ignored; a chunk updates only the host's socket.
- [ ] See them fail, build, see them pass, commit `feat: add live session state`.

### Task 3: Shared clock

**Files:** Modify `src/recorder/{clock,types,recorder,index}.ts`, `src/worker/{http,session}.ts`. Test `test/recorder/clock.test.ts`, `test/recorder/recorder.test.ts`

**Interfaces — Produces:**

```ts
class ServerClock {
  constructor(local?: Clock)
  sample(sentAt: number, serverMs: number, receivedAt: number): void   // local times
  now(): number                                                        // server time
  readonly synced: Promise<void>                                       // after the first sample
  readonly check: { offsetMs: number; roundTripMs: number } | null
  readonly local: Clock
}
// TrackRecord gains clock: { offsetMs: number; roundTripMs: number } | null
```

- [ ] Tests: offset from the midpoint; the shortest round trip among the last 10 wins, and an eleventh sample pushes the first out; `synced`; the track record carries `check` as it was at the start; the server stores it and the manifest shows it.
- [ ] See them fail, build, see them pass, commit `feat: put tracks on the server's clock`.

### Task 4: Socket client and follower

**Files:** Create `web/lib/{socket,follower,progress,media,membership}.ts`, `test/web/{socket,follower,progress,media}.test.ts`

**Interfaces — Produces:**

```ts
class SessionSocket {
  constructor(o: { url: string; secret: string; clock: ServerClock; onState(s: SessionState): void; onOnline(online: boolean): void
    onClosed(why: 'taken-over' | 'deleted' | 'refused'): void; make?: (url: string, protocols: string[]) => WebSocket })
  setReady(ready: boolean, headphones: boolean): void   // sent again on every reconnect
  setTrouble(t: Alert['type'] | null): void             // same
  reportSeq(trackId: string, seq: number): void         // the highest of each track is sent again
  command(type: 'start' | 'stop' | 'end' | 'reopen'): void
  close(): void
}
/** Starts and stops one recorder to match the state. Calls run one after another. */
class Follower {
  constructor(o: { recorder: Pick<Recorder, 'start' | 'stop'>; clock: ServerClock; media(): MediaStream | null; onChange(recording: boolean): void; onError(e: unknown): void })
  update(state: SessionState): Promise<void>
}
function levelHint(peakDb: number): 'silent' | 'quiet' | 'good' | 'loud'      // below -60, below -30, up to -3, above
class TimeLeft { add(atMs: number, left: number): void; minutes(): number | null }   // from the last 60 s
```

- Reconnect after 0.5, 1, 2, 4, then every 5 seconds, and at once when the browser comes online. If no pong comes for 10 seconds after a ping, treat the socket as dead.
- A take is started once per page. If starting fails it is reported and not tried again until the devices are opened again.

- [ ] Tests for each line above, with fake sockets and timers. Also: a stop that comes while starting runs after it; a new take ID while recording stops the old one first; being taken over stops the recorder.
- [ ] See them fail, build, see them pass, commit `feat: add socket client and follower`.

### Task 5: Pages

**Files:** Create the pages, `web/style.css`, `web/lib/ui.ts`, `web/fonts/`. Modify `vite.config.ts`, `wrangler.jsonc`, `src/worker/index.ts`. Delete `web/{index.html,main.ts}`

- `/host` lists sessions, `/host/:s` is one session, `/guest/:token` is the guest. The Worker serves them with `Referrer-Policy: no-referrer`. `/` goes to `/host`.
- Guest screens: consent, setup, in the call and not recording, recording, uploading, done. Also: wrong browser, bad link, call ended, opened elsewhere.
- Host screens: token, list, new session, setup, ready, recording with the two views, after the call.
- The other person's picture is a plain tile with their name until plan 4.
- Each page also keeps the screen awake, warns before closing with work left, shows alerts, and offers Save a copy when a track was refused.

- [ ] Build them. Look at each screen in Chrome beside its mockup at 1280×800.
- [ ] Commit `feat: add host and guest pages`.

### Task 6: Two browsers

**Files:** Rewrite `test/e2e/record.spec.ts`. Modify `playwright.config.ts`, `docs/`

- [ ] Chrome tests, each with two separate profiles: a whole session from new session to green, with two takes, every file complete and `ffmpeg` converting them; the guest's tab crashes mid-take and is back by itself, giving two cam tracks and nothing missing after the crash; the guest is offline for 20 seconds while the host presses Stop; a second browser takes over; the host reloads during a take. In the first test, a beep both pages play at one server time lands within 50 ms across the two mic files.
- [ ] See them pass, commit `test: record with two browsers`, then run the independent review.
