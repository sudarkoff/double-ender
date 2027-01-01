# Findings

What real recordings showed, compared with what the spec assumed.

## 2026-12-30: Chrome 159 on a Mac, fake camera and a generated tone

These are automated 15 to 30-second recordings against a local Worker. No real camera, microphone, Windows PC or Cloudflare deployment has been used yet.

| Question | Result |
|---|---|
| Camera format | `video/mp4;codecs=avc1.640028,mp4a.40.2` (H.264 High 4.0 and AAC), the first choice |
| Microphone format | Opus in WebM, 48 kHz, 2 channels |
| Key frames | Every 2.0 to 2.03 seconds, as requested |
| MP4 fragments | One per key frame, so about 2 seconds each |
| Frame spacing | 33.3 ms on average, 32.1 to 34.7 ms |
| Chunk timing | About every 4 seconds. One cam chunk took 6 seconds |
| Microphone bitrate | About 193 kbps |
| Camera bitrate | About 0.7 Mbps in total. The fake picture is nearly still, so this says nothing about the 6 Mbps target |
| 30-second take | cam 30.1 s and mic 30.06 s after conversion |
| Page crash at 15 seconds | Everything on disk uploaded. mic kept 12 s, cam kept 10.1 s |
| 20 seconds offline | Nothing lost |
| Conversion | Both ffmpeg commands from the spec work, including `h264_videotoolbox` |

**A crash costs cam a little more than mic.** A chunk holds only finished MP4 fragments, so cam can lose the unfinished slice (up to 4 seconds) and the unfinished fragment (up to 2 more). The spec says 4 seconds.

**Automated tests can't use a microphone on a Mac without permission.** Even Chrome's fake one waits for macOS, so the tests use a tone made in the page.

**Three uploads at once can stall a slow line.** The spec sends three video chunks at a time after Stop and gives each 120 seconds. Below about 0.6 Mbps none of them finishes, and all three start over forever. The uploader now drops to one at a time after a timeout and gives that chunk longer.

**A recording begins when `start()` is called, not at the start event.** The spec took the time from the event. In 8 takes with a beep and a flash at known times, the picture began within one frame of the call and the microphone within 14 ms, while the events came 33 to 109 ms after it. The recorder now uses the time of the call. Takes made before this fix have a `startedAtMs` that is too late by that much, and by a different amount for each track.

**The sound inside a cam file is about 40 ms late.** Chrome doesn't mark the silence that its AAC encoder puts first. The picture is right.

**A full disk closes Chrome's local database.** The write fails with `DataError`, and every later access fails until the page opens the database again, which the recorder now does. With no space at all it can't be opened, not even to read, until some space is free. `navigator.storage.estimate()` never shows how much is free.

**The clock may pause during sleep on a Mac.** `performance.now()` might stop while the computer sleeps, which would hide the gap and shift later times. The recorder now compares it with the wall clock. This was not tested on a sleeping Mac.

## 2026-12-31: Safari 27.2 on a Mac, a real camera and microphone, 9 minutes

- All pieces arrived. 16,508 frames at 1080p, where a perfect 30 fps would give 16,516.
- No drift: the sound in the cam file stayed 44 to 45 ms after the mic file's from start to end.
- **Safari stamps the key frame that starts a piece about 20 ms early.** It shows as a gap of about 62 ms roughly every 4 seconds, with no frame lost. Converting to a constant 30 fps may then repeat one frame and drop another.

## Still to measure

Sync over 60 minutes, two computers far apart, Windows, and importing into Resolve.
