# Settings

Copy `settings.example.json` to `shorts.json` in the folder where the user keeps their shorts. Every script finds it from any folder inside. `short new --settings FILE` uses one that lives somewhere else, and the short remembers it.

## Questions

Ask one at a time, offer the default, and skip what the user has already told you.

1. Where should shorts live? They need about 1 GB each while you work.
2. What should the shorts do for you, and who are they for? Save what makes a good moment in `moments`.
3. How tight should the cut be: natural with the long pauses out, or fast? Save it in `editing`.
4. Is there anything I should never do? For example: change word order, add music, show a guest without asking. Save it in `never`.
5. Do you have a brand font and a highlight color? If not, captions are white Montserrat.
6. Which names and terms do you say often? Save the exact spelling in `captions.keep_as_written`.
7. Do you want music under your voice? You need a track that you're allowed to use. The default is voice only.
8. Where do you post, and who presses the button? Save it in `posting`. Don't post anything without approval unless the user has said so here.

After the first short, ask about the caption size. People usually want it bigger once they see it on a phone.

## What each setting does

| Setting | Default | Meaning |
| --- | --- | --- |
| `name_prefix` | none | Goes in front of every file name |
| `max_seconds` | 60 | `check` fails a short that is longer |
| `frame_rate` | 30 | Pass this to `prepare --fps` |
| `language` | `en` | The language spoken. Only English has been tested, and the caption rules for numbers and capitals are English |
| `voice_lufs` | -16 | Loudness. `check` accepts only -18 to -14 |
| `music` | none | Full path to a track, played quietly under the voice |
| `wide_framing` | `podcast` | How wide video is cropped. `podcast` holds still on each camera angle and doesn't zoom. `talking-head` zooms in and follows one person, and `stage` is for a speaker filmed from far away |
| `captions.size` | 200 | 150 is small, 200 medium, 250 large |
| `captions.height_percent` | 74 | Distance from the top. 74 is under the chin in most shots and above the buttons that apps draw |
| `captions.color` | `FFFFFF` | Normal words |
| `captions.highlight_color` | none | `key` and `peak` words. Without it they are only heavier |
| `captions.second_speaker_color` | `FECB00` | Words marked `second_speaker` |
| `captions.keep_as_written` | none | Names and terms that keep their capitals |
| `captions.font` | Montserrat | See below |
| `moments`, `editing`, `never`, `posting` | none | Lists of rules in plain words, for you to read. No script uses them |

## A brand font

It needs four separate weights as `.ttf` or `.otf` files in one folder. A single variable font file won't work: save the weights from it first, with `fontTools.varLib.instancer`. Use the full name that is stored in each file, which Font Book shows. If `captions` says a font isn't found, try the PostScript name instead.

```json
"font": {
  "folder": "fonts",
  "normal": "Example Sans Medium",
  "strong": "Example Sans Bold",
  "key": "Example Sans ExtraBold",
  "peak": "Example Sans Black",
  "measure_file": "ExampleSans-ExtraBold.ttf"
}
```

`folder` can be relative to `shorts.json`. `measure_file` is the file used to check that a line fits.
