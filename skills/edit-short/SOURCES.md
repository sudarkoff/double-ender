# Sources and licenses

Everything in this folder is original, except for the lines in `scripts/kit.patch` that belong to Vibe Editing. Those are under the MIT license in [LICENSE-vibe-editing](LICENSE-vibe-editing). Nothing else is copied in: no fonts, models, sound or video. Setup downloads each part from its source.

| What | Where from | License | How it is used |
| --- | --- | --- | --- |
| [Vibe Editing](https://github.com/maddexritter-rgb/vibe-editing) | GitHub, commit `a342d717` | MIT, Copyright (c) 2026 Vibe Editing | Cuts, crops, draws captions, mixes and checks. Setup applies `scripts/kit.patch` to the download |
| Montserrat | Comes with Vibe Editing | SIL Open Font License 1.1 | Default caption font |
| YuNet face detector | Comes with Vibe Editing, originally from OpenCV Zoo | MIT, Copyright (c) 2020 Shiqi Yu | Follows faces in wide video |
| [Whisper large-v3 for MLX](https://huggingface.co/mlx-community/whisper-large-v3-mlx) | Hugging Face, commit `49e6aa28` | MIT | Transcribes on the Mac |
| mlx-whisper, MLX | PyPI | MIT | Runs Whisper |
| PyTorch | PyPI | BSD-3-Clause, with parts under Apache-2.0 and others | mlx-whisper needs it |
| NumPy, Pillow | PyPI | BSD-3-Clause, MIT-CMU | Numbers and pictures |
| OpenCV | PyPI | Apache-2.0 | Finds faces and compares frames |
| HTTPX, huggingface-hub | PyPI | BSD-3-Clause, Apache-2.0 | Download the speech model |
| FFmpeg (`ffmpeg-full`) | Homebrew | GPL-3.0-or-later | The user installs it. It isn't included or changed |
| `avconvert` | Part of macOS | Apple | Converts HDR color |

Thank you to the authors of Vibe Editing, who made the editing engine and shared it.

## What the patch changes

- Adds a missing import that stopped many of the kit's scripts from starting, and fixes a wrong name that turned off silence snapping.
- Adds an offline switch. Without it, the checker sends the audio to an online service if it finds a key for one on the computer.
- Lets the checker work with the offline transcriber and accept 1080x1920.
- Adds caption settings: color for key words, another font, names that keep their capitals, and a caption break at the end of a clause.
- Adds a pipeline for footage that is already vertical.
- Writes sound at 48 kHz. It came out at 96.
