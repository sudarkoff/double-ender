#!/usr/bin/env bash
# Installs everything the edit-short skill needs. Safe to run again.
#   bash skills/edit-short/scripts/setup.sh           install
#   bash skills/edit-short/scripts/setup.sh --check   only report what is missing
#   add --transcribe-only to either one for just Whisper, without the editing kit and ffmpeg-full
# EDIT_SHORT_HOME changes where it goes (default ~/.local/share/edit-short).
set -euo pipefail

KIT_URL="https://github.com/maddexritter-rgb/vibe-editing.git"
KIT_COMMIT="a342d7173d49b6be43e477a0041aad6014fbf377"
MODEL="mlx-community/whisper-large-v3-mlx"
MODEL_COMMIT="49e6aa286ad60c14352c404340ded53710378a11"

HERE="$(cd "$(dirname "$0")" && pwd)"
HOME_DIR="${EDIT_SHORT_HOME:-$HOME/.local/share/edit-short}"
KIT="$HOME_DIR/kit"
VENV="$HOME_DIR/venv"
CHECK=no; KIT_TOO=yes
for option in "$@"; do
  case "$option" in
    --check) CHECK=yes ;;
    --transcribe-only) KIT_TOO=no ;;
    *) echo "Unknown option: $option" >&2; exit 2 ;;
  esac
done

problem() { echo "MISSING: $*" >&2; exit 1; }

[ "$(uname -s)" = Darwin ] && [ "$(uname -m)" = arm64 ] ||
  problem "a Mac with Apple silicon. The video encoder and the transcriber work only there."
[ $KIT_TOO = no ] || command -v git >/dev/null || problem "git. Install it with: xcode-select --install"

# The normal Homebrew ffmpeg can't draw captions. ffmpeg-full can, and it stays out of the way of
# another ffmpeg because Homebrew doesn't link it.
FFMPEG=""
for bin in "$(brew --prefix 2>/dev/null || echo /opt/homebrew)/opt/ffmpeg-full/bin" "$(dirname "$(command -v ffmpeg || echo /none/ffmpeg)")"; do
  if [ -x "$bin/ffmpeg" ] && [ -x "$bin/ffprobe" ]; then
    filters="$("$bin/ffmpeg" -hide_banner -filters 2>/dev/null)"
    if grep -q " ass " <<<"$filters" && grep -q " subtitles " <<<"$filters"; then FFMPEG="$bin"; break; fi
  fi
done
if [ $KIT_TOO = no ]; then
  # Any ffmpeg can read the sound.
  [ -n "$FFMPEG" ] || command -v ffmpeg >/dev/null || problem "ffmpeg. Install it with: brew install ffmpeg"
fi
[ $KIT_TOO = no ] || [ -n "$FFMPEG" ] || problem "an ffmpeg that can draw captions. Install it with: brew install ffmpeg-full"

if [ $CHECK = yes ]; then
  [ $KIT_TOO = no ] || { [ "$(git -C "$KIT" rev-parse HEAD 2>/dev/null)" = "$KIT_COMMIT" ] && cmp -s "$HOME_DIR/applied.patch" "$HERE/kit.patch"; } ||
    problem "the editing kit, or its latest fixes. Run setup without --check."
  "$VENV/bin/python" -c "import mlx_whisper, cv2, PIL, httpx" 2>/dev/null || problem "the Python packages. Run setup without --check."
  [ -f "$HOME_DIR/model/weights.npz" ] && [ -f "$HOME_DIR/model/config.json" ] || problem "the speech model. Run setup without --check."
  echo "Ready: $HOME_DIR"; exit 0
fi

mkdir -p "$HOME_DIR"
if [ $KIT_TOO = yes ]; then
  if [ ! -d "$KIT/.git" ]; then
    git init -q "$KIT"
    git -C "$KIT" remote add origin "$KIT_URL"
  fi
  if [ "$(git -C "$KIT" rev-parse HEAD 2>/dev/null)" != "$KIT_COMMIT" ]; then
    git -C "$KIT" fetch -q --depth 1 origin "$KIT_COMMIT"
    git -C "$KIT" -c advice.detachedHead=false checkout -q "$KIT_COMMIT"
  fi
  # An older version of the fixes comes off before the new one goes on.
  if [ -f "$HOME_DIR/applied.patch" ] && ! cmp -s "$HOME_DIR/applied.patch" "$HERE/kit.patch"; then
    git -C "$KIT" apply --reverse "$HOME_DIR/applied.patch"
    rm "$HOME_DIR/applied.patch"
  fi
  if [ ! -f "$HOME_DIR/applied.patch" ]; then
    git -C "$KIT" apply "$HERE/kit.patch" || {
      echo "The kit in $KIT has other changes, so the fixes can't be applied. Move that folder away and run setup again." >&2; exit 1; }
    cp "$HERE/kit.patch" "$HOME_DIR/applied.patch"
  fi
fi

if [ ! -x "$VENV/bin/python" ]; then
  if command -v uv >/dev/null; then
    uv venv -q --python 3.12 "$VENV"
  else
    PY=""
    for p in python3.12 python3.13 python3.11; do command -v $p >/dev/null && { PY=$p; break; }; done
    [ -n "$PY" ] || problem "Python 3.11 to 3.13. Install it with: brew install python@3.12"
    "$PY" -m venv "$VENV"
  fi
fi
if command -v uv >/dev/null; then
  uv pip install -q --python "$VENV/bin/python" -r "$HERE/requirements.txt"
else
  "$VENV/bin/python" -m pip install -q -r "$HERE/requirements.txt"
fi
# The kit calls plain "ffmpeg", "ffprobe" and "python3", and short.py puts this folder first on PATH.
if [ -n "$FFMPEG" ]; then
  ln -sf "$FFMPEG/ffmpeg" "$VENV/bin/ffmpeg"
  ln -sf "$FFMPEG/ffprobe" "$VENV/bin/ffprobe"
fi

echo "Downloading the speech model (3.1 GB the first time)..."
"$VENV/bin/python" - "$MODEL" "$MODEL_COMMIT" "$HOME_DIR/model" <<'PY'
import sys
from huggingface_hub import snapshot_download
snapshot_download(sys.argv[1], revision=sys.argv[2], local_dir=sys.argv[3])
PY
echo "Ready: $HOME_DIR ($(du -sh "$HOME_DIR" | cut -f1))"
