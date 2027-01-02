# The Producer: Picture Checks

**Goal:** The host hears about a black or frozen picture during the take, and after Stop about a picture that was out of focus or much darker than at the start.

**Spec:** the double-ender design "the producer", step 4 of its order of work.

## Rules

- One picture of each saved piece is opened, in a worker, from the file and not from the camera. The browser decodes only a key picture, so this costs about as much as one frame.
- **Black:** hardly any light and no differences, in 2 pictures in a row. **Frozen:** 4 pictures in a row are the same, after the picture has moved. A logo or a slide in place of a camera never does. Both interrupt the host.
- **Out of focus:** for 24 seconds and 5 looks, the sharpest parts of the picture and its middle both have less than a third of the fine detail they had in the first 8 pictures, and less than half of it compared with their coarse detail. Both are needed. Someone who sits off to the side leaves the middle plain, and an empty room has nothing sharp in it.
- **Dark:** for 24 seconds and 5 looks, less than half as light as the first 8 pictures.
- The limits come from 70 minutes of real recordings, with blur and darkness added. The longest false hit for focus was 16 seconds. A camera that is soft or dim from the start can't be judged for focus, and nothing is said about it.
- **The sound comes first.** When the computer struggles, only every fourth piece is looked at. When the worker is behind, a piece is passed over. Nobody looks at it later, because the next piece shows the same camera.
- A browser that can't do this records as before, and nothing is said. No failure in here may reach the recording or keep the band waiting for more than 10 seconds. A worker that leaves 6 pieces unanswered is stopped, because they take up memory.

## Tasks

- [x] 1. `src/recorder/boxes.ts`, `src/recorder/keys.ts`: the key picture of each piece
- [x] 2. `web/lib/look.ts`: measuring a picture
- [x] 3. `web/lib/picture-judge.ts`
- [x] 4. `web/lib/eyes.worker.ts`, `web/lib/eyes.ts`, and into `Call`
- [x] 5. Protocol, server, warnings and band
- [x] 6. Compare with real recordings in Chrome, and a browser test
