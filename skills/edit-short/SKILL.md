---
name: edit-short
description: Use when someone wants vertical 9:16 shorts, clips, Reels, TikToks or YouTube Shorts from a podcast episode, a double-ender take, a long video or a phone recording, wants captions burned into a clip, or has a short with jumpy cuts, late captions, washed-out HDR color or a skipping frame rate. Needs a Mac with Apple silicon.
---

# Edit a short

Turns a recording into a finished 1080x1920 short with captions. Everything runs on the user's Mac: no accounts, no keys, nothing uploaded.

`short.py` does the mechanical work. Your job is the judgment: which moment, which words, where to cut, and looking at the result before the user does.

Commands below run from the repository root. Write `short` for `python3 skills/edit-short/scripts/short.py`.

## Before the first short

1. Run `bash skills/edit-short/scripts/setup.sh --check`. If something is missing, tell the user that the install downloads about 3.5 GB and takes up 4.1 GB, and get a yes. Nearly all of that is Whisper, so if `setup.sh --transcribe-only --check` says Ready, only the small editing kit is left. Then run it without `--check`. If it names tools from Homebrew, install them with the command it prints. `ffmpeg-full` takes about 1.1 GB on disk. If Homebrew itself is missing, the user has to install it in their own terminal, because it asks for their password.
2. If there is no `shorts.json` in or above the folder for shorts, ask the questions in [settings.md](settings.md), one at a time, and save it there. Read it at the start of every job. Its `moments`, `editing`, `never` and `posting` lists are the user's own rules, and they win over this page.

## Steps

**1. Look at the recording.** `short inspect FILE`. If it says to prepare, run `short prepare FILE prepared/NAME.mov`. That also makes `NAME.wav` beside it; pass both to `new`. Keep `prepared` and the transcript in the folder that holds the short. Never change the original.

**2. Transcribe.** `short transcribe FILE words.json`. Read all of the `.txt`, not only the parts that look promising.

**3. Choose the moment.** If the recording is one idea and already short enough, use all of it and keep its opening. Otherwise give the user three to five candidates, each with its time, its opening and closing words, its length and one line on why. Let them choose. A good one:
- opens on its strongest line, which a stranger understands with no introduction. Skip greetings, questions, and lines that start with "and", "so" or "but".
- holds one idea and stops when the idea lands, usually at 30 to 60 seconds. End on a whole sentence.
- is true to what the person meant. Read a few minutes on both sides. You may move a later line to the front or drop a tangent, but the speaker must recognize the point as theirs.

**4. Write the cut.** `short new FOLDER --title My-Title --video FILE [--audio FILE]`, then fill in `FOLDER/10_WORK/cuts.json`. Times are seconds in the source, and the pieces play in the order listed:

```json
{"segments": [{"in": 62.10, "out": 70.45}, {"in": 71.02, "out": 88.30}]}
```

- Transcript times can be off by half a second, most of all at the first word and around pauses. Find the real edge of each word with `short levels FILE 61.5 62.8`, which prints `time:dB`. Find the level of the room in a pause; speech is well above it. A breath isn't a word. Start about 0.05 s before the first sound and end after the last one has faded.
- The first piece starts right on the first word. Leave 0.2 to 0.5 s of silence between sentences, counting both sides of the join. Tighter sounds rushed. Inside a sentence, shorten a pause over 0.6 s to about 0.25 s.
- Cut false starts, repeats and long pauses. Leave an "um" that touches the next word, because cutting it clips the word.
- Test a doubtful join before you make it: `short listen FILE 62.1-70.45 71.02-75`. It joins the pieces and writes down what is heard, with and without hesitations. Over silence it can invent words, such as "Thank you".

**5. Hide the joins.** `short seams FOLDER` measures how far the picture jumps at each cut, in the part of the picture that the viewer will see, and finds a better place inside the same pause. Under 8 is hard to see, and over 14 is a jump anyone notices. Add `--apply` to move every join over 8 that has a better place. If one stays over 14, join the two pieces again and keep the pause. If it says that the recording has its own cut there, end the piece before that cut or start the next one after it, so the picture doesn't jump twice. Don't cover a jump with a zoom: it still shows, and it fails the check.

**6. Make the cut.** `short cut FOLDER` prints every word with a number. Read it against the plan.

**7. Caption it.** Write `FOLDER/10_WORK/captions.json`, then run `short captions FOLDER` and read what it prints.

```json
{
  "fix": {"55": {"was": "anymore", "now": ["any", "more"]}, "80": {"was": "whole", "now": ["all."]}},
  "emphasis": [["two weeks", "strong"], ["fired", "key"], ["in writing", "peak"]],
  "second_speaker": [[18, 29]]
}
```

- `fix` uses the numbers from `cut`. `"now": []` removes a word. Keep the speaker's grammar. If a word looks wrong, run `listen` on just that part. If the transcripts disagree, choose the one that makes sense and tell the user.
- `emphasis` goes in the order the phrases are spoken: `strong` is bold, `key` is bold in the highlight color, `peak` is the heaviest. Mark five to eight in a minute, and one `peak`, on the line the short is about.
- `second_speaker` uses the numbers that `captions` prints, which can differ from the ones in `cut`.

**8. Render and check.** `short render FOLDER`, then `short check FOLDER`. `check` refuses a file that was made before your last change, so run what it names and check again. PASS covers only what a script can measure, so finish the check yourself:
- Open `check_frames.png` and read every caption. Look for a word that runs off the side, a badly framed person, and a caption across a face. In wide video with two people that happens when the picture switches to the listener: see "A caption covers a face" in [troubleshooting.md](troubleshooting.md).
- Open `check_cuts.png` and compare each pair, above all the cuts that are marked LOOK.
- Compare HEARD with CAPTIONS. An "um" in HEARD is fine if you left it on purpose. A missing or odd word at a join means a clipped word.

Fix what you find, then render again. After a change to `cuts.json`, run `cut` and `captions` again too. Word numbers move, and the scripts refuse old ones.

**9. Hand it over.** Give the user the file with its length, what you cut, and anything you couldn't judge, such as a word you aren't sure of. Ask them to listen once with headphones, because you can't hear clicks or tone. Post only what they have approved, following `posting` in their settings. After they've seen a version, use `render --new-version`. After the very first short, also show them a frame and ask whether the captions are the right size.

## Podcasts and double-ender takes

- A finished episode that cuts between people: use it as it is. Wide video is cropped to follow whoever is on screen.
- Separate tracks for each person: the picture and the sound must start at the same moment. Line them up first (see `docs/editor-agent-prompt.md`), then export each person's camera and sound from the same start time. A piece in `cuts.json` can name its own `"source_video"` and `"source_audio"`, so you can cut to whoever is speaking. All of them need the same size and frame rate.
- Ask whether the guest agreed to clips before anything is posted. Whatever a guest asked to leave out of the episode stays out of the clips.

## When something goes wrong

Read [troubleshooting.md](troubleshooting.md).
