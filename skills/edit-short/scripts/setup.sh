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

# A terminal that was open before Homebrew was installed doesn't know its folder yet.
HOMEBREW="${HOMEBREW_PREFIX:-/opt/homebrew}"
BREW=brew
command -v brew >/dev/null || { PATH="$PATH:$HOMEBREW/bin"; BREW="$(command -v brew || echo brew)"; }

# Name everything that is missing at once, so that one command fixes it.
FORMULAS=""
# The normal Homebrew ffmpeg can't draw captions. ffmpeg-full can, and it stays out of the way of
# another ffmpeg because Homebrew doesn't link it.
FFMPEG=""
ANY_FFMPEG="$(dirname "$(command -v ffmpeg || echo /none/ffmpeg)")"
for bin in "$(brew --prefix 2>/dev/null || echo "$HOMEBREW")/opt/ffmpeg-full/bin" "$ANY_FFMPEG"; do
  if [ -x "$bin/ffmpeg" ] && [ -x "$bin/ffprobe" ]; then
    filters="$("$bin/ffmpeg" -hide_banner -filters 2>/dev/null || true)"
    if grep -q " ass " <<<"$filters" && grep -q " subtitles " <<<"$filters"; then FFMPEG="$bin"; break; fi
  fi
done
if [ -z "$FFMPEG" ] && [ $KIT_TOO = yes ]; then
  echo "MISSING: an ffmpeg that can draw captions" >&2
  FORMULAS="ffmpeg-full"
elif [ -z "$FFMPEG" ]; then
  # Any ffmpeg can read the sound.
  if [ -x "$ANY_FFMPEG/ffmpeg" ] && [ -x "$ANY_FFMPEG/ffprobe" ]; then
    FFMPEG="$ANY_FFMPEG"
  else
    echo "MISSING: ffmpeg" >&2
    FORMULAS="ffmpeg"
  fi
fi
PY=""
if [ ! -x "$VENV/bin/python" ] && ! command -v uv >/dev/null; then
  for p in python3.12 python3.13 python3.11; do command -v $p >/dev/null && { PY=$p; break; }; done
  if [ -z "$PY" ]; then
    echo "MISSING: Python 3.11, 3.12 or 3.13" >&2
    FORMULAS="$FORMULAS python@3.12"
  fi
fi
if [ -n "$FORMULAS" ]; then
  command -v brew >/dev/null ||
    echo "MISSING: Homebrew. Install it first with the command at https://brew.sh, in your own terminal, because it asks for the Mac's password." >&2
  echo "Then run: $BREW install ${FORMULAS# }" >&2
  exit 1
fi

if [ $CHECK = yes ]; then
  MISSING=no
  report() { echo "MISSING: $*. Run setup without --check." >&2; MISSING=yes; }
  [ $KIT_TOO = no ] || { [ "$(git -C "$KIT" rev-parse HEAD 2>/dev/null)" = "$KIT_COMMIT" ] && cmp -s "$HOME_DIR/applied.patch" "$HERE/kit.patch"; } ||
    report "the editing kit, or its latest fixes"
  "$VENV/bin/python" -c "import mlx_whisper, cv2, PIL, httpx" 2>/dev/null || report "the Python packages"
  [ -f "$HOME_DIR/model/weights.npz" ] && [ -f "$HOME_DIR/model/config.json" ] || report "the speech model"
  [ $MISSING = no ] || exit 1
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
    "$PY" -m venv "$VENV"
  fi
fi
if command -v uv >/dev/null; then
  uv pip install -q --python "$VENV/bin/python" -r "$HERE/requirements.txt"
else
  "$VENV/bin/python" -m pip install -q -r "$HERE/requirements.txt"
fi
# The kit calls plain "ffmpeg", "ffprobe" and "python3", and short.py puts this folder first on PATH.
ln -sf "$FFMPEG/ffmpeg" "$VENV/bin/ffmpeg"
ln -sf "$FFMPEG/ffprobe" "$VENV/bin/ffprobe"

echo "Downloading the speech model (3.1 GB the first time)..."
"$VENV/bin/python" - "$MODEL" "$MODEL_COMMIT" "$HOME_DIR/model" <<'PY'
import sys
from huggingface_hub import snapshot_download
snapshot_download(sys.argv[1], revision=sys.argv[2], local_dir=sys.argv[3])
PY
echo "Ready: $HOME_DIR ($(du -sh "$HOME_DIR" | cut -f1))"
