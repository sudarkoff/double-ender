# The Producer: Giving Way When a Computer Struggles

**Goal:** The recording keeps its frame rate when a computer is overloaded, and the host hears about it if that isn't enough.

**Spec:** the double-ender design "the producer", steps 3 and 4 of its list of giving way. Checking later is already built.

## Rules

- Being slow is not a problem. Only piled-up work and a harmed recording count.
- **The call's picture shrinks** (half the width and height, a third of the bitrate, 15 frames a second) when sound checks had to be put off, or when two pieces of video in a row have less than three quarters of this take's best frame rate. After a minute without either it grows back. The second time, it stays small until the take is over.
- **The host is told** when the picture has been small for 20 seconds, three pieces in a row are still low, and the computer was busy within the last 30 seconds. Busy means that checks were put off, the processor signal is `critical` (Chrome and Edge), or the call's encoder is limited by the processor. A dark room also lowers a camera's frame rate, so that alone is no reason.
- The warning can be closed, comes after every warning about sound, and never hides one.
- Guests read nothing about it. No failure in here may reach the recording or end the call.

## Tasks

- [x] 1. `FrameRate.perSecond`, `onRate` in the recorder
- [x] 2. `web/lib/strain.ts`: `Strain`, and `watchProcessor`
- [x] 3. `LiveCall.shrink` and `LiveCall.isHeldBack`
- [x] 4. Trouble `struggling`, the host's warning
- [x] 5. Browser tests
