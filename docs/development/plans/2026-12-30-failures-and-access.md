# Failures and Access Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every row of the spec's failure table works, only the host gets into `/host`, and recordings and records go away on time.

**Architecture:** The session object gets one clock: a deadline for ending, for refusing late uploads and for clearing itself, all driven by its alarm. The Worker checks the signed token that Cloudflare Access adds to each request. The browser side gets small fixes in the recorder and new states in the two pages.

**Tech Stack:** as before, plus `jose` 6.3.1 (MIT, no dependencies), pinned, in the Worker only.

**Spec:** the double-ender Claude Doc: "Failures", "Access, consent and privacy", build step 5.

## Checked before planning (2026-12-30, Chrome 159)

- **`navigator.storage.estimate()` doesn't show free space.** It reported 3 GB on a 3 GB disk with 0.8 GB free, and exactly 10 GiB on a 926 GB disk with 17 GB free, in normal and private windows alike. The spec's 10 GB check can't work, so it is not built. The guest invitation asks for the space instead.
- **A disk that is really full fails with `DataError`,** not `QuotaExceededError`. The recorder must treat both as full.
- **`ctx.access` is missing in Workers with static assets** (Cloudflare's docs, "ctx.access limitations"). We have those, so the Worker checks the `Cf-Access-Jwt-Assertion` header itself.

## Global Constraints

- Session: ends when the host ends it, or 12 hours after its last take. Late chunks are accepted for 14 days after that, also from revoked guests. Files go after 90 days, by an R2 lifecycle rule on `rec/` and `ready/` and on the backup bucket, and the session object clears its own records then.
- Refusing late chunks must never delete the copy on the person's computer. Only 410 does that.
- The live site has sessions with the old tables. A changed table needs an upgrade step with a test that starts from the old one.
- Public repo: no keys, account IDs, team names or email addresses.
- New screens need George's approval of the mockups before they are built (Task 5).

## Review Focus

1. A session is made weeks ahead and nobody has recorded yet → it must not end or vanish by itself. (Task 2)
2. The host reopens an old call to record another take → it must not end again at once. (Task 2)
3. The host's sign-in runs out in the middle of a call → recording, Stop and uploads go on. (Tasks 3, 5)
4. An Access token of another application, team or time, or one that isn't signed → refused. (Task 3)
5. A guest comes back after 14 days or after 90 → they can still save their recording by hand. (Tasks 2, 4)

---

### Task 1: A disk that is really full

**Files:** `src/recorder/recorder.ts`, `test/recorder/recorder.test.ts`, `test/e2e/disk.spec.ts` (new), `test/e2e/helpers.ts`

- [ ] Chrome test on a small disk image, Mac only: `on a full disk the recording is complete, because sent pieces make room`. The guest's profile is on the image, which is then filled up during a take. The take's manifest is `complete`.
- [ ] Unit test: `a full disk frees sent chunks` for each of `QuotaExceededError` and `DataError`. See both fail, then fix `isDiskFull`.

### Task 2: The session's clock

**Files:** `src/worker/session.ts`, `src/worker/room.ts`, `src/worker/http.ts`, `web/lib/transport.ts`; test `test/worker/lifetime.test.ts` (new)

**Interfaces:** `Refusal['status']` gains `423` ("too late"), which `httpTransport` turns into `refused`, so the person gets "Save a copy". `Room.clear(): void` empties the room's tables.

- [ ] Session columns `ended_at_ms INTEGER` and `active_at_ms INTEGER` (last time it was reopened). Upgrade in the constructor; a session that had already ended counts from its last take, or from its creation.
- [ ] Tests, moving the clock with `vi.setSystemTime` and running the alarm:
  - `ends 12 hours after the last take`; `not before the first take, and not while one is running`; `a take that has run for 24 hours is stopped, and its session ends`; `a reopened session gets another 12 hours`
  - `missing chunks are taken for 14 days, also from a revoked guest, and then answered with 423`
  - `90 days after its end everything is cleared`: files, names, secrets; the list no longer shows it; browsers get 410
  - `clearing also happens after the host deletes a session`
  - `a session from before these columns gets its deadlines when it is listed`
- [ ] The manifest is rewritten after 10 s, 20 s, 40 s and so on up to 5 minutes while late chunks come in, and at once when the track is complete. Test: `rewrites grow further apart`.

### Task 3: Cloudflare Access

**Files:** `src/worker/access.ts` (new), `src/worker/index.ts`, `src/worker/env.ts`; test `test/worker/access.test.ts` (new)

**Interfaces:** `isHost(request: Request, env: Env): Promise<boolean>`. With `ACCESS_TEAM` (`https://<team>.cloudflareaccess.com`) and `ACCESS_AUD` set, only a valid Access token counts, and `HOST_TOKEN` is ignored. With neither, `HOST_TOKEN` works as before. With only one of them, everything is refused.

- [ ] Tests with a key pair made in the test and a faked `/cdn-cgi/access/certs`: valid → in; wrong `aud`, wrong `iss`, expired, other key, `alg: none`, missing → 401; the host token → 401 when Access is on; only one setting → 401; certs unreachable → 503 and works again afterwards.
- [ ] HEAD on a page answers like GET without a body.
- [ ] README: how to set Access up, and both lifecycle rules.

### Task 4: Nothing left behind on people's computers

**Files:** `src/recorder/uploader.ts`, `src/recorder/recovery.ts`, `web/lib/call.ts`, `web/guest.ts`; tests beside them

- [ ] `Uploader.forget(sessionId): Promise<void>` is public. `Call` uses it when the socket closes with `deleted`, after the recorder has stopped. Test: `a deleted session leaves no copy on this computer`.
- [ ] A guest who opens the link of a deleted session loses the copy too.
- [ ] A take whose later tracks are registered after it was done is done again. Test: `tracks that come after a reload are cleaned up as well`.

### Task 5: The new screens (needs approved mockups, in a pull request of its own)

**Files:** `src/shared/protocol.ts`, `src/worker/session.ts`, `web/host.ts`, `web/guest.ts`, `web/lib/*.ts`; tests beside them

- [x] Remove a guest, asked once, and a new link afterwards.
- [x] A link that was renewed on another computer isn't copied any more. The host's state carries the first 8 letters of each link's hash.
- [x] After 5 minutes in which nothing got through, once the call is over: "Save the video" and "Save the sound", while it goes on trying.
- [x] "Sign in again" when Access answers with its login page.

### Task 6: The failure table, row by row

- [ ] A Chrome test for each row that has none yet, including: 5 minutes without a network lose nothing (the spec's test).
- [ ] Full suite, whole-branch review, fix pass, draft PR.
- [ ] With George's approval: Access application, lifecycle rules, deploy, check on the live site.
