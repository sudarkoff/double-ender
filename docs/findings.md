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

**The clock may pause during sleep on a Mac.** `performance.now()` might stop while the computer sleeps, which would hide the gap and shift later times. The recorder now compares it with the wall clock. This was not tested on a sleeping Mac.

## Still to measure

Real camera bitrate and frame rate, sync over 60 minutes, Windows, Edge, two channels from the Vocaster, and importing into Resolve.
