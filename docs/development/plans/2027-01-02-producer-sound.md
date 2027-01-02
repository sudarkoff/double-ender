# The Producer: Sound Checks, Warnings and the Band After Stop

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** The host hears about a bad sound recording while it can still be fixed, and sees after Stop whether the guest can go.

**Architecture:** Each computer opens every saved piece of its own microphone track and measures it. What it finds goes to the session over the socket, and only the host is told. The host's page turns it into one warning during a take, and one band after it. Problem moments can be played for the host alone, or for everyone through the call.

**Spec:** the double-ender design "the producer". Of its list of giving way, only putting off checks is in here. Picture checks and shrinking the call come later.

## Global Constraints

- Nothing here may slow down, change or stop the recording. Every check runs after the piece is saved, and a failing check is not an error of the take.
- Only the host sees moments. Guests get an empty list.
- One warning at a time. The same kind for the same person doesn't come back within five minutes.
- The clip for everyone is played only between takes, and stops before a take starts.
- Chrome, Edge and Safari.

## What was measured (January 1 and 2, 2027)

| Question | Answer |
|---|---|
| Cost of one piece of 4 s | 20 ms of sound and 20 ms of picture on an M2 in Chrome, 37 + 35 ms in Safari, 65 + 55 ms on its slow cores. No lost frames in any of them |
| Layout in Chrome | A piece starts in the middle of a block, and holds one cluster |
| Layout in Safari | A piece starts with a block. A cluster comes every 10 s, so some pieces have none |
| Distortion | 24 of 4,800 samples at 0.985 or more. Clean speech up to -0.2 dB: 0 windows. Clipped by 3 dB: 20 to 82 of 200. By 6 dB: 96 to 149 |

## Rules

Windows are 100 ms long. dB is RMS of the loudest channel.

| Kind | When | Interrupts |
|---|---|---|
| `unreadable` | The piece can't be opened, or holds less than half of its length. Not judged for pieces shorter than 1 s | Always |
| `silent` | Every window is below -75 dB, and the microphone was above -50 dB in at least 3 samples and a tenth of them | Always |
| `distorted` | A window counts from 24 samples at 0.985. Reported from 3 windows | From 10 windows over more than 3 s |
| `quiet` | Of the last 300 windows of talking, four fifths are below -45 dB. Talking is 12 dB above the quietest tenth of the last minute, above -65 dB, and not while somebody else is above -45 dB within half a second | Always |

Hits of one kind that are at most 10 s apart are one moment. If that makes more than 5 of a kind, the gap is doubled until it doesn't. Without live levels (the browser keeps sound paused until a click), `silent` and `quiet` are not judged.

If more than 2 pieces wait, all but the newest are put off and read from the disk after Stop.

## Tasks

- [x] 1. `src/recorder/webm.ts`: `readBlocks(bytes)` and `buildWebm(header, blocks)`
- [x] 2. `web/lib/sound.ts`: `measure(channels, rate)` and `openPiece(header, bytes)`; `web/lib/judge.ts`: `SoundJudge`
- [x] 3. `web/lib/producer.ts`: `Producer`, the queue that gives way; `onPiece` in the recorder; wired into `Call`; `web/lib/ears.ts` shared with the Speaker view
- [x] 4. Protocol, session tables, `moments` and `checked` in the state, `fine`
- [x] 5. `clip` and `pieces` for the host; `web/lib/clip.ts`; `LiveCall.useSound`
- [x] 6. `web/lib/warnings.ts`, `web/lib/band.ts`, and the host's screens
- [x] 7. Browser tests, README

## Review Focus

1. A guest reloads during a take: what the first page found stays, and the second adds to it.
2. The line drops while a moment is found: it arrives after reconnecting.
3. A take from before this feature, opened again: the band doesn't wait for a check that never comes.
4. The guest closes their page right after Stop.
5. Record is pressed while a clip plays for everyone.
