# Troubleshooting

| What you see | Why, and what to do |
| --- | --- |
| Colors are washed out or too dark | The source was HDR and didn't go through `prepare`. Phones record HDR by default. ffmpeg's own conversions don't match what the phone shows, so `prepare` uses the converter in macOS. |
| The video stutters, or runs at 22 fps | An uneven frame rate and HDR were converted in one step, which drops frames. `prepare` does one and then the other. |
| `prepare` says the size changed | macOS limited the picture. Check that the original is 4K or smaller. |
| Captions come early or late | `captions` moves the first word after each pause to where the voice comes back, and says how many pauses it found. If that's none or very few, the room is louder than it expects. Check a pause with `levels` and pass a number just above it, for example `--quiet -24`. |
| `seams` finds nothing better | Same cause, same fix: `--quiet`. Otherwise the person moved during the pause. Cut at another pause, or keep the pause. |
| "THE RECORDING HAS ITS OWN CUT" | The episode was edited before you got it, and your cut is next to one of its cuts. Two jumps in a row look like a glitch. Move your cut to the other side of it, or keep the pause. |
| "The finished file is out of date" | Something changed after the render. It names what. Run `cut` if the cut changed, then `captions`, `render` and `check`. |
| JUMP-CUT in the check | The picture jumps where a pause was removed. Run `seams --apply`, then `cut`, `captions` and `render`. |
| "FALSE-ENDING" or "ENDING likely CHOPPED" | The last word is clipped, or the sentence goes on. Move the last `out` later and check it with `levels`. |
| "OPENER" or "LEAD" | The short starts on a filler word or on silence. Move the first `in`. |
| "DOUBLE-TAKE" | A phrase is said twice. Cut one, unless the repeat is meant. |
| "FACE-PRESENCE GATE FAILED" | The crop lost the person. Look at the cut in `10_WORK/stages/cut`. Try `talking-head` in `wide_framing`, or choose a moment where the camera stays on a person. |
| A caption covers a face | Usually the episode switched to the listener, whose camera is closer. End or start a piece so that the reaction shot falls outside it, or drop that sentence if the point survives. If the words must stay, choose: leave it when it lasts a second or two and hides neither eyes nor mouth, or use the speaker's own camera track for that piece with `"source_video"`, if you have it. If it covers the speaker too, raise `height_percent` a little. |
| The transcript has no "um" but you hear one | The transcriber tidies speech. Use `listen`, or `transcribe --hesitations`. |
| A word is wrong in the captions | Add it to `fix`. If it keeps happening, add it to `keep_as_written`. |
| Number and capital changes, such as "two" to "2" | The kit's caption style. It also drops commas and periods and lowercases the start of a sentence. |
| One frame is held at a cut | Normal. Sound and picture don't divide into the same lengths. |
| The render fails | `10_WORK/render.log` has the whole story. Finished steps are kept, so the next run is faster. Check for free disk space first. |

## Recording advice to pass on

Vertical 4K, normal color (Rec. 709 or SDR, not HDR), and a fixed 30 fps save a step and look the same after upload. Say the strongest line first. Stop for a second after a mistake and repeat the whole sentence, which makes the cut easy. Takes from different moments can go in one short if the spot, light, clothes and microphone distance stay the same.

A video that is already on YouTube can't be swapped for a new version without losing its views, so get the approval before it goes up.

## What has been tested

One speaker and two-person podcasts that cut between cameras, in English, voice only, 1080p wide and 4K vertical sources. Not tested: music, other languages, separate tracks for each person, and the `stage` framing. Look at those more closely.
